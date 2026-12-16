"""Deterministic SHA-256 hash-chained agent action audit log and tamper verifier.

Cross-runtime parity with src/utils/audit-chain.ts.
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import re
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Mapping, Optional, Sequence

GENESIS_PREV_HASH = "0" * 64
VALID_AUDIT_OUTCOMES = ("ok", "denied", "error", "skipped")
_VALID_OUTCOME_SET = frozenset(VALID_AUDIT_OUTCOMES)
_SHA256_HEX_RE = re.compile(r"^[0-9a-f]{64}$")


@dataclass(frozen=True)
class AuditRecord:
    index: int
    ts: str
    actor: str
    action: str
    outcome: str
    payload: dict[str, Any]
    prev_hash: str
    hash: str
    target: Optional[str] = None

    def to_core_dict(self) -> dict[str, Any]:
        out: dict[str, Any] = {
            "action": self.action,
            "actor": self.actor,
            "index": self.index,
            "outcome": self.outcome,
            "payload": _sanitize_payload(self.payload),
            "prevHash": self.prev_hash,
            "ts": self.ts,
        }
        if self.target and self.target.strip():
            out["target"] = self.target.strip()
        return out

    def to_dict(self) -> dict[str, Any]:
        out = self.to_core_dict()
        out["hash"] = self.hash
        return out


@dataclass(frozen=True)
class AuditChainIssue:
    code: str
    index: Optional[int]
    message: str
    line_number: Optional[int] = None
    expected: Optional[str] = None
    actual: Optional[str] = None

    def to_dict(self) -> dict[str, Any]:
        out: dict[str, Any] = {
            "code": self.code,
            "index": self.index,
            "message": self.message,
        }
        if self.line_number is not None:
            out["lineNumber"] = self.line_number
        if self.expected is not None:
            out["expected"] = self.expected
        if self.actual is not None:
            out["actual"] = self.actual
        return out


@dataclass(frozen=True)
class AuditChainParseResult:
    records: list[AuditRecord]
    corrupt_lines: list[int]
    total_lines: int


@dataclass(frozen=True)
class AuditChainLoadResult:
    file_path: str
    exists: bool
    records: list[AuditRecord]
    corrupt_lines: list[int]
    total_lines: int


@dataclass(frozen=True)
class AuditChainVerificationResult:
    ok: bool
    record_count: int
    corrupt_lines: list[int]
    issues: list[AuditChainIssue]
    tampered_indices: list[int]
    hash_mismatch_indices: list[int]
    broken_link_indices: list[int]
    first_tampered_index: Optional[int]
    genesis_hash: Optional[str]
    head_hash: Optional[str]
    file_path: Optional[str] = None
    exists: Optional[bool] = None
    metadata: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        out: dict[str, Any] = {
            "ok": self.ok,
            "recordCount": self.record_count,
            "corruptLines": list(self.corrupt_lines),
            "issues": [issue.to_dict() for issue in self.issues],
            "tamperedIndices": list(self.tampered_indices),
            "hashMismatchIndices": list(self.hash_mismatch_indices),
            "brokenLinkIndices": list(self.broken_link_indices),
            "firstTamperedIndex": self.first_tampered_index,
            "genesisHash": self.genesis_hash,
            "headHash": self.head_hash,
        }
        if self.file_path is not None:
            out["filePath"] = self.file_path
        if self.exists is not None:
            out["exists"] = self.exists
        return out


def _sanitize_audit_value(value: Any) -> Any:
    if value is None or isinstance(value, (bool, str)):
        return value
    if isinstance(value, int):
        return value
    if isinstance(value, float):
        if not math.isfinite(value):
            return None
        if value == 0.0:
            return 0
        if value.is_integer():
            return int(value)
        return value
    if isinstance(value, datetime):
        return normalize_audit_timestamp(value)
    if isinstance(value, (list, tuple)):
        return [_sanitize_audit_value(item) for item in value]
    if isinstance(value, Mapping):
        out: dict[str, Any] = {}
        for key in sorted(value.keys(), key=lambda k: str(k)):
            out[str(key)] = _sanitize_audit_value(value[key])
        return out
    return str(value)


def _sanitize_payload(payload: Optional[Mapping[str, Any]]) -> dict[str, Any]:
    if not isinstance(payload, Mapping):
        return {}
    sanitized = _sanitize_audit_value(payload)
    return sanitized if isinstance(sanitized, dict) else {}


def canonical_audit_json(value: Any) -> str:
    """Deterministic canonical JSON matching src/utils/audit-chain.ts byte-for-byte."""
    sanitized = _sanitize_audit_value(value)
    return json.dumps(sanitized, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def normalize_audit_timestamp(value: Optional[str | datetime] = None) -> str:
    if isinstance(value, datetime):
        dt = value
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        else:
            dt = dt.astimezone(timezone.utc)
        ms = dt.microsecond // 1000
        return dt.strftime("%Y-%m-%dT%H:%M:%S") + f".{ms:03d}Z"

    if isinstance(value, str) and value.strip():
        raw = value.strip()
        if raw.endswith("Z"):
            raw = raw[:-1] + "+00:00"
        try:
            dt = datetime.fromisoformat(raw)
        except ValueError as exc:
            raise ValueError(f"Invalid ISO timestamp: {value}") from exc
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        else:
            dt = dt.astimezone(timezone.utc)
        ms = dt.microsecond // 1000
        return dt.strftime("%Y-%m-%dT%H:%M:%S") + f".{ms:03d}Z"

    now = datetime.now(timezone.utc)
    ms = now.microsecond // 1000
    return now.strftime("%Y-%m-%dT%H:%M:%S") + f".{ms:03d}Z"


def is_valid_sha256_hex(value: Any) -> bool:
    return isinstance(value, str) and bool(_SHA256_HEX_RE.match(value))


def compute_audit_record_hash(
    *,
    index: int,
    ts: str,
    actor: str,
    action: str,
    outcome: str,
    payload: Optional[Mapping[str, Any]],
    prev_hash: str,
    target: Optional[str] = None,
) -> str:
    core: dict[str, Any] = {
        "action": action,
        "actor": actor,
        "index": index,
        "outcome": outcome,
        "payload": _sanitize_payload(payload),
        "prevHash": prev_hash,
        "ts": ts,
    }
    if target and target.strip():
        core["target"] = target.strip()
    canonical = canonical_audit_json(core)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def create_audit_record(
    *,
    actor: str,
    action: str,
    target: Optional[str] = None,
    outcome: str = "ok",
    payload: Optional[Mapping[str, Any]] = None,
    ts: Optional[str | datetime] = None,
    prev_record: Optional[AuditRecord] = None,
    expected_genesis_hash: str = GENESIS_PREV_HASH,
) -> AuditRecord:
    clean_actor = actor.strip() if isinstance(actor, str) else ""
    if not clean_actor:
        raise ValueError("actor is required for an audit record")

    clean_action = action.strip() if isinstance(action, str) else ""
    if not clean_action:
        raise ValueError("action is required for an audit record")

    if outcome not in _VALID_OUTCOME_SET:
        raise ValueError(f"Invalid audit outcome: {outcome}")

    index = prev_record.index + 1 if prev_record is not None else 0
    prev_hash = prev_record.hash if prev_record is not None else expected_genesis_hash
    if not is_valid_sha256_hex(prev_hash):
        raise ValueError(f"Invalid prev_hash format: {prev_hash}")

    ts_iso = normalize_audit_timestamp(ts)
    clean_payload = _sanitize_payload(payload)
    clean_target = target.strip() if isinstance(target, str) and target.strip() else None

    digest = compute_audit_record_hash(
        index=index,
        ts=ts_iso,
        actor=clean_actor,
        action=clean_action,
        outcome=outcome,
        payload=clean_payload,
        prev_hash=prev_hash,
        target=clean_target,
    )

    return AuditRecord(
        index=index,
        ts=ts_iso,
        actor=clean_actor,
        action=clean_action,
        target=clean_target,
        outcome=outcome,
        payload=clean_payload,
        prev_hash=prev_hash,
        hash=digest,
    )


def build_audit_chain(
    inputs: Sequence[Mapping[str, Any]],
    *,
    expected_genesis_hash: str = GENESIS_PREV_HASH,
) -> list[AuditRecord]:
    chain: list[AuditRecord] = []
    prev: Optional[AuditRecord] = None
    for item in inputs:
        record = create_audit_record(
            actor=str(item.get("actor", "")),
            action=str(item.get("action", "")),
            target=item.get("target"),
            outcome=str(item.get("outcome", "ok")),
            payload=item.get("payload"),
            ts=item.get("ts"),
            prev_record=prev,
            expected_genesis_hash=expected_genesis_hash,
        )
        chain.append(record)
        prev = record
    return chain


def serialize_audit_record(record: AuditRecord) -> str:
    return canonical_audit_json(record.to_dict())


def serialize_audit_chain_jsonl(records: Sequence[AuditRecord]) -> str:
    if not records:
        return ""
    return "\n".join(serialize_audit_record(r) for r in records) + "\n"


def _read_str(obj: Mapping[str, Any], keys: Sequence[str]) -> str:
    for key in keys:
        val = obj.get(key)
        if isinstance(val, str) and val.strip():
            return val.strip()
    return ""


def _parse_audit_record_obj(raw: Any) -> Optional[AuditRecord]:
    if not isinstance(raw, Mapping):
        return None

    raw_index = raw.get("index")
    if isinstance(raw_index, bool) or not isinstance(raw_index, int) or raw_index < 0:
        return None

    raw_ts = _read_str(raw, ("ts", "timestamp"))
    actor = _read_str(raw, ("actor",))
    action = _read_str(raw, ("action",))
    outcome = _read_str(raw, ("outcome",)) or "ok"
    prev_hash = _read_str(raw, ("prevHash", "prev_hash"))
    digest = _read_str(raw, ("hash",))

    if not raw_ts or not actor or not action or not prev_hash or not digest:
        return None
    if outcome not in _VALID_OUTCOME_SET:
        return None

    try:
        ts_iso = normalize_audit_timestamp(raw_ts)
    except ValueError:
        return None

    raw_payload = raw.get("payload", {})
    if raw_payload is None or not isinstance(raw_payload, Mapping):
        return None
    payload = _sanitize_payload(raw_payload)
    target = _read_str(raw, ("target",)) or None

    return AuditRecord(
        index=raw_index,
        ts=ts_iso,
        actor=actor,
        action=action,
        target=target,
        outcome=outcome,
        payload=payload,
        prev_hash=prev_hash,
        hash=digest,
    )


def parse_audit_chain_jsonl(content: str) -> AuditChainParseResult:
    if not content:
        return AuditChainParseResult(records=[], corrupt_lines=[], total_lines=0)

    records: list[AuditRecord] = []
    corrupt_lines: list[int] = []
    total_lines = 0

    for line_no, raw_line in enumerate(content.splitlines(), start=1):
        trimmed = raw_line.strip()
        if not trimmed:
            continue
        total_lines += 1
        try:
            parsed = json.loads(trimmed)
        except json.JSONDecodeError:
            corrupt_lines.append(line_no)
            continue
        record = _parse_audit_record_obj(parsed)
        if record is None:
            corrupt_lines.append(line_no)
        else:
            records.append(record)

    return AuditChainParseResult(
        records=records,
        corrupt_lines=corrupt_lines,
        total_lines=total_lines,
    )


def verify_audit_chain(
    records: Sequence[AuditRecord],
    *,
    expected_genesis_hash: str = GENESIS_PREV_HASH,
) -> AuditChainVerificationResult:
    issues: list[AuditChainIssue] = []
    tampered_set: set[int] = set()
    hash_mismatch_set: set[int] = set()
    broken_link_set: set[int] = set()

    for i, record in enumerate(records):
        if record.index != i:
            tampered_set.add(i)
            broken_link_set.add(i)
            issues.append(
                AuditChainIssue(
                    code="index_mismatch",
                    index=i,
                    expected=str(i),
                    actual=str(record.index),
                    message=f"Record at position {i} has index {record.index} (expected {i})",
                )
            )

        if not is_valid_sha256_hex(record.prev_hash):
            tampered_set.add(i)
            broken_link_set.add(i)
            issues.append(
                AuditChainIssue(
                    code="invalid_hash_format",
                    index=i,
                    actual=record.prev_hash,
                    message=f"Record at index {i} has invalid prevHash format",
                )
            )

        if not is_valid_sha256_hex(record.hash):
            tampered_set.add(i)
            hash_mismatch_set.add(i)
            issues.append(
                AuditChainIssue(
                    code="invalid_hash_format",
                    index=i,
                    actual=record.hash,
                    message=f"Record at index {i} has invalid hash format",
                )
            )

        expected_prev = expected_genesis_hash if i == 0 else records[i - 1].hash
        if record.prev_hash != expected_prev:
            tampered_set.add(i)
            broken_link_set.add(i)
            issues.append(
                AuditChainIssue(
                    code="prev_hash_mismatch",
                    index=i,
                    expected=expected_prev,
                    actual=record.prev_hash,
                    message=f"Record at index {i} prevHash does not match previous hash",
                )
            )

        expected_hash = compute_audit_record_hash(
            index=record.index,
            ts=record.ts,
            actor=record.actor,
            action=record.action,
            outcome=record.outcome,
            payload=record.payload,
            prev_hash=record.prev_hash,
            target=record.target,
        )
        if record.hash != expected_hash:
            tampered_set.add(i)
            hash_mismatch_set.add(i)
            issues.append(
                AuditChainIssue(
                    code="hash_mismatch",
                    index=i,
                    expected=expected_hash,
                    actual=record.hash,
                    message=f"Record at index {i} hash mismatch (record content was modified)",
                )
            )

    tampered_indices = sorted(tampered_set)
    hash_mismatch_indices = sorted(hash_mismatch_set)
    broken_link_indices = sorted(broken_link_set)

    return AuditChainVerificationResult(
        ok=len(issues) == 0,
        record_count=len(records),
        corrupt_lines=[],
        issues=issues,
        tampered_indices=tampered_indices,
        hash_mismatch_indices=hash_mismatch_indices,
        broken_link_indices=broken_link_indices,
        first_tampered_index=tampered_indices[0] if tampered_indices else None,
        genesis_hash=records[0].hash if records else None,
        head_hash=records[-1].hash if records else None,
    )


def verify_audit_chain_jsonl(
    content: str,
    *,
    expected_genesis_hash: str = GENESIS_PREV_HASH,
) -> AuditChainVerificationResult:
    parsed = parse_audit_chain_jsonl(content)
    chain_result = verify_audit_chain(parsed.records, expected_genesis_hash=expected_genesis_hash)
    corrupt_issues = [
        AuditChainIssue(
            code="corrupt_line",
            index=None,
            line_number=line_no,
            message=f"Corrupt or malformed audit JSONL line at line {line_no}",
        )
        for line_no in parsed.corrupt_lines
    ]
    all_issues = [*corrupt_issues, *chain_result.issues]

    return AuditChainVerificationResult(
        ok=len(all_issues) == 0,
        record_count=chain_result.record_count,
        corrupt_lines=parsed.corrupt_lines,
        issues=all_issues,
        tampered_indices=chain_result.tampered_indices,
        hash_mismatch_indices=chain_result.hash_mismatch_indices,
        broken_link_indices=chain_result.broken_link_indices,
        first_tampered_index=chain_result.first_tampered_index,
        genesis_hash=chain_result.genesis_hash,
        head_hash=chain_result.head_hash,
    )


def get_default_audit_log_path(home_dir: Optional[str | Path] = None) -> Path:
    if home_dir is not None and str(home_dir).strip():
        return Path(str(home_dir).strip()) / "audit-chain.jsonl"
    env_home = os.environ.get("MOLTUI_HOME", "").strip()
    base = Path(env_home) if env_home else Path.home() / ".moltui"
    return base / "audit-chain.jsonl"


def load_audit_chain(file_path: str | Path) -> AuditChainLoadResult:
    path = Path(file_path)
    if not path.exists():
        return AuditChainLoadResult(
            file_path=str(path),
            exists=False,
            records=[],
            corrupt_lines=[],
            total_lines=0,
        )
    parsed = parse_audit_chain_jsonl(path.read_text(encoding="utf-8"))
    return AuditChainLoadResult(
        file_path=str(path),
        exists=True,
        records=parsed.records,
        corrupt_lines=parsed.corrupt_lines,
        total_lines=parsed.total_lines,
    )


def append_audit_record(
    file_path: str | Path,
    *,
    actor: str,
    action: str,
    target: Optional[str] = None,
    outcome: str = "ok",
    payload: Optional[Mapping[str, Any]] = None,
    ts: Optional[str | datetime] = None,
    expected_genesis_hash: str = GENESIS_PREV_HASH,
) -> AuditRecord:
    loaded = load_audit_chain(file_path)
    if loaded.corrupt_lines:
        bad = ", ".join(str(line_no) for line_no in loaded.corrupt_lines)
        raise ValueError(f"Cannot append to audit log {file_path}: corrupt lines at {bad}")

    prev_record = loaded.records[-1] if loaded.records else None
    record = create_audit_record(
        actor=actor,
        action=action,
        target=target,
        outcome=outcome,
        payload=payload,
        ts=ts,
        prev_record=prev_record,
        expected_genesis_hash=expected_genesis_hash,
    )

    path = Path(file_path)
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a", encoding="utf-8") as fh:
        fh.write(f"{serialize_audit_record(record)}\n")
    return record


def verify_audit_log_file(
    file_path: str | Path,
    *,
    allow_missing: bool = False,
    expected_genesis_hash: str = GENESIS_PREV_HASH,
) -> AuditChainVerificationResult:
    path = Path(file_path)
    if not path.exists():
        if allow_missing:
            return AuditChainVerificationResult(
                ok=True,
                record_count=0,
                corrupt_lines=[],
                issues=[],
                tampered_indices=[],
                hash_mismatch_indices=[],
                broken_link_indices=[],
                first_tampered_index=None,
                genesis_hash=None,
                head_hash=None,
                file_path=str(path),
                exists=False,
            )
        return AuditChainVerificationResult(
            ok=False,
            record_count=0,
            corrupt_lines=[],
            issues=[
                AuditChainIssue(
                    code="missing_file",
                    index=None,
                    message=f"Audit log file not found: {path}",
                )
            ],
            tampered_indices=[],
            hash_mismatch_indices=[],
            broken_link_indices=[],
            first_tampered_index=None,
            genesis_hash=None,
            head_hash=None,
            file_path=str(path),
            exists=False,
        )

    result = verify_audit_chain_jsonl(
        path.read_text(encoding="utf-8"),
        expected_genesis_hash=expected_genesis_hash,
    )
    return AuditChainVerificationResult(
        ok=result.ok,
        record_count=result.record_count,
        corrupt_lines=result.corrupt_lines,
        issues=result.issues,
        tampered_indices=result.tampered_indices,
        hash_mismatch_indices=result.hash_mismatch_indices,
        broken_link_indices=result.broken_link_indices,
        first_tampered_index=result.first_tampered_index,
        genesis_hash=result.genesis_hash,
        head_hash=result.head_hash,
        file_path=str(path),
        exists=True,
    )


def format_audit_verification_text(result: AuditChainVerificationResult) -> str:
    status = "VERIFIED" if result.ok else "FAILED"
    lines = [
        f"Audit Chain Integrity [{status}]",
        f"- Records: {result.record_count}",
        f"- Corrupt lines: {len(result.corrupt_lines)}",
    ]
    if result.head_hash:
        lines.append(f"- Head hash: {result.head_hash}")
    if result.tampered_indices:
        indices = ", ".join(str(idx) for idx in result.tampered_indices)
        lines.append(f"- Tampered indices: {indices}")
    if result.issues:
        lines.append(f"- Issues ({len(result.issues)}):")
        for issue in result.issues:
            lines.append(f"  * [{issue.code}] {issue.message}")
    return "\n".join(lines)

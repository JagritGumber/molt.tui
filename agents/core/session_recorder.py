"""Deterministic session transcript/event recorder and JSONL/Markdown exporter.

Compatible with the TypeScript SessionRecorder JSONL schema so agent, autopilot,
and RL loop traces can be inspected and replayed offline across both runtimes.
"""

from __future__ import annotations

import json
import math
import os
import re
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Optional, Sequence, Union

from agents.core.config import HOME
from agents.core.redaction import (
    DEFAULT_REDACTION_PLACEHOLDER,
    RedactionConfig,
    SessionEventMiddleware,
    apply_session_middleware,
    create_redaction_middleware,
    is_sensitive_key,
    redact_session_event,
    redact_string,
    redact_value,
)

__all__ = [
    "DEFAULT_REDACTION_PLACEHOLDER",
    "RedactionConfig",
    "SessionEventMiddleware",
    "SessionRecorder",
    "VALID_EVENT_KINDS",
    "apply_session_middleware",
    "canonical_json_dumps",
    "create_redaction_middleware",
    "export_session_jsonl",
    "export_session_markdown",
    "get_sessions_dir",
    "is_sensitive_key",
    "is_valid_session_id",
    "list_sessions",
    "load_session_transcript",
    "parse_session_jsonl",
    "redact_session_event",
    "redact_string",
    "redact_value",
]

VALID_EVENT_KINDS = frozenset(
    {
        "session_start",
        "session_end",
        "agent_action",
        "llm_call",
        "rl_track",
        "rl_measure",
        "rl_weight_update",
        "playbook_snapshot",
        "playbook_rollback",
        "error",
        "note",
    }
)

_SAFE_SESSION_ID_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9._-]*$")


def is_valid_session_id(session_id: str) -> bool:
    return bool(
        isinstance(session_id, str)
        and _SAFE_SESSION_ID_RE.match(session_id)
        and ".." not in session_id
    )


def get_sessions_dir(base_dir: Optional[Path] = None) -> Path:
    root = Path(base_dir) if base_dir is not None else HOME
    return root / "sessions"


def _sanitize_json_value(value: Any) -> Any:
    if value is None or isinstance(value, (bool, str)):
        return value
    if isinstance(value, int):
        return value
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if isinstance(value, datetime):
        dt = value if value.tzinfo is not None else value.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")
    if isinstance(value, (list, tuple)):
        return [_sanitize_json_value(item) for item in value]
    if isinstance(value, dict):
        return {
            str(k): _sanitize_json_value(v)
            for k, v in sorted(value.items(), key=lambda kv: str(kv[0]))
        }
    return str(value)


def canonical_json_dumps(value: Any) -> str:
    return json.dumps(_sanitize_json_value(value), separators=(",", ":"), ensure_ascii=False)


def _format_iso_ms(epoch_ms: float) -> str:
    safe_ms = epoch_ms if isinstance(epoch_ms, (int, float)) and math.isfinite(epoch_ms) else 0.0
    dt = datetime.fromtimestamp(safe_ms / 1000.0, tz=timezone.utc)
    ms = dt.microsecond // 1000
    return dt.strftime("%Y-%m-%dT%H:%M:%S") + f".{ms:03d}Z"


def _atomic_write_text(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as tmp_file:
            tmp_file.write(text)
        os.replace(tmp_name, path)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def _escape_md_cell(text: str) -> str:
    return text.replace("\r\n", " ").replace("\n", " ").replace("|", "\\|").strip()


def _resolve_redaction_config(
    redact: Union[bool, RedactionConfig, None],
) -> Optional[RedactionConfig]:
    if redact is False:
        return None
    if isinstance(redact, RedactionConfig):
        return redact
    return RedactionConfig()


def export_session_jsonl(
    events: list[dict[str, Any]],
    *,
    redact: Union[bool, RedactionConfig] = True,
) -> str:
    if not events:
        return ""
    redaction_cfg = _resolve_redaction_config(redact)
    lines = []
    for raw_ev in events:
        ev = redact_session_event(raw_ev, redaction_cfg) if redaction_cfg is not None else raw_ev
        payload = ev.get("payload")
        clean_payload = payload if isinstance(payload, dict) else {}
        lines.append(
            canonical_json_dumps(
                {
                    "seq": ev["seq"],
                    "ts": ev["ts"],
                    "sessionId": ev["sessionId"],
                    "kind": ev["kind"],
                    "actor": ev["actor"],
                    "summary": ev["summary"],
                    "payload": clean_payload,
                }
            )
        )
    return "\n".join(lines) + "\n"


def export_session_markdown(
    events: list[dict[str, Any]],
    *,
    title: Optional[str] = None,
    include_payload: bool = True,
    redact: Union[bool, RedactionConfig] = True,
) -> str:
    redaction_cfg = _resolve_redaction_config(redact)
    safe_events = (
        [redact_session_event(ev, redaction_cfg) for ev in events]
        if redaction_cfg is not None
        else list(events)
    )
    session_id = safe_events[0]["sessionId"] if safe_events else "empty-session"
    raw_heading = (
        title.strip()
        if isinstance(title, str) and title.strip()
        else f"Session Transcript: {session_id}"
    )
    heading = (
        redact_string(raw_heading, redaction_cfg) if redaction_cfg is not None else raw_heading
    )
    lines = [f"# {heading}", ""]

    if not safe_events:
        lines.append("No events recorded.")
        lines.append("")
        return "\n".join(lines)

    kind_counts: dict[str, int] = {}
    actor_counts: dict[str, int] = {}
    for ev in safe_events:
        kind = str(ev["kind"])
        actor = str(ev["actor"])
        kind_counts[kind] = kind_counts.get(kind, 0) + 1
        actor_counts[actor] = actor_counts.get(actor, 0) + 1

    lines.append(f"- Session ID: `{session_id}`")
    lines.append(f"- Events: {len(safe_events)}")
    lines.append(f"- Time Range: `{safe_events[0]['ts']}` to `{safe_events[-1]['ts']}`")
    lines.append(
        "- Kinds: " + ", ".join(f"{k}: {kind_counts[k]}" for k in sorted(kind_counts.keys()))
    )
    lines.append(
        "- Actors: " + ", ".join(f"{a}: {actor_counts[a]}" for a in sorted(actor_counts.keys()))
    )
    lines.append("")
    lines.append("## Timeline")
    lines.append("")
    lines.append("| Seq | Timestamp | Kind | Actor | Summary |")
    lines.append("| --- | --- | --- | --- | --- |")

    for ev in safe_events:
        lines.append(
            f"| {ev['seq']} | `{_escape_md_cell(str(ev['ts']))}` | "
            f"`{_escape_md_cell(str(ev['kind']))}` | `{_escape_md_cell(str(ev['actor']))}` | "
            f"{_escape_md_cell(str(ev['summary']))} |"
        )

    if include_payload:
        detailed = [
            ev for ev in safe_events if isinstance(ev.get("payload"), dict) and ev["payload"]
        ]
        if detailed:
            lines.append("")
            lines.append("## Event Payloads")
            lines.append("")
            for ev in detailed:
                lines.append(f"### #{ev['seq']} {ev['kind']} ({ev['actor']})")
                lines.append("")
                lines.append("```json")
                lines.append(
                    json.dumps(_sanitize_json_value(ev["payload"]), indent=2, ensure_ascii=False)
                )
                lines.append("```")
                lines.append("")
        else:
            lines.append("")
    else:
        lines.append("")

    return "\n".join(lines)


def _normalize_event(raw: Any) -> Optional[dict[str, Any]]:
    if not isinstance(raw, dict):
        return None
    seq = raw.get("seq")
    if isinstance(seq, bool) or not isinstance(seq, int) or seq < 1:
        return None
    ts = raw.get("ts")
    if not isinstance(ts, str) or not ts.strip():
        return None
    session_id = raw.get("sessionId")
    if not isinstance(session_id, str) or not is_valid_session_id(session_id):
        return None
    kind = raw.get("kind")
    if not isinstance(kind, str) or kind not in VALID_EVENT_KINDS:
        return None
    actor = raw.get("actor")
    if not isinstance(actor, str) or not actor.strip():
        return None
    summary = raw.get("summary")
    if not isinstance(summary, str):
        return None
    payload = raw.get("payload")
    clean_payload = _sanitize_json_value(payload) if isinstance(payload, dict) else {}
    return {
        "seq": seq,
        "ts": ts,
        "sessionId": session_id,
        "kind": kind,
        "actor": actor.strip(),
        "summary": summary,
        "payload": clean_payload,
    }


def parse_session_jsonl(content: str) -> dict[str, Any]:
    events: list[dict[str, Any]] = []
    skipped_lines = 0
    for raw_line in content.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        try:
            parsed = json.loads(line)
        except json.JSONDecodeError:
            skipped_lines += 1
            continue
        normalized = _normalize_event(parsed)
        if normalized is not None:
            events.append(normalized)
        else:
            skipped_lines += 1
    return {"events": events, "skipped_lines": skipped_lines}


def load_session_transcript(path: Path) -> dict[str, Any]:
    file_path = Path(path)
    if not file_path.exists():
        return {"events": [], "skipped_lines": 0}
    return parse_session_jsonl(file_path.read_text(encoding="utf-8"))


def list_sessions(base_dir: Optional[Path] = None) -> list[str]:
    sessions_dir = get_sessions_dir(base_dir)
    if not sessions_dir.exists():
        return []
    ids = []
    for entry in sessions_dir.iterdir():
        if entry.is_file() and entry.suffix == ".jsonl":
            stem = entry.stem
            if is_valid_session_id(stem):
                ids.append(stem)
    return sorted(ids)


class SessionRecorder:
    """In-memory deterministic event recorder with JSONL and Markdown export."""

    def __init__(
        self,
        session_id: Optional[str] = None,
        *,
        clock: Optional[Callable[[], float]] = None,
        max_events: int = 5000,
        metadata: Optional[dict[str, Any]] = None,
        base_dir: Optional[Path] = None,
        redact: Union[bool, RedactionConfig] = True,
        middlewares: Optional[Sequence[SessionEventMiddleware]] = None,
    ):
        self._clock = clock or (lambda: time.time() * 1000.0)
        if session_id is not None and session_id.strip():
            clean_id = session_id.strip()
            if not is_valid_session_id(clean_id):
                raise ValueError(f"Invalid session ID: {clean_id}")
            self.session_id = clean_id
        else:
            ts = max(0, int(self._clock()))
            self.session_id = f"session-{ts}"

        self._max_events = max_events if isinstance(max_events, int) and max_events > 0 else 5000
        self._base_dir = Path(base_dir) if base_dir is not None else None
        self._redact = redact
        redaction_cfg = _resolve_redaction_config(redact)
        self._middlewares: list[SessionEventMiddleware] = []
        if redaction_cfg is not None:
            self._middlewares.append(create_redaction_middleware(redaction_cfg))
        if middlewares:
            self._middlewares.extend(middlewares)

        self._seq = 0
        self._events: list[dict[str, Any]] = []

        if metadata:
            self.record("session_start", "system", "Session started", metadata)

    def record(
        self,
        kind: str,
        actor: str,
        summary: str,
        payload: Optional[dict[str, Any]] = None,
    ) -> dict[str, Any]:
        if kind not in VALID_EVENT_KINDS:
            raise ValueError(f"Unknown session event kind: {kind}")
        clean_actor = actor.strip() if isinstance(actor, str) and actor.strip() else "system"
        self._seq += 1
        raw_event = {
            "seq": self._seq,
            "ts": _format_iso_ms(self._clock()),
            "sessionId": self.session_id,
            "kind": kind,
            "actor": clean_actor,
            "summary": summary.strip(),
            "payload": _sanitize_json_value(payload) if isinstance(payload, dict) else {},
        }
        processed = apply_session_middleware(raw_event, self._middlewares)
        processed["payload"] = (
            _sanitize_json_value(processed.get("payload"))
            if isinstance(processed.get("payload"), dict)
            else {}
        )
        self._events.append(processed)
        if len(self._events) > self._max_events:
            self._events = self._events[-self._max_events :]
        return json.loads(json.dumps(processed))

    def get_events(
        self,
        *,
        kind: Optional[str] = None,
        actor: Optional[str] = None,
        since_seq: Optional[int] = None,
    ) -> list[dict[str, Any]]:
        results = []
        for ev in self._events:
            if kind is not None and ev["kind"] != kind:
                continue
            if actor is not None and ev["actor"] != actor:
                continue
            if since_seq is not None and ev["seq"] <= since_seq:
                continue
            results.append(json.loads(json.dumps(ev)))
        return results

    def count(self) -> int:
        return len(self._events)

    def to_jsonl(self, *, redact: Optional[Union[bool, RedactionConfig]] = None) -> str:
        effective = self._redact if redact is None else redact
        return export_session_jsonl(self._events, redact=effective)

    def to_markdown(
        self,
        *,
        title: Optional[str] = None,
        include_payload: bool = True,
        redact: Optional[Union[bool, RedactionConfig]] = None,
    ) -> str:
        effective = self._redact if redact is None else redact
        return export_session_markdown(
            self._events,
            title=title,
            include_payload=include_payload,
            redact=effective,
        )

    def save_jsonl(
        self,
        path: Optional[Path] = None,
        *,
        redact: Optional[Union[bool, RedactionConfig]] = None,
    ) -> Path:
        target = (
            Path(path)
            if path is not None
            else get_sessions_dir(self._base_dir) / f"{self.session_id}.jsonl"
        )
        _atomic_write_text(target, self.to_jsonl(redact=redact))
        return target

    def export_markdown(
        self,
        path: Path,
        *,
        title: Optional[str] = None,
        include_payload: bool = True,
        redact: Optional[Union[bool, RedactionConfig]] = None,
    ) -> Path:
        target = Path(path)
        _atomic_write_text(
            target,
            self.to_markdown(title=title, include_payload=include_payload, redact=redact),
        )
        return target

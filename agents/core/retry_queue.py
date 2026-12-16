"""Deterministic JSONL retry-queue and dead-letter store with exponential backoff,
max-attempts quarantine, and replay helpers.

Cross-runtime parity with src/utils/retry-queue.ts.
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import secrets
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable, Literal, Mapping, Optional, Sequence, Union

RETRY_QUEUE_SCHEMA_VERSION = 1
DEFAULT_RETRY_QUEUE_FILENAME = "retry-queue.jsonl"

RetryItemStatus = Literal["pending", "retry", "dead_letter", "succeeded"]
VALID_RETRY_STATUSES: tuple[RetryItemStatus, ...] = (
    "pending",
    "retry",
    "dead_letter",
    "succeeded",
)
_VALID_STATUS_SET = frozenset(VALID_RETRY_STATUSES)

DEFAULT_MAX_ATTEMPTS = 3

TimestampInput = Union[datetime, str, int, float]


class RetryQueueError(ValueError):
    """Raised on invalid retry-queue transitions, schema inputs, or lookup failures."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


@dataclass(frozen=True)
class RetryBackoffConfig:
    base_delay_ms: int = 5_000
    factor: float = 2.0
    max_delay_ms: int = 3_600_000
    jitter_ratio: float = 0.0

    def to_dict(self) -> dict[str, Any]:
        return {
            "baseDelayMs": self.base_delay_ms,
            "factor": self.factor,
            "maxDelayMs": self.max_delay_ms,
            "jitterRatio": self.jitter_ratio,
        }


DEFAULT_RETRY_BACKOFF = RetryBackoffConfig()


@dataclass(frozen=True)
class RetryErrorEntry:
    attempt: int
    at: str
    code: Optional[str]
    message: str
    retryable: bool

    def to_dict(self) -> dict[str, Any]:
        return {
            "at": self.at,
            "attempt": self.attempt,
            "code": self.code,
            "message": self.message,
            "retryable": self.retryable,
        }


@dataclass(frozen=True)
class RetryQueueItem:
    schema_version: int
    id: str
    kind: str
    platform: Optional[str]
    agent: Optional[str]
    status: RetryItemStatus
    payload: dict[str, Any]
    tags: list[str]
    attempts: int
    max_attempts: int
    created_at: str
    updated_at: str
    next_attempt_at: Optional[str]
    last_attempt_at: Optional[str]
    quarantined_at: Optional[str]
    succeeded_at: Optional[str]
    last_error: Optional[str]
    last_error_code: Optional[str]
    replayed_count: int
    errors: list[RetryErrorEntry] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return {
            "agent": self.agent,
            "attempts": self.attempts,
            "createdAt": self.created_at,
            "errors": [entry.to_dict() for entry in self.errors],
            "id": self.id,
            "kind": self.kind,
            "lastAttemptAt": self.last_attempt_at,
            "lastError": self.last_error,
            "lastErrorCode": self.last_error_code,
            "maxAttempts": self.max_attempts,
            "nextAttemptAt": self.next_attempt_at,
            "payload": _sanitize_payload(self.payload),
            "platform": self.platform,
            "quarantinedAt": self.quarantined_at,
            "replayedCount": self.replayed_count,
            "schemaVersion": self.schema_version,
            "status": self.status,
            "succeededAt": self.succeeded_at,
            "tags": list(self.tags),
            "updatedAt": self.updated_at,
        }


@dataclass(frozen=True)
class RetryQueueParseResult:
    items: list[RetryQueueItem]
    corrupt_lines: list[int]
    total_lines: int
    duplicate_ids_collapsed: int


@dataclass(frozen=True)
class RetryQueueLoadResult:
    file_path: str
    exists: bool
    items: list[RetryQueueItem]
    corrupt_lines: list[int]
    total_lines: int
    duplicate_ids_collapsed: int


@dataclass(frozen=True)
class ReplayBatchResult:
    items: list[RetryQueueItem]
    replayed: list[RetryQueueItem]
    replayed_ids: list[str]
    skipped_ids: list[str]
    dry_run: bool


@dataclass(frozen=True)
class PruneRetryItemsResult:
    kept: list[RetryQueueItem]
    pruned: list[RetryQueueItem]
    pruned_ids: list[str]
    dry_run: bool


@dataclass(frozen=True)
class RetryQueueSummary:
    total: int
    counts: dict[str, int]
    due_now: int
    by_kind: dict[str, int]
    by_platform: dict[str, int]
    by_error_code: dict[str, int]
    oldest_pending_at: Optional[str]
    oldest_dead_letter_at: Optional[str]

    def to_dict(self) -> dict[str, Any]:
        return {
            "total": self.total,
            "counts": dict(self.counts),
            "dueNow": self.due_now,
            "byKind": dict(self.by_kind),
            "byPlatform": dict(self.by_platform),
            "byErrorCode": dict(self.by_error_code),
            "oldestPendingAt": self.oldest_pending_at,
            "oldestDeadLetterAt": self.oldest_dead_letter_at,
        }


@dataclass(frozen=True)
class ProcessDueItemOutcome:
    id: str
    status: RetryItemStatus
    attempts: int
    next_attempt_at: Optional[str]
    error: Optional[str] = None


@dataclass(frozen=True)
class ProcessDueResult:
    processed: int
    succeeded_ids: list[str]
    retried_ids: list[str]
    quarantined_ids: list[str]
    outcomes: list[ProcessDueItemOutcome]


def _js_round(value: float) -> int:
    """Match JavaScript Math.round() half-toward-+infinity semantics."""
    return int(math.floor(value + 0.5))


def get_default_retry_queue_path(home_dir: Optional[Union[str, Path]] = None) -> Path:
    if home_dir is not None and str(home_dir).strip():
        return Path(str(home_dir).strip()) / DEFAULT_RETRY_QUEUE_FILENAME
    env_home = os.environ.get("MOLTUI_HOME", "").strip()
    base = Path(env_home) if env_home else Path.home() / ".moltui"
    return base / DEFAULT_RETRY_QUEUE_FILENAME


def _to_utc_datetime(value: Optional[TimestampInput] = None) -> datetime:
    if value is None:
        return datetime.now(timezone.utc)
    if isinstance(value, datetime):
        return (
            value.replace(tzinfo=timezone.utc)
            if value.tzinfo is None
            else value.astimezone(timezone.utc)
        )
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        if not math.isfinite(float(value)):
            raise RetryQueueError("invalid_timestamp", f"Invalid numeric timestamp: {value}")
        return datetime.fromtimestamp(float(value) / 1000.0, tz=timezone.utc)
    if isinstance(value, str):
        trimmed = value.strip()
        if not trimmed:
            raise RetryQueueError("invalid_timestamp", "Timestamp string cannot be empty")
        normalized = trimmed[:-1] + "+00:00" if trimmed.endswith("Z") else trimmed
        try:
            parsed = datetime.fromisoformat(normalized)
        except ValueError as exc:
            raise RetryQueueError("invalid_timestamp", f"Invalid ISO timestamp: {value}") from exc
        return (
            parsed.replace(tzinfo=timezone.utc)
            if parsed.tzinfo is None
            else parsed.astimezone(timezone.utc)
        )
    raise RetryQueueError("invalid_timestamp", f"Unsupported timestamp value: {value!r}")


def _format_utc_ms(dt: datetime) -> str:
    utc = dt.astimezone(timezone.utc)
    ms = utc.microsecond // 1000
    return utc.strftime("%Y-%m-%dT%H:%M:%S") + f".{ms:03d}Z"


def normalize_utc_timestamp(value: Optional[TimestampInput] = None) -> str:
    return _format_utc_ms(_to_utc_datetime(value))


def _normalize_optional_string(value: Any) -> Optional[str]:
    if not isinstance(value, str):
        return None
    trimmed = value.strip()
    return trimmed if trimmed else None


def _normalize_tags(tags: Optional[Sequence[str]]) -> list[str]:
    if not tags:
        return []
    seen: set[str] = set()
    for raw in tags:
        if not isinstance(raw, str):
            continue
        cleaned = raw.strip().lower()
        if cleaned:
            seen.add(cleaned)
    return sorted(seen)


def _sanitize_json_value(value: Any) -> Any:
    if value is None or isinstance(value, (bool, str)):
        return value
    if isinstance(value, int):
        return value
    if isinstance(value, float):
        if not math.isfinite(value):
            return None
        return 0 if value == 0.0 else value
    if isinstance(value, datetime):
        return _format_utc_ms(value)
    if isinstance(value, (list, tuple)):
        return [_sanitize_json_value(entry) for entry in value]
    if isinstance(value, Mapping):
        out: dict[str, Any] = {}
        for key in sorted(str(k) for k in value.keys()):
            out[key] = _sanitize_json_value(value[key])
        return out
    return str(value)


def _sanitize_payload(payload: Optional[Mapping[str, Any]]) -> dict[str, Any]:
    if not isinstance(payload, Mapping):
        return {}
    return _sanitize_json_value(payload)


def resolve_backoff_config(
    config: Optional[Union[RetryBackoffConfig, Mapping[str, Any]]] = None,
) -> RetryBackoffConfig:
    if config is None:
        return DEFAULT_RETRY_BACKOFF
    if isinstance(config, RetryBackoffConfig):
        base_delay_ms = config.base_delay_ms
        factor = config.factor
        max_delay_ms = config.max_delay_ms
        jitter_ratio = config.jitter_ratio
    else:
        base_delay_ms = config.get(
            "base_delay_ms", config.get("baseDelayMs", DEFAULT_RETRY_BACKOFF.base_delay_ms)
        )
        factor = config.get("factor", DEFAULT_RETRY_BACKOFF.factor)
        max_delay_ms = config.get(
            "max_delay_ms", config.get("maxDelayMs", DEFAULT_RETRY_BACKOFF.max_delay_ms)
        )
        jitter_ratio = config.get(
            "jitter_ratio", config.get("jitterRatio", DEFAULT_RETRY_BACKOFF.jitter_ratio)
        )

    if (
        isinstance(base_delay_ms, bool)
        or not isinstance(base_delay_ms, (int, float))
        or not math.isfinite(float(base_delay_ms))
        or base_delay_ms < 0
    ):
        raise RetryQueueError(
            "invalid_backoff", f"base_delay_ms must be >= 0 (got {base_delay_ms})"
        )
    if (
        isinstance(factor, bool)
        or not isinstance(factor, (int, float))
        or not math.isfinite(float(factor))
        or factor < 1
    ):
        raise RetryQueueError("invalid_backoff", f"factor must be >= 1 (got {factor})")
    if (
        isinstance(max_delay_ms, bool)
        or not isinstance(max_delay_ms, (int, float))
        or not math.isfinite(float(max_delay_ms))
        or max_delay_ms < 0
    ):
        raise RetryQueueError("invalid_backoff", f"max_delay_ms must be >= 0 (got {max_delay_ms})")
    if (
        isinstance(jitter_ratio, bool)
        or not isinstance(jitter_ratio, (int, float))
        or not math.isfinite(float(jitter_ratio))
        or jitter_ratio < 0
        or jitter_ratio > 1
    ):
        raise RetryQueueError(
            "invalid_backoff", f"jitter_ratio must be in [0, 1] (got {jitter_ratio})"
        )

    return RetryBackoffConfig(
        base_delay_ms=int(base_delay_ms),
        factor=float(factor),
        max_delay_ms=int(max_delay_ms),
        jitter_ratio=float(jitter_ratio),
    )


def compute_backoff_delay_ms(
    attempt: int,
    config: Optional[Union[RetryBackoffConfig, Mapping[str, Any]]] = None,
    deterministic_key: Optional[str] = None,
) -> int:
    if isinstance(attempt, bool) or not isinstance(attempt, int) or attempt < 1:
        raise RetryQueueError("invalid_attempt", f"attempt must be an integer >= 1 (got {attempt})")
    resolved = resolve_backoff_config(config)
    raw = min(
        resolved.max_delay_ms,
        _js_round(resolved.base_delay_ms * (resolved.factor ** (attempt - 1))),
    )
    if resolved.jitter_ratio == 0.0 or raw == 0:
        return raw
    key = f"{deterministic_key or ''}:{attempt}"
    digest = hashlib.sha256(key.encode("utf-8")).digest()
    uint32_val = int.from_bytes(digest[:4], byteorder="big", signed=False)
    unit = uint32_val / 0xFFFFFFFF
    jittered = _js_round(raw * (1.0 + unit * resolved.jitter_ratio))
    return min(resolved.max_delay_ms, jittered)


def serialize_retry_item(item: RetryQueueItem) -> str:
    return json.dumps(item.to_dict(), sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def create_retry_item(
    *,
    id: str,
    kind: str,
    payload: Optional[Mapping[str, Any]] = None,
    platform: Optional[str] = None,
    agent: Optional[str] = None,
    tags: Optional[Sequence[str]] = None,
    max_attempts: int = DEFAULT_MAX_ATTEMPTS,
    schedule_at: Optional[TimestampInput] = None,
    now: Optional[TimestampInput] = None,
) -> RetryQueueItem:
    cleaned_id = id.strip()
    if not cleaned_id:
        raise RetryQueueError("invalid_id", "Retry queue item id cannot be empty")
    cleaned_kind = kind.strip()
    if not cleaned_kind:
        raise RetryQueueError("invalid_kind", "Retry queue item kind cannot be empty")
    if isinstance(max_attempts, bool) or not isinstance(max_attempts, int) or max_attempts < 1:
        raise RetryQueueError(
            "invalid_max_attempts", f"max_attempts must be an integer >= 1 (got {max_attempts})"
        )

    now_iso = normalize_utc_timestamp(now)
    next_attempt_at = normalize_utc_timestamp(schedule_at) if schedule_at is not None else now_iso

    return RetryQueueItem(
        schema_version=RETRY_QUEUE_SCHEMA_VERSION,
        id=cleaned_id,
        kind=cleaned_kind,
        platform=_normalize_optional_string(platform),
        agent=_normalize_optional_string(agent),
        status="pending",
        payload=_sanitize_payload(payload),
        tags=_normalize_tags(tags),
        attempts=0,
        max_attempts=max_attempts,
        created_at=now_iso,
        updated_at=now_iso,
        next_attempt_at=next_attempt_at,
        last_attempt_at=None,
        quarantined_at=None,
        succeeded_at=None,
        last_error=None,
        last_error_code=None,
        replayed_count=0,
        errors=[],
    )


def record_retry_failure(
    item: RetryQueueItem,
    *,
    message: str,
    code: Optional[str] = None,
    retryable: bool = True,
    retry_after_ms: Optional[float] = None,
    now: Optional[TimestampInput] = None,
    backoff: Optional[Union[RetryBackoffConfig, Mapping[str, Any]]] = None,
) -> RetryQueueItem:
    if item.status == "succeeded":
        raise RetryQueueError(
            "already_succeeded", f"Cannot record failure for succeeded item {item.id}"
        )
    if item.status == "dead_letter":
        raise RetryQueueError(
            "already_dead_letter",
            f"Cannot record failure for dead-letter item {item.id}; replay it first",
        )

    now_dt = _to_utc_datetime(now)
    now_iso = _format_utc_ms(now_dt)
    cleaned_msg = message.strip() or "Unknown error"
    cleaned_code = _normalize_optional_string(code)
    next_attempts = item.attempts + 1

    error_entry = RetryErrorEntry(
        attempt=next_attempts,
        at=now_iso,
        code=cleaned_code,
        message=cleaned_msg,
        retryable=bool(retryable),
    )

    should_quarantine = (not retryable) or (next_attempts >= item.max_attempts)
    next_attempt_at: Optional[str] = None
    if not should_quarantine:
        resolved = resolve_backoff_config(backoff)
        if (
            retry_after_ms is not None
            and not isinstance(retry_after_ms, bool)
            and math.isfinite(float(retry_after_ms))
        ):
            delay_ms = min(resolved.max_delay_ms, max(0, _js_round(float(retry_after_ms))))
        else:
            delay_ms = compute_backoff_delay_ms(next_attempts, resolved, item.id)
        next_attempt_at = _format_utc_ms(now_dt + timedelta(milliseconds=delay_ms))

    next_status: RetryItemStatus = "dead_letter" if should_quarantine else "retry"
    return RetryQueueItem(
        schema_version=item.schema_version,
        id=item.id,
        kind=item.kind,
        platform=item.platform,
        agent=item.agent,
        status=next_status,
        payload=_sanitize_payload(item.payload),
        tags=list(item.tags),
        attempts=next_attempts,
        max_attempts=item.max_attempts,
        created_at=item.created_at,
        updated_at=now_iso,
        next_attempt_at=next_attempt_at,
        last_attempt_at=now_iso,
        quarantined_at=now_iso if should_quarantine else None,
        succeeded_at=item.succeeded_at,
        last_error=cleaned_msg,
        last_error_code=cleaned_code,
        replayed_count=item.replayed_count,
        errors=[*item.errors, error_entry],
    )


def record_retry_success(
    item: RetryQueueItem,
    *,
    now: Optional[TimestampInput] = None,
    increment_attempt: bool = True,
) -> RetryQueueItem:
    if item.status == "dead_letter":
        raise RetryQueueError(
            "already_dead_letter",
            f"Cannot mark dead-letter item {item.id} succeeded without replaying it first",
        )
    now_iso = normalize_utc_timestamp(now)
    attempts = item.attempts + 1 if increment_attempt else item.attempts
    return RetryQueueItem(
        schema_version=item.schema_version,
        id=item.id,
        kind=item.kind,
        platform=item.platform,
        agent=item.agent,
        status="succeeded",
        payload=_sanitize_payload(item.payload),
        tags=list(item.tags),
        attempts=attempts,
        max_attempts=item.max_attempts,
        created_at=item.created_at,
        updated_at=now_iso,
        next_attempt_at=None,
        last_attempt_at=now_iso,
        quarantined_at=None,
        succeeded_at=now_iso,
        last_error=item.last_error,
        last_error_code=item.last_error_code,
        replayed_count=item.replayed_count,
        errors=list(item.errors),
    )


def is_retry_item_due(item: RetryQueueItem, now: Optional[TimestampInput] = None) -> bool:
    if item.status not in ("pending", "retry"):
        return False
    if item.next_attempt_at is None:
        return True
    return _to_utc_datetime(item.next_attempt_at) <= _to_utc_datetime(now)


def replay_dead_letter_item(
    item: RetryQueueItem,
    *,
    now: Optional[TimestampInput] = None,
    schedule_at: Optional[TimestampInput] = None,
    reset_attempts: bool = True,
    max_attempts: Optional[int] = None,
    clear_errors: bool = False,
    force: bool = False,
) -> RetryQueueItem:
    if item.status != "dead_letter" and not force:
        raise RetryQueueError(
            "not_dead_letter",
            f'Item {item.id} has status "{item.status}" and is not in dead_letter',
        )
    now_iso = normalize_utc_timestamp(now)
    next_attempt_at = normalize_utc_timestamp(schedule_at) if schedule_at is not None else now_iso
    resolved_max = item.max_attempts if max_attempts is None else max_attempts
    if isinstance(resolved_max, bool) or not isinstance(resolved_max, int) or resolved_max < 1:
        raise RetryQueueError(
            "invalid_max_attempts",
            f"max_attempts must be an integer >= 1 (got {resolved_max})",
        )
    attempts = 0 if reset_attempts else item.attempts
    if not reset_attempts and resolved_max <= attempts:
        resolved_max = attempts + 1

    return RetryQueueItem(
        schema_version=item.schema_version,
        id=item.id,
        kind=item.kind,
        platform=item.platform,
        agent=item.agent,
        status="pending",
        payload=_sanitize_payload(item.payload),
        tags=list(item.tags),
        attempts=attempts,
        max_attempts=resolved_max,
        created_at=item.created_at,
        updated_at=now_iso,
        next_attempt_at=next_attempt_at,
        last_attempt_at=item.last_attempt_at,
        quarantined_at=None,
        succeeded_at=None,
        last_error=item.last_error,
        last_error_code=item.last_error_code,
        replayed_count=item.replayed_count + 1,
        errors=[] if clear_errors else list(item.errors),
    )


def _sort_items_deterministic(items: Sequence[RetryQueueItem]) -> list[RetryQueueItem]:
    return sorted(items, key=lambda x: (x.next_attempt_at or x.created_at, x.created_at, x.id))


def _sort_items_for_persistence(items: Sequence[RetryQueueItem]) -> list[RetryQueueItem]:
    return sorted(items, key=lambda x: (x.created_at, x.id))


def filter_retry_items(
    items: Sequence[RetryQueueItem],
    *,
    status: Optional[Union[RetryItemStatus, Sequence[RetryItemStatus]]] = None,
    ids: Optional[Sequence[str]] = None,
    kind: Optional[str] = None,
    platform: Optional[str] = None,
    agent: Optional[str] = None,
    tags: Optional[Sequence[str]] = None,
    tag_mode: Literal["any", "all"] = "all",
    error_code: Optional[str] = None,
    search: Optional[str] = None,
    quarantined_before: Optional[TimestampInput] = None,
    quarantined_after: Optional[TimestampInput] = None,
    updated_before: Optional[TimestampInput] = None,
    updated_after: Optional[TimestampInput] = None,
    due_only: bool = False,
    now: Optional[TimestampInput] = None,
    limit: Optional[int] = None,
) -> list[RetryQueueItem]:
    if status is None:
        status_set: Optional[set[str]] = None
    elif isinstance(status, str):
        status_set = {status}
    else:
        status_set = set(status)

    id_set = {entry.strip() for entry in ids} if ids else None
    kind_norm = kind.strip().lower() if kind else None
    platform_norm = platform.strip().lower() if platform else None
    agent_norm = agent.strip().lower() if agent else None
    error_code_norm = error_code.strip().lower() if error_code else None
    search_norm = search.strip().lower() if search else None
    required_tags = _normalize_tags(tags)

    q_before = _to_utc_datetime(quarantined_before) if quarantined_before is not None else None
    q_after = _to_utc_datetime(quarantined_after) if quarantined_after is not None else None
    u_before = _to_utc_datetime(updated_before) if updated_before is not None else None
    u_after = _to_utc_datetime(updated_after) if updated_after is not None else None

    matched: list[RetryQueueItem] = []
    for item in items:
        if status_set is not None and item.status not in status_set:
            continue
        if id_set is not None and item.id not in id_set:
            continue
        if kind_norm is not None and item.kind.lower() != kind_norm:
            continue
        if platform_norm is not None and (item.platform or "").lower() != platform_norm:
            continue
        if agent_norm is not None and (item.agent or "").lower() != agent_norm:
            continue
        if error_code_norm is not None and (item.last_error_code or "").lower() != error_code_norm:
            continue

        if required_tags:
            item_tags = set(item.tags)
            ok = (
                any(tag in item_tags for tag in required_tags)
                if tag_mode == "any"
                else all(tag in item_tags for tag in required_tags)
            )
            if not ok:
                continue

        if q_before is not None or q_after is not None:
            if not item.quarantined_at:
                continue
            q_dt = _to_utc_datetime(item.quarantined_at)
            if q_before is not None and q_dt > q_before:
                continue
            if q_after is not None and q_dt < q_after:
                continue

        if u_before is not None or u_after is not None:
            u_dt = _to_utc_datetime(item.updated_at)
            if u_before is not None and u_dt > u_before:
                continue
            if u_after is not None and u_dt < u_after:
                continue

        if due_only and not is_retry_item_due(item, now):
            continue

        if search_norm is not None:
            haystack = " ".join(
                [
                    item.id,
                    item.kind,
                    item.platform or "",
                    item.agent or "",
                    item.last_error or "",
                    item.last_error_code or "",
                    " ".join(item.tags),
                    json.dumps(item.payload, sort_keys=True, separators=(",", ":")),
                ]
            ).lower()
            if search_norm not in haystack:
                continue

        matched.append(item)

    sorted_items = _sort_items_deterministic(matched)
    if limit is not None and limit >= 0:
        return sorted_items[:limit]
    return sorted_items


def select_due_retry_items(
    items: Sequence[RetryQueueItem],
    *,
    kind: Optional[str] = None,
    platform: Optional[str] = None,
    agent: Optional[str] = None,
    tags: Optional[Sequence[str]] = None,
    tag_mode: Literal["any", "all"] = "all",
    now: Optional[TimestampInput] = None,
    limit: Optional[int] = None,
) -> list[RetryQueueItem]:
    return filter_retry_items(
        items,
        status=("pending", "retry"),
        kind=kind,
        platform=platform,
        agent=agent,
        tags=tags,
        tag_mode=tag_mode,
        due_only=True,
        now=now,
        limit=limit,
    )


def replay_dead_letter_batch(
    items: Sequence[RetryQueueItem],
    *,
    ids: Optional[Sequence[str]] = None,
    kind: Optional[str] = None,
    platform: Optional[str] = None,
    agent: Optional[str] = None,
    tags: Optional[Sequence[str]] = None,
    tag_mode: Literal["any", "all"] = "all",
    error_code: Optional[str] = None,
    search: Optional[str] = None,
    limit: Optional[int] = None,
    now: Optional[TimestampInput] = None,
    schedule_at: Optional[TimestampInput] = None,
    reset_attempts: bool = True,
    max_attempts: Optional[int] = None,
    clear_errors: bool = False,
    force: bool = False,
    dry_run: bool = False,
) -> ReplayBatchResult:
    candidates = filter_retry_items(
        items,
        status=None if force else "dead_letter",
        ids=ids,
        kind=kind,
        platform=platform,
        agent=agent,
        tags=tags,
        tag_mode=tag_mode,
        error_code=error_code,
        search=search,
        limit=limit,
    )
    target_ids = {entry.id for entry in candidates}

    next_items: list[RetryQueueItem] = []
    replayed: list[RetryQueueItem] = []
    replayed_ids: list[str] = []
    skipped_ids: list[str] = []

    for item in items:
        if item.id not in target_ids:
            next_items.append(item)
            continue
        if item.status != "dead_letter" and not force:
            skipped_ids.append(item.id)
            next_items.append(item)
            continue
        updated = replay_dead_letter_item(
            item,
            now=now,
            schedule_at=schedule_at,
            reset_attempts=reset_attempts,
            max_attempts=max_attempts,
            clear_errors=clear_errors,
            force=force,
        )
        replayed.append(updated)
        replayed_ids.append(updated.id)
        next_items.append(item if dry_run else updated)

    return ReplayBatchResult(
        items=next_items,
        replayed=replayed,
        replayed_ids=replayed_ids,
        skipped_ids=skipped_ids,
        dry_run=dry_run,
    )


def prune_retry_items(
    items: Sequence[RetryQueueItem],
    *,
    statuses: Optional[Sequence[RetryItemStatus]] = None,
    ids: Optional[Sequence[str]] = None,
    kind: Optional[str] = None,
    platform: Optional[str] = None,
    agent: Optional[str] = None,
    error_code: Optional[str] = None,
    older_than_ms: Optional[float] = None,
    before: Optional[TimestampInput] = None,
    now: Optional[TimestampInput] = None,
    dry_run: bool = False,
) -> PruneRetryItemsResult:
    status_set = set(statuses) if statuses else {"dead_letter"}
    id_set = {entry.strip() for entry in ids} if ids else None
    kind_norm = kind.strip().lower() if kind else None
    platform_norm = platform.strip().lower() if platform else None
    agent_norm = agent.strip().lower() if agent else None
    error_code_norm = error_code.strip().lower() if error_code else None

    cutoff_dt: Optional[datetime] = None
    if before is not None:
        cutoff_dt = _to_utc_datetime(before)
    elif older_than_ms is not None:
        if (
            isinstance(older_than_ms, bool)
            or not math.isfinite(float(older_than_ms))
            or older_than_ms < 0
        ):
            raise RetryQueueError(
                "invalid_older_than", f"older_than_ms must be >= 0 (got {older_than_ms})"
            )
        cutoff_dt = _to_utc_datetime(now) - timedelta(milliseconds=float(older_than_ms))

    kept: list[RetryQueueItem] = []
    pruned: list[RetryQueueItem] = []
    pruned_ids: list[str] = []

    for item in items:
        matches = item.status in status_set
        if matches and id_set is not None and item.id not in id_set:
            matches = False
        if matches and kind_norm is not None and item.kind.lower() != kind_norm:
            matches = False
        if matches and platform_norm is not None and (item.platform or "").lower() != platform_norm:
            matches = False
        if matches and agent_norm is not None and (item.agent or "").lower() != agent_norm:
            matches = False
        if (
            matches
            and error_code_norm is not None
            and (item.last_error_code or "").lower() != error_code_norm
        ):
            matches = False
        if matches and cutoff_dt is not None:
            ref_iso = item.quarantined_at or item.succeeded_at or item.updated_at
            if _to_utc_datetime(ref_iso) > cutoff_dt:
                matches = False

        if matches:
            pruned.append(item)
            pruned_ids.append(item.id)
            if dry_run:
                kept.append(item)
        else:
            kept.append(item)

    return PruneRetryItemsResult(
        kept=kept,
        pruned=pruned,
        pruned_ids=pruned_ids,
        dry_run=dry_run,
    )


def summarize_retry_queue(
    items: Sequence[RetryQueueItem],
    now: Optional[TimestampInput] = None,
) -> RetryQueueSummary:
    counts = {
        "pending": 0,
        "retry": 0,
        "dead_letter": 0,
        "succeeded": 0,
    }
    by_kind: dict[str, int] = {}
    by_platform: dict[str, int] = {}
    by_error_code: dict[str, int] = {}
    due_now = 0
    oldest_pending: Optional[str] = None
    oldest_dead_letter: Optional[str] = None

    for item in items:
        counts[item.status] += 1
        by_kind[item.kind] = by_kind.get(item.kind, 0) + 1
        if item.platform:
            by_platform[item.platform] = by_platform.get(item.platform, 0) + 1
        if item.last_error_code:
            by_error_code[item.last_error_code] = by_error_code.get(item.last_error_code, 0) + 1
        if is_retry_item_due(item, now):
            due_now += 1
        if item.status in ("pending", "retry"):
            if oldest_pending is None or item.created_at < oldest_pending:
                oldest_pending = item.created_at
        if item.status == "dead_letter":
            q_at = item.quarantined_at or item.updated_at
            if oldest_dead_letter is None or q_at < oldest_dead_letter:
                oldest_dead_letter = q_at

    return RetryQueueSummary(
        total=len(items),
        counts=counts,
        due_now=due_now,
        by_kind=dict(sorted(by_kind.items())),
        by_platform=dict(sorted(by_platform.items())),
        by_error_code=dict(sorted(by_error_code.items())),
        oldest_pending_at=oldest_pending,
        oldest_dead_letter_at=oldest_dead_letter,
    )


def _parse_error_entry(raw: Any) -> Optional[RetryErrorEntry]:
    if not isinstance(raw, Mapping):
        return None
    attempt = raw.get("attempt")
    at = raw.get("at")
    message = raw.get("message")
    retryable = raw.get("retryable")
    if (
        isinstance(attempt, bool)
        or not isinstance(attempt, int)
        or attempt < 1
        or not isinstance(at, str)
        or not isinstance(message, str)
        or not isinstance(retryable, bool)
    ):
        return None
    try:
        return RetryErrorEntry(
            attempt=attempt,
            at=normalize_utc_timestamp(at),
            code=_normalize_optional_string(raw.get("code")),
            message=message,
            retryable=retryable,
        )
    except RetryQueueError:
        return None


def _parse_retry_item_object(raw: Any) -> Optional[RetryQueueItem]:
    if not isinstance(raw, Mapping):
        return None
    item_id = raw.get("id")
    kind = raw.get("kind")
    status = raw.get("status")
    if (
        not isinstance(item_id, str)
        or not item_id.strip()
        or not isinstance(kind, str)
        or not kind.strip()
        or not isinstance(status, str)
        or status not in _VALID_STATUS_SET
    ):
        return None

    attempts = raw.get("attempts")
    max_attempts = raw.get("maxAttempts", raw.get("max_attempts"))
    replayed_count = raw.get("replayedCount", raw.get("replayed_count", 0))
    schema_version = raw.get("schemaVersion", raw.get("schema_version", RETRY_QUEUE_SCHEMA_VERSION))
    if (
        isinstance(attempts, bool)
        or not isinstance(attempts, int)
        or attempts < 0
        or isinstance(max_attempts, bool)
        or not isinstance(max_attempts, int)
        or max_attempts < 1
        or isinstance(replayed_count, bool)
        or not isinstance(replayed_count, int)
        or replayed_count < 0
        or isinstance(schema_version, bool)
        or not isinstance(schema_version, int)
        or schema_version < 1
    ):
        return None

    created_raw = raw.get("createdAt", raw.get("created_at"))
    updated_raw = raw.get("updatedAt", raw.get("updated_at"))
    if not isinstance(created_raw, str) or not isinstance(updated_raw, str):
        return None

    raw_payload = raw.get("payload")
    if raw_payload is not None and not isinstance(raw_payload, Mapping):
        return None

    raw_errors = raw.get("errors", [])
    if not isinstance(raw_errors, list):
        return None
    errors: list[RetryErrorEntry] = []
    for entry in raw_errors:
        parsed_entry = _parse_error_entry(entry)
        if parsed_entry is None:
            return None
        errors.append(parsed_entry)

    try:
        created_at = normalize_utc_timestamp(created_raw)
        updated_at = normalize_utc_timestamp(updated_raw)

        next_raw = raw.get("nextAttemptAt", raw.get("next_attempt_at"))
        last_raw = raw.get("lastAttemptAt", raw.get("last_attempt_at"))
        quarantined_raw = raw.get("quarantinedAt", raw.get("quarantined_at"))
        succeeded_raw = raw.get("succeededAt", raw.get("succeeded_at"))

        next_attempt_at = normalize_utc_timestamp(next_raw) if isinstance(next_raw, str) else None
        last_attempt_at = normalize_utc_timestamp(last_raw) if isinstance(last_raw, str) else None
        quarantined_at = (
            normalize_utc_timestamp(quarantined_raw) if isinstance(quarantined_raw, str) else None
        )
        succeeded_at = (
            normalize_utc_timestamp(succeeded_raw) if isinstance(succeeded_raw, str) else None
        )
    except RetryQueueError:
        return None

    raw_tags = raw.get("tags", [])
    tags = _normalize_tags(raw_tags) if isinstance(raw_tags, list) else []

    return RetryQueueItem(
        schema_version=schema_version,
        id=item_id.strip(),
        kind=kind.strip(),
        platform=_normalize_optional_string(raw.get("platform")),
        agent=_normalize_optional_string(raw.get("agent")),
        status=status,  # type: ignore[arg-type]
        payload=_sanitize_payload(raw_payload),
        tags=tags,
        attempts=attempts,
        max_attempts=max_attempts,
        created_at=created_at,
        updated_at=updated_at,
        next_attempt_at=next_attempt_at,
        last_attempt_at=last_attempt_at,
        quarantined_at=quarantined_at,
        succeeded_at=succeeded_at,
        last_error=_normalize_optional_string(raw.get("lastError", raw.get("last_error"))),
        last_error_code=_normalize_optional_string(
            raw.get("lastErrorCode", raw.get("last_error_code"))
        ),
        replayed_count=replayed_count,
        errors=errors,
    )


def parse_retry_queue_jsonl(content: str) -> RetryQueueParseResult:
    by_id: dict[str, RetryQueueItem] = {}
    corrupt_lines: list[int] = []
    total_lines = 0
    duplicate_ids_collapsed = 0

    for idx, raw_line in enumerate(content.splitlines(), start=1):
        line = raw_line.strip()
        if not line:
            continue
        total_lines += 1
        try:
            parsed = json.loads(line)
        except json.JSONDecodeError:
            corrupt_lines.append(idx)
            continue
        item = _parse_retry_item_object(parsed)
        if item is None:
            corrupt_lines.append(idx)
            continue
        if item.id in by_id:
            duplicate_ids_collapsed += 1
        by_id[item.id] = item

    return RetryQueueParseResult(
        items=_sort_items_for_persistence(list(by_id.values())),
        corrupt_lines=corrupt_lines,
        total_lines=total_lines,
        duplicate_ids_collapsed=duplicate_ids_collapsed,
    )


def load_retry_queue_file(file_path: Union[str, Path]) -> RetryQueueLoadResult:
    path = Path(file_path)
    if not path.exists():
        return RetryQueueLoadResult(
            file_path=str(path),
            exists=False,
            items=[],
            corrupt_lines=[],
            total_lines=0,
            duplicate_ids_collapsed=0,
        )
    content = path.read_text(encoding="utf-8")
    parsed = parse_retry_queue_jsonl(content)
    return RetryQueueLoadResult(
        file_path=str(path),
        exists=True,
        items=parsed.items,
        corrupt_lines=parsed.corrupt_lines,
        total_lines=parsed.total_lines,
        duplicate_ids_collapsed=parsed.duplicate_ids_collapsed,
    )


def save_retry_queue_file(file_path: Union[str, Path], items: Sequence[RetryQueueItem]) -> None:
    path = Path(file_path)
    path.parent.mkdir(parents=True, exist_ok=True)
    sorted_items = _sort_items_for_persistence(items)
    body = (
        ""
        if not sorted_items
        else "\n".join(serialize_retry_item(item) for item in sorted_items) + "\n"
    )
    tmp_path = path.parent / f".{path.name}.{os.getpid()}.{secrets.token_hex(4)}.tmp"
    try:
        tmp_path.write_text(body, encoding="utf-8")
        os.replace(tmp_path, path)
    except Exception:
        try:
            if tmp_path.exists():
                tmp_path.unlink()
        except OSError:
            pass
        raise


def append_retry_queue_item(file_path: Union[str, Path], item: RetryQueueItem) -> None:
    path = Path(file_path)
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a", encoding="utf-8") as handle:
        handle.write(serialize_retry_item(item) + "\n")


class RetryQueueStore:
    """Persistent JSONL retry-queue and dead-letter store."""

    def __init__(
        self,
        file_path: Optional[Union[str, Path]] = None,
        *,
        backoff: Optional[Union[RetryBackoffConfig, Mapping[str, Any]]] = None,
        default_max_attempts: int = DEFAULT_MAX_ATTEMPTS,
        now: Optional[Callable[[], TimestampInput]] = None,
    ) -> None:
        self.file_path = (
            Path(file_path)
            if file_path is not None and str(file_path).strip()
            else get_default_retry_queue_path()
        )
        self.backoff = resolve_backoff_config(backoff)
        if (
            isinstance(default_max_attempts, bool)
            or not isinstance(default_max_attempts, int)
            or default_max_attempts < 1
        ):
            raise RetryQueueError(
                "invalid_max_attempts",
                f"default_max_attempts must be an integer >= 1 (got {default_max_attempts})",
            )
        self.default_max_attempts = default_max_attempts
        self._clock: Callable[[], TimestampInput] = now or (lambda: datetime.now(timezone.utc))

    def load(self) -> RetryQueueLoadResult:
        return load_retry_queue_file(self.file_path)

    def save(self, items: Sequence[RetryQueueItem]) -> None:
        save_retry_queue_file(self.file_path, items)

    def enqueue(
        self,
        *,
        id: str,
        kind: str,
        payload: Optional[Mapping[str, Any]] = None,
        platform: Optional[str] = None,
        agent: Optional[str] = None,
        tags: Optional[Sequence[str]] = None,
        max_attempts: Optional[int] = None,
        schedule_at: Optional[TimestampInput] = None,
        now: Optional[TimestampInput] = None,
    ) -> RetryQueueItem:
        loaded = self.load()
        cleaned_id = id.strip()
        if any(existing.id == cleaned_id for existing in loaded.items):
            raise RetryQueueError(
                "duplicate_id", f"Retry queue item already exists with id: {cleaned_id}"
            )
        item = create_retry_item(
            id=cleaned_id,
            kind=kind,
            payload=payload,
            platform=platform,
            agent=agent,
            tags=tags,
            max_attempts=self.default_max_attempts if max_attempts is None else max_attempts,
            schedule_at=schedule_at,
            now=self._clock() if now is None else now,
        )
        self.save([*loaded.items, item])
        return item

    def get(self, item_id: str) -> Optional[RetryQueueItem]:
        cleaned = item_id.strip()
        for item in self.load().items:
            if item.id == cleaned:
                return item
        return None

    def list(self, **kwargs: Any) -> list[RetryQueueItem]:
        loaded = self.load()
        if "now" not in kwargs or kwargs["now"] is None:
            kwargs["now"] = self._clock()
        return filter_retry_items(loaded.items, **kwargs)

    def get_due(self, **kwargs: Any) -> list[RetryQueueItem]:
        loaded = self.load()
        if "now" not in kwargs or kwargs["now"] is None:
            kwargs["now"] = self._clock()
        return select_due_retry_items(loaded.items, **kwargs)

    def mark_failure(
        self,
        item_id: str,
        *,
        message: str,
        code: Optional[str] = None,
        retryable: bool = True,
        retry_after_ms: Optional[float] = None,
        now: Optional[TimestampInput] = None,
        backoff: Optional[Union[RetryBackoffConfig, Mapping[str, Any]]] = None,
    ) -> RetryQueueItem:
        loaded = self.load()
        cleaned = item_id.strip()
        idx = next((i for i, entry in enumerate(loaded.items) if entry.id == cleaned), -1)
        if idx == -1:
            raise RetryQueueError("not_found", f"Retry queue item not found: {item_id}")
        updated = record_retry_failure(
            loaded.items[idx],
            message=message,
            code=code,
            retryable=retryable,
            retry_after_ms=retry_after_ms,
            now=self._clock() if now is None else now,
            backoff=self.backoff if backoff is None else backoff,
        )
        next_items = list(loaded.items)
        next_items[idx] = updated
        self.save(next_items)
        return updated

    def mark_success(
        self,
        item_id: str,
        *,
        now: Optional[TimestampInput] = None,
        increment_attempt: bool = True,
    ) -> RetryQueueItem:
        loaded = self.load()
        cleaned = item_id.strip()
        idx = next((i for i, entry in enumerate(loaded.items) if entry.id == cleaned), -1)
        if idx == -1:
            raise RetryQueueError("not_found", f"Retry queue item not found: {item_id}")
        updated = record_retry_success(
            loaded.items[idx],
            now=self._clock() if now is None else now,
            increment_attempt=increment_attempt,
        )
        next_items = list(loaded.items)
        next_items[idx] = updated
        self.save(next_items)
        return updated

    def replay_dead_letter(self, **kwargs: Any) -> ReplayBatchResult:
        loaded = self.load()
        if "now" not in kwargs or kwargs["now"] is None:
            kwargs["now"] = self._clock()
        result = replay_dead_letter_batch(loaded.items, **kwargs)
        if not result.dry_run and result.replayed_ids:
            self.save(result.items)
        return result

    def prune(self, **kwargs: Any) -> PruneRetryItemsResult:
        loaded = self.load()
        if "now" not in kwargs or kwargs["now"] is None:
            kwargs["now"] = self._clock()
        result = prune_retry_items(loaded.items, **kwargs)
        if not result.dry_run and result.pruned_ids:
            self.save(result.kept)
        return result

    def summarize(self, now: Optional[TimestampInput] = None) -> RetryQueueSummary:
        loaded = self.load()
        return summarize_retry_queue(loaded.items, self._clock() if now is None else now)

    def process_due(
        self,
        handler: Callable[[RetryQueueItem], None],
        *,
        kind: Optional[str] = None,
        platform: Optional[str] = None,
        agent: Optional[str] = None,
        tags: Optional[Sequence[str]] = None,
        limit: Optional[int] = None,
        now: Optional[TimestampInput] = None,
        backoff: Optional[Union[RetryBackoffConfig, Mapping[str, Any]]] = None,
    ) -> ProcessDueResult:
        now_val = self._clock() if now is None else now
        due = self.get_due(
            kind=kind,
            platform=platform,
            agent=agent,
            tags=tags,
            limit=limit,
            now=now_val,
        )
        succeeded_ids: list[str] = []
        retried_ids: list[str] = []
        quarantined_ids: list[str] = []
        outcomes: list[ProcessDueItemOutcome] = []

        for item in due:
            try:
                handler(item)
                done = self.mark_success(item.id, now=now_val)
                succeeded_ids.append(done.id)
                outcomes.append(
                    ProcessDueItemOutcome(
                        id=done.id,
                        status=done.status,
                        attempts=done.attempts,
                        next_attempt_at=done.next_attempt_at,
                    )
                )
            except Exception as exc:
                code = getattr(exc, "code", None)
                if not isinstance(code, str):
                    code = None
                retryable = getattr(exc, "retryable", True)
                if not isinstance(retryable, bool):
                    retryable = True
                failed = self.mark_failure(
                    item.id,
                    message=str(exc) or exc.__class__.__name__,
                    code=code,
                    retryable=retryable,
                    now=now_val,
                    backoff=self.backoff if backoff is None else backoff,
                )
                if failed.status == "dead_letter":
                    quarantined_ids.append(failed.id)
                else:
                    retried_ids.append(failed.id)
                outcomes.append(
                    ProcessDueItemOutcome(
                        id=failed.id,
                        status=failed.status,
                        attempts=failed.attempts,
                        next_attempt_at=failed.next_attempt_at,
                        error=failed.last_error,
                    )
                )

        return ProcessDueResult(
            processed=len(due),
            succeeded_ids=succeeded_ids,
            retried_ids=retried_ids,
            quarantined_ids=quarantined_ids,
            outcomes=outcomes,
        )

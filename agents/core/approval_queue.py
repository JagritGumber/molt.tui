"""Deterministic draft approval-queue state machine with audit trail and filtering.

Cross-runtime parity with src/agents/approval-queue.ts.
Manages pending, approved, revised, rejected, and expired transitions with
canonical UTC timestamps, TTL expiry sweeps, and atomic JSON persistence.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Mapping, Optional, Sequence, Union

APPROVAL_STATUSES: tuple[str, ...] = (
    "pending",
    "approved",
    "revised",
    "rejected",
    "expired",
)

DEFAULT_APPROVAL_TTL_MS = 48 * 60 * 60 * 1000
EXPIRING_SOON_WINDOW_MS = 24 * 60 * 60 * 1000

ALLOWED_APPROVAL_TRANSITIONS: dict[str, tuple[str, ...]] = {
    "pending": ("approved", "revised", "rejected", "expired"),
    "revised": ("pending", "approved", "revised", "rejected", "expired"),
    "approved": ("revised", "rejected", "expired"),
    "rejected": ("revised",),
    "expired": (),
}

_VALID_STATUS_SET = frozenset(APPROVAL_STATUSES)
_VALID_PRIORITY_SET = frozenset({"low", "med", "high"})
_PRIORITY_RANK: dict[str, int] = {"high": 3, "med": 2, "low": 1}
_SAFE_ID_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$")


class ApprovalTransitionError(ValueError):
    """Raised when a draft transition or validation rule is violated."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


@dataclass(frozen=True)
class ApprovalAuditEntry:
    seq: int
    at: str
    from_status: Optional[str]
    to_status: str
    actor: str
    reason: str
    revision: int
    content_hash: str
    note: Optional[str] = None

    def to_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "seq": self.seq,
            "at": self.at,
            "fromStatus": self.from_status,
            "toStatus": self.to_status,
            "actor": self.actor,
            "reason": self.reason,
            "revision": self.revision,
            "contentHash": self.content_hash,
        }
        if self.note:
            payload["note"] = self.note
        return payload

    @classmethod
    def from_dict(cls, raw: Mapping[str, Any]) -> ApprovalAuditEntry:
        return cls(
            seq=int(raw.get("seq", 1)),
            at=str(raw["at"]),
            from_status=raw.get("fromStatus"),
            to_status=str(raw["toStatus"]),
            actor=str(raw["actor"]),
            reason=str(raw.get("reason", "")),
            revision=int(raw.get("revision", 1)),
            content_hash=str(raw.get("contentHash", "")),
            note=raw.get("note") if isinstance(raw.get("note"), str) else None,
        )


@dataclass(frozen=True)
class ApprovalDraft:
    id: str
    agent: str
    platform: str
    content: str
    status: str
    priority: str
    tags: tuple[str, ...]
    revision: int
    created_at: str
    updated_at: str
    expires_at: Optional[str]
    approved_at: Optional[str]
    rejected_at: Optional[str]
    expired_at: Optional[str]
    history: tuple[ApprovalAuditEntry, ...] = field(default_factory=tuple)

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "agent": self.agent,
            "platform": self.platform,
            "content": self.content,
            "status": self.status,
            "priority": self.priority,
            "tags": list(self.tags),
            "revision": self.revision,
            "createdAt": self.created_at,
            "updatedAt": self.updated_at,
            "expiresAt": self.expires_at,
            "approvedAt": self.approved_at,
            "rejectedAt": self.rejected_at,
            "expiredAt": self.expired_at,
            "history": [entry.to_dict() for entry in self.history],
        }

    @classmethod
    def from_dict(cls, raw: Mapping[str, Any]) -> ApprovalDraft:
        raw_history = raw.get("history")
        history_entries: list[ApprovalAuditEntry] = []
        if isinstance(raw_history, list):
            for item in raw_history:
                if isinstance(item, Mapping) and "at" in item and "toStatus" in item:
                    history_entries.append(ApprovalAuditEntry.from_dict(item))

        raw_tags = raw.get("tags")
        tags = (
            _normalize_tags(t for t in raw_tags if isinstance(t, str))
            if isinstance(raw_tags, list)
            else ()
        )

        return cls(
            id=str(raw["id"]),
            agent=str(raw["agent"]),
            platform=str(raw["platform"]),
            content=str(raw["content"]),
            status=str(raw["status"]),
            priority=str(raw["priority"]),
            tags=tags,
            revision=int(raw.get("revision", 1)),
            created_at=str(raw["createdAt"]),
            updated_at=str(raw["updatedAt"]),
            expires_at=raw.get("expiresAt") if isinstance(raw.get("expiresAt"), str) else None,
            approved_at=raw.get("approvedAt") if isinstance(raw.get("approvedAt"), str) else None,
            rejected_at=raw.get("rejectedAt") if isinstance(raw.get("rejectedAt"), str) else None,
            expired_at=raw.get("expiredAt") if isinstance(raw.get("expiredAt"), str) else None,
            history=tuple(history_entries),
        )


@dataclass(frozen=True)
class ApprovalQueueSummary:
    total: int
    counts: dict[str, int]
    expiring_soon: int
    oldest_pending_at: Optional[str]


@dataclass(frozen=True)
class ExpireSweepResult:
    drafts: tuple[ApprovalDraft, ...]
    expired_ids: tuple[str, ...]


def _format_utc_iso(dt: datetime) -> str:
    utc_dt = dt.astimezone(timezone.utc)
    ms = utc_dt.microsecond // 1000
    return utc_dt.strftime("%Y-%m-%dT%H:%M:%S") + f".{ms:03d}Z"


def _resolve_utc(value: Optional[Union[datetime, str]] = None) -> tuple[str, datetime]:
    if value is None:
        dt = datetime.now(timezone.utc)
        return _format_utc_iso(dt), dt
    if isinstance(value, datetime):
        dt = value if value.tzinfo is not None else value.replace(tzinfo=timezone.utc)
        dt = dt.astimezone(timezone.utc)
        return _format_utc_iso(dt), dt
    if isinstance(value, str) and value.strip():
        raw = value.strip()
        iso = raw[:-1] + "+00:00" if raw.endswith("Z") else raw
        try:
            dt = datetime.fromisoformat(iso)
        except ValueError as exc:
            raise ApprovalTransitionError(
                "invalid_timestamp", f"Invalid timestamp: {value}"
            ) from exc
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        dt = dt.astimezone(timezone.utc)
        return _format_utc_iso(dt), dt
    raise ApprovalTransitionError("invalid_timestamp", f"Invalid timestamp: {value!r}")


def _hash_content(content: str) -> str:
    return hashlib.sha256(content.encode("utf-8")).hexdigest()[:16]


def _normalize_tags(tags: Optional[Any]) -> tuple[str, ...]:
    if tags is None:
        return ()
    unique = {str(t).strip().lower() for t in tags if str(t).strip()}
    return tuple(sorted(unique))


def can_transition_status(from_status: str, to_status: str) -> bool:
    allowed = ALLOWED_APPROVAL_TRANSITIONS.get(from_status, ())
    return to_status in allowed


def create_approval_draft(
    *,
    draft_id: str,
    agent: str,
    content: str,
    platform: str = "x",
    priority: str = "med",
    tags: Optional[Sequence[str]] = None,
    actor: Optional[str] = None,
    reason: str = "draft_created",
    note: Optional[str] = None,
    ttl_ms: Optional[int] = DEFAULT_APPROVAL_TTL_MS,
    expires_at: Optional[Union[datetime, str]] = None,
    no_expiry: bool = False,
    now: Optional[Union[datetime, str]] = None,
) -> ApprovalDraft:
    cleaned_id = draft_id.strip()
    if not _SAFE_ID_RE.match(cleaned_id):
        raise ApprovalTransitionError("invalid_id", f"Invalid draft ID: {draft_id}")

    cleaned_agent = agent.strip()
    if not cleaned_agent:
        raise ApprovalTransitionError("invalid_agent", "Agent name must be non-empty.")

    cleaned_content = content.strip()
    if not cleaned_content:
        raise ApprovalTransitionError("empty_content", "Draft content must be non-empty.")

    cleaned_platform = (platform or "x").strip().lower() or "x"
    cleaned_priority = priority if priority in _VALID_PRIORITY_SET else "med"
    norm_tags = _normalize_tags(tags)
    now_iso, now_dt = _resolve_utc(now)

    resolved_expires: Optional[str]
    if no_expiry:
        resolved_expires = None
    elif expires_at is not None:
        resolved_expires, _ = _resolve_utc(expires_at)
    elif ttl_ms is None:
        resolved_expires = None
    elif isinstance(ttl_ms, int) and not isinstance(ttl_ms, bool) and ttl_ms > 0:
        resolved_expires = _format_utc_iso(now_dt + timedelta(milliseconds=ttl_ms))
    else:
        raise ApprovalTransitionError("invalid_ttl", "ttl_ms must be positive or None.")

    resolved_actor = (actor or cleaned_agent).strip() or cleaned_agent
    resolved_reason = reason.strip() or "draft_created"
    cleaned_note = note.strip() if isinstance(note, str) and note.strip() else None

    entry = ApprovalAuditEntry(
        seq=1,
        at=now_iso,
        from_status=None,
        to_status="pending",
        actor=resolved_actor,
        reason=resolved_reason,
        revision=1,
        content_hash=_hash_content(cleaned_content),
        note=cleaned_note,
    )

    return ApprovalDraft(
        id=cleaned_id,
        agent=cleaned_agent,
        platform=cleaned_platform,
        content=cleaned_content,
        status="pending",
        priority=cleaned_priority,
        tags=norm_tags,
        revision=1,
        created_at=now_iso,
        updated_at=now_iso,
        expires_at=resolved_expires,
        approved_at=None,
        rejected_at=None,
        expired_at=None,
        history=(entry,),
    )


def transition_approval_draft(
    draft: ApprovalDraft,
    *,
    to_status: str,
    actor: str,
    reason: Optional[str] = None,
    note: Optional[str] = None,
    revised_content: Optional[str] = None,
    expires_at: Optional[Union[datetime, str]] = None,
    ttl_ms: Optional[int] = None,
    clear_expiry: bool = False,
    now: Optional[Union[datetime, str]] = None,
) -> ApprovalDraft:
    if to_status not in _VALID_STATUS_SET:
        raise ApprovalTransitionError("invalid_status", f"Unknown approval status: {to_status}")

    if not can_transition_status(draft.status, to_status):
        raise ApprovalTransitionError(
            "invalid_transition",
            f"Cannot transition draft '{draft.id}' from '{draft.status}' to '{to_status}'.",
        )

    cleaned_actor = actor.strip()
    if not cleaned_actor:
        raise ApprovalTransitionError("invalid_actor", "Transition actor must be non-empty.")

    now_iso, now_dt = _resolve_utc(now)
    _, last_updated_dt = _resolve_utc(draft.updated_at)
    if now_dt < last_updated_dt:
        raise ApprovalTransitionError(
            "non_monotonic_timestamp",
            f"Transition timestamp {now_iso} precedes draft updatedAt {draft.updated_at}.",
        )

    if to_status not in ("expired", "rejected") and draft.expires_at is not None:
        _, exp_dt = _resolve_utc(draft.expires_at)
        if now_dt >= exp_dt:
            raise ApprovalTransitionError(
                "draft_expired",
                f"Draft '{draft.id}' expired at {draft.expires_at}; transition to 'expired' first.",
            )

    next_content = draft.content
    next_revision = draft.revision
    if to_status == "revised":
        revised = (revised_content or "").strip()
        if not revised:
            raise ApprovalTransitionError(
                "missing_revised_content",
                "Transitioning to 'revised' requires non-empty revised_content.",
            )
        next_content = revised
        next_revision = draft.revision + 1

    next_expires = draft.expires_at
    if clear_expiry:
        next_expires = None
    elif expires_at is not None:
        next_expires, _ = _resolve_utc(expires_at)
    elif ttl_ms is not None:
        if isinstance(ttl_ms, int) and not isinstance(ttl_ms, bool) and ttl_ms > 0:
            next_expires = _format_utc_iso(now_dt + timedelta(milliseconds=ttl_ms))
        else:
            raise ApprovalTransitionError("invalid_ttl", "ttl_ms must be positive or None.")

    resolved_reason = (reason or f"transition_{to_status}").strip() or f"transition_{to_status}"
    cleaned_note = note.strip() if isinstance(note, str) and note.strip() else None

    entry = ApprovalAuditEntry(
        seq=len(draft.history) + 1,
        at=now_iso,
        from_status=draft.status,
        to_status=to_status,
        actor=cleaned_actor,
        reason=resolved_reason,
        revision=next_revision,
        content_hash=_hash_content(next_content),
        note=cleaned_note,
    )

    next_approved = (
        now_iso
        if to_status == "approved"
        else (None if to_status == "revised" else draft.approved_at)
    )
    next_rejected = (
        now_iso
        if to_status == "rejected"
        else (None if to_status == "revised" else draft.rejected_at)
    )
    next_expired = now_iso if to_status == "expired" else draft.expired_at

    return ApprovalDraft(
        id=draft.id,
        agent=draft.agent,
        platform=draft.platform,
        content=next_content,
        status=to_status,
        priority=draft.priority,
        tags=draft.tags,
        revision=next_revision,
        created_at=draft.created_at,
        updated_at=now_iso,
        expires_at=next_expires,
        approved_at=next_approved,
        rejected_at=next_rejected,
        expired_at=next_expired,
        history=draft.history + (entry,),
    )


def expire_stale_drafts(
    drafts: Sequence[ApprovalDraft],
    *,
    now: Optional[Union[datetime, str]] = None,
    actor: str = "system",
) -> ExpireSweepResult:
    _, ref_dt = _resolve_utc(now)
    updated: list[ApprovalDraft] = []
    expired_ids: list[str] = []

    for draft in drafts:
        if draft.status not in ("expired", "rejected") and draft.expires_at is not None:
            _, exp_dt = _resolve_utc(draft.expires_at)
            if ref_dt >= exp_dt:
                _, last_dt = _resolve_utc(draft.updated_at)
                effective_dt = max(ref_dt, last_dt)
                expired = transition_approval_draft(
                    draft,
                    to_status="expired",
                    actor=actor,
                    reason="ttl_expired",
                    now=effective_dt,
                )
                updated.append(expired)
                expired_ids.append(draft.id)
                continue
        updated.append(draft)

    return ExpireSweepResult(drafts=tuple(updated), expired_ids=tuple(expired_ids))


def filter_approval_queue(
    drafts: Sequence[ApprovalDraft],
    *,
    status: Optional[Union[str, Sequence[str]]] = None,
    exclude_statuses: Optional[Sequence[str]] = None,
    agent: Optional[str] = None,
    platform: Optional[str] = None,
    priority: Optional[Union[str, Sequence[str]]] = None,
    tags: Optional[Sequence[str]] = None,
    tag_mode: str = "any",
    search: Optional[str] = None,
    created_after: Optional[Union[datetime, str]] = None,
    created_before: Optional[Union[datetime, str]] = None,
    expiring_within_ms: Optional[int] = None,
    now: Optional[Union[datetime, str]] = None,
    sort_by: str = "priority",
    sort_order: Optional[str] = None,
    limit: Optional[int] = None,
) -> list[ApprovalDraft]:
    status_set = (
        {status} if isinstance(status, str) else (set(status) if status is not None else None)
    )
    exclude_set = set(exclude_statuses) if exclude_statuses is not None else None
    priority_set = (
        {priority}
        if isinstance(priority, str)
        else (set(priority) if priority is not None else None)
    )
    agent_norm = agent.strip().lower() if isinstance(agent, str) and agent.strip() else None
    platform_norm = (
        platform.strip().lower() if isinstance(platform, str) and platform.strip() else None
    )
    search_norm = search.strip().lower() if isinstance(search, str) and search.strip() else None
    wanted_tags = _normalize_tags(tags)

    after_dt = _resolve_utc(created_after)[1] if created_after is not None else None
    before_dt = _resolve_utc(created_before)[1] if created_before is not None else None
    ref_dt = _resolve_utc(now)[1] if expiring_within_ms is not None else None

    filtered: list[ApprovalDraft] = []
    for draft in drafts:
        if status_set is not None and draft.status not in status_set:
            continue
        if exclude_set is not None and draft.status in exclude_set:
            continue
        if priority_set is not None and draft.priority not in priority_set:
            continue
        if agent_norm is not None and draft.agent.lower() != agent_norm:
            continue
        if platform_norm is not None and draft.platform.lower() != platform_norm:
            continue

        if wanted_tags:
            draft_tags = {t.lower() for t in draft.tags}
            if tag_mode == "all":
                if not all(t in draft_tags for t in wanted_tags):
                    continue
            elif not any(t in draft_tags for t in wanted_tags):
                continue

        if search_norm is not None:
            hay = f"{draft.id} {draft.agent} {draft.platform} {draft.content} {' '.join(draft.tags)}".lower()
            if search_norm not in hay:
                continue

        if after_dt is not None or before_dt is not None:
            _, created_dt = _resolve_utc(draft.created_at)
            if after_dt is not None and created_dt < after_dt:
                continue
            if before_dt is not None and created_dt > before_dt:
                continue

        if ref_dt is not None and expiring_within_ms is not None:
            if draft.expires_at is None or draft.status in ("expired", "rejected"):
                continue
            _, exp_dt = _resolve_utc(draft.expires_at)
            if exp_dt < ref_dt or exp_dt > (ref_dt + timedelta(milliseconds=expiring_within_ms)):
                continue

        filtered.append(draft)

    resolved_order = sort_order or ("desc" if sort_by == "priority" else "asc")
    reverse_primary = resolved_order == "desc"

    def _primary_value(d: ApprovalDraft) -> Any:
        if sort_by == "priority":
            return _PRIORITY_RANK.get(d.priority, 0)
        if sort_by == "createdAt":
            return d.created_at
        if sort_by == "updatedAt":
            return d.updated_at
        if sort_by == "expiresAt":
            return d.expires_at or "9999-12-31T23:59:59.999Z"
        return d.id

    # Stable two-pass sort: deterministic tie-breaker first, then primary key.
    filtered.sort(key=lambda d: (d.created_at, d.id))
    filtered.sort(key=_primary_value, reverse=reverse_primary)

    if isinstance(limit, int) and not isinstance(limit, bool) and limit >= 0:
        return filtered[:limit]
    return filtered


def summarize_approval_queue(
    drafts: Sequence[ApprovalDraft],
    *,
    now: Optional[Union[datetime, str]] = None,
    expiring_soon_window_ms: int = EXPIRING_SOON_WINDOW_MS,
) -> ApprovalQueueSummary:
    _, ref_dt = _resolve_utc(now)
    counts: dict[str, int] = {s: 0 for s in APPROVAL_STATUSES}
    expiring_soon = 0
    oldest_pending: Optional[str] = None

    for draft in drafts:
        if draft.status in counts:
            counts[draft.status] += 1
        if draft.status == "pending":
            if oldest_pending is None or draft.created_at < oldest_pending:
                oldest_pending = draft.created_at
        if draft.status in ("pending", "revised", "approved") and draft.expires_at is not None:
            _, exp_dt = _resolve_utc(draft.expires_at)
            if ref_dt <= exp_dt <= (ref_dt + timedelta(milliseconds=expiring_soon_window_ms)):
                expiring_soon += 1

    return ApprovalQueueSummary(
        total=len(drafts),
        counts=counts,
        expiring_soon=expiring_soon,
        oldest_pending_at=oldest_pending,
    )


def resolve_approval_queue_path(home_dir: Optional[Union[str, Path]] = None) -> Path:
    if home_dir is not None and str(home_dir).strip():
        return Path(str(home_dir).strip()) / "approval-queue.json"
    env_home = os.environ.get("MOLTUI_HOME", "").strip()
    base = Path(env_home) if env_home else Path.home() / ".moltui"
    return base / "approval-queue.json"


def _is_valid_draft_dict(raw: Any) -> bool:
    if not isinstance(raw, Mapping):
        return False
    draft_id = raw.get("id")
    if not isinstance(draft_id, str) or not _SAFE_ID_RE.match(draft_id):
        return False
    if not isinstance(raw.get("agent"), str) or not str(raw["agent"]).strip():
        return False
    if not isinstance(raw.get("platform"), str) or not str(raw["platform"]).strip():
        return False
    if not isinstance(raw.get("content"), str) or not str(raw["content"]).strip():
        return False
    if raw.get("status") not in _VALID_STATUS_SET:
        return False
    if raw.get("priority") not in _VALID_PRIORITY_SET:
        return False
    if not isinstance(raw.get("createdAt"), str) or not isinstance(raw.get("updatedAt"), str):
        return False
    if not isinstance(raw.get("history"), list):
        return False
    return True


def load_approval_queue(home_dir: Optional[Union[str, Path]] = None) -> list[ApprovalDraft]:
    path = resolve_approval_queue_path(home_dir)
    if not path.exists():
        return []
    try:
        parsed = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return []

    if isinstance(parsed, list):
        raw_list = parsed
    elif isinstance(parsed, Mapping) and isinstance(parsed.get("drafts"), list):
        raw_list = parsed["drafts"]
    else:
        return []

    return [ApprovalDraft.from_dict(item) for item in raw_list if _is_valid_draft_dict(item)]


def save_approval_queue(
    drafts: Sequence[ApprovalDraft],
    home_dir: Optional[Union[str, Path]] = None,
) -> Path:
    path = resolve_approval_queue_path(home_dir)
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "version": 1,
        "drafts": [d.to_dict() for d in drafts],
    }
    tmp_path = path.with_name(f"{path.name}.{os.getpid()}.tmp")
    tmp_path.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
    tmp_path.replace(path)
    return path

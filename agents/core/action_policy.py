"""Deterministic Python agent action-policy guardrails.

Provides cross-runtime parity with src/agents/action-policy.ts:
- Per-window rolling action rate caps (per-action and global "*")
- Near-duplicate post suppression (exact + token/trigram Jaccard similarity)
- Quiet-hours enforcement (same-day and overnight windows, fixed UTC offset or ZoneInfo)
"""

from __future__ import annotations

import math
import re
import time
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Optional, Sequence
from zoneinfo import ZoneInfo

DEFAULT_DUPLICATE_WINDOW_MS = 24 * 60 * 60 * 1000
DEFAULT_SIMILARITY_THRESHOLD = 0.78
DEFAULT_DUPLICATE_ACTIONS = ("post", "tweet", "reply", "comment")
DEFAULT_MAX_HISTORY = 500
_DAY_MS = 24 * 60 * 60 * 1000

_URL_RE = re.compile(r"https?://\S+")
_NON_ALNUM_RE = re.compile(r"[^a-z0-9\s]")
_SPACE_RE = re.compile(r"\s+")


def _clamp_finite(value: Any, fallback: float, low: float, high: float) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return fallback
    if not math.isfinite(value):
        return fallback
    return max(low, min(high, float(value)))


@dataclass(frozen=True)
class WindowCapRule:
    action: str
    max_count: int
    window_ms: int


@dataclass(frozen=True)
class QuietHoursRule:
    start_hour: int
    end_hour: int
    start_minute: int = 0
    end_minute: int = 0
    utc_offset_minutes: int = 0
    time_zone: Optional[str] = None
    days_of_week: Optional[tuple[int, ...]] = None  # 0=Sun..6=Sat (matches JS Date.getDay)
    exempt_actions: tuple[str, ...] = ()


@dataclass(frozen=True)
class ActionPolicyConfig:
    window_caps: tuple[WindowCapRule, ...] = ()
    duplicate_window_ms: int = DEFAULT_DUPLICATE_WINDOW_MS
    duplicate_similarity_threshold: float = DEFAULT_SIMILARITY_THRESHOLD
    duplicate_check_actions: tuple[str, ...] = DEFAULT_DUPLICATE_ACTIONS
    duplicate_scope: str = "all"  # "all" or "same_action"
    quiet_hours: tuple[QuietHoursRule, ...] = ()
    max_history_records: int = DEFAULT_MAX_HISTORY


@dataclass(frozen=True)
class ActionHistoryRecord:
    action: str
    ts: int  # Epoch ms
    content: Optional[str] = None
    normalized_content: Optional[str] = None

    def to_dict(self) -> dict[str, Any]:
        out: dict[str, Any] = {"action": self.action, "ts": self.ts}
        if self.content:
            out["content"] = self.content
            out["normalizedContent"] = self.normalized_content or normalize_content_for_dedup(
                self.content
            )
        return out


@dataclass(frozen=True)
class WindowUsageReport:
    action: str
    used: int
    limit: int
    window_ms: int
    remaining: int
    exceeded: bool
    retry_after_ms: int


@dataclass(frozen=True)
class DuplicateMatchReport:
    matched_action: str
    matched_ts: int
    similarity: float
    matched_preview: str


@dataclass(frozen=True)
class PolicyDecision:
    allowed: bool
    action: str
    evaluated_at_ms: int
    blocked_by: tuple[str, ...] = field(default_factory=tuple)
    reasons: tuple[str, ...] = field(default_factory=tuple)
    retry_after_ms: int = 0
    window_usage: tuple[WindowUsageReport, ...] = field(default_factory=tuple)
    duplicate_match: Optional[DuplicateMatchReport] = None
    quiet_hours_active: bool = False


def normalize_content_for_dedup(text: str) -> str:
    if not isinstance(text, str):
        return ""
    lowered = text.lower()
    without_urls = _URL_RE.sub(" ", lowered)
    alnum_only = _NON_ALNUM_RE.sub(" ", without_urls)
    return _SPACE_RE.sub(" ", alnum_only).strip()


def _build_char_trigrams(normalized: str) -> set[str]:
    compact = _SPACE_RE.sub(" ", normalized)
    if not compact:
        return set()
    if len(compact) < 3:
        return {compact}
    return {compact[i : i + 3] for i in range(len(compact) - 2)}


def _jaccard_similarity(a: set[str], b: set[str]) -> float:
    if not a and not b:
        return 0.0
    inter = len(a & b)
    union = len(a | b)
    return 0.0 if union == 0 else inter / union


def compute_text_similarity(a: str, b: str) -> float:
    norm_a = normalize_content_for_dedup(a)
    norm_b = normalize_content_for_dedup(b)
    if not norm_a or not norm_b:
        return 0.0
    if norm_a == norm_b:
        return 1.0

    tokens_a = {tok for tok in norm_a.split(" ") if tok}
    tokens_b = {tok for tok in norm_b.split(" ") if tok}
    token_score = _jaccard_similarity(tokens_a, tokens_b)

    trigrams_a = _build_char_trigrams(norm_a)
    trigrams_b = _build_char_trigrams(norm_b)
    trigram_score = _jaccard_similarity(trigrams_a, trigrams_b)

    return round(0.5 * token_score + 0.5 * trigram_score, 6)


def _local_clock_parts(now_ms: int, rule: QuietHoursRule) -> tuple[int, int, int, int]:
    """Return (sun0_weekday, minute_of_day, second_of_minute, ms_of_second)."""
    safe_ms = int(now_ms)
    ms_of_sec = safe_ms % 1000
    dt_utc = datetime.fromtimestamp(safe_ms / 1000.0, tz=timezone.utc)

    tz_obj: Any = None
    if isinstance(rule.time_zone, str) and rule.time_zone.strip():
        try:
            tz_obj = ZoneInfo(rule.time_zone.strip())
        except Exception:
            tz_obj = None

    if tz_obj is None:
        offset_min = int(_clamp_finite(rule.utc_offset_minutes, 0, -720, 840))
        tz_obj = timezone(timedelta(minutes=offset_min))

    local_dt = dt_utc.astimezone(tz_obj)
    # Python weekday(): Mon=0..Sun=6 -> convert to Sun=0..Sat=6 for TS parity
    sun0_dow = (local_dt.weekday() + 1) % 7
    minute_of_day = local_dt.hour * 60 + local_dt.minute
    return sun0_dow, minute_of_day, local_dt.second, ms_of_sec


def _normalize_rule_minutes(hour: int, minute: int = 0) -> int:
    h = int(_clamp_finite(hour, 0, 0, 23))
    m = int(_clamp_finite(minute, 0, 0, 59))
    return h * 60 + m


def evaluate_quiet_hours_rule(
    now_ms: int,
    action: str,
    rule: QuietHoursRule,
) -> tuple[bool, int, str]:
    exempt = {item.strip().lower() for item in rule.exempt_actions if isinstance(item, str)}
    if action.strip().lower() in exempt:
        return False, 0, ""

    start_mins = _normalize_rule_minutes(rule.start_hour, rule.start_minute)
    end_mins = _normalize_rule_minutes(rule.end_hour, rule.end_minute)
    if start_mins == end_mins:
        return False, 0, ""

    dow, minute_of_day, second_of_minute, ms_of_sec = _local_clock_parts(now_ms, rule)
    allowed_days = {int(d) % 7 for d in rule.days_of_week} if rule.days_of_week else None

    active = False
    minutes_remaining = 0

    if start_mins < end_mins:
        day_matches = allowed_days is None or dow in allowed_days
        if day_matches and start_mins <= minute_of_day < end_mins:
            active = True
            minutes_remaining = end_mins - minute_of_day
    else:
        if minute_of_day >= start_mins:
            day_matches = allowed_days is None or dow in allowed_days
            if day_matches:
                active = True
                minutes_remaining = 1440 - minute_of_day + end_mins
        elif minute_of_day < end_mins:
            prev_day = (dow + 6) % 7
            prev_matches = allowed_days is None or prev_day in allowed_days
            if prev_matches:
                active = True
                minutes_remaining = end_mins - minute_of_day

    if not active:
        return False, 0, ""

    raw_retry_ms = minutes_remaining * 60_000 - second_of_minute * 1000 - ms_of_sec
    retry_after_ms = max(1, raw_retry_ms)
    start_label = f"{start_mins // 60:02d}:{start_mins % 60:02d}"
    end_label = f"{end_mins // 60:02d}:{end_mins % 60:02d}"
    if isinstance(rule.time_zone, str) and rule.time_zone.strip():
        zone_label = rule.time_zone.strip()
    else:
        sign = "+" if rule.utc_offset_minutes >= 0 else ""
        zone_label = f"UTC{sign}{int(rule.utc_offset_minutes / 60)}"
    return True, retry_after_ms, f"{start_label}-{end_label} ({zone_label})"


def evaluate_action_policy(
    action: str,
    history: Sequence[ActionHistoryRecord],
    config: Optional[ActionPolicyConfig] = None,
    *,
    content: Optional[str] = None,
    now_ms: Optional[int] = None,
) -> PolicyDecision:
    cfg = config or ActionPolicyConfig()
    clean_action = action.strip()
    effective_now = (
        int(now_ms)
        if isinstance(now_ms, (int, float))
        and not isinstance(now_ms, bool)
        and math.isfinite(now_ms)
        else int(time.time() * 1000)
    )

    blocked_by: list[str] = []
    reasons: list[str] = []
    retry_after_ms = 0

    # 1. Quiet-hours enforcement
    quiet_hours_active = False
    for rule in cfg.quiet_hours:
        active, q_retry, label = evaluate_quiet_hours_rule(effective_now, clean_action, rule)
        if active:
            quiet_hours_active = True
            if "quiet_hours" not in blocked_by:
                blocked_by.append("quiet_hours")
            reasons.append(f"Quiet hours active: {label}")
            retry_after_ms = max(retry_after_ms, q_retry)

    # 2. Per-window rolling action rate caps
    valid_records = sorted(
        (rec for rec in history if isinstance(rec.ts, int) and rec.ts <= effective_now),
        key=lambda rec: rec.ts,
    )
    window_usage: list[WindowUsageReport] = []

    for cap in cfg.window_caps:
        cap_action = cap.action.strip()
        if cap_action != "*" and cap_action != clean_action:
            continue
        window_ms = int(_clamp_finite(cap.window_ms, 60_000, 1, 365 * _DAY_MS))
        limit = int(_clamp_finite(cap.max_count, 0, 0, 1_000_000))
        window_start = effective_now - window_ms

        in_window = [
            rec
            for rec in valid_records
            if rec.ts > window_start and (cap_action == "*" or rec.action == cap_action)
        ]
        used = len(in_window)
        exceeded = used >= limit
        cap_retry_ms = 0
        if exceeded:
            if limit == 0:
                cap_retry_ms = window_ms
            else:
                oldest_blocking = in_window[used - limit]
                cap_retry_ms = max(1, oldest_blocking.ts + window_ms - effective_now)
            if "rate_cap" not in blocked_by:
                blocked_by.append("rate_cap")
            target_label = "all actions" if cap_action == "*" else cap_action
            reasons.append(
                f"Rate cap exceeded for {target_label}: {used}/{limit} in {round(window_ms / 1000)}s window"
            )
            retry_after_ms = max(retry_after_ms, cap_retry_ms)

        window_usage.append(
            WindowUsageReport(
                action=cap_action,
                used=used,
                limit=limit,
                window_ms=window_ms,
                remaining=max(0, limit - used),
                exceeded=exceeded,
                retry_after_ms=cap_retry_ms,
            )
        )

    # 3. Near-duplicate post suppression
    duplicate_match: Optional[DuplicateMatchReport] = None
    dup_actions = {a.strip() for a in cfg.duplicate_check_actions}
    should_check_dup = (
        isinstance(content, str)
        and bool(content.strip())
        and ("*" in dup_actions or clean_action in dup_actions)
    )

    if should_check_dup and content is not None:
        dup_window_ms = int(
            _clamp_finite(cfg.duplicate_window_ms, DEFAULT_DUPLICATE_WINDOW_MS, 1, 365 * _DAY_MS)
        )
        threshold = _clamp_finite(
            cfg.duplicate_similarity_threshold, DEFAULT_SIMILARITY_THRESHOLD, 0.01, 1.0
        )
        cutoff = effective_now - dup_window_ms
        best: Optional[DuplicateMatchReport] = None

        for rec in valid_records:
            if rec.ts <= cutoff:
                continue
            if cfg.duplicate_scope == "same_action" and rec.action != clean_action:
                continue
            prior_text = rec.content or rec.normalized_content or ""
            if not prior_text.strip():
                continue
            sim = compute_text_similarity(content, prior_text)
            if sim >= threshold and (best is None or sim > best.similarity):
                best = DuplicateMatchReport(
                    matched_action=rec.action,
                    matched_ts=rec.ts,
                    similarity=sim,
                    matched_preview=prior_text.strip()[:80],
                )

        if best is not None:
            duplicate_match = best
            blocked_by.append("near_duplicate")
            reasons.append(
                f"Near-duplicate content suppressed "
                f"(similarity {best.similarity * 100:.1f}% >= {threshold * 100:.1f}%)"
            )
            dup_retry_ms = max(1, best.matched_ts + dup_window_ms - effective_now)
            retry_after_ms = max(retry_after_ms, dup_retry_ms)

    return PolicyDecision(
        allowed=len(blocked_by) == 0,
        action=clean_action,
        evaluated_at_ms=effective_now,
        blocked_by=tuple(blocked_by),
        reasons=tuple(reasons),
        retry_after_ms=retry_after_ms,
        window_usage=tuple(window_usage),
        duplicate_match=duplicate_match,
        quiet_hours_active=quiet_hours_active,
    )


class ActionPolicyGuard:
    """Stateful deterministic action-policy guardrail evaluator."""

    def __init__(
        self,
        config: Optional[ActionPolicyConfig] = None,
        *,
        clock: Optional[Callable[[], int]] = None,
        initial_records: Sequence[ActionHistoryRecord] = (),
    ):
        self.config = config or ActionPolicyConfig()
        self._clock = clock or (lambda: int(time.time() * 1000))
        self._max_history = int(
            _clamp_finite(self.config.max_history_records, DEFAULT_MAX_HISTORY, 1, 100_000)
        )
        self._records: list[ActionHistoryRecord] = []
        for rec in initial_records:
            if isinstance(rec, ActionHistoryRecord) and rec.action.strip():
                self._records.append(rec)
        self._trim()

    def _trim(self) -> None:
        self._records.sort(key=lambda rec: rec.ts)
        if len(self._records) > self._max_history:
            self._records = self._records[-self._max_history :]

    def evaluate(
        self,
        action: str,
        *,
        content: Optional[str] = None,
        now_ms: Optional[int] = None,
    ) -> PolicyDecision:
        effective_now = self._clock() if now_ms is None else now_ms
        return evaluate_action_policy(
            action,
            self._records,
            self.config,
            content=content,
            now_ms=effective_now,
        )

    def record(
        self,
        action: str,
        *,
        content: Optional[str] = None,
        ts: Optional[int] = None,
    ) -> ActionHistoryRecord:
        effective_ts = int(self._clock() if ts is None else ts)
        clean_content = content.strip() if isinstance(content, str) and content.strip() else None
        entry = ActionHistoryRecord(
            action=action.strip(),
            ts=effective_ts,
            content=clean_content,
            normalized_content=normalize_content_for_dedup(clean_content)
            if clean_content
            else None,
        )
        self._records.append(entry)
        self._trim()
        return entry

    def check_and_record(
        self,
        action: str,
        *,
        content: Optional[str] = None,
        now_ms: Optional[int] = None,
    ) -> PolicyDecision:
        decision = self.evaluate(action, content=content, now_ms=now_ms)
        if decision.allowed:
            self.record(decision.action, content=content, ts=decision.evaluated_at_ms)
        return decision

    def get_history(self) -> list[ActionHistoryRecord]:
        return list(self._records)

    def to_dict(self) -> dict[str, Any]:
        return {
            "version": 1,
            "records": [rec.to_dict() for rec in self._records],
        }

    @classmethod
    def from_dict(
        cls,
        state: Any,
        config: Optional[ActionPolicyConfig] = None,
        *,
        clock: Optional[Callable[[], int]] = None,
    ) -> ActionPolicyGuard:
        records: list[ActionHistoryRecord] = []
        raw_list = state.get("records") if isinstance(state, dict) else None
        if isinstance(raw_list, list):
            for item in raw_list:
                if not isinstance(item, dict):
                    continue
                action = item.get("action")
                ts = item.get("ts")
                if not isinstance(action, str) or not action.strip():
                    continue
                if (
                    isinstance(ts, bool)
                    or not isinstance(ts, (int, float))
                    or not math.isfinite(ts)
                ):
                    continue
                content = item.get("content")
                clean_content = (
                    content.strip() if isinstance(content, str) and content.strip() else None
                )
                records.append(
                    ActionHistoryRecord(
                        action=action.strip(),
                        ts=int(ts),
                        content=clean_content,
                        normalized_content=normalize_content_for_dedup(clean_content)
                        if clean_content
                        else None,
                    )
                )
        return cls(config=config, clock=clock, initial_records=records)

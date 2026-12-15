"""Deterministic posting cadence, quiet-hours, and per-platform rate-limit scheduler.

Cross-runtime parity with src/agents/posting-scheduler.ts.
Computes allowed posting windows, enforces burst and rolling rate-limit caps,
respects same-day and overnight quiet hours with UTC offsets or IANA timezones,
and calculates exact next-available slot timestamps.
"""

from __future__ import annotations

import math
import re
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Optional, Sequence
from zoneinfo import ZoneInfo

MINUTE_MS = 60_000
HOUR_MS = 60 * MINUTE_MS
DAY_MS = 24 * HOUR_MS
MAX_LOOKAHEAD_DAYS = 14
MAX_SEARCH_ITERATIONS = 512

_ISO_DATE_RE = re.compile(r"^(\d{4})-(\d{2})-(\d{2})$")


@dataclass(frozen=True)
class TimeWindowRule:
    start_hour: int  # 0-23
    end_hour: int  # 0-24 (24:00 = end of day)
    start_minute: int = 0
    end_minute: int = 0
    days_of_week: Optional[tuple[int, ...]] = None  # 0=Sun..6=Sat (matches JS Date.getDay)


@dataclass(frozen=True)
class RateLimitRule:
    label: str
    max_posts: int
    window_ms: int


@dataclass(frozen=True)
class BurstLimitConfig:
    max_posts: int
    window_ms: int


@dataclass(frozen=True)
class PlatformSchedulePolicy:
    platform: str
    time_zone: Optional[str] = None
    utc_offset_minutes: int = 0
    min_interval_ms: int = 0
    burst_limit: Optional[BurstLimitConfig] = None
    rate_limits: tuple[RateLimitRule, ...] = ()
    quiet_hours: tuple[TimeWindowRule, ...] = ()
    allowed_windows: tuple[TimeWindowRule, ...] = ()


@dataclass(frozen=True)
class RateWindowStatus:
    label: str
    used: int
    limit: int
    window_ms: int
    remaining: int
    exceeded: bool
    resets_at_ms: Optional[int]


@dataclass(frozen=True)
class PostingSlotEvaluation:
    platform: str
    allowed: bool
    evaluated_at_ms: int
    evaluated_at_iso: str
    blocked_reasons: tuple[str, ...]
    reasons: tuple[str, ...]
    next_available_at_ms: Optional[int]
    next_available_at_iso: Optional[str]
    wait_ms: Optional[int]
    min_interval_remaining_ms: int
    quiet_hours_active: bool
    in_allowed_window: bool
    window_usage: tuple[RateWindowStatus, ...]


@dataclass(frozen=True)
class PlannedPostingSlot:
    index: int
    platform: str
    scheduled_at_ms: int
    scheduled_at_iso: str
    wait_from_previous_ms: int


@dataclass(frozen=True)
class AllowedWindowInterval:
    start_ms: int
    end_ms: int
    start_iso: str
    end_iso: str
    duration_ms: int


DEFAULT_PLATFORM_POLICIES: dict[str, PlatformSchedulePolicy] = {
    "x": PlatformSchedulePolicy(
        platform="x",
        time_zone="America/New_York",
        min_interval_ms=90 * MINUTE_MS,
        burst_limit=BurstLimitConfig(max_posts=2, window_ms=3 * HOUR_MS),
        rate_limits=(RateLimitRule(label="daily", max_posts=4, window_ms=DAY_MS),),
        quiet_hours=(TimeWindowRule(start_hour=23, end_hour=7),),
        allowed_windows=(TimeWindowRule(start_hour=8, end_hour=22),),
    ),
    "moltbook": PlatformSchedulePolicy(
        platform="moltbook",
        utc_offset_minutes=0,
        min_interval_ms=30 * MINUTE_MS,
        burst_limit=BurstLimitConfig(max_posts=3, window_ms=2 * HOUR_MS),
        rate_limits=(RateLimitRule(label="daily", max_posts=12, window_ms=DAY_MS),),
        quiet_hours=(TimeWindowRule(start_hour=0, end_hour=6),),
    ),
    "bluesky": PlatformSchedulePolicy(
        platform="bluesky",
        utc_offset_minutes=0,
        min_interval_ms=45 * MINUTE_MS,
        burst_limit=BurstLimitConfig(max_posts=2, window_ms=2 * HOUR_MS),
        rate_limits=(RateLimitRule(label="daily", max_posts=6, window_ms=DAY_MS),),
        quiet_hours=(TimeWindowRule(start_hour=23, end_hour=7),),
    ),
}


def get_default_platform_policy(platform: str) -> PlatformSchedulePolicy:
    key = platform.strip().lower()
    if key in DEFAULT_PLATFORM_POLICIES:
        return DEFAULT_PLATFORM_POLICIES[key]
    return PlatformSchedulePolicy(
        platform=key or "default",
        utc_offset_minutes=0,
        min_interval_ms=60 * MINUTE_MS,
        rate_limits=(RateLimitRule(label="daily", max_posts=6, window_ms=DAY_MS),),
    )


def _format_iso_ms(epoch_ms: int) -> str:
    dt = datetime.fromtimestamp(epoch_ms / 1000.0, tz=timezone.utc)
    ms = dt.microsecond // 1000
    return dt.strftime("%Y-%m-%dT%H:%M:%S") + f".{ms:03d}Z"


@dataclass(frozen=True)
class _LocalClockParts:
    year: int
    month: int
    day: int
    day_of_week: int  # 0=Sun..6=Sat
    minute_of_day: int
    second_of_minute: int
    ms_of_second: int


def _get_local_clock_parts(epoch_ms: int, policy: PlatformSchedulePolicy) -> _LocalClockParts:
    ms_of_second = epoch_ms % 1000
    utc_dt = datetime.fromtimestamp(epoch_ms / 1000.0, tz=timezone.utc)
    local_dt: Optional[datetime] = None

    if policy.time_zone and policy.time_zone.strip():
        try:
            local_dt = utc_dt.astimezone(ZoneInfo(policy.time_zone.strip()))
        except Exception:
            local_dt = None

    if local_dt is None:
        offset_min = max(-12 * 60, min(14 * 60, int(round(policy.utc_offset_minutes))))
        local_dt = utc_dt.astimezone(timezone(timedelta(minutes=offset_min)))

    # Python weekday(): Mon=0..Sun=6 -> convert to JS 0=Sun..6=Sat
    js_dow = (local_dt.weekday() + 1) % 7
    return _LocalClockParts(
        year=local_dt.year,
        month=local_dt.month,
        day=local_dt.day,
        day_of_week=js_dow,
        minute_of_day=local_dt.hour * 60 + local_dt.minute,
        second_of_minute=local_dt.second,
        ms_of_second=ms_of_second,
    )


def _normalize_window_minutes(rule: TimeWindowRule) -> tuple[int, int]:
    start_hour = max(0, min(23, int(rule.start_hour)))
    start_minute = max(0, min(59, int(rule.start_minute)))
    end_hour = max(0, min(24, int(rule.end_hour)))
    end_minute = 0 if end_hour == 24 else max(0, min(59, int(rule.end_minute)))
    return start_hour * 60 + start_minute, end_hour * 60 + end_minute


def _matches_time_window(parts: _LocalClockParts, rule: TimeWindowRule) -> bool:
    start_min, end_min = _normalize_window_minutes(rule)
    if start_min == end_min:
        return False

    days = set(rule.days_of_week) if rule.days_of_week else None
    if start_min < end_min:
        if days is not None and parts.day_of_week not in days:
            return False
        return start_min <= parts.minute_of_day < end_min

    prev_day = (parts.day_of_week + 6) % 7
    if parts.minute_of_day >= start_min:
        return days is None or parts.day_of_week in days
    if parts.minute_of_day < end_min:
        return days is None or prev_day in days
    return False


def _remaining_ms_in_matching_window(parts: _LocalClockParts, rule: TimeWindowRule) -> int:
    start_min, end_min = _normalize_window_minutes(rule)
    sub_min_ms = parts.second_of_minute * 1000 + parts.ms_of_second
    if start_min < end_min:
        rem_minutes = max(1, end_min - parts.minute_of_day)
    elif parts.minute_of_day >= start_min:
        rem_minutes = 1440 - parts.minute_of_day + end_min
    else:
        rem_minutes = max(1, end_min - parts.minute_of_day)
    return max(1, rem_minutes * MINUTE_MS - sub_min_ms)


def _estimate_wait_to_window_start_ms(
    parts: _LocalClockParts, rule: TimeWindowRule
) -> Optional[int]:
    start_min, end_min = _normalize_window_minutes(rule)
    if start_min == end_min:
        return None
    days = set(rule.days_of_week) if rule.days_of_week else None
    sub_min_ms = parts.second_of_minute * 1000 + parts.ms_of_second

    for day_offset in range(8):
        cand_dow = (parts.day_of_week + day_offset) % 7
        if days is not None and cand_dow not in days:
            continue
        if day_offset == 0:
            if start_min > parts.minute_of_day:
                return max(1, (start_min - parts.minute_of_day) * MINUTE_MS - sub_min_ms)
            continue
        delta_minutes = day_offset * 1440 - parts.minute_of_day + start_min
        return max(1, delta_minutes * MINUTE_MS - sub_min_ms)
    return None


def is_in_quiet_hours(epoch_ms: int, policy: PlatformSchedulePolicy) -> bool:
    if not policy.quiet_hours:
        return False
    parts = _get_local_clock_parts(int(epoch_ms), policy)
    return any(_matches_time_window(parts, rule) for rule in policy.quiet_hours)


def is_in_allowed_window(epoch_ms: int, policy: PlatformSchedulePolicy) -> bool:
    if not policy.allowed_windows:
        return True
    parts = _get_local_clock_parts(int(epoch_ms), policy)
    return any(_matches_time_window(parts, rule) for rule in policy.allowed_windows)


def _is_clock_permitted(epoch_ms: int, policy: PlatformSchedulePolicy) -> bool:
    return not is_in_quiet_hours(epoch_ms, policy) and is_in_allowed_window(epoch_ms, policy)


def _refine_first_permitted_ms(
    blocked_ms: int, permitted_ms: int, policy: PlatformSchedulePolicy
) -> int:
    lo = blocked_ms
    hi = permitted_ms
    while hi - lo > 1:
        mid = lo + (hi - lo) // 2
        if _is_clock_permitted(mid, policy):
            hi = mid
        else:
            lo = mid
    return hi


def _advance_to_next_permitted_clock_ms(
    start_ms: int,
    policy: PlatformSchedulePolicy,
    max_end_ms: int,
) -> Optional[int]:
    cursor = int(start_ms)

    for _ in range(MAX_SEARCH_ITERATIONS):
        if cursor > max_end_ms:
            return None
        if _is_clock_permitted(cursor, policy):
            return cursor

        parts = _get_local_clock_parts(cursor, policy)
        jump_ms = MINUTE_MS

        active_quiet = [rule for rule in policy.quiet_hours if _matches_time_window(parts, rule)]
        if active_quiet:
            jump_ms = max(
                1,
                max(_remaining_ms_in_matching_window(parts, rule) for rule in active_quiet),
            )
        elif policy.allowed_windows:
            waits = [
                w
                for rule in policy.allowed_windows
                if (w := _estimate_wait_to_window_start_ms(parts, rule)) is not None
            ]
            if not waits:
                return None
            jump_ms = max(1, min(waits))

        next_cand = cursor + jump_ms
        if next_cand > max_end_ms:
            if _is_clock_permitted(max_end_ms, policy):
                return _refine_first_permitted_ms(cursor, max_end_ms, policy)
            return None

        if _is_clock_permitted(next_cand, policy):
            return _refine_first_permitted_ms(cursor, next_cand, policy)

        cursor = next_cand

    return None


def _collect_effective_rate_limits(policy: PlatformSchedulePolicy) -> list[RateLimitRule]:
    rules: list[RateLimitRule] = []
    if policy.burst_limit is not None:
        rules.append(
            RateLimitRule(
                label="burst",
                max_posts=max(0, int(policy.burst_limit.max_posts)),
                window_ms=max(1, int(policy.burst_limit.window_ms)),
            )
        )
    for rule in policy.rate_limits:
        rules.append(
            RateLimitRule(
                label=rule.label or "rate_limit",
                max_posts=max(0, int(rule.max_posts)),
                window_ms=max(1, int(rule.window_ms)),
            )
        )
    return rules


def _normalize_history_ms(history_ms: Sequence[int]) -> list[int]:
    clean = [
        int(ts)
        for ts in history_ms
        if not isinstance(ts, bool) and isinstance(ts, (int, float)) and math.isfinite(ts)
    ]
    clean.sort()
    return clean


def _evaluate_rate_constraints_at(
    candidate_ms: int,
    sorted_history: Sequence[int],
    policy: PlatformSchedulePolicy,
) -> tuple[int, list[RateWindowStatus], Optional[int], bool, bool, list[str]]:
    min_interval_ms = max(0, int(policy.min_interval_ms))
    min_interval_rem = 0
    next_rate_ready: Optional[int] = candidate_ms
    reasons: list[str] = []

    if min_interval_ms > 0:
        latest_past: Optional[int] = None
        for ts in reversed(sorted_history):
            if ts <= candidate_ms:
                latest_past = ts
                break
        if latest_past is not None:
            elapsed = candidate_ms - latest_past
            if elapsed < min_interval_ms:
                min_interval_rem = min_interval_ms - elapsed
                next_rate_ready = max(next_rate_ready, latest_past + min_interval_ms)
                reasons.append(
                    f"Minimum posting interval ({min_interval_ms}ms) requires waiting {min_interval_rem}ms"
                )

    window_usage: list[RateWindowStatus] = []
    blocked_by_burst = False
    blocked_by_rate = False

    for rule in _collect_effective_rate_limits(policy):
        window_start = candidate_ms - rule.window_ms
        in_window = [ts for ts in sorted_history if window_start < ts <= candidate_ms]
        used = len(in_window)
        remaining = max(0, rule.max_posts - used)
        exceeded = used >= rule.max_posts
        resets_at_ms: Optional[int] = None

        if exceeded:
            if rule.max_posts <= 0:
                next_rate_ready = None
                reasons.append(f"Rate limit '{rule.label}' disables posting (max_posts=0)")
            else:
                blocking_idx = used - rule.max_posts
                oldest_blocking = in_window[blocking_idx]
                resets_at_ms = oldest_blocking + rule.window_ms
                if next_rate_ready is not None:
                    next_rate_ready = max(next_rate_ready, resets_at_ms)
                reasons.append(
                    f"Rate limit '{rule.label}' reached ({used}/{rule.max_posts} in {rule.window_ms}ms)"
                )

            if rule.label == "burst":
                blocked_by_burst = True
            else:
                blocked_by_rate = True

        window_usage.append(
            RateWindowStatus(
                label=rule.label,
                used=used,
                limit=rule.max_posts,
                window_ms=rule.window_ms,
                remaining=remaining,
                exceeded=exceeded,
                resets_at_ms=resets_at_ms,
            )
        )

    return (
        min_interval_rem,
        window_usage,
        next_rate_ready,
        blocked_by_burst,
        blocked_by_rate,
        reasons,
    )


def compute_next_available_slot(
    now_ms: int,
    history_ms: Sequence[int],
    policy: PlatformSchedulePolicy,
    *,
    max_lookahead_days: int = MAX_LOOKAHEAD_DAYS,
) -> Optional[int]:
    safe_now = int(now_ms)
    sorted_history = _normalize_history_ms(history_ms)
    max_end_ms = safe_now + max(1, int(max_lookahead_days)) * DAY_MS

    cursor = safe_now
    for _ in range(MAX_SEARCH_ITERATIONS):
        if cursor > max_end_ms:
            return None

        _, _, next_rate_ready, _, _, _ = _evaluate_rate_constraints_at(
            cursor, sorted_history, policy
        )
        if next_rate_ready is None:
            return None
        if next_rate_ready > cursor:
            cursor = next_rate_ready
            continue

        clock_ready = _advance_to_next_permitted_clock_ms(cursor, policy, max_end_ms)
        if clock_ready is None:
            return None
        if clock_ready > cursor:
            cursor = clock_ready
            continue

        return cursor

    return None


def evaluate_posting_slot(
    now_ms: int,
    history_ms: Sequence[int],
    policy: PlatformSchedulePolicy,
    *,
    max_lookahead_days: int = MAX_LOOKAHEAD_DAYS,
) -> PostingSlotEvaluation:
    safe_now = int(now_ms)
    sorted_history = _normalize_history_ms(history_ms)

    quiet_active = is_in_quiet_hours(safe_now, policy)
    in_allowed = is_in_allowed_window(safe_now, policy)
    (
        min_interval_rem,
        window_usage,
        _,
        blocked_by_burst,
        blocked_by_rate,
        rate_reasons,
    ) = _evaluate_rate_constraints_at(safe_now, sorted_history, policy)

    blocked_reasons: list[str] = []
    reasons: list[str] = []

    if quiet_active:
        blocked_reasons.append("quiet_hours")
        reasons.append("Current timestamp falls within configured quiet hours")
    if not in_allowed:
        blocked_reasons.append("outside_allowed_window")
        reasons.append("Current timestamp is outside configured allowed posting windows")
    if min_interval_rem > 0:
        blocked_reasons.append("min_interval")
    if blocked_by_burst:
        blocked_reasons.append("burst_limit")
    if blocked_by_rate:
        blocked_reasons.append("rate_limit")
    reasons.extend(rate_reasons)

    allowed = len(blocked_reasons) == 0
    next_available = (
        safe_now
        if allowed
        else compute_next_available_slot(
            safe_now,
            sorted_history,
            policy,
            max_lookahead_days=max_lookahead_days,
        )
    )

    if not allowed and next_available is None:
        blocked_reasons.append("no_available_slot")
        reasons.append(f"No valid posting slot available within {max_lookahead_days} days")

    return PostingSlotEvaluation(
        platform=policy.platform,
        allowed=allowed,
        evaluated_at_ms=safe_now,
        evaluated_at_iso=_format_iso_ms(safe_now),
        blocked_reasons=tuple(blocked_reasons),
        reasons=tuple(reasons),
        next_available_at_ms=next_available,
        next_available_at_iso=(
            _format_iso_ms(next_available) if next_available is not None else None
        ),
        wait_ms=max(0, next_available - safe_now) if next_available is not None else None,
        min_interval_remaining_ms=min_interval_rem,
        quiet_hours_active=quiet_active,
        in_allowed_window=in_allowed,
        window_usage=tuple(window_usage),
    )


def plan_posting_schedule(
    count: int,
    start_ms: int,
    history_ms: Sequence[int],
    policy: PlatformSchedulePolicy,
    *,
    max_lookahead_days: int = MAX_LOOKAHEAD_DAYS,
) -> list[PlannedPostingSlot]:
    target_count = max(0, int(count))
    if target_count == 0:
        return []

    virtual_history = _normalize_history_ms(history_ms)
    slots: list[PlannedPostingSlot] = []
    cursor = int(start_ms)
    prev_slot_ms = cursor

    for idx in range(target_count):
        next_slot = compute_next_available_slot(
            cursor,
            virtual_history,
            policy,
            max_lookahead_days=max_lookahead_days,
        )
        if next_slot is None:
            break

        wait_from_prev = (
            max(0, next_slot - cursor) if idx == 0 else max(0, next_slot - prev_slot_ms)
        )
        slots.append(
            PlannedPostingSlot(
                index=idx,
                platform=policy.platform,
                scheduled_at_ms=next_slot,
                scheduled_at_iso=_format_iso_ms(next_slot),
                wait_from_previous_ms=wait_from_prev,
            )
        )

        virtual_history.append(next_slot)
        virtual_history.sort()
        prev_slot_ms = next_slot
        step = max(1, int(policy.min_interval_ms)) if policy.min_interval_ms > 0 else 1
        cursor = next_slot + step

    return slots


def compute_allowed_windows_for_date(
    date_iso: str,
    policy: PlatformSchedulePolicy,
) -> list[AllowedWindowInterval]:
    """Compute exact UTC [start_ms, end_ms] allowed posting intervals for a local date (YYYY-MM-DD)."""
    match = _ISO_DATE_RE.match(date_iso.strip())
    if not match:
        raise ValueError(f"Invalid date string (expected YYYY-MM-DD): {date_iso}")
    year, month, day = int(match.group(1)), int(match.group(2)), int(match.group(3))
    try:
        probe_dt = datetime(year, month, day, 12, 0, 0, tzinfo=timezone.utc)
    except ValueError as err:
        raise ValueError(f"Invalid calendar date: {date_iso}") from err

    probe_utc = int(probe_dt.timestamp() * 1000)
    scan_start = probe_utc - 26 * HOUR_MS
    scan_end = probe_utc + 26 * HOUR_MS

    day_start_ms: Optional[int] = None
    day_end_ms: Optional[int] = None
    ts = scan_start
    while ts <= scan_end:
        parts = _get_local_clock_parts(ts, policy)
        if parts.year == year and parts.month == month and parts.day == day:
            if day_start_ms is None:
                day_start_ms = ts
            day_end_ms = ts + MINUTE_MS
        elif day_start_ms is not None:
            break
        ts += MINUTE_MS

    if day_start_ms is None or day_end_ms is None:
        return []

    intervals: list[AllowedWindowInterval] = []
    open_start: Optional[int] = None
    ts = day_start_ms
    while ts < day_end_ms:
        permitted = _is_clock_permitted(ts, policy)
        if permitted and open_start is None:
            open_start = ts
        elif not permitted and open_start is not None:
            intervals.append(
                AllowedWindowInterval(
                    start_ms=open_start,
                    end_ms=ts,
                    start_iso=_format_iso_ms(open_start),
                    end_iso=_format_iso_ms(ts),
                    duration_ms=ts - open_start,
                )
            )
            open_start = None
        ts += MINUTE_MS

    if open_start is not None:
        intervals.append(
            AllowedWindowInterval(
                start_ms=open_start,
                end_ms=day_end_ms,
                start_iso=_format_iso_ms(open_start),
                end_iso=_format_iso_ms(day_end_ms),
                duration_ms=day_end_ms - open_start,
            )
        )

    return intervals

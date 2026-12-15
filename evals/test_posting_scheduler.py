"""Offline unit tests for Python deterministic posting cadence and rate-limit scheduler."""

from __future__ import annotations

from datetime import datetime, timezone

from agents.core.posting_scheduler import (
    DAY_MS,
    HOUR_MS,
    MINUTE_MS,
    BurstLimitConfig,
    PlatformSchedulePolicy,
    RateLimitRule,
    TimeWindowRule,
    compute_allowed_windows_for_date,
    compute_next_available_slot,
    evaluate_posting_slot,
    get_default_platform_policy,
    is_in_allowed_window,
    is_in_quiet_hours,
    plan_posting_schedule,
)


def _ms(iso_str: str) -> int:
    dt = datetime.fromisoformat(iso_str.replace("Z", "+00:00")).astimezone(timezone.utc)
    return int(round(dt.timestamp() * 1000))


def test_allowed_windows_for_date_subtracts_quiet_hours() -> None:
    policy = PlatformSchedulePolicy(
        platform="x",
        utc_offset_minutes=0,
        allowed_windows=(TimeWindowRule(start_hour=8, end_hour=22),),
        quiet_hours=(
            TimeWindowRule(start_hour=12, start_minute=30, end_hour=13, end_minute=30),
            TimeWindowRule(start_hour=23, end_hour=7),
        ),
    )
    windows = compute_allowed_windows_for_date("2026-12-16", policy)
    assert len(windows) == 2
    assert windows[0].start_iso == "2026-12-16T08:00:00.000Z"
    assert windows[0].end_iso == "2026-12-16T12:30:00.000Z"
    assert windows[1].start_iso == "2026-12-16T13:30:00.000Z"
    assert windows[1].end_iso == "2026-12-16T22:00:00.000Z"


def test_overnight_quiet_hours_exact_wake_timestamp() -> None:
    policy = PlatformSchedulePolicy(
        platform="moltbook",
        utc_offset_minutes=0,
        quiet_hours=(TimeWindowRule(start_hour=23, end_hour=7),),
    )
    late_night = _ms("2026-12-16T23:45:12.500Z")
    assert is_in_quiet_hours(late_night, policy) is True
    assert is_in_allowed_window(late_night, policy) is True

    res = evaluate_posting_slot(late_night, [], policy)
    assert res.allowed is False
    assert res.blocked_reasons == ("quiet_hours",)
    assert res.next_available_at_iso == "2026-12-17T07:00:00.000Z"
    assert res.wait_ms == _ms("2026-12-17T07:00:00.000Z") - late_night


def test_iana_timezone_dst_spring_forward_exact_boundary() -> None:
    policy = PlatformSchedulePolicy(
        platform="x",
        time_zone="America/New_York",
        quiet_hours=(TimeWindowRule(start_hour=23, end_hour=7),),
    )
    before_jump = _ms("2026-03-08T06:30:00.000Z")
    next_ms = compute_next_available_slot(before_jump, [], policy)
    assert next_ms == _ms("2026-03-08T11:00:00.000Z")


def test_min_interval_burst_daily_caps_and_quiet_rollover() -> None:
    policy = PlatformSchedulePolicy(
        platform="x",
        utc_offset_minutes=0,
        min_interval_ms=30 * MINUTE_MS,
        burst_limit=BurstLimitConfig(max_posts=2, window_ms=2 * HOUR_MS),
        rate_limits=(RateLimitRule(label="daily", max_posts=3, window_ms=DAY_MS),),
        quiet_hours=(TimeWindowRule(start_hour=22, end_hour=8),),
    )

    history = [_ms("2026-12-16T19:00:00.000Z"), _ms("2026-12-16T20:15:00.000Z")]
    eval1 = evaluate_posting_slot(_ms("2026-12-16T20:30:00.000Z"), history, policy)
    assert eval1.allowed is False
    assert "min_interval" in eval1.blocked_reasons
    assert "burst_limit" in eval1.blocked_reasons
    assert eval1.next_available_at_iso == "2026-12-16T21:00:00.000Z"

    history3 = [*history, _ms("2026-12-16T21:00:00.000Z")]
    eval2 = evaluate_posting_slot(_ms("2026-12-16T21:30:00.000Z"), history3, policy)
    assert eval2.allowed is False
    assert "rate_limit" in eval2.blocked_reasons
    assert eval2.next_available_at_iso == "2026-12-17T19:00:00.000Z"

    late_history = [_ms("2026-12-16T20:15:00.000Z"), _ms("2026-12-16T21:15:00.000Z")]
    eval3 = evaluate_posting_slot(_ms("2026-12-16T21:30:00.000Z"), late_history, policy)
    assert eval3.next_available_at_iso == "2026-12-17T08:00:00.000Z"


def test_plan_posting_schedule_matches_ts_parity() -> None:
    policy = PlatformSchedulePolicy(
        platform="bluesky",
        utc_offset_minutes=0,
        min_interval_ms=60 * MINUTE_MS,
        burst_limit=BurstLimitConfig(max_posts=2, window_ms=3 * HOUR_MS),
        quiet_hours=(TimeWindowRule(start_hour=13, end_hour=15),),
        allowed_windows=(TimeWindowRule(start_hour=9, end_hour=18),),
    )

    plan = plan_posting_schedule(4, _ms("2026-12-16T08:15:00.000Z"), [], policy)
    assert [slot.scheduled_at_iso for slot in plan] == [
        "2026-12-16T09:00:00.000Z",
        "2026-12-16T10:00:00.000Z",
        "2026-12-16T12:00:00.000Z",
        "2026-12-16T15:00:00.000Z",
    ]


def test_impossible_policy_and_defaults() -> None:
    impossible = PlatformSchedulePolicy(
        platform="locked",
        utc_offset_minutes=0,
        quiet_hours=(TimeWindowRule(start_hour=0, end_hour=24),),
    )
    res = evaluate_posting_slot(
        _ms("2026-12-16T12:00:00.000Z"),
        [],
        impossible,
        max_lookahead_days=2,
    )
    assert res.allowed is False
    assert res.next_available_at_ms is None
    assert "no_available_slot" in res.blocked_reasons

    x_default = get_default_platform_policy("x")
    assert x_default.platform == "x"
    assert x_default.time_zone == "America/New_York"

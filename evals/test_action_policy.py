"""Deterministic unit tests for Python agent action-policy guardrails."""

from __future__ import annotations

from datetime import datetime, timezone

from agents.core.action_policy import (
    ActionPolicyConfig,
    ActionPolicyGuard,
    QuietHoursRule,
    WindowCapRule,
    compute_text_similarity,
    evaluate_action_policy,
    evaluate_quiet_hours_rule,
    normalize_content_for_dedup,
)


def _utc_ms(year: int, month: int, day: int, hour: int, minute: int = 0) -> int:
    return int(datetime(year, month, day, hour, minute, tzinfo=timezone.utc).timestamp() * 1000)


class TestActionPolicyGuardrails:
    def test_enforces_per_action_and_global_window_rate_caps(self):
        clock_state = {"now": _utc_ms(2026, 6, 15, 14, 0)}
        guard = ActionPolicyGuard(
            ActionPolicyConfig(
                window_caps=(
                    WindowCapRule(action="post", max_count=2, window_ms=60 * 60 * 1000),
                    WindowCapRule(action="*", max_count=3, window_ms=60 * 60 * 1000),
                )
            ),
            clock=lambda: clock_state["now"],
        )

        d1 = guard.check_and_record("post", content="First post about deterministic evals.")
        assert d1.allowed is True
        assert len(d1.window_usage) == 2

        clock_state["now"] += 10 * 60 * 1000
        d2 = guard.check_and_record("post", content="Second post about SQLite WAL checkpoints.")
        assert d2.allowed is True

        clock_state["now"] += 5 * 60 * 1000
        d3 = guard.check_and_record("post", content="Third distinct post about Rust async IO.")
        assert d3.allowed is False
        assert d3.blocked_by == ("rate_cap",)
        assert d3.retry_after_ms == 45 * 60 * 1000

        # Reply still allowed under global cap (3/hr)
        assert guard.check_and_record("reply", content="Great writeup!").allowed is True

        # Global cap now exhausted
        d_engage = guard.check_and_record("engage")
        assert d_engage.allowed is False
        assert d_engage.blocked_by == ("rate_cap",)
        assert d_engage.retry_after_ms == 45 * 60 * 1000

        # Rollover frees slot at t0 + 60m
        clock_state["now"] += 45 * 60 * 1000
        d4 = guard.check_and_record("post", content="Fresh post after window expiry.")
        assert d4.allowed is True

    def test_suppresses_near_duplicate_posts_and_allows_distinct_or_expired(self):
        clock_state = {"now": _utc_ms(2026, 6, 15, 15, 0)}
        guard = ActionPolicyGuard(
            ActionPolicyConfig(
                duplicate_window_ms=24 * 60 * 60 * 1000,
                duplicate_similarity_threshold=0.75,
            ),
            clock=lambda: clock_state["now"],
        )

        assert normalize_content_for_dedup("Check THIS!! https://x.com/foo  ") == "check this"

        original = (
            "Just shipped our deterministic agent scheduler with cycle checks and priority tiers."
        )
        assert guard.check_and_record("post", content=original).allowed is True

        clock_state["now"] += 60_000
        variant = guard.evaluate(
            "post",
            content="  JUST SHIPPED our deterministic agent scheduler with cycle checks and priority tiers!! https://molt.tui ",
        )
        assert variant.allowed is False
        assert variant.blocked_by == ("near_duplicate",)
        assert variant.duplicate_match is not None
        assert variant.duplicate_match.similarity == 1.0

        near_dup = "Just shipped our new deterministic agent scheduler with cycle checks and priority tiers."
        assert compute_text_similarity(original, near_dup) >= 0.75
        d_near = guard.evaluate("post", content=near_dup)
        assert d_near.allowed is False
        assert "near_duplicate" in d_near.blocked_by
        assert d_near.retry_after_ms == 24 * 60 * 60 * 1000 - 60_000

        distinct = guard.evaluate(
            "post",
            content="Debugging flaky Chrome CDP WebSocket reconnects across Windows WSL bridges.",
        )
        assert distinct.allowed is True
        assert distinct.duplicate_match is None

        # After lookback expiry, same post is allowed again
        clock_state["now"] += 24 * 60 * 60 * 1000
        assert guard.evaluate("post", content=original).allowed is True

    def test_enforces_quiet_hours_overnight_timezone_days_and_exemptions(self):
        overnight = QuietHoursRule(
            start_hour=23,
            end_hour=7,
            utc_offset_minutes=0,
            exempt_actions=("healthcheck",),
        )

        late_night = _utc_ms(2026, 6, 15, 23, 30)
        active, retry_ms, _ = evaluate_quiet_hours_rule(late_night, "post", overnight)
        assert active is True
        assert retry_ms == (7 * 60 + 30) * 60 * 1000

        early_morning = _utc_ms(2026, 6, 16, 3, 15)
        active_early, retry_early, _ = evaluate_quiet_hours_rule(early_morning, "post", overnight)
        assert active_early is True
        assert retry_early == (3 * 60 + 45) * 60 * 1000

        morning_open = _utc_ms(2026, 6, 16, 7, 0)
        assert evaluate_quiet_hours_rule(morning_open, "post", overnight)[0] is False
        assert evaluate_quiet_hours_rule(late_night, "healthcheck", overnight)[0] is False

        # America/New_York EDT (UTC-4): 2026-06-16 04:00 UTC == 00:00 EDT
        ny_rule = QuietHoursRule(start_hour=23, end_hour=7, time_zone="America/New_York")
        ny_active, ny_retry, _ = evaluate_quiet_hours_rule(
            _utc_ms(2026, 6, 16, 4, 0), "post", ny_rule
        )
        assert ny_active is True
        assert ny_retry == 7 * 60 * 60 * 1000

        # Monday-only afternoon quiet hours (Sun=0, Mon=1)
        mon_rule = QuietHoursRule(
            start_hour=13, end_hour=15, utc_offset_minutes=0, days_of_week=(1,)
        )
        assert evaluate_quiet_hours_rule(_utc_ms(2026, 6, 15, 14, 0), "post", mon_rule)[0] is True
        assert evaluate_quiet_hours_rule(_utc_ms(2026, 6, 16, 14, 0), "post", mon_rule)[0] is False

    def test_combined_guardrails_and_state_serialization_round_trip(self):
        base_ms = _utc_ms(2026, 6, 15, 23, 30)
        config = ActionPolicyConfig(
            window_caps=(WindowCapRule(action="post", max_count=1, window_ms=3_600_000),),
            duplicate_window_ms=3_600_000,
            duplicate_similarity_threshold=0.8,
            quiet_hours=(QuietHoursRule(start_hour=23, end_hour=7, utc_offset_minutes=0),),
        )

        guard = ActionPolicyGuard(config, clock=lambda: base_ms)
        guard.record(
            "post",
            content="Shipping local RL guardrails for autonomous posting",
            ts=base_ms - 600_000,
        )

        restored = ActionPolicyGuard.from_dict(
            guard.to_dict(), config=config, clock=lambda: base_ms
        )
        decision = restored.evaluate(
            "post",
            content="Shipping local RL guardrails for autonomous posting!",
        )

        assert decision.allowed is False
        assert decision.quiet_hours_active is True
        assert decision.blocked_by == ("quiet_hours", "rate_cap", "near_duplicate")
        assert decision.retry_after_ms == (7 * 60 + 30) * 60 * 1000

        direct = evaluate_action_policy(
            "post",
            restored.get_history(),
            config,
            content="Shipping local RL guardrails for autonomous posting!",
            now_ms=base_ms,
        )
        assert direct == decision

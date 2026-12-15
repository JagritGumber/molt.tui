"""Deterministic unit tests for Python twitter-rl reward normalization and recency scoring."""

from __future__ import annotations

import math
from datetime import datetime, timezone
from pathlib import Path

import pytest

from agents.core.twitter_rl import (
    TwitterRLEngine,
    clamp_zscore,
    compute_raw_reward,
    normalize_rolling_rewards,
    recency_decay_weight,
    rolling_window_stats,
    score_patterns_with_recency,
)


class TestRollingNormalizationAndClamping:
    def test_compute_raw_reward_guards_non_finite_and_negative_metrics(self):
        assert compute_raw_reward(likes=10, retweets=2, replies=3) == 10 + 6 + 15
        assert compute_raw_reward(likes=-5, retweets=float("nan"), replies=float("inf")) == 0.0
        assert compute_raw_reward(likes=True, retweets=None, replies="bad") == 0.0
        with_impressions = compute_raw_reward(likes=10, retweets=0, replies=0, impressions=100)
        assert with_impressions == pytest.approx(12.0, abs=1e-6)

    def test_rolling_window_stats_tracks_trailing_window_and_handles_edge_cases(self):
        assert rolling_window_stats([], window_size=5) == []

        single = rolling_window_stats([42.0], window_size=5)
        assert len(single) == 1
        assert single[0]["mean"] == 42.0
        assert single[0]["std"] == 0.0

        constant = rolling_window_stats([10.0, 10.0, 10.0], window_size=3)
        assert all(item["std"] == 0.0 for item in constant)

        series = rolling_window_stats([10.0, 20.0, 30.0, 40.0], window_size=2)
        # Window at index 3 is [30.0, 40.0] -> mean=35.0, std=5.0
        assert series[3]["window_count"] == 2.0
        assert series[3]["mean"] == pytest.approx(35.0)
        assert series[3]["std"] == pytest.approx(5.0)

        sanitized = rolling_window_stats([float("nan"), 10.0, float("inf")], window_size=3)
        assert sanitized[0]["value"] == 0.0
        assert sanitized[2]["value"] == 0.0

    def test_clamp_zscore_caps_positive_and_negative_outliers(self):
        raw_z, clamped_z, clamped = clamp_zscore(1000.0, mean=10.0, std=5.0, max_z=2.5)
        assert raw_z == pytest.approx(198.0)
        assert clamped_z == pytest.approx(2.5)
        assert clamped is True

        raw_neg, clamped_neg, neg_clamped = clamp_zscore(-500.0, mean=10.0, std=5.0, max_z=2.5)
        assert raw_neg < -2.5
        assert clamped_neg == pytest.approx(-2.5)
        assert neg_clamped is True

        raw_in, clamped_in, in_clamped = clamp_zscore(15.0, mean=10.0, std=5.0, max_z=2.5)
        assert raw_in == pytest.approx(1.0)
        assert clamped_in == pytest.approx(1.0)
        assert in_clamped is False

        assert clamp_zscore(10.0, mean=10.0, std=0.0) == (0.0, 0.0, False)
        assert clamp_zscore(float("nan"), mean=10.0, std=5.0) == (0.0, 0.0, False)

    def test_normalize_rolling_rewards_clamps_viral_spike_within_bounds(self):
        # 10 steady baseline samples followed by an extreme viral spike.
        rewards = [10.0, 11.0, 9.0, 10.0, 12.0, 8.0, 10.0, 11.0, 9.0, 10.0, 5000.0]
        normalized = normalize_rolling_rewards(rewards, window_size=11, max_z=2.0, min_samples=2)

        assert normalized[0]["normalized"] == 0.0  # warmup (window_count=1 < min_samples=2)
        spike = normalized[-1]
        assert spike["clamped"] is True
        assert spike["clamped_z"] == pytest.approx(2.0)
        assert spike["normalized"] == pytest.approx(1.0)
        assert all(-1.0 <= entry["normalized"] <= 1.0 for entry in normalized)


class TestRecencyDecayAndPatternScoring:
    def test_recency_decay_weight_obeys_half_life_and_floor(self):
        assert recency_decay_weight(0.0, half_life_hours=72.0) == pytest.approx(1.0)
        assert recency_decay_weight(-12.0, half_life_hours=72.0) == pytest.approx(1.0)
        assert recency_decay_weight(72.0, half_life_hours=72.0) == pytest.approx(0.5)
        assert recency_decay_weight(144.0, half_life_hours=72.0) == pytest.approx(0.25)
        assert recency_decay_weight(10_000.0, half_life_hours=72.0, min_weight=0.05) == 0.05
        assert recency_decay_weight(float("nan"), min_weight=0.05) == 0.05

    def test_score_patterns_with_recency_is_order_invariant_and_favors_recent_winners(self):
        now_sec = 1_750_000_000.0
        hour = 3600.0
        samples = [
            # Old high-performing bold-claim posts (10 days ago)
            {
                "tweetId": "t1",
                "pattern": "bold-claim",
                "postedAt": int((now_sec - 240 * hour) * 1000),
                "measured": True,
                "score": 80.0,
            },
            {
                "tweetId": "t2",
                "pattern": "build-in-public",
                "postedAt": int((now_sec - 220 * hour) * 1000),
                "measured": True,
                "score": 15.0,
            },
            # Recent shift: bold-claim flops, build-in-public consistently wins
            {
                "tweetId": "t3",
                "pattern": "bold-claim",
                "postedAt": int((now_sec - 12 * hour) * 1000),
                "measured": True,
                "score": 5.0,
            },
            {
                "tweetId": "t4",
                "pattern": "build-in-public",
                "postedAt": int((now_sec - 6 * hour) * 1000),
                "measured": True,
                "score": 95.0,
            },
            {
                "tweetId": "t5",
                "pattern": "build-in-public",
                "postedAt": int((now_sec - 2 * hour) * 1000),
                "measured": True,
                "score": 110.0,
            },
            # Unmeasured tweet must be ignored
            {
                "tweetId": "t6",
                "pattern": "bold-claim",
                "postedAt": int((now_sec - 1 * hour) * 1000),
                "measured": False,
                "score": 9999.0,
            },
        ]

        s1 = score_patterns_with_recency(samples, now_ts=now_sec, half_life_hours=48.0, max_z=2.5)
        s2 = score_patterns_with_recency(
            list(reversed(samples)), now_ts=now_sec, half_life_hours=48.0, max_z=2.5
        )
        assert s1 == s2
        assert (
            s1["build-in-public"]["weighted_normalized"] > s1["bold-claim"]["weighted_normalized"]
        )
        assert s1["build-in-public"]["weighted_normalized"] > 0.0
        assert s1["bold-claim"]["weighted_normalized"] < 0.0
        assert s1["bold-claim"]["sample_count"] == 2
        assert s1["build-in-public"]["sample_count"] == 3


class TestTwitterRLEngineIntegration:
    def test_engine_tracks_measures_updates_weights_and_snapshots_playbook(self, tmp_path: Path):
        base_dt = datetime(2026, 6, 10, 12, 0, 0, tzinfo=timezone.utc)
        now_sec = base_dt.timestamp()
        hour_ms = 3600 * 1000

        engine = TwitterRLEngine(
            state_dir=tmp_path,
            clock=lambda: base_dt,
            window_size=10,
            max_z=2.0,
            half_life_hours=48.0,
        )
        initial_pb = engine.playbook_store.load_playbook()
        initial_weights = {p["name"]: p["avgEngagement"] for p in initial_pb["patterns"]}

        # Track baseline + clear recent winner/loser separation
        engine.track_tweet(
            "tw-1", "bold-claim", "old post", posted_at_ms=int(now_sec * 1000) - 48 * hour_ms
        )
        engine.track_tweet(
            "tw-2", "build-in-public", "shipped 1", posted_at_ms=int(now_sec * 1000) - 24 * hour_ms
        )
        engine.track_tweet(
            "tw-3", "bold-claim", "flop", posted_at_ms=int(now_sec * 1000) - 6 * hour_ms
        )
        engine.track_tweet(
            "tw-4", "build-in-public", "shipped 2", posted_at_ms=int(now_sec * 1000) - 2 * hour_ms
        )

        assert engine.record_metrics("tw-1", likes=5, retweets=0, replies=0)
        assert engine.record_metrics("tw-2", likes=40, retweets=8, replies=6)
        assert engine.record_metrics("tw-3", likes=1, retweets=0, replies=0)
        assert engine.record_metrics("tw-4", likes=60, retweets=12, replies=10)
        assert engine.record_metrics("missing-id", likes=10, retweets=0, replies=0) is False

        result = engine.update_pattern_weights(now_ts=now_sec)
        assert result["updated"] >= 1
        assert "snapshot_version" in result
        assert len(result["changes"]) == result["updated"]

        updated_pb = engine.playbook_store.load_playbook()
        updated_weights = {p["name"]: p["avgEngagement"] for p in updated_pb["patterns"]}
        assert updated_weights["build-in-public"] > initial_weights["build-in-public"]
        assert updated_weights["bold-claim"] < initial_weights["bold-claim"]
        for weight in updated_weights.values():
            assert 1.0 <= weight <= 10.0
            assert math.isfinite(weight)

        # Pre-update snapshot exists and rolls back cleanly to exact initial weights
        rollback = engine.playbook_store.rollback(result["snapshot_version"])
        assert rollback["ok"] is True
        restored = {
            p["name"]: p["avgEngagement"] for p in engine.playbook_store.load_playbook()["patterns"]
        }
        assert restored == initial_weights

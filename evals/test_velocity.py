"""Offline unit tests for agents.core.velocity."""

from __future__ import annotations

from agents.core.velocity import (
    EngagementSnapshot,
    VelocityThresholds,
    VelocityWeights,
    classify_post_velocity,
    compute_velocity_curve,
    compute_weighted_engagement,
    format_velocity_report_markdown,
    rank_posts_by_velocity,
)


def test_weighted_engagement_and_velocity_curve_math() -> None:
    snap = EngagementSnapshot(minutes_since_post=10, likes=10, replies=2, reposts=3, bookmarks=1)
    assert compute_weighted_engagement(snap) == 10 * 1.0 + 2 * 5.0 + 3 * 3.0 + 1 * 2.0

    # Provide out-of-order snapshots to verify deterministic sorting
    curve = compute_velocity_curve(
        "post-math",
        [
            {"minute": 30, "weighted_override": 90},
            {"minute": 10, "weighted_override": 20},
            {"minute": 60, "weighted_override": 120},
        ],
    )

    assert curve.duration_minutes == 60.0
    assert curve.total_engagement == 120.0
    assert curve.is_monotonic is True
    # Intervals: (0->10: +20 => 2.0/min), (10->30: +70 => 3.5/min), (30->60: +30 => 1.0/min)
    assert [p.velocity_per_min for p in curve.points] == [2.0, 3.5, 1.0]
    assert curve.peak_velocity_per_min == 3.5
    assert curve.peak_minute == 30.0
    assert curve.early_velocity_per_min == 3.0  # 90 / 30 min
    assert curve.late_velocity_per_min == 1.0  # (120 - 90) / 30 min
    assert curve.average_velocity_per_min == 2.0  # 120 / 60 min
    assert curve.velocity_decay_ratio == round(1.0 / 3.0, 4)


def test_interpolates_early_window_boundary_from_iso_timestamps() -> None:
    curve = compute_velocity_curve(
        "post-iso",
        [
            {"ts": "2026-12-16T10:15:00Z", "weighted_override": 30},
            {"ts": "2026-12-16T10:45:00Z", "weighted_override": 90},
        ],
        published_at="2026-12-16T10:00:00Z",
        early_window_minutes=30.0,
    )

    assert curve.duration_minutes == 45.0
    # At minute 30 (midpoint between 15 and 45), interpolated engagement is 60 => 2.0/min
    assert curve.early_velocity_per_min == 2.0
    # From 30 to 45: +30 over 15 min => 2.0/min
    assert curve.late_velocity_per_min == 2.0
    assert curve.velocity_decay_ratio == 1.0


def test_classifies_breakout_steady_and_flat_posts() -> None:
    breakout = classify_post_velocity(
        "p-breakout",
        [
            {"minute": 5, "likes": 10, "replies": 2, "reposts": 2},  # 26
            {"minute": 15, "likes": 25, "replies": 6, "reposts": 5},  # 70
            {"minute": 30, "likes": 45, "replies": 10, "reposts": 8},  # 119
        ],
    )
    assert breakout.label == "breakout"
    assert breakout.confidence >= 0.7
    assert breakout.early_velocity_per_min > 2.0
    assert breakout.peak_velocity_per_min > 3.0

    steady = classify_post_velocity(
        "p-steady",
        [
            {"minute": 15, "likes": 4, "replies": 1},  # 9
            {"minute": 30, "likes": 8, "replies": 2},  # 18
            {"minute": 60, "likes": 16, "replies": 4},  # 36
        ],
    )
    assert steady.label == "steady"
    assert steady.early_velocity_per_min == 0.6
    assert steady.average_velocity_per_min == 0.6

    flat = classify_post_velocity(
        "p-flat",
        [
            {"minute": 15, "likes": 1},
            {"minute": 60, "likes": 2},
        ],
    )
    assert flat.label == "flat"
    assert flat.total_engagement == 2.0


def test_handles_empty_and_non_monotonic_snapshots_gracefully() -> None:
    empty = classify_post_velocity("p-empty", [])
    assert empty.label == "flat"
    assert empty.total_engagement == 0.0
    assert empty.curve.points == []

    noisy = classify_post_velocity(
        "p-noisy",
        [
            {"minute": 10, "weighted_override": 20},
            {"minute": 20, "weighted_override": 15},  # unliked dip
            {"minute": 30, "weighted_override": 25},
        ],
    )
    assert noisy.curve.is_monotonic is False
    assert noisy.curve.points[1].delta_engagement == -5.0
    assert noisy.curve.points[1].velocity_per_min == 0.0
    assert any("non-monotonic" in r for r in noisy.reasons)


def test_batch_ranking_and_markdown_report() -> None:
    report = rank_posts_by_velocity(
        [
            {"post_id": "flat-1", "snapshots": [{"minute": 30, "likes": 1}]},
            {
                "post_id": "steady-1",
                "snapshots": [{"minute": 30, "weighted_override": 15}],
            },
            {
                "post_id": "breakout-2",
                "snapshots": [
                    {"minute": 10, "weighted_override": 40},
                    {"minute": 30, "weighted_override": 100},
                ],
            },
            {
                "post_id": "breakout-1",
                "snapshots": [
                    {"minute": 10, "weighted_override": 50},
                    {"minute": 30, "weighted_override": 150},
                ],
            },
        ],
        weights=VelocityWeights(),
        thresholds=VelocityThresholds(),
    )

    assert report.total_posts == 4
    assert report.breakout_count == 2
    assert report.steady_count == 1
    assert report.flat_count == 1
    assert [c.post_id for c in report.classifications] == [
        "breakout-1",
        "breakout-2",
        "steady-1",
        "flat-1",
    ]

    md = format_velocity_report_markdown(report)
    assert "# Engagement Velocity Report" in md
    assert "| breakout-1 | breakout |" in md
    assert "| flat-1 | flat |" in md

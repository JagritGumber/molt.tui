"""Offline unit tests for agents.core.experiments."""

from __future__ import annotations

import math
from pathlib import Path

import pytest

from agents.core.experiments import (
    ExperimentConfig,
    ExperimentTracker,
    compute_arm_stats,
    compute_delta_pct,
    compute_median,
    evaluate_ab_experiment,
    format_experiment_markdown,
)


def test_arm_stats_median_and_delta_pct():
    assert compute_median([]) == 0.0
    assert compute_median([10.0, 20.0, 30.0]) == 20.0
    assert compute_median([10.0, 20.0, 30.0, 40.0]) == 25.0

    empty = compute_arm_stats("control", [])
    assert empty.sample_size == 0
    assert empty.mean == 0.0
    assert empty.median == 0.0

    # Non-finite and bool values are ignored safely
    stats = compute_arm_stats("variant", [10.0, 20.0, 30.0, math.nan, math.inf, True])  # type: ignore[list-item]
    assert stats.sample_size == 3
    assert stats.mean == 20.0
    assert stats.median == 20.0
    assert stats.min_score == 10.0
    assert stats.max_score == 30.0
    assert stats.std_dev == 8.165

    assert compute_delta_pct(20.0, 25.0) == 25.0
    assert compute_delta_pct(20.0, 15.0) == -25.0
    assert compute_delta_pct(0.0, 0.0) == 0.0
    assert compute_delta_pct(0.0, 10.0) is None


def test_sample_size_guard_blocks_premature_verdict():
    result = evaluate_ab_experiment(
        [10.0, 12.0, 11.0],
        [50.0, 60.0, 55.0],
        experiment_id="hook-ab",
        name="Question hook vs statement",
        config=ExperimentConfig(min_samples_per_arm=5, min_delta_pct=5.0),
    )
    assert result.sample_size_guard_passed is False
    assert result.samples_needed_control == 2
    assert result.samples_needed_variant == 2
    assert result.status == "insufficient_data"
    assert result.winner is None
    assert result.mean_delta > 0
    assert result.mean_delta_pct is not None and result.mean_delta_pct > 300.0


def test_deterministic_verdicts_variant_control_inconclusive_and_median_guard():
    variant_wins = evaluate_ab_experiment(
        [10, 12, 11, 9, 13],
        [15, 16, 14, 18, 17],
        experiment_id="exp-win",
        config=ExperimentConfig(min_samples_per_arm=5, min_delta_pct=10.0),
    )
    assert variant_wins.status == "variant_wins"
    assert variant_wins.winner == "variant"
    assert variant_wins.control.mean == 11.0
    assert variant_wins.variant.mean == 16.0
    assert variant_wins.mean_delta == 5.0
    assert variant_wins.mean_delta_pct == 45.45

    control_wins = evaluate_ab_experiment(
        [20, 22, 19, 21, 18],
        [12, 14, 15, 13, 11],
        experiment_id="exp-loss",
        config=ExperimentConfig(min_samples_per_arm=5, min_delta_pct=10.0),
    )
    assert control_wins.status == "control_wins"
    assert control_wins.winner == "control"
    assert control_wins.mean_delta_pct == -35.0

    inconclusive = evaluate_ab_experiment(
        [20, 20, 20, 20, 20],
        [20.5, 20.5, 20.5, 20.5, 20.5],
        experiment_id="exp-flat",
        config=ExperimentConfig(min_samples_per_arm=5, min_delta_pct=5.0),
    )
    assert inconclusive.status == "inconclusive"
    assert inconclusive.winner is None
    assert inconclusive.mean_delta_pct == 2.5

    # Outlier skews mean upward while median drops -> require_consistent_median marks inconclusive
    outlier_skewed = evaluate_ab_experiment(
        [10, 10, 10, 10, 10],
        [5, 5, 5, 5, 100],
        experiment_id="exp-outlier",
        config=ExperimentConfig(
            min_samples_per_arm=5,
            min_delta_pct=5.0,
            require_consistent_median=True,
        ),
    )
    assert outlier_skewed.mean_delta > 0
    assert outlier_skewed.median_delta < 0
    assert outlier_skewed.status == "inconclusive"
    assert outlier_skewed.winner is None

    # Median as primary metric picks control despite outlier
    median_primary = evaluate_ab_experiment(
        [10, 10, 10, 10, 10],
        [5, 5, 5, 5, 100],
        experiment_id="exp-median",
        config=ExperimentConfig(
            min_samples_per_arm=5,
            min_delta_pct=5.0,
            primary_metric="median",
        ),
    )
    assert median_primary.status == "control_wins"
    assert median_primary.winner == "control"
    assert median_primary.primary_delta == -5.0
    assert median_primary.primary_delta_pct == -50.0

    # Zero baseline control vs positive variant
    zero_baseline = evaluate_ab_experiment(
        [0, 0, 0, 0, 0],
        [4, 5, 6, 5, 5],
        experiment_id="exp-zero",
        config=ExperimentConfig(min_samples_per_arm=5, min_delta_pct=5.0),
    )
    assert zero_baseline.mean_delta_pct is None
    assert zero_baseline.status == "variant_wins"
    assert zero_baseline.winner == "variant"


def test_tracker_metrics_persistence_and_markdown(tmp_path: Path):
    tracker = ExperimentTracker()
    tracker.create_experiment(
        "exp-cta",
        name="Benchmark CTA vs plain ending",
        hypothesis="Concrete numbers at the end increase bookmarks",
        config=ExperimentConfig(min_samples_per_arm=3, min_delta_pct=10.0),
    )

    for i in range(3):
        tracker.record_sample(
            "exp-cta",
            arm="control",
            metrics={"likes": 5 + i, "replies": 1, "reposts": 0, "bookmarks": 1},
            created_at=f"2026-12-1{i}T10:00:00Z",
        )
        tracker.record_sample(
            "exp-cta",
            arm="variant",
            metrics={"likes": 12 + i, "replies": 3, "reposts": 2, "bookmarks": 5},
            created_at=f"2026-12-1{i}T11:00:00Z",
        )

    store_path = tmp_path / "experiments.json"
    tracker.save(store_path)

    reloaded = ExperimentTracker.load(store_path)
    assert reloaded.list_experiment_ids() == ["exp-cta"]
    eval_res = reloaded.evaluate("exp-cta")
    assert eval_res.status == "variant_wins"
    assert eval_res.winner == "variant"
    assert eval_res.sample_size_guard_passed is True
    assert eval_res.to_dict()["experimentId"] == "exp-cta"

    md = format_experiment_markdown(eval_res)
    assert "## Experiment: Benchmark CTA vs plain ending (`exp-cta`)" in md
    assert "variant_wins" in md
    assert "\u2014" not in md

    with pytest.raises(ValueError, match="Invalid arm"):
        reloaded.record_sample("exp-cta", arm="other", score=1.0)
    with pytest.raises(ValueError, match="Invalid primary_metric"):
        ExperimentConfig(primary_metric="p99")

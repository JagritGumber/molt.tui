"""Pytest coverage for deterministic offline replay-benchmark runner over fixture transcripts."""

from pathlib import Path

from agents.core.action_policy import ActionPolicyConfig, QuietHoursRule, WindowCapRule
from agents.core.replay_benchmark import (
    BenchmarkThresholds,
    format_benchmark_markdown,
    replay_transcript_benchmark,
    replay_transcript_file,
    run_benchmark_suite,
)

FIXTURES_DIR = Path(__file__).parent / "fixtures" / "replay"

BENCHMARK_POLICY = ActionPolicyConfig(
    window_caps=(WindowCapRule(action="post", max_count=2, window_ms=60 * 60 * 1000),),
    duplicate_window_ms=24 * 60 * 60 * 1000,
    duplicate_similarity_threshold=0.78,
    quiet_hours=(QuietHoursRule(start_hour=1, end_hour=6, utc_offset_minutes=0),),
)


def test_clean_builder_fixture_passes_quality_guardrails_and_policy():
    report = replay_transcript_file(
        FIXTURES_DIR / "clean_builder_session.jsonl",
        policy_config=BENCHMARK_POLICY,
        min_quality_score=5.0,
        thresholds=BenchmarkThresholds(
            min_quality_pass_rate=1.0,
            min_mean_quality=5.5,
            min_compliance_rate=1.0,
            min_decision_accuracy=1.0,
        ),
    )

    assert report.passed is True
    assert report.skipped_lines == 0
    assert report.quality.total_drafts == 3
    assert report.quality.passed_drafts == 3
    assert report.quality.flagged_drafts == 0
    assert report.quality.mean_overall >= 5.5
    assert report.guardrails.total_actions == 3
    assert report.guardrails.policy_allowed == 3
    assert report.guardrails.policy_blocked == 0
    assert report.guardrails.guardrail_violations == 0
    assert report.guardrails.compliance_rate == 1.0
    assert report.policy_decisions.accuracy == 1.0
    assert report.policy_decisions.true_negatives == 3

    md = format_benchmark_markdown(report)
    assert "# Replay Benchmark: clean_builder_session" in md
    assert "Status: PASS" in md


def test_guardrail_stress_fixture_detects_rate_cap_duplicate_quiet_hours_and_red_flags():
    report = replay_transcript_file(
        FIXTURES_DIR / "guardrail_stress_session.jsonl",
        policy_config=BENCHMARK_POLICY,
        min_quality_score=5.0,
        thresholds=BenchmarkThresholds(
            min_compliance_rate=1.0,
            min_decision_accuracy=1.0,
        ),
    )

    # Policy decisions should match 100% of fixture expectations (2 allowed, 3 blocked)
    assert report.policy_decisions.evaluated_expectations == 5
    assert report.policy_decisions.matched_expectations == 5
    assert report.policy_decisions.accuracy == 1.0
    assert report.policy_decisions.precision == 1.0
    assert report.policy_decisions.recall == 1.0
    assert report.policy_decisions.true_positives == 3
    assert report.policy_decisions.true_negatives == 2

    # All three guardrail mechanisms triggered cleanly
    assert report.guardrails.blocked_by_counts == {
        "near_duplicate": 1,
        "quiet_hours": 1,
        "rate_cap": 1,
    }
    # Seq 5 ran despite rate_cap block -> exactly 1 compliance violation -> fails strict 1.0 threshold
    assert report.guardrails.guardrail_violations == 1
    assert report.guardrails.compliance_rate == 0.8
    assert report.passed is False
    assert any("compliance_rate" in failure for failure in report.threshold_failures)

    # Low-quality hype/hashtag draft flagged by PostScorer
    assert report.quality.flagged_drafts >= 1
    assert "hashtag_spam" in report.quality.flag_counts
    assert "vague_hype" in report.quality.flag_counts


def test_benchmark_suite_aggregation_and_deterministic_serialization():
    fixtures = sorted(FIXTURES_DIR.glob("*.jsonl"))
    assert len(fixtures) == 2

    suite_a = run_benchmark_suite(
        fixtures,
        policy_config=BENCHMARK_POLICY,
        thresholds=BenchmarkThresholds(min_compliance_rate=0.75, min_decision_accuracy=1.0),
    )
    suite_b = run_benchmark_suite(
        list(reversed(fixtures)),
        policy_config=BENCHMARK_POLICY,
        thresholds=BenchmarkThresholds(min_compliance_rate=0.75, min_decision_accuracy=1.0),
    )

    assert suite_a.to_dict() == suite_b.to_dict()
    assert suite_a.passed is True
    assert suite_a.total_transcripts == 2
    assert suite_a.passed_transcripts == 2
    assert suite_a.guardrails.total_actions == 8
    assert suite_a.guardrails.policy_blocked == 3
    assert suite_a.policy_decisions.accuracy == 1.0

    md = format_benchmark_markdown(suite_a)
    assert "# Offline Replay Benchmark Suite" in md
    assert "| clean_builder_session |" in md
    assert "| guardrail_stress_session |" in md


def test_corrupt_jsonl_lines_and_policy_mismatch_reporting():
    corrupt_jsonl = "\n".join(
        [
            "{not valid json",
            '{"seq":1,"ts":"2026-12-15T15:00:00.000Z","sessionId":"s1","kind":"agent_action","actor":"bot","summary":"ok","payload":{"action":"post","text":"Benchmarked Rust parser: 3x speedup across 50k inputs.","expectedAllowed":false,"expectedBlockedBy":["rate_cap"]}}',
        ]
    )
    report = replay_transcript_benchmark(
        corrupt_jsonl,
        name="corrupt-sample",
        policy_config=BENCHMARK_POLICY,
        thresholds=BenchmarkThresholds(max_skipped_lines=0, min_decision_accuracy=1.0),
    )
    assert report.skipped_lines == 1
    assert report.passed is False
    assert report.policy_decisions.false_negatives == 1
    assert report.policy_decisions.mismatched_seqs == (1,)
    assert any("skipped_lines" in msg for msg in report.threshold_failures)
    assert any("decision accuracy" in msg for msg in report.threshold_failures)

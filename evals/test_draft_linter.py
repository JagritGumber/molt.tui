"""Offline unit tests for Python draft quality and voice linter."""

from __future__ import annotations

from agents.core.draft_linter import (
    compute_token_jaccard,
    count_draft_characters,
    format_draft_lint_report,
    lint_draft,
    lint_draft_batch,
)


def test_clean_builder_draft_passes_with_perfect_score() -> None:
    draft = (
        "Switched our SQLite session index to WAL mode and cut p99 write latency "
        "from 42ms to 11ms across 5k events."
    )
    report = lint_draft(draft, platform="x")
    assert report.ok is True
    assert report.score == 100
    assert report.error_count == 0
    assert report.warning_count == 0
    assert report.issues == ()
    assert "[PASS]" in format_draft_lint_report(report)


def test_detects_em_dashes_triple_hyphens_and_en_dashes() -> None:
    with_em = "Shipped offline bundle verifier \u2014 zero network calls required."
    report = lint_draft(with_em)
    assert report.ok is False
    assert any(i.code == "em_dash" for i in report.issues)

    with_triple = "Built local cache --- cut rebuilds in half."
    assert any(i.code == "em_dash" for i in lint_draft(with_triple).issues)

    with_en = "Latency dropped 40\u201350ms after tuning."
    en_report = lint_draft(with_en, disallow_en_dash=True, strict=True)
    assert en_report.ok is False
    assert any(i.code == "en_dash" for i in en_report.issues)


def test_detects_unexpanded_template_variables_and_ignores_escaped() -> None:
    broken = (
        "Shipped {{feature_name}} for ${TARGET_ENV} with <METRIC_VALUE> "
        "and [INSERT LINK] %BUILD_ID%."
    )
    report = lint_draft(broken)
    assert report.ok is False
    issue = next(i for i in report.issues if i.code == "unexpanded_template_var")
    assert issue.matches == (
        "${TARGET_ENV}",
        "%BUILD_ID%",
        "<METRIC_VALUE>",
        "[INSERT LINK]",
        "{{feature_name}}",
    )

    escaped = "Literal mustache syntax uses \\{{variable\\}} in docs."
    assert not any(i.code == "unexpanded_template_var" for i in lint_draft(escaped).issues)


def test_character_limit_overflow_and_x_url_weighting() -> None:
    long_draft = "a" * 285
    x_report = lint_draft(long_draft, platform="x")
    assert x_report.ok is False
    assert x_report.overflow_chars == 5
    assert any(i.code == "char_limit_overflow" for i in x_report.issues)

    moltbook_report = lint_draft(long_draft, platform="moltbook")
    assert moltbook_report.ok is True

    with_url = (
        "Check the benchmark notes at "
        "https://example.com/very/long/path/that/exceeds/twenty/three/chars/easily"
    )
    assert count_draft_characters(with_url, x_url_weighting=False) > 80
    assert count_draft_characters(with_url, x_url_weighting=True) == 29 + 23


def test_hype_filler_and_custom_phrases() -> None:
    hype = "Big things coming! This game changer will revolutionize our workflow, stay tuned."
    warn_report = lint_draft(hype)
    assert warn_report.ok is True
    assert warn_report.warning_count == 1
    issue = next(i for i in warn_report.issues if i.code == "hype_filler")
    assert issue.matches == (
        "big things coming",
        "game changer",
        "revolutionize",
        "stay tuned",
    )

    strict_report = lint_draft(hype, strict_hype=True)
    assert strict_report.ok is False

    custom = lint_draft(
        "We built a synergistic workflow.",
        extra_hype_phrases=["synergistic"],
        strict=True,
    )
    assert custom.ok is False


def test_near_duplicate_token_jaccard_and_batch_linting() -> None:
    recent = [
        "Cut Rust cold start latency by 42% after removing blocking disk reads on startup.",
        "Benchmarking Postgres v17 index builds with larger work_mem settings.",
    ]
    near_dup = (
        "Cut Rust cold start latency by 42% after removing blocking disk reads during startup."
    )
    sim, shared = compute_token_jaccard(near_dup, recent[0])
    assert sim > 0.8
    assert "latency" in shared

    dup_report = lint_draft(near_dup, recent_posts=recent, duplicate_threshold=0.65)
    assert dup_report.ok is False
    assert any(i.code == "near_duplicate" for i in dup_report.issues)
    assert dup_report.nearest_duplicate is not None
    assert dup_report.nearest_duplicate.index == 0

    batch = lint_draft_batch(
        [
            "Profiled Bun SQLite write queue and lowered p99 commit time to 12ms.",
            "Profiled Bun SQLite write queue and lowered p99 commit time to 12ms today.",
        ],
        duplicate_threshold=0.7,
    )
    assert batch[0].ok is True
    assert batch[1].ok is False
    assert any(i.code == "near_duplicate" for i in batch[1].issues)

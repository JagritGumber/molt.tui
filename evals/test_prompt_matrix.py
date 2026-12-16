"""Unit tests for agents.core.prompt_matrix (matching src/agents/prompt-matrix.ts)."""

from __future__ import annotations

import pytest

from agents.core.entities import DomainPolicy
from agents.core.prompt_matrix import (
    PlatformVariantSpec,
    VariableMatrixCase,
    VariantConstraintOverrides,
    compute_avg_sentence_words,
    count_emoji,
    extract_shouty_all_caps_words,
    format_prompt_matrix_markdown,
    normalize_matrix_platform,
    validate_matrix_cell,
    validate_prompt_matrix,
)


def test_prompt_matrix_helpers() -> None:
    assert normalize_matrix_platform("twitter") == "x"
    assert normalize_matrix_platform("X") == "x"
    assert normalize_matrix_platform("moltbook") == "moltbook"
    assert normalize_matrix_platform("bsky") == "bluesky"
    with pytest.raises(ValueError):
        normalize_matrix_platform("threads")

    assert count_emoji("Shipped CLI update 🚀✨") == 2
    assert extract_shouty_all_caps_words("Built CLI API JSONL DLQ now ACTUALLY FAST") == [
        "ACTUALLY",
        "FAST",
    ]
    assert compute_avg_sentence_words("Short first sentence. Second one has five words.") == 4.0


def test_valid_multi_platform_matrix_with_x_url_weighting() -> None:
    variants = [
        PlatformVariantSpec(
            variant_id="x-launch",
            platform="x",
            tone="builder",
            template="Shipped {{feature}} for @{{handle}}: {{summary}} {{url}} #{{tag}}",
        ),
        PlatformVariantSpec(
            variant_id="moltbook-launch",
            platform="moltbook",
            tone="analytical",
            template=(
                "Release note for {{feature}}: {{summary}}. Read full notes at {{url}} #{{tag}}"
            ),
        ),
        PlatformVariantSpec(
            variant_id="bluesky-launch",
            platform="bluesky",
            tone="concise",
            template="{{feature}} is live for @{{handle}}. {{summary}} {{url}} #{{tag}}",
        ),
    ]

    long_url = (
        "https://docs.example.com/releases/2026/12/"
        "deterministic-retry-queue-and-dead-letter-replay-architecture-deep-dive"
    )
    cases = [
        VariableMatrixCase(
            case_id="release-v1",
            variables={
                "feature": "retry-queue",
                "handle": "moltui",
                "summary": "Offline JSONL backoff queue with dead-letter quarantine and replay.",
                "url": long_url,
                "tag": "devtools",
            },
            required_terms=("retry-queue",),
            required_hashtags=("devtools",),
        )
    ]

    report = validate_prompt_matrix(
        variants,
        cases,
        global_constraints=VariantConstraintOverrides(
            domain_policy=DomainPolicy(allowlist=("example.com",), allow_subdomains=True),
            require_url=True,
        ),
    )

    assert report.ok is True
    assert report.total_cells == 3
    assert report.passed_cells == 3
    assert report.failed_cells == 0
    assert report.pass_rate == 1.0
    assert list(report.by_platform.keys()) == ["bluesky", "moltbook", "x"]

    x_cell = next(c for c in report.cells if c.platform == "x")
    bsky_cell = next(c for c in report.cells if c.platform == "bluesky")
    assert x_cell.char_count < bsky_cell.char_count
    assert x_cell.entity_counts.to_dict() == {
        "urls": 1,
        "blockedUrls": 0,
        "mentions": 1,
        "hashtags": 1,
    }

    md = format_prompt_matrix_markdown(report)
    assert "# Prompt Matrix Validation Report" in md
    assert "x-launch::release-v1" in md
    assert "PASS" in md


def test_catches_variable_length_entity_and_tone_violations() -> None:
    bad_variant = PlatformVariantSpec(
        variant_id="x-bad",
        platform="x",
        tone="analytical",
        template=(
            "Huge update \u2014 {{feature}} is literally insane! 🚀 "
            "Visit https://evil.test/a https://evil.test/b https://evil.test/c "
            "#a #b #c {{missingVar}}"
        ),
        constraints=VariantConstraintOverrides(
            domain_policy=DomainPolicy(denylist=("evil.test",)),
            require_question=True,
        ),
    )

    cell = validate_matrix_cell(
        bad_variant,
        VariableMatrixCase(
            case_id="bad-case",
            variables={"feature": "queue", "unusedExtra": "nope"},
            required_mentions=("@moltui",),
            required_terms=("deterministic",),
        ),
        reject_unused_variables=True,
    )

    assert cell.ok is False
    codes = {issue.code for issue in cell.issues}
    expected = {
        "missing_variable",
        "unused_variable",
        "em_dash_disallowed",
        "blocked_url_domain",
        "too_many_urls",
        "too_many_hashtags",
        "missing_required_mention",
        "too_many_exclamations",
        "too_many_emoji",
        "forbidden_phrase",
        "missing_required_term",
        "missing_question",
    }
    assert expected.issubset(codes)
    assert cell.score == 0


def test_strict_mode_overflow_and_near_duplicates() -> None:
    recent = ["Shipped offline retry queue with dead letter inspection for local agents."]
    variant = PlatformVariantSpec(
        variant_id="bsky-warn",
        platform="bluesky",
        tone="concise",
        template="{{body}}",
    )

    warn_cell = validate_matrix_cell(
        variant,
        VariableMatrixCase(
            case_id="shouty",
            variables={"body": "This update makes EVERYTHING REALLY FAST today."},
        ),
        strict=False,
    )
    assert warn_cell.ok is True
    assert warn_cell.warning_count > 0

    strict_cell = validate_matrix_cell(
        variant,
        VariableMatrixCase(
            case_id="shouty",
            variables={"body": "This update makes EVERYTHING REALLY FAST today."},
        ),
        strict=True,
    )
    assert strict_cell.ok is False

    dup_cell = validate_matrix_cell(
        variant,
        VariableMatrixCase(
            case_id="dup",
            variables={
                "body": "Shipped offline retry queue with dead letter inspection for local agents."
            },
        ),
        recent_posts=recent,
    )
    assert dup_cell.ok is False
    assert any(issue.code == "near_duplicate" for issue in dup_cell.issues)

    overflow_report = validate_prompt_matrix(
        [variant],
        [VariableMatrixCase(case_id="overflow", variables={"body": ("word " * 80).strip()})],
    )
    assert overflow_report.ok is False
    assert overflow_report.by_category["length"] > 0
    assert "## Findings" in format_prompt_matrix_markdown(overflow_report)

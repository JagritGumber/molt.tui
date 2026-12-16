"""Offline unit tests for agents.core.cost_ledger."""

from __future__ import annotations

import json
import math
from pathlib import Path

import pytest

from agents.core.cost_ledger import (
    DEFAULT_MODEL_PRICING,
    ModelPricing,
    aggregate_cost_ledger,
    append_cost_ledger_entry,
    calculate_token_cost,
    create_cost_ledger_entry,
    evaluate_daily_spend_cap,
    format_cost_ledger_summary,
    load_cost_ledger,
    normalize_model_name,
    parse_cost_ledger_jsonl,
    resolve_model_pricing,
    round_usd,
    serialize_cost_ledger_entry,
)


def test_pricing_normalization_and_resolution():
    assert normalize_model_name("  z.ai/GLM-4.7-FlashX ") == "glm-4.7-flashx"
    assert normalize_model_name("openai/gpt-4o-mini-2024-07-18") == "gpt-4o-mini-2024-07-18"

    exact = resolve_model_pricing("GLM-4.7-FlashX")
    assert exact is not None
    assert exact.matched_model == "glm-4.7-flashx"
    assert exact.is_exact is True
    assert exact.pricing == DEFAULT_MODEL_PRICING["glm-4.7-flashx"]

    versioned = resolve_model_pricing("openai/gpt-4o-mini-2024-07-18")
    assert versioned is not None
    assert versioned.matched_model == "gpt-4o-mini"
    assert versioned.is_exact is False

    custom = resolve_model_pricing(
        "local-qwen",
        {"local-qwen": ModelPricing(0.02, 0.08, 0.005)},
    )
    assert custom is not None
    assert custom.matched_model == "local-qwen"
    assert custom.is_exact is True
    assert resolve_model_pricing("unknown-model-v9") is None


def test_token_cost_calculation_and_strict_mode():
    breakdown = calculate_token_cost(
        model="glm-4.7-flashx",
        input_tokens=1_000_000,
        cached_input_tokens=400_000,
        output_tokens=500_000,
    )
    assert breakdown.pricing_found is True
    assert breakdown.input_cost_usd == 0.1
    assert breakdown.cached_input_cost_usd == 0.01
    assert breakdown.output_cost_usd == 0.2
    assert breakdown.total_cost_usd == 0.31
    assert breakdown.total_tokens == 1_900_000

    unknown = calculate_token_cost(model="unknown-llm", input_tokens=1000, output_tokens=500)
    assert unknown.pricing_found is False
    assert unknown.total_cost_usd == 0.0

    fallback = calculate_token_cost(
        model="unknown-llm",
        input_tokens=100_000,
        output_tokens=100_000,
        fallback_pricing=ModelPricing(1.0, 2.0, 0.5),
    )
    assert fallback.pricing_found is True
    assert fallback.matched_model == "fallback"
    assert fallback.total_cost_usd == 0.3

    with pytest.raises(ValueError, match="Unknown model pricing"):
        calculate_token_cost(
            model="unknown-llm",
            input_tokens=100,
            output_tokens=100,
            strict_model=True,
        )

    assert round_usd(-0.00000001) == 0.0
    assert round_usd(math.nan) == 0.0


def test_jsonl_parsing_cross_runtime_schema_and_corrupt_lines():
    entry = create_cost_ledger_entry(
        ts="2026-12-16T08:30:00Z",
        session_id="sess-alpha",
        model="GLM-4.7-FlashX",
        input_tokens=50_000,
        output_tokens=10_000,
        cached_input_tokens=20_000,
        agent="roboki",
        operation="draft",
    )
    assert entry.day == "2026-12-16"
    assert entry.model == "glm-4.7-flashx"
    assert entry.cost_usd == 0.0095

    snake_line = json.dumps(
        {
            "ts": "2026-12-16T09:00:00Z",
            "session_id": "sess-beta",
            "model": "gpt-4o-mini",
            "input_tokens": 100_000,
            "output_tokens": 50_000,
            "cached_input_tokens": 0,
            "agent": "builder",
        }
    )

    jsonl = "\n".join(
        [
            serialize_cost_ledger_entry(entry),
            "{bad json",
            json.dumps({"ts": "2026-12-16T09:00:00Z", "model": "gpt-4o-mini"}),
            snake_line,
        ]
    )

    parsed = parse_cost_ledger_jsonl(jsonl)
    assert parsed.total_lines == 4
    assert parsed.corrupt_lines == [2, 3]
    assert len(parsed.entries) == 2
    assert parsed.entries[0].session_id == "sess-alpha"
    assert parsed.entries[1].session_id == "sess-beta"
    assert parsed.entries[1].cost_usd == 0.045


def test_disk_append_load_and_aggregation(tmp_path: Path):
    file_path = tmp_path / "ledger" / "cost-ledger.jsonl"
    assert load_cost_ledger(file_path).exists is False

    append_cost_ledger_entry(
        file_path,
        ts="2026-12-15T12:00:00Z",
        session_id="s-1",
        model="glm-4.7-flashx",
        input_tokens=100_000,
        output_tokens=50_000,
        agent="roboki",
    )
    append_cost_ledger_entry(
        file_path,
        ts="2026-12-16T07:00:00Z",
        session_id="s-2",
        model="claude-sonnet-4",
        input_tokens=20_000,
        output_tokens=10_000,
        agent="roboki",
    )
    append_cost_ledger_entry(
        file_path,
        ts="2026-12-16T11:00:00Z",
        session_id="s-2",
        model="glm-4.7-flashx",
        input_tokens=200_000,
        output_tokens=100_000,
        agent="writer",
    )

    loaded = load_cost_ledger(file_path)
    assert loaded.exists is True
    assert loaded.corrupt_lines == []
    assert len(loaded.entries) == 3

    agg = aggregate_cost_ledger(loaded.entries)
    assert agg.total_entries == 3
    assert agg.total_cost_usd == 0.3
    assert agg.total_tokens == 480_000
    assert [(b.key, b.total_cost_usd) for b in agg.by_model] == [
        ("claude-sonnet-4", 0.21),
        ("glm-4.7-flashx", 0.09),
    ]
    assert [(b.key, b.total_cost_usd) for b in agg.by_day] == [
        ("2026-12-15", 0.03),
        ("2026-12-16", 0.27),
    ]
    assert [(b.key, b.total_cost_usd) for b in agg.by_session] == [
        ("s-2", 0.27),
        ("s-1", 0.03),
    ]

    day_roboki = aggregate_cost_ledger(loaded.entries, day="2026-12-16", agent="roboki")
    assert day_roboki.total_entries == 1
    assert day_roboki.total_cost_usd == 0.21


def test_daily_spend_cap_guard():
    entries = [
        create_cost_ledger_entry(
            ts="2026-12-15T23:00:00Z",
            session_id="yesterday",
            model="claude-sonnet-4",
            input_tokens=1_000_000,
            output_tokens=0,
        ),
        create_cost_ledger_entry(
            ts="2026-12-16T08:00:00Z",
            session_id="today-1",
            model="gpt-4o",
            input_tokens=100_000,
            output_tokens=50_000,
            agent="roboki",
        ),
    ]

    ok = evaluate_daily_spend_cap(
        entries,
        daily_cap_usd=2.0,
        day="2026-12-16",
        projected_cost_usd=0.25,
    )
    assert ok.allowed is True
    assert ok.status == "ok"
    assert ok.spent_usd == 0.75
    assert ok.projected_total_usd == 1.0
    assert ok.remaining_usd == 1.25
    assert ok.remaining_after_projected_usd == 1.0
    assert ok.utilization_ratio == 0.5

    warn = evaluate_daily_spend_cap(
        entries,
        daily_cap_usd=1.0,
        day="2026-12-16",
        warn_ratio=0.8,
        projected_cost_usd=0.10,
    )
    assert warn.allowed is True
    assert warn.status == "warning"
    assert warn.utilization_ratio == 0.85

    exceeded = evaluate_daily_spend_cap(
        entries,
        daily_cap_usd=1.0,
        now="2026-12-16T12:00:00Z",
        projected_request={
            "model": "claude-sonnet-4",
            "input_tokens": 100_000,
            "output_tokens": 0,
        },
    )
    assert exceeded.allowed is False
    assert exceeded.status == "exceeded"
    assert exceeded.projected_cost_usd == 0.3
    assert exceeded.projected_total_usd == 1.05
    assert exceeded.remaining_after_projected_usd == 0.0

    zero_ok = evaluate_daily_spend_cap([], daily_cap_usd=0.0, day="2026-12-16")
    assert zero_ok.allowed is True
    assert zero_ok.status == "ok"

    zero_blocked = evaluate_daily_spend_cap(
        [], daily_cap_usd=0.0, day="2026-12-16", projected_cost_usd=0.001
    )
    assert zero_blocked.allowed is False
    assert zero_blocked.status == "exceeded"

    summary = format_cost_ledger_summary(aggregate_cost_ledger(entries), warn)
    assert "Total Cost:" in summary
    assert "Spend Cap (2026-12-16): WARNING" in summary

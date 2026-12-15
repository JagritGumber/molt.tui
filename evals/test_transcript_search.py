"""Offline unit tests for Python session transcript search index and snippet highlighter."""

from __future__ import annotations

from pathlib import Path

import pytest

from agents.core.session_recorder import SessionRecorder
from agents.core.transcript_search import (
    build_transcript_index_from_jsonl,
    build_transcript_search_index,
    extract_highlighted_snippet,
    load_transcript_search_index,
    parse_search_query,
    search_transcripts,
)


def _sample_events() -> list[dict]:
    return [
        {
            "seq": 1,
            "ts": "2026-12-10T09:00:00.000Z",
            "sessionId": "sess-alpha",
            "kind": "session_start",
            "actor": "system",
            "summary": "Bootstrapped offline pipeline for trend scraping",
            "payload": {"role": "system", "tags": ["bootstrap", "pipeline"]},
        },
        {
            "seq": 2,
            "ts": "2026-12-10T09:05:00.000Z",
            "sessionId": "sess-alpha",
            "kind": "llm_call",
            "actor": "roboki",
            "summary": "Drafted build-in-public post about Rust cold start latency",
            "payload": {
                "role": "assistant",
                "tags": ["rust", "build-in-public"],
                "draft": "Cut cold start latency by 42% using Rust and wasm workers #performance",
            },
        },
        {
            "seq": 3,
            "ts": "2026-12-11T14:30:00.000Z",
            "sessionId": "sess-beta",
            "kind": "agent_action",
            "actor": "roboki",
            "summary": "Published thread on TypeScript bundler performance benchmarks",
            "payload": {
                "role": "assistant",
                "tags": ["typescript", "benchmarks"],
                "platform": "x",
                "note": "Measured 3.2x faster rebuilds on warm cache",
            },
        },
        {
            "seq": 4,
            "ts": "2026-12-12T22:15:00.000Z",
            "sessionId": "sess-beta",
            "kind": "error",
            "actor": "watchdog",
            "summary": "Rate limit hit while posting to x API",
            "payload": {
                "role": "monitor",
                "tags": ["rate-limit", "incident"],
                "detail": "Retry after 900s; authorization Bearer sk-secret-token-1234567890",
            },
        },
        {
            "seq": 5,
            "ts": "2026-12-13T11:00:00.000Z",
            "sessionId": "sess-gamma",
            "kind": "note",
            "actor": "operator",
            "summary": "Operator requested shorter cold start benchmark breakdown",
            "payload": {
                "role": "user",
                "tags": ["feedback", "rust"],
                "comment": "Focus on latency numbers and concrete cold start measurements",
            },
        },
    ]


def test_parse_search_query_extracts_phrases_and_terms() -> None:
    terms, phrases, highlight_terms = parse_search_query('  "cold start"   Rust Latency  ')
    assert phrases == ("cold start",)
    assert terms == ("cold", "latency", "rust", "start")
    assert highlight_terms[0] == "cold start"


def test_deterministic_ranking_independent_of_input_order() -> None:
    events = _sample_events()
    idx_a = build_transcript_search_index(events)
    idx_b = build_transcript_search_index(list(reversed(events)))

    res_a = search_transcripts(idx_a, query='"cold start" latency rust')
    res_b = search_transcripts(idx_b, query='"cold start" latency rust')

    assert res_a.total_indexed == 5
    assert res_a.total_matched == 2
    assert [h.document.id for h in res_a.hits] == [h.document.id for h in res_b.hits]
    assert res_a.hits[0].document.id == "sess-alpha#2"
    assert res_a.hits[0].matched_phrases == ("cold start",)
    assert res_a.hits[0].matched_terms == ("cold", "latency", "rust", "start")
    assert res_a.hits[0].score > res_a.hits[1].score


def test_role_date_window_and_tag_filters() -> None:
    index = build_transcript_search_index(_sample_events())

    by_role = search_transcripts(index, role="assistant")
    assert [h.document.id for h in by_role.hits] == ["sess-beta#3", "sess-alpha#2"]

    by_actor = search_transcripts(index, roles=["watchdog"])
    assert [h.document.id for h in by_actor.hits] == ["sess-beta#4"]

    by_window = search_transcripts(index, from_date="2026-12-11", to_date="2026-12-12")
    assert [h.document.id for h in by_window.hits] == ["sess-beta#4", "sess-beta#3"]

    by_tags_all = search_transcripts(index, tags=["rust", "performance"], tag_match_mode="all")
    assert [h.document.id for h in by_tags_all.hits] == ["sess-alpha#2"]

    by_tags_any = search_transcripts(index, tags=["incident", "feedback"], tag_match_mode="any")
    assert [h.document.id for h in by_tags_any.hits] == ["sess-gamma#5", "sess-beta#4"]

    with pytest.raises(ValueError):
        search_transcripts(index, from_date="not-a-date")


def test_default_redaction_strips_secrets_before_indexing() -> None:
    index = build_transcript_search_index(_sample_events())
    secret_res = search_transcripts(index, query="sk-secret-token-1234567890")
    assert secret_res.total_matched == 0

    rate_res = search_transcripts(index, query="rate limit")
    assert rate_res.total_matched == 1
    assert "sk-secret-token-1234567890" not in rate_res.hits[0].document.full_text
    assert "[REDACTED]" in rate_res.hits[0].document.full_text


def test_load_from_disk_and_replay_fixture(tmp_path: Path) -> None:
    tick = [1765699200000.0]

    def clock() -> float:
        tick[0] += 1000.0
        return tick[0]

    rec = SessionRecorder("disk-py-1", clock=clock, base_dir=tmp_path)
    rec.record(
        "agent_action",
        "builder",
        "Benchmarked SQLite WAL throughput",
        {"role": "assistant", "tags": ["sqlite", "benchmark"]},
    )
    saved = rec.save_jsonl()
    saved.write_text(saved.read_text(encoding="utf-8") + "{corrupt-line\n", encoding="utf-8")

    disk_idx = load_transcript_search_index(tmp_path)
    assert disk_idx.session_count == 1
    assert disk_idx.skipped_lines == 1
    res = search_transcripts(disk_idx, query="SQLite throughput", tags=["benchmark"])
    assert res.total_matched == 1
    assert "<<SQLite>>" in res.hits[0].snippet.highlighted
    assert "<<throughput>>" in res.hits[0].snippet.highlighted

    fixture_path = Path("evals/fixtures/replay/clean_builder_session.jsonl")
    fixture_idx = build_transcript_index_from_jsonl(fixture_path.read_text(encoding="utf-8"))
    fixture_res = search_transcripts(fixture_idx, query="Postgres throughput", role="engine")
    assert fixture_res.total_matched >= 1
    assert fixture_res.hits[0].document.id == "clean-builder#3"


def test_snippet_highlighter_context_window_and_overlapping_spans() -> None:
    long_text = (
        "Introductory context that is intentionally verbose and sits far away from the target region. "
        "Later in the run, the Rust worker reduced Cold Start latency from 420ms to 95ms under steady load. "
        "Trailing diagnostics about disk usage and background maintenance jobs follow afterwards."
    )
    snippet = extract_highlighted_snippet(
        long_text,
        ["cold start", "rust", "latency"],
        context_chars=24,
        max_length=100,
        highlight_open="[",
        highlight_close="]",
    )
    assert snippet.truncated_start is True
    assert snippet.truncated_end is True
    assert snippet.highlighted.startswith("...")
    assert snippet.highlighted.endswith("...")
    assert "[Rust]" in snippet.highlighted
    assert "[Cold Start]" in snippet.highlighted
    assert "[latency]" in snippet.highlighted
    assert len(snippet.spans) == 3
    for span in snippet.spans:
        assert snippet.text[span.start : span.end].lower() == span.term

    merged = extract_highlighted_snippet("TypeScript script runner", ["typescript", "script"])
    assert merged.highlighted == "<<TypeScript>> <<script>> runner"
    assert len(merged.spans) == 2

    fallback = extract_highlighted_snippet("Short summary without query terms", [], max_length=24)
    assert fallback.spans == ()
    assert fallback.truncated_end is True
    assert fallback.text.endswith("...")

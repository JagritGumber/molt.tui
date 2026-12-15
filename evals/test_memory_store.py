"""Unit tests for deterministic Python memory-note indexing, tag search, and recency retrieval."""

from datetime import datetime, timezone

from agents.core.config import save_json
from agents.core.memory_store import (
    MemoryNote,
    MemoryStore,
    build_memory_index,
    compute_memory_recency_weight,
    normalize_memory_tags,
    retrieve_memory_notes,
    search_memory_by_tags,
)

NOW_DT = datetime(2026, 12, 16, 0, 0, 0, tzinfo=timezone.utc)
NOW_MS = NOW_DT.timestamp() * 1000.0

SAMPLE_NOTES = [
    MemoryNote(
        id="n-old-rust",
        timestamp="2026-11-16T00:00:00.000Z",
        type="prefer",
        lesson="Prefer concrete Rust latency benchmarks over vague claims",
        strength=4,
        tags=("Rust", "benchmarks", "perf_tips"),
    ),
    MemoryNote(
        id="n-new-rust",
        timestamp="2026-12-15T12:00:00.000Z",
        type="prefer",
        lesson="Share concrete Rust latency benchmarks with p99 numbers",
        strength=4,
        tags=("rust", "Benchmarks"),
    ),
    MemoryNote(
        id="n-avoid-hashtags",
        timestamp="2026-12-15T00:00:00.000Z",
        type="avoid",
        lesson="Never add hashtag blocks to technical posts",
        strength=5,
        tags=("formatting", "twitter"),
    ),
    MemoryNote(
        id="n-style-short",
        timestamp="2026-12-09T00:00:00.000Z",
        type="style",
        lesson="Keep build-in-public updates under 140 chars",
        strength=3,
        tags=("twitter", "shipping"),
    ),
]


def test_normalize_tags_and_inverted_index():
    assert normalize_memory_tags(["  Rust ", "perf_tips", "RUST", "a / b"]) == (
        "a-b",
        "perf-tips",
        "rust",
    )
    index = build_memory_index(SAMPLE_NOTES)
    assert index.all_tags == (
        "benchmarks",
        "formatting",
        "perf-tips",
        "rust",
        "shipping",
        "twitter",
    )
    assert index.by_tag["rust"] == ("n-new-rust", "n-old-rust")
    assert index.by_type["avoid"] == ("n-avoid-hashtags",)
    assert index.by_token["benchmarks"] == ("n-new-rust", "n-old-rust")


def test_tag_search_any_all_and_type_filter():
    index = build_memory_index(SAMPLE_NOTES)
    any_hits = search_memory_by_tags(index, ["twitter", "rust"])
    assert [n.id for n in any_hits] == [
        "n-avoid-hashtags",
        "n-new-rust",
        "n-old-rust",
        "n-style-short",
    ]

    all_hits = search_memory_by_tags(index, ["rust", "perf_tips"], match_mode="all")
    assert [n.id for n in all_hits] == ["n-old-rust"]

    avoid_hits = search_memory_by_tags(index, ["twitter"], types=["avoid"])
    assert [n.id for n in avoid_hits] == ["n-avoid-hashtags"]


def test_recency_decay_and_weighted_retrieval():
    at_half = compute_memory_recency_weight(
        "2026-12-09T00:00:00.000Z", NOW_MS, half_life_hours=168.0, min_weight=0.15
    )
    assert abs(at_half - 0.5) < 1e-5
    assert (
        compute_memory_recency_weight(
            "2020-01-01T00:00:00.000Z", NOW_MS, half_life_hours=168.0, min_weight=0.15
        )
        == 0.15
    )
    assert (
        compute_memory_recency_weight(
            "2027-01-01T00:00:00.000Z", NOW_MS, half_life_hours=168.0, min_weight=0.15
        )
        == 1.0
    )

    retrieved = retrieve_memory_notes(
        SAMPLE_NOTES,
        query="Rust latency benchmarks",
        now_ms=NOW_MS,
    )
    assert [r.note.id for r in retrieved] == ["n-new-rust", "n-old-rust"]
    assert retrieved[0].score > retrieved[1].score
    assert retrieved[0].recency_weight > retrieved[1].recency_weight
    assert retrieved[0].matched_tokens == ("benchmarks", "latency", "rust")


def test_memory_store_persistence_and_operator_notes(tmp_path):
    store = MemoryStore(state_dir=tmp_path, clock=lambda: NOW_DT)
    added = store.add_note(
        "roboki",
        "Never post vague hype about AI launches",
        note_type="avoid",
        strength=5,
        tags=["Twitter", "Hype_Check"],
    )
    store.add_note(
        "roboki",
        "Include concrete latency benchmarks in Rust posts",
        note_type="prefer",
        strength=4,
        tags=["rust", "benchmarks"],
    )

    assert added.tags == ("hype-check", "twitter")
    assert len(store.load_notes("roboki")) == 2
    assert store.build_index("roboki").all_tags == ("benchmarks", "hype-check", "rust", "twitter")

    hits = store.search_by_tags("roboki", ["HYPE_CHECK"])
    assert len(hits) == 1 and hits[0].id == added.id

    prompt = store.build_contextual_prompt("roboki", query="vague hype")
    assert "RELEVANT MEMORY NOTES:" in prompt
    assert "DON'T: Never post vague hype about AI launches" in prompt
    assert "[hype-check, twitter]" in prompt

    assert store.remove_note("roboki", added.id) is True
    assert len(store.load_notes("roboki")) == 1

    # Also verifies indexing operator_notes from x-profile.json
    save_json(
        tmp_path / "x-profile.json",
        {
            "handle": "testbot",
            "operator_notes": [
                {
                    "note": "Focus on Rust async benchmarks this week",
                    "added_at": int(NOW_DT.timestamp()),
                },
            ],
        },
    )
    op_notes = store.load_operator_notes_as_memory()
    assert len(op_notes) == 1
    op_hits = retrieve_memory_notes(op_notes, query="Rust benchmarks", now_ms=NOW_MS)
    assert len(op_hits) == 1
    assert op_hits[0].note.tags == ("operator",)

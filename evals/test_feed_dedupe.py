"""Offline unit tests for agents.core.feed_dedupe."""

from __future__ import annotations

from agents.core.feed_dedupe import (
    canonicalize_feed_url,
    compute_feed_text_similarity,
    compute_shingle_jaccard,
    compute_token_shingles,
    dedupe_feed_items,
    tokenize_feed_text,
)


def test_canonicalize_feed_url_strips_tracking_and_normalizes():
    raw = (
        "HTTPS://WWW.Example.COM:443/blog//2026/release/"
        "?utm_source=hn&b=2&fbclid=abc123&a=1&ref=newsletter&UTM_MEDIUM=social#comments"
    )
    assert canonicalize_feed_url(raw) == "https://example.com/blog/2026/release?a=1&b=2"

    assert (
        canonicalize_feed_url("http://news.ycombinator.com:80/item?id=424242&utm_campaign=top")
        == "http://news.ycombinator.com/item?id=424242"
    )
    assert (
        canonicalize_feed_url("http://example.com/post/", upgrade_http_to_https=True)
        == "https://example.com/post"
    )
    assert (
        canonicalize_feed_url(
            "https://www.example.com/post#top",
            strip_www=False,
            strip_fragment=False,
        )
        == "https://www.example.com/post#top"
    )
    assert (
        canonicalize_feed_url(
            "https://example.com/p?ref=keepme&custom_track=1&id=7",
            keep_params=["ref"],
            extra_strip_params=["custom_track"],
        )
        == "https://example.com/p?id=7&ref=keepme"
    )
    assert (
        canonicalize_feed_url("//cdn.example.com/a/b/../c/?utm_term=x")
        == "https://cdn.example.com/a/c"
    )
    assert canonicalize_feed_url("javascript:alert(1)") == ""
    assert canonicalize_feed_url("not a url") == ""
    assert canonicalize_feed_url("") == ""


def test_token_shingles_and_jaccard_similarity():
    tokens = tokenize_feed_text(
        "The Bun 1.4 Release cuts cold-start latency by 40% https://bun.sh/?utm_source=x"
    )
    assert tokens == ["bun", "1", "4", "release", "cuts", "cold", "start", "latency", "40"]

    shingles = compute_token_shingles("Bun cuts cold start latency", shingle_size=2)
    assert shingles == ["bun cuts", "cold start", "cuts cold", "start latency"]

    short_shingle = compute_token_shingles("Rust compiler", shingle_size=3)
    assert short_shingle == ["rust compiler"]

    sim_same = compute_feed_text_similarity(
        "OpenAI releases GPT-5 benchmark report for coding agents",
        "OpenAI releases GPT-5 benchmark report for coding agents (HN)",
    )
    assert sim_same > 0.8

    sim_diff = compute_feed_text_similarity(
        "OpenAI releases GPT-5 benchmark report for coding agents",
        "PostgreSQL 18 improves vacuum throughput on NVMe clusters",
    )
    assert sim_diff == 0.0
    assert compute_shingle_jaccard([], ["a b"]) == 0.0


def test_dedupe_feed_items_filters_url_exact_and_near_duplicates():
    items = [
        {
            "id": "f1",
            "title": "Bun 1.4 cuts cold-start latency for CLI tools",
            "url": "https://www.bun.sh/blog/bun-1-4/?utm_source=hn&ref=frontpage",
            "score": 120,
        },
        {
            "id": "f2",
            "title": "Completely different headline pointing to same canonical link",
            "url": "https://bun.sh/blog/bun-1-4?fbclid=xyz999",
            "score": 80,
        },
        {
            "id": "f3",
            "title": "Bun 1.4 cuts cold-start latency for CLI tools!",
            "url": "https://aggregator.example.com/story/99",
            "score": 60,
        },
        {
            "id": "f4",
            "title": "Bun 1.4 cuts cold-start latency for CLI tools in Linux",
            "url": "https://other-news.example.com/bun-1-4",
            "score": 210,
        },
        {
            "id": "f5",
            "title": "SQLite WAL checkpoints under concurrent write bursts",
            "url": "https://sqlite.org/wal-notes",
            "score": 95,
        },
    ]

    first = dedupe_feed_items(items)
    assert [i["id"] for i in first.kept] == ["f1", "f5"]
    assert first.stats.input_count == 5
    assert first.stats.kept_count == 2
    assert first.stats.duplicate_count == 3
    assert first.stats.canonical_url_duplicates == 1
    assert first.stats.exact_text_duplicates == 1
    assert first.stats.near_duplicates == 1
    assert [(d.item["id"], d.reason, d.duplicate_of_id) for d in first.duplicates] == [
        ("f2", "canonical_url", "f1"),
        ("f3", "exact_text", "f1"),
        ("f4", "near_duplicate", "f1"),
    ]

    by_score = dedupe_feed_items(items, keep_policy="highest_score")
    assert [i["id"] for i in by_score.kept] == ["f2", "f4", "f5"]

    against_existing = dedupe_feed_items(
        [
            {
                "id": "new-1",
                "title": "SQLite WAL checkpoints under concurrent write bursts",
                "url": "https://sqlite.org/wal-notes?utm_medium=rss",
            },
            {
                "id": "new-2",
                "title": "Zero-allocation JSONL parsers in Rust",
                "url": "https://rust-notes.example.com/jsonl",
            },
        ],
        existing_items=[
            {
                "id": "seen-1",
                "title": "SQLite WAL checkpoints",
                "url": "https://sqlite.org/wal-notes",
            }
        ],
    )
    assert [i["id"] for i in against_existing.kept] == ["new-2"]
    assert len(against_existing.duplicates) == 1
    assert against_existing.duplicates[0].duplicate_of_existing is True
    assert against_existing.duplicates[0].duplicate_of_id == "seen-1"

"""Offline unit tests for agents.core.topic_analytics."""

from __future__ import annotations

import json
from pathlib import Path

from agents.core.topic_analytics import (
    analyze_topic_engagement,
    classify_hook_style,
    classify_topic,
    compute_median,
    compute_p75,
    compute_trimmed_mean,
    format_topic_analytics_markdown,
    load_posts_from_rl_state,
)


def test_deterministic_median_p75_and_trimmed_mean():
    assert compute_median([]) == 0.0
    assert compute_p75([]) == 0.0
    assert compute_trimmed_mean([]) == 0.0

    assert compute_median([10.0, 20.0, 30.0, 40.0]) == 25.0
    assert compute_p75([10.0, 20.0, 30.0, 40.0]) == 32.5

    # 20% trimmed mean on 5 values drops min (1) and max (1000) -> mean(10, 20, 30) = 20.0
    scores = [1.0, 10.0, 20.0, 30.0, 1000.0]
    assert compute_median(scores) == 20.0
    assert compute_p75(scores) == 30.0
    assert compute_trimmed_mean(scores, trim_ratio=0.2) == 20.0


def test_topic_and_hook_classification():
    topic, matched = classify_topic("We built an MCP agent eval loop with Claude and Codex.")
    assert topic == "ai-agents"
    assert "agent" in matched
    assert "mcp" in matched

    topic_explicit, _ = classify_topic("Random text", explicit_topic="Custom Topic!")
    assert topic_explicit == "custom-topic"

    topic_tag, _ = classify_topic("Unrelated words here", tags=["Database-Ops"])
    assert topic_tag == "database-ops"

    topic_fallback, _ = classify_topic("Plain afternoon coffee note")
    assert topic_fallback == "general"

    assert classify_hook_style("Hot take: most CI pipelines are 3x too slow.") == "contrarian"
    assert classify_hook_style("5 lessons from shipping a zero-framework TUI.") == "number_list"
    assert classify_hook_style("How to test your offline scheduler without timers.") == "how_to"
    assert classify_hook_style("Why does Next.js HMR still stall on small repos?") == "question"
    assert classify_hook_style("We shipped deterministic replay benchmarks today.") == "story_build"
    assert (
        classify_hook_style("Rust compile latency dropped 42% after caching.") == "stat_benchmark"
    )
    assert classify_hook_style("Builders: verify your snapshot SHA-256 checksums.") == "callout"
    assert classify_hook_style("SQLite handles way more load than teams assume.") == "statement"
    assert classify_hook_style("Any text", explicit_hook="custom-hook") == "custom_hook"


def test_analyze_topic_engagement_surfaces_top_performing_vs_saturated():
    posts = [
        # Saturated topic: high volume (6/12 = 50%), declining scores over time, below benchmark
        {
            "id": "p1",
            "text": "React frontend CSS layout tweak for our dashboard.",
            "score": 18.0,
            "createdAt": "2026-12-01T10:00:00Z",
        },
        {
            "id": "p2",
            "text": "Next.js HMR frontend reload feels slightly faster now.",
            "score": 16.0,
            "createdAt": "2026-12-02T10:00:00Z",
        },
        {
            "id": "p3",
            "text": "Tailwind CSS browser tweak for sidebar width.",
            "score": 14.0,
            "createdAt": "2026-12-03T10:00:00Z",
        },
        {
            "id": "p4",
            "text": "Another React DOM component refactor in TypeScript.",
            "score": 9.0,
            "createdAt": "2026-12-04T10:00:00Z",
        },
        {
            "id": "p5",
            "text": "Svelte vs React frontend UI thoughts again.",
            "score": 8.0,
            "createdAt": "2026-12-05T10:00:00Z",
        },
        {
            "id": "p6",
            "text": "Vite frontend bundle update for CSS modules.",
            "score": 7.0,
            "createdAt": "2026-12-06T10:00:00Z",
        },
        # Top-performing topic: systems-perf with strong median/p75/trimmed mean
        {
            "id": "p7",
            "text": "Hot take: SQLite latency beats half of distributed caches.",
            "score": 72.0,
            "createdAt": "2026-12-02T12:00:00Z",
        },
        {
            "id": "p8",
            "text": "Hot take: Rust compiler memory profiling saves weeks of tuning.",
            "score": 84.0,
            "createdAt": "2026-12-04T12:00:00Z",
        },
        {
            "id": "p9",
            "text": "We shipped a Zig benchmark that cut latency 60%.",
            "score": 78.0,
            "createdAt": "2026-12-06T12:00:00Z",
        },
        # Steady / moderate topic: devtools-cli
        {
            "id": "p10",
            "text": "How to speed up git shell workflows with bun and ruff.",
            "score": 25.0,
            "createdAt": "2026-12-03T15:00:00Z",
        },
        {
            "id": "p11",
            "text": "How to wire pytest and ruff into a fast terminal cli.",
            "score": 27.0,
            "createdAt": "2026-12-05T15:00:00Z",
        },
        # Emerging single high-performing post: ai-agents
        {
            "id": "p12",
            "text": "Why do MCP agent evals catch regressions unit tests miss?",
            "score": 60.0,
            "createdAt": "2026-12-06T18:00:00Z",
        },
    ]

    report = analyze_topic_engagement(posts)
    assert report.total_posts == 12
    assert "systems-perf" in report.top_performing_topics
    assert "frontend-ui" in report.saturated_topics
    assert "ai-agents" in report.emerging_topics

    topic_map = {t.topic: t for t in report.topics}
    assert topic_map["systems-perf"].status == "top_performing"
    assert topic_map["frontend-ui"].status == "saturated"
    assert topic_map["frontend-ui"].momentum < 0
    assert len(topic_map["frontend-ui"].saturation_reasons) >= 1

    # Contrarian hook led systems-perf and should rank #1
    assert report.hooks[0].hook_style == "contrarian"
    assert any(
        c.topic == "systems-perf" and c.hook_style == "contrarian" for c in report.top_combos
    )

    md = format_topic_analytics_markdown(report)
    assert "# Topic and Hook Engagement Analytics" in md
    assert "systems-perf" in md
    assert "frontend-ui" in md
    assert "\u2014" not in md

    as_dict = report.to_dict()
    assert as_dict["totalPosts"] == 12
    assert "systems-perf" in as_dict["topPerformingTopics"]
    assert "frontend-ui" in as_dict["saturatedTopics"]


def test_load_posts_from_rl_state_and_empty_handling(tmp_path: Path):
    rl_file = tmp_path / "twitter-rl.json"
    rl_file.write_text(
        json.dumps(
            {
                "tracked": [
                    {
                        "tweetId": "t1",
                        "text": "Hot take: Bun CLI tools feel instant.",
                        "pattern": "contrarian",
                        "measured": True,
                        "postedAt": "2026-12-10T10:00:00Z",
                        "metrics": {"likes": 20, "retweets": 5, "replies": 3, "score": 50},
                    },
                    {
                        "tweetId": "t2",
                        "text": "Pending unmeasured tweet.",
                        "measured": False,
                    },
                ]
            }
        ),
        encoding="utf-8",
    )

    loaded = load_posts_from_rl_state(rl_file)
    assert len(loaded) == 1
    report = analyze_topic_engagement(loaded)
    assert report.total_posts == 1
    assert report.topics[0].topic == "devtools-cli"
    assert report.hooks[0].hook_style == "contrarian"

    empty = analyze_topic_engagement([])
    assert empty.total_posts == 0
    assert empty.topics == ()
    assert len(empty.recommendations) == 1

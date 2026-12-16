"""Unit tests for offline audience reciprocity and recurring-engager analyzer."""

from __future__ import annotations

from agents.core.audience_graph import (
    CohortThresholds,
    InteractionEvent,
    analyze_audience_graph,
    compute_reciprocity_score,
    format_audience_graph_markdown,
)


def _sample_events() -> list[InteractionEvent]:
    return [
        # Alice: core advocate with balanced mutual replies across 3 days and 2 threads.
        InteractionEvent("alice", "roboki", "reply", "2026-12-01T10:00:00Z", thread_id="t1"),
        InteractionEvent("roboki", "alice", "reply", "2026-12-01T10:05:00Z", thread_id="t1"),
        InteractionEvent("alice", "roboki", "reply", "2026-12-02T11:00:00Z", thread_id="t1"),
        InteractionEvent("roboki", "alice", "reply", "2026-12-02T11:10:00Z", thread_id="t1"),
        InteractionEvent("alice", "roboki", "like", "2026-12-02T11:12:00Z"),
        InteractionEvent("alice", "roboki", "repost", "2026-12-03T09:00:00Z"),
        InteractionEvent("alice", "roboki", "reply", "2026-12-03T09:05:00Z", thread_id="t2"),
        InteractionEvent("roboki", "alice", "reply", "2026-12-03T09:15:00Z", thread_id="t2"),
        # Bob: recurring unreciprocated inbound replier across 2 days.
        InteractionEvent("@Bob", "@roboki", "reply", "2026-12-01T14:00:00Z", thread_id="t3"),
        InteractionEvent("bob", "roboki", "reply", "2026-12-04T15:00:00Z", thread_id="t4"),
        InteractionEvent("bob", "roboki", "like", "2026-12-04T15:01:00Z"),
        # Carol: occasional outbound-only reply peer (2 interactions on 1 day).
        InteractionEvent("roboki", "carol", "reply", "2026-12-09T12:00:00Z", thread_id="t5"),
        InteractionEvent("roboki", "carol", "mention", "2026-12-09T12:30:00Z"),
        # Dave: one-time liker.
        InteractionEvent("dave", "roboki", "like", "2026-12-10T08:00:00Z"),
        # Noise: self-loop and unrelated pair should be ignored.
        InteractionEvent("roboki", "roboki", "reply", "2026-12-10T08:05:00Z"),
        InteractionEvent("alice", "bob", "reply", "2026-12-10T08:10:00Z"),
    ]


def test_reciprocity_score_math() -> None:
    assert compute_reciprocity_score(0, 5) == 0.0
    assert compute_reciprocity_score(3, 0) == 0.0
    assert compute_reciprocity_score(4, 4) == 1.0
    assert compute_reciprocity_score(1, 3) == 0.5
    assert compute_reciprocity_score(2, 4) == 0.6667


def test_audience_reciprocity_cohorts_and_rankings() -> None:
    report = analyze_audience_graph(
        "@Roboki",
        _sample_events(),
        period_granularity="week",
    )

    assert report.summary.self_handle == "roboki"
    assert report.summary.total_events == 14
    assert report.summary.ignored_events == 2
    assert report.summary.unique_peers == 4
    assert report.summary.mutual_peers == 1
    assert report.summary.mutual_reply_peers == 1
    assert report.summary.one_way_inbound_reply_peers == 1
    assert report.summary.one_way_outbound_reply_peers == 1
    # 1 mutual out of 3 reply-active peers (alice, bob, carol)
    assert report.summary.network_reply_reciprocity_rate == 0.3333
    assert report.summary.repeat_engager_count == 3
    assert report.summary.repeat_engager_rate == 0.75

    by_handle = {p.handle: p for p in report.peers}
    assert by_handle["alice"].cohort == "core_advocate"
    assert by_handle["alice"].reply_reciprocity_score == 1.0
    assert by_handle["alice"].active_days == 3
    assert by_handle["alice"].distinct_threads == 2

    assert by_handle["bob"].cohort == "recurring"
    assert by_handle["bob"].reply_direction == "inbound_only"
    assert by_handle["bob"].reply_reciprocity_score == 0.0

    assert by_handle["carol"].cohort == "occasional"
    assert by_handle["carol"].reply_direction == "outbound_only"

    assert by_handle["dave"].cohort == "one_time"
    assert by_handle["dave"].reply_direction == "none"

    # Top conversation peer must be alice first, followed by bob.
    assert [p.handle for p in report.top_conversation_peers[:2]] == ["alice", "bob"]
    assert [p.handle for p in report.top_unreciprocated_inbound] == ["bob"]
    assert [p.handle for p in report.top_unreciprocated_outbound] == ["carol"]

    # Cohort summaries sum to 4 unique peers.
    cohort_map = {c.tier: c for c in report.cohorts}
    assert cohort_map["core_advocate"].handles == ["alice"]
    assert cohort_map["recurring"].handles == ["bob"]
    assert cohort_map["occasional"].handles == ["carol"]
    assert cohort_map["one_time"].handles == ["dave"]

    # Retention buckets split across two ISO weeks (2026-W49 and 2026-W50).
    assert [b.period for b in report.retention_buckets] == ["2026-W49", "2026-W50"]
    w49 = report.retention_buckets[0]
    assert w49.cohort_size == 2
    assert w49.multi_day_peers == 2
    assert w49.multi_day_retention_rate == 1.0


def test_window_filtering_and_dict_inputs() -> None:
    dict_events = [
        {
            "from": "old_peer",
            "to": "roboki",
            "type": "reply",
            "timestamp": "2026-11-01T10:00:00Z",
        },
        {
            "source": "fresh_peer",
            "target": "roboki",
            "kind": "reply",
            "ts": "2026-12-14T10:00:00Z",
            "threadId": "thr-1",
        },
        {
            "source": "roboki",
            "target": "fresh_peer",
            "kind": "reply",
            "ts": "2026-12-15T10:00:00Z",
            "threadId": "thr-1",
        },
    ]

    report = analyze_audience_graph(
        "roboki",
        dict_events,
        window_days=7,
        now="2026-12-16T00:00:00Z",
        cohort_thresholds=CohortThresholds(
            core_min_interactions=2,
            core_min_active_days=2,
            core_requires_mutual_reply=True,
        ),
    )

    assert report.summary.total_events == 2
    assert report.summary.ignored_events == 1
    assert [p.handle for p in report.peers] == ["fresh_peer"]
    assert report.peers[0].cohort == "core_advocate"
    assert report.peers[0].reply_reciprocity_score == 1.0


def test_markdown_and_dict_serialization_determinism() -> None:
    report_a = analyze_audience_graph("roboki", _sample_events())
    report_b = analyze_audience_graph("roboki", list(reversed(_sample_events())))

    assert report_a.to_dict() == report_b.to_dict()
    md = format_audience_graph_markdown(report_a)
    assert "# Audience Reciprocity Report (@roboki)" in md
    assert "| @alice | core_advocate | 3/3 | 1.0000 | 3 |" in md
    assert "## Unreciprocated Inbound Replies" in md
    assert "- @bob: 2 inbound replies" in md
    assert "\u2014" not in md

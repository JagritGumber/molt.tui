"""Unit tests for agents.core.response_metrics."""

from __future__ import annotations

import json
from pathlib import Path

from agents.core.response_metrics import (
    InteractionLogEvent,
    analyze_response_metrics,
    compute_latency_stats,
    compute_percentile,
    format_response_metrics_markdown,
    load_interaction_events_jsonl,
)


def test_percentile_and_latency_stats() -> None:
    assert compute_percentile([], 50.0) is None
    assert compute_percentile([42.0], 90.0) == 42.0
    # 10 samples: 100..1000 -> median=550, p90=910
    samples = [float(i * 100) for i in range(1, 11)]
    assert compute_percentile(samples, 50.0) == 550.0
    assert compute_percentile(samples, 90.0) == 910.0

    stats = compute_latency_stats([60.0, 600.0, 3600.0, 7200.0, 90000.0])
    assert stats.count == 5
    assert stats.min_seconds == 60.0
    assert stats.median_seconds == 3600.0
    assert stats.p90_seconds == 56880.0
    assert stats.sla_within_1h_rate == 0.6
    assert stats.sla_within_24h_rate == 0.8


def test_reply_latency_pairing_explicit_and_chronological() -> None:
    events = [
        # Alice: explicit in_reply_to pair -> 300s self_to_peer
        InteractionLogEvent(
            peer="@Alice",
            direction="inbound",
            kind="reply",
            ts="2026-11-01T10:00:00Z",
            event_id="e1",
            thread_id="t1",
        ),
        InteractionLogEvent(
            peer="alice",
            direction="outbound",
            kind="reply",
            ts="2026-11-01T10:05:00Z",
            event_id="e2",
            thread_id="t1",
            in_reply_to="e1",
        ),
        # Alice replies back -> 900s peer_to_self
        InteractionLogEvent(
            peer="alice",
            direction="inbound",
            kind="reply",
            ts="2026-11-01T10:20:00Z",
            event_id="e3",
            thread_id="t1",
            in_reply_to="e2",
        ),
        # Bob: chronological pairing without event IDs -> 1800s self_to_peer
        {
            "peer": "@bob",
            "direction": "inbound",
            "kind": "mention",
            "ts": "2026-11-02T08:00:00Z",
            "threadId": "t2",
        },
        {
            "peer": "bob",
            "direction": "outbound",
            "kind": "reply",
            "ts": "2026-11-02T08:30:00Z",
            "threadId": "t2",
        },
        # Carol: exceeds max reply window (10 days) -> ignored for latency
        {
            "peer": "carol",
            "direction": "inbound",
            "kind": "reply",
            "ts": "2026-11-01T00:00:00Z",
        },
        {
            "peer": "carol",
            "direction": "outbound",
            "kind": "reply",
            "ts": "2026-11-12T00:00:00Z",
        },
        # Self-handle events filtered out
        {
            "peer": "roboki",
            "direction": "outbound",
            "kind": "reply",
            "ts": "2026-11-01T09:00:00Z",
        },
    ]

    report = analyze_response_metrics(
        events,
        self_handle="@roboki",
        as_of="2026-11-20T00:00:00Z",
    )

    assert report.unique_peers == 3
    assert report.skipped_events == 1
    assert report.self_reply_latency.count == 2
    # Latencies: [300.0, 1800.0] -> median=1050.0, p90=1650.0
    assert report.self_reply_latency.median_seconds == 1050.0
    assert report.self_reply_latency.p90_seconds == 1650.0
    assert report.peer_reply_latency.count == 1
    assert report.peer_reply_latency.median_seconds == 900.0
    assert report.combined_reply_latency.count == 3


def test_seven_day_and_thirty_day_retention_cohorts_and_jsonl_loading(tmp_path: Path) -> None:
    log_path = tmp_path / "interactions.jsonl"
    raw_lines = [
        # Cohort 2026-W44 (Nov 1, 2026):
        # alice: returns on day 3 and day 20 -> retained_7d=True, retained_30d=True
        json.dumps(
            {"peer": "alice", "direction": "inbound", "kind": "reply", "ts": "2026-11-01T10:00:00Z"}
        ),
        json.dumps(
            {"peer": "alice", "direction": "inbound", "kind": "like", "ts": "2026-11-04T12:00:00Z"}
        ),
        json.dumps(
            {"peer": "alice", "direction": "inbound", "kind": "reply", "ts": "2026-11-21T10:00:00Z"}
        ),
        # bob: returns only on day 15 -> retained_7d=False, retained_30d=True
        json.dumps(
            {"peer": "bob", "direction": "inbound", "kind": "reply", "ts": "2026-11-01T11:00:00Z"}
        ),
        json.dumps(
            {"peer": "bob", "direction": "inbound", "kind": "reply", "ts": "2026-11-16T11:00:00Z"}
        ),
        # carol: only interacts within 2 hours of first seen -> retained_7d=False, retained_30d=False
        json.dumps(
            {"peer": "carol", "direction": "inbound", "kind": "reply", "ts": "2026-11-01T12:00:00Z"}
        ),
        json.dumps(
            {"peer": "carol", "direction": "inbound", "kind": "like", "ts": "2026-11-01T14:00:00Z"}
        ),
        # Cohort 2026-W50 (Dec 10, 2026): immature at as_of=2026-12-15 (only 5 days old)
        json.dumps(
            {"peer": "dave", "direction": "inbound", "kind": "reply", "ts": "2026-12-10T10:00:00Z"}
        ),
        json.dumps(
            {"peer": "dave", "direction": "inbound", "kind": "reply", "ts": "2026-12-12T10:00:00Z"}
        ),
        # Corrupt line tolerated cleanly
        "{bad json line",
    ]
    log_path.write_text("\n".join(raw_lines) + "\n", encoding="utf-8")

    loaded = load_interaction_events_jsonl(log_path)
    assert loaded.exists is True
    assert loaded.corrupt_lines == [10]
    assert len(loaded.events) == 9

    report = analyze_response_metrics(
        loaded.events,
        as_of="2026-12-15T00:00:00Z",
        cohort_granularity="week",
        retention_mode="within_window",
    )

    assert report.unique_peers == 4
    # Only alice, bob, carol are eligible for 7d and 30d; dave is only 5 days old
    assert report.retention_7d.eligible_peers == 3
    assert report.retention_7d.retained_peers == 1
    assert report.retention_7d.retention_rate == 0.3333

    assert report.retention_30d.eligible_peers == 3
    assert report.retention_30d.retained_peers == 2
    assert report.retention_30d.retention_rate == 0.6667

    assert len(report.cohorts) == 2
    w44 = report.cohorts[0]
    assert w44.cohort == "2026-W44"
    assert w44.cohort_size == 3
    assert w44.retained_7d == 1
    assert w44.retained_30d == 2

    w50 = report.cohorts[1]
    assert w50.cohort == "2026-W50"
    assert w50.cohort_size == 1
    assert w50.eligible_7d == 0
    assert w50.retention_7d_rate is None

    # Verify on_or_after retention mode
    surviving = analyze_response_metrics(
        loaded.events,
        as_of="2026-12-15T00:00:00Z",
        retention_mode="on_or_after",
    )
    # alice (day 20) and bob (day 15) are active >= day 7; none active >= day 30
    assert surviving.retention_7d.retained_peers == 2
    assert surviving.retention_30d.retained_peers == 0

    # Serialization and Markdown rendering
    payload = report.to_dict()
    assert payload["retention7d"]["retainedPeers"] == 1
    md = format_response_metrics_markdown(report)
    assert "# Response Latency & Peer Retention Report" in md
    assert "2026-W44" in md


def test_empty_and_missing_jsonl(tmp_path: Path) -> None:
    missing = load_interaction_events_jsonl(tmp_path / "nope.jsonl")
    assert missing.exists is False
    assert missing.events == []

    empty_report = analyze_response_metrics([])
    assert empty_report.total_events == 0
    assert empty_report.self_reply_latency.median_seconds is None
    assert empty_report.retention_7d.retention_rate is None
    assert "n/a" in format_response_metrics_markdown(empty_report)

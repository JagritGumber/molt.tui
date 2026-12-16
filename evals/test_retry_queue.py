"""Unit tests for agents.core.retry_queue (matching src/utils/retry-queue.ts)."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from agents.core.retry_queue import (
    RetryBackoffConfig,
    RetryQueueError,
    RetryQueueStore,
    append_retry_queue_item,
    compute_backoff_delay_ms,
    create_retry_item,
    filter_retry_items,
    is_retry_item_due,
    load_retry_queue_file,
    parse_retry_queue_jsonl,
    prune_retry_items,
    record_retry_failure,
    record_retry_success,
    replay_dead_letter_batch,
    replay_dead_letter_item,
    serialize_retry_item,
    summarize_retry_queue,
)


def test_backoff_exponential_cap_and_deterministic_jitter() -> None:
    cfg = RetryBackoffConfig(base_delay_ms=1_000, factor=2.0, max_delay_ms=5_000, jitter_ratio=0.0)
    assert compute_backoff_delay_ms(1, cfg) == 1_000
    assert compute_backoff_delay_ms(2, cfg) == 2_000
    assert compute_backoff_delay_ms(3, cfg) == 4_000
    assert compute_backoff_delay_ms(4, cfg) == 5_000
    assert compute_backoff_delay_ms(8, cfg) == 5_000

    jitter_cfg = RetryBackoffConfig(
        base_delay_ms=10_000, factor=2.0, max_delay_ms=60_000, jitter_ratio=0.25
    )
    a1 = compute_backoff_delay_ms(1, jitter_cfg, "job-alpha")
    a2 = compute_backoff_delay_ms(1, jitter_cfg, "job-alpha")
    b1 = compute_backoff_delay_ms(1, jitter_cfg, "job-beta")
    assert a1 == a2
    assert 10_000 <= a1 <= 12_500
    assert 10_000 <= b1 <= 12_500
    assert a1 != b1

    with pytest.raises(RetryQueueError):
        compute_backoff_delay_ms(0)
    with pytest.raises(RetryQueueError):
        compute_backoff_delay_ms(1, {"factor": 0.5})
    with pytest.raises(RetryQueueError):
        compute_backoff_delay_ms(1, {"jitterRatio": 1.5})


def test_retry_lifecycle_quarantine_and_replay() -> None:
    t0 = "2026-12-16T08:00:00.000Z"
    item = create_retry_item(
        id="post-101",
        kind="post",
        platform="x",
        agent="roboki",
        payload={"text": "Deterministic queue test", "draftId": "d-1"},
        tags=["Urgent", "x", "urgent"],
        max_attempts=3,
        now=t0,
    )
    assert item.status == "pending"
    assert item.tags == ["urgent", "x"]
    assert is_retry_item_due(item, t0)

    backoff = RetryBackoffConfig(base_delay_ms=5_000, factor=2.0, max_delay_ms=60_000)
    fail1 = record_retry_failure(
        item,
        message="HTTP 503 upstream timeout",
        code="HTTP_503",
        now="2026-12-16T08:00:10.000Z",
        backoff=backoff,
    )
    assert fail1.status == "retry"
    assert fail1.attempts == 1
    assert fail1.next_attempt_at == "2026-12-16T08:00:15.000Z"
    assert fail1.quarantined_at is None
    assert not is_retry_item_due(fail1, "2026-12-16T08:00:14.999Z")
    assert is_retry_item_due(fail1, "2026-12-16T08:00:15.000Z")

    fail2 = record_retry_failure(
        fail1,
        message="HTTP 429 rate limited",
        code="HTTP_429",
        retry_after_ms=12_000,
        now="2026-12-16T08:00:20.000Z",
        backoff=backoff,
    )
    assert fail2.status == "retry"
    assert fail2.attempts == 2
    assert fail2.next_attempt_at == "2026-12-16T08:00:32.000Z"

    fail3 = record_retry_failure(
        fail2,
        message="HTTP 502 bad gateway",
        code="HTTP_502",
        now="2026-12-16T08:00:35.000Z",
        backoff=backoff,
    )
    assert fail3.status == "dead_letter"
    assert fail3.attempts == 3
    assert fail3.next_attempt_at is None
    assert fail3.quarantined_at == "2026-12-16T08:00:35.000Z"
    assert fail3.last_error_code == "HTTP_502"
    assert len(fail3.errors) == 3
    assert not is_retry_item_due(fail3, "2026-12-16T09:00:00.000Z")

    replayed = replay_dead_letter_item(fail3, now="2026-12-16T08:10:00.000Z", max_attempts=4)
    assert replayed.status == "pending"
    assert replayed.attempts == 0
    assert replayed.max_attempts == 4
    assert replayed.replayed_count == 1
    assert replayed.quarantined_at is None
    assert len(replayed.errors) == 3

    done = record_retry_success(replayed, now="2026-12-16T08:10:05.000Z")
    assert done.status == "succeeded"
    assert done.attempts == 1
    assert done.succeeded_at == "2026-12-16T08:10:05.000Z"


def test_non_retryable_quarantine_and_guards() -> None:
    item = create_retry_item(
        id="post-400",
        kind="post",
        max_attempts=5,
        now="2026-12-16T08:00:00.000Z",
    )
    with pytest.raises(RetryQueueError):
        replay_dead_letter_item(item)

    failed = record_retry_failure(
        item,
        message="HTTP 400 invalid payload",
        code="HTTP_400",
        retryable=False,
        now="2026-12-16T08:00:01.000Z",
    )
    assert failed.status == "dead_letter"
    assert failed.attempts == 1
    assert failed.errors[0].retryable is False

    with pytest.raises(RetryQueueError):
        record_retry_failure(failed, message="cannot fail dead letter")

    done = record_retry_success(item, now="2026-12-16T08:01:00.000Z")
    with pytest.raises(RetryQueueError):
        record_retry_failure(done, message="cannot fail succeeded")


def test_jsonl_schema_parity_and_corrupt_tolerance() -> None:
    base = create_retry_item(
        id="item-1",
        kind="post",
        platform="moltbook",
        payload={"b": 2, "a": 1},
        now="2026-12-16T08:00:00.000Z",
    )
    line = serialize_retry_item(base)
    parsed_json = json.loads(line)
    # Canonical camelCase keys matching src/utils/retry-queue.ts
    assert list(parsed_json.keys()) == sorted(parsed_json.keys())
    assert parsed_json["schemaVersion"] == 1
    assert parsed_json["maxAttempts"] == 3
    assert parsed_json["nextAttemptAt"] == "2026-12-16T08:00:00.000Z"
    assert '"payload":{"a":1,"b":2}' in line

    updated = record_retry_failure(
        base,
        message="Timeout",
        code="ETIMEDOUT",
        now="2026-12-16T08:00:30.000Z",
    )
    raw_jsonl = "\n".join(
        [
            line,
            "{not valid json",
            json.dumps({"id": "bad", "kind": "post", "status": "invalid"}),
            serialize_retry_item(updated),
        ]
    )
    parsed = parse_retry_queue_jsonl(raw_jsonl)
    assert parsed.total_lines == 4
    assert parsed.corrupt_lines == [2, 3]
    assert parsed.duplicate_ids_collapsed == 1
    assert len(parsed.items) == 1
    assert parsed.items[0].status == "retry"
    assert parsed.items[0].attempts == 1


def test_retry_queue_store_process_due_replay_and_prune(tmp_path: Path) -> None:
    file_path = tmp_path / "retry-queue.jsonl"
    clock = {"now": "2026-12-16T08:00:00.000Z"}

    store = RetryQueueStore(
        file_path,
        default_max_attempts=2,
        backoff=RetryBackoffConfig(base_delay_ms=10_000, factor=2.0, max_delay_ms=60_000),
        now=lambda: clock["now"],
    )

    store.enqueue(
        id="a-ok",
        kind="post",
        platform="x",
        agent="roboki",
        payload={"text": "hello"},
        tags=["launch"],
    )
    store.enqueue(
        id="b-flaky",
        kind="reply",
        platform="x",
        agent="roboki",
        payload={"text": "retry me"},
        tags=["reply"],
    )
    store.enqueue(
        id="c-fatal",
        kind="webhook",
        platform="bluesky",
        agent="sync",
        payload={"target": "hook-1"},
    )

    class TransientErr(RuntimeError):
        code = "HTTP_503"
        retryable = True

    class FatalErr(RuntimeError):
        code = "HTTP_400"
        retryable = False

    def handler_pass1(item) -> None:
        if item.id == "b-flaky":
            raise TransientErr("Temporary 503")
        if item.id == "c-fatal":
            raise FatalErr("Permanent 400")

    pass1 = store.process_due(handler_pass1)
    assert pass1.processed == 3
    assert pass1.succeeded_ids == ["a-ok"]
    assert pass1.retried_ids == ["b-flaky"]
    assert pass1.quarantined_ids == ["c-fatal"]

    clock["now"] = "2026-12-16T08:00:15.000Z"

    def handler_pass2(_item) -> None:
        raise TransientErr("Still 503")

    pass2 = store.process_due(handler_pass2)
    assert pass2.processed == 1
    assert pass2.quarantined_ids == ["b-flaky"]

    summary = store.summarize(clock["now"])
    assert summary.total == 3
    assert summary.counts == {"pending": 0, "retry": 0, "dead_letter": 2, "succeeded": 1}
    assert summary.by_error_code == {"HTTP_400": 1, "HTTP_503": 1}
    assert summary.oldest_dead_letter_at == "2026-12-16T08:00:00.000Z"

    dry_replay = store.replay_dead_letter(
        platform="x", dry_run=True, now="2026-12-16T08:05:00.000Z"
    )
    assert dry_replay.dry_run is True
    assert dry_replay.replayed_ids == ["b-flaky"]
    assert store.get("b-flaky").status == "dead_letter"  # type: ignore[union-attr]

    real_replay = store.replay_dead_letter(
        platform="x", dry_run=False, now="2026-12-16T08:05:00.000Z"
    )
    assert real_replay.replayed_ids == ["b-flaky"]
    assert store.get("b-flaky").status == "pending"  # type: ignore[union-attr]

    dry_prune = store.prune(
        statuses=["dead_letter"],
        older_than_ms=60_000,
        now="2026-12-16T08:05:00.000Z",
        dry_run=True,
    )
    assert dry_prune.pruned_ids == ["c-fatal"]
    assert store.get("c-fatal") is not None

    real_prune = store.prune(
        statuses=["dead_letter"],
        older_than_ms=60_000,
        now="2026-12-16T08:05:00.000Z",
    )
    assert real_prune.pruned_ids == ["c-fatal"]
    assert store.get("c-fatal") is None

    extra = create_retry_item(id="d-appended", kind="sync", now="2026-12-16T08:06:00.000Z")
    append_retry_queue_item(file_path, extra)
    reloaded = load_retry_queue_file(file_path)
    assert reloaded.exists is True
    assert reloaded.corrupt_lines == []
    assert [entry.id for entry in reloaded.items] == ["a-ok", "b-flaky", "d-appended"]


def test_filter_batch_replay_and_prune_helpers(tmp_path: Path) -> None:
    i1 = record_retry_failure(
        create_retry_item(
            id="dlq-1",
            kind="post",
            platform="x",
            agent="alpha",
            tags=["news", "priority"],
            max_attempts=1,
            now="2026-12-16T01:00:00.000Z",
        ),
        message="Rate limit burst",
        code="HTTP_429",
        now="2026-12-16T01:05:00.000Z",
    )
    i2 = record_retry_failure(
        create_retry_item(
            id="dlq-2",
            kind="reply",
            platform="moltbook",
            agent="beta",
            tags=["community"],
            max_attempts=1,
            now="2026-12-16T02:00:00.000Z",
        ),
        message="Gateway timeout",
        code="HTTP_504",
        now="2026-12-16T02:05:00.000Z",
    )

    assert [x.id for x in filter_retry_items([i1, i2], search="gateway")] == ["dlq-2"]
    assert [
        x.id for x in filter_retry_items([i1, i2], tags=["community", "other"], tag_mode="any")
    ] == ["dlq-2"]

    batch = replay_dead_letter_batch(
        [i1, i2],
        error_code="HTTP_429",
        now="2026-12-16T03:00:00.000Z",
        reset_attempts=False,
    )
    assert batch.replayed_ids == ["dlq-1"]
    assert batch.replayed[0].attempts == 1
    assert batch.replayed[0].max_attempts == 2

    pruned = prune_retry_items([i1, i2], before="2026-12-16T01:30:00.000Z")
    assert pruned.pruned_ids == ["dlq-1"]
    assert [x.id for x in pruned.kept] == ["dlq-2"]

    summary = summarize_retry_queue([i1, i2], "2026-12-16T03:00:00.000Z")
    assert summary.to_dict()["counts"]["dead_letter"] == 2

    missing = load_retry_queue_file(tmp_path / "missing.jsonl")
    assert missing.exists is False
    assert missing.items == []

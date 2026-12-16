"""Offline unit tests for agents.core.approval_queue."""

from __future__ import annotations

from pathlib import Path

import pytest

from agents.core.approval_queue import (
    ApprovalTransitionError,
    can_transition_status,
    create_approval_draft,
    expire_stale_drafts,
    filter_approval_queue,
    load_approval_queue,
    resolve_approval_queue_path,
    save_approval_queue,
    summarize_approval_queue,
    transition_approval_draft,
)


def test_create_draft_and_audit_trail():
    draft = create_approval_draft(
        draft_id="draft-001",
        agent="roboki",
        platform="X",
        content="Shipped deterministic approval queue with audit history.",
        priority="high",
        tags=["Release", "qa", "release"],
        ttl_ms=3_600_000,
        now="2026-12-16T00:00:00.000Z",
    )

    assert draft.status == "pending"
    assert draft.platform == "x"
    assert draft.tags == ("qa", "release")
    assert draft.revision == 1
    assert draft.created_at == "2026-12-16T00:00:00.000Z"
    assert draft.expires_at == "2026-12-16T01:00:00.000Z"
    assert len(draft.history) == 1
    assert draft.history[0].from_status is None
    assert draft.history[0].to_status == "pending"
    assert len(draft.history[0].content_hash) == 16


def test_state_machine_transitions_and_guards():
    assert can_transition_status("pending", "approved") is True
    assert can_transition_status("rejected", "approved") is False
    assert can_transition_status("expired", "revised") is False

    d0 = create_approval_draft(
        draft_id="draft-002",
        agent="roboki",
        content="Initial draft.",
        ttl_ms=24 * 3_600_000,
        now="2026-12-16T00:00:00.000Z",
    )

    d1 = transition_approval_draft(
        d0,
        to_status="revised",
        actor="editor",
        revised_content="Tighter draft with concrete numbers.",
        reason="copy_edit",
        now="2026-12-16T01:00:00.000Z",
    )
    assert d1.status == "revised"
    assert d1.revision == 2
    assert d1.history[1].content_hash != d0.history[0].content_hash

    d2 = transition_approval_draft(
        d1,
        to_status="approved",
        actor="lead",
        reason="lgtm",
        now="2026-12-16T02:00:00.000Z",
    )
    assert d2.status == "approved"
    assert d2.approved_at == "2026-12-16T02:00:00.000Z"

    d3 = transition_approval_draft(
        d2,
        to_status="rejected",
        actor="lead",
        reason="superseded",
        now="2026-12-16T03:00:00.000Z",
    )
    assert d3.status == "rejected"
    assert d3.rejected_at == "2026-12-16T03:00:00.000Z"

    with pytest.raises(ApprovalTransitionError):
        transition_approval_draft(
            d3,
            to_status="approved",
            actor="lead",
            now="2026-12-16T04:00:00.000Z",
        )

    d4 = transition_approval_draft(
        d3,
        to_status="revised",
        actor="editor",
        revised_content="Fresh reworked angle after feedback.",
        now="2026-12-16T04:00:00.000Z",
    )
    assert d4.status == "revised"
    assert d4.revision == 3
    assert d4.rejected_at is None


def test_blocks_non_monotonic_missing_revision_and_expired_approval():
    draft = create_approval_draft(
        draft_id="draft-ttl",
        agent="roboki",
        content="Expires in one hour.",
        ttl_ms=3_600_000,
        now="2026-12-16T10:00:00.000Z",
    )

    with pytest.raises(ApprovalTransitionError) as exc_mono:
        transition_approval_draft(
            draft,
            to_status="approved",
            actor="lead",
            now="2026-12-16T09:59:00.000Z",
        )
    assert exc_mono.value.code == "non_monotonic_timestamp"

    with pytest.raises(ApprovalTransitionError) as exc_rev:
        transition_approval_draft(
            draft,
            to_status="revised",
            actor="editor",
            revised_content="   ",
            now="2026-12-16T10:15:00.000Z",
        )
    assert exc_rev.value.code == "missing_revised_content"

    with pytest.raises(ApprovalTransitionError) as exc_exp:
        transition_approval_draft(
            draft,
            to_status="approved",
            actor="lead",
            now="2026-12-16T11:00:00.000Z",
        )
    assert exc_exp.value.code == "draft_expired"


def test_expire_sweep_filtering_sorting_and_summary():
    a = create_approval_draft(
        draft_id="d-a",
        agent="roboki",
        platform="x",
        content="Rust benchmark thread",
        priority="high",
        tags=["rust", "perf"],
        ttl_ms=1_000,
        now="2026-12-16T00:00:00.000Z",
    )
    b = create_approval_draft(
        draft_id="d-b",
        agent="builder",
        platform="moltbook",
        content="TUI layout update",
        priority="med",
        tags=["tui", "perf"],
        ttl_ms=12 * 3_600_000,
        now="2026-12-16T00:01:00.000Z",
    )
    c = transition_approval_draft(
        create_approval_draft(
            draft_id="d-c",
            agent="roboki",
            platform="x",
            content="Approved launch post",
            priority="low",
            tags=["launch"],
            ttl_ms=48 * 3_600_000,
            now="2026-12-16T00:02:00.000Z",
        ),
        to_status="approved",
        actor="lead",
        now="2026-12-16T00:05:00.000Z",
    )

    swept = expire_stale_drafts([a, b, c], now="2026-12-16T00:10:00.000Z")
    assert swept.expired_ids == ("d-a",)
    assert swept.drafts[0].status == "expired"
    assert swept.drafts[0].expired_at == "2026-12-16T00:10:00.000Z"

    with pytest.raises(ApprovalTransitionError):
        transition_approval_draft(
            swept.drafts[0],
            to_status="pending",
            actor="lead",
            now="2026-12-16T00:11:00.000Z",
        )

    pending_only = filter_approval_queue(swept.drafts, status="pending")
    assert [d.id for d in pending_only] == ["d-b"]

    tag_all = filter_approval_queue(swept.drafts, tags=["tui", "perf"], tag_mode="all")
    assert [d.id for d in tag_all] == ["d-b"]

    expiring_soon = filter_approval_queue(
        swept.drafts,
        expiring_within_ms=24 * 3_600_000,
        now="2026-12-16T00:10:00.000Z",
    )
    assert [d.id for d in expiring_soon] == ["d-b"]

    summary = summarize_approval_queue(swept.drafts, now="2026-12-16T00:10:00.000Z")
    assert summary.total == 3
    assert summary.counts == {
        "pending": 1,
        "approved": 1,
        "revised": 0,
        "rejected": 0,
        "expired": 1,
    }
    assert summary.expiring_soon == 1
    assert summary.oldest_pending_at == "2026-12-16T00:01:00.000Z"


def test_atomic_persistence_and_corrupt_recovery(tmp_path: Path):
    draft = create_approval_draft(
        draft_id="persist-1",
        agent="roboki",
        content="Persisted draft.",
        now="2026-12-16T00:00:00.000Z",
    )
    saved = save_approval_queue([draft], tmp_path)
    assert saved == resolve_approval_queue_path(tmp_path)

    reloaded = load_approval_queue(tmp_path)
    assert len(reloaded) == 1
    assert reloaded[0].id == "persist-1"
    assert len(reloaded[0].history) == 1

    saved.write_text("{corrupt json", encoding="utf-8")
    assert load_approval_queue(tmp_path) == []

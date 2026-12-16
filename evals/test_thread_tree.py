"""Offline unit tests for agents.core.thread_tree."""

from __future__ import annotations

from agents.core.thread_tree import (
    CycleBreak,
    ThreadMessage,
    build_thread_tree,
    estimate_thread_message_tokens,
    flatten_thread_tree,
    format_thread_tree_outline,
    get_ancestry_path,
    get_descendants,
    select_bounded_thread_context,
)


def test_reconstructs_out_of_order_replies_deterministically() -> None:
    messages = [
        {
            "id": "m4",
            "parentId": "m2",
            "author": "dave",
            "text": "Deep leaf reply",
            "ts": "2026-12-16T01:04:00Z",
        },
        {
            "id": "m3",
            "parentId": "m1",
            "author": "carol",
            "text": "Second branch reply",
            "ts": "2026-12-16T01:03:00Z",
        },
        {
            "id": "m1",
            "parentId": None,
            "author": "alice",
            "text": "Root thread opener",
            "ts": "2026-12-16T01:00:00Z",
        },
        {
            "id": "m2",
            "parentId": "m1",
            "author": "bob",
            "text": "First reply",
            "ts": "2026-12-16T01:01:00Z",
        },
    ]

    tree = build_thread_tree(messages)
    assert tree.total_nodes == 4
    assert len(tree.roots) == 1
    assert tree.roots[0].message.id == "m1"
    assert tree.roots[0].subtree_size == 4
    assert tree.max_depth == 2
    assert tree.orphan_ids == []
    assert tree.cycle_breaks == []

    flattened = [f"{entry.message.id}:{entry.depth}" for entry in flatten_thread_tree(tree)]
    assert flattened == ["m1:0", "m2:1", "m4:2", "m3:1"]

    reversed_tree = build_thread_tree(list(reversed(messages)))
    assert [e.message.id for e in flatten_thread_tree(reversed_tree)] == ["m1", "m2", "m4", "m3"]


def test_orphan_promotion_and_duplicate_deduplication() -> None:
    tree = build_thread_tree(
        [
            ThreadMessage(id="root", author="alice", text="Root", ts="2026-12-16T01:00:00Z"),
            ThreadMessage(
                id="root",
                author="alice",
                text="Duplicate ignored",
                ts="2026-12-16T01:00:05Z",
            ),
            ThreadMessage(
                id="orphan1",
                parent_id="missing-parent",
                author="bob",
                text="Detached reply",
                ts="2026-12-16T01:02:00Z",
            ),
        ]
    )

    assert tree.total_nodes == 2
    assert tree.duplicate_ids == ["root"]
    assert tree.orphan_ids == ["orphan1"]
    assert [r.message.id for r in tree.roots] == ["root", "orphan1"]
    assert tree.nodes_by_id["orphan1"].is_orphan is True
    assert tree.nodes_by_id["root"].message.text == "Root"


def test_cycle_guards_self_and_multi_node() -> None:
    self_tree = build_thread_tree(
        [
            ThreadMessage(
                id="self1",
                parent_id="self1",
                author="alice",
                text="Loop",
                ts="2026-12-16T01:00:00Z",
            )
        ]
    )
    assert self_tree.cycle_breaks == [
        CycleBreak(node_id="self1", broken_parent_id="self1", reason="self_cycle")
    ]
    assert [m.id for m in get_ancestry_path(self_tree, "self1")] == ["self1"]

    cyclic = [
        ThreadMessage(
            id="c", parent_id="b", author="carol", text="Third", ts="2026-12-16T01:03:00Z"
        ),
        ThreadMessage(
            id="a", parent_id="c", author="alice", text="First", ts="2026-12-16T01:01:00Z"
        ),
        ThreadMessage(
            id="b", parent_id="a", author="bob", text="Second", ts="2026-12-16T01:02:00Z"
        ),
        ThreadMessage(
            id="tail",
            parent_id="c",
            author="dave",
            text="Branch off cycle",
            ts="2026-12-16T01:04:00Z",
        ),
    ]
    t1 = build_thread_tree(cyclic)
    t2 = build_thread_tree(list(reversed(cyclic)))

    expected_break = [CycleBreak(node_id="a", broken_parent_id="c", reason="ancestor_cycle")]
    assert t1.cycle_breaks == expected_break
    assert t2.cycle_breaks == expected_break
    assert [m.id for m in get_ancestry_path(t1, "tail")] == ["a", "b", "c", "tail"]
    assert [m.id for m in get_ancestry_path(t2, "tail")] == ["a", "b", "c", "tail"]


def test_token_bounded_context_pruning_and_truncation() -> None:
    sample = [
        ThreadMessage(
            id="r1",
            parent_id=None,
            author="alice",
            text="Launching deterministic thread tree builder for local agents.",
            ts="2026-12-16T01:00:00Z",
        ),
        ThreadMessage(
            id="c1",
            parent_id="r1",
            author="bob",
            text="Does it prevent infinite loops on corrupted reply graphs?",
            ts="2026-12-16T01:01:00Z",
            score=5.0,
        ),
        ThreadMessage(
            id="c2",
            parent_id="r1",
            author="carol",
            text="Pinned spec summary: preserve ancestry first, then high-signal siblings.",
            ts="2026-12-16T01:02:00Z",
            pinned=True,
            score=12.0,
        ),
        ThreadMessage(
            id="g1",
            parent_id="c1",
            author="alice",
            text="Yes, both self-cycles and multi-node cycles are broken deterministically.",
            ts="2026-12-16T01:03:00Z",
        ),
        ThreadMessage(
            id="g2",
            parent_id="c1",
            author="dave",
            text="Nice! That makes offline replay completely predictable.",
            ts="2026-12-16T01:04:00Z",
            score=20.0,
        ),
        ThreadMessage(
            id="gg1",
            parent_id="g1",
            author="eve",
            text="Can we bound the selected context strictly to a token budget?",
            ts="2026-12-16T01:05:00Z",
        ),
    ]

    tree = build_thread_tree(sample)
    assert [m.id for m in get_ancestry_path(tree, "gg1")] == ["r1", "c1", "g1", "gg1"]
    assert [m.id for m in get_descendants(tree, "r1", max_relative_depth=1)] == ["c1", "c2"]

    exact_three = (
        estimate_thread_message_tokens(tree.nodes_by_id["gg1"].message)
        + estimate_thread_message_tokens(tree.nodes_by_id["r1"].message)
        + estimate_thread_message_tokens(tree.nodes_by_id["g1"].message)
    )
    sel = select_bounded_thread_context(
        tree,
        target_id="gg1",
        max_tokens=exact_three,
        truncate_oversized=False,
    )
    assert sel.within_budget is True
    assert sel.estimated_tokens == exact_three
    assert sel.included_ids == ["r1", "g1", "gg1"]
    assert "c1" in sel.pruned_ids

    # Truncation test on oversized single message
    long_tree = build_thread_tree(
        [
            ThreadMessage(
                id="long1",
                author="alice",
                text=("word " * 120).strip(),
                ts="2026-12-16T01:00:00Z",
            )
        ]
    )
    truncated_sel = select_bounded_thread_context(
        long_tree,
        target_id="long1",
        max_tokens=25,
        truncate_oversized=True,
    )
    assert truncated_sel.within_budget is True
    assert truncated_sel.estimated_tokens <= 25
    assert truncated_sel.truncated_ids == ["long1"]
    assert "[truncated]" in truncated_sel.messages[0].text

    outline = format_thread_tree_outline(build_thread_tree(sample[:3]), max_text_length=40)
    assert "[r1] @alice:" in outline
    assert "└─ [c2] @carol [pinned]:" in outline
    assert format_thread_tree_outline(build_thread_tree([])) == "(empty thread)"

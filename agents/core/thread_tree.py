"""Deterministic conversation thread-tree builder, cycle guard, ancestry resolver,
and token-bounded context pruner.

Cross-runtime parity with src/agents/thread-tree.ts.
"""

from __future__ import annotations

import math
import re
from collections import deque
from dataclasses import dataclass, field
from typing import Any, Mapping, Optional, Sequence

from agents.core.token_budget import (
    DEFAULT_TRUNCATION_MARKER,
    MESSAGE_OVERHEAD_TOKENS,
    estimate_tokens,
    truncate_text_to_token_budget,
)

_WHITESPACE_RE = re.compile(r"\s+")


@dataclass(frozen=True)
class ThreadMessage:
    id: str
    author: str
    text: str
    parent_id: Optional[str] = None
    ts: Optional[str] = None
    score: Optional[float] = None
    pinned: bool = False
    metadata: Optional[dict[str, Any]] = None


@dataclass
class ThreadNode:
    message: ThreadMessage
    parent_id: Optional[str]
    root_id: str
    depth: int
    subtree_size: int
    is_orphan: bool
    children: list["ThreadNode"] = field(default_factory=list)


@dataclass(frozen=True)
class CycleBreak:
    node_id: str
    broken_parent_id: str
    reason: str


@dataclass
class ThreadTreeResult:
    roots: list[ThreadNode]
    nodes_by_id: dict[str, ThreadNode]
    orphan_ids: list[str]
    cycle_breaks: list[CycleBreak]
    duplicate_ids: list[str]
    max_depth: int
    total_nodes: int


@dataclass(frozen=True)
class FlattenedThreadEntry:
    message: ThreadMessage
    depth: int
    root_id: str
    is_orphan: bool


@dataclass(frozen=True)
class ThreadContextSelection:
    messages: list[ThreadMessage]
    ancestry_ids: list[str]
    included_ids: list[str]
    pruned_ids: list[str]
    truncated_ids: list[str]
    estimated_tokens: int
    max_tokens: int
    within_budget: bool


def _clean_optional_id(value: Any) -> Optional[str]:
    if not isinstance(value, str):
        return None
    trimmed = value.strip()
    return trimmed if trimmed else None


def _chrono_key(msg: ThreadMessage) -> tuple[str, str]:
    ts = msg.ts.strip() if isinstance(msg.ts, str) and msg.ts.strip() else "\uffff"
    return (ts, msg.id)


def _priority_key(msg: ThreadMessage) -> tuple[float, str, str]:
    score = (
        float(msg.score)
        if msg.score is not None
        and not isinstance(msg.score, bool)
        and isinstance(msg.score, (int, float))
        and math.isfinite(msg.score)
        else 0.0
    )
    ts, msg_id = _chrono_key(msg)
    return (-score, ts, msg_id)


def _coerce_message(raw: ThreadMessage | Mapping[str, Any]) -> Optional[ThreadMessage]:
    if isinstance(raw, ThreadMessage):
        msg_id = _clean_optional_id(raw.id)
        if not msg_id:
            return None
        score = (
            float(raw.score)
            if raw.score is not None
            and not isinstance(raw.score, bool)
            and isinstance(raw.score, (int, float))
            and math.isfinite(raw.score)
            else None
        )
        ts = raw.ts.strip() if isinstance(raw.ts, str) and raw.ts.strip() else None
        return ThreadMessage(
            id=msg_id,
            parent_id=_clean_optional_id(raw.parent_id),
            author=raw.author.strip() if isinstance(raw.author, str) else "",
            text=raw.text if isinstance(raw.text, str) else "",
            ts=ts,
            score=score,
            pinned=bool(raw.pinned),
            metadata=dict(raw.metadata) if isinstance(raw.metadata, Mapping) else None,
        )

    if isinstance(raw, Mapping):
        msg_id = _clean_optional_id(raw.get("id"))
        if not msg_id:
            return None
        parent_raw = raw.get("parent_id", raw.get("parentId"))
        raw_score = raw.get("score")
        score = (
            float(raw_score)
            if raw_score is not None
            and not isinstance(raw_score, bool)
            and isinstance(raw_score, (int, float))
            and math.isfinite(raw_score)
            else None
        )
        raw_ts = raw.get("ts")
        ts = raw_ts.strip() if isinstance(raw_ts, str) and raw_ts.strip() else None
        raw_meta = raw.get("metadata")
        return ThreadMessage(
            id=msg_id,
            parent_id=_clean_optional_id(parent_raw),
            author=str(raw.get("author", "")).strip(),
            text=str(raw.get("text", "")),
            ts=ts,
            score=score,
            pinned=bool(raw.get("pinned", False)),
            metadata=dict(raw_meta) if isinstance(raw_meta, Mapping) else None,
        )

    return None


def estimate_thread_message_tokens(
    message: ThreadMessage,
    *,
    per_message_overhead_tokens: int = MESSAGE_OVERHEAD_TOKENS,
) -> int:
    overhead = max(0, int(per_message_overhead_tokens))
    return overhead + estimate_tokens(message.author) + estimate_tokens(message.text)


def build_thread_tree(messages: Sequence[ThreadMessage | Mapping[str, Any]]) -> ThreadTreeResult:
    """Reconstruct a flat list of replies into a deterministic rooted forest with cycle guards."""
    message_map: dict[str, ThreadMessage] = {}
    duplicate_ids: list[str] = []

    for raw in messages:
        msg = _coerce_message(raw)
        if msg is None:
            continue
        if msg.id in message_map:
            duplicate_ids.append(msg.id)
            continue
        message_map[msg.id] = msg

    ordered_messages = sorted(message_map.values(), key=_chrono_key)
    effective_parent: dict[str, Optional[str]] = {}
    orphan_set: set[str] = set()
    cycle_breaks: list[CycleBreak] = []

    for msg in ordered_messages:
        pid = msg.parent_id
        if pid is None:
            effective_parent[msg.id] = None
        elif pid == msg.id:
            effective_parent[msg.id] = None
            cycle_breaks.append(
                CycleBreak(node_id=msg.id, broken_parent_id=pid, reason="self_cycle")
            )
        elif pid not in message_map:
            effective_parent[msg.id] = None
            orphan_set.add(msg.id)
        else:
            effective_parent[msg.id] = pid

    # Detect and break multi-node cycles deterministically.
    safe_nodes: set[str] = set()
    for msg in ordered_messages:
        if msg.id in safe_nodes:
            continue

        path: list[str] = []
        path_index: dict[str, int] = {}
        current: Optional[str] = msg.id

        while current is not None and current not in safe_nodes:
            if current in path_index:
                cycle_slice = path[path_index[current] :]
                break_id = min(cycle_slice, key=lambda cid: _chrono_key(message_map[cid]))
                broken_parent = effective_parent.get(break_id) or current
                effective_parent[break_id] = None
                cycle_breaks.append(
                    CycleBreak(
                        node_id=break_id,
                        broken_parent_id=broken_parent,
                        reason="ancestor_cycle",
                    )
                )
                break

            path_index[current] = len(path)
            path.append(current)
            current = effective_parent.get(current)

        safe_nodes.update(path)

    cycle_breaks.sort(key=lambda cb: (cb.node_id, cb.broken_parent_id))

    children_by_parent: dict[str, list[str]] = {}
    root_ids: list[str] = []
    for msg in ordered_messages:
        pid = effective_parent.get(msg.id)
        if pid is None:
            root_ids.append(msg.id)
        else:
            children_by_parent.setdefault(pid, []).append(msg.id)

    nodes_by_id: dict[str, ThreadNode] = {}
    max_depth = 0

    def _build_node(node_id: str, parent_id: Optional[str], root_id: str, depth: int) -> ThreadNode:
        nonlocal max_depth
        if depth > max_depth:
            max_depth = depth
        child_ids = sorted(
            children_by_parent.get(node_id, []),
            key=lambda cid: _chrono_key(message_map[cid]),
        )
        children = [_build_node(cid, node_id, root_id, depth + 1) for cid in child_ids]
        subtree_size = 1 + sum(child.subtree_size for child in children)
        node = ThreadNode(
            message=message_map[node_id],
            parent_id=parent_id,
            root_id=root_id,
            depth=depth,
            subtree_size=subtree_size,
            is_orphan=node_id in orphan_set,
            children=children,
        )
        nodes_by_id[node_id] = node
        return node

    roots = [_build_node(rid, None, rid, 0) for rid in root_ids]

    return ThreadTreeResult(
        roots=roots,
        nodes_by_id=nodes_by_id,
        orphan_ids=sorted(orphan_set),
        cycle_breaks=cycle_breaks,
        duplicate_ids=duplicate_ids,
        max_depth=max_depth if ordered_messages else 0,
        total_nodes=len(ordered_messages),
    )


def get_ancestry_path(tree: ThreadTreeResult, target_id: str) -> list[ThreadMessage]:
    start = tree.nodes_by_id.get(target_id)
    if start is None:
        return []

    path: list[ThreadMessage] = []
    visited: set[str] = set()
    current: Optional[ThreadNode] = start
    while current is not None and current.message.id not in visited:
        visited.add(current.message.id)
        path.append(current.message)
        current = tree.nodes_by_id.get(current.parent_id) if current.parent_id else None
    path.reverse()
    return path


def get_descendants(
    tree: ThreadTreeResult,
    node_id: str,
    *,
    max_relative_depth: Optional[int] = None,
) -> list[ThreadMessage]:
    root = tree.nodes_by_id.get(node_id)
    if root is None:
        return []

    limit = (
        max(0, int(max_relative_depth))
        if max_relative_depth is not None
        and not isinstance(max_relative_depth, bool)
        and isinstance(max_relative_depth, (int, float))
        and math.isfinite(max_relative_depth)
        else None
    )

    out: list[ThreadMessage] = []

    def _walk(node: ThreadNode, rel_depth: int) -> None:
        if limit is not None and rel_depth >= limit:
            return
        for child in node.children:
            out.append(child.message)
            _walk(child, rel_depth + 1)

    _walk(root, 0)
    return out


def flatten_thread_tree(tree: ThreadTreeResult) -> list[FlattenedThreadEntry]:
    out: list[FlattenedThreadEntry] = []

    def _walk(node: ThreadNode) -> None:
        out.append(
            FlattenedThreadEntry(
                message=node.message,
                depth=node.depth,
                root_id=node.root_id,
                is_orphan=node.is_orphan,
            )
        )
        for child in node.children:
            _walk(child)

    for root in tree.roots:
        _walk(root)
    return out


def _collect_bfs_order(root: ThreadNode) -> list[ThreadNode]:
    out: list[ThreadNode] = []
    queue: deque[ThreadNode] = deque([root])
    while queue:
        node = queue.popleft()
        out.append(node)
        queue.extend(node.children)
    return out


def select_bounded_thread_context(
    tree: ThreadTreeResult,
    *,
    max_tokens: int,
    target_id: Optional[str] = None,
    per_message_overhead_tokens: int = MESSAGE_OVERHEAD_TOKENS,
    include_root: bool = True,
    include_siblings: bool = True,
    include_pinned: bool = True,
    include_other_trees: Optional[bool] = None,
    truncate_oversized: bool = True,
    truncation_marker: str = DEFAULT_TRUNCATION_MARKER,
) -> ThreadContextSelection:
    """Select a token-bounded subset of thread messages deterministically."""
    budget = (
        max(0, int(max_tokens))
        if not isinstance(max_tokens, bool)
        and isinstance(max_tokens, (int, float))
        and math.isfinite(max_tokens)
        else 0
    )
    overhead = max(0, int(per_message_overhead_tokens))

    flattened = flatten_thread_tree(tree)
    reading_order = {entry.message.id: idx for idx, entry in enumerate(flattened)}

    target_node = tree.nodes_by_id.get(target_id) if target_id else None
    allow_other_trees = (
        include_other_trees if include_other_trees is not None else (target_node is None)
    )

    ancestry = get_ancestry_path(tree, target_node.message.id) if target_node is not None else []
    ancestry_ids = [m.id for m in ancestry]
    high_priority_set: set[str] = set(ancestry_ids)

    candidate_order: list[str] = []
    seen_candidates: set[str] = set()

    def _add_candidate(node_id: str) -> None:
        if node_id not in seen_candidates and node_id in tree.nodes_by_id:
            seen_candidates.add(node_id)
            candidate_order.append(node_id)

    if target_node is not None:
        _add_candidate(target_node.message.id)

        if include_root and len(ancestry) > 1:
            _add_candidate(ancestry[0].id)

        for idx in range(len(ancestry) - 2, 0, -1):
            _add_candidate(ancestry[idx].id)
        if not include_root and len(ancestry) > 1:
            _add_candidate(ancestry[0].id)

        target_root_node = tree.nodes_by_id[target_node.root_id]
        component_nodes = _collect_bfs_order(target_root_node)

        if include_pinned:
            pinned_nodes = sorted(
                (n for n in component_nodes if n.message.pinned),
                key=lambda n: (n.depth, *_chrono_key(n.message)),
            )
            for node in pinned_nodes:
                high_priority_set.add(node.message.id)
                _add_candidate(node.message.id)

        if include_siblings:
            nearby: list[ThreadMessage] = [child.message for child in target_node.children]
            if target_node.parent_id:
                parent_node = tree.nodes_by_id.get(target_node.parent_id)
                if parent_node is not None:
                    for sib in parent_node.children:
                        if sib.message.id != target_node.message.id:
                            nearby.append(sib.message)
            nearby.sort(key=_priority_key)
            for msg in nearby:
                _add_candidate(msg.id)

        for node in component_nodes:
            _add_candidate(node.message.id)

        if allow_other_trees:
            for root in tree.roots:
                if root.message.id == target_node.root_id:
                    continue
                for node in _collect_bfs_order(root):
                    _add_candidate(node.message.id)
    else:
        all_nodes: list[ThreadNode] = []
        for root in tree.roots:
            all_nodes.extend(_collect_bfs_order(root))

        if include_pinned:
            pinned_nodes = sorted(
                (n for n in all_nodes if n.message.pinned),
                key=lambda n: (n.depth, *_chrono_key(n.message)),
            )
            for node in pinned_nodes:
                high_priority_set.add(node.message.id)
                _add_candidate(node.message.id)

        sorted_nodes = sorted(all_nodes, key=lambda n: (n.depth, *_priority_key(n.message)))
        for node in sorted_nodes:
            _add_candidate(node.message.id)

    selected_map: dict[str, ThreadMessage] = {}
    truncated_set: set[str] = set()
    used_tokens = 0

    for node_id in candidate_order:
        msg = tree.nodes_by_id[node_id].message
        cost = estimate_thread_message_tokens(msg, per_message_overhead_tokens=overhead)
        remaining = budget - used_tokens

        if cost <= remaining:
            selected_map[node_id] = msg
            used_tokens += cost
            continue

        can_truncate = truncate_oversized and (
            node_id in high_priority_set or len(selected_map) == 0
        )
        if not can_truncate:
            continue

        fixed_cost = overhead + estimate_tokens(msg.author)
        available_for_text = remaining - fixed_cost
        if available_for_text <= 0:
            continue

        truncated = truncate_text_to_token_budget(
            msg.text,
            available_for_text,
            strategy="end",
            marker=truncation_marker,
        )
        if not truncated.text:
            continue

        new_cost = fixed_cost + truncated.estimated_tokens
        if new_cost <= remaining:
            selected_map[node_id] = ThreadMessage(
                id=msg.id,
                parent_id=msg.parent_id,
                author=msg.author,
                text=truncated.text,
                ts=msg.ts,
                score=msg.score,
                pinned=msg.pinned,
                metadata=msg.metadata,
            )
            truncated_set.add(node_id)
            used_tokens += new_cost

    ordered_ids = sorted(selected_map.keys(), key=lambda nid: reading_order.get(nid, 0))
    selected_messages = [selected_map[nid] for nid in ordered_ids]
    pruned_ids = [nid for nid in candidate_order if nid not in selected_map]
    truncated_ids = [nid for nid in ordered_ids if nid in truncated_set]

    return ThreadContextSelection(
        messages=selected_messages,
        ancestry_ids=ancestry_ids,
        included_ids=ordered_ids,
        pruned_ids=pruned_ids,
        truncated_ids=truncated_ids,
        estimated_tokens=used_tokens,
        max_tokens=budget,
        within_budget=used_tokens <= budget,
    )


def format_thread_tree_outline(tree: ThreadTreeResult, *, max_text_length: int = 80) -> str:
    if not tree.roots:
        return "(empty thread)"
    limit = max(10, int(max_text_length))
    lines: list[str] = []

    def _render(node: ThreadNode, prefix: str, is_last: bool, is_root: bool) -> None:
        branch = "" if is_root else ("└─ " if is_last else "├─ ")
        single_line = _WHITESPACE_RE.sub(" ", node.message.text).strip()
        snippet = single_line[: limit - 1] + "…" if len(single_line) > limit else single_line
        orphan_tag = " [orphan]" if node.is_orphan else ""
        pinned_tag = " [pinned]" if node.message.pinned else ""
        lines.append(
            f"{prefix}{branch}[{node.message.id}] @{node.message.author}"
            f"{orphan_tag}{pinned_tag}: {snippet}"
        )
        next_prefix = "" if is_root else f"{prefix}{'   ' if is_last else '│  '}"
        for idx, child in enumerate(node.children):
            _render(child, next_prefix, idx == len(node.children) - 1, False)

    for idx, root in enumerate(tree.roots):
        _render(root, "", idx == len(tree.roots) - 1, True)
    return "\n".join(lines)

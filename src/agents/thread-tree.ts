// Deterministic conversation thread-tree builder, cycle guard, ancestry resolver,
// and token-bounded context pruner.
// Cross-runtime parity with agents/core/thread_tree.py.

import {
  DEFAULT_TRUNCATION_MARKER,
  MESSAGE_OVERHEAD_TOKENS,
  estimateTokens,
  truncateTextToTokenBudget,
} from "../utils/token-budget.ts";

export interface ThreadMessage {
  id: string;
  parentId?: string | null;
  author: string;
  text: string;
  ts?: string;
  score?: number;
  pinned?: boolean;
  metadata?: Record<string, unknown>;
}

export interface ThreadNode {
  message: ThreadMessage;
  parentId: string | null;
  rootId: string;
  depth: number;
  subtreeSize: number;
  isOrphan: boolean;
  children: ThreadNode[];
}

export type CycleBreakReason = "self_cycle" | "ancestor_cycle";

export interface CycleBreak {
  nodeId: string;
  brokenParentId: string;
  reason: CycleBreakReason;
}

export interface ThreadTreeResult {
  roots: ThreadNode[];
  nodesById: Record<string, ThreadNode>;
  orphanIds: string[];
  cycleBreaks: CycleBreak[];
  duplicateIds: string[];
  maxDepth: number;
  totalNodes: number;
}

export interface FlattenedThreadEntry {
  message: ThreadMessage;
  depth: number;
  rootId: string;
  isOrphan: boolean;
}

export interface ThreadContextOptions {
  maxTokens: number;
  targetId?: string;
  perMessageOverheadTokens?: number;
  includeRoot?: boolean;
  includeSiblings?: boolean;
  includePinned?: boolean;
  includeOtherTrees?: boolean;
  truncateOversized?: boolean;
  truncationMarker?: string;
}

export interface ThreadContextSelection {
  messages: ThreadMessage[];
  ancestryIds: string[];
  includedIds: string[];
  prunedIds: string[];
  truncatedIds: string[];
  estimatedTokens: number;
  maxTokens: number;
  withinBudget: boolean;
}

function cleanOptionalId(value?: string | null): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function compareMessagesChrono(a: ThreadMessage, b: ThreadMessage): number {
  const tsA = a.ts && a.ts.trim() ? a.ts.trim() : "\uffff";
  const tsB = b.ts && b.ts.trim() ? b.ts.trim() : "\uffff";
  if (tsA !== tsB) return tsA < tsB ? -1 : 1;
  if (a.id !== b.id) return a.id < b.id ? -1 : 1;
  return 0;
}

function compareByPriority(a: ThreadMessage, b: ThreadMessage): number {
  const scoreA = typeof a.score === "number" && Number.isFinite(a.score) ? a.score : 0;
  const scoreB = typeof b.score === "number" && Number.isFinite(b.score) ? b.score : 0;
  if (scoreB !== scoreA) return scoreB - scoreA;
  return compareMessagesChrono(a, b);
}

export function estimateThreadMessageTokens(
  message: ThreadMessage,
  perMessageOverheadTokens = MESSAGE_OVERHEAD_TOKENS,
): number {
  const overhead = Math.max(0, Math.floor(perMessageOverheadTokens));
  return overhead + estimateTokens(message.author) + estimateTokens(message.text);
}

/**
 * Reconstruct a flat list of replies into a deterministic rooted forest.
 * Guards against self-loops, multi-node parent cycles, duplicate IDs, and missing parents.
 */
export function buildThreadTree(messages: readonly ThreadMessage[]): ThreadTreeResult {
  const messageMap = new Map<string, ThreadMessage>();
  const duplicateIds: string[] = [];

  for (const raw of messages) {
    const id = cleanOptionalId(raw.id);
    if (!id) continue;
    if (messageMap.has(id)) {
      duplicateIds.push(id);
      continue;
    }
    const parentId = cleanOptionalId(raw.parentId);
    const normalized: ThreadMessage = {
      id,
      parentId,
      author: typeof raw.author === "string" ? raw.author.trim() : "",
      text: typeof raw.text === "string" ? raw.text : "",
      ...(raw.ts && raw.ts.trim() ? { ts: raw.ts.trim() } : {}),
      ...(typeof raw.score === "number" && Number.isFinite(raw.score) ? { score: raw.score } : {}),
      ...(raw.pinned === true ? { pinned: true } : {}),
      ...(raw.metadata ? { metadata: raw.metadata } : {}),
    };
    messageMap.set(id, normalized);
  }

  const orderedMessages = Array.from(messageMap.values()).sort(compareMessagesChrono);
  const effectiveParent = new Map<string, string | null>();
  const orphanSet = new Set<string>();
  const cycleBreaks: CycleBreak[] = [];

  for (const msg of orderedMessages) {
    const pid = msg.parentId ?? null;
    if (!pid) {
      effectiveParent.set(msg.id, null);
    } else if (pid === msg.id) {
      effectiveParent.set(msg.id, null);
      cycleBreaks.push({
        nodeId: msg.id,
        brokenParentId: pid,
        reason: "self_cycle",
      });
    } else if (!messageMap.has(pid)) {
      effectiveParent.set(msg.id, null);
      orphanSet.add(msg.id);
    } else {
      effectiveParent.set(msg.id, pid);
    }
  }

  // Detect and break multi-node cycles deterministically.
  const safeNodes = new Set<string>();
  for (const msg of orderedMessages) {
    if (safeNodes.has(msg.id)) continue;

    const path: string[] = [];
    const pathIndex = new Map<string, number>();
    let current: string | null = msg.id;

    while (current !== null && !safeNodes.has(current)) {
      const seenIdx = pathIndex.get(current);
      if (seenIdx !== undefined) {
        const cycleSlice = path.slice(seenIdx);
        // Pick deterministic node in cycle (earliest timestamp, then lexicographically smallest ID).
        let breakId = cycleSlice[0]!;
        for (let i = 1; i < cycleSlice.length; i++) {
          const candidateId = cycleSlice[i]!;
          if (compareMessagesChrono(messageMap.get(candidateId)!, messageMap.get(breakId)!) < 0) {
            breakId = candidateId;
          }
        }
        const brokenParent = effectiveParent.get(breakId) ?? current;
        effectiveParent.set(breakId, null);
        cycleBreaks.push({
          nodeId: breakId,
          brokenParentId: brokenParent,
          reason: "ancestor_cycle",
        });
        break;
      }

      pathIndex.set(current, path.length);
      path.push(current);
      current = effectiveParent.get(current) ?? null;
    }

    for (const id of path) {
      safeNodes.add(id);
    }
  }

  cycleBreaks.sort((a, b) => {
    if (a.nodeId !== b.nodeId) return a.nodeId < b.nodeId ? -1 : 1;
    return a.brokenParentId.localeCompare(b.brokenParentId);
  });

  // Build adjacency lists.
  const childIdsByParent = new Map<string, string[]>();
  const rootIds: string[] = [];

  for (const msg of orderedMessages) {
    const pid = effectiveParent.get(msg.id) ?? null;
    if (pid === null) {
      rootIds.push(msg.id);
    } else {
      const list = childIdsByParent.get(pid);
      if (list) list.push(msg.id);
      else childIdsByParent.set(pid, [msg.id]);
    }
  }

  const nodesById: Record<string, ThreadNode> = {};
  let maxDepth = 0;

  const buildNode = (id: string, parentId: string | null, rootId: string, depth: number): ThreadNode => {
    if (depth > maxDepth) maxDepth = depth;
    const childIds = childIdsByParent.get(id) ?? [];
    childIds.sort((a, b) => compareMessagesChrono(messageMap.get(a)!, messageMap.get(b)!));

    const children = childIds.map((cid) => buildNode(cid, id, rootId, depth + 1));
    let subtreeSize = 1;
    for (const child of children) {
      subtreeSize += child.subtreeSize;
    }

    const node: ThreadNode = {
      message: messageMap.get(id)!,
      parentId,
      rootId,
      depth,
      subtreeSize,
      isOrphan: orphanSet.has(id),
      children,
    };
    nodesById[id] = node;
    return node;
  };

  const roots = rootIds.map((rid) => buildNode(rid, null, rid, 0));

  return {
    roots,
    nodesById,
    orphanIds: Array.from(orphanSet).sort(),
    cycleBreaks,
    duplicateIds,
    maxDepth: orderedMessages.length > 0 ? maxDepth : 0,
    totalNodes: orderedMessages.length,
  };
}

export function getAncestryPath(tree: ThreadTreeResult, targetId: string): ThreadMessage[] {
  const start = tree.nodesById[targetId];
  if (!start) return [];

  const path: ThreadMessage[] = [];
  const visited = new Set<string>();
  let current: ThreadNode | undefined = start;

  while (current && !visited.has(current.message.id)) {
    visited.add(current.message.id);
    path.push(current.message);
    current = current.parentId ? tree.nodesById[current.parentId] : undefined;
  }

  path.reverse();
  return path;
}

export function getDescendants(
  tree: ThreadTreeResult,
  nodeId: string,
  maxRelativeDepth?: number,
): ThreadMessage[] {
  const root = tree.nodesById[nodeId];
  if (!root) return [];

  const limit =
    typeof maxRelativeDepth === "number" && Number.isFinite(maxRelativeDepth)
      ? Math.max(0, Math.floor(maxRelativeDepth))
      : Number.POSITIVE_INFINITY;

  const out: ThreadMessage[] = [];
  const walk = (node: ThreadNode, relDepth: number): void => {
    if (relDepth >= limit) return;
    for (const child of node.children) {
      out.push(child.message);
      walk(child, relDepth + 1);
    }
  };
  walk(root, 0);
  return out;
}

export function flattenThreadTree(tree: ThreadTreeResult): FlattenedThreadEntry[] {
  const out: FlattenedThreadEntry[] = [];
  const walk = (node: ThreadNode): void => {
    out.push({
      message: node.message,
      depth: node.depth,
      rootId: node.rootId,
      isOrphan: node.isOrphan,
    });
    for (const child of node.children) {
      walk(child);
    }
  };
  for (const root of tree.roots) {
    walk(root);
  }
  return out;
}

function collectBfsOrder(root: ThreadNode): ThreadNode[] {
  const out: ThreadNode[] = [];
  const queue: ThreadNode[] = [root];
  while (queue.length > 0) {
    const node = queue.shift()!;
    out.push(node);
    for (const child of node.children) {
      queue.push(child);
    }
  }
  return out;
}

/**
 * Select a token-bounded subset of a conversation thread deterministically.
 * Prioritizes target ancestry (target, root, nearest ancestors), pinned notes,
 * and immediate siblings/children, returning selected messages in natural reading order.
 */
export function selectBoundedThreadContext(
  tree: ThreadTreeResult,
  options: ThreadContextOptions,
): ThreadContextSelection {
  const maxTokens = Number.isFinite(options.maxTokens) ? Math.max(0, Math.floor(options.maxTokens)) : 0;
  const overhead = Math.max(
    0,
    Math.floor(options.perMessageOverheadTokens ?? MESSAGE_OVERHEAD_TOKENS),
  );
  const includeRoot = options.includeRoot ?? true;
  const includeSiblings = options.includeSiblings ?? true;
  const includePinned = options.includePinned ?? true;
  const truncateOversized = options.truncateOversized ?? true;
  const truncationMarker = options.truncationMarker ?? DEFAULT_TRUNCATION_MARKER;

  const flattened = flattenThreadTree(tree);
  const readingOrderIndex = new Map<string, number>();
  flattened.forEach((entry, idx) => readingOrderIndex.set(entry.message.id, idx));

  const targetNode = options.targetId ? tree.nodesById[options.targetId] : undefined;
  const includeOtherTrees = options.includeOtherTrees ?? !targetNode;

  const ancestry = targetNode ? getAncestryPath(tree, targetNode.message.id) : [];
  const ancestryIds = ancestry.map((m) => m.id);
  const highPrioritySet = new Set<string>(ancestryIds);

  const candidateOrder: string[] = [];
  const seenCandidates = new Set<string>();
  const addCandidate = (id: string): void => {
    if (!seenCandidates.has(id) && tree.nodesById[id]) {
      seenCandidates.add(id);
      candidateOrder.push(id);
    }
  };

  if (targetNode) {
    // 1. Target message itself
    addCandidate(targetNode.message.id);

    // 2. Root of target thread
    if (includeRoot && ancestry.length > 1) {
      addCandidate(ancestry[0]!.id);
    }

    // 3. Intermediate ancestors closest to target first
    for (let i = ancestry.length - 2; i >= 1; i--) {
      addCandidate(ancestry[i]!.id);
    }
    if (!includeRoot && ancestry.length > 1) {
      addCandidate(ancestry[0]!.id);
    }

    // 4. Pinned messages within the same root tree
    const targetRootNode = tree.nodesById[targetNode.rootId]!;
    const componentNodes = collectBfsOrder(targetRootNode);

    if (includePinned) {
      const pinned = componentNodes
        .filter((n) => n.message.pinned === true)
        .sort((a, b) => a.depth - b.depth || compareMessagesChrono(a.message, b.message));
      for (const n of pinned) {
        highPrioritySet.add(n.message.id);
        addCandidate(n.message.id);
      }
    }

    // 5. Direct children and siblings of target
    if (includeSiblings) {
      const nearby: ThreadMessage[] = [];
      for (const child of targetNode.children) {
        nearby.push(child.message);
      }
      if (targetNode.parentId) {
        const parentNode = tree.nodesById[targetNode.parentId];
        if (parentNode) {
          for (const sib of parentNode.children) {
            if (sib.message.id !== targetNode.message.id) {
              nearby.push(sib.message);
            }
          }
        }
      }
      nearby.sort(compareByPriority);
      for (const msg of nearby) {
        addCandidate(msg.id);
      }
    }

    // 6. Remaining nodes in target tree
    for (const n of componentNodes) {
      addCandidate(n.message.id);
    }

    // 7. Optionally other trees in forest
    if (includeOtherTrees) {
      for (const root of tree.roots) {
        if (root.message.id === targetNode.rootId) continue;
        for (const n of collectBfsOrder(root)) {
          addCandidate(n.message.id);
        }
      }
    }
  } else {
    const allNodes: ThreadNode[] = [];
    for (const root of tree.roots) {
      allNodes.push(...collectBfsOrder(root));
    }

    if (includePinned) {
      const pinned = allNodes
        .filter((n) => n.message.pinned === true)
        .sort((a, b) => a.depth - b.depth || compareMessagesChrono(a.message, b.message));
      for (const n of pinned) {
        highPrioritySet.add(n.message.id);
        addCandidate(n.message.id);
      }
    }

    const sortedNodes = [...allNodes].sort(
      (a, b) => a.depth - b.depth || compareByPriority(a.message, b.message),
    );
    for (const n of sortedNodes) {
      addCandidate(n.message.id);
    }
  }

  const selectedMap = new Map<string, ThreadMessage>();
  const truncatedSet = new Set<string>();
  let usedTokens = 0;

  for (const id of candidateOrder) {
    const node = tree.nodesById[id]!;
    const msg = node.message;
    const cost = estimateThreadMessageTokens(msg, overhead);
    const remaining = maxTokens - usedTokens;

    if (cost <= remaining) {
      selectedMap.set(id, msg);
      usedTokens += cost;
      continue;
    }

    const canTruncate =
      truncateOversized && (highPrioritySet.has(id) || selectedMap.size === 0);
    if (!canTruncate) continue;

    const fixedCost = overhead + estimateTokens(msg.author);
    const availableForText = remaining - fixedCost;
    if (availableForText <= 0) continue;

    const truncated = truncateTextToTokenBudget(msg.text, availableForText, {
      strategy: "end",
      marker: truncationMarker,
    });
    if (truncated.text.length === 0) continue;

    const truncatedMsg: ThreadMessage = { ...msg, text: truncated.text };
    const newCost = fixedCost + truncated.estimatedTokens;
    if (newCost <= remaining) {
      selectedMap.set(id, truncatedMsg);
      truncatedSet.add(id);
      usedTokens += newCost;
    }
  }

  const orderedSelectedIds = Array.from(selectedMap.keys()).sort(
    (a, b) => (readingOrderIndex.get(a) ?? 0) - (readingOrderIndex.get(b) ?? 0),
  );
  const selectedMessages = orderedSelectedIds.map((id) => selectedMap.get(id)!);
  const prunedIds = candidateOrder.filter((id) => !selectedMap.has(id));
  const truncatedIds = orderedSelectedIds.filter((id) => truncatedSet.has(id));

  return {
    messages: selectedMessages,
    ancestryIds,
    includedIds: orderedSelectedIds,
    prunedIds,
    truncatedIds,
    estimatedTokens: usedTokens,
    maxTokens,
    withinBudget: usedTokens <= maxTokens,
  };
}

export function formatThreadTreeOutline(tree: ThreadTreeResult, maxTextLength = 80): string {
  if (tree.roots.length === 0) return "(empty thread)";
  const limit = Math.max(10, Math.floor(maxTextLength));
  const lines: string[] = [];

  const renderNode = (node: ThreadNode, prefix: string, isLast: boolean, isRoot: boolean): void => {
    const branch = isRoot ? "" : isLast ? "└─ " : "├─ ";
    const singleLine = node.message.text.replace(/\s+/g, " ").trim();
    const snippet =
      singleLine.length > limit ? `${singleLine.slice(0, limit - 1)}…` : singleLine;
    const orphanTag = node.isOrphan ? " [orphan]" : "";
    const pinnedTag = node.message.pinned ? " [pinned]" : "";
    lines.push(
      `${prefix}${branch}[${node.message.id}] @${node.message.author}${orphanTag}${pinnedTag}: ${snippet}`,
    );

    const nextPrefix = isRoot ? "" : `${prefix}${isLast ? "   " : "│  "}`;
    for (let i = 0; i < node.children.length; i++) {
      renderNode(node.children[i]!, nextPrefix, i === node.children.length - 1, false);
    }
  };

  for (let i = 0; i < tree.roots.length; i++) {
    renderNode(tree.roots[i]!, "", i === tree.roots.length - 1, true);
  }
  return lines.join("\n");
}

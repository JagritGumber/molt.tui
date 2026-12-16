import { describe, expect, test } from "bun:test";
import {
  buildThreadTree,
  estimateThreadMessageTokens,
  flattenThreadTree,
  formatThreadTreeOutline,
  getAncestryPath,
  getDescendants,
  selectBoundedThreadContext,
  type ThreadMessage,
} from "../src/agents/thread-tree.ts";

describe("thread-tree reconstruction and deterministic ordering", () => {
  test("reconstructs out-of-order flat replies into rooted tree deterministically", () => {
    const messages: ThreadMessage[] = [
      { id: "m4", parentId: "m2", author: "dave", text: "Deep leaf reply", ts: "2026-12-16T01:04:00Z" },
      { id: "m3", parentId: "m1", author: "carol", text: "Second branch reply", ts: "2026-12-16T01:03:00Z" },
      { id: "m1", parentId: null, author: "alice", text: "Root thread opener", ts: "2026-12-16T01:00:00Z" },
      { id: "m2", parentId: "m1", author: "bob", text: "First reply", ts: "2026-12-16T01:01:00Z" },
    ];

    const tree = buildThreadTree(messages);
    expect(tree.totalNodes).toBe(4);
    expect(tree.roots).toHaveLength(1);
    expect(tree.roots[0]!.message.id).toBe("m1");
    expect(tree.roots[0]!.subtreeSize).toBe(4);
    expect(tree.maxDepth).toBe(2);
    expect(tree.orphanIds).toEqual([]);
    expect(tree.cycleBreaks).toEqual([]);

    const flattenedIds = flattenThreadTree(tree).map((e) => `${e.message.id}:${e.depth}`);
    expect(flattenedIds).toEqual(["m1:0", "m2:1", "m4:2", "m3:1"]);

    // Permutation invariance
    const reversedTree = buildThreadTree([...messages].reverse());
    expect(flattenThreadTree(reversedTree).map((e) => e.message.id)).toEqual([
      "m1",
      "m2",
      "m4",
      "m3",
    ]);
  });

  test("promotes missing-parent orphans and deduplicates duplicate IDs", () => {
    const tree = buildThreadTree([
      { id: "root", author: "alice", text: "Root", ts: "2026-12-16T01:00:00Z" },
      { id: "root", author: "alice", text: "Duplicate ignored", ts: "2026-12-16T01:00:05Z" },
      { id: "orphan1", parentId: "missing-parent", author: "bob", text: "Detached reply", ts: "2026-12-16T01:02:00Z" },
    ]);

    expect(tree.totalNodes).toBe(2);
    expect(tree.duplicateIds).toEqual(["root"]);
    expect(tree.orphanIds).toEqual(["orphan1"]);
    expect(tree.roots.map((r) => r.message.id)).toEqual(["root", "orphan1"]);
    expect(tree.nodesById.orphan1!.isOrphan).toBe(true);
    expect(tree.nodesById.root!.message.text).toBe("Root");
  });
});

describe("thread-tree cycle guards", () => {
  test("breaks self-cycles cleanly", () => {
    const tree = buildThreadTree([
      { id: "self1", parentId: "self1", author: "alice", text: "Looping on myself", ts: "2026-12-16T01:00:00Z" },
    ]);

    expect(tree.totalNodes).toBe(1);
    expect(tree.roots).toHaveLength(1);
    expect(tree.cycleBreaks).toEqual([
      { nodeId: "self1", brokenParentId: "self1", reason: "self_cycle" },
    ]);
    expect(getAncestryPath(tree, "self1").map((m) => m.id)).toEqual(["self1"]);
  });

  test("breaks multi-node cycles deterministically regardless of input order", () => {
    const cyclic: ThreadMessage[] = [
      { id: "c", parentId: "b", author: "carol", text: "Third", ts: "2026-12-16T01:03:00Z" },
      { id: "a", parentId: "c", author: "alice", text: "First", ts: "2026-12-16T01:01:00Z" },
      { id: "b", parentId: "a", author: "bob", text: "Second", ts: "2026-12-16T01:02:00Z" },
      { id: "tail", parentId: "c", author: "dave", text: "Branch off cycle", ts: "2026-12-16T01:04:00Z" },
    ];

    const tree1 = buildThreadTree(cyclic);
    const tree2 = buildThreadTree([...cyclic].reverse());

    expect(tree1.totalNodes).toBe(4);
    expect(tree1.cycleBreaks).toHaveLength(1);
    expect(tree1.cycleBreaks[0]).toEqual({
      nodeId: "a",
      brokenParentId: "c",
      reason: "ancestor_cycle",
    });
    expect(tree1.cycleBreaks).toEqual(tree2.cycleBreaks);
    expect(getAncestryPath(tree1, "tail").map((m) => m.id)).toEqual(["a", "b", "c", "tail"]);
    expect(getAncestryPath(tree2, "tail").map((m) => m.id)).toEqual(["a", "b", "c", "tail"]);
  });
});

describe("thread-tree ancestry, descendants, and token-bounded context selection", () => {
  const sampleMessages: ThreadMessage[] = [
    {
      id: "r1",
      parentId: null,
      author: "alice",
      text: "Launching deterministic thread tree builder for local agents.",
      ts: "2026-12-16T01:00:00Z",
    },
    {
      id: "c1",
      parentId: "r1",
      author: "bob",
      text: "Does it prevent infinite loops on corrupted reply graphs?",
      ts: "2026-12-16T01:01:00Z",
      score: 5,
    },
    {
      id: "c2",
      parentId: "r1",
      author: "carol",
      text: "Pinned spec summary: preserve ancestry first, then high-signal siblings.",
      ts: "2026-12-16T01:02:00Z",
      pinned: true,
      score: 12,
    },
    {
      id: "g1",
      parentId: "c1",
      author: "alice",
      text: "Yes, both self-cycles and multi-node cycles are broken deterministically.",
      ts: "2026-12-16T01:03:00Z",
    },
    {
      id: "g2",
      parentId: "c1",
      author: "dave",
      text: "Nice! That makes offline replay completely predictable.",
      ts: "2026-12-16T01:04:00Z",
      score: 20,
    },
    {
      id: "gg1",
      parentId: "g1",
      author: "eve",
      text: "Can we bound the selected context strictly to a token budget?",
      ts: "2026-12-16T01:05:00Z",
    },
  ];

  test("resolves ancestry paths and depth-limited descendants", () => {
    const tree = buildThreadTree(sampleMessages);
    expect(getAncestryPath(tree, "gg1").map((m) => m.id)).toEqual(["r1", "c1", "g1", "gg1"]);
    expect(getAncestryPath(tree, "nonexistent")).toEqual([]);
    expect(getDescendants(tree, "r1", 1).map((m) => m.id)).toEqual(["c1", "c2"]);
    expect(getDescendants(tree, "c1").map((m) => m.id)).toEqual(["g1", "gg1", "g2"]);
  });

  test("selectBoundedThreadContext prioritizes target, root, and nearest ancestors under tight budget", () => {
    const tree = buildThreadTree(sampleMessages);

    // Budget enough for target (gg1) + root (r1) + nearest ancestor (g1), but not all 6 messages
    const exactThree =
      estimateThreadMessageTokens(tree.nodesById.gg1!.message) +
      estimateThreadMessageTokens(tree.nodesById.r1!.message) +
      estimateThreadMessageTokens(tree.nodesById.g1!.message);

    const selection = selectBoundedThreadContext(tree, {
      targetId: "gg1",
      maxTokens: exactThree,
      truncateOversized: false,
    });

    expect(selection.withinBudget).toBe(true);
    expect(selection.estimatedTokens).toBe(exactThree);
    expect(selection.ancestryIds).toEqual(["r1", "c1", "g1", "gg1"]);
    // Returned in natural reading order: root -> nearest ancestor -> target
    expect(selection.includedIds).toEqual(["r1", "g1", "gg1"]);
    expect(selection.prunedIds).toContain("c1");
    expect(selection.prunedIds).toContain("g2");
  });

  test("selectBoundedThreadContext includes pinned and high-score siblings when budget allows", () => {
    const tree = buildThreadTree(sampleMessages);
    const fullAncestryCost = getAncestryPath(tree, "gg1").reduce(
      (sum, msg) => sum + estimateThreadMessageTokens(msg),
      0,
    );
    const pinnedCost = estimateThreadMessageTokens(tree.nodesById.c2!.message);

    const selection = selectBoundedThreadContext(tree, {
      targetId: "gg1",
      maxTokens: fullAncestryCost + pinnedCost + 2,
      truncateOversized: false,
    });

    expect(selection.withinBudget).toBe(true);
    expect(selection.includedIds).toEqual(["r1", "c1", "g1", "gg1", "c2"]);
    expect(selection.prunedIds).toEqual(["g2"]);
  });

  test("truncates oversized target message safely to stay strictly within budget", () => {
    const tree = buildThreadTree([
      {
        id: "long1",
        author: "alice",
        text: "word ".repeat(120).trim(),
        ts: "2026-12-16T01:00:00Z",
      },
    ]);

    const selection = selectBoundedThreadContext(tree, {
      targetId: "long1",
      maxTokens: 25,
      truncateOversized: true,
    });

    expect(selection.withinBudget).toBe(true);
    expect(selection.estimatedTokens).toBeLessThanOrEqual(25);
    expect(selection.includedIds).toEqual(["long1"]);
    expect(selection.truncatedIds).toEqual(["long1"]);
    expect(selection.messages[0]!.text).toContain("[truncated]");
  });

  test("formats deterministic tree outline", () => {
    const tree = buildThreadTree(sampleMessages.slice(0, 3));
    const outline = formatThreadTreeOutline(tree, 40);
    expect(outline).toContain("[r1] @alice:");
    expect(outline).toContain("├─ [c1] @bob:");
    expect(outline).toContain("└─ [c2] @carol [pinned]:");
    expect(formatThreadTreeOutline(buildThreadTree([]))).toBe("(empty thread)");
  });
});

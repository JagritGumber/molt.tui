import { describe, expect, test } from "bun:test";
import { stripAnsi, visibleLength } from "../src/tui/ansi.ts";
import {
  appendLogEntries,
  appendLogEntry,
  clearLogTail,
  collapseAllTreeNodes,
  createLogTailState,
  createTreeViewState,
  expandAllTreeNodes,
  flattenVisibleTree,
  handleLogTailKey,
  handleTreeKey,
  renderLogTail,
  renderTreeView,
  setFollowTail,
  setLogEnabledLevels,
  setLogMinLevel,
  setLogSearchQuery,
  setLogSourceFilter,
  type TreeNode,
} from "../src/tui/tree-view.ts";

const SAMPLE_TREE: TreeNode[] = [
  {
    id: "workspace",
    label: "workspace",
    expanded: true,
    children: [
      {
        id: "agents",
        label: "agents",
        badge: "2",
        children: [
          { id: "roboki", label: "roboki", meta: "active" },
          { id: "scout", label: "scout", meta: "idle" },
        ],
      },
      { id: "playbook", label: "playbook.json" },
    ],
  },
  {
    id: "logs",
    label: "logs",
    children: [{ id: "audit", label: "audit-chain.jsonl" }],
  },
];

describe("TUI collapsible tree-view model", () => {
  test("flattens visible rows and navigates via keyboard (down, right, left, enter, end, home)", () => {
    let state = createTreeViewState(SAMPLE_TREE);
    // Initial expanded: workspace -> visible: workspace, agents (collapsed), playbook, logs (collapsed)
    expect(flattenVisibleTree(SAMPLE_TREE, state.expandedIds).map((r) => r.id)).toEqual([
      "workspace",
      "agents",
      "playbook",
      "logs",
    ]);
    expect(state.selectedId).toBe("workspace");

    // Move down to "agents"
    state = handleTreeKey(state, SAMPLE_TREE, "j", 4);
    expect(state.selectedId).toBe("agents");

    // Right expands "agents" without leaving it
    state = handleTreeKey(state, SAMPLE_TREE, "right", 4);
    expect(state.selectedId).toBe("agents");
    expect(state.expandedIds).toEqual(["agents", "workspace"]);

    // Right again steps into first child "roboki"
    state = handleTreeKey(state, SAMPLE_TREE, "l", 4);
    expect(state.selectedId).toBe("roboki");

    // Left on leaf jumps to parent "agents"
    state = handleTreeKey(state, SAMPLE_TREE, "h", 4);
    expect(state.selectedId).toBe("agents");

    // Left on expanded parent collapses it
    state = handleTreeKey(state, SAMPLE_TREE, "left", 4);
    expect(state.expandedIds).toEqual(["workspace"]);
    expect(state.selectedId).toBe("agents");

    // End jumps to "logs", Enter expands it, Home jumps to "workspace"
    state = handleTreeKey(state, SAMPLE_TREE, "G", 4);
    expect(state.selectedId).toBe("logs");
    state = handleTreeKey(state, SAMPLE_TREE, "enter", 4);
    expect(state.expandedIds).toEqual(["logs", "workspace"]);
    state = handleTreeKey(state, SAMPLE_TREE, "g", 4);
    expect(state.selectedId).toBe("workspace");

    // Expand all / collapse all
    state = expandAllTreeNodes(state, SAMPLE_TREE, 4);
    expect(flattenVisibleTree(SAMPLE_TREE, state.expandedIds).map((r) => r.id)).toEqual([
      "workspace",
      "agents",
      "roboki",
      "scout",
      "playbook",
      "logs",
      "audit",
    ]);
    state = collapseAllTreeNodes(state, SAMPLE_TREE, 4);
    expect(flattenVisibleTree(SAMPLE_TREE, state.expandedIds).map((r) => r.id)).toEqual([
      "workspace",
      "logs",
    ]);
  });

  test("renders exact terminal cell widths with ANSI color, scrolling, and narrow truncation", () => {
    let state = expandAllTreeNodes(createTreeViewState(SAMPLE_TREE), SAMPLE_TREE, 3);
    state = handleTreeKey(state, SAMPLE_TREE, "end", 3);

    const rendered = renderTreeView(SAMPLE_TREE, state, {
      width: 24,
      height: 3,
      colorize: true,
    });

    expect(rendered.lines.length).toBe(3);
    expect(rendered.hasAbove).toBe(true);
    expect(rendered.hasBelow).toBe(false);
    expect(rendered.visibleRows.map((r) => r.id)).toEqual(["playbook", "logs", "audit"]);

    for (const line of rendered.lines) {
      expect(visibleLength(line)).toBe(24);
    }

    // Empty tree renders exact width cleanly.
    const empty = renderTreeView([], createTreeViewState([]), {
      width: 18,
      height: 2,
      emptyMessage: "No items",
    });
    expect(empty.lines.length).toBe(2);
    expect(empty.lines.map((l) => visibleLength(l))).toEqual([18, 18]);
    expect(empty.lines[0]!.trim()).toBe("No items");
  });
});

describe("TUI bounded streaming log-tail model", () => {
  test("bounds buffer size, tracks dropped counts, and pins follow-tail on new entries", () => {
    let state = createLogTailState({ maxEntries: 5 });
    state = appendLogEntries(
      state,
      [
        { ts: "2026-12-16T10:00:01Z", level: "debug", source: "engine", message: "boot" },
        { ts: "2026-12-16T10:00:02Z", level: "info", source: "engine", message: "ready" },
        { ts: "2026-12-16T10:00:03Z", level: "warn", source: "policy", message: "quiet hours soon" },
        { ts: "2026-12-16T10:00:04Z", level: "error", source: "client", message: "timeout 504" },
        { ts: "2026-12-16T10:00:05Z", level: "info", source: "engine", message: "recovered" },
        { ts: "2026-12-16T10:00:06Z", level: "info", source: "engine", message: "tick 6" },
        { ts: "2026-12-16T10:00:07Z", level: "info", source: "engine", message: "tick 7" },
      ],
      3,
    );

    expect(state.entries.length).toBe(5);
    expect(state.droppedCount).toBe(2);
    expect(state.entries.map((e) => e.seq)).toEqual([3, 4, 5, 6, 7]);
    expect(state.followTail).toBe(true);
    expect(state.scrollOffset).toBe(2);

    const rendered = renderLogTail(state, { width: 48, height: 4, showHeader: true, colorize: true });
    expect(rendered.lines.length).toBe(4);
    expect(rendered.visibleEntries.map((e) => e.seq)).toEqual([5, 6, 7]);
    expect(stripAnsi(rendered.lines[0]!)).toContain("[FOLLOW]");
    expect(stripAnsi(rendered.lines[0]!)).toContain("dropped:2");
    for (const line of rendered.lines) {
      expect(visibleLength(line)).toBe(48);
    }
  });

  test("unpins follow-tail on scroll up, tracks unread lines while paused, and re-pins at bottom", () => {
    let state = createLogTailState({ maxEntries: 6 });
    state = appendLogEntries(
      state,
      [1, 2, 3, 4, 5].map((n) => ({
        ts: `2026-12-16T10:00:0${n}Z`,
        level: "info" as const,
        source: "worker",
        message: `line ${n}`,
      })),
      3,
    );

    // Viewport body height = 3, 5 entries -> offset = 2 (lines 3, 4, 5).
    expect(state.followTail).toBe(true);
    expect(state.scrollOffset).toBe(2);

    // Scroll up unpins follow-tail.
    state = handleLogTailKey(state, "up", 3);
    expect(state.followTail).toBe(false);
    expect(state.scrollOffset).toBe(1);

    // Appending 2 new entries while paused triggers 1 ring eviction (maxEntries=6) and shifts offset.
    state = appendLogEntries(
      state,
      [
        { ts: "2026-12-16T10:00:06Z", level: "info", source: "worker", message: "line 6" },
        { ts: "2026-12-16T10:00:07Z", level: "warn", source: "worker", message: "line 7" },
      ],
      3,
    );
    expect(state.followTail).toBe(false);
    expect(state.droppedCount).toBe(1);
    expect(state.unreadWhilePaused).toBe(2);
    // Offset shifted from 1 down to 0 because line 1 was dropped, keeping lines 2, 3, 4 anchored!
    expect(state.scrollOffset).toBe(0);

    const pausedRender = renderLogTail(state, { width: 42, height: 4, showHeader: true });
    expect(pausedRender.lines[0]!).toContain("[PAUSED +2]");
    expect(pausedRender.visibleEntries.map((e) => e.message)).toEqual(["line 2", "line 3", "line 4"]);

    // Press "G" (end) to re-pin to tail and clear unread counter.
    state = handleLogTailKey(state, "G", 3);
    expect(state.followTail).toBe(true);
    expect(state.unreadWhilePaused).toBe(0);
    expect(state.scrollOffset).toBe(3);

    // Toggle follow off/on via "f" and setFollowTail helper.
    state = handleLogTailKey(state, "f", 3);
    expect(state.followTail).toBe(false);
    state = setFollowTail(state, true, 3);
    expect(state.followTail).toBe(true);
  });

  test("filters logs by minLevel, enabledLevels, source, and search query cleanly", () => {
    let state = createLogTailState({ maxEntries: 20 });
    state = appendLogEntry(state, { ts: "2026-12-16T11:00:00Z", level: "debug", source: "net", message: "dns lookup" }, 5);
    state = appendLogEntry(state, { ts: "2026-12-16T11:00:01Z", level: "info", source: "net", message: "connected" }, 5);
    state = appendLogEntry(state, { ts: "2026-12-16T11:00:02Z", level: "warn", source: "policy", message: "rate limit near" }, 5);
    state = appendLogEntry(state, { ts: "2026-12-16T11:00:03Z", level: "error", source: "net", message: "socket reset" }, 5);

    state = setLogMinLevel(state, "warn", 5);
    let view = renderLogTail(state, { width: 50, height: 5, showHeader: true });
    expect(view.filteredCount).toBe(2);
    expect(view.visibleEntries.map((e) => e.level)).toEqual(["warn", "error"]);

    state = setLogSourceFilter(state, "net", 5);
    view = renderLogTail(state, { width: 50, height: 5, showHeader: true });
    expect(view.filteredCount).toBe(1);
    expect(view.visibleEntries[0]!.message).toBe("socket reset");

    state = setLogMinLevel(state, "debug", 5);
    state = setLogSourceFilter(state, null, 5);
    state = setLogEnabledLevels(state, ["info", "error"], 5);
    state = setLogSearchQuery(state, "connect", 5);
    view = renderLogTail(state, { width: 50, height: 5, showHeader: true });
    expect(view.filteredCount).toBe(1);
    expect(view.visibleEntries[0]!.message).toBe("connected");

    state = clearLogTail(state);
    view = renderLogTail(state, { width: 32, height: 3, showHeader: true });
    expect(view.filteredCount).toBe(0);
    expect(view.lines[1]!.trim()).toBe("(no matching logs)");
    for (const line of view.lines) {
      expect(visibleLength(line)).toBe(32);
    }
  });
});

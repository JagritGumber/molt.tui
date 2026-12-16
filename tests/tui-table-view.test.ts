import { describe, expect, test } from "bun:test";
import { fg, stripAnsi, style, visibleLength } from "../src/tui/ansi.ts";
import {
  alignTableCell,
  buildUnifiedDiffHunks,
  computeLineDiff,
  renderSortableTable,
  renderUnifiedDiff,
  sortTableRows,
  toggleTableSort,
  truncateWithEllipsis,
  type TableColumn,
} from "../src/tui/table-view.ts";

interface AgentRow extends Record<string, unknown> {
  name: string;
  posts: number | null;
  status: string;
  score: number;
}

const SAMPLE_COLUMNS: TableColumn<AgentRow>[] = [
  { key: "name", header: "Agent", minWidth: 6, flex: 2 },
  { key: "posts", header: "Posts", align: "right", minWidth: 5 },
  { key: "score", header: "Score", align: "right", minWidth: 5 },
  { key: "status", header: "Status", minWidth: 6, flex: 1 },
];

const SAMPLE_ROWS: AgentRow[] = [
  { name: "x-autopilot-primary", posts: 12, status: "active", score: 8.4 },
  { name: "trend-scout", posts: 5, status: "idle", score: 9.1 },
  { name: "draft-critic", posts: null, status: "paused", score: 7.2 },
  { name: "reply-bot-日本語", posts: 12, status: "active", score: 6.5 },
];

describe("table-view truncation and alignment", () => {
  test("truncateWithEllipsis handles ASCII, ANSI styles, and wide Unicode graphemes", () => {
    expect(truncateWithEllipsis("hello world", 8)).toBe("hello w…");
    expect(visibleLength(truncateWithEllipsis("hello world", 8))).toBe(8);
    expect(truncateWithEllipsis("short", 10)).toBe("short");
    expect(truncateWithEllipsis("hello", 1)).toBe("…");
    expect(truncateWithEllipsis("hello", 0)).toBe("");

    const styled = `${fg.cyan}super-long-agent-identifier${style.reset}`;
    const truncStyled = truncateWithEllipsis(styled, 12);
    expect(visibleLength(truncStyled)).toBe(12);
    expect(stripAnsi(truncStyled)).toBe("super-long-…");

    // Wide CJK chars (each 2 columns wide) never overflow maxWidth
    const cjk = truncateWithEllipsis("日本語テスト文字列", 7);
    expect(visibleLength(cjk)).toBeLessThanOrEqual(7);
    expect(cjk.endsWith("…")).toBe(true);
  });

  test("alignTableCell guarantees exact terminal width across alignments", () => {
    expect(alignTableCell("abc", 6, "left")).toBe("abc   ");
    expect(alignTableCell("abc", 6, "right")).toBe("   abc");
    expect(alignTableCell("abc", 7, "center")).toBe("  abc  ");
    expect(visibleLength(alignTableCell("日本語テスト", 7, "left"))).toBe(7);
  });
});

describe("table-view sorting and exact-width rendering", () => {
  test("toggleTableSort and sortTableRows are stable and place missing values last", () => {
    const s1 = toggleTableSort(null, "posts", "desc");
    expect(s1).toEqual({ key: "posts", direction: "desc" });
    const s2 = toggleTableSort(s1, "posts");
    expect(s2).toEqual({ key: "posts", direction: "asc" });
    const s3 = toggleTableSort(s2, "score", "desc");
    expect(s3).toEqual({ key: "score", direction: "desc" });

    const ascByPosts = sortTableRows(SAMPLE_ROWS, SAMPLE_COLUMNS, { key: "posts", direction: "asc" });
    expect(ascByPosts.map((r) => r.name)).toEqual([
      "trend-scout",
      "x-autopilot-primary",
      "reply-bot-日本語",
      "draft-critic", // null always last
    ]);

    const descByPosts = sortTableRows(SAMPLE_ROWS, SAMPLE_COLUMNS, {
      key: "posts",
      direction: "desc",
    });
    expect(descByPosts.map((r) => r.name)).toEqual([
      "x-autopilot-primary",
      "reply-bot-日本語", // preserves original order on tie (posts === 12)
      "trend-scout",
      "draft-critic", // null still last
    ]);
  });

  test("renderSortableTable guarantees exact width across minimal, box, and narrow viewports", () => {
    for (const width of [80, 48, 30, 16]) {
      for (const borderStyle of ["none", "minimal", "box"] as const) {
        const result = renderSortableTable(SAMPLE_COLUMNS, SAMPLE_ROWS, {
          width,
          borderStyle,
          sort: { key: "score", direction: "desc" },
          selectedIndex: 1,
          headerStyle: style.bold,
        });

        expect(result.width).toBe(width);
        expect(result.lines.length).toBeGreaterThan(0);
        for (const line of result.lines) {
          expect(visibleLength(line)).toBe(width);
        }
      }
    }

    const box = renderSortableTable(SAMPLE_COLUMNS, SAMPLE_ROWS, {
      width: 56,
      borderStyle: "box",
      sort: { key: "score", direction: "desc" },
    });
    expect(stripAnsi(box.lines[0]!)).toStartWith("┌─");
    expect(stripAnsi(box.lines[1]!)).toContain("Score ▼");
    expect(stripAnsi(box.lines[box.lines.length - 1]!)).toStartWith("└─");
    expect(box.sortedRows[0]!.name).toBe("trend-scout");
  });

  test("renders empty message at exact width when rows are empty", () => {
    const res = renderSortableTable(SAMPLE_COLUMNS, [], {
      width: 40,
      borderStyle: "box",
      emptyMessage: "No agents configured",
    });
    expect(res.lines.some((line) => stripAnsi(line).includes("No agents configured"))).toBe(true);
    for (const line of res.lines) {
      expect(visibleLength(line)).toBe(40);
    }
  });
});

describe("table-view unified line-diff renderer", () => {
  test("computes deterministic LCS diff and grouped hunks", () => {
    const before = ["line 1", "line 2", "line 3", "line 4", "line 5"];
    const after = ["line 1", "line 2 edited", "line 3", "line 4", "line 5", "line 6"];

    const ops = computeLineDiff(before, after);
    expect(ops.filter((o) => o.kind === "remove").map((o) => o.text)).toEqual(["line 2"]);
    expect(ops.filter((o) => o.kind === "add").map((o) => o.text)).toEqual([
      "line 2 edited",
      "line 6",
    ]);

    const hunks = buildUnifiedDiffHunks(ops, 1);
    expect(hunks).toHaveLength(2);
    expect(hunks[0]!.header).toBe("@@ -1,3 +1,3 @@");
    expect(hunks[1]!.header).toBe("@@ -5,1 +5,2 @@");
  });

  test("renderUnifiedDiff outputs exact-width +/- lines with ellipsis truncation and optional ANSI colors", () => {
    const before = "alpha\nbeta old very long line that must be truncated cleanly with unicode ellipsis\ngamma\n";
    const after = "alpha\nbeta new replacement line\ngamma\ndelta\n";

    for (const width of [60, 32, 18]) {
      for (const colorize of [false, true]) {
        const res = renderUnifiedDiff(before, after, {
          width,
          beforeLabel: "draft-v1.md",
          afterLabel: "draft-v2.md",
          colorize,
        });

        expect(res.identical).toBe(false);
        expect(res.additions).toBe(2);
        expect(res.deletions).toBe(1);
        for (const line of res.lines) {
          expect(visibleLength(line)).toBe(width);
        }
      }
    }

    const plain = renderUnifiedDiff(before, after, {
      width: 44,
      beforeLabel: "draft-v1.md",
      afterLabel: "draft-v2.md",
      colorize: false,
    });
    expect(plain.lines[0]!.trimEnd()).toBe("--- draft-v1.md");
    expect(plain.lines[1]!.trimEnd()).toBe("+++ draft-v2.md");
    expect(plain.lines[2]!.trimEnd()).toStartWith("@@ -1,3 +1,4 @@");
    expect(plain.lines.some((l) => l.includes("-beta old") && l.includes("…"))).toBe(true);
    expect(plain.lines.some((l) => l.includes("+delta"))).toBe(true);
  });

  test("handles identical inputs cleanly at exact width", () => {
    const res = renderUnifiedDiff("same\ncontent\n", "same\ncontent\n", {
      width: 30,
      identicalMessage: "Drafts are identical",
    });
    expect(res.identical).toBe(true);
    expect(res.hunks).toEqual([]);
    expect(res.additions).toBe(0);
    expect(res.deletions).toBe(0);
    expect(res.lines).toHaveLength(1);
    expect(visibleLength(res.lines[0]!)).toBe(30);
    expect(res.lines[0]!.trimEnd()).toBe("Drafts are identical");
  });
});

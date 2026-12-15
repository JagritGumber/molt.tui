import { describe, expect, test } from "bun:test";
import {
  buildCommitGraph,
  clampGitSelection,
  colorDiffLine,
  colorStatusLine,
  computeGitPageJump,
  cycleGitView,
  extractPrimaryBranchRef,
  extractStatusPath,
  filterCommits,
  GIT_FIELD_SEP,
  isPlaceholderLine,
  parseGitLogOutput,
} from "../src/screens/git-state.ts";
import { stripAnsi } from "../src/tui/ansi.ts";

describe("git log parser and commit graph", () => {
  test("parses git log lines with unit separator even when subjects contain pipes", () => {
    const raw = [
      ["a1b2c3d", "e4f5g6h", "HEAD -> main", "fix: pipe | in subject", "2 hours ago", "Jagrit"].join(GIT_FIELD_SEP),
      ["e4f5g6h", "", "", "init commit", "1 day ago", "Jagrit"].join(GIT_FIELD_SEP),
    ].join("\n");

    const parsed = parseGitLogOutput(raw);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]?.subject).toBe("fix: pipe | in subject");
    expect(parsed[0]?.parents).toEqual(["e4f5g6h"]);
    expect(parsed[0]?.author).toBe("Jagrit");
    expect(parsed[1]?.parents).toEqual([]);
  });

  test("filters commits case-insensitively across subject, author, hash, and refs", () => {
    const commits = parseGitLogOutput(
      [
        ["abc1234", "", "HEAD -> feat/ui", "Refactor social screen", "1h ago", "Alice"].join(GIT_FIELD_SEP),
        ["def5678", "", "tag: v1.0", "Add pytest config", "2h ago", "Bob"].join(GIT_FIELD_SEP),
      ].join("\n"),
    );

    expect(filterCommits(commits, "social")).toHaveLength(1);
    expect(filterCommits(commits, "bob").map((c) => c.hash)).toEqual(["def5678"]);
    expect(filterCommits(commits, "feat/ui").map((c) => c.hash)).toEqual(["abc1234"]);
    expect(filterCommits(commits, "   ")).toHaveLength(2);
  });

  test("builds connected graph lines including merge connectors", () => {
    const commits = parseGitLogOutput(
      [
        ["m1", "p1 p2", "HEAD -> main", "Merge branch feat", "10m ago", "Dev"].join(GIT_FIELD_SEP),
        ["p2", "base", "feat", "Feature work", "20m ago", "Dev"].join(GIT_FIELD_SEP),
        ["p1", "base", "", "Main work", "30m ago", "Dev"].join(GIT_FIELD_SEP),
        ["base", "", "", "Initial", "1h ago", "Dev"].join(GIT_FIELD_SEP),
      ].join("\n"),
    );

    const graph = buildCommitGraph(commits);
    expect(graph.commits).toHaveLength(4);
    // 4 commit lines + 1 merge connector line after m1
    expect(graph.logLines).toHaveLength(5);
    expect(graph.logCommitIndices).toEqual([0, 2, 3, 4]);
    expect(stripAnsi(graph.logLines[1]!)).toContain("├");
    expect(stripAnsi(graph.logLines[1]!)).toContain("╮");

    // Empty graph returns clean placeholder
    const empty = buildCommitGraph([]);
    expect(empty.commits).toEqual([]);
    expect(empty.logLines).toEqual(["(no commits)"]);
  });
});

describe("git status, ref, and placeholder guards", () => {
  test("detects placeholder lines and extracts safe file paths", () => {
    expect(isPlaceholderLine("(clean working tree)")).toBe(true);
    expect(isPlaceholderLine("(no branches)")).toBe(true);
    expect(isPlaceholderLine("")).toBe(true);
    expect(isPlaceholderLine(" M src/index.ts")).toBe(false);

    expect(extractStatusPath("(clean working tree)")).toBeNull();
    expect(extractStatusPath(" M src/index.ts")).toBe("src/index.ts");
    expect(extractStatusPath("?? \"my file.ts\"")).toBe("my file.ts");
    expect(extractStatusPath("R  old/path.ts -> new/path.ts")).toBe("new/path.ts");
  });

  test("extracts primary branch ref while ignoring tags", () => {
    expect(extractPrimaryBranchRef("HEAD -> main, origin/main")).toBe("main");
    expect(extractPrimaryBranchRef("feat/wave2")).toBe("feat/wave2");
    expect(extractPrimaryBranchRef("tag: v0.1.0")).toBeNull();
    expect(extractPrimaryBranchRef("")).toBeNull();
  });

  test("colors status and diff lines without stripping text", () => {
    expect(stripAnsi(colorStatusLine(" M src/app.ts"))).toContain("src/app.ts");
    expect(stripAnsi(colorStatusLine("(clean working tree)"))).toBe("(clean working tree)");
    expect(stripAnsi(colorDiffLine("+added line"))).toBe("+added line");
    expect(stripAnsi(colorDiffLine("-removed line"))).toBe("-removed line");
    expect(stripAnsi(colorDiffLine("@@ -1,2 +1,3 @@"))).toBe("@@ -1,2 +1,3 @@");
  });
});

describe("git view cycling and pagination", () => {
  test("cycles views forward and reverse and clamps selection/page jumps", () => {
    expect(cycleGitView("log")).toBe("status");
    expect(cycleGitView("diff")).toBe("log");
    expect(cycleGitView("log", true)).toBe("diff");
    expect(cycleGitView("status", true)).toBe("log");

    expect(clampGitSelection(-1, 0)).toBe(0);
    expect(clampGitSelection(5, 0)).toBe(0);
    expect(clampGitSelection(9, 4)).toBe(3);

    expect(computeGitPageJump(30)).toBe(22);
    expect(computeGitPageJump(5)).toBe(1);
  });
});

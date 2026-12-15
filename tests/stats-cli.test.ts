import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  collectWorkspaceStats,
  formatWorkspaceStatsMarkdown,
  formatWorkspaceStatsText,
} from "../src/utils/stats.ts";

const FIXED_NOW = "2026-12-16T12:00:00.000Z";

function writeJson(path: string, data: unknown): void {
  writeFileSync(path, JSON.stringify(data, null, 2), "utf-8");
}

function seedFixtureWorkspace(homeDir: string): void {
  mkdirSync(join(homeDir, "tasks"), { recursive: true });
  mkdirSync(join(homeDir, "sessions"), { recursive: true });

  // Tasks: 1 done (recent), 1 in-progress (overdue), 1 todo blocked by in-progress, 1 corrupt file
  writeJson(join(homeDir, "tasks", "t-done.json"), {
    id: "t-done",
    title: "Ship prompt templates",
    description: "",
    priority: "high",
    status: "done",
    dueDate: "2026-12-15",
    tags: ["prompts"],
    createdAt: "2026-12-10T00:00:00.000Z",
    updatedAt: "2026-12-14T18:00:00.000Z",
  });
  writeJson(join(homeDir, "tasks", "t-wip.json"), {
    id: "t-wip",
    title: "Wire replay benchmark",
    description: "",
    priority: "high",
    status: "in-progress",
    dueDate: "2026-12-10",
    tags: ["evals"],
    createdAt: "2026-12-08T00:00:00.000Z",
    updatedAt: "2026-12-15T10:00:00.000Z",
  });
  writeJson(join(homeDir, "tasks", "t-blocked.json"), {
    id: "t-blocked",
    title: "Publish weekly digest",
    description: "",
    priority: "low",
    status: "todo",
    dueDate: "2026-12-20",
    tags: ["docs"],
    dependsOn: ["t-wip"],
    createdAt: "2026-12-11T00:00:00.000Z",
    updatedAt: "2026-12-11T00:00:00.000Z",
  });
  writeFileSync(join(homeDir, "tasks", "corrupt.json"), "{broken json", "utf-8");

  // Sessions: 2 sessions (one healthy, one with error + guardrail blocks + 1 corrupt line)
  writeFileSync(
    join(homeDir, "sessions", "run-ok.jsonl"),
    [
      JSON.stringify({
        seq: 1,
        ts: "2026-12-15T10:00:00.000Z",
        sessionId: "run-ok",
        kind: "agent_action",
        actor: "roboki",
        summary: "Posted update",
        payload: { action: "post", allowed: true },
      }),
      JSON.stringify({
        seq: 2,
        ts: "2026-12-15T10:05:00.000Z",
        sessionId: "run-ok",
        kind: "agent_action",
        actor: "roboki",
        summary: "Blocked near duplicate",
        payload: { action: "post", policyBlocked: true, blockedBy: ["near_duplicate"] },
      }),
    ].join("\n") + "\n",
    "utf-8",
  );

  writeFileSync(
    join(homeDir, "sessions", "run-err.jsonl"),
    [
      JSON.stringify({
        seq: 1,
        ts: "2026-12-15T11:00:00.000Z",
        sessionId: "run-err",
        kind: "agent_action",
        actor: "engine",
        summary: "Rate cap hit",
        payload: { action: "post", allowed: false, blockedBy: ["rate_cap", "quiet_hours"] },
      }),
      JSON.stringify({
        seq: 2,
        ts: "2026-12-15T11:01:00.000Z",
        sessionId: "run-err",
        kind: "error",
        actor: "engine",
        summary: "Transient timeout",
        payload: { code: 503 },
      }),
      "{corrupt jsonl line",
    ].join("\n") + "\n",
    "utf-8",
  );

  // Persisted policy history
  writeJson(join(homeDir, "action-policy.json"), {
    version: 1,
    records: [
      { action: "post", ts: 1700000000000 },
      { action: "reply", ts: 1700000060000 },
    ],
  });

  // Playbook + RL history
  writeJson(join(homeDir, "twitter-playbook.json"), {
    patterns: [
      { name: "bold-claim", template: "", example: "", avgEngagement: 9.2, bestFor: [] },
      { name: "build-in-public", template: "", example: "", avgEngagement: 8.1, bestFor: [] },
      { name: "cold-start", template: "", example: "", avgEngagement: 6.0, bestFor: [] },
    ],
    styles: [],
    rules: [],
    avoid: [],
    updatedAt: FIXED_NOW,
  });

  writeJson(join(homeDir, "twitter-rl.json"), [
    {
      tweetId: "1",
      pattern: "bold-claim",
      content: "a",
      postedAt: 1700000000000,
      measured: true,
      likes: 10,
      retweets: 2,
      replies: 4,
      impressions: 500,
      score: 36,
    },
    {
      tweetId: "2",
      pattern: "bold-claim",
      content: "b",
      postedAt: 1700001000000,
      measured: true,
      likes: 4,
      retweets: 0,
      replies: 2,
      impressions: 200,
      score: 14,
    },
    {
      tweetId: "3",
      pattern: "build-in-public",
      content: "c",
      postedAt: 1700002000000,
      measured: true,
      likes: 20,
      retweets: 5,
      replies: 3,
      impressions: 900,
      score: 50,
    },
    {
      tweetId: "4",
      pattern: "build-in-public",
      content: "d",
      postedAt: 1700003000000,
      measured: false,
      likes: 0,
      retweets: 0,
      replies: 0,
      impressions: 0,
      score: 0,
    },
  ]);
}

describe("offline workspace stats aggregator and CLI (TS)", () => {
  let tempHome: string;

  beforeEach(() => {
    tempHome = mkdtempSync(join(tmpdir(), "moltui-stats-test-"));
  });

  afterEach(() => {
    rmSync(tempHome, { recursive: true, force: true });
  });

  test("handles empty workspace cleanly with zero network calls", () => {
    const stats = collectWorkspaceStats({ homeDir: tempHome, now: FIXED_NOW });
    expect(stats.tasks.total).toBe(0);
    expect(stats.tasks.completionRate).toBe(0);
    expect(stats.sessions.totalSessions).toBe(0);
    expect(stats.sessions.sessionErrorRate).toBe(0);
    expect(stats.guardrails.evaluatedActions).toBe(0);
    expect(stats.guardrails.blockRate).toBe(0);
    expect(stats.rl.totalTracked).toBe(0);
    expect(stats.rl.arms).toEqual([]);
  });

  test("aggregates tasks, session error rates, guardrail blocks, and RL arms accurately", () => {
    seedFixtureWorkspace(tempHome);
    const stats = collectWorkspaceStats({ homeDir: tempHome, now: FIXED_NOW });

    // Tasks
    expect(stats.tasks.total).toBe(3);
    expect(stats.tasks.done).toBe(1);
    expect(stats.tasks.inProgress).toBe(1);
    expect(stats.tasks.todo).toBe(1);
    expect(stats.tasks.ready).toBe(1); // t-wip
    expect(stats.tasks.blocked).toBe(1); // t-blocked depends on t-wip
    expect(stats.tasks.overdue).toBe(1); // t-wip due 2026-12-10
    expect(stats.tasks.completedLast7d).toBe(1);
    expect(stats.tasks.completionRate).toBeCloseTo(0.3333, 4);
    expect(stats.tasks.corruptFiles).toBe(1);

    // Sessions
    expect(stats.sessions.totalSessions).toBe(2);
    expect(stats.sessions.sessionsWithErrors).toBe(1);
    expect(stats.sessions.corruptSessions).toBe(1);
    expect(stats.sessions.totalEvents).toBe(4);
    expect(stats.sessions.errorEvents).toBe(1);
    expect(stats.sessions.skippedLines).toBe(1);
    expect(stats.sessions.sessionErrorRate).toBe(0.5);
    expect(stats.sessions.eventErrorRate).toBe(0.25);
    expect(stats.sessions.byActor.engine?.errors).toBe(1);
    expect(stats.sessions.byActor.roboki?.errors).toBe(0);

    // Guardrails
    expect(stats.guardrails.evaluatedActions).toBe(3);
    expect(stats.guardrails.allowedActions).toBe(1);
    expect(stats.guardrails.blockedActions).toBe(2);
    expect(stats.guardrails.blockRate).toBeCloseTo(0.6667, 4);
    expect(stats.guardrails.byReason).toEqual({
      near_duplicate: 1,
      quiet_hours: 1,
      rate_cap: 1,
    });
    expect(stats.guardrails.recordedHistoryCount).toBe(2);

    // RL arms sorted by meanScore desc
    expect(stats.rl.totalTracked).toBe(4);
    expect(stats.rl.measured).toBe(3);
    expect(stats.rl.pending).toBe(1);
    expect(stats.rl.maxScore).toBe(50);
    expect(stats.rl.arms.map((a) => a.pattern)).toEqual([
      "build-in-public",
      "bold-claim",
      "cold-start",
    ]);
    expect(stats.rl.arms[0]!.meanScore).toBe(50);
    expect(stats.rl.arms[1]!.meanScore).toBe(25);
    expect(stats.rl.arms[2]!.playbookWeight).toBe(6);

    // Agent filter isolates roboki session/guardrail events
    const filtered = collectWorkspaceStats({
      homeDir: tempHome,
      agent: "roboki",
      now: FIXED_NOW,
    });
    expect(filtered.sessions.totalSessions).toBe(1);
    expect(filtered.sessions.errorEvents).toBe(0);
    expect(filtered.guardrails.blockedActions).toBe(1);
    expect(filtered.guardrails.byReason).toEqual({ near_duplicate: 1 });

    // Formatters produce clean text and markdown without em-dashes
    const text = formatWorkspaceStatsText(stats);
    const md = formatWorkspaceStatsMarkdown(stats);
    expect(text).toContain("Molt.tui Workspace Stats");
    expect(text).toContain("build-in-public: pulls=2");
    expect(md).toContain("| build-in-public | 2 | 1 | 50.00 | 50.00 | 8.10 |");
    expect(text).not.toContain("\u2014");
    expect(md).not.toContain("\u2014");
  });

  test("CLI outputs json, markdown, help, and rejects invalid flags", () => {
    seedFixtureWorkspace(tempHome);

    const jsonProc = Bun.spawnSync(
      [process.execPath, "run", "src/stats-cli.ts", "--home", tempHome, "--now", FIXED_NOW, "--json"],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(jsonProc.exitCode).toBe(0);
    const parsed = JSON.parse(jsonProc.stdout.toString());
    expect(parsed.tasks.total).toBe(3);
    expect(parsed.guardrails.blockedActions).toBe(2);
    expect(parsed.rl.measured).toBe(3);

    const mdProc = Bun.spawnSync(
      [
        process.execPath,
        "run",
        "src/stats-cli.ts",
        "--home",
        tempHome,
        "--now",
        FIXED_NOW,
        "--format",
        "markdown",
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(mdProc.exitCode).toBe(0);
    expect(mdProc.stdout.toString()).toContain("# Molt.tui Workspace Stats");

    const badProc = Bun.spawnSync(
      [process.execPath, "run", "src/stats-cli.ts", "--format", "xml"],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(badProc.exitCode).toBe(1);
    expect(badProc.stderr.toString()).toContain("Invalid --format");
  });
});

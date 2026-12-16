import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { describe, expect, test } from "bun:test";

import {
  createApprovalDraft,
  saveApprovalQueue,
  transitionApprovalDraft,
} from "../src/agents/approval-queue.ts";
import {
  collectDailyDigest,
  formatDailyDigestMarkdown,
} from "../src/utils/digest.ts";

function seedDigestWorkspace(homeDir: string): void {
  mkdirSync(join(homeDir, "tasks"), { recursive: true });
  mkdirSync(join(homeDir, "sessions"), { recursive: true });

  // Tasks: 1 done in window, 1 ready high-priority due today, 1 blocked by ready task, 1 overdue
  writeFileSync(
    join(homeDir, "tasks", "task-done.json"),
    JSON.stringify({
      id: "task-done",
      title: "Ship thread formatter",
      description: "",
      priority: "high",
      status: "done",
      dueDate: "2026-12-16",
      tags: ["wave10"],
      createdAt: "2026-12-15T10:00:00.000Z",
      updatedAt: "2026-12-16T08:00:00.000Z",
    }),
  );
  writeFileSync(
    join(homeDir, "tasks", "task-ready.json"),
    JSON.stringify({
      id: "task-ready",
      title: "Review approval queue",
      description: "",
      priority: "high",
      status: "todo",
      dueDate: "2026-12-16",
      tags: ["ops"],
      createdAt: "2026-12-15T12:00:00.000Z",
      updatedAt: "2026-12-15T12:00:00.000Z",
    }),
  );
  writeFileSync(
    join(homeDir, "tasks", "task-blocked.json"),
    JSON.stringify({
      id: "task-blocked",
      title: "Publish launch thread",
      description: "",
      priority: "med",
      status: "todo",
      dueDate: "2026-12-18",
      tags: ["launch"],
      dependsOn: ["task-ready"],
      createdAt: "2026-12-15T13:00:00.000Z",
      updatedAt: "2026-12-15T13:00:00.000Z",
    }),
  );
  writeFileSync(
    join(homeDir, "tasks", "task-overdue.json"),
    JSON.stringify({
      id: "task-overdue",
      title: "Fix stale cache",
      description: "",
      priority: "low",
      status: "in-progress",
      dueDate: "2026-12-14",
      tags: ["perf"],
      createdAt: "2026-12-12T09:00:00.000Z",
      updatedAt: "2026-12-14T09:00:00.000Z",
    }),
  );

  // Approval queue drafts
  const pending = createApprovalDraft({
    id: "apr-1",
    agent: "roboki",
    platform: "x",
    content: "Shipped deterministic approval workflow for social drafts.",
    priority: "high",
    tags: ["release"],
    ttlMs: 12 * 3_600_000,
    now: "2026-12-16T06:00:00.000Z",
  });
  const approved = transitionApprovalDraft(
    createApprovalDraft({
      id: "apr-2",
      agent: "builder",
      platform: "moltbook",
      content: "TUI split-pane engine notes.",
      priority: "med",
      ttlMs: 48 * 3_600_000,
      now: "2026-12-16T05:00:00.000Z",
    }),
    {
      toStatus: "approved",
      actor: "lead",
      now: "2026-12-16T07:00:00.000Z",
    },
  );
  saveApprovalQueue([pending, approved], homeDir);

  // Session transcript with an in-window error containing a secret token + out-of-window event
  const jsonl = [
    JSON.stringify({
      seq: 1,
      ts: "2026-12-10T01:00:00.000Z",
      sessionId: "run-daily",
      kind: "note",
      actor: "roboki",
      summary: "Old session event outside window",
      payload: {},
    }),
    JSON.stringify({
      seq: 2,
      ts: "2026-12-16T09:00:00.000Z",
      sessionId: "run-daily",
      kind: "agent_action",
      actor: "roboki",
      summary: "Evaluated posting schedule",
      payload: { allowed: true },
    }),
    JSON.stringify({
      seq: 3,
      ts: "2026-12-16T09:30:00.000Z",
      sessionId: "run-daily",
      kind: "error",
      actor: "roboki",
      summary: "Upstream failed with Bearer sk-secret-token-1234567890abcdef",
      payload: { error: "timeout" },
    }),
    "{corrupt line",
  ].join("\n");
  writeFileSync(join(homeDir, "sessions", "run-daily.jsonl"), `${jsonl}\n`, "utf-8");

  // RL tracked posts covering saturated vs top-performing topics
  writeFileSync(
    join(homeDir, "twitter-rl.json"),
    JSON.stringify({
      tracked: [
        { tweetId: "t1", text: "React CSS tweak 1", measured: true, metrics: { score: 10 } },
        { tweetId: "t2", text: "Next.js frontend CSS tweak 2", measured: true, metrics: { score: 12 } },
        { tweetId: "t3", text: "Tailwind frontend UI tweak 3", measured: true, metrics: { score: 8 } },
        { tweetId: "t4", text: "Vite frontend DOM tweak 4", measured: true, metrics: { score: 9 } },
        { tweetId: "t5", text: "Rust SQLite benchmark latency drop", measured: true, metrics: { score: 80 } },
        { tweetId: "t6", text: "Zig compiler memory cache benchmark", measured: true, metrics: { score: 90 } },
        { tweetId: "t7", text: "Pending unmeasured draft", measured: false },
      ],
    }),
    "utf-8",
  );
}

describe("Offline daily digest generator and molt-digest CLI", () => {
  test("aggregates tasks, approvals, redacted transcripts, and RL topic metrics deterministically", () => {
    const homeDir = mkdtempSync(join(tmpdir(), "moltui-digest-"));
    try {
      seedDigestWorkspace(homeDir);

      const report = collectDailyDigest({
        homeDir,
        date: "2026-12-16",
        days: 1,
        now: "2026-12-16T12:00:00.000Z",
      });

      expect(report.tasks.total).toBe(4);
      expect(report.tasks.completedInWindow).toBe(1);
      expect(report.tasks.ready).toBe(2);
      expect(report.tasks.blocked).toBe(1);
      expect(report.tasks.overdue).toBe(1);
      expect(report.tasks.dueToday).toBe(1);
      expect(report.tasks.topScheduled.length).toBeGreaterThan(0);

      expect(report.approvals.total).toBe(2);
      expect(report.approvals.counts.pending).toBe(1);
      expect(report.approvals.counts.approved).toBe(1);
      expect(report.approvals.transitionsInWindow).toBe(3);
      expect(report.approvals.expiringSoon).toBe(1);
      expect(report.approvals.pendingReview.map((d) => d.id)).toEqual(["apr-1"]);

      expect(report.transcripts.totalSessions).toBe(1);
      expect(report.transcripts.activeSessionsInWindow).toBe(1);
      expect(report.transcripts.totalEventsInWindow).toBe(2);
      expect(report.transcripts.errorEventsInWindow).toBe(1);
      expect(report.transcripts.skippedLines).toBe(1);
      expect(report.transcripts.recentErrors).toHaveLength(1);
      // Secret must be redacted from error summary
      expect(report.transcripts.recentErrors[0]!.summary).not.toContain("sk-secret-token");
      expect(report.transcripts.recentErrors[0]!.summary).toContain("[REDACTED]");

      expect(report.rl.totalTracked).toBe(7);
      expect(report.rl.measured).toBe(6);
      expect(report.rl.pending).toBe(1);
      expect(report.rl.topPerformingTopics).toContain("systems-perf");
      expect(report.rl.saturatedTopics).toContain("frontend-ui");

      const md = formatDailyDigestMarkdown(report);
      expect(md).toContain("# Molt.tui Daily Digest (2026-12-16)");
      expect(md).toContain("## Tasks");
      expect(md).toContain("## Approval Queue");
      expect(md).toContain("## Session Transcripts");
      expect(md).toContain("## RL Topic Metrics");
      expect(md).not.toContain("sk-secret-token");
      expect(md).not.toContain("\u2014");

      // Agent scoping filters approvals and transcripts cleanly
      const scoped = collectDailyDigest({
        homeDir,
        agent: "roboki",
        date: "2026-12-16",
        now: "2026-12-16T12:00:00.000Z",
      });
      expect(scoped.approvals.total).toBe(1);
      expect(scoped.transcripts.totalEventsInWindow).toBe(2);
    } finally {
      rmSync(homeDir, { recursive: true, force: true });
    }
  });

  test("molt-digest CLI supports --help, --json, --format markdown, --out, and rejects bad flags", () => {
    const homeDir = mkdtempSync(join(tmpdir(), "moltui-digest-cli-"));
    try {
      seedDigestWorkspace(homeDir);
      const outMd = join(homeDir, "out", "digest.md");

      const helpProc = Bun.spawnSync([process.execPath, "run", "src/digest-cli.ts", "--help"], {
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(helpProc.exitCode).toBe(0);
      expect(helpProc.stdout.toString()).toContain("molt-digest");

      const jsonProc = Bun.spawnSync(
        [
          process.execPath,
          "run",
          "src/digest-cli.ts",
          "--home",
          homeDir,
          "--date",
          "2026-12-16",
          "--now",
          "2026-12-16T12:00:00.000Z",
          "--json",
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(jsonProc.exitCode).toBe(0);
      const parsed = JSON.parse(jsonProc.stdout.toString()) as {
        tasks: { total: number };
        approvals: { total: number };
        rl: { measured: number };
      };
      expect(parsed.tasks.total).toBe(4);
      expect(parsed.approvals.total).toBe(2);
      expect(parsed.rl.measured).toBe(6);

      const writeProc = Bun.spawnSync(
        [
          process.execPath,
          "run",
          "src/digest-cli.ts",
          "--home",
          homeDir,
          "--date",
          "2026-12-16",
          "--now",
          "2026-12-16T12:00:00.000Z",
          "--format",
          "markdown",
          "--out",
          outMd,
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(writeProc.exitCode).toBe(0);
      const written = readFileSync(outMd, "utf-8");
      expect(written).toContain("# Molt.tui Daily Digest (2026-12-16)");
      expect(written).not.toContain("\u2014");

      const badProc = Bun.spawnSync(
        [process.execPath, "run", "src/digest-cli.ts", "--days", "0"],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(badProc.exitCode).toBe(1);
    } finally {
      rmSync(homeDir, { recursive: true, force: true });
    }
  });
});

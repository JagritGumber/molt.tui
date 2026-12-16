import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  createApprovalDraft,
  saveApprovalQueue,
  transitionApprovalDraft,
  type ApprovalDraft,
} from "../src/agents/approval-queue.ts";
import {
  buildPostingPlan,
  formatPostingPlanMarkdown,
  formatPostingPlanText,
  parseTimeWindowSpec,
} from "../src/utils/posting-plan.ts";

function makeApprovedDraft(
  id: string,
  options: {
    platform?: string;
    agent?: string;
    priority?: "low" | "med" | "high";
    content?: string;
    tags?: string[];
    createdAt?: string;
    approvedAt?: string;
    expiresAt?: string | null;
  } = {},
): ApprovalDraft {
  const createdAt = options.createdAt ?? "2026-12-15T10:00:00.000Z";
  const approvedAt = options.approvedAt ?? "2026-12-15T11:00:00.000Z";
  const created = createApprovalDraft({
    id,
    agent: options.agent ?? "roboki",
    platform: options.platform ?? "x",
    priority: options.priority ?? "med",
    content: options.content ?? `Shipped update ${id} for offline deterministic planning.`,
    tags: options.tags ?? ["ship"],
    now: createdAt,
    expiresAt: options.expiresAt !== undefined ? options.expiresAt : "2026-12-25T00:00:00.000Z",
  });
  return transitionApprovalDraft(created, {
    toStatus: "approved",
    actor: "reviewer",
    reason: "ready",
    now: approvedAt,
  });
}

describe("Offline multi-day posting plan (posting-plan + molt-plan CLI)", () => {
  test("schedules approved drafts across cadence, daily cap, and quiet hours in priority order", () => {
    const drafts: ApprovalDraft[] = [
      makeApprovedDraft("d-low", { priority: "low", approvedAt: "2026-12-15T10:30:00.000Z" }),
      makeApprovedDraft("d-high-1", { priority: "high", approvedAt: "2026-12-15T11:00:00.000Z" }),
      makeApprovedDraft("d-high-2", { priority: "high", approvedAt: "2026-12-15T11:30:00.000Z" }),
      makeApprovedDraft("d-med", { priority: "med", approvedAt: "2026-12-15T12:00:00.000Z" }),
      // Pending draft should not be scheduled.
      createApprovalDraft({
        id: "d-pending",
        agent: "roboki",
        platform: "x",
        content: "Still awaiting review.",
        now: "2026-12-15T10:00:00.000Z",
      }),
    ];

    // Start inside quiet hours (01:00 UTC) with quiet 22:00-08:00, dailyCap=2, minInterval=120m.
    const plan = buildPostingPlan({
      drafts,
      startIso: "2026-12-16T01:00:00.000Z",
      days: 3,
      utcOffsetMinutes: 0,
      minIntervalMinutes: 120,
      dailyCap: 2,
      quietHours: [parseTimeWindowSpec("22:00-08:00")],
      allowedWindows: [parseTimeWindowSpec("08:00-22:00")],
    });

    expect(plan.ok).toBe(true);
    expect(plan.summary.eligibleApprovedCount).toBe(4);
    expect(plan.summary.scheduledCount).toBe(4);
    expect(plan.summary.unscheduledCount).toBe(0);
    expect(plan.summary.dayCountWithPosts).toBe(2);

    // High priority first, then med, then low.
    expect(plan.scheduled.map((s) => s.draftId)).toEqual([
      "d-high-1",
      "d-high-2",
      "d-med",
      "d-low",
    ]);

    // First two land on Dec 16 at 08:00 and 10:00; next two roll to Dec 17 at 08:00 and 10:00.
    expect(plan.scheduled.map((s) => s.scheduledAtIso)).toEqual([
      "2026-12-16T08:00:00.000Z",
      "2026-12-16T10:00:00.000Z",
      "2026-12-17T08:00:00.000Z",
      "2026-12-17T10:00:00.000Z",
    ]);

    expect(plan.byDay.map((d) => [d.date, d.count])).toEqual([
      ["2026-12-16", 2],
      ["2026-12-17", 2],
    ]);

    const md = formatPostingPlanMarkdown(plan);
    expect(md).toContain("# Multi-Day Posting Plan (3 days)");
    expect(md).toContain("### 2026-12-16 (2 posts)");
    expect(md).toContain("d-high-1");
    expect(md).not.toContain("\u2014");

    const text = formatPostingPlanText(plan);
    expect(text).toContain("[2026-12-16] (2)");
    expect(text).toContain("d-low");
  });

  test("flags drafts that expire before their slot or overflow the horizon", () => {
    const drafts: ApprovalDraft[] = [
      makeApprovedDraft("expiring-fast", {
        priority: "high",
        expiresAt: "2026-12-16T06:00:00.000Z", // expires during quiet hours before 08:00 slot
      }),
      makeApprovedDraft("fits-day-1", {
        priority: "med",
        expiresAt: "2026-12-20T00:00:00.000Z",
      }),
      makeApprovedDraft("overflows-horizon", {
        priority: "low",
        expiresAt: "2026-12-20T00:00:00.000Z",
      }),
    ];

    const plan = buildPostingPlan({
      drafts,
      startIso: "2026-12-16T02:00:00.000Z",
      days: 1,
      utcOffsetMinutes: 0,
      dailyCap: 1,
      quietHours: [parseTimeWindowSpec("22:00-08:00")],
      allowedWindows: [parseTimeWindowSpec("08:00-22:00")],
    });

    expect(plan.ok).toBe(false);
    expect(plan.scheduled.map((s) => s.draftId)).toEqual(["fits-day-1"]);
    expect(plan.unscheduled.map((u) => [u.draftId, u.reason])).toEqual([
      ["expiring-fast", "expires_before_slot"],
      ["overflows-horizon", "horizon_exhausted"],
    ]);
  });

  test("CLI runs offline with --home, --json, --format markdown, --out, and --strict", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "molt-plan-test-"));
    try {
      const drafts = [
        makeApprovedDraft("cli-1", { platform: "x", priority: "high" }),
        makeApprovedDraft("cli-2", { platform: "moltbook", priority: "med" }),
      ];
      saveApprovalQueue(drafts, tempDir);

      const historyPath = join(tempDir, "history.json");
      writeFileSync(
        historyPath,
        JSON.stringify({ x: ["2026-12-16T13:30:00.000Z"] }),
        "utf-8",
      );

      const outMd = join(tempDir, "plan.md");
      const jsonRun = Bun.spawnSync(
        [
          process.execPath,
          "run",
          "src/plan-cli.ts",
          "--home",
          tempDir,
          "--history",
          historyPath,
          "--start",
          "2026-12-16T14:00:00.000Z",
          "--days",
          "3",
          "--strict",
          "--json",
        ],
        { stdout: "pipe", stderr: "pipe" },
      );

      expect(jsonRun.exitCode).toBe(0);
      const parsed = JSON.parse(jsonRun.stdout.toString()) as {
        ok: boolean;
        summary: { scheduledCount: number; platforms: string[] };
        scheduled: Array<{ draftId: string; scheduledAtIso: string }>;
      };
      expect(parsed.ok).toBe(true);
      expect(parsed.summary.scheduledCount).toBe(2);
      expect(parsed.summary.platforms).toEqual(["moltbook", "x"]);
      // X had a post at 13:30 UTC with 90m minInterval, so cli-1 must wait until 15:00 UTC.
      const xSlot = parsed.scheduled.find((s) => s.draftId === "cli-1")!;
      expect(xSlot.scheduledAtIso).toBe("2026-12-16T15:00:00.000Z");

      const mdRun = Bun.spawnSync(
        [
          process.execPath,
          "run",
          "src/plan-cli.ts",
          "--home",
          tempDir,
          "--start",
          "2026-12-16T14:00:00.000Z",
          "--days",
          "3",
          "--format",
          "markdown",
          "--out",
          outMd,
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(mdRun.exitCode).toBe(0);
      const written = readFileSync(outMd, "utf-8");
      expect(written).toContain("# Multi-Day Posting Plan (3 days)");
      expect(written).toContain("cli-1");
      expect(written).toContain("cli-2");

      // Strict mode exits 1 when daily-cap + recent history force an unscheduled draft in a 1-day window.
      const tightHistoryPath = join(tempDir, "tight-history.json");
      writeFileSync(
        tightHistoryPath,
        JSON.stringify({ x: ["2026-12-16T14:00:00.000Z"] }),
        "utf-8",
      );
      const strictFail = Bun.spawnSync(
        [
          process.execPath,
          "run",
          "src/plan-cli.ts",
          "--home",
          tempDir,
          "--start",
          "2026-12-16T14:00:00.000Z",
          "--days",
          "1",
          "--platform",
          "x",
          "--history",
          tightHistoryPath,
          "--daily-cap",
          "1",
          "--strict",
          "--json",
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(strictFail.exitCode).toBe(1);

      // Invalid flag exits 2.
      const badFlag = Bun.spawnSync(
        [process.execPath, "run", "src/plan-cli.ts", "--unknown-flag"],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(badFlag.exitCode).toBe(2);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

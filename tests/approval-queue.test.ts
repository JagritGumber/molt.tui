import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { describe, expect, test } from "bun:test";

import {
  ApprovalTransitionError,
  canTransitionStatus,
  createApprovalDraft,
  expireStaleDrafts,
  filterApprovalQueue,
  loadApprovalQueue,
  resolveApprovalQueuePath,
  saveApprovalQueue,
  summarizeApprovalQueue,
  transitionApprovalDraft,
} from "../src/agents/approval-queue.ts";

describe("TS deterministic draft approval-queue state machine", () => {
  test("creates drafts with canonical UTC timestamps, content hash, and initial audit record", () => {
    const draft = createApprovalDraft({
      id: "draft-001",
      agent: "roboki",
      platform: "X",
      content: "Shipped deterministic approval queue with audit history.",
      priority: "high",
      tags: ["Release", "qa", "release"],
      ttlMs: 3_600_000,
      now: "2026-12-16T00:00:00.000Z",
    });

    expect(draft.status).toBe("pending");
    expect(draft.platform).toBe("x");
    expect(draft.tags).toEqual(["qa", "release"]);
    expect(draft.revision).toBe(1);
    expect(draft.createdAt).toBe("2026-12-16T00:00:00.000Z");
    expect(draft.expiresAt).toBe("2026-12-16T01:00:00.000Z");
    expect(draft.history).toHaveLength(1);
    expect(draft.history[0]!.fromStatus).toBeNull();
    expect(draft.history[0]!.toStatus).toBe("pending");
    expect(draft.history[0]!.contentHash).toHaveLength(16);
  });

  test("enforces valid transitions across pending, revised, approved, rejected, and expired", () => {
    expect(canTransitionStatus("pending", "approved")).toBe(true);
    expect(canTransitionStatus("rejected", "approved")).toBe(false);
    expect(canTransitionStatus("expired", "revised")).toBe(false);

    const d0 = createApprovalDraft({
      id: "draft-002",
      agent: "roboki",
      content: "Initial draft.",
      ttlMs: 24 * 3_600_000,
      now: "2026-12-16T00:00:00.000Z",
    });

    const d1 = transitionApprovalDraft(d0, {
      toStatus: "revised",
      actor: "editor",
      revisedContent: "Tighter draft with concrete numbers.",
      reason: "copy_edit",
      now: "2026-12-16T01:00:00.000Z",
    });
    expect(d1.status).toBe("revised");
    expect(d1.revision).toBe(2);
    expect(d1.history).toHaveLength(2);
    expect(d1.history[1]!.contentHash).not.toBe(d0.history[0]!.contentHash);

    const d2 = transitionApprovalDraft(d1, {
      toStatus: "approved",
      actor: "lead",
      reason: "lgtm",
      now: "2026-12-16T02:00:00.000Z",
    });
    expect(d2.status).toBe("approved");
    expect(d2.approvedAt).toBe("2026-12-16T02:00:00.000Z");

    const d3 = transitionApprovalDraft(d2, {
      toStatus: "rejected",
      actor: "lead",
      reason: "superseded",
      now: "2026-12-16T03:00:00.000Z",
    });
    expect(d3.status).toBe("rejected");
    expect(d3.rejectedAt).toBe("2026-12-16T03:00:00.000Z");

    // Rejected cannot jump directly to approved.
    expect(() =>
      transitionApprovalDraft(d3, {
        toStatus: "approved",
        actor: "lead",
        now: "2026-12-16T04:00:00.000Z",
      }),
    ).toThrow(ApprovalTransitionError);

    // Rejected can be reworked into a new revision.
    const d4 = transitionApprovalDraft(d3, {
      toStatus: "revised",
      actor: "editor",
      revisedContent: "Fresh reworked angle after feedback.",
      now: "2026-12-16T04:00:00.000Z",
    });
    expect(d4.status).toBe("revised");
    expect(d4.revision).toBe(3);
    expect(d4.rejectedAt).toBeNull();
  });

  test("blocks non-monotonic timestamps, missing revisedContent, and post-TTL approvals", () => {
    const draft = createApprovalDraft({
      id: "draft-ttl",
      agent: "roboki",
      content: "Expires in one hour.",
      ttlMs: 3_600_000,
      now: "2026-12-16T10:00:00.000Z",
    });

    expect(() =>
      transitionApprovalDraft(draft, {
        toStatus: "approved",
        actor: "lead",
        now: "2026-12-16T09:59:00.000Z",
      }),
    ).toThrow("precedes draft updatedAt");

    expect(() =>
      transitionApprovalDraft(draft, {
        toStatus: "revised",
        actor: "editor",
        revisedContent: "   ",
        now: "2026-12-16T10:15:00.000Z",
      }),
    ).toThrow("requires non-empty revisedContent");

    expect(() =>
      transitionApprovalDraft(draft, {
        toStatus: "approved",
        actor: "lead",
        now: "2026-12-16T11:00:00.000Z",
      }),
    ).toThrow("expired at");
  });

  test("sweeps stale drafts to expired and filters/sorts queue deterministically", () => {
    const a = createApprovalDraft({
      id: "d-a",
      agent: "roboki",
      platform: "x",
      content: "Rust benchmark thread",
      priority: "high",
      tags: ["rust", "perf"],
      ttlMs: 1_000,
      now: "2026-12-16T00:00:00.000Z",
    });
    const b = createApprovalDraft({
      id: "d-b",
      agent: "builder",
      platform: "moltbook",
      content: "TUI layout update",
      priority: "med",
      tags: ["tui", "perf"],
      ttlMs: 12 * 3_600_000,
      now: "2026-12-16T00:01:00.000Z",
    });
    const c = transitionApprovalDraft(
      createApprovalDraft({
        id: "d-c",
        agent: "roboki",
        platform: "x",
        content: "Approved launch post",
        priority: "low",
        tags: ["launch"],
        ttlMs: 48 * 3_600_000,
        now: "2026-12-16T00:02:00.000Z",
      }),
      {
        toStatus: "approved",
        actor: "lead",
        now: "2026-12-16T00:05:00.000Z",
      },
    );

    const swept = expireStaleDrafts([a, b, c], "2026-12-16T00:10:00.000Z");
    expect(swept.expiredIds).toEqual(["d-a"]);
    expect(swept.drafts[0]!.status).toBe("expired");
    expect(swept.drafts[0]!.expiredAt).toBe("2026-12-16T00:10:00.000Z");

    // Expired is strictly terminal.
    expect(() =>
      transitionApprovalDraft(swept.drafts[0]!, {
        toStatus: "pending",
        actor: "lead",
        now: "2026-12-16T00:11:00.000Z",
      }),
    ).toThrow(ApprovalTransitionError);

    const pendingOnly = filterApprovalQueue(swept.drafts, { status: "pending" });
    expect(pendingOnly.map((d) => d.id)).toEqual(["d-b"]);

    const tagAll = filterApprovalQueue(swept.drafts, { tags: ["tui", "perf"], tagMode: "all" });
    expect(tagAll.map((d) => d.id)).toEqual(["d-b"]);

    const expiringSoon = filterApprovalQueue(swept.drafts, {
      expiringWithinMs: 24 * 3_600_000,
      now: "2026-12-16T00:10:00.000Z",
    });
    expect(expiringSoon.map((d) => d.id)).toEqual(["d-b"]);

    const summary = summarizeApprovalQueue(swept.drafts, "2026-12-16T00:10:00.000Z");
    expect(summary.total).toBe(3);
    expect(summary.counts).toEqual({
      pending: 1,
      approved: 1,
      revised: 0,
      rejected: 0,
      expired: 1,
    });
    expect(summary.expiringSoon).toBe(1);
    expect(summary.oldestPendingAt).toBe("2026-12-16T00:01:00.000Z");
  });

  test("persists and reloads approval queue atomically and recovers from corrupt JSON", () => {
    const dir = mkdtempSync(join(tmpdir(), "moltui-approval-"));
    try {
      const draft = createApprovalDraft({
        id: "persist-1",
        agent: "roboki",
        content: "Persisted draft.",
        now: "2026-12-16T00:00:00.000Z",
      });
      const savedPath = saveApprovalQueue([draft], dir);
      expect(savedPath).toBe(resolveApprovalQueuePath(dir));

      const reloaded = loadApprovalQueue(dir);
      expect(reloaded).toHaveLength(1);
      expect(reloaded[0]!.id).toBe("persist-1");
      expect(reloaded[0]!.history).toHaveLength(1);

      writeFileSync(savedPath, "{corrupt json", "utf-8");
      expect(loadApprovalQueue(dir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

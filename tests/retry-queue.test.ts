import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  appendRetryQueueItem,
  computeBackoffDelayMs,
  createRetryItem,
  filterRetryItems,
  isRetryItemDue,
  loadRetryQueueFile,
  parseRetryQueueJsonl,
  pruneRetryItems,
  recordRetryFailure,
  recordRetrySuccess,
  replayDeadLetterBatch,
  replayDeadLetterItem,
  RetryQueueError,
  RetryQueueStore,
  serializeRetryItem,
  summarizeRetryQueue,
} from "../src/utils/retry-queue.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "moltui-retry-queue-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("computeBackoffDelayMs", () => {
  test("computes deterministic exponential backoff with cap", () => {
    const cfg = { baseDelayMs: 1_000, factor: 2, maxDelayMs: 5_000, jitterRatio: 0 };
    expect(computeBackoffDelayMs(1, cfg)).toBe(1_000);
    expect(computeBackoffDelayMs(2, cfg)).toBe(2_000);
    expect(computeBackoffDelayMs(3, cfg)).toBe(4_000);
    expect(computeBackoffDelayMs(4, cfg)).toBe(5_000);
    expect(computeBackoffDelayMs(8, cfg)).toBe(5_000);
  });

  test("applies reproducible hash-based jitter bounded by maxDelayMs", () => {
    const cfg = { baseDelayMs: 10_000, factor: 2, maxDelayMs: 60_000, jitterRatio: 0.25 };
    const a1 = computeBackoffDelayMs(1, cfg, "job-alpha");
    const a2 = computeBackoffDelayMs(1, cfg, "job-alpha");
    const b1 = computeBackoffDelayMs(1, cfg, "job-beta");
    expect(a1).toBe(a2);
    expect(a1).toBeGreaterThanOrEqual(10_000);
    expect(a1).toBeLessThanOrEqual(12_500);
    expect(b1).toBeGreaterThanOrEqual(10_000);
    expect(b1).toBeLessThanOrEqual(12_500);
    expect(a1).not.toBe(b1);
  });

  test("rejects invalid attempt or backoff settings", () => {
    expect(() => computeBackoffDelayMs(0)).toThrow(RetryQueueError);
    expect(() => computeBackoffDelayMs(1, { factor: 0.5 })).toThrow(RetryQueueError);
    expect(() => computeBackoffDelayMs(1, { jitterRatio: 1.5 })).toThrow(RetryQueueError);
  });
});

describe("retry lifecycle and max-attempts quarantine", () => {
  test("transitions pending -> retry -> dead_letter on maxAttempts", () => {
    const t0 = "2026-12-16T08:00:00.000Z";
    const item = createRetryItem({
      id: "post-101",
      kind: "post",
      platform: "x",
      agent: "roboki",
      payload: { text: "Deterministic queue test", draftId: "d-1" },
      tags: ["Urgent", "x", "urgent"],
      maxAttempts: 3,
      now: t0,
    });

    expect(item.status).toBe("pending");
    expect(item.tags).toEqual(["urgent", "x"]);
    expect(isRetryItemDue(item, t0)).toBe(true);

    const fail1 = recordRetryFailure(item, {
      message: "HTTP 503 upstream timeout",
      code: "HTTP_503",
      now: "2026-12-16T08:00:10.000Z",
      backoff: { baseDelayMs: 5_000, factor: 2, maxDelayMs: 60_000, jitterRatio: 0 },
    });
    expect(fail1.status).toBe("retry");
    expect(fail1.attempts).toBe(1);
    expect(fail1.nextAttemptAt).toBe("2026-12-16T08:00:15.000Z");
    expect(fail1.quarantinedAt).toBeNull();
    expect(isRetryItemDue(fail1, "2026-12-16T08:00:14.999Z")).toBe(false);
    expect(isRetryItemDue(fail1, "2026-12-16T08:00:15.000Z")).toBe(true);

    const fail2 = recordRetryFailure(fail1, {
      message: "HTTP 429 rate limited",
      code: "HTTP_429",
      retryAfterMs: 12_000,
      now: "2026-12-16T08:00:20.000Z",
      backoff: { baseDelayMs: 5_000, factor: 2, maxDelayMs: 60_000, jitterRatio: 0 },
    });
    expect(fail2.status).toBe("retry");
    expect(fail2.attempts).toBe(2);
    expect(fail2.nextAttemptAt).toBe("2026-12-16T08:00:32.000Z");

    const fail3 = recordRetryFailure(fail2, {
      message: "HTTP 502 bad gateway",
      code: "HTTP_502",
      now: "2026-12-16T08:00:35.000Z",
      backoff: { baseDelayMs: 5_000, factor: 2, maxDelayMs: 60_000, jitterRatio: 0 },
    });
    expect(fail3.status).toBe("dead_letter");
    expect(fail3.attempts).toBe(3);
    expect(fail3.nextAttemptAt).toBeNull();
    expect(fail3.quarantinedAt).toBe("2026-12-16T08:00:35.000Z");
    expect(fail3.lastErrorCode).toBe("HTTP_502");
    expect(fail3.errors).toHaveLength(3);
    expect(isRetryItemDue(fail3, "2026-12-16T09:00:00.000Z")).toBe(false);
  });

  test("immediately quarantines non-retryable failures before maxAttempts", () => {
    const item = createRetryItem({
      id: "post-400",
      kind: "post",
      maxAttempts: 5,
      now: "2026-12-16T08:00:00.000Z",
    });

    const failed = recordRetryFailure(item, {
      message: "HTTP 400 invalid payload",
      code: "HTTP_400",
      retryable: false,
      now: "2026-12-16T08:00:01.000Z",
    });

    expect(failed.status).toBe("dead_letter");
    expect(failed.attempts).toBe(1);
    expect(failed.quarantinedAt).toBe("2026-12-16T08:00:01.000Z");
    expect(failed.errors[0]?.retryable).toBe(false);
  });

  test("replays dead-letter items cleanly and preserves error history by default", () => {
    const item = createRetryItem({
      id: "job-replay",
      kind: "reply",
      maxAttempts: 1,
      now: "2026-12-16T08:00:00.000Z",
    });
    const dead = recordRetryFailure(item, {
      message: "Connection reset",
      code: "ECONNRESET",
      now: "2026-12-16T08:01:00.000Z",
    });
    expect(dead.status).toBe("dead_letter");

    const replayed = replayDeadLetterItem(dead, {
      now: "2026-12-16T08:10:00.000Z",
      maxAttempts: 3,
    });
    expect(replayed.status).toBe("pending");
    expect(replayed.attempts).toBe(0);
    expect(replayed.maxAttempts).toBe(3);
    expect(replayed.replayedCount).toBe(1);
    expect(replayed.quarantinedAt).toBeNull();
    expect(replayed.nextAttemptAt).toBe("2026-12-16T08:10:00.000Z");
    expect(replayed.errors).toHaveLength(1);

    const done = recordRetrySuccess(replayed, { now: "2026-12-16T08:10:05.000Z" });
    expect(done.status).toBe("succeeded");
    expect(done.attempts).toBe(1);
    expect(done.succeededAt).toBe("2026-12-16T08:10:05.000Z");
  });

  test("blocks invalid transitions on dead_letter and succeeded items", () => {
    const item = createRetryItem({
      id: "job-guard",
      kind: "post",
      now: "2026-12-16T08:00:00.000Z",
    });
    expect(() => replayDeadLetterItem(item)).toThrow(RetryQueueError);

    const done = recordRetrySuccess(item, { now: "2026-12-16T08:01:00.000Z" });
    expect(() => recordRetryFailure(done, { message: "late failure" })).toThrow(RetryQueueError);
  });
});

describe("JSONL persistence, filtering, batch replay, pruning, and store", () => {
  test("parses JSONL with corrupt-line tolerance and duplicate-id folding", () => {
    const base = createRetryItem({
      id: "item-1",
      kind: "post",
      platform: "moltbook",
      payload: { b: 2, a: 1 },
      now: "2026-12-16T08:00:00.000Z",
    });
    const updated = recordRetryFailure(base, {
      message: "Timeout",
      code: "ETIMEDOUT",
      now: "2026-12-16T08:00:30.000Z",
    });

    const jsonl = [
      serializeRetryItem(base),
      "{not valid json",
      JSON.stringify({ id: "bad-status", kind: "post", status: "unknown" }),
      serializeRetryItem(updated),
      "",
    ].join("\n");

    const parsed = parseRetryQueueJsonl(jsonl);
    expect(parsed.totalLines).toBe(4);
    expect(parsed.corruptLines).toEqual([2, 3]);
    expect(parsed.duplicateIdsCollapsed).toBe(1);
    expect(parsed.items).toHaveLength(1);
    expect(parsed.items[0]?.status).toBe("retry");
    expect(parsed.items[0]?.attempts).toBe(1);
    // Canonical sorted JSON keys in payload
    expect(serializeRetryItem(base)).toContain('"payload":{"a":1,"b":2}');
  });

  test("RetryQueueStore supports enqueue, processDue, replay dryRun, prune, and summary", async () => {
    const dir = makeTempDir();
    const filePath = join(dir, "retry-queue.jsonl");
    let currentTime = "2026-12-16T08:00:00.000Z";

    const store = new RetryQueueStore(filePath, {
      defaultMaxAttempts: 2,
      backoff: { baseDelayMs: 10_000, factor: 2, maxDelayMs: 60_000, jitterRatio: 0 },
      now: () => currentTime,
    });

    store.enqueue({
      id: "a-ok",
      kind: "post",
      platform: "x",
      agent: "roboki",
      payload: { text: "hello" },
      tags: ["launch"],
    });
    store.enqueue({
      id: "b-flaky",
      kind: "reply",
      platform: "x",
      agent: "roboki",
      payload: { text: "retry me" },
      tags: ["reply"],
    });
    store.enqueue({
      id: "c-fatal",
      kind: "webhook",
      platform: "bluesky",
      agent: "sync",
      payload: { target: "hook-1" },
    });

    // Run pass 1 at 08:00:00
    const pass1 = await store.processDue((item) => {
      if (item.id === "b-flaky") {
        const err = Object.assign(new Error("Temporary 503"), { code: "HTTP_503", retryable: true });
        throw err;
      }
      if (item.id === "c-fatal") {
        const err = Object.assign(new Error("Permanent 400"), { code: "HTTP_400", retryable: false });
        throw err;
      }
    });

    expect(pass1.processed).toBe(3);
    expect(pass1.succeededIds).toEqual(["a-ok"]);
    expect(pass1.retriedIds).toEqual(["b-flaky"]);
    expect(pass1.quarantinedIds).toEqual(["c-fatal"]);

    // Advance 15 seconds: b-flaky is due and fails again -> quarantined
    currentTime = "2026-12-16T08:00:15.000Z";
    const pass2 = await store.processDue(() => {
      const err = Object.assign(new Error("Still 503"), { code: "HTTP_503" });
      throw err;
    });
    expect(pass2.processed).toBe(1);
    expect(pass2.quarantinedIds).toEqual(["b-flaky"]);

    const summary = store.summarize(currentTime);
    expect(summary.total).toBe(3);
    expect(summary.counts).toEqual({
      pending: 0,
      retry: 0,
      dead_letter: 2,
      succeeded: 1,
    });
    expect(summary.byErrorCode).toEqual({ HTTP_400: 1, HTTP_503: 1 });
    expect(summary.oldestDeadLetterAt).toBe("2026-12-16T08:00:00.000Z");

    // Dry-run replay leaves disk unchanged
    const dryReplay = store.replayDeadLetter(
      { platform: "x" },
      { dryRun: true, now: "2026-12-16T08:05:00.000Z" },
    );
    expect(dryReplay.dryRun).toBe(true);
    expect(dryReplay.replayedIds).toEqual(["b-flaky"]);
    expect(store.get("b-flaky")?.status).toBe("dead_letter");

    // Real replay resets b-flaky to pending
    const realReplay = store.replayDeadLetter(
      { platform: "x" },
      { dryRun: false, now: "2026-12-16T08:05:00.000Z" },
    );
    expect(realReplay.replayedIds).toEqual(["b-flaky"]);
    expect(store.get("b-flaky")?.status).toBe("pending");
    expect(store.get("b-flaky")?.replayedCount).toBe(1);

    // Prune dead_letter items older than 60s at 08:05:00 -> removes c-fatal (quarantined 08:00:00)
    const dryPrune = store.prune({
      statuses: ["dead_letter"],
      olderThanMs: 60_000,
      now: "2026-12-16T08:05:00.000Z",
      dryRun: true,
    });
    expect(dryPrune.prunedIds).toEqual(["c-fatal"]);
    expect(store.get("c-fatal")).not.toBeNull();

    const realPrune = store.prune({
      statuses: ["dead_letter"],
      olderThanMs: 60_000,
      now: "2026-12-16T08:05:00.000Z",
    });
    expect(realPrune.prunedIds).toEqual(["c-fatal"]);
    expect(store.get("c-fatal")).toBeNull();

    // Verify clean JSONL file on disk and append helper
    const extra = createRetryItem({
      id: "d-appended",
      kind: "sync",
      now: "2026-12-16T08:06:00.000Z",
    });
    appendRetryQueueItem(filePath, extra);
    const reloaded = loadRetryQueueFile(filePath);
    expect(reloaded.exists).toBe(true);
    expect(reloaded.corruptLines).toEqual([]);
    expect(reloaded.items.map((entry) => entry.id)).toEqual(["a-ok", "b-flaky", "d-appended"]);

    const rawDisk = readFileSync(filePath, "utf-8");
    expect(rawDisk.trim().split("\n")).toHaveLength(3);
  });

  test("filterRetryItems, replayDeadLetterBatch, and pruneRetryItems handle edge filters", () => {
    const i1 = recordRetryFailure(
      createRetryItem({
        id: "dlq-1",
        kind: "post",
        platform: "x",
        agent: "alpha",
        tags: ["news", "priority"],
        maxAttempts: 1,
        now: "2026-12-16T01:00:00.000Z",
      }),
      { message: "Rate limit burst", code: "HTTP_429", now: "2026-12-16T01:05:00.000Z" },
    );
    const i2 = recordRetryFailure(
      createRetryItem({
        id: "dlq-2",
        kind: "reply",
        platform: "moltbook",
        agent: "beta",
        tags: ["community"],
        maxAttempts: 1,
        now: "2026-12-16T02:00:00.000Z",
      }),
      { message: "Gateway timeout", code: "HTTP_504", now: "2026-12-16T02:05:00.000Z" },
    );

    const bySearch = filterRetryItems([i1, i2], { search: "gateway" });
    expect(bySearch.map((x) => x.id)).toEqual(["dlq-2"]);

    const byTagAny = filterRetryItems([i1, i2], { tags: ["community", "other"], tagMode: "any" });
    expect(byTagAny.map((x) => x.id)).toEqual(["dlq-2"]);

    const batch = replayDeadLetterBatch(
      [i1, i2],
      { errorCode: "HTTP_429" },
      { now: "2026-12-16T03:00:00.000Z", resetAttempts: false },
    );
    expect(batch.replayedIds).toEqual(["dlq-1"]);
    const replayedItem = batch.replayed[0]!;
    expect(replayedItem.attempts).toBe(1);
    expect(replayedItem.maxAttempts).toBe(2);

    const pruned = pruneRetryItems([i1, i2], {
      before: "2026-12-16T01:30:00.000Z",
    });
    expect(pruned.prunedIds).toEqual(["dlq-1"]);
    expect(pruned.kept.map((x) => x.id)).toEqual(["dlq-2"]);

    const summary = summarizeRetryQueue([i1, i2], "2026-12-16T03:00:00.000Z");
    expect(summary.total).toBe(2);
    expect(summary.counts.dead_letter).toBe(2);
    expect(summary.dueNow).toBe(0);

    // Missing file loads cleanly as empty
    const missing = loadRetryQueueFile(join(makeTempDir(), "does-not-exist.jsonl"));
    expect(missing.exists).toBe(false);
    expect(missing.items).toEqual([]);

    // Empty file parses cleanly
    const emptyPath = join(makeTempDir(), "empty.jsonl");
    writeFileSync(emptyPath, "", "utf-8");
    expect(loadRetryQueueFile(emptyPath).items).toEqual([]);
  });
});

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  formatDlqListText,
  formatDlqPruneText,
  formatDlqReplayText,
  formatDlqSummaryText,
  runDlqList,
  runDlqPrune,
  runDlqReplay,
  runDlqSummary,
} from "../src/utils/dlq.ts";
import { RetryQueueStore } from "../src/utils/retry-queue.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "moltui-dlq-cli-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function seedQueue(homeDir: string): string {
  const filePath = join(homeDir, "retry-queue.jsonl");
  const store = new RetryQueueStore(filePath, {
    defaultMaxAttempts: 1,
    now: () => "2026-12-16T08:00:00.000Z",
  });

  store.enqueue({
    id: "dlq-x-1",
    kind: "post",
    platform: "x",
    agent: "roboki",
    payload: { text: "Launch post" },
    tags: ["launch"],
    now: "2026-12-16T01:00:00.000Z",
  });
  store.markFailure("dlq-x-1", {
    message: "HTTP 429 rate limited",
    code: "HTTP_429",
    now: "2026-12-16T01:05:00.000Z",
  });

  store.enqueue({
    id: "dlq-mb-2",
    kind: "reply",
    platform: "moltbook",
    agent: "helper",
    payload: { text: "Community reply" },
    tags: ["community"],
    now: "2026-12-16T06:00:00.000Z",
  });
  store.markFailure("dlq-mb-2", {
    message: "HTTP 503 upstream timeout",
    code: "HTTP_503",
    now: "2026-12-16T06:05:00.000Z",
  });

  store.enqueue({
    id: "ok-3",
    kind: "post",
    platform: "bluesky",
    agent: "roboki",
    payload: { text: "Already delivered" },
    now: "2026-12-16T07:00:00.000Z",
  });
  store.markSuccess("ok-3", { now: "2026-12-16T07:01:00.000Z" });

  return filePath;
}

function runCli(args: string[]) {
  const proc = Bun.spawnSync([process.execPath, "run", "src/dlq-cli.ts", ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: proc.exitCode,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
  };
}

describe("molt-dlq library helpers", () => {
  test("lists, summarizes, dry-run replays, replays, and prunes cleanly", () => {
    const home = makeTempDir();
    const filePath = seedQueue(home);

    const listed = runDlqList({ homeDir: home, nowIso: "2026-12-16T08:00:00.000Z" });
    expect(listed.ok).toBe(false);
    expect(listed.matchedCount).toBe(2);
    expect(listed.items.map((x) => x.id)).toEqual(["dlq-x-1", "dlq-mb-2"]);
    expect(formatDlqListText(listed)).toContain("dlq-x-1");

    const filtered = runDlqList({
      filePath,
      platform: "x",
      errorCode: "HTTP_429",
      nowIso: "2026-12-16T08:00:00.000Z",
    });
    expect(filtered.items.map((x) => x.id)).toEqual(["dlq-x-1"]);

    const summary = runDlqSummary({ homeDir: home, nowIso: "2026-12-16T08:00:00.000Z" });
    expect(summary.summary.counts.dead_letter).toBe(2);
    expect(summary.summary.counts.succeeded).toBe(1);
    expect(formatDlqSummaryText(summary)).toContain("HTTP_429=1");

    // Dry-run replay previews without mutating disk
    const dryReplay = runDlqReplay({
      homeDir: home,
      platform: "x",
      dryRun: true,
      maxAttempts: 4,
      nowIso: "2026-12-16T08:00:00.000Z",
    });
    expect(dryReplay.dryRun).toBe(true);
    expect(dryReplay.replayedIds).toEqual(["dlq-x-1"]);
    expect(dryReplay.summaryAfter.counts.pending).toBe(1);
    expect(formatDlqReplayText(dryReplay)).toContain("DRY-RUN");
    // Still quarantined on disk
    expect(runDlqSummary({ homeDir: home }).summary.counts.dead_letter).toBe(2);

    // Apply replay
    const appliedReplay = runDlqReplay({
      homeDir: home,
      platform: "x",
      dryRun: false,
      maxAttempts: 4,
      nowIso: "2026-12-16T08:00:00.000Z",
    });
    expect(appliedReplay.replayedIds).toEqual(["dlq-x-1"]);
    expect(runDlqSummary({ homeDir: home }).summary.counts.pending).toBe(1);
    expect(runDlqSummary({ homeDir: home }).summary.counts.dead_letter).toBe(1);

    // Dry-run prune leaves disk intact
    const dryPrune = runDlqPrune({
      homeDir: home,
      olderThanHours: 1,
      nowIso: "2026-12-16T08:00:00.000Z",
      dryRun: true,
    });
    expect(dryPrune.prunedIds).toEqual(["dlq-mb-2"]);
    expect(formatDlqPruneText(dryPrune)).toContain("DRY-RUN");
    expect(runDlqSummary({ homeDir: home }).summary.counts.dead_letter).toBe(1);

    // Apply prune
    const realPrune = runDlqPrune({
      homeDir: home,
      olderThanHours: 1,
      nowIso: "2026-12-16T08:00:00.000Z",
      dryRun: false,
    });
    expect(realPrune.prunedIds).toEqual(["dlq-mb-2"]);
    expect(realPrune.keptCount).toBe(2);
    expect(runDlqSummary({ homeDir: home }).summary.counts.dead_letter).toBe(0);
  });
});

describe("molt-dlq CLI subprocess", () => {
  test("supports --help, --json, filtering, --dry-run replay, prune, and --strict exit codes", () => {
    const help = runCli(["--help"]);
    expect(help.exitCode).toBe(0);
    expect(help.stdout).toContain("molt-dlq - offline dead-letter queue inspector");

    const home = makeTempDir();
    seedQueue(home);

    // Empty workspace passes --strict cleanly
    const cleanHome = makeTempDir();
    const cleanList = runCli(["list", "--home", cleanHome, "--strict", "--json"]);
    expect(cleanList.exitCode).toBe(0);
    const cleanJson = JSON.parse(cleanList.stdout);
    expect(cleanJson.ok).toBe(true);
    expect(cleanJson.matchedCount).toBe(0);

    // Seeded workspace fails --strict with exit code 1
    const strictList = runCli(["list", "--home", home, "--strict", "--json"]);
    expect(strictList.exitCode).toBe(1);
    const strictJson = JSON.parse(strictList.stdout);
    expect(strictJson.matchedCount).toBe(2);

    // Filter by --error-code and --platform
    const filtered = runCli([
      "list",
      "--home",
      home,
      "--platform",
      "moltbook",
      "--error-code",
      "HTTP_503",
      "--json",
    ]);
    expect(filtered.exitCode).toBe(0);
    expect(JSON.parse(filtered.stdout).items.map((x: { id: string }) => x.id)).toEqual([
      "dlq-mb-2",
    ]);

    // Dry-run replay via CLI
    const dryReplay = runCli([
      "replay",
      "--home",
      home,
      "--id",
      "dlq-x-1",
      "--dry-run",
      "--now",
      "2026-12-16T08:00:00.000Z",
      "--json",
    ]);
    expect(dryReplay.exitCode).toBe(0);
    const dryReplayJson = JSON.parse(dryReplay.stdout);
    expect(dryReplayJson.dryRun).toBe(true);
    expect(dryReplayJson.replayedIds).toEqual(["dlq-x-1"]);

    // Real replay + prune clears dead-letter backlog -> summary --strict exits 0
    const replayAll = runCli([
      "replay",
      "--home",
      home,
      "--id",
      "dlq-x-1",
      "--now",
      "2026-12-16T08:00:00.000Z",
      "--json",
    ]);
    expect(replayAll.exitCode).toBe(0);

    const pruneRest = runCli([
      "prune",
      "--home",
      home,
      "--before",
      "2026-12-16T07:00:00.000Z",
      "--json",
    ]);
    expect(pruneRest.exitCode).toBe(0);
    expect(JSON.parse(pruneRest.stdout).prunedIds).toEqual(["dlq-mb-2"]);

    const summaryAfter = runCli(["summary", "--home", home, "--strict", "--json"]);
    expect(summaryAfter.exitCode).toBe(0);
    expect(JSON.parse(summaryAfter.stdout).ok).toBe(true);

    // Invalid flag exits 2
    const bad = runCli(["list", "--bogus-flag"]);
    expect(bad.exitCode).toBe(2);
  });
});

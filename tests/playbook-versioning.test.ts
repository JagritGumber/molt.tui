import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { addLearning, getLearnings } from "../src/agents/learnings.ts";
import {
  computePlaybookChecksum,
  createPlaybookSnapshot,
  diffPlaybookSnapshots,
  diffPlaybooks,
  formatPlaybookDiff,
  getPlaybookSnapshot,
  getPlaybookSnapshotsDir,
  listPlaybookSnapshots,
  rollbackPlaybook,
  verifyPlaybookSnapshot,
} from "../src/agents/playbook-versioning.ts";
import { loadPlaybook, savePlaybook } from "../src/agents/twitter-playbook.ts";
import { recordMetrics, trackTweet, updatePatternWeights } from "../src/agents/twitter-rl.ts";

let tempHome: string;
let prevHome: string | undefined;

beforeEach(() => {
  prevHome = process.env.MOLTUI_HOME;
  tempHome = mkdtempSync(join(tmpdir(), "moltui-pb-ver-test-"));
  process.env.MOLTUI_HOME = tempHome;
});

afterEach(() => {
  if (prevHome === undefined) {
    delete process.env.MOLTUI_HOME;
  } else {
    process.env.MOLTUI_HOME = prevHome;
  }
  rmSync(tempHome, { recursive: true, force: true });
});

describe("TS playbook snapshots, diffing, and safe rollback", () => {
  test("creates versioned snapshots with deterministic checksums and structured diffs", () => {
    const fixedNow = () => new Date("2026-01-15T12:00:00.000Z");
    const pb1 = loadPlaybook();
    const s1 = createPlaybookSnapshot({ reason: "baseline", playbook: pb1, now: fixedNow });

    expect(s1.version).toBe(1);
    expect(s1.checksum).toMatch(/^[a-f0-9]{64}$/);
    expect(s1.checksum).toBe(computePlaybookChecksum(pb1));
    expect(verifyPlaybookSnapshot(s1).ok).toBe(true);

    // Mutate playbook: change a weight, add a rule, add a new pattern, remove an avoid item.
    const pb2 = loadPlaybook();
    pb2.patterns[0]!.avgEngagement = 6.5;
    pb2.patterns.push({
      name: "benchmark-drop",
      template: "[Benchmark result]",
      example: "cut latency from 900ms to 120ms",
      avgEngagement: 9.2,
      bestFor: ["perf"],
    });
    pb2.rules.push("Include concrete latency numbers");
    pb2.avoid.pop();
    savePlaybook(pb2);

    const s2 = createPlaybookSnapshot({ reason: "experiment-1", playbook: pb2, now: fixedNow });
    expect(s2.version).toBe(2);
    expect(s2.checksum).not.toBe(s1.checksum);
    expect(listPlaybookSnapshots().map((s) => s.version)).toEqual([1, 2]);

    const diff = diffPlaybookSnapshots(1, 2);
    expect(diff).not.toBeNull();
    expect(diff!.hasChanges).toBe(true);
    expect(diff!.patternsAdded).toEqual(["benchmark-drop"]);
    expect(diff!.patternsChanged).toHaveLength(1);
    expect(diff!.patternsChanged[0]!.key).toBe(pb1.patterns[0]!.name);
    expect(diff!.rulesAdded).toEqual(["Include concrete latency numbers"]);
    expect(diff!.avoidRemoved).toHaveLength(1);

    const formatted = formatPlaybookDiff(diff!);
    expect(formatted).toContain("Playbook diff v1 -> v2");
    expect(formatted).toContain("+ pattern benchmark-drop");
    expect(formatted).toContain("+ rule: Include concrete latency numbers");
    expect(formatted).not.toContain("\u2014");

    // Self-diff reports no changes.
    expect(diffPlaybooks(pb1, pb1).hasChanges).toBe(false);
  });

  test("rolls back safely with automatic pre-rollback backup and optional learnings restoration", () => {
    addLearning("roboki", { type: "avoid", lesson: "Never use hashtags", strength: 5 });
    const s1 = createPlaybookSnapshot({
      reason: "v1-safe",
      includeLearningsAgentIds: ["roboki"],
      now: () => new Date("2026-01-15T10:00:00.000Z"),
    });

    // Mutate both playbook and learnings.
    const pb = loadPlaybook();
    const originalWeight = pb.patterns[0]!.avgEngagement;
    pb.patterns[0]!.avgEngagement = 2.0;
    savePlaybook(pb);
    addLearning("roboki", { type: "prefer", lesson: "Bad noisy lesson", strength: 2 });
    expect(getLearnings("roboki")).toHaveLength(2);

    const result = rollbackPlaybook(s1.version, {
      backupCurrent: true,
      restoreLearnings: true,
      now: () => new Date("2026-01-15T11:00:00.000Z"),
    });
    expect(result.ok).toBe(true);
    expect(result.restoredVersion).toBe(1);
    expect(result.backupSnapshot?.version).toBe(2);
    expect(result.diff?.hasChanges).toBe(true);

    expect(loadPlaybook().patterns[0]!.avgEngagement).toBe(originalWeight);
    expect(getLearnings("roboki")).toHaveLength(1);
    expect(getLearnings("roboki")[0]!.lesson).toBe("Never use hashtags");
  });

  test("refuses rollback when snapshot checksum is tampered or missing", () => {
    const s1 = createPlaybookSnapshot({ reason: "tamper-test" });
    const dir = getPlaybookSnapshotsDir();
    const snapFile = readdirSync(dir).find((f) => f.endsWith(".json"))!;
    const fullPath = join(dir, snapFile);
    const parsed = JSON.parse(readFileSync(fullPath, "utf-8"));
    parsed.playbook.patterns[0].avgEngagement = 999;
    writeFileSync(fullPath, JSON.stringify(parsed, null, 2));

    expect(getPlaybookSnapshot(s1.version)).toBeNull();
    const res = rollbackPlaybook(s1.version);
    expect(res.ok).toBe(false);
    expect(res.error).toContain("checksum mismatch");

    const missing = rollbackPlaybook(999);
    expect(missing.ok).toBe(false);
    expect(missing.error).toContain("not found");
  });

  test("prunes oldest snapshots beyond maxSnapshots while preserving monotonic version numbers", () => {
    for (let i = 0; i < 4; i++) {
      const pb = loadPlaybook();
      pb.patterns[0]!.avgEngagement = 5 + i;
      savePlaybook(pb);
      createPlaybookSnapshot({ reason: `step-${i}`, maxSnapshots: 2 });
    }
    const snaps = listPlaybookSnapshots();
    expect(snaps.map((s) => s.version)).toEqual([3, 4]);
  });

  test("updatePatternWeights captures an automatic reversible pre-update snapshot", () => {
    const oldTime = Date.now() - 25 * 60 * 60 * 1000;
    trackTweet("t1", "bold-claim", "take 1", oldTime);
    trackTweet("t2", "bold-claim", "take 2", oldTime);
    trackTweet("t3", "discovery", "quiet", oldTime);
    recordMetrics("t1", 60, 12, 10);
    recordMetrics("t2", 50, 10, 8);
    recordMetrics("t3", 1, 0, 0);

    const beforeWeight = loadPlaybook().patterns.find((p) => p.name === "discovery")!.avgEngagement;
    const res = updatePatternWeights();
    expect(res.updated).toBeGreaterThan(0);
    expect(res.snapshotVersion).toBe(1);

    const afterWeight = loadPlaybook().patterns.find((p) => p.name === "discovery")!.avgEngagement;
    expect(afterWeight).toBeLessThan(beforeWeight);

    const rb = rollbackPlaybook(res.snapshotVersion!, { backupCurrent: false });
    expect(rb.ok).toBe(true);
    expect(loadPlaybook().patterns.find((p) => p.name === "discovery")!.avgEngagement).toBe(beforeWeight);
  });
});

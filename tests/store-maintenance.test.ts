import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { SessionRecorder, loadSessionTranscript } from "../src/agents/session-recorder.ts";
import { runDoctor, type DoctorReport } from "../src/utils/doctor.ts";
import {
  compactHomeStores,
  compactJsonlFile,
  inspectJsonlFile,
  inspectStoreSizes,
  recoverQuarantinedRecords,
  type HomeCompactionReport,
} from "../src/utils/store-maintenance.ts";

let tempHome: string;
let prevHome: string | undefined;

beforeEach(() => {
  prevHome = process.env.MOLTUI_HOME;
  tempHome = mkdtempSync(join(tmpdir(), "moltui-compact-test-"));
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

function runDoctorCli(args: string[]) {
  const proc = Bun.spawnSync({
    cmd: [process.execPath, "run", "src/doctor-cli.ts", ...args],
    env: { ...process.env, MOLTUI_HOME: tempHome, TERM: "xterm-256color" },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: proc.exitCode,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
  };
}

describe("JSONL compaction, corrupt-record quarantine, and doctor integration", () => {
  test("compacts session JSONL deterministically, quarantines corrupt lines, and recovers records", () => {
    let clockMs = Date.UTC(2026, 6, 1, 10, 0, 0);
    const rec = new SessionRecorder({
      sessionId: "run-compact",
      clock: () => {
        clockMs += 1000;
        return clockMs;
      },
    });
    rec.record("agent_action", "roboki", "event one", { step: 1 });
    rec.record("agent_action", "roboki", "event two", { step: 2 });
    rec.record("agent_action", "roboki", "event three", { step: 3 });

    const sessionsDir = join(tempHome, "sessions");
    mkdirSync(sessionsDir, { recursive: true });
    const sessionPath = join(sessionsDir, "run-compact.jsonl");

    // Inject duplicate seq=2 line, broken JSON, and invalid schema record
    const validLines = rec.toJsonl().trimEnd().split("\n");
    const dirtyContent = [
      validLines[0]!,
      "{corrupt json without closing brace",
      validLines[1]!,
      validLines[1]!, // duplicate seq
      JSON.stringify({ seq: -5, ts: "2026-07-01T00:00:00.000Z", sessionId: "run-compact", kind: "note", actor: "x", summary: "bad seq" }),
      validLines[2]!,
    ].join("\n") + "\n";
    writeFileSync(sessionPath, dirtyContent, "utf-8");

    const inspection = inspectJsonlFile(sessionPath, { schema: "session" });
    expect(inspection.totalLines).toBe(6);
    expect(inspection.validRecords).toBe(4);
    expect(inspection.corruptLines).toBe(2);
    expect(inspection.duplicateRecords).toBe(1);

    // Dry run must not mutate original or create quarantine files
    const quarantineDir = join(tempHome, "quarantine");
    const dry = compactJsonlFile(sessionPath, {
      schema: "session",
      quarantineDir,
      dryRun: true,
      now: () => new Date("2026-07-01T12:00:00.000Z"),
    });
    expect(dry.dryRun).toBe(true);
    expect(dry.modified).toBe(true);
    expect(dry.quarantinedRecords).toBe(2);
    expect(dry.deduplicatedRecords).toBe(1);
    expect(dry.retainedRecords).toBe(3);
    expect(readFileSync(sessionPath, "utf-8")).toBe(dirtyContent);
    expect(existsSync(quarantineDir)).toBe(false);

    // Apply compaction
    const applied = compactJsonlFile(sessionPath, {
      schema: "session",
      quarantineDir,
      now: () => new Date("2026-07-01T12:00:00.000Z"),
    });
    expect(applied.dryRun).toBe(false);
    expect(applied.modified).toBe(true);
    expect(applied.retainedRecords).toBe(3);
    expect(applied.quarantinedRecords).toBe(2);
    expect(applied.quarantinePath).not.toBeNull();

    // Reload compacted session cleanly with 0 skipped lines
    const reloaded = loadSessionTranscript(sessionPath);
    expect(reloaded.skippedLines).toBe(0);
    expect(reloaded.events.map((e) => e.seq)).toEqual([1, 2, 3]);

    // Recover quarantined records deterministically
    const recovered = recoverQuarantinedRecords(applied.quarantinePath!);
    expect(recovered.unreadableLines).toBe(0);
    expect(recovered.records).toHaveLength(2);
    expect(recovered.records[0]!.lineNumber).toBe(2);
    expect(recovered.records[0]!.raw).toBe("{corrupt json without closing brace");
    expect(recovered.records[1]!.lineNumber).toBe(5);
    expect(recovered.records[1]!.reason).toContain("invalid seq");

    // Second compaction pass is a no-op (deterministic idempotency)
    const second = compactJsonlFile(sessionPath, { schema: "session", quarantineDir });
    expect(second.modified).toBe(false);
    expect(second.quarantinedRecords).toBe(0);
    expect(second.retainedRecords).toBe(3);
  });

  test("enforces maxRecords and maxBytes tail retention on generic and session JSONL stores", () => {
    const genericPath = join(tempHome, "events.jsonl");
    const lines = [1, 2, 3, 4, 5].map((n) => JSON.stringify({ id: n, note: `entry-${n}` }));
    writeFileSync(genericPath, lines.join("\n") + "\n", "utf-8");

    const byCount = compactJsonlFile(genericPath, { schema: "generic", maxRecords: 3 });
    expect(byCount.retainedRecords).toBe(3);
    expect(byCount.droppedByCompaction).toBe(2);
    const remaining = readFileSync(genericPath, "utf-8").trim().split("\n").map((l) => JSON.parse(l).id);
    expect(remaining).toEqual([3, 4, 5]);

    const singleLineBytes = Buffer.byteLength(JSON.stringify({ id: 5, note: "entry-5" }) + "\n", "utf-8");
    const byBytes = compactJsonlFile(genericPath, {
      schema: "generic",
      maxBytes: singleLineBytes * 2 + 2,
    });
    expect(byBytes.retainedRecords).toBe(2);
    expect(byBytes.compactedBytes).toBeLessThanOrEqual(singleLineBytes * 2 + 2);
    const tail = readFileSync(genericPath, "utf-8").trim().split("\n").map((l) => JSON.parse(l).id);
    expect(tail).toEqual([4, 5]);
  });

  test("reports store size limits and quarantine backlog in doctor and recovers via CLI --compact", () => {
    const sessionsDir = join(tempHome, "sessions");
    mkdirSync(sessionsDir, { recursive: true });

    let clockMs = Date.UTC(2026, 6, 1, 10, 0, 0);
    const rec = new SessionRecorder({
      sessionId: "large-run",
      clock: () => {
        clockMs += 1000;
        return clockMs;
      },
    });
    for (let i = 0; i < 6; i++) {
      rec.record("note", "tester", `payload-${i}`, { body: "x".repeat(80) });
    }
    const sessionPath = join(sessionsDir, "large-run.jsonl");
    writeFileSync(sessionPath, rec.toJsonl() + "corrupt-tail-line\n", "utf-8");
    writeFileSync(join(tempHome, "stale.json.tmp"), "partial", "utf-8");

    // Custom tight size limits trigger fail in runDoctor
    const sizeSummary = inspectStoreSizes(tempHome, { warnFileBytes: 100, maxFileBytes: 400 });
    expect(sizeSummary.totalStatus).toBe("fail");
    expect(sizeSummary.oversizedFiles.length).toBeGreaterThanOrEqual(1);

    const beforeDoctor = runDoctor({
      homeDir: tempHome,
      env: { MOLTUI_HOME: tempHome, TERM: "xterm-256color" },
      checkBinary: () => true,
      storageLimits: { warnFileBytes: 100, maxFileBytes: 400 },
    });
    const beforeById = new Map(beforeDoctor.checks.map((c) => [c.id, c]));
    expect(beforeById.get("storage.sessions")?.status).toBe("fail");
    expect(beforeById.get("storage.store_sizes")?.status).toBe("fail");
    expect(beforeById.get("storage.orphan_tmp")?.status).toBe("warn");

    // CLI --compact --dry-run reports preview without mutating disk
    const dryCli = runDoctorCli(["--compact", "--dry-run", "--json", "--max-records", "3", "--home", tempHome]);
    expect(dryCli.exitCode).toBe(1); // still corrupt because dry-run did not modify disk
    const dryPayload = JSON.parse(dryCli.stdout) as { compaction: HomeCompactionReport; report: DoctorReport };
    expect(dryPayload.compaction.dryRun).toBe(true);
    expect(dryPayload.compaction.totalQuarantinedRecords).toBe(1);
    expect(dryPayload.compaction.removedOrphanTmps).toHaveLength(1);
    expect(existsSync(join(tempHome, "stale.json.tmp"))).toBe(true);

    // CLI --compact applies compaction, quarantines corrupt line, removes orphan .tmp
    const applyCli = runDoctorCli(["--compact", "--json", "--max-records", "3", "--home", tempHome]);
    expect(applyCli.exitCode).toBe(0);
    const applyPayload = JSON.parse(applyCli.stdout) as { compaction: HomeCompactionReport; report: DoctorReport };
    expect(applyPayload.compaction.dryRun).toBe(false);
    expect(applyPayload.compaction.filesModified).toBe(1);
    expect(applyPayload.compaction.totalQuarantinedRecords).toBe(1);
    expect(existsSync(join(tempHome, "stale.json.tmp"))).toBe(false);

    const afterById = new Map(applyPayload.report.checks.map((c) => [c.id, c]));
    expect(afterById.get("storage.sessions")?.status).toBe("pass");
    expect(afterById.get("storage.quarantine")?.status).toBe("warn");
    expect(afterById.get("storage.orphan_tmp")).toBeUndefined();

    // Direct compactHomeStores call is idempotent after cleanup
    const repeat = compactHomeStores(tempHome);
    expect(repeat.filesModified).toBe(0);
    expect(repeat.totalQuarantinedRecords).toBe(0);
  });
});

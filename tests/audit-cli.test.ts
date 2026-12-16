import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { appendAuditRecord, getDefaultAuditLogPath } from "../src/utils/audit-chain.ts";
import {
  formatIntegrityAuditText,
  runIntegrityAudit,
  type IntegrityAuditReport,
} from "../src/utils/audit-verify.ts";
import { exportSnapshotBundle } from "../src/utils/bundle.ts";
import { appendCostLedgerEntry, getDefaultCostLedgerPath } from "../src/utils/cost-ledger.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "moltui-audit-cli-"));
  tempDirs.push(dir);
  return dir;
}

function runAuditCli(args: string[]): { exitCode: number; stdout: string; stderr: string } {
  const proc = Bun.spawnSync([process.execPath, "run", "src/audit-cli.ts", ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: proc.exitCode,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("audit-verify library", () => {
  test("verifies valid audit chain, cost ledger, and bundle snapshot cleanly", () => {
    const root = makeTempDir();
    const home = join(root, "home");

    appendAuditRecord(getDefaultAuditLogPath(home), {
      ts: "2026-12-16T05:00:00Z",
      actor: "x-autopilot",
      action: "publish_post",
      target: "post-1",
      payload: { ok: true },
    });
    appendCostLedgerEntry(getDefaultCostLedgerPath(home), {
      ts: "2026-12-16T05:01:00Z",
      sessionId: "sess-1",
      model: "glm-4.7-flashx",
      inputTokens: 1000,
      outputTokens: 500,
    });
    const bundlePath = join(root, "snapshot.json");
    exportSnapshotBundle({ homeDir: home, outPath: bundlePath, now: "2026-12-16T05:02:00Z" });

    const report = runIntegrityAudit({
      homeDir: home,
      bundles: [bundlePath],
      dailyCapUsd: 1.0,
      day: "2026-12-16",
      strict: true,
    });

    expect(report.ok).toBe(true);
    expect(report.exitCode).toBe(0);
    expect(report.summary).toEqual({
      totalChecks: 3,
      passed: 3,
      warned: 0,
      failed: 0,
    });

    const text = formatIntegrityAuditText(report);
    expect(text).toContain("Molt.tui Offline Integrity Audit [PASS] (strict)");
    expect(text).toContain("[PASS] audit_chain:");
    expect(text).toContain("[PASS] cost_ledger:");
    expect(text).toContain("[PASS] bundle:");
  });

  test("flags tampered audit chain, corrupt cost ledger, and modified bundle", () => {
    const root = makeTempDir();
    const home = join(root, "home");
    const auditPath = getDefaultAuditLogPath(home);
    const ledgerPath = getDefaultCostLedgerPath(home);
    const bundlePath = join(root, "snapshot.json");

    appendAuditRecord(auditPath, {
      ts: "2026-12-16T05:00:00Z",
      actor: "bot",
      action: "step_1",
      payload: { n: 1 },
    });
    appendAuditRecord(auditPath, {
      ts: "2026-12-16T05:01:00Z",
      actor: "bot",
      action: "step_2",
      payload: { n: 2 },
    });
    writeFileSync(auditPath, readFileSync(auditPath, "utf-8").replace('"step_2"', '"forged"'));

    appendCostLedgerEntry(ledgerPath, {
      ts: "2026-12-16T05:00:00Z",
      sessionId: "s1",
      model: "glm-4.7-flashx",
      inputTokens: 100,
      outputTokens: 50,
    });
    appendFileSync(ledgerPath, "{corrupt-line\n", "utf-8");

    exportSnapshotBundle({ homeDir: home, outPath: bundlePath, now: "2026-12-16T05:02:00Z" });
    const rawBundle = JSON.parse(readFileSync(bundlePath, "utf-8")) as {
      manifest: Record<string, unknown>;
      entries: Record<string, string>;
    };
    rawBundle.entries["injected.txt"] = "tampered";
    writeFileSync(bundlePath, JSON.stringify(rawBundle), "utf-8");

    const report = runIntegrityAudit({
      auditLogs: [auditPath],
      costLedgers: [ledgerPath],
      bundles: [bundlePath],
    });

    expect(report.ok).toBe(false);
    expect(report.exitCode).toBe(1);
    expect(report.summary.failed).toBe(3);
    expect(report.checks[0]!.details.tamperedIndices).toEqual([1]);
    expect(report.checks[1]!.details.corruptLines).toEqual([2]);
    expect(report.checks[2]!.errors.some((e) => e.includes("unexpected_file"))).toBe(true);
  });

  test("enforces strict mode on optional missing workspace files and spend cap", () => {
    const emptyHome = makeTempDir();
    const relaxed = runIntegrityAudit({ homeDir: emptyHome, strict: false });
    expect(relaxed.ok).toBe(true);
    expect(relaxed.exitCode).toBe(0);
    expect(relaxed.summary.warned).toBe(2);

    const strictReport = runIntegrityAudit({ homeDir: emptyHome, strict: true });
    expect(strictReport.ok).toBe(false);
    expect(strictReport.exitCode).toBe(1);
    expect(strictReport.summary.warned).toBe(2);

    const ledgerPath = join(emptyHome, "ledger.jsonl");
    appendCostLedgerEntry(ledgerPath, {
      ts: "2026-12-16T06:00:00Z",
      sessionId: "s1",
      model: "gpt-4o",
      inputTokens: 1_000_000,
      outputTokens: 100_000,
    });
    const capFail = runIntegrityAudit({
      costLedgers: [ledgerPath],
      dailyCapUsd: 1.0,
      day: "2026-12-16",
    });
    expect(capFail.ok).toBe(false);
    expect(capFail.exitCode).toBe(1);
    expect(capFail.checks[0]!.errors[0]).toContain("spend_cap_exceeded");
  });
});

describe("molt-audit CLI subprocess", () => {
  test("prints help and exits 0", () => {
    const res = runAuditCli(["--help"]);
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain("molt-audit - offline integrity verification CLI");
  });

  test("outputs deterministic JSON and exit code 0 on valid targets", () => {
    const root = makeTempDir();
    const home = join(root, "home");
    const auditPath = getDefaultAuditLogPath(home);
    const ledgerPath = getDefaultCostLedgerPath(home);
    const bundlePath = join(root, "snap.json");

    appendAuditRecord(auditPath, {
      ts: "2026-12-16T05:00:00Z",
      actor: "cli",
      action: "init",
      payload: {},
    });
    appendCostLedgerEntry(ledgerPath, {
      ts: "2026-12-16T05:00:00Z",
      sessionId: "s1",
      model: "glm-4.7-flashx",
      inputTokens: 200,
      outputTokens: 100,
    });
    exportSnapshotBundle({ homeDir: home, outPath: bundlePath, now: "2026-12-16T05:00:00Z" });

    const res = runAuditCli([
      "--home",
      home,
      "--bundle",
      bundlePath,
      "--strict",
      "--json",
    ]);
    expect(res.exitCode).toBe(0);
    const parsed = JSON.parse(res.stdout) as IntegrityAuditReport;
    expect(parsed.ok).toBe(true);
    expect(parsed.summary.passed).toBe(3);
  });

  test("exits 1 on tampered audit log and exits 2 on invalid arguments", () => {
    const root = makeTempDir();
    const auditPath = join(root, "audit.jsonl");
    appendAuditRecord(auditPath, {
      ts: "2026-12-16T05:00:00Z",
      actor: "cli",
      action: "init",
      payload: {},
    });
    writeFileSync(auditPath, readFileSync(auditPath, "utf-8").replace('"init"', '"tampered"'));

    const failRes = runAuditCli(["--audit-log", auditPath, "--json"]);
    expect(failRes.exitCode).toBe(1);
    const parsed = JSON.parse(failRes.stdout) as IntegrityAuditReport;
    expect(parsed.ok).toBe(false);
    expect(parsed.checks[0]!.details.tamperedIndices).toEqual([0]);

    const badArg = runAuditCli(["--unknown-flag"]);
    expect(badArg.exitCode).toBe(2);

    const badDay = runAuditCli(["--day", "not-a-day", "--json"]);
    expect(badDay.exitCode).toBe(2);
  });
});

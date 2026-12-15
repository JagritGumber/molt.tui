import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { addLearning } from "../src/agents/learnings.ts";
import { createPlaybookSnapshot, getPlaybookSnapshotsDir } from "../src/agents/playbook-versioning.ts";
import { SessionRecorder } from "../src/agents/session-recorder.ts";
import { loadPlaybook } from "../src/agents/twitter-playbook.ts";
import {
  inspectSessions,
  inspectSnapshots,
  type SessionInspectResult,
  type SnapshotInspectResult,
} from "../src/utils/inspect.ts";

let tempHome: string;
let prevHome: string | undefined;

function makeClock(startMs = 1_735_689_600_000): () => number {
  let now = startMs;
  return () => {
    const val = now;
    now += 1_000;
    return val;
  };
}

function runInspectCli(args: string[]) {
  const proc = Bun.spawnSync({
    cmd: [process.execPath, "run", "src/inspect-cli.ts", ...args],
    env: { ...process.env, MOLTUI_HOME: tempHome },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: proc.exitCode,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
  };
}

function seedFixtures(): void {
  const s1 = new SessionRecorder({ sessionId: "run-alpha", clock: makeClock() });
  s1.record("agent_action", "roboki", "Generated tweet draft", { chars: 120 });
  s1.record("rl_track", "rl-loop", "Tracked tweet 1", { tweetId: "1" });
  s1.saveJsonl();

  const s2 = new SessionRecorder({ sessionId: "run-beta", clock: makeClock(), redact: false });
  s2.record("agent_action", "wyvern", "Checked feed", { ok: true });
  s2.record("error", "wyvern", "Failed auth Bearer sk-live-secret999888777666", {
    cookie: "auth_token=raw_cookie_leak_42",
  });
  s2.saveJsonl();

  const s3 = new SessionRecorder({ sessionId: "run-gamma", clock: makeClock() });
  s3.record("note", "roboki", "Dry run complete");
  const s3Path = s3.saveJsonl();
  // Append a corrupt JSONL line to s3
  writeFileSync(s3Path, readFileSync(s3Path, "utf-8") + "{broken json line\n", "utf-8");

  // Playbook snapshots with per-agent learnings and one tampered snapshot
  loadPlaybook();
  addLearning("roboki", { type: "avoid", lesson: "No hashtags", strength: 5 });
  addLearning("wyvern", { type: "prefer", lesson: "Short hooks", strength: 4 });
  createPlaybookSnapshot({ reason: "baseline-roboki", includeLearningsAgentIds: ["roboki"] });
  createPlaybookSnapshot({ reason: "baseline-wyvern", includeLearningsAgentIds: ["wyvern"] });
  createPlaybookSnapshot({ reason: "will-tamper", includeLearningsAgentIds: ["roboki"] });

  const snapDir = getPlaybookSnapshotsDir();
  const snapFiles = readdirSync(snapDir).filter((f) => f.endsWith(".json")).sort();
  const lastSnapPath = join(snapDir, snapFiles[snapFiles.length - 1]!);
  const tampered = JSON.parse(readFileSync(lastSnapPath, "utf-8"));
  tampered.playbook.patterns[0].avgEngagement = 9999;
  writeFileSync(lastSnapPath, JSON.stringify(tampered, null, 2));
}

beforeEach(() => {
  prevHome = process.env.MOLTUI_HOME;
  tempHome = mkdtempSync(join(tmpdir(), "moltui-inspect-test-"));
  process.env.MOLTUI_HOME = tempHome;
  seedFixtures();
});

afterEach(() => {
  if (prevHome === undefined) delete process.env.MOLTUI_HOME;
  else process.env.MOLTUI_HOME = prevHome;
  rmSync(tempHome, { recursive: true, force: true });
});

describe("offline inspect and export for sessions and playbook snapshots", () => {
  test("filters sessions by agent, status, and limit deterministically while redacting secrets", () => {
    const byAgent = inspectSessions({ homeDir: tempHome, agent: "roboki" });
    expect(byAgent.matchedSessions).toBe(2);
    expect(byAgent.sessions.map((s) => s.sessionId)).toEqual(["run-alpha", "run-gamma"]);
    expect(byAgent.sessions[0]?.events).toHaveLength(1);

    const byError = inspectSessions({ homeDir: tempHome, status: "error" });
    expect(byError.sessions.map((s) => s.sessionId)).toEqual(["run-beta"]);
    expect(byError.sessions[0]?.events[0]?.summary).not.toContain("sk-live-secret999888777666");
    expect(byError.sessions[0]?.events[0]?.payload.cookie).toBe("[REDACTED]");

    const byCorrupt = inspectSessions({ homeDir: tempHome, status: "corrupt" });
    expect(byCorrupt.sessions.map((s) => s.sessionId)).toEqual(["run-gamma"]);
    expect(byCorrupt.sessions[0]?.skippedLines).toBe(1);

    const limited = inspectSessions({ homeDir: tempHome, limit: 1 });
    expect(limited.totalSessions).toBe(3);
    expect(limited.returnedSessions).toBe(1);
    expect(limited.sessions[0]?.sessionId).toBe("run-alpha");

    const singleEventLimit = inspectSessions({
      homeDir: tempHome,
      sessionId: "run-alpha",
      limit: 1,
    });
    expect(singleEventLimit.sessions[0]?.events).toHaveLength(1);
    expect(singleEventLimit.sessions[0]?.matchedEvents).toBe(2);
  });

  test("filters playbook snapshots by agent, status, and limit", () => {
    const allSnaps = inspectSnapshots({ homeDir: tempHome });
    expect(allSnaps.totalSnapshots).toBe(3);
    expect(allSnaps.snapshots.map((s) => s.status)).toEqual(["valid", "valid", "invalid"]);

    const validOnly = inspectSnapshots({ homeDir: tempHome, status: "valid" });
    expect(validOnly.returnedSnapshots).toBe(2);
    expect(validOnly.snapshots.every((s) => s.status === "valid")).toBe(true);

    const invalidOnly = inspectSnapshots({ homeDir: tempHome, status: "invalid" });
    expect(invalidOnly.returnedSnapshots).toBe(1);
    expect(invalidOnly.snapshots[0]?.error).toContain("checksum mismatch");

    const robokiValid = inspectSnapshots({
      homeDir: tempHome,
      agent: "roboki",
      status: "valid",
    });
    expect(robokiValid.returnedSnapshots).toBe(1);
    expect(robokiValid.snapshots[0]?.reason).toBe("baseline-roboki");

    const limited = inspectSnapshots({ homeDir: tempHome, limit: 1 });
    expect(limited.returnedSnapshots).toBe(1);
    expect(limited.snapshots[0]?.version).toBe(1);
  });

  test("CLI inspect and export subcommands support filtering, atomic file export, redaction, and validation", () => {
    const help = runInspectCli(["--help"]);
    expect(help.exitCode).toBe(0);
    expect(help.stdout).toContain("molt-inspect");

    const sessJson = runInspectCli([
      "inspect",
      "sessions",
      "--agent",
      "wyvern",
      "--status",
      "error",
      "--json",
      "--home",
      tempHome,
    ]);
    expect(sessJson.exitCode).toBe(0);
    const parsedSess = JSON.parse(sessJson.stdout) as SessionInspectResult;
    expect(parsedSess.returnedSessions).toBe(1);
    expect(sessJson.stdout).not.toContain("sk-live-secret999888777666");
    expect(sessJson.stdout).not.toContain("raw_cookie_leak_42");

    const mdOut = join(tempHome, "exports", "beta.md");
    const exportSess = runInspectCli([
      "export",
      "sessions",
      "--session",
      "run-beta",
      "--format",
      "markdown",
      "--out",
      mdOut,
      "--home",
      tempHome,
    ]);
    expect(exportSess.exitCode).toBe(0);
    const mdText = readFileSync(mdOut, "utf-8");
    expect(mdText).toContain("# Session Transcript: run-beta");
    expect(mdText).not.toContain("sk-live-secret999888777666");
    expect(mdText).not.toContain("raw_cookie_leak_42");
    expect(mdText).not.toContain("\u2014");

    const snapJson = runInspectCli([
      "snapshots",
      "--status",
      "valid",
      "--limit",
      "1",
      "--json",
      "--home",
      tempHome,
    ]);
    expect(snapJson.exitCode).toBe(0);
    const parsedSnap = JSON.parse(snapJson.stdout) as SnapshotInspectResult;
    expect(parsedSnap.returnedSnapshots).toBe(1);
    expect(parsedSnap.snapshots[0]?.status).toBe("valid");

    const snapMdOut = join(tempHome, "exports", "snapshots.md");
    const exportSnap = runInspectCli([
      "export",
      "snapshots",
      "--agent",
      "wyvern",
      "--format",
      "markdown",
      "--out",
      snapMdOut,
      "--home",
      tempHome,
    ]);
    expect(exportSnap.exitCode).toBe(0);
    const snapMd = readFileSync(snapMdOut, "utf-8");
    expect(snapMd).toContain("baseline-wyvern");
    expect(snapMd).not.toContain("\u2014");

    // Reject invalid flags and limits
    expect(runInspectCli(["sessions", "--limit", "0"]).exitCode).toBe(1);
    expect(runInspectCli(["sessions", "--status", "bogus"]).exitCode).toBe(1);
    expect(runInspectCli(["unknown"]).exitCode).toBe(1);
  });
});

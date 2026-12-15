import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { addLearning } from "../src/agents/learnings.ts";
import { createAgent } from "../src/agents/personality.ts";
import { createPlaybookSnapshot, getPlaybookSnapshotsDir } from "../src/agents/playbook-versioning.ts";
import { SessionRecorder } from "../src/agents/session-recorder.ts";
import { loadPlaybook } from "../src/agents/twitter-playbook.ts";
import { createTask } from "../src/tasks/store.ts";
import { saveConfig } from "../src/utils/config.ts";
import { formatDoctorReport, runDoctor, type DoctorReport } from "../src/utils/doctor.ts";

let tempHome: string;
let prevHome: string | undefined;
const originalFetch = globalThis.fetch;

beforeEach(() => {
  prevHome = process.env.MOLTUI_HOME;
  tempHome = mkdtempSync(join(tmpdir(), "moltui-doctor-test-"));
  process.env.MOLTUI_HOME = tempHome;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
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

describe("offline doctor diagnostics", () => {
  test("reports healthy workspace without making any network calls and redacts secrets", () => {
    let fetchCalled = false;
    globalThis.fetch = (async () => {
      fetchCalled = true;
      throw new Error("Network access forbidden in doctor");
    }) as unknown as typeof fetch;

    const secretZai = "zai-super-secret-value-999";
    const secretMb = "mb-super-secret-value-888";
    saveConfig({
      zaiApiKey: secretZai,
      zaiModel: "GLM-4.7-FlashX",
      moltbookApiKey: secretMb,
      moltbookAgentId: "agent-1",
      dataDir: tempHome,
    });
    createAgent({
      name: "Roboki",
      tone: "direct",
      topics: ["rust"],
      style: "concise",
      bio: "systems dev",
      constraints: "",
      submolts: ["general"],
      moltbookAgentId: "agent-1",
    });
    createTask({
      title: "Verify offline doctor",
      description: "",
      priority: "high",
      status: "todo",
      dueDate: "2026-12-31",
      tags: ["qa"],
    });
    addLearning("roboki", { type: "avoid", lesson: "No hashtags", strength: 5 });
    loadPlaybook();
    createPlaybookSnapshot({ reason: "healthy-baseline" });

    const rec = new SessionRecorder({ sessionId: "diag-session", clock: () => 1_735_689_600_000 });
    rec.record("note", "tester", "all good");
    rec.saveJsonl();

    const report = runDoctor({
      homeDir: tempHome,
      env: { MOLTUI_HOME: tempHome, TERM: "xterm-256color" },
      checkBinary: () => true,
      now: () => new Date("2026-03-01T00:00:00.000Z"),
    });

    expect(fetchCalled).toBe(false);
    expect(report.ok).toBe(true);
    expect(report.status).toBe("healthy");
    expect(report.summary.fail).toBe(0);
    expect(report.summary.warn).toBe(0);

    const formatted = formatDoctorReport(report);
    expect(formatted).toContain("molt-doctor (HEALTHY)");
    expect(formatted).not.toContain(secretZai);
    expect(formatted).not.toContain(secretMb);
    expect(formatted).not.toContain("\u2014");
  });

  test("detects invalid config schema, corrupt storage files, tampered snapshots, and orphan tmp files", () => {
    writeFileSync(
      join(tempHome, "config.json"),
      JSON.stringify({ zaiApiKey: 12345, zaiModel: "", extraField: true }),
    );

    mkdirSync(join(tempHome, "agents"), { recursive: true });
    writeFileSync(join(tempHome, "agents", "bad.json"), "{corrupt json");

    mkdirSync(join(tempHome, "tasks"), { recursive: true });
    writeFileSync(
      join(tempHome, "tasks", "bad-task.json"),
      JSON.stringify({ id: "t1", title: "Bad", priority: "urgent", status: "todo", dueDate: "2026-02-31" }),
    );

    mkdirSync(join(tempHome, "learnings"), { recursive: true });
    writeFileSync(
      join(tempHome, "learnings", "roboki.json"),
      JSON.stringify([{ id: "l1", type: "avoid", lesson: "bad strength", strength: 9 }]),
    );

    // Tampered playbook snapshot checksum
    loadPlaybook();
    createPlaybookSnapshot({ reason: "will-tamper" });
    const snapDir = getPlaybookSnapshotsDir();
    const snapFile = readdirSync(snapDir).find((f) => f.endsWith(".json"))!;
    const snapPath = join(snapDir, snapFile);
    const snapJson = JSON.parse(readFileSync(snapPath, "utf-8"));
    snapJson.playbook.patterns[0].avgEngagement = 1234;
    writeFileSync(snapPath, JSON.stringify(snapJson, null, 2));

    // Corrupt session JSONL line
    mkdirSync(join(tempHome, "sessions"), { recursive: true });
    writeFileSync(join(tempHome, "sessions", "broken.jsonl"), "{not-valid-jsonl\n");

    // Corrupt Python state file
    writeFileSync(join(tempHome, "tweet-drafts.json"), JSON.stringify({ not: "an array" }));

    // Orphan .tmp file
    writeFileSync(join(tempHome, "config.json.123.tmp"), "{}");

    const report = runDoctor({
      homeDir: tempHome,
      env: { MOLTUI_HOME: tempHome, TERM: "dumb" },
      checkBinary: (bin) => bin === "bun",
    });

    expect(report.ok).toBe(false);
    expect(report.status).toBe("unhealthy");

    const byId = new Map(report.checks.map((c) => [c.id, c]));
    expect(byId.get("config.schema")?.status).toBe("fail");
    expect(byId.get("config.unknown_keys")?.status).toBe("warn");
    expect(byId.get("storage.agents")?.status).toBe("fail");
    expect(byId.get("storage.tasks")?.status).toBe("fail");
    expect(byId.get("storage.learnings")?.status).toBe("fail");
    expect(byId.get("storage.playbook_snapshots")?.status).toBe("fail");
    expect(byId.get("storage.sessions")?.status).toBe("fail");
    expect(byId.get("storage.python_state")?.status).toBe("fail");
    expect(byId.get("storage.orphan_tmp")?.status).toBe("warn");
    expect(byId.get("env.git")?.status).toBe("warn");
    expect(byId.get("env.python")?.status).toBe("warn");
    expect(byId.get("env.terminal")?.status).toBe("warn");
  });

  test("CLI supports --help, --json, --strict, --home, and rejects unknown flags", () => {
    const help = runDoctorCli(["--help"]);
    expect(help.exitCode).toBe(0);
    expect(help.stdout).toContain("molt-doctor");

    // Fresh tempHome has missing config.json -> degraded (warn), ok in normal mode, fails in --strict
    const normal = runDoctorCli(["--json", "--home", tempHome]);
    expect(normal.exitCode).toBe(0);
    const parsed = JSON.parse(normal.stdout) as DoctorReport;
    expect(parsed.ok).toBe(true);
    expect(parsed.status).toBe("degraded");

    const strict = runDoctorCli(["--strict", "--home", tempHome]);
    expect(strict.exitCode).toBe(1);

    const badFlag = runDoctorCli(["--does-not-exist"]);
    expect(badFlag.exitCode).toBe(1);
    expect(badFlag.stderr).toContain("Unknown argument");
  });
});

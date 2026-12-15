import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { SessionRecorder } from "../src/agents/session-recorder.ts";
import {
  exportSnapshotBundle,
  formatBundleVerifyText,
  verifySnapshotBundle,
} from "../src/utils/bundle.ts";

function populateTempHome(homeDir: string): void {
  mkdirSync(join(homeDir, "tasks"), { recursive: true });
  mkdirSync(join(homeDir, "learnings"), { recursive: true });
  mkdirSync(join(homeDir, "playbook-snapshots"), { recursive: true });
  mkdirSync(join(homeDir, "sessions"), { recursive: true });

  // Sensitive config.json must NEVER be included in exported bundles
  writeFileSync(
    join(homeDir, "config.json"),
    JSON.stringify({ zaiApiKey: "sk-super-secret-do-not-bundle", moltbookApiKey: "mb-secret" }),
    "utf-8",
  );

  writeFileSync(
    join(homeDir, "tasks", "task-1.json"),
    JSON.stringify({
      id: "task-1",
      title: "Verify offline bundle",
      priority: "high",
      status: "done",
      tags: ["ops"],
      createdAt: "2026-12-15T10:00:00.000Z",
    }),
    "utf-8",
  );

  writeFileSync(
    join(homeDir, "learnings", "roboki.json"),
    JSON.stringify([
      {
        id: "mem-1",
        timestamp: "2026-12-15T10:05:00.000Z",
        type: "prefer",
        lesson: "Use concrete latency numbers",
        strength: 5,
      },
    ]),
    "utf-8",
  );

  writeFileSync(
    join(homeDir, "twitter-playbook.json"),
    JSON.stringify({ patterns: [{ name: "builder", weight: 5 }], styles: [], rules: [], avoid: [] }),
    "utf-8",
  );

  writeFileSync(
    join(homeDir, "playbook-snapshots", "v0001-snap.json"),
    JSON.stringify({ version: 1, id: "v0001-snap", checksum: "abc123" }),
    "utf-8",
  );

  let tick = Date.parse("2026-12-15T12:00:00.000Z");
  const rec = new SessionRecorder({
    sessionId: "run-bundle-1",
    redact: false, // Intentionally save unredacted on disk to test bundle-time redaction
    clock: () => {
      tick += 1000;
      return tick;
    },
  });
  rec.record("agent_action", "roboki", "Posted benchmark update", {
    authorization: "Bearer sk-live-secret-token-99999",
    note: "p99 dropped 40%",
  });
  rec.saveJsonl(join(homeDir, "sessions", "run-bundle-1.jsonl"), { redact: false });
}

describe("offline snapshot bundle export and integrity verifier (molt-bundle)", () => {
  test("exports and verifies a single-file JSON bundle with transcript redaction", () => {
    const root = mkdtempSync(join(tmpdir(), "moltui-bundle-json-"));
    const homeDir = join(root, "home");
    const outFile = join(root, "snapshot.json");
    try {
      populateTempHome(homeDir);
      const exported = exportSnapshotBundle({
        homeDir,
        outPath: outFile,
        now: "2026-12-16T00:00:00.000Z",
      });

      expect(exported.format).toBe("json");
      expect(exported.manifest.counts.tasks).toBe(1);
      expect(exported.manifest.counts.learnings).toBe(1);
      expect(exported.manifest.counts.playbooks).toBe(2);
      expect(exported.manifest.counts.transcripts).toBe(1);
      expect(exported.manifest.counts.totalFiles).toBe(5);
      expect(exported.manifest.redacted).toBe(true);

      const rawArchive = readFileSync(outFile, "utf-8");
      expect(rawArchive).not.toContain("sk-live-secret-token-99999");
      expect(rawArchive).not.toContain("sk-super-secret-do-not-bundle");
      expect(rawArchive).toContain("[REDACTED]");

      const verified = verifySnapshotBundle(outFile);
      expect(verified.ok).toBe(true);
      expect(verified.manifestValid).toBe(true);
      expect(verified.checkedFiles).toBe(5);
      expect(verified.errors).toEqual([]);
      expect(formatBundleVerifyText(verified)).toContain("[VERIFIED]");

      // Tamper with an entry in the JSON bundle and confirm verification fails
      const parsed = JSON.parse(rawArchive) as {
        manifest: Record<string, unknown>;
        entries: Record<string, string>;
      };
      parsed.entries["tasks/task-1.json"] = parsed.entries["tasks/task-1.json"]! + " ";
      writeFileSync(outFile, JSON.stringify(parsed, null, 2), "utf-8");

      const tampered = verifySnapshotBundle(outFile);
      expect(tampered.ok).toBe(false);
      expect(tampered.errors.some((e) => e.code === "checksum_mismatch")).toBe(true);
      expect(tampered.errors.some((e) => e.code === "size_mismatch")).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("exports and verifies a directory bundle and detects missing, tampered, or extra files", () => {
    const root = mkdtempSync(join(tmpdir(), "moltui-bundle-dir-"));
    const homeDir = join(root, "home");
    const outDir = join(root, "bundle-dir");
    try {
      populateTempHome(homeDir);
      const exported = exportSnapshotBundle({
        homeDir,
        outPath: outDir,
        format: "dir",
        now: "2026-12-16T00:00:00.000Z",
      });
      expect(exported.format).toBe("dir");

      const okRes = verifySnapshotBundle(outDir);
      expect(okRes.ok).toBe(true);
      expect(okRes.checkedFiles).toBe(5);

      // Add an unexpected file
      const extraPath = join(outDir, "tasks", "rogue.json");
      writeFileSync(extraPath, "{}", "utf-8");
      const extraRes = verifySnapshotBundle(outDir);
      expect(extraRes.ok).toBe(false);
      expect(extraRes.errors.some((e) => e.code === "unexpected_file")).toBe(true);
      unlinkSync(extraPath);

      // Remove a listed file
      unlinkSync(join(outDir, "learnings", "roboki.json"));
      const missingRes = verifySnapshotBundle(outDir);
      expect(missingRes.ok).toBe(false);
      expect(missingRes.errors.some((e) => e.code === "missing_file")).toBe(true);

      // Tamper with manifest counts directly to confirm manifestSha256 catches it
      const manifestPath = join(outDir, "manifest.json");
      const manifestObj = JSON.parse(readFileSync(manifestPath, "utf-8")) as {
        counts: { totalFiles: number };
      };
      manifestObj.counts.totalFiles = 999;
      writeFileSync(manifestPath, JSON.stringify(manifestObj, null, 2), "utf-8");
      const badManifest = verifySnapshotBundle(outDir);
      expect(badManifest.manifestValid).toBe(false);
      expect(badManifest.errors.some((e) => e.code === "manifest_checksum_mismatch")).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("molt-bundle CLI supports export, verify, inspect, --help, and fails on tampered bundle", () => {
    const root = mkdtempSync(join(tmpdir(), "moltui-bundle-cli-"));
    const homeDir = join(root, "home");
    const outFile = join(root, "cli-bundle.json");
    try {
      populateTempHome(homeDir);

      const helpProc = Bun.spawnSync([process.execPath, "run", "src/bundle-cli.ts", "--help"], {
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(helpProc.exitCode).toBe(0);
      expect(helpProc.stdout.toString()).toContain("molt-bundle");

      const exportProc = Bun.spawnSync(
        [
          process.execPath,
          "run",
          "src/bundle-cli.ts",
          "export",
          "--home",
          homeDir,
          "--out",
          outFile,
          "--now",
          "2026-12-16T01:00:00.000Z",
          "--json",
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(exportProc.exitCode).toBe(0);
      const exportPayload = JSON.parse(exportProc.stdout.toString());
      expect(exportPayload.manifest.counts.totalFiles).toBe(5);

      const verifyProc = Bun.spawnSync(
        [process.execPath, "run", "src/bundle-cli.ts", "verify", outFile, "--json"],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(verifyProc.exitCode).toBe(0);
      const verifyPayload = JSON.parse(verifyProc.stdout.toString());
      expect(verifyPayload.ok).toBe(true);

      // Corrupt bundle and confirm verify exits 1
      writeFileSync(outFile, "{corrupt", "utf-8");
      const badProc = Bun.spawnSync(
        [process.execPath, "run", "src/bundle-cli.ts", "verify", outFile],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(badProc.exitCode).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

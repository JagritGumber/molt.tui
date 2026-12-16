import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { describe, expect, test } from "bun:test";

import {
  formatPreflightReportText,
  runDraftPreflight,
  runPreflightOnFiles,
} from "../src/utils/preflight.ts";

function runCheckCli(args: string[]): { exitCode: number; stdout: string; stderr: string } {
  const proc = Bun.spawnSync([process.execPath, "run", "src/check-cli.ts", ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: proc.exitCode,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
  };
}

describe("offline draft preflight engine", () => {
  test("passes clean single post with voice lint, thread preview, and token budget", () => {
    const result = runDraftPreflight(
      "Shipped a deterministic token cost ledger in TS and Python with daily spend caps.",
      "clean.md",
      {
        platform: "x",
        maxTokens: 50,
        model: "glm-4.7-flashx",
        reserveOutputTokens: 128,
      },
    );

    expect(result.ok).toBe(true);
    expect(result.errorCount).toBe(0);
    expect(result.warningCount).toBe(0);
    expect(result.thread.totalPosts).toBe(1);
    expect(result.threadValidation.valid).toBe(true);
    expect(result.tokenBudget.withinBudget).toBe(true);
    expect(result.tokenBudget.draftTokens).toBeGreaterThan(0);
    expect(result.tokenBudget.costEstimate?.pricingFound).toBe(true);
  });

  test("enforces token budget overflow, strict warnings, and multi-post thread mode", () => {
    const hypeDraft = "This changes everything for local agent evals. Shipped today.";
    const nonStrict = runDraftPreflight(hypeDraft, "hype.md", { strict: false });
    expect(nonStrict.ok).toBe(true);
    expect(nonStrict.warningCount).toBeGreaterThan(0);

    const strict = runDraftPreflight(hypeDraft, "hype.md", { strict: true });
    expect(strict.ok).toBe(false);

    const overTokens = runDraftPreflight(hypeDraft, "over.md", { maxTokens: 3 });
    expect(overTokens.ok).toBe(false);
    expect(overTokens.tokenBudget.withinBudget).toBe(false);
    expect(overTokens.errors.some((e) => e.includes("[token_budget]"))).toBe(true);

    const longThread = [
      "First post explains why offline deterministic evals catch regressions before publishing.",
      "---",
      "Second post walks through token cost accounting, feed URL canonicalization, and clean thread splitting.",
      "---",
      "Third post shares concrete benchmark numbers without hype filler or em-dashes.",
    ].join("\n");

    const threadResult = runDraftPreflight(longThread, "thread.md", {
      platform: "x",
      threadMode: true,
      numbering: "suffix",
    });
    expect(threadResult.ok).toBe(true);
    expect(threadResult.thread.totalPosts).toBe(3);
    expect(threadResult.threadValidation.valid).toBe(true);
    expect(threadResult.threadPreview).toContain("1/3");
  });
});

describe("molt-check CLI integration", () => {
  test("returns strict exit codes and deterministic JSON/text output on local files", () => {
    const dir = mkdtempSync(join(tmpdir(), "moltui-check-cli-"));
    try {
      const cleanPath = join(dir, "clean.md");
      const warnPath = join(dir, "warn.md");
      const badPath = join(dir, "bad.md");
      const recentPath = join(dir, "recent.json");

      writeFileSync(
        cleanPath,
        "Added deterministic feed URL canonicalizer that strips utm params and fbclid cleanly.\n",
      );
      writeFileSync(
        warnPath,
        "Exciting news about our local offline benchmark runner shipping today.\n",
      );
      writeFileSync(
        badPath,
        "Draft with unexpanded {{topic}} placeholder and an em\u2014dash.\n",
      );
      writeFileSync(
        recentPath,
        JSON.stringify([
          "Added deterministic feed URL canonicalizer that strips utm params and fbclid cleanly.",
        ]),
      );

      // 1. Clean draft -> exit 0 + valid JSON
      const passRun = runCheckCli([
        cleanPath,
        "--platform",
        "x",
        "--max-tokens",
        "60",
        "--model",
        "glm-4.7-flashx",
        "--json",
      ]);
      expect(passRun.exitCode).toBe(0);
      const passJson = JSON.parse(passRun.stdout) as {
        ok: boolean;
        exitCode: number;
        summary: { passedFiles: number; totalFiles: number };
      };
      expect(passJson.ok).toBe(true);
      expect(passJson.exitCode).toBe(0);
      expect(passJson.summary.passedFiles).toBe(1);

      // 2. Warning draft passes without --strict (exit 0) and fails with --strict (exit 1)
      const warnDefault = runCheckCli([warnPath, "--json"]);
      expect(warnDefault.exitCode).toBe(0);
      const warnStrict = runCheckCli([warnPath, "--strict", "--json"]);
      expect(warnStrict.exitCode).toBe(1);

      // 3. Error draft (em-dash + unexpanded placeholder) fails with exit 1
      const failRun = runCheckCli([badPath, "--json"]);
      expect(failRun.exitCode).toBe(1);
      const failJson = JSON.parse(failRun.stdout) as {
        ok: boolean;
        summary: { totalErrors: number };
      };
      expect(failJson.ok).toBe(false);
      expect(failJson.summary.totalErrors).toBeGreaterThanOrEqual(2);

      // 4. Duplicate check via --recent flags warning and fails under --strict
      const dupStrict = runCheckCli([cleanPath, "--recent", recentPath, "--strict", "--json"]);
      expect(dupStrict.exitCode).toBe(1);

      // 5. Missing file returns usage/IO exit code 2
      const missingRun = runCheckCli([join(dir, "missing.md"), "--json"]);
      expect(missingRun.exitCode).toBe(2);

      // 6. Batch text formatting contains zero em-dashes
      const batch = runPreflightOnFiles([cleanPath, warnPath], { platform: "x" });
      const textReport = formatPreflightReportText(batch);
      expect(textReport).toContain("molt-check: PASS");
      expect(textReport).toContain("Thread preview:");
      expect(textReport).not.toContain("\u2014");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

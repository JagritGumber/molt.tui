import { describe, expect, test } from "bun:test";
import {
  computeTokenJaccard,
  countDraftCharacters,
  formatDraftLintReport,
  lintDraft,
  lintDraftBatch,
} from "../src/agents/draft-linter.ts";

describe("TS offline draft quality and voice linter", () => {
  test("passes a clean concrete builder draft with score 100", () => {
    const draft =
      "Switched our SQLite session index to WAL mode and cut p99 write latency from 42ms to 11ms across 5k events.";
    const report = lintDraft(draft, { platform: "x" });
    expect(report.ok).toBe(true);
    expect(report.score).toBe(100);
    expect(report.errorCount).toBe(0);
    expect(report.warningCount).toBe(0);
    expect(report.issues).toEqual([]);
    expect(formatDraftLintReport(report)).toContain("[PASS]");
  });

  test("detects em-dashes, triple-hyphens, and optional en-dashes", () => {
    const withEmDash = `Shipped offline bundle verifier \u2014 zero network calls required.`;
    const report = lintDraft(withEmDash);
    expect(report.ok).toBe(false);
    expect(report.issues.some((i) => i.code === "em_dash")).toBe(true);

    const withTriple = "Built local cache --- cut rebuilds in half.";
    expect(lintDraft(withTriple).issues.some((i) => i.code === "em_dash")).toBe(true);

    const withEnDash = `Latency dropped 40\u201350ms after tuning.`;
    const enReport = lintDraft(withEnDash, { disallowEnDash: true, strict: true });
    expect(enReport.ok).toBe(false);
    expect(enReport.issues.some((i) => i.code === "en_dash")).toBe(true);
  });

  test("detects unexpanded template variables across syntaxes while ignoring escaped braces", () => {
    const broken = "Shipped {{feature_name}} for ${TARGET_ENV} with <METRIC_VALUE> and [INSERT LINK] %BUILD_ID%.";
    const report = lintDraft(broken);
    expect(report.ok).toBe(false);
    const issue = report.issues.find((i) => i.code === "unexpanded_template_var");
    expect(issue).toBeDefined();
    expect(issue!.matches).toEqual([
      "${TARGET_ENV}",
      "%BUILD_ID%",
      "<METRIC_VALUE>",
      "[INSERT LINK]",
      "{{feature_name}}",
    ]);

    const escaped = "Literal mustache syntax uses \\{{variable\\}} in docs.";
    const escapedReport = lintDraft(escaped);
    expect(escapedReport.issues.some((i) => i.code === "unexpanded_template_var")).toBe(false);
  });

  test("enforces platform character limits with Unicode code points and X URL weighting", () => {
    const longDraft = "a".repeat(285);
    const xReport = lintDraft(longDraft, { platform: "x" });
    expect(xReport.ok).toBe(false);
    expect(xReport.overflowChars).toBe(5);
    expect(xReport.issues.some((i) => i.code === "char_limit_overflow")).toBe(true);

    const moltbookReport = lintDraft(longDraft, { platform: "moltbook" });
    expect(moltbookReport.ok).toBe(true);

    const withUrl = `Check the benchmark notes at https://example.com/very/long/path/that/exceeds/twenty/three/chars/easily`;
    expect(countDraftCharacters(withUrl, false)).toBeGreaterThan(80);
    expect(countDraftCharacters(withUrl, true)).toBe(29 + 23);
  });

  test("detects hype filler phrases and custom banned terms", () => {
    const hype = "Big things coming! This game changer will revolutionize our workflow, stay tuned.";
    const warnReport = lintDraft(hype);
    expect(warnReport.ok).toBe(true);
    expect(warnReport.warningCount).toBe(1);
    const hypeIssue = warnReport.issues.find((i) => i.code === "hype_filler");
    expect(hypeIssue!.matches).toEqual([
      "big things coming",
      "game changer",
      "revolutionize",
      "stay tuned",
    ]);

    const strictReport = lintDraft(hype, { strictHype: true });
    expect(strictReport.ok).toBe(false);

    const custom = lintDraft("We built a synergistic workflow.", {
      extraHypePhrases: ["synergistic"],
      strict: true,
    });
    expect(custom.ok).toBe(false);
  });

  test("detects near-duplicate recent posts via token Jaccard similarity and batch checks", () => {
    const recent = [
      "Cut Rust cold start latency by 42% after removing blocking disk reads on startup.",
      "Benchmarking Postgres v17 index builds with larger work_mem settings.",
    ];
    const nearDup = "Cut Rust cold start latency by 42% after removing blocking disk reads during startup.";
    const { similarity, sharedTokens } = computeTokenJaccard(nearDup, recent[0]!);
    expect(similarity).toBeGreaterThan(0.8);
    expect(sharedTokens).toContain("latency");

    const dupReport = lintDraft(nearDup, { recentPosts: recent, duplicateThreshold: 0.65 });
    expect(dupReport.ok).toBe(false);
    expect(dupReport.issues.some((i) => i.code === "near_duplicate")).toBe(true);
    expect(dupReport.nearestDuplicate!.index).toBe(0);

    const batch = lintDraftBatch(
      [
        "Profiled Bun SQLite write queue and lowered p99 commit time to 12ms.",
        "Profiled Bun SQLite write queue and lowered p99 commit time to 12ms today.",
      ],
      { duplicateThreshold: 0.7 },
    );
    expect(batch[0]!.ok).toBe(true);
    expect(batch[1]!.ok).toBe(false);
    expect(batch[1]!.issues.some((i) => i.code === "near_duplicate")).toBe(true);
  });
});

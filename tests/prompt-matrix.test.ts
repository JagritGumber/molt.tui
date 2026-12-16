import { describe, expect, test } from "bun:test";
import {
  computeAvgSentenceWords,
  countEmoji,
  extractShoutyAllCapsWords,
  formatPromptMatrixMarkdown,
  normalizeMatrixPlatform,
  validateMatrixCell,
  validatePromptMatrix,
  type PlatformVariantSpec,
  type VariableMatrixCase,
} from "../src/agents/prompt-matrix.ts";

describe("prompt-matrix helpers", () => {
  test("normalizes platforms and counts voice metrics cleanly", () => {
    expect(normalizeMatrixPlatform("twitter")).toBe("x");
    expect(normalizeMatrixPlatform("X")).toBe("x");
    expect(normalizeMatrixPlatform("moltbook")).toBe("moltbook");
    expect(normalizeMatrixPlatform("bsky")).toBe("bluesky");
    expect(() => normalizeMatrixPlatform("threads")).toThrow();

    expect(countEmoji("Shipped CLI update 🚀✨")).toBe(2);
    expect(extractShoutyAllCapsWords("Built CLI API JSONL DLQ now ACTUALLY FAST")).toEqual([
      "ACTUALLY",
      "FAST",
    ]);
    expect(computeAvgSentenceWords("Short first sentence. Second one has five words.")).toBe(4);
  });
});

describe("validatePromptMatrix across X, Moltbook, and Bluesky", () => {
  const variants: PlatformVariantSpec[] = [
    {
      variantId: "x-launch",
      platform: "x",
      tone: "builder",
      template: "Shipped {{feature}} for @{{handle}}: {{summary}} {{url}} #{{tag}}",
    },
    {
      variantId: "moltbook-launch",
      platform: "moltbook",
      tone: "analytical",
      template: "Release note for {{feature}}: {{summary}}. Read full notes at {{url}} #{{tag}}",
    },
    {
      variantId: "bluesky-launch",
      platform: "bluesky",
      tone: "concise",
      template: "{{feature}} is live for @{{handle}}. {{summary}} {{url}} #{{tag}}",
    },
  ];

  test("passes valid multi-platform matrix and applies X URL weighting", () => {
    const longUrl =
      "https://docs.example.com/releases/2026/12/deterministic-retry-queue-and-dead-letter-replay-architecture-deep-dive";
    const cases: VariableMatrixCase[] = [
      {
        caseId: "release-v1",
        variables: {
          feature: "retry-queue",
          handle: "moltui",
          summary: "Offline JSONL backoff queue with dead-letter quarantine and replay.",
          url: longUrl,
          tag: "devtools",
        },
        requiredTerms: ["retry-queue"],
        requiredHashtags: ["devtools"],
      },
    ];

    const report = validatePromptMatrix(variants, cases, {
      globalConstraints: {
        domainPolicy: { allowlist: ["example.com"], allowSubdomains: true },
        requireUrl: true,
      },
    });

    expect(report.ok).toBe(true);
    expect(report.totalCells).toBe(3);
    expect(report.passedCells).toBe(3);
    expect(report.failedCells).toBe(0);
    expect(report.passRate).toBe(1);
    expect(Object.keys(report.byPlatform)).toEqual(["bluesky", "moltbook", "x"]);

    const xCell = report.cells.find((c) => c.platform === "x")!;
    const bskyCell = report.cells.find((c) => c.platform === "bluesky")!;
    // X weights the long URL as 23 chars, so charCount is much smaller than bluesky raw length
    expect(xCell.charCount).toBeLessThan(bskyCell.charCount);
    expect(xCell.entityCounts).toEqual({ urls: 1, blockedUrls: 0, mentions: 1, hashtags: 1 });

    const md = formatPromptMatrixMarkdown(report);
    expect(md).toContain("# Prompt Matrix Validation Report");
    expect(md).toContain("x-launch::release-v1");
    expect(md).toContain("PASS");
  });

  test("catches variable, length, entity, and voice/tone constraint violations", () => {
    const badVariant: PlatformVariantSpec = {
      variantId: "x-bad",
      platform: "x",
      tone: "analytical",
      template:
        "Huge update \u2014 {{feature}} is literally insane! 🚀 Visit https://evil.test/a https://evil.test/b https://evil.test/c #a #b #c {{missingVar}}",
      constraints: {
        domainPolicy: { denylist: ["evil.test"] },
        requireQuestion: true,
      },
    };

    const cell = validateMatrixCell(
      badVariant,
      {
        caseId: "bad-case",
        variables: { feature: "queue", unusedExtra: "nope" },
        requiredMentions: ["@moltui"],
        requiredTerms: ["deterministic"],
      },
      { rejectUnusedVariables: true },
    );

    expect(cell.ok).toBe(false);
    const codes = new Set(cell.issues.map((i) => i.code));
    expect(codes.has("missing_variable")).toBe(true);
    expect(codes.has("unused_variable")).toBe(true);
    expect(codes.has("em_dash_disallowed")).toBe(true);
    expect(codes.has("blocked_url_domain")).toBe(true);
    expect(codes.has("too_many_urls")).toBe(true);
    expect(codes.has("too_many_hashtags")).toBe(true);
    expect(codes.has("missing_required_mention")).toBe(true);
    expect(codes.has("too_many_exclamations")).toBe(true);
    expect(codes.has("too_many_emoji")).toBe(true);
    expect(codes.has("forbidden_phrase")).toBe(true);
    expect(codes.has("missing_required_term")).toBe(true);
    expect(codes.has("missing_question")).toBe(true);
    expect(cell.score).toBe(0);
  });

  test("enforces strict mode on warnings, char overflow, and near-duplicates", () => {
    const recent = ["Shipped offline retry queue with dead letter inspection for local agents."];
    const variant: PlatformVariantSpec = {
      variantId: "bsky-warn",
      platform: "bluesky",
      tone: "concise",
      template: "{{body}}",
    };

    // Warning only: ALL-CAPS shouty words exceed concise limit (1)
    const warnCell = validateMatrixCell(
      variant,
      {
        caseId: "shouty",
        variables: { body: "This update makes EVERYTHING REALLY FAST today." },
      },
      { strict: false },
    );
    expect(warnCell.ok).toBe(true);
    expect(warnCell.warningCount).toBeGreaterThan(0);

    const strictCell = validateMatrixCell(
      variant,
      {
        caseId: "shouty",
        variables: { body: "This update makes EVERYTHING REALLY FAST today." },
      },
      { strict: true },
    );
    expect(strictCell.ok).toBe(false);

    // Near-duplicate check
    const dupCell = validateMatrixCell(
      variant,
      {
        caseId: "dup",
        variables: {
          body: "Shipped offline retry queue with dead letter inspection for local agents.",
        },
      },
      { recentPosts: recent },
    );
    expect(dupCell.ok).toBe(false);
    expect(dupCell.issues.some((i) => i.code === "near_duplicate")).toBe(true);

    // Length overflow check
    const longCell = validateMatrixCell(variant, {
      caseId: "overflow",
      variables: { body: "word ".repeat(80).trim() },
    });
    expect(longCell.ok).toBe(false);
    expect(longCell.issues.some((i) => i.code === "char_limit_overflow")).toBe(true);

    const report = validatePromptMatrix([variant], [{ caseId: "overflow", variables: { body: "word ".repeat(80).trim() } }]);
    expect(report.ok).toBe(false);
    expect(report.byCategory.length).toBeGreaterThan(0);
    expect(formatPromptMatrixMarkdown(report)).toContain("## Findings");
  });
});

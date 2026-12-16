import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { describe, expect, test } from "bun:test";

import {
  DEFAULT_MODEL_PRICING,
  aggregateCostLedger,
  appendCostLedgerEntry,
  calculateTokenCost,
  createCostLedgerEntry,
  evaluateDailySpendCap,
  formatCostLedgerSummary,
  loadCostLedger,
  normalizeModelName,
  parseCostLedgerJsonl,
  resolveModelPricing,
  roundUsd,
  serializeCostLedgerEntry,
} from "../src/utils/cost-ledger.ts";

describe("cost-ledger pricing and calculation", () => {
  test("normalizes model names and resolves exact, versioned, and custom pricing", () => {
    expect(normalizeModelName("  z.ai/GLM-4.7-FlashX ")).toBe("glm-4.7-flashx");
    expect(normalizeModelName("openai/gpt-4o-mini-2024-07-18")).toBe("gpt-4o-mini-2024-07-18");

    const exact = resolveModelPricing("GLM-4.7-FlashX");
    expect(exact?.matchedModel).toBe("glm-4.7-flashx");
    expect(exact?.isExact).toBe(true);
    expect(exact?.pricing).toEqual(DEFAULT_MODEL_PRICING["glm-4.7-flashx"]);

    // Longest prefix ensures gpt-4o-mini-2024-07-18 matches gpt-4o-mini, not gpt-4o
    const versioned = resolveModelPricing("openai/gpt-4o-mini-2024-07-18");
    expect(versioned?.matchedModel).toBe("gpt-4o-mini");
    expect(versioned?.isExact).toBe(false);

    const custom = resolveModelPricing("local-qwen", {
      "local-qwen": {
        inputPerMillionUsd: 0.02,
        outputPerMillionUsd: 0.08,
        cachedInputPerMillionUsd: 0.005,
      },
    });
    expect(custom?.matchedModel).toBe("local-qwen");
    expect(custom?.isExact).toBe(true);
    expect(resolveModelPricing("unknown-model-v9")).toBeNull();
  });

  test("calculates deterministic costs with cached tokens, fallback, and strict mode", () => {
    const breakdown = calculateTokenCost({
      model: "glm-4.7-flashx",
      inputTokens: 1_000_000,
      cachedInputTokens: 400_000,
      outputTokens: 500_000,
    });
    // input: 1M * 0.10 = 0.10, cached: 0.4M * 0.025 = 0.01, output: 0.5M * 0.40 = 0.20 => 0.31
    expect(breakdown.pricingFound).toBe(true);
    expect(breakdown.inputCostUsd).toBe(0.1);
    expect(breakdown.cachedInputCostUsd).toBe(0.01);
    expect(breakdown.outputCostUsd).toBe(0.2);
    expect(breakdown.totalCostUsd).toBe(0.31);
    expect(breakdown.totalTokens).toBe(1_900_000);

    const unknown = calculateTokenCost({
      model: "unknown-llm",
      inputTokens: 1000,
      outputTokens: 500,
    });
    expect(unknown.pricingFound).toBe(false);
    expect(unknown.totalCostUsd).toBe(0);

    const fallback = calculateTokenCost({
      model: "unknown-llm",
      inputTokens: 100_000,
      outputTokens: 100_000,
      fallbackPricing: {
        inputPerMillionUsd: 1.0,
        outputPerMillionUsd: 2.0,
        cachedInputPerMillionUsd: 0.5,
      },
    });
    expect(fallback.pricingFound).toBe(true);
    expect(fallback.matchedModel).toBe("fallback");
    expect(fallback.totalCostUsd).toBe(0.3);

    expect(() =>
      calculateTokenCost({
        model: "unknown-llm",
        inputTokens: 100,
        outputTokens: 100,
        strictModel: true,
      }),
    ).toThrow(/Unknown model pricing/);

    expect(roundUsd(-0.00000001)).toBe(0);
    expect(roundUsd(Number.NaN)).toBe(0);
  });
});

describe("cost-ledger JSONL persistence and aggregation", () => {
  test("serializes, parses snake_case and camelCase JSONL, and tolerates corrupt lines", () => {
    const entry = createCostLedgerEntry({
      ts: "2026-12-16T08:30:00Z",
      sessionId: "sess-alpha",
      model: "GLM-4.7-FlashX",
      inputTokens: 50_000,
      outputTokens: 10_000,
      cachedInputTokens: 20_000,
      agent: "roboki",
      operation: "draft",
    });
    expect(entry.day).toBe("2026-12-16");
    expect(entry.model).toBe("glm-4.7-flashx");
    // 0.05*0.1 + 0.02*0.025 + 0.01*0.4 = 0.005 + 0.0005 + 0.004 = 0.0095
    expect(entry.costUsd).toBe(0.0095);

    const snakeLine = JSON.stringify({
      ts: "2026-12-16T09:00:00Z",
      session_id: "sess-beta",
      model: "gpt-4o-mini",
      input_tokens: 100_000,
      output_tokens: 50_000,
      cached_input_tokens: 0,
      agent: "builder",
    });

    const jsonl = [
      serializeCostLedgerEntry(entry),
      "{bad json",
      JSON.stringify({ ts: "2026-12-16T09:00:00Z", model: "gpt-4o-mini" }), // missing required fields
      snakeLine,
    ].join("\n");

    const parsed = parseCostLedgerJsonl(jsonl);
    expect(parsed.totalLines).toBe(4);
    expect(parsed.corruptLines).toEqual([2, 3]);
    expect(parsed.entries).toHaveLength(2);
    expect(parsed.entries[0]?.sessionId).toBe("sess-alpha");
    expect(parsed.entries[1]?.sessionId).toBe("sess-beta");
    // gpt-4o-mini: 0.1M * 0.15 + 0.05M * 0.60 = 0.015 + 0.03 = 0.045
    expect(parsed.entries[1]?.costUsd).toBe(0.045);
  });

  test("appends, loads, filters, and aggregates by model, day, session, and agent", () => {
    const dir = mkdtempSync(join(tmpdir(), "moltui-cost-ledger-"));
    try {
      const filePath = join(dir, "ledger", "cost-ledger.jsonl");

      expect(loadCostLedger(filePath).exists).toBe(false);

      appendCostLedgerEntry(filePath, {
        ts: "2026-12-15T12:00:00Z",
        sessionId: "s-1",
        model: "glm-4.7-flashx",
        inputTokens: 100_000,
        outputTokens: 50_000,
        agent: "roboki",
      });
      appendCostLedgerEntry(filePath, {
        ts: "2026-12-16T07:00:00Z",
        sessionId: "s-2",
        model: "claude-sonnet-4",
        inputTokens: 20_000,
        outputTokens: 10_000,
        agent: "roboki",
      });
      appendCostLedgerEntry(filePath, {
        ts: "2026-12-16T11:00:00Z",
        sessionId: "s-2",
        model: "glm-4.7-flashx",
        inputTokens: 200_000,
        outputTokens: 100_000,
        agent: "writer",
      });

      const loaded = loadCostLedger(filePath);
      expect(loaded.exists).toBe(true);
      expect(loaded.corruptLines).toEqual([]);
      expect(loaded.entries).toHaveLength(3);

      const agg = aggregateCostLedger(loaded.entries);
      // s-1 glm-4.7-flashx: 0.01 + 0.02 = 0.03
      // s-2 claude-sonnet-4: 0.02*3 + 0.01*15 = 0.06 + 0.15 = 0.21
      // s-2 glm-4.7-flashx: 0.02 + 0.04 = 0.06
      expect(agg.totalEntries).toBe(3);
      expect(agg.totalCostUsd).toBe(0.3);
      expect(agg.totalTokens).toBe(480_000);

      // byModel sorted by cost desc
      expect(agg.byModel.map((b) => [b.key, b.totalCostUsd])).toEqual([
        ["claude-sonnet-4", 0.21],
        ["glm-4.7-flashx", 0.09],
      ]);

      // byDay sorted chronologically asc
      expect(agg.byDay.map((b) => [b.key, b.totalCostUsd])).toEqual([
        ["2026-12-15", 0.03],
        ["2026-12-16", 0.27],
      ]);

      // bySession sorted by cost desc
      expect(agg.bySession.map((b) => [b.key, b.totalCostUsd])).toEqual([
        ["s-2", 0.27],
        ["s-1", 0.03],
      ]);

      // Filtered by day + agent
      const dayRoboki = aggregateCostLedger(loaded.entries, {
        day: "2026-12-16",
        agent: "roboki",
      });
      expect(dayRoboki.totalEntries).toBe(1);
      expect(dayRoboki.totalCostUsd).toBe(0.21);

      // Verify corrupt line handling on disk
      writeFileSync(filePath, `${loaded.entries.map(serializeCostLedgerEntry).join("\n")}\nnot-json\n`);
      const reloaded = loadCostLedger(filePath);
      expect(reloaded.entries).toHaveLength(3);
      expect(reloaded.corruptLines).toEqual([4]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("daily spend-cap guard", () => {
  test("evaluates ok, warning, and exceeded states with projected requests", () => {
    const entries = [
      createCostLedgerEntry({
        ts: "2026-12-15T23:00:00Z",
        sessionId: "yesterday",
        model: "claude-sonnet-4",
        inputTokens: 1_000_000,
        outputTokens: 0, // $3.00 yesterday (ignored for 2026-12-16)
      }),
      createCostLedgerEntry({
        ts: "2026-12-16T08:00:00Z",
        sessionId: "today-1",
        model: "gpt-4o",
        inputTokens: 100_000,
        outputTokens: 50_000, // 0.25 + 0.50 = $0.75
        agent: "roboki",
      }),
    ];

    const okDecision = evaluateDailySpendCap(entries, {
      dailyCapUsd: 2.0,
      day: "2026-12-16",
      projectedCostUsd: 0.25,
    });
    expect(okDecision.allowed).toBe(true);
    expect(okDecision.status).toBe("ok");
    expect(okDecision.spentUsd).toBe(0.75);
    expect(okDecision.projectedTotalUsd).toBe(1.0);
    expect(okDecision.remainingUsd).toBe(1.25);
    expect(okDecision.remainingAfterProjectedUsd).toBe(1.0);
    expect(okDecision.utilizationRatio).toBe(0.5);

    const warnDecision = evaluateDailySpendCap(entries, {
      dailyCapUsd: 1.0,
      day: "2026-12-16",
      warnRatio: 0.8,
      projectedCostUsd: 0.1, // total 0.85 => 85%
    });
    expect(warnDecision.allowed).toBe(true);
    expect(warnDecision.status).toBe("warning");
    expect(warnDecision.utilizationRatio).toBe(0.85);

    const exceededDecision = evaluateDailySpendCap(entries, {
      dailyCapUsd: 1.0,
      now: "2026-12-16T12:00:00Z",
      projectedRequest: {
        model: "claude-sonnet-4",
        inputTokens: 100_000, // $0.30 => 0.75 + 0.30 = $1.05 > $1.00
        outputTokens: 0,
      },
    });
    expect(exceededDecision.allowed).toBe(false);
    expect(exceededDecision.status).toBe("exceeded");
    expect(exceededDecision.projectedCostUsd).toBe(0.3);
    expect(exceededDecision.projectedTotalUsd).toBe(1.05);
    expect(exceededDecision.remainingAfterProjectedUsd).toBe(0);

    const zeroCapAllowed = evaluateDailySpendCap([], {
      dailyCapUsd: 0,
      day: "2026-12-16",
      projectedCostUsd: 0,
    });
    expect(zeroCapAllowed.allowed).toBe(true);
    expect(zeroCapAllowed.status).toBe("ok");

    const zeroCapBlocked = evaluateDailySpendCap([], {
      dailyCapUsd: 0,
      day: "2026-12-16",
      projectedCostUsd: 0.001,
    });
    expect(zeroCapBlocked.allowed).toBe(false);
    expect(zeroCapBlocked.status).toBe("exceeded");

    const summary = formatCostLedgerSummary(aggregateCostLedger(entries), warnDecision);
    expect(summary).toContain("Total Cost:");
    expect(summary).toContain("Spend Cap (2026-12-16): WARNING");
  });
});

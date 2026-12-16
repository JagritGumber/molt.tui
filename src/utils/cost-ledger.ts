// Deterministic LLM token pricing, JSONL cost ledger aggregation, and daily spend-cap guard.
// Cross-runtime parity with agents/core/cost_ledger.py.

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "fs";
import { dirname, join } from "path";
import { getConfigDir } from "./config.ts";

export interface ModelPricing {
  inputPerMillionUsd: number;
  outputPerMillionUsd: number;
  cachedInputPerMillionUsd: number;
}

export interface ModelPricingMatch {
  requestedModel: string;
  normalizedModel: string;
  matchedModel: string;
  pricing: ModelPricing;
  isExact: boolean;
}

export interface TokenCostInput {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
  customPricing?: Readonly<Record<string, ModelPricing>>;
  fallbackPricing?: ModelPricing;
  strictModel?: boolean;
}

export interface TokenCostBreakdown {
  model: string;
  matchedModel: string | null;
  pricingFound: boolean;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  totalTokens: number;
  inputCostUsd: number;
  cachedInputCostUsd: number;
  outputCostUsd: number;
  totalCostUsd: number;
}

export interface CostLedgerEntry {
  ts: string;
  day: string;
  sessionId: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  costUsd: number;
  agent?: string;
  operation?: string;
}

export interface CreateCostLedgerEntryInput {
  ts?: string | Date;
  sessionId: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
  costUsd?: number;
  agent?: string;
  operation?: string;
  customPricing?: Readonly<Record<string, ModelPricing>>;
  fallbackPricing?: ModelPricing;
  strictModel?: boolean;
}

export interface CostLedgerParseResult {
  entries: CostLedgerEntry[];
  corruptLines: number[];
  totalLines: number;
}

export interface CostLedgerLoadResult extends CostLedgerParseResult {
  filePath: string;
  exists: boolean;
}

export interface CostBucket {
  key: string;
  entries: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  totalTokens: number;
  totalCostUsd: number;
}

export interface CostLedgerFilter {
  day?: string;
  fromDay?: string;
  toDay?: string;
  model?: string;
  sessionId?: string;
  agent?: string;
}

export interface CostLedgerAggregation {
  totalEntries: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  totalTokens: number;
  totalCostUsd: number;
  byModel: CostBucket[];
  byDay: CostBucket[];
  bySession: CostBucket[];
  byAgent: CostBucket[];
}

export type SpendCapStatus = "ok" | "warning" | "exceeded";

export interface DailySpendCapOptions {
  dailyCapUsd: number;
  day?: string;
  now?: string | Date;
  projectedCostUsd?: number;
  projectedRequest?: TokenCostInput;
  warnRatio?: number;
  agent?: string;
  sessionId?: string;
}

export interface DailySpendCapDecision {
  allowed: boolean;
  status: SpendCapStatus;
  day: string;
  capUsd: number;
  spentUsd: number;
  projectedCostUsd: number;
  projectedTotalUsd: number;
  remainingUsd: number;
  remainingAfterProjectedUsd: number;
  utilizationRatio: number;
  entriesCount: number;
  reason: string;
}

const TOKENS_PER_MILLION = 1_000_000;
const USD_PRECISION_FACTOR = 1_000_000;
const RATIO_PRECISION_FACTOR = 10_000;
const DEFAULT_WARN_RATIO = 0.8;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Deterministic model pricing table in USD per 1M tokens.
 * Kept in exact parity with agents/core/cost_ledger.py.
 */
export const DEFAULT_MODEL_PRICING: Readonly<Record<string, ModelPricing>> = {
  "glm-4.7-flashx": {
    inputPerMillionUsd: 0.1,
    outputPerMillionUsd: 0.4,
    cachedInputPerMillionUsd: 0.025,
  },
  "glm-4.7-flash": {
    inputPerMillionUsd: 0.05,
    outputPerMillionUsd: 0.2,
    cachedInputPerMillionUsd: 0.0125,
  },
  "glm-4.7": {
    inputPerMillionUsd: 0.6,
    outputPerMillionUsd: 2.2,
    cachedInputPerMillionUsd: 0.15,
  },
  "glm-4.5-air": {
    inputPerMillionUsd: 0.2,
    outputPerMillionUsd: 1.1,
    cachedInputPerMillionUsd: 0.05,
  },
  "glm-4-plus": {
    inputPerMillionUsd: 0.7,
    outputPerMillionUsd: 2.8,
    cachedInputPerMillionUsd: 0.175,
  },
  "gpt-4o": {
    inputPerMillionUsd: 2.5,
    outputPerMillionUsd: 10.0,
    cachedInputPerMillionUsd: 1.25,
  },
  "gpt-4o-mini": {
    inputPerMillionUsd: 0.15,
    outputPerMillionUsd: 0.6,
    cachedInputPerMillionUsd: 0.075,
  },
  "gpt-4.1": {
    inputPerMillionUsd: 2.0,
    outputPerMillionUsd: 8.0,
    cachedInputPerMillionUsd: 0.5,
  },
  "gpt-4.1-mini": {
    inputPerMillionUsd: 0.4,
    outputPerMillionUsd: 1.6,
    cachedInputPerMillionUsd: 0.1,
  },
  "claude-sonnet-4": {
    inputPerMillionUsd: 3.0,
    outputPerMillionUsd: 15.0,
    cachedInputPerMillionUsd: 0.3,
  },
  "claude-3-5-sonnet": {
    inputPerMillionUsd: 3.0,
    outputPerMillionUsd: 15.0,
    cachedInputPerMillionUsd: 0.3,
  },
  "claude-3-5-haiku": {
    inputPerMillionUsd: 0.8,
    outputPerMillionUsd: 4.0,
    cachedInputPerMillionUsd: 0.08,
  },
  "gemini-2.5-pro": {
    inputPerMillionUsd: 1.25,
    outputPerMillionUsd: 10.0,
    cachedInputPerMillionUsd: 0.3125,
  },
  "gemini-2.5-flash": {
    inputPerMillionUsd: 0.15,
    outputPerMillionUsd: 0.6,
    cachedInputPerMillionUsd: 0.0375,
  },
};

export function roundUsd(value: number): number {
  if (!Number.isFinite(value) || value === 0) return 0;
  const rounded = Math.round(value * USD_PRECISION_FACTOR) / USD_PRECISION_FACTOR;
  return rounded === 0 ? 0 : rounded;
}

function roundRatio(value: number): number {
  if (!Number.isFinite(value) || value === 0) return 0;
  const rounded = Math.round(value * RATIO_PRECISION_FACTOR) / RATIO_PRECISION_FACTOR;
  return rounded === 0 ? 0 : rounded;
}

function safeNonNegativeInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.floor(value);
}

function safeNonNegativeFloat(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return value;
}

export function normalizeModelName(model: string): string {
  const trimmed = model.trim().toLowerCase();
  if (!trimmed) return "";
  const slashIdx = trimmed.lastIndexOf("/");
  return slashIdx >= 0 ? trimmed.slice(slashIdx + 1).trim() : trimmed;
}

function lookupPricingInTable(
  normalized: string,
  table: Readonly<Record<string, ModelPricing>>,
): { key: string; pricing: ModelPricing; isExact: boolean } | null {
  const entries = Object.entries(table).map(([k, v]) => [normalizeModelName(k), v] as const);

  for (const [key, pricing] of entries) {
    if (key && key === normalized) {
      return { key, pricing, isExact: true };
    }
  }

  let bestKey = "";
  let bestPricing: ModelPricing | null = null;
  for (const [key, pricing] of entries) {
    if (!key) continue;
    const isPrefix = normalized.startsWith(`${key}-`) || normalized.startsWith(`${key}:`);
    if (isPrefix && key.length > bestKey.length) {
      bestKey = key;
      bestPricing = pricing;
    }
  }

  if (bestPricing) {
    return { key: bestKey, pricing: bestPricing, isExact: false };
  }
  return null;
}

export function resolveModelPricing(
  model: string,
  customPricing?: Readonly<Record<string, ModelPricing>>,
): ModelPricingMatch | null {
  const normalized = normalizeModelName(model);
  if (!normalized) return null;

  if (customPricing) {
    const customMatch = lookupPricingInTable(normalized, customPricing);
    if (customMatch) {
      return {
        requestedModel: model,
        normalizedModel: normalized,
        matchedModel: customMatch.key,
        pricing: customMatch.pricing,
        isExact: customMatch.isExact,
      };
    }
  }

  const defaultMatch = lookupPricingInTable(normalized, DEFAULT_MODEL_PRICING);
  if (defaultMatch) {
    return {
      requestedModel: model,
      normalizedModel: normalized,
      matchedModel: defaultMatch.key,
      pricing: defaultMatch.pricing,
      isExact: defaultMatch.isExact,
    };
  }

  return null;
}

export function calculateTokenCost(input: TokenCostInput): TokenCostBreakdown {
  const inputTokens = safeNonNegativeInt(input.inputTokens);
  const cachedInputTokens = safeNonNegativeInt(input.cachedInputTokens ?? 0);
  const outputTokens = safeNonNegativeInt(input.outputTokens);
  const totalTokens = inputTokens + cachedInputTokens + outputTokens;

  const match = resolveModelPricing(input.model, input.customPricing);
  const pricing = match?.pricing ?? input.fallbackPricing ?? null;

  if (!pricing) {
    if (input.strictModel) {
      throw new Error(`Unknown model pricing for "${input.model}"`);
    }
    return {
      model: normalizeModelName(input.model) || input.model.trim(),
      matchedModel: null,
      pricingFound: false,
      inputTokens,
      cachedInputTokens,
      outputTokens,
      totalTokens,
      inputCostUsd: 0,
      cachedInputCostUsd: 0,
      outputCostUsd: 0,
      totalCostUsd: 0,
    };
  }

  const rawInputCost = (inputTokens / TOKENS_PER_MILLION) * safeNonNegativeFloat(pricing.inputPerMillionUsd);
  const rawCachedCost =
    (cachedInputTokens / TOKENS_PER_MILLION) * safeNonNegativeFloat(pricing.cachedInputPerMillionUsd);
  const rawOutputCost =
    (outputTokens / TOKENS_PER_MILLION) * safeNonNegativeFloat(pricing.outputPerMillionUsd);

  return {
    model: normalizeModelName(input.model) || input.model.trim(),
    matchedModel: match ? match.matchedModel : "fallback",
    pricingFound: true,
    inputTokens,
    cachedInputTokens,
    outputTokens,
    totalTokens,
    inputCostUsd: roundUsd(rawInputCost),
    cachedInputCostUsd: roundUsd(rawCachedCost),
    outputCostUsd: roundUsd(rawOutputCost),
    totalCostUsd: roundUsd(rawInputCost + rawCachedCost + rawOutputCost),
  };
}

export function normalizeUtcTimestamp(value?: string | Date): string {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw new Error("Invalid Date value for cost ledger timestamp");
    }
    return value.toISOString();
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = new Date(value.trim());
    if (Number.isNaN(parsed.getTime())) {
      throw new Error(`Invalid ISO timestamp: ${value}`);
    }
    return parsed.toISOString();
  }
  return new Date().toISOString();
}

export function extractUtcDay(tsIso: string): string {
  return tsIso.slice(0, 10);
}

export function createCostLedgerEntry(input: CreateCostLedgerEntryInput): CostLedgerEntry {
  const ts = normalizeUtcTimestamp(input.ts);
  const day = extractUtcDay(ts);
  const sessionId = input.sessionId.trim();
  if (!sessionId) {
    throw new Error("sessionId is required for a cost ledger entry");
  }
  const normalizedModel = normalizeModelName(input.model);
  if (!normalizedModel) {
    throw new Error("model is required for a cost ledger entry");
  }

  const inputTokens = safeNonNegativeInt(input.inputTokens);
  const cachedInputTokens = safeNonNegativeInt(input.cachedInputTokens ?? 0);
  const outputTokens = safeNonNegativeInt(input.outputTokens);

  let costUsd: number;
  if (typeof input.costUsd === "number" && Number.isFinite(input.costUsd) && input.costUsd >= 0) {
    costUsd = roundUsd(input.costUsd);
  } else {
    const breakdown = calculateTokenCost({
      model: normalizedModel,
      inputTokens,
      cachedInputTokens,
      outputTokens,
      customPricing: input.customPricing,
      fallbackPricing: input.fallbackPricing,
      strictModel: input.strictModel,
    });
    costUsd = breakdown.totalCostUsd;
  }

  const entry: CostLedgerEntry = {
    ts,
    day,
    sessionId,
    model: normalizedModel,
    inputTokens,
    outputTokens,
    cachedInputTokens,
    costUsd,
  };

  const agent = input.agent?.trim();
  if (agent) entry.agent = agent;
  const operation = input.operation?.trim();
  if (operation) entry.operation = operation;

  return entry;
}

export function serializeCostLedgerEntry(entry: CostLedgerEntry): string {
  const ordered: Record<string, unknown> = {};
  if (entry.agent) ordered.agent = entry.agent;
  ordered.cachedInputTokens = entry.cachedInputTokens;
  ordered.costUsd = roundUsd(entry.costUsd);
  ordered.day = entry.day;
  ordered.inputTokens = entry.inputTokens;
  ordered.model = entry.model;
  if (entry.operation) ordered.operation = entry.operation;
  ordered.outputTokens = entry.outputTokens;
  ordered.sessionId = entry.sessionId;
  ordered.ts = entry.ts;
  return JSON.stringify(ordered);
}

function readRecordString(obj: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string" && val.trim()) {
      return val.trim();
    }
  }
  return "";
}

function readRecordNumber(obj: Record<string, unknown>, keys: readonly string[]): number | null {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "number" && Number.isFinite(val)) {
      return val;
    }
  }
  return null;
}

function parseEntryRecord(raw: unknown): CostLedgerEntry | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;

  const rawTs = readRecordString(obj, ["ts", "timestamp"]);
  const sessionId = readRecordString(obj, ["sessionId", "session_id"]);
  const rawModel = readRecordString(obj, ["model"]);
  const inputTokens = readRecordNumber(obj, ["inputTokens", "input_tokens"]);
  const outputTokens = readRecordNumber(obj, ["outputTokens", "output_tokens"]);
  const cachedInputTokens = readRecordNumber(obj, ["cachedInputTokens", "cached_input_tokens"]) ?? 0;
  const rawCostUsd = readRecordNumber(obj, ["costUsd", "cost_usd"]);

  if (
    !rawTs ||
    !sessionId ||
    !rawModel ||
    inputTokens === null ||
    outputTokens === null ||
    inputTokens < 0 ||
    outputTokens < 0 ||
    cachedInputTokens < 0
  ) {
    return null;
  }

  let ts: string;
  try {
    ts = normalizeUtcTimestamp(rawTs);
  } catch {
    return null;
  }

  const rawDay = readRecordString(obj, ["day"]);
  const day = DAY_RE.test(rawDay) ? rawDay : extractUtcDay(ts);
  const model = normalizeModelName(rawModel);
  if (!model) return null;

  const costUsd =
    rawCostUsd !== null && rawCostUsd >= 0
      ? roundUsd(rawCostUsd)
      : calculateTokenCost({
          model,
          inputTokens: Math.floor(inputTokens),
          outputTokens: Math.floor(outputTokens),
          cachedInputTokens: Math.floor(cachedInputTokens),
        }).totalCostUsd;

  const entry: CostLedgerEntry = {
    ts,
    day,
    sessionId,
    model,
    inputTokens: Math.floor(inputTokens),
    outputTokens: Math.floor(outputTokens),
    cachedInputTokens: Math.floor(cachedInputTokens),
    costUsd,
  };

  const agent = readRecordString(obj, ["agent"]);
  if (agent) entry.agent = agent;
  const operation = readRecordString(obj, ["operation"]);
  if (operation) entry.operation = operation;

  return entry;
}

export function parseCostLedgerJsonl(content: string): CostLedgerParseResult {
  if (!content) {
    return { entries: [], corruptLines: [], totalLines: 0 };
  }

  const lines = content.split(/\r?\n/);
  const entries: CostLedgerEntry[] = [];
  const corruptLines: number[] = [];
  let totalLines = 0;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) continue;
    totalLines += 1;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const entry = parseEntryRecord(parsed);
      if (entry) {
        entries.push(entry);
      } else {
        corruptLines.push(i + 1);
      }
    } catch {
      corruptLines.push(i + 1);
    }
  }

  return { entries, corruptLines, totalLines };
}

export function getDefaultCostLedgerPath(homeDir?: string): string {
  const base = homeDir?.trim() || getConfigDir();
  return join(base, "cost-ledger.jsonl");
}

export function appendCostLedgerEntry(
  filePath: string,
  input: CreateCostLedgerEntryInput,
): CostLedgerEntry {
  const entry = createCostLedgerEntry(input);
  const dir = dirname(filePath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  appendFileSync(filePath, `${serializeCostLedgerEntry(entry)}\n`, "utf-8");
  return entry;
}

export function loadCostLedger(filePath: string): CostLedgerLoadResult {
  if (!existsSync(filePath)) {
    return {
      filePath,
      exists: false,
      entries: [],
      corruptLines: [],
      totalLines: 0,
    };
  }
  const content = readFileSync(filePath, "utf-8");
  const parsed = parseCostLedgerJsonl(content);
  return {
    filePath,
    exists: true,
    ...parsed,
  };
}

function addToBucket(map: Map<string, CostBucket>, key: string, entry: CostLedgerEntry): void {
  const existing = map.get(key);
  const entryTotalTokens = entry.inputTokens + entry.cachedInputTokens + entry.outputTokens;
  if (!existing) {
    map.set(key, {
      key,
      entries: 1,
      inputTokens: entry.inputTokens,
      cachedInputTokens: entry.cachedInputTokens,
      outputTokens: entry.outputTokens,
      totalTokens: entryTotalTokens,
      totalCostUsd: roundUsd(entry.costUsd),
    });
    return;
  }
  existing.entries += 1;
  existing.inputTokens += entry.inputTokens;
  existing.cachedInputTokens += entry.cachedInputTokens;
  existing.outputTokens += entry.outputTokens;
  existing.totalTokens += entryTotalTokens;
  existing.totalCostUsd = roundUsd(existing.totalCostUsd + entry.costUsd);
}

function sortBucketsByCostDesc(buckets: Map<string, CostBucket>): CostBucket[] {
  return Array.from(buckets.values()).sort((a, b) => {
    if (b.totalCostUsd !== a.totalCostUsd) return b.totalCostUsd - a.totalCostUsd;
    return a.key.localeCompare(b.key);
  });
}

function sortBucketsByKeyAsc(buckets: Map<string, CostBucket>): CostBucket[] {
  return Array.from(buckets.values()).sort((a, b) => a.key.localeCompare(b.key));
}

export function filterCostLedgerEntries(
  entries: readonly CostLedgerEntry[],
  filter: CostLedgerFilter = {},
): CostLedgerEntry[] {
  const targetModel = filter.model ? normalizeModelName(filter.model) : null;
  const targetSession = filter.sessionId?.trim() || null;
  const targetAgent = filter.agent?.trim().toLowerCase() || null;
  const targetDay = filter.day?.trim() || null;
  const fromDay = filter.fromDay?.trim() || null;
  const toDay = filter.toDay?.trim() || null;

  return entries.filter((entry) => {
    if (targetDay && entry.day !== targetDay) return false;
    if (fromDay && entry.day < fromDay) return false;
    if (toDay && entry.day > toDay) return false;
    if (targetModel && normalizeModelName(entry.model) !== targetModel) return false;
    if (targetSession && entry.sessionId !== targetSession) return false;
    if (targetAgent && (entry.agent ?? "").trim().toLowerCase() !== targetAgent) return false;
    return true;
  });
}

export function aggregateCostLedger(
  entries: readonly CostLedgerEntry[],
  filter: CostLedgerFilter = {},
): CostLedgerAggregation {
  const filtered = filterCostLedgerEntries(entries, filter);
  const byModel = new Map<string, CostBucket>();
  const byDay = new Map<string, CostBucket>();
  const bySession = new Map<string, CostBucket>();
  const byAgent = new Map<string, CostBucket>();

  let inputTokens = 0;
  let cachedInputTokens = 0;
  let outputTokens = 0;
  let totalCostUsd = 0;

  for (const entry of filtered) {
    inputTokens += entry.inputTokens;
    cachedInputTokens += entry.cachedInputTokens;
    outputTokens += entry.outputTokens;
    totalCostUsd = roundUsd(totalCostUsd + entry.costUsd);

    addToBucket(byModel, normalizeModelName(entry.model) || entry.model, entry);
    addToBucket(byDay, entry.day, entry);
    addToBucket(bySession, entry.sessionId, entry);
    addToBucket(byAgent, entry.agent?.trim() || "unassigned", entry);
  }

  return {
    totalEntries: filtered.length,
    inputTokens,
    cachedInputTokens,
    outputTokens,
    totalTokens: inputTokens + cachedInputTokens + outputTokens,
    totalCostUsd,
    byModel: sortBucketsByCostDesc(byModel),
    byDay: sortBucketsByKeyAsc(byDay),
    bySession: sortBucketsByCostDesc(bySession),
    byAgent: sortBucketsByCostDesc(byAgent),
  };
}

export function evaluateDailySpendCap(
  entries: readonly CostLedgerEntry[],
  options: DailySpendCapOptions,
): DailySpendCapDecision {
  const capUsd =
    Number.isFinite(options.dailyCapUsd) && options.dailyCapUsd >= 0
      ? roundUsd(options.dailyCapUsd)
      : 0;

  const day = options.day?.trim()
    ? options.day.trim()
    : extractUtcDay(normalizeUtcTimestamp(options.now));

  if (!DAY_RE.test(day)) {
    throw new Error(`Invalid UTC day format: ${day}. Expected YYYY-MM-DD.`);
  }

  const rawWarnRatio = options.warnRatio ?? DEFAULT_WARN_RATIO;
  const warnRatio = Number.isFinite(rawWarnRatio)
    ? Math.max(0, Math.min(1, rawWarnRatio))
    : DEFAULT_WARN_RATIO;

  let projectedCostUsd = 0;
  if (typeof options.projectedCostUsd === "number" && Number.isFinite(options.projectedCostUsd)) {
    projectedCostUsd = roundUsd(Math.max(0, options.projectedCostUsd));
  } else if (options.projectedRequest) {
    projectedCostUsd = calculateTokenCost(options.projectedRequest).totalCostUsd;
  }

  const dayAgg = aggregateCostLedger(entries, {
    day,
    agent: options.agent,
    sessionId: options.sessionId,
  });

  const spentUsd = dayAgg.totalCostUsd;
  const projectedTotalUsd = roundUsd(spentUsd + projectedCostUsd);
  const remainingUsd = roundUsd(Math.max(0, capUsd - spentUsd));
  const remainingAfterProjectedUsd = roundUsd(Math.max(0, capUsd - projectedTotalUsd));

  let utilizationRatio: number;
  if (capUsd === 0) {
    utilizationRatio = projectedTotalUsd > 0 ? 1 : 0;
  } else {
    utilizationRatio = roundRatio(projectedTotalUsd / capUsd);
  }

  const exceeded = capUsd === 0 ? projectedTotalUsd > 0 : projectedTotalUsd > capUsd;
  let status: SpendCapStatus;
  let reason: string;

  if (exceeded) {
    status = "exceeded";
    reason = `Projected daily spend $${projectedTotalUsd.toFixed(6)} exceeds cap $${capUsd.toFixed(6)} for ${day}`;
  } else if (capUsd > 0 && utilizationRatio >= warnRatio) {
    status = "warning";
    reason = `Projected daily spend $${projectedTotalUsd.toFixed(6)} reached ${(utilizationRatio * 100).toFixed(1)}% of cap $${capUsd.toFixed(6)} for ${day}`;
  } else {
    status = "ok";
    reason = `Projected daily spend $${projectedTotalUsd.toFixed(6)} is within cap $${capUsd.toFixed(6)} for ${day}`;
  }

  return {
    allowed: !exceeded,
    status,
    day,
    capUsd,
    spentUsd,
    projectedCostUsd,
    projectedTotalUsd,
    remainingUsd,
    remainingAfterProjectedUsd,
    utilizationRatio,
    entriesCount: dayAgg.totalEntries,
    reason,
  };
}

export function formatCostLedgerSummary(
  aggregation: CostLedgerAggregation,
  capDecision?: DailySpendCapDecision,
): string {
  const lines: string[] = [
    `Entries: ${aggregation.totalEntries}`,
    `Tokens: ${aggregation.totalTokens} (in: ${aggregation.inputTokens}, cached: ${aggregation.cachedInputTokens}, out: ${aggregation.outputTokens})`,
    `Total Cost: $${aggregation.totalCostUsd.toFixed(6)}`,
  ];

  if (aggregation.byModel.length > 0) {
    lines.push("By Model:");
    for (const bucket of aggregation.byModel) {
      lines.push(
        `  - ${bucket.key}: $${bucket.totalCostUsd.toFixed(6)} (${bucket.entries} calls, ${bucket.totalTokens} tokens)`,
      );
    }
  }

  if (aggregation.byDay.length > 0) {
    lines.push("By Day:");
    for (const bucket of aggregation.byDay) {
      lines.push(
        `  - ${bucket.key}: $${bucket.totalCostUsd.toFixed(6)} (${bucket.entries} calls, ${bucket.totalTokens} tokens)`,
      );
    }
  }

  if (capDecision) {
    lines.push(
      `Spend Cap (${capDecision.day}): ${capDecision.status.toUpperCase()} ($${capDecision.projectedTotalUsd.toFixed(6)} / $${capDecision.capUsd.toFixed(6)}, allowed=${capDecision.allowed})`,
    );
  }

  return lines.join("\n");
}

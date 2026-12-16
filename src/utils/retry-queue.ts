// Deterministic JSONL retry-queue and dead-letter store with exponential backoff,
// max-attempts quarantine, and replay helpers.
// Cross-runtime parity with agents/core/retry_queue.py.

import { createHash } from "crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "fs";
import { dirname, join } from "path";
import { getConfigDir } from "./config.ts";

export const RETRY_QUEUE_SCHEMA_VERSION = 1;
export const DEFAULT_RETRY_QUEUE_FILENAME = "retry-queue.jsonl";

export const VALID_RETRY_STATUSES = [
  "pending",
  "retry",
  "dead_letter",
  "succeeded",
] as const;
export type RetryItemStatus = (typeof VALID_RETRY_STATUSES)[number];

const VALID_STATUS_SET = new Set<string>(VALID_RETRY_STATUSES);

export interface RetryBackoffConfig {
  baseDelayMs: number;
  factor: number;
  maxDelayMs: number;
  jitterRatio: number;
}

export const DEFAULT_RETRY_BACKOFF: Readonly<RetryBackoffConfig> = {
  baseDelayMs: 5_000,
  factor: 2,
  maxDelayMs: 3_600_000,
  jitterRatio: 0,
};

export const DEFAULT_MAX_ATTEMPTS = 3;

export interface RetryErrorEntry {
  attempt: number;
  at: string;
  code: string | null;
  message: string;
  retryable: boolean;
}

export interface RetryQueueItem {
  schemaVersion: number;
  id: string;
  kind: string;
  platform: string | null;
  agent: string | null;
  status: RetryItemStatus;
  payload: Record<string, unknown>;
  tags: string[];
  attempts: number;
  maxAttempts: number;
  createdAt: string;
  updatedAt: string;
  nextAttemptAt: string | null;
  lastAttemptAt: string | null;
  quarantinedAt: string | null;
  succeededAt: string | null;
  lastError: string | null;
  lastErrorCode: string | null;
  replayedCount: number;
  errors: RetryErrorEntry[];
}

export interface EnqueueRetryItemInput {
  id: string;
  kind: string;
  payload?: Record<string, unknown>;
  platform?: string | null;
  agent?: string | null;
  tags?: readonly string[];
  maxAttempts?: number;
  scheduleAt?: Date | string | number;
  now?: Date | string | number;
}

export interface RecordRetryFailureInput {
  message: string;
  code?: string | null;
  retryable?: boolean;
  retryAfterMs?: number;
  now?: Date | string | number;
  backoff?: Partial<RetryBackoffConfig>;
}

export interface RecordRetrySuccessOptions {
  now?: Date | string | number;
  incrementAttempt?: boolean;
}

export interface RetryQueueFilter {
  status?: RetryItemStatus | readonly RetryItemStatus[];
  ids?: readonly string[];
  kind?: string;
  platform?: string;
  agent?: string;
  tags?: readonly string[];
  tagMode?: "any" | "all";
  errorCode?: string;
  search?: string;
  quarantinedBefore?: Date | string | number;
  quarantinedAfter?: Date | string | number;
  updatedBefore?: Date | string | number;
  updatedAfter?: Date | string | number;
  dueOnly?: boolean;
  now?: Date | string | number;
  limit?: number;
}

export interface ReplayDeadLetterOptions {
  now?: Date | string | number;
  scheduleAt?: Date | string | number;
  resetAttempts?: boolean;
  maxAttempts?: number;
  clearErrors?: boolean;
  force?: boolean;
  dryRun?: boolean;
}

export interface ReplayBatchResult {
  items: RetryQueueItem[];
  replayed: RetryQueueItem[];
  replayedIds: string[];
  skippedIds: string[];
  dryRun: boolean;
}

export interface PruneRetryItemsOptions {
  statuses?: readonly RetryItemStatus[];
  ids?: readonly string[];
  kind?: string;
  platform?: string;
  agent?: string;
  errorCode?: string;
  olderThanMs?: number;
  before?: Date | string | number;
  now?: Date | string | number;
  dryRun?: boolean;
}

export interface PruneRetryItemsResult {
  kept: RetryQueueItem[];
  pruned: RetryQueueItem[];
  prunedIds: string[];
  dryRun: boolean;
}

export interface RetryQueueSummary {
  total: number;
  counts: Record<RetryItemStatus, number>;
  dueNow: number;
  byKind: Record<string, number>;
  byPlatform: Record<string, number>;
  byErrorCode: Record<string, number>;
  oldestPendingAt: string | null;
  oldestDeadLetterAt: string | null;
}

export interface RetryQueueParseResult {
  items: RetryQueueItem[];
  corruptLines: number[];
  totalLines: number;
  duplicateIdsCollapsed: number;
}

export interface RetryQueueLoadResult extends RetryQueueParseResult {
  filePath: string;
  exists: boolean;
}

export interface ProcessDueItemOutcome {
  id: string;
  status: RetryItemStatus;
  attempts: number;
  error?: string;
  nextAttemptAt: string | null;
}

export interface ProcessDueOptions {
  now?: Date | string | number;
  kind?: string;
  platform?: string;
  agent?: string;
  tags?: readonly string[];
  limit?: number;
  backoff?: Partial<RetryBackoffConfig>;
}

export interface ProcessDueResult {
  processed: number;
  succeededIds: string[];
  retriedIds: string[];
  quarantinedIds: string[];
  outcomes: ProcessDueItemOutcome[];
}

export class RetryQueueError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "RetryQueueError";
    this.code = code;
  }
}

export function getDefaultRetryQueuePath(homeDir?: string): string {
  const base = homeDir?.trim() ? homeDir.trim() : getConfigDir();
  return join(base, DEFAULT_RETRY_QUEUE_FILENAME);
}

export function normalizeUtcTimestamp(value?: Date | string | number): string {
  const date = toUtcDate(value);
  return date.toISOString();
}

function toUtcDate(value?: Date | string | number): Date {
  if (value === undefined) return new Date();
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) {
      throw new RetryQueueError("invalid_timestamp", "Timestamp Date is invalid");
    }
    return new Date(value.getTime());
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new RetryQueueError("invalid_timestamp", `Invalid numeric timestamp: ${value}`);
    }
    return new Date(value);
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new RetryQueueError("invalid_timestamp", "Timestamp string cannot be empty");
  }
  const parsed = new Date(trimmed);
  if (!Number.isFinite(parsed.getTime())) {
    throw new RetryQueueError("invalid_timestamp", `Invalid ISO timestamp: ${value}`);
  }
  return parsed;
}

function normalizeOptionalString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function normalizeTags(tags?: readonly string[]): string[] {
  if (!tags || tags.length === 0) return [];
  const seen = new Set<string>();
  for (const raw of tags) {
    if (typeof raw !== "string") continue;
    const cleaned = raw.trim().toLowerCase();
    if (cleaned) seen.add(cleaned);
  }
  return [...seen].sort();
}

function sanitizeJsonValue(value: unknown): unknown {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    return Object.is(value, -0) ? 0 : value;
  }
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => sanitizeJsonValue(entry));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record).sort()) {
      const val = record[key];
      if (val === undefined) continue;
      out[key] = sanitizeJsonValue(val);
    }
    return out;
  }
  return String(value);
}

function sanitizePayload(payload?: Record<string, unknown>): Record<string, unknown> {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return {};
  }
  return sanitizeJsonValue(payload) as Record<string, unknown>;
}

export function resolveBackoffConfig(
  config?: Partial<RetryBackoffConfig>,
): RetryBackoffConfig {
  const baseDelayMs =
    config?.baseDelayMs !== undefined ? config.baseDelayMs : DEFAULT_RETRY_BACKOFF.baseDelayMs;
  const factor = config?.factor !== undefined ? config.factor : DEFAULT_RETRY_BACKOFF.factor;
  const maxDelayMs =
    config?.maxDelayMs !== undefined ? config.maxDelayMs : DEFAULT_RETRY_BACKOFF.maxDelayMs;
  const jitterRatio =
    config?.jitterRatio !== undefined ? config.jitterRatio : DEFAULT_RETRY_BACKOFF.jitterRatio;

  if (!Number.isFinite(baseDelayMs) || baseDelayMs < 0) {
    throw new RetryQueueError("invalid_backoff", `baseDelayMs must be >= 0 (got ${baseDelayMs})`);
  }
  if (!Number.isFinite(factor) || factor < 1) {
    throw new RetryQueueError("invalid_backoff", `factor must be >= 1 (got ${factor})`);
  }
  if (!Number.isFinite(maxDelayMs) || maxDelayMs < 0) {
    throw new RetryQueueError("invalid_backoff", `maxDelayMs must be >= 0 (got ${maxDelayMs})`);
  }
  if (!Number.isFinite(jitterRatio) || jitterRatio < 0 || jitterRatio > 1) {
    throw new RetryQueueError(
      "invalid_backoff",
      `jitterRatio must be in [0, 1] (got ${jitterRatio})`,
    );
  }
  return { baseDelayMs, factor, maxDelayMs, jitterRatio };
}

export function computeBackoffDelayMs(
  attempt: number,
  config?: Partial<RetryBackoffConfig>,
  deterministicKey?: string,
): number {
  if (!Number.isInteger(attempt) || attempt < 1) {
    throw new RetryQueueError("invalid_attempt", `attempt must be an integer >= 1 (got ${attempt})`);
  }
  const resolved = resolveBackoffConfig(config);
  const raw = Math.min(
    resolved.maxDelayMs,
    Math.round(resolved.baseDelayMs * Math.pow(resolved.factor, attempt - 1)),
  );
  if (resolved.jitterRatio === 0 || raw === 0) {
    return raw;
  }
  const digest = createHash("sha256")
    .update(`${deterministicKey ?? ""}:${attempt}`, "utf-8")
    .digest();
  const unit = digest.readUInt32BE(0) / 0xffffffff;
  const jittered = Math.round(raw * (1 + unit * resolved.jitterRatio));
  return Math.min(resolved.maxDelayMs, jittered);
}

export function cloneRetryItem(item: RetryQueueItem): RetryQueueItem {
  return {
    schemaVersion: item.schemaVersion,
    id: item.id,
    kind: item.kind,
    platform: item.platform,
    agent: item.agent,
    status: item.status,
    payload: sanitizePayload(item.payload),
    tags: [...item.tags],
    attempts: item.attempts,
    maxAttempts: item.maxAttempts,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    nextAttemptAt: item.nextAttemptAt,
    lastAttemptAt: item.lastAttemptAt,
    quarantinedAt: item.quarantinedAt,
    succeededAt: item.succeededAt,
    lastError: item.lastError,
    lastErrorCode: item.lastErrorCode,
    replayedCount: item.replayedCount,
    errors: item.errors.map((entry) => ({ ...entry })),
  };
}

export function serializeRetryItem(item: RetryQueueItem): string {
  const canonical: Record<string, unknown> = {
    agent: item.agent,
    attempts: item.attempts,
    createdAt: item.createdAt,
    errors: item.errors.map((entry) => ({
      at: entry.at,
      attempt: entry.attempt,
      code: entry.code,
      message: entry.message,
      retryable: entry.retryable,
    })),
    id: item.id,
    kind: item.kind,
    lastAttemptAt: item.lastAttemptAt,
    lastError: item.lastError,
    lastErrorCode: item.lastErrorCode,
    maxAttempts: item.maxAttempts,
    nextAttemptAt: item.nextAttemptAt,
    payload: sanitizePayload(item.payload),
    platform: item.platform,
    quarantinedAt: item.quarantinedAt,
    replayedCount: item.replayedCount,
    schemaVersion: item.schemaVersion,
    status: item.status,
    succeededAt: item.succeededAt,
    tags: [...item.tags],
    updatedAt: item.updatedAt,
  };
  return JSON.stringify(canonical);
}

export function createRetryItem(input: EnqueueRetryItemInput): RetryQueueItem {
  const id = input.id.trim();
  if (!id) {
    throw new RetryQueueError("invalid_id", "Retry queue item id cannot be empty");
  }
  const kind = input.kind.trim();
  if (!kind) {
    throw new RetryQueueError("invalid_kind", "Retry queue item kind cannot be empty");
  }
  const maxAttempts = input.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new RetryQueueError(
      "invalid_max_attempts",
      `maxAttempts must be an integer >= 1 (got ${maxAttempts})`,
    );
  }
  const nowIso = normalizeUtcTimestamp(input.now);
  const nextAttemptAt =
    input.scheduleAt !== undefined ? normalizeUtcTimestamp(input.scheduleAt) : nowIso;

  return {
    schemaVersion: RETRY_QUEUE_SCHEMA_VERSION,
    id,
    kind,
    platform: normalizeOptionalString(input.platform),
    agent: normalizeOptionalString(input.agent),
    status: "pending",
    payload: sanitizePayload(input.payload),
    tags: normalizeTags(input.tags),
    attempts: 0,
    maxAttempts,
    createdAt: nowIso,
    updatedAt: nowIso,
    nextAttemptAt,
    lastAttemptAt: null,
    quarantinedAt: null,
    succeededAt: null,
    lastError: null,
    lastErrorCode: null,
    replayedCount: 0,
    errors: [],
  };
}

export function recordRetryFailure(
  item: RetryQueueItem,
  failure: RecordRetryFailureInput,
): RetryQueueItem {
  if (item.status === "succeeded") {
    throw new RetryQueueError(
      "already_succeeded",
      `Cannot record failure for succeeded item ${item.id}`,
    );
  }
  if (item.status === "dead_letter") {
    throw new RetryQueueError(
      "already_dead_letter",
      `Cannot record failure for dead-letter item ${item.id}; replay it first`,
    );
  }

  const nowDate = toUtcDate(failure.now);
  const nowIso = nowDate.toISOString();
  const message = failure.message.trim() || "Unknown error";
  const code = normalizeOptionalString(failure.code);
  const retryable = failure.retryable ?? true;
  const nextAttempts = item.attempts + 1;

  const errorEntry: RetryErrorEntry = {
    attempt: nextAttempts,
    at: nowIso,
    code,
    message,
    retryable,
  };

  const shouldQuarantine = !retryable || nextAttempts >= item.maxAttempts;
  let nextAttemptAt: string | null = null;
  if (!shouldQuarantine) {
    const backoff = resolveBackoffConfig(failure.backoff);
    const delayMs =
      failure.retryAfterMs !== undefined && Number.isFinite(failure.retryAfterMs)
        ? Math.min(backoff.maxDelayMs, Math.max(0, Math.round(failure.retryAfterMs)))
        : computeBackoffDelayMs(nextAttempts, backoff, item.id);
    nextAttemptAt = new Date(nowDate.getTime() + delayMs).toISOString();
  }

  return {
    ...cloneRetryItem(item),
    status: shouldQuarantine ? "dead_letter" : "retry",
    attempts: nextAttempts,
    updatedAt: nowIso,
    lastAttemptAt: nowIso,
    nextAttemptAt,
    quarantinedAt: shouldQuarantine ? nowIso : null,
    lastError: message,
    lastErrorCode: code,
    errors: [...item.errors.map((entry) => ({ ...entry })), errorEntry],
  };
}

export function recordRetrySuccess(
  item: RetryQueueItem,
  options?: RecordRetrySuccessOptions,
): RetryQueueItem {
  if (item.status === "dead_letter") {
    throw new RetryQueueError(
      "already_dead_letter",
      `Cannot mark dead-letter item ${item.id} succeeded without replaying it first`,
    );
  }
  const nowIso = normalizeUtcTimestamp(options?.now);
  const incrementAttempt = options?.incrementAttempt ?? true;
  const attempts = incrementAttempt ? item.attempts + 1 : item.attempts;

  return {
    ...cloneRetryItem(item),
    status: "succeeded",
    attempts,
    updatedAt: nowIso,
    lastAttemptAt: nowIso,
    nextAttemptAt: null,
    quarantinedAt: null,
    succeededAt: nowIso,
  };
}

export function isRetryItemDue(item: RetryQueueItem, now?: Date | string | number): boolean {
  if (item.status !== "pending" && item.status !== "retry") {
    return false;
  }
  if (!item.nextAttemptAt) return true;
  const nowMs = toUtcDate(now).getTime();
  const nextMs = toUtcDate(item.nextAttemptAt).getTime();
  return nextMs <= nowMs;
}

export function replayDeadLetterItem(
  item: RetryQueueItem,
  options?: ReplayDeadLetterOptions,
): RetryQueueItem {
  if (item.status !== "dead_letter" && !options?.force) {
    throw new RetryQueueError(
      "not_dead_letter",
      `Item ${item.id} has status "${item.status}" and is not in dead_letter`,
    );
  }

  const nowIso = normalizeUtcTimestamp(options?.now);
  const nextAttemptAt =
    options?.scheduleAt !== undefined ? normalizeUtcTimestamp(options.scheduleAt) : nowIso;
  const resetAttempts = options?.resetAttempts ?? true;

  let maxAttempts = options?.maxAttempts ?? item.maxAttempts;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new RetryQueueError(
      "invalid_max_attempts",
      `maxAttempts must be an integer >= 1 (got ${maxAttempts})`,
    );
  }

  const attempts = resetAttempts ? 0 : item.attempts;
  if (!resetAttempts && maxAttempts <= attempts) {
    maxAttempts = attempts + 1;
  }

  return {
    ...cloneRetryItem(item),
    status: "pending",
    attempts,
    maxAttempts,
    updatedAt: nowIso,
    nextAttemptAt,
    quarantinedAt: null,
    succeededAt: null,
    replayedCount: item.replayedCount + 1,
    errors: options?.clearErrors ? [] : item.errors.map((entry) => ({ ...entry })),
  };
}

function sortItemsDeterministic(items: RetryQueueItem[]): RetryQueueItem[] {
  return [...items].sort((a, b) => {
    const aDue = a.nextAttemptAt ?? a.createdAt;
    const bDue = b.nextAttemptAt ?? b.createdAt;
    if (aDue !== bDue) return aDue.localeCompare(bDue);
    if (a.createdAt !== b.createdAt) return a.createdAt.localeCompare(b.createdAt);
    return a.id.localeCompare(b.id);
  });
}

function sortItemsForPersistence(items: RetryQueueItem[]): RetryQueueItem[] {
  return [...items].sort((a, b) => {
    if (a.createdAt !== b.createdAt) return a.createdAt.localeCompare(b.createdAt);
    return a.id.localeCompare(b.id);
  });
}

export function filterRetryItems(
  items: readonly RetryQueueItem[],
  filter?: RetryQueueFilter,
): RetryQueueItem[] {
  const f = filter ?? {};
  const statusSet =
    f.status === undefined
      ? null
      : new Set(Array.isArray(f.status) ? f.status : [f.status]);
  const idSet = f.ids && f.ids.length > 0 ? new Set(f.ids.map((id) => id.trim())) : null;
  const kindNorm = f.kind?.trim().toLowerCase() ?? null;
  const platformNorm = f.platform?.trim().toLowerCase() ?? null;
  const agentNorm = f.agent?.trim().toLowerCase() ?? null;
  const errorCodeNorm = f.errorCode?.trim().toLowerCase() ?? null;
  const searchNorm = f.search?.trim().toLowerCase() ?? null;
  const requiredTags = normalizeTags(f.tags);
  const tagMode = f.tagMode ?? "all";

  const qBeforeMs =
    f.quarantinedBefore !== undefined ? toUtcDate(f.quarantinedBefore).getTime() : null;
  const qAfterMs =
    f.quarantinedAfter !== undefined ? toUtcDate(f.quarantinedAfter).getTime() : null;
  const uBeforeMs = f.updatedBefore !== undefined ? toUtcDate(f.updatedBefore).getTime() : null;
  const uAfterMs = f.updatedAfter !== undefined ? toUtcDate(f.updatedAfter).getTime() : null;

  const matched: RetryQueueItem[] = [];
  for (const item of items) {
    if (statusSet && !statusSet.has(item.status)) continue;
    if (idSet && !idSet.has(item.id)) continue;
    if (kindNorm && item.kind.toLowerCase() !== kindNorm) continue;
    if (platformNorm && (item.platform?.toLowerCase() ?? "") !== platformNorm) continue;
    if (agentNorm && (item.agent?.toLowerCase() ?? "") !== agentNorm) continue;
    if (errorCodeNorm && (item.lastErrorCode?.toLowerCase() ?? "") !== errorCodeNorm) continue;

    if (requiredTags.length > 0) {
      const itemTagSet = new Set(item.tags);
      const ok =
        tagMode === "any"
          ? requiredTags.some((tag) => itemTagSet.has(tag))
          : requiredTags.every((tag) => itemTagSet.has(tag));
      if (!ok) continue;
    }

    if (qBeforeMs !== null || qAfterMs !== null) {
      if (!item.quarantinedAt) continue;
      const qMs = toUtcDate(item.quarantinedAt).getTime();
      if (qBeforeMs !== null && qMs > qBeforeMs) continue;
      if (qAfterMs !== null && qMs < qAfterMs) continue;
    }

    if (uBeforeMs !== null || uAfterMs !== null) {
      const uMs = toUtcDate(item.updatedAt).getTime();
      if (uBeforeMs !== null && uMs > uBeforeMs) continue;
      if (uAfterMs !== null && uMs < uAfterMs) continue;
    }

    if (f.dueOnly && !isRetryItemDue(item, f.now)) continue;

    if (searchNorm) {
      const haystack = [
        item.id,
        item.kind,
        item.platform ?? "",
        item.agent ?? "",
        item.lastError ?? "",
        item.lastErrorCode ?? "",
        item.tags.join(" "),
        JSON.stringify(item.payload),
      ]
        .join(" ")
        .toLowerCase();
      if (!haystack.includes(searchNorm)) continue;
    }

    matched.push(cloneRetryItem(item));
  }

  const sorted = sortItemsDeterministic(matched);
  if (f.limit !== undefined && Number.isInteger(f.limit) && f.limit >= 0) {
    return sorted.slice(0, f.limit);
  }
  return sorted;
}

export function selectDueRetryItems(
  items: readonly RetryQueueItem[],
  options?: Omit<RetryQueueFilter, "dueOnly" | "status">,
): RetryQueueItem[] {
  return filterRetryItems(items, {
    ...options,
    status: ["pending", "retry"],
    dueOnly: true,
  });
}

export function replayDeadLetterBatch(
  items: readonly RetryQueueItem[],
  filter?: Omit<RetryQueueFilter, "status">,
  options?: ReplayDeadLetterOptions,
): ReplayBatchResult {
  const dryRun = options?.dryRun ?? false;
  const targetCandidates = filterRetryItems(items, {
    ...filter,
    status: options?.force ? undefined : "dead_letter",
  });
  const targetIdSet = new Set(targetCandidates.map((entry) => entry.id));

  const nextItems: RetryQueueItem[] = [];
  const replayed: RetryQueueItem[] = [];
  const replayedIds: string[] = [];
  const skippedIds: string[] = [];

  for (const item of items) {
    if (!targetIdSet.has(item.id)) {
      nextItems.push(cloneRetryItem(item));
      continue;
    }
    if (item.status !== "dead_letter" && !options?.force) {
      skippedIds.push(item.id);
      nextItems.push(cloneRetryItem(item));
      continue;
    }
    const updated = replayDeadLetterItem(item, options);
    replayed.push(updated);
    replayedIds.push(updated.id);
    nextItems.push(dryRun ? cloneRetryItem(item) : updated);
  }

  return {
    items: nextItems,
    replayed,
    replayedIds,
    skippedIds,
    dryRun,
  };
}

export function pruneRetryItems(
  items: readonly RetryQueueItem[],
  options?: PruneRetryItemsOptions,
): PruneRetryItemsResult {
  const dryRun = options?.dryRun ?? false;
  const statuses =
    options?.statuses && options.statuses.length > 0
      ? new Set(options.statuses)
      : new Set<RetryItemStatus>(["dead_letter"]);
  const idSet =
    options?.ids && options.ids.length > 0
      ? new Set(options.ids.map((id) => id.trim()))
      : null;
  const kindNorm = options?.kind?.trim().toLowerCase() ?? null;
  const platformNorm = options?.platform?.trim().toLowerCase() ?? null;
  const agentNorm = options?.agent?.trim().toLowerCase() ?? null;
  const errorCodeNorm = options?.errorCode?.trim().toLowerCase() ?? null;

  let cutoffMs: number | null = null;
  if (options?.before !== undefined) {
    cutoffMs = toUtcDate(options.before).getTime();
  } else if (options?.olderThanMs !== undefined) {
    if (!Number.isFinite(options.olderThanMs) || options.olderThanMs < 0) {
      throw new RetryQueueError(
        "invalid_older_than",
        `olderThanMs must be >= 0 (got ${options.olderThanMs})`,
      );
    }
    cutoffMs = toUtcDate(options.now).getTime() - options.olderThanMs;
  }

  const kept: RetryQueueItem[] = [];
  const pruned: RetryQueueItem[] = [];
  const prunedIds: string[] = [];

  for (const item of items) {
    let matches = statuses.has(item.status);
    if (matches && idSet && !idSet.has(item.id)) matches = false;
    if (matches && kindNorm && item.kind.toLowerCase() !== kindNorm) matches = false;
    if (matches && platformNorm && (item.platform?.toLowerCase() ?? "") !== platformNorm) {
      matches = false;
    }
    if (matches && agentNorm && (item.agent?.toLowerCase() ?? "") !== agentNorm) matches = false;
    if (matches && errorCodeNorm && (item.lastErrorCode?.toLowerCase() ?? "") !== errorCodeNorm) {
      matches = false;
    }
    if (matches && cutoffMs !== null) {
      const refIso = item.quarantinedAt ?? item.succeededAt ?? item.updatedAt;
      const refMs = toUtcDate(refIso).getTime();
      if (refMs > cutoffMs) matches = false;
    }

    if (matches) {
      pruned.push(cloneRetryItem(item));
      prunedIds.push(item.id);
      if (dryRun) {
        kept.push(cloneRetryItem(item));
      }
    } else {
      kept.push(cloneRetryItem(item));
    }
  }

  return { kept, pruned, prunedIds, dryRun };
}

export function summarizeRetryQueue(
  items: readonly RetryQueueItem[],
  now?: Date | string | number,
): RetryQueueSummary {
  const counts: Record<RetryItemStatus, number> = {
    pending: 0,
    retry: 0,
    dead_letter: 0,
    succeeded: 0,
  };
  const byKind: Record<string, number> = {};
  const byPlatform: Record<string, number> = {};
  const byErrorCode: Record<string, number> = {};
  let dueNow = 0;
  let oldestPendingAt: string | null = null;
  let oldestDeadLetterAt: string | null = null;

  for (const item of items) {
    counts[item.status] += 1;
    byKind[item.kind] = (byKind[item.kind] ?? 0) + 1;
    if (item.platform) {
      byPlatform[item.platform] = (byPlatform[item.platform] ?? 0) + 1;
    }
    if (item.lastErrorCode) {
      byErrorCode[item.lastErrorCode] = (byErrorCode[item.lastErrorCode] ?? 0) + 1;
    }
    if (isRetryItemDue(item, now)) {
      dueNow += 1;
    }
    if (item.status === "pending" || item.status === "retry") {
      if (oldestPendingAt === null || item.createdAt < oldestPendingAt) {
        oldestPendingAt = item.createdAt;
      }
    }
    if (item.status === "dead_letter") {
      const qAt = item.quarantinedAt ?? item.updatedAt;
      if (oldestDeadLetterAt === null || qAt < oldestDeadLetterAt) {
        oldestDeadLetterAt = qAt;
      }
    }
  }

  return {
    total: items.length,
    counts,
    dueNow,
    byKind: sortRecordKeys(byKind),
    byPlatform: sortRecordKeys(byPlatform),
    byErrorCode: sortRecordKeys(byErrorCode),
    oldestPendingAt,
    oldestDeadLetterAt,
  };
}

function sortRecordKeys(map: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const key of Object.keys(map).sort()) {
    out[key] = map[key]!;
  }
  return out;
}

function parseErrorEntry(raw: unknown): RetryErrorEntry | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const attempt = obj.attempt;
  const at = obj.at;
  const message = obj.message;
  const retryable = obj.retryable;
  if (
    typeof attempt !== "number" ||
    !Number.isInteger(attempt) ||
    attempt < 1 ||
    typeof at !== "string" ||
    typeof message !== "string" ||
    typeof retryable !== "boolean"
  ) {
    return null;
  }
  try {
    return {
      attempt,
      at: normalizeUtcTimestamp(at),
      code: normalizeOptionalString(obj.code),
      message,
      retryable,
    };
  } catch {
    return null;
  }
}

function parseRetryItemObject(raw: unknown): RetryQueueItem | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;

  const id = typeof obj.id === "string" ? obj.id.trim() : "";
  const kind = typeof obj.kind === "string" ? obj.kind.trim() : "";
  const status = typeof obj.status === "string" ? obj.status : "";
  if (!id || !kind || !VALID_STATUS_SET.has(status)) return null;

  const attempts = obj.attempts;
  const maxAttempts = obj.maxAttempts;
  const replayedCount = obj.replayedCount ?? 0;
  const schemaVersion = obj.schemaVersion ?? RETRY_QUEUE_SCHEMA_VERSION;
  if (
    typeof attempts !== "number" ||
    !Number.isInteger(attempts) ||
    attempts < 0 ||
    typeof maxAttempts !== "number" ||
    !Number.isInteger(maxAttempts) ||
    maxAttempts < 1 ||
    typeof replayedCount !== "number" ||
    !Number.isInteger(replayedCount) ||
    replayedCount < 0 ||
    typeof schemaVersion !== "number" ||
    !Number.isInteger(schemaVersion) ||
    schemaVersion < 1
  ) {
    return null;
  }

  if (typeof obj.createdAt !== "string" || typeof obj.updatedAt !== "string") {
    return null;
  }

  const rawPayload = obj.payload;
  if (
    rawPayload !== undefined &&
    (typeof rawPayload !== "object" || rawPayload === null || Array.isArray(rawPayload))
  ) {
    return null;
  }

  const rawErrors = Array.isArray(obj.errors) ? obj.errors : [];
  const errors: RetryErrorEntry[] = [];
  for (const entry of rawErrors) {
    const parsedEntry = parseErrorEntry(entry);
    if (!parsedEntry) return null;
    errors.push(parsedEntry);
  }

  try {
    const createdAt = normalizeUtcTimestamp(obj.createdAt);
    const updatedAt = normalizeUtcTimestamp(obj.updatedAt);
    const nextAttemptAt =
      typeof obj.nextAttemptAt === "string" ? normalizeUtcTimestamp(obj.nextAttemptAt) : null;
    const lastAttemptAt =
      typeof obj.lastAttemptAt === "string" ? normalizeUtcTimestamp(obj.lastAttemptAt) : null;
    const quarantinedAt =
      typeof obj.quarantinedAt === "string" ? normalizeUtcTimestamp(obj.quarantinedAt) : null;
    const succeededAt =
      typeof obj.succeededAt === "string" ? normalizeUtcTimestamp(obj.succeededAt) : null;

    return {
      schemaVersion,
      id,
      kind,
      platform: normalizeOptionalString(obj.platform),
      agent: normalizeOptionalString(obj.agent),
      status: status as RetryItemStatus,
      payload: sanitizePayload(rawPayload as Record<string, unknown> | undefined),
      tags: Array.isArray(obj.tags) ? normalizeTags(obj.tags as string[]) : [],
      attempts,
      maxAttempts,
      createdAt,
      updatedAt,
      nextAttemptAt,
      lastAttemptAt,
      quarantinedAt,
      succeededAt,
      lastError: normalizeOptionalString(obj.lastError),
      lastErrorCode: normalizeOptionalString(obj.lastErrorCode),
      replayedCount,
      errors,
    };
  } catch {
    return null;
  }
}

export function parseRetryQueueJsonl(content: string): RetryQueueParseResult {
  const byId = new Map<string, RetryQueueItem>();
  const corruptLines: number[] = [];
  let totalLines = 0;
  let duplicateIdsCollapsed = 0;

  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!line) continue;
    totalLines += 1;
    const lineNo = i + 1;

    try {
      const parsed = JSON.parse(line);
      const item = parseRetryItemObject(parsed);
      if (!item) {
        corruptLines.push(lineNo);
        continue;
      }
      if (byId.has(item.id)) {
        duplicateIdsCollapsed += 1;
      }
      byId.set(item.id, item);
    } catch {
      corruptLines.push(lineNo);
    }
  }

  return {
    items: sortItemsForPersistence([...byId.values()]),
    corruptLines,
    totalLines,
    duplicateIdsCollapsed,
  };
}

export function loadRetryQueueFile(filePath: string): RetryQueueLoadResult {
  if (!existsSync(filePath)) {
    return {
      filePath,
      exists: false,
      items: [],
      corruptLines: [],
      totalLines: 0,
      duplicateIdsCollapsed: 0,
    };
  }
  const content = readFileSync(filePath, "utf-8");
  const parsed = parseRetryQueueJsonl(content);
  return {
    filePath,
    exists: true,
    ...parsed,
  };
}

export function saveRetryQueueFile(filePath: string, items: readonly RetryQueueItem[]): void {
  const dir = dirname(filePath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  const sorted = sortItemsForPersistence([...items]);
  const body =
    sorted.length === 0 ? "" : sorted.map((item) => serializeRetryItem(item)).join("\n") + "\n";

  const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
  try {
    writeFileSync(tmp, body, "utf-8");
    renameSync(tmp, filePath);
  } catch (err) {
    try {
      if (existsSync(tmp)) unlinkSync(tmp);
    } catch {
      // Ignore temp cleanup failure
    }
    throw err;
  }
}

export function appendRetryQueueItem(filePath: string, item: RetryQueueItem): void {
  const dir = dirname(filePath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  appendFileSync(filePath, serializeRetryItem(item) + "\n", "utf-8");
}

export interface RetryQueueStoreOptions {
  backoff?: Partial<RetryBackoffConfig>;
  defaultMaxAttempts?: number;
  now?: () => Date | string | number;
}

export class RetryQueueStore {
  readonly filePath: string;
  readonly backoff: RetryBackoffConfig;
  readonly defaultMaxAttempts: number;
  private readonly clock: () => Date | string | number;

  constructor(filePath?: string, options?: RetryQueueStoreOptions) {
    this.filePath = filePath?.trim() ? filePath.trim() : getDefaultRetryQueuePath();
    this.backoff = resolveBackoffConfig(options?.backoff);
    const maxAttempts = options?.defaultMaxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
      throw new RetryQueueError(
        "invalid_max_attempts",
        `defaultMaxAttempts must be an integer >= 1 (got ${maxAttempts})`,
      );
    }
    this.defaultMaxAttempts = maxAttempts;
    this.clock = options?.now ?? (() => new Date());
  }

  load(): RetryQueueLoadResult {
    return loadRetryQueueFile(this.filePath);
  }

  save(items: readonly RetryQueueItem[]): void {
    saveRetryQueueFile(this.filePath, items);
  }

  enqueue(input: EnqueueRetryItemInput): RetryQueueItem {
    const loaded = this.load();
    if (loaded.items.some((existing) => existing.id === input.id.trim())) {
      throw new RetryQueueError(
        "duplicate_id",
        `Retry queue item already exists with id: ${input.id.trim()}`,
      );
    }
    const item = createRetryItem({
      ...input,
      maxAttempts: input.maxAttempts ?? this.defaultMaxAttempts,
      now: input.now ?? this.clock(),
    });
    this.save([...loaded.items, item]);
    return item;
  }

  get(id: string): RetryQueueItem | null {
    const trimmed = id.trim();
    const loaded = this.load();
    const found = loaded.items.find((item) => item.id === trimmed);
    return found ? cloneRetryItem(found) : null;
  }

  list(filter?: RetryQueueFilter): RetryQueueItem[] {
    const loaded = this.load();
    return filterRetryItems(loaded.items, {
      ...filter,
      now: filter?.now ?? this.clock(),
    });
  }

  getDue(options?: Omit<RetryQueueFilter, "dueOnly" | "status">): RetryQueueItem[] {
    const loaded = this.load();
    return selectDueRetryItems(loaded.items, {
      ...options,
      now: options?.now ?? this.clock(),
    });
  }

  markFailure(id: string, failure: RecordRetryFailureInput): RetryQueueItem {
    const loaded = this.load();
    const idx = loaded.items.findIndex((item) => item.id === id.trim());
    if (idx === -1) {
      throw new RetryQueueError("not_found", `Retry queue item not found: ${id}`);
    }
    const updated = recordRetryFailure(loaded.items[idx]!, {
      ...failure,
      now: failure.now ?? this.clock(),
      backoff: failure.backoff ?? this.backoff,
    });
    const nextItems = [...loaded.items];
    nextItems[idx] = updated;
    this.save(nextItems);
    return updated;
  }

  markSuccess(id: string, options?: RecordRetrySuccessOptions): RetryQueueItem {
    const loaded = this.load();
    const idx = loaded.items.findIndex((item) => item.id === id.trim());
    if (idx === -1) {
      throw new RetryQueueError("not_found", `Retry queue item not found: ${id}`);
    }
    const updated = recordRetrySuccess(loaded.items[idx]!, {
      ...options,
      now: options?.now ?? this.clock(),
    });
    const nextItems = [...loaded.items];
    nextItems[idx] = updated;
    this.save(nextItems);
    return updated;
  }

  replayDeadLetter(
    filter?: Omit<RetryQueueFilter, "status">,
    options?: ReplayDeadLetterOptions,
  ): ReplayBatchResult {
    const loaded = this.load();
    const result = replayDeadLetterBatch(loaded.items, filter, {
      ...options,
      now: options?.now ?? this.clock(),
    });
    if (!result.dryRun && result.replayedIds.length > 0) {
      this.save(result.items);
    }
    return result;
  }

  prune(options?: PruneRetryItemsOptions): PruneRetryItemsResult {
    const loaded = this.load();
    const result = pruneRetryItems(loaded.items, {
      ...options,
      now: options?.now ?? this.clock(),
    });
    if (!result.dryRun && result.prunedIds.length > 0) {
      this.save(result.kept);
    }
    return result;
  }

  summarize(now?: Date | string | number): RetryQueueSummary {
    const loaded = this.load();
    return summarizeRetryQueue(loaded.items, now ?? this.clock());
  }

  async processDue(
    handler: (item: RetryQueueItem) => void | Promise<void>,
    options?: ProcessDueOptions,
  ): Promise<ProcessDueResult> {
    const nowValue = options?.now ?? this.clock();
    const due = this.getDue({
      kind: options?.kind,
      platform: options?.platform,
      agent: options?.agent,
      tags: options?.tags,
      limit: options?.limit,
      now: nowValue,
    });

    const succeededIds: string[] = [];
    const retriedIds: string[] = [];
    const quarantinedIds: string[] = [];
    const outcomes: ProcessDueItemOutcome[] = [];

    for (const item of due) {
      try {
        await handler(cloneRetryItem(item));
        const done = this.markSuccess(item.id, { now: nowValue });
        succeededIds.push(done.id);
        outcomes.push({
          id: done.id,
          status: done.status,
          attempts: done.attempts,
          nextAttemptAt: done.nextAttemptAt,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const code =
          err && typeof err === "object" && "code" in err && typeof err.code === "string"
            ? err.code
            : null;
        const retryable =
          err && typeof err === "object" && "retryable" in err && typeof err.retryable === "boolean"
            ? err.retryable
            : true;
        const failed = this.markFailure(item.id, {
          message,
          code,
          retryable,
          now: nowValue,
          backoff: options?.backoff ?? this.backoff,
        });
        if (failed.status === "dead_letter") {
          quarantinedIds.push(failed.id);
        } else {
          retriedIds.push(failed.id);
        }
        outcomes.push({
          id: failed.id,
          status: failed.status,
          attempts: failed.attempts,
          error: failed.lastError ?? message,
          nextAttemptAt: failed.nextAttemptAt,
        });
      }
    }

    return {
      processed: due.length,
      succeededIds,
      retriedIds,
      quarantinedIds,
      outcomes,
    };
  }
}

// Offline dead-letter queue inspector, dry-run replay, and prune operations
// backing the molt-dlq CLI (src/dlq-cli.ts).

import {
  filterRetryItems,
  getDefaultRetryQueuePath,
  loadRetryQueueFile,
  pruneRetryItems,
  replayDeadLetterBatch,
  saveRetryQueueFile,
  summarizeRetryQueue,
  VALID_RETRY_STATUSES,
  type RetryItemStatus,
  type RetryQueueItem,
  type RetryQueueSummary,
} from "./retry-queue.ts";

export type DlqCommand = "list" | "summary" | "replay" | "prune";

export interface DlqFilterOptions {
  homeDir?: string;
  filePath?: string;
  status?: RetryItemStatus | "all";
  ids?: readonly string[];
  kind?: string;
  platform?: string;
  agent?: string;
  errorCode?: string;
  tags?: readonly string[];
  search?: string;
  limit?: number;
  nowIso?: string;
}

export interface DlqListReport {
  ok: boolean;
  command: "list";
  filePath: string;
  exists: boolean;
  corruptLines: number[];
  duplicateIdsCollapsed: number;
  matchedCount: number;
  totalCount: number;
  summary: RetryQueueSummary;
  items: RetryQueueItem[];
}

export interface DlqSummaryReport {
  ok: boolean;
  command: "summary";
  filePath: string;
  exists: boolean;
  corruptLines: number[];
  duplicateIdsCollapsed: number;
  summary: RetryQueueSummary;
}

export interface DlqReplayOptions extends DlqFilterOptions {
  dryRun?: boolean;
  resetAttempts?: boolean;
  maxAttempts?: number;
  clearErrors?: boolean;
  scheduleAtIso?: string;
}

export interface DlqReplayReport {
  ok: boolean;
  command: "replay";
  filePath: string;
  exists: boolean;
  dryRun: boolean;
  corruptLines: number[];
  replayedCount: number;
  replayedIds: string[];
  replayed: RetryQueueItem[];
  summaryAfter: RetryQueueSummary;
}

export interface DlqPruneOptions extends DlqFilterOptions {
  dryRun?: boolean;
  olderThanHours?: number;
  beforeIso?: string;
}

export interface DlqPruneReport {
  ok: boolean;
  command: "prune";
  filePath: string;
  exists: boolean;
  dryRun: boolean;
  corruptLines: number[];
  prunedCount: number;
  prunedIds: string[];
  keptCount: number;
  summaryAfter: RetryQueueSummary;
}

export function resolveDlqFilePath(options?: { homeDir?: string; filePath?: string }): string {
  if (options?.filePath?.trim()) {
    return options.filePath.trim();
  }
  return getDefaultRetryQueuePath(options?.homeDir);
}

export function parseStatusFilter(raw: string | undefined, fallback: RetryItemStatus | "all"): RetryItemStatus | "all" {
  if (!raw) return fallback;
  const norm = raw.trim().toLowerCase();
  if (norm === "all") return "all";
  if ((VALID_RETRY_STATUSES as readonly string[]).includes(norm)) {
    return norm as RetryItemStatus;
  }
  throw new Error(
    `Invalid --status value: ${raw}. Expected one of: all, ${VALID_RETRY_STATUSES.join(", ")}.`,
  );
}

export function runDlqList(options?: DlqFilterOptions): DlqListReport {
  const filePath = resolveDlqFilePath(options);
  const loaded = loadRetryQueueFile(filePath);
  const status = options?.status ?? "dead_letter";
  const matched = filterRetryItems(loaded.items, {
    status: status === "all" ? undefined : status,
    ids: options?.ids,
    kind: options?.kind,
    platform: options?.platform,
    agent: options?.agent,
    errorCode: options?.errorCode,
    tags: options?.tags,
    search: options?.search,
    limit: options?.limit,
    now: options?.nowIso,
  });
  const summary = summarizeRetryQueue(loaded.items, options?.nowIso);
  const ok = summary.counts.dead_letter === 0 && loaded.corruptLines.length === 0;

  return {
    ok,
    command: "list",
    filePath,
    exists: loaded.exists,
    corruptLines: loaded.corruptLines,
    duplicateIdsCollapsed: loaded.duplicateIdsCollapsed,
    matchedCount: matched.length,
    totalCount: loaded.items.length,
    summary,
    items: matched,
  };
}

export function runDlqSummary(options?: DlqFilterOptions): DlqSummaryReport {
  const filePath = resolveDlqFilePath(options);
  const loaded = loadRetryQueueFile(filePath);
  const summary = summarizeRetryQueue(loaded.items, options?.nowIso);
  const ok = summary.counts.dead_letter === 0 && loaded.corruptLines.length === 0;

  return {
    ok,
    command: "summary",
    filePath,
    exists: loaded.exists,
    corruptLines: loaded.corruptLines,
    duplicateIdsCollapsed: loaded.duplicateIdsCollapsed,
    summary,
  };
}

export function runDlqReplay(options?: DlqReplayOptions): DlqReplayReport {
  const filePath = resolveDlqFilePath(options);
  const loaded = loadRetryQueueFile(filePath);
  const dryRun = options?.dryRun ?? false;

  const result = replayDeadLetterBatch(
    loaded.items,
    {
      ids: options?.ids,
      kind: options?.kind,
      platform: options?.platform,
      agent: options?.agent,
      errorCode: options?.errorCode,
      tags: options?.tags,
      search: options?.search,
      limit: options?.limit,
    },
    {
      now: options?.nowIso,
      scheduleAt: options?.scheduleAtIso,
      resetAttempts: options?.resetAttempts ?? true,
      maxAttempts: options?.maxAttempts,
      clearErrors: options?.clearErrors ?? false,
      dryRun,
    },
  );

  if (!dryRun && result.replayedIds.length > 0) {
    saveRetryQueueFile(filePath, result.items);
  }

  const effectiveAfter = dryRun
    ? loaded.items.map((item) => {
        const preview = result.replayed.find((r) => r.id === item.id);
        return preview ?? item;
      })
    : result.items;

  const summaryAfter = summarizeRetryQueue(effectiveAfter, options?.nowIso);
  const ok = loaded.corruptLines.length === 0;

  return {
    ok,
    command: "replay",
    filePath,
    exists: loaded.exists,
    dryRun,
    corruptLines: loaded.corruptLines,
    replayedCount: result.replayedIds.length,
    replayedIds: result.replayedIds,
    replayed: result.replayed,
    summaryAfter,
  };
}

export function runDlqPrune(options?: DlqPruneOptions): DlqPruneReport {
  const filePath = resolveDlqFilePath(options);
  const loaded = loadRetryQueueFile(filePath);
  const dryRun = options?.dryRun ?? false;
  const status = options?.status ?? "dead_letter";
  const statuses: readonly RetryItemStatus[] =
    status === "all" ? VALID_RETRY_STATUSES : [status];

  const olderThanMs =
    options?.olderThanHours !== undefined ? options.olderThanHours * 3_600_000 : undefined;

  const result = pruneRetryItems(loaded.items, {
    statuses,
    ids: options?.ids,
    kind: options?.kind,
    platform: options?.platform,
    agent: options?.agent,
    errorCode: options?.errorCode,
    olderThanMs,
    before: options?.beforeIso,
    now: options?.nowIso,
    dryRun,
  });

  if (!dryRun && result.prunedIds.length > 0) {
    saveRetryQueueFile(filePath, result.kept);
  }

  const keptAfter = dryRun
    ? loaded.items.filter((item) => !result.prunedIds.includes(item.id))
    : result.kept;
  const summaryAfter = summarizeRetryQueue(keptAfter, options?.nowIso);
  const ok = loaded.corruptLines.length === 0;

  return {
    ok,
    command: "prune",
    filePath,
    exists: loaded.exists,
    dryRun,
    corruptLines: loaded.corruptLines,
    prunedCount: result.prunedIds.length,
    prunedIds: result.prunedIds,
    keptCount: keptAfter.length,
    summaryAfter,
  };
}

export function formatDlqListText(report: DlqListReport): string {
  const lines: string[] = [
    `molt-dlq list (${report.filePath})`,
    `Queue total: ${report.totalCount} (pending=${report.summary.counts.pending}, retry=${report.summary.counts.retry}, dead_letter=${report.summary.counts.dead_letter}, succeeded=${report.summary.counts.succeeded}, due=${report.summary.dueNow})`,
    `Matched items: ${report.matchedCount}`,
  ];
  if (report.corruptLines.length > 0) {
    lines.push(`Corrupt JSONL lines: ${report.corruptLines.join(", ")}`);
  }
  if (report.items.length === 0) {
    lines.push("No matching items.");
  } else {
    lines.push("");
    for (const item of report.items) {
      const meta = [
        item.status,
        item.kind,
        item.platform ?? "-",
        item.agent ?? "-",
        `attempts=${item.attempts}/${item.maxAttempts}`,
      ].join(" | ");
      const err = item.lastError
        ? ` | error=${item.lastErrorCode ? `[${item.lastErrorCode}] ` : ""}${item.lastError}`
        : "";
      lines.push(`- ${item.id} | ${meta}${err}`);
    }
  }
  return lines.join("\n") + "\n";
}

export function formatDlqSummaryText(report: DlqSummaryReport): string {
  const s = report.summary;
  const lines: string[] = [
    `molt-dlq summary (${report.filePath})`,
    `Exists: ${report.exists ? "yes" : "no"}`,
    `Total: ${s.total} | dueNow: ${s.dueNow}`,
    `Counts: pending=${s.counts.pending}, retry=${s.counts.retry}, dead_letter=${s.counts.dead_letter}, succeeded=${s.counts.succeeded}`,
    `Oldest pending: ${s.oldestPendingAt ?? "none"}`,
    `Oldest dead-letter: ${s.oldestDeadLetterAt ?? "none"}`,
  ];
  const errCodes = Object.entries(s.byErrorCode);
  if (errCodes.length > 0) {
    lines.push(`Error codes: ${errCodes.map(([k, v]) => `${k}=${v}`).join(", ")}`);
  }
  if (report.corruptLines.length > 0) {
    lines.push(`Corrupt JSONL lines: ${report.corruptLines.join(", ")}`);
  }
  return lines.join("\n") + "\n";
}

export function formatDlqReplayText(report: DlqReplayReport): string {
  const mode = report.dryRun ? "DRY-RUN" : "APPLIED";
  const lines: string[] = [
    `molt-dlq replay [${mode}] (${report.filePath})`,
    `Replayed: ${report.replayedCount}`,
  ];
  if (report.replayedIds.length > 0) {
    lines.push(`IDs: ${report.replayedIds.join(", ")}`);
  }
  lines.push(
    `Queue after: pending=${report.summaryAfter.counts.pending}, retry=${report.summaryAfter.counts.retry}, dead_letter=${report.summaryAfter.counts.dead_letter}`,
  );
  return lines.join("\n") + "\n";
}

export function formatDlqPruneText(report: DlqPruneReport): string {
  const mode = report.dryRun ? "DRY-RUN" : "APPLIED";
  const lines: string[] = [
    `molt-dlq prune [${mode}] (${report.filePath})`,
    `Pruned: ${report.prunedCount} | Kept: ${report.keptCount}`,
  ];
  if (report.prunedIds.length > 0) {
    lines.push(`Pruned IDs: ${report.prunedIds.join(", ")}`);
  }
  return lines.join("\n") + "\n";
}

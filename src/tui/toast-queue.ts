// Pure TUI toast notification queue with deterministic TTL expiry,
// deduplication, repeat counting, and max-stack bounds.

import { fitWidth, stripAnsi } from "./ansi.ts";

export type ToastLevel = "info" | "success" | "warn" | "error";

export interface ToastInput {
  message: string;
  level?: ToastLevel;
  ttlMs?: number;
  dedupeKey?: string;
}

export interface ToastItem {
  id: string;
  dedupeKey: string;
  level: ToastLevel;
  message: string;
  createdAtMs: number;
  updatedAtMs: number;
  expiresAtMs: number;
  ttlMs: number;
  repeatCount: number;
}

export interface ToastQueueConfig {
  maxVisible?: number;
  maxQueueSize?: number;
  defaultTtlMs?: number;
  minTtlMs?: number;
  maxTtlMs?: number;
}

export interface ToastQueueState {
  items: readonly ToastItem[];
  nextSeq: number;
  droppedCount: number;
  dedupedCount: number;
  expiredCount: number;
}

export interface VisibleToastsView {
  visible: ToastItem[];
  hiddenCount: number;
  totalActive: number;
  highestLevel: ToastLevel | null;
}

const DEFAULT_MAX_VISIBLE = 3;
const DEFAULT_MAX_QUEUE_SIZE = 10;
const DEFAULT_TTL_MS = 3500;
const DEFAULT_MIN_TTL_MS = 500;
const DEFAULT_MAX_TTL_MS = 60_000;

const LEVEL_SEVERITY: Record<ToastLevel, number> = {
  info: 0,
  success: 1,
  warn: 2,
  error: 3,
};

const LEVEL_TAG: Record<ToastLevel, string> = {
  info: "INFO",
  success: "OK",
  warn: "WARN",
  error: "ERR",
};

function safeFiniteMs(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.floor(value);
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

function normalizeMessage(raw: string): string {
  return stripAnsi(raw).replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
}

export function createToastQueueState(): ToastQueueState {
  return {
    items: [],
    nextSeq: 1,
    droppedCount: 0,
    dedupedCount: 0,
    expiredCount: 0,
  };
}

export function pruneExpiredToasts(state: ToastQueueState, nowMs: number): ToastQueueState {
  const safeNow = safeFiniteMs(nowMs, 0);
  const active: ToastItem[] = [];
  let expired = 0;

  for (const item of state.items) {
    if (safeNow >= item.expiresAtMs) {
      expired++;
    } else {
      active.push(item);
    }
  }

  if (expired === 0) return state;
  return {
    ...state,
    items: active,
    expiredCount: state.expiredCount + expired,
  };
}

function findEvictionIndex(items: readonly ToastItem[]): number {
  let victimIdx = 0;
  for (let i = 1; i < items.length; i++) {
    const candidate = items[i]!;
    const currentVictim = items[victimIdx]!;
    const candSev = LEVEL_SEVERITY[candidate.level];
    const victimSev = LEVEL_SEVERITY[currentVictim.level];
    if (
      candSev < victimSev ||
      (candSev === victimSev && candidate.updatedAtMs < currentVictim.updatedAtMs) ||
      (candSev === victimSev &&
        candidate.updatedAtMs === currentVictim.updatedAtMs &&
        candidate.createdAtMs < currentVictim.createdAtMs)
    ) {
      victimIdx = i;
    }
  }
  return victimIdx;
}

export function enqueueToast(
  state: ToastQueueState,
  input: ToastInput,
  nowMs: number,
  config: ToastQueueConfig = {},
): ToastQueueState {
  const safeNow = safeFiniteMs(nowMs, 0);
  const pruned = pruneExpiredToasts(state, safeNow);
  const cleanMessage = normalizeMessage(input.message);
  if (!cleanMessage) return pruned;

  const level: ToastLevel = input.level ?? "info";
  const minTtl = clampInt(config.minTtlMs, DEFAULT_MIN_TTL_MS, 1, 60_000);
  const maxTtl = clampInt(config.maxTtlMs, DEFAULT_MAX_TTL_MS, minTtl, 3_600_000);
  const defaultTtl = clampInt(config.defaultTtlMs, DEFAULT_TTL_MS, minTtl, maxTtl);
  const ttlMs = clampInt(input.ttlMs, defaultTtl, minTtl, maxTtl);
  const maxQueueSize = clampInt(config.maxQueueSize, DEFAULT_MAX_QUEUE_SIZE, 1, 200);

  const dedupeKey =
    input.dedupeKey && input.dedupeKey.trim()
      ? input.dedupeKey.trim()
      : `${level}:${cleanMessage.toLowerCase()}`;

  const existingIdx = pruned.items.findIndex((item) => item.dedupeKey === dedupeKey);
  if (existingIdx !== -1) {
    const existing = pruned.items[existingIdx]!;
    const updated: ToastItem = {
      ...existing,
      level,
      message: cleanMessage,
      updatedAtMs: safeNow,
      expiresAtMs: safeNow + ttlMs,
      ttlMs,
      repeatCount: existing.repeatCount + 1,
    };
    const nextItems = pruned.items.filter((_, idx) => idx !== existingIdx);
    nextItems.push(updated);
    return {
      ...pruned,
      items: nextItems,
      dedupedCount: pruned.dedupedCount + 1,
    };
  }

  const created: ToastItem = {
    id: `toast-${pruned.nextSeq}`,
    dedupeKey,
    level,
    message: cleanMessage,
    createdAtMs: safeNow,
    updatedAtMs: safeNow,
    expiresAtMs: safeNow + ttlMs,
    ttlMs,
    repeatCount: 1,
  };

  const nextItems = [...pruned.items, created];
  let dropped = 0;
  while (nextItems.length > maxQueueSize) {
    const victimIdx = findEvictionIndex(nextItems);
    nextItems.splice(victimIdx, 1);
    dropped++;
  }

  return {
    items: nextItems,
    nextSeq: pruned.nextSeq + 1,
    droppedCount: pruned.droppedCount + dropped,
    dedupedCount: pruned.dedupedCount,
    expiredCount: pruned.expiredCount,
  };
}

export function dismissToast(state: ToastQueueState, id: string): ToastQueueState {
  const nextItems = state.items.filter((item) => item.id !== id);
  if (nextItems.length === state.items.length) return state;
  return {
    ...state,
    items: nextItems,
  };
}

export function clearToasts(state: ToastQueueState): ToastQueueState {
  if (state.items.length === 0) return state;
  return {
    ...state,
    items: [],
  };
}

export function getVisibleToasts(
  state: ToastQueueState,
  nowMs: number,
  config: ToastQueueConfig = {},
): VisibleToastsView {
  const safeNow = safeFiniteMs(nowMs, 0);
  const maxVisible = clampInt(config.maxVisible, DEFAULT_MAX_VISIBLE, 1, 50);
  const active = state.items.filter((item) => safeNow < item.expiresAtMs);

  // Order newest updated first, breaking equal-timestamp ties by higher severity then id
  const ordered = [...active].sort((a, b) => {
    if (b.updatedAtMs !== a.updatedAtMs) return b.updatedAtMs - a.updatedAtMs;
    const sevDiff = LEVEL_SEVERITY[b.level] - LEVEL_SEVERITY[a.level];
    if (sevDiff !== 0) return sevDiff;
    return b.id.localeCompare(a.id);
  });

  let highestLevel: ToastLevel | null = null;
  for (const item of active) {
    if (highestLevel === null || LEVEL_SEVERITY[item.level] > LEVEL_SEVERITY[highestLevel]) {
      highestLevel = item.level;
    }
  }

  const visible = ordered.slice(0, maxVisible);
  return {
    visible,
    hiddenCount: Math.max(0, ordered.length - visible.length),
    totalActive: ordered.length,
    highestLevel,
  };
}

export function formatToastLine(toast: ToastItem, maxWidth: number): string {
  const safeWidth = clampInt(maxWidth, 0, 0, 1000);
  if (safeWidth <= 0) return "";
  const repeatSuffix = toast.repeatCount > 1 ? ` (x${toast.repeatCount})` : "";
  const raw = `[${LEVEL_TAG[toast.level]}] ${toast.message}${repeatSuffix}`;
  return fitWidth(raw, safeWidth).trimEnd();
}

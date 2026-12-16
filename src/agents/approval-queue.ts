// Deterministic draft approval-queue state machine with audit trail and filtering.
// Cross-runtime parity with agents/core/approval_queue.py.
// Manages pending, approved, revised, rejected, and expired transitions with
// canonical UTC timestamps, TTL expiry sweeps, and atomic JSON persistence.

import { createHash } from "crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import { homedir } from "os";
import { dirname, join } from "path";

export type ApprovalStatus = "pending" | "approved" | "revised" | "rejected" | "expired";
export type ApprovalPriority = "low" | "med" | "high";
export type ApprovalSortField = "priority" | "createdAt" | "updatedAt" | "expiresAt" | "id";

export interface ApprovalAuditEntry {
  seq: number;
  at: string;
  fromStatus: ApprovalStatus | null;
  toStatus: ApprovalStatus;
  actor: string;
  reason: string;
  note?: string;
  revision: number;
  contentHash: string;
}

export interface ApprovalDraft {
  id: string;
  agent: string;
  platform: string;
  content: string;
  status: ApprovalStatus;
  priority: ApprovalPriority;
  tags: string[];
  revision: number;
  createdAt: string;
  updatedAt: string;
  expiresAt: string | null;
  approvedAt: string | null;
  rejectedAt: string | null;
  expiredAt: string | null;
  history: ApprovalAuditEntry[];
}

export interface CreateApprovalDraftInput {
  id: string;
  agent: string;
  platform?: string;
  content: string;
  priority?: ApprovalPriority;
  tags?: readonly string[];
  actor?: string;
  reason?: string;
  note?: string;
  ttlMs?: number | null;
  expiresAt?: Date | string | null;
  now?: Date | string;
}

export interface ApprovalTransitionInput {
  toStatus: ApprovalStatus;
  actor: string;
  reason?: string;
  note?: string;
  revisedContent?: string;
  expiresAt?: Date | string | null;
  ttlMs?: number | null;
  now?: Date | string;
}

export interface ApprovalQueueFilter {
  status?: ApprovalStatus | readonly ApprovalStatus[];
  excludeStatuses?: readonly ApprovalStatus[];
  agent?: string;
  platform?: string;
  priority?: ApprovalPriority | readonly ApprovalPriority[];
  tags?: readonly string[];
  tagMode?: "any" | "all";
  search?: string;
  createdAfter?: Date | string;
  createdBefore?: Date | string;
  expiringWithinMs?: number;
  now?: Date | string;
  sortBy?: ApprovalSortField;
  sortOrder?: "asc" | "desc";
  limit?: number;
}

export interface ApprovalQueueSummary {
  total: number;
  counts: Record<ApprovalStatus, number>;
  expiringSoon: number;
  oldestPendingAt: string | null;
}

export interface ExpireSweepResult {
  drafts: ApprovalDraft[];
  expiredIds: string[];
}

export class ApprovalTransitionError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "ApprovalTransitionError";
    this.code = code;
  }
}

export const APPROVAL_STATUSES: readonly ApprovalStatus[] = [
  "pending",
  "approved",
  "revised",
  "rejected",
  "expired",
];

export const DEFAULT_APPROVAL_TTL_MS = 48 * 60 * 60 * 1000;
export const EXPIRING_SOON_WINDOW_MS = 24 * 60 * 60 * 1000;

export const ALLOWED_APPROVAL_TRANSITIONS: Readonly<
  Record<ApprovalStatus, readonly ApprovalStatus[]>
> = {
  pending: ["approved", "revised", "rejected", "expired"],
  revised: ["pending", "approved", "revised", "rejected", "expired"],
  approved: ["revised", "rejected", "expired"],
  rejected: ["revised"],
  expired: [],
};

const VALID_STATUS_SET = new Set<string>(APPROVAL_STATUSES);
const VALID_PRIORITY_SET = new Set<string>(["low", "med", "high"]);
const PRIORITY_RANK: Readonly<Record<ApprovalPriority, number>> = {
  high: 3,
  med: 2,
  low: 1,
};
const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

function resolveUtcIso(input?: Date | string): { iso: string; ms: number } {
  if (input === undefined) {
    const d = new Date();
    return { iso: d.toISOString(), ms: d.getTime() };
  }
  const d = input instanceof Date ? input : new Date(input);
  const ms = d.getTime();
  if (!Number.isFinite(ms)) {
    throw new ApprovalTransitionError("invalid_timestamp", `Invalid timestamp: ${String(input)}`);
  }
  return { iso: d.toISOString(), ms };
}

function hashContent(content: string): string {
  return createHash("sha256").update(content, "utf-8").digest("hex").slice(0, 16);
}

function normalizeTags(tags?: readonly string[]): string[] {
  if (!tags) return [];
  const unique = new Set<string>();
  for (const tag of tags) {
    const cleaned = tag.trim().toLowerCase();
    if (cleaned) unique.add(cleaned);
  }
  return Array.from(unique).sort();
}

export function canTransitionStatus(fromStatus: ApprovalStatus, toStatus: ApprovalStatus): boolean {
  const allowed = ALLOWED_APPROVAL_TRANSITIONS[fromStatus];
  return allowed.includes(toStatus);
}

export function createApprovalDraft(input: CreateApprovalDraftInput): ApprovalDraft {
  const id = input.id.trim();
  if (!SAFE_ID_RE.test(id)) {
    throw new ApprovalTransitionError("invalid_id", `Invalid draft ID: ${input.id}`);
  }
  const agent = input.agent.trim();
  if (!agent) {
    throw new ApprovalTransitionError("invalid_agent", "Agent name must be non-empty.");
  }
  const content = input.content.trim();
  if (!content) {
    throw new ApprovalTransitionError("empty_content", "Draft content must be non-empty.");
  }

  const platform = (input.platform ?? "x").trim().toLowerCase() || "x";
  const priority: ApprovalPriority =
    input.priority && VALID_PRIORITY_SET.has(input.priority) ? input.priority : "med";
  const tags = normalizeTags(input.tags);
  const now = resolveUtcIso(input.now);

  let expiresAt: string | null = null;
  if (input.expiresAt !== undefined) {
    expiresAt = input.expiresAt === null ? null : resolveUtcIso(input.expiresAt).iso;
  } else if (input.ttlMs !== undefined) {
    if (input.ttlMs === null) {
      expiresAt = null;
    } else if (Number.isFinite(input.ttlMs) && input.ttlMs > 0) {
      expiresAt = new Date(now.ms + Math.floor(input.ttlMs)).toISOString();
    } else {
      throw new ApprovalTransitionError("invalid_ttl", "ttlMs must be positive or null.");
    }
  } else {
    expiresAt = new Date(now.ms + DEFAULT_APPROVAL_TTL_MS).toISOString();
  }

  const actor = (input.actor ?? agent).trim() || agent;
  const reason = (input.reason ?? "draft_created").trim() || "draft_created";
  const auditEntry: ApprovalAuditEntry = {
    seq: 1,
    at: now.iso,
    fromStatus: null,
    toStatus: "pending",
    actor,
    reason,
    ...(input.note?.trim() ? { note: input.note.trim() } : {}),
    revision: 1,
    contentHash: hashContent(content),
  };

  return {
    id,
    agent,
    platform,
    content,
    status: "pending",
    priority,
    tags,
    revision: 1,
    createdAt: now.iso,
    updatedAt: now.iso,
    expiresAt,
    approvedAt: null,
    rejectedAt: null,
    expiredAt: null,
    history: [auditEntry],
  };
}

export function transitionApprovalDraft(
  draft: ApprovalDraft,
  input: ApprovalTransitionInput,
): ApprovalDraft {
  const toStatus = input.toStatus;
  if (!VALID_STATUS_SET.has(toStatus)) {
    throw new ApprovalTransitionError("invalid_status", `Unknown approval status: ${String(toStatus)}`);
  }

  if (!canTransitionStatus(draft.status, toStatus)) {
    throw new ApprovalTransitionError(
      "invalid_transition",
      `Cannot transition draft '${draft.id}' from '${draft.status}' to '${toStatus}'.`,
    );
  }

  const actor = input.actor.trim();
  if (!actor) {
    throw new ApprovalTransitionError("invalid_actor", "Transition actor must be non-empty.");
  }

  const now = resolveUtcIso(input.now);
  const lastUpdatedMs = Date.parse(draft.updatedAt);
  if (Number.isFinite(lastUpdatedMs) && now.ms < lastUpdatedMs) {
    throw new ApprovalTransitionError(
      "non_monotonic_timestamp",
      `Transition timestamp ${now.iso} precedes draft updatedAt ${draft.updatedAt}.`,
    );
  }

  // Prevent approving or submitting a draft whose TTL has already elapsed.
  if (toStatus !== "expired" && toStatus !== "rejected" && draft.expiresAt !== null) {
    const expMs = Date.parse(draft.expiresAt);
    if (Number.isFinite(expMs) && now.ms >= expMs) {
      throw new ApprovalTransitionError(
        "draft_expired",
        `Draft '${draft.id}' expired at ${draft.expiresAt}; transition to 'expired' first.`,
      );
    }
  }

  let nextContent = draft.content;
  let nextRevision = draft.revision;
  if (toStatus === "revised") {
    const revised = input.revisedContent?.trim() ?? "";
    if (!revised) {
      throw new ApprovalTransitionError(
        "missing_revised_content",
        "Transitioning to 'revised' requires non-empty revisedContent.",
      );
    }
    nextContent = revised;
    nextRevision = draft.revision + 1;
  }

  let nextExpiresAt = draft.expiresAt;
  if (input.expiresAt !== undefined) {
    nextExpiresAt = input.expiresAt === null ? null : resolveUtcIso(input.expiresAt).iso;
  } else if (input.ttlMs !== undefined) {
    if (input.ttlMs === null) {
      nextExpiresAt = null;
    } else if (Number.isFinite(input.ttlMs) && input.ttlMs > 0) {
      nextExpiresAt = new Date(now.ms + Math.floor(input.ttlMs)).toISOString();
    } else {
      throw new ApprovalTransitionError("invalid_ttl", "ttlMs must be positive or null.");
    }
  }

  const reason = (input.reason ?? `transition_${toStatus}`).trim() || `transition_${toStatus}`;
  const nextEntry: ApprovalAuditEntry = {
    seq: draft.history.length + 1,
    at: now.iso,
    fromStatus: draft.status,
    toStatus,
    actor,
    reason,
    ...(input.note?.trim() ? { note: input.note.trim() } : {}),
    revision: nextRevision,
    contentHash: hashContent(nextContent),
  };

  return {
    ...draft,
    content: nextContent,
    status: toStatus,
    revision: nextRevision,
    updatedAt: now.iso,
    expiresAt: nextExpiresAt,
    approvedAt: toStatus === "approved" ? now.iso : toStatus === "revised" ? null : draft.approvedAt,
    rejectedAt: toStatus === "rejected" ? now.iso : toStatus === "revised" ? null : draft.rejectedAt,
    expiredAt: toStatus === "expired" ? now.iso : draft.expiredAt,
    history: [...draft.history, nextEntry],
  };
}

export function expireStaleDrafts(
  drafts: readonly ApprovalDraft[],
  now?: Date | string,
  actor = "system",
): ExpireSweepResult {
  const ref = resolveUtcIso(now);
  const expiredIds: string[] = [];
  const updated: ApprovalDraft[] = [];

  for (const draft of drafts) {
    if (
      draft.status !== "expired" &&
      draft.status !== "rejected" &&
      draft.expiresAt !== null
    ) {
      const expMs = Date.parse(draft.expiresAt);
      if (Number.isFinite(expMs) && ref.ms >= expMs) {
        const effectiveAtMs = Math.max(ref.ms, Date.parse(draft.updatedAt) || ref.ms);
        const expired = transitionApprovalDraft(draft, {
          toStatus: "expired",
          actor,
          reason: "ttl_expired",
          now: new Date(effectiveAtMs).toISOString(),
        });
        expiredIds.push(draft.id);
        updated.push(expired);
        continue;
      }
    }
    updated.push(draft);
  }

  return { drafts: updated, expiredIds };
}

export function filterApprovalQueue(
  drafts: readonly ApprovalDraft[],
  filter: ApprovalQueueFilter = {},
): ApprovalDraft[] {
  const statusList = filter.status
    ? Array.isArray(filter.status)
      ? filter.status
      : [filter.status]
    : null;
  const statusSet = statusList ? new Set<ApprovalStatus>(statusList) : null;
  const excludeSet = filter.excludeStatuses ? new Set<ApprovalStatus>(filter.excludeStatuses) : null;

  const priorityList = filter.priority
    ? Array.isArray(filter.priority)
      ? filter.priority
      : [filter.priority]
    : null;
  const prioritySet = priorityList ? new Set<ApprovalPriority>(priorityList) : null;

  const agentNorm = filter.agent?.trim().toLowerCase() ?? null;
  const platformNorm = filter.platform?.trim().toLowerCase() ?? null;
  const searchNorm = filter.search?.trim().toLowerCase() ?? null;
  const wantedTags = filter.tags ? normalizeTags(filter.tags) : [];
  const tagMode = filter.tagMode ?? "any";

  const createdAfterMs =
    filter.createdAfter !== undefined ? resolveUtcIso(filter.createdAfter).ms : null;
  const createdBeforeMs =
    filter.createdBefore !== undefined ? resolveUtcIso(filter.createdBefore).ms : null;
  const refNowMs =
    filter.expiringWithinMs !== undefined ? resolveUtcIso(filter.now).ms : null;

  const filtered = drafts.filter((draft) => {
    if (statusSet && !statusSet.has(draft.status)) return false;
    if (excludeSet && excludeSet.has(draft.status)) return false;
    if (prioritySet && !prioritySet.has(draft.priority)) return false;
    if (agentNorm && draft.agent.toLowerCase() !== agentNorm) return false;
    if (platformNorm && draft.platform.toLowerCase() !== platformNorm) return false;

    if (wantedTags.length > 0) {
      const draftTagSet = new Set(draft.tags.map((t) => t.toLowerCase()));
      if (tagMode === "all") {
        if (!wantedTags.every((t) => draftTagSet.has(t))) return false;
      } else if (!wantedTags.some((t) => draftTagSet.has(t))) {
        return false;
      }
    }

    if (searchNorm) {
      const hay = `${draft.id} ${draft.agent} ${draft.platform} ${draft.content} ${draft.tags.join(" ")}`.toLowerCase();
      if (!hay.includes(searchNorm)) return false;
    }

    const createdMs = Date.parse(draft.createdAt);
    if (createdAfterMs !== null && (!Number.isFinite(createdMs) || createdMs < createdAfterMs)) {
      return false;
    }
    if (createdBeforeMs !== null && (!Number.isFinite(createdMs) || createdMs > createdBeforeMs)) {
      return false;
    }

    if (refNowMs !== null && filter.expiringWithinMs !== undefined) {
      if (draft.expiresAt === null || draft.status === "expired" || draft.status === "rejected") {
        return false;
      }
      const expMs = Date.parse(draft.expiresAt);
      if (!Number.isFinite(expMs) || expMs < refNowMs || expMs > refNowMs + filter.expiringWithinMs) {
        return false;
      }
    }

    return true;
  });

  const sortBy: ApprovalSortField = filter.sortBy ?? "priority";
  const sortOrder = filter.sortOrder ?? (sortBy === "priority" ? "desc" : "asc");
  const dir = sortOrder === "asc" ? 1 : -1;

  filtered.sort((a, b) => {
    let cmp = 0;
    if (sortBy === "priority") {
      cmp = (PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority]) * dir;
    } else if (sortBy === "createdAt") {
      cmp = a.createdAt.localeCompare(b.createdAt) * dir;
    } else if (sortBy === "updatedAt") {
      cmp = a.updatedAt.localeCompare(b.updatedAt) * dir;
    } else if (sortBy === "expiresAt") {
      const aExp = a.expiresAt ?? "9999-12-31T23:59:59.999Z";
      const bExp = b.expiresAt ?? "9999-12-31T23:59:59.999Z";
      cmp = aExp.localeCompare(bExp) * dir;
    } else {
      cmp = a.id.localeCompare(b.id) * dir;
    }

    if (cmp !== 0) return cmp;
    const createdTie = a.createdAt.localeCompare(b.createdAt);
    if (createdTie !== 0) return createdTie;
    return a.id.localeCompare(b.id);
  });

  if (
    typeof filter.limit === "number" &&
    Number.isFinite(filter.limit) &&
    filter.limit >= 0
  ) {
    return filtered.slice(0, Math.floor(filter.limit));
  }

  return filtered;
}

export function summarizeApprovalQueue(
  drafts: readonly ApprovalDraft[],
  now?: Date | string,
  expiringSoonWindowMs = EXPIRING_SOON_WINDOW_MS,
): ApprovalQueueSummary {
  const ref = resolveUtcIso(now);
  const counts: Record<ApprovalStatus, number> = {
    pending: 0,
    approved: 0,
    revised: 0,
    rejected: 0,
    expired: 0,
  };

  let expiringSoon = 0;
  let oldestPendingAt: string | null = null;

  for (const draft of drafts) {
    counts[draft.status] += 1;
    if (draft.status === "pending") {
      if (oldestPendingAt === null || draft.createdAt < oldestPendingAt) {
        oldestPendingAt = draft.createdAt;
      }
    }
    if (
      (draft.status === "pending" || draft.status === "revised" || draft.status === "approved") &&
      draft.expiresAt !== null
    ) {
      const expMs = Date.parse(draft.expiresAt);
      if (Number.isFinite(expMs) && expMs >= ref.ms && expMs <= ref.ms + expiringSoonWindowMs) {
        expiringSoon += 1;
      }
    }
  }

  return {
    total: drafts.length,
    counts,
    expiringSoon,
    oldestPendingAt,
  };
}

export function resolveApprovalQueuePath(homeDir?: string): string {
  const base =
    homeDir?.trim() || process.env.MOLTUI_HOME?.trim() || join(homedir(), ".moltui");
  return join(base, "approval-queue.json");
}

function isValidDraftRecord(raw: unknown): raw is ApprovalDraft {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.id !== "string" || !SAFE_ID_RE.test(obj.id)) return false;
  if (typeof obj.agent !== "string" || !obj.agent.trim()) return false;
  if (typeof obj.platform !== "string" || !obj.platform.trim()) return false;
  if (typeof obj.content !== "string" || !obj.content.trim()) return false;
  if (typeof obj.status !== "string" || !VALID_STATUS_SET.has(obj.status)) return false;
  if (typeof obj.priority !== "string" || !VALID_PRIORITY_SET.has(obj.priority)) return false;
  if (typeof obj.createdAt !== "string" || typeof obj.updatedAt !== "string") return false;
  if (!Array.isArray(obj.history)) return false;
  return true;
}

export function loadApprovalQueue(homeDir?: string): ApprovalDraft[] {
  const filePath = resolveApprovalQueuePath(homeDir);
  if (!existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf-8")) as unknown;
    const rawList = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object" && Array.isArray((parsed as { drafts?: unknown }).drafts)
        ? (parsed as { drafts: unknown[] }).drafts
        : [];
    return rawList.filter(isValidDraftRecord);
  } catch {
    return [];
  }
}

export function saveApprovalQueue(drafts: readonly ApprovalDraft[], homeDir?: string): string {
  const filePath = resolveApprovalQueuePath(homeDir);
  mkdirSync(dirname(filePath), { recursive: true });
  const payload = {
    version: 1,
    drafts: [...drafts],
  };
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(payload, null, 2) + "\n", "utf-8");
  renameSync(tmpPath, filePath);
  return filePath;
}

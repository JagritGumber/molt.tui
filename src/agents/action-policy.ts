// Deterministic agent action-policy guardrails:
// - Per-window rolling action rate caps (per-action and global)
// - Near-duplicate content suppression (exact + token/trigram Jaccard)
// - Quiet-hours enforcement (same-day and overnight windows, offset or IANA timezone)

export interface WindowCapRule {
  action: string; // Action name (e.g. "post", "reply") or "*" for all actions
  maxCount: number;
  windowMs: number;
}

export interface QuietHoursRule {
  startHour: number; // 0-23
  startMinute?: number; // 0-59, default 0
  endHour: number; // 0-23
  endMinute?: number; // 0-59, default 0
  utcOffsetMinutes?: number; // Fixed offset from UTC in minutes (e.g. -300 for UTC-5)
  timeZone?: string; // Optional IANA timezone (e.g. "America/New_York"); takes precedence over utcOffsetMinutes
  daysOfWeek?: number[]; // Optional 0=Sun..6=Sat; if omitted, applies every day
  exemptActions?: string[]; // Actions permitted during quiet hours
}

export interface ActionPolicyConfig {
  windowCaps?: WindowCapRule[];
  duplicateWindowMs?: number; // Default 24h
  duplicateSimilarityThreshold?: number; // 0..1, default 0.78
  duplicateCheckActions?: string[]; // Actions checked for duplicate content; default ["post", "tweet", "reply", "comment"]
  duplicateScope?: "all" | "same_action"; // Default "all"
  quietHours?: QuietHoursRule[];
  maxHistoryRecords?: number; // Default 500
}

export interface ActionHistoryRecord {
  action: string;
  ts: number; // Epoch ms
  content?: string;
  normalizedContent?: string;
}

export interface ActionRequest {
  action: string;
  content?: string;
  nowMs?: number;
}

export type PolicyBlockReason = "rate_cap" | "near_duplicate" | "quiet_hours";

export interface WindowUsageReport {
  action: string;
  used: number;
  limit: number;
  windowMs: number;
  remaining: number;
  exceeded: boolean;
  retryAfterMs: number;
}

export interface DuplicateMatchReport {
  matchedAction: string;
  matchedTs: number;
  similarity: number;
  matchedPreview: string;
}

export interface PolicyDecision {
  allowed: boolean;
  action: string;
  evaluatedAtMs: number;
  blockedBy: PolicyBlockReason[];
  reasons: string[];
  retryAfterMs: number;
  windowUsage: WindowUsageReport[];
  duplicateMatch: DuplicateMatchReport | null;
  quietHoursActive: boolean;
}

export interface ActionPolicyState {
  version: 1;
  records: ActionHistoryRecord[];
}

const DEFAULT_DUPLICATE_WINDOW_MS = 24 * 60 * 60 * 1000;
const DEFAULT_SIMILARITY_THRESHOLD = 0.78;
const DEFAULT_DUPLICATE_ACTIONS = ["post", "tweet", "reply", "comment"];
const DEFAULT_MAX_HISTORY = 500;
const DAY_MS = 24 * 60 * 60 * 1000;

function clampFinite(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, value));
}

export function normalizeContentForDedup(text: string): string {
  return text
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function buildCharTrigrams(normalized: string): Set<string> {
  const compact = normalized.replace(/\s+/g, " ");
  const out = new Set<string>();
  if (compact.length === 0) return out;
  if (compact.length < 3) {
    out.add(compact);
    return out;
  }
  for (let i = 0; i <= compact.length - 3; i++) {
    out.add(compact.slice(i, i + 3));
  }
  return out;
}

function jaccardSimilarity(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 && b.size === 0) return 0;
  let intersection = 0;
  for (const item of a) {
    if (b.has(item)) intersection++;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

export function computeTextSimilarity(a: string, b: string): number {
  const normA = normalizeContentForDedup(a);
  const normB = normalizeContentForDedup(b);
  if (!normA || !normB) return 0;
  if (normA === normB) return 1;

  const tokensA = new Set(normA.split(" ").filter(Boolean));
  const tokensB = new Set(normB.split(" ").filter(Boolean));
  const tokenScore = jaccardSimilarity(tokensA, tokensB);

  const trigramsA = buildCharTrigrams(normA);
  const trigramsB = buildCharTrigrams(normB);
  const trigramScore = jaccardSimilarity(trigramsA, trigramsB);

  return Number((0.5 * tokenScore + 0.5 * trigramScore).toFixed(6));
}

interface LocalClockParts {
  dayOfWeek: number; // 0=Sun..6=Sat
  minuteOfDay: number; // 0..1439
  secondOfMinute: number; // 0..59
  msOfSecond: number; // 0..999
}

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

function getLocalClockParts(nowMs: number, rule: QuietHoursRule): LocalClockParts {
  const safeMs = Number.isFinite(nowMs) ? nowMs : 0;
  const msOfSecond = ((safeMs % 1000) + 1000) % 1000;

  if (rule.timeZone && rule.timeZone.trim()) {
    try {
      const formatter = new Intl.DateTimeFormat("en-US", {
        timeZone: rule.timeZone.trim(),
        weekday: "short",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hourCycle: "h23",
      });
      const parts = formatter.formatToParts(new Date(safeMs));
      let weekday = "Sun";
      let hour = 0;
      let minute = 0;
      let second = 0;
      for (const part of parts) {
        if (part.type === "weekday") weekday = part.value;
        else if (part.type === "hour") hour = Number(part.value) % 24;
        else if (part.type === "minute") minute = Number(part.value);
        else if (part.type === "second") second = Number(part.value);
      }
      return {
        dayOfWeek: WEEKDAY_MAP[weekday] ?? 0,
        minuteOfDay: hour * 60 + minute,
        secondOfMinute: second,
        msOfSecond,
      };
    } catch {
      // Fall through to fixed UTC offset when an invalid timezone name is supplied.
    }
  }

  const offsetMin = clampFinite(rule.utcOffsetMinutes, 0, -720, 840);
  const shifted = new Date(safeMs + offsetMin * 60_000);
  return {
    dayOfWeek: shifted.getUTCDay(),
    minuteOfDay: shifted.getUTCHours() * 60 + shifted.getUTCMinutes(),
    secondOfMinute: shifted.getUTCSeconds(),
    msOfSecond,
  };
}

function normalizeRuleMinutes(hour: number, minute = 0): number {
  const h = Math.floor(clampFinite(hour, 0, 0, 23));
  const m = Math.floor(clampFinite(minute, 0, 0, 59));
  return h * 60 + m;
}

export function evaluateQuietHoursRule(
  nowMs: number,
  action: string,
  rule: QuietHoursRule,
): { active: boolean; retryAfterMs: number; label: string } {
  const exempt = new Set((rule.exemptActions ?? []).map((item) => item.trim().toLowerCase()));
  if (exempt.has(action.trim().toLowerCase())) {
    return { active: false, retryAfterMs: 0, label: "" };
  }

  const startMins = normalizeRuleMinutes(rule.startHour, rule.startMinute);
  const endMins = normalizeRuleMinutes(rule.endHour, rule.endMinute);
  if (startMins === endMins) {
    return { active: false, retryAfterMs: 0, label: "" };
  }

  const parts = getLocalClockParts(nowMs, rule);
  const allowedDays =
    Array.isArray(rule.daysOfWeek) && rule.daysOfWeek.length > 0
      ? new Set(rule.daysOfWeek.map((d) => ((Math.floor(d) % 7) + 7) % 7))
      : null;

  let active = false;
  let minutesRemaining = 0;

  if (startMins < endMins) {
    // Same-day window (e.g. 13:00 to 15:00)
    const dayMatches = allowedDays === null || allowedDays.has(parts.dayOfWeek);
    if (dayMatches && parts.minuteOfDay >= startMins && parts.minuteOfDay < endMins) {
      active = true;
      minutesRemaining = endMins - parts.minuteOfDay;
    }
  } else {
    // Overnight window spanning midnight (e.g. 23:00 to 07:00)
    if (parts.minuteOfDay >= startMins) {
      const dayMatches = allowedDays === null || allowedDays.has(parts.dayOfWeek);
      if (dayMatches) {
        active = true;
        minutesRemaining = 1440 - parts.minuteOfDay + endMins;
      }
    } else if (parts.minuteOfDay < endMins) {
      const prevDay = (parts.dayOfWeek + 6) % 7;
      const prevDayMatches = allowedDays === null || allowedDays.has(prevDay);
      if (prevDayMatches) {
        active = true;
        minutesRemaining = endMins - parts.minuteOfDay;
      }
    }
  }

  if (!active) {
    return { active: false, retryAfterMs: 0, label: "" };
  }

  const rawRetryMs = minutesRemaining * 60_000 - parts.secondOfMinute * 1000 - parts.msOfSecond;
  const retryAfterMs = Math.max(1, rawRetryMs);
  const startLabel = `${String(Math.floor(startMins / 60)).padStart(2, "0")}:${String(startMins % 60).padStart(2, "0")}`;
  const endLabel = `${String(Math.floor(endMins / 60)).padStart(2, "0")}:${String(endMins % 60).padStart(2, "0")}`;
  const zoneLabel = rule.timeZone?.trim() || `UTC${(rule.utcOffsetMinutes ?? 0) >= 0 ? "+" : ""}${Math.trunc((rule.utcOffsetMinutes ?? 0) / 60)}`;
  return {
    active: true,
    retryAfterMs,
    label: `${startLabel}-${endLabel} (${zoneLabel})`,
  };
}

export function evaluateActionPolicy(
  request: ActionRequest,
  history: readonly ActionHistoryRecord[],
  config: ActionPolicyConfig = {},
): PolicyDecision {
  const action = request.action.trim();
  const nowMs =
    typeof request.nowMs === "number" && Number.isFinite(request.nowMs)
      ? Math.floor(request.nowMs)
      : Date.now();

  const blockedBy: PolicyBlockReason[] = [];
  const reasons: string[] = [];
  let retryAfterMs = 0;

  // 1. Quiet-hours enforcement
  let quietHoursActive = false;
  for (const rule of config.quietHours ?? []) {
    const qh = evaluateQuietHoursRule(nowMs, action, rule);
    if (qh.active) {
      quietHoursActive = true;
      if (!blockedBy.includes("quiet_hours")) {
        blockedBy.push("quiet_hours");
      }
      reasons.push(`Quiet hours active: ${qh.label}`);
      retryAfterMs = Math.max(retryAfterMs, qh.retryAfterMs);
    }
  }

  // 2. Per-window rolling action rate caps
  const windowUsage: WindowUsageReport[] = [];
  const validRecords = history
    .filter((rec) => typeof rec.ts === "number" && Number.isFinite(rec.ts) && rec.ts <= nowMs)
    .sort((a, b) => a.ts - b.ts);

  for (const cap of config.windowCaps ?? []) {
    const capAction = cap.action.trim();
    if (capAction !== "*" && capAction !== action) continue;
    const windowMs = Math.max(1, Math.floor(clampFinite(cap.windowMs, 60_000, 1, 365 * DAY_MS)));
    const limit = Math.max(0, Math.floor(clampFinite(cap.maxCount, 0, 0, 1_000_000)));
    const windowStart = nowMs - windowMs;

    const inWindow = validRecords.filter(
      (rec) => rec.ts > windowStart && (capAction === "*" || rec.action === capAction),
    );
    const used = inWindow.length;
    const exceeded = used >= limit;
    let capRetryMs = 0;
    if (exceeded) {
      if (limit === 0) {
        capRetryMs = windowMs;
      } else {
        const unblockIdx = used - limit;
        const oldestBlocking = inWindow[unblockIdx]!;
        capRetryMs = Math.max(1, oldestBlocking.ts + windowMs - nowMs);
      }
      if (!blockedBy.includes("rate_cap")) {
        blockedBy.push("rate_cap");
      }
      reasons.push(
        `Rate cap exceeded for ${capAction === "*" ? "all actions" : capAction}: ${used}/${limit} in ${Math.round(windowMs / 1000)}s window`,
      );
      retryAfterMs = Math.max(retryAfterMs, capRetryMs);
    }

    windowUsage.push({
      action: capAction,
      used,
      limit,
      windowMs,
      remaining: Math.max(0, limit - used),
      exceeded,
      retryAfterMs: capRetryMs,
    });
  }

  // 3. Near-duplicate content suppression
  let duplicateMatch: DuplicateMatchReport | null = null;
  const dupActions = new Set(
    (config.duplicateCheckActions ?? DEFAULT_DUPLICATE_ACTIONS).map((item) => item.trim()),
  );
  const shouldCheckDup =
    typeof request.content === "string" &&
    request.content.trim().length > 0 &&
    (dupActions.has("*") || dupActions.has(action));

  if (shouldCheckDup) {
    const dupWindowMs = Math.max(
      1,
      Math.floor(clampFinite(config.duplicateWindowMs, DEFAULT_DUPLICATE_WINDOW_MS, 1, 365 * DAY_MS)),
    );
    const threshold = clampFinite(
      config.duplicateSimilarityThreshold,
      DEFAULT_SIMILARITY_THRESHOLD,
      0.01,
      1.0,
    );
    const scope = config.duplicateScope ?? "all";
    const cutoff = nowMs - dupWindowMs;
    const candidateText = request.content!;

    let bestMatch: DuplicateMatchReport | null = null;
    for (const rec of validRecords) {
      if (rec.ts <= cutoff) continue;
      if (scope === "same_action" && rec.action !== action) continue;
      const priorText = rec.content ?? rec.normalizedContent ?? "";
      if (!priorText.trim()) continue;

      const sim = computeTextSimilarity(candidateText, priorText);
      if (sim >= threshold && (!bestMatch || sim > bestMatch.similarity)) {
        bestMatch = {
          matchedAction: rec.action,
          matchedTs: rec.ts,
          similarity: sim,
          matchedPreview: priorText.trim().slice(0, 80),
        };
      }
    }

    if (bestMatch) {
      duplicateMatch = bestMatch;
      blockedBy.push("near_duplicate");
      reasons.push(
        `Near-duplicate content suppressed (similarity ${(bestMatch.similarity * 100).toFixed(1)}% >= ${(threshold * 100).toFixed(1)}%)`,
      );
      const dupRetryMs = Math.max(1, bestMatch.matchedTs + dupWindowMs - nowMs);
      retryAfterMs = Math.max(retryAfterMs, dupRetryMs);
    }
  }

  return {
    allowed: blockedBy.length === 0,
    action,
    evaluatedAtMs: nowMs,
    blockedBy,
    reasons,
    retryAfterMs,
    windowUsage,
    duplicateMatch,
    quietHoursActive,
  };
}

export class ActionPolicyGuard {
  private readonly config: ActionPolicyConfig;
  private readonly clock: () => number;
  private readonly maxHistory: number;
  private records: ActionHistoryRecord[];

  constructor(
    config: ActionPolicyConfig = {},
    options: { clock?: () => number; initialRecords?: readonly ActionHistoryRecord[] } = {},
  ) {
    this.config = config;
    this.clock = options.clock ?? (() => Date.now());
    this.maxHistory = Math.max(
      1,
      Math.floor(clampFinite(config.maxHistoryRecords, DEFAULT_MAX_HISTORY, 1, 100_000)),
    );
    this.records = [];
    for (const rec of options.initialRecords ?? []) {
      if (!rec || typeof rec.action !== "string" || !rec.action.trim()) continue;
      if (typeof rec.ts !== "number" || !Number.isFinite(rec.ts)) continue;
      this.records.push({
        action: rec.action.trim(),
        ts: Math.floor(rec.ts),
        ...(rec.content ? { content: rec.content, normalizedContent: normalizeContentForDedup(rec.content) } : {}),
      });
    }
    this.trimHistory();
  }

  private trimHistory(): void {
    this.records.sort((a, b) => a.ts - b.ts);
    if (this.records.length > this.maxHistory) {
      this.records = this.records.slice(-this.maxHistory);
    }
  }

  evaluate(request: ActionRequest): PolicyDecision {
    const nowMs = request.nowMs ?? this.clock();
    return evaluateActionPolicy({ ...request, nowMs }, this.records, this.config);
  }

  record(action: string, content?: string, ts?: number): ActionHistoryRecord {
    const effectiveTs =
      typeof ts === "number" && Number.isFinite(ts) ? Math.floor(ts) : Math.floor(this.clock());
    const entry: ActionHistoryRecord = {
      action: action.trim(),
      ts: effectiveTs,
      ...(content && content.trim()
        ? { content: content.trim(), normalizedContent: normalizeContentForDedup(content) }
        : {}),
    };
    this.records.push(entry);
    this.trimHistory();
    return { ...entry };
  }

  checkAndRecord(request: ActionRequest): PolicyDecision {
    const decision = this.evaluate(request);
    if (decision.allowed) {
      this.record(decision.action, request.content, decision.evaluatedAtMs);
    }
    return decision;
  }

  getHistory(): ActionHistoryRecord[] {
    return this.records.map((rec) => ({ ...rec }));
  }

  toState(): ActionPolicyState {
    return {
      version: 1,
      records: this.getHistory(),
    };
  }

  static fromState(
    state: unknown,
    config: ActionPolicyConfig = {},
    options: { clock?: () => number } = {},
  ): ActionPolicyGuard {
    const rawRecords =
      state && typeof state === "object" && Array.isArray((state as ActionPolicyState).records)
        ? (state as ActionPolicyState).records
        : [];
    return new ActionPolicyGuard(config, { ...options, initialRecords: rawRecords });
  }
}

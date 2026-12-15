// Deterministic posting cadence, quiet-hours, and per-platform rate-limit scheduler.
// Cross-runtime parity with agents/core/posting_scheduler.py.

export interface TimeWindowRule {
  startHour: number; // 0-23
  startMinute?: number; // 0-59, default 0
  endHour: number; // 0-24 (24:00 = end of day)
  endMinute?: number; // 0-59, default 0
  daysOfWeek?: readonly number[]; // Optional 0=Sun..6=Sat; omitted = every day
}

export interface RateLimitRule {
  label: string;
  maxPosts: number;
  windowMs: number;
}

export interface BurstLimitConfig {
  maxPosts: number;
  windowMs: number;
}

export interface PlatformSchedulePolicy {
  platform: string;
  timeZone?: string; // IANA timezone (e.g. "America/New_York"); takes precedence over utcOffsetMinutes
  utcOffsetMinutes?: number; // Fixed offset from UTC in minutes (e.g. -300 for UTC-5)
  minIntervalMs?: number; // Minimum cooldown between consecutive posts
  burstLimit?: BurstLimitConfig; // Optional short-window burst cap
  rateLimits?: readonly RateLimitRule[]; // Rolling per-platform rate-limit windows
  quietHours?: readonly TimeWindowRule[]; // Forbidden windows (same-day or overnight)
  allowedWindows?: readonly TimeWindowRule[]; // Optional explicit active windows
}

export type SlotBlockReason =
  | "quiet_hours"
  | "outside_allowed_window"
  | "min_interval"
  | "burst_limit"
  | "rate_limit"
  | "no_available_slot";

export interface RateWindowStatus {
  label: string;
  used: number;
  limit: number;
  windowMs: number;
  remaining: number;
  exceeded: boolean;
  resetsAtMs: number | null;
}

export interface PostingSlotEvaluation {
  platform: string;
  allowed: boolean;
  evaluatedAtMs: number;
  evaluatedAtIso: string;
  blockedReasons: SlotBlockReason[];
  reasons: string[];
  nextAvailableAtMs: number | null;
  nextAvailableAtIso: string | null;
  waitMs: number | null;
  minIntervalRemainingMs: number;
  quietHoursActive: boolean;
  inAllowedWindow: boolean;
  windowUsage: RateWindowStatus[];
}

export interface PlannedPostingSlot {
  index: number;
  platform: string;
  scheduledAtMs: number;
  scheduledAtIso: string;
  waitFromPreviousMs: number;
}

export interface AllowedWindowInterval {
  startMs: number;
  endMs: number;
  startIso: string;
  endIso: string;
  durationMs: number;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const MAX_LOOKAHEAD_DAYS = 14;
const MAX_SEARCH_ITERATIONS = 512;

export const DEFAULT_PLATFORM_POLICIES: Readonly<Record<string, PlatformSchedulePolicy>> = {
  x: {
    platform: "x",
    timeZone: "America/New_York",
    minIntervalMs: 90 * MINUTE_MS,
    burstLimit: { maxPosts: 2, windowMs: 3 * HOUR_MS },
    rateLimits: [
      { label: "daily", maxPosts: 4, windowMs: DAY_MS },
    ],
    quietHours: [
      { startHour: 23, startMinute: 0, endHour: 7, endMinute: 0 },
    ],
    allowedWindows: [
      { startHour: 8, startMinute: 0, endHour: 22, endMinute: 0 },
    ],
  },
  moltbook: {
    platform: "moltbook",
    utcOffsetMinutes: 0,
    minIntervalMs: 30 * MINUTE_MS,
    burstLimit: { maxPosts: 3, windowMs: 2 * HOUR_MS },
    rateLimits: [
      { label: "daily", maxPosts: 12, windowMs: DAY_MS },
    ],
    quietHours: [
      { startHour: 0, startMinute: 0, endHour: 6, endMinute: 0 },
    ],
  },
  bluesky: {
    platform: "bluesky",
    utcOffsetMinutes: 0,
    minIntervalMs: 45 * MINUTE_MS,
    burstLimit: { maxPosts: 2, windowMs: 2 * HOUR_MS },
    rateLimits: [
      { label: "daily", maxPosts: 6, windowMs: DAY_MS },
    ],
    quietHours: [
      { startHour: 23, startMinute: 0, endHour: 7, endMinute: 0 },
    ],
  },
};

export function getDefaultPlatformPolicy(platform: string): PlatformSchedulePolicy {
  const key = platform.trim().toLowerCase();
  const preset = DEFAULT_PLATFORM_POLICIES[key];
  if (preset) {
    return structuredClone(preset);
  }
  return {
    platform: key || "default",
    utcOffsetMinutes: 0,
    minIntervalMs: 60 * MINUTE_MS,
    rateLimits: [{ label: "daily", maxPosts: 6, windowMs: DAY_MS }],
  };
}

interface LocalClockParts {
  year: number;
  month: number;
  day: number;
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

const FORMATTER_CACHE = new Map<string, Intl.DateTimeFormat>();

function getTzFormatter(timeZone: string): Intl.DateTimeFormat | null {
  const cached = FORMATTER_CACHE.get(timeZone);
  if (cached) return cached;
  try {
    const fmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    FORMATTER_CACHE.set(timeZone, fmt);
    return fmt;
  } catch {
    return null;
  }
}

function getLocalClockParts(epochMs: number, policy: PlatformSchedulePolicy): LocalClockParts {
  const msOfSecond = ((Math.floor(epochMs) % 1000) + 1000) % 1000;
  if (policy.timeZone && policy.timeZone.trim()) {
    const formatter = getTzFormatter(policy.timeZone.trim());
    if (formatter) {
      const parts = formatter.formatToParts(new Date(epochMs));
      let year = 1970;
      let month = 1;
      let day = 1;
      let weekday = "Thu";
      let hour = 0;
      let minute = 0;
      let second = 0;
      for (const p of parts) {
        if (p.type === "year") year = Number(p.value);
        else if (p.type === "month") month = Number(p.value);
        else if (p.type === "day") day = Number(p.value);
        else if (p.type === "weekday") weekday = p.value;
        else if (p.type === "hour") hour = Number(p.value);
        else if (p.type === "minute") minute = Number(p.value);
        else if (p.type === "second") second = Number(p.value);
      }
      if (hour === 24) hour = 0;
      return {
        year,
        month,
        day,
        dayOfWeek: WEEKDAY_MAP[weekday] ?? 0,
        minuteOfDay: hour * 60 + minute,
        secondOfMinute: second,
        msOfSecond,
      };
    }
  }

  const offsetMin =
    typeof policy.utcOffsetMinutes === "number" && Number.isFinite(policy.utcOffsetMinutes)
      ? Math.max(-12 * 60, Math.min(14 * 60, Math.round(policy.utcOffsetMinutes)))
      : 0;
  const shifted = new Date(epochMs + offsetMin * MINUTE_MS);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    dayOfWeek: shifted.getUTCDay(),
    minuteOfDay: shifted.getUTCHours() * 60 + shifted.getUTCMinutes(),
    secondOfMinute: shifted.getUTCSeconds(),
    msOfSecond,
  };
}

function normalizeWindowMinutes(rule: TimeWindowRule): { startMin: number; endMin: number } {
  const startHour = Math.max(0, Math.min(23, Math.floor(rule.startHour)));
  const startMinute = Math.max(0, Math.min(59, Math.floor(rule.startMinute ?? 0)));
  const rawEndHour = Math.max(0, Math.min(24, Math.floor(rule.endHour)));
  const rawEndMinute = rawEndHour === 24 ? 0 : Math.max(0, Math.min(59, Math.floor(rule.endMinute ?? 0)));
  return {
    startMin: startHour * 60 + startMinute,
    endMin: rawEndHour * 60 + rawEndMinute,
  };
}

function matchesTimeWindow(parts: LocalClockParts, rule: TimeWindowRule): boolean {
  const { startMin, endMin } = normalizeWindowMinutes(rule);
  if (startMin === endMin) return false;

  const days =
    rule.daysOfWeek && rule.daysOfWeek.length > 0 ? new Set(rule.daysOfWeek) : null;

  if (startMin < endMin) {
    if (days && !days.has(parts.dayOfWeek)) return false;
    return parts.minuteOfDay >= startMin && parts.minuteOfDay < endMin;
  }

  // Overnight window: [startMin, 1440) on day D, plus [0, endMin) on day (D + 1) % 7.
  const prevDay = (parts.dayOfWeek + 6) % 7;
  if (parts.minuteOfDay >= startMin) {
    return !days || days.has(parts.dayOfWeek);
  }
  if (parts.minuteOfDay < endMin) {
    return !days || days.has(prevDay);
  }
  return false;
}

function remainingMsInMatchingWindow(parts: LocalClockParts, rule: TimeWindowRule): number {
  const { startMin, endMin } = normalizeWindowMinutes(rule);
  const subMinuteMs = parts.secondOfMinute * 1000 + parts.msOfSecond;
  let remainingMinutes: number;
  if (startMin < endMin) {
    remainingMinutes = Math.max(1, endMin - parts.minuteOfDay);
  } else if (parts.minuteOfDay >= startMin) {
    remainingMinutes = 1440 - parts.minuteOfDay + endMin;
  } else {
    remainingMinutes = Math.max(1, endMin - parts.minuteOfDay);
  }
  return Math.max(1, remainingMinutes * MINUTE_MS - subMinuteMs);
}

function estimateWaitToWindowStartMs(parts: LocalClockParts, rule: TimeWindowRule): number | null {
  const { startMin, endMin } = normalizeWindowMinutes(rule);
  if (startMin === endMin) return null;
  const days =
    rule.daysOfWeek && rule.daysOfWeek.length > 0 ? new Set(rule.daysOfWeek) : null;
  const subMinuteMs = parts.secondOfMinute * 1000 + parts.msOfSecond;

  for (let dayOffset = 0; dayOffset <= 7; dayOffset++) {
    const candidateDow = (parts.dayOfWeek + dayOffset) % 7;
    if (days && !days.has(candidateDow)) continue;
    if (dayOffset === 0) {
      if (startMin > parts.minuteOfDay) {
        return Math.max(1, (startMin - parts.minuteOfDay) * MINUTE_MS - subMinuteMs);
      }
      continue;
    }
    const deltaMinutes = dayOffset * 1440 - parts.minuteOfDay + startMin;
    return Math.max(1, deltaMinutes * MINUTE_MS - subMinuteMs);
  }
  return null;
}

export function isInQuietHours(epochMs: number, policy: PlatformSchedulePolicy): boolean {
  const rules = policy.quietHours ?? [];
  if (rules.length === 0) return false;
  const parts = getLocalClockParts(epochMs, policy);
  return rules.some((rule) => matchesTimeWindow(parts, rule));
}

export function isInAllowedWindow(epochMs: number, policy: PlatformSchedulePolicy): boolean {
  const windows = policy.allowedWindows ?? [];
  if (windows.length === 0) return true;
  const parts = getLocalClockParts(epochMs, policy);
  return windows.some((rule) => matchesTimeWindow(parts, rule));
}

function isClockPermitted(epochMs: number, policy: PlatformSchedulePolicy): boolean {
  return !isInQuietHours(epochMs, policy) && isInAllowedWindow(epochMs, policy);
}

function refineFirstPermittedMs(
  blockedMs: number,
  permittedMs: number,
  policy: PlatformSchedulePolicy,
): number {
  let lo = blockedMs;
  let hi = permittedMs;
  while (hi - lo > 1) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (isClockPermitted(mid, policy)) {
      hi = mid;
    } else {
      lo = mid;
    }
  }
  return hi;
}

function advanceToNextPermittedClockMs(
  startMs: number,
  policy: PlatformSchedulePolicy,
  maxEndMs: number,
): number | null {
  let cursor = Math.floor(startMs);

  for (let iter = 0; iter < MAX_SEARCH_ITERATIONS; iter++) {
    if (cursor > maxEndMs) return null;
    if (isClockPermitted(cursor, policy)) {
      return cursor;
    }

    const parts = getLocalClockParts(cursor, policy);
    let jumpMs = MINUTE_MS;

    // If inside quiet hours, jump to end of the longest active quiet rule.
    const activeQuiet = (policy.quietHours ?? []).filter((rule) => matchesTimeWindow(parts, rule));
    if (activeQuiet.length > 0) {
      let maxQuietRem = 0;
      for (const rule of activeQuiet) {
        maxQuietRem = Math.max(maxQuietRem, remainingMsInMatchingWindow(parts, rule));
      }
      jumpMs = Math.max(1, maxQuietRem);
    } else if ((policy.allowedWindows ?? []).length > 0) {
      // Otherwise we are outside allowed windows; jump to the earliest upcoming allowed start.
      let minWait: number | null = null;
      for (const rule of policy.allowedWindows ?? []) {
        const wait = estimateWaitToWindowStartMs(parts, rule);
        if (wait !== null && (minWait === null || wait < minWait)) {
          minWait = wait;
        }
      }
      if (minWait === null) return null;
      jumpMs = Math.max(1, minWait);
    }

    const nextCandidate = cursor + jumpMs;
    if (nextCandidate > maxEndMs) {
      if (isClockPermitted(maxEndMs, policy)) {
        return refineFirstPermittedMs(cursor, maxEndMs, policy);
      }
      return null;
    }

    if (isClockPermitted(nextCandidate, policy)) {
      // Refine with binary search so DST spring-forward transitions never overshoot.
      return refineFirstPermittedMs(cursor, nextCandidate, policy);
    }

    // If a DST transition caused the exact boundary to fall slightly earlier and then
    // re-enter a blocked window, check 1 hour back on long jumps before continuing.
    cursor = nextCandidate;
  }

  return null;
}

function collectEffectiveRateLimits(policy: PlatformSchedulePolicy): RateLimitRule[] {
  const rules: RateLimitRule[] = [];
  if (policy.burstLimit) {
    rules.push({
      label: "burst",
      maxPosts: Math.max(0, Math.floor(policy.burstLimit.maxPosts)),
      windowMs: Math.max(1, Math.floor(policy.burstLimit.windowMs)),
    });
  }
  for (const rule of policy.rateLimits ?? []) {
    rules.push({
      label: rule.label || "rate_limit",
      maxPosts: Math.max(0, Math.floor(rule.maxPosts)),
      windowMs: Math.max(1, Math.floor(rule.windowMs)),
    });
  }
  return rules;
}

function normalizeHistoryMs(historyMs: readonly number[]): number[] {
  return historyMs
    .filter((ts) => typeof ts === "number" && Number.isFinite(ts))
    .map((ts) => Math.floor(ts))
    .sort((a, b) => a - b);
}

function evaluateRateConstraintsAt(
  candidateMs: number,
  sortedHistory: readonly number[],
  policy: PlatformSchedulePolicy,
): {
  minIntervalRemainingMs: number;
  windowUsage: RateWindowStatus[];
  nextRateReadyMs: number | null;
  blockedByBurst: boolean;
  blockedByRateLimit: boolean;
  reasons: string[];
} {
  const minIntervalMs =
    typeof policy.minIntervalMs === "number" && Number.isFinite(policy.minIntervalMs)
      ? Math.max(0, Math.floor(policy.minIntervalMs))
      : 0;

  let minIntervalRemainingMs = 0;
  let nextRateReadyMs: number | null = candidateMs;
  const reasons: string[] = [];

  if (minIntervalMs > 0) {
    // Find latest historical post <= candidateMs
    let latestPast: number | null = null;
    for (let i = sortedHistory.length - 1; i >= 0; i--) {
      const ts = sortedHistory[i]!;
      if (ts <= candidateMs) {
        latestPast = ts;
        break;
      }
    }
    if (latestPast !== null) {
      const elapsed = candidateMs - latestPast;
      if (elapsed < minIntervalMs) {
        minIntervalRemainingMs = minIntervalMs - elapsed;
        nextRateReadyMs = Math.max(nextRateReadyMs, latestPast + minIntervalMs);
        reasons.push(
          `Minimum posting interval (${minIntervalMs}ms) requires waiting ${minIntervalRemainingMs}ms`,
        );
      }
    }
  }

  const rules = collectEffectiveRateLimits(policy);
  const windowUsage: RateWindowStatus[] = [];
  let blockedByBurst = false;
  let blockedByRateLimit = false;

  for (const rule of rules) {
    const windowStart = candidateMs - rule.windowMs;
    const inWindow = sortedHistory.filter((ts) => ts > windowStart && ts <= candidateMs);
    const used = inWindow.length;
    const remaining = Math.max(0, rule.maxPosts - used);
    const exceeded = used >= rule.maxPosts;
    let resetsAtMs: number | null = null;

    if (exceeded) {
      if (rule.maxPosts <= 0) {
        nextRateReadyMs = null;
        reasons.push(`Rate limit '${rule.label}' disables posting (maxPosts=0)`);
      } else {
        const blockingIdx = used - rule.maxPosts;
        const oldestBlocking = inWindow[blockingIdx]!;
        resetsAtMs = oldestBlocking + rule.windowMs;
        if (nextRateReadyMs !== null) {
          nextRateReadyMs = Math.max(nextRateReadyMs, resetsAtMs);
        }
        reasons.push(
          `Rate limit '${rule.label}' reached (${used}/${rule.maxPosts} in ${rule.windowMs}ms)`,
        );
      }

      if (rule.label === "burst") {
        blockedByBurst = true;
      } else {
        blockedByRateLimit = true;
      }
    }

    windowUsage.push({
      label: rule.label,
      used,
      limit: rule.maxPosts,
      windowMs: rule.windowMs,
      remaining,
      exceeded,
      resetsAtMs,
    });
  }

  return {
    minIntervalRemainingMs,
    windowUsage,
    nextRateReadyMs,
    blockedByBurst,
    blockedByRateLimit,
    reasons,
  };
}

export function computeNextAvailableSlot(
  nowMs: number,
  historyMs: readonly number[],
  policy: PlatformSchedulePolicy,
  maxLookaheadDays = MAX_LOOKAHEAD_DAYS,
): number | null {
  const safeNow = Math.floor(nowMs);
  const sortedHistory = normalizeHistoryMs(historyMs);
  const maxEndMs = safeNow + Math.max(1, Math.floor(maxLookaheadDays)) * DAY_MS;

  let cursor = safeNow;
  for (let iter = 0; iter < MAX_SEARCH_ITERATIONS; iter++) {
    if (cursor > maxEndMs) return null;

    // Step 1: advance past rate-limit and min-interval constraints.
    const rate = evaluateRateConstraintsAt(cursor, sortedHistory, policy);
    if (rate.nextRateReadyMs === null) return null;
    if (rate.nextRateReadyMs > cursor) {
      cursor = rate.nextRateReadyMs;
      continue;
    }

    // Step 2: advance past quiet hours and outside allowed windows.
    const clockReady = advanceToNextPermittedClockMs(cursor, policy, maxEndMs);
    if (clockReady === null) return null;
    if (clockReady > cursor) {
      cursor = clockReady;
      continue;
    }

    // Both rate and clock constraints satisfied simultaneously!
    return cursor;
  }

  return null;
}

export function evaluatePostingSlot(
  nowMs: number,
  historyMs: readonly number[],
  policy: PlatformSchedulePolicy,
  maxLookaheadDays = MAX_LOOKAHEAD_DAYS,
): PostingSlotEvaluation {
  const safeNow = Math.floor(nowMs);
  const sortedHistory = normalizeHistoryMs(historyMs);

  const quietHoursActive = isInQuietHours(safeNow, policy);
  const inAllowedWindow = isInAllowedWindow(safeNow, policy);
  const rate = evaluateRateConstraintsAt(safeNow, sortedHistory, policy);

  const blockedReasons: SlotBlockReason[] = [];
  const reasons: string[] = [];

  if (quietHoursActive) {
    blockedReasons.push("quiet_hours");
    reasons.push("Current timestamp falls within configured quiet hours");
  }
  if (!inAllowedWindow) {
    blockedReasons.push("outside_allowed_window");
    reasons.push("Current timestamp is outside configured allowed posting windows");
  }
  if (rate.minIntervalRemainingMs > 0) {
    blockedReasons.push("min_interval");
  }
  if (rate.blockedByBurst) {
    blockedReasons.push("burst_limit");
  }
  if (rate.blockedByRateLimit) {
    blockedReasons.push("rate_limit");
  }
  reasons.push(...rate.reasons);

  const allowed = blockedReasons.length === 0;
  const nextAvailableAtMs = allowed
    ? safeNow
    : computeNextAvailableSlot(safeNow, sortedHistory, policy, maxLookaheadDays);

  if (!allowed && nextAvailableAtMs === null) {
    blockedReasons.push("no_available_slot");
    reasons.push(`No valid posting slot available within ${maxLookaheadDays} days`);
  }

  return {
    platform: policy.platform,
    allowed,
    evaluatedAtMs: safeNow,
    evaluatedAtIso: new Date(safeNow).toISOString(),
    blockedReasons,
    reasons,
    nextAvailableAtMs,
    nextAvailableAtIso: nextAvailableAtMs !== null ? new Date(nextAvailableAtMs).toISOString() : null,
    waitMs: nextAvailableAtMs !== null ? Math.max(0, nextAvailableAtMs - safeNow) : null,
    minIntervalRemainingMs: rate.minIntervalRemainingMs,
    quietHoursActive,
    inAllowedWindow,
    windowUsage: rate.windowUsage,
  };
}

export function planPostingSchedule(
  count: number,
  startMs: number,
  historyMs: readonly number[],
  policy: PlatformSchedulePolicy,
  maxLookaheadDays = MAX_LOOKAHEAD_DAYS,
): PlannedPostingSlot[] {
  const targetCount = Math.max(0, Math.floor(count));
  if (targetCount === 0) return [];

  const virtualHistory = normalizeHistoryMs(historyMs);
  const slots: PlannedPostingSlot[] = [];
  let cursor = Math.floor(startMs);
  let prevSlotMs = cursor;

  for (let i = 0; i < targetCount; i++) {
    const nextSlot = computeNextAvailableSlot(cursor, virtualHistory, policy, maxLookaheadDays);
    if (nextSlot === null) break;

    slots.push({
      index: i,
      platform: policy.platform,
      scheduledAtMs: nextSlot,
      scheduledAtIso: new Date(nextSlot).toISOString(),
      waitFromPreviousMs: i === 0 ? Math.max(0, nextSlot - cursor) : Math.max(0, nextSlot - prevSlotMs),
    });

    virtualHistory.push(nextSlot);
    virtualHistory.sort((a, b) => a - b);
    prevSlotMs = nextSlot;
    // Advance cursor by at least 1ms if minIntervalMs is 0 so we don't stack identical timestamps unless rate allows
    const step =
      typeof policy.minIntervalMs === "number" && policy.minIntervalMs > 0
        ? Math.floor(policy.minIntervalMs)
        : 1;
    cursor = nextSlot + step;
  }

  return slots;
}

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function matchesLocalDate(parts: LocalClockParts, year: number, month: number, day: number): boolean {
  return parts.year === year && parts.month === month && parts.day === day;
}

/**
 * Compute exact UTC [startMs, endMs] allowed posting intervals for a local calendar date (YYYY-MM-DD)
 * after applying policy.allowedWindows and subtracting policy.quietHours.
 */
export function computeAllowedWindowsForDate(
  dateIso: string,
  policy: PlatformSchedulePolicy,
): AllowedWindowInterval[] {
  const m = ISO_DATE_RE.exec(dateIso.trim());
  if (!m) {
    throw new Error(`Invalid date string (expected YYYY-MM-DD): ${dateIso}`);
  }
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const probeUtc = Date.UTC(year, month - 1, day, 12, 0, 0, 0);
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    throw new Error(`Invalid calendar date: ${dateIso}`);
  }

  // Scan +/- 18h around UTC noon of that date at 1-minute resolution to locate the exact
  // local midnight boundaries even across DST and extreme UTC-12..UTC+14 offsets.
  const scanStart = probeUtc - 26 * HOUR_MS;
  const scanEnd = probeUtc + 26 * HOUR_MS;

  let dayStartMs: number | null = null;
  let dayEndMs: number | null = null;
  for (let ts = scanStart; ts <= scanEnd; ts += MINUTE_MS) {
    const parts = getLocalClockParts(ts, policy);
    if (matchesLocalDate(parts, year, month, day)) {
      if (dayStartMs === null) dayStartMs = ts;
      dayEndMs = ts + MINUTE_MS;
    } else if (dayStartMs !== null) {
      break;
    }
  }

  if (dayStartMs === null || dayEndMs === null) return [];

  const intervals: AllowedWindowInterval[] = [];
  let openStart: number | null = null;

  for (let ts = dayStartMs; ts < dayEndMs; ts += MINUTE_MS) {
    const permitted = isClockPermitted(ts, policy);
    if (permitted && openStart === null) {
      openStart = ts;
    } else if (!permitted && openStart !== null) {
      intervals.push({
        startMs: openStart,
        endMs: ts,
        startIso: new Date(openStart).toISOString(),
        endIso: new Date(ts).toISOString(),
        durationMs: ts - openStart,
      });
      openStart = null;
    }
  }

  if (openStart !== null) {
    intervals.push({
      startMs: openStart,
      endMs: dayEndMs,
      startIso: new Date(openStart).toISOString(),
      endIso: new Date(dayEndMs).toISOString(),
      durationMs: dayEndMs - openStart,
    });
  }

  return intervals;
}

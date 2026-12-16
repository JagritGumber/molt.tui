// Offline multi-day posting-plan builder over approved queue items.
// Schedules approved drafts across per-platform posting cadence, daily caps,
// allowed windows, and quiet-hours policies into deterministic Markdown, text, or JSON.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import { dirname } from "path";
import {
  expireStaleDrafts,
  loadApprovalQueue,
  type ApprovalDraft,
  type ApprovalPriority,
} from "../agents/approval-queue.ts";
import {
  computeNextAvailableSlot,
  getDefaultPlatformPolicy,
  type PlatformSchedulePolicy,
  type TimeWindowRule,
} from "../agents/posting-scheduler.ts";

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const WINDOW_SPEC_RE = /^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/;

const PRIORITY_RANK: Readonly<Record<ApprovalPriority, number>> = {
  high: 3,
  med: 2,
  low: 1,
};

export type UnscheduledReason =
  | "horizon_exhausted"
  | "expires_before_slot"
  | "no_available_slot";

export interface ScheduledPlanItem {
  slotIndex: number;
  draftId: string;
  agent: string;
  platform: string;
  priority: ApprovalPriority;
  tags: string[];
  scheduledAtMs: number;
  scheduledAtIso: string;
  utcDate: string;
  localDate: string;
  localTime: string;
  timeZoneLabel: string;
  waitFromPreviousMs: number;
  expiresAt: string | null;
  contentPreview: string;
}

export interface UnscheduledPlanItem {
  draftId: string;
  agent: string;
  platform: string;
  priority: ApprovalPriority;
  reason: UnscheduledReason;
  detail: string;
  expiresAt: string | null;
  contentPreview: string;
}

export interface PostingPlanDayBucket {
  date: string;
  count: number;
  platforms: string[];
  items: ScheduledPlanItem[];
}

export interface PlatformPolicySummary {
  platform: string;
  timeZoneLabel: string;
  minIntervalMinutes: number;
  dailyCap: number | null;
  quietHours: string[];
  allowedWindows: string[];
  scheduledCount: number;
  unscheduledCount: number;
}

export interface PostingPlanSummary {
  startIso: string;
  horizonEndIso: string;
  days: number;
  totalQueueDrafts: number;
  eligibleApprovedCount: number;
  skippedExpiredCount: number;
  scheduledCount: number;
  unscheduledCount: number;
  dayCountWithPosts: number;
  platforms: string[];
}

export interface PostingPlanReport {
  version: 1;
  ok: boolean;
  summary: PostingPlanSummary;
  policies: PlatformPolicySummary[];
  scheduled: ScheduledPlanItem[];
  byDay: PostingPlanDayBucket[];
  unscheduled: UnscheduledPlanItem[];
}

export interface BuildPostingPlanOptions {
  homeDir?: string;
  queuePath?: string;
  drafts?: readonly ApprovalDraft[];
  startIso?: string;
  days?: number;
  platform?: string;
  agent?: string;
  tags?: readonly string[];
  timeZone?: string;
  utcOffsetMinutes?: number;
  minIntervalMinutes?: number;
  dailyCap?: number;
  quietHours?: readonly TimeWindowRule[];
  allowedWindows?: readonly TimeWindowRule[];
  historyByPlatform?: Readonly<Record<string, readonly number[]>>;
  historyPath?: string;
  maxPreviewChars?: number;
}

export function parseTimeWindowSpec(spec: string): TimeWindowRule {
  const trimmed = spec.trim();
  const match = WINDOW_SPEC_RE.exec(trimmed);
  if (!match) {
    throw new Error(`Invalid time window "${spec}". Expected HH:MM-HH:MM (e.g. 23:00-07:00).`);
  }
  const startHour = Number(match[1]);
  const startMinute = Number(match[2]);
  const endHour = Number(match[3]);
  const endMinute = Number(match[4]);

  if (
    startHour < 0 ||
    startHour > 23 ||
    startMinute < 0 ||
    startMinute > 59 ||
    endHour < 0 ||
    endHour > 24 ||
    endMinute < 0 ||
    endMinute > 59 ||
    (endHour === 24 && endMinute !== 0)
  ) {
    throw new Error(`Out-of-range time window "${spec}". Use 00:00-24:00.`);
  }
  if (startHour === endHour && startMinute === endMinute) {
    throw new Error(`Empty time window "${spec}". Start and end times must differ.`);
  }
  return { startHour, startMinute, endHour, endMinute };
}

function pad2(n: number): string {
  return String(Math.floor(n)).padStart(2, "0");
}

function formatWindowRule(rule: TimeWindowRule): string {
  return `${pad2(rule.startHour)}:${pad2(rule.startMinute ?? 0)}-${pad2(rule.endHour)}:${pad2(rule.endMinute ?? 0)}`;
}

function formatTimeZoneLabel(policy: PlatformSchedulePolicy): string {
  if (policy.timeZone && policy.timeZone.trim()) {
    return policy.timeZone.trim();
  }
  const offset = policy.utcOffsetMinutes ?? 0;
  if (offset === 0) return "UTC";
  const sign = offset > 0 ? "+" : "-";
  const abs = Math.abs(Math.round(offset));
  return `UTC${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
}

function formatLocalDateTime(
  epochMs: number,
  policy: PlatformSchedulePolicy,
): { localDate: string; localTime: string } {
  if (policy.timeZone && policy.timeZone.trim()) {
    try {
      const fmt = new Intl.DateTimeFormat("en-US", {
        timeZone: policy.timeZone.trim(),
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      });
      const parts = fmt.formatToParts(new Date(epochMs));
      let year = "1970";
      let month = "01";
      let day = "01";
      let hour = "00";
      let minute = "00";
      for (const p of parts) {
        if (p.type === "year") year = p.value;
        else if (p.type === "month") month = p.value;
        else if (p.type === "day") day = p.value;
        else if (p.type === "hour") hour = p.value === "24" ? "00" : p.value;
        else if (p.type === "minute") minute = p.value;
      }
      return {
        localDate: `${year}-${month}-${day}`,
        localTime: `${hour}:${minute}`,
      };
    } catch {
      // Fall through to UTC offset calculation.
    }
  }

  const offsetMin =
    typeof policy.utcOffsetMinutes === "number" && Number.isFinite(policy.utcOffsetMinutes)
      ? Math.max(-12 * 60, Math.min(14 * 60, Math.round(policy.utcOffsetMinutes)))
      : 0;
  const shifted = new Date(epochMs + offsetMin * MINUTE_MS);
  return {
    localDate: `${shifted.getUTCFullYear()}-${pad2(shifted.getUTCMonth() + 1)}-${pad2(shifted.getUTCDate())}`,
    localTime: `${pad2(shifted.getUTCHours())}:${pad2(shifted.getUTCMinutes())}`,
  };
}

function makeContentPreview(content: string, maxChars: number): string {
  const collapsed = content.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  return collapsed.slice(0, Math.max(1, maxChars - 3)).trimEnd() + "...";
}

function loadDraftsFromQueuePath(queuePath: string): ApprovalDraft[] {
  if (!existsSync(queuePath)) {
    throw new Error(`Approval queue file not found: ${queuePath}`);
  }
  const raw = JSON.parse(readFileSync(queuePath, "utf-8")) as unknown;
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object" && Array.isArray((raw as { drafts?: unknown }).drafts)
      ? (raw as { drafts: unknown[] }).drafts
      : null;
  if (!list) {
    throw new Error(`Invalid approval queue JSON in ${queuePath}: expected array or { drafts: [] }`);
  }
  return list as ApprovalDraft[];
}

function parseTimestampValue(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.floor(value);
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function loadHistoryFromPath(historyPath: string): Record<string, number[]> {
  if (!existsSync(historyPath)) {
    throw new Error(`History file not found: ${historyPath}`);
  }
  const raw = JSON.parse(readFileSync(historyPath, "utf-8")) as unknown;
  const result: Record<string, number[]> = {};

  if (Array.isArray(raw)) {
    const timestamps: number[] = [];
    for (const item of raw) {
      if (item && typeof item === "object" && !Array.isArray(item)) {
        const obj = item as Record<string, unknown>;
        const platform = String(obj.platform ?? "*").trim().toLowerCase() || "*";
        const ts = parseTimestampValue(obj.ts ?? obj.postedAt ?? obj.timestamp);
        if (ts !== null) {
          (result[platform] ??= []).push(ts);
        }
      } else {
        const ts = parseTimestampValue(item);
        if (ts !== null) timestamps.push(ts);
      }
    }
    if (timestamps.length > 0) {
      result["*"] = timestamps;
    }
    return result;
  }

  if (raw && typeof raw === "object") {
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (!Array.isArray(value)) continue;
      const platform = key.trim().toLowerCase() || "*";
      const list = value
        .map(parseTimestampValue)
        .filter((ts): ts is number => ts !== null);
      result[platform] = list;
    }
    return result;
  }

  throw new Error(`Invalid history JSON in ${historyPath}`);
}

function buildEffectivePolicy(
  platform: string,
  options: BuildPostingPlanOptions,
): PlatformSchedulePolicy {
  const policy = getDefaultPlatformPolicy(platform);

  if (options.timeZone !== undefined) {
    policy.timeZone = options.timeZone;
    delete policy.utcOffsetMinutes;
  } else if (options.utcOffsetMinutes !== undefined) {
    delete policy.timeZone;
    policy.utcOffsetMinutes = options.utcOffsetMinutes;
  }

  if (options.minIntervalMinutes !== undefined) {
    policy.minIntervalMs = Math.max(0, Math.floor(options.minIntervalMinutes)) * MINUTE_MS;
  }

  if (options.dailyCap !== undefined) {
    const cap = Math.max(1, Math.floor(options.dailyCap));
    const existing = (policy.rateLimits ?? []).filter((r) => r.label !== "daily");
    policy.rateLimits = [...existing, { label: "daily", maxPosts: cap, windowMs: DAY_MS }];
  }

  if (options.quietHours !== undefined) {
    policy.quietHours = [...options.quietHours];
  }

  if (options.allowedWindows !== undefined) {
    policy.allowedWindows = [...options.allowedWindows];
  }

  return policy;
}

function compareDraftsForScheduling(a: ApprovalDraft, b: ApprovalDraft): number {
  const pDiff = (PRIORITY_RANK[b.priority] ?? 0) - (PRIORITY_RANK[a.priority] ?? 0);
  if (pDiff !== 0) return pDiff;
  const aTs = a.approvedAt ?? a.createdAt;
  const bTs = b.approvedAt ?? b.createdAt;
  if (aTs !== bTs) return aTs < bTs ? -1 : 1;
  return a.id.localeCompare(b.id);
}

export function buildPostingPlan(options: BuildPostingPlanOptions = {}): PostingPlanReport {
  const days = options.days ?? 3;
  if (!Number.isInteger(days) || days < 1 || days > 30) {
    throw new RangeError(`days must be an integer between 1 and 30, got ${String(days)}`);
  }

  const startMs = options.startIso ? Date.parse(options.startIso) : Date.now();
  if (!Number.isFinite(startMs)) {
    throw new Error(`Invalid start timestamp: ${String(options.startIso)}`);
  }
  const startIso = new Date(startMs).toISOString();
  const horizonEndMs = startMs + days * DAY_MS;
  const horizonEndIso = new Date(horizonEndMs).toISOString();
  const maxPreviewChars = Math.max(20, Math.floor(options.maxPreviewChars ?? 88));

  const rawDrafts: readonly ApprovalDraft[] =
    options.drafts !== undefined
      ? options.drafts
      : options.queuePath !== undefined
        ? loadDraftsFromQueuePath(options.queuePath)
        : loadApprovalQueue(options.homeDir);

  const sweep = expireStaleDrafts(rawDrafts, startIso);
  const expiredSet = new Set(sweep.expiredIds);
  const skippedExpiredCount = rawDrafts.filter(
    (d) => d.status === "approved" && expiredSet.has(d.id),
  ).length;

  const platformFilter = options.platform?.trim().toLowerCase();
  const agentFilter = options.agent?.trim().toLowerCase();
  const tagFilters = (options.tags ?? [])
    .map((t) => t.trim().toLowerCase())
    .filter((t) => t.length > 0);

  const approvedDrafts = sweep.drafts.filter((draft) => {
    if (draft.status !== "approved") return false;
    if (platformFilter && draft.platform.trim().toLowerCase() !== platformFilter) return false;
    if (agentFilter && draft.agent.trim().toLowerCase() !== agentFilter) return false;
    if (tagFilters.length > 0) {
      const draftTags = new Set(draft.tags.map((t) => t.trim().toLowerCase()));
      if (!tagFilters.every((t) => draftTags.has(t))) return false;
    }
    return true;
  });

  approvedDrafts.sort(compareDraftsForScheduling);

  const diskHistory = options.historyPath ? loadHistoryFromPath(options.historyPath) : {};
  const mergedHistory: Record<string, number[]> = {};
  for (const [k, v] of Object.entries(diskHistory)) {
    mergedHistory[k] = [...v];
  }
  if (options.historyByPlatform) {
    for (const [k, v] of Object.entries(options.historyByPlatform)) {
      const key = k.trim().toLowerCase();
      mergedHistory[key] = [...(mergedHistory[key] ?? []), ...v];
    }
  }

  // Group approved drafts by platform.
  const draftsByPlatform = new Map<string, ApprovalDraft[]>();
  for (const draft of approvedDrafts) {
    const plat = draft.platform.trim().toLowerCase() || "default";
    const bucket = draftsByPlatform.get(plat);
    if (bucket) bucket.push(draft);
    else draftsByPlatform.set(plat, [draft]);
  }

  const platforms = Array.from(draftsByPlatform.keys()).sort();
  const scheduled: ScheduledPlanItem[] = [];
  const unscheduled: UnscheduledPlanItem[] = [];
  const policies: PlatformPolicySummary[] = [];

  for (const plat of platforms) {
    const platDrafts = draftsByPlatform.get(plat)!;
    const policy = buildEffectivePolicy(plat, options);
    const timeZoneLabel = formatTimeZoneLabel(policy);
    const virtualHistory = [
      ...(mergedHistory["*"] ?? []),
      ...(mergedHistory[plat] ?? []),
    ].sort((a, b) => a - b);

    let cursor = Math.floor(startMs);
    let prevSlotMs = cursor;
    let platScheduled = 0;
    let platUnscheduled = 0;
    const lookaheadDays = Math.max(days + 2, 14);

    for (const draft of platDrafts) {
      const nextSlot = computeNextAvailableSlot(cursor, virtualHistory, policy, lookaheadDays);
      const preview = makeContentPreview(draft.content, maxPreviewChars);

      if (nextSlot === null) {
        platUnscheduled += 1;
        unscheduled.push({
          draftId: draft.id,
          agent: draft.agent,
          platform: plat,
          priority: draft.priority,
          reason: "no_available_slot",
          detail: "No open posting slot found under current quiet-hours and rate-limit rules.",
          expiresAt: draft.expiresAt,
          contentPreview: preview,
        });
        continue;
      }

      if (nextSlot >= horizonEndMs) {
        platUnscheduled += 1;
        unscheduled.push({
          draftId: draft.id,
          agent: draft.agent,
          platform: plat,
          priority: draft.priority,
          reason: "horizon_exhausted",
          detail: `Next available slot (${new Date(nextSlot).toISOString()}) falls outside the ${days}-day horizon ending ${horizonEndIso}.`,
          expiresAt: draft.expiresAt,
          contentPreview: preview,
        });
        continue;
      }

      if (draft.expiresAt !== null) {
        const expMs = Date.parse(draft.expiresAt);
        if (Number.isFinite(expMs) && nextSlot >= expMs) {
          platUnscheduled += 1;
          unscheduled.push({
            draftId: draft.id,
            agent: draft.agent,
            platform: plat,
            priority: draft.priority,
            reason: "expires_before_slot",
            detail: `Draft expires at ${draft.expiresAt} before next open slot ${new Date(nextSlot).toISOString()}.`,
            expiresAt: draft.expiresAt,
            contentPreview: preview,
          });
          continue;
        }
      }

      const scheduledAtIso = new Date(nextSlot).toISOString();
      const { localDate, localTime } = formatLocalDateTime(nextSlot, policy);
      const waitFromPreviousMs =
        platScheduled === 0 ? Math.max(0, nextSlot - cursor) : Math.max(0, nextSlot - prevSlotMs);

      scheduled.push({
        slotIndex: platScheduled,
        draftId: draft.id,
        agent: draft.agent,
        platform: plat,
        priority: draft.priority,
        tags: [...draft.tags],
        scheduledAtMs: nextSlot,
        scheduledAtIso,
        utcDate: scheduledAtIso.slice(0, 10),
        localDate,
        localTime,
        timeZoneLabel,
        waitFromPreviousMs,
        expiresAt: draft.expiresAt,
        contentPreview: preview,
      });

      virtualHistory.push(nextSlot);
      virtualHistory.sort((a, b) => a - b);
      prevSlotMs = nextSlot;
      const step =
        typeof policy.minIntervalMs === "number" && policy.minIntervalMs > 0
          ? Math.floor(policy.minIntervalMs)
          : 1;
      cursor = nextSlot + step;
      platScheduled += 1;
    }

    const dailyRule = (policy.rateLimits ?? []).find((r) => r.label === "daily");
    policies.push({
      platform: plat,
      timeZoneLabel,
      minIntervalMinutes: Math.round((policy.minIntervalMs ?? 0) / MINUTE_MS),
      dailyCap: dailyRule ? dailyRule.maxPosts : null,
      quietHours: (policy.quietHours ?? []).map(formatWindowRule),
      allowedWindows: (policy.allowedWindows ?? []).map(formatWindowRule),
      scheduledCount: platScheduled,
      unscheduledCount: platUnscheduled,
    });
  }

  scheduled.sort((a, b) => {
    if (a.scheduledAtMs !== b.scheduledAtMs) return a.scheduledAtMs - b.scheduledAtMs;
    if (a.platform !== b.platform) return a.platform.localeCompare(b.platform);
    return a.draftId.localeCompare(b.draftId);
  });

  // Re-index global slotIndex chronologically for clean reading.
  for (let i = 0; i < scheduled.length; i++) {
    scheduled[i]!.slotIndex = i + 1;
  }

  const dayMap = new Map<string, ScheduledPlanItem[]>();
  for (const item of scheduled) {
    const bucket = dayMap.get(item.localDate);
    if (bucket) bucket.push(item);
    else dayMap.set(item.localDate, [item]);
  }

  const byDay: PostingPlanDayBucket[] = Array.from(dayMap.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, items]) => ({
      date,
      count: items.length,
      platforms: Array.from(new Set(items.map((i) => i.platform))).sort(),
      items,
    }));

  return {
    version: 1,
    ok: unscheduled.length === 0,
    summary: {
      startIso,
      horizonEndIso,
      days,
      totalQueueDrafts: rawDrafts.length,
      eligibleApprovedCount: approvedDrafts.length,
      skippedExpiredCount,
      scheduledCount: scheduled.length,
      unscheduledCount: unscheduled.length,
      dayCountWithPosts: byDay.length,
      platforms,
    },
    policies,
    scheduled,
    byDay,
    unscheduled,
  };
}

function escapeMdCell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\n/g, " ");
}

export function formatPostingPlanMarkdown(plan: PostingPlanReport): string {
  const s = plan.summary;
  const lines: string[] = [
    `# Multi-Day Posting Plan (${s.days} days)`,
    "",
    "## Summary",
    `- Window: ${s.startIso} to ${s.horizonEndIso}`,
    `- Approved drafts eligible: ${s.eligibleApprovedCount} (total in queue: ${s.totalQueueDrafts}, expired skipped: ${s.skippedExpiredCount})`,
    `- Scheduled: ${s.scheduledCount} across ${s.dayCountWithPosts} day(s)`,
    `- Unscheduled: ${s.unscheduledCount}`,
    `- Platforms: ${s.platforms.length > 0 ? s.platforms.join(", ") : "none"}`,
  ];

  if (plan.policies.length > 0) {
    lines.push(
      "",
      "## Cadence and Quiet-Hours Policies",
      "| Platform | Timezone | Min Interval | Daily Cap | Quiet Hours | Allowed Windows | Scheduled / Unscheduled |",
      "| --- | --- | ---: | ---: | --- | --- | --- |",
    );
    for (const p of plan.policies) {
      lines.push(
        `| ${p.platform} | ${p.timeZoneLabel} | ${p.minIntervalMinutes}m | ` +
          `${p.dailyCap !== null ? String(p.dailyCap) : "none"} | ` +
          `${p.quietHours.length > 0 ? p.quietHours.join(", ") : "none"} | ` +
          `${p.allowedWindows.length > 0 ? p.allowedWindows.join(", ") : "all"} | ` +
          `${p.scheduledCount} / ${p.unscheduledCount} |`,
      );
    }
  }

  lines.push("", "## Schedule");
  if (plan.byDay.length === 0) {
    lines.push("No approved drafts scheduled in this horizon.");
  } else {
    for (const day of plan.byDay) {
      lines.push(
        "",
        `### ${day.date} (${day.count} post${day.count === 1 ? "" : "s"})`,
        "| # | Local Time | UTC Timestamp | Platform | Priority | Draft ID | Agent | Preview |",
        "| ---: | --- | --- | --- | --- | --- | --- | --- |",
      );
      for (const item of day.items) {
        lines.push(
          `| ${item.slotIndex} | ${item.localTime} ${item.timeZoneLabel} | ${item.scheduledAtIso} | ` +
            `${item.platform} | ${item.priority} | ${escapeMdCell(item.draftId)} | ` +
            `${escapeMdCell(item.agent)} | ${escapeMdCell(item.contentPreview)} |`,
        );
      }
    }
  }

  if (plan.unscheduled.length > 0) {
    lines.push(
      "",
      "## Unscheduled Drafts",
      "| Draft ID | Platform | Priority | Reason | Detail |",
      "| --- | --- | --- | --- | --- |",
    );
    for (const item of plan.unscheduled) {
      lines.push(
        `| ${escapeMdCell(item.draftId)} | ${item.platform} | ${item.priority} | ` +
          `${item.reason} | ${escapeMdCell(item.detail)} |`,
      );
    }
  }

  return lines.join("\n") + "\n";
}

export function formatPostingPlanText(plan: PostingPlanReport): string {
  const s = plan.summary;
  const lines: string[] = [
    `Posting Plan (${s.days}d: ${s.startIso} -> ${s.horizonEndIso})`,
    `Eligible: ${s.eligibleApprovedCount} | Scheduled: ${s.scheduledCount} | Unscheduled: ${s.unscheduledCount} | Expired skipped: ${s.skippedExpiredCount}`,
  ];

  if (plan.byDay.length === 0) {
    lines.push("No approved drafts scheduled in this horizon.");
  } else {
    for (const day of plan.byDay) {
      lines.push("");
      lines.push(`[${day.date}] (${day.count})`);
      for (const item of day.items) {
        lines.push(
          `  #${item.slotIndex} ${item.localTime} ${item.timeZoneLabel} (${item.scheduledAtIso}) [${item.platform}/${item.priority}] ${item.draftId} (${item.agent}): ${item.contentPreview}`,
        );
      }
    }
  }

  if (plan.unscheduled.length > 0) {
    lines.push("");
    lines.push("Unscheduled:");
    for (const item of plan.unscheduled) {
      lines.push(`  - ${item.draftId} [${item.platform}/${item.priority}] ${item.reason}: ${item.detail}`);
    }
  }

  return lines.join("\n") + "\n";
}

export function writePlanOutputAtomic(outPath: string, content: string): string {
  mkdirSync(dirname(outPath), { recursive: true });
  const tmpPath = `${outPath}.${process.pid}.tmp`;
  writeFileSync(tmpPath, content, "utf-8");
  renameSync(tmpPath, outPath);
  return outPath;
}

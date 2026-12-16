// Offline daily digest generator summarizing local tasks, approval queue,
// redacted session transcripts, and RL topic metrics into deterministic Markdown or JSON.
// Zero network or LLM calls.

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "fs";
import { homedir } from "os";
import { dirname, join } from "path";
import {
  filterApprovalQueue,
  loadApprovalQueue,
  summarizeApprovalQueue,
  type ApprovalStatus,
} from "../agents/approval-queue.ts";
import { redactString } from "../agents/redaction.ts";
import { isValidSessionId, parseSessionJsonl } from "../agents/session-recorder.ts";
import { evaluateTaskReadiness, scheduleTaskQueue } from "../tasks/scheduler.ts";
import type { Priority, Task, TaskStatus } from "../tasks/store.ts";

export interface DailyDigestOptions {
  homeDir?: string;
  agent?: string;
  date?: string; // YYYY-MM-DD (UTC)
  days?: number; // Lookback window in days (default: 1)
  now?: Date | string;
}

export interface DigestTaskHighlight {
  id: string;
  title: string;
  priority: Priority;
  status: TaskStatus;
  dueDate: string;
  score: number;
}

export interface DigestTasksSection {
  total: number;
  todo: number;
  inProgress: number;
  done: number;
  ready: number;
  blocked: number;
  overdue: number;
  dueToday: number;
  completedInWindow: number;
  corruptFiles: number;
  topScheduled: DigestTaskHighlight[];
}

export interface DigestApprovalItem {
  id: string;
  agent: string;
  platform: string;
  status: ApprovalStatus;
  priority: "low" | "med" | "high";
  expiresAt: string | null;
  preview: string;
}

export interface DigestApprovalSection {
  total: number;
  counts: Record<ApprovalStatus, number>;
  transitionsInWindow: number;
  expiringSoon: number;
  oldestPendingAt: string | null;
  pendingReview: DigestApprovalItem[];
}

export interface DigestTranscriptError {
  sessionId: string;
  seq: number;
  ts: string;
  actor: string;
  summary: string;
}

export interface DigestTranscriptsSection {
  totalSessions: number;
  activeSessionsInWindow: number;
  totalEventsInWindow: number;
  errorEventsInWindow: number;
  errorRateInWindow: number;
  skippedLines: number;
  byActor: Record<string, { events: number; errors: number }>;
  recentErrors: DigestTranscriptError[];
}

export interface DigestTopicMetric {
  topic: string;
  status: "top_performing" | "saturated" | "emerging" | "steady";
  posts: number;
  share: number;
  median: number;
  p75: number;
  trimmedMean: number;
}

export interface DigestRlSection {
  totalTracked: number;
  measured: number;
  pending: number;
  overallMedian: number;
  overallP75: number;
  overallTrimmedMean: number;
  topPerformingTopics: string[];
  saturatedTopics: string[];
  topics: DigestTopicMetric[];
}

export interface DailyDigestReport {
  version: 1;
  homeDir: string;
  generatedAt: string;
  windowStart: string;
  windowEnd: string;
  windowDays: number;
  agentFilter: string | null;
  tasks: DigestTasksSection;
  approvals: DigestApprovalSection;
  transcripts: DigestTranscriptsSection;
  rl: DigestRlSection;
}

const VALID_PRIORITIES = new Set<Priority>(["low", "med", "high"]);
const VALID_STATUSES = new Set<TaskStatus>(["todo", "in-progress", "done"]);
const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 24 * 60 * 60 * 1000;

const TOPIC_KEYWORDS: Readonly<Record<string, readonly string[]>> = {
  "ai-agents": [
    "agent",
    "agents",
    "claude",
    "codex",
    "copilot",
    "eval",
    "evals",
    "gemini",
    "llm",
    "mcp",
    "openai",
    "prompt",
    "rag",
  ],
  "devtools-cli": [
    "bun",
    "cargo",
    "cli",
    "debugger",
    "git",
    "linter",
    "neovim",
    "pytest",
    "ruff",
    "shell",
    "terminal",
    "tui",
    "uv",
    "workflow",
  ],
  "frontend-ui": [
    "browser",
    "css",
    "dom",
    "frontend",
    "hmr",
    "next.js",
    "nextjs",
    "react",
    "solid",
    "svelte",
    "tailwind",
    "typescript",
    "ui",
    "vite",
  ],
  "infra-devops": [
    "aws",
    "ci",
    "cloud",
    "container",
    "cron",
    "deploy",
    "docker",
    "k8s",
    "kubernetes",
    "linux",
    "monitoring",
    "pipeline",
    "queue",
  ],
  "startups-indie": [
    "customers",
    "founder",
    "growth",
    "indie",
    "launch",
    "mrr",
    "pricing",
    "revenue",
    "saas",
    "shipped",
    "startup",
    "users",
  ],
  "systems-perf": [
    "async",
    "benchmark",
    "cache",
    "compiler",
    "go",
    "golang",
    "latency",
    "memory",
    "postgres",
    "rust",
    "sqlite",
    "wasm",
    "zig",
  ],
};

function round4(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 10_000) / 10_000;
}

function safeRate(numerator: number, denominator: number): number {
  if (denominator <= 0) return 0;
  return round4(numerator / denominator);
}

function safeNonNeg(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

export function resolveDigestHomeDir(homeDir?: string): string {
  if (homeDir?.trim()) return homeDir.trim();
  const envHome = process.env.MOLTUI_HOME?.trim();
  return envHome || join(homedir(), ".moltui");
}

function resolveDigestWindow(options: DailyDigestOptions): {
  now: Date;
  windowStart: Date;
  windowEnd: Date;
  windowDays: number;
} {
  const days =
    typeof options.days === "number" && Number.isFinite(options.days) && options.days >= 1
      ? Math.floor(options.days)
      : 1;

  if (options.date !== undefined) {
    const trimmed = options.date.trim();
    if (!ISO_DATE_RE.test(trimmed)) {
      throw new Error(`Invalid --date format: ${options.date}. Use YYYY-MM-DD.`);
    }
    const endDate = new Date(`${trimmed}T23:59:59.999Z`);
    if (!Number.isFinite(endDate.getTime())) {
      throw new Error(`Invalid calendar date for --date: ${options.date}`);
    }
    const startDate = new Date(Date.UTC(
      endDate.getUTCFullYear(),
      endDate.getUTCMonth(),
      endDate.getUTCDate() - (days - 1),
      0,
      0,
      0,
      0,
    ));
    const generatedNow = options.now !== undefined ? parseNow(options.now) : endDate;
    return { now: generatedNow, windowStart: startDate, windowEnd: endDate, windowDays: days };
  }

  const now = options.now !== undefined ? parseNow(options.now) : new Date();
  const windowEnd = now;
  const windowStart = new Date(now.getTime() - days * DAY_MS);
  return { now, windowStart, windowEnd, windowDays: days };
}

function parseNow(value: Date | string): Date {
  const d = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(d.getTime())) {
    throw new Error(`Invalid ISO timestamp for --now: ${String(value)}`);
  }
  return d;
}

function normalizeTaskRaw(raw: unknown): Task | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.id !== "string" || !SAFE_ID_RE.test(obj.id) || obj.id.includes("..")) {
    return null;
  }
  if (typeof obj.title !== "string" || !obj.title.trim()) return null;
  const priority: Priority =
    typeof obj.priority === "string" && VALID_PRIORITIES.has(obj.priority as Priority)
      ? (obj.priority as Priority)
      : "med";
  const status: TaskStatus =
    typeof obj.status === "string" && VALID_STATUSES.has(obj.status as TaskStatus)
      ? (obj.status as TaskStatus)
      : "todo";
  const tags = Array.isArray(obj.tags)
    ? obj.tags.filter((t): t is string => typeof t === "string" && t.trim().length > 0)
    : [];
  const dependsOn = Array.isArray(obj.dependsOn)
    ? [
        ...new Set(
          obj.dependsOn
            .filter((d): d is string => typeof d === "string" && SAFE_ID_RE.test(d.trim()))
            .map((d) => d.trim()),
        ),
      ]
    : undefined;
  const createdAt = typeof obj.createdAt === "string" ? obj.createdAt : "";
  const updatedAt = typeof obj.updatedAt === "string" ? obj.updatedAt : createdAt;

  return {
    id: obj.id,
    title: obj.title,
    description: typeof obj.description === "string" ? obj.description : "",
    priority,
    status,
    dueDate: typeof obj.dueDate === "string" ? obj.dueDate : "",
    tags,
    ...(dependsOn && dependsOn.length > 0 ? { dependsOn } : {}),
    createdAt,
    updatedAt,
  };
}

function collectTasksSection(
  homeDir: string,
  windowStart: Date,
  windowEnd: Date,
): DigestTasksSection {
  const tasksDir = join(homeDir, "tasks");
  const tasks: Task[] = [];
  let corruptFiles = 0;

  if (existsSync(tasksDir)) {
    const files = readdirSync(tasksDir)
      .filter((f) => f.endsWith(".json"))
      .sort();
    for (const file of files) {
      try {
        const parsed = JSON.parse(readFileSync(join(tasksDir, file), "utf-8"));
        const task = normalizeTaskRaw(parsed);
        if (task) tasks.push(task);
        else corruptFiles += 1;
      } catch {
        corruptFiles += 1;
      }
    }
  }

  let todo = 0;
  let inProgress = 0;
  let done = 0;
  let overdue = 0;
  let dueToday = 0;
  let completedInWindow = 0;

  const endDateIso = windowEnd.toISOString().slice(0, 10);
  const startMs = windowStart.getTime();
  const endMs = windowEnd.getTime();

  for (const task of tasks) {
    if (task.status === "todo") todo += 1;
    else if (task.status === "in-progress") inProgress += 1;
    else done += 1;

    if (task.status !== "done" && ISO_DATE_RE.test(task.dueDate)) {
      if (task.dueDate < endDateIso) overdue += 1;
      else if (task.dueDate === endDateIso) dueToday += 1;
    }

    if (task.status === "done") {
      const updatedMs = Date.parse(task.updatedAt);
      if (Number.isFinite(updatedMs) && updatedMs >= startMs && updatedMs <= endMs) {
        completedInWindow += 1;
      }
    }
  }

  const readiness = evaluateTaskReadiness(tasks);
  let ready = 0;
  let blocked = 0;
  for (const entry of readiness.values()) {
    if (entry.state === "ready") ready += 1;
    else if (entry.state === "blocked") blocked += 1;
  }

  const scheduled = scheduleTaskQueue(tasks, { now: windowEnd, limit: 5 });
  const topScheduled: DigestTaskHighlight[] = scheduled.ready.map((item) => ({
    id: item.task.id,
    title: item.task.title,
    priority: item.task.priority,
    status: item.task.status,
    dueDate: item.task.dueDate,
    score: item.score,
  }));

  return {
    total: tasks.length,
    todo,
    inProgress,
    done,
    ready,
    blocked,
    overdue,
    dueToday,
    completedInWindow,
    corruptFiles,
    topScheduled,
  };
}

function collectApprovalsSection(
  homeDir: string,
  agentFilter: string | null,
  now: Date,
  windowStart: Date,
  windowEnd: Date,
): DigestApprovalSection {
  const allDrafts = loadApprovalQueue(homeDir);
  const scoped = agentFilter
    ? allDrafts.filter((d) => d.agent.toLowerCase() === agentFilter.toLowerCase())
    : allDrafts;
  const summary = summarizeApprovalQueue(scoped, now);

  const startMs = windowStart.getTime();
  const endMs = windowEnd.getTime();
  let transitionsInWindow = 0;
  for (const draft of scoped) {
    for (const entry of draft.history) {
      const ts = Date.parse(entry.at);
      if (Number.isFinite(ts) && ts >= startMs && ts <= endMs) {
        transitionsInWindow += 1;
      }
    }
  }

  const pendingDrafts = filterApprovalQueue(scoped, {
    status: ["pending", "revised"],
    sortBy: "priority",
    sortOrder: "desc",
    limit: 5,
  });

  const pendingReview: DigestApprovalItem[] = pendingDrafts.map((d) => ({
    id: d.id,
    agent: d.agent,
    platform: d.platform,
    status: d.status,
    priority: d.priority,
    expiresAt: d.expiresAt,
    preview: d.content.length > 80 ? `${d.content.slice(0, 77)}...` : d.content,
  }));

  return {
    total: summary.total,
    counts: summary.counts,
    transitionsInWindow,
    expiringSoon: summary.expiringSoon,
    oldestPendingAt: summary.oldestPendingAt,
    pendingReview,
  };
}

function collectTranscriptsSection(
  homeDir: string,
  agentFilter: string | null,
  windowStart: Date,
  windowEnd: Date,
): DigestTranscriptsSection {
  const sessionsDir = join(homeDir, "sessions");
  const normalizedAgent = agentFilter ? agentFilter.toLowerCase() : null;
  const startMs = windowStart.getTime();
  const endMs = windowEnd.getTime();

  let totalSessions = 0;
  let activeSessionsInWindow = 0;
  let totalEventsInWindow = 0;
  let errorEventsInWindow = 0;
  let skippedLines = 0;
  const actorMap = new Map<string, { events: number; errors: number }>();
  const errors: DigestTranscriptError[] = [];

  if (existsSync(sessionsDir)) {
    const files = readdirSync(sessionsDir)
      .filter((f) => f.endsWith(".jsonl"))
      .sort();

    for (const file of files) {
      const sid = file.slice(0, -".jsonl".length);
      if (!isValidSessionId(sid)) continue;
      let raw = "";
      try {
        raw = readFileSync(join(sessionsDir, file), "utf-8");
      } catch {
        continue;
      }

      totalSessions += 1;
      const parsed = parseSessionJsonl(raw);
      skippedLines += parsed.skippedLines;

      let sessionHadWindowEvent = false;
      for (const evt of parsed.events) {
        const actor = evt.actor || "system";
        if (normalizedAgent && actor.toLowerCase() !== normalizedAgent) {
          continue;
        }
        const tsMs = Date.parse(evt.ts);
        if (!Number.isFinite(tsMs) || tsMs < startMs || tsMs > endMs) {
          continue;
        }

        sessionHadWindowEvent = true;
        totalEventsInWindow += 1;
        const bucket = actorMap.get(actor) ?? { events: 0, errors: 0 };
        bucket.events += 1;

        const isError =
          evt.kind === "error" ||
          (evt.payload &&
            typeof evt.payload === "object" &&
            !Array.isArray(evt.payload) &&
            (evt.payload as Record<string, unknown>).error !== undefined);

        if (isError) {
          errorEventsInWindow += 1;
          bucket.errors += 1;
          errors.push({
            sessionId: evt.sessionId || sid,
            seq: evt.seq,
            ts: evt.ts,
            actor,
            summary: redactString(evt.summary || "(no summary)"),
          });
        }
        actorMap.set(actor, bucket);
      }

      if (sessionHadWindowEvent) {
        activeSessionsInWindow += 1;
      }
    }
  }

  errors.sort((a, b) => {
    const tsCmp = b.ts.localeCompare(a.ts);
    if (tsCmp !== 0) return tsCmp;
    const sidCmp = a.sessionId.localeCompare(b.sessionId);
    if (sidCmp !== 0) return sidCmp;
    return b.seq - a.seq;
  });

  const byActor: Record<string, { events: number; errors: number }> = {};
  for (const actor of Array.from(actorMap.keys()).sort()) {
    byActor[actor] = actorMap.get(actor)!;
  }

  return {
    totalSessions,
    activeSessionsInWindow,
    totalEventsInWindow,
    errorEventsInWindow,
    errorRateInWindow: safeRate(errorEventsInWindow, totalEventsInWindow),
    skippedLines,
    byActor,
    recentErrors: errors.slice(0, 5),
  };
}

function computePercentile(values: readonly number[], quantile: number): number {
  const clean = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (clean.length === 0) return 0;
  if (clean.length === 1) return round4(clean[0]!);
  const q = Math.max(0, Math.min(1, quantile));
  const pos = q * (clean.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return round4(clean[lo]!);
  return round4(clean[lo]! + (clean[hi]! - clean[lo]!) * (pos - lo));
}

function computeTrimmedMean(values: readonly number[], trimRatio = 0.2): number {
  const clean = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  const n = clean.length;
  if (n === 0) return 0;
  const k = Math.floor(n * Math.max(0, Math.min(0.49, trimRatio)));
  const sliced = k > 0 && n - 2 * k >= 1 ? clean.slice(k, n - k) : clean;
  const sum = sliced.reduce((acc, v) => acc + v, 0);
  return round4(sum / sliced.length);
}

function classifyTopicSlug(text: string, explicitTopic?: string): string {
  if (explicitTopic && explicitTopic.trim()) {
    const slug = explicitTopic.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    if (slug) return slug;
  }
  const lowered = text.toLowerCase();
  const tokens = new Set(lowered.match(/[a-z0-9][a-z0-9.+-]*/g) ?? []);
  let bestTopic = "general";
  let bestScore = 0;

  for (const topic of Object.keys(TOPIC_KEYWORDS).sort()) {
    let score = 0;
    for (const kw of TOPIC_KEYWORDS[topic]!) {
      if (kw.includes(" ")) {
        if (lowered.includes(kw)) score += 2;
      } else if (tokens.has(kw)) {
        score += 1;
      }
    }
    if (score > bestScore) {
      bestScore = score;
      bestTopic = topic;
    }
  }
  return bestTopic;
}

function collectRlSection(homeDir: string): DigestRlSection {
  const rlPath = join(homeDir, "twitter-rl.json");
  if (!existsSync(rlPath)) {
    return {
      totalTracked: 0,
      measured: 0,
      pending: 0,
      overallMedian: 0,
      overallP75: 0,
      overallTrimmedMean: 0,
      topPerformingTopics: [],
      saturatedTopics: [],
      topics: [],
    };
  }

  let parsed: unknown = null;
  try {
    parsed = JSON.parse(readFileSync(rlPath, "utf-8"));
  } catch {
    return {
      totalTracked: 0,
      measured: 0,
      pending: 0,
      overallMedian: 0,
      overallP75: 0,
      overallTrimmedMean: 0,
      topPerformingTopics: [],
      saturatedTopics: [],
      topics: [],
    };
  }

  const tracked =
    parsed && typeof parsed === "object" && Array.isArray((parsed as { tracked?: unknown }).tracked)
      ? ((parsed as { tracked: unknown[] }).tracked as Record<string, unknown>[])
      : [];

  let measuredCount = 0;
  let pendingCount = 0;
  const measuredItems: { topic: string; score: number }[] = [];

  for (const item of tracked) {
    if (!item || typeof item !== "object") continue;
    const metrics =
      item.metrics && typeof item.metrics === "object" && !Array.isArray(item.metrics)
        ? (item.metrics as Record<string, unknown>)
        : null;
    const isMeasured = Boolean(item.measured) || metrics !== null || typeof item.score === "number";
    if (!isMeasured) {
      pendingCount += 1;
      continue;
    }

    measuredCount += 1;
    const likes = safeNonNeg(item.likes ?? metrics?.likes);
    const retweets = safeNonNeg(item.retweets ?? metrics?.retweets);
    const replies = safeNonNeg(item.replies ?? metrics?.replies);
    const rawScore =
      typeof item.score === "number" && Number.isFinite(item.score)
        ? item.score
        : typeof metrics?.score === "number" && Number.isFinite(metrics.score)
          ? metrics.score
          : replies * 5 + retweets * 3 + likes;

    const text = typeof item.text === "string" ? item.text : "";
    const explicitTopic = typeof item.topic === "string" ? item.topic : undefined;
    const topic = classifyTopicSlug(text, explicitTopic);
    measuredItems.push({ topic, score: round4(rawScore) });
  }

  const allScores = measuredItems.map((m) => m.score);
  const overallMedian = computePercentile(allScores, 0.5);
  const overallP75 = computePercentile(allScores, 0.75);
  const overallTrimmedMean = computeTrimmedMean(allScores);

  const byTopic = new Map<string, number[]>();
  for (const item of measuredItems) {
    const list = byTopic.get(item.topic) ?? [];
    list.push(item.score);
    byTopic.set(item.topic, list);
  }

  const topics: DigestTopicMetric[] = [];
  for (const topic of Array.from(byTopic.keys()).sort()) {
    const scores = byTopic.get(topic)!;
    const share = safeRate(scores.length, measuredItems.length);
    const median = computePercentile(scores, 0.5);
    const p75 = computePercentile(scores, 0.75);
    const trimmedMean = computeTrimmedMean(scores);

    let status: DigestTopicMetric["status"] = "steady";
    if (scores.length >= 3 && share >= 0.3 && median <= overallMedian && trimmedMean <= overallTrimmedMean) {
      status = "saturated";
    } else if (
      scores.length >= 2 &&
      median > 0 &&
      (median >= overallMedian * 1.15 || p75 >= overallP75 * 1.15) &&
      trimmedMean >= overallTrimmedMean
    ) {
      status = "top_performing";
    } else if (scores.length < 2 && median > overallMedian) {
      status = "emerging";
    }

    topics.push({
      topic,
      status,
      posts: scores.length,
      share,
      median,
      p75,
      trimmedMean,
    });
  }

  topics.sort(
    (a, b) =>
      b.trimmedMean - a.trimmedMean ||
      b.median - a.median ||
      b.p75 - a.p75 ||
      a.topic.localeCompare(b.topic),
  );

  return {
    totalTracked: measuredCount + pendingCount,
    measured: measuredCount,
    pending: pendingCount,
    overallMedian,
    overallP75,
    overallTrimmedMean,
    topPerformingTopics: topics.filter((t) => t.status === "top_performing").map((t) => t.topic),
    saturatedTopics: topics.filter((t) => t.status === "saturated").map((t) => t.topic),
    topics,
  };
}

export function collectDailyDigest(options: DailyDigestOptions = {}): DailyDigestReport {
  const homeDir = resolveDigestHomeDir(options.homeDir);
  const agentFilter = options.agent?.trim() ? options.agent.trim() : null;
  const { now, windowStart, windowEnd, windowDays } = resolveDigestWindow(options);

  return {
    version: 1,
    homeDir,
    generatedAt: now.toISOString(),
    windowStart: windowStart.toISOString(),
    windowEnd: windowEnd.toISOString(),
    windowDays,
    agentFilter,
    tasks: collectTasksSection(homeDir, windowStart, windowEnd),
    approvals: collectApprovalsSection(homeDir, agentFilter, now, windowStart, windowEnd),
    transcripts: collectTranscriptsSection(homeDir, agentFilter, windowStart, windowEnd),
    rl: collectRlSection(homeDir),
  };
}

export function formatDailyDigestMarkdown(report: DailyDigestReport): string {
  const lines: string[] = [
    `# Molt.tui Daily Digest (${report.windowEnd.slice(0, 10)})`,
    "",
    `- Generated at: ${report.generatedAt}`,
    `- Window: ${report.windowStart} to ${report.windowEnd} (${report.windowDays}d)`,
    `- Agent filter: ${report.agentFilter ?? "all"}`,
    "",
    "## Tasks",
    "",
    `- Total: ${report.tasks.total} (todo=${report.tasks.todo}, in-progress=${report.tasks.inProgress}, done=${report.tasks.done})`,
    `- Readiness: ready=${report.tasks.ready}, blocked=${report.tasks.blocked}, overdue=${report.tasks.overdue}, dueToday=${report.tasks.dueToday}`,
    `- Completed in window: ${report.tasks.completedInWindow}`,
  ];

  if (report.tasks.topScheduled.length > 0) {
    lines.push("", "### Top Scheduled Tasks", "");
    for (const t of report.tasks.topScheduled) {
      const due = t.dueDate ? ` (due ${t.dueDate})` : "";
      lines.push(`- [${t.priority}] ${t.title} (${t.id})${due} score=${t.score}`);
    }
  }

  lines.push(
    "",
    "## Approval Queue",
    "",
    `- Total: ${report.approvals.total} (pending=${report.approvals.counts.pending}, revised=${report.approvals.counts.revised}, approved=${report.approvals.counts.approved}, rejected=${report.approvals.counts.rejected}, expired=${report.approvals.counts.expired})`,
    `- Transitions in window: ${report.approvals.transitionsInWindow} | Expiring soon (24h): ${report.approvals.expiringSoon}`,
  );

  if (report.approvals.pendingReview.length > 0) {
    lines.push("", "### Pending Review", "");
    for (const item of report.approvals.pendingReview) {
      lines.push(
        `- [${item.priority}] ${item.id} (${item.agent}/${item.platform}, ${item.status}): ${item.preview}`,
      );
    }
  }

  lines.push(
    "",
    "## Session Transcripts",
    "",
    `- Sessions: ${report.transcripts.totalSessions} total, ${report.transcripts.activeSessionsInWindow} active in window`,
    `- Events in window: ${report.transcripts.totalEventsInWindow} (errors=${report.transcripts.errorEventsInWindow}, rate=${Math.round(report.transcripts.errorRateInWindow * 10000) / 100}%)`,
  );

  if (report.transcripts.recentErrors.length > 0) {
    lines.push("", "### Recent Errors (Redacted)", "");
    for (const err of report.transcripts.recentErrors) {
      lines.push(`- [${err.ts}] ${err.sessionId}#${err.seq} (${err.actor}): ${err.summary}`);
    }
  }

  lines.push(
    "",
    "## RL Topic Metrics",
    "",
    `- Tracked posts: ${report.rl.totalTracked} (measured=${report.rl.measured}, pending=${report.rl.pending})`,
    `- Overall median=${report.rl.overallMedian}, p75=${report.rl.overallP75}, trimmedMean=${report.rl.overallTrimmedMean}`,
    `- Top-performing topics: ${report.rl.topPerformingTopics.join(", ") || "none"}`,
    `- Saturated topics: ${report.rl.saturatedTopics.join(", ") || "none"}`,
  );

  if (report.rl.topics.length > 0) {
    lines.push(
      "",
      "| Topic | Status | Posts | Share | Median | P75 | Trimmed Mean |",
      "| --- | --- | ---: | ---: | ---: | ---: | ---: |",
    );
    for (const topic of report.rl.topics) {
      lines.push(
        `| ${topic.topic} | ${topic.status} | ${topic.posts} | ${Math.round(topic.share * 100)}% | ${topic.median} | ${topic.p75} | ${topic.trimmedMean} |`,
      );
    }
  }

  return lines.join("\n");
}

export function writeDigestFile(outPath: string, content: string): string {
  mkdirSync(dirname(outPath), { recursive: true });
  const tmpPath = `${outPath}.${process.pid}.tmp`;
  writeFileSync(tmpPath, content.endsWith("\n") ? content : `${content}\n`, "utf-8");
  renameSync(tmpPath, outPath);
  return outPath;
}

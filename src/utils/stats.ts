// Offline workspace stats and summary aggregator across local MOLTUI_HOME stores.
// Aggregates task throughput, session error rates, guardrail blocks, and RL arm performance
// with zero network calls.

import { existsSync, readFileSync, readdirSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import {
  isValidSessionId,
  parseSessionJsonl,
  type SessionEvent,
} from "../agents/session-recorder.ts";
import { evaluateTaskReadiness } from "../tasks/scheduler.ts";
import type { Priority, Task, TaskStatus } from "../tasks/store.ts";

export interface StatsOptions {
  homeDir?: string;
  agent?: string;
  now?: Date | string;
}

export interface TaskThroughputStats {
  total: number;
  todo: number;
  inProgress: number;
  done: number;
  ready: number;
  blocked: number;
  overdue: number;
  completedLast7d: number;
  completionRate: number;
  byPriority: Record<Priority, number>;
  corruptFiles: number;
}

export interface ActorSessionStats {
  events: number;
  errors: number;
  errorRate: number;
}

export interface SessionErrorStats {
  totalSessions: number;
  sessionsWithErrors: number;
  corruptSessions: number;
  totalEvents: number;
  errorEvents: number;
  skippedLines: number;
  sessionErrorRate: number;
  eventErrorRate: number;
  byActor: Record<string, ActorSessionStats>;
}

export interface GuardrailBlockStats {
  evaluatedActions: number;
  allowedActions: number;
  blockedActions: number;
  blockRate: number;
  byReason: Record<string, number>;
  recordedHistoryCount: number;
}

export interface RlArmPerformance {
  pattern: string;
  pulls: number;
  measured: number;
  meanScore: number;
  bestScore: number;
  totalLikes: number;
  totalRetweets: number;
  totalReplies: number;
  playbookWeight: number | null;
}

export interface RlPerformanceStats {
  totalTracked: number;
  measured: number;
  pending: number;
  meanScore: number;
  maxScore: number;
  arms: RlArmPerformance[];
}

export interface WorkspaceStatsSummary {
  homeDir: string;
  generatedAt: string;
  agentFilter: string | null;
  tasks: TaskThroughputStats;
  sessions: SessionErrorStats;
  guardrails: GuardrailBlockStats;
  rl: RlPerformanceStats;
}

const VALID_PRIORITIES = new Set<Priority>(["low", "med", "high"]);
const VALID_STATUSES = new Set<TaskStatus>(["todo", "in-progress", "done"]);
const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function safeRate(numerator: number, denominator: number): number {
  if (denominator <= 0) return 0;
  return round4(numerator / denominator);
}

function safeNonNegNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

export function resolveStatsHomeDir(homeDir?: string): string {
  if (homeDir?.trim()) return homeDir.trim();
  const envHome = process.env.MOLTUI_HOME?.trim();
  return envHome || join(homedir(), ".moltui");
}

function resolveNow(now?: Date | string): Date {
  if (now instanceof Date) {
    if (!Number.isFinite(now.getTime())) {
      throw new Error("Invalid Date passed to stats options.now");
    }
    return now;
  }
  if (typeof now === "string") {
    const parsed = new Date(now);
    if (!Number.isFinite(parsed.getTime())) {
      throw new Error(`Invalid ISO timestamp for --now: ${now}`);
    }
    return parsed;
  }
  return new Date();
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

function collectTaskStats(homeDir: string, now: Date): TaskThroughputStats {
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
  let completedLast7d = 0;
  const byPriority: Record<Priority, number> = { high: 0, med: 0, low: 0 };

  const todayIso = now.toISOString().slice(0, 10);
  const nowMs = now.getTime();
  const weekCutoffMs = nowMs - SEVEN_DAYS_MS;

  for (const task of tasks) {
    byPriority[task.priority] += 1;
    if (task.status === "todo") todo += 1;
    else if (task.status === "in-progress") inProgress += 1;
    else done += 1;

    if (task.status !== "done" && ISO_DATE_RE.test(task.dueDate) && task.dueDate < todayIso) {
      overdue += 1;
    }

    if (task.status === "done") {
      const updatedMs = Date.parse(task.updatedAt);
      if (Number.isFinite(updatedMs) && updatedMs >= weekCutoffMs && updatedMs <= nowMs) {
        completedLast7d += 1;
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

  return {
    total: tasks.length,
    todo,
    inProgress,
    done,
    ready,
    blocked,
    overdue,
    completedLast7d,
    completionRate: safeRate(done, tasks.length),
    byPriority,
    corruptFiles,
  };
}

function extractGuardrailEvaluation(
  event: SessionEvent,
): { evaluated: boolean; blocked: boolean; reasons: string[] } {
  const payload =
    event.payload && typeof event.payload === "object" && !Array.isArray(event.payload)
      ? (event.payload as Record<string, unknown>)
      : null;

  if (!payload) {
    return { evaluated: false, blocked: false, reasons: [] };
  }

  const rawBlockedBy = payload.blockedBy ?? payload.blocked_by;
  const reasonsFromList = Array.isArray(rawBlockedBy)
    ? rawBlockedBy
        .filter((r): r is string => typeof r === "string" && r.trim().length > 0)
        .map((r) => r.trim())
    : [];

  const hasExplicitPolicyFields =
    typeof payload.policyBlocked === "boolean" ||
    typeof payload.allowed === "boolean" ||
    typeof payload.blocked === "boolean" ||
    reasonsFromList.length > 0;

  if (!hasExplicitPolicyFields && event.kind !== "agent_action") {
    return { evaluated: false, blocked: false, reasons: [] };
  }

  const blocked =
    payload.policyBlocked === true ||
    payload.blocked === true ||
    payload.allowed === false ||
    reasonsFromList.length > 0;

  if (!blocked && !hasExplicitPolicyFields && typeof payload.action !== "string") {
    return { evaluated: false, blocked: false, reasons: [] };
  }

  const reasons =
    reasonsFromList.length > 0
      ? reasonsFromList
      : blocked
        ? [
            typeof payload.blockReason === "string" && payload.blockReason.trim()
              ? payload.blockReason.trim()
              : "policy_blocked",
          ]
        : [];

  return { evaluated: true, blocked, reasons };
}

function readPolicyHistoryCount(homeDir: string): number {
  const candidates = ["action-policy.json", "policy-state.json"];
  for (const name of candidates) {
    const filePath = join(homeDir, name);
    if (!existsSync(filePath)) continue;
    try {
      const parsed = JSON.parse(readFileSync(filePath, "utf-8"));
      if (parsed && typeof parsed === "object" && Array.isArray(parsed.records)) {
        return parsed.records.length;
      }
    } catch {
      // Ignore corrupt policy file
    }
  }
  return 0;
}

function collectSessionAndGuardrailStats(
  homeDir: string,
  agentFilter: string | null,
): { sessions: SessionErrorStats; guardrails: GuardrailBlockStats } {
  const sessionsDir = join(homeDir, "sessions");
  const normalizedAgent = agentFilter ? agentFilter.toLowerCase() : null;

  let totalSessions = 0;
  let sessionsWithErrors = 0;
  let corruptSessions = 0;
  let totalEvents = 0;
  let errorEvents = 0;
  let skippedLines = 0;
  const actorCounters = new Map<string, { events: number; errors: number }>();

  let evaluatedActions = 0;
  let blockedActions = 0;
  const blockReasons = new Map<string, number>();

  if (existsSync(sessionsDir)) {
    const files = readdirSync(sessionsDir)
      .filter((f) => f.endsWith(".jsonl"))
      .sort();

    for (const file of files) {
      const sid = file.slice(0, -".jsonl".length);
      if (!isValidSessionId(sid)) continue;

      let text = "";
      try {
        text = readFileSync(join(sessionsDir, file), "utf-8");
      } catch {
        corruptSessions += 1;
        continue;
      }

      const parsed = parseSessionJsonl(text);
      const events = normalizedAgent
        ? parsed.events.filter((ev) => ev.actor.toLowerCase() === normalizedAgent)
        : parsed.events;

      if (normalizedAgent && events.length === 0) {
        continue;
      }

      totalSessions += 1;
      skippedLines += parsed.skippedLines;
      if (parsed.skippedLines > 0) corruptSessions += 1;

      let sessionHasError = false;
      for (const ev of events) {
        totalEvents += 1;
        const isErr = ev.kind === "error";
        if (isErr) {
          errorEvents += 1;
          sessionHasError = true;
        }

        const actorKey = ev.actor || "unknown";
        const current = actorCounters.get(actorKey) ?? { events: 0, errors: 0 };
        current.events += 1;
        if (isErr) current.errors += 1;
        actorCounters.set(actorKey, current);

        const guardEval = extractGuardrailEvaluation(ev);
        if (guardEval.evaluated) {
          evaluatedActions += 1;
          if (guardEval.blocked) {
            blockedActions += 1;
            for (const reason of guardEval.reasons) {
              blockReasons.set(reason, (blockReasons.get(reason) ?? 0) + 1);
            }
          }
        }
      }

      if (sessionHasError) sessionsWithErrors += 1;
    }
  }

  const byActor: Record<string, ActorSessionStats> = {};
  for (const actor of [...actorCounters.keys()].sort()) {
    const counts = actorCounters.get(actor)!;
    byActor[actor] = {
      events: counts.events,
      errors: counts.errors,
      errorRate: safeRate(counts.errors, counts.events),
    };
  }

  const byReason: Record<string, number> = {};
  for (const reason of [...blockReasons.keys()].sort()) {
    byReason[reason] = blockReasons.get(reason)!;
  }

  return {
    sessions: {
      totalSessions,
      sessionsWithErrors,
      corruptSessions,
      totalEvents,
      errorEvents,
      skippedLines,
      sessionErrorRate: safeRate(sessionsWithErrors, totalSessions),
      eventErrorRate: safeRate(errorEvents, totalEvents),
      byActor,
    },
    guardrails: {
      evaluatedActions,
      allowedActions: evaluatedActions - blockedActions,
      blockedActions,
      blockRate: safeRate(blockedActions, evaluatedActions),
      byReason,
      recordedHistoryCount: readPolicyHistoryCount(homeDir),
    },
  };
}

function collectRlStats(homeDir: string): RlPerformanceStats {
  const playbookWeights = new Map<string, number>();
  const playbookPath = join(homeDir, "twitter-playbook.json");
  if (existsSync(playbookPath)) {
    try {
      const parsed = JSON.parse(readFileSync(playbookPath, "utf-8"));
      if (parsed && typeof parsed === "object" && Array.isArray(parsed.patterns)) {
        for (const pat of parsed.patterns) {
          if (
            pat &&
            typeof pat === "object" &&
            typeof pat.name === "string" &&
            pat.name.trim() &&
            typeof pat.avgEngagement === "number" &&
            Number.isFinite(pat.avgEngagement)
          ) {
            playbookWeights.set(pat.name.trim(), round4(pat.avgEngagement));
          }
        }
      }
    } catch {
      // Ignore corrupt playbook file
    }
  }

  interface ArmAccum {
    pulls: number;
    measured: number;
    scoreSum: number;
    bestScore: number;
    totalLikes: number;
    totalRetweets: number;
    totalReplies: number;
  }

  const armMap = new Map<string, ArmAccum>();
  const ensureArm = (pattern: string): ArmAccum => {
    let acc = armMap.get(pattern);
    if (!acc) {
      acc = {
        pulls: 0,
        measured: 0,
        scoreSum: 0,
        bestScore: 0,
        totalLikes: 0,
        totalRetweets: 0,
        totalReplies: 0,
      };
      armMap.set(pattern, acc);
    }
    return acc;
  };

  for (const name of playbookWeights.keys()) {
    ensureArm(name);
  }

  let totalTracked = 0;
  let measured = 0;
  let scoreSum = 0;
  let maxScore = 0;

  const rlPath = join(homeDir, "twitter-rl.json");
  if (existsSync(rlPath)) {
    try {
      const parsed = JSON.parse(readFileSync(rlPath, "utf-8"));
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (!item || typeof item !== "object" || Array.isArray(item)) continue;
          const rec = item as Record<string, unknown>;
          const pattern =
            typeof rec.pattern === "string" && rec.pattern.trim() ? rec.pattern.trim() : "unknown";
          const acc = ensureArm(pattern);
          acc.pulls += 1;
          totalTracked += 1;

          if (rec.measured === true) {
            const score = safeNonNegNumber(rec.score);
            const likes = safeNonNegNumber(rec.likes);
            const retweets = safeNonNegNumber(rec.retweets);
            const replies = safeNonNegNumber(rec.replies);
            acc.measured += 1;
            acc.scoreSum += score;
            acc.bestScore = Math.max(acc.bestScore, score);
            acc.totalLikes += likes;
            acc.totalRetweets += retweets;
            acc.totalReplies += replies;

            measured += 1;
            scoreSum += score;
            maxScore = Math.max(maxScore, score);
          }
        }
      }
    } catch {
      // Ignore corrupt RL history file
    }
  }

  const arms: RlArmPerformance[] = [...armMap.entries()].map(([pattern, acc]) => ({
    pattern,
    pulls: acc.pulls,
    measured: acc.measured,
    meanScore: acc.measured > 0 ? round4(acc.scoreSum / acc.measured) : 0,
    bestScore: round4(acc.bestScore),
    totalLikes: acc.totalLikes,
    totalRetweets: acc.totalRetweets,
    totalReplies: acc.totalReplies,
    playbookWeight: playbookWeights.has(pattern) ? playbookWeights.get(pattern)! : null,
  }));

  arms.sort(
    (a, b) =>
      b.meanScore - a.meanScore ||
      b.measured - a.measured ||
      (b.playbookWeight ?? -1) - (a.playbookWeight ?? -1) ||
      a.pattern.localeCompare(b.pattern),
  );

  return {
    totalTracked,
    measured,
    pending: totalTracked - measured,
    meanScore: measured > 0 ? round4(scoreSum / measured) : 0,
    maxScore: round4(maxScore),
    arms,
  };
}

export function collectWorkspaceStats(options: StatsOptions = {}): WorkspaceStatsSummary {
  const homeDir = resolveStatsHomeDir(options.homeDir);
  const now = resolveNow(options.now);
  const agentFilter = options.agent?.trim() ? options.agent.trim() : null;

  const tasks = collectTaskStats(homeDir, now);
  const { sessions, guardrails } = collectSessionAndGuardrailStats(homeDir, agentFilter);
  const rl = collectRlStats(homeDir);

  return {
    homeDir,
    generatedAt: now.toISOString(),
    agentFilter,
    tasks,
    sessions,
    guardrails,
    rl,
  };
}

function pct(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`;
}

export function formatWorkspaceStatsText(stats: WorkspaceStatsSummary): string {
  const lines: string[] = [
    `Molt.tui Workspace Stats (${stats.homeDir})`,
    `Generated: ${stats.generatedAt}${stats.agentFilter ? ` | Agent filter: ${stats.agentFilter}` : ""}`,
    "",
    "Tasks:",
    `  Total: ${stats.tasks.total} (todo: ${stats.tasks.todo}, in-progress: ${stats.tasks.inProgress}, done: ${stats.tasks.done}, completion: ${pct(stats.tasks.completionRate)})`,
    `  Queue: ready=${stats.tasks.ready}, blocked=${stats.tasks.blocked}, overdue=${stats.tasks.overdue}, completed_7d=${stats.tasks.completedLast7d}`,
    `  Priority: high=${stats.tasks.byPriority.high}, med=${stats.tasks.byPriority.med}, low=${stats.tasks.byPriority.low}${stats.tasks.corruptFiles > 0 ? `, corrupt=${stats.tasks.corruptFiles}` : ""}`,
    "",
    "Sessions:",
    `  Total: ${stats.sessions.totalSessions} (with_errors: ${stats.sessions.sessionsWithErrors}, error_rate: ${pct(stats.sessions.sessionErrorRate)}, corrupt: ${stats.sessions.corruptSessions})`,
    `  Events: ${stats.sessions.totalEvents} (errors: ${stats.sessions.errorEvents}, event_error_rate: ${pct(stats.sessions.eventErrorRate)}, skipped_lines: ${stats.sessions.skippedLines})`,
    "",
    "Guardrails:",
    `  Evaluated actions: ${stats.guardrails.evaluatedActions} (allowed: ${stats.guardrails.allowedActions}, blocked: ${stats.guardrails.blockedActions}, block_rate: ${pct(stats.guardrails.blockRate)})`,
  ];

  const reasonEntries = Object.entries(stats.guardrails.byReason);
  if (reasonEntries.length > 0) {
    lines.push(
      `  Block reasons: ${reasonEntries.map(([k, v]) => `${k}=${v}`).join(", ")}`,
    );
  }
  if (stats.guardrails.recordedHistoryCount > 0) {
    lines.push(`  Persisted policy history records: ${stats.guardrails.recordedHistoryCount}`);
  }

  lines.push("");
  lines.push("RL Arm Performance:");
  lines.push(
    `  Tracked tweets: ${stats.rl.totalTracked} (measured: ${stats.rl.measured}, pending: ${stats.rl.pending}, mean_score: ${stats.rl.meanScore}, max_score: ${stats.rl.maxScore})`,
  );

  if (stats.rl.arms.length === 0) {
    lines.push("  Arms: none");
  } else {
    for (const arm of stats.rl.arms) {
      const weightLabel = arm.playbookWeight === null ? "n/a" : String(arm.playbookWeight);
      lines.push(
        `  - ${arm.pattern}: pulls=${arm.pulls}, measured=${arm.measured}, mean=${arm.meanScore}, best=${arm.bestScore}, weight=${weightLabel}`,
      );
    }
  }

  return lines.join("\n");
}

export function formatWorkspaceStatsMarkdown(stats: WorkspaceStatsSummary): string {
  const lines: string[] = [
    "# Molt.tui Workspace Stats",
    "",
    `- Home: \`${stats.homeDir}\``,
    `- Generated: \`${stats.generatedAt}\``,
  ];
  if (stats.agentFilter) {
    lines.push(`- Agent filter: \`${stats.agentFilter}\``);
  }

  lines.push(
    "",
    "## Task Throughput",
    "",
    `- Total: **${stats.tasks.total}** (done: ${stats.tasks.done}, in-progress: ${stats.tasks.inProgress}, todo: ${stats.tasks.todo})`,
    `- Completion rate: **${pct(stats.tasks.completionRate)}** (completed last 7d: ${stats.tasks.completedLast7d})`,
    `- Queue readiness: ready=${stats.tasks.ready}, blocked=${stats.tasks.blocked}, overdue=${stats.tasks.overdue}`,
    "",
    "## Sessions and Guardrails",
    "",
    `- Sessions: **${stats.sessions.totalSessions}** (error rate: ${pct(stats.sessions.sessionErrorRate)}, corrupt: ${stats.sessions.corruptSessions})`,
    `- Events: **${stats.sessions.totalEvents}** (error rate: ${pct(stats.sessions.eventErrorRate)}, skipped lines: ${stats.sessions.skippedLines})`,
    `- Guardrail blocks: **${stats.guardrails.blockedActions}/${stats.guardrails.evaluatedActions}** (${pct(stats.guardrails.blockRate)})`,
  );

  const reasonEntries = Object.entries(stats.guardrails.byReason);
  if (reasonEntries.length > 0) {
    lines.push(
      `- Block breakdown: ${reasonEntries.map(([k, v]) => `\`${k}\`: ${v}`).join(", ")}`,
    );
  }

  lines.push(
    "",
    "## RL Arm Performance",
    "",
    `- Tracked: **${stats.rl.totalTracked}** (measured: ${stats.rl.measured}, pending: ${stats.rl.pending}, mean score: ${stats.rl.meanScore})`,
  );

  if (stats.rl.arms.length > 0) {
    lines.push(
      "",
      "| Pattern | Pulls | Measured | Mean Score | Best Score | Weight |",
      "| --- | ---: | ---: | ---: | ---: | ---: |",
    );
    for (const arm of stats.rl.arms) {
      const weight = arm.playbookWeight === null ? "n/a" : arm.playbookWeight.toFixed(2);
      lines.push(
        `| ${arm.pattern} | ${arm.pulls} | ${arm.measured} | ${arm.meanScore.toFixed(2)} | ${arm.bestScore.toFixed(2)} | ${weight} |`,
      );
    }
  }

  return lines.join("\n");
}

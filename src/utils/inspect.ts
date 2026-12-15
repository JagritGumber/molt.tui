// Offline inspection and export helpers for session transcripts and playbook snapshots.
// Zero network calls; redacts secrets by default on all transcript views and exports.

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "fs";
import { homedir } from "os";
import { dirname, join } from "path";
import {
  verifyPlaybookSnapshot,
  type PlaybookSnapshot,
} from "../agents/playbook-versioning.ts";
import {
  exportSessionToJsonl,
  exportSessionToMarkdown,
  isValidSessionId,
  parseSessionJsonl,
  redactSessionEvent,
  type SessionEvent,
  type SessionEventKind,
} from "../agents/session-recorder.ts";

export type SessionStatusFilter =
  | "all"
  | "ok"
  | "success"
  | "error"
  | "failed"
  | "corrupt"
  | SessionEventKind;

export type SnapshotStatusFilter = "all" | "valid" | "invalid" | "corrupt";

export interface SessionInspectOptions {
  homeDir?: string;
  sessionId?: string;
  agent?: string;
  status?: string;
  limit?: number;
  redact?: boolean;
}

export interface InspectedSession {
  sessionId: string;
  filePath: string;
  totalEvents: number;
  matchedEvents: number;
  skippedLines: number;
  errorCount: number;
  status: "ok" | "error" | "corrupt" | "empty";
  actors: string[];
  events: SessionEvent[];
}

export interface SessionInspectResult {
  homeDir: string;
  totalSessions: number;
  matchedSessions: number;
  returnedSessions: number;
  sessions: InspectedSession[];
}

export interface SnapshotInspectOptions {
  homeDir?: string;
  agent?: string;
  status?: string;
  limit?: number;
}

export interface InspectedSnapshot {
  fileName: string;
  filePath: string;
  status: "valid" | "invalid";
  error?: string;
  version?: number;
  id?: string;
  createdAt?: string;
  reason?: string;
  checksum?: string;
  patternCount?: number;
  agents: string[];
  snapshot?: PlaybookSnapshot;
}

export interface SnapshotInspectResult {
  homeDir: string;
  totalSnapshots: number;
  matchedSnapshots: number;
  returnedSnapshots: number;
  snapshots: InspectedSnapshot[];
}

const VALID_EVENT_KINDS = new Set<string>([
  "session_start",
  "session_end",
  "agent_action",
  "llm_call",
  "rl_track",
  "rl_measure",
  "rl_weight_update",
  "playbook_snapshot",
  "playbook_rollback",
  "error",
  "note",
]);

const VALID_SESSION_STATUS_FILTERS = new Set<string>([
  "all",
  "ok",
  "success",
  "error",
  "failed",
  "corrupt",
  ...VALID_EVENT_KINDS,
]);

const VALID_SNAPSHOT_STATUS_FILTERS = new Set<string>(["all", "valid", "invalid", "corrupt"]);

export function isValidSessionStatusFilter(value: string): boolean {
  return VALID_SESSION_STATUS_FILTERS.has(value.trim().toLowerCase());
}

export function isValidSnapshotStatusFilter(value: string): boolean {
  return VALID_SNAPSHOT_STATUS_FILTERS.has(value.trim().toLowerCase());
}

export function resolveInspectHomeDir(homeDir?: string): string {
  if (homeDir?.trim()) return homeDir.trim();
  const envHome = process.env.MOLTUI_HOME?.trim();
  return envHome || join(homedir(), ".moltui");
}

function normalizeLimit(limit?: number): number | undefined {
  if (limit === undefined) return undefined;
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error(`Invalid limit: ${String(limit)}. Must be a positive integer.`);
  }
  return limit;
}

function eventMatchesStatus(event: SessionEvent, normalizedStatus: string): boolean {
  if (normalizedStatus === "all" || normalizedStatus === "corrupt") return true;
  if (normalizedStatus === "ok" || normalizedStatus === "success") {
    return event.kind !== "error";
  }
  if (normalizedStatus === "error" || normalizedStatus === "failed") {
    return event.kind === "error";
  }
  return event.kind === normalizedStatus;
}

function computeSessionStatus(
  events: readonly SessionEvent[],
  skippedLines: number,
): "ok" | "error" | "corrupt" | "empty" {
  if (skippedLines > 0) return "corrupt";
  if (events.length === 0) return "empty";
  if (events.some((ev) => ev.kind === "error")) return "error";
  return "ok";
}

export function inspectSessions(options: SessionInspectOptions = {}): SessionInspectResult {
  const homeDir = resolveInspectHomeDir(options.homeDir);
  const sessionsDir = join(homeDir, "sessions");
  const limit = normalizeLimit(options.limit);
  const agentFilter = options.agent?.trim().toLowerCase() || "";
  const statusFilter = (options.status?.trim().toLowerCase() || "all");
  const shouldRedact = options.redact ?? true;

  if (!isValidSessionStatusFilter(statusFilter)) {
    throw new Error(`Invalid session status filter: ${options.status}`);
  }

  if (options.sessionId && !isValidSessionId(options.sessionId.trim())) {
    throw new Error(`Invalid session ID: ${options.sessionId}`);
  }

  if (!existsSync(sessionsDir)) {
    return {
      homeDir,
      totalSessions: 0,
      matchedSessions: 0,
      returnedSessions: 0,
      sessions: [],
    };
  }

  const allFiles = readdirSync(sessionsDir)
    .filter((f) => f.endsWith(".jsonl"))
    .sort();
  const requestedId = options.sessionId?.trim();
  const targetFiles = requestedId
    ? allFiles.filter((f) => f.slice(0, -".jsonl".length) === requestedId)
    : allFiles;

  const matched: InspectedSession[] = [];
  for (const file of targetFiles) {
    const sessionId = file.slice(0, -".jsonl".length);
    if (!isValidSessionId(sessionId)) continue;
    const filePath = join(sessionsDir, file);
    const parsed = parseSessionJsonl(readFileSync(filePath, "utf-8"));
    const safeEvents = shouldRedact
      ? parsed.events.map((ev) => redactSessionEvent(ev))
      : parsed.events;

    const sessionStatus = computeSessionStatus(safeEvents, parsed.skippedLines);
    const errorCount = safeEvents.filter((ev) => ev.kind === "error").length;

    if (statusFilter === "corrupt" && parsed.skippedLines === 0) {
      continue;
    }

    const filteredEvents = safeEvents.filter((ev) => {
      if (agentFilter && ev.actor.toLowerCase() !== agentFilter) return false;
      if (!eventMatchesStatus(ev, statusFilter)) return false;
      return true;
    });

    if (agentFilter && filteredEvents.length === 0) continue;
    if (
      statusFilter !== "all" &&
      statusFilter !== "corrupt" &&
      filteredEvents.length === 0
    ) {
      continue;
    }

    const limitedEvents =
      limit !== undefined && requestedId
        ? filteredEvents.slice(0, limit)
        : filteredEvents;

    const actors = [...new Set(filteredEvents.map((ev) => ev.actor))].sort();
    matched.push({
      sessionId,
      filePath,
      totalEvents: safeEvents.length,
      matchedEvents: filteredEvents.length,
      skippedLines: parsed.skippedLines,
      errorCount,
      status: sessionStatus,
      actors,
      events: limitedEvents,
    });
  }

  const returned =
    limit !== undefined && !requestedId ? matched.slice(0, limit) : matched;

  return {
    homeDir,
    totalSessions: allFiles.length,
    matchedSessions: matched.length,
    returnedSessions: returned.length,
    sessions: returned,
  };
}

export function inspectSnapshots(options: SnapshotInspectOptions = {}): SnapshotInspectResult {
  const homeDir = resolveInspectHomeDir(options.homeDir);
  const snapshotsDir = join(homeDir, "playbook-snapshots");
  const limit = normalizeLimit(options.limit);
  const agentFilter = options.agent?.trim().toLowerCase() || "";
  const rawStatus = options.status?.trim().toLowerCase() || "all";

  if (!isValidSnapshotStatusFilter(rawStatus)) {
    throw new Error(`Invalid snapshot status filter: ${options.status}`);
  }
  const normalizedStatus = rawStatus === "corrupt" ? "invalid" : rawStatus;

  if (!existsSync(snapshotsDir)) {
    return {
      homeDir,
      totalSnapshots: 0,
      matchedSnapshots: 0,
      returnedSnapshots: 0,
      snapshots: [],
    };
  }

  const files = readdirSync(snapshotsDir)
    .filter((f) => f.endsWith(".json"))
    .sort();

  const inspected: InspectedSnapshot[] = [];
  for (const fileName of files) {
    const filePath = join(snapshotsDir, fileName);
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(filePath, "utf-8"));
    } catch (err) {
      inspected.push({
        fileName,
        filePath,
        status: "invalid",
        error: `Invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
        agents: [],
      });
      continue;
    }

    const verified = verifyPlaybookSnapshot(parsed);
    if (!verified.ok || !verified.snapshot) {
      const rawObj =
        parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : {};
      const agents =
        rawObj.learnings &&
        typeof rawObj.learnings === "object" &&
        !Array.isArray(rawObj.learnings)
          ? Object.keys(rawObj.learnings as Record<string, unknown>).sort()
          : [];
      inspected.push({
        fileName,
        filePath,
        status: "invalid",
        error: verified.error ?? "Snapshot integrity check failed",
        ...(typeof rawObj.version === "number" ? { version: rawObj.version } : {}),
        ...(typeof rawObj.id === "string" ? { id: rawObj.id } : {}),
        ...(typeof rawObj.reason === "string" ? { reason: rawObj.reason } : {}),
        agents,
      });
      continue;
    }

    const snap = verified.snapshot;
    const agents = snap.learnings ? Object.keys(snap.learnings).sort() : [];
    inspected.push({
      fileName,
      filePath,
      status: "valid",
      version: snap.version,
      id: snap.id,
      createdAt: snap.createdAt,
      reason: snap.reason,
      checksum: snap.checksum,
      patternCount: snap.playbook.patterns.length,
      agents,
      snapshot: snap,
    });
  }

  inspected.sort((a, b) => {
    const av = a.version ?? Number.MAX_SAFE_INTEGER;
    const bv = b.version ?? Number.MAX_SAFE_INTEGER;
    if (av !== bv) return av - bv;
    return a.fileName.localeCompare(b.fileName);
  });

  const filtered = inspected.filter((entry) => {
    if (normalizedStatus !== "all" && entry.status !== normalizedStatus) {
      return false;
    }
    if (agentFilter) {
      const hasAgent = entry.agents.some((a) => a.toLowerCase() === agentFilter);
      if (!hasAgent) return false;
    }
    return true;
  });

  const returned = limit !== undefined ? filtered.slice(0, limit) : filtered;
  return {
    homeDir,
    totalSnapshots: files.length,
    matchedSnapshots: filtered.length,
    returnedSnapshots: returned.length,
    snapshots: returned,
  };
}

export function formatSessionsInspectText(result: SessionInspectResult): string {
  if (result.sessions.length === 0) {
    return `No matching sessions found under ${result.homeDir}.`;
  }
  const lines = [
    `Sessions (${result.returnedSessions}/${result.matchedSessions} matched, ${result.totalSessions} total):`,
  ];
  for (const session of result.sessions) {
    const actors = session.actors.length > 0 ? session.actors.join(",") : "none";
    const corruptNote = session.skippedLines > 0 ? ` skipped:${session.skippedLines}` : "";
    lines.push(
      `  [${session.status.toUpperCase()}] ${session.sessionId} events=${session.events.length}/${session.totalEvents} errors=${session.errorCount} actors=[${actors}]${corruptNote}`,
    );
  }
  return lines.join("\n");
}

export function formatSnapshotsInspectText(result: SnapshotInspectResult): string {
  if (result.snapshots.length === 0) {
    return `No matching playbook snapshots found under ${result.homeDir}.`;
  }
  const lines = [
    `Playbook Snapshots (${result.returnedSnapshots}/${result.matchedSnapshots} matched, ${result.totalSnapshots} total):`,
  ];
  for (const entry of result.snapshots) {
    const label = entry.id ?? entry.fileName;
    const agents = entry.agents.length > 0 ? ` agents=[${entry.agents.join(",")}]` : "";
    if (entry.status === "valid") {
      lines.push(
        `  [VALID] v${entry.version} ${label} reason=${entry.reason ?? "manual"} patterns=${entry.patternCount ?? 0}${agents}`,
      );
    } else {
      lines.push(`  [INVALID] ${entry.fileName} error=${entry.error ?? "corrupt"}${agents}`);
    }
  }
  return lines.join("\n");
}

export function exportInspectedSessions(
  result: SessionInspectResult,
  format: "jsonl" | "markdown" | "json",
  options: { redact?: boolean; title?: string } = {},
): string {
  const redact = options.redact ?? true;
  const allEvents = result.sessions.flatMap((s) => s.events);

  if (format === "jsonl") {
    return exportSessionToJsonl(allEvents, { redact });
  }
  if (format === "markdown") {
    if (result.sessions.length <= 1) {
      return exportSessionToMarkdown(allEvents, {
        title: options.title,
        redact,
      });
    }
    const sections = result.sessions.map((s) =>
      exportSessionToMarkdown(s.events, {
        title: `Session Transcript: ${s.sessionId}`,
        redact,
      }),
    );
    return sections.join("\n---\n\n");
  }
  return JSON.stringify(result, null, 2) + "\n";
}

export function exportInspectedSnapshots(
  result: SnapshotInspectResult,
  format: "json" | "markdown",
): string {
  if (format === "json") {
    return JSON.stringify(result, null, 2) + "\n";
  }
  const lines: string[] = [
    "# Playbook Snapshots Export",
    "",
    `- Home: \`${result.homeDir}\``,
    `- Snapshots: ${result.returnedSnapshots} returned (${result.matchedSnapshots} matched, ${result.totalSnapshots} total)`,
    "",
  ];
  if (result.snapshots.length === 0) {
    lines.push("No matching snapshots.");
    lines.push("");
    return lines.join("\n");
  }
  lines.push("| Version | ID | Status | Reason | Patterns | Agents |");
  lines.push("| --- | --- | --- | --- | --- | --- |");
  for (const snap of result.snapshots) {
    const version = snap.version !== undefined ? `v${snap.version}` : "-";
    const id = snap.id ?? snap.fileName;
    const reason = (snap.reason ?? snap.error ?? "-").replace(/\|/g, "\\|");
    const patterns = snap.patternCount !== undefined ? String(snap.patternCount) : "-";
    const agents = snap.agents.length > 0 ? snap.agents.join(", ") : "-";
    lines.push(`| ${version} | \`${id}\` | \`${snap.status}\` | ${reason} | ${patterns} | ${agents} |`);
  }
  lines.push("");
  return lines.join("\n");
}

export function atomicWriteExport(filePath: string, content: string): void {
  const parent = dirname(filePath);
  if (!existsSync(parent)) {
    mkdirSync(parent, { recursive: true });
  }
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
  try {
    writeFileSync(tmp, content, "utf-8");
    renameSync(tmp, filePath);
  } catch (err) {
    try {
      if (existsSync(tmp)) unlinkSync(tmp);
    } catch {
      // Ignore cleanup failure
    }
    throw err;
  }
}

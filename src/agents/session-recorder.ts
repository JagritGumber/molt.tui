// Deterministic session transcript/event recorder and JSONL/Markdown exporter.
// Designed for offline agent, social loop, and RL pipeline debugging.

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { getConfigDir } from "../utils/config.ts";
import {
  applySessionMiddleware,
  createRedactionMiddleware,
  isSensitiveKey,
  redactSessionEvent,
  redactString,
  redactValue,
  type RedactionOptions,
  type SessionEventMiddleware,
} from "./redaction.ts";

export {
  applySessionMiddleware,
  createRedactionMiddleware,
  isSensitiveKey,
  redactSessionEvent,
  redactString,
  redactValue,
  type RedactionOptions,
  type SessionEventMiddleware,
};

export type SessionEventKind =
  | "session_start"
  | "session_end"
  | "agent_action"
  | "llm_call"
  | "rl_track"
  | "rl_measure"
  | "rl_weight_update"
  | "playbook_snapshot"
  | "playbook_rollback"
  | "error"
  | "note";

export interface SessionEvent {
  seq: number;
  ts: string;
  sessionId: string;
  kind: SessionEventKind;
  actor: string;
  summary: string;
  payload: Record<string, unknown>;
}

export interface SessionRecorderOptions {
  sessionId?: string;
  clock?: () => number;
  maxEvents?: number;
  metadata?: Record<string, unknown>;
  redact?: boolean | RedactionOptions;
  middleware?: SessionEventMiddleware[];
}

export interface SessionFilter {
  kind?: SessionEventKind;
  actor?: string;
  sinceSeq?: number;
}

export interface JsonlExportOptions {
  redact?: boolean | RedactionOptions;
}

export interface MarkdownExportOptions {
  title?: string;
  includePayload?: boolean;
  redact?: boolean | RedactionOptions;
}

export interface ParsedSessionJsonl {
  events: SessionEvent[];
  skippedLines: number;
}

const VALID_KINDS = new Set<SessionEventKind>([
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

const SAFE_SESSION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

export function isValidSessionId(id: string): boolean {
  return SAFE_SESSION_ID_RE.test(id) && !id.includes("..");
}

export function getSessionsDir(baseDir?: string): string {
  const root = baseDir?.trim() ? baseDir : getConfigDir();
  return join(root, "sessions");
}

function sanitizeJsonValue(value: unknown): unknown {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return value;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeJsonValue(item));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    const keys = Object.keys(value as Record<string, unknown>).sort();
    for (const key of keys) {
      const val = (value as Record<string, unknown>)[key];
      if (val === undefined) continue;
      out[key] = sanitizeJsonValue(val);
    }
    return out;
  }
  return String(value);
}

export function canonicalJsonStringify(value: unknown): string {
  return JSON.stringify(sanitizeJsonValue(value));
}

function sanitizePayload(payload?: Record<string, unknown>): Record<string, unknown> {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return {};
  }
  return sanitizeJsonValue(payload) as Record<string, unknown>;
}

function atomicWriteText(filePath: string, content: string): void {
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

function escapeMarkdownCell(text: string): string {
  return text.replace(/\r?\n/g, " ").replace(/\|/g, "\\|").trim();
}

function resolveRedactionOptions(
  redact?: boolean | RedactionOptions,
): RedactionOptions | null {
  if (redact === false) return null;
  if (redact && typeof redact === "object") return redact;
  return {};
}

export function exportSessionToJsonl(
  events: readonly SessionEvent[],
  options: JsonlExportOptions = {},
): string {
  if (events.length === 0) return "";
  const redaction = resolveRedactionOptions(options.redact);
  const lines = events.map((rawEvent) => {
    const event = redaction ? redactSessionEvent(rawEvent, redaction) : rawEvent;
    return canonicalJsonStringify({
      seq: event.seq,
      ts: event.ts,
      sessionId: event.sessionId,
      kind: event.kind,
      actor: event.actor,
      summary: event.summary,
      payload: sanitizePayload(event.payload),
    });
  });
  return lines.join("\n") + "\n";
}

export function exportSessionToMarkdown(
  events: readonly SessionEvent[],
  options: MarkdownExportOptions = {},
): string {
  const includePayload = options.includePayload ?? true;
  const redaction = resolveRedactionOptions(options.redact);
  const safeEvents = redaction
    ? events.map((ev) => redactSessionEvent(ev, redaction))
    : [...events];
  const sessionId = safeEvents[0]?.sessionId ?? "empty-session";
  const rawTitle = options.title?.trim() || `Session Transcript: ${sessionId}`;
  const title = redaction ? redactString(rawTitle, redaction) : rawTitle;

  const lines: string[] = [];
  lines.push(`# ${title}`);
  lines.push("");

  if (safeEvents.length === 0) {
    lines.push("No events recorded.");
    lines.push("");
    return lines.join("\n");
  }

  const firstTs = safeEvents[0]!.ts;
  const lastTs = safeEvents[safeEvents.length - 1]!.ts;
  const kindCounts = new Map<string, number>();
  const actorCounts = new Map<string, number>();

  for (const ev of safeEvents) {
    kindCounts.set(ev.kind, (kindCounts.get(ev.kind) ?? 0) + 1);
    actorCounts.set(ev.actor, (actorCounts.get(ev.actor) ?? 0) + 1);
  }

  lines.push(`- Session ID: \`${sessionId}\``);
  lines.push(`- Events: ${safeEvents.length}`);
  lines.push(`- Time Range: \`${firstTs}\` to \`${lastTs}\``);

  const sortedKinds = [...kindCounts.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([k, count]) => `${k}: ${count}`)
    .join(", ");
  const sortedActors = [...actorCounts.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([a, count]) => `${a}: ${count}`)
    .join(", ");

  lines.push(`- Kinds: ${sortedKinds}`);
  lines.push(`- Actors: ${sortedActors}`);
  lines.push("");
  lines.push("## Timeline");
  lines.push("");
  lines.push("| Seq | Timestamp | Kind | Actor | Summary |");
  lines.push("| --- | --- | --- | --- | --- |");

  for (const ev of safeEvents) {
    lines.push(
      `| ${ev.seq} | \`${escapeMarkdownCell(ev.ts)}\` | \`${escapeMarkdownCell(ev.kind)}\` | \`${escapeMarkdownCell(ev.actor)}\` | ${escapeMarkdownCell(ev.summary)} |`,
    );
  }

  if (includePayload) {
    const detailed = safeEvents.filter((ev) => Object.keys(ev.payload).length > 0);
    if (detailed.length > 0) {
      lines.push("");
      lines.push("## Event Payloads");
      lines.push("");
      for (const ev of detailed) {
        lines.push(`### #${ev.seq} ${ev.kind} (${ev.actor})`);
        lines.push("");
        lines.push("```json");
        lines.push(JSON.stringify(sanitizePayload(ev.payload), null, 2));
        lines.push("```");
        lines.push("");
      }
    } else {
      lines.push("");
    }
  } else {
    lines.push("");
  }

  return lines.join("\n");
}

function normalizeEvent(raw: unknown): SessionEvent | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.seq !== "number" || !Number.isInteger(obj.seq) || obj.seq < 1) return null;
  if (typeof obj.ts !== "string" || !obj.ts.trim()) return null;
  if (typeof obj.sessionId !== "string" || !isValidSessionId(obj.sessionId)) return null;
  if (typeof obj.kind !== "string" || !VALID_KINDS.has(obj.kind as SessionEventKind)) return null;
  if (typeof obj.actor !== "string" || !obj.actor.trim()) return null;
  if (typeof obj.summary !== "string") return null;
  const payload =
    obj.payload && typeof obj.payload === "object" && !Array.isArray(obj.payload)
      ? sanitizePayload(obj.payload as Record<string, unknown>)
      : {};
  return {
    seq: obj.seq,
    ts: obj.ts,
    sessionId: obj.sessionId,
    kind: obj.kind as SessionEventKind,
    actor: obj.actor.trim(),
    summary: obj.summary,
    payload,
  };
}

export function parseSessionJsonl(content: string): ParsedSessionJsonl {
  const events: SessionEvent[] = [];
  let skippedLines = 0;
  const rawLines = content.split(/\r?\n/);
  for (const rawLine of rawLines) {
    const line = rawLine.trim();
    if (!line) continue;
    try {
      const parsed = JSON.parse(line);
      const normalized = normalizeEvent(parsed);
      if (normalized) {
        events.push(normalized);
      } else {
        skippedLines++;
      }
    } catch {
      skippedLines++;
    }
  }
  return { events, skippedLines };
}

export function loadSessionTranscript(filePath: string): ParsedSessionJsonl {
  if (!existsSync(filePath)) {
    return { events: [], skippedLines: 0 };
  }
  return parseSessionJsonl(readFileSync(filePath, "utf-8"));
}

export function listSessions(baseDir?: string): string[] {
  const dir = getSessionsDir(baseDir);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((file) => file.endsWith(".jsonl"))
    .map((file) => file.slice(0, -".jsonl".length))
    .filter((id) => isValidSessionId(id))
    .sort();
}

export class SessionRecorder {
  readonly sessionId: string;
  private readonly clock: () => number;
  private readonly maxEvents: number;
  private readonly redactionOption: boolean | RedactionOptions;
  private readonly middlewares: SessionEventMiddleware[];
  private seq = 0;
  private events: SessionEvent[] = [];

  constructor(options: SessionRecorderOptions = {}) {
    this.clock = options.clock ?? (() => Date.now());
    const rawId = options.sessionId?.trim();
    if (rawId) {
      if (!isValidSessionId(rawId)) {
        throw new Error(`Invalid session ID: ${rawId}`);
      }
      this.sessionId = rawId;
    } else {
      const ts = Math.max(0, Math.floor(this.clock()));
      this.sessionId = `session-${ts}`;
    }

    const limit = options.maxEvents ?? 5000;
    this.maxEvents = Number.isInteger(limit) && limit > 0 ? limit : 5000;
    this.redactionOption = options.redact ?? true;

    const redaction = resolveRedactionOptions(this.redactionOption);
    this.middlewares = [
      ...(redaction ? [createRedactionMiddleware(redaction)] : []),
      ...(options.middleware ?? []),
    ];

    if (options.metadata && Object.keys(options.metadata).length > 0) {
      this.record("session_start", "system", "Session started", options.metadata);
    }
  }

  record(
    kind: SessionEventKind,
    actor: string,
    summary: string,
    payload: Record<string, unknown> = {},
  ): SessionEvent {
    const cleanActor = actor.trim() || "system";
    const nowMs = this.clock();
    const safeMs = typeof nowMs === "number" && Number.isFinite(nowMs) ? nowMs : 0;
    const rawEvent: SessionEvent = {
      seq: ++this.seq,
      ts: new Date(safeMs).toISOString(),
      sessionId: this.sessionId,
      kind,
      actor: cleanActor,
      summary: summary.trim(),
      payload: sanitizePayload(payload),
    };
    const processed = applySessionMiddleware(rawEvent, this.middlewares);
    const event: SessionEvent = {
      ...processed,
      payload: sanitizePayload(processed.payload),
    };
    this.events.push(event);
    if (this.events.length > this.maxEvents) {
      this.events = this.events.slice(-this.maxEvents);
    }
    return structuredClone(event);
  }

  getEvents(filter: SessionFilter = {}): SessionEvent[] {
    return this.events
      .filter((ev) => {
        if (filter.kind && ev.kind !== filter.kind) return false;
        if (filter.actor && ev.actor !== filter.actor) return false;
        if (filter.sinceSeq !== undefined && ev.seq <= filter.sinceSeq) return false;
        return true;
      })
      .map((ev) => structuredClone(ev));
  }

  count(): number {
    return this.events.length;
  }

  toJsonl(options: JsonlExportOptions = {}): string {
    return exportSessionToJsonl(this.events, {
      redact: options.redact ?? this.redactionOption,
    });
  }

  toMarkdown(options: MarkdownExportOptions = {}): string {
    return exportSessionToMarkdown(this.events, {
      ...options,
      redact: options.redact ?? this.redactionOption,
    });
  }

  saveJsonl(filePath?: string, options: JsonlExportOptions = {}): string {
    const target = filePath ?? join(getSessionsDir(), `${this.sessionId}.jsonl`);
    atomicWriteText(target, this.toJsonl(options));
    return target;
  }

  exportMarkdown(filePath: string, options: MarkdownExportOptions = {}): string {
    atomicWriteText(filePath, this.toMarkdown(options));
    return filePath;
  }
}

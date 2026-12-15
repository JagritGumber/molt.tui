// Deterministic JSONL/store compaction, corrupt-record quarantine/recovery,
// and storage size/integrity inspection for MOLTUI_HOME.

import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "fs";
import { basename, dirname, join } from "path";
import {
  canonicalJsonStringify,
  exportSessionToJsonl,
  isValidSessionId,
  parseSessionJsonl,
  type SessionEvent,
  type SessionEventKind,
} from "../agents/session-recorder.ts";

export type JsonlSchemaMode = "session" | "generic";

export interface CorruptLineDetail {
  lineNumber: number; // 1-based
  reason: string;
  raw: string;
}

export interface QuarantinedRecord {
  sourceFile: string;
  lineNumber: number;
  reason: string;
  raw: string;
  quarantinedAt: string;
}

export interface JsonlInspectionResult {
  filePath: string;
  existed: boolean;
  bytes: number;
  totalLines: number;
  validRecords: number;
  corruptLines: number;
  duplicateRecords: number;
  corruptDetails: CorruptLineDetail[];
}

export interface JsonlCompactionOptions {
  schema?: JsonlSchemaMode;
  maxRecords?: number;
  maxBytes?: number;
  deduplicate?: boolean;
  quarantineDir?: string;
  dryRun?: boolean;
  now?: () => Date;
  redact?: boolean;
}

export interface JsonlCompactionResult {
  filePath: string;
  existed: boolean;
  dryRun: boolean;
  modified: boolean;
  originalBytes: number;
  compactedBytes: number;
  savedBytes: number;
  totalLines: number;
  validRecords: number;
  retainedRecords: number;
  droppedByCompaction: number;
  deduplicatedRecords: number;
  quarantinedRecords: number;
  quarantinePath: string | null;
}

export interface StoreSizeLimits {
  warnFileBytes?: number;
  maxFileBytes?: number;
  warnTotalBytes?: number;
  maxTotalBytes?: number;
}

export interface StoreFileMetric {
  path: string;
  relativePath: string;
  bytes: number;
}

export interface StoreHealthSummary {
  homeDir: string;
  fileCount: number;
  totalBytes: number;
  files: StoreFileMetric[];
  warnFiles: StoreFileMetric[];
  oversizedFiles: StoreFileMetric[];
  totalStatus: "pass" | "warn" | "fail";
  quarantineFileCount: number;
  quarantineRecordCount: number;
}

export interface HomeCompactionOptions {
  maxRecordsPerSession?: number;
  maxBytesPerSession?: number;
  deduplicate?: boolean;
  cleanOrphanTmps?: boolean;
  dryRun?: boolean;
  now?: () => Date;
}

export interface HomeCompactionReport {
  homeDir: string;
  dryRun: boolean;
  filesProcessed: number;
  filesModified: number;
  totalSavedBytes: number;
  totalQuarantinedRecords: number;
  removedOrphanTmps: string[];
  results: JsonlCompactionResult[];
}

export const DEFAULT_STORE_SIZE_LIMITS: Required<StoreSizeLimits> = {
  warnFileBytes: 2 * 1024 * 1024, // 2 MiB
  maxFileBytes: 10 * 1024 * 1024, // 10 MiB
  warnTotalBytes: 25 * 1024 * 1024, // 25 MiB
  maxTotalBytes: 100 * 1024 * 1024, // 100 MiB
};

const VALID_SESSION_KINDS = new Set<SessionEventKind>([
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

function atomicWriteUtf8(filePath: string, content: string): void {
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
      // Ignore cleanup error
    }
    throw err;
  }
}

function validateSessionRecord(raw: unknown): { ok: true; event: SessionEvent } | { ok: false; reason: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: "record must be a JSON object" };
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.seq !== "number" || !Number.isInteger(obj.seq) || obj.seq < 1) {
    return { ok: false, reason: "invalid seq (expected positive integer)" };
  }
  if (typeof obj.ts !== "string" || !obj.ts.trim()) {
    return { ok: false, reason: "missing ts" };
  }
  if (typeof obj.sessionId !== "string" || !isValidSessionId(obj.sessionId)) {
    return { ok: false, reason: "invalid sessionId" };
  }
  if (typeof obj.kind !== "string" || !VALID_SESSION_KINDS.has(obj.kind as SessionEventKind)) {
    return { ok: false, reason: "unknown session event kind" };
  }
  if (typeof obj.actor !== "string" || !obj.actor.trim()) {
    return { ok: false, reason: "missing actor" };
  }
  if (typeof obj.summary !== "string") {
    return { ok: false, reason: "missing summary" };
  }
  const parsed = parseSessionJsonl(JSON.stringify(obj));
  if (parsed.events.length !== 1) {
    return { ok: false, reason: "failed session schema normalization" };
  }
  return { ok: true, event: parsed.events[0]! };
}

export function inspectJsonlFile(
  filePath: string,
  options: { schema?: JsonlSchemaMode } = {},
): JsonlInspectionResult {
  const schema = options.schema ?? "session";
  if (!existsSync(filePath)) {
    return {
      filePath,
      existed: false,
      bytes: 0,
      totalLines: 0,
      validRecords: 0,
      corruptLines: 0,
      duplicateRecords: 0,
      corruptDetails: [],
    };
  }

  const content = readFileSync(filePath, "utf-8");
  const bytes = Buffer.byteLength(content, "utf-8");
  const rawLines = content.split(/\r?\n/);

  let totalLines = 0;
  let validRecords = 0;
  let duplicateRecords = 0;
  const corruptDetails: CorruptLineDetail[] = [];
  const seenKeys = new Set<string>();

  for (let i = 0; i < rawLines.length; i++) {
    const trimmed = rawLines[i]!.trim();
    if (!trimmed) continue;
    totalLines++;

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      corruptDetails.push({
        lineNumber: i + 1,
        reason: `invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
        raw: rawLines[i]!,
      });
      continue;
    }

    if (schema === "session") {
      const checked = validateSessionRecord(parsed);
      if (!checked.ok) {
        corruptDetails.push({
          lineNumber: i + 1,
          reason: checked.reason,
          raw: rawLines[i]!,
        });
        continue;
      }
      validRecords++;
      const dedupeKey = `${checked.event.sessionId}#${checked.event.seq}`;
      if (seenKeys.has(dedupeKey)) {
        duplicateRecords++;
      } else {
        seenKeys.add(dedupeKey);
      }
    } else {
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        corruptDetails.push({
          lineNumber: i + 1,
          reason: "record must be a JSON object",
          raw: rawLines[i]!,
        });
        continue;
      }
      validRecords++;
      const canonical = canonicalJsonStringify(parsed);
      if (seenKeys.has(canonical)) {
        duplicateRecords++;
      } else {
        seenKeys.add(canonical);
      }
    }
  }

  return {
    filePath,
    existed: true,
    bytes,
    totalLines,
    validRecords,
    corruptLines: corruptDetails.length,
    duplicateRecords,
    corruptDetails,
  };
}

function trimLinesToMaxBytes(lines: string[], maxBytes: number): { kept: string[]; dropped: number } {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    return { kept: lines, dropped: 0 };
  }
  const keptReversed: string[] = [];
  let usedBytes = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    const lineBytes = Buffer.byteLength(line, "utf-8") + 1; // +1 for trailing LF
    if (usedBytes + lineBytes > maxBytes) {
      break;
    }
    usedBytes += lineBytes;
    keptReversed.push(line);
  }
  keptReversed.reverse();
  return {
    kept: keptReversed,
    dropped: lines.length - keptReversed.length,
  };
}

export function recoverQuarantinedRecords(quarantinePath: string): {
  records: QuarantinedRecord[];
  unreadableLines: number;
} {
  if (!existsSync(quarantinePath)) {
    return { records: [], unreadableLines: 0 };
  }
  const content = readFileSync(quarantinePath, "utf-8");
  const records: QuarantinedRecord[] = [];
  let unreadableLines = 0;
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as Partial<QuarantinedRecord>;
      if (
        parsed &&
        typeof parsed.sourceFile === "string" &&
        typeof parsed.lineNumber === "number" &&
        typeof parsed.reason === "string" &&
        typeof parsed.raw === "string" &&
        typeof parsed.quarantinedAt === "string"
      ) {
        records.push({
          sourceFile: parsed.sourceFile,
          lineNumber: parsed.lineNumber,
          reason: parsed.reason,
          raw: parsed.raw,
          quarantinedAt: parsed.quarantinedAt,
        });
      } else {
        unreadableLines++;
      }
    } catch {
      unreadableLines++;
    }
  }
  return { records, unreadableLines };
}

export function compactJsonlFile(
  filePath: string,
  options: JsonlCompactionOptions = {},
): JsonlCompactionResult {
  const schema = options.schema ?? "session";
  const deduplicate = options.deduplicate ?? true;
  const dryRun = options.dryRun ?? false;
  const redact = options.redact ?? true;
  const nowDate = options.now ? options.now() : new Date();
  const timestamp = Number.isFinite(nowDate.getTime())
    ? nowDate.toISOString()
    : new Date(0).toISOString();

  if (!existsSync(filePath)) {
    return {
      filePath,
      existed: false,
      dryRun,
      modified: false,
      originalBytes: 0,
      compactedBytes: 0,
      savedBytes: 0,
      totalLines: 0,
      validRecords: 0,
      retainedRecords: 0,
      droppedByCompaction: 0,
      deduplicatedRecords: 0,
      quarantinedRecords: 0,
      quarantinePath: null,
    };
  }

  const originalContent = readFileSync(filePath, "utf-8");
  const originalBytes = Buffer.byteLength(originalContent, "utf-8");
  const rawLines = originalContent.split(/\r?\n/);

  let totalLines = 0;
  const corruptDetails: CorruptLineDetail[] = [];
  const validSessionEvents: SessionEvent[] = [];
  const validGenericObjects: Array<Record<string, unknown>> = [];

  for (let i = 0; i < rawLines.length; i++) {
    const trimmed = rawLines[i]!.trim();
    if (!trimmed) continue;
    totalLines++;

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      corruptDetails.push({
        lineNumber: i + 1,
        reason: `invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
        raw: rawLines[i]!,
      });
      continue;
    }

    if (schema === "session") {
      const checked = validateSessionRecord(parsed);
      if (!checked.ok) {
        corruptDetails.push({
          lineNumber: i + 1,
          reason: checked.reason,
          raw: rawLines[i]!,
        });
        continue;
      }
      validSessionEvents.push(checked.event);
    } else {
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        corruptDetails.push({
          lineNumber: i + 1,
          reason: "record must be a JSON object",
          raw: rawLines[i]!,
        });
        continue;
      }
      validGenericObjects.push(parsed as Record<string, unknown>);
    }
  }

  let canonicalLines: string[] = [];
  let validRecords = 0;
  let deduplicatedRecords = 0;

  if (schema === "session") {
    validRecords = validSessionEvents.length;
    let workingEvents = validSessionEvents;
    if (deduplicate) {
      // Keep the latest occurrence for duplicate (sessionId, seq) keys, then sort by seq ascending
      const byKey = new Map<string, SessionEvent>();
      for (const ev of validSessionEvents) {
        const key = `${ev.sessionId}#${ev.seq}`;
        if (byKey.has(key)) {
          deduplicatedRecords++;
        }
        byKey.set(key, ev);
      }
      workingEvents = [...byKey.values()].sort((a, b) => a.seq - b.seq || a.ts.localeCompare(b.ts));
    }
    const serialized = exportSessionToJsonl(workingEvents, { redact });
    canonicalLines = serialized ? serialized.trimEnd().split("\n") : [];
  } else {
    validRecords = validGenericObjects.length;
    const seen = new Set<string>();
    for (const obj of validGenericObjects) {
      const line = canonicalJsonStringify(obj);
      if (deduplicate) {
        if (seen.has(line)) {
          deduplicatedRecords++;
          continue;
        }
        seen.add(line);
      }
      canonicalLines.push(line);
    }
  }

  let droppedByCompaction = 0;
  if (
    typeof options.maxRecords === "number" &&
    Number.isInteger(options.maxRecords) &&
    options.maxRecords >= 0 &&
    canonicalLines.length > options.maxRecords
  ) {
    droppedByCompaction += canonicalLines.length - options.maxRecords;
    canonicalLines = options.maxRecords === 0 ? [] : canonicalLines.slice(-options.maxRecords);
  }

  if (typeof options.maxBytes === "number" && Number.isFinite(options.maxBytes) && options.maxBytes > 0) {
    const trimmed = trimLinesToMaxBytes(canonicalLines, options.maxBytes);
    droppedByCompaction += trimmed.dropped;
    canonicalLines = trimmed.kept;
  }

  const compactedContent = canonicalLines.length > 0 ? canonicalLines.join("\n") + "\n" : "";
  const compactedBytes = Buffer.byteLength(compactedContent, "utf-8");
  const modified = compactedContent !== originalContent || corruptDetails.length > 0;

  let quarantinePath: string | null = null;
  if (corruptDetails.length > 0) {
    const qDir = options.quarantineDir ?? join(dirname(filePath), "quarantine");
    quarantinePath = join(qDir, `${basename(filePath)}.quarantine.jsonl`);
    if (!dryRun) {
      const existing = recoverQuarantinedRecords(quarantinePath).records;
      const appended: QuarantinedRecord[] = corruptDetails.map((detail) => ({
        sourceFile: basename(filePath),
        lineNumber: detail.lineNumber,
        reason: detail.reason,
        raw: detail.raw,
        quarantinedAt: timestamp,
      }));
      const merged = [...existing, ...appended];
      const qContent = merged.map((rec) => canonicalJsonStringify(rec)).join("\n") + "\n";
      atomicWriteUtf8(quarantinePath, qContent);
    }
  }

  if (modified && !dryRun) {
    atomicWriteUtf8(filePath, compactedContent);
  }

  return {
    filePath,
    existed: true,
    dryRun,
    modified,
    originalBytes,
    compactedBytes,
    savedBytes: originalBytes - compactedBytes,
    totalLines,
    validRecords,
    retainedRecords: canonicalLines.length,
    droppedByCompaction,
    deduplicatedRecords,
    quarantinedRecords: corruptDetails.length,
    quarantinePath,
  };
}

export function inspectStoreSizes(
  homeDir: string,
  limits: StoreSizeLimits = {},
): StoreHealthSummary {
  const warnFileBytes = limits.warnFileBytes ?? DEFAULT_STORE_SIZE_LIMITS.warnFileBytes;
  const maxFileBytes = limits.maxFileBytes ?? DEFAULT_STORE_SIZE_LIMITS.maxFileBytes;
  const warnTotalBytes = limits.warnTotalBytes ?? DEFAULT_STORE_SIZE_LIMITS.warnTotalBytes;
  const maxTotalBytes = limits.maxTotalBytes ?? DEFAULT_STORE_SIZE_LIMITS.maxTotalBytes;

  const files: StoreFileMetric[] = [];
  let quarantineFileCount = 0;
  let quarantineRecordCount = 0;

  const rootFiles = [
    "config.json",
    "twitter-playbook.json",
    "twitter-rl.json",
    "ratelimit.json",
    "x-profile.json",
    "x-account.json",
    "x-signals.json",
    "x-trends.json",
    "tweet-drafts.json",
    "x-post-history.json",
    "x-scheduler-log.json",
  ];

  if (existsSync(homeDir)) {
    for (const name of rootFiles) {
      const fullPath = join(homeDir, name);
      if (!existsSync(fullPath)) continue;
      try {
        const st = statSync(fullPath);
        if (st.isFile()) {
          files.push({ path: fullPath, relativePath: name, bytes: st.size });
        }
      } catch {
        // Ignore unreadable file
      }
    }

    const subdirs = ["agents", "tasks", "learnings", "playbook-snapshots", "sessions"];
    for (const sub of subdirs) {
      const dirPath = join(homeDir, sub);
      if (!existsSync(dirPath)) continue;
      try {
        for (const entry of readdirSync(dirPath).sort()) {
          if (!entry.endsWith(".json") && !entry.endsWith(".jsonl")) continue;
          const fullPath = join(dirPath, entry);
          const st = statSync(fullPath);
          if (st.isFile()) {
            files.push({ path: fullPath, relativePath: `${sub}/${entry}`, bytes: st.size });
          }
        }
      } catch {
        // Ignore unreadable dir
      }
    }

    const qDir = join(homeDir, "quarantine");
    if (existsSync(qDir)) {
      try {
        for (const entry of readdirSync(qDir).sort()) {
          if (!entry.endsWith(".jsonl")) continue;
          const fullPath = join(qDir, entry);
          const st = statSync(fullPath);
          if (!st.isFile()) continue;
          quarantineFileCount++;
          const recovered = recoverQuarantinedRecords(fullPath);
          quarantineRecordCount += recovered.records.length + recovered.unreadableLines;
        }
      } catch {
        // Ignore unreadable quarantine dir
      }
    }
  }

  files.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  const totalBytes = files.reduce((sum, f) => sum + f.bytes, 0);
  const oversizedFiles = files.filter((f) => f.bytes > maxFileBytes);
  const warnFiles = files.filter((f) => f.bytes > warnFileBytes && f.bytes <= maxFileBytes);

  let totalStatus: "pass" | "warn" | "fail" = "pass";
  if (oversizedFiles.length > 0 || totalBytes > maxTotalBytes) {
    totalStatus = "fail";
  } else if (warnFiles.length > 0 || totalBytes > warnTotalBytes) {
    totalStatus = "warn";
  }

  return {
    homeDir,
    fileCount: files.length,
    totalBytes,
    files,
    warnFiles,
    oversizedFiles,
    totalStatus,
    quarantineFileCount,
    quarantineRecordCount,
  };
}

export function compactHomeStores(
  homeDir: string,
  options: HomeCompactionOptions = {},
): HomeCompactionReport {
  const dryRun = options.dryRun ?? false;
  const cleanOrphanTmps = options.cleanOrphanTmps ?? true;
  const results: JsonlCompactionResult[] = [];
  const removedOrphanTmps: string[] = [];

  const sessionsDir = join(homeDir, "sessions");
  const quarantineDir = join(homeDir, "quarantine");

  if (existsSync(sessionsDir)) {
    const sessionFiles = readdirSync(sessionsDir)
      .filter((f) => f.endsWith(".jsonl"))
      .sort();
    for (const file of sessionFiles) {
      const fullPath = join(sessionsDir, file);
      const res = compactJsonlFile(fullPath, {
        schema: "session",
        maxRecords: options.maxRecordsPerSession,
        maxBytes: options.maxBytesPerSession,
        deduplicate: options.deduplicate ?? true,
        quarantineDir,
        dryRun,
        now: options.now,
      });
      results.push(res);
    }
  }

  if (cleanOrphanTmps && existsSync(homeDir)) {
    const scanDirs = [
      homeDir,
      join(homeDir, "agents"),
      join(homeDir, "tasks"),
      join(homeDir, "learnings"),
      join(homeDir, "playbook-snapshots"),
      join(homeDir, "sessions"),
    ];
    for (const dir of scanDirs) {
      if (!existsSync(dir)) continue;
      try {
        for (const entry of readdirSync(dir).sort()) {
          if (!entry.endsWith(".tmp")) continue;
          const fullPath = join(dir, entry);
          if (!dryRun) {
            unlinkSync(fullPath);
          }
          removedOrphanTmps.push(fullPath);
        }
      } catch {
        // Ignore cleanup failure
      }
    }
  }

  const filesModified = results.filter((r) => r.modified).length;
  const totalSavedBytes = results.reduce((sum, r) => sum + r.savedBytes, 0);
  const totalQuarantinedRecords = results.reduce((sum, r) => sum + r.quarantinedRecords, 0);

  return {
    homeDir,
    dryRun,
    filesProcessed: results.length,
    filesModified,
    totalSavedBytes,
    totalQuarantinedRecords,
    removedOrphanTmps,
    results,
  };
}

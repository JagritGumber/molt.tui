// Versioned playbook snapshot, diffing, and safe rollback helpers.
// Provides SHA-256 content checksums, structural diffs, pre-rollback backups,
// and optional per-agent learnings capture for RL/playbook safety.

import { createHash } from "crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync } from "fs";
import { join } from "path";
import { atomicWriteJson, ensureDirs, getConfigDir } from "../utils/config.ts";
import { getLearnings, type Learning } from "./learnings.ts";
import { isValidAgentId } from "./personality.ts";
import { canonicalJsonStringify } from "./session-recorder.ts";
import {
  loadPlaybook,
  savePlaybook,
  type CreatorStyle,
  type Playbook,
  type TweetPattern,
} from "./twitter-playbook.ts";

export interface PlaybookRlSummary {
  trackedCount: number;
  measuredCount: number;
}

export interface PlaybookSnapshot {
  version: number;
  id: string;
  createdAt: string;
  reason: string;
  checksum: string;
  playbook: Playbook;
  rlSummary?: PlaybookRlSummary;
  learnings?: Record<string, Learning[]>;
}

export interface FieldChange {
  field: string;
  before: unknown;
  after: unknown;
}

export interface NamedEntityChange {
  key: string;
  changes: FieldChange[];
}

export interface PlaybookDiff {
  fromVersion?: number;
  toVersion?: number;
  patternsAdded: string[];
  patternsRemoved: string[];
  patternsChanged: NamedEntityChange[];
  stylesAdded: string[];
  stylesRemoved: string[];
  stylesChanged: NamedEntityChange[];
  rulesAdded: string[];
  rulesRemoved: string[];
  avoidAdded: string[];
  avoidRemoved: string[];
  hasChanges: boolean;
}

export interface SnapshotOptions {
  reason?: string;
  playbook?: Playbook;
  rlSummary?: PlaybookRlSummary;
  includeLearningsAgentIds?: string[];
  now?: () => Date;
  maxSnapshots?: number;
}

export interface RollbackOptions {
  backupCurrent?: boolean;
  restoreLearnings?: boolean;
  reason?: string;
  now?: () => Date;
  maxSnapshots?: number;
}

export interface RollbackResult {
  ok: boolean;
  restoredVersion?: number;
  restoredId?: string;
  backupSnapshot?: PlaybookSnapshot;
  diff?: PlaybookDiff;
  error?: string;
}

export function getPlaybookSnapshotsDir(): string {
  return join(getConfigDir(), "playbook-snapshots");
}

function ensureSnapshotsDir(): string {
  ensureDirs();
  const dir = getPlaybookSnapshotsDir();
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  return dir;
}

function canonicalPlaybookContent(playbook: Playbook): Record<string, unknown> {
  return {
    patterns: playbook.patterns,
    styles: playbook.styles,
    rules: playbook.rules,
    avoid: playbook.avoid,
  };
}

export function computePlaybookChecksum(playbook: Playbook): string {
  const canonical = canonicalJsonStringify(canonicalPlaybookContent(playbook));
  return createHash("sha256").update(canonical, "utf-8").digest("hex");
}

export function isValidPlaybookSchema(raw: unknown): raw is Playbook {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.patterns) || obj.patterns.length === 0) return false;
  if (!Array.isArray(obj.styles) || !Array.isArray(obj.rules) || !Array.isArray(obj.avoid)) {
    return false;
  }
  for (const p of obj.patterns) {
    if (!p || typeof p !== "object" || Array.isArray(p)) return false;
    const pat = p as Record<string, unknown>;
    if (typeof pat.name !== "string" || !pat.name.trim()) return false;
    if (typeof pat.avgEngagement !== "number" || !Number.isFinite(pat.avgEngagement)) return false;
  }
  return true;
}

export function verifyPlaybookSnapshot(raw: unknown): { ok: boolean; error?: string; snapshot?: PlaybookSnapshot } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "Snapshot must be a JSON object" };
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.version !== "number" || !Number.isInteger(obj.version) || obj.version < 1) {
    return { ok: false, error: "Snapshot version must be a positive integer" };
  }
  if (typeof obj.id !== "string" || !obj.id.trim()) {
    return { ok: false, error: "Snapshot id must be a non-empty string" };
  }
  if (typeof obj.checksum !== "string" || !/^[a-f0-9]{64}$/.test(obj.checksum)) {
    return { ok: false, error: "Snapshot checksum must be a 64-char hex SHA-256 digest" };
  }
  if (!isValidPlaybookSchema(obj.playbook)) {
    return { ok: false, error: "Snapshot playbook failed schema validation" };
  }
  const expected = computePlaybookChecksum(obj.playbook);
  if (expected !== obj.checksum) {
    return {
      ok: false,
      error: `Snapshot checksum mismatch: expected ${expected.slice(0, 12)}, got ${obj.checksum.slice(0, 12)}`,
    };
  }
  return { ok: true, snapshot: obj as unknown as PlaybookSnapshot };
}

function snapshotFileName(version: number, id: string): string {
  const padded = String(version).padStart(4, "0");
  return `v${padded}-${id}.json`;
}

function readSnapshotEntries(): Array<{ filePath: string; snapshot: PlaybookSnapshot }> {
  const dir = getPlaybookSnapshotsDir();
  if (!existsSync(dir)) return [];
  const files = readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort();
  const entries: Array<{ filePath: string; snapshot: PlaybookSnapshot }> = [];
  for (const file of files) {
    const fullPath = join(dir, file);
    try {
      const parsed = JSON.parse(readFileSync(fullPath, "utf-8"));
      const verified = verifyPlaybookSnapshot(parsed);
      if (verified.ok && verified.snapshot) {
        entries.push({ filePath: fullPath, snapshot: verified.snapshot });
      }
    } catch {
      // Skip corrupt snapshot files during normal listing
    }
  }
  entries.sort((a, b) => a.snapshot.version - b.snapshot.version || a.snapshot.id.localeCompare(b.snapshot.id));
  return entries;
}

export function listPlaybookSnapshots(): PlaybookSnapshot[] {
  return readSnapshotEntries().map((e) => structuredClone(e.snapshot));
}

export function getPlaybookSnapshot(versionOrId: number | string): PlaybookSnapshot | null {
  const dir = getPlaybookSnapshotsDir();
  if (!existsSync(dir)) return null;
  const files = readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort();
  for (const file of files) {
    const fullPath = join(dir, file);
    try {
      const parsed = JSON.parse(readFileSync(fullPath, "utf-8")) as Record<string, unknown>;
      const matches =
        typeof versionOrId === "number"
          ? parsed.version === versionOrId
          : parsed.id === versionOrId;
      if (!matches) continue;
      const verified = verifyPlaybookSnapshot(parsed);
      return verified.ok && verified.snapshot ? structuredClone(verified.snapshot) : null;
    } catch {
      // Ignore unreadable file
    }
  }
  return null;
}

export function createPlaybookSnapshot(options: SnapshotOptions = {}): PlaybookSnapshot {
  const dir = ensureSnapshotsDir();
  const existing = readSnapshotEntries();
  const nextVersion = existing.length > 0 ? existing[existing.length - 1]!.snapshot.version + 1 : 1;

  const playbook = structuredClone(options.playbook ?? loadPlaybook());
  if (!isValidPlaybookSchema(playbook)) {
    throw new Error("Cannot snapshot invalid playbook");
  }

  const now = options.now ? options.now() : new Date();
  const createdAt = Number.isFinite(now.getTime()) ? now.toISOString() : new Date(0).toISOString();
  const checksum = computePlaybookChecksum(playbook);
  const id = `v${nextVersion}-${checksum.slice(0, 8)}`;

  let learningsMap: Record<string, Learning[]> | undefined;
  if (options.includeLearningsAgentIds && options.includeLearningsAgentIds.length > 0) {
    learningsMap = {};
    for (const agentId of [...options.includeLearningsAgentIds].sort()) {
      if (!isValidAgentId(agentId)) continue;
      learningsMap[agentId] = getLearnings(agentId);
    }
  }

  const snapshot: PlaybookSnapshot = {
    version: nextVersion,
    id,
    createdAt,
    reason: options.reason?.trim() || "manual",
    checksum,
    playbook,
    ...(options.rlSummary ? { rlSummary: { ...options.rlSummary } } : {}),
    ...(learningsMap ? { learnings: learningsMap } : {}),
  };

  const target = join(dir, snapshotFileName(nextVersion, id));
  atomicWriteJson(target, snapshot);

  const maxSnapshots =
    options.maxSnapshots !== undefined && Number.isInteger(options.maxSnapshots) && options.maxSnapshots > 0
      ? options.maxSnapshots
      : 50;

  const updatedEntries = readSnapshotEntries();
  if (updatedEntries.length > maxSnapshots) {
    const toRemove = updatedEntries.slice(0, updatedEntries.length - maxSnapshots);
    for (const old of toRemove) {
      try {
        if (existsSync(old.filePath)) unlinkSync(old.filePath);
      } catch {
        // Ignore prune errors
      }
    }
  }

  return structuredClone(snapshot);
}

function diffStringSet(before: readonly string[], after: readonly string[]): {
  added: string[];
  removed: string[];
} {
  const beforeSet = new Set(before);
  const afterSet = new Set(after);
  const added = [...afterSet].filter((item) => !beforeSet.has(item)).sort();
  const removed = [...beforeSet].filter((item) => !afterSet.has(item)).sort();
  return { added, removed };
}

function diffRecordFields(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  fields: readonly string[],
): FieldChange[] {
  const changes: FieldChange[] = [];
  for (const field of fields) {
    const a = before[field];
    const b = after[field];
    if (canonicalJsonStringify(a) !== canonicalJsonStringify(b)) {
      changes.push({ field, before: a, after: b });
    }
  }
  return changes;
}

export function diffPlaybooks(
  before: Playbook,
  after: Playbook,
  meta: { fromVersion?: number; toVersion?: number } = {},
): PlaybookDiff {
  const beforePatterns = new Map<string, TweetPattern>(before.patterns.map((p) => [p.name, p]));
  const afterPatterns = new Map<string, TweetPattern>(after.patterns.map((p) => [p.name, p]));

  const patternsAdded: string[] = [];
  const patternsRemoved: string[] = [];
  const patternsChanged: NamedEntityChange[] = [];

  for (const name of [...afterPatterns.keys()].sort()) {
    if (!beforePatterns.has(name)) patternsAdded.push(name);
  }
  for (const name of [...beforePatterns.keys()].sort()) {
    if (!afterPatterns.has(name)) {
      patternsRemoved.push(name);
    } else {
      const changes = diffRecordFields(
        beforePatterns.get(name)! as unknown as Record<string, unknown>,
        afterPatterns.get(name)! as unknown as Record<string, unknown>,
        ["avgEngagement", "template", "example", "bestFor"],
      );
      if (changes.length > 0) {
        patternsChanged.push({ key: name, changes });
      }
    }
  }

  const beforeStyles = new Map<string, CreatorStyle>(before.styles.map((s) => [s.handle, s]));
  const afterStyles = new Map<string, CreatorStyle>(after.styles.map((s) => [s.handle, s]));

  const stylesAdded: string[] = [];
  const stylesRemoved: string[] = [];
  const stylesChanged: NamedEntityChange[] = [];

  for (const handle of [...afterStyles.keys()].sort()) {
    if (!beforeStyles.has(handle)) stylesAdded.push(handle);
  }
  for (const handle of [...beforeStyles.keys()].sort()) {
    if (!afterStyles.has(handle)) {
      stylesRemoved.push(handle);
    } else {
      const changes = diffRecordFields(
        beforeStyles.get(handle)! as unknown as Record<string, unknown>,
        afterStyles.get(handle)! as unknown as Record<string, unknown>,
        ["avgLength", "useEmoji", "toneWords", "hookStyle", "signature"],
      );
      if (changes.length > 0) {
        stylesChanged.push({ key: handle, changes });
      }
    }
  }

  const rulesDiff = diffStringSet(before.rules, after.rules);
  const avoidDiff = diffStringSet(before.avoid, after.avoid);

  const hasChanges =
    patternsAdded.length > 0 ||
    patternsRemoved.length > 0 ||
    patternsChanged.length > 0 ||
    stylesAdded.length > 0 ||
    stylesRemoved.length > 0 ||
    stylesChanged.length > 0 ||
    rulesDiff.added.length > 0 ||
    rulesDiff.removed.length > 0 ||
    avoidDiff.added.length > 0 ||
    avoidDiff.removed.length > 0;

  return {
    ...(meta.fromVersion !== undefined ? { fromVersion: meta.fromVersion } : {}),
    ...(meta.toVersion !== undefined ? { toVersion: meta.toVersion } : {}),
    patternsAdded,
    patternsRemoved,
    patternsChanged,
    stylesAdded,
    stylesRemoved,
    stylesChanged,
    rulesAdded: rulesDiff.added,
    rulesRemoved: rulesDiff.removed,
    avoidAdded: avoidDiff.added,
    avoidRemoved: avoidDiff.removed,
    hasChanges,
  };
}

export function diffPlaybookSnapshots(
  fromVersionOrId: number | string,
  toVersionOrId: number | string,
): PlaybookDiff | null {
  const fromSnap = getPlaybookSnapshot(fromVersionOrId);
  const toSnap = getPlaybookSnapshot(toVersionOrId);
  if (!fromSnap || !toSnap) return null;
  return diffPlaybooks(fromSnap.playbook, toSnap.playbook, {
    fromVersion: fromSnap.version,
    toVersion: toSnap.version,
  });
}

export function formatPlaybookDiff(diff: PlaybookDiff): string {
  const header =
    diff.fromVersion !== undefined && diff.toVersion !== undefined
      ? `Playbook diff v${diff.fromVersion} -> v${diff.toVersion}`
      : "Playbook diff";
  if (!diff.hasChanges) {
    return `${header}: no changes`;
  }
  const lines = [header];
  for (const name of diff.patternsAdded) lines.push(`+ pattern ${name}`);
  for (const name of diff.patternsRemoved) lines.push(`- pattern ${name}`);
  for (const entry of diff.patternsChanged) {
    for (const ch of entry.changes) {
      lines.push(`~ pattern ${entry.key}.${ch.field}: ${JSON.stringify(ch.before)} -> ${JSON.stringify(ch.after)}`);
    }
  }
  for (const handle of diff.stylesAdded) lines.push(`+ style ${handle}`);
  for (const handle of diff.stylesRemoved) lines.push(`- style ${handle}`);
  for (const entry of diff.stylesChanged) {
    for (const ch of entry.changes) {
      lines.push(`~ style ${entry.key}.${ch.field}: ${JSON.stringify(ch.before)} -> ${JSON.stringify(ch.after)}`);
    }
  }
  for (const rule of diff.rulesAdded) lines.push(`+ rule: ${rule}`);
  for (const rule of diff.rulesRemoved) lines.push(`- rule: ${rule}`);
  for (const avoid of diff.avoidAdded) lines.push(`+ avoid: ${avoid}`);
  for (const avoid of diff.avoidRemoved) lines.push(`- avoid: ${avoid}`);
  return lines.join("\n");
}

function restoreAgentLearnings(learnings: Record<string, Learning[]>): void {
  const dir = join(getConfigDir(), "learnings");
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  for (const [agentId, items] of Object.entries(learnings)) {
    if (!isValidAgentId(agentId) || !Array.isArray(items)) continue;
    atomicWriteJson(join(dir, `${agentId}.json`), items);
  }
}

export function rollbackPlaybook(
  versionOrId: number | string,
  options: RollbackOptions = {},
): RollbackResult {
  const dir = getPlaybookSnapshotsDir();
  if (!existsSync(dir)) {
    return { ok: false, error: `Snapshot ${String(versionOrId)} not found` };
  }

  let rawMatch: unknown = null;
  const files = readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort();
  for (const file of files) {
    try {
      const parsed = JSON.parse(readFileSync(join(dir, file), "utf-8")) as Record<string, unknown>;
      const matched =
        typeof versionOrId === "number"
          ? parsed.version === versionOrId
          : parsed.id === versionOrId;
      if (matched) {
        rawMatch = parsed;
        break;
      }
    } catch {
      // Ignore corrupt unrelated files
    }
  }

  if (!rawMatch) {
    return { ok: false, error: `Snapshot ${String(versionOrId)} not found` };
  }

  const verified = verifyPlaybookSnapshot(rawMatch);
  if (!verified.ok || !verified.snapshot) {
    return { ok: false, error: verified.error ?? "Snapshot integrity check failed" };
  }

  const targetSnapshot = verified.snapshot;
  const currentPlaybook = loadPlaybook();
  const diff = diffPlaybooks(currentPlaybook, targetSnapshot.playbook, {
    toVersion: targetSnapshot.version,
  });

  const backupCurrent = options.backupCurrent ?? true;
  let backupSnapshot: PlaybookSnapshot | undefined;
  if (backupCurrent) {
    backupSnapshot = createPlaybookSnapshot({
      playbook: currentPlaybook,
      reason: options.reason?.trim() || `pre-rollback-to-v${targetSnapshot.version}`,
      includeLearningsAgentIds:
        options.restoreLearnings && targetSnapshot.learnings
          ? Object.keys(targetSnapshot.learnings)
          : undefined,
      now: options.now,
      maxSnapshots: options.maxSnapshots,
    });
  }

  savePlaybook(structuredClone(targetSnapshot.playbook));

  if (options.restoreLearnings && targetSnapshot.learnings) {
    restoreAgentLearnings(targetSnapshot.learnings);
  }

  return {
    ok: true,
    restoredVersion: targetSnapshot.version,
    restoredId: targetSnapshot.id,
    ...(backupSnapshot ? { backupSnapshot } : {}),
    diff,
  };
}

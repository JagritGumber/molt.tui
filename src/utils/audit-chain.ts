// Deterministic SHA-256 hash-chained agent action audit log and tamper verifier.
// Cross-runtime parity with agents/core/audit_chain.py.

import { createHash } from "crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "fs";
import { dirname, join } from "path";
import { getConfigDir } from "./config.ts";

export const GENESIS_PREV_HASH = "0".repeat(64);
export const VALID_AUDIT_OUTCOMES = ["ok", "denied", "error", "skipped"] as const;
export type AuditOutcome = (typeof VALID_AUDIT_OUTCOMES)[number];

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const VALID_OUTCOME_SET = new Set<string>(VALID_AUDIT_OUTCOMES);

export interface AuditRecordCore {
  index: number;
  ts: string;
  actor: string;
  action: string;
  target?: string;
  outcome: AuditOutcome;
  payload: Record<string, unknown>;
  prevHash: string;
}

export interface AuditRecord extends AuditRecordCore {
  hash: string;
}

export interface AppendAuditRecordInput {
  actor: string;
  action: string;
  target?: string;
  outcome?: AuditOutcome;
  payload?: Record<string, unknown>;
  ts?: string | Date;
}

export type AuditChainIssueCode =
  | "missing_file"
  | "corrupt_line"
  | "index_mismatch"
  | "invalid_hash_format"
  | "prev_hash_mismatch"
  | "hash_mismatch";

export interface AuditChainIssue {
  code: AuditChainIssueCode;
  index: number | null;
  lineNumber?: number;
  expected?: string;
  actual?: string;
  message: string;
}

export interface AuditChainParseResult {
  records: AuditRecord[];
  corruptLines: number[];
  totalLines: number;
}

export interface AuditChainLoadResult extends AuditChainParseResult {
  filePath: string;
  exists: boolean;
}

export interface AuditChainVerificationOptions {
  expectedGenesisHash?: string;
}

export interface AuditChainVerificationResult {
  ok: boolean;
  recordCount: number;
  corruptLines: number[];
  issues: AuditChainIssue[];
  tamperedIndices: number[];
  hashMismatchIndices: number[];
  brokenLinkIndices: number[];
  firstTamperedIndex: number | null;
  genesisHash: string | null;
  headHash: string | null;
}

export interface AuditLogFileVerificationResult extends AuditChainVerificationResult {
  filePath: string;
  exists: boolean;
}

export interface VerifyAuditLogFileOptions extends AuditChainVerificationOptions {
  allowMissing?: boolean;
}

function sanitizeAuditValue(value: unknown): unknown {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    return Object.is(value, -0) ? 0 : value;
  }
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeAuditValue(item));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    const keys = Object.keys(value as Record<string, unknown>).sort();
    for (const key of keys) {
      const val = (value as Record<string, unknown>)[key];
      if (val === undefined) continue;
      out[key] = sanitizeAuditValue(val);
    }
    return out;
  }
  return String(value);
}

function sanitizePayload(payload?: Record<string, unknown>): Record<string, unknown> {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return {};
  }
  return sanitizeAuditValue(payload) as Record<string, unknown>;
}

/**
 * Deterministic canonical JSON serialization with recursively sorted keys
 * and zero extra whitespace. Matches agents/core/audit_chain.py byte-for-byte.
 */
export function canonicalAuditJson(value: unknown): string {
  return JSON.stringify(sanitizeAuditValue(value));
}

export function normalizeAuditTimestamp(value?: string | Date): string {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw new Error("Invalid Date value for audit timestamp");
    }
    return value.toISOString();
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = new Date(value.trim());
    if (Number.isNaN(parsed.getTime())) {
      throw new Error(`Invalid ISO timestamp: ${value}`);
    }
    return parsed.toISOString();
  }
  return new Date().toISOString();
}

export function isValidSha256Hex(value: string): boolean {
  return typeof value === "string" && SHA256_HEX_RE.test(value);
}

function buildOrderedCoreObject(core: AuditRecordCore): Record<string, unknown> {
  const ordered: Record<string, unknown> = {
    action: core.action,
    actor: core.actor,
    index: core.index,
    outcome: core.outcome,
    payload: sanitizePayload(core.payload),
    prevHash: core.prevHash,
    ts: core.ts,
  };
  if (core.target !== undefined && core.target.trim().length > 0) {
    ordered.target = core.target.trim();
  }
  return ordered;
}

export function computeAuditRecordHash(core: AuditRecordCore): string {
  const canonical = canonicalAuditJson(buildOrderedCoreObject(core));
  return createHash("sha256").update(canonical, "utf-8").digest("hex");
}

export function createAuditRecord(
  input: AppendAuditRecordInput,
  prevRecord?: AuditRecord | null,
  expectedGenesisHash = GENESIS_PREV_HASH,
): AuditRecord {
  const actor = typeof input.actor === "string" ? input.actor.trim() : "";
  if (!actor) {
    throw new Error("actor is required for an audit record");
  }
  const action = typeof input.action === "string" ? input.action.trim() : "";
  if (!action) {
    throw new Error("action is required for an audit record");
  }
  const outcome: AuditOutcome = input.outcome ?? "ok";
  if (!VALID_OUTCOME_SET.has(outcome)) {
    throw new Error(`Invalid audit outcome: ${String(outcome)}`);
  }

  const index = prevRecord ? prevRecord.index + 1 : 0;
  const prevHash = prevRecord ? prevRecord.hash : expectedGenesisHash;
  if (!isValidSha256Hex(prevHash)) {
    throw new Error(`Invalid prevHash format: ${prevHash}`);
  }

  const ts = normalizeAuditTimestamp(input.ts);
  const payload = sanitizePayload(input.payload);
  const cleanTarget = typeof input.target === "string" && input.target.trim()
    ? input.target.trim()
    : undefined;

  const core: AuditRecordCore = {
    index,
    ts,
    actor,
    action,
    ...(cleanTarget ? { target: cleanTarget } : {}),
    outcome,
    payload,
    prevHash,
  };

  const hash = computeAuditRecordHash(core);
  return { ...core, hash };
}

export function buildAuditChain(
  inputs: readonly AppendAuditRecordInput[],
  expectedGenesisHash = GENESIS_PREV_HASH,
): AuditRecord[] {
  const chain: AuditRecord[] = [];
  let prev: AuditRecord | null = null;
  for (const input of inputs) {
    const record = createAuditRecord(input, prev, expectedGenesisHash);
    chain.push(record);
    prev = record;
  }
  return chain;
}

export function serializeAuditRecord(record: AuditRecord): string {
  const ordered = buildOrderedCoreObject(record);
  ordered.hash = record.hash;
  return canonicalAuditJson(ordered);
}

export function serializeAuditChainJsonl(records: readonly AuditRecord[]): string {
  if (records.length === 0) return "";
  return `${records.map((r) => serializeAuditRecord(r)).join("\n")}\n`;
}

function readStringField(obj: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim();
    }
  }
  return "";
}

function parseAuditRecordObject(raw: unknown): AuditRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;

  const rawIndex = obj.index;
  if (typeof rawIndex !== "number" || !Number.isInteger(rawIndex) || rawIndex < 0) {
    return null;
  }

  const rawTs = readStringField(obj, ["ts", "timestamp"]);
  const actor = readStringField(obj, ["actor"]);
  const action = readStringField(obj, ["action"]);
  const outcomeRaw = readStringField(obj, ["outcome"]) || "ok";
  const prevHash = readStringField(obj, ["prevHash", "prev_hash"]);
  const hash = readStringField(obj, ["hash"]);

  if (!rawTs || !actor || !action || !prevHash || !hash) {
    return null;
  }
  if (!VALID_OUTCOME_SET.has(outcomeRaw)) {
    return null;
  }

  let ts: string;
  try {
    ts = normalizeAuditTimestamp(rawTs);
  } catch {
    return null;
  }

  const rawPayload = obj.payload;
  if (
    rawPayload !== undefined &&
    (rawPayload === null || typeof rawPayload !== "object" || Array.isArray(rawPayload))
  ) {
    return null;
  }
  const payload = sanitizePayload((rawPayload as Record<string, unknown> | undefined) ?? {});
  const target = readStringField(obj, ["target"]);

  const record: AuditRecord = {
    index: rawIndex,
    ts,
    actor,
    action,
    outcome: outcomeRaw as AuditOutcome,
    payload,
    prevHash,
    hash,
  };
  if (target) {
    record.target = target;
  }
  return record;
}

export function parseAuditChainJsonl(content: string): AuditChainParseResult {
  if (!content) {
    return { records: [], corruptLines: [], totalLines: 0 };
  }

  const lines = content.split(/\r?\n/);
  const records: AuditRecord[] = [];
  const corruptLines: number[] = [];
  let totalLines = 0;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) continue;
    totalLines += 1;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const record = parseAuditRecordObject(parsed);
      if (record) {
        records.push(record);
      } else {
        corruptLines.push(i + 1);
      }
    } catch {
      corruptLines.push(i + 1);
    }
  }

  return { records, corruptLines, totalLines };
}

export function verifyAuditChain(
  records: readonly AuditRecord[],
  options: AuditChainVerificationOptions = {},
): AuditChainVerificationResult {
  const expectedGenesis = options.expectedGenesisHash ?? GENESIS_PREV_HASH;
  const issues: AuditChainIssue[] = [];
  const tamperedSet = new Set<number>();
  const hashMismatchSet = new Set<number>();
  const brokenLinkSet = new Set<number>();

  for (let i = 0; i < records.length; i++) {
    const record = records[i]!;

    if (record.index !== i) {
      tamperedSet.add(i);
      brokenLinkSet.add(i);
      issues.push({
        code: "index_mismatch",
        index: i,
        expected: String(i),
        actual: String(record.index),
        message: `Record at position ${i} has index ${record.index} (expected ${i})`,
      });
    }

    if (!isValidSha256Hex(record.prevHash)) {
      tamperedSet.add(i);
      brokenLinkSet.add(i);
      issues.push({
        code: "invalid_hash_format",
        index: i,
        actual: record.prevHash,
        message: `Record at index ${i} has invalid prevHash format`,
      });
    }

    if (!isValidSha256Hex(record.hash)) {
      tamperedSet.add(i);
      hashMismatchSet.add(i);
      issues.push({
        code: "invalid_hash_format",
        index: i,
        actual: record.hash,
        message: `Record at index ${i} has invalid hash format`,
      });
    }

    const expectedPrevHash = i === 0 ? expectedGenesis : records[i - 1]!.hash;
    if (record.prevHash !== expectedPrevHash) {
      tamperedSet.add(i);
      brokenLinkSet.add(i);
      issues.push({
        code: "prev_hash_mismatch",
        index: i,
        expected: expectedPrevHash,
        actual: record.prevHash,
        message: `Record at index ${i} prevHash does not match previous hash`,
      });
    }

    const expectedHash = computeAuditRecordHash(record);
    if (record.hash !== expectedHash) {
      tamperedSet.add(i);
      hashMismatchSet.add(i);
      issues.push({
        code: "hash_mismatch",
        index: i,
        expected: expectedHash,
        actual: record.hash,
        message: `Record at index ${i} hash mismatch (record content was modified)`,
      });
    }
  }

  const tamperedIndices = Array.from(tamperedSet).sort((a, b) => a - b);
  const hashMismatchIndices = Array.from(hashMismatchSet).sort((a, b) => a - b);
  const brokenLinkIndices = Array.from(brokenLinkSet).sort((a, b) => a - b);

  return {
    ok: issues.length === 0,
    recordCount: records.length,
    corruptLines: [],
    issues,
    tamperedIndices,
    hashMismatchIndices,
    brokenLinkIndices,
    firstTamperedIndex: tamperedIndices.length > 0 ? tamperedIndices[0]! : null,
    genesisHash: records.length > 0 ? records[0]!.hash : null,
    headHash: records.length > 0 ? records[records.length - 1]!.hash : null,
  };
}

export function verifyAuditChainJsonl(
  content: string,
  options: AuditChainVerificationOptions = {},
): AuditChainVerificationResult {
  const parsed = parseAuditChainJsonl(content);
  const chainResult = verifyAuditChain(parsed.records, options);
  const corruptIssues: AuditChainIssue[] = parsed.corruptLines.map((lineNo) => ({
    code: "corrupt_line",
    index: null,
    lineNumber: lineNo,
    message: `Corrupt or malformed audit JSONL line at line ${lineNo}`,
  }));
  const allIssues = [...corruptIssues, ...chainResult.issues];

  return {
    ...chainResult,
    ok: allIssues.length === 0,
    corruptLines: parsed.corruptLines,
    issues: allIssues,
  };
}

export function getDefaultAuditLogPath(homeDir?: string): string {
  const base = homeDir?.trim() || getConfigDir();
  return join(base, "audit-chain.jsonl");
}

export function loadAuditChain(filePath: string): AuditChainLoadResult {
  if (!existsSync(filePath)) {
    return {
      filePath,
      exists: false,
      records: [],
      corruptLines: [],
      totalLines: 0,
    };
  }
  const content = readFileSync(filePath, "utf-8");
  const parsed = parseAuditChainJsonl(content);
  return {
    filePath,
    exists: true,
    ...parsed,
  };
}

export function appendAuditRecord(
  filePath: string,
  input: AppendAuditRecordInput,
  expectedGenesisHash = GENESIS_PREV_HASH,
): AuditRecord {
  const loaded = loadAuditChain(filePath);
  if (loaded.corruptLines.length > 0) {
    throw new Error(
      `Cannot append to audit log ${filePath}: corrupt lines at ${loaded.corruptLines.join(", ")}`,
    );
  }

  const prevRecord = loaded.records.length > 0 ? loaded.records[loaded.records.length - 1]! : null;
  const record = createAuditRecord(input, prevRecord, expectedGenesisHash);

  const dir = dirname(filePath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  appendFileSync(filePath, `${serializeAuditRecord(record)}\n`, "utf-8");
  return record;
}

export function verifyAuditLogFile(
  filePath: string,
  options: VerifyAuditLogFileOptions = {},
): AuditLogFileVerificationResult {
  if (!existsSync(filePath)) {
    if (options.allowMissing) {
      return {
        filePath,
        exists: false,
        ok: true,
        recordCount: 0,
        corruptLines: [],
        issues: [],
        tamperedIndices: [],
        hashMismatchIndices: [],
        brokenLinkIndices: [],
        firstTamperedIndex: null,
        genesisHash: null,
        headHash: null,
      };
    }
    return {
      filePath,
      exists: false,
      ok: false,
      recordCount: 0,
      corruptLines: [],
      issues: [
        {
          code: "missing_file",
          index: null,
          message: `Audit log file not found: ${filePath}`,
        },
      ],
      tamperedIndices: [],
      hashMismatchIndices: [],
      brokenLinkIndices: [],
      firstTamperedIndex: null,
      genesisHash: null,
      headHash: null,
    };
  }

  const content = readFileSync(filePath, "utf-8");
  const result = verifyAuditChainJsonl(content, options);
  return {
    filePath,
    exists: true,
    ...result,
  };
}

export function formatAuditVerificationText(result: AuditChainVerificationResult): string {
  const status = result.ok ? "VERIFIED" : "FAILED";
  const lines: string[] = [
    `Audit Chain Integrity [${status}]`,
    `- Records: ${result.recordCount}`,
    `- Corrupt lines: ${result.corruptLines.length}`,
  ];
  if (result.headHash) {
    lines.push(`- Head hash: ${result.headHash}`);
  }
  if (result.tamperedIndices.length > 0) {
    lines.push(`- Tampered indices: ${result.tamperedIndices.join(", ")}`);
  }
  if (result.issues.length > 0) {
    lines.push(`- Issues (${result.issues.length}):`);
    for (const issue of result.issues) {
      lines.push(`  * [${issue.code}] ${issue.message}`);
    }
  }
  return lines.join("\n");
}

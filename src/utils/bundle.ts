// Offline snapshot bundle exporter and SHA-256 integrity verifier (molt-bundle).
// Bundles local tasks, learnings, playbooks, and redacted session transcripts
// into either a directory bundle or a single JSON archive with canonical SHA-256 checksums.

import { createHash } from "crypto";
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
import { homedir } from "os";
import { dirname, isAbsolute, join, posix, relative, resolve } from "path";
import {
  canonicalJsonStringify,
  exportSessionToJsonl,
  isValidSessionId,
  parseSessionJsonl,
} from "../agents/session-recorder.ts";

export type BundleCategory = "tasks" | "learnings" | "playbooks" | "transcripts";
export type BundleFormat = "json" | "dir";

export interface BundleFileEntry {
  path: string;
  category: BundleCategory;
  bytes: number;
  sha256: string;
}

export interface BundleCounts {
  tasks: number;
  learnings: number;
  playbooks: number;
  transcripts: number;
  totalFiles: number;
  totalBytes: number;
}

export interface BundleManifest {
  schemaVersion: 1;
  createdAt: string;
  redacted: boolean;
  counts: BundleCounts;
  files: BundleFileEntry[];
  manifestSha256: string;
}

export interface SnapshotBundleArchive {
  manifest: BundleManifest;
  entries: Record<string, string>;
}

export interface BundleExportOptions {
  homeDir?: string;
  outPath: string;
  format?: BundleFormat;
  now?: Date | string;
}

export interface BundleExportResult {
  format: BundleFormat;
  outPath: string;
  manifest: BundleManifest;
  skippedTranscriptLines: number;
}

export interface BundleVerificationIssue {
  code:
    | "invalid_bundle"
    | "invalid_manifest"
    | "manifest_checksum_mismatch"
    | "unsafe_path"
    | "missing_file"
    | "size_mismatch"
    | "checksum_mismatch"
    | "unexpected_file";
  path?: string;
  message: string;
}

export interface BundleVerifyResult {
  ok: boolean;
  format: BundleFormat | "unknown";
  targetPath: string;
  manifestValid: boolean;
  checkedFiles: number;
  counts: BundleCounts | null;
  createdAt: string | null;
  redacted: boolean | null;
  errors: BundleVerificationIssue[];
}

const SAFE_FILE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

export function resolveBundleHomeDir(homeDir?: string): string {
  if (homeDir?.trim()) return homeDir.trim();
  const envHome = process.env.MOLTUI_HOME?.trim();
  return envHome || join(homedir(), ".moltui");
}

export function sha256Hex(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

function resolveNowIso(now?: Date | string): string {
  if (now instanceof Date) {
    if (!Number.isFinite(now.getTime())) {
      throw new Error("Invalid Date passed to bundle export");
    }
    return now.toISOString();
  }
  if (typeof now === "string") {
    const parsed = new Date(now);
    if (!Number.isFinite(parsed.getTime())) {
      throw new Error(`Invalid ISO timestamp for --now: ${now}`);
    }
    return parsed.toISOString();
  }
  return new Date().toISOString();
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
      // Ignore cleanup errors
    }
    throw err;
  }
}

export function computeManifestSha256(
  manifestCore: Omit<BundleManifest, "manifestSha256" | "createdAt">,
): string {
  return sha256Hex(canonicalJsonStringify(manifestCore));
}

function isSafeRelativeBundlePath(relPath: string): boolean {
  if (!relPath || relPath.includes("\0") || relPath.includes("\\")) return false;
  if (isAbsolute(relPath) || relPath.startsWith("/")) return false;
  const normalized = posix.normalize(relPath);
  if (normalized !== relPath) return false;
  if (normalized === "." || normalized === ".." || normalized.startsWith("../")) return false;
  return true;
}

function listSafeFiles(dirPath: string, suffix: string): string[] {
  if (!existsSync(dirPath)) return [];
  let entries: string[];
  try {
    entries = readdirSync(dirPath);
  } catch {
    return [];
  }
  return entries
    .filter((name) => name.endsWith(suffix) && !name.endsWith(".tmp"))
    .filter((name) => {
      const stem = name.slice(0, -suffix.length);
      return SAFE_FILE_RE.test(stem) && !stem.includes("..");
    })
    .sort();
}

interface CollectedEntry {
  path: string;
  category: BundleCategory;
  content: string;
}

function collectWorkspaceBundleEntries(homeDir: string): {
  entries: CollectedEntry[];
  skippedTranscriptLines: number;
} {
  const collected: CollectedEntry[] = [];
  let skippedTranscriptLines = 0;

  // 1. Tasks
  const tasksDir = join(homeDir, "tasks");
  for (const file of listSafeFiles(tasksDir, ".json")) {
    const raw = readFileSync(join(tasksDir, file), "utf-8");
    collected.push({
      path: `tasks/${file}`,
      category: "tasks",
      content: raw,
    });
  }

  // 2. Learnings
  const learningsDir = join(homeDir, "learnings");
  for (const file of listSafeFiles(learningsDir, ".json")) {
    const raw = readFileSync(join(learningsDir, file), "utf-8");
    collected.push({
      path: `learnings/${file}`,
      category: "learnings",
      content: raw,
    });
  }

  // 3. Playbooks (active playbook + versioned snapshots)
  const activePlaybook = join(homeDir, "twitter-playbook.json");
  if (existsSync(activePlaybook)) {
    collected.push({
      path: "playbooks/twitter-playbook.json",
      category: "playbooks",
      content: readFileSync(activePlaybook, "utf-8"),
    });
  }
  const snapshotsDir = join(homeDir, "playbook-snapshots");
  for (const file of listSafeFiles(snapshotsDir, ".json")) {
    collected.push({
      path: `playbooks/snapshots/${file}`,
      category: "playbooks",
      content: readFileSync(join(snapshotsDir, file), "utf-8"),
    });
  }

  // 4. Redacted session transcripts
  const sessionsDir = join(homeDir, "sessions");
  for (const file of listSafeFiles(sessionsDir, ".jsonl")) {
    const stem = file.slice(0, -".jsonl".length);
    if (!isValidSessionId(stem)) continue;
    const parsed = parseSessionJsonl(readFileSync(join(sessionsDir, file), "utf-8"));
    skippedTranscriptLines += parsed.skippedLines;
    const redactedJsonl = exportSessionToJsonl(parsed.events, { redact: true });
    collected.push({
      path: `transcripts/${file}`,
      category: "transcripts",
      content: redactedJsonl,
    });
  }

  collected.sort((a, b) => a.path.localeCompare(b.path));
  return { entries: collected, skippedTranscriptLines };
}

export function buildSnapshotBundleArchive(
  homeDir?: string,
  now?: Date | string,
): { archive: SnapshotBundleArchive; skippedTranscriptLines: number } {
  const resolvedHome = resolveBundleHomeDir(homeDir);
  const createdAt = resolveNowIso(now);
  const { entries: collected, skippedTranscriptLines } =
    collectWorkspaceBundleEntries(resolvedHome);

  const counts: BundleCounts = {
    tasks: 0,
    learnings: 0,
    playbooks: 0,
    transcripts: 0,
    totalFiles: 0,
    totalBytes: 0,
  };

  const files: BundleFileEntry[] = [];
  const entriesMap: Record<string, string> = {};

  for (const item of collected) {
    const buf = Buffer.from(item.content, "utf-8");
    const entry: BundleFileEntry = {
      path: item.path,
      category: item.category,
      bytes: buf.byteLength,
      sha256: sha256Hex(buf),
    };
    files.push(entry);
    entriesMap[item.path] = item.content;
    counts[item.category] += 1;
    counts.totalFiles += 1;
    counts.totalBytes += buf.byteLength;
  }

  const manifestCore = {
    schemaVersion: 1 as const,
    redacted: true,
    counts,
    files,
  };

  const manifest: BundleManifest = {
    schemaVersion: 1,
    createdAt,
    redacted: true,
    counts,
    files,
    manifestSha256: computeManifestSha256(manifestCore),
  };

  return {
    archive: { manifest, entries: entriesMap },
    skippedTranscriptLines,
  };
}

export function exportSnapshotBundle(options: BundleExportOptions): BundleExportResult {
  const outPath = resolve(options.outPath);
  const format: BundleFormat =
    options.format ?? (outPath.toLowerCase().endsWith(".json") ? "json" : "dir");

  const { archive, skippedTranscriptLines } = buildSnapshotBundleArchive(
    options.homeDir,
    options.now,
  );

  if (format === "json") {
    atomicWriteText(outPath, JSON.stringify(archive, null, 2) + "\n");
  } else {
    if (!existsSync(outPath)) {
      mkdirSync(outPath, { recursive: true });
    }
    for (const file of archive.manifest.files) {
      const target = join(outPath, ...file.path.split("/"));
      atomicWriteText(target, archive.entries[file.path] ?? "");
    }
    atomicWriteText(join(outPath, "manifest.json"), JSON.stringify(archive.manifest, null, 2) + "\n");
  }

  return {
    format,
    outPath,
    manifest: archive.manifest,
    skippedTranscriptLines,
  };
}

const VALID_CATEGORIES = new Set<BundleCategory>([
  "tasks",
  "learnings",
  "playbooks",
  "transcripts",
]);

function validateManifestSchema(raw: unknown): {
  manifest: BundleManifest | null;
  errors: BundleVerificationIssue[];
} {
  const errors: BundleVerificationIssue[] = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    errors.push({ code: "invalid_manifest", message: "Manifest must be a JSON object" });
    return { manifest: null, errors };
  }
  const obj = raw as Record<string, unknown>;
  if (obj.schemaVersion !== 1) {
    errors.push({
      code: "invalid_manifest",
      message: `Unsupported manifest schemaVersion: ${String(obj.schemaVersion)}`,
    });
  }
  if (typeof obj.createdAt !== "string" || !obj.createdAt.trim()) {
    errors.push({ code: "invalid_manifest", message: "Manifest missing createdAt timestamp" });
  }
  if (typeof obj.redacted !== "boolean") {
    errors.push({ code: "invalid_manifest", message: "Manifest missing boolean redacted flag" });
  }
  if (!obj.counts || typeof obj.counts !== "object" || Array.isArray(obj.counts)) {
    errors.push({ code: "invalid_manifest", message: "Manifest missing counts object" });
  }
  if (!Array.isArray(obj.files)) {
    errors.push({ code: "invalid_manifest", message: "Manifest missing files array" });
  }
  if (typeof obj.manifestSha256 !== "string" || !/^[a-f0-9]{64}$/.test(obj.manifestSha256)) {
    errors.push({ code: "invalid_manifest", message: "Manifest missing valid SHA-256 digest" });
  }
  if (errors.length > 0) {
    return { manifest: null, errors };
  }

  const files: BundleFileEntry[] = [];
  for (const item of obj.files as unknown[]) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      errors.push({ code: "invalid_manifest", message: "Manifest file entry is not an object" });
      continue;
    }
    const f = item as Record<string, unknown>;
    if (typeof f.path !== "string" || !isSafeRelativeBundlePath(f.path)) {
      errors.push({
        code: "unsafe_path",
        path: String(f.path),
        message: `Unsafe or invalid bundle relative path: ${String(f.path)}`,
      });
      continue;
    }
    if (typeof f.category !== "string" || !VALID_CATEGORIES.has(f.category as BundleCategory)) {
      errors.push({
        code: "invalid_manifest",
        path: f.path,
        message: `Invalid category for ${f.path}: ${String(f.category)}`,
      });
      continue;
    }
    if (typeof f.bytes !== "number" || !Number.isInteger(f.bytes) || f.bytes < 0) {
      errors.push({
        code: "invalid_manifest",
        path: f.path,
        message: `Invalid byte length for ${f.path}`,
      });
      continue;
    }
    if (typeof f.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(f.sha256)) {
      errors.push({
        code: "invalid_manifest",
        path: f.path,
        message: `Invalid SHA-256 digest for ${f.path}`,
      });
      continue;
    }
    files.push({
      path: f.path,
      category: f.category as BundleCategory,
      bytes: f.bytes,
      sha256: f.sha256,
    });
  }

  if (errors.length > 0) {
    return { manifest: null, errors };
  }

  const counts = obj.counts as BundleCounts;
  const manifest: BundleManifest = {
    schemaVersion: 1,
    createdAt: obj.createdAt as string,
    redacted: obj.redacted as boolean,
    counts,
    files,
    manifestSha256: obj.manifestSha256 as string,
  };

  const expectedManifestHash = computeManifestSha256({
    schemaVersion: manifest.schemaVersion,
    redacted: manifest.redacted,
    counts: manifest.counts,
    files: manifest.files,
  });
  if (expectedManifestHash !== manifest.manifestSha256) {
    errors.push({
      code: "manifest_checksum_mismatch",
      path: "manifest.json",
      message: `Manifest SHA-256 mismatch (expected ${manifest.manifestSha256}, computed ${expectedManifestHash})`,
    });
  }

  return { manifest, errors };
}

function collectDirectoryRelativeFiles(rootDir: string, currentDir = rootDir): string[] {
  const out: string[] = [];
  for (const name of readdirSync(currentDir).sort()) {
    const full = join(currentDir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...collectDirectoryRelativeFiles(rootDir, full));
    } else if (st.isFile()) {
      const rel = relative(rootDir, full).split("\\").join("/");
      out.push(rel);
    }
  }
  return out.sort();
}

export function verifySnapshotBundle(targetPath: string): BundleVerifyResult {
  const resolvedTarget = resolve(targetPath);
  if (!existsSync(resolvedTarget)) {
    return {
      ok: false,
      format: "unknown",
      targetPath: resolvedTarget,
      manifestValid: false,
      checkedFiles: 0,
      counts: null,
      createdAt: null,
      redacted: null,
      errors: [
        {
          code: "invalid_bundle",
          message: `Bundle path does not exist: ${resolvedTarget}`,
        },
      ],
    };
  }

  const stats = statSync(resolvedTarget);
  if (stats.isDirectory()) {
    return verifyDirectoryBundle(resolvedTarget);
  }
  return verifyJsonBundle(resolvedTarget);
}

function verifyDirectoryBundle(bundleDir: string): BundleVerifyResult {
  const manifestPath = join(bundleDir, "manifest.json");
  if (!existsSync(manifestPath)) {
    return {
      ok: false,
      format: "dir",
      targetPath: bundleDir,
      manifestValid: false,
      checkedFiles: 0,
      counts: null,
      createdAt: null,
      redacted: null,
      errors: [
        {
          code: "invalid_manifest",
          path: "manifest.json",
          message: "Directory bundle is missing manifest.json",
        },
      ],
    };
  }

  let parsedManifest: unknown;
  try {
    parsedManifest = JSON.parse(readFileSync(manifestPath, "utf-8"));
  } catch (err) {
    return {
      ok: false,
      format: "dir",
      targetPath: bundleDir,
      manifestValid: false,
      checkedFiles: 0,
      counts: null,
      createdAt: null,
      redacted: null,
      errors: [
        {
          code: "invalid_manifest",
          path: "manifest.json",
          message: `Failed to parse manifest.json: ${err instanceof Error ? err.message : String(err)}`,
        },
      ],
    };
  }

  const { manifest, errors } = validateManifestSchema(parsedManifest);
  const manifestValid = manifest !== null && errors.length === 0;
  if (!manifest) {
    return {
      ok: false,
      format: "dir",
      targetPath: bundleDir,
      manifestValid: false,
      checkedFiles: 0,
      counts: null,
      createdAt: null,
      redacted: null,
      errors,
    };
  }

  const expectedPaths = new Set<string>();
  let checkedFiles = 0;

  for (const entry of manifest.files) {
    expectedPaths.add(entry.path);
    const fullPath = join(bundleDir, ...entry.path.split("/"));
    if (!existsSync(fullPath)) {
      errors.push({
        code: "missing_file",
        path: entry.path,
        message: `Listed file missing from bundle: ${entry.path}`,
      });
      continue;
    }
    const buf = readFileSync(fullPath);
    checkedFiles += 1;
    if (buf.byteLength !== entry.bytes) {
      errors.push({
        code: "size_mismatch",
        path: entry.path,
        message: `Byte size mismatch for ${entry.path} (expected ${entry.bytes}, actual ${buf.byteLength})`,
      });
    }
    const actualHash = sha256Hex(buf);
    if (actualHash !== entry.sha256) {
      errors.push({
        code: "checksum_mismatch",
        path: entry.path,
        message: `SHA-256 mismatch for ${entry.path} (expected ${entry.sha256}, actual ${actualHash})`,
      });
    }
  }

  // Flag unexpected extra files on disk inside the bundle directory
  const diskFiles = collectDirectoryRelativeFiles(bundleDir);
  for (const rel of diskFiles) {
    if (rel === "manifest.json") continue;
    if (!expectedPaths.has(rel)) {
      errors.push({
        code: "unexpected_file",
        path: rel,
        message: `Unexpected untracked file in bundle directory: ${rel}`,
      });
    }
  }

  return {
    ok: errors.length === 0,
    format: "dir",
    targetPath: bundleDir,
    manifestValid,
    checkedFiles,
    counts: manifest.counts,
    createdAt: manifest.createdAt,
    redacted: manifest.redacted,
    errors,
  };
}

function verifyJsonBundle(bundleFile: string): BundleVerifyResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(bundleFile, "utf-8"));
  } catch (err) {
    return {
      ok: false,
      format: "json",
      targetPath: bundleFile,
      manifestValid: false,
      checkedFiles: 0,
      counts: null,
      createdAt: null,
      redacted: null,
      errors: [
        {
          code: "invalid_bundle",
          message: `Failed to parse JSON bundle: ${err instanceof Error ? err.message : String(err)}`,
        },
      ],
    };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      ok: false,
      format: "json",
      targetPath: bundleFile,
      manifestValid: false,
      checkedFiles: 0,
      counts: null,
      createdAt: null,
      redacted: null,
      errors: [{ code: "invalid_bundle", message: "JSON bundle root must be an object" }],
    };
  }

  const root = parsed as Record<string, unknown>;
  const { manifest, errors } = validateManifestSchema(root.manifest);
  const manifestValid = manifest !== null && errors.length === 0;
  if (!manifest) {
    return {
      ok: false,
      format: "json",
      targetPath: bundleFile,
      manifestValid: false,
      checkedFiles: 0,
      counts: null,
      createdAt: null,
      redacted: null,
      errors,
    };
  }

  if (!root.entries || typeof root.entries !== "object" || Array.isArray(root.entries)) {
    errors.push({
      code: "invalid_bundle",
      message: "JSON bundle missing entries map",
    });
    return {
      ok: false,
      format: "json",
      targetPath: bundleFile,
      manifestValid,
      checkedFiles: 0,
      counts: manifest.counts,
      createdAt: manifest.createdAt,
      redacted: manifest.redacted,
      errors,
    };
  }

  const entriesMap = root.entries as Record<string, unknown>;
  const expectedPaths = new Set<string>();
  let checkedFiles = 0;

  for (const entry of manifest.files) {
    expectedPaths.add(entry.path);
    const content = entriesMap[entry.path];
    if (typeof content !== "string") {
      errors.push({
        code: "missing_file",
        path: entry.path,
        message: `Listed entry missing from JSON bundle: ${entry.path}`,
      });
      continue;
    }
    const buf = Buffer.from(content, "utf-8");
    checkedFiles += 1;
    if (buf.byteLength !== entry.bytes) {
      errors.push({
        code: "size_mismatch",
        path: entry.path,
        message: `Byte size mismatch for ${entry.path} (expected ${entry.bytes}, actual ${buf.byteLength})`,
      });
    }
    const actualHash = sha256Hex(buf);
    if (actualHash !== entry.sha256) {
      errors.push({
        code: "checksum_mismatch",
        path: entry.path,
        message: `SHA-256 mismatch for ${entry.path} (expected ${entry.sha256}, actual ${actualHash})`,
      });
    }
  }

  for (const key of Object.keys(entriesMap).sort()) {
    if (!expectedPaths.has(key)) {
      errors.push({
        code: "unexpected_file",
        path: key,
        message: `Unexpected untracked entry in JSON bundle: ${key}`,
      });
    }
  }

  return {
    ok: errors.length === 0,
    format: "json",
    targetPath: bundleFile,
    manifestValid,
    checkedFiles,
    counts: manifest.counts,
    createdAt: manifest.createdAt,
    redacted: manifest.redacted,
    errors,
  };
}

export function formatBundleVerifyText(result: BundleVerifyResult): string {
  const status = result.ok ? "VERIFIED" : "FAILED";
  const lines = [
    `Bundle Integrity [${status}] (${result.format}) ${result.targetPath}`,
    `- Manifest valid: ${result.manifestValid ? "yes" : "no"}`,
    `- Files checked: ${result.checkedFiles}`,
  ];
  if (result.counts) {
    lines.push(
      `- Contents: tasks=${result.counts.tasks}, learnings=${result.counts.learnings}, playbooks=${result.counts.playbooks}, transcripts=${result.counts.transcripts} (${result.counts.totalBytes} bytes)`,
    );
  }
  if (result.redacted !== null) {
    lines.push(`- Transcripts redacted: ${result.redacted ? "yes" : "no"}`);
  }
  if (result.errors.length > 0) {
    lines.push(`- Errors (${result.errors.length}):`);
    for (const err of result.errors) {
      lines.push(`  * [${err.code}] ${err.message}`);
    }
  }
  return lines.join("\n");
}

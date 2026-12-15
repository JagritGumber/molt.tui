// Offline diagnostics for Molt.tui: checks config schema validity,
// storage file integrity, and local environment readiness with zero network calls.

import { accessSync, constants, existsSync, readFileSync, readdirSync, statSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import { isValidAgentId } from "../agents/personality.ts";
import { isValidPlaybookSchema, verifyPlaybookSnapshot } from "../agents/playbook-versioning.ts";
import { parseSessionJsonl } from "../agents/session-recorder.ts";
import { isValidTaskId } from "../tasks/store.ts";
import { inspectStoreSizes, type StoreSizeLimits } from "./store-maintenance.ts";

export type DoctorStatus = "pass" | "warn" | "fail";
export type DoctorCategory = "config" | "storage" | "environment";

export interface DoctorCheck {
  id: string;
  category: DoctorCategory;
  status: DoctorStatus;
  message: string;
  path?: string;
  hint?: string;
}

export interface DoctorSummary {
  pass: number;
  warn: number;
  fail: number;
  total: number;
}

export interface DoctorReport {
  ok: boolean;
  status: "healthy" | "degraded" | "unhealthy";
  homeDir: string;
  checkedAt: string;
  summary: DoctorSummary;
  checks: DoctorCheck[];
}

export interface DoctorOptions {
  homeDir?: string;
  cwd?: string;
  env?: Record<string, string | undefined>;
  now?: () => Date;
  checkBinary?: (name: string) => boolean;
  storageLimits?: StoreSizeLimits;
}

const KNOWN_CONFIG_KEYS = new Set([
  "zaiApiKey",
  "zaiModel",
  "moltbookApiKey",
  "moltbookAgentId",
  "dataDir",
]);

const VALID_PRIORITIES = new Set(["low", "med", "high"]);
const VALID_TASK_STATUSES = new Set(["todo", "in-progress", "done"]);
const VALID_LEARNING_TYPES = new Set(["style", "tone", "topic", "avoid", "prefer", "correction"]);

function defaultCheckBinary(name: string): boolean {
  return Boolean(Bun.which(name));
}

function resolveHomeDir(options: DoctorOptions): string {
  if (options.homeDir?.trim()) return options.homeDir.trim();
  const envHome = (options.env ?? process.env).MOLTUI_HOME?.trim();
  return envHome || join(homedir(), ".moltui");
}

function safeReadJson(filePath: string): { ok: true; value: unknown } | { ok: false; error: string } {
  try {
    const raw = readFileSync(filePath, "utf-8");
    return { ok: true, value: JSON.parse(raw) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function checkConfigSchema(homeDir: string, checks: DoctorCheck[]): void {
  const configPath = join(homeDir, "config.json");
  if (!existsSync(configPath)) {
    checks.push({
      id: "config.exists",
      category: "config",
      status: "warn",
      path: configPath,
      message: "config.json not found yet (first-run defaults will be created on launch)",
      hint: "Run molt.tui onboarding or create config.json under MOLTUI_HOME.",
    });
    return;
  }

  const parsed = safeReadJson(configPath);
  if (!parsed.ok) {
    checks.push({
      id: "config.json",
      category: "config",
      status: "fail",
      path: configPath,
      message: `config.json is invalid JSON: ${parsed.error}`,
      hint: "Repair or replace config.json with a valid JSON object.",
    });
    return;
  }

  if (!parsed.value || typeof parsed.value !== "object" || Array.isArray(parsed.value)) {
    checks.push({
      id: "config.schema",
      category: "config",
      status: "fail",
      path: configPath,
      message: "config.json root must be a JSON object",
    });
    return;
  }

  const cfg = parsed.value as Record<string, unknown>;
  const typeErrors: string[] = [];
  for (const key of KNOWN_CONFIG_KEYS) {
    if (key in cfg && typeof cfg[key] !== "string") {
      typeErrors.push(`${key} must be a string`);
    }
  }
  if (typeof cfg.zaiModel === "string" && !cfg.zaiModel.trim()) {
    typeErrors.push("zaiModel must not be empty");
  }

  if (typeErrors.length > 0) {
    checks.push({
      id: "config.schema",
      category: "config",
      status: "fail",
      path: configPath,
      message: `config.json schema errors: ${typeErrors.join("; ")}`,
    });
  } else {
    checks.push({
      id: "config.schema",
      category: "config",
      status: "pass",
      path: configPath,
      message: "config.json schema is valid",
    });
  }

  const unknownKeys = Object.keys(cfg).filter((k) => !KNOWN_CONFIG_KEYS.has(k)).sort();
  if (unknownKeys.length > 0) {
    checks.push({
      id: "config.unknown_keys",
      category: "config",
      status: "warn",
      path: configPath,
      message: `config.json contains unrecognized keys: ${unknownKeys.join(", ")}`,
    });
  }

  const missingKeys: string[] = [];
  if (typeof cfg.zaiApiKey !== "string" || !cfg.zaiApiKey.trim()) {
    missingKeys.push("zaiApiKey");
  }
  if (typeof cfg.moltbookApiKey !== "string" || !cfg.moltbookApiKey.trim()) {
    missingKeys.push("moltbookApiKey");
  }
  if (missingKeys.length > 0) {
    checks.push({
      id: "config.credentials",
      category: "config",
      status: "warn",
      path: configPath,
      message: `Unconfigured API credentials: ${missingKeys.join(", ")}`,
      hint: "Configure API keys in Settings or onboarding before live posting.",
    });
  } else {
    checks.push({
      id: "config.credentials",
      category: "config",
      status: "pass",
      path: configPath,
      message: "API credential fields are populated (values redacted)",
    });
  }
}

function isValidIsoDate(dateStr: string): boolean {
  if (!dateStr) return true;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() + 1 === month && d.getUTCDate() === day;
}

function checkDirectoryJsonFiles(
  dirPath: string,
  checkId: string,
  label: string,
  validate: (obj: unknown, fileName: string) => string | null,
  checks: DoctorCheck[],
): void {
  if (!existsSync(dirPath)) {
    checks.push({
      id: checkId,
      category: "storage",
      status: "pass",
      path: dirPath,
      message: `${label} directory not initialized yet (0 files)`,
    });
    return;
  }

  const files = readdirSync(dirPath).filter((f) => f.endsWith(".json")).sort();
  const failures: string[] = [];
  for (const file of files) {
    const fullPath = join(dirPath, file);
    const parsed = safeReadJson(fullPath);
    if (!parsed.ok) {
      failures.push(`${file}: invalid JSON (${parsed.error})`);
      continue;
    }
    const err = validate(parsed.value, file);
    if (err) {
      failures.push(`${file}: ${err}`);
    }
  }

  if (failures.length > 0) {
    checks.push({
      id: checkId,
      category: "storage",
      status: "fail",
      path: dirPath,
      message: `${label} integrity errors (${failures.length}/${files.length}): ${failures.slice(0, 3).join("; ")}`,
    });
  } else {
    checks.push({
      id: checkId,
      category: "storage",
      status: "pass",
      path: dirPath,
      message: `${label} store valid (${files.length} file${files.length === 1 ? "" : "s"})`,
    });
  }
}

function checkStorageIntegrity(
  homeDir: string,
  checks: DoctorCheck[],
  storageLimits?: StoreSizeLimits,
): void {
  if (!existsSync(homeDir)) {
    checks.push({
      id: "storage.home",
      category: "storage",
      status: "warn",
      path: homeDir,
      message: "Data directory does not exist yet",
      hint: "It will be created automatically on first run.",
    });
    return;
  }

  let isDir = false;
  try {
    isDir = statSync(homeDir).isDirectory();
  } catch {
    isDir = false;
  }

  if (!isDir) {
    checks.push({
      id: "storage.home",
      category: "storage",
      status: "fail",
      path: homeDir,
      message: "Data path exists but is not a directory",
    });
    return;
  }

  try {
    accessSync(homeDir, constants.R_OK | constants.W_OK);
    checks.push({
      id: "storage.home",
      category: "storage",
      status: "pass",
      path: homeDir,
      message: "Data directory is readable and writable",
    });
  } catch {
    checks.push({
      id: "storage.home",
      category: "storage",
      status: "fail",
      path: homeDir,
      message: "Data directory is not readable and writable",
    });
  }

  // Agents store
  checkDirectoryJsonFiles(
    join(homeDir, "agents"),
    "storage.agents",
    "Agents",
    (raw) => {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "root must be an object";
      const obj = raw as Record<string, unknown>;
      if (typeof obj.id !== "string" || !isValidAgentId(obj.id)) return "invalid agent id";
      if (typeof obj.name !== "string" || !obj.name.trim()) return "missing agent name";
      if ("topics" in obj && !Array.isArray(obj.topics)) return "topics must be an array";
      return null;
    },
    checks,
  );

  // Tasks store
  checkDirectoryJsonFiles(
    join(homeDir, "tasks"),
    "storage.tasks",
    "Tasks",
    (raw) => {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "root must be an object";
      const obj = raw as Record<string, unknown>;
      if (typeof obj.id !== "string" || !isValidTaskId(obj.id)) return "invalid task id";
      if (typeof obj.title !== "string" || !obj.title.trim()) return "missing task title";
      if (typeof obj.priority !== "string" || !VALID_PRIORITIES.has(obj.priority)) return "invalid priority";
      if (typeof obj.status !== "string" || !VALID_TASK_STATUSES.has(obj.status)) return "invalid status";
      if (typeof obj.dueDate === "string" && !isValidIsoDate(obj.dueDate)) return "invalid dueDate";
      return null;
    },
    checks,
  );

  // Learnings store
  checkDirectoryJsonFiles(
    join(homeDir, "learnings"),
    "storage.learnings",
    "Learnings",
    (raw) => {
      if (!Array.isArray(raw)) return "root must be a JSON array";
      for (const item of raw) {
        if (!item || typeof item !== "object" || Array.isArray(item)) return "invalid learning entry";
        const obj = item as Record<string, unknown>;
        if (typeof obj.id !== "string" || !obj.id.trim()) return "learning missing id";
        if (typeof obj.lesson !== "string" || !obj.lesson.trim()) return "learning missing lesson";
        if (typeof obj.type !== "string" || !VALID_LEARNING_TYPES.has(obj.type)) return "invalid learning type";
        if (
          typeof obj.strength !== "number" ||
          !Number.isFinite(obj.strength) ||
          obj.strength < 1 ||
          obj.strength > 5
        ) {
          return "invalid learning strength";
        }
      }
      return null;
    },
    checks,
  );

  // Playbook file
  const playbookPath = join(homeDir, "twitter-playbook.json");
  if (existsSync(playbookPath)) {
    const parsed = safeReadJson(playbookPath);
    if (!parsed.ok) {
      checks.push({
        id: "storage.playbook",
        category: "storage",
        status: "fail",
        path: playbookPath,
        message: `twitter-playbook.json is invalid JSON: ${parsed.error}`,
      });
    } else if (!isValidPlaybookSchema(parsed.value)) {
      checks.push({
        id: "storage.playbook",
        category: "storage",
        status: "fail",
        path: playbookPath,
        message: "twitter-playbook.json failed schema validation",
      });
    } else {
      checks.push({
        id: "storage.playbook",
        category: "storage",
        status: "pass",
        path: playbookPath,
        message: `twitter-playbook.json is valid (${parsed.value.patterns.length} patterns)`,
      });
    }
  }

  // Playbook snapshots checksum integrity
  checkDirectoryJsonFiles(
    join(homeDir, "playbook-snapshots"),
    "storage.playbook_snapshots",
    "Playbook snapshots",
    (raw) => {
      const verified = verifyPlaybookSnapshot(raw);
      return verified.ok ? null : verified.error ?? "invalid snapshot";
    },
    checks,
  );

  // RL tracking file
  const rlPath = join(homeDir, "twitter-rl.json");
  if (existsSync(rlPath)) {
    const parsed = safeReadJson(rlPath);
    if (!parsed.ok || !Array.isArray(parsed.value)) {
      checks.push({
        id: "storage.twitter_rl",
        category: "storage",
        status: "fail",
        path: rlPath,
        message: parsed.ok
          ? "twitter-rl.json root must be a JSON array"
          : `twitter-rl.json is invalid JSON: ${parsed.error}`,
      });
    } else {
      const bad = parsed.value.filter(
        (item) =>
          !item ||
          typeof item !== "object" ||
          typeof (item as Record<string, unknown>).tweetId !== "string" ||
          typeof (item as Record<string, unknown>).pattern !== "string",
      ).length;
      if (bad > 0) {
        checks.push({
          id: "storage.twitter_rl",
          category: "storage",
          status: "fail",
          path: rlPath,
          message: `twitter-rl.json contains ${bad} malformed record(s)`,
        });
      } else {
        checks.push({
          id: "storage.twitter_rl",
          category: "storage",
          status: "pass",
          path: rlPath,
          message: `twitter-rl.json is valid (${parsed.value.length} tracked tweets)`,
        });
      }
    }
  }

  // Session transcripts JSONL integrity
  const sessionsDir = join(homeDir, "sessions");
  if (existsSync(sessionsDir)) {
    const files = readdirSync(sessionsDir).filter((f) => f.endsWith(".jsonl")).sort();
    const corruptFiles: string[] = [];
    let totalEvents = 0;
    for (const file of files) {
      const parsed = parseSessionJsonl(readFileSync(join(sessionsDir, file), "utf-8"));
      totalEvents += parsed.events.length;
      if (parsed.skippedLines > 0) {
        corruptFiles.push(`${file} (${parsed.skippedLines} invalid line(s))`);
      }
    }
    if (corruptFiles.length > 0) {
      checks.push({
        id: "storage.sessions",
        category: "storage",
        status: "fail",
        path: sessionsDir,
        message: `Corrupt session transcript lines: ${corruptFiles.slice(0, 3).join("; ")}`,
        hint: "Run 'bun run doctor --compact' to quarantine corrupt lines and recover valid events.",
      });
    } else {
      checks.push({
        id: "storage.sessions",
        category: "storage",
        status: "pass",
        path: sessionsDir,
        message: `Session transcripts valid (${files.length} file(s), ${totalEvents} events)`,
      });
    }
  }

  // Optional Python autopilot JSON state files
  const pythonFiles: Array<{ name: string; expectedType: "object" | "array" }> = [
    { name: "x-profile.json", expectedType: "object" },
    { name: "x-account.json", expectedType: "object" },
    { name: "x-signals.json", expectedType: "object" },
    { name: "x-trends.json", expectedType: "object" },
    { name: "tweet-drafts.json", expectedType: "array" },
    { name: "x-post-history.json", expectedType: "array" },
    { name: "x-scheduler-log.json", expectedType: "array" },
  ];
  const badPyFiles: string[] = [];
  let presentPyFiles = 0;
  for (const spec of pythonFiles) {
    const p = join(homeDir, spec.name);
    if (!existsSync(p)) continue;
    presentPyFiles++;
    const parsed = safeReadJson(p);
    if (!parsed.ok) {
      badPyFiles.push(`${spec.name} (invalid JSON)`);
      continue;
    }
    const isArray = Array.isArray(parsed.value);
    const isObject = Boolean(parsed.value && typeof parsed.value === "object" && !isArray);
    if ((spec.expectedType === "array" && !isArray) || (spec.expectedType === "object" && !isObject)) {
      badPyFiles.push(`${spec.name} (expected ${spec.expectedType})`);
    }
  }
  if (presentPyFiles > 0) {
    checks.push({
      id: "storage.python_state",
      category: "storage",
      status: badPyFiles.length > 0 ? "fail" : "pass",
      path: homeDir,
      message:
        badPyFiles.length > 0
          ? `Python state integrity errors: ${badPyFiles.join(", ")}`
          : `Python state files valid (${presentPyFiles} checked)`,
    });
  }

  // Orphaned atomic-write .tmp files
  const orphanTmps: string[] = [];
  const scanDirs = [homeDir, join(homeDir, "agents"), join(homeDir, "tasks"), join(homeDir, "learnings"), join(homeDir, "playbook-snapshots"), join(homeDir, "sessions")];
  for (const dir of scanDirs) {
    if (!existsSync(dir)) continue;
    try {
      for (const entry of readdirSync(dir)) {
        if (entry.endsWith(".tmp")) {
          orphanTmps.push(join(dir, entry));
        }
      }
    } catch {
      // Ignore unreadable subdir
    }
  }
  if (orphanTmps.length > 0) {
    checks.push({
      id: "storage.orphan_tmp",
      category: "storage",
      status: "warn",
      path: homeDir,
      message: `Found ${orphanTmps.length} orphaned .tmp file(s) from interrupted writes`,
      hint: "Run 'bun run doctor --compact' or remove stale .tmp files after verifying target JSON files.",
    });
  }

  // Store size thresholds and quarantine backlog inspection
  const sizeHealth = inspectStoreSizes(homeDir, storageLimits);
  const totalKb = (sizeHealth.totalBytes / 1024).toFixed(1);
  if (sizeHealth.totalStatus === "fail") {
    const offenders = sizeHealth.oversizedFiles
      .slice(0, 3)
      .map((f) => `${f.relativePath} (${(f.bytes / 1024).toFixed(1)} KB)`)
      .join(", ");
    checks.push({
      id: "storage.store_sizes",
      category: "storage",
      status: "fail",
      path: homeDir,
      message: offenders
        ? `Oversized store files detected: ${offenders} (total ${totalKb} KB)`
        : `Total store size exceeds limit (${totalKb} KB across ${sizeHealth.fileCount} files)`,
      hint: "Run 'bun run doctor --compact' to compact JSONL transcripts and reclaim space.",
    });
  } else if (sizeHealth.totalStatus === "warn") {
    const warnList = sizeHealth.warnFiles
      .slice(0, 3)
      .map((f) => `${f.relativePath} (${(f.bytes / 1024).toFixed(1)} KB)`)
      .join(", ");
    checks.push({
      id: "storage.store_sizes",
      category: "storage",
      status: "warn",
      path: homeDir,
      message: warnList
        ? `Large store files approaching limit: ${warnList} (total ${totalKb} KB)`
        : `Total store size approaching limit (${totalKb} KB across ${sizeHealth.fileCount} files)`,
      hint: "Run 'bun run doctor --compact' to compact JSONL transcripts.",
    });
  } else {
    checks.push({
      id: "storage.store_sizes",
      category: "storage",
      status: "pass",
      path: homeDir,
      message: `Store sizes within limits (${sizeHealth.fileCount} file${sizeHealth.fileCount === 1 ? "" : "s"}, ${totalKb} KB total)`,
    });
  }

  if (sizeHealth.quarantineFileCount > 0) {
    checks.push({
      id: "storage.quarantine",
      category: "storage",
      status: "warn",
      path: join(homeDir, "quarantine"),
      message: `Found ${sizeHealth.quarantineRecordCount} quarantined corrupt record(s) across ${sizeHealth.quarantineFileCount} file(s)`,
      hint: "Inspect quarantine JSONL files for recovery and delete once resolved.",
    });
  }
}

function checkEnvironmentReadiness(options: DoctorOptions, homeDir: string, checks: DoctorCheck[]): void {
  const env = options.env ?? process.env;
  const checkBin = options.checkBinary ?? defaultCheckBinary;
  const cwd = options.cwd ?? process.cwd();

  checks.push({
    id: "env.bun",
    category: "environment",
    status: "pass",
    message: `Bun runtime ready (v${Bun.version})`,
  });

  const hasGit = checkBin("git");
  checks.push({
    id: "env.git",
    category: "environment",
    status: hasGit ? "pass" : "warn",
    message: hasGit ? "git binary available" : "git binary not found in PATH",
    ...(hasGit ? {} : { hint: "Install git to use the Git TUI screen." }),
  });

  const hasUv = checkBin("uv");
  const hasPython = checkBin("python3") || checkBin("python");
  checks.push({
    id: "env.python",
    category: "environment",
    status: hasUv || hasPython ? "pass" : "warn",
    message: hasUv
      ? "Python tooling available (uv detected)"
      : hasPython
        ? "Python binary available (uv not found)"
        : "Neither uv nor python found in PATH",
    ...(hasUv || hasPython ? {} : { hint: "Install uv or Python 3.11+ for agents/core pipelines." }),
  });

  const customHome = Boolean(env.MOLTUI_HOME?.trim());
  checks.push({
    id: "env.home_resolution",
    category: "environment",
    status: "pass",
    path: homeDir,
    message: customHome
      ? `Using custom MOLTUI_HOME (${homeDir})`
      : `Using default data directory (${homeDir})`,
  });

  const term = env.TERM?.trim();
  checks.push({
    id: "env.terminal",
    category: "environment",
    status: term && term !== "dumb" ? "pass" : "warn",
    message: term
      ? `TERM=${term}`
      : "TERM is unset (TUI ANSI features may degrade)",
  });

  if (existsSync(join(cwd, "package.json"))) {
    const hasBunLock = existsSync(join(cwd, "bun.lock"));
    const hasPyproject = existsSync(join(cwd, "pyproject.toml"));
    checks.push({
      id: "env.workspace",
      category: "environment",
      status: hasBunLock ? "pass" : "warn",
      path: cwd,
      message: hasPyproject
        ? `Workspace manifests present (package.json, pyproject.toml${hasBunLock ? ", bun.lock" : ""})`
        : `Workspace package.json present${hasBunLock ? " with bun.lock" : " (bun.lock missing)"}`,
    });
  }
}

export function runDoctor(options: DoctorOptions = {}): DoctorReport {
  const homeDir = resolveHomeDir(options);
  const now = options.now ? options.now() : new Date();
  const checkedAt = Number.isFinite(now.getTime()) ? now.toISOString() : new Date(0).toISOString();
  const checks: DoctorCheck[] = [];

  checkConfigSchema(homeDir, checks);
  checkStorageIntegrity(homeDir, checks, options.storageLimits);
  checkEnvironmentReadiness(options, homeDir, checks);

  let pass = 0;
  let warn = 0;
  let fail = 0;
  for (const check of checks) {
    if (check.status === "pass") pass++;
    else if (check.status === "warn") warn++;
    else fail++;
  }

  const status: DoctorReport["status"] =
    fail > 0 ? "unhealthy" : warn > 0 ? "degraded" : "healthy";

  return {
    ok: fail === 0,
    status,
    homeDir,
    checkedAt,
    summary: { pass, warn, fail, total: checks.length },
    checks,
  };
}

export function formatDoctorReport(report: DoctorReport): string {
  const icons: Record<DoctorStatus, string> = {
    pass: "[PASS]",
    warn: "[WARN]",
    fail: "[FAIL]",
  };
  const lines: string[] = [
    `molt-doctor (${report.status.toUpperCase()})`,
    `Home: ${report.homeDir}`,
    `Checked: ${report.checkedAt}`,
    "",
  ];

  const categories: DoctorCategory[] = ["config", "storage", "environment"];
  for (const category of categories) {
    const items = report.checks.filter((c) => c.category === category);
    if (items.length === 0) continue;
    lines.push(`${category.toUpperCase()}`);
    for (const item of items) {
      lines.push(`  ${icons[item.status]} ${item.id}: ${item.message}`);
      if (item.hint) {
        lines.push(`         hint: ${item.hint}`);
      }
    }
    lines.push("");
  }

  lines.push(
    `Summary: ${report.summary.pass} passed, ${report.summary.warn} warnings, ${report.summary.fail} failed (${report.summary.total} total)`,
  );
  return lines.join("\n");
}

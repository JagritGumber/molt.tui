// Offline integrity verification engine for molt-audit.
// Verifies SHA-256 hash-chained audit logs, JSONL cost ledgers, and snapshot bundles
// with zero network calls and strict deterministic exit codes.

import { resolve } from "path";
import {
  getDefaultAuditLogPath,
  verifyAuditLogFile,
  type AuditLogFileVerificationResult,
} from "./audit-chain.ts";
import {
  resolveBundleHomeDir,
  verifySnapshotBundle,
  type BundleVerifyResult,
} from "./bundle.ts";
import {
  aggregateCostLedger,
  evaluateDailySpendCap,
  getDefaultCostLedgerPath,
  loadCostLedger,
  type DailySpendCapDecision,
} from "./cost-ledger.ts";

export type IntegrityCheckKind = "audit_chain" | "cost_ledger" | "bundle";
export type IntegrityCheckStatus = "pass" | "warn" | "fail";

export interface IntegrityCheckItem {
  kind: IntegrityCheckKind;
  target: string;
  required: boolean;
  exists: boolean;
  status: IntegrityCheckStatus;
  summary: string;
  errors: string[];
  warnings: string[];
  details: Record<string, unknown>;
}

export interface IntegrityAuditOptions {
  homeDir?: string;
  auditLogs?: readonly string[];
  costLedgers?: readonly string[];
  bundles?: readonly string[];
  dailyCapUsd?: number;
  day?: string;
  strict?: boolean;
}

export interface IntegrityAuditSummary {
  totalChecks: number;
  passed: number;
  warned: number;
  failed: number;
}

export interface IntegrityAuditReport {
  ok: boolean;
  strict: boolean;
  exitCode: 0 | 1;
  summary: IntegrityAuditSummary;
  checks: IntegrityCheckItem[];
}

export function verifyAuditChainTarget(filePath: string, required: boolean): IntegrityCheckItem {
  const target = resolve(filePath);
  const res: AuditLogFileVerificationResult = verifyAuditLogFile(target, {
    allowMissing: !required,
  });

  if (!res.exists && !required) {
    return {
      kind: "audit_chain",
      target,
      required,
      exists: false,
      status: "warn",
      summary: "Optional workspace audit log not present",
      errors: [],
      warnings: [`Audit log not found: ${target}`],
      details: {
        recordCount: 0,
        corruptLines: [],
        tamperedIndices: [],
        headHash: null,
      },
    };
  }

  const errors = res.issues.map((issue) => `[${issue.code}] ${issue.message}`);
  const status: IntegrityCheckStatus = res.ok ? "pass" : "fail";
  const summary = res.ok
    ? `Verified ${res.recordCount} audit record${res.recordCount === 1 ? "" : "s"}`
    : `Audit chain integrity failed (${res.issues.length} issue${res.issues.length === 1 ? "" : "s"})`;

  return {
    kind: "audit_chain",
    target,
    required,
    exists: res.exists,
    status,
    summary,
    errors,
    warnings: [],
    details: {
      recordCount: res.recordCount,
      corruptLines: res.corruptLines,
      tamperedIndices: res.tamperedIndices,
      hashMismatchIndices: res.hashMismatchIndices,
      brokenLinkIndices: res.brokenLinkIndices,
      firstTamperedIndex: res.firstTamperedIndex,
      genesisHash: res.genesisHash,
      headHash: res.headHash,
    },
  };
}

export function verifyCostLedgerTarget(
  filePath: string,
  required: boolean,
  options: { dailyCapUsd?: number; day?: string } = {},
): IntegrityCheckItem {
  const target = resolve(filePath);
  const loaded = loadCostLedger(target);

  if (!loaded.exists) {
    if (!required) {
      return {
        kind: "cost_ledger",
        target,
        required,
        exists: false,
        status: "warn",
        summary: "Optional workspace cost ledger not present",
        errors: [],
        warnings: [`Cost ledger not found: ${target}`],
        details: {
          entries: 0,
          corruptLines: [],
          totalTokens: 0,
          totalCostUsd: 0,
        },
      };
    }
    return {
      kind: "cost_ledger",
      target,
      required,
      exists: false,
      status: "fail",
      summary: "Cost ledger file not found",
      errors: [`[missing_file] Cost ledger file not found: ${target}`],
      warnings: [],
      details: {
        entries: 0,
        corruptLines: [],
        totalTokens: 0,
        totalCostUsd: 0,
      },
    };
  }

  const agg = aggregateCostLedger(loaded.entries);
  const errors: string[] = [];
  const warnings: string[] = [];

  if (loaded.corruptLines.length > 0) {
    for (const lineNo of loaded.corruptLines) {
      errors.push(`[corrupt_line] Malformed cost ledger JSONL entry at line ${lineNo}`);
    }
  }

  let capDecision: DailySpendCapDecision | null = null;
  if (typeof options.dailyCapUsd === "number" && Number.isFinite(options.dailyCapUsd)) {
    capDecision = evaluateDailySpendCap(loaded.entries, {
      dailyCapUsd: options.dailyCapUsd,
      day: options.day,
    });
    if (capDecision.status === "exceeded") {
      errors.push(`[spend_cap_exceeded] ${capDecision.reason}`);
    } else if (capDecision.status === "warning") {
      warnings.push(`[spend_cap_warning] ${capDecision.reason}`);
    }
  }

  const status: IntegrityCheckStatus =
    errors.length > 0 ? "fail" : warnings.length > 0 ? "warn" : "pass";

  const summary =
    status === "pass"
      ? `Verified ${agg.totalEntries} ledger entr${agg.totalEntries === 1 ? "y" : "ies"} ($${agg.totalCostUsd.toFixed(6)})`
      : status === "warn"
        ? `Ledger valid (${agg.totalEntries} entries) with ${warnings.length} warning${warnings.length === 1 ? "" : "s"}`
        : `Cost ledger verification failed (${errors.length} error${errors.length === 1 ? "" : "s"})`;

  return {
    kind: "cost_ledger",
    target,
    required,
    exists: true,
    status,
    summary,
    errors,
    warnings,
    details: {
      entries: agg.totalEntries,
      totalLines: loaded.totalLines,
      corruptLines: loaded.corruptLines,
      totalTokens: agg.totalTokens,
      totalCostUsd: agg.totalCostUsd,
      ...(capDecision ? { spendCap: capDecision } : {}),
    },
  };
}

export function verifyBundleTarget(targetPath: string): IntegrityCheckItem {
  const target = resolve(targetPath);
  const res: BundleVerifyResult = verifySnapshotBundle(target);
  const errors = res.errors.map((err) => `[${err.code}] ${err.message}`);
  const exists = !res.errors.some((e) => e.code === "invalid_bundle" && e.message.includes("does not exist"));

  const status: IntegrityCheckStatus = res.ok ? "pass" : "fail";
  const summary = res.ok
    ? `Verified ${res.format} bundle (${res.checkedFiles} file${res.checkedFiles === 1 ? "" : "s"})`
    : `Bundle verification failed (${res.errors.length} error${res.errors.length === 1 ? "" : "s"})`;

  return {
    kind: "bundle",
    target,
    required: true,
    exists,
    status,
    summary,
    errors,
    warnings: [],
    details: {
      format: res.format,
      manifestValid: res.manifestValid,
      checkedFiles: res.checkedFiles,
      counts: res.counts,
      createdAt: res.createdAt,
      redacted: res.redacted,
    },
  };
}

export function runIntegrityAudit(options: IntegrityAuditOptions = {}): IntegrityAuditReport {
  const strict = Boolean(options.strict);
  const explicitAuditLogs = options.auditLogs ?? [];
  const explicitCostLedgers = options.costLedgers ?? [];
  const explicitBundles = options.bundles ?? [];
  const hasExplicitTargets =
    explicitAuditLogs.length > 0 ||
    explicitCostLedgers.length > 0 ||
    explicitBundles.length > 0;

  const checks: IntegrityCheckItem[] = [];

  // Check workspace home defaults when --home is explicitly given or no explicit target was provided.
  if (options.homeDir !== undefined || !hasExplicitTargets) {
    const resolvedHome = resolveBundleHomeDir(options.homeDir);
    checks.push(verifyAuditChainTarget(getDefaultAuditLogPath(resolvedHome), false));
    checks.push(
      verifyCostLedgerTarget(getDefaultCostLedgerPath(resolvedHome), false, {
        dailyCapUsd: options.dailyCapUsd,
        day: options.day,
      }),
    );
  }

  for (const auditPath of explicitAuditLogs) {
    checks.push(verifyAuditChainTarget(auditPath, true));
  }

  for (const ledgerPath of explicitCostLedgers) {
    checks.push(
      verifyCostLedgerTarget(ledgerPath, true, {
        dailyCapUsd: options.dailyCapUsd,
        day: options.day,
      }),
    );
  }

  for (const bundlePath of explicitBundles) {
    checks.push(verifyBundleTarget(bundlePath));
  }

  let passed = 0;
  let warned = 0;
  let failed = 0;
  for (const check of checks) {
    if (check.status === "pass") passed += 1;
    else if (check.status === "warn") warned += 1;
    else failed += 1;
  }

  const ok = failed === 0 && (!strict || warned === 0);

  return {
    ok,
    strict,
    exitCode: ok ? 0 : 1,
    summary: {
      totalChecks: checks.length,
      passed,
      warned,
      failed,
    },
    checks,
  };
}

export function formatIntegrityAuditText(report: IntegrityAuditReport): string {
  const badge = report.ok ? "PASS" : "FAIL";
  const strictLabel = report.strict ? " (strict)" : "";
  const lines: string[] = [
    `Molt.tui Offline Integrity Audit [${badge}]${strictLabel}`,
    `Checks: ${report.summary.totalChecks} total | ${report.summary.passed} pass | ${report.summary.warned} warn | ${report.summary.failed} fail`,
    "",
  ];

  for (const check of report.checks) {
    const tag = check.status.toUpperCase();
    lines.push(`[${tag}] ${check.kind}: ${check.target}`);
    lines.push(`  ${check.summary}`);
    for (const warning of check.warnings) {
      lines.push(`  ! ${warning}`);
    }
    for (const err of check.errors) {
      lines.push(`  x ${err}`);
    }
  }

  return lines.join("\n");
}

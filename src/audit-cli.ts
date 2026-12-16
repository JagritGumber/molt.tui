#!/usr/bin/env bun
// Offline integrity verification CLI (molt-audit): verifies hash-chained audit logs,
// JSONL cost ledgers, and snapshot bundles cleanly offline with --json and strict exit codes.
//
// Usage:
//   bun run audit [options]

import {
  formatIntegrityAuditText,
  runIntegrityAudit,
  type IntegrityAuditOptions,
} from "./utils/audit-verify.ts";

const USAGE = `molt-audit - offline integrity verification CLI for Molt.tui (zero network calls)

Usage:
  bun run audit [options]

Options:
  --home <dir>           Verify workspace audit-chain.jsonl and cost-ledger.jsonl under <dir>
  --audit-log <path>     Verify a specific SHA-256 hash-chained audit log JSONL file (repeatable)
  --cost-ledger <path>   Verify a specific JSONL cost ledger file (repeatable)
  --bundle <path>        Verify a specific snapshot bundle JSON archive or directory (repeatable)
  --daily-cap <usd>      Enforce a daily USD spend cap against checked cost ledgers
  --day <YYYY-MM-DD>     UTC day to evaluate when --daily-cap is specified
  --strict               Exit with code 1 if any warning or error is present
  --json                 Output structured JSON report
  -h, --help             Show this help message

Exit codes:
  0  All integrity checks passed
  1  Integrity verification failed (or warnings present under --strict)
  2  CLI argument or usage error`;

const SINGLE_VALUE_FLAGS = new Set(["home", "daily-cap", "day"]);
const MULTI_VALUE_FLAGS = new Set(["audit-log", "cost-ledger", "bundle"]);
const BOOL_FLAGS = new Set(["strict", "json"]);
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

interface ParsedCliArgs {
  singles: Map<string, string>;
  multis: Map<string, string[]>;
  booleans: Set<string>;
}

function parseArgs(argv: string[]): ParsedCliArgs {
  const singles = new Map<string, string>();
  const multis = new Map<string, string[]>();
  const booleans = new Set<string>();

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === "-h" || token === "--help" || token === "help") {
      console.log(USAGE);
      process.exit(0);
    }
    if (!token.startsWith("--")) {
      console.error(`Unexpected positional argument: ${token}. Run with --help for usage.`);
      process.exit(2);
    }

    const flag = token.slice(2);
    if (BOOL_FLAGS.has(flag)) {
      booleans.add(flag);
      continue;
    }

    const isSingle = SINGLE_VALUE_FLAGS.has(flag);
    const isMulti = MULTI_VALUE_FLAGS.has(flag);
    if (!isSingle && !isMulti) {
      console.error(`Unknown flag: --${flag}. Run with --help for usage.`);
      process.exit(2);
    }

    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) {
      console.error(`Flag --${flag} requires a value`);
      process.exit(2);
    }
    i += 1;

    if (isSingle) {
      singles.set(flag, next);
    } else {
      const existing = multis.get(flag);
      if (existing) existing.push(next);
      else multis.set(flag, [next]);
    }
  }

  return { singles, multis, booleans };
}

function parseDailyCap(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    console.error(`Invalid --daily-cap value: ${raw}. Expected a non-negative number.`);
    process.exit(2);
  }
  return parsed;
}

function main(): void {
  const parsed = parseArgs(process.argv.slice(2));
  const asJson = parsed.booleans.has("json");

  const day = parsed.singles.get("day");
  if (day !== undefined && !DAY_RE.test(day.trim())) {
    const message = `Invalid --day value: ${day}. Expected YYYY-MM-DD.`;
    if (asJson) {
      console.error(JSON.stringify({ ok: false, exitCode: 2, error: message }, null, 2));
    } else {
      console.error(message);
    }
    process.exit(2);
  }

  const dailyCapUsd = parseDailyCap(parsed.singles.get("daily-cap"));

  try {
    const options: IntegrityAuditOptions = {
      homeDir: parsed.singles.get("home"),
      auditLogs: parsed.multis.get("audit-log") ?? [],
      costLedgers: parsed.multis.get("cost-ledger") ?? [],
      bundles: parsed.multis.get("bundle") ?? [],
      dailyCapUsd,
      day: day?.trim(),
      strict: parsed.booleans.has("strict"),
    };

    const report = runIntegrityAudit(options);
    if (asJson) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(formatIntegrityAuditText(report));
    }
    process.exit(report.exitCode);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (asJson) {
      console.error(JSON.stringify({ ok: false, exitCode: 2, error: message }, null, 2));
    } else {
      console.error(message);
    }
    process.exit(2);
  }
}

main();

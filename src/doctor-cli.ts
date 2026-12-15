#!/usr/bin/env bun
// Offline diagnostic and store maintenance CLI for Molt.tui
// Usage:
//   bun run doctor [--json] [--strict] [--compact] [--dry-run] [--max-records <n>] [--max-bytes <n>] [--home <dir>] [--help]

import { homedir } from "os";
import { join } from "path";
import { formatDoctorReport, runDoctor } from "./utils/doctor.ts";
import { compactHomeStores, type HomeCompactionReport } from "./utils/store-maintenance.ts";

const USAGE = `molt-doctor - offline diagnostics and store compaction for Molt.tui (zero network calls)

Usage:
  bun run doctor [options]

Options:
  --json               Output structured JSON report
  --strict             Exit with code 1 if any warnings or failures are found
  --compact            Compact session JSONL stores, quarantine corrupt lines, and clean orphan .tmp files
  --dry-run            Preview --compact actions without modifying disk
  --max-records <n>    Keep at most N newest records per JSONL store during --compact
  --max-bytes <n>      Keep at most N bytes per JSONL store during --compact
  --home <dir>         Inspect or compact a specific MOLTUI_HOME directory
  -h, --help           Show this help message`;

function parsePositiveIntFlag(flag: string, raw: string | undefined): number {
  if (!raw || !/^\d+$/.test(raw)) {
    console.error(`Flag ${flag} requires a non-negative integer`);
    process.exit(1);
  }
  return Number.parseInt(raw, 10);
}

function formatCompactionSummary(report: HomeCompactionReport): string {
  const mode = report.dryRun ? "DRY RUN" : "APPLIED";
  const lines = [
    `molt-doctor compaction (${mode})`,
    `Home: ${report.homeDir}`,
    `Sessions scanned: ${report.filesProcessed}, modified: ${report.filesModified}`,
    `Bytes reclaimed: ${report.totalSavedBytes}, quarantined lines: ${report.totalQuarantinedRecords}, orphan .tmp removed: ${report.removedOrphanTmps.length}`,
    "",
  ];
  return lines.join("\n");
}

function main(): void {
  const args = process.argv.slice(2);
  let asJson = false;
  let strict = false;
  let compact = false;
  let dryRun = false;
  let maxRecords: number | undefined;
  let maxBytes: number | undefined;
  let homeDir: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "-h" || token === "--help" || token === "help") {
      console.log(USAGE);
      process.exit(0);
    }
    if (token === "--json") {
      asJson = true;
      continue;
    }
    if (token === "--strict") {
      strict = true;
      continue;
    }
    if (token === "--compact") {
      compact = true;
      continue;
    }
    if (token === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (token === "--max-records") {
      maxRecords = parsePositiveIntFlag("--max-records", args[i + 1]);
      i++;
      continue;
    }
    if (token === "--max-bytes") {
      maxBytes = parsePositiveIntFlag("--max-bytes", args[i + 1]);
      i++;
      continue;
    }
    if (token === "--home") {
      const next = args[i + 1];
      if (!next || next.startsWith("--")) {
        console.error("Flag --home requires a directory path");
        process.exit(1);
      }
      homeDir = next;
      i++;
      continue;
    }
    console.error(`Unknown argument: ${token}. Run with --help for usage.`);
    process.exit(1);
  }

  const resolvedHome = homeDir?.trim() || process.env.MOLTUI_HOME?.trim() || join(homedir(), ".moltui");
  let compaction: HomeCompactionReport | undefined;

  if (compact) {
    compaction = compactHomeStores(resolvedHome, {
      dryRun,
      maxRecordsPerSession: maxRecords,
      maxBytesPerSession: maxBytes,
    });
  }

  const report = runDoctor({ homeDir: resolvedHome });
  if (asJson) {
    if (compaction) {
      console.log(JSON.stringify({ compaction, report }, null, 2));
    } else {
      console.log(JSON.stringify(report, null, 2));
    }
  } else {
    if (compaction) {
      console.log(formatCompactionSummary(compaction));
    }
    console.log(formatDoctorReport(report));
  }

  const passed = strict ? report.summary.fail === 0 && report.summary.warn === 0 : report.ok;
  process.exit(passed ? 0 : 1);
}

main();

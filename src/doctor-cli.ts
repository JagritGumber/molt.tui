#!/usr/bin/env bun
// Offline diagnostic CLI for Molt.tui
// Usage:
//   bun run doctor [--json] [--strict] [--home <dir>] [--help]

import { formatDoctorReport, runDoctor } from "./utils/doctor.ts";

const USAGE = `molt-doctor - offline diagnostics for Molt.tui (zero network calls)

Usage:
  bun run doctor [options]

Options:
  --json          Output structured JSON report
  --strict        Exit with code 1 if any warnings or failures are found
  --home <dir>    Inspect a specific MOLTUI_HOME directory
  -h, --help      Show this help message`;

function main(): void {
  const args = process.argv.slice(2);
  let asJson = false;
  let strict = false;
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

  const report = runDoctor({ homeDir });
  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatDoctorReport(report));
  }

  const passed = strict ? report.summary.fail === 0 && report.summary.warn === 0 : report.ok;
  process.exit(passed ? 0 : 1);
}

main();

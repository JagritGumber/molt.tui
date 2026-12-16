#!/usr/bin/env bun
// Offline daily digest CLI (molt-digest): summarizes local tasks, approval queue,
// redacted session transcripts, and RL topic metrics into deterministic Markdown or JSON.
//
// Usage:
//   bun run digest [--home <dir>] [--agent <name>] [--date YYYY-MM-DD] [--days <n>]
//                  [--format markdown|json] [--json] [--out <path>] [--now <iso>]

import {
  collectDailyDigest,
  formatDailyDigestMarkdown,
  writeDigestFile,
} from "./utils/digest.ts";

const USAGE = `molt-digest - offline daily digest CLI for Molt.tui (zero network calls)

Usage:
  bun run digest [options]

Options:
  --home <dir>            Read local stores from a specific MOLTUI_HOME directory
  --agent <name>          Filter approval queue and transcript metrics by agent/actor
  --date <YYYY-MM-DD>     UTC digest end date (default: current date or --now)
  --days <n>              Lookback window in days (default: 1)
  --format <fmt>          Output format: markdown | json (default: markdown)
  --json                  Shorthand for --format json
  --out <path>            Write digest atomically to a file instead of stdout
  --now <iso>             Override current UTC timestamp for deterministic runs
  -h, --help              Show this help message`;

const VALUE_FLAGS = new Set(["home", "agent", "date", "days", "format", "out", "now"]);
const BOOL_FLAGS = new Set(["json"]);
const VALID_FORMATS = new Set(["markdown", "json"]);

interface ParsedCli {
  values: Map<string, string>;
  booleans: Set<string>;
}

function parseArgs(argv: string[]): ParsedCli {
  const values = new Map<string, string>();
  const booleans = new Set<string>();

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === "-h" || token === "--help" || token === "help") {
      console.log(USAGE);
      process.exit(0);
    }
    if (!token.startsWith("--")) {
      console.error(`Unknown argument: ${token}. Run with --help for usage.`);
      process.exit(1);
    }
    const flag = token.slice(2);
    if (BOOL_FLAGS.has(flag)) {
      booleans.add(flag);
      continue;
    }
    if (!VALUE_FLAGS.has(flag)) {
      console.error(`Unknown flag: --${flag}. Run with --help for usage.`);
      process.exit(1);
    }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) {
      console.error(`Flag --${flag} requires a value`);
      process.exit(1);
    }
    values.set(flag, next);
    i += 1;
  }

  return { values, booleans };
}

function main(): void {
  const parsed = parseArgs(process.argv.slice(2));
  const rawFormat = parsed.booleans.has("json")
    ? "json"
    : (parsed.values.get("format") ?? "markdown").trim().toLowerCase();

  if (!VALID_FORMATS.has(rawFormat)) {
    console.error(`Invalid --format: ${rawFormat}. Use markdown or json.`);
    process.exit(1);
  }

  let days: number | undefined;
  const rawDays = parsed.values.get("days");
  if (rawDays !== undefined) {
    const num = Number(rawDays);
    if (!Number.isInteger(num) || num < 1) {
      console.error(`Invalid --days value: ${rawDays}. Must be a positive integer.`);
      process.exit(1);
    }
    days = num;
  }

  try {
    const report = collectDailyDigest({
      homeDir: parsed.values.get("home"),
      agent: parsed.values.get("agent"),
      date: parsed.values.get("date"),
      days,
      now: parsed.values.get("now"),
    });

    const output =
      rawFormat === "json"
        ? JSON.stringify(report, null, 2)
        : formatDailyDigestMarkdown(report);

    const outPath = parsed.values.get("out");
    if (outPath) {
      writeDigestFile(outPath, output);
      if (rawFormat === "json") {
        console.log(JSON.stringify({ ok: true, outPath, format: rawFormat }, null, 2));
      } else {
        console.log(`Wrote daily digest (${rawFormat}) to ${outPath}`);
      }
    } else {
      console.log(output);
    }
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}

main();

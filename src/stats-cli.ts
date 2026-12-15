#!/usr/bin/env bun
// Offline workspace stats/summary CLI aggregating task throughput, session error rates,
// guardrail blocks, and RL arm performance from local MOLTUI_HOME stores.
//
// Usage:
//   bun run stats [--home <dir>] [--agent <name>] [--format text|markdown|json] [--json] [--now <iso>]

import {
  collectWorkspaceStats,
  formatWorkspaceStatsMarkdown,
  formatWorkspaceStatsText,
} from "./utils/stats.ts";

const USAGE = `molt-stats - offline workspace stats and summary CLI for Molt.tui (zero network calls)

Usage:
  bun run stats [options]

Options:
  --home <dir>            Read local stores from a specific MOLTUI_HOME directory
  --agent <name>          Filter session and guardrail metrics by actor name
  --format <fmt>          Output format: text | markdown | json (default: text)
  --json                  Shorthand for --format json
  --now <iso>             Override current UTC timestamp for deterministic summaries
  -h, --help              Show this help message`;

const VALUE_FLAGS = new Set(["home", "agent", "format", "now"]);
const BOOL_FLAGS = new Set(["json"]);
const VALID_FORMATS = new Set(["text", "markdown", "json"]);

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
    : (parsed.values.get("format") ?? "text").trim().toLowerCase();

  if (!VALID_FORMATS.has(rawFormat)) {
    console.error(`Invalid --format: ${rawFormat}. Use text, markdown, or json.`);
    process.exit(1);
  }

  try {
    const summary = collectWorkspaceStats({
      homeDir: parsed.values.get("home"),
      agent: parsed.values.get("agent"),
      now: parsed.values.get("now"),
    });

    if (rawFormat === "json") {
      console.log(JSON.stringify(summary, null, 2));
    } else if (rawFormat === "markdown") {
      console.log(formatWorkspaceStatsMarkdown(summary));
    } else {
      console.log(formatWorkspaceStatsText(summary));
    }
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}

main();

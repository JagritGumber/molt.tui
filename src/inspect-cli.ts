#!/usr/bin/env bun
// Offline inspect and export CLI for session transcripts and playbook snapshots.
// Zero network calls; redacts secrets by default.
//
// Usage:
//   bun run inspect sessions [--session <id>] [--agent <name>] [--status <status>] [--limit <n>] [--json] [--home <dir>]
//   bun run inspect snapshots [--agent <id>] [--status <valid|invalid|all>] [--limit <n>] [--json] [--home <dir>]
//   bun run inspect export sessions [--session <id>] [--agent <name>] [--status <status>] [--limit <n>] [--format <jsonl|markdown|json>] [--out <path>] [--no-redact] [--home <dir>]
//   bun run inspect export snapshots [--agent <id>] [--status <valid|invalid|all>] [--limit <n>] [--format <json|markdown>] [--out <path>] [--home <dir>]

import {
  atomicWriteExport,
  exportInspectedSessions,
  exportInspectedSnapshots,
  formatSessionsInspectText,
  formatSnapshotsInspectText,
  inspectSessions,
  inspectSnapshots,
} from "./utils/inspect.ts";

const USAGE = `molt-inspect - offline inspect and export CLI for Molt.tui (zero network calls)

Usage:
  bun run inspect sessions [options]
  bun run inspect snapshots [options]
  bun run inspect export sessions [options]
  bun run inspect export snapshots [options]

Options:
  --session <id>        Inspect or export a single session transcript ID
  --agent <name>        Filter sessions by actor or snapshots by captured agent ID
  --status <status>     Filter sessions (all|ok|error|corrupt|<event_kind>) or snapshots (all|valid|invalid)
  --limit <n>           Maximum number of items (or events for --session) to return
  --format <fmt>        Export format: sessions (jsonl|markdown|json), snapshots (json|markdown)
  --out <path>          Write export output atomically to a file instead of stdout
  --json                Output inspect results as JSON
  --no-redact           Disable default secret redaction on session transcript export
  --home <dir>          Inspect a specific MOLTUI_HOME directory
  -h, --help            Show this help message`;

const VALUE_FLAGS = new Set(["session", "agent", "status", "limit", "format", "out", "home"]);
const BOOL_FLAGS = new Set(["json", "no-redact"]);

interface ParsedCli {
  positional: string[];
  values: Map<string, string>;
  booleans: Set<string>;
}

function parseFlags(tokens: string[]): ParsedCli {
  const positional: string[] = [];
  const values = new Map<string, string>();
  const booleans = new Set<string>();

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (!token.startsWith("-")) {
      positional.push(token);
      continue;
    }
    if (token === "-h" || token === "--help") {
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
    const next = tokens[i + 1];
    if (next === undefined || next.startsWith("--")) {
      console.error(`Flag --${flag} requires a value`);
      process.exit(1);
    }
    values.set(flag, next);
    i++;
  }

  return { positional, values, booleans };
}

function parseLimit(raw?: string): number | undefined {
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw)) {
    console.error(`Invalid --limit value: ${raw}. Must be a positive integer.`);
    process.exit(1);
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    console.error(`Invalid --limit value: ${raw}. Must be a positive integer.`);
    process.exit(1);
  }
  return n;
}

function main(): void {
  const args = process.argv.slice(2);
  if (args.length === 0 || args[0] === "help" || args[0] === "--help" || args[0] === "-h") {
    console.log(USAGE);
    process.exit(0);
  }

  let mode: "inspect" | "export" = "inspect";
  let rest = args;
  if (args[0] === "inspect") {
    mode = "inspect";
    rest = args.slice(1);
  } else if (args[0] === "export") {
    mode = "export";
    rest = args.slice(1);
  }

  const target = rest[0];
  if (!target || target === "--help" || target === "-h" || target === "help") {
    console.log(USAGE);
    process.exit(0);
  }
  if (target !== "sessions" && target !== "snapshots") {
    console.error(`Unknown subcommand: ${target}. Expected 'sessions' or 'snapshots'.`);
    process.exit(1);
  }

  const parsed = parseFlags(rest.slice(1));
  const homeDir = parsed.values.get("home");
  const agent = parsed.values.get("agent");
  const status = parsed.values.get("status");
  const limit = parseLimit(parsed.values.get("limit"));
  const sessionId = parsed.values.get("session") ?? parsed.positional[0];
  const outPath = parsed.values.get("out");
  const redact = !parsed.booleans.has("no-redact");

  try {
    if (target === "sessions") {
      const result = inspectSessions({ homeDir, sessionId, agent, status, limit, redact });
      if (mode === "inspect") {
        if (parsed.booleans.has("json")) {
          console.log(JSON.stringify(result, null, 2));
        } else {
          console.log(formatSessionsInspectText(result));
        }
        process.exit(0);
      }

      const rawFmt = (parsed.values.get("format") ?? "jsonl").toLowerCase();
      if (rawFmt !== "jsonl" && rawFmt !== "markdown" && rawFmt !== "json") {
        console.error(`Invalid --format for sessions export: ${rawFmt}. Use: jsonl, markdown, json`);
        process.exit(1);
      }
      const content = exportInspectedSessions(result, rawFmt, { redact });
      if (outPath) {
        atomicWriteExport(outPath, content);
        console.log(`Exported ${result.returnedSessions} session(s) (${rawFmt}) to ${outPath}`);
      } else {
        process.stdout.write(content);
      }
      process.exit(0);
    }

    const result = inspectSnapshots({ homeDir, agent, status, limit });
    if (mode === "inspect") {
      if (parsed.booleans.has("json")) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(formatSnapshotsInspectText(result));
      }
      process.exit(0);
    }

    const rawFmt = (parsed.values.get("format") ?? "json").toLowerCase();
    if (rawFmt !== "json" && rawFmt !== "markdown") {
      console.error(`Invalid --format for snapshots export: ${rawFmt}. Use: json, markdown`);
      process.exit(1);
    }
    const content = exportInspectedSnapshots(result, rawFmt);
    if (outPath) {
      atomicWriteExport(outPath, content);
      console.log(`Exported ${result.returnedSnapshots} snapshot(s) (${rawFmt}) to ${outPath}`);
    } else {
      process.stdout.write(content);
    }
    process.exit(0);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}

main();

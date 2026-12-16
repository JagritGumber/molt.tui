#!/usr/bin/env bun
// Offline dead-letter queue inspector and replay CLI (molt-dlq).
// List, filter, summarize, dry-run replay, and prune quarantined retry-queue items
// cleanly offline with zero network calls.
//
// Usage:
//   bun run dlq [list|summary|replay|prune] [options]

import {
  formatDlqListText,
  formatDlqPruneText,
  formatDlqReplayText,
  formatDlqSummaryText,
  parseStatusFilter,
  runDlqList,
  runDlqPrune,
  runDlqReplay,
  runDlqSummary,
  type DlqCommand,
} from "./utils/dlq.ts";

const USAGE = `molt-dlq - offline dead-letter queue inspector and replay CLI for Molt.tui (zero network calls)

Usage:
  bun run dlq [list|summary|replay|prune] [options]

Commands:
  list      List and filter queue items (defaults to status=dead_letter)
  summary   Show queue counts, error-code breakdown, and corrupt-line audit
  replay    Replay matching dead-letter items back to pending (supports --dry-run)
  prune     Remove matching quarantined or completed items (supports --dry-run)

Options:
  --home <dir>              Workspace home containing retry-queue.jsonl (default: $MOLTUI_HOME or ~/.moltui)
  --file <path>             Explicit path to a retry-queue.jsonl file (alias: --queue)
  --queue <path>            Alias for --file
  --status <status>         Filter status: all, pending, retry, dead_letter, succeeded
  --id <id>                 Filter by item ID (repeatable)
  --kind <kind>             Filter by item kind (e.g. post, reply, webhook)
  --platform <name>         Filter by platform (e.g. x, moltbook, bluesky)
  --agent <name>            Filter by agent name
  --error-code <code>       Filter by last error code (e.g. HTTP_429, HTTP_503)
  --tag <tag>               Filter by required tag (repeatable)
  --search <text>           Case-insensitive substring search across id, error, and payload
  --limit <n>               Maximum items to return or replay
  --dry-run                 Preview replay or prune changes without modifying disk
  --max-attempts <n>        Override maxAttempts when replaying items
  --keep-attempts           Preserve existing attempt count on replay instead of resetting to 0
  --clear-errors            Clear historical error entries on replay
  --schedule-at <iso>       Schedule replayed items at a specific UTC ISO-8601 timestamp
  --older-than-hours <n>    Prune items older than N hours relative to --now
  --before <iso>            Prune items quarantined/updated at or before UTC ISO-8601 timestamp
  --now <iso>               Reference UTC ISO-8601 timestamp for deterministic runs
  --format <fmt>            Output format: text or json (default: text)
  --json                    Shorthand for --format json
  --strict                  Exit with code 1 if dead-letter backlog or corrupt lines exist
  -h, --help                Show this help message

Exit codes:
  0  Command completed cleanly
  1  Strict check failed (dead-letter items or corrupt lines present under --strict)
  2  CLI argument, parse, or I/O error`;

const COMMANDS = new Set<DlqCommand>(["list", "summary", "replay", "prune"]);
const SINGLE_FLAGS = new Set([
  "home",
  "file",
  "queue",
  "status",
  "kind",
  "platform",
  "agent",
  "error-code",
  "search",
  "limit",
  "max-attempts",
  "schedule-at",
  "older-than-hours",
  "before",
  "now",
  "format",
]);
const MULTI_FLAGS = new Set(["id", "tag"]);
const BOOL_FLAGS = new Set(["json", "dry-run", "keep-attempts", "clear-errors", "strict"]);

interface ParsedArgs {
  command: DlqCommand;
  singles: Map<string, string>;
  multis: Map<string, string[]>;
  booleans: Set<string>;
}

function parseCliArgs(argv: string[]): ParsedArgs {
  const singles = new Map<string, string>();
  const multis = new Map<string, string[]>();
  const booleans = new Set<string>();
  let command: DlqCommand = "list";
  let sawCommand = false;

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === "-h" || token === "--help" || token === "help") {
      console.log(USAGE);
      process.exit(0);
    }

    if (!token.startsWith("--")) {
      if (!sawCommand && COMMANDS.has(token as DlqCommand)) {
        command = token as DlqCommand;
        sawCommand = true;
        continue;
      }
      console.error(`Unexpected positional argument: ${token}. Run with --help for usage.`);
      process.exit(2);
    }

    const flag = token.slice(2);
    if (BOOL_FLAGS.has(flag)) {
      booleans.add(flag);
      continue;
    }

    const isSingle = SINGLE_FLAGS.has(flag);
    const isMulti = MULTI_FLAGS.has(flag);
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

  return { command, singles, multis, booleans };
}

function parseIntFlag(
  raw: string | undefined,
  flagName: string,
  min: number,
  max: number,
): number | undefined {
  if (raw === undefined) return undefined;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`Invalid --${flagName} value: ${raw}. Expected an integer in [${min}, ${max}].`);
  }
  return parsed;
}

function parseFloatFlag(
  raw: string | undefined,
  flagName: string,
  min: number,
): number | undefined {
  if (raw === undefined) return undefined;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < min) {
    throw new Error(`Invalid --${flagName} value: ${raw}. Expected a number >= ${min}.`);
  }
  return parsed;
}

function main(): void {
  const parsed = parseCliArgs(process.argv.slice(2));
  const rawFormat = parsed.booleans.has("json")
    ? "json"
    : (parsed.singles.get("format") ?? "text").trim().toLowerCase();

  if (rawFormat !== "text" && rawFormat !== "json") {
    console.error(`Invalid --format value: ${rawFormat}. Expected text or json.`);
    process.exit(2);
  }

  try {
    const baseFilter = {
      homeDir: parsed.singles.get("home"),
      filePath: parsed.singles.get("file") ?? parsed.singles.get("queue"),
      ids: parsed.multis.get("id"),
      kind: parsed.singles.get("kind"),
      platform: parsed.singles.get("platform"),
      agent: parsed.singles.get("agent"),
      errorCode: parsed.singles.get("error-code"),
      tags: parsed.multis.get("tag"),
      search: parsed.singles.get("search"),
      limit: parseIntFlag(parsed.singles.get("limit"), "limit", 0, 100_000),
      nowIso: parsed.singles.get("now"),
    };

    const strict = parsed.booleans.has("strict");

    if (parsed.command === "summary") {
      const report = runDlqSummary(baseFilter);
      const rendered =
        rawFormat === "json" ? JSON.stringify(report, null, 2) + "\n" : formatDlqSummaryText(report);
      process.stdout.write(rendered);
      process.exit(strict && !report.ok ? 1 : 0);
    }

    if (parsed.command === "replay") {
      const report = runDlqReplay({
        ...baseFilter,
        dryRun: parsed.booleans.has("dry-run"),
        resetAttempts: !parsed.booleans.has("keep-attempts"),
        maxAttempts: parseIntFlag(parsed.singles.get("max-attempts"), "max-attempts", 1, 100),
        clearErrors: parsed.booleans.has("clear-errors"),
        scheduleAtIso: parsed.singles.get("schedule-at"),
      });
      const rendered =
        rawFormat === "json" ? JSON.stringify(report, null, 2) + "\n" : formatDlqReplayText(report);
      process.stdout.write(rendered);
      process.exit(strict && !report.ok ? 1 : 0);
    }

    if (parsed.command === "prune") {
      const report = runDlqPrune({
        ...baseFilter,
        status: parseStatusFilter(parsed.singles.get("status"), "dead_letter"),
        dryRun: parsed.booleans.has("dry-run"),
        olderThanHours: parseFloatFlag(
          parsed.singles.get("older-than-hours"),
          "older-than-hours",
          0,
        ),
        beforeIso: parsed.singles.get("before"),
      });
      const rendered =
        rawFormat === "json" ? JSON.stringify(report, null, 2) + "\n" : formatDlqPruneText(report);
      process.stdout.write(rendered);
      process.exit(strict && !report.ok ? 1 : 0);
    }

    // Default: list
    const report = runDlqList({
      ...baseFilter,
      status: parseStatusFilter(parsed.singles.get("status"), "dead_letter"),
    });
    const rendered =
      rawFormat === "json" ? JSON.stringify(report, null, 2) + "\n" : formatDlqListText(report);
    process.stdout.write(rendered);
    process.exit(strict && !report.ok ? 1 : 0);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (rawFormat === "json") {
      console.error(JSON.stringify({ ok: false, exitCode: 2, error: message }, null, 2));
    } else {
      console.error(message);
    }
    process.exit(2);
  }
}

main();

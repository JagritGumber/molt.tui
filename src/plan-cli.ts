#!/usr/bin/env bun
// Offline multi-day posting-plan CLI (molt-plan): schedules approved queue items across
// posting cadence and quiet-hours windows into deterministic Markdown, text, or JSON.
//
// Usage:
//   bun run plan [options]

import {
  buildPostingPlan,
  formatPostingPlanMarkdown,
  formatPostingPlanText,
  parseTimeWindowSpec,
  writePlanOutputAtomic,
  type BuildPostingPlanOptions,
} from "./utils/posting-plan.ts";

const USAGE = `molt-plan - offline multi-day posting-plan CLI for Molt.tui (zero network calls)

Usage:
  bun run plan [options]

Options:
  --home <dir>              Workspace home containing approval-queue.json (default: $MOLTUI_HOME or ~/.moltui)
  --queue <path>            Explicit path to an approval-queue.json file
  --history <path>          Optional JSON file of recent posted timestamps for cooldown/rate-limit awareness
  --days <n>                Planning horizon in days (1-30, default: 3)
  --start <iso>             Planning start timestamp in UTC ISO-8601 (alias: --now)
  --now <iso>               Alias for --start
  --platform <name>         Filter approved drafts to a single platform (e.g. x, moltbook, bluesky)
  --agent <name>            Filter approved drafts to a single agent
  --tag <tag>               Filter approved drafts by required tag (repeatable)
  --timezone <iana>         Override schedule IANA timezone (e.g. America/New_York, UTC)
  --utc-offset <minutes>    Override fixed UTC offset in minutes (e.g. -300, 0, 330)
  --min-interval <minutes>  Override minimum cooldown minutes between consecutive posts
  --daily-cap <n>           Override rolling 24-hour maximum posts per platform
  --quiet <HH:MM-HH:MM>     Override quiet-hours window (repeatable, e.g. 23:00-07:00)
  --window <HH:MM-HH:MM>    Override allowed posting window (repeatable, e.g. 08:00-22:00)
  --format <fmt>            Output format: markdown, json, or text (default: markdown)
  --json                    Shorthand for --format json
  --out <path>              Write rendered plan atomically to a file
  --strict                  Exit with code 1 if any approved drafts could not be scheduled
  -h, --help                Show this help message

Exit codes:
  0  Plan generated cleanly (all eligible drafts scheduled, or --strict not set)
  1  Unscheduled approved drafts present under --strict
  2  CLI argument, parse, or input-file error`;

const SINGLE_FLAGS = new Set([
  "home",
  "queue",
  "history",
  "days",
  "start",
  "now",
  "platform",
  "agent",
  "timezone",
  "utc-offset",
  "min-interval",
  "daily-cap",
  "format",
  "out",
]);
const MULTI_FLAGS = new Set(["tag", "quiet", "window"]);
const BOOL_FLAGS = new Set(["json", "strict"]);

interface ParsedArgs {
  singles: Map<string, string>;
  multis: Map<string, string[]>;
  booleans: Set<string>;
}

function parseCliArgs(argv: string[]): ParsedArgs {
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

    const isSingle = SINGLE_FLAGS.has(flag);
    const isMulti = MULTI_FLAGS.has(flag);
    if (!isSingle && !isMulti) {
      console.error(`Unknown flag: --${flag}. Run with --help for usage.`);
      process.exit(2);
    }

    const next = argv[i + 1];
    if (next === undefined || (next.startsWith("--") && flag !== "utc-offset")) {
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

function main(): void {
  const parsed = parseCliArgs(process.argv.slice(2));
  const rawFormat = parsed.booleans.has("json")
    ? "json"
    : (parsed.singles.get("format") ?? "markdown").trim().toLowerCase();

  if (rawFormat !== "markdown" && rawFormat !== "json" && rawFormat !== "text") {
    console.error(`Invalid --format value: ${rawFormat}. Expected markdown, json, or text.`);
    process.exit(2);
  }

  try {
    const quietSpecs = parsed.multis.get("quiet");
    const windowSpecs = parsed.multis.get("window");

    const options: BuildPostingPlanOptions = {
      homeDir: parsed.singles.get("home"),
      queuePath: parsed.singles.get("queue"),
      historyPath: parsed.singles.get("history"),
      days: parseIntFlag(parsed.singles.get("days"), "days", 1, 30),
      startIso: parsed.singles.get("start") ?? parsed.singles.get("now"),
      platform: parsed.singles.get("platform"),
      agent: parsed.singles.get("agent"),
      tags: parsed.multis.get("tag"),
      timeZone: parsed.singles.get("timezone"),
      utcOffsetMinutes: parseIntFlag(parsed.singles.get("utc-offset"), "utc-offset", -720, 840),
      minIntervalMinutes: parseIntFlag(
        parsed.singles.get("min-interval"),
        "min-interval",
        0,
        10_080,
      ),
      dailyCap: parseIntFlag(parsed.singles.get("daily-cap"), "daily-cap", 1, 1000),
      quietHours: quietSpecs ? quietSpecs.map(parseTimeWindowSpec) : undefined,
      allowedWindows: windowSpecs ? windowSpecs.map(parseTimeWindowSpec) : undefined,
    };

    const plan = buildPostingPlan(options);
    const rendered =
      rawFormat === "json"
        ? JSON.stringify(plan, null, 2) + "\n"
        : rawFormat === "text"
          ? formatPostingPlanText(plan)
          : formatPostingPlanMarkdown(plan);

    const outPath = parsed.singles.get("out");
    if (outPath) {
      writePlanOutputAtomic(outPath, rendered);
    }

    process.stdout.write(rendered);

    if (parsed.booleans.has("strict") && !plan.ok) {
      process.exit(1);
    }
    process.exit(0);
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

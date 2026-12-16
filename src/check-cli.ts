#!/usr/bin/env bun
// Offline draft preflight CLI (molt-check): combines draft voice linting,
// thread-split preview, and token budget calculation on local files.
//
// Usage:
//   bun run check <file...> [options]

import { existsSync, readFileSync } from "fs";
import type { ThreadNumberingMode, ThreadNumberingStyle } from "./agents/thread-formatter.ts";
import {
  formatPreflightReportText,
  runPreflightOnFiles,
  type DraftPreflightOptions,
} from "./utils/preflight.ts";

const USAGE = `molt-check - offline draft preflight CLI for Molt.tui (zero network calls)

Usage:
  bun run check <file...> [options]

Options:
  --platform <name>            Target platform: x | twitter | moltbook | bluesky | linkedin (default: x)
  --max-chars <n>              Override platform character limit
  --thread                     Enable multi-post thread mode (lint prose across manual breaks; validate per-post limits)
  --numbering <mode>           Thread numbering: none | prefix | suffix (default: none)
  --numbering-style <style>    Numbering style: slash | parens | brackets (default: slash)
  --max-posts <n>              Cap thread preview to N posts (emits warning if truncated)
  --max-tokens <n>             Enforce maximum draft token budget
  --reserve-output-tokens <n>  Reserve output tokens for optional model cost estimate
  --model <name>               Estimate prompt token cost using pricing table (e.g. glm-4.7-flashx)
  --recent <file>              Local file of recent posts (JSON string array or newline-delimited) for duplicate check
  --disallow-en-dash           Flag en-dash characters as lint warnings
  --strict-hype                Escalate hype filler phrases from warnings to errors
  --strict                     Exit with code 1 if any warning or error is present
  --json                       Output structured JSON report
  -h, --help                   Show this help message

Exit codes:
  0  All draft checks passed
  1  One or more drafts failed preflight checks (or had warnings under --strict)
  2  CLI argument or input file error`;

const VALUE_FLAGS = new Set([
  "platform",
  "max-chars",
  "numbering",
  "numbering-style",
  "max-posts",
  "max-tokens",
  "reserve-output-tokens",
  "model",
  "recent",
]);

const BOOL_FLAGS = new Set(["thread", "disallow-en-dash", "strict-hype", "strict", "json"]);
const VALID_NUMBERING = new Set(["none", "prefix", "suffix"]);
const VALID_NUMBERING_STYLES = new Set(["slash", "parens", "brackets"]);

interface ParsedArgs {
  files: string[];
  values: Map<string, string>;
  booleans: Set<string>;
}

function parseArgs(argv: string[]): ParsedArgs {
  const files: string[] = [];
  const values = new Map<string, string>();
  const booleans = new Set<string>();

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === "-h" || token === "--help" || token === "help") {
      console.log(USAGE);
      process.exit(0);
    }
    if (token === "--") {
      files.push(...argv.slice(i + 1));
      break;
    }
    if (!token.startsWith("--")) {
      files.push(token);
      continue;
    }
    const flag = token.slice(2);
    if (BOOL_FLAGS.has(flag)) {
      booleans.add(flag);
      continue;
    }
    if (!VALUE_FLAGS.has(flag)) {
      console.error(`Unknown flag: --${flag}. Run with --help for usage.`);
      process.exit(2);
    }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) {
      console.error(`Flag --${flag} requires a value`);
      process.exit(2);
    }
    values.set(flag, next);
    i += 1;
  }

  return { files, values, booleans };
}

function parsePositiveInt(flag: string, raw: string | undefined, allowZero = false): number | undefined {
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw)) {
    console.error(`Invalid --${flag} value: ${raw}. Expected an integer.`);
    process.exit(2);
  }
  const num = Number.parseInt(raw, 10);
  if (!allowZero && num < 1) {
    console.error(`Invalid --${flag} value: ${raw}. Must be >= 1.`);
    process.exit(2);
  }
  return num;
}

function loadRecentPostsFile(filePath: string): string[] {
  if (!existsSync(filePath)) {
    throw new Error(`Recent posts file not found: ${filePath}`);
  }
  const raw = readFileSync(filePath, "utf-8").trim();
  if (!raw) return [];
  if (raw.startsWith("[")) {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
      throw new Error(`Expected JSON array in recent posts file: ${filePath}`);
    }
    return parsed.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
  }
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function main(): void {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.files.length === 0) {
    console.error("No draft files specified. Run with --help for usage.");
    process.exit(2);
  }

  const numbering = (parsed.values.get("numbering") ?? "none").trim().toLowerCase();
  if (!VALID_NUMBERING.has(numbering)) {
    console.error(`Invalid --numbering value: ${numbering}. Use none, prefix, or suffix.`);
    process.exit(2);
  }

  const numberingStyle = (parsed.values.get("numbering-style") ?? "slash").trim().toLowerCase();
  if (!VALID_NUMBERING_STYLES.has(numberingStyle)) {
    console.error(`Invalid --numbering-style value: ${numberingStyle}. Use slash, parens, or brackets.`);
    process.exit(2);
  }

  const asJson = parsed.booleans.has("json");

  try {
    const recentPath = parsed.values.get("recent");
    const recentPosts = recentPath ? loadRecentPostsFile(recentPath) : undefined;

    const options: DraftPreflightOptions = {
      platform: parsed.values.get("platform") ?? "x",
      maxChars: parsePositiveInt("max-chars", parsed.values.get("max-chars")),
      threadMode: parsed.booleans.has("thread"),
      numbering: numbering as ThreadNumberingMode,
      numberingStyle: numberingStyle as ThreadNumberingStyle,
      maxPosts: parsePositiveInt("max-posts", parsed.values.get("max-posts")),
      maxTokens: parsePositiveInt("max-tokens", parsed.values.get("max-tokens"), true),
      reserveOutputTokens: parsePositiveInt(
        "reserve-output-tokens",
        parsed.values.get("reserve-output-tokens"),
        true,
      ),
      model: parsed.values.get("model"),
      recentPosts,
      disallowEnDash: parsed.booleans.has("disallow-en-dash"),
      strictHype: parsed.booleans.has("strict-hype"),
      strict: parsed.booleans.has("strict"),
    };

    const report = runPreflightOnFiles(parsed.files, options);
    if (asJson) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(formatPreflightReportText(report));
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

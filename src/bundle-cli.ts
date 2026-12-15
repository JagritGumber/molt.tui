#!/usr/bin/env bun
// Offline snapshot bundle exporter and SHA-256 integrity verifier CLI (molt-bundle).
//
// Usage:
//   bun run bundle export --out <path> [--home <dir>] [--format json|dir] [--now <iso>] [--json]
//   bun run bundle verify <path> [--json]
//   bun run bundle inspect <path> [--json]

import {
  exportSnapshotBundle,
  formatBundleVerifyText,
  verifySnapshotBundle,
  type BundleFormat,
} from "./utils/bundle.ts";

const USAGE = `molt-bundle - offline snapshot bundle exporter and SHA-256 verifier for Molt.tui

Usage:
  bun run bundle export --out <path> [--home <dir>] [--format json|dir] [--now <iso>] [--json]
  bun run bundle verify <path> [--json]
  bun run bundle inspect <path> [--json]

Commands:
  export                  Bundle tasks, learnings, playbooks, and redacted transcripts with SHA-256 manifest
  verify                  Recompute and verify SHA-256 checksums for every bundled artifact and manifest
  inspect                 Verify and print bundle contents and integrity summary

Options:
  --home <dir>            Source MOLTUI_HOME directory (default: MOLTUI_HOME or ~/.moltui)
  --out <path>            Output directory or .json archive path (required for export)
  --format <json|dir>     Bundle format (default: inferred from --out extension)
  --now <iso>             Override createdAt UTC timestamp for deterministic exports
  --json                  Print machine-readable JSON output
  -h, --help              Show this help message`;

const VALUE_FLAGS = new Set(["home", "out", "format", "now", "path", "in"]);
const BOOL_FLAGS = new Set(["json"]);
const VALID_FORMATS = new Set<BundleFormat>(["json", "dir"]);

interface ParsedArgs {
  positionals: string[];
  values: Map<string, string>;
  booleans: Set<string>;
}

function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const values = new Map<string, string>();
  const booleans = new Set<string>();

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === "-h" || token === "--help" || token === "help") {
      console.log(USAGE);
      process.exit(0);
    }
    if (!token.startsWith("--")) {
      positionals.push(token);
      continue;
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

  return { positionals, values, booleans };
}

function main(): void {
  const parsed = parseArgs(process.argv.slice(2));
  const command = parsed.positionals[0]?.toLowerCase();
  const asJson = parsed.booleans.has("json");

  if (!command) {
    console.log(USAGE);
    process.exit(0);
  }

  try {
    if (command === "export") {
      const outPath = parsed.values.get("out") ?? parsed.positionals[1];
      if (!outPath) {
        console.error("Missing required --out <path> for export.");
        process.exit(1);
      }
      const rawFmt = parsed.values.get("format")?.trim().toLowerCase();
      if (rawFmt !== undefined && !VALID_FORMATS.has(rawFmt as BundleFormat)) {
        console.error(`Invalid --format: ${rawFmt}. Use json or dir.`);
        process.exit(1);
      }

      const result = exportSnapshotBundle({
        homeDir: parsed.values.get("home"),
        outPath,
        format: rawFmt as BundleFormat | undefined,
        now: parsed.values.get("now"),
      });

      if (asJson) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        const c = result.manifest.counts;
        console.log(
          `Exported snapshot bundle (${result.format}) to ${result.outPath}\n` +
            `- Files: ${c.totalFiles} (tasks=${c.tasks}, learnings=${c.learnings}, playbooks=${c.playbooks}, transcripts=${c.transcripts})\n` +
            `- Bytes: ${c.totalBytes}\n` +
            `- Manifest SHA-256: ${result.manifest.manifestSha256}`,
        );
      }
      return;
    }

    if (command === "verify" || command === "inspect") {
      const target =
        parsed.positionals[1] ?? parsed.values.get("path") ?? parsed.values.get("in");
      if (!target) {
        console.error(`Missing bundle path for ${command}.`);
        process.exit(1);
      }

      const result = verifySnapshotBundle(target);
      if (asJson) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(formatBundleVerifyText(result));
      }
      process.exit(result.ok ? 0 : 1);
    }

    console.error(`Unknown command: ${command}. Run with --help for usage.`);
    process.exit(1);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}

main();

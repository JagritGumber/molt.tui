// Strict TypeScript lint and formatting gate (zero external dependencies).
// Checks: strict tsc diagnostics, LF line endings, no trailing whitespace,
// no tab indentation, and no stray debugger statements.

import { Glob } from "bun";
import { readFileSync } from "fs";

const PATTERNS = ["index.ts", "src/**/*.ts", "tests/**/*.ts", "scripts/**/*.ts"];

async function main() {
  const errors: string[] = [];
  const files: string[] = [];

  for (const pattern of PATTERNS) {
    for await (const file of new Glob(pattern).scan(".")) {
      files.push(file);
    }
  }
  files.sort();

  for (const file of files) {
    const content = readFileSync(file, "utf-8");

    if (content.includes("\r\n")) {
      errors.push(`${file}: CRLF line endings detected (use LF)`);
    }

    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const lineNo = i + 1;

      if (/[ \t]+$/.test(line)) {
        errors.push(`${file}:${lineNo}: trailing whitespace`);
      }
      if (/^\t/.test(line)) {
        errors.push(`${file}:${lineNo}: tab indentation (use spaces)`);
      }
      if (/^\s*debugger\s*;?\s*$/.test(line)) {
        errors.push(`${file}:${lineNo}: stray debugger statement`);
      }
    }
  }

  // Run strict TypeScript compiler checks (unused locals/params, implicit returns).
  const tscProc = Bun.spawnSync(
    [
      process.execPath,
      "run",
      "node_modules/.bin/tsc",
      "--noEmit",
      "--strict",
      "--noUnusedLocals",
      "--noUnusedParameters",
      "--noImplicitReturns",
      "--noFallthroughCasesInSwitch",
    ],
    { stdout: "pipe", stderr: "pipe" },
  );

  if (tscProc.exitCode !== 0) {
    const out = `${tscProc.stdout.toString()}${tscProc.stderr.toString()}`.trim();
    if (out) errors.push(out);
    else errors.push(`tsc exited with code ${tscProc.exitCode}`);
  }

  if (errors.length > 0) {
    console.error("TypeScript lint/format check failed:\n" + errors.join("\n"));
    process.exit(1);
  }

  console.log(`TypeScript strict lint + format check passed (${files.length} files).`);
}

await main();

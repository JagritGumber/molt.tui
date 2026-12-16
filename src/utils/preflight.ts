// Offline draft preflight checker combining voice linting, thread-split preview,
// and token budget / cost estimation for local draft files (zero network calls).

import { existsSync, readFileSync, statSync } from "fs";
import {
  formatDraftLintReport,
  lintDraft,
  type DraftLintReport,
} from "../agents/draft-linter.ts";
import {
  formatThreadPreview,
  splitIntoThread,
  validateThread,
  type ThreadFormatResult,
  type ThreadNumberingMode,
  type ThreadNumberingStyle,
  type ThreadValidationResult,
} from "../agents/thread-formatter.ts";
import { calculateTokenCost, type TokenCostBreakdown } from "./cost-ledger.ts";
import { estimateMessagesTokens, estimateTokens } from "./token-budget.ts";

export interface DraftPreflightOptions {
  platform?: string;
  maxChars?: number;
  xUrlWeighting?: boolean;
  disallowEnDash?: boolean;
  strictHype?: boolean;
  recentPosts?: readonly string[];
  duplicateThreshold?: number;
  strict?: boolean;
  threadMode?: boolean;
  numbering?: ThreadNumberingMode;
  numberingStyle?: ThreadNumberingStyle;
  maxPosts?: number;
  maxTokens?: number;
  reserveOutputTokens?: number;
  model?: string;
}

export interface DraftTokenBudgetReport {
  draftTokens: number;
  promptTokens: number;
  perPostTokens: number[];
  maxTokens: number | null;
  remainingTokens: number | null;
  overflowTokens: number;
  withinBudget: boolean;
  costEstimate: TokenCostBreakdown | null;
}

export interface DraftPreflightResult {
  filePath: string;
  ok: boolean;
  strict: boolean;
  platform: string;
  threadMode: boolean;
  errorCount: number;
  warningCount: number;
  errors: string[];
  warnings: string[];
  lint: DraftLintReport;
  thread: ThreadFormatResult;
  threadValidation: ThreadValidationResult;
  threadPreview: string;
  tokenBudget: DraftTokenBudgetReport;
}

export interface BatchPreflightSummary {
  totalFiles: number;
  passedFiles: number;
  failedFiles: number;
  totalErrors: number;
  totalWarnings: number;
  totalDraftTokens: number;
  totalPosts: number;
}

export interface BatchPreflightReport {
  ok: boolean;
  strict: boolean;
  exitCode: number;
  platform: string;
  summary: BatchPreflightSummary;
  files: DraftPreflightResult[];
}

const MANUAL_BREAK_LINE_RE = /^\s*(?:---+|\/\/\/+)\s*$/;

function stripManualBreakLines(text: string): string {
  return text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((line) => !MANUAL_BREAK_LINE_RE.test(line))
    .join("\n");
}

export function runDraftPreflight(
  content: string,
  filePath: string,
  options: DraftPreflightOptions = {},
): DraftPreflightResult {
  const platform = (options.platform ?? "x").trim().toLowerCase() || "x";
  const strict = options.strict === true;
  const threadMode = options.threadMode === true;
  const xUrlWeighting =
    options.xUrlWeighting ?? (platform === "x" || platform === "twitter");

  const thread = splitIntoThread(content, {
    platform,
    maxChars: options.maxChars,
    urlWeighting: xUrlWeighting,
    numbering: options.numbering ?? "none",
    numberingStyle: options.numberingStyle ?? "slash",
    maxPosts: options.maxPosts,
  });
  const threadValidation = validateThread(thread.posts, {
    platform,
    maxChars: options.maxChars,
    urlWeighting: xUrlWeighting,
  });
  const threadPreview = formatThreadPreview(thread);

  const lintInput = threadMode ? stripManualBreakLines(content) : content;
  const lint = lintDraft(lintInput, {
    platform,
    maxChars: threadMode ? Number.MAX_SAFE_INTEGER : options.maxChars,
    xUrlWeighting,
    disallowEnDash: options.disallowEnDash,
    strictHype: options.strictHype,
    recentPosts: options.recentPosts,
    duplicateThreshold: options.duplicateThreshold,
    strict,
  });

  const draftTokens = estimateTokens(content);
  const promptTokens = estimateMessagesTokens([{ role: "user", content }]);
  const perPostTokens = thread.posts.map((post) => estimateTokens(post.text));

  const maxTokens =
    typeof options.maxTokens === "number" && Number.isFinite(options.maxTokens) && options.maxTokens >= 0
      ? Math.floor(options.maxTokens)
      : null;
  const withinBudget = maxTokens === null ? true : draftTokens <= maxTokens;
  const overflowTokens = maxTokens === null ? 0 : Math.max(0, draftTokens - maxTokens);
  const remainingTokens = maxTokens === null ? null : Math.max(0, maxTokens - draftTokens);

  const reserveOutputTokens =
    typeof options.reserveOutputTokens === "number" &&
    Number.isFinite(options.reserveOutputTokens) &&
    options.reserveOutputTokens >= 0
      ? Math.floor(options.reserveOutputTokens)
      : 0;

  const costEstimate = options.model?.trim()
    ? calculateTokenCost({
        model: options.model.trim(),
        inputTokens: promptTokens,
        outputTokens: reserveOutputTokens,
      })
    : null;

  const tokenBudget: DraftTokenBudgetReport = {
    draftTokens,
    promptTokens,
    perPostTokens,
    maxTokens,
    remainingTokens,
    overflowTokens,
    withinBudget,
    costEstimate,
  };

  const errors: string[] = [];
  const warnings: string[] = [];

  for (const issue of lint.issues) {
    if (issue.severity === "error") {
      errors.push(`[lint:${issue.code}] ${issue.message}`);
    } else {
      warnings.push(`[lint:${issue.code}] ${issue.message}`);
    }
  }

  if (!threadValidation.valid) {
    for (const err of threadValidation.errors) {
      errors.push(`[thread] ${err}`);
    }
  }

  for (const warn of thread.warnings) {
    warnings.push(`[thread] ${warn}`);
  }

  if (!withinBudget && maxTokens !== null) {
    errors.push(
      `[token_budget] Draft uses ${draftTokens} tokens, exceeding maxTokens ${maxTokens} by ${overflowTokens}.`,
    );
  }

  const ok = errors.length === 0 && (!strict || warnings.length === 0);

  return {
    filePath,
    ok,
    strict,
    platform,
    threadMode,
    errorCount: errors.length,
    warningCount: warnings.length,
    errors,
    warnings,
    lint,
    thread,
    threadValidation,
    threadPreview,
    tokenBudget,
  };
}

export function runPreflightOnFiles(
  filePaths: readonly string[],
  options: DraftPreflightOptions = {},
): BatchPreflightReport {
  const platform = (options.platform ?? "x").trim().toLowerCase() || "x";
  const strict = options.strict === true;

  if (filePaths.length === 0) {
    throw new Error("At least one draft file path is required.");
  }

  const results: DraftPreflightResult[] = [];
  for (const filePath of filePaths) {
    if (!existsSync(filePath)) {
      throw new Error(`Draft file not found: ${filePath}`);
    }
    const st = statSync(filePath);
    if (!st.isFile()) {
      throw new Error(`Draft path is not a regular file: ${filePath}`);
    }
    const content = readFileSync(filePath, "utf-8");
    results.push(runDraftPreflight(content, filePath, options));
  }

  let passedFiles = 0;
  let failedFiles = 0;
  let totalErrors = 0;
  let totalWarnings = 0;
  let totalDraftTokens = 0;
  let totalPosts = 0;

  for (const res of results) {
    if (res.ok) passedFiles += 1;
    else failedFiles += 1;
    totalErrors += res.errorCount;
    totalWarnings += res.warningCount;
    totalDraftTokens += res.tokenBudget.draftTokens;
    totalPosts += res.thread.totalPosts;
  }

  const ok = failedFiles === 0;
  return {
    ok,
    strict,
    exitCode: ok ? 0 : 1,
    platform,
    summary: {
      totalFiles: results.length,
      passedFiles,
      failedFiles,
      totalErrors,
      totalWarnings,
      totalDraftTokens,
      totalPosts,
    },
    files: results,
  };
}

export function formatPreflightReportText(report: BatchPreflightReport): string {
  const lines: string[] = [
    `molt-check: ${report.ok ? "PASS" : "FAIL"} (${report.summary.passedFiles}/${report.summary.totalFiles} files passed, platform=${report.platform}, strict=${report.strict})`,
    `Totals: errors=${report.summary.totalErrors}, warnings=${report.summary.totalWarnings}, posts=${report.summary.totalPosts}, tokens=${report.summary.totalDraftTokens}`,
  ];

  for (const file of report.files) {
    lines.push("");
    lines.push(`=== ${file.filePath} [${file.ok ? "PASS" : "FAIL"}] ===`);
    lines.push(formatDraftLintReport(file.lint));

    const budgetParts = [
      `draft=${file.tokenBudget.draftTokens}`,
      `prompt=${file.tokenBudget.promptTokens}`,
    ];
    if (file.tokenBudget.maxTokens !== null) {
      budgetParts.push(
        `max=${file.tokenBudget.maxTokens} (${file.tokenBudget.withinBudget ? "OK" : `OVER by ${file.tokenBudget.overflowTokens}`})`,
      );
    }
    if (file.tokenBudget.costEstimate && file.tokenBudget.costEstimate.pricingFound) {
      budgetParts.push(
        `estCost(${file.tokenBudget.costEstimate.model})=$${file.tokenBudget.costEstimate.totalCostUsd.toFixed(6)}`,
      );
    }
    lines.push(`Token budget: ${budgetParts.join(", ")}`);

    if (file.errors.length > 0) {
      lines.push("Errors:");
      for (const err of file.errors) {
        lines.push(`  - ${err}`);
      }
    }
    if (file.warnings.length > 0) {
      lines.push("Warnings:");
      for (const warn of file.warnings) {
        lines.push(`  - ${warn}`);
      }
    }

    lines.push("Thread preview:");
    lines.push(file.threadPreview);
  }

  return lines.join("\n");
}

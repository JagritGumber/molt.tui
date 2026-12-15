// Deterministic offline draft quality and voice linter.
// Cross-runtime parity with agents/core/draft_linter.py.
// Detects em-dashes, unexpanded template variables, character-limit overflow,
// hype filler phrases, and near-duplicate recent posts (token Jaccard similarity).

export type DraftLintSeverity = "error" | "warning";

export type DraftLintCode =
  | "empty_draft"
  | "em_dash"
  | "en_dash"
  | "unexpanded_template_var"
  | "char_limit_overflow"
  | "hype_filler"
  | "near_duplicate";

export interface DraftLintIssue {
  code: DraftLintCode;
  severity: DraftLintSeverity;
  message: string;
  matches: string[];
  details?: Record<string, unknown>;
}

export interface NearDuplicateMatch {
  index: number;
  similarity: number;
  sharedTokens: string[];
  preview: string;
}

export interface DraftLintOptions {
  platform?: string;
  maxChars?: number;
  xUrlWeighting?: boolean;
  disallowEnDash?: boolean;
  strictHype?: boolean;
  extraHypePhrases?: readonly string[];
  recentPosts?: readonly string[];
  duplicateThreshold?: number;
  strict?: boolean;
}

export interface DraftLintReport {
  ok: boolean;
  platform: string;
  score: number;
  charCount: number;
  maxChars: number;
  overflowChars: number;
  errorCount: number;
  warningCount: number;
  issues: DraftLintIssue[];
  nearestDuplicate: NearDuplicateMatch | null;
}

export const PLATFORM_CHAR_LIMITS: Readonly<Record<string, number>> = {
  x: 280,
  twitter: 280,
  bluesky: 300,
  moltbook: 500,
  linkedin: 3000,
  default: 280,
};

export const DEFAULT_HYPE_FILLER_PHRASES: readonly string[] = [
  "big things coming",
  "can't wait to share",
  "delve into",
  "exciting news",
  "game changer",
  "game-changer",
  "huge announcement",
  "in today's fast-paced world",
  "let's dive in",
  "mind blown",
  "next-level",
  "paradigm shift",
  "revolutionize",
  "something big",
  "stay tuned",
  "supercharge",
  "tapestry",
  "this changes everything",
  "unlock the power",
];

const DEFAULT_DUPLICATE_THRESHOLD = 0.65;
const X_TCO_URL_LENGTH = 23;

const EM_DASH_CHAR = "\u2014";
const EN_DASH_CHAR = "\u2013";
const TRIPLE_HYPHEN_RE = /(?:^|[\s\w])---(?:$|[\s\w])/g;
const URL_RE = /https?:\/\/\S+/g;

const MUSTACHE_VAR_RE = /(?<!\\)\{\{\s*[a-zA-Z0-9_.-]+\s*\}\}/g;
const DOLLAR_VAR_RE = /(?<!\\)\$\{\s*[a-zA-Z_][a-zA-Z0-9_.-]*\s*\}/g;
const ANGLE_PLACEHOLDER_RE = /<[A-Z][A-Z0-9_]{2,}>/g;
const BRACKET_PLACEHOLDER_RE = /\[(?:INSERT|TODO|TBD|PLACEHOLDER|FILL|YOUR)[^\]]*\]/gi;
const PERCENT_VAR_RE = /%[A-Z][A-Z0-9_]{2,}%/g;

const JACCARD_STOPWORDS = new Set<string>([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "by",
  "for",
  "from",
  "in",
  "is",
  "it",
  "of",
  "on",
  "or",
  "that",
  "the",
  "to",
  "with",
]);

function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

export function resolvePlatformCharLimit(platform?: string, maxChars?: number): number {
  if (typeof maxChars === "number" && Number.isFinite(maxChars) && maxChars > 0) {
    return Math.floor(maxChars);
  }
  const key = (platform ?? "x").trim().toLowerCase();
  return PLATFORM_CHAR_LIMITS[key] ?? PLATFORM_CHAR_LIMITS.default!;
}

export function countDraftCharacters(text: string, xUrlWeighting = false): number {
  if (!text) return 0;
  if (!xUrlWeighting) {
    return Array.from(text).length;
  }
  let total = Array.from(text).length;
  URL_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = URL_RE.exec(text)) !== null) {
    const rawLen = Array.from(match[0]).length;
    total = total - rawLen + X_TCO_URL_LENGTH;
  }
  return total;
}

export function tokenizeForJaccard(text: string): string[] {
  if (!text) return [];
  const cleaned = text
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  if (!cleaned) return [];

  const tokens = cleaned.split(/\s+/).filter(Boolean);
  const filtered = tokens.filter((tok) => tok.length >= 2 && !JACCARD_STOPWORDS.has(tok));
  const effective = filtered.length > 0 ? filtered : tokens;
  return [...new Set(effective)].sort();
}

export function computeTokenJaccard(a: string, b: string): {
  similarity: number;
  sharedTokens: string[];
} {
  const setA = new Set(tokenizeForJaccard(a));
  const setB = new Set(tokenizeForJaccard(b));
  if (setA.size === 0 || setB.size === 0) {
    return { similarity: 0, sharedTokens: [] };
  }
  const shared: string[] = [];
  for (const tok of setA) {
    if (setB.has(tok)) shared.push(tok);
  }
  shared.sort();
  const unionSize = setA.size + setB.size - shared.length;
  const similarity = unionSize === 0 ? 0 : round6(shared.length / unionSize);
  return { similarity, sharedTokens: shared };
}

function detectUnexpandedTemplateVars(text: string): string[] {
  const found: string[] = [];
  const patterns = [
    MUSTACHE_VAR_RE,
    DOLLAR_VAR_RE,
    ANGLE_PLACEHOLDER_RE,
    BRACKET_PLACEHOLDER_RE,
    PERCENT_VAR_RE,
  ];
  for (const re of patterns) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      found.push(m[0]);
    }
  }
  return [...new Set(found)].sort();
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function detectHypeFiller(text: string, extraPhrases?: readonly string[]): string[] {
  const lower = text.toLowerCase();
  const phrases = [
    ...new Set([
      ...DEFAULT_HYPE_FILLER_PHRASES,
      ...(extraPhrases ?? []).map((p) => p.trim().toLowerCase()).filter(Boolean),
    ]),
  ].sort();

  const matched: string[] = [];
  for (const phrase of phrases) {
    const pattern = new RegExp(`(^|[^a-z0-9])${escapeRegExp(phrase)}($|[^a-z0-9])`, "i");
    if (pattern.test(lower)) {
      matched.push(phrase);
    }
  }
  return matched;
}

function findNearestDuplicate(
  draft: string,
  recentPosts: readonly string[],
): NearDuplicateMatch | null {
  let best: NearDuplicateMatch | null = null;
  for (let i = 0; i < recentPosts.length; i++) {
    const post = recentPosts[i];
    if (typeof post !== "string" || !post.trim()) continue;
    const { similarity, sharedTokens } = computeTokenJaccard(draft, post);
    if (best === null || similarity > best.similarity) {
      const compact = post.replace(/\s+/g, " ").trim();
      best = {
        index: i,
        similarity,
        sharedTokens,
        preview: compact.length > 80 ? `${compact.slice(0, 77)}...` : compact,
      };
    }
  }
  return best;
}

export function lintDraft(draft: string, options: DraftLintOptions = {}): DraftLintReport {
  const platform = (options.platform ?? "x").trim().toLowerCase() || "x";
  const maxChars = resolvePlatformCharLimit(platform, options.maxChars);
  const xUrlWeighting = options.xUrlWeighting ?? false;
  const disallowEnDash = options.disallowEnDash ?? false;
  const strictHype = options.strictHype ?? false;
  const strict = options.strict ?? false;
  const duplicateThreshold =
    typeof options.duplicateThreshold === "number" && Number.isFinite(options.duplicateThreshold)
      ? Math.max(0, Math.min(1, options.duplicateThreshold))
      : DEFAULT_DUPLICATE_THRESHOLD;

  const text = typeof draft === "string" ? draft : "";
  const trimmed = text.trim();
  const charCount = countDraftCharacters(trimmed, xUrlWeighting);
  const overflowChars = Math.max(0, charCount - maxChars);

  const issues: DraftLintIssue[] = [];

  if (!trimmed) {
    issues.push({
      code: "empty_draft",
      severity: "error",
      message: "Draft is empty",
      matches: [],
    });
  }

  // 1. Em-dash and triple-hyphen check
  const emDashCount = trimmed.split(EM_DASH_CHAR).length - 1;
  TRIPLE_HYPHEN_RE.lastIndex = 0;
  const tripleHyphenMatches = trimmed.match(TRIPLE_HYPHEN_RE) ?? [];
  if (emDashCount > 0 || tripleHyphenMatches.length > 0) {
    const matches: string[] = [];
    if (emDashCount > 0) matches.push(`U+2014 x${emDashCount}`);
    if (tripleHyphenMatches.length > 0) matches.push(`--- x${tripleHyphenMatches.length}`);
    issues.push({
      code: "em_dash",
      severity: "error",
      message: "Em-dash punctuation detected; use plain commas, colons, or parentheses instead",
      matches,
      details: { emDashCount, tripleHyphenCount: tripleHyphenMatches.length },
    });
  }

  if (disallowEnDash) {
    const enDashCount = trimmed.split(EN_DASH_CHAR).length - 1;
    if (enDashCount > 0) {
      issues.push({
        code: "en_dash",
        severity: "warning",
        message: "En-dash punctuation detected; prefer plain ASCII hyphens",
        matches: [`U+2013 x${enDashCount}`],
        details: { enDashCount },
      });
    }
  }

  // 2. Unexpanded template variables
  const unexpanded = detectUnexpandedTemplateVars(trimmed);
  if (unexpanded.length > 0) {
    issues.push({
      code: "unexpanded_template_var",
      severity: "error",
      message: `Unexpanded template placeholder(s): ${unexpanded.join(", ")}`,
      matches: unexpanded,
    });
  }

  // 3. Character-limit overflow
  if (overflowChars > 0) {
    issues.push({
      code: "char_limit_overflow",
      severity: "error",
      message: `Draft exceeds ${platform} character limit (${charCount}/${maxChars}, +${overflowChars} over)`,
      matches: [`${charCount}/${maxChars}`],
      details: { charCount, maxChars, overflowChars },
    });
  }

  // 4. Hype filler phrases
  const hypeMatches = detectHypeFiller(trimmed, options.extraHypePhrases);
  if (hypeMatches.length > 0) {
    issues.push({
      code: "hype_filler",
      severity: strictHype ? "error" : "warning",
      message: `Hype filler phrase(s) detected: ${hypeMatches.join(", ")}`,
      matches: hypeMatches,
    });
  }

  // 5. Near-duplicate recent posts (token Jaccard similarity)
  const nearestDuplicate =
    trimmed && options.recentPosts && options.recentPosts.length > 0
      ? findNearestDuplicate(trimmed, options.recentPosts)
      : null;

  if (nearestDuplicate && nearestDuplicate.similarity >= duplicateThreshold) {
    issues.push({
      code: "near_duplicate",
      severity: "error",
      message: `Draft is near-duplicate of recent post #${nearestDuplicate.index} (Jaccard=${nearestDuplicate.similarity.toFixed(2)}, threshold=${duplicateThreshold.toFixed(2)})`,
      matches: nearestDuplicate.sharedTokens,
      details: {
        matchedIndex: nearestDuplicate.index,
        similarity: nearestDuplicate.similarity,
        threshold: duplicateThreshold,
      },
    });
  }

  let errorCount = 0;
  let warningCount = 0;
  let penalty = 0;
  for (const issue of issues) {
    if (issue.severity === "error") {
      errorCount++;
      penalty += issue.code === "empty_draft" ? 100 : 25;
    } else {
      warningCount++;
      penalty += 10 * Math.max(1, issue.matches.length);
    }
  }

  const score = Math.max(0, Math.min(100, 100 - penalty));
  const ok = strict ? errorCount === 0 && warningCount === 0 : errorCount === 0;

  return {
    ok,
    platform,
    score,
    charCount,
    maxChars,
    overflowChars,
    errorCount,
    warningCount,
    issues,
    nearestDuplicate,
  };
}

export function lintDraftBatch(
  drafts: readonly string[],
  options: DraftLintOptions = {},
): DraftLintReport[] {
  const seenRecent = [...(options.recentPosts ?? [])];
  const reports: DraftLintReport[] = [];
  for (const draft of drafts) {
    const report = lintDraft(draft, { ...options, recentPosts: seenRecent });
    reports.push(report);
    if (typeof draft === "string" && draft.trim()) {
      seenRecent.push(draft);
    }
  }
  return reports;
}

export function formatDraftLintReport(report: DraftLintReport): string {
  const status = report.ok ? "PASS" : "FAIL";
  const lines = [
    `Draft Lint [${status}] platform=${report.platform} chars=${report.charCount}/${report.maxChars} score=${report.score}/100 (errors=${report.errorCount}, warnings=${report.warningCount})`,
  ];
  for (const issue of report.issues) {
    lines.push(`- [${issue.severity.toUpperCase()}] ${issue.code}: ${issue.message}`);
  }
  return lines.join("\n");
}

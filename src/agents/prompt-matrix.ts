// Deterministic prompt-variable and tone-constraint matrix validator.
// Validates multi-platform draft variants (X, Moltbook, Bluesky) across variable sets
// against template, length, entity, and voice/tone constraints offline.
// Cross-runtime parity with agents/core/prompt_matrix.py.

import { extractEntities, type DomainPolicy } from "../utils/entities.ts";
import {
  renderPromptTemplate,
  type PromptTemplate,
  type TemplateVariableSpec,
} from "../utils/prompt-templates.ts";
import { lintDraft } from "./draft-linter.ts";

export const MATRIX_PLATFORMS = ["x", "moltbook", "bluesky"] as const;
export type MatrixPlatform = (typeof MATRIX_PLATFORMS)[number];

export const TONE_PROFILES = [
  "builder",
  "concise",
  "analytical",
  "conversational",
  "announcement",
] as const;
export type ToneProfileName = (typeof TONE_PROFILES)[number];

export type MatrixIssueCategory = "variable" | "length" | "entity" | "voice";
export type MatrixIssueSeverity = "error" | "warning";

export type MatrixIssueCode =
  | "template_syntax_error"
  | "missing_variable"
  | "empty_variable"
  | "unused_variable"
  | "unexpanded_placeholder"
  | "empty_draft"
  | "char_limit_underflow"
  | "char_limit_overflow"
  | "blocked_url_domain"
  | "too_many_urls"
  | "missing_required_url"
  | "too_many_mentions"
  | "missing_required_mention"
  | "too_many_hashtags"
  | "missing_required_hashtag"
  | "em_dash_disallowed"
  | "en_dash_disallowed"
  | "hype_filler"
  | "near_duplicate"
  | "forbidden_phrase"
  | "missing_required_term"
  | "too_many_exclamations"
  | "too_many_emoji"
  | "too_many_all_caps"
  | "sentence_too_long"
  | "too_many_questions"
  | "missing_question";

export interface PlatformConstraintSpec {
  platform: MatrixPlatform;
  minChars: number;
  maxChars: number;
  xUrlWeighting: boolean;
  maxUrls: number;
  maxMentions: number;
  maxHashtags: number;
  maxEmoji: number;
  maxExclamations: number;
  maxAllCapsWords: number;
  maxQuestions: number;
  disallowEmDash: boolean;
  disallowEnDash: boolean;
}

export interface ToneConstraintSpec {
  name: ToneProfileName;
  maxExclamations: number;
  maxEmoji: number;
  maxAllCapsWords: number;
  maxAvgSentenceWords: number;
  strictHype: boolean;
  forbiddenPhrases: readonly string[];
}

export interface EffectiveVariantConstraints {
  minChars: number;
  maxChars: number;
  xUrlWeighting: boolean;
  maxUrls: number;
  requireUrl: boolean;
  maxMentions: number;
  maxHashtags: number;
  maxEmoji: number;
  maxExclamations: number;
  maxAllCapsWords: number;
  maxAvgSentenceWords: number;
  maxQuestions: number;
  requireQuestion: boolean;
  disallowEmDash: boolean;
  disallowEnDash: boolean;
  strictHype: boolean;
  forbiddenPhrases: string[];
  requiredTerms: string[];
  requiredMentions: string[];
  requiredHashtags: string[];
  domainPolicy?: DomainPolicy;
}

export interface VariantConstraintOverrides {
  minChars?: number;
  maxChars?: number;
  xUrlWeighting?: boolean;
  maxUrls?: number;
  requireUrl?: boolean;
  maxMentions?: number;
  maxHashtags?: number;
  maxEmoji?: number;
  maxExclamations?: number;
  maxAllCapsWords?: number;
  maxAvgSentenceWords?: number;
  maxQuestions?: number;
  requireQuestion?: boolean;
  disallowEmDash?: boolean;
  disallowEnDash?: boolean;
  strictHype?: boolean;
  forbiddenPhrases?: readonly string[];
  requiredTerms?: readonly string[];
  requiredMentions?: readonly string[];
  requiredHashtags?: readonly string[];
  domainPolicy?: DomainPolicy;
}

export interface PlatformVariantSpec {
  variantId?: string;
  platform: MatrixPlatform;
  template: string;
  tone?: ToneProfileName;
  variables?: readonly TemplateVariableSpec[];
  constraints?: VariantConstraintOverrides;
}

export interface VariableMatrixCase {
  caseId: string;
  variables: Record<string, string | number | boolean | null | undefined>;
  tone?: ToneProfileName;
  requiredTerms?: readonly string[];
  forbiddenTerms?: readonly string[];
  requiredMentions?: readonly string[];
  requiredHashtags?: readonly string[];
}

export interface PromptMatrixOptions {
  defaultTone?: ToneProfileName;
  globalConstraints?: VariantConstraintOverrides;
  recentPosts?: readonly string[];
  duplicateThreshold?: number;
  rejectUnusedVariables?: boolean;
  allowEmptyVariables?: boolean;
  strict?: boolean;
}

export interface MatrixCellIssue {
  code: MatrixIssueCode;
  category: MatrixIssueCategory;
  severity: MatrixIssueSeverity;
  message: string;
  actual?: number;
  limit?: number;
  matches?: string[];
}

export interface MatrixEntityCounts {
  urls: number;
  blockedUrls: number;
  mentions: number;
  hashtags: number;
}

export interface MatrixVoiceMetrics {
  exclamations: number;
  emoji: number;
  allCapsWords: number;
  avgSentenceWords: number;
  questions: number;
}

export interface MatrixCellResult {
  cellId: string;
  variantId: string;
  caseId: string;
  platform: MatrixPlatform;
  tone: ToneProfileName;
  ok: boolean;
  score: number;
  rendered: string;
  charCount: number;
  maxChars: number;
  errorCount: number;
  warningCount: number;
  entityCounts: MatrixEntityCounts;
  voiceMetrics: MatrixVoiceMetrics;
  issues: MatrixCellIssue[];
}

export interface PlatformMatrixSummary {
  total: number;
  passed: number;
  failed: number;
  avgScore: number;
}

export interface PromptMatrixReport {
  ok: boolean;
  totalCells: number;
  passedCells: number;
  failedCells: number;
  errorCount: number;
  warningCount: number;
  passRate: number;
  byPlatform: Record<string, PlatformMatrixSummary>;
  byCategory: Record<MatrixIssueCategory, number>;
  cells: MatrixCellResult[];
}

export const PLATFORM_MATRIX_PRESETS: Readonly<Record<MatrixPlatform, PlatformConstraintSpec>> = {
  x: {
    platform: "x",
    minChars: 10,
    maxChars: 280,
    xUrlWeighting: true,
    maxUrls: 2,
    maxMentions: 3,
    maxHashtags: 2,
    maxEmoji: 3,
    maxExclamations: 2,
    maxAllCapsWords: 2,
    maxQuestions: 2,
    disallowEmDash: true,
    disallowEnDash: false,
  },
  moltbook: {
    platform: "moltbook",
    minChars: 15,
    maxChars: 500,
    xUrlWeighting: false,
    maxUrls: 3,
    maxMentions: 4,
    maxHashtags: 3,
    maxEmoji: 4,
    maxExclamations: 3,
    maxAllCapsWords: 3,
    maxQuestions: 3,
    disallowEmDash: true,
    disallowEnDash: false,
  },
  bluesky: {
    platform: "bluesky",
    minChars: 10,
    maxChars: 300,
    xUrlWeighting: false,
    maxUrls: 2,
    maxMentions: 3,
    maxHashtags: 3,
    maxEmoji: 3,
    maxExclamations: 2,
    maxAllCapsWords: 2,
    maxQuestions: 2,
    disallowEmDash: true,
    disallowEnDash: false,
  },
};

export const TONE_CONSTRAINT_PROFILES: Readonly<Record<ToneProfileName, ToneConstraintSpec>> = {
  builder: {
    name: "builder",
    maxExclamations: 1,
    maxEmoji: 2,
    maxAllCapsWords: 2,
    maxAvgSentenceWords: 26,
    strictHype: true,
    forbiddenPhrases: ["synergy", "disruptive", "revolutionary", "10x your life"],
  },
  concise: {
    name: "concise",
    maxExclamations: 1,
    maxEmoji: 1,
    maxAllCapsWords: 1,
    maxAvgSentenceWords: 18,
    strictHype: true,
    forbiddenPhrases: ["in conclusion", "it is important to note", "needless to say"],
  },
  analytical: {
    name: "analytical",
    maxExclamations: 0,
    maxEmoji: 0,
    maxAllCapsWords: 2,
    maxAvgSentenceWords: 28,
    strictHype: true,
    forbiddenPhrases: ["trust me", "literally insane", "mind-blowing"],
  },
  conversational: {
    name: "conversational",
    maxExclamations: 2,
    maxEmoji: 3,
    maxAllCapsWords: 2,
    maxAvgSentenceWords: 24,
    strictHype: false,
    forbiddenPhrases: [],
  },
  announcement: {
    name: "announcement",
    maxExclamations: 2,
    maxEmoji: 2,
    maxAllCapsWords: 2,
    maxAvgSentenceWords: 24,
    strictHype: true,
    forbiddenPhrases: ["stay tuned", "big things coming"],
  },
};

const ALLOWED_TECH_ACRONYMS = new Set<string>([
  "AI",
  "API",
  "AWS",
  "CDP",
  "CI",
  "CLI",
  "CPU",
  "CSS",
  "CSV",
  "DAG",
  "DLQ",
  "DNS",
  "DOM",
  "EOF",
  "GPU",
  "HTML",
  "HTTP",
  "HTTPS",
  "IANA",
  "IDE",
  "ISO",
  "JSON",
  "JSONL",
  "JWT",
  "LCS",
  "LLM",
  "LRU",
  "MIT",
  "MCP",
  "NPM",
  "OSC",
  "PDF",
  "PR",
  "QA",
  "RAM",
  "RGB",
  "RL",
  "RSS",
  "SDK",
  "SHA",
  "SQL",
  "SSE",
  "SSH",
  "TDD",
  "TLS",
  "TTL",
  "TUI",
  "UI",
  "URL",
  "UTC",
  "UTF",
  "UX",
  "YAML",
]);

function round2(value: number): number {
  const rounded = Math.round(value * 100) / 100;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function normalizeHandleToken(raw: string): string {
  const cleaned = raw.trim().toLowerCase().replace(/^@+/, "");
  return cleaned;
}

function normalizeHashtagToken(raw: string): string {
  const cleaned = raw.trim().toLowerCase().replace(/^#+/, "");
  return cleaned;
}

function dedupeLower(items?: readonly string[]): string[] {
  if (!items || items.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    const cleaned = raw.trim().toLowerCase();
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
  }
  return out;
}

export function normalizeMatrixPlatform(raw: string): MatrixPlatform {
  const norm = raw.trim().toLowerCase();
  if (norm === "twitter" || norm === "x") return "x";
  if (norm === "moltbook") return "moltbook";
  if (norm === "bluesky" || norm === "bsky") return "bluesky";
  throw new Error(`Unsupported matrix platform: ${raw}. Expected x, moltbook, or bluesky.`);
}

export function isEmojiCodePoint(cp: number): boolean {
  return (
    (cp >= 0x1f300 && cp <= 0x1f5ff) ||
    (cp >= 0x1f600 && cp <= 0x1f64f) ||
    (cp >= 0x1f680 && cp <= 0x1f6ff) ||
    (cp >= 0x1f700 && cp <= 0x1f77f) ||
    (cp >= 0x1f900 && cp <= 0x1f9ff) ||
    (cp >= 0x1fa70 && cp <= 0x1faff) ||
    (cp >= 0x2600 && cp <= 0x26ff) ||
    (cp >= 0x2700 && cp <= 0x27bf)
  );
}

export function countEmoji(text: string): number {
  let count = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp !== undefined && isEmojiCodePoint(cp)) {
      count += 1;
    }
  }
  return count;
}

export function extractShoutyAllCapsWords(text: string): string[] {
  // Strip URLs before checking uppercase tokens
  const withoutUrls = text.replace(/https?:\/\/\S+/g, " ");
  const matches = withoutUrls.match(/\b[A-Z]{3,}\b/g) ?? [];
  return matches.filter((word) => !ALLOWED_TECH_ACRONYMS.has(word));
}

export function computeAvgSentenceWords(text: string): number {
  const withoutUrls = text.replace(/https?:\/\/\S+/g, "url");
  const rawSentences = withoutUrls
    .split(/[.!?\n]+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (rawSentences.length === 0) return 0;
  let totalWords = 0;
  for (const sentence of rawSentences) {
    const words = sentence.match(/[A-Za-z0-9_'-]+/g) ?? [];
    totalWords += words.length;
  }
  return round2(totalWords / rawSentences.length);
}

export function resolveEffectiveConstraints(
  platform: MatrixPlatform,
  tone: ToneProfileName,
  globalOverrides?: VariantConstraintOverrides,
  variantOverrides?: VariantConstraintOverrides,
  caseSpec?: VariableMatrixCase,
): EffectiveVariantConstraints {
  const preset = PLATFORM_MATRIX_PRESETS[platform];
  const toneSpec = TONE_CONSTRAINT_PROFILES[tone];

  const mergeNum = (
    fallback: number,
    globalVal: number | undefined,
    variantVal: number | undefined,
  ): number => variantVal ?? globalVal ?? fallback;

  const mergeBool = (
    fallback: boolean,
    globalVal: boolean | undefined,
    variantVal: boolean | undefined,
  ): boolean => variantVal ?? globalVal ?? fallback;

  const forbiddenPhrases = dedupeLower([
    ...toneSpec.forbiddenPhrases,
    ...(globalOverrides?.forbiddenPhrases ?? []),
    ...(variantOverrides?.forbiddenPhrases ?? []),
    ...(caseSpec?.forbiddenTerms ?? []),
  ]);

  const requiredTerms = dedupeLower([
    ...(globalOverrides?.requiredTerms ?? []),
    ...(variantOverrides?.requiredTerms ?? []),
    ...(caseSpec?.requiredTerms ?? []),
  ]);

  const requiredMentions = dedupeLower([
    ...(globalOverrides?.requiredMentions ?? []).map(normalizeHandleToken),
    ...(variantOverrides?.requiredMentions ?? []).map(normalizeHandleToken),
    ...(caseSpec?.requiredMentions ?? []).map(normalizeHandleToken),
  ]);

  const requiredHashtags = dedupeLower([
    ...(globalOverrides?.requiredHashtags ?? []).map(normalizeHashtagToken),
    ...(variantOverrides?.requiredHashtags ?? []).map(normalizeHashtagToken),
    ...(caseSpec?.requiredHashtags ?? []).map(normalizeHashtagToken),
  ]);

  return {
    minChars: mergeNum(preset.minChars, globalOverrides?.minChars, variantOverrides?.minChars),
    maxChars: mergeNum(preset.maxChars, globalOverrides?.maxChars, variantOverrides?.maxChars),
    xUrlWeighting: mergeBool(
      preset.xUrlWeighting,
      globalOverrides?.xUrlWeighting,
      variantOverrides?.xUrlWeighting,
    ),
    maxUrls: mergeNum(preset.maxUrls, globalOverrides?.maxUrls, variantOverrides?.maxUrls),
    requireUrl: mergeBool(false, globalOverrides?.requireUrl, variantOverrides?.requireUrl),
    maxMentions: mergeNum(
      preset.maxMentions,
      globalOverrides?.maxMentions,
      variantOverrides?.maxMentions,
    ),
    maxHashtags: mergeNum(
      preset.maxHashtags,
      globalOverrides?.maxHashtags,
      variantOverrides?.maxHashtags,
    ),
    maxEmoji: mergeNum(
      Math.min(preset.maxEmoji, toneSpec.maxEmoji),
      globalOverrides?.maxEmoji,
      variantOverrides?.maxEmoji,
    ),
    maxExclamations: mergeNum(
      Math.min(preset.maxExclamations, toneSpec.maxExclamations),
      globalOverrides?.maxExclamations,
      variantOverrides?.maxExclamations,
    ),
    maxAllCapsWords: mergeNum(
      Math.min(preset.maxAllCapsWords, toneSpec.maxAllCapsWords),
      globalOverrides?.maxAllCapsWords,
      variantOverrides?.maxAllCapsWords,
    ),
    maxAvgSentenceWords: mergeNum(
      toneSpec.maxAvgSentenceWords,
      globalOverrides?.maxAvgSentenceWords,
      variantOverrides?.maxAvgSentenceWords,
    ),
    maxQuestions: mergeNum(
      preset.maxQuestions,
      globalOverrides?.maxQuestions,
      variantOverrides?.maxQuestions,
    ),
    requireQuestion: mergeBool(
      false,
      globalOverrides?.requireQuestion,
      variantOverrides?.requireQuestion,
    ),
    disallowEmDash: mergeBool(
      preset.disallowEmDash,
      globalOverrides?.disallowEmDash,
      variantOverrides?.disallowEmDash,
    ),
    disallowEnDash: mergeBool(
      preset.disallowEnDash,
      globalOverrides?.disallowEnDash,
      variantOverrides?.disallowEnDash,
    ),
    strictHype: mergeBool(
      toneSpec.strictHype,
      globalOverrides?.strictHype,
      variantOverrides?.strictHype,
    ),
    forbiddenPhrases,
    requiredTerms,
    requiredMentions,
    requiredHashtags,
    domainPolicy: variantOverrides?.domainPolicy ?? globalOverrides?.domainPolicy,
  };
}

export function validateMatrixCell(
  variant: PlatformVariantSpec,
  matrixCase: VariableMatrixCase,
  options?: PromptMatrixOptions,
): MatrixCellResult {
  const platform = normalizeMatrixPlatform(variant.platform);
  const variantId = variant.variantId?.trim() || `${platform}-variant`;
  const caseId = matrixCase.caseId.trim() || "default";
  const tone: ToneProfileName =
    variant.tone ?? matrixCase.tone ?? options?.defaultTone ?? "builder";

  const constraints = resolveEffectiveConstraints(
    platform,
    tone,
    options?.globalConstraints,
    variant.constraints,
    matrixCase,
  );

  const issues: MatrixCellIssue[] = [];

  // 1. Prompt template variable validation and rendering
  const tpl: PromptTemplate = {
    id: variantId,
    name: variantId,
    description: `${platform} matrix variant`,
    category: "social",
    body: variant.template,
    variables: variant.variables,
  };

  const renderRes = renderPromptTemplate(tpl, matrixCase.variables, {
    strict: false,
    rejectUnused: options?.rejectUnusedVariables ?? false,
    allowEmpty: options?.allowEmptyVariables ?? false,
    escape: "none",
  });

  for (const syntaxErr of renderRes.validation.syntaxErrors) {
    issues.push({
      code: "template_syntax_error",
      category: "variable",
      severity: "error",
      message: syntaxErr,
    });
  }
  if (renderRes.validation.missing.length > 0) {
    issues.push({
      code: "missing_variable",
      category: "variable",
      severity: "error",
      message: `Missing required template variables: ${renderRes.validation.missing.join(", ")}`,
      matches: [...renderRes.validation.missing],
    });
  }
  if (renderRes.validation.emptyValues.length > 0) {
    issues.push({
      code: "empty_variable",
      category: "variable",
      severity: "error",
      message: `Empty template variable values: ${renderRes.validation.emptyValues.join(", ")}`,
      matches: [...renderRes.validation.emptyValues],
    });
  }
  if (renderRes.validation.unused.length > 0) {
    issues.push({
      code: "unused_variable",
      category: "variable",
      severity: options?.rejectUnusedVariables ? "error" : "warning",
      message: `Unused variables supplied: ${renderRes.validation.unused.join(", ")}`,
      matches: [...renderRes.validation.unused],
    });
  }

  const rendered = renderRes.rendered.trim();

  // 2. Lint draft for length, em-dash, unexpanded placeholders, hype filler, near-duplicates
  const lint = lintDraft(rendered, {
    platform,
    maxChars: constraints.maxChars,
    xUrlWeighting: constraints.xUrlWeighting,
    disallowEnDash: constraints.disallowEnDash,
    strictHype: constraints.strictHype,
    recentPosts: options?.recentPosts,
    duplicateThreshold: options?.duplicateThreshold,
  });

  for (const lintIssue of lint.issues) {
    if (lintIssue.code === "empty_draft") {
      issues.push({
        code: "empty_draft",
        category: "length",
        severity: "error",
        message: lintIssue.message,
      });
    } else if (lintIssue.code === "char_limit_overflow") {
      issues.push({
        code: "char_limit_overflow",
        category: "length",
        severity: "error",
        message: lintIssue.message,
        actual: lint.charCount,
        limit: constraints.maxChars,
      });
    } else if (lintIssue.code === "em_dash") {
      if (constraints.disallowEmDash) {
        issues.push({
          code: "em_dash_disallowed",
          category: "voice",
          severity: "error",
          message: lintIssue.message,
          matches: lintIssue.matches,
        });
      }
    } else if (lintIssue.code === "en_dash") {
      issues.push({
        code: "en_dash_disallowed",
        category: "voice",
        severity: "warning",
        message: lintIssue.message,
        matches: lintIssue.matches,
      });
    } else if (lintIssue.code === "unexpanded_template_var") {
      issues.push({
        code: "unexpanded_placeholder",
        category: "variable",
        severity: "error",
        message: lintIssue.message,
        matches: lintIssue.matches,
      });
    } else if (lintIssue.code === "hype_filler") {
      issues.push({
        code: "hype_filler",
        category: "voice",
        severity: lintIssue.severity,
        message: lintIssue.message,
        matches: lintIssue.matches,
      });
    } else if (lintIssue.code === "near_duplicate") {
      issues.push({
        code: "near_duplicate",
        category: "voice",
        severity: "error",
        message: lintIssue.message,
      });
    }
  }

  if (rendered.length > 0 && lint.charCount < constraints.minChars) {
    issues.push({
      code: "char_limit_underflow",
      category: "length",
      severity: "warning",
      message: `Draft length (${lint.charCount}) is shorter than minimum (${constraints.minChars}) for ${platform}`,
      actual: lint.charCount,
      limit: constraints.minChars,
    });
  }

  // 3. Entity extraction and constraints
  const entities = extractEntities(rendered, {
    domainPolicy: constraints.domainPolicy,
  });

  if (entities.blockedUrls.length > 0) {
    issues.push({
      code: "blocked_url_domain",
      category: "entity",
      severity: "error",
      message: `Blocked URL domain(s): ${entities.blockedUrls.map((u) => u.domain).join(", ")}`,
      actual: entities.blockedUrls.length,
      limit: 0,
      matches: entities.blockedUrls.map((u) => u.raw),
    });
  }
  if (entities.urls.length > constraints.maxUrls) {
    issues.push({
      code: "too_many_urls",
      category: "entity",
      severity: "error",
      message: `Found ${entities.urls.length} URLs, exceeding ${platform} limit of ${constraints.maxUrls}`,
      actual: entities.urls.length,
      limit: constraints.maxUrls,
      matches: entities.urls.map((u) => u.raw),
    });
  }
  if (constraints.requireUrl && entities.allowedUrls.length === 0) {
    issues.push({
      code: "missing_required_url",
      category: "entity",
      severity: "error",
      message: `At least one allowed URL is required for ${variantId}`,
      actual: 0,
      limit: 1,
    });
  }
  if (entities.mentions.length > constraints.maxMentions) {
    issues.push({
      code: "too_many_mentions",
      category: "entity",
      severity: "error",
      message: `Found ${entities.mentions.length} mentions, exceeding ${platform} limit of ${constraints.maxMentions}`,
      actual: entities.mentions.length,
      limit: constraints.maxMentions,
      matches: entities.mentions.map((m) => m.raw),
    });
  }
  if (entities.hashtags.length > constraints.maxHashtags) {
    issues.push({
      code: "too_many_hashtags",
      category: "entity",
      severity: "error",
      message: `Found ${entities.hashtags.length} hashtags, exceeding ${platform} limit of ${constraints.maxHashtags}`,
      actual: entities.hashtags.length,
      limit: constraints.maxHashtags,
      matches: entities.hashtags.map((h) => h.raw),
    });
  }

  const mentionSet = new Set(entities.uniqueMentions.map((m) => m.toLowerCase()));
  const missingMentions = constraints.requiredMentions.filter((req) => !mentionSet.has(req));
  if (missingMentions.length > 0) {
    issues.push({
      code: "missing_required_mention",
      category: "entity",
      severity: "error",
      message: `Missing required mention(s): ${missingMentions.map((m) => `@${m}`).join(", ")}`,
      matches: missingMentions.map((m) => `@${m}`),
    });
  }

  const hashtagSet = new Set(entities.uniqueHashtags.map((h) => h.toLowerCase()));
  const missingHashtags = constraints.requiredHashtags.filter((req) => !hashtagSet.has(req));
  if (missingHashtags.length > 0) {
    issues.push({
      code: "missing_required_hashtag",
      category: "entity",
      severity: "error",
      message: `Missing required hashtag(s): ${missingHashtags.map((h) => `#${h}`).join(", ")}`,
      matches: missingHashtags.map((h) => `#${h}`),
    });
  }

  // 4. Voice and tone constraints
  const withoutUrls = rendered.replace(/https?:\/\/\S+/g, "");
  const exclamations = (withoutUrls.match(/!/g) ?? []).length;
  const questions = (withoutUrls.match(/\?/g) ?? []).length;
  const emoji = countEmoji(withoutUrls);
  const shoutyWords = extractShoutyAllCapsWords(rendered);
  const avgSentenceWords = computeAvgSentenceWords(rendered);

  if (exclamations > constraints.maxExclamations) {
    issues.push({
      code: "too_many_exclamations",
      category: "voice",
      severity: "error",
      message: `Found ${exclamations} exclamation mark(s), exceeding ${tone} tone limit of ${constraints.maxExclamations}`,
      actual: exclamations,
      limit: constraints.maxExclamations,
    });
  }
  if (emoji > constraints.maxEmoji) {
    issues.push({
      code: "too_many_emoji",
      category: "voice",
      severity: "error",
      message: `Found ${emoji} emoji character(s), exceeding ${tone} tone limit of ${constraints.maxEmoji}`,
      actual: emoji,
      limit: constraints.maxEmoji,
    });
  }
  if (shoutyWords.length > constraints.maxAllCapsWords) {
    issues.push({
      code: "too_many_all_caps",
      category: "voice",
      severity: "warning",
      message: `Found ${shoutyWords.length} ALL-CAPS word(s) (${shoutyWords.join(", ")}), exceeding limit of ${constraints.maxAllCapsWords}`,
      actual: shoutyWords.length,
      limit: constraints.maxAllCapsWords,
      matches: shoutyWords,
    });
  }
  if (avgSentenceWords > constraints.maxAvgSentenceWords) {
    issues.push({
      code: "sentence_too_long",
      category: "voice",
      severity: "warning",
      message: `Average sentence length (${avgSentenceWords} words) exceeds ${tone} tone limit of ${constraints.maxAvgSentenceWords}`,
      actual: avgSentenceWords,
      limit: constraints.maxAvgSentenceWords,
    });
  }
  if (questions > constraints.maxQuestions) {
    issues.push({
      code: "too_many_questions",
      category: "voice",
      severity: "warning",
      message: `Found ${questions} question mark(s), exceeding limit of ${constraints.maxQuestions}`,
      actual: questions,
      limit: constraints.maxQuestions,
    });
  }
  if (constraints.requireQuestion && questions === 0) {
    issues.push({
      code: "missing_question",
      category: "voice",
      severity: "error",
      message: `Tone/variant constraint requires at least one question`,
      actual: 0,
      limit: 1,
    });
  }

  const lowerRendered = rendered.toLowerCase();
  const matchedForbidden = constraints.forbiddenPhrases.filter((phrase) =>
    lowerRendered.includes(phrase),
  );
  if (matchedForbidden.length > 0) {
    issues.push({
      code: "forbidden_phrase",
      category: "voice",
      severity: "error",
      message: `Contains forbidden phrase(s): ${matchedForbidden.join(", ")}`,
      matches: matchedForbidden,
    });
  }

  const missingTerms = constraints.requiredTerms.filter((term) => !lowerRendered.includes(term));
  if (missingTerms.length > 0) {
    issues.push({
      code: "missing_required_term",
      category: "voice",
      severity: "error",
      message: `Missing required term(s): ${missingTerms.join(", ")}`,
      matches: missingTerms,
    });
  }

  const errorCount = issues.filter((issue) => issue.severity === "error").length;
  const warningCount = issues.filter((issue) => issue.severity === "warning").length;
  const score = Math.max(0, 100 - errorCount * 20 - warningCount * 7);
  const ok = options?.strict ? errorCount === 0 && warningCount === 0 : errorCount === 0;

  return {
    cellId: `${variantId}::${caseId}`,
    variantId,
    caseId,
    platform,
    tone,
    ok,
    score,
    rendered,
    charCount: lint.charCount,
    maxChars: constraints.maxChars,
    errorCount,
    warningCount,
    entityCounts: {
      urls: entities.urls.length,
      blockedUrls: entities.blockedUrls.length,
      mentions: entities.mentions.length,
      hashtags: entities.hashtags.length,
    },
    voiceMetrics: {
      exclamations,
      emoji,
      allCapsWords: shoutyWords.length,
      avgSentenceWords,
      questions,
    },
    issues,
  };
}

export function validatePromptMatrix(
  variants: readonly PlatformVariantSpec[],
  cases: readonly VariableMatrixCase[],
  options?: PromptMatrixOptions,
): PromptMatrixReport {
  const cells: MatrixCellResult[] = [];
  const byCategory: Record<MatrixIssueCategory, number> = {
    variable: 0,
    length: 0,
    entity: 0,
    voice: 0,
  };
  const platformBuckets = new Map<
    string,
    { total: number; passed: number; failed: number; scoreSum: number }
  >();

  let passedCells = 0;
  let errorCount = 0;
  let warningCount = 0;

  for (let vIdx = 0; vIdx < variants.length; vIdx++) {
    const rawVariant = variants[vIdx]!;
    const variant: PlatformVariantSpec = {
      ...rawVariant,
      variantId: rawVariant.variantId?.trim() || `${rawVariant.platform}-${vIdx + 1}`,
    };
    for (let cIdx = 0; cIdx < cases.length; cIdx++) {
      const rawCase = cases[cIdx]!;
      const matrixCase: VariableMatrixCase = {
        ...rawCase,
        caseId: rawCase.caseId.trim() || `case-${cIdx + 1}`,
      };
      const cell = validateMatrixCell(variant, matrixCase, options);
      cells.push(cell);

      if (cell.ok) passedCells += 1;
      errorCount += cell.errorCount;
      warningCount += cell.warningCount;

      for (const issue of cell.issues) {
        byCategory[issue.category] += 1;
      }

      const bucket = platformBuckets.get(cell.platform) ?? {
        total: 0,
        passed: 0,
        failed: 0,
        scoreSum: 0,
      };
      bucket.total += 1;
      if (cell.ok) bucket.passed += 1;
      else bucket.failed += 1;
      bucket.scoreSum += cell.score;
      platformBuckets.set(cell.platform, bucket);
    }
  }

  const totalCells = cells.length;
  const failedCells = totalCells - passedCells;
  const passRate = totalCells === 0 ? 1 : round2(passedCells / totalCells);

  const byPlatform: Record<string, PlatformMatrixSummary> = {};
  for (const key of [...platformBuckets.keys()].sort()) {
    const b = platformBuckets.get(key)!;
    byPlatform[key] = {
      total: b.total,
      passed: b.passed,
      failed: b.failed,
      avgScore: b.total === 0 ? 0 : round2(b.scoreSum / b.total),
    };
  }

  return {
    ok: failedCells === 0,
    totalCells,
    passedCells,
    failedCells,
    errorCount,
    warningCount,
    passRate,
    byPlatform,
    byCategory,
    cells,
  };
}

export function formatPromptMatrixMarkdown(report: PromptMatrixReport): string {
  const lines: string[] = [
    "# Prompt Matrix Validation Report",
    "",
    `- Status: ${report.ok ? "PASS" : "FAIL"}`,
    `- Cells: ${report.passedCells}/${report.totalCells} passed (pass rate: ${Math.round(report.passRate * 100)}%)`,
    `- Issues: ${report.errorCount} error(s), ${report.warningCount} warning(s)`,
    "",
    "| Cell | Platform | Tone | Chars | Score | Status |",
    "| --- | --- | --- | --- | --- | --- |",
  ];

  for (const cell of report.cells) {
    lines.push(
      `| ${cell.cellId} | ${cell.platform} | ${cell.tone} | ${cell.charCount}/${cell.maxChars} | ${cell.score} | ${cell.ok ? "PASS" : "FAIL"} |`,
    );
  }

  const failing = report.cells.filter((cell) => cell.issues.length > 0);
  if (failing.length > 0) {
    lines.push("", "## Findings", "");
    for (const cell of failing) {
      lines.push(`### ${cell.cellId} (${cell.platform}, ${cell.tone})`);
      for (const issue of cell.issues) {
        lines.push(`- [${issue.severity.toUpperCase()}] (${issue.category}/${issue.code}) ${issue.message}`);
      }
      lines.push("");
    }
  }

  return lines.join("\n").trimEnd() + "\n";
}

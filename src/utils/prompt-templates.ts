// Deterministic prompt-template library, placeholder parser, and interpolation validator.
// Cross-runtime parity with agents/core/prompt_templates.py.

import { estimateTokens } from "./token-budget.ts";

export type TemplateEscapeMode = "none" | "markdown" | "json";
export type TemplateCategory = "social" | "reply" | "system" | "analysis" | "custom";

export interface TemplateVariableSpec {
  name: string;
  required?: boolean;
  defaultValue?: string;
  description?: string;
  allowEmpty?: boolean;
}

export interface PromptTemplate {
  id: string;
  name: string;
  description: string;
  category: TemplateCategory;
  body: string;
  variables?: readonly TemplateVariableSpec[];
  defaultEscape?: TemplateEscapeMode;
  tags?: readonly string[];
}

export interface TemplateTokenText {
  kind: "text";
  value: string;
  escapedLiteral?: boolean;
}

export interface TemplateTokenVariable {
  kind: "variable";
  name: string;
  raw: string;
  start: number;
  end: number;
}

export type TemplateToken = TemplateTokenText | TemplateTokenVariable;

export interface ParsedPromptTemplate {
  tokens: TemplateToken[];
  placeholders: string[];
  placeholderCount: number;
  escapedLiteralCount: number;
  syntaxErrors: string[];
}

export interface TemplateRenderOptions {
  strict?: boolean;
  rejectUnused?: boolean;
  allowEmpty?: boolean;
  escape?: TemplateEscapeMode;
  missingPlaceholder?: string;
}

export interface TemplateValidationResult {
  ok: boolean;
  placeholders: string[];
  requiredVariables: string[];
  optionalVariables: string[];
  missing: string[];
  emptyValues: string[];
  unused: string[];
  syntaxErrors: string[];
  errors: string[];
  warnings: string[];
}

export interface TemplateRenderResult {
  ok: boolean;
  rendered: string;
  estimatedTokens: number;
  validation: TemplateValidationResult;
  usedDefaults: string[];
  resolvedVariables: Record<string, string>;
  escapeMode: TemplateEscapeMode;
}

export interface TemplatePreviewResult extends TemplateRenderResult {
  templateId: string;
  dryRun: true;
  placeholderCount: number;
  escapedLiteralCount: number;
  previewText: string;
}

export class PromptTemplateError extends Error {
  readonly errors: readonly string[];

  constructor(message: string, errors: readonly string[] = []) {
    super(message);
    this.name = "PromptTemplateError";
    this.errors = [...errors];
  }
}

const VALID_VAR_NAME_RE = /^[a-zA-Z_][a-zA-Z0-9_.-]*$/;
const SAFE_TEMPLATE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const MARKDOWN_SPECIAL_RE = /([\\`*_[\](){}#+\-!|<>])/g;

export function isValidTemplateVariableName(name: string): boolean {
  return VALID_VAR_NAME_RE.test(name);
}

export function isValidTemplateId(id: string): boolean {
  return SAFE_TEMPLATE_ID_RE.test(id) && !id.includes("..");
}

export function escapeTemplateValue(value: string, mode: TemplateEscapeMode = "none"): string {
  if (mode === "none") return value;
  if (mode === "markdown") {
    return value.replace(MARKDOWN_SPECIAL_RE, "\\$1");
  }
  if (mode === "json") {
    return JSON.stringify(value).slice(1, -1);
  }
  return value;
}

function coerceVariableValue(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") return value;
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : undefined;
  }
  if (typeof value === "boolean") return value ? "true" : "false";
  return String(value);
}

/**
 * Deterministic single-pass scanner for `{{variable}}` placeholders and `\{{` / `\}}` escapes.
 * Detects unclosed braces, stray closing braces, nested braces, empty placeholders,
 * and invalid variable identifiers.
 */
export function parsePromptTemplate(body: string): ParsedPromptTemplate {
  const tokens: TemplateToken[] = [];
  const placeholderSet = new Set<string>();
  const syntaxErrors: string[] = [];
  let placeholderCount = 0;
  let escapedLiteralCount = 0;

  let textBuf = "";
  const flushText = (): void => {
    if (textBuf.length > 0) {
      tokens.push({ kind: "text", value: textBuf });
      textBuf = "";
    }
  };

  let i = 0;
  const len = body.length;

  while (i < len) {
    // Escaped backslash before brace sequence: \\{{ or \\}} emits a single literal backslash
    // and leaves the following braces to be parsed normally.
    if (
      body[i] === "\\" &&
      body[i + 1] === "\\" &&
      (body.startsWith("{{", i + 2) || body.startsWith("}}", i + 2))
    ) {
      textBuf += "\\";
      i += 2;
      continue;
    }

    // Escaped opening braces: \{{ -> literal {{
    if (body[i] === "\\" && body.startsWith("{{", i + 1)) {
      flushText();
      tokens.push({ kind: "text", value: "{{", escapedLiteral: true });
      escapedLiteralCount += 1;
      i += 3;
      continue;
    }

    // Escaped closing braces: \}} -> literal }}
    if (body[i] === "\\" && body.startsWith("}}", i + 1)) {
      flushText();
      tokens.push({ kind: "text", value: "}}", escapedLiteral: true });
      escapedLiteralCount += 1;
      i += 3;
      continue;
    }

    // Stray unmatched closing braces
    if (body.startsWith("}}", i)) {
      syntaxErrors.push(`Unmatched closing '}}' at offset ${i}`);
      textBuf += "}}";
      i += 2;
      continue;
    }

    // Placeholder opening {{ ... }}
    if (body.startsWith("{{", i)) {
      const start = i;
      const closeIdx = body.indexOf("}}", i + 2);
      const nextOpenIdx = body.indexOf("{{", i + 2);

      if (closeIdx === -1) {
        syntaxErrors.push(`Unclosed placeholder '{{' at offset ${start}`);
        textBuf += body.slice(start);
        break;
      }

      if (nextOpenIdx !== -1 && nextOpenIdx < closeIdx) {
        syntaxErrors.push(`Nested '{{' inside placeholder starting at offset ${start}`);
        textBuf += body.slice(start, nextOpenIdx);
        i = nextOpenIdx;
        continue;
      }

      const rawInner = body.slice(i + 2, closeIdx);
      const trimmed = rawInner.trim();
      const rawToken = body.slice(start, closeIdx + 2);

      if (!trimmed) {
        syntaxErrors.push(`Empty placeholder '{{}}' at offset ${start}`);
        textBuf += rawToken;
        i = closeIdx + 2;
        continue;
      }

      if (!isValidTemplateVariableName(trimmed)) {
        syntaxErrors.push(`Invalid placeholder variable name '${trimmed}' at offset ${start}`);
        textBuf += rawToken;
        i = closeIdx + 2;
        continue;
      }

      flushText();
      tokens.push({
        kind: "variable",
        name: trimmed,
        raw: rawToken,
        start,
        end: closeIdx + 2,
      });
      placeholderSet.add(trimmed);
      placeholderCount += 1;
      i = closeIdx + 2;
      continue;
    }

    textBuf += body[i]!;
    i += 1;
  }

  flushText();

  return {
    tokens,
    placeholders: [...placeholderSet].sort(),
    placeholderCount,
    escapedLiteralCount,
    syntaxErrors,
  };
}

function buildSpecMap(
  template: PromptTemplate | string,
): {
  body: string;
  specMap: Map<string, TemplateVariableSpec>;
  defaultEscape: TemplateEscapeMode;
} {
  if (typeof template === "string") {
    return { body: template, specMap: new Map(), defaultEscape: "none" };
  }
  const specMap = new Map<string, TemplateVariableSpec>();
  for (const spec of template.variables ?? []) {
    specMap.set(spec.name, spec);
  }
  return {
    body: template.body,
    specMap,
    defaultEscape: template.defaultEscape ?? "none",
  };
}

export function validateTemplateVariables(
  template: PromptTemplate | string,
  variables: Readonly<Record<string, unknown>> = {},
  options: TemplateRenderOptions = {},
): TemplateValidationResult {
  const { body, specMap } = buildSpecMap(template);
  const parsed = parsePromptTemplate(body);
  const strict = options.strict ?? true;
  const rejectUnused = options.rejectUnused ?? false;
  const globalAllowEmpty = options.allowEmpty ?? false;

  const placeholderSet = new Set(parsed.placeholders);
  const allKnownVars = new Set<string>([...parsed.placeholders, ...specMap.keys()]);

  const requiredSet = new Set<string>();
  const optionalSet = new Set<string>();

  for (const name of [...allKnownVars].sort()) {
    const spec = specMap.get(name);
    if (spec) {
      const hasDefault = spec.defaultValue !== undefined;
      const isReq = spec.required ?? !hasDefault;
      if (isReq && !hasDefault) {
        requiredSet.add(name);
      } else {
        optionalSet.add(name);
      }
    } else {
      requiredSet.add(name);
    }
  }

  const missing: string[] = [];
  const emptyValues: string[] = [];
  const unused: string[] = [];
  const errors: string[] = [...parsed.syntaxErrors];
  const warnings: string[] = [];

  for (const spec of specMap.values()) {
    if (!isValidTemplateVariableName(spec.name)) {
      errors.push(`Invalid declared variable name '${spec.name}'`);
    }
    if (!placeholderSet.has(spec.name)) {
      warnings.push(`Declared variable '${spec.name}' is not referenced in template body`);
    }
  }

  for (const name of [...requiredSet].sort()) {
    const rawVal = Object.prototype.hasOwnProperty.call(variables, name)
      ? variables[name]
      : undefined;
    const coerced = coerceVariableValue(rawVal);
    if (coerced === undefined) {
      missing.push(name);
      continue;
    }
    const spec = specMap.get(name);
    const allowEmpty = spec?.allowEmpty ?? globalAllowEmpty;
    if (!allowEmpty && coerced.trim().length === 0) {
      emptyValues.push(name);
    }
  }

  for (const key of Object.keys(variables).sort()) {
    if (!allKnownVars.has(key)) {
      unused.push(key);
    }
  }

  if (missing.length > 0 && strict) {
    for (const name of missing) {
      errors.push(`Missing required variable '${name}'`);
    }
  } else if (missing.length > 0) {
    for (const name of missing) {
      warnings.push(`Missing variable '${name}'`);
    }
  }

  if (emptyValues.length > 0 && strict) {
    for (const name of emptyValues) {
      errors.push(`Empty value for required variable '${name}'`);
    }
  } else if (emptyValues.length > 0) {
    for (const name of emptyValues) {
      warnings.push(`Empty value for variable '${name}'`);
    }
  }

  if (unused.length > 0) {
    for (const name of unused) {
      const msg = `Unused variable '${name}' not present in template`;
      if (rejectUnused) {
        errors.push(msg);
      } else {
        warnings.push(msg);
      }
    }
  }

  return {
    ok: errors.length === 0,
    placeholders: parsed.placeholders,
    requiredVariables: [...requiredSet].sort(),
    optionalVariables: [...optionalSet].sort(),
    missing,
    emptyValues,
    unused,
    syntaxErrors: parsed.syntaxErrors,
    errors,
    warnings,
  };
}

export function renderPromptTemplate(
  template: PromptTemplate | string,
  variables: Readonly<Record<string, unknown>> = {},
  options: TemplateRenderOptions = {},
): TemplateRenderResult {
  const { body, specMap, defaultEscape } = buildSpecMap(template);
  const escapeMode: TemplateEscapeMode = options.escape ?? defaultEscape;
  const parsed = parsePromptTemplate(body);
  const validation = validateTemplateVariables(template, variables, options);
  const usedDefaultsSet = new Set<string>();
  const resolvedEntries: Array<[string, string]> = [];
  const resolvedLookup = new Map<string, string>();

  for (const name of parsed.placeholders) {
    const spec = specMap.get(name);
    const rawVal = Object.prototype.hasOwnProperty.call(variables, name)
      ? variables[name]
      : undefined;
    const coerced = coerceVariableValue(rawVal);

    if (coerced !== undefined) {
      const escaped = escapeTemplateValue(coerced, escapeMode);
      resolvedLookup.set(name, escaped);
      resolvedEntries.push([name, escaped]);
    } else if (spec?.defaultValue !== undefined) {
      const escaped = escapeTemplateValue(spec.defaultValue, escapeMode);
      resolvedLookup.set(name, escaped);
      resolvedEntries.push([name, escaped]);
      usedDefaultsSet.add(name);
    }
  }

  const pieces: string[] = [];
  for (const token of parsed.tokens) {
    if (token.kind === "text") {
      pieces.push(token.value);
      continue;
    }
    const value = resolvedLookup.get(token.name);
    if (value !== undefined) {
      pieces.push(value);
    } else if (options.missingPlaceholder !== undefined) {
      pieces.push(options.missingPlaceholder.replaceAll("{name}", token.name));
    } else {
      pieces.push(token.raw);
    }
  }

  const rendered = pieces.join("");
  const resolvedVariables: Record<string, string> = {};
  for (const [k, v] of resolvedEntries.sort((a, b) => a[0].localeCompare(b[0]))) {
    resolvedVariables[k] = v;
  }

  return {
    ok: validation.ok,
    rendered,
    estimatedTokens: estimateTokens(rendered),
    validation,
    usedDefaults: [...usedDefaultsSet].sort(),
    resolvedVariables,
    escapeMode,
  };
}

export function renderPromptTemplateStrict(
  template: PromptTemplate | string,
  variables: Readonly<Record<string, unknown>> = {},
  options: TemplateRenderOptions = {},
): TemplateRenderResult {
  const result = renderPromptTemplate(template, variables, { ...options, strict: true });
  if (!result.ok) {
    const label = typeof template === "string" ? "inline-template" : template.id;
    throw new PromptTemplateError(
      `Template '${label}' validation failed: ${result.validation.errors.join("; ")}`,
      result.validation.errors,
    );
  }
  return result;
}

export function previewPromptTemplate(
  template: PromptTemplate | string,
  variables: Readonly<Record<string, unknown>> = {},
  options: TemplateRenderOptions = {},
): TemplatePreviewResult {
  const { body } = buildSpecMap(template);
  const parsed = parsePromptTemplate(body);
  const templateId = typeof template === "string" ? "inline" : template.id;
  const missingPlaceholder = options.missingPlaceholder ?? "[MISSING:{name}]";

  const strictValidation = validateTemplateVariables(template, variables, {
    ...options,
    strict: options.strict ?? true,
  });
  const renderResult = renderPromptTemplate(template, variables, {
    ...options,
    strict: options.strict ?? true,
    missingPlaceholder,
  });

  return {
    ...renderResult,
    validation: strictValidation,
    ok: strictValidation.ok,
    templateId,
    dryRun: true,
    placeholderCount: parsed.placeholderCount,
    escapedLiteralCount: parsed.escapedLiteralCount,
    previewText: renderResult.rendered,
  };
}

export const DEFAULT_PROMPT_TEMPLATES: readonly PromptTemplate[] = [
  {
    id: "social-post",
    name: "Social Post Draft",
    description: "Draft a concise, high-signal social post using a selected playbook pattern.",
    category: "social",
    tags: ["twitter", "moltbook", "draft"],
    defaultEscape: "none",
    variables: [
      { name: "persona", required: true, description: "Agent voice and identity summary" },
      { name: "topic", required: true, description: "Primary subject or signal to discuss" },
      { name: "pattern", required: true, description: "Playbook pattern name or structure" },
      { name: "max_chars", defaultValue: "240", description: "Maximum output character limit" },
      {
        name: "learnings",
        defaultValue: "None",
        allowEmpty: true,
        description: "Retrieved agent memory notes and constraints",
      },
    ],
    body: [
      "You are {{persona}}.",
      "Write one concise social post about: {{topic}}",
      "Pattern: {{pattern}}",
      "Character limit: {{max_chars}}",
      "Memory notes: {{learnings}}",
    ].join("\n"),
  },
  {
    id: "trend-reply",
    name: "First-Mover Trend Reply",
    description: "Generate a sharp reply to an active trending post or thread.",
    category: "reply",
    tags: ["reply", "trends", "twitter"],
    defaultEscape: "none",
    variables: [
      { name: "handle", required: true, description: "Account handle replying" },
      { name: "trend_summary", required: true, description: "Summary of the trending post" },
      { name: "angle", required: true, description: "Specific technical insight or counterpoint" },
      { name: "tone", defaultValue: "sharp and concise", description: "Target voice tone" },
    ],
    body: [
      "Replying as @{{handle}} with tone: {{tone}}.",
      "Trending context: {{trend_summary}}",
      "Key angle: {{angle}}",
      "Keep it specific, no hashtags, and avoid hype.",
    ].join("\n"),
  },
  {
    id: "build-in-public",
    name: "Build-in-Public Update",
    description: "Draft a concrete builder update anchored by a real metric and takeaway.",
    category: "social",
    tags: ["builder", "shipping", "metrics"],
    defaultEscape: "none",
    variables: [
      { name: "project", required: true, description: "Project or subsystem name" },
      { name: "metric", required: true, description: "Concrete benchmark or delivery number" },
      { name: "takeaway", required: true, description: "Lesson learned or architectural insight" },
      { name: "stack", defaultValue: "TypeScript and Python", description: "Technology stack" },
    ],
    body: [
      "Project: {{project}} ({{stack}})",
      "Concrete result: {{metric}}",
      "Key takeaway: {{takeaway}}",
    ].join("\n"),
  },
  {
    id: "agent-system",
    name: "Agent System Prompt",
    description: "Assemble a deterministic agent system prompt with constraints and memory.",
    category: "system",
    tags: ["agent", "system", "prompt"],
    defaultEscape: "none",
    variables: [
      { name: "agent_name", required: true, description: "Agent display name" },
      { name: "bio", required: true, description: "Short role description" },
      { name: "style", defaultValue: "direct and technical", description: "Writing style" },
      { name: "constraints", defaultValue: "Stay factual and concise.", description: "Guardrails" },
      { name: "learnings", defaultValue: "", allowEmpty: true, description: "Memory context" },
    ],
    body: [
      "Agent: {{agent_name}}",
      "Role: {{bio}}",
      "Style: {{style}}",
      "Constraints: {{constraints}}",
      "Learnings: {{learnings}}",
    ].join("\n"),
  },
];

export class PromptTemplateRegistry {
  private readonly templates = new Map<string, PromptTemplate>();

  constructor(initialTemplates: readonly PromptTemplate[] = DEFAULT_PROMPT_TEMPLATES) {
    for (const tpl of initialTemplates) {
      this.register(tpl);
    }
  }

  register(template: PromptTemplate): void {
    if (!isValidTemplateId(template.id)) {
      throw new PromptTemplateError(`Invalid template ID '${template.id}'`);
    }
    const parsed = parsePromptTemplate(template.body);
    if (parsed.syntaxErrors.length > 0) {
      throw new PromptTemplateError(
        `Template '${template.id}' has syntax errors: ${parsed.syntaxErrors.join("; ")}`,
        parsed.syntaxErrors,
      );
    }
    this.templates.set(template.id, {
      ...template,
      variables: template.variables ? template.variables.map((v) => ({ ...v })) : undefined,
      tags: template.tags ? [...template.tags] : undefined,
    });
  }

  get(id: string): PromptTemplate | undefined {
    const tpl = this.templates.get(id);
    if (!tpl) return undefined;
    return {
      ...tpl,
      variables: tpl.variables ? tpl.variables.map((v) => ({ ...v })) : undefined,
      tags: tpl.tags ? [...tpl.tags] : undefined,
    };
  }

  has(id: string): boolean {
    return this.templates.has(id);
  }

  remove(id: string): boolean {
    return this.templates.delete(id);
  }

  list(category?: TemplateCategory): PromptTemplate[] {
    const all = [...this.templates.values()].sort((a, b) => a.id.localeCompare(b.id));
    const filtered = category ? all.filter((t) => t.category === category) : all;
    return filtered.map((t) => ({
      ...t,
      variables: t.variables ? t.variables.map((v) => ({ ...v })) : undefined,
      tags: t.tags ? [...t.tags] : undefined,
    }));
  }

  validate(
    id: string,
    variables: Readonly<Record<string, unknown>> = {},
    options: TemplateRenderOptions = {},
  ): TemplateValidationResult {
    const tpl = this.templates.get(id);
    if (!tpl) {
      throw new PromptTemplateError(`Unknown prompt template '${id}'`);
    }
    return validateTemplateVariables(tpl, variables, options);
  }

  render(
    id: string,
    variables: Readonly<Record<string, unknown>> = {},
    options: TemplateRenderOptions = {},
  ): TemplateRenderResult {
    const tpl = this.templates.get(id);
    if (!tpl) {
      throw new PromptTemplateError(`Unknown prompt template '${id}'`);
    }
    return renderPromptTemplate(tpl, variables, options);
  }

  renderStrict(
    id: string,
    variables: Readonly<Record<string, unknown>> = {},
    options: TemplateRenderOptions = {},
  ): TemplateRenderResult {
    const tpl = this.templates.get(id);
    if (!tpl) {
      throw new PromptTemplateError(`Unknown prompt template '${id}'`);
    }
    return renderPromptTemplateStrict(tpl, variables, options);
  }

  preview(
    id: string,
    variables: Readonly<Record<string, unknown>> = {},
    options: TemplateRenderOptions = {},
  ): TemplatePreviewResult {
    const tpl = this.templates.get(id);
    if (!tpl) {
      throw new PromptTemplateError(`Unknown prompt template '${id}'`);
    }
    return previewPromptTemplate(tpl, variables, options);
  }
}

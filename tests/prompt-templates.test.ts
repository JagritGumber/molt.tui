import { describe, expect, test } from "bun:test";
import {
  DEFAULT_PROMPT_TEMPLATES,
  PromptTemplateError,
  PromptTemplateRegistry,
  escapeTemplateValue,
  parsePromptTemplate,
  previewPromptTemplate,
  renderPromptTemplate,
  renderPromptTemplateStrict,
  validateTemplateVariables,
} from "../src/utils/prompt-templates.ts";

describe("prompt-template parser and escaping (TS)", () => {
  test("parses placeholders, trims inner spaces, and handles escaped braces", () => {
    const body = String.raw`Hello {{ user_name }}, show \{{literal\}} and \\{{ role }}!`;
    const parsed = parsePromptTemplate(body);

    expect(parsed.syntaxErrors).toEqual([]);
    expect(parsed.placeholders).toEqual(["role", "user_name"]);
    expect(parsed.placeholderCount).toBe(2);
    expect(parsed.escapedLiteralCount).toBe(2);

    const rendered = renderPromptTemplateStrict(body, {
      user_name: "Ada",
      role: "builder",
    });
    expect(rendered.ok).toBe(true);
    expect(rendered.rendered).toBe("Hello Ada, show {{literal}} and \\builder!");
    expect(rendered.estimatedTokens).toBeGreaterThan(0);
  });

  test("detects unclosed, stray, nested, empty, and invalid placeholders", () => {
    expect(parsePromptTemplate("Hi {{name").syntaxErrors[0]).toContain("Unclosed");
    expect(parsePromptTemplate("Hi name}}").syntaxErrors[0]).toContain("Unmatched closing");
    expect(parsePromptTemplate("Hi {{a {{b}}}}").syntaxErrors[0]).toContain("Nested");
    expect(parsePromptTemplate("Hi {{   }}").syntaxErrors[0]).toContain("Empty placeholder");
    expect(parsePromptTemplate("Hi {{123bad}}").syntaxErrors[0]).toContain("Invalid placeholder");
    expect(parsePromptTemplate("Hi {{foo bar}}").syntaxErrors[0]).toContain("Invalid placeholder");
  });

  test("escapes interpolated values cleanly for markdown and json modes", () => {
    expect(escapeTemplateValue("a_b *c* [d](e)", "markdown")).toBe(
      "a\\_b \\*c\\* \\[d\\]\\(e\\)",
    );
    expect(escapeTemplateValue('line1\n"quoted"\\path', "json")).toBe(
      'line1\\n\\"quoted\\"\\\\path',
    );

    const tpl = '{"topic":"{{topic}}"}';
    const res = renderPromptTemplateStrict(
      tpl,
      { topic: 'Rust "2026"\nfast' },
      { escape: "json" },
    );
    expect(JSON.parse(res.rendered)).toEqual({ topic: 'Rust "2026"\nfast' });
  });
});

describe("strict variable validation and dry-run preview (TS)", () => {
  test("enforces strict missing and empty variable checks while tracking unused keys", () => {
    const registry = new PromptTemplateRegistry();
    const validation = registry.validate("build-in-public", {
      project: "molt.tui",
      metric: "   ",
      extra_key: "ignored",
    });

    expect(validation.ok).toBe(false);
    expect(validation.missing).toEqual(["takeaway"]);
    expect(validation.emptyValues).toEqual(["metric"]);
    expect(validation.unused).toEqual(["extra_key"]);
    expect(validation.warnings.some((w) => w.includes("extra_key"))).toBe(true);

    const strictUnused = registry.validate(
      "build-in-public",
      {
        project: "molt.tui",
        metric: "10ms cold start",
        takeaway: "keep parsers pure",
        extra_key: "nope",
      },
      { rejectUnused: true },
    );
    expect(strictUnused.ok).toBe(false);
    expect(strictUnused.errors.some((e) => e.includes("Unused variable 'extra_key'"))).toBe(true);
  });

  test("applies defaults deterministically and supports dry-run preview without throwing", () => {
    const registry = new PromptTemplateRegistry();
    const preview = registry.preview("social-post", {
      persona: "a systems engineer",
      topic: "deterministic evals",
    });

    expect(preview.dryRun).toBe(true);
    expect(preview.templateId).toBe("social-post");
    expect(preview.ok).toBe(false);
    expect(preview.validation.missing).toEqual(["pattern"]);
    expect(preview.usedDefaults).toEqual(["learnings", "max_chars"]);
    expect(preview.previewText).toContain("Pattern: [MISSING:pattern]");
    expect(preview.previewText).toContain("Character limit: 240");
    expect(preview.placeholderCount).toBe(5);
    expect(preview.estimatedTokens).toBeGreaterThan(0);

    const full = registry.renderStrict("social-post", {
      persona: "a systems engineer",
      topic: "deterministic evals",
      pattern: "bold-claim",
    });
    expect(full.ok).toBe(true);
    expect(full.usedDefaults).toEqual(["learnings", "max_chars"]);
    expect(full.resolvedVariables.pattern).toBe("bold-claim");
  });

  test("registry validates templates on registration and throws PromptTemplateError on strict errors", () => {
    const registry = new PromptTemplateRegistry();
    expect(registry.list().length).toBe(DEFAULT_PROMPT_TEMPLATES.length);
    expect(registry.list("reply").map((t) => t.id)).toEqual(["trend-reply"]);

    expect(() =>
      registry.register({
        id: "../bad",
        name: "Bad",
        description: "Invalid ID",
        category: "custom",
        body: "Hello {{name}}",
      }),
    ).toThrow(PromptTemplateError);

    expect(() =>
      registry.register({
        id: "broken-syntax",
        name: "Broken",
        description: "Unclosed brace",
        category: "custom",
        body: "Hello {{name",
      }),
    ).toThrow(PromptTemplateError);

    expect(() =>
      registry.renderStrict("trend-reply", { handle: "dev" }),
    ).toThrow(PromptTemplateError);

    const nonStrict = renderPromptTemplate("Hi {{name}}", {}, { strict: false });
    expect(nonStrict.ok).toBe(true);
    expect(nonStrict.rendered).toBe("Hi {{name}}");
    expect(nonStrict.validation.warnings.length).toBe(1);

    const previewInline = previewPromptTemplate("Hi {{name}}", {});
    expect(previewInline.templateId).toBe("inline");
    expect(previewInline.previewText).toBe("Hi [MISSING:name]");

    const allowEmptyCheck = validateTemplateVariables(
      "Hi {{name}}",
      { name: "" },
      { allowEmpty: true },
    );
    expect(allowEmptyCheck.ok).toBe(true);
    expect(allowEmptyCheck.emptyValues).toEqual([]);
  });
});

"""Unit tests for deterministic Python prompt-template library and interpolation validator."""

import json

import pytest

from agents.core.prompt_templates import (
    DEFAULT_PROMPT_TEMPLATES,
    PromptTemplate,
    PromptTemplateError,
    PromptTemplateRegistry,
    escape_template_value,
    parse_prompt_template,
    preview_prompt_template,
    render_prompt_template,
    render_prompt_template_strict,
    validate_template_variables,
)


def test_parse_placeholders_and_escaped_braces():
    body = r"Hello {{ user_name }}, show \{{literal\}} and \\{{ role }}!"
    parsed = parse_prompt_template(body)

    assert parsed.syntax_errors == ()
    assert parsed.placeholders == ("role", "user_name")
    assert parsed.placeholder_count == 2
    assert parsed.escaped_literal_count == 2

    res = render_prompt_template_strict(body, {"user_name": "Ada", "role": "builder"})
    assert res.ok is True
    assert res.rendered == "Hello Ada, show {{literal}} and \\builder!"
    assert res.estimated_tokens > 0


def test_detects_syntax_errors():
    assert "Unclosed" in parse_prompt_template("Hi {{name").syntax_errors[0]
    assert "Unmatched closing" in parse_prompt_template("Hi name}}").syntax_errors[0]
    assert "Nested" in parse_prompt_template("Hi {{a {{b}}}}").syntax_errors[0]
    assert "Empty placeholder" in parse_prompt_template("Hi {{   }}").syntax_errors[0]
    assert "Invalid placeholder" in parse_prompt_template("Hi {{123bad}}").syntax_errors[0]
    assert "Invalid placeholder" in parse_prompt_template("Hi {{foo bar}}").syntax_errors[0]


def test_escape_modes_markdown_and_json():
    assert escape_template_value("a_b *c* [d](e)", "markdown") == r"a\_b \*c\* \[d\]\(e\)"
    assert escape_template_value('line1\n"quoted"\\path', "json") == r"line1\n\"quoted\"\\path"

    tpl = '{"topic":"{{topic}}"}'
    res = render_prompt_template_strict(tpl, {"topic": 'Rust "2026"\nfast'}, escape="json")
    assert json.loads(res.rendered) == {"topic": 'Rust "2026"\nfast'}


def test_strict_validation_missing_empty_and_unused():
    registry = PromptTemplateRegistry()
    validation = registry.validate(
        "build-in-public",
        {"project": "molt.tui", "metric": "   ", "extra_key": "ignored"},
    )
    assert validation.ok is False
    assert validation.missing == ("takeaway",)
    assert validation.empty_values == ("metric",)
    assert validation.unused == ("extra_key",)
    assert any("extra_key" in w for w in validation.warnings)

    strict_unused = registry.validate(
        "build-in-public",
        {
            "project": "molt.tui",
            "metric": "10ms cold start",
            "takeaway": "keep parsers pure",
            "extra_key": "nope",
        },
        reject_unused=True,
    )
    assert strict_unused.ok is False
    assert any("Unused variable 'extra_key'" in e for e in strict_unused.errors)

    allow_empty = validate_template_variables("Hi {{name}}", {"name": ""}, allow_empty=True)
    assert allow_empty.ok is True
    assert allow_empty.empty_values == ()


def test_defaults_and_dry_run_preview():
    registry = PromptTemplateRegistry()
    preview = registry.preview(
        "social-post",
        {"persona": "a systems engineer", "topic": "deterministic evals"},
    )
    assert preview.dry_run is True
    assert preview.template_id == "social-post"
    assert preview.ok is False
    assert preview.validation.missing == ("pattern",)
    assert preview.used_defaults == ("learnings", "max_chars")
    assert "Pattern: [MISSING:pattern]" in preview.preview_text
    assert "Character limit: 240" in preview.preview_text
    assert preview.placeholder_count == 5
    assert preview.estimated_tokens > 0

    full = registry.render_strict(
        "social-post",
        {
            "persona": "a systems engineer",
            "topic": "deterministic evals",
            "pattern": "bold-claim",
        },
    )
    assert full.ok is True
    assert full.used_defaults == ("learnings", "max_chars")
    assert full.resolved_variables["pattern"] == "bold-claim"


def test_registry_guards_and_inline_preview():
    registry = PromptTemplateRegistry()
    assert len(registry.list()) == len(DEFAULT_PROMPT_TEMPLATES)
    assert [t.id for t in registry.list("reply")] == ["trend-reply"]

    with pytest.raises(PromptTemplateError):
        registry.register(
            PromptTemplate(
                id="../bad",
                name="Bad",
                description="Invalid ID",
                category="custom",
                body="Hi {{name}}",
            )
        )

    with pytest.raises(PromptTemplateError):
        registry.register(
            PromptTemplate(
                id="broken-syntax",
                name="Broken",
                description="Unclosed brace",
                category="custom",
                body="Hi {{name",
            )
        )

    with pytest.raises(PromptTemplateError):
        registry.render_strict("trend-reply", {"handle": "dev"})

    non_strict = render_prompt_template("Hi {{name}}", {}, strict=False)
    assert non_strict.ok is True
    assert non_strict.rendered == "Hi {{name}}"
    assert len(non_strict.validation.warnings) == 1

    inline_preview = preview_prompt_template("Hi {{name}}", {})
    assert inline_preview.template_id == "inline"
    assert inline_preview.preview_text == "Hi [MISSING:name]"

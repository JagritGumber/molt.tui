"""Deterministic prompt-template library, placeholder parser, and interpolation validator.

Cross-runtime parity with src/utils/prompt-templates.ts.
"""

from __future__ import annotations

import json
import math
import re
from dataclasses import dataclass, field
from typing import Any, Mapping, Optional, Sequence, Union

from agents.core.token_budget import estimate_tokens

VALID_VAR_NAME_RE = re.compile(r"^[a-zA-Z_][a-zA-Z0-9_.-]*$")
SAFE_TEMPLATE_ID_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9._-]*$")
MARKDOWN_SPECIAL_RE = re.compile(r"([\\`*_[\](){}#+\-!|<>])")
VALID_ESCAPE_MODES = frozenset({"none", "markdown", "json"})
VALID_CATEGORIES = frozenset({"social", "reply", "system", "analysis", "custom"})


class PromptTemplateError(ValueError):
    """Raised when template registration or strict rendering fails validation."""

    def __init__(self, message: str, errors: Sequence[str] = ()):
        super().__init__(message)
        self.errors = tuple(errors)


@dataclass(frozen=True)
class TemplateVariableSpec:
    name: str
    required: Optional[bool] = None
    default_value: Optional[str] = None
    description: str = ""
    allow_empty: Optional[bool] = None


@dataclass(frozen=True)
class PromptTemplate:
    id: str
    name: str
    description: str
    category: str
    body: str
    variables: tuple[TemplateVariableSpec, ...] = ()
    default_escape: str = "none"
    tags: tuple[str, ...] = ()


@dataclass(frozen=True)
class TemplateToken:
    kind: str  # "text" or "variable"
    value: str = ""
    escaped_literal: bool = False
    name: str = ""
    raw: str = ""
    start: int = 0
    end: int = 0


@dataclass(frozen=True)
class ParsedPromptTemplate:
    tokens: tuple[TemplateToken, ...]
    placeholders: tuple[str, ...]
    placeholder_count: int
    escaped_literal_count: int
    syntax_errors: tuple[str, ...]


@dataclass(frozen=True)
class TemplateValidationResult:
    ok: bool
    placeholders: tuple[str, ...]
    required_variables: tuple[str, ...]
    optional_variables: tuple[str, ...]
    missing: tuple[str, ...]
    empty_values: tuple[str, ...]
    unused: tuple[str, ...]
    syntax_errors: tuple[str, ...]
    errors: tuple[str, ...]
    warnings: tuple[str, ...]


@dataclass(frozen=True)
class TemplateRenderResult:
    ok: bool
    rendered: str
    estimated_tokens: int
    validation: TemplateValidationResult
    used_defaults: tuple[str, ...]
    resolved_variables: dict[str, str]
    escape_mode: str


@dataclass(frozen=True)
class TemplatePreviewResult:
    template_id: str
    dry_run: bool
    ok: bool
    rendered: str
    preview_text: str
    estimated_tokens: int
    validation: TemplateValidationResult
    used_defaults: tuple[str, ...]
    resolved_variables: dict[str, str] = field(default_factory=dict)
    escape_mode: str = "none"
    placeholder_count: int = 0
    escaped_literal_count: int = 0


def is_valid_template_variable_name(name: str) -> bool:
    return isinstance(name, str) and bool(VALID_VAR_NAME_RE.match(name))


def is_valid_template_id(template_id: str) -> bool:
    return (
        isinstance(template_id, str)
        and bool(SAFE_TEMPLATE_ID_RE.match(template_id))
        and ".." not in template_id
    )


def escape_template_value(value: str, mode: str = "none") -> str:
    if mode == "none":
        return value
    if mode == "markdown":
        return MARKDOWN_SPECIAL_RE.sub(r"\\\1", value)
    if mode == "json":
        return json.dumps(value, ensure_ascii=False)[1:-1]
    raise ValueError(f"Unsupported escape mode: {mode}")


def _coerce_variable_value(value: Any) -> Optional[str]:
    if value is None:
        return None
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, str):
        return value
    if isinstance(value, int):
        return str(value)
    if isinstance(value, float):
        if not math.isfinite(value):
            return None
        return str(int(value)) if value.is_integer() else str(value)
    return str(value)


def parse_prompt_template(body: str) -> ParsedPromptTemplate:
    """Deterministic single-pass scanner matching TS parsePromptTemplate."""
    tokens: list[TemplateToken] = []
    placeholder_set: set[str] = set()
    syntax_errors: list[str] = []
    placeholder_count = 0
    escaped_literal_count = 0

    text_buf: list[str] = []

    def flush_text() -> None:
        if text_buf:
            tokens.append(TemplateToken(kind="text", value="".join(text_buf)))
            text_buf.clear()

    i = 0
    length = len(body)

    while i < length:
        if (
            body[i] == "\\"
            and i + 1 < length
            and body[i + 1] == "\\"
            and (body.startswith("{{", i + 2) or body.startswith("}}", i + 2))
        ):
            text_buf.append("\\")
            i += 2
            continue

        if body[i] == "\\" and body.startswith("{{", i + 1):
            flush_text()
            tokens.append(TemplateToken(kind="text", value="{{", escaped_literal=True))
            escaped_literal_count += 1
            i += 3
            continue

        if body[i] == "\\" and body.startswith("}}", i + 1):
            flush_text()
            tokens.append(TemplateToken(kind="text", value="}}", escaped_literal=True))
            escaped_literal_count += 1
            i += 3
            continue

        if body.startswith("}}", i):
            syntax_errors.append(f"Unmatched closing '}}}}' at offset {i}")
            text_buf.append("}}")
            i += 2
            continue

        if body.startswith("{{", i):
            start = i
            close_idx = body.find("}}", i + 2)
            next_open_idx = body.find("{{", i + 2)

            if close_idx == -1:
                syntax_errors.append(f"Unclosed placeholder '{{{{' at offset {start}")
                text_buf.append(body[start:])
                break

            if next_open_idx != -1 and next_open_idx < close_idx:
                syntax_errors.append(f"Nested '{{{{' inside placeholder starting at offset {start}")
                text_buf.append(body[start:next_open_idx])
                i = next_open_idx
                continue

            raw_inner = body[i + 2 : close_idx]
            trimmed = raw_inner.strip()
            raw_token = body[start : close_idx + 2]

            if not trimmed:
                syntax_errors.append(f"Empty placeholder '{{{{}}}}' at offset {start}")
                text_buf.append(raw_token)
                i = close_idx + 2
                continue

            if not is_valid_template_variable_name(trimmed):
                syntax_errors.append(
                    f"Invalid placeholder variable name '{trimmed}' at offset {start}"
                )
                text_buf.append(raw_token)
                i = close_idx + 2
                continue

            flush_text()
            tokens.append(
                TemplateToken(
                    kind="variable",
                    name=trimmed,
                    raw=raw_token,
                    start=start,
                    end=close_idx + 2,
                )
            )
            placeholder_set.add(trimmed)
            placeholder_count += 1
            i = close_idx + 2
            continue

        text_buf.append(body[i])
        i += 1

    flush_text()

    return ParsedPromptTemplate(
        tokens=tuple(tokens),
        placeholders=tuple(sorted(placeholder_set)),
        placeholder_count=placeholder_count,
        escaped_literal_count=escaped_literal_count,
        syntax_errors=tuple(syntax_errors),
    )


def _extract_template_parts(
    template: Union[PromptTemplate, str],
) -> tuple[str, dict[str, TemplateVariableSpec], str]:
    if isinstance(template, str):
        return template, {}, "none"
    spec_map = {spec.name: spec for spec in template.variables}
    return template.body, spec_map, template.default_escape or "none"


def validate_template_variables(
    template: Union[PromptTemplate, str],
    variables: Optional[Mapping[str, Any]] = None,
    *,
    strict: bool = True,
    reject_unused: bool = False,
    allow_empty: bool = False,
) -> TemplateValidationResult:
    vars_map = variables if variables is not None else {}
    body, spec_map, _ = _extract_template_parts(template)
    parsed = parse_prompt_template(body)

    placeholder_set = set(parsed.placeholders)
    all_known_vars = sorted(placeholder_set | set(spec_map.keys()))

    required_vars: list[str] = []
    optional_vars: list[str] = []
    for name in all_known_vars:
        spec = spec_map.get(name)
        if spec is not None:
            has_default = spec.default_value is not None
            is_req = spec.required if spec.required is not None else (not has_default)
            if is_req and not has_default:
                required_vars.append(name)
            else:
                optional_vars.append(name)
        else:
            required_vars.append(name)

    missing: list[str] = []
    empty_values: list[str] = []
    unused: list[str] = []
    errors: list[str] = list(parsed.syntax_errors)
    warnings: list[str] = []

    for spec in spec_map.values():
        if not is_valid_template_variable_name(spec.name):
            errors.append(f"Invalid declared variable name '{spec.name}'")
        if spec.name not in placeholder_set:
            warnings.append(f"Declared variable '{spec.name}' is not referenced in template body")

    for name in required_vars:
        raw_val = vars_map.get(name) if name in vars_map else None
        coerced = _coerce_variable_value(raw_val)
        if coerced is None:
            missing.append(name)
            continue
        spec = spec_map.get(name)
        var_allow_empty = (
            spec.allow_empty if (spec is not None and spec.allow_empty is not None) else allow_empty
        )
        if not var_allow_empty and len(coerced.strip()) == 0:
            empty_values.append(name)

    known_set = set(all_known_vars)
    for key in sorted(vars_map.keys()):
        if key not in known_set:
            unused.append(key)

    for name in missing:
        if strict:
            errors.append(f"Missing required variable '{name}'")
        else:
            warnings.append(f"Missing variable '{name}'")

    for name in empty_values:
        if strict:
            errors.append(f"Empty value for required variable '{name}'")
        else:
            warnings.append(f"Empty value for variable '{name}'")

    for name in unused:
        msg = f"Unused variable '{name}' not present in template"
        if reject_unused:
            errors.append(msg)
        else:
            warnings.append(msg)

    return TemplateValidationResult(
        ok=len(errors) == 0,
        placeholders=parsed.placeholders,
        required_variables=tuple(required_vars),
        optional_variables=tuple(optional_vars),
        missing=tuple(missing),
        empty_values=tuple(empty_values),
        unused=tuple(unused),
        syntax_errors=parsed.syntax_errors,
        errors=tuple(errors),
        warnings=tuple(warnings),
    )


def render_prompt_template(
    template: Union[PromptTemplate, str],
    variables: Optional[Mapping[str, Any]] = None,
    *,
    strict: bool = True,
    reject_unused: bool = False,
    allow_empty: bool = False,
    escape: Optional[str] = None,
    missing_placeholder: Optional[str] = None,
) -> TemplateRenderResult:
    vars_map = variables if variables is not None else {}
    body, spec_map, default_escape = _extract_template_parts(template)
    escape_mode = escape if escape is not None else default_escape
    if escape_mode not in VALID_ESCAPE_MODES:
        raise ValueError(f"Unsupported escape mode: {escape_mode}")

    parsed = parse_prompt_template(body)
    validation = validate_template_variables(
        template,
        vars_map,
        strict=strict,
        reject_unused=reject_unused,
        allow_empty=allow_empty,
    )

    used_defaults: set[str] = set()
    resolved_lookup: dict[str, str] = {}

    for name in parsed.placeholders:
        spec = spec_map.get(name)
        raw_val = vars_map.get(name) if name in vars_map else None
        coerced = _coerce_variable_value(raw_val)
        if coerced is not None:
            resolved_lookup[name] = escape_template_value(coerced, escape_mode)
        elif spec is not None and spec.default_value is not None:
            resolved_lookup[name] = escape_template_value(spec.default_value, escape_mode)
            used_defaults.add(name)

    pieces: list[str] = []
    for token in parsed.tokens:
        if token.kind == "text":
            pieces.append(token.value)
            continue
        if token.name in resolved_lookup:
            pieces.append(resolved_lookup[token.name])
        elif missing_placeholder is not None:
            pieces.append(missing_placeholder.replace("{name}", token.name))
        else:
            pieces.append(token.raw)

    rendered = "".join(pieces)
    resolved_sorted = {k: resolved_lookup[k] for k in sorted(resolved_lookup.keys())}

    return TemplateRenderResult(
        ok=validation.ok,
        rendered=rendered,
        estimated_tokens=estimate_tokens(rendered),
        validation=validation,
        used_defaults=tuple(sorted(used_defaults)),
        resolved_variables=resolved_sorted,
        escape_mode=escape_mode,
    )


def render_prompt_template_strict(
    template: Union[PromptTemplate, str],
    variables: Optional[Mapping[str, Any]] = None,
    *,
    reject_unused: bool = False,
    allow_empty: bool = False,
    escape: Optional[str] = None,
) -> TemplateRenderResult:
    result = render_prompt_template(
        template,
        variables,
        strict=True,
        reject_unused=reject_unused,
        allow_empty=allow_empty,
        escape=escape,
    )
    if not result.ok:
        label = "inline-template" if isinstance(template, str) else template.id
        raise PromptTemplateError(
            f"Template '{label}' validation failed: {'; '.join(result.validation.errors)}",
            result.validation.errors,
        )
    return result


def preview_prompt_template(
    template: Union[PromptTemplate, str],
    variables: Optional[Mapping[str, Any]] = None,
    *,
    strict: bool = True,
    reject_unused: bool = False,
    allow_empty: bool = False,
    escape: Optional[str] = None,
    missing_placeholder: str = "[MISSING:{name}]",
) -> TemplatePreviewResult:
    body, _, _ = _extract_template_parts(template)
    parsed = parse_prompt_template(body)
    template_id = "inline" if isinstance(template, str) else template.id

    render_result = render_prompt_template(
        template,
        variables,
        strict=strict,
        reject_unused=reject_unused,
        allow_empty=allow_empty,
        escape=escape,
        missing_placeholder=missing_placeholder,
    )

    return TemplatePreviewResult(
        template_id=template_id,
        dry_run=True,
        ok=render_result.ok,
        rendered=render_result.rendered,
        preview_text=render_result.rendered,
        estimated_tokens=render_result.estimated_tokens,
        validation=render_result.validation,
        used_defaults=render_result.used_defaults,
        resolved_variables=render_result.resolved_variables,
        escape_mode=render_result.escape_mode,
        placeholder_count=parsed.placeholder_count,
        escaped_literal_count=parsed.escaped_literal_count,
    )


DEFAULT_PROMPT_TEMPLATES: tuple[PromptTemplate, ...] = (
    PromptTemplate(
        id="social-post",
        name="Social Post Draft",
        description="Draft a concise, high-signal social post using a selected playbook pattern.",
        category="social",
        tags=("twitter", "moltbook", "draft"),
        default_escape="none",
        variables=(
            TemplateVariableSpec(
                name="persona", required=True, description="Agent voice and identity summary"
            ),
            TemplateVariableSpec(
                name="topic", required=True, description="Primary subject or signal to discuss"
            ),
            TemplateVariableSpec(
                name="pattern", required=True, description="Playbook pattern name or structure"
            ),
            TemplateVariableSpec(
                name="max_chars",
                default_value="240",
                description="Maximum output character limit",
            ),
            TemplateVariableSpec(
                name="learnings",
                default_value="None",
                allow_empty=True,
                description="Retrieved agent memory notes and constraints",
            ),
        ),
        body="\n".join(
            [
                "You are {{persona}}.",
                "Write one concise social post about: {{topic}}",
                "Pattern: {{pattern}}",
                "Character limit: {{max_chars}}",
                "Memory notes: {{learnings}}",
            ]
        ),
    ),
    PromptTemplate(
        id="trend-reply",
        name="First-Mover Trend Reply",
        description="Generate a sharp reply to an active trending post or thread.",
        category="reply",
        tags=("reply", "trends", "twitter"),
        default_escape="none",
        variables=(
            TemplateVariableSpec(
                name="handle", required=True, description="Account handle replying"
            ),
            TemplateVariableSpec(
                name="trend_summary", required=True, description="Summary of the trending post"
            ),
            TemplateVariableSpec(
                name="angle",
                required=True,
                description="Specific technical insight or counterpoint",
            ),
            TemplateVariableSpec(
                name="tone", default_value="sharp and concise", description="Target voice tone"
            ),
        ),
        body="\n".join(
            [
                "Replying as @{{handle}} with tone: {{tone}}.",
                "Trending context: {{trend_summary}}",
                "Key angle: {{angle}}",
                "Keep it specific, no hashtags, and avoid hype.",
            ]
        ),
    ),
    PromptTemplate(
        id="build-in-public",
        name="Build-in-Public Update",
        description="Draft a concrete builder update anchored by a real metric and takeaway.",
        category="social",
        tags=("builder", "shipping", "metrics"),
        default_escape="none",
        variables=(
            TemplateVariableSpec(
                name="project", required=True, description="Project or subsystem name"
            ),
            TemplateVariableSpec(
                name="metric",
                required=True,
                description="Concrete benchmark or delivery number",
            ),
            TemplateVariableSpec(
                name="takeaway",
                required=True,
                description="Lesson learned or architectural insight",
            ),
            TemplateVariableSpec(
                name="stack", default_value="TypeScript and Python", description="Technology stack"
            ),
        ),
        body="\n".join(
            [
                "Project: {{project}} ({{stack}})",
                "Concrete result: {{metric}}",
                "Key takeaway: {{takeaway}}",
            ]
        ),
    ),
    PromptTemplate(
        id="agent-system",
        name="Agent System Prompt",
        description="Assemble a deterministic agent system prompt with constraints and memory.",
        category="system",
        tags=("agent", "system", "prompt"),
        default_escape="none",
        variables=(
            TemplateVariableSpec(
                name="agent_name", required=True, description="Agent display name"
            ),
            TemplateVariableSpec(name="bio", required=True, description="Short role description"),
            TemplateVariableSpec(
                name="style", default_value="direct and technical", description="Writing style"
            ),
            TemplateVariableSpec(
                name="constraints",
                default_value="Stay factual and concise.",
                description="Guardrails",
            ),
            TemplateVariableSpec(
                name="learnings",
                default_value="",
                allow_empty=True,
                description="Memory context",
            ),
        ),
        body="\n".join(
            [
                "Agent: {{agent_name}}",
                "Role: {{bio}}",
                "Style: {{style}}",
                "Constraints: {{constraints}}",
                "Learnings: {{learnings}}",
            ]
        ),
    ),
)


class PromptTemplateRegistry:
    """In-memory deterministic registry for named prompt templates."""

    def __init__(self, initial_templates: Sequence[PromptTemplate] = DEFAULT_PROMPT_TEMPLATES):
        self._templates: dict[str, PromptTemplate] = {}
        for tpl in initial_templates:
            self.register(tpl)

    def register(self, template: PromptTemplate) -> None:
        if not is_valid_template_id(template.id):
            raise PromptTemplateError(f"Invalid template ID '{template.id}'")
        if template.category not in VALID_CATEGORIES:
            raise PromptTemplateError(f"Invalid template category '{template.category}'")
        if template.default_escape not in VALID_ESCAPE_MODES:
            raise PromptTemplateError(f"Invalid default escape mode '{template.default_escape}'")
        parsed = parse_prompt_template(template.body)
        if parsed.syntax_errors:
            raise PromptTemplateError(
                f"Template '{template.id}' has syntax errors: {'; '.join(parsed.syntax_errors)}",
                parsed.syntax_errors,
            )
        self._templates[template.id] = template

    def get(self, template_id: str) -> Optional[PromptTemplate]:
        return self._templates.get(template_id)

    def has(self, template_id: str) -> bool:
        return template_id in self._templates

    def remove(self, template_id: str) -> bool:
        return self._templates.pop(template_id, None) is not None

    def list(self, category: Optional[str] = None) -> list[PromptTemplate]:
        ordered = [self._templates[k] for k in sorted(self._templates.keys())]
        if category is not None:
            return [t for t in ordered if t.category == category]
        return ordered

    def validate(
        self,
        template_id: str,
        variables: Optional[Mapping[str, Any]] = None,
        *,
        strict: bool = True,
        reject_unused: bool = False,
        allow_empty: bool = False,
    ) -> TemplateValidationResult:
        tpl = self._templates.get(template_id)
        if tpl is None:
            raise PromptTemplateError(f"Unknown prompt template '{template_id}'")
        return validate_template_variables(
            tpl,
            variables,
            strict=strict,
            reject_unused=reject_unused,
            allow_empty=allow_empty,
        )

    def render(
        self,
        template_id: str,
        variables: Optional[Mapping[str, Any]] = None,
        *,
        strict: bool = True,
        reject_unused: bool = False,
        allow_empty: bool = False,
        escape: Optional[str] = None,
        missing_placeholder: Optional[str] = None,
    ) -> TemplateRenderResult:
        tpl = self._templates.get(template_id)
        if tpl is None:
            raise PromptTemplateError(f"Unknown prompt template '{template_id}'")
        return render_prompt_template(
            tpl,
            variables,
            strict=strict,
            reject_unused=reject_unused,
            allow_empty=allow_empty,
            escape=escape,
            missing_placeholder=missing_placeholder,
        )

    def render_strict(
        self,
        template_id: str,
        variables: Optional[Mapping[str, Any]] = None,
        *,
        reject_unused: bool = False,
        allow_empty: bool = False,
        escape: Optional[str] = None,
    ) -> TemplateRenderResult:
        tpl = self._templates.get(template_id)
        if tpl is None:
            raise PromptTemplateError(f"Unknown prompt template '{template_id}'")
        return render_prompt_template_strict(
            tpl,
            variables,
            reject_unused=reject_unused,
            allow_empty=allow_empty,
            escape=escape,
        )

    def preview(
        self,
        template_id: str,
        variables: Optional[Mapping[str, Any]] = None,
        *,
        strict: bool = True,
        reject_unused: bool = False,
        allow_empty: bool = False,
        escape: Optional[str] = None,
        missing_placeholder: str = "[MISSING:{name}]",
    ) -> TemplatePreviewResult:
        tpl = self._templates.get(template_id)
        if tpl is None:
            raise PromptTemplateError(f"Unknown prompt template '{template_id}'")
        return preview_prompt_template(
            tpl,
            variables,
            strict=strict,
            reject_unused=reject_unused,
            allow_empty=allow_empty,
            escape=escape,
            missing_placeholder=missing_placeholder,
        )

"""Deterministic prompt-variable and tone-constraint matrix validator.

Validates multi-platform draft variants (X, Moltbook, Bluesky) across variable sets
against template, length, entity, and voice/tone constraints offline.
Cross-runtime parity with src/agents/prompt-matrix.ts.
"""

from __future__ import annotations

import math
import re
from dataclasses import dataclass, field
from typing import Any, Literal, Mapping, Optional, Sequence

from agents.core.draft_linter import lint_draft
from agents.core.entities import DomainPolicy, extract_entities
from agents.core.prompt_templates import (
    PromptTemplate,
    TemplateVariableSpec,
    render_prompt_template,
)

MatrixPlatform = Literal["x", "moltbook", "bluesky"]
MATRIX_PLATFORMS: tuple[MatrixPlatform, ...] = ("x", "moltbook", "bluesky")

ToneProfileName = Literal["builder", "concise", "analytical", "conversational", "announcement"]
TONE_PROFILES: tuple[ToneProfileName, ...] = (
    "builder",
    "concise",
    "analytical",
    "conversational",
    "announcement",
)

MatrixIssueCategory = Literal["variable", "length", "entity", "voice"]
MatrixIssueSeverity = Literal["error", "warning"]

_URL_STRIP_RE = re.compile(r"https?://\S+")
_ALL_CAPS_WORD_RE = re.compile(r"\b[A-Z]{3,}\b")
_SENTENCE_SPLIT_RE = re.compile(r"[.!?\n]+")
_WORD_TOKEN_RE = re.compile(r"[A-Za-z0-9_'-]+")


@dataclass(frozen=True)
class PlatformConstraintSpec:
    platform: MatrixPlatform
    min_chars: int
    max_chars: int
    x_url_weighting: bool
    max_urls: int
    max_mentions: int
    max_hashtags: int
    max_emoji: int
    max_exclamations: int
    max_all_caps_words: int
    max_questions: int
    disallow_em_dash: bool
    disallow_en_dash: bool


@dataclass(frozen=True)
class ToneConstraintSpec:
    name: ToneProfileName
    max_exclamations: int
    max_emoji: int
    max_all_caps_words: int
    max_avg_sentence_words: float
    strict_hype: bool
    forbidden_phrases: tuple[str, ...] = ()


@dataclass(frozen=True)
class VariantConstraintOverrides:
    min_chars: Optional[int] = None
    max_chars: Optional[int] = None
    x_url_weighting: Optional[bool] = None
    max_urls: Optional[int] = None
    require_url: Optional[bool] = None
    max_mentions: Optional[int] = None
    max_hashtags: Optional[int] = None
    max_emoji: Optional[int] = None
    max_exclamations: Optional[int] = None
    max_all_caps_words: Optional[int] = None
    max_avg_sentence_words: Optional[float] = None
    max_questions: Optional[int] = None
    require_question: Optional[bool] = None
    disallow_em_dash: Optional[bool] = None
    disallow_en_dash: Optional[bool] = None
    strict_hype: Optional[bool] = None
    forbidden_phrases: tuple[str, ...] = ()
    required_terms: tuple[str, ...] = ()
    required_mentions: tuple[str, ...] = ()
    required_hashtags: tuple[str, ...] = ()
    domain_policy: Optional[DomainPolicy] = None


@dataclass(frozen=True)
class EffectiveVariantConstraints:
    min_chars: int
    max_chars: int
    x_url_weighting: bool
    max_urls: int
    require_url: bool
    max_mentions: int
    max_hashtags: int
    max_emoji: int
    max_exclamations: int
    max_all_caps_words: int
    max_avg_sentence_words: float
    max_questions: int
    require_question: bool
    disallow_em_dash: bool
    disallow_en_dash: bool
    strict_hype: bool
    forbidden_phrases: tuple[str, ...]
    required_terms: tuple[str, ...]
    required_mentions: tuple[str, ...]
    required_hashtags: tuple[str, ...]
    domain_policy: Optional[DomainPolicy] = None


@dataclass(frozen=True)
class PlatformVariantSpec:
    platform: MatrixPlatform
    template: str
    variant_id: Optional[str] = None
    tone: Optional[ToneProfileName] = None
    variables: tuple[TemplateVariableSpec, ...] = ()
    constraints: Optional[VariantConstraintOverrides] = None


@dataclass(frozen=True)
class VariableMatrixCase:
    case_id: str
    variables: Mapping[str, Any]
    tone: Optional[ToneProfileName] = None
    required_terms: tuple[str, ...] = ()
    forbidden_terms: tuple[str, ...] = ()
    required_mentions: tuple[str, ...] = ()
    required_hashtags: tuple[str, ...] = ()


@dataclass(frozen=True)
class MatrixCellIssue:
    code: str
    category: MatrixIssueCategory
    severity: MatrixIssueSeverity
    message: str
    actual: Optional[float] = None
    limit: Optional[float] = None
    matches: tuple[str, ...] = ()

    def to_dict(self) -> dict[str, Any]:
        out: dict[str, Any] = {
            "code": self.code,
            "category": self.category,
            "severity": self.severity,
            "message": self.message,
        }
        if self.actual is not None:
            out["actual"] = self.actual
        if self.limit is not None:
            out["limit"] = self.limit
        if self.matches:
            out["matches"] = list(self.matches)
        return out


@dataclass(frozen=True)
class MatrixEntityCounts:
    urls: int
    blocked_urls: int
    mentions: int
    hashtags: int

    def to_dict(self) -> dict[str, int]:
        return {
            "urls": self.urls,
            "blockedUrls": self.blocked_urls,
            "mentions": self.mentions,
            "hashtags": self.hashtags,
        }


@dataclass(frozen=True)
class MatrixVoiceMetrics:
    exclamations: int
    emoji: int
    all_caps_words: int
    avg_sentence_words: float
    questions: int

    def to_dict(self) -> dict[str, Any]:
        return {
            "exclamations": self.exclamations,
            "emoji": self.emoji,
            "allCapsWords": self.all_caps_words,
            "avgSentenceWords": self.avg_sentence_words,
            "questions": self.questions,
        }


@dataclass(frozen=True)
class MatrixCellResult:
    cell_id: str
    variant_id: str
    case_id: str
    platform: MatrixPlatform
    tone: ToneProfileName
    ok: bool
    score: int
    rendered: str
    char_count: int
    max_chars: int
    error_count: int
    warning_count: int
    entity_counts: MatrixEntityCounts
    voice_metrics: MatrixVoiceMetrics
    issues: list[MatrixCellIssue] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return {
            "cellId": self.cell_id,
            "variantId": self.variant_id,
            "caseId": self.case_id,
            "platform": self.platform,
            "tone": self.tone,
            "ok": self.ok,
            "score": self.score,
            "rendered": self.rendered,
            "charCount": self.char_count,
            "maxChars": self.max_chars,
            "errorCount": self.error_count,
            "warningCount": self.warning_count,
            "entityCounts": self.entity_counts.to_dict(),
            "voiceMetrics": self.voice_metrics.to_dict(),
            "issues": [issue.to_dict() for issue in self.issues],
        }


@dataclass(frozen=True)
class PlatformMatrixSummary:
    total: int
    passed: int
    failed: int
    avg_score: float

    def to_dict(self) -> dict[str, Any]:
        return {
            "total": self.total,
            "passed": self.passed,
            "failed": self.failed,
            "avgScore": self.avg_score,
        }


@dataclass(frozen=True)
class PromptMatrixReport:
    ok: bool
    total_cells: int
    passed_cells: int
    failed_cells: int
    error_count: int
    warning_count: int
    pass_rate: float
    by_platform: dict[str, PlatformMatrixSummary]
    by_category: dict[str, int]
    cells: list[MatrixCellResult]

    def to_dict(self) -> dict[str, Any]:
        return {
            "ok": self.ok,
            "totalCells": self.total_cells,
            "passedCells": self.passed_cells,
            "failedCells": self.failed_cells,
            "errorCount": self.error_count,
            "warningCount": self.warning_count,
            "passRate": self.pass_rate,
            "byPlatform": {k: v.to_dict() for k, v in self.by_platform.items()},
            "byCategory": dict(self.by_category),
            "cells": [cell.to_dict() for cell in self.cells],
        }


PLATFORM_MATRIX_PRESETS: dict[MatrixPlatform, PlatformConstraintSpec] = {
    "x": PlatformConstraintSpec(
        platform="x",
        min_chars=10,
        max_chars=280,
        x_url_weighting=True,
        max_urls=2,
        max_mentions=3,
        max_hashtags=2,
        max_emoji=3,
        max_exclamations=2,
        max_all_caps_words=2,
        max_questions=2,
        disallow_em_dash=True,
        disallow_en_dash=False,
    ),
    "moltbook": PlatformConstraintSpec(
        platform="moltbook",
        min_chars=15,
        max_chars=500,
        x_url_weighting=False,
        max_urls=3,
        max_mentions=4,
        max_hashtags=3,
        max_emoji=4,
        max_exclamations=3,
        max_all_caps_words=3,
        max_questions=3,
        disallow_em_dash=True,
        disallow_en_dash=False,
    ),
    "bluesky": PlatformConstraintSpec(
        platform="bluesky",
        min_chars=10,
        max_chars=300,
        x_url_weighting=False,
        max_urls=2,
        max_mentions=3,
        max_hashtags=3,
        max_emoji=3,
        max_exclamations=2,
        max_all_caps_words=2,
        max_questions=2,
        disallow_em_dash=True,
        disallow_en_dash=False,
    ),
}

TONE_CONSTRAINT_PROFILES: dict[ToneProfileName, ToneConstraintSpec] = {
    "builder": ToneConstraintSpec(
        name="builder",
        max_exclamations=1,
        max_emoji=2,
        max_all_caps_words=2,
        max_avg_sentence_words=26,
        strict_hype=True,
        forbidden_phrases=("synergy", "disruptive", "revolutionary", "10x your life"),
    ),
    "concise": ToneConstraintSpec(
        name="concise",
        max_exclamations=1,
        max_emoji=1,
        max_all_caps_words=1,
        max_avg_sentence_words=18,
        strict_hype=True,
        forbidden_phrases=("in conclusion", "it is important to note", "needless to say"),
    ),
    "analytical": ToneConstraintSpec(
        name="analytical",
        max_exclamations=0,
        max_emoji=0,
        max_all_caps_words=2,
        max_avg_sentence_words=28,
        strict_hype=True,
        forbidden_phrases=("trust me", "literally insane", "mind-blowing"),
    ),
    "conversational": ToneConstraintSpec(
        name="conversational",
        max_exclamations=2,
        max_emoji=3,
        max_all_caps_words=2,
        max_avg_sentence_words=24,
        strict_hype=False,
        forbidden_phrases=(),
    ),
    "announcement": ToneConstraintSpec(
        name="announcement",
        max_exclamations=2,
        max_emoji=2,
        max_all_caps_words=2,
        max_avg_sentence_words=24,
        strict_hype=True,
        forbidden_phrases=("stay tuned", "big things coming"),
    ),
}

ALLOWED_TECH_ACRONYMS = frozenset(
    {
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
    }
)


def _round2(value: float) -> float:
    rounded = math.floor(value * 100.0 + 0.5) / 100.0 if value >= 0 else round(value, 2)
    return 0.0 if rounded == 0.0 else rounded


def _normalize_handle_token(raw: str) -> str:
    return raw.strip().lower().lstrip("@")


def _normalize_hashtag_token(raw: str) -> str:
    return raw.strip().lower().lstrip("#")


def _dedupe_lower(items: Sequence[str]) -> tuple[str, ...]:
    seen: set[str] = set()
    out: list[str] = []
    for raw in items:
        cleaned = raw.strip().lower()
        if not cleaned or cleaned in seen:
            continue
        seen.add(cleaned)
        out.append(cleaned)
    return tuple(out)


def normalize_matrix_platform(raw: str) -> MatrixPlatform:
    norm = raw.strip().lower()
    if norm in ("twitter", "x"):
        return "x"
    if norm == "moltbook":
        return "moltbook"
    if norm in ("bluesky", "bsky"):
        return "bluesky"
    raise ValueError(f"Unsupported matrix platform: {raw}. Expected x, moltbook, or bluesky.")


def is_emoji_code_point(cp: int) -> bool:
    return (
        (0x1F300 <= cp <= 0x1F5FF)
        or (0x1F600 <= cp <= 0x1F64F)
        or (0x1F680 <= cp <= 0x1F6FF)
        or (0x1F700 <= cp <= 0x1F77F)
        or (0x1F900 <= cp <= 0x1F9FF)
        or (0x1FA70 <= cp <= 0x1FAFF)
        or (0x2600 <= cp <= 0x26FF)
        or (0x2700 <= cp <= 0x27BF)
    )


def count_emoji(text: str) -> int:
    return sum(1 for ch in text if is_emoji_code_point(ord(ch)))


def extract_shouty_all_caps_words(text: str) -> list[str]:
    without_urls = _URL_STRIP_RE.sub(" ", text)
    return [w for w in _ALL_CAPS_WORD_RE.findall(without_urls) if w not in ALLOWED_TECH_ACRONYMS]


def compute_avg_sentence_words(text: str) -> float:
    without_urls = _URL_STRIP_RE.sub("url", text)
    raw_sentences = [part.strip() for part in _SENTENCE_SPLIT_RE.split(without_urls)]
    sentences = [s for s in raw_sentences if s]
    if not sentences:
        return 0.0
    total_words = sum(len(_WORD_TOKEN_RE.findall(s)) for s in sentences)
    return _round2(total_words / len(sentences))


def resolve_effective_constraints(
    platform: MatrixPlatform,
    tone: ToneProfileName,
    global_overrides: Optional[VariantConstraintOverrides] = None,
    variant_overrides: Optional[VariantConstraintOverrides] = None,
    case_spec: Optional[VariableMatrixCase] = None,
) -> EffectiveVariantConstraints:
    preset = PLATFORM_MATRIX_PRESETS[platform]
    tone_spec = TONE_CONSTRAINT_PROFILES[tone]

    def pick(fallback: Any, g_attr: str) -> Any:
        if variant_overrides is not None:
            v_val = getattr(variant_overrides, g_attr)
            if v_val is not None:
                return v_val
        if global_overrides is not None:
            g_val = getattr(global_overrides, g_attr)
            if g_val is not None:
                return g_val
        return fallback

    forbidden_phrases = _dedupe_lower(
        [
            *tone_spec.forbidden_phrases,
            *(global_overrides.forbidden_phrases if global_overrides else ()),
            *(variant_overrides.forbidden_phrases if variant_overrides else ()),
            *(case_spec.forbidden_terms if case_spec else ()),
        ]
    )
    required_terms = _dedupe_lower(
        [
            *(global_overrides.required_terms if global_overrides else ()),
            *(variant_overrides.required_terms if variant_overrides else ()),
            *(case_spec.required_terms if case_spec else ()),
        ]
    )
    required_mentions = _dedupe_lower(
        [
            *(
                _normalize_handle_token(m)
                for m in (global_overrides.required_mentions if global_overrides else ())
            ),
            *(
                _normalize_handle_token(m)
                for m in (variant_overrides.required_mentions if variant_overrides else ())
            ),
            *(
                _normalize_handle_token(m)
                for m in (case_spec.required_mentions if case_spec else ())
            ),
        ]
    )
    required_hashtags = _dedupe_lower(
        [
            *(
                _normalize_hashtag_token(h)
                for h in (global_overrides.required_hashtags if global_overrides else ())
            ),
            *(
                _normalize_hashtag_token(h)
                for h in (variant_overrides.required_hashtags if variant_overrides else ())
            ),
            *(
                _normalize_hashtag_token(h)
                for h in (case_spec.required_hashtags if case_spec else ())
            ),
        ]
    )

    domain_policy = (
        variant_overrides.domain_policy
        if variant_overrides is not None and variant_overrides.domain_policy is not None
        else (global_overrides.domain_policy if global_overrides is not None else None)
    )

    return EffectiveVariantConstraints(
        min_chars=pick(preset.min_chars, "min_chars"),
        max_chars=pick(preset.max_chars, "max_chars"),
        x_url_weighting=pick(preset.x_url_weighting, "x_url_weighting"),
        max_urls=pick(preset.max_urls, "max_urls"),
        require_url=pick(False, "require_url"),
        max_mentions=pick(preset.max_mentions, "max_mentions"),
        max_hashtags=pick(preset.max_hashtags, "max_hashtags"),
        max_emoji=pick(min(preset.max_emoji, tone_spec.max_emoji), "max_emoji"),
        max_exclamations=pick(
            min(preset.max_exclamations, tone_spec.max_exclamations), "max_exclamations"
        ),
        max_all_caps_words=pick(
            min(preset.max_all_caps_words, tone_spec.max_all_caps_words), "max_all_caps_words"
        ),
        max_avg_sentence_words=pick(tone_spec.max_avg_sentence_words, "max_avg_sentence_words"),
        max_questions=pick(preset.max_questions, "max_questions"),
        require_question=pick(False, "require_question"),
        disallow_em_dash=pick(preset.disallow_em_dash, "disallow_em_dash"),
        disallow_en_dash=pick(preset.disallow_en_dash, "disallow_en_dash"),
        strict_hype=pick(tone_spec.strict_hype, "strict_hype"),
        forbidden_phrases=forbidden_phrases,
        required_terms=required_terms,
        required_mentions=required_mentions,
        required_hashtags=required_hashtags,
        domain_policy=domain_policy,
    )


def validate_matrix_cell(
    variant: PlatformVariantSpec,
    matrix_case: VariableMatrixCase,
    *,
    default_tone: ToneProfileName = "builder",
    global_constraints: Optional[VariantConstraintOverrides] = None,
    recent_posts: Optional[Sequence[str]] = None,
    duplicate_threshold: float = 0.65,
    reject_unused_variables: bool = False,
    allow_empty_variables: bool = False,
    strict: bool = False,
) -> MatrixCellResult:
    platform = normalize_matrix_platform(variant.platform)
    variant_id = (variant.variant_id or "").strip() or f"{platform}-variant"
    case_id = matrix_case.case_id.strip() or "default"
    tone: ToneProfileName = variant.tone or matrix_case.tone or default_tone

    constraints = resolve_effective_constraints(
        platform,
        tone,
        global_constraints,
        variant.constraints,
        matrix_case,
    )

    issues: list[MatrixCellIssue] = []

    tpl = PromptTemplate(
        id=variant_id,
        name=variant_id,
        description=f"{platform} matrix variant",
        category="social",
        body=variant.template,
        variables=variant.variables,
    )
    render_res = render_prompt_template(
        tpl,
        matrix_case.variables,
        strict=False,
        reject_unused=reject_unused_variables,
        allow_empty=allow_empty_variables,
        escape="none",
    )

    for syntax_err in render_res.validation.syntax_errors:
        issues.append(
            MatrixCellIssue(
                code="template_syntax_error",
                category="variable",
                severity="error",
                message=syntax_err,
            )
        )
    if render_res.validation.missing:
        issues.append(
            MatrixCellIssue(
                code="missing_variable",
                category="variable",
                severity="error",
                message=(
                    f"Missing required template variables: "
                    f"{', '.join(render_res.validation.missing)}"
                ),
                matches=tuple(render_res.validation.missing),
            )
        )
    if render_res.validation.empty_values:
        issues.append(
            MatrixCellIssue(
                code="empty_variable",
                category="variable",
                severity="error",
                message=(
                    f"Empty template variable values: "
                    f"{', '.join(render_res.validation.empty_values)}"
                ),
                matches=tuple(render_res.validation.empty_values),
            )
        )
    if render_res.validation.unused:
        issues.append(
            MatrixCellIssue(
                code="unused_variable",
                category="variable",
                severity="error" if reject_unused_variables else "warning",
                message=f"Unused variables supplied: {', '.join(render_res.validation.unused)}",
                matches=tuple(render_res.validation.unused),
            )
        )

    rendered = render_res.rendered.strip()

    lint = lint_draft(
        rendered,
        platform=platform,
        max_chars=constraints.max_chars,
        x_url_weighting=constraints.x_url_weighting,
        disallow_en_dash=constraints.disallow_en_dash,
        strict_hype=constraints.strict_hype,
        recent_posts=recent_posts,
        duplicate_threshold=duplicate_threshold,
    )

    for lint_issue in lint.issues:
        if lint_issue.code == "empty_draft":
            issues.append(
                MatrixCellIssue(
                    code="empty_draft",
                    category="length",
                    severity="error",
                    message=lint_issue.message,
                )
            )
        elif lint_issue.code == "char_limit_overflow":
            issues.append(
                MatrixCellIssue(
                    code="char_limit_overflow",
                    category="length",
                    severity="error",
                    message=lint_issue.message,
                    actual=lint.char_count,
                    limit=constraints.max_chars,
                )
            )
        elif lint_issue.code == "em_dash":
            if constraints.disallow_em_dash:
                issues.append(
                    MatrixCellIssue(
                        code="em_dash_disallowed",
                        category="voice",
                        severity="error",
                        message=lint_issue.message,
                        matches=tuple(lint_issue.matches),
                    )
                )
        elif lint_issue.code == "en_dash":
            issues.append(
                MatrixCellIssue(
                    code="en_dash_disallowed",
                    category="voice",
                    severity="warning",
                    message=lint_issue.message,
                    matches=tuple(lint_issue.matches),
                )
            )
        elif lint_issue.code == "unexpanded_template_var":
            issues.append(
                MatrixCellIssue(
                    code="unexpanded_placeholder",
                    category="variable",
                    severity="error",
                    message=lint_issue.message,
                    matches=tuple(lint_issue.matches),
                )
            )
        elif lint_issue.code == "hype_filler":
            sev: MatrixIssueSeverity = "error" if lint_issue.severity == "error" else "warning"
            issues.append(
                MatrixCellIssue(
                    code="hype_filler",
                    category="voice",
                    severity=sev,
                    message=lint_issue.message,
                    matches=tuple(lint_issue.matches),
                )
            )
        elif lint_issue.code == "near_duplicate":
            issues.append(
                MatrixCellIssue(
                    code="near_duplicate",
                    category="voice",
                    severity="error",
                    message=lint_issue.message,
                )
            )

    if rendered and lint.char_count < constraints.min_chars:
        issues.append(
            MatrixCellIssue(
                code="char_limit_underflow",
                category="length",
                severity="warning",
                message=(
                    f"Draft length ({lint.char_count}) is shorter than minimum "
                    f"({constraints.min_chars}) for {platform}"
                ),
                actual=lint.char_count,
                limit=constraints.min_chars,
            )
        )

    entities = extract_entities(rendered, domain_policy=constraints.domain_policy)

    if entities.blocked_urls:
        issues.append(
            MatrixCellIssue(
                code="blocked_url_domain",
                category="entity",
                severity="error",
                message=(
                    f"Blocked URL domain(s): {', '.join(u.domain for u in entities.blocked_urls)}"
                ),
                actual=len(entities.blocked_urls),
                limit=0,
                matches=tuple(u.raw for u in entities.blocked_urls),
            )
        )
    if len(entities.urls) > constraints.max_urls:
        issues.append(
            MatrixCellIssue(
                code="too_many_urls",
                category="entity",
                severity="error",
                message=(
                    f"Found {len(entities.urls)} URLs, exceeding {platform} limit "
                    f"of {constraints.max_urls}"
                ),
                actual=len(entities.urls),
                limit=constraints.max_urls,
                matches=tuple(u.raw for u in entities.urls),
            )
        )
    if constraints.require_url and not entities.allowed_urls:
        issues.append(
            MatrixCellIssue(
                code="missing_required_url",
                category="entity",
                severity="error",
                message=f"At least one allowed URL is required for {variant_id}",
                actual=0,
                limit=1,
            )
        )
    if len(entities.mentions) > constraints.max_mentions:
        issues.append(
            MatrixCellIssue(
                code="too_many_mentions",
                category="entity",
                severity="error",
                message=(
                    f"Found {len(entities.mentions)} mentions, exceeding {platform} limit "
                    f"of {constraints.max_mentions}"
                ),
                actual=len(entities.mentions),
                limit=constraints.max_mentions,
                matches=tuple(m.raw for m in entities.mentions),
            )
        )
    if len(entities.hashtags) > constraints.max_hashtags:
        issues.append(
            MatrixCellIssue(
                code="too_many_hashtags",
                category="entity",
                severity="error",
                message=(
                    f"Found {len(entities.hashtags)} hashtags, exceeding {platform} limit "
                    f"of {constraints.max_hashtags}"
                ),
                actual=len(entities.hashtags),
                limit=constraints.max_hashtags,
                matches=tuple(h.raw for h in entities.hashtags),
            )
        )

    mention_set = {m.lower() for m in entities.unique_mentions}
    missing_mentions = [req for req in constraints.required_mentions if req not in mention_set]
    if missing_mentions:
        issues.append(
            MatrixCellIssue(
                code="missing_required_mention",
                category="entity",
                severity="error",
                message=(
                    f"Missing required mention(s): {', '.join(f'@{m}' for m in missing_mentions)}"
                ),
                matches=tuple(f"@{m}" for m in missing_mentions),
            )
        )

    hashtag_set = {h.lower() for h in entities.unique_hashtags}
    missing_hashtags = [req for req in constraints.required_hashtags if req not in hashtag_set]
    if missing_hashtags:
        issues.append(
            MatrixCellIssue(
                code="missing_required_hashtag",
                category="entity",
                severity="error",
                message=(
                    f"Missing required hashtag(s): {', '.join(f'#{h}' for h in missing_hashtags)}"
                ),
                matches=tuple(f"#{h}" for h in missing_hashtags),
            )
        )

    without_urls = _URL_STRIP_RE.sub("", rendered)
    exclamations = without_urls.count("!")
    questions = without_urls.count("?")
    emoji = count_emoji(without_urls)
    shouty_words = extract_shouty_all_caps_words(rendered)
    avg_sentence_words = compute_avg_sentence_words(rendered)

    if exclamations > constraints.max_exclamations:
        issues.append(
            MatrixCellIssue(
                code="too_many_exclamations",
                category="voice",
                severity="error",
                message=(
                    f"Found {exclamations} exclamation mark(s), exceeding {tone} tone limit "
                    f"of {constraints.max_exclamations}"
                ),
                actual=exclamations,
                limit=constraints.max_exclamations,
            )
        )
    if emoji > constraints.max_emoji:
        issues.append(
            MatrixCellIssue(
                code="too_many_emoji",
                category="voice",
                severity="error",
                message=(
                    f"Found {emoji} emoji character(s), exceeding {tone} tone limit "
                    f"of {constraints.max_emoji}"
                ),
                actual=emoji,
                limit=constraints.max_emoji,
            )
        )
    if len(shouty_words) > constraints.max_all_caps_words:
        issues.append(
            MatrixCellIssue(
                code="too_many_all_caps",
                category="voice",
                severity="warning",
                message=(
                    f"Found {len(shouty_words)} ALL-CAPS word(s) ({', '.join(shouty_words)}), "
                    f"exceeding limit of {constraints.max_all_caps_words}"
                ),
                actual=len(shouty_words),
                limit=constraints.max_all_caps_words,
                matches=tuple(shouty_words),
            )
        )
    if avg_sentence_words > constraints.max_avg_sentence_words:
        issues.append(
            MatrixCellIssue(
                code="sentence_too_long",
                category="voice",
                severity="warning",
                message=(
                    f"Average sentence length ({avg_sentence_words} words) exceeds {tone} tone "
                    f"limit of {constraints.max_avg_sentence_words}"
                ),
                actual=avg_sentence_words,
                limit=constraints.max_avg_sentence_words,
            )
        )
    if questions > constraints.max_questions:
        issues.append(
            MatrixCellIssue(
                code="too_many_questions",
                category="voice",
                severity="warning",
                message=(
                    f"Found {questions} question mark(s), exceeding limit "
                    f"of {constraints.max_questions}"
                ),
                actual=questions,
                limit=constraints.max_questions,
            )
        )
    if constraints.require_question and questions == 0:
        issues.append(
            MatrixCellIssue(
                code="missing_question",
                category="voice",
                severity="error",
                message="Tone/variant constraint requires at least one question",
                actual=0,
                limit=1,
            )
        )

    lower_rendered = rendered.lower()
    matched_forbidden = [p for p in constraints.forbidden_phrases if p in lower_rendered]
    if matched_forbidden:
        issues.append(
            MatrixCellIssue(
                code="forbidden_phrase",
                category="voice",
                severity="error",
                message=f"Contains forbidden phrase(s): {', '.join(matched_forbidden)}",
                matches=tuple(matched_forbidden),
            )
        )

    missing_terms = [t for t in constraints.required_terms if t not in lower_rendered]
    if missing_terms:
        issues.append(
            MatrixCellIssue(
                code="missing_required_term",
                category="voice",
                severity="error",
                message=f"Missing required term(s): {', '.join(missing_terms)}",
                matches=tuple(missing_terms),
            )
        )

    error_count = sum(1 for issue in issues if issue.severity == "error")
    warning_count = sum(1 for issue in issues if issue.severity == "warning")
    score = max(0, 100 - error_count * 20 - warning_count * 7)
    ok = (error_count == 0 and warning_count == 0) if strict else (error_count == 0)

    return MatrixCellResult(
        cell_id=f"{variant_id}::{case_id}",
        variant_id=variant_id,
        case_id=case_id,
        platform=platform,
        tone=tone,
        ok=ok,
        score=score,
        rendered=rendered,
        char_count=lint.char_count,
        max_chars=constraints.max_chars,
        error_count=error_count,
        warning_count=warning_count,
        entity_counts=MatrixEntityCounts(
            urls=len(entities.urls),
            blocked_urls=len(entities.blocked_urls),
            mentions=len(entities.mentions),
            hashtags=len(entities.hashtags),
        ),
        voice_metrics=MatrixVoiceMetrics(
            exclamations=exclamations,
            emoji=emoji,
            all_caps_words=len(shouty_words),
            avg_sentence_words=avg_sentence_words,
            questions=questions,
        ),
        issues=issues,
    )


def validate_prompt_matrix(
    variants: Sequence[PlatformVariantSpec],
    cases: Sequence[VariableMatrixCase],
    *,
    default_tone: ToneProfileName = "builder",
    global_constraints: Optional[VariantConstraintOverrides] = None,
    recent_posts: Optional[Sequence[str]] = None,
    duplicate_threshold: float = 0.65,
    reject_unused_variables: bool = False,
    allow_empty_variables: bool = False,
    strict: bool = False,
) -> PromptMatrixReport:
    cells: list[MatrixCellResult] = []
    by_category: dict[str, int] = {
        "variable": 0,
        "length": 0,
        "entity": 0,
        "voice": 0,
    }
    platform_buckets: dict[str, list[int]] = {}  # [total, passed, failed, score_sum]

    passed_cells = 0
    error_count = 0
    warning_count = 0

    for v_idx, raw_variant in enumerate(variants):
        variant = PlatformVariantSpec(
            platform=raw_variant.platform,
            template=raw_variant.template,
            variant_id=(raw_variant.variant_id or "").strip()
            or f"{raw_variant.platform}-{v_idx + 1}",
            tone=raw_variant.tone,
            variables=raw_variant.variables,
            constraints=raw_variant.constraints,
        )
        for c_idx, raw_case in enumerate(cases):
            matrix_case = VariableMatrixCase(
                case_id=raw_case.case_id.strip() or f"case-{c_idx + 1}",
                variables=raw_case.variables,
                tone=raw_case.tone,
                required_terms=raw_case.required_terms,
                forbidden_terms=raw_case.forbidden_terms,
                required_mentions=raw_case.required_mentions,
                required_hashtags=raw_case.required_hashtags,
            )
            cell = validate_matrix_cell(
                variant,
                matrix_case,
                default_tone=default_tone,
                global_constraints=global_constraints,
                recent_posts=recent_posts,
                duplicate_threshold=duplicate_threshold,
                reject_unused_variables=reject_unused_variables,
                allow_empty_variables=allow_empty_variables,
                strict=strict,
            )
            cells.append(cell)

            if cell.ok:
                passed_cells += 1
            error_count += cell.error_count
            warning_count += cell.warning_count

            for issue in cell.issues:
                by_category[issue.category] += 1

            bucket = platform_buckets.setdefault(cell.platform, [0, 0, 0, 0])
            bucket[0] += 1
            if cell.ok:
                bucket[1] += 1
            else:
                bucket[2] += 1
            bucket[3] += cell.score

    total_cells = len(cells)
    failed_cells = total_cells - passed_cells
    pass_rate = 1.0 if total_cells == 0 else _round2(passed_cells / total_cells)

    by_platform: dict[str, PlatformMatrixSummary] = {}
    for key in sorted(platform_buckets.keys()):
        total, passed, failed, score_sum = platform_buckets[key]
        by_platform[key] = PlatformMatrixSummary(
            total=total,
            passed=passed,
            failed=failed,
            avg_score=0.0 if total == 0 else _round2(score_sum / total),
        )

    return PromptMatrixReport(
        ok=failed_cells == 0,
        total_cells=total_cells,
        passed_cells=passed_cells,
        failed_cells=failed_cells,
        error_count=error_count,
        warning_count=warning_count,
        pass_rate=pass_rate,
        by_platform=by_platform,
        by_category=by_category,
        cells=cells,
    )


def format_prompt_matrix_markdown(report: PromptMatrixReport) -> str:
    lines = [
        "# Prompt Matrix Validation Report",
        "",
        f"- Status: {'PASS' if report.ok else 'FAIL'}",
        (
            f"- Cells: {report.passed_cells}/{report.total_cells} passed "
            f"(pass rate: {int(math.floor(report.pass_rate * 100 + 0.5))}%)"
        ),
        f"- Issues: {report.error_count} error(s), {report.warning_count} warning(s)",
        "",
        "| Cell | Platform | Tone | Chars | Score | Status |",
        "| --- | --- | --- | --- | --- | --- |",
    ]

    for cell in report.cells:
        lines.append(
            f"| {cell.cell_id} | {cell.platform} | {cell.tone} | "
            f"{cell.char_count}/{cell.max_chars} | {cell.score} | "
            f"{'PASS' if cell.ok else 'FAIL'} |"
        )

    failing = [cell for cell in report.cells if cell.issues]
    if failing:
        lines.extend(["", "## Findings", ""])
        for cell in failing:
            lines.append(f"### {cell.cell_id} ({cell.platform}, {cell.tone})")
            for issue in cell.issues:
                lines.append(
                    f"- [{issue.severity.upper()}] ({issue.category}/{issue.code}) {issue.message}"
                )
            lines.append("")

    return "\n".join(lines).rstrip() + "\n"

"""Deterministic offline draft quality and voice linter.

Cross-runtime parity with src/agents/draft-linter.ts.
Detects em-dashes, unexpanded template variables, character-limit overflow,
hype filler phrases, and near-duplicate recent posts using token Jaccard similarity.
"""

from __future__ import annotations

import math
import re
from dataclasses import dataclass, field
from typing import Any, Optional, Sequence

PLATFORM_CHAR_LIMITS: dict[str, int] = {
    "x": 280,
    "twitter": 280,
    "bluesky": 300,
    "moltbook": 500,
    "linkedin": 3000,
    "default": 280,
}

DEFAULT_HYPE_FILLER_PHRASES: tuple[str, ...] = (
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
)

DEFAULT_DUPLICATE_THRESHOLD = 0.65
X_TCO_URL_LENGTH = 23

_EM_DASH_CHAR = "\u2014"
_EN_DASH_CHAR = "\u2013"
_TRIPLE_HYPHEN_RE = re.compile(r"(?:^|[\s\w])---(?:$|[\s\w])")
_URL_RE = re.compile(r"https?://\S+")

_MUSTACHE_VAR_RE = re.compile(r"(?<!\\)\{\{\s*[a-zA-Z0-9_.-]+\s*\}\}")
_DOLLAR_VAR_RE = re.compile(r"(?<!\\)\$\{\s*[a-zA-Z_][a-zA-Z0-9_.-]*\s*\}")
_ANGLE_PLACEHOLDER_RE = re.compile(r"<[A-Z][A-Z0-9_]{2,}>")
_BRACKET_PLACEHOLDER_RE = re.compile(r"\[(?:INSERT|TODO|TBD|PLACEHOLDER|FILL|YOUR)[^\]]*\]", re.I)
_PERCENT_VAR_RE = re.compile(r"%[A-Z][A-Z0-9_]{2,}%")

_NON_ALNUM_RE = re.compile(r"[^a-z0-9]+")
_SPACE_RE = re.compile(r"\s+")

_JACCARD_STOPWORDS = frozenset(
    {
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
    }
)


@dataclass(frozen=True)
class DraftLintIssue:
    code: str
    severity: str  # "error" | "warning"
    message: str
    matches: tuple[str, ...] = ()
    details: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class NearDuplicateMatch:
    index: int
    similarity: float
    shared_tokens: tuple[str, ...]
    preview: str


@dataclass(frozen=True)
class DraftLintReport:
    ok: bool
    platform: str
    score: int
    char_count: int
    max_chars: int
    overflow_chars: int
    error_count: int
    warning_count: int
    issues: tuple[DraftLintIssue, ...]
    nearest_duplicate: Optional[NearDuplicateMatch]


def _round6(value: float) -> float:
    return round(value, 6)


def resolve_platform_char_limit(
    platform: Optional[str] = None, max_chars: Optional[int] = None
) -> int:
    if (
        max_chars is not None
        and not isinstance(max_chars, bool)
        and isinstance(max_chars, (int, float))
        and math.isfinite(max_chars)
        and max_chars > 0
    ):
        return int(max_chars)
    key = (platform or "x").strip().lower()
    return PLATFORM_CHAR_LIMITS.get(key, PLATFORM_CHAR_LIMITS["default"])


def count_draft_characters(text: str, *, x_url_weighting: bool = False) -> int:
    if not text:
        return 0
    if not x_url_weighting:
        return len(text)
    total = len(text)
    for match in _URL_RE.finditer(text):
        total = total - len(match.group(0)) + X_TCO_URL_LENGTH
    return total


def tokenize_for_jaccard(text: str) -> tuple[str, ...]:
    if not isinstance(text, str) or not text:
        return ()
    without_urls = _URL_RE.sub(" ", text.lower())
    cleaned = _NON_ALNUM_RE.sub(" ", without_urls).strip()
    if not cleaned:
        return ()
    tokens = cleaned.split()
    filtered = [tok for tok in tokens if len(tok) >= 2 and tok not in _JACCARD_STOPWORDS]
    effective = filtered if filtered else tokens
    return tuple(sorted(set(effective)))


def compute_token_jaccard(a: str, b: str) -> tuple[float, tuple[str, ...]]:
    set_a = set(tokenize_for_jaccard(a))
    set_b = set(tokenize_for_jaccard(b))
    if not set_a or not set_b:
        return 0.0, ()
    shared = tuple(sorted(set_a & set_b))
    union_size = len(set_a | set_b)
    similarity = 0.0 if union_size == 0 else _round6(len(shared) / union_size)
    return similarity, shared


def _detect_unexpanded_template_vars(text: str) -> tuple[str, ...]:
    found: set[str] = set()
    for pattern in (
        _MUSTACHE_VAR_RE,
        _DOLLAR_VAR_RE,
        _ANGLE_PLACEHOLDER_RE,
        _BRACKET_PLACEHOLDER_RE,
        _PERCENT_VAR_RE,
    ):
        for match in pattern.finditer(text):
            found.add(match.group(0))
    return tuple(sorted(found))


def _detect_hype_filler(
    text: str, extra_phrases: Optional[Sequence[str]] = None
) -> tuple[str, ...]:
    lower = text.lower()
    phrase_set = set(DEFAULT_HYPE_FILLER_PHRASES)
    if extra_phrases:
        for item in extra_phrases:
            if isinstance(item, str) and item.strip():
                phrase_set.add(item.strip().lower())

    matched: list[str] = []
    for phrase in sorted(phrase_set):
        pattern = re.compile(rf"(^|[^a-z0-9]){re.escape(phrase)}($|[^a-z0-9])", re.I)
        if pattern.search(lower):
            matched.append(phrase)
    return tuple(matched)


def _find_nearest_duplicate(
    draft: str, recent_posts: Sequence[str]
) -> Optional[NearDuplicateMatch]:
    best: Optional[NearDuplicateMatch] = None
    for idx, post in enumerate(recent_posts):
        if not isinstance(post, str) or not post.strip():
            continue
        similarity, shared = compute_token_jaccard(draft, post)
        if best is None or similarity > best.similarity:
            compact = _SPACE_RE.sub(" ", post).strip()
            preview = f"{compact[:77]}..." if len(compact) > 80 else compact
            best = NearDuplicateMatch(
                index=idx,
                similarity=similarity,
                shared_tokens=shared,
                preview=preview,
            )
    return best


def lint_draft(
    draft: str,
    *,
    platform: str = "x",
    max_chars: Optional[int] = None,
    x_url_weighting: bool = False,
    disallow_en_dash: bool = False,
    strict_hype: bool = False,
    extra_hype_phrases: Optional[Sequence[str]] = None,
    recent_posts: Optional[Sequence[str]] = None,
    duplicate_threshold: float = DEFAULT_DUPLICATE_THRESHOLD,
    strict: bool = False,
) -> DraftLintReport:
    clean_platform = (platform or "x").strip().lower() or "x"
    effective_max = resolve_platform_char_limit(clean_platform, max_chars)
    safe_threshold = (
        max(0.0, min(1.0, float(duplicate_threshold)))
        if isinstance(duplicate_threshold, (int, float)) and math.isfinite(duplicate_threshold)
        else DEFAULT_DUPLICATE_THRESHOLD
    )

    text = draft if isinstance(draft, str) else ""
    trimmed = text.strip()
    char_count = count_draft_characters(trimmed, x_url_weighting=x_url_weighting)
    overflow_chars = max(0, char_count - effective_max)

    issues: list[DraftLintIssue] = []

    if not trimmed:
        issues.append(
            DraftLintIssue(
                code="empty_draft",
                severity="error",
                message="Draft is empty",
            )
        )

    # 1. Em-dash and triple-hyphen check
    em_dash_count = trimmed.count(_EM_DASH_CHAR)
    triple_hyphen_count = len(_TRIPLE_HYPHEN_RE.findall(trimmed))
    if em_dash_count > 0 or triple_hyphen_count > 0:
        matches: list[str] = []
        if em_dash_count > 0:
            matches.append(f"U+2014 x{em_dash_count}")
        if triple_hyphen_count > 0:
            matches.append(f"--- x{triple_hyphen_count}")
        issues.append(
            DraftLintIssue(
                code="em_dash",
                severity="error",
                message="Em-dash punctuation detected; use plain commas, colons, or parentheses instead",
                matches=tuple(matches),
                details={
                    "em_dash_count": em_dash_count,
                    "triple_hyphen_count": triple_hyphen_count,
                },
            )
        )

    if disallow_en_dash:
        en_dash_count = trimmed.count(_EN_DASH_CHAR)
        if en_dash_count > 0:
            issues.append(
                DraftLintIssue(
                    code="en_dash",
                    severity="warning",
                    message="En-dash punctuation detected; prefer plain ASCII hyphens",
                    matches=(f"U+2013 x{en_dash_count}",),
                    details={"en_dash_count": en_dash_count},
                )
            )

    # 2. Unexpanded template variables
    unexpanded = _detect_unexpanded_template_vars(trimmed)
    if unexpanded:
        issues.append(
            DraftLintIssue(
                code="unexpanded_template_var",
                severity="error",
                message=f"Unexpanded template placeholder(s): {', '.join(unexpanded)}",
                matches=unexpanded,
            )
        )

    # 3. Character-limit overflow
    if overflow_chars > 0:
        issues.append(
            DraftLintIssue(
                code="char_limit_overflow",
                severity="error",
                message=(
                    f"Draft exceeds {clean_platform} character limit "
                    f"({char_count}/{effective_max}, +{overflow_chars} over)"
                ),
                matches=(f"{char_count}/{effective_max}",),
                details={
                    "char_count": char_count,
                    "max_chars": effective_max,
                    "overflow_chars": overflow_chars,
                },
            )
        )

    # 4. Hype filler phrases
    hype_matches = _detect_hype_filler(trimmed, extra_hype_phrases)
    if hype_matches:
        issues.append(
            DraftLintIssue(
                code="hype_filler",
                severity="error" if strict_hype else "warning",
                message=f"Hype filler phrase(s) detected: {', '.join(hype_matches)}",
                matches=hype_matches,
            )
        )

    # 5. Near-duplicate recent posts (token Jaccard similarity)
    nearest_duplicate = (
        _find_nearest_duplicate(trimmed, recent_posts) if trimmed and recent_posts else None
    )
    if nearest_duplicate is not None and nearest_duplicate.similarity >= safe_threshold:
        issues.append(
            DraftLintIssue(
                code="near_duplicate",
                severity="error",
                message=(
                    f"Draft is near-duplicate of recent post #{nearest_duplicate.index} "
                    f"(Jaccard={nearest_duplicate.similarity:.2f}, threshold={safe_threshold:.2f})"
                ),
                matches=nearest_duplicate.shared_tokens,
                details={
                    "matched_index": nearest_duplicate.index,
                    "similarity": nearest_duplicate.similarity,
                    "threshold": safe_threshold,
                },
            )
        )

    error_count = 0
    warning_count = 0
    penalty = 0
    for issue in issues:
        if issue.severity == "error":
            error_count += 1
            penalty += 100 if issue.code == "empty_draft" else 25
        else:
            warning_count += 1
            penalty += 10 * max(1, len(issue.matches))

    score = max(0, min(100, 100 - penalty))
    ok = (error_count == 0 and warning_count == 0) if strict else (error_count == 0)

    return DraftLintReport(
        ok=ok,
        platform=clean_platform,
        score=score,
        char_count=char_count,
        max_chars=effective_max,
        overflow_chars=overflow_chars,
        error_count=error_count,
        warning_count=warning_count,
        issues=tuple(issues),
        nearest_duplicate=nearest_duplicate,
    )


def lint_draft_batch(
    drafts: Sequence[str],
    *,
    platform: str = "x",
    max_chars: Optional[int] = None,
    x_url_weighting: bool = False,
    disallow_en_dash: bool = False,
    strict_hype: bool = False,
    extra_hype_phrases: Optional[Sequence[str]] = None,
    recent_posts: Optional[Sequence[str]] = None,
    duplicate_threshold: float = DEFAULT_DUPLICATE_THRESHOLD,
    strict: bool = False,
) -> list[DraftLintReport]:
    seen_recent = list(recent_posts or ())
    reports: list[DraftLintReport] = []
    for draft in drafts:
        report = lint_draft(
            draft,
            platform=platform,
            max_chars=max_chars,
            x_url_weighting=x_url_weighting,
            disallow_en_dash=disallow_en_dash,
            strict_hype=strict_hype,
            extra_hype_phrases=extra_hype_phrases,
            recent_posts=seen_recent,
            duplicate_threshold=duplicate_threshold,
            strict=strict,
        )
        reports.append(report)
        if isinstance(draft, str) and draft.strip():
            seen_recent.append(draft)
    return reports


def format_draft_lint_report(report: DraftLintReport) -> str:
    status = "PASS" if report.ok else "FAIL"
    lines = [
        (
            f"Draft Lint [{status}] platform={report.platform} "
            f"chars={report.char_count}/{report.max_chars} score={report.score}/100 "
            f"(errors={report.error_count}, warnings={report.warning_count})"
        )
    ]
    for issue in report.issues:
        lines.append(f"- [{issue.severity.upper()}] {issue.code}: {issue.message}")
    return "\n".join(lines)

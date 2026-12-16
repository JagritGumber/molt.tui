"""Deterministic thread splitter and post formatter for X, Moltbook, Bluesky, and LinkedIn.

Cross-runtime parity with src/agents/thread-formatter.ts.
Splits long drafts into bounded posts respecting manual breaks, paragraphs, sentence and
word boundaries, Unicode code points, X 23-character URL weighting, and optional numbering.
"""

from __future__ import annotations

import math
import re
from dataclasses import dataclass, field
from typing import Any, Callable, Optional, Sequence, Union

THREAD_PLATFORM_LIMITS: dict[str, int] = {
    "x": 280,
    "twitter": 280,
    "bluesky": 300,
    "moltbook": 500,
    "linkedin": 3000,
    "default": 280,
}

X_URL_WEIGHTED_LENGTH = 23

_URL_CANDIDATE_RE = re.compile(r"https?://\S+")
_TRAILING_PUNCT_RE = re.compile(r"""[.,;:!?"'\]>}]+$""")
_MANUAL_BREAK_LINE_RE = re.compile(r"^\s*(?:---+|///+)\s*$")
_CONTROL_CHARS_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")
_MULTI_SPACE_RE = re.compile(r" {2,}")
_ALL_SPACE_RE = re.compile(r"\s+")
_PARAGRAPH_SPLIT_RE = re.compile(r"\n{2,}")

_KNOWN_ABBREVIATIONS = frozenset(
    {
        "dr.",
        "mr.",
        "mrs.",
        "ms.",
        "prof.",
        "sr.",
        "jr.",
        "vs.",
        "etc.",
        "e.g.",
        "i.e.",
        "fig.",
        "no.",
        "st.",
    }
)


@dataclass(frozen=True)
class UrlSpan:
    url: str
    start: int
    end: int


@dataclass(frozen=True)
class WeightedLengthResult:
    weighted_length: int
    raw_length: int
    url_count: int
    urls: tuple[str, ...]


@dataclass(frozen=True)
class ThreadPost:
    index: int
    total: int
    text: str
    body: str
    numbering_label: Optional[str]
    weighted_length: int
    raw_length: int
    url_count: int
    urls: tuple[str, ...]
    remaining_chars: int

    def to_dict(self) -> dict[str, Any]:
        return {
            "index": self.index,
            "total": self.total,
            "text": self.text,
            "body": self.body,
            "numberingLabel": self.numbering_label,
            "weightedLength": self.weighted_length,
            "rawLength": self.raw_length,
            "urlCount": self.url_count,
            "urls": list(self.urls),
            "remainingChars": self.remaining_chars,
        }


@dataclass(frozen=True)
class ThreadFormatResult:
    platform: str
    max_chars: int
    url_weighting: bool
    url_weighted_length: int
    numbering: str
    total_posts: int
    total_weighted_length: int
    total_raw_length: int
    total_urls: int
    truncated: bool
    warnings: tuple[str, ...] = field(default_factory=tuple)
    posts: tuple[ThreadPost, ...] = field(default_factory=tuple)

    def to_dict(self) -> dict[str, Any]:
        return {
            "platform": self.platform,
            "maxChars": self.max_chars,
            "urlWeighting": self.url_weighting,
            "urlWeightedLength": self.url_weighted_length,
            "numbering": self.numbering,
            "totalPosts": self.total_posts,
            "totalWeightedLength": self.total_weighted_length,
            "totalRawLength": self.total_raw_length,
            "totalUrls": self.total_urls,
            "truncated": self.truncated,
            "warnings": list(self.warnings),
            "posts": [p.to_dict() for p in self.posts],
        }


@dataclass(frozen=True)
class SinglePostFormatResult:
    platform: str
    max_chars: int
    text: str
    weighted_length: int
    raw_length: int
    url_count: int
    urls: tuple[str, ...]
    remaining_chars: int
    truncated: bool


@dataclass(frozen=True)
class ThreadValidationResult:
    valid: bool
    errors: tuple[str, ...]


def code_point_length(text: str) -> int:
    """Count Unicode code points deterministically."""
    return len(text)


def resolve_thread_platform_limit(
    platform: Optional[str] = None,
    max_chars: Optional[int] = None,
) -> tuple[str, int, bool]:
    normalized = (platform or "x").strip().lower() or "x"
    default_limit = THREAD_PLATFORM_LIMITS.get(normalized, THREAD_PLATFORM_LIMITS["default"])
    if isinstance(max_chars, int) and not isinstance(max_chars, bool) and max_chars >= 1:
        resolved_limit = max_chars
    else:
        resolved_limit = default_limit
    default_url_weighting = normalized in ("x", "twitter")
    return normalized, resolved_limit, default_url_weighting


def _trim_url_trailing_punctuation(raw: str) -> str:
    url = raw
    while url:
        trimmed = _TRAILING_PUNCT_RE.sub("", url)
        if trimmed != url:
            url = trimmed
            continue
        if url.endswith(")") and url.count(")") > url.count("("):
            url = url[:-1]
            continue
        break
    return url


def extract_url_spans(text: str) -> list[UrlSpan]:
    spans: list[UrlSpan] = []
    for match in _URL_CANDIDATE_RE.finditer(text):
        trimmed = _trim_url_trailing_punctuation(match.group(0))
        if trimmed in ("http://", "https://") or len(trimmed) <= 8:
            continue
        spans.append(
            UrlSpan(
                url=trimmed,
                start=match.start(),
                end=match.start() + len(trimmed),
            )
        )
    return spans


def extract_urls(text: str) -> list[str]:
    return [span.url for span in extract_url_spans(text)]


def measure_weighted_length(
    text: str,
    *,
    url_weighting: bool = True,
    url_weighted_length: int = X_URL_WEIGHTED_LENGTH,
) -> WeightedLengthResult:
    safe_url_len = (
        url_weighted_length
        if isinstance(url_weighted_length, int)
        and not isinstance(url_weighted_length, bool)
        and url_weighted_length >= 0
        else X_URL_WEIGHTED_LENGTH
    )
    raw_len = code_point_length(text)
    spans = extract_url_spans(text)
    urls = tuple(span.url for span in spans)

    if not url_weighting or not spans:
        return WeightedLengthResult(
            weighted_length=raw_len,
            raw_length=raw_len,
            url_count=len(urls),
            urls=urls,
        )

    weighted = raw_len
    for span in spans:
        weighted = weighted - code_point_length(span.url) + safe_url_len

    return WeightedLengthResult(
        weighted_length=max(0, weighted),
        raw_length=raw_len,
        url_count=len(urls),
        urls=urls,
    )


def normalize_draft_text(text: str, *, preserve_line_breaks: bool = True) -> str:
    cleaned = _CONTROL_CHARS_RE.sub("", text.replace("\r\n", "\n").replace("\r", "\n"))
    if not preserve_line_breaks:
        return _ALL_SPACE_RE.sub(" ", cleaned).strip()

    lines = [
        _MULTI_SPACE_RE.sub(" ", line.replace("\t", " ")).strip() for line in cleaned.split("\n")
    ]
    collapsed: list[str] = []
    blank_run = 0
    for line in lines:
        if not line:
            blank_run += 1
            if collapsed and blank_run == 1:
                collapsed.append("")
        else:
            blank_run = 0
            collapsed.append(line)

    while collapsed and collapsed[-1] == "":
        collapsed.pop()

    return "\n".join(collapsed)


def format_number_label(index: int, total: int, style: str = "slash") -> str:
    core = f"{index}/{total}"
    if style == "parens":
        return f"({core})"
    if style == "brackets":
        return f"[{core}]"
    return core


def apply_post_numbering(
    body: str,
    index: int,
    total: int,
    mode: str,
    style: str = "slash",
) -> tuple[str, Optional[str]]:
    if mode == "none":
        return body, None
    label = format_number_label(index, total, style)
    if not body:
        return label, label
    if mode == "prefix":
        return f"{label} {body}", label
    return f"{body} {label}", label


def _is_index_inside_spans(index: int, spans: Sequence[UrlSpan]) -> bool:
    return any(span.start <= index < span.end for span in spans)


def split_into_sentences(text: str) -> list[str]:
    trimmed = text.strip()
    if not trimmed:
        return []

    spans = extract_url_spans(trimmed)
    sentences: list[str] = []
    length = len(trimmed)
    start = 0
    i = 0

    while i < length:
        ch = trimmed[i]
        if ch in ".!?" and not _is_index_inside_spans(i, spans):
            end_punct = i
            while end_punct + 1 < length and trimmed[end_punct + 1] in ".!?":
                end_punct += 1

            end_token = end_punct
            while end_token + 1 < length and trimmed[end_token + 1] in "\"')]":
                end_token += 1

            next_idx = end_token + 1
            if next_idx < length and trimmed[next_idx].isspace():
                word_start = i
                while word_start > start and not trimmed[word_start - 1].isspace():
                    word_start -= 1
                raw_word = trimmed[word_start : end_punct + 1].lower()
                cleaned_word = raw_word.lstrip("\"'([")
                if cleaned_word not in _KNOWN_ABBREVIATIONS:
                    piece = trimmed[start : end_token + 1].strip()
                    if piece:
                        sentences.append(piece)
                    ws_end = next_idx
                    while ws_end < length and trimmed[ws_end].isspace():
                        ws_end += 1
                    start = ws_end
                    i = ws_end
                    continue
            i = end_token + 1
            continue
        i += 1

    tail = trimmed[start:].strip()
    if tail:
        sentences.append(tail)
    return sentences


def _hard_split_token(
    token: str,
    budget: int,
    *,
    url_weighting: bool,
    url_weighted_length: int,
) -> list[str]:
    safe_budget = max(1, budget)
    if (
        measure_weighted_length(
            token,
            url_weighting=url_weighting,
            url_weighted_length=url_weighted_length,
        ).weighted_length
        <= safe_budget
    ):
        return [token]

    parts: list[str] = []
    offset = 0
    total = len(token)
    while offset < total:
        take = min(safe_budget, total - offset)
        candidate = token[offset : offset + take]
        while (
            take > 1
            and measure_weighted_length(
                candidate,
                url_weighting=url_weighting,
                url_weighted_length=url_weighted_length,
            ).weighted_length
            > safe_budget
        ):
            take -= 1
            candidate = token[offset : offset + take]
        parts.append(candidate)
        offset += take
    return parts


def _split_manual_sections(text: str, respect_manual_breaks: bool) -> list[str]:
    if not respect_manual_breaks:
        return [text]

    sections: list[str] = []
    current: list[str] = []
    for line in text.split("\n"):
        if _MANUAL_BREAK_LINE_RE.match(line):
            joined = "\n".join(current).strip()
            if joined:
                sections.append(joined)
            current = []
        else:
            current.append(line)

    tail = "\n".join(current).strip()
    if tail:
        sections.append(tail)
    return sections


def _split_sections_into_bodies(
    sections: Sequence[str],
    *,
    budget_for_post_index: Callable[[int], int],
    url_weighting: bool,
    url_weighted_length: int,
    split_on_paragraphs: bool,
) -> list[str]:
    posts: list[str] = []
    current = ""

    def current_budget() -> int:
        return budget_for_post_index(len(posts) + 1)

    def fits(text: str, budget: int) -> bool:
        return (
            measure_weighted_length(
                text,
                url_weighting=url_weighting,
                url_weighted_length=url_weighted_length,
            ).weighted_length
            <= budget
        )

    def flush() -> None:
        nonlocal current
        trimmed = current.strip()
        if trimmed:
            posts.append(trimmed)
        current = ""

    def append_words(text: str, join_sep: str) -> None:
        nonlocal current
        words = [w for w in text.split() if w]
        is_first = True

        for word in words:
            sep = join_sep if is_first else " "
            candidate = f"{current}{sep}{word}" if current else word
            if fits(candidate, current_budget()):
                current = candidate
                is_first = False
                continue

            if current:
                flush()

            fresh_budget = current_budget()
            if fits(word, fresh_budget):
                current = word
                is_first = False
                continue

            pieces = _hard_split_token(
                word,
                fresh_budget,
                url_weighting=url_weighting,
                url_weighted_length=url_weighted_length,
            )
            for idx, piece in enumerate(pieces):
                if idx < len(pieces) - 1:
                    posts.append(piece)
                else:
                    current = piece
            is_first = False

    def append_sentence(sentence: str, join_sep: str) -> None:
        nonlocal current
        candidate = f"{current}{join_sep}{sentence}" if current else sentence
        if fits(candidate, current_budget()):
            current = candidate
            return

        if current:
            flush()
            if fits(sentence, current_budget()):
                current = sentence
                return

        append_words(sentence, " ")

    def append_paragraph(paragraph: str) -> None:
        nonlocal current
        join_sep = "\n\n" if current else ""
        if not split_on_paragraphs:
            candidate = f"{current}{join_sep}{paragraph}" if current else paragraph
            if fits(candidate, current_budget()):
                current = candidate
                return
        elif current:
            flush()
            if fits(paragraph, current_budget()):
                current = paragraph
                return

        if current and fits(paragraph, budget_for_post_index(len(posts) + 2)):
            flush()
            current = paragraph
            return

        sentences = split_into_sentences(paragraph)
        for s_idx, sentence in enumerate(sentences):
            sep = "\n\n" if (s_idx == 0 and current) else " "
            append_sentence(sentence, sep)

    for sec_idx, section in enumerate(sections):
        if sec_idx > 0 and current:
            flush()
        paragraphs = [p.strip() for p in _PARAGRAPH_SPLIT_RE.split(section) if p.strip()]
        for para in paragraphs:
            append_paragraph(para)

    flush()
    return posts


def split_into_thread(
    draft: str,
    *,
    platform: str = "x",
    max_chars: Optional[int] = None,
    url_weighting: Optional[bool] = None,
    url_weighted_length: int = X_URL_WEIGHTED_LENGTH,
    numbering: str = "none",
    numbering_style: str = "slash",
    number_single_post: bool = False,
    respect_manual_breaks: bool = True,
    split_on_paragraphs: bool = False,
    preserve_line_breaks: bool = True,
    max_posts: Optional[int] = None,
) -> ThreadFormatResult:
    resolved_platform, resolved_limit, default_weighting = resolve_thread_platform_limit(
        platform, max_chars
    )
    use_url_weighting = default_weighting if url_weighting is None else bool(url_weighting)
    safe_url_len = (
        url_weighted_length
        if isinstance(url_weighted_length, int)
        and not isinstance(url_weighted_length, bool)
        and url_weighted_length >= 0
        else X_URL_WEIGHTED_LENGTH
    )
    safe_max_posts = (
        max_posts
        if isinstance(max_posts, int) and not isinstance(max_posts, bool) and max_posts >= 1
        else None
    )

    normalized = normalize_draft_text(draft, preserve_line_breaks=preserve_line_breaks)
    if not normalized:
        return ThreadFormatResult(
            platform=resolved_platform,
            max_chars=resolved_limit,
            url_weighting=use_url_weighting,
            url_weighted_length=safe_url_len,
            numbering=numbering,
            total_posts=0,
            total_weighted_length=0,
            total_raw_length=0,
            total_urls=0,
            truncated=False,
            warnings=("Empty draft produced 0 posts.",),
            posts=(),
        )

    sections = _split_manual_sections(normalized, respect_manual_breaks)
    warnings: list[str] = []

    can_be_single = len(sections) == 1 and (not split_on_paragraphs or "\n\n" not in sections[0])
    if can_be_single:
        single_body = sections[0]
        should_number = numbering != "none" and number_single_post
        if should_number:
            single_text, label = apply_post_numbering(single_body, 1, 1, numbering, numbering_style)
        else:
            single_text, label = single_body, None
        m = measure_weighted_length(
            single_text,
            url_weighting=use_url_weighting,
            url_weighted_length=safe_url_len,
        )
        if m.weighted_length <= resolved_limit:
            post = ThreadPost(
                index=1,
                total=1,
                text=single_text,
                body=single_body,
                numbering_label=label,
                weighted_length=m.weighted_length,
                raw_length=m.raw_length,
                url_count=m.url_count,
                urls=m.urls,
                remaining_chars=max(0, resolved_limit - m.weighted_length),
            )
            return ThreadFormatResult(
                platform=resolved_platform,
                max_chars=resolved_limit,
                url_weighting=use_url_weighting,
                url_weighted_length=safe_url_len,
                numbering=numbering,
                total_posts=1,
                total_weighted_length=m.weighted_length,
                total_raw_length=m.raw_length,
                total_urls=m.url_count,
                truncated=False,
                warnings=tuple(warnings),
                posts=(post,),
            )

    bodies: list[str] = []
    if numbering == "none":
        bodies = _split_sections_into_bodies(
            sections,
            budget_for_post_index=lambda _idx: resolved_limit,
            url_weighting=use_url_weighting,
            url_weighted_length=safe_url_len,
            split_on_paragraphs=split_on_paragraphs,
        )
    else:
        total_weight = measure_weighted_length(
            normalized,
            url_weighting=use_url_weighting,
            url_weighted_length=safe_url_len,
        ).weighted_length
        estimated_total = max(2, math.ceil(total_weight / max(1, resolved_limit - 6)))
        max_seen_total = estimated_total

        for iteration in range(6):
            target_total = estimated_total

            def _budget(idx: int, tt: int = target_total) -> int:
                lbl = format_number_label(idx, tt, numbering_style)
                return max(1, resolved_limit - (code_point_length(lbl) + 1))

            bodies = _split_sections_into_bodies(
                sections,
                budget_for_post_index=_budget,
                url_weighting=use_url_weighting,
                url_weighted_length=safe_url_len,
                split_on_paragraphs=split_on_paragraphs,
            )

            actual_total = len(bodies)
            should_number_actual = actual_total > 1 or number_single_post
            all_fit = True
            for i, body in enumerate(bodies):
                if should_number_actual:
                    rendered, _ = apply_post_numbering(
                        body, i + 1, actual_total, numbering, numbering_style
                    )
                else:
                    rendered = body
                if (
                    measure_weighted_length(
                        rendered,
                        url_weighting=use_url_weighting,
                        url_weighted_length=safe_url_len,
                    ).weighted_length
                    > resolved_limit
                ):
                    all_fit = False
                    break

            if all_fit and len(str(actual_total)) == len(str(target_total)):
                break

            max_seen_total = max(max_seen_total, actual_total)
            if actual_total == target_total and all_fit:
                break
            estimated_total = max_seen_total if iteration >= 3 else max(actual_total, 2)

    truncated = False
    if safe_max_posts is not None and len(bodies) > safe_max_posts:
        warnings.append(f"Truncated thread from {len(bodies)} posts to maxPosts={safe_max_posts}.")
        bodies = bodies[:safe_max_posts]
        truncated = True

    total = len(bodies)
    apply_numbers = numbering != "none" and (total > 1 or number_single_post)
    posts: list[ThreadPost] = []
    total_weighted = 0
    total_raw = 0
    total_urls = 0

    for i, body in enumerate(bodies):
        if apply_numbers:
            text, label = apply_post_numbering(body, i + 1, total, numbering, numbering_style)
        else:
            text, label = body, None
        m = measure_weighted_length(
            text,
            url_weighting=use_url_weighting,
            url_weighted_length=safe_url_len,
        )
        total_weighted += m.weighted_length
        total_raw += m.raw_length
        total_urls += m.url_count
        posts.append(
            ThreadPost(
                index=i + 1,
                total=total,
                text=text,
                body=body,
                numbering_label=label,
                weighted_length=m.weighted_length,
                raw_length=m.raw_length,
                url_count=m.url_count,
                urls=m.urls,
                remaining_chars=max(0, resolved_limit - m.weighted_length),
            )
        )

    return ThreadFormatResult(
        platform=resolved_platform,
        max_chars=resolved_limit,
        url_weighting=use_url_weighting,
        url_weighted_length=safe_url_len,
        numbering=numbering,
        total_posts=len(posts),
        total_weighted_length=total_weighted,
        total_raw_length=total_raw,
        total_urls=total_urls,
        truncated=truncated,
        warnings=tuple(warnings),
        posts=tuple(posts),
    )


def format_single_post(
    draft: str,
    *,
    platform: str = "x",
    max_chars: Optional[int] = None,
    url_weighting: Optional[bool] = None,
    url_weighted_length: int = X_URL_WEIGHTED_LENGTH,
    ellipsis: str = "...",
    preserve_line_breaks: bool = True,
) -> SinglePostFormatResult:
    resolved_platform, resolved_limit, default_weighting = resolve_thread_platform_limit(
        platform, max_chars
    )
    use_url_weighting = default_weighting if url_weighting is None else bool(url_weighting)
    safe_url_len = (
        url_weighted_length
        if isinstance(url_weighted_length, int)
        and not isinstance(url_weighted_length, bool)
        and url_weighted_length >= 0
        else X_URL_WEIGHTED_LENGTH
    )

    normalized = normalize_draft_text(draft, preserve_line_breaks=preserve_line_breaks)
    initial = measure_weighted_length(
        normalized,
        url_weighting=use_url_weighting,
        url_weighted_length=safe_url_len,
    )
    if initial.weighted_length <= resolved_limit:
        return SinglePostFormatResult(
            platform=resolved_platform,
            max_chars=resolved_limit,
            text=normalized,
            weighted_length=initial.weighted_length,
            raw_length=initial.raw_length,
            url_count=initial.url_count,
            urls=initial.urls,
            remaining_chars=max(0, resolved_limit - initial.weighted_length),
            truncated=False,
        )

    ellipsis_len = code_point_length(ellipsis)
    target_budget = max(0, resolved_limit - ellipsis_len)
    if target_budget == 0:
        trimmed_ellipsis = ellipsis[:resolved_limit]
        m = measure_weighted_length(
            trimmed_ellipsis,
            url_weighting=use_url_weighting,
            url_weighted_length=safe_url_len,
        )
        return SinglePostFormatResult(
            platform=resolved_platform,
            max_chars=resolved_limit,
            text=trimmed_ellipsis,
            weighted_length=m.weighted_length,
            raw_length=m.raw_length,
            url_count=m.url_count,
            urls=m.urls,
            remaining_chars=max(0, resolved_limit - m.weighted_length),
            truncated=True,
        )

    words = [w for w in normalized.split() if w]
    acc = ""
    for word in words:
        candidate = f"{acc} {word}" if acc else word
        if (
            measure_weighted_length(
                candidate,
                url_weighting=use_url_weighting,
                url_weighted_length=safe_url_len,
            ).weighted_length
            <= target_budget
        ):
            acc = candidate
        else:
            break

    body = acc
    if not body:
        pieces = _hard_split_token(
            normalized,
            target_budget,
            url_weighting=use_url_weighting,
            url_weighted_length=safe_url_len,
        )
        body = pieces[0] if pieces else ""

    final_text = f"{body.rstrip()}{ellipsis}"
    final_m = measure_weighted_length(
        final_text,
        url_weighting=use_url_weighting,
        url_weighted_length=safe_url_len,
    )
    return SinglePostFormatResult(
        platform=resolved_platform,
        max_chars=resolved_limit,
        text=final_text,
        weighted_length=final_m.weighted_length,
        raw_length=final_m.raw_length,
        url_count=final_m.url_count,
        urls=final_m.urls,
        remaining_chars=max(0, resolved_limit - final_m.weighted_length),
        truncated=True,
    )


def validate_thread(
    posts: Sequence[Union[str, ThreadPost]],
    *,
    platform: str = "x",
    max_chars: Optional[int] = None,
    url_weighting: Optional[bool] = None,
    url_weighted_length: int = X_URL_WEIGHTED_LENGTH,
) -> ThreadValidationResult:
    _resolved_platform, resolved_limit, default_weighting = resolve_thread_platform_limit(
        platform, max_chars
    )
    use_url_weighting = default_weighting if url_weighting is None else bool(url_weighting)
    errors: list[str] = []

    if not posts:
        errors.append("Thread contains 0 posts.")

    for idx, entry in enumerate(posts):
        text = entry if isinstance(entry, str) else entry.text
        if not text.strip():
            errors.append(f"Post {idx + 1} is empty.")
            continue
        m = measure_weighted_length(
            text,
            url_weighting=use_url_weighting,
            url_weighted_length=url_weighted_length,
        )
        if m.weighted_length > resolved_limit:
            errors.append(
                f"Post {idx + 1} exceeds limit ({m.weighted_length}/{resolved_limit} weighted chars)."
            )

    return ThreadValidationResult(valid=len(errors) == 0, errors=tuple(errors))


def format_thread_preview(result: ThreadFormatResult) -> str:
    lines = [
        f"Thread ({result.platform}, max {result.max_chars} chars, "
        f"{result.total_posts} posts, urlWeighting={str(result.url_weighting).lower()})"
    ]
    for post in result.posts:
        lines.append(
            f"[{post.index}/{post.total}] ({post.weighted_length}/{result.max_chars}) {post.text}"
        )
    for warning in result.warnings:
        lines.append(f"Warning: {warning}")
    return "\n".join(lines)

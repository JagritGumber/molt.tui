"""Deterministic offline session transcript search index and snippet highlighter.

Cross-runtime parity with src/agents/transcript-search.ts.
Indexes SessionRecorder JSONL transcripts across query terms, quoted phrases,
roles, event kinds, date windows, and tags with ranked context snippets.
"""

from __future__ import annotations

import copy
import math
import re
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Mapping, Optional, Sequence, Union

from agents.core.redaction import RedactionConfig, redact_session_event
from agents.core.session_recorder import (
    get_sessions_dir,
    is_valid_session_id,
    parse_session_jsonl,
)

_STOPWORDS = frozenset(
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

_ISO_DATE_ONLY_RE = re.compile(r"^(\d{4})-(\d{2})-(\d{2})$")
_HASHTAG_RE = re.compile(r"#([a-zA-Z0-9][a-zA-Z0-9._-]*)")
_NON_ALNUM_RE = re.compile(r"[^a-z0-9]+")
_SPACE_RE = re.compile(r"\s+")


@dataclass(frozen=True)
class TranscriptDocument:
    id: str
    session_id: str
    seq: int
    ts: str
    ts_ms: Optional[float]
    kind: str
    actor: str
    role: str
    roles: tuple[str, ...]
    tags: tuple[str, ...]
    summary: str
    payload_text: str
    full_text: str
    summary_tokens: tuple[str, ...]
    tokens: tuple[str, ...]
    event: dict[str, Any]


@dataclass(frozen=True)
class TranscriptSearchIndex:
    documents: tuple[TranscriptDocument, ...]
    by_id: dict[str, TranscriptDocument]
    by_token: dict[str, tuple[str, ...]]
    by_role: dict[str, tuple[str, ...]]
    by_tag: dict[str, tuple[str, ...]]
    by_session_id: dict[str, tuple[str, ...]]
    by_kind: dict[str, tuple[str, ...]]
    skipped_lines: int
    session_count: int


@dataclass(frozen=True)
class SnippetMatchSpan:
    start: int
    end: int
    term: str


@dataclass(frozen=True)
class HighlightedSnippet:
    text: str
    highlighted: str
    spans: tuple[SnippetMatchSpan, ...]
    truncated_start: bool
    truncated_end: bool


@dataclass(frozen=True)
class TranscriptSearchHit:
    document: TranscriptDocument
    score: float
    matched_terms: tuple[str, ...]
    matched_phrases: tuple[str, ...]
    matched_tags: tuple[str, ...]
    snippet: HighlightedSnippet


@dataclass(frozen=True)
class TranscriptSearchResult:
    query: str
    terms: tuple[str, ...]
    phrases: tuple[str, ...]
    total_indexed: int
    total_matched: int
    hits: tuple[TranscriptSearchHit, ...]


def _round6(value: float) -> float:
    return round(value, 6)


def normalize_transcript_tag(raw: str) -> str:
    if not isinstance(raw, str):
        return ""
    cleaned = raw.strip().lower().lstrip("#")
    cleaned = re.sub(r"[\s_]+", "-", cleaned)
    cleaned = re.sub(r"[^a-z0-9._-]", "", cleaned)
    cleaned = re.sub(r"-+", "-", cleaned)
    return cleaned.strip("-")


def normalize_transcript_role(raw: str) -> str:
    if not isinstance(raw, str):
        return ""
    return raw.strip().lower()


def tokenize_transcript_text(text: str) -> tuple[str, ...]:
    if not isinstance(text, str) or not text:
        return ()
    cleaned = _NON_ALNUM_RE.sub(" ", text.lower()).strip()
    if not cleaned:
        return ()
    unique = {tok for tok in cleaned.split() if len(tok) >= 2 and tok not in _STOPWORDS}
    return tuple(sorted(unique))


def parse_search_query(raw_query: str) -> tuple[tuple[str, ...], tuple[str, ...], tuple[str, ...]]:
    """Parse query into (terms, phrases, highlight_terms)."""
    text = (raw_query or "").strip()
    if not text:
        return (), (), ()

    phrases: list[str] = []
    remainder_parts: list[str] = []
    cursor = 0
    length = len(text)

    while cursor < length:
        if text[cursor] == '"':
            end = text.find('"', cursor + 1)
            if end > cursor + 1:
                phrase = text[cursor + 1 : end].strip().lower()
                if phrase:
                    phrases.append(phrase)
                    remainder_parts.append(phrase)
                cursor = end + 1
                continue
        next_quote = text.find('"', cursor + 1)
        if next_quote == -1:
            remainder_parts.append(text[cursor:])
            break
        remainder_parts.append(text[cursor:next_quote])
        cursor = next_quote

    combined = " ".join(remainder_parts)
    cleaned_words = _NON_ALNUM_RE.sub(" ", combined.lower()).strip().split()
    filtered_terms = [tok for tok in cleaned_words if len(tok) >= 2 and tok not in _STOPWORDS]
    effective_terms = filtered_terms if filtered_terms else [tok for tok in cleaned_words if tok]

    unique_terms = tuple(sorted(set(effective_terms)))
    unique_phrases = tuple(sorted(set(phrases)))
    highlight_terms = tuple(
        sorted(set(unique_phrases) | set(unique_terms), key=lambda s: (-len(s), s))
    )
    return unique_terms, unique_phrases, highlight_terms


def _parse_timestamp_ms(raw: str) -> Optional[float]:
    if not isinstance(raw, str) or not raw.strip():
        return None
    text = raw.strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(text)
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.timestamp() * 1000.0


def parse_date_boundary_ms(
    value: Union[str, datetime, int, float, None],
    bound: str,
) -> Optional[float]:
    if value is None:
        return None
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return float(value) if math.isfinite(value) else None
    if isinstance(value, datetime):
        dt = value if value.tzinfo is not None else value.replace(tzinfo=timezone.utc)
        return dt.timestamp() * 1000.0
    if not isinstance(value, str):
        return None

    trimmed = value.strip()
    if not trimmed:
        return None

    match = _ISO_DATE_ONLY_RE.match(trimmed)
    if match:
        year, month, day = int(match.group(1)), int(match.group(2)), int(match.group(3))
        try:
            if bound == "end":
                dt = datetime(year, month, day, 23, 59, 59, 999000, tzinfo=timezone.utc)
            else:
                dt = datetime(year, month, day, 0, 0, 0, 0, tzinfo=timezone.utc)
        except ValueError:
            return None
        return dt.timestamp() * 1000.0

    return _parse_timestamp_ms(trimmed)


def _collect_payload_strings(value: Any, out: list[str]) -> None:
    if isinstance(value, str):
        trimmed = value.strip()
        if trimmed:
            out.append(trimmed)
        return
    if isinstance(value, bool):
        out.append("true" if value else "false")
        return
    if isinstance(value, (int, float)) and math.isfinite(value):
        out.append(str(value))
        return
    if isinstance(value, (list, tuple)):
        for item in value:
            _collect_payload_strings(item, out)
        return
    if isinstance(value, Mapping):
        for key in sorted(value.keys(), key=str):
            _collect_payload_strings(value[key], out)


def _extract_event_tags(
    event: Mapping[str, Any], payload_text: str
) -> tuple[tuple[str, ...], tuple[str, ...]]:
    explicit: set[str] = set()
    payload = event.get("payload")
    payload_dict = payload if isinstance(payload, Mapping) else {}

    def _add_val(val: Any) -> None:
        if isinstance(val, str):
            norm = normalize_transcript_tag(val)
            if norm:
                explicit.add(norm)
        elif isinstance(val, (list, tuple)):
            for item in val:
                if isinstance(item, str):
                    norm = normalize_transcript_tag(item)
                    if norm:
                        explicit.add(norm)

    for field in ("tags", "tag", "category", "pattern", "platform"):
        _add_val(payload_dict.get(field))

    combined = f"{event.get('summary', '')} {payload_text}"
    for match in _HASHTAG_RE.finditer(combined):
        norm = normalize_transcript_tag(match.group(1))
        if norm:
            explicit.add(norm)

    all_tags = set(explicit)
    kind_tag = normalize_transcript_tag(str(event.get("kind", "")))
    if kind_tag:
        all_tags.add(kind_tag)

    return tuple(sorted(all_tags)), tuple(sorted(explicit))


def _extract_event_roles(event: Mapping[str, Any]) -> tuple[str, tuple[str, ...]]:
    role_set: set[str] = set()
    actor_norm = normalize_transcript_role(str(event.get("actor", "")))
    if actor_norm:
        role_set.add(actor_norm)

    primary = actor_norm or "system"
    payload = event.get("payload")
    if isinstance(payload, Mapping):
        payload_role = payload.get("role")
        if isinstance(payload_role, str) and payload_role.strip():
            norm_role = normalize_transcript_role(payload_role)
            if norm_role:
                role_set.add(norm_role)
                primary = norm_role

    return primary, tuple(sorted(role_set))


def _resolve_redaction_config(
    redact: Union[bool, RedactionConfig, None],
) -> Optional[RedactionConfig]:
    if redact is False:
        return None
    if isinstance(redact, RedactionConfig):
        return redact
    return RedactionConfig()


def _build_document(
    raw_event: Mapping[str, Any],
    redaction_cfg: Optional[RedactionConfig],
) -> TranscriptDocument:
    event_copy = copy.deepcopy(dict(raw_event))
    event = redact_session_event(event_copy, redaction_cfg) if redaction_cfg else event_copy

    payload_parts: list[str] = []
    _collect_payload_strings(event.get("payload", {}), payload_parts)
    payload_text = _SPACE_RE.sub(" ", " ".join(payload_parts)).strip()
    summary = _SPACE_RE.sub(" ", str(event.get("summary", ""))).strip()
    full_text = f"{summary} | {payload_text}" if payload_text else summary

    primary_role, roles = _extract_event_roles(event)
    tags, explicit_tags = _extract_event_tags(event, payload_text)
    summary_tokens = tokenize_transcript_text(summary)
    tokens = tokenize_transcript_text(f"{summary} {payload_text} {' '.join(explicit_tags)}")

    session_id = str(event["sessionId"])
    seq = int(event["seq"])
    ts = str(event["ts"])

    return TranscriptDocument(
        id=f"{session_id}#{seq}",
        session_id=session_id,
        seq=seq,
        ts=ts,
        ts_ms=_parse_timestamp_ms(ts),
        kind=str(event["kind"]),
        actor=str(event["actor"]),
        role=primary_role,
        roles=roles,
        tags=tags,
        summary=summary,
        payload_text=payload_text,
        full_text=full_text,
        summary_tokens=summary_tokens,
        tokens=tokens,
        event=event,
    )


def build_transcript_search_index(
    events: Sequence[Mapping[str, Any]],
    *,
    redact: Union[bool, RedactionConfig] = True,
    skipped_lines: int = 0,
) -> TranscriptSearchIndex:
    redaction_cfg = _resolve_redaction_config(redact)

    sorted_events = sorted(
        events,
        key=lambda ev: (str(ev.get("sessionId", "")), int(ev.get("seq", 0)), str(ev.get("ts", ""))),
    )

    documents: list[TranscriptDocument] = []
    by_id: dict[str, TranscriptDocument] = {}
    token_map: dict[str, set[str]] = {}
    role_map: dict[str, set[str]] = {}
    tag_map: dict[str, set[str]] = {}
    session_map: dict[str, set[str]] = {}
    kind_map: dict[str, set[str]] = {}

    for raw in sorted_events:
        session_id = raw.get("sessionId")
        seq = raw.get("seq")
        if not isinstance(session_id, str) or isinstance(seq, bool) or not isinstance(seq, int):
            continue
        doc_id = f"{session_id}#{seq}"
        if doc_id in by_id:
            continue
        doc = _build_document(raw, redaction_cfg)
        documents.append(doc)
        by_id[doc.id] = doc

        for token in doc.tokens:
            token_map.setdefault(token, set()).add(doc.id)
        for role in doc.roles:
            role_map.setdefault(role, set()).add(doc.id)
        for tag in doc.tags:
            tag_map.setdefault(tag, set()).add(doc.id)
        session_map.setdefault(doc.session_id, set()).add(doc.id)
        kind_map.setdefault(doc.kind, set()).add(doc.id)

    return TranscriptSearchIndex(
        documents=tuple(documents),
        by_id=by_id,
        by_token={k: tuple(sorted(v)) for k, v in sorted(token_map.items())},
        by_role={k: tuple(sorted(v)) for k, v in sorted(role_map.items())},
        by_tag={k: tuple(sorted(v)) for k, v in sorted(tag_map.items())},
        by_session_id={k: tuple(sorted(v)) for k, v in sorted(session_map.items())},
        by_kind={k: tuple(sorted(v)) for k, v in sorted(kind_map.items())},
        skipped_lines=skipped_lines,
        session_count=len(session_map),
    )


def build_transcript_index_from_jsonl(
    content: str,
    *,
    redact: Union[bool, RedactionConfig] = True,
) -> TranscriptSearchIndex:
    parsed = parse_session_jsonl(content)
    return build_transcript_search_index(
        parsed["events"],
        redact=redact,
        skipped_lines=parsed["skipped_lines"],
    )


def load_transcript_search_index(
    base_dir: Optional[Path] = None,
    *,
    redact: Union[bool, RedactionConfig] = True,
) -> TranscriptSearchIndex:
    sessions_dir = get_sessions_dir(base_dir)
    if not sessions_dir.exists():
        return build_transcript_search_index([], redact=redact, skipped_lines=0)

    jsonl_files = sorted(
        entry
        for entry in sessions_dir.iterdir()
        if entry.is_file() and entry.suffix == ".jsonl" and is_valid_session_id(entry.stem)
    )

    all_events: list[dict[str, Any]] = []
    total_skipped = 0
    for path in jsonl_files:
        parsed = parse_session_jsonl(path.read_text(encoding="utf-8"))
        all_events.extend(parsed["events"])
        total_skipped += parsed["skipped_lines"]

    return build_transcript_search_index(all_events, redact=redact, skipped_lines=total_skipped)


def _find_term_spans(text: str, terms: Sequence[str]) -> list[SnippetMatchSpan]:
    if not text or not terms:
        return []
    lower = text.lower()
    candidates: list[SnippetMatchSpan] = []

    for raw_term in terms:
        term = raw_term.strip().lower()
        if not term:
            continue
        start_idx = 0
        while start_idx < len(lower):
            idx = lower.find(term, start_idx)
            if idx == -1:
                break
            candidates.append(SnippetMatchSpan(start=idx, end=idx + len(term), term=term))
            start_idx = idx + max(1, len(term))

    if not candidates:
        return []

    candidates.sort(key=lambda sp: (sp.start, -sp.end, sp.term))
    merged: list[SnippetMatchSpan] = [candidates[0]]
    for curr in candidates[1:]:
        prev = merged[-1]
        if curr.start < prev.end:
            if curr.end > prev.end:
                merged[-1] = SnippetMatchSpan(start=prev.start, end=curr.end, term=prev.term)
        else:
            merged.append(curr)
    return merged


def extract_highlighted_snippet(
    text: str,
    terms: Sequence[str],
    *,
    context_chars: int = 60,
    max_length: int = 180,
    highlight_open: str = "<<",
    highlight_close: str = ">>",
) -> HighlightedSnippet:
    clean_text = _SPACE_RE.sub(" ", text).strip()
    safe_context = max(8, int(context_chars))
    safe_max_len = max(24, int(max_length))

    if not clean_text:
        return HighlightedSnippet(
            text="",
            highlighted="",
            spans=(),
            truncated_start=False,
            truncated_end=False,
        )

    all_spans = _find_term_spans(clean_text, terms)
    if not all_spans:
        truncated_end = len(clean_text) > safe_max_len
        sliced = clean_text[:safe_max_len].rstrip() if truncated_end else clean_text
        out = f"{sliced}..." if truncated_end else sliced
        return HighlightedSnippet(
            text=out,
            highlighted=out,
            spans=(),
            truncated_start=False,
            truncated_end=truncated_end,
        )

    best_anchor = all_spans[0]
    best_distinct = -1
    best_total = -1

    for anchor in all_spans:
        win_start = max(0, anchor.start - safe_context)
        win_end = min(len(clean_text), win_start + safe_max_len)
        distinct_terms: set[str] = set()
        total_count = 0
        for sp in all_spans:
            if sp.start >= win_start and sp.end <= win_end:
                distinct_terms.add(sp.term)
                total_count += 1
        if len(distinct_terms) > best_distinct or (
            len(distinct_terms) == best_distinct and total_count > best_total
        ):
            best_distinct = len(distinct_terms)
            best_total = total_count
            best_anchor = anchor

    window_start = max(0, best_anchor.start - safe_context)
    window_end = min(len(clean_text), window_start + safe_max_len)
    if window_end - window_start < safe_max_len and window_start > 0:
        window_start = max(0, window_end - safe_max_len)

    if window_start > 0:
        space_after = clean_text.find(" ", window_start)
        if (
            space_after != -1
            and space_after < best_anchor.start
            and space_after - window_start <= 14
        ):
            window_start = space_after + 1
    if window_end < len(clean_text):
        space_before = clean_text.rfind(" ", 0, window_end)
        if space_before > best_anchor.end and window_end - space_before <= 14:
            window_end = space_before

    truncated_start = window_start > 0
    truncated_end = window_end < len(clean_text)
    slice_text = clean_text[window_start:window_end]

    local_spans: list[SnippetMatchSpan] = []
    for sp in all_spans:
        clamped_start = max(window_start, sp.start) - window_start
        clamped_end = min(window_end, sp.end) - window_start
        if clamped_end > clamped_start:
            local_spans.append(SnippetMatchSpan(start=clamped_start, end=clamped_end, term=sp.term))

    parts: list[str] = []
    cursor = 0
    for sp in local_spans:
        if sp.start > cursor:
            parts.append(slice_text[cursor : sp.start])
        parts.append(f"{highlight_open}{slice_text[sp.start : sp.end]}{highlight_close}")
        cursor = sp.end
    if cursor < len(slice_text):
        parts.append(slice_text[cursor:])

    prefix = "..." if truncated_start else ""
    suffix = "..." if truncated_end else ""
    offset = len(prefix)
    adjusted_spans = tuple(
        SnippetMatchSpan(start=sp.start + offset, end=sp.end + offset, term=sp.term)
        for sp in local_spans
    )

    return HighlightedSnippet(
        text=f"{prefix}{slice_text}{suffix}",
        highlighted=f"{prefix}{''.join(parts)}{suffix}",
        spans=adjusted_spans,
        truncated_start=truncated_start,
        truncated_end=truncated_end,
    )


def _ensure_index(
    source: Union[TranscriptSearchIndex, Sequence[Mapping[str, Any]]],
) -> TranscriptSearchIndex:
    if isinstance(source, TranscriptSearchIndex):
        return source
    return build_transcript_search_index(source)


def search_transcripts(
    source: Union[TranscriptSearchIndex, Sequence[Mapping[str, Any]]],
    *,
    query: Optional[str] = None,
    role: Optional[str] = None,
    roles: Optional[Sequence[str]] = None,
    kinds: Optional[Sequence[str]] = None,
    session_ids: Optional[Sequence[str]] = None,
    from_date: Union[str, datetime, int, float, None] = None,
    to_date: Union[str, datetime, int, float, None] = None,
    tags: Optional[Sequence[str]] = None,
    tag_match_mode: str = "any",
    limit: Optional[int] = None,
    snippet_context_chars: int = 60,
    snippet_max_length: int = 180,
    highlight_open: str = "<<",
    highlight_close: str = ">>",
) -> TranscriptSearchResult:
    index = _ensure_index(source)
    raw_query = (query or "").strip()
    terms, phrases, highlight_terms = parse_search_query(raw_query)
    has_query = bool(terms or phrases)

    role_inputs: list[str] = []
    if role:
        role_inputs.append(role)
    if roles:
        role_inputs.extend(roles)
    role_filter = {norm for r in role_inputs if (norm := normalize_transcript_role(r))} or None

    kind_filter = set(kinds) if kinds else None
    session_filter = set(session_ids) if session_ids else None

    from_ms = parse_date_boundary_ms(from_date, "start")
    to_ms = parse_date_boundary_ms(to_date, "end")
    if from_date is not None and from_ms is None:
        raise ValueError(f"Invalid 'from_date' filter: {from_date!r}")
    if to_date is not None and to_ms is None:
        raise ValueError(f"Invalid 'to_date' filter: {to_date!r}")

    query_tags = tuple(
        sorted({norm for t in (tags or ()) if (norm := normalize_transcript_tag(t))})
    )
    has_tags = len(query_tags) > 0

    total_docs = max(1, len(index.documents))
    term_idf = {
        term: math.log((total_docs + 1) / (len(index.by_token.get(term, ())) + 1)) + 1.0
        for term in terms
    }

    hits: list[TranscriptSearchHit] = []

    for doc in index.documents:
        if session_filter is not None and doc.session_id not in session_filter:
            continue
        if kind_filter is not None and doc.kind not in kind_filter:
            continue
        if role_filter is not None and not any(r in role_filter for r in doc.roles):
            continue

        if from_ms is not None and (doc.ts_ms is None or doc.ts_ms < from_ms):
            continue
        if to_ms is not None and (doc.ts_ms is None or doc.ts_ms > to_ms):
            continue

        doc_tag_set = set(doc.tags)
        matched_tags = tuple(tag for tag in query_tags if tag in doc_tag_set)
        if has_tags:
            if tag_match_mode == "all" and len(matched_tags) < len(query_tags):
                continue
            if tag_match_mode == "any" and not matched_tags:
                continue

        lower_full = doc.full_text.lower()
        lower_summary = doc.summary.lower()
        doc_token_set = set(doc.tokens)
        summary_token_set = set(doc.summary_tokens)

        matched_terms: list[str] = []
        matched_phrases: list[str] = []
        score = 0.0

        if has_query:
            for term in terms:
                token_hit = term in doc_token_set
                substr_hit = not token_hit and term in lower_full
                if not token_hit and not substr_hit:
                    continue
                matched_terms.append(term)
                idf = term_idf.get(term, 1.0)
                in_summary = term in summary_token_set or term in lower_summary
                base_weight = 1.0 if token_hit else 0.65
                score += idf * base_weight * (1.5 if in_summary else 1.0)

            for phrase in phrases:
                if phrase in lower_full:
                    matched_phrases.append(phrase)
                    in_summary = phrase in lower_summary
                    score += 2.5 if in_summary else 1.5

            if phrases and len(matched_phrases) < len(phrases):
                continue
            if not matched_terms and not matched_phrases:
                continue

            if terms:
                coverage = len(matched_terms) / len(terms)
                score *= 0.6 + 0.4 * coverage
        else:
            score = 1.0

        if has_tags:
            score += 0.5 * (len(matched_tags) / len(query_tags))

        snippet = extract_highlighted_snippet(
            doc.full_text,
            highlight_terms,
            context_chars=snippet_context_chars,
            max_length=snippet_max_length,
            highlight_open=highlight_open,
            highlight_close=highlight_close,
        )

        hits.append(
            TranscriptSearchHit(
                document=doc,
                score=_round6(score),
                matched_terms=tuple(sorted(matched_terms)),
                matched_phrases=tuple(sorted(matched_phrases)),
                matched_tags=matched_tags,
                snippet=snippet,
            )
        )

    hits.sort(
        key=lambda h: (
            -h.score,
            -(h.document.ts_ms if h.document.ts_ms is not None else float("-inf")),
            h.document.session_id,
            h.document.seq,
        )
    )

    total_matched = len(hits)
    limited_hits = tuple(hits[:limit] if limit is not None and limit >= 0 else hits)

    return TranscriptSearchResult(
        query=raw_query,
        terms=terms,
        phrases=phrases,
        total_indexed=len(index.documents),
        total_matched=total_matched,
        hits=limited_hits,
    )

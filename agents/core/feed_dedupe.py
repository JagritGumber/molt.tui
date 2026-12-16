"""Deterministic feed URL canonicalizer and token-shingle near-duplicate filter.

Cross-runtime parity with src/utils/feed-dedupe.ts.
"""

from __future__ import annotations

import math
import re
from dataclasses import dataclass
from typing import Any, Mapping, Optional, Sequence
from urllib.parse import parse_qsl, urlencode, urlsplit

DEFAULT_TRACKING_QUERY_PARAMS: tuple[str, ...] = (
    "_hsenc",
    "_hsmi",
    "dclid",
    "fbclid",
    "gclid",
    "hsctatracking",
    "igshid",
    "mc_cid",
    "mc_eid",
    "mkt_tok",
    "msclkid",
    "oly_anon_id",
    "oly_enc_id",
    "rb_clickid",
    "ref",
    "ref_src",
    "ref_url",
    "si",
    "spm",
    "vero_id",
    "wickedid",
    "yclid",
)

DEFAULT_TRACKING_PARAM_PREFIXES: tuple[str, ...] = ("utm_",)

_DEFAULT_TRACKING_SET = frozenset(DEFAULT_TRACKING_QUERY_PARAMS)

_FEED_STOPWORDS = frozenset(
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
        "has",
        "have",
        "in",
        "is",
        "it",
        "its",
        "of",
        "on",
        "or",
        "that",
        "the",
        "this",
        "to",
        "was",
        "were",
        "with",
    }
)

_URL_IN_TEXT_RE = re.compile(r"https?://\S+", re.IGNORECASE)
_DIGIT_ONLY_RE = re.compile(r"^\d+$")
_TOKEN_EXTRACT_RE = re.compile(r"[^\W_]+", re.UNICODE)
_MULTI_SLASH_RE = re.compile(r"/{2,}")


@dataclass(frozen=True)
class FeedDuplicateMatch:
    item: dict[str, Any]
    index: int
    duplicate_of_id: Optional[str]
    duplicate_of_index: Optional[int]
    duplicate_of_existing: bool
    reason: str
    similarity: float
    canonical_url: str


@dataclass(frozen=True)
class FeedDedupeStats:
    input_count: int
    kept_count: int
    duplicate_count: int
    canonical_url_duplicates: int
    exact_text_duplicates: int
    near_duplicates: int


@dataclass(frozen=True)
class FeedDedupeResult:
    kept: list[dict[str, Any]]
    duplicates: list[FeedDuplicateMatch]
    canonical_urls: dict[int, str]
    stats: FeedDedupeStats


def _is_tracking_param(
    raw_key: str,
    extra_strip: frozenset[str],
    keep: frozenset[str],
) -> bool:
    key = raw_key.strip().lower()
    if not key:
        return True
    if key in keep:
        return False
    if key in _DEFAULT_TRACKING_SET or key in extra_strip:
        return True
    return any(key.startswith(prefix) for prefix in DEFAULT_TRACKING_PARAM_PREFIXES)


def _normalize_path(pathname: str) -> str:
    raw = pathname or "/"
    parts: list[str] = []
    for seg in raw.split("/"):
        if seg == "" or seg == ".":
            continue
        if seg == "..":
            if parts:
                parts.pop()
        else:
            parts.append(seg)
    normalized = "/" + "/".join(parts)
    collapsed = _MULTI_SLASH_RE.sub("/", normalized)
    if collapsed != "/" and collapsed.endswith("/"):
        return collapsed[:-1]
    return collapsed


def canonicalize_feed_url(
    raw_url: str,
    *,
    strip_www: bool = True,
    strip_fragment: bool = True,
    upgrade_http_to_https: bool = False,
    extra_strip_params: Sequence[str] = (),
    keep_params: Sequence[str] = (),
) -> str:
    """Canonicalize a feed URL deterministically, matching TS canonicalizeFeedUrl."""
    if not isinstance(raw_url, str):
        return ""
    candidate = raw_url.strip()
    if not candidate:
        return ""
    if candidate.startswith("//"):
        candidate = f"https:{candidate}"

    try:
        parsed = urlsplit(candidate)
    except ValueError:
        return ""

    scheme = parsed.scheme.lower()
    if scheme not in ("http", "https"):
        return ""

    hostname = (parsed.hostname or "").lower()
    if not hostname:
        return ""

    if upgrade_http_to_https and scheme == "http":
        scheme = "https"

    if strip_www and hostname.startswith("www."):
        stripped = hostname[4:]
        if "." in stripped:
            hostname = stripped

    try:
        port_num = parsed.port
    except ValueError:
        return ""

    port_str = ""
    if port_num is not None:
        if not ((scheme == "http" and port_num == 80) or (scheme == "https" and port_num == 443)):
            port_str = str(port_num)

    path = _normalize_path(parsed.path)

    extra_strip = frozenset(p.strip().lower() for p in extra_strip_params if p and p.strip())
    keep = frozenset(p.strip().lower() for p in keep_params if p and p.strip())

    kept_pairs: list[tuple[str, str]] = []
    if parsed.query:
        for k, v in parse_qsl(parsed.query, keep_blank_values=True):
            if not _is_tracking_param(k, extra_strip, keep):
                kept_pairs.append((k, v))

    kept_pairs.sort(key=lambda pair: (pair[0], pair[1]))
    query = urlencode(kept_pairs, doseq=True)
    fragment = "" if strip_fragment else (f"#{parsed.fragment}" if parsed.fragment else "")
    host_part = f"{hostname}:{port_str}" if port_str else hostname

    return f"{scheme}://{host_part}{path}{f'?{query}' if query else ''}{fragment}"


def tokenize_feed_text(text: str, *, remove_stopwords: bool = True) -> list[str]:
    if not isinstance(text, str) or not text.strip():
        return []
    cleaned = _URL_IN_TEXT_RE.sub(" ", text).lower()
    tokens: list[str] = []
    for raw in _TOKEN_EXTRACT_RE.findall(cleaned):
        if len(raw) < 2 and not _DIGIT_ONLY_RE.match(raw):
            continue
        if remove_stopwords and raw in _FEED_STOPWORDS:
            continue
        tokens.append(raw)
    return tokens


def compute_token_shingles(
    text: str,
    *,
    shingle_size: int = 2,
    remove_stopwords: bool = True,
) -> list[str]:
    tokens = tokenize_feed_text(text, remove_stopwords=remove_stopwords)
    if not tokens:
        return []
    requested_k = (
        max(1, int(math.floor(shingle_size)))
        if not isinstance(shingle_size, bool)
        and isinstance(shingle_size, (int, float))
        and math.isfinite(shingle_size)
        else 2
    )
    k = min(requested_k, len(tokens))
    shingles = {" ".join(tokens[i : i + k]) for i in range(len(tokens) - k + 1)}
    return sorted(shingles)


def compute_shingle_jaccard(
    shingles_a: Sequence[str],
    shingles_b: Sequence[str],
) -> float:
    if not shingles_a or not shingles_b:
        return 0.0
    set_a = set(shingles_a)
    set_b = set(shingles_b)
    intersection = len(set_a & set_b)
    union = len(set_a) + len(set_b) - intersection
    if union == 0:
        return 0.0
    return math.floor((intersection / union) * 1_000_000 + 0.5) / 1_000_000


def compute_feed_text_similarity(
    text_a: str,
    text_b: str,
    *,
    shingle_size: int = 2,
    remove_stopwords: bool = True,
) -> float:
    shingles_a = compute_token_shingles(
        text_a, shingle_size=shingle_size, remove_stopwords=remove_stopwords
    )
    shingles_b = compute_token_shingles(
        text_b, shingle_size=shingle_size, remove_stopwords=remove_stopwords
    )
    return compute_shingle_jaccard(shingles_a, shingles_b)


def _get_item_text(item: Mapping[str, Any]) -> str:
    parts: list[str] = []
    title = item.get("title")
    if isinstance(title, str) and title.strip():
        parts.append(title.strip())
    text = item.get("text")
    if isinstance(text, str) and text.strip():
        trimmed = text.strip()
        if not parts or trimmed.lower() != parts[0].lower():
            parts.append(trimmed)
    return " ".join(parts)


@dataclass(frozen=True)
class _IndexedItem:
    item_id: Optional[str]
    index: Optional[int]
    existing: bool
    canonical_url: str
    exact_key: str
    shingles: tuple[str, ...]


def dedupe_feed_items(
    items: Sequence[Mapping[str, Any]],
    *,
    shingle_size: int = 2,
    similarity_threshold: float = 0.6,
    keep_policy: str = "first",
    existing_items: Sequence[Mapping[str, Any]] = (),
    strip_www: bool = True,
    strip_fragment: bool = True,
    upgrade_http_to_https: bool = False,
    extra_strip_params: Sequence[str] = (),
    keep_params: Sequence[str] = (),
    remove_stopwords: bool = True,
) -> FeedDedupeResult:
    threshold = (
        max(0.0, min(1.0, float(similarity_threshold)))
        if not isinstance(similarity_threshold, bool)
        and isinstance(similarity_threshold, (int, float))
        and math.isfinite(similarity_threshold)
        else 0.6
    )

    seen_urls: dict[str, _IndexedItem] = {}
    seen_texts: dict[str, _IndexedItem] = {}
    indexed_pool: list[_IndexedItem] = []

    def register(entry: _IndexedItem) -> None:
        if entry.canonical_url and entry.canonical_url not in seen_urls:
            seen_urls[entry.canonical_url] = entry
        if entry.exact_key and entry.exact_key not in seen_texts:
            seen_texts[entry.exact_key] = entry
        if entry.shingles:
            indexed_pool.append(entry)

    def canon_url(raw: Any) -> str:
        if not isinstance(raw, str) or not raw.strip():
            return ""
        return canonicalize_feed_url(
            raw,
            strip_www=strip_www,
            strip_fragment=strip_fragment,
            upgrade_http_to_https=upgrade_http_to_https,
            extra_strip_params=extra_strip_params,
            keep_params=keep_params,
        )

    for existing in existing_items:
        c_url = canon_url(existing.get("url"))
        text = _get_item_text(existing)
        tokens = tokenize_feed_text(text, remove_stopwords=remove_stopwords)
        raw_id = existing.get("id")
        register(
            _IndexedItem(
                item_id=raw_id.strip() if isinstance(raw_id, str) and raw_id.strip() else None,
                index=None,
                existing=True,
                canonical_url=c_url,
                exact_key=" ".join(tokens),
                shingles=tuple(
                    compute_token_shingles(
                        text, shingle_size=shingle_size, remove_stopwords=remove_stopwords
                    )
                ),
            )
        )

    indexed_inputs = [(idx, dict(item)) for idx, item in enumerate(items)]
    if keep_policy == "highest_score":

        def _score_key(pair: tuple[int, dict[str, Any]]) -> tuple[float, int]:
            idx, item = pair
            raw_score = item.get("score", 0)
            score = (
                float(raw_score)
                if not isinstance(raw_score, bool)
                and isinstance(raw_score, (int, float))
                and math.isfinite(raw_score)
                else 0.0
            )
            return (-score, idx)

        indexed_inputs.sort(key=_score_key)

    kept_pairs: list[tuple[int, dict[str, Any]]] = []
    duplicates: list[FeedDuplicateMatch] = []
    canonical_urls: dict[int, str] = {}
    url_dupes = 0
    exact_dupes = 0
    near_dupes = 0

    for idx, item in indexed_inputs:
        c_url = canon_url(item.get("url"))
        canonical_urls[idx] = c_url

        text = _get_item_text(item)
        tokens = tokenize_feed_text(text, remove_stopwords=remove_stopwords)
        exact_key = " ".join(tokens)
        shingles = tuple(
            compute_token_shingles(
                text, shingle_size=shingle_size, remove_stopwords=remove_stopwords
            )
        )

        if c_url and c_url in seen_urls:
            match = seen_urls[c_url]
            url_dupes += 1
            duplicates.append(
                FeedDuplicateMatch(
                    item=item,
                    index=idx,
                    duplicate_of_id=match.item_id,
                    duplicate_of_index=match.index,
                    duplicate_of_existing=match.existing,
                    reason="canonical_url",
                    similarity=1.0,
                    canonical_url=c_url,
                )
            )
            continue

        if exact_key and exact_key in seen_texts:
            match = seen_texts[exact_key]
            exact_dupes += 1
            duplicates.append(
                FeedDuplicateMatch(
                    item=item,
                    index=idx,
                    duplicate_of_id=match.item_id,
                    duplicate_of_index=match.index,
                    duplicate_of_existing=match.existing,
                    reason="exact_text",
                    similarity=1.0,
                    canonical_url=c_url,
                )
            )
            continue

        best_match: Optional[_IndexedItem] = None
        best_sim = 0.0
        if shingles:
            for candidate in indexed_pool:
                sim = compute_shingle_jaccard(shingles, candidate.shingles)
                if sim >= threshold and sim > best_sim:
                    best_sim = sim
                    best_match = candidate

        if best_match is not None:
            near_dupes += 1
            duplicates.append(
                FeedDuplicateMatch(
                    item=item,
                    index=idx,
                    duplicate_of_id=best_match.item_id,
                    duplicate_of_index=best_match.index,
                    duplicate_of_existing=best_match.existing,
                    reason="near_duplicate",
                    similarity=best_sim,
                    canonical_url=c_url,
                )
            )
            continue

        raw_id = item.get("id")
        register(
            _IndexedItem(
                item_id=raw_id.strip() if isinstance(raw_id, str) and raw_id.strip() else None,
                index=idx,
                existing=False,
                canonical_url=c_url,
                exact_key=exact_key,
                shingles=shingles,
            )
        )
        kept_pairs.append((idx, item))

    kept_pairs.sort(key=lambda pair: pair[0])
    duplicates.sort(key=lambda d: d.index)

    return FeedDedupeResult(
        kept=[item for _, item in kept_pairs],
        duplicates=duplicates,
        canonical_urls=canonical_urls,
        stats=FeedDedupeStats(
            input_count=len(items),
            kept_count=len(kept_pairs),
            duplicate_count=len(duplicates),
            canonical_url_duplicates=url_dupes,
            exact_text_duplicates=exact_dupes,
            near_duplicates=near_dupes,
        ),
    )

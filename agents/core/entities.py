"""Deterministic text entity extractor: URLs, @mentions, and #hashtags with exact spans,
clean trailing-punctuation stripping, and domain policy filtering.

Cross-runtime parity with src/utils/entities.ts.
"""

from __future__ import annotations

import ipaddress
import re
from dataclasses import dataclass
from typing import Any, Literal, Optional, Sequence, Union
from urllib.parse import urlsplit

EntityKind = Literal["url", "mention", "hashtag"]
DomainBlockReason = Literal[
    "scheme_not_allowed",
    "ip_literal_blocked",
    "denylisted",
    "not_in_allowlist",
]

_TRAILING_PUNCT_CHARS = frozenset(
    {
        ".",
        ",",
        ";",
        ":",
        "!",
        "?",
        "'",
        '"',
        "`",
        "\u2026",
        "\u2019",
        "\u201d",
        ">",
        "\u00bb",
    }
)
_CLOSING_TO_OPENING = {")": "(", "]": "[", "}": "{"}

_URL_CANDIDATE_RE = re.compile(r'(?:https?://|www\.)[^\s<>"]+', re.IGNORECASE)
_MENTION_CANDIDATE_RE = re.compile(r"@([A-Za-z0-9_]+)")
_HASHTAG_CANDIDATE_RE = re.compile(r"#([A-Za-z0-9_]+)")
_HAS_ASCII_LETTER_RE = re.compile(r"[A-Za-z]")
_SCHEME_RE = re.compile(r"^[a-zA-Z][a-zA-Z0-9+.-]*://")
_PRECEDING_MENTION_BLOCK_RE = re.compile(r"[A-Za-z0-9_.+-@]")
_PRECEDING_HASHTAG_BLOCK_RE = re.compile(r"[A-Za-z0-9_&#]")
_PRECEDING_WWW_BLOCK_RE = re.compile(r"[A-Za-z0-9_./@]")
_PATH_SPLIT_RE = re.compile(r"[/?#]")

_KIND_ORDER = {"url": 0, "mention": 1, "hashtag": 2}


@dataclass(frozen=True)
class DomainPolicy:
    allowlist: tuple[str, ...] = ()
    denylist: tuple[str, ...] = ()
    allow_subdomains: bool = True
    block_ip_literals: bool = False
    allowed_schemes: tuple[str, ...] = ("http", "https")


@dataclass(frozen=True)
class DomainPolicyDecision:
    allowed: bool
    domain: str
    scheme: str
    reason: Optional[DomainBlockReason]
    matched_rule: Optional[str]


@dataclass(frozen=True)
class UrlEntity:
    kind: Literal["url"]
    raw: str
    normalized: str
    start: int
    end: int
    scheme: str
    domain: str
    allowed: bool
    blocked_reason: Optional[DomainBlockReason]
    matched_rule: Optional[str]

    def to_dict(self) -> dict[str, Any]:
        return {
            "kind": self.kind,
            "raw": self.raw,
            "normalized": self.normalized,
            "start": self.start,
            "end": self.end,
            "scheme": self.scheme,
            "domain": self.domain,
            "allowed": self.allowed,
            "blockedReason": self.blocked_reason,
            "matchedRule": self.matched_rule,
        }


@dataclass(frozen=True)
class MentionEntity:
    kind: Literal["mention"]
    raw: str
    handle: str
    normalized: str
    start: int
    end: int

    def to_dict(self) -> dict[str, Any]:
        return {
            "kind": self.kind,
            "raw": self.raw,
            "handle": self.handle,
            "normalized": self.normalized,
            "start": self.start,
            "end": self.end,
        }


@dataclass(frozen=True)
class HashtagEntity:
    kind: Literal["hashtag"]
    raw: str
    tag: str
    normalized: str
    start: int
    end: int

    def to_dict(self) -> dict[str, Any]:
        return {
            "kind": self.kind,
            "raw": self.raw,
            "tag": self.tag,
            "normalized": self.normalized,
            "start": self.start,
            "end": self.end,
        }


TextEntity = Union[UrlEntity, MentionEntity, HashtagEntity]


@dataclass(frozen=True)
class EntityExtractionResult:
    urls: list[UrlEntity]
    allowed_urls: list[UrlEntity]
    blocked_urls: list[UrlEntity]
    mentions: list[MentionEntity]
    hashtags: list[HashtagEntity]
    entities: list[TextEntity]
    unique_domains: list[str]
    unique_allowed_domains: list[str]
    unique_mentions: list[str]
    unique_hashtags: list[str]

    def to_dict(self) -> dict[str, Any]:
        return {
            "urls": [u.to_dict() for u in self.urls],
            "allowedUrls": [u.to_dict() for u in self.allowed_urls],
            "blockedUrls": [u.to_dict() for u in self.blocked_urls],
            "mentions": [m.to_dict() for m in self.mentions],
            "hashtags": [h.to_dict() for h in self.hashtags],
            "entities": [e.to_dict() for e in self.entities],
            "uniqueDomains": list(self.unique_domains),
            "uniqueAllowedDomains": list(self.unique_allowed_domains),
            "uniqueMentions": list(self.unique_mentions),
            "uniqueHashtags": list(self.unique_hashtags),
        }


def strip_trailing_url_punctuation(raw: str) -> str:
    """Strip trailing sentence punctuation and unmatched closing brackets cleanly."""
    result = raw
    while result:
        last = result[-1]
        if last in _TRAILING_PUNCT_CHARS:
            result = result[:-1]
            continue
        opener = _CLOSING_TO_OPENING.get(last)
        if opener is not None and result.count(last) > result.count(opener):
            result = result[:-1]
            continue
        break
    return result


def normalize_domain_rule(rule: str) -> str:
    cleaned = rule.strip().lower()
    if cleaned.startswith("*."):
        cleaned = cleaned[2:]
    cleaned = cleaned.lstrip(".").rstrip(".")
    return cleaned


def _is_ip_literal(hostname: str) -> bool:
    if not hostname:
        return False
    try:
        ipaddress.ip_address(hostname)
        return True
    except ValueError:
        return False


def _domain_matches_rule(domain: str, rule: str, allow_subdomains: bool) -> bool:
    if not domain or not rule:
        return False
    if domain == rule:
        return True
    if not allow_subdomains:
        return False
    return domain.endswith(f".{rule}")


def _parse_url_parts(raw: str) -> Optional[tuple[str, str, str]]:
    with_scheme = raw if re.match(r"^https?://", raw, re.IGNORECASE) else f"https://{raw}"
    try:
        parsed = urlsplit(with_scheme)
    except ValueError:
        return None

    scheme = parsed.scheme.lower()
    host = (parsed.hostname or "").lower().rstrip(".")
    if not host or ("." not in host and ":" not in host and host != "localhost"):
        return None

    scheme_end = with_scheme.find("://")
    rest = with_scheme[scheme_end + 3 :]
    split_match = _PATH_SPLIT_RE.search(rest)
    if split_match is None:
        authority = rest
        suffix = ""
    else:
        authority = rest[: split_match.start()]
        suffix = rest[split_match.start() :]
    normalized = f"{scheme}://{authority.lower()}{suffix}"
    return scheme, host, normalized


def evaluate_domain_policy(
    url_or_domain: str,
    policy: Optional[DomainPolicy] = None,
) -> DomainPolicyDecision:
    active = policy if policy is not None else DomainPolicy()
    trimmed = url_or_domain.strip()
    scheme = "https"
    domain = ""

    if _SCHEME_RE.match(trimmed):
        try:
            parsed = urlsplit(trimmed)
            scheme = parsed.scheme.lower()
            domain = normalize_domain_rule((parsed.hostname or "").lower())
        except ValueError:
            domain = ""
    else:
        split_match = _PATH_SPLIT_RE.search(trimmed)
        host_port = (trimmed if split_match is None else trimmed[: split_match.start()]).strip()
        if host_port.startswith("["):
            host_clean = re.sub(r"^\[([^\]]+)\](?::\d+)?$", r"\1", host_port)
        else:
            host_clean = re.sub(r":\d+$", "", host_port)
        domain = normalize_domain_rule(host_clean)

    allowed_schemes = tuple(s.strip().lower() for s in active.allowed_schemes if s.strip())
    if allowed_schemes and scheme not in allowed_schemes:
        return DomainPolicyDecision(
            allowed=False,
            domain=domain,
            scheme=scheme,
            reason="scheme_not_allowed",
            matched_rule=scheme,
        )

    if active.block_ip_literals and _is_ip_literal(domain):
        return DomainPolicyDecision(
            allowed=False,
            domain=domain,
            scheme=scheme,
            reason="ip_literal_blocked",
            matched_rule=domain,
        )

    deny_rules = [r for r in (normalize_domain_rule(x) for x in active.denylist) if r]
    for rule in deny_rules:
        if _domain_matches_rule(domain, rule, active.allow_subdomains):
            return DomainPolicyDecision(
                allowed=False,
                domain=domain,
                scheme=scheme,
                reason="denylisted",
                matched_rule=rule,
            )

    allow_rules = [r for r in (normalize_domain_rule(x) for x in active.allowlist) if r]
    if allow_rules:
        for rule in allow_rules:
            if _domain_matches_rule(domain, rule, active.allow_subdomains):
                return DomainPolicyDecision(
                    allowed=True,
                    domain=domain,
                    scheme=scheme,
                    reason=None,
                    matched_rule=rule,
                )
        return DomainPolicyDecision(
            allowed=False,
            domain=domain,
            scheme=scheme,
            reason="not_in_allowlist",
            matched_rule=None,
        )

    return DomainPolicyDecision(
        allowed=True,
        domain=domain,
        scheme=scheme,
        reason=None,
        matched_rule=None,
    )


def _overlaps_any(start: int, end: int, spans: Sequence[tuple[int, int]]) -> bool:
    for s_start, s_end in spans:
        if start < s_end and end > s_start:
            return True
    return False


def extract_url_entities(
    text: str,
    *,
    domain_policy: Optional[DomainPolicy] = None,
    include_bare_www: bool = True,
) -> list[UrlEntity]:
    if not text:
        return []
    policy = domain_policy if domain_policy is not None else DomainPolicy()
    results: list[UrlEntity] = []

    for match in _URL_CANDIDATE_RE.finditer(text):
        candidate = match.group(0)
        start = match.start()
        is_bare_www = candidate[:4].lower() == "www."

        if is_bare_www:
            if not include_bare_www:
                continue
            if start > 0 and _PRECEDING_WWW_BLOCK_RE.match(text[start - 1]):
                continue

        cleaned = strip_trailing_url_punctuation(candidate)
        if not cleaned:
            continue

        parts = _parse_url_parts(cleaned)
        if parts is None:
            continue
        scheme, domain, normalized = parts
        decision = evaluate_domain_policy(normalized, policy)
        results.append(
            UrlEntity(
                kind="url",
                raw=cleaned,
                normalized=normalized,
                start=start,
                end=start + len(cleaned),
                scheme=scheme,
                domain=domain,
                allowed=decision.allowed,
                blocked_reason=decision.reason,
                matched_rule=decision.matched_rule,
            )
        )

    return results


def extract_mention_entities(
    text: str,
    *,
    excluded_spans: Sequence[tuple[int, int]] = (),
    max_handle_length: int = 30,
) -> list[MentionEntity]:
    if not text:
        return []
    max_len = max(1, int(max_handle_length))
    results: list[MentionEntity] = []

    for match in _MENTION_CANDIDATE_RE.finditer(text):
        raw = match.group(0)
        handle = match.group(1)
        start = match.start()
        end = start + len(raw)

        if len(handle) > max_len:
            continue
        if start > 0 and _PRECEDING_MENTION_BLOCK_RE.match(text[start - 1]):
            continue
        if _overlaps_any(start, end, excluded_spans):
            continue

        results.append(
            MentionEntity(
                kind="mention",
                raw=raw,
                handle=handle,
                normalized=handle.lower(),
                start=start,
                end=end,
            )
        )

    return results


def extract_hashtag_entities(
    text: str,
    *,
    excluded_spans: Sequence[tuple[int, int]] = (),
    allow_numeric_hashtags: bool = False,
    max_hashtag_length: int = 64,
) -> list[HashtagEntity]:
    if not text:
        return []
    max_len = max(1, int(max_hashtag_length))
    results: list[HashtagEntity] = []

    for match in _HASHTAG_CANDIDATE_RE.finditer(text):
        raw = match.group(0)
        tag = match.group(1)
        start = match.start()
        end = start + len(raw)

        if len(tag) > max_len:
            continue
        if not allow_numeric_hashtags and _HAS_ASCII_LETTER_RE.search(tag) is None:
            continue
        if start > 0 and _PRECEDING_HASHTAG_BLOCK_RE.match(text[start - 1]):
            continue
        if _overlaps_any(start, end, excluded_spans):
            continue

        results.append(
            HashtagEntity(
                kind="hashtag",
                raw=raw,
                tag=tag,
                normalized=tag.lower(),
                start=start,
                end=end,
            )
        )

    return results


def extract_entities(
    text: str,
    *,
    domain_policy: Optional[DomainPolicy] = None,
    include_bare_www: bool = True,
    allow_numeric_hashtags: bool = False,
    max_handle_length: int = 30,
    max_hashtag_length: int = 64,
) -> EntityExtractionResult:
    urls = extract_url_entities(
        text,
        domain_policy=domain_policy,
        include_bare_www=include_bare_www,
    )
    url_spans = [(u.start, u.end) for u in urls]

    mentions = extract_mention_entities(
        text,
        excluded_spans=url_spans,
        max_handle_length=max_handle_length,
    )
    excluded_for_hashtags = url_spans + [(m.start, m.end) for m in mentions]

    hashtags = extract_hashtag_entities(
        text,
        excluded_spans=excluded_for_hashtags,
        allow_numeric_hashtags=allow_numeric_hashtags,
        max_hashtag_length=max_hashtag_length,
    )

    allowed_urls = [u for u in urls if u.allowed]
    blocked_urls = [u for u in urls if not u.allowed]

    entities: list[TextEntity] = [*urls, *mentions, *hashtags]
    entities.sort(key=lambda item: (item.start, item.end, _KIND_ORDER[item.kind]))

    return EntityExtractionResult(
        urls=urls,
        allowed_urls=allowed_urls,
        blocked_urls=blocked_urls,
        mentions=mentions,
        hashtags=hashtags,
        entities=entities,
        unique_domains=sorted({u.domain for u in urls}),
        unique_allowed_domains=sorted({u.domain for u in allowed_urls}),
        unique_mentions=sorted({m.normalized for m in mentions}),
        unique_hashtags=sorted({h.normalized for h in hashtags}),
    )


def redact_blocked_urls(
    text: str,
    policy: DomainPolicy,
    *,
    placeholder: str = "[BLOCKED_URL]",
    include_bare_www: bool = True,
) -> tuple[str, int, list[UrlEntity]]:
    urls = extract_url_entities(
        text,
        domain_policy=policy,
        include_bare_www=include_bare_www,
    )
    blocked = [u for u in urls if not u.allowed]
    if not blocked:
        return text, 0, []

    output = text
    for entity in reversed(blocked):
        output = output[: entity.start] + placeholder + output[entity.end :]
    return output, len(blocked), blocked

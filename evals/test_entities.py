"""Unit tests for deterministic Python entity extractor (agents/core/entities.py)."""

from __future__ import annotations

from agents.core.entities import (
    DomainPolicy,
    evaluate_domain_policy,
    extract_entities,
    redact_blocked_urls,
    strip_trailing_url_punctuation,
)


def test_extracts_urls_mentions_hashtags_with_exact_spans() -> None:
    text = (
        "Hey @Alice_Dev! Check (https://en.wikipedia.org/wiki/Rust_(programming_language)), "
        "also https://docs.github.com/en/actions#workflows. #BuildInPublic #AI2026!"
    )

    result = extract_entities(text)

    assert [u.raw for u in result.urls] == [
        "https://en.wikipedia.org/wiki/Rust_(programming_language)",
        "https://docs.github.com/en/actions#workflows",
    ]
    assert [m.raw for m in result.mentions] == ["@Alice_Dev"]
    assert [h.raw for h in result.hashtags] == ["#BuildInPublic", "#AI2026"]

    for entity in result.entities:
        assert text[entity.start : entity.end] == entity.raw

    assert result.unique_hashtags == ["ai2026", "buildinpublic"]
    assert result.unique_mentions == ["alice_dev"]
    assert result.unique_domains == ["docs.github.com", "en.wikipedia.org"]


def test_trailing_punctuation_stripping_keeps_balanced_brackets() -> None:
    assert (
        strip_trailing_url_punctuation("https://example.com/path?a=1&b=2.,;:!?")
        == "https://example.com/path?a=1&b=2"
    )
    assert (
        strip_trailing_url_punctuation("https://example.com/wiki/Foo_(bar)).")
        == "https://example.com/wiki/Foo_(bar)"
    )
    assert (
        strip_trailing_url_punctuation("https://example.com/a[0]]...") == "https://example.com/a[0]"
    )


def test_ignores_emails_url_handles_inline_hashes_and_numeric_tags() -> None:
    text = (
        "Contact team@example.com or visit https://x.com/@roboki/status/1#top. "
        "Try C# and #12345 or @@double, but keep @RealUser and #LaunchDay."
    )

    result = extract_entities(text)
    assert [u.raw for u in result.urls] == ["https://x.com/@roboki/status/1#top"]
    assert [m.normalized for m in result.mentions] == ["realuser"]
    assert [h.normalized for h in result.hashtags] == ["launchday"]

    with_numeric = extract_entities(text, allow_numeric_hashtags=True)
    assert with_numeric.unique_hashtags == ["12345", "launchday"]


def test_bare_www_urls_and_toggle() -> None:
    text = "See www.github.com/JagritGumber/molt.tui! And not foo.www.bar.com."
    with_www = extract_entities(text)
    assert len(with_www.urls) == 1
    assert with_www.urls[0].raw == "www.github.com/JagritGumber/molt.tui"
    assert with_www.urls[0].normalized == "https://www.github.com/JagritGumber/molt.tui"
    assert with_www.urls[0].domain == "www.github.com"

    without_www = extract_entities(text, include_bare_www=False)
    assert without_www.urls == []


def test_domain_policy_allowlist_denylist_ip_and_redaction() -> None:
    text = (
        "Good https://docs.github.com/a, bad https://evil.github.com/x, "
        "ip http://192.168.1.10/admin, other https://news.ycombinator.com/item?id=1"
    )
    policy = DomainPolicy(
        allowlist=("github.com",),
        denylist=("evil.github.com",),
        allow_subdomains=True,
        block_ip_literals=True,
        allowed_schemes=("https",),
    )

    result = extract_entities(text, domain_policy=policy)
    assert [u.domain for u in result.allowed_urls] == ["docs.github.com"]
    assert [(u.domain, u.blocked_reason) for u in result.blocked_urls] == [
        ("evil.github.com", "denylisted"),
        ("192.168.1.10", "scheme_not_allowed"),
        ("news.ycombinator.com", "not_in_allowlist"),
    ]

    assert (
        evaluate_domain_policy("https://10.0.0.1/path", DomainPolicy(block_ip_literals=True)).reason
        == "ip_literal_blocked"
    )
    assert (
        evaluate_domain_policy(
            "https://sub.github.com",
            DomainPolicy(allowlist=("github.com",), allow_subdomains=False),
        ).reason
        == "not_in_allowlist"
    )

    redacted_text, count, blocked = redact_blocked_urls(text, policy, placeholder="[REDACTED]")
    assert count == 3
    assert len(blocked) == 3
    assert (
        redacted_text
        == "Good https://docs.github.com/a, bad [REDACTED], ip [REDACTED], other [REDACTED]"
    )

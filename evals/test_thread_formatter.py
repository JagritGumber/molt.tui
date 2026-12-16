"""Offline unit tests for agents.core.thread_formatter."""

from __future__ import annotations

from agents.core.thread_formatter import (
    X_URL_WEIGHTED_LENGTH,
    code_point_length,
    extract_urls,
    format_single_post,
    format_thread_preview,
    measure_weighted_length,
    normalize_draft_text,
    split_into_sentences,
    split_into_thread,
    validate_thread,
)


def test_weighted_length_counts_http_and_https_urls_as_23_chars():
    long_url = "https://github.com/JagritGumber/molt.tui/blob/main/src/agents/thread-formatter.ts"
    text = f"Check {long_url}. Also see http://example.org/docs/v2!"
    assert extract_urls(text) == [long_url, "http://example.org/docs/v2"]

    weighted = measure_weighted_length(text, url_weighting=True)
    assert weighted.url_count == 2
    assert weighted.weighted_length == (6 + X_URL_WEIGHTED_LENGTH + 11 + X_URL_WEIGHTED_LENGTH + 1)
    assert weighted.raw_length == code_point_length(text)

    unweighted = measure_weighted_length(text, url_weighting=False)
    assert unweighted.weighted_length == unweighted.raw_length


def test_balanced_parens_url_and_unicode_code_points():
    wiki = "https://en.wikipedia.org/wiki/Rust_(programming_language)"
    text = f"Read ({wiki}) now 🚀"
    assert extract_urls(text) == [wiki]

    res = measure_weighted_length(text, url_weighting=True)
    assert res.weighted_length == 36
    assert code_point_length("🚀🔥") == 2


def test_sentence_splitting_preserves_urls_and_abbreviations():
    text = (
        "Dr. Smith shipped v2.1 at https://example.com/release.html today. "
        "Did it pass e.g. CI checks? Yes! Ship it."
    )
    assert split_into_sentences(text) == [
        "Dr. Smith shipped v2.1 at https://example.com/release.html today.",
        "Did it pass e.g. CI checks?",
        "Yes!",
        "Ship it.",
    ]


def test_normalize_draft_text_cleans_whitespace_and_control_chars():
    raw = "  Line one\t\twith   spaces\r\n\r\n\r\nLine two\x07  \r\n\n"
    assert normalize_draft_text(raw) == "Line one with spaces\n\nLine two"
    assert normalize_draft_text(raw, preserve_line_breaks=False) == "Line one with spaces Line two"


def test_single_post_fast_path_and_optional_single_numbering():
    res = split_into_thread(
        "Shipped deterministic thread splitting today.",
        platform="x",
        numbering="prefix",
    )
    assert res.total_posts == 1
    assert res.posts[0].text == "Shipped deterministic thread splitting today."
    assert res.posts[0].numbering_label is None
    assert validate_thread(res.posts, platform="x").valid is True

    numbered = split_into_thread(
        "Short post.",
        platform="x",
        numbering="suffix",
        number_single_post=True,
        numbering_style="parens",
    )
    assert numbered.posts[0].text == "Short post. (1/1)"
    assert numbered.posts[0].numbering_label == "(1/1)"


def test_long_draft_splits_on_sentences_with_weighted_url_intact():
    long_url = (
        "https://example.com/very/long/path/with/query?param=deterministic&mode=offline&version=10"
    )
    draft = " ".join(
        [
            "First we rebuilt the offline scheduler so every rate limit window is predictable.",
            f"Second we published full architecture notes at {long_url} for anyone auditing the code.",
            "Third we removed every flaky timer from the test suite and locked deterministic clocks.",
            "Fourth we verified both TypeScript and Python produce matching outputs on edge cases.",
        ]
    )

    res = split_into_thread(
        draft,
        platform="x",
        max_chars=140,
        numbering="prefix",
        numbering_style="slash",
    )
    assert res.total_posts >= 3
    assert res.total_urls == 1
    assert any(long_url in p.urls for p in res.posts)
    for i, post in enumerate(res.posts):
        assert post.index == i + 1
        assert post.total == res.total_posts
        assert post.text.startswith(f"{i + 1}/{res.total_posts} ")
        assert post.weighted_length <= 140
    assert validate_thread(res.posts, platform="x", max_chars=140).valid is True


def test_moltbook_unweighted_500_char_limit():
    url = "https://moltbook.local/posts/very-long-slug-for-unweighted-platform-check-1234567890"
    draft = ("Alpha beta gamma delta. " * 22) + url
    res = split_into_thread(draft, platform="moltbook", numbering="suffix")

    assert res.platform == "moltbook"
    assert res.max_chars == 500
    assert res.url_weighting is False
    assert res.total_posts == 2
    for post in res.posts:
        assert post.weighted_length == post.raw_length
        assert post.weighted_length <= 500


def test_numbering_converges_across_two_digit_post_counts():
    sentences = [f"Point {idx + 1} explains deterministic chunking clearly." for idx in range(14)]
    res = split_into_thread(
        " ".join(sentences),
        platform="x",
        max_chars=65,
        numbering="suffix",
        numbering_style="brackets",
    )
    assert res.total_posts >= 10
    for post in res.posts:
        assert post.text.endswith(f"[{post.index}/{res.total_posts}]")
        assert post.weighted_length <= 65
    assert validate_thread(res.posts, platform="x", max_chars=65).valid is True


def test_manual_breaks_hard_split_truncation_and_preview():
    manual = "Intro hook.\n---\nSecond beat with details.\n///\nFinal takeaway."
    res = split_into_thread(manual, platform="x", numbering="prefix")
    assert res.total_posts == 3
    assert [p.body for p in res.posts] == [
        "Intro hook.",
        "Second beat with details.",
        "Final takeaway.",
    ]

    huge_token = "x" * 45
    hard_split = split_into_thread(
        f"prefix {huge_token} suffix",
        platform="x",
        max_chars=20,
        numbering="none",
    )
    assert hard_split.total_posts >= 3
    for post in hard_split.posts:
        assert post.weighted_length <= 20

    empty = split_into_thread("   \n\n  ")
    assert empty.total_posts == 0
    assert empty.posts == ()
    assert len(empty.warnings) == 1
    assert validate_thread(empty.posts).valid is False

    limited = split_into_thread(
        "One. Two. Three. Four.",
        max_chars=10,
        max_posts=2,
        numbering="none",
    )
    assert limited.truncated is True
    assert limited.total_posts == 2

    single = format_single_post(
        "This single post is intentionally too long to fit inside thirty chars cleanly.",
        platform="x",
        max_chars=30,
    )
    assert single.truncated is True
    assert single.weighted_length <= 30
    assert single.text.endswith("...")

    preview = format_thread_preview(limited)
    assert "[1/2]" in preview
    assert "\u2014" not in preview
    assert limited.to_dict()["totalPosts"] == 2

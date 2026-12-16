import { describe, expect, test } from "bun:test";

import {
  codePointLength,
  extractUrls,
  formatSinglePost,
  formatThreadPreview,
  measureWeightedLength,
  normalizeDraftText,
  splitIntoSentences,
  splitIntoThread,
  validateThread,
  X_URL_WEIGHTED_LENGTH,
} from "../src/agents/thread-formatter.ts";

describe("TS weighted length and URL extraction", () => {
  test("weights http and https URLs at 23 chars while preserving trailing punctuation", () => {
    const longUrl = "https://github.com/JagritGumber/molt.tui/blob/main/src/agents/thread-formatter.ts";
    const text = `Check ${longUrl}. Also see http://example.org/docs/v2!`;
    const urls = extractUrls(text);
    expect(urls).toEqual([longUrl, "http://example.org/docs/v2"]);

    const weighted = measureWeightedLength(text, { urlWeighting: true });
    expect(weighted.urlCount).toBe(2);
    // "Check " (6) + 23 + ". Also see " (11) + 23 + "!" (1) = 64
    expect(weighted.weightedLength).toBe(6 + X_URL_WEIGHTED_LENGTH + 11 + X_URL_WEIGHTED_LENGTH + 1);
    expect(weighted.rawLength).toBe(codePointLength(text));

    const unweighted = measureWeightedLength(text, { urlWeighting: false });
    expect(unweighted.weightedLength).toBe(unweighted.rawLength);
  });

  test("handles balanced parentheses inside URLs and counts Unicode code points", () => {
    const wiki = "https://en.wikipedia.org/wiki/Rust_(programming_language)";
    const text = `Read (${wiki}) now 🚀`;
    expect(extractUrls(text)).toEqual([wiki]);

    const res = measureWeightedLength(text, { urlWeighting: true });
    // "Read (" (6) + 23 + ") now " (6) + 1 (🚀) = 36
    expect(res.weightedLength).toBe(36);
    expect(codePointLength("🚀🔥")).toBe(2);
  });
});

describe("TS sentence splitting and text normalization", () => {
  test("splits sentences without breaking URLs or common abbreviations", () => {
    const text =
      "Dr. Smith shipped v2.1 at https://example.com/release.html today. Did it pass e.g. CI checks? Yes! Ship it.";
    const sentences = splitIntoSentences(text);
    expect(sentences).toEqual([
      "Dr. Smith shipped v2.1 at https://example.com/release.html today.",
      "Did it pass e.g. CI checks?",
      "Yes!",
      "Ship it.",
    ]);
  });

  test("normalizes line endings, tabs, control chars, and extra blank lines", () => {
    const raw = "  Line one\t\twith   spaces\r\n\r\n\r\nLine two\x07  \r\n\n";
    expect(normalizeDraftText(raw)).toBe("Line one with spaces\n\nLine two");
    expect(normalizeDraftText(raw, { preserveLineBreaks: false })).toBe(
      "Line one with spaces Line two",
    );
  });
});

describe("TS deterministic thread splitter and formatter", () => {
  test("keeps short single post intact and skips numbering by default", () => {
    const res = splitIntoThread("Shipped deterministic thread splitting today.", {
      platform: "x",
      numbering: "prefix",
    });
    expect(res.totalPosts).toBe(1);
    expect(res.posts[0]!.text).toBe("Shipped deterministic thread splitting today.");
    expect(res.posts[0]!.numberingLabel).toBeNull();
    expect(validateThread(res.posts, { platform: "x" }).valid).toBe(true);

    const numbered = splitIntoThread("Short post.", {
      platform: "x",
      numbering: "suffix",
      numberSinglePost: true,
      numberingStyle: "parens",
    });
    expect(numbered.posts[0]!.text).toBe("Short post. (1/1)");
    expect(numbered.posts[0]!.numberingLabel).toBe("(1/1)");
  });

  test("splits long draft on sentence boundaries and preserves long URLs under X weighting", () => {
    const longUrl =
      "https://example.com/very/long/path/with/query?param=deterministic&mode=offline&version=10";
    const draft = [
      "First we rebuilt the offline scheduler so every rate limit window is predictable.",
      `Second we published full architecture notes at ${longUrl} for anyone auditing the code.`,
      "Third we removed every flaky timer from the test suite and locked deterministic clocks.",
      "Fourth we verified both TypeScript and Python produce matching outputs on edge cases.",
    ].join(" ");

    const res = splitIntoThread(draft, {
      platform: "x",
      maxChars: 140,
      numbering: "prefix",
      numberingStyle: "slash",
    });

    expect(res.totalPosts).toBeGreaterThanOrEqual(3);
    expect(res.totalUrls).toBe(1);
    expect(res.posts.some((p) => p.urls.includes(longUrl))).toBe(true);
    for (let i = 0; i < res.posts.length; i++) {
      const post = res.posts[i]!;
      expect(post.index).toBe(i + 1);
      expect(post.total).toBe(res.totalPosts);
      expect(post.text.startsWith(`${i + 1}/${res.totalPosts} `)).toBe(true);
      expect(post.weightedLength).toBeLessThanOrEqual(140);
    }
    expect(validateThread(res.posts, { platform: "x", maxChars: 140 }).valid).toBe(true);
  });

  test("respects Moltbook 500-char default limit with unweighted URLs", () => {
    const url = "https://moltbook.local/posts/very-long-slug-for-unweighted-platform-check-1234567890";
    const draft = `${"Alpha beta gamma delta. ".repeat(22)}${url}`;
    const res = splitIntoThread(draft, { platform: "moltbook", numbering: "suffix" });

    expect(res.platform).toBe("moltbook");
    expect(res.maxChars).toBe(500);
    expect(res.urlWeighting).toBe(false);
    expect(res.totalPosts).toBe(2);
    for (const post of res.posts) {
      expect(post.weightedLength).toBe(post.rawLength);
      expect(post.weightedLength).toBeLessThanOrEqual(500);
    }
  });

  test("converges numbering width accurately across 10+ posts and supports brackets style", () => {
    const sentences = Array.from(
      { length: 14 },
      (_, idx) => `Point ${idx + 1} explains deterministic chunking clearly.`,
    );
    const res = splitIntoThread(sentences.join(" "), {
      platform: "x",
      maxChars: 65,
      numbering: "suffix",
      numberingStyle: "brackets",
    });

    expect(res.totalPosts).toBeGreaterThanOrEqual(10);
    for (const post of res.posts) {
      expect(post.text.endsWith(`[${post.index}/${res.totalPosts}]`)).toBe(true);
      expect(post.weightedLength).toBeLessThanOrEqual(65);
    }
    expect(validateThread(res.posts, { platform: "x", maxChars: 65 }).valid).toBe(true);
  });

  test("splits on manual markers, word boundaries, and hard-splits oversized tokens safely", () => {
    const manual = "Intro hook.\n---\nSecond beat with details.\n///\nFinal takeaway.";
    const res = splitIntoThread(manual, { platform: "x", numbering: "prefix" });
    expect(res.totalPosts).toBe(3);
    expect(res.posts.map((p) => p.body)).toEqual([
      "Intro hook.",
      "Second beat with details.",
      "Final takeaway.",
    ]);

    const hugeToken = "x".repeat(45);
    const hardSplit = splitIntoThread(`prefix ${hugeToken} suffix`, {
      platform: "x",
      maxChars: 20,
      numbering: "none",
    });
    expect(hardSplit.totalPosts).toBeGreaterThanOrEqual(3);
    for (const post of hardSplit.posts) {
      expect(post.weightedLength).toBeLessThanOrEqual(20);
    }
    expect(hardSplit.posts.map((p) => p.text).join("")).toContain("x".repeat(20));
  });

  test("supports maxPosts truncation, formatSinglePost, empty drafts, and preview formatting", () => {
    const empty = splitIntoThread("   \n\n  ");
    expect(empty.totalPosts).toBe(0);
    expect(empty.posts).toEqual([]);
    expect(empty.warnings.length).toBe(1);
    expect(validateThread(empty.posts).valid).toBe(false);

    const limited = splitIntoThread("One. Two. Three. Four.", {
      maxChars: 10,
      maxPosts: 2,
      numbering: "none",
    });
    expect(limited.truncated).toBe(true);
    expect(limited.totalPosts).toBe(2);
    expect(limited.warnings.length).toBe(1);

    const single = formatSinglePost(
      "This single post is intentionally too long to fit inside thirty chars cleanly.",
      { platform: "x", maxChars: 30 },
    );
    expect(single.truncated).toBe(true);
    expect(single.weightedLength).toBeLessThanOrEqual(30);
    expect(single.text.endsWith("...")).toBe(true);

    const preview = formatThreadPreview(limited);
    expect(preview).toContain("[1/2]");
    expect(preview).not.toContain("\u2014");
  });
});

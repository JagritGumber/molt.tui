import { describe, expect, test } from "bun:test";

import {
  canonicalizeFeedUrl,
  computeFeedTextSimilarity,
  computeShingleJaccard,
  computeTokenShingles,
  dedupeFeedItems,
  tokenizeFeedText,
} from "../src/utils/feed-dedupe.ts";

describe("feed URL canonicalizer", () => {
  test("strips utm_*, fbclid, ref, fragments, default ports, and sorts query params", () => {
    const raw =
      "HTTPS://WWW.Example.COM:443/blog//2026/release/?utm_source=hn&b=2&fbclid=abc123&a=1&ref=newsletter&UTM_MEDIUM=social#comments";
    expect(canonicalizeFeedUrl(raw)).toBe("https://example.com/blog/2026/release?a=1&b=2");

    expect(
      canonicalizeFeedUrl("http://news.ycombinator.com:80/item?id=424242&utm_campaign=top"),
    ).toBe("http://news.ycombinator.com/item?id=424242");

    expect(
      canonicalizeFeedUrl("http://example.com/post/", { upgradeHttpToHttps: true }),
    ).toBe("https://example.com/post");

    expect(
      canonicalizeFeedUrl("https://www.example.com/post#top", {
        stripWww: false,
        stripFragment: false,
      }),
    ).toBe("https://www.example.com/post#top");

    expect(
      canonicalizeFeedUrl("https://example.com/p?ref=keepme&custom_track=1&id=7", {
        keepParams: ["ref"],
        extraStripParams: ["custom_track"],
      }),
    ).toBe("https://example.com/p?id=7&ref=keepme");

    expect(canonicalizeFeedUrl("//cdn.example.com/a/b/../c/?utm_term=x")).toBe(
      "https://cdn.example.com/a/c",
    );
    expect(canonicalizeFeedUrl("javascript:alert(1)")).toBe("");
    expect(canonicalizeFeedUrl("not a url")).toBe("");
    expect(canonicalizeFeedUrl("")).toBe("");
  });
});

describe("token shingles and Jaccard similarity", () => {
  test("normalizes text, removes URLs and stopwords, and computes deterministic shingles", () => {
    const tokens = tokenizeFeedText(
      "The Bun 1.4 Release cuts cold-start latency by 40% https://bun.sh/?utm_source=x",
    );
    expect(tokens).toEqual(["bun", "1", "4", "release", "cuts", "cold", "start", "latency", "40"]);

    const shingles = computeTokenShingles("Bun cuts cold start latency", { shingleSize: 2 });
    expect(shingles).toEqual(["bun cuts", "cold start", "cuts cold", "start latency"]);

    const shortShingle = computeTokenShingles("Rust compiler", { shingleSize: 3 });
    expect(shortShingle).toEqual(["rust compiler"]);

    const simSame = computeFeedTextSimilarity(
      "OpenAI releases GPT-5 benchmark report for coding agents",
      "OpenAI releases GPT-5 benchmark report for coding agents (HN)",
    );
    expect(simSame).toBeGreaterThan(0.8);

    const simDifferent = computeFeedTextSimilarity(
      "OpenAI releases GPT-5 benchmark report for coding agents",
      "PostgreSQL 18 improves vacuum throughput on NVMe clusters",
    );
    expect(simDifferent).toBe(0);
    expect(computeShingleJaccard([], ["a b"])).toBe(0);
  });
});

describe("near-duplicate feed filter", () => {
  test("deduplicates by canonical URL, exact normalized text, and shingle similarity", () => {
    const items = [
      {
        id: "f1",
        title: "Bun 1.4 cuts cold-start latency for CLI tools",
        url: "https://www.bun.sh/blog/bun-1-4/?utm_source=hn&ref=frontpage",
        score: 120,
      },
      {
        id: "f2",
        title: "Completely different headline pointing to same canonical link",
        url: "https://bun.sh/blog/bun-1-4?fbclid=xyz999",
        score: 80,
      },
      {
        id: "f3",
        title: "Bun 1.4 cuts cold-start latency for CLI tools!",
        url: "https://aggregator.example.com/story/99",
        score: 60,
      },
      {
        id: "f4",
        title: "Bun 1.4 cuts cold-start latency for CLI tools in Linux",
        url: "https://other-news.example.com/bun-1-4",
        score: 210,
      },
      {
        id: "f5",
        title: "SQLite WAL checkpoints under concurrent write bursts",
        url: "https://sqlite.org/wal-notes",
        score: 95,
      },
    ];

    const firstPolicy = dedupeFeedItems(items);
    expect(firstPolicy.kept.map((i) => i.id)).toEqual(["f1", "f5"]);
    expect(firstPolicy.stats).toEqual({
      inputCount: 5,
      keptCount: 2,
      duplicateCount: 3,
      byReason: {
        canonicalUrl: 1,
        exactText: 1,
        nearDuplicate: 1,
      },
    });
    expect(firstPolicy.duplicates.map((d) => [d.item.id, d.reason, d.duplicateOfId])).toEqual([
      ["f2", "canonical_url", "f1"],
      ["f3", "exact_text", "f1"],
      ["f4", "near_duplicate", "f1"],
    ]);

    // highest_score selects f4 (score 210) over f1 (score 120) for the Bun text cluster,
    // while f2 has same canonical URL as f1 (kept only if f1 isn't already deduped by f4)
    const scorePolicy = dedupeFeedItems(items, { keepPolicy: "highest_score" });
    expect(scorePolicy.kept.map((i) => i.id)).toEqual(["f2", "f4", "f5"]);

    // Existing items suppress incoming duplicates without appearing in kept
    const againstExisting = dedupeFeedItems(
      [
        {
          id: "new-1",
          title: "SQLite WAL checkpoints under concurrent write bursts",
          url: "https://sqlite.org/wal-notes?utm_medium=rss",
        },
        {
          id: "new-2",
          title: "Zero-allocation JSONL parsers in Rust",
          url: "https://rust-notes.example.com/jsonl",
        },
      ],
      {
        existingItems: [
          {
            id: "seen-1",
            title: "SQLite WAL checkpoints",
            url: "https://sqlite.org/wal-notes",
          },
        ],
      },
    );
    expect(againstExisting.kept.map((i) => i.id)).toEqual(["new-2"]);
    expect(againstExisting.duplicates).toHaveLength(1);
    expect(againstExisting.duplicates[0]?.duplicateOfExisting).toBe(true);
    expect(againstExisting.duplicates[0]?.duplicateOfId).toBe("seen-1");
  });
});

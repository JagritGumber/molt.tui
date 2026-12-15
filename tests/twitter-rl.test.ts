import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import {
  loadPlaybook,
  pickPatternRandom,
  sanitizeTweet,
  type Playbook,
} from "../src/agents/twitter-playbook.ts";
import {
  trackTweet,
  loadTracked,
  getTweetsToMeasure,
  recordMetrics,
  updatePatternWeights,
  parseTweetId,
  parseEngagement,
} from "../src/agents/twitter-rl.ts";

let tempHome: string;
let prevMoltuiHome: string | undefined;

beforeEach(() => {
  prevMoltuiHome = process.env.MOLTUI_HOME;
  tempHome = mkdtempSync(join(tmpdir(), "moltui-rl-test-"));
  process.env.MOLTUI_HOME = tempHome;
});

afterEach(() => {
  if (prevMoltuiHome === undefined) {
    delete process.env.MOLTUI_HOME;
  } else {
    process.env.MOLTUI_HOME = prevMoltuiHome;
  }
  rmSync(tempHome, { recursive: true, force: true });
});

describe("sanitizeTweet", () => {
  test("replaces smart quotes, em/en dashes, unicode ellipsis, pipes, and wrapping quotes", () => {
    const raw = "\u201cRust \u2014 fast \u2013 really\u2026 it\u2019s | great\u201d";
    expect(sanitizeTweet(raw)).toBe("Rust - fast - really... it's  great");
  });

  test("collapses excessive newlines and caps length at 280 chars", () => {
    const raw = "line1\n\n\n\nline2 " + "a".repeat(300);
    const cleaned = sanitizeTweet(raw);
    expect(cleaned.startsWith("line1\n\nline2 ")).toBe(true);
    expect(cleaned.length).toBe(280);
  });
});

describe("playbook loading and selection", () => {
  test("returns fresh playbook copies without mutating defaults across isolated homes", () => {
    const pb = loadPlaybook();
    const orig = pb.patterns[0]!.avgEngagement;
    pb.patterns[0]!.avgEngagement = 1;

    const otherHome = mkdtempSync(join(tmpdir(), "moltui-rl-test-2-"));
    try {
      process.env.MOLTUI_HOME = otherHome;
      const pb2 = loadPlaybook();
      expect(pb2.patterns[0]!.avgEngagement).toBe(orig);
    } finally {
      rmSync(otherHome, { recursive: true, force: true });
    }
  });

  test("handles zero-weight and empty playbooks safely", () => {
    const empty: Playbook = { patterns: [], styles: [], rules: [], avoid: [], updatedAt: "" };
    expect(() => pickPatternRandom(empty)).toThrow();

    const zeroWeight: Playbook = {
      patterns: [
        { name: "a", template: "", example: "", avgEngagement: 0, bestFor: [] },
        { name: "b", template: "", example: "", avgEngagement: 0, bestFor: [] },
      ],
      styles: [],
      rules: [],
      avoid: [],
      updatedAt: "",
    };
    const picked = pickPatternRandom(zeroWeight);
    expect(["a", "b"]).toContain(picked.name);

    const nanWeight: Playbook = {
      patterns: [
        { name: "nan-pat", template: "", example: "", avgEngagement: Number.NaN, bestFor: [] },
        { name: "ok-pat", template: "", example: "", avgEngagement: 5, bestFor: [] },
      ],
      styles: [],
      rules: [],
      avoid: [],
      updatedAt: "",
    };
    expect(pickPatternRandom(nanWeight).name).toBe("ok-pat");
  });
});

describe("bird output parsers", () => {
  test("parses tweet IDs from x.com and twitter.com URLs", () => {
    expect(parseTweetId("url: https://x.com/dev/status/1901234567890123456")).toBe("1901234567890123456");
    expect(parseTweetId("https://twitter.com/dev/status/42?s=20")).toBe("42");
    expect(parseTweetId("no url here")).toBeNull();
  });

  test("parses label-first, value-first, emoji, and comma-formatted engagement counts", () => {
    expect(parseEngagement("likes: 42  retweets: 5  replies: 3")).toEqual({
      likes: 42,
      retweets: 5,
      replies: 3,
    });
    expect(parseEngagement("1,234 likes  56 retweets  19 replies")).toEqual({
      likes: 1234,
      retweets: 56,
      replies: 19,
    });
    expect(parseEngagement("♡ 88  🔁 12  💬 7")).toEqual({
      likes: 88,
      retweets: 12,
      replies: 7,
    });
    expect(parseEngagement("88 ♡  12 🔁  7 💬")).toEqual({
      likes: 88,
      retweets: 12,
      replies: 7,
    });
    expect(parseEngagement("no metrics available")).toEqual({
      likes: 0,
      retweets: 0,
      replies: 0,
    });
  });
});

describe("RL tracking and weight updates", () => {
  test("tracks tweets, filters tweets older than 24h, records metrics, and updates playbook weights", () => {
    const now = Date.now();
    const oldTime = now - 25 * 60 * 60 * 1000;

    trackTweet("t1", "bold-claim", "hot take 1", oldTime);
    trackTweet("t2", "bold-claim", "hot take 2", oldTime);
    trackTweet("t3", "discovery", "quiet thought", oldTime);
    trackTweet("t4", "contrarian", "fresh tweet", now);

    const due = getTweetsToMeasure(now);
    expect(due.map((t) => t.tweetId)).toEqual(["t1", "t2", "t3"]);

    expect(recordMetrics("missing", 10, 2, 1)).toBe(false);
    expect(recordMetrics("t1", 50, 10, 10)).toBe(true); // score = 50 + 30 + 50 = 130
    expect(recordMetrics("t2", 40, 8, 8)).toBe(true);   // score = 40 + 24 + 40 = 104
    expect(recordMetrics("t3", 2, 0, 0)).toBe(true);    // score = 2

    const tracked = loadTracked();
    expect(tracked.find((t) => t.tweetId === "t1")?.score).toBe(130);
    expect(getTweetsToMeasure(now)).toHaveLength(0);

    const beforePb = loadPlaybook();
    const boldBefore = beforePb.patterns.find((p) => p.name === "bold-claim")!.avgEngagement;
    const discBefore = beforePb.patterns.find((p) => p.name === "discovery")!.avgEngagement;

    const result = updatePatternWeights();
    expect(result.updated).toBe(2);
    expect(result.changes).toHaveLength(2);

    const afterPb = loadPlaybook();
    const boldAfter = afterPb.patterns.find((p) => p.name === "bold-claim")!.avgEngagement;
    const discAfter = afterPb.patterns.find((p) => p.name === "discovery")!.avgEngagement;

    expect(boldAfter).not.toBe(boldBefore);
    expect(discAfter).toBeLessThan(discBefore);
    expect(discAfter).toBeGreaterThanOrEqual(1);
  });

  test("deduplicates repeated tweetId tracking and guards NaN/Infinity metrics", () => {
    trackTweet("", "bold-claim", "blank id ignored");
    expect(loadTracked()).toHaveLength(0);

    trackTweet("dup-1", "bold-claim", "v1", 1000);
    trackTweet("dup-1", "discovery", "v2", 2000);
    const tracked = loadTracked();
    expect(tracked).toHaveLength(1);
    expect(tracked[0]?.pattern).toBe("discovery");
    expect(tracked[0]?.content).toBe("v2");

    expect(recordMetrics("dup-1", Number.NaN, Number.POSITIVE_INFINITY, -5, Number.NaN)).toBe(true);
    const measured = loadTracked()[0]!;
    expect(measured.likes).toBe(0);
    expect(measured.retweets).toBe(0);
    expect(measured.replies).toBe(0);
    expect(measured.impressions).toBe(0);
    expect(measured.score).toBe(0);
  });
});

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { MoltbookPost } from "../src/clients/moltbook.ts";
import {
  clipToColumns,
  computeKarmaDelta,
  deobfuscate,
  evictOldest,
  formatActivityDetail,
  formatActivityTag,
  formatErrorMessage,
  formatStatsSummary,
  getAuthorName,
  getRateLimitFile,
  isCommentAllowed,
  isPostAllowed,
  isPostRelevant,
  loadRateState,
  matchTopicSubmolts,
  normalizeRateState,
  parseWordNumber,
  pickNextTopic,
  RATE_LIMIT_DEFAULTS,
  recordComment,
  recordPost,
  saveRateState,
  selectEngageCandidate,
  solveChallenge,
  timeAgo,
} from "../src/screens/social-logic.ts";
import { stripAnsi, termWidth } from "../src/tui/ansi.ts";

describe("social verification solver", () => {
  test("deobfuscates alternating caps, noise symbols, and split words", () => {
    expect(deobfuscate("tWeNtY! ThReE@ aCcElErAtEs# bY$ sEvEn")).toBe("twenty three accelerates by seven");
    expect(deobfuscate("fo r ty  two  do u bles")).toBe("forty two doubles");
    expect(deobfuscate("fo u r te en  plus  si x")).toBe("fourteen plus six");
  });

  test("parses compound word numbers, digits, and decimals", () => {
    expect(parseWordNumber("zero")).toBe(0);
    expect(parseWordNumber("thirty two")).toBe(32);
    expect(parseWordNumber("two hundred forty five")).toBe(245);
    expect(parseWordNumber("one thousand two hundred")).toBe(1200);
    expect(parseWordNumber("12.5")).toBe(12.5);
    expect(parseWordNumber("no numbers here")).toBeNull();
  });

  test("solves obfuscated math challenges deterministically", () => {
    expect(solveChallenge("tWeNtY ThReE aCcElErAtEs bY sEvEn")).toBe(30);
    expect(solveChallenge("ThIrTy TwO dOuBlEs")).toBe(64);
    expect(solveChallenge("fifty halves")).toBe(25);
    expect(solveChallenge("ten triples")).toBe(30);
    expect(solveChallenge("twenty five slows by five")).toBe(20);
    expect(solveChallenge("twelve times three")).toBe(36);
    expect(solveChallenge("one hundred divided by four")).toBe(25);
    expect(solveChallenge("12.5 doubles")).toBe(25);
    expect(solveChallenge("twenty plus zero")).toBe(20);
    expect(solveChallenge("ten divided by zero")).toBeNull();
    expect(solveChallenge("completely unsolvable text")).toBeNull();
  });
});

describe("social rate limiter", () => {
  let prevHome: string | undefined;
  let tempHome: string;

  beforeEach(() => {
    prevHome = process.env.MOLTUI_HOME;
    tempHome = mkdtempSync(join(tmpdir(), "moltui-rate-"));
    process.env.MOLTUI_HOME = tempHome;
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env.MOLTUI_HOME;
    else process.env.MOLTUI_HOME = prevHome;
    rmSync(tempHome, { recursive: true, force: true });
  });

  test("enforces comment cooldown, daily cap, and day rollover", () => {
    const day1 = Date.parse("2026-06-01T12:00:00Z");
    let state = normalizeRateState(null, day1);
    expect(isCommentAllowed(state, day1)).toBe(true);

    state = recordComment(state, day1);
    expect(state.commentCount).toBe(1);
    expect(isCommentAllowed(state, day1 + 10_000)).toBe(false);
    expect(isCommentAllowed(state, day1 + RATE_LIMIT_DEFAULTS.commentCooldownMs)).toBe(true);

    // Reaching daily cap blocks further comments on same day
    state = { ...state, commentCount: RATE_LIMIT_DEFAULTS.maxDailyComments, lastCommentMs: day1 };
    expect(isCommentAllowed(state, day1 + 60_000)).toBe(false);

    // Next day resets commentCount while preserving cooldown timestamps
    const day2 = Date.parse("2026-06-02T00:00:05Z");
    const rolled = normalizeRateState(state, day2);
    expect(rolled.date).toBe("2026-06-02");
    expect(rolled.commentCount).toBe(0);
    expect(rolled.lastCommentMs).toBe(day1);
    expect(isCommentAllowed(state, day2)).toBe(true);
  });

  test("enforces post cooldown cleanly", () => {
    const t0 = Date.parse("2026-06-01T12:00:00Z");
    let state = normalizeRateState(null, t0);
    expect(isPostAllowed(state, t0)).toBe(true);

    state = recordPost(state, t0);
    expect(isPostAllowed(state, t0 + 10 * 60 * 1000)).toBe(false);
    expect(isPostAllowed(state, t0 + RATE_LIMIT_DEFAULTS.postCooldownMs)).toBe(true);
  });

  test("persists rate state dynamically under MOLTUI_HOME and recovers from corrupt JSON", () => {
    const t0 = Date.parse("2026-06-01T12:00:00Z");
    expect(getRateLimitFile().startsWith(tempHome)).toBe(true);

    const saved = recordPost(recordComment(normalizeRateState(null, t0), t0), t0);
    saveRateState(saved);
    expect(loadRateState(t0)).toEqual(saved);

    // Corrupt JSON resets cleanly without throwing
    writeFileSync(getRateLimitFile(), "{broken json");
    const recovered = loadRateState(t0);
    expect(recovered.commentCount).toBe(0);
    expect(recovered.lastPostMs).toBe(0);
  });
});

describe("social helpers and formatters", () => {
  const samplePosts: MoltbookPost[] = [
    { id: "p1", submolt_name: "food", title: "Cooking pasta", content: "boil water", author: { name: "chef" } },
    { id: "p2", submolt_name: "rust", title: "Rust CLI tips", content: "fast binary builds", author_name: "ferris" },
    { id: "p3", submolt_name: "ai", title: "AI agent loops", content: "tool use benchmarks", author: { name: "botmaker" } },
  ];

  test("resolves author names across payload shapes", () => {
    expect(getAuthorName({ author: { name: "alice" } })).toBe("alice");
    expect(getAuthorName({ author_name: "bob" })).toBe("bob");
    expect(getAuthorName({ author: "carol" })).toBe("carol");
    expect(getAuthorName({})).toBe("unknown");
    expect(getAuthorName(null)).toBe("unknown");
  });

  test("formats relative timestamps and guards invalid/future dates", () => {
    const now = Date.parse("2026-06-01T12:00:00Z");
    expect(timeAgo("2026-06-01T11:59:30Z", now)).toBe("now");
    expect(timeAgo("2026-06-01T12:05:00Z", now)).toBe("now");
    expect(timeAgo("2026-06-01T11:45:00Z", now)).toBe("15m");
    expect(timeAgo("2026-06-01T09:00:00Z", now)).toBe("3h");
    expect(timeAgo("2026-05-30T12:00:00Z", now)).toBe("2d");
    expect(timeAgo("not-a-date", now)).toBe("");
  });

  test("filters relevance, rotates topics, and prefers relevant engage candidates", () => {
    expect(isPostRelevant(samplePosts[1]!, ["rust", "ai"])).toBe(true);
    expect(isPostRelevant(samplePosts[0]!, ["rust", "ai"])).toBe(false);
    expect(isPostRelevant(samplePosts[0]!, [])).toBe(false);

    expect(pickNextTopic(["rust", "ai", "sql"], ["rust", "sql"], () => 0)).toBe("ai");
    expect(pickNextTopic(["rust"], [], () => 0)).toBeUndefined();
    expect(pickNextTopic(["rust", "ai"], ["rust", "ai"], () => 0)).toBeUndefined();

    const engaged = new Set<string>(["p3"]);
    const picked = selectEngageCandidate(samplePosts, engaged, ["rust"], () => 0);
    expect(picked?.id).toBe("p2");

    const allEngaged = new Set<string>(["p1", "p2", "p3"]);
    expect(selectEngageCandidate(samplePosts, allEngaged, ["rust"])).toBeNull();
  });

  test("matches topic submolts on word boundaries only", () => {
    const submolts = [
      { name: "rustlang", description: "Discussing Rust and Cargo" },
      { name: "food", description: "Best escargot in town" },
      { name: "ai", description: "Already subscribed" },
    ];
    const matched = matchTopicSubmolts(submolts, ["rust", "cargo", "ai"], new Set(["ai"]));
    expect(matched.map((m) => m.name)).toEqual(["rustlang"]);
  });

  test("evicts oldest set entries while keeping newest", () => {
    const s = new Set(["a", "b", "c", "d", "e"]);
    evictOldest(s, 3, 2);
    expect([...s]).toEqual(["d", "e"]);
  });

  test("formats errors, tags, stats, and clipped columns safely", () => {
    expect(formatErrorMessage(new Error("line1\nline2"), 20)).toBe("line1 line2");
    expect(formatErrorMessage("")).toBe("failed");
    expect(formatActivityDetail("hello\nworld", 8)).toBe("hello wo");
    expect(formatActivityTag("tweet")).toBe("T");
    expect(formatActivityTag("custom")).toBe("C");

    expect(clipToColumns("hello", 0)).toBe("");
    const clipped = clipToColumns("\x1b[36mhello world\x1b[0m", 5);
    expect(termWidth(stripAnsi(clipped))).toBe(5);
    expect(stripAnsi(clipped)).toBe("hello");

    expect(computeKarmaDelta([{ time: "10:00", karma: 10 }, { time: "11:00", karma: 17 }])).toBe(7);
    expect(computeKarmaDelta([{ time: "10:00", karma: 10 }])).toBe(0);
    expect(
      formatStatsSummary({
        postsCreated: 2,
        commentsWritten: 3,
        upvotesGiven: 5,
        repliesSent: 1,
        followsMade: 4,
        karmaHistory: [{ time: "10:00", karma: 10 }, { time: "11:00", karma: 14 }],
      }),
    ).toBe("2p 3c 5u 1r 4f +4");
  });
});

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  addLearning,
  buildAgentMemoryIndex,
  buildContextualLearningPrompt,
  buildMemoryIndex,
  computeMemoryRecencyWeight,
  getLearnings,
  normalizeMemoryTags,
  retrieveLearnings,
  retrieveMemoryNotes,
  searchLearningsByTags,
  searchMemoryByTags,
  type MemoryNote,
} from "../src/agents/learnings.ts";

const NOW_ISO = "2026-12-16T00:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);

const SAMPLE_NOTES: MemoryNote[] = [
  {
    id: "n-old-rust",
    timestamp: "2026-11-16T00:00:00.000Z", // 30 days old
    type: "prefer",
    lesson: "Prefer concrete Rust latency benchmarks over vague claims",
    strength: 4,
    tags: ["Rust", "benchmarks", "perf_tips"],
  },
  {
    id: "n-new-rust",
    timestamp: "2026-12-15T12:00:00.000Z", // 12 hours old
    type: "prefer",
    lesson: "Share concrete Rust latency benchmarks with p99 numbers",
    strength: 4,
    tags: ["rust", "Benchmarks"],
  },
  {
    id: "n-avoid-hashtags",
    timestamp: "2026-12-15T00:00:00.000Z", // 1 day old
    type: "avoid",
    lesson: "Never add hashtag blocks to technical posts",
    strength: 5,
    tags: ["formatting", "twitter"],
  },
  {
    id: "n-style-short",
    timestamp: "2026-12-09T00:00:00.000Z", // 7 days old (exact 1 half-life)
    type: "style",
    lesson: "Keep build-in-public updates under 140 chars",
    strength: 3,
    tags: ["twitter", "shipping"],
  },
];

describe("agent memory-note indexing and tag search (TS)", () => {
  test("normalizes tags and builds deterministic inverted indexes", () => {
    expect(normalizeMemoryTags(["  Rust ", "perf_tips", "RUST", "a / b"])).toEqual([
      "a-b",
      "perf-tips",
      "rust",
    ]);

    const index = buildMemoryIndex(SAMPLE_NOTES);
    expect(index.allTags).toEqual(["benchmarks", "formatting", "perf-tips", "rust", "shipping", "twitter"]);
    expect(index.byTag.get("rust")).toEqual(["n-new-rust", "n-old-rust"]);
    expect(index.byType.get("avoid")).toEqual(["n-avoid-hashtags"]);
    expect(index.byToken.get("benchmarks")).toEqual(["n-new-rust", "n-old-rust"]);
  });

  test("supports any/all tag search with type filtering and deterministic ordering", () => {
    const index = buildMemoryIndex(SAMPLE_NOTES);

    const anyMatch = searchMemoryByTags(index, ["twitter", "rust"]);
    expect(anyMatch.map((n) => n.id)).toEqual([
      "n-avoid-hashtags", // strength 5
      "n-new-rust", // strength 4, newer
      "n-old-rust", // strength 4, older
      "n-style-short", // strength 3
    ]);

    const allMatch = searchMemoryByTags(index, ["rust", "perf_tips"], { matchMode: "all" });
    expect(allMatch.map((n) => n.id)).toEqual(["n-old-rust"]);

    const avoidOnly = searchMemoryByTags(index, ["twitter"], { types: ["avoid"] });
    expect(avoidOnly.map((n) => n.id)).toEqual(["n-avoid-hashtags"]);
  });
});

describe("recency-weighted memory retrieval and learning store integration (TS)", () => {
  let prevHome: string | undefined;
  let tempHome: string;

  beforeEach(() => {
    prevHome = process.env.MOLTUI_HOME;
    tempHome = mkdtempSync(join(tmpdir(), "moltui-mem-test-"));
    process.env.MOLTUI_HOME = tempHome;
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env.MOLTUI_HOME;
    else process.env.MOLTUI_HOME = prevHome;
    rmSync(tempHome, { recursive: true, force: true });
  });

  test("applies exponential half-life decay and ranks fresher matching notes higher", () => {
    const atHalfLife = computeMemoryRecencyWeight("2026-12-09T00:00:00.000Z", NOW_MS, 168, 0.15);
    expect(atHalfLife).toBeCloseTo(0.5, 5);

    const stale = computeMemoryRecencyWeight("2020-01-01T00:00:00.000Z", NOW_MS, 168, 0.15);
    expect(stale).toBe(0.15);

    const future = computeMemoryRecencyWeight("2027-01-01T00:00:00.000Z", NOW_MS, 168, 0.15);
    expect(future).toBe(1);

    const retrieved = retrieveMemoryNotes(SAMPLE_NOTES, {
      query: "Rust latency benchmarks",
      nowMs: NOW_MS,
    });
    expect(retrieved.map((r) => r.note.id)).toEqual(["n-new-rust", "n-old-rust"]);
    expect(retrieved[0]!.score).toBeGreaterThan(retrieved[1]!.score);
    expect(retrieved[0]!.recencyWeight).toBeGreaterThan(retrieved[1]!.recencyWeight);
    expect(retrieved[0]!.matchedTokens).toEqual(["benchmarks", "latency", "rust"]);
  });

  test("persists normalized tags in learnings store and builds contextual prompt", () => {
    const saved = addLearning("roboki", {
      type: "avoid",
      lesson: "Never post vague hype about AI launches",
      strength: 5,
      tags: ["Twitter", "Hype_Check", "twitter"],
    });
    addLearning("roboki", {
      type: "prefer",
      lesson: "Include concrete latency benchmarks in Rust posts",
      strength: 4,
      tags: ["rust", "benchmarks"],
    });

    expect(saved.tags).toEqual(["hype-check", "twitter"]);
    expect(getLearnings("roboki").length).toBe(2);

    const idx = buildAgentMemoryIndex("roboki");
    expect(idx.allTags).toEqual(["benchmarks", "hype-check", "rust", "twitter"]);

    const tagHits = searchLearningsByTags("roboki", ["HYPE_CHECK"]);
    expect(tagHits.length).toBe(1);
    expect(tagHits[0]!.id).toBe(saved.id);

    const retrieved = retrieveLearnings("roboki", {
      query: "Rust benchmarks",
      tags: ["rust"],
      tagMatchMode: "all",
    });
    expect(retrieved.length).toBe(1);
    expect(retrieved[0]!.matchedTags).toEqual(["rust"]);

    const prompt = buildContextualLearningPrompt("roboki", {
      query: "vague hype",
    });
    expect(prompt).toContain("RELEVANT MEMORY NOTES:");
    expect(prompt).toContain("DON'T: Never post vague hype about AI launches");
    expect(prompt).toContain("[hype-check, twitter]");
  });
});

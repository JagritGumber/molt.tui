import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  SessionRecorder,
  type SessionEvent,
} from "../src/agents/session-recorder.ts";
import {
  buildTranscriptIndexFromJsonl,
  buildTranscriptSearchIndex,
  extractHighlightedSnippet,
  loadTranscriptSearchIndex,
  parseSearchQuery,
  searchTranscripts,
} from "../src/agents/transcript-search.ts";

function makeSampleEvents(): SessionEvent[] {
  return [
    {
      seq: 1,
      ts: "2026-12-10T09:00:00.000Z",
      sessionId: "sess-alpha",
      kind: "session_start",
      actor: "system",
      summary: "Bootstrapped offline pipeline for trend scraping",
      payload: { role: "system", tags: ["bootstrap", "pipeline"] },
    },
    {
      seq: 2,
      ts: "2026-12-10T09:05:00.000Z",
      sessionId: "sess-alpha",
      kind: "llm_call",
      actor: "roboki",
      summary: "Drafted build-in-public post about Rust cold start latency",
      payload: {
        role: "assistant",
        tags: ["rust", "build-in-public"],
        draft: "Cut cold start latency by 42% using Rust and wasm workers #performance",
      },
    },
    {
      seq: 3,
      ts: "2026-12-11T14:30:00.000Z",
      sessionId: "sess-beta",
      kind: "agent_action",
      actor: "roboki",
      summary: "Published thread on TypeScript bundler performance benchmarks",
      payload: {
        role: "assistant",
        tags: ["typescript", "benchmarks"],
        platform: "x",
        note: "Measured 3.2x faster rebuilds on warm cache",
      },
    },
    {
      seq: 4,
      ts: "2026-12-12T22:15:00.000Z",
      sessionId: "sess-beta",
      kind: "error",
      actor: "watchdog",
      summary: "Rate limit hit while posting to x API",
      payload: {
        role: "monitor",
        tags: ["rate-limit", "incident"],
        detail: "Retry after 900s; authorization Bearer sk-secret-token-1234567890",
      },
    },
    {
      seq: 5,
      ts: "2026-12-13T11:00:00.000Z",
      sessionId: "sess-gamma",
      kind: "note",
      actor: "operator",
      summary: "Operator requested shorter cold start benchmark breakdown",
      payload: {
        role: "user",
        tags: ["feedback", "rust"],
        comment: "Focus on latency numbers and concrete cold start measurements",
      },
    },
  ];
}

describe("TS session transcript search index", () => {
  test("parses multi-term queries and quoted exact phrases deterministically", () => {
    const parsed = parseSearchQuery('  "cold start"   Rust Latency  ');
    expect(parsed.phrases).toEqual(["cold start"]);
    expect(parsed.terms).toEqual(["cold", "latency", "rust", "start"]);
    expect(parsed.highlightTerms[0]).toBe("cold start");
  });

  test("ranks summary and exact phrase matches higher with deterministic tie-breaking", () => {
    const events = makeSampleEvents();
    const indexA = buildTranscriptSearchIndex(events);
    const indexB = buildTranscriptSearchIndex([...events].reverse());

    const resA = searchTranscripts(indexA, { query: '"cold start" latency rust' });
    const resB = searchTranscripts(indexB, { query: '"cold start" latency rust' });

    expect(resA.totalIndexed).toBe(5);
    expect(resA.totalMatched).toBe(2);
    expect(resA.hits.map((h) => h.document.id)).toEqual(resB.hits.map((h) => h.document.id));
    expect(resA.hits[0]!.document.id).toBe("sess-alpha#2");
    expect(resA.hits[0]!.matchedPhrases).toEqual(["cold start"]);
    expect(resA.hits[0]!.matchedTerms).toEqual(["cold", "latency", "rust", "start"]);
    expect(resA.hits[0]!.score).toBeGreaterThan(resA.hits[1]!.score);
  });

  test("filters by role, date window, kind, and tags (any and all modes)", () => {
    const index = buildTranscriptSearchIndex(makeSampleEvents());

    const byRole = searchTranscripts(index, { role: "assistant" });
    expect(byRole.hits.map((h) => h.document.id)).toEqual(["sess-beta#3", "sess-alpha#2"]);

    const byActorRole = searchTranscripts(index, { roles: ["watchdog"] });
    expect(byActorRole.hits.map((h) => h.document.id)).toEqual(["sess-beta#4"]);

    const byDateWindow = searchTranscripts(index, {
      from: "2026-12-11",
      to: "2026-12-12",
    });
    expect(byDateWindow.hits.map((h) => h.document.id)).toEqual(["sess-beta#4", "sess-beta#3"]);

    const byTagsAll = searchTranscripts(index, {
      tags: ["rust", "performance"],
      tagMatchMode: "all",
    });
    expect(byTagsAll.hits.map((h) => h.document.id)).toEqual(["sess-alpha#2"]);

    const byTagsAny = searchTranscripts(index, {
      tags: ["incident", "feedback"],
      tagMatchMode: "any",
    });
    expect(byTagsAny.hits.map((h) => h.document.id)).toEqual(["sess-gamma#5", "sess-beta#4"]);

    expect(() => searchTranscripts(index, { from: "not-a-date" })).toThrow();
  });

  test("redacts secrets by default before indexing and searching", () => {
    const index = buildTranscriptSearchIndex(makeSampleEvents());
    const secretHit = searchTranscripts(index, { query: "sk-secret-token-1234567890" });
    expect(secretHit.totalMatched).toBe(0);

    const rateHit = searchTranscripts(index, { query: "rate limit" });
    expect(rateHit.totalMatched).toBe(1);
    expect(rateHit.hits[0]!.document.fullText).not.toContain("sk-secret-token-1234567890");
    expect(rateHit.hits[0]!.document.fullText).toContain("[REDACTED]");
  });

  test("loads and indexes JSONL transcripts from disk while skipping corrupt lines", () => {
    const tempHome = mkdtempSync(join(tmpdir(), "moltui-tsearch-"));
    try {
      let tick = Date.parse("2026-12-14T08:00:00.000Z");
      const rec = new SessionRecorder({
        sessionId: "disk-run-1",
        clock: () => {
          tick += 1000;
          return tick;
        },
      });
      rec.record("agent_action", "builder", "Benchmarked SQLite WAL throughput", {
        role: "assistant",
        tags: ["sqlite", "benchmark"],
      });
      const jsonlPath = rec.saveJsonl(join(tempHome, "sessions", "disk-run-1.jsonl"));
      // Append a corrupt JSONL line to confirm tolerant parsing
      writeFileSync(jsonlPath, rec.toJsonl() + "{corrupt-line\n", "utf-8");

      const index = loadTranscriptSearchIndex(tempHome);
      expect(index.sessionCount).toBe(1);
      expect(index.skippedLines).toBe(1);
      expect(index.documents.length).toBe(1);

      const res = searchTranscripts(index, { query: "SQLite throughput", tags: ["benchmark"] });
      expect(res.totalMatched).toBe(1);
      expect(res.hits[0]!.snippet.highlighted).toContain("<<SQLite>>");
      expect(res.hits[0]!.snippet.highlighted).toContain("<<throughput>>");

      const fromRaw = buildTranscriptIndexFromJsonl(rec.toJsonl());
      expect(fromRaw.documents.length).toBe(1);
    } finally {
      rmSync(tempHome, { recursive: true, force: true });
    }
  });
});

describe("TS transcript snippet highlighter", () => {
  test("extracts highest-density context window with preserved casing and ellipsis", () => {
    const longText =
      "Introductory context that is intentionally verbose and sits far away from the target region. " +
      "Later in the run, the Rust worker reduced Cold Start latency from 420ms to 95ms under steady load. " +
      "Trailing diagnostics about disk usage and background maintenance jobs follow afterwards.";

    const snippet = extractHighlightedSnippet(longText, ["cold start", "rust", "latency"], {
      contextChars: 24,
      maxLength: 100,
      highlightOpen: "[",
      highlightClose: "]",
    });

    expect(snippet.truncatedStart).toBe(true);
    expect(snippet.truncatedEnd).toBe(true);
    expect(snippet.highlighted.startsWith("...")).toBe(true);
    expect(snippet.highlighted.endsWith("...")).toBe(true);
    expect(snippet.highlighted).toContain("[Rust]");
    expect(snippet.highlighted).toContain("[Cold Start]");
    expect(snippet.highlighted).toContain("[latency]");
    expect(snippet.spans.length).toBe(3);

    for (const span of snippet.spans) {
      const slice = snippet.text.slice(span.start, span.end).toLowerCase();
      expect(slice).toBe(span.term);
    }
  });

  test("handles overlapping terms and empty query fallback cleanly", () => {
    const merged = extractHighlightedSnippet("TypeScript script runner", ["typescript", "script"]);
    expect(merged.highlighted).toBe("<<TypeScript>> <<script>> runner");
    expect(merged.spans.length).toBe(2);

    const fallback = extractHighlightedSnippet("Short summary without query terms", [], {
      maxLength: 24,
    });
    expect(fallback.spans).toEqual([]);
    expect(fallback.truncatedEnd).toBe(true);
    expect(fallback.text.endsWith("...")).toBe(true);
  });
});

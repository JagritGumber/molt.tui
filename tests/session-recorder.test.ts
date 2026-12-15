import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import {
  SessionRecorder,
  canonicalJsonStringify,
  exportSessionToJsonl,
  exportSessionToMarkdown,
  isValidSessionId,
  listSessions,
  loadSessionTranscript,
  parseSessionJsonl,
} from "../src/agents/session-recorder.ts";

let tempHome: string;
let prevHome: string | undefined;

beforeEach(() => {
  prevHome = process.env.MOLTUI_HOME;
  tempHome = mkdtempSync(join(tmpdir(), "moltui-session-test-"));
  process.env.MOLTUI_HOME = tempHome;
});

afterEach(() => {
  if (prevHome === undefined) {
    delete process.env.MOLTUI_HOME;
  } else {
    process.env.MOLTUI_HOME = prevHome;
  }
  rmSync(tempHome, { recursive: true, force: true });
});

function makeStepClock(startMs = 1_735_689_600_000, stepMs = 1_000): () => number {
  let current = startMs;
  return () => {
    const val = current;
    current += stepMs;
    return val;
  };
}

describe("SessionRecorder deterministic recording and export", () => {
  test("produces byte-for-byte identical JSONL and Markdown for identical runs", () => {
    const run = () => {
      const rec = new SessionRecorder({
        sessionId: "rl-debug-01",
        clock: makeStepClock(),
        metadata: { mode: "offline", version: 1 },
      });
      rec.record("rl_track", "rl-loop", "Tracked tweet t1", {
        pattern: "bold-claim",
        tweetId: "t1",
        meta: { b: 2, a: 1 },
      });
      rec.record("rl_measure", "rl-loop", "Measured engagement", {
        likes: 42,
        replies: 5,
        ratio: Number.POSITIVE_INFINITY,
      });
      rec.record("rl_weight_update", "rl-loop", "Updated bold-claim weight", {
        after: 9.4,
        before: 9.0,
      });
      return rec;
    };

    const r1 = run();
    const r2 = run();

    expect(r1.count()).toBe(4);
    expect(r1.toJsonl()).toBe(r2.toJsonl());
    expect(r1.toMarkdown()).toBe(r2.toMarkdown());

    // Canonical key ordering guarantees nested object keys are sorted.
    const lines = r1.toJsonl().trim().split("\n");
    expect(lines).toHaveLength(4);
    expect(lines[1]).toContain('"meta":{"a":1,"b":2}');
    // Non-finite numbers are sanitized to null.
    expect(lines[2]).toContain('"ratio":null');
  });

  test("saves and loads JSONL transcripts atomically under MOLTUI_HOME/sessions", () => {
    const rec = new SessionRecorder({
      sessionId: "agent-run-42",
      clock: makeStepClock(),
    });
    rec.record("agent_action", "roboki", "Generated draft | preview\nsecond line", {
      chars: 94,
    });
    rec.record("error", "zai", "Upstream 503", { status: 503 });

    const savedPath = rec.saveJsonl();
    expect(savedPath).toBe(join(tempHome, "sessions", "agent-run-42.jsonl"));
    expect(listSessions()).toEqual(["agent-run-42"]);

    const loaded = loadSessionTranscript(savedPath);
    expect(loaded.skippedLines).toBe(0);
    expect(loaded.events).toHaveLength(2);
    expect(loaded.events[0]?.summary).toBe("Generated draft | preview\nsecond line");
    expect(loaded.events[1]?.payload).toEqual({ status: 503 });

    const mdPath = join(tempHome, "exports", "agent-run-42.md");
    rec.exportMarkdown(mdPath, { title: "Offline Debug Report" });
    const md = readFileSync(mdPath, "utf-8");
    expect(md).toContain("# Offline Debug Report");
    expect(md).toContain("- Session ID: `agent-run-42`");
    expect(md).toContain("- Kinds: agent_action: 1, error: 1");
    expect(md).toContain("Generated draft \\| preview second line");
    expect(md).toContain("## Event Payloads");
    expect(md).not.toContain("\u2014");
  });

  test("filters events by kind, actor, and sinceSeq and enforces bounded maxEvents", () => {
    const rec = new SessionRecorder({
      sessionId: "bounded-run",
      clock: makeStepClock(),
      maxEvents: 3,
    });
    rec.record("note", "sys", "e1");
    rec.record("agent_action", "bot-a", "e2");
    rec.record("llm_call", "bot-b", "e3");
    rec.record("agent_action", "bot-a", "e4");

    expect(rec.count()).toBe(3);
    expect(rec.getEvents().map((e) => e.seq)).toEqual([2, 3, 4]);
    expect(rec.getEvents({ kind: "agent_action" }).map((e) => e.seq)).toEqual([2, 4]);
    expect(rec.getEvents({ actor: "bot-b" }).map((e) => e.seq)).toEqual([3]);
    expect(rec.getEvents({ sinceSeq: 2 }).map((e) => e.seq)).toEqual([3, 4]);
  });

  test("tolerates blank and corrupt JSONL lines while rejecting unsafe session IDs", () => {
    expect(isValidSessionId("valid_session-1.0")).toBe(true);
    expect(isValidSessionId("../escape")).toBe(false);
    expect(isValidSessionId("bad/slash")).toBe(false);
    expect(() => new SessionRecorder({ sessionId: "../evil" })).toThrow("Invalid session ID");

    const validLine = canonicalJsonStringify({
      seq: 1,
      ts: "2025-01-01T00:00:00.000Z",
      sessionId: "s1",
      kind: "note",
      actor: "tester",
      summary: "ok",
      payload: {},
    });
    const parsed = parseSessionJsonl(
      [
        "",
        validLine,
        "{not json",
        '{"seq":0,"ts":"2025-01-01T00:00:00.000Z","sessionId":"s1","kind":"note","actor":"a","summary":"bad seq"}',
        '{"seq":2,"ts":"2025-01-01T00:00:00.000Z","sessionId":"s1","kind":"unknown_kind","actor":"a","summary":"bad kind"}',
      ].join("\n"),
    );

    expect(parsed.events).toHaveLength(1);
    expect(parsed.skippedLines).toBe(3);
    expect(exportSessionToJsonl([])).toBe("");
    expect(exportSessionToMarkdown([], { includePayload: false })).toContain("No events recorded.");
  });
});

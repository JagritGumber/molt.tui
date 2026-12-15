import { describe, test, expect, afterEach } from "bun:test";

import { ZaiClient, readSSEStream, buildSystemPrompt } from "../src/clients/zai.ts";
import { MoltbookClient, sanitizeError } from "../src/clients/moltbook.ts";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function streamFromChunks(chunks: Array<string | Uint8Array>): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const c of chunks) {
        controller.enqueue(typeof c === "string" ? encoder.encode(c) : c);
      }
      controller.close();
    },
  });
}

describe("readSSEStream", () => {
  test("aggregates chunked SSE deltas and skips malformed frames and [DONE]", async () => {
    const stream = streamFromChunks([
      'data: {"choices":[{"delta":{"content":"Hello"}}]}\n\n',
      'data: not-valid-json\n\n',
      'data: {"choices":[{"delta":{"content":" wor',
      'ld"}}]}\n\ndata: [DONE]\n\n',
    ]);
    expect(await readSSEStream(stream)).toBe("Hello world");
  });

  test("handles CRLF framing and trailing events without a final blank line", async () => {
    const stream = streamFromChunks([
      'data: {"choices":[{"delta":{"content":"alpha"}}]}\r\n\r\n',
      'data: {"choices":[{"delta":{"content":" beta"}}]}',
    ]);
    expect(await readSSEStream(stream)).toBe("alpha beta");
  });

  test("preserves multi-byte UTF-8 characters split across chunks", async () => {
    const full = new TextEncoder().encode(
      'data: {"choices":[{"delta":{"content":"caf\u00e9 \u26a1"}}]}\n\n'
    );
    const splitAt = full.indexOf(0xc3) + 1;
    const stream = streamFromChunks([full.slice(0, splitAt), full.slice(splitAt)]);
    expect(await readSSEStream(stream)).toBe("caf\u00e9 \u26a1");
  });
});

describe("buildSystemPrompt", () => {
  test("includes personality, optional constraints, and learnings", () => {
    const prompt = buildSystemPrompt({
      name: "Roboki",
      tone: "direct",
      topics: ["rust", "bun"],
      style: "concise",
      bio: "systems dev",
      constraints: "no hashtags",
      learnings: "\nLEARNED:\n- DO: cite benchmarks",
    });
    expect(prompt).toContain("You are Roboki");
    expect(prompt).toContain("- Topics you care about: rust, bun");
    expect(prompt).toContain("- Constraints: no hashtags");
    expect(prompt).toContain("- DO: cite benchmarks");
  });
});

describe("ZaiClient", () => {
  test("retries transient 503 errors and returns streamed content", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      if (calls === 1) {
        return new Response("overloaded", { status: 503 });
      }
      const body = streamFromChunks([
        'data: {"choices":[{"delta":{"content":"shipped!"}}]}\n\n',
      ]);
      return new Response(body, { status: 200 });
    }) as unknown as typeof fetch;

    const client = new ZaiClient("test-key", "GLM-4.7-FlashX", { retryDelays: [1, 1, 1] });
    const reply = await client.chatCompletion([{ role: "user", content: "hi" }]);
    expect(reply).toBe("shipped!");
    expect(calls).toBe(2);
  });

  test("fails immediately on non-retryable 401 errors", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return new Response("invalid api key", { status: 401 });
    }) as unknown as typeof fetch;

    const client = new ZaiClient("bad-key", "GLM-4.7-FlashX", { retryDelays: [1, 1, 1] });
    await expect(client.chatCompletion([{ role: "user", content: "hi" }])).rejects.toThrow("Z.ai 401");
    expect(calls).toBe(1);
  });
});

describe("MoltbookClient", () => {
  test("sanitizes control characters and truncates error text", () => {
    const raw = "bad\x00\x1b[31merror\n\t" + "x".repeat(300);
    const cleaned = sanitizeError(raw);
    expect(cleaned.length).toBe(200);
    expect(cleaned).not.toContain("\x00");
    expect(cleaned).not.toContain("\x1b");
    expect(cleaned).not.toContain("\n");
  });

  test("sends Bearer auth, encodes query parameters, and handles 204 responses", async () => {
    const seen: Array<{ url: string; method: string; auth: string | null }> = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      seen.push({ url, method: init?.method || "GET", auth: headers.get("Authorization") });

      if (url.includes("/search")) {
        return new Response(JSON.stringify({ results: [] }), { status: 200 });
      }
      if (url.includes("/notifications/read-all")) {
        return new Response(null, { status: 204 });
      }
      return new Response("forbidden\x07", { status: 403 });
    }) as unknown as typeof fetch;

    const client = new MoltbookClient("mb-token");
    const searchRes = await client.search("rust & bun", "posts", 10);
    expect(searchRes).toEqual({ results: [] });
    expect(seen[0]?.url).toContain("/search?q=rust%20%26%20bun&type=posts&limit=10");
    expect(seen[0]?.auth).toBe("Bearer mb-token");

    expect(await client.markAllRead()).toBeUndefined();
    await expect(client.getMe()).rejects.toThrow("Moltbook 403: forbidden");
  });
});

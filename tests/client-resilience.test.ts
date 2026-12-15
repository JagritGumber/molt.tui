import { afterEach, describe, expect, test } from "bun:test";

import { MoltbookClient } from "../src/clients/moltbook.ts";
import {
  CircuitOpenError,
  RetryBudgetExceededError,
  computeBackoffDelay,
  parseRetryAfterMs,
} from "../src/clients/resilience.ts";
import { ZaiClient } from "../src/clients/zai.ts";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function createVirtualHarness(startMs = 1_735_689_600_000) {
  let now = startMs;
  const sleeps: number[] = [];
  return {
    clock: () => now,
    advance: (ms: number) => {
      now += ms;
    },
    sleep: async (ms: number) => {
      sleeps.push(ms);
      now += ms;
    },
    sleeps,
  };
}

function sseResponse(text: string): Response {
  const encoder = new TextEncoder();
  const payload = `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\ndata: [DONE]\n\n`;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(payload));
      controller.close();
    },
  });
  return new Response(stream, { status: 200 });
}

describe("Resilience backoff and Retry-After helpers", () => {
  test("computes deterministic exponential backoff with optional jitter and clamping", () => {
    const base = {
      baseDelayMs: 100,
      maxDelayMs: 500,
      backoffMultiplier: 2,
      jitterRatio: 0,
      rng: () => 0.5,
    };
    expect(computeBackoffDelay(0, base)).toBe(100);
    expect(computeBackoffDelay(1, base)).toBe(200);
    expect(computeBackoffDelay(2, base)).toBe(400);
    expect(computeBackoffDelay(3, base)).toBe(500);

    // Deterministic jitter bounds (+/-20% around 200 -> [160, 240])
    expect(computeBackoffDelay(1, { ...base, jitterRatio: 0.2, rng: () => 0 })).toBe(160);
    expect(computeBackoffDelay(1, { ...base, jitterRatio: 0.2, rng: () => 1 })).toBe(240);

    // Retry-After overrides exponential delay but remains clamped to maxDelayMs
    expect(computeBackoffDelay(0, { ...base, retryAfterMs: 350 })).toBe(350);
    expect(computeBackoffDelay(0, { ...base, retryAfterMs: 5000 })).toBe(500);
  });

  test("parses numeric and HTTP-date Retry-After headers", () => {
    expect(parseRetryAfterMs("3")).toBe(3000);
    expect(parseRetryAfterMs("0.5")).toBe(500);
    expect(parseRetryAfterMs("invalid")).toBeUndefined();
    expect(parseRetryAfterMs(null)).toBeUndefined();

    const now = Date.parse("2026-06-01T12:00:00.000Z");
    expect(parseRetryAfterMs("Mon, 01 Jun 2026 12:00:05 GMT", now)).toBe(5000);
    expect(parseRetryAfterMs("Mon, 01 Jun 2026 11:59:50 GMT", now)).toBe(0);
  });
});

describe("MoltbookClient resilience guards", () => {
  test("applies exponential backoff and honors Retry-After on transient errors", async () => {
    const harness = createVirtualHarness();
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      if (calls === 1) {
        return new Response("rate limited", { status: 429, headers: { "Retry-After": "1" } });
      }
      if (calls === 2) {
        return new Response("bad gateway", { status: 502 });
      }
      return new Response(JSON.stringify({ status: "claimed" }), { status: 200 });
    }) as unknown as typeof fetch;

    const client = new MoltbookClient("mb-token", {
      resilience: {
        maxRetries: 3,
        baseDelayMs: 200,
        maxDelayMs: 2000,
        backoffMultiplier: 2,
        clock: harness.clock,
        sleep: harness.sleep,
      },
    });

    const result = await client.getStatus();
    expect(result).toEqual({ status: "claimed" });
    expect(calls).toBe(3);
    // Retry 0 used Retry-After=1000ms; Retry 1 used 200 * 2^1 = 400ms
    expect(harness.sleeps).toEqual([1000, 400]);

    const metrics = client.getResilienceMetrics();
    expect(metrics.totalAttempts).toBe(3);
    expect(metrics.totalRetries).toBe(2);
    expect(metrics.circuitState).toBe("closed");
    expect(metrics.consecutiveFailures).toBe(0);
  });

  test("enforces sliding-window retry budget and recovers once window expires", async () => {
    const harness = createVirtualHarness();
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return new Response("unavailable", { status: 503 });
    }) as unknown as typeof fetch;

    const client = new MoltbookClient("mb-token", {
      resilience: {
        maxRetries: 4,
        baseDelayMs: 100,
        maxDelayMs: 1000,
        retryBudget: { maxRetriesInWindow: 2, windowMs: 5000 },
        circuitBreaker: { failureThreshold: 10, cooldownMs: 10_000 },
        clock: harness.clock,
        sleep: harness.sleep,
      },
    });

    await expect(client.getStatus()).rejects.toBeInstanceOf(RetryBudgetExceededError);
    expect(calls).toBe(3); // initial + 2 budgeted retries, 3rd retry blocked
    expect(client.getResilienceMetrics().rejectedByBudget).toBe(1);
    expect(client.getResilienceMetrics().retryBudgetRemaining).toBe(0);

    // Advance past the 5000ms window and verify budget replenishes
    harness.advance(6000);
    expect(client.getResilienceMetrics().retryBudgetRemaining).toBe(2);
  });

  test("opens circuit after threshold, fast-fails during cooldown, and recovers via half-open probe", async () => {
    const harness = createVirtualHarness();
    let calls = 0;
    let shouldSucceed = false;

    globalThis.fetch = (async () => {
      calls++;
      if (!shouldSucceed) {
        return new Response("server down", { status: 503 });
      }
      return new Response(JSON.stringify({ status: "ok" }), { status: 200 });
    }) as unknown as typeof fetch;

    const client = new MoltbookClient("mb-token", {
      resilience: {
        maxRetries: 0,
        circuitBreaker: { failureThreshold: 2, cooldownMs: 5000, halfOpenMaxProbes: 1 },
        clock: harness.clock,
        sleep: harness.sleep,
      },
    });

    await expect(client.getStatus()).rejects.toThrow("Moltbook 503");
    await expect(client.getStatus()).rejects.toThrow("Moltbook 503");
    expect(client.getResilienceMetrics().circuitState).toBe("open");
    expect(calls).toBe(2);

    // Fast-fail while circuit is open: zero additional fetch calls
    await expect(client.getStatus()).rejects.toBeInstanceOf(CircuitOpenError);
    expect(calls).toBe(2);
    expect(client.getResilienceMetrics().rejectedByCircuit).toBe(1);

    // Advance past cooldown -> half-open probe fails -> re-opens circuit
    harness.advance(5000);
    await expect(client.getStatus()).rejects.toThrow("Moltbook 503");
    expect(calls).toBe(3);
    expect(client.getResilienceMetrics().circuitState).toBe("open");

    // Advance past cooldown again -> half-open probe succeeds -> circuit closes
    harness.advance(5000);
    shouldSucceed = true;
    const ok = await client.getStatus();
    expect(ok).toEqual({ status: "ok" });
    expect(calls).toBe(4);
    expect(client.getResilienceMetrics().circuitState).toBe("closed");
    expect(client.getResilienceMetrics().consecutiveFailures).toBe(0);
  });

  test("does not retry or trip circuit breaker on non-retryable 4xx client errors", async () => {
    const harness = createVirtualHarness();
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return new Response("unauthorized", { status: 401 });
    }) as unknown as typeof fetch;

    const client = new MoltbookClient("bad-token", {
      resilience: {
        maxRetries: 3,
        circuitBreaker: { failureThreshold: 2, cooldownMs: 5000 },
        clock: harness.clock,
        sleep: harness.sleep,
      },
    });

    await expect(client.getMe()).rejects.toThrow("Moltbook 401");
    await expect(client.getMe()).rejects.toThrow("Moltbook 401");
    await expect(client.getMe()).rejects.toThrow("Moltbook 401");
    expect(calls).toBe(3);
    expect(harness.sleeps).toEqual([]);
    expect(client.getResilienceMetrics().circuitState).toBe("closed");
    expect(client.getResilienceMetrics().totalRetries).toBe(0);
  });
});

describe("ZaiClient resilience guards", () => {
  test("retries transient HTTP, network, and empty SSE failures with exponential backoff", async () => {
    const harness = createVirtualHarness();
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      if (calls === 1) {
        throw new TypeError("fetch failed: socket reset");
      }
      if (calls === 2) {
        return new Response("rate limited", { status: 429, headers: { "Retry-After": "0.5" } });
      }
      if (calls === 3) {
        return sseResponse("   ");
      }
      return sseResponse("deterministic reply");
    }) as unknown as typeof fetch;

    const client = new ZaiClient("zai-key", "GLM-4.7-FlashX", {
      resilience: {
        maxRetries: 4,
        baseDelayMs: 100,
        maxDelayMs: 2000,
        backoffMultiplier: 2,
        clock: harness.clock,
        sleep: harness.sleep,
      },
    });

    const out = await client.chatCompletion([{ role: "user", content: "ping" }]);
    expect(out).toBe("deterministic reply");
    expect(calls).toBe(4);
    // Retry 0: 100ms, Retry 1: Retry-After 500ms, Retry 2: 100 * 2^2 = 400ms
    expect(harness.sleeps).toEqual([100, 500, 400]);
  });

  test("trips circuit breaker on sustained upstream outages and blocks calls until cooldown", async () => {
    const harness = createVirtualHarness();
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return new Response("upstream down", { status: 503 });
    }) as unknown as typeof fetch;

    const client = new ZaiClient("zai-key", "GLM-4.7-FlashX", {
      resilience: {
        maxRetries: 2,
        baseDelayMs: 50,
        circuitBreaker: { failureThreshold: 2, cooldownMs: 10_000 },
        clock: harness.clock,
        sleep: harness.sleep,
      },
    });

    // Attempt 1 fails (count=1), retries once, Attempt 2 fails (count=2 -> trips open immediately)
    await expect(client.chatCompletion([{ role: "user", content: "hi" }])).rejects.toThrow("Z.ai 503");
    expect(calls).toBe(2);
    expect(client.getResilienceMetrics().circuitState).toBe("open");

    // Next call fast-fails without touching fetch
    await expect(client.chatCompletion([{ role: "user", content: "hi" }])).rejects.toBeInstanceOf(
      CircuitOpenError,
    );
    expect(calls).toBe(2);
    expect(client.getResilienceMetrics().rejectedByCircuit).toBe(1);

    client.resetResilience();
    expect(client.getResilienceMetrics().circuitState).toBe("closed");
  });

  test("throws RetryBudgetExceededError when Z.ai retry budget is exhausted", async () => {
    const harness = createVirtualHarness();
    globalThis.fetch = (async () => new Response("overloaded", { status: 503 })) as unknown as typeof fetch;

    const client = new ZaiClient("zai-key", "GLM-4.7-FlashX", {
      resilience: {
        maxRetries: 3,
        baseDelayMs: 50,
        retryBudget: { maxRetriesInWindow: 1, windowMs: 10_000 },
        circuitBreaker: { failureThreshold: 10, cooldownMs: 30_000 },
        clock: harness.clock,
        sleep: harness.sleep,
      },
    });

    await expect(client.chatCompletion([{ role: "user", content: "hi" }])).rejects.toBeInstanceOf(
      RetryBudgetExceededError,
    );
    expect(client.getResilienceMetrics().rejectedByBudget).toBe(1);
  });
});

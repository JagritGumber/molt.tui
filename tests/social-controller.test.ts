import { describe, expect, test } from "bun:test";
import {
  computeBackoffDelayMs,
  HeartbeatController,
  PeriodicPollController,
  type LoopState,
  type TimerHandle,
  type TimerScheduler,
} from "../src/screens/social-heartbeat.ts";
import {
  defaultIsRetryableVerifyError,
  parseVerificationNumber,
  runVerificationFlow,
  type VerificationState,
} from "../src/screens/social-verification.ts";

class FakeScheduler implements TimerScheduler {
  private nextId = 1;
  private tasks = new Map<number, { fn: () => void; ms: number }>();
  public scheduledDelays: number[] = [];
  public clearedIds: number[] = [];

  setTimeout = (fn: () => void, ms: number): TimerHandle => {
    const id = this.nextId++;
    this.tasks.set(id, { fn, ms });
    this.scheduledDelays.push(ms);
    return id;
  };

  clearTimeout = (handle: TimerHandle): void => {
    const id = handle as number;
    if (this.tasks.delete(id)) {
      this.clearedIds.push(id);
    }
  };

  pendingCount(): number {
    return this.tasks.size;
  }

  fireNext(): number | null {
    const first = this.tasks.entries().next();
    if (first.done) return null;
    const [id, entry] = first.value;
    this.tasks.delete(id);
    entry.fn();
    return entry.ms;
  }
}

describe("computeBackoffDelayMs", () => {
  test("returns base delay when error count is zero and grows exponentially up to max", () => {
    expect(computeBackoffDelayMs(0, 1000, 10_000)).toBe(1000);
    expect(computeBackoffDelayMs(1, 1000, 10_000)).toBe(2000);
    expect(computeBackoffDelayMs(2, 1000, 10_000)).toBe(4000);
    expect(computeBackoffDelayMs(3, 1000, 10_000)).toBe(8000);
    expect(computeBackoffDelayMs(4, 1000, 10_000)).toBe(10_000);
    expect(computeBackoffDelayMs(9999, 1000, 10_000)).toBe(10_000);
  });
});

describe("HeartbeatController", () => {
  test("dispatches cadence phases in deterministic tick order", async () => {
    const scheduler = new FakeScheduler();
    const calls: string[] = [];
    let now = 10_000;

    const controller = new HeartbeatController(
      {
        baseIntervalMs: 1000,
        maxBackoffMs: 8000,
        engageEvery: 2,
        postEvery: 4,
        learnEvery: 3,
      },
      {
        checkHome: async () => {
          calls.push("home");
        },
        autoEngage: async () => {
          calls.push("engage");
        },
        autoPost: async () => {
          calls.push("post");
        },
        loadFeed: async () => {
          calls.push("feed");
        },
        autoLearn: async () => {
          calls.push("learn");
        },
      },
      { scheduler, now: () => (now += 100) },
    );

    controller.start();
    expect(controller.getStatus().state).toBe("running");
    expect(scheduler.scheduledDelays).toEqual([1000]);

    await controller.runTickNow();
    expect(calls).toEqual(["home"]);

    calls.length = 0;
    await controller.runTickNow();
    expect(calls).toEqual(["home", "engage"]);

    calls.length = 0;
    await controller.runTickNow();
    expect(calls).toEqual(["home", "learn"]);

    calls.length = 0;
    await controller.runTickNow();
    expect(calls).toEqual(["home", "engage", "post", "feed"]);

    controller.stop();
    expect(controller.getStatus().state).toBe("stopped");
    expect(scheduler.pendingCount()).toBe(0);
  });

  test("applies exponential backoff on consecutive failures and recovers cleanly", async () => {
    const scheduler = new FakeScheduler();
    const states: LoopState[] = [];
    const errorPhases: string[] = [];
    let shouldFail = true;

    const controller = new HeartbeatController(
      {
        baseIntervalMs: 1000,
        maxBackoffMs: 4000,
        engageEvery: 10,
        postEvery: 10,
        learnEvery: 10,
      },
      {
        checkHome: async () => {
          if (shouldFail) throw new Error("503 upstream timeout");
        },
        onError: (phase) => errorPhases.push(phase),
        onStateChange: (status) => states.push(status.state),
      },
      { scheduler },
    );

    controller.start();

    const s1 = await controller.runTickNow();
    expect(s1.state).toBe("backing_off");
    expect(s1.consecutiveErrors).toBe(1);
    expect(s1.nextDelayMs).toBe(2000);
    expect(s1.lastError).toContain("503 upstream timeout");
    expect(s1.lastErrorPhase).toBe("checkHome");

    const s2 = await controller.runTickNow();
    expect(s2.consecutiveErrors).toBe(2);
    expect(s2.nextDelayMs).toBe(4000);

    const s3 = await controller.runTickNow();
    expect(s3.consecutiveErrors).toBe(3);
    expect(s3.nextDelayMs).toBe(4000); // capped at maxBackoffMs

    shouldFail = false;
    const s4 = await controller.runTickNow();
    expect(s4.state).toBe("running");
    expect(s4.consecutiveErrors).toBe(0);
    expect(s4.nextDelayMs).toBe(1000);
    expect(s4.lastError).toBeNull();
    expect(errorPhases).toEqual(["checkHome", "checkHome", "checkHome"]);
    expect(states).toEqual(["running", "backing_off", "running"]);
    expect(scheduler.scheduledDelays).toEqual([1000, 2000, 4000, 4000, 1000]);

    controller.stop();
  });

  test("cancels remaining phases mid-tick on stop and prevents overlapping ticks", async () => {
    const scheduler = new FakeScheduler();
    const phases: string[] = [];
    let releaseHome!: () => void;

    const controller = new HeartbeatController(
      {
        baseIntervalMs: 500,
        engageEvery: 1,
        postEvery: 1,
        learnEvery: 1,
      },
      {
        checkHome: async (signal) => {
          phases.push("home:start");
          await new Promise<void>((resolve) => {
            releaseHome = resolve;
          });
          if (signal.aborted) {
            phases.push("home:aborted");
          }
        },
        autoEngage: async () => {
          phases.push("engage");
        },
        autoPost: async () => {
          phases.push("post");
        },
      },
      { scheduler },
    );

    controller.start();
    const firstTick = controller.runTickNow();
    expect(controller.getStatus().inFlight).toBe(true);

    // Concurrent tick call must be ignored while a tick is already in flight.
    await controller.runTickNow();
    expect(controller.getStatus().tick).toBe(1);

    // Stop mid-tick: signal aborts and pending timer is cleared.
    controller.stop();
    expect(controller.getStatus().state).toBe("stopped");
    expect(scheduler.pendingCount()).toBe(0);

    releaseHome();
    await firstTick;

    expect(phases).toEqual(["home:start", "home:aborted"]);
    expect(scheduler.pendingCount()).toBe(0);

    // Restarting resets tick count cleanly.
    controller.start();
    expect(controller.getStatus().state).toBe("running");
    expect(controller.getStatus().tick).toBe(0);
    controller.stop();
  });
});

describe("PeriodicPollController", () => {
  test("honors initialDelayMs, backs off on error, recovers, and cancels cleanly", async () => {
    const scheduler = new FakeScheduler();
    const states: LoopState[] = [];
    let fail = true;

    const poller = new PeriodicPollController(
      { initialDelayMs: 200, intervalMs: 1000, maxBackoffMs: 3000 },
      async () => {
        if (fail) throw new Error("network down");
      },
      { scheduler, onStateChange: (s) => states.push(s.state) },
    );

    poller.start();
    expect(scheduler.scheduledDelays).toEqual([200]);

    const r1 = await poller.runOnceNow();
    expect(r1.state).toBe("backing_off");
    expect(r1.nextDelayMs).toBe(2000);

    const r2 = await poller.runOnceNow();
    expect(r2.nextDelayMs).toBe(3000);

    fail = false;
    const r3 = await poller.runOnceNow();
    expect(r3.state).toBe("running");
    expect(r3.consecutiveErrors).toBe(0);
    expect(r3.nextDelayMs).toBe(1000);

    poller.stop();
    expect(poller.getStatus().state).toBe("stopped");
    expect(scheduler.pendingCount()).toBe(0);
    expect(states).toEqual(["running", "backing_off", "running", "stopped"]);
  });
});

describe("runVerificationFlow", () => {
  test("parses numeric LLM outputs safely and classifies retryable errors", () => {
    expect(parseVerificationNumber("  42.50 \n")).toBe(42.5);
    expect(parseVerificationNumber("answer: -12.3")).toBe(-12.3);
    expect(parseVerificationNumber("not a number")).toBeNull();
    expect(defaultIsRetryableVerifyError(new Error("HTTP 503 Service Unavailable"))).toBe(true);
    expect(defaultIsRetryableVerifyError(new Error("HTTP 422 invalid answer"))).toBe(false);
  });

  test("solves challenge locally and verifies without invoking LLM", async () => {
    const states: VerificationState[] = [];
    const verified: Array<[string, string]> = [];
    let llmCalls = 0;

    const res = await runVerificationFlow(
      {
        challenge_text: "tWeNtY ThReE aCcElErAtEs bY sEvEn",
        verification_code: "vc-1",
      },
      {
        verify: async (code, answer) => {
          verified.push([code, answer]);
        },
        solveWithLlm: async () => {
          llmCalls += 1;
          return "99.00";
        },
        onStateChange: (s) => states.push(s),
      },
    );

    expect(res).toEqual({
      ok: true,
      state: "verified",
      method: "parser",
      answer: "30.00",
      attempts: 1,
    });
    expect(verified).toEqual([["vc-1", "30.00"]]);
    expect(llmCalls).toBe(0);
    expect(states).toEqual(["solving_local", "submitting", "verified"]);
  });

  test("rejects empty or oversized challenges cleanly", async () => {
    const emptyRes = await runVerificationFlow(
      { challenge_text: "", verification_code: "vc-empty" },
      { verify: async () => {} },
    );
    expect(emptyRes.ok).toBe(false);
    expect(emptyRes.reason).toBe("invalid_challenge");

    const hugeRes = await runVerificationFlow(
      { challenge_text: "x".repeat(2001), verification_code: "vc-big" },
      { verify: async () => {} },
    );
    expect(hugeRes.ok).toBe(false);
    expect(hugeRes.reason).toBe("invalid_challenge");
  });

  test("falls back to LLM when local parser misses and handles missing or bad LLM responses", async () => {
    const noLlm = await runVerificationFlow(
      { challenge_text: "unparseable riddle", verification_code: "vc-2" },
      { verify: async () => {} },
    );
    expect(noLlm.ok).toBe(false);
    expect(noLlm.reason).toBe("no_llm");

    const badLlm = await runVerificationFlow(
      { challenge_text: "unparseable riddle", verification_code: "vc-3" },
      {
        verify: async () => {},
        solveWithLlm: async () => "cannot determine",
      },
    );
    expect(badLlm.ok).toBe(false);
    expect(badLlm.reason).toBe("llm_non_numeric");

    const states: VerificationState[] = [];
    const okLlm = await runVerificationFlow(
      { challenge_text: "unparseable riddle", verification_code: "vc-4" },
      {
        verify: async () => {},
        solveWithLlm: async () => " 64 ",
        onStateChange: (s) => states.push(s),
      },
    );
    expect(okLlm).toEqual({
      ok: true,
      state: "verified",
      method: "llm",
      answer: "64.00",
      attempts: 1,
    });
    expect(states).toEqual(["solving_local", "solving_llm", "submitting", "verified"]);
  });

  test("retries transient verify errors with backoff and stops immediately on non-retryable errors", async () => {
    const sleeps: number[] = [];
    const states: VerificationState[] = [];
    let attempt = 0;

    const recovered = await runVerificationFlow(
      { challenge_text: "ten doubles", verification_code: "vc-retry" },
      {
        verify: async () => {
          attempt += 1;
          if (attempt < 3) throw new Error("503 temporary overload");
        },
        maxVerifyAttempts: 3,
        retryBaseDelayMs: 100,
        maxRetryDelayMs: 500,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        onStateChange: (s) => states.push(s),
      },
    );

    expect(recovered.ok).toBe(true);
    expect(recovered.attempts).toBe(3);
    expect(sleeps).toEqual([100, 200]);
    expect(states).toEqual([
      "solving_local",
      "submitting",
      "retrying",
      "submitting",
      "retrying",
      "submitting",
      "verified",
    ]);

    const nonRetrySleeps: number[] = [];
    const rejected = await runVerificationFlow(
      { challenge_text: "ten doubles", verification_code: "vc-400" },
      {
        verify: async () => {
          throw new Error("HTTP 400 invalid verification code");
        },
        maxVerifyAttempts: 3,
        sleep: async (ms) => {
          nonRetrySleeps.push(ms);
        },
      },
    );
    expect(rejected.ok).toBe(false);
    expect(rejected.attempts).toBe(1);
    expect(rejected.reason).toBe("verify_error");
    expect(nonRetrySleeps).toEqual([]);
  });

  test("cancels cleanly before start and during retry backoff", async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    const res1 = await runVerificationFlow(
      { challenge_text: "ten doubles", verification_code: "vc-cancel-1" },
      { verify: async () => {}, signal: preAborted.signal },
    );
    expect(res1.ok).toBe(false);
    expect(res1.state).toBe("cancelled");
    expect(res1.reason).toBe("cancelled");

    const midAbort = new AbortController();
    let verifyCalls = 0;
    const res2 = await runVerificationFlow(
      { challenge_text: "ten doubles", verification_code: "vc-cancel-2" },
      {
        verify: async () => {
          verifyCalls += 1;
          throw new Error("503 timeout");
        },
        signal: midAbort.signal,
        maxVerifyAttempts: 3,
        sleep: async () => {
          midAbort.abort();
        },
      },
    );
    expect(verifyCalls).toBe(1);
    expect(res2.ok).toBe(false);
    expect(res2.state).toBe("cancelled");
    expect(res2.reason).toBe("cancelled");
  });
});

import { describe, expect, test } from "bun:test";
import {
  ActionPolicyGuard,
  computeTextSimilarity,
  evaluateActionPolicy,
  evaluateQuietHoursRule,
  normalizeContentForDedup,
} from "../src/agents/action-policy.ts";

describe("agent action-policy guardrails (TS)", () => {
  test("enforces per-action and global rolling window rate caps with exact retryAfterMs", () => {
    let now = Date.UTC(2026, 5, 15, 14, 0, 0); // 14:00 UTC
    const guard = new ActionPolicyGuard(
      {
        windowCaps: [
          { action: "post", maxCount: 2, windowMs: 60 * 60 * 1000 }, // 2 posts / hour
          { action: "*", maxCount: 3, windowMs: 60 * 60 * 1000 }, // 3 total actions / hour
        ],
      },
      { clock: () => now },
    );

    const d1 = guard.checkAndRecord({ action: "post", content: "First post about Bun performance." });
    expect(d1.allowed).toBe(true);
    expect(d1.windowUsage).toHaveLength(2);

    now += 10 * 60 * 1000; // +10m
    const d2 = guard.checkAndRecord({ action: "post", content: "Second post about SQLite indexing." });
    expect(d2.allowed).toBe(true);

    now += 5 * 60 * 1000; // +15m total
    const d3 = guard.checkAndRecord({ action: "post", content: "Third distinct post about Rust CLI tools." });
    expect(d3.allowed).toBe(false);
    expect(d3.blockedBy).toEqual(["rate_cap"]);
    // First post was at t0; window is 60m, now is t0+15m -> 45m left
    expect(d3.retryAfterMs).toBe(45 * 60 * 1000);
    // Still allowed to run a different action since global cap is 3 and used is 2
    const dReply = guard.checkAndRecord({ action: "reply", content: "Nice benchmark breakdown!" });
    expect(dReply.allowed).toBe(true);

    // Now global cap (3/hr) is saturated too
    const dEngage = guard.checkAndRecord({ action: "engage" });
    expect(dEngage.allowed).toBe(false);
    expect(dEngage.blockedBy).toEqual(["rate_cap"]);
    expect(dEngage.retryAfterMs).toBe(45 * 60 * 1000);

    // Advance past 60m from t0 -> t0 expires, post and global caps free 1 slot
    now += 45 * 60 * 1000;
    const d4 = guard.checkAndRecord({ action: "post", content: "Fresh post after window rollover." });
    expect(d4.allowed).toBe(true);
  });

  test("suppresses exact and near-duplicate posts while allowing distinct posts and expiry", () => {
    let now = Date.UTC(2026, 5, 15, 15, 0, 0);
    const guard = new ActionPolicyGuard(
      {
        duplicateWindowMs: 24 * 60 * 60 * 1000,
        duplicateSimilarityThreshold: 0.75,
      },
      { clock: () => now },
    );

    expect(normalizeContentForDedup("Check THIS out!! https://example.com/a?x=1  ")).toBe(
      "check this out",
    );

    const original = "Just shipped our deterministic agent scheduler with cycle checks and priority tiers.";
    expect(guard.checkAndRecord({ action: "post", content: original }).allowed).toBe(true);

    // Case/punctuation/URL variation -> similarity 1.0
    now += 60_000;
    const exactVariant = guard.evaluate({
      action: "post",
      content: "  JUST SHIPPED our deterministic agent scheduler with cycle checks and priority tiers!! https://molt.tui ",
    });
    expect(exactVariant.allowed).toBe(false);
    expect(exactVariant.blockedBy).toEqual(["near_duplicate"]);
    expect(exactVariant.duplicateMatch?.similarity).toBe(1);

    // Near-duplicate paraphrase (one extra adjective)
    const nearDupText = "Just shipped our new deterministic agent scheduler with cycle checks and priority tiers.";
    expect(computeTextSimilarity(original, nearDupText)).toBeGreaterThanOrEqual(0.75);
    const nearDup = guard.evaluate({ action: "post", content: nearDupText });
    expect(nearDup.allowed).toBe(false);
    expect(nearDup.blockedBy).toContain("near_duplicate");
    expect(nearDup.retryAfterMs).toBe(24 * 60 * 60 * 1000 - 60_000);

    // Distinct content passes
    const distinct = guard.evaluate({
      action: "post",
      content: "Debugging flaky Chrome CDP WebSocket reconnects across Windows WSL bridges.",
    });
    expect(distinct.allowed).toBe(true);
    expect(distinct.duplicateMatch).toBeNull();

    // After duplicate window expires, same content is permitted again
    now += 24 * 60 * 60 * 1000;
    const afterExpiry = guard.evaluate({ action: "post", content: original });
    expect(afterExpiry.allowed).toBe(true);
  });

  test("enforces same-day and overnight quiet hours with UTC offsets, timezones, days, and exemptions", () => {
    const overnightRule = {
      startHour: 23,
      startMinute: 0,
      endHour: 7,
      endMinute: 0,
      utcOffsetMinutes: 0,
      exemptActions: ["healthcheck"],
    };

    // 23:30 UTC -> active, 7h30m until 07:00 UTC
    const lateNight = Date.UTC(2026, 5, 15, 23, 30, 0);
    const qLate = evaluateQuietHoursRule(lateNight, "post", overnightRule);
    expect(qLate.active).toBe(true);
    expect(qLate.retryAfterMs).toBe((7 * 60 + 30) * 60 * 1000);

    // 03:15 UTC -> active, 3h45m until 07:00 UTC
    const earlyMorning = Date.UTC(2026, 5, 16, 3, 15, 0);
    const qEarly = evaluateQuietHoursRule(earlyMorning, "post", overnightRule);
    expect(qEarly.active).toBe(true);
    expect(qEarly.retryAfterMs).toBe((3 * 60 + 45) * 60 * 1000);

    // 07:00 UTC -> inactive (end boundary is exclusive)
    const morningOpen = Date.UTC(2026, 5, 16, 7, 0, 0);
    expect(evaluateQuietHoursRule(morningOpen, "post", overnightRule).active).toBe(false);

    // Exempt action passes during quiet hours
    expect(evaluateQuietHoursRule(lateNight, "healthcheck", overnightRule).active).toBe(false);

    // IANA timezone check: 2026-06-16T04:00:00Z is 00:00 America/New_York (EDT = UTC-4) -> inside 23:00-07:00 ET
    const nyRule = {
      startHour: 23,
      endHour: 7,
      timeZone: "America/New_York",
    };
    const nyMidnight = Date.UTC(2026, 5, 16, 4, 0, 0);
    const qNy = evaluateQuietHoursRule(nyMidnight, "post", nyRule);
    expect(qNy.active).toBe(true);
    expect(qNy.retryAfterMs).toBe(7 * 60 * 60 * 1000);

    // Day-of-week filter: only Monday (1) 13:00-15:00 UTC
    const mondayQuiet = {
      startHour: 13,
      endHour: 15,
      utcOffsetMinutes: 0,
      daysOfWeek: [1],
    };
    const mon14 = Date.UTC(2026, 5, 15, 14, 0, 0); // Monday
    const tue14 = Date.UTC(2026, 5, 16, 14, 0, 0); // Tuesday
    expect(evaluateQuietHoursRule(mon14, "post", mondayQuiet).active).toBe(true);
    expect(evaluateQuietHoursRule(tue14, "post", mondayQuiet).active).toBe(false);
  });

  test("combines all guardrails deterministically and round-trips serialized state", () => {
    const baseMs = Date.UTC(2026, 5, 15, 23, 30, 0);
    const config = {
      windowCaps: [{ action: "post", maxCount: 1, windowMs: 3600_000 }],
      duplicateWindowMs: 3600_000,
      duplicateSimilarityThreshold: 0.8,
      quietHours: [{ startHour: 23, endHour: 7, utcOffsetMinutes: 0 }],
    };

    const guard = new ActionPolicyGuard(config, { clock: () => baseMs });
    guard.record("post", "Shipping local RL guardrails for autonomous posting", baseMs - 600_000);

    const restored = ActionPolicyGuard.fromState(guard.toState(), config, { clock: () => baseMs });
    const decision = restored.evaluate({
      action: "post",
      content: "Shipping local RL guardrails for autonomous posting!",
    });

    expect(decision.allowed).toBe(false);
    expect(decision.quietHoursActive).toBe(true);
    expect(decision.blockedBy).toEqual(["quiet_hours", "rate_cap", "near_duplicate"]);
    // Longest retry window is quiet hours (7h30m)
    expect(decision.retryAfterMs).toBe((7 * 60 + 30) * 60 * 1000);

    // Pure function matches class evaluation
    const direct = evaluateActionPolicy(
      { action: "post", content: "Shipping local RL guardrails for autonomous posting!", nowMs: baseMs },
      restored.getHistory(),
      config,
    );
    expect(direct).toEqual(decision);
  });
});

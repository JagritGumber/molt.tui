import { describe, expect, test } from "bun:test";
import {
  computeAllowedWindowsForDate,
  computeNextAvailableSlot,
  evaluatePostingSlot,
  getDefaultPlatformPolicy,
  isInAllowedWindow,
  isInQuietHours,
  planPostingSchedule,
  type PlatformSchedulePolicy,
} from "../src/agents/posting-scheduler.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

describe("TS deterministic posting cadence and rate-limit scheduler", () => {
  test("computes allowed windows for a date after subtracting quiet hours", () => {
    const policy: PlatformSchedulePolicy = {
      platform: "x",
      utcOffsetMinutes: 0,
      allowedWindows: [{ startHour: 8, endHour: 22 }],
      quietHours: [
        { startHour: 12, startMinute: 30, endHour: 13, endMinute: 30 },
        { startHour: 23, endHour: 7 },
      ],
    };

    const windows = computeAllowedWindowsForDate("2026-12-16", policy);
    expect(windows.length).toBe(2);
    expect(windows[0]!.startIso).toBe("2026-12-16T08:00:00.000Z");
    expect(windows[0]!.endIso).toBe("2026-12-16T12:30:00.000Z");
    expect(windows[1]!.startIso).toBe("2026-12-16T13:30:00.000Z");
    expect(windows[1]!.endIso).toBe("2026-12-16T22:00:00.000Z");
  });

  test("enforces overnight quiet hours and computes exact wake timestamp", () => {
    const policy: PlatformSchedulePolicy = {
      platform: "moltbook",
      utcOffsetMinutes: 0,
      quietHours: [{ startHour: 23, endHour: 7 }],
    };

    const lateNight = Date.parse("2026-12-16T23:45:12.500Z");
    expect(isInQuietHours(lateNight, policy)).toBe(true);
    expect(isInAllowedWindow(lateNight, policy)).toBe(true);

    const evalRes = evaluatePostingSlot(lateNight, [], policy);
    expect(evalRes.allowed).toBe(false);
    expect(evalRes.blockedReasons).toEqual(["quiet_hours"]);
    expect(evalRes.nextAvailableAtIso).toBe("2026-12-17T07:00:00.000Z");
    expect(evalRes.waitMs).toBe(Date.parse("2026-12-17T07:00:00.000Z") - lateNight);
  });

  test("handles IANA timezone DST spring-forward boundary without overshooting", () => {
    // 2026-03-08 is US DST spring-forward (America/New_York skips 02:00 -> 03:00 EDT).
    const policy: PlatformSchedulePolicy = {
      platform: "x",
      timeZone: "America/New_York",
      quietHours: [{ startHour: 23, endHour: 7 }],
    };

    // 2026-03-08 01:30 EST = 06:30 UTC
    const beforeJump = Date.parse("2026-03-08T06:30:00.000Z");
    const nextMs = computeNextAvailableSlot(beforeJump, [], policy);
    // 07:00 EDT on 2026-03-08 = 11:00:00.000Z (UTC-4)
    expect(nextMs).toBe(Date.parse("2026-03-08T11:00:00.000Z"));
  });

  test("enforces min interval, burst cap, and rolling daily cap with chained quiet-hours rollover", () => {
    const policy: PlatformSchedulePolicy = {
      platform: "x",
      utcOffsetMinutes: 0,
      minIntervalMs: 30 * MIN,
      burstLimit: { maxPosts: 2, windowMs: 2 * HOUR },
      rateLimits: [{ label: "daily", maxPosts: 3, windowMs: DAY }],
      quietHours: [{ startHour: 22, endHour: 8 }],
    };

    const history = [
      Date.parse("2026-12-16T19:00:00.000Z"),
      Date.parse("2026-12-16T20:15:00.000Z"),
    ];
    // At 20:30, both minInterval (20:45) and burstLimit (21:00) block.
    const at2030 = Date.parse("2026-12-16T20:30:00.000Z");
    const eval1 = evaluatePostingSlot(at2030, history, policy);
    expect(eval1.allowed).toBe(false);
    expect(eval1.blockedReasons).toContain("min_interval");
    expect(eval1.blockedReasons).toContain("burst_limit");
    expect(eval1.nextAvailableAtIso).toBe("2026-12-16T21:00:00.000Z");

    // If a third post also ran at 21:00, daily cap (3/24h) resets at 2026-12-17T19:00:00Z
    const history3 = [...history, Date.parse("2026-12-16T21:00:00.000Z")];
    const eval2 = evaluatePostingSlot(Date.parse("2026-12-16T21:30:00.000Z"), history3, policy);
    expect(eval2.allowed).toBe(false);
    expect(eval2.blockedReasons).toContain("rate_limit");
    expect(eval2.nextAvailableAtIso).toBe("2026-12-17T19:00:00.000Z");

    // If burst reset lands inside quiet hours (22:15), scheduler rolls forward to 08:00 next morning
    const lateHistory = [
      Date.parse("2026-12-16T20:15:00.000Z"),
      Date.parse("2026-12-16T21:15:00.000Z"),
    ];
    const eval3 = evaluatePostingSlot(Date.parse("2026-12-16T21:30:00.000Z"), lateHistory, policy);
    expect(eval3.nextAvailableAtIso).toBe("2026-12-17T08:00:00.000Z");
  });

  test("plans deterministic multi-slot schedules across burst and quiet-hours boundaries", () => {
    const policy: PlatformSchedulePolicy = {
      platform: "bluesky",
      utcOffsetMinutes: 0,
      minIntervalMs: 60 * MIN,
      burstLimit: { maxPosts: 2, windowMs: 3 * HOUR },
      quietHours: [{ startHour: 13, endHour: 15 }],
      allowedWindows: [{ startHour: 9, endHour: 18 }],
    };

    const start = Date.parse("2026-12-16T08:15:00.000Z");
    const plan = planPostingSchedule(4, start, [], policy);
    expect(plan.map((s) => s.scheduledAtIso)).toEqual([
      "2026-12-16T09:00:00.000Z", // waits for allowed window start
      "2026-12-16T10:00:00.000Z", // +1h minInterval
      "2026-12-16T12:00:00.000Z", // +3h burst window from 09:00
      "2026-12-16T15:00:00.000Z", // burst allows 13:00, which hits quiet hours -> rolls to 15:00
    ]);
  });

  test("handles impossible policies and default platform presets safely", () => {
    const impossible: PlatformSchedulePolicy = {
      platform: "locked",
      utcOffsetMinutes: 0,
      quietHours: [{ startHour: 0, endHour: 24 }],
    };
    const res = evaluatePostingSlot(Date.parse("2026-12-16T12:00:00.000Z"), [], impossible, 2);
    expect(res.allowed).toBe(false);
    expect(res.nextAvailableAtMs).toBeNull();
    expect(res.blockedReasons).toContain("no_available_slot");

    const xDefault = getDefaultPlatformPolicy("x");
    expect(xDefault.platform).toBe("x");
    expect(xDefault.timeZone).toBe("America/New_York");
  });
});

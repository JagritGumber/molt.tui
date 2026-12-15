import { describe, expect, test } from "bun:test";
import { visibleLength } from "../src/tui/ansi.ts";
import {
  buildStatusTelemetry,
  formatStatusBarTelemetry,
} from "../src/tui/status-telemetry.ts";
import {
  clearToasts,
  createToastQueueState,
  dismissToast,
  enqueueToast,
  formatToastLine,
  getVisibleToasts,
  pruneExpiredToasts,
} from "../src/tui/toast-queue.ts";

describe("pure TUI toast notification queue", () => {
  test("enforces deterministic TTL expiry and prunes stale items", () => {
    let state = createToastQueueState();
    state = enqueueToast(state, { message: "Saved config", level: "success", ttlMs: 2000 }, 1000);
    state = enqueueToast(state, { message: "Syncing feed", level: "info", ttlMs: 5000 }, 1500);

    // At t=2999 both are active
    const at2999 = getVisibleToasts(state, 2999);
    expect(at2999.totalActive).toBe(2);
    expect(at2999.visible.map((t) => t.message)).toEqual(["Syncing feed", "Saved config"]);

    // At t=3000 first toast expires (1000 + 2000)
    const at3000 = getVisibleToasts(state, 3000);
    expect(at3000.totalActive).toBe(1);
    expect(at3000.visible[0]!.message).toBe("Syncing feed");

    // Explicit prune records expiredCount
    const pruned = pruneExpiredToasts(state, 6500);
    expect(pruned.items).toHaveLength(0);
    expect(pruned.expiredCount).toBe(2);
  });

  test("deduplicates repeated toasts, increments repeatCount, and refreshes TTL", () => {
    let state = createToastQueueState();
    state = enqueueToast(
      state,
      { message: "Rate limit hit  \n retrying", level: "warn", ttlMs: 3000 },
      1000,
    );
    state = enqueueToast(
      state,
      { message: "rate limit hit retrying", level: "warn", ttlMs: 3000 },
      2500,
    );
    state = enqueueToast(
      state,
      { message: "Custom dedupe update", level: "warn", dedupeKey: "warn:rate limit hit retrying", ttlMs: 3000 },
      3500,
    );

    expect(state.items).toHaveLength(1);
    expect(state.dedupedCount).toBe(2);
    const toast = state.items[0]!;
    expect(toast.repeatCount).toBe(3);
    expect(toast.expiresAtMs).toBe(6500);
    expect(toast.message).toBe("Custom dedupe update");

    const line = formatToastLine(toast, 40);
    expect(line).toContain("[WARN]");
    expect(line).toContain("(x3)");
    expect(visibleLength(line)).toBeLessThanOrEqual(40);
  });

  test("enforces max-stack bounds while preserving higher-severity toasts over info chatter", () => {
    let state = createToastQueueState();
    const cfg = { maxQueueSize: 3, maxVisible: 2, defaultTtlMs: 5000 };

    state = enqueueToast(state, { message: "Circuit breaker open", level: "error" }, 1000, cfg);
    state = enqueueToast(state, { message: "Info one", level: "info" }, 1100, cfg);
    state = enqueueToast(state, { message: "Info two", level: "info" }, 1200, cfg);
    // 4th toast triggers eviction -> oldest lowest-severity ("Info one") is dropped, error survives
    state = enqueueToast(state, { message: "Warn slow upstream", level: "warn" }, 1300, cfg);

    expect(state.items).toHaveLength(3);
    expect(state.droppedCount).toBe(1);
    expect(state.items.map((t) => t.message)).toEqual([
      "Circuit breaker open",
      "Info two",
      "Warn slow upstream",
    ]);

    const view = getVisibleToasts(state, 1400, cfg);
    expect(view.visible).toHaveLength(2);
    expect(view.hiddenCount).toBe(1);
    expect(view.highestLevel).toBe("error");

    // Dismiss and clear work cleanly
    const dismissed = dismissToast(state, state.items[0]!.id);
    expect(dismissed.items).toHaveLength(2);
    expect(clearToasts(dismissed).items).toHaveLength(0);
  });
});

describe("pure TUI status-bar health telemetry model", () => {
  test("classifies healthy, degraded, and unhealthy states deterministically", () => {
    const healthy = buildStatusTelemetry({
      screenName: "dashboard",
      activeAgent: "roboki",
      doctorStatus: "healthy",
      circuitState: "closed",
      readyTasks: 4,
      blockedTasks: 0,
      retryBudgetRemaining: 12,
      retryBudgetMax: 12,
    });
    expect(healthy.overallHealth).toBe("healthy");
    expect(healthy.badge).toBe("OK");
    expect(healthy.alerts).toEqual([]);

    const degraded = buildStatusTelemetry({
      screenName: "social",
      doctorStatus: "degraded",
      doctorWarnCount: 2,
      circuitState: "half-open",
      quarantinedRecords: 3,
      policyBlockedCount: 1,
      readyTasks: 2,
      blockedTasks: 1,
      retryBudgetRemaining: 0,
      retryBudgetMax: 12,
    });
    expect(degraded.overallHealth).toBe("degraded");
    expect(degraded.badge).toBe("WARN");
    expect(degraded.alerts).toContain("doctor:2 warn");
    expect(degraded.alerts).toContain("circuit:half-open");
    expect(degraded.alerts).toContain("quarantine:3");
    expect(degraded.alerts).toContain("guard-blocked:1");
    expect(degraded.alerts).toContain("retry-budget:exhausted");

    const unhealthy = buildStatusTelemetry({
      screenName: "social",
      doctorStatus: "healthy",
      circuitState: "open",
      activeToasts: 2,
      highestToastLevel: "error",
    });
    expect(unhealthy.overallHealth).toBe("unhealthy");
    expect(unhealthy.badge).toBe("ERR");
    expect(unhealthy.alerts).toContain("circuit:open");
    expect(unhealthy.alerts).toContain("toast:error");
  });

  test("formats status-bar telemetry responsively across wide, narrow, and tiny terminal widths", () => {
    const model = buildStatusTelemetry({
      screenName: "social",
      activeAgent: "roboki",
      doctorStatus: "degraded",
      doctorWarnCount: 1,
      circuitState: "open",
      readyTasks: 3,
      blockedTasks: 1,
      quarantinedRecords: 2,
      retryBudgetRemaining: 4,
      retryBudgetMax: 12,
      activeToasts: 2,
      highestToastLevel: "warn",
    });

    const wide = formatStatusBarTelemetry(model, 140);
    expect(visibleLength(wide)).toBeLessThanOrEqual(140);
    expect(wide).toContain("health:ERR");
    expect(wide).toContain("cb:OPEN");
    expect(wide).toContain("screen:social");
    expect(wide).toContain("agent:roboki");
    expect(wide).toContain("tasks:3r/1b");
    expect(wide).toContain("quarantine:2");
    expect(wide).not.toContain("\u2014");

    // Narrow terminal retains highest-priority health + circuit + screen and drops low-priority segments
    const narrow = formatStatusBarTelemetry(model, 36);
    expect(visibleLength(narrow)).toBeLessThanOrEqual(36);
    expect(narrow).toContain("health:ERR");
    expect(narrow).toContain("cb:OPEN");
    expect(narrow).not.toContain("toasts:2");

    // Tiny terminal falls back gracefully to badge without overflowing
    const tiny = formatStatusBarTelemetry(model, 6);
    expect(visibleLength(tiny)).toBeLessThanOrEqual(6);
    expect(tiny).toBe("ERR");

    expect(formatStatusBarTelemetry(model, 0)).toBe("");
  });
});

// Pure TUI status-bar health telemetry model and responsive column-safe formatter.

import { fitWidth, visibleLength } from "./ansi.ts";
import type { ToastLevel } from "./toast-queue.ts";

export type HealthStatus = "healthy" | "degraded" | "unhealthy";
export type CircuitState = "closed" | "half-open" | "open";
export type TelemetrySeverity = "ok" | "warn" | "error";

export interface StatusTelemetryInput {
  screenName: string;
  activeAgent?: string | null;
  doctorStatus?: HealthStatus;
  doctorFailCount?: number;
  doctorWarnCount?: number;
  circuitState?: CircuitState;
  retryBudgetRemaining?: number;
  retryBudgetMax?: number;
  readyTasks?: number;
  blockedTasks?: number;
  quarantinedRecords?: number;
  policyBlockedCount?: number;
  activeToasts?: number;
  highestToastLevel?: ToastLevel | null;
}

export interface TelemetrySegment {
  id: string;
  label: string;
  priority: number;
  order: number;
  severity: TelemetrySeverity;
}

export interface StatusTelemetryModel {
  overallHealth: HealthStatus;
  badge: "OK" | "WARN" | "ERR";
  screenName: string;
  segments: TelemetrySegment[];
  alerts: string[];
}

function safeNonNegInt(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.floor(value));
}

export function buildStatusTelemetry(input: StatusTelemetryInput): StatusTelemetryModel {
  const screenName = input.screenName.trim() || "unknown";
  const doctorFail = safeNonNegInt(input.doctorFailCount);
  const doctorWarn = safeNonNegInt(input.doctorWarnCount);
  const quarantined = safeNonNegInt(input.quarantinedRecords);
  const policyBlocked = safeNonNegInt(input.policyBlockedCount);
  const activeToasts = safeNonNegInt(input.activeToasts);
  const readyTasks = input.readyTasks !== undefined ? safeNonNegInt(input.readyTasks) : null;
  const blockedTasks = input.blockedTasks !== undefined ? safeNonNegInt(input.blockedTasks) : null;
  const retryRemaining =
    input.retryBudgetRemaining !== undefined ? safeNonNegInt(input.retryBudgetRemaining) : null;
  const retryMax =
    input.retryBudgetMax !== undefined ? safeNonNegInt(input.retryBudgetMax) : null;

  const alerts: string[] = [];
  const healthState: { value: HealthStatus } = { value: "healthy" };

  const markDegraded = (reason: string): void => {
    alerts.push(reason);
    if (healthState.value === "healthy") {
      healthState.value = "degraded";
    }
  };
  const markUnhealthy = (reason: string): void => {
    alerts.push(reason);
    healthState.value = "unhealthy";
  };

  if (input.doctorStatus === "unhealthy" || doctorFail > 0) {
    markUnhealthy(doctorFail > 0 ? `doctor:${doctorFail} fail` : "doctor:unhealthy");
  } else if (input.doctorStatus === "degraded" || doctorWarn > 0) {
    markDegraded(doctorWarn > 0 ? `doctor:${doctorWarn} warn` : "doctor:degraded");
  }

  if (input.circuitState === "open") {
    markUnhealthy("circuit:open");
  } else if (input.circuitState === "half-open") {
    markDegraded("circuit:half-open");
  }

  if (retryRemaining !== null && retryMax !== null && retryMax > 0 && retryRemaining === 0) {
    markDegraded("retry-budget:exhausted");
  }

  if (quarantined > 0) {
    markDegraded(`quarantine:${quarantined}`);
  }

  if (policyBlocked > 0) {
    markDegraded(`guard-blocked:${policyBlocked}`);
  }

  if (input.highestToastLevel === "error") {
    markUnhealthy("toast:error");
  } else if (input.highestToastLevel === "warn") {
    markDegraded("toast:warn");
  }

  const overallHealth = healthState.value;

  const badge: "OK" | "WARN" | "ERR" =
    overallHealth === "unhealthy" ? "ERR" : overallHealth === "degraded" ? "WARN" : "OK";
  const healthSeverity: TelemetrySeverity =
    overallHealth === "unhealthy" ? "error" : overallHealth === "degraded" ? "warn" : "ok";

  const segments: TelemetrySegment[] = [];
  let order = 0;

  segments.push({
    id: "health",
    label: `health:${badge}`,
    priority: 100,
    order: order++,
    severity: healthSeverity,
  });

  if (input.circuitState && input.circuitState !== "closed") {
    segments.push({
      id: "circuit",
      label: input.circuitState === "open" ? "cb:OPEN" : "cb:HALF",
      priority: 95,
      order: order++,
      severity: input.circuitState === "open" ? "error" : "warn",
    });
  }

  if (input.activeAgent && input.activeAgent.trim()) {
    segments.push({
      id: "agent",
      label: `agent:${input.activeAgent.trim()}`,
      priority: 75,
      order: order++,
      severity: "ok",
    });
  }

  if (readyTasks !== null || blockedTasks !== null) {
    const r = readyTasks ?? 0;
    const b = blockedTasks ?? 0;
    segments.push({
      id: "tasks",
      label: b > 0 ? `tasks:${r}r/${b}b` : `tasks:${r}r`,
      priority: 65,
      order: order++,
      severity: b > 0 ? "warn" : "ok",
    });
  }

  if (quarantined > 0) {
    segments.push({
      id: "quarantine",
      label: `quarantine:${quarantined}`,
      priority: 60,
      order: order++,
      severity: "warn",
    });
  }

  if (policyBlocked > 0) {
    segments.push({
      id: "policy",
      label: `guard:${policyBlocked}`,
      priority: 55,
      order: order++,
      severity: "warn",
    });
  }

  if (retryRemaining !== null && retryMax !== null && retryMax > 0) {
    segments.push({
      id: "retry",
      label: `retry:${retryRemaining}/${retryMax}`,
      priority: 45,
      order: order++,
      severity: retryRemaining === 0 ? "warn" : "ok",
    });
  }

  if (activeToasts > 0) {
    segments.push({
      id: "toasts",
      label: `toasts:${activeToasts}`,
      priority: 40,
      order: order++,
      severity:
        input.highestToastLevel === "error"
          ? "error"
          : input.highestToastLevel === "warn"
            ? "warn"
            : "ok",
    });
  }

  segments.push({
    id: "screen",
    label: `screen:${screenName}`,
    priority: 85,
    order: order++,
    severity: "ok",
  });

  return {
    overallHealth,
    badge,
    screenName,
    segments,
    alerts,
  };
}

/**
 * Formats telemetry segments into a compact status-bar string that fits strictly
 * within maxCols by progressively dropping lowest-priority segments first.
 */
export function formatStatusBarTelemetry(model: StatusTelemetryModel, maxCols: number): string {
  const budget = Number.isFinite(maxCols) ? Math.max(0, Math.floor(maxCols)) : 0;
  if (budget <= 0) return "";

  const sep = " | ";
  const byPriority = [...model.segments].sort(
    (a, b) => b.priority - a.priority || a.order - b.order,
  );

  const selected: TelemetrySegment[] = [];
  let usedCols = 0;

  for (const seg of byPriority) {
    const segWidth = visibleLength(seg.label);
    const addedCols = selected.length === 0 ? segWidth : sep.length + segWidth;
    if (usedCols + addedCols <= budget) {
      selected.push(seg);
      usedCols += addedCols;
    }
  }

  if (selected.length === 0) {
    return fitWidth(model.badge, budget).trimEnd();
  }

  selected.sort((a, b) => a.order - b.order);
  const rendered = selected.map((s) => s.label).join(sep);
  return visibleLength(rendered) <= budget ? rendered : fitWidth(rendered, budget).trimEnd();
}

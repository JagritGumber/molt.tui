// Deterministic task-queue priority scheduler and dependency cycle/readiness validator.

import type { Priority, Task } from "./store.ts";

export interface MissingDependency {
  taskId: string;
  missingId: string;
}

export interface DependencyValidationResult {
  valid: boolean;
  cycles: string[][];
  cycleTaskIds: string[];
  selfDependencies: string[];
  missingDependencies: MissingDependency[];
  topologicalOrder: string[];
}

export type ReadinessState = "ready" | "blocked" | "completed";

export interface TaskReadiness {
  task: Task;
  state: ReadinessState;
  unmetDependencies: string[];
  missingDependencies: string[];
  inCycle: boolean;
  unlocksCount: number;
}

export type DueUrgency = "overdue" | "due-today" | "due-soon" | "scheduled" | "none";

export interface ScheduleOptions {
  now?: Date | string;
  includeInProgress?: boolean;
  dueSoonDays?: number;
  limit?: number;
}

export interface ScheduledTask {
  task: Task;
  score: number;
  urgency: DueUrgency;
  daysUntilDue: number | null;
  unlocksCount: number;
  reasons: string[];
}

export interface ScheduledQueue {
  ready: ScheduledTask[];
  blocked: TaskReadiness[];
  completed: Task[];
  validation: DependencyValidationResult;
  nextTask: ScheduledTask | null;
}

export interface CanStartResult {
  allowed: boolean;
  reasons: string[];
  unmetDependencies: string[];
  missingDependencies: string[];
  inCycle: boolean;
}

const MS_PER_DAY = 86_400_000;

const PRIORITY_SCORE: Record<Priority, number> = {
  high: 300,
  med: 200,
  low: 100,
};

function getDeps(task: Task): string[] {
  if (!Array.isArray(task.dependsOn) || task.dependsOn.length === 0) return [];
  const unique = new Set<string>();
  for (const dep of task.dependsOn) {
    if (typeof dep === "string" && dep.trim().length > 0) {
      unique.add(dep.trim());
    }
  }
  return [...unique].sort();
}

function parseIsoDateUtcMs(value: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (
    !Number.isFinite(dt.getTime()) ||
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day
  ) {
    return null;
  }
  return dt.getTime();
}

function resolveTodayUtcMs(now?: Date | string): number {
  if (typeof now === "string") {
    const parsed = parseIsoDateUtcMs(now);
    if (parsed !== null) return parsed;
    const asDate = new Date(now);
    if (Number.isFinite(asDate.getTime())) {
      return Date.UTC(asDate.getUTCFullYear(), asDate.getUTCMonth(), asDate.getUTCDate());
    }
  } else if (now instanceof Date && Number.isFinite(now.getTime())) {
    return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  }
  const fallback = new Date();
  return Date.UTC(fallback.getUTCFullYear(), fallback.getUTCMonth(), fallback.getUTCDate());
}

function findCanonicalCycleInScc(
  sccNodes: readonly string[],
  adj: Map<string, string[]>,
): string[] {
  const sccSet = new Set(sccNodes);
  const start = [...sccNodes].sort()[0]!;

  // Self-loop case
  if ((adj.get(start) ?? []).includes(start)) {
    return [start, start];
  }

  // Deterministic DFS from smallest node to find shortest/canonical simple cycle returning to start
  const path: string[] = [start];
  const inPath = new Set<string>([start]);
  let found: string[] | null = null;

  function dfs(current: string): boolean {
    const neighbors = (adj.get(current) ?? []).filter((n) => sccSet.has(n));
    for (const next of neighbors) {
      if (next === start && path.length >= 2) {
        found = [...path, start];
        return true;
      }
      if (!inPath.has(next)) {
        inPath.add(next);
        path.push(next);
        if (dfs(next)) return true;
        path.pop();
        inPath.delete(next);
      }
    }
    return false;
  }

  dfs(start);
  return found ?? [...sccNodes.slice().sort(), start];
}

export function validateTaskDependencies(tasks: readonly Task[]): DependencyValidationResult {
  const byId = new Map<string, Task>();
  for (const task of tasks) {
    byId.set(task.id, task);
  }
  const sortedIds = [...byId.keys()].sort();

  const selfDependencies: string[] = [];
  const missingDependencies: MissingDependency[] = [];
  // Directed dependency graph: task -> its valid existing dependencies
  const depAdj = new Map<string, string[]>();
  // Reverse graph for topological sort (dep -> tasks that depend on it)
  const dependentsAdj = new Map<string, string[]>();
  const inDegree = new Map<string, number>();

  for (const id of sortedIds) {
    depAdj.set(id, []);
    dependentsAdj.set(id, []);
    inDegree.set(id, 0);
  }

  for (const id of sortedIds) {
    const task = byId.get(id)!;
    const deps = getDeps(task);
    for (const dep of deps) {
      if (dep === id) {
        selfDependencies.push(id);
        depAdj.get(id)!.push(dep);
        dependentsAdj.get(dep)!.push(id);
        inDegree.set(id, (inDegree.get(id) ?? 0) + 1);
      } else if (!byId.has(dep)) {
        missingDependencies.push({ taskId: id, missingId: dep });
      } else {
        depAdj.get(id)!.push(dep);
        dependentsAdj.get(dep)!.push(id);
        inDegree.set(id, (inDegree.get(id) ?? 0) + 1);
      }
    }
  }

  for (const id of sortedIds) {
    depAdj.get(id)!.sort();
    dependentsAdj.get(id)!.sort();
  }

  // Deterministic Tarjan SCC on depAdj to identify all cyclic components
  let nextIndex = 0;
  const indexMap = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const sccs: string[][] = [];

  function strongConnect(v: string): void {
    indexMap.set(v, nextIndex);
    lowlink.set(v, nextIndex);
    nextIndex++;
    stack.push(v);
    onStack.add(v);

    for (const w of depAdj.get(v) ?? []) {
      if (!indexMap.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v)!, indexMap.get(w)!));
      }
    }

    if (lowlink.get(v) === indexMap.get(v)) {
      const comp: string[] = [];
      while (true) {
        const w = stack.pop()!;
        onStack.delete(w);
        comp.push(w);
        if (w === v) break;
      }
      comp.sort();
      sccs.push(comp);
    }
  }

  for (const id of sortedIds) {
    if (!indexMap.has(id)) {
      strongConnect(id);
    }
  }

  const cycles: string[][] = [];
  const cycleIdSet = new Set<string>();
  for (const comp of sccs) {
    const isSelfLoop = comp.length === 1 && (depAdj.get(comp[0]!) ?? []).includes(comp[0]!);
    if (comp.length > 1 || isSelfLoop) {
      for (const id of comp) cycleIdSet.add(id);
      cycles.push(findCanonicalCycleInScc(comp, depAdj));
    }
  }
  cycles.sort((a, b) => a.join("->").localeCompare(b.join("->")));
  const cycleTaskIds = [...cycleIdSet].sort();

  // Deterministic Kahn's topological sort (dependency-first order)
  const topologicalOrder: string[] = [];
  if (cycles.length === 0) {
    const readyQueue = sortedIds.filter((id) => (inDegree.get(id) ?? 0) === 0);
    while (readyQueue.length > 0) {
      readyQueue.sort();
      const current = readyQueue.shift()!;
      topologicalOrder.push(current);
      for (const dependent of dependentsAdj.get(current) ?? []) {
        const deg = (inDegree.get(dependent) ?? 0) - 1;
        inDegree.set(dependent, deg);
        if (deg === 0) {
          readyQueue.push(dependent);
        }
      }
    }
  }

  const valid =
    cycles.length === 0 && selfDependencies.length === 0 && missingDependencies.length === 0;

  return {
    valid,
    cycles,
    cycleTaskIds,
    selfDependencies: [...selfDependencies].sort(),
    missingDependencies: missingDependencies.sort(
      (a, b) => a.taskId.localeCompare(b.taskId) || a.missingId.localeCompare(b.missingId),
    ),
    topologicalOrder,
  };
}

function computeTransitiveUnlocks(tasks: readonly Task[]): Map<string, number> {
  const byId = new Map<string, Task>(tasks.map((t) => [t.id, t]));
  const reverseAdj = new Map<string, string[]>();
  for (const task of tasks) {
    reverseAdj.set(task.id, []);
  }
  for (const task of tasks) {
    for (const dep of getDeps(task)) {
      if (byId.has(dep) && dep !== task.id) {
        reverseAdj.get(dep)!.push(task.id);
      }
    }
  }

  const counts = new Map<string, number>();
  for (const task of tasks) {
    const visited = new Set<string>();
    const queue = [...(reverseAdj.get(task.id) ?? [])];
    while (queue.length > 0) {
      const next = queue.shift()!;
      if (next === task.id || visited.has(next)) continue;
      visited.add(next);
      const nextTask = byId.get(next);
      if (nextTask && nextTask.status !== "done") {
        for (const child of reverseAdj.get(next) ?? []) {
          if (!visited.has(child)) queue.push(child);
        }
      }
    }
    let activeCount = 0;
    for (const id of visited) {
      if (byId.get(id)?.status !== "done") activeCount++;
    }
    counts.set(task.id, activeCount);
  }
  return counts;
}

export function evaluateTaskReadiness(tasks: readonly Task[]): TaskReadiness[] {
  const validation = validateTaskDependencies(tasks);
  const cycleSet = new Set(validation.cycleTaskIds);
  const byId = new Map<string, Task>(tasks.map((t) => [t.id, t]));
  const unlocks = computeTransitiveUnlocks(tasks);

  return [...tasks]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((task) => {
      const deps = getDeps(task);
      const missingDependencies: string[] = [];
      const unmetDependencies: string[] = [];

      for (const dep of deps) {
        if (dep === task.id) {
          unmetDependencies.push(dep);
          continue;
        }
        const upstream = byId.get(dep);
        if (!upstream) {
          missingDependencies.push(dep);
        } else if (upstream.status !== "done") {
          unmetDependencies.push(dep);
        }
      }

      const inCycle = cycleSet.has(task.id);
      const unlocksCount = unlocks.get(task.id) ?? 0;

      if (task.status === "done") {
        return {
          task,
          state: "completed" as const,
          unmetDependencies,
          missingDependencies,
          inCycle,
          unlocksCount,
        };
      }

      const blocked = inCycle || missingDependencies.length > 0 || unmetDependencies.length > 0;
      return {
        task,
        state: blocked ? ("blocked" as const) : ("ready" as const),
        unmetDependencies,
        missingDependencies,
        inCycle,
        unlocksCount,
      };
    });
}

export function getReadyTasks(tasks: readonly Task[]): Task[] {
  return evaluateTaskReadiness(tasks)
    .filter((entry) => entry.state === "ready")
    .map((entry) => entry.task);
}

export function canStartTask(taskId: string, tasks: readonly Task[]): CanStartResult {
  const readiness = evaluateTaskReadiness(tasks).find((entry) => entry.task.id === taskId);
  if (!readiness) {
    return {
      allowed: false,
      reasons: [`Task not found: ${taskId}`],
      unmetDependencies: [],
      missingDependencies: [],
      inCycle: false,
    };
  }
  if (readiness.state === "completed") {
    return {
      allowed: false,
      reasons: ["Task is already completed"],
      unmetDependencies: [],
      missingDependencies: [],
      inCycle: readiness.inCycle,
    };
  }
  const reasons: string[] = [];
  if (readiness.inCycle) {
    reasons.push("Task is part of a dependency cycle");
  }
  if (readiness.missingDependencies.length > 0) {
    reasons.push(`Missing dependencies: ${readiness.missingDependencies.join(", ")}`);
  }
  if (readiness.unmetDependencies.length > 0) {
    reasons.push(`Waiting on unfinished dependencies: ${readiness.unmetDependencies.join(", ")}`);
  }
  return {
    allowed: reasons.length === 0,
    reasons,
    unmetDependencies: readiness.unmetDependencies,
    missingDependencies: readiness.missingDependencies,
    inCycle: readiness.inCycle,
  };
}

function scoreReadyTask(
  entry: TaskReadiness,
  todayUtcMs: number,
  dueSoonDays: number,
): ScheduledTask {
  const { task, unlocksCount } = entry;
  const reasons: string[] = [];

  let score = PRIORITY_SCORE[task.priority] ?? 200;
  reasons.push(`priority:${task.priority}`);

  if (task.status === "in-progress") {
    score += 150;
    reasons.push("status:in-progress");
  }

  let urgency: DueUrgency = "none";
  let daysUntilDue: number | null = null;
  const dueMs = task.dueDate ? parseIsoDateUtcMs(task.dueDate) : null;
  if (dueMs !== null) {
    daysUntilDue = Math.round((dueMs - todayUtcMs) / MS_PER_DAY);
    if (daysUntilDue < 0) {
      urgency = "overdue";
      score += 250 + Math.min(100, Math.abs(daysUntilDue) * 10);
      reasons.push(`overdue:${Math.abs(daysUntilDue)}d`);
    } else if (daysUntilDue === 0) {
      urgency = "due-today";
      score += 200;
      reasons.push("due-today");
    } else if (daysUntilDue <= dueSoonDays) {
      urgency = "due-soon";
      score += 120 + (dueSoonDays - daysUntilDue) * 15;
      reasons.push(`due-in:${daysUntilDue}d`);
    } else {
      urgency = "scheduled";
      score += Math.max(0, 40 - Math.min(40, daysUntilDue));
      reasons.push(`due:${task.dueDate}`);
    }
  }

  if (unlocksCount > 0) {
    score += Math.min(100, unlocksCount * 25);
    reasons.push(`unlocks:${unlocksCount}`);
  }

  return {
    task,
    score,
    urgency,
    daysUntilDue,
    unlocksCount,
    reasons,
  };
}

export function scheduleTaskQueue(
  tasks: readonly Task[],
  options: ScheduleOptions = {},
): ScheduledQueue {
  const todayUtcMs = resolveTodayUtcMs(options.now);
  const includeInProgress = options.includeInProgress ?? true;
  const dueSoonDays =
    typeof options.dueSoonDays === "number" &&
    Number.isFinite(options.dueSoonDays) &&
    options.dueSoonDays >= 1
      ? Math.floor(options.dueSoonDays)
      : 3;

  const validation = validateTaskDependencies(tasks);
  const readiness = evaluateTaskReadiness(tasks);

  const readyEntries = readiness.filter(
    (entry) =>
      entry.state === "ready" && (includeInProgress || entry.task.status !== "in-progress"),
  );
  const blocked = readiness.filter((entry) => entry.state === "blocked");
  const completed = readiness
    .filter((entry) => entry.state === "completed")
    .map((entry) => entry.task);

  const scored = readyEntries.map((entry) => scoreReadyTask(entry, todayUtcMs, dueSoonDays));
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const aHasDue = a.daysUntilDue !== null;
    const bHasDue = b.daysUntilDue !== null;
    if (aHasDue !== bHasDue) return aHasDue ? -1 : 1;
    if (aHasDue && bHasDue && a.daysUntilDue! !== b.daysUntilDue!) {
      return a.daysUntilDue! - b.daysUntilDue!;
    }
    const createdCmp = (a.task.createdAt || "").localeCompare(b.task.createdAt || "");
    if (createdCmp !== 0) return createdCmp;
    return a.task.id.localeCompare(b.task.id);
  });

  const limited =
    typeof options.limit === "number" && Number.isInteger(options.limit) && options.limit >= 0
      ? scored.slice(0, options.limit)
      : scored;

  return {
    ready: limited,
    blocked,
    completed,
    validation,
    nextTask: limited[0] ?? null,
  };
}

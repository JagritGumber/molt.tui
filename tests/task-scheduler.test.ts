import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import {
  canStartTask,
  createTask,
  evaluateTaskReadiness,
  getReadyTasks,
  getTask,
  scheduleTaskQueue,
  setTaskDependencies,
  updateTask,
  validateTaskDependencies,
  type Task,
} from "../src/tasks/store.ts";

function makeTask(overrides: Partial<Task> & { id: string }): Task {
  return {
    title: `Task ${overrides.id}`,
    description: "",
    priority: "med",
    status: "todo",
    dueDate: "",
    tags: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("task dependency validation and cycle detection", () => {
  test("validates empty and diamond DAGs with deterministic topological ordering", () => {
    const empty = validateTaskDependencies([]);
    expect(empty.valid).toBe(true);
    expect(empty.cycles).toEqual([]);
    expect(empty.topologicalOrder).toEqual([]);

    const tasks = [
      makeTask({ id: "d", dependsOn: ["b", "c"] }),
      makeTask({ id: "c", dependsOn: ["a"] }),
      makeTask({ id: "b", dependsOn: ["a"] }),
      makeTask({ id: "a" }),
    ];

    const res1 = validateTaskDependencies(tasks);
    const res2 = validateTaskDependencies([...tasks].reverse());

    expect(res1.valid).toBe(true);
    expect(res1.cycles).toEqual([]);
    expect(res1.missingDependencies).toEqual([]);
    expect(res1.selfDependencies).toEqual([]);
    expect(res1.topologicalOrder).toEqual(["a", "b", "c", "d"]);
    expect(res2.topologicalOrder).toEqual(res1.topologicalOrder);
  });

  test("detects self-dependencies, missing dependencies, and multi-node cycles deterministically", () => {
    const tasks = [
      makeTask({ id: "self", dependsOn: ["self"] }),
      makeTask({ id: "orphan", dependsOn: ["ghost-task"] }),
      makeTask({ id: "cyc-b", dependsOn: ["cyc-c"] }),
      makeTask({ id: "cyc-c", dependsOn: ["cyc-a"] }),
      makeTask({ id: "cyc-a", dependsOn: ["cyc-b"] }),
      makeTask({ id: "clean" }),
    ];

    const validation = validateTaskDependencies(tasks);
    expect(validation.valid).toBe(false);
    expect(validation.selfDependencies).toEqual(["self"]);
    expect(validation.missingDependencies).toEqual([{ taskId: "orphan", missingId: "ghost-task" }]);
    expect(validation.cycleTaskIds).toEqual(["cyc-a", "cyc-b", "cyc-c", "self"]);
    expect(validation.cycles).toEqual([
      ["cyc-a", "cyc-b", "cyc-c", "cyc-a"],
      ["self", "self"],
    ]);
    expect(validation.topologicalOrder).toEqual([]);
  });
});

describe("task readiness evaluation and priority queue scheduler", () => {
  test("evaluates readiness and transitions blocked tasks to ready once dependencies complete", () => {
    const tasks = [
      makeTask({ id: "setup", status: "done" }),
      makeTask({ id: "build", status: "todo", dependsOn: ["setup"] }),
      makeTask({ id: "test", status: "todo", dependsOn: ["build"] }),
      makeTask({ id: "deploy", status: "todo", dependsOn: ["test", "missing-id"] }),
    ];

    const readiness = new Map(evaluateTaskReadiness(tasks).map((r) => [r.task.id, r]));
    expect(readiness.get("setup")?.state).toBe("completed");
    expect(readiness.get("build")?.state).toBe("ready");
    expect(readiness.get("build")?.unlocksCount).toBe(2); // test + deploy
    expect(readiness.get("test")?.state).toBe("blocked");
    expect(readiness.get("test")?.unmetDependencies).toEqual(["build"]);
    expect(readiness.get("deploy")?.state).toBe("blocked");
    expect(readiness.get("deploy")?.missingDependencies).toEqual(["missing-id"]);

    expect(getReadyTasks(tasks).map((t) => t.id)).toEqual(["build"]);
    expect(canStartTask("build", tasks).allowed).toBe(true);
    expect(canStartTask("test", tasks).allowed).toBe(false);
    expect(canStartTask("setup", tasks).allowed).toBe(false);
    expect(canStartTask("unknown", tasks).allowed).toBe(false);

    // Completing build unblocks test
    const updated = tasks.map((t) => (t.id === "build" ? { ...t, status: "done" as const } : t));
    expect(getReadyTasks(updated).map((t) => t.id)).toEqual(["test"]);
    expect(canStartTask("test", updated).allowed).toBe(true);
  });

  test("schedules ready queue deterministically by status, priority, due urgency, unlock impact, and tie-breakers", () => {
    const now = "2026-06-10";
    const tasks = [
      makeTask({
        id: "t-low-none",
        priority: "low",
        createdAt: "2026-06-01T00:00:00.000Z",
      }),
      makeTask({
        id: "t-high-overdue",
        priority: "high",
        dueDate: "2026-06-08",
        createdAt: "2026-06-05T00:00:00.000Z",
      }),
      makeTask({
        id: "t-med-wip",
        priority: "med",
        status: "in-progress",
        dueDate: "2026-06-10",
        createdAt: "2026-06-02T00:00:00.000Z",
      }),
      makeTask({
        id: "t-med-bottleneck",
        priority: "med",
        dueDate: "2026-06-12",
        createdAt: "2026-06-03T00:00:00.000Z",
      }),
      makeTask({
        id: "t-child-1",
        priority: "high",
        dependsOn: ["t-med-bottleneck"],
      }),
      makeTask({
        id: "t-child-2",
        priority: "high",
        dependsOn: ["t-child-1"],
      }),
      makeTask({
        id: "t-med-due-soon-plain",
        priority: "med",
        dueDate: "2026-06-12",
        createdAt: "2026-06-03T00:00:00.000Z",
      }),
      makeTask({
        id: "t-done",
        status: "done",
        priority: "high",
      }),
    ];

    const queue = scheduleTaskQueue(tasks, { now });
    expect(queue.validation.valid).toBe(true);
    expect(queue.completed.map((t) => t.id)).toEqual(["t-done"]);
    expect(queue.blocked.map((b) => b.task.id)).toEqual(["t-child-1", "t-child-2"]);

    // Order verification:
    // t-high-overdue: 300 (high) + 270 (2d overdue) = 570
    // t-med-wip: 200 (med) + 150 (in-progress) + 200 (due-today) = 550
    // t-med-bottleneck: 200 (med) + 135 (due-in 2d) + 50 (unlocks 2) = 385
    // t-med-due-soon-plain: 200 (med) + 135 (due-in 2d) = 335
    // t-low-none: 100 (low)
    expect(queue.ready.map((item) => item.task.id)).toEqual([
      "t-high-overdue",
      "t-med-wip",
      "t-med-bottleneck",
      "t-med-due-soon-plain",
      "t-low-none",
    ]);
    expect(queue.nextTask?.task.id).toBe("t-high-overdue");
    expect(queue.nextTask?.urgency).toBe("overdue");
    expect(queue.nextTask?.daysUntilDue).toBe(-2);

    // Excluding in-progress tasks and capping limit
    const todoOnly = scheduleTaskQueue(tasks, { now, includeInProgress: false, limit: 2 });
    expect(todoOnly.ready.map((item) => item.task.id)).toEqual([
      "t-high-overdue",
      "t-med-bottleneck",
    ]);
  });

  test("breaks equal-score ties deterministically by dueDate, createdAt, then id", () => {
    const tasks = [
      makeTask({ id: "task-b", priority: "med", createdAt: "2026-06-02T00:00:00.000Z" }),
      makeTask({ id: "task-a", priority: "med", createdAt: "2026-06-02T00:00:00.000Z" }),
      makeTask({ id: "task-earlier", priority: "med", createdAt: "2026-06-01T00:00:00.000Z" }),
    ];
    const queue = scheduleTaskQueue(tasks, { now: "2026-06-10" });
    expect(queue.ready.map((s) => s.task.id)).toEqual(["task-earlier", "task-a", "task-b"]);
  });
});

describe("task store dependency persistence and cycle guard", () => {
  let tempHome: string;
  let prevHome: string | undefined;

  beforeEach(() => {
    prevHome = process.env.MOLTUI_HOME;
    tempHome = mkdtempSync(join(tmpdir(), "moltui-sched-store-"));
    process.env.MOLTUI_HOME = tempHome;
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env.MOLTUI_HOME;
    else process.env.MOLTUI_HOME = prevHome;
    rmSync(tempHome, { recursive: true, force: true });
  });

  test("persists valid dependencies and rejects self-loops, missing refs, and cycles", () => {
    const a = createTask({
      title: "Design schema",
      description: "",
      priority: "high",
      status: "todo",
      dueDate: "2026-06-15",
      tags: ["core"],
    });
    const b = createTask({
      title: "Implement store",
      description: "",
      priority: "high",
      status: "todo",
      dueDate: "2026-06-16",
      tags: ["core"],
    });

    const okDep = setTaskDependencies(b.id, [a.id]);
    expect(okDep.ok).toBe(true);
    expect(getTask(b.id)?.dependsOn).toEqual([a.id]);

    // Self-dependency rejected
    const selfErr = setTaskDependencies(a.id, [a.id]);
    expect(selfErr.ok).toBe(false);
    if (!selfErr.ok) expect(selfErr.error).toContain("self-dependency");

    // Missing dependency rejected
    const missingErr = setTaskDependencies(a.id, ["non-existent-id"]);
    expect(missingErr.ok).toBe(false);
    if (!missingErr.ok) expect(missingErr.error).toContain("missing dependencies");

    // Cycle a -> b -> a rejected without mutating a
    const cycleErr = setTaskDependencies(a.id, [b.id]);
    expect(cycleErr.ok).toBe(false);
    if (!cycleErr.ok) expect(cycleErr.error).toContain("dependency cycle");
    expect(getTask(a.id)?.dependsOn).toBeUndefined();

    // Once a is marked done, b becomes ready
    updateTask(a.id, { status: "done" });
    const q = scheduleTaskQueue([getTask(a.id)!, getTask(b.id)!], { now: "2026-06-10" });
    expect(q.ready.map((item) => item.task.id)).toEqual([b.id]);
  });
});

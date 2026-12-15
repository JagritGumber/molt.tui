// Task storage - CRUD for tasks stored as JSON in ~/.moltui/tasks/

import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync } from "fs";
import { join } from "path";
import { atomicWriteJson, getConfigDir } from "../utils/config.ts";
import {
  canStartTask,
  evaluateTaskReadiness,
  getReadyTasks,
  scheduleTaskQueue,
  validateTaskDependencies,
  type CanStartResult,
  type DependencyValidationResult,
  type DueUrgency,
  type MissingDependency,
  type ReadinessState,
  type ScheduleOptions,
  type ScheduledQueue,
  type ScheduledTask,
  type TaskReadiness,
} from "./scheduler.ts";

export {
  canStartTask,
  evaluateTaskReadiness,
  getReadyTasks,
  scheduleTaskQueue,
  validateTaskDependencies,
  type CanStartResult,
  type DependencyValidationResult,
  type DueUrgency,
  type MissingDependency,
  type ReadinessState,
  type ScheduleOptions,
  type ScheduledQueue,
  type ScheduledTask,
  type TaskReadiness,
};

export type Priority = "low" | "med" | "high";
export type TaskStatus = "todo" | "in-progress" | "done";

export interface Task {
  id: string;
  title: string;
  description: string;
  priority: Priority;
  status: TaskStatus;
  dueDate: string; // ISO date string or empty
  tags: string[];
  dependsOn?: string[];
  createdAt: string;
  updatedAt: string;
}

const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

export function isValidTaskId(id: string): boolean {
  return SAFE_ID_RE.test(id) && !id.includes("..");
}

function resolveTasksDir(): string {
  return join(getConfigDir(), "tasks");
}

function ensureTasksDir(): string {
  const dir = resolveTasksDir();
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  return dir;
}

export function getTasksDir(): string {
  return ensureTasksDir();
}

function taskPath(id: string): string {
  return join(resolveTasksDir(), `${id}.json`);
}

function generateId(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 30) || "task";
  const rand = Math.random().toString(36).slice(2, 6);
  return `${slug}-${Date.now().toString(36)}-${rand}`;
}

const VALID_PRIORITIES = new Set<Priority>(["low", "med", "high"]);
const VALID_STATUSES = new Set<TaskStatus>(["todo", "in-progress", "done"]);

function normalizeTask(raw: unknown): Task | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.id !== "string" || !isValidTaskId(obj.id)) return null;
  if (typeof obj.title !== "string" || !obj.title.trim()) return null;
  const priority: Priority =
    typeof obj.priority === "string" && VALID_PRIORITIES.has(obj.priority as Priority)
      ? (obj.priority as Priority)
      : "med";
  const status: TaskStatus =
    typeof obj.status === "string" && VALID_STATUSES.has(obj.status as TaskStatus)
      ? (obj.status as TaskStatus)
      : "todo";
  const tags = Array.isArray(obj.tags)
    ? obj.tags.filter((t): t is string => typeof t === "string" && t.trim().length > 0)
    : [];
  const dependsOn = Array.isArray(obj.dependsOn)
    ? [
        ...new Set(
          obj.dependsOn
            .filter((d): d is string => typeof d === "string" && isValidTaskId(d.trim()))
            .map((d) => d.trim()),
        ),
      ]
    : undefined;
  const createdAt = typeof obj.createdAt === "string" ? obj.createdAt : "";
  const updatedAt = typeof obj.updatedAt === "string" ? obj.updatedAt : createdAt;
  return {
    id: obj.id,
    title: obj.title,
    description: typeof obj.description === "string" ? obj.description : "",
    priority,
    status,
    dueDate: typeof obj.dueDate === "string" ? obj.dueDate : "",
    tags,
    ...(dependsOn && dependsOn.length > 0 ? { dependsOn } : {}),
    createdAt,
    updatedAt,
  };
}

export function listTasks(): Task[] {
  const dir = ensureTasksDir();
  const files = readdirSync(dir).filter((f) => f.endsWith(".json"));
  const tasks: Task[] = [];
  for (const f of files) {
    try {
      const normalized = normalizeTask(JSON.parse(readFileSync(join(dir, f), "utf-8")));
      if (normalized) tasks.push(normalized);
    } catch {
      // Skip corrupt task file
    }
  }
  return tasks;
}

export function getTask(id: string): Task | null {
  if (!isValidTaskId(id)) return null;
  const p = taskPath(id);
  if (!existsSync(p)) return null;
  try {
    return normalizeTask(JSON.parse(readFileSync(p, "utf-8")));
  } catch {
    return null;
  }
}

export function createTask(data: Omit<Task, "id" | "createdAt" | "updatedAt">): Task {
  ensureTasksDir();
  const now = new Date().toISOString();
  let id = generateId(data.title);
  while (existsSync(taskPath(id))) {
    id = generateId(data.title);
  }
  const task: Task = { ...data, id, createdAt: now, updatedAt: now };
  atomicWriteJson(taskPath(task.id), task);
  return task;
}

export function updateTask(id: string, data: Partial<Task>): Task | null {
  if (!isValidTaskId(id)) return null;
  const task = getTask(id);
  if (!task) return null;
  const updated: Task = {
    ...task,
    ...data,
    id,
    createdAt: task.createdAt,
    updatedAt: new Date().toISOString(),
  };
  atomicWriteJson(taskPath(id), updated);
  return updated;
}

export function setTaskDependencies(
  id: string,
  dependsOn: readonly string[],
): { ok: true; task: Task } | { ok: false; error: string; validation?: DependencyValidationResult } {
  if (!isValidTaskId(id)) {
    return { ok: false, error: `Invalid task id: ${id}` };
  }
  const tasks = listTasks();
  const target = tasks.find((t) => t.id === id);
  if (!target) {
    return { ok: false, error: `Task not found: ${id}` };
  }
  const cleanDeps: string[] = [];
  const seen = new Set<string>();
  for (const dep of dependsOn) {
    const trimmed = dep.trim();
    if (!trimmed) continue;
    if (!isValidTaskId(trimmed)) {
      return { ok: false, error: `Invalid dependency task id: ${trimmed}` };
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      cleanDeps.push(trimmed);
    }
  }

  const candidateTasks = tasks.map((t) =>
    t.id === id ? { ...t, dependsOn: cleanDeps } : t,
  );
  const validation = validateTaskDependencies(candidateTasks);
  if (!validation.valid) {
    const reasons: string[] = [];
    if (validation.selfDependencies.length > 0) {
      reasons.push(`self-dependency on ${validation.selfDependencies.join(", ")}`);
    }
    if (validation.missingDependencies.length > 0) {
      reasons.push(
        `missing dependencies: ${validation.missingDependencies.map((m) => `${m.taskId}->${m.missingId}`).join(", ")}`,
      );
    }
    if (validation.cycles.length > 0) {
      reasons.push(`dependency cycle: ${validation.cycles.map((c) => c.join(" -> ")).join("; ")}`);
    }
    return { ok: false, error: reasons.join("; "), validation };
  }

  const updated = updateTask(id, { dependsOn: cleanDeps });
  if (!updated) {
    return { ok: false, error: `Failed to update task: ${id}` };
  }
  return { ok: true, task: updated };
}

export function deleteTask(id: string): boolean {
  if (!isValidTaskId(id)) return false;
  const p = taskPath(id);
  if (!existsSync(p)) return false;
  unlinkSync(p);
  return true;
}

export function cycleStatus(status: TaskStatus): TaskStatus {
  const order: TaskStatus[] = ["todo", "in-progress", "done"];
  const idx = order.indexOf(status);
  return order[(idx >= 0 ? idx + 1 : 0) % order.length]!;
}

export function cyclePriority(priority: Priority): Priority {
  const order: Priority[] = ["low", "med", "high"];
  const idx = order.indexOf(priority);
  return order[(idx >= 0 ? idx + 1 : 0) % order.length]!;
}

export function sortTasks(tasks: Task[]): Task[] {
  const statusOrder: Record<TaskStatus, number> = { "in-progress": 0, "todo": 1, "done": 2 };
  const prioOrder: Record<Priority, number> = { "high": 0, "med": 1, "low": 2 };
  return [...tasks].sort((a, b) => {
    const s = (statusOrder[a.status] ?? 99) - (statusOrder[b.status] ?? 99);
    if (s !== 0) return s;
    const p = (prioOrder[a.priority] ?? 99) - (prioOrder[b.priority] ?? 99);
    if (p !== 0) return p;
    return (b.createdAt ?? "").localeCompare(a.createdAt ?? "");
  });
}

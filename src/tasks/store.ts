// Task storage - CRUD for tasks stored as JSON in ~/.moltui/tasks/

import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, unlinkSync } from "fs";
import { join } from "path";
import { getConfigDir } from "../utils/config.ts";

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

export function listTasks(): Task[] {
  const dir = ensureTasksDir();
  const files = readdirSync(dir).filter((f) => f.endsWith(".json"));
  return files
    .map((f) => {
      try {
        return JSON.parse(readFileSync(join(dir, f), "utf-8")) as Task;
      } catch {
        return null;
      }
    })
    .filter(Boolean) as Task[];
}

export function getTask(id: string): Task | null {
  if (!isValidTaskId(id)) return null;
  const p = taskPath(id);
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, "utf-8")) as Task;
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
  writeFileSync(taskPath(task.id), JSON.stringify(task, null, 2));
  return task;
}

export function updateTask(id: string, data: Partial<Task>): Task | null {
  if (!isValidTaskId(id)) return null;
  const task = getTask(id);
  if (!task) return null;
  const updated = { ...task, ...data, id, updatedAt: new Date().toISOString() };
  writeFileSync(taskPath(id), JSON.stringify(updated, null, 2));
  return updated;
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
  return order[(order.indexOf(status) + 1) % order.length]!;
}

export function cyclePriority(priority: Priority): Priority {
  const order: Priority[] = ["low", "med", "high"];
  return order[(order.indexOf(priority) + 1) % order.length]!;
}

export function sortTasks(tasks: Task[]): Task[] {
  const statusOrder: Record<TaskStatus, number> = { "in-progress": 0, "todo": 1, "done": 2 };
  const prioOrder: Record<Priority, number> = { "high": 0, "med": 1, "low": 2 };
  return [...tasks].sort((a, b) => {
    const s = statusOrder[a.status] - statusOrder[b.status];
    if (s !== 0) return s;
    const p = prioOrder[a.priority] - prioOrder[b.priority];
    if (p !== 0) return p;
    return b.createdAt.localeCompare(a.createdAt);
  });
}

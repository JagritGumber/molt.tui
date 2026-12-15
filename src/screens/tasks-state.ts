// Pure command parser, date validation, filter cycling, and pagination helpers for the Tasks screen

import type { Priority, TaskStatus } from "../tasks/store.ts";

export type TaskFilter = TaskStatus | "all";

export const TASK_FILTER_ORDER: readonly TaskFilter[] = ["all", "todo", "in-progress", "done"];

export interface ParsedInlineTask {
  title: string;
  priority: Priority;
  dueDate: string;
  tags: string[];
}

export type ParsedTaskCommand =
  | { kind: "empty" }
  | { kind: "add"; task: ParsedInlineTask }
  | { kind: "status"; status: TaskStatus; targetIndex?: number }
  | { kind: "priority"; priority: Priority; targetIndex?: number }
  | { kind: "due"; rawDate: string; date: string }
  | { kind: "tag"; tags: string[] }
  | { kind: "untag"; tags: string[] }
  | { kind: "rename"; title: string }
  | { kind: "delete"; targetIndex?: number }
  | { kind: "clear-done" }
  | { kind: "filter"; filter: TaskFilter }
  | { kind: "goto"; targetIndex: number }
  | { kind: "help" }
  | { kind: "unknown"; raw: string };

export function isValidIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [yStr, mStr, dStr] = value.split("-");
  const y = Number(yStr);
  const m = Number(mStr);
  const d = Number(dStr);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    Number.isFinite(dt.getTime()) &&
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

export function parseTaskDate(input: string, now = new Date()): string {
  const lower = input.toLowerCase().trim();
  if (!lower) return "";

  const base = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  if (lower === "today") return base.toISOString().slice(0, 10);
  if (lower === "tomorrow" || lower === "tmr") {
    base.setUTCDate(base.getUTCDate() + 1);
    return base.toISOString().slice(0, 10);
  }
  if (lower === "next week" || lower === "nextweek") {
    base.setUTCDate(base.getUTCDate() + 7);
    return base.toISOString().slice(0, 10);
  }

  const relMatch = lower.match(/^\+(\d+)d$/);
  if (relMatch) {
    const days = parseInt(relMatch[1]!, 10);
    if (days >= 0 && days <= 3650) {
      base.setUTCDate(base.getUTCDate() + days);
      return base.toISOString().slice(0, 10);
    }
    return "";
  }

  if (isValidIsoDate(lower)) return lower;
  return "";
}

// Parse inline task: "fix login !high @work due tomorrow"
export function parseInlineTask(raw: string, now = new Date()): ParsedInlineTask {
  let priority: Priority = "med";
  let dueDate = "";
  const tags: string[] = [];
  const words: string[] = [];

  const parts = raw.trim().split(/\s+/).filter(Boolean);
  let i = 0;
  while (i < parts.length) {
    const w = parts[i]!;
    const lower = w.toLowerCase();
    if (lower === "!high" || lower === "!h") {
      priority = "high";
    } else if (lower === "!med" || lower === "!m") {
      priority = "med";
    } else if (lower === "!low" || lower === "!l") {
      priority = "low";
    } else if (w.startsWith("@")) {
      const cleanTag = w.slice(1).trim();
      if (cleanTag && !tags.includes(cleanTag)) tags.push(cleanTag);
    } else if (lower === "due" && i + 1 < parts.length) {
      i++;
      let dateStr = parts[i]!;
      if (dateStr.toLowerCase() === "next" && i + 1 < parts.length) {
        i++;
        dateStr += " " + parts[i]!;
      }
      const parsed = parseTaskDate(dateStr, now);
      if (parsed) dueDate = parsed;
    } else {
      words.push(w);
    }
    i++;
  }

  return { title: words.join(" ").trim(), priority, dueDate, tags };
}

export function parseTaskCommand(raw: string, now = new Date()): ParsedTaskCommand {
  const input = raw.trim();
  if (!input) return { kind: "empty" };

  const addMatch = input.match(/^(?:add|new|a)\s+(.+)$/i);
  if (addMatch) {
    return { kind: "add", task: parseInlineTask(addMatch[1]!, now) };
  }

  const doneMatch = input.match(/^(?:done|x|finish|complete)(?:\s+(\d+))?$/i);
  if (doneMatch) {
    return {
      kind: "status",
      status: "done",
      targetIndex: doneMatch[1] ? parseInt(doneMatch[1], 10) - 1 : undefined,
    };
  }

  const todoMatch = input.match(/^todo(?:\s+(\d+))?$/i);
  if (todoMatch) {
    return {
      kind: "status",
      status: "todo",
      targetIndex: todoMatch[1] ? parseInt(todoMatch[1], 10) - 1 : undefined,
    };
  }

  const wipMatch = input.match(/^(?:wip|start|active|begin|working)(?:\s+(\d+))?$/i);
  if (wipMatch) {
    return {
      kind: "status",
      status: "in-progress",
      targetIndex: wipMatch[1] ? parseInt(wipMatch[1], 10) - 1 : undefined,
    };
  }

  const prioMatch = input.match(/^(high|med|low|h|m|l)(?:\s+(\d+))?$/i);
  if (prioMatch) {
    const prioMap: Record<string, Priority> = {
      h: "high",
      high: "high",
      m: "med",
      med: "med",
      l: "low",
      low: "low",
    };
    return {
      kind: "priority",
      priority: prioMap[prioMatch[1]!.toLowerCase()]!,
      targetIndex: prioMatch[2] ? parseInt(prioMatch[2], 10) - 1 : undefined,
    };
  }

  const dueMatch = input.match(/^due\s+(.+)$/i);
  if (dueMatch) {
    const rawDate = dueMatch[1]!.trim();
    return { kind: "due", rawDate, date: parseTaskDate(rawDate, now) };
  }

  const tagMatch = input.match(/^tag\s+(.+)$/i);
  if (tagMatch) {
    const tags = tagMatch[1]!
      .split(",")
      .map((t) => t.trim().replace(/^#/, ""))
      .filter(Boolean);
    return { kind: "tag", tags };
  }

  const untagMatch = input.match(/^untag\s+(.+)$/i);
  if (untagMatch) {
    const tags = untagMatch[1]!
      .split(",")
      .map((t) => t.trim().replace(/^#/, ""))
      .filter(Boolean);
    return { kind: "untag", tags };
  }

  const renameMatch = input.match(/^(?:rename|title)\s+(.+)$/i);
  if (renameMatch) {
    return { kind: "rename", title: renameMatch[1]!.trim() };
  }

  const delMatch = input.match(/^(?:del|rm|delete|remove)(?:\s+(\d+))?$/i);
  if (delMatch) {
    return {
      kind: "delete",
      targetIndex: delMatch[1] ? parseInt(delMatch[1], 10) - 1 : undefined,
    };
  }

  if (/^clear\s+done$/i.test(input)) {
    return { kind: "clear-done" };
  }

  const filterMatch = input.match(/^(?:filter|show|view)\s+(all|todo|active|wip|done|in-progress)$/i);
  if (filterMatch) {
    const map: Record<string, TaskFilter> = {
      all: "all",
      todo: "todo",
      active: "in-progress",
      wip: "in-progress",
      "in-progress": "in-progress",
      done: "done",
    };
    return { kind: "filter", filter: map[filterMatch[1]!.toLowerCase()] || "all" };
  }

  if (/^\d+$/.test(input)) {
    return { kind: "goto", targetIndex: parseInt(input, 10) - 1 };
  }

  if (/^(?:help|h|\?)$/i.test(input)) {
    return { kind: "help" };
  }

  return { kind: "unknown", raw: input };
}

export function nextTaskFilter(current: TaskFilter, reverse = false): TaskFilter {
  const idx = TASK_FILTER_ORDER.indexOf(current);
  const delta = reverse ? -1 : 1;
  return TASK_FILTER_ORDER[(idx + delta + TASK_FILTER_ORDER.length) % TASK_FILTER_ORDER.length]!;
}

export function clampTaskSelection(index: number, count: number): number {
  if (count <= 0) return 0;
  return Math.max(0, Math.min(count - 1, index));
}

export function computeTaskScrollOffset(
  selectedIndex: number,
  currentOffset: number,
  maxVisible: number,
  total: number,
): number {
  const safeVisible = Math.max(1, maxVisible);
  if (total <= safeVisible) return 0;
  const safeSel = clampTaskSelection(selectedIndex, total);
  let offset = Math.max(0, Math.min(currentOffset, total - safeVisible));
  if (safeSel < offset) offset = safeSel;
  if (safeSel >= offset + safeVisible) offset = safeSel - safeVisible + 1;
  return offset;
}

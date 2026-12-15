#!/usr/bin/env bun
// CLI for external tools (Claude Code, scripts) to manage Molt.tui tasks
// Usage:
//   bun run src/task-cli.ts add "Fix login bug" --priority high --tag backend
//   bun run src/task-cli.ts done [task-id]
//   bun run src/task-cli.ts wip [task-id]
//   bun run src/task-cli.ts list [--status todo|in-progress|done] [--json]
//   bun run src/task-cli.ts update <task-id> --status done --title "New title"
//   bun run src/task-cli.ts delete <task-id>

import {
  createTask,
  updateTask,
  deleteTask,
  listTasks,
  sortTasks,
  type Priority,
  type TaskStatus,
} from "./tasks/store.ts";
import { ensureDirs } from "./utils/config.ts";

ensureDirs();

const VALUE_FLAGS = new Set(["priority", "tag", "due", "description", "status", "title"]);
const BOOL_FLAGS = new Set(["json"]);
const VALID_PRIORITIES = new Set<Priority>(["low", "med", "high"]);
const VALID_STATUSES = new Set<TaskStatus>(["todo", "in-progress", "done"]);

const USAGE = `molt-tasks - CLI for Molt.tui task management

Commands:
  add <title>                Create a task
    --priority <low|med|high>
    --tag <tag>              (repeatable)
    --due <YYYY-MM-DD>
    --description <text>

  done [id]                  Mark task done (latest in-progress if no id)
  wip [id]                   Mark task in-progress (latest todo if no id)
  todo [id]                  Mark task todo

  list                       List all tasks
    --status <todo|in-progress|done>
    --json                   Output as JSON

  update <id>                Update a task
    --title <text>
    --status <todo|in-progress|done>
    --priority <low|med|high>
    --tag <tag>              (repeatable)
    --due <YYYY-MM-DD>
    --description <text>

  delete <id>                Delete a task`;

function isValidDueDate(value: string): boolean {
  const m = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

interface ParsedArgs {
  positional: string[];
  values: Map<string, string[]>;
  booleans: Set<string>;
}

function parseCommandArgs(raw: string[]): ParsedArgs {
  const positional: string[] = [];
  const values = new Map<string, string[]>();
  const booleans = new Set<string>();

  for (let i = 0; i < raw.length; i++) {
    const token = raw[i]!;
    if (!token.startsWith("--")) {
      positional.push(token);
      continue;
    }

    const flag = token.slice(2);
    if (BOOL_FLAGS.has(flag)) {
      booleans.add(flag);
      continue;
    }

    if (!VALUE_FLAGS.has(flag)) {
      console.error(`Unknown flag: --${flag}`);
      process.exit(1);
    }

    const next = raw[i + 1];
    if (next === undefined || next.startsWith("--")) {
      console.error(`Flag --${flag} requires a value`);
      process.exit(1);
    }

    const list = values.get(flag) ?? [];
    list.push(next);
    values.set(flag, list);
    i++;
  }

  return { positional, values, booleans };
}

function firstFlag(parsed: ParsedArgs, name: string): string | undefined {
  const vals = parsed.values.get(name);
  return vals?.[vals.length - 1];
}

const args = process.argv.slice(2);
const cmd = args[0];

if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
  console.log(USAGE);
  process.exit(0);
}

const parsed = parseCommandArgs(args.slice(1));

if (cmd === "add") {
  const title = parsed.positional[0]?.trim();
  if (!title) {
    console.error("Usage: add <title>");
    process.exit(1);
  }
  const prioRaw = firstFlag(parsed, "priority") ?? "med";
  if (!VALID_PRIORITIES.has(prioRaw as Priority)) {
    console.error(`Invalid priority: ${prioRaw}. Use: low, med, high`);
    process.exit(1);
  }
  const due = firstFlag(parsed, "due") ?? "";
  if (due && !isValidDueDate(due)) {
    console.error(`Invalid due date: ${due}. Use valid YYYY-MM-DD`);
    process.exit(1);
  }
  const tags = parsed.values.get("tag") ?? [];
  const desc = firstFlag(parsed, "description") ?? "";

  const task = createTask({
    title,
    description: desc,
    priority: prioRaw as Priority,
    status: "todo",
    dueDate: due,
    tags,
  });
  console.log(`✓ Created: ${task.title} (${task.id})`);
}

else if (cmd === "done" || cmd === "wip" || cmd === "todo") {
  const statusMap: Record<string, TaskStatus> = { done: "done", wip: "in-progress", todo: "todo" };
  const newStatus = statusMap[cmd]!;
  let id = parsed.positional[0];

  if (!id) {
    const tasks = sortTasks(listTasks());
    const target = cmd === "done"
      ? tasks.find((t) => t.status === "in-progress") || tasks.find((t) => t.status === "todo")
      : cmd === "wip"
        ? tasks.find((t) => t.status === "todo")
        : tasks.find((t) => t.status === "in-progress") || tasks.find((t) => t.status === "done");
    if (!target) {
      console.error("No matching task found");
      process.exit(1);
    }
    id = target.id;
  }

  const updated = updateTask(id, { status: newStatus });
  if (updated) {
    console.log(`✓ ${updated.title} -> ${newStatus}`);
  } else {
    console.error(`Task not found: ${id}`);
    process.exit(1);
  }
}

else if (cmd === "list") {
  const statusRaw = firstFlag(parsed, "status");
  if (statusRaw && !VALID_STATUSES.has(statusRaw as TaskStatus)) {
    console.error(`Invalid status: ${statusRaw}. Use: todo, in-progress, done`);
    process.exit(1);
  }
  const statusFilter = statusRaw as TaskStatus | undefined;
  const asJson = parsed.booleans.has("json");
  let tasks = sortTasks(listTasks());
  if (statusFilter) tasks = tasks.filter((t) => t.status === statusFilter);

  if (asJson) {
    console.log(JSON.stringify(tasks, null, 2));
  } else {
    if (tasks.length === 0) {
      console.log("No tasks.");
      process.exit(0);
    }
    const icons: Record<TaskStatus, string> = { todo: "○", "in-progress": "◑", done: "●" };
    for (const t of tasks) {
      const due = t.dueDate ? ` due:${t.dueDate}` : "";
      const tags = t.tags.length ? ` [${t.tags.join(",")}]` : "";
      console.log(`${icons[t.status]} ${t.priority.padEnd(4)} ${t.title}${due}${tags}  (${t.id})`);
    }
  }
}

else if (cmd === "update") {
  const id = parsed.positional[0];
  if (!id) {
    console.error("Usage: update <id> --field value");
    process.exit(1);
  }
  const data: Partial<{
    title: string;
    description: string;
    status: TaskStatus;
    priority: Priority;
    dueDate: string;
    tags: string[];
  }> = {};

  const title = firstFlag(parsed, "title");
  if (title !== undefined) data.title = title;

  const description = firstFlag(parsed, "description");
  if (description !== undefined) data.description = description;

  const statusRaw = firstFlag(parsed, "status");
  if (statusRaw !== undefined) {
    if (!VALID_STATUSES.has(statusRaw as TaskStatus)) {
      console.error(`Invalid status: ${statusRaw}. Use: todo, in-progress, done`);
      process.exit(1);
    }
    data.status = statusRaw as TaskStatus;
  }

  const priorityRaw = firstFlag(parsed, "priority");
  if (priorityRaw !== undefined) {
    if (!VALID_PRIORITIES.has(priorityRaw as Priority)) {
      console.error(`Invalid priority: ${priorityRaw}. Use: low, med, high`);
      process.exit(1);
    }
    data.priority = priorityRaw as Priority;
  }

  const due = firstFlag(parsed, "due");
  if (due !== undefined) {
    if (due !== "" && !isValidDueDate(due)) {
      console.error(`Invalid due date: ${due}. Use valid YYYY-MM-DD`);
      process.exit(1);
    }
    data.dueDate = due;
  }

  const tags = parsed.values.get("tag");
  if (tags) data.tags = tags;

  if (Object.keys(data).length === 0) {
    console.error("No fields provided to update. Specify at least one flag (e.g. --status, --title, --priority).");
    process.exit(1);
  }

  const updated = updateTask(id, data);
  if (updated) {
    console.log(`✓ Updated: ${updated.title}`);
  } else {
    console.error(`Task not found: ${id}`);
    process.exit(1);
  }
}

else if (cmd === "delete") {
  const id = parsed.positional[0];
  if (!id) {
    console.error("Usage: delete <id>");
    process.exit(1);
  }
  if (deleteTask(id)) {
    console.log(`✓ Deleted task: ${id}`);
  } else {
    console.error(`Task not found: ${id}`);
    process.exit(1);
  }
}

else {
  console.error(`Unknown command: ${cmd}. Run with --help for usage.`);
  process.exit(1);
}

// Tasks screen - task planner with command bar, shortcuts, and full CRUD

import { app, type Screen } from "../tui/app.ts";
import { cursor, fg, bg, style, write, getTermSize, fitWidth, visibleLength } from "../tui/ansi.ts";
import { drawHR, drawTextInput, drawDialog } from "../tui/components.ts";
import {
  listTasks, createTask, updateTask, deleteTask,
  cycleStatus, cyclePriority, sortTasks, getTasksDir,
  type Task, type Priority, type TaskStatus,
} from "../tasks/store.ts";
import { watch, type FSWatcher } from "fs";
import type { KeyEvent } from "../tui/input.ts";
import {
  clampTaskSelection,
  computeTaskScrollOffset,
  isValidIsoDate,
  nextTaskFilter,
  parseTaskCommand,
  type TaskFilter,
} from "./tasks-state.ts";

type Mode = "list" | "create" | "edit" | "confirm-delete" | "command";

let mode: Mode = "list";
let tasks: Task[] = [];
let selectedIndex = 0;
let scrollOffset = 0;

// ── Command bar ──
let cmdInput = "";
let cmdHistory: string[] = [];
let cmdHistoryIdx = -1;

// ── Create/Edit form ──
interface FormField { key: string; label: string; value: string }
let formFields: FormField[] = [];
let formFocus = 0;
let editingTaskId = "";

// ── Filter ──
let filterStatus: TaskFilter = "all";

function reload() {
  let all = sortTasks(listTasks());
  if (filterStatus !== "all") all = all.filter((t) => t.status === filterStatus);
  tasks = all;
  selectedIndex = clampTaskSelection(selectedIndex, tasks.length);
  if (tasks.length === 0) scrollOffset = 0;
}

function resetForm(task?: Task) {
  formFields = [
    { key: "title", label: "Title", value: task?.title || "" },
    { key: "description", label: "Description", value: task?.description || "" },
    { key: "priority", label: "Priority (low/med/high)", value: task?.priority || "med" },
    { key: "dueDate", label: "Due Date (YYYY-MM-DD)", value: task?.dueDate || "" },
    { key: "tags", label: "Tags (comma-sep)", value: task?.tags.join(", ") || "" },
  ];
  formFocus = 0;
}

// ── Rendering helpers ──

const STATUS_ICON: Record<TaskStatus, string> = {
  "todo": `${fg.gray}○${style.reset}`,
  "in-progress": `${fg.brightYellow}◑${style.reset}`,
  "done": `${fg.brightGreen}●${style.reset}`,
};

const PRIO_BADGE: Record<Priority, string> = {
  "high": `${fg.brightRed}▲${style.reset}`,
  "med": `${fg.brightYellow}■${style.reset}`,
  "low": `${fg.gray}▽${style.reset}`,
};

function renderList() {
  const { rows, cols } = getTermSize();
  const w = Math.max(10, Math.min(80, cols - 4));
  const cmdBarHeight = mode === "command" ? 3 : 0;
  const maxVisible = Math.max(1, rows - 8 - cmdBarHeight);

  cursor.to(3, 3);
  write(`${fg.brightCyan}${style.bold}Tasks${style.reset}`);

  // Filter tabs
  cursor.to(3, 12);
  const filters: { label: string; val: TaskStatus | "all" }[] = [
    { label: "All", val: "all" },
    { label: "Todo", val: "todo" },
    { label: "Active", val: "in-progress" },
    { label: "Done", val: "done" },
  ];
  write(filters.map((f) => {
    const active = filterStatus === f.val;
    return active
      ? `${fg.brightCyan}${style.bold}[${f.label}]${style.reset}`
      : `${fg.gray}[${f.label}]${style.reset}`;
  }).join(" "));

  drawHR(4, 3, w);

  if (tasks.length === 0) {
    cursor.to(6, 5);
    write(`${fg.gray}No tasks. Press ${fg.brightCyan}: ${fg.gray}and type ${fg.brightCyan}add Buy milk${fg.gray} or press ${fg.brightCyan}n${fg.gray}.${style.reset}`);
    return;
  }

  // Scroll
  scrollOffset = computeTaskScrollOffset(selectedIndex, scrollOffset, maxVisible, tasks.length);

  for (let i = 0; i < maxVisible; i++) {
    const idx = scrollOffset + i;
    cursor.to(5 + i, 3);

    if (idx >= tasks.length) {
      write(" ".repeat(w));
      continue;
    }

    const task = tasks[idx]!;
    const isSelected = idx === selectedIndex;
    const num = `${fg.gray}${(idx + 1).toString().padStart(2)}${style.reset}`;
    const pointer = isSelected ? `${fg.brightCyan}❯` : " ";
    const icon = STATUS_ICON[task.status];
    const prio = PRIO_BADGE[task.priority];
    const titleColor = task.status === "done" ? `${fg.gray}${style.strikethrough}` : isSelected ? `${fg.brightWhite}${style.bold}` : `${fg.white}`;
    const title = `${titleColor}${task.title}${style.reset}`;

    let due = "";
    if (task.dueDate) {
      const today = new Date().toISOString().slice(0, 10);
      const isOverdue = task.dueDate < today && task.status !== "done";
      due = isOverdue
        ? ` ${fg.brightRed}⏰${task.dueDate}${style.reset}`
        : ` ${fg.gray}${task.dueDate}${style.reset}`;
    }

    const tags = task.tags.length > 0 ? ` ${fg.gray}${task.tags.map((t) => `#${t}`).join(" ")}${style.reset}` : "";

    write(fitWidth(`${num}${pointer}${icon} ${prio} ${title}${due}${tags}`, w));
  }

  // Count summary
  const allTasks = sortTasks(listTasks());
  const todoCount = allTasks.filter((t) => t.status === "todo").length;
  const activeCount = allTasks.filter((t) => t.status === "in-progress").length;
  const doneCount = allTasks.filter((t) => t.status === "done").length;

  cursor.to(rows - 2 - cmdBarHeight, 3);
  write(`${fg.gray}${todoCount} todo  ${fg.brightYellow}${activeCount} active${fg.gray}  ${fg.brightGreen}${doneCount} done${fg.gray}  │  ${allTasks.length} total${style.reset}`);

  // Command bar
  if (mode === "command") {
    renderCommandBar(rows, cols);
  }
}

function renderCommandBar(rows: number, cols: number) {
  const w = Math.max(10, Math.min(80, cols - 4));
  const barRow = Math.max(5, rows - 3);

  cursor.to(barRow, 3);
  write(`${bg.rgb(30, 30, 50)}${fg.brightCyan}:${fg.brightWhite}${fitWidth(cmdInput, w - 2)}${style.reset}`);

  cursor.to(barRow + 1, 3);
  write(`${fg.gray}${fitWidth("add <title> • done/wip/todo • high/med/low • due <date> • tag <t> • clear done • help", w)}${style.reset}`);
}

function renderForm(title: string) {
  const { cols } = getTermSize();
  const w = Math.max(10, Math.min(65, cols - 6));

  cursor.to(3, 3);
  write(`${fg.brightCyan}${style.bold}${title}${style.reset}`);
  drawHR(4, 3, w);

  formFields.forEach((field, i) => {
    drawTextInput(6 + i * 2, 3, w, field.value, field.label, i === formFocus);
  });

  const submitRow = 6 + formFields.length * 2 + 1;
  cursor.to(submitRow, 3);
  write(`${fg.gray}Press ${fg.brightCyan}Enter${fg.gray} to save • ${fg.brightCyan}Esc${fg.gray} to cancel${style.reset}`);
}

function renderConfirmDelete() {
  const task = tasks[selectedIndex];
  if (!task) return;
  drawDialog("Delete Task", `Delete "${task.title}"?`, ["y = yes", "n = no"]);
}

// ── Command execution ──

function executeCommand(raw: string) {
  const input = raw.trim();
  if (!input) return;

  cmdHistory.unshift(input);
  if (cmdHistory.length > 50) cmdHistory.pop();

  const cmd = parseTaskCommand(input);
  switch (cmd.kind) {
    case "empty":
      return;
    case "add": {
      if (!cmd.task.title) {
        app.flash("Task title is required");
        return;
      }
      createTask({
        title: cmd.task.title,
        description: "",
        priority: cmd.task.priority,
        status: "todo",
        dueDate: cmd.task.dueDate,
        tags: cmd.task.tags,
      });
      app.flash(`+ ${cmd.task.title}`);
      reload();
      return;
    }
    case "status": {
      const idx = cmd.targetIndex ?? selectedIndex;
      const task = tasks[idx];
      if (!task) {
        app.flash("Task index out of range");
        return;
      }
      updateTask(task.id, { status: cmd.status });
      const icon = cmd.status === "done" ? "✓" : cmd.status === "in-progress" ? "◑" : "○";
      app.flash(`${icon} ${task.title}`);
      reload();
      return;
    }
    case "priority": {
      const idx = cmd.targetIndex ?? selectedIndex;
      const task = tasks[idx];
      if (!task) {
        app.flash("Task index out of range");
        return;
      }
      updateTask(task.id, { priority: cmd.priority });
      app.flash(`${task.title} -> ${cmd.priority}`);
      reload();
      return;
    }
    case "due": {
      const task = tasks[selectedIndex];
      if (!cmd.date) {
        app.flash("Bad date. Use: today, tomorrow, +3d, 2026-03-25");
        return;
      }
      if (task) {
        updateTask(task.id, { dueDate: cmd.date });
        app.flash(`${task.title} due ${cmd.date}`);
        reload();
      }
      return;
    }
    case "tag": {
      const task = tasks[selectedIndex];
      if (task && cmd.tags.length > 0) {
        const merged = [...new Set([...task.tags, ...cmd.tags])];
        updateTask(task.id, { tags: merged });
        app.flash(`${task.title} +${cmd.tags.join(" +")}`);
        reload();
      }
      return;
    }
    case "untag": {
      const task = tasks[selectedIndex];
      if (task && cmd.tags.length > 0) {
        const filtered = task.tags.filter((t) => !cmd.tags.includes(t));
        updateTask(task.id, { tags: filtered });
        app.flash(`${task.title} -${cmd.tags.join(" -")}`);
        reload();
      }
      return;
    }
    case "rename": {
      const task = tasks[selectedIndex];
      if (task && cmd.title) {
        updateTask(task.id, { title: cmd.title });
        app.flash(`Renamed -> ${cmd.title}`);
        reload();
      }
      return;
    }
    case "delete": {
      const idx = cmd.targetIndex ?? selectedIndex;
      const task = tasks[idx];
      if (!task) {
        app.flash("Task index out of range");
        return;
      }
      deleteTask(task.id);
      app.flash(`Deleted "${task.title}"`);
      reload();
      return;
    }
    case "clear-done": {
      const done = listTasks().filter((t) => t.status === "done");
      done.forEach((t) => deleteTask(t.id));
      app.flash(`Cleared ${done.length} done tasks`);
      reload();
      return;
    }
    case "filter": {
      filterStatus = cmd.filter;
      reload();
      app.flash(`Filter: ${filterStatus}`);
      return;
    }
    case "goto": {
      if (cmd.targetIndex >= 0 && cmd.targetIndex < tasks.length) {
        selectedIndex = cmd.targetIndex;
        app.requestRender();
      } else {
        app.flash("Task index out of range");
      }
      return;
    }
    case "help": {
      app.flash("add <t> • done/wip/todo [n] • high/med/low • due <d> • tag/untag • del • clear done • filter • rename");
      return;
    }
    case "unknown": {
      app.flash(`Unknown: "${cmd.raw}" (type help for commands)`);
      return;
    }
  }
}

// ── Key handlers ──

function handleListKey(key: KeyEvent) {
  const pageSize = Math.max(1, getTermSize().rows - 8);
  if (key.name === "up" || key.name === "k") {
    selectedIndex = clampTaskSelection(selectedIndex - 1, tasks.length);
    app.requestRender();
  } else if (key.name === "down" || key.name === "j") {
    selectedIndex = clampTaskSelection(selectedIndex + 1, tasks.length);
    app.requestRender();
  } else if (key.name === "pageup") {
    selectedIndex = clampTaskSelection(selectedIndex - pageSize, tasks.length);
    app.requestRender();
  } else if (key.name === "pagedown") {
    selectedIndex = clampTaskSelection(selectedIndex + pageSize, tasks.length);
    app.requestRender();
  } else if (key.name === ":" || key.name === "/") {
    mode = "command";
    cmdInput = "";
    cmdHistoryIdx = -1;
    app.requestRender();
  } else if (key.name === "n") {
    mode = "create";
    resetForm();
    app.requestRender();
  } else if (key.name === " ") {
    // Space = quick toggle status
    const task = tasks[selectedIndex];
    if (task) {
      updateTask(task.id, { status: cycleStatus(task.status) });
      reload();
      app.requestRender();
    }
  } else if (key.name === "x") {
    // x = mark done immediately
    const task = tasks[selectedIndex];
    if (task) {
      updateTask(task.id, { status: task.status === "done" ? "todo" : "done" });
      reload();
      app.requestRender();
    }
  } else if (key.name === "return") {
    const task = tasks[selectedIndex];
    if (task) {
      updateTask(task.id, { status: cycleStatus(task.status) });
      reload();
      app.requestRender();
    }
  } else if (key.name === "p") {
    const task = tasks[selectedIndex];
    if (task) {
      updateTask(task.id, { priority: cyclePriority(task.priority) });
      reload();
      app.requestRender();
    }
  } else if (key.name === "e") {
    const task = tasks[selectedIndex];
    if (task) {
      mode = "edit";
      editingTaskId = task.id;
      resetForm(task);
      app.requestRender();
    }
  } else if (key.name === "d" || key.name === "delete") {
    if (tasks.length > 0) {
      mode = "confirm-delete";
      app.requestRender();
    }
  } else if (key.name === "tab") {
    filterStatus = nextTaskFilter(filterStatus, key.shift);
    reload();
    app.requestRender();
  } else if (key.name === "g" || key.name === "home") {
    selectedIndex = 0;
    app.requestRender();
  } else if (key.name === "G" || key.name === "end") {
    selectedIndex = clampTaskSelection(tasks.length - 1, tasks.length);
    app.requestRender();
  }
}

function handleCommandKey(key: KeyEvent) {
  if (key.name === "return") {
    executeCommand(cmdInput);
    mode = "list";
    app.requestRender();
  } else if (key.name === "backspace") {
    if (cmdInput.length === 0) {
      mode = "list";
    } else {
      cmdInput = cmdInput.slice(0, -1);
    }
    app.requestRender();
  } else if (key.name === "up") {
    // History navigation
    if (cmdHistory.length > 0 && cmdHistoryIdx < cmdHistory.length - 1) {
      cmdHistoryIdx++;
      cmdInput = cmdHistory[cmdHistoryIdx]!;
      app.requestRender();
    }
  } else if (key.name === "down") {
    if (cmdHistoryIdx > 0) {
      cmdHistoryIdx--;
      cmdInput = cmdHistory[cmdHistoryIdx]!;
    } else {
      cmdHistoryIdx = -1;
      cmdInput = "";
    }
    app.requestRender();
  } else if (!key.ctrl && key.name.length === 1) {
    cmdInput += key.name;
    app.requestRender();
  }
}

function handleFormKey(key: KeyEvent) {
  const field = formFields[formFocus]!;

  if (key.name === "tab" && !key.shift || key.name === "down") {
    formFocus = Math.min(formFields.length - 1, formFocus + 1);
    app.requestRender();
  } else if (key.name === "tab" && key.shift || key.name === "up") {
    formFocus = Math.max(0, formFocus - 1);
    app.requestRender();
  } else if (key.name === "backspace") {
    field.value = field.value.slice(0, -1);
    app.requestRender();
  } else if (key.name === "return") {
    const title = formFields.find((f) => f.key === "title")!.value.trim();
    if (!title) { app.flash("Title is required!"); return; }

    const description = formFields.find((f) => f.key === "description")!.value.trim();
    const priorityRaw = formFields.find((f) => f.key === "priority")!.value.trim().toLowerCase();
    const priority: Priority = (["low", "med", "high"].includes(priorityRaw) ? priorityRaw : "med") as Priority;
    const dueDate = formFields.find((f) => f.key === "dueDate")!.value.trim();
    if (dueDate && !isValidIsoDate(dueDate)) {
      app.flash("Due date must be a valid YYYY-MM-DD date!");
      return;
    }
    const tags = formFields.find((f) => f.key === "tags")!.value.split(",").map((s) => s.trim()).filter(Boolean);

    if (mode === "create") {
      createTask({ title, description, priority, status: "todo", dueDate, tags });
      app.flash(`+ ${title}`);
    } else if (mode === "edit") {
      updateTask(editingTaskId, { title, description, priority, dueDate, tags });
      app.flash(`✓ ${title} updated`);
    }

    mode = "list";
    reload();
    app.requestRender();
  } else if (!key.ctrl && key.name.length === 1) {
    field.value += key.name;
    app.requestRender();
  }
}

function handleDeleteKey(key: KeyEvent) {
  if (key.name === "y") {
    const task = tasks[selectedIndex];
    if (task) {
      deleteTask(task.id);
      app.flash(`Deleted "${task.title}"`);
      reload();
    }
    mode = "list";
    app.requestRender();
  } else {
    mode = "list";
    app.requestRender();
  }
}

// ── Screen export ──

let fileWatcher: FSWatcher | null = null;

export const tasksScreen: Screen = {
  name: "tasks",
  statusHint: ": command bar • space toggle • x done • n new • p priority • tab filter • esc back • q quit",
  get handlesTextInput() { return mode !== "list"; },

  onEnter() {
    mode = "list";
    reload();

    // Watch tasks dir for external changes (e.g. from Claude Code instances)
    try {
      const dir = getTasksDir();
      fileWatcher = watch(dir, { persistent: false }, (event, filename) => {
        if (filename?.endsWith(".json") && mode === "list") {
          reload();
          app.requestRender();
        }
      });
    } catch {
      // fs.watch may not work on all platforms (e.g. some WSL mounts)
    }
  },

  onLeave() {
    if (fileWatcher) {
      fileWatcher.close();
      fileWatcher = null;
    }
  },

  render() {
    switch (mode) {
      case "list":
      case "command": renderList(); break;
      case "create": renderForm("New Task"); break;
      case "edit": renderForm("Edit Task"); break;
      case "confirm-delete": renderList(); renderConfirmDelete(); break;
    }
  },

  onKey(key: KeyEvent) {
    // Global escape — always go back regardless of mode
    if (key.name === "escape") {
      if (mode === "list") {
        app.back();
      } else {
        mode = "list";
        app.requestRender();
      }
      return;
    }

    switch (mode) {
      case "list": handleListKey(key); break;
      case "command": handleCommandKey(key); break;
      case "create":
      case "edit": handleFormKey(key); break;
      case "confirm-delete": handleDeleteKey(key); break;
    }
  },
};

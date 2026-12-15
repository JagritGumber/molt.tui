import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { getConfigDir, loadConfig, saveConfig } from "../src/utils/config.ts";
import {
  createTask,
  getTask,
  listTasks,
  updateTask,
  deleteTask,
  cycleStatus,
  cyclePriority,
  sortTasks,
  type Task,
} from "../src/tasks/store.ts";
import {
  createAgent,
  getAgent,
  listAgents,
  updateAgent,
  deleteAgent,
} from "../src/agents/personality.ts";
import {
  addLearning,
  getLearnings,
  removeLearning,
  buildLearningPrompt,
} from "../src/agents/learnings.ts";

let tempHome: string;
let prevMoltuiHome: string | undefined;

beforeEach(() => {
  prevMoltuiHome = process.env.MOLTUI_HOME;
  tempHome = mkdtempSync(join(tmpdir(), "moltui-storage-test-"));
  process.env.MOLTUI_HOME = tempHome;
});

afterEach(() => {
  if (prevMoltuiHome === undefined) {
    delete process.env.MOLTUI_HOME;
  } else {
    process.env.MOLTUI_HOME = prevMoltuiHome;
  }
  rmSync(tempHome, { recursive: true, force: true });
});

describe("config storage", () => {
  test("respects MOLTUI_HOME and writes defaults on first load", () => {
    expect(getConfigDir()).toBe(tempHome);
    const cfg = loadConfig();
    expect(cfg.zaiModel).toBe("GLM-4.7-FlashX");
    expect(cfg.dataDir).toBe(tempHome);
    expect(cfg.zaiApiKey).toBe("");
  });

  test("persists updates and merges missing fields from partial configs", () => {
    const cfg = loadConfig();
    cfg.zaiApiKey = "secret-key";
    saveConfig(cfg);
    expect(loadConfig().zaiApiKey).toBe("secret-key");

    writeFileSync(join(tempHome, "config.json"), JSON.stringify({ zaiApiKey: "only-key" }));
    const merged = loadConfig();
    expect(merged.zaiApiKey).toBe("only-key");
    expect(merged.zaiModel).toBe("GLM-4.7-FlashX");
    expect(merged.moltbookApiKey).toBe("");
  });

  test("recovers gracefully from corrupted config JSON", () => {
    loadConfig();
    writeFileSync(join(tempHome, "config.json"), "{broken json");
    const recovered = loadConfig();
    expect(recovered.zaiModel).toBe("GLM-4.7-FlashX");
    expect(recovered.zaiApiKey).toBe("");
  });

  test("falls back to typed defaults when config fields have invalid types", () => {
    loadConfig();
    writeFileSync(
      join(tempHome, "config.json"),
      JSON.stringify({ zaiApiKey: 42, zaiModel: "   ", moltbookApiKey: null, dataDir: "" }),
    );
    const cfg = loadConfig();
    expect(cfg.zaiApiKey).toBe("");
    expect(cfg.zaiModel).toBe("GLM-4.7-FlashX");
    expect(cfg.moltbookApiKey).toBe("");
    expect(cfg.dataDir).toBe(tempHome);
  });
});

describe("task store", () => {
  test("creates, reads, updates, lists, and deletes tasks", () => {
    const created = createTask({
      title: "Ship revival commits",
      description: "Clean atomic commits",
      priority: "high",
      status: "todo",
      dueDate: "2026-12-20",
      tags: ["revival"],
    });

    expect(getTask(created.id)?.title).toBe("Ship revival commits");
    expect(listTasks()).toHaveLength(1);

    const updated = updateTask(created.id, { status: "in-progress" });
    expect(updated?.status).toBe("in-progress");
    expect(getTask(created.id)?.status).toBe("in-progress");

    expect(deleteTask(created.id)).toBe(true);
    expect(deleteTask(created.id)).toBe(false);
    expect(listTasks()).toHaveLength(0);
  });

  test("generates unique valid IDs for duplicate and symbol-only titles", () => {
    const a = createTask({
      title: "Same title",
      description: "",
      priority: "med",
      status: "todo",
      dueDate: "",
      tags: [],
    });
    const b = createTask({
      title: "Same title",
      description: "",
      priority: "med",
      status: "todo",
      dueDate: "",
      tags: [],
    });
    const symbols = createTask({
      title: "!!!???",
      description: "",
      priority: "low",
      status: "todo",
      dueDate: "",
      tags: [],
    });

    expect(a.id).not.toBe(b.id);
    expect(symbols.id.startsWith("task-")).toBe(true);
    expect(listTasks()).toHaveLength(3);
  });

  test("rejects path traversal IDs", () => {
    expect(getTask("../config")).toBeNull();
    expect(updateTask("../config", { title: "hacked" })).toBeNull();
    expect(deleteTask("../config")).toBe(false);
    expect(getTask("nested/path")).toBeNull();
  });

  test("cycles statuses, priorities, and sorts deterministically", () => {
    expect(cycleStatus("todo")).toBe("in-progress");
    expect(cycleStatus("in-progress")).toBe("done");
    expect(cycleStatus("done")).toBe("todo");

    expect(cyclePriority("low")).toBe("med");
    expect(cyclePriority("med")).toBe("high");
    expect(cyclePriority("high")).toBe("low");

    const base: Omit<Task, "id" | "status" | "priority" | "createdAt"> = {
      title: "t",
      description: "",
      dueDate: "",
      tags: [],
      updatedAt: "2026-01-01T00:00:00.000Z",
    };

    const sorted = sortTasks([
      { ...base, id: "done-high", status: "done", priority: "high", createdAt: "2026-01-03T00:00:00.000Z" },
      { ...base, id: "todo-low", status: "todo", priority: "low", createdAt: "2026-01-03T00:00:00.000Z" },
      { ...base, id: "wip-med", status: "in-progress", priority: "med", createdAt: "2026-01-01T00:00:00.000Z" },
      { ...base, id: "todo-high-old", status: "todo", priority: "high", createdAt: "2026-01-01T00:00:00.000Z" },
      { ...base, id: "todo-high-new", status: "todo", priority: "high", createdAt: "2026-01-02T00:00:00.000Z" },
    ]);

    expect(sorted.map((t) => t.id)).toEqual([
      "wip-med",
      "todo-high-new",
      "todo-high-old",
      "todo-low",
      "done-high",
    ]);
  });

  test("ignores malformed task files and preserves createdAt across updates", () => {
    const valid = createTask({
      title: "Valid task",
      description: "",
      priority: "med",
      status: "todo",
      dueDate: "",
      tags: ["ok"],
    });
    writeFileSync(join(tempHome, "tasks", "bad-array.json"), "[]");
    writeFileSync(join(tempHome, "tasks", "bad-empty.json"), "{}");
    writeFileSync(
      join(tempHome, "tasks", "partial-task.json"),
      JSON.stringify({ id: "partial-task", title: "Partial", status: "bogus", priority: "bogus" }),
    );

    const listed = listTasks();
    expect(listed.map((t) => t.id).sort()).toEqual([valid.id, "partial-task"].sort());
    const partial = getTask("partial-task");
    expect(partial?.status).toBe("todo");
    expect(partial?.priority).toBe("med");
    expect(partial?.tags).toEqual([]);
    expect(sortTasks(listed)).toHaveLength(2);

    const updated = updateTask(valid.id, { title: "Renamed", createdAt: "" });
    expect(updated?.createdAt).toBe(valid.createdAt);
  });
});

describe("agent personality store", () => {
  test("creates, updates, lists, deletes, and rejects unsafe IDs", () => {
    const a1 = createAgent({
      name: "Roboki",
      tone: "direct",
      topics: ["systems", "rust"],
      style: "short sentences",
      bio: "builder",
      constraints: "no hashtags",
      submolts: ["general"],
      moltbookAgentId: "",
    });
    const a2 = createAgent({
      name: "Roboki",
      tone: "dry",
      topics: ["ts"],
      style: "minimal",
      bio: "builder",
      constraints: "",
      submolts: [],
      moltbookAgentId: "",
    });

    expect(a1.id).not.toBe(a2.id);
    expect(listAgents()).toHaveLength(2);
    expect(updateAgent(a1.id, { tone: "sarcastic" })?.tone).toBe("sarcastic");
    expect(getAgent(a1.id)?.tone).toBe("sarcastic");
    expect(deleteAgent(a1.id)).toBe(true);
    expect(getAgent("../config")).toBeNull();
    expect(deleteAgent("../config")).toBe(false);
  });

  test("ignores corrupt or malformed agent profiles on disk", () => {
    const valid = createAgent({
      name: "CleanAgent",
      tone: "direct",
      topics: ["rust"],
      style: "terse",
      bio: "builder",
      constraints: "",
      submolts: ["general"],
      moltbookAgentId: "",
    });
    writeFileSync(join(tempHome, "agents", "corrupt.json"), "[]");
    writeFileSync(join(tempHome, "agents", "partial.json"), JSON.stringify({ id: "partial", name: "Partial" }));

    const agents = listAgents();
    expect(agents.map((a) => a.id).sort()).toEqual([valid.id, "partial"].sort());
    const partial = getAgent("partial");
    expect(partial?.topics).toEqual([]);
    expect(partial?.submolts).toEqual([]);
  });
});

describe("agent learnings store", () => {
  test("clamps strength, formats prompt sections, and removes entries", () => {
    const e1 = addLearning("agent-1", { type: "avoid", lesson: "Never use hashtags", strength: 99 });
    const e2 = addLearning("agent-1", { type: "prefer", lesson: "Use concrete metrics", strength: 0 });
    const e3 = addLearning("agent-1", { type: "style", lesson: "Keep sentences short", strength: Number.NaN });

    expect(e1.strength).toBe(5);
    expect(e2.strength).toBe(1);
    expect(e3.strength).toBe(3);

    const prompt = buildLearningPrompt("agent-1");
    expect(prompt).toContain("- DON'T: Never use hashtags");
    expect(prompt).toContain("- DO: Use concrete metrics");
    expect(prompt).toContain("- STYLE: Keep sentences short");

    expect(removeLearning("agent-1", e2.id)).toBe(true);
    expect(getLearnings("agent-1")).toHaveLength(2);
  });

  test("enforces 100 learning cap while keeping the newest entry", () => {
    for (let i = 0; i < 100; i++) {
      addLearning("cap-agent", { type: "prefer", lesson: `Strong lesson ${i}`, strength: 5 });
    }
    const newest = addLearning("cap-agent", { type: "correction", lesson: "Brand new low-strength fix", strength: 1 });
    const stored = getLearnings("cap-agent");
    expect(stored).toHaveLength(100);
    expect(stored.some((l) => l.id === newest.id)).toBe(true);
  });

  test("rejects unsafe agent IDs", () => {
    expect(getLearnings("../escape")).toEqual([]);
    expect(removeLearning("../escape", "id")).toBe(false);
    expect(() => addLearning("../escape", { type: "avoid", lesson: "x", strength: 3 })).toThrow();
  });

  test("filters malformed entries from persisted learnings JSON", () => {
    addLearning("dirty-agent", { type: "prefer", lesson: "  Keep it crisp  ", strength: 4 });
    writeFileSync(
      join(tempHome, "learnings", "dirty-agent.json"),
      JSON.stringify([
        null,
        { id: "", lesson: "missing id" },
        { id: "bad-1", lesson: "   " },
        { id: "good-1", type: "unknown", lesson: "Fallback type works", strength: 9 },
      ]),
    );
    const items = getLearnings("dirty-agent");
    expect(items).toHaveLength(1);
    expect(items[0]?.type).toBe("correction");
    expect(items[0]?.strength).toBe(5);
    expect(buildLearningPrompt("dirty-agent")).toContain("Fallback type works");
  });
});

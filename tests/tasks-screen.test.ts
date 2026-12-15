import { describe, expect, test } from "bun:test";
import {
  clampTaskSelection,
  computeTaskScrollOffset,
  isValidIsoDate,
  nextTaskFilter,
  parseInlineTask,
  parseTaskCommand,
  parseTaskDate,
} from "../src/screens/tasks-state.ts";

describe("tasks date validation and parsing", () => {
  const fixedNow = new Date("2026-06-15T10:00:00Z");

  test("validates real calendar ISO dates and rejects invalid ones", () => {
    expect(isValidIsoDate("2026-06-15")).toBe(true);
    expect(isValidIsoDate("2024-02-29")).toBe(true);
    expect(isValidIsoDate("2026-02-29")).toBe(false);
    expect(isValidIsoDate("2026-02-31")).toBe(false);
    expect(isValidIsoDate("2026-13-01")).toBe(false);
    expect(isValidIsoDate("not-a-date")).toBe(false);
  });

  test("parses relative and absolute dates deterministically", () => {
    expect(parseTaskDate("today", fixedNow)).toBe("2026-06-15");
    expect(parseTaskDate("tomorrow", fixedNow)).toBe("2026-06-16");
    expect(parseTaskDate("tmr", fixedNow)).toBe("2026-06-16");
    expect(parseTaskDate("next week", fixedNow)).toBe("2026-06-22");
    expect(parseTaskDate("+3d", fixedNow)).toBe("2026-06-18");
    expect(parseTaskDate("2026-12-31", fixedNow)).toBe("2026-12-31");
    expect(parseTaskDate("2026-02-30", fixedNow)).toBe("");
    expect(parseTaskDate("garbage", fixedNow)).toBe("");
  });
});

describe("tasks inline and command parser", () => {
  const fixedNow = new Date("2026-06-15T10:00:00Z");

  test("parses inline task with priority, tags, and due date while ignoring empty tags", () => {
    expect(parseInlineTask("fix login !high @work @ @work due tomorrow", fixedNow)).toEqual({
      title: "fix login",
      priority: "high",
      dueDate: "2026-06-16",
      tags: ["work"],
    });

    expect(parseInlineTask("ship release !l due next week @ops", fixedNow)).toEqual({
      title: "ship release",
      priority: "low",
      dueDate: "2026-06-22",
      tags: ["ops"],
    });

    // Metadata-only input produces empty title so caller can reject it cleanly
    expect(parseInlineTask("!high @ops", fixedNow).title).toBe("");
  });

  test("parses every command bar action cleanly", () => {
    expect(parseTaskCommand("", fixedNow)).toEqual({ kind: "empty" });
    expect(parseTaskCommand("add Build CI !high @ci due +2d", fixedNow)).toEqual({
      kind: "add",
      task: { title: "Build CI", priority: "high", dueDate: "2026-06-17", tags: ["ci"] },
    });
    expect(parseTaskCommand("done 3")).toEqual({ kind: "status", status: "done", targetIndex: 2 });
    expect(parseTaskCommand("wip")).toEqual({ kind: "status", status: "in-progress", targetIndex: undefined });
    expect(parseTaskCommand("todo 1")).toEqual({ kind: "status", status: "todo", targetIndex: 0 });
    expect(parseTaskCommand("high 2")).toEqual({ kind: "priority", priority: "high", targetIndex: 1 });
    expect(parseTaskCommand("l")).toEqual({ kind: "priority", priority: "low", targetIndex: undefined });
    expect(parseTaskCommand("due tomorrow", fixedNow)).toEqual({
      kind: "due",
      rawDate: "tomorrow",
      date: "2026-06-16",
    });
    expect(parseTaskCommand("due 2026-02-31", fixedNow)).toEqual({
      kind: "due",
      rawDate: "2026-02-31",
      date: "",
    });
    expect(parseTaskCommand("tag #qa, , backend")).toEqual({ kind: "tag", tags: ["qa", "backend"] });
    expect(parseTaskCommand("untag #qa, ")).toEqual({ kind: "untag", tags: ["qa"] });
    expect(parseTaskCommand("rename New Title")).toEqual({ kind: "rename", title: "New Title" });
    expect(parseTaskCommand("del 4")).toEqual({ kind: "delete", targetIndex: 3 });
    expect(parseTaskCommand("clear done")).toEqual({ kind: "clear-done" });
    expect(parseTaskCommand("filter active")).toEqual({ kind: "filter", filter: "in-progress" });
    expect(parseTaskCommand("5")).toEqual({ kind: "goto", targetIndex: 4 });
    expect(parseTaskCommand("?")).toEqual({ kind: "help" });
    expect(parseTaskCommand("unknown-cmd")).toEqual({ kind: "unknown", raw: "unknown-cmd" });
  });
});

describe("tasks filter cycling and pagination", () => {
  test("cycles filters forward and backward", () => {
    expect(nextTaskFilter("all")).toBe("todo");
    expect(nextTaskFilter("done")).toBe("all");
    expect(nextTaskFilter("all", true)).toBe("done");
    expect(nextTaskFilter("in-progress", true)).toBe("todo");
  });

  test("clamps selection and computes scroll offsets safely on empty and small viewports", () => {
    expect(clampTaskSelection(1, 0)).toBe(0);
    expect(clampTaskSelection(-1, 0)).toBe(0);
    expect(clampTaskSelection(10, 4)).toBe(3);

    expect(computeTaskScrollOffset(0, 0, 5, 0)).toBe(0);
    expect(computeTaskScrollOffset(8, 0, 5, 10)).toBe(4);
    expect(computeTaskScrollOffset(2, 5, 5, 10)).toBe(2);
    expect(computeTaskScrollOffset(5, 0, 0, 10)).toBe(5);
  });
});

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { agentsScreen } from "../src/screens/agents.ts";
import { feedScreen } from "../src/screens/feed.ts";
import { generateScreen } from "../src/screens/generate.ts";
import { postScreen } from "../src/screens/post.ts";
import { drawCheatsheet, hideCheatsheet, isCheatsheetVisible, toggleCheatsheet } from "../src/tui/cheatsheet.ts";
import { drawBox, drawDialog, drawHR, drawList, drawTextArea } from "../src/tui/components.ts";
import type { KeyEvent } from "../src/tui/input.ts";
import {
  clampIndex,
  clampScrollOffset,
  computeViewportOffset,
  moveListSelection,
  shouldToggleCheatsheet,
} from "../src/tui/navigation.ts";

function key(name: string, raw = name, ctrl = false, shift = false, alt = false): KeyEvent {
  return { name, raw, ctrl, shift, alt };
}

describe("TUI navigation and viewport helpers", () => {
  test("clamps indices and scroll offsets across empty and tiny viewports", () => {
    expect(clampIndex(-3, 0)).toBe(0);
    expect(clampIndex(5, 0)).toBe(0);
    expect(clampIndex(9, 4)).toBe(3);

    expect(clampScrollOffset(10, 5, 3)).toBe(0);
    expect(clampScrollOffset(10, 5, 12)).toBe(7);
    expect(clampScrollOffset(-4, 5, 12)).toBe(0);
    expect(clampScrollOffset(5, 0, 10)).toBe(5);
  });

  test("computes viewport offset keeping selection visible", () => {
    expect(computeViewportOffset(0, 0, 4, 0)).toBe(0);
    expect(computeViewportOffset(2, 0, 4, 10)).toBe(0);
    expect(computeViewportOffset(4, 0, 4, 10)).toBe(1);
    expect(computeViewportOffset(9, 0, 4, 10)).toBe(6);
    expect(computeViewportOffset(1, 6, 4, 10)).toBe(1);
  });

  test("moves list selection with arrows, vim keys, page keys, home, and end", () => {
    expect(moveListSelection(0, key("down"), 0, 5)).toBe(0);
    expect(moveListSelection(0, key("down"), 10, 4)).toBe(1);
    expect(moveListSelection(1, key("k"), 10, 4)).toBe(0);
    expect(moveListSelection(0, key("up"), 10, 4)).toBe(0);
    expect(moveListSelection(1, key("pagedown"), 10, 4)).toBe(5);
    expect(moveListSelection(5, key("pageup"), 10, 4)).toBe(1);
    expect(moveListSelection(2, key("end"), 10, 4)).toBe(9);
    expect(moveListSelection(9, key("home"), 10, 4)).toBe(0);
    expect(moveListSelection(2, key("G"), 10, 4)).toBe(9);
    expect(moveListSelection(9, key("g"), 10, 4)).toBe(0);
    expect(moveListSelection(2, key("x"), 10, 4)).toBeNull();
  });

  test("only toggles cheatsheet on ? when not inside text input (or when closing)", () => {
    expect(shouldToggleCheatsheet(key("?"), false, false)).toBe(true);
    expect(shouldToggleCheatsheet(key("?"), true, false)).toBe(false);
    expect(shouldToggleCheatsheet(key("?"), true, true)).toBe(true);
    expect(shouldToggleCheatsheet(key("?", "?", true), false, false)).toBe(false);
    expect(shouldToggleCheatsheet(key("a"), false, false)).toBe(false);
  });
});

describe("TUI components and cheatsheet small-terminal safety", () => {
  let origWrite: typeof process.stdout.write;
  let origCols: number | undefined;
  let origRows: number | undefined;

  beforeEach(() => {
    origWrite = process.stdout.write;
    origCols = process.stdout.columns;
    origRows = process.stdout.rows;
    process.stdout.write = (() => true) as unknown as typeof process.stdout.write;
  });

  afterEach(() => {
    process.stdout.write = origWrite;
    Object.defineProperty(process.stdout, "columns", { value: origCols, configurable: true });
    Object.defineProperty(process.stdout, "rows", { value: origRows, configurable: true });
    hideCheatsheet();
  });

  test("components handle zero and tiny dimensions without throwing RangeError", () => {
    Object.defineProperty(process.stdout, "columns", { value: 6, configurable: true });
    Object.defineProperty(process.stdout, "rows", { value: 4, configurable: true });

    expect(() => drawBox(1, 1, 0, 0, "Title")).not.toThrow();
    expect(() => drawBox(1, 1, 2, 2, "Long Title")).not.toThrow();
    expect(() => drawHR(1, 1, -5)).not.toThrow();
    expect(() => drawHR(1, 1, 0)).not.toThrow();
    expect(() => drawList(1, 1, 0, [{ label: "A", value: "a" }], 0, 0)).not.toThrow();
    expect(() => drawList(1, 1, 4, [{ label: "A", value: "a", description: "desc" }], 0, 3)).not.toThrow();
    expect(() => drawTextArea(1, 1, 0, -2, ["line 1"], 0, "Title")).not.toThrow();
    expect(() => drawDialog("Confirm", "Delete item?", ["y", "n"])).not.toThrow();

    toggleCheatsheet();
    expect(isCheatsheetVisible()).toBe(true);
    expect(() => drawCheatsheet("social")).not.toThrow();
  });
});

describe("screen keyboard and empty-state edge cases", () => {
  let prevHome: string | undefined;
  let tempHome: string;
  let origWrite: typeof process.stdout.write;

  beforeEach(() => {
    prevHome = process.env.MOLTUI_HOME;
    tempHome = mkdtempSync(join(tmpdir(), "moltui-screens-"));
    process.env.MOLTUI_HOME = tempHome;
    origWrite = process.stdout.write;
    process.stdout.write = (() => true) as unknown as typeof process.stdout.write;
  });

  afterEach(() => {
    process.stdout.write = origWrite;
    if (prevHome === undefined) delete process.env.MOLTUI_HOME;
    else process.env.MOLTUI_HOME = prevHome;
    delete (globalThis as any).__pendingPost;
    rmSync(tempHome, { recursive: true, force: true });
  });

  test("postScreen ignores typing/confirm keys when no pending post exists", () => {
    delete (globalThis as any).__pendingPost;
    postScreen.onEnter?.();
    expect(() => {
      postScreen.onKey(key("a"));
      postScreen.onKey(key("return"));
      postScreen.onKey(key("y"));
      postScreen.render();
    }).not.toThrow();
    expect(postScreen.statusHint).toContain("submolt");
  });

  test("generateScreen handles empty agent list without negative selection or crash", () => {
    generateScreen.onEnter?.();
    expect(() => {
      generateScreen.onKey(key("down"));
      generateScreen.onKey(key("up"));
      generateScreen.onKey(key("pagedown"));
      generateScreen.onKey(key("return"));
      generateScreen.render();
    }).not.toThrow();
  });

  test("feedScreen and agentsScreen handle empty states and navigation safely", () => {
    feedScreen.onEnter?.();
    expect(() => {
      feedScreen.onKey(key("down"));
      feedScreen.onKey(key("pagedown"));
      feedScreen.onKey(key("end"));
      feedScreen.render();
    }).not.toThrow();

    agentsScreen.onEnter?.();
    expect(() => {
      agentsScreen.onKey(key("down"));
      agentsScreen.onKey(key("up"));
      agentsScreen.onKey(key("d"));
      agentsScreen.render();
    }).not.toThrow();
  });
});

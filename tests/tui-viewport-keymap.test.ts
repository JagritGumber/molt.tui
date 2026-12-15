import { describe, expect, test } from "bun:test";

import { visibleLength } from "../src/tui/ansi.ts";
import {
  MIN_KEYMAP_HEIGHT,
  MIN_KEYMAP_WIDTH,
  TWO_COLUMN_MIN_WIDTH,
  computeKeymapHelpLayout,
  getKeymapSections,
  getKnownKeymapScreens,
} from "../src/tui/keymap-help.ts";
import {
  clampSelection,
  clampViewportOffset,
  computeViewportOffset,
  moveViewportSelection,
  reconcileViewport,
  resizeViewport,
} from "../src/tui/viewport.ts";

describe("pure TUI viewport scroll and selection clamping", () => {
  test("handles empty list, single-item list, and non-finite inputs safely", () => {
    // Empty list
    expect(clampSelection(5, 0)).toBe(0);
    expect(clampSelection(-3, 0)).toBe(0);
    expect(clampViewportOffset(10, 5, 0)).toBe(0);
    expect(computeViewportOffset(3, 2, 5, 0)).toBe(0);

    const empty = reconcileViewport({ total: 0, selected: 4, offset: 3, visibleCount: 8 });
    expect(empty).toMatchObject({
      total: 0,
      selected: 0,
      offset: 0,
      start: 0,
      end: 0,
      visibleItemCount: 0,
      hasMoreAbove: false,
      hasMoreBelow: false,
      aboveCount: 0,
      belowCount: 0,
      positionLabel: "0/0",
    });

    // Single-item list
    expect(clampSelection(-1, 1)).toBe(0);
    expect(clampSelection(99, 1)).toBe(0);
    const single = reconcileViewport({ total: 1, selected: 5, offset: 3, visibleCount: 1 });
    expect(single).toMatchObject({
      total: 1,
      selected: 0,
      offset: 0,
      start: 0,
      end: 1,
      visibleItemCount: 1,
      hasMoreAbove: false,
      hasMoreBelow: false,
      positionLabel: "1/1",
    });

    // Movement on empty and single-item lists never escapes bounds
    for (const action of ["up", "down", "pageup", "pagedown", "home", "end"] as const) {
      expect(moveViewportSelection(empty, action).selected).toBe(0);
      expect(moveViewportSelection(single, action).selected).toBe(0);
    }

    // Non-finite and fractional inputs normalize cleanly
    expect(clampSelection(Number.NaN, 10)).toBe(0);
    expect(clampSelection(Number.POSITIVE_INFINITY, 10)).toBe(0);
    expect(clampSelection(3.9, 10)).toBe(3);
    expect(clampViewportOffset(Number.NaN, 5, 20)).toBe(0);
    expect(clampViewportOffset(4.8, 5.9, 20.2)).toBe(4);
  });

  test("scrolls smoothly across overflowing lists and tracks above/below overflow counts", () => {
    let win = reconcileViewport({ total: 20, selected: 0, offset: 0, visibleCount: 5 });
    expect(win).toMatchObject({
      selected: 0,
      offset: 0,
      start: 0,
      end: 5,
      hasMoreAbove: false,
      hasMoreBelow: true,
      aboveCount: 0,
      belowCount: 15,
      positionLabel: "1-5/20",
    });

    // Move down within visible window: offset stays 0
    win = moveViewportSelection(win, "down");
    expect(win.selected).toBe(1);
    expect(win.offset).toBe(0);

    // Jump to end: offset snaps to 15 (showing 16-20/20)
    win = moveViewportSelection(win, "end");
    expect(win).toMatchObject({
      selected: 19,
      offset: 15,
      start: 15,
      end: 20,
      hasMoreAbove: true,
      hasMoreBelow: false,
      aboveCount: 15,
      belowCount: 0,
      positionLabel: "16-20/20",
    });

    // Page up by 5: selected=14, offset scrolls up to 14
    win = moveViewportSelection(win, "pageup", 5);
    expect(win.selected).toBe(14);
    expect(win.offset).toBe(14);

    // Jump home: resets cleanly to top
    win = moveViewportSelection(win, "home");
    expect(win.selected).toBe(0);
    expect(win.offset).toBe(0);
  });

  test("reconciles selection and offset across narrow/short resizes and list shrinkage", () => {
    const start = reconcileViewport({ total: 25, selected: 22, offset: 18, visibleCount: 7 });
    expect(start.start).toBe(18);
    expect(start.end).toBe(25);

    // Shrink viewport height to 3 rows -> selection 22 stays visible inside [20, 23)
    const tight = resizeViewport(start, 3);
    expect(tight.selected).toBe(22);
    expect(tight.start).toBeLessThanOrEqual(22);
    expect(tight.end).toBeGreaterThan(22);
    expect(tight.visibleItemCount).toBe(3);

    // Extreme narrow/short collapse to 0 visible rows -> safe zero slice without throwing
    const collapsed = resizeViewport(tight, 0);
    expect(collapsed.selected).toBe(22);
    expect(collapsed.visibleItemCount).toBe(0);
    expect(collapsed.start).toBe(0);
    expect(collapsed.end).toBe(0);
    expect(collapsed.hasMoreBelow).toBe(true);

    // Grow back to 10 rows -> clamps offset so no trailing blank rows appear
    const expanded = resizeViewport(collapsed, 10);
    expect(expanded.selected).toBe(22);
    expect(expanded.offset).toBe(13);
    expect(expanded.start).toBe(13);
    expect(expanded.end).toBe(23);

    // Shrink total items from 25 down to 4 -> clamps selection and resets offset to 0
    const shrunkList = resizeViewport(expanded, 10, 4);
    expect(shrunkList.selected).toBe(3);
    expect(shrunkList.offset).toBe(0);
    expect(shrunkList.positionLabel).toBe("1-4/4");

    // Empty list after filter -> clean 0/0 state
    const cleared = resizeViewport(shrunkList, 10, 0);
    expect(cleared.selected).toBe(0);
    expect(cleared.positionLabel).toBe("0/0");
  });
});

describe("pure TUI keymap-help layout model", () => {
  test("selects two-column layout on wide screens and single-column on narrow screens", () => {
    const wide = computeKeymapHelpLayout("tasks", { cols: 100, rows: 36 });
    expect(wide.visible).toBe(true);
    expect(wide.mode).toBe("two-column");
    expect(wide.box.width).toBeGreaterThanOrEqual(TWO_COLUMN_MIN_WIDTH);
    expect(wide.header.showDismiss).toBe(true);
    expect(wide.columns).toHaveLength(2);

    const narrow = computeKeymapHelpLayout("tasks", { cols: 44, rows: 24 });
    expect(narrow.visible).toBe(true);
    expect(narrow.mode).toBe("single");
    expect(narrow.box.width).toBe(40);
    expect(narrow.columns).toHaveLength(1);
    for (const col of narrow.columns) {
      for (const row of col.rows) {
        if (row.kind === "section") {
          expect(visibleLength(row.text)).toBeLessThanOrEqual(col.width);
        } else if (row.kind === "entry") {
          expect(visibleLength(row.keyText) + visibleLength(row.descText)).toBeLessThanOrEqual(
            col.width,
          );
        }
      }
    }
  });

  test("hides gracefully below minimum size and reports overflow truncation on short terminals", () => {
    const tooNarrow = computeKeymapHelpLayout("git", { cols: MIN_KEYMAP_WIDTH + 3, rows: 24 });
    expect(tooNarrow.visible).toBe(false);
    expect(tooNarrow.mode).toBe("hidden");
    expect(tooNarrow.columns).toEqual([]);

    const tooShort = computeKeymapHelpLayout("git", { cols: 80, rows: MIN_KEYMAP_HEIGHT + 3 });
    expect(tooShort.visible).toBe(false);
    expect(tooShort.mode).toBe("hidden");

    const invalidDims = computeKeymapHelpLayout("git", { cols: Number.NaN, rows: -4 });
    expect(invalidDims.visible).toBe(false);

    // Short visible terminal triggers overflow clipping with accurate truncatedRows
    const shortOverflow = computeKeymapHelpLayout("tasks", { cols: 42, rows: 12 });
    expect(shortOverflow.visible).toBe(true);
    expect(shortOverflow.box.height).toBe(8);
    expect(shortOverflow.columns[0]?.rows.length).toBeLessThanOrEqual(shortOverflow.box.height - 5);
    expect(shortOverflow.truncatedRows).toBeGreaterThan(0);
  });

  test("falls back to global sections for unknown screens and contains zero em-dashes", () => {
    const fallback = getKeymapSections("does-not-exist");
    expect(fallback.map((s) => s.title)).toEqual(["Global"]);
    expect(getKeymapSections("").map((s) => s.title)).toEqual(["Global"]);

    const screens = getKnownKeymapScreens();
    expect(screens.length).toBeGreaterThanOrEqual(8);
    for (const screen of screens) {
      for (const sec of getKeymapSections(screen)) {
        expect(sec.title).not.toContain("\u2014");
        for (const [k, d] of sec.keys) {
          expect(k).not.toContain("\u2014");
          expect(d).not.toContain("\u2014");
        }
      }
    }
  });
});

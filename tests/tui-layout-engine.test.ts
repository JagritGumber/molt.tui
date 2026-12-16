import { describe, expect, test } from "bun:test";

import { visibleLength } from "../src/tui/ansi.ts";
import {
  applyFocusToLayout,
  computeSplitPaneLayout,
  createFocusRing,
  focusNext,
  focusPane,
  focusPrev,
  formatPaneTitle,
  hitTestLayout,
  reconcileFocusRing,
  validateLayoutGeometry,
} from "../src/tui/layout-engine.ts";

describe("Pure TUI responsive split-pane layout engine", () => {
  test("computes 3-pane side split on wide terminals with non-overlapping rects", () => {
    const layout = computeSplitPaneLayout({
      width: 140,
      height: 40,
      showDetail: true,
      gap: 1,
    });

    expect(layout.breakpoint).toBe("wide");
    expect(layout.tooSmall).toBe(false);
    expect(layout.sidebarCollapsed).toBe(false);
    expect(layout.detailPlacement).toBe("side");
    expect(layout.focusablePaneIds).toEqual(["sidebar", "main", "detail"]);
    expect(layout.panes.header.height).toBe(1);
    expect(layout.panes.footer.height).toBe(1);
    expect(layout.panes.sidebar.visible).toBe(true);
    expect(layout.panes.main.visible).toBe(true);
    expect(layout.panes.detail.visible).toBe(true);
    expect(layout.panes.sidebar.x).toBe(0);
    expect(layout.panes.main.x).toBe(layout.panes.sidebar.width + 1);
    expect(layout.panes.detail.x).toBe(layout.panes.main.x + layout.panes.main.width + 1);
    expect(
      layout.panes.sidebar.width + layout.panes.main.width + layout.panes.detail.width + 2,
    ).toBe(140);
    expect(validateLayoutGeometry(layout).valid).toBe(true);
  });

  test("stacks detail pane at bottom on medium screens and auto-collapses sidebar on narrow screens", () => {
    const medium = computeSplitPaneLayout({
      width: 96,
      height: 30,
      showDetail: true,
      gap: 1,
    });
    expect(medium.breakpoint).toBe("medium");
    expect(medium.sidebarCollapsed).toBe(false);
    expect(medium.detailPlacement).toBe("bottom");
    expect(medium.panes.detail.y).toBe(medium.panes.main.y + medium.panes.main.height + 1);
    expect(medium.panes.detail.width).toBe(medium.panes.main.width);
    expect(validateLayoutGeometry(medium).valid).toBe(true);

    const narrow = computeSplitPaneLayout({
      width: 64,
      height: 24,
      showDetail: true,
    });
    expect(narrow.breakpoint).toBe("narrow");
    expect(narrow.sidebarCollapsed).toBe(true);
    expect(narrow.sidebarAutoCollapsed).toBe(true);
    expect(narrow.panes.sidebar.visible).toBe(false);
    expect(narrow.panes.main.x).toBe(0);
    expect(narrow.panes.main.width).toBe(64);
    expect(narrow.detailPlacement).toBe("bottom");
    expect(narrow.focusablePaneIds).toEqual(["main", "detail"]);
    expect(validateLayoutGeometry(narrow).valid).toBe(true);
  });

  test("maintains valid geometry across extreme resize matrix including tiny and zero sizes", () => {
    const widths = [0, 1, 10, 39, 40, 51, 52, 71, 72, 95, 109, 110, 160];
    const heights = [0, 1, 2, 3, 8, 11, 12, 17, 18, 24, 50];

    for (const width of widths) {
      for (const height of heights) {
        const layout = computeSplitPaneLayout({
          width,
          height,
          showDetail: true,
          gap: 1,
        });
        const check = validateLayoutGeometry(layout);
        expect(check.valid).toBe(true);
        if (width < 40 || height < 12) {
          expect(layout.tooSmall).toBe(true);
        }
      }
    }
  });

  test("respects explicit sidebarPreference collapsed and open overrides", () => {
    const collapsedWide = computeSplitPaneLayout({
      width: 140,
      height: 36,
      sidebarPreference: "collapsed",
    });
    expect(collapsedWide.sidebarCollapsed).toBe(true);
    expect(collapsedWide.sidebarAutoCollapsed).toBe(false);
    expect(collapsedWide.panes.main.width).toBe(140);

    const openNarrow = computeSplitPaneLayout({
      width: 56,
      height: 24,
      sidebarPreference: "open",
      sidebarMinWidth: 18,
    });
    expect(openNarrow.sidebarCollapsed).toBe(false);
    expect(openNarrow.panes.sidebar.width).toBeGreaterThanOrEqual(18);
    expect(validateLayoutGeometry(openNarrow).valid).toBe(true);
  });
});

describe("Deterministic focus-ring cycling and resize reconciliation", () => {
  test("cycles forward and backward deterministically with wrap-around", () => {
    const wide = computeSplitPaneLayout({ width: 140, height: 36, showDetail: true });
    let ring = createFocusRing(wide, "sidebar");
    expect(ring.activeId).toBe("sidebar");

    ring = focusNext(ring, wide);
    expect(ring.activeId).toBe("main");
    ring = focusNext(ring, wide);
    expect(ring.activeId).toBe("detail");
    ring = focusNext(ring, wide);
    expect(ring.activeId).toBe("sidebar");

    ring = focusPrev(ring, wide);
    expect(ring.activeId).toBe("detail");
    ring = focusPrev(ring, wide);
    expect(ring.activeId).toBe("main");

    // Jumping to a non-focusable pane keeps current valid focus
    const ignored = focusPane(ring, "header", wide);
    expect(ignored.activeId).toBe("main");
  });

  test("reconciles focus smoothly when narrow resize collapses focused sidebar and restores on widen", () => {
    const wide = computeSplitPaneLayout({ width: 140, height: 36, showDetail: true });
    const narrow = computeSplitPaneLayout({ width: 60, height: 24, showDetail: false });

    const initial = createFocusRing(wide, "sidebar");
    expect(initial.activeId).toBe("sidebar");

    // Collapse sidebar -> focus falls back to main while remembering preferred sidebar
    const collapsedRing = reconcileFocusRing(initial, narrow);
    expect(collapsedRing.activeId).toBe("main");
    expect(collapsedRing.preferredId).toBe("sidebar");

    const updatedNarrow = applyFocusToLayout(narrow, collapsedRing.activeId);
    expect(updatedNarrow.panes.main.focused).toBe(true);
    expect(updatedNarrow.panes.sidebar.focused).toBe(false);

    // Widen terminal again -> restores preferred sidebar automatically
    const restoredRing = reconcileFocusRing(collapsedRing, wide, { restorePreferred: true });
    expect(restoredRing.activeId).toBe("sidebar");

    const keptMainRing = reconcileFocusRing(collapsedRing, wide, { restorePreferred: false });
    expect(keptMainRing.activeId).toBe("main");
  });

  test("supports layout hit-testing and column-safe pane title formatting", () => {
    const layout = computeSplitPaneLayout({ width: 120, height: 30, showDetail: true });
    expect(hitTestLayout(layout, 0, 0)?.id).toBe("header");
    expect(hitTestLayout(layout, 5, 5)?.id).toBe("sidebar");
    expect(hitTestLayout(layout, layout.panes.main.x + 2, 5)?.id).toBe("main");
    expect(hitTestLayout(layout, layout.panes.detail.x + 2, 5)?.id).toBe("detail");
    expect(hitTestLayout(layout, 10, 29)?.id).toBe("footer");
    expect(hitTestLayout(layout, 999, 999)).toBeNull();

    const focusedTitle = formatPaneTitle("Approval Queue", 16, true);
    const unfocusedTitle = formatPaneTitle("Approval Queue", 16, false);
    expect(visibleLength(focusedTitle)).toBe(16);
    expect(visibleLength(unfocusedTitle)).toBe(16);
    expect(focusedTitle.startsWith("* ")).toBe(true);
    expect(unfocusedTitle.startsWith("  ")).toBe(true);
    expect(formatPaneTitle("Hidden", 0, true)).toBe("");
  });
});

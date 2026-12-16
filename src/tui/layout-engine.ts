// Pure TUI responsive split-pane and focus-ring layout engine.
// Zero I/O: computes deterministic, non-overlapping pane rectangles across terminal
// widths and heights with narrow-screen sidebar auto-collapse and focus-ring cycling.

import { fitWidth } from "./ansi.ts";

export type PaneRole = "header" | "sidebar" | "main" | "detail" | "footer";
export type LayoutBreakpoint = "compact" | "narrow" | "medium" | "wide";
export type SidebarPreference = "auto" | "open" | "collapsed";
export type DetailPlacement = "hidden" | "side" | "bottom";

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PaneRect extends Rect {
  id: string;
  role: PaneRole;
  visible: boolean;
  collapsed: boolean;
  focusable: boolean;
  focused: boolean;
  border: boolean;
  inner: Rect;
}

export interface SplitPaneLayoutOptions {
  width: number;
  height: number;
  headerHeight?: number;
  footerHeight?: number;
  sidebarPreference?: SidebarPreference;
  sidebarWidth?: number;
  sidebarMinWidth?: number;
  sidebarMaxWidth?: number;
  sidebarRatio?: number;
  sidebarCollapseWidth?: number;
  showDetail?: boolean;
  detailRatio?: number;
  detailMinWidth?: number;
  detailMinHeight?: number;
  detailSideBreakpoint?: number;
  detailBottomMinHeight?: number;
  minMainWidth?: number;
  minMainHeight?: number;
  minTerminalWidth?: number;
  minTerminalHeight?: number;
  gap?: number;
  border?: boolean;
  focusOrder?: readonly string[];
  focusedPaneId?: string | null;
}

export interface SplitPaneLayout {
  width: number;
  height: number;
  breakpoint: LayoutBreakpoint;
  tooSmall: boolean;
  sidebarCollapsed: boolean;
  sidebarAutoCollapsed: boolean;
  detailPlacement: DetailPlacement;
  contentRect: Rect;
  panes: Record<"header" | "sidebar" | "main" | "detail" | "footer", PaneRect>;
  visiblePaneIds: string[];
  focusablePaneIds: string[];
  focusedPaneId: string | null;
}

export interface FocusRingState {
  activeId: string | null;
  preferredId: string | null;
  order: string[];
  history: string[];
}

export interface LayoutGeometryValidation {
  valid: boolean;
  errors: string[];
}

const DEFAULT_SIDEBAR_COLLAPSE_WIDTH = 72;
const DEFAULT_DETAIL_SIDE_BREAKPOINT = 110;
const DEFAULT_DETAIL_BOTTOM_MIN_HEIGHT = 18;
const DEFAULT_FOCUS_ORDER: readonly string[] = ["sidebar", "main", "detail"];

function safeInt(value: number | undefined, fallback: number, min = 0): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.floor(value));
}

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.max(min, Math.min(max, value));
}

function computeInnerRect(rect: Rect, border: boolean, visible: boolean): Rect {
  if (!visible || rect.width <= 0 || rect.height <= 0) {
    return { x: rect.x, y: rect.y, width: 0, height: 0 };
  }
  if (!border || rect.width < 3 || rect.height < 3) {
    return { ...rect };
  }
  return {
    x: rect.x + 1,
    y: rect.y + 1,
    width: Math.max(0, rect.width - 2),
    height: Math.max(0, rect.height - 2),
  };
}

function makePane(
  id: string,
  role: PaneRole,
  rect: Rect,
  opts: {
    visible: boolean;
    collapsed: boolean;
    focusable: boolean;
    focused: boolean;
    border: boolean;
  },
): PaneRect {
  const safeRect: Rect = opts.visible
    ? {
        x: Math.max(0, rect.x),
        y: Math.max(0, rect.y),
        width: Math.max(0, rect.width),
        height: Math.max(0, rect.height),
      }
    : { x: 0, y: 0, width: 0, height: 0 };
  const isActuallyVisible = opts.visible && safeRect.width > 0 && safeRect.height > 0;
  return {
    id,
    role,
    ...safeRect,
    visible: isActuallyVisible,
    collapsed: opts.collapsed || !isActuallyVisible,
    focusable: opts.focusable && isActuallyVisible,
    focused: opts.focused && opts.focusable && isActuallyVisible,
    border: opts.border,
    inner: computeInnerRect(safeRect, opts.border, isActuallyVisible),
  };
}

export function classifyBreakpoint(
  width: number,
  height: number,
  sidebarCollapseWidth = DEFAULT_SIDEBAR_COLLAPSE_WIDTH,
  wideBreakpoint = DEFAULT_DETAIL_SIDE_BREAKPOINT,
): LayoutBreakpoint {
  if (width < 52 || height < 14) return "compact";
  if (width < sidebarCollapseWidth) return "narrow";
  if (width < wideBreakpoint) return "medium";
  return "wide";
}

export function computeSplitPaneLayout(options: SplitPaneLayoutOptions): SplitPaneLayout {
  const width = safeInt(options.width, 80, 0);
  const height = safeInt(options.height, 24, 0);

  const minTerminalWidth = safeInt(options.minTerminalWidth, 40, 1);
  const minTerminalHeight = safeInt(options.minTerminalHeight, 12, 1);
  const tooSmall = width < minTerminalWidth || height < minTerminalHeight;

  const sidebarCollapseWidth = safeInt(
    options.sidebarCollapseWidth,
    DEFAULT_SIDEBAR_COLLAPSE_WIDTH,
    20,
  );
  const detailSideBreakpoint = safeInt(
    options.detailSideBreakpoint,
    DEFAULT_DETAIL_SIDE_BREAKPOINT,
    40,
  );
  const detailBottomMinHeight = safeInt(
    options.detailBottomMinHeight,
    DEFAULT_DETAIL_BOTTOM_MIN_HEIGHT,
    8,
  );

  const breakpoint = classifyBreakpoint(width, height, sidebarCollapseWidth, detailSideBreakpoint);

  const requestedHeader = safeInt(options.headerHeight, 1, 0);
  const requestedFooter = safeInt(options.footerHeight, 1, 0);
  const gap = safeInt(options.gap, 0, 0);
  const border = options.border ?? true;

  // Preserve at least 1 row for main body when terminal is non-empty.
  let headerHeight = height >= 3 ? Math.min(requestedHeader, Math.max(0, height - 2)) : 0;
  let footerHeight =
    height - headerHeight >= 2
      ? Math.min(requestedFooter, Math.max(0, height - headerHeight - 1))
      : 0;
  if (height <= 2) {
    headerHeight = 0;
    footerHeight = 0;
  }

  const contentY = headerHeight;
  const contentHeight = Math.max(0, height - headerHeight - footerHeight);
  const contentRect: Rect = { x: 0, y: contentY, width, height: contentHeight };

  // Sidebar width and responsive auto-collapse.
  const sidebarPreference: SidebarPreference = options.sidebarPreference ?? "auto";
  const sidebarMinWidth = safeInt(options.sidebarMinWidth, 18, 6);
  const sidebarMaxWidth = safeInt(options.sidebarMaxWidth, 36, sidebarMinWidth);
  const sidebarRatio =
    typeof options.sidebarRatio === "number" && Number.isFinite(options.sidebarRatio)
      ? clamp(options.sidebarRatio, 0.1, 0.5)
      : 0.24;
  const minMainWidth = safeInt(options.minMainWidth, 30, 8);
  const minMainHeight = safeInt(options.minMainHeight, 6, 1);

  let sidebarVisible = false;
  let sidebarAutoCollapsed = false;

  if (sidebarPreference === "collapsed") {
    sidebarVisible = false;
  } else if (sidebarPreference === "open") {
    const minimumNeeded = sidebarMinWidth + Math.min(minMainWidth, 16) + gap;
    if (width >= minimumNeeded && contentHeight > 0) {
      sidebarVisible = true;
    } else {
      sidebarVisible = false;
      sidebarAutoCollapsed = true;
    }
  } else {
    // "auto": collapse below sidebarCollapseWidth or if sidebar + main cannot fit.
    const canFitSidebar = width >= sidebarCollapseWidth && width >= sidebarMinWidth + minMainWidth + gap;
    if (canFitSidebar && contentHeight > 0) {
      sidebarVisible = true;
    } else {
      sidebarVisible = false;
      sidebarAutoCollapsed = true;
    }
  }

  let sidebarRect: Rect = { x: 0, y: contentY, width: 0, height: 0 };
  let workX = 0;
  let workWidth = width;

  if (sidebarVisible) {
    const maxAllowedSidebar = Math.max(sidebarMinWidth, width - minMainWidth - gap);
    const desired =
      typeof options.sidebarWidth === "number" && Number.isFinite(options.sidebarWidth)
        ? Math.floor(options.sidebarWidth)
        : Math.floor(width * sidebarRatio);
    const computedSidebarW = clamp(
      desired,
      Math.min(sidebarMinWidth, maxAllowedSidebar),
      Math.min(sidebarMaxWidth, maxAllowedSidebar),
    );
    sidebarRect = { x: 0, y: contentY, width: computedSidebarW, height: contentHeight };
    workX = computedSidebarW + gap;
    workWidth = Math.max(0, width - workX);
  }

  // Detail/inspector split (side on wide screens, stacked bottom on medium/narrow if tall enough).
  const showDetail = options.showDetail ?? false;
  const detailRatio =
    typeof options.detailRatio === "number" && Number.isFinite(options.detailRatio)
      ? clamp(options.detailRatio, 0.15, 0.6)
      : 0.35;
  const detailMinWidth = safeInt(options.detailMinWidth, 28, 8);
  const detailMinHeight = safeInt(options.detailMinHeight, 6, 3);

  let detailPlacement: DetailPlacement = "hidden";
  let mainRect: Rect = { x: workX, y: contentY, width: workWidth, height: contentHeight };
  let detailRect: Rect = { x: 0, y: 0, width: 0, height: 0 };

  if (showDetail && workWidth > 0 && contentHeight > 0) {
    const canPlaceSide =
      width >= detailSideBreakpoint && workWidth >= minMainWidth + detailMinWidth + gap;
    const canPlaceBottom =
      contentHeight >= detailBottomMinHeight &&
      contentHeight >= minMainHeight + detailMinHeight + gap;

    if (canPlaceSide) {
      detailPlacement = "side";
      const desiredDetailW = Math.floor(workWidth * detailRatio);
      const detailW = clamp(desiredDetailW, detailMinWidth, workWidth - minMainWidth - gap);
      const mainW = Math.max(0, workWidth - detailW - gap);
      mainRect = { x: workX, y: contentY, width: mainW, height: contentHeight };
      detailRect = { x: workX + mainW + gap, y: contentY, width: detailW, height: contentHeight };
    } else if (canPlaceBottom) {
      detailPlacement = "bottom";
      const desiredDetailH = Math.floor(contentHeight * detailRatio);
      const detailH = clamp(desiredDetailH, detailMinHeight, contentHeight - minMainHeight - gap);
      const mainH = Math.max(0, contentHeight - detailH - gap);
      mainRect = { x: workX, y: contentY, width: workWidth, height: mainH };
      detailRect = { x: workX, y: contentY + mainH + gap, width: workWidth, height: detailH };
    }
  }

  const headerRect: Rect = { x: 0, y: 0, width, height: headerHeight };
  const footerRect: Rect = {
    x: 0,
    y: Math.max(0, height - footerHeight),
    width,
    height: footerHeight,
  };

  const panes: Record<"header" | "sidebar" | "main" | "detail" | "footer", PaneRect> = {
    header: makePane("header", "header", headerRect, {
      visible: headerHeight > 0 && width > 0,
      collapsed: headerHeight === 0,
      focusable: false,
      focused: false,
      border: false,
    }),
    sidebar: makePane("sidebar", "sidebar", sidebarRect, {
      visible: sidebarVisible,
      collapsed: !sidebarVisible,
      focusable: true,
      focused: false,
      border,
    }),
    main: makePane("main", "main", mainRect, {
      visible: mainRect.width > 0 && mainRect.height > 0,
      collapsed: mainRect.width === 0 || mainRect.height === 0,
      focusable: true,
      focused: false,
      border,
    }),
    detail: makePane("detail", "detail", detailRect, {
      visible: detailPlacement !== "hidden",
      collapsed: detailPlacement === "hidden",
      focusable: true,
      focused: false,
      border,
    }),
    footer: makePane("footer", "footer", footerRect, {
      visible: footerHeight > 0 && width > 0,
      collapsed: footerHeight === 0,
      focusable: false,
      focused: false,
      border: false,
    }),
  };

  const rawOrder = options.focusOrder && options.focusOrder.length > 0
    ? options.focusOrder
    : DEFAULT_FOCUS_ORDER;
  const focusablePaneIds: string[] = [];
  for (const id of rawOrder) {
    const pane = (panes as Record<string, PaneRect | undefined>)[id];
    if (pane && pane.visible && pane.focusable && !focusablePaneIds.includes(id)) {
      focusablePaneIds.push(id);
    }
  }
  for (const pane of Object.values(panes)) {
    if (pane.visible && pane.focusable && !focusablePaneIds.includes(pane.id)) {
      focusablePaneIds.push(pane.id);
    }
  }

  let resolvedFocus: string | null = null;
  if (options.focusedPaneId && focusablePaneIds.includes(options.focusedPaneId)) {
    resolvedFocus = options.focusedPaneId;
  } else if (focusablePaneIds.includes("main")) {
    resolvedFocus = "main";
  } else {
    resolvedFocus = focusablePaneIds[0] ?? null;
  }

  if (resolvedFocus) {
    const target = (panes as Record<string, PaneRect | undefined>)[resolvedFocus];
    if (target) {
      target.focused = true;
    }
  }

  const visiblePaneIds = (["header", "sidebar", "main", "detail", "footer"] as const)
    .filter((id) => panes[id].visible);

  return {
    width,
    height,
    breakpoint,
    tooSmall,
    sidebarCollapsed: !panes.sidebar.visible,
    sidebarAutoCollapsed,
    detailPlacement,
    contentRect,
    panes,
    visiblePaneIds,
    focusablePaneIds,
    focusedPaneId: resolvedFocus,
  };
}

export function createFocusRing(
  layout: SplitPaneLayout,
  initialFocusId?: string | null,
): FocusRingState {
  const order = [...layout.focusablePaneIds];
  let activeId: string | null = null;

  if (initialFocusId && order.includes(initialFocusId)) {
    activeId = initialFocusId;
  } else if (layout.focusedPaneId && order.includes(layout.focusedPaneId)) {
    activeId = layout.focusedPaneId;
  } else if (order.includes("main")) {
    activeId = "main";
  } else {
    activeId = order[0] ?? null;
  }

  return {
    activeId,
    preferredId: initialFocusId ?? activeId,
    order,
    history: activeId ? [activeId] : [],
  };
}

export function focusNext(ring: FocusRingState, layout: SplitPaneLayout): FocusRingState {
  const order = [...layout.focusablePaneIds];
  if (order.length === 0) {
    return { ...ring, activeId: null, order: [] };
  }
  const currentIdx = ring.activeId ? order.indexOf(ring.activeId) : -1;
  const nextIdx = currentIdx === -1 ? 0 : (currentIdx + 1) % order.length;
  const nextId = order[nextIdx]!;
  return {
    activeId: nextId,
    preferredId: nextId,
    order,
    history: [...ring.history.slice(-15), nextId],
  };
}

export function focusPrev(ring: FocusRingState, layout: SplitPaneLayout): FocusRingState {
  const order = [...layout.focusablePaneIds];
  if (order.length === 0) {
    return { ...ring, activeId: null, order: [] };
  }
  const currentIdx = ring.activeId ? order.indexOf(ring.activeId) : -1;
  const prevIdx = currentIdx === -1 ? order.length - 1 : (currentIdx - 1 + order.length) % order.length;
  const prevId = order[prevIdx]!;
  return {
    activeId: prevId,
    preferredId: prevId,
    order,
    history: [...ring.history.slice(-15), prevId],
  };
}

export function focusPane(
  ring: FocusRingState,
  paneId: string,
  layout: SplitPaneLayout,
): FocusRingState {
  const order = [...layout.focusablePaneIds];
  if (!order.includes(paneId)) {
    return reconcileFocusRing(ring, layout);
  }
  return {
    activeId: paneId,
    preferredId: paneId,
    order,
    history: [...ring.history.slice(-15), paneId],
  };
}

export function reconcileFocusRing(
  ring: FocusRingState,
  layout: SplitPaneLayout,
  options: { restorePreferred?: boolean } = {},
): FocusRingState {
  const order = [...layout.focusablePaneIds];
  const restorePreferred = options.restorePreferred ?? true;

  if (order.length === 0) {
    return {
      ...ring,
      activeId: null,
      order: [],
    };
  }

  if (restorePreferred && ring.preferredId && order.includes(ring.preferredId)) {
    const nextHistory =
      ring.activeId === ring.preferredId
        ? ring.history
        : [...ring.history.slice(-15), ring.preferredId];
    return {
      activeId: ring.preferredId,
      preferredId: ring.preferredId,
      order,
      history: nextHistory,
    };
  }

  if (ring.activeId && order.includes(ring.activeId)) {
    return {
      ...ring,
      order,
    };
  }

  // Fallback deterministically to "main", then previous history entries, then first focusable.
  let fallback: string | null = order.includes("main") ? "main" : null;
  if (!fallback) {
    for (let i = ring.history.length - 1; i >= 0; i--) {
      const candidate = ring.history[i]!;
      if (order.includes(candidate)) {
        fallback = candidate;
        break;
      }
    }
  }
  if (!fallback) {
    fallback = order[0]!;
  }

  return {
    activeId: fallback,
    preferredId: ring.preferredId,
    order,
    history: [...ring.history.slice(-15), fallback],
  };
}

export function applyFocusToLayout(
  layout: SplitPaneLayout,
  activePaneId: string | null,
): SplitPaneLayout {
  const validActive =
    activePaneId && layout.focusablePaneIds.includes(activePaneId)
      ? activePaneId
      : layout.focusedPaneId;

  const updatedPanes: Record<"header" | "sidebar" | "main" | "detail" | "footer", PaneRect> = {
    header: { ...layout.panes.header, focused: false },
    sidebar: { ...layout.panes.sidebar, focused: validActive === "sidebar" },
    main: { ...layout.panes.main, focused: validActive === "main" },
    detail: { ...layout.panes.detail, focused: validActive === "detail" },
    footer: { ...layout.panes.footer, focused: false },
  };

  return {
    ...layout,
    panes: updatedPanes,
    focusedPaneId: validActive,
  };
}

export function isPointInRect(rect: Rect, x: number, y: number): boolean {
  return (
    rect.width > 0 &&
    rect.height > 0 &&
    x >= rect.x &&
    x < rect.x + rect.width &&
    y >= rect.y &&
    y < rect.y + rect.height
  );
}

export function hitTestLayout(layout: SplitPaneLayout, x: number, y: number): PaneRect | null {
  for (const id of layout.visiblePaneIds) {
    const pane = (layout.panes as Record<string, PaneRect>)[id]!;
    if (isPointInRect(pane, x, y)) {
      return pane;
    }
  }
  return null;
}

export function rectsOverlap(a: Rect, b: Rect): boolean {
  if (a.width <= 0 || a.height <= 0 || b.width <= 0 || b.height <= 0) return false;
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

export function validateLayoutGeometry(layout: SplitPaneLayout): LayoutGeometryValidation {
  const errors: string[] = [];
  const visible: PaneRect[] = [];

  for (const pane of Object.values(layout.panes)) {
    if (!pane.visible) continue;
    visible.push(pane);
    if (pane.x < 0 || pane.y < 0 || pane.width < 0 || pane.height < 0) {
      errors.push(`Pane '${pane.id}' has negative geometry.`);
    }
    if (pane.x + pane.width > layout.width || pane.y + pane.height > layout.height) {
      errors.push(`Pane '${pane.id}' exceeds terminal bounds (${layout.width}x${layout.height}).`);
    }
    if (
      pane.inner.x < pane.x ||
      pane.inner.y < pane.y ||
      pane.inner.x + pane.inner.width > pane.x + pane.width ||
      pane.inner.y + pane.inner.height > pane.y + pane.height
    ) {
      errors.push(`Pane '${pane.id}' inner rect exceeds outer rect.`);
    }
  }

  for (let i = 0; i < visible.length; i++) {
    for (let j = i + 1; j < visible.length; j++) {
      if (rectsOverlap(visible[i]!, visible[j]!)) {
        errors.push(`Panes '${visible[i]!.id}' and '${visible[j]!.id}' overlap.`);
      }
    }
  }

  return { valid: errors.length === 0, errors };
}

export function formatPaneTitle(title: string, width: number, focused: boolean): string {
  const safeWidth = Math.max(0, Math.floor(width));
  if (safeWidth === 0) return "";
  const marker = focused ? "*" : " ";
  return fitWidth(`${marker} ${title.trim()}`, safeWidth);
}

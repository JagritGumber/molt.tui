// Pure TUI viewport scroll, selection clamping, and resize reconciliation helpers.

export interface ViewportState {
  total: number;
  selected: number;
  offset: number;
  visibleCount: number;
}

export interface ViewportWindow {
  total: number;
  selected: number;
  offset: number;
  visibleCount: number;
  start: number;
  end: number;
  visibleItemCount: number;
  hasMoreAbove: boolean;
  hasMoreBelow: boolean;
  aboveCount: number;
  belowCount: number;
  positionLabel: string;
}

export type ViewportAction = "up" | "down" | "pageup" | "pagedown" | "home" | "end";

function safeNonNegInt(value: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.floor(value));
}

export function clampSelection(index: number, total: number): number {
  const safeTotal = safeNonNegInt(total);
  if (safeTotal <= 0) return 0;
  if (typeof index !== "number" || !Number.isFinite(index)) return 0;
  const floored = Math.floor(index);
  return Math.max(0, Math.min(safeTotal - 1, floored));
}

export function clampViewportOffset(offset: number, visibleCount: number, total: number): number {
  const safeTotal = safeNonNegInt(total);
  if (safeTotal <= 0) return 0;
  const safeVisible = Math.max(1, safeNonNegInt(visibleCount));
  const maxOffset = Math.max(0, safeTotal - safeVisible);
  if (typeof offset !== "number" || !Number.isFinite(offset)) return 0;
  return Math.max(0, Math.min(Math.floor(offset), maxOffset));
}

export function computeViewportOffset(
  selected: number,
  currentOffset: number,
  visibleCount: number,
  total: number,
): number {
  const safeTotal = safeNonNegInt(total);
  const safeVisible = Math.max(1, safeNonNegInt(visibleCount));
  if (safeTotal <= safeVisible) return 0;
  const safeSelected = clampSelection(selected, safeTotal);
  let offset = clampViewportOffset(currentOffset, safeVisible, safeTotal);
  if (safeSelected < offset) offset = safeSelected;
  if (safeSelected >= offset + safeVisible) offset = safeSelected - safeVisible + 1;
  return offset;
}

export function reconcileViewport(state: ViewportState): ViewportWindow {
  const total = safeNonNegInt(state.total);
  const rawVisible = safeNonNegInt(state.visibleCount);

  if (total === 0) {
    return {
      total: 0,
      selected: 0,
      offset: 0,
      visibleCount: rawVisible,
      start: 0,
      end: 0,
      visibleItemCount: 0,
      hasMoreAbove: false,
      hasMoreBelow: false,
      aboveCount: 0,
      belowCount: 0,
      positionLabel: "0/0",
    };
  }

  const selected = clampSelection(state.selected, total);
  if (rawVisible === 0) {
    return {
      total,
      selected,
      offset: 0,
      visibleCount: 0,
      start: 0,
      end: 0,
      visibleItemCount: 0,
      hasMoreAbove: false,
      hasMoreBelow: total > 0,
      aboveCount: 0,
      belowCount: total,
      positionLabel: `0/${total}`,
    };
  }

  const offset = computeViewportOffset(selected, state.offset, rawVisible, total);
  const start = offset;
  const end = Math.min(total, start + rawVisible);
  const visibleItemCount = Math.max(0, end - start);
  const aboveCount = start;
  const belowCount = Math.max(0, total - end);
  const positionLabel =
    visibleItemCount === 1
      ? `${start + 1}/${total}`
      : `${start + 1}-${end}/${total}`;

  return {
    total,
    selected,
    offset,
    visibleCount: rawVisible,
    start,
    end,
    visibleItemCount,
    hasMoreAbove: aboveCount > 0,
    hasMoreBelow: belowCount > 0,
    aboveCount,
    belowCount,
    positionLabel,
  };
}

export function resizeViewport(
  state: ViewportState,
  nextVisibleCount: number,
  nextTotal?: number,
): ViewportWindow {
  return reconcileViewport({
    total: nextTotal !== undefined ? nextTotal : state.total,
    selected: state.selected,
    offset: state.offset,
    visibleCount: nextVisibleCount,
  });
}

export function moveViewportSelection(
  state: ViewportState,
  action: ViewportAction,
  pageSize?: number,
): ViewportWindow {
  const total = safeNonNegInt(state.total);
  const current = clampSelection(state.selected, total);
  const step = Math.max(
    1,
    pageSize !== undefined ? safeNonNegInt(pageSize) : Math.max(1, safeNonNegInt(state.visibleCount)),
  );

  let nextSelected = current;
  switch (action) {
    case "up":
      nextSelected = clampSelection(current - 1, total);
      break;
    case "down":
      nextSelected = clampSelection(current + 1, total);
      break;
    case "pageup":
      nextSelected = clampSelection(current - step, total);
      break;
    case "pagedown":
      nextSelected = clampSelection(current + step, total);
      break;
    case "home":
      nextSelected = 0;
      break;
    case "end":
      nextSelected = clampSelection(total - 1, total);
      break;
  }

  return reconcileViewport({
    total,
    selected: nextSelected,
    offset: state.offset,
    visibleCount: state.visibleCount,
  });
}

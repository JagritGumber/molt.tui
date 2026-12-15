// Shared pagination, viewport clamping, and keyboard navigation helpers for TUI screens

import type { KeyEvent } from "./input.ts";
import {
  clampSelection,
  clampViewportOffset,
  computeViewportOffset as computeViewportOffsetPure,
  moveViewportSelection,
  reconcileViewport,
  resizeViewport,
  type ViewportAction,
  type ViewportState,
  type ViewportWindow,
} from "./viewport.ts";

export {
  clampSelection,
  clampViewportOffset,
  moveViewportSelection,
  reconcileViewport,
  resizeViewport,
  type ViewportAction,
  type ViewportState,
  type ViewportWindow,
};

export function clampIndex(index: number, count: number): number {
  return clampSelection(index, count);
}

export function clampScrollOffset(offset: number, visibleCount: number, total: number): number {
  return clampViewportOffset(offset, visibleCount, total);
}

export function computeViewportOffset(
  selected: number,
  currentOffset: number,
  visibleCount: number,
  total: number,
): number {
  return computeViewportOffsetPure(selected, currentOffset, visibleCount, total);
}

export function moveListSelection(
  current: number,
  key: KeyEvent,
  count: number,
  pageSize = 5,
): number | null {
  const step = Math.max(1, pageSize);
  if (key.name === "up" || key.name === "k") {
    return clampIndex(current - 1, count);
  }
  if (key.name === "down" || key.name === "j") {
    return clampIndex(current + 1, count);
  }
  if (key.name === "pageup") {
    return clampIndex(current - step, count);
  }
  if (key.name === "pagedown") {
    return clampIndex(current + step, count);
  }
  if (key.name === "home" || key.name === "g") {
    return 0;
  }
  if (key.name === "end" || key.name === "G") {
    return clampIndex(count - 1, count);
  }
  return null;
}

export function shouldToggleCheatsheet(
  key: KeyEvent,
  handlesTextInput: boolean,
  currentlyVisible: boolean,
): boolean {
  if (key.ctrl || key.name !== "?") return false;
  if (currentlyVisible) return true;
  return !handlesTextInput;
}

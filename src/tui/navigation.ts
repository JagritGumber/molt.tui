// Shared pagination, viewport clamping, and keyboard navigation helpers for TUI screens

import type { KeyEvent } from "./input.ts";

export function clampIndex(index: number, count: number): number {
  if (count <= 0) return 0;
  return Math.max(0, Math.min(count - 1, index));
}

export function clampScrollOffset(offset: number, visibleCount: number, total: number): number {
  const safeVisible = Math.max(1, visibleCount);
  const maxOffset = Math.max(0, total - safeVisible);
  return Math.max(0, Math.min(offset, maxOffset));
}

export function computeViewportOffset(
  selected: number,
  currentOffset: number,
  visibleCount: number,
  total: number,
): number {
  const safeVisible = Math.max(1, visibleCount);
  if (total <= safeVisible) return 0;
  const safeSelected = clampIndex(selected, total);
  let offset = clampScrollOffset(currentOffset, safeVisible, total);
  if (safeSelected < offset) offset = safeSelected;
  if (safeSelected >= offset + safeVisible) offset = safeSelected - safeVisible + 1;
  return offset;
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

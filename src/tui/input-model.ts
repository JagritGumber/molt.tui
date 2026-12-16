// Pure TUI modal dialog, confirmation prompt, and inline text-input cursor editor model.
// Zero I/O: handles UTF-8 grapheme cursor movement, word-jump, kill-line, undo/redo history,
// bounded viewport scrolling, and exact terminal cell-width modal rendering.

import { fg, graphemeWidth, splitGraphemes, style, visibleLength } from "./ansi.ts";
import type { KeyEvent } from "./input.ts";
import { fitExactWidth } from "./tree-view.ts";

export interface TextInputSnapshot {
  value: string;
  cursor: number;
}

export interface TextInputState {
  value: string;
  cursor: number;
  scrollOffset: number;
  viewportWidth: number;
  maxLength: number | null;
  placeholder: string;
  maskChar: string | null;
  killRing: string;
  undoStack: TextInputSnapshot[];
  redoStack: TextInputSnapshot[];
  maxHistory: number;
}

export interface CreateTextInputOptions {
  initialValue?: string;
  cursor?: number;
  viewportWidth?: number;
  maxLength?: number | null;
  placeholder?: string;
  maskChar?: string | null;
  maxHistory?: number;
}

export interface RenderTextInputOptions {
  width?: number;
  focused?: boolean;
  prompt?: string;
}

export interface ConfirmDialogState {
  title: string;
  message: string;
  confirmLabel: string;
  cancelLabel: string;
  destructive: boolean;
  focusedButton: "confirm" | "cancel";
  status: "open" | "confirmed" | "cancelled";
}

export interface CreateConfirmDialogOptions {
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  destructive?: boolean;
  defaultFocus?: "confirm" | "cancel";
}

export type ModalDialogKind = "alert" | "confirm" | "prompt";
export type ModalDialogStatus = "open" | "confirmed" | "submitted" | "cancelled";

export interface ModalDialogState {
  kind: ModalDialogKind;
  title: string;
  message: string;
  status: ModalDialogStatus;
  dismissible: boolean;
  bodyScrollOffset: number;
  confirmLabel: string;
  cancelLabel: string;
  destructive: boolean;
  focusedButton: "confirm" | "cancel";
  input: TextInputState | null;
  validationError: string | null;
  submittedValue: string | null;
}

export interface CreateModalDialogOptions {
  kind: ModalDialogKind;
  title: string;
  message: string;
  dismissible?: boolean;
  confirmLabel?: string;
  cancelLabel?: string;
  destructive?: boolean;
  defaultFocus?: "confirm" | "cancel";
  input?: CreateTextInputOptions;
}

export interface RenderModalOptions {
  width: number;
  maxHeight?: number;
  focused?: boolean;
}

function clampPositiveInt(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1) {
    return fallback;
  }
  return Math.floor(value);
}

function clampNonNegativeInt(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

function sanitizeSingleLine(text: string): string {
  return text.replace(/[\r\n\t]+/g, " ");
}

function displayGrapheme(grapheme: string, maskChar: string | null): string {
  return maskChar ? maskChar : grapheme;
}

function displayWidthOf(grapheme: string, maskChar: string | null): number {
  const shown = displayGrapheme(grapheme, maskChar);
  return Math.max(1, graphemeWidth(shown));
}

function isWordGrapheme(grapheme: string): boolean {
  return /[\p{L}\p{N}_]/u.test(grapheme);
}

function isWhitespaceGrapheme(grapheme: string): boolean {
  return /^\s+$/u.test(grapheme);
}

function pushUndo(state: TextInputState): TextInputSnapshot[] {
  const snapshot: TextInputSnapshot = { value: state.value, cursor: state.cursor };
  const next = [...state.undoStack, snapshot];
  if (next.length > state.maxHistory) {
    return next.slice(next.length - state.maxHistory);
  }
  return next;
}

export function reconcileTextInputScroll(
  state: TextInputState,
  viewportWidthOverride?: number,
): TextInputState {
  const viewportWidth = clampPositiveInt(viewportWidthOverride ?? state.viewportWidth, 20);
  const graphemes = splitGraphemes(state.value);
  const cursor = Math.max(0, Math.min(state.cursor, graphemes.length));
  let scrollOffset = Math.max(0, Math.min(state.scrollOffset, graphemes.length));

  if (cursor < scrollOffset) {
    scrollOffset = cursor;
  }

  // Reserve 1 cell for cursor block when at EOL, and up to 2 cells if scroll indicators may appear.
  const measureRangeWidth = (from: number, to: number): number => {
    let w = 0;
    for (let i = from; i < to; i++) {
      w += displayWidthOf(graphemes[i]!, state.maskChar);
    }
    return w;
  };

  const cursorCellWidth =
    cursor < graphemes.length ? displayWidthOf(graphemes[cursor]!, state.maskChar) : 1;

  // Advance scrollOffset until the cursor fits cleanly within viewportWidth.
  while (scrollOffset < cursor) {
    const leftIndicator = scrollOffset > 0 ? 1 : 0;
    const widthBeforeCursor = measureRangeWidth(scrollOffset, cursor);
    const needed = leftIndicator + widthBeforeCursor + cursorCellWidth;
    if (needed <= viewportWidth) break;
    scrollOffset += 1;
  }

  return {
    ...state,
    cursor,
    scrollOffset,
    viewportWidth,
  };
}

export function createTextInputState(options?: CreateTextInputOptions): TextInputState {
  const viewportWidth = clampPositiveInt(options?.viewportWidth, 32);
  const maxHistory = clampPositiveInt(options?.maxHistory, 100);
  const maxLength =
    options?.maxLength !== undefined && options.maxLength !== null
      ? clampNonNegativeInt(options.maxLength)
      : null;

  const rawInitial = sanitizeSingleLine(options?.initialValue ?? "");
  let graphemes = splitGraphemes(rawInitial);
  if (maxLength !== null && graphemes.length > maxLength) {
    graphemes = graphemes.slice(0, maxLength);
  }
  const value = graphemes.join("");
  const cursor =
    options?.cursor !== undefined
      ? Math.max(0, Math.min(Math.floor(options.cursor), graphemes.length))
      : graphemes.length;

  const maskChar =
    options?.maskChar && splitGraphemes(options.maskChar).length > 0
      ? splitGraphemes(options.maskChar)[0]!
      : null;

  return reconcileTextInputScroll({
    value,
    cursor,
    scrollOffset: 0,
    viewportWidth,
    maxLength,
    placeholder: options?.placeholder ?? "",
    maskChar,
    killRing: "",
    undoStack: [],
    redoStack: [],
    maxHistory,
  });
}

export function insertText(state: TextInputState, rawText: string): TextInputState {
  const cleaned = sanitizeSingleLine(rawText);
  const inserted = splitGraphemes(cleaned);
  if (inserted.length === 0) return state;

  const graphemes = splitGraphemes(state.value);
  let allowed = inserted;
  if (state.maxLength !== null) {
    const remaining = Math.max(0, state.maxLength - graphemes.length);
    if (remaining === 0) return state;
    allowed = inserted.slice(0, remaining);
  }

  const nextGraphemes = [
    ...graphemes.slice(0, state.cursor),
    ...allowed,
    ...graphemes.slice(state.cursor),
  ];

  return reconcileTextInputScroll({
    ...state,
    value: nextGraphemes.join(""),
    cursor: state.cursor + allowed.length,
    undoStack: pushUndo(state),
    redoStack: [],
  });
}

export function moveCursorLeft(state: TextInputState): TextInputState {
  if (state.cursor <= 0) return state;
  return reconcileTextInputScroll({ ...state, cursor: state.cursor - 1 });
}

export function moveCursorRight(state: TextInputState): TextInputState {
  const len = splitGraphemes(state.value).length;
  if (state.cursor >= len) return state;
  return reconcileTextInputScroll({ ...state, cursor: state.cursor + 1 });
}

export function moveCursorHome(state: TextInputState): TextInputState {
  if (state.cursor === 0 && state.scrollOffset === 0) return state;
  return reconcileTextInputScroll({ ...state, cursor: 0 });
}

export function moveCursorEnd(state: TextInputState): TextInputState {
  const len = splitGraphemes(state.value).length;
  if (state.cursor === len) return state;
  return reconcileTextInputScroll({ ...state, cursor: len });
}

export function findPreviousWordBoundary(graphemes: readonly string[], cursor: number): number {
  let idx = Math.max(0, Math.min(cursor, graphemes.length));
  if (idx === 0) return 0;

  // Skip whitespace left of cursor
  while (idx > 0 && isWhitespaceGrapheme(graphemes[idx - 1]!)) {
    idx -= 1;
  }
  if (idx === 0) return 0;

  // Consume one contiguous class (word chars or punctuation)
  const targetIsWord = isWordGrapheme(graphemes[idx - 1]!);
  while (
    idx > 0 &&
    !isWhitespaceGrapheme(graphemes[idx - 1]!) &&
    isWordGrapheme(graphemes[idx - 1]!) === targetIsWord
  ) {
    idx -= 1;
  }
  return idx;
}

export function findNextWordBoundary(graphemes: readonly string[], cursor: number): number {
  const len = graphemes.length;
  let idx = Math.max(0, Math.min(cursor, len));
  if (idx >= len) return len;

  // Skip whitespace right of cursor
  while (idx < len && isWhitespaceGrapheme(graphemes[idx]!)) {
    idx += 1;
  }
  if (idx >= len) return len;

  const targetIsWord = isWordGrapheme(graphemes[idx]!);
  while (
    idx < len &&
    !isWhitespaceGrapheme(graphemes[idx]!) &&
    isWordGrapheme(graphemes[idx]!) === targetIsWord
  ) {
    idx += 1;
  }
  return idx;
}

export function moveWordLeft(state: TextInputState): TextInputState {
  const graphemes = splitGraphemes(state.value);
  const nextCursor = findPreviousWordBoundary(graphemes, state.cursor);
  if (nextCursor === state.cursor) return state;
  return reconcileTextInputScroll({ ...state, cursor: nextCursor });
}

export function moveWordRight(state: TextInputState): TextInputState {
  const graphemes = splitGraphemes(state.value);
  const nextCursor = findNextWordBoundary(graphemes, state.cursor);
  if (nextCursor === state.cursor) return state;
  return reconcileTextInputScroll({ ...state, cursor: nextCursor });
}

export function deleteBackward(state: TextInputState): TextInputState {
  if (state.cursor <= 0) return state;
  const graphemes = splitGraphemes(state.value);
  const nextGraphemes = [
    ...graphemes.slice(0, state.cursor - 1),
    ...graphemes.slice(state.cursor),
  ];
  return reconcileTextInputScroll({
    ...state,
    value: nextGraphemes.join(""),
    cursor: state.cursor - 1,
    undoStack: pushUndo(state),
    redoStack: [],
  });
}

export function deleteForward(state: TextInputState): TextInputState {
  const graphemes = splitGraphemes(state.value);
  if (state.cursor >= graphemes.length) return state;
  const nextGraphemes = [
    ...graphemes.slice(0, state.cursor),
    ...graphemes.slice(state.cursor + 1),
  ];
  return reconcileTextInputScroll({
    ...state,
    value: nextGraphemes.join(""),
    undoStack: pushUndo(state),
    redoStack: [],
  });
}

export function deleteWordBackward(state: TextInputState): TextInputState {
  const graphemes = splitGraphemes(state.value);
  const target = findPreviousWordBoundary(graphemes, state.cursor);
  if (target === state.cursor) return state;
  const killed = graphemes.slice(target, state.cursor).join("");
  const nextGraphemes = [...graphemes.slice(0, target), ...graphemes.slice(state.cursor)];
  return reconcileTextInputScroll({
    ...state,
    value: nextGraphemes.join(""),
    cursor: target,
    killRing: killed,
    undoStack: pushUndo(state),
    redoStack: [],
  });
}

export function deleteWordForward(state: TextInputState): TextInputState {
  const graphemes = splitGraphemes(state.value);
  const target = findNextWordBoundary(graphemes, state.cursor);
  if (target === state.cursor) return state;
  const killed = graphemes.slice(state.cursor, target).join("");
  const nextGraphemes = [...graphemes.slice(0, state.cursor), ...graphemes.slice(target)];
  return reconcileTextInputScroll({
    ...state,
    value: nextGraphemes.join(""),
    killRing: killed,
    undoStack: pushUndo(state),
    redoStack: [],
  });
}

export function killToLineEnd(state: TextInputState): TextInputState {
  const graphemes = splitGraphemes(state.value);
  if (state.cursor >= graphemes.length) return state;
  const killed = graphemes.slice(state.cursor).join("");
  return reconcileTextInputScroll({
    ...state,
    value: graphemes.slice(0, state.cursor).join(""),
    killRing: killed,
    undoStack: pushUndo(state),
    redoStack: [],
  });
}

export function killToLineStart(state: TextInputState): TextInputState {
  if (state.cursor <= 0) return state;
  const graphemes = splitGraphemes(state.value);
  const killed = graphemes.slice(0, state.cursor).join("");
  return reconcileTextInputScroll({
    ...state,
    value: graphemes.slice(state.cursor).join(""),
    cursor: 0,
    killRing: killed,
    undoStack: pushUndo(state),
    redoStack: [],
  });
}

export function yankKilledText(state: TextInputState): TextInputState {
  if (!state.killRing) return state;
  return insertText(state, state.killRing);
}

export function undoTextInput(state: TextInputState): TextInputState {
  if (state.undoStack.length === 0) return state;
  const previous = state.undoStack[state.undoStack.length - 1]!;
  const currentSnapshot: TextInputSnapshot = { value: state.value, cursor: state.cursor };
  const nextRedo = [...state.redoStack, currentSnapshot];
  return reconcileTextInputScroll({
    ...state,
    value: previous.value,
    cursor: previous.cursor,
    undoStack: state.undoStack.slice(0, -1),
    redoStack: nextRedo.slice(-state.maxHistory),
  });
}

export function redoTextInput(state: TextInputState): TextInputState {
  if (state.redoStack.length === 0) return state;
  const restored = state.redoStack[state.redoStack.length - 1]!;
  const currentSnapshot: TextInputSnapshot = { value: state.value, cursor: state.cursor };
  const nextUndo = [...state.undoStack, currentSnapshot];
  return reconcileTextInputScroll({
    ...state,
    value: restored.value,
    cursor: restored.cursor,
    undoStack: nextUndo.slice(-state.maxHistory),
    redoStack: state.redoStack.slice(0, -1),
  });
}

export function handleTextInputKey(state: TextInputState, key: KeyEvent): TextInputState {
  if (key.ctrl && !key.alt) {
    switch (key.name) {
      case "a":
        return moveCursorHome(state);
      case "e":
        return moveCursorEnd(state);
      case "b":
        return moveCursorLeft(state);
      case "f":
        return moveCursorRight(state);
      case "left":
        return moveWordLeft(state);
      case "right":
        return moveWordRight(state);
      case "d":
        return deleteForward(state);
      case "h":
        return deleteBackward(state);
      case "k":
        return killToLineEnd(state);
      case "u":
        return killToLineStart(state);
      case "w":
        return deleteWordBackward(state);
      case "y":
        return yankKilledText(state);
      case "z":
        return undoTextInput(state);
      case "r":
        return redoTextInput(state);
      default:
        return state;
    }
  }

  if (key.alt && !key.ctrl) {
    switch (key.name) {
      case "b":
      case "left":
        return moveWordLeft(state);
      case "f":
      case "right":
        return moveWordRight(state);
      case "d":
        return deleteWordForward(state);
      case "backspace":
        return deleteWordBackward(state);
      case "z":
        return redoTextInput(state);
      default:
        return state;
    }
  }

  switch (key.name) {
    case "left":
      return moveCursorLeft(state);
    case "right":
      return moveCursorRight(state);
    case "home":
      return moveCursorHome(state);
    case "end":
      return moveCursorEnd(state);
    case "backspace":
      return deleteBackward(state);
    case "delete":
      return deleteForward(state);
    case "return":
    case "escape":
    case "tab":
    case "up":
    case "down":
    case "pageup":
    case "pagedown":
    case "unknown":
      return state;
    default: {
      const text = key.raw || key.name;
      if (!text || text.charCodeAt(0) < 0x20 || text === "\x7f") return state;
      return insertText(state, text);
    }
  }
}

export function renderTextInputLine(
  state: TextInputState,
  options?: RenderTextInputOptions,
): string {
  const prompt = options?.prompt ?? "";
  const promptWidth = visibleLength(prompt);
  const totalWidth = clampPositiveInt(options?.width ?? promptWidth + state.viewportWidth, 1);
  const focused = options?.focused ?? true;

  if (totalWidth <= promptWidth) {
    return fitExactWidth(prompt, totalWidth, "");
  }

  const fieldWidth = totalWidth - promptWidth;
  const synced = reconcileTextInputScroll(state, fieldWidth);
  const graphemes = splitGraphemes(synced.value);

  if (graphemes.length === 0) {
    if (focused) {
      const placeholderGraphemes = splitGraphemes(synced.placeholder);
      if (placeholderGraphemes.length > 0 && fieldWidth >= 1) {
        const first = placeholderGraphemes[0]!;
        const rest = placeholderGraphemes.slice(1).join("");
        const rendered = `${style.inverse}${first}${style.reset}${fg.gray}${rest}${style.reset}`;
        return prompt + fitExactWidth(rendered, fieldWidth, "");
      }
      const cursorBlock = `${style.inverse} ${style.reset}`;
      return prompt + fitExactWidth(cursorBlock, fieldWidth, "");
    }
    const dimPlaceholder = synced.placeholder ? `${fg.gray}${synced.placeholder}${style.reset}` : "";
    return prompt + fitExactWidth(dimPlaceholder, fieldWidth, "\u2026");
  }

  const hasLeftOverflow = synced.scrollOffset > 0;
  let used = hasLeftOverflow ? 1 : 0;
  let out = hasLeftOverflow ? `${fg.gray}\u2039${style.reset}` : "";

  // Check whether remaining text overflows right edge
  let idx = synced.scrollOffset;
  let renderedCursor = false;

  while (idx < graphemes.length) {
    const g = displayGrapheme(graphemes[idx]!, synced.maskChar);
    const w = Math.max(1, graphemeWidth(g));
    const moreAfter = idx + 1 < graphemes.length;
    const reserveRight = moreAfter && idx + 1 !== synced.cursor ? 1 : 0;

    if (used + w + reserveRight > fieldWidth) {
      break;
    }

    if (focused && idx === synced.cursor) {
      out += `${style.inverse}${g}${style.reset}`;
      renderedCursor = true;
    } else {
      out += g;
    }
    used += w;
    idx += 1;
  }

  const hasRightOverflow = idx < graphemes.length;
  if (focused && !renderedCursor && synced.cursor === graphemes.length && used < fieldWidth) {
    out += `${style.inverse} ${style.reset}`;
    used += 1;
  }

  if (hasRightOverflow && used < fieldWidth) {
    if (fieldWidth - used > 1) {
      out += " ".repeat(fieldWidth - used - 1);
      used = fieldWidth - 1;
    }
    out += `${fg.gray}\u203a${style.reset}`;
    used += 1;
  }

  if (used < fieldWidth) {
    out += " ".repeat(fieldWidth - used);
  }

  return prompt + fitExactWidth(out, fieldWidth, "");
}

// ---------------------------------------------------------------------------
// Confirmation prompt & modal dialog models
// ---------------------------------------------------------------------------

export function wrapTextToWidth(text: string, width: number): string[] {
  const maxCols = clampPositiveInt(width, 1);
  const paragraphs = text.split(/\r?\n/);
  const lines: string[] = [];

  for (const para of paragraphs) {
    const trimmed = para.trimEnd();
    if (!trimmed) {
      lines.push("");
      continue;
    }

    const words = trimmed.split(/ +/);
    let current = "";
    let currentWidth = 0;

    for (const word of words) {
      const wordWidth = visibleLength(word);
      if (currentWidth === 0) {
        if (wordWidth <= maxCols) {
          current = word;
          currentWidth = wordWidth;
        } else {
          // Hard-wrap oversized single token on grapheme boundaries
          let chunk = "";
          let chunkWidth = 0;
          for (const g of splitGraphemes(word)) {
            const gw = Math.max(1, graphemeWidth(g));
            if (chunkWidth + gw > maxCols && chunkWidth > 0) {
              lines.push(chunk);
              chunk = g;
              chunkWidth = gw;
            } else {
              chunk += g;
              chunkWidth += gw;
            }
          }
          current = chunk;
          currentWidth = chunkWidth;
        }
      } else if (currentWidth + 1 + wordWidth <= maxCols) {
        current += " " + word;
        currentWidth += 1 + wordWidth;
      } else {
        lines.push(current);
        if (wordWidth <= maxCols) {
          current = word;
          currentWidth = wordWidth;
        } else {
          let chunk = "";
          let chunkWidth = 0;
          for (const g of splitGraphemes(word)) {
            const gw = Math.max(1, graphemeWidth(g));
            if (chunkWidth + gw > maxCols && chunkWidth > 0) {
              lines.push(chunk);
              chunk = g;
              chunkWidth = gw;
            } else {
              chunk += g;
              chunkWidth += gw;
            }
          }
          current = chunk;
          currentWidth = chunkWidth;
        }
      }
    }

    if (currentWidth > 0) {
      lines.push(current);
    }
  }

  return lines.length > 0 ? lines : [""];
}

export function createConfirmDialog(options: CreateConfirmDialogOptions): ConfirmDialogState {
  const destructive = options.destructive ?? false;
  const defaultFocus = options.defaultFocus ?? (destructive ? "cancel" : "confirm");
  return {
    title: options.title.trim() || "Confirm",
    message: options.message,
    confirmLabel: options.confirmLabel?.trim() || "Confirm",
    cancelLabel: options.cancelLabel?.trim() || "Cancel",
    destructive,
    focusedButton: defaultFocus,
    status: "open",
  };
}

export function handleConfirmDialogKey(
  state: ConfirmDialogState,
  key: KeyEvent,
): ConfirmDialogState {
  if (state.status !== "open") return state;

  const lower = key.name.toLowerCase();
  if (key.name === "escape" || lower === "n") {
    return { ...state, focusedButton: "cancel", status: "cancelled" };
  }
  if (lower === "y") {
    return { ...state, focusedButton: "confirm", status: "confirmed" };
  }
  if (
    key.name === "left" ||
    key.name === "right" ||
    key.name === "tab" ||
    lower === "h" ||
    lower === "l"
  ) {
    return {
      ...state,
      focusedButton: state.focusedButton === "confirm" ? "cancel" : "confirm",
    };
  }
  if (key.name === "return" || key.name === " ") {
    return {
      ...state,
      status: state.focusedButton === "confirm" ? "confirmed" : "cancelled",
    };
  }
  return state;
}

export function createModalDialog(options: CreateModalDialogOptions): ModalDialogState {
  const destructive = options.destructive ?? false;
  const focusedButton =
    options.kind === "alert"
      ? "confirm"
      : (options.defaultFocus ?? (destructive ? "cancel" : "confirm"));
  const confirmLabel =
    options.confirmLabel?.trim() || (options.kind === "alert" ? "OK" : "Confirm");
  const cancelLabel = options.cancelLabel?.trim() || "Cancel";

  return {
    kind: options.kind,
    title: options.title.trim() || "Dialog",
    message: options.message,
    status: "open",
    dismissible: options.dismissible ?? true,
    bodyScrollOffset: 0,
    confirmLabel,
    cancelLabel,
    destructive,
    focusedButton,
    input: options.kind === "prompt" ? createTextInputState(options.input) : null,
    validationError: null,
    submittedValue: null,
  };
}

export function handleModalKey(
  state: ModalDialogState,
  key: KeyEvent,
  validate?: (value: string) => string | null,
): ModalDialogState {
  if (state.status !== "open") return state;

  if (key.name === "escape") {
    if (!state.dismissible) return state;
    return { ...state, status: "cancelled" };
  }

  // Body scrolling works across all modal kinds
  if (key.name === "up") {
    return { ...state, bodyScrollOffset: Math.max(0, state.bodyScrollOffset - 1) };
  }
  if (key.name === "down") {
    return { ...state, bodyScrollOffset: state.bodyScrollOffset + 1 };
  }
  if (key.name === "pageup") {
    return { ...state, bodyScrollOffset: Math.max(0, state.bodyScrollOffset - 5) };
  }
  if (key.name === "pagedown") {
    return { ...state, bodyScrollOffset: state.bodyScrollOffset + 5 };
  }

  if (state.kind === "alert") {
    if (key.name === "return" || key.name === " ") {
      return { ...state, status: "confirmed" };
    }
    return state;
  }

  if (state.kind === "confirm") {
    const confirmState: ConfirmDialogState = {
      title: state.title,
      message: state.message,
      confirmLabel: state.confirmLabel,
      cancelLabel: state.cancelLabel,
      destructive: state.destructive,
      focusedButton: state.focusedButton,
      status: "open",
    };
    const next = handleConfirmDialogKey(confirmState, key);
    return {
      ...state,
      focusedButton: next.focusedButton,
      status: next.status,
    };
  }

  // Prompt mode
  if (key.name === "return") {
    const val = state.input?.value ?? "";
    const err = validate ? validate(val) : null;
    if (err) {
      return { ...state, validationError: err };
    }
    return {
      ...state,
      validationError: null,
      status: "submitted",
      submittedValue: val,
    };
  }

  if (!state.input) return state;
  const nextInput = handleTextInputKey(state.input, key);
  if (nextInput === state.input) return state;
  return {
    ...state,
    input: nextInput,
    validationError: nextInput.value !== state.input.value ? null : state.validationError,
  };
}

function renderBoxLine(innerText: string, innerWidth: number, borderColor: string): string {
  const padded = fitExactWidth(innerText, innerWidth, "\u2026");
  return `${borderColor}\u2502${style.reset} ${padded} ${borderColor}\u2502${style.reset}`;
}

export function renderConfirmDialog(
  state: ConfirmDialogState,
  options: RenderModalOptions,
): string[] {
  const modal: ModalDialogState = {
    kind: "confirm",
    title: state.title,
    message: state.message,
    status: state.status,
    dismissible: true,
    bodyScrollOffset: 0,
    confirmLabel: state.confirmLabel,
    cancelLabel: state.cancelLabel,
    destructive: state.destructive,
    focusedButton: state.focusedButton,
    input: null,
    validationError: null,
    submittedValue: null,
  };
  return renderModalDialog(modal, options);
}

export function renderModalDialog(
  state: ModalDialogState,
  options: RenderModalOptions,
): string[] {
  const width = Math.max(12, clampPositiveInt(options.width, 48));
  const innerWidth = Math.max(1, width - 4);
  const borderColor = state.destructive ? fg.red : fg.cyan;
  const focused = options.focused ?? true;

  // Top border with title
  const rawTitle = ` ${state.title} `;
  const maxTitleWidth = Math.max(1, width - 4);
  const trimmedTitle =
    visibleLength(rawTitle) > maxTitleWidth
      ? fitExactWidth(rawTitle, maxTitleWidth, "\u2026").trimEnd()
      : rawTitle;
  const remainingTop = Math.max(0, width - 2 - visibleLength(trimmedTitle));
  const leftFill = Math.min(1, remainingTop);
  const rightFill = Math.max(0, remainingTop - leftFill);
  const topLine =
    `${borderColor}\u256d${"\u2500".repeat(leftFill)}${style.reset}` +
    `${style.bold}${trimmedTitle}${style.reset}` +
    `${borderColor}${"\u2500".repeat(rightFill)}\u256e${style.reset}`;

  const bottomLine = `${borderColor}\u2570${"\u2500".repeat(width - 2)}\u256f${style.reset}`;

  const wrappedBody = wrapTextToWidth(state.message, innerWidth);

  // Reserve rows for chrome (top, bottom, footer buttons, optional prompt input + error)
  const extraRows =
    (state.kind === "prompt" ? 2 : 0) + (state.validationError ? 1 : 0) + 2; // blank + buttons
  const maxHeight = options.maxHeight ? Math.max(6, Math.floor(options.maxHeight)) : null;
  const maxBodyRows =
    maxHeight !== null ? Math.max(1, maxHeight - 2 - extraRows) : wrappedBody.length;

  const maxOffset = Math.max(0, wrappedBody.length - maxBodyRows);
  const scrollOffset = Math.min(state.bodyScrollOffset, maxOffset);
  const visibleBody = wrappedBody.slice(scrollOffset, scrollOffset + maxBodyRows);

  const lines: string[] = [topLine];
  for (let i = 0; i < visibleBody.length; i++) {
    let row = visibleBody[i]!;
    if (i === 0 && scrollOffset > 0 && innerWidth >= 6) {
      row = fitExactWidth(row, innerWidth - 2, "\u2026").trimEnd();
      row = fitExactWidth(row, innerWidth - 1, "") + `${fg.gray}\u25b2${style.reset}`;
    } else if (
      i === visibleBody.length - 1 &&
      scrollOffset + maxBodyRows < wrappedBody.length &&
      innerWidth >= 6
    ) {
      row = fitExactWidth(row, innerWidth - 2, "\u2026").trimEnd();
      row = fitExactWidth(row, innerWidth - 1, "") + `${fg.gray}\u25bc${style.reset}`;
    }
    lines.push(renderBoxLine(row, innerWidth, borderColor));
  }

  if (state.kind === "prompt" && state.input) {
    lines.push(renderBoxLine("", innerWidth, borderColor));
    const inputLine = renderTextInputLine(state.input, {
      width: innerWidth,
      focused,
      prompt: `${fg.cyan}> ${style.reset}`,
    });
    lines.push(renderBoxLine(inputLine, innerWidth, borderColor));
    if (state.validationError) {
      lines.push(
        renderBoxLine(`${fg.red}! ${state.validationError}${style.reset}`, innerWidth, borderColor),
      );
    }
  }

  lines.push(renderBoxLine("", innerWidth, borderColor));

  let footer: string;
  if (state.kind === "alert") {
    const okBtn = `${style.inverse} [ ${state.confirmLabel} ] ${style.reset}`;
    footer = `${okBtn}  ${fg.gray}Enter/Esc${style.reset}`;
  } else if (state.kind === "confirm") {
    const confirmColor = state.destructive ? fg.red : fg.green;
    const confirmBtn =
      state.focusedButton === "confirm"
        ? `${style.inverse}${confirmColor} [ ${state.confirmLabel} ] ${style.reset}`
        : `[ ${state.confirmLabel} ]`;
    const cancelBtn =
      state.focusedButton === "cancel"
        ? `${style.inverse} [ ${state.cancelLabel} ] ${style.reset}`
        : `[ ${state.cancelLabel} ]`;
    footer = `${confirmBtn}  ${cancelBtn}  ${fg.gray}(y/n)${style.reset}`;
  } else {
    footer = `${fg.green}[Enter] ${state.confirmLabel}${style.reset}  ${fg.gray}[Esc] ${state.cancelLabel}${style.reset}`;
  }

  lines.push(renderBoxLine(footer, innerWidth, borderColor));
  lines.push(bottomLine);

  return lines.map((line) => fitExactWidth(line, width, ""));
}

export function composeModalOverlay(
  backgroundLines: readonly string[],
  modalLines: readonly string[],
  viewport: { width: number; height: number },
): string[] {
  const width = clampPositiveInt(viewport.width, 40);
  const height = clampPositiveInt(viewport.height, 12);

  const canvas: string[] = [];
  for (let r = 0; r < height; r++) {
    canvas.push(fitExactWidth(backgroundLines[r] ?? "", width, ""));
  }

  if (modalLines.length === 0) return canvas;

  const modalHeight = Math.min(modalLines.length, height);
  const modalWidth = Math.min(visibleLength(modalLines[0]!), width);
  const topRow = Math.max(0, Math.floor((height - modalHeight) / 2));
  const leftCol = Math.max(0, Math.floor((width - modalWidth) / 2));
  const rightCols = Math.max(0, width - leftCol - modalWidth);

  for (let i = 0; i < modalHeight; i++) {
    const rowIdx = topRow + i;
    const modalRow = fitExactWidth(modalLines[i]!, modalWidth, "");
    const leftPad = leftCol > 0 ? " ".repeat(leftCol) : "";
    const rightPad = rightCols > 0 ? " ".repeat(rightCols) : "";
    canvas[rowIdx] = fitExactWidth(`${leftPad}${modalRow}${rightPad}`, width, "");
  }

  return canvas;
}

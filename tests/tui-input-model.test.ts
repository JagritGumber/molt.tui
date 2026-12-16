import { describe, expect, test } from "bun:test";
import { stripAnsi, visibleLength } from "../src/tui/ansi.ts";
import type { KeyEvent } from "../src/tui/input.ts";
import {
  composeModalOverlay,
  createConfirmDialog,
  createModalDialog,
  createTextInputState,
  deleteBackward,
  deleteForward,
  deleteWordBackward,
  deleteWordForward,
  handleConfirmDialogKey,
  handleModalKey,
  handleTextInputKey,
  insertText,
  killToLineEnd,
  killToLineStart,
  moveCursorEnd,
  moveCursorHome,
  moveCursorLeft,
  moveCursorRight,
  moveWordLeft,
  moveWordRight,
  redoTextInput,
  renderConfirmDialog,
  renderModalDialog,
  renderTextInputLine,
  undoTextInput,
  yankKilledText,
} from "../src/tui/input-model.ts";

function makeKey(
  name: string,
  mods?: Partial<Pick<KeyEvent, "ctrl" | "shift" | "alt" | "raw">>,
): KeyEvent {
  return {
    name,
    ctrl: mods?.ctrl ?? false,
    shift: mods?.shift ?? false,
    alt: mods?.alt ?? false,
    raw: mods?.raw ?? (name.length === 1 ? name : ""),
  };
}

describe("inline text-input cursor editor model", () => {
  test("handles UTF-8 grapheme movement, wide CJK/emoji, and maxLength safely", () => {
    let state = createTextInputState({
      initialValue: "hi 🚀 日本",
      viewportWidth: 20,
      maxLength: 8,
    });
    // Graphemes: ['h', 'i', ' ', '🚀', ' ', '日', '本'] -> length 7
    expect(state.cursor).toBe(7);

    state = moveCursorLeft(state); // before '本'
    state = moveCursorLeft(state); // before '日'
    state = insertText(state, "✨extra"); // only 1 slot left (maxLength=8)
    expect(state.value).toBe("hi 🚀 ✨日本");
    expect(state.cursor).toBe(6);

    state = deleteBackward(state); // removes ✨ cleanly without splitting surrogates
    expect(state.value).toBe("hi 🚀 日本");
    expect(state.cursor).toBe(5);

    state = moveCursorHome(state);
    expect(state.cursor).toBe(0);
    state = deleteForward(state); // removes 'h'
    expect(state.value).toBe("i 🚀 日本");

    state = moveCursorEnd(state);
    expect(state.cursor).toBe(6);
    state = moveCursorRight(state); // no-op at end
    expect(state.cursor).toBe(6);
  });

  test("supports word-jump, kill-line, yank, and undo/redo history", () => {
    let state = createTextInputState({ initialValue: "alpha beta-gamma delta" });
    expect(state.cursor).toBe(22);

    state = moveWordLeft(state); // before "delta"
    expect(state.cursor).toBe(17);
    state = moveWordLeft(state); // before "gamma"
    expect(state.cursor).toBe(11);
    state = moveWordRight(state); // after "gamma"
    expect(state.cursor).toBe(16);

    // Kill to end of line (Ctrl+K)
    state = killToLineEnd(state);
    expect(state.value).toBe("alpha beta-gamma");
    expect(state.killRing).toBe(" delta");

    // Kill to start of line (Ctrl+U) from mid-line
    state = moveWordLeft(state); // before "gamma" (pos 11)
    state = killToLineStart(state);
    expect(state.value).toBe("gamma");
    expect(state.cursor).toBe(0);
    expect(state.killRing).toBe("alpha beta-");

    // Yank killed text back
    state = yankKilledText(state);
    expect(state.value).toBe("alpha beta-gamma");

    // Delete word backward (Ctrl+W) & forward (Alt+D)
    state = deleteWordBackward(state); // deletes "-"
    expect(state.value).toBe("alpha betagamma");
    state = moveCursorHome(state);
    state = deleteWordForward(state); // deletes "alpha"
    expect(state.value).toBe(" betagamma");

    // Undo and redo restore exact value and cursor
    const beforeUndo = state.value;
    state = undoTextInput(state);
    expect(state.value).toBe("alpha betagamma");
    state = undoTextInput(state);
    expect(state.value).toBe("alpha beta-gamma");
    state = redoTextInput(state);
    expect(state.value).toBe("alpha betagamma");
    state = redoTextInput(state);
    expect(state.value).toBe(beforeUndo);
  });

  test("dispatches keyboard shortcuts and keeps bounded viewport scroll exact-width", () => {
    let state = createTextInputState({
      initialValue: "deterministic-offline-retry-queue-editor",
      viewportWidth: 14,
    });

    // Cursor is at end -> scrolled right with left overflow marker
    const endLine = renderTextInputLine(state, { width: 16, prompt: "> " });
    expect(visibleLength(endLine)).toBe(16);
    expect(stripAnsi(endLine)).toContain("\u2039");

    // Jump to Home via Ctrl+A -> scrolled to 0 with right overflow marker
    state = handleTextInputKey(state, makeKey("a", { ctrl: true }));
    expect(state.cursor).toBe(0);
    expect(state.scrollOffset).toBe(0);
    const startLine = renderTextInputLine(state, { width: 16, prompt: "> " });
    expect(visibleLength(startLine)).toBe(16);
    expect(stripAnsi(startLine)).toContain("\u203a");

    // Type text and kill via Ctrl+K, then undo via Ctrl+Z
    state = handleTextInputKey(state, makeKey("X", { raw: "X" }));
    expect(state.value.startsWith("Xdeterministic")).toBe(true);
    state = handleTextInputKey(state, makeKey("k", { ctrl: true }));
    expect(state.value).toBe("X");
    state = handleTextInputKey(state, makeKey("z", { ctrl: true }));
    expect(state.value.startsWith("Xdeterministic")).toBe(true);

    // Empty input with placeholder renders exact width
    const empty = createTextInputState({ placeholder: "Enter draft ID", viewportWidth: 12 });
    const emptyFocused = renderTextInputLine(empty, { width: 14, prompt: "> ", focused: true });
    const emptyBlurred = renderTextInputLine(empty, { width: 14, prompt: "> ", focused: false });
    expect(visibleLength(emptyFocused)).toBe(14);
    expect(visibleLength(emptyBlurred)).toBe(14);
  });
});

describe("confirmation prompt and modal dialog models", () => {
  test("confirmation dialog defaults safely on destructive actions and handles keys", () => {
    let dialog = createConfirmDialog({
      title: "Prune Dead-Letter Queue",
      message: "Remove 4 quarantined items older than 24 hours?",
      confirmLabel: "Prune",
      cancelLabel: "Keep",
      destructive: true,
    });
    expect(dialog.focusedButton).toBe("cancel");
    expect(dialog.status).toBe("open");

    dialog = handleConfirmDialogKey(dialog, makeKey("tab"));
    expect(dialog.focusedButton).toBe("confirm");

    dialog = handleConfirmDialogKey(dialog, makeKey("return"));
    expect(dialog.status).toBe("confirmed");

    const lines = renderConfirmDialog(dialog, { width: 44 });
    expect(lines.length).toBeGreaterThanOrEqual(5);
    for (const line of lines) {
      expect(visibleLength(line)).toBe(44);
    }

    // Escape cancels immediately
    const cancelled = handleConfirmDialogKey(
      createConfirmDialog({ title: "Delete", message: "Are you sure?" }),
      makeKey("escape"),
    );
    expect(cancelled.status).toBe("cancelled");
  });

  test("prompt modal validates inline input, scrolls long body, and composites overlay", () => {
    const longMessage = Array.from(
      { length: 10 },
      (_, idx) => `Line ${idx + 1}: Replay instructions for quarantined retry items.`,
    ).join("\n");

    let modal = createModalDialog({
      kind: "prompt",
      title: "Replay Filter",
      message: longMessage,
      input: { placeholder: "error-code", viewportWidth: 24 },
    });

    const validator = (val: string) => (val.trim().length < 3 ? "Enter at least 3 chars" : null);

    // Submit empty -> validation error shown, remains open
    modal = handleModalKey(modal, makeKey("return"), validator);
    expect(modal.status).toBe("open");
    expect(modal.validationError).toBe("Enter at least 3 chars");

    // Scroll body down and type valid input
    modal = handleModalKey(modal, makeKey("down"));
    expect(modal.bodyScrollOffset).toBe(1);
    for (const ch of "HTTP_503") {
      modal = handleModalKey(modal, makeKey(ch, { raw: ch }), validator);
    }
    expect(modal.validationError).toBeNull();

    // Render bounded modal at exact width and bounded height
    const modalLines = renderModalDialog(modal, { width: 42, maxHeight: 11 });
    expect(modalLines.length).toBeLessThanOrEqual(11);
    for (const line of modalLines) {
      expect(visibleLength(line)).toBe(42);
    }
    const joined = stripAnsi(modalLines.join("\n"));
    expect(joined).toContain("Replay Filter");
    expect(joined).toContain("HTTP_503");

    // Composite over 60x16 background screen at exact width
    const bgLines = Array.from({ length: 16 }, (_, i) => `row-${i} `.repeat(10));
    const composed = composeModalOverlay(bgLines, modalLines, { width: 60, height: 16 });
    expect(composed).toHaveLength(16);
    for (const line of composed) {
      expect(visibleLength(line)).toBe(60);
    }

    // Submit valid input
    modal = handleModalKey(modal, makeKey("return"), validator);
    expect(modal.status).toBe("submitted");
    expect(modal.submittedValue).toBe("HTTP_503");
  });
});

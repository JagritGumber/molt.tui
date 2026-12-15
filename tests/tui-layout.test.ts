import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import {
  fg,
  fitWidth,
  getTermSize,
  graphemeWidth,
  sliceHeadByWidth,
  sliceTailByWidth,
  stripAnsi,
  style,
  termWidth,
  visibleLength,
  wrapText,
} from "../src/tui/ansi.ts";
import { App, isTerminalTooSmall, type TermSize } from "../src/tui/app.ts";
import { drawCheatsheet, hideCheatsheet, toggleCheatsheet } from "../src/tui/cheatsheet.ts";
import {
  drawBox,
  drawDialog,
  drawHeader,
  drawStatusBar,
  drawTextArea,
  drawTextInput,
} from "../src/tui/components.ts";

describe("ANSI stripping and Unicode grapheme width", () => {
  test("strips CSI, private CSI, colon SGR, and OSC 8 hyperlinks", () => {
    const osc8 = "\x1b]8;;https://example.com\x07click here\x1b]8;;\x07";
    const oscSt = "\x1b]8;;https://example.com\x1b\\link\x1b]8;;\x1b\\";
    const privateCsi = "\x1b[?25l\x1b[38:2::255:128:0morange\x1b[0m\x1b[?25h";
    expect(stripAnsi(osc8)).toBe("click here");
    expect(stripAnsi(oscSt)).toBe("link");
    expect(stripAnsi(privateCsi)).toBe("orange");
    expect(visibleLength(osc8)).toBe(10);
    expect(visibleLength(privateCsi)).toBe(6);
  });

  test("measures CJK, combining accents, ZWJ emoji, skin tones, flags, and C1 controls accurately", () => {
    expect(termWidth("hello")).toBe(5);
    expect(termWidth("日本語")).toBe(6);
    expect(termWidth("a\u0301e\u0308")).toBe(2); // combining marks are zero-width
    expect(termWidth("\u0085\u009b\u00ad\u200b\ufeff")).toBe(0); // C1 controls, soft hyphen, ZWSP, BOM
    expect(graphemeWidth("👨‍👩‍👧‍👦")).toBe(2);
    expect(termWidth("👩‍💻")).toBe(2);
    expect(termWidth("👍🏽")).toBe(2);
    expect(termWidth("🇺🇸")).toBe(2);
    expect(termWidth("hi 👩‍💻 日本")).toBe(2 + 1 + 2 + 1 + 4);
  });

  test("fitWidth preserves grapheme clusters, strips raw newlines, and hits exact column widths", () => {
    const withNewline = "line1\nline2";
    const fittedSingle = fitWidth(withNewline, 11);
    expect(fittedSingle).not.toContain("\n");
    expect(visibleLength(fittedSingle)).toBe(11);

    // Truncating right next to a ZWJ emoji must not split the cluster
    const emojiText = "ab👩‍💻cd";
    const fit4 = fitWidth(emojiText, 4);
    expect(visibleLength(fit4)).toBe(4);
    expect(stripAnsi(fit4)).toBe("ab… ");

    // Head and tail slicing by width keep whole CJK graphemes intact
    expect(sliceHeadByWidth("日本語テスト", 5)).toBe("日本");
    expect(sliceTailByWidth("日本語テスト", 5)).toBe("スト");
  });
});

describe("Multiline wrapText hardening", () => {
  test("wraps words cleanly and preserves explicit paragraph breaks", () => {
    const wrapped = wrapText("alpha beta gamma\n\ndelta epsilon", 10);
    expect(wrapped).toEqual(["alpha beta", "gamma", "", "delta", "epsilon"]);
    for (const line of wrapped) {
      expect(visibleLength(line)).toBeLessThanOrEqual(10);
    }
  });

  test("hard-breaks long tokens and CJK/emoji without exceeding maxWidth", () => {
    const wrappedAscii = wrapText("abcdefghijklmnop", 5);
    expect(wrappedAscii).toEqual(["abcde", "fghij", "klmno", "p"]);

    const wrappedCjk = wrapText("日本語テスト", 5);
    expect(wrappedCjk).toEqual(["日本", "語テ", "スト"]);
    for (const line of wrappedCjk) {
      expect(visibleLength(line)).toBeLessThanOrEqual(5);
    }

    // Width 1 with wide chars must terminate cleanly and stay within 1 column
    const widthOne = wrapText("日a", 1);
    expect(widthOne).toEqual(["…", "a"]);
    for (const line of widthOne) {
      expect(visibleLength(line)).toBeLessThanOrEqual(1);
    }
  });

  test("propagates active ANSI SGR styles across wrapped lines and respects maxLines/ellipsis", () => {
    const colored = `${fg.brightCyan}${style.bold}hello world again${style.reset}`;
    const wrapped = wrapText(colored, 10);
    expect(wrapped).toHaveLength(3);
    expect(stripAnsi(wrapped[0]!)).toBe("hello");
    expect(stripAnsi(wrapped[1]!)).toBe("world");
    expect(stripAnsi(wrapped[2]!)).toBe("again");
    expect(wrapped[0]!).toContain(fg.brightCyan);
    expect(wrapped[0]!).toContain(style.reset);
    expect(wrapped[1]!).toContain(fg.brightCyan);
    expect(wrapped[2]!).toContain(fg.brightCyan);
  });

  test("clips wrapped output with maxLines and optional ellipsis", () => {
    const lines = wrapText("one two three four five six", 7, { maxLines: 2, ellipsis: true });
    expect(lines).toHaveLength(2);
    expect(stripAnsi(lines[1]!)).toContain("…");
    for (const line of lines) {
      expect(visibleLength(line)).toBeLessThanOrEqual(7);
    }
    expect(wrapText("anything", 0)).toEqual([]);
  });
});

describe("Narrow-terminal component rendering and resize handling", () => {
  let origWrite: typeof process.stdout.write;
  let origCols: number | undefined;
  let origRows: number | undefined;
  let captured: string[];

  function setTerm(cols: number | undefined, rows: number | undefined) {
    Object.defineProperty(process.stdout, "columns", { value: cols, configurable: true });
    Object.defineProperty(process.stdout, "rows", { value: rows, configurable: true });
  }

  function renderedSegments(): string[] {
    return captured.join("").split(/\x1b\[\d+;\d+H/).filter((s) => s.length > 0);
  }

  beforeEach(() => {
    origWrite = process.stdout.write;
    origCols = process.stdout.columns;
    origRows = process.stdout.rows;
    captured = [];
    process.stdout.write = ((chunk: string | Uint8Array) => {
      captured.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf-8"));
      return true;
    }) as unknown as typeof process.stdout.write;
  });

  afterEach(() => {
    process.stdout.write = origWrite;
    setTerm(origCols, origRows);
    hideCheatsheet();
  });

  test("getTermSize normalizes invalid/zero dimensions safely", () => {
    setTerm(0, -5);
    expect(getTermSize()).toEqual({ rows: 24, cols: 80 });
    setTerm(32.9, 12.7);
    expect(getTermSize()).toEqual({ rows: 12, cols: 32 });
  });

  test("drawBox, drawHeader, drawStatusBar, drawTextInput, drawDialog, and drawCheatsheet stay within narrow cols", () => {
    for (const [cols, rows] of [
      [8, 4],
      [14, 6],
      [24, 8],
      [40, 12],
    ] as const) {
      setTerm(cols, rows);
      captured = [];

      drawHeader();
      drawStatusBar("very long status hint text with 中文 and 👩‍💻", "screen: dashboard");
      drawBox(2, 1, cols, Math.max(2, rows - 2), "⚡ 日本語 Box Title");
      // Focus input with inputWidth === 1 edge case and wide Unicode text
      drawTextInput(3, 1, cols, "日本語テスト👩‍💻", "Key", true);
      drawTextInput(3, 1, 6, "abcdef", "Long", true); // labelCols === 6 === safeWidth -> truncated label
      drawTextInput(3, 1, 5, "abcdef", "AB", true); // "AB: " is 4 cols -> inputWidth === 1
      drawTextArea(2, 1, cols, 3, ["word1 word2 word3 word4", "日本語テスト"], 0, "⚡ Title", true);
      drawDialog("Confirm ⚡", "Delete this very long item name?", ["yes", "no"]);

      toggleCheatsheet();
      drawCheatsheet("tasks");
      hideCheatsheet();

      for (const seg of renderedSegments()) {
        expect(visibleLength(seg)).toBeLessThanOrEqual(cols);
      }
    }
  });

  test("App.handleResize notifies active screen and safely renders fallback when terminal is too small", () => {
    const app = new App();
    const seenResizes: TermSize[] = [];
    let screenRenderCount = 0;

    app.register({
      name: "demo",
      render: () => {
        screenRenderCount++;
      },
      onKey: () => {},
      onResize: (size) => {
        seenResizes.push(size);
      },
    });
    app.navigate("demo");

    // Normal terminal renders screen
    setTerm(80, 24);
    app.renderNow();
    expect(screenRenderCount).toBe(1);
    expect(app.getLastTermSize()).toEqual({ rows: 24, cols: 80 });

    // Shrink to ultra-narrow terminal -> triggers onResize and renders safe compact notice without calling screen.render
    setTerm(8, 3);
    expect(isTerminalTooSmall({ cols: 8, rows: 3 })).toBe(true);
    app.handleResize();
    expect(seenResizes).toEqual([{ rows: 3, cols: 8 }]);
    expect(app.hasPendingFullClear()).toBe(true);
    expect(app.hasPendingRender()).toBe(true);

    captured = [];
    app.renderNow();
    expect(screenRenderCount).toBe(1);
    for (const seg of renderedSegments()) {
      expect(visibleLength(seg)).toBeLessThanOrEqual(8);
    }

    // Grow back -> screen renders again
    setTerm(60, 20);
    app.handleResize();
    app.renderNow();
    expect(screenRenderCount).toBe(2);
    expect(seenResizes).toHaveLength(2);
  });
});

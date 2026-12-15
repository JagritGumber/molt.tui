import { describe, test, expect } from "bun:test";

import { stripAnsi, termWidth, visibleLength, fitWidth, fg, style } from "../src/tui/ansi.ts";
import { parseInputChunk, parseKey } from "../src/tui/input.ts";

describe("ANSI width and fitWidth", () => {
  test("strips ANSI codes and calculates visible terminal width for ASCII, CJK, and emoji", () => {
    const colored = `${fg.brightCyan}${style.bold}hello${style.reset}`;
    expect(stripAnsi(colored)).toBe("hello");
    expect(visibleLength(colored)).toBe(5);
    expect(termWidth("日本語")).toBe(6);
    expect(termWidth("a\u0301")).toBe(1); // combining acute accent is zero-width
  });

  test("pads and truncates to exact terminal column width including wide characters", () => {
    expect(visibleLength(fitWidth("hi", 6))).toBe(6);
    expect(stripAnsi(fitWidth("hi", 6))).toBe("hi    ");

    const coloredLong = `${fg.green}abcdefghij${style.reset}`;
    const fitted = fitWidth(coloredLong, 5);
    expect(visibleLength(fitted)).toBe(5);
    expect(stripAnsi(fitted)).toBe("abcd…");

    // Truncating wide CJK chars when remaining space is odd must still pad to exact width
    const cjkFitted = fitWidth("日本語テスト", 6);
    expect(visibleLength(cjkFitted)).toBe(6);
  });

  test("handles zero and tiny widths without throwing", () => {
    expect(fitWidth("anything", 0)).toBe("");
    expect(fitWidth("anything", -3)).toBe("");
    expect(visibleLength(fitWidth("abcdef", 1))).toBe(1);
  });
});

describe("keyboard escape-sequence parsing", () => {
  test("parses CSI and SS3 navigation keys, Home/End variants, and Shift+Tab", () => {
    expect(parseKey("\x1b[A", 0).name).toBe("up");
    expect(parseKey("\x1bOB", 0).name).toBe("down");
    expect(parseKey("\x1bOC", 0).name).toBe("right");
    expect(parseKey("\x1b[D", 0).name).toBe("left");
    expect(parseKey("\x1bOH", 0).name).toBe("home");
    expect(parseKey("\x1b[1~", 0).name).toBe("home");
    expect(parseKey("\x1b[4~", 0).name).toBe("end");
    expect(parseKey("\x1b[3~", 0).name).toBe("delete");
    expect(parseKey("\x1b[Z", 0)).toMatchObject({ name: "tab", shift: true });
  });

  test("consumes unrecognized CSI sequences cleanly without leaking characters", () => {
    const keys = parseInputChunk("a\x1b[1;2Ab");
    expect(keys.map((k) => k.name)).toEqual(["a", "unknown", "b"]);
  });

  test("parses control keys and plain escape", () => {
    expect(parseKey("\x03", 0)).toMatchObject({ name: "c", ctrl: true });
    expect(parseKey("\x01", 0)).toMatchObject({ name: "a", ctrl: true });
    expect(parseKey("\x1b", 0)).toMatchObject({ name: "escape", ctrl: false });
  });
});

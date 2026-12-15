// Zero-dependency ANSI escape code helpers for TUI rendering
// Works everywhere: Windows Terminal, macOS Terminal, Linux, Termux on Android

export const ESC = "\x1b[";

export const cursor = {
  hide: () => write(`${ESC}?25l`),
  show: () => write(`${ESC}?25h`),
  to: (row: number, col: number) => write(`${ESC}${row};${col}H`),
  save: () => write(`${ESC}s`),
  restore: () => write(`${ESC}u`),
};

export const screen = {
  clear: () => {
    // Clear entire screen + move home + clear scrollback
    write(`${ESC}2J${ESC}H${ESC}3J`);
  },
  clearLine: () => write(`${ESC}2K`),
  clearToEOL: () => write(`${ESC}K`),
  altBuffer: () => write(`${ESC}?1049h`),
  mainBuffer: () => write(`${ESC}?1049l`),
};

export const style = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  italic: "\x1b[3m",
  underline: "\x1b[4m",
  inverse: "\x1b[7m",
  strikethrough: "\x1b[9m",
};

export const fg = {
  black: "\x1b[30m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  blue: "\x1b[34m",
  magenta: "\x1b[35m",
  cyan: "\x1b[36m",
  white: "\x1b[37m",
  gray: "\x1b[90m",
  brightRed: "\x1b[91m",
  brightGreen: "\x1b[92m",
  brightYellow: "\x1b[93m",
  brightBlue: "\x1b[94m",
  brightMagenta: "\x1b[95m",
  brightCyan: "\x1b[96m",
  brightWhite: "\x1b[97m",
  rgb: (r: number, g: number, b: number) => `\x1b[38;2;${r};${g};${b}m`,
};

export const bg = {
  black: "\x1b[40m",
  red: "\x1b[41m",
  green: "\x1b[42m",
  yellow: "\x1b[43m",
  blue: "\x1b[44m",
  magenta: "\x1b[45m",
  cyan: "\x1b[46m",
  white: "\x1b[47m",
  gray: "\x1b[100m",
  rgb: (r: number, g: number, b: number) => `\x1b[48;2;${r};${g};${b}m`,
};

export function write(text: string) {
  process.stdout.write(text);
}

export function writeLine(text: string) {
  process.stdout.write(text + "\n");
}

function normalizeDim(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return fallback;
  }
  return Math.max(1, Math.floor(value));
}

export function getTermSize(): { rows: number; cols: number } {
  return {
    rows: normalizeDim(process.stdout.rows, 24),
    cols: normalizeDim(process.stdout.columns, 80),
  };
}

// Matches OSC (e.g. hyperlinks), CSI (including private/colon params), charset, and 2-byte ESC sequences.
const ANSI_SEQ_RE =
  /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[()#][0-9A-Za-z]|\x1b[@-Z\\-_]/g;

// Strip ANSI codes for length calculation
export function stripAnsi(str: string): string {
  return str.replace(ANSI_SEQ_RE, "");
}

function isZeroWidthCodePoint(cp: number): boolean {
  return (
    cp < 0x20 ||
    (cp >= 0x7f && cp <= 0x9f) || // DEL + C1 controls
    cp === 0x00ad || // soft hyphen
    (cp >= 0x0300 && cp <= 0x036f) || // combining diacriticals
    (cp >= 0x1ab0 && cp <= 0x1aff) || // combining diacriticals extended
    (cp >= 0x1dc0 && cp <= 0x1dff) || // combining diacriticals supplement
    (cp >= 0x200b && cp <= 0x200f) || // zero-width spaces + ZWJ/ZWNJ
    (cp >= 0x2028 && cp <= 0x202f) || // line/paragraph separators + bidi
    (cp >= 0x2060 && cp <= 0x206f) || // word joiner + invisible operators
    (cp >= 0x20d0 && cp <= 0x20ff) || // combining marks for symbols
    (cp >= 0xfe00 && cp <= 0xfe0f) || // variation selectors
    (cp >= 0xfe20 && cp <= 0xfe2f) || // combining half marks
    cp === 0xfeff || // BOM
    (cp >= 0x1f3fb && cp <= 0x1f3ff) || // emoji skin tone modifiers
    (cp >= 0xe0100 && cp <= 0xe01ef) // variation selectors supplement
  );
}

function isWideCodePoint(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) || // Hangul Jamo
    (cp >= 0x25a0 && cp <= 0x25ff) || // Geometric Shapes
    (cp >= 0x2600 && cp <= 0x26ff) || // Miscellaneous Symbols
    (cp >= 0x2700 && cp <= 0x27bf) || // Dingbats
    (cp >= 0x2e80 && cp <= 0x303e) || // CJK radicals, ideographic desc
    (cp >= 0x3041 && cp <= 0x33bf) || // Hiragana, Katakana, CJK compat
    (cp >= 0x3400 && cp <= 0x4dbf) || // CJK Unified ext A
    (cp >= 0x4e00 && cp <= 0xa4cf) || // CJK Unified, Yi
    (cp >= 0xac00 && cp <= 0xd7af) || // Hangul syllables
    (cp >= 0xf900 && cp <= 0xfaff) || // CJK compat ideographs
    (cp >= 0xfe30 && cp <= 0xfe6f) || // CJK compat forms, small variants
    (cp >= 0xff01 && cp <= 0xff60) || // Fullwidth forms
    (cp >= 0xffe0 && cp <= 0xffe6) || // Fullwidth signs
    (cp >= 0x1f000 && cp <= 0x1ffff) || // Emoji & symbols
    (cp >= 0x20000 && cp <= 0x2ffff) || // CJK Unified ext B-F
    (cp >= 0x30000 && cp <= 0x3ffff) // CJK Unified ext G+
  );
}

const graphemeSegmenter =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter("en", { granularity: "grapheme" })
    : null;

export function splitGraphemes(str: string): string[] {
  if (!str) return [];
  if (graphemeSegmenter) {
    const out: string[] = [];
    for (const seg of graphemeSegmenter.segment(str)) {
      out.push(seg.segment);
    }
    return out;
  }
  return [...str];
}

export function graphemeWidth(grapheme: string): number {
  if (!grapheme) return 0;

  const cps: number[] = [];
  for (let i = 0; i < grapheme.length; ) {
    const cp = grapheme.codePointAt(i)!;
    cps.push(cp);
    i += cp > 0xffff ? 2 : 1;
  }

  // Regional indicator flag pairs (e.g. US flag) occupy 2 columns as one grapheme.
  if (cps.length >= 2 && cps[0]! >= 0x1f1e6 && cps[0]! <= 0x1f1ff && cps[1]! >= 0x1f1e6 && cps[1]! <= 0x1f1ff) {
    return 2;
  }

  // ZWJ emoji sequences, keycap combining sequences, and emoji presentation selector clusters.
  if (cps.includes(0x200d) || cps.includes(0x20e3)) {
    return 2;
  }

  let hasEmojiSelector = false;
  let baseWidth = 0;
  for (const cp of cps) {
    if (cp === 0xfe0f) {
      hasEmojiSelector = true;
      continue;
    }
    if (isZeroWidthCodePoint(cp)) {
      continue;
    }
    if (baseWidth === 0) {
      baseWidth = isWideCodePoint(cp) ? 2 : 1;
    }
  }

  if (baseWidth === 0) return 0;
  if (hasEmojiSelector && cps[0]! >= 0x2300) return 2;
  return baseWidth;
}

// Count terminal columns (not JS string length) for visible text
export function termWidth(str: string): number {
  if (!str) return 0;
  let w = 0;
  for (const grapheme of splitGraphemes(str)) {
    w += graphemeWidth(grapheme);
  }
  return w;
}

export function visibleLength(str: string): number {
  return termWidth(stripAnsi(str));
}

type StyledToken =
  | { kind: "ansi"; value: string }
  | { kind: "grapheme"; value: string; width: number };

function tokenizeAnsiAndGraphemes(str: string): StyledToken[] {
  const tokens: StyledToken[] = [];
  ANSI_SEQ_RE.lastIndex = 0;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = ANSI_SEQ_RE.exec(str)) !== null) {
    if (match.index > lastIndex) {
      const textChunk = str.slice(lastIndex, match.index);
      for (const g of splitGraphemes(textChunk)) {
        tokens.push({ kind: "grapheme", value: g, width: graphemeWidth(g) });
      }
    }
    tokens.push({ kind: "ansi", value: match[0] });
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < str.length) {
    const tail = str.slice(lastIndex);
    for (const g of splitGraphemes(tail)) {
      tokens.push({ kind: "grapheme", value: g, width: graphemeWidth(g) });
    }
  }

  return tokens;
}

function sanitizeSingleLine(str: string): string {
  return str.replace(/\r\n|\r|\n|\t/g, " ");
}

export function sliceHeadByWidth(str: string, maxWidth: number): string {
  if (maxWidth <= 0) return "";
  let out = "";
  let used = 0;
  for (const g of splitGraphemes(stripAnsi(str))) {
    const gw = graphemeWidth(g);
    if (used + gw > maxWidth) break;
    out += g;
    used += gw;
  }
  return out;
}

export function sliceTailByWidth(str: string, maxWidth: number): string {
  if (maxWidth <= 0) return "";
  const graphemes = splitGraphemes(stripAnsi(str));
  const picked: string[] = [];
  let used = 0;
  for (let i = graphemes.length - 1; i >= 0; i--) {
    const g = graphemes[i]!;
    const gw = graphemeWidth(g);
    if (used + gw > maxWidth) break;
    picked.push(g);
    used += gw;
  }
  picked.reverse();
  return picked.join("");
}

// Pad/truncate to exact visible width (terminal columns)
export function fitWidth(str: string, width: number): string {
  if (width <= 0) return "";
  const safeStr = sanitizeSingleLine(str);
  const vw = visibleLength(safeStr);
  if (vw > width) {
    if (width === 1) return "…" + style.reset;
    // Truncate while preserving ANSI sequences and whole grapheme clusters
    let count = 0;
    let result = "";
    const tokens = tokenizeAnsiAndGraphemes(safeStr);
    for (const tok of tokens) {
      if (tok.kind === "ansi") {
        result += tok.value;
        continue;
      }
      if (count + tok.width > width - 1) break;
      result += tok.value;
      count += tok.width;
    }
    const pad = Math.max(0, width - (count + 1));
    return result + "…" + " ".repeat(pad) + style.reset;
  }
  return safeStr + " ".repeat(width - vw);
}

export interface WrapTextOptions {
  maxLines?: number;
  ellipsis?: boolean;
}

function updateActiveSgr(activeSgr: string[], seq: string): void {
  if (!seq.startsWith("\x1b[") || !seq.endsWith("m")) return;
  if (seq === "\x1b[0m" || seq === "\x1b[m") {
    activeSgr.length = 0;
  } else {
    activeSgr.push(seq);
  }
}

// Wrap multiline text to terminal column width, preserving ANSI styles across lines
// and never breaking inside ANSI escape sequences or wide grapheme clusters.
export function wrapText(
  text: string,
  maxWidth: number,
  options: WrapTextOptions = {},
): string[] {
  const width = Math.floor(maxWidth);
  if (width <= 0) return [];

  const paragraphs = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const lines: string[] = [];
  const activeSgr: string[] = [];

  for (const para of paragraphs) {
    if (para.length === 0) {
      lines.push("");
      continue;
    }

    const tokens = tokenizeAnsiAndGraphemes(para.replace(/\t/g, "  "));

    // Split paragraph tokens into word chunks and whitespace runs
    type Chunk = { isSpace: boolean; tokens: StyledToken[]; width: number };
    const chunks: Chunk[] = [];
    for (const tok of tokens) {
      if (tok.kind === "ansi") {
        const last = chunks[chunks.length - 1];
        if (last) {
          last.tokens.push(tok);
        } else {
          chunks.push({ isSpace: false, tokens: [tok], width: 0 });
        }
        continue;
      }
      const isSpace = tok.value === " ";
      const last = chunks[chunks.length - 1];
      if (!last || last.isSpace !== isSpace) {
        chunks.push({ isSpace, tokens: [tok], width: tok.width });
      } else {
        last.tokens.push(tok);
        last.width += tok.width;
      }
    }

    let currentLine = activeSgr.join("");
    let currentWidth = 0;
    let hasVisibleOnLine = false;
    let pendingSpace = "";
    let pendingSpaceWidth = 0;

    const flushLine = () => {
      const closing = activeSgr.length > 0 ? style.reset : "";
      lines.push(currentLine + closing);
      currentLine = activeSgr.join("");
      currentWidth = 0;
      hasVisibleOnLine = false;
      pendingSpace = "";
      pendingSpaceWidth = 0;
    };

    for (const chunk of chunks) {
      if (chunk.isSpace) {
        let spaceText = "";
        let spaceCols = 0;
        for (const tok of chunk.tokens) {
          if (tok.kind === "ansi") {
            updateActiveSgr(activeSgr, tok.value);
            spaceText += tok.value;
          } else {
            spaceText += tok.value;
            spaceCols += tok.width;
          }
        }
        if (!hasVisibleOnLine) {
          // Drop leading wrap spaces on continuation lines while still tracking SGR
          currentLine += spaceText.replace(/ /g, "");
          continue;
        }
        pendingSpace += spaceText;
        pendingSpaceWidth += spaceCols;
        continue;
      }

      // Word chunk fits cleanly on current line (including any pending space)
      if (currentWidth + pendingSpaceWidth + chunk.width <= width) {
        if (pendingSpace) {
          currentLine += pendingSpace;
          currentWidth += pendingSpaceWidth;
          pendingSpace = "";
          pendingSpaceWidth = 0;
        }
        for (const tok of chunk.tokens) {
          if (tok.kind === "ansi") updateActiveSgr(activeSgr, tok.value);
          else if (tok.width > 0) hasVisibleOnLine = true;
          currentLine += tok.value;
        }
        currentWidth += chunk.width;
        continue;
      }

      // Word fits on a fresh line -> drop pending space and wrap before it
      if (hasVisibleOnLine && chunk.width <= width) {
        flushLine();
        for (const tok of chunk.tokens) {
          if (tok.kind === "ansi") updateActiveSgr(activeSgr, tok.value);
          else if (tok.width > 0) hasVisibleOnLine = true;
          currentLine += tok.value;
        }
        currentWidth += chunk.width;
        continue;
      }

      // Hard-break long word/CJK run by grapheme clusters
      if (hasVisibleOnLine) {
        flushLine();
      }
      pendingSpace = "";
      pendingSpaceWidth = 0;
      for (const tok of chunk.tokens) {
        if (tok.kind === "ansi") {
          updateActiveSgr(activeSgr, tok.value);
          currentLine += tok.value;
          continue;
        }
        // Handle wide grapheme when maxWidth === 1 without infinite loop or overflow
        if (tok.width > width) {
          if (hasVisibleOnLine) flushLine();
          currentLine += "…";
          currentWidth = 1;
          hasVisibleOnLine = true;
          flushLine();
          continue;
        }
        if (currentWidth + tok.width > width && hasVisibleOnLine) {
          flushLine();
        }
        currentLine += tok.value;
        currentWidth += tok.width;
        if (tok.width > 0) hasVisibleOnLine = true;
      }
    }

    if (hasVisibleOnLine || lines.length === 0 || currentLine.length > activeSgr.join("").length) {
      flushLine();
    }
  }

  if (options.maxLines !== undefined && options.maxLines >= 0 && lines.length > options.maxLines) {
    if (options.maxLines === 0) return [];
    const clipped = lines.slice(0, options.maxLines);
    if (options.ellipsis) {
      const last = clipped[clipped.length - 1]!;
      clipped[clipped.length - 1] =
        visibleLength(last) >= width
          ? fitWidth(last, width)
          : width === 1
            ? "…" + style.reset
            : fitWidth(`${last}…`, width).trimEnd();
    }
    return clipped;
  }

  return lines;
}

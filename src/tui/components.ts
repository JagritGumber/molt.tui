// Reusable TUI components - boxes, lists, text inputs, spinners, status bars

import { cursor, fg, bg, style, write, getTermSize, fitWidth, visibleLength, stripAnsi } from "./ansi.ts";

// ── Box Drawing ──

export function drawBox(row: number, col: number, width: number, height: number, title?: string) {
  if (width < 2 || height < 2) return;
  const inner = width - 2;
  const safeTitle = title ? title.slice(0, Math.max(0, inner - 3)) : "";
  const titlePart = safeTitle ? `─ ${safeTitle} ` : "";
  const top = "┌" + titlePart + "─".repeat(Math.max(0, inner - titlePart.length)) + "┐";
  const bottom = "└" + "─".repeat(inner) + "┘";

  cursor.to(row, col);
  write(fg.cyan + top + style.reset);

  for (let i = 1; i < height - 1; i++) {
    cursor.to(row + i, col);
    write(fg.cyan + "│" + style.reset + " ".repeat(inner) + fg.cyan + "│" + style.reset);
  }

  cursor.to(row + height - 1, col);
  write(fg.cyan + bottom + style.reset);
}

// ── Selectable List ──

export interface ListItem {
  label: string;
  value: string;
  description?: string;
}

export function drawList(
  row: number,
  col: number,
  width: number,
  items: ListItem[],
  selectedIndex: number,
  maxVisible: number
) {
  const safeWidth = Math.max(0, width);
  const safeVisible = Math.max(0, maxVisible);
  if (safeWidth === 0 || safeVisible === 0) return;

  const scrollOffset = Math.max(
    0,
    Math.min(selectedIndex - Math.floor(safeVisible / 2), Math.max(0, items.length - safeVisible)),
  );

  for (let i = 0; i < safeVisible; i++) {
    const idx = scrollOffset + i;
    cursor.to(row + i, col);

    if (idx >= items.length) {
      write(" ".repeat(safeWidth));
      continue;
    }

    const item = items[idx]!;
    const isSelected = idx === selectedIndex;
    const prefix = isSelected ? `${fg.brightCyan}${style.bold} ❯ ` : `   `;
    const label = isSelected
      ? `${fg.brightWhite}${style.bold}${item.label}${style.reset}`
      : `${fg.white}${item.label}${style.reset}`;
    const desc = item.description ? ` ${fg.gray}- ${item.description}${style.reset}` : "";

    write(fitWidth(prefix + label + desc, safeWidth));
  }

  // Scroll indicators
  if (scrollOffset > 0 && row > 1) {
    cursor.to(row - 1, col + Math.max(0, safeWidth - 3));
    write(`${fg.gray}▲${style.reset}`);
  }
  if (scrollOffset + safeVisible < items.length) {
    cursor.to(row + safeVisible, col + Math.max(0, safeWidth - 3));
    write(`${fg.gray}▼${style.reset}`);
  }
}

// ── Text Input ──

export function drawTextInput(
  row: number,
  col: number,
  width: number,
  value: string,
  label: string,
  focused: boolean,
  _cursorPos?: number
) {
  // Hard-cap width to terminal to prevent any wrapping
  const { cols } = getTermSize();
  const maxWidth = Math.max(1, cols - col);
  const safeWidth = Math.min(width, maxWidth);

  cursor.to(row, col);
  const labelText = `${label}: `;
  const labelLen = labelText.length;

  // If label alone exceeds width, just show truncated label
  if (labelLen >= safeWidth) {
    write(`${fg.gray}${labelText.slice(0, safeWidth)}${style.reset}\x1b[K`);
    return;
  }

  write(`${fg.gray}${labelText}${style.reset}`);

  const inputWidth = safeWidth - labelLen;
  // Flatten newlines and strip control chars for display
  const flat = stripAnsi(value).replace(/[\n\r\t]/g, " ").replace(/\s+/g, " ");

  let displayVal: string;
  if (focused) {
    // Show end of text so user sees what they're typing
    displayVal = flat.length > inputWidth - 1 ? "…" + flat.slice(-(inputWidth - 2)) : flat;
  } else {
    // Show start with ellipsis at end
    displayVal = flat.length > inputWidth - 1 ? flat.slice(0, inputWidth - 2) + "…" : flat;
  }

  // Pad or truncate to exact inputWidth, then clear rest of line
  const padded = displayVal.length >= inputWidth
    ? displayVal.slice(0, inputWidth)
    : displayVal + " ".repeat(inputWidth - displayVal.length);

  if (focused) {
    write(`${style.underline}${fg.brightWhite}${padded}${style.reset}\x1b[K`);
  } else {
    write(`${fg.white}${padded || fg.gray + "(empty)"}${style.reset}\x1b[K`);
  }
}

// ── Multi-line Text Area ──

export function drawTextArea(
  row: number,
  col: number,
  width: number,
  height: number,
  lines: string[],
  scrollOffset: number,
  title?: string
) {
  const safeWidth = Math.max(0, width);
  let safeHeight = Math.max(0, height);
  if (safeWidth === 0 || safeHeight === 0) return;

  if (title) {
    cursor.to(row, col);
    write(`${fg.gray}${title.slice(0, safeWidth)}${style.reset}`);
    row++;
    safeHeight--;
  }

  const safeOffset = Math.max(0, scrollOffset);
  for (let i = 0; i < safeHeight; i++) {
    cursor.to(row + i, col);
    const lineIdx = safeOffset + i;
    if (lineIdx < lines.length) {
      write(fitWidth(lines[lineIdx]!, safeWidth));
    } else {
      write(" ".repeat(safeWidth));
    }
  }
}

// ── Spinner ──

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
let spinnerIdx = 0;

export function getSpinnerFrame(): string {
  const frame = SPINNER_FRAMES[spinnerIdx % SPINNER_FRAMES.length]!;
  spinnerIdx++;
  return `${fg.brightCyan}${frame}${style.reset}`;
}

export function drawSpinner(row: number, col: number, message: string) {
  cursor.to(row, col);
  write(`${getSpinnerFrame()} ${fg.white}${message}${style.reset}`);
}

// ── Status Bar ──

export function drawStatusBar(text: string, rightText?: string) {
  const { rows, cols } = getTermSize();
  cursor.to(rows, 1);
  const left = ` ${text}`;
  const right = rightText ? `${rightText} ` : "";
  const padding = Math.max(0, cols - visibleLength(left) - visibleLength(right));

  write(`${bg.rgb(30, 30, 50)}${fg.brightWhite}${left}${" ".repeat(padding)}${fg.gray}${right}${style.reset}`);
}

// ── Header ──

export function drawHeader() {
  const { cols } = getTermSize();
  cursor.to(1, 1);
  const title = " ⚡ Molt.tui ";
  const subtitle = "agent management for moltbook";
  const padding = Math.max(0, cols - title.length - subtitle.length - 1);

  write(
    `${bg.rgb(20, 20, 40)}${fg.brightCyan}${style.bold}${title}${style.reset}` +
    `${bg.rgb(20, 20, 40)}${fg.gray} ${subtitle}${" ".repeat(padding)}${style.reset}`
  );
}

// ── Confirmation Dialog ──

export function drawDialog(title: string, message: string, options: string[]) {
  const { rows, cols } = getTermSize();
  const width = Math.min(60, Math.max(12, cols - 4));
  const height = Math.min(7, Math.max(5, rows - 2));
  const startRow = Math.max(1, Math.floor((rows - height) / 2));
  const startCol = Math.max(1, Math.floor((cols - width) / 2));

  drawBox(startRow, startCol, width, height, title);

  cursor.to(startRow + 2, startCol + 2);
  write(fitWidth(`${fg.white}${message}`, Math.max(1, width - 4)));

  cursor.to(startRow + 4, startCol + 2);
  write(options.map((o) => `${fg.brightCyan}[${o}]${style.reset}`).join("  "));
}

// ── Horizontal Rule ──

export function drawHR(row: number, col: number, width: number) {
  if (width <= 0) return;
  cursor.to(row, col);
  write(`${fg.gray}${"─".repeat(width)}${style.reset}`);
}

// ── Badge / Tag ──

export function badge(text: string, color: string = fg.brightCyan): string {
  return `${color}[${text}]${style.reset}`;
}

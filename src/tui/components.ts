// Reusable TUI components - boxes, lists, text inputs, spinners, status bars

import {
  cursor,
  fg,
  bg,
  style,
  write,
  getTermSize,
  fitWidth,
  visibleLength,
  stripAnsi,
  sliceHeadByWidth,
  sliceTailByWidth,
  wrapText,
} from "./ansi.ts";

// ── Box Drawing ──

export function drawBox(row: number, col: number, width: number, height: number, title?: string) {
  if (width < 2 || height < 2) return;
  const inner = width - 2;
  const maxTitleWidth = Math.max(0, inner - 3);
  let titlePart = "";
  if (title && maxTitleWidth > 0) {
    const safeTitle = visibleLength(title) > maxTitleWidth
      ? fitWidth(stripAnsi(title), maxTitleWidth).trimEnd()
      : stripAnsi(title);
    titlePart = `─ ${safeTitle} `;
  }
  const titleCols = visibleLength(titlePart);
  const top = "┌" + titlePart + "─".repeat(Math.max(0, inner - titleCols)) + "┐";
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
  const maxWidth = Math.max(1, cols - Math.max(1, col) + 1);
  const safeWidth = Math.max(1, Math.min(width, maxWidth));

  cursor.to(row, col);
  const labelText = `${stripAnsi(label)}: `;
  const labelCols = visibleLength(labelText);

  // If label alone exceeds width, show truncated label
  if (labelCols >= safeWidth) {
    write(`${fg.gray}${fitWidth(labelText, safeWidth)}${style.reset}\x1b[K`);
    return;
  }

  write(`${fg.gray}${labelText}${style.reset}`);

  const inputWidth = safeWidth - labelCols;
  // Flatten newlines and strip control chars for display
  const flat = stripAnsi(value).replace(/[\n\r\t]/g, " ").replace(/\s+/g, " ");
  const flatCols = visibleLength(flat);

  let displayVal: string;
  if (flatCols === 0 && !focused) {
    displayVal = "";
  } else if (flatCols <= inputWidth) {
    displayVal = flat;
  } else if (inputWidth === 1) {
    displayVal = "…";
  } else if (focused) {
    // Show end of text so user sees what they are typing
    displayVal = "…" + sliceTailByWidth(flat, inputWidth - 1);
  } else {
    // Show start with ellipsis at end
    displayVal = sliceHeadByWidth(flat, inputWidth - 1) + "…";
  }

  const padded = fitWidth(displayVal, inputWidth);

  if (focused) {
    write(`${style.underline}${fg.brightWhite}${padded}${style.reset}\x1b[K`);
  } else if (!displayVal) {
    write(`${fg.gray}${fitWidth("(empty)", inputWidth)}${style.reset}\x1b[K`);
  } else {
    write(`${fg.white}${padded}${style.reset}\x1b[K`);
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
  title?: string,
  wrap = false
) {
  const safeWidth = Math.max(0, width);
  let safeHeight = Math.max(0, height);
  if (safeWidth === 0 || safeHeight === 0) return;

  if (title) {
    cursor.to(row, col);
    write(`${fg.gray}${fitWidth(title, safeWidth)}${style.reset}`);
    row++;
    safeHeight--;
  }

  const displayLines = wrap
    ? lines.flatMap((line) => wrapText(line, safeWidth))
    : lines;

  const safeOffset = Math.max(0, scrollOffset);
  for (let i = 0; i < safeHeight; i++) {
    cursor.to(row + i, col);
    const lineIdx = safeOffset + i;
    if (lineIdx < displayLines.length) {
      write(fitWidth(displayLines[lineIdx]!, safeWidth));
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
  const bgStyle = bg.rgb(30, 30, 50);
  const left = ` ${text}`;
  const right = rightText ? `${rightText} ` : "";
  const rightWidth = visibleLength(right);

  if (rightWidth > 0 && rightWidth + 2 < cols) {
    const leftBudget = cols - rightWidth;
    const fittedLeft = fitWidth(left, leftBudget);
    write(`${bgStyle}${fg.brightWhite}${fittedLeft}${bgStyle}${fg.gray}${right}${style.reset}`);
  } else {
    write(`${bgStyle}${fg.brightWhite}${fitWidth(left, cols)}${style.reset}`);
  }
}

// ── Header ──

export function drawHeader() {
  const { cols } = getTermSize();
  cursor.to(1, 1);
  const bgStyle = bg.rgb(20, 20, 40);
  const title = " ⚡ Molt.tui ";
  const subtitle = "agent management for moltbook";
  const titleWidth = visibleLength(title);

  if (cols <= titleWidth) {
    write(`${bgStyle}${fg.brightCyan}${style.bold}${fitWidth(title, cols)}${style.reset}`);
    return;
  }

  const remaining = cols - titleWidth;
  const subFitted = fitWidth(` ${subtitle}`, remaining);
  write(
    `${bgStyle}${fg.brightCyan}${style.bold}${title}${style.reset}` +
    `${bgStyle}${fg.gray}${subFitted}${style.reset}`
  );
}

// ── Confirmation Dialog ──

export function drawDialog(title: string, message: string, options: string[]) {
  const { rows, cols } = getTermSize();
  if (cols < 4 || rows < 3) return;

  const width = Math.min(60, Math.max(4, cols - 2), cols);
  const height = Math.min(7, Math.max(3, rows - 2), rows);
  const startRow = Math.max(1, Math.floor((rows - height) / 2) + 1);
  const startCol = Math.max(1, Math.floor((cols - width) / 2) + 1);
  const innerWidth = Math.max(1, width - 4);

  drawBox(startRow, startCol, width, height, title);

  if (height >= 4) {
    const msgRow = startRow + Math.min(2, height - 2);
    cursor.to(msgRow, startCol + 2);
    write(fitWidth(`${fg.white}${message}`, innerWidth));
  }

  if (height >= 6) {
    const optText = options.map((o) => `${fg.brightCyan}[${o}]${style.reset}`).join("  ");
    cursor.to(startRow + height - 2, startCol + 2);
    write(fitWidth(optText, innerWidth));
  }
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

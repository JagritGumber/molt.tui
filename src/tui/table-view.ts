// Pure TUI sortable table and unified line-diff renderer.
// Zero I/O: guarantees exact terminal cell widths with ANSI-safe Unicode ellipsis truncation.

import { fg, graphemeWidth, splitGraphemes, style, visibleLength } from "./ansi.ts";

export type TableAlign = "left" | "right" | "center";
export type SortDirection = "asc" | "desc";
export type TableBorderStyle = "none" | "minimal" | "box";

export interface TableSortState {
  key: string;
  direction: SortDirection;
}

export interface TableColumn<T extends Record<string, unknown> = Record<string, unknown>> {
  key: string;
  header: string;
  align?: TableAlign;
  width?: number;
  minWidth?: number;
  maxWidth?: number;
  flex?: number;
  sortable?: boolean;
  format?: (value: unknown, row: T, rowIndex: number) => string;
  sortBy?: (row: T) => string | number | boolean | null | undefined;
  compare?: (a: T, b: T) => number;
}

export interface SortableTableOptions {
  width: number;
  sort?: TableSortState | null;
  selectedIndex?: number | null;
  separator?: string;
  borderStyle?: TableBorderStyle;
  showHeader?: boolean;
  showHeaderRule?: boolean;
  headerStyle?: string;
  selectedStyle?: string;
  emptyMessage?: string;
  ellipsis?: string;
}

export interface SortableTableResult<T extends Record<string, unknown> = Record<string, unknown>> {
  lines: string[];
  width: number;
  columnWidths: number[];
  visibleColumns: string[];
  sortedRows: T[];
  sort: TableSortState | null;
}

export type DiffOpKind = "context" | "add" | "remove";

export interface DiffLine {
  kind: DiffOpKind;
  text: string;
  oldLine: number | null;
  newLine: number | null;
}

export interface DiffHunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  header: string;
  lines: DiffLine[];
}

export interface UnifiedDiffOptions {
  width: number;
  beforeLabel?: string;
  afterLabel?: string;
  contextLines?: number;
  showHeaders?: boolean;
  showLineNumbers?: boolean;
  colorize?: boolean;
  ellipsis?: string;
  identicalMessage?: string;
}

export interface UnifiedDiffResult {
  lines: string[];
  width: number;
  hunks: DiffHunk[];
  additions: number;
  deletions: number;
  contextCount: number;
  identical: boolean;
}

const ANSI_SEQ_RE =
  /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[()#][0-9A-Za-z]|\x1b[@-Z\\-_]/g;

type Token =
  | { kind: "ansi"; value: string }
  | { kind: "grapheme"; value: string; width: number };

function clampWidth(width: number): number {
  if (!Number.isFinite(width) || width <= 0) return 0;
  return Math.floor(width);
}

function sanitizeSingleLine(text: string): string {
  return text.replace(/\r\n|\r|\n|\t/g, " ");
}

function tokenizeStyled(str: string): Token[] {
  const tokens: Token[] = [];
  ANSI_SEQ_RE.lastIndex = 0;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = ANSI_SEQ_RE.exec(str)) !== null) {
    if (match.index > lastIndex) {
      for (const g of splitGraphemes(str.slice(lastIndex, match.index))) {
        tokens.push({ kind: "grapheme", value: g, width: graphemeWidth(g) });
      }
    }
    tokens.push({ kind: "ansi", value: match[0] });
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < str.length) {
    for (const g of splitGraphemes(str.slice(lastIndex))) {
      tokens.push({ kind: "grapheme", value: g, width: graphemeWidth(g) });
    }
  }
  return tokens;
}

/**
 * Truncates text to fit strictly within maxWidth terminal columns using a Unicode ellipsis.
 * Preserves ANSI styles and never splits multi-column grapheme clusters.
 */
export function truncateWithEllipsis(text: string, maxWidth: number, ellipsis = "…"): string {
  const limit = clampWidth(maxWidth);
  if (limit === 0) return "";

  const clean = sanitizeSingleLine(text);
  const currentWidth = visibleLength(clean);
  if (currentWidth <= limit) return clean;

  const marker = visibleLength(ellipsis) > 0 ? ellipsis : "…";
  const markerWidth = visibleLength(marker);

  if (limit <= markerWidth) {
    // Fit as much of the ellipsis as possible (or single-cell "…" for width 1)
    if (limit === 1) return "…";
    let out = "";
    let used = 0;
    for (const g of splitGraphemes(marker)) {
      const gw = graphemeWidth(g);
      if (used + gw > limit) break;
      out += g;
      used += gw;
    }
    return out;
  }

  const budget = limit - markerWidth;
  const tokens = tokenizeStyled(clean);
  let out = "";
  let used = 0;
  let hasAnsi = false;

  for (const tok of tokens) {
    if (tok.kind === "ansi") {
      hasAnsi = true;
      out += tok.value;
      continue;
    }
    if (used + tok.width > budget) break;
    out += tok.value;
    used += tok.width;
  }

  return hasAnsi ? `${out}${marker}${style.reset}` : `${out}${marker}`;
}

/**
 * Aligns and truncates a single cell to exact terminal column width.
 */
export function alignTableCell(
  text: string,
  width: number,
  align: TableAlign = "left",
  ellipsis = "…",
): string {
  const target = clampWidth(width);
  if (target === 0) return "";

  const fitted = truncateWithEllipsis(text, target, ellipsis);
  const vw = visibleLength(fitted);
  const pad = Math.max(0, target - vw);
  if (pad === 0) return fitted;

  if (align === "right") {
    return `${" ".repeat(pad)}${fitted}`;
  }
  if (align === "center") {
    const left = Math.floor(pad / 2);
    const right = pad - left;
    return `${" ".repeat(left)}${fitted}${" ".repeat(right)}`;
  }
  return `${fitted}${" ".repeat(pad)}`;
}

export function toggleTableSort(
  current: TableSortState | null | undefined,
  columnKey: string,
  defaultDirection: SortDirection = "asc",
): TableSortState {
  if (current && current.key === columnKey) {
    return {
      key: columnKey,
      direction: current.direction === "asc" ? "desc" : "asc",
    };
  }
  return { key: columnKey, direction: defaultDirection };
}

function isMissingSortValue(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === "number" && !Number.isFinite(value)) return true;
  return false;
}

function comparePrimitiveValues(a: unknown, b: unknown): number {
  if (typeof a === "number" && typeof b === "number") {
    return a - b;
  }
  if (typeof a === "boolean" && typeof b === "boolean") {
    return Number(a) - Number(b);
  }
  const sa = String(a);
  const sb = String(b);
  const lowerCmp = sa.toLowerCase().localeCompare(sb.toLowerCase());
  if (lowerCmp !== 0) return lowerCmp;
  return sa.localeCompare(sb);
}

/**
 * Deterministically and stably sorts table rows by the specified column.
 * Missing/NaN values always sort last regardless of direction.
 */
export function sortTableRows<T extends Record<string, unknown>>(
  rows: readonly T[],
  columns: readonly TableColumn<T>[],
  sort?: TableSortState | null,
): T[] {
  if (!sort || rows.length <= 1) return [...rows];
  const col = columns.find((c) => c.key === sort.key);
  if (!col || col.sortable === false) return [...rows];

  const dir = sort.direction === "desc" ? -1 : 1;
  const indexed = rows.map((row, idx) => ({ row, idx }));

  indexed.sort((a, b) => {
    if (col.compare) {
      const custom = col.compare(a.row, b.row);
      if (custom !== 0) return custom * dir;
      return a.idx - b.idx;
    }

    const va = col.sortBy ? col.sortBy(a.row) : a.row[col.key];
    const vb = col.sortBy ? col.sortBy(b.row) : b.row[col.key];
    const missA = isMissingSortValue(va);
    const missB = isMissingSortValue(vb);
    if (missA && missB) return a.idx - b.idx;
    if (missA) return 1;
    if (missB) return -1;

    const cmp = comparePrimitiveValues(va, vb);
    if (cmp !== 0) return cmp * dir;
    return a.idx - b.idx;
  });

  return indexed.map((entry) => entry.row);
}

function defaultCellText(value: unknown): string {
  if (value === null || value === undefined) return "-";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return "-";
    return Number.isInteger(value) ? String(value) : Number(value.toFixed(2)).toString();
  }
  if (typeof value === "boolean") return value ? "yes" : "no";
  return String(value);
}

function budgetColumnWidths<T extends Record<string, unknown>>(
  columns: readonly TableColumn<T>[],
  headerLabels: readonly string[],
  formattedRows: readonly string[][],
  availableWidth: number,
  sepWidth: number,
): { activeIndices: number[]; widths: number[] } {
  let visibleCount = columns.length;
  while (visibleCount > 1 && visibleCount + (visibleCount - 1) * sepWidth > availableWidth) {
    visibleCount -= 1;
  }

  const activeIndices = Array.from({ length: visibleCount }, (_, i) => i);
  const totalSep = Math.max(0, visibleCount - 1) * sepWidth;
  const innerBudget = Math.max(1, availableWidth - totalSep);

  const minWidths = activeIndices.map((idx) => {
    const col = columns[idx]!;
    return Math.max(1, col.minWidth !== undefined ? clampWidth(col.minWidth) : 1);
  });

  const maxWidths = activeIndices.map((idx, pos) => {
    const col = columns[idx]!;
    const requestedMax = col.maxWidth !== undefined ? clampWidth(col.maxWidth) : innerBudget;
    return Math.max(minWidths[pos]!, requestedMax);
  });

  const widths = activeIndices.map((idx, pos) => {
    const col = columns[idx]!;
    if (col.width !== undefined) {
      return Math.max(1, Math.min(maxWidths[pos]!, clampWidth(col.width)));
    }
    let intrinsic = Math.max(1, visibleLength(headerLabels[idx]!));
    for (const row of formattedRows) {
      intrinsic = Math.max(intrinsic, visibleLength(row[idx]!));
    }
    return Math.max(minWidths[pos]!, Math.min(maxWidths[pos]!, intrinsic));
  });

  let sum = widths.reduce((acc, w) => acc + w, 0);

  // Shrink phase 1: down to minWidths from widest slack first
  if (sum > innerBudget) {
    let excess = sum - innerBudget;
    while (excess > 0) {
      let bestPos = -1;
      let bestSlack = 0;
      for (let i = 0; i < widths.length; i++) {
        const slack = widths[i]! - minWidths[i]!;
        if (slack > bestSlack) {
          bestSlack = slack;
          bestPos = i;
        }
      }
      if (bestPos === -1) break;
      widths[bestPos] = widths[bestPos]! - 1;
      excess -= 1;
    }
    // Shrink phase 2: down toward 1 cell if minWidths still overflow
    while (excess > 0) {
      let bestPos = -1;
      let bestVal = 1;
      for (let i = 0; i < widths.length; i++) {
        if (widths[i]! > bestVal) {
          bestVal = widths[i]!;
          bestPos = i;
        }
      }
      if (bestPos === -1) break;
      widths[bestPos] = widths[bestPos]! - 1;
      excess -= 1;
    }
    sum = widths.reduce((acc, w) => acc + w, 0);
  }

  // Expand flex columns (or widest flexible space) if spare width remains
  if (sum < innerBudget) {
    let spare = innerBudget - sum;
    const flexPositions = activeIndices
      .map((idx, pos) => ({ pos, weight: columns[idx]!.flex && columns[idx]!.flex! > 0 ? columns[idx]!.flex! : 0 }))
      .filter((entry) => entry.weight > 0);

    if (flexPositions.length > 0) {
      while (spare > 0) {
        let grew = false;
        for (const entry of flexPositions) {
          if (spare <= 0) break;
          if (widths[entry.pos]! < maxWidths[entry.pos]!) {
            widths[entry.pos] = widths[entry.pos]! + 1;
            spare -= 1;
            grew = true;
          }
        }
        if (!grew) break;
      }
    }
  }

  return { activeIndices, widths };
}

/**
 * Renders an exact-width sortable terminal table with Unicode ellipsis truncation.
 */
export function renderSortableTable<T extends Record<string, unknown>>(
  columns: readonly TableColumn<T>[],
  rows: readonly T[],
  options: SortableTableOptions,
): SortableTableResult<T> {
  const width = clampWidth(options.width);
  const sort = options.sort ?? null;

  if (width === 0 || columns.length === 0) {
    return {
      lines: [],
      width,
      columnWidths: [],
      visibleColumns: [],
      sortedRows: [...rows],
      sort,
    };
  }

  const borderStyle: TableBorderStyle = options.borderStyle ?? "minimal";
  const showHeader = options.showHeader ?? true;
  const showHeaderRule = options.showHeaderRule ?? borderStyle !== "none";
  const ellipsis = options.ellipsis ?? "…";
  const useBox = borderStyle === "box" && width >= 5;

  const sortedRows = sortTableRows(rows, columns, sort);

  const headerLabels = columns.map((col) => {
    if (sort && sort.key === col.key && col.sortable !== false) {
      const indicator = sort.direction === "asc" ? "▲" : "▼";
      return `${col.header} ${indicator}`;
    }
    return col.header;
  });

  const formattedRows: string[][] = sortedRows.map((row, rowIdx) =>
    columns.map((col) => {
      const raw = row[col.key];
      return col.format ? col.format(raw, row, rowIdx) : defaultCellText(raw);
    }),
  );

  const separator = useBox ? " │ " : (options.separator ?? "  ");
  const sepWidth = visibleLength(separator);
  const innerAvailable = useBox ? Math.max(1, width - 4) : width;

  const { activeIndices, widths: colWidths } = budgetColumnWidths(
    columns,
    headerLabels,
    formattedRows,
    innerAvailable,
    sepWidth,
  );

  const usedInner =
    colWidths.reduce((acc, w) => acc + w, 0) + Math.max(0, colWidths.length - 1) * sepWidth;

  // In box mode, distribute any leftover inner space into the last column so right border aligns exactly.
  if (useBox && usedInner < innerAvailable && colWidths.length > 0) {
    const lastIdx = colWidths.length - 1;
    colWidths[lastIdx] = colWidths[lastIdx]! + (innerAvailable - usedInner);
  }

  const wrapBoxLine = (content: string): string => {
    const fitted = alignTableCell(content, innerAvailable, "left", ellipsis);
    return `│ ${fitted} │`;
  };

  const finalizeLine = (rawLine: string): string => {
    return alignTableCell(rawLine, width, "left", ellipsis);
  };

  const lines: string[] = [];

  if (useBox) {
    const topSegments = colWidths.map((w) => "─".repeat(w));
    lines.push(finalizeLine(`┌─${topSegments.join("─┬─")}─┐`));
  }

  if (showHeader) {
    const headerCells = activeIndices.map((colIdx, pos) => {
      const col = columns[colIdx]!;
      const aligned = alignTableCell(
        headerLabels[colIdx]!,
        colWidths[pos]!,
        col.align ?? "left",
        ellipsis,
      );
      return options.headerStyle ? `${options.headerStyle}${aligned}${style.reset}` : aligned;
    });
    const joinedHeader = headerCells.join(separator);
    lines.push(useBox ? wrapBoxLine(joinedHeader) : finalizeLine(joinedHeader));

    if (showHeaderRule) {
      if (useBox) {
        const midSegments = colWidths.map((w) => "─".repeat(w));
        lines.push(finalizeLine(`├─${midSegments.join("─┼─")}─┤`));
      } else {
        lines.push("─".repeat(width));
      }
    }
  }

  if (formattedRows.length === 0) {
    const emptyText = options.emptyMessage ?? "No rows";
    lines.push(useBox ? wrapBoxLine(emptyText) : finalizeLine(emptyText));
  } else {
    for (let rowIdx = 0; rowIdx < formattedRows.length; rowIdx++) {
      const fRow = formattedRows[rowIdx]!;
      const cells = activeIndices.map((colIdx, pos) => {
        const col = columns[colIdx]!;
        return alignTableCell(fRow[colIdx]!, colWidths[pos]!, col.align ?? "left", ellipsis);
      });
      let lineContent = cells.join(separator);
      if (options.selectedIndex === rowIdx) {
        const selStyle = options.selectedStyle ?? style.inverse;
        const paddedInner = alignTableCell(
          lineContent,
          useBox ? innerAvailable : width,
          "left",
          ellipsis,
        );
        lineContent = `${selStyle}${paddedInner}${style.reset}`;
      }
      lines.push(useBox ? wrapBoxLine(lineContent) : finalizeLine(lineContent));
    }
  }

  if (useBox) {
    const botSegments = colWidths.map((w) => "─".repeat(w));
    lines.push(finalizeLine(`└─${botSegments.join("─┴─")}─┘`));
  }

  return {
    lines,
    width,
    columnWidths: colWidths,
    visibleColumns: activeIndices.map((idx) => columns[idx]!.key),
    sortedRows,
    sort,
  };
}

function normalizeDiffInputLines(input: string | readonly string[]): string[] {
  if (Array.isArray(input)) {
    return input.map((line) => String(line).replace(/\r\n|\r|\n/g, ""));
  }
  if (typeof input !== "string" || input.length === 0) return [];
  const normalized = input.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalized.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

/**
 * Deterministic LCS-based line diff.
 * Emits removals before additions on ties for clean git-style unified hunks.
 */
export function computeLineDiff(
  before: string | readonly string[],
  after: string | readonly string[],
): DiffLine[] {
  const a = normalizeDiffInputLines(before);
  const b = normalizeDiffInputLines(after);
  const n = a.length;
  const m = b.length;

  // Build bottom-up LCS length table dp[i][j] = LCS(a[i..], b[j..])
  const dp: Int32Array[] = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    const row = dp[i]!;
    const nextRow = dp[i + 1]!;
    for (let j = m - 1; j >= 0; j--) {
      if (a[i] === b[j]) {
        row[j] = nextRow[j + 1]! + 1;
      } else {
        const down = nextRow[j]!;
        const right = row[j + 1]!;
        row[j] = down >= right ? down : right;
      }
    }
  }

  const ops: DiffLine[] = [];
  let i = 0;
  let j = 0;

  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ kind: "context", text: a[i]!, oldLine: i + 1, newLine: j + 1 });
      i += 1;
      j += 1;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      ops.push({ kind: "remove", text: a[i]!, oldLine: i + 1, newLine: null });
      i += 1;
    } else {
      ops.push({ kind: "add", text: b[j]!, oldLine: null, newLine: j + 1 });
      j += 1;
    }
  }

  while (i < n) {
    ops.push({ kind: "remove", text: a[i]!, oldLine: i + 1, newLine: null });
    i += 1;
  }
  while (j < m) {
    ops.push({ kind: "add", text: b[j]!, oldLine: null, newLine: j + 1 });
    j += 1;
  }

  return ops;
}

export function buildUnifiedDiffHunks(
  diffLines: readonly DiffLine[],
  contextLines = 3,
): DiffHunk[] {
  const ctx = Number.isFinite(contextLines) ? Math.max(0, Math.floor(contextLines)) : 3;
  const changeIndices: number[] = [];
  for (let i = 0; i < diffLines.length; i++) {
    if (diffLines[i]!.kind !== "context") {
      changeIndices.push(i);
    }
  }
  if (changeIndices.length === 0) return [];

  const ranges: Array<{ start: number; end: number }> = [];
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - ctx);
    const end = Math.min(diffLines.length - 1, idx + ctx);
    const prev = ranges[ranges.length - 1];
    if (prev && start <= prev.end + 1) {
      prev.end = Math.max(prev.end, end);
    } else {
      ranges.push({ start, end });
    }
  }

  return ranges.map((range) => {
    const slice = diffLines.slice(range.start, range.end + 1);
    let oldCount = 0;
    let newCount = 0;
    let firstOld: number | null = null;
    let firstNew: number | null = null;

    for (const line of slice) {
      if (line.kind !== "add") {
        oldCount += 1;
        if (firstOld === null && line.oldLine !== null) firstOld = line.oldLine;
      }
      if (line.kind !== "remove") {
        newCount += 1;
        if (firstNew === null && line.newLine !== null) firstNew = line.newLine;
      }
    }

    const oldStart = oldCount === 0 ? 0 : (firstOld ?? 1);
    const newStart = newCount === 0 ? 0 : (firstNew ?? 1);
    const header = `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`;

    return {
      oldStart,
      oldCount,
      newStart,
      newCount,
      header,
      lines: slice,
    };
  });
}

/**
 * Renders an exact-width +/- unified line diff suitable for TUI panes.
 */
export function renderUnifiedDiff(
  before: string | readonly string[],
  after: string | readonly string[],
  options: UnifiedDiffOptions,
): UnifiedDiffResult {
  const width = clampWidth(options.width);
  const diffLines = computeLineDiff(before, after);
  const hunks = buildUnifiedDiffHunks(diffLines, options.contextLines ?? 3);

  let additions = 0;
  let deletions = 0;
  let contextCount = 0;
  for (const hunk of hunks) {
    for (const line of hunk.lines) {
      if (line.kind === "add") additions += 1;
      else if (line.kind === "remove") deletions += 1;
      else contextCount += 1;
    }
  }

  const identical = hunks.length === 0;
  if (width === 0) {
    return { lines: [], width: 0, hunks, additions, deletions, contextCount, identical };
  }

  const ellipsis = options.ellipsis ?? "…";
  const showHeaders = options.showHeaders ?? true;
  const showLineNumbers = options.showLineNumbers ?? true;
  const colorize = options.colorize ?? false;
  const beforeLabel = options.beforeLabel ?? "a";
  const afterLabel = options.afterLabel ?? "b";

  const formatExactLine = (raw: string, color?: string): string => {
    const fitted = alignTableCell(raw, width, "left", ellipsis);
    return color && colorize ? `${color}${fitted}${style.reset}` : fitted;
  };

  if (identical) {
    const msg = options.identicalMessage ?? "No differences";
    return {
      lines: [formatExactLine(msg, fg.gray)],
      width,
      hunks,
      additions,
      deletions,
      contextCount,
      identical: true,
    };
  }

  const lines: string[] = [];
  if (showHeaders) {
    lines.push(formatExactLine(`--- ${beforeLabel}`, fg.red));
    lines.push(formatExactLine(`+++ ${afterLabel}`, fg.green));
  }

  // Determine gutter digit width cleanly from max line number seen in hunks
  let maxLineNo = 1;
  for (const hunk of hunks) {
    for (const line of hunk.lines) {
      if (line.oldLine !== null && line.oldLine > maxLineNo) maxLineNo = line.oldLine;
      if (line.newLine !== null && line.newLine > maxLineNo) maxLineNo = line.newLine;
    }
  }
  const numDigits = String(maxLineNo).length;
  // Use line numbers only if width can comfortably hold gutter + marker + content
  const gutterWidth = numDigits * 2 + 2;
  const includeGutter = showLineNumbers && width >= gutterWidth + 4;

  for (const hunk of hunks) {
    lines.push(formatExactLine(hunk.header, fg.cyan));
    for (const line of hunk.lines) {
      const sign = line.kind === "add" ? "+" : line.kind === "remove" ? "-" : " ";
      const color = line.kind === "add" ? fg.green : line.kind === "remove" ? fg.red : undefined;

      if (includeGutter) {
        const oldStr = line.oldLine !== null ? String(line.oldLine).padStart(numDigits, " ") : " ".repeat(numDigits);
        const newStr = line.newLine !== null ? String(line.newLine).padStart(numDigits, " ") : " ".repeat(numDigits);
        const prefixPlain = `${oldStr} ${newStr} `;
        const bodyBudget = Math.max(1, width - visibleLength(prefixPlain));
        const bodyFitted = alignTableCell(`${sign}${line.text}`, bodyBudget, "left", ellipsis);
        const styledPrefix = colorize ? `${fg.gray}${prefixPlain}${style.reset}` : prefixPlain;
        const styledBody = color && colorize ? `${color}${bodyFitted}${style.reset}` : bodyFitted;
        lines.push(`${styledPrefix}${styledBody}`);
      } else {
        lines.push(formatExactLine(`${sign}${line.text}`, color));
      }
    }
  }

  return {
    lines,
    width,
    hunks,
    additions,
    deletions,
    contextCount,
    identical: false,
  };
}

// Pure TUI Unicode sparkline, proportional bar chart, and tabular-metrics renderer.
// Zero I/O: guarantees exact terminal cell widths using ANSI and grapheme width math.

import { fg, fitWidth, style, visibleLength } from "./ansi.ts";

export type CellAlign = "left" | "right" | "center";

export const SPARKLINE_BLOCKS = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"] as const;
export const BAR_SUBCELL_BLOCKS = ["", "▏", "▎", "▍", "▌", "▋", "▊", "▉", "█"] as const;

export interface SparklineOptions {
  width?: number;
  min?: number;
  max?: number;
  padChar?: string;
  stretch?: boolean;
  color?: string;
}

export interface SparklineRowOptions extends SparklineOptions {
  labelWidth?: number;
  valueText?: string;
  valueWidth?: number;
  gap?: number;
}

export interface BarOptions {
  emptyChar?: string;
  useSubCells?: boolean;
  color?: string;
  trackColor?: string;
}

export interface BarChartItem {
  label: string;
  value: number;
  valueText?: string;
  color?: string;
}

export interface BarChartOptions {
  width: number;
  maxValue?: number;
  labelWidth?: number;
  valueWidth?: number;
  showPercent?: boolean;
  emptyChar?: string;
  useSubCells?: boolean;
  barColor?: string;
  trackColor?: string;
  gap?: number;
  sortByValue?: "none" | "desc" | "asc";
  emptyMessage?: string;
}

export interface BarChartRenderResult {
  lines: string[];
  width: number;
  maxValue: number;
  labelWidth: number;
  barWidth: number;
  valueWidth: number;
}

export interface MetricsTableColumn<T extends Record<string, unknown> = Record<string, unknown>> {
  key: string;
  header: string;
  align?: CellAlign;
  width?: number;
  minWidth?: number;
  maxWidth?: number;
  flex?: number;
  format?: (value: unknown, row: T, rowIndex: number) => string;
}

export interface MetricsTableOptions {
  width: number;
  separator?: string;
  showHeader?: boolean;
  showHeaderRule?: boolean;
  ruleChar?: string;
  headerStyle?: string;
  emptyMessage?: string;
  padToWidth?: boolean;
}

export interface MetricsTableRenderResult {
  lines: string[];
  width: number;
  columnWidths: number[];
  visibleColumns: string[];
}

export interface WidthValidationResult {
  valid: boolean;
  expectedWidth: number;
  violations: Array<{ lineIndex: number; actualWidth: number }>;
}

function clampWidth(width: number): number {
  if (!Number.isFinite(width) || width <= 0) return 0;
  return Math.floor(width);
}

function finiteNumbers(values: readonly number[]): number[] {
  const out: number[] = [];
  for (const v of values) {
    if (typeof v === "number" && Number.isFinite(v)) {
      out.push(v);
    }
  }
  return out;
}

function singleCellChar(input: string | undefined, fallback: string): string {
  if (!input) return fallback;
  return visibleLength(input) === 1 ? input : fallback;
}

export function alignCell(text: string, width: number, align: CellAlign = "left"): string {
  const target = clampWidth(width);
  if (target === 0) return "";
  const vw = visibleLength(text);
  if (vw > target) {
    return fitWidth(text, target);
  }
  const pad = target - vw;
  if (pad === 0) return text;
  if (align === "right") {
    return `${" ".repeat(pad)}${text}`;
  }
  if (align === "center") {
    const left = Math.floor(pad / 2);
    const right = pad - left;
    return `${" ".repeat(left)}${text}${" ".repeat(right)}`;
  }
  return `${text}${" ".repeat(pad)}`;
}

export function formatMetricNumber(value: number, decimals?: number): string {
  if (!Number.isFinite(value)) return "0";
  if (typeof decimals === "number" && Number.isFinite(decimals) && decimals >= 0) {
    return value.toFixed(Math.floor(decimals));
  }
  if (Number.isInteger(value)) return String(value);
  return Number(value.toFixed(2)).toString();
}

export function resampleSeries(
  values: readonly number[],
  width: number,
  stretch = false,
): number[] {
  const target = clampWidth(width);
  const clean = finiteNumbers(values);
  if (target === 0 || clean.length === 0) return [];
  if (clean.length === target) return [...clean];

  if (clean.length > target) {
    const resampled: number[] = [];
    for (let i = 0; i < target; i++) {
      const start = Math.floor((i * clean.length) / target);
      const end = Math.max(start + 1, Math.floor(((i + 1) * clean.length) / target));
      let sum = 0;
      for (let j = start; j < end && j < clean.length; j++) {
        sum += clean[j]!;
      }
      resampled.push(sum / (end - start));
    }
    return resampled;
  }

  if (!stretch) {
    return [...clean];
  }

  const stretched: number[] = [];
  for (let i = 0; i < target; i++) {
    const srcIdx = Math.min(clean.length - 1, Math.floor((i * clean.length) / target));
    stretched.push(clean[srcIdx]!);
  }
  return stretched;
}

export function renderSparkline(
  values: readonly number[],
  options: SparklineOptions = {},
): string {
  const clean = finiteNumbers(values);
  const targetWidth = options.width !== undefined ? clampWidth(options.width) : null;
  const padChar = singleCellChar(options.padChar, " ");

  if (targetWidth === 0) return "";
  if (clean.length === 0) {
    return targetWidth !== null ? padChar.repeat(targetWidth) : "";
  }

  const series =
    targetWidth !== null ? resampleSeries(clean, targetWidth, options.stretch === true) : clean;

  const minVal =
    typeof options.min === "number" && Number.isFinite(options.min)
      ? options.min
      : Math.min(...series);
  const maxVal =
    typeof options.max === "number" && Number.isFinite(options.max)
      ? options.max
      : Math.max(...series);
  const span = maxVal - minVal;

  const maxIdx = SPARKLINE_BLOCKS.length - 1;
  let glyphs = "";
  for (const val of series) {
    let idx: number;
    if (span <= 0) {
      idx = val <= 0 ? 0 : 3;
    } else {
      const clamped = Math.max(minVal, Math.min(maxVal, val));
      const ratio = (clamped - minVal) / span;
      idx = Math.max(0, Math.min(maxIdx, Math.round(ratio * maxIdx)));
    }
    glyphs += SPARKLINE_BLOCKS[idx]!;
  }

  const styledGlyphs = options.color ? `${options.color}${glyphs}${style.reset}` : glyphs;
  if (targetWidth !== null && series.length < targetWidth) {
    const padCount = targetWidth - series.length;
    return `${padChar.repeat(padCount)}${styledGlyphs}`;
  }
  return styledGlyphs;
}

export function renderSparklineRow(
  label: string,
  values: readonly number[],
  width: number,
  options: SparklineRowOptions = {},
): string {
  const totalWidth = clampWidth(width);
  if (totalWidth === 0) return "";

  const gapSize = Math.max(0, Math.floor(options.gap ?? 1));
  const gap = " ".repeat(gapSize);
  const clean = finiteNumbers(values);
  const defaultValue = clean.length > 0 ? formatMetricNumber(clean[clean.length - 1]!) : "0";
  const valueText = options.valueText ?? defaultValue;

  const desiredValueW =
    options.valueWidth !== undefined
      ? clampWidth(options.valueWidth)
      : visibleLength(valueText);
  const desiredLabelW =
    options.labelWidth !== undefined
      ? clampWidth(options.labelWidth)
      : Math.min(Math.max(visibleLength(label), 1), Math.max(1, Math.floor(totalWidth * 0.35)));

  // Reserve space for label + value + gaps; give remaining cells to sparkline
  let valueW = Math.min(desiredValueW, Math.max(0, totalWidth - 2));
  let labelW = Math.min(desiredLabelW, Math.max(0, totalWidth - valueW - gapSize));
  let sparkW = totalWidth - labelW - valueW - (labelW > 0 ? gapSize : 0) - (valueW > 0 ? gapSize : 0);

  if (sparkW < 1) {
    // Ultra-narrow fallback: prioritize sparkline if possible, otherwise fit label
    if (totalWidth >= 4) {
      valueW = Math.min(valueW, Math.floor(totalWidth / 3));
      labelW = Math.min(labelW, Math.max(0, totalWidth - valueW - gapSize - 2));
      sparkW = Math.max(
        1,
        totalWidth - labelW - valueW - (labelW > 0 ? gapSize : 0) - (valueW > 0 ? gapSize : 0),
      );
    } else {
      return alignCell(label, totalWidth, "left");
    }
  }

  const parts: string[] = [];
  if (labelW > 0) parts.push(alignCell(label, labelW, "left"));
  parts.push(
    renderSparkline(values, {
      width: sparkW,
      min: options.min,
      max: options.max,
      padChar: options.padChar,
      stretch: options.stretch,
      color: options.color,
    }),
  );
  if (valueW > 0) parts.push(alignCell(valueText, valueW, "right"));

  const line = parts.join(gap);
  return visibleLength(line) === totalWidth ? line : alignCell(line, totalWidth, "left");
}

export function renderBar(
  value: number,
  maxValue: number,
  width: number,
  options: BarOptions = {},
): string {
  const target = clampWidth(width);
  if (target === 0) return "";

  const emptyChar = singleCellChar(options.emptyChar, "░");
  const useSubCells = options.useSubCells ?? true;
  const safeVal = Number.isFinite(value) ? Math.max(0, value) : 0;
  const safeMax = Number.isFinite(maxValue) ? Math.max(0, maxValue) : 0;
  const ratio = safeMax > 0 ? Math.max(0, Math.min(1, safeVal / safeMax)) : 0;

  let filled = "";
  let filledCells = 0;

  if (useSubCells) {
    const totalEighths = Math.round(ratio * target * 8);
    const fullCells = Math.min(target, Math.floor(totalEighths / 8));
    const remEighths = fullCells < target ? totalEighths % 8 : 0;
    filled = "█".repeat(fullCells) + (remEighths > 0 ? BAR_SUBCELL_BLOCKS[remEighths]! : "");
    filledCells = fullCells + (remEighths > 0 ? 1 : 0);
  } else {
    const fullCells = Math.min(target, Math.round(ratio * target));
    filled = "█".repeat(fullCells);
    filledCells = fullCells;
  }

  const emptyCells = Math.max(0, target - filledCells);
  const empty = emptyChar.repeat(emptyCells);

  const styledFilled = filled && options.color ? `${options.color}${filled}${style.reset}` : filled;
  const styledEmpty =
    empty && options.trackColor ? `${options.trackColor}${empty}${style.reset}` : empty;

  return `${styledFilled}${styledEmpty}`;
}

export function renderBarChart(
  items: readonly BarChartItem[],
  options: BarChartOptions,
): BarChartRenderResult {
  const width = clampWidth(options.width);
  if (width === 0) {
    return { lines: [], width: 0, maxValue: 0, labelWidth: 0, barWidth: 0, valueWidth: 0 };
  }

  if (items.length === 0) {
    return {
      lines: [alignCell(options.emptyMessage ?? "No data", width, "left")],
      width,
      maxValue: 0,
      labelWidth: 0,
      barWidth: 0,
      valueWidth: 0,
    };
  }

  const ordered = items.map((item, idx) => ({ item, idx }));
  if (options.sortByValue === "desc") {
    ordered.sort((a, b) => {
      const va = Number.isFinite(a.item.value) ? a.item.value : 0;
      const vb = Number.isFinite(b.item.value) ? b.item.value : 0;
      if (vb !== va) return vb - va;
      return a.idx - b.idx;
    });
  } else if (options.sortByValue === "asc") {
    ordered.sort((a, b) => {
      const va = Number.isFinite(a.item.value) ? a.item.value : 0;
      const vb = Number.isFinite(b.item.value) ? b.item.value : 0;
      if (va !== vb) return va - vb;
      return a.idx - b.idx;
    });
  }

  const safeValues = ordered.map(({ item }) => (Number.isFinite(item.value) ? Math.max(0, item.value) : 0));
  const computedMax = Math.max(0, ...safeValues);
  const maxValue =
    typeof options.maxValue === "number" && Number.isFinite(options.maxValue) && options.maxValue > 0
      ? options.maxValue
      : computedMax;
  const totalSum = safeValues.reduce((acc, v) => acc + v, 0);

  const formattedValues = ordered.map(({ item }, i) => {
    if (item.valueText !== undefined) return item.valueText;
    const valStr = formatMetricNumber(safeValues[i]!);
    if (!options.showPercent) return valStr;
    const pct = totalSum > 0 ? Math.round((safeValues[i]! / totalSum) * 100) : 0;
    return `${valStr} (${pct}%)`;
  });

  const gapSize = Math.max(0, Math.floor(options.gap ?? 1));
  const gap = " ".repeat(gapSize);

  const maxLabelSeen = Math.max(...ordered.map(({ item }) => visibleLength(item.label)), 1);
  const maxValueSeen = Math.max(...formattedValues.map((v) => visibleLength(v)), 1);

  let labelWidth =
    options.labelWidth !== undefined
      ? clampWidth(options.labelWidth)
      : Math.min(maxLabelSeen, Math.max(1, Math.floor(width * 0.35)));
  let valueWidth =
    options.valueWidth !== undefined
      ? clampWidth(options.valueWidth)
      : Math.min(maxValueSeen, Math.max(1, Math.floor(width * 0.25)));

  // Budget columns strictly inside `width`
  let overhead = (labelWidth > 0 ? gapSize : 0) + (valueWidth > 0 ? gapSize : 0);
  let barWidth = width - labelWidth - valueWidth - overhead;

  if (barWidth < 1) {
    // Shrink label first, then value, to preserve at least 1 cell for bar when width allows
    const minBar = width >= 5 ? 2 : width >= 3 ? 1 : 0;
    const availableForText = Math.max(0, width - minBar - overhead);
    if (labelWidth + valueWidth > availableForText) {
      const newLabelW = Math.min(labelWidth, Math.max(1, Math.floor(availableForText * 0.55)));
      const newValueW = Math.min(valueWidth, Math.max(0, availableForText - newLabelW));
      labelWidth = newLabelW;
      valueWidth = newValueW;
    }
    overhead = (labelWidth > 0 ? gapSize : 0) + (valueWidth > 0 ? gapSize : 0);
    barWidth = Math.max(0, width - labelWidth - valueWidth - overhead);
    if (barWidth === 0 && labelWidth + valueWidth > width) {
      valueWidth = 0;
      labelWidth = width;
    }
  }

  const lines = ordered.map(({ item }, i) => {
    const val = safeValues[i]!;
    const valText = formattedValues[i]!;
    const segments: string[] = [];

    if (labelWidth > 0) {
      segments.push(alignCell(item.label, labelWidth, "left"));
    }
    if (barWidth > 0) {
      segments.push(
        renderBar(val, maxValue, barWidth, {
          emptyChar: options.emptyChar,
          useSubCells: options.useSubCells,
          color: item.color ?? options.barColor,
          trackColor: options.trackColor,
        }),
      );
    }
    if (valueWidth > 0) {
      segments.push(alignCell(valText, valueWidth, "right"));
    }

    const combined = segments.join(gap);
    return visibleLength(combined) === width ? combined : alignCell(combined, width, "left");
  });

  return {
    lines,
    width,
    maxValue,
    labelWidth,
    barWidth,
    valueWidth,
  };
}

function defaultFormatCell(value: unknown): string {
  if (value === null || value === undefined) return "-";
  if (typeof value === "number") return formatMetricNumber(value);
  if (typeof value === "boolean") return value ? "yes" : "no";
  return String(value);
}

export function renderMetricsTable<T extends Record<string, unknown>>(
  columns: readonly MetricsTableColumn<T>[],
  rows: readonly T[],
  options: MetricsTableOptions,
): MetricsTableRenderResult {
  const width = clampWidth(options.width);
  if (width === 0 || columns.length === 0) {
    return { lines: [], width, columnWidths: [], visibleColumns: [] };
  }

  const separator = options.separator ?? "  ";
  const sepWidth = visibleLength(separator);
  const showHeader = options.showHeader ?? true;
  const showHeaderRule = options.showHeaderRule ?? true;
  const padToWidth = options.padToWidth ?? true;
  const ruleChar = singleCellChar(options.ruleChar, "─");

  // Format all cells up front for intrinsic width measurement
  const formattedRows: string[][] = rows.map((row, rowIdx) =>
    columns.map((col) => {
      const raw = row[col.key];
      return col.format ? col.format(raw, row, rowIdx) : defaultFormatCell(raw);
    }),
  );

  // Drop trailing columns only if even 1-cell columns + separators exceed total width
  let visibleCount = columns.length;
  while (visibleCount > 1 && visibleCount + (visibleCount - 1) * sepWidth > width) {
    visibleCount -= 1;
  }

  const activeCols = columns.slice(0, visibleCount);
  const totalSepWidth = Math.max(0, visibleCount - 1) * sepWidth;
  const availableColsWidth = Math.max(1, width - totalSepWidth);

  const minWidths = activeCols.map((col) => {
    const requested = col.minWidth !== undefined ? clampWidth(col.minWidth) : 1;
    return Math.max(1, requested);
  });

  const maxWidths = activeCols.map((col, idx) => {
    const maxW = col.maxWidth !== undefined ? clampWidth(col.maxWidth) : availableColsWidth;
    return Math.max(minWidths[idx]!, maxW);
  });

  const colWidths = activeCols.map((col, idx) => {
    if (col.width !== undefined) {
      return Math.max(1, Math.min(maxWidths[idx]!, clampWidth(col.width)));
    }
    let intrinsic = showHeader ? visibleLength(col.header) : 1;
    for (const fRow of formattedRows) {
      intrinsic = Math.max(intrinsic, visibleLength(fRow[idx]!));
    }
    return Math.max(minWidths[idx]!, Math.min(maxWidths[idx]!, intrinsic));
  });

  let sumWidths = colWidths.reduce((acc, w) => acc + w, 0);

  // Shrink down to fit availableColsWidth
  if (sumWidths > availableColsWidth) {
    let excess = sumWidths - availableColsWidth;
    // Phase 1: shrink above minWidths from widest column first
    while (excess > 0) {
      let widestIdx = -1;
      let widestSlack = 0;
      for (let i = 0; i < colWidths.length; i++) {
        const slack = colWidths[i]! - minWidths[i]!;
        if (slack > widestSlack) {
          widestSlack = slack;
          widestIdx = i;
        }
      }
      if (widestIdx === -1) break;
      colWidths[widestIdx] = colWidths[widestIdx]! - 1;
      excess -= 1;
    }
    // Phase 2: if minWidths still overflow, shrink down toward 1 cell
    while (excess > 0) {
      let widestIdx = -1;
      let widestVal = 1;
      for (let i = 0; i < colWidths.length; i++) {
        if (colWidths[i]! > widestVal) {
          widestVal = colWidths[i]!;
          widestIdx = i;
        }
      }
      if (widestIdx === -1) break;
      colWidths[widestIdx] = colWidths[widestIdx]! - 1;
      excess -= 1;
    }
    sumWidths = colWidths.reduce((acc, w) => acc + w, 0);
  }

  // Expand flex columns if space remains and padToWidth is enabled
  if (padToWidth && sumWidths < availableColsWidth) {
    let spare = availableColsWidth - sumWidths;
    const flexIndices = activeCols
      .map((col, idx) => ({ idx, weight: col.flex && col.flex > 0 ? col.flex : 0 }))
      .filter((entry) => entry.weight > 0);

    if (flexIndices.length > 0) {
      while (spare > 0) {
        let grew = false;
        for (const entry of flexIndices) {
          if (spare <= 0) break;
          if (colWidths[entry.idx]! < maxWidths[entry.idx]!) {
            colWidths[entry.idx] = colWidths[entry.idx]! + 1;
            spare -= 1;
            grew = true;
          }
        }
        if (!grew) break;
      }
    }
  }

  const lines: string[] = [];

  const finalizeLine = (rawLine: string): string => {
    const vw = visibleLength(rawLine);
    if (vw > width) return fitWidth(rawLine, width);
    if (padToWidth && vw < width) return `${rawLine}${" ".repeat(width - vw)}`;
    return rawLine;
  };

  if (showHeader) {
    const headerCells = activeCols.map((col, idx) => {
      const aligned = alignCell(col.header, colWidths[idx]!, col.align ?? "left");
      return options.headerStyle ? `${options.headerStyle}${aligned}${style.reset}` : aligned;
    });
    lines.push(finalizeLine(headerCells.join(separator)));

    if (showHeaderRule) {
      const tableUsedWidth = colWidths.reduce((acc, w) => acc + w, 0) + totalSepWidth;
      const ruleWidth = padToWidth ? width : Math.min(width, tableUsedWidth);
      lines.push(ruleChar.repeat(ruleWidth));
    }
  }

  if (formattedRows.length === 0) {
    const msg = options.emptyMessage ?? "No metrics";
    lines.push(padToWidth ? alignCell(msg, width, "left") : fitWidth(msg, Math.min(width, visibleLength(msg))));
  } else {
    for (const fRow of formattedRows) {
      const cells = activeCols.map((col, idx) =>
        alignCell(fRow[idx]!, colWidths[idx]!, col.align ?? "left"),
      );
      lines.push(finalizeLine(cells.join(separator)));
    }
  }

  return {
    lines,
    width,
    columnWidths: colWidths,
    visibleColumns: activeCols.map((c) => c.key),
  };
}

export function validateLinesExactWidth(
  lines: readonly string[],
  expectedWidth: number,
): WidthValidationResult {
  const target = clampWidth(expectedWidth);
  const violations: Array<{ lineIndex: number; actualWidth: number }> = [];
  for (let i = 0; i < lines.length; i++) {
    const actualWidth = visibleLength(lines[i]!);
    if (actualWidth !== target) {
      violations.push({ lineIndex: i, actualWidth });
    }
  }
  return {
    valid: violations.length === 0,
    expectedWidth: target,
    violations,
  };
}

export function renderStyledMetricBadge(label: string, value: string, color = fg.cyan): string {
  return `${style.dim}${label}:${style.reset} ${color}${value}${style.reset}`;
}

import { describe, expect, test } from "bun:test";

import { fg, stripAnsi, style, visibleLength } from "../src/tui/ansi.ts";
import {
  alignCell,
  renderBar,
  renderBarChart,
  renderMetricsTable,
  renderSparkline,
  renderSparklineRow,
  resampleSeries,
  validateLinesExactWidth,
} from "../src/tui/metrics-view.ts";

describe("Unicode sparkline renderer", () => {
  test("renders ascending, flat, zero, and empty series deterministically", () => {
    const asc = renderSparkline([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(asc).toBe("▁▂▃▄▅▆▇█");
    expect(visibleLength(asc)).toBe(8);

    expect(renderSparkline([0, 0, 0])).toBe("▁▁▁");
    expect(renderSparkline([5, 5, 5])).toBe("▄▄▄");
    expect(renderSparkline([])).toBe("");
    expect(renderSparkline([], { width: 6, padChar: "·" })).toBe("······");
  });

  test("resamples, pads, stretches, and colors sparklines to exact cell width", () => {
    const downsampled = renderSparkline([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], {
      width: 5,
      color: fg.green,
    });
    expect(visibleLength(downsampled)).toBe(5);
    expect(stripAnsi(downsampled)).toBe("▁▃▅▆█");

    const padded = renderSparkline([10, 20, 30], { width: 6, padChar: " " });
    expect(visibleLength(padded)).toBe(6);
    expect(padded).toBe("   ▁▅█");

    const stretched = renderSparkline([0, 100], { width: 6, stretch: true });
    expect(visibleLength(stretched)).toBe(6);
    expect(stretched).toBe("▁▁▁███");

    expect(resampleSeries([10, 20, 30, 40], 2)).toEqual([15, 35]);

    for (const width of [4, 12, 24, 48]) {
      const row = renderSparklineRow("tokens/hr", [12, 18, 9, 25, 31, 28, 42], width, {
        color: fg.cyan,
        valueText: "42k",
      });
      expect(visibleLength(row)).toBe(width);
    }
  });
});

describe("proportional bar chart renderer", () => {
  test("renders sub-cell and whole-cell bars to exact terminal widths", () => {
    expect(renderBar(0, 100, 10)).toBe("░░░░░░░░░░");
    expect(renderBar(100, 100, 10)).toBe("██████████");
    expect(renderBar(50, 100, 10)).toBe("█████░░░░░");

    // 25% of 5 cells = 1.25 cells = 10 eighths = 1 full block + 2/8 (▎) + 3 empty
    const subCell = renderBar(25, 100, 5, { useSubCells: true });
    expect(subCell).toBe("█▎░░░");
    expect(visibleLength(subCell)).toBe(5);

    const colored = renderBar(75, 100, 8, {
      color: fg.brightCyan,
      trackColor: fg.gray,
    });
    expect(visibleLength(colored)).toBe(8);
  });

  test("renders bar charts across wide, narrow, and wide-Unicode labels with exact widths", () => {
    const items = [
      { label: "glm-4.7-flashx", value: 0.42, valueText: "$0.42", color: fg.green },
      { label: "claude-sonnet-4", value: 1.25, valueText: "$1.25", color: fg.yellow },
      { label: "日本語モデル 🚀", value: 0.85, color: fg.cyan },
    ];

    for (const width of [6, 12, 20, 40, 64]) {
      const chart = renderBarChart(items, {
        width,
        showPercent: true,
        sortByValue: "desc",
      });
      expect(chart.lines).toHaveLength(3);
      const check = validateLinesExactWidth(chart.lines, width);
      expect(check.valid).toBe(true);
    }

    const sortedChart = renderBarChart(items, { width: 50, sortByValue: "desc" });
    expect(stripAnsi(sortedChart.lines[0]!)).toContain("claude-sonnet-4");
    expect(stripAnsi(sortedChart.lines[2]!)).toContain("glm-4.7-flashx");

    const emptyChart = renderBarChart([], { width: 24, emptyMessage: "No spend data" });
    expect(emptyChart.lines).toHaveLength(1);
    expect(visibleLength(emptyChart.lines[0]!)).toBe(24);
  });
});

describe("tabular-metrics renderer", () => {
  test("aligns columns, embeds sparklines, and strictly fits every terminal width", () => {
    const rows = [
      {
        model: "glm-4.7-flashx",
        calls: 42,
        costUsd: 0.0912,
        trend: [2, 4, 6, 5, 9, 12],
      },
      {
        model: "claude-sonnet-4",
        calls: 7,
        costUsd: 0.215,
        trend: [1, 1, 3, 2, 4, 3],
      },
      {
        model: "テスト-agent",
        calls: 15,
        costUsd: 0.045,
        trend: [5, 5, 5, 5, 5, 5],
      },
    ];

    const columns = [
      { key: "model", header: "Model", align: "left" as const, minWidth: 6, flex: 1 },
      { key: "calls", header: "Calls", align: "right" as const, minWidth: 5 },
      {
        key: "costUsd",
        header: "Cost",
        align: "right" as const,
        minWidth: 7,
        format: (v: unknown) => `$${Number(v).toFixed(4)}`,
      },
      {
        key: "trend",
        header: "Trend",
        align: "left" as const,
        width: 6,
        format: (v: unknown) =>
          renderSparkline(v as number[], { width: 6, color: fg.green }),
      },
    ];

    for (const width of [8, 16, 28, 46, 72]) {
      const rendered = renderMetricsTable(columns, rows, {
        width,
        separator: " │ ",
        headerStyle: style.bold,
      });
      // Header + rule + 3 rows = 5 lines
      expect(rendered.lines).toHaveLength(5);
      const validation = validateLinesExactWidth(rendered.lines, width);
      expect(validation.valid).toBe(true);
    }

    const wide = renderMetricsTable(columns, rows, { width: 52, separator: "  " });
    expect(wide.visibleColumns).toEqual(["model", "calls", "costUsd", "trend"]);
    expect(stripAnsi(wide.lines[2]!)).toContain("$0.0912");
    expect(stripAnsi(wide.lines[2]!)).toContain("▁▂▄▃▆█");

    // Empty rows still render header + rule + emptyMessage at exact width
    const empty = renderMetricsTable(columns, [], { width: 32, emptyMessage: "No rows" });
    expect(empty.lines).toHaveLength(3);
    expect(validateLinesExactWidth(empty.lines, 32).valid).toBe(true);

    // Alignment helper exactness with ANSI and CJK
    expect(visibleLength(alignCell(`${fg.yellow}日本語${style.reset}`, 10, "center"))).toBe(10);
    expect(visibleLength(alignCell("long-label-here", 6, "right"))).toBe(6);
  });
});

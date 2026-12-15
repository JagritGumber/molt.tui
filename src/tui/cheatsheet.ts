// Cheatsheet overlay: press ? from any screen to toggle.
// Renders directly from the pure keymap-help layout model.

import { cursor, fg, bg, style, write, getTermSize, fitWidth, visibleLength } from "./ansi.ts";
import {
  computeKeymapHelpLayout,
  getKeymapSections,
  getKnownKeymapScreens,
  type KeymapHelpColumn,
  type KeymapHelpLayout,
  type KeymapHelpRow,
  type KeymapSection,
} from "./keymap-help.ts";

export {
  computeKeymapHelpLayout,
  getKeymapSections,
  getKnownKeymapScreens,
  type KeymapHelpColumn,
  type KeymapHelpLayout,
  type KeymapHelpRow,
  type KeymapSection,
};

let visible = false;

export function isCheatsheetVisible(): boolean {
  return visible;
}

export function toggleCheatsheet() {
  visible = !visible;
}

export function hideCheatsheet() {
  visible = false;
}

export function drawCheatsheet(activeScreen: string) {
  if (!visible) return;

  const layout = computeKeymapHelpLayout(activeScreen, getTermSize());
  if (!layout.visible) return;

  const { startRow, startCol, width: totalWidth, height } = layout.box;
  const bgFill = bg.rgb(15, 15, 30);

  // Draw background
  for (let r = startRow; r < startRow + height; r++) {
    cursor.to(r, startCol);
    write(`${bgFill}${" ".repeat(totalWidth)}${style.reset}`);
  }

  // Border
  cursor.to(startRow, startCol);
  write(`${bgFill}${fg.cyan}┌${"─".repeat(totalWidth - 2)}┐${style.reset}`);
  for (let r = startRow + 1; r < startRow + height - 1; r++) {
    cursor.to(r, startCol);
    write(`${bgFill}${fg.cyan}│${style.reset}`);
    cursor.to(r, startCol + totalWidth - 1);
    write(`${bgFill}${fg.cyan}│${style.reset}`);
  }
  cursor.to(startRow + height - 1, startCol);
  write(`${bgFill}${fg.cyan}└${"─".repeat(totalWidth - 2)}┘${style.reset}`);

  // Header
  cursor.to(startRow + 1, startCol + 2);
  const { title, dismiss, showDismiss, budget } = layout.header;
  if (showDismiss) {
    const pad = budget - visibleLength(title) - visibleLength(dismiss);
    write(
      `${bgFill}${fg.brightCyan}${style.bold}${title}${style.reset}${bgFill}${" ".repeat(pad)}${fg.gray}${dismiss}${style.reset}`,
    );
  } else {
    write(`${bgFill}${fg.brightCyan}${style.bold}${fitWidth(title, budget)}${style.reset}`);
  }

  // Columns
  for (const column of layout.columns) {
    if (column.width <= 0) continue;
    let r = startRow + 3;
    for (const row of column.rows) {
      if (row.kind === "section") {
        cursor.to(r, column.col);
        write(`${bgFill}${fg.brightYellow}${style.bold}${row.text}${style.reset}`);
      } else if (row.kind === "entry") {
        cursor.to(r, column.col);
        write(
          `${bgFill}${fg.brightCyan}${style.bold}${row.keyText}${style.reset}${bgFill}${fg.white}${row.descText}${style.reset}`,
        );
      }
      r++;
    }
  }
}

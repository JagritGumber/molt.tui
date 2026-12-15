// Pure keymap-help model and layout engine for the TUI cheatsheet overlay.

import { fitWidth, visibleLength } from "./ansi.ts";

export interface KeymapSection {
  title: string;
  keys: ReadonlyArray<readonly [string, string]>;
}

export type KeymapHelpRow =
  | { kind: "section"; text: string }
  | { kind: "entry"; keyText: string; descText: string }
  | { kind: "spacer" };

export interface KeymapHelpColumn {
  col: number;
  width: number;
  keyWidth: number;
  descWidth: number;
  rows: KeymapHelpRow[];
  truncatedCount: number;
}

export interface KeymapHelpLayout {
  visible: boolean;
  mode: "hidden" | "single" | "two-column";
  activeScreen: string;
  sections: KeymapSection[];
  box: {
    startRow: number;
    startCol: number;
    width: number;
    height: number;
  };
  header: {
    title: string;
    dismiss: string;
    showDismiss: boolean;
    budget: number;
  };
  columns: KeymapHelpColumn[];
  truncatedRows: number;
  totalContentRows: number;
}

export const KEYMAP_SECTIONS: Readonly<Record<string, readonly KeymapSection[]>> = {
  global: [
    {
      title: "Global",
      keys: [
        ["q", "quit molt.tui"],
        ["Esc", "go back"],
        ["?", "toggle this cheatsheet"],
        ["↑/k ↓/j", "navigate up / down"],
        ["Enter", "select / confirm"],
      ],
    },
  ],
  dashboard: [],
  git: [
    {
      title: "Git: Tabs",
      keys: [
        ["1-8 / Tab", "log status branch tags stash remote PRs diff"],
        ["j/k", "select / scroll"],
        ["r", "refresh"],
      ],
    },
    {
      title: "Git: Log",
      keys: [
        ["enter", "view commit diff"],
        ["b", "checkout branch"],
        ["c", "cherry-pick"],
        ["v", "revert"],
        ["n", "new branch here"],
        ["C", "compare commits"],
        ["/", "search / clear"],
        ["M", "mute merge commits"],
      ],
    },
    {
      title: "Git: Status",
      keys: [
        ["a/u", "stage / unstage file"],
        ["s", "stage all"],
        ["S", "stash changes"],
        ["R", "reset (soft/mixed/hard)"],
        ["f/p/P", "fetch / pull / push"],
      ],
    },
    {
      title: "Git: Branch/Tag/Stash",
      keys: [
        ["enter", "checkout"],
        ["n", "new branch/tag"],
        ["D", "delete"],
        ["m", "merge into current"],
        ["e", "rebase onto"],
        ["a/p", "apply / pop stash"],
      ],
    },
  ],
  social: [
    {
      title: "Social: Agent Controls",
      keys: [
        ["S", "start / stop agent"],
        ["P / E / H", "post / engage / check home"],
        ["Tab / A", "switch panel / cycle agent"],
        ["j / k", "scroll posts (PgUp/PgDn/g/G)"],
        ["[ / ]", "scroll activity log"],
        ["T / V", "teach agent / review mode"],
        ["X / I / C", "trend tweet / thought / copy"],
      ],
    },
  ],
  tasks: [
    {
      title: "Tasks: Navigation",
      keys: [
        ["j / k", "move down / up"],
        ["g / G", "jump top / bottom"],
        ["Tab", "cycle filter"],
      ],
    },
    {
      title: "Tasks: Quick Actions",
      keys: [
        ["Space", "toggle status (○→◑→●)"],
        ["x", "mark done / undo"],
        ["p", "cycle priority (▽→■→▲)"],
        ["n", "new task (form)"],
        ["e", "edit selected"],
        ["d", "delete selected"],
      ],
    },
    {
      title: "Tasks: Command Bar (:)",
      keys: [
        [":add <title>", "create task"],
        ["  !high @tag", "  inline priority & tag"],
        ["  due tomorrow", "  inline due date"],
        [":done [n]", "mark task done"],
        [":wip [n]", "start task"],
        [":todo [n]", "reset to todo"],
        [":high/med/low", "set priority"],
        [":due <date>", "today/tmr/+3d/2026-04-01"],
        [":tag <t>", "add tags"],
        [":untag <t>", "remove tags"],
        [":rename <t>", "rename current task"],
        [":del [n]", "delete task"],
        [":clear done", "wipe all completed"],
        [":filter <s>", "all/todo/active/done"],
        ["↑ / ↓", "command history"],
      ],
    },
  ],
  agents: [
    {
      title: "Agents",
      keys: [
        ["↑↓ / j k", "navigate agents"],
        ["Enter", "edit agent"],
        ["n", "new agent"],
        ["d", "delete agent"],
        ["Esc", "back"],
      ],
    },
  ],
  settings: [
    {
      title: "Settings",
      keys: [
        ["Tab / ↓", "next field"],
        ["Shift+Tab / ↑", "prev field"],
        ["Enter", "save"],
        ["Esc", "discard & back"],
      ],
    },
  ],
  onboarding: [
    {
      title: "Onboarding",
      keys: [
        ["Tab / ↓", "next field"],
        ["Enter", "test / continue"],
        ["s", "skip (on failure)"],
        ["Esc", "go back / skip all"],
      ],
    },
  ],
  generate: [
    {
      title: "Generate Post",
      keys: [
        ["Tab / ↓", "next field"],
        ["Enter", "generate"],
        ["Esc", "back"],
      ],
    },
  ],
  post: [
    {
      title: "Post to Moltbook",
      keys: [
        ["Enter", "publish"],
        ["Esc", "back"],
      ],
    },
  ],
  feed: [
    {
      title: "Feed",
      keys: [
        ["↑↓ / j k", "scroll posts"],
        ["Enter", "view post"],
        ["r", "refresh"],
        ["Esc", "back"],
      ],
    },
  ],
};

export const MIN_KEYMAP_WIDTH = 16;
export const MIN_KEYMAP_HEIGHT = 6;
export const TWO_COLUMN_MIN_WIDTH = 50;

export function getKnownKeymapScreens(): string[] {
  return Object.keys(KEYMAP_SECTIONS).sort();
}

export function getKeymapSections(activeScreen: string): KeymapSection[] {
  const screenKey = activeScreen.trim();
  const globalSections = KEYMAP_SECTIONS.global ?? [];
  if (!screenKey || screenKey === "global") {
    return [...globalSections];
  }
  const specific = KEYMAP_SECTIONS[screenKey] ?? [];
  return [...globalSections, ...specific];
}

function buildColumnRows(
  sections: readonly KeymapSection[],
  col: number,
  width: number,
  maxRows: number,
): KeymapHelpColumn {
  const safeWidth = Math.max(0, width);
  const keyWidth = safeWidth > 0 ? Math.max(1, Math.min(16, Math.floor(safeWidth * 0.4))) : 0;
  const descWidth = Math.max(0, safeWidth - keyWidth);

  const allRows: KeymapHelpRow[] = [];
  for (const sec of sections) {
    allRows.push({ kind: "section", text: fitWidth(sec.title, safeWidth) });
    for (const [key, desc] of sec.keys) {
      allRows.push({
        kind: "entry",
        keyText: keyWidth > 0 ? fitWidth(key, keyWidth) : "",
        descText: descWidth > 0 ? fitWidth(desc, descWidth) : "",
      });
    }
    allRows.push({ kind: "spacer" });
  }

  // Drop trailing spacer so truncated count only counts real clipped lines
  if (allRows.length > 0 && allRows[allRows.length - 1]?.kind === "spacer") {
    allRows.pop();
  }

  const limit = Math.max(0, maxRows);
  const visibleRows = allRows.slice(0, limit);
  const truncatedCount = Math.max(0, allRows.length - visibleRows.length);

  return {
    col,
    width: safeWidth,
    keyWidth,
    descWidth,
    rows: visibleRows,
    truncatedCount,
  };
}

export function computeKeymapHelpLayout(
  activeScreen: string,
  termSize: { rows: number; cols: number },
): KeymapHelpLayout {
  const rows =
    typeof termSize.rows === "number" && Number.isFinite(termSize.rows)
      ? Math.max(0, Math.floor(termSize.rows))
      : 0;
  const cols =
    typeof termSize.cols === "number" && Number.isFinite(termSize.cols)
      ? Math.max(0, Math.floor(termSize.cols))
      : 0;

  const sections = getKeymapSections(activeScreen);
  let totalContentRows = 2; // title + blank
  for (const s of sections) {
    totalContentRows += 1 + s.keys.length + 1;
  }

  const width = Math.min(78, cols - 4);
  const height = Math.min(totalContentRows + 2, rows - 4);

  const title = "Molt.tui Cheatsheet";
  const dismiss = "press ? to close";

  if (width < MIN_KEYMAP_WIDTH || height < MIN_KEYMAP_HEIGHT) {
    return {
      visible: false,
      mode: "hidden",
      activeScreen,
      sections,
      box: { startRow: 1, startCol: 1, width: Math.max(0, width), height: Math.max(0, height) },
      header: { title, dismiss, showDismiss: false, budget: 0 },
      columns: [],
      truncatedRows: totalContentRows,
      totalContentRows,
    };
  }

  const singleCol = width < TWO_COLUMN_MIN_WIDTH;
  const colWidth = singleCol ? width - 4 : Math.floor((width - 3) / 2);
  const startCol = Math.max(1, Math.floor((cols - width) / 2));
  const startRow = Math.max(1, Math.floor((rows - height) / 2));
  const budget = Math.max(1, width - 4);
  const showDismiss = visibleLength(title) + 1 + visibleLength(dismiss) <= budget;

  // Body spans rows [startRow + 3, startRow + height - 2)
  const maxBodyRows = Math.max(0, height - 5);

  const columns: KeymapHelpColumn[] = [];
  if (singleCol) {
    columns.push(buildColumnRows(sections, startCol + 2, colWidth, maxBodyRows));
  } else {
    const split = Math.ceil(sections.length / 2);
    const leftSections = sections.slice(0, split);
    const rightSections = sections.slice(split);
    columns.push(buildColumnRows(leftSections, startCol + 2, colWidth, maxBodyRows));
    columns.push(buildColumnRows(rightSections, startCol + 2 + colWidth + 3, colWidth, maxBodyRows));
  }

  const truncatedRows = columns.reduce((acc, c) => acc + c.truncatedCount, 0);

  return {
    visible: true,
    mode: singleCol ? "single" : "two-column",
    activeScreen,
    sections,
    box: { startRow, startCol, width, height },
    header: { title, dismiss, showDismiss, budget },
    columns,
    truncatedRows,
    totalContentRows,
  };
}

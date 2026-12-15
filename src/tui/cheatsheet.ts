// Cheatsheet overlay — press ? from any screen to toggle

import { cursor, fg, bg, style, write, getTermSize, fitWidth, visibleLength } from "./ansi.ts";

interface Section {
  title: string;
  keys: [string, string][]; // [key, description]
}

const SECTIONS: Record<string, Section[]> = {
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
      title: "Git — Tabs",
      keys: [
        ["1-8 / Tab", "log status branch tags stash remote PRs diff"],
        ["j/k", "select / scroll"],
        ["r", "refresh"],
      ],
    },
    {
      title: "Git — Log",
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
      title: "Git — Status",
      keys: [
        ["a/u", "stage / unstage file"],
        ["s", "stage all"],
        ["S", "stash changes"],
        ["R", "reset (soft/mixed/hard)"],
        ["f/p/P", "fetch / pull / push"],
      ],
    },
    {
      title: "Git — Branch/Tag/Stash",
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
      title: "Tasks — Navigation",
      keys: [
        ["j / k", "move down / up"],
        ["g / G", "jump top / bottom"],
        ["Tab", "cycle filter"],
      ],
    },
    {
      title: "Tasks — Quick Actions",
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
      title: "Tasks — Command Bar (:)",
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

  const { rows, cols } = getTermSize();

  // Collect sections: global + screen-specific
  const sections = [...(SECTIONS.global || []), ...(SECTIONS[activeScreen] || [])];

  // Calculate height
  let totalLines = 2; // title + blank
  for (const s of sections) {
    totalLines += 1 + s.keys.length + 1; // section title + keys + gap
  }

  // Layout: single column on small screens, two columns on wide
  const totalWidth = Math.min(78, cols - 4);
  const height = Math.min(totalLines + 2, rows - 4);
  if (totalWidth < 16 || height < 6) return;

  const singleCol = totalWidth < 50;
  const colWidth = singleCol ? totalWidth - 4 : Math.floor((totalWidth - 3) / 2);
  const startCol = Math.max(1, Math.floor((cols - totalWidth) / 2));
  const startRow = Math.max(1, Math.floor((rows - height) / 2));

  // Draw background
  for (let r = startRow; r < startRow + height; r++) {
    cursor.to(r, startCol);
    write(`${bg.rgb(15, 15, 30)}${" ".repeat(totalWidth)}${style.reset}`);
  }

  // Border
  cursor.to(startRow, startCol);
  write(`${bg.rgb(15, 15, 30)}${fg.cyan}┌${"─".repeat(totalWidth - 2)}┐${style.reset}`);
  for (let r = startRow + 1; r < startRow + height - 1; r++) {
    cursor.to(r, startCol);
    write(`${bg.rgb(15, 15, 30)}${fg.cyan}│${style.reset}`);
    cursor.to(r, startCol + totalWidth - 1);
    write(`${bg.rgb(15, 15, 30)}${fg.cyan}│${style.reset}`);
  }
  cursor.to(startRow + height - 1, startCol);
  write(`${bg.rgb(15, 15, 30)}${fg.cyan}└${"─".repeat(totalWidth - 2)}┘${style.reset}`);

  // Title
  cursor.to(startRow + 1, startCol + 2);
  const title = "Molt.tui Cheatsheet";
  const dismiss = "press ? to close";
  const headerBudget = Math.max(1, totalWidth - 4);
  const bgFill = bg.rgb(15, 15, 30);
  if (visibleLength(title) + 1 + visibleLength(dismiss) <= headerBudget) {
    const pad = headerBudget - visibleLength(title) - visibleLength(dismiss);
    write(
      `${bgFill}${fg.brightCyan}${style.bold}${title}${style.reset}${bgFill}${" ".repeat(pad)}${fg.gray}${dismiss}${style.reset}`,
    );
  } else {
    write(`${bgFill}${fg.brightCyan}${style.bold}${fitWidth(title, headerBudget)}${style.reset}`);
  }

  // Draw sections in two columns
  const leftSections = sections.slice(0, Math.ceil(sections.length / 2));
  const rightSections = sections.slice(Math.ceil(sections.length / 2));

  let row = startRow + 3;
  const maxRow = startRow + height - 2;

  function drawColumn(secs: Section[], col: number, maxW: number) {
    if (maxW <= 0) return;
    let r = row;
    const keyW = Math.max(1, Math.min(16, Math.floor(maxW * 0.4)));
    const descW = Math.max(0, maxW - keyW);

    for (const sec of secs) {
      if (r >= maxRow) break;

      cursor.to(r, col);
      const t = fitWidth(sec.title, maxW);
      write(`${bgFill}${fg.brightYellow}${style.bold}${t}${style.reset}`);
      r++;

      for (const [key, desc] of sec.keys) {
        if (r >= maxRow) break;
        cursor.to(r, col);
        const k = fitWidth(key, keyW);
        const d = descW > 0 ? fitWidth(desc, descW) : "";
        write(`${bgFill}${fg.brightCyan}${style.bold}${k}${style.reset}${bgFill}${fg.white}${d}${style.reset}`);
        r++;
      }
      r++;
    }
  }

  if (singleCol) {
    // Stack all sections in one column
    drawColumn(sections, startCol + 2, colWidth);
  } else {
    drawColumn(leftSections, startCol + 2, colWidth);
    drawColumn(rightSections, startCol + 2 + colWidth + 3, colWidth);
  }
}

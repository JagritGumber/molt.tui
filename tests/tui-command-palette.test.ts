import { describe, expect, test } from "bun:test";
import { visibleLength } from "../src/tui/ansi.ts";
import {
  auditKeymapSections,
  buildCommandsFromKeymap,
  buildHelpScreenRows,
  buildPaletteRows,
  DEFAULT_PALETTE_COMMANDS,
  detectKeybindingConflicts,
  fuzzyMatchText,
  normalizeKeyBinding,
  searchCommandPalette,
  type CommandAction,
} from "../src/tui/command-palette.ts";

describe("pure TUI command palette and fuzzy action ranker", () => {
  test("ranks exact, prefix, word-boundary substring, and subsequence matches in deterministic order", () => {
    const exact = fuzzyMatchText("quit", "Quit");
    const prefix = fuzzyMatchText("quit", "Quit Molt.tui");
    const boundary = fuzzyMatchText("quit", "Force Quit App");
    const subseq = fuzzyMatchText("quit", "Queue Utility Items");
    const miss = fuzzyMatchText("zzz", "Quit Molt.tui");

    expect(exact.matched).toBe(true);
    expect(prefix.matched).toBe(true);
    expect(boundary.matched).toBe(true);
    expect(subseq.matched).toBe(true);
    expect(miss.matched).toBe(false);

    expect(exact.score).toBeGreaterThan(prefix.score);
    expect(prefix.score).toBeGreaterThan(boundary.score);
    expect(boundary.score).toBeGreaterThan(subseq.score);

    // Every reported index must match the corresponding query character case-insensitively
    const target = "Queue Utility Items";
    const chars = subseq.indices.map((i) => target[i]!.toLowerCase()).join("");
    expect(chars).toBe("quit");
  });

  test("boosts active-screen commands and searches across label, category, keywords, and shortcuts", () => {
    const onTasks = searchCommandPalette(DEFAULT_PALETTE_COMMANDS, {
      query: "new",
      activeScreen: "tasks",
    });
    expect(onTasks.hits.length).toBeGreaterThanOrEqual(2);
    expect(onTasks.hits[0]!.action.id).toBe("tasks.new");
    expect(onTasks.hits[0]!.activeScreenMatch).toBe(true);

    const onAgents = searchCommandPalette(DEFAULT_PALETTE_COMMANDS, {
      query: "new",
      activeScreen: "agents",
    });
    expect(onAgents.hits[0]!.action.id).toBe("agents.new");

    const byCombined = searchCommandPalette(DEFAULT_PALETTE_COMMANDS, { query: "git stash" });
    expect(byCombined.hits[0]!.action.id).toBe("git.stash");

    const byKeyword = searchCommandPalette(DEFAULT_PALETTE_COMMANDS, { query: "autopilot" });
    expect(byKeyword.hits[0]!.action.id).toBe("social.toggle");
  });

  test("builds column-safe palette rows with selection clamping and viewport scrolling", () => {
    const search = searchCommandPalette(DEFAULT_PALETTE_COMMANDS, { activeScreen: "tasks" });
    const model = buildPaletteRows(search.hits, {
      width: 44,
      maxVisible: 4,
      selectedIndex: 6,
      scrollOffset: 0,
    });

    expect(model.rows.length).toBe(4);
    expect(model.scrollOffset).toBe(3);
    expect(model.hasMoreAbove).toBe(true);
    expect(model.hasMoreBelow).toBe(true);
    expect(model.rows.filter((r) => r.selected).length).toBe(1);
    for (const row of model.rows) {
      expect(visibleLength(row.rendered)).toBe(44);
    }

    const empty = buildPaletteRows([], { width: 32 });
    expect(empty.rows.length).toBe(1);
    expect(empty.rows[0]!.kind).toBe("empty");
    expect(visibleLength(empty.rows[0]!.rendered)).toBe(32);
  });
});

describe("keybinding conflict checker and help-screen row builder", () => {
  test("normalizes single letters (case-sensitive), modifiers, and multi-key chords", () => {
    expect(normalizeKeyBinding("s")).toEqual(["s"]);
    expect(normalizeKeyBinding("S")).toEqual(["S"]);
    expect(normalizeKeyBinding("ctrl-k")).toEqual(["Ctrl+k"]);
    expect(normalizeKeyBinding("Ctrl+K")).toEqual(["Ctrl+k"]);
    expect(normalizeKeyBinding("Shift+Tab")).toEqual(["Shift+Tab"]);
    expect(normalizeKeyBinding("j / k")).toEqual(["j", "k"]);
    expect(normalizeKeyBinding("/")).toEqual(["/"]);
    expect(normalizeKeyBinding(":add <title>")).toEqual([]);
  });

  test("detects duplicate bindings in same scope and global shadow conflicts", () => {
    const actions: CommandAction[] = [
      { id: "g.quit", label: "Quit", category: "Global", screen: "global", shortcut: "q" },
      { id: "g.palette", label: "Palette", category: "Global", screen: "global", shortcut: "Ctrl+K" },
      { id: "t.add", label: "Add", category: "Tasks", screen: "tasks", shortcut: "n" },
      { id: "t.note", label: "Add Note", category: "Tasks", screen: "tasks", shortcut: "n" },
      { id: "t.quick", label: "Quick Filter", category: "Tasks", screen: "tasks", shortcut: "q" },
      { id: "t.upper", label: "Upper N", category: "Tasks", screen: "tasks", shortcut: "N" },
    ];

    const report = detectKeybindingConflicts(actions);
    expect(report.hasConflicts).toBe(true);
    expect(report.errorCount).toBe(1);
    expect(report.warningCount).toBe(1);
    expect(report.conflicts[0]!.kind).toBe("duplicate");
    expect(report.conflicts[0]!.key).toBe("n");
    expect(report.conflicts[1]!.kind).toBe("global_shadow");
    expect(report.conflicts[1]!.key).toBe("q");

    // Default palette commands have zero duplicate errors
    const defaultAudit = detectKeybindingConflicts(DEFAULT_PALETTE_COMMANDS);
    expect(defaultAudit.errorCount).toBe(0);

    // Built-in KEYMAP_SECTIONS can be audited cleanly
    const keymapAudit = auditKeymapSections();
    expect(keymapAudit.checkedBindings).toBeGreaterThan(20);
    expect(buildCommandsFromKeymap("tasks").length).toBeGreaterThan(5);
  });

  test("builds deterministic, column-safe help-screen rows with conflict badges", () => {
    const actions: CommandAction[] = [
      { id: "g.help", label: "Toggle Help", category: "Global", screen: "global", shortcut: "?" },
      { id: "t.new", label: "New Task", category: "Tasks", screen: "tasks", shortcut: "n" },
      { id: "t.dup", label: "Duplicate N", category: "Tasks", screen: "tasks", shortcut: "n" },
    ];

    const rows = buildHelpScreenRows(actions, { width: 40, activeScreen: "tasks" });
    expect(rows[0]!.kind).toBe("section");
    expect(rows[0]!.kind === "section" ? rows[0]!.category : "").toBe("Global");

    const entryRows = rows.filter((r) => r.kind === "entry");
    expect(entryRows.length).toBe(3);
    const conflictEntries = entryRows.filter((r) => r.kind === "entry" && r.hasConflict);
    expect(conflictEntries.length).toBe(2);

    for (const row of rows) {
      expect(visibleLength(row.rendered)).toBe(40);
    }

    const filteredEmpty = buildHelpScreenRows(actions, {
      width: 36,
      query: "nonexistent-command-xyz",
    });
    expect(filteredEmpty.length).toBe(1);
    expect(filteredEmpty[0]!.kind).toBe("empty");
    expect(visibleLength(filteredEmpty[0]!.rendered)).toBe(36);
  });
});

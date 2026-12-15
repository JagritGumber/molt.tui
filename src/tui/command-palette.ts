// Pure TUI command palette, deterministic fuzzy action ranker,
// keybinding conflict checker, and column-safe help-screen row builder.

import { fitWidth, visibleLength } from "./ansi.ts";
import { KEYMAP_SECTIONS, type KeymapSection } from "./keymap-help.ts";

export interface CommandAction {
  id: string;
  label: string;
  category: string;
  screen?: string;
  shortcut?: string;
  keywords?: readonly string[];
  description?: string;
  priority?: number;
  disabled?: boolean;
}

export interface FuzzyMatchResult {
  matched: boolean;
  score: number;
  indices: number[];
}

export interface RankedCommandAction {
  action: CommandAction;
  score: number;
  matchField: "label" | "shortcut" | "keyword" | "category" | "description" | "none";
  labelIndices: number[];
  activeScreenMatch: boolean;
}

export interface CommandPaletteSearchOptions {
  query?: string;
  activeScreen?: string;
  categories?: readonly string[];
  includeDisabled?: boolean;
  limit?: number;
}

export interface CommandPaletteSearchResult {
  query: string;
  totalCommands: number;
  matchedCount: number;
  hits: RankedCommandAction[];
}

export type KeybindingConflictKind = "duplicate" | "global_shadow";

export interface KeybindingConflict {
  kind: KeybindingConflictKind;
  severity: "error" | "warning";
  scope: string;
  key: string;
  actions: readonly { id: string; label: string; screen: string; rawShortcut: string }[];
  message: string;
}

export interface KeybindingConflictReport {
  hasConflicts: boolean;
  errorCount: number;
  warningCount: number;
  checkedBindings: number;
  conflicts: KeybindingConflict[];
  byScope: Record<string, KeybindingConflict[]>;
}

export interface PaletteRow {
  kind: "item" | "empty";
  actionId: string | null;
  selected: boolean;
  labelText: string;
  shortcutText: string;
  rendered: string;
  labelIndices: number[];
}

export interface PaletteRenderModel {
  width: number;
  selectedIndex: number;
  scrollOffset: number;
  totalItems: number;
  rows: PaletteRow[];
  hasMoreAbove: boolean;
  hasMoreBelow: boolean;
}

export interface PaletteRowOptions {
  width: number;
  maxVisible?: number;
  selectedIndex?: number;
  scrollOffset?: number;
  showCategory?: boolean;
  showShortcut?: boolean;
}

export type HelpScreenRow =
  | { kind: "section"; category: string; text: string; rendered: string }
  | {
      kind: "entry";
      actionId: string;
      keyText: string;
      labelText: string;
      hasConflict: boolean;
      rendered: string;
    }
  | { kind: "spacer"; rendered: string }
  | { kind: "empty"; text: string; rendered: string };

export interface HelpScreenRowOptions {
  width: number;
  activeScreen?: string;
  query?: string;
  includeConflictBadges?: boolean;
  keyColumnWidth?: number;
}

export const DEFAULT_PALETTE_COMMANDS: readonly CommandAction[] = [
  {
    id: "global.quit",
    label: "Quit Molt.tui",
    category: "Global",
    screen: "global",
    shortcut: "q",
    keywords: ["exit", "close"],
    description: "Exit the terminal UI cleanly",
    priority: 10,
  },
  {
    id: "global.back",
    label: "Go Back",
    category: "Global",
    screen: "global",
    shortcut: "Esc",
    keywords: ["return", "cancel"],
    description: "Return to previous screen",
    priority: 9,
  },
  {
    id: "global.help",
    label: "Toggle Keymap Cheatsheet",
    category: "Global",
    screen: "global",
    shortcut: "?",
    keywords: ["help", "shortcuts", "keys"],
    description: "Show or hide the keyboard shortcuts overlay",
    priority: 8,
  },
  {
    id: "global.palette",
    label: "Open Command Palette",
    category: "Global",
    screen: "global",
    shortcut: "Ctrl+K",
    keywords: ["search", "actions", "commands"],
    description: "Search and run any TUI action",
    priority: 10,
  },
  {
    id: "tasks.new",
    label: "New Task",
    category: "Tasks",
    screen: "tasks",
    shortcut: "n",
    keywords: ["create", "add", "todo"],
    description: "Create a new local task",
    priority: 8,
  },
  {
    id: "tasks.done",
    label: "Toggle Task Done",
    category: "Tasks",
    screen: "tasks",
    shortcut: "x",
    keywords: ["complete", "finish", "check"],
    description: "Mark selected task done or undo",
    priority: 7,
  },
  {
    id: "tasks.priority",
    label: "Cycle Task Priority",
    category: "Tasks",
    screen: "tasks",
    shortcut: "p",
    keywords: ["high", "med", "low"],
    description: "Cycle priority of selected task",
    priority: 6,
  },
  {
    id: "tasks.filter",
    label: "Cycle Task Filter",
    category: "Tasks",
    screen: "tasks",
    shortcut: "Tab",
    keywords: ["status", "filter", "view"],
    description: "Cycle between all, todo, active, and done tasks",
    priority: 6,
  },
  {
    id: "social.toggle",
    label: "Start or Stop Social Agent",
    category: "Social",
    screen: "social",
    shortcut: "S",
    keywords: ["autopilot", "run", "pause"],
    description: "Start or stop the active social agent loop",
    priority: 9,
  },
  {
    id: "social.post",
    label: "Publish Social Post",
    category: "Social",
    screen: "social",
    shortcut: "P",
    keywords: ["tweet", "draft", "publish"],
    description: "Trigger an immediate post cycle",
    priority: 8,
  },
  {
    id: "social.engage",
    label: "Run Engagement Cycle",
    category: "Social",
    screen: "social",
    shortcut: "E",
    keywords: ["reply", "comment", "interact"],
    description: "Run one engagement pass",
    priority: 7,
  },
  {
    id: "social.teach",
    label: "Teach Agent Learning",
    category: "Social",
    screen: "social",
    shortcut: "T",
    keywords: ["memory", "learn", "feedback"],
    description: "Record a persistent learning note for the agent",
    priority: 7,
  },
  {
    id: "git.refresh",
    label: "Refresh Git Status",
    category: "Git",
    screen: "git",
    shortcut: "r",
    keywords: ["reload", "sync"],
    description: "Reload git log, status, branches, and stashes",
    priority: 7,
  },
  {
    id: "git.stage_all",
    label: "Stage All Changes",
    category: "Git",
    screen: "git",
    shortcut: "s",
    keywords: ["add", "index"],
    description: "Stage all modified files in git status",
    priority: 6,
  },
  {
    id: "git.stash",
    label: "Stash Working Changes",
    category: "Git",
    screen: "git",
    shortcut: "S",
    keywords: ["save", "shelve"],
    description: "Stash uncommitted working tree changes",
    priority: 6,
  },
  {
    id: "agents.new",
    label: "Create New Agent",
    category: "Agents",
    screen: "agents",
    shortcut: "n",
    keywords: ["personality", "profile", "add"],
    description: "Create a new agent personality profile",
    priority: 7,
  },
];

function isWordBoundary(target: string, idx: number): boolean {
  if (idx === 0) return true;
  const prev = target[idx - 1]!;
  const curr = target[idx]!;
  if (/[\s._:/\-+]/.test(prev)) return true;
  if (/[a-z]/.test(prev) && /[A-Z]/.test(curr)) return true;
  return false;
}

/**
 * Deterministic fuzzy matcher with exact, prefix, word-boundary, consecutive-run,
 * and compactness scoring. Returns matched character indices on `target`.
 */
export function fuzzyMatchText(rawQuery: string, rawTarget: string): FuzzyMatchResult {
  const query = rawQuery.trim().toLowerCase();
  const target = rawTarget ?? "";
  if (!query) {
    return { matched: true, score: 0, indices: [] };
  }
  if (!target) {
    return { matched: false, score: -Infinity, indices: [] };
  }

  const lowerTarget = target.toLowerCase();

  // Exact match
  if (lowerTarget === query) {
    return {
      matched: true,
      score: 1200,
      indices: Array.from({ length: target.length }, (_, i) => i),
    };
  }

  // Exact prefix match
  if (lowerTarget.startsWith(query)) {
    const lengthPenalty = Math.min(80, (target.length - query.length) * 2);
    return {
      matched: true,
      score: 850 - lengthPenalty,
      indices: Array.from({ length: query.length }, (_, i) => i),
    };
  }

  // Exact contiguous substring match (preferring word-boundary start)
  const subIdx = lowerTarget.indexOf(query);
  if (subIdx !== -1) {
    const boundaryBonus = isWordBoundary(target, subIdx) ? 140 : 0;
    const posPenalty = Math.min(60, subIdx * 2);
    const lengthPenalty = Math.min(60, Math.max(0, target.length - query.length));
    return {
      matched: true,
      score: 600 + boundaryBonus - posPenalty - lengthPenalty,
      indices: Array.from({ length: query.length }, (_, i) => subIdx + i),
    };
  }

  // General ordered subsequence search with best boundary-aware alignment.
  // First collect all candidate start positions for query[0] and pick the highest-scoring alignment.
  const qLen = query.length;
  const tLen = lowerTarget.length;
  if (qLen > tLen) {
    return { matched: false, score: -Infinity, indices: [] };
  }

  let bestScore = -Infinity;
  let bestIndices: number[] = [];

  for (let startPos = 0; startPos <= tLen - qLen; startPos++) {
    if (lowerTarget[startPos] !== query[0]) continue;

    const indices: number[] = [startPos];
    let qPos = 1;
    let tPos = startPos + 1;

    while (qPos < qLen && tPos < tLen) {
      // Prefer a word-boundary hit when the next character also appears soon,
      // otherwise match greedily left-to-right for deterministic alignment.
      const needed = query[qPos]!;
      let directIdx = lowerTarget.indexOf(needed, tPos);
      if (directIdx === -1) break;

      // If directIdx is not a boundary, check if a boundary hit exists before the next word ends
      if (!isWordBoundary(target, directIdx) && qPos > 0 && directIdx > indices[qPos - 1]! + 1) {
        let probe = directIdx + 1;
        while (probe < tLen) {
          const alt = lowerTarget.indexOf(needed, probe);
          if (alt === -1) break;
          if (isWordBoundary(target, alt)) {
            directIdx = alt;
            break;
          }
          probe = alt + 1;
        }
      }

      indices.push(directIdx);
      qPos++;
      tPos = directIdx + 1;
    }

    if (indices.length !== qLen) continue;

    let score = 200;
    let consecutiveRun = 0;
    for (let i = 0; i < indices.length; i++) {
      const idx = indices[i]!;
      if (idx === 0) score += 30;
      if (isWordBoundary(target, idx)) score += 45;
      if (i > 0) {
        const gap = idx - indices[i - 1]! - 1;
        if (gap === 0) {
          consecutiveRun++;
          score += 35 + consecutiveRun * 8;
        } else {
          consecutiveRun = 0;
          score -= Math.min(40, gap * 4);
        }
      }
    }
    const span = indices[indices.length - 1]! - indices[0]! + 1;
    score -= Math.min(80, Math.max(0, span - qLen) * 3);
    score -= Math.min(40, Math.floor((tLen - qLen) * 0.5));

    if (score > bestScore) {
      bestScore = score;
      bestIndices = indices;
    }
  }

  if (bestIndices.length !== qLen) {
    return { matched: false, score: -Infinity, indices: [] };
  }

  return {
    matched: true,
    score: bestScore,
    indices: bestIndices,
  };
}

export function buildCommandsFromKeymap(
  screenFilter?: string,
  sectionsMap: Readonly<Record<string, readonly KeymapSection[]>> = KEYMAP_SECTIONS,
): CommandAction[] {
  const cleanFilter = screenFilter?.trim().toLowerCase();
  const screens = Object.keys(sectionsMap).sort();
  const actions: CommandAction[] = [];

  for (const screen of screens) {
    if (cleanFilter && screen !== "global" && screen !== cleanFilter) {
      continue;
    }
    const sections = sectionsMap[screen] ?? [];
    for (let sIdx = 0; sIdx < sections.length; sIdx++) {
      const sec = sections[sIdx]!;
      for (let kIdx = 0; kIdx < sec.keys.length; kIdx++) {
        const [rawKey, rawDesc] = sec.keys[kIdx]!;
        const shortcut = rawKey.trim();
        const desc = rawDesc.trim();
        if (!shortcut || !desc) continue;
        // Skip indented syntax sub-hints in command-bar help blocks (e.g. "  !high @tag")
        if (rawKey.startsWith("  ")) continue;
        actions.push({
          id: `${screen}.${sIdx}.${kIdx}`,
          label: desc,
          category: sec.title,
          screen,
          shortcut,
          description: `${sec.title}: ${desc}`,
        });
      }
    }
  }

  return actions;
}

export function searchCommandPalette(
  commands: readonly CommandAction[],
  options: CommandPaletteSearchOptions = {},
): CommandPaletteSearchResult {
  const rawQuery = (options.query ?? "").trim();
  const activeScreen = options.activeScreen?.trim().toLowerCase() ?? "";
  const categoryFilter =
    options.categories && options.categories.length > 0
      ? new Set(options.categories.map((c) => c.trim().toLowerCase()).filter(Boolean))
      : null;
  const includeDisabled = options.includeDisabled ?? false;

  const hits: RankedCommandAction[] = [];

  for (const action of commands) {
    if (!includeDisabled && action.disabled) continue;
    if (categoryFilter && !categoryFilter.has(action.category.trim().toLowerCase())) continue;

    const actionScreen = (action.screen ?? "global").trim().toLowerCase();
    const activeScreenMatch = Boolean(activeScreen && actionScreen === activeScreen);
    const screenBoost = activeScreenMatch ? 200 : actionScreen === "global" ? 30 : 0;
    const priorityBoost =
      typeof action.priority === "number" && Number.isFinite(action.priority)
        ? action.priority * 3
        : 0;

    if (!rawQuery) {
      hits.push({
        action,
        score: screenBoost + priorityBoost,
        matchField: "none",
        labelIndices: [],
        activeScreenMatch,
      });
      continue;
    }

    const labelMatch = fuzzyMatchText(rawQuery, action.label);
    const shortcutMatch = action.shortcut
      ? fuzzyMatchText(rawQuery, action.shortcut)
      : { matched: false, score: -Infinity, indices: [] };
    const categoryMatch = fuzzyMatchText(rawQuery, action.category);
    const descMatch = action.description
      ? fuzzyMatchText(rawQuery, action.description)
      : { matched: false, score: -Infinity, indices: [] };

    let bestKeywordScore = -Infinity;
    for (const kw of action.keywords ?? []) {
      const m = fuzzyMatchText(rawQuery, kw);
      if (m.matched && m.score > bestKeywordScore) {
        bestKeywordScore = m.score;
      }
    }

    // Combined "category label" match helps queries like "git stash" or "tasks done"
    const combinedMatch = fuzzyMatchText(rawQuery, `${action.category} ${action.label}`);

    const candidates: Array<{
      field: RankedCommandAction["matchField"];
      score: number;
      indices: number[];
    }> = [];

    if (labelMatch.matched) {
      candidates.push({ field: "label", score: labelMatch.score * 1.0, indices: labelMatch.indices });
    }
    if (shortcutMatch.matched) {
      candidates.push({ field: "shortcut", score: shortcutMatch.score * 0.85, indices: [] });
    }
    if (bestKeywordScore > -Infinity) {
      candidates.push({ field: "keyword", score: bestKeywordScore * 0.8, indices: [] });
    }
    if (combinedMatch.matched) {
      const catPrefixLen = action.category.length + 1;
      const mappedLabelIndices = combinedMatch.indices
        .filter((i) => i >= catPrefixLen)
        .map((i) => i - catPrefixLen);
      candidates.push({
        field: "label",
        score: combinedMatch.score * 0.78,
        indices: mappedLabelIndices,
      });
    }
    if (categoryMatch.matched) {
      candidates.push({ field: "category", score: categoryMatch.score * 0.65, indices: [] });
    }
    if (descMatch.matched) {
      candidates.push({ field: "description", score: descMatch.score * 0.5, indices: [] });
    }

    if (candidates.length === 0) continue;

    candidates.sort((a, b) => b.score - a.score);
    const best = candidates[0]!;

    hits.push({
      action,
      score: Math.round((best.score + screenBoost + priorityBoost) * 1000) / 1000,
      matchField: best.field,
      labelIndices: best.indices,
      activeScreenMatch,
    });
  }

  hits.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.activeScreenMatch !== b.activeScreenMatch) return a.activeScreenMatch ? -1 : 1;
    const pa = a.action.priority ?? 0;
    const pb = b.action.priority ?? 0;
    if (pb !== pa) return pb - pa;
    const labelCmp = a.action.label.localeCompare(b.action.label);
    if (labelCmp !== 0) return labelCmp;
    return a.action.id.localeCompare(b.action.id);
  });

  const matchedCount = hits.length;
  const limited =
    typeof options.limit === "number" && Number.isInteger(options.limit) && options.limit >= 0
      ? hits.slice(0, options.limit)
      : hits;

  return {
    query: rawQuery,
    totalCommands: commands.length,
    matchedCount,
    hits: limited,
  };
}

const NAMED_KEY_ALIASES: Readonly<Record<string, string>> = {
  esc: "Esc",
  escape: "Esc",
  enter: "Enter",
  return: "Enter",
  ret: "Enter",
  cr: "Enter",
  tab: "Tab",
  space: "Space",
  " ": "Space",
  backspace: "Backspace",
  bs: "Backspace",
  del: "Delete",
  delete: "Delete",
  up: "Up",
  "↑": "Up",
  down: "Down",
  "↓": "Down",
  left: "Left",
  "←": "Left",
  right: "Right",
  "→": "Right",
  pgup: "PageUp",
  pageup: "PageUp",
  pgdn: "PageDown",
  pagedown: "PageDown",
  home: "Home",
  end: "End",
};

const MODIFIER_ALIASES: Readonly<Record<string, string>> = {
  ctrl: "Ctrl",
  control: "Ctrl",
  "c": "Ctrl",
  alt: "Alt",
  meta: "Alt",
  opt: "Alt",
  shift: "Shift",
};

const MODIFIER_ORDER = ["Ctrl", "Alt", "Shift"];

function normalizeSingleKeyToken(rawToken: string): string | null {
  const token = rawToken.trim();
  if (!token) return null;
  // Command-bar strings like ":add <title>" are not single-key bindings
  if (token.startsWith(":")) return null;

  // Handle single-character symbols or letters directly (preserving case for letters!)
  if (token.length === 1) {
    return NAMED_KEY_ALIASES[token] ?? token;
  }

  // Handle modifier combinations like Ctrl+K, ctrl-k, Shift+Tab, Alt+Enter
  const modMatch = /^(ctrl|control|alt|meta|opt|shift)[+\-](.+)$/i.exec(token);
  if (modMatch) {
    const parts = token.split(/[+\-]/).filter(Boolean);
    const mods = new Set<string>();
    const mainRaw = parts[parts.length - 1]!;
    for (let i = 0; i < parts.length - 1; i++) {
      const mKey = parts[i]!.toLowerCase();
      const canonicalMod = MODIFIER_ALIASES[mKey];
      if (canonicalMod) mods.add(canonicalMod);
    }
    const lowerMain = mainRaw.toLowerCase();
    const canonicalMain =
      NAMED_KEY_ALIASES[lowerMain] ?? (mainRaw.length === 1 ? lowerMain : mainRaw);
    const orderedMods = MODIFIER_ORDER.filter((m) => mods.has(m));
    return [...orderedMods, canonicalMain].join("+");
  }

  // Expand arrow pair shorthands like "↑↓"
  if (token === "↑↓") return null;

  const lower = token.toLowerCase();
  if (NAMED_KEY_ALIASES[lower]) {
    return NAMED_KEY_ALIASES[lower]!;
  }

  // Preserve ranges like "1-8" as-is
  if (/^\d+-\d+$/.test(token)) return token;

  return token;
}

/**
 * Normalize a shortcut declaration (including multi-key alternatives such as "j / k"
 * or "Ctrl+K") into canonical key tokens for deterministic conflict checking.
 */
export function normalizeKeyBinding(rawShortcut: string): string[] {
  const trimmed = (rawShortcut ?? "").trim();
  if (!trimmed || trimmed.startsWith(":")) return [];

  // Handle single "/" binding cleanly before splitting on "/"
  if (trimmed === "/") return ["/"];

  const results = new Set<string>();
  // Split on "/" (with optional spaces) and whitespace between independent key specs
  const segments = trimmed.split(/\s*\/\s*|\s+/).filter(Boolean);
  for (const seg of segments) {
    if (seg === "↑↓") {
      results.add("Up");
      results.add("Down");
      continue;
    }
    const norm = normalizeSingleKeyToken(seg);
    if (norm) results.add(norm);
  }
  return [...results].sort();
}

export function detectKeybindingConflicts(
  actions: readonly CommandAction[],
  options: { ignoreGlobalShadowKeys?: readonly string[] } = {},
): KeybindingConflictReport {
  const ignoreShadowSet = new Set(
    (options.ignoreGlobalShadowKeys ?? []).flatMap((k) => normalizeKeyBinding(k)),
  );

  // Map scope -> key -> list of action entries
  type BoundActionEntry = { id: string; label: string; screen: string; rawShortcut: string };
  const scopeKeyMap = new Map<string, Map<string, BoundActionEntry[]>>();

  let checkedBindings = 0;

  for (const action of actions) {
    if (action.disabled || !action.shortcut) continue;
    const scope = (action.screen ?? "global").trim().toLowerCase() || "global";
    const keys = normalizeKeyBinding(action.shortcut);
    if (keys.length === 0) continue;

    let keyMap = scopeKeyMap.get(scope);
    if (!keyMap) {
      keyMap = new Map<string, BoundActionEntry[]>();
      scopeKeyMap.set(scope, keyMap);
    }

    for (const key of keys) {
      checkedBindings++;
      let list = keyMap.get(key);
      if (!list) {
        list = [];
        keyMap.set(key, list);
      }
      list.push({
        id: action.id,
        label: action.label,
        screen: scope,
        rawShortcut: action.shortcut,
      });
    }
  }

  const conflicts: KeybindingConflict[] = [];
  const globalKeys = scopeKeyMap.get("global") ?? new Map<string, BoundActionEntry[]>();

  for (const scope of [...scopeKeyMap.keys()].sort()) {
    const keyMap = scopeKeyMap.get(scope)!;
    for (const key of [...keyMap.keys()].sort()) {
      const boundActions = keyMap.get(key)!;
      if (boundActions.length > 1) {
        const sortedActions = [...boundActions].sort((a, b) => a.id.localeCompare(b.id));
        conflicts.push({
          kind: "duplicate",
          severity: "error",
          scope,
          key,
          actions: sortedActions,
          message: `Duplicate keybinding '${key}' in scope '${scope}' (${sortedActions.map((a) => a.id).join(", ")})`,
        });
      }

      if (scope !== "global" && !ignoreShadowSet.has(key) && globalKeys.has(key)) {
        const globalBound = globalKeys.get(key)!;
        const combined = [...globalBound, ...boundActions].sort((a, b) =>
          a.screen.localeCompare(b.screen) || a.id.localeCompare(b.id),
        );
        conflicts.push({
          kind: "global_shadow",
          severity: "warning",
          scope,
          key,
          actions: combined,
          message: `Screen '${scope}' binding '${key}' shadows global binding (${globalBound.map((a) => a.id).join(", ")})`,
        });
      }
    }
  }

  conflicts.sort(
    (a, b) =>
      (a.severity === b.severity ? 0 : a.severity === "error" ? -1 : 1) ||
      a.scope.localeCompare(b.scope) ||
      a.key.localeCompare(b.key),
  );

  const byScope: Record<string, KeybindingConflict[]> = {};
  let errorCount = 0;
  let warningCount = 0;
  for (const conflict of conflicts) {
    if (conflict.severity === "error") errorCount++;
    else warningCount++;
    if (!byScope[conflict.scope]) {
      byScope[conflict.scope] = [];
    }
    byScope[conflict.scope]!.push(conflict);
  }

  return {
    hasConflicts: conflicts.length > 0,
    errorCount,
    warningCount,
    checkedBindings,
    conflicts,
    byScope,
  };
}

export function auditKeymapSections(
  sectionsMap: Readonly<Record<string, readonly KeymapSection[]>> = KEYMAP_SECTIONS,
  options: { ignoreGlobalShadowKeys?: readonly string[] } = {},
): KeybindingConflictReport {
  const commands = buildCommandsFromKeymap(undefined, sectionsMap);
  return detectKeybindingConflicts(commands, options);
}

export function buildPaletteRows(
  hits: readonly RankedCommandAction[],
  options: PaletteRowOptions,
): PaletteRenderModel {
  const width = Math.max(8, Math.floor(options.width));
  const maxVisible =
    typeof options.maxVisible === "number" && Number.isFinite(options.maxVisible) && options.maxVisible > 0
      ? Math.floor(options.maxVisible)
      : 8;
  const showCategory = options.showCategory ?? true;
  const showShortcut = options.showShortcut ?? true;

  if (hits.length === 0) {
    const emptyText = "No matching commands";
    return {
      width,
      selectedIndex: 0,
      scrollOffset: 0,
      totalItems: 0,
      rows: [
        {
          kind: "empty",
          actionId: null,
          selected: false,
          labelText: emptyText,
          shortcutText: "",
          rendered: fitWidth(`  ${emptyText}`, width),
          labelIndices: [],
        },
      ],
      hasMoreAbove: false,
      hasMoreBelow: false,
    };
  }

  const selectedIndex = Math.max(
    0,
    Math.min(hits.length - 1, Math.floor(options.selectedIndex ?? 0)),
  );
  const maxOffset = Math.max(0, hits.length - maxVisible);
  let scrollOffset = Math.max(0, Math.min(maxOffset, Math.floor(options.scrollOffset ?? 0)));
  if (selectedIndex < scrollOffset) {
    scrollOffset = selectedIndex;
  } else if (selectedIndex >= scrollOffset + maxVisible) {
    scrollOffset = selectedIndex - maxVisible + 1;
  }

  const slice = hits.slice(scrollOffset, scrollOffset + maxVisible);
  const rows: PaletteRow[] = [];

  for (let i = 0; i < slice.length; i++) {
    const hit = slice[i]!;
    const globalIdx = scrollOffset + i;
    const selected = globalIdx === selectedIndex;
    const marker = selected ? "> " : "  ";
    const categoryPrefix = showCategory ? `[${hit.action.category}] ` : "";
    const rawShortcut = showShortcut && hit.action.shortcut ? `[${hit.action.shortcut}]` : "";
    const shortcutLen = rawShortcut ? visibleLength(rawShortcut) : 0;

    // Reserve right side for shortcut when width permits
    const canShowShortcut = shortcutLen > 0 && width >= shortcutLen + 10;
    const rightText = canShowShortcut ? rawShortcut : "";
    const leftBudget = canShowShortcut ? Math.max(1, width - shortcutLen - 1) : width;
    const leftContent = `${marker}${categoryPrefix}${hit.action.label}`;
    const fittedLeft = fitWidth(leftContent, leftBudget);
    const rendered = canShowShortcut ? fitWidth(`${fittedLeft} ${rightText}`, width) : fittedLeft;

    rows.push({
      kind: "item",
      actionId: hit.action.id,
      selected,
      labelText: hit.action.label,
      shortcutText: rightText,
      rendered,
      labelIndices: hit.labelIndices,
    });
  }

  return {
    width,
    selectedIndex,
    scrollOffset,
    totalItems: hits.length,
    rows,
    hasMoreAbove: scrollOffset > 0,
    hasMoreBelow: scrollOffset + slice.length < hits.length,
  };
}

export function buildHelpScreenRows(
  actions: readonly CommandAction[],
  options: HelpScreenRowOptions,
): HelpScreenRow[] {
  const width = Math.max(12, Math.floor(options.width));
  const includeConflictBadges = options.includeConflictBadges ?? true;
  const keyColWidth =
    typeof options.keyColumnWidth === "number" && Number.isFinite(options.keyColumnWidth)
      ? Math.max(4, Math.min(Math.floor(width * 0.45), Math.floor(options.keyColumnWidth)))
      : Math.max(6, Math.min(16, Math.floor(width * 0.35)));
  const descColWidth = Math.max(1, width - keyColWidth - 1);

  const conflictReport = includeConflictBadges ? detectKeybindingConflicts(actions) : null;
  const conflictingActionIds = new Set<string>();
  if (conflictReport) {
    for (const conflict of conflictReport.conflicts) {
      if (conflict.severity === "error") {
        for (const a of conflict.actions) {
          conflictingActionIds.add(a.id);
        }
      }
    }
  }

  const scopedActions = options.activeScreen
    ? actions.filter((a) => {
        const sc = (a.screen ?? "global").trim().toLowerCase();
        return sc === "global" || sc === options.activeScreen!.trim().toLowerCase();
      })
    : [...actions];

  const ranked = options.query?.trim()
    ? searchCommandPalette(scopedActions, {
        query: options.query,
        activeScreen: options.activeScreen,
      }).hits.map((h) => h.action)
    : scopedActions.filter((a) => !a.disabled);

  if (ranked.length === 0) {
    const msg = "No matching shortcuts";
    return [{ kind: "empty", text: msg, rendered: fitWidth(msg, width) }];
  }

  const grouped = new Map<string, CommandAction[]>();
  for (const act of ranked) {
    const list = grouped.get(act.category) ?? [];
    list.push(act);
    grouped.set(act.category, list);
  }

  const categories = [...grouped.keys()].sort((a, b) => {
    const aGlobal = a.toLowerCase() === "global";
    const bGlobal = b.toLowerCase() === "global";
    if (aGlobal !== bGlobal) return aGlobal ? -1 : 1;
    return a.localeCompare(b);
  });

  const rows: HelpScreenRow[] = [];
  for (let cIdx = 0; cIdx < categories.length; cIdx++) {
    const category = categories[cIdx]!;
    const secText = fitWidth(category, width);
    rows.push({ kind: "section", category, text: category, rendered: secText });

    const list = grouped.get(category)!;
    for (const act of list) {
      const hasConflict = conflictingActionIds.has(act.id);
      const rawKey = act.shortcut ? (hasConflict ? `${act.shortcut} [!]` : act.shortcut) : "-";
      const keyText = fitWidth(rawKey, keyColWidth);
      const labelText = fitWidth(act.label, descColWidth);
      rows.push({
        kind: "entry",
        actionId: act.id,
        keyText,
        labelText,
        hasConflict,
        rendered: fitWidth(`${keyText} ${labelText}`, width),
      });
    }

    if (cIdx < categories.length - 1) {
      rows.push({ kind: "spacer", rendered: fitWidth("", width) });
    }
  }

  return rows;
}

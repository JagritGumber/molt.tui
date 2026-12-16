// Pure TUI collapsible tree-view and bounded streaming log-tail model.
// Zero I/O: supports deterministic keyboard navigation, level filtering, follow-tail
// pinning, and ANSI-safe exact terminal cell width rendering.

import { fg, graphemeWidth, splitGraphemes, style, visibleLength } from "./ansi.ts";

const ANSI_SEQ_RE =
  /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[()#][0-9A-Za-z]|\x1b[@-Z\\-_]/g;

type AnsiToken =
  | { kind: "ansi"; value: string }
  | { kind: "grapheme"; value: string; width: number };

function clampNonNegativeInt(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

function tokenizeAnsi(text: string): AnsiToken[] {
  const tokens: AnsiToken[] = [];
  ANSI_SEQ_RE.lastIndex = 0;
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = ANSI_SEQ_RE.exec(text)) !== null) {
    if (match.index > cursor) {
      for (const g of splitGraphemes(text.slice(cursor, match.index))) {
        tokens.push({ kind: "grapheme", value: g, width: graphemeWidth(g) });
      }
    }
    tokens.push({ kind: "ansi", value: match[0]! });
    cursor = match.index + match[0]!.length;
  }
  if (cursor < text.length) {
    for (const g of splitGraphemes(text.slice(cursor))) {
      tokens.push({ kind: "grapheme", value: g, width: graphemeWidth(g) });
    }
  }
  return tokens;
}

export function fitExactWidth(text: string, width: number, ellipsis = "\u2026"): string {
  const target = clampNonNegativeInt(width);
  if (target === 0) return "";

  const sanitized = text.replace(/[\r\n\t]+/g, " ");
  const vis = visibleLength(sanitized);
  if (vis === target) return sanitized;
  if (vis < target) {
    return sanitized + " ".repeat(target - vis);
  }

  const ellWidth = visibleLength(ellipsis);
  const useEllipsis = ellWidth > 0 && ellWidth <= target;
  const budget = useEllipsis ? target - ellWidth : target;

  const tokens = tokenizeAnsi(sanitized);
  let out = "";
  let used = 0;
  let sawAnsi = false;

  for (const tok of tokens) {
    if (tok.kind === "ansi") {
      out += tok.value;
      sawAnsi = true;
      continue;
    }
    if (used + tok.width > budget) break;
    out += tok.value;
    used += tok.width;
  }

  if (sawAnsi) out += style.reset;
  if (useEllipsis) {
    out += ellipsis;
    used += ellWidth;
  }
  if (used < target) {
    out += " ".repeat(target - used);
  }
  return out;
}

// ============================================================================
// Part 1: Collapsible Tree-View Model
// ============================================================================

export interface TreeNode<T = unknown> {
  id: string;
  label: string;
  badge?: string;
  meta?: string;
  expanded?: boolean;
  children?: readonly TreeNode<T>[];
  data?: T;
}

export interface TreeViewState {
  expandedIds: readonly string[];
  selectedId: string | null;
  scrollOffset: number;
}

export interface FlattenedTreeRow<T = unknown> {
  id: string;
  parentId: string | null;
  label: string;
  badge?: string;
  meta?: string;
  depth: number;
  hasChildren: boolean;
  childCount: number;
  isExpanded: boolean;
  isLastChild: boolean;
  ancestorHasNextSibling: readonly boolean[];
  index: number;
  data?: T;
}

export type TreeNavigationKey =
  | "up"
  | "k"
  | "down"
  | "j"
  | "left"
  | "h"
  | "right"
  | "l"
  | "enter"
  | "space"
  | "home"
  | "g"
  | "end"
  | "G"
  | "pageUp"
  | "pageDown";

export interface TreeRenderOptions {
  width: number;
  height: number;
  colorize?: boolean;
  asciiConnectors?: boolean;
  showChildCounts?: boolean;
  emptyMessage?: string;
  ellipsis?: string;
}

export interface TreeRenderResult<T = unknown> {
  lines: string[];
  width: number;
  height: number;
  visibleRows: FlattenedTreeRow<T>[];
  totalVisibleCount: number;
  selectedIndex: number;
  scrollOffset: number;
  hasAbove: boolean;
  hasBelow: boolean;
}

function collectInitialExpandedIds<T>(nodes: readonly TreeNode<T>[], out: Set<string>): void {
  for (const node of nodes) {
    if (node.expanded && node.children && node.children.length > 0) {
      out.add(node.id);
    }
    if (node.children && node.children.length > 0) {
      collectInitialExpandedIds(node.children, out);
    }
  }
}

function collectAllParentIds<T>(nodes: readonly TreeNode<T>[], out: Set<string>): void {
  for (const node of nodes) {
    if (node.children && node.children.length > 0) {
      out.add(node.id);
      collectAllParentIds(node.children, out);
    }
  }
}

export function createTreeViewState<T>(
  nodes: readonly TreeNode<T>[],
  options: { expandedIds?: readonly string[]; selectedId?: string | null } = {},
): TreeViewState {
  const expanded = new Set<string>();
  if (options.expandedIds !== undefined) {
    for (const id of options.expandedIds) expanded.add(id);
  } else {
    collectInitialExpandedIds(nodes, expanded);
  }

  const base: TreeViewState = {
    expandedIds: Array.from(expanded).sort(),
    selectedId: options.selectedId !== undefined ? options.selectedId : (nodes[0]?.id ?? null),
    scrollOffset: 0,
  };
  return reconcileTreeState(base, nodes, 1);
}

export function flattenVisibleTree<T>(
  nodes: readonly TreeNode<T>[],
  expandedIds: readonly string[] | ReadonlySet<string>,
): FlattenedTreeRow<T>[] {
  const expandedSet = expandedIds instanceof Set ? expandedIds : new Set(expandedIds);
  const rows: FlattenedTreeRow<T>[] = [];
  const visited = new Set<string>();

  function walk(
    list: readonly TreeNode<T>[],
    parentId: string | null,
    depth: number,
    ancestors: readonly boolean[],
  ): void {
    for (let i = 0; i < list.length; i++) {
      const node = list[i]!;
      if (visited.has(node.id)) continue;
      visited.add(node.id);

      const children = node.children ?? [];
      const hasChildren = children.length > 0;
      const isExpanded = hasChildren && expandedSet.has(node.id);
      const isLastChild = i === list.length - 1;

      rows.push({
        id: node.id,
        parentId,
        label: node.label,
        badge: node.badge,
        meta: node.meta,
        depth,
        hasChildren,
        childCount: children.length,
        isExpanded,
        isLastChild,
        ancestorHasNextSibling: [...ancestors],
        index: rows.length,
        data: node.data,
      });

      if (isExpanded) {
        walk(children, node.id, depth + 1, [...ancestors, !isLastChild]);
      }
    }
  }

  walk(nodes, null, 0, []);
  return rows;
}

function clampScrollOffset(selectedIndex: number, scrollOffset: number, total: number, height: number): number {
  const safeHeight = Math.max(1, clampNonNegativeInt(height));
  if (total <= 0) return 0;
  const maxOffset = Math.max(0, total - safeHeight);
  let next = Math.max(0, Math.min(maxOffset, Math.floor(scrollOffset)));
  if (selectedIndex >= 0) {
    if (selectedIndex < next) next = selectedIndex;
    else if (selectedIndex >= next + safeHeight) next = selectedIndex - safeHeight + 1;
  }
  return Math.max(0, Math.min(maxOffset, next));
}

export function reconcileTreeState<T>(
  state: TreeViewState,
  nodes: readonly TreeNode<T>[],
  viewportHeight: number,
): TreeViewState {
  const rows = flattenVisibleTree(nodes, state.expandedIds);
  if (rows.length === 0) {
    return {
      expandedIds: [...state.expandedIds],
      selectedId: null,
      scrollOffset: 0,
    };
  }

  let selectedIndex = state.selectedId !== null ? rows.findIndex((r) => r.id === state.selectedId) : -1;
  if (selectedIndex === -1) {
    selectedIndex = 0;
  }
  const selectedId = rows[selectedIndex]!.id;
  const scrollOffset = clampScrollOffset(selectedIndex, state.scrollOffset, rows.length, viewportHeight);

  return {
    expandedIds: [...state.expandedIds],
    selectedId,
    scrollOffset,
  };
}

export function expandAllTreeNodes<T>(
  state: TreeViewState,
  nodes: readonly TreeNode<T>[],
  viewportHeight = 10,
): TreeViewState {
  const allParents = new Set<string>();
  collectAllParentIds(nodes, allParents);
  return reconcileTreeState(
    {
      ...state,
      expandedIds: Array.from(allParents).sort(),
    },
    nodes,
    viewportHeight,
  );
}

export function collapseAllTreeNodes<T>(
  state: TreeViewState,
  nodes: readonly TreeNode<T>[],
  viewportHeight = 10,
): TreeViewState {
  return reconcileTreeState(
    {
      ...state,
      expandedIds: [],
      scrollOffset: 0,
    },
    nodes,
    viewportHeight,
  );
}

export function toggleTreeNode<T>(
  state: TreeViewState,
  nodes: readonly TreeNode<T>[],
  nodeId: string,
  viewportHeight = 10,
): TreeViewState {
  const rows = flattenVisibleTree(nodes, state.expandedIds);
  const target = rows.find((r) => r.id === nodeId);
  if (!target || !target.hasChildren) return reconcileTreeState(state, nodes, viewportHeight);

  const nextSet = new Set(state.expandedIds);
  if (nextSet.has(nodeId)) nextSet.delete(nodeId);
  else nextSet.add(nodeId);

  return reconcileTreeState(
    {
      ...state,
      expandedIds: Array.from(nextSet).sort(),
    },
    nodes,
    viewportHeight,
  );
}

export function handleTreeKey<T>(
  state: TreeViewState,
  nodes: readonly TreeNode<T>[],
  key: TreeNavigationKey,
  viewportHeight: number,
): TreeViewState {
  const reconciled = reconcileTreeState(state, nodes, viewportHeight);
  const rows = flattenVisibleTree(nodes, reconciled.expandedIds);
  if (rows.length === 0) return reconciled;

  const safeHeight = Math.max(1, clampNonNegativeInt(viewportHeight));
  const currentIdx = Math.max(
    0,
    rows.findIndex((r) => r.id === reconciled.selectedId),
  );
  const current = rows[currentIdx]!;

  const moveToIndex = (targetIdx: number): TreeViewState => {
    const clamped = Math.max(0, Math.min(rows.length - 1, targetIdx));
    return {
      expandedIds: [...reconciled.expandedIds],
      selectedId: rows[clamped]!.id,
      scrollOffset: clampScrollOffset(clamped, reconciled.scrollOffset, rows.length, safeHeight),
    };
  };

  switch (key) {
    case "up":
    case "k":
      return moveToIndex(currentIdx - 1);
    case "down":
    case "j":
      return moveToIndex(currentIdx + 1);
    case "home":
    case "g":
      return moveToIndex(0);
    case "end":
    case "G":
      return moveToIndex(rows.length - 1);
    case "pageUp":
      return moveToIndex(currentIdx - safeHeight);
    case "pageDown":
      return moveToIndex(currentIdx + safeHeight);
    case "enter":
    case "space":
      return toggleTreeNode(reconciled, nodes, current.id, safeHeight);
    case "right":
    case "l": {
      if (!current.hasChildren) return reconciled;
      if (!current.isExpanded) {
        const nextSet = new Set(reconciled.expandedIds);
        nextSet.add(current.id);
        return reconcileTreeState(
          {
            ...reconciled,
            expandedIds: Array.from(nextSet).sort(),
          },
          nodes,
          safeHeight,
        );
      }
      // Already expanded: move to first child (immediately following row).
      if (currentIdx + 1 < rows.length && rows[currentIdx + 1]!.parentId === current.id) {
        return moveToIndex(currentIdx + 1);
      }
      return reconciled;
    }
    case "left":
    case "h": {
      if (current.hasChildren && current.isExpanded) {
        const nextSet = new Set(reconciled.expandedIds);
        nextSet.delete(current.id);
        return reconcileTreeState(
          {
            ...reconciled,
            expandedIds: Array.from(nextSet).sort(),
          },
          nodes,
          safeHeight,
        );
      }
      if (current.parentId !== null) {
        const parentIdx = rows.findIndex((r) => r.id === current.parentId);
        if (parentIdx !== -1) return moveToIndex(parentIdx);
      }
      return reconciled;
    }
  }
}

function buildTreePrefix(row: FlattenedTreeRow<unknown>, ascii: boolean): string {
  const vertical = ascii ? "|  " : "\u2502  ";
  const blank = "   ";
  const branch = ascii ? "+- " : "\u251c\u2500 ";
  const corner = ascii ? "`- " : "\u2514\u2500 ";

  let prefix = "";
  if (row.depth > 0) {
    for (let d = 1; d < row.ancestorHasNextSibling.length; d++) {
      prefix += row.ancestorHasNextSibling[d] ? vertical : blank;
    }
    prefix += row.isLastChild ? corner : branch;
  }

  let glyph: string;
  if (row.hasChildren) {
    if (ascii) glyph = row.isExpanded ? "[-] " : "[+] ";
    else glyph = row.isExpanded ? "\u25be " : "\u25b8 ";
  } else {
    glyph = ascii ? "  " : "\u00b7 ";
  }
  return prefix + glyph;
}

export function renderTreeView<T>(
  nodes: readonly TreeNode<T>[],
  state: TreeViewState,
  options: TreeRenderOptions,
): TreeRenderResult<T> {
  const width = clampNonNegativeInt(options.width);
  const height = clampNonNegativeInt(options.height);
  const colorize = options.colorize === true;
  const ascii = options.asciiConnectors === true;
  const showChildCounts = options.showChildCounts !== false;
  const ellipsis = options.ellipsis ?? "\u2026";

  const reconciled = reconcileTreeState(state, nodes, Math.max(1, height));
  const allRows = flattenVisibleTree(nodes, reconciled.expandedIds);
  const selectedIndex =
    reconciled.selectedId !== null
      ? allRows.findIndex((r) => r.id === reconciled.selectedId)
      : -1;

  if (height === 0 || width === 0) {
    return {
      lines: [],
      width,
      height,
      visibleRows: [],
      totalVisibleCount: allRows.length,
      selectedIndex,
      scrollOffset: reconciled.scrollOffset,
      hasAbove: false,
      hasBelow: false,
    };
  }

  if (allRows.length === 0) {
    const emptyMsg = options.emptyMessage ?? "(empty tree)";
    const lines: string[] = [fitExactWidth(emptyMsg, width, ellipsis)];
    while (lines.length < height) {
      lines.push(" ".repeat(width));
    }
    return {
      lines,
      width,
      height,
      visibleRows: [],
      totalVisibleCount: 0,
      selectedIndex: -1,
      scrollOffset: 0,
      hasAbove: false,
      hasBelow: false,
    };
  }

  const slice = allRows.slice(reconciled.scrollOffset, reconciled.scrollOffset + height);
  const lines: string[] = [];

  for (const row of slice) {
    const isSelected = row.id === reconciled.selectedId;
    const pointer = isSelected ? ">" : " ";
    const prefix = buildTreePrefix(row, ascii);
    const badgePart = row.badge ? `[${row.badge}] ` : "";
    const countPart =
      showChildCounts && row.hasChildren && !row.isExpanded ? ` (${row.childCount})` : "";
    const metaPart = row.meta ? `  ${row.meta}` : "";
    const rawLine = `${pointer} ${prefix}${badgePart}${row.label}${countPart}${metaPart}`;
    const fitted = fitExactWidth(rawLine, width, ellipsis);

    if (colorize && isSelected) {
      lines.push(`${style.inverse}${fg.brightCyan}${fitted}${style.reset}`);
    } else if (colorize && row.hasChildren) {
      lines.push(`${fg.brightWhite}${fitted}${style.reset}`);
    } else {
      lines.push(fitted);
    }
  }

  while (lines.length < height) {
    lines.push(" ".repeat(width));
  }

  return {
    lines,
    width,
    height,
    visibleRows: slice,
    totalVisibleCount: allRows.length,
    selectedIndex,
    scrollOffset: reconciled.scrollOffset,
    hasAbove: reconciled.scrollOffset > 0,
    hasBelow: reconciled.scrollOffset + slice.length < allRows.length,
  };
}

// ============================================================================
// Part 2: Bounded Streaming Log-Tail Model
// ============================================================================

export type LogLevel = "debug" | "info" | "warn" | "error";

export const LOG_LEVEL_RANK: Readonly<Record<LogLevel, number>> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

export const LOG_LEVEL_BADGE: Readonly<Record<LogLevel, string>> = {
  debug: "DBG",
  info: "INF",
  warn: "WRN",
  error: "ERR",
};

export interface LogEntryInput {
  ts: string;
  level: LogLevel;
  message: string;
  source?: string;
  tags?: readonly string[];
}

export interface LogEntry {
  seq: number;
  ts: string;
  level: LogLevel;
  message: string;
  source?: string;
  tags: readonly string[];
}

export interface LogTailOptions {
  maxEntries?: number;
  minLevel?: LogLevel;
  enabledLevels?: readonly LogLevel[] | null;
  sourceFilter?: string | null;
  searchQuery?: string;
  followTail?: boolean;
}

export interface LogTailState {
  maxEntries: number;
  entries: readonly LogEntry[];
  nextSeq: number;
  droppedCount: number;
  minLevel: LogLevel;
  enabledLevels: readonly LogLevel[] | null;
  sourceFilter: string | null;
  searchQuery: string;
  followTail: boolean;
  scrollOffset: number;
  unreadWhilePaused: number;
}

export type LogTailKey =
  | "up"
  | "k"
  | "down"
  | "j"
  | "pageUp"
  | "pageDown"
  | "home"
  | "g"
  | "end"
  | "G"
  | "f";

export interface LogTailRenderOptions {
  width: number;
  height: number;
  showHeader?: boolean;
  showTimestamps?: boolean;
  showSource?: boolean;
  colorize?: boolean;
  emptyMessage?: string;
  ellipsis?: string;
}

export interface LogTailRenderResult {
  lines: string[];
  width: number;
  height: number;
  visibleEntries: LogEntry[];
  filteredCount: number;
  totalBuffered: number;
  droppedCount: number;
  scrollOffset: number;
  followTail: boolean;
  unreadWhilePaused: number;
}

export function createLogTailState(options: LogTailOptions = {}): LogTailState {
  const maxEntries = options.maxEntries ?? 500;
  if (!Number.isInteger(maxEntries) || maxEntries < 1) {
    throw new RangeError(`maxEntries must be a positive integer, got ${String(maxEntries)}`);
  }
  return {
    maxEntries,
    entries: [],
    nextSeq: 1,
    droppedCount: 0,
    minLevel: options.minLevel ?? "debug",
    enabledLevels: options.enabledLevels ? [...options.enabledLevels] : null,
    sourceFilter: options.sourceFilter?.trim() ? options.sourceFilter.trim().toLowerCase() : null,
    searchQuery: (options.searchQuery ?? "").trim(),
    followTail: options.followTail !== false,
    scrollOffset: 0,
    unreadWhilePaused: 0,
  };
}

export function matchesLogFilter(entry: LogEntry, state: LogTailState): boolean {
  if (LOG_LEVEL_RANK[entry.level] < LOG_LEVEL_RANK[state.minLevel]) {
    return false;
  }
  if (state.enabledLevels !== null && !state.enabledLevels.includes(entry.level)) {
    return false;
  }
  if (state.sourceFilter !== null) {
    const src = (entry.source ?? "").trim().toLowerCase();
    if (src !== state.sourceFilter) return false;
  }
  if (state.searchQuery.length > 0) {
    const needle = state.searchQuery.toLowerCase();
    const haystack = `${entry.source ?? ""} ${entry.message} ${entry.tags.join(" ")}`.toLowerCase();
    if (!haystack.includes(needle)) return false;
  }
  return true;
}

export function filterLogEntries(state: LogTailState): LogEntry[] {
  return state.entries.filter((entry) => matchesLogFilter(entry, state));
}

function maxLogScrollOffset(filteredCount: number, viewportHeight: number): number {
  const safeHeight = Math.max(1, clampNonNegativeInt(viewportHeight));
  return Math.max(0, filteredCount - safeHeight);
}

export function reconcileLogTailScroll(state: LogTailState, viewportHeight: number): LogTailState {
  const filtered = filterLogEntries(state);
  const maxOffset = maxLogScrollOffset(filtered.length, viewportHeight);
  if (state.followTail) {
    return {
      ...state,
      scrollOffset: maxOffset,
      unreadWhilePaused: 0,
    };
  }
  const clamped = Math.max(0, Math.min(maxOffset, Math.floor(state.scrollOffset)));
  return {
    ...state,
    scrollOffset: clamped,
  };
}

export function appendLogEntries(
  state: LogTailState,
  inputs: readonly LogEntryInput[],
  viewportHeight = 10,
): LogTailState {
  if (inputs.length === 0) return reconcileLogTailScroll(state, viewportHeight);

  let nextSeq = state.nextSeq;
  const appended: LogEntry[] = [];
  for (const input of inputs) {
    appended.push({
      seq: nextSeq++,
      ts: input.ts,
      level: input.level,
      message: input.message,
      source: input.source,
      tags: input.tags ? [...input.tags] : [],
    });
  }

  const combined = [...state.entries, ...appended];
  const overflow = Math.max(0, combined.length - state.maxEntries);
  const droppedEntries = overflow > 0 ? combined.slice(0, overflow) : [];
  const retained = overflow > 0 ? combined.slice(overflow) : combined;

  let nextScrollOffset = state.scrollOffset;
  let unreadWhilePaused = state.unreadWhilePaused;

  if (!state.followTail) {
    // Shift scrollOffset back by the number of dropped filtered lines so the user's
    // paused reading window stays anchored to the same log lines when ring eviction occurs.
    const droppedFiltered = droppedEntries.filter((e) => matchesLogFilter(e, state)).length;
    nextScrollOffset = Math.max(0, state.scrollOffset - droppedFiltered);
    const addedFiltered = appended.filter((e) => matchesLogFilter(e, state)).length;
    unreadWhilePaused += addedFiltered;
  }

  const nextState: LogTailState = {
    ...state,
    entries: retained,
    nextSeq,
    droppedCount: state.droppedCount + overflow,
    scrollOffset: nextScrollOffset,
    unreadWhilePaused: state.followTail ? 0 : unreadWhilePaused,
  };

  return reconcileLogTailScroll(nextState, viewportHeight);
}

export function appendLogEntry(
  state: LogTailState,
  input: LogEntryInput,
  viewportHeight = 10,
): LogTailState {
  return appendLogEntries(state, [input], viewportHeight);
}

export function setLogMinLevel(
  state: LogTailState,
  minLevel: LogLevel,
  viewportHeight = 10,
): LogTailState {
  return reconcileLogTailScroll({ ...state, minLevel }, viewportHeight);
}

export function setLogEnabledLevels(
  state: LogTailState,
  enabledLevels: readonly LogLevel[] | null,
  viewportHeight = 10,
): LogTailState {
  return reconcileLogTailScroll(
    { ...state, enabledLevels: enabledLevels ? [...enabledLevels] : null },
    viewportHeight,
  );
}

export function setLogSourceFilter(
  state: LogTailState,
  sourceFilter: string | null,
  viewportHeight = 10,
): LogTailState {
  const normalized = sourceFilter?.trim() ? sourceFilter.trim().toLowerCase() : null;
  return reconcileLogTailScroll({ ...state, sourceFilter: normalized }, viewportHeight);
}

export function setLogSearchQuery(
  state: LogTailState,
  searchQuery: string,
  viewportHeight = 10,
): LogTailState {
  return reconcileLogTailScroll({ ...state, searchQuery: searchQuery.trim() }, viewportHeight);
}

export function setFollowTail(
  state: LogTailState,
  followTail: boolean,
  viewportHeight = 10,
): LogTailState {
  return reconcileLogTailScroll(
    {
      ...state,
      followTail,
      unreadWhilePaused: followTail ? 0 : state.unreadWhilePaused,
    },
    viewportHeight,
  );
}

export function clearLogTail(state: LogTailState): LogTailState {
  return {
    ...state,
    entries: [],
    scrollOffset: 0,
    unreadWhilePaused: 0,
  };
}

export function handleLogTailKey(
  state: LogTailState,
  key: LogTailKey,
  viewportHeight: number,
): LogTailState {
  const safeHeight = Math.max(1, clampNonNegativeInt(viewportHeight));
  const reconciled = reconcileLogTailScroll(state, safeHeight);
  const filtered = filterLogEntries(reconciled);
  const maxOffset = maxLogScrollOffset(filtered.length, safeHeight);

  if (key === "f") {
    return setFollowTail(reconciled, !reconciled.followTail, safeHeight);
  }
  if (key === "end" || key === "G") {
    return {
      ...reconciled,
      followTail: true,
      scrollOffset: maxOffset,
      unreadWhilePaused: 0,
    };
  }
  if (key === "home" || key === "g") {
    return {
      ...reconciled,
      followTail: maxOffset === 0,
      scrollOffset: 0,
      unreadWhilePaused: maxOffset === 0 ? 0 : reconciled.unreadWhilePaused,
    };
  }

  let delta = 0;
  if (key === "up" || key === "k") delta = -1;
  else if (key === "down" || key === "j") delta = 1;
  else if (key === "pageUp") delta = -safeHeight;
  else if (key === "pageDown") delta = safeHeight;

  const targetOffset = Math.max(0, Math.min(maxOffset, reconciled.scrollOffset + delta));
  const atBottom = targetOffset >= maxOffset;

  if (delta < 0) {
    return {
      ...reconciled,
      followTail: false,
      scrollOffset: targetOffset,
    };
  }

  return {
    ...reconciled,
    followTail: atBottom,
    scrollOffset: targetOffset,
    unreadWhilePaused: atBottom ? 0 : reconciled.unreadWhilePaused,
  };
}

function formatShortTimestamp(ts: string): string {
  const tIndex = ts.indexOf("T");
  if (tIndex !== -1 && ts.length >= tIndex + 9) {
    return ts.slice(tIndex + 1, tIndex + 9);
  }
  return ts.slice(0, 8);
}

function levelColor(level: LogLevel): string {
  switch (level) {
    case "debug":
      return fg.gray;
    case "info":
      return fg.cyan;
    case "warn":
      return fg.yellow;
    case "error":
      return fg.red;
  }
}

export function renderLogTail(
  state: LogTailState,
  options: LogTailRenderOptions,
): LogTailRenderResult {
  const width = clampNonNegativeInt(options.width);
  const height = clampNonNegativeInt(options.height);
  const showHeader = options.showHeader !== false && height >= 2;
  const showTimestamps = options.showTimestamps !== false;
  const showSource = options.showSource !== false;
  const colorize = options.colorize === true;
  const ellipsis = options.ellipsis ?? "\u2026";

  const bodyHeight = showHeader ? Math.max(0, height - 1) : height;
  const reconciled = reconcileLogTailScroll(state, Math.max(1, bodyHeight));
  const filtered = filterLogEntries(reconciled);

  if (width === 0 || height === 0) {
    return {
      lines: [],
      width,
      height,
      visibleEntries: [],
      filteredCount: filtered.length,
      totalBuffered: reconciled.entries.length,
      droppedCount: reconciled.droppedCount,
      scrollOffset: reconciled.scrollOffset,
      followTail: reconciled.followTail,
      unreadWhilePaused: reconciled.unreadWhilePaused,
    };
  }

  const lines: string[] = [];
  if (showHeader) {
    const modeTag = reconciled.followTail
      ? "[FOLLOW]"
      : reconciled.unreadWhilePaused > 0
        ? `[PAUSED +${reconciled.unreadWhilePaused}]`
        : "[PAUSED]";
    const dropPart = reconciled.droppedCount > 0 ? ` dropped:${reconciled.droppedCount}` : "";
    const filterPart = `lvl>=${reconciled.minLevel}`;
    const searchPart = reconciled.searchQuery ? ` q:"${reconciled.searchQuery}"` : "";
    const headerRaw = `${modeTag} ${filtered.length}/${reconciled.entries.length} ${filterPart}${searchPart}${dropPart}`;
    const fittedHeader = fitExactWidth(headerRaw, width, ellipsis);
    lines.push(colorize ? `${style.bold}${fg.brightWhite}${fittedHeader}${style.reset}` : fittedHeader);
  }

  const visibleEntries =
    bodyHeight > 0
      ? filtered.slice(reconciled.scrollOffset, reconciled.scrollOffset + bodyHeight)
      : [];

  if (visibleEntries.length === 0 && bodyHeight > 0) {
    lines.push(fitExactWidth(options.emptyMessage ?? "(no matching logs)", width, ellipsis));
  } else {
    for (const entry of visibleEntries) {
      const tsPart = showTimestamps ? `${formatShortTimestamp(entry.ts)} ` : "";
      const badge = LOG_LEVEL_BADGE[entry.level];
      const srcPart = showSource && entry.source ? `[${entry.source}] ` : "";
      const rawLine = `${tsPart}${badge} ${srcPart}${entry.message}`;
      const fitted = fitExactWidth(rawLine, width, ellipsis);
      lines.push(colorize ? `${levelColor(entry.level)}${fitted}${style.reset}` : fitted);
    }
  }

  while (lines.length < height) {
    lines.push(" ".repeat(width));
  }

  return {
    lines,
    width,
    height,
    visibleEntries,
    filteredCount: filtered.length,
    totalBuffered: reconciled.entries.length,
    droppedCount: reconciled.droppedCount,
    scrollOffset: reconciled.scrollOffset,
    followTail: reconciled.followTail,
    unreadWhilePaused: reconciled.unreadWhilePaused,
  };
}

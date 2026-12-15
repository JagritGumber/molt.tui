// Pure TUI filter-bar query parser (status:, agent:, tag:, priority:, sort:, free-text)
// and deterministic list-filtering/sorting engine with column-safe bar formatting.

import type { Task } from "../tasks/store.ts";
import { fitWidth } from "./ansi.ts";

export type FilterSortField =
  | "relevance"
  | "priority"
  | "due"
  | "updated"
  | "created"
  | "title"
  | "status"
  | "score";

export type FilterSortDirection = "asc" | "desc";

export interface ParsedFilterQuery {
  raw: string;
  statuses: string[];
  excludedStatuses: string[];
  agents: string[];
  excludedAgents: string[];
  tags: string[];
  tagGroups: string[][];
  excludedTags: string[];
  priorities: string[];
  excludedPriorities: string[];
  terms: string[];
  excludedTerms: string[];
  sortField: FilterSortField | null;
  sortDirection: FilterSortDirection | null;
  warnings: string[];
  isEmpty: boolean;
  activeFilterCount: number;
  normalizedQuery: string;
}

export interface FilterableItem {
  id: string;
  title: string;
  description?: string;
  status?: string;
  agent?: string;
  tags?: readonly string[];
  priority?: string;
  dueDate?: string;
  createdAt?: string;
  updatedAt?: string;
  score?: number;
}

export interface FilterEngineOptions {
  sortBy?: FilterSortField;
  sortDirection?: FilterSortDirection;
  tagMatchMode?: "all" | "any";
  limit?: number;
}

export interface FilterMatchResult<T extends FilterableItem = FilterableItem> {
  item: T;
  relevance: number;
}

export interface FilterEngineResult<T extends FilterableItem = FilterableItem> {
  query: ParsedFilterQuery;
  items: T[];
  matches: FilterMatchResult<T>[];
  totalCount: number;
  matchedCount: number;
  sortBy: FilterSortField;
  sortDirection: FilterSortDirection;
}

const VALID_SORT_FIELDS = new Set<FilterSortField>([
  "relevance",
  "priority",
  "due",
  "updated",
  "created",
  "title",
  "status",
  "score",
]);

const DEFAULT_SORT_DIRECTIONS: Record<FilterSortField, FilterSortDirection> = {
  relevance: "desc",
  priority: "desc",
  due: "asc",
  updated: "desc",
  created: "desc",
  title: "asc",
  status: "asc",
  score: "desc",
};

const PRIORITY_RANK: Record<string, number> = {
  high: 3,
  urgent: 4,
  med: 2,
  medium: 2,
  low: 1,
};

const STATUS_RANK: Record<string, number> = {
  "in-progress": 0,
  wip: 0,
  active: 0,
  todo: 1,
  open: 1,
  pending: 1,
  blocked: 2,
  error: 3,
  done: 4,
  completed: 4,
  ok: 4,
};

interface RawToken {
  text: string;
  quoted: boolean;
}

/**
 * Deterministic shell-like tokenizer preserving quoted strings (`"exact phrase"`, `tag:"build in public"`).
 */
function tokenizeFilterInput(input: string): { tokens: RawToken[]; unclosedQuote: boolean } {
  const tokens: RawToken[] = [];
  let current = "";
  let inQuote: '"' | "'" | null = null;
  let sawQuote = false;

  const pushCurrent = (): void => {
    if (current.length > 0 || sawQuote) {
      tokens.push({ text: current, quoted: sawQuote });
      current = "";
      sawQuote = false;
    }
  };

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (inQuote) {
      if (ch === "\\" && i + 1 < input.length && (input[i + 1] === inQuote || input[i + 1] === "\\")) {
        current += input[i + 1]!;
        i += 1;
        continue;
      }
      if (ch === inQuote) {
        inQuote = null;
        continue;
      }
      current += ch;
      continue;
    }

    if (ch === '"' || ch === "'") {
      inQuote = ch;
      sawQuote = true;
      continue;
    }

    if (/\s/.test(ch)) {
      pushCurrent();
      continue;
    }

    current += ch;
  }

  const unclosedQuote = inQuote !== null;
  pushCurrent();
  return { tokens, unclosedQuote };
}

function splitCommaValues(raw: string): string[] {
  return raw
    .split(",")
    .map((v) => v.trim().toLowerCase())
    .filter(Boolean);
}

function pushUnique(target: string[], value: string): void {
  if (value && !target.includes(value)) target.push(value);
}

function normalizeStatusAlias(value: string): string {
  if (value === "wip" || value === "in_progress") return "in-progress";
  return value;
}

function normalizePriorityAlias(value: string): string {
  if (value === "medium" || value === "m") return "med";
  if (value === "h") return "high";
  if (value === "l") return "low";
  return value;
}

export function parseFilterQuery(raw: string): ParsedFilterQuery {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  const statuses: string[] = [];
  const excludedStatuses: string[] = [];
  const agents: string[] = [];
  const excludedAgents: string[] = [];
  const tagGroups: string[][] = [];
  const tagsFlat: string[] = [];
  const excludedTags: string[] = [];
  const priorities: string[] = [];
  const excludedPriorities: string[] = [];
  const terms: string[] = [];
  const excludedTerms: string[] = [];
  const warnings: string[] = [];

  let sortField: FilterSortField | null = null;
  let sortDirection: FilterSortDirection | null = null;

  const { tokens, unclosedQuote } = tokenizeFilterInput(trimmed);
  if (unclosedQuote) {
    warnings.push("Unclosed quote in filter query");
  }

  for (const token of tokens) {
    let body = token.text.trim();
    if (!body) continue;

    let negated = false;
    if (!token.quoted && (body.startsWith("-") || body.startsWith("!")) && body.length > 1) {
      negated = true;
      body = body.slice(1);
    }

    const colonIdx = body.indexOf(":");
    const isQualifier =
      colonIdx > 0 &&
      /^[a-zA-Z]+$/.test(body.slice(0, colonIdx)) &&
      (!token.quoted || body.includes(":"));

    if (isQualifier) {
      const key = body.slice(0, colonIdx).toLowerCase();
      const rawVal = body.slice(colonIdx + 1).trim();

      if (key === "status" || key === "s") {
        const vals = splitCommaValues(rawVal).map(normalizeStatusAlias);
        if (vals.length === 0) {
          warnings.push("Empty value for status: filter");
          continue;
        }
        for (const v of vals) {
          pushUnique(negated ? excludedStatuses : statuses, v);
        }
        continue;
      }

      if (key === "agent" || key === "actor" || key === "a") {
        const vals = splitCommaValues(rawVal);
        if (vals.length === 0) {
          warnings.push(`Empty value for ${key}: filter`);
          continue;
        }
        for (const v of vals) {
          pushUnique(negated ? excludedAgents : agents, v);
        }
        continue;
      }

      if (key === "tag" || key === "t") {
        const vals = token.quoted && rawVal.includes(" ")
          ? [rawVal.toLowerCase()]
          : splitCommaValues(rawVal);
        if (vals.length === 0) {
          warnings.push("Empty value for tag: filter");
          continue;
        }
        if (negated) {
          for (const v of vals) pushUnique(excludedTags, v);
        } else {
          const group: string[] = [];
          for (const v of vals) {
            pushUnique(group, v);
            pushUnique(tagsFlat, v);
          }
          if (group.length > 0) tagGroups.push(group);
        }
        continue;
      }

      if (key === "priority" || key === "p") {
        const vals = splitCommaValues(rawVal).map(normalizePriorityAlias);
        if (vals.length === 0) {
          warnings.push("Empty value for priority: filter");
          continue;
        }
        for (const v of vals) {
          pushUnique(negated ? excludedPriorities : priorities, v);
        }
        continue;
      }

      if (key === "sort" && !negated) {
        const parts = rawVal.toLowerCase().split(":").filter(Boolean);
        const fieldCandidate = parts[0] as FilterSortField | undefined;
        const dirCandidate = parts[1];
        if (!fieldCandidate || !VALID_SORT_FIELDS.has(fieldCandidate)) {
          warnings.push(`Unknown sort field '${rawVal || ""}'`);
          continue;
        }
        sortField = fieldCandidate;
        if (dirCandidate === "asc" || dirCandidate === "desc") {
          sortDirection = dirCandidate;
        } else if (dirCandidate !== undefined) {
          warnings.push(`Invalid sort direction '${dirCandidate}' (expected asc or desc)`);
          sortDirection = DEFAULT_SORT_DIRECTIONS[fieldCandidate];
        } else {
          sortDirection = DEFAULT_SORT_DIRECTIONS[fieldCandidate];
        }
        continue;
      }

      warnings.push(`Unknown filter qualifier '${key}:' treated as text`);
    }

    const term = body.toLowerCase();
    if (term) {
      pushUnique(negated ? excludedTerms : terms, term);
    }
  }

  statuses.sort();
  excludedStatuses.sort();
  agents.sort();
  excludedAgents.sort();
  tagsFlat.sort();
  excludedTags.sort();
  priorities.sort();
  excludedPriorities.sort();

  const normalizedParts: string[] = [];
  if (statuses.length > 0) normalizedParts.push(`status:${statuses.join(",")}`);
  if (excludedStatuses.length > 0) normalizedParts.push(`-status:${excludedStatuses.join(",")}`);
  if (agents.length > 0) normalizedParts.push(`agent:${agents.join(",")}`);
  if (excludedAgents.length > 0) normalizedParts.push(`-agent:${excludedAgents.join(",")}`);
  for (const grp of tagGroups) {
    normalizedParts.push(`tag:${grp.join(",")}`);
  }
  if (excludedTags.length > 0) normalizedParts.push(`-tag:${excludedTags.join(",")}`);
  if (priorities.length > 0) normalizedParts.push(`priority:${priorities.join(",")}`);
  if (excludedPriorities.length > 0) {
    normalizedParts.push(`-priority:${excludedPriorities.join(",")}`);
  }
  for (const term of terms) {
    normalizedParts.push(term.includes(" ") ? `"${term}"` : term);
  }
  for (const term of excludedTerms) {
    normalizedParts.push(term.includes(" ") ? `-"${term}"` : `-${term}`);
  }
  if (sortField) {
    normalizedParts.push(`sort:${sortField}:${sortDirection ?? DEFAULT_SORT_DIRECTIONS[sortField]}`);
  }

  const activeFilterCount =
    statuses.length +
    excludedStatuses.length +
    agents.length +
    excludedAgents.length +
    tagGroups.length +
    excludedTags.length +
    priorities.length +
    excludedPriorities.length +
    terms.length +
    excludedTerms.length;

  return {
    raw: trimmed,
    statuses,
    excludedStatuses,
    agents,
    excludedAgents,
    tags: tagsFlat,
    tagGroups,
    excludedTags,
    priorities,
    excludedPriorities,
    terms,
    excludedTerms,
    sortField,
    sortDirection,
    warnings,
    isEmpty: activeFilterCount === 0 && sortField === null,
    activeFilterCount,
    normalizedQuery: normalizedParts.join(" "),
  };
}

export function matchesFilterQuery(
  item: FilterableItem,
  parsed: ParsedFilterQuery,
  options: Pick<FilterEngineOptions, "tagMatchMode"> = {},
): { matched: boolean; relevance: number } {
  const itemStatus = normalizeStatusAlias((item.status ?? "").trim().toLowerCase());
  const itemAgent = (item.agent ?? "").trim().toLowerCase();
  const itemPriority = normalizePriorityAlias((item.priority ?? "").trim().toLowerCase());
  const itemTags = new Set(
    (item.tags ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean),
  );

  if (parsed.statuses.length > 0 && !parsed.statuses.includes(itemStatus)) {
    return { matched: false, relevance: 0 };
  }
  if (parsed.excludedStatuses.length > 0 && parsed.excludedStatuses.includes(itemStatus)) {
    return { matched: false, relevance: 0 };
  }

  if (parsed.agents.length > 0 && !parsed.agents.includes(itemAgent)) {
    return { matched: false, relevance: 0 };
  }
  if (parsed.excludedAgents.length > 0 && parsed.excludedAgents.includes(itemAgent)) {
    return { matched: false, relevance: 0 };
  }

  if (parsed.priorities.length > 0 && !parsed.priorities.includes(itemPriority)) {
    return { matched: false, relevance: 0 };
  }
  if (parsed.excludedPriorities.length > 0 && parsed.excludedPriorities.includes(itemPriority)) {
    return { matched: false, relevance: 0 };
  }

  if (parsed.excludedTags.length > 0) {
    for (const ex of parsed.excludedTags) {
      if (itemTags.has(ex)) return { matched: false, relevance: 0 };
    }
  }

  if (parsed.tagGroups.length > 0) {
    const mode = options.tagMatchMode ?? "all";
    if (mode === "any") {
      const anyMatched = parsed.tags.some((t) => itemTags.has(t));
      if (!anyMatched) return { matched: false, relevance: 0 };
    } else {
      for (const group of parsed.tagGroups) {
        if (!group.some((t) => itemTags.has(t))) {
          return { matched: false, relevance: 0 };
        }
      }
    }
  }

  const titleLower = item.title.toLowerCase();
  const descLower = (item.description ?? "").toLowerCase();
  const idLower = item.id.toLowerCase();
  const tagsJoined = [...itemTags].join(" ");
  const fullHaystack = `${titleLower} ${descLower} ${tagsJoined} ${itemAgent} ${idLower}`;

  for (const exTerm of parsed.excludedTerms) {
    if (fullHaystack.includes(exTerm)) {
      return { matched: false, relevance: 0 };
    }
  }

  let relevance = 0;
  for (const term of parsed.terms) {
    let termScore = 0;
    if (titleLower === term) termScore += 10;
    else if (titleLower.startsWith(term)) termScore += 7;
    else if (titleLower.includes(term)) termScore += 5;

    if (itemTags.has(term)) termScore += 4;
    else if (tagsJoined.includes(term)) termScore += 2;

    if (descLower.includes(term)) termScore += 2;
    if (itemAgent.includes(term)) termScore += 1.5;
    if (idLower.includes(term)) termScore += 1;

    if (termScore === 0) {
      return { matched: false, relevance: 0 };
    }
    relevance += termScore;
  }

  // Slight deterministic boost for explicit qualifier matches when sorting by relevance
  if (parsed.terms.length === 0) {
    relevance = 1;
  }

  return { matched: true, relevance: Math.round(relevance * 1000) / 1000 };
}

function compareIsoStrings(a: string | undefined, b: string | undefined, emptyLast: boolean): number {
  const aClean = (a ?? "").trim();
  const bClean = (b ?? "").trim();
  if (aClean === bClean) return 0;
  if (!aClean) return emptyLast ? 1 : -1;
  if (!bClean) return emptyLast ? -1 : 1;
  return aClean.localeCompare(bClean);
}

function compareMatches<T extends FilterableItem>(
  a: FilterMatchResult<T>,
  b: FilterMatchResult<T>,
  sortBy: FilterSortField,
  direction: FilterSortDirection,
): number {
  const dir = direction === "asc" ? 1 : -1;
  let cmp = 0;

  if (sortBy === "relevance") {
    cmp = (a.relevance - b.relevance) * dir;
  } else if (sortBy === "priority") {
    const pa = PRIORITY_RANK[normalizePriorityAlias((a.item.priority ?? "").toLowerCase())] ?? 0;
    const pb = PRIORITY_RANK[normalizePriorityAlias((b.item.priority ?? "").toLowerCase())] ?? 0;
    cmp = (pa - pb) * dir;
  } else if (sortBy === "status") {
    const sa = STATUS_RANK[normalizeStatusAlias((a.item.status ?? "").toLowerCase())] ?? 99;
    const sb = STATUS_RANK[normalizeStatusAlias((b.item.status ?? "").toLowerCase())] ?? 99;
    cmp = (sa - sb) * dir;
  } else if (sortBy === "due") {
    // Missing due dates always sort last regardless of direction
    const aDue = (a.item.dueDate ?? "").trim();
    const bDue = (b.item.dueDate ?? "").trim();
    if (!aDue && !bDue) cmp = 0;
    else if (!aDue) cmp = 1;
    else if (!bDue) cmp = -1;
    else cmp = aDue.localeCompare(bDue) * dir;
  } else if (sortBy === "updated") {
    cmp = compareIsoStrings(a.item.updatedAt, b.item.updatedAt, true) * dir;
  } else if (sortBy === "created") {
    cmp = compareIsoStrings(a.item.createdAt, b.item.createdAt, true) * dir;
  } else if (sortBy === "title") {
    cmp = a.item.title.toLowerCase().localeCompare(b.item.title.toLowerCase()) * dir;
  } else if (sortBy === "score") {
    const sa = typeof a.item.score === "number" && Number.isFinite(a.item.score) ? a.item.score : -Infinity;
    const sb = typeof b.item.score === "number" && Number.isFinite(b.item.score) ? b.item.score : -Infinity;
    cmp = (sa - sb) * dir;
  }

  if (cmp !== 0) return cmp;
  // Deterministic tie-breakers: title asc, then id asc
  return (
    a.item.title.toLowerCase().localeCompare(b.item.title.toLowerCase()) ||
    a.item.id.localeCompare(b.item.id)
  );
}

export function filterAndSortItems<T extends FilterableItem>(
  items: readonly T[],
  queryOrParsed: string | ParsedFilterQuery,
  options: FilterEngineOptions = {},
): FilterEngineResult<T> {
  const parsed = typeof queryOrParsed === "string" ? parseFilterQuery(queryOrParsed) : queryOrParsed;

  const defaultSort: FilterSortField =
    parsed.terms.length > 0 ? "relevance" : (options.sortBy ?? "priority");
  const sortBy: FilterSortField = parsed.sortField ?? options.sortBy ?? defaultSort;
  const sortDirection: FilterSortDirection =
    parsed.sortDirection ?? options.sortDirection ?? DEFAULT_SORT_DIRECTIONS[sortBy];

  const matched: FilterMatchResult<T>[] = [];
  for (const item of items) {
    const res = matchesFilterQuery(item, parsed, { tagMatchMode: options.tagMatchMode });
    if (res.matched) {
      matched.push({ item, relevance: res.relevance });
    }
  }

  matched.sort((a, b) => compareMatches(a, b, sortBy, sortDirection));

  const limited =
    options.limit !== undefined && options.limit >= 0 ? matched.slice(0, options.limit) : matched;

  return {
    query: parsed,
    items: limited.map((m) => m.item),
    matches: limited,
    totalCount: items.length,
    matchedCount: matched.length,
    sortBy,
    sortDirection,
  };
}

export function taskToFilterableItem(task: Task, agent?: string): FilterableItem & { task: Task } {
  return {
    id: task.id,
    title: task.title,
    description: task.description,
    status: task.status,
    agent,
    tags: task.tags,
    priority: task.priority,
    dueDate: task.dueDate,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    task,
  };
}

/**
 * Pure, column-safe TUI filter-bar formatter.
 */
export function formatFilterBar(
  result: Pick<FilterEngineResult, "query" | "matchedCount" | "totalCount" | "sortBy" | "sortDirection">,
  maxCols: number,
): string {
  const safeCols = Math.max(0, Math.floor(maxCols));
  if (safeCols === 0) return "";

  const countBadge = `${result.matchedCount}/${result.totalCount}`;
  const sortBadge = `sort:${result.sortBy}:${result.sortDirection}`;
  const queryText = result.query.raw || "(all)";
  const warnSuffix = result.query.warnings.length > 0 ? ` [!${result.query.warnings.length}]` : "";

  const full = `Filter: ${queryText} [${countBadge}] (${sortBadge})${warnSuffix}`;
  if (full.length <= safeCols) {
    return fitWidth(full, safeCols);
  }
  const compact = `/${queryText} [${countBadge}]`;
  return fitWidth(compact, safeCols);
}

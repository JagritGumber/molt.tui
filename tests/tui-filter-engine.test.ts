import { describe, expect, test } from "bun:test";
import type { Task } from "../src/tasks/store.ts";
import { visibleLength } from "../src/tui/ansi.ts";
import {
  filterAndSortItems,
  formatFilterBar,
  parseFilterQuery,
  taskToFilterableItem,
  type FilterableItem,
} from "../src/tui/filter-engine.ts";

const SAMPLE_ITEMS: FilterableItem[] = [
  {
    id: "item-1",
    title: "Fix cold start latency",
    description: "Precompile templates to cut startup by 40ms",
    status: "in-progress",
    agent: "roboki",
    tags: ["perf", "rust", "build in public"],
    priority: "high",
    dueDate: "2026-12-18",
    createdAt: "2026-12-10T00:00:00.000Z",
    updatedAt: "2026-12-15T10:00:00.000Z",
    score: 9.1,
  },
  {
    id: "item-2",
    title: "Ship replay benchmark suite",
    description: "Verify action policy decisions offline",
    status: "todo",
    agent: "engine",
    tags: ["evals", "python"],
    priority: "high",
    dueDate: "2026-12-17",
    createdAt: "2026-12-11T00:00:00.000Z",
    updatedAt: "2026-12-15T09:00:00.000Z",
    score: 8.5,
  },
  {
    id: "item-3",
    title: "Audit old spam filters",
    description: "Legacy cold start notes",
    status: "done",
    agent: "roboki",
    tags: ["spam", "perf"],
    priority: "low",
    dueDate: "",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-12T00:00:00.000Z",
    score: 4.2,
  },
  {
    id: "item-4",
    title: "Write TUI filter docs",
    description: "Document status, agent, and tag queries",
    status: "todo",
    agent: "roboki",
    tags: ["docs", "tui"],
    priority: "med",
    dueDate: "2026-12-22",
    createdAt: "2026-12-14T00:00:00.000Z",
    updatedAt: "2026-12-15T12:00:00.000Z",
    score: 7.0,
  },
];

describe("pure TUI filter-bar query parser", () => {
  test("parses status, agent, tag, priority, negation, quoted phrases, and sort directives", () => {
    const parsed = parseFilterQuery(
      'status:wip,todo -status:done agent:Roboki tag:perf tag:"build in public" !tag:spam "cold start" -legacy sort:due:asc',
    );

    expect(parsed.isEmpty).toBe(false);
    expect(parsed.warnings).toEqual([]);
    expect(parsed.statuses).toEqual(["in-progress", "todo"]);
    expect(parsed.excludedStatuses).toEqual(["done"]);
    expect(parsed.agents).toEqual(["roboki"]);
    expect(parsed.tagGroups).toEqual([["perf"], ["build in public"]]);
    expect(parsed.excludedTags).toEqual(["spam"]);
    expect(parsed.terms).toEqual(["cold start"]);
    expect(parsed.excludedTerms).toEqual(["legacy"]);
    expect(parsed.sortField).toBe("due");
    expect(parsed.sortDirection).toBe("asc");
    expect(parsed.normalizedQuery).toContain("status:in-progress,todo");
    expect(parsed.normalizedQuery).toContain("sort:due:asc");
  });

  test("reports warnings cleanly for unknown qualifiers, empty values, invalid sort, and unclosed quotes", () => {
    const parsed = parseFilterQuery('status: foo:bar sort:bogus "unterminated phrase');
    expect(parsed.warnings.length).toBeGreaterThanOrEqual(4);
    expect(parsed.warnings.some((w) => w.includes("Empty value for status:"))).toBe(true);
    expect(parsed.warnings.some((w) => w.includes("Unknown filter qualifier 'foo:'"))).toBe(true);
    expect(parsed.warnings.some((w) => w.includes("Unknown sort field"))).toBe(true);
    expect(parsed.warnings.some((w) => w.includes("Unclosed quote"))).toBe(true);
  });
});

describe("deterministic TUI list filtering and sorting engine", () => {
  test("filters accurately across status, agent, tag AND/OR groups, negations, and free text", () => {
    const byStatusAndAgent = filterAndSortItems(SAMPLE_ITEMS, "status:todo,wip agent:roboki");
    expect(byStatusAndAgent.matchedCount).toBe(2);
    expect(byStatusAndAgent.items.map((i) => i.id)).toEqual(["item-1", "item-4"]);

    // Separate tag: clauses require all groups; comma-separated tag: matches any in group
    const andTags = filterAndSortItems(SAMPLE_ITEMS, "tag:perf tag:rust");
    expect(andTags.items.map((i) => i.id)).toEqual(["item-1"]);

    const orTags = filterAndSortItems(SAMPLE_ITEMS, "tag:rust,python");
    expect(orTags.items.map((i) => i.id)).toEqual(["item-1", "item-2"]);

    // Negation excludes matching status/tag/term
    const noDoneOrSpam = filterAndSortItems(SAMPLE_ITEMS, '-status:done -tag:evals "cold start"');
    expect(noDoneOrSpam.items.map((i) => i.id)).toEqual(["item-1"]);

    // Free-text relevance ranks title matches ahead of description-only matches
    const relevance = filterAndSortItems(SAMPLE_ITEMS, '"cold start"');
    expect(relevance.sortBy).toBe("relevance");
    expect(relevance.items.map((i) => i.id)).toEqual(["item-1", "item-3"]);
    expect(relevance.matches[0]!.relevance).toBeGreaterThan(relevance.matches[1]!.relevance);
  });

  test("sorts deterministically by due, priority, score, title, and status with stable tie-breaking", () => {
    const byDue = filterAndSortItems(SAMPLE_ITEMS, "sort:due:asc");
    // Missing due date (item-3) always sorts last
    expect(byDue.items.map((i) => i.id)).toEqual(["item-2", "item-1", "item-4", "item-3"]);

    const byScoreDesc = filterAndSortItems(SAMPLE_ITEMS, "sort:score:desc");
    expect(byScoreDesc.items.map((i) => i.id)).toEqual(["item-1", "item-2", "item-4", "item-3"]);

    const byTitleAsc = filterAndSortItems(SAMPLE_ITEMS, "sort:title:asc");
    expect(byTitleAsc.items.map((i) => i.id)).toEqual(["item-3", "item-1", "item-2", "item-4"]);

    const byStatusAsc = filterAndSortItems(SAMPLE_ITEMS, "sort:status:asc");
    // in-progress -> todo (tie-break by title asc) -> done
    expect(byStatusAsc.items.map((i) => i.id)).toEqual(["item-1", "item-2", "item-4", "item-3"]);

    // Reversed input produces identical deterministic output
    const fromReversed = filterAndSortItems([...SAMPLE_ITEMS].reverse(), "sort:priority:desc");
    const fromForward = filterAndSortItems(SAMPLE_ITEMS, "sort:priority:desc");
    expect(fromReversed.items.map((i) => i.id)).toEqual(fromForward.items.map((i) => i.id));
  });

  test("adapts Task objects and formats column-safe TUI filter bar across widths", () => {
    const task: Task = {
      id: "task-alpha",
      title: "Harden filter bar",
      description: "Pure query parser",
      priority: "high",
      status: "in-progress",
      dueDate: "2026-12-19",
      tags: ["tui", "filters"],
      createdAt: "2026-12-15T00:00:00.000Z",
      updatedAt: "2026-12-15T06:00:00.000Z",
    };

    const adapted = [taskToFilterableItem(task, "roboki")];
    const res = filterAndSortItems(adapted, "status:wip agent:roboki tag:tui");
    expect(res.matchedCount).toBe(1);
    expect(res.items[0]!.task.id).toBe("task-alpha");

    const wide = formatFilterBar(res, 80);
    const narrow = formatFilterBar(res, 24);
    const tiny = formatFilterBar(res, 8);
    const zero = formatFilterBar(res, 0);

    expect(visibleLength(wide)).toBe(80);
    expect(wide).toContain("[1/1]");
    expect(visibleLength(narrow)).toBe(24);
    expect(visibleLength(tiny)).toBe(8);
    expect(zero).toBe("");
  });
});

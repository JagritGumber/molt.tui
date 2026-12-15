// Deterministic agent memory-note indexing, tag search, and recency-weighted retrieval.
// Cross-runtime parity with agents/core/memory_store.py.

export type MemoryNoteType = "style" | "tone" | "topic" | "avoid" | "prefer" | "correction";

export interface MemoryNote {
  id: string;
  timestamp: string;
  type: MemoryNoteType;
  lesson: string;
  context?: string;
  strength: number;
  tags?: string[];
}

export interface MemoryIndex {
  notes: readonly MemoryNote[];
  notesById: ReadonlyMap<string, MemoryNote>;
  byTag: ReadonlyMap<string, readonly string[]>;
  byType: ReadonlyMap<MemoryNoteType, readonly string[]>;
  byToken: ReadonlyMap<string, readonly string[]>;
  allTags: readonly string[];
}

export interface TagSearchOptions {
  matchMode?: "any" | "all";
  types?: readonly MemoryNoteType[];
  limit?: number;
}

export interface MemoryRetrievalOptions {
  query?: string;
  tags?: readonly string[];
  tagMatchMode?: "any" | "all";
  types?: readonly MemoryNoteType[];
  nowMs?: number;
  halfLifeHours?: number;
  minRecencyWeight?: number;
  minScore?: number;
  includeZeroRelevance?: boolean;
  limit?: number;
}

export interface RetrievedMemoryNote {
  note: MemoryNote;
  score: number;
  relevanceScore: number;
  lexicalScore: number;
  tagScore: number;
  strengthFactor: number;
  recencyWeight: number;
  matchedTokens: string[];
  matchedTags: string[];
}

export const DEFAULT_HALF_LIFE_HOURS = 168; // 7 days
export const DEFAULT_MIN_RECENCY_WEIGHT = 0.15;

const STOPWORDS = new Set<string>([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "by",
  "for",
  "from",
  "in",
  "is",
  "it",
  "of",
  "on",
  "or",
  "that",
  "the",
  "to",
  "with",
]);

function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function clampStrength(value: number): number {
  if (!Number.isFinite(value)) return 3;
  return Math.max(1, Math.min(5, Math.round(value)));
}

export function normalizeMemoryTag(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, "-")
    .replace(/[^a-z0-9._-]/g, "")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return cleaned;
}

export function normalizeMemoryTags(tags?: readonly string[]): string[] {
  if (!tags || tags.length === 0) return [];
  const unique = new Set<string>();
  for (const tag of tags) {
    if (typeof tag !== "string") continue;
    const norm = normalizeMemoryTag(tag);
    if (norm) unique.add(norm);
  }
  return [...unique].sort();
}

export function tokenizeMemoryText(text: string): string[] {
  if (!text) return [];
  const rawTokens = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  const unique = new Set<string>();
  for (const token of rawTokens) {
    if (token.length < 2) continue;
    if (STOPWORDS.has(token)) continue;
    unique.add(token);
  }
  return [...unique].sort();
}

function extractNoteTokens(note: MemoryNote): string[] {
  const tagText = (note.tags ?? []).join(" ");
  const combined = `${note.lesson} ${note.context ?? ""} ${tagText}`;
  return tokenizeMemoryText(combined);
}

function parseTimestampMs(timestamp: string): number | null {
  if (!timestamp || typeof timestamp !== "string") return null;
  const ms = Date.parse(timestamp);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Compute deterministic exponential half-life recency decay in [minWeight, 1.0].
 * Matches agents/core/memory_store.py compute_memory_recency_weight().
 */
export function computeMemoryRecencyWeight(
  timestamp: string,
  nowMs: number,
  halfLifeHours = DEFAULT_HALF_LIFE_HOURS,
  minWeight = DEFAULT_MIN_RECENCY_WEIGHT,
): number {
  const safeMin = Number.isFinite(minWeight) ? Math.max(0, Math.min(1, minWeight)) : DEFAULT_MIN_RECENCY_WEIGHT;
  const safeHalfLife = Number.isFinite(halfLifeHours) && halfLifeHours > 0 ? halfLifeHours : DEFAULT_HALF_LIFE_HOURS;
  const tsMs = parseTimestampMs(timestamp);
  if (tsMs === null || !Number.isFinite(nowMs)) {
    return round6(safeMin);
  }
  const ageMs = nowMs - tsMs;
  if (ageMs <= 0) return 1;
  const ageHours = ageMs / (60 * 60 * 1000);
  const decayed = Math.exp(-Math.LN2 * (ageHours / safeHalfLife));
  return round6(Math.max(safeMin, Math.min(1, decayed)));
}

function compareNotesDeterministic(a: MemoryNote, b: MemoryNote): number {
  return (
    clampStrength(b.strength) - clampStrength(a.strength) ||
    b.timestamp.localeCompare(a.timestamp) ||
    a.id.localeCompare(b.id)
  );
}

export function buildMemoryIndex(notes: readonly MemoryNote[]): MemoryIndex {
  const normalizedNotes: MemoryNote[] = [];
  const notesById = new Map<string, MemoryNote>();
  const tagMap = new Map<string, Set<string>>();
  const typeMap = new Map<MemoryNoteType, Set<string>>();
  const tokenMap = new Map<string, Set<string>>();

  const sortedInput = [...notes].sort((a, b) => a.id.localeCompare(b.id));

  for (const raw of sortedInput) {
    if (!raw.id || notesById.has(raw.id)) continue;
    const normTags = normalizeMemoryTags(raw.tags);
    const note: MemoryNote = {
      ...raw,
      strength: clampStrength(raw.strength),
      ...(normTags.length > 0 ? { tags: normTags } : {}),
    };
    normalizedNotes.push(note);
    notesById.set(note.id, note);

    for (const tag of normTags) {
      let ids = tagMap.get(tag);
      if (!ids) {
        ids = new Set<string>();
        tagMap.set(tag, ids);
      }
      ids.add(note.id);
    }

    let typeIds = typeMap.get(note.type);
    if (!typeIds) {
      typeIds = new Set<string>();
      typeMap.set(note.type, typeIds);
    }
    typeIds.add(note.id);

    for (const token of extractNoteTokens(note)) {
      let tokenIds = tokenMap.get(token);
      if (!tokenIds) {
        tokenIds = new Set<string>();
        tokenMap.set(token, tokenIds);
      }
      tokenIds.add(note.id);
    }
  }

  const byTag = new Map<string, readonly string[]>();
  for (const tag of [...tagMap.keys()].sort()) {
    byTag.set(tag, [...tagMap.get(tag)!].sort());
  }

  const byType = new Map<MemoryNoteType, readonly string[]>();
  for (const typeKey of [...typeMap.keys()].sort()) {
    byType.set(typeKey, [...typeMap.get(typeKey)!].sort());
  }

  const byToken = new Map<string, readonly string[]>();
  for (const token of [...tokenMap.keys()].sort()) {
    byToken.set(token, [...tokenMap.get(token)!].sort());
  }

  return {
    notes: normalizedNotes,
    notesById,
    byTag,
    byType,
    byToken,
    allTags: [...byTag.keys()],
  };
}

function ensureIndex(source: readonly MemoryNote[] | MemoryIndex): MemoryIndex {
  return Array.isArray(source) ? buildMemoryIndex(source) : (source as MemoryIndex);
}

export function searchMemoryByTags(
  source: readonly MemoryNote[] | MemoryIndex,
  tags: readonly string[],
  options: TagSearchOptions = {},
): MemoryNote[] {
  const index = ensureIndex(source);
  const queryTags = normalizeMemoryTags(tags);
  if (queryTags.length === 0) return [];

  const matchMode = options.matchMode ?? "any";
  const typeFilter = options.types && options.types.length > 0 ? new Set(options.types) : null;

  let candidateIds: Set<string>;
  if (matchMode === "all") {
    const firstList = index.byTag.get(queryTags[0]!);
    if (!firstList || firstList.length === 0) return [];
    candidateIds = new Set(firstList);
    for (let i = 1; i < queryTags.length; i++) {
      const nextSet = new Set(index.byTag.get(queryTags[i]!) ?? []);
      for (const id of [...candidateIds]) {
        if (!nextSet.has(id)) candidateIds.delete(id);
      }
      if (candidateIds.size === 0) return [];
    }
  } else {
    candidateIds = new Set<string>();
    for (const tag of queryTags) {
      for (const id of index.byTag.get(tag) ?? []) {
        candidateIds.add(id);
      }
    }
  }

  const results: MemoryNote[] = [];
  for (const id of candidateIds) {
    const note = index.notesById.get(id);
    if (!note) continue;
    if (typeFilter && !typeFilter.has(note.type)) continue;
    results.push(note);
  }

  results.sort(compareNotesDeterministic);
  if (options.limit !== undefined && options.limit >= 0) {
    return results.slice(0, options.limit);
  }
  return results;
}

export function retrieveMemoryNotes(
  source: readonly MemoryNote[] | MemoryIndex,
  options: MemoryRetrievalOptions = {},
): RetrievedMemoryNote[] {
  const index = ensureIndex(source);
  if (index.notes.length === 0) return [];

  const nowMs = options.nowMs ?? Date.now();
  const halfLifeHours = options.halfLifeHours ?? DEFAULT_HALF_LIFE_HOURS;
  const minRecencyWeight = options.minRecencyWeight ?? DEFAULT_MIN_RECENCY_WEIGHT;
  const minScore = options.minScore ?? 0;
  const tagMatchMode = options.tagMatchMode ?? "any";
  const includeZeroRelevance = options.includeZeroRelevance ?? false;

  const queryRaw = (options.query ?? "").trim().toLowerCase();
  const queryTokens = tokenizeMemoryText(queryRaw);
  const queryTags = normalizeMemoryTags(options.tags);
  const hasQuery = queryTokens.length > 0;
  const hasTags = queryTags.length > 0;
  const typeFilter = options.types && options.types.length > 0 ? new Set(options.types) : null;

  const scored: RetrievedMemoryNote[] = [];

  for (const note of index.notes) {
    if (typeFilter && !typeFilter.has(note.type)) continue;

    const noteTags = new Set(note.tags ?? []);
    const matchedTags = queryTags.filter((tag) => noteTags.has(tag));
    if (hasTags && tagMatchMode === "all" && matchedTags.length < queryTags.length) {
      continue;
    }

    const noteTokenSet = new Set(extractNoteTokens(note));
    const matchedTokens = queryTokens.filter((tok) => noteTokenSet.has(tok));

    let lexicalScore = 0;
    if (hasQuery) {
      const tokenCoverage = matchedTokens.length / queryTokens.length;
      const haystack = `${note.lesson} ${note.context ?? ""}`.toLowerCase();
      const phraseBonus = queryRaw.length >= 3 && haystack.includes(queryRaw) ? 0.25 : 0;
      lexicalScore = round6(Math.min(1, tokenCoverage + phraseBonus));
    }

    const tagScore = hasTags ? round6(matchedTags.length / queryTags.length) : 0;

    let relevanceScore: number;
    if (hasQuery && hasTags) {
      relevanceScore = round6(0.55 * lexicalScore + 0.45 * tagScore);
    } else if (hasQuery) {
      relevanceScore = lexicalScore;
    } else if (hasTags) {
      relevanceScore = tagScore;
    } else {
      relevanceScore = 1;
    }

    if ((hasQuery || hasTags) && relevanceScore <= 0 && !includeZeroRelevance) {
      continue;
    }

    const strengthFactor = round6(clampStrength(note.strength) / 5);
    const recencyWeight = computeMemoryRecencyWeight(
      note.timestamp,
      nowMs,
      halfLifeHours,
      minRecencyWeight,
    );
    const priorityFactor = 0.55 * strengthFactor + 0.45 * recencyWeight;
    const score = round6(relevanceScore * priorityFactor);

    if (score < minScore) continue;

    scored.push({
      note,
      score,
      relevanceScore,
      lexicalScore,
      tagScore,
      strengthFactor,
      recencyWeight,
      matchedTokens,
      matchedTags,
    });
  }

  scored.sort(
    (a, b) =>
      b.score - a.score ||
      b.note.strength - a.note.strength ||
      b.note.timestamp.localeCompare(a.note.timestamp) ||
      a.note.id.localeCompare(b.note.id),
  );

  if (options.limit !== undefined && options.limit >= 0) {
    return scored.slice(0, options.limit);
  }
  return scored;
}

// Deterministic offline session transcript search index and snippet highlighter.
// Cross-runtime parity with agents/core/transcript_search.py.

import { existsSync, readFileSync, readdirSync } from "fs";
import { join } from "path";
import {
  getSessionsDir,
  isValidSessionId,
  parseSessionJsonl,
  redactSessionEvent,
  type RedactionOptions,
  type SessionEvent,
  type SessionEventKind,
} from "./session-recorder.ts";

export interface TranscriptDocument {
  id: string;
  sessionId: string;
  seq: number;
  ts: string;
  tsMs: number | null;
  kind: SessionEventKind;
  actor: string;
  role: string;
  roles: readonly string[];
  tags: readonly string[];
  summary: string;
  payloadText: string;
  fullText: string;
  summaryTokens: readonly string[];
  tokens: readonly string[];
  event: SessionEvent;
}

export interface TranscriptIndexOptions {
  redact?: boolean | RedactionOptions;
}

export interface TranscriptSearchIndex {
  documents: readonly TranscriptDocument[];
  byId: ReadonlyMap<string, TranscriptDocument>;
  byToken: ReadonlyMap<string, readonly string[]>;
  byRole: ReadonlyMap<string, readonly string[]>;
  byTag: ReadonlyMap<string, readonly string[]>;
  bySessionId: ReadonlyMap<string, readonly string[]>;
  byKind: ReadonlyMap<SessionEventKind, readonly string[]>;
  skippedLines: number;
  sessionCount: number;
}

export interface SnippetHighlightOptions {
  contextChars?: number;
  maxLength?: number;
  highlightOpen?: string;
  highlightClose?: string;
}

export interface SnippetMatchSpan {
  start: number;
  end: number;
  term: string;
}

export interface HighlightedSnippet {
  text: string;
  highlighted: string;
  spans: SnippetMatchSpan[];
  truncatedStart: boolean;
  truncatedEnd: boolean;
}

export interface TranscriptSearchQuery {
  query?: string;
  role?: string;
  roles?: readonly string[];
  kinds?: readonly SessionEventKind[];
  sessionIds?: readonly string[];
  from?: string | Date | number;
  to?: string | Date | number;
  tags?: readonly string[];
  tagMatchMode?: "any" | "all";
  limit?: number;
  snippetContextChars?: number;
  snippetMaxLength?: number;
  highlightOpen?: string;
  highlightClose?: string;
}

export interface TranscriptSearchHit {
  document: TranscriptDocument;
  score: number;
  matchedTerms: string[];
  matchedPhrases: string[];
  matchedTags: string[];
  snippet: HighlightedSnippet;
}

export interface TranscriptSearchResult {
  query: string;
  terms: string[];
  phrases: string[];
  totalIndexed: number;
  totalMatched: number;
  hits: TranscriptSearchHit[];
}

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

const ISO_DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const HASHTAG_RE = /#([a-zA-Z0-9][a-zA-Z0-9._-]*)/g;

function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

export function normalizeTranscriptTag(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^#+/, "")
    .replace(/[\s_]+/g, "-")
    .replace(/[^a-z0-9._-]/g, "")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

export function normalizeTranscriptRole(raw: string): string {
  return raw.trim().toLowerCase();
}

export function tokenizeTranscriptText(text: string): string[] {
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

export function parseSearchQuery(rawQuery: string): {
  terms: string[];
  phrases: string[];
  highlightTerms: string[];
} {
  const input = (rawQuery ?? "").trim();
  if (!input) {
    return { terms: [], phrases: [], highlightTerms: [] };
  }

  const phrases: string[] = [];
  const remainderParts: string[] = [];
  let cursor = 0;

  while (cursor < input.length) {
    const ch = input[cursor]!;
    if (ch === '"') {
      const end = input.indexOf('"', cursor + 1);
      if (end > cursor + 1) {
        const phrase = input.slice(cursor + 1, end).trim().toLowerCase();
        if (phrase) {
          phrases.push(phrase);
          remainderParts.push(phrase);
        }
        cursor = end + 1;
        continue;
      }
    }
    const nextQuote = input.indexOf('"', cursor + 1);
    if (nextQuote === -1) {
      remainderParts.push(input.slice(cursor));
      break;
    }
    remainderParts.push(input.slice(cursor, nextQuote));
    cursor = nextQuote;
  }

  const combined = remainderParts.join(" ");
  const rawTerms = combined
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter((tok) => tok.length >= 2 && !STOPWORDS.has(tok));

  // If every query word was a stopword or 1-char token, retain non-empty lowercase tokens
  // so deliberate short queries like "x" still match predictably.
  const fallbackTerms =
    rawTerms.length > 0
      ? rawTerms
      : combined
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, " ")
          .trim()
          .split(/\s+/)
          .filter(Boolean);

  const uniqueTerms = [...new Set(fallbackTerms)].sort();
  const uniquePhrases = [...new Set(phrases)].sort();
  const highlightSet = new Set<string>([...uniquePhrases, ...uniqueTerms]);
  const highlightTerms = [...highlightSet].sort((a, b) => b.length - a.length || a.localeCompare(b));

  return {
    terms: uniqueTerms,
    phrases: uniquePhrases,
    highlightTerms,
  };
}

function parseTimestampMs(raw: string): number | null {
  if (!raw || typeof raw !== "string") return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

export function parseDateBoundaryMs(
  value: string | Date | number | undefined,
  bound: "start" | "end",
): number | null {
  if (value === undefined) return null;
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  const trimmed = value.trim();
  if (!trimmed) return null;
  const dateOnly = ISO_DATE_ONLY_RE.exec(trimmed);
  if (dateOnly) {
    const year = Number(dateOnly[1]);
    const month = Number(dateOnly[2]);
    const day = Number(dateOnly[3]);
    const check = new Date(Date.UTC(year, month - 1, day));
    if (
      !Number.isFinite(check.getTime()) ||
      check.getUTCFullYear() !== year ||
      check.getUTCMonth() !== month - 1 ||
      check.getUTCDate() !== day
    ) {
      return null;
    }
    return bound === "end"
      ? Date.UTC(year, month - 1, day, 23, 59, 59, 999)
      : Date.UTC(year, month - 1, day, 0, 0, 0, 0);
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function collectPayloadStrings(value: unknown, out: string[]): void {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed) out.push(trimmed);
    return;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    out.push(String(value));
    return;
  }
  if (typeof value === "boolean") {
    out.push(value ? "true" : "false");
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectPayloadStrings(item, out);
    }
    return;
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record).sort()) {
      collectPayloadStrings(record[key], out);
    }
  }
}

function extractEventTags(event: SessionEvent, payloadText: string): {
  tags: string[];
  explicitTags: string[];
} {
  const explicit = new Set<string>();
  const payload = event.payload ?? {};
  const addTagValue = (val: unknown): void => {
    if (typeof val === "string") {
      const norm = normalizeTranscriptTag(val);
      if (norm) explicit.add(norm);
    } else if (Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === "string") {
          const norm = normalizeTranscriptTag(item);
          if (norm) explicit.add(norm);
        }
      }
    }
  };

  addTagValue(payload.tags);
  addTagValue(payload.tag);
  addTagValue(payload.category);
  addTagValue(payload.pattern);
  addTagValue(payload.platform);

  const combinedText = `${event.summary} ${payloadText}`;
  HASHTAG_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = HASHTAG_RE.exec(combinedText)) !== null) {
    const norm = normalizeTranscriptTag(match[1] ?? "");
    if (norm) explicit.add(norm);
  }

  const all = new Set<string>(explicit);
  const kindTag = normalizeTranscriptTag(event.kind);
  if (kindTag) all.add(kindTag);

  return {
    tags: [...all].sort(),
    explicitTags: [...explicit].sort(),
  };
}

function extractEventRoles(event: SessionEvent): { primary: string; roles: string[] } {
  const roleSet = new Set<string>();
  const actorNorm = normalizeTranscriptRole(event.actor);
  if (actorNorm) roleSet.add(actorNorm);

  const payloadRole = event.payload?.role;
  let primary = actorNorm || "system";
  if (typeof payloadRole === "string" && payloadRole.trim()) {
    const normRole = normalizeTranscriptRole(payloadRole);
    if (normRole) {
      roleSet.add(normRole);
      primary = normRole;
    }
  }

  return {
    primary,
    roles: [...roleSet].sort(),
  };
}

function resolveRedactionOptions(
  redact?: boolean | RedactionOptions,
): RedactionOptions | null {
  if (redact === false) return null;
  if (redact && typeof redact === "object") return redact;
  return {};
}

function buildDocument(rawEvent: SessionEvent, redaction: RedactionOptions | null): TranscriptDocument {
  const event = redaction ? redactSessionEvent(rawEvent, redaction) : structuredClone(rawEvent);
  const payloadParts: string[] = [];
  collectPayloadStrings(event.payload, payloadParts);
  const payloadText = payloadParts.join(" ").replace(/\s+/g, " ").trim();
  const summary = event.summary.replace(/\s+/g, " ").trim();
  const fullText = payloadText ? `${summary} | ${payloadText}` : summary;
  const { primary, roles } = extractEventRoles(event);
  const { tags, explicitTags } = extractEventTags(event, payloadText);
  const summaryTokens = tokenizeTranscriptText(summary);
  const tokens = tokenizeTranscriptText(`${summary} ${payloadText} ${explicitTags.join(" ")}`);

  return {
    id: `${event.sessionId}#${event.seq}`,
    sessionId: event.sessionId,
    seq: event.seq,
    ts: event.ts,
    tsMs: parseTimestampMs(event.ts),
    kind: event.kind,
    actor: event.actor,
    role: primary,
    roles,
    tags,
    summary,
    payloadText,
    fullText,
    summaryTokens,
    tokens,
    event,
  };
}

export function buildTranscriptSearchIndex(
  events: readonly SessionEvent[],
  options: TranscriptIndexOptions = {},
  skippedLines = 0,
): TranscriptSearchIndex {
  const redaction = resolveRedactionOptions(options.redact);

  // Deduplicate by sessionId#seq and sort deterministically before indexing
  const sortedEvents = [...events].sort(
    (a, b) => a.sessionId.localeCompare(b.sessionId) || a.seq - b.seq || a.ts.localeCompare(b.ts),
  );

  const documents: TranscriptDocument[] = [];
  const byId = new Map<string, TranscriptDocument>();
  const tokenMap = new Map<string, Set<string>>();
  const roleMap = new Map<string, Set<string>>();
  const tagMap = new Map<string, Set<string>>();
  const sessionMap = new Map<string, Set<string>>();
  const kindMap = new Map<SessionEventKind, Set<string>>();

  const addToMap = <K>(map: Map<K, Set<string>>, key: K, docId: string): void => {
    let bucket = map.get(key);
    if (!bucket) {
      bucket = new Set<string>();
      map.set(key, bucket);
    }
    bucket.add(docId);
  };

  for (const raw of sortedEvents) {
    const docId = `${raw.sessionId}#${raw.seq}`;
    if (byId.has(docId)) continue;
    const doc = buildDocument(raw, redaction);
    documents.push(doc);
    byId.set(doc.id, doc);

    for (const token of doc.tokens) {
      addToMap(tokenMap, token, doc.id);
    }
    for (const role of doc.roles) {
      addToMap(roleMap, role, doc.id);
    }
    for (const tag of doc.tags) {
      addToMap(tagMap, tag, doc.id);
    }
    addToMap(sessionMap, doc.sessionId, doc.id);
    addToMap(kindMap, doc.kind, doc.id);
  }

  const freezeStringMap = (source: Map<string, Set<string>>): Map<string, readonly string[]> => {
    const out = new Map<string, readonly string[]>();
    for (const key of [...source.keys()].sort()) {
      out.set(key, [...source.get(key)!].sort());
    }
    return out;
  };

  const byKind = new Map<SessionEventKind, readonly string[]>();
  for (const kind of [...kindMap.keys()].sort()) {
    byKind.set(kind, [...kindMap.get(kind)!].sort());
  }

  return {
    documents,
    byId,
    byToken: freezeStringMap(tokenMap),
    byRole: freezeStringMap(roleMap),
    byTag: freezeStringMap(tagMap),
    bySessionId: freezeStringMap(sessionMap),
    byKind,
    skippedLines,
    sessionCount: sessionMap.size,
  };
}

export function buildTranscriptIndexFromJsonl(
  jsonlContent: string,
  options: TranscriptIndexOptions = {},
): TranscriptSearchIndex {
  const parsed = parseSessionJsonl(jsonlContent);
  return buildTranscriptSearchIndex(parsed.events, options, parsed.skippedLines);
}

export function loadTranscriptSearchIndex(
  baseDir?: string,
  options: TranscriptIndexOptions = {},
): TranscriptSearchIndex {
  const sessionsDir = getSessionsDir(baseDir);
  if (!existsSync(sessionsDir)) {
    return buildTranscriptSearchIndex([], options, 0);
  }

  const files = readdirSync(sessionsDir)
    .filter((file) => file.endsWith(".jsonl"))
    .filter((file) => isValidSessionId(file.slice(0, -".jsonl".length)))
    .sort();

  const allEvents: SessionEvent[] = [];
  let totalSkipped = 0;

  for (const file of files) {
    const parsed = parseSessionJsonl(readFileSync(join(sessionsDir, file), "utf-8"));
    allEvents.push(...parsed.events);
    totalSkipped += parsed.skippedLines;
  }

  return buildTranscriptSearchIndex(allEvents, options, totalSkipped);
}

function findTermSpans(text: string, terms: readonly string[]): SnippetMatchSpan[] {
  if (!text || terms.length === 0) return [];
  const lower = text.toLowerCase();
  const candidates: SnippetMatchSpan[] = [];

  for (const rawTerm of terms) {
    const term = rawTerm.trim().toLowerCase();
    if (!term) continue;
    let from = 0;
    while (from < lower.length) {
      const idx = lower.indexOf(term, from);
      if (idx === -1) break;
      candidates.push({ start: idx, end: idx + term.length, term });
      from = idx + Math.max(1, term.length);
    }
  }

  if (candidates.length === 0) return [];

  // Sort by start asc, longer span first on ties, then merge overlapping spans.
  candidates.sort((a, b) => a.start - b.start || b.end - a.end || a.term.localeCompare(b.term));
  const merged: SnippetMatchSpan[] = [candidates[0]!];
  for (let i = 1; i < candidates.length; i++) {
    const curr = candidates[i]!;
    const prev = merged[merged.length - 1]!;
    if (curr.start < prev.end) {
      if (curr.end > prev.end) {
        merged[merged.length - 1] = {
          start: prev.start,
          end: curr.end,
          term: prev.term,
        };
      }
    } else {
      merged.push(curr);
    }
  }
  return merged;
}

export function extractHighlightedSnippet(
  text: string,
  terms: readonly string[],
  options: SnippetHighlightOptions = {},
): HighlightedSnippet {
  const cleanText = text.replace(/\s+/g, " ").trim();
  const contextChars =
    typeof options.contextChars === "number" && Number.isFinite(options.contextChars)
      ? Math.max(8, Math.floor(options.contextChars))
      : 60;
  const maxLength =
    typeof options.maxLength === "number" && Number.isFinite(options.maxLength)
      ? Math.max(24, Math.floor(options.maxLength))
      : 180;
  const highlightOpen = options.highlightOpen ?? "<<";
  const highlightClose = options.highlightClose ?? ">>";

  if (!cleanText) {
    return {
      text: "",
      highlighted: "",
      spans: [],
      truncatedStart: false,
      truncatedEnd: false,
    };
  }

  const allSpans = findTermSpans(cleanText, terms);
  if (allSpans.length === 0) {
    const truncatedEnd = cleanText.length > maxLength;
    const sliced = truncatedEnd ? cleanText.slice(0, maxLength).trimEnd() : cleanText;
    const output = truncatedEnd ? `${sliced}...` : sliced;
    return {
      text: output,
      highlighted: output,
      spans: [],
      truncatedStart: false,
      truncatedEnd,
    };
  }

  // Pick the window anchor with maximum distinct matched terms (then total spans, then earliest).
  let bestAnchor = allSpans[0]!;
  let bestDistinct = -1;
  let bestTotal = -1;

  for (const anchor of allSpans) {
    const winStart = Math.max(0, anchor.start - contextChars);
    const winEnd = Math.min(cleanText.length, winStart + maxLength);
    const distinctTerms = new Set<string>();
    let totalCount = 0;
    for (const sp of allSpans) {
      if (sp.start >= winStart && sp.end <= winEnd) {
        distinctTerms.add(sp.term);
        totalCount++;
      }
    }
    if (
      distinctTerms.size > bestDistinct ||
      (distinctTerms.size === bestDistinct && totalCount > bestTotal)
    ) {
      bestDistinct = distinctTerms.size;
      bestTotal = totalCount;
      bestAnchor = anchor;
    }
  }

  let windowStart = Math.max(0, bestAnchor.start - contextChars);
  let windowEnd = Math.min(cleanText.length, windowStart + maxLength);
  if (windowEnd - windowStart < maxLength && windowStart > 0) {
    windowStart = Math.max(0, windowEnd - maxLength);
  }

  // Snap boundaries gently to nearby word boundaries without dropping the best anchor.
  if (windowStart > 0) {
    const spaceAfter = cleanText.indexOf(" ", windowStart);
    if (spaceAfter !== -1 && spaceAfter < bestAnchor.start && spaceAfter - windowStart <= 14) {
      windowStart = spaceAfter + 1;
    }
  }
  if (windowEnd < cleanText.length) {
    const spaceBefore = cleanText.lastIndexOf(" ", windowEnd);
    if (spaceBefore > bestAnchor.end && windowEnd - spaceBefore <= 14) {
      windowEnd = spaceBefore;
    }
  }

  const truncatedStart = windowStart > 0;
  const truncatedEnd = windowEnd < cleanText.length;
  const sliceText = cleanText.slice(windowStart, windowEnd);

  const localSpans: SnippetMatchSpan[] = [];
  for (const sp of allSpans) {
    const clampedStart = Math.max(windowStart, sp.start) - windowStart;
    const clampedEnd = Math.min(windowEnd, sp.end) - windowStart;
    if (clampedEnd > clampedStart) {
      localSpans.push({
        start: clampedStart,
        end: clampedEnd,
        term: sp.term,
      });
    }
  }

  let highlightedCore = "";
  let cursor = 0;
  for (const sp of localSpans) {
    if (sp.start > cursor) {
      highlightedCore += sliceText.slice(cursor, sp.start);
    }
    highlightedCore += `${highlightOpen}${sliceText.slice(sp.start, sp.end)}${highlightClose}`;
    cursor = sp.end;
  }
  if (cursor < sliceText.length) {
    highlightedCore += sliceText.slice(cursor);
  }

  const prefix = truncatedStart ? "..." : "";
  const suffix = truncatedEnd ? "..." : "";
  const offset = prefix.length;
  const adjustedSpans = localSpans.map((sp) => ({
    start: sp.start + offset,
    end: sp.end + offset,
    term: sp.term,
  }));

  return {
    text: `${prefix}${sliceText}${suffix}`,
    highlighted: `${prefix}${highlightedCore}${suffix}`,
    spans: adjustedSpans,
    truncatedStart,
    truncatedEnd,
  };
}

function ensureIndex(
  source: readonly SessionEvent[] | TranscriptSearchIndex,
): TranscriptSearchIndex {
  return Array.isArray(source) ? buildTranscriptSearchIndex(source) : (source as TranscriptSearchIndex);
}

export function searchTranscripts(
  source: readonly SessionEvent[] | TranscriptSearchIndex,
  options: TranscriptSearchQuery = {},
): TranscriptSearchResult {
  const index = ensureIndex(source);
  const rawQuery = (options.query ?? "").trim();
  const { terms, phrases, highlightTerms } = parseSearchQuery(rawQuery);
  const hasQuery = terms.length > 0 || phrases.length > 0;

  const roleInputs = [
    ...(options.role ? [options.role] : []),
    ...(options.roles ?? []),
  ]
    .map(normalizeTranscriptRole)
    .filter(Boolean);
  const roleFilter = roleInputs.length > 0 ? new Set(roleInputs) : null;

  const kindFilter = options.kinds && options.kinds.length > 0 ? new Set(options.kinds) : null;
  const sessionFilter =
    options.sessionIds && options.sessionIds.length > 0 ? new Set(options.sessionIds) : null;

  const fromMs = parseDateBoundaryMs(options.from, "start");
  const toMs = parseDateBoundaryMs(options.to, "end");
  if (options.from !== undefined && fromMs === null) {
    throw new Error(`Invalid 'from' date/timestamp filter: ${String(options.from)}`);
  }
  if (options.to !== undefined && toMs === null) {
    throw new Error(`Invalid 'to' date/timestamp filter: ${String(options.to)}`);
  }

  const normalizedQueryTags = [
    ...new Set((options.tags ?? []).map(normalizeTranscriptTag).filter(Boolean)),
  ].sort();
  const hasTags = normalizedQueryTags.length > 0;
  const tagMatchMode = options.tagMatchMode ?? "any";

  const totalDocs = Math.max(1, index.documents.length);
  const termIdf = new Map<string, number>();
  for (const term of terms) {
    const df = index.byToken.get(term)?.length ?? 0;
    const idf = Math.log((totalDocs + 1) / (df + 1)) + 1;
    termIdf.set(term, idf);
  }

  const hits: TranscriptSearchHit[] = [];

  for (const doc of index.documents) {
    if (sessionFilter && !sessionFilter.has(doc.sessionId)) continue;
    if (kindFilter && !kindFilter.has(doc.kind)) continue;
    if (roleFilter && !doc.roles.some((r) => roleFilter.has(r))) continue;

    if (fromMs !== null) {
      if (doc.tsMs === null || doc.tsMs < fromMs) continue;
    }
    if (toMs !== null) {
      if (doc.tsMs === null || doc.tsMs > toMs) continue;
    }

    const docTagSet = new Set(doc.tags);
    const matchedTags = normalizedQueryTags.filter((tag) => docTagSet.has(tag));
    if (hasTags) {
      if (tagMatchMode === "all" && matchedTags.length < normalizedQueryTags.length) continue;
      if (tagMatchMode === "any" && matchedTags.length === 0) continue;
    }

    const lowerFull = doc.fullText.toLowerCase();
    const lowerSummary = doc.summary.toLowerCase();
    const docTokenSet = new Set(doc.tokens);
    const summaryTokenSet = new Set(doc.summaryTokens);

    const matchedTerms: string[] = [];
    const matchedPhrases: string[] = [];
    let score = 0;

    if (hasQuery) {
      for (const term of terms) {
        const tokenHit = docTokenSet.has(term);
        const substrHit = !tokenHit && lowerFull.includes(term);
        if (!tokenHit && !substrHit) continue;

        matchedTerms.push(term);
        const idf = termIdf.get(term) ?? 1;
        const inSummary = summaryTokenSet.has(term) || lowerSummary.includes(term);
        const baseWeight = tokenHit ? 1.0 : 0.65;
        score += idf * baseWeight * (inSummary ? 1.5 : 1.0);
      }

      for (const phrase of phrases) {
        if (lowerFull.includes(phrase)) {
          matchedPhrases.push(phrase);
          const inSummary = lowerSummary.includes(phrase);
          score += inSummary ? 2.5 : 1.5;
        }
      }

      if (phrases.length > 0 && matchedPhrases.length < phrases.length) {
        continue;
      }

      if (matchedTerms.length === 0 && matchedPhrases.length === 0) {
        continue;
      }

      // Coverage multiplier rewards documents matching all query terms.
      if (terms.length > 0) {
        const coverage = matchedTerms.length / terms.length;
        score *= 0.6 + 0.4 * coverage;
      }
    } else {
      // Pure filter query (no lexical terms): base score 1.0 plus tag match ratio.
      score = 1.0;
    }

    if (hasTags) {
      score += 0.5 * (matchedTags.length / normalizedQueryTags.length);
    }

    const snippet = extractHighlightedSnippet(doc.fullText, highlightTerms, {
      contextChars: options.snippetContextChars,
      maxLength: options.snippetMaxLength,
      highlightOpen: options.highlightOpen,
      highlightClose: options.highlightClose,
    });

    hits.push({
      document: doc,
      score: round6(score),
      matchedTerms: matchedTerms.sort(),
      matchedPhrases: matchedPhrases.sort(),
      matchedTags,
      snippet,
    });
  }

  hits.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const aMs = a.document.tsMs ?? -Infinity;
    const bMs = b.document.tsMs ?? -Infinity;
    if (bMs !== aMs) return bMs - aMs;
    const sessCmp = a.document.sessionId.localeCompare(b.document.sessionId);
    if (sessCmp !== 0) return sessCmp;
    return a.document.seq - b.document.seq;
  });

  const totalMatched = hits.length;
  const limitedHits =
    typeof options.limit === "number" && Number.isInteger(options.limit) && options.limit >= 0
      ? hits.slice(0, options.limit)
      : hits;

  return {
    query: rawQuery,
    terms,
    phrases,
    totalIndexed: index.documents.length,
    totalMatched,
    hits: limitedHits,
  };
}

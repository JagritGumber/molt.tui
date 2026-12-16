// Deterministic feed URL canonicalizer and token-shingle near-duplicate filter.
// Cross-runtime parity with agents/core/feed_dedupe.py.

export interface CanonicalizeUrlOptions {
  stripWww?: boolean;
  stripFragment?: boolean;
  upgradeHttpToHttps?: boolean;
  extraStripParams?: readonly string[];
  keepParams?: readonly string[];
}

export interface TokenizeFeedOptions {
  removeStopwords?: boolean;
  shingleSize?: number;
}

export interface FeedItemInput {
  id?: string;
  title?: string;
  text?: string;
  url?: string;
  score?: number;
}

export type DuplicateReason = "canonical_url" | "exact_text" | "near_duplicate";
export type DedupeKeepPolicy = "first" | "highest_score";

export interface DedupeFeedOptions extends CanonicalizeUrlOptions, TokenizeFeedOptions {
  similarityThreshold?: number;
  keepPolicy?: DedupeKeepPolicy;
  existingItems?: readonly FeedItemInput[];
}

export interface FeedDuplicateMatch<T extends FeedItemInput = FeedItemInput> {
  item: T;
  index: number;
  duplicateOfId: string | null;
  duplicateOfIndex: number | null;
  duplicateOfExisting: boolean;
  reason: DuplicateReason;
  similarity: number;
  canonicalUrl: string;
}

export interface FeedDedupeStats {
  inputCount: number;
  keptCount: number;
  duplicateCount: number;
  byReason: {
    canonicalUrl: number;
    exactText: number;
    nearDuplicate: number;
  };
}

export interface FeedDedupeResult<T extends FeedItemInput = FeedItemInput> {
  kept: T[];
  duplicates: FeedDuplicateMatch<T>[];
  canonicalUrls: Record<number, string>;
  stats: FeedDedupeStats;
}

export const DEFAULT_TRACKING_QUERY_PARAMS: readonly string[] = [
  "_hsenc",
  "_hsmi",
  "dclid",
  "fbclid",
  "gclid",
  "hsctatracking",
  "igshid",
  "mc_cid",
  "mc_eid",
  "mkt_tok",
  "msclkid",
  "oly_anon_id",
  "oly_enc_id",
  "rb_clickid",
  "ref",
  "ref_src",
  "ref_url",
  "si",
  "spm",
  "vero_id",
  "wickedid",
  "yclid",
];

export const DEFAULT_TRACKING_PARAM_PREFIXES: readonly string[] = ["utm_"];

const DEFAULT_TRACKING_SET = new Set<string>(DEFAULT_TRACKING_QUERY_PARAMS);

const FEED_STOPWORDS = new Set<string>([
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
  "has",
  "have",
  "in",
  "is",
  "it",
  "its",
  "of",
  "on",
  "or",
  "that",
  "the",
  "this",
  "to",
  "was",
  "were",
  "with",
]);

const URL_IN_TEXT_RE = /https?:\/\/\S+/gi;
const DIGIT_ONLY_RE = /^\d+$/;
const TOKEN_EXTRACT_RE = /[\p{L}\p{N}]+/gu;

function isTrackingParam(
  rawKey: string,
  extraStrip: ReadonlySet<string>,
  keep: ReadonlySet<string>,
): boolean {
  const key = rawKey.trim().toLowerCase();
  if (!key) return true;
  if (keep.has(key)) return false;
  if (DEFAULT_TRACKING_SET.has(key) || extraStrip.has(key)) return true;
  for (const prefix of DEFAULT_TRACKING_PARAM_PREFIXES) {
    if (key.startsWith(prefix)) return true;
  }
  return false;
}

function normalizePath(pathname: string): string {
  const collapsed = pathname.replace(/\/{2,}/g, "/");
  if (!collapsed || collapsed === "/") return "/";
  return collapsed.endsWith("/") ? collapsed.slice(0, -1) : collapsed;
}

/**
 * Canonicalizes a feed URL deterministically:
 * - normalizes scheme/host casing and default ports
 * - optionally strips leading www. and URL fragments
 * - strips tracking query parameters (utm_*, fbclid, ref, etc.)
 * - sorts remaining query parameters deterministically
 */
export function canonicalizeFeedUrl(
  rawUrl: string,
  options: CanonicalizeUrlOptions = {},
): string {
  if (typeof rawUrl !== "string") return "";
  let candidate = rawUrl.trim();
  if (!candidate) return "";
  if (candidate.startsWith("//")) {
    candidate = `https:${candidate}`;
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return "";
  }

  const protocol = parsed.protocol.toLowerCase();
  if (protocol !== "http:" && protocol !== "https:") {
    return "";
  }

  const scheme = options.upgradeHttpToHttps && protocol === "http:" ? "https" : protocol.slice(0, -1);
  let hostname = parsed.hostname.toLowerCase();
  if ((options.stripWww ?? true) && hostname.startsWith("www.")) {
    const stripped = hostname.slice(4);
    if (stripped.includes(".")) {
      hostname = stripped;
    }
  }

  let port = parsed.port;
  if ((scheme === "http" && port === "80") || (scheme === "https" && port === "443")) {
    port = "";
  }

  const path = normalizePath(parsed.pathname);

  const extraStrip = new Set<string>(
    (options.extraStripParams ?? []).map((p) => p.trim().toLowerCase()).filter(Boolean),
  );
  const keep = new Set<string>(
    (options.keepParams ?? []).map((p) => p.trim().toLowerCase()).filter(Boolean),
  );

  const keptPairs: Array<[string, string]> = [];
  for (const [k, v] of parsed.searchParams.entries()) {
    if (!isTrackingParam(k, extraStrip, keep)) {
      keptPairs.push([k, v]);
    }
  }

  keptPairs.sort((a, b) => {
    if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
    if (a[1] !== b[1]) return a[1] < b[1] ? -1 : 1;
    return 0;
  });

  const sortedParams = new URLSearchParams();
  for (const [k, v] of keptPairs) {
    sortedParams.append(k, v);
  }
  const query = sortedParams.toString();
  const fragment = (options.stripFragment ?? true) ? "" : parsed.hash;
  const hostPart = port ? `${hostname}:${port}` : hostname;

  return `${scheme}://${hostPart}${path}${query ? `?${query}` : ""}${fragment}`;
}

export function tokenizeFeedText(
  text: string,
  options: Pick<TokenizeFeedOptions, "removeStopwords"> = {},
): string[] {
  if (typeof text !== "string" || !text.trim()) return [];
  const removeStopwords = options.removeStopwords ?? true;
  const cleaned = text.replace(URL_IN_TEXT_RE, " ").toLowerCase();
  const matches = cleaned.match(TOKEN_EXTRACT_RE);
  if (!matches) return [];

  const tokens: string[] = [];
  for (const raw of matches) {
    if (raw.length < 2 && !DIGIT_ONLY_RE.test(raw)) continue;
    if (removeStopwords && FEED_STOPWORDS.has(raw)) continue;
    tokens.push(raw);
  }
  return tokens;
}

export function computeTokenShingles(
  text: string,
  options: TokenizeFeedOptions = {},
): string[] {
  const tokens = tokenizeFeedText(text, options);
  if (tokens.length === 0) return [];

  const requestedK =
    typeof options.shingleSize === "number" && Number.isFinite(options.shingleSize)
      ? Math.max(1, Math.floor(options.shingleSize))
      : 2;
  const k = Math.min(requestedK, tokens.length);

  const shingles = new Set<string>();
  for (let i = 0; i <= tokens.length - k; i++) {
    shingles.add(tokens.slice(i, i + k).join(" "));
  }
  return Array.from(shingles).sort();
}

export function computeShingleJaccard(
  shinglesA: readonly string[],
  shinglesB: readonly string[],
): number {
  if (shinglesA.length === 0 || shinglesB.length === 0) return 0;
  const setA = new Set(shinglesA);
  const setB = new Set(shinglesB);
  let intersection = 0;
  for (const item of setA) {
    if (setB.has(item)) intersection += 1;
  }
  const union = setA.size + setB.size - intersection;
  if (union === 0) return 0;
  return Math.round((intersection / union) * 1_000_000) / 1_000_000;
}

export function computeFeedTextSimilarity(
  textA: string,
  textB: string,
  options: TokenizeFeedOptions = {},
): number {
  const shinglesA = computeTokenShingles(textA, options);
  const shinglesB = computeTokenShingles(textB, options);
  return computeShingleJaccard(shinglesA, shinglesB);
}

function getItemText(item: FeedItemInput): string {
  const parts: string[] = [];
  if (typeof item.title === "string" && item.title.trim()) {
    parts.push(item.title.trim());
  }
  if (typeof item.text === "string" && item.text.trim()) {
    const trimmedText = item.text.trim();
    if (parts.length === 0 || trimmedText.toLowerCase() !== parts[0]!.toLowerCase()) {
      parts.push(trimmedText);
    }
  }
  return parts.join(" ");
}

interface IndexedItem {
  id: string | null;
  index: number | null;
  existing: boolean;
  canonicalUrl: string;
  exactKey: string;
  shingles: string[];
}

export function dedupeFeedItems<T extends FeedItemInput>(
  items: readonly T[],
  options: DedupeFeedOptions = {},
): FeedDedupeResult<T> {
  const threshold =
    typeof options.similarityThreshold === "number" && Number.isFinite(options.similarityThreshold)
      ? Math.max(0, Math.min(1, options.similarityThreshold))
      : 0.6;
  const keepPolicy: DedupeKeepPolicy = options.keepPolicy ?? "first";

  const seenUrls = new Map<string, IndexedItem>();
  const seenTexts = new Map<string, IndexedItem>();
  const indexedPool: IndexedItem[] = [];

  const registerIndexed = (entry: IndexedItem): void => {
    if (entry.canonicalUrl && !seenUrls.has(entry.canonicalUrl)) {
      seenUrls.set(entry.canonicalUrl, entry);
    }
    if (entry.exactKey && !seenTexts.has(entry.exactKey)) {
      seenTexts.set(entry.exactKey, entry);
    }
    if (entry.shingles.length > 0) {
      indexedPool.push(entry);
    }
  };

  for (const existing of options.existingItems ?? []) {
    const canonicalUrl = existing.url ? canonicalizeFeedUrl(existing.url, options) : "";
    const text = getItemText(existing);
    const tokens = tokenizeFeedText(text, options);
    registerIndexed({
      id: typeof existing.id === "string" && existing.id.trim() ? existing.id.trim() : null,
      index: null,
      existing: true,
      canonicalUrl,
      exactKey: tokens.join(" "),
      shingles: computeTokenShingles(text, options),
    });
  }

  const order = items.map((item, index) => ({ item, index }));
  if (keepPolicy === "highest_score") {
    order.sort((a, b) => {
      const scoreA = typeof a.item.score === "number" && Number.isFinite(a.item.score) ? a.item.score : 0;
      const scoreB = typeof b.item.score === "number" && Number.isFinite(b.item.score) ? b.item.score : 0;
      if (scoreB !== scoreA) return scoreB - scoreA;
      return a.index - b.index;
    });
  }

  const keptPairs: Array<{ index: number; item: T }> = [];
  const duplicates: FeedDuplicateMatch<T>[] = [];
  const canonicalUrls: Record<number, string> = {};
  const byReason = {
    canonicalUrl: 0,
    exactText: 0,
    nearDuplicate: 0,
  };

  for (const { item, index } of order) {
    const canonicalUrl = item.url ? canonicalizeFeedUrl(item.url, options) : "";
    canonicalUrls[index] = canonicalUrl;

    const text = getItemText(item);
    const tokens = tokenizeFeedText(text, options);
    const exactKey = tokens.join(" ");
    const shingles = computeTokenShingles(text, options);

    if (canonicalUrl && seenUrls.has(canonicalUrl)) {
      const match = seenUrls.get(canonicalUrl)!;
      byReason.canonicalUrl += 1;
      duplicates.push({
        item,
        index,
        duplicateOfId: match.id,
        duplicateOfIndex: match.index,
        duplicateOfExisting: match.existing,
        reason: "canonical_url",
        similarity: 1,
        canonicalUrl,
      });
      continue;
    }

    if (exactKey && seenTexts.has(exactKey)) {
      const match = seenTexts.get(exactKey)!;
      byReason.exactText += 1;
      duplicates.push({
        item,
        index,
        duplicateOfId: match.id,
        duplicateOfIndex: match.index,
        duplicateOfExisting: match.existing,
        reason: "exact_text",
        similarity: 1,
        canonicalUrl,
      });
      continue;
    }

    let bestMatch: IndexedItem | null = null;
    let bestSim = 0;
    if (shingles.length > 0) {
      for (const candidate of indexedPool) {
        const sim = computeShingleJaccard(shingles, candidate.shingles);
        if (sim >= threshold && sim > bestSim) {
          bestSim = sim;
          bestMatch = candidate;
        }
      }
    }

    if (bestMatch) {
      byReason.nearDuplicate += 1;
      duplicates.push({
        item,
        index,
        duplicateOfId: bestMatch.id,
        duplicateOfIndex: bestMatch.index,
        duplicateOfExisting: bestMatch.existing,
        reason: "near_duplicate",
        similarity: bestSim,
        canonicalUrl,
      });
      continue;
    }

    const entry: IndexedItem = {
      id: typeof item.id === "string" && item.id.trim() ? item.id.trim() : null,
      index,
      existing: false,
      canonicalUrl,
      exactKey,
      shingles,
    };
    registerIndexed(entry);
    keptPairs.push({ index, item });
  }

  keptPairs.sort((a, b) => a.index - b.index);
  duplicates.sort((a, b) => a.index - b.index);

  return {
    kept: keptPairs.map((p) => p.item),
    duplicates,
    canonicalUrls,
    stats: {
      inputCount: items.length,
      keptCount: keptPairs.length,
      duplicateCount: duplicates.length,
      byReason,
    },
  };
}

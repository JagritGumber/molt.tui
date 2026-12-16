// Deterministic thread splitter and post formatter for X, Moltbook, Bluesky, and LinkedIn.
// Cross-runtime parity with agents/core/thread_formatter.py.
// Splits long drafts into bounded posts respecting manual breaks, paragraphs, sentence and
// word boundaries, Unicode code points, X 23-character URL weighting, and optional numbering.

export type ThreadNumberingMode = "none" | "prefix" | "suffix";
export type ThreadNumberingStyle = "slash" | "parens" | "brackets";

export interface WeightedLengthOptions {
  urlWeighting?: boolean;
  urlWeightedLength?: number;
}

export interface UrlSpan {
  url: string;
  start: number;
  end: number;
}

export interface WeightedLengthResult {
  weightedLength: number;
  rawLength: number;
  urlCount: number;
  urls: string[];
}

export interface ThreadFormatOptions {
  platform?: string;
  maxChars?: number;
  urlWeighting?: boolean;
  urlWeightedLength?: number;
  numbering?: ThreadNumberingMode;
  numberingStyle?: ThreadNumberingStyle;
  numberSinglePost?: boolean;
  respectManualBreaks?: boolean;
  splitOnParagraphs?: boolean;
  preserveLineBreaks?: boolean;
  maxPosts?: number;
}

export interface ThreadPost {
  index: number;
  total: number;
  text: string;
  body: string;
  numberingLabel: string | null;
  weightedLength: number;
  rawLength: number;
  urlCount: number;
  urls: string[];
  remainingChars: number;
}

export interface ThreadFormatResult {
  platform: string;
  maxChars: number;
  urlWeighting: boolean;
  urlWeightedLength: number;
  numbering: ThreadNumberingMode;
  totalPosts: number;
  totalWeightedLength: number;
  totalRawLength: number;
  totalUrls: number;
  truncated: boolean;
  warnings: string[];
  posts: ThreadPost[];
}

export interface SinglePostFormatOptions {
  platform?: string;
  maxChars?: number;
  urlWeighting?: boolean;
  urlWeightedLength?: number;
  ellipsis?: string;
  preserveLineBreaks?: boolean;
}

export interface SinglePostFormatResult {
  platform: string;
  maxChars: number;
  text: string;
  weightedLength: number;
  rawLength: number;
  urlCount: number;
  urls: string[];
  remainingChars: number;
  truncated: boolean;
}

export interface ThreadValidationResult {
  valid: boolean;
  errors: string[];
}

export const THREAD_PLATFORM_LIMITS: Readonly<Record<string, number>> = {
  x: 280,
  twitter: 280,
  bluesky: 300,
  moltbook: 500,
  linkedin: 3000,
  default: 280,
};

export const X_URL_WEIGHTED_LENGTH = 23;

const URL_CANDIDATE_RE = /https?:\/\/\S+/g;
const TRAILING_PUNCT_RE = /[.,;:!?"'\]>}]+$/;
const MANUAL_BREAK_LINE_RE = /^\s*(?:---+|\/\/\/+)\s*$/;
const CONTROL_CHARS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

const KNOWN_ABBREVIATIONS = new Set<string>([
  "dr.",
  "mr.",
  "mrs.",
  "ms.",
  "prof.",
  "sr.",
  "jr.",
  "vs.",
  "etc.",
  "e.g.",
  "i.e.",
  "fig.",
  "no.",
  "st.",
]);

export function codePointLength(text: string): number {
  return Array.from(text).length;
}

export function resolveThreadPlatformLimit(platform?: string, maxChars?: number): {
  platform: string;
  maxChars: number;
  defaultUrlWeighting: boolean;
} {
  const normalized = (platform ?? "x").trim().toLowerCase() || "x";
  const defaultLimit = THREAD_PLATFORM_LIMITS[normalized] ?? THREAD_PLATFORM_LIMITS.default!;
  const resolvedLimit =
    typeof maxChars === "number" && Number.isFinite(maxChars) && maxChars >= 1
      ? Math.floor(maxChars)
      : defaultLimit;
  const defaultUrlWeighting = normalized === "x" || normalized === "twitter";
  return {
    platform: normalized,
    maxChars: resolvedLimit,
    defaultUrlWeighting,
  };
}

function trimUrlTrailingPunctuation(raw: string): string {
  let url = raw;
  while (url.length > 0) {
    if (TRAILING_PUNCT_RE.test(url)) {
      url = url.replace(TRAILING_PUNCT_RE, "");
      continue;
    }
    if (url.endsWith(")")) {
      const openCount = (url.match(/\(/g) ?? []).length;
      const closeCount = (url.match(/\)/g) ?? []).length;
      if (closeCount > openCount) {
        url = url.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return url;
}

export function extractUrlSpans(text: string): UrlSpan[] {
  const spans: UrlSpan[] = [];
  URL_CANDIDATE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = URL_CANDIDATE_RE.exec(text)) !== null) {
    const raw = match[0];
    const trimmed = trimUrlTrailingPunctuation(raw);
    if (trimmed === "http://" || trimmed === "https://" || trimmed.length <= 8) {
      continue;
    }
    spans.push({
      url: trimmed,
      start: match.index,
      end: match.index + trimmed.length,
    });
  }
  return spans;
}

export function extractUrls(text: string): string[] {
  return extractUrlSpans(text).map((s) => s.url);
}

export function measureWeightedLength(
  text: string,
  options: WeightedLengthOptions = {},
): WeightedLengthResult {
  const urlWeighting = options.urlWeighting ?? true;
  const urlWeightedLength =
    typeof options.urlWeightedLength === "number" &&
    Number.isFinite(options.urlWeightedLength) &&
    options.urlWeightedLength >= 0
      ? Math.floor(options.urlWeightedLength)
      : X_URL_WEIGHTED_LENGTH;

  const rawLength = codePointLength(text);
  const spans = extractUrlSpans(text);
  const urls = spans.map((s) => s.url);

  if (!urlWeighting || spans.length === 0) {
    return {
      weightedLength: rawLength,
      rawLength,
      urlCount: urls.length,
      urls,
    };
  }

  let weighted = rawLength;
  for (const span of spans) {
    weighted = weighted - codePointLength(span.url) + urlWeightedLength;
  }

  return {
    weightedLength: Math.max(0, weighted),
    rawLength,
    urlCount: urls.length,
    urls,
  };
}

export function normalizeDraftText(
  text: string,
  options: { preserveLineBreaks?: boolean } = {},
): string {
  const preserveLineBreaks = options.preserveLineBreaks ?? true;
  const cleaned = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(CONTROL_CHARS_RE, "");

  if (!preserveLineBreaks) {
    return cleaned.replace(/\s+/g, " ").trim();
  }

  const lines = cleaned.split("\n").map((line) => line.replace(/\t/g, " ").replace(/ {2,}/g, " ").trim());
  const collapsed: string[] = [];
  let blankRun = 0;

  for (const line of lines) {
    if (line.length === 0) {
      blankRun += 1;
      if (collapsed.length > 0 && blankRun === 1) {
        collapsed.push("");
      }
    } else {
      blankRun = 0;
      collapsed.push(line);
    }
  }

  while (collapsed.length > 0 && collapsed[collapsed.length - 1] === "") {
    collapsed.pop();
  }

  return collapsed.join("\n");
}

export function formatNumberLabel(
  index: number,
  total: number,
  style: ThreadNumberingStyle = "slash",
): string {
  const core = `${index}/${total}`;
  if (style === "parens") return `(${core})`;
  if (style === "brackets") return `[${core}]`;
  return core;
}

export function applyPostNumbering(
  body: string,
  index: number,
  total: number,
  mode: ThreadNumberingMode,
  style: ThreadNumberingStyle = "slash",
): { text: string; label: string | null } {
  if (mode === "none") {
    return { text: body, label: null };
  }
  const label = formatNumberLabel(index, total, style);
  if (!body) {
    return { text: label, label };
  }
  if (mode === "prefix") {
    return { text: `${label} ${body}`, label };
  }
  return { text: `${body} ${label}`, label };
}

function isIndexInsideSpans(index: number, spans: readonly UrlSpan[]): boolean {
  for (const span of spans) {
    if (index >= span.start && index < span.end) {
      return true;
    }
  }
  return false;
}

export function splitIntoSentences(text: string): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];

  const spans = extractUrlSpans(trimmed);
  const sentences: string[] = [];
  let start = 0;
  let i = 0;

  while (i < trimmed.length) {
    const ch = trimmed[i]!;
    if ((ch === "." || ch === "!" || ch === "?") && !isIndexInsideSpans(i, spans)) {
      let endPunct = i;
      // Consume repeated terminal punctuation like "..." or "?!"
      while (
        endPunct + 1 < trimmed.length &&
        (trimmed[endPunct + 1] === "." ||
          trimmed[endPunct + 1] === "!" ||
          trimmed[endPunct + 1] === "?")
      ) {
        endPunct += 1;
      }
      // Consume optional closing quote or bracket right after punctuation
      let endToken = endPunct;
      while (
        endToken + 1 < trimmed.length &&
        (trimmed[endToken + 1] === '"' ||
          trimmed[endToken + 1] === "'" ||
          trimmed[endToken + 1] === ")" ||
          trimmed[endToken + 1] === "]")
      ) {
        endToken += 1;
      }

      const nextIdx = endToken + 1;
      if (nextIdx < trimmed.length && /\s/.test(trimmed[nextIdx]!)) {
        // Check whether the word ending at endPunct is a known abbreviation
        let wordStart = i;
        while (wordStart > start && !/\s/.test(trimmed[wordStart - 1]!)) {
          wordStart -= 1;
        }
        const rawWord = trimmed.slice(wordStart, endPunct + 1).toLowerCase();
        const cleanedWord = rawWord.replace(/^["'(\[]+/, "");
        const isAbbrev = KNOWN_ABBREVIATIONS.has(cleanedWord);

        if (!isAbbrev) {
          const piece = trimmed.slice(start, endToken + 1).trim();
          if (piece) sentences.push(piece);
          let wsEnd = nextIdx;
          while (wsEnd < trimmed.length && /\s/.test(trimmed[wsEnd]!)) {
            wsEnd += 1;
          }
          start = wsEnd;
          i = wsEnd;
          continue;
        }
      }
      i = endToken + 1;
      continue;
    }
    i += 1;
  }

  const tail = trimmed.slice(start).trim();
  if (tail) sentences.push(tail);
  return sentences;
}

function hardSplitToken(token: string, budget: number, weightOpts: WeightedLengthOptions): string[] {
  const safeBudget = Math.max(1, budget);
  if (measureWeightedLength(token, weightOpts).weightedLength <= safeBudget) {
    return [token];
  }

  const chars = Array.from(token);
  const parts: string[] = [];
  let offset = 0;

  while (offset < chars.length) {
    let take = Math.min(safeBudget, chars.length - offset);
    let candidate = chars.slice(offset, offset + take).join("");
    while (take > 1 && measureWeightedLength(candidate, weightOpts).weightedLength > safeBudget) {
      take -= 1;
      candidate = chars.slice(offset, offset + take).join("");
    }
    parts.push(candidate);
    offset += take;
  }

  return parts;
}

function splitManualSections(text: string, respectManualBreaks: boolean): string[] {
  if (!respectManualBreaks) {
    return [text];
  }

  const lines = text.split("\n");
  const sections: string[] = [];
  let current: string[] = [];

  for (const line of lines) {
    if (MANUAL_BREAK_LINE_RE.test(line)) {
      const joined = current.join("\n").trim();
      if (joined) sections.push(joined);
      current = [];
    } else {
      current.push(line);
    }
  }

  const tail = current.join("\n").trim();
  if (tail) sections.push(tail);
  return sections;
}

interface PackOptions {
  budgetForPostIndex: (oneBasedIndex: number) => number;
  weightOpts: WeightedLengthOptions;
  respectManualBreaks: boolean;
  splitOnParagraphs: boolean;
}

function splitSectionsIntoBodies(sections: readonly string[], opts: PackOptions): string[] {
  const posts: string[] = [];
  let current = "";

  const currentBudget = (): number => opts.budgetForPostIndex(posts.length + 1);
  const fits = (text: string, budget: number): boolean =>
    measureWeightedLength(text, opts.weightOpts).weightedLength <= budget;

  const flush = (): void => {
    const trimmed = current.trim();
    if (trimmed) {
      posts.push(trimmed);
    }
    current = "";
  };

  const appendWords = (text: string, joinSep: string): void => {
    const words = text.split(/\s+/).filter((w) => w.length > 0);
    let isFirstWordOfUnit = true;

    for (const word of words) {
      const sep = isFirstWordOfUnit ? joinSep : " ";
      const candidate = current ? `${current}${sep}${word}` : word;
      if (fits(candidate, currentBudget())) {
        current = candidate;
        isFirstWordOfUnit = false;
        continue;
      }

      if (current) {
        flush();
      }

      const freshBudget = currentBudget();
      if (fits(word, freshBudget)) {
        current = word;
        isFirstWordOfUnit = false;
        continue;
      }

      // Single token exceeds fresh post budget: hard-split by Unicode code points.
      const pieces = hardSplitToken(word, freshBudget, opts.weightOpts);
      for (let p = 0; p < pieces.length; p++) {
        const piece = pieces[p]!;
        if (p < pieces.length - 1) {
          posts.push(piece);
        } else {
          current = piece;
        }
      }
      isFirstWordOfUnit = false;
    }
  };

  const appendSentence = (sentence: string, joinSep: string): void => {
    const candidate = current ? `${current}${joinSep}${sentence}` : sentence;
    if (fits(candidate, currentBudget())) {
      current = candidate;
      return;
    }

    if (current) {
      flush();
      if (fits(sentence, currentBudget())) {
        current = sentence;
        return;
      }
    }

    appendWords(sentence, " ");
  };

  const appendParagraph = (paragraph: string): void => {
    const joinSep = current ? "\n\n" : "";
    if (!opts.splitOnParagraphs) {
      const candidate = current ? `${current}${joinSep}${paragraph}` : paragraph;
      if (fits(candidate, currentBudget())) {
        current = candidate;
        return;
      }
    } else if (current) {
      flush();
      if (fits(paragraph, currentBudget())) {
        current = paragraph;
        return;
      }
    }

    if (current && fits(paragraph, opts.budgetForPostIndex(posts.length + 2))) {
      flush();
      current = paragraph;
      return;
    }

    const sentences = splitIntoSentences(paragraph);
    for (let s = 0; s < sentences.length; s++) {
      const sentence = sentences[s]!;
      const sep = s === 0 && current ? "\n\n" : " ";
      appendSentence(sentence, sep);
    }
  };

  for (let secIdx = 0; secIdx < sections.length; secIdx++) {
    if (secIdx > 0 && current) {
      flush();
    }
    const section = sections[secIdx]!;
    const paragraphs = section
      .split(/\n{2,}/)
      .map((p) => p.trim())
      .filter((p) => p.length > 0);

    for (const para of paragraphs) {
      appendParagraph(para);
    }
  }

  flush();
  return posts;
}

export function splitIntoThread(
  draft: string,
  options: ThreadFormatOptions = {},
): ThreadFormatResult {
  const { platform, maxChars, defaultUrlWeighting } = resolveThreadPlatformLimit(
    options.platform,
    options.maxChars,
  );
  const urlWeighting = options.urlWeighting ?? defaultUrlWeighting;
  const urlWeightedLength =
    typeof options.urlWeightedLength === "number" &&
    Number.isFinite(options.urlWeightedLength) &&
    options.urlWeightedLength >= 0
      ? Math.floor(options.urlWeightedLength)
      : X_URL_WEIGHTED_LENGTH;
  const numbering: ThreadNumberingMode = options.numbering ?? "none";
  const numberingStyle: ThreadNumberingStyle = options.numberingStyle ?? "slash";
  const numberSinglePost = options.numberSinglePost ?? false;
  const respectManualBreaks = options.respectManualBreaks ?? true;
  const splitOnParagraphs = options.splitOnParagraphs ?? false;
  const preserveLineBreaks = options.preserveLineBreaks ?? true;
  const maxPosts =
    typeof options.maxPosts === "number" && Number.isFinite(options.maxPosts) && options.maxPosts >= 1
      ? Math.floor(options.maxPosts)
      : undefined;

  const weightOpts: WeightedLengthOptions = { urlWeighting, urlWeightedLength };
  const normalized = normalizeDraftText(draft, { preserveLineBreaks });

  if (!normalized) {
    return {
      platform,
      maxChars,
      urlWeighting,
      urlWeightedLength,
      numbering,
      totalPosts: 0,
      totalWeightedLength: 0,
      totalRawLength: 0,
      totalUrls: 0,
      truncated: false,
      warnings: ["Empty draft produced 0 posts."],
      posts: [],
    };
  }

  const sections = splitManualSections(normalized, respectManualBreaks);
  const warnings: string[] = [];

  // Fast path: single section fits in a single post.
  const canBeSinglePost = sections.length === 1 && (!splitOnParagraphs || !sections[0]!.includes("\n\n"));
  if (canBeSinglePost) {
    const singleBody = sections[0]!;
    const shouldNumber = numbering !== "none" && numberSinglePost;
    const { text: singleText, label } = shouldNumber
      ? applyPostNumbering(singleBody, 1, 1, numbering, numberingStyle)
      : { text: singleBody, label: null };
    const m = measureWeightedLength(singleText, weightOpts);
    if (m.weightedLength <= maxChars) {
      const post: ThreadPost = {
        index: 1,
        total: 1,
        text: singleText,
        body: singleBody,
        numberingLabel: label,
        weightedLength: m.weightedLength,
        rawLength: m.rawLength,
        urlCount: m.urlCount,
        urls: m.urls,
        remainingChars: Math.max(0, maxChars - m.weightedLength),
      };
      return {
        platform,
        maxChars,
        urlWeighting,
        urlWeightedLength,
        numbering,
        totalPosts: 1,
        totalWeightedLength: m.weightedLength,
        totalRawLength: m.rawLength,
        totalUrls: m.urlCount,
        truncated: false,
        warnings,
        posts: [post],
      };
    }
  }

  // Multi-post splitting with fixed-point convergence for numbering label width.
  let bodies: string[] = [];
  if (numbering === "none") {
    bodies = splitSectionsIntoBodies(sections, {
      budgetForPostIndex: () => maxChars,
      weightOpts,
      respectManualBreaks,
      splitOnParagraphs,
    });
  } else {
    const totalWeight = measureWeightedLength(normalized, weightOpts).weightedLength;
    let estimatedTotal = Math.max(2, Math.ceil(totalWeight / Math.max(1, maxChars - 6)));
    let maxSeenTotal = estimatedTotal;

    for (let iter = 0; iter < 6; iter++) {
      const targetTotal = estimatedTotal;
      bodies = splitSectionsIntoBodies(sections, {
        budgetForPostIndex: (idx) => {
          const label = formatNumberLabel(idx, targetTotal, numberingStyle);
          const overhead = codePointLength(label) + 1;
          return Math.max(1, maxChars - overhead);
        },
        weightOpts,
        respectManualBreaks,
        splitOnParagraphs,
      });

      const actualTotal = bodies.length;
      const shouldNumberActual = actualTotal > 1 || numberSinglePost;
      let allFit = true;
      for (let i = 0; i < bodies.length; i++) {
        const { text } = shouldNumberActual
          ? applyPostNumbering(bodies[i]!, i + 1, actualTotal, numbering, numberingStyle)
          : { text: bodies[i]! };
        if (measureWeightedLength(text, weightOpts).weightedLength > maxChars) {
          allFit = false;
          break;
        }
      }

      if (allFit && String(actualTotal).length === String(targetTotal).length) {
        break;
      }

      maxSeenTotal = Math.max(maxSeenTotal, actualTotal);
      if (actualTotal === targetTotal && allFit) {
        break;
      }
      // If count oscillates across a digit boundary (e.g. 9 <-> 10), lock to the larger bound.
      estimatedTotal = iter >= 3 ? maxSeenTotal : Math.max(actualTotal, 2);
    }
  }

  let truncated = false;
  if (maxPosts !== undefined && bodies.length > maxPosts) {
    warnings.push(`Truncated thread from ${bodies.length} posts to maxPosts=${maxPosts}.`);
    bodies = bodies.slice(0, maxPosts);
    truncated = true;
  }

  const total = bodies.length;
  const applyNumbers = numbering !== "none" && (total > 1 || numberSinglePost);
  const posts: ThreadPost[] = [];
  let totalWeightedLength = 0;
  let totalRawLength = 0;
  let totalUrls = 0;

  for (let i = 0; i < total; i++) {
    const body = bodies[i]!;
    const { text, label } = applyNumbers
      ? applyPostNumbering(body, i + 1, total, numbering, numberingStyle)
      : { text: body, label: null };
    const m = measureWeightedLength(text, weightOpts);
    totalWeightedLength += m.weightedLength;
    totalRawLength += m.rawLength;
    totalUrls += m.urlCount;

    posts.push({
      index: i + 1,
      total,
      text,
      body,
      numberingLabel: label,
      weightedLength: m.weightedLength,
      rawLength: m.rawLength,
      urlCount: m.urlCount,
      urls: m.urls,
      remainingChars: Math.max(0, maxChars - m.weightedLength),
    });
  }

  return {
    platform,
    maxChars,
    urlWeighting,
    urlWeightedLength,
    numbering,
    totalPosts: posts.length,
    totalWeightedLength,
    totalRawLength,
    totalUrls,
    truncated,
    warnings,
    posts,
  };
}

export function formatSinglePost(
  draft: string,
  options: SinglePostFormatOptions = {},
): SinglePostFormatResult {
  const { platform, maxChars, defaultUrlWeighting } = resolveThreadPlatformLimit(
    options.platform,
    options.maxChars,
  );
  const urlWeighting = options.urlWeighting ?? defaultUrlWeighting;
  const urlWeightedLength =
    typeof options.urlWeightedLength === "number" &&
    Number.isFinite(options.urlWeightedLength) &&
    options.urlWeightedLength >= 0
      ? Math.floor(options.urlWeightedLength)
      : X_URL_WEIGHTED_LENGTH;
  const ellipsis = options.ellipsis ?? "...";
  const preserveLineBreaks = options.preserveLineBreaks ?? true;
  const weightOpts: WeightedLengthOptions = { urlWeighting, urlWeightedLength };

  const normalized = normalizeDraftText(draft, { preserveLineBreaks });
  const initialMeasure = measureWeightedLength(normalized, weightOpts);

  if (initialMeasure.weightedLength <= maxChars) {
    return {
      platform,
      maxChars,
      text: normalized,
      weightedLength: initialMeasure.weightedLength,
      rawLength: initialMeasure.rawLength,
      urlCount: initialMeasure.urlCount,
      urls: initialMeasure.urls,
      remainingChars: Math.max(0, maxChars - initialMeasure.weightedLength),
      truncated: false,
    };
  }

  const ellipsisLen = codePointLength(ellipsis);
  const targetBudget = Math.max(0, maxChars - ellipsisLen);

  if (targetBudget === 0) {
    const trimmedEllipsis = Array.from(ellipsis).slice(0, maxChars).join("");
    const m = measureWeightedLength(trimmedEllipsis, weightOpts);
    return {
      platform,
      maxChars,
      text: trimmedEllipsis,
      weightedLength: m.weightedLength,
      rawLength: m.rawLength,
      urlCount: m.urlCount,
      urls: m.urls,
      remainingChars: Math.max(0, maxChars - m.weightedLength),
      truncated: true,
    };
  }

  // Prefer word-boundary truncation first, falling back to code-point truncation.
  const words = normalized.split(/\s+/).filter((w) => w.length > 0);
  let acc = "";
  for (const word of words) {
    const candidate = acc ? `${acc} ${word}` : word;
    if (measureWeightedLength(candidate, weightOpts).weightedLength <= targetBudget) {
      acc = candidate;
    } else {
      break;
    }
  }

  let body = acc;
  if (!body) {
    const pieces = hardSplitToken(normalized, targetBudget, weightOpts);
    body = pieces[0] ?? "";
  }

  const finalText = `${body.trimEnd()}${ellipsis}`;
  const finalMeasure = measureWeightedLength(finalText, weightOpts);
  return {
    platform,
    maxChars,
    text: finalText,
    weightedLength: finalMeasure.weightedLength,
    rawLength: finalMeasure.rawLength,
    urlCount: finalMeasure.urlCount,
    urls: finalMeasure.urls,
    remainingChars: Math.max(0, maxChars - finalMeasure.weightedLength),
    truncated: true,
  };
}

export function validateThread(
  posts: readonly (string | ThreadPost)[],
  options: { platform?: string; maxChars?: number; urlWeighting?: boolean; urlWeightedLength?: number } = {},
): ThreadValidationResult {
  const { maxChars, defaultUrlWeighting } = resolveThreadPlatformLimit(
    options.platform,
    options.maxChars,
  );
  const urlWeighting = options.urlWeighting ?? defaultUrlWeighting;
  const urlWeightedLength = options.urlWeightedLength ?? X_URL_WEIGHTED_LENGTH;
  const errors: string[] = [];

  if (posts.length === 0) {
    errors.push("Thread contains 0 posts.");
  }

  for (let i = 0; i < posts.length; i++) {
    const entry = posts[i]!;
    const text = typeof entry === "string" ? entry : entry.text;
    if (!text.trim()) {
      errors.push(`Post ${i + 1} is empty.`);
      continue;
    }
    const m = measureWeightedLength(text, { urlWeighting, urlWeightedLength });
    if (m.weightedLength > maxChars) {
      errors.push(
        `Post ${i + 1} exceeds limit (${m.weightedLength}/${maxChars} weighted chars).`,
      );
    }
  }

  return { valid: errors.length === 0, errors };
}

export function formatThreadPreview(result: ThreadFormatResult): string {
  const lines: string[] = [
    `Thread (${result.platform}, max ${result.maxChars} chars, ${result.totalPosts} posts, urlWeighting=${result.urlWeighting})`,
  ];

  for (const post of result.posts) {
    lines.push(`[${post.index}/${post.total}] (${post.weightedLength}/${result.maxChars}) ${post.text}`);
  }

  for (const warning of result.warnings) {
    lines.push(`Warning: ${warning}`);
  }

  return lines.join("\n");
}

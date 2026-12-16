// Deterministic text entity extractor: URLs, @mentions, and #hashtags with exact spans,
// clean trailing-punctuation stripping, and domain policy filtering.
// Cross-runtime parity with agents/core/entities.py.

export type EntityKind = "url" | "mention" | "hashtag";

export type DomainBlockReason =
  | "scheme_not_allowed"
  | "ip_literal_blocked"
  | "denylisted"
  | "not_in_allowlist";

export interface DomainPolicy {
  allowlist?: readonly string[];
  denylist?: readonly string[];
  allowSubdomains?: boolean;
  blockIpLiterals?: boolean;
  allowedSchemes?: readonly string[];
}

export interface DomainPolicyDecision {
  allowed: boolean;
  domain: string;
  scheme: string;
  reason: DomainBlockReason | null;
  matchedRule: string | null;
}

export interface UrlEntity {
  kind: "url";
  raw: string;
  normalized: string;
  start: number;
  end: number;
  scheme: string;
  domain: string;
  allowed: boolean;
  blockedReason: DomainBlockReason | null;
  matchedRule: string | null;
}

export interface MentionEntity {
  kind: "mention";
  raw: string;
  handle: string;
  normalized: string;
  start: number;
  end: number;
}

export interface HashtagEntity {
  kind: "hashtag";
  raw: string;
  tag: string;
  normalized: string;
  start: number;
  end: number;
}

export type TextEntity = UrlEntity | MentionEntity | HashtagEntity;

export interface ExtractEntitiesOptions {
  domainPolicy?: DomainPolicy;
  includeBareWww?: boolean;
  allowNumericHashtags?: boolean;
  maxHandleLength?: number;
  maxHashtagLength?: number;
}

export interface EntityExtractionResult {
  urls: UrlEntity[];
  allowedUrls: UrlEntity[];
  blockedUrls: UrlEntity[];
  mentions: MentionEntity[];
  hashtags: HashtagEntity[];
  entities: TextEntity[];
  uniqueDomains: string[];
  uniqueAllowedDomains: string[];
  uniqueMentions: string[];
  uniqueHashtags: string[];
}

const TRAILING_PUNCT_CHARS = new Set([
  ".",
  ",",
  ";",
  ":",
  "!",
  "?",
  "'",
  '"',
  "`",
  "\u2026",
  "\u2019",
  "\u201d",
  ">",
  "\u00bb",
]);

const CLOSING_TO_OPENING: Readonly<Record<string, string>> = {
  ")": "(",
  "]": "[",
  "}": "{",
};

const URL_CANDIDATE_RE = /(?:https?:\/\/|www\.)[^\s<>"]+/gi;
const MENTION_CANDIDATE_RE = /@([A-Za-z0-9_]+)/g;
const HASHTAG_CANDIDATE_RE = /#([A-Za-z0-9_]+)/g;
const HAS_ASCII_LETTER_RE = /[A-Za-z]/;
const IPV4_RE = /^(?:\d{1,3}\.){3}\d{1,3}$/;
const PRECEDING_MENTION_BLOCK_RE = /[A-Za-z0-9_.+-@]/;
const PRECEDING_HASHTAG_BLOCK_RE = /[A-Za-z0-9_&#]/;
const PRECEDING_WWW_BLOCK_RE = /[A-Za-z0-9_./@]/;

const KIND_ORDER: Readonly<Record<EntityKind, number>> = {
  url: 0,
  mention: 1,
  hashtag: 2,
};

function countChar(text: string, target: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === target) count += 1;
  }
  return count;
}

/**
 * Strip trailing sentence punctuation and unmatched closing brackets from a raw URL token
 * while preserving balanced parentheses/brackets (such as Wikipedia URLs).
 */
export function stripTrailingUrlPunctuation(raw: string): string {
  let result = raw;
  while (result.length > 0) {
    const last = result[result.length - 1]!;
    if (TRAILING_PUNCT_CHARS.has(last)) {
      result = result.slice(0, -1);
      continue;
    }
    const opener = CLOSING_TO_OPENING[last];
    if (opener !== undefined) {
      if (countChar(result, last) > countChar(result, opener)) {
        result = result.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return result;
}

export function normalizeDomainRule(rule: string): string {
  let cleaned = rule.trim().toLowerCase();
  if (cleaned.startsWith("*.")) {
    cleaned = cleaned.slice(2);
  }
  while (cleaned.startsWith(".")) {
    cleaned = cleaned.slice(1);
  }
  while (cleaned.endsWith(".")) {
    cleaned = cleaned.slice(0, -1);
  }
  return cleaned;
}

function isIpLiteral(hostname: string): boolean {
  if (!hostname) return false;
  if (hostname.includes(":")) return true; // IPv6 literal
  if (!IPV4_RE.test(hostname)) return false;
  const parts = hostname.split(".");
  return parts.every((part) => {
    const num = Number(part);
    return Number.isInteger(num) && num >= 0 && num <= 255;
  });
}

function domainMatchesRule(domain: string, rule: string, allowSubdomains: boolean): boolean {
  if (!domain || !rule) return false;
  if (domain === rule) return true;
  if (!allowSubdomains) return false;
  return domain.endsWith(`.${rule}`);
}

function parseUrlParts(raw: string): { scheme: string; domain: string; normalized: string } | null {
  const withScheme = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    return null;
  }

  const scheme = parsed.protocol.replace(/:$/, "").toLowerCase();
  let domain = parsed.hostname.toLowerCase();
  if (domain.startsWith("[") && domain.endsWith("]")) {
    domain = domain.slice(1, -1);
  }
  while (domain.endsWith(".")) {
    domain = domain.slice(0, -1);
  }
  if (!domain || (!domain.includes(".") && !domain.includes(":") && domain !== "localhost")) {
    return null;
  }

  // Canonicalize scheme + lowercase host while preserving original path/query/hash casing.
  const schemeEnd = withScheme.indexOf("://");
  const rest = withScheme.slice(schemeEnd + 3);
  const slashIdx = rest.search(/[/?#]/);
  const authority = slashIdx === -1 ? rest : rest.slice(0, slashIdx);
  const suffix = slashIdx === -1 ? "" : rest.slice(slashIdx);
  const normalized = `${scheme}://${authority.toLowerCase()}${suffix}`;

  return { scheme, domain, normalized };
}

export function evaluateDomainPolicy(
  urlOrDomain: string,
  policy: DomainPolicy = {},
): DomainPolicyDecision {
  const trimmed = urlOrDomain.trim();
  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed);
  let scheme = "https";
  let domain = "";

  if (hasScheme) {
    try {
      const parsed = new URL(trimmed);
      scheme = parsed.protocol.replace(/:$/, "").toLowerCase();
      domain = parsed.hostname.toLowerCase();
      if (domain.startsWith("[") && domain.endsWith("]")) {
        domain = domain.slice(1, -1);
      }
      domain = normalizeDomainRule(domain);
    } catch {
      domain = "";
    }
  } else {
    const slashIdx = trimmed.search(/[/?#]/);
    const hostPort = (slashIdx === -1 ? trimmed : trimmed.slice(0, slashIdx)).trim();
    const withoutPort = hostPort.startsWith("[")
      ? hostPort.replace(/^\[([^\]]+)\](?::\d+)?$/, "$1")
      : hostPort.replace(/:\d+$/, "");
    domain = normalizeDomainRule(withoutPort);
  }

  const allowedSchemes = (policy.allowedSchemes ?? ["http", "https"]).map((s) =>
    s.trim().toLowerCase(),
  );
  if (allowedSchemes.length > 0 && !allowedSchemes.includes(scheme)) {
    return {
      allowed: false,
      domain,
      scheme,
      reason: "scheme_not_allowed",
      matchedRule: scheme,
    };
  }

  if (policy.blockIpLiterals && isIpLiteral(domain)) {
    return {
      allowed: false,
      domain,
      scheme,
      reason: "ip_literal_blocked",
      matchedRule: domain,
    };
  }

  const allowSubdomains = policy.allowSubdomains !== false;
  const denyRules = (policy.denylist ?? [])
    .map(normalizeDomainRule)
    .filter((rule) => rule.length > 0);
  for (const rule of denyRules) {
    if (domainMatchesRule(domain, rule, allowSubdomains)) {
      return {
        allowed: false,
        domain,
        scheme,
        reason: "denylisted",
        matchedRule: rule,
      };
    }
  }

  const allowRules = (policy.allowlist ?? [])
    .map(normalizeDomainRule)
    .filter((rule) => rule.length > 0);
  if (allowRules.length > 0) {
    for (const rule of allowRules) {
      if (domainMatchesRule(domain, rule, allowSubdomains)) {
        return {
          allowed: true,
          domain,
          scheme,
          reason: null,
          matchedRule: rule,
        };
      }
    }
    return {
      allowed: false,
      domain,
      scheme,
      reason: "not_in_allowlist",
      matchedRule: null,
    };
  }

  return {
    allowed: true,
    domain,
    scheme,
    reason: null,
    matchedRule: null,
  };
}

function overlapsAny(start: number, end: number, spans: readonly { start: number; end: number }[]): boolean {
  for (const span of spans) {
    if (start < span.end && end > span.start) {
      return true;
    }
  }
  return false;
}

export function extractUrlEntities(
  text: string,
  options: Pick<ExtractEntitiesOptions, "domainPolicy" | "includeBareWww"> = {},
): UrlEntity[] {
  if (!text) return [];
  const includeBareWww = options.includeBareWww !== false;
  const policy = options.domainPolicy ?? {};
  const results: UrlEntity[] = [];

  URL_CANDIDATE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = URL_CANDIDATE_RE.exec(text)) !== null) {
    const candidate = match[0]!;
    const start = match.index;
    const isBareWww = /^www\./i.test(candidate);

    if (isBareWww) {
      if (!includeBareWww) continue;
      if (start > 0 && PRECEDING_WWW_BLOCK_RE.test(text[start - 1]!)) {
        continue;
      }
    }

    const cleaned = stripTrailingUrlPunctuation(candidate);
    if (!cleaned) continue;

    const parts = parseUrlParts(cleaned);
    if (!parts) continue;

    const decision = evaluateDomainPolicy(parts.normalized, policy);
    results.push({
      kind: "url",
      raw: cleaned,
      normalized: parts.normalized,
      start,
      end: start + cleaned.length,
      scheme: parts.scheme,
      domain: parts.domain,
      allowed: decision.allowed,
      blockedReason: decision.reason,
      matchedRule: decision.matchedRule,
    });
  }

  return results;
}

export function extractMentionEntities(
  text: string,
  options: {
    excludedSpans?: readonly { start: number; end: number }[];
    maxHandleLength?: number;
  } = {},
): MentionEntity[] {
  if (!text) return [];
  const excluded = options.excludedSpans ?? [];
  const maxLen = Math.max(1, Math.floor(options.maxHandleLength ?? 30));
  const results: MentionEntity[] = [];

  MENTION_CANDIDATE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MENTION_CANDIDATE_RE.exec(text)) !== null) {
    const raw = match[0]!;
    const handle = match[1]!;
    const start = match.index;
    const end = start + raw.length;

    if (handle.length > maxLen) continue;
    if (start > 0 && PRECEDING_MENTION_BLOCK_RE.test(text[start - 1]!)) continue;
    if (overlapsAny(start, end, excluded)) continue;

    results.push({
      kind: "mention",
      raw,
      handle,
      normalized: handle.toLowerCase(),
      start,
      end,
    });
  }

  return results;
}

export function extractHashtagEntities(
  text: string,
  options: {
    excludedSpans?: readonly { start: number; end: number }[];
    allowNumericHashtags?: boolean;
    maxHashtagLength?: number;
  } = {},
): HashtagEntity[] {
  if (!text) return [];
  const excluded = options.excludedSpans ?? [];
  const allowNumeric = options.allowNumericHashtags === true;
  const maxLen = Math.max(1, Math.floor(options.maxHashtagLength ?? 64));
  const results: HashtagEntity[] = [];

  HASHTAG_CANDIDATE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = HASHTAG_CANDIDATE_RE.exec(text)) !== null) {
    const raw = match[0]!;
    const tag = match[1]!;
    const start = match.index;
    const end = start + raw.length;

    if (tag.length > maxLen) continue;
    if (!allowNumeric && !HAS_ASCII_LETTER_RE.test(tag)) continue;
    if (start > 0 && PRECEDING_HASHTAG_BLOCK_RE.test(text[start - 1]!)) continue;
    if (overlapsAny(start, end, excluded)) continue;

    results.push({
      kind: "hashtag",
      raw,
      tag,
      normalized: tag.toLowerCase(),
      start,
      end,
    });
  }

  return results;
}

export function extractEntities(
  text: string,
  options: ExtractEntitiesOptions = {},
): EntityExtractionResult {
  const urls = extractUrlEntities(text, {
    domainPolicy: options.domainPolicy,
    includeBareWww: options.includeBareWww,
  });
  const urlSpans = urls.map((u) => ({ start: u.start, end: u.end }));

  const mentions = extractMentionEntities(text, {
    excludedSpans: urlSpans,
    maxHandleLength: options.maxHandleLength,
  });

  const excludedForHashtags = [
    ...urlSpans,
    ...mentions.map((m) => ({ start: m.start, end: m.end })),
  ];
  const hashtags = extractHashtagEntities(text, {
    excludedSpans: excludedForHashtags,
    allowNumericHashtags: options.allowNumericHashtags,
    maxHashtagLength: options.maxHashtagLength,
  });

  const allowedUrls = urls.filter((u) => u.allowed);
  const blockedUrls = urls.filter((u) => !u.allowed);

  const entities: TextEntity[] = [...urls, ...mentions, ...hashtags].sort((a, b) => {
    if (a.start !== b.start) return a.start - b.start;
    if (a.end !== b.end) return a.end - b.end;
    return KIND_ORDER[a.kind] - KIND_ORDER[b.kind];
  });

  const uniqueDomains = Array.from(new Set(urls.map((u) => u.domain))).sort();
  const uniqueAllowedDomains = Array.from(new Set(allowedUrls.map((u) => u.domain))).sort();
  const uniqueMentions = Array.from(new Set(mentions.map((m) => m.normalized))).sort();
  const uniqueHashtags = Array.from(new Set(hashtags.map((h) => h.normalized))).sort();

  return {
    urls,
    allowedUrls,
    blockedUrls,
    mentions,
    hashtags,
    entities,
    uniqueDomains,
    uniqueAllowedDomains,
    uniqueMentions,
    uniqueHashtags,
  };
}

export function redactBlockedUrls(
  text: string,
  policy: DomainPolicy,
  placeholder = "[BLOCKED_URL]",
  options: Pick<ExtractEntitiesOptions, "includeBareWww"> = {},
): { text: string; redactedCount: number; blockedUrls: UrlEntity[] } {
  const urls = extractUrlEntities(text, {
    domainPolicy: policy,
    includeBareWww: options.includeBareWww,
  });
  const blocked = urls.filter((u) => !u.allowed);
  if (blocked.length === 0) {
    return { text, redactedCount: 0, blockedUrls: [] };
  }

  let output = text;
  for (let i = blocked.length - 1; i >= 0; i--) {
    const entity = blocked[i]!;
    output = output.slice(0, entity.start) + placeholder + output.slice(entity.end);
  }
  return { text: output, redactedCount: blocked.length, blockedUrls: blocked };
}

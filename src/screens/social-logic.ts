// Pure logic, verification solver, rate limiter, and formatters for the Social screen

import { existsSync, readFileSync, renameSync, writeFileSync } from "fs";
import { join } from "path";
import type { MoltbookPost } from "../clients/moltbook.ts";
import { stripAnsi, style, termWidth } from "../tui/ansi.ts";
import { ensureDirs, getConfigDir } from "../utils/config.ts";

// ── Types ──

export type WithAuthor = { author?: { name?: string } | string; author_name?: string };

export type ActivityStatus = "ok" | "fail" | "pending";

export interface ActivityEntry {
  time: string;
  action: string;
  detail: string;
  status: ActivityStatus;
}

export interface AgentStats {
  postsCreated: number;
  commentsWritten: number;
  upvotesGiven: number;
  repliesSent: number;
  followsMade: number;
  karmaHistory: Array<{ time: string; karma: number }>;
}

export interface RateLimitState {
  date: string; // YYYY-MM-DD, resets daily counters
  commentCount: number;
  lastCommentMs: number;
  lastPostMs: number;
}

export interface RateLimits {
  commentCooldownMs: number;
  postCooldownMs: number;
  maxDailyComments: number;
}

export const RATE_LIMIT_DEFAULTS: RateLimits = {
  commentCooldownMs: 22_000, // 22s (2s margin over 20s Moltbook limit)
  postCooldownMs: 35 * 60 * 1000, // 35 min (5 min margin over 30 min limit)
  maxDailyComments: 45, // 5 under 50 Moltbook limit
};

export const ACTION_TAGS: Record<string, string> = {
  post: "P",
  reply: "R",
  comment: "C",
  upvote: "U",
  engage: "E",
  home: "H",
  agent: "A",
  verify: "V",
  feed: "F",
  posts: "P",
  learn: "L",
  follow: "F",
  sub: "S",
  dm: "D",
  profile: "B",
  stats: "X",
  tweet: "T",
};

// ── Verification Challenge Solver ──

// Longer compound words must run before shorter prefixes (e.g. forty/fourteen before four)
const FUZZY_NUMS: Array<[RegExp, string]> = [
  [/\bth\s*o\s*u\s*s\s*a\s*n\s*d\b/g, "thousand"],
  [/\bhu\s*n\s*d\s*r\s*e?\s*d\b/g, "hundred"],
  [/\bse\s*v\s*e?\s*n\s*t\s*e(?:\s*e)*\s*n\b/g, "seventeen"],
  [/\bthi\s*r\s*t\s*e(?:\s*e)*\s*n\b/g, "thirteen"],
  [/\bfo\s*u?\s*r\s*t\s*e(?:\s*e)*\s*n\b/g, "fourteen"],
  [/\bfi\s*f\s*t\s*e(?:\s*e)*\s*n\b/g, "fifteen"],
  [/\bsi\s*x\s*t\s*e(?:\s*e)*\s*n\b/g, "sixteen"],
  [/\bei\s*g?\s*h?\s*t\s*e(?:\s*e)*\s*n\b/g, "eighteen"],
  [/\bni\s*n\s*e?\s*t\s*e(?:\s*e)*\s*n\b/g, "nineteen"],
  [/\bse\s*v\s*e?\s*n\s*t\s*y+\b/g, "seventy"],
  [/\btw\s*e\s*n+\s*t\s*y+\b/g, "twenty"],
  [/\bth\s*i\s*r\s*t\s*y+\b/g, "thirty"],
  [/\bfo\s*r\s*t\s*y+\b/g, "forty"],
  [/\bfi\s*f\s*t\s*y+\b/g, "fifty"],
  [/\bsi\s*x\s*t\s*y+\b/g, "sixty"],
  [/\bei\s*g?\s*h?\s*t\s*y+\b/g, "eighty"],
  [/\bni\s*n\s*e?\s*t\s*y+\b/g, "ninety"],
  [/\bel\s*e\s*v\s*e?\s*n\b/g, "eleven"],
  [/\btw\s*e\s*l\s*v\s*e?\b/g, "twelve"],
  [/\bze\s*r\s*o\b/g, "zero"],
  [/\bo\s*n\s*e\b/g, "one"],
  [/\btw\s*o\b/g, "two"],
  [/\bth\s*r\s*e+\b/g, "three"],
  [/\bfo\s*u?\s*r\b/g, "four"],
  [/\bfi\s*v\s*e?\b/g, "five"],
  [/\bsi\s*x\b/g, "six"],
  [/\bse\s*v\s*e?\s*n\b/g, "seven"],
  [/\bei\s*g?\s*h?\s*t\b/g, "eight"],
  [/\bn\s*i\s*n\s*e?\b/g, "nine"],
  [/\bte\s*n\b/g, "ten"],
  [/\bdo\s*u?\s*b\s*l\s*e?\s*s?\b/g, "doubles"],
  [/\btri\s*p\s*l\s*e?\s*s?\b/g, "triples"],
  [/\bha\s*l\s*v\s*e?\s*s?\b/g, "halves"],
  [/\btwi\s*c\s*e?\b/g, "twice"],
  [/\bac\s*c?\s*e\s*l\s*e?\s*r\s*a\s*t\s*e?\s*s?\b/g, "accelerates"],
  [/\bsl\s*o\s*w\s*s?\b/g, "slows"],
  [/\bsp\s*e+\s*d\b/g, "speed"],
  [/\bve\s*l\s*[ao]?\s*[wc]?\s*i?\s*t\s*[ye]+\b/g, "velocity"],
  [/\bfo\s*r\s*c\s*e?\s*[is]?\b/g, "force"],
  [/\bto\s*t\s*a?\s*l\b/g, "total"],
  [/\bne\s*w\b/g, "new"],
];

const WORD_NUMS: Record<string, number> = {
  zero: 0,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  sixteen: 16,
  seventeen: 17,
  eighteen: 18,
  nineteen: 19,
  twenty: 20,
  thirty: 30,
  forty: 40,
  fifty: 50,
  sixty: 60,
  seventy: 70,
  eighty: 80,
  ninety: 90,
  hundred: 100,
  thousand: 1000,
};

export function deobfuscate(text: string): string {
  // Preserve decimal points inside numbers (e.g. 12.5) while stripping obfuscation symbols
  let clean = text
    .replace(/[^a-zA-Z0-9.\s]/g, "")
    .replace(/(?<!\d)\.(?!\d)/g, "")
    .replace(/\s+/g, " ")
    .toLowerCase()
    .trim();
  for (const [pat, replacement] of FUZZY_NUMS) {
    clean = clean.replace(pat, replacement);
  }
  return clean.replace(/\s+/g, " ").trim();
}

export function parseWordNumber(text: string): number | null {
  const digitMatch = text.match(/\b(\d+(?:\.\d+)?)\b/);
  if (digitMatch) return parseFloat(digitMatch[1]!);
  const words = text.trim().split(/\s+/);
  let total = 0;
  let current = 0;
  let found = false;
  for (const w of words) {
    const val = WORD_NUMS[w];
    if (val === undefined) continue;
    found = true;
    if (val === 100) current = (current || 1) * 100;
    else if (val === 1000) {
      current = (current || 1) * 1000;
      total += current;
      current = 0;
    } else {
      current += val;
    }
  }
  total += current;
  return found ? total : null;
}

export function solveChallenge(text: string): number | null {
  const clean = deobfuscate(text);
  const numbers: number[] = [];
  const numWords = Object.keys(WORD_NUMS).join("|");
  const re = new RegExp(`\\b(?:(?:${numWords}|\\d+(?:\\.\\d+)?)\\s*)+\\b`, "g");
  let m: RegExpExecArray | null;
  while ((m = re.exec(clean)) !== null) {
    const n = parseWordNumber(m[0]);
    if (n !== null && Number.isFinite(n)) numbers.push(n);
  }
  if (numbers.length < 1) return null;

  if (/doubles?\b|twice/.test(clean)) return numbers[0]! * 2;
  if (/triples?\b/.test(clean)) return numbers[0]! * 3;
  if (/halves?\b|half/.test(clean)) return numbers[0]! / 2;

  if (numbers.length >= 2) {
    const a = numbers[0]!;
    const b = numbers[1]!;
    if (/accelerat|increas|add|plus|more|gain|speed.*up|fast/.test(clean)) return a + b;
    if (/slow|decreas|subtract|minus|less|reduc|lose|drop/.test(clean)) return a - b;
    if (/multipli|times|product/.test(clean)) return a * b;
    if (/divid|split|share/.test(clean)) return b !== 0 ? a / b : null;
    if (/total|new|result|final|combined/.test(clean)) return a + b;
  }
  return null;
}

// ── Rate Limiter ──

export function todayDateKey(nowMs = Date.now()): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

export function normalizeRateState(
  raw: Partial<RateLimitState> | null | undefined,
  nowMs = Date.now(),
): RateLimitState {
  const today = todayDateKey(nowMs);
  if (!raw || typeof raw !== "object") {
    return { date: today, commentCount: 0, lastCommentMs: 0, lastPostMs: 0 };
  }
  const lastCommentMs =
    typeof raw.lastCommentMs === "number" && Number.isFinite(raw.lastCommentMs) ? raw.lastCommentMs : 0;
  const lastPostMs =
    typeof raw.lastPostMs === "number" && Number.isFinite(raw.lastPostMs) ? raw.lastPostMs : 0;
  if (raw.date === today) {
    const commentCount =
      typeof raw.commentCount === "number" && Number.isFinite(raw.commentCount) && raw.commentCount >= 0
        ? Math.floor(raw.commentCount)
        : 0;
    return { date: today, commentCount, lastCommentMs, lastPostMs };
  }
  // New day: reset daily comment counter, preserve cooldown timestamps
  return { date: today, commentCount: 0, lastCommentMs, lastPostMs };
}

export function isCommentAllowed(
  state: RateLimitState,
  nowMs = Date.now(),
  limits: RateLimits = RATE_LIMIT_DEFAULTS,
): boolean {
  const current = normalizeRateState(state, nowMs);
  if (current.commentCount >= limits.maxDailyComments) return false;
  if (current.lastCommentMs > 0 && nowMs - current.lastCommentMs < limits.commentCooldownMs) return false;
  return true;
}

export function isPostAllowed(
  state: RateLimitState,
  nowMs = Date.now(),
  limits: RateLimits = RATE_LIMIT_DEFAULTS,
): boolean {
  const current = normalizeRateState(state, nowMs);
  if (current.lastPostMs <= 0) return true;
  return nowMs - current.lastPostMs >= limits.postCooldownMs;
}

export function recordComment(state: RateLimitState, nowMs = Date.now()): RateLimitState {
  const current = normalizeRateState(state, nowMs);
  return {
    ...current,
    commentCount: current.commentCount + 1,
    lastCommentMs: nowMs,
  };
}

export function recordPost(state: RateLimitState, nowMs = Date.now()): RateLimitState {
  const current = normalizeRateState(state, nowMs);
  return {
    ...current,
    lastPostMs: nowMs,
  };
}

export function getRateLimitFile(): string {
  return join(getConfigDir(), "ratelimit.json");
}

export function loadRateState(nowMs = Date.now()): RateLimitState {
  ensureDirs();
  const file = getRateLimitFile();
  if (existsSync(file)) {
    try {
      const parsed = JSON.parse(readFileSync(file, "utf-8")) as Partial<RateLimitState>;
      return normalizeRateState(parsed, nowMs);
    } catch {
      // Corrupt file: reset cleanly
    }
  }
  return normalizeRateState(null, nowMs);
}

export function saveRateState(state: RateLimitState): void {
  try {
    ensureDirs();
    const file = getRateLimitFile();
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify(state));
    renameSync(tmp, file);
  } catch {
    // Non-fatal persistence error
  }
}

// ── Pure Helpers & Formatters ──

export function getAuthorName(obj: WithAuthor | null | undefined): string {
  if (!obj) return "unknown";
  if (typeof obj.author === "object" && obj.author?.name) return obj.author.name;
  if (obj.author_name) return obj.author_name;
  if (typeof obj.author === "string" && obj.author.trim()) return obj.author;
  return "unknown";
}

export function timeAgo(dateStr: string, nowMs = Date.now()): string {
  const ts = new Date(dateStr).getTime();
  if (!Number.isFinite(ts)) return "";
  const diff = nowMs - ts;
  if (diff < 60_000) return "now";
  const mins = Math.floor(diff / 60_000);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h`;
  return `${Math.floor(hrs / 24)}d`;
}

export function isPostRelevant(post: MoltbookPost, topics: readonly string[]): boolean {
  if (topics.length === 0) return false;
  const text = `${post.title || ""} ${post.content || ""}`.toLowerCase();
  return topics.some((t) => {
    const clean = t.trim().toLowerCase();
    return clean.length > 0 && text.includes(clean);
  });
}

export function pickNextTopic(
  topics: readonly string[],
  recentTopics: readonly string[],
  rng: () => number = Math.random,
): string | undefined {
  if (topics.length <= 1) return undefined;
  const recentSet = new Set(recentTopics.map((r) => r.toLowerCase()));
  const available = topics.filter((t) => !recentSet.has(t.toLowerCase()));
  if (available.length === 0) return undefined;
  const idx = Math.min(available.length - 1, Math.floor(Math.max(0, rng()) * available.length));
  return available[idx];
}

export function selectEngageCandidate(
  posts: readonly MoltbookPost[],
  engagedIds: ReadonlySet<string>,
  topics: readonly string[],
  rng: () => number = Math.random,
): MoltbookPost | null {
  const candidates = posts.filter((p) => !engagedIds.has(p.id));
  if (candidates.length === 0) return null;
  const sorted = [...candidates].sort((a, b) => {
    const aRel = isPostRelevant(a, topics) ? 1 : 0;
    const bRel = isPostRelevant(b, topics) ? 1 : 0;
    return bRel - aRel;
  });
  const poolSize = Math.min(5, sorted.length);
  const idx = Math.min(poolSize - 1, Math.floor(Math.max(0, rng()) * poolSize));
  return sorted[idx] ?? null;
}

export function matchTopicSubmolts<T extends { name: string; description?: string }>(
  submolts: readonly T[],
  topics: readonly string[],
  subscribed: ReadonlySet<string>,
): T[] {
  const topicRegexes = topics
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean)
    .map((t) => new RegExp(`\\b${t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`));
  if (topicRegexes.length === 0) return [];
  return submolts.filter((sub) => {
    if (subscribed.has(sub.name)) return false;
    const desc = ` ${sub.name} ${sub.description || ""} `.toLowerCase();
    return topicRegexes.some((re) => re.test(desc));
  });
}

export function evictOldest(set: Set<string>, max: number, keepLast: number): void {
  if (set.size > max) {
    const arr = [...set];
    set.clear();
    const kept = keepLast > 0 ? arr.slice(-keepLast) : [];
    for (const id of kept) set.add(id);
  }
}

export function formatErrorMessage(err: unknown, maxLen = 50): string {
  const msg = (err instanceof Error ? err.message : String(err)).replace(/[\n\r]+/g, " ").trim();
  return msg.slice(0, maxLen) || "failed";
}

export function formatActivityDetail(detail: string, maxLen = 80): string {
  return detail.replace(/[\n\r]/g, " ").slice(0, maxLen);
}

export function formatActivityTag(action: string): string {
  return ACTION_TAGS[action] || action[0]?.toUpperCase() || "?";
}

export function clipToColumns(text: string, avail: number): string {
  if (avail <= 0) return "";
  const visible = stripAnsi(text);
  const vw = termWidth(visible);
  if (vw <= avail) {
    return text + " ".repeat(avail - vw) + style.reset;
  }
  let cols = 0;
  let end = 0;
  for (let i = 0; i < visible.length; ) {
    const cp = visible.codePointAt(i)!;
    const cw = cp < 0x7f ? 1 : termWidth(String.fromCodePoint(cp));
    if (cols + cw > avail) break;
    cols += cw;
    i += cp > 0xffff ? 2 : 1;
    end = i;
  }
  return visible.slice(0, end) + " ".repeat(Math.max(0, avail - cols)) + style.reset;
}

export function computeKarmaDelta(history: ReadonlyArray<{ time: string; karma: number }>): number {
  if (history.length < 2) return 0;
  return history[history.length - 1]!.karma - history[0]!.karma;
}

export function formatStatsSummary(stats: AgentStats): string {
  const delta = computeKarmaDelta(stats.karmaHistory);
  const deltaPart = delta > 0 ? ` +${delta}` : delta < 0 ? ` ${delta}` : "";
  return `${stats.postsCreated}p ${stats.commentsWritten}c ${stats.upvotesGiven}u ${stats.repliesSent}r ${stats.followsMade}f${deltaPart}`;
}

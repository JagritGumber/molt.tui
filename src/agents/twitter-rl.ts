// Twitter RL (Reinforcement Learning) Pipeline
// Tracks tweet performance and adjusts pattern weights over time
//
// Flow: post → track ID + pattern → wait 24h → fetch metrics → update weight
// Patterns that get engagement go UP, patterns that flop go DOWN
// This compounds: over weeks the system learns what actually works for YOUR audience

import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { atomicWriteJson, getConfigDir, ensureDirs } from "../utils/config.ts";
import { createPlaybookSnapshot } from "./playbook-versioning.ts";
import { loadPlaybook, savePlaybook } from "./twitter-playbook.ts";

// A tracked tweet — maps a tweet to the pattern that generated it
export interface TrackedTweet {
  tweetId: string;         // X tweet ID (from bird CLI output)
  pattern: string;         // pattern name used to generate it
  content: string;         // the tweet text
  postedAt: number;        // epoch ms
  measured: boolean;       // has engagement been fetched?
  likes: number;
  retweets: number;
  replies: number;
  impressions: number;     // if available
  score: number;           // computed engagement score
}

function getRlFile(): string {
  return join(getConfigDir(), "twitter-rl.json");
}

const MEASURE_AFTER_MS = 24 * 60 * 60 * 1000; // 24 hours so engagement stabilizes
const WEIGHT_DECAY = 0.95; // smoothing to avoid overreacting to single data points
const WEIGHT_BOOST = 0.3;  // how much a win boosts the pattern
const WEIGHT_PENALTY = 0.15; // how much a flop penalizes

// ── Persistence ──

export function loadTracked(): TrackedTweet[] {
  ensureDirs();
  const rlFile = getRlFile();
  if (existsSync(rlFile)) {
    try {
      const parsed = JSON.parse(readFileSync(rlFile, "utf-8"));
      if (Array.isArray(parsed)) return parsed as TrackedTweet[];
    } catch { /* corrupt */ }
  }
  return [];
}

function safeMetric(value: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : 0;
}

function saveTracked(tweets: TrackedTweet[]) {
  ensureDirs();
  // Keep last 100 tracked tweets
  if (tweets.length > 100) tweets = tweets.slice(-100);
  try { atomicWriteJson(getRlFile(), tweets); } catch { /* non-fatal */ }
}

// ── Track a new tweet ──

export function trackTweet(tweetId: string, pattern: string, content: string, postedAt = Date.now()) {
  const cleanId = tweetId.trim();
  if (!cleanId) return;
  const tweets = loadTracked();
  const existing = tweets.find((t) => t.tweetId === cleanId);
  if (existing) {
    existing.pattern = pattern;
    existing.content = content;
    existing.postedAt = Number.isFinite(postedAt) ? postedAt : Date.now();
    saveTracked(tweets);
    return;
  }
  tweets.push({
    tweetId: cleanId,
    pattern,
    content,
    postedAt: Number.isFinite(postedAt) ? postedAt : Date.now(),
    measured: false,
    likes: 0, retweets: 0, replies: 0, impressions: 0, score: 0,
  });
  saveTracked(tweets);
}

// ── Measure engagement for tweets older than 24h ──

export function getTweetsToMeasure(now = Date.now()): TrackedTweet[] {
  const tweets = loadTracked();
  const cutoff = now - MEASURE_AFTER_MS;
  return tweets.filter(t => !t.measured && t.postedAt < cutoff);
}

// Update a tweet's metrics after fetching from bird CLI
export function recordMetrics(
  tweetId: string,
  likes: number,
  retweets: number,
  replies: number,
  impressions = 0
): boolean {
  const tweets = loadTracked();
  const tweet = tweets.find(t => t.tweetId === tweetId);
  if (!tweet) return false;

  const safeLikes = safeMetric(likes);
  const safeRetweets = safeMetric(retweets);
  const safeReplies = safeMetric(replies);
  const safeImpressions = safeMetric(impressions);

  tweet.likes = safeLikes;
  tweet.retweets = safeRetweets;
  tweet.replies = safeReplies;
  tweet.impressions = safeImpressions;
  // Score: replies worth most (75x in algo), retweets > likes
  tweet.score = (safeReplies * 5) + (safeRetweets * 3) + safeLikes;
  tweet.measured = true;
  saveTracked(tweets);
  return true;
}

// ── Update pattern weights based on measured tweets ──

export interface UpdateWeightsOptions {
  snapshotBeforeUpdate?: boolean;
  now?: () => Date;
}

export function updatePatternWeights(
  options: UpdateWeightsOptions = {},
): { updated: number; changes: string[]; snapshotVersion?: number } {
  const tweets = loadTracked();
  const measured = tweets.filter(t => t.measured);
  if (measured.length < 3) return { updated: 0, changes: [] }; // need baseline

  // Compute average score across all measured tweets
  const avgScore = measured.reduce((s, t) => s + t.score, 0) / measured.length;
  if (avgScore === 0) return { updated: 0, changes: [] };

  // Group by pattern
  const byPattern = new Map<string, TrackedTweet[]>();
  for (const t of measured) {
    const arr = byPattern.get(t.pattern) || [];
    arr.push(t);
    byPattern.set(t.pattern, arr);
  }

  const playbook = loadPlaybook();
  const preUpdateSnapshotPlaybook = structuredClone(playbook);
  const changes: string[] = [];
  let updated = 0;

  for (const [patternName, patternTweets] of byPattern) {
    const pattern = playbook.patterns.find(p => p.name === patternName);
    if (!pattern) continue;

    const patternAvg = patternTweets.reduce((s, t) => s + t.score, 0) / patternTweets.length;
    const ratio = patternAvg / avgScore; // >1 = above average, <1 = below

    const oldWeight = pattern.avgEngagement;

    if (ratio > 1.3) {
      // Winner - boost weight (with decay to prevent runaway)
      pattern.avgEngagement = Math.min(10, oldWeight * WEIGHT_DECAY + WEIGHT_BOOST * ratio);
      changes.push(`${patternName}: ${oldWeight.toFixed(1)} -> ${pattern.avgEngagement.toFixed(1)} (winner, ${ratio.toFixed(1)}x avg)`);
    } else if (ratio < 0.5) {
      // Flop - reduce weight (floor at 1 so pattern never dies completely)
      pattern.avgEngagement = Math.max(1, oldWeight * WEIGHT_DECAY - WEIGHT_PENALTY);
      changes.push(`${patternName}: ${oldWeight.toFixed(1)} -> ${pattern.avgEngagement.toFixed(1)} (underperformed, ${ratio.toFixed(1)}x avg)`);
    }
    // Between 0.5-1.3x = average, no change

    if (pattern.avgEngagement !== oldWeight) updated++;
  }

  let snapshotVersion: number | undefined;
  if (updated > 0) {
    if (options.snapshotBeforeUpdate ?? true) {
      const snap = createPlaybookSnapshot({
        playbook: preUpdateSnapshotPlaybook,
        reason: "pre-rl-weight-update",
        rlSummary: {
          trackedCount: tweets.length,
          measuredCount: measured.length,
        },
        now: options.now,
      });
      snapshotVersion = snap.version;
    }
    savePlaybook(playbook);
  }
  return {
    updated,
    changes,
    ...(snapshotVersion !== undefined ? { snapshotVersion } : {}),
  };
}

// ── Parse tweet ID from bird CLI output ──
// bird tweet output looks like: "url: https://x.com/user/status/123456789"
export function parseTweetId(birdOutput: string): string | null {
  const match = birdOutput.match(/status\/(\d+)/);
  return match?.[1] || null;
}

function extractMetric(text: string, wordPattern: string, symbolPattern: string): number {
  const combined = `${wordPattern}|${symbolPattern}`;
  const colonLabelFirst = new RegExp(`(?:${combined})\\s*[:=]\\s*([\\d,]+)`, "i");
  const symbolFirst = new RegExp(`(?:${symbolPattern})[ \\t]?([\\d,]+)`, "i");
  const valueFirst = new RegExp(`([\\d,]+)[ \\t]?(?:${combined})`, "i");
  const raw =
    text.match(colonLabelFirst)?.[1] ??
    text.match(symbolFirst)?.[1] ??
    text.match(valueFirst)?.[1];
  if (!raw) return 0;
  const parsed = parseInt(raw.replace(/,/g, ""), 10);
  return Number.isNaN(parsed) ? 0 : parsed;
}

// Parse engagement from bird read output.
// Supports both "likes: 42  retweets: 5  replies: 3" and "42 likes  5 RT  3 replies".
export function parseEngagement(birdOutput: string): { likes: number; retweets: number; replies: number } {
  const likes = extractMetric(birdOutput, "\\blikes?\\b", "♡|❤");
  const retweets = extractMetric(birdOutput, "\\bretweets?\\b|\\breposts?\\b|\\bRT\\b", "🔁");
  const replies = extractMetric(birdOutput, "\\breplies\\b|\\breply\\b", "💬");
  return { likes, retweets, replies };
}

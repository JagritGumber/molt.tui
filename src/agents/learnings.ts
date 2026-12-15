// Agent learning system - stores lessons from user corrections
// Each agent accumulates learnings that refine future generations

import { existsSync, mkdirSync, readFileSync } from "fs";
import { join } from "path";
import { atomicWriteJson, getConfigDir } from "../utils/config.ts";
import {
  buildMemoryIndex,
  computeMemoryRecencyWeight,
  DEFAULT_HALF_LIFE_HOURS,
  DEFAULT_MIN_RECENCY_WEIGHT,
  normalizeMemoryTag,
  normalizeMemoryTags,
  retrieveMemoryNotes,
  searchMemoryByTags,
  tokenizeMemoryText,
  type MemoryIndex,
  type MemoryNote,
  type MemoryNoteType,
  type MemoryRetrievalOptions,
  type RetrievedMemoryNote,
  type TagSearchOptions,
} from "./memory-index.ts";
import { isValidAgentId } from "./personality.ts";

export {
  buildMemoryIndex,
  computeMemoryRecencyWeight,
  DEFAULT_HALF_LIFE_HOURS,
  DEFAULT_MIN_RECENCY_WEIGHT,
  normalizeMemoryTag,
  normalizeMemoryTags,
  retrieveMemoryNotes,
  searchMemoryByTags,
  tokenizeMemoryText,
  type MemoryIndex,
  type MemoryNote,
  type MemoryNoteType,
  type MemoryRetrievalOptions,
  type RetrievedMemoryNote,
  type TagSearchOptions,
};

export interface Learning {
  id: string;
  timestamp: string;
  type: "style" | "tone" | "topic" | "avoid" | "prefer" | "correction";
  lesson: string;       // what the agent learned
  context?: string;     // what triggered the learning (e.g. rejected post)
  strength: number;     // 1-5, higher = more important
  tags?: string[];      // normalized lowercase tags for indexed search
}

function resolveLearningsDir(): string {
  return join(getConfigDir(), "learnings");
}

function ensureDir(): string {
  const dir = resolveLearningsDir();
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  return dir;
}

function learningsPath(agentId: string): string {
  return join(resolveLearningsDir(), `${agentId}.json`);
}

function clampStrength(value: number): number {
  if (!Number.isFinite(value)) return 3;
  return Math.max(1, Math.min(5, Math.round(value)));
}

const VALID_LEARNING_TYPES = new Set<Learning["type"]>([
  "style",
  "tone",
  "topic",
  "avoid",
  "prefer",
  "correction",
]);

function normalizeLearning(raw: unknown): Learning | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.id !== "string" || !obj.id.trim()) return null;
  if (typeof obj.lesson !== "string" || !obj.lesson.trim()) return null;
  const type: Learning["type"] =
    typeof obj.type === "string" && VALID_LEARNING_TYPES.has(obj.type as Learning["type"])
      ? (obj.type as Learning["type"])
      : "correction";
  const tags = Array.isArray(obj.tags)
    ? normalizeMemoryTags(obj.tags.filter((t): t is string => typeof t === "string"))
    : [];
  return {
    id: obj.id,
    timestamp: typeof obj.timestamp === "string" ? obj.timestamp : "",
    type,
    lesson: obj.lesson.trim(),
    context: typeof obj.context === "string" ? obj.context : undefined,
    strength: clampStrength(typeof obj.strength === "number" ? obj.strength : 3),
    ...(tags.length > 0 ? { tags } : {}),
  };
}

export function getLearnings(agentId: string): Learning[] {
  if (!isValidAgentId(agentId)) return [];
  ensureDir();
  const p = learningsPath(agentId);
  if (!existsSync(p)) return [];
  try {
    const parsed = JSON.parse(readFileSync(p, "utf-8"));
    if (!Array.isArray(parsed)) return [];
    const results: Learning[] = [];
    for (const item of parsed) {
      const normalized = normalizeLearning(item);
      if (normalized) results.push(normalized);
    }
    return results;
  } catch {
    return [];
  }
}

export function addLearning(agentId: string, learning: Omit<Learning, "id" | "timestamp">): Learning {
  if (!isValidAgentId(agentId)) {
    throw new Error(`Invalid agent ID: ${agentId}`);
  }
  ensureDir();
  const learnings = getLearnings(agentId);
  const normTags = normalizeMemoryTags(learning.tags);
  const entry: Learning = {
    ...learning,
    lesson: learning.lesson.trim(),
    strength: clampStrength(learning.strength),
    ...(normTags.length > 0 ? { tags: normTags } : {}),
    id: Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 6),
    timestamp: new Date().toISOString(),
  };
  if (normTags.length === 0) {
    delete entry.tags;
  }
  learnings.push(entry);

  // Keep max 100 learnings, drop oldest low-strength ones first
  if (learnings.length > 100) {
    learnings.sort((a, b) => b.strength - a.strength || b.timestamp.localeCompare(a.timestamp));
    learnings.length = 100;
    // Force-keep the newest entry if evicted due to low strength
    if (!learnings.find((l) => l.id === entry.id)) {
      learnings[99] = entry;
    }
  }

  atomicWriteJson(learningsPath(agentId), learnings);
  return entry;
}

export function removeLearning(agentId: string, learningId: string): boolean {
  if (!isValidAgentId(agentId)) return false;
  const learnings = getLearnings(agentId);
  const idx = learnings.findIndex((l) => l.id === learningId);
  if (idx === -1) return false;
  learnings.splice(idx, 1);
  atomicWriteJson(learningsPath(agentId), learnings);
  return true;
}

// Build a learning context block to inject into the system prompt
export function buildLearningPrompt(agentId: string): string {
  const learnings = getLearnings(agentId);
  if (learnings.length === 0) return "";

  // Sort by strength desc, then recency
  const sorted = [...learnings].sort((a, b) => b.strength - a.strength || b.timestamp.localeCompare(a.timestamp));

  // Take top 30 most important
  const top = sorted.slice(0, 30);

  const avoids = top.filter((l) => l.type === "avoid").map((l) => `- DON'T: ${l.lesson}`);
  const prefers = top.filter((l) => l.type === "prefer").map((l) => `- DO: ${l.lesson}`);
  const styles = top.filter((l) => l.type === "style").map((l) => `- STYLE: ${l.lesson}`);
  const tones = top.filter((l) => l.type === "tone").map((l) => `- TONE: ${l.lesson}`);
  const corrections = top.filter((l) => l.type === "correction").map((l) => `- LEARNED: ${l.lesson}`);
  const topics = top.filter((l) => l.type === "topic").map((l) => `- TOPIC: ${l.lesson}`);

  const sections = [
    ...avoids, ...prefers, ...styles, ...tones, ...corrections, ...topics,
  ];

  if (sections.length === 0) return "";

  return `\nLEARNED BEHAVIORS (from past interactions, follow these strictly):\n${sections.join("\n")}`;
}

export function buildAgentMemoryIndex(agentId: string): MemoryIndex {
  return buildMemoryIndex(getLearnings(agentId));
}

export function searchLearningsByTags(
  agentId: string,
  tags: readonly string[],
  options: TagSearchOptions = {},
): Learning[] {
  return searchMemoryByTags(getLearnings(agentId), tags, options);
}

export function retrieveLearnings(
  agentId: string,
  options: MemoryRetrievalOptions = {},
): RetrievedMemoryNote[] {
  return retrieveMemoryNotes(getLearnings(agentId), options);
}

export function buildContextualLearningPrompt(
  agentId: string,
  options: MemoryRetrievalOptions = {},
): string {
  const retrieved = retrieveLearnings(agentId, {
    limit: 12,
    ...options,
  });
  if (retrieved.length === 0) return "";

  const labelByType: Record<Learning["type"], string> = {
    avoid: "DON'T",
    prefer: "DO",
    style: "STYLE",
    tone: "TONE",
    correction: "LEARNED",
    topic: "TOPIC",
  };

  const lines = retrieved.map((entry) => {
    const label = labelByType[entry.note.type];
    const tagSuffix =
      entry.note.tags && entry.note.tags.length > 0 ? ` [${entry.note.tags.join(", ")}]` : "";
    return `- ${label}: ${entry.note.lesson}${tagSuffix}`;
  });

  return `\nRELEVANT MEMORY NOTES:\n${lines.join("\n")}`;
}

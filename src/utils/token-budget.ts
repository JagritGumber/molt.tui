// Deterministic context/prompt token-budget estimator and safe truncation helpers.
// Cross-runtime parity with agents/core/token_budget.py.

export type ChatRole = "system" | "user" | "assistant" | "tool";

export interface PromptMessage {
  role: ChatRole;
  content: string;
  name?: string;
  pinned?: boolean;
}

export type TruncationStrategy = "end" | "start" | "middle";

export interface TextTruncationOptions {
  strategy?: TruncationStrategy;
  marker?: string;
}

export interface TextTruncationResult {
  text: string;
  estimatedTokens: number;
  truncated: boolean;
}

export interface MessageBudgetOptions {
  maxTotalTokens: number;
  reserveOutputTokens?: number;
  truncateOversizedMessages?: boolean;
  truncationMarker?: string;
  systemTruncationStrategy?: "end" | "middle";
  entryTruncationStrategy?: TruncationStrategy;
}

export interface MessageBudgetResult<T extends PromptMessage = PromptMessage> {
  messages: T[];
  estimatedTokens: number;
  maxTotalTokens: number;
  reserveOutputTokens: number;
  availableInputTokens: number;
  droppedCount: number;
  truncatedCount: number;
  systemTruncated: boolean;
  droppedIndices: number[];
  withinBudget: boolean;
}

export const MESSAGE_OVERHEAD_TOKENS = 4;
export const CONVERSATION_OVERHEAD_TOKENS = 3;
export const DEFAULT_TRUNCATION_MARKER = " ... [truncated]";

function isAsciiWordCodePoint(cp: number): boolean {
  return (
    (cp >= 0x30 && cp <= 0x39) || // 0-9
    (cp >= 0x41 && cp <= 0x5a) || // A-Z
    (cp >= 0x61 && cp <= 0x7a) || // a-z
    cp === 0x5f // _
  );
}

function isWhitespaceCodePoint(cp: number): boolean {
  return (
    cp === 0x20 ||
    cp === 0x09 ||
    cp === 0x0a ||
    cp === 0x0d ||
    cp === 0x0b ||
    cp === 0x0c ||
    cp === 0xa0
  );
}

function isWideSingleTokenCodePoint(cp: number): boolean {
  return cp >= 0x2e80 || cp >= 0x1f000;
}

/**
 * Deterministic, dependency-free token estimator.
 * Matches agents/core/token_budget.py code-point by code-point.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;

  let tokens = 0;
  let wordLen = 0;
  let symbolLen = 0;

  const flush = (): void => {
    if (wordLen > 0) {
      tokens += Math.max(1, Math.ceil(wordLen / 4));
      wordLen = 0;
    }
    if (symbolLen > 0) {
      tokens += Math.ceil(symbolLen / 2);
      symbolLen = 0;
    }
  };

  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (isWhitespaceCodePoint(cp)) {
      flush();
    } else if (isWideSingleTokenCodePoint(cp)) {
      flush();
      tokens += 1;
    } else if (isAsciiWordCodePoint(cp)) {
      if (symbolLen > 0) {
        tokens += Math.ceil(symbolLen / 2);
        symbolLen = 0;
      }
      wordLen += 1;
    } else {
      if (wordLen > 0) {
        tokens += Math.max(1, Math.ceil(wordLen / 4));
        wordLen = 0;
      }
      symbolLen += 1;
    }
  }
  flush();
  return tokens;
}

export function estimateMessageOverhead(message: PromptMessage): number {
  const nameTokens = message.name ? estimateTokens(message.name) + 1 : 0;
  return MESSAGE_OVERHEAD_TOKENS + nameTokens;
}

export function estimateMessageTokens(message: PromptMessage): number {
  return estimateMessageOverhead(message) + estimateTokens(message.content);
}

export function estimateMessagesTokens(messages: readonly PromptMessage[]): number {
  if (messages.length === 0) return 0;
  let total = CONVERSATION_OVERHEAD_TOKENS;
  for (const msg of messages) {
    total += estimateMessageTokens(msg);
  }
  return total;
}

function buildTruncatedCandidate(
  chars: readonly string[],
  keepCount: number,
  strategy: TruncationStrategy,
  marker: string,
): string {
  if (keepCount <= 0) {
    return marker.trim();
  }
  if (strategy === "start") {
    const tail = chars.slice(chars.length - keepCount).join("").trimStart();
    return marker ? `${marker.trim()} ${tail}`.trim() : tail;
  }
  if (strategy === "middle") {
    const headCount = Math.ceil(keepCount / 2);
    const tailCount = keepCount - headCount;
    const head = chars.slice(0, headCount).join("").trimEnd();
    const tail = tailCount > 0 ? chars.slice(chars.length - tailCount).join("").trimStart() : "";
    const sep = marker ? ` ${marker.trim()} ` : "";
    return `${head}${sep}${tail}`.trim();
  }
  // strategy === "end"
  const head = chars.slice(0, keepCount).join("").trimEnd();
  return marker ? `${head}${marker}` : head;
}

/**
 * Safely truncates text on Unicode code-point boundaries to stay within maxTokens.
 */
export function truncateTextToTokenBudget(
  text: string,
  maxTokens: number,
  options: TextTruncationOptions = {},
): TextTruncationResult {
  const limit = Number.isFinite(maxTokens) ? Math.max(0, Math.floor(maxTokens)) : 0;
  const originalTokens = estimateTokens(text);

  if (limit === 0) {
    return { text: "", estimatedTokens: 0, truncated: text.length > 0 };
  }
  if (originalTokens <= limit) {
    return { text, estimatedTokens: originalTokens, truncated: false };
  }

  const strategy: TruncationStrategy = options.strategy ?? "end";
  const requestedMarker = options.marker ?? DEFAULT_TRUNCATION_MARKER;
  const effectiveMarker =
    requestedMarker && estimateTokens(requestedMarker) < limit ? requestedMarker : "";

  const chars = Array.from(text);
  let low = 0;
  let high = chars.length;
  let bestText = "";
  let bestTokens = 0;

  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const candidate = buildTruncatedCandidate(chars, mid, strategy, effectiveMarker);
    const candidateTokens = estimateTokens(candidate);
    if (candidateTokens <= limit) {
      bestText = candidate;
      bestTokens = candidateTokens;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }

  return {
    text: bestText,
    estimatedTokens: bestTokens,
    truncated: true,
  };
}

/**
 * Fits a message list into a token budget while preserving system/pinned headers
 * and keeping the newest non-system entries in chronological order.
 */
export function fitMessagesToTokenBudget<T extends PromptMessage>(
  messages: readonly T[],
  options: MessageBudgetOptions,
): MessageBudgetResult<T> {
  const maxTotalTokens = Number.isFinite(options.maxTotalTokens)
    ? Math.max(0, Math.floor(options.maxTotalTokens))
    : 0;
  const reserveOutputTokens = Number.isFinite(options.reserveOutputTokens ?? 0)
    ? Math.max(0, Math.floor(options.reserveOutputTokens ?? 0))
    : 0;
  const availableInputTokens = Math.max(0, maxTotalTokens - reserveOutputTokens);
  const truncateOversized = options.truncateOversizedMessages ?? true;
  const marker = options.truncationMarker ?? DEFAULT_TRUNCATION_MARKER;
  const systemStrategy = options.systemTruncationStrategy ?? "end";
  const entryStrategy = options.entryTruncationStrategy ?? "end";

  if (messages.length === 0 || availableInputTokens <= CONVERSATION_OVERHEAD_TOKENS) {
    const droppedIndices = messages.map((_, idx) => idx);
    return {
      messages: [],
      estimatedTokens: 0,
      maxTotalTokens,
      reserveOutputTokens,
      availableInputTokens,
      droppedCount: messages.length,
      truncatedCount: 0,
      systemTruncated: false,
      droppedIndices,
      withinBudget: true,
    };
  }

  const protectedIndices: number[] = [];
  const regularIndices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;
    if (msg.role === "system" || msg.pinned === true) {
      protectedIndices.push(i);
    } else {
      regularIndices.push(i);
    }
  }

  const keptMap = new Map<number, T>();
  let remaining = availableInputTokens - CONVERSATION_OVERHEAD_TOKENS;
  let truncatedCount = 0;
  let systemTruncated = false;

  // 1. Preserve system headers and pinned entries first
  for (let p = 0; p < protectedIndices.length; p++) {
    const idx = protectedIndices[p]!;
    const msg = messages[idx]!;
    const cost = estimateMessageTokens(msg);
    if (cost <= remaining) {
      keptMap.set(idx, { ...msg });
      remaining -= cost;
      continue;
    }

    const overhead = estimateMessageOverhead(msg);
    if (truncateOversized && remaining > overhead) {
      const contentBudget = remaining - overhead;
      const truncated = truncateTextToTokenBudget(msg.content, contentBudget, {
        strategy: systemStrategy,
        marker,
      });
      const updated = { ...msg, content: truncated.text } as T;
      keptMap.set(idx, updated);
      remaining -= estimateMessageTokens(updated);
      truncatedCount += 1;
      systemTruncated = true;
    } else {
      systemTruncated = true;
    }
  }

  // 2. Keep newest non-system entries from the tail backwards
  let keptRegularCount = 0;
  for (let r = regularIndices.length - 1; r >= 0; r--) {
    const idx = regularIndices[r]!;
    const msg = messages[idx]!;
    const cost = estimateMessageTokens(msg);
    if (cost <= remaining) {
      keptMap.set(idx, { ...msg });
      remaining -= cost;
      keptRegularCount += 1;
      continue;
    }

    const overhead = estimateMessageOverhead(msg);
    if (keptRegularCount === 0 && truncateOversized && remaining > overhead) {
      const contentBudget = remaining - overhead;
      const truncated = truncateTextToTokenBudget(msg.content, contentBudget, {
        strategy: entryStrategy,
        marker,
      });
      const updated = { ...msg, content: truncated.text } as T;
      keptMap.set(idx, updated);
      remaining -= estimateMessageTokens(updated);
      truncatedCount += 1;
      keptRegularCount += 1;
    }
    break;
  }

  const keptMessages: T[] = [];
  const droppedIndices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    const kept = keptMap.get(i);
    if (kept) {
      keptMessages.push(kept);
    } else {
      droppedIndices.push(i);
    }
  }

  const estimatedTokens = estimateMessagesTokens(keptMessages);
  return {
    messages: keptMessages,
    estimatedTokens,
    maxTotalTokens,
    reserveOutputTokens,
    availableInputTokens,
    droppedCount: droppedIndices.length,
    truncatedCount,
    systemTruncated,
    droppedIndices,
    withinBudget: estimatedTokens <= availableInputTokens,
  };
}

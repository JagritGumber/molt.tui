import { describe, expect, test } from "bun:test";
import {
  CONVERSATION_OVERHEAD_TOKENS,
  MESSAGE_OVERHEAD_TOKENS,
  estimateMessageTokens,
  estimateMessagesTokens,
  estimateTokens,
  fitMessagesToTokenBudget,
  truncateTextToTokenBudget,
  type PromptMessage,
} from "../src/utils/token-budget.ts";

describe("context/prompt token-budget estimator and safe truncation (TS)", () => {
  test("estimates tokens deterministically for ASCII, punctuation, CJK, and emoji", () => {
    expect(estimateTokens("")).toBe(0);
    expect(estimateTokens("   \n\t  ")).toBe(0);
    // "hi" (2->1) + "there" (5->2) = 3
    expect(estimateTokens("hi there")).toBe(3);
    // "deterministic_scheduler" = 23 chars -> ceil(23/4) = 6
    expect(estimateTokens("deterministic_scheduler")).toBe(6);
    // CJK: 4 wide chars -> 4 tokens
    expect(estimateTokens("東京大阪")).toBe(4);
    // Emoji + words: "ship" (1) + rocket (1) + "now" (1) = 3
    expect(estimateTokens("ship 🚀 now")).toBe(3);

    const msg: PromptMessage = { role: "user", content: "hi there" };
    expect(estimateMessageTokens(msg)).toBe(MESSAGE_OVERHEAD_TOKENS + 3);
    expect(estimateMessagesTokens([msg])).toBe(CONVERSATION_OVERHEAD_TOKENS + MESSAGE_OVERHEAD_TOKENS + 3);
    expect(estimateMessagesTokens([])).toBe(0);
  });

  test("truncates text safely across end, start, and middle strategies without splitting Unicode pairs", () => {
    const sample = "alpha beta gamma delta epsilon zeta eta theta iota kappa";
    const endRes = truncateTextToTokenBudget(sample, 10, { strategy: "end" });
    expect(endRes.truncated).toBe(true);
    expect(endRes.estimatedTokens).toBeLessThanOrEqual(10);
    expect(endRes.text).toContain("alpha");
    expect(endRes.text).toContain("[truncated]");

    const startRes = truncateTextToTokenBudget(sample, 10, { strategy: "start" });
    expect(startRes.truncated).toBe(true);
    expect(startRes.estimatedTokens).toBeLessThanOrEqual(10);
    expect(startRes.text).toContain("kappa");
    expect(startRes.text).toContain("[truncated]");

    const midRes = truncateTextToTokenBudget(sample, 12, { strategy: "middle" });
    expect(midRes.truncated).toBe(true);
    expect(midRes.estimatedTokens).toBeLessThanOrEqual(12);
    expect(midRes.text).toContain("alpha");
    expect(midRes.text).toContain("kappa");

    // Surrogate-pair emoji string never produces lone surrogates
    const emojis = "🚀🔥✨🧪📦⚡".repeat(5);
    const emojiRes = truncateTextToTokenBudget(emojis, 6, { strategy: "end", marker: "" });
    expect(emojiRes.estimatedTokens).toBeLessThanOrEqual(6);
    expect(Array.from(emojiRes.text).length).toBe(6);
    // Check no broken UTF-16 surrogates
    for (let i = 0; i < emojiRes.text.length; i++) {
      const code = emojiRes.text.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = emojiRes.text.charCodeAt(i + 1);
        expect(next).toBeGreaterThanOrEqual(0xdc00);
        expect(next).toBeLessThanOrEqual(0xdfff);
        i++;
      }
    }

    // Zero budget returns empty string
    expect(truncateTextToTokenBudget("hello", 0)).toEqual({
      text: "",
      estimatedTokens: 0,
      truncated: true,
    });
  });

  test("preserves system headers and newest conversation entries while respecting reserved output tokens", () => {
    const messages: PromptMessage[] = [
      { role: "system", content: "You are a concise engineering agent. Follow safety rules." },
      { role: "user", content: "Old turn one asking about legacy cron migration details." },
      { role: "assistant", content: "Old reply one explaining legacy cron steps in detail." },
      { role: "user", content: "Middle turn two asking about SQLite cache eviction." },
      { role: "assistant", content: "Middle reply two covering WAL mode and cache sizes." },
      { role: "user", content: "Newest turn: summarize today's RL weight changes." },
    ];

    // Budget enough for system + newest 2 messages after output reserve
    const sysCost = estimateMessageTokens(messages[0]!);
    const tailTwoCost = estimateMessageTokens(messages[4]!) + estimateMessageTokens(messages[5]!);
    const budget = CONVERSATION_OVERHEAD_TOKENS + sysCost + tailTwoCost + 50;

    const fitted = fitMessagesToTokenBudget(messages, {
      maxTotalTokens: budget,
      reserveOutputTokens: 50,
    });

    expect(fitted.withinBudget).toBe(true);
    expect(fitted.systemTruncated).toBe(false);
    expect(fitted.estimatedTokens).toBeLessThanOrEqual(fitted.availableInputTokens);
    // System header preserved intact at index 0
    expect(fitted.messages[0]).toEqual(messages[0]);
    // Newest 2 entries preserved in chronological order
    expect(fitted.messages[fitted.messages.length - 1]).toEqual(messages[5]);
    expect(fitted.messages[fitted.messages.length - 2]).toEqual(messages[4]);
    expect(fitted.droppedIndices).toEqual([1, 2, 3]);
    expect(fitted.droppedCount).toBe(3);
  });

  test("safely truncates an oversized newest message or oversized system header instead of overflowing", () => {
    const longPrompt = "word ".repeat(300).trim();
    const fitted = fitMessagesToTokenBudget(
      [
        { role: "system", content: "Always answer concisely." },
        { role: "user", content: longPrompt },
      ],
      { maxTotalTokens: 60, reserveOutputTokens: 10 },
    );

    expect(fitted.withinBudget).toBe(true);
    expect(fitted.estimatedTokens).toBeLessThanOrEqual(50);
    expect(fitted.messages).toHaveLength(2);
    expect(fitted.messages[0]!.role).toBe("system");
    expect(fitted.messages[1]!.content).toContain("[truncated]");
    expect(fitted.truncatedCount).toBe(1);
    expect(fitted.systemTruncated).toBe(false);

    // Oversized system prompt alone gets safely truncated
    const sysOnly = fitMessagesToTokenBudget(
      [{ role: "system", content: "rule ".repeat(200).trim() }],
      { maxTotalTokens: 35, reserveOutputTokens: 5 },
    );
    expect(sysOnly.withinBudget).toBe(true);
    expect(sysOnly.systemTruncated).toBe(true);
    expect(sysOnly.estimatedTokens).toBeLessThanOrEqual(30);
    expect(sysOnly.messages).toHaveLength(1);
    expect(sysOnly.messages[0]!.content).toContain("[truncated]");
  });
});

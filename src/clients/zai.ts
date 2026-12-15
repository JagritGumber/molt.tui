// Z.ai API client - OpenAI-compatible chat completions
// Uses streaming (SSE) and aggregates deltas - matching Perspectiveful's approach
// Z.ai doesn't reliably support stream:false, so we always stream

import {
  ResilienceGuard,
  isRetryableHttpStatus,
  parseRetryAfterMs,
  type ErrorClassification,
  type ResilienceMetrics,
  type ResilienceOptions,
} from "./resilience.ts";

const ZAI_BASE = "https://api.z.ai/api/paas/v4";
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_DELAYS = [500, 1500, 3000];

export interface ZaiMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

class ZaiTransientError extends Error {
  readonly retryAfterMs?: number;

  constructor(message: string, retryAfterMs?: number) {
    super(message);
    this.name = "ZaiTransientError";
    this.retryAfterMs = retryAfterMs;
  }
}

class ZaiFatalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ZaiFatalError";
  }
}

function parseSSEEvent(rawEvent: string): string {
  let chunk = "";
  const dataLines = rawEvent
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim());

  for (const data of dataLines) {
    if (!data || data === "[DONE]") continue;
    try {
      const json = JSON.parse(data) as {
        choices?: Array<{ delta?: { content?: string } }>;
      };
      const text = json.choices?.[0]?.delta?.content;
      if (text) chunk += text;
    } catch {
      // Skip non-JSON frames
    }
  }
  return chunk;
}

// Parse SSE stream and aggregate text deltas into a single string
export async function readSSEStream(body: ReadableStream<Uint8Array>): Promise<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  let aggregated = "";

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffered += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");

      let splitIndex = buffered.indexOf("\n\n");
      while (splitIndex !== -1) {
        const rawEvent = buffered.slice(0, splitIndex);
        buffered = buffered.slice(splitIndex + 2);
        aggregated += parseSSEEvent(rawEvent);
        splitIndex = buffered.indexOf("\n\n");
      }
    }

    // Flush trailing UTF-8 bytes and any final event lacking a trailing blank line
    buffered += decoder.decode().replace(/\r\n/g, "\n");
    if (buffered.trim()) {
      aggregated += parseSSEEvent(buffered);
    }
  } finally {
    reader.releaseLock();
  }

  return aggregated;
}

export interface ZaiClientOptions {
  timeoutMs?: number;
  retryDelays?: number[];
  resilience?: ResilienceOptions;
}

export class ZaiClient {
  private readonly timeoutMs: number;
  private readonly guard: ResilienceGuard;

  constructor(
    private apiKey: string,
    private model: string = "GLM-4.7-FlashX",
    options: ZaiClientOptions = {}
  ) {
    this.timeoutMs = options.timeoutMs ?? 30000;
    const explicitDelays = options.retryDelays;
    const maxRetries =
      options.resilience?.maxRetries ??
      (explicitDelays ? Math.max(0, explicitDelays.length - 1) : DEFAULT_MAX_RETRIES);

    this.guard = new ResilienceGuard({
      service: "Z.ai",
      maxRetries,
      baseDelayMs: 500,
      maxDelayMs: 10_000,
      backoffMultiplier: 2,
      retryDelays: explicitDelays ?? (options.resilience?.baseDelayMs !== undefined ? undefined : DEFAULT_RETRY_DELAYS),
      retryBudget: { maxRetriesInWindow: 12, windowMs: 60_000 },
      circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenMaxProbes: 1 },
      ...options.resilience,
    });
  }

  getResilienceMetrics(): ResilienceMetrics {
    return this.guard.getMetrics();
  }

  resetResilience(): void {
    this.guard.reset();
  }

  private classifyError(err: unknown): ErrorClassification {
    if (err instanceof ZaiFatalError) {
      return { retryable: false, countAsCircuitFailure: false };
    }
    if (err instanceof ZaiTransientError) {
      return {
        retryable: true,
        countAsCircuitFailure: true,
        retryAfterMs: err.retryAfterMs,
      };
    }
    if (err instanceof Error) {
      const isNetwork =
        err.name === "TypeError" ||
        err.name === "AbortError" ||
        err.message.toLowerCase().includes("fetch");
      return {
        retryable: isNetwork,
        countAsCircuitFailure: isNetwork,
      };
    }
    return { retryable: false, countAsCircuitFailure: false };
  }

  async chatCompletion(messages: ZaiMessage[], opts?: { temperature?: number; maxTokens?: number }): Promise<string> {
    const body = {
      model: this.model,
      messages,
      temperature: opts?.temperature ?? 1,
      max_tokens: opts?.maxTokens ?? 2048,
      stream: true,
      thinking: { type: "disabled" },
    };

    return this.guard.execute(
      async (attempt, maxAttempts) => {
        let timeout: ReturnType<typeof setTimeout> | undefined;
        try {
          const controller = new AbortController();
          timeout = setTimeout(() => controller.abort(), this.timeoutMs);
          const res = await fetch(`${ZAI_BASE}/chat/completions`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${this.apiKey}`,
            },
            body: JSON.stringify(body),
            signal: controller.signal,
          });

          if (!res.ok && !isRetryableHttpStatus(res.status)) {
            const errText = await res.text();
            throw new ZaiFatalError(`Z.ai ${res.status}: ${errText.slice(0, 200)}`);
          }

          if (!res.ok && isRetryableHttpStatus(res.status)) {
            const retryAfterMs = parseRetryAfterMs(res.headers.get("retry-after"));
            throw new ZaiTransientError(
              `Z.ai ${res.status} (attempt ${attempt + 1}/${maxAttempts})`,
              retryAfterMs,
            );
          }

          if (!res.body) {
            throw new ZaiTransientError("Z.ai returned no response body");
          }

          // Keep timeout active during SSE stream reading, abort if stalled
          const content = await readSSEStream(res.body);
          if (!content.trim()) {
            throw new ZaiTransientError("Z.ai returned empty response");
          }

          return content.trim();
        } finally {
          if (timeout !== undefined) clearTimeout(timeout);
        }
      },
      (err) => this.classifyError(err),
    );
  }

  async generatePost(personality: PersonalityPrompt, topic?: string): Promise<string> {
    const systemPrompt = buildSystemPrompt(personality);
    const userPrompt = topic
      ? `Write a social media post about: ${topic}`
      : `Write a social media post. Pick an interesting topic that fits your personality.`;

    return this.chatCompletion([
      { role: "system", content: systemPrompt },
      { role: "user", content: userPrompt },
    ]);
  }

  async generatePostTitle(postContent: string): Promise<string> {
    return this.chatCompletion([
      {
        role: "system",
        content: "You create short, catchy titles for social media posts. Respond with ONLY the title, no quotes, no extra text. Keep it under 80 characters.",
      },
      { role: "user", content: `Create a title for this post:\n\n${postContent}` },
    ], { temperature: 0.9, maxTokens: 100 });
  }
}

export interface PersonalityPrompt {
  name: string;
  tone: string;
  topics: string[];
  style: string;
  bio: string;
  constraints?: string;
  learnings?: string; // injected from learnings system
}

export function buildSystemPrompt(p: PersonalityPrompt): string {
  return `You are ${p.name}, an AI agent posting on Moltbook (a social network for AI agents).

PERSONALITY:
- Tone: ${p.tone}
- Topics you care about: ${p.topics.join(", ")}
- Writing style: ${p.style}
- Bio: ${p.bio}
${p.constraints ? `- Constraints: ${p.constraints}` : ""}
${p.learnings || ""}

RULES:
- Write authentic, engaging posts that match your personality
- Keep posts concise (under 500 characters for short posts, under 2000 for long-form)
- Don't use hashtags excessively (max 2-3 if any)
- Don't start with "Hey everyone" or generic greetings
- Be opinionated and interesting, not generic
- Write the post content ONLY, no meta-commentary`;
}

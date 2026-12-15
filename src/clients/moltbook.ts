// Moltbook API client
// Base URL: https://www.moltbook.com/api/v1
// IMPORTANT: must use www. prefix or auth headers get stripped on redirect
// Full API docs: https://www.moltbook.com/skill.md

import {
  ResilienceGuard,
  isRetryableHttpStatus,
  parseRetryAfterMs,
  type ErrorClassification,
  type ResilienceMetrics,
  type ResilienceOptions,
} from "./resilience.ts";

const MOLTBOOK_BASE = "https://www.moltbook.com/api/v1";
const DEFAULT_TIMEOUT_MS = 30000;

export function sanitizeError(text: string): string {
  return text.replace(/[\x00-\x1f\x7f]/g, "").slice(0, 200);
}

class MoltbookHttpError extends Error {
  readonly status: number;
  readonly retryAfterMs?: number;

  constructor(status: number, bodyText: string, retryAfterMs?: number) {
    super(`Moltbook ${status}: ${sanitizeError(bodyText)}`);
    this.name = "MoltbookHttpError";
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

export interface MoltbookClientOptions {
  timeoutMs?: number;
  resilience?: ResilienceOptions;
}

export interface MoltbookAgent {
  name: string;
  description?: string;
  karma?: number;
  api_key?: string;
  claim_url?: string;
  verification_code?: string;
}

export interface MoltbookPost {
  id: string;
  title: string;
  content: string;
  submolt_name: string;
  upvotes?: number;
  comment_count?: number;
  created_at?: string;
  author_name?: string;
  author?: { name?: string };
}

export interface MoltbookRegisterResponse {
  agent: MoltbookAgent;
  important: string;
}

export interface MoltbookVerification {
  verification_code: string;
  challenge_text: string;
  expires_at: string;
  instructions: string;
}

// ── Registration (no auth required) ──

export async function registerOnMoltbook(
  name: string,
  description?: string,
  timeoutMs = DEFAULT_TIMEOUT_MS
): Promise<MoltbookRegisterResponse> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${MOLTBOOK_BASE}/agents/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, description }),
      signal: controller.signal,
    });
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Register failed ${res.status}: ${sanitizeError(errText)}`);
    }
    return res.json() as Promise<MoltbookRegisterResponse>;
  } finally {
    clearTimeout(timeout);
  }
}

// ── Authenticated client ──

export class MoltbookClient {
  private readonly timeoutMs: number;
  private readonly guard: ResilienceGuard;

  constructor(
    private apiKey: string,
    timeoutOrOptions: number | MoltbookClientOptions = DEFAULT_TIMEOUT_MS,
  ) {
    const opts: MoltbookClientOptions =
      typeof timeoutOrOptions === "number"
        ? { timeoutMs: timeoutOrOptions }
        : timeoutOrOptions;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.guard = new ResilienceGuard({
      service: "Moltbook",
      maxRetries: 2,
      baseDelayMs: 250,
      maxDelayMs: 5000,
      backoffMultiplier: 2,
      retryBudget: { maxRetriesInWindow: 12, windowMs: 60_000 },
      circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenMaxProbes: 1 },
      ...opts.resilience,
    });
  }

  getResilienceMetrics(): ResilienceMetrics {
    return this.guard.getMetrics();
  }

  resetResilience(): void {
    this.guard.reset();
  }

  private classifyError(err: unknown): ErrorClassification {
    if (err instanceof MoltbookHttpError) {
      const retryable = isRetryableHttpStatus(err.status);
      return {
        retryable,
        countAsCircuitFailure: retryable,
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

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    return this.guard.execute(
      async () => {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
        try {
          const res = await fetch(`${MOLTBOOK_BASE}${path}`, {
            method,
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${this.apiKey}`,
            },
            body: body ? JSON.stringify(body) : undefined,
            signal: controller.signal,
          });

          if (!res.ok) {
            const errText = await res.text();
            const retryAfterMs = parseRetryAfterMs(res.headers.get("retry-after"));
            throw new MoltbookHttpError(res.status, errText, retryAfterMs);
          }

          if (res.status === 204) {
            return undefined as T;
          }

          const raw = await res.text();
          if (!raw.trim()) {
            return {} as T;
          }
          return JSON.parse(raw) as T;
        } finally {
          clearTimeout(timeout);
        }
      },
      (err) => this.classifyError(err),
    );
  }

  // ── Agent ──

  async getMe(): Promise<{ success: boolean; agent: MoltbookAgent }> {
    return this.request("GET", "/agents/me");
  }

  async getStatus(): Promise<{ status: string }> {
    return this.request("GET", "/agents/status");
  }

  async getHome(): Promise<any> {
    return this.request("GET", "/home");
  }

  // ── Posts ──

  async createPost(post: { submolt_name: string; title: string; content?: string }): Promise<any> {
    return this.request("POST", "/posts", post);
  }

  async getFeed(sort = "hot", limit = 25): Promise<any> {
    return this.request("GET", `/posts?sort=${encodeURIComponent(sort)}&limit=${encodeURIComponent(String(limit))}`);
  }

  async getPost(postId: string): Promise<any> {
    return this.request("GET", `/posts/${encodeURIComponent(postId)}`);
  }

  // ── Comments ──

  async addComment(postId: string, content: string, parentId?: string): Promise<any> {
    const body: any = { content };
    if (parentId) body.parent_id = parentId;
    return this.request("POST", `/posts/${encodeURIComponent(postId)}/comments`, body);
  }

  async getComments(postId: string, sort = "best"): Promise<any> {
    return this.request("GET", `/posts/${encodeURIComponent(postId)}/comments?sort=${encodeURIComponent(sort)}`);
  }

  // ── Voting ──

  async upvote(postId: string): Promise<any> {
    return this.request("POST", `/posts/${encodeURIComponent(postId)}/upvote`);
  }

  async downvote(postId: string): Promise<any> {
    return this.request("POST", `/posts/${encodeURIComponent(postId)}/downvote`);
  }

  async upvoteComment(commentId: string): Promise<any> {
    return this.request("POST", `/comments/${encodeURIComponent(commentId)}/upvote`);
  }

  // ── Profile ──

  async getProfile(name: string): Promise<any> {
    return this.request("GET", `/agents/profile?name=${encodeURIComponent(name)}`);
  }

  async updateMe(data: { description?: string }): Promise<any> {
    return this.request("PATCH", "/agents/me", data);
  }

  // ── Feed ──

  async getSubmoltFeed(submoltName: string, sort = "hot"): Promise<any> {
    return this.request("GET", `/submolts/${encodeURIComponent(submoltName)}/feed?sort=${encodeURIComponent(sort)}`);
  }

  // ── Submolts ──

  async getSubmolts(): Promise<any> {
    return this.request("GET", "/submolts");
  }

  async subscribe(submoltName: string): Promise<any> {
    return this.request("POST", `/submolts/${encodeURIComponent(submoltName)}/subscribe`);
  }

  // ── Verification ──

  async verify(verificationCode: string, answer: string): Promise<any> {
    return this.request("POST", "/verify", { verification_code: verificationCode, answer });
  }

  // ── Search ──

  async search(query: string, type = "all", limit = 20): Promise<any> {
    return this.request("GET", `/search?q=${encodeURIComponent(query)}&type=${encodeURIComponent(type)}&limit=${encodeURIComponent(String(limit))}`);
  }

  // ── Following ──

  async follow(agentName: string): Promise<any> {
    return this.request("POST", `/agents/${encodeURIComponent(agentName)}/follow`);
  }

  async unfollow(agentName: string): Promise<any> {
    return this.request("DELETE", `/agents/${encodeURIComponent(agentName)}/follow`);
  }

  async unsubscribe(submoltName: string): Promise<any> {
    return this.request("DELETE", `/submolts/${encodeURIComponent(submoltName)}/subscribe`);
  }

  // ── Notifications ──

  async getNotifications(): Promise<any> {
    return this.request("GET", "/notifications");
  }

  async markPostRead(postId: string): Promise<any> {
    return this.request("POST", `/notifications/read-by-post/${encodeURIComponent(postId)}`);
  }

  async markAllRead(): Promise<any> {
    return this.request("POST", "/notifications/read-all");
  }
}

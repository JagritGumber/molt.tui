// Deterministic retry-budget, exponential backoff, and circuit-breaker guard
// shared by API clients (Moltbook, Z.ai).

export type CircuitState = "closed" | "open" | "half-open";

export interface RetryBudgetConfig {
  maxRetriesInWindow: number;
  windowMs: number;
}

export interface CircuitBreakerConfig {
  failureThreshold: number;
  cooldownMs: number;
  halfOpenMaxProbes?: number;
}

export interface ResilienceOptions {
  service?: string;
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  backoffMultiplier?: number;
  jitterRatio?: number;
  retryDelays?: number[];
  retryBudget?: RetryBudgetConfig;
  circuitBreaker?: CircuitBreakerConfig;
  clock?: () => number;
  sleep?: (ms: number) => Promise<void>;
  rng?: () => number;
}

export interface ErrorClassification {
  retryable: boolean;
  countAsCircuitFailure?: boolean;
  retryAfterMs?: number;
}

export interface ResilienceMetrics {
  service: string;
  circuitState: CircuitState;
  consecutiveFailures: number;
  openedAt: number | null;
  totalAttempts: number;
  totalRetries: number;
  retriesInWindow: number;
  retryBudgetRemaining: number;
  rejectedByCircuit: number;
  rejectedByBudget: number;
}

export class CircuitOpenError extends Error {
  readonly service: string;
  readonly retryAfterMs: number;

  constructor(service: string, retryAfterMs: number) {
    const safeMs = Math.max(0, Math.round(retryAfterMs));
    super(`${service} circuit breaker is open (retry after ${safeMs}ms)`);
    this.name = "CircuitOpenError";
    this.service = service;
    this.retryAfterMs = safeMs;
  }
}

export class RetryBudgetExceededError extends Error {
  readonly service: string;
  readonly lastError?: unknown;

  constructor(service: string, lastError?: unknown) {
    const detail = lastError instanceof Error ? `: ${lastError.message}` : "";
    super(`${service} retry budget exhausted${detail}`);
    this.name = "RetryBudgetExceededError";
    this.service = service;
    this.lastError = lastError;
  }
}

export function isRetryableHttpStatus(status: number): boolean {
  return status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  nowMs: number = Date.now(),
): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (!trimmed) return undefined;

  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.round(seconds * 1000);
    }
    return undefined;
  }

  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    return Math.max(0, parsedDate - nowMs);
  }
  return undefined;
}

export function computeBackoffDelay(
  retryIndex: number,
  opts: {
    baseDelayMs: number;
    maxDelayMs: number;
    backoffMultiplier: number;
    jitterRatio: number;
    retryDelays?: number[];
    retryAfterMs?: number;
    rng: () => number;
  },
): number {
  const maxDelay = Math.max(0, opts.maxDelayMs);
  if (opts.retryAfterMs !== undefined && Number.isFinite(opts.retryAfterMs) && opts.retryAfterMs >= 0) {
    return Math.min(maxDelay, Math.round(opts.retryAfterMs));
  }

  if (opts.retryDelays && retryIndex >= 0 && retryIndex < opts.retryDelays.length) {
    const explicit = opts.retryDelays[retryIndex]!;
    return Math.max(0, Math.min(maxDelay, Math.round(explicit)));
  }

  const safeIndex = Math.max(0, retryIndex);
  const raw = Math.min(maxDelay, Math.max(0, opts.baseDelayMs) * Math.pow(opts.backoffMultiplier, safeIndex));
  const jitter = Math.max(0, Math.min(1, opts.jitterRatio));
  if (jitter === 0 || raw === 0) {
    return Math.round(raw);
  }

  const sample = Math.max(0, Math.min(1, opts.rng()));
  const factor = 1 - jitter + 2 * jitter * sample;
  return Math.max(0, Math.min(maxDelay, Math.round(raw * factor)));
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class ResilienceGuard {
  private readonly service: string;
  private readonly maxRetries: number;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly backoffMultiplier: number;
  private readonly jitterRatio: number;
  private readonly retryDelays?: number[];
  private readonly budgetMax: number;
  private readonly budgetWindowMs: number;
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly halfOpenMaxProbes: number;
  private readonly clock: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly rng: () => number;

  private circuitState: CircuitState = "closed";
  private consecutiveFailures = 0;
  private openedAt: number | null = null;
  private halfOpenInFlight = 0;
  private retryTimestamps: number[] = [];
  private totalAttempts = 0;
  private totalRetries = 0;
  private rejectedByCircuit = 0;
  private rejectedByBudget = 0;

  constructor(options: ResilienceOptions = {}) {
    this.service = options.service?.trim() || "client";
    this.maxRetries =
      options.maxRetries !== undefined && Number.isInteger(options.maxRetries) && options.maxRetries >= 0
        ? options.maxRetries
        : 2;
    this.baseDelayMs =
      options.baseDelayMs !== undefined && Number.isFinite(options.baseDelayMs) && options.baseDelayMs >= 0
        ? options.baseDelayMs
        : 250;
    this.maxDelayMs =
      options.maxDelayMs !== undefined && Number.isFinite(options.maxDelayMs) && options.maxDelayMs >= 0
        ? options.maxDelayMs
        : 10_000;
    this.backoffMultiplier =
      options.backoffMultiplier !== undefined &&
      Number.isFinite(options.backoffMultiplier) &&
      options.backoffMultiplier >= 1
        ? options.backoffMultiplier
        : 2;
    this.jitterRatio =
      options.jitterRatio !== undefined && Number.isFinite(options.jitterRatio)
        ? Math.max(0, Math.min(1, options.jitterRatio))
        : 0;
    this.retryDelays = options.retryDelays;

    const budget = options.retryBudget ?? { maxRetriesInWindow: 12, windowMs: 60_000 };
    this.budgetMax = Math.max(0, Math.floor(budget.maxRetriesInWindow));
    this.budgetWindowMs = Math.max(1, Math.floor(budget.windowMs));

    const cb = options.circuitBreaker ?? { failureThreshold: 5, cooldownMs: 30_000, halfOpenMaxProbes: 1 };
    this.failureThreshold = Math.max(1, Math.floor(cb.failureThreshold));
    this.cooldownMs = Math.max(1, Math.floor(cb.cooldownMs));
    this.halfOpenMaxProbes = Math.max(1, Math.floor(cb.halfOpenMaxProbes ?? 1));

    this.clock = options.clock ?? (() => Date.now());
    this.sleep = options.sleep ?? defaultSleep;
    this.rng = options.rng ?? (() => Math.random());
  }

  private pruneRetryWindow(nowMs: number): void {
    const cutoff = nowMs - this.budgetWindowMs;
    let firstValid = 0;
    while (firstValid < this.retryTimestamps.length && this.retryTimestamps[firstValid]! <= cutoff) {
      firstValid++;
    }
    if (firstValid > 0) {
      this.retryTimestamps = this.retryTimestamps.slice(firstValid);
    }
  }

  private refreshCircuit(nowMs: number): void {
    if (this.circuitState === "open" && this.openedAt !== null) {
      if (nowMs - this.openedAt >= this.cooldownMs) {
        this.circuitState = "half-open";
        this.halfOpenInFlight = 0;
      }
    }
  }

  getCircuitState(): CircuitState {
    this.refreshCircuit(this.clock());
    return this.circuitState;
  }

  getMetrics(): ResilienceMetrics {
    const now = this.clock();
    this.refreshCircuit(now);
    this.pruneRetryWindow(now);
    return {
      service: this.service,
      circuitState: this.circuitState,
      consecutiveFailures: this.consecutiveFailures,
      openedAt: this.openedAt,
      totalAttempts: this.totalAttempts,
      totalRetries: this.totalRetries,
      retriesInWindow: this.retryTimestamps.length,
      retryBudgetRemaining: Math.max(0, this.budgetMax - this.retryTimestamps.length),
      rejectedByCircuit: this.rejectedByCircuit,
      rejectedByBudget: this.rejectedByBudget,
    };
  }

  reset(): void {
    this.circuitState = "closed";
    this.consecutiveFailures = 0;
    this.openedAt = null;
    this.halfOpenInFlight = 0;
    this.retryTimestamps = [];
    this.totalAttempts = 0;
    this.totalRetries = 0;
    this.rejectedByCircuit = 0;
    this.rejectedByBudget = 0;
  }

  async execute<T>(
    operation: (attempt: number, maxAttempts: number) => Promise<T>,
    classifyError: (err: unknown) => ErrorClassification,
  ): Promise<T> {
    const startNow = this.clock();
    this.refreshCircuit(startNow);

    if (this.circuitState === "open") {
      this.rejectedByCircuit++;
      const remaining = this.openedAt !== null ? Math.max(0, this.cooldownMs - (startNow - this.openedAt)) : this.cooldownMs;
      throw new CircuitOpenError(this.service, remaining);
    }

    const isHalfOpenProbe = this.circuitState === "half-open";
    if (isHalfOpenProbe) {
      if (this.halfOpenInFlight >= this.halfOpenMaxProbes) {
        this.rejectedByCircuit++;
        throw new CircuitOpenError(this.service, this.cooldownMs);
      }
      this.halfOpenInFlight++;
    }

    const maxAttempts = isHalfOpenProbe ? 1 : this.maxRetries + 1;

    try {
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        this.totalAttempts++;
        try {
          const result = await operation(attempt, maxAttempts);
          this.consecutiveFailures = 0;
          this.circuitState = "closed";
          this.openedAt = null;
          this.halfOpenInFlight = 0;
          return result;
        } catch (err: unknown) {
          const now = this.clock();
          const info = classifyError(err);
          const countFailure = info.countAsCircuitFailure ?? info.retryable;

          if (countFailure) {
            if (this.circuitState === "half-open") {
              this.circuitState = "open";
              this.openedAt = now;
              this.consecutiveFailures = this.failureThreshold;
              this.halfOpenInFlight = 0;
              throw err;
            }
            this.consecutiveFailures++;
            if (this.consecutiveFailures >= this.failureThreshold) {
              this.circuitState = "open";
              this.openedAt = now;
            }
          }

          if (!info.retryable || this.circuitState === "open" || attempt >= maxAttempts - 1) {
            throw err;
          }

          this.pruneRetryWindow(now);
          if (this.retryTimestamps.length >= this.budgetMax) {
            this.rejectedByBudget++;
            throw new RetryBudgetExceededError(this.service, err);
          }

          this.retryTimestamps.push(now);
          this.totalRetries++;

          const waitMs = computeBackoffDelay(attempt, {
            baseDelayMs: this.baseDelayMs,
            maxDelayMs: this.maxDelayMs,
            backoffMultiplier: this.backoffMultiplier,
            jitterRatio: this.jitterRatio,
            retryDelays: this.retryDelays,
            retryAfterMs: info.retryAfterMs,
            rng: this.rng,
          });
          if (waitMs > 0) {
            await this.sleep(waitMs);
          }
        }
      }

      throw new Error(`${this.service} request failed after retries`);
    } finally {
      if (isHalfOpenProbe && this.halfOpenInFlight > 0) {
        this.halfOpenInFlight--;
      }
    }
  }
}

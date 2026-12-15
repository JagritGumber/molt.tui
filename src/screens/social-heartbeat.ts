// Pure async heartbeat and periodic polling controllers extracted from the Social screen.
// Provides overlap prevention, exponential backoff, cancellation, and error-state transitions.

import { formatErrorMessage } from "./social-logic.ts";

export type TimerHandle = unknown;

export interface TimerScheduler {
  setTimeout: (fn: () => void, ms: number) => TimerHandle;
  clearTimeout: (handle: TimerHandle) => void;
}

export const defaultTimerScheduler: TimerScheduler = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export type LoopState = "idle" | "running" | "backing_off" | "stopped";

export interface HeartbeatIntervals {
  baseIntervalMs: number;
  maxBackoffMs?: number;
  backoffMultiplier?: number;
  engageEvery: number;
  postEvery: number;
  learnEvery: number;
}

export interface HeartbeatStatus {
  state: LoopState;
  tick: number;
  inFlight: boolean;
  consecutiveErrors: number;
  nextDelayMs: number;
  lastError: string | null;
  lastErrorPhase: string | null;
  lastTickAt: number | null;
}

export interface HeartbeatHandlers {
  checkHome: (signal: AbortSignal) => Promise<void>;
  autoEngage?: (signal: AbortSignal) => Promise<void>;
  autoPost?: (signal: AbortSignal) => Promise<void>;
  loadFeed?: (signal: AbortSignal) => Promise<void>;
  autoLearn?: (signal: AbortSignal) => Promise<void>;
  onError?: (phase: string, err: unknown, status: HeartbeatStatus) => void;
  onStateChange?: (status: HeartbeatStatus) => void;
}

export function computeBackoffDelayMs(
  consecutiveErrors: number,
  baseIntervalMs: number,
  maxBackoffMs: number,
  multiplier = 2,
): number {
  const safeBase = Math.max(1, baseIntervalMs);
  const safeMax = Math.max(safeBase, maxBackoffMs);
  if (consecutiveErrors <= 0) return safeBase;
  const safeMult = multiplier > 1 ? multiplier : 2;
  const computed = Math.round(safeBase * Math.pow(safeMult, consecutiveErrors));
  if (!Number.isFinite(computed)) return safeMax;
  return Math.min(safeMax, Math.max(safeBase, computed));
}

export class HeartbeatController {
  private readonly baseIntervalMs: number;
  private readonly maxBackoffMs: number;
  private readonly backoffMultiplier: number;
  private readonly engageEvery: number;
  private readonly postEvery: number;
  private readonly learnEvery: number;
  private readonly handlers: HeartbeatHandlers;
  private readonly scheduler: TimerScheduler;
  private readonly now: () => number;

  private state: LoopState = "idle";
  private tick = 0;
  private inFlight = false;
  private consecutiveErrors = 0;
  private nextDelayMs: number;
  private lastError: string | null = null;
  private lastErrorPhase: string | null = null;
  private lastTickAt: number | null = null;

  private timer: TimerHandle | null = null;
  private abortController: AbortController | null = null;
  private generation = 0;

  constructor(
    intervals: HeartbeatIntervals,
    handlers: HeartbeatHandlers,
    options?: { scheduler?: TimerScheduler; now?: () => number },
  ) {
    this.baseIntervalMs = Math.max(1, intervals.baseIntervalMs);
    this.maxBackoffMs = Math.max(
      this.baseIntervalMs,
      intervals.maxBackoffMs ?? this.baseIntervalMs * 8,
    );
    this.backoffMultiplier =
      intervals.backoffMultiplier && intervals.backoffMultiplier > 1
        ? intervals.backoffMultiplier
        : 2;
    this.engageEvery = Math.max(1, Math.floor(intervals.engageEvery));
    this.postEvery = Math.max(1, Math.floor(intervals.postEvery));
    this.learnEvery = Math.max(1, Math.floor(intervals.learnEvery));
    this.handlers = handlers;
    this.scheduler = options?.scheduler ?? defaultTimerScheduler;
    this.now = options?.now ?? Date.now;
    this.nextDelayMs = this.baseIntervalMs;
  }

  getStatus(): HeartbeatStatus {
    return {
      state: this.state,
      tick: this.tick,
      inFlight: this.inFlight,
      consecutiveErrors: this.consecutiveErrors,
      nextDelayMs: this.nextDelayMs,
      lastError: this.lastError,
      lastErrorPhase: this.lastErrorPhase,
      lastTickAt: this.lastTickAt,
    };
  }

  isRunning(): boolean {
    return this.state === "running" || this.state === "backing_off";
  }

  start(): void {
    if (this.isRunning()) return;
    this.generation += 1;
    this.abortController = new AbortController();
    this.tick = 0;
    this.consecutiveErrors = 0;
    this.lastError = null;
    this.lastErrorPhase = null;
    this.nextDelayMs = this.baseIntervalMs;
    this.setState("running");
    this.scheduleNext(this.generation, this.nextDelayMs);
  }

  stop(): void {
    if (this.state === "stopped" || this.state === "idle") {
      if (this.timer !== null) {
        this.scheduler.clearTimeout(this.timer);
        this.timer = null;
      }
      return;
    }
    this.generation += 1;
    if (this.timer !== null) {
      this.scheduler.clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
    this.inFlight = false;
    this.setState("stopped");
  }

  async runTickNow(): Promise<HeartbeatStatus> {
    if (!this.isRunning() || !this.abortController) {
      return this.getStatus();
    }
    if (this.inFlight) {
      return this.getStatus();
    }

    const runGen = this.generation;
    const signal = this.abortController.signal;
    this.inFlight = true;
    this.tick += 1;
    const currentTick = this.tick;

    let tickFailed = false;
    let firstError: unknown = null;
    let firstPhase: string | null = null;

    const runPhase = async (phase: string, fn?: (sig: AbortSignal) => Promise<void>) => {
      if (!fn || signal.aborted || runGen !== this.generation) return;
      try {
        await fn(signal);
      } catch (err) {
        if (signal.aborted || runGen !== this.generation) return;
        if (!tickFailed) {
          tickFailed = true;
          firstError = err;
          firstPhase = phase;
        }
      }
    };

    try {
      await runPhase("checkHome", this.handlers.checkHome);
      if (currentTick % this.engageEvery === 0) {
        await runPhase("autoEngage", this.handlers.autoEngage);
      }
      if (currentTick % this.postEvery === 0) {
        await runPhase("autoPost", this.handlers.autoPost);
        await runPhase("loadFeed", this.handlers.loadFeed);
      }
      if (currentTick % this.learnEvery === 0) {
        await runPhase("autoLearn", this.handlers.autoLearn);
      }
    } finally {
      if (runGen === this.generation && !signal.aborted) {
        this.inFlight = false;
        this.lastTickAt = this.now();
        if (tickFailed) {
          this.consecutiveErrors += 1;
          this.lastError = formatErrorMessage(firstError);
          this.lastErrorPhase = firstPhase;
          this.nextDelayMs = computeBackoffDelayMs(
            this.consecutiveErrors,
            this.baseIntervalMs,
            this.maxBackoffMs,
            this.backoffMultiplier,
          );
          this.setState("backing_off");
          this.handlers.onError?.(firstPhase ?? "tick", firstError, this.getStatus());
        } else {
          this.consecutiveErrors = 0;
          this.lastError = null;
          this.lastErrorPhase = null;
          this.nextDelayMs = this.baseIntervalMs;
          this.setState("running");
        }
        this.scheduleNext(runGen, this.nextDelayMs);
      }
    }

    return this.getStatus();
  }

  private scheduleNext(runGen: number, delayMs: number): void {
    if (runGen !== this.generation || !this.isRunning()) return;
    if (this.timer !== null) {
      this.scheduler.clearTimeout(this.timer);
      this.timer = null;
    }
    this.timer = this.scheduler.setTimeout(() => {
      this.timer = null;
      if (runGen !== this.generation || !this.isRunning()) return;
      this.runTickNow().catch(() => {});
    }, delayMs);
  }

  private setState(next: LoopState): void {
    const changed = this.state !== next;
    this.state = next;
    if (changed) {
      this.handlers.onStateChange?.(this.getStatus());
    }
  }
}

export interface PollConfig {
  initialDelayMs?: number;
  intervalMs: number;
  maxBackoffMs?: number;
  backoffMultiplier?: number;
}

export interface PollStatus {
  state: LoopState;
  runs: number;
  inFlight: boolean;
  consecutiveErrors: number;
  nextDelayMs: number;
  lastError: string | null;
}

export class PeriodicPollController {
  private readonly initialDelayMs: number;
  private readonly intervalMs: number;
  private readonly maxBackoffMs: number;
  private readonly backoffMultiplier: number;
  private readonly task: (signal: AbortSignal) => Promise<void>;
  private readonly onError?: (err: unknown, status: PollStatus) => void;
  private readonly onStateChange?: (status: PollStatus) => void;
  private readonly scheduler: TimerScheduler;

  private state: LoopState = "idle";
  private runs = 0;
  private inFlight = false;
  private consecutiveErrors = 0;
  private nextDelayMs: number;
  private lastError: string | null = null;
  private timer: TimerHandle | null = null;
  private abortController: AbortController | null = null;
  private generation = 0;

  constructor(
    config: PollConfig,
    task: (signal: AbortSignal) => Promise<void>,
    options?: {
      scheduler?: TimerScheduler;
      onError?: (err: unknown, status: PollStatus) => void;
      onStateChange?: (status: PollStatus) => void;
    },
  ) {
    this.intervalMs = Math.max(1, config.intervalMs);
    this.initialDelayMs = Math.max(0, config.initialDelayMs ?? this.intervalMs);
    this.maxBackoffMs = Math.max(this.intervalMs, config.maxBackoffMs ?? this.intervalMs * 4);
    this.backoffMultiplier =
      config.backoffMultiplier && config.backoffMultiplier > 1 ? config.backoffMultiplier : 2;
    this.task = task;
    this.scheduler = options?.scheduler ?? defaultTimerScheduler;
    this.onError = options?.onError;
    this.onStateChange = options?.onStateChange;
    this.nextDelayMs = this.initialDelayMs;
  }

  getStatus(): PollStatus {
    return {
      state: this.state,
      runs: this.runs,
      inFlight: this.inFlight,
      consecutiveErrors: this.consecutiveErrors,
      nextDelayMs: this.nextDelayMs,
      lastError: this.lastError,
    };
  }

  isRunning(): boolean {
    return this.state === "running" || this.state === "backing_off";
  }

  start(): void {
    if (this.isRunning()) return;
    this.generation += 1;
    this.abortController = new AbortController();
    this.consecutiveErrors = 0;
    this.lastError = null;
    this.nextDelayMs = this.initialDelayMs;
    this.setState("running");
    this.scheduleNext(this.generation, this.initialDelayMs);
  }

  stop(): void {
    if (this.state === "stopped" || this.state === "idle") {
      if (this.timer !== null) {
        this.scheduler.clearTimeout(this.timer);
        this.timer = null;
      }
      return;
    }
    this.generation += 1;
    if (this.timer !== null) {
      this.scheduler.clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
    this.inFlight = false;
    this.setState("stopped");
  }

  async runOnceNow(): Promise<PollStatus> {
    if (!this.isRunning() || !this.abortController || this.inFlight) {
      return this.getStatus();
    }
    const runGen = this.generation;
    const signal = this.abortController.signal;
    this.inFlight = true;
    this.runs += 1;

    try {
      await this.task(signal);
      if (runGen === this.generation && !signal.aborted) {
        this.inFlight = false;
        this.consecutiveErrors = 0;
        this.lastError = null;
        this.nextDelayMs = this.intervalMs;
        this.setState("running");
        this.scheduleNext(runGen, this.nextDelayMs);
      }
    } catch (err) {
      if (runGen === this.generation && !signal.aborted) {
        this.inFlight = false;
        this.consecutiveErrors += 1;
        this.lastError = formatErrorMessage(err);
        this.nextDelayMs = computeBackoffDelayMs(
          this.consecutiveErrors,
          this.intervalMs,
          this.maxBackoffMs,
          this.backoffMultiplier,
        );
        this.setState("backing_off");
        this.onError?.(err, this.getStatus());
        this.scheduleNext(runGen, this.nextDelayMs);
      }
    }

    return this.getStatus();
  }

  private scheduleNext(runGen: number, delayMs: number): void {
    if (runGen !== this.generation || !this.isRunning()) return;
    if (this.timer !== null) {
      this.scheduler.clearTimeout(this.timer);
      this.timer = null;
    }
    this.timer = this.scheduler.setTimeout(() => {
      this.timer = null;
      if (runGen !== this.generation || !this.isRunning()) return;
      this.runOnceNow().catch(() => {});
    }, delayMs);
  }

  private setState(next: LoopState): void {
    const changed = this.state !== next;
    this.state = next;
    if (changed) {
      this.onStateChange?.(this.getStatus());
    }
  }
}

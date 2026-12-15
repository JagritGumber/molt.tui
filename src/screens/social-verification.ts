// Pure async verification-flow controller extracted from the Social screen.
// Handles local challenge solving, LLM fallback, transient retry backoff, and cancellation.

import { formatErrorMessage, solveChallenge, type ActivityStatus } from "./social-logic.ts";

export interface VerificationChallenge {
  challenge_text: string;
  verification_code: string;
}

export type VerificationState =
  | "idle"
  | "solving_local"
  | "solving_llm"
  | "submitting"
  | "retrying"
  | "verified"
  | "failed"
  | "cancelled";

export type VerificationFailureReason =
  | "invalid_challenge"
  | "no_llm"
  | "llm_non_numeric"
  | "llm_error"
  | "verify_error"
  | "cancelled";

export interface VerificationResult {
  ok: boolean;
  state: VerificationState;
  method?: "parser" | "llm";
  answer?: string;
  attempts: number;
  reason?: VerificationFailureReason;
  error?: string;
}

export interface VerificationMessage {
  role: "system" | "user";
  content: string;
}

export interface VerificationDeps {
  verify: (code: string, answer: string) => Promise<unknown>;
  solveWithLlm?: (messages: VerificationMessage[]) => Promise<string>;
  signal?: AbortSignal;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  maxChallengeLength?: number;
  maxVerifyAttempts?: number;
  retryBaseDelayMs?: number;
  maxRetryDelayMs?: number;
  isRetryableError?: (err: unknown) => boolean;
  onStateChange?: (state: VerificationState, detail?: string) => void;
  onLog?: (detail: string, status: ActivityStatus) => void;
}

const DEFAULT_MAX_CHALLENGE_LEN = 2000;
const DEFAULT_MAX_VERIFY_ATTEMPTS = 2;
const DEFAULT_RETRY_BASE_MS = 250;
const DEFAULT_MAX_RETRY_MS = 2_000;

export const VERIFICATION_LLM_SYSTEM_PROMPT = `Solve obfuscated math word problems. The text has alternating caps and random symbols; ignore formatting.
STEPS: 1) Decode to plain English 2) Find the numbers (words like "thirty two" = 32) 3) Find the operation (doubles=x2, accelerates by=+, slows by=-, halves=/2) 4) Compute
Example: "tWeNtY ThReE aCcElErAtEs bY sEvEn" -> 23+7=30.00
Example: "ThIrTy TwO dOuBlEs" -> 32x2=64.00
Respond with ONLY the number with 2 decimal places. Nothing else.`;

export function parseVerificationNumber(raw: string): number | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.trim().replace(/[^0-9.\-]/g, "");
  if (!cleaned) return null;
  const num = Number.parseFloat(cleaned);
  return Number.isFinite(num) ? num : null;
}

export function defaultIsRetryableVerifyError(err: unknown): boolean {
  const msg = formatErrorMessage(err, 200).toLowerCase();
  if (/\b(400|401|403|404|422)\b/.test(msg)) return false;
  if (msg.includes("invalid") || msg.includes("incorrect") || msg.includes("expired")) {
    return false;
  }
  return true;
}

export function cancellableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  const safeMs = Math.max(0, ms);
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, safeMs);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function runVerificationFlow(
  verification: VerificationChallenge,
  deps: VerificationDeps,
): Promise<VerificationResult> {
  const signal = deps.signal;
  const sleepFn = deps.sleep ?? cancellableSleep;
  const maxLen = deps.maxChallengeLength ?? DEFAULT_MAX_CHALLENGE_LEN;
  const maxAttempts = Math.max(1, deps.maxVerifyAttempts ?? DEFAULT_MAX_VERIFY_ATTEMPTS);
  const retryBaseMs = Math.max(0, deps.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_MS);
  const maxRetryMs = Math.max(retryBaseMs, deps.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_MS);
  const isRetryable = deps.isRetryableError ?? defaultIsRetryableVerifyError;

  const setState = (state: VerificationState, detail?: string) => {
    deps.onStateChange?.(state, detail);
  };
  const log = (detail: string, status: ActivityStatus = "ok") => {
    deps.onLog?.(detail, status);
  };

  if (signal?.aborted) {
    setState("cancelled");
    return { ok: false, state: "cancelled", attempts: 0, reason: "cancelled" };
  }

  const challenge = verification.challenge_text;
  const code = verification.verification_code;
  if (!challenge || !code || challenge.length > maxLen) {
    log("invalid challenge", "fail");
    setState("failed", "invalid challenge");
    return {
      ok: false,
      state: "failed",
      attempts: 0,
      reason: "invalid_challenge",
      error: "invalid challenge",
    };
  }

  setState("solving_local");
  const parsed = solveChallenge(challenge);
  let method: "parser" | "llm" = "parser";
  let answer: string | null = null;

  if (parsed !== null && Number.isFinite(parsed)) {
    answer = parsed.toFixed(2);
  } else {
    if (!deps.solveWithLlm) {
      log("parser failed + no ZAI", "fail");
      setState("failed", "no_llm");
      return {
        ok: false,
        state: "failed",
        attempts: 0,
        reason: "no_llm",
        error: "parser failed + no ZAI",
      };
    }

    method = "llm";
    setState("solving_llm");
    log("parser missed, trying LLM...", "pending");
    let raw: string;
    try {
      raw = await deps.solveWithLlm([
        { role: "system", content: VERIFICATION_LLM_SYSTEM_PROMPT },
        { role: "user", content: challenge },
      ]);
    } catch (err) {
      if (signal?.aborted) {
        setState("cancelled");
        return { ok: false, state: "cancelled", method, attempts: 0, reason: "cancelled" };
      }
      const message = formatErrorMessage(err);
      log(message, "fail");
      setState("failed", message);
      return {
        ok: false,
        state: "failed",
        method,
        attempts: 0,
        reason: "llm_error",
        error: message,
      };
    }

    if (signal?.aborted) {
      setState("cancelled");
      return { ok: false, state: "cancelled", method, attempts: 0, reason: "cancelled" };
    }

    const num = parseVerificationNumber(raw);
    if (num === null) {
      const detail = `LLM non-numeric: "${String(raw ?? "").trim()}"`;
      log(detail, "fail");
      setState("failed", detail);
      return {
        ok: false,
        state: "failed",
        method,
        attempts: 0,
        reason: "llm_non_numeric",
        error: detail,
      };
    }
    answer = num.toFixed(2);
  }

  let attempts = 0;
  let lastErr = "verify failed";

  while (attempts < maxAttempts) {
    if (signal?.aborted) {
      setState("cancelled");
      return { ok: false, state: "cancelled", method, answer, attempts, reason: "cancelled" };
    }

    attempts += 1;
    setState("submitting", `attempt ${attempts}/${maxAttempts}`);
    try {
      await deps.verify(code, answer);
      if (signal?.aborted) {
        setState("cancelled");
        return { ok: false, state: "cancelled", method, answer, attempts, reason: "cancelled" };
      }
      log(method === "parser" ? `parsed: ${answer}` : `LLM: ${answer}`, "ok");
      setState("verified", answer);
      return { ok: true, state: "verified", method, answer, attempts };
    } catch (err) {
      if (signal?.aborted) {
        setState("cancelled");
        return { ok: false, state: "cancelled", method, answer, attempts, reason: "cancelled" };
      }
      lastErr = formatErrorMessage(err);
      const canRetry = attempts < maxAttempts && isRetryable(err);
      if (!canRetry) {
        log(lastErr, "fail");
        setState("failed", lastErr);
        return {
          ok: false,
          state: "failed",
          method,
          answer,
          attempts,
          reason: "verify_error",
          error: lastErr,
        };
      }

      const backoffMs = Math.min(maxRetryMs, Math.round(retryBaseMs * Math.pow(2, attempts - 1)));
      setState("retrying", `backoff ${backoffMs}ms`);
      log(`retry ${attempts}/${maxAttempts - 1} after error: ${lastErr}`, "pending");
      await sleepFn(backoffMs, signal);
    }
  }

  log(lastErr, "fail");
  setState("failed", lastErr);
  return {
    ok: false,
    state: "failed",
    method,
    answer,
    attempts,
    reason: "verify_error",
    error: lastErr,
  };
}

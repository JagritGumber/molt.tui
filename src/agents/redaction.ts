// Deterministic secret, token, and cookie redaction middleware for transcripts and exporters.

import type { SessionEvent } from "./session-recorder.ts";

export const DEFAULT_REDACTION_PLACEHOLDER = "[REDACTED]";

export interface RedactionOptions {
  placeholder?: string;
  extraKeys?: readonly string[];
  extraPatterns?: readonly RegExp[];
  extraSecrets?: readonly string[];
}

export type SessionEventMiddleware = (event: SessionEvent) => SessionEvent;

const SAFE_KEY_ALLOWLIST = new Set<string>([
  "sessionid",
  "tokencount",
  "maxtokens",
  "prompttokens",
  "completiontokens",
  "totaltokens",
  "inputtokens",
  "outputtokens",
  "cachedtokens",
  "trendkey",
  "patternkey",
  "key",
  "keys",
  "keybinding",
  "keymap",
  "cookiecount",
]);

const EXACT_SENSITIVE_KEYS = new Set<string>([
  "authorization",
  "proxyauthorization",
  "cookie",
  "setcookie",
  "cookies",
  "apikey",
  "xapikey",
  "zaiapikey",
  "moltbookapikey",
  "openaiapikey",
  "anthropicapikey",
  "token",
  "accesstoken",
  "refreshtoken",
  "idtoken",
  "authtoken",
  "bearertoken",
  "sessiontoken",
  "csrftoken",
  "xsrftoken",
  "xauthtoken",
  "xcsrftoken",
  "ct0",
  "twid",
  "kdt",
  "secret",
  "clientsecret",
  "apisecret",
  "appsecret",
  "signingsecret",
  "webhooksecret",
  "password",
  "passwd",
  "pwd",
  "passphrase",
  "privatekey",
  "sshkey",
  "credentials",
  "credential",
  "jwt",
]);

const SENSITIVE_KEY_SUFFIXES = [
  "apikey",
  "secret",
  "password",
  "passwd",
  "passphrase",
  "privatekey",
  "accesstoken",
  "refreshtoken",
  "idtoken",
  "authtoken",
  "bearertoken",
  "sessiontoken",
  "csrftoken",
  "xsrftoken",
  "cookie",
  "cookies",
] as const;

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "");
}

export function isSensitiveKey(key: string, extraKeys?: readonly string[]): boolean {
  const normalized = normalizeKey(key);
  if (!normalized) return false;
  if (extraKeys && extraKeys.some((candidate) => normalizeKey(candidate) === normalized)) {
    return true;
  }
  if (SAFE_KEY_ALLOWLIST.has(normalized)) return false;
  if (EXACT_SENSITIVE_KEYS.has(normalized)) return true;
  return SENSITIVE_KEY_SUFFIXES.some((suffix) => normalized.endsWith(suffix));
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function ensureGlobalFlag(re: RegExp): RegExp {
  const flags = re.flags.includes("g") ? re.flags : `${re.flags}g`;
  return new RegExp(re.source, flags);
}

const PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const AUTH_HEADER_RE =
  /(\b(?:proxy-)?authorization\s*:\s*)(?:bearer|basic|token|digest)\s+[^\s,;'"`]+/gi;
const COOKIE_HEADER_RE = /(\b(?:set-)?cookie\s*:\s*)[^\r\n]+/gi;
const API_KEY_HEADER_RE =
  /(\b(?:x-api-key|x-auth-token|x-csrf-token|api-key)\s*:\s*)[^\s,;'"`]+/gi;
const BEARER_OR_BASIC_RE = /(\b(?:bearer|basic)\s+)[A-Za-z0-9._~+/=-]{8,}/gi;
const URL_USERINFO_RE = /(\bhttps?:\/\/)([^:@\s/]+):([^@\s/]+)@/gi;
const QUERY_SECRET_RE =
  /([?&](?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|session[_-]?token|token|secret|password|passwd|ct0|cookie)=)([^&#\s]+)/gi;
const COOKIE_ASSIGNMENT_RE =
  /(\b(?:auth_token|ct0|twid|kdt|session_?id|csrftoken|xsrf_token|token)\s*=\s*["']?)([^\s;,"'&}\]]+)/gi;
const KV_SECRET_RE =
  /(\b(?:api_?key|zai_?api_?key|moltbook_?api_?key|auth_?token|access_?token|refresh_?token|id_?token|bearer_?token|session_?token|client_?secret|private_?key|password|passwd|secret)\s*[:=]\s*["']?)([^\s;,"'&}\]]+)/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b/g;
const SK_TOKEN_RE = /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}\b/g;
const GITHUB_TOKEN_RE = /\b(?:(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,})\b/g;
const SLACK_TOKEN_RE = /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g;
const GOOGLE_API_KEY_RE = /\bAIza[0-9A-Za-z_-]{20,}\b/g;
const AWS_KEY_RE = /\bAKIA[0-9A-Z]{16}\b/g;

export function redactString(input: string, options: RedactionOptions = {}): string {
  if (!input) return input;
  const placeholder = options.placeholder ?? DEFAULT_REDACTION_PLACEHOLDER;
  let out = input;

  if (options.extraSecrets && options.extraSecrets.length > 0) {
    const sortedSecrets = [...new Set(options.extraSecrets.filter((s) => s.length > 0))].sort(
      (a, b) => b.length - a.length || a.localeCompare(b),
    );
    for (const secret of sortedSecrets) {
      out = out.replace(new RegExp(escapeRegExp(secret), "g"), placeholder);
    }
  }

  out = out.replace(PEM_PRIVATE_KEY_RE, placeholder);
  out = out.replace(AUTH_HEADER_RE, `$1${placeholder}`);
  out = out.replace(COOKIE_HEADER_RE, `$1${placeholder}`);
  out = out.replace(API_KEY_HEADER_RE, `$1${placeholder}`);
  out = out.replace(BEARER_OR_BASIC_RE, `$1${placeholder}`);
  out = out.replace(URL_USERINFO_RE, `$1${placeholder}:${placeholder}@`);
  out = out.replace(QUERY_SECRET_RE, `$1${placeholder}`);
  out = out.replace(COOKIE_ASSIGNMENT_RE, `$1${placeholder}`);
  out = out.replace(KV_SECRET_RE, `$1${placeholder}`);
  out = out.replace(JWT_RE, placeholder);
  out = out.replace(SK_TOKEN_RE, placeholder);
  out = out.replace(GITHUB_TOKEN_RE, placeholder);
  out = out.replace(SLACK_TOKEN_RE, placeholder);
  out = out.replace(GOOGLE_API_KEY_RE, placeholder);
  out = out.replace(AWS_KEY_RE, placeholder);

  if (options.extraPatterns && options.extraPatterns.length > 0) {
    for (const pattern of options.extraPatterns) {
      out = out.replace(ensureGlobalFlag(pattern), placeholder);
    }
  }

  return out;
}

function redactRecursive(
  value: unknown,
  options: RedactionOptions,
  insideSensitive: boolean,
): unknown {
  const placeholder = options.placeholder ?? DEFAULT_REDACTION_PLACEHOLDER;

  if (value === null || value === undefined) {
    return value;
  }
  if (typeof value === "string") {
    if (insideSensitive) {
      return value.length > 0 ? placeholder : "";
    }
    return redactString(value, options);
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return insideSensitive ? placeholder : value;
  }
  if (value instanceof Date) {
    return insideSensitive
      ? placeholder
      : Number.isFinite(value.getTime())
        ? value.toISOString()
        : null;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactRecursive(item, options, insideSensitive));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record).sort()) {
      const child = record[key];
      if (child === undefined) continue;
      const sensitive = insideSensitive || isSensitiveKey(key, options.extraKeys);
      out[key] = redactRecursive(child, options, sensitive);
    }
    return out;
  }
  return insideSensitive ? placeholder : redactString(String(value), options);
}

export function redactValue<T>(value: T, options: RedactionOptions = {}): T {
  return redactRecursive(value, options, false) as T;
}

export function redactSessionEvent(
  event: SessionEvent,
  options: RedactionOptions = {},
): SessionEvent {
  return {
    seq: event.seq,
    ts: event.ts,
    sessionId: event.sessionId,
    kind: event.kind,
    actor: redactString(event.actor, options),
    summary: redactString(event.summary, options),
    payload: redactValue(event.payload, options),
  };
}

export function createRedactionMiddleware(
  options: RedactionOptions = {},
): SessionEventMiddleware {
  return (event: SessionEvent) => redactSessionEvent(event, options);
}

export function applySessionMiddleware(
  event: SessionEvent,
  middlewares: readonly SessionEventMiddleware[],
): SessionEvent {
  let current = event;
  for (const mw of middlewares) {
    current = mw(current);
  }
  return current;
}

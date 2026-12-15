"""Deterministic secret, token, and cookie redaction middleware for Python transcripts.

Mirrors src/agents/redaction.ts so JSONL and Markdown transcript exports never
leak API keys, Bearer/Basic tokens, cookies, JWTs, URL credentials, or private keys.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Callable, Optional, Pattern, Sequence

DEFAULT_REDACTION_PLACEHOLDER = "[REDACTED]"

SessionEventMiddleware = Callable[[dict[str, Any]], dict[str, Any]]


@dataclass(frozen=True)
class RedactionConfig:
    placeholder: str = DEFAULT_REDACTION_PLACEHOLDER
    extra_keys: tuple[str, ...] = ()
    extra_patterns: tuple[Pattern[str], ...] = ()
    extra_secrets: tuple[str, ...] = ()


SAFE_KEY_ALLOWLIST = frozenset(
    {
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
    }
)

EXACT_SENSITIVE_KEYS = frozenset(
    {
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
    }
)

SENSITIVE_KEY_SUFFIXES = (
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
)

_PEM_PRIVATE_KEY_RE = re.compile(
    r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----"
)
_AUTH_HEADER_RE = re.compile(
    r"(\b(?:proxy-)?authorization\s*:\s*)(?:bearer|basic|token|digest)\s+[^\s,;\"'`]+",
    re.IGNORECASE,
)
_COOKIE_HEADER_RE = re.compile(r"(\b(?:set-)?cookie\s*:\s*)[^\r\n]+", re.IGNORECASE)
_API_KEY_HEADER_RE = re.compile(
    r"(\b(?:x-api-key|x-auth-token|x-csrf-token|api-key)\s*:\s*)[^\s,;\"'`]+",
    re.IGNORECASE,
)
_BEARER_OR_BASIC_RE = re.compile(
    r"(\b(?:bearer|basic)\s+)[A-Za-z0-9._~+/=-]{8,}",
    re.IGNORECASE,
)
_URL_USERINFO_RE = re.compile(r"(\bhttps?://)([^:@\s/]+):([^@\s/]+)@", re.IGNORECASE)
_QUERY_SECRET_RE = re.compile(
    r"([?&](?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|session[_-]?token|token|secret|password|passwd|ct0|cookie)=)([^&#\s]+)",
    re.IGNORECASE,
)
_COOKIE_ASSIGNMENT_RE = re.compile(
    r"(\b(?:auth_token|ct0|twid|kdt|session_?id|csrftoken|xsrf_token|token)\s*=\s*[\"']?)([^\s;,\"'&}\]]+)",
    re.IGNORECASE,
)
_KV_SECRET_RE = re.compile(
    r"(\b(?:api_?key|zai_?api_?key|moltbook_?api_?key|auth_?token|access_?token|refresh_?token|id_?token|bearer_?token|session_?token|client_?secret|private_?key|password|passwd|secret)\s*[:=]\s*[\"']?)([^\s;,\"'&}\]]+)",
    re.IGNORECASE,
)
_JWT_RE = re.compile(r"\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b")
_SK_TOKEN_RE = re.compile(r"\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}\b")
_GITHUB_TOKEN_RE = re.compile(
    r"\b(?:(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,})\b"
)
_SLACK_TOKEN_RE = re.compile(r"\bxox[baprs]-[A-Za-z0-9-]{10,}\b")
_GOOGLE_API_KEY_RE = re.compile(r"\bAIza[0-9A-Za-z_-]{20,}\b")
_AWS_KEY_RE = re.compile(r"\bAKIA[0-9A-Z]{16}\b")


def _normalize_key(key: str) -> str:
    return re.sub(r"[^a-z0-9]", "", key.lower())


def is_sensitive_key(key: str, extra_keys: Sequence[str] = ()) -> bool:
    normalized = _normalize_key(str(key))
    if not normalized:
        return False
    if extra_keys and any(_normalize_key(candidate) == normalized for candidate in extra_keys):
        return True
    if normalized in SAFE_KEY_ALLOWLIST:
        return False
    if normalized in EXACT_SENSITIVE_KEYS:
        return True
    return any(normalized.endswith(suffix) for suffix in SENSITIVE_KEY_SUFFIXES)


def redact_string(text: str, config: Optional[RedactionConfig] = None) -> str:
    if not text:
        return text
    cfg = config or RedactionConfig()
    placeholder = cfg.placeholder
    out = text

    if cfg.extra_secrets:
        sorted_secrets = sorted(
            {s for s in cfg.extra_secrets if s},
            key=lambda s: (-len(s), s),
        )
        for secret in sorted_secrets:
            out = out.replace(secret, placeholder)

    out = _PEM_PRIVATE_KEY_RE.sub(lambda _: placeholder, out)
    out = _AUTH_HEADER_RE.sub(lambda m: f"{m.group(1)}{placeholder}", out)
    out = _COOKIE_HEADER_RE.sub(lambda m: f"{m.group(1)}{placeholder}", out)
    out = _API_KEY_HEADER_RE.sub(lambda m: f"{m.group(1)}{placeholder}", out)
    out = _BEARER_OR_BASIC_RE.sub(lambda m: f"{m.group(1)}{placeholder}", out)
    out = _URL_USERINFO_RE.sub(lambda m: f"{m.group(1)}{placeholder}:{placeholder}@", out)
    out = _QUERY_SECRET_RE.sub(lambda m: f"{m.group(1)}{placeholder}", out)
    out = _COOKIE_ASSIGNMENT_RE.sub(lambda m: f"{m.group(1)}{placeholder}", out)
    out = _KV_SECRET_RE.sub(lambda m: f"{m.group(1)}{placeholder}", out)
    out = _JWT_RE.sub(lambda _: placeholder, out)
    out = _SK_TOKEN_RE.sub(lambda _: placeholder, out)
    out = _GITHUB_TOKEN_RE.sub(lambda _: placeholder, out)
    out = _SLACK_TOKEN_RE.sub(lambda _: placeholder, out)
    out = _GOOGLE_API_KEY_RE.sub(lambda _: placeholder, out)
    out = _AWS_KEY_RE.sub(lambda _: placeholder, out)

    for pattern in cfg.extra_patterns:
        out = pattern.sub(lambda _: placeholder, out)

    return out


def _redact_recursive(value: Any, config: RedactionConfig, inside_sensitive: bool) -> Any:
    placeholder = config.placeholder
    if value is None:
        return None
    if isinstance(value, str):
        if inside_sensitive:
            return placeholder if value else ""
        return redact_string(value, config)
    if isinstance(value, (bool, int, float)):
        return placeholder if inside_sensitive else value
    if isinstance(value, datetime):
        if inside_sensitive:
            return placeholder
        dt = value if value.tzinfo is not None else value.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")
    if isinstance(value, (list, tuple)):
        return [_redact_recursive(item, config, inside_sensitive) for item in value]
    if isinstance(value, dict):
        result: dict[str, Any] = {}
        for k, v in sorted(value.items(), key=lambda kv: str(kv[0])):
            key_str = str(k)
            sensitive = inside_sensitive or is_sensitive_key(key_str, config.extra_keys)
            result[key_str] = _redact_recursive(v, config, sensitive)
        return result
    return placeholder if inside_sensitive else redact_string(str(value), config)


def redact_value(value: Any, config: Optional[RedactionConfig] = None) -> Any:
    return _redact_recursive(value, config or RedactionConfig(), False)


def redact_session_event(
    event: dict[str, Any], config: Optional[RedactionConfig] = None
) -> dict[str, Any]:
    cfg = config or RedactionConfig()
    payload = event.get("payload")
    clean_payload = redact_value(payload, cfg) if isinstance(payload, dict) else {}
    return {
        "seq": event["seq"],
        "ts": event["ts"],
        "sessionId": event["sessionId"],
        "kind": event["kind"],
        "actor": redact_string(str(event["actor"]), cfg),
        "summary": redact_string(str(event["summary"]), cfg),
        "payload": clean_payload,
    }


def create_redaction_middleware(
    config: Optional[RedactionConfig] = None,
) -> SessionEventMiddleware:
    cfg = config or RedactionConfig()

    def _middleware(event: dict[str, Any]) -> dict[str, Any]:
        return redact_session_event(event, cfg)

    return _middleware


def apply_session_middleware(
    event: dict[str, Any], middlewares: Sequence[SessionEventMiddleware]
) -> dict[str, Any]:
    current = event
    for mw in middlewares:
        current = mw(current)
    return current

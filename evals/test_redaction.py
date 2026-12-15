"""Deterministic tests for Python secret/token/cookie redaction middleware."""

from __future__ import annotations

import copy
from pathlib import Path

from agents.core.redaction import (
    DEFAULT_REDACTION_PLACEHOLDER,
    RedactionConfig,
    create_redaction_middleware,
    is_sensitive_key,
    redact_string,
    redact_value,
)
from agents.core.session_recorder import (
    SessionRecorder,
    export_session_jsonl,
    export_session_markdown,
)


def _step_clock(start_ms: float = 1_735_689_600_000.0):
    state = {"now": start_ms}

    def _tick() -> float:
        val = state["now"]
        state["now"] += 1_000.0
        return val

    return _tick


class TestPythonRedactionMiddleware:
    def test_classifies_sensitive_keys_and_preserves_safe_telemetry_keys(self):
        assert is_sensitive_key("authorization")
        assert is_sensitive_key("X-API-Key")
        assert is_sensitive_key("zaiApiKey")
        assert is_sensitive_key("moltbookApiKey")
        assert is_sensitive_key("Set-Cookie")
        assert is_sensitive_key("auth_token")
        assert is_sensitive_key("ct0")
        assert is_sensitive_key("client_secret")
        assert is_sensitive_key("custom_vault_key", extra_keys=("custom_vault_key",))

        assert not is_sensitive_key("sessionId")
        assert not is_sensitive_key("tokenCount")
        assert not is_sensitive_key("max_tokens")
        assert not is_sensitive_key("prompt_tokens")
        assert not is_sensitive_key("completion_tokens")
        assert not is_sensitive_key("trend_key")

    def test_redacts_tokens_cookies_headers_urls_jwts_and_pems(self):
        fake_jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTEyMyJ9.signature_payload_98765"
        fake_sk = "sk-proj-abc1234567890XYZ987"
        fake_gh = "ghp_1234567890abcdefABCDEF1234"
        fake_slack = "xoxb-1234567890-abcdef123456"
        fake_pem = (
            "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAtoken\n-----END RSA PRIVATE KEY-----"
        )
        raw = "\n".join(
            [
                f"Authorization: Bearer {fake_sk}",
                "Cookie: auth_token=x_auth_999888; ct0=csrf_777666; twid=u%3D12345",
                "X-Api-Key: secret-header-key-111",
                "url=https://admin:superpass@api.example.com/v1?api_key=query_secret_222&token=tok_333&ok=1",
                f"jwt={fake_jwt}",
                f"gh={fake_gh} slack={fake_slack}",
                fake_pem,
            ]
        )

        redacted = redact_string(raw)
        for leak in (
            fake_sk,
            "x_auth_999888",
            "csrf_777666",
            "secret-header-key-111",
            "superpass",
            "query_secret_222",
            "tok_333",
            fake_jwt,
            fake_gh,
            fake_slack,
            "MIIEowIBAAKCAQEAtoken",
        ):
            assert leak not in redacted
        assert "ok=1" in redacted
        assert DEFAULT_REDACTION_PLACEHOLDER in redacted
        assert redact_string(raw) == redacted

    def test_recursive_value_redaction_is_immutable(self):
        raw = {
            "sessionId": "sess-py-1",
            "token_count": 88,
            "headers": {
                "Authorization": "Bearer top-secret-bearer-token-99",
                "Cookie": "auth_token=cookie_secret_abc; ct0=ct0_secret_xyz",
                "Content-Type": "application/json",
            },
            "cookies": {
                "auth_token": "raw_auth_1",
                "custom_session": "raw_custom_2",
            },
            "config": {
                "zaiApiKey": "zai-live-key-999999999",
                "moltbookApiKey": "",
                "zaiModel": "GLM-4.7-FlashX",
            },
            "notes": ["safe note", "api_key=inline_secret_value"],
        }
        original = copy.deepcopy(raw)
        cleaned = redact_value(raw)

        assert raw == original
        assert cleaned["sessionId"] == "sess-py-1"
        assert cleaned["token_count"] == 88
        assert cleaned["headers"]["Content-Type"] == "application/json"
        assert cleaned["headers"]["Authorization"] == "[REDACTED]"
        assert cleaned["headers"]["Cookie"] == "[REDACTED]"
        assert cleaned["cookies"]["auth_token"] == "[REDACTED]"
        assert cleaned["cookies"]["custom_session"] == "[REDACTED]"
        assert cleaned["config"]["zaiApiKey"] == "[REDACTED]"
        assert cleaned["config"]["moltbookApiKey"] == ""
        assert cleaned["config"]["zaiModel"] == "GLM-4.7-FlashX"
        assert cleaned["notes"] == ["safe note", "api_key=[REDACTED]"]

    def test_session_recorder_and_exporters_redact_by_default(self, tmp_path: Path):
        secret_key = "sk-live-secret999888777666"
        secret_cookie = "auth_token=deadbeef123456; ct0=cafebabe654321"

        rec = SessionRecorder(
            session_id="py-redacted-run",
            clock=_step_clock(),
            metadata={"zaiApiKey": secret_key, "mode": "offline"},
            base_dir=tmp_path,
        )
        rec.record(
            "llm_call",
            "zai",
            f"POST /chat Authorization: Bearer {secret_key} Cookie: {secret_cookie}",
            {
                "headers": {"Authorization": f"Bearer {secret_key}", "Cookie": secret_cookie},
                "prompt_tokens": 40,
                "completion_tokens": 12,
            },
        )

        jsonl = rec.to_jsonl()
        md = rec.to_markdown(title=f"Replay using {secret_key}")

        for output in (jsonl, md):
            assert secret_key not in output
            assert "deadbeef123456" not in output
            assert "cafebabe654321" not in output
            assert "[REDACTED]" in output
        assert '"prompt_tokens":40' in jsonl
        assert '"sessionId":"py-redacted-run"' in jsonl
        assert "\u2014" not in md

        # Direct export functions also redact unredacted event dicts
        raw_events = [
            {
                "seq": 1,
                "ts": "2025-01-01T00:00:00.000Z",
                "sessionId": "raw-py",
                "kind": "error",
                "actor": "client",
                "summary": "Failed with token=raw_secret_token_42",
                "payload": {
                    "moltbookApiKey": "mb_live_secret_888",
                    "cookie": "auth_token=leaked_cookie_value",
                },
            }
        ]
        for output in (export_session_jsonl(raw_events), export_session_markdown(raw_events)):
            assert "raw_secret_token_42" not in output
            assert "mb_live_secret_888" not in output
            assert "leaked_cookie_value" not in output

    def test_custom_middleware_extra_secrets_and_opt_out(self):
        secret = "INTERNAL-PY-SECRET-987"
        mw = create_redaction_middleware(
            RedactionConfig(placeholder="<MASKED>", extra_secrets=(secret,))
        )
        redacted = mw(
            {
                "seq": 1,
                "ts": "2025-01-01T00:00:00.000Z",
                "sessionId": "mw-py",
                "kind": "note",
                "actor": "bot",
                "summary": f"Using {secret}",
                "payload": {"info": f"leak {secret}"},
            }
        )
        assert redacted["summary"] == "Using <MASKED>"
        assert redacted["payload"]["info"] == "leak <MASKED>"

        rec = SessionRecorder(
            session_id="py-chain",
            clock=_step_clock(),
            redact=RedactionConfig(extra_secrets=(secret,)),
            middlewares=[lambda ev: {**ev, "summary": f"[checked] {ev['summary']}"}],
        )
        recorded = rec.record("note", "bot", f"hello {secret}")
        assert recorded["summary"] == "[checked] hello [REDACTED]"

        opt_out = export_session_jsonl(
            [
                {
                    "seq": 1,
                    "ts": "2025-01-01T00:00:00.000Z",
                    "sessionId": "optout",
                    "kind": "note",
                    "actor": "bot",
                    "summary": "token=keep_when_disabled",
                    "payload": {},
                }
            ],
            redact=False,
        )
        assert "keep_when_disabled" in opt_out

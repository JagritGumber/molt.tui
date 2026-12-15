import { describe, expect, test } from "bun:test";

import {
  DEFAULT_REDACTION_PLACEHOLDER,
  createRedactionMiddleware,
  isSensitiveKey,
  redactSessionEvent,
  redactString,
  redactValue,
} from "../src/agents/redaction.ts";
import {
  SessionRecorder,
  exportSessionToJsonl,
  exportSessionToMarkdown,
  type SessionEvent,
} from "../src/agents/session-recorder.ts";

function makeClock(startMs = 1_735_689_600_000): () => number {
  let now = startMs;
  return () => {
    const cur = now;
    now += 1_000;
    return cur;
  };
}

describe("deterministic secret, token, and cookie redaction", () => {
  test("classifies sensitive credential keys while preserving safe telemetry keys", () => {
    expect(isSensitiveKey("authorization")).toBe(true);
    expect(isSensitiveKey("X-API-Key")).toBe(true);
    expect(isSensitiveKey("zaiApiKey")).toBe(true);
    expect(isSensitiveKey("moltbookApiKey")).toBe(true);
    expect(isSensitiveKey("Set-Cookie")).toBe(true);
    expect(isSensitiveKey("auth_token")).toBe(true);
    expect(isSensitiveKey("ct0")).toBe(true);
    expect(isSensitiveKey("clientSecret")).toBe(true);
    expect(isSensitiveKey("db_password")).toBe(true);
    expect(isSensitiveKey("custom_vault_id", ["custom_vault_id"])).toBe(true);

    // Safe operational keys must not be falsely redacted
    expect(isSensitiveKey("sessionId")).toBe(false);
    expect(isSensitiveKey("tokenCount")).toBe(false);
    expect(isSensitiveKey("maxTokens")).toBe(false);
    expect(isSensitiveKey("prompt_tokens")).toBe(false);
    expect(isSensitiveKey("completion_tokens")).toBe(false);
    expect(isSensitiveKey("trendKey")).toBe(false);
    expect(isSensitiveKey("tweetId")).toBe(false);
  });

  test("redacts tokens, headers, cookies, URLs, JWTs, and PEM private keys from strings", () => {
    const fakeJwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTEyMyJ9.signature_payload_98765";
    const fakeOpenAi = "sk-proj-abc1234567890XYZ987";
    const fakeGh = "ghp_1234567890abcdefABCDEF1234";
    const fakeSlack = "xoxb-1234567890-abcdef123456";
    const fakePem = "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAtoken\n-----END RSA PRIVATE KEY-----";

    const raw = [
      `Authorization: Bearer ${fakeOpenAi}`,
      `Cookie: auth_token=x_auth_999888; ct0=csrf_777666; twid=u%3D12345`,
      `X-Api-Key: secret-header-key-111`,
      `url=https://admin:superpass@api.example.com/v1?api_key=query_secret_222&token=tok_333&ok=1`,
      `jwt=${fakeJwt}`,
      `gh=${fakeGh} slack=${fakeSlack}`,
      fakePem,
    ].join("\n");

    const redacted = redactString(raw);
    expect(redacted).not.toContain(fakeOpenAi);
    expect(redacted).not.toContain("x_auth_999888");
    expect(redacted).not.toContain("csrf_777666");
    expect(redacted).not.toContain("secret-header-key-111");
    expect(redacted).not.toContain("superpass");
    expect(redacted).not.toContain("query_secret_222");
    expect(redacted).not.toContain("tok_333");
    expect(redacted).not.toContain(fakeJwt);
    expect(redacted).not.toContain(fakeGh);
    expect(redacted).not.toContain(fakeSlack);
    expect(redacted).not.toContain("MIIEowIBAAKCAQEAtoken");
    expect(redacted).toContain("ok=1");
    expect(redacted).toContain(DEFAULT_REDACTION_PLACEHOLDER);

    // Determinism: repeated calls return identical strings
    expect(redactString(raw)).toBe(redacted);
  });

  test("recursively redacts nested payload objects without mutating inputs", () => {
    const input = {
      sessionId: "sess-1",
      tokenCount: 142,
      headers: {
        Authorization: "Bearer top-secret-bearer-token-99",
        Cookie: "auth_token=cookie_secret_abc; ct0=ct0_secret_xyz",
        "Content-Type": "application/json",
      },
      cookies: {
        auth_token: "raw_auth_1",
        custom_session: "raw_custom_2",
      },
      config: {
        zaiApiKey: "zai-live-key-999999999",
        moltbookApiKey: "",
        zaiModel: "GLM-4.7-FlashX",
      },
      notes: ["safe note", "api_key=inline_secret_value"],
    };
    const snapshot = structuredClone(input);

    const out = redactValue(input);
    expect(input).toEqual(snapshot); // immutable
    expect(out.sessionId).toBe("sess-1");
    expect(out.tokenCount).toBe(142);
    expect(out.headers["Content-Type"]).toBe("application/json");
    expect(out.headers.Authorization).toBe("[REDACTED]");
    expect(out.headers.Cookie).toBe("[REDACTED]");
    expect(out.cookies.auth_token).toBe("[REDACTED]");
    expect(out.cookies.custom_session).toBe("[REDACTED]");
    expect(out.config.zaiApiKey).toBe("[REDACTED]");
    expect(out.config.moltbookApiKey).toBe("");
    expect(out.config.zaiModel).toBe("GLM-4.7-FlashX");
    expect(out.notes[0]).toBe("safe note");
    expect(out.notes[1]).toBe("api_key=[REDACTED]");
  });

  test("SessionRecorder and JSONL/Markdown exporters redact secrets by default", () => {
    const secretKey = "sk-live-secret999888777666";
    const secretCookie = "auth_token=deadbeef123456; ct0=cafebabe654321";

    const recorder = new SessionRecorder({
      sessionId: "redacted-session",
      clock: makeClock(),
      metadata: {
        zaiApiKey: secretKey,
        mode: "offline",
      },
    });
    recorder.record(
      "llm_call",
      "zai",
      `POST /chat with Authorization: Bearer ${secretKey} and Cookie: ${secretCookie}`,
      {
        headers: {
          Authorization: `Bearer ${secretKey}`,
          Cookie: secretCookie,
        },
        promptTokens: 55,
        completionTokens: 21,
      },
    );

    const jsonl = recorder.toJsonl();
    const md = recorder.toMarkdown({ title: `Replay using ${secretKey}` });

    for (const output of [jsonl, md]) {
      expect(output).not.toContain(secretKey);
      expect(output).not.toContain("deadbeef123456");
      expect(output).not.toContain("cafebabe654321");
      expect(output).toContain("[REDACTED]");
    }
    expect(jsonl).toContain('"promptTokens":55');
    expect(jsonl).toContain('"completionTokens":21');
    expect(jsonl).toContain('"sessionId":"redacted-session"');
    expect(md).not.toContain("\u2014");

    // Direct exporters also redact raw unredacted SessionEvent objects
    const rawEvents: SessionEvent[] = [
      {
        seq: 1,
        ts: "2025-01-01T00:00:00.000Z",
        sessionId: "raw-export",
        kind: "error",
        actor: "client",
        summary: `Failed with token=my_raw_secret_token_42`,
        payload: {
          moltbookApiKey: "mb_live_secret_888",
          cookie: "auth_token=leaked_cookie_value",
        },
      },
    ];
    const exportedJsonl = exportSessionToJsonl(rawEvents);
    const exportedMd = exportSessionToMarkdown(rawEvents);
    for (const output of [exportedJsonl, exportedMd]) {
      expect(output).not.toContain("my_raw_secret_token_42");
      expect(output).not.toContain("mb_live_secret_888");
      expect(output).not.toContain("leaked_cookie_value");
    }
  });

  test("supports custom middleware, extraSecrets, and explicit opt-out", () => {
    const customSecret = "INTERNAL-BUILD-TOKEN-XYZ";
    const mw = createRedactionMiddleware({
      placeholder: "<MASKED>",
      extraSecrets: [customSecret],
    });
    const event = mw({
      seq: 1,
      ts: "2025-01-01T00:00:00.000Z",
      sessionId: "custom-mw",
      kind: "note",
      actor: "bot",
      summary: `Using ${customSecret}`,
      payload: { info: `leak ${customSecret}` },
    });
    expect(event.summary).toBe("Using <MASKED>");
    expect(event.payload.info).toBe("leak <MASKED>");

    const rec = new SessionRecorder({
      sessionId: "mw-chain",
      clock: makeClock(),
      redact: { extraSecrets: [customSecret] },
      middleware: [
        (ev) => ({ ...ev, summary: `[checked] ${ev.summary}` }),
      ],
    });
    const recorded = rec.record("note", "bot", `hello ${customSecret}`);
    expect(recorded.summary).toBe("[checked] hello [REDACTED]");

    const unredacted = redactSessionEvent(
      {
        seq: 1,
        ts: "2025-01-01T00:00:00.000Z",
        sessionId: "plain",
        kind: "note",
        actor: "bot",
        summary: "clean summary",
        payload: { count: 3 },
      },
      {},
    );
    expect(unredacted.payload).toEqual({ count: 3 });

    const optOut = exportSessionToJsonl(
      [
        {
          seq: 1,
          ts: "2025-01-01T00:00:00.000Z",
          sessionId: "optout",
          kind: "note",
          actor: "bot",
          summary: "token=keep_when_disabled",
          payload: {},
        },
      ],
      { redact: false },
    );
    expect(optOut).toContain("keep_when_disabled");
  });
});

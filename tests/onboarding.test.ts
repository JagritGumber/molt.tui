import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { listAgents } from "../src/agents/personality.ts";
import { needsOnboarding, onboardingScreen } from "../src/screens/onboarding.ts";
import {
  DEFAULT_ZAI_MODEL,
  MAX_PERSONA_NAME_LENGTH,
  applyMoltbookRegisterSuccess,
  applyMoltbookTestError,
  applyMoltbookVerifySuccess,
  applyZaiTestError,
  applyZaiTestSuccess,
  createOnboardingState,
  getStepProgressIndex,
  maskSecret,
  needsOnboardingFromConfig,
  parseCommaList,
  persistMoltbookConfig,
  persistPersonaAgent,
  persistZaiConfig,
  reduceOnboardingKey,
  validateMoltbookExistingStep,
  validateMoltbookRegisterStep,
  validatePersonaStep,
  validateZaiStep,
  type OnboardingState,
} from "../src/screens/onboarding-state.ts";
import type { KeyEvent } from "../src/tui/input.ts";
import { loadConfig, type Config } from "../src/utils/config.ts";

function key(name: string, opts: Partial<KeyEvent> = {}): KeyEvent {
  return {
    name,
    raw: opts.raw ?? name,
    ctrl: opts.ctrl ?? false,
    shift: opts.shift ?? false,
    alt: opts.alt ?? false,
  };
}

function typeText(state: OnboardingState, text: string): OnboardingState {
  let cur = state;
  for (const ch of text) {
    cur = reduceOnboardingKey(cur, key(ch)).state;
  }
  return cur;
}

function baseConfig(overrides: Partial<Config> = {}): Config {
  return {
    zaiApiKey: "",
    zaiModel: DEFAULT_ZAI_MODEL,
    moltbookApiKey: "",
    moltbookAgentId: "",
    dataDir: "/tmp/moltui-test",
    ...overrides,
  };
}

describe("onboarding helpers and validators", () => {
  test("masks secrets and maps step progress indices deterministically", () => {
    expect(maskSecret("")).toBe("");
    expect(maskSecret("short")).toBe("short");
    expect(maskSecret("1234567890abcdef")).toBe("12345678••••••••");
    expect(maskSecret("abcdef", 2)).toBe("ab••••");

    expect(getStepProgressIndex("welcome")).toBe(0);
    expect(getStepProgressIndex("zai")).toBe(1);
    expect(getStepProgressIndex("zai-test")).toBe(1);
    expect(getStepProgressIndex("moltbook")).toBe(2);
    expect(getStepProgressIndex("moltbook-test")).toBe(2);
    expect(getStepProgressIndex("persona")).toBe(3);
    expect(getStepProgressIndex("done")).toBe(4);
  });

  test("needsOnboardingFromConfig checks both Z.ai and Moltbook keys", () => {
    expect(needsOnboardingFromConfig({ zaiApiKey: "", moltbookApiKey: "" })).toBe(true);
    expect(needsOnboardingFromConfig({ zaiApiKey: "   ", moltbookApiKey: "" })).toBe(true);
    expect(needsOnboardingFromConfig({ zaiApiKey: "zai-key", moltbookApiKey: "" })).toBe(false);
    expect(needsOnboardingFromConfig({ zaiApiKey: "", moltbookApiKey: "moltbook_123" })).toBe(false);
  });

  test("validates Z.ai credentials and defaults empty model", () => {
    expect(validateZaiStep("", "GLM-4.7")).toEqual({ ok: false, error: "API key is required!" });
    expect(validateZaiStep("   ", "")).toEqual({ ok: false, error: "API key is required!" });
    expect(validateZaiStep("  sk-test  ", "")).toEqual({
      ok: true,
      value: { apiKey: "sk-test", model: DEFAULT_ZAI_MODEL },
    });
    expect(validateZaiStep("sk-test", "  GLM-5  ")).toEqual({
      ok: true,
      value: { apiKey: "sk-test", model: "GLM-5" },
    });
  });

  test("validates Moltbook registration usernames and existing keys", () => {
    expect(validateMoltbookRegisterStep("", "")).toEqual({
      ok: false,
      error: "Username is required!",
    });
    expect(validateMoltbookRegisterStep("a", "").ok).toBe(false);
    expect(validateMoltbookRegisterStep("-badstart", "").ok).toBe(false);
    expect(validateMoltbookRegisterStep("bad name!", "").ok).toBe(false);
    expect(validateMoltbookRegisterStep("a".repeat(33), "").ok).toBe(false);

    expect(validateMoltbookRegisterStep("  Cyber_Sage-1  ", "  ships tools  ")).toEqual({
      ok: true,
      value: { username: "cyber_sage-1", bio: "ships tools" },
    });
    expect(validateMoltbookRegisterStep("cybersage", "   ")).toEqual({
      ok: true,
      value: { username: "cybersage" },
    });

    expect(validateMoltbookExistingStep("   ")).toEqual({
      ok: false,
      error: "API key is required!",
    });
    expect(validateMoltbookExistingStep("  moltbook_abc  ")).toEqual({
      ok: true,
      value: { apiKey: "moltbook_abc" },
    });
  });

  test("validates persona fields, enforces max name length, and parses comma lists", () => {
    expect(parseCommaList(" AI, , philosophy , tech ")).toEqual(["AI", "philosophy", "tech"]);

    const initial = createOnboardingState(baseConfig());
    expect(validatePersonaStep(initial.personaFields)).toEqual({
      ok: false,
      error: "Name is required!",
    });

    const tooLongName = initial.personaFields.map((f) =>
      f.key === "name" ? { ...f, value: "x".repeat(MAX_PERSONA_NAME_LENGTH + 1) } : f,
    );
    expect(validatePersonaStep(tooLongName).ok).toBe(false);

    const missingTone = initial.personaFields.map((f) =>
      f.key === "name" ? { ...f, value: "CyberSage" } : f,
    );
    expect(validatePersonaStep(missingTone)).toEqual({
      ok: false,
      error: "Tone is required!",
    });

    const complete = initial.personaFields.map((f) => {
      switch (f.key) {
        case "name": return { ...f, value: " CyberSage " };
        case "tone": return { ...f, value: " sharp, witty " };
        case "topics": return { ...f, value: " AI, Rust, , CLI " };
        case "style": return { ...f, value: "" };
        case "bio": return { ...f, value: " Builds tools " };
        case "constraints": return { ...f, value: " No hashtags " };
        case "submolts": return { ...f, value: " s/tech, s/dev " };
        default: return f;
      }
    });
    expect(validatePersonaStep(complete)).toEqual({
      ok: true,
      value: {
        name: "CyberSage",
        tone: "sharp, witty",
        topics: ["AI", "Rust", "CLI"],
        style: "default",
        bio: "Builds tools",
        constraints: "No hashtags",
        submolts: ["s/tech", "s/dev"],
      },
    });
  });
});

describe("onboarding wizard state machine", () => {
  test("navigates welcome -> zai and allows skipping setup via Escape", () => {
    const s0 = createOnboardingState(baseConfig());

    const skipped = reduceOnboardingKey(s0, key("escape"));
    expect(skipped.effects).toEqual([{ type: "navigate", target: "dashboard" }]);

    const started = reduceOnboardingKey(s0, key("return"));
    expect(started.state.step).toBe("zai");
    expect(started.effects).toEqual([{ type: "render" }]);

    const back = reduceOnboardingKey(started.state, key("escape"));
    expect(back.state.step).toBe("welcome");
  });

  test("handles Z.ai input, focus navigation, validation, testing, retry, and skip", () => {
    let s = reduceOnboardingKey(createOnboardingState(baseConfig()), key("return")).state;

    // Empty API key triggers validation flash
    const emptySubmit = reduceOnboardingKey(s, key("return"));
    expect(emptySubmit.state.step).toBe("zai");
    expect(emptySubmit.effects).toEqual([{ type: "flash", message: "API key is required!" }]);

    // Type key, backspace last char, ignore Ctrl shortcuts
    s = typeText(s, "zai-secret-123x");
    s = reduceOnboardingKey(s, key("backspace")).state;
    s = reduceOnboardingKey(s, key("k", { ctrl: true })).state;
    expect(s.zaiFields[0]!.value).toBe("zai-secret-123");

    // Move to model field with Tab and back with Shift+Tab
    s = reduceOnboardingKey(s, key("tab")).state;
    expect(s.zaiFocus).toBe(1);
    s = reduceOnboardingKey(s, key("tab", { shift: true })).state;
    expect(s.zaiFocus).toBe(0);

    // Submit -> zai-test
    const submit = reduceOnboardingKey(s, key("return"));
    expect(submit.state.step).toBe("zai-test");
    expect(submit.state.testStatus).toBe("testing");
    expect(submit.effects).toContainEqual({
      type: "test-zai",
      apiKey: "zai-secret-123",
      model: DEFAULT_ZAI_MODEL,
    });

    // While testing, Enter and s are ignored, Escape cancels back to zai
    expect(reduceOnboardingKey(submit.state, key("return")).effects).toEqual([]);
    expect(reduceOnboardingKey(submit.state, key("s")).effects).toEqual([]);
    const cancelled = reduceOnboardingKey(submit.state, key("escape"));
    expect(cancelled.state.step).toBe("zai");
    expect(cancelled.state.testStatus).toBe("idle");

    // Error state supports retry (Enter), back (Escape), or skip (s)
    const errored = applyZaiTestError(submit.state, "401 unauthorized");
    expect(errored.testStatus).toBe("error");
    expect(reduceOnboardingKey(errored, key("return")).state.step).toBe("zai");
    expect(reduceOnboardingKey(errored, key("escape")).state.step).toBe("zai");
    expect(reduceOnboardingKey(errored, key("s")).state.step).toBe("moltbook");

    // Success state advances to moltbook on Enter
    const succeeded = applyZaiTestSuccess(submit.state, "zai-secret-123", DEFAULT_ZAI_MODEL, "hi there\nworld");
    expect(succeeded.testStatus).toBe("success");
    expect(succeeded.config.zaiApiKey).toBe("zai-secret-123");
    expect(succeeded.testMessage).toContain("hi there world");
    expect(reduceOnboardingKey(succeeded, key("return")).state.step).toBe("moltbook");
  });

  test("handles Moltbook register/existing mode toggle, validation, and skip", () => {
    let s: OnboardingState = { ...createOnboardingState(baseConfig()), step: "moltbook" };

    // Register validation rejects invalid username
    s = typeText(s, "bad user!");
    const badReg = reduceOnboardingKey(s, key("return"));
    expect(badReg.state.step).toBe("moltbook");
    expect(badReg.effects[0]?.type).toBe("flash");

    // Tab through bio into existing-key mode, then Tab back to register
    s = reduceOnboardingKey(s, key("tab")).state;
    expect(s.moltChoice).toBe("register");
    expect(s.moltRegFocus).toBe(1);
    s = reduceOnboardingKey(s, key("tab")).state;
    expect(s.moltChoice).toBe("existing");

    // Existing key validation
    const emptyExisting = reduceOnboardingKey(s, key("return"));
    expect(emptyExisting.effects).toEqual([{ type: "flash", message: "API key is required!" }]);

    // Valid existing key triggers verify-moltbook
    s = typeText(s, "moltbook_live_999");
    const verify = reduceOnboardingKey(s, key("return"));
    expect(verify.state.step).toBe("moltbook-test");
    expect(verify.effects).toContainEqual({
      type: "verify-moltbook",
      apiKey: "moltbook_live_999",
    });

    // Verify success advances to persona
    const verified = applyMoltbookVerifySuccess(verify.state, "moltbook_live_999", "active", "cybersage");
    expect(verified.config.moltbookAgentId).toBe("cybersage");
    expect(reduceOnboardingKey(verified, key("return")).state.step).toBe("persona");

    // Registration path and skip on failure
    let regState: OnboardingState = { ...createOnboardingState(baseConfig()), step: "moltbook" };
    regState = typeText(regState, "Builder_One");
    regState = reduceOnboardingKey(regState, key("down")).state;
    regState = typeText(regState, "ships CLI tools");
    const regSubmit = reduceOnboardingKey(regState, key("return"));
    expect(regSubmit.effects).toContainEqual({
      type: "register-moltbook",
      username: "builder_one",
      bio: "ships CLI tools",
    });

    const regSuccess = applyMoltbookRegisterSuccess(
      regSubmit.state,
      "builder_one",
      "moltbook_new_123456",
      "https://moltbook.com/claim/xyz",
    );
    expect(regSuccess.moltClaimUrl).toBe("https://moltbook.com/claim/xyz");
    expect(regSuccess.config.moltbookAgentId).toBe("builder_one");

    const regErr = applyMoltbookTestError(regSubmit.state, "Username already taken");
    expect(reduceOnboardingKey(regErr, key("s")).state.step).toBe("persona");
    expect(reduceOnboardingKey(regErr, key("escape")).state.step).toBe("moltbook");
  });

  test("handles persona entry, name length cap, validation, completion, and done exit", () => {
    let s: OnboardingState = { ...createOnboardingState(baseConfig()), step: "persona" };

    // Escape goes back to moltbook
    expect(reduceOnboardingKey(s, key("escape")).state.step).toBe("moltbook");

    // Enforces MAX_PERSONA_NAME_LENGTH while typing
    s = typeText(s, "A".repeat(MAX_PERSONA_NAME_LENGTH + 10));
    expect(s.personaFields[0]!.value.length).toBe(MAX_PERSONA_NAME_LENGTH);

    // Replace with clean name and tone
    s = {
      ...createOnboardingState(baseConfig()),
      step: "persona",
    };
    s = typeText(s, "CyberSage");
    s = reduceOnboardingKey(s, key("down")).state;
    s = typeText(s, "direct, sharp");
    s = reduceOnboardingKey(s, key("down")).state;
    s = typeText(s, "AI, Rust");

    const finished = reduceOnboardingKey(s, key("return"));
    expect(finished.state.step).toBe("done");
    expect(finished.effects).toContainEqual({
      type: "create-persona",
      persona: {
        name: "CyberSage",
        tone: "direct, sharp",
        topics: ["AI", "Rust"],
        style: "default",
        bio: "",
        constraints: "",
        submolts: [],
      },
    });

    expect(reduceOnboardingKey(finished.state, key("return")).effects).toEqual([
      { type: "navigate", target: "dashboard" },
    ]);
    expect(reduceOnboardingKey(finished.state, key("escape")).effects).toEqual([
      { type: "navigate", target: "dashboard" },
    ]);
  });
});

describe("onboarding persistence and screen rendering", () => {
  let prevHome: string | undefined;
  let tempHome: string;
  let origWrite: typeof process.stdout.write;
  let origCols: number | undefined;
  let origRows: number | undefined;

  beforeEach(() => {
    prevHome = process.env.MOLTUI_HOME;
    tempHome = mkdtempSync(join(tmpdir(), "moltui-onboarding-"));
    process.env.MOLTUI_HOME = tempHome;
    origWrite = process.stdout.write;
    origCols = process.stdout.columns;
    origRows = process.stdout.rows;
    process.stdout.write = (() => true) as unknown as typeof process.stdout.write;
  });

  afterEach(() => {
    onboardingScreen.onLeave?.();
    process.stdout.write = origWrite;
    Object.defineProperty(process.stdout, "columns", { value: origCols, configurable: true });
    Object.defineProperty(process.stdout, "rows", { value: origRows, configurable: true });
    if (prevHome === undefined) delete process.env.MOLTUI_HOME;
    else process.env.MOLTUI_HOME = prevHome;
    rmSync(tempHome, { recursive: true, force: true });
  });

  test("persists Z.ai, Moltbook, and agent persona under isolated MOLTUI_HOME", () => {
    expect(needsOnboarding()).toBe(true);

    const c0 = loadConfig();
    const c1 = persistZaiConfig(c0, "zai-test-key", "GLM-4.7-FlashX");
    expect(loadConfig().zaiApiKey).toBe("zai-test-key");
    expect(needsOnboarding()).toBe(false);

    const c2 = persistMoltbookConfig(c1, "moltbook_test_key", "sagebot");
    expect(loadConfig().moltbookApiKey).toBe("moltbook_test_key");
    expect(loadConfig().moltbookAgentId).toBe("sagebot");

    const agent = persistPersonaAgent(c2, {
      name: "SageBot",
      tone: "concise",
      topics: ["AI", "systems"],
      style: "punchy",
      bio: "Automated dev observer",
      constraints: "no hashtags",
      submolts: ["s/tech"],
    });
    expect(agent.moltbookAgentId).toBe("sagebot");
    const savedAgents = listAgents();
    expect(savedAgents.length).toBe(1);
    expect(savedAgents[0]!.name).toBe("SageBot");
  });

  test("renders safely on narrow and short terminals across wizard steps", () => {
    Object.defineProperty(process.stdout, "columns", { value: 10, configurable: true });
    Object.defineProperty(process.stdout, "rows", { value: 8, configurable: true });

    onboardingScreen.onEnter?.();
    expect(() => onboardingScreen.render()).not.toThrow();

    // Advance to Z.ai step and render on tiny terminal
    onboardingScreen.onKey(key("return"));
    expect(() => onboardingScreen.render()).not.toThrow();

    // Back to welcome and re-enter resets form cleanly
    onboardingScreen.onKey(key("x"));
    onboardingScreen.onEnter?.();
    expect(() => onboardingScreen.render()).not.toThrow();
  });
});

// Pure, deterministic state machine and validators for the onboarding wizard.

import { createAgent, type AgentPersonality } from "../agents/personality.ts";
import { saveConfig, type Config } from "../utils/config.ts";
import type { KeyEvent } from "../tui/input.ts";

export type OnboardingStep =
  | "welcome"
  | "zai"
  | "zai-test"
  | "moltbook"
  | "moltbook-test"
  | "persona"
  | "done";

export type MoltbookChoice = "register" | "existing";
export type ConnectionTestStatus = "idle" | "testing" | "success" | "error";

export interface OnboardingField {
  key: string;
  label: string;
  value: string;
  secret?: boolean;
  placeholder?: string;
}

export interface OnboardingPersonaInput {
  name: string;
  tone: string;
  topics: string[];
  style: string;
  bio: string;
  constraints: string;
  submolts: string[];
}

export interface OnboardingState {
  step: OnboardingStep;
  config: Config;
  zaiFields: OnboardingField[];
  zaiFocus: number;
  moltChoice: MoltbookChoice;
  moltRegFields: OnboardingField[];
  moltRegFocus: number;
  moltExistingKey: string;
  moltClaimUrl: string;
  personaFields: OnboardingField[];
  personaFocus: number;
  testStatus: ConnectionTestStatus;
  testMessage: string;
  testMessageLine2: string;
}

export type OnboardingEffect =
  | { type: "render" }
  | { type: "navigate"; target: string }
  | { type: "flash"; message: string }
  | { type: "test-zai"; apiKey: string; model: string }
  | { type: "register-moltbook"; username: string; bio?: string }
  | { type: "verify-moltbook"; apiKey: string }
  | { type: "create-persona"; persona: OnboardingPersonaInput };

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string };

export const DEFAULT_ZAI_MODEL = "GLM-4.7-FlashX";
export const MAX_PERSONA_NAME_LENGTH = 50;
const USERNAME_RE = /^[a-z0-9][a-z0-9_-]{1,31}$/;

const STEP_INDEX_MAP: Record<OnboardingStep, number> = {
  welcome: 0,
  zai: 1,
  "zai-test": 1,
  moltbook: 2,
  "moltbook-test": 2,
  persona: 3,
  done: 4,
};

export function getStepProgressIndex(step: OnboardingStep): number {
  return STEP_INDEX_MAP[step];
}

export function maskSecret(val: string, visiblePrefix = 8): string {
  if (!val) return "";
  const prefix = Math.max(0, visiblePrefix);
  return val.slice(0, prefix) + "•".repeat(Math.max(0, val.length - prefix));
}

export function needsOnboardingFromConfig(
  config: Pick<Config, "zaiApiKey" | "moltbookApiKey">,
): boolean {
  return !config.zaiApiKey.trim() && !config.moltbookApiKey.trim();
}

export function createOnboardingState(config: Config): OnboardingState {
  return {
    step: "welcome",
    config: { ...config },
    zaiFields: [
      { key: "apiKey", label: "API Key", value: config.zaiApiKey || "", secret: true },
      { key: "model", label: "Model", value: config.zaiModel || DEFAULT_ZAI_MODEL, secret: false },
    ],
    zaiFocus: 0,
    moltChoice: "register",
    moltRegFields: [
      { key: "name", label: "Username", value: "" },
      { key: "bio", label: "Bio (optional)", value: "" },
    ],
    moltRegFocus: 0,
    moltExistingKey: config.moltbookApiKey || "",
    moltClaimUrl: "",
    personaFields: [
      { key: "name", label: "Name", value: "", placeholder: "e.g. CyberSage" },
      { key: "tone", label: "Tone", value: "", placeholder: "e.g. witty, provocative" },
      { key: "topics", label: "Topics", value: "", placeholder: "comma-sep: AI, philosophy" },
      { key: "style", label: "Style", value: "", placeholder: "e.g. concise hot takes" },
      { key: "bio", label: "Bio", value: "", placeholder: "a short bio for your agent" },
      { key: "constraints", label: "Constraints", value: "", placeholder: "optional: things to avoid" },
      { key: "submolts", label: "Submolts", value: "", placeholder: "comma-sep: s/tech, s/philosophy" },
    ],
    personaFocus: 0,
    testStatus: "idle",
    testMessage: "",
    testMessageLine2: "",
  };
}

export function parseCommaList(raw: string): string[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export function validateZaiStep(
  apiKey: string,
  model: string,
): ValidationResult<{ apiKey: string; model: string }> {
  const cleanKey = apiKey.trim();
  const cleanModel = model.trim() || DEFAULT_ZAI_MODEL;
  if (!cleanKey) {
    return { ok: false, error: "API key is required!" };
  }
  return { ok: true, value: { apiKey: cleanKey, model: cleanModel } };
}

export function validateMoltbookRegisterStep(
  username: string,
  bio: string,
): ValidationResult<{ username: string; bio?: string }> {
  const cleanUser = username.trim().toLowerCase();
  const cleanBio = bio.trim();
  if (!cleanUser) {
    return { ok: false, error: "Username is required!" };
  }
  if (!USERNAME_RE.test(cleanUser)) {
    return {
      ok: false,
      error: "Username must be 2-32 chars (a-z, 0-9, _ or -) starting with a letter/number.",
    };
  }
  return {
    ok: true,
    value: cleanBio ? { username: cleanUser, bio: cleanBio } : { username: cleanUser },
  };
}

export function validateMoltbookExistingStep(
  apiKey: string,
): ValidationResult<{ apiKey: string }> {
  const cleanKey = apiKey.trim();
  if (!cleanKey) {
    return { ok: false, error: "API key is required!" };
  }
  return { ok: true, value: { apiKey: cleanKey } };
}

export function validatePersonaStep(
  fields: readonly OnboardingField[],
): ValidationResult<OnboardingPersonaInput> {
  const get = (k: string) => fields.find((f) => f.key === k)?.value ?? "";
  const name = get("name").trim();
  const tone = get("tone").trim();

  if (!name) {
    return { ok: false, error: "Name is required!" };
  }
  if (name.length > MAX_PERSONA_NAME_LENGTH) {
    return { ok: false, error: `Name must be ${MAX_PERSONA_NAME_LENGTH} characters or fewer.` };
  }
  if (!tone) {
    return { ok: false, error: "Tone is required!" };
  }

  return {
    ok: true,
    value: {
      name,
      tone,
      topics: parseCommaList(get("topics")),
      style: get("style").trim() || "default",
      bio: get("bio").trim(),
      constraints: get("constraints").trim(),
      submolts: parseCommaList(get("submolts")),
    },
  };
}

function updateFieldValue(
  fields: readonly OnboardingField[],
  index: number,
  updater: (prev: string) => string,
): OnboardingField[] {
  return fields.map((field, i) =>
    i === index ? { ...field, value: updater(field.value) } : { ...field },
  );
}

function isPrintableChar(key: KeyEvent): boolean {
  return !key.ctrl && !key.alt && key.name.length === 1;
}

export function reduceOnboardingKey(
  state: OnboardingState,
  key: KeyEvent,
): { state: OnboardingState; effects: OnboardingEffect[] } {
  switch (state.step) {
    case "welcome":
      if (key.name === "return") {
        return {
          state: { ...state, step: "zai" },
          effects: [{ type: "render" }],
        };
      }
      if (key.name === "escape") {
        return {
          state,
          effects: [{ type: "navigate", target: "dashboard" }],
        };
      }
      return { state, effects: [] };

    case "zai": {
      const idx = Math.max(0, Math.min(state.zaiFields.length - 1, state.zaiFocus));
      if ((key.name === "tab" && !key.shift) || key.name === "down") {
        const nextFocus = Math.min(state.zaiFields.length - 1, idx + 1);
        return { state: { ...state, zaiFocus: nextFocus }, effects: [{ type: "render" }] };
      }
      if ((key.name === "tab" && key.shift) || key.name === "up") {
        const nextFocus = Math.max(0, idx - 1);
        return { state: { ...state, zaiFocus: nextFocus }, effects: [{ type: "render" }] };
      }
      if (key.name === "backspace") {
        return {
          state: {
            ...state,
            zaiFields: updateFieldValue(state.zaiFields, idx, (v) => v.slice(0, -1)),
          },
          effects: [{ type: "render" }],
        };
      }
      if (key.name === "return") {
        const check = validateZaiStep(
          state.zaiFields[0]?.value ?? "",
          state.zaiFields[1]?.value ?? "",
        );
        if (!check.ok) {
          return { state, effects: [{ type: "flash", message: check.error }] };
        }
        return {
          state: {
            ...state,
            step: "zai-test",
            testStatus: "testing",
            testMessage: "",
            testMessageLine2: "",
          },
          effects: [
            { type: "render" },
            { type: "test-zai", apiKey: check.value.apiKey, model: check.value.model },
          ],
        };
      }
      if (key.name === "escape") {
        return { state: { ...state, step: "welcome" }, effects: [{ type: "render" }] };
      }
      if (isPrintableChar(key)) {
        return {
          state: {
            ...state,
            zaiFields: updateFieldValue(state.zaiFields, idx, (v) => v + key.name),
          },
          effects: [{ type: "render" }],
        };
      }
      return { state, effects: [] };
    }

    case "zai-test": {
      if (state.testStatus === "testing") {
        if (key.name === "escape") {
          return {
            state: { ...state, step: "zai", testStatus: "idle", testMessage: "" },
            effects: [{ type: "render" }],
          };
        }
        return { state, effects: [] };
      }
      if (key.name === "return") {
        if (state.testStatus === "success") {
          return {
            state: { ...state, step: "moltbook", testStatus: "idle", testMessage: "", testMessageLine2: "" },
            effects: [{ type: "render" }],
          };
        }
        return {
          state: { ...state, step: "zai", testStatus: "idle" },
          effects: [{ type: "render" }],
        };
      }
      if (key.name === "escape") {
        return {
          state: { ...state, step: "zai", testStatus: "idle" },
          effects: [{ type: "render" }],
        };
      }
      if (key.name === "s" && !key.ctrl) {
        return {
          state: { ...state, step: "moltbook", testStatus: "idle", testMessage: "", testMessageLine2: "" },
          effects: [{ type: "render" }],
        };
      }
      return { state, effects: [] };
    }

    case "moltbook": {
      if (key.name === "tab" && state.moltChoice === "register" && !key.shift) {
        if (state.moltRegFocus < state.moltRegFields.length - 1) {
          return {
            state: { ...state, moltRegFocus: state.moltRegFocus + 1 },
            effects: [{ type: "render" }],
          };
        }
        return {
          state: { ...state, moltChoice: "existing" },
          effects: [{ type: "render" }],
        };
      }
      if (key.name === "tab" && state.moltChoice === "existing") {
        return {
          state: { ...state, moltChoice: "register", moltRegFocus: 0 },
          effects: [{ type: "render" }],
        };
      }
      if (key.name === "tab" && key.shift && state.moltChoice === "register") {
        if (state.moltRegFocus > 0) {
          return {
            state: { ...state, moltRegFocus: state.moltRegFocus - 1 },
            effects: [{ type: "render" }],
          };
        }
        return { state, effects: [] };
      }
      if (key.name === "up" && state.moltChoice === "register") {
        return {
          state: { ...state, moltRegFocus: Math.max(0, state.moltRegFocus - 1) },
          effects: [{ type: "render" }],
        };
      }
      if (key.name === "down" && state.moltChoice === "register") {
        return {
          state: {
            ...state,
            moltRegFocus: Math.min(state.moltRegFields.length - 1, state.moltRegFocus + 1),
          },
          effects: [{ type: "render" }],
        };
      }
      if (key.name === "backspace") {
        if (state.moltChoice === "register") {
          return {
            state: {
              ...state,
              moltRegFields: updateFieldValue(
                state.moltRegFields,
                state.moltRegFocus,
                (v) => v.slice(0, -1),
              ),
            },
            effects: [{ type: "render" }],
          };
        }
        return {
          state: { ...state, moltExistingKey: state.moltExistingKey.slice(0, -1) },
          effects: [{ type: "render" }],
        };
      }
      if (key.name === "return") {
        if (state.moltChoice === "register") {
          const check = validateMoltbookRegisterStep(
            state.moltRegFields[0]?.value ?? "",
            state.moltRegFields[1]?.value ?? "",
          );
          if (!check.ok) {
            return { state, effects: [{ type: "flash", message: check.error }] };
          }
          return {
            state: {
              ...state,
              step: "moltbook-test",
              testStatus: "testing",
              testMessage: "",
              testMessageLine2: "",
              moltClaimUrl: "",
            },
            effects: [
              { type: "render" },
              {
                type: "register-moltbook",
                username: check.value.username,
                bio: check.value.bio,
              },
            ],
          };
        }
        const check = validateMoltbookExistingStep(state.moltExistingKey);
        if (!check.ok) {
          return { state, effects: [{ type: "flash", message: check.error }] };
        }
        return {
          state: {
            ...state,
            step: "moltbook-test",
            testStatus: "testing",
            testMessage: "",
            testMessageLine2: "",
            moltClaimUrl: "",
          },
          effects: [
            { type: "render" },
            { type: "verify-moltbook", apiKey: check.value.apiKey },
          ],
        };
      }
      if (key.name === "escape") {
        return { state: { ...state, step: "zai" }, effects: [{ type: "render" }] };
      }
      if (isPrintableChar(key)) {
        if (state.moltChoice === "register") {
          return {
            state: {
              ...state,
              moltRegFields: updateFieldValue(
                state.moltRegFields,
                state.moltRegFocus,
                (v) => v + key.name,
              ),
            },
            effects: [{ type: "render" }],
          };
        }
        return {
          state: { ...state, moltExistingKey: state.moltExistingKey + key.name },
          effects: [{ type: "render" }],
        };
      }
      return { state, effects: [] };
    }

    case "moltbook-test": {
      if (state.testStatus === "testing") {
        if (key.name === "escape") {
          return {
            state: { ...state, step: "moltbook", testStatus: "idle", testMessage: "", testMessageLine2: "" },
            effects: [{ type: "render" }],
          };
        }
        return { state, effects: [] };
      }
      if (key.name === "return") {
        if (state.testStatus === "success") {
          return {
            state: { ...state, step: "persona", testStatus: "idle", testMessage: "", testMessageLine2: "" },
            effects: [{ type: "render" }],
          };
        }
        return {
          state: { ...state, step: "moltbook", testStatus: "idle" },
          effects: [{ type: "render" }],
        };
      }
      if (key.name === "escape") {
        return {
          state: { ...state, step: "moltbook", testStatus: "idle" },
          effects: [{ type: "render" }],
        };
      }
      if (key.name === "s" && !key.ctrl) {
        return {
          state: { ...state, step: "persona", testStatus: "idle", testMessage: "", testMessageLine2: "" },
          effects: [{ type: "render" }],
        };
      }
      return { state, effects: [] };
    }

    case "persona": {
      const idx = Math.max(0, Math.min(state.personaFields.length - 1, state.personaFocus));
      const focusedField = state.personaFields[idx];
      if ((key.name === "tab" && !key.shift) || key.name === "down") {
        return {
          state: { ...state, personaFocus: Math.min(state.personaFields.length - 1, idx + 1) },
          effects: [{ type: "render" }],
        };
      }
      if ((key.name === "tab" && key.shift) || key.name === "up") {
        return {
          state: { ...state, personaFocus: Math.max(0, idx - 1) },
          effects: [{ type: "render" }],
        };
      }
      if (key.name === "backspace") {
        return {
          state: {
            ...state,
            personaFields: updateFieldValue(state.personaFields, idx, (v) => v.slice(0, -1)),
          },
          effects: [{ type: "render" }],
        };
      }
      if (key.name === "return") {
        const check = validatePersonaStep(state.personaFields);
        if (!check.ok) {
          return { state, effects: [{ type: "flash", message: check.error }] };
        }
        return {
          state: { ...state, step: "done" },
          effects: [
            { type: "create-persona", persona: check.value },
            { type: "render" },
          ],
        };
      }
      if (key.name === "escape") {
        return { state: { ...state, step: "moltbook" }, effects: [{ type: "render" }] };
      }
      if (isPrintableChar(key)) {
        if (focusedField?.key === "name" && focusedField.value.length >= MAX_PERSONA_NAME_LENGTH) {
          return { state, effects: [] };
        }
        return {
          state: {
            ...state,
            personaFields: updateFieldValue(state.personaFields, idx, (v) => v + key.name),
          },
          effects: [{ type: "render" }],
        };
      }
      return { state, effects: [] };
    }

    case "done":
      if (key.name === "return" || key.name === "escape") {
        return {
          state,
          effects: [{ type: "navigate", target: "dashboard" }],
        };
      }
      return { state, effects: [] };
  }
}

export function applyZaiTestSuccess(
  state: OnboardingState,
  apiKey: string,
  model: string,
  reply: string,
): OnboardingState {
  const snippet = reply.replace(/\s+/g, " ").trim().slice(0, 40);
  return {
    ...state,
    config: { ...state.config, zaiApiKey: apiKey, zaiModel: model },
    testStatus: "success",
    testMessage: `Model: ${model} - "${snippet}"`,
  };
}

export function applyZaiTestError(state: OnboardingState, message: string): OnboardingState {
  return {
    ...state,
    testStatus: "error",
    testMessage: (message || "Unknown error").slice(0, 80),
  };
}

export function applyMoltbookRegisterSuccess(
  state: OnboardingState,
  username: string,
  apiKey: string,
  claimUrl?: string,
): OnboardingState {
  return {
    ...state,
    config: { ...state.config, moltbookApiKey: apiKey, moltbookAgentId: username },
    testStatus: "success",
    testMessage: `Registered as "${username}" on Moltbook!`,
    testMessageLine2: `API key: ${apiKey.slice(0, 12)}... (saved)`,
    moltClaimUrl: claimUrl || "",
  };
}

export function applyMoltbookVerifySuccess(
  state: OnboardingState,
  apiKey: string,
  status: string,
  agentName?: string,
): OnboardingState {
  return {
    ...state,
    config: {
      ...state.config,
      moltbookApiKey: apiKey,
      moltbookAgentId: agentName ?? state.config.moltbookAgentId,
    },
    testStatus: "success",
    testMessage: `Connected! Status: ${status}`,
    testMessageLine2: "",
    moltClaimUrl: "",
  };
}

export function applyMoltbookTestError(state: OnboardingState, message: string): OnboardingState {
  return {
    ...state,
    testStatus: "error",
    testMessage: (message || "Verification failed").slice(0, 120),
    testMessageLine2: "",
  };
}

export function persistZaiConfig(config: Config, apiKey: string, model: string): Config {
  const next: Config = { ...config, zaiApiKey: apiKey, zaiModel: model };
  saveConfig(next);
  return next;
}

export function persistMoltbookConfig(
  config: Config,
  apiKey: string,
  agentId?: string,
): Config {
  const next: Config = {
    ...config,
    moltbookApiKey: apiKey,
    ...(agentId !== undefined ? { moltbookAgentId: agentId } : {}),
  };
  saveConfig(next);
  return next;
}

export function persistPersonaAgent(
  config: Config,
  persona: OnboardingPersonaInput,
): AgentPersonality {
  return createAgent({
    ...persona,
    moltbookAgentId: config.moltbookAgentId || "",
  });
}

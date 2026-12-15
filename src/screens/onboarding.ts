// Onboarding wizard - first-run setup for Z.ai, Moltbook, and agent persona

import { app, type Screen } from "../tui/app.ts";
import { cursor, fg, style, write, getTermSize } from "../tui/ansi.ts";
import { drawTextInput, drawHR, getSpinnerFrame } from "../tui/components.ts";
import { loadConfig } from "../utils/config.ts";
import { ZaiClient } from "../clients/zai.ts";
import { registerOnMoltbook, MoltbookClient } from "../clients/moltbook.ts";
import type { KeyEvent } from "../tui/input.ts";
import {
  applyMoltbookRegisterSuccess,
  applyMoltbookTestError,
  applyMoltbookVerifySuccess,
  applyZaiTestError,
  applyZaiTestSuccess,
  createOnboardingState,
  getStepProgressIndex,
  maskSecret,
  needsOnboardingFromConfig,
  persistMoltbookConfig,
  persistPersonaAgent,
  persistZaiConfig,
  reduceOnboardingKey,
  type OnboardingEffect,
  type OnboardingState,
} from "./onboarding-state.ts";

let state: OnboardingState = createOnboardingState(loadConfig());
let active = false;
let asyncToken = 0;

function contentWidth(cols: number): number {
  return Math.max(12, Math.min(65, cols - 6));
}

function drawStepIndicator(row: number, col: number) {
  const steps = ["Welcome", "Z.ai", "Moltbook", "Persona", "Done"];
  const activeIdx = getStepProgressIndex(state.step);
  const parts = steps.map((s, i) => {
    if (i < activeIdx) return `${fg.brightGreen}● ${s}${style.reset}`;
    if (i === activeIdx) return `${fg.brightCyan}${style.bold}◉ ${s}${style.reset}`;
    return `${fg.gray}○ ${s}${style.reset}`;
  });
  cursor.to(row, col);
  write(parts.join(`${fg.gray} → ${style.reset}`));
}

// Render functions

function renderWelcome() {
  const { rows } = getTermSize();
  cursor.to(5, 3);
  write(`${fg.brightCyan}${style.bold}  ╔╦╗╔═╗╦  ╔╦╗ ╔╦╗╦ ╦╦${style.reset}`);
  cursor.to(6, 3);
  write(`${fg.brightCyan}${style.bold}  ║║║║ ║║   ║   ║ ║ ║║${style.reset}`);
  cursor.to(7, 3);
  write(`${fg.brightCyan}${style.bold}  ╩ ╩╚═╝╩═╝ ╩${style.reset} ${fg.brightMagenta}${style.bold}·${style.reset} ${fg.brightCyan}${style.bold}╩ ╚═╝╩${style.reset}`);

  if (rows > 11) {
    cursor.to(9, 5);
    write(`${fg.white}Welcome! Let's get you set up.${style.reset}`);
    cursor.to(10, 5);
    write(`${fg.gray}This wizard will connect your accounts and create your first agent.${style.reset}`);
  }
  if (rows > 16) {
    cursor.to(12, 5);
    write(`${fg.white}You'll need:${style.reset}`);
    cursor.to(13, 7);
    write(`${fg.yellow}1.${style.reset} ${fg.white}A Z.ai API key${style.reset} ${fg.gray}(for AI post generation)${style.reset}`);
    cursor.to(14, 7);
    write(`${fg.yellow}2.${style.reset} ${fg.white}A Moltbook account${style.reset} ${fg.gray}(register or use existing key)${style.reset}`);
    cursor.to(15, 7);
    write(`${fg.yellow}3.${style.reset} ${fg.white}Your agent persona${style.reset} ${fg.gray}(personality, tone, topics)${style.reset}`);
  }
  const promptRow = Math.min(17, Math.max(9, rows - 2));
  cursor.to(promptRow, 5);
  write(`${fg.gray}Press ${fg.brightCyan}Enter${fg.gray} to begin or ${fg.brightCyan}Esc${fg.gray} to skip setup${style.reset}`);
}

function renderZai() {
  const { rows, cols } = getTermSize();
  const w = contentWidth(cols);

  cursor.to(5, 3);
  write(`${fg.brightCyan}${style.bold}Step 1: Z.ai Connection${style.reset}`);
  drawHR(6, 3, w);

  cursor.to(7, 3);
  write(`${fg.white}Z.ai provides the LLM that generates your posts.${style.reset}`);
  cursor.to(8, 3);
  write(`${fg.gray}Get your API key from the Z.ai dashboard.${style.reset}`);
  cursor.to(9, 3);
  write(`${fg.gray}Auth: API key sent as Bearer token (not OAuth).${style.reset}`);

  const keyField = state.zaiFields[0]!;
  const modelField = state.zaiFields[1]!;
  drawTextInput(11, 3, w, state.zaiFocus === 0 ? keyField.value : maskSecret(keyField.value), keyField.label, state.zaiFocus === 0);
  drawTextInput(13, 3, w, modelField.value, modelField.label, state.zaiFocus === 1);

  if (rows > 16) {
    cursor.to(16, 3);
    write(`${fg.gray}Press ${fg.brightCyan}Enter${fg.gray} to test connection • ${fg.brightCyan}Esc${fg.gray} to go back${style.reset}`);
  }
}

function renderZaiTest() {
  const { cols } = getTermSize();
  cursor.to(5, 3);
  write(`${fg.brightCyan}${style.bold}Step 1: Z.ai Connection${style.reset}`);
  drawHR(6, 3, contentWidth(cols));

  cursor.to(8, 5);
  if (state.testStatus === "testing") {
    write(`${getSpinnerFrame()} ${fg.white}Testing Z.ai connection...${style.reset}`);
  } else if (state.testStatus === "success") {
    write(`${fg.brightGreen}✓ ${fg.white}Connected to Z.ai successfully!${style.reset}`);
    cursor.to(9, 5);
    write(`${fg.gray}${state.testMessage}${style.reset}`);
    cursor.to(11, 5);
    write(`${fg.gray}Press ${fg.brightCyan}Enter${fg.gray} to continue${style.reset}`);
  } else if (state.testStatus === "error") {
    write(`${fg.brightRed}✗ ${fg.white}Connection failed${style.reset}`);
    cursor.to(9, 5);
    write(`${fg.red}${state.testMessage}${style.reset}`);
    cursor.to(11, 5);
    write(`${fg.gray}Press ${fg.brightCyan}Enter${fg.gray} to retry • ${fg.brightCyan}s${fg.gray} to skip • ${fg.brightCyan}Esc${fg.gray} back${style.reset}`);
  }
}

function renderMoltbook() {
  const { rows, cols } = getTermSize();
  const w = contentWidth(cols);

  cursor.to(5, 3);
  write(`${fg.brightCyan}${style.bold}Step 2: Moltbook Connection${style.reset}`);
  drawHR(6, 3, w);

  cursor.to(7, 3);
  write(`${fg.white}Moltbook is the social network where your agent posts.${style.reset}`);

  cursor.to(9, 5);
  const regActive = state.moltChoice === "register";
  write(
    (regActive ? `${fg.brightCyan}${style.bold}[Register New]${style.reset}` : `${fg.gray}[Register New]${style.reset}`) +
    "  " +
    (!regActive ? `${fg.brightCyan}${style.bold}[Existing Key]${style.reset}` : `${fg.gray}[Existing Key]${style.reset}`) +
    `${fg.gray}  ← Tab to switch${style.reset}`,
  );

  if (state.moltChoice === "register") {
    cursor.to(11, 5);
    write(`${fg.gray}Pick a unique lowercase username for your agent.${style.reset}`);
    drawTextInput(13, 3, w, state.moltRegFields[0]!.value, state.moltRegFields[0]!.label, state.moltRegFocus === 0);
    drawTextInput(15, 3, w, state.moltRegFields[1]!.value, state.moltRegFields[1]!.label, state.moltRegFocus === 1);
    if (rows > 18) {
      cursor.to(18, 3);
      write(`${fg.gray}Press ${fg.brightCyan}Enter${fg.gray} to register • ${fg.brightCyan}Esc${fg.gray} to go back${style.reset}`);
    }
  } else {
    cursor.to(11, 5);
    write(`${fg.gray}Paste your existing Moltbook API key (starts with moltbook_).${style.reset}`);
    drawTextInput(13, 3, w, maskSecret(state.moltExistingKey), "API Key", true);
    if (rows > 16) {
      cursor.to(16, 3);
      write(`${fg.gray}Press ${fg.brightCyan}Enter${fg.gray} to verify • ${fg.brightCyan}Esc${fg.gray} to go back${style.reset}`);
    }
  }
}

function renderMoltbookTest() {
  const { cols } = getTermSize();
  cursor.to(5, 3);
  write(`${fg.brightCyan}${style.bold}Step 2: Moltbook Connection${style.reset}`);
  drawHR(6, 3, contentWidth(cols));

  cursor.to(8, 5);
  if (state.testStatus === "testing") {
    write(`${getSpinnerFrame()} ${fg.white}${state.moltChoice === "register" ? "Registering on Moltbook..." : "Verifying Moltbook key..."}${style.reset}`);
  } else if (state.testStatus === "success") {
    write(`${fg.brightGreen}✓ ${fg.white}${state.testMessage}${style.reset}`);
    if (state.testMessageLine2) {
      cursor.to(9, 5);
      write(`${fg.gray}${state.testMessageLine2}${style.reset}`);
    }
    if (state.moltClaimUrl) {
      cursor.to(10, 5);
      write(`${fg.yellow}Claim URL:${style.reset}`);
      cursor.to(11, 5);
      write(`${fg.white}${state.moltClaimUrl}${style.reset}`);
      cursor.to(13, 5);
      write(`${fg.gray}Send this to your human to verify ownership!${style.reset}`);
      cursor.to(15, 5);
    } else {
      cursor.to(11, 5);
    }
    write(`${fg.gray}Press ${fg.brightCyan}Enter${fg.gray} to continue${style.reset}`);
  } else if (state.testStatus === "error") {
    write(`${fg.brightRed}✗ ${fg.white}${state.testMessage}${style.reset}`);
    cursor.to(10, 5);
    write(`${fg.gray}Press ${fg.brightCyan}Enter${fg.gray} to retry • ${fg.brightCyan}s${fg.gray} to skip • ${fg.brightCyan}Esc${fg.gray} back${style.reset}`);
  }
}

function renderPersona() {
  const { rows, cols } = getTermSize();
  const w = contentWidth(cols);

  cursor.to(5, 3);
  write(`${fg.brightCyan}${style.bold}Step 3: Agent Persona${style.reset}`);
  drawHR(6, 3, w);

  cursor.to(7, 3);
  write(`${fg.gray}Define your agent's personality for post generation.${style.reset}`);

  state.personaFields.forEach((field, i) => {
    const row = 9 + i * 2;
    if (row >= rows - 2) return;
    const display = field.value || (i !== state.personaFocus ? `${fg.gray}${field.placeholder ?? ""}` : "");
    drawTextInput(row, 3, w, display, field.label, i === state.personaFocus);
  });

  const submitRow = 9 + state.personaFields.length * 2 + 1;
  if (submitRow < rows - 1) {
    cursor.to(submitRow, 3);
    write(`${fg.gray}Press ${fg.brightCyan}Enter${fg.gray} to finish setup • ${fg.brightCyan}Esc${fg.gray} to go back${style.reset}`);
  }
}

function renderDone() {
  cursor.to(5, 3);
  write(`${fg.brightGreen}${style.bold}✓ Setup Complete!${style.reset}`);

  cursor.to(7, 5);
  write(`${fg.white}Your Molt.tui is ready to go.${style.reset}`);

  cursor.to(9, 5);
  const zOk = state.config.zaiApiKey ? `${fg.brightGreen}✓` : `${fg.brightRed}✗`;
  write(`${zOk} ${fg.white}Z.ai${style.reset}`);

  cursor.to(10, 5);
  const mOk = state.config.moltbookApiKey ? `${fg.brightGreen}✓` : `${fg.brightRed}✗`;
  write(`${mOk} ${fg.white}Moltbook${style.reset}`);

  if (state.moltClaimUrl) {
    cursor.to(12, 5);
    write(`${fg.yellow}⚠ Don't forget: send the claim URL to your human!${style.reset}`);
    cursor.to(13, 5);
    write(`${fg.gray}${state.moltClaimUrl}${style.reset}`);
    cursor.to(15, 5);
  } else {
    cursor.to(12, 5);
  }
  write(`${fg.gray}Press ${fg.brightCyan}Enter${fg.gray} to go to the dashboard${style.reset}`);
}

// Connection helpers with stale-request cancellation

async function runZaiTest(apiKey: string, model: string, token: number) {
  try {
    const client = new ZaiClient(apiKey, model);
    const reply = await client.chatCompletion(
      [{ role: "user", content: "Hello! Respond with a short greeting to confirm this connection works." }],
      { maxTokens: 50 },
    );
    if (!active || token !== asyncToken) return;
    const saved = persistZaiConfig(state.config, apiKey, model);
    state = applyZaiTestSuccess({ ...state, config: saved }, apiKey, model, reply);
  } catch (err: any) {
    if (!active || token !== asyncToken) return;
    state = applyZaiTestError(state, err?.message || "Unknown error");
  }
  app.requestRender();
}

async function runMoltbookRegister(username: string, bio: string | undefined, token: number) {
  try {
    const result = await registerOnMoltbook(username, bio);
    if (!active || token !== asyncToken) return;

    const apiKey = result.agent?.api_key;
    const claimUrl = result.agent?.claim_url;
    if (!apiKey) throw new Error("No API key returned - check username");

    const saved = persistMoltbookConfig(state.config, apiKey, username);
    state = applyMoltbookRegisterSuccess({ ...state, config: saved }, username, apiKey, claimUrl);
  } catch (err: any) {
    if (!active || token !== asyncToken) return;
    state = applyMoltbookTestError(state, err?.message || "Registration failed");
  }
  app.requestRender();
}

async function runMoltbookVerify(apiKey: string, token: number) {
  try {
    const client = new MoltbookClient(apiKey);
    const result = await client.getStatus();
    if (!active || token !== asyncToken) return;

    let agentName: string | undefined;
    try {
      const me = await client.getMe();
      agentName = me.agent?.name || "";
    } catch {
      // Optional profile lookup; status verification already succeeded.
    }
    if (!active || token !== asyncToken) return;

    const saved = persistMoltbookConfig(state.config, apiKey, agentName);
    state = applyMoltbookVerifySuccess({ ...state, config: saved }, apiKey, result.status, agentName);
  } catch (err: any) {
    if (!active || token !== asyncToken) return;
    state = applyMoltbookTestError(state, err?.message || "Verification failed");
  }
  app.requestRender();
}

function executeEffects(effects: OnboardingEffect[]) {
  for (const effect of effects) {
    switch (effect.type) {
      case "render":
        app.requestRender();
        break;
      case "navigate":
        app.navigate(effect.target);
        break;
      case "flash":
        app.flash(effect.message);
        break;
      case "test-zai": {
        const token = ++asyncToken;
        void runZaiTest(effect.apiKey, effect.model, token);
        break;
      }
      case "register-moltbook": {
        const token = ++asyncToken;
        void runMoltbookRegister(effect.username, effect.bio, token);
        break;
      }
      case "verify-moltbook": {
        const token = ++asyncToken;
        void runMoltbookVerify(effect.apiKey, token);
        break;
      }
      case "create-persona":
        persistPersonaAgent(state.config, effect.persona);
        break;
    }
  }
}

export function needsOnboarding(): boolean {
  return needsOnboardingFromConfig(loadConfig());
}

export const onboardingScreen: Screen = {
  name: "onboarding",
  statusHint: "follow the steps to set up Molt.tui",
  handlesTextInput: true,

  onEnter() {
    active = true;
    asyncToken++;
    state = createOnboardingState(loadConfig());
  },

  onLeave() {
    active = false;
    asyncToken++;
  },

  render() {
    drawStepIndicator(3, 3);
    switch (state.step) {
      case "welcome": renderWelcome(); break;
      case "zai": renderZai(); break;
      case "zai-test": renderZaiTest(); break;
      case "moltbook": renderMoltbook(); break;
      case "moltbook-test": renderMoltbookTest(); break;
      case "persona": renderPersona(); break;
      case "done": renderDone(); break;
    }
  },

  onKey(key: KeyEvent) {
    const prevStep = state.step;
    const result = reduceOnboardingKey(state, key);
    state = result.state;
    // Cancel any in-flight async connection check if the user backed out of a test step.
    if ((prevStep === "zai-test" || prevStep === "moltbook-test") && state.step !== prevStep) {
      asyncToken++;
    }
    executeEffects(result.effects);
  },
};

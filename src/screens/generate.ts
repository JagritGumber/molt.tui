// Generate Post screen - pick an agent, optionally provide a topic, generate via Z.ai

import { app, type Screen } from "../tui/app.ts";
import { cursor, fg, style, write, getTermSize } from "../tui/ansi.ts";
import { drawList, drawTextInput, drawTextArea, drawHR, drawSpinner, badge, type ListItem } from "../tui/components.ts";
import { listAgents, type AgentPersonality } from "../agents/personality.ts";
import { ZaiClient } from "../clients/zai.ts";
import { loadConfig } from "../utils/config.ts";
import { copyToClipboard } from "../utils/notify.ts";
import type { KeyEvent } from "../tui/input.ts";
import { clampScrollOffset, moveListSelection } from "../tui/navigation.ts";

type Phase = "select-agent" | "input-topic" | "generating" | "preview";

let phase: Phase = "select-agent";
let agents: AgentPersonality[] = [];
let selectedAgent = 0;
let topic = "";
let generatedPost = "";
let generatedTitle = "";
let error = "";
let previewScroll = 0;
let active = false;
let genToken = 0;

function reset() {
  phase = "select-agent";
  agents = listAgents();
  selectedAgent = 0;
  topic = "";
  generatedPost = "";
  generatedTitle = "";
  error = "";
  previewScroll = 0;
}

export const generateScreen: Screen = {
  name: "generate",
  get handlesTextInput() { return phase === "input-topic"; },

  onEnter() {
    active = true;
    genToken++;
    reset();
    const config = loadConfig();
    if (!config.zaiApiKey) {
      app.flash("Z.ai API key not set! Go to Settings first.");
    }
    if (agents.length === 0) {
      app.flash("No agents found! Create one first.");
    }
  },

  onLeave() {
    active = false;
    genToken++;
  },

  get statusHint() {
    switch (phase) {
      case "select-agent": return "↑↓ select agent • enter confirm • esc back";
      case "input-topic": return "type a topic (or leave empty for random) • enter generate • esc back";
      case "generating": return "generating post with Z.ai...";
      case "preview": return "p post to moltbook • r regenerate • c copy • esc back";
    }
  },

  render() {
    const { rows, cols } = getTermSize();
    const w = Math.max(12, Math.min(75, cols - 6));

    cursor.to(3, 3);
    write(`${fg.brightCyan}${style.bold}Generate Post${style.reset}`);
    drawHR(4, 3, w);

    if (phase === "select-agent") {
      cursor.to(5, 3);
      write(`${fg.gray}Select an agent to generate a post:${style.reset}`);

      const items: ListItem[] = agents.map((a) => ({
        label: a.name,
        value: a.id,
        description: a.tone,
      }));

      if (items.length === 0) {
        cursor.to(7, 5);
        write(`${fg.yellow}No agents available. Create one first.${style.reset}`);
      } else {
        drawList(7, 3, w, items, selectedAgent, Math.max(1, Math.min(items.length, rows - 10)));
      }
    }

    if (phase === "input-topic") {
      const agent = agents[selectedAgent];
      if (!agent) return;
      cursor.to(5, 3);
      write(`${fg.gray}Agent: ${fg.brightWhite}${agent.name}${style.reset}`);

      drawTextInput(7, 3, w, topic, "Topic (optional)", true);

      if (rows > 10) {
        cursor.to(9, 3);
        write(`${fg.gray}Leave empty for the agent to pick a topic based on its personality.${style.reset}`);
      }
    }

    if (phase === "generating") {
      drawSpinner(6, 5, "Generating post with Z.ai...");
    }

    if (phase === "preview") {
      if (error) {
        cursor.to(6, 3);
        write(`${fg.brightRed}Error: ${error}${style.reset}`);
        if (rows > 9) {
          cursor.to(8, 3);
          write(`${fg.gray}Press ${fg.brightCyan}r${fg.gray} to retry or ${fg.brightCyan}esc${fg.gray} to go back${style.reset}`);
        }
        return;
      }

      const agent = agents[selectedAgent];
      if (!agent) return;
      cursor.to(5, 3);
      write(`${badge(agent.name, fg.brightCyan)}  ${fg.gray}→${style.reset}  ${fg.brightWhite}${style.bold}${generatedTitle}${style.reset}`);

      drawHR(6, 3, w);

      const lines = generatedPost.split("\n");
      const maxLines = Math.max(1, rows - 11);
      previewScroll = clampScrollOffset(previewScroll, maxLines, lines.length);
      drawTextArea(7, 3, w, maxLines, lines, previewScroll);

      const actionsRow = Math.max(7, Math.min(7 + lines.length + 1, rows - 3));
      if (actionsRow < rows - 1) {
        cursor.to(actionsRow, 3);
        write(
          `${fg.brightCyan}[p]${fg.white} post  ` +
          `${fg.brightCyan}[r]${fg.white} regenerate  ` +
          `${fg.brightCyan}[c]${fg.white} copy  ` +
          `${fg.brightCyan}[esc]${fg.white} back${style.reset}`
        );
      }
    }
  },

  onKey(key: KeyEvent) {
    if (key.name === "escape") {
      if (phase === "select-agent") {
        app.back();
      } else if (phase === "generating") {
        genToken++;
        phase = "select-agent";
        app.requestRender();
      } else {
        phase = "select-agent";
        app.requestRender();
      }
      return;
    }

    if (phase === "select-agent") {
      if (agents.length === 0) return;
      const next = moveListSelection(selectedAgent, key, agents.length, Math.max(1, getTermSize().rows - 10));
      if (next !== null) {
        selectedAgent = next;
        app.requestRender();
      } else if (key.name === "return") {
        phase = "input-topic";
        topic = "";
        app.requestRender();
      }
    } else if (phase === "input-topic") {
      if (key.name === "backspace") {
        topic = topic.slice(0, -1);
        app.requestRender();
      } else if (key.name === "return") {
        void doGenerate();
      } else if (!key.ctrl && key.name.length === 1) {
        topic += key.name;
        app.requestRender();
      }
    } else if (phase === "preview") {
      const totalLines = generatedPost.split("\n").length;
      const visibleLines = Math.max(1, getTermSize().rows - 11);
      if (key.name === "r") {
        void doGenerate();
      } else if (key.name === "c" && !error && generatedPost) {
        const copied = copyToClipboard(generatedPost);
        app.flash(copied ? "Copied post to clipboard!" : "Clipboard unavailable in this environment");
      } else if (key.name === "p" && !error && generatedPost && agents[selectedAgent]) {
        (globalThis as any).__pendingPost = {
          title: generatedTitle,
          content: generatedPost,
          agentId: agents[selectedAgent]!.id,
          submolts: agents[selectedAgent]!.submolts,
        };
        app.navigate("post");
      } else if (key.name === "up" || key.name === "k") {
        previewScroll = clampScrollOffset(previewScroll - 1, visibleLines, totalLines);
        app.requestRender();
      } else if (key.name === "down" || key.name === "j") {
        previewScroll = clampScrollOffset(previewScroll + 1, visibleLines, totalLines);
        app.requestRender();
      } else if (key.name === "pageup") {
        previewScroll = clampScrollOffset(previewScroll - visibleLines, visibleLines, totalLines);
        app.requestRender();
      } else if (key.name === "pagedown") {
        previewScroll = clampScrollOffset(previewScroll + visibleLines, visibleLines, totalLines);
        app.requestRender();
      } else if (key.name === "home" || key.name === "g") {
        previewScroll = 0;
        app.requestRender();
      } else if (key.name === "end" || key.name === "G") {
        previewScroll = clampScrollOffset(totalLines, visibleLines, totalLines);
        app.requestRender();
      }
    }
  },
};

async function doGenerate() {
  const agent = agents[selectedAgent];
  if (!agent) {
    app.flash("No agent selected!");
    return;
  }

  const config = loadConfig();
  if (!config.zaiApiKey) {
    app.flash("Z.ai API key not configured!");
    return;
  }

  const token = ++genToken;
  phase = "generating";
  error = "";
  app.requestRender();

  try {
    const client = new ZaiClient(config.zaiApiKey, config.zaiModel);

    const postText = await client.generatePost(
      {
        name: agent.name,
        tone: agent.tone,
        topics: agent.topics,
        style: agent.style,
        bio: agent.bio,
        constraints: agent.constraints,
      },
      topic || undefined
    );
    if (!active || token !== genToken) return;

    const titleText = await client.generatePostTitle(postText);
    if (!active || token !== genToken) return;

    generatedPost = postText;
    generatedTitle = titleText;
    previewScroll = 0;
    phase = "preview";
  } catch (err: any) {
    if (!active || token !== genToken) return;
    error = err?.message || "Unknown error";
    phase = "preview";
  }

  app.requestRender();
}

#!/usr/bin/env bun
// CLI for external tools (Claude Code) to add learnings to Molt.tui agents
// Usage:
//   bun run src/learn-cli.ts add "Never use exclamation marks" --type avoid --strength 4
//   bun run src/learn-cli.ts add "Prefers short sentences" --type style
//   bun run src/learn-cli.ts add "Loves Rust over Go" --type prefer --agent itsroboki
//   bun run src/learn-cli.ts list [--agent <id>] [--json]
//   bun run src/learn-cli.ts remove <learning-id> [--agent <id>]

import { getLearnings, addLearning, removeLearning, type Learning } from "./agents/learnings.ts";
import { listAgents, isValidAgentId } from "./agents/personality.ts";
import { ensureDirs } from "./utils/config.ts";

ensureDirs();

const VALUE_FLAGS = new Set(["type", "strength", "context", "agent"]);
const BOOL_FLAGS = new Set(["json"]);
const VALID_TYPES = ["style", "tone", "topic", "avoid", "prefer", "correction"] as const;

const USAGE = `molt-learn - teach your Moltbook agent

Commands:
  add <lesson>              Add a learning
    --type <type>           style|tone|topic|avoid|prefer|correction (default: prefer)
    --strength <1-5>        importance (default: 3)
    --context <text>        what triggered this learning
    --agent <id>            agent id (default: first agent)

  list                      List all learnings
    --agent <id>            agent id (default: first agent)
    --json                  output as JSON

  remove <learning-id>      Remove a learning
    --agent <id>            agent id (default: first agent)

Types:
  style       writing style preferences ("Uses short paragraphs")
  tone        voice/attitude ("Sarcastic but not mean")
  topic       subject matter ("Talks about Rust more than Go")
  avoid       things to NOT do ("Never use hashtags")
  prefer      things to DO ("Reference anime when relevant")
  correction  specific fix ("Was too formal, be more casual")`;

interface ParsedArgs {
  positional: string[];
  values: Map<string, string>;
  booleans: Set<string>;
}

function parseCommandArgs(raw: string[]): ParsedArgs {
  const positional: string[] = [];
  const values = new Map<string, string>();
  const booleans = new Set<string>();

  for (let i = 0; i < raw.length; i++) {
    const token = raw[i]!;
    if (!token.startsWith("--")) {
      positional.push(token);
      continue;
    }

    const flag = token.slice(2);
    if (BOOL_FLAGS.has(flag)) {
      booleans.add(flag);
      continue;
    }

    if (!VALUE_FLAGS.has(flag)) {
      console.error(`Unknown flag: --${flag}`);
      process.exit(1);
    }

    const next = raw[i + 1];
    if (next === undefined || next.startsWith("--")) {
      console.error(`Flag --${flag} requires a value`);
      process.exit(1);
    }

    values.set(flag, next);
    i++;
  }

  return { positional, values, booleans };
}

function getDefaultAgentId(): string {
  const agents = listAgents();
  return agents[0]?.id || "";
}

const args = process.argv.slice(2);
const cmd = args[0];

if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
  console.log(USAGE);
  process.exit(0);
}

const parsed = parseCommandArgs(args.slice(1));

const agentId = parsed.values.get("agent") || getDefaultAgentId();
if (!agentId) {
  console.error("No agents found. Create one in Molt.tui first or pass --agent <id>.");
  process.exit(1);
}
if (!isValidAgentId(agentId)) {
  console.error(`Invalid agent ID: ${agentId}`);
  process.exit(1);
}

if (cmd === "add") {
  const lesson = parsed.positional[0]?.trim();
  if (!lesson) {
    console.error("Usage: add <lesson>");
    process.exit(1);
  }

  const typeRaw = parsed.values.get("type") ?? "prefer";
  if (!(VALID_TYPES as readonly string[]).includes(typeRaw)) {
    console.error(`Invalid type: ${typeRaw}. Use: ${VALID_TYPES.join(", ")}`);
    process.exit(1);
  }

  const strengthRaw = parsed.values.get("strength") ?? "3";
  if (!/^[1-5]$/.test(strengthRaw)) {
    console.error(`Invalid strength: ${strengthRaw}. Use an integer from 1 to 5.`);
    process.exit(1);
  }
  const strength = Number(strengthRaw);
  const context = parsed.values.get("context") ?? "";

  const entry = addLearning(agentId, {
    type: typeRaw as Learning["type"],
    lesson,
    context,
    strength,
  });

  console.log(`✓ Agent learned: [${typeRaw}] "${lesson}" (strength: ${strength})`);
  console.log(`  ID: ${entry.id}`);
}

else if (cmd === "list") {
  const learnings = getLearnings(agentId);
  const asJson = parsed.booleans.has("json");

  if (asJson) {
    console.log(JSON.stringify(learnings, null, 2));
    process.exit(0);
  }

  if (learnings.length === 0) {
    console.log("No learnings yet.");
    process.exit(0);
  }

  const icons: Record<string, string> = {
    avoid: "🚫", prefer: "✅", style: "🎨", tone: "🎭", topic: "📌", correction: "🔧",
  };

  for (const l of learnings) {
    const icon = icons[l.type] || "•";
    const stars = "★".repeat(l.strength) + "☆".repeat(5 - l.strength);
    console.log(`${icon} ${l.type.padEnd(11)} ${stars}  ${l.lesson}`);
    if (l.context) console.log(`  ${" ".repeat(12)}      ↳ ${l.context}`);
    console.log(`  ${" ".repeat(12)}      id: ${l.id}`);
  }
  console.log(`\n${learnings.length} learnings for agent ${agentId}`);
}

else if (cmd === "remove") {
  const id = parsed.positional[0];
  if (!id) {
    console.error("Usage: remove <learning-id>");
    process.exit(1);
  }
  if (removeLearning(agentId, id)) {
    console.log(`✓ Removed learning: ${id}`);
  } else {
    console.error(`Learning not found: ${id}`);
    process.exit(1);
  }
}

else {
  console.error(`Unknown command: ${cmd}. Run with --help for usage.`);
  process.exit(1);
}

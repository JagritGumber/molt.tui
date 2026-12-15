// Agent personality management - CRUD for agent profiles stored as JSON

import { existsSync, readFileSync, readdirSync, unlinkSync } from "fs";
import { join } from "path";
import { atomicWriteJson, getAgentsDir, ensureDirs } from "../utils/config.ts";

export interface AgentPersonality {
  id: string;
  name: string;
  tone: string;
  topics: string[];
  style: string;
  bio: string;
  constraints: string;
  submolts: string[];
  moltbookAgentId: string;
  createdAt: string;
  updatedAt: string;
}

const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

export function isValidAgentId(id: string): boolean {
  return SAFE_ID_RE.test(id) && !id.includes("..");
}

function agentPath(id: string): string {
  return join(getAgentsDir(), `${id}.json`);
}

function generateId(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 30) || "agent";
  const rand = Math.random().toString(36).slice(2, 6);
  return `${slug}-${Date.now().toString(36)}-${rand}`;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
}

function normalizeAgent(raw: unknown): AgentPersonality | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.id !== "string" || !isValidAgentId(obj.id)) return null;
  if (typeof obj.name !== "string" || !obj.name.trim()) return null;
  const createdAt = typeof obj.createdAt === "string" ? obj.createdAt : "";
  return {
    id: obj.id,
    name: obj.name,
    tone: typeof obj.tone === "string" ? obj.tone : "",
    topics: asStringArray(obj.topics),
    style: typeof obj.style === "string" ? obj.style : "",
    bio: typeof obj.bio === "string" ? obj.bio : "",
    constraints: typeof obj.constraints === "string" ? obj.constraints : "",
    submolts: asStringArray(obj.submolts),
    moltbookAgentId: typeof obj.moltbookAgentId === "string" ? obj.moltbookAgentId : "",
    createdAt,
    updatedAt: typeof obj.updatedAt === "string" ? obj.updatedAt : createdAt,
  };
}

export function listAgents(): AgentPersonality[] {
  ensureDirs();
  const dir = getAgentsDir();
  const files = readdirSync(dir).filter((f) => f.endsWith(".json"));
  const agents: AgentPersonality[] = [];
  for (const f of files) {
    try {
      const normalized = normalizeAgent(JSON.parse(readFileSync(join(dir, f), "utf-8")));
      if (normalized) agents.push(normalized);
    } catch {
      // Skip corrupt agent file
    }
  }
  return agents;
}

export function getAgent(id: string): AgentPersonality | null {
  if (!isValidAgentId(id)) return null;
  const p = agentPath(id);
  if (!existsSync(p)) return null;
  try {
    return normalizeAgent(JSON.parse(readFileSync(p, "utf-8")));
  } catch {
    return null;
  }
}

export function createAgent(data: Omit<AgentPersonality, "id" | "createdAt" | "updatedAt">): AgentPersonality {
  ensureDirs();
  const now = new Date().toISOString();
  let id = generateId(data.name);
  while (existsSync(agentPath(id))) {
    id = generateId(data.name);
  }
  const agent: AgentPersonality = {
    ...data,
    id,
    createdAt: now,
    updatedAt: now,
  };
  atomicWriteJson(agentPath(agent.id), agent);
  return agent;
}

export function updateAgent(id: string, data: Partial<AgentPersonality>): AgentPersonality | null {
  if (!isValidAgentId(id)) return null;
  const agent = getAgent(id);
  if (!agent) return null;
  const updated: AgentPersonality = {
    ...agent,
    ...data,
    id,
    createdAt: agent.createdAt,
    updatedAt: new Date().toISOString(),
  };
  atomicWriteJson(agentPath(id), updated);
  return updated;
}

export function deleteAgent(id: string): boolean {
  if (!isValidAgentId(id)) return false;
  const p = agentPath(id);
  if (!existsSync(p)) return false;
  unlinkSync(p);
  return true;
}

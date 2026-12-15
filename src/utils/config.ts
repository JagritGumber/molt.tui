import { homedir } from "os";
import { join } from "path";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "fs";

export interface Config {
  zaiApiKey: string;
  zaiModel: string;
  moltbookApiKey: string;
  moltbookAgentId: string;
  dataDir: string;
}

export function getConfigDir(): string {
  const envHome = process.env.MOLTUI_HOME?.trim();
  return envHome ? envHome : join(homedir(), ".moltui");
}

export function getAgentsDir(): string {
  return join(getConfigDir(), "agents");
}

export function getConfigFile(): string {
  return join(getConfigDir(), "config.json");
}

function createDefaultConfig(): Config {
  return {
    zaiApiKey: "",
    zaiModel: "GLM-4.7-FlashX",
    moltbookApiKey: "",
    moltbookAgentId: "",
    dataDir: getConfigDir(),
  };
}

export function atomicWriteJson(filePath: string, data: unknown): void {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(data, null, 2));
    renameSync(tmp, filePath);
  } catch (err) {
    try {
      if (existsSync(tmp)) unlinkSync(tmp);
    } catch {
      // Ignore cleanup failure
    }
    throw err;
  }
}

export function ensureDirs() {
  for (const dir of [getConfigDir(), getAgentsDir()]) {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  }
}

function asString(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

export function loadConfig(): Config {
  ensureDirs();
  const configFile = getConfigFile();
  const defaults = createDefaultConfig();

  if (!existsSync(configFile)) {
    atomicWriteJson(configFile, defaults);
    return defaults;
  }

  try {
    const parsed = JSON.parse(readFileSync(configFile, "utf-8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return defaults;
    }
    const raw = parsed as Record<string, unknown>;
    const rawModel = asString(raw.zaiModel, defaults.zaiModel).trim();
    const rawDataDir = asString(raw.dataDir, defaults.dataDir).trim();
    return {
      zaiApiKey: asString(raw.zaiApiKey, defaults.zaiApiKey),
      zaiModel: rawModel || defaults.zaiModel,
      moltbookApiKey: asString(raw.moltbookApiKey, defaults.moltbookApiKey),
      moltbookAgentId: asString(raw.moltbookAgentId, defaults.moltbookAgentId),
      dataDir: rawDataDir || defaults.dataDir,
    };
  } catch {
    return defaults;
  }
}

export function saveConfig(config: Config) {
  ensureDirs();
  atomicWriteJson(getConfigFile(), config);
}

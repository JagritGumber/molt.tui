import { homedir } from "os";
import { join } from "path";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";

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

export function ensureDirs() {
  for (const dir of [getConfigDir(), getAgentsDir()]) {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  }
}

export function loadConfig(): Config {
  ensureDirs();
  const configFile = getConfigFile();
  const defaults = createDefaultConfig();

  if (!existsSync(configFile)) {
    writeFileSync(configFile, JSON.stringify(defaults, null, 2));
    return defaults;
  }

  try {
    const parsed = JSON.parse(readFileSync(configFile, "utf-8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return defaults;
    }
    return {
      ...defaults,
      ...(parsed as Partial<Config>),
    };
  } catch {
    return defaults;
  }
}

export function saveConfig(config: Config) {
  ensureDirs();
  writeFileSync(getConfigFile(), JSON.stringify(config, null, 2));
}

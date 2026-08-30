import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface CliConfig {
  api_key?: string;
  api_url?: string;
}

export function configDir(): string {
  return process.env.CAPLIA_CONFIG_DIR ?? join(homedir(), ".config", "caplia");
}

function configPath(): string {
  return join(configDir(), "config.json");
}

export function readConfig(): CliConfig {
  try {
    return JSON.parse(readFileSync(configPath(), "utf8")) as CliConfig;
  } catch {
    return {};
  }
}

export function writeConfig(cfg: CliConfig): void {
  mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  writeFileSync(configPath(), JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
  // mode is ignored when the file already exists; enforce it every write.
  chmodSync(configPath(), 0o600);
}

export const KEY_PATTERN = /^cap_(inv|fnd)_(live|test)_[A-Za-z0-9]{32}$/;

export interface KeyInfo {
  type: "investor" | "founder";
  env: "live" | "test";
}

export function parseKey(key: string): KeyInfo | null {
  const m = KEY_PATTERN.exec(key);
  if (!m) return null;
  return { type: m[1] === "inv" ? "investor" : "founder", env: m[2] as "live" | "test" };
}

export function maskKey(key: string): string {
  return key.length > 16 ? `${key.slice(0, 13)}…${key.slice(-4)}` : "(invalid)";
}

export const PROD_URL = "https://api.venture.caplia.ai";
export const SANDBOX_URL = "https://api-sandbox.venture.caplia.ai";

export interface AuthOverrides {
  key?: string;
  apiUrl?: string;
}

/**
 * Key precedence: --key flag, CAPLIA_API_KEY, stored config.
 * URL precedence: --api-url flag, CAPLIA_API_URL, stored config, then derived
 * from the key itself: test keys route to the sandbox, live keys to production.
 */
export function resolveAuth(overrides: AuthOverrides): { key: string | null; baseUrl: string; keySource: string } {
  const cfg = readConfig();
  let key: string | null = null;
  let keySource = "none";
  if (overrides.key) {
    key = overrides.key;
    keySource = "flag";
  } else if (process.env.CAPLIA_API_KEY) {
    key = process.env.CAPLIA_API_KEY;
    keySource = "env";
  } else if (cfg.api_key) {
    key = cfg.api_key;
    keySource = "config";
  }
  const derived = key && parseKey(key)?.env === "test" ? SANDBOX_URL : PROD_URL;
  const baseUrl = overrides.apiUrl ?? process.env.CAPLIA_API_URL ?? cfg.api_url ?? derived;
  return { key, baseUrl: baseUrl.replace(/\/+$/, ""), keySource };
}

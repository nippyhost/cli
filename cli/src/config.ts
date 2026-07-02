import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const CONFIG_DIR = join(homedir(), '.config', 'nippy');
const CONFIG_PATH = join(CONFIG_DIR, 'config.json');

export const WEB_BASE = process.env.NIPPY_WEB_BASE ?? 'https://nippy.host';
export const API_BASE = process.env.NIPPY_API_BASE ?? 'https://api.nippy.host';
export const TOKEN_PAGE = `${WEB_BASE}/settings/api-tokens`;

interface StoredConfig {
  token?: string;
}

const readConfig = (): StoredConfig => {
  try {
    return JSON.parse(readFileSync(CONFIG_PATH, 'utf8')) as StoredConfig;
  } catch {
    return {};
  }
};

/** `NIPPY_TOKEN` (CI) always wins over the stored login. */
export const resolveToken = (): string | undefined =>
  process.env.NIPPY_TOKEN ?? readConfig().token;

export const storeToken = (token: string): string => {
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(CONFIG_PATH, `${JSON.stringify({ token }, null, 2)}\n`, { mode: 0o600 });
  chmodSync(CONFIG_PATH, 0o600); // in case the file pre-existed with wider bits
  return CONFIG_PATH;
};

export const clearToken = (): boolean => {
  if (!existsSync(CONFIG_PATH)) return false;
  unlinkSync(CONFIG_PATH);
  return true;
};

export const tokenSource = (): 'env' | 'config' | 'none' => {
  if (process.env.NIPPY_TOKEN) return 'env';
  if (readConfig().token) return 'config';
  return 'none';
};

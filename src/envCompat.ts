import { applyLegacyEnv } from './config/legacyEnv.js';
export { applyLegacyEnv, LEGACY_ENV_PREFIX, ENV_PREFIX } from './config/legacyEnv.js';

// Runs on import so every module evaluated after this one sees the aliases —
// entry points import this file FIRST (ESM hoists imports above any call).
applyLegacyEnv();

import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

/**
 * Default DB path: the new name, unless only the pre-rename file exists — an
 * in-place upgrade must open the registry it already has, never a fresh one.
 */
export function defaultDbPath(dataDir = 'data'): string {
  const modern = join(dataDir, 'hatchabot.sqlite');
  const legacy = join(dataDir, 'agentclaw.sqlite');
  return !existsSync(modern) && existsSync(legacy) ? legacy : modern;
}

export function databasePath(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(env.HATCHABOT_DB ?? defaultDbPath());
}

/**
 * The folder the database is in, absolute (HATCHABOT_DB, else the default):
 * build logs live beside it, not in the checkout (prod checkouts have no
 * data/).
 */
export function databaseDir(env: NodeJS.ProcessEnv = process.env): string {
  return dirname(databasePath(env));
}

/** Default backups dir, same rule: prefer the old dir when only it exists. */
export function defaultBackupsDir(): string {
  const modern = join(homedir(), 'hatchabot-backups');
  const legacy = join(homedir(), 'agentclaw-backups');
  return !existsSync(modern) && existsSync(legacy) ? legacy : modern;
}

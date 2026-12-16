import { createHash } from 'node:crypto';
import type { RuntimeProvider } from '../../providers/provider.js';

/**
 * The vault can already hold the next build's key. Compare with the running
 * container as well. Only lengths and salted digests leave it, and neither
 * the diagnostics nor any control-plane credentials are sent to it.
 */
const runtimeKeys = `[ -x "/home/node/.openclaw/on-rebuild.sh" ] || exit 0
node <<'HB_HOOK_KEYS'
const fs = require('node:fs'), crypto = require('node:crypto');
const salt = crypto.randomUUID(), keys = new Map();
function add(value) {
  if (typeof value !== 'string' || !value || value.length > 8192) return;
  keys.set(crypto.createHash('sha256').update(salt).update(value).digest('hex'), value.length);
}
function walk(value) {
  for (const [name, item] of Object.entries(value)) {
    if (item && typeof item === 'object') walk(item);
    else if (/token|secret|password|passphrase|authorization|key$/i.test(name)) add(item);
  }
}
walk(JSON.parse(fs.readFileSync((process.env.OPENCLAW_STATE_DIR || process.env.HOME + '/.openclaw') + '/openclaw.json', 'utf8')));
for (const [name, value] of Object.entries(process.env)) {
  if (!/^(?:_|PWD|OLDPWD|SHLVL|HOME|PATH|LANG|TERM|TZ)$/.test(name)) add(value);
}
process.stdout.write(JSON.stringify({salt, keys: [...keys]}));
HB_HOOK_KEYS`;

type Fingerprint = readonly [digest: string, length: number];
export interface HookKeys {
  salt: string;
  keys: Fingerprint[];
}

/** Snapshot before the hook can replace its config, or a rejected exec loses the container. */
export async function readRuntimeHookKeys(provider: RuntimeProvider, ref: string): Promise<HookKeys | undefined> {
  try {
    const res = await provider.execShell(ref, runtimeKeys, { timeoutMs: 5000 });
    if (res.code !== 0 || res.signalled || res.timedOut || !res.stdout || res.stdout.length > 65536) return;
    const { salt, keys } = JSON.parse(res.stdout);
    if (typeof salt === 'string' && salt.length <= 64 && Array.isArray(keys) && keys.every(
      pair => Array.isArray(pair) && /^[a-f0-9]{64}$/.test(pair[0]) && Number.isSafeInteger(pair[1]) && pair[1] > 0,
    )) return { salt, keys };
  } catch { /* The hook still runs. Without its keys, diagnostics are omitted. */ }
}

export function runtimeHookValues({ salt, keys }: HookKeys, text: string, known: string[]): string[] {
  const hash = (s: string) => createHash('sha256').update(salt).update(s).digest('hex');
  const covered = new Set(known.filter(Boolean).map(hash));
  const lengths = new Set<number>();
  const unknown = new Set<string>();
  for (const [digest, length] of keys) {
    if (length > text.length || covered.has(digest)) continue;
    lengths.add(length);
    unknown.add(digest);
  }
  // A damaged config must not turn a bounded diagnostic into unbounded work.
  if (lengths.size * text.length > 100_000) throw new Error('Runtime credential comparison too large');
  const matches = [];
  for (const length of lengths) {
    for (let i = 0; i <= text.length - length; i++) {
      const part = text.slice(i, i + length);
      if (unknown.delete(hash(part))) matches.push(part);
      if (!unknown.size) return matches;
    }
  }
  return matches;
}

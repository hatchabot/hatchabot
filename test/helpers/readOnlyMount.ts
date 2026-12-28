import { chmodSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Runs `fn` with a folder as a volume mounted `:ro` is: nothing in it can be
 * written, made or removed. By its modes, so not for root, who writes anyway.
 */
export function asReadOnlyMount<T>(dir: string, fn: () => T): T {
  if (process.getuid?.() === 0) return fn();
  const all = [dir, ...readdirSync(dir, { recursive: true, encoding: 'utf8' }).map((f) => join(dir, f))].map((f) => ({ f, mode: statSync(f).mode & 0o777 }));
  for (const { f, mode } of [...all].reverse()) chmodSync(f, mode & 0o555);
  try { return fn(); } finally { for (const { f, mode } of all) chmodSync(f, mode); }
}

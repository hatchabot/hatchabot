import { createHash } from 'node:crypto';

/**
 * How a token kept in `cli_tokens` (a person's CLI tokens, and an agent's
 * call token: agentCallStore.ts) and in `ops_tokens` (the ops door's,
 * store.ts) is hashed: SHA-256, in hex, as every release has written them.
 * Not the memory search's keys: those are embedKeyHash's (src/embedder/).
 */
export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

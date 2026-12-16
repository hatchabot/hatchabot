const REF = '$secretRef';
/** Where one waiting secret value is kept: its request's own place (`id`, made as its secrets are stored), under its agent and key. */
export const pendingSecretRef = (agentId: string, id: string, key: string): string => `app-pending/${agentId}/${id}/${key}`;
/**
 * Where releases before HB-1735 kept it, one place per agent and key for every
 * request: still read and deleted, never written. Kept for good: a request
 * saved before this release names it, and nothing moves it (the boot move
 * takes only plain values, and runs once); without it, that request's secrets
 * are lost.
 */
const sharedSecretRef = (agentId: string, key: string): string => `app-pending/${agentId}/${key}`;
const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** This agent's own place for this key: a request's (pendingSecretRef), or the one older releases shared. */
const isOwnRef = (agentId: string, key: string, ref: unknown): ref is string => {
  if (typeof ref !== 'string') return false;
  if (ref === sharedSecretRef(agentId, key)) return true;
  const head = `app-pending/${agentId}/`, tail = `/${key}`;
  if (!ref.startsWith(head) || !ref.endsWith(tail) || ref.length < head.length + tail.length) return false;
  return REQUEST_ID.test(ref.slice(head.length, ref.length - tail.length));
};

/** The secret refs a row names: only this agent's own places for each key (isOwnRef), whatever else the row says. */
export function pendingSecretRefs(agentId: string, values: Record<string, unknown>): string[] {
  return Object.entries(values).flatMap(([k, v]) => {
    const ref = v && typeof v === 'object' ? (v as Record<string, unknown>)[REF] : undefined;
    return isOwnRef(agentId, k, ref) ? [ref] : [];
  });
}

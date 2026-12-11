/**
 * Who may give an agent's OpenClaw its owner commands: its owner's own chat
 * identities, written at every build and put right by the schedules' sweep
 * when they drift. (HB-1620: this was in lifecycle/provision.ts.)
 */
import type { Store } from '../../store/store.js';

/**
 * The agent owner's own chat ids, as OpenClaw command owners. Nobody known
 * yet: a placeholder that matches no one, because an EMPTY list lets OpenClaw
 * make the first person approved the owner (2026-09-29).
 */
export function commandOwnersFor(store: Pick<Store, 'memberIdentities' | 'knownChannelUserId'>, agent: { id: string; ownerId: string }): string[] {
  const ids = store.memberIdentities(agent.id, agent.ownerId);
  const out: string[] = [];
  const tg = ids.telegram ?? store.knownChannelUserId(agent.ownerId);
  if (tg && /^\d{1,32}$/.test(tg)) out.push(`telegram:${tg}`);
  for (const kind of ['discord', 'slack'] as const) {
    const id = ids[kind];
    if (id && /^[A-Za-z0-9]{1,40}$/.test(id)) out.push(`${kind}:${id}`);
  }
  return out.length ? out : ['telegram:0'];
}

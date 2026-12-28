/**
 * The name a new agent may have, and the slug its row gets: one rule for
 * making one, importing a shared file, cloning, making a child and accepting
 * a share (HB-2185). A rename has its own check (agentEdits.ts): it leaves
 * the slug as it is.
 */
import type { Agent } from '../../domain/types.js';
import type { Store } from '../../store/store.js';
import { freeSlug, slugify, slugLosesPart } from '../../domain/slug.js';

type Agents = Pick<Store, 'listAgents'>;

/** The agent of this account that is called that now (case and outer spaces aside), an archived one too. */
export function agentNamed(store: Agents, ownerId: string, name: string): Agent | undefined {
  const plain = (s: string) => s.trim().toLowerCase();
  return store.listAgents(ownerId).find((a) => plain(a.name) === plain(name));
}

/**
 * Why a new agent of this name could not have its slug, or undefined. An
 * agent keeps the slug it was made with when it is renamed, so the one that
 * has it may be called something else now: it was refused as "You already
 * have an agent called …" with that other name. A name that loses part of
 * itself in its slug is given a free one instead (slugForNew).
 */
export function shortNameTaken(store: Agents, ownerId: string, name: string): string | undefined {
  if (slugLosesPart(name)) return undefined;
  const slug = slugify(name), has = store.listAgents(ownerId).find((a) => a.slug === slug);
  return has && `"${name.trim()}" would need the short name "${slug}", which your agent "${has.name}"${has.state === 'ARCHIVED' ? ' (archived)' : ''} has kept since it was made.`;
}

/** Why no new agent of this account may have the name, or undefined: caught here, not by the table's UNIQUE(owner_id, slug), a 500. */
export function newNameRefusal(store: Agents, ownerId: string, name: string): string | undefined {
  const same = agentNamed(store, ownerId, name);
  if (same) return `You already have an agent called "${same.name}" (${same.state.toLowerCase()}). Pick a different name, or delete that one first.`;
  const taken = shortNameTaken(store, ownerId, name);
  return taken && `${taken} Pick a different name.`;
}

/**
 * The slug a new agent of this name gets: a free one where the name lost
 * part of itself in it, else the name's own (newNameRefusal has refused a
 * taken one). An archived agent's is taken: its row, and the folder in its
 * volume (`agents/<slug>`), wait for it. A deleted one's is free:
 * containers, volumes and the backups named after them carry the agent's id
 * beside the slug.
 */
export function slugForNew(store: Agents, ownerId: string, name: string): string {
  if (!slugLosesPart(name)) return slugify(name);
  const taken = new Set(store.listAgents(ownerId).map((a) => a.slug));
  return freeSlug(name, (slug) => taken.has(slug));
}

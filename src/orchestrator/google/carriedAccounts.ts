import { createHash } from 'node:crypto';
import type { SecretStore } from '../../secrets/secretStore.js';
import type { Store } from '../../store/store.js';

/**
 * An agent's Google accounts in its Download copy or its move (HB-2135). The
 * sign-ins ride its volume (GOG_HOME), but which accounts are its own is rows
 * here, so the copy names them. Without that, its first start there took the
 * "Google accounts" section out of its AGENTS.md, the one thing that tells
 * it that it has them (HB-0394), and nobody was told to attach them again.
 */
export interface CarriedAccount {
  email: string;
  services: string[];
  gmailNoSend?: true;
  /** Its sign-in is on the volume that goes along: not so for one attached while the agent was stopped, until its next start. */
  held?: true;
  /** SHA-256 of the token it is attached with, never the token: how an import knows the file's sign-in for the importer's own. */
  signIn?: string;
  /** Not attached where it came from either: named by a file there, not shown to be its owner's. A move attaches none of these. */
  waiting?: true;
}
/** More than anyone attaches to one agent; a copy that names more is made up. */
export const MAX_CARRIED_ACCOUNTS = 24;

type AccountStore = Pick<Store, 'agentHold' | 'connectionRemovals' | 'connectionsRemovedFrom' | 'getConnection' | 'listAgentConnections'>;
type Secrets = Pick<SecretStore, 'get'>;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const signInOf = async (secrets: Secrets, ref: string): Promise<string | undefined> => {
  const token = await secrets.get(ref).catch(() => undefined);
  return token ? createHash('sha256').update(token).digest('hex') : undefined;
};

/** Its accounts, for the file: those attached to it, then those that came with its own copy and still wait to be. */
export async function accountsToCarry(deps: { store: AccountStore; secrets: Secrets }, agentId: string): Promise<CarriedAccount[]> {
  const carried: CarriedAccount[] = [];
  for (const at of deps.store.listAgentConnections(agentId)) {
    const conn = deps.store.getConnection(at.connectionId);
    if (!conn) continue;
    const signIn = await signInOf(deps.secrets, conn.secretRef);
    carried.push({ email: conn.email, services: conn.services, ...(at.gmailNoSend ? { gmailNoSend: true } : {}), ...(at.materializedAt ? { held: true } : {}), ...(signIn ? { signIn } : {}) });
  }
  return [...carried, ...waitingAccounts(deps.store, agentId).map((a): CarriedAccount => ({ ...a, waiting: true }))].slice(0, MAX_CARRIED_ACCOUNTS);
}

/**
 * The accounts an imported agent came with, for its new owner. Their own
 * connection of the same address is attached when the copy is shown to be
 * theirs: it came by a move to their account (`byMove`) from where it was
 * attached, or it holds the very sign-in that connection does. Never by the address alone: a file is
 * unsigned, and one passed around could name the importer's address and have
 * their mail read by an agent with tasks of its own (as its folders,
 * HB-1999). The rest are returned, and kept as waiting for them: the agent is
 * still told of what it holds, and its owner which to connect and attach.
 * Attaching is the row alone: the start's sync imports the token.
 */
export async function attachCarried(
  deps: { store: AccountStore & Pick<Store, 'attachConnection' | 'setAgentHold'> & { connections: Pick<Store['connections'], 'findConnection'> }; secrets: Secrets },
  agent: { id: string; ownerId: string }, carried: readonly CarriedAccount[], byMove: boolean,
): Promise<CarriedAccount[]> {
  const waiting: CarriedAccount[] = [];
  const accounts = carried.filter((a, i) => carried.findIndex((b) => same(a.email, b.email)) === i);
  for (const account of accounts) {
    const mine = deps.store.connections.findConnection(agent.ownerId, 'google', account.email);
    if (mine && ((byMove && !account.waiting) || (account.signIn && await signInOf(deps.secrets, mine.secretRef) === account.signIn))) {
      deps.store.attachConnection(agent.id, mine.id, account.gmailNoSend === true);
    } else waiting.push(account);
  }
  // Those attached too: until the start's sync has put their token in, it is their sign-in from the copy that it holds.
  if (accounts.length) deps.store.setAgentHold(agent.id, 'google-to-attach', JSON.stringify(accounts));
  return waiting;
}

/** The accounts it came with, less those taken off it since. */
export function cameWith(store: AccountStore, agentId: string): CarriedAccount[] {
  const kept = store.agentHold(agentId, 'google-to-attach');
  if (!kept) return [];
  const off = [...store.connectionRemovals(agentId), ...store.connectionsRemovedFrom(agentId).map((r) => r.email)];
  return (JSON.parse(kept) as CarriedAccount[]).filter((a) => !off.some((email) => same(email, a.email)));
}
/** Those of them that are its owner's to attach still. */
export function waitingAccounts(store: AccountStore, agentId: string): CarriedAccount[] {
  const came = cameWith(store, agentId);
  const attached = came.length ? store.listAgentConnections(agentId).flatMap((at) => store.getConnection(at.connectionId)?.email ?? []) : [];
  return came.filter((a) => !attached.some((email) => same(email, a.email)));
}

/** The addresses of all of them, for a move's own words where it left. */
export const accountEmails = (store: AccountStore, agentId: string): string[] => [
  ...store.listAgentConnections(agentId).flatMap((at) => store.getConnection(at.connectionId)?.email ?? []),
  ...waitingAccounts(store, agentId).map((a) => a.email),
];

/** What gog lists on its volume now: an account it came with that was taken off there, by the agent say, is not one it holds any more. */
export function noteHeld(store: AccountStore & Pick<Store, 'setAgentHold'>, agentId: string, listed: readonly string[]): void {
  const came = cameWith(store, agentId);
  const gone = (a: CarriedAccount) => a.held && !listed.some((email) => same(email, a.email));
  if (came.some(gone)) store.setAgentHold(agentId, 'google-to-attach', JSON.stringify(came.map((a) => (gone(a) ? { ...a, held: undefined } : a))));
}

/** Up to about 100 characters of addresses: an outcome holds 600, and says other things too. */
export function namedAccounts(emails: readonly string[]): string {
  const named = emails.filter((_, i) => i === 0 || emails.slice(0, i + 1).join(', ').length <= 100);
  const more = emails.length - named.length;
  return `Google account${emails.length === 1 ? '' : 's'} ${named.join(', ')}${more ? ` and ${more} more` : ''}`;
}

/** What an import says of those that wait, in its outcome. */
export function waitingWords(waiting: readonly CarriedAccount[]): string {
  const one = waiting.length === 1;
  return `Its ${namedAccounts(waiting.map((a) => a.email))} ${one ? 'is' : 'are'} not attached to it here: connect ${one ? 'it' : 'each'} under Settings → Connections if it is not yet, ` +
    `then attach it on the agent's Data tab (Connections).${waiting.some((a) => a.held) ? ` Until then it goes on with the sign-in${one ? '' : 's'} it came with.` : ''}`;
}

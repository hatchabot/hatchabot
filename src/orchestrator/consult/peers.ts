import type { Agent } from '../../domain/types.js';
import type { SecretStore } from '../../secrets/secretStore.js';
import { mintAgentCallToken, type AgentCallStore } from '../../store/agentCallStore.js';
import type { Store } from '../../store/store.js';
import { refused, said, type Answer } from './answers.js';
import { keyedLock } from '../../util/queues.js';

/** One agent's peers as the owner sees them: those it may consult, and every agent it could. */
export interface PeersView {
  peers: PeerCandidate[];
  candidates: PeerCandidate[];
}
/**
 * An agent this one could ask: whether it may (`granted`), may ask it to act
 * (`allowActions`), and whether it may ask this one back (`asksBack`) and have
 * this one act on what it asks (`asksBackActs`, set on its own sheet: shown
 * here so taking its asking away says what goes with it, review); and,
 * for the picker (HB-1582), whether it is asleep (a consult wakes it),
 * stopped otherwise (a consult is refused until it is started), or failed (a
 * consult is refused until it runs again: started is not enough, review).
 */
export interface PeerCandidate { id: string; name: string; granted: boolean; allowActions: boolean; asksBack: boolean; asksBackActs: boolean; asleep: boolean; stopped: boolean; failed: boolean }

/** Who needs a rebuild after a change to the grants: the asking side installs (or removes) the call-agent tool then. */
export type NeedsRebuild = Array<{ id: string; name: string; state: Agent['state'] }>;

/** What a change to one link answers (HB-1582): the agent's view as it is now, who needs a rebuild, and a note when one of them is asleep. */
export interface LinkResult extends PeersView {
  needRebuild: NeedsRebuild;
  note?: string;
}

/** What a mesh did: the counts, who needs a rebuild, who was asleep, and who was left out and why. */
export interface MeshResult {
  connected: boolean;
  agents: number;
  changed: number;
  grants: number;
  needRebuild: NeedsRebuild;
  note?: string;
  skipped: Array<{ name: string; reason: string }>;
}

/**
 * Which agents may consult which (HB-0808 step 13): the owner's grants, one
 * agent's at a time, one link between two (HB-1582), or a whole selection
 * to each other, and the call token
 * an agent with a grant holds. Same owner only; never the Hatchabot agent,
 * nor a copy that moved away or is gone.
 *
 * It owns `callTokenMints` (one mint per agent at a time). No timer.
 */
export interface Peers {
  /** The owner's view: this agent's granted peers + the pickable candidates. */
  view(agent: Agent, ownerId: string): PeersView;
  /**
   * Replace this agent's grants with `peerIds` (those that are the owner's
   * own agents) and its "may ask it to act" with `allowActions` (of those);
   * a call token minted when any is granted. Answers the grants kept.
   */
  set(agent: Agent, ownerId: string, peerIds: string[], allowActions: string[] | undefined): Promise<{ peers: string[] }>;
  /**
   * Set the one link from this agent to `peer` (the agent sheet's Apply, HB-1582):
   * this agent may ask it, and ask it to act when `allowActions`; `asksBack`
   * gives the peer the grant to ask this agent back (true) or takes it and its
   * act flag away (false). A reverse grant that stays keeps its own act flag.
   * Every other grant of both is left. A peer, or an agent, that cannot be in
   * a link (another owner's, itself, the Hatchabot agent, archived, moved
   * away or deleted) is refused with why; nothing is dropped silently.
   */
  setLink(agent: Agent, ownerId: string, peer: Agent, link: { allowActions: boolean; asksBack: boolean }): Promise<Answer<LinkResult>>;
  /**
   * Take the link between this agent and `peer` away, in both directions with
   * their act flags (the list's ×, HB-1582). Every other grant of both is left.
   * Any agent of the owner's but itself: taking a grant away never gives one.
   */
  removeLink(agent: Agent, ownerId: string, peer: Agent): Answer<LinkResult>;
  /**
   * Connect (or disconnect) a selection of the owner's agents to each other.
   * `agents` are the owner's own, as the route found them.
   */
  mesh(ownerId: string, agents: Agent[], connect: boolean): Promise<Answer<MeshResult>>;
  /** Make sure the agent holds a call token whose secret and hash agree. */
  ensureCallToken(agentId: string, ownerId: string): Promise<void>;
}

/**
 * What the peers service reads and writes: the grants and call tokens it
 * changes and checks (AgentCallStore, on the Store's connection), and of the
 * shared Store the agents as they are now, the grants as every feature reads
 * them (an agent's peers, those it may ask to act, its callers, who needs a
 * rebuild) and one transaction for a mesh's grants. Nothing else of the Store
 * is within its reach.
 */
export type PeersStore = {
  agentCalls: Pick<AgentCallStore,
    'setAgentPeers' | 'setAgentPeerLink' | 'removeAgentPeerLink' | 'agentMayCall' | 'createAgentCallToken' | 'agentCallTokenIs' | 'hasAgentCallToken'>;
} & Pick<Store, 'getAgent' | 'listAgents' | 'listAgentPeers' | 'listAgentActionPeers' | 'listAgentCallers' | 'agentsWithPeersPending' | 'transact'>;

export interface PeersDeps {
  store: PeersStore;
  secrets: SecretStore;
  /** Deleted or being deleted. */
  agentGone: (id: string) => boolean;
  /** A warning to the log. */
  warn: (detail: Record<string, unknown>, msg: string) => void;
}

export function createPeers(deps: PeersDeps): Peers {
  const { store, secrets, agentGone } = deps;
  const calls = store.agentCalls;

  /**
   * Make sure the agent holds a call token whose secret and hash agree. The
   * secret is written FIRST and the hash goes live after it, one mint per
   * agent at a time: the hash went first, so a failed secret write, or two
   * grants at once each writing their own token, left a live hash with a
   * different secret, and "has a token" kept every later grant from
   * repairing it — the agent's consults all failed (concurrency review,
   * 2026-10-09). A token whose secret no longer matches is minted again.
   */
  const callTokenMints = keyedLock();
  /** Still the owner's, and not deleted or being deleted: asked again after every wait (HB-0965). */
  const stillTheirs = (agentId: string, ownerId: string): boolean => store.getAgent(agentId)?.ownerId === ownerId && !agentGone(agentId);
  const ensureAgentCallToken = (agentId: string, ownerId: string): Promise<void> => {
    const ref = `agent-call-token/${agentId}`;
    const run = async () => {
      if (!stillTheirs(agentId, ownerId)) return;
      if (calls.hasAgentCallToken(agentId)) {
        const held = await secrets.get(ref).catch(() => undefined);
        if (held && calls.agentCallTokenIs(agentId, held)) return;
      }
      const token = mintAgentCallToken();
      await secrets.put(ref, token);
      // Deleted (or handed on) while the secret was written: its delete had
      // scrubbed the token already, and this one must not go live after it.
      if (!stillTheirs(agentId, ownerId)) { await secrets.delete(ref).catch(() => {}); return; }
      calls.createAgentCallToken(agentId, ownerId, token);
    };
    return callTokenMints.run(agentId, run);
  };

  /** Sleeping: stopped with its volume kept; a consult wakes it (ensureAwake). */
  const isAsleep = (a: Agent): boolean => a.state === 'STOPPED' && !!a.hibernatedAt;
  /** Stopped, and not asleep: a consult is refused ("That agent is not running.") until it is started. */
  const isStopped = (a: Agent): boolean => a.state === 'STOPPED' && !a.hibernatedAt;

  const view: Peers['view'] = (agent, ownerId) => {
    const granted = new Set(store.listAgentPeers(agent.id));
    const mayAct = new Set(store.listAgentActionPeers(agent.id));
    // Who may ask this agent, and whether to have it act: the grants the other way.
    const callers = new Map(store.listAgentCallers(agent.id).map((c) => [c.agentId, c.actions]));
    const candidates = store
      .listAgents(ownerId)
      // Not the manager (its conversation is the owner's), nor a copy that
      // moved away or is gone (night review, 2026-09-28).
      .filter((a) => a.id !== agent.id && a.state !== 'ARCHIVED' && a.state !== 'DELETED' && !a.ops && !a.migratedTo)
      .map((a) => ({
        id: a.id, name: a.name, granted: granted.has(a.id), allowActions: mayAct.has(a.id),
        asksBack: callers.has(a.id), asksBackActs: callers.get(a.id) === true, asleep: isAsleep(a), stopped: isStopped(a), failed: a.state === 'FAILED',
      }));
    return { peers: candidates.filter((c) => c.granted), candidates };
  };

  /**
   * Which of `ids` need a rebuild for their peers now (the agent list's one
   * query for the owner, peersNotInstalled's rule: peersCsv), as they are
   * now, after any wait: one deleted, or being deleted, meanwhile needs
   * nothing, and is not named.
   */
  const rebuildsAmong = (ownerId: string, ids: string[]): Agent[] => {
    const pending = store.agentsWithPeersPending(ownerId);
    const now = new Map(store.listAgents(ownerId).map((a) => [a.id, a]));
    return ids.flatMap((id) => (pending.has(id) && now.has(id) && !agentGone(id) ? [now.get(id)!] : []));
  };
  /**
   * A sleeping agent wakes for a message as it was, at once: the change waits
   * for its next Start or Rebuild (HB-0465). Said, not left to guess.
   */
  const asleepNote = (needRebuild: Agent[]): { note?: string } => {
    const asleep = needRebuild.filter(isAsleep);
    return asleep.length ? {
      note: `${asleep.map((a) => a.name).join(', ')} ${asleep.length > 1 ? 'are' : 'is'} asleep. A sleeping agent wakes for a message as it was; it takes this change at its next Start or Rebuild, and its card says its peers changed.`,
    } : {};
  };
  const rebuildList = (agents: Agent[]): NeedsRebuild => agents.map((a) => ({ id: a.id, name: a.name, state: a.state }));
  /** What a change to one link answers: the agent's view now, which of the two need a rebuild, and the note on a sleeping one. */
  const linkResult = (agent: Agent, ownerId: string, peerId: string): LinkResult => {
    const needRebuild = rebuildsAmong(ownerId, [agent.id, peerId]);
    return { ...view(store.getAgent(agent.id) ?? agent, ownerId), needRebuild: rebuildList(needRebuild), ...asleepNote(needRebuild) };
  };
  /** Why an agent cannot be in a link (the rules of `set` and `mesh`), in words; nothing when it can. */
  const notLinkable = (a: Agent): string | undefined =>
    a.state === 'ARCHIVED' ? `"${a.name}" is archived: restore it first.`
      : a.state === 'DELETED' || a.migratedTo || agentGone(a.id) ? `"${a.name}" has moved away or is deleted.`
        : undefined;

  const setLink: Peers['setLink'] = async (agent, ownerId, peer, { allowActions, asksBack }) => {
    // Both as they are now, the owner's own: never a cross-owner grant.
    const me = store.getAgent(agent.id), them = store.getAgent(peer.id);
    if (!me || !them || me.ownerId !== ownerId || them.ownerId !== ownerId) return refused(404, 'That agent was not found.');
    if (me.id === them.id) return refused(400, 'An agent is not linked to itself.');
    // The manager's conversation is the owner's: no peer may put words in it (night review).
    if (them.ops) return refused(400, 'The Hatchabot agent cannot be consulted by other agents.');
    const why = notLinkable(me) ?? notLinkable(them);
    if (why) return refused(400, why);
    if (asksBack && me.ops) return refused(400, 'The Hatchabot agent cannot be consulted by other agents, so nothing can ask it back.');
    calls.setAgentPeerLink(me.id, them.id, allowActions, asksBack);
    if (allowActions) {
      deps.warn(
        { agentId: me.id, peers: [them.id], ownerId },
        'a2a.actions_authorized — this agent may ask these peers to act, not just answer',
      );
    }
    // A call token for each side that holds a grant now, each asked again
    // after the wait before it: one deleted or handed on meanwhile (its
    // delete scrubbed its grants and token) gets none, and no grant is
    // written after a wait, so nothing is put back for it (HB-0965).
    for (const [caller, callee] of [[me.id, them.id], [them.id, me.id]] as const) {
      if (stillTheirs(caller, ownerId) && calls.agentMayCall(caller, callee)) await ensureAgentCallToken(caller, ownerId);
    }
    return said(linkResult(me, ownerId, them.id));
  };

  const removeLink: Peers['removeLink'] = (agent, ownerId, peer) => {
    if (agent.ownerId !== ownerId || peer.ownerId !== ownerId) return refused(404, 'That agent was not found.');
    if (agent.id === peer.id) return refused(400, 'An agent is not linked to itself.');
    // Taking a grant away never gives one: any of the owner's agents, as a
    // disconnect takes the grants of one archived or moved (HB-0965).
    calls.removeAgentPeerLink(agent.id, peer.id);
    return said(linkResult(agent, ownerId, peer.id));
  };

  const set: Peers['set'] = async (agent, ownerId, wanted, wantedActions) => {
    // Every peer must be the CALLER's own agent — never a cross-owner grant.
    const valid = wanted.filter((pid) => {
      const p = store.getAgent(pid);
      return p && p.ownerId === ownerId && p.id !== agent.id && p.state !== 'DELETED' && p.state !== 'ARCHIVED' && !p.ops && !p.migratedTo;
    });
    // "May request actions" only applies to peers actually granted, and only
    // between two agents the SAME person owns (already enforced above).
    const wantAct = wantedActions ?? [];
    const allowActions = wantAct.filter((pid) => valid.includes(pid));
    calls.setAgentPeers(agent.id, valid, allowActions);
    if (allowActions.length) {
      deps.warn(
        { agentId: agent.id, peers: allowActions, ownerId },
        'a2a.actions_authorized — this agent may ask these peers to act, not just answer',
      );
    }
    // Ensure the agent holds a call token (minted once, injected on rebuild).
    if (valid.length) {
      // Mint when the DB has no live token row (never minted, expired, or
      // revoked) — checking only the secret left a revoked token unrepairable.
      await ensureAgentCallToken(agent.id, ownerId);
    }
    return { peers: valid };
  };

  const mesh: Peers['mesh'] = async (ownerId, agents, connect) => {
    const skipped: Array<{ name: string; reason: string }> = [];
    const members: Agent[] = [];
    for (const a of agents) {
      if (a.state === 'ARCHIVED') { skipped.push({ name: a.name, reason: 'archived' }); continue; }
      if (a.state === 'DELETED' || a.migratedTo) { skipped.push({ name: a.name, reason: 'moved away or deleted' }); continue; }
      if (a.ops) { skipped.push({ name: a.name, reason: 'the Hatchabot agent is not consulted by other agents' }); continue; }
      members.push(a);
    }
    if (members.length < 2) return refused(400, 'At least two of the selected agents must be active.');
    const inSet = new Set(members.map((a) => a.id));
    /**
     * A member as it is now, after the token waits before it: one deleted,
     * archived, moved or handed on meanwhile gets no grants and gives none
     * (a disconnect takes its grants all the same).
     * The members as they were when the mesh began put a deleted member's
     * grants and call token back after its delete had scrubbed them (HB-0965).
     */
    const stillMember = (id: string): boolean => {
      const now = store.getAgent(id);
      return !!now && now.ownerId === ownerId && now.state !== 'ARCHIVED' && !now.migratedTo && !now.ops && !agentGone(id);
    };
    let changed = 0;
    // Commit every grant before token I/O: an older connect must never write
    // another member after a later disconnect or single-link removal (HB-1583).
    store.transact(() => {
      for (const a of members) {
        // A disconnect always removes: a member archived or moved during a
        // token wait kept its grants to the others (an archive leaves them),
        // and consulted them again once unarchived.
        const member = stillMember(a.id);
        if (connect && !member) continue;
        const current = store.listAgentPeers(a.id);
        const next = connect
          ? [...new Set([...current, ...members.filter((m) => m.id !== a.id && stillMember(m.id)).map((m) => m.id)])]
          : current.filter((p) => !inSet.has(p));
        if (!(next.length === current.length && next.every((p) => current.includes(p)))) {
          // Keep the "may ask it to act" grants to peers that stay (they were wiped).
          calls.setAgentPeers(a.id, next, store.listAgentActionPeers(a.id).filter((p) => next.includes(p)));
          changed++;
        }
      }
    });
    // Token repair is separate from grants. A retry still repairs missing tokens,
    // but a later revocation/deletion cannot be undone by this old request.
    if (connect) for (const a of members) {
      if (stillMember(a.id) && store.listAgentPeers(a.id).length) await ensureAgentCallToken(a.id, ownerId);
    }
    // The members as they are now, after the token awaits.
    const needRebuild = rebuildsAmong(ownerId, members.map((a) => a.id));
    return said({
      connected: connect,
      agents: members.length,
      changed,
      grants: connect ? members.length * (members.length - 1) : 0,
      needRebuild: rebuildList(needRebuild),
      ...asleepNote(needRebuild),
      skipped,
    });
  };

  return { view, set, setLink, removeLink, mesh, ensureCallToken: ensureAgentCallToken };
}

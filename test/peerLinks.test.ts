import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import Fastify from 'fastify';
import { Store } from '../src/store/store.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { registerRoutes } from '../src/api/routes.js';
import { createPeers, type Peers } from '../src/orchestrator/consult/peers.js';
import type { Agent } from '../src/domain/types.js';
import type { SecretStore } from '../src/secrets/secretStore.js';

/**
 * One link at a time (HB-1582): the agent sheet's Apply sets this agent's
 * grant to one peer (and whether it may ask it to act) and whether the peer
 * may ask it back; its × takes the link away both ways. Every other grant of
 * both agents stays. Driven as src/api/chat/consultRoutes.ts drives it, and
 * through the routes. Agents are made up (the invented household's names);
 * call tokens are minted at run time.
 */
const OWNER = 'user-owner', OTHER = 'user-other';
const NOTE = 'is asleep. A sleeping agent wakes for a message as it was; it takes this change at its next Start or Rebuild, and its card says its peers changed.';

class MemSecrets implements SecretStore {
  map = new Map<string, string>();
  async put(ref: string, v: string) { this.map.set(ref, v); }
  async get(ref: string) { const v = this.map.get(ref); if (v === undefined) throw new Error(`no secret ${ref}`); return v; }
  async delete(ref: string) { this.map.delete(ref); }
}

interface World { store: Store; secrets: MemSecrets; peers: Peers; warned: Array<{ detail: Record<string, unknown>; msg: string }>; agent(id: string, o?: { owner?: string; state?: 'STOPPED' | 'ARCHIVED' | 'ASLEEP' | 'FAILED'; ops?: boolean }): Agent; get(id: string): Agent }

function world(): World {
  const store = new Store(new Database(':memory:'));
  store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
  store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' });
  const secrets = new MemSecrets();
  const warned: World['warned'] = [];
  const peers = createPeers({
    store, secrets,
    agentGone: (id) => !store.getAgent(id) || ['DELETED', 'DELETING'].includes(store.getAgent(id)!.state),
    warn: (detail, msg) => { warned.push({ detail, msg }); },
  });
  const names: Record<string, string> = { hw: 'Homework Helper', soc: 'Soccer Schedule', meal: 'Meal Planner', bud: 'Budget Tracker', gar: 'Garden Planner' };
  const agent: World['agent'] = (id, o = {}) => {
    store.insertAgent({
      id, ownerId: o.owner ?? OWNER, name: names[id] ?? `Agent ${id}`, slug: id, state: 'PROVISIONING', aiProfileId: 'p1', hostId: 'h1',
      persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now', ...(o.ops ? { ops: true } : {}),
    } as unknown as Agent);
    store.setAgentState(id, 'RUNNING');
    if (o.state && o.state !== 'FAILED') store.setAgentState(id, 'STOPPED');
    if (o.state === 'ASLEEP') store.setHibernated(id, '2026-11-20T00:00:00.000Z');
    if (o.state === 'ARCHIVED') store.setAgentState(id, 'ARCHIVED');
    if (o.state === 'FAILED') store.setAgentState(id, 'FAILED');
    return store.getAgent(id)!;
  };
  return { store, secrets, peers, warned, agent, get: (id) => store.getAgent(id)! };
}

/** Every grant, as "caller→peer" with "+act" when it may ask it to act. */
function grants(store: Store): string[] {
  const out: string[] = [];
  for (const a of ['hw', 'soc', 'meal', 'bud', 'gar', 'ops', 'old', 'away', 'gone', 'theirs']) {
    if (!store.getAgent(a)) continue;
    const act = new Set(store.listAgentActionPeers(a));
    for (const p of store.listAgentPeers(a)) out.push(`${a}→${p}${act.has(p) ? '+act' : ''}`);
  }
  return out.sort();
}

describe('one link from the agent sheet (HB-1582)', () => {
  it('a link both ways: the act flag one way only, call tokens for both, both to be rebuilt, every other grant left', async () => {
    const w = world();
    w.agent('hw'); w.agent('soc'); w.agent('meal'); w.agent('bud');
    w.store.setAgentPeers('hw', ['meal'], ['meal']);
    w.store.setAgentPeers('soc', ['bud']);
    w.store.setAgentPeers('bud', ['hw']);
    const r = await w.peers.setLink(w.get('hw'), OWNER, w.get('soc'), { allowActions: true, asksBack: true });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(grants(w.store)).toEqual(['bud→hw', 'hw→meal+act', 'hw→soc+act', 'soc→bud', 'soc→hw']);
    expect(w.store.hasAgentCallToken('hw') && w.store.hasAgentCallToken('soc')).toBe(true);
    expect(w.store.agentCallTokenIs('soc', w.secrets.map.get('agent-call-token/soc')!)).toBe(true);
    expect(w.warned).toEqual([{ detail: { agentId: 'hw', peers: ['soc'], ownerId: OWNER }, msg: expect.stringMatching(/^a2a\.actions_authorized/) }]);
    expect(r.body.needRebuild).toEqual([{ id: 'hw', name: 'Homework Helper', state: 'RUNNING' }, { id: 'soc', name: 'Soccer Schedule', state: 'RUNNING' }]);
    expect(r.body.note).toBeUndefined();
    // The answer is the view as it is now: the peer in the list, its link as set.
    expect(r.body.peers.map((p) => p.id).sort()).toEqual(['meal', 'soc']);
    expect(r.body.candidates.find((c) => c.id === 'soc')).toMatchObject({ granted: true, allowActions: true, asksBack: true });
  });

  it('one way: the reverse grant goes with its act flag; a reverse grant that stays keeps its own act flag', async () => {
    const w = world();
    w.agent('hw'); w.agent('soc'); w.agent('meal');
    // The peer asks this one already, and may ask it to act (set from the peer's own sheet).
    w.store.setAgentPeers('soc', ['hw', 'meal'], ['hw']);
    const kept = await w.peers.setLink(w.get('hw'), OWNER, w.get('soc'), { allowActions: false, asksBack: true });
    expect(kept.ok).toBe(true);
    expect(grants(w.store)).toEqual(['hw→soc', 'soc→hw+act', 'soc→meal']);
    expect(w.warned).toEqual([]); // nothing granted to act on this agent's side
    const oneWay = await w.peers.setLink(w.get('hw'), OWNER, w.get('soc'), { allowActions: true, asksBack: false });
    expect(oneWay.ok).toBe(true);
    expect(grants(w.store)).toEqual(['hw→soc+act', 'soc→meal']);
    // Acting taken away again, the link kept.
    await w.peers.setLink(w.get('hw'), OWNER, w.get('soc'), { allowActions: false, asksBack: false });
    expect(grants(w.store)).toEqual(['hw→soc', 'soc→meal']);
    // soc's grants changed (hw gone from them): it needs a rebuild too.
    expect(oneWay.ok && oneWay.body.needRebuild.map((a) => a.id)).toEqual(['hw', 'soc']);
  });

  it('× takes the link away both ways, with both act flags, and mints nothing; every other grant stays', async () => {
    const w = world();
    w.agent('hw'); w.agent('soc'); w.agent('meal');
    w.store.setAgentPeers('hw', ['soc', 'meal'], ['soc', 'meal']);
    w.store.setAgentPeers('soc', ['hw', 'meal'], ['hw']);
    w.store.setAgentPeers('meal', ['hw', 'soc']);
    for (const id of ['hw', 'soc', 'meal']) w.store.recordAppliedPeers(id);
    const r = w.peers.removeLink(w.get('hw'), OWNER, w.get('soc'));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(grants(w.store)).toEqual(['hw→meal+act', 'meal→hw', 'meal→soc', 'soc→meal']);
    expect(w.secrets.map.size).toBe(0);
    expect(r.body.needRebuild.map((a) => a.id)).toEqual(['hw', 'soc']);
    expect(r.body.candidates.find((c) => c.id === 'soc')).toMatchObject({ granted: false, allowActions: false, asksBack: false });
    // A link only the peer had (it asked this one): taken away as well.
    w.store.setAgentPeers('soc', ['hw', 'meal']);
    expect(w.peers.removeLink(w.get('hw'), OWNER, w.get('soc')).ok).toBe(true);
    expect(w.store.listAgentPeers('soc')).toEqual(['meal']);
  });

  it('refuses a peer or an agent that cannot be in a link, with why, and changes nothing', async () => {
    const w = world();
    w.agent('hw'); w.agent('soc'); w.agent('ops', { ops: true }); w.agent('old', { state: 'ARCHIVED' }); w.agent('away'); w.agent('gone'); w.agent('theirs', { owner: OTHER });
    w.store.setAgentMigratedTo('away', 'moved to another machine');
    w.store.setAgentState('gone', 'DELETING');
    const link = (from: string, to: string, asksBack = true) => w.peers.setLink(w.get(from), OWNER, w.get(to), { allowActions: true, asksBack });
    expect(await link('hw', 'hw')).toEqual({ ok: false, status: 400, error: 'An agent is not linked to itself.' });
    expect(await link('hw', 'ops')).toEqual({ ok: false, status: 400, error: 'The Hatchabot agent cannot be consulted by other agents.' });
    expect(await link('hw', 'old')).toEqual({ ok: false, status: 400, error: '"Agent old" is archived: restore it first.' });
    expect(await link('hw', 'away')).toEqual({ ok: false, status: 400, error: '"Agent away" has moved away or is deleted.' });
    expect(await link('hw', 'gone')).toEqual({ ok: false, status: 400, error: '"Agent gone" has moved away or is deleted.' });
    expect(await link('hw', 'theirs')).toEqual({ ok: false, status: 404, error: 'That agent was not found.' });
    // The asking side by the same rules: archived or moved, and nothing asks the Hatchabot agent back.
    expect(await link('old', 'hw')).toEqual({ ok: false, status: 400, error: '"Agent old" is archived: restore it first.' });
    expect(await link('away', 'hw')).toEqual({ ok: false, status: 400, error: '"Agent away" has moved away or is deleted.' });
    expect(await link('ops', 'hw')).toEqual({ ok: false, status: 400, error: 'The Hatchabot agent cannot be consulted by other agents, so nothing can ask it back.' });
    expect(w.peers.removeLink(w.get('hw'), OWNER, w.get('hw'))).toEqual({ ok: false, status: 400, error: 'An agent is not linked to itself.' });
    expect(w.peers.removeLink(w.get('hw'), OWNER, w.get('theirs'))).toEqual({ ok: false, status: 404, error: 'That agent was not found.' });
    expect(grants(w.store)).toEqual([]);
    expect(w.secrets.map.size).toBe(0);
    // The Hatchabot agent may still ask another, one way, as its own list always let it.
    expect((await link('ops', 'hw', false)).ok).toBe(true);
    expect(grants(w.store)).toEqual(['ops→hw+act']);
  });

  it('a peer deleted while the call token waits gets no grant and no token put back (HB-0965)', async () => {
    const w = world();
    w.agent('hw'); w.agent('soc'); w.agent('meal');
    w.store.setAgentPeers('hw', ['meal']);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const put = w.secrets.put.bind(w.secrets);
    w.secrets.put = async (ref, value) => { if (ref === 'agent-call-token/hw') await gate; await put(ref, value); };
    const pending = w.peers.setLink(w.get('hw'), OWNER, w.get('soc'), { allowActions: false, asksBack: true });
    await new Promise((r) => setImmediate(r));
    // Its delete scrubs its grants (both ways) and its token.
    w.store.setAgentState('soc', 'DELETING');
    w.store.scrubAgentResidue('soc');
    w.store.setAgentState('soc', 'DELETED');
    release();
    const r = await pending;
    expect(r.ok).toBe(true);
    expect(grants(w.store)).toEqual(['hw→meal']);
    expect(w.store.hasAgentCallToken('soc')).toBe(false);
    expect(w.secrets.map.has('agent-call-token/soc')).toBe(false);
    expect(r.ok && r.body.needRebuild.map((a) => a.id)).toEqual(['hw']);
    expect(r.ok && r.body.candidates.map((c) => c.id)).toEqual(['meal']);
  });

  it('this agent deleted while its token waits: its token never goes live, and the peer is given none for a grant gone', async () => {
    const w = world();
    w.agent('hw'); w.agent('soc');
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const put = w.secrets.put.bind(w.secrets);
    w.secrets.put = async (ref, value) => { if (ref === 'agent-call-token/hw') await gate; await put(ref, value); };
    const pending = w.peers.setLink(w.get('hw'), OWNER, w.get('soc'), { allowActions: false, asksBack: true });
    await new Promise((r) => setImmediate(r));
    w.store.setAgentState('hw', 'DELETING'); w.store.scrubAgentResidue('hw'); w.store.setAgentState('hw', 'DELETED');
    release();
    const r = await pending;
    expect(r.ok && r.body.needRebuild).toEqual([]);
    expect(grants(w.store)).toEqual([]);
    expect(w.store.hasAgentCallToken('hw') || w.store.hasAgentCallToken('soc')).toBe(false);
    expect(w.secrets.map.size).toBe(0);
  });

  it('says when one to be rebuilt is asleep, and the view says who is asleep, stopped, failed and asks back, and whether to have it act', async () => {
    const w = world();
    w.agent('hw'); w.agent('soc'); w.agent('gar', { state: 'ASLEEP' }); w.agent('meal', { state: 'STOPPED' }); w.agent('bud', { state: 'FAILED' });
    w.agent('old', { state: 'ARCHIVED' }); w.agent('ops', { ops: true });
    // Soccer Schedule may have Homework Helper act on what it asks: set on its own sheet, shown on this one (HB-1582 review).
    w.store.setAgentPeers('soc', ['hw'], ['hw']);
    const r = await w.peers.setLink(w.get('hw'), OWNER, w.get('gar'), { allowActions: false, asksBack: true });
    expect(r.ok && r.body.needRebuild).toEqual([{ id: 'hw', name: 'Homework Helper', state: 'RUNNING' }, { id: 'gar', name: 'Garden Planner', state: 'STOPPED' }]);
    expect(r.ok && r.body.note).toBe(`Garden Planner ${NOTE}`);
    const v = w.peers.view(w.get('hw'), OWNER);
    expect([...v.candidates].sort((x, y) => x.id.localeCompare(y.id))).toEqual([
      // Failed is not stopped: it answers once it runs again, not once it is started (HB-1582 review).
      { id: 'bud', name: 'Budget Tracker', granted: false, allowActions: false, asksBack: false, asksBackActs: false, asleep: false, stopped: false, failed: true },
      { id: 'gar', name: 'Garden Planner', granted: true, allowActions: false, asksBack: true, asksBackActs: false, asleep: true, stopped: false, failed: false },
      { id: 'meal', name: 'Meal Planner', granted: false, allowActions: false, asksBack: false, asksBackActs: false, asleep: false, stopped: true, failed: false },
      { id: 'soc', name: 'Soccer Schedule', granted: false, allowActions: false, asksBack: true, asksBackActs: true, asleep: false, stopped: false, failed: false },
    ]);
    expect(v.peers.map((p) => p.id)).toEqual(['gar']);
  });
});

describe('PUT and DELETE /v1/agents/:id/peers/:peerId (HB-1582)', () => {
  const as = { 'x-hatchabot-owner': OWNER };
  async function app() {
    const w = world();
    w.agent('hw'); w.agent('soc'); w.agent('meal'); w.agent('theirs', { owner: OTHER });
    const f = Fastify();
    await registerRoutes(f, { store: w.store, secrets: w.secrets, providers: new Map([['mock', new MockProvider()]]), channel: { pool: { availableCount: () => 0 }, release: async () => {} } as never });
    const put = (id: string, peer: string, payload: unknown) => f.inject({ method: 'PUT', url: `/v1/agents/${id}/peers/${peer}`, headers: as, payload: payload as never });
    const del = (id: string, peer: string) => f.inject({ method: 'DELETE', url: `/v1/agents/${id}/peers/${peer}`, headers: as });
    return { ...w, f, put, del };
  }

  it('sets and removes one link, answering the view and who needs a rebuild', async () => {
    const a = await app();
    a.store.setAgentPeers('hw', ['meal']);
    const set = await a.put('hw', 'soc', { allowActions: true, asksBack: true });
    expect(set.statusCode).toBe(200);
    expect(set.json().needRebuild.map((x: { id: string }) => x.id)).toEqual(['hw', 'soc']);
    expect(set.json().candidates.find((c: { id: string }) => c.id === 'soc')).toMatchObject({ granted: true, allowActions: true, asksBack: true });
    expect(grants(a.store)).toEqual(['hw→meal', 'hw→soc+act', 'soc→hw']);
    const off = await a.del('hw', 'soc');
    expect(off.statusCode).toBe(200);
    expect(grants(a.store)).toEqual(['hw→meal']);
    // The whole-list route and the mesh are as they were.
    expect((await a.f.inject({ method: 'PUT', url: '/v1/agents/hw/peers', headers: as, payload: { peerIds: ['soc'] } })).statusCode).toBe(200);
    expect(grants(a.store)).toEqual(['hw→soc']);
  });

  it('refuses a body that does not say both, another owner\'s agent and an invalid peer, changing nothing', async () => {
    const a = await app();
    for (const bad of [{}, { allowActions: true }, { asksBack: false }, { allowActions: 'yes', asksBack: true }, { allowActions: 1, asksBack: 0 }]) {
      const r = await a.put('hw', 'soc', bad);
      expect([r.statusCode, r.json().error], JSON.stringify(bad)).toEqual([400, 'Send allowActions and asksBack, each true or false.']);
    }
    expect((await a.put('hw', 'theirs', { allowActions: false, asksBack: false })).statusCode).toBe(404);
    expect((await a.put('theirs', 'hw', { allowActions: false, asksBack: false })).statusCode).toBe(404);
    expect((await a.put('hw', 'nobody', { allowActions: false, asksBack: false })).statusCode).toBe(404);
    expect((await a.put('hw', 'hw', { allowActions: false, asksBack: false })).json()).toEqual({ error: 'An agent is not linked to itself.' });
    expect((await a.del('hw', 'theirs')).statusCode).toBe(404);
    expect((await a.del('theirs', 'hw')).statusCode).toBe(404);
    expect(grants(a.store)).toEqual([]);
  });
});

import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import type { FastifyRequest } from 'fastify';
import { createRequestLedger } from '../src/api/usage/requestLedger.js';
import type { PendingConfirm } from '../src/mgmt/pendingStore.js';
import type { ChangeMeta } from '../src/orchestrator/usage/modelLedger.js';
import { createModelChanges } from '../src/orchestrator/usage/modelChanges.js';
import { Store } from '../src/store/store.js';

/**
 * Who made a model change and how, read from the request
 * (src/api/usage/requestLedger.ts), and the ledger's write never failing the
 * change it follows (src/orchestrator/usage/modelChanges.ts): functions of
 * registerRoutes until HB-1619. Every id is made up.
 */
describe('the ledger as a request writes it', () => {
  const req = (p: { owner?: string; headers?: Record<string, string>; body?: unknown }) =>
    ({ id: 'req-1', ip: '127.0.0.1', principal: { ownerId: p.owner ?? 'owner-maple', via: 'password' }, headers: p.headers ?? {}, body: p.body }) as unknown as FastifyRequest;
  const cards: Record<string, Partial<PendingConfirm>> = {
    'card-chat': { ownerId: 'owner-maple', source: 'chat', note: 'Mostly recipes', summary: '' },
    'card-agent': { ownerId: 'owner-maple', source: 'agent', summary: '' },
    'card-guard': { ownerId: 'owner-maple', source: 'guard', summary: 'Before: fine\nWorse: failed turns 40%.\nAfter: worse' },
    'card-guard-bare': { ownerId: 'owner-maple', source: 'guard', summary: 'nothing said' },
    'card-other': { ownerId: 'owner-birch', source: 'agent', summary: '' },
  };
  const metaOf = (r: FastifyRequest, recorded: Array<() => ChangeMeta> = []) => {
    const l = createRequestLedger({
      store: { getMgmtProposal: <T>(id: string) => cards[id] as T | undefined },
      ledger: { recordSince: (_b, meta) => { recorded.push(meta); }, ledgered: async (_ids, change, meta) => { recorded.push(meta); return change(); } },
    });
    return l.ledgerMeta(r, 'model');
  };

  it('a confirmed card says who prepared it, and why; another owner\'s card is not read', () => {
    const card = (id: string) => metaOf(req({ headers: { 'x-hatchabot-proposal': id } }));
    expect(card('card-chat')).toEqual({ by: 'owner', via: 'proposal', source: 'model', proposalId: 'card-chat', why: 'Mostly recipes' });
    expect(card('card-agent')).toEqual({ by: 'agent', via: 'proposal', source: 'model', proposalId: 'card-agent', why: undefined });
    expect(card('card-guard')).toEqual({ by: 'hatchabot', via: 'guard', source: 'model', proposalId: 'card-guard', why: 'Quality guard: switch back (failed turns 40%)' });
    expect(card('card-guard-bare').why).toBe('Quality guard: switch back (worse after the switch)');
    expect(card('card-other')).toEqual({ by: 'owner', via: 'app', source: 'model' });
    expect(card('card-none')).toEqual({ by: 'owner', via: 'app', source: 'model' });
  });

  it('otherwise the owner: in the app or through the API, with a why only when it is text', () => {
    expect(metaOf(req({ body: { why: 'Short answers only' } }))).toEqual({ by: 'owner', via: 'app', source: 'model', why: 'Short answers only' });
    expect(metaOf(req({ headers: { authorization: 'Bearer hb_made_up' }, body: { why: '  ' } }))).toEqual({ by: 'owner', via: 'api', source: 'model' });
    expect(metaOf(req({ body: { why: 42 } }))).toEqual({ by: 'owner', via: 'app', source: 'model' });
    expect(metaOf(req({ body: 'not an object' }))).toEqual({ by: 'owner', via: 'app', source: 'model' });
  });

  it('a click on a Recommended item is the owner\'s, marked where from', () => {
    expect(metaOf(req({ headers: { 'x-hatchabot-recommendation': 'rec-cheaper' } }))).toEqual({ by: 'owner', via: 'recommendation', source: 'model', why: 'From Recommended (rec-cheaper)' });
    expect(metaOf(req({ headers: { 'x-hatchabot-recommendation': 'rec-cheaper' }, body: { why: 'Saves a little' } })).why).toBe('Saves a little');
  });

  it('a request\'s change goes to the ledger with its meta, read when the change is recorded', async () => {
    const recorded: Array<() => ChangeMeta> = [];
    const l = createRequestLedger({
      store: { getMgmtProposal: () => undefined },
      ledger: { recordSince: (_b, meta) => { recorded.push(meta); }, ledgered: async (_ids, change, meta) => { const out = await change(); recorded.push(meta); return out; } },
    });
    l.recordLedger(req({ body: { why: 'one' } }), 'class', new Map());
    expect(await l.ledgered(req({ headers: { authorization: 'Bearer hb_made_up' } }), 'model', ['a1'], () => 'done')).toBe('done');
    expect(recorded.map((m) => m())).toEqual([{ by: 'owner', via: 'app', source: 'class', why: 'one' }, { by: 'owner', via: 'api', source: 'model' }]);
  });

  it('a ledger write that fails is logged and never fails the change', async () => {
    const warned: string[] = [];
    const store = { getAgent: () => { throw new Error('the database is closing'); } } as unknown as Store;
    const unused = () => { throw new Error('not asked'); };
    const m = createModelChanges({ store, log: { info: () => undefined, warn: (_d, msg) => { warned.push(msg); } }, providerFor: unused, trace: unused, syncContextCap: unused });
    expect(() => m.recordSince(new Map([['a1', 'claude-opus-4-8']]), () => ({ by: 'owner', via: 'app', source: 'model' }))).not.toThrow();
    expect(warned).toEqual(['model.ledger_failed']);
  });
});

describe('what the model changes service writes for a change', () => {
  it('each agent whose model moved is said on its timeline, and a running agent with a context cap has it written for the new model at once', async () => {
    const store = new Store(new Database(':memory:'));
    store.insertHost({ id: 'h1', ownerId: 'owner-maple', kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
    store.insertAIProfile({ id: 'p1', ownerId: 'owner-maple', name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' });
    const agent = (id: string, slug: string, state: 'RUNNING' | 'STOPPED', cap: boolean) => {
      store.insertAgent({ id, ownerId: 'owner-maple', name: slug, slug, state, aiProfileId: 'p1', hostId: 'h1', persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now' });
      store.setAgentRuntimeRef(id, `mock://${slug}`);
      if (cap) store.setContextCap(id, 120_000, 'now');
    };
    agent('a1', 'meal-planner', 'RUNNING', true);
    agent('a2', 'garden-notes', 'RUNNING', false);
    agent('a3', 'recipe-box', 'STOPPED', true);
    const provider = { name: 'the mock provider' };
    const said: string[] = [];
    const synced: Array<{ agent: string; ref: string; provider: unknown }> = [];
    const m = createModelChanges({
      store, log: { info: () => undefined, warn: (_d, msg) => { said.push(`warn ${msg}`); } },
      providerFor: (hostId) => { expect(hostId).toBe('h1'); return provider as never; },
      trace: (agentId) => (event) => { said.push(`${agentId} ${event}`); },
      // A cap that cannot be written fails nothing (its own trail says so).
      syncContextCap: (d, a, ref) => { synced.push({ agent: a.id, ref, provider: d.provider }); return Promise.reject(new Error('the gateway is down')); },
    });
    const before = new Map([['a1', 'claude-sonnet-4-6'], ['a2', 'claude-sonnet-4-6'], ['a3', 'claude-sonnet-4-6']]);
    m.recordSince(before, () => ({ by: 'owner', via: 'app', source: 'model' }));
    await new Promise((r) => setImmediate(r));
    expect(said).toEqual(['a1 model.changed', 'a2 model.changed', 'a3 model.changed']);
    expect(synced).toEqual([{ agent: 'a1', ref: 'mock://meal-planner', provider }]);
  });
});

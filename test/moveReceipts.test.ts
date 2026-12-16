/**
 * A move's promises on the destination (deep audit of v2.166.2, 2026-10-24):
 * the preflight names the AI source the import will really use (#001), a
 * move receipt is bound to the account that made it (#002), and the
 * peer's rehost-scoped token may read the receipt it announced (#008).
 */
import { describe, expect, it, afterEach, vi } from 'vitest';
import Fastify from 'fastify';
import Database from 'better-sqlite3';
import { gzipSync } from 'node:zlib';
import { destinationHasAgent, moveState, preflight, receiveMove, migrateAgent } from '../src/orchestrator/transfer/migrate.js';
import { importAgent, importProfile } from '../src/orchestrator/transfer/transfer.js';
import { registerInstallSignIn } from '../src/api/routes.js';
import { beginOperation, setStepHookForTests } from '../src/orchestrator/coordination/operations.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { Store } from '../src/store/store.js';
import { makeWorld, MemSecrets, seedRunningAgent } from './support/world.js';
import type { ChannelProvisioner } from '../src/channels/channel.js';
import { rmSync } from 'node:fs';
import { dirs, worlds, world } from './helpers/trackedWorlds.js';
import { quietOperations } from './helpers/quietOperations.js';
import { NO_OPS_DOOR } from '../src/ops/opsServer.js';

const OWNER = 'owner-household';

function destination() {
  const store = new Store(new Database(':memory:'));
  store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'Family box', settings: {}, createdAt: 'now' });
  store.insertAIProfile({ id: 'claude', ownerId: OWNER, name: 'Claude', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/claude', createdAt: 'now' });
  return store;
}

/** A full copy of a made-up anthropic agent, as another Hatchabot sends it. */
const archive = () => gzipSync(JSON.stringify({
  format: 'hatchabot-export', version: 1, exportedAt: '2026-10-20T00:00:00Z',
  agent: { name: 'Meal Planner', slug: 'meal-planner', persona: 'Plans meals.', sharedMemory: true },
  ai: { vendor: 'anthropic', model: 'claude-opus-4-8' },
  memberships: [{ userId: 'someone', role: 'owner', status: 'active' }],
  state: Buffer.from('memory').toString('base64'),
}));

describe('preflight predicts the source the import picks (audit #001)', () => {
  it('a ⭐ Default of another vendor: refused, naming the Default, and the import would take that Default', async () => {
    const store = destination();
    store.insertAIProfile({ id: 'other', ownerId: OWNER, name: 'Other API', vendor: 'openai', kind: 'api_key', model: 'gpt-4o', secretRef: 'ai/other', createdAt: 'now' });
    store.setAIProfileDefault('other');
    const a = preflight(store, OWNER, { slug: 'meal-planner', accountId: 'mealbot', vendor: 'anthropic' });
    expect(a.ok).toBe(false);
    expect(a.warnings).toContain('vendor-mismatch');
    expect(a.aiProfileName).toBe('Other API');
    expect(a.reasons.join(' ')).toMatch(/⭐ Default source, Other API \(openai\/gpt-4o\), not Claude/);
    expect(a.reasons.join(' ')).toMatch(/Move it onto Claude instead/);
    expect(a.sourceChoice).toEqual({ id: 'claude', name: 'Claude', vendor: 'anthropic', model: 'claude-opus-4-8' });
    // The import itself, unchanged: it lands on the Default the preflight named.
    expect(importProfile(store, OWNER, 'anthropic')?.id).toBe('other');
    const secrets = new MemSecrets();
    await secrets.put('ai/other', 'fixture-value');
    const imported = await importAgent({ store, operations: quietOperations(store), opsDoor: NO_OPS_DOOR, secrets, provider: new MockProvider(), channel: { kind: 'telegram' } as unknown as ChannelProvisioner, sleep: async () => {} }, archive(), { afterStart: () => {}, ownerId: OWNER });
    expect(imported.aiProfileId).toBe('other');
  });

  it('a Default of the same vendor: accepted, and named as the source it will run on', () => {
    const store = destination();
    store.insertAIProfile({ id: 'house', ownerId: OWNER, name: 'Household Claude', vendor: 'anthropic', kind: 'api_key', model: 'claude-sonnet-5', secretRef: 'ai/house', createdAt: 'now' });
    store.setAIProfileDefault('house');
    const a = preflight(store, OWNER, { slug: 'meal-planner', accountId: 'mealbot', vendor: 'anthropic' });
    expect(a).toMatchObject({ ok: true, aiProfileName: 'Household Claude', aiModel: 'claude-sonnet-5' });
  });

  it('no Default: the importer\'s own source goes before a matching one merely shared with the box, and the preview says so', () => {
    const store = destination();
    store.insertAIProfile({ id: 'shared-local', ownerId: 'someone-else', name: 'Shared local model', vendor: 'local', kind: 'api_key', model: 'small-model', secretRef: 'ai/local', createdAt: 'now' });
    store.setAIProfileShared('shared-local', true);
    const a = preflight(store, OWNER, { slug: 'garden-notes', accountId: 'gardenbot', vendor: 'local' });
    expect(importProfile(store, OWNER, 'local')?.id).toBe('claude');
    expect(a.ok).toBe(false);
    expect(a.aiProfileName).toBe('Claude');
    expect(a.reasons.join(' ')).toMatch(/your own source, Claude \(anthropic\/claude-opus-4-8\), not Shared local model/);
  });
});

describe('a move receipt belongs to the request that made it (audit #002)', () => {
  it('a second request under a taken id writes nothing: the first owner\'s pending move stays its own', () => {
    const store = destination();
    const first = receiveMove(store, 'move-fixture-0001', 'first-account');
    expect(() => receiveMove(store, 'move-fixture-0001', 'second-account')).toThrow(/keep your copy/i);
    expect(store.moveReceipts.getMoveReceipt('move-fixture-0001')).toMatchObject({ ownerId: 'first-account', opId: null, outcome: null });
    expect(moveState(store, 'move-fixture-0001', 'first-account')).toBe('running');
    expect(moveState(store, 'move-fixture-0001', 'second-account')).toBe('unknown');
    first.finished('landed');
    expect(moveState(store, 'move-fixture-0001', 'first-account')).toBe('landed');
  });

  it('a repeat from the same account (a resent POST): its early failure is not the move\'s, and the one that lands is found', () => {
    const store = destination();
    receiveMove(store, 'move-fixture-0002', OWNER);
    receiveMove(store, 'move-fixture-0002', OWNER).finished('failed');
    expect(moveState(store, 'move-fixture-0002', OWNER)).toBe('running');

    // The first request failed before its row; the resent one made the agent.
    receiveMove(store, 'move-fixture-0003', OWNER).finished('failed');
    const resent = receiveMove(store, 'move-fixture-0003', OWNER);
    const op = beginOperation(quietOperations(store), 'import', null, {});
    resent.operation(op.get().id);
    op.done('imported');
    resent.finished('landed');
    expect(moveState(store, 'move-fixture-0003', OWNER)).toBe('landed');

    // An operation already attached is not replaced by a repeat's.
    const first = receiveMove(store, 'move-fixture-0004', OWNER);
    const mine = beginOperation(quietOperations(store), 'import', null, {});
    first.operation(mine.get().id);
    const again = receiveMove(store, 'move-fixture-0004', OWNER);
    again.operation(beginOperation(quietOperations(store), 'import', null, {}).get().id);
    again.finished('failed');
    expect(store.moveReceipts.getMoveReceipt('move-fixture-0004')).toMatchObject({ opId: mine.get().id, outcome: null });
  });
});

describe('a rehost-scoped token reads its move receipt (audit #008)', () => {
  async function app() {
    const store = destination();
    store.insertLocalAccount({ id: OWNER, username: 'household', pwHash: 'unused', pwSalt: 'unused', hostOwner: true, disabled: false, createdAt: 'now' });
    const { token } = store.createCliToken(OWNER, 'peer box', 90, 'rehost');
    const f = Fastify();
    await registerInstallSignIn(f, { mode: 'accounts', secret: Buffer.alloc(32, 9), store,
      cliToken: (t) => store.resolveCliToken(t) });
    f.get('/v1/agents', async () => []);
    f.get<{ Params: { id: string } }>('/v1/moves/:id', async (req) => ({ move: req.params.id, ownerId: req.principal!.ownerId, ...store.moveReceipts.moveStatus(req.params.id, req.principal!.ownerId) }));
    f.delete('/v1/moves/:id', async () => ({}));
    f.post('/v1/moves/:id', async () => ({}));
    f.get('/v1/moves', async () => []);
    f.get('/v1/cli-tokens', async () => []);
    return { store, token, f };
  }

  it('HB-1836: the peer token may read or cancel a receipt with a valid id', async () => {
    const { token, f } = await app();
    const headers = { authorization: `Bearer ${token}` };
    try {
      expect((await f.inject({ url: '/v1/moves/move-fixture-0003', headers })).statusCode).toBe(200);
      expect((await f.inject({ method: 'DELETE', url: '/v1/moves/move-fixture-0003', headers })).statusCode).toBe(200);
      expect((await f.inject({ method: 'DELETE', url: '/v1/moves/short', headers })).statusCode).toBe(401);
      expect((await f.inject({ method: 'POST', url: '/v1/moves/move-fixture-0003', headers, payload: {} })).statusCode).toBe(401);
      expect((await f.inject({ url: '/v1/moves', headers })).statusCode).toBe(401);
      expect((await f.inject({ url: '/v1/moves/short', headers })).statusCode).toBe(401);
      expect((await f.inject({ url: '/v1/cli-tokens', headers })).statusCode).toBe(401);
    } finally { await f.close(); }
  });

  it.each([undefined, 'other-account'])('HB-1836: cancellation with expected owner %s leaves the offered move open for delivery', async expectedOwner => {
    const dst = await makeWorld(OWNER, 0, { accountSecret: Buffer.alloc(32, 9) });
    worlds.push(dst);
    dst.store.insertLocalAccount({ id: OWNER, username: 'household', pwHash: 'unused', pwSalt: 'unused', hostOwner: true, disabled: false, createdAt: 'now' });
    const { token } = dst.store.createCliToken(OWNER, 'peer box', 90, 'rehost');
    const headers = { authorization: `Bearer ${token}` };
    const offer = await dst.f.inject({ method: 'POST', url: '/v1/agents/preflight', headers,
      payload: { offerMove: true, slug: 'meal-planner', accountId: 'mealbot', vendor: 'anthropic' } });
    expect(offer.statusCode).toBe(200);
    expect(offer.json()).toMatchObject({ ok: true, ownerId: OWNER, moveId: expect.any(String) });
    const id = offer.json().moveId;

    const cancelled = await dst.f.inject({ method: 'DELETE', url: '/v1/moves/' + id,
      headers: expectedOwner === undefined ? headers : { ...headers, 'x-hatchabot-move-owner': expectedOwner } });
    expect(cancelled.statusCode).toBe(200);
    expect(cancelled.json()).toEqual({ move: id, ownerId: OWNER, state: 'unknown' });
    expect(dst.db!.prepare('SELECT 1 FROM move_cancellations WHERE move_id = ?').get(id)).toBeUndefined();

    const arrival = await dst.f.inject({ method: 'POST', url: '/v1/agents/restore', payload: archive(),
      headers: { ...headers, 'content-type': 'application/octet-stream', 'x-hatchabot-move': id, 'x-hatchabot-move-owner': OWNER } });
    expect(arrival.statusCode).toBe(201);
    expect(moveState(dst.store, id, OWNER)).toBe('landed');
  });

  it('a move the destination knows failed gives a terminal receipt over the peer token, so the source can be put back', async () => {
    const { store, token, f } = await app();
    receiveMove(store, 'move-fixture-0004', OWNER).finished('failed');
    try {
      const outcome = await destinationHasAgent({
        secrets: { get: async () => token, put: async () => {}, delete: async () => {} },
        sleep: async () => {},
        peerFetch: async (url, init) => {
          const r = await f.inject({ method: 'GET', url: new URL(url).pathname, headers: init?.headers as Record<string, string> });
          return new Response(r.body, { status: r.statusCode });
        },
      }, { id: 'peer', name: 'Family box', url: 'https://family-box.example', secretRef: 'unused' }, 'meal-planner', 2, 'move-fixture-0004', { destinationOwnerId: OWNER, accountId: 'mealplannerbot' });
      expect(outcome).toMatchObject({ move: 'move-fixture-0004', ownerId: OWNER, closedUntil: expect.any(Number) });
    } finally { await f.close(); }
  });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  setStepHookForTests(undefined);
  for (const w of worlds.splice(0)) await w.f.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('a move to another Hatchabot (audit #090, #091)', () => {
  const peer = { id: 'peer-cabin', name: 'Cabin server', url: 'http://cabin.invalid', secretRef: 'peer/cabin' };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  it("its preflight sends the version the agent runs, not this machine's newer default image", async () => {
    const source = await world(), destination = await world();
    const id = await seedRunningAgent(source);
    await source.secrets.put(peer.secretRef, 'made-up-peer-credential');
    source.provider.currentImageInfo = async () => ({ openclawVersion: '2026.10.1' });
    source.provider.info = async () => ({ openclawVersion: '2026.9.6' });
    const sent: Array<{ openclawVersion?: string }> = [];
    const peerFetch = async (url: string, init: { body?: string }) => {
      if (url.endsWith('/preflight')) {
        sent.push(JSON.parse(String(init.body)));
        return json(preflight(destination.store, destination.owner, JSON.parse(String(init.body)), { openclawVersion: '2026.9.6' }));
      }
      if (url.includes('/moves/')) return json({ state: 'unknown' });
      return json({ error: 'made-up refusal after the preflight' }, 400);
    };
    const err = await migrateAgent({ afterStart: () => {}, store: source.store, operations: quietOperations(source.store), opsDoor: NO_OPS_DOOR, secrets: source.secrets, provider: source.provider, channel: source.channel, peerFetch: peerFetch as never, sleep: async () => {} }, id, peer).catch((e) => e);
    expect(sent[0]?.openclawVersion).toBe('2026.9.6');
    expect(String(err?.message)).not.toMatch(/older than the agent/);
  });

  it('a slug another agent holds there is not taken for this move while its own receipt says it is under way', async () => {
    const source = await world(), destination = await world();
    const id = await seedRunningAgent(source);
    await source.secrets.put(peer.secretRef, 'made-up-peer-credential');
    let receipt: ReturnType<typeof receiveMove> | undefined;
    const peerFetch = async (url: string, init: { body?: string; headers?: Record<string, string> }) => {
      if (url.endsWith('/preflight')) return json(preflight(destination.store, destination.owner, JSON.parse(String(init.body))));
      if (url.includes('/restore')) {
        // Meanwhile somebody made another agent with this slug there; the
        // import is still on its way when the proxy gives up on it.
        await seedRunningAgent(destination, { id: 'other-kitchen', slug: 'kitchen', accountId: 'otherkitchenbot', botToken: 'made-up-other-bot' });
        receipt = receiveMove(destination.store, init.headers?.['x-hatchabot-move'], destination.owner);
        return json({ error: 'made-up proxy timeout' }, 502);
      }
      if (url.includes('/moves/')) return json({ state: moveState(destination.store, url.split('/').at(-1)!, destination.owner) });
      if (url.endsWith('/agents')) return json(destination.store.listAllActiveAgents());
      throw new Error(`unexpected route ${url}`);
    };
    const err = await migrateAgent({ afterStart: () => {}, store: source.store, operations: quietOperations(source.store), opsDoor: NO_OPS_DOOR, secrets: source.secrets, provider: source.provider, channel: source.channel, peerFetch: peerFetch as never, sleep: async () => {} }, id, peer).catch((e) => e);
    expect(String(err?.message)).toMatch(/couldn't confirm whether the agent arrived/);
    expect(source.store.getAgent(id)?.migratedTo).toBeUndefined();
    expect(source.store.listOperations([id])[0]?.status).toBe('held');
    expect(receipt).toBeDefined();
  });
});

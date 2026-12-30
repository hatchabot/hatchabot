/**
 * A shared house Telegram bot does not go with a household member's agent:
 * a copy to run elsewhere, or a move to another Hatchabot, leaves it and its
 * token here ("The shared Telegram bot and its token stayed on the source
 * machine."). So the house still has it afterwards, and the next agent can
 * wear it, with never two agents on it at once (HB-2132).
 *
 * Everything is the routes', with the real pool (as src/index.ts builds it);
 * what no page can cause (a restart in the middle, a machine that does not
 * answer) calls the same move with that one step failing.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { gunzipSync } from 'node:zlib';
import type { FastifyInstance } from 'fastify';
import { registerInstallSignIn } from '../src/api/routes.js';
import { CompositeTelegramProvisioner } from '../src/channels/composite.js';
import { TelegramManualProvisioner } from '../src/channels/telegramManual.js';
import { TelegramPoolProvisioner } from '../src/channels/telegramPool.js';
import { NO_OPS_DOOR } from '../src/ops/opsServer.js';
import { SimulatedCrash } from '../src/orchestrator/coordination/operations.js';
import { migrateAgent, resumeMigrate } from '../src/orchestrator/transfer/migrate.js';
import { exportAgent } from '../src/orchestrator/transfer/transfer.js';
import { quietOperations } from './helpers/quietOperations.js';
import { testWorld } from './helpers/testWorld.js';
import { until } from './helpers/until.js';
import { as, OWNER } from './support/world.js';

const MEMBER = 'user-member';
const HOUSE_BOT = 'housepantrybot';
const HOUSE_TOKEN = 'made-up-house-token';

const open: FastifyInstance[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const f of open.splice(0)) await f.close(); });

/** The machine whose owner stocked one shared house bot, and a member's agent made there on it, by the routes. */
async function household(peerFetch?: (url: string, init?: RequestInit) => Promise<Response>) {
  const w = testWorld({ localOwner: OWNER });
  open.push(w.f);
  w.store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'Claude', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', shared: true, createdAt: 'now' } as never);
  await w.secrets.put('ai/p1', 'made-up-key');
  const told: string[] = [];
  const telegram = (async (url: string, init?: RequestInit) => {
    if (url.endsWith('/sendMessage')) told.push(JSON.parse(String(init?.body)).text);
    return Response.json({ ok: true, result: true });
  }) as unknown as typeof fetch;
  const pool = new TelegramPoolProvisioner(w.db, w.secrets, { fetchImpl: telegram, renameBackoffMs: [], goodbyeWaitMs: 50 });
  const channel = new CompositeTelegramProvisioner(pool, new TelegramManualProvisioner(w.secrets));
  await w.register({ channel: channel as never, ...(peerFetch ? { peerFetch: peerFetch as never } : {}) });
  await pool.addToPool(HOUSE_BOT, HOUSE_TOKEN); // no owner: the house's, as scripts/pool-add.ts and Settings → Messaging stock it
  const ask = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object, who = MEMBER) =>
    w.f.inject({ method, url, headers: { ...as(who), ...(payload ? { 'content-type': 'application/json' } : {}) }, ...(payload ? { payload: JSON.stringify(payload) } : {}) });
  const make = async (name: string) => {
    const made = await ask('POST', '/v1/agents', { name, persona: 'keeps a list', aiProfileId: 'p1', hostId: 'h1' });
    expect(made.statusCode, made.body).toBe(202);
    const id = made.json().id as string;
    await until(name + ' to run', () => w.store.getAgent(id)?.state === 'RUNNING');
    return id;
  };
  const id = await make('Pantry');
  expect(w.store.getChannelForAgent(id)).toMatchObject({ accountId: HOUSE_BOT });
  w.store.bindMembershipChannelUser(id, MEMBER, '4242');
  /** What a move is handed, for one run by hand. */
  const deps = {
    store: w.store, secrets: w.secrets, provider: w.provider, channel, operations: quietOperations(w.store),
    opsDoor: NO_OPS_DOOR, afterStart: () => {}, sleep: async () => {}, ...(peerFetch ? { peerFetch: peerFetch as never } : {}),
  };
  const view = async (agentId = id) => (await ask('GET', '/v1/agents')).json().find((a: { id: string }) => a.id === agentId);
  /** Whether the house still has its bot: its row (free, or on an agent here) and a token anyone could use it by. */
  const houseHas = async () => {
    const listed = (await ask('GET', '/v1/pool', undefined, OWNER)).json().bots.map((b: { username: string }) => b.username);
    const row = pool.list().find(b => b.username === HOUSE_BOT);
    return { listed, token: row ? await w.secrets.get(row.secretRef).catch(() => 'gone') : 'gone' };
  };
  return { ...w, channel, pool, id, ask, make, deps, view, houseHas, told };
}
const HOUSE_HAS_IT = { listed: [HOUSE_BOT], token: HOUSE_TOKEN };
const LOST = { listed: [], token: 'gone' };

/** Another Hatchabot, asked over its own routes and its own bearer sign-in. */
async function otherHatchabot() {
  const w = testWorld();
  open.push(w.f);
  w.store.insertHost({ id: 'hB', ownerId: 'owner-b', kind: 'local', provider: 'mock', name: 'there', settings: {}, createdAt: 'now' });
  w.store.insertAIProfile({ id: 'pB', ownerId: 'owner-b', name: 'Theirs', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/pB', createdAt: 'now' });
  await w.secrets.put('ai/pB', 'made-up-key');
  const signIn = await registerInstallSignIn(w.f, { password: 'made-up-password', secret: Buffer.alloc(32, 7), cliToken: t => w.store.resolveCliToken(t) });
  await w.register({ ...signIn });
  await w.f.ready();
  const { token } = w.store.createCliToken('owner-b', 'peer');
  const peerFetch = async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    const r = await w.f.inject({
      method: (init?.method ?? 'GET') as 'GET', url: u.pathname + u.search,
      headers: Object.fromEntries(new Headers(init?.headers)), ...(init?.body ? { payload: typeof init.body === 'string' ? init.body : Buffer.from(init.body as Uint8Array) } : {}),
    });
    return new Response(r.rawPayload, { status: r.statusCode, headers: { 'content-type': 'application/json' } });
  };
  return { ...w, token, peerFetch };
}

/** The member's machine with Garden, another Hatchabot, registered on it. */
async function withGarden() {
  const there = await otherHatchabot();
  const w = await household(there.peerFetch);
  w.store.insertPeer({ id: 'peer-1', ownerId: MEMBER, name: 'Garden', url: 'https://garden.example.test', secretRef: 'peer/1', createdAt: 'now' });
  await w.secrets.put('peer/1', there.token);
  return { there, w, garden: w.store.getPeer(MEMBER, 'peer-1')! };
}

describe('a move to another Hatchabot leaves a shared house bot here', () => {
  it('back in the pool with its token, said by the move and to its people, and Delete of the copy left here changes nothing', async () => {
    const { there, w } = await withGarden();
    expect((await w.ask('POST', `/v1/agents/${w.id}/invites`, { role: 'user' })).statusCode).toBeLessThan(300);
    const openInvites = () => w.db.prepare(`SELECT count(*) FROM invites WHERE agent_id = ? AND redeemed_at IS NULL AND expires_at > ?`).pluck().get(w.id, new Date().toISOString());
    expect(openInvites()).toBe(1);
    const moved = await w.ask('POST', `/v1/agents/${w.id}/rehost?wait=1`, { peerId: 'peer-1' });
    expect(moved.statusCode, moved.body).toBe(200);
    // It landed there, web-only: the house bot did not go along.
    const landed = there.store.listAgents('owner-b').find(a => a.slug === 'pantry')!;
    expect(landed).toMatchObject({ state: 'RUNNING', webOnly: true });
    expect(there.store.getChannelForAgent(landed.id)).toBeUndefined();

    expect(w.store.listOperations([w.id], 5).find(o => o.kind === 'migrate')!.outcome)
      .toContain(`Its Telegram bot @${HOUSE_BOT} is shared on this machine and stayed here, back in the pool.`);
    expect(w.told).toEqual([expect.stringContaining('it will not reply here any more')]);
    expect(openInvites()).toBe(0); // its link opens a bot that may be another agent's
    expect(await w.view()).toMatchObject({ movedAway: true, botStayed: true, webOnly: true });
    expect((await w.view()).botUsername).toBeUndefined();
    expect(await w.houseHas()).toEqual(HOUSE_HAS_IT);
    expect(w.pool.availableCount(MEMBER)).toBe(1);

    // The stopped copy here is deleted, as docs/moving-agents.md says to; another agent has the bot by then.
    const next = await w.make('Garage');
    expect(w.store.getChannelForAgent(next)).toMatchObject({ accountId: HOUSE_BOT });
    expect((await w.ask('DELETE', `/v1/agents/${w.id}`)).statusCode).toBe(200);
    expect(await w.houseHas()).toEqual(HOUSE_HAS_IT);
    expect(w.pool.list()).toMatchObject([{ username: HOUSE_BOT, leasedTo: next }]);
  });

  it('and the copy left here, brought back with Runs here again, starts without the bot another agent has by then', async () => {
    const { w } = await withGarden();
    expect((await w.ask('POST', `/v1/agents/${w.id}/rehost?wait=1`, { peerId: 'peer-1' })).statusCode).toBe(200);
    const next = await w.make('Garage');
    expect(w.provider.lastSpec!.workspace.configPatch.telegram?.botToken).toBe(HOUSE_TOKEN);

    const refused = await w.ask('POST', `/v1/agents/${w.id}/start`, {});
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error).toContain('would make two agents of one, each learning on its own.');
    expect((await w.ask('PATCH', `/v1/agents/${w.id}`, { runsHere: true })).statusCode).toBe(200);
    // Its container is from before the move, with the house bot's token in it: a new one is made.
    const start = await w.ask('POST', `/v1/agents/${w.id}/start?wait=1`, {});
    expect(start.statusCode, start.body).toBeLessThan(300);
    await until('Pantry to run', () => w.store.getAgent(w.id)?.state === 'RUNNING');
    expect(w.provider.lastSpec).toMatchObject({ agentId: w.id });
    expect(JSON.stringify(w.provider.lastSpec)).not.toContain(HOUSE_TOKEN);
    expect(w.pool.list()).toMatchObject([{ username: HOUSE_BOT, leasedTo: next }]);
  });

  it('also when a restart comes between the mark that it moved and the bot', async () => {
    const { w, garden } = await withGarden();
    const cut = { ...w.deps, channel: Object.assign(Object.create(w.channel), { release: async () => { throw new SimulatedCrash(); } }) };
    await expect(migrateAgent(cut, w.id, garden)).rejects.toThrow('simulated process death');
    expect(w.store.getAgent(w.id)!.migratedTo).toMatch(/^Garden/);
    expect(w.pool.availableCount(MEMBER)).toBe(0);

    const op = w.store.activeOperationFor(w.id)!;
    await resumeMigrate(w.deps, op.id, 1);
    expect(w.store.getOperation(op.id)).toMatchObject({ status: 'succeeded', outcome: expect.stringContaining('stayed here, back in the pool.') });
    expect(await w.houseHas()).toEqual(HOUSE_HAS_IT);
    expect(w.pool.availableCount(MEMBER)).toBe(1);
  });

  it('kept with the copy left here while that cannot be confirmed stopped, and given back by its Delete', async () => {
    const { w, garden } = await withGarden();
    // The export's own stop is confirmed; the machine does not answer after that.
    let gone = false;
    const provider = new Proxy(w.provider, { get: (t, k) => {
      if (gone && (k === 'stop' || k === 'status')) return async () => { throw new Error('the machine does not answer'); };
      const v = Reflect.get(t, k); return typeof v === 'function' ? v.bind(t) : v;
    } });
    const moved = await migrateAgent({ ...w.deps, provider, peerFetch: async (url: string, init?: RequestInit) => {
      const r = await (w.deps.peerFetch as never as (u: string, i?: RequestInit) => Promise<Response>)(url, init);
      if (url.includes('/restore')) gone = true;
      return r;
    } } as never, w.id, garden);
    expect(w.store.getOperation(moved.operation!)!.outcome).toContain('stayed here, with this copy: delete this copy to put the bot back in the pool.');
    // Its container may still run, on that bot: nobody else is given it.
    expect(w.pool.availableCount(MEMBER)).toBe(0);
    expect(w.pool.list()).toMatchObject([{ username: HOUSE_BOT, leasedTo: w.id }]);
    expect((await w.ask('DELETE', `/v1/agents/${w.id}`)).statusCode).toBe(200);
    expect(await w.houseHas()).toEqual(HOUSE_HAS_IT);
    expect(w.pool.availableCount(MEMBER)).toBe(1);
  });

  it('a bot that did go along is still taken out of the pool, and so is one whose move an older release began', async () => {
    const carried = await withGarden();
    // The machine's owner may take the house bot along.
    await migrateAgent(carried.w.deps as never, carried.w.id, carried.garden, { machineOwner: true });
    expect(await carried.w.houseHas()).toEqual(LOST);

    const { w, garden } = await withGarden();
    const cut = { ...w.deps, peerFetch: async (url: string, init?: RequestInit) => {
      const r = await (w.deps.peerFetch as never as (u: string, i?: RequestInit) => Promise<Response>)(url, init);
      if (url.includes('/restore')) throw new SimulatedCrash();
      return r;
    } };
    await expect(migrateAgent(cut as never, w.id, garden)).rejects.toThrow('simulated process death');
    const op = w.store.activeOperationFor(w.id)!;
    const { botStays, ...asOlder } = op.params as { botStays?: boolean };
    expect(botStays).toBe(true);
    w.db.prepare('UPDATE operations SET params = ? WHERE id = ?').run(JSON.stringify(asOlder), op.id);
    await resumeMigrate(w.deps as never, op.id, 1);
    expect(w.store.getOperation(op.id)!.status).toBe('succeeded');
    expect(await w.houseHas()).toEqual(LOST);
  });
});

describe('a copy to run elsewhere leaves a shared house bot here', () => {
  it.each(['archive', 'delete'] as const)('and %s gives it to the next agent, as the page says', async action => {
    const w = await household();
    const copy = await w.ask('GET', `/v1/agents/${w.id}/backup?purpose=run-elsewhere`);
    expect(copy.statusCode).toBe(200);
    // The file says itself that the bot is not in it.
    expect(copy.headers['x-hatchabot-dropped']).toBe('telegram');
    const manifest = JSON.parse(gunzipSync(copy.rawPayload).toString());
    expect(manifest.channel).toBeUndefined();
    expect(manifest.omitted).toEqual(['The shared Telegram bot and its token stayed on the source machine.',
      'Not in this copy: its OpenClaw settings (its MCP servers, the keys of its skills), which stay here with the shared Telegram bot.']);
    // What the page and the CLI go by.
    expect(await w.view()).toMatchObject({ exportedAt: expect.any(String), botStayed: true, botUsername: HOUSE_BOT });

    const done = action === 'delete' ? await w.ask('DELETE', `/v1/agents/${w.id}`) : await w.ask('POST', `/v1/agents/${w.id}/archive`, {});
    expect(done.statusCode, done.body).toBeLessThan(300);
    if (action === 'archive') expect(done.json().botReturn).toEqual({ username: HOUSE_BOT, outcome: 'pool' });
    await until('the ' + action, () => ['ARCHIVED', 'DELETED'].includes(w.store.getAgent(w.id)!.state));
    expect(await w.houseHas()).toEqual(HOUSE_HAS_IT);
    expect(w.pool.availableCount(MEMBER)).toBe(1);
  });

  it('and so does Detach Telegram, which leaves a bot to the copy that has it (HB-2200)', async () => {
    const w = await household();
    expect((await w.ask('GET', `/v1/agents/${w.id}/backup?purpose=run-elsewhere`)).statusCode).toBe(200);
    const done = await w.ask('DELETE', `/v1/agents/${w.id}/telegram`);
    expect(done.json()).toMatchObject({ released: HOUSE_BOT, parked: true });
    expect(done.json()).not.toHaveProperty('botLeft');
    expect(await w.houseHas()).toEqual(HOUSE_HAS_IT);
    expect(w.pool.availableCount(MEMBER)).toBe(1);
  });

  /** The agent given up, and what the house has of the bot then. */
  const after = async (w: Awaited<ReturnType<typeof household>>, way: 'archive' | 'delete' | 'move') => {
    const done = way === 'delete' ? await w.ask('DELETE', `/v1/agents/${w.id}`)
      : await w.ask('POST', `/v1/agents/${w.id}/${way === 'move' ? 'rehost?wait=1' : 'archive'}`, way === 'move' ? { peerId: 'peer-1' } : {});
    expect(done.statusCode, done.body).toBeLessThan(300);
    return w.houseHas();
  };
  const archived = (w: Awaited<ReturnType<typeof household>>) => after(w, 'archive');

  it.each(['archive', 'delete', 'move'] as const)('but not by %s while an earlier copy, made since it last ran, may answer on it: one that took it, or an older release\'s, which did not say', async way => {
    const { w: took } = await withGarden();
    await exportAgent(took.deps as never, took.id, { purpose: 'run-elsewhere', machineOwner: true });
    await exportAgent(took.deps as never, took.id, { purpose: 'run-elsewhere' });
    expect((await took.view()).botStayed).toBeUndefined();
    expect(await after(took, way)).toEqual(LOST);

    const { w: older } = await withGarden();
    await older.ask('GET', `/v1/agents/${older.id}/backup?purpose=run-elsewhere`);
    // An older release's next copy moves the mark on, and says nothing of the bot.
    older.store.setAgentExportedAt(older.id, new Date(Date.now() + 1000).toISOString());
    expect(await after(older, way)).toEqual(LOST);
  });

  it.each(['archive', 'delete'] as const)('nor by %s while it is held for this machine\'s other Docker, where its container may answer on it', async way => {
    const w = await household();
    expect((await w.ask('GET', `/v1/agents/${w.id}/backup?purpose=run-elsewhere`)).statusCode).toBe(200);
    w.store.setAgentHold(w.id, 'docker-elsewhere', JSON.stringify({ was: 'STOPPED', at: 'now' }));
    expect((await w.view()).botStayed).toBe(true);
    expect(await after(w, way)).toEqual(LOST);
  });

  it.each([['took it along', true], ['left it here too', false]])('and is given back too after a move that %s was undone', async (_, machineOwner) => {
    const w = await household(async (url: string) => {
      if (url.endsWith('/preflight')) return Response.json({ ok: true, reasons: [], ownerId: 'owner-b' });
      if (url.includes('/v1/moves/')) return Response.json({ state: 'failed', move: url.split('/').at(-1), ownerId: 'owner-b', closedForMs: 86_400_000 });
      return Response.json({ error: 'no room' }, { status: 409 });
    });
    w.store.insertPeer({ id: 'peer-1', ownerId: MEMBER, name: 'Garden', url: 'https://garden.example.test', secretRef: 'peer/1', createdAt: 'now' });
    await w.secrets.put('peer/1', 'made-up-peer-token');
    await exportAgent(w.deps as never, w.id, { purpose: 'run-elsewhere' });
    const copied = w.store.getAgent(w.id)!.exportedAt;
    await new Promise(r => setTimeout(r, 5));
    await expect(migrateAgent(w.deps as never, w.id, w.store.getPeer(MEMBER, 'peer-1')!, { machineOwner })).rejects.toThrow(/no room/);
    expect(w.store.getAgent(w.id)!.exportedAt).toBe(copied);
    expect(await archived(w)).toEqual(HOUSE_HAS_IT);
  });
});

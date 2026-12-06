/**
 * The bot pool as a first-class UI feature: stocking it from the app,
 * removing from it, and the delete-time recycle that parks a hand-pasted
 * bot's token instead of forgetting it (the Telegram bot ceiling makes every
 * recycled slot count).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CompositeTelegramProvisioner } from '../src/channels/composite.js';
import { TelegramManualProvisioner } from '../src/channels/telegramManual.js';
import { makeWorld, seedRunningAgent, as, type World } from './support/world.js';
import { urlHost } from './helpers/urlHost.js';
import { TelegramPoolProvisioner } from '../src/channels/telegramPool.js';
import Database from 'better-sqlite3';
import { leaveBotToCopy } from '../src/orchestrator/lifecycle/archive.js';
import { worlds, world } from './helpers/trackedWorlds.js';

/**
 * Telegram as the routes are handed it (HB-1447): getMe names the bot `says`
 * gives, or is Telegram's own "no" with none; every other call is answered
 * empty, as the world's own stand-in answers it. Made up, and asked of
 * nothing real: the token check goes through the routes' fetch.
 */
function fakeTelegram() {
  let username: string | undefined;
  const getMes: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    if (urlHost(url) !== 'api.telegram.org') return new Response('{"error":"stubbed"}', { status: 404 });
    if (!/\/getMe$/.test(url)) return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
    getMes.push(url);
    return new Response(JSON.stringify(username ? { ok: true, result: { username } } : { ok: false, error_code: 401, description: 'Unauthorized' }), { status: username ? 200 : 401 });
  }) as typeof fetch;
  return { fetchImpl, getMes, says: (u: string | undefined) => { username = u; } };
}

afterEach(() => vi.restoreAllMocks());

describe('GET /v1/pool', () => {
  it('lists the roster for the host owner, count-only for members', async () => {
    const w = await makeWorld();
    await w.channel.pool.addToPool('sparebot', 'tok-1');
    const mine = (await w.f.inject({ method: 'GET', url: '/v1/pool', headers: as() })).json();
    expect(mine.availableBots).toBe(1);
    // Stub-added with no owner → a shared house bot.
    expect(mine.bots).toEqual([{ username: 'sparebot', shared: true, mine: false }]);
    // Everyone else sees their own bots and the shared ones (the Discord pool's rule) — never who parked a shared one.
    const theirs = (await w.f.inject({ method: 'GET', url: '/v1/pool', headers: as('someone-else') })).json();
    expect(theirs.availableBots).toBe(1);
    expect(theirs.bots).toEqual([{ username: 'sparebot', shared: true, mine: false }]);
    await w.channel.pool.addToPool('privatebot', 'tok-2', 'owner-x');
    const other = (await w.f.inject({ method: 'GET', url: '/v1/pool', headers: as('someone-else') })).json();
    expect(other.bots.map((b: any) => b.username)).toEqual(['sparebot']); // owner-x's private bot is not theirs to see
  });
});

describe('GET /v1/pool: who holds a shared bot (HB-0036)', () => {
  it('names the agent only to those who may see it; others see it in use', async () => {
    const w = await makeWorld();
    await seedRunningAgent(w, { id: 'a1', name: 'Kitchen' });
    await w.channel.pool.addToPool('sparebot', 'tok-1');
    w.channel.pool.entries[0].leasedTo = 'a1';
    const owner = (await w.f.inject({ method: 'GET', url: '/v1/pool', headers: as() })).json();
    expect(owner.bots[0]).toMatchObject({ username: 'sparebot', leasedTo: 'a1', leasedToName: 'Kitchen' });
    const other = (await w.f.inject({ method: 'GET', url: '/v1/pool', headers: as('someone-else') })).json();
    expect(other.bots[0].leasedTo).toBeTruthy(); // still shown in use
    expect(other.bots[0].leasedToName).toBeUndefined();
  });
});

describe('POST /v1/pool', () => {
  it('verifies the token with the Telegram the routes are handed, and stocks the pool', async () => {
    const tg = fakeTelegram();
    const w = await makeWorld(undefined, 0, { oauthFetch: tg.fetchImpl });
    tg.says('freshbot');
    const res = await w.f.inject({ method: 'POST', url: '/v1/pool', headers: as(), payload: { token: '1:AA' } });
    expect(res.statusCode).toBe(201);
    expect(tg.getMes).toHaveLength(1); // asked of the routes' Telegram, not the global fetch (HB-1447)
    expect(res.json()).toMatchObject({ username: 'freshbot', availableBots: 1 });
    // Yours by default — its minter's, not the house's.
    expect(w.channel.pool.entries[0]).toMatchObject({ username: 'freshbot', token: '1:AA', ownerId: w.owner });
    // …which means OTHER users can't lease (or even count) it.
    const theirs = (await w.f.inject({ method: 'GET', url: '/v1/pool', headers: as('someone-else') })).json();
    expect(theirs.availableBots).toBe(0);
  });

  it('rejects a bad token (400) and a bot already wired to an agent (409)', async () => {
    const tg = fakeTelegram();
    const w = await makeWorld(undefined, 0, { oauthFetch: tg.fetchImpl });
    tg.says(undefined);
    expect((await w.f.inject({ method: 'POST', url: '/v1/pool', headers: as(), payload: { token: '7:refused' } })).statusCode).toBe(400);
    expect(tg.getMes).toHaveLength(1);

    await seedRunningAgent(w, { accountId: 'kitchenbot' });
    tg.says('kitchenbot');
    const dupe = await w.f.inject({ method: 'POST', url: '/v1/pool', headers: as(), payload: { token: '2:BB' } });
    expect(dupe.statusCode).toBe(409);
    expect(dupe.json().error).toMatch(/live identity/);
  });

  it('lets any account park its OWN bot, but only the machine owner donate one', async () => {
    // The route scopes each bot to whoever added it, and availableCount() is
    // per-owner — so a member parking a bot they minted is the design, not an
    // intrusion. A blanket host-owner guard used to refuse it with a message
    // about mounting host folders (reported 2026-09-16).
    const tg = fakeTelegram();
    const w = await makeWorld(undefined, 0, { oauthFetch: tg.fetchImpl });
    tg.says('memberbot');
    const own = await w.f.inject({ method: 'POST', url: '/v1/pool', headers: as('member'), payload: { token: '9:CC' } });
    expect(own.statusCode).toBe(201);
    expect(w.channel.pool.entries.find((e: any) => e.username === 'memberbot').ownerId).toBe('member');

    // Donating to the whole house stays the machine owner's call.
    const donate = await w.f.inject({ method: 'POST', url: '/v1/pool', headers: as('member'), payload: { token: '9:CC', shared: true } });
    expect(donate.statusCode).toBe(403);
    expect(donate.json().error).not.toMatch(/host folders/i);
  });
});

describe('DELETE /v1/pool/:username', () => {
  it('removes an available bot; refuses a leased one and an unknown one', async () => {
    const w = await makeWorld();
    await w.channel.pool.addToPool('sparebot', 'tok-1');
    await w.channel.pool.addToPool('busybot', 'tok-2');
    w.channel.pool.entries.find((e: any) => e.username === 'busybot').leasedTo = 'a9';

    expect((await w.f.inject({ method: 'DELETE', url: '/v1/pool/sparebot', headers: as() })).statusCode).toBe(200);
    expect(w.channel.pool.owns('sparebot')).toBe(false);
    expect((await w.f.inject({ method: 'DELETE', url: '/v1/pool/busybot', headers: as() })).statusCode).toBe(409);
    // 404 rather than the pool's own 409: an unknown bot is not a conflict.
    expect((await w.f.inject({ method: 'DELETE', url: '/v1/pool/ghost', headers: as() })).statusCode).toBe(404);
  });
});

describe('media key — GET/PUT/DELETE /v1/media-key', () => {
  it('is write-only, host-owner-gated, and round-trips set/unset', async () => {
    const w = await makeWorld();
    expect((await w.f.inject({ method: 'GET', url: '/v1/media-key', headers: as() })).json()).toEqual({ set: false });
    expect((await w.f.inject({ method: 'PUT', url: '/v1/media-key', headers: as(), payload: { key: 'gm-1' } })).statusCode).toBe(200);
    expect((await w.f.inject({ method: 'GET', url: '/v1/media-key', headers: as() })).json()).toEqual({ set: true });
    expect(w.secrets.map.get('media/gemini-api-key')).toBe('gm-1');
    expect((await w.f.inject({ method: 'DELETE', url: '/v1/media-key', headers: as() })).statusCode).toBe(200);
    expect(w.secrets.map.has('media/gemini-api-key')).toBe(false);
    expect((await w.f.inject({ method: 'GET', url: '/v1/media-key', headers: as('intruder') })).statusCode).toBe(403);
  });
});

describe('skipPool / pending token — the manual choice wins over the pool', () => {
  it('routes to manual when skipPool is set, and when a token is already pending', async () => {
    const chan = { accountId: 'x', secretRef: 's', deepLink: 'd' };
    const pool = { provision: vi.fn().mockResolvedValue({ ...chan, accountId: 'poolbot' }) } as any;
    let pending = false;
    const manual = {
      provision: vi.fn().mockResolvedValue({ ...chan, accountId: 'mintedbot' }),
      waitingFor: async () => pending,
    } as any;
    const c = new CompositeTelegramProvisioner(pool, manual);
    const req = { agentId: 'a1', agentName: 'A', slug: 'a' };

    // Default: pool first.
    expect((await c.provision(req)).accountId).toBe('poolbot');

    // Owner declined the pool (skipPool): manual, pool untouched.
    pool.provision.mockClear();
    expect((await c.provision({ ...req, skipPool: true })).accountId).toBe('mintedbot');
    expect(pool.provision).not.toHaveBeenCalled();

    // Resume with a pasted token pending (skipPool one-shot is gone): the
    // pending token must still win over an available pool bot. This is H1.
    pending = true;
    pool.provision.mockClear();
    expect((await c.provision(req)).accountId).toBe('mintedbot');
    expect(pool.provision).not.toHaveBeenCalled();
  });

  // Eighth review: a pasted token is held on disk too, so a restart before
  // setup takes it keeps it, and it still wins over a pool bot.
  it('a token pasted before a restart still wins over a pool bot, and is taken', async () => {
    const held = new Map<string, string>();
    const secrets = {
      put: async (ref: string, v: string) => { held.set(ref, v); },
      get: async (ref: string) => { const v = held.get(ref); if (v === undefined) throw new Error(`no secret ${ref}`); return v; },
      delete: async (ref: string) => { held.delete(ref); },
    };
    await new TelegramManualProvisioner(secrets as never).submitToken('a1', '123:made-up-token', 'made_up_bot');
    const pool = { provision: vi.fn().mockResolvedValue({ accountId: 'poolbot', secretRef: 's', deepLink: 'd' }) } as any;
    const c = new CompositeTelegramProvisioner(pool, new TelegramManualProvisioner(secrets as never));
    c.loadHeld(['a1']); // the boot read (registerRoutes)
    expect((await c.provision({ agentId: 'a1', agentName: 'A', slug: 'a' })).accountId).toBe('made_up_bot');
    expect(pool.provision).not.toHaveBeenCalled();
    expect(held.get('telegram/bot/made_up_bot')).toBe('123:made-up-token');
    expect(held.has(TelegramManualProvisioner.pendingRef('a1'))).toBe(false);
  });
});

describe('delete-time recycle — parking the bot is the DEFAULT', () => {
  it('a plain delete parks the hand-pasted bot (token included) in the pool', async () => {
    const w = await makeWorld();
    const id = await seedRunningAgent(w, { accountId: 'kitchenbot', botToken: 'the-live-token' });
    const res = await w.f.inject({ method: 'DELETE', url: `/v1/agents/${id}`, headers: as() });
    expect(res.statusCode).toBe(200);
    // Parked under the deleting agent's OWNER — their token, their slot.
    expect(w.channel.pool.entries).toEqual([
      expect.objectContaining({ username: 'kitchenbot', token: 'the-live-token', ownerId: w.owner }),
    ]);
  });

  it('?recycleBot=0 opts out — the token is forgotten', async () => {
    const w = await makeWorld();
    const id = await seedRunningAgent(w, { accountId: 'kitchenbot' });
    await w.f.inject({ method: 'DELETE', url: `/v1/agents/${id}?recycleBot=0`, headers: as() });
    expect(w.channel.pool.entries).toEqual([]);
  });

  it('the agent list tells the app which bots are pooled', async () => {
    const w = await makeWorld();
    await seedRunningAgent(w, { accountId: 'kitchenbot' });
    const list = (await w.f.inject({ method: 'GET', url: '/v1/agents', headers: as() })).json();
    expect(list[0]).toMatchObject({ botUsername: 'kitchenbot', botPooled: false });
  });
});

afterEach(async () => { vi.restoreAllMocks(); for (const w of worlds.splice(0)) await w.f.close(); });

describe('a pool bot leaving with its agent goes in one step (HB-0065)', () => {
  function realPool(w: World) {
    const pool = new TelegramPoolProvisioner((w.store as unknown as { db: Database.Database }).db, w.secrets, {
      fetchImpl: (async () => new Response('{"ok":true,"result":true}', { headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch,
      renameBackoffMs: [],
    });
    return pool;
  }
  it('removeFromPool with leasedTo takes a bot leased to that agent, and still refuses one leased to another', async () => {
    const w = await world();
    const pool = realPool(w);
    await pool.addToPool('kitchenpoolbot', 'fixture-pool-bot-value', w.owner);
    await pool.addToPool('gardenpoolbot', 'fixture-pool-bot-value-2', w.owner);
    await pool.provision({ agentId: 'kitchen', agentName: 'Kitchen', slug: 'kitchen', ownerId: w.owner, exclude: ['gardenpoolbot'] });
    await pool.provision({ agentId: 'garden', agentName: 'Garden', slug: 'garden', ownerId: w.owner });
    await expect(pool.removeFromPool('gardenpoolbot', { leasedTo: 'kitchen' })).rejects.toThrow(/leased to an agent/);
    await pool.removeFromPool('kitchenpoolbot', { leasedTo: 'kitchen' });
    expect(pool.list().map((e) => e.username)).toEqual(['gardenpoolbot']);
  });
  it('a bot left to a downloaded copy is never free for a lease between its release and its removal', async () => {
    const w = await world();
    const pool = realPool(w);
    await pool.addToPool('kitchenpoolbot', 'fixture-pool-bot-value', w.owner);
    await pool.provision({ agentId: 'kitchen', agentName: 'Kitchen', slug: 'kitchen', ownerId: w.owner });
    // A create leases whatever is free the moment a release frees it.
    let stolen: string | undefined;
    const release = async (name: string, opts: unknown) => {
      await pool.release(name, opts as never);
      stolen = (await pool.provision({ agentId: 'next', agentName: 'Next', slug: 'next', ownerId: w.owner }).catch(() => undefined))?.accountId;
    };
    await leaveBotToCopy({ pool, release } as never, 'kitchenpoolbot', 'kitchen', () => {});
    expect(stolen).toBeUndefined();
    expect(pool.list()).toEqual([]);
  });
});

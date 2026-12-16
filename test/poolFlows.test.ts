/**
 * The bot pool as a first-class UI feature: stocking it from the app,
 * removing from it, and the delete-time recycle that parks a hand-pasted
 * bot's token instead of forgetting it (the Telegram bot ceiling makes every
 * recycled slot count).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SecretNotFoundError } from '../src/secrets/secretStore.js';
import { CompositeTelegramProvisioner } from '../src/channels/composite.js';
import { TelegramManualProvisioner } from '../src/channels/telegramManual.js';
import { makeWorld, seedRunningAgent, as, type World } from './support/world.js';
import { urlHost } from './helpers/urlHost.js';
import { TelegramPoolProvisioner } from '../src/channels/telegramPool.js';
import Database from 'better-sqlite3';
import { leaveBotToCopy } from '../src/orchestrator/lifecycle/archive.js';
import { worlds, world } from './helpers/trackedWorlds.js';
import { testWorld } from './helpers/testWorld.js';
import { OWNER } from './support/world.js';
import { MemSecrets } from './helpers/memSecrets.js';

/**
 * Telegram as the routes are handed it (HB-1447): getMe names the bot `says`
 * gives (with the display name it gives, if any), or is Telegram's own "no"
 * with none; every other call is answered empty. Made up, and asked of
 * nothing real: the token check goes through the routes' fetch.
 */
function fakeTelegram() {
  let username: string | undefined;
  let firstName: string | undefined;
  const getMes: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    if (urlHost(url) !== 'api.telegram.org') return new Response('{"error":"stubbed"}', { status: 404 });
    if (!/\/getMe$/.test(url)) return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
    getMes.push(url);
    const result = { username, ...(firstName ? { first_name: firstName } : {}) };
    return new Response(JSON.stringify(username ? { ok: true, result } : { ok: false, error_code: 401, description: 'Unauthorized' }), { status: username ? 200 : 401 });
  }) as typeof fetch;
  return { fetchImpl, getMes, says: (u: string | undefined, name?: string) => { username = u; firstName = name; } };
}

afterEach(() => vi.restoreAllMocks());

describe('GET /v1/pool', () => {
  it('counts only owned spares when requested and reads a pooled token in inventory', async () => {
    const tg = fakeTelegram();
    tg.says('sparebot');
    const w = await makeWorld(undefined, 0, { oauthFetch: tg.fetchImpl });
    await w.channel.pool.addToPool('sparebot', 'shared-spare');
    const prefs = await w.f.inject({ method: 'PATCH', url: '/v1/account/prefs', headers: as(), payload: { ownBotsOnly: true } });
    expect(prefs.json()).toMatchObject({ prefs: { ownBotsOnly: true }, availableBots: 0 });
    await w.channel.pool.addToPool('ownedbot', 'owned-spare', w.owner);
    const pool = await w.f.inject({ method: 'GET', url: '/v1/pool', headers: as() });
    expect(pool.json().availableBots).toBe(1);
    const inventory = await w.f.inject({ method: 'GET', url: '/v1/bot-inventory', headers: as() });
    expect(inventory.json().bots).toContainEqual(expect.objectContaining({ username: 'sparebot', alive: true }));
    expect(await w.secrets.get('telegram/bot/sparebot')).toBe('shared-spare');
    await w.channel.pool.removeFromPool('sparebot');
    await expect(w.secrets.get('telegram/bot/sparebot')).rejects.toBeInstanceOf(SecretNotFoundError);
  });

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
    expect(other.bots[0].leasedTo).toBe(true); // still shown in use, and not which agent (HB-1744 review)
    expect(other.bots[0].leasedToName).toBeUndefined();
  });

  it('names the agent to its members and its owner too, and the refusals name it by the same rule (mayNameWearer; HB-1747 review 1)', async () => {
    const tg = fakeTelegram();
    const w = await makeWorld(undefined, 0, { oauthFetch: tg.fetchImpl });
    await seedRunningAgent(w, { id: 'a1', name: 'Kitchen', owner: 'user-x', accountId: 'kitchenbot', members: [{ userId: 'user-member' }] });
    await w.channel.pool.addToPool('sparebot', 'tok-1');
    w.channel.pool.entries[0].leasedTo = 'a1';
    const roster = async (who: string) => (await w.f.inject({ method: 'GET', url: '/v1/pool', headers: as(who) })).json().bots[0];
    for (const who of ['user-member', 'user-x']) expect(await roster(who), who).toMatchObject({ username: 'sparebot', leasedTo: 'a1', leasedToName: 'Kitchen' });
    const other = await roster('someone-else');
    expect([other.leasedTo, other.leasedToName]).toEqual([true, undefined]);
    // A token of the bot the agent wears, parked: named to its member, as the roster names it; not to anyone else.
    tg.says('kitchenbot');
    const park = async (who: string) => (await w.f.inject({ method: 'POST', url: '/v1/pool', headers: as(who), payload: { token: '2:BB' } })).json();
    expect(await park('user-member')).toEqual({ error: '@kitchenbot is the live identity of agent "Kitchen" — it can\'t also sit in the pool.' });
    expect(await park('someone-else')).toEqual({ error: '@kitchenbot is the live identity of another agent on this machine — it can\'t also sit in the pool.' });
  });

  it('a free house bot that another account\'s live agent still names is in use, with no id, to everyone but the machine owner (HB-1744 review 2)', async () => {
    const w = await makeWorld();
    await seedRunningAgent(w, { id: 'a2', owner: 'user-x', accountId: 'housecarried' });
    await w.channel.pool.addToPool('housecarried', 'tok-2'); // free in the pool: no lease, only the agent's row names it
    const other = (await w.f.inject({ method: 'GET', url: '/v1/pool', headers: as('someone-else') })).json();
    expect(other.bots[0]).toMatchObject({ username: 'housecarried', leasedTo: true });
    expect(other.bots[0].leasedToName).toBeUndefined();
    const owner = (await w.f.inject({ method: 'GET', url: '/v1/pool', headers: as() })).json();
    expect(owner.bots[0]).toMatchObject({ username: 'housecarried', leasedTo: 'a2' });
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

  it('a token of a bot someone else parked, the house\'s or another person\'s, is refused unless the machine owner asks (409, the row unchanged); your own parked again stays yours (HB-1746)', async () => {
    const tg = fakeTelegram();
    const w = await makeWorld(undefined, 0, { oauthFetch: tg.fetchImpl });
    await w.channel.pool.addToPool('househelperbot', 'house-made-up');
    await w.channel.pool.addToPool('parkerspare', 'parker-made-up', 'user-parker');
    const rows = () => JSON.stringify(w.channel.pool.entries);
    const before = rows();
    // Telegram gives a bot's name in its own case; the pool keeps it lower-case.
    for (const [said, who] of [['HouseHelperBot', 'user-prober'], ['househelperbot', 'user-parker'], ['ParkerSpare', 'user-prober']] as const) {
      tg.says(said);
      const r = await w.f.inject({ method: 'POST', url: '/v1/pool', headers: as(who), payload: { token: '5:made-up' } });
      expect([r.statusCode, r.json()], `${who} parks ${said}`).toEqual([409, { error: 'That bot is already parked.' }]);
    }
    expect(rows()).toBe(before);
    const park = (who: string, shared?: boolean) =>
      w.f.inject({ method: 'POST', url: '/v1/pool', headers: as(who), payload: { token: '5:made-up', ...(shared === undefined ? {} : { shared }) } });
    const row = (u: string) => w.channel.pool.entries.find((e: { username: string }) => e.username === u);
    tg.says('parkerspare');
    expect((await park('user-parker')).statusCode).toBe(201);
    expect(row('parkerspare')).toMatchObject({ ownerId: 'user-parker' });
    // The machine owner gives another's spare to the house, and takes a house bot back as their own.
    expect((await park(w.owner, true)).statusCode).toBe(201);
    expect(row('parkerspare')).toMatchObject({ ownerId: null });
    tg.says('househelperbot');
    expect((await park(w.owner, false)).statusCode).toBe(201);
    expect(row('househelperbot')).toMatchObject({ ownerId: w.owner });
  });
});

describe('POST /v1/pool: two rows that differ only by case (HB-1744 review 2)', () => {
  it('a re-park by the owner of the mixed-case row does not move the other account\'s lower-case row (409, both unchanged)', async () => {
    const tg = fakeTelegram();
    const { db, secrets, f, register } = testWorld({ localOwner: OWNER });
    const pool = new TelegramPoolProvisioner(db, secrets, { fetchImpl: tg.fetchImpl, renameBackoffMs: [], sleep: async () => {} });
    await register({ channel: { pool, release: async () => {} } as never, oauthFetch: tg.fetchImpl });
    try {
      // Rows an older release left (a mixed-case name) beside the same bot parked since, in the real pool's table.
      for (const [name, owner] of [['ExampleBot', 'user-b'], ['examplebot', 'user-a']]) {
        db.prepare('INSERT INTO telegram_pool (username, secret_ref, owner_id) VALUES (?, ?, ?)').run(name, `telegram/pool/${name}`, owner);
        await secrets.put(`telegram/pool/${name}`, `made-up-${owner}`);
      }
      const rows = () => pool.list();
      tg.says('ExampleBot');
      for (const holder of [null, 'pending-agent']) {
        db.prepare("UPDATE telegram_pool SET leased_to = ? WHERE username = 'examplebot'").run(holder);
        const before = rows();
        const r = await f.inject({ method: 'POST', url: '/v1/pool', headers: as('user-b'), payload: { token: '5:made-up' } });
        expect([r.statusCode, r.json()]).toEqual([409, { error: 'That bot is already parked.' }]);
        expect(rows()).toEqual(before);
      }
    } finally { await f.close(); }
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

describe('a parked bot another account may not act on is answered as a name nobody parked (HB-1744)', () => {
  /** Who parked three bots of their own, one worn by their agent, and an account that asks about them; neither owns the machine (w.owner does). */
  const PARKER = 'user-parker', PROBER = 'user-prober';
  const NOBODYS = [404, { error: 'No such bot in the pool.' }];
  async function parked() {
    const tg = fakeTelegram();
    const w = await makeWorld(undefined, 0, { oauthFetch: tg.fetchImpl });
    await w.channel.pool.addToPool('parkerspare', 'made-up-spare-one', PARKER);
    await w.channel.pool.addToPool('parkerother', 'made-up-spare-two', PARKER);
    await w.channel.pool.addToPool('housespare', 'made-up-spare-three'); // the house's: everyone is shown it
    // In use: leased to an agent of the parker's. Another's spare is not there for the prober, worn or not (HB-1744 review).
    await w.channel.pool.addToPool('parkerleased', 'made-up-spare-four', PARKER);
    w.channel.pool.entries.find((e: { username: string }) => e.username === 'parkerleased').leasedTo = 'agent-of-parker';
    const ask = async (method: 'DELETE' | 'POST', url: string, who: string) => {
      const r = await w.f.inject({ method, url, headers: as(who) });
      return [r.statusCode, r.json()];
    };
    const names = () => w.channel.pool.list().map((b: { username: string }) => b.username).sort();
    return { w, tg, ask, names };
  }

  it('DELETE /v1/pool/:username: another\'s private bot, in any case, gets the 404 and words of a name nobody parked, and stays parked', async () => {
    const { ask, names } = await parked();
    expect(await ask('DELETE', '/v1/pool/nobodyspare', PROBER)).toEqual(NOBODYS);
    for (const name of ['parkerspare', 'ParkerSpare', 'parkerleased']) expect(await ask('DELETE', `/v1/pool/${name}`, PROBER), name).toEqual(NOBODYS);
    expect(names()).toEqual(['housespare', 'parkerleased', 'parkerother', 'parkerspare']);
  });

  it('DELETE /v1/pool/:username: the parker and the machine owner take theirs out; a house bot, listed to everyone, is the machine owner\'s (403 by name)', async () => {
    const { w, ask, names } = await parked();
    // The prober is shown the house bot, so a 403 that names it tells them nothing they cannot list.
    const listed = (await w.f.inject({ method: 'GET', url: '/v1/pool', headers: as(PROBER) })).json();
    expect(listed.bots.map((b: { username: string }) => b.username)).toEqual(['housespare']);
    expect(await ask('DELETE', '/v1/pool/housespare', PROBER))
      .toEqual([403, { error: '@housespare is a house bot, shared with everyone here: only the account that set up this machine can remove it.' }]);
    expect(await ask('DELETE', '/v1/pool/ParkerSpare', PARKER)).toEqual([200, { removed: true, availableBots: 2 }]);
    expect(await ask('DELETE', '/v1/pool/parkerother', w.owner)).toEqual([200, { removed: true, availableBots: 1 }]);
    expect(await ask('DELETE', '/v1/pool/housespare', w.owner)).toEqual([200, { removed: true, availableBots: 0 }]);
    expect(names()).toEqual(['parkerleased']);
  });

  it('POST /v1/pool/:username/recheck: another\'s private bot gets the 404 and words of a name nobody parked, Telegram not asked; the parker and the machine owner are answered', async () => {
    const { w, tg, ask } = await parked();
    expect(await ask('POST', '/v1/pool/nobodyspare/recheck', PROBER)).toEqual(NOBODYS);
    for (const name of ['parkerspare', 'ParkerSpare', 'parkerleased']) expect(await ask('POST', `/v1/pool/${name}/recheck`, PROBER), name).toEqual(NOBODYS);
    expect(tg.getMes).toEqual([]);
    tg.says('parkerspare');
    for (const who of [PARKER, w.owner]) {
      expect(await ask('POST', '/v1/pool/parkerspare/recheck', who), who)
        .toEqual([200, { username: 'parkerspare', alive: true, warnings: ['Groups are off at BotFather (/setjoingroups).'], checkedAt: expect.any(String) }]);
    }
    expect(tg.getMes).toHaveLength(2);
  });

  it('POST /v1/pool/:username/recheck: a house bot an agent wears, leased or named by a live agent\'s row, is the machine owner\'s to re-check: 409 to anyone else, Telegram not asked (HB-1744 review)', async () => {
    const { w, tg, ask } = await parked();
    w.channel.pool.entries.find((e: { username: string }) => e.username === 'housespare').leasedTo = 'agent-of-someone';
    await w.channel.pool.addToPool('housecarried', 'made-up-spare-five');
    await seedRunningAgent(w, { id: 'a-carried', owner: 'user-someone', accountId: 'housecarried' });
    for (const name of ['housespare', 'housecarried']) {
      for (const who of [PROBER, PARKER]) expect(await ask('POST', `/v1/pool/${name}/recheck`, who), `${who} ${name}`).toEqual([409, { error: `@${name} is in use by an agent.` }]);
    }
    expect(tg.getMes).toEqual([]);
    for (const name of ['housespare', 'housecarried']) {
      tg.says(name);
      expect(await ask('POST', `/v1/pool/${name}/recheck`, w.owner), name)
        .toEqual([200, { username: name, alive: true, warnings: ['Groups are off at BotFather (/setjoingroups).'], checkedAt: expect.any(String) }]);
    }
    expect(tg.getMes).toHaveLength(2);
  });

  it('POST /v1/pool/:username/recheck: a free house bot\'s name, which may still be the agent that wore it last, is told to the machine owner alone (HB-1748)', async () => {
    const { w, tg, ask } = await parked();
    // Let go a moment ago: free, and its idle name not given yet, so Telegram still calls it after the agent that wore it.
    tg.says('housespare', 'Recipe Box');
    const alive = { username: 'housespare', alive: true, warnings: ['Groups are off at BotFather (/setjoingroups).'], checkedAt: expect.any(String) };
    for (const who of [PROBER, PARKER]) expect(await ask('POST', '/v1/pool/housespare/recheck', who), who).toEqual([200, alive]);
    expect(await ask('POST', '/v1/pool/housespare/recheck', w.owner)).toEqual([200, { ...alive, botName: 'Recipe Box' }]);
    // A bot a person parked is only their agents' to wear: its name is theirs, and the machine owner's.
    tg.says('parkerspare', 'Garden Helper');
    for (const who of [PARKER, w.owner]) {
      expect(await ask('POST', '/v1/pool/parkerspare/recheck', who), who).toEqual([200, { ...alive, username: 'parkerspare', botName: 'Garden Helper' }]);
    }
    expect(tg.getMes).toHaveLength(5);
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
    const secrets = new MemSecrets({ map: held });
    await new TelegramManualProvisioner(secrets).submitToken('a1', '123:made-up-token', 'made_up_bot');
    const pool = { provision: vi.fn().mockResolvedValue({ accountId: 'poolbot', secretRef: 's', deepLink: 'd' }) } as any;
    const c = new CompositeTelegramProvisioner(pool, new TelegramManualProvisioner(secrets));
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
  // HB-1781: the mark is the lease's while it lasts. One let go and leased
  // again, even to the same agent, is a lease of its own: worn, not retired.
  it('a lease marked left to a copy and then let go is an ordinary spare: its next lease wears it, the mark gone', async () => {
    const w = await world();
    const pool = realPool(w);
    await pool.addToPool('kitchenpoolbot', 'fixture-pool-bot-value', w.owner);
    await pool.provision({ agentId: 'kitchen', agentName: 'Kitchen', slug: 'kitchen', ownerId: w.owner });
    expect(pool.markLeftToCopy('kitchenpoolbot', 'garden')).toBe(false); // not that agent's lease
    expect(pool.markLeftToCopy('kitchenpoolbot', 'kitchen')).toBe(true);
    await pool.release('kitchenpoolbot', { agentId: 'kitchen', reason: 'setup-failed' });
    expect((await pool.provision({ agentId: 'kitchen', agentName: 'Kitchen', slug: 'kitchen', ownerId: w.owner })).accountId).toBe('kitchenpoolbot');
    expect((await pool.provision({ agentId: 'kitchen', agentName: 'Kitchen', slug: 'kitchen', ownerId: w.owner })).accountId).toBe('kitchenpoolbot');
    expect(pool.list()).toEqual([expect.objectContaining({ username: 'kitchenpoolbot', leasedTo: 'kitchen' })]);
  });
});

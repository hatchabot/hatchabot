import { LocalSecretStore } from '../src/secrets/localSecretStore.js';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import Database from 'better-sqlite3';
import { Store } from '../src/store/store.js';
import { TelegramPoolProvisioner } from '../src/channels/telegramPool.js';
import { CompositeTelegramProvisioner } from '../src/channels/composite.js';
import { TelegramManualProvisioner } from '../src/channels/telegramManual.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { MemSecrets, testWorld } from './helpers/testWorld.js';
import { queuesForTests } from '../src/util/queues.js';
import { clearBusy, isBusy, markBusy } from '../src/orchestrator/coordination/busy.js';
import { archiveAgent } from '../src/orchestrator/lifecycle/archive.js';
import { newBootForTests } from '../src/orchestrator/coordination/operations.js';
import { resumeOperations } from '../src/orchestrator/lifecycle/operationsResume.js';
import { runProvisionSteps } from '../src/orchestrator/provisioning/setup.js';
import { until } from './helpers/until.js';
import { quietOperations } from './helpers/quietOperations.js';
import { NO_OPS_DOOR } from '../src/ops/opsServer.js';

/**
 * Telegram's spare bots while Telegram is slow to answer: what a bot is
 * called, and what its chats are told, must come out in the order the bot
 * changed hands (deep audit 2026-11-23). A real pool on an in-memory
 * database; Telegram is a fake that keeps each bot's display name and every
 * message a bot sends, and can hold one call until a test lets it go.
 * Every token here is made up and shaped like none.
 */

const OWNER = 'user-owner';
const IDLE = TelegramPoolProvisioner.IDLE_NAME;
afterEach(() => { vi.restoreAllMocks(); });

const gate = () => {
  let open!: () => void;
  let entered!: () => void;
  const opened = new Promise<void>((r) => { open = r; });
  const reached = new Promise<void>((r) => { entered = r; });
  return { open, entered, opened, reached };
};

/** A moment for whatever is not held to run its course. */
const aMoment = () => new Promise((r) => setTimeout(r, 30));
/** The pool's clock (Date) and its waits (setTimeout) faked and standing still until the test moves them; real again when the test ends. */
const stillClock = () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  onTestFinished(() => { vi.useRealTimers(); });
};
/**
 * A lease's answer (the bot's handle, or the error's name), waited for while the faked clock stands still: a lease
 * that waits on its timer never answers, and this fails naming what it waited for (HB-1631).
 */
const answeredWithClockStill = async (lease: Promise<{ accountId: string }>, what = 'the lease') => {
  let answer: string | undefined;
  void lease.then((c) => { answer = c.accountId; }, (err: Error) => { answer = err.name; });
  return until(`${what}: an answer with the clock standing still (not after a wait)`, () => answer);
};

function world(poolOpts: { goodbyeWaitMs?: number } = {}, db = new Database(':memory:')) {
  const store = new Store(db); // memberships, and the pool's table
  const secrets = new MemSecrets();
  /** Each bot's display name, by token, as Telegram holds it. */
  const names = new Map<string, string>();
  /** Each bot's @handle, by token, for a token pasted by hand. */
  const users = new Map<string, string>();
  /** Every message a bot sent: [token, chat, text]. */
  const sent: Array<[string, string, string]> = [];
  /** One call held: the next `method` for `token` (to `chat`, when one is named) waits for the gate. */
  const holds: Array<{ method: string; token: string; chat?: string; g: ReturnType<typeof gate> }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const m = /\/bot([^/]+)\/(\w+)/.exec(String(input));
    const token = m?.[1] ?? '';
    const method = m?.[2] ?? '';
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    const held = holds.findIndex((h) => h.method === method && h.token === token && (h.chat === undefined || h.chat === String(body.chat_id)));
    if (held >= 0) {
      const [h] = holds.splice(held, 1);
      h!.g.entered();
      await h!.g.opened;
    }
    let result: unknown = true;
    if (method === 'getMe') result = { first_name: names.get(token) ?? 'Fresh Bot', ...(users.has(token) ? { username: users.get(token) } : {}) };
    if (method === 'getUpdates') result = [];
    if (method === 'setMyName') names.set(token, String(body.name));
    if (method === 'sendMessage') sent.push([token, String(body.chat_id), String(body.text)]);
    return new Response(JSON.stringify({ ok: true, result }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  const pool = new TelegramPoolProvisioner(db, secrets, { fetchImpl, renameBackoffMs: [], sleep: async () => {}, ...poolOpts });
  const hold = (method: string, token: string, chat?: string) => { const g = gate(); holds.push({ method, token, chat, g }); return g; };
  const agent = (id: string, name: string) => {
    store.insertAgent({
      id, ownerId: OWNER, name, slug: id, state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1', runtimeRef: `mock://${id}`,
      persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now',
    } as never);
  };
  store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
  store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'm', secretRef: 'ai/p1', createdAt: 'now' });
  /** The real routes over this pool, as the app calls them. */
  const routes = async () => {
    const { f, register, provider } = testWorld({ store, secrets });
    const channel = new CompositeTelegramProvisioner(pool, new TelegramManualProvisioner(secrets));
    await register({ channel, oauthFetch: fetchImpl });
    const inject = (method: string, url: string, payload?: unknown) =>
      f.inject({ method: method as never, url, headers: { 'x-hatchabot-owner': OWNER }, payload: payload as never });
    return { f, inject, channel, provider };
  };
  return { db, store, secrets, pool, names, users, sent, hold, agent, routes, fetchImpl };
}

describe('a refused Telegram park (HB-1807)', () => {
  it.each([false, true])('preserves the source and the previous spare credential (already parked: %s)', async existing => {
    const w = world();
    if (existing) await w.pool.addToPool('gardenbot', 'previous spare credential', OWNER);
    await w.secrets.put('telegram/bot/GardenBot', 'pasted credential');
    w.db.exec(`CREATE TEMP TRIGGER refuse_park BEFORE INSERT ON telegram_pool BEGIN SELECT RAISE(ABORT, 'refused insert'); END`);
    await expect(w.pool.addToPool('GardenBot', 'pasted credential', OWNER)).rejects.toThrow('refused insert');
    expect([...w.secrets.map.values()].sort()).toEqual(existing ? ['pasted credential', 'previous spare credential'] : ['pasted credential']);
    if (existing) expect(await w.secrets.get(w.pool.list()[0]!.secretRef)).toBe('previous spare credential');
    expect(w.secrets.map.get('telegram/bot/GardenBot')).toBe('pasted credential');
    expect(w.pool.owns('gardenbot')).toBe(existing);
  });

  it('a parked pasted credential and its channel share the committed version until detach finishes', async () => {
    const w = world();
    w.agent('a1', 'Garden Log');
    const source = 'telegram/bot/gardenbot';
    await w.secrets.put(source, 'previous credential');
    w.store.insertChannel({ id: 'garden-channel', agentId: 'a1', kind: 'telegram', accountId: 'GardenBot',
      secretRef: source, deepLink: 'x', createdAt: 'now' });
    for (const value of ['previous credential', 'replacement credential']) {
      const secretRef = w.store.getChannelForAgent('a1')!.secretRef;
      await expect(w.pool.addToPool('gardenbot', value, OWNER, { handoff: { agentId: 'a2', secretRef } })).rejects.toThrow(/live identity/);
      await expect(w.pool.addToPool('GardenBot', value, OWNER, { handoff: { agentId: 'a1', secretRef: 'stale-ref' } })).rejects.toThrow(/live identity/);
      await w.pool.addToPool('gardenbot', value, OWNER, { handoff: { agentId: 'a1', secretRef } });
      const ref = w.pool.list()[0]!.secretRef;
      expect(w.store.getChannelForAgent('a1')!.secretRef).toBe(ref);
      expect([...w.secrets.map]).toEqual([[ref, value]]);
    }
  });

  it('holds the write lock at the wearer check and rolls back the whole handoff if the channel update fails', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'telegram-handoff-'));
    const file = join(dir, 'pool.sqlite');
    const peer = new Database(file, { timeout: 0 });
    const lockResults: string[] = [];
    const db = new Database(file, { verbose(sql) {
      if (/\bFROM\s+channels c JOIN agents\b/i.test(String(sql))) {
        try { peer.transaction(() => {}).immediate(); lockResults.push('acquired'); }
        catch (err) { lockResults.push((err as { code: string }).code); }
      }
    } });
    try {
      const w = world({}, db);
      w.agent('a1', 'Garden Log');
      await w.pool.addToPool('gardenbot', 'previous credential', OWNER);
      const [previous] = w.pool.list();
      const row = { id: 'garden-channel', agentId: 'a1', kind: 'telegram' as const, accountId: 'GardenBot',
        secretRef: previous!.secretRef, deepLink: 'x', createdAt: 'now' };
      w.store.insertChannel(row);
      const before = w.store.getChannelForAgent('a1');
      lockResults.length = 0;
      db.exec(`CREATE TRIGGER refuse_handoff BEFORE UPDATE OF secret_ref ON channels
        BEGIN SELECT RAISE(ABORT, 'refused channel update'); END`);
      await expect(w.pool.addToPool('GardenBot', 'replacement credential', OWNER, { handoff: row }))
        .rejects.toThrow('refused channel update');
      expect(lockResults).toEqual(['SQLITE_BUSY']);
      expect(w.pool.list()).toEqual([previous]);
      expect(w.store.getChannelForAgent('a1')).toEqual(before);
      expect([...w.secrets.map]).toEqual([[row.secretRef, 'previous credential']]);
    } finally {
      db.close();
      peer.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([false, true])('rechecks ownership when a competing park commits first (leased: %s)', async leased => {
    const w = world();
    const token = '42:made-up-first';
    w.users.set(token, 'GardenBot');
    const { f } = await w.routes();
    const park = w.pool.addToPool.bind(w.pool);
    vi.spyOn(w.pool, 'addToPool').mockImplementationOnce(async (...args) => {
      await park('gardenbot', 'winning value', 'second-parker');
      if (leased) w.db.exec("UPDATE telegram_pool SET leased_to = 'pending-agent'");
      return park(...args);
    });
    try {
      const result = await f.inject({ method: 'POST', url: '/v1/pool', headers: { 'x-hatchabot-owner': 'first-parker' }, payload: { token } });
      expect(result.statusCode).toBe(409);
      expect(w.pool.list()[0]).toMatchObject({ ownerId: 'second-parker' });
      expect([...w.secrets.map.values()]).toEqual(['winning value']);
    } finally { await f.close(); }
  });

  it.each(['pantrybot', 'PantryBot'])('a direct park cannot replace a pending lease stored as %s', async spelling => {
    const w = world();
    await w.pool.addToPool('pantrybot', 'leased credential', OWNER);
    w.db.prepare('UPDATE telegram_pool SET username = ?').run(spelling);
    const naming = w.hold('getMe', 'leased credential');
    const lease = w.pool.provision({ agentId: 'a1', agentName: 'Meal Planner', slug: 'meal', ownerId: OWNER });
    await naming.reached;
    try {
      const before = w.pool.list();
      expect(before[0]?.leasedTo).toBe('a1');
      await expect( w.pool.addToPool('pantrybot', 'replacement credential', OWNER)).rejects.toThrow(/leased/);
      expect(w.pool.list()).toEqual(before);
      naming.open();
      expect(await w.secrets.get((await lease).secretRef)).toBe('leased credential');
    } finally { naming.open(); await lease; }
  });

  it('a failed pasted Add clears only its own submission while a newer one waits', async () => {
    const w = world();
    w.agent('a1', 'Garden');
    w.users.set('42:made-up-first', 'gardenbot');
    const { f, channel, inject } = await w.routes();
    vi.spyOn(channel, 'provision').mockImplementationOnce(async () => {
      await channel.submitToken('a1', 'new paste', 'pantrybot');
      throw new Error('credential write refused');
    });
    try {
      const answer = await inject('POST', '/v1/agents/a1/telegram', { token: '42:made-up-first' });
      expect(answer.statusCode).toBeGreaterThanOrEqual(400);
      expect(await channel.heldBot('a1', 'new paste')).toBe('pantrybot');
    } finally { await f.close(); }
  });

  it('a refused pasted Add leaves a paused setup its own credential', async () => {
    const w = world();
    w.agent('setup', 'Setup');
    w.db.prepare("UPDATE agents SET state = 'PROVISIONING', runtime_ref = NULL WHERE id = 'setup'").run();
    w.agent('add', 'Add');
    w.store.setAgentState('add', 'STOPPED');
    await w.secrets.put('ai/p1', 'made up');
    const token = '42:made-up-add';
    w.users.set(token, 'GardenBot');
    const { f, channel, inject } = await w.routes();
    await channel.manual.submitToken('setup', 'setup credential', 'GardenBot');
    const hold = gate();
    const provision = channel.manual.provision.bind(channel.manual);
    vi.spyOn(channel.manual, 'provision').mockImplementation(async req => {
      const found = await provision(req);
      if (req.agentId === 'setup') { hold.entered(); await hold.opened; }
      return found;
    });
    const setup = runProvisionSteps({ store: w.store, provider: new MockProvider(), channel, secrets: w.secrets, operations: quietOperations(w.store), opsDoor: NO_OPS_DOOR, sleep: async () => {} }, 'setup');
    try {
      await hold.reached;
      vi.spyOn(w.store, 'insertChannel').mockImplementationOnce(() => { throw new Error('refused Add'); });
      expect((await inject('POST', '/v1/agents/add/telegram', { token })).statusCode).toBe(500);
      expect([...w.secrets.map.values()]).not.toContain(token);
      expect([...w.secrets.map.values()]).toContain('setup credential');
      hold.open();
      expect((await setup).agent.state).toBe('RUNNING');
      expect(await w.secrets.get(w.store.getChannelForAgent('setup')!.secretRef)).toBe('setup credential');
    } finally { hold.open(); await setup; await f.close(); }
  });

  it('Settings parks a mixed-case handle after Add checked the pool and before its manual write', async () => {
    const w = world();
    w.agent('add', 'Add');
    w.store.setAgentState('add', 'STOPPED');
    const token = '42:made-up-park';
    w.users.set(token, 'GardenBot');
    const { f, channel, inject } = await w.routes();
    const hold = gate();
    const provision = channel.manual.provision.bind(channel.manual);
    vi.spyOn(channel.manual, 'provision').mockImplementation(async req => {
      hold.entered(); await hold.opened;
      return provision(req);
    });
    const add = Promise.resolve(inject('POST', '/v1/agents/add/telegram', { token }));
    try {
      await hold.reached;
      expect((await inject('POST', '/v1/pool', { token })).statusCode).toBe(201);
      hold.open();
      expect((await add).statusCode).toBe(409);
      expect([...w.secrets.map]).toEqual([[w.pool.list()[0]!.secretRef, token]]);
    } finally { hold.open(); await add; await f.close(); }
  });

  it('checks the Add claim after its last unlocked pool read', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'telegram-claim-'));
    const file = join(dir, 'rows'), db = new Database(file), other = new Database(file);
    const w = world({}, db);
    w.agent('add', 'Add'); w.store.setAgentState('add', 'STOPPED');
    const token = '42:made-up-add';
    w.users.set(token, 'GardenBot');
    const { f, inject } = await w.routes();
    const winner = 'telegram/bot/gardenbot';
    await w.secrets.put(winner, 'parked credential');
    const owns = w.pool.owns.bind(w.pool);
    vi.spyOn(w.pool, 'owns').mockImplementation(u => {
      const result = owns(u);
      if (!result && [...w.secrets.map.keys()].some(k => k.startsWith('telegram/bot/GardenBot/'))) {
        other.prepare('INSERT INTO telegram_pool (username, secret_ref, owner_id) VALUES (?, ?, ?)').run('gardenbot', winner, 'neighbour');
      }
      return result;
    });
    try {
      expect((await inject('POST', '/v1/agents/add/telegram', { token })).statusCode).toBe(409);
      expect(w.store.getChannelForAgent('add')).toBeUndefined();
      expect(w.pool.list()[0]).toMatchObject({ ownerId: 'neighbour', secretRef: winner });
      expect([...w.secrets.map]).toEqual([[winner, 'parked credential']]);
    } finally { await f.close(); db.close(); other.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('returns an imported pool key intact when Add is refused', async () => {
    const w = world();
    w.agent('add', 'Add'); w.store.setAgentState('add', 'STOPPED');
    const ref = 'channel/imported/telegram';
    await w.secrets.put(ref, 'pool credential');
    w.db.prepare('INSERT INTO telegram_pool (username, secret_ref, owner_id) VALUES (?, ?, ?)').run('gardenbot', ref, OWNER);
    const { f, inject } = await w.routes();
    try {
      vi.spyOn(w.store, 'insertChannel').mockImplementationOnce(() => { throw new Error('refused'); });
      expect((await inject('POST', '/v1/agents/add/telegram', {})).statusCode).toBe(500);
      expect(w.pool.list()[0]?.leasedTo).toBeUndefined();
      expect(await w.secrets.get(ref)).toBe('pool credential');
    } finally { await f.close(); }
  });

  it('checks a legacy house handle as well as the reference, including conflicting private owners', async () => {
    const w = world();
    w.agent('tenant', 'Garden');
    w.db.exec("UPDATE agents SET owner_id = 'tenant' WHERE id = 'tenant'");
    await w.pool.addToPool('gardenbot', 'pool value');
    const ref = 'channel/legacy/telegram';
    await w.secrets.put(ref, 'private value');
    w.store.insertChannel({ id: 'chan', agentId: 'tenant', kind: 'telegram', accountId: 'GardenBot', secretRef: ref, createdAt: 'now', deepLink: 'x' });
    const { f } = await w.routes();
    const reveal = () => f.inject({ method: 'GET', url: '/v1/agents/tenant/bot-token', headers: { 'x-hatchabot-owner': 'tenant' } });
    try {
      expect((await reveal()).statusCode).toBe(403);
      w.db.prepare("INSERT INTO telegram_pool (username, secret_ref, owner_id) VALUES ('anotherbot', ?, 'tenant')").run(ref);
      expect((await reveal()).statusCode).toBe(403);
    } finally { await f.close(); }
  });

  it('keeps a retired house credential under machine ownership and denies moved sources', async () => {
    const w = world();
    w.agent('tenant', 'Garden Log');
    w.db.exec("UPDATE agents SET owner_id = 'tenant' WHERE id = 'tenant'");
    await w.pool.addToPool('gardenbot', 'house credential');
    const ref = w.pool.list()[0]!.secretRef;
    w.store.insertChannel({ id: 'chan', agentId: 'tenant', kind: 'telegram', accountId: 'gardenbot', secretRef: ref, deepLink: 'x', createdAt: 'now' });
    w.db.exec("UPDATE telegram_pool SET leased_to = 'tenant'");
    await w.pool.removeFromPool('gardenbot', { leasedTo: 'tenant' });
    const { f, inject } = await w.routes();
    const reveal = () => f.inject({ method: 'GET', url: '/v1/agents/tenant/bot-token', headers: { 'x-hatchabot-owner': 'tenant' } });
    try {
      expect((await reveal()).statusCode).toBe(403);
      expect((await inject('GET', '/v1/bots/gardenbot/token')).json().token).toBe('house credential');
      w.db.exec("UPDATE agents SET migrated_to = 'Garden' WHERE id = 'tenant'");
      expect((await reveal()).statusCode).toBe(409);
      // If the move is undone, parking the bot again still returns it to the house.
      w.db.exec("UPDATE agents SET migrated_to = NULL WHERE id = 'tenant'");
      await w.pool.addToPool('gardenbot', 'house credential', 'tenant', { handoff: { agentId: 'tenant', secretRef: ref } });
      expect(w.pool.list()[0]?.ownerId).toBeUndefined();
      expect((await reveal()).statusCode).toBe(403);
    } finally { await f.close(); }
  });

  it('rechecks orphan inventory ownership when the vault answers', async () => {
    const w = world(), ref = 'telegram/bot/gardenbot';
    // The inventory enumerates local keys. Pause the route's vault read while
    // another feature claims the same legacy reference.
    await new LocalSecretStore(w.db, Buffer.alloc(32, 7)).put(ref, 'fixture value');
    await w.secrets.put(ref, 'fixture value');
    const { f, inject } = await w.routes();
    w.secrets.before = call => {
      if (call.op === 'get' && call.ref === ref) {
        w.db.prepare("INSERT INTO peers (id, owner_id, name, url, secret_ref, created_at) VALUES ('peer','neighbour','Garden','x',?,'now')").run(ref);
      }
    };
    try {
      const result = await inject('GET', '/v1/bots/gardenbot/token');
      expect(result.statusCode).toBe(409);
      expect(result.body).not.toContain('fixture value');
    } finally { await f.close(); }
  });

  it('refuses a reveal when the source moves during the credential read', async () => {
    const w = world();
    w.agent('garden', 'Garden Log');
    const ref = 'channel/garden/current';
    await w.secrets.put(ref, 'fixture paste');
    w.store.insertChannel({ id: 'chan', agentId: 'garden', kind: 'telegram', accountId: 'gardenbot', secretRef: ref, deepLink: 'x', createdAt: 'now' });
    const { f, inject } = await w.routes();
    w.secrets.before = call => {
      if (call.op === 'get' && call.ref === ref) w.store.setAgentMigratedTo('garden', 'Peer');
    };
    try {
      const result = await inject('GET', '/v1/agents/garden/bot-token');
      expect(result.statusCode).toBe(409);
      expect(result.body).not.toContain('fixture paste');
    } finally { await f.close(); }
  });

  it('removes exactly the authorized spelling and refuses a changed owner', async () => {
    const w = world();
    for (const [u, owner] of [['gardenbot', 'neighbour'], ['GardenBot', OWNER]] as const) {
      await w.secrets.put(u, owner);
      w.db.prepare('INSERT INTO telegram_pool (username, secret_ref, owner_id) VALUES (?, ?, ?)').run(u, u, owner);
    }
    const { f, inject } = await w.routes();
    try {
      expect((await inject('DELETE', '/v1/pool/GardenBot')).statusCode).toBe(200);
      expect([...w.secrets.map]).toEqual([['gardenbot', 'neighbour']]);
      const remove = w.pool.removeFromPool.bind(w.pool);
      vi.spyOn(w.pool, 'removeFromPool').mockImplementation((u, options) => {
        w.db.prepare("UPDATE telegram_pool SET owner_id = 'new-owner' WHERE username = ?").run(u);
        return remove(u, options);
      });
      expect((await inject('DELETE', '/v1/pool/gardenbot')).statusCode).toBe(409);
      expect(w.pool.list()[0]?.ownerId).toBe('new-owner');
      await w.secrets.put('updated-ref', 'new credential');
      vi.spyOn(w.pool, 'removeFromPool').mockImplementation((u, options) => {
        w.db.prepare('UPDATE telegram_pool SET secret_ref = ? WHERE username = ?').run('updated-ref', u);
        return remove(u, options);
      });
      expect((await inject('DELETE', '/v1/pool/gardenbot')).statusCode).toBe(409);
      expect(w.pool.list()[0]?.secretRef).toBe('updated-ref');
      expect(await w.secrets.get('updated-ref')).toBe('new credential');
    } finally { await f.close(); }
  });

  it.each(['insert refused', 'park refused'])('a pasted Add keeps its credential when the other Add is refused (%s)', async failure => {
    const w = world();
    for (const id of ['first', 'second']) {
      w.agent(id, id);
      w.store.setAgentState(id, 'STOPPED');
    }
    const token = '42:made-up-own-bot';
    w.users.set(token, 'GardenBot');
    const { f, channel, inject } = await w.routes();
    const first = gate(), second = gate();
    let secondRef: string | undefined;
    const provision = channel.provision.bind(channel);
    channel.provision = async req => {
      const found = await provision(req);
      const wait = req.agentId === 'first' ? first : second;
      if (wait === second) secondRef = found.secretRef;
      wait.entered();
      await wait.opened;
      return found;
    };
    const add = (id: string) => Promise.resolve(inject('POST', `/v1/agents/${id}/telegram`, { token }));
    const refused = add('first');
    await first.reached;
    const accepted = add('second');
    try {
      await until('second Add wrote its credential or is waiting for the handle', () => secondRef || queuesForTests().waiting > 0);
      if (failure === 'insert refused') vi.spyOn(w.store, 'insertChannel').mockImplementationOnce(() => { throw new Error('refused insert'); });
      else {
        w.store.setAgentState('first', 'ARCHIVED');
        vi.spyOn(w.pool, 'addToPool').mockRejectedValueOnce(new Error('refused park'));
      }
      first.open();
      expect((await refused).statusCode).toBe(failure === 'insert refused' ? 500 : 409);
      await second.reached;
      expect(w.store.getChannelForAgent('second')).toBeUndefined();
      expect(await w.secrets.get(secondRef!)).toBe(token);
      second.open();
      expect((await accepted).statusCode).toBe(202);
      expect(await w.secrets.get(w.store.getChannelForAgent('second')!.secretRef)).toBe(token);
    } finally { first.open(); second.open(); await Promise.all([refused, accepted]); await f.close(); }
  });

  it('a refused insert during give-back of a pasted mixed-case bot leaves no pool credential (HB-1807)', async () => {
    const w = world();
    w.agent('a1', 'Meal Planner');
    w.store.setAgentState('a1', 'STOPPED');
    w.store.setAgentWebOnly('a1', true);
    const token = '42:made-up-credential';
    w.users.set(token, 'GardenBot');
    w.db.exec(`CREATE TEMP TRIGGER refuse_park BEFORE INSERT ON telegram_pool BEGIN SELECT RAISE(ABORT, 'refused insert'); END`);
    const { f, channel, inject } = await w.routes();
    const provision = channel.provision.bind(channel);
    channel.provision = async req => {
      const bot = await provision(req);
      // A state change persisted while the platform answered.
      w.store.setAgentState('a1', 'ARCHIVED');
      return bot;
    };
    try {
      const reply = await inject('POST', '/v1/agents/a1/telegram', { token });
      expect(reply.statusCode, reply.body).toBe(409);
      expect(w.store.listEvents(['a1'], 50)).toContainEqual(expect.objectContaining({ event: 'channel.recycle_failed' }));
      expect(w.pool.list()).toEqual([]);
      expect([...w.secrets.map]).toEqual([]);
    } finally { await f.close(); }
  });
});

describe('a free bot\'s idle name queued while an agent takes it (HB-1035)', () => {
  /** A free bot still called after the agent it last served, its idle name due now. */
  const freeBotDueIdle = async () => {
    const w = world();
    await w.pool.addToPool('mealplannerbot', 'tok-meal', OWNER);
    w.names.set('tok-meal', 'Meal Planner');
    w.db.prepare(`UPDATE telegram_pool SET desired_name = ?, rename_after = ? WHERE username = ?`)
      .run(IDLE, new Date(Date.now() - 1000).toISOString(), 'mealplannerbot');
    return w;
  };

  it('the sweep waiting on Telegram\'s getMe does not rename the bot once an agent has taken it', async () => {
    const w = await freeBotDueIdle();
    const g = w.hold('getMe', 'tok-meal');
    const sweep = w.pool.retryPendingNames();
    await g.reached;
    const lease = w.pool.provision({ agentId: 'a2', agentName: 'Budget Tracker', slug: 'budget', ownerId: OWNER });
    await aMoment();
    g.open();
    await Promise.all([sweep, lease]);
    expect(w.names.get('tok-meal')).toBe('Budget Tracker');
    expect(w.pool.pendingName('mealplannerbot')).toBeUndefined();
  });

  it('a lease while the sweep\'s rename is on its way names the bot after it, not before', async () => {
    const w = await freeBotDueIdle();
    const g = w.hold('setMyName', 'tok-meal');
    const sweep = w.pool.retryPendingNames();
    await g.reached;
    const lease = w.pool.provision({ agentId: 'a2', agentName: 'Budget Tracker', slug: 'budget', ownerId: OWNER });
    await aMoment();
    g.open();
    await Promise.all([sweep, lease]);
    // The idle name landed first; the lease's came after it.
    expect(w.names.get('tok-meal')).toBe('Budget Tracker');
    expect(w.pool.pendingName('mealplannerbot')).toBeUndefined();
  });
});

describe('a farewell still going out when another agent takes the bot (HB-1048)', () => {
  /** What one chat was sent, in order. */
  const toChat = (w: ReturnType<typeof world>, chat: string) => w.sent.filter(([, c]) => c === chat).map(([, , text]) => text);

  it('a leased bot is not offered again until its farewell is out, so the new agent\'s notice comes after it', async () => {
    const w = world();
    w.agent('a1', 'Meal Planner');
    w.agent('a2', 'Budget Tracker');
    await w.pool.addToPool('mealplannerbot', 'tok-meal', OWNER);
    expect((await w.pool.provision({ agentId: 'a1', agentName: 'Meal Planner', slug: 'meal', ownerId: OWNER })).accountId).toBe('mealplannerbot');
    w.store.insertMembership({ id: 'm1', agentId: 'a1', userId: OWNER, role: 'owner', status: 'active', channelUserId: '9001' });
    const g = w.hold('sendMessage', 'tok-meal');
    const release = w.pool.release('mealplannerbot', { reason: 'archived', agentId: 'a1' });
    await g.reached;
    // Another agent asks for a spare while the farewell waits on Telegram:
    // it waits for the farewell (HB-1266), and is not leased the bot before it.
    const during = w.pool.provision({ agentId: 'a2', agentName: 'Budget Tracker', slug: 'budget', ownerId: OWNER });
    await aMoment();
    expect(w.pool.list()).toEqual([expect.objectContaining({ username: 'mealplannerbot', leasedTo: undefined })]);
    g.open();
    await release;
    // Once it is out, the bot is the waiting agent's, whose notice comes last.
    expect((await during).accountId).toBe('mealplannerbot');
    const texts = toChat(w, '9001');
    expect(texts).toHaveLength(2);
    expect(texts[0]).toMatch(/— archived —/);
    expect(texts[1]).toMatch(/this bot is now "Budget Tracker"/);
  });

  it('a bot parked a moment before its release (a pasted one) is held for its farewell too', async () => {
    const w = world();
    w.agent('a1', 'Meal Planner');
    w.agent('a2', 'Budget Tracker');
    // Delete parks a pasted bot in the pool just before it releases it.
    await w.pool.addToPool('pastedbot', 'tok-pasted', OWNER);
    w.store.insertMembership({ id: 'm1', agentId: 'a1', userId: OWNER, role: 'owner', status: 'active', channelUserId: '9002' });
    const g = w.hold('sendMessage', 'tok-pasted');
    const release = w.pool.release('pastedbot', { reason: 'deleted', agentId: 'a1' });
    await g.reached;
    const during = w.pool.provision({ agentId: 'a2', agentName: 'Budget Tracker', slug: 'budget', ownerId: OWNER });
    await aMoment();
    expect(w.pool.list()).toEqual([expect.objectContaining({ username: 'pastedbot', leasedTo: undefined })]);
    g.open();
    await release;
    expect((await during).accountId).toBe('pastedbot');
    expect(toChat(w, '9002')).toEqual([expect.stringMatching(/— end of this agent —/), expect.stringMatching(/this bot is now "Budget Tracker"/)]);
  });
});

describe('a spare asked for while its farewell goes out (HB-1266)', () => {
  /** A spare leased to a1, released with a farewell held on Telegram. */
  const sayingGoodbye = async (opts: { goodbyeWaitMs?: number } = {}) => {
    const w = world(opts);
    w.agent('a1', 'Meal Planner');
    w.agent('a2', 'Budget Tracker');
    await w.pool.addToPool('mealplannerbot', 'tok-meal', OWNER);
    await w.pool.provision({ agentId: 'a1', agentName: 'Meal Planner', slug: 'meal', ownerId: OWNER });
    w.store.insertMembership({ id: 'm1', agentId: 'a1', userId: OWNER, role: 'owner', status: 'active', channelUserId: '9001' });
    const g = w.hold('sendMessage', 'tok-meal');
    const release = w.pool.release('mealplannerbot', { reason: 'deleted', agentId: 'a1' });
    await g.reached;
    return { w, g, release };
  };

  it('is counted as a spare, and an attach then waits for it rather than ask for a token', async () => {
    const { w, g, release } = await sayingGoodbye();
    expect(w.pool.availableCount(OWNER)).toBe(1);
    w.store.setAgentState('a2', 'STOPPED');
    w.store.setAgentWebOnly('a2', true);
    w.store.insertMembership({ id: 'm2', agentId: 'a2', userId: OWNER, role: 'owner', status: 'active' });
    const { f, inject } = await w.routes();
    try {
      const attach = Promise.resolve(inject('POST', '/v1/agents/a2/telegram', {}));
      await aMoment();
      expect(w.store.getChannelForAgent('a2')).toBeUndefined();
      g.open();
      await release;
      const r = await attach;
      expect(r.statusCode, r.body).toBe(202);
      expect(r.json()).toMatchObject({ username: 'mealplannerbot' });
      expect(w.store.getChannelForAgent('a2')?.accountId).toBe('mealplannerbot');
      // The farewell went out before the new agent's notice.
      expect(w.sent.filter(([, c]) => c === '9001').map(([, , t]) => t)).toEqual([expect.stringMatching(/— end of this agent —/), expect.stringMatching(/this bot is now "Budget Tracker"/)]);
    } finally { await f.close(); }
  });

  it('waits for the row of the agent it left to go too: an attach during a detach gets the bot, not "already belongs to"', async () => {
    const { w, g, release } = await sayingGoodbye();
    // The agent it left still has its row, which the detach removes once the release is done.
    w.store.insertChannel({ id: 'c1', agentId: 'a1', kind: 'telegram', accountId: 'mealplannerbot', secretRef: w.pool.list().find(b => b.username === 'mealplannerbot')!.secretRef, deepLink: 'https://t.me/mealplannerbot', createdAt: 'now' });
    expect(w.pool.availableCount(OWNER)).toBe(1);
    w.store.setAgentState('a2', 'STOPPED');
    w.store.setAgentWebOnly('a2', true);
    w.store.insertMembership({ id: 'm2', agentId: 'a2', userId: OWNER, role: 'owner', status: 'active' });
    const { f, inject } = await w.routes();
    try {
      const attach = Promise.resolve(inject('POST', '/v1/agents/a2/telegram', {}));
      g.open();
      await release;
      await aMoment();
      expect(w.pool.list()[0]?.leasedTo).toBeUndefined();
      w.store.deleteChannelForAgent('a1');
      const r = await attach;
      expect(r.statusCode, r.body).toBe(202);
      expect(r.json()).toMatchObject({ username: 'mealplannerbot' });
    } finally { await f.close(); }
  });

  it('a bot whose row its caller never removed is waited for only as long as a lease waits, then is that agent\'s (HB-1263 review, round 3)', async () => {
    const w = world({ goodbyeWaitMs: 200 });
    w.agent('a1', 'Meal Planner');
    w.agent('a2', 'Budget Tracker');
    await w.pool.addToPool('mealplannerbot', 'tok-meal', OWNER);
    const a1Lease = await w.pool.provision({ agentId: 'a1', agentName: 'Meal Planner', slug: 'meal', ownerId: OWNER });
    w.store.insertChannel({ id: 'c1', agentId: 'a1', kind: 'telegram', accountId: 'mealplannerbot', secretRef: a1Lease.secretRef, deepLink: 'https://t.me/mealplannerbot', createdAt: 'now' });
    // The pool's clock and its waits are faked, and only the test moves them (HB-1631).
    stillClock();
    // Let go; its caller then failed before it removed the row.
    await w.pool.release('mealplannerbot', { reason: 'swapped', agentId: 'a1' });
    expect(w.pool.availableCount(OWNER)).toBe(1);
    vi.advanceTimersByTime(250); // past the 200 ms a lease waits for that row
    expect(w.pool.availableCount(OWNER)).toBe(0);
    // Not waited for: the lease answers while the clock stands still.
    expect(await answeredWithClockStill(w.pool.provision({ agentId: 'a2', agentName: 'Budget Tracker', slug: 'budget', ownerId: OWNER }))).toBe('PoolExhaustedError');
  });

  it('waits no longer than its bound: a farewell that does not end leaves the pool empty for that lease', async () => {
    const { w, g, release } = await sayingGoodbye({ goodbyeWaitMs: 40 });
    const during = await w.pool.provision({ agentId: 'a2', agentName: 'Budget Tracker', slug: 'budget', ownerId: OWNER })
      .then((c) => c.accountId, (err: Error) => err.name);
    expect(during).toBe('PoolExhaustedError');
    expect(w.pool.list()).toEqual([expect.objectContaining({ username: 'mealplannerbot', leasedTo: undefined })]);
    g.open();
    await release;
  });

  it('a spare added, given back or let go while it waits is taken then, not after the farewell (HB-1266 review)', async () => {
    for (const how of ['added', 'given back', 'let go'] as const) {
      const { w, g, release } = await sayingGoodbye({ goodbyeWaitMs: 1_000 });
      if (how !== 'added') {
        w.agent('a3', 'Garden Log');
        await w.pool.addToPool('gardenlogbot', 'tok-garden', OWNER);
        await w.pool.provision({ agentId: 'a3', agentName: 'Garden Log', slug: 'garden', ownerId: OWNER });
      }
      // The lease's wait is a faked timer the test never moves: taken at all, the spare was taken when it came,
      // not at the end of the farewell's second (HB-1631).
      stillClock();
      const timers = vi.getTimerCount();
      const lease = answeredWithClockStill(w.pool.provision({ agentId: 'a2', agentName: 'Budget Tracker', slug: 'budget', ownerId: OWNER }), how);
      await until(`${how}: the lease to wait for the bot saying goodbye`, () => vi.getTimerCount() > timers);
      if (how === 'added') await w.pool.addToPool('gardenlogbot', 'tok-garden', OWNER);
      else if (how === 'given back') w.pool.returnUnused('gardenlogbot', 'a3');
      else await w.pool.release('gardenlogbot', { reason: 'swapped', agentId: 'a3' });
      expect(await lease, how).toBe('gardenlogbot');
      vi.useRealTimers();
      g.open();
      await release;
    }
  });

  it('a spare that came in unannounced is found by the look at the end of the wait (HB-1266 review)', async () => {
    const { w, g, release } = await sayingGoodbye({ goodbyeWaitMs: 60 });
    const lease = w.pool.provision({ agentId: 'a2', agentName: 'Budget Tracker', slug: 'budget', ownerId: OWNER })
      .then((c) => c.accountId, (err: Error) => err.name);
    await w.secrets.put('telegram/bot/gardenlogbot', 'tok-garden');
    w.db.prepare(`INSERT INTO telegram_pool (username, secret_ref, owner_id) VALUES ('gardenlogbot', 'telegram/bot/gardenlogbot', ?)`).run(OWNER);
    expect(await lease).toBe('gardenlogbot');
    g.open();
    await release;
  });

  it('a bot it may not have (Change bot\'s own) is not waited for', async () => {
    const { w, g, release } = await sayingGoodbye();
    stillClock();
    const during = await answeredWithClockStill(w.pool.provision({ agentId: 'a2', agentName: 'Budget Tracker', slug: 'budget', ownerId: OWNER, exclude: ['mealplannerbot'] }));
    expect(during).toBe('PoolExhaustedError');
    vi.useRealTimers();
    g.open();
    await release;
  });
});

describe('two releases of one bot at once (HB-1265)', () => {
  it('the first to finish does not free the bot while the other\'s farewell is still out, and the idle name never lands on a lease', async () => {
    const w = world();
    w.agent('a1', 'Meal Planner');
    w.agent('a2', 'Budget Tracker');
    w.agent('a3', 'Garden Log');
    await w.pool.addToPool('mealplannerbot', 'tok-meal', OWNER);
    await w.pool.provision({ agentId: 'a1', agentName: 'Meal Planner', slug: 'meal', ownerId: OWNER });
    // Two agents' rows name the one bot, each with people of its own.
    w.store.insertMembership({ id: 'm1', agentId: 'a1', userId: OWNER, role: 'owner', status: 'active', channelUserId: '9001' });
    w.store.insertMembership({ id: 'm2', agentId: 'a2', userId: 'user-two', role: 'owner', status: 'active', channelUserId: '9002' });
    const g = w.hold('sendMessage', 'tok-meal');
    const first = w.pool.release('mealplannerbot', { reason: 'deleted', agentId: 'a1' });
    await g.reached;
    // The second release's farewell goes out at once and ends first.
    await w.pool.release('mealplannerbot', { reason: 'deleted', agentId: 'a2' });
    // The first farewell is still out: the bot is not leased yet; a lease waits.
    const during = w.pool.provision({ agentId: 'a3', agentName: 'Garden Log', slug: 'garden', ownerId: OWNER });
    await aMoment();
    expect(w.pool.list()).toEqual([expect.objectContaining({ username: 'mealplannerbot', leasedTo: undefined })]);
    g.open();
    await first;
    // Leased once both are out, and named for its agent: no idle name is queued over the lease.
    expect((await during).accountId).toBe('mealplannerbot');
    expect(w.pool.pendingName('mealplannerbot')).toBeUndefined();
    expect(w.names.get('tok-meal')).toBe('Garden Log');
    // Both farewells went out before the new agent's notice.
    expect(w.sent.map(([, , t]) => /— end of this agent —/.test(t) ? 'farewell' : /this bot is now/.test(t) ? 'notice' : t)).toEqual(['farewell', 'farewell', 'notice']);
  });

  it('the first farewell to end, while the other is still out, does not free the bot either (HB-1622 review)', async () => {
    const w = world();
    w.agent('a1', 'Meal Planner');
    w.agent('a2', 'Budget Tracker');
    w.agent('a3', 'Garden Log');
    await w.pool.addToPool('mealplannerbot', 'tok-meal', OWNER);
    await w.pool.provision({ agentId: 'a1', agentName: 'Meal Planner', slug: 'meal', ownerId: OWNER });
    w.store.insertMembership({ id: 'm1', agentId: 'a1', userId: OWNER, role: 'owner', status: 'active', channelUserId: '9001' });
    w.store.insertMembership({ id: 'm2', agentId: 'a2', userId: 'user-two', role: 'owner', status: 'active', channelUserId: '9002' });
    const toFirst = w.hold('sendMessage', 'tok-meal', '9001');
    const toSecond = w.hold('sendMessage', 'tok-meal', '9002');
    const first = w.pool.release('mealplannerbot', { reason: 'deleted', agentId: 'a1' });
    await toFirst.reached;
    const second = w.pool.release('mealplannerbot', { reason: 'deleted', agentId: 'a2' });
    await toSecond.reached;
    // The farewell that went out first ends first; the second is still out.
    toFirst.open();
    await first;
    const during = w.pool.provision({ agentId: 'a3', agentName: 'Garden Log', slug: 'garden', ownerId: OWNER });
    await aMoment();
    expect(w.pool.list()).toEqual([expect.objectContaining({ username: 'mealplannerbot', leasedTo: undefined })]);
    toSecond.open();
    await second;
    expect((await during).accountId).toBe('mealplannerbot');
    expect(w.sent.map(([, , t]) => /— end of this agent —/.test(t) ? 'farewell' : /this bot is now/.test(t) ? 'notice' : t)).toEqual(['farewell', 'farewell', 'notice']);
  });
});

describe('a restart while a farewell goes out (HB-1048 review)', () => {
  /** The next process: a new pool over the same database, nothing in memory, Telegram answering. */
  const restarted = (w: ReturnType<typeof world>) => {
    newBootForTests();
    const answer = (async () => new Response(JSON.stringify({ ok: true, result: true }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch;
    const pool = new TelegramPoolProvisioner(w.db, w.secrets, { fetchImpl: answer, renameBackoffMs: [], sleep: async () => {} });
    return { pool, channel: new CompositeTelegramProvisioner(pool, new TelegramManualProvisioner(w.secrets)) };
  };

  for (const kind of ['pool', 'pasted'] as const) {
    it(`an archive cut off in its farewell is finished, not undone (a ${kind} bot)`, async () => {
      const w = world();
      w.agent('a1', 'Meal Planner');
      w.store.insertMembership({ id: 'm1', agentId: 'a1', userId: OWNER, role: 'owner', status: 'active', channelUserId: '9001' });
      const [bot, token] = kind === 'pool' ? ['mealplannerbot', 'tok-meal'] : ['ownbot', 'tok-own'];
      if (kind === 'pool') {
        await w.pool.addToPool(bot, token, OWNER);
        await w.pool.provision({ agentId: 'a1', agentName: 'Meal Planner', slug: 'meal', ownerId: OWNER });
      } else {
        await w.secrets.put(`telegram/bot/${bot}`, token);
      }
      w.store.insertChannel({ id: 'c1', agentId: 'a1', kind: 'telegram', accountId: bot, secretRef: `telegram/bot/${bot}`, deepLink: `https://t.me/${bot}`, createdAt: 'now' });
      // A runtime that runs, so an archive undone would start it again.
      const provider = new MockProvider();
      const { runtimeRef } = await provider.provision({ agentId: 'a1', slug: 'a1', workspace: { files: {}, configPatch: { agentId: 'a1', authMode: 'api-key' } }, env: {} });
      await provider.start(runtimeRef);
      w.store.setAgentRuntimeRef('a1', runtimeRef);
      const channel = new CompositeTelegramProvisioner(w.pool, new TelegramManualProvisioner(w.secrets));
      const g = w.hold('sendMessage', token);
      void archiveAgent({ store: w.store, operations: quietOperations(w.store), secrets: w.secrets, provider, channel, log: () => {} }, 'a1').catch(() => {});
      await g.reached;
      // The process ends here, the farewell on its way. The next one finishes what it began.
      clearBusy('a1');
      const next = restarted(w);
      await resumeOperations({ afterStart: () => {}, store: w.store, operations: quietOperations(w.store), opsDoor: NO_OPS_DOOR, secrets: w.secrets, channel: next.channel, providerForHost: () => provider, sleep: async () => {} });
      expect(w.store.listOperations(['a1'])[0]).toMatchObject({ kind: 'archive', status: 'succeeded' });
      expect(w.store.getAgent('a1')?.state).toBe('ARCHIVED');
      expect(w.store.getChannelForAgent('a1')).toBeUndefined();
      // Free in the pool, for the next agent.
      expect(next.pool.list()).toEqual([expect.objectContaining({ username: bot, leasedTo: undefined })]);
      expect(next.pool.availableCount(OWNER)).toBe(1);
    });
  }

  it('a bot whose delete was cut off in its farewell is free after the restart, not held for the deleted agent', async () => {
    const w = world();
    w.agent('a1', 'Meal Planner');
    await w.pool.addToPool('mealplannerbot', 'tok-meal', OWNER);
    await w.pool.provision({ agentId: 'a1', agentName: 'Meal Planner', slug: 'meal', ownerId: OWNER });
    w.store.insertMembership({ id: 'm1', agentId: 'a1', userId: OWNER, role: 'owner', status: 'active', channelUserId: '9001' });
    const g = w.hold('sendMessage', 'tok-meal');
    void w.pool.release('mealplannerbot', { reason: 'deleted', agentId: 'a1' });
    await g.reached;
    const next = restarted(w);
    expect(next.pool.list()).toEqual([expect.objectContaining({ username: 'mealplannerbot', leasedTo: undefined })]);
    expect((await next.pool.provision({ agentId: 'a2', agentName: 'Budget Tracker', slug: 'budget', ownerId: OWNER })).accountId).toBe('mealplannerbot');
  });
});

describe('a release run again after a restart (HB-1267)', () => {
  /** What each chat was sent as a farewell, by chat. */
  const farewells = (w: ReturnType<typeof world>) => {
    const out: Record<string, number> = {};
    for (const [, chat, text] of w.sent) if (/^— (end of this agent|archived|moved off Telegram) —/.test(text)) out[chat] = (out[chat] ?? 0) + 1;
    return out;
  };
  /** The next process's pool over the same database, Telegram as the first one had it. */
  const nextPool = (w: ReturnType<typeof world>) => {
    newBootForTests();
    return new TelegramPoolProvisioner(w.db, w.secrets, { fetchImpl: w.fetchImpl, renameBackoffMs: [], sleep: async () => {} });
  };
  /** A spare leased to a1, whose two people are on Telegram. */
  const leased = async () => {
    const w = world();
    w.agent('a1', 'Meal Planner');
    await w.pool.addToPool('mealplannerbot', 'tok-meal', OWNER);
    await w.pool.provision({ agentId: 'a1', agentName: 'Meal Planner', slug: 'meal', ownerId: OWNER });
    w.store.insertMembership({ id: 'm1', agentId: 'a1', userId: OWNER, role: 'owner', status: 'active', channelUserId: '9001' });
    w.store.insertMembership({ id: 'm2', agentId: 'a1', userId: 'user-two', role: 'user', status: 'active', channelUserId: '9002' });
    return w;
  };

  it('Delete pressed again after a restart cut its farewell off tells only those it had not told', async () => {
    const w = await leased();
    w.store.insertChannel({ id: 'c1', agentId: 'a1', kind: 'telegram', accountId: 'mealplannerbot', secretRef: w.pool.list().find(b => b.username === 'mealplannerbot')!.secretRef, deepLink: 'https://t.me/mealplannerbot', createdAt: 'now' });
    const first = await w.routes();
    // The first is told; the process ends while the second's goodbye is on its way.
    const g = w.hold('sendMessage', 'tok-meal', '9002');
    void Promise.resolve(first.inject('DELETE', '/v1/agents/a1')).catch(() => {});
    await g.reached;
    expect(farewells(w)).toEqual({ '9001': 1 });
    expect(w.store.getChannelForAgent('a1')?.accountId).toBe('mealplannerbot');
    // The next process; the owner presses Delete again.
    const pool = nextPool(w);
    const { f, register } = testWorld({ db: w.db, secrets: w.secrets });
    await register({ channel: new CompositeTelegramProvisioner(pool, new TelegramManualProvisioner(w.secrets)), oauthFetch: w.fetchImpl });
    try {
      const again = await f.inject({ method: 'DELETE', url: '/v1/agents/a1', headers: { 'x-hatchabot-owner': OWNER } });
      expect(again.statusCode, again.body).toBe(200);
      expect(w.store.getAgent('a1')?.state).toBe('DELETED');
      expect(farewells(w)).toEqual({ '9001': 1, '9002': 1 });
      expect(pool.list()).toEqual([expect.objectContaining({ username: 'mealplannerbot', leasedTo: undefined })]);
    } finally { await f.close(); }
  });

  it('a release run again once its farewell was all out tells nobody again', async () => {
    const w = await leased();
    await w.pool.release('mealplannerbot', { reason: 'deleted', agentId: 'a1' });
    expect(farewells(w)).toEqual({ '9001': 1, '9002': 1 });
    await nextPool(w).release('mealplannerbot', { reason: 'deleted', agentId: 'a1' });
    expect(farewells(w)).toEqual({ '9001': 1, '9002': 1 });
  });

  it('another goodbye is its own: the same agent let go for another reason, or leased the bot again first, says goodbye again', async () => {
    const w = await leased();
    await w.pool.release('mealplannerbot', { reason: 'detached', agentId: 'a1' });
    // The detach was cut off before its row went; the agent is then deleted.
    await nextPool(w).release('mealplannerbot', { reason: 'deleted', agentId: 'a1' });
    expect(w.sent.filter(([, c]) => c === '9001').map(([, , t]) => t.split('\n')[0])).toEqual(['— moved off Telegram —', '— end of this agent —']);
    // Leased again by the same agent (a restore), then let go again: a farewell of its own.
    const w2 = await leased();
    await w2.pool.release('mealplannerbot', { reason: 'archived', agentId: 'a1' });
    await w2.pool.provision({ agentId: 'a1', agentName: 'Meal Planner', slug: 'meal', ownerId: OWNER });
    await w2.pool.release('mealplannerbot', { reason: 'archived', agentId: 'a1' });
    expect(farewells(w2)).toEqual({ '9001': 2, '9002': 2 });
  });
});

describe('a bot a restart left free in the pool while its agent\'s row still names it (HB-1263 review)', () => {
  /**
   * A detach cut off by a restart in its farewell: the pool let the bot go,
   * the agent's channel row still names it. Another agent and the Change
   * bot of a third then ran over the next process's pool.
   */
  const cutOff = async () => {
    const w = world();
    w.agent('a1', 'Meal Planner');
    w.agent('a2', 'Budget Tracker');
    w.agent('a3', 'Garden Log');
    await w.pool.addToPool('mealplannerbot', 'tok-meal', OWNER);
    const a1Lease = await w.pool.provision({ agentId: 'a1', agentName: 'Meal Planner', slug: 'meal', ownerId: OWNER });
    w.store.insertChannel({ id: 'c1', agentId: 'a1', kind: 'telegram', accountId: 'mealplannerbot', secretRef: a1Lease.secretRef, deepLink: 'https://t.me/mealplannerbot', createdAt: 'now' });
    w.store.insertMembership({ id: 'm1', agentId: 'a1', userId: OWNER, role: 'owner', status: 'active', channelUserId: '9001' });
    // The third agent on a spare of its own, with someone on it.
    await w.pool.addToPool('gardenlogbot', 'tok-garden', OWNER);
    const a3Lease = await w.pool.provision({ agentId: 'a3', agentName: 'Garden Log', slug: 'garden', ownerId: OWNER });
    w.store.insertChannel({ id: 'c3', agentId: 'a3', kind: 'telegram', accountId: 'gardenlogbot', secretRef: a3Lease.secretRef, deepLink: 'https://t.me/gardenlogbot', createdAt: 'now' });
    w.store.insertMembership({ id: 'm3', agentId: 'a3', userId: OWNER, role: 'owner', status: 'active', channelUserId: '9003' });
    // The second, web-only, adds Telegram.
    w.store.setAgentState('a2', 'STOPPED');
    w.store.setAgentWebOnly('a2', true);
    w.store.insertMembership({ id: 'm2', agentId: 'a2', userId: OWNER, role: 'owner', status: 'active' });
    // The detach: stopped, the bot let go, its goodbye on its way when the process ends.
    w.store.setAgentState('a1', 'STOPPED');
    const g = w.hold('sendMessage', 'tok-meal');
    void w.pool.release('mealplannerbot', { reason: 'detached', agentId: 'a1' });
    await g.reached;
    // The next process.
    newBootForTests();
    const pool = new TelegramPoolProvisioner(w.db, w.secrets, { fetchImpl: w.fetchImpl, renameBackoffMs: [], sleep: async () => {} });
    const { f, register } = testWorld({ db: w.db, secrets: w.secrets });
    await register({ channel: new CompositeTelegramProvisioner(pool, new TelegramManualProvisioner(w.secrets)), oauthFetch: w.fetchImpl });
    const inject = (method: string, url: string, payload?: unknown) => f.inject({ method: method as never, url, headers: { 'x-hatchabot-owner': OWNER }, payload: payload as never });
    const sentBefore = w.sent.length;
    /** a1's bot as it was: its name, nobody told anything, not leased, its token kept, no idle name queued. */
    const untouched = () => {
      expect(w.names.get('tok-meal')).toBe('Meal Planner');
      expect(w.sent.slice(sentBefore)).toEqual([]);
      expect(pool.list().find((b) => b.username === 'mealplannerbot')?.leasedTo).toBeUndefined();
      expect(pool.list().find((b) => b.username === 'gardenlogbot')?.leasedTo).toBe('a3');
      expect(w.secrets.map.get(a1Lease.secretRef)).toBe('tok-meal');
      expect(pool.pendingName('mealplannerbot')?.name).not.toBe(IDLE);
    };
    return { w, pool, f, inject, untouched };
  };

  it('another agent\'s attach is not given it: no spare, and nothing said or renamed on it', async () => {
    const { w, pool, f, inject, untouched } = await cutOff();
    try {
      expect(pool.availableCount(OWNER)).toBe(0);
      const r = await inject('POST', '/v1/agents/a2/telegram', {});
      expect(r.statusCode, r.body).toBe(409);
      expect(r.json()).toMatchObject({ needsToken: true });
      expect(w.store.getChannelForAgent('a2')).toBeUndefined();
      untouched();
      // Once its detach is run again (its row gone), it is a spare again, and taken.
      await pool.release('mealplannerbot', { reason: 'detached', agentId: 'a1' });
      w.store.deleteChannelForAgent('a1');
      const again = await inject('POST', '/v1/agents/a2/telegram', {});
      expect(again.statusCode, again.body).toBe(202);
      expect(again.json()).toMatchObject({ username: 'mealplannerbot' });
    } finally { await f.close(); }
  });

  it('a Change bot is not moved to it, and tells nobody "end of this agent"', async () => {
    const { w, f, inject, untouched } = await cutOff();
    try {
      const r = await inject('POST', '/v1/agents/a3/channel/swap');
      expect(r.statusCode, r.body).toBe(409);
      expect(r.json().error).toMatch(/No spare bot to move to/);
      expect(w.store.getChannelForAgent('a3')?.accountId).toBe('gardenlogbot');
      untouched();
    } finally { await f.close(); }
  });

  it('it is listed in use by its agent, not free, and Remove keeps its token', async () => {
    const { f, inject, untouched } = await cutOff();
    try {
      const roster = (await inject('GET', '/v1/pool')).json() as { availableBots: number; bots: Array<{ username: string; leasedTo?: string; leasedToName?: string }> };
      expect(roster.availableBots).toBe(0);
      expect(roster.bots.find((b) => b.username === 'mealplannerbot')).toMatchObject({ leasedTo: 'a1', leasedToName: 'Meal Planner' });
      const removed = await inject('DELETE', '/v1/pool/mealplannerbot');
      expect(removed.statusCode, removed.body).toBe(409);
      expect(removed.json().error).toMatch(/still connected to an agent/);
      const inventory = (await inject('GET', '/v1/bot-inventory')).json() as { bots: Array<{ username: string; where: string }> };
      expect(inventory.bots.find((b) => b.username === 'mealplannerbot')?.where).toBe('agent');
      untouched();
    } finally { await f.close(); }
  });

  it('a lease that finds the bot taken by a row meanwhile gives it back unused: no stray lease, no goodbye, no idle name on it', async () => {
    const w = world();
    w.agent('a3', 'Garden Log');
    w.agent('a2', 'Budget Tracker');
    w.agent('a4', 'Soccer Schedule');
    await w.pool.addToPool('gardenlogbot', 'tok-garden', OWNER);
    const a3Lease = await w.pool.provision({ agentId: 'a3', agentName: 'Garden Log', slug: 'garden', ownerId: OWNER });
    w.store.insertChannel({ id: 'c3', agentId: 'a3', kind: 'telegram', accountId: 'gardenlogbot', secretRef: a3Lease.secretRef, deepLink: 'https://t.me/gardenlogbot', createdAt: 'now' });
    w.store.insertMembership({ id: 'm3', agentId: 'a3', userId: OWNER, role: 'owner', status: 'active', channelUserId: '9003' });
    w.store.setAgentState('a2', 'STOPPED');
    w.store.setAgentWebOnly('a2', true);
    w.store.insertMembership({ id: 'm2', agentId: 'a2', userId: OWNER, role: 'owner', status: 'active', channelUserId: '9002' });
    await w.pool.addToPool('sparebot', 'tok-spare', OWNER);
    // Each lease of the spare: the fourth agent connects the same bot (its token pasted there) as it is leased.
    const lease = w.pool.provision.bind(w.pool);
    w.pool.provision = async (req) => {
      const c = await lease(req);
      if (!w.store.getChannelForAgent('a4')) w.store.insertChannel({ id: 'c4', agentId: 'a4', kind: 'telegram', accountId: c.accountId, secretRef: 'channel/a4/bot-token', deepLink: `https://t.me/${c.accountId}`, createdAt: 'now' });
      return c;
    };
    const { f, inject } = await w.routes();
    try {
      for (const [ask, people] of [[() => inject('POST', '/v1/agents/a3/channel/swap'), '9003'], [() => inject('POST', '/v1/agents/a2/telegram', {}), '9002']] as const) {
        const r = await ask();
        expect(r.statusCode, r.body).toBe(409);
        expect(r.json().error).toBe('@sparebot already belongs to "Soccer Schedule".');
        expect(w.pool.list().find((b) => b.username === 'sparebot')?.leasedTo).toBeUndefined();
        expect(w.sent.filter(([, c, t]) => c === people && /— end of this agent —/.test(t))).toEqual([]);
        expect(w.pool.pendingName('sparebot')?.name).not.toBe(IDLE);
        w.store.deleteChannelForAgent('a4');
      }
      expect(w.store.getChannelForAgent('a3')?.accountId).toBe('gardenlogbot');
      expect(w.pool.list().find((b) => b.username === 'gardenlogbot')?.leasedTo).toBe('a3');
    } finally { await f.close(); }
  });
});

describe('a bot found to be another agent\'s after it was leased (HB-1263 review, round 3)', () => {
  /** A spare, and a fourth agent that connects the same bot (its token pasted there) as it is leased. */
  const takenAsLeased = async () => {
    const w = world();
    w.store.insertAgent({
      id: 'a2', ownerId: OWNER, name: 'Budget Tracker', slug: 'a2', state: 'PROVISIONING', aiProfileId: 'p1', hostId: 'h1',
      persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now',
    } as never);
    w.agent('a4', 'Soccer Schedule');
    await w.pool.addToPool('sparebot', 'tok-spare', OWNER);
    const lease = w.pool.provision.bind(w.pool);
    w.pool.provision = async (req) => {
      const c = await lease(req);
      if (!w.store.getChannelForAgent('a4')) w.store.insertChannel({ id: 'c4', agentId: 'a4', kind: 'telegram', accountId: c.accountId, secretRef: 'channel/a4/bot-token', deepLink: `https://t.me/${c.accountId}`, createdAt: 'now' });
      return c;
    };
    return w;
  };

  it('a create that finds it so fails holding no lease: its Retry is not stuck on the same one', async () => {
    const w = await takenAsLeased();
    const channel = new CompositeTelegramProvisioner(w.pool, new TelegramManualProvisioner(w.secrets));
    const create = () => runProvisionSteps({ store: w.store, operations: quietOperations(w.store), opsDoor: NO_OPS_DOOR, secrets: w.secrets, provider: new MockProvider(), channel, sleep: async () => {}, log: () => {} }, 'a2');
    const failed = await create();
    expect(failed.agent.state).toBe('FAILED');
    expect(failed.agent.stateReason ?? '').toMatch(/already belongs to "Soccer Schedule"/);
    expect(w.pool.list().find((b) => b.username === 'sparebot')?.leasedTo).toBeUndefined();
    expect(w.store.getChannelForAgent('a2')).toBeUndefined();
    // Its Retry, the bot still the other agent's: not the same lease and the
    // same clash again, but no spare, so it asks for a token.
    const retried = await create();
    expect(retried.setupRequired).toBeDefined();
    expect(retried.agent.state).toBe('PROVISIONING');
    expect(w.pool.list().find((b) => b.username === 'sparebot')?.leasedTo).toBeUndefined();
  });

  it('a create that finds it another account\'s agent\'s says so without that agent\'s name (HB-1744 review)', async () => {
    const w = await takenAsLeased();
    w.store.rawDb().prepare(`UPDATE agents SET owner_id = 'user-other' WHERE id = 'a4'`).run();
    const channel = new CompositeTelegramProvisioner(w.pool, new TelegramManualProvisioner(w.secrets));
    const failed = await runProvisionSteps({ store: w.store, operations: quietOperations(w.store), opsDoor: NO_OPS_DOOR, secrets: w.secrets, provider: new MockProvider(), channel, sleep: async () => {}, log: () => {} }, 'a2');
    expect(failed.agent.state).toBe('FAILED');
    expect(failed.agent.stateReason ?? '').toMatch(/@sparebot already belongs to another agent on this machine\./);
    expect(failed.agent.stateReason ?? '').not.toMatch(/Soccer Schedule/);
  });

  it('Change bot preserves the current pasted token if both parking and the replacement insert fail', async () => {
    const w = world();
    w.agent('a1', 'Garden Log');
    w.store.setAgentState('a1', 'STOPPED');
    const secretRef = 'telegram/bot/ownbot';
    await w.secrets.put(secretRef, 'garden credential');
    w.store.insertChannel({ id: 'current', agentId: 'a1', kind: 'telegram', accountId: 'ownbot', secretRef, deepLink: 'x', createdAt: 'now' });
    await w.pool.addToPool('pantrybot', 'pantry credential', OWNER);
    w.db.exec("CREATE TRIGGER refuse_park BEFORE INSERT ON telegram_pool BEGIN SELECT RAISE(ABORT, 'refused park'); END");
    const { f, inject } = await w.routes();
    try {
      vi.spyOn(w.store, 'replaceChannelRow').mockImplementationOnce(() => { throw new Error('replacement refused'); });
      expect((await inject('POST', '/v1/agents/a1/channel/swap', {})).statusCode).toBe(500);
      expect(await w.secrets.get(w.store.getChannelForAgent('a1')!.secretRef)).toBe('garden credential');
      await w.pool.settleDeletedLeases();
      expect((await inject('POST', '/v1/agents/a1/channel/swap', {})).statusCode).toBe(200);
      expect(w.store.getChannelForAgent('a1')?.accountId).toBe('pantrybot');
      expect(w.secrets.map.has(secretRef)).toBe(false);
    } finally { await f.close(); }
  });

  it.each(['manual', 'lease', 'new reference', 'failed stop'])('Change bot refuses a lost %s claim under the replacement lock', async source => {
    const w = world();
    w.agent('a1', 'Garden Log');
    await w.pool.addToPool('gardenbot', 'old token', OWNER);
    const old = await w.pool.provision({ agentId: 'a1', agentName: 'Garden', slug: 'garden', ownerId: OWNER });
    w.store.insertChannel({ ...old, kind: 'telegram', id: 'old', agentId: 'a1', createdAt: 'now' });
    await w.pool.addToPool('pantrybot', 'spare token', OWNER);
    const { f, inject, channel, provider } = await w.routes();
    if (source === 'manual') await channel.manual.submitToken('a1', 'manual value', 'FreshBot');
    const provision = channel.provision.bind(channel);
    let competingRef: string | undefined;
    vi.spyOn(channel, 'provision').mockImplementation(async req => {
      const made = await provision(req);
      if (source === 'manual') {
        await w.pool.addToPool('FreshBot', 'neighbour value', 'neighbour');
        competingRef = w.pool.list().find(r => r.username === 'freshbot')!.secretRef;
      } else if (source === 'new reference') {
        competingRef = 'channel/replacement/telegram';
        await w.secrets.put(competingRef, 'neighbour value');
        w.db.prepare('UPDATE telegram_pool SET secret_ref = ? WHERE username = ?').run(competingRef, made.accountId);
      } else if (source === 'failed stop') {
        w.db.prepare('DELETE FROM telegram_pool WHERE username = ?').run(made.accountId);
        w.db.prepare("INSERT INTO peers (id, owner_id, name, url, secret_ref, created_at) VALUES ('p','other','Peer','x',?,'now')").run(made.secretRef);
        vi.spyOn(provider, 'stop').mockRejectedValue(new Error('offline'));
        vi.spyOn(provider, 'status').mockResolvedValue({ phase: 'running', healthy: true });
      } else {
        // The previously granted lease no longer exists.
        await w.pool.removeFromPool(made.accountId, { leasedTo: 'a1' });
      }
      return made;
    });
    try {
      const result = await inject('POST', '/v1/agents/a1/channel/swap');
      expect(result.statusCode, result.body).toBe(409);
      expect(w.store.getChannelForAgent('a1')?.id).toBe('old');
      expect(await w.secrets.get(old.secretRef)).toBe('old token');
      expect(w.pool.list().find(r => r.username === 'gardenbot')?.leasedTo).toBe('a1');
      if (source === 'new reference') expect(w.pool.list().find(r => r.username === 'pantrybot')?.leasedTo).toBe('a1');
      if (source === 'failed stop') {
        expect(result.json().error).toMatch(/would not stop/);
        expect(await w.secrets.get('telegram/bot/pantrybot')).toBe('spare token');
      }
      if (competingRef) expect(await w.secrets.get(competingRef)).toBe('neighbour value');
      expect([...w.secrets.map.values()]).not.toContain('manual value');
    } finally { await f.close(); }
  });

  it('a Change bot whose pasted token is another agent\'s bot leaves that agent\'s stored token alone', async () => {
    const w = world();
    w.agent('a4', 'Soccer Schedule');
    w.agent('a3', 'Garden Log');
    await w.pool.addToPool('sparebot', 'tok-spare', OWNER);
    await w.pool.addToPool('gardenlogbot', 'tok-garden', OWNER);
    const a3Lease = await w.pool.provision({ agentId: 'a3', agentName: 'Garden Log', slug: 'garden', ownerId: OWNER });
    w.store.insertChannel({ id: 'c3', agentId: 'a3', kind: 'telegram', accountId: 'gardenlogbot', secretRef: a3Lease.secretRef, deepLink: 'https://t.me/gardenlogbot', createdAt: 'now' });
    // The fourth agent is on a pasted bot of its own, its token stored under the bot's name.
    await w.secrets.put('telegram/bot/ownbot', 'tok-own');
    w.store.insertChannel({ id: 'c4', agentId: 'a4', kind: 'telegram', accountId: 'ownbot', secretRef: 'telegram/bot/ownbot', deepLink: 'https://t.me/ownbot', createdAt: 'now' });
    const { f, inject, channel } = await w.routes();
    try {
      // A token held for the third agent (pasted, and not taken), for that same bot: the Change bot's lease takes it.
      await channel.submitToken('a3', 'tok-own', 'ownbot');
      const r = await inject('POST', '/v1/agents/a3/channel/swap');
      expect(r.statusCode, r.body).toBe(409);
      expect(r.json().error).toBe('@ownbot already belongs to "Soccer Schedule".');
      expect(w.secrets.map.get('telegram/bot/ownbot')).toBe('tok-own');
      expect(w.store.getChannelForAgent('a3')?.accountId).toBe('gardenlogbot');
      expect(await channel.waitingFor('a3')).toBe(false);
    } finally { await f.close(); }
  });
});

describe('a restart after a Telegram lease and before its channel row (HB-1791)', () => {
  async function restarted(w: ReturnType<typeof world>, image: Buffer) {
    const db = new Database(image);
    onTestFinished(() => { db.close(); });
    const store = new Store(db);
    const log = vi.fn(), fetchImpl = vi.fn(w.fetchImpl);
    const pool = new TelegramPoolProvisioner(db, w.secrets, { fetchImpl, log });
    await pool.settleDeletedLeases();
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(pool.list().find(b => b.username === 'pantrybot')?.leasedTo).toBeUndefined();
    expect(log).toHaveBeenCalledWith('pool.unused_leases_returned', { count: 1 });
    expect(pool.priorChatIds('pantrybot')).toEqual(['501']);
    expect(pool.pendingName('pantrybot')?.name).toBe(IDLE);
    expect(pool.availableCount(OWNER)).toBe(1);
    log.mockClear();
    await pool.settleDeletedLeases();
    expect(log).not.toHaveBeenCalledWith('pool.unused_leases_returned', expect.anything());
    return { store, pool };
  }

  it.each([false, true])('Change bot interrupted before replacement returns the fresh lease only with no earlier export (earlier export: %s)', async exported => {
    const w = world();
    w.agent('a1', 'Meal Planner');
    w.store.setAgentState('a1', 'STOPPED');
    if (exported) {
      await w.pool.addToPool('pantrybot', 'pantry credential', OWNER);
      const first = await w.pool.provision({ agentId: 'a1', agentName: 'Meal Planner', slug: 'meal', ownerId: OWNER });
      w.store.insertChannel({ ...first, kind: 'telegram', id: 'first-channel', agentId: 'a1', createdAt: '2025-11-01' });
      w.store.setAgentExportedAt('a1', '2025-12-01T00:00:00.000Z');
      await w.pool.release('pantrybot', { reason: 'swapped', agentId: 'a1' });
      w.store.deleteChannelForAgent('a1');
    }
    await w.pool.addToPool('gardenbot', 'garden credential', OWNER);
    const old = await w.pool.provision({ agentId: 'a1', agentName: 'Meal Planner', slug: 'meal', ownerId: OWNER });
    w.store.insertChannel({ ...old, accountId: 'GardenBot', kind: 'telegram', id: 'c1', agentId: 'a1', createdAt: '2026-01-01T00:00:00.000Z' });
    if (exported) {
      // The earlier download contained PantryBot. The latest download contains GardenBot.
      w.store.setAgentExportedAt('a1', '2026-02-01T00:00:00.000Z');
    }
    if (!exported) await w.pool.addToPool('pantrybot', 'pantry credential', OWNER);
    w.db.prepare('UPDATE telegram_pool SET prior_chat_ids = ? WHERE username = ?').run('["501"]', 'pantrybot');
    const { f, channel, inject } = await w.routes();
    let beforeReplace: Buffer | undefined;
    const provision = channel.provision.bind(channel);
    channel.provision = async req => {
      const result = await provision(req);
      beforeReplace = w.db.serialize();
      return result;
    };
    try {
      const reply = await inject('POST', '/v1/agents/a1/channel/swap', {});
      expect(reply.statusCode, reply.body).toBe(200);
    } finally { await f.close(); }
    if (exported) {
      const db = new Database(beforeReplace!);
      try {
        const pool = new TelegramPoolProvisioner(db, w.secrets);
        await pool.settleDeletedLeases();
        expect(pool.list().map(b => b.leasedTo)).toEqual(['a1', 'a1']);
      } finally { db.close(); }
      return;
    }
    const { store, pool } = await restarted(w, beforeReplace!);
    expect(store.getChannelForAgent('a1')?.accountId).toBe('GardenBot');
    expect(pool.list().find(b => b.username === 'gardenbot')?.leasedTo).toBe('a1');
  });

  it.each(['timestamp', 'operation', 'cleared timestamp', 'pruned operation'])('keeps an interrupted Add after a web-only export (%s)', async evidence => {
    const w = world();
    w.agent('a1', 'Meal Planner');
    w.store.setAgentState('a1', 'STOPPED');
    w.store.setAgentWebOnly('a1', true);
    if (evidence.includes('timestamp')) {
      w.store.setAgentExportedAt('a1', '2026-01-01');
      if (evidence === 'cleared timestamp') w.store.setAgentExportedAt('a1', null);
    } else {
      w.db.exec(`INSERT INTO operations(id,kind,agent_id,status,params,updated_at,requested_at,boot_id)
        VALUES ('web-export','export','a1','succeeded','{}','2026-01-01','2026-01-01','old')`);
      if (evidence === 'pruned operation') w.db.exec("DELETE FROM operations WHERE id = 'web-export'");
    }
    await w.pool.addToPool('pantrybot', 'pantry credential', OWNER);
    await w.pool.provision({ agentId: 'a1', agentName: 'Meal Planner', slug: 'meal', ownerId: OWNER });
    const db = new Database(w.db.serialize());
    try {
      const pool = new TelegramPoolProvisioner(db, w.secrets);
      await pool.settleDeletedLeases();
      expect(pool.list()[0]?.leasedTo).toBe('a1');
    } finally { db.close(); }
  });

  it('Add interrupted after the old attach leased outside the lock and an archive completed with no Telegram row', async () => {
    const w = world();
    w.agent('a1', 'Meal Planner');
    w.store.setAgentState('a1', 'STOPPED');
    await w.pool.addToPool('pantrybot', 'pantry credential', OWNER);
    w.db.prepare('UPDATE telegram_pool SET prior_chat_ids = ? WHERE username = ?').run('["501"]', 'pantrybot');
    await w.pool.provision({ agentId: 'a1', agentName: 'Meal Planner', slug: 'meal', ownerId: OWNER });
    const { f, inject } = await w.routes();
    try {
      const reply = await inject('POST', '/v1/agents/a1/archive', {});
      expect(reply.statusCode, reply.body).toBe(200);
    } finally { await f.close(); }
    expect(w.pool.list()[0]?.leasedTo).toBe('a1');
    const { store, pool } = await restarted(w, w.db.serialize());
    expect(store.getAgent('a1')?.state).toBe('ARCHIVED');
    expect(store.getChannelForAgent('a1')).toBeUndefined();
    expect((await pool.provision({ agentId: 'next', agentName: 'Garden Log', slug: 'garden', ownerId: OWNER })).accountId).toBe('pantrybot');
  });
});

describe('two Telegram attaches of one agent at once (HB-1263)', () => {
  /** A web-only agent and one spare whose naming (getMe) Telegram holds. */
  const attaching = async () => {
    const w = world();
    w.agent('a1', 'Meal Planner');
    w.store.setAgentState('a1', 'STOPPED');
    w.store.setAgentWebOnly('a1', true);
    w.store.insertMembership({ id: 'm1', agentId: 'a1', userId: OWNER, role: 'owner', status: 'active' });
    await w.pool.addToPool('mealplannerbot', 'tok-meal', OWNER);
    return w;
  };

  it('holds the agent from its first pool lease through the channel insert (HB-1791)', async () => {
    const w = await attaching();
    const token = '42:made-up-own-bot';
    w.users.set(token, 'ownbot');
    const { f, inject } = await w.routes();
    const provision = w.pool.provision.bind(w.pool);
    let heldAtLease = false;
    w.pool.provision = req => { heldAtLease = isBusy(req.agentId); return provision(req); };
    const g = w.hold('getMe', 'tok-meal');
    const fromPool = Promise.resolve(inject('POST', '/v1/agents/a1/telegram', {}));
    try {
      await g.reached;
      expect(heldAtLease).toBe(true);
      expect(w.store.getChannelForAgent('a1')).toBeUndefined();
      expect(w.pool.list()[0]?.leasedTo).toBe('a1');
      const pasted = await inject('POST', '/v1/agents/a1/telegram', { token });
      expect(pasted.statusCode, pasted.body).toBe(409);
      const archive = await inject('POST', '/v1/agents/a1/archive', {});
      expect([archive.statusCode, archive.json().error]).toEqual([409, 'Another operation is already running on this agent.']);
      // Bulk actions reads the current channels and calls the individual detach routes.
      w.store.insertChannel({ id: 'attached-app', agentId: 'a1', kind: 'discord', accountId: 'garden-app',
        secretRef: 'channel/a1/discord', deepLink: 'x', createdAt: 'now' });
      const api = vi.fn(async (path: string, init?: { method: string }) => {
        const reply = await inject(init?.method ?? 'GET', path);
        const data = reply.json();
        if (reply.statusCode >= 400) throw Object.assign(new Error(data.error), { status: reply.statusCode, data });
        return data;
      });
      const detach = runInNewContext(readFileSync(new URL('../web/app/bulk.js', import.meta.url), 'utf8') + '\nfaDetachApps', {
        registerActions() {}, api, V2_CHAN_LABEL: { discord: 'Discord' }, reasonFor: (name: string, e: Error | string) => `${name}: ${e instanceof Error ? e.message : e}`,
      });
      const reasons: string[] = [];
      expect(await detach(w.store.getAgent('a1'), 'telegram', reasons)).toBe('skipped');
      expect(await detach(w.store.getAgent('a1'), 'all', reasons)).toBe('busy');
      expect(reasons.join(' ')).toContain('busy with another change');
      expect(api.mock.calls.filter(([, init]) => init?.method === 'DELETE').map(([path]) => path)).toEqual(['/v1/agents/a1/channels/discord']);
      expect(w.store.getChannelForAgent('a1', 'discord')?.id).toBe('attached-app');
      g.open();
      expect((await fromPool).statusCode).toBe(202);
      expect(w.store.getChannelForAgent('a1')?.accountId).toBe('mealplannerbot');
      expect(w.pool.list()[0]?.leasedTo).toBe('a1');
    } finally { g.open(); await fromPool; await f.close(); }
  });

  it('two adds from the pool contend for the reservation before a second lease is taken', async () => {
    const w = await attaching();
    const { f, inject } = await w.routes();
    const g = w.hold('getMe', 'tok-meal');
    const lease = vi.spyOn(w.pool, 'provision');
    const first = Promise.resolve(inject('POST', '/v1/agents/a1/telegram', {}));
    try {
      await g.reached;
      const second = await inject('POST', '/v1/agents/a1/telegram', {});
      expect(second.statusCode, second.body).toBe(409);
      expect(lease).toHaveBeenCalledTimes(1);
      expect(w.pool.list()[0]?.leasedTo).toBe('a1');
      g.open();
      expect((await first).statusCode).toBe(202);
      expect(w.store.getChannelForAgent('a1')?.accountId).toBe('mealplannerbot');
      expect(w.pool.list()[0]?.leasedTo).toBe('a1');
    } finally { g.open(); await first; await f.close(); }
  });
});

describe('adding a spare Telegram bot to an agent that becomes busy meanwhile (HB-1131)', () => {
  it('a busy agent takes no spare and can attach once the reservation is free', async () => {
    const w = world();
    w.agent('a1', 'Meal Planner');
    w.store.setAgentState('a1', 'STOPPED');
    w.store.setAgentWebOnly('a1', true);
    w.store.insertMembership({ id: 'm1', agentId: 'a1', userId: OWNER, role: 'owner', status: 'active' });
    await w.pool.addToPool('mealplannerbot', 'tok-meal', OWNER);
    const { f, inject } = await w.routes();
    try {
      const release = markBusy('a1');
      try {
        const r = await inject('POST', '/v1/agents/a1/telegram', {});
        expect(r.statusCode, r.body).toBe(409);
      } finally { release(); }
      expect(w.store.getChannelForAgent('a1')).toBeUndefined();
      expect(w.pool.list()).toEqual([expect.objectContaining({ username: 'mealplannerbot', leasedTo: undefined })]);
      expect(w.pool.availableCount(OWNER)).toBe(1);
      // Asked again once it is free, it gets the bot.
      const again = await inject('POST', '/v1/agents/a1/telegram', {});
      expect(again.statusCode, again.body).toBe(202);
      expect(w.store.getChannelForAgent('a1')?.accountId).toBe('mealplannerbot');
    } finally { await f.close(); }
  });

  for (const meanwhile of ['insert refused', 'archived'] as const) {
    it(`a spare given back (the agent ${meanwhile} meanwhile) keeps the chats it had, for the next lease to tell (HB-1131 review)`, async () => {
      const w = world();
      w.agent('a1', 'Meal Planner');
      w.agent('a2', 'Budget Tracker');
      w.store.setAgentState('a1', 'STOPPED');
      w.store.setAgentWebOnly('a1', true);
      // The refused agent's people, who never talked to this bot.
      w.store.insertMembership({ id: 'm1', agentId: 'a1', userId: OWNER, role: 'owner', status: 'active', channelUserId: '9001' });
      await w.pool.addToPool('mealplannerbot', 'tok-meal', OWNER);
      // Whom the bot served before.
      w.db.prepare(`UPDATE telegram_pool SET prior_chat_ids = ? WHERE username = ?`).run(JSON.stringify(['501']), 'mealplannerbot');
      const { f, inject } = await w.routes();
      try {
        const g = w.hold('getMe', 'tok-meal');
        const attach = Promise.resolve(inject('POST', '/v1/agents/a1/telegram', {}));
        await g.reached;
        if (meanwhile === 'insert refused') vi.spyOn(w.store, 'insertChannel').mockImplementationOnce(() => { throw new Error('refused insert'); });
        else w.store.setAgentState('a1', 'ARCHIVED');
        g.open();
        const r = await attach;
        expect(r.statusCode, r.body).toBe(meanwhile === 'archived' ? 409 : 500);
      } finally { await f.close(); }
      expect(w.pool.list()).toEqual([expect.objectContaining({ username: 'mealplannerbot', leasedTo: undefined })]);
      expect(w.pool.priorChatIds('mealplannerbot')).toEqual(['501']);
      // The lease named it for the refused agent: the idle name is queued again.
      expect(w.pool.pendingName('mealplannerbot')?.name).toBe(IDLE);
      // The next agent's notice goes to the bot's own chats, not the refused agent's people.
      const before = w.sent.length;
      await w.pool.provision({ agentId: 'a2', agentName: 'Budget Tracker', slug: 'budget', ownerId: OWNER });
      const told = w.sent.slice(before).filter(([, , text]) => /this bot is now "Budget Tracker"/.test(text)).map(([, chat]) => chat);
      expect(told).toEqual(['501']);
    });
  }

  it('a pasted token refused as busy stays its owner\'s bot: not made a spare, not renamed, and pasting it again works (HB-1131 review)', async () => {
    const w = world();
    w.agent('a1', 'Meal Planner');
    w.store.setAgentState('a1', 'STOPPED');
    w.store.setAgentWebOnly('a1', true);
    w.store.insertMembership({ id: 'm1', agentId: 'a1', userId: OWNER, role: 'owner', status: 'active' });
    const token = '42:made-up-own-bot';
    w.users.set(token, 'ownbot');
    w.names.set(token, 'My Own Bot');
    // The token box's check asks the Telegram the routes are handed (HB-1447): the fake, never the global fetch.
    const { f, inject } = await w.routes();
    try {
      // The token is checked with Telegram; another change takes the agent meanwhile.
      const g = w.hold('getMe', token);
      const attach = Promise.resolve(inject('POST', '/v1/agents/a1/telegram', { token }));
      await g.reached;
      markBusy('a1');
      try {
        g.open();
        const r = await attach;
        expect(r.statusCode, r.body).toBe(409);
      } finally { clearBusy('a1'); }
      expect(w.store.getChannelForAgent('a1')).toBeUndefined();
      // Not a spare, no idle name queued for it, and this machine keeps no copy of its token.
      expect(w.pool.list()).toEqual([]);
      expect(w.pool.pendingName('ownbot')).toBeUndefined();
      expect(w.secrets.map.has('telegram/bot/ownbot')).toBe(false);
      // Pasted again, it is taken, and its name is its owner's still.
      const again = await inject('POST', '/v1/agents/a1/telegram', { token });
      expect(again.statusCode, again.body).toBe(202);
      expect(w.store.getChannelForAgent('a1')?.accountId).toBe('ownbot');
      expect(w.names.get(token)).toBe('My Own Bot');
    } finally { await f.close(); }
  });
});

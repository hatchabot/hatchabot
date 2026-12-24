import { LocalSecretStore } from '../src/secrets/localSecretStore.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { eventLabel } from '../src/orchestrator/health/eventLabels.js';
import { DOCKER_HOLD } from '../src/orchestrator/coordination/dockerHold.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { Store } from '../src/store/store.js';
import { MemSecrets, testWorld } from './helpers/testWorld.js';
import { TelegramPoolProvisioner } from '../src/channels/telegramPool.js';
import { ChannelSetupRequired } from '../src/channels/channel.js';
import { ConnectorError, type ChannelConnector } from '../src/channels/connector.js';
import { slackConnector } from '../src/channels/slack.js';
import { discordConnector } from '../src/channels/discord.js';
import { clearBusy, isBusy, markBusy } from '../src/orchestrator/coordination/busy.js';
import { _resetLoginThrottle } from '../src/api/signIn/auth.js';
import { AGENT_GONE, OPS_ALONE, TOKEN_CHECK_THROTTLED } from '../src/api/routeContext.js';
import { OPS_ALONE as PAIRING_OPS_ALONE } from '../src/orchestrator/channels/pairingChanges.js';
import { AGENT_GONE as SERVICE_GONE, TOKEN_CHECK_THROTTLED as SERVICE_THROTTLED } from '../src/orchestrator/channels/botChanges.js';
import { rmSync } from 'node:fs';
import { deferred, dirs, closers, world } from './helpers/agentRoutesWorld.js';

/**
 * The bot changes of an agent's chat apps, pinned from the outside (HB-1621):
 * adding, swapping and removing a Telegram bot, and adding, swapping,
 * re-pointing and removing a Slack or Discord app; the spare pools (a bot
 * parked, re-checked and removed, Telegram's and the Slack and Discord ones);
 * a channel asked about again; the caller's Discord forgotten by every agent;
 * a knock let in; and whether anyone may knock. Each refusal in its order
 * with its status and words, each answer whole, the timeline lines each
 * writes, and the order of the steps that touch the bot (the farewell, the
 * stop, the pool, the release). The same tests hold whether the steps run in
 * the route handler or in the channels and members services.
 */

/**
 * The world changing between a change's last check and its reservation. A
 * change asks isBusy last, then takes the reservation with nothing awaited
 * between, so another request cannot land there; a test that holds the
 * re-checks made once the reservation is held puts its change in that gap:
 * `meanwhile.set(agentId, fn)` runs fn once, the next time isBusy is asked
 * about that agent, which answers as it would have before fn.
 */
const meanwhile = vi.hoisted(() => new Map<string, () => void>());
vi.mock('../src/orchestrator/coordination/busy.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/orchestrator/coordination/busy.js')>();
  return {
    ...real,
    isBusy: (agentId: string) => {
      const was = real.isBusy(agentId);
      const fn = meanwhile.get(agentId);
      if (fn) { meanwhile.delete(agentId); fn(); }
      return was;
    },
  };
});

const OWNER = 'user-owner';
const H = { 'x-hatchabot-owner': OWNER };
const BUSY = 'It is busy with another change — try again in a moment.';
/** What the agent's reservation answers when another change holds it (reservations.ts). */
const TAKEN = 'Another operation is already running on this agent.';

const held: string[] = [];
afterEach(() => { for (const id of held.splice(0)) clearBusy(id); meanwhile.clear(); });

/** An archive of a running agent, held while it saves the conversation first (the checkpoint turn, before it takes the reservation). */
async function archiveHeld(w: { provider: MockProvider; inject: (m: string, u: string, p?: unknown) => Promise<{ statusCode: number }> }, id: string) {
  let enter!: () => void;
  const entered = new Promise<void>((r) => { enter = r; });
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const exec = w.provider.exec.bind(w.provider);
  w.provider.exec = (async (ref: string, argv: string[], opts?: { timeoutMs?: number }) => {
    if (argv[0] === 'agent') { enter(); await gate; }
    return exec(ref, argv, opts);
  }) as never;
  const archived = Promise.resolve(w.inject('POST', `/v1/agents/${id}/archive`, { checkpoint: true }));
  await entered;
  return { done: async () => { release(); return archived; } };
}

let n = 0;
/** One agent of the owner's, its timeline and the steps its changes took, in order. */
function base(o: { running?: boolean; name?: string } = {}) {
  const log: string[] = [];
  // A secret's deletion is a step in the log, before it happens.
  const deletions = new MemSecrets({ before: ({ op, ref }) => { if (op === 'delete') log.push(`secrets.delete ${ref}`); } });
  const { store, provider, secrets, f, register } = testWorld({ secrets: deletions });
  store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' } as never);
  store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'm', secretRef: 'ai/p1', createdAt: 'now' } as never);
  const origStop = provider.stop.bind(provider);
  provider.stop = async (ref: string) => { log.push('stop'); return origStop(ref); };
  const origExec = provider.exec.bind(provider);
  provider.exec = (async (ref: string, argv: string[], opts?: { timeoutMs?: number }) => {
    if (argv[0] === 'message') log.push(`announce ${argv[argv.indexOf('--target') + 1]}: ${argv[argv.indexOf('-m') + 1]}`);
    return origExec(ref, argv, opts);
  }) as never;
  const add = async (over: Record<string, unknown> = {}) => {
    // Zero-padded, so ids sort as they were made: one test more or less before another no longer reorders an answer that lists agents by id.
    const id = `cc-${String(++n).padStart(4, '0')}`;
    const running = over.state === undefined ? !!o.running : over.state === 'RUNNING';
    const { runtimeRef } = await provider.provision({ agentId: id, slug: id, workspace: { files: {}, configPatch: { agentId: id, authMode: 'api-key' } }, env: {} });
    if (running) await provider.start(runtimeRef);
    store.insertAgent({
      id, ownerId: OWNER, name: o.name ?? 'Garden Helper', slug: id, state: running ? 'RUNNING' : 'STOPPED', aiProfileId: 'p1', hostId: 'h1',
      runtimeRef, persona: '', sharedMemory: false, webOnly: true, createdAt: 'now', updatedAt: 'now', ...over,
    } as never);
    store.insertMembership({ id: `m-${id}`, agentId: id, userId: String(over.ownerId ?? OWNER), role: 'owner', status: 'active' } as never);
    return id;
  };
  /** The channel and member lines of an agent's timeline, oldest first. */
  const events = (id: string) => store.listEvents([id], 500)
    .filter((e) => /^(channel|members)\./.test(e.event)).reverse().map((e) => [e.event, e.detail ?? {}]);
  /** A long operation held for the owner's choice: what operationRefuses answers. */
  const holdOperation = (id: string) => {
    store.insertOperation({ id: `op-${id}`, agentId: id, hostId: 'h1', kind: 'move-host', params: {}, requestedAt: new Date().toISOString(), status: 'held', outcome: 'The move stopped half-way.', bootId: 'boot-0', finishedAt: null, updatedAt: new Date().toISOString() });
    return { error: 'The move stopped half-way. Choose what to do on its page first (Alerts).', operation: `op-${id}` };
  };
  const busy = (id: string) => { held.push(id); return markBusy(id, 'channel-attach'); };
  return { store, provider, log, secrets, add, events, holdOperation, busy, f, register };
}

// ---- Telegram -----------------------------------------------------------------

async function telegram(o: { running?: boolean } = {}) {
  const w = base(o);
  const db = w.store.rawDb();
  new TelegramPoolProvisioner(db, w.secrets);
  const hooks = {
    spare: 2,
    owns: (u: string) => u.startsWith('pool'),
    provision: async (_req: Record<string, unknown>): Promise<{ accountId: string; secretRef: string; deepLink: string }> =>
      ({ accountId: 'poolbot1', secretRef: 'pool/poolbot1', deepLink: 'https://t.me/poolbot1' }),
    getMe: (_token: string): { status: number; body: unknown } | Promise<{ status: number; body: unknown }> => ({ status: 200, body: { ok: true, result: { username: 'pastedbot' } } }),
  };
  const pool: Record<string, unknown> = {
    owns: (u: string) => hooks.owns(u),
    ownerOf: (u: string) => (hooks.owns(u) ? OWNER : undefined),
    availableCount: () => hooks.spare,
    addToPool: async (u: string, t: string, owner?: string | null) => { w.log.push(`addToPool ${u} ${t} ${owner}`); },
    returnUnused: (u: string, agentId: string) => { w.log.push(`returnUnused ${u} ${agentId === undefined ? '' : 'agent'}`); },
    pendingName: () => undefined,
  };
  const channel = {
    kind: 'telegram' as const,
    pool,
    provision: async (req: Record<string, unknown>) => {
      w.log.push(`provision${req.skipPool ? ' skipPool' : ''}${req.exclude ? ` exclude=${String(req.exclude)}` : ''}`);
      return hooks.provision(req);
    },
    release: async (u: string, opts?: { reason?: string }) => { w.log.push(`release ${u} ${opts?.reason}`); },
    submitToken: async (_a: string, _t: string, u: string) => { w.log.push(`submitToken ${u}`); return { username: u, submission: 'this-paste' }; },
    consumeSubmission: async (_id: string, submission: string) => { w.log.push('consume ' + submission); },
    discardPending: async () => { w.log.push('discardPending'); },
    syncDisplayName: async (u: string, name: string) => { w.log.push(`syncDisplayName ${u} ${name}`); },
  };
  const oauthFetch = async (url: string) => {
    const token = /\/bot([^/]+)\/getMe/.exec(url)?.[1] ?? '';
    const a = await hooks.getMe(token);
    return new Response(JSON.stringify(a.body), { status: a.status });
  };
  const { f, register } = w;
  await register({ channel: channel as never, oauthFetch: oauthFetch as never });
  const inject = (method: string, url: string, payload?: unknown, headers: Record<string, string> = H) =>
    f.inject({ method: method as never, url, headers, payload: payload as never });
  /** A Telegram bot on the agent: a pool bot (`poolold`) unless named otherwise. */
  const withBot = async (id: string, accountId = 'poolold') => {
    const secretRef = accountId.startsWith('pool') ? `pool/${accountId}` : `channel/${id}/bot-token`;
    if (accountId.startsWith('pool')) {
      db.prepare('INSERT INTO telegram_pool (username, secret_ref, leased_to) VALUES (?, ?, ?)').run(accountId, secretRef, id);
    }
    await w.secrets.put(secretRef, '11:old-made-up');
    w.store.insertChannel({ id: `c-${id}`, agentId: id, kind: 'telegram', accountId, secretRef, deepLink: `https://t.me/${accountId}`, createdAt: 'now' } as never);
    w.store.setAgentWebOnly(id, false);
    return secretRef;
  };
  return { ...w, f, inject, hooks, pool, channel, withBot };
}

it('bot-name sync refuses an unknown kind before renaming and defaults an omitted kind to Telegram', async () => {
  const w = await telegram();
  const id = await w.add();
  await w.withBot(id);
  const url = `/v1/agents/${id}/bot-name/sync`;
  for (const kind of ['slakc', '', null]) {
    const refused = await w.inject('POST', url, { kind });
    expect(refused.statusCode, JSON.stringify(kind)).toBe(400);
    expect(refused.json().error).toMatch(/telegram, discord or slack/);
    expect(w.log).toEqual([]);
  }
  const synced = await w.inject('POST', url, {});
  expect(synced.json()).toEqual({ ok: true, name: 'Garden Helper' });
  expect(w.log).toEqual(['syncDisplayName poolold Garden Helper']);
});

describe('POST /v1/agents/:id/telegram: adding a bot', () => {
  it('refuses, in this order: not theirs, a bot already, not settled, an operation on disk, busy', async () => {
    const w = await telegram();
    const id = await w.add();
    expect((await w.inject('POST', `/v1/agents/${id}/telegram`, {}, { 'x-hatchabot-owner': 'user-stranger' })).json()).toEqual({ error: 'Not found' });
    const op = w.holdOperation(id);
    w.busy(id);
    const settling = await w.add({ state: 'CREATING' });
    w.holdOperation(settling);
    const r1 = await w.inject('POST', `/v1/agents/${settling}/telegram`, {});
    expect([r1.statusCode, r1.json()]).toEqual([409, { error: 'Wait until it is running (it is creating).' }]);
    await w.withBot(id);
    const r2 = await w.inject('POST', `/v1/agents/${id}/telegram`, {});
    expect([r2.statusCode, r2.json()]).toEqual([409, { error: 'It already has a Telegram bot.' }]);
    w.store.deleteChannelForAgent(id);
    const r3 = await w.inject('POST', `/v1/agents/${id}/telegram`, {});
    expect([r3.statusCode, r3.json()]).toEqual([409, op]);
    w.store['db'].prepare(`DELETE FROM operations`).run();
    const r4 = await w.inject('POST', `/v1/agents/${id}/telegram`, { token: 'not a token' });
    expect([r4.statusCode, r4.json()]).toEqual([409, { error: BUSY }]);
    expect(w.log).toEqual([]);
  });

  it('keeps the words and id from the same operation read under the attach reservation', async () => {
    const w = await telegram();
    const id = await w.add();
    const expected = w.holdOperation(id);
    const first = w.store.activeOperationFor(id);
    vi.spyOn(w.store, 'activeOperationFor').mockReturnValueOnce(undefined) // preflight
      .mockReturnValueOnce(first).mockReturnValue(undefined);
    const r = await w.inject('POST', `/v1/agents/${id}/telegram`, {});
    expect([r.statusCode, r.json()]).toEqual([409, expected]);
  });

  it.each(['verification', 'provisioning'] as const)('refuses a pasted attach after adoption during %s', async stage => {
    const w = await telegram();
    const id = await w.add();
    const pause = deferred(), resume = deferred();
    const wait = async () => { pause.resolve(); await resume.promise; };
    w.hooks.getMe = async () => {
      if (stage === 'verification') await wait();
      return { status: 200, body: { ok: true, result: { username: 'pastedbot' } } };
    };
    w.hooks.provision = async () => {
      if (stage === 'provisioning') await wait();
      return { accountId: 'pastedbot', secretRef: 'channel/fixture', deepLink: 'https://t.me/pastedbot' };
    };
    const add = Promise.resolve(w.inject('POST', `/v1/agents/${id}/telegram`, { token: '42:made-up-token' }));
    await pause.promise;
    const operationRead = vi.spyOn(w.store, 'activeOperationFor');
    try {
      // Exercise the independent delivery check even with admission already held.
      w.store.rawDb().prepare('UPDATE agents SET owner_id = ? WHERE id = ?').run('user-garden', id);
      expect(w.store.getAgent(id)?.ownerId).toBe('user-garden');
      if (stage === 'verification') w.holdOperation(id);
    } finally { resume.resolve(); }
    const r = await add;
    expect([r.statusCode, r.json()]).toEqual([404, { error: 'Not found' }]);
    expect(w.store.getChannelForAgent(id)).toBeUndefined();
    expect(operationRead).not.toHaveBeenCalled();
    expect(w.log).toEqual(stage === 'verification' ? [] : ['submitToken pastedbot', 'provision skipPool', 'release pastedbot swapped', 'secrets.delete channel/fixture']);
  });

  it('refuses Add while Archive checkpoints, before taking a lease', async () => {
    const w = await telegram({ running: true });
    const id = await w.add();
    const archive = await archiveHeld(w, id);
    try {
      const add = await w.inject('POST', `/v1/agents/${id}/telegram`, {});
      expect([add.statusCode, add.json()]).toEqual([409, { error: BUSY }]);
      expect(w.log).toEqual([]);
    } finally { expect((await archive.done()).statusCode).toBe(200); }
  });

  it('refuses a pasted Add when Archive starts checkpointing during verification', async () => {
    const w = await telegram({ running: true });
    const id = await w.add();
    const entered = deferred(), checked = deferred();
    w.hooks.getMe = async () => { entered.resolve(); await checked.promise; return { status: 200, body: { ok: true, result: { username: 'gardenbot' } } }; };
    const add = Promise.resolve(w.inject('POST', `/v1/agents/${id}/telegram`, { token: '42:made-up-token' }));
    await entered.promise;
    const archive = await archiveHeld(w, id);
    try {
      checked.resolve();
      const reply = await add;
      expect([reply.statusCode, reply.json()]).toEqual([409, { error: BUSY }]);
      expect(w.log).toEqual([]);
      expect(w.secrets.map.size).toBe(0);
    } finally { expect((await archive.done()).statusCode).toBe(200); }
    expect(w.store.getAgent(id)?.state).toBe('ARCHIVED');
  });

  it('gives the moved-away refusal before checking a pasted token and rechecks a move under reservation', async () => {
    const w = await telegram();
    const id = await w.add();
    w.store.setAgentMigratedTo(id, 'Kitchen machine');
    const checked = vi.spyOn(w.hooks, 'getMe');
    const start = await w.inject('POST', `/v1/agents/${id}/start`);
    const add = await w.inject('POST', `/v1/agents/${id}/telegram`, { token: '42:made-up-token' });
    expect(start.json().error).toContain('was moved to Kitchen machine');
    expect([add.statusCode, add.json()]).toEqual([409, start.json()]);
    expect(checked).not.toHaveBeenCalled();
    const later = await w.add();
    meanwhile.set(later, () => { w.store.setAgentMigratedTo(later, 'Kitchen machine'); });
    const moved = await w.inject('POST', `/v1/agents/${later}/telegram`, {});
    expect(moved.statusCode).toBe(409);
    expect(w.log).toEqual([]);
  });

  it('a pasted token: refused by Telegram (400), another agent\'s bot (400), a spare in the pool (400); nothing held', async () => {
    const w = await telegram();
    const id = await w.add();
    w.hooks.getMe = () => ({ status: 401, body: { ok: false, description: 'Unauthorized' } });
    const r1 = await w.inject('POST', `/v1/agents/${id}/telegram`, { token: '42:made-up-token' });
    expect([r1.statusCode, r1.json()]).toEqual([400, { error: "That token didn't work. Copy the whole line BotFather sent you." }]);
    const other = await w.add({ name: 'Recipe Box' });
    await w.withBot(other, 'otherbot');
    w.hooks.getMe = () => ({ status: 200, body: { ok: true, result: { username: 'otherbot' } } });
    const r2 = await w.inject('POST', `/v1/agents/${id}/telegram`, { token: '42:made-up-token' });
    expect([r2.statusCode, r2.json()]).toEqual([400, { error: 'That bot is already connected to "Recipe Box". Each agent needs its own bot — create another with @BotFather.' }]);
    // Another account's agent wears it: named to the machine owner, who is shown every name, and to nobody else (HB-1744 review).
    const theirs = await w.add({ ownerId: 'user-stranger' });
    const r2s = await w.inject('POST', `/v1/agents/${theirs}/telegram`, { token: '42:made-up-token' }, { 'x-hatchabot-owner': 'user-stranger' });
    expect([r2s.statusCode, r2s.json()]).toEqual([400, { error: 'That bot is already connected to another agent on this machine. Each agent needs its own bot — create another with @BotFather.' }]);
    w.store['db'].prepare(`UPDATE agents SET owner_id = 'user-other' WHERE id = ?`).run(other);
    const r2o = await w.inject('POST', `/v1/agents/${id}/telegram`, { token: '42:made-up-token' });
    expect([r2o.statusCode, r2o.json()]).toEqual([r2.statusCode, r2.json()]);
    w.hooks.getMe = () => ({ status: 200, body: { ok: true, result: { username: 'poolspare' } } });
    const r3 = await w.inject('POST', `/v1/agents/${id}/telegram`, { token: '42:made-up-token' });
    expect([r3.statusCode, r3.json()]).toEqual([400, { error: '@poolspare is a spare bot in the pool. Leave the token box empty and the agent takes a spare — or remove it from the pool first.' }]);
    expect(w.log).toEqual([]);
    expect(w.store.getChannelForAgent(id)).toBeUndefined();
  });

  it('an empty pool asks for a token (409 needsToken); a failed setup lets go of a held token and fails', async () => {
    const w = await telegram();
    const id = await w.add();
    w.hooks.provision = async (req) => { throw new ChannelSetupRequired('paste a token', String(req.agentId)); };
    const r = await w.inject('POST', `/v1/agents/${id}/telegram`, {});
    expect([r.statusCode, r.json()]).toEqual([409, { needsToken: true, error: 'No spare bots in the pool. Create one with @BotFather and paste its token.' }]);
    expect(w.log).toEqual(['discardPending', 'provision']);
    w.log.length = 0;
    w.hooks.provision = async () => { throw new Error('the pool broke'); };
    const r2 = await w.inject('POST', `/v1/agents/${id}/telegram`, { token: '42:made-up-token' });
    expect(r2.statusCode).toBe(500);
    expect(w.log).toEqual(['submitToken pastedbot', 'provision skipPool', 'consume this-paste']);
  });

  it('a bot another agent wears: a pool lease goes back unused, 409', async () => {
    const w = await telegram();
    const id = await w.add();
    const other = await w.add({ name: 'Recipe Box' });
    await w.withBot(other, 'poolbot1');
    const r = await w.inject('POST', `/v1/agents/${id}/telegram`, {});
    expect([r.statusCode, r.json()]).toEqual([409, { error: '@poolbot1 already belongs to "Recipe Box".' }]);
    expect(w.log).toEqual(['discardPending', 'provision', 'returnUnused poolbot1 agent']);
  });

  it('a bot another account\'s agent wears: named to the machine owner only, else "another agent on this machine" (HB-1744 review)', async () => {
    const w = await telegram();
    const other = await w.add({ name: 'Recipe Box', ownerId: 'user-other' });
    await w.withBot(other, 'poolbot1');
    const theirs = await w.add({ ownerId: 'user-stranger' });
    const r = await w.inject('POST', `/v1/agents/${theirs}/telegram`, {}, { 'x-hatchabot-owner': 'user-stranger' });
    expect([r.statusCode, r.json()]).toEqual([409, { error: '@poolbot1 already belongs to another agent on this machine.' }]);
    const mine = await w.add();
    const r2 = await w.inject('POST', `/v1/agents/${mine}/telegram`, {});
    expect([r2.statusCode, r2.json()]).toEqual([409, { error: '@poolbot1 already belongs to "Recipe Box".' }]);
  });

  it('connects a pool bot to a stopped agent: the row, web-only off, the name, the owner seated from elsewhere; 202 with atNextStart', async () => {
    const w = await telegram();
    const elsewhere = await w.add({ name: 'Recipe Box' });
    w.store.bindMembershipChannelUser(elsewhere, OWNER, '7001');
    const id = await w.add();
    const r = await w.inject('POST', `/v1/agents/${id}/telegram`, {});
    expect([r.statusCode, r.json()]).toEqual([202, { username: 'poolbot1', deepLink: 'https://t.me/poolbot1', ownerKnown: true, atNextStart: true }]);
    expect(w.log).toEqual(['discardPending', 'provision', 'syncDisplayName poolbot1 Garden Helper']);
    expect(w.store.getChannelForAgent(id)).toMatchObject({ kind: 'telegram', accountId: 'poolbot1', secretRef: 'pool/poolbot1', deepLink: 'https://t.me/poolbot1' });
    expect(w.store.getAgent(id)).toMatchObject({ webOnly: false, rebuildOnStart: expect.anything() });
    expect(w.store.getMembership(id, OWNER)?.channelUserId).toBe('7001');
    expect(w.events(id)).toEqual([['channel.attached', { accountId: 'poolbot1', ownerKnown: true }]]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(w.store.agentHolds('first-contact').map((h) => h.agentId)).not.toContain(id);
  });

  it('a pasted token is checked, then held, then set up past the pool; the owner unknown is said', async () => {
    const w = await telegram();
    const id = await w.add();
    w.hooks.provision = async () => ({ accountId: 'pastedbot', secretRef: `channel/${id}/bot-token`, deepLink: 'https://t.me/pastedbot' });
    const r = await w.inject('POST', `/v1/agents/${id}/telegram`, { token: ' 42:made-up-token ' });
    expect([r.statusCode, r.json()]).toEqual([202, { username: 'pastedbot', deepLink: 'https://t.me/pastedbot', ownerKnown: false, atNextStart: true }]);
    expect(w.log).toEqual(['submitToken pastedbot', 'provision skipPool', 'syncDisplayName pastedbot Garden Helper']);
    // The first-contact watcher opens the door after the attach.
    await vi.waitFor(() => expect(w.events(id)).toEqual([
      ['channel.attached', { accountId: 'pastedbot', ownerKnown: false }],
      ['channel.dm_policy', { agentId: id, policy: 'pairing', result: '' }],
    ]));
    expect(w.store.agentHolds('first-contact').map((h) => h.agentId)).toContain(id);
  });

  it('judged again under the agent\'s lock: gone meanwhile, a bot connected meanwhile, a spare lost meanwhile, busy meanwhile', async () => {
    const w = await telegram();
    // Archived while the bot was found: a pasted one is parked first, then let go.
    const gone = await w.add();
    w.hooks.provision = async () => { w.store.setAgentState(gone, 'ARCHIVED'); return { accountId: 'pastedbot', secretRef: `channel/${gone}/bot-token`, deepLink: 'https://t.me/pastedbot' }; };
    await w.secrets.put(`channel/${gone}/bot-token`, '42:made-up-token');
    const r1 = await w.inject('POST', `/v1/agents/${gone}/telegram`, { token: '42:made-up-token' });
    expect([r1.statusCode, r1.json()]).toEqual([409, { error: 'It changed while its bot was being found (it is archived); the bot was not connected.' }]);
    expect(w.log).toEqual(['submitToken pastedbot', 'provision skipPool', `addToPool pastedbot 42:made-up-token ${OWNER}`, 'release pastedbot swapped', `secrets.delete channel/${gone}/bot-token`]);
    // Another attach connected first, with another bot: this one's goes back unused.
    w.log.length = 0;
    const second = await w.add();
    w.hooks.provision = async () => {
      w.store.insertChannel({ id: 'c-first', agentId: second, kind: 'telegram', accountId: 'poolfirst', secretRef: 'pool/poolfirst', deepLink: 'x', createdAt: 'now' } as never);
      return { accountId: 'poolbot1', secretRef: 'pool/poolbot1', deepLink: 'https://t.me/poolbot1' };
    };
    const r2 = await w.inject('POST', `/v1/agents/${second}/telegram`, {});
    expect([r2.statusCode, r2.json()]).toEqual([409, { error: 'It already has a Telegram bot.' }]);
    expect(w.log).toEqual(['discardPending', 'provision', 'returnUnused poolbot1 agent']);
    // The spare's lease is someone else's now.
    w.log.length = 0;
    const lost = await w.add();
    w.hooks.provision = async () => ({ accountId: 'poolbot1', secretRef: 'pool/poolbot1', deepLink: 'https://t.me/poolbot1' });
    w.pool.list = () => [{ username: 'poolbot1', leasedTo: 'someone-else' }];
    const r3 = await w.inject('POST', `/v1/agents/${lost}/telegram`, {});
    expect([r3.statusCode, r3.json()]).toEqual([409, { error: '@poolbot1 went back to the pool while it was being connected; it was not connected. Try again.' }]);
    expect(w.log).toEqual(['discardPending', 'provision', 'returnUnused poolbot1 agent']);
    delete w.pool.list;
    // Another change took the agent just before the reservation, so it never leases.
    w.log.length = 0;
    const taken = await w.add();
    meanwhile.set(taken, () => { w.busy(taken); });
    const r4 = await w.inject('POST', `/v1/agents/${taken}/telegram`, {});
    expect([r4.statusCode, r4.json()]).toEqual([409, { error: TAKEN }]);
    expect(w.log).toEqual([]);
    for (const id of [gone, second, lost, taken]) expect(w.events(id)).toEqual([]);
  });
});

describe('moved-away source copies keep their chat apps (HB-1805)', () => {
  it.each(['telegram', 'discord', 'slack'] as const)('refuses the moved-away source before detaching %s and reveals the destination only to the owner', async kind => {
    const w = kind === 'telegram' ? await telegram() : await apps();
    const id = await w.add();
    if ('withBot' in w) await w.withBot(id, 'mybot');
    else if (kind !== 'telegram') await w.withApp(id, kind);
    const attached = w.store.getChannelForAgent(id, kind);
    expect(attached).toBeDefined();
    w.store.setAgentMigratedTo(id, 'Kitchen machine');
    w.store.insertMembership({ id: 'm-guest', agentId: id, userId: 'user-guest', role: 'user', status: 'active' });
    const path = `/v1/agents/${id}/${kind === 'telegram' ? kind : 'channels/' + kind}`;
    for (const other of ['user-guest', 'user-stranger']) {
      const r = await w.inject('DELETE', path, undefined, { 'x-hatchabot-owner': other });
      expect([r.statusCode, r.json()]).toEqual([404, { error: 'Not found' }]);
    }
    const start = await w.inject('POST', `/v1/agents/${id}/start`);
    const detach = await w.inject('DELETE', path);
    expect(start.json().error).toContain('was moved to Kitchen machine');
    expect([detach.statusCode, detach.json()]).toEqual([409, start.json()]);
    expect(w.store.getChannelForAgent(id, kind)).toEqual(attached);
    expect(w.log).toEqual([]);
  });
});

describe('DELETE /v1/agents/:id/telegram: taking the bot away', () => {
  it('refuses, in this order: not theirs, no bot, not settled, an operation on disk, busy', async () => {
    const w = await telegram();
    const id = await w.add();
    expect((await w.inject('DELETE', `/v1/agents/${id}/telegram`, undefined, { 'x-hatchabot-owner': 'user-stranger' })).statusCode).toBe(404);
    const op = w.holdOperation(id);
    w.busy(id);
    const r1 = await w.inject('DELETE', `/v1/agents/${id}/telegram`);
    expect([r1.statusCode, r1.json()]).toEqual([404, { error: 'It has no Telegram bot.' }]);
    const settling = await w.add({ state: 'CREATING' });
    await w.withBot(settling, 'poolother');
    const r2 = await w.inject('DELETE', `/v1/agents/${settling}/telegram`);
    expect([r2.statusCode, r2.json()]).toEqual([409, { error: 'Wait until it is running (it is creating).' }]);
    await w.withBot(id);
    const r3 = await w.inject('DELETE', `/v1/agents/${id}/telegram`);
    expect([r3.statusCode, r3.json()]).toEqual([409, op]);
    w.store['db'].prepare(`DELETE FROM operations`).run();
    const r4 = await w.inject('DELETE', `/v1/agents/${id}/telegram`);
    expect([r4.statusCode, r4.json()]).toEqual([409, { error: BUSY }]);
    expect(w.log).toEqual([]);
  });

  it('a running agent that will not stop keeps its bot: 409, said on its timeline', async () => {
    const w = await telegram({ running: true });
    const id = await w.add();
    await w.withBot(id);
    w.provider.status = async () => ({ phase: 'running' }) as never;
    const r = await w.inject('DELETE', `/v1/agents/${id}/telegram`);
    expect([r.statusCode, r.json()]).toEqual([409, { error: 'It did not stop, so its bot stays with it for now. Try again when its machine answers.' }]);
    expect(w.log).toEqual(['stop']);
    expect(w.store.getChannelForAgent(id)?.accountId).toBe('poolold');
    expect(w.events(id).map(([e]) => e)).toEqual(['channel.stop_failed']);
  });

  it('stops it, parks a pasted bot, releases it, forgets the row and its invites, goes web-only; 202 with the rebuild', async () => {
    const w = await telegram({ running: true });
    const id = await w.add();
    const ref = await w.withBot(id, 'mybot');
    w.store.setAgentPendingAction(id, 'telegram' as never);
    const r = await w.inject('DELETE', `/v1/agents/${id}/telegram`);
    expect([r.statusCode, r.json()]).toEqual([202, { released: 'mybot', parked: true }]);
    expect(w.log).toEqual(['stop', `addToPool mybot 11:old-made-up ${OWNER}`, 'release mybot detached', `secrets.delete ${ref}`]);
    expect(w.store.getChannelForAgent(id)).toBeUndefined();
    expect(w.store.getAgent(id)).toMatchObject({ webOnly: true });
    expect(w.store.getAgent(id)?.pendingAction ?? null).toBeNull();
    expect(w.events(id)).toEqual([
      ['channel.detached', { accountId: 'mybot' }],
      ['channel.allowlist_scrubbed', { agentId: id, kind: 'telegram', removed: 0 }],
    ]);
  });

  it('reports a failed pasted-token recycle even though Telegram detached (HB-1806)', async () => {
    const w = await telegram();
    const id = await w.add();
    const ref = await w.withBot(id, 'mybot');
    w.pool.addToPool = async () => { throw new Error('Storage unavailable'); };
    const r = await w.inject('DELETE', `/v1/agents/${id}/telegram`);
    expect([r.statusCode, r.json()]).toEqual([202, { released: 'mybot', parked: false, atNextStart: true }]);
    expect(w.store.getChannelForAgent(id)).toBeUndefined();
    expect(w.log).toContain(`secrets.delete ${ref}`);
  });

  it('judged again under the lock: settled no more, on another machine, its bot changed; nothing is stopped', async () => {
    const w = await telegram({ running: true });
    w.store.insertHost({ id: 'h2', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'other box', settings: {}, createdAt: 'now' } as never);
    const changes: Array<(id: string) => void> = [
      (id) => { w.store.setAgentState(id, 'REBUILDING'); },
      (id) => { w.store['db'].prepare(`UPDATE agents SET host_id = 'h2' WHERE id = ?`).run(id); },
      (id) => { w.store['db'].prepare(`UPDATE channels SET account_id = 'poolnewer' WHERE agent_id = ?`).run(id); },
    ];
    for (const [i, change] of changes.entries()) {
      const id = await w.add();
      await w.withBot(id, `poolrm${i}`);
      meanwhile.set(id, () => change(id));
      const r = await w.inject('DELETE', `/v1/agents/${id}/telegram`);
      expect([r.statusCode, r.json()], String(i)).toEqual([409, { error: BUSY }]);
      expect(w.log).toEqual([]);
      expect(w.events(id)).toEqual([]);
    }
  });

  it('refused while an archive saves its conversation first (busy), and nothing is stopped', async () => {
    const w = await telegram({ running: true });
    const id = await w.add();
    await w.withBot(id);
    const archive = await archiveHeld(w, id);
    const r = await w.inject('DELETE', `/v1/agents/${id}/telegram`);
    expect([r.statusCode, r.json()]).toEqual([409, { error: BUSY }]);
    expect(w.log).toEqual([]);
    expect(w.events(id)).toEqual([]);
    expect((await archive.done()).statusCode).toBe(200);
  });

  it('a stopped agent owes its rebuild at its next start (atNextStart), and a pool bot is only released', async () => {
    const w = await telegram();
    const id = await w.add();
    await w.withBot(id);
    const r = await w.inject('DELETE', `/v1/agents/${id}/telegram`);
    expect([r.statusCode, r.json()]).toEqual([202, { released: 'poolold', parked: true, atNextStart: true }]);
    expect(w.log).toEqual(['stop', 'release poolold detached']);
    expect(w.events(id)).toEqual([
      ['channel.detached', { accountId: 'poolold' }],
      ['channel.allowlist_scrubbed', { agentId: id, kind: 'telegram', removed: 0 }],
    ]);
  });
});

describe('POST /v1/agents/:id/channel/swap: another Telegram bot, the same agent', () => {
  it('refuses, in this order: not theirs, an operation on disk, busy, not settled, no bot, no spare', async () => {
    const w = await telegram();
    const id = await w.add();
    expect((await w.inject('POST', `/v1/agents/${id}/channel/swap`, {}, { 'x-hatchabot-owner': 'user-stranger' })).json()).toEqual({ error: 'Not found' });
    const op = w.holdOperation(id);
    const r1 = await w.inject('POST', `/v1/agents/${id}/channel/swap`, {});
    expect([r1.statusCode, r1.json()]).toEqual([409, op]);
    w.store['db'].prepare(`DELETE FROM operations`).run();
    const release = w.busy(id);
    const r2 = await w.inject('POST', `/v1/agents/${id}/channel/swap`, {});
    expect([r2.statusCode, r2.json()]).toEqual([409, { error: 'Another operation is already running on this agent.' }]);
    release();
    const settling = await w.add({ state: 'CREATING' });
    const r3 = await w.inject('POST', `/v1/agents/${settling}/channel/swap`, {});
    expect([r3.statusCode, r3.json()]).toEqual([409, { error: 'It is creating — wait for it to settle first.' }]);
    const r4 = await w.inject('POST', `/v1/agents/${id}/channel/swap`, {});
    expect([r4.statusCode, r4.json()]).toEqual([409, { error: 'This agent has no Telegram bot to change.' }]);
    await w.withBot(id);
    w.hooks.spare = 0;
    const r5 = await w.inject('POST', `/v1/agents/${id}/channel/swap`, {});
    expect([r5.statusCode, r5.json()]).toEqual([409, { error: 'No spare bot to move to. Add one under ⚙ Settings → Messaging → Telegram → Add a bot, then try again.' }]);
    expect(w.log).toEqual([]);
  });

  it('a bot another account\'s agent wears is not named: the swap is the agent owner\'s, and that agent is not theirs (HB-1744 review)', async () => {
    const w = await telegram({ running: true });
    const id = await w.add();
    await w.withBot(id);
    const other = await w.add({ name: 'Recipe Box', ownerId: 'user-other' });
    await w.withBot(other, 'poolbot1');
    w.hooks.provision = async () => ({ accountId: 'poolbot1', secretRef: 'pool/poolbot1', deepLink: 'x' });
    const r = await w.inject('POST', `/v1/agents/${id}/channel/swap`, {});
    expect([r.statusCode, r.json()]).toEqual([409, { error: '@poolbot1 already belongs to another agent on this machine.' }]);
  });

  it('under the lock: no spare after all, its own bot back, a bot another agent wears, an agent that will not stop', async () => {
    const w = await telegram({ running: true });
    const id = await w.add();
    await w.withBot(id);
    w.hooks.provision = async () => { throw new Error('none left'); };
    const r1 = await w.inject('POST', `/v1/agents/${id}/channel/swap`, {});
    expect([r1.statusCode, r1.json()]).toEqual([409, { error: 'Could not take a spare bot: none left' }]);
    w.hooks.provision = async () => ({ accountId: 'POOLOLD', secretRef: 'pool/poolold', deepLink: 'x' });
    const r2 = await w.inject('POST', `/v1/agents/${id}/channel/swap`, {});
    expect([r2.statusCode, r2.json()]).toEqual([409, { error: 'No other spare bot to move to. Add one under ⚙ Settings → Messaging → Telegram → Add a bot, then try again.' }]);
    const other = await w.add({ name: 'Recipe Box' });
    await w.withBot(other, 'poolbot1');
    w.hooks.provision = async () => ({ accountId: 'poolbot1', secretRef: 'pool/poolbot1', deepLink: 'x' });
    const r3 = await w.inject('POST', `/v1/agents/${id}/channel/swap`, {});
    expect([r3.statusCode, r3.json()]).toEqual([409, { error: '@poolbot1 already belongs to "Recipe Box".' }]);
    w.hooks.provision = async () => ({ accountId: 'pastedother', secretRef: 'channel/x/bot-token', deepLink: 'x' });
    const third = await w.add({ name: 'Third Agent' });
    w.store.insertChannel({ id: 'c-po', agentId: third, kind: 'telegram', accountId: 'pastedother', secretRef: 'y', deepLink: 'y', createdAt: 'now' } as never);
    const r3b = await w.inject('POST', `/v1/agents/${id}/channel/swap`, {});
    expect([r3b.statusCode, r3b.json()]).toEqual([409, { error: '@pastedother already belongs to "Third Agent".' }]);
    expect(w.log).toEqual([
      'provision exclude=poolold', 'provision exclude=poolold', 'provision exclude=poolold', 'returnUnused poolbot1 agent',
      'provision exclude=poolold',
    ]);
    w.log.length = 0;
    w.hooks.provision = async () => ({ accountId: 'poolnew', secretRef: 'pool/poolnew', deepLink: 'https://t.me/poolnew' });
    w.provider.status = async () => ({ phase: 'running' }) as never;
    const r4 = await w.inject('POST', `/v1/agents/${id}/channel/swap`, {});
    expect([r4.statusCode, r4.json()]).toEqual([409, { error: 'It would not stop, so it stays on @poolold. Try again in a moment.' }]);
    expect(w.log).toEqual(['provision exclude=poolold', 'stop']);
    expect(w.store.getChannelForAgent(id)?.accountId).toBe('poolold');
    expect(w.events(id).map(([e]) => e)).toEqual(['members.announced', 'channel.stop_failed']);
  });

  it('judged again under the lock: settled no more, moved away, on another machine, its bot changed (It changed meanwhile); no spare is taken', async () => {
    const w = await telegram({ running: true });
    w.store.insertHost({ id: 'h2', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'other box', settings: {}, createdAt: 'now' } as never);
    const changes: Array<(id: string) => void> = [
      (id) => { w.store.setAgentState(id, 'REBUILDING'); },
      (id) => { w.store['db'].prepare(`UPDATE agents SET migrated_to = 'h2' WHERE id = ?`).run(id); },
      (id) => { w.store['db'].prepare(`UPDATE agents SET host_id = 'h2' WHERE id = ?`).run(id); },
      (id) => { w.store['db'].prepare(`UPDATE channels SET account_id = 'poolnewer' WHERE agent_id = ?`).run(id); },
    ];
    const count = w.pool.availableCount;
    for (const [i, change] of changes.entries()) {
      const id = await w.add();
      await w.withBot(id, `poolsw${i}`);
      // The spare count is the last thing read before the reservation.
      w.pool.availableCount = () => { change(id); w.pool.availableCount = count; return 2; };
      const r = await w.inject('POST', `/v1/agents/${id}/channel/swap`, {});
      expect([r.statusCode, r.json()], String(i)).toEqual([409, { error: 'It changed meanwhile — look again, then try again.' }]);
      expect(w.log).toEqual([]);
      expect(w.events(id)).toEqual([]);
    }
  });

  it('refused while an archive saves its conversation first (another operation), and no spare is taken', async () => {
    const w = await telegram({ running: true });
    const id = await w.add();
    await w.withBot(id);
    const archive = await archiveHeld(w, id);
    const r = await w.inject('POST', `/v1/agents/${id}/channel/swap`, {});
    expect([r.statusCode, r.json()]).toEqual([409, { error: TAKEN }]);
    expect(w.log).toEqual([]);
    expect((await archive.done()).statusCode).toBe(200);
  });

  it('the farewell names the new bot, then the stop, the owner\'s own bot parked, the old released, the row swapped; 200 with the rebuild', async () => {
    const w = await telegram({ running: true });
    const id = await w.add();
    await w.withBot(id, 'mybot');
    w.store.bindMembershipChannelUser(id, OWNER, '7001');
    w.hooks.provision = async () => ({ accountId: 'poolnew', secretRef: 'pool/poolnew', deepLink: 'https://t.me/poolnew' });
    const r = await w.inject('POST', `/v1/agents/${id}/channel/swap`, {});
    expect([r.statusCode, r.json()]).toEqual([200, { swapped: true, from: 'mybot', to: 'poolnew', deepLink: 'https://t.me/poolnew', told: 1, rebuilding: true }]);
    expect(w.log).toEqual([
      'provision exclude=mybot',
      '7001: 📮 Garden Helper is moving to @poolnew. Open that bot and say hi — this chat will stop answering. Everything it knows comes with it.'.replace(/^/, 'announce '),
      'stop', `addToPool mybot 11:old-made-up ${OWNER}`, `secrets.delete channel/${id}/bot-token`, 'release mybot swapped',
    ]);
    expect(w.store.getChannelForAgent(id)).toMatchObject({ accountId: 'poolnew', secretRef: 'pool/poolnew', deepLink: 'https://t.me/poolnew' });
    expect(w.events(id)).toEqual([
      ['members.announced', { agentId: id, kind: 'telegram', sent: 1, of: 1 }],
      ['channel.swapped', { from: 'mybot', to: 'poolnew', told: 1 }],
    ]);
  });

  it('a stopped agent: nobody to tell, the rebuild owed at its next start', async () => {
    const w = await telegram();
    const id = await w.add();
    await w.withBot(id);
    w.hooks.provision = async () => ({ accountId: 'poolnew', secretRef: 'pool/poolnew', deepLink: 'https://t.me/poolnew' });
    const r = await w.inject('POST', `/v1/agents/${id}/channel/swap`, {});
    expect([r.statusCode, r.json()]).toEqual([200, { swapped: true, from: 'poolold', to: 'poolnew', deepLink: 'https://t.me/poolnew', told: 0, rebuilding: false, atNextStart: true }]);
    expect(w.log).toEqual(['provision exclude=poolold', 'stop', 'release poolold swapped']);
    expect(w.events(id)).toEqual([
      ['members.announced', { agentId: id, kind: 'telegram', sent: 0, of: 0 }],
      ['channel.swapped', { from: 'poolold', to: 'poolnew', told: 0 }],
    ]);
  });
});

// ---- Slack and Discord ------------------------------------------------------

const APP = { discord: '1234567890123456789', slack: 'U0BOT' } as const;
const SPARE = { discord: '1999999999999999999', slack: 'U0SPARE' } as const;

async function apps(o: { running?: boolean } = {}) {
  const w = base(o);
  const hooks = { verifyGate: undefined as undefined | (() => Promise<void> | void) };
  const connector = (kind: 'slack' | 'discord'): ChannelConnector => ({
    kind, label: kind === 'slack' ? 'Slack' : 'Discord',
    fields: [{ key: 'token', label: 'Token', pattern: /^ok-/, help: 'starts with ok-' }],
    secretValue: (c) => String(c.token),
    credsFromSecret: (secret) => ({ token: secret }),
    async rename(_secret, name) { w.log.push(`rename ${kind} ${name}`); return { ok: true, name }; },
    async dm(_secret, id, text) { w.log.push(`dm ${id}: ${text}`); return true; },
    async verify(c) {
      await hooks.verifyGate?.();
      if (c.token === 'ok-busy') throw new ConnectorError('The platform is busy.', true);
      if (c.token !== 'ok-good' && c.token !== 'ok-spare') throw new ConnectorError('The platform refused it.');
      const accountId = c.token === 'ok-spare' ? SPARE[kind] : APP[kind];
      return {
        accountId, displayName: '@Bot in Home', deepLink: `https://x/${kind}`,
        ...(kind === 'discord' ? { addToServerUrl: 'https://discord.com/oauth2/authorize?client_id=1' } : {}),
        settings: { team: 'Home', botName: c.token === 'ok-spare' ? 'Spare' : 'Bot', servers: [{ id: '100', name: 'Home' }] },
        warnings: [],
      };
    },
  });
  const { f, register } = w;
  /** The fakes as the channels service holds them: a test may take Slack's `rename` away, as Slack's own connector has none. */
  const connectors = { slack: connector('slack'), discord: connector('discord') };
  await register({
    channel: { kind: 'telegram', pool: { owns: () => false } } as never,
    connectors,
  });
  const inject = (method: string, url: string, payload?: unknown, headers: Record<string, string> = H) =>
    f.inject({ method: method as never, url, headers, payload: payload as never });
  /** An app on the agent, pasted (its token under the agent's key). */
  const withApp = async (id: string, kind: 'slack' | 'discord', settings: Record<string, unknown> = { botName: 'Bot', servers: [{ id: '100', name: 'Home' }] }) => {
    await w.secrets.put(`channel/${id}/${kind}`, 'ok-good');
    w.store.insertChannel({ id: `c-${id}-${kind}`, agentId: id, kind, accountId: APP[kind], secretRef: `channel/${id}/${kind}`, deepLink: `https://x/${kind}`, createdAt: 'now', settings } as never);
  };
  /** A spare parked in the pool. */
  const park = async (kind: 'slack' | 'discord', over: Record<string, unknown> = {}) => {
    await w.secrets.put(`${kind}-pool/${SPARE[kind]}`, 'ok-spare');
    w.store.upsertDiscordBot({ applicationId: SPARE[kind], botName: 'Spare', secretRef: `${kind}-pool/${SPARE[kind]}`, ownerId: OWNER, servers: [{ id: '300', name: 'Old' }], warnings: [], addedAt: 'now', kind, ...over } as never);
  };
  const channelView = (kind: 'slack' | 'discord', over: Record<string, unknown> = {}) => ({
    kind, accountId: APP[kind], deepLink: `https://x/${kind}`, displayName: '@Bot in Home',
    ...(kind === 'discord' ? { addToServerUrl: 'https://discord.com/oauth2/authorize?client_id=1' } : {}),
    warnings: [], rooms: { mode: 'off' }, servers: [{ id: '100', name: 'Home' }], botName: 'Bot', team: 'Home',
    createdAt: expect.any(String), filesMb: expect.any(Number), ...over,
  });
  return { ...w, f, inject, hooks, withApp, park, channelView, connectors };
}

describe('POST /v1/agents/:id/channels/:kind: connecting an app', () => {
  it('refuses, in this order: not theirs, an unknown app, the Hatchabot agent and Slack, one already, not settled, an operation on disk, busy', async () => {
    const w = await apps();
    const id = await w.add();
    expect((await w.inject('POST', `/v1/agents/${id}/channels/slack`, { token: 'ok-good' }, { 'x-hatchabot-owner': 'user-stranger' })).json()).toEqual({ error: 'Not found' });
    const op = w.holdOperation(id);
    w.busy(id);
    const r0 = await w.inject('POST', `/v1/agents/${id}/channels/telegram`, { token: 'ok-good' });
    expect([r0.statusCode, r0.json()]).toEqual([404, { error: 'Unknown channel.' }]);
    const ops = await w.add({ ops: true });
    const r1 = await w.inject('POST', `/v1/agents/${ops}/channels/slack`, { token: 'ok-good' });
    expect([r1.statusCode, r1.json()]).toEqual([409, { error: 'Slack is not available for the Hatchabot agent yet.' }]);
    await w.withApp(id, 'slack');
    const r2 = await w.inject('POST', `/v1/agents/${id}/channels/slack`, { token: 'ok-good' });
    expect([r2.statusCode, r2.json()]).toEqual([409, { error: 'It already has Slack. Remove it first to connect a different app.' }]);
    const settling = await w.add({ state: 'CREATING' });
    const r3 = await w.inject('POST', `/v1/agents/${settling}/channels/discord`, { token: 'ok-good' });
    expect([r3.statusCode, r3.json()]).toEqual([409, { error: 'Wait until it is running (it is creating).' }]);
    const r4 = await w.inject('POST', `/v1/agents/${id}/channels/discord`, { token: 'ok-good' });
    expect([r4.statusCode, r4.json()]).toEqual([409, op]);
    w.store['db'].prepare(`DELETE FROM operations`).run();
    const r5 = await w.inject('POST', `/v1/agents/${id}/channels/discord`, { token: 'ok-good' });
    expect([r5.statusCode, r5.json()]).toEqual([409, { error: BUSY }]);
    expect(w.log).toEqual([]);
  });

  it('a parked bot: none to take (two wordings), one that lost its token; a refused token (400); a clash, named only for the caller\'s own agent', async () => {
    const w = await apps();
    const id = await w.add();
    const r1 = await w.inject('POST', `/v1/agents/${id}/channels/discord`, { pooled: 'first' });
    expect([r1.statusCode, r1.json()]).toEqual([404, { error: 'No spare Discord bot is parked. Park one under ⚙ Settings → Discord, or paste a token.' }]);
    const r2 = await w.inject('POST', `/v1/agents/${id}/channels/discord`, { pooled: '42' });
    expect([r2.statusCode, r2.json()]).toEqual([404, { error: 'No such parked bot.' }]);
    await w.park('discord');
    await w.secrets.delete(`discord-pool/${SPARE.discord}`);
    const r3 = await w.inject('POST', `/v1/agents/${id}/channels/discord`, { pooled: 'first' });
    expect([r3.statusCode, r3.json()]).toEqual([409, { error: 'That parked bot has lost its token — delete it from the pool and park it again.' }]);
    const r4 = await w.inject('POST', `/v1/agents/${id}/channels/discord`, { token: 'ok-bad' });
    expect([r4.statusCode, r4.json()]).toEqual([400, { error: 'The platform refused it.' }]);
    const mine = await w.add({ name: 'Recipe Box' });
    await w.withApp(mine, 'slack');
    const r5 = await w.inject('POST', `/v1/agents/${id}/channels/slack`, { token: 'ok-good' });
    expect([r5.statusCode, r5.json()]).toEqual([409, { error: 'That Slack app is already connected to "Recipe Box". Each agent needs its own app.' }]);
    w.store['db'].prepare(`UPDATE agents SET owner_id = 'user-other' WHERE id = ?`).run(mine);
    const r6 = await w.inject('POST', `/v1/agents/${id}/channels/slack`, { token: 'ok-good' });
    expect([r6.statusCode, r6.json()]).toEqual([409, { error: 'That Slack app is already connected to another agent on this machine. Each agent needs its own app.' }]);
    expect(w.store.getChannelForAgent(id, 'discord')).toBeUndefined();
  });

  it('judged again under the lock: deleted, not settled, connected meanwhile, the spare gone meanwhile, busy meanwhile', async () => {
    const w = await apps();
    const cases: Array<[(id: string) => void | Promise<void>, number, Record<string, unknown>, Record<string, unknown>?]> = [
      [(id) => { w.store.setAgentState(id, 'DELETING'); }, 409, { error: 'It was deleted.' }],
      [(id) => { w.store.setAgentState(id, 'ARCHIVED'); }, 409, { error: 'It changed while Discord was checked (it is archived): try again once it is running.' }],
      [(id) => { w.store.insertChannel({ id: `x-${id}`, agentId: id, kind: 'discord', accountId: '1888888888888888888', secretRef: 'z', deepLink: 'z', createdAt: 'now' } as never); }, 409, { error: 'It already has Discord. Remove it first to connect a different app.' }],
      [() => { w.store.deleteDiscordBot(SPARE.discord); }, 409, { error: 'That spare bot left the pool meanwhile — pick another one.' }, { pooled: 'first' }],
      [(id) => { w.busy(id); }, 409, { error: TAKEN }],
    ];
    for (const [meanwhile, status, body, payload] of cases) {
      const id = await w.add();
      await w.park('discord');
      w.hooks.verifyGate = () => meanwhile(id);
      const r = await w.inject('POST', `/v1/agents/${id}/channels/discord`, payload ?? { token: 'ok-good' });
      w.hooks.verifyGate = undefined;
      expect([r.statusCode, r.json()], JSON.stringify(body)).toEqual([status, body]);
      expect(w.secrets.map.has(`channel/${id}/discord`)).toBe(false);
      expect(w.events(id)).toEqual([]);
      w.store.deleteDiscordBot(SPARE.discord);
    }
  });

  it.each(['slack', 'discord'] as const)('channel setup on %s never seeds its owner from a guest seat', async kind => {
    const w = await apps();
    const other = await w.add({ ownerId: 'other-owner' });
    w.store.insertMembership({ id: 'guest', agentId: other, userId: OWNER, role: 'user', status: 'active' });
    w.store.bindMemberIdentity(other, OWNER, kind, 'guest-on-app');
    const manager = await w.add({ ops: kind === 'discord' });
    const r = await w.inject('POST', `/v1/agents/${manager}/channels/${kind}`, { token: 'ok-good' });
    expect(r.statusCode, r.body).toBe(202);
    expect(w.store.memberIdentities(manager, OWNER)[kind]).toBeUndefined();
    expect(w.store.memberIdentities(other, OWNER)[kind]).toBe('guest-on-app');
  });

  it('owner seed excludes a completed unlink between source lookup and bind', async () => {
    const w = await apps();
    const source = await w.add();
    const target = await w.add();
    const sender = '3000000000000000001';
    w.store.bindMemberIdentity(source, OWNER, 'discord', sender);
    const read = w.store.identityOfUserAnywhere.bind(w.store);
    w.store.identityOfUserAnywhere = (...args) => {
      const value = read(...args);
      // A competing writer can finish here only outside the seed's transaction.
      if (!w.store.rawDb().inTransaction) {
        const epoch = w.store.members.beginUnlink(OWNER, 'hatchabot');
        w.store.unbindMemberIdentity(source, OWNER, 'discord');
        for (const r of w.store.members.discordWork(OWNER)) w.store.members.forgetAccess(r.id);
        expect(w.store.members.finishUnlink(OWNER, epoch, 'hatchabot')).toBe(true);
      }
      return value;
    };
    const r = await w.inject('POST', `/v1/agents/${target}/channels/discord`, { token: 'ok-good' });
    expect(r.statusCode).toBe(202);
    expect(w.store.memberIdentities(source, OWNER).discord).toBe(sender);
    expect(w.store.memberIdentities(target, OWNER).discord).toBe(sender);
  });

  it('a pasted app: the token stored, the row, a parked copy of it removed, the owner known from elsewhere bound; 202 with atNextStart', async () => {
    const w = await apps();
    const elsewhere = await w.add({ name: 'Recipe Box' });
    w.store.bindMemberIdentity(elsewhere, OWNER, 'discord', '3000000000000000001');
    const id = await w.add();
    await w.secrets.put(`discord-pool/${APP.discord}`, 'ok-good');
    w.store.upsertDiscordBot({ applicationId: APP.discord, secretRef: `discord-pool/${APP.discord}`, ownerId: OWNER, servers: [], warnings: [], addedAt: 'now', kind: 'discord' } as never);
    const r = await w.inject('POST', `/v1/agents/${id}/channels/discord`, { token: 'ok-good' });
    expect([r.statusCode, r.json()]).toEqual([202, { ...w.channelView('discord'), atNextStart: true }]);
    expect(w.log).toEqual([`secrets.delete discord-pool/${APP.discord}`]);
    expect(w.secrets.map.get(`channel/${id}/discord`)).toBe('ok-good');
    expect(w.store.getDiscordBot(APP.discord)).toBeUndefined();
    expect(w.store.memberIdentities(id, OWNER).discord).toBe('3000000000000000001');
    expect(w.events(id)).toEqual([['channel.attached', { kind: 'discord', accountId: APP.discord, fromPool: false, ownerKnown: true }]]);
  });

  it('a pasted bot someone else parked, the house\'s or another person\'s, is refused unless the machine owner asks: 409, nothing written; the parker and the machine owner connect it (HB-1747)', async () => {
    const w = await apps();
    const PASTER = 'user-paster', AS_PASTER = { 'x-hatchabot-owner': PASTER };
    const theirs = await w.add({ ownerId: PASTER });
    // Parked by the house, by a third person, by the machine owner: none is the paster's, who owns no machine here.
    for (const kind of ['discord', 'slack'] as const) {
      for (const ownerId of [null, 'user-third', OWNER]) {
        await w.park(kind, { ownerId });
        const before = w.store.getDiscordBot(SPARE[kind]);
        const r = await w.inject('POST', `/v1/agents/${theirs}/channels/${kind}`, { token: 'ok-spare' }, AS_PASTER);
        expect([r.statusCode, r.json()], `${kind} parked by ${ownerId}`).toEqual([409, { error: 'That bot is already parked.' }]);
        expect(w.store.getDiscordBot(SPARE[kind]), `${kind} parked by ${ownerId}`).toEqual(before);
        expect(w.secrets.map.get(w.store.getDiscordBot(SPARE[kind])!.secretRef)).toBe('ok-spare');
        expect(w.store.getChannelForAgent(theirs, kind)).toBeUndefined();
        expect(w.secrets.map.has(`channel/${theirs}/${kind}`)).toBe(false);
      }
    }
    expect(w.log).toEqual([]);
    expect(w.events(theirs)).toEqual([]);
    // The parker pastes their own spare: connected, and its pool row goes (it parks itself again, theirs, when removed).
    await w.park('discord', { ownerId: PASTER });
    const own = await w.inject('POST', `/v1/agents/${theirs}/channels/discord`, { token: 'ok-spare' }, AS_PASTER);
    expect(own.statusCode).toBe(202);
    expect(w.store.getChannelForAgent(theirs, 'discord')?.accountId).toBe(SPARE.discord);
    expect(w.store.getDiscordBot(SPARE.discord)).toBeUndefined();
    // The machine owner gives and takes house bots, and may take anyone's.
    for (const ownerId of [null, 'user-third']) {
      const mine = await w.add();
      await w.park('slack', { ownerId });
      const r = await w.inject('POST', `/v1/agents/${mine}/channels/slack`, { token: 'ok-spare' });
      expect(r.statusCode, String(ownerId)).toBe(202);
      expect(w.store.getChannelForAgent(mine, 'slack')?.accountId).toBe(SPARE.slack);
      expect(w.store.getDiscordBot(SPARE.slack)).toBeUndefined();
      w.store.deleteChannelForAgent(mine, 'slack');
    }
  });

  describe('a park and a paste of the same bot at once (HB-1751)', () => {
    const PASTER = 'user-paster', AS_PASTER = { 'x-hatchabot-owner': PASTER }, AS_THIRD = { 'x-hatchabot-owner': 'user-third' };
    const poolUrl = (kind: 'slack' | 'discord') => (kind === 'slack' ? '/v1/slack-apps' : '/v1/discord-bots');
    const holdCheck = (w: Awaited<ReturnType<typeof apps>>) => {
      const entered = deferred(), gate = deferred();
      w.hooks.verifyGate = () => {
        w.hooks.verifyGate = undefined;
        entered.resolve();
        return gate.promise.then(() => {});
      };
      return { entered: entered.promise, release: () => gate.resolve() };
    };

    it('a paste whose token was being stored when someone else parked the bot: 409, nothing connected, their spare whole', async () => {
      const w = await apps();
      const theirs = await w.add({ ownerId: PASTER });
      for (const kind of ['discord', 'slack'] as const) {
        const held = holdCheck(w);
        const paste = Promise.resolve(w.inject('POST', `/v1/agents/${theirs}/channels/${kind}`, { token: 'ok-spare' }, AS_PASTER));
        await held.entered;
        expect((await w.inject('POST', poolUrl(kind), { token: 'ok-spare' }, AS_THIRD)).statusCode, kind).toBe(200);
        held.release();
        const r = await paste;
        expect([r.statusCode, r.json()], kind).toEqual([409, { error: 'That bot is already parked.' }]);
        expect(w.store.getChannelForAgent(theirs, kind), kind).toBeUndefined();
        expect(w.secrets.map.has(`channel/${theirs}/${kind}`), kind).toBe(false);
        expect(w.store.getDiscordBot(SPARE[kind]), kind).toMatchObject({ ownerId: 'user-third', secretRef: `${kind}-pool/${SPARE[kind]}` });
        expect(w.secrets.map.get(w.store.getDiscordBot(SPARE[kind])!.secretRef), kind).toBe('ok-spare');
      }
      expect(w.events(theirs)).toEqual([]);
    });

    it('a park whose token was being stored when an agent connected the bot: 409 in the park\'s words, no spare, and the unused pool credential removed', async () => {
      const w = await apps();
      const theirs = await w.add({ ownerId: PASTER });
      for (const kind of ['discord', 'slack'] as const) {
        const held = holdCheck(w);
        const park = Promise.resolve(w.inject('POST', poolUrl(kind), { token: 'ok-spare' }, AS_THIRD));
        await held.entered;
        expect((await w.inject('POST', `/v1/agents/${theirs}/channels/${kind}`, { token: 'ok-spare' }, AS_PASTER)).statusCode, kind).toBe(202);
        held.release();
        const r = await park;
        expect([r.statusCode, r.json()], kind).toEqual([409, { error: 'That bot is connected to another agent. Remove it there first — it parks itself here.' }]);
        expect(w.store.getDiscordBot(SPARE[kind]), kind).toBeUndefined();
        // A later detach gets its own turn to park the bot. The refused call leaves no spare key.
        expect([...w.secrets.map.keys()].some(ref => ref.startsWith(`${kind}-pool/${SPARE[kind]}`)), kind).toBe(false);
        expect(w.store.getChannelForAgent(theirs, kind)?.accountId, kind).toBe(SPARE[kind]);
        expect(w.secrets.map.get(`channel/${theirs}/${kind}`), kind).toBe('ok-spare');
      }
    });

    it('two parks of one bot: the second sees the first park and keeps its credential', async () => {
      const w = await apps();
      const held = holdCheck(w);
      const first = Promise.resolve(w.inject('POST', '/v1/discord-bots', { token: 'ok-spare' }, AS_PASTER));
      await held.entered;
      const second = Promise.resolve(w.inject('POST', '/v1/discord-bots', { token: 'ok-spare' }, AS_THIRD));
      held.release();
      expect((await first).statusCode).toBe(200);
      const r = await second;
      expect([r.statusCode, r.json()]).toEqual([409, { error: 'That bot is already parked.' }]);
      expect(w.store.getDiscordBot(SPARE.discord)).toMatchObject({ ownerId: PASTER });
      expect(w.secrets.map.get(w.store.getDiscordBot(SPARE.discord)!.secretRef)).toBe('ok-spare');
    });

    it('a connect\'s clean-up takes out only a spare the caller may: one of someone else\'s found there anyway is left, and said on the timeline', async () => {
      const w = await apps();
      const theirs = await w.add({ ownerId: PASTER });
      // Parked as the row is written, past every check: not a path the app has now, so the store is made to do it.
      const insert = w.store.insertChannel.bind(w.store);
      w.store.insertChannel = ((row: Parameters<typeof insert>[0]) => {
        insert(row);
        w.store.upsertDiscordBot({ applicationId: SPARE.discord, botName: 'Spare', secretRef: `discord-pool/${SPARE.discord}`, ownerId: 'user-third', servers: [], warnings: [], addedAt: 'now', kind: 'discord' });
      }) as typeof insert;
      await w.secrets.put(`discord-pool/${SPARE.discord}`, 'ok-spare');
      const r = await w.inject('POST', `/v1/agents/${theirs}/channels/discord`, { token: 'ok-spare' }, AS_PASTER);
      expect(r.statusCode).toBe(202);
      expect(w.store.getDiscordBot(SPARE.discord)).toMatchObject({ ownerId: 'user-third' });
      expect(w.secrets.map.get(w.store.getDiscordBot(SPARE.discord)!.secretRef)).toBe('ok-spare');
      expect(w.events(theirs)).toContainEqual(['channel.spare_left', { kind: 'discord', accountId: SPARE.discord }]);
    });
  });

  it('a parked bot: taken from the pool, renamed for the agent, its old people told of the seam; a sleeper comes up', async () => {
    const w = await apps();
    const id = await w.add();
    await w.park('discord', { priorChatIds: ['3000000000000000009'], ownerId: null });
    w.store.setHibernated(id, new Date().toISOString(), 1);
    const r = await w.inject('POST', `/v1/agents/${id}/channels/discord`, { pooled: 'first' });
    expect(r.statusCode).toBe(202);
    expect(r.json()).toEqual(w.channelView('discord', {
      accountId: SPARE.discord, botName: 'Garden Helper', displayName: '@Garden Helper in Home',
    }));
    expect(w.log).toEqual([
      'secrets.delete discord-pool/' + SPARE.discord,
      'rename discord Garden Helper',
      'dm 3000000000000000009: — this bot is now “Garden Helper” —\n\nIt has been reassigned to a different agent. Anything above this line was a previous agent and no longer applies.',
    ]);
    expect(w.store.getChannelForAgent(id, 'discord')?.settings).toMatchObject({ pooledShared: true, fromPool: true });
    expect(w.events(id)).toEqual([
      ['channel.attached', { kind: 'discord', accountId: SPARE.discord, fromPool: true, ownerKnown: false }],
      ['channel.renamed', { kind: 'discord', name: 'Garden Helper', ok: true }],
      ['channel.reassigned_marked', { kind: 'discord', told: 1 }],
    ]);
    expect(w.store.listOperations([id], 5).filter((op) => op.kind === 'rebuild').length).toBe(1);
  });
});

describe('POST /v1/agents/:id/channels/:kind/swap: another app, the same agent', () => {
  it('refuses, in this order: not theirs, an operation on disk, busy, not settled, an unknown app, no app, no spare, a lost token, a refused spare, a spare in use', async () => {
    const w = await apps();
    const id = await w.add();
    expect((await w.inject('POST', `/v1/agents/${id}/channels/discord/swap`, {}, { 'x-hatchabot-owner': 'user-stranger' })).json()).toEqual({ error: 'Not found' });
    const op = w.holdOperation(id);
    const r1 = await w.inject('POST', `/v1/agents/${id}/channels/whatsapp/swap`, {});
    expect([r1.statusCode, r1.json()]).toEqual([409, op]);
    w.store['db'].prepare(`DELETE FROM operations`).run();
    const release = w.busy(id);
    const r2 = await w.inject('POST', `/v1/agents/${id}/channels/whatsapp/swap`, {});
    expect([r2.statusCode, r2.json()]).toEqual([409, { error: 'Another operation is already running on this agent.' }]);
    release();
    const settling = await w.add({ state: 'CREATING' });
    const r3 = await w.inject('POST', `/v1/agents/${settling}/channels/whatsapp/swap`, {});
    expect([r3.statusCode, r3.json()]).toEqual([409, { error: 'It is creating — wait for it to settle first.' }]);
    const r4 = await w.inject('POST', `/v1/agents/${id}/channels/whatsapp/swap`, {});
    expect([r4.statusCode, r4.json()]).toEqual([404, { error: 'Unknown channel.' }]);
    const r5 = await w.inject('POST', `/v1/agents/${id}/channels/discord/swap`, {});
    expect([r5.statusCode, r5.json()]).toEqual([409, { error: 'This agent has no Discord bot to change.' }]);
    await w.withApp(id, 'discord');
    const r6 = await w.inject('POST', `/v1/agents/${id}/channels/discord/swap`, {});
    expect([r6.statusCode, r6.json()]).toEqual([409, { error: 'No spare bot to move to. Park one under ⚙ Settings → Messaging, then try again.' }]);
    await w.park('discord');
    await w.secrets.delete(`discord-pool/${SPARE.discord}`);
    const r7 = await w.inject('POST', `/v1/agents/${id}/channels/discord/swap`, {});
    expect([r7.statusCode, r7.json()]).toEqual([409, { error: 'That parked bot has lost its token — delete it from the pool and park it again.' }]);
    await w.secrets.put(`discord-pool/${SPARE.discord}`, 'ok-bad');
    const r8 = await w.inject('POST', `/v1/agents/${id}/channels/discord/swap`, {});
    expect([r8.statusCode, r8.json()]).toEqual([400, { error: 'The spare bot: The platform refused it.' }]);
    await w.secrets.put(`discord-pool/${SPARE.discord}`, 'ok-good');
    const r9 = await w.inject('POST', `/v1/agents/${id}/channels/discord/swap`, {});
    expect([r9.statusCode, r9.json()]).toEqual([409, { error: 'That bot is already connected to an agent.' }]);
    expect(w.log.filter((l) => !l.startsWith('secrets.delete'))).toEqual([]);
  });

  it('judged again under the lock: its app changed, the spare gone, an agent that will not stop, busy', async () => {
    const w = await apps({ running: true });
    const cases: Array<[(id: string) => void, number, Record<string, unknown>]> = [
      [(id) => { w.store['db'].prepare(`UPDATE channels SET secret_ref = 'moved' WHERE agent_id = ? AND kind = 'discord'`).run(id); }, 409, { error: 'Its Discord bot changed meanwhile — look again, then try again.' }],
      [() => { w.store.deleteDiscordBot(SPARE.discord); }, 409, { error: 'That spare bot left the pool meanwhile — pick another one.' }],
      [() => { w.provider.status = async () => ({ phase: 'running' }) as never; }, 409, { error: 'It would not stop, so it stays on its Discord bot and the spare stays parked. Try again when its machine answers.' }],
      [(id) => { w.busy(id); }, 409, { error: TAKEN }],
    ];
    const realStatus = w.provider.status.bind(w.provider);
    for (const [meanwhile, status, body] of cases) {
      const id = await w.add();
      await w.withApp(id, 'discord');
      await w.park('discord');
      w.hooks.verifyGate = () => meanwhile(id);
      const r = await w.inject('POST', `/v1/agents/${id}/channels/discord/swap`, {});
      w.hooks.verifyGate = undefined;
      w.provider.status = realStatus;
      expect([r.statusCode, r.json()], JSON.stringify(body)).toEqual([status, body]);
      expect(w.secrets.map.has(`channel/${id}/discord/${SPARE.discord}`)).toBe(false);
      expect(w.events(id).filter(([e]) => e !== 'channel.stop_failed')).toEqual([]);
      w.store.deleteDiscordBot(SPARE.discord);
      w.store.deleteChannelForAgent(id, 'discord');
    }
  });

  it('the spare taken by another agent: just after its check, nothing is stopped; as it stops, the old bot stays and the agent comes back up; 409 both', async () => {
    const w = await apps({ running: true });
    const other = await w.add({ name: 'Recipe Box' });
    const takeSpare = () => w.store.insertChannel({ id: 'c-other', agentId: other, kind: 'discord', accountId: SPARE.discord, secretRef: `channel/${other}/discord`, deepLink: 'x', createdAt: 'now' } as never);
    const TAKEN_SPARE = { error: 'That spare bot was just taken by another agent — pick another one.' };
    await w.park('discord');
    // Taken once the check before the reservation had passed: refused before anything is stored or stopped.
    const a = await w.add();
    await w.withApp(a, 'discord');
    const find = w.store.findAgentUsingAccount.bind(w.store);
    w.store.findAgentUsingAccount = ((account: string, kind?: 'discord') => {
      const found = find(account, kind);
      if (account === SPARE.discord) { w.store.findAgentUsingAccount = find; takeSpare(); }
      return found;
    }) as never;
    const r1 = await w.inject('POST', `/v1/agents/${a}/channels/discord/swap`, {});
    w.store.findAgentUsingAccount = find;
    expect([r1.statusCode, r1.json()]).toEqual([409, TAKEN_SPARE]);
    expect(w.log).toEqual([]);
    expect(w.store.getAgent(a)?.state).toBe('RUNNING');
    expect(w.store.getChannelForAgent(a, 'discord')?.accountId).toBe(APP.discord);
    w.store.deleteChannelForAgent(other, 'discord');
    w.store.deleteChannelForAgent(a, 'discord');
    // Taken while it stopped: the row is not replaced (ChannelTakenError), the new token goes, and the old
    // bot's token copied to the pool's key for its park (HB-1752), the old bot stays, and the agent, stopped
    // for the handover, is brought back up (its handover hold let go).
    const b = await w.add();
    await w.withApp(b, 'discord');
    const stop = w.provider.stop;
    w.provider.stop = async (ref: string) => { w.provider.stop = stop; takeSpare(); return stop(ref); };
    const r2 = await w.inject('POST', `/v1/agents/${b}/channels/discord/swap`, {});
    expect([r2.statusCode, r2.json()]).toEqual([409, TAKEN_SPARE]);
    expect(w.log).toEqual(['stop']);
    expect([...w.secrets.map.keys()].some(ref => ref.startsWith(`discord-pool/${APP.discord}`))).toBe(false);
    expect(w.store.getDiscordBot(APP.discord)).toBeUndefined();
    expect(w.store.getChannelForAgent(b, 'discord')).toMatchObject({ accountId: APP.discord, secretRef: `channel/${b}/discord` });
    expect(w.store.getDiscordBot(SPARE.discord)).toBeDefined();
    expect(w.store.agentHold(b, 'bot-handover')).toBeUndefined();
    expect(w.events(b).filter(([e]) => e !== 'channel.stop_failed')).toEqual([]);
  });

  it('protects the replacement credential before stopping even when another startup sweeps', async () => {
    const w = await apps({ running: true });
    const id = await w.add();
    await w.withApp(id, 'discord');
    await w.park('discord');
    const stop = w.provider.stop.bind(w.provider);
    let removed: string[] | undefined;
    w.provider.stop = async runtime => {
      expect([...w.secrets.map.keys()]).not.toContain(`channel/${id}/discord/${SPARE.discord}`);
      removed = w.store.sweepOrphanBotSecrets();
      return stop(runtime);
    };
    const result = await w.inject('POST', `/v1/agents/${id}/channels/discord/swap`, {});
    expect(result.statusCode, result.body).toBe(200);
    expect(removed).toEqual([]);
    expect(await w.secrets.get(w.store.getChannelForAgent(id, 'discord')!.secretRef)).toBe('ok-spare');
  });

  it('stops it, swaps the row and parks the old bot, says goodbye on it, takes the spare, names it, marks the seam; 200 whole', async () => {
    const w = await apps({ running: true });
    const id = await w.add();
    await w.withApp(id, 'discord', { botName: 'Bot', servers: [{ id: '100', name: 'Home' }], rooms: { mode: 'members' } });
    w.store.bindMemberIdentity(id, OWNER, 'discord', '3000000000000000001');
    await w.park('discord', { priorChatIds: ['3000000000000000009'] });
    const r = await w.inject('POST', `/v1/agents/${id}/channels/discord/swap`, {});
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({
      swapped: true, from: APP.discord, to: SPARE.discord, told: 1, parked: true, rebuilding: true,
      channel: w.channelView('discord', { accountId: SPARE.discord, botName: 'Garden Helper', displayName: '@Garden Helper in Home', rooms: { mode: 'members' } }),
    });
    expect(w.log).toEqual([
      'stop',
      `secrets.delete discord-pool/${SPARE.discord}`,
      `secrets.delete channel/${id}/discord`,
      'dm 3000000000000000001: 📮 Garden Helper is moving to the bot “Spare”. Message that one from now on — this chat will stop answering. Everything it knows comes with it.',
      'rename discord Garden Helper',
      'announce user:3000000000000000001: 🏷 This bot is now named “Garden Helper”. Same agent, same chat — only the name changed.',
      'dm 3000000000000000009: — this bot is now “Garden Helper” —\n\nIt has been reassigned to a different agent. Anything above this line was a previous agent and no longer applies.',
    ]);
    expect(w.store.getChannelForAgent(id, 'discord')).toMatchObject({ accountId: SPARE.discord, secretRef: `channel/${id}/discord/${SPARE.discord}` });
    expect(w.store.getDiscordBot(APP.discord)).toMatchObject({ ownerId: OWNER, secretRef: `discord-pool/${APP.discord}` });
    // The rename tries to send through the stopped container before the queued rebuild can start it.
    expect(w.events(id).filter(([e]) => e !== 'members.announced')).toEqual([
      ['channel.swapped', { kind: 'discord', from: APP.discord, to: SPARE.discord, told: 1, parked: true }],
      ['channel.renamed', { kind: 'discord', name: 'Garden Helper', ok: true }],
      ['channel.reassigned_marked', { kind: 'discord', told: 1 }],
    ]);
    expect(w.events(id)).toContainEqual(['members.announced', { agentId: id, kind: 'discord', sent: 0, of: 1 }]);
  });

  describe('the old bot parked as the row changes, before the farewell (HB-1752)', () => {
    const PASTER = 'user-paster', AS_PASTER = { 'x-hatchabot-owner': PASTER };
    type AppsWorld = Awaited<ReturnType<typeof apps>>;
    /** An agent of the owner's on its pasted app (or a house bot it took from the pool), one person linked there, and a spare to move to. */
    const onApp = async (w: AppsWorld, kind: 'discord' | 'slack', house = false) => {
      const id = await w.add();
      await w.withApp(id, kind, { botName: 'Bot', servers: [{ id: '100', name: 'Home' }], ...(house ? { pooledShared: true, fromPool: true } : {}) });
      w.store.bindMemberIdentity(id, OWNER, kind, `${kind}-person`);
      await w.park(kind);
      return id;
    };
    /** The agent off the spare and the old bot out of the pool, so the next case starts as this one did. */
    const reset = (w: AppsWorld, id: string, kind: 'discord' | 'slack') => {
      w.store.deleteChannelForAgent(id, kind);
      w.store.deleteDiscordBot(APP[kind]);
      w.log.length = 0;
    };

    it('removing the parked spare before the farewell reads it leaves the farewell its credential', async () => {
      const w = await apps({ running: true });
      const id = await onApp(w, 'discord');
      const read = w.secrets.get.bind(w.secrets);
      let removed = false;
      w.secrets.get = async ref => {
        if (ref === w.store.getDiscordBot(APP.discord)?.secretRef) {
          const result = await w.inject('DELETE', `/v1/discord-bots/${APP.discord}`);
          expect(result.statusCode).toBe(200);
          removed = true;
        }
        return read(ref);
      };
      const done = await w.inject('POST', `/v1/agents/${id}/channels/discord/swap`, {});
      expect(removed).toBe(true);
      expect(done.json()).toMatchObject({ swapped: true, parked: true, told: 1 });
      expect([...w.secrets.map.values()]).not.toContain('ok-good');
    });

    it('a token of the old bot pasted while the farewell goes out: 409 "That bot is already parked.", the parked row as the swap wrote it; the farewell sent with the parked token', async () => {
      const w = await apps({ running: true });
      const theirs = await w.add({ ownerId: PASTER });
      for (const kind of ['discord', 'slack'] as const) {
        for (const house of [false, true]) {
          const label = `${kind}${house ? ', a house bot' : ''}`;
          const id = await onApp(w, kind, house);
          const entered = deferred(), gate = deferred();
          const dm = w.connectors[kind].dm!;
          /** The token each farewell went out with, and whether the agent's own key still held one then. */
          const sent: Array<[string, boolean]> = [];
          w.connectors[kind].dm = async (secret, to, text) => {
            sent.push([secret, w.secrets.map.has(`channel/${id}/${kind}`)]);
            entered.resolve();
            await gate.promise;
            return dm(secret, to, text);
          };
          const swap = Promise.resolve(w.inject('POST', `/v1/agents/${id}/channels/${kind}/swap`, {}));
          await entered.promise;
          const r = await w.inject('POST', `/v1/agents/${theirs}/channels/${kind}`, { token: 'ok-good' }, AS_PASTER);
          expect([r.statusCode, r.json()], label).toEqual([409, { error: 'That bot is already parked.' }]);
          expect(w.store.getChannelForAgent(theirs, kind), label).toBeUndefined();
          expect(w.secrets.map.has(`channel/${theirs}/${kind}`), label).toBe(false);
          const parked = w.store.getDiscordBot(APP[kind]);
          expect(parked, label).toMatchObject({ ownerId: house ? null : OWNER, secretRef: expect.stringContaining(`${kind}-pool/${APP[kind]}`), priorChatIds: [`${kind}-person`] });
          gate.resolve();
          const done = await swap;
          w.connectors[kind].dm = dm;
          expect([done.statusCode, done.json()], label).toMatchObject([200, { swapped: true, from: APP[kind], to: SPARE[kind], told: 1, parked: true }]);
          // The old bot's token, read from the pool's key: the agent's own was gone by then.
          expect(sent, label).toEqual([['ok-good', false]]);
          expect(w.store.getDiscordBot(APP[kind]), label).toEqual(parked);
          expect(w.secrets.map.get(w.store.getDiscordBot(APP[kind])!.secretRef), label).toBe('ok-good');
          reset(w, id, kind);
        }
      }
      expect(w.events(theirs)).toEqual([]);
    });

    it('a token of the old bot pasted while its token is copied to the pool, before its row changes: still worn, so refused as connected; then parked by the swap as its owner\'s', async () => {
      const w = await apps({ running: true });
      const theirs = await w.add({ ownerId: PASTER });
      for (const kind of ['discord', 'slack'] as const) {
        const label = kind === 'slack' ? 'Slack' : 'Discord';
        const id = await onApp(w, kind);
        const entered = deferred(), gate = deferred();
        const get = w.secrets.get.bind(w.secrets);
        w.secrets.get = async ref => {
          if (ref === `channel/${id}/${kind}`) { entered.resolve(); await gate.promise; }
          return get(ref);
        };
        const swap = Promise.resolve(w.inject('POST', `/v1/agents/${id}/channels/${kind}/swap`, {}));
        await entered.promise;
        const r = await w.inject('POST', `/v1/agents/${theirs}/channels/${kind}`, { token: 'ok-good' }, AS_PASTER);
        expect([r.statusCode, r.json()], kind).toEqual([409, { error: `That ${label} app is already connected to another agent on this machine. Each agent needs its own app.` }]);
        expect(w.store.getChannelForAgent(id, kind)?.accountId, kind).toBe(APP[kind]);
        gate.resolve();
        const done = await swap;
        w.secrets.get = get;
        expect([done.statusCode, done.json()], kind).toMatchObject([200, { swapped: true, told: 1, parked: true }]);
        expect(w.store.getDiscordBot(APP[kind]), kind).toMatchObject({ ownerId: OWNER, secretRef: expect.stringContaining(`${kind}-pool/${APP[kind]}`) });
        expect(w.store.getChannelForAgent(theirs, kind), kind).toBeUndefined();
        reset(w, id, kind);
      }
    });

    it('a park that fails: the swap goes on, the farewell from the agent\'s own key, which then goes; nothing parked, nothing left under the pool\'s key, `channel.park_failed`', async () => {
      const w = await apps({ running: true });
      // The pool's key refused (the token never copied), and the row refused once the token is copied.
      for (const how of ['key', 'row'] as const) {
        const id = await onApp(w, 'discord');
        const put = w.secrets.putWithRow.bind(w.secrets);
        const upsert = w.store.upsertDiscordBot.bind(w.store);
        if (how === 'key') {
          w.secrets.putWithRow = (...args) => { if (args[1].startsWith(`discord-pool/${APP.discord}`)) throw new Error('the store is full'); return put(...args); };
        } else {
          w.store.upsertDiscordBot = ((row: Parameters<typeof upsert>[0]) => { if (row.applicationId === APP.discord) throw new Error('the database is locked'); return upsert(row); }) as typeof upsert;
        }
        const r = await w.inject('POST', `/v1/agents/${id}/channels/discord/swap`, {});
        w.secrets.putWithRow = put;
        w.store.upsertDiscordBot = upsert;
        expect([r.statusCode, r.json()], how).toMatchObject([200, { swapped: true, from: APP.discord, to: SPARE.discord, told: 1, parked: false }]);
        expect(w.store.getDiscordBot(APP.discord), how).toBeUndefined();
        expect([...w.secrets.map.keys()].some(ref => ref.startsWith(`discord-pool/${APP.discord}`)), how).toBe(false);
        expect(w.secrets.map.has(`channel/${id}/discord`), how).toBe(false);
        const farewell = w.log.findIndex((l) => l.startsWith('dm discord-person: 📮'));
        expect(farewell, how).toBeGreaterThan(-1);
        expect(w.log.indexOf(`secrets.delete channel/${id}/discord`), how).toBeGreaterThan(farewell);
        expect(w.events(id), how).toContainEqual(['channel.park_failed', { kind: 'discord', error: expect.stringContaining(how === 'key' ? 'the store is full' : 'the database is locked') }]);
        reset(w, id, 'discord');
      }
    });

    it('an agent whose own key is the pool\'s (a row an older release wrote): taken as it stops, its token stays; swapped, the new spare version holds the token for the farewell; its park refused at the row, the key goes after the farewell', async () => {
      const w = await apps({ running: true });
      const other = await w.add({ name: 'Recipe Box' });
      const key = `discord-pool/${APP.discord}`;
      const onPoolKey = async () => {
        const id = await w.add();
        await w.secrets.put(key, 'ok-good');
        w.store.insertChannel({ id: `c-${id}-discord`, agentId: id, kind: 'discord', accountId: APP.discord, secretRef: key, deepLink: 'https://x/discord', createdAt: 'now', settings: { botName: 'Bot', servers: [{ id: '100', name: 'Home' }] } } as never);
        w.store.bindMemberIdentity(id, OWNER, 'discord', 'discord-person');
        return id;
      };
      await w.park('discord');
      // The spare taken by another agent while this one stopped: the row is not replaced, and the copy
      // the park staged is not deleted, as it is the key this agent's row still names.
      const a = await onPoolKey();
      const stop = w.provider.stop;
      w.provider.stop = async (ref: string) => {
        w.provider.stop = stop;
        w.store.insertChannel({ id: 'c-other', agentId: other, kind: 'discord', accountId: SPARE.discord, secretRef: `channel/${other}/discord`, deepLink: 'x', createdAt: 'now' } as never);
        return stop(ref);
      };
      const r1 = await w.inject('POST', `/v1/agents/${a}/channels/discord/swap`, {});
      expect([r1.statusCode, r1.json()]).toEqual([409, { error: 'That spare bot was just taken by another agent — pick another one.' }]);
      expect(w.store.getChannelForAgent(a, 'discord')).toMatchObject({ accountId: APP.discord, secretRef: key });
      expect(w.secrets.map.get(key)).toBe('ok-good');
      expect(w.log).not.toContain(`secrets.delete ${key}`);
      w.store.deleteChannelForAgent(other, 'discord');
      w.store.deleteChannelForAgent(a, 'discord');
      w.log.length = 0;
      // Swapped on a separate backend: the spare owns its new key and sends the farewell.
      const b = await onPoolKey();
      const r2 = await w.inject('POST', `/v1/agents/${b}/channels/discord/swap`, {});
      expect([r2.statusCode, r2.json()]).toMatchObject([200, { swapped: true, from: APP.discord, to: SPARE.discord, told: 1, parked: true }]);
      expect(w.store.getDiscordBot(APP.discord)).toMatchObject({ ownerId: OWNER });
      expect(w.secrets.map.get(w.store.getDiscordBot(APP.discord)!.secretRef)).toBe('ok-good');
      expect(w.secrets.map.has(key)).toBe(false);
      expect(w.log.some((l) => l.startsWith('dm discord-person: 📮'))).toBe(true);
      w.store.deleteChannelForAgent(b, 'discord');
      w.store.deleteDiscordBot(APP.discord);
      w.log.length = 0;
      // Its park refused at the row: the bot is let go as on main, the farewell from that key, then the key
      // goes, as no row names it now.
      await w.park('discord');
      const c = await onPoolKey();
      const upsert = w.store.upsertDiscordBot.bind(w.store);
      w.store.upsertDiscordBot = ((row: Parameters<typeof upsert>[0]) => { if (row.applicationId === APP.discord) throw new Error('the database is locked'); return upsert(row); }) as typeof upsert;
      const r3 = await w.inject('POST', `/v1/agents/${c}/channels/discord/swap`, {});
      w.store.upsertDiscordBot = upsert;
      expect([r3.statusCode, r3.json()]).toMatchObject([200, { swapped: true, from: APP.discord, to: SPARE.discord, told: 1, parked: false }]);
      expect(w.store.getDiscordBot(APP.discord)).toBeUndefined();
      expect(w.secrets.map.has(key)).toBe(false);
      const farewell = w.log.findIndex((l) => l.startsWith('dm discord-person: 📮'));
      expect(farewell).toBeGreaterThan(-1);
      expect(w.log.indexOf(`secrets.delete ${key}`)).toBeGreaterThan(farewell);
      expect(w.events(c)).toContainEqual(['channel.park_failed', { kind: 'discord', error: expect.stringContaining('the database is locked') }]);
    });

    it('a pool row of the worn bot already names the pool\'s key (a swap onto it cut off before it took it out of the pool): taken as it stops, that key and that row are kept; and, the agent\'s own key that one, its park refused at the row, kept too', async () => {
      const w = await apps({ running: true });
      const other = await w.add({ name: 'Recipe Box' });
      const key = `discord-pool/${APP.discord}`;
      const id = await onApp(w, 'discord');
      await w.secrets.put(key, 'ok-good');
      w.store.upsertDiscordBot({ applicationId: APP.discord, botName: 'Bot', secretRef: key, ownerId: OWNER, servers: [{ id: '100', name: 'Home' }], warnings: [], addedAt: 'now', kind: 'discord' } as never);
      const lingering = w.store.getDiscordBot(APP.discord);
      const stop = w.provider.stop;
      w.provider.stop = async (ref: string) => {
        w.provider.stop = stop;
        w.store.insertChannel({ id: 'c-other', agentId: other, kind: 'discord', accountId: SPARE.discord, secretRef: `channel/${other}/discord`, deepLink: 'x', createdAt: 'now' } as never);
        return stop(ref);
      };
      const r = await w.inject('POST', `/v1/agents/${id}/channels/discord/swap`, { pooled: SPARE.discord });
      expect([r.statusCode, r.json()]).toEqual([409, { error: 'That spare bot was just taken by another agent — pick another one.' }]);
      expect(w.store.getChannelForAgent(id, 'discord')).toMatchObject({ accountId: APP.discord, secretRef: `channel/${id}/discord` });
      expect(w.store.getDiscordBot(APP.discord)).toEqual(lingering);
      expect(w.secrets.map.get(key)).toBe('ok-good');
      expect(w.log).not.toContain(`secrets.delete ${key}`);
      w.store.deleteChannelForAgent(other, 'discord');
      w.store.deleteChannelForAgent(id, 'discord');
      // An agent whose own key is that key (an older release's row), its park refused at the row: the bot is
      // let go, but the key stays for the pool row that names it.
      const d = await w.add();
      w.store.insertChannel({ id: `c-${d}-discord`, agentId: d, kind: 'discord', accountId: APP.discord, secretRef: key, deepLink: 'https://x/discord', createdAt: 'now', settings: { botName: 'Bot' } } as never);
      w.store.bindMemberIdentity(d, OWNER, 'discord', 'discord-person');
      const upsert = w.store.upsertDiscordBot.bind(w.store);
      w.store.upsertDiscordBot = ((row: Parameters<typeof upsert>[0]) => { if (row.applicationId === APP.discord) throw new Error('the database is locked'); return upsert(row); }) as typeof upsert;
      const r2 = await w.inject('POST', `/v1/agents/${d}/channels/discord/swap`, { pooled: SPARE.discord });
      w.store.upsertDiscordBot = upsert;
      expect([r2.statusCode, r2.json()]).toMatchObject([200, { swapped: true, from: APP.discord, to: SPARE.discord, told: 1, parked: false }]);
      expect(w.store.getDiscordBot(APP.discord)).toEqual(lingering);
      expect(w.secrets.map.get(key)).toBe('ok-good');
      expect(w.log).not.toContain(`secrets.delete ${key}`);
    });

    it('nothing awaited between the row that takes the old bot off and the row that parks it: at the swap\'s next await the bot is parked', async () => {
      const w = await apps({ running: true });
      for (const kind of ['discord', 'slack'] as const) {
        const id = await onApp(w, kind);
        const replace = w.store.replaceChannelRow.bind(w.store);
        /** Whether the old bot was worn or parked when the swap first yielded after its row changed. */
        let held: boolean | undefined;
        w.store.replaceChannelRow = ((...args: Parameters<typeof replace>) => {
          replace(...args);
          // Runs before anything the swap awaits next: any await between the two writes finds the bot neither.
          queueMicrotask(() => { held = !!w.store.getDiscordBot(APP[kind]) || !!w.store.findAgentUsingAccount(APP[kind], kind); });
        }) as typeof replace;
        const r = await w.inject('POST', `/v1/agents/${id}/channels/${kind}/swap`, {});
        w.store.replaceChannelRow = replace;
        expect([r.statusCode, r.json()], kind).toMatchObject([200, { swapped: true, from: APP[kind], to: SPARE[kind], parked: true }]);
        expect(held, kind).toBe(true);
        reset(w, id, kind);
      }
    });
  });
});

describe('PATCH /v1/agents/:id/channels/:kind: where an app answers', () => {
  it('refuses, in this order: not theirs, an unknown app, no app, an operation on disk, busy, a mode, a room id, nobody linked', async () => {
    const w = await apps();
    const id = await w.add();
    expect((await w.inject('PATCH', `/v1/agents/${id}/channels/slack`, { rooms: { mode: 'off' } }, { 'x-hatchabot-owner': 'user-stranger' })).statusCode).toBe(404);
    const op = w.holdOperation(id);
    const r1 = await w.inject('PATCH', `/v1/agents/${id}/channels/telegram`, { rooms: { mode: 'off' } });
    expect([r1.statusCode, r1.json()]).toEqual([404, { error: 'Unknown channel.' }]);
    const r2 = await w.inject('PATCH', `/v1/agents/${id}/channels/slack`, { rooms: { mode: 'off' } });
    expect([r2.statusCode, r2.json()]).toEqual([404, { error: 'It has no Slack.' }]);
    await w.withApp(id, 'slack');
    await w.withApp(id, 'discord');
    const r3 = await w.inject('PATCH', `/v1/agents/${id}/channels/slack`, { rooms: { mode: 'off' } });
    expect([r3.statusCode, r3.json()]).toEqual([409, op]);
    w.store['db'].prepare(`DELETE FROM operations`).run();
    const release = w.busy(id);
    const r4 = await w.inject('PATCH', `/v1/agents/${id}/channels/slack`, { rooms: { mode: 'nonsense' } });
    expect([r4.statusCode, r4.json()]).toEqual([409, { error: BUSY }]);
    release();
    expect((await w.inject('PATCH', `/v1/agents/${id}/channels/slack`, { rooms: { mode: 'everyone' } })).json()).toEqual({ error: 'Choose off, every channel it is in, or one channel by its ID.' });
    expect((await w.inject('PATCH', `/v1/agents/${id}/channels/discord`, {})).json()).toEqual({ error: 'Choose off, every server it is in, or one server by its ID.' });
    expect((await w.inject('PATCH', `/v1/agents/${id}/channels/slack`, { rooms: { mode: 'room', roomId: '#general' } })).json()).toEqual({ error: 'Give the channel ID (it starts with C and is at the end of the channel\'s link), not its name.' });
    expect((await w.inject('PATCH', `/v1/agents/${id}/channels/discord`, { rooms: { mode: 'room', roomId: 'Home' } })).json()).toEqual({ error: 'Give the server ID (a long number: right-click the server with Developer Mode on → Copy Server ID).' });
    const r5 = await w.inject('PATCH', `/v1/agents/${id}/channels/discord`, { rooms: { mode: 'members' } });
    expect([r5.statusCode, r5.json()]).toEqual([409, { error: 'Link yourself first: send the bot a direct message and approve it under Discord ("That\'s me"). Then choose where it answers.' }]);
    expect(w.events(id)).toEqual([]);
  });

  it('stores the rooms with the rest of its settings, says it on the timeline, and owes a stopped agent its rebuild', async () => {
    const w = await apps();
    const id = await w.add();
    await w.withApp(id, 'discord', { botName: 'Bot', team: 'Home', servers: [{ id: '100', name: 'Home' }], displayName: '@Bot in Home' });
    w.store.bindMemberIdentity(id, OWNER, 'discord', '3000000000000000001');
    const r = await w.inject('PATCH', `/v1/agents/${id}/channels/discord`, { rooms: { mode: 'room', roomId: ' 123456789012345678 ' } });
    expect([r.statusCode, r.json()]).toEqual([200, { ...w.channelView('discord', { rooms: { mode: 'room', roomId: '123456789012345678' } }), addToServerUrl: undefined, atNextStart: true }]);
    expect(w.store.getChannelForAgent(id, 'discord')?.settings).toEqual({ botName: 'Bot', team: 'Home', servers: [{ id: '100', name: 'Home' }], displayName: '@Bot in Home', rooms: { mode: 'room', roomId: '123456789012345678' } });
    const off = await w.inject('PATCH', `/v1/agents/${id}/channels/discord`, { rooms: { mode: 'off' } });
    expect(off.json().rooms).toEqual({ mode: 'off' });
    expect(w.events(id)).toEqual([['channel.rooms', { kind: 'discord', mode: 'room' }], ['channel.rooms', { kind: 'discord', mode: 'off' }]]);
  });
});

describe('DELETE /v1/agents/:id/channels/:kind: taking an app away', () => {
  it('refuses, in this order: not theirs, an unknown app, no app, an operation on disk, busy', async () => {
    const w = await apps();
    const id = await w.add();
    expect((await w.inject('DELETE', `/v1/agents/${id}/channels/slack`, undefined, { 'x-hatchabot-owner': 'user-stranger' })).statusCode).toBe(404);
    const op = w.holdOperation(id);
    w.busy(id);
    expect((await w.inject('DELETE', `/v1/agents/${id}/channels/telegram`)).json()).toEqual({ error: 'Unknown channel.' });
    expect((await w.inject('DELETE', `/v1/agents/${id}/channels/slack`)).json()).toEqual({ error: 'It has no Slack.' });
    await w.withApp(id, 'slack');
    const r1 = await w.inject('DELETE', `/v1/agents/${id}/channels/slack`);
    expect([r1.statusCode, r1.json()]).toEqual([409, op]);
    w.store['db'].prepare(`DELETE FROM operations`).run();
    const r2 = await w.inject('DELETE', `/v1/agents/${id}/channels/slack`);
    expect([r2.statusCode, r2.json()]).toEqual([409, { error: BUSY }]);
  });

  it('judged under the lock: its app changed, an agent that will not stop, busy', async () => {
    const w = await apps({ running: true });
    const realStatus = w.provider.status.bind(w.provider);
    const a = await w.add();
    await w.withApp(a, 'discord');
    w.provider.status = async () => ({ phase: 'running' }) as never;
    const r1 = await w.inject('DELETE', `/v1/agents/${a}/channels/discord`);
    expect([r1.statusCode, r1.json()]).toEqual([409, { error: 'Its runtime could not be confirmed stopped. The bot is still connected; try again when its machine answers.' }]);
    w.provider.status = realStatus;
    expect(w.events(a).map(([e]) => e)).toEqual(['channel.stop_failed']);
    expect(w.store.getChannelForAgent(a, 'discord')).toBeDefined();
    // Its app changed between the check and the reservation (a swap from another tab): that bot stays.
    w.log.length = 0;
    const b = await w.add();
    await w.withApp(b, 'slack');
    meanwhile.set(b, () => { w.store['db'].prepare(`UPDATE channels SET account_id = 'U0OTHER' WHERE agent_id = ? AND kind = 'slack'`).run(b); });
    const r2 = await w.inject('DELETE', `/v1/agents/${b}/channels/slack`);
    expect([r2.statusCode, r2.json()]).toEqual([409, { error: 'Its Slack bot changed meanwhile — look again before removing it.' }]);
    expect(w.store.getChannelForAgent(b, 'slack')?.accountId).toBe('U0OTHER');
    // Another change took the reservation in the same gap.
    const c = await w.add();
    await w.withApp(c, 'slack');
    meanwhile.set(c, () => { w.busy(c); });
    const r3 = await w.inject('DELETE', `/v1/agents/${c}/channels/slack`);
    expect([r3.statusCode, r3.json()]).toEqual([409, { error: BUSY }]);
    expect(w.store.getChannelForAgent(c, 'slack')?.accountId).toBe(APP.slack);
    expect(w.log).toEqual([]);
    for (const id of [b, c]) expect(w.events(id)).toEqual([]);
  });

  it('stops it, says goodbye, parks the bot, removes the row; 202 with the rebuild', async () => {
    const w = await apps({ running: true });
    const id = await w.add();
    await w.withApp(id, 'discord');
    w.store.bindMemberIdentity(id, OWNER, 'discord', '3000000000000000001');
    const r = await w.inject('DELETE', `/v1/agents/${id}/channels/discord`);
    expect([r.statusCode, r.json()]).toEqual([202, { removed: 'discord', parked: true }]);
    expect(w.log).toEqual([
      'stop',
      'dm 3000000000000000001: 👋 Garden Helper no longer answers on Discord. Its owner took it off Discord; it is not gone. Reach it another way, or ask its owner.',
      `secrets.delete channel/${id}/discord`,
    ]);
    expect(w.store.getChannelForAgent(id, 'discord')).toBeUndefined();
    expect(w.store.getDiscordBot(APP.discord)).toMatchObject({ ownerId: OWNER, priorChatIds: ['3000000000000000001'] });
    expect(w.events(id)).toEqual([
      ['channel.detached', { kind: 'discord', accountId: APP.discord, parked: true, told: 1 }],
      ['channel.allowlist_scrubbed', { agentId: id, kind: 'discord', removed: 0 }],
    ]);
  });

  it.each(['discord', 'slack'] as const)('a refused %s spare insert cleans up only its own credential (HB-1807)', async kind => {
    const w = await apps();
    const ref = `${kind}-pool/${APP[kind]}`;
    for (const previous of [undefined, 'previous spare credential']) {
      const id = await w.add();
      await w.withApp(id, kind);
      if (previous) {
        await w.secrets.put(ref, previous);
        w.store.upsertDiscordBot({ applicationId: APP[kind], secretRef: ref, ownerId: OWNER, kind, addedAt: 'now', warnings: [], servers: [] });
      }
      const refuse = vi.spyOn(w.store, 'upsertDiscordBot').mockImplementation(() => { throw new Error('refused insert'); });
      const reply = await w.inject('DELETE', `/v1/agents/${id}/channels/${kind}`);
      expect(reply.json()).toMatchObject({ removed: kind, parked: false });
      expect([...w.secrets.map.entries()].filter(([key]) => key.startsWith(ref))).toEqual(previous ? [[ref, previous]] : []);
      expect(w.secrets.map.has(`channel/${id}/${kind}`)).toBe(false);
      expect(w.store.getDiscordBot(APP[kind])?.secretRef).toBe(previous && ref);
      refuse.mockRestore();
    }
  });

  it('keeps the spare credential when an older channel and its spare share a key (HB-1807)', async () => {
    const w = await apps();
    const id = await w.add();
    await w.park('slack');
    const ref = `slack-pool/${SPARE.slack}`;
    w.store.insertChannel({ id: 'old-slack', agentId: id, kind: 'slack', accountId: SPARE.slack, secretRef: ref, deepLink: 'x', createdAt: 'now' });
    vi.spyOn(w.store, 'upsertDiscordBot').mockImplementation(() => { throw new Error('refused insert'); });
    const reply = await w.inject('DELETE', `/v1/agents/${id}/channels/slack`);
    expect(reply.json()).toMatchObject({ removed: 'slack', parked: false });
    expect(w.store.getDiscordBot(SPARE.slack)?.secretRef).toBe(ref);
    expect(w.secrets.map.get(ref)).toBe('ok-spare');
  });

  it.each(['archive', 'delete'])('%s preserves a legacy spare and its exact credential after a refused park', async action => {
    const w = await apps();
    const id = await w.add();
    await w.park('slack');
    const spare = w.store.getDiscordBot(SPARE.slack)!;
    w.store.insertChannel({ id: 'legacy', agentId: id, kind: 'slack', accountId: SPARE.slack, secretRef: spare.secretRef, deepLink: 'x', createdAt: 'now' });
    vi.spyOn(w.store, 'upsertDiscordBot').mockImplementation(() => { throw new Error('refused insert'); });
    const reply = action === 'archive' ? await w.inject('POST', `/v1/agents/${id}/archive`, {})
      : await w.inject('DELETE', `/v1/agents/${id}?recycleBot=1`);
    expect(reply.statusCode, reply.body).toBeLessThan(300);
    expect(w.store.getAgent(id)?.state).toBe(action === 'archive' ? 'ARCHIVED' : 'DELETED');
    expect(w.store.getDiscordBot(SPARE.slack)).toEqual(spare);
    expect(await w.secrets.get(spare.secretRef)).toBe('ok-spare');
    if (action === 'archive') {
      const event = w.store.listEvents([id], 100).find(e => e.event === 'channel.park_failed')!;
      expect(eventLabel(event.event, event.detail)).toBe('slack bot could not be parked');
      expect(w.events(id)).toContainEqual(['channel.detached', expect.objectContaining({ kind: 'slack', parked: false, archived: true })]);
    }
  });

  it.each(['archive', 'delete'])('%s keeps another agent from taking a legacy spare used on the other Docker', async action => {
    const w = await apps();
    const id = await w.add(), next = await w.add();
    await w.park('slack');
    const spare = w.store.getDiscordBot(SPARE.slack)!;
    w.store.insertChannel({ id: 'legacy', agentId: id, kind: 'slack', accountId: SPARE.slack, secretRef: spare.secretRef, deepLink: 'x', createdAt: 'now' });
    w.store.setAgentHold(id, DOCKER_HOLD, JSON.stringify({ was: 'STOPPED', at: '2026-12-01' }));
    w.store.rawDb().exec("CREATE TRIGGER refuse_park BEFORE INSERT ON discord_bots BEGIN SELECT RAISE(ABORT, 'refused insert'); END");
    const run = () => action === 'archive' ? w.inject('POST', `/v1/agents/${id}/archive`, {}) : w.inject('DELETE', `/v1/agents/${id}`);
    const takeSpare = () => w.inject('POST', `/v1/agents/${next}/channels/slack`, { pooled: SPARE.slack });
    w.store.rawDb().exec("CREATE TRIGGER refuse_reservation BEFORE UPDATE OF archived_for ON discord_bots BEGIN SELECT RAISE(ABORT, 'refused reservation'); END");
    const refused = await run();
    expect(refused.statusCode).toBe(502);
    expect(w.store.getChannelForAgent(id, 'slack')?.secretRef).toBe(spare.secretRef);
    expect(await w.secrets.get(spare.secretRef)).toBe('ok-spare');
    expect((await takeSpare()).statusCode).toBeGreaterThanOrEqual(400);
    w.store.rawDb().exec('DROP TRIGGER refuse_reservation');
    const reply = await run();
    expect(reply.statusCode, reply.body).toBeLessThan(300);
    const take = await takeSpare();
    expect(take.statusCode).toBe(action === 'archive' ? 409 : 404);
    expect(w.store.getChannelForAgent(next, 'slack')).toBeUndefined();
    if (action === 'archive') {
      expect(w.store.getDiscordBot(SPARE.slack)?.archivedFor).toBe(id);
      expect(await w.secrets.get(spare.secretRef)).toBe('ok-spare');
    } else expect(w.store.getDiscordBot(SPARE.slack)).toBeUndefined();
  });

  it('a stopped agent owes its rebuild; a bot that cannot be parked has its token discarded', async () => {
    const w = await apps();
    const id = await w.add();
    w.store.insertChannel({ id: 'c-lost', agentId: id, kind: 'slack', accountId: APP.slack, secretRef: `channel/${id}/slack`, deepLink: 'x', createdAt: 'now' } as never);
    const r = await w.inject('DELETE', `/v1/agents/${id}/channels/slack`);
    expect([r.statusCode, r.json()]).toEqual([202, { removed: 'slack', parked: false, atNextStart: true }]);
    expect(w.log).toEqual(['stop', `secrets.delete channel/${id}/slack`]);
    expect(w.events(id)).toEqual([
      ['channel.park_failed', { kind: 'slack', error: expect.stringContaining('No secret stored under ref') }],
      ['channel.detached', { kind: 'slack', accountId: APP.slack, parked: false, told: 0 }],
      ['channel.allowlist_scrubbed', { agentId: id, kind: 'slack', removed: 0 }],
    ]);
  });
});

// ---- the sign-in throttle a pasted token is checked under ---------------------

describe('a pasted token is checked under the sign-in throttle', () => {
  const withLimit = async (body: () => Promise<void>) => {
    const prev = process.env.HATCHABOT_LOGIN_FAILS_PER_WINDOW;
    process.env.HATCHABOT_LOGIN_FAILS_PER_WINDOW = '2';
    _resetLoginThrottle();
    try { await body(); } finally {
      _resetLoginThrottle();
      if (prev === undefined) delete process.env.HATCHABOT_LOGIN_FAILS_PER_WINDOW; else process.env.HATCHABOT_LOGIN_FAILS_PER_WINDOW = prev;
    }
  };

  it('the channels service words the 429, a deleted agent and the management agent as the routes do', () => {
    expect(SERVICE_THROTTLED).toBe(TOKEN_CHECK_THROTTLED);
    expect(SERVICE_GONE).toBe(AGENT_GONE);
    expect(PAIRING_OPS_ALONE).toBe(OPS_ALONE);
  });

  it('Telegram: each refused token counts; past the limit a token is not checked (429), and a bot from the pool still comes', async () => withLimit(async () => {
    const w = await telegram();
    const id = await w.add();
    let asked = 0;
    w.hooks.getMe = () => { asked++; return { status: 401, body: { ok: false, description: 'Unauthorized' } }; };
    expect((await w.inject('POST', `/v1/agents/${id}/telegram`, { token: '42:made-up-token' })).statusCode).toBe(400);
    expect((await w.inject('POST', `/v1/agents/${id}/telegram`, { token: '42:made-up-token' })).statusCode).toBe(400);
    const r = await w.inject('POST', `/v1/agents/${id}/telegram`, { token: '42:made-up-token' });
    expect([r.statusCode, r.json()]).toEqual([429, { error: TOKEN_CHECK_THROTTLED }]);
    expect(asked).toBe(2);
    expect((await w.inject('POST', `/v1/agents/${id}/telegram`, {})).statusCode).toBe(202);
  }));

  it('Slack and Discord: a refused token counts, a busy platform does not, a parked bot is never throttled', async () => withLimit(async () => {
    const w = await apps();
    const id = await w.add();
    for (let i = 0; i < 3; i++) expect((await w.inject('POST', `/v1/agents/${id}/channels/discord`, { token: 'ok-busy' })).json()).toEqual({ error: 'The platform is busy.' });
    expect((await w.inject('POST', `/v1/agents/${id}/channels/discord`, { token: 'ok-bad' })).statusCode).toBe(400);
    expect((await w.inject('POST', `/v1/agents/${id}/channels/discord`, { token: 'ok-bad' })).statusCode).toBe(400);
    const r = await w.inject('POST', `/v1/agents/${id}/channels/discord`, { token: 'ok-good' });
    expect([r.statusCode, r.json()]).toEqual([429, { error: TOKEN_CHECK_THROTTLED }]);
    await w.park('discord');
    expect((await w.inject('POST', `/v1/agents/${id}/channels/discord`, { pooled: 'first' })).statusCode).toBe(202);
  }));

  it('Telegram\'s pool: each refused token counts; past the limit a token is not checked (429)', async () => withLimit(async () => {
    const w = await telegram();
    let asked = 0;
    w.hooks.getMe = () => { asked++; return { status: 401, body: { ok: false, description: 'Unauthorized' } }; };
    expect((await w.inject('POST', '/v1/pool', { token: '42:made-up-token' })).statusCode).toBe(400);
    expect((await w.inject('POST', '/v1/pool', { token: '42:made-up-token' })).statusCode).toBe(400);
    const r = await w.inject('POST', '/v1/pool', { token: '42:made-up-token' });
    expect([r.statusCode, r.json()]).toEqual([429, { error: TOKEN_CHECK_THROTTLED }]);
    expect(asked).toBe(2);
    expect(w.log).toEqual([]);
  }));

  it('the Slack and Discord pools: a refused token counts, a busy platform does not; past the limit a bot is not parked (429)', async () => withLimit(async () => {
    const w = await apps();
    for (let i = 0; i < 3; i++) expect((await w.inject('POST', '/v1/discord-bots', { token: 'ok-busy' })).json()).toEqual({ error: 'The platform is busy.' });
    expect((await w.inject('POST', '/v1/slack-apps', { token: 'ok-bad' })).statusCode).toBe(400);
    expect((await w.inject('POST', '/v1/discord-bots', { token: 'ok-bad' })).statusCode).toBe(400);
    const r = await w.inject('POST', '/v1/discord-bots', { token: 'ok-good' });
    expect([r.statusCode, r.json()]).toEqual([429, { error: TOKEN_CHECK_THROTTLED }]);
    expect(w.store.getDiscordBot(APP.discord)).toBeUndefined();
  }));
});

// ---- the spare pools ------------------------------------------------------------

/** Who is not the machine's owner: another account on it, with no agent of its own here. */
const STRANGER = { 'x-hatchabot-owner': 'user-stranger' };

describe('Telegram\'s spare bots: POST /v1/pool, DELETE /v1/pool/:username, POST /v1/pool/:username/recheck', () => {
  /** The pool's roster as its list() gives it, and its removal (which refuses a bot named `poolleased`). */
  const roster = (w: Awaited<ReturnType<typeof telegram>>, rows: Array<{ username: string; ownerId?: string; leasedTo?: string }>) => {
    w.pool.list = () => rows.map((r) => ({ ...r, secretRef: `telegram/bot/${r.username}` }));
    w.pool.removeFromPool = async (u: string) => {
      w.log.push(`removeFromPool ${u}`);
      if (u === 'poolleased') throw new Error('@poolleased is leased to an agent; it cannot be removed.');
    };
  };

  it('parking one refuses, in this order: a house bot from anyone but the machine owner, no token, a blank one, a refused one, a bot an agent wears', async () => {
    const w = await telegram();
    const r1 = await w.inject('POST', '/v1/pool', { token: '42:made-up-token', shared: true }, STRANGER);
    expect([r1.statusCode, r1.json()]).toEqual([403, { error: 'Only the account that set up this machine can donate a bot to the shared pool. Leave it unshared and it stays yours.' }]);
    for (const body of [{}, { token: 42 }, { token: '' }, { token: '42:made-up-token', shared: 'yes' }, { token: '   ' }]) {
      const r = await w.inject('POST', '/v1/pool', body);
      expect([r.statusCode, r.json()], JSON.stringify(body)).toEqual([400, { error: 'Paste a bot token from @BotFather.' }]);
    }
    w.hooks.getMe = () => ({ status: 401, body: { ok: false, description: 'Unauthorized' } });
    const r2 = await w.inject('POST', '/v1/pool', { token: '42:made-up-token' });
    expect([r2.statusCode, r2.json()]).toEqual([400, { error: "That token didn't work. Copy the whole line BotFather sent you." }]);
    const other = await w.add({ name: 'Recipe Box' });
    await w.withBot(other, 'otherbot');
    w.hooks.getMe = () => ({ status: 200, body: { ok: true, result: { username: 'otherbot' } } });
    const r3 = await w.inject('POST', '/v1/pool', { token: '42:made-up-token' });
    expect([r3.statusCode, r3.json()]).toEqual([409, { error: '@otherbot is the live identity of agent "Recipe Box" — it can\'t also sit in the pool.' }]);
    // Named to its owner and to the machine owner, who is shown every name; to anyone else, not (HB-1744 review).
    const r3s = await w.inject('POST', '/v1/pool', { token: '42:made-up-token' }, STRANGER);
    expect([r3s.statusCode, r3s.json()]).toEqual([409, { error: '@otherbot is the live identity of another agent on this machine — it can\'t also sit in the pool.' }]);
    w.store['db'].prepare(`UPDATE agents SET owner_id = 'user-other' WHERE id = ?`).run(other);
    for (const who of [H, { 'x-hatchabot-owner': 'user-other' }]) {
      const r = await w.inject('POST', '/v1/pool', { token: '42:made-up-token' }, who);
      expect([r.statusCode, r.json()], JSON.stringify(who)).toEqual([r3.statusCode, r3.json()]);
    }
    // Telegram not answering is not the token's fault: the request fails, nothing is parked.
    w.hooks.getMe = () => { throw new Error('offline'); };
    expect((await w.inject('POST', '/v1/pool', { token: '42:made-up-token' })).statusCode).toBe(503);
    expect(w.log).toEqual([]);
  });

  it('parks a checked token as the caller\'s own, or the house\'s when the machine owner shares it; 201 with the spares the caller may take', async () => {
    const w = await telegram();
    roster(w, []);
    const r1 = await w.inject('POST', '/v1/pool', { token: ' 42:made-up-token ' });
    expect([r1.statusCode, r1.json()]).toEqual([201, { username: 'pastedbot', availableBots: 2 }]);
    const r2 = await w.inject('POST', '/v1/pool', { token: '42:made-up-token', shared: true });
    expect([r2.statusCode, r2.json()]).toEqual([201, { username: 'pastedbot', availableBots: 2 }]);
    const r3 = await w.inject('POST', '/v1/pool', { token: '42:made-up-token', shared: false }, STRANGER);
    expect(r3.statusCode).toBe(201);
    expect(w.log).toEqual([`addToPool pastedbot 42:made-up-token ${OWNER}`, 'addToPool pastedbot 42:made-up-token null', 'addToPool pastedbot 42:made-up-token user-stranger']);
  });

  it('removing one: unknown or someone else\'s (404, the same words: HB-1744), the house\'s for anyone but the machine owner (403), the pool refusing (409), else 200 with the spares left', async () => {
    const w = await telegram();
    roster(w, [{ username: 'poolmine', ownerId: OWNER }, { username: 'poolhouse' }, { username: 'poolleased', ownerId: OWNER, leasedTo: 'x' }]);
    const r1 = await w.inject('DELETE', '/v1/pool/poolnone');
    expect([r1.statusCode, r1.json()]).toEqual([404, { error: 'No such bot in the pool.' }]);
    const r0 = await w.inject('DELETE', '/v1/pool/poolmine', undefined, STRANGER);
    expect([r0.statusCode, r0.json()]).toEqual([404, { error: 'No such bot in the pool.' }]);
    const rh = await w.inject('DELETE', '/v1/pool/poolhouse', undefined, STRANGER);
    expect([rh.statusCode, rh.json()]).toEqual([403, { error: '@poolhouse is a house bot, shared with everyone here: only the account that set up this machine can remove it.' }]);
    const r2 = await w.inject('DELETE', '/v1/pool/poolleased');
    expect([r2.statusCode, r2.json()]).toEqual([409, { error: '@poolleased is leased to an agent; it cannot be removed.' }]);
    const r3 = await w.inject('DELETE', '/v1/pool/poolhouse');
    expect([r3.statusCode, r3.json()]).toEqual([200, { removed: true, availableBots: 2 }]);
    expect(w.log).toEqual(['removeFromPool poolleased', 'removeFromPool poolhouse']);
  });

  it('re-checking one: unknown or another\'s private one (404), its token gone (409), Telegram unreachable or not answering properly (502)', async () => {
    const w = await telegram();
    roster(w, [{ username: 'PoolMine', ownerId: 'user-other' }, { username: 'poolhouse' }]);
    expect((await w.inject('POST', '/v1/pool/poolnone/recheck')).json()).toEqual({ error: 'No such bot in the pool.' });
    const r1 = await w.inject('POST', '/v1/pool/poolmine/recheck', undefined, STRANGER);
    expect([r1.statusCode, r1.json()]).toEqual([404, { error: 'No such bot in the pool.' }]);
    const r2 = await w.inject('POST', '/v1/pool/poolhouse/recheck', undefined, STRANGER);
    expect([r2.statusCode, r2.json()]).toEqual([409, { error: 'The stored token is missing — delete it from the pool and add it again.' }]);
    await w.secrets.put('telegram/bot/poolhouse', '11:house-made-up');
    w.hooks.getMe = () => { throw new Error('offline'); };
    const r3 = await w.inject('POST', '/v1/pool/poolhouse/recheck', undefined, STRANGER);
    expect([r3.statusCode, r3.json()]).toEqual([502, { error: "Couldn't reach Telegram — try again." }]);
    const answers: Array<[{ status: number; body: unknown }, string]> = [
      [{ status: 429, body: { ok: false } }, 'too many requests'],
      [{ status: 502, body: { ok: false } }, 'HTTP 502'],
      [{ status: 200, body: null }, 'HTTP 200'],
      [{ status: 403, body: { ok: false } }, 'HTTP 403'],
    ];
    for (const [a, said] of answers) {
      w.hooks.getMe = () => a;
      const r = await w.inject('POST', '/v1/pool/poolhouse/recheck');
      expect([r.statusCode, r.json()], said).toEqual([502, { error: `Telegram did not answer properly just now (${said}), so the bot was not checked. Try again in a minute.` }]);
    }
  });

  it('re-checking one: Telegram\'s own "no" is a dead bot to delete; else alive, its name, and whether groups are off; the machine owner may check anyone\'s', async () => {
    const w = await telegram();
    roster(w, [{ username: 'PoolMine', ownerId: 'user-other' }]);
    await w.secrets.put('telegram/bot/PoolMine', '11:mine-made-up');
    for (const status of [401, 404]) {
      w.hooks.getMe = () => ({ status, body: { ok: false, description: 'Unauthorized' } });
      const r = await w.inject('POST', '/v1/pool/poolmine/recheck');
      expect([r.statusCode, r.json()]).toEqual([200, { username: 'PoolMine', alive: false, warnings: ['Telegram refused this token: the bot was deleted or its token reset at BotFather. Delete it here.'] }]);
    }
    w.hooks.getMe = (token) => ({ status: 200, body: { ok: true, result: { username: 'PoolMine', first_name: `Spare ${token}`, can_join_groups: false } } });
    const r1 = await w.inject('POST', '/v1/pool/PoolMine/recheck');
    expect([r1.statusCode, r1.json()]).toEqual([200, { username: 'PoolMine', alive: true, botName: 'Spare 11:mine-made-up', warnings: ['Groups are off at BotFather (/setjoingroups).'], checkedAt: expect.any(String) }]);
    w.hooks.getMe = () => ({ status: 200, body: { ok: true, result: { username: 'PoolMine', first_name: 'Spare', can_join_groups: true } } });
    expect((await w.inject('POST', '/v1/pool/PoolMine/recheck')).json()).toEqual({ username: 'PoolMine', alive: true, botName: 'Spare', warnings: [], checkedAt: expect.any(String) });
    expect(w.log).toEqual([]);
  });
});

describe('the Slack and Discord spare pools: park, re-check and remove', () => {
  /** A parked bot as the app is shown it, for `viewer`. */
  const parkedView = (kind: 'slack' | 'discord', over: Record<string, unknown> = {}) => ({
    applicationId: SPARE[kind], botName: 'Spare', servers: [{ id: '300', name: 'Old' }], warnings: [], addedAt: 'now',
    shared: false, mine: true, kind, ...over,
  });

  it('parking refuses, in this order: a body not of its shape, sharing by anyone but the machine owner, a refused or busy platform, a bot an agent wears, one parked already', async () => {
    const w = await apps();
    const r1 = await w.inject('POST', '/v1/discord-bots', { token: 'ok-good', shared: 'yes' });
    expect([r1.statusCode, r1.json()]).toEqual([400, { error: 'shared: Invalid input: expected boolean, received string' }]);
    const r2 = await w.inject('POST', '/v1/slack-apps', { token: 'ok-good', shared: true }, STRANGER);
    expect([r2.statusCode, r2.json()]).toEqual([403, { error: 'Only the machine owner can share a bot with everyone.' }]);
    const r3 = await w.inject('POST', '/v1/discord-bots', { token: 'ok-bad' });
    expect([r3.statusCode, r3.json()]).toEqual([400, { error: 'The platform refused it.' }]);
    const r4 = await w.inject('POST', '/v1/discord-bots', { token: 'ok-busy' });
    expect([r4.statusCode, r4.json()]).toEqual([400, { error: 'The platform is busy.' }]);
    const mine = await w.add({ name: 'Recipe Box' });
    await w.withApp(mine, 'discord');
    const r5 = await w.inject('POST', '/v1/discord-bots', { token: 'ok-good' });
    expect([r5.statusCode, r5.json()]).toEqual([409, { error: 'That bot is connected to "Recipe Box". Remove it there first — it parks itself here.' }]);
    const r6 = await w.inject('POST', '/v1/discord-bots', { token: 'ok-good' }, STRANGER);
    expect([r6.statusCode, r6.json()]).toEqual([409, { error: 'That bot is connected to another agent. Remove it there first — it parks itself here.' }]);
    await w.park('discord');
    const r7 = await w.inject('POST', '/v1/discord-bots', { token: 'ok-spare' });
    expect([r7.statusCode, r7.json()]).toEqual([409, { error: 'That bot is already parked.' }]);
    expect([...w.secrets.map.keys()].some(ref => ref.startsWith(`discord-pool/${APP.discord}`))).toBe(false);
  });

  it.each(['discord', 'slack'] as const)('a refused %s Settings park leaves no new spare credential (HB-1807)', async kind => {
    const w = await apps();
    vi.spyOn(w.store, 'upsertDiscordBot').mockImplementation(() => { throw new Error('refused insert'); });
    expect((await w.inject('POST', kind === 'discord' ? '/v1/discord-bots' : '/v1/slack-apps', { token: 'ok-good' })).statusCode).toBe(500);
    expect([...w.secrets.map.keys()].some(ref => ref.startsWith(`${kind}-pool/${APP[kind]}`))).toBe(false);
  });

  it('parks a checked bot under the pool\'s key, never answering its token: the bot, the spares, the bots in use; shared by the machine owner, it is the house\'s', async () => {
    const w = await apps();
    const id = await w.add({ name: 'Recipe Box' });
    await w.withApp(id, 'slack');
    const r = await w.inject('POST', '/v1/discord-bots', { token: 'ok-good', ignored: 'x' });
    expect(r.statusCode).toBe(200);
    const bot = {
      applicationId: APP.discord, botName: 'Bot', servers: [{ id: '100', name: 'Home' }], warnings: [],
      addToServerUrl: 'https://discord.com/oauth2/authorize?client_id=1', checkedAt: expect.any(String), addedAt: expect.any(String),
      shared: false, mine: true, kind: 'discord',
    };
    expect(r.json()).toEqual({ bot, kind: 'discord', bots: [bot], inUse: [], availableBots: 1 });
    expect(w.secrets.map.get(w.store.getDiscordBot(APP.discord)!.secretRef)).toBe('ok-good');
    expect(w.store.getDiscordBot(APP.discord)).toMatchObject({ secretRef: `discord-pool/${APP.discord}`, ownerId: OWNER, kind: 'discord' });
    const s = await w.inject('POST', '/v1/slack-apps', { token: 'ok-spare', shared: true });
    expect(s.json()).toEqual({
      bot: { ...parkedView('slack', { servers: [{ id: '100', name: 'Home' }], shared: true, mine: false, addedAt: expect.any(String), checkedAt: expect.any(String) }) },
      kind: 'slack', bots: [expect.objectContaining({ applicationId: SPARE.slack, shared: true })],
      inUse: [{ applicationId: APP.slack, botName: 'Bot', servers: [{ id: '100', name: 'Home' }], agentId: id, agentName: 'Recipe Box', mine: true, shared: false }],
      availableBots: 1,
    });
    expect(w.store.getDiscordBot(SPARE.slack)?.ownerId).toBeNull();
    expect(w.events(id)).toEqual([]);
  });

  it('re-checking a parked bot: unknown, another app\'s or another person\'s private one (404), its token lost (409), refused (400), changed meanwhile (409)', async () => {
    const w = await apps();
    const r1 = await w.inject('POST', `/v1/discord-bots/${SPARE.discord}/recheck`);
    expect([r1.statusCode, r1.json()]).toEqual([404, { error: 'No such parked bot.' }]);
    await w.park('discord');
    expect((await w.inject('POST', `/v1/slack-apps/${SPARE.discord}/recheck`)).json()).toEqual({ error: 'No such parked bot.' });
    expect((await w.inject('POST', `/v1/discord-bots/${SPARE.discord}/recheck`, undefined, STRANGER)).json()).toEqual({ error: 'No such parked bot.' });
    await w.secrets.delete(`discord-pool/${SPARE.discord}`);
    const r2 = await w.inject('POST', `/v1/discord-bots/${SPARE.discord}/recheck`);
    expect([r2.statusCode, r2.json()]).toEqual([409, { error: 'That parked bot has lost its token — delete it and park it again.' }]);
    await w.secrets.put(`discord-pool/${SPARE.discord}`, 'ok-bad');
    const r3 = await w.inject('POST', `/v1/discord-bots/${SPARE.discord}/recheck`);
    expect([r3.statusCode, r3.json()]).toEqual([400, { error: 'The platform refused it.' }]);
    await w.secrets.put(`discord-pool/${SPARE.discord}`, 'ok-spare');
    const changes: Array<() => void> = [
      () => { w.store.deleteDiscordBot(SPARE.discord); },
      () => { w.store.upsertDiscordBot({ ...w.store.getDiscordBot(SPARE.discord)!, secretRef: 'moved' }); },
      // Removed and parked again: another row of the same bot.
      () => { const was = w.store.getDiscordBot(SPARE.discord)!; w.store.deleteDiscordBot(SPARE.discord); w.store.upsertDiscordBot({ ...was, addedAt: 'later' }); },
      () => { w.store.upsertDiscordBot({ ...w.store.getDiscordBot(SPARE.discord)!, kind: 'slack' }); },
    ];
    for (const [i, change] of changes.entries()) {
      await w.park('discord');
      w.hooks.verifyGate = change;
      const r = await w.inject('POST', `/v1/discord-bots/${SPARE.discord}/recheck`);
      w.hooks.verifyGate = undefined;
      expect([r.statusCode, r.json()], String(i)).toEqual([409, { error: 'That parked bot changed meanwhile (removed, or taken by an agent) — look again.' }]);
    }
    // Taken by an agent meanwhile.
    await w.park('discord');
    const id = await w.add();
    w.hooks.verifyGate = () => { w.store.insertChannel({ id: 'c-took', agentId: id, kind: 'discord', accountId: SPARE.discord, secretRef: 'x', deepLink: 'x', createdAt: 'now' } as never); };
    const r4 = await w.inject('POST', `/v1/discord-bots/${SPARE.discord}/recheck`);
    w.hooks.verifyGate = undefined;
    expect([r4.statusCode, r4.json()]).toEqual([409, { error: 'That parked bot changed meanwhile (removed, or taken by an agent) — look again.' }]);
  });

  it('re-checking a parked bot refreshes its name, rooms and warnings from the platform; 200 with the bot', async () => {
    const w = await apps();
    await w.park('slack', { warnings: ['old'], priorChatIds: ['U0X'] });
    const r = await w.inject('POST', `/v1/slack-apps/${SPARE.slack}/recheck`);
    expect([r.statusCode, r.json()]).toEqual([200, { bot: parkedView('slack', { servers: [{ id: '100', name: 'Home' }], checkedAt: expect.any(String) }) }]);
    expect(w.store.getDiscordBot(SPARE.slack)).toMatchObject({ botName: 'Spare', warnings: [], priorChatIds: ['U0X'], secretRef: `slack-pool/${SPARE.slack}` });
  });

  it('a house bot tells who wore it only to whom that agent may be named, its owner, its members and the machine owner: the agent it is kept for, a name a lease gave it, the servers its wearers put it in (HB-1749; HB-1747 review 1)', async () => {
    const w = await apps();
    // Slack's own connector renames no app, so an app's name is its own; Discord's renames a bot for the agent that takes it.
    expect([typeof slackConnector().rename, typeof discordConnector().rename]).toEqual(['undefined', 'function']);
    delete (w.connectors.slack as Partial<ChannelConnector>).rename;
    const ARCHIVER = 'user-archiver', AS_ARCHIVER = { 'x-hatchabot-owner': ARCHIVER };
    const AS_MEMBER = { 'x-hatchabot-owner': 'user-member' };
    const theirs = await w.add({ ownerId: ARCHIVER, name: 'Recipe Box', state: 'ARCHIVED' });
    // One of its people: a member is shown the agent itself, so its name too, as GET /v1/pool names it (mayNameWearer).
    w.store.insertMembership({ id: 'm-member', agentId: theirs, userId: 'user-member', role: 'user', status: 'active' } as never);
    // Kept for the archiver's agent, as its archive left them: the Discord bot named for it by its lease, both in a server its wearer chose.
    await w.park('discord', { ownerId: null, botName: 'Recipe Box', archivedFor: theirs });
    await w.park('slack', { ownerId: null, archivedFor: theirs });
    const house = (kind: 'slack' | 'discord', over: Record<string, unknown> = {}) => ({
      applicationId: SPARE[kind], servers: [{ id: '300', name: 'Old' }], warnings: [], addedAt: 'now', shared: true, mine: false, kind, ...over,
    });
    const byId = (a: { applicationId: string }, b: { applicationId: string }) => a.applicationId.localeCompare(b.applicationId);
    const listed = async (kind: 'slack' | 'discord', who: Record<string, string>) =>
      (await w.inject('GET', kind === 'slack' ? '/v1/slack-apps' : '/v1/discord-bots', undefined, who)).json().bots.sort(byId);
    // Anyone else: kept for an agent, and no more; the Discord bot by its id, the Slack app by its own name; its servers (Slack: channels) by their ids.
    expect(await listed('discord', STRANGER)).toEqual([house('discord', { servers: [{ id: '300' }], archivedFor: true })]);
    expect(await listed('slack', STRANGER)).toEqual([house('slack', { botName: 'Spare', servers: [{ id: '300' }], archivedFor: true })]);
    for (const who of [AS_ARCHIVER, H]) {
      expect(await listed('discord', who), who['x-hatchabot-owner']).toEqual([house('discord', { botName: 'Recipe Box', archivedFor: theirs })]);
      expect(await listed('slack', who), who['x-hatchabot-owner']).toEqual([house('slack', { botName: 'Spare', archivedFor: theirs })]);
    }
    // A member sees the agent and the bot's name (a lease made it the agent's, which they know), but not the servers' names (HB-1696).
    expect(await listed('discord', AS_MEMBER)).toEqual([house('discord', { botName: 'Recipe Box', servers: [{ id: '300' }], archivedFor: theirs })]);
    expect(await listed('slack', AS_MEMBER)).toEqual([house('slack', { botName: 'Spare', servers: [{ id: '300' }], archivedFor: theirs })]);
    // Let go, not archived: the row keeps no last wearer, so the Discord bot's name and both servers' names are the machine owner's alone.
    for (const kind of ['discord', 'slack'] as const) w.store.upsertDiscordBot({ ...w.store.getDiscordBot(SPARE[kind])!, archivedFor: undefined });
    for (const who of [STRANGER, AS_ARCHIVER, AS_MEMBER]) {
      expect(await listed('discord', who), who['x-hatchabot-owner']).toEqual([house('discord', { servers: [{ id: '300' }] })]);
      expect(await listed('slack', who), who['x-hatchabot-owner']).toEqual([house('slack', { botName: 'Spare', servers: [{ id: '300' }] })]);
    }
    expect(await listed('discord', H)).toEqual([house('discord', { botName: 'Recipe Box' })]);
    expect(await listed('slack', H)).toEqual([house('slack', { botName: 'Spare' })]);
    // A person's own Discord spares, one free and one kept for their archived agent: theirs whole; another account is not shown them.
    for (const [id, archivedFor] of [['archiver-free', undefined], ['archiver-kept', theirs]] as const) {
      w.store.upsertDiscordBot({ applicationId: id, botName: 'Recipe Box', secretRef: `discord-pool/${id}`, ownerId: ARCHIVER, servers: [{ id: '300', name: 'Old' }], warnings: [], addedAt: 'now', kind: 'discord', archivedFor });
    }
    const own = (id: string, over: Record<string, unknown> = {}) => ({ ...house('discord', { applicationId: id, botName: 'Recipe Box', shared: false, mine: true }), ...over });
    expect(await listed('discord', AS_ARCHIVER)).toEqual([house('discord', { servers: [{ id: '300' }] }), own('archiver-free'), own('archiver-kept', { archivedFor: theirs })]);
    expect((await listed('discord', STRANGER)).map((b: { applicationId: string }) => b.applicationId)).toEqual([SPARE.discord]);
    // A re-check asks the platform, whose name for it may be the last wearer's: answered to another account without it, its servers by their ids.
    const r = await w.inject('POST', `/v1/discord-bots/${SPARE.discord}/recheck`, undefined, STRANGER);
    expect([r.statusCode, r.json()]).toEqual([200, { bot: house('discord', {
      servers: [{ id: '100' }], addToServerUrl: 'https://discord.com/oauth2/authorize?client_id=1', checkedAt: expect.any(String),
    }) }]);
  });

  it('removing a parked bot: unknown (404), the house\'s by anyone but the machine owner (403); else its token goes and 200 with the spares left', async () => {
    const w = await apps();
    const r1 = await w.inject('DELETE', `/v1/discord-bots/${SPARE.discord}`);
    expect([r1.statusCode, r1.json()]).toEqual([404, { error: 'No such parked bot.' }]);
    await w.park('discord', { ownerId: null });
    const r2 = await w.inject('DELETE', `/v1/discord-bots/${SPARE.discord}`, undefined, STRANGER);
    expect([r2.statusCode, r2.json()]).toEqual([403, { error: 'A shared bot is the machine owner\'s to delete.' }]);
    const r3 = await w.inject('DELETE', `/v1/discord-bots/${SPARE.discord}`);
    expect([r3.statusCode, r3.json()]).toEqual([200, { deleted: SPARE.discord, kind: 'discord', bots: [], inUse: [], availableBots: 0 }]);
    expect(w.log).toEqual([`secrets.delete discord-pool/${SPARE.discord}`]);
    expect(w.store.getDiscordBot(SPARE.discord)).toBeUndefined();
    // A token already gone is no reason to keep the row.
    await w.park('slack');
    await w.secrets.delete(`slack-pool/${SPARE.slack}`);
    expect((await w.inject('DELETE', `/v1/slack-apps/${SPARE.slack}`)).json()).toMatchObject({ deleted: SPARE.slack });
    expect(w.store.getDiscordBot(SPARE.slack)).toBeUndefined();
  });
});

// ---- a channel asked about again ----------------------------------------------

describe('POST /v1/agents/:id/channels/:kind/recheck: the platform asked again', () => {
  it('Telegram: refuses, in this order: not theirs, no bot, its token gone, Telegram unreachable, Telegram\'s own "no", not answering properly', async () => {
    const w = await telegram();
    const id = await w.add();
    expect((await w.inject('POST', `/v1/agents/${id}/channels/telegram/recheck`, undefined, STRANGER)).json()).toEqual({ error: 'Not found' });
    const r1 = await w.inject('POST', `/v1/agents/${id}/channels/telegram/recheck`);
    expect([r1.statusCode, r1.json()]).toEqual([404, { error: 'It has no Telegram bot.' }]);
    const ref = await w.withBot(id);
    await w.secrets.delete(ref);
    const r2 = await w.inject('POST', `/v1/agents/${id}/channels/telegram/recheck`);
    expect([r2.statusCode, r2.json()]).toEqual([409, { error: 'Its Telegram token is missing — remove the bot and add one again.' }]);
    await w.secrets.put(ref, '11:old-made-up');
    w.hooks.getMe = () => { throw new Error('offline'); };
    const r3 = await w.inject('POST', `/v1/agents/${id}/channels/telegram/recheck`);
    expect([r3.statusCode, r3.json()]).toEqual([502, { error: "Couldn't reach Telegram — try again." }]);
    for (const status of [401, 404]) {
      w.hooks.getMe = () => ({ status, body: { ok: false } });
      const r = await w.inject('POST', `/v1/agents/${id}/channels/telegram/recheck`);
      expect([r.statusCode, r.json()]).toEqual([400, { error: 'Telegram refused the bot token. Add the bot again with a fresh token from @BotFather.' }]);
    }
    for (const [a, said] of [[{ status: 429, body: { ok: false } }, 'too many requests'], [{ status: 200, body: null }, 'HTTP 200']] as const) {
      w.hooks.getMe = () => a;
      const r = await w.inject('POST', `/v1/agents/${id}/channels/telegram/recheck`);
      expect([r.statusCode, r.json()], said).toEqual([502, { error: `Telegram did not answer properly just now (${said}), so the bot was not checked. Try again in a minute.` }]);
    }
    expect(w.events(id)).toEqual([]);
  });

  it('Telegram: its bot changed while Telegram was asked (409); else its name, what BotFather lets it do in groups, kept and answered as its card', async () => {
    const w = await telegram();
    const id = await w.add();
    await w.withBot(id);
    w.hooks.getMe = () => { w.store['db'].prepare(`UPDATE channels SET account_id = 'poolnewer' WHERE agent_id = ?`).run(id); return { status: 200, body: { ok: true, result: { first_name: 'Old Name' } } }; };
    const r1 = await w.inject('POST', `/v1/agents/${id}/channels/telegram/recheck`);
    expect([r1.statusCode, r1.json()]).toEqual([409, { error: 'Its Telegram bot changed meanwhile — look again.' }]);
    expect(w.events(id)).toEqual([]);
    w.store['db'].prepare(`UPDATE channels SET account_id = 'poolold' WHERE agent_id = ?`).run(id);
    w.hooks.getMe = () => ({ status: 200, body: { ok: true, result: { username: 'poolold', first_name: 'Garden Bot', can_join_groups: false, can_read_all_group_messages: false } } });
    const r2 = await w.inject('POST', `/v1/agents/${id}/channels/telegram/recheck`);
    const warnings = [
      'Groups are off at BotFather: /setjoingroups → Enable, or it cannot be added to a group.',
      'Privacy mode is on: in a group it only sees @mentions and commands. /setprivacy → Disable at BotFather, then remove and re-add it to the group.',
    ];
    expect([r2.statusCode, r2.json()]).toEqual([200, {
      kind: 'telegram', accountId: 'poolold', deepLink: 'https://t.me/poolold', displayName: 'Garden Bot (@poolold)', botName: 'Garden Bot',
      warnings, rooms: { mode: 'members' }, checkedAt: expect.any(String), pooled: true, richMessages: true, createdAt: 'now', filesMb: expect.any(Number),
    }]);
    expect(w.store.getChannelForAgent(id)?.settings).toEqual({ botName: 'Garden Bot', warnings, checkedAt: expect.any(String) });
    expect(w.events(id)).toEqual([['channel.rechecked', { kind: 'telegram', warnings: 2 }]]);
    // The name read is the card's now, not a stale one.
    expect((await w.inject('GET', `/v1/agents/${id}/channels`)).json().channels[0]).toMatchObject({ botName: 'Garden Bot', displayName: 'Garden Bot (@poolold)' });
    w.hooks.getMe = () => ({ status: 200, body: { ok: true, result: { first_name: 'Garden Bot', can_join_groups: true, can_read_all_group_messages: true } } });
    expect((await w.inject('POST', `/v1/agents/${id}/channels/telegram/recheck`)).json()).toMatchObject({ warnings: [] });
    expect(w.log).toEqual([]);
  });

  it('Slack and Discord: refuses, in this order: not theirs, one under way, an unknown app, no app, its token gone, refused, changed meanwhile', async () => {
    const w = await apps();
    const id = await w.add();
    expect((await w.inject('POST', `/v1/agents/${id}/channels/discord/recheck`, undefined, STRANGER)).json()).toEqual({ error: 'Not found' });
    const r1 = await w.inject('POST', `/v1/agents/${id}/channels/whatsapp/recheck`);
    expect([r1.statusCode, r1.json()]).toEqual([404, { error: 'Unknown channel.' }]);
    const r2 = await w.inject('POST', `/v1/agents/${id}/channels/discord/recheck`);
    expect([r2.statusCode, r2.json()]).toEqual([404, { error: 'It has no Discord.' }]);
    await w.withApp(id, 'discord');
    await w.secrets.delete(`channel/${id}/discord`);
    const r3 = await w.inject('POST', `/v1/agents/${id}/channels/discord/recheck`);
    expect([r3.statusCode, r3.json()]).toEqual([409, { error: 'Its Discord token is missing — remove Discord and connect it again.' }]);
    await w.secrets.put(`channel/${id}/discord`, 'ok-bad');
    const r4 = await w.inject('POST', `/v1/agents/${id}/channels/discord/recheck`);
    expect([r4.statusCode, r4.json()]).toEqual([400, { error: 'The platform refused it.' }]);
    await w.secrets.put(`channel/${id}/discord`, 'ok-good');
    w.hooks.verifyGate = () => { w.store['db'].prepare(`UPDATE channels SET account_id = '1888888888888888888' WHERE agent_id = ? AND kind = 'discord'`).run(id); };
    const r5 = await w.inject('POST', `/v1/agents/${id}/channels/discord/recheck`);
    expect([r5.statusCode, r5.json()]).toEqual([409, { error: 'Its Discord changed meanwhile — look again.' }]);
    // One at a time: a second while the first is still asking the platform, then the next one after it runs.
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let entered!: () => void;
    const asking = new Promise<void>((r) => { entered = r; });
    w.hooks.verifyGate = async () => { entered(); await held; };
    const first = Promise.resolve(w.inject('POST', `/v1/agents/${id}/channels/telegram/recheck`));
    const slack = await w.add();
    await w.withApp(slack, 'slack');
    const firstSlack = Promise.resolve(w.inject('POST', `/v1/agents/${slack}/channels/slack/recheck`));
    await asking;
    const r6 = await w.inject('POST', `/v1/agents/${slack}/channels/slack/recheck`);
    expect([r6.statusCode, r6.json()]).toEqual([409, { error: 'This agent is being re-checked already — wait for it.' }]);
    release();
    w.hooks.verifyGate = undefined;
    expect((await first).statusCode).toBe(404);
    expect((await firstSlack).statusCode).toBe(200);
    expect((await w.inject('POST', `/v1/agents/${slack}/channels/slack/recheck`)).statusCode).toBe(200);
    expect(w.events(id)).toEqual([]);
  });

  it('Slack and Discord: what the platform says now, merged into its settings, its rooms kept; whether the places it answers in changed; 200 as its card', async () => {
    const w = await apps();
    const id = await w.add();
    await w.withApp(id, 'discord', { botName: 'Bot', servers: [{ id: '200', name: 'Old' }], rooms: { mode: 'members' }, warnings: ['Not in any server yet.'], pendingName: { name: 'Next' } });
    const r = await w.inject('POST', `/v1/agents/${id}/channels/discord/recheck`);
    expect([r.statusCode, r.json()]).toEqual([200, { ...w.channelView('discord', { rooms: { mode: 'members' }, checkedAt: expect.any(String), pendingName: { name: 'Next' } }), placesChanged: true }]);
    expect(w.store.getChannelForAgent(id, 'discord')?.settings).toEqual({
      botName: 'Bot', team: 'Home', servers: [{ id: '100', name: 'Home' }], rooms: { mode: 'members' }, warnings: [], pendingName: { name: 'Next' },
      displayName: '@Bot in Home', addToServerUrl: 'https://discord.com/oauth2/authorize?client_id=1', checkedAt: expect.any(String),
    });
    // The same places again: nothing changed.
    expect((await w.inject('POST', `/v1/agents/${id}/channels/discord/recheck`)).json().placesChanged).toBe(false);
    // Rooms never chosen are off; a change of places matters only where it answers in every one.
    await w.withApp(id, 'slack', { servers: [{ id: '200', name: 'Old' }] });
    const s = await w.inject('POST', `/v1/agents/${id}/channels/slack/recheck`);
    expect([s.statusCode, s.json()]).toEqual([200, { ...w.channelView('slack', { accountId: APP.slack, checkedAt: expect.any(String) }), addToServerUrl: undefined, placesChanged: false }]);
    expect(w.store.getChannelForAgent(id, 'slack')?.settings).toMatchObject({ rooms: { mode: 'off' } });
    expect(w.events(id)).toEqual([
      ['channel.rechecked', { kind: 'discord', warnings: 0 }], ['channel.rechecked', { kind: 'discord', warnings: 0 }], ['channel.rechecked', { kind: 'slack', warnings: 0 }],
    ]);
    expect(w.log).toEqual([]);
  });
});

// ---- the caller's Discord identity, forgotten -------------------------------------

describe('DELETE /v1/account/discord: every agent forgets the caller\'s Discord', () => {
  const ID = '3000000000000000001';
  /** An agent of the owner's that knows their Discord: with a Discord app of its own unless `app` is false. */
  const knowing = async (w: Awaited<ReturnType<typeof apps>>, name: string, o: { app?: boolean; state?: string } = {}) => {
    const id = await w.add({ name, ...(o.state ? { state: o.state } : {}) });
    // A Discord app of its own (one bot per agent): its id from the agent's.
    if (o.app !== false) w.store.insertChannel({ id: `c-${id}-discord`, agentId: id, kind: 'discord', accountId: `17${String(id.replace(/\D/g, '')).padStart(17, '0')}`, secretRef: `channel/${id}/discord`, deepLink: 'x', createdAt: 'now' } as never);
    w.store.bindMemberIdentity(id, OWNER, 'discord', ID);
    return id;
  };
  /** The scripts run on volumes: whether each scrubs the caller's id from the Discord approvals. */
  const scrubs = (w: Awaited<ReturnType<typeof apps>>) =>
    w.provider.execLog.filter((l) => l[0] === 'sh-volume').map((l) => l[1]!.includes(ID) && l[1]!.includes('discord-hatchabot-allowFrom.json'));

  it('scrubs the saved Discord identity even after detach and keeps a missing runtime pending', async () => {
    const w = await apps({ running: true });
    const a = await knowing(w, 'Garden Helper');
    const b = await knowing(w, 'Recipe Box', { app: false });
    const c = await knowing(w, 'Tide Clock', { state: 'STOPPED' });
    w.store['db'].prepare(`UPDATE agents SET runtime_ref = NULL WHERE id = ?`).run(c);
    const r = await w.inject('DELETE', '/v1/account/discord');
    expect(r.statusCode).toBe(502);
    expect(r.json()).toMatchObject({ unlinked: false, agents: 2, failed: ['Tide Clock'] });
    expect(scrubs(w)).toEqual([true, true]);
    for (const id of [a, b]) expect(w.store.memberIdentities(id, OWNER).discord).toBeUndefined();
    expect(w.store.memberIdentities(c, OWNER).discord).toBe(ID);
    // Nobody else's is touched, and nothing left is 0.
    expect((await w.inject('DELETE', '/v1/account/discord', undefined, STRANGER)).json()).toEqual({ unlinked: true, agents: 0 });
  });

  it('one busy with another change keeps it: 409, named as busy, the others forgetting it', async () => {
    const w = await apps({ running: true });
    const a = await knowing(w, 'Garden Helper');
    const b = await knowing(w, 'Recipe Box');
    w.busy(b);
    const r = await w.inject('DELETE', '/v1/account/discord');
    expect([r.statusCode, r.json()]).toEqual([409, {
      unlinked: false, agents: 1, failed: ['Recipe Box'], busy: ['Recipe Box'],
      error: 'Your Discord could not be removed from Recipe Box yet: it is busy with another change (a move or a rebuild). Unlink again in a moment; one other has forgotten it.',
    }]);
    expect(w.store.memberIdentities(a, OWNER).discord).toBeUndefined();
    expect(w.store.memberIdentities(b, OWNER).discord).toBe(ID);
    expect(w.events(b)).toEqual([]);
  });

  it('volumes gone keep it: 409, said as gone, not as a machine asleep', async () => {
    const w = await apps({ running: true });
    const a = await knowing(w, 'Garden Helper');
    const b = await knowing(w, 'Recipe Box');
    const c = await knowing(w, 'Tide Clock');
    for (const id of [b, c]) w.provider.goneVolumes.add(w.store.getAgent(id)!.runtimeRef!);
    const r = await w.inject('DELETE', '/v1/account/discord');
    expect([r.statusCode, r.json()]).toEqual([409, {
      unlinked: false, agents: 1, failed: ['Recipe Box', 'Tide Clock'], volumeGone: ['Recipe Box', 'Tide Clock'],
      error: 'Your Discord could not be removed from Recipe Box, Tide Clock: their stored files are not on their machine (the volume is gone), so there is nothing to remove it from. Unlink again once the files are back or after a rebuild, or delete those agents. One other has forgotten it.',
    }]);
    expect(w.store.memberIdentities(a, OWNER).discord).toBeUndefined();
    for (const id of [b, c]) {
      expect(w.store.memberIdentities(id, OWNER).discord).toBe(ID);
      expect(w.events(id)).toEqual([['channel.unlink_scrub_failed', { kind: 'discord', volumeGone: true }]]);
    }
  });

  it('a scrub that failed keeps it: 502, asking whether the machine is awake, and naming the gone and the busy for what they are', async () => {
    const w = await apps({ running: true });
    const a = await knowing(w, 'Garden Helper');
    const b = await knowing(w, 'Recipe Box');
    const c = await knowing(w, 'Tide Clock');
    const onVolume = w.provider.execShellOnVolume.bind(w.provider);
    const aRef = w.store.getAgent(a)!.runtimeRef!;
    w.provider.execShellOnVolume = (async (ref: string, script: string) => (ref === aRef ? { code: 1, stdout: '', stderr: 'runner offline' } : onVolume(ref, script))) as never;
    w.provider.goneVolumes.add(w.store.getAgent(b)!.runtimeRef!);
    w.busy(c);
    const r = await w.inject('DELETE', '/v1/account/discord');
    expect([r.statusCode, r.json()]).toEqual([502, {
      unlinked: false, agents: 0, failed: ['Garden Helper', 'Tide Clock', 'Recipe Box'], volumeGone: ['Recipe Box'], busy: ['Tide Clock'],
      error: 'Your Discord could not be removed from Garden Helper — is the machine it runs on awake? That agent still knows it. Unlink again when it is reachable.'
        + ' Nor from Recipe Box: its stored files are not on its machine (the volume is gone), so there is nothing to remove it from. Unlink again once the files are back or after a rebuild, or delete that agent.'
        + ' Tide Clock is busy with another change (a move or a rebuild) and still knows it: unlink again in a moment.',
    }]);
    for (const id of [a, b, c]) expect(w.store.memberIdentities(id, OWNER).discord).toBe(ID);
    expect(w.events(a)).toEqual([['channel.unlink_scrub_failed', { kind: 'discord' }]]);
    // Two that failed, one forgotten.
    w.provider.goneVolumes.clear();
    clearBusy(c);
    const bRef = w.store.getAgent(b)!.runtimeRef!;
    w.provider.execShellOnVolume = (async (ref: string, script: string) => (ref === aRef || ref === bRef ? { code: 1, stdout: '', stderr: 'runner offline' } : onVolume(ref, script))) as never;
    const again = await w.inject('DELETE', '/v1/account/discord');
    expect([again.statusCode, again.json()]).toEqual([502, {
      unlinked: false, agents: 1, failed: ['Garden Helper', 'Recipe Box'],
      error: 'Your Discord could not be removed from Garden Helper, Recipe Box — is the machine it runs on awake? Those agents still know it; one other has forgotten it. Unlink again when they are reachable.',
    }]);
  });
});

// ---- pairing: a knock let in, and who may knock ---------------------------------

/** What an agent's door, its people and its knocks said on its timeline, oldest first. */
const doorLines = (w: { store: Store }, id: string) => w.store.listEvents([id], 500)
  .filter((e) => /^(channel|member|members|agent|pairing)\./.test(e.event)).reverse().map((e) => [e.event, e.detail ?? {}]);

describe('POST /v1/agents/:id/pairing/approve: a knock let in', () => {
  const GRAN = { id: '555', code: 'TGCODE01', meta: { firstName: 'Gran', username: 'gran' } };
  /** A running agent with a Telegram bot, and who is knocking on each app (`files`: the pairing file of each). */
  async function knocked(files: Record<string, unknown> = { telegram: { requests: [GRAN] } }, over: Record<string, unknown> = {}) {
    const w = await telegram({ running: true });
    const id = await w.add(over);
    await w.withBot(id);
    const shell = w.provider.execShell.bind(w.provider);
    w.provider.execShell = (async (ref: string, script: string, opts?: never) => {
      const hit = Object.entries(files).find(([name]) => script.includes(`${name}-pairing.json`));
      if (!hit) return shell(ref, script, opts);
      return hit[1] === 'unreadable' ? { code: 1, stdout: '', stderr: 'no answer' } : { code: 0, stdout: JSON.stringify(hit[1]), stderr: '' };
    }) as never;
    w.provider.execResponses.set('pairing approve', { code: 0, stdout: 'ok', stderr: '' });
    w.provider.execResponses.set('sh-volume', { code: 0, stdout: 'set\n', stderr: '' });
    return { ...w, id };
  }

  it('refuses, in this order: not theirs or no container, an operation on disk, busy, not running, a body not of its shape, no code', async () => {
    const w = await knocked();
    const { id } = w;
    expect((await w.inject('POST', `/v1/agents/${id}/pairing/approve`, { code: 'TGCODE01' }, STRANGER)).json()).toEqual({ error: 'Not found' });
    const bare = await w.add({ runtimeRef: null });
    const r0 = await w.inject('POST', `/v1/agents/${bare}/pairing/approve`, { code: 'TGCODE01' });
    expect([r0.statusCode, r0.json()]).toEqual([404, { error: 'Not found' }]);
    const op = w.holdOperation(id);
    const r1 = await w.inject('POST', `/v1/agents/${id}/pairing/approve`, { code: 5 });
    expect([r1.statusCode, r1.json()]).toEqual([409, op]);
    w.store['db'].prepare(`DELETE FROM operations`).run();
    const release = w.busy(id);
    const r2 = await w.inject('POST', `/v1/agents/${id}/pairing/approve`, { code: 5 });
    expect([r2.statusCode, r2.json()]).toEqual([409, { error: TAKEN }]);
    release();
    const stopped = await w.add({ state: 'STOPPED' });
    const r3 = await w.inject('POST', `/v1/agents/${stopped}/pairing/approve`, { code: 5 });
    expect([r3.statusCode, r3.json()]).toEqual([409, { error: 'Start the agent before approving a request.' }]);
    const r4 = await w.inject('POST', `/v1/agents/${id}/pairing/approve`, { code: 5 });
    expect([r4.statusCode, r4.json()]).toEqual([400, { error: 'code: Invalid input: expected string, received number' }]);
    const r5 = await w.inject('POST', `/v1/agents/${id}/pairing/approve`, {});
    expect([r5.statusCode, r5.json()]).toEqual([400, { error: 'code required' }]);
    expect(w.provider.execLog.filter((l) => l[0] === 'pairing')).toEqual([]);
    expect(doorLines(w, id)).toEqual([]);
  });

  it('then, holding the agent: its requests unread (502), the agent changed meanwhile, an unknown app, both "That\'s me" and an invitee, no such app, the Hatchabot agent, a code no longer pending; each lets go of it', async () => {
    const w = await knocked({ telegram: { requests: [GRAN] }, discord: 'unreadable' });
    const { id } = w;
    w.store.insertChannel({ id: `c-${id}-d`, agentId: id, kind: 'discord', accountId: '1234567890123456789', secretRef: 'z', deepLink: 'z', createdAt: 'now' } as never);
    const ask = async (body: Record<string, unknown>, agentId = id) => { const r = await w.inject('POST', `/v1/agents/${agentId}/pairing/approve`, body); return [r.statusCode, r.json()]; };
    expect(await ask({ code: 'NOSUCH01' })).toEqual([502, { error: "Couldn't read the requests waiting at the agent's door just now — try again in a moment." }]);
    w.store.deleteChannelForAgent(id, 'discord');
    meanwhile.set(id, () => { w.store['db'].prepare(`UPDATE agents SET runtime_ref = 'mock://moved' WHERE id = ?`).run(id); });
    const ref = w.store.getAgent(id)!.runtimeRef!;
    expect(await ask({ code: 'TGCODE01' })).toEqual([409, { error: 'The agent changed while reading requests. Refresh and try again.' }]);
    w.store['db'].prepare(`UPDATE agents SET runtime_ref = ? WHERE id = ?`).run(ref, id);
    expect(await ask({ code: 'TGCODE01', kind: 'whatsapp' })).toEqual([400, { error: 'Unknown channel.' }]);
    expect(await ask({ code: 'TGCODE01', asSelf: true, asMember: 'member-x' })).toEqual([400, { error: 'Either this is you, or the person invited: not both.' }]);
    expect(await ask({ code: 'TGCODE01', kind: 'slack', asMember: 'member-x' })).toEqual([404, { error: 'Not found' }]);
    expect(await ask({ code: 'TGCODE01', kind: 'discord' })).toEqual([404, { error: 'Not found' }]);
    const ops = await w.add({ ops: true });
    await w.withBot(ops, 'poolops');
    expect(await ask({ code: 'TGCODE01' }, ops)).toEqual([400, { error: 'Your Hatchabot agent is yours alone.' }]);
    expect(await ask({ code: 'GONE0001' })).toEqual([400, { error: 'That request is no longer pending. Ask them to message again.' }]);
    expect(w.provider.execLog.filter((l) => l[0] === 'pairing')).toEqual([]);
    expect(isBusy(id)).toBe(false);
    expect(doorLines(w, id)).toEqual([]);
  });

  it.each(['telegram', 'slack', 'discord'] as const)('selects one of two waiting %s invitees on the pairing routes', async kind => {
    const sender = kind === 'slack' ? 'U0GRAN' : kind === 'discord' ? '123456789012345678' : GRAN.id;
    const w = await knocked({ [kind]: { requests: [{ ...GRAN, id: sender }] } });
    const { id, store } = w;
    if (kind !== 'telegram') store.insertChannel({ id: 'app', agentId: id, kind, accountId: 'app', secretRef: 'fixture', createdAt: 'now', deepLink: 'x' });
    store.setAllowKnocks(id, true);
    const names = ['Rosa', 'Ben', 'Other'];
    for (const name of names) {
      store.insertMembership({ id: name, agentId: id, userId: name, displayName: 'Guest', role: 'user', status: 'active' });
      store.openPairingWindow(id, new Date(Date.now() + 60_000).toISOString(), name, { kind: name === 'Other' ? (kind === 'telegram' ? 'slack' : 'telegram') : kind, expect: name });
    }
    let generation: string | undefined;
    for (const path of ['/v1/pending', `/v1/agents/${id}/pairing`]) {
      const [knock] = (await w.inject('GET', path)).json();
      expect(knock.invitee).toBeUndefined();
      generation = knock.invitees.find((p: { handle: string }) => p.handle === 'ben').generation;
      expect(knock.invitees.map((person: { userId: string }) => person.userId).sort()).toEqual(['Ben', 'Rosa']);
    }
    const wrong = await w.inject('POST', `/v1/agents/${id}/pairing/approve`, { kind, code: GRAN.code, asMember: 'Rosa', generation });
    expect(wrong.statusCode).toBe(400);
    expect(store.memberIdentities(id, 'Ben')).toEqual({});
    const yes = await w.inject('POST', `/v1/agents/${id}/pairing/approve`, { kind, code: GRAN.code, asMember: 'Ben', generation });
    expect(yes.json()).toMatchObject({ approved: true, member: { userId: 'Ben', linkedInvitee: true } });
    expect(store.memberIdentities(id, 'Ben')[kind]).toBe(sender);
    expect(store.pairingWindows(id).map(win => win.openedFor).sort()).toEqual(['Other', 'Rosa']);
    expect(store.memberIdentities(id, 'Other')).toEqual({});
    expect(store.memberIdentities(id, 'Rosa')).toEqual({});
    // Only the invited seat has been vouched for, by this agent's owner.
    expect(kind === 'telegram' ? store.knownChannelUserId('Ben') : store.identityOfUserAnywhere('Ben', kind)).toBeUndefined();
    expect(store.listMemberships(id).map(m => m.userId).sort()).toEqual(['Ben', 'Other', 'Rosa', OWNER].sort());
  });

  it('lets them in: welcomed, a member, the knock window that named them closed (not another), the door rested once none is open; 200 with the member', async () => {
    const w = await knocked();
    const { id } = w;
    const until = new Date(Date.now() + 30 * 60_000).toISOString();
    w.store.openPairingWindow(id, until, 'knock:gran', { kind: 'telegram', expect: 'gran' });
    w.store.openPairingWindow(id, until, 'knock:other', { kind: 'telegram', expect: 'someone' });
    const r = await w.inject('POST', `/v1/agents/${id}/pairing/approve`, { code: 'TGCODE01' });
    expect([r.statusCode, r.json()]).toEqual([200, { approved: true, member: { userId: expect.stringMatching(/^member-/), displayName: 'Gran', channelUserId: '555', alreadyMember: false, username: 'gran' } }]);
    expect(w.store.pairingWindows(id).map((x) => x.seat)).toEqual(['telegram:knock:other']);
    expect(w.provider.execLog.filter((l) => l[0] === 'pairing')).toEqual([['pairing', 'approve', 'telegram', 'TGCODE01', '--account', 'poolold']]);
    expect(w.log).toEqual(["announce 555: You're in! You're now a member of Garden Helper. Heads up: this is a shared agent — things you tell it may be remembered and shared with the other people who use it. Say hi whenever you're ready."]);
    // A window still open on Telegram: its door is not rested.
    expect(doorLines(w, id)).toEqual([['member.admitted', { agentId: id, userId: expect.stringMatching(/^member-/), channelUserId: '555', displayName: 'Gran' }]]);
    // The last one closed: the next one let in rests the door to those on the list.
    w.store.closePairingWindow(id, 'telegram:knock:other');
    const files = { telegram: { requests: [{ id: '556', code: 'TGCODE02', meta: { firstName: 'Sis' } }] } };
    const shell = w.provider.execShell;
    w.provider.execShell = (async (ref: string, script: string, opts?: never) => (script.includes('telegram-pairing.json') ? { code: 0, stdout: JSON.stringify(files.telegram), stderr: '' } : shell(ref, script, opts))) as never;
    expect((await w.inject('POST', `/v1/agents/${id}/pairing/approve`, { code: 'TGCODE02', kind: 'telegram' })).json()).toMatchObject({ approved: true, member: { displayName: 'Sis' } });
    expect(doorLines(w, id).slice(1).map(([e, d]) => [e, (d as { policy?: string }).policy ?? (d as { displayName?: string }).displayName])).toEqual([['member.admitted', 'Sis'], ['channel.dm_policy', 'allowlist']]);
  });

  it('"That\'s me": the owner\'s seat linked to them, no window closed; a knock window that named nobody is closed for a let-in', async () => {
    const w = await knocked();
    const { id } = w;
    const until = new Date(Date.now() + 30 * 60_000).toISOString();
    w.store.openPairingWindow(id, until, 'knock:anyone', { kind: 'telegram' });
    const r = await w.inject('POST', `/v1/agents/${id}/pairing/approve`, { code: 'TGCODE01', asSelf: true });
    expect([r.statusCode, r.json()]).toEqual([200, { approved: true, member: { userId: OWNER, displayName: 'You', channelUserId: '555', alreadyMember: true } }]);
    expect(w.store.getMembership(id, OWNER)?.channelUserId).toBe('555');
    expect(w.store.pairingWindows(id).map((x) => x.seat)).toEqual(['telegram:knock:anyone']);
    expect(doorLines(w, id)).toEqual([['member.telegram_linked', { agentId: id, channelUserId: '555', absorbed: 0 }]]);
    const other = await knocked();
    other.store.openPairingWindow(other.id, until, 'knock:anyone', { kind: 'telegram' });
    expect((await other.inject('POST', `/v1/agents/${other.id}/pairing/approve`, { code: 'TGCODE01' })).statusCode).toBe(200);
    expect(other.store.pairingWindows(other.id)).toEqual([]);
  });
});

describe('POST /v1/agents/:id/allow-knocks: whether anyone may knock', () => {
  /** The door writes each app's volume was asked for (`<app>:<policy>`), and what each answers. */
  const doors = (w: { provider: MockProvider }, answer: (t: { channel: string; policy: string }) => { code: number; stdout: string; stderr: string } = () => ({ code: 0, stdout: 'set\n', stderr: '' })) => {
    const writes: string[] = [];
    w.provider.execShellOnVolume = (async (_ref: string, script: string) => {
      const target = /const t = (\{.*?\});/.exec(script)?.[1];
      const t = target ? JSON.parse(target) as { channel: string; policy: string } : undefined;
      if (!t) return { code: 0, stdout: '', stderr: '' };
      writes.push(`${t.channel}:${t.policy}`);
      return answer(t);
    }) as never;
    return writes;
  };

  it('refuses, in this order: not theirs, a body not of its shape, the Hatchabot agent opened (closing it is fine)', async () => {
    const w = await telegram();
    const id = await w.add();
    expect((await w.inject('POST', `/v1/agents/${id}/allow-knocks`, { on: true }, STRANGER)).json()).toEqual({ error: 'Not found' });
    const r1 = await w.inject('POST', `/v1/agents/${id}/allow-knocks`, { on: 'yes' });
    expect([r1.statusCode, r1.json()]).toEqual([400, { error: 'on: Invalid input: expected boolean, received string' }]);
    const r2 = await w.inject('POST', `/v1/agents/${id}/allow-knocks`, {});
    expect([r2.statusCode, r2.json()]).toEqual([400, { error: 'on: Invalid input: expected boolean, received undefined' }]);
    const ops = await w.add({ ops: true });
    const r3 = await w.inject('POST', `/v1/agents/${ops}/allow-knocks`, { on: true });
    expect([r3.statusCode, r3.json()]).toEqual([400, { error: 'Your Hatchabot agent is yours alone.' }]);
    const r4 = await w.inject('POST', `/v1/agents/${ops}/allow-knocks`, { on: false });
    expect([r4.statusCode, r4.json()]).toEqual([200, { allowKnocks: false }]);
    expect(doorLines(w, id)).toEqual([]);
  });

  it('a stopped agent keeps the choice for its next build; a running one has its door opened, or rested, now; each said on its timeline', async () => {
    const w = await telegram({ running: true });
    const stopped = await w.add({ state: 'STOPPED' });
    const writes = doors(w);
    const r1 = await w.inject('POST', `/v1/agents/${stopped}/allow-knocks`, { on: true });
    expect([r1.statusCode, r1.json()]).toEqual([200, { allowKnocks: true }]);
    expect(w.store.getAgent(stopped)?.allowKnocks).toBe(true);
    expect(doorLines(w, stopped)).toEqual([['agent.allow_knocks', { on: true }]]);
    expect(writes).toEqual([]);
    const id = await w.add();
    await w.withBot(id);
    w.store.bindMembershipChannelUser(id, OWNER, '7001');
    const r2 = await w.inject('POST', `/v1/agents/${id}/allow-knocks`, { on: true });
    expect([r2.statusCode, r2.json()]).toEqual([200, { allowKnocks: true }]);
    const r3 = await w.inject('POST', `/v1/agents/${id}/allow-knocks`, { on: false });
    expect([r3.statusCode, r3.json()]).toEqual([200, { allowKnocks: false }]);
    expect(writes).toEqual(['telegram:pairing', 'telegram:allowlist']);
    expect(doorLines(w, id)).toEqual([
      ['agent.allow_knocks', { on: true }], ['channel.dm_policy', { agentId: id, policy: 'pairing', result: 'set' }],
      ['agent.allow_knocks', { on: false }], ['channel.dm_policy', { agentId: id, policy: 'allowlist', result: 'set' }],
    ]);
  });

  it('a running bot that does not take it: put back, a door it opened rested again, 502 saying so; open to knocks before, it stays open', async () => {
    const w = await telegram({ running: true });
    const id = await w.add();
    await w.withBot(id);
    w.store.bindMembershipChannelUser(id, OWNER, '7001');
    w.store.insertChannel({ id: `c-${id}-d`, agentId: id, kind: 'discord', accountId: '1234567890123456789', secretRef: 'z', deepLink: 'z', createdAt: 'now' } as never);
    w.store.bindMemberIdentity(id, OWNER, 'discord', '3000000000000000001');
    const writes = doors(w, (t) => (t.channel === 'discord' && t.policy === 'pairing' ? { code: 1, stdout: '', stderr: 'volume unavailable' } : { code: 0, stdout: 'set\n', stderr: '' }));
    const r = await w.inject('POST', `/v1/agents/${id}/allow-knocks`, { on: true });
    expect([r.statusCode, r.json()]).toEqual([502, { allowKnocks: false, error: 'Its bot did not take the change — is its machine awake? It stays invite only. Try again in a moment, or Rebuild it.' }]);
    expect(w.store.getAgent(id)?.allowKnocks).toBe(false);
    expect(writes).toEqual(['telegram:pairing', 'discord:pairing', 'telegram:allowlist', 'discord:allowlist']);
    expect(doorLines(w, id).filter(([e]) => e === 'agent.allow_knocks')).toEqual([['agent.allow_knocks', { on: true }], ['agent.allow_knocks', { on: false, undone: true }]]);
    // Open before: asked again and refused, it stays open, and nothing is rested.
    w.store.setAllowKnocks(id, true);
    writes.length = 0;
    const again = await w.inject('POST', `/v1/agents/${id}/allow-knocks`, { on: true });
    expect([again.statusCode, again.json()]).toEqual([502, { allowKnocks: true, error: 'Its bot did not take the change — is its machine awake? It stays open to knocks. Try again in a moment, or Rebuild it.' }]);
    expect(w.store.getAgent(id)?.allowKnocks).toBe(true);
    expect(writes).toEqual(['telegram:pairing', 'discord:pairing']);
  });

  it('turned on while a change holds the agent: answered on, the door opened once it is free (its hold kept meanwhile)', async () => {
    const w = await telegram({ running: true });
    const id = await w.add();
    await w.withBot(id);
    const writes = doors(w);
    w.store.setAgentState(id, 'REBUILDING');
    const release = w.busy(id);
    const r = await w.inject('POST', `/v1/agents/${id}/allow-knocks`, { on: true });
    expect([r.statusCode, r.json()]).toEqual([200, { allowKnocks: true }]);
    expect(writes).toEqual([]);
    expect(w.store.agentHolds('knock-door').map((h) => h.agentId)).toEqual([id]);
    w.store.setAgentState(id, 'RUNNING');
    release();
    await vi.waitFor(() => expect(writes).toEqual(['telegram:pairing']));
    await vi.waitFor(() => expect(w.store.agentHolds('knock-door')).toEqual([]));
  });
});

afterEach(async () => {
  for (const c of closers.splice(0)) await c();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('Telegram detach stops the runtime whatever the record says (HB-0273)', () => {
  it('a STOPPED record whose container still runs: stopped before its bot is released', async () => {
    const w = await world();
    await w.agent('kitchen', { state: 'STOPPED', webOnly: false });
    w.store.insertChannel({ id: 'ch', agentId: 'kitchen', kind: 'telegram', accountId: 'kitchen_helper_bot', secretRef: 'pool/kitchen', deepLink: 'https://t.me/kitchen_helper_bot', createdAt: 'now' });
    w.channel.pool.owns = () => true;
    let phaseAtRelease = '';
    w.channel.release = async () => { phaseAtRelease = w.provider.runtimes.get('mock://kitchen')!.phase; };
    const r = await w.f.inject({ method: 'DELETE', url: '/v1/agents/kitchen/telegram', headers: H });
    expect(r.statusCode).toBe(202);
    expect(phaseAtRelease).toBe('stopped');
    expect(w.store.getChannelForAgent('kitchen')).toBeUndefined();
  });

  it('a runtime that will not stop keeps its bot, and the detach says so', async () => {
    const w = await world();
    await w.agent('garden', { webOnly: false });
    w.store.insertChannel({ id: 'ch', agentId: 'garden', kind: 'telegram', accountId: 'garden_helper_bot', secretRef: 'pool/garden', deepLink: 'https://t.me/garden_helper_bot', createdAt: 'now' });
    w.provider.stop = async () => { throw new Error('daemon not answering'); };
    const r = await w.f.inject({ method: 'DELETE', url: '/v1/agents/garden/telegram', headers: H });
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toMatch(/did not stop/);
    expect(w.released).toEqual([]);
    expect(w.store.getChannelForAgent('garden')?.accountId).toBe('garden_helper_bot');
  });
});

describe('a delete during Telegram attach (HB-0296, HB-1791)', () => {
  it('refuses the delete while the agent is finding its bot', async () => {
    const w = await world();
    await w.agent('laundry');
    const entered = deferred(), gate = deferred();
    w.channel.provision = async () => {
      entered.resolve(); await gate.promise;
      await w.secrets.put('channel/late', 'made-up-bot-secret');
      return { accountId: 'laundry_helper_bot', secretRef: 'channel/late', deepLink: 'https://t.me/laundry_helper_bot' };
    };
    const add = w.f.inject({ method: 'POST', url: '/v1/agents/laundry/telegram', headers: H, payload: {} });
    await entered.promise;
    try {
      expect(isBusy('laundry')).toBe(true);
      const del = await w.f.inject({ method: 'DELETE', url: '/v1/agents/laundry', headers: H });
      expect([del.statusCode, del.json().error]).toEqual([409, 'Another operation is already running on this agent.']);
    } finally { gate.resolve(); }
    const r = await add;
    expect(r.statusCode, r.body).toBe(202);
    expect(w.store.getChannelForAgent('laundry')?.accountId).toBe('laundry_helper_bot');
    expect(w.secrets.map.has('channel/late')).toBe(true);
    expect(w.released).toEqual([]);
  });
});

import { afterAll, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { registerInstallSignIn } from '../src/api/routes.js';
import type { ChannelProvisioner } from '../src/channels/channel.js';
import { ChatCredentialError } from '../src/secrets/secretStore.js';
import { migrateAgent } from '../src/orchestrator/transfer/migrate.js';
import { quietOperations } from './helpers/quietOperations.js';
import { testWorld } from './helpers/testWorld.js';

/**
 * HB-2192. An agent on a bot from the pool (as the setup guide parks the
 * first one) moved to another Hatchabot, and that other server is gone or was
 * only tried out. The page offers "Runs here again" on the copy left here: it
 * said "Detach Telegram first", and Detach said "clear it first: Runs here
 * again". Neither ever worked, so the agent could not run here again.
 */
const servers: FastifyInstance[] = [];
afterAll(async () => { for (const f of servers) await f.close(); });

async function otherServer() {
  const { store, secrets, f, register } = testWorld();
  store.insertHost({ id: 'hB', ownerId: 'owner-b', kind: 'local', provider: 'mock', name: 'dest', settings: {}, createdAt: 'now' });
  store.insertAIProfile({ id: 'pB', ownerId: 'owner-b', name: 'B-AI', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/pB', createdAt: 'now' });
  await secrets.put('ai/pB', 'made-up-key-b');
  const signIn = await registerInstallSignIn(f, { password: 'made-up-password', secret: Buffer.alloc(32, 7), cliToken: (t) => store.resolveCliToken(t) });
  await register({ ...signIn, channel: { kind: 'telegram', pool: { availableCount: () => 0, owns: () => false }, release: async () => {} } as unknown as ChannelProvisioner as never });
  await f.listen({ port: 0, host: '127.0.0.1' });
  servers.push(f);
  return { store, url: `http://127.0.0.1:${(f.server.address() as { port: number }).port}`, token: store.createCliToken('owner-b', 'peer').token };
}

const OWNER = 'user-owner', H = { 'x-hatchabot-owner': OWNER };

/** This Hatchabot, its agent Kitchen on the pool bot @kitchenbot, moved to the other one for real. */
async function movedAway(o: { pasted?: boolean } = {}) {
  const dest = await otherServer();
  const w = testWorld({ localOwner: OWNER });
  const { store, secrets, provider, channel, f, register } = w;
  store.insertAIProfile({ id: 'pA', ownerId: OWNER, name: 'A-AI', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/pA', createdAt: 'now' });
  store.insertAgent({ id: 'a1', ownerId: OWNER, name: 'Kitchen', slug: 'kitchen', state: 'PROVISIONING', aiProfileId: 'pA', hostId: 'h1', persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now' });
  store.insertMembership({ id: 'm1', agentId: 'a1', userId: OWNER, role: 'owner', status: 'active' });
  await secrets.put('ai/pA', 'made-up-key-a');
  await secrets.put('peer/tok', dest.token);
  const secretRef = o.pasted ? 'channel/a1/bot-token' : 'telegram/bot/kitchenbot';
  if (o.pasted) await secrets.put(secretRef, 'made-up-bot-token');
  else {
    await channel.pool.addToPool('kitchenbot', 'made-up-bot-token', OWNER);
    channel.pool.entries[0]!.leasedTo = 'a1';
  }
  store.insertChannel({ id: 'c1', agentId: 'a1', kind: 'telegram', accountId: 'kitchenbot', secretRef, deepLink: 'https://t.me/kitchenbot', createdAt: 'now' });
  const { runtimeRef } = await provider.provision({ agentId: 'a1', slug: 'kitchen', workspace: { files: {}, configPatch: { agentId: 'kitchen', authMode: 'api-key' } }, env: { BOT_OF_KITCHENBOT: 'made-up-bot-token' } });
  store.setAgentRuntimeRef('a1', runtimeRef);
  await provider.start(runtimeRef);
  store.setAgentState('a1', 'RUNNING');
  provider.stateStore.set(runtimeRef, Buffer.from('the-volume'));
  await register({});
  servers.push(f);
  await migrateAgent({ afterStart: () => {}, store, operations: quietOperations(store), secrets, provider, channel, sleep: async () => {} } as never, 'a1',
    { id: 'peer1', ownerId: OWNER, name: 'Desktop', url: dest.url, secretRef: 'peer/tok', createdAt: 'now' } as never);
  expect(dest.store.listAgents('owner-b').map((a) => a.slug)).toEqual(['kitchen']);
  expect(store.getAgent('a1')!.migratedTo).toContain('Desktop');
  const ask = async (method: string, path: string, payload?: unknown) => {
    const r = await f.inject({ method: method as never, url: `/v1/agents/a1${path}`, headers: H, payload: payload as never });
    const body = r.json() as { error?: string; botLeft?: string; migratedTo?: string };
    return { status: r.statusCode, error: body.error, body };
  };
  return { ...w, ask };
}

const settled = (w: Awaited<ReturnType<typeof movedAway>>, state: string) => vi.waitFor(() => expect(w.store.getAgent('a1')!.state).toBe(state), { timeout: 10_000 });
const invite = (w: Awaited<ReturnType<typeof movedAway>>) => w.store.insertInvite({ id: 'i1', agentId: 'a1', code: 'MADEUP2345', role: 'user', createdBy: OWNER, createdAt: 'now', expiresAt: new Date(Date.now() + 86_400_000).toISOString() });
const invitesOpen = (w: Awaited<ReturnType<typeof movedAway>>) => (w.store.rawDb().prepare('SELECT count(*) AS n FROM invites WHERE redeemed_at IS NULL').get() as { n: number }).n;

it('its bot went with it: "Runs here again" brings the agent back without it, says so, and it starts and takes another bot', async () => {
  const w = await movedAway();
  invite(w);
  const r = await w.ask('PATCH', '', { runsHere: true });
  expect(r.status, r.error).toBe(200);
  expect(r.body.botLeft).toContain('@kitchenbot went with it to the other Hatchabot and stays there');
  expect(w.store.getAgent('a1')).toMatchObject({ state: 'STOPPED', webOnly: true });
  expect(w.store.getAgent('a1')!.migratedTo).toBeUndefined();
  expect(w.store.getChannelForAgent('a1')).toBeUndefined();
  expect(invitesOpen(w)).toBe(0); // they open the bot that is not here

  // What it was built with still has the bot, which the copy over there polls: the start is a rebuild, without it.
  const builtWith = () => JSON.stringify(w.provider.runtimes.get(w.store.getAgent('a1')!.runtimeRef!)!.spec);
  expect(builtWith()).toContain('made-up-bot-token');
  expect((await w.ask('POST', '/start')).status).toBeLessThan(300);
  await settled(w, 'RUNNING');
  expect(builtWith()).not.toMatch(/kitchenbot|made-up-bot-token/i);

  await w.channel.pool.addToPool('sparebot', 'made-up-spare-token', OWNER);
  // The world's channel leases nothing by itself: a spare one taken, as the real pool takes it.
  Object.assign(w.channel, { provision: async () => {
    w.channel.pool.entries.find((e) => e.username === 'sparebot')!.leasedTo = 'a1';
    return { accountId: 'sparebot', secretRef: 'telegram/bot/sparebot', deepLink: 'https://t.me/sparebot' };
  } });
  const next = await w.ask('POST', '/telegram', {});
  expect(next.status, JSON.stringify(next.body)).toBe(202);
  expect(w.store.getChannelForAgent('a1')!.accountId).toBe('sparebot');
  expect(w.store.getAgent('a1')!.webOnly).toBeFalsy();
});

it('its bot is still here (a pasted one): it keeps it, its invites too, and nothing is said of a bot left', async () => {
  const w = await movedAway({ pasted: true });
  invite(w);
  const r = await w.ask('PATCH', '', { runsHere: true });
  expect(r.status, r.error).toBe(200);
  expect(r.body.botLeft).toBeUndefined();
  expect(w.store.getAgent('a1')!.migratedTo).toBeUndefined();
  expect(w.store.getAgent('a1')!.rebuildOnStart).toBeUndefined();
  expect(w.store.getChannelForAgent('a1')!.accountId).toBe('kitchenbot');
  expect(invitesOpen(w)).toBe(1);
});

it('a token that is here but cannot be read (another key in .env) is not one that went away: refused, and its bot kept', async () => {
  const w = await movedAway({ pasted: true });
  const get = w.secrets.get.bind(w.secrets);
  w.secrets.get = async (ref) => { if (ref === 'channel/a1/bot-token') throw new ChatCredentialError('CHAT_READ_FAILED', 'Could not read a stored credential.'); return get(ref); };
  const r = await w.ask('PATCH', '', { runsHere: true });
  expect([r.status, r.error]).toEqual([409, expect.stringContaining('could not be read here, so nothing was changed')]);
  expect(w.store.getAgent('a1')!.migratedTo).toContain('Desktop');
  expect(w.store.getChannelForAgent('a1')!.accountId).toBe('kitchenbot');
});

it('pressed twice, the first slow: a bot connected meanwhile is not taken off', async () => {
  const w = await movedAway();
  // Both requests have seen the token gone; the second writes once the first is done and a new bot is on.
  const get = w.secrets.get.bind(w.secrets);
  let asked = 0, go!: () => void;
  const later = new Promise<void>((r) => { go = r; });
  w.secrets.get = async (ref) => {
    if (ref === 'telegram/bot/kitchenbot' && ++asked === 1) await later;
    return get(ref);
  };
  const slow = w.ask('PATCH', '', { runsHere: true });
  await vi.waitFor(() => expect(asked).toBe(1));
  expect((await w.ask('PATCH', '', { runsHere: true })).body.botLeft).toBeDefined();
  w.store.insertChannel({ id: 'c2', agentId: 'a1', kind: 'telegram', accountId: 'sparebot', secretRef: 'telegram/bot/sparebot', deepLink: 'https://t.me/sparebot', createdAt: 'now' });
  w.store.setAgentWebOnly('a1', false);
  go();
  const r = await slow;
  expect([r.status, r.body.botLeft]).toEqual([200, undefined]);
  expect(w.store.getChannelForAgent('a1')!.accountId).toBe('sparebot');
  expect(w.store.getAgent('a1')!.webOnly).toBeFalsy();
});

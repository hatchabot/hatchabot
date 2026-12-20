import { afterAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { registerInstallSignIn } from '../src/api/routes.js';
import { testWorld } from './helpers/testWorld.js';
import { MigrateError, migrateAgent, versionBehind } from '../src/orchestrator/transfer/migrate.js';
import type { ChannelProvisioner } from '../src/channels/channel.js';
import { quietOperations } from './helpers/quietOperations.js';

/**
 * Cross-server rehost over REAL HTTP: two in-process servers, real auth (a CLI
 * bearer token, exactly what peers use), real routes on the destination. The
 * unit tests stub the peer with canned Responses; this is the transport layer
 * they can't see — preflight refusals travelling the wire, the import route's
 * body handling, and the source's rollback behaviour on refusal.
 */

const channelStub = {
  kind: 'telegram',
  pool: { availableCount: () => 0, owns: () => false },
  release: async () => {},
} as unknown as ChannelProvisioner;

const openServers: FastifyInstance[] = [];
afterAll(async () => { for (const f of openServers) await f.close(); });

/** A destination server with real routes + real bearer auth, listening on 127.0.0.1. */
async function destination(listen = true) {
  const { store, secrets, provider, f, register } = testWorld();
  store.insertHost({ id: 'hB', ownerId: 'owner-b', kind: 'local', provider: 'mock', name: 'dest', settings: {}, createdAt: 'now' });
  store.insertAIProfile({ id: 'pB', ownerId: 'owner-b', name: 'B-AI', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/pB', createdAt: 'now' });
  await secrets.put('ai/pB', 'sk-b');

  const signIn = await registerInstallSignIn(f, {
    password: 'dest-password',
    secret: Buffer.alloc(32, 7), // session-cookie HMAC key; any 32 bytes for tests
    cliToken: (token) => store.resolveCliToken(token),
  });
  const requests: string[] = [];
  f.addHook('onRequest', async req => { requests.push(req.url); });
  await register({ ...signIn, channel: channelStub as never });
  if (listen) await f.listen({ port: 0, host: '127.0.0.1' });
  openServers.push(f);
  const addr = f.server.address() as { port: number } | null;
  const { token } = store.createCliToken('owner-b', 'peer');
  return { store, provider, f, requests, url: `http://127.0.0.1:${addr?.port ?? 0}`, token };
}

/** A source world with one RUNNING agent, wired to trust the destination. */
async function source(dest: { url: string; token: string }) {
  const { store, secrets, provider } = testWorld();
  store.insertHost({ id: 'hA', ownerId: 'o', kind: 'local', provider: 'mock', name: 'src', settings: {}, createdAt: 'now' });
  store.insertAIProfile({ id: 'pA', ownerId: 'o', name: 'A-AI', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/pA', createdAt: 'now' });
  store.insertAgent({ id: 'a1', ownerId: 'o', name: 'Kitchen', slug: 'kitchen', state: 'PROVISIONING', aiProfileId: 'pA', hostId: 'hA', persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now' });
  store.insertMembership({ id: 'm1', agentId: 'a1', userId: 'o', role: 'owner', status: 'active' });
  store.insertChannel({ id: 'c1', agentId: 'a1', kind: 'telegram', accountId: 'kitchenbot', secretRef: 'chan/a1', deepLink: 'https://t.me/kitchenbot', createdAt: 'now' });
  await secrets.put('ai/pA', 'sk-a');
  await secrets.put('chan/a1', 'bot-token-secret');
  await secrets.put('peer/tok', dest.token);
  const { runtimeRef } = await provider.provision({
    agentId: 'a1', slug: 'kitchen',
    workspace: { files: {}, configPatch: { agentId: 'kitchen', authMode: 'api-key' } }, env: {},
  });
  store.setAgentRuntimeRef('a1', runtimeRef);
  await provider.start(runtimeRef);
  store.setAgentState('a1', 'RUNNING');
  provider.stateStore.set(runtimeRef, Buffer.from('the-volume'));
  const peer = { id: 'p1', ownerId: 'o', name: 'Desktop', url: dest.url, secretRef: 'peer/tok', createdAt: 'now' };
  const deps = { afterStart: () => {}, store, operations: quietOperations(store), secrets, provider, channel: channelStub as never, sleep: async () => {} };
  return { store, provider, deps, peer };
}

describe('rehost over real HTTP', () => {
  it('moves the agent: it lands on the destination, the source is tombstoned STOPPED', async () => {
    const dest = await destination();
    const src = await source(dest);

    const res = await migrateAgent(src.deps as never, 'a1', src.peer as never);
    expect(res.sourceState).toBe('STOPPED');

    // Landed: same slug, owned by the token's account, with the bot's secret.
    const arrived = dest.store.listAgents('owner-b').find((a) => a.slug === 'kitchen');
    expect(arrived).toBeDefined();
    expect(arrived!.name).toBe('Kitchen');
    // Source is tombstoned in place: STOPPED, marked moved, never deleted.
    const left = src.store.getAgent('a1')!;
    expect(left.state).toBe('STOPPED');
    expect(left.migratedTo).toBeTruthy();
  });

  it('a slug collision is refused over the wire and the source keeps RUNNING', async () => {
    const dest = await destination();
    // The destination already has a "kitchen" (any owner counts).
    dest.store.insertAgent({ id: 'zz', ownerId: 'owner-b', name: 'Kitchen', slug: 'kitchen', state: 'RUNNING', aiProfileId: 'pB', hostId: 'hB', persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now' });
    const src = await source(dest);

    await expect(migrateAgent(src.deps as never, 'a1', src.peer as never))
      .rejects.toThrow(/already lives here/);
    // Refused at preflight — nothing moved, nothing stopped, no tombstone.
    const a = src.store.getAgent('a1')!;
    expect(a.state).toBe('RUNNING');
    expect(a.migratedTo).toBeUndefined();
  });

  it('refuses a full destination at preflight before the source stops, and exempts the machine owner', async () => {
    vi.stubEnv('HATCHABOT_MAX_AGENTS_PER_ACCOUNT', '1');
    try {
      const dest = await destination(false);
      const { token } = dest.store.createCliToken('guest', 'peer');
      for (const ownerId of ['guest', 'owner-b']) {
        dest.store.insertAgent({ id: `garden-${ownerId}`, ownerId, name: 'Garden', slug: 'garden', state: 'RUNNING',
          aiProfileId: 'pB', hostId: 'hB', persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now' });
      }
      const src = await source({ url: dest.url, token });
      const stop = vi.spyOn(src.provider, 'stop');
      const peerFetch = async (url: string, init: RequestInit) => {
        const r = await dest.f.inject({ method: 'POST', url: new URL(url).pathname,
          headers: Object.fromEntries(new Headers(init.headers)), payload: init.body as string });
        return new Response(r.body, { status: r.statusCode });
      };
      await expect(migrateAgent({ ...src.deps, peerFetch } as never, 'a1', src.peer))
        .rejects.toThrow(/limit of 1 agents/);
      expect(stop).not.toHaveBeenCalled();
      expect(dest.requests).toEqual(['/v1/agents/preflight']);
      expect(src.store.getAgent('a1')?.state).toBe('RUNNING');
      const owner = await dest.f.inject({ method: 'POST', url: '/v1/agents/preflight',
        headers: { authorization: `Bearer ${dest.token}` }, payload: { slug: 'kitchen', accountId: 'kitchenbot', offerMove: true } });
      expect(owner.json()).toMatchObject({ ok: true, moveId: expect.any(String) });
    } finally { vi.unstubAllEnvs(); }
  });

  // A pinned derived image travels as its recipe, and is rebuilt there only
  // because the token belongs to that server's owner.
  const pinDerived = (src: Awaited<ReturnType<typeof source>>) => {
    src.store.upsertDerivedImage({ name: 'media', tag: 'hatchabot-runtime:derived-media', base: 'hatchabot-runtime:2026.7.1-2', dockerfile: 'RUN apt-get install -y ffmpeg', createdBy: 'o' });
    src.store.setDerivedImageStatus('media', 'READY');
    src.store.setAgentImage('a1', 'hatchabot-runtime:derived-media');
  };

  // The destination's ⭐ Default is another vendor's while it has one of the
  // agent's own (audit #001, HB-0228): refused, offering that source, and a
  // move that names it lands there.
  const otherVendorDefault = (dest: Awaited<ReturnType<typeof destination>>) => {
    dest.store.insertAIProfile({ id: 'pD', ownerId: 'owner-b', name: 'House API', vendor: 'openai', kind: 'api_key', model: 'gpt-4o', secretRef: 'ai/pD', createdAt: 'now' });
    dest.store.setAIProfileDefault('pD');
  };

  it('a Default of another vendor is refused with the matching source offered; the source keeps RUNNING', async () => {
    const dest = await destination();
    otherVendorDefault(dest);
    const src = await source(dest);
    const err = await migrateAgent(src.deps as never, 'a1', src.peer as never).catch((e) => e);
    expect(err).toBeInstanceOf(MigrateError);
    expect(err.userMessage).toMatch(/⭐ Default source, House API \(openai\/gpt-4o\), not B-AI\. Move it onto B-AI instead/);
    expect(err.sourceChoice).toEqual({ id: 'pB', name: 'B-AI', vendor: 'anthropic', model: 'claude-opus-4-8' });
    expect(src.store.getAgent('a1')!.state).toBe('RUNNING');
    expect(dest.store.listAgents('owner-b')).toEqual([]);
  });

  it('a move onto the offered source lands on it, not on the Default', async () => {
    const dest = await destination();
    otherVendorDefault(dest);
    const src = await source(dest);
    const res = await migrateAgent(src.deps as never, 'a1', src.peer as never, { aiProfileId: 'pB' });
    expect(res.sourceState).toBe('STOPPED');
    expect(dest.store.listAgents('owner-b').find((a) => a.slug === 'kitchen')?.aiProfileId).toBe('pB');
  });

  it('a chosen source that is not there (any more) is refused before anything stops', async () => {
    const dest = await destination();
    const src = await source(dest);
    await expect(migrateAgent(src.deps as never, 'a1', src.peer as never, { aiProfileId: 'gone-source' }))
      .rejects.toThrow(/AI source chosen for it is not on this server any more/);
    expect(src.store.getAgent('a1')!.state).toBe('RUNNING');
  });

  it('a pinned image is rebuilt on the destination from its recipe', async () => {
    const dest = await destination();
    dest.provider.publishedBases.add('hatchabot-runtime:2026.7.1-2');
    const src = await source(dest);
    pinDerived(src);

    const res = await migrateAgent(src.deps as never, 'a1', src.peer as never);
    expect(res.sourceState).toBe('STOPPED');
    const arrived = dest.store.listAgents('owner-b').find((a) => a.slug === 'kitchen');
    expect(arrived?.image).toBe('hatchabot-runtime:derived-media'); // the pin travelled
    expect(dest.provider.built.map((b) => b.tag)).toEqual(['hatchabot-runtime-check:derived-media']);
    expect(dest.provider.tags.map((t) => t.tag)).toContain('hatchabot-runtime:derived-media');
    expect(dest.provider.built[0]!.dockerfile).toContain('RUN apt-get install -y ffmpeg');
    // It is one of that machine's images now, so it can travel on from there.
    expect(dest.store.getDerivedImage('media')?.status).toBe('READY');
  });

  it.each(['HTTP', 'injection'])("won't build for a token that isn't the destination owner's (%s): refuses before stopping or restoring", async transport => {
    const dest = await destination(transport === 'HTTP');
    dest.provider.publishedBases.add('hatchabot-runtime:2026.7.1-2');
    dest.store.insertAIProfile({ id: 'pC', ownerId: 'guest', name: 'C-AI', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/pB', createdAt: 'now', shared: true } as never);
    const { token } = dest.store.createCliToken('guest', 'peer');
    const src = await source({ url: dest.url, token });
    pinDerived(src);

    const stop = vi.spyOn(src.provider, 'stop');
    const deps = { ...src.deps, ...(transport === 'injection' && {
      peerFetch: async (url: string, init: RequestInit) => {
        const r = await dest.f.inject({ method: 'POST', url: new URL(url).pathname,
          headers: Object.fromEntries(new Headers(init.headers)), payload: init.body as string });
        return new Response(r.body, { status: r.statusCode });
      },
    }) };
    await expect(migrateAgent(deps as never, 'a1', src.peer as never))
      .rejects.toThrow(/Desktop.*won't build it for this move .*--drop-pin.*import it there as its owner/s);
    expect(stop).not.toHaveBeenCalled();
    expect(dest.requests).toEqual(['/v1/agents/preflight']);
    expect(dest.provider.built).toEqual([]);
    expect(src.store.getAgent('a1')!.state).toBe('RUNNING');
    expect(src.store.getAgent('a1')!.migratedTo).toBeUndefined();
  });

  it('--drop-pin moves it onto the default image, building nothing', async () => {
    const dest = await destination();
    const src = await source(dest);
    pinDerived(src);
    const res = await migrateAgent(src.deps as never, 'a1', src.peer as never, { allowDroppedPin: true });
    expect(res.sourceState).toBe('STOPPED');
    const arrived = dest.store.listAgents('owner-b').find((a) => a.slug === 'kitchen');
    expect(arrived?.image).toBeUndefined();
    expect(dest.provider.built).toEqual([]);
  });

  it('a bad peer token is a clean auth error, not a hang or a half-move', async () => {
    const dest = await destination();
    const src = await source({ url: dest.url, token: 'hatchabot_wrong' });
    await expect(migrateAgent(src.deps as never, 'a1', src.peer as never))
      .rejects.toThrow(/rejected our access token/);
    expect(src.store.getAgent('a1')!.state).toBe('RUNNING');
  });
});

describe('versionBehind (image-skew guard)', () => {
  it('compares dotted versions numerically, not lexicographically', () => {
    expect(versionBehind('2026.9.8', 'v2026.7.1')).toBe(false);
    expect(versionBehind('2026.7.1', 'v2026.7.1')).toBe(false);
    expect(versionBehind('v2026.7.1', '2026.9.8')).toBe(true);
    expect(versionBehind('2026.7.1-2', '2026.10.0')).toBe(true);  // the string-compare trap
    expect(versionBehind('2026.8.0-9007199254740992', '2026.8.0-9007199254740993')).toBe(true);
    expect(versionBehind('2026.10.0', '2026.7.1-2')).toBe(false);
    expect(versionBehind('2026.7.1-2', '2026.7.1-2')).toBe(false); // equal is fine
    expect(versionBehind('2026.7.1', '2026.7.1-2')).toBe(true);    // build suffix counts
    // A prerelease comes before its release (#158).
    expect(versionBehind('2026.9.6', '2026.9.6-rc.1')).toBe(false);
    expect(versionBehind('2026.9.6-rc.1', '2026.9.6')).toBe(true);
    expect(versionBehind('2026.9.6-rc.2', '2026.9.6-rc.10')).toBe(true);
    expect(versionBehind('2026.9.6-beta.1', '2026.9.6-rc.1')).toBe(true);
    expect(versionBehind('2026.9.6-rc.1', '2026.9.5-2')).toBe(false);
    expect(versionBehind('2026.9.6-rc.1', '2026.9.6-rc.1')).toBe(false);
  });
});

import { randomBytes } from 'node:crypto';
import { releaseLabels } from './fixtures/openclawReleases.js';
import { describe, expect, it, vi, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { destinationHasAgent, isDefiniteRefusal, migrateAgent, MigrateError, moveIdFrom, moveState, preflight, receiveMove, recoverMigrate, resumeMigrate } from '../src/orchestrator/transfer/migrate.js';
import { exportAgent, importAgent, unpackExport } from '../src/orchestrator/transfer/transfer.js';
import { beginOperation, newBootForTests } from '../src/orchestrator/coordination/operations.js';
import { isBusy } from '../src/orchestrator/coordination/busy.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { Store } from '../src/store/store.js';
import type { ChannelProvisioner } from '../src/channels/channel.js';
import { viaGlobalFetch, makeWorld, seedRunningAgent, as } from './support/world.js';
import { quietOperations } from './helpers/quietOperations.js';
import { NO_OPS_DOOR } from '../src/ops/opsServer.js';
import { MemSecrets } from './helpers/memSecrets.js';

const channelStub = { kind: 'telegram' } as unknown as ChannelProvisioner;
const PEER = { id: 'peer1', name: 'Desktop', url: 'http://desktop:8080', secretRef: 'peer/tok' };

async function world() {
  const store = new Store(new Database(':memory:'));
  const secrets = new MemSecrets();
  const provider = new MockProvider();
  store.insertHost({
    id: 'h1', ownerId: 'o', kind: 'local', provider: 'mock', name: 'box',
    settings: {}, createdAt: 'now',
  });
  store.insertAIProfile({
    id: 'p1', ownerId: 'o', name: 'Claude', vendor: 'anthropic', kind: 'api_key',
    model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now',
  });
  store.insertAgent({
    id: 'a1', ownerId: 'o', name: 'Kitchen', slug: 'kitchen', state: 'PROVISIONING',
    aiProfileId: 'p1', hostId: 'h1', persona: '', sharedMemory: true,
    createdAt: 'now', updatedAt: 'now',
  });
  store.insertMembership({ id: 'm1', agentId: 'a1', userId: 'o', role: 'owner', status: 'active' });
  await secrets.put('ai/p1', 'sk');
  await secrets.put('chan/a1', 'bot-token');
  await secrets.put('peer/tok', 'hatchabot_peertoken');
  store.insertChannel({
    id: 'c1', agentId: 'a1', kind: 'telegram', accountId: 'kitchenbot',
    secretRef: 'chan/a1', deepLink: 'https://t.me/kitchenbot', createdAt: 'now',
  });
  const { runtimeRef } = await provider.provision({
    agentId: 'a1', slug: 'kitchen',
    workspace: { files: {}, configPatch: { agentId: 'kitchen', authMode: 'api-key' } },
    env: {},
  });
  store.setAgentRuntimeRef('a1', runtimeRef);
  await provider.start(runtimeRef);
  store.setAgentState('a1', 'RUNNING');
  provider.stateStore.set(runtimeRef, Buffer.from('memory'));
  return { store, secrets, provider, deps: { afterStart: () => {}, store, operations: quietOperations(store), secrets, provider, channel: channelStub, sleep: async () => {}, peerFetch: viaGlobalFetch } };
}

function closedReply(url: string) {
  return { state: 'failed', move: url.split('/').at(-1), ownerId: 'destination-owner', closedForMs: 86_400_000 };
}

/** Stub the peer's HTTP surface. */
function peerResponds(handlers: { preflight?: any; import?: any; importStatus?: number }) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (url: any) => {
    const u = String(url);
    if (u.endsWith('/v1/agents/preflight')) {
      return new Response(JSON.stringify(handlers.preflight ?? { ok: true, reasons: [], ownerId: 'destination-owner' }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    }
    if (u.includes('/v1/moves/')) return Response.json(closedReply(u));
    if (u.endsWith('/v1/agents/restore')) {
      return new Response(JSON.stringify(handlers.import ?? { id: 'remote1', name: 'Kitchen', state: 'RUNNING' }), {
        status: handlers.importStatus ?? 201, headers: { 'content-type': 'application/json' },
      });
    }
    throw new Error(`unexpected fetch ${u}`);
  });
}

afterEach(() => vi.restoreAllMocks());

describe('preflight', () => {
  it('compares known peer releases and accepts an unknown release on either server', async () => {
    const w = await world();
    for (const { label, olderPeer } of releaseLabels) {
      const result = preflight(w.store, 'o', { slug: 'newname', accountId: 'otherbot', vendor: 'anthropic', openclawVersion: '2026.8.0' }, { openclawVersion: label });
      expect(result.ok, label).toBe(!olderPeer);
    }
    for (const [from, to, ok] of [
      ['2026.9.8', '2026.9', true], ['2026.8.0', '2026.7.1extra', false],
      ['2026.8.0-1', 'nightly', true], ['nightly', '2026.7.1', true],
      ['v2026.8.0', '2026.7.1', false], ['2026.9.8', 'v2026.9.8', true],
      ['2026.8.0-1', '2026.8.0', false], ['2026.8.0-rc.2', '2026.8.0', true],
    ] as const) {
      const result = preflight(w.store, 'o', { slug: 'newname', accountId: 'otherbot', vendor: 'anthropic', openclawVersion: from }, { openclawVersion: to });
      expect(result.ok, from + ' to ' + to).toBe(ok);
      if (!ok) expect(result.reasons.join(' ')).toContain('older than');
    }
  });

  it('accepts when nothing collides', async () => {
    const w = await world();
    const a = preflight(w.store, 'o', { slug: 'newname', accountId: 'otherbot', vendor: 'anthropic' });
    expect(a.ok).toBe(true);
    expect(a.aiModel).toBe('claude-opus-4-8');
  });

  it('another account\'s agent with the same slug is no reason to refuse: the import\'s rule is per owner (HB-0421)', async () => {
    const w = await world();
    expect(preflight(w.store, 'someone-else', { slug: 'kitchen', accountId: 'freshbot', vendor: 'anthropic' }).reasons.join(' ')).not.toMatch(/already lives here/);
    expect(preflight(w.store, 'o', { slug: 'kitchen', accountId: 'freshbot', vendor: 'anthropic' }).reasons.join(' ')).toMatch(/already lives here/);
  });

  it('refuses a slug or bot that already lives here, and says which', async () => {
    const w = await world();
    const a = preflight(w.store, 'o', { slug: 'kitchen', accountId: 'kitchenbot' });
    expect(a.ok).toBe(false);
    expect(a.reasons.join(' ')).toMatch(/already lives here/);
    expect(a.reasons.join(' ')).toMatch(/already wired/);
  });

  it('refuses a bot that is a spare in this machine\'s pool (any case): two agents would share it', async () => {
    const w = await world();
    const { TelegramPoolProvisioner } = await import('../src/channels/telegramPool.js');
    const pool = new TelegramPoolProvisioner((w.store as any).db, new MemSecrets(), { fetchImpl: (async () => new Response('{"ok":true}')) as any });
    await pool.addToPool('sparebot', 'tok-s');
    const a = preflight(w.store, 'o', { slug: 'fresh', accountId: 'SpareBot', vendor: 'anthropic' });
    expect(a.ok).toBe(false);
    expect(a.reasons.join(' ')).toMatch(/spare bot in this machine's pool/);
  });

  it('refuses a local-model agent when the destination has no local source', async () => {
    const w = await world(); // only an anthropic profile exists here
    const a = preflight(w.store, 'o', { slug: 'fresh', accountId: 'freshbot', vendor: 'local' });
    expect(a.ok).toBe(false);
    expect(a.reasons.join(' ')).toMatch(/no local model server/i);
    expect(a.warnings).toContain('vendor-mismatch');
    // and it names what it WOULD have fallen back to, so the owner can judge
    expect(a.reasons.join(' ')).toMatch(/Claude/);
  });

  it('accepts when the vendor matches', async () => {
    const w = await world();
    const a = preflight(w.store, 'o', { slug: 'fresh', accountId: 'freshbot', vendor: 'anthropic' });
    expect(a.ok).toBe(true);
  });

  it('refuses when the destination has no AI source', () => {
    const store = new Store(new Database(':memory:'));
    store.insertHost({
      id: 'h1', ownerId: 'o', kind: 'local', provider: 'mock', name: 'box',
      settings: {}, createdAt: 'now',
    });
    const a = preflight(store, 'o', { slug: 's', accountId: 'b' });
    expect(a.ok).toBe(false);
    expect(a.reasons.join(' ')).toMatch(/No AI source/);
  });
});

describe('migrateAgent', () => {
  it('never exports when the destination refuses on a vendor mismatch', async () => {
    const w = await world();
    peerResponds({
      preflight: { ok: false, reasons: ['No matching AI source: it runs on a local model…'], warnings: ['vendor-mismatch'] },
    });
    await expect(migrateAgent(w.deps as any, 'a1', PEER)).rejects.toThrow(/No matching AI source/);
    expect(w.store.getAgent('a1')!.state).toBe('RUNNING'); // untouched
  });

  it('sends the running image release to preflight and records it in the exported copy', async () => {
    const w = await world();
    const imageId = 'sha256:' + 'a'.repeat(64);
    w.provider.infoOverride.set(w.store.getAgent('a1')!.runtimeRef!, { imageId, openclawVersion: 'nightly' });
    const inspect = vi.spyOn(w.provider, 'currentImageInfo')
      .mockRejectedValue(new Error('image inspection unavailable after preflight'))
      .mockResolvedValueOnce({ openclawVersion: 'nightly', buildInputs: 'v1;openclaw=2026.8.0;engine=none;packages=;node=node:22;channels=;channel-plugins=;plugins=;plugin-install=link;embed-plugin=;claude-code=;by-hand=;release=' });
    const peer = peerResponds({});
    await migrateAgent(w.deps as any, 'a1', PEER);
    const body = (path: string) => peer.mock.calls.find(([url]) => String(url).endsWith(path))?.[1]?.body;
    expect(JSON.parse(String(body('/preflight'))).openclawVersion).toBe('2026.8.0');
    expect((await unpackExport(body('/restore') as Buffer)).raw).toMatchObject({ openclawVersion: '2026.8.0' });
    expect(inspect.mock.calls).toEqual([[imageId]]);
  });

  it('moves the agent and leaves the source STOPPED, never deleted', async () => {
    const w = await world();
    peerResponds({});
    const res = await migrateAgent(w.deps as any, 'a1', PEER);
    expect(res).toMatchObject({ movedTo: 'Desktop', remoteAgentId: 'remote1' });
    // one poller per bot: the source must not be running
    expect(w.store.getAgent('a1')!.state).toBe('STOPPED');
    // and it still exists — deleting it is the owner's decision
    expect(w.store.getAgent('a1')).toBeTruthy();
  });

  it('carries the pin choice through the sending and receiving preflight routes', async () => {
    const tag = 'hatchabot-runtime:2026.9.8';
    for (const [drop, pinPresent] of [[false, true], [true, false], [true, true]] as const) {
      const src = await world();
      const dst = await makeWorld('importer');
      src.store.setAgentImage('a1', tag);
      src.provider.infoOverride.set(src.store.getAgent('a1')!.runtimeRef!, { openclawVersion: '2026.9.8' });
      dst.provider.tags[0]!.openclawVersion = '2026.7.1';
      if (pinPresent) dst.provider.tags.push({ tag, openclawVersion: '2026.9.8', imageId: 'fixture-new' });
      let asked: Record<string, unknown> | undefined;
      try {
        const move = migrateAgent({ ...src.deps, opsDoor: NO_OPS_DOOR, peerFetch: async (url, init) => {
          const path = new URL(url);
          const restore = path.pathname.endsWith('/restore');
          if (path.pathname.includes('/moves/')) return Response.json({ state: 'unknown' });
          if (!restore) asked = JSON.parse(String(init?.body));
          const r = await dst.f.inject({ method: 'POST', url: path.pathname + path.search,
            headers: { ...init?.headers, ...as('importer') },
            payload: restore ? Buffer.from(init!.body as Uint8Array) : init?.body as string });
          return new Response(r.body, { status: r.statusCode });
        } }, 'a1', PEER, { allowDroppedPin: drop });
        if (pinPresent) {
          const result = await move;
          expect(dst.store.getAgent(result.remoteAgentId!)?.image).toBe(tag);
        } else {
          await expect(move).rejects.toThrow(/older than/);
        }
        expect(asked).toMatchObject({ image: { tag }, imageChoice: drop ? 'drop' : 'build' });
      } finally { await dst.f.close(); }
    }
  });

  it('keeps the shared preview on the receiving machine after the last declaration was removed', async () => {
    const src = await world();
    const dst = await makeWorld('importer');
    const original = 'Tends {{folder}}';
    src.store.setAgentPersona('a1', original);
    src.store.setAgentParameters('a1', [{ key: 'folder', label: 'Folder', type: 'text', required: true, target: 'soul' }]);
    src.store.setAgentParamState('a1', { folder: 'private seedlings' }, { persona: original }, original);
    src.store.setAgentPersona('a1', 'Tends private seedlings');
    src.store.setAgentParameters('a1', null);
    try {
      const moved = await migrateAgent({ opsDoor: NO_OPS_DOOR, ...src.deps, peerFetch: async (url, init) => {
        const path = new URL(url).pathname;
        if (path.endsWith('/preflight')) return Response.json({ ok: true, reasons: [] });
        if (path.includes('/moves/')) return Response.json({ state: 'unknown' });
        if (path !== '/v1/agents/restore' || !(init?.body instanceof Uint8Array)) throw new Error('Unexpected fixture request');
        const res = await dst.f.inject({ method: 'POST', url: path, headers: { ...init.headers, ...as('importer') }, payload: Buffer.from(init.body) });
        return new Response(res.body, { status: res.statusCode });
      } }, 'a1', PEER);
      const id = moved.remoteAgentId!;
      dst.store.insertMembership({ id: 'reader-seat', agentId: id, userId: 'reader', role: 'user', status: 'active' });
      for (const url of ['/v1/agents', '/v1/agents/' + id]) {
        const res = await dst.f.inject({ url, headers: as('reader') });
        expect(res.statusCode, res.body).toBe(200);
        expect((Array.isArray(res.json()) ? res.json()[0] : res.json()).persona).toBe('Tends …');
        expect(res.body).not.toContain('private seedlings');
      }
    } finally { await dst.f.close(); }
  });

  it('refuses before touching anything when preflight says no', async () => {
    const w = await world();
    peerResponds({ preflight: { ok: false, reasons: ['Bot @kitchenbot is already wired to an agent here.'] } });
    await expect(migrateAgent(w.deps as any, 'a1', PEER)).rejects.toBeInstanceOf(MigrateError);
    // untouched: still running, never exported
    expect(w.store.getAgent('a1')!.state).toBe('RUNNING');
  });

  it('restarts the source when the destination rejects the import', async () => {
    const w = await world();
    peerResponds({ importStatus: 400, import: { error: 'disk full' } });
    await expect(migrateAgent(w.deps as any, 'a1', PEER)).rejects.toThrow(/disk full/);
    // export stopped it; the rollback must have put it back
    expect(w.store.getAgent('a1')!.state).toBe('RUNNING');
  });

  it('a capacity 429 records failure even with a shared running agent of the same slug', async () => {
    const src = await world();
    const dst = await makeWorld('destination-owner');
    const retire = vi.fn();
    const channel = { ...channelStub, pool: { owns: () => true, removeFromPool: retire } };
    await seedRunningAgent(dst, { owner: 'another-owner', accountId: 'gardenbot', members: [{ userId: dst.owner }] });
    const headers = as(dst.owner);
    const list = await dst.f.inject({ url: '/v1/agents', headers });
    expect(list.json()).toEqual([expect.objectContaining({ ownerId: 'another-owner', slug: 'kitchen', state: 'RUNNING' })]);
    let move = '';
    let status = 0;
    try {
      const deps = { ...src.deps, opsDoor: NO_OPS_DOOR, channel, peerFetch: async (url: string, init?: RequestInit) => {
        const path = new URL(url).pathname;
        const h = new Headers(init?.headers);
        const restore = path.endsWith('/restore');
        // The destination fills between the preflight (which now checks capacity)
        // and the import, which keeps its own check for that race.
        if (restore) { move = h.get('x-hatchabot-move')!; vi.stubEnv('HATCHABOT_MAX_AGENTS_TOTAL', '1'); }
        const r = await dst.f.inject({ method: init?.method === 'POST' ? 'POST' : 'GET', url: path,
          headers: { ...Object.fromEntries(h), ...headers },
          payload: restore ? Buffer.from(init!.body as Uint8Array) : init?.body as string | undefined });
        if (restore) status = r.statusCode;
        return new Response(r.body, { status: r.statusCode });
      } };
      await expect(migrateAgent(deps, 'a1', PEER)).rejects.toThrow(/at its capacity/);
      expect(status).toBe(429);
      expect(src.store.listOperations(['a1'])[0]?.params.destinationOwnerId).toBe(dst.owner);
      expect(dst.store.moveReceipts.getMoveReceipt(move)).toMatchObject({ ownerId: dst.owner, opId: null, outcome: 'failed' });
      expect(src.store.getAgent('a1')?.state).toBe('RUNNING');
      expect(src.store.getAgent('a1')?.migratedTo).toBeUndefined();
      expect(retire).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      await dst.f.close();
    }
  });

  it('restarts the source when the destination accepts but does not come up', async () => {
    const w = await world();
    peerResponds({ import: { id: 'r1', name: 'Kitchen', state: 'FAILED' } });
    await expect(migrateAgent(w.deps as any, 'a1', PEER)).rejects.toThrow(/FAILED there/);
    expect(w.store.getAgent('a1')!.state).toBe('RUNNING');
  });

  it('restarts the source when the destination confirms nothing landed', async () => {
    const w = await world();
    // The import call dies, but the destination is reachable and says THIS
    // move (the id the restore carried) failed and was undone over there.
    const sent: string[] = [];
    const asked: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url: any, init?: any) => {
      const u = String(url);
      if (u.endsWith('/preflight')) {
        return new Response(JSON.stringify({ ok: true, reasons: [], ownerId: 'destination-owner' }), { status: 200 });
      }
      if (u.includes('/v1/moves/')) {
        asked.push(u.split('/v1/moves/')[1]!);
        return new Response(JSON.stringify(closedReply(u)), { status: 200 });
      }
      if (u.endsWith('/v1/agents') && (init?.method ?? 'GET') === 'GET') {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      sent.push(init?.headers?.['x-hatchabot-move']);
      throw new Error('ECONNRESET');
    });
    await expect(migrateAgent(w.deps as any, 'a1', PEER)).rejects.toThrow(/unchanged/);
    expect(w.store.getAgent('a1')!.state).toBe('RUNNING');
    expect(sent[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(asked).toEqual([sent[0], sent[0]]);
  });

  it('an empty agent list from an older destination (no move answers) is not proof: the source stays stopped', async () => {
    const w = await world();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url: any, init?: any) => {
      const u = String(url);
      if (u.endsWith('/preflight')) {
        return new Response(JSON.stringify({ ok: true, reasons: [] }), { status: 200 });
      }
      if (u.includes('/v1/moves/')) return new Response('{}', { status: 404 });
      if (u.endsWith('/v1/agents') && (init?.method ?? 'GET') === 'GET') {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      throw new Error('ECONNRESET');
    });
    await expect(migrateAgent(w.deps as any, 'a1', PEER)).rejects.toThrow(/couldn't confirm/);
    expect(w.store.getAgent('a1')!.state).toBe('STOPPED');
    expect(w.store.listOperations(['a1'])[0]).toMatchObject({ kind: 'migrate', status: 'held' });
  });

  it.each(['received', 'lost', 'expired'])('HB-1836: a first restore delayed past the last poll is refused (cancellation reply %s)', async reply => {
    const src = await world();
    const dst = await makeWorld('destination-owner');
    let move = '';
    let lateRestore!: (entry?: string) => Promise<{ statusCode: number; json(): { error: string } }>;
    let closedWhenStarting: string | undefined;
    let cancellations = 0;
    const start = src.provider.start.bind(src.provider);
    vi.spyOn(src.provider, 'start').mockImplementation(async ref => {
      closedWhenStarting = dst.store.moveReceipts.moveStatus(move, dst.owner).state;
      await start(ref);
    });
    try {
      const deps = { ...src.deps, opsDoor: NO_OPS_DOOR, peerFetch: async (url: string, init?: RequestInit) => {
        const path = new URL(url).pathname;
        const headers = { ...Object.fromEntries(new Headers(init?.headers)), ...as(dst.owner) };
        if (path.endsWith('/restore')) {
          expect(new Headers(init?.headers).get('x-hatchabot-move-owner')).toBe(dst.owner);
          move = new Headers(init?.headers).get('x-hatchabot-move')!;
          const payload = Buffer.from(init!.body as Uint8Array);
          lateRestore = (entry = path) => dst.f.inject({ method: 'POST', url: entry, headers, payload });
          return new Response(null, { status: 504 });
        }
        const res = await dst.f.inject({ method: init?.method as 'GET' | 'DELETE' | 'POST',
          url: path, headers, payload: init?.body as string | undefined });
        if (init?.method === 'DELETE') {
          cancellations++;
          if (reply !== 'received' && cancellations === 1) return new Response(null, { status: 502 });
        }
        return new Response(res.body, { status: res.statusCode });
      } };
      const moveResult = migrateAgent(deps, 'a1', PEER);
      if (reply !== 'received') {
        await expect(moveResult).rejects.toThrow(/couldn't confirm/);
        expect(src.store.getAgent('a1')?.state).toBe('STOPPED');
        expect(src.store.listOperations(['a1'])[0]?.status).toBe('held');
        expect(closedWhenStarting).toBeUndefined();
        expect(dst.store.moveReceipts.moveStatus(move, dst.owner).state).toBe('failed');
        src.store.insertPeer({ ...PEER, ownerId: 'o', createdAt: 'now' });
        const op = src.store.listOperations(['a1'])[0]!;
        if (reply === 'expired') {
          const old = Date.now() - 91 * 86400000;
          vi.useFakeTimers({ toFake: ['Date'] });
          vi.setSystemTime(Date.now() + 91 * 86400000);
          src.store.updateOperation(op.id, { params: { ...op.params, undoConfirmed: true,
            undoAuthority: { move, ownerId: dst.owner, closedUntil: old + 90 * 86400000 } } });
          expect(dst.store.moveReceipts.moveStatus(move, dst.owner)).toEqual({ state: 'unknown' });
        }
        await resumeMigrate(deps, op.id, 1);
        expect(cancellations).toBe(reply === 'expired' ? 2 : 1);
        if (reply === 'expired') {
          expect(src.store.getOperation(op.id)?.status).toBe('held');
          expect(closedWhenStarting).toBeUndefined();
          expect(src.store.getAgent('a1')?.state).toBe('STOPPED');
          return;
        }
      } else {
        await expect(moveResult).rejects.toThrow(/unchanged/);
      }
      expect(closedWhenStarting).toBe('failed');
      expect(src.store.getAgent('a1')?.state).toBe('RUNNING');
      expect((await lateRestore('/v1/agents/import')).statusCode).toBe(409);
      const refused = await lateRestore();
      expect(refused.statusCode).toBe(409);
      expect(refused.json().error).toMatch(/keep your copy/i);
      expect(dst.store.listAllActiveAgents()).toEqual([]);
    } finally { vi.useRealTimers(); await dst.f.close(); }
  });

  it('HB-1836: the delayed delivery wins admission between the last empty search and cancellation', async () => {
    const src = await world(), dst = await makeWorld('destination-owner');
    const start = vi.spyOn(src.provider, 'start');
    let deliver!: () => Promise<number>;
    let pending: Promise<number> | undefined;
    let release!: () => void, reached!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const reading = new Promise<void>(resolve => { reached = resolve; });
    let lastPath = '', pathBeforeCancel = '', cancelState = '', agentsBeforeCancel: number | undefined;
    const deps = { ...src.deps, opsDoor: NO_OPS_DOOR, peerFetch: async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      const headers = { ...Object.fromEntries(new Headers(init?.headers)), ...as(dst.owner) };
      if (path.endsWith('/restore')) {
        const payload = Buffer.from(init!.body as Uint8Array);
        deliver = () => dst.f.inject({ method: 'POST', url: path, headers, payload }).then(r => r.statusCode);
        return new Response(null, { status: 504 });
      }
      if (init?.method === 'DELETE' && !pending) {
        pathBeforeCancel = lastPath;
        const inspect = dst.provider.currentImageInfo.bind(dst.provider);
        vi.spyOn(dst.provider, 'currentImageInfo').mockImplementationOnce(async image => {
          reached();
          await gate;
          return inspect(image);
        });
        pending = deliver();
        await reading;
        agentsBeforeCancel = dst.store.listAllActiveAgents().length;
      }
      const r = await dst.f.inject({ method: init?.method as 'GET' | 'POST' | 'DELETE', url: path, headers,
        payload: init?.body as string | undefined });
      lastPath = path;
      if (init?.method === 'DELETE') cancelState = r.json().state;
      return new Response(r.body, { status: r.statusCode });
    } };
    try {
      await expect(migrateAgent(deps, 'a1', PEER)).rejects.toThrow(/couldn't confirm/);
      expect(pathBeforeCancel).toBe('/v1/agents');
      expect(agentsBeforeCancel).toBe(0);
      expect(cancelState).toBe('running');
      const op = src.store.listOperations(['a1'])[0]!;
      expect(op.status).toBe('held');
      expect(await src.provider.status(String(op.params.runtimeRef))).toMatchObject({ phase: 'stopped' });
      src.store.insertPeer({ ...PEER, ownerId: 'o', createdAt: 'now' });
      await recoverMigrate(deps, op.id, 'start-here');
      expect(src.store.getOperation(op.id)).toMatchObject({ status: 'held', outcome: expect.stringContaining('still importing') });
      expect(src.store.getOperation(op.id)?.recovery?.actions.map(a => a.action)).not.toContain('delivery-blocked');
      release();
      expect(await pending).toBe(201);
      await recoverMigrate(deps, op.id, 'start-here');
      expect(src.store.getOperation(op.id)?.status).toBe('succeeded');
      expect(start).not.toHaveBeenCalled();
    } finally { release(); await pending; await dst.f.close(); }
  });

  it('HB-1836: cancellation uses the preflight account and respects an admitted restore', async () => {
    const dst = await makeWorld('destination-owner');
    const id = 'move-cancel-race';
    const cancel = (caller: string, expectedOwner: string, move = id) => dst.f.inject({
      method: 'DELETE', url: '/v1/moves/' + move,
      headers: { ...as(caller), 'x-hatchabot-move-owner': expectedOwner },
    }).then(r => r.json().state);
    try {
      const switched = await dst.f.inject({ method: 'POST', url: '/v1/agents/restore',
        headers: { ...as('other-owner'), 'content-type': 'application/octet-stream',
          'x-hatchabot-move': id, 'x-hatchabot-move-owner': dst.owner }, payload: Buffer.from('fixture') });
      expect(switched.statusCode).toBe(409);
      expect(switched.json().error).toMatch(/destination account changed/i);
      expect(await cancel('other-owner', dst.owner)).toBe('unknown');
      expect(dst.store.moveReceipts.getMoveReceipt(id)).toBeUndefined();
      expect(await cancel(dst.owner, dst.owner, 'short')).toBe('unknown');
      expect(dst.store.moveReceipts.getMoveReceipt('short')).toBeUndefined();
      const delivery = receiveMove(dst.store, id, dst.owner);
      expect(await cancel('other-owner', 'other-owner')).toBe('unknown');
      expect(await cancel(dst.owner, dst.owner)).toBe('running');
      expect(dst.store.moveReceipts.getMoveReceipt(id)?.closed).toBe(0);
      await delivery.finished('failed');
      const before = dst.store.moveReceipts.getMoveReceipt(id);
      expect(before?.closed).toBe(0);
      expect(await cancel('other-owner', 'other-owner')).toBe('unknown');
      expect(dst.store.moveReceipts.getMoveReceipt(id)).toEqual(before);
      expect(await cancel(dst.owner, dst.owner)).toBe('failed');
      expect(() => receiveMove(dst.store, id, dst.owner)).toThrow(/keep your copy/i);
    } finally { await dst.f.close(); }
  });

  it('masks the destination preflight display and keeps the offered source usable for retry', async () => {
    const dst = await makeWorld();
    try {
      const identity = ['guest-' + 'a'.repeat(24), 'hatchabot.invalid'].join('@');
      dst.store.setAIProfileDefault('p1');
      dst.store.insertAIProfile({ id: 'garden-source', ownerId: dst.owner, name: 'Garden ' + identity,
        vendor: 'openai', kind: 'api_key', model: 'garden', secretRef: 'ai/garden', createdAt: 'now' });
      const ask = (aiProfileId?: string) => dst.f.inject({ method: 'POST', url: '/v1/agents/preflight', headers: as(dst.owner),
        payload: { slug: 'garden', accountId: 'gardenbot', vendor: 'openai', aiProfileId } });
      const refused = await ask();
      expect(refused.json()).toMatchObject({ ok: false, sourceChoice: { id: 'garden-source', name: 'Garden <redacted>' } });
      expect(refused.json().reasons.join(' ')).toContain('Move it onto Garden <redacted> instead');
      expect(refused.body).not.toContain(identity);
      expect((await ask(refused.json().sourceChoice.id)).json().ok).toBe(true);
    } finally { await dst.f.close(); }
  });

  it('only a successful preflight for an actual move issues an offer', async () => {
    const dst = await makeWorld();
    try {
      const check = (body: Record<string, unknown>) => dst.f.inject({ method: 'POST', url: '/v1/agents/preflight',
        headers: as(dst.owner), payload: { slug: 'kitchen', accountId: 'gardenbot', ...body } });
      expect((await check({})).json().moveId).toBeUndefined();
      await seedRunningAgent(dst);
      const refused = (await check({ offerMove: true })).json();
      expect(refused).toMatchObject({ ok: false });
      expect(refused.moveId).toBeUndefined();
      expect(dst.store.rawDb().prepare('SELECT count(*) FROM move_offers').pluck().get()).toBe(0);
    } finally { await dst.f.close(); }
  });

  it('a move can use a retained preflight after the oldest offer was dropped', async () => {
    const src = await world(), dst = await makeWorld(), empty = await makeWorld();
    try {
      const issue = async () => {
        const response = await dst.f.inject({ method: 'POST', url: '/v1/agents/preflight', headers: as(dst.owner),
          payload: { offerMove: true, slug: 'kitchen', accountId: 'kitchenbot' } });
        expect(response.json()).toMatchObject({ ok: true, moveId: expect.any(String) });
        return response.json().moveId as string;
      };
      const cancel = async (server: typeof dst, id: string) => {
        const other = 'other-owner';
        const res = await server.f.inject({ method: 'DELETE', url: '/v1/moves/' + id,
          headers: { ...as(other), 'x-hatchabot-move-owner': other } });
        return { status: res.statusCode, body: res.body };
      };
      const oldest = await issue();
      const missing = await cancel(empty, oldest);
      expect(missing.status).toBe(200);
      expect(JSON.parse(missing.body)).toEqual({ move: oldest, ownerId: 'other-owner', state: 'unknown' });
      expect(await cancel(dst, oldest)).toEqual(missing);
      for (let i = 1; i < 15; i++) await issue();
      const retained = await issue();
      await issue(); // A repeat preflight may race the mover using its previous answer.
      const { data } = await exportAgent({ ...src.deps, opsDoor: NO_OPS_DOOR }, 'a1');
      const restore = (id: string) => dst.f.inject({ method: 'POST', url: '/v1/agents/restore', headers: {
        ...as(dst.owner), 'content-type': 'application/octet-stream', 'x-hatchabot-move': id, 'x-hatchabot-move-owner': dst.owner,
      }, payload: data });
      expect(await cancel(dst, oldest)).toEqual(missing);
      expect(JSON.parse((await cancel(dst, retained)).body).state).toBe('unknown');
      expect(dst.store.rawDb().prepare('SELECT count(*) FROM move_cancellations').pluck().get()).toBe(0);
      expect((await restore(oldest)).statusCode).toBe(409);
      expect(dst.store.moveReceipts.moveStatus(oldest, dst.owner, true)).toEqual({ state: 'unknown' });
      const arrived = await restore(retained);
      expect(arrived.statusCode).toBe(201);
      expect(arrived.json().state).toBe('RUNNING');
      expect(dst.store.moveReceipts.moveState(retained, dst.owner)).toBe('landed');
    } finally { await dst.f.close(); await empty.f.close(); }
  });

  it.each(['x-hatchabot-move', 'x-hatchabot-move-owner'])('file import refuses the %s header on its own', async header => {
    const dst = await makeWorld();
    try {
      const reply = await dst.f.inject({ method: 'POST', url: '/v1/agents/import', headers: {
        ...as(dst.owner), 'content-type': 'application/octet-stream', [header]: 'fixture-move',
      }, payload: Buffer.from('fixture') });
      expect(reply.statusCode).toBe(409);
      expect(reply.json().error).toContain('restore');
    } finally { await dst.f.close(); }
  });

  it('cancelling an unseen delivery first requires its owner, including with a legacy foreign cancellation', async () => {
    const src = await world(), dst = await makeWorld('destination-owner');
    try {
      const preflight = await dst.f.inject({ method: 'POST', url: '/v1/agents/preflight', headers: as(dst.owner),
        payload: { offerMove: true, slug: 'kitchen', accountId: 'kitchenbot' } });
      const id = preflight.json().moveId;
      const cancel = (owner: string) => dst.f.inject({ method: 'DELETE', url: '/v1/moves/' + id,
        headers: { ...as(owner), 'x-hatchabot-move-owner': owner } });
      expect(() => receiveMove(dst.store, id, 'third-owner')).toThrow(/keep your copy/i);
      expect((await cancel('other-owner')).json().state).toBe('unknown');
      // Older destinations could record this row. It belongs only to its caller.
      dst.store.rawDb().prepare('INSERT INTO move_cancellations (owner_id, move_id, closed_at) VALUES (?, ?, ?)')
        .run('other-owner', id, Date.now());
      expect(() => receiveMove(dst.store, id, 'other-owner')).toThrow(/keep your copy/i);
      const { data } = await exportAgent({ ...src.deps, opsDoor: NO_OPS_DOOR }, 'a1');
      const arrival = await dst.f.inject({ method: 'POST', url: '/v1/agents/restore', headers: {
        ...as(dst.owner), 'content-type': 'application/octet-stream', 'x-hatchabot-move': id, 'x-hatchabot-move-owner': dst.owner,
      }, payload: data });
      expect(arrival.statusCode).toBe(201);
      expect(arrival.json().state).toBe('RUNNING');
      expect((await cancel(dst.owner)).json().state).toBe('landed');
      expect((await cancel('other-owner')).json().state).toBe('failed');
    } finally { await dst.f.close(); }
  });

  it('GET and DELETE report one millisecond at the original receipt deadline', async () => {
    const dst = await makeWorld('destination-owner');
    const id = 'move-close-boundary';
    const headers = { ...as(dst.owner), 'x-hatchabot-move-owner': dst.owner };
    const day = 86_400_000;
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      await receiveMove(dst.store, id, dst.owner).finished('failed');
      const close = Date.now() + 91 * day;
      vi.setSystemTime(close);
      const status = (method: 'GET' | 'DELETE') => dst.f.inject({ method, url: '/v1/moves/' + id, headers }).then(r => r.json());
      expect(await status('GET')).toMatchObject({ state: 'failed', closedForMs: 90 * day });
      vi.setSystemTime(close + 90 * day - 1);
      for (const method of ['GET', 'DELETE'] as const) {
        expect(await status(method)).toEqual({ move: id, ownerId: dst.owner, state: 'failed', closedForMs: 1 });
        expect(dst.store.moveReceipts.getMoveReceipt(id)?.createdAt).toBe(new Date(close).toISOString());
      }
      vi.setSystemTime(close + 90 * day);
      expect(await status('DELETE')).toMatchObject({ state: 'unknown' });
    } finally { vi.useRealTimers(); await dst.f.close(); }
  });

  it.each(['move', 'ownerId', 'closedForMs', 'excessive duration'])('HB-1836: a cancellation reply with the wrong %s leaves the source stopped', async field => {
    const w = await world();
    const methods: string[] = [];
    const deps = { ...w.deps, opsDoor: NO_OPS_DOOR, peerFetch: async (url: string, init?: RequestInit) => {
      if (url.endsWith('/preflight')) return Response.json({ ok: true, reasons: [], ownerId: 'peer-owner' });
      if (url.endsWith('/restore')) return new Response(null, { status: 504 });
      if (url.endsWith('/agents')) return Response.json([]);
      methods.push(init!.method!);
      const wrong = field === 'excessive duration' ? { closedForMs: 91 * 86_400_000 }
        : { [field]: field === 'closedForMs' ? 0 : 'unrelated' };
      return Response.json({ state: 'failed', closedForMs: 86_400_000, move: url.split('/').at(-1), ownerId: 'peer-owner', ...wrong });
    } };
    await expect(migrateAgent(deps, 'a1', PEER)).rejects.toThrow(/couldn't confirm/);
    expect(methods).toEqual(['GET', 'GET', 'GET', 'DELETE']);
    expect(w.store.listOperations(['a1'])[0]?.status).toBe('held');
    expect(w.store.getAgent('a1')?.state).toBe('STOPPED');
  });

  it.each(['move', 'ownerId'])('an explicitly mismatched landed %s leaves the source and its pool entry intact', async field => {
    const w = await world();
    const retire = vi.fn();
    const channel = { ...channelStub, pool: { owns: () => true, removeFromPool: retire } };
    const deps = { ...w.deps, channel, opsDoor: NO_OPS_DOOR, peerFetch: async (url: string) => {
      if (url.endsWith('/preflight')) return Response.json({ ok: true, ownerId: 'destination-owner' });
      if (url.endsWith('/restore')) return new Response(null, { status: 504 });
      if (url.endsWith('/agents')) return Response.json([
        { slug: 'kitchen', state: 'RUNNING', ownerId: 'destination-owner', botUsername: 'kitchenbot' },
      ]);
      if (w.store.getAgent('a1')?.state === 'RUNNING') return Response.json({ state: 'unknown' });
      return Response.json({ ...closedReply(url), state: 'landed', [field]: 'different' });
    } };
    await expect(migrateAgent(deps, 'a1', PEER)).rejects.toThrow(/couldn't confirm/);
    expect(w.store.listOperations(['a1'])[0]?.status).toBe('held');
    expect(w.store.getAgent('a1')?.migratedTo).toBeUndefined();
    expect(retire).not.toHaveBeenCalled();
  });

  it.each([false, true])('a pruned landed receipt leaves the source held after an onward move (clock corrected: %s)', async corrected => {
    const src = await world(), dst = await makeWorld('destination-owner');
    let move = '', online = false;
    const deps = { ...src.deps, opsDoor: NO_OPS_DOOR, peerFetch: async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      if (path.endsWith('/restore')) {
        move = new Headers(init?.headers).get('x-hatchabot-move')!;
        const delivery = receiveMove(dst.store, move, dst.owner);
        const op = beginOperation(quietOperations(dst.store), 'import', null, {});
        delivery.operation(op.id);
        op.done('Arrived.');
        await delivery.finished('landed');
        return new Response(null, { status: 504 });
      }
      if (move && !online) return new Response(null, { status: 503 });
      const r = await dst.f.inject({ method: init?.method as 'GET' | 'DELETE' | 'POST', url: path,
        headers: { ...Object.fromEntries(new Headers(init?.headers)), ...as(dst.owner) }, payload: init?.body as string | undefined });
      return new Response(r.body, { status: r.statusCode });
    } };
    try {
      await expect(migrateAgent(deps, 'a1', PEER)).rejects.toThrow(/couldn't confirm/);
      expect(dst.store.moveReceipts.moveState(move, dst.owner)).toBe('landed');
      vi.useFakeTimers({ toFake: ['Date'] });
      const before = Date.now();
      vi.setSystemTime(before + 91 * 86400000);
      await receiveMove(dst.store, 'fixture-prune-trigger', dst.owner).finished('failed');
      expect(dst.store.moveReceipts.getMoveReceipt(move)).toBeUndefined();
      if (corrected) vi.setSystemTime(before);
      online = true;
      src.store.insertPeer({ ...PEER, ownerId: 'o', createdAt: 'now' });
      const op = src.store.listOperations(['a1'])[0]!;
      await resumeMigrate(deps, op.id, 1);
      expect(src.store.getOperation(op.id)?.status).toBe('held');
      await recoverMigrate(deps, op.id, 'start-here');
      expect(src.store.getOperation(op.id)?.status).toBe('held');
      expect(src.store.getAgent('a1')?.state).toBe('STOPPED');
      expect(dst.store.moveReceipts.moveStatus(move, dst.owner)).toEqual({ state: 'unknown' });
      expect(() => receiveMove(dst.store, move, dst.owner)).toThrow(/keep your copy/i);
    } finally { vi.useRealTimers(); await dst.f.close(); }
  });

  it('HB-1836: an invalid move header refuses the file before import', async () => {
    const dst = await makeWorld();
    try {
      const r = await dst.f.inject({ method: 'POST', url: '/v1/agents/restore',
        headers: { ...as(dst.owner), 'content-type': 'application/octet-stream', 'x-hatchabot-move': 'short' },
        payload: Buffer.from('fixture') });
      expect(r.statusCode).toBe(409);
      expect(dst.store.listAllActiveAgents()).toEqual([]);
    } finally { await dst.f.close(); }
  });

  it('a move probe explicitly naming a different arrival leaves the source running before export', async () => {
    const w = await world();
    const deps = { ...w.deps, opsDoor: NO_OPS_DOOR, peerFetch: async (url: string) =>
      Response.json(url.endsWith('/preflight') ? { ok: true, ownerId: 'destination-owner' }
        : { state: 'landed', ownerId: 'destination-owner', move: 'other-move' }) };
    await expect(migrateAgent(deps, 'a1', PEER)).rejects.toThrow(/check move receipts/);
    expect(w.store.getAgent('a1')?.state).toBe('RUNNING');
    expect(w.store.getAgent('a1')?.exportedAt).toBeFalsy();
  });

  it('a closure that expires in transit cannot survive a backwards wall-clock change', async () => {
    const w = await world();
    let elapsed = 100;
    vi.spyOn(performance, 'now').mockImplementation(() => elapsed);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const deps = { ...w.deps, peerFetch: async (url: string) => {
        if (url.endsWith('/agents')) return new Response(null, { status: 503 });
        elapsed += 2000;
        vi.setSystemTime(Date.now() - 60_000);
        return Response.json({ ...closedReply(url), closedForMs: 1000 });
      } };
      expect(await destinationHasAgent(deps, PEER, 'kitchen', 1, 'fixture-move',
        { accountId: 'kitchenbot', destinationOwnerId: 'destination-owner' })).toBe('unknown');
    } finally { vi.useRealTimers(); }
  });

  it.each(['renewed', 'unavailable', 'too short'])('HB-1836: expiry inside the start intent write needs fresh cancellation (%s)', async reply => {
    const w = await world();
    let elapsed = 50, wroteIntent = false;
    const wall = Date.now();
    vi.spyOn(performance, 'now').mockImplementation(() => elapsed);
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = vi.spyOn(w.provider, 'start');
    const write = w.store.updateOperation.bind(w.store);
    vi.spyOn(w.store, 'updateOperation').mockImplementation((id, patch) => {
      const result = write(id, patch);
      if (!wroteIntent && patch.params?.undoStart === 'requested') {
        wroteIntent = true;
        elapsed += 65_000;
        vi.setSystemTime(wall - 300_000);
      }
      return result;
    });
    let cancellations = 0;
    try {
      const deps = { ...w.deps, opsDoor: NO_OPS_DOOR, peerFetch: async (url: string, init?: RequestInit) => {
        if (url.endsWith('/preflight')) return Response.json({ ok: true, ownerId: 'destination-owner' });
        if (url.endsWith('/restore')) return new Response(null, { status: 504 });
        if (init?.method === 'DELETE') {
          cancellations++;
          expect(wroteIntent).toBe(true);
          expect(start).not.toHaveBeenCalled();
          if (reply === 'unavailable') return new Response(null, { status: 503 });
          return Response.json({ ...closedReply(url), closedForMs: reply === 'renewed' ? 60_000 : 1 });
        }
        return Response.json({ ...closedReply(url), closedForMs: 60_000 });
      } };
      await expect(migrateAgent(deps, 'a1', PEER)).rejects.toThrow(reply === 'renewed' ? /unchanged/ : /could not confirm cancellation/);
      expect(cancellations).toBe(1);
      expect(w.store.listOperations(['a1'])[0]?.status).toBe(reply === 'renewed' ? 'rolled_back' : 'held');
      expect(start).toHaveBeenCalledTimes(reply === 'renewed' ? 1 : 0);
    } finally { vi.useRealTimers(); }
  });

  it.each(['elapsed', 'reboot'])('a legacy move with potentially pruned history stays held after %s', async cut => {
    const w = await world();
    let online = false, landed = false, elapsed = 100;
    vi.spyOn(performance, 'now').mockImplementation(() => elapsed);
    const start = vi.spyOn(w.provider, 'start');
    const deps = { ...w.deps, opsDoor: NO_OPS_DOOR, peerFetch: async (url: string) => {
      if (url.endsWith('/preflight')) return Response.json({ ok: true, ownerId: 'destination-owner' });
      if (url.endsWith('/restore')) return new Response(null, { status: 504 });
      if (url.endsWith('/agents')) return Response.json([]);
      if (landed) return Response.json({ ...closedReply(url), state: 'landed' });
      return Response.json(online ? closedReply(url) : { state: 'unknown' });
    } };
    await expect(migrateAgent(deps, 'a1', PEER)).rejects.toThrow(/couldn't confirm/);
    const op = w.store.listOperations(['a1'])[0]!;
    w.store.insertPeer({ ...PEER, ownerId: 'o', createdAt: 'now' });
    if (cut === 'elapsed') elapsed += 91 * 86400000;
    else newBootForTests();
    online = true;
    await resumeMigrate(deps, op.id, 1);
    expect(start).not.toHaveBeenCalled();
    expect(w.store.getOperation(op.id)?.status).toBe('held');
    expect(w.store.getOperation(op.id)?.recovery?.actions.map(a => a.action)).toContain('delivery-blocked');
    landed = true;
    await resumeMigrate(deps, op.id, 1);
    expect(w.store.getOperation(op.id)?.status).toBe('succeeded');
    expect(start).not.toHaveBeenCalled();
  });

  it('HB-1836: an older peer answers GET failed but has no cancellation route', async () => {
    const w = await world();
    let cancellations = 0;
    const deps = { ...w.deps, opsDoor: NO_OPS_DOOR, peerFetch: async (url: string, init?: RequestInit) => {
      if (url.endsWith('/preflight')) return Response.json({ ok: true, ownerId: 'peer-owner' });
      if (url.endsWith('/restore')) return new Response(null, { status: 504 });
      if (url.endsWith('/agents')) return Response.json([]);
      if (init?.method === 'DELETE') { cancellations++; return new Response(null, { status: 404 }); }
      return Response.json({ state: 'failed', move: url.split('/').at(-1), ownerId: 'peer-owner' });
    } };
    await expect(migrateAgent(deps, 'a1', PEER)).rejects.toThrow(/couldn't confirm/);
    expect(cancellations).toBe(1);
    const op = w.store.listOperations(['a1'])[0]!;
    expect(op.status).toBe('held');
    w.store.insertPeer({ ...PEER, ownerId: 'o', createdAt: 'now' });
    await recoverMigrate(deps, op.id, 'start-here');
    expect(cancellations).toBe(2);
    expect(w.store.getOperation(op.id)).toMatchObject({ status: 'held', outcome: expect.stringMatching(/revoke.*token.*queued/i) });
    expect(w.store.getAgent('a1')?.state).toBe('STOPPED');
  });

  it.each([
    ['headers', 'offered'], ['body', 'offered'], ['headers', 'legacy'],
  ])('a restore stalled before the %s reaches its deadline and leaves settlement to the owner (%s id)', async (stall, kind) => {
    const w = await world();
    const start = vi.spyOn(w.provider, 'start');
    const cancel = vi.fn();
    let reached!: (bytes: number) => void;
    const restoring = new Promise<number>(resolve => { reached = resolve; });
    let release!: () => void;
    const stalled = new Promise<void>(resolve => { release = resolve; });
    let signal: AbortSignal | undefined;
    const offered = kind === 'offered' ? w.store.moveReceipts.offerMove('destination-owner') : undefined;
    let moveId: string | undefined;
    const rate = stall === 'body' ? 64 : 256;
    vi.stubEnv('HATCHABOT_MOVE_UPLOAD_KIB_PER_SECOND', stall === 'body' ? String(rate) : undefined);
    w.provider.stateStore.set(w.store.getAgent('a1')!.runtimeRef!, randomBytes(1024 * 1024));
    const restores: string[] = [];
    let releaseHeaders!: () => void;
    const headers = new Promise<void>(resolve => { releaseHeaders = resolve; });
    let reading = false;
    const peerFetch = async (url: string, init?: RequestInit) => {
      if (url.endsWith('/preflight')) return Response.json({ ok: true, reasons: [], ownerId: 'destination-owner', moveId: offered });
      if (url.endsWith('/restore')) {
        signal = init?.signal ?? undefined;
        restores.push(new Headers(init?.headers).get('x-hatchabot-move')!);
        const bytes = (init?.body as Uint8Array).byteLength;
        reached(bytes);
        // Even a transport that ignores abort must release the mover's wait.
        if (stall === 'headers') await stalled;
        else await headers;
        return new Response(new ReadableStream({
          async pull(controller) { reading = true; await stalled; controller.close(); },
        }, { highWaterMark: 0 }));
      }
      if (url.endsWith('/v1/agents')) return Response.json([]);
      if (url.includes('/v1/moves/')) {
        moveId ??= url.split('/').at(-1);
        if (!url.endsWith('/' + moveId)) throw new Error('Unexpected move id');
        if (init?.method === 'DELETE') cancel();
        return Response.json({ state: 'unknown', move: moveId, ownerId: 'destination-owner' });
      }
      throw new Error('Unexpected peer request');
    };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const result = migrateAgent({ ...w.deps, peerFetch, opsDoor: NO_OPS_DOOR }, 'a1', PEER).catch(err => err);
    try {
      const bytes = await restoring;
      expect(bytes).toBeGreaterThan(1024 * 1024);
      const deadline = 5 * 60_000 + Math.ceil(bytes * 1000 / (rate * 1024));
      await vi.advanceTimersByTimeAsync(deadline - 1);
      expect(w.store.listOperations(['a1'])[0]?.status).toBe('running');
      releaseHeaders();
      await vi.advanceTimersByTimeAsync(0);
      expect(reading).toBe(stall === 'body');
      expect(signal?.aborted).toBe(false);
      expect(cancel).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(signal?.aborted).toBe(true);
      expect(cancel).toHaveBeenCalledOnce();
      expect(await result).toBeInstanceOf(MigrateError);
      expect(w.store.listOperations(['a1'])[0]).toMatchObject({
        status: 'held', recovery: { actions: [{ action: 'retry' }, { action: 'arrived' }, { action: 'start-here' }] },
      });
      expect(w.store.getAgent('a1')?.state).toBe('STOPPED');
      if (offered) expect(moveId).toBe(offered);
      else expect(moveId).toMatch(/^[0-9a-f-]{36}$/);
      expect(restores).toEqual([moveId]);
      expect(start).not.toHaveBeenCalled();
      expect(isBusy('a1')).toBe(false);
    } finally { releaseHeaders(); release(); vi.useRealTimers(); vi.unstubAllEnvs(); await result; }
  });

  it.each([
    ['all', 'headers'], ['all', 'body'], ['cancellation', 'headers'], ['cancellation', 'body'],
  ])('each reconciliation call has its own deadline when %s replies stall before %s', async (which, phase) => {
    const w = await world();
    const start = vi.spyOn(w.provider, 'start');
    const moveId = w.store.moveReceipts.offerMove('destination-owner');
    const unknown = { state: 'unknown', move: moveId, ownerId: 'destination-owner' };
    const rate = 256;
    vi.stubEnv('HATCHABOT_MOVE_UPLOAD_KIB_PER_SECOND', String(rate));
    let sent = false, restoreDeadline = 0;
    let finishing = false;
    let reached!: () => void, release!: () => void;
    const waiting = new Promise<void>(resolve => { reached = resolve; });
    const stalled = new Promise<void>(resolve => { release = resolve; });
    const calls: Array<{ path: string; signal?: AbortSignal | null; headers: () => void; reading: boolean }> = [];
    const peerFetch = async (url: string, init?: RequestInit) => {
      if (url.endsWith('/preflight')) return Response.json({ ok: true, ownerId: unknown.ownerId, moveId });
      if (!sent && url.includes('/moves/')) return Response.json(unknown);
      if (url.endsWith('/restore')) {
        sent = true;
        if (which === 'all') {
          restoreDeadline = 5 * 60_000 + Math.ceil((init!.body as Uint8Array).byteLength * 1000 / (rate * 1024));
          reached();
          await stalled;
        }
        return new Response(null, { status: 504 });
      }
      const list = url.endsWith('/agents');
      if (!finishing && (which === 'all' || init?.method === 'DELETE')) {
        let headers!: () => void;
        const lateHeaders = new Promise<void>(resolve => { headers = resolve; });
        const call = { path: list ? 'list' : init!.method!, signal: init?.signal, headers, reading: false };
        calls.push(call);
        reached();
        if (phase === 'headers') await stalled;
        else {
          await lateHeaders;
          return new Response(new ReadableStream({
            async pull(controller) { call.reading = true; await stalled; controller.close(); },
          }, { highWaterMark: 0 }));
        }
      }
      return Response.json(list ? [] : unknown);
    };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const result = migrateAgent({ ...w.deps, peerFetch, opsDoor: NO_OPS_DOOR }, 'a1', PEER).catch(err => err);
    try {
      await waiting;
      if (restoreDeadline) await vi.advanceTimersByTimeAsync(restoreDeadline);
      const expected = which === 'all' ? Array.from({ length: 12 }, () => ['GET', 'list']).flat() : ['DELETE'];
      for (const [i, path] of expected.entries()) {
        await vi.advanceTimersByTimeAsync(19_999);
        expect(calls).toHaveLength(i + 1);
        const call = calls[i]!;
        expect(call.path).toBe(path);
        call.headers();
        await vi.advanceTimersByTimeAsync(0);
        expect(call.reading).toBe(phase === 'body');
        expect(call.signal?.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(call.signal?.aborted).toBe(true);
      }
      expect(await result).toBeInstanceOf(MigrateError);
      expect(w.store.listOperations(['a1'])[0]).toMatchObject({
        status: 'held', recovery: { actions: [{ action: 'retry' }, { action: 'arrived' }, { action: 'start-here' }] },
      });
      expect(isBusy('a1')).toBe(false);
      expect(w.store.getAgent('a1')?.state).toBe('STOPPED');
      expect(start).not.toHaveBeenCalled();
    } finally {
      finishing = true;
      release();
      for (const call of calls) call.headers();
      vi.useRealTimers();
      vi.unstubAllEnvs();
      await result;
    }
  });

  it.each(['restore', 'receipt', 'list', 'cancellation'])('an oversized %s reply stops reading and leaves the move uncertain', async which => {
    const w = await world();
    const start = vi.spyOn(w.provider, 'start');
    const moveId = w.store.moveReceipts.offerMove('destination-owner');
    const ownerId = 'destination-owner';
    const aborted: AbortSignal[] = [];
    const cancelled = vi.fn();
    const tail = vi.fn();
    let sent = false;
    const peerFetch = async (url: string, init?: RequestInit) => {
      if (url.endsWith('/preflight')) return Response.json({ ok: true, moveId, ownerId });
      const path = url.endsWith('/restore') ? 'restore' : url.endsWith('/agents') ? 'list'
        : init?.method === 'DELETE' ? 'cancellation' : 'receipt';
      if (path === 'restore') sent = true;
      if (sent && path === which) {
        const proof = path === 'restore' ? { id: 'remote', state: 'RUNNING' }
          : path === 'list' ? [{ ...ownedKitchen, ownerId }]
          : path === 'receipt' ? { state: 'landed', move: moveId, ownerId }
          : { state: 'failed', move: moveId, ownerId, closedForMs: 86_400_000 };
        aborted.push(init!.signal!);
        let chunks = 0;
        return new Response(new ReadableStream({
          pull(controller) {
            if (++chunks <= 2) controller.enqueue(Buffer.alloc(512 * 1024, 32));
            else if (chunks === 3) controller.enqueue(Buffer.from(' '));
            else { tail(); controller.enqueue(Buffer.from(JSON.stringify(proof))); controller.close(); }
          },
          cancel: cancelled,
        }, { highWaterMark: 0 }));
      }
      if (path === 'restore') return new Response(null, { status: 504 });
      if (path === 'list') return Response.json([]);
      return Response.json({ move: moveId, ownerId, state: 'unknown' });
    };
    await expect(migrateAgent({ ...w.deps, opsDoor: NO_OPS_DOOR, peerFetch }, 'a1', PEER)).rejects.toThrow(/couldn't confirm/);
    expect(aborted.length).toBeGreaterThan(0);
    expect(aborted.every(signal => signal.aborted)).toBe(true);
    expect(cancelled).toHaveBeenCalledTimes(aborted.length);
    expect(tail).not.toHaveBeenCalled();
    expect(w.store.activeOperationFor('a1')).toMatchObject({ status: 'held', recovery: { recommended: 'retry' } });
    expect(w.store.getAgent('a1')?.state).toBe('STOPPED');
    expect(start).not.toHaveBeenCalled();
  });

  it('never restarts the source when it cannot confirm the agent did not land', async () => {
    const w = await world();
    // Peer completely unreachable after preflight: the import may have
    // committed over there. Restarting the source on that guess is the
    // two-pollers failure — the source must stay stopped.
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url: any) => {
      if (String(url).includes('/moves/') && w.store.getAgent('a1')?.state === 'RUNNING') return Response.json({ state: 'unknown' });
      if (String(url).endsWith('/preflight')) {
        return new Response(JSON.stringify({ ok: true, reasons: [] }), { status: 200 });
      }
      throw new Error('ECONNRESET');
    });
    await expect(migrateAgent(w.deps as any, 'a1', PEER)).rejects.toThrow(/couldn't confirm/);
    expect(w.store.getAgent('a1')!.state).toBe('STOPPED');
    expect(w.store.listOperations(['a1'])[0]).toMatchObject({
      status: 'held', outcome: expect.stringMatching(/check Desktop.*import/i),
      recovery: { recommended: 'retry' },
    });
    expect(w.store.getAgent('a1')!.migratedTo).toBeUndefined();
  });

  it('tombstones without restarting when the agent landed despite the dropped connection', async () => {
    const w = await world();
    // The response was lost but the destination committed: its list shows
    // kitchen RUNNING. Both sides polling is the one unacceptable outcome.
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url: any, init?: any) => {
      const u = String(url);
      if (u.includes('/moves/')) return Response.json({ state: 'unknown' });
      if (u.endsWith('/preflight')) {
        return new Response(JSON.stringify({ ok: true, reasons: [], ownerId: ownedKitchen.ownerId }), { status: 200 });
      }
      if (u.endsWith('/v1/agents') && (init?.method ?? 'GET') === 'GET') {
        return new Response(JSON.stringify([ownedKitchen]), { status: 200 });
      }
      throw new Error('ECONNRESET');
    });
    await expect(migrateAgent(w.deps as any, 'a1', PEER)).rejects.toThrow(/DID arrive/);
    const src = w.store.getAgent('a1')!;
    expect(src.state).toBe('STOPPED');
    expect(src.migratedTo).toContain('Desktop');
  });

  it('holds the busy flag for the whole move, so nothing else judges the stopped source', async () => {
    const w = await world();
    let busyDuringImport: boolean | undefined;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url: any) => {
      const u = String(url);
      if (u.includes('/moves/')) return Response.json({ state: 'unknown' });
      if (u.endsWith('/preflight')) {
        return new Response(JSON.stringify({ ok: true, reasons: [] }), { status: 200 });
      }
      if (u.endsWith('/v1/agents/restore')) {
        busyDuringImport = isBusy('a1');
        return new Response(JSON.stringify({ id: 'remote1', name: 'Kitchen', state: 'RUNNING' }), {
          status: 201, headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error(`unexpected fetch ${u}`);
    });
    await migrateAgent(w.deps as any, 'a1', PEER);
    expect(busyDuringImport).toBe(true);
    expect(isBusy('a1')).toBe(false);
  });

  it('tombstones the source so it cannot be restarted into a second poller', async () => {
    const w = await world();
    peerResponds({});
    await migrateAgent(w.deps as any, 'a1', PEER);
    const moved = w.store.getAgent('a1')!;
    expect(moved.state).toBe('STOPPED');
    expect(moved.migratedTo).toContain('Desktop');
  });

  it('leaves no tombstone when the move fails', async () => {
    const w = await world();
    peerResponds({ importStatus: 400, import: { error: 'nope' } });
    await expect(migrateAgent(w.deps as any, 'a1', PEER)).rejects.toThrow();
    expect(w.store.getAgent('a1')!.migratedTo).toBeUndefined();
  });

  it('refuses to move an agent that is mid-flight', async () => {
    const w = await world();
    w.store.setAgentState('a1', 'REBUILDING');
    await expect(migrateAgent(w.deps as any, 'a1', PEER)).rejects.toThrow(/while it is REBUILDING/);
  });
});

/**
 * The import comes back as an HTTP error (`restore`), and the destination's
 * agent list answers as `list` says: an array, or 'unreachable' (the list
 * call throws), or a status number (the list call fails with it). Counts the
 * list calls so a test can tell whether the destination was asked. `moves`:
 * what GET /v1/moves/:id says, in turn (the last repeats); 404 by default, an
 * older Hatchabot without it.
 */
function importFailsWith(
  restore: { status: number; statusText?: string; body: string; contentType?: string },
  list: Array<Array<{ slug: string; state: string; ownerId?: string; botUsername?: string }>> | 'unreachable' | number,
  moves: string[] | 404 = 404,
) {
  const calls = { list: 0, moves: 0, moveIds: [] as string[] };
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url: any, init?: any) => {
    const u = String(url);
    if (u.endsWith('/v1/agents/preflight')) {
      return new Response(JSON.stringify({ ok: true, reasons: [], ownerId: 'destination-owner' }), { status: 200 });
    }
    if (u.includes('/v1/moves/')) {
      if (!calls.moveIds.length) return moves === 404
        ? new Response(null, { status: 404 }) : Response.json({ state: 'unknown' });
      calls.moves++;
      calls.moveIds.push(u.split('/v1/moves/')[1]!);
      if (moves === 404) return new Response(JSON.stringify({ message: 'Route not found' }), { status: 404 });
      if (init?.method === 'DELETE') return Response.json(closedReply(u));
      const state = moves[Math.min(calls.moves - 1, moves.length - 1)];
      return Response.json(state === 'failed' ? closedReply(u) : { state });
    }
    if (u.includes('/v1/agents/restore')) {
      calls.moveIds.push(String(init?.headers?.['x-hatchabot-move']));
      return new Response(restore.body, {
        status: restore.status,
        statusText: restore.statusText ?? '',
        headers: { 'content-type': restore.contentType ?? 'text/html' },
      });
    }
    if (u.endsWith('/v1/agents') && (init?.method ?? 'GET') === 'GET') {
      calls.list++;
      if (list === 'unreachable') throw new Error('ECONNREFUSED');
      if (typeof list === 'number') return new Response('<html>proxy error</html>', { status: list });
      // Successive answers; the last one repeats.
      const answer = list[Math.min(calls.list - 1, list.length - 1)];
      return new Response(JSON.stringify(answer), { status: 200 });
    }
    throw new Error(`unexpected fetch ${u}`);
  });
  return calls;
}

const ownedKitchen = { slug: 'kitchen', state: 'RUNNING', ownerId: 'destination-owner', botUsername: 'KitchenBot' };
const GATEWAY_TIMEOUT = { status: 504, statusText: 'Gateway Timeout', body: '<html>504 Gateway Timeout</html>' };
const BAD_GATEWAY = { status: 502, statusText: 'Bad Gateway', body: '<html>502 Bad Gateway</html>' };

describe('issue #1: an HTTP error from the import is not proof it rolled back', () => {
  it.each([
    ['a shared agent', { ...ownedKitchen, ownerId: 'o' }],
    ['a different bot', { ...ownedKitchen, botUsername: 'anotherbot' }],
    ['a slug alone', { slug: 'kitchen', state: 'RUNNING' }],
  ] as const)('a 429 and unknown receipt cannot confirm landing from %s', async (_label, entry) => {
    const w = await world();
    const retire = vi.fn();
    const channel = { ...channelStub, pool: { owns: () => true, removeFromPool: retire } };
    importFailsWith({ status: 429, body: JSON.stringify({ error: 'capacity reached' }) }, [[entry]], ['unknown']);
    await expect(migrateAgent({ ...w.deps, opsDoor: NO_OPS_DOOR, channel }, 'a1', PEER)).rejects.toThrow(/couldn't confirm/);
    expect(w.store.getAgent('a1')?.migratedTo).toBeUndefined();
    expect(retire).not.toHaveBeenCalled();
  });

  it('a 429 before reservation with only another owner’s different bot in the list restores the source', async () => {
    const w = await world();
    const entry = { ...ownedKitchen, ownerId: 'another-owner', botUsername: 'gardenbot' };
    const calls = importFailsWith({ status: 429, body: JSON.stringify({ error: 'capacity reached' }) }, [[entry]], ['unknown']);
    await expect(migrateAgent(w.deps as any, 'a1', PEER)).rejects.toThrow(/capacity reached.*unchanged/);
    expect(calls.moves).toBe(3); // Two observations, then acknowledged cancellation.
    expect(w.store.getAgent('a1')?.state).toBe('RUNNING');
    expect(w.store.getAgent('a1')?.migratedTo).toBeUndefined();
  });

  it('a non-running 201 follows a running receipt until it lands', async () => {
    const w = await world();
    const restart = vi.spyOn(w.provider, 'start');
    const calls = importFailsWith({ status: 201, body: JSON.stringify({ state: 'FAILED', id: 'remote' }) }, [[]], ['running', 'landed']);
    await expect(migrateAgent(w.deps as any, 'a1', PEER)).rejects.toThrow(/DID arrive/);
    expect(calls.moves).toBe(2);
    expect(restart).not.toHaveBeenCalled();
    expect(w.store.getAgent('a1')?.migratedTo).toContain('Desktop');
  });

  it('an unreadable receipt probe leaves the source running before export', async () => {
    const w = await world();
    const stop = vi.spyOn(w.provider, 'stop');
    const deps = { ...w.deps, opsDoor: NO_OPS_DOOR, peerFetch: async (url: string) =>
      url.endsWith('/preflight') ? Response.json({ ok: true, reasons: [] }) : new Response(null, { status: 503 }) };
    await expect(migrateAgent(deps, 'a1', PEER)).rejects.toThrow(/check move receipts/);
    expect(stop).not.toHaveBeenCalled();
  });

  it('a held move to a peer without receipts keeps its image refusal through another poll', async () => {
    const w = await world();
    const image = { error: 'needs a build', problem: 'this image requires its owner', code: 'image_decision' };
    importFailsWith({ status: 409, body: JSON.stringify(image) }, 'unreachable');
    w.store.insertPeer({ ...PEER, ownerId: 'o', createdAt: 'now' });
    await expect(migrateAgent(w.deps as any, 'a1', PEER)).rejects.toThrow(/this image requires its owner/);
    const op = w.store.listOperations(['a1'])[0]!;
    const held = { status: 'held', outcome: expect.stringMatching(/needs a build.*this image requires its owner.*does not support move receipts/) };
    expect(op).toMatchObject(held);
    await resumeMigrate(w.deps as any, op.id, 1);
    expect(w.store.getOperation(op.id)).toMatchObject(held);
  });

  it('a worded image refusal from a peer without receipts stays available while the source is held', async () => {
    const w = await world();
    const requests: string[] = [];
    let stateAtProbe: string | undefined;
    const deps = { ...w.deps, opsDoor: NO_OPS_DOOR, peerFetch: async (url: string) => {
      const path = new URL(url).pathname;
      requests.push(path);
      if (path.includes('/moves/') && !stateAtProbe) stateAtProbe = w.store.getAgent('a1')?.state;
      if (path.endsWith('/preflight')) return Response.json({ ok: true, reasons: [] });
      if (path.includes('/moves/')) return new Response(null, { status: 404 });
      if (path.endsWith('/restore')) return Response.json({ error: 'needs a build', code: 'image_decision', problem: 'only the owner may build' }, { status: 409 });
      return Response.json([]);
    } };
    await expect(migrateAgent(deps, 'a1', PEER)).rejects.toThrow(/only the owner may build/);
    expect(stateAtProbe).toBe('RUNNING');
    expect(requests.at(-1)).toBe('/v1/agents');
    expect(requests[1]).toMatch(/^\/v1\/moves\//);
    expect(w.store.listOperations(['a1'])[0]).toMatchObject({ status: 'held', outcome: expect.stringContaining('only the owner may build') });
    expect(w.store.getAgent('a1')?.state).toBe('STOPPED');
  });

  it.each([
    ['504', GATEWAY_TIMEOUT],
    ['502', BAD_GATEWAY],
  ])('%s with the agent RUNNING on the destination: source stays stopped and is marked moved', async (code, restore) => {
    const w = await world();
    const calls = importFailsWith(restore, [[ownedKitchen]]);
    await expect(migrateAgent(w.deps as any, 'a1', PEER)).rejects.toThrow(
      new RegExp(`Desktop answered ${code} [A-Za-z ]+, but the agent DID arrive and is running there`),
    );
    expect(calls.list).toBeGreaterThan(0);
    const src = w.store.getAgent('a1')!;
    expect(src.state).toBe('STOPPED');
    expect(src.migratedTo).toContain('Desktop');
  });

  it.each([
    ['504', GATEWAY_TIMEOUT],
    ['502', BAD_GATEWAY],
  ])('%s with the agent still PROVISIONING there: source stays stopped, no tombstone, owner told to check', async (code, restore) => {
    const w = await world();
    const calls = importFailsWith(restore, [[{ slug: 'kitchen', state: 'PROVISIONING' }]]);
    const err = await migrateAgent(w.deps as any, 'a1', PEER).catch((e) => e);
    expect(err).toBeInstanceOf(MigrateError);
    expect(err.message).toMatch(new RegExp(`failed \\(it answered ${code} [A-Za-z ]+\\) and we couldn't confirm`));
    expect(err.message).toMatch(/left stopped to be safe — check Desktop/);
    // It waited for the import over there to settle before giving up.
    expect(calls.list).toBe(12);
    const src = w.store.getAgent('a1')!;
    expect(src.state).toBe('STOPPED');
    expect(src.migratedTo).toBeUndefined();
  });

  it('504, then the PROVISIONING import finishes RUNNING: source stays stopped and is marked moved', async () => {
    const w = await world();
    importFailsWith(GATEWAY_TIMEOUT, [
      [{ slug: 'kitchen', state: 'PROVISIONING' }],
      [ownedKitchen],
    ]);
    await expect(migrateAgent(w.deps as any, 'a1', PEER)).rejects.toThrow(/DID arrive/);
    expect(w.store.getAgent('a1')!.state).toBe('STOPPED');
    expect(w.store.getAgent('a1')!.migratedTo).toContain('Desktop');
  });

  it.each([
    ['504', GATEWAY_TIMEOUT],
    ['502', BAD_GATEWAY],
  ])('%s and the destination says the move failed there: source restarted, agent unchanged', async (code, restore) => {
    const w = await world();
    const calls = importFailsWith(restore, [[{ slug: 'other', state: 'RUNNING' }]], ['failed']);
    await expect(migrateAgent(w.deps as any, 'a1', PEER)).rejects.toThrow(
      new RegExp(`The transfer to Desktop failed \\(it answered ${code} [A-Za-z ]+\\)\\. Your agent is unchanged\\.`),
    );
    expect(calls.moves).toBe(1);
    const src = w.store.getAgent('a1')!;
    expect(src.state).toBe('RUNNING');
    expect(src.migratedTo).toBeUndefined();
  });

  it('504, the destination cancels the missing move after two observations: source restarted', async () => {
    const w = await world();
    const calls = importFailsWith(GATEWAY_TIMEOUT, [[]], ['unknown']);
    await expect(migrateAgent(w.deps as any, 'a1', PEER)).rejects.toThrow(/Your agent is unchanged/);
    expect(calls.moves).toBe(3); // Two observations, then acknowledged cancellation.
    expect(w.store.getAgent('a1')!.state).toBe('RUNNING');
  });

  // Issue #19: an older destination can only show its agent list, and the
  // import makes its row after looking at the image — absent is not "no".
  it.each([
    ['504', GATEWAY_TIMEOUT],
    ['502', BAD_GATEWAY],
  ])('%s with the agent absent from an older destination: source stays stopped, move held', async (_code, restore) => {
    const w = await world();
    const calls = importFailsWith(restore, [[{ slug: 'other', state: 'RUNNING' }]]);
    await expect(migrateAgent(w.deps as any, 'a1', PEER)).rejects.toThrow(/couldn't confirm whether the agent arrived/);
    expect(calls.list).toBe(12);
    const src = w.store.getAgent('a1')!;
    expect(src.state).toBe('STOPPED');
    expect(src.migratedTo).toBeUndefined();
  });

  it.each([
    ['504, list unreachable', GATEWAY_TIMEOUT, 'unreachable' as const],
    ['502, list unreachable', BAD_GATEWAY, 'unreachable' as const],
    ['504, list also 504', GATEWAY_TIMEOUT, 504],
    ['502, list also 502', BAD_GATEWAY, 502],
  ])('%s: source never restarted, owner told it could not be confirmed', async (_name, restore, list) => {
    const w = await world();
    const calls = importFailsWith(restore, list);
    await expect(migrateAgent(w.deps as any, 'a1', PEER)).rejects.toThrow(/couldn't confirm whether the agent arrived/);
    expect(calls.list).toBe(12);
    const src = w.store.getAgent('a1')!;
    expect(src.state).toBe('STOPPED');
    expect(src.migratedTo).toBeUndefined();
  });

  it('a 503 or a 500 from Hatchabot itself is checked too', async () => {
    for (const restore of [
      { status: 503, statusText: 'Service Unavailable', body: 'upstream unavailable' },
      { status: 500, body: JSON.stringify({ error: 'Something went wrong on the server — its log has the details.' }), contentType: 'application/json' },
    ]) {
      const w = await world();
      const calls = importFailsWith(restore, [[ownedKitchen]]);
      await expect(migrateAgent(w.deps as any, 'a1', PEER)).rejects.toThrow(/DID arrive/);
      expect(calls.list).toBe(1);
      expect(w.store.getAgent('a1')!.state).toBe('STOPPED');
      vi.restoreAllMocks();
    }
  });

  it('a 4xx without a Hatchabot error body (a proxy\'s 408) is checked, not taken as a refusal', async () => {
    const w = await world();
    const calls = importFailsWith(
      { status: 408, statusText: 'Request Timeout', body: '<html>408</html>' },
      [[ownedKitchen]],
    );
    await expect(migrateAgent(w.deps as any, 'a1', PEER)).rejects.toThrow(/answered 408 Request Timeout, but the agent DID arrive/);
    expect(calls.list).toBe(1);
    expect(w.store.getAgent('a1')!.state).toBe('STOPPED');
  });

  // Issue #15: a proxy's timeout with a JSON `error` body was read as
  // Hatchabot refusing, so the source restarted next to a running copy.
  it.each([
    ['408', 408, 'Request Timeout'],
    ['499', 499, ''],
  ])('a JSON %s timeout with the agent RUNNING on the destination: checked, source stays stopped and marked moved', async (code, status, statusText) => {
    const w = await world();
    const calls = importFailsWith(
      { status, statusText, body: JSON.stringify({ error: 'proxy timed out' }), contentType: 'application/json' },
      [[ownedKitchen]],
    );
    await expect(migrateAgent(w.deps as any, 'a1', PEER)).rejects.toThrow(
      new RegExp(`Desktop answered ${code}[A-Za-z ]*, but the agent DID arrive and is running there`),
    );
    expect(calls.list).toBe(1);
    const src = w.store.getAgent('a1')!;
    expect(src.state).toBe('STOPPED');
    expect(src.migratedTo).toContain('Desktop');
  });

  it('a JSON 499 timeout, and the destination says the move failed: checked, then the source restarts', async () => {
    const w = await world();
    const calls = importFailsWith(
      { status: 499, body: JSON.stringify({ error: 'proxy timed out' }), contentType: 'application/json' },
      [[{ slug: 'other', state: 'RUNNING' }]],
      ['failed'],
    );
    await expect(migrateAgent(w.deps as any, 'a1', PEER)).rejects.toThrow(/The transfer to Desktop failed \(it answered 499\)\. Your agent is unchanged\./);
    expect(calls.moves).toBe(1);
    expect(w.store.getAgent('a1')!.state).toBe('RUNNING');
  });

  it.each([
    [409, JSON.stringify({ error: 'needs a build', code: 'image_decision', problem: 'only the owner may build' }), /doesn't have the image/],
    // What the destination has of that name, as it says (HB-1515 review). Was: "doesn't have the image" of each.
    [409, JSON.stringify({ error: 'needs a build', code: 'image_decision', problem: 'a different image here already has the name hatchabot-derived:test', has: 'other' }), /^Desktop has another image named hatchabot-derived:test and won't build this one over it for this move \(a different image here/],
    // In this side's words: "this machine" in the other server's reads as this one (HB-1515 re-review).
    [409, JSON.stringify({ error: 'needs a pin', code: 'image_decision', problem: "only this machine's owner can pin an agent to a particular image", has: 'same' }), /^Desktop has the image hatchabot-derived:test but won't pin this agent to it for this move \(only that server's owner can pin an agent to a particular image\)\. /],
    [409, JSON.stringify({ error: 'needs a build', code: 'image_decision', has: 'none' }), /^Desktop doesn't have the image hatchabot-derived:test and won't build it for this move/],
    [429, JSON.stringify({ error: 'agent cap reached' }), /couldn't import it: agent cap reached\. Your agent is unchanged\./],
  ])('a genuine %s refusal from Hatchabot keeps its wording once the receipt confirms failure', async (status, body, msg) => {
    const w = await world();
    w.store.setAgentImage('a1', 'hatchabot-derived:test');
    const calls = importFailsWith({ status, body, contentType: 'application/json' }, [[ownedKitchen]], ['failed']);
    const err = await migrateAgent(w.deps as any, 'a1', PEER).catch((e) => e);
    expect(err).toBeInstanceOf(MigrateError);
    expect(err.message).toMatch(msg);
    expect(calls.moves).toBe(1);
    expect(calls.list).toBe(0);
    expect(w.store.getAgent('a1')!.state).toBe('RUNNING');
  });

  it('a success status with no agent in the body is checked, not taken as an answer', async () => {
    const w = await world();
    const calls = importFailsWith(
      { status: 200, body: '<html>maintenance page</html>' },
      [[ownedKitchen]],
    );
    await expect(migrateAgent(w.deps as any, 'a1', PEER)).rejects.toThrow(/DID arrive/);
    expect(calls.list).toBe(1);
    expect(w.store.getAgent('a1')!.state).toBe('STOPPED');
    expect(w.store.getAgent('a1')!.migratedTo).toContain('Desktop');
  });

  it('a definite 4xx refusal from Hatchabot keeps its wording once the receipt confirms failure', async () => {
    const w = await world();
    const calls = importFailsWith(
      { status: 400, body: JSON.stringify({ error: 'disk full' }), contentType: 'application/json' },
      [[ownedKitchen]], ['failed'],
    );
    await expect(migrateAgent(w.deps as any, 'a1', PEER)).rejects.toThrow(/Desktop couldn't import it: disk full\. Your agent is unchanged\./);
    expect(calls.moves).toBe(1);
    expect(calls.list).toBe(0);
    expect(w.store.getAgent('a1')!.state).toBe('RUNNING');
  });

  it.each([{ list: { error: 'fixture proxy page' } }, { list: [{}] }])('a refusal followed by an unreadable agent list leaves the move held ($list)', async ({ list }) => {
    const w = await world();
    const restart = vi.spyOn(w.provider, 'start');
    vi.spyOn(globalThis, 'fetch').mockImplementation(async url => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith('/preflight')) return Response.json({ ok: true, reasons: [] });
      if (path.endsWith('/restore')) return Response.json({ error: 'agent cap reached' }, { status: 429 });
      if (path.includes('/moves/')) return Response.json({ state: 'unknown' });
      return Response.json(list);
    });
    await expect(migrateAgent(w.deps as any, 'a1', PEER)).rejects.toThrow(/couldn't confirm/);
    expect(restart).not.toHaveBeenCalled();
    expect(w.store.listOperations(['a1'])[0]?.status).toBe('held');
    expect(w.store.getAgent('a1')?.state).toBe('STOPPED');
  });

  it('isDefiniteRefusal: only a refusal status with Hatchabot\'s JSON error body', () => {
    expect(isDefiniteRefusal(400, { error: 'disk full' })).toBe(true);
    expect(isDefiniteRefusal(409, { error: 'needs a build', code: 'image_decision' })).toBe(true);
    expect(isDefiniteRefusal(429, { error: 'cap reached' })).toBe(true);
    expect(isDefiniteRefusal(504, undefined)).toBe(false);
    expect(isDefiniteRefusal(502, {})).toBe(false);
    expect(isDefiniteRefusal(500, { error: 'Something went wrong on the server' })).toBe(false);
    expect(isDefiniteRefusal(408, undefined)).toBe(false);
    expect(isDefiniteRefusal(400, { message: 'not ours' })).toBe(false);
    // Issue #15: timeouts are never a refusal, JSON body or not.
    for (const s of [408, 421, 425, 499]) expect(isDefiniteRefusal(s, { error: 'proxy timed out' })).toBe(false);
    for (const s of [401, 403, 404, 413, 415, 422]) expect(isDefiniteRefusal(s, { error: 'no' })).toBe(true);
  });
});

describe('one agent per bot, any case (night review, 2026-09-27)', () => {
  it('a second agent cannot take @KitchenBot as @kitchenbot', async () => {
    const { ChannelTakenError } = await import('../src/store/store.js');
    const w = await world();
    const existing = w.store.listChannelsForAgent('a1')[0]!;
    w.store.insertAgent({ id: 'a9', ownerId: 'o', name: 'Other', slug: 'other', state: 'STOPPED', aiProfileId: w.store.getAgent('a1')!.aiProfileId, hostId: w.store.getAgent('a1')!.hostId, persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now' } as any);
    expect(() => w.store.insertChannel({ id: 'c9', agentId: 'a9', kind: 'telegram', accountId: existing.accountId.toUpperCase(), secretRef: 'x', deepLink: 'https://t.me/x', createdAt: 'now' } as any)).toThrow(ChannelTakenError);
  });
});

describe('review, 2026-09-29: a failed move of a sleeping agent', () => {
  it('puts the agent back to sleep, mark and all, when the destination refuses', async () => {
    const w = await world();
    const ref = w.store.getAgent('a1')!.runtimeRef!;
    await w.provider.stop(ref);
    w.store.setAgentState('a1', 'STOPPED');
    const at = new Date().toISOString();
    w.store.setHibernated('a1', at, 42);
    peerResponds({ importStatus: 400, import: { error: 'disk full' } });
    await expect(migrateAgent(w.deps as any, 'a1', PEER)).rejects.toThrow(/disk full/);
    const a = w.store.getAgent('a1')!;
    expect(a.state).toBe('STOPPED');
    expect(a.hibernatedAt).toBe(at); // the wake poll will still answer its messages
    expect(a.hibernateMark).toBe(42);
  });

  it('a refused move leaves no mark of a copy, so Archive and Delete park its bot as usual (HB-0413)', async () => {
    const w = await world();
    await w.provider.stop(w.store.getAgent('a1')!.runtimeRef!);
    w.store.setAgentState('a1', 'STOPPED');
    peerResponds({ importStatus: 400, import: { error: 'disk full' } });
    await expect(migrateAgent(w.deps as any, 'a1', PEER)).rejects.toThrow(/disk full/);
    expect(w.store.getAgent('a1')!.exportedAt).toBeUndefined();
  });

  it('a file the owner downloaded before the refused move stays marked (HB-0413)', async () => {
    const w = await world();
    await w.provider.stop(w.store.getAgent('a1')!.runtimeRef!);
    w.store.setAgentState('a1', 'STOPPED');
    w.store.setAgentExportedAt('a1', '2026-11-01T00:00:00.000Z');
    peerResponds({ importStatus: 400, import: { error: 'disk full' } });
    await expect(migrateAgent(w.deps as any, 'a1', PEER)).rejects.toThrow(/disk full/);
    expect(w.store.getAgent('a1')!.exportedAt).toBe('2026-11-01T00:00:00.000Z');
  });

  it('a running agent that did not start again is not called unchanged, and the owner is told to Start it (HB-0416)', async () => {
    const w = await world();
    peerResponds({ importStatus: 400, import: { error: 'disk full' } });
    w.provider.start = async () => { throw new Error('the port is taken'); };
    const err = await migrateAgent(w.deps as any, 'a1', PEER).catch((e: Error) => e);
    expect(String(err)).toMatch(/disk full/);
    expect(String(err)).toMatch(/did not start again here/);
    expect(String(err)).not.toMatch(/unchanged/);
    expect(w.store.getAgent('a1')!.state).toBe('STOPPED');
    expect(w.store.listOperations(['a1'], 1)[0]).toMatchObject({ kind: 'migrate', status: 'failed', outcome: expect.stringMatching(/did not start again here/) });
    expect(w.store.getAgent('a1')!.stateReason).toMatch(/did not start again here.*Press Start/);
  });

  it('a successful move leaves it plain stopped (asleep, it would wake beside its copy)', async () => {
    const w = await world();
    const ref = w.store.getAgent('a1')!.runtimeRef!;
    await w.provider.stop(ref);
    w.store.setAgentState('a1', 'STOPPED');
    w.store.setHibernated('a1', new Date().toISOString(), 42);
    peerResponds({});
    await migrateAgent(w.deps as any, 'a1', PEER);
    expect(w.store.getAgent('a1')!.hibernatedAt ?? null).toBeNull();
  });
});

// Issue #19: the destination's import awaits the image lookup before it makes
// its agent row, so for that while its agent list is empty. Real migrateAgent
// on one store and provider, real importAgent on another; the restore's
// answer is lost to a proxy 504 while the import is still waiting.
describe('issue #19: an empty agent list is not proof the import aborted', () => {
  const DEST_OWNER = 'dest-owner';
  // In this fleet's repository: docker lists only that one, so a pin outside it is never found there (HB-1183 review).
  const PIN = 'hatchabot-runtime:test';

  async function destination() {
    const store = new Store(new Database(':memory:'));
    const secrets = new MemSecrets();
    const provider = new MockProvider();
    store.insertHost({ id: 'dh1', ownerId: DEST_OWNER, kind: 'local', provider: 'mock', name: 'desk box', settings: {}, createdAt: 'now' });
    store.insertAIProfile({
      id: 'dp1', ownerId: DEST_OWNER, name: 'Claude', vendor: 'anthropic', kind: 'api_key',
      model: 'claude-opus-4-8', secretRef: 'ai/dp1', createdAt: 'now',
    });
    await secrets.put('ai/dp1', 'made-up-key');
    provider.tags.push({ tag: PIN, imageId: 'derived-image' });
    // The image lookup the import awaits BEFORE its agent row: held until released.
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const tags = provider.listImageTags.bind(provider);
    provider.listImageTags = async () => { await gate; return tags(); };
    const deps = { afterStart: () => {}, store, operations: quietOperations(store), secrets, provider, channel: channelStub, sleep: async () => {} };
    return { store, provider, deps, release };
  }

  /** The destination's HTTP surface over its real store, the way routes.ts wires it. */
  function wire(dst: Awaited<ReturnType<typeof destination>>) {
    const seen = { importing: undefined as Promise<unknown> | undefined };
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url: any, init?: any) => {
      const u = String(url);
      const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });
      if (u.endsWith('/v1/agents/preflight')) return json(preflight(dst.store, DEST_OWNER, JSON.parse(init.body)));
      if (u.includes('/v1/agents/restore')) {
        const receipt = receiveMove(dst.store, moveIdFrom(init.headers['x-hatchabot-move']), DEST_OWNER);
        seen.importing = importAgent(dst.deps as any, Buffer.from(init.body), {
          afterStart: () => {},
          ownerId: DEST_OWNER, hostId: 'dh1', image: 'build', mayBuild: true, onOperation: (id) => receipt.operation(id),
        }).then((a) => { receipt.finished('landed'); return a; }, (e) => { receipt.finished('failed'); throw e; });
        seen.importing.catch(() => {});
        // The proxy gives up while the import is still looking at the image.
        return new Response('<html>504 Gateway Timeout</html>', { status: 504, statusText: 'Gateway Timeout' });
      }
      if (u.includes('/v1/moves/')) return json({ move: u.split('/').at(-1), ownerId: DEST_OWNER, ...dst.store.moveReceipts.moveStatus(u.split('/').at(-1)!, DEST_OWNER) });
      if (u.endsWith('/v1/agents')) return json(dst.store.listAllActiveAgents().map((a) => ({ slug: a.slug, state: a.state })));
      throw new Error(`unexpected fetch ${u}`);
    });
    return seen;
  }

  it('a timeout before the row: the source never restarts, and the move settles as arrived once the import is RUNNING', async () => {
    const w = await world();
    w.store.setAgentImage('a1', PIN);
    const ref = w.store.getAgent('a1')!.runtimeRef!;
    const dst = await destination();
    const seen = wire(dst);
    let checkedEmpty = false;
    // Between the source's questions the import is let go, and finishes.
    (w.deps as any).sleep = async () => {
      if (!checkedEmpty) {
        checkedEmpty = true;
        // The issue's step 4: the destination's list really is empty now.
        expect(dst.store.listAllActiveAgents()).toEqual([]);
        expect(w.provider.runtimes.get(ref)!.phase).not.toBe('running');
        dst.release();
        await seen.importing;
      }
    };
    await expect(migrateAgent(w.deps as any, 'a1', PEER)).rejects.toThrow(/answered 504 Gateway Timeout, but the agent DID arrive/);
    expect(checkedEmpty).toBe(true);
    expect(dst.store.listAllActiveAgents().map((a) => [a.slug, a.state])).toEqual([['kitchen', 'RUNNING']]);
    const src = w.store.getAgent('a1')!;
    expect(src.state).toBe('STOPPED');
    expect(src.migratedTo).toContain('Desktop');
    expect(w.provider.runtimes.get(ref)!.phase).not.toBe('running');
  });

  it('still waiting when the source stops asking: held, the source stays stopped, and a later ask settles it', async () => {
    const w = await world();
    w.store.setAgentImage('a1', PIN);
    const ref = w.store.getAgent('a1')!.runtimeRef!;
    const dst = await destination();
    const seen = wire(dst);
    await expect(migrateAgent(w.deps as any, 'a1', PEER)).rejects.toThrow(/couldn't confirm whether the agent arrived/);
    const op = w.store.listOperations(['a1'])[0]!;
    expect(op).toMatchObject({ kind: 'migrate', status: 'held' });
    expect(w.store.getAgent('a1')!.state).toBe('STOPPED');
    // The import goes on over there, to RUNNING; nothing here started meanwhile.
    dst.release();
    await seen.importing;
    expect(dst.store.listAllActiveAgents().map((a) => a.state)).toEqual(['RUNNING']);
    expect(w.provider.runtimes.get(ref)!.phase).not.toBe('running');
    // Hatchabot's next ask (every 10 minutes) hears that it landed.
    w.store.insertPeer({ ...PEER, ownerId: 'o', createdAt: 'now' });
    await resumeMigrate(w.deps as any, op.id, 1);
    expect(w.store.getOperation(op.id)!.status).toBe('succeeded');
    expect(w.store.getAgent('a1')!.migratedTo).toContain('Desktop');
    expect(w.provider.runtimes.get(ref)!.phase).not.toBe('running');
  });

  it('moveState: a restart before any row means nothing was made; an undone import counts only once its row is gone', async () => {
    const store = new Store(new Database(':memory:'));
    receiveMove(store, 'move-test-0001', DEST_OWNER);
    expect(moveState(store, 'move-test-0001', DEST_OWNER)).toBe('running');
    store.moveReceipts.endInterruptedMoveLeases(newBootForTests());
    expect(moveState(store, 'move-test-0001', DEST_OWNER)).toBe('failed');
    // With an operation, it decides: undone, but the row still there → not yet an answer.
    store.insertAgent({
      id: 'd1', ownerId: DEST_OWNER, name: 'Test Agent', slug: 'test-agent', state: 'PROVISIONING',
      aiProfileId: 'dp1', hostId: 'dh1', persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now',
    });
    const r = receiveMove(store, 'move-test-0002', DEST_OWNER);
    const op = beginOperation(quietOperations(store), 'import', 'd1', { slug: 'test-agent' });
    r.operation(op.id);
    expect(moveState(store, 'move-test-0002', DEST_OWNER)).toBe('running');
    op.rolledBack('Import failed.');
    expect(moveState(store, 'move-test-0002', DEST_OWNER)).toBe('running');
    store.setAgentState('d1', 'DELETING');
    store.setAgentState('d1', 'DELETED');
    expect(moveState(store, 'move-test-0002', DEST_OWNER)).toBe('failed');
  });

  it('an import refused before its row answers failed, and the source is put back', async () => {
    const w = await world();
    const dst = await destination();
    dst.release();
    // The bot is already wired to an agent there: the import refuses before any row.
    dst.store.insertAgent({
      id: 'd1', ownerId: DEST_OWNER, name: 'Test Agent', slug: 'test-agent', state: 'RUNNING',
      aiProfileId: 'dp1', hostId: 'dh1', persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now',
    });
    dst.store.insertChannel({ id: 'dc1', agentId: 'd1', kind: 'telegram', accountId: 'kitchenbot', secretRef: 'x', deepLink: 'https://t.me/kitchenbot', createdAt: 'now' });
    const seen = wire(dst);
    // Preflight would say no; let it through to reach the import's own refusal.
    const wired = (globalThis.fetch as any).getMockImplementation();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url: any, init?: any) =>
      String(url).endsWith('/preflight') ? new Response(JSON.stringify({ ok: true, reasons: [], ownerId: DEST_OWNER }), { status: 200 }) : wired(url, init));
    // The source waits between its questions, as it does for real: by the
    // first, the import has read its file (off the event loop, HB-0925) and refused.
    (w.deps as any).sleep = async () => { await seen.importing?.catch(() => {}); };
    await expect(migrateAgent(w.deps as any, 'a1', PEER)).rejects.toThrow(/Your agent is unchanged/);
    await expect(seen.importing).rejects.toThrow(/already wired/);
    expect(w.store.getAgent('a1')!.state).toBe('RUNNING');
  });
});

it('stale stopped record is quiesced before migration',async()=>{
 const src=await makeWorld(),dst=await makeWorld('fixture-destination');
 const id=await seedRunningAgent(src,{name:'Fixture',slug:'fixture',accountId:'fixturebot',botToken:'fixture-value'});
 const ref=src.store.getAgent(id)!.runtimeRef!;
 src.store.setAgentState(id,'STOPPED');
 await src.secrets.put('fixture-peer','fixture-credential');
 for (const kind of ['discord', 'slack'] as const) {
  await src.secrets.put(kind, kind === 'slack' ? JSON.stringify({ botToken: 'fixture-bot', appToken: 'fixture-app' }) : 'fixture-discord');
  src.store.insertChannel({ id: kind, kind, agentId: id, accountId: kind, secretRef: kind, deepLink: '', createdAt: 'now' });
 }
 let targetRef='';
 const spy=vi.spyOn(globalThis,'fetch').mockImplementation(async(u,init)=>{
  const path=new URL(String(u)).pathname;
  if(path.includes('/moves/'))return Response.json({state:'unknown'});
  if(path.endsWith('/preflight'))return new Response(JSON.stringify({ok:true,reasons:[]}));
  if(path.endsWith('/restore')){
   const a=await importAgent({store:dst.store,operations:quietOperations(dst.store), opsDoor: NO_OPS_DOOR,secrets:dst.secrets,provider:dst.provider,channel:dst.channel,sleep:async()=>{}},Buffer.from(init!.body as Uint8Array),{ afterStart: () => {}, ownerId:dst.owner});
   targetRef=a.runtimeRef!;return new Response(JSON.stringify(a));
  }
  throw new Error('unexpected fixture request');
 });
 try {
  await migrateAgent({ afterStart: () => {}, store:src.store,operations:quietOperations(src.store), opsDoor: NO_OPS_DOOR,secrets:src.secrets,provider:src.provider,channel:src.channel,sleep:async()=>{},peerFetch:viaGlobalFetch},id,{id:'fixture-peer',name:'Fixture peer',url:'http://fixture.invalid',secretRef:'fixture-peer'});
  expect(src.store.getAgent(id)!.migratedTo).toBeTruthy();
  expect(await src.provider.status(ref)).toMatchObject({phase:'stopped'});
  expect(await dst.provider.status(targetRef)).toMatchObject({phase:'running'});
  expect(src.store.getAgent(id)?.exportedAt).toEqual(expect.any(String));
  const removed = await src.f.inject({ method: 'DELETE', url: `/v1/agents/${id}`, headers: as() });
  expect(removed.statusCode, removed.body).toBe(200);
  for (const kind of ['discord', 'slack'] as const) {
    expect(src.store.getDiscordBot(kind)).toBeUndefined();
    expect(src.secrets.map.has(kind)).toBe(false);
  }
 } finally {spy.mockRestore();await src.f.close();await dst.f.close();}
});

it('failed destination cleanup holds a migration and keeps both identities until cleanup can be retried', async () => {
  const src = await makeWorld(), dst = await makeWorld('fixture-destination');
  const id = await seedRunningAgent(src, { name: 'Fixture', slug: 'fixture', accountId: 'fixturebot', botToken: 'fixture-value' });
  const ref = src.store.getAgent(id)!.runtimeRef!;
  await src.secrets.put('fixture-peer', 'fixture-credential');
  const start = dst.provider.start.bind(dst.provider), destroy = dst.provider.destroy.bind(dst.provider);
  dst.provider.start = async r => { await start(r); throw new Error('fixture lost start response'); };
  dst.provider.destroy = async () => { throw new Error('fixture cleanup unavailable'); };
  let receiptId = '', restoreCode = 0;
  const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (u, init) => {
    const path = new URL(String(u)).pathname;
    if (path.endsWith('/preflight')) return new Response(JSON.stringify({ ok: true, reasons: [] }));
    if (path.endsWith('/restore')) {
      receiptId = new Headers(init!.headers).get('x-hatchabot-move')!;
      const response = await dst.f.inject({ method: 'POST', url: path, headers: { ...as(dst.owner), 'content-type': 'application/octet-stream', 'x-hatchabot-move': receiptId }, payload: Buffer.from(init!.body as Uint8Array) });
      restoreCode = response.statusCode;
      return new Response(response.body, { status: response.statusCode });
    }
    if (path.startsWith('/v1/moves/')) {
      const response = await dst.f.inject({ method: 'GET', url: path, headers: as(dst.owner) });
      return new Response(response.body, { status: response.statusCode });
    }
    throw new Error('unexpected fixture request');
  });
  try {
    await expect(migrateAgent({ afterStart: () => {}, store: src.store, operations: quietOperations(src.store), opsDoor: NO_OPS_DOOR, secrets: src.secrets, provider: src.provider, channel: src.channel, sleep: async () => {}, peerFetch: viaGlobalFetch }, id,
      { id: 'fixture-peer', name: 'Fixture peer', url: 'http://fixture.invalid', secretRef: 'fixture-peer' })).rejects.toThrow();
    expect(restoreCode).toBe(503);
    expect(await src.provider.status(ref)).toMatchObject({ phase: 'stopped' });
    const pending = dst.store.listAllActiveAgents()[0]!;
    expect(pending).toBeDefined();
    expect(dst.store.getChannelForAgent(pending.id)).toBeDefined();
    expect(dst.provider.runtimes.get(pending.runtimeRef!)!.phase).toBe('running');
    const receipt = await dst.f.inject({ method: 'GET', url: `/v1/moves/${receiptId}`, headers: as(dst.owner) });
    expect(receipt.json().state).toBe('running');
    const op = dst.store.listOperations([pending.id])[0]!;
    expect(op.status).toBe('held');
    dst.provider.destroy = destroy;
    const retry = await dst.f.inject({ method: 'POST', url: `/v1/operations/${op.id}/recover`, headers: as(dst.owner), payload: { action: 'retry' } });
    expect(retry.statusCode).toBe(200);
    expect(dst.store.getAgent(pending.id)!.state).toBe('DELETED');
    expect(await dst.provider.status(pending.runtimeRef!)).toMatchObject({ phase: 'absent' });
    expect((await dst.f.inject({ method: 'GET', url: `/v1/moves/${receiptId}`, headers: as(dst.owner) })).json().state).toBe('failed');
  } finally { spy.mockRestore(); await src.f.close(); await dst.f.close(); }
});

it.each(['peer delivery refuses late unlink', 'peer preflight refuses pending unlink'])('%s and restores the source', async boundary => {
  const w = await world();
  const agent = w.store.getAgent('a1')!;
  const peer = peerResponds({});
  w.store.bindMemberIdentity('a1', 'o', 'discord', '3000000000000000001');
  const unlink = () => w.store.members.beginUnlink('o', 'hatchabot');
  if (boundary.startsWith('peer preflight')) unlink();
  else {
    const get = w.secrets.get.bind(w.secrets);
    vi.spyOn(w.secrets, 'get').mockImplementation(async ref => {
      if (ref === PEER.secretRef && w.store.getAgent('a1')?.exportedAt) unlink();
      return get(ref);
    });
  }
  await expect(migrateAgent({ ...w.deps, opsDoor: NO_OPS_DOOR }, 'a1', PEER)).rejects.toMatchObject({ name: 'AgentBusyError' });
  expect(peer.mock.calls.some(([url]) => String(url).includes('/restore'))).toBe(false);
  if (boundary.startsWith('peer preflight')) expect(peer).not.toHaveBeenCalled();
  else expect(w.store.listOperations(['a1'])[0]?.status).toBe('rolled_back');
  expect(w.store.activeOperationFor('a1')).toBeUndefined();
  expect(w.store.getAgent('a1')).toMatchObject({ hostId: agent.hostId, runtimeRef: agent.runtimeRef, state: 'RUNNING' });
  expect(w.store.getAgent('a1')?.exportedAt).toBe(agent.exportedAt);
  expect(w.store.agentHold('a1', 'download-stop')).toBeUndefined();
  expect((await w.provider.status(agent.runtimeRef!)).phase).toBe('running');
});

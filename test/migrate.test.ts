import { describe, expect, it, vi, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { isDefiniteRefusal, migrateAgent, MigrateError, moveIdFrom, moveState, preflight, receiveMove, resumeMigrate } from '../src/orchestrator/transfer/migrate.js';
import { importAgent } from '../src/orchestrator/transfer/transfer.js';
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
  return { store, secrets, provider, deps: { store, operations: quietOperations(store), secrets, provider, channel: channelStub, sleep: async () => {}, peerFetch: viaGlobalFetch } };
}

/** Stub the peer's HTTP surface. */
function peerResponds(handlers: { preflight?: any; import?: any; importStatus?: number }) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (url: any) => {
    const u = String(url);
    if (u.endsWith('/v1/agents/preflight')) {
      return new Response(JSON.stringify(handlers.preflight ?? { ok: true, reasons: [] }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    }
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
        return new Response(JSON.stringify({ ok: true, reasons: [] }), { status: 200 });
      }
      if (u.includes('/v1/moves/')) {
        asked.push(u.split('/v1/moves/')[1]!);
        return new Response(JSON.stringify({ state: 'failed' }), { status: 200 });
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
    expect(asked).toEqual([sent[0]]);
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

  it('never restarts the source when it cannot confirm the agent did not land', async () => {
    const w = await world();
    // Peer completely unreachable after preflight: the import may have
    // committed over there. Restarting the source on that guess is the
    // two-pollers failure — the source must stay stopped.
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url: any) => {
      if (String(url).endsWith('/preflight')) {
        return new Response(JSON.stringify({ ok: true, reasons: [] }), { status: 200 });
      }
      throw new Error('ECONNRESET');
    });
    await expect(migrateAgent(w.deps as any, 'a1', PEER)).rejects.toThrow(/couldn't confirm/);
    expect(w.store.getAgent('a1')!.state).toBe('STOPPED');
    expect(w.store.getAgent('a1')!.migratedTo).toBeUndefined();
  });

  it('tombstones without restarting when the agent landed despite the dropped connection', async () => {
    const w = await world();
    // The response was lost but the destination committed: its list shows
    // kitchen RUNNING. Both sides polling is the one unacceptable outcome.
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url: any, init?: any) => {
      const u = String(url);
      if (u.endsWith('/preflight')) {
        return new Response(JSON.stringify({ ok: true, reasons: [] }), { status: 200 });
      }
      if (u.endsWith('/v1/agents') && (init?.method ?? 'GET') === 'GET') {
        return new Response(JSON.stringify([{ slug: 'kitchen', state: 'RUNNING' }]), { status: 200 });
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
  list: Array<Array<{ slug: string; state: string }>> | 'unreachable' | number,
  moves: string[] | 404 = 404,
) {
  const calls = { list: 0, moves: 0, moveIds: [] as string[] };
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url: any, init?: any) => {
    const u = String(url);
    if (u.endsWith('/v1/agents/preflight')) {
      return new Response(JSON.stringify({ ok: true, reasons: [] }), { status: 200 });
    }
    if (u.includes('/v1/moves/')) {
      calls.moves++;
      calls.moveIds.push(u.split('/v1/moves/')[1]!);
      if (moves === 404) return new Response(JSON.stringify({ message: 'Route not found' }), { status: 404 });
      return new Response(JSON.stringify({ state: moves[Math.min(calls.moves - 1, moves.length - 1)] }), { status: 200 });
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

const GATEWAY_TIMEOUT = { status: 504, statusText: 'Gateway Timeout', body: '<html>504 Gateway Timeout</html>' };
const BAD_GATEWAY = { status: 502, statusText: 'Bad Gateway', body: '<html>502 Bad Gateway</html>' };

describe('issue #1: an HTTP error from the import is not proof it rolled back', () => {
  it.each([
    ['504', GATEWAY_TIMEOUT],
    ['502', BAD_GATEWAY],
  ])('%s with the agent RUNNING on the destination: source stays stopped and is marked moved', async (code, restore) => {
    const w = await world();
    const calls = importFailsWith(restore, [[{ slug: 'kitchen', state: 'RUNNING' }]]);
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
      [{ slug: 'kitchen', state: 'RUNNING' }],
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

  it('504, the destination never received the move (asked twice) and the agent is absent: source restarted', async () => {
    const w = await world();
    const calls = importFailsWith(GATEWAY_TIMEOUT, [[]], ['unknown']);
    await expect(migrateAgent(w.deps as any, 'a1', PEER)).rejects.toThrow(/Your agent is unchanged/);
    expect(calls.moves).toBe(2);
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
      const calls = importFailsWith(restore, [[{ slug: 'kitchen', state: 'RUNNING' }]]);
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
      [[{ slug: 'kitchen', state: 'RUNNING' }]],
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
      [[{ slug: 'kitchen', state: 'RUNNING' }]],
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
  ])('a genuine %s refusal from Hatchabot still restarts the source without asking', async (status, body, msg) => {
    const w = await world();
    w.store.setAgentImage('a1', 'hatchabot-derived:test');
    const calls = importFailsWith({ status, body, contentType: 'application/json' }, [[{ slug: 'kitchen', state: 'RUNNING' }]]);
    const err = await migrateAgent(w.deps as any, 'a1', PEER).catch((e) => e);
    expect(err).toBeInstanceOf(MigrateError);
    expect(err.message).toMatch(msg);
    expect(calls.list).toBe(0);
    expect(w.store.getAgent('a1')!.state).toBe('RUNNING');
  });

  it('a success status with no agent in the body is checked, not taken as an answer', async () => {
    const w = await world();
    const calls = importFailsWith(
      { status: 200, body: '<html>maintenance page</html>' },
      [[{ slug: 'kitchen', state: 'RUNNING' }]],
    );
    await expect(migrateAgent(w.deps as any, 'a1', PEER)).rejects.toThrow(/DID arrive/);
    expect(calls.list).toBe(1);
    expect(w.store.getAgent('a1')!.state).toBe('STOPPED');
    expect(w.store.getAgent('a1')!.migratedTo).toContain('Desktop');
  });

  it('a definite 4xx refusal from Hatchabot still restarts the source without asking the destination', async () => {
    const w = await world();
    const calls = importFailsWith(
      { status: 400, body: JSON.stringify({ error: 'disk full' }), contentType: 'application/json' },
      [[{ slug: 'kitchen', state: 'RUNNING' }]],
    );
    await expect(migrateAgent(w.deps as any, 'a1', PEER)).rejects.toThrow(/Desktop couldn't import it: disk full\. Your agent is unchanged\./);
    expect(calls.list).toBe(0);
    expect(w.store.getAgent('a1')!.state).toBe('RUNNING');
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
    const deps = { store, operations: quietOperations(store), secrets, provider, channel: channelStub, sleep: async () => {} };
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
          ownerId: DEST_OWNER, hostId: 'dh1', image: 'build', mayBuild: true, onOperation: (id) => receipt.operation(id),
        }).then((a) => { receipt.finished('landed'); return a; }, (e) => { receipt.finished('failed'); throw e; });
        seen.importing.catch(() => {});
        // The proxy gives up while the import is still looking at the image.
        return new Response('<html>504 Gateway Timeout</html>', { status: 504, statusText: 'Gateway Timeout' });
      }
      if (u.includes('/v1/moves/')) return json({ state: moveState(dst.store, u.split('/v1/moves/')[1]!, DEST_OWNER) });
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
    newBootForTests();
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
      String(url).endsWith('/preflight') ? new Response(JSON.stringify({ ok: true, reasons: [] }), { status: 200 }) : wired(url, init));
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
 let targetRef='';
 const spy=vi.spyOn(globalThis,'fetch').mockImplementation(async(u,init)=>{
  const path=new URL(String(u)).pathname;
  if(path.endsWith('/preflight'))return new Response(JSON.stringify({ok:true,reasons:[]}));
  if(path.endsWith('/restore')){
   const a=await importAgent({store:dst.store,operations:quietOperations(dst.store), opsDoor: NO_OPS_DOOR,secrets:dst.secrets,provider:dst.provider,channel:dst.channel,sleep:async()=>{}},Buffer.from(init!.body as Uint8Array),{ownerId:dst.owner});
   targetRef=a.runtimeRef!;return new Response(JSON.stringify(a));
  }
  throw new Error('unexpected fixture request');
 });
 try {
  await migrateAgent({store:src.store,operations:quietOperations(src.store), opsDoor: NO_OPS_DOOR,secrets:src.secrets,provider:src.provider,channel:src.channel,sleep:async()=>{},peerFetch:viaGlobalFetch},id,{id:'fixture-peer',name:'Fixture peer',url:'http://fixture.invalid',secretRef:'fixture-peer'});
  expect(src.store.getAgent(id)!.migratedTo).toBeTruthy();
  expect(await src.provider.status(ref)).toMatchObject({phase:'stopped'});
  expect(await dst.provider.status(targetRef)).toMatchObject({phase:'running'});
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
    await expect(migrateAgent({ store: src.store, operations: quietOperations(src.store), opsDoor: NO_OPS_DOOR, secrets: src.secrets, provider: src.provider, channel: src.channel, sleep: async () => {}, peerFetch: viaGlobalFetch }, id,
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

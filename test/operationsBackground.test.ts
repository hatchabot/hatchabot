/**
 * Long changes in the background (docs/operations-and-one-interface-design.md,
 * phase 3): a move, a move to another Hatchabot, a full-copy import and a
 * snapshot restore answer 202 { operation } once they are validated and have
 * begun, and go on after the answer. Their refusals stay the request's
 * answer; `?wait=1` keeps the old shape; the other Hatchabot's side of a move
 * (POST /v1/agents/restore) stays synchronous. The Activity list shows one row
 * per operation, its steps inside.
 */
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { TelegramPoolProvisioner } from '../src/channels/telegramPool.js';
import { gunzipSync, gzipSync } from 'node:zlib';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store/store.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { beginOperation, operationSummary, operationTitles, runInBackground, spanWords } from '../src/orchestrator/coordination/operations.js';
import { followOperation } from '../src/mgmt/broker.js';
import * as operations from '../src/orchestrator/coordination/operations.js';
import { retryHeldOperations } from '../src/orchestrator/lifecycle/operationsResume.js';
import { migrateAgent, receiveMove } from '../src/orchestrator/transfer/migrate.js';
import type { PeerFetch } from '../src/util/peerAddress.js';
import { exportAgent, importAgent } from '../src/orchestrator/transfer/transfer.js';
import { as, makeWorld, restartWorld, seedRunningAgent, type World } from './support/world.js';
import { createOperationReplies } from '../src/api/operationReplies.js';
import { testWorld } from './helpers/testWorld.js';
import { quietOperations } from './helpers/quietOperations.js';
import { NO_OPS_DOOR } from '../src/ops/opsServer.js';

afterEach(() => vi.restoreAllMocks());

const octet = (owner?: string) => ({ ...as(owner), 'content-type': 'application/octet-stream' });

/** A runner whose memory copy waits until the test lets it go: the move is caught in the middle. */
function gatedRunner(w: World) {
  w.store.insertHost({ id: 'h2', ownerId: w.owner, kind: 'cloud', provider: 'mock2', name: 'Test Runner', settings: {}, createdAt: 'now' });
  const runner = new MockProvider();
  w.providers.set('mock2', runner);
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const importState = runner.importState.bind(runner);
  runner.importState = async (ref: string, data: Buffer) => { await gate; return importState(ref, data); };
  return { runner, release };
}

const opOf = async (w: World, id: string) => (await w.f.inject({ method: 'GET', url: `/v1/operations/${id}`, headers: as() })).json();

describe('a move answers 202 with its operation and goes on in the background', () => {
  it('202 at once, Working-on words and step n of m while it runs, the outcome when it ends', async () => {
    const w = await makeWorld();
    const id = await seedRunningAgent(w, { name: 'Test Agent' });
    const { release } = gatedRunner(w);
    const r = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/move-host`, headers: as(), payload: { hostId: 'h2' } });
    expect(r.statusCode).toBe(202);
    const { operation, agent } = r.json();
    expect(operation).toMatchObject({ kind: 'move-host', status: 'running', title: 'Moving to Test Runner', steps: 10 });
    expect(operation.id).toMatch(/^op_/);
    expect(agent).toMatchObject({ id });
    // Caught in the middle: it has stopped here and is copying its memory out to the runner.
    await vi.waitFor(async () => expect((await opOf(w, operation.id)).stepN).toBeGreaterThanOrEqual(4));
    const mid = await opOf(w, operation.id);
    expect(mid).toMatchObject({ status: 'running', title: 'Moving to Test Runner', stepLabel: 'made on the other machine', stepN: 4, steps: 10 });
    // The agent's own view carries it (the sheet's Working on line, the tile's ring).
    const a = (await w.f.inject({ method: 'GET', url: `/v1/agents/${id}`, headers: as() })).json();
    expect(a.operation).toMatchObject({ id: operation.id, status: 'running', stepN: 4, title: 'Moving to Test Runner' });
    // Busy on disk meanwhile: Start is refused with the step it is on.
    const start = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/start`, headers: as() });
    expect(start.statusCode).toBe(409);
    release();
    await vi.waitFor(async () => expect((await opOf(w, operation.id)).status).toBe('succeeded'));
    const done = await opOf(w, operation.id);
    expect(done).toMatchObject({ outcome: 'Moved to Test Runner.', summary: 'Moved to Test Runner', result: { movedTo: 'Test Runner', hostId: 'h2' } });
    expect(w.store.getAgent(id)).toMatchObject({ hostId: 'h2', state: 'RUNNING' });
  });

  it('?wait=1 keeps the old answer: 200, the agent, the operation id', async () => {
    const w = await makeWorld();
    const id = await seedRunningAgent(w, { name: 'Test Agent' });
    w.store.insertHost({ id: 'h2', ownerId: w.owner, kind: 'cloud', provider: 'mock2', name: 'Test Runner', settings: {}, createdAt: 'now' });
    w.providers.set('mock2', new MockProvider());
    const r = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/move-host?wait=1`, headers: as(), payload: { hostId: 'h2' } });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ id, hostId: 'h2', state: 'RUNNING' });
    expect(r.json().operation).toMatch(/^op_/);
  });

  it('masks a background exception before taking its journal excerpt', async () => {
    const w = await makeWorld();
    try {
      const warn = vi.fn();
      const replies = createOperationReplies({ store: w.store, publicAgent: vi.fn(), warn });
      const identity = ['owner-' + 'c'.repeat(24), 'hatchabot.invalid'].join('@');
      const prefix = 'x'.repeat(280);
      replies.backgroundError(new Error(prefix + identity), 'fixture');
      expect(warn).toHaveBeenCalledWith({ op: 'fixture', err: prefix + '<redacted>' }, 'operation.background_ended');
    } finally { await w.f.close(); }
  });

  it.each(['', '?wait=1'])('masks move failures in the journal and reply for mode %s', async query => {
    const w = await makeWorld();
    try {
      const agentId = await seedRunningAgent(w);
      const { runner, release } = gatedRunner(w);
      release();
      const identity = ['guest-' + 'd'.repeat(24), 'hatchabot.invalid'].join('@');
      const error = 'x'.repeat(220) + identity;
      vi.spyOn(runner, 'importState').mockRejectedValue(new Error(error));
      const info = vi.spyOn(w.f.log, 'info');
      const warn = vi.spyOn(w.f.log, 'warn');
      const response = await w.f.inject({ method: 'POST', url: '/v1/agents/' + agentId + '/move-host' + query,
        headers: as(), payload: { hostId: 'h2' } });
      if (query) {
        expect(response.statusCode).toBe(400);
        expect(response.json().error).toContain('<redacted>');
      } else {
        expect(response.statusCode).toBe(202);
        await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(expect.objectContaining({ err: expect.stringContaining('<redacted>') }), 'operation.background_ended'));
      }
      expect(info).toHaveBeenCalledWith(expect.objectContaining({ error: 'Error: ' + 'x'.repeat(220) + '<redacted>' }), 'move.rolled_back');
      expect(JSON.stringify([info.mock.calls, warn.mock.calls, response.body])).not.toContain('guest-dd');
    } finally { await w.f.close(); }
  });

  it('its refusals are still the answer, and begin nothing', async () => {
    const w = await makeWorld();
    const id = await seedRunningAgent(w, { name: 'Test Agent' });
    for (const hostId of ['h1', 'nope']) {
      const r = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/move-host`, headers: as(), payload: { hostId } });
      expect(r.statusCode).toBe(400);
    }
    expect(w.store.listOperations([id])).toEqual([]);
    expect(w.store.getAgent(id)).toMatchObject({ hostId: 'h1', state: 'RUNNING' });
  });
});

describe('a move to another Hatchabot', () => {
  async function peerWorld(preflight: unknown) {
    const w = await makeWorld(undefined, 0, { peerFetch });
    w.store.insertPeer({ id: 'peer1', ownerId: w.owner, name: 'Test Peer', url: 'http://peer.example.org', secretRef: 'peer/tok', createdAt: 'now' });
    await w.secrets.put('peer/tok', 'made-up-peer-credential');
    return w;
    async function peerFetch(url: string) {
      const u = String(url);
      if (u.includes('/v1/moves/')) return Response.json({ state: 'unknown' });
      if (u.endsWith('/v1/agents/preflight')) return new Response(JSON.stringify(preflight), { status: 200 });
      if (u.includes('/v1/agents/restore')) return new Response(JSON.stringify({ id: 'remote-1', name: 'Test Agent', slug: 'kitchen', state: 'RUNNING' }), { status: 201 });
      if (u.endsWith('/v1/agents')) return new Response(JSON.stringify([{ slug: 'kitchen', state: 'RUNNING' }]), { status: 200 });
      throw new Error(`unexpected fetch ${u}`);
    }
  }

  it.each([true, false])('keeps a usable retry id and masks the complete rehost refusal (valid id = %s)', async validId => {
    const identity = ['guest-' + 'd'.repeat(24), 'hatchabot.invalid'].join('@');
    const choice = { id: validId ? 'garden' : identity, name: 'Garden ' + identity, vendor: 'anthropic', model: 'fixture' };
    const w = await peerWorld({ ok: false, reasons: ['choose Garden ' + identity], sourceChoice: choice });
    const id = await seedRunningAgent(w);
    const r = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/rehost`, headers: as(), payload: { peerId: 'peer1' } });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toContain('choose Garden <redacted>');
    expect(r.json().sourceChoice).toEqual(validId ? { ...choice, name: 'Garden <redacted>' } : undefined);
    expect(r.body).not.toContain(identity);
  });

  it('answers 202 after the other server said yes, and tells its id there when done', async () => {
    const w = await peerWorld({ ok: true, reasons: [] });
    const id = await seedRunningAgent(w, { name: 'Test Agent' });
    const r = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/rehost`, headers: as(), payload: { peerId: 'peer1' } });
    expect(r.statusCode).toBe(202);
    expect(r.json().operation).toMatchObject({ kind: 'migrate', title: 'Moving to Test Peer' });
    const opId = r.json().operation.id;
    await vi.waitFor(async () => expect((await opOf(w, opId)).status).toBe('succeeded'));
    expect((await opOf(w, opId)).result).toEqual({ movedTo: 'Test Peer', remoteAgentId: 'remote-1' });
  });

  it.each([
    ['foreground', 'exported'], ['foreground', 'answered'],
    ['background', 'exported'], ['background', 'answered'],
  ])('a refused settlement write keeps Start blocked in the %s mover at %s', async (mode, step) => {
    const w = await makeWorld(undefined, 0, { peerFetch });
    const id = await seedRunningAgent(w);
    const peer = { id: 'peer1', name: 'Test Peer', url: 'http://peer.example.org', secretRef: 'peer/tok' };
    w.store.insertPeer({ ...peer, ownerId: w.owner, createdAt: 'now' });
    await w.secrets.put(peer.secretRef, 'fixture');
    const restart = vi.spyOn(w.provider, 'start');
    const record = w.store.updateOperation.bind(w.store);
    let refused = 0;
    const failures = mode === 'foreground' ? 1 : 2; // Also reach the background handler.
    vi.spyOn(w.store, 'updateOperation').mockImplementation((opId, patch) => {
      if (patch.status === 'held' && refused < failures) {
        refused++;
        throw new Error('fixture settlement write refused');
      }
      return record(opId, patch);
    });
    let landed = false;
    async function peerFetch(url: string) {
      if (url.endsWith('/preflight')) return Response.json({ ok: true, ownerId: 'destination-owner' });
      if (url.endsWith('/restore')) return step === 'answered'
        ? Response.json({ error: 'The destination refused the archive.' }, { status: 400 }) : new Response(null, { status: 504 });
      if (url.endsWith('/agents')) return Response.json([]);
      return Response.json({ state: landed ? 'landed' : 'unknown' });
    }
    const deps = { ...w, operations: quietOperations(w.store), opsDoor: NO_OPS_DOOR, peerFetch, sleep: async () => {}, afterStart: () => {} };
    const run = (onOperation?: (id: string) => void) => migrateAgent(deps, id, peer, { onOperation });
    if (mode === 'foreground') await expect(run()).rejects.toThrow('fixture settlement write refused');
    else {
      const bg = await runInBackground(deps.operations, run, { readyAt: 'preflight-ok' });
      expect(bg.started).toBe(true);
      if (bg.started) await bg.done;
    }
    expect(refused).toBe(failures);
    expect(w.store.activeOperationFor(id)).toMatchObject({ kind: 'migrate', step, status: 'held', recovery: { recommended: 'retry' } });
    const start = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/start`, headers: as() });
    expect(start.statusCode).toBe(409);
    expect(w.store.getAgent(id)?.state).toBe('STOPPED');
    landed = true;
    const op = w.store.activeOperationFor(id)!;
    const again = await w.f.inject({ method: 'POST', url: `/v1/operations/${op.id}/recover`, headers: as(), payload: { action: 'retry' } });
    expect(again.statusCode).toBe(200);
    expect(w.store.getOperation(op.id)?.status).toBe('succeeded');
    expect(w.store.getAgent(id)).toMatchObject({ state: 'STOPPED', migratedTo: expect.stringContaining(peer.name) });
    expect(restart).not.toHaveBeenCalled();
  });

  it('retries a running exported move in the same process after the mover releases the agent', async () => {
    const w = await makeWorld();
    const id = await seedRunningAgent(w);
    const peer = { id: 'peer1', name: 'Test Peer', url: 'http://peer.example.org', secretRef: 'peer/tok' };
    w.store.insertPeer({ ...peer, ownerId: w.owner, createdAt: 'now' });
    await w.secrets.put(peer.secretRef, 'fixture');
    const start = vi.spyOn(w.provider, 'start');
    const stop = vi.spyOn(w.provider, 'stop');
    const peerFetch: PeerFetch = async (url) => {
      if (url.endsWith('/preflight')) return Response.json({ ok: true, ownerId: 'destination-owner' });
      if (url.endsWith('/restore')) {
        await retryHeldOperations(ctx);
        return new Response(null, { status: 504 });
      }
      if (url.endsWith('/agents')) return Response.json([]);
      return Response.json({ state: 'unknown' });
    };
    const ctx = { ...w, operations: quietOperations(w.store), providerForHost: () => w.provider,
      opsDoor: NO_OPS_DOOR, peerFetch, sleep: async () => {}, afterStart: () => {} };
    const record = w.store.updateOperation.bind(w.store);
    const writes = vi.spyOn(w.store, 'updateOperation').mockImplementation((opId, patch) => {
      if (patch.status === 'held') throw new Error('fixture database locked');
      return record(opId, patch);
    });
    await expect(migrateAgent(ctx, id, peer)).rejects.toThrow('fixture database locked');
    const op = w.store.activeOperationFor(id)!;
    expect(op).toMatchObject({ status: 'running', step: 'exported' });
    expect(stop).toHaveBeenCalledTimes(1);
    expect((await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/start`, headers: as() })).statusCode).toBe(409);
    writes.mockRestore();
    await retryHeldOperations(ctx);
    expect(w.store.getOperation(op.id)).toMatchObject({ status: 'held',
      recovery: { actions: [{ action: 'retry' }, { action: 'arrived' }, { action: 'start-here' }] } });
    expect(w.store.getOperation(op.id)?.outcome).not.toMatch(/restart/);
    expect(w.store.getAgent(id)?.state).toBe('STOPPED');
    expect(start).not.toHaveBeenCalled();
  });

  it("the other server's refusal at the preflight is still a 400, and the agent keeps running", async () => {
    const w = await peerWorld({ ok: false, reasons: ['Its bot is already wired to an agent there.'] });
    const id = await seedRunningAgent(w, { name: 'Test Agent' });
    const r = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/rehost`, headers: as(), payload: { peerId: 'peer1' } });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toMatch(/already wired/);
    expect(w.store.getAgent(id)!.state).toBe('RUNNING');
  });
});

describe('importing a full copy', () => {
  async function fileOf(agent: Parameters<typeof seedRunningAgent>[1] = {}) {
    const src = await makeWorld();
    await seedRunningAgent(src, { name: 'Test Agent', ...agent });
    return (await src.f.inject({ method: 'GET', url: '/v1/agents/a1/backup?purpose=run-elsewhere', headers: as() })).rawPayload;
  }

  it("the other Hatchabot's side of a move (POST /v1/agents/restore) stays synchronous: the agent is in the answer", async () => {
    const file = await fileOf();
    const dst = await makeWorld('owner-b');
    // As migrate.ts posts it: no marker, no query — it reads body.state.
    const r = await dst.f.inject({ method: 'POST', url: '/v1/agents/restore', headers: octet('owner-b'), payload: file });
    expect(r.statusCode).toBe(201);
    expect(r.json()).toMatchObject({ state: 'RUNNING', slug: 'kitchen' });
  });

  it('startup recovery ends a cut-off delivery and keeps a retry already admitted on the new boot', async () => {
    const dst = await makeWorld('owner-b', 0, { closeDatabase: true });
    const cutoff = 'move-cut-off-before-row';
    const retried = 'move-retried-before-sweep';
    receiveMove(dst.store, cutoff, dst.owner);
    receiveMove(dst.store, retried, dst.owner);
    const next = await restartWorld(dst);
    operations.newBootForTests();
    const retry = receiveMove(next.store, retried, next.owner);
    await next.routes!.resumeOperations();
    const poll = (id: string) => next.f.inject({ url: `/v1/moves/${id}`, headers: as(next.owner) }).then(r => r.json().state);
    expect(await poll(cutoff)).toBe('failed');
    expect(await poll(retried)).toBe('running');
    retry.finished('failed');
    expect(await poll(retried)).toBe('failed');
  });

  it('a HEAD probe after refusal leaves the restore retry admissible', async () => {
    const dst = await makeWorld('owner-b');
    const id = 'move-head-probe';
    const headers = { ...octet(dst.owner), 'x-hatchabot-move': id };
    const post = (payload: Buffer) => dst.f.inject({ method: 'POST', url: '/v1/agents/restore', headers, payload });
    expect((await post(Buffer.from('invalid'))).statusCode).toBe(400);
    const probe = await dst.f.inject({ method: 'HEAD', url: '/v1/moves/' + id, headers: as(dst.owner) });
    expect((await post(await fileOf())).statusCode).toBe(201);
    expect(probe.statusCode).toBe(404);
  });

  it('CLI pool stocking after an import claims the verified bot leaves the channel with its agent', async () => {
    const dst = await makeWorld('owner-b');
    const pool = new TelegramPoolProvisioner(dst.store.rawDb(), dst.secrets);
    const file = await fileOf();
    const res = await dst.f.inject({ method: 'POST', url: '/v1/agents/restore', headers: octet(dst.owner), payload: file });
    expect(res.statusCode).toBe(201);
    // Exactly the ordinary add called by pool-add.ts after Telegram answers.
    await expect(pool.addToPool('KitchenBot', 'fixture-value')).rejects.toThrow(/live identity/);
    expect(pool.list()).toEqual([]);
  });

  it('refuses a restore after reporting failure and tells the mover to keep its copy', async () => {
    const dst = await makeWorld('owner-b');
    const headers = { ...octet(dst.owner), 'x-hatchabot-move': 'move-closed-fixture' };
    const post = (payload: Buffer) => dst.f.inject({ method: 'POST', url: '/v1/agents/restore', headers, payload });
    expect((await post(Buffer.from('invalid'))).statusCode).toBe(400);
    expect((await dst.f.inject({ url: '/v1/moves/move-closed-fixture', headers: as(dst.owner) })).json().state).toBe('failed');
    const late = await post(await fileOf());
    expect(late.statusCode).toBe(409);
    expect(late.json()).toEqual({ error: 'This move ID cannot accept this delivery. Keep your copy on the source server.' });
    const other = 'owner-c';
    expect((await dst.f.inject({ url: '/v1/moves/move-closed-fixture', headers: as(other) })).json().state).toBe('unknown');
    const sendOther = (id: string) => dst.f.inject({ method: 'POST', url: '/v1/agents/restore',
      headers: { ...octet(other), 'x-hatchabot-move': id }, payload: Buffer.from('invalid') });
    receiveMove(dst.store, 'move-unrelated-fixture', dst.owner);
    const unrelated = await sendOther('move-unrelated-fixture');
    const hidden = await sendOther('move-closed-fixture');
    expect([hidden.statusCode, hidden.json()]).toEqual([unrelated.statusCode, unrelated.json()]);
    expect(dst.store.listAllActiveAgents()).toEqual([]);
  });

  it('a bot parked while the import writes its secret stays available to the pool', async () => {
    const dst = await makeWorld('owner-b');
    const pool = new TelegramPoolProvisioner(dst.store.rawDb(), dst.secrets);
    const checkedInsideTransaction: boolean[] = [];
    const poolHas = dst.store.telegramPoolHas.bind(dst.store);
    vi.spyOn(dst.store, 'telegramPoolHas').mockImplementation(bot => {
      checkedInsideTransaction.push(dst.store.rawDb().inTransaction);
      return poolHas(bot);
    });
    const put = dst.secrets.put.bind(dst.secrets);
    vi.spyOn(dst.secrets, 'put').mockImplementation(async (ref, value) => {
      if (ref.startsWith('channel/')) await pool.addToPool('kitchenbot', 'fixture-pool-value', dst.owner);
      return put(ref, value);
    });
    const result = await dst.f.inject({ method: 'POST', url: '/v1/agents/restore', headers: octet(dst.owner), payload: await fileOf() });
    expect(result.statusCode).toBe(400);
    expect(checkedInsideTransaction).toEqual([false, true]);
    expect(result.json().error).toMatch(/spare bot in this machine's pool/);
    expect(dst.store.findAgentUsingAccount('kitchenbot')).toBeUndefined();
    expect(pool.list()).toMatchObject([{ username: 'kitchenbot' }]);
    expect(pool.list()[0]?.leasedTo).toBeUndefined();
    expect([...dst.secrets.map.keys()].filter(ref => ref.startsWith('channel/'))).toEqual([]);
    expect(await dst.secrets.get(pool.list()[0]!.secretRef)).toBe('fixture-pool-value');
  });

  it.each(['owner-b', 'owner-c'])('HB-1831: a refused restore by %s leaves an expired but unpacking import free to land', async caller => {
    const day = 86_400_000;
    const createdAt = Date.now() - 91 * day;
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => { vi.useRealTimers(); });
    vi.setSystemTime(createdAt);
    const original = await makeWorld('owner-b', 0, { closeDatabase: true });
    const id = 'move-paused-at-image';
    const first = receiveMove(original.store, id, original.owner);
    await first.finished('failed');
    const old = original.store.moveReceipts.getMoveReceipt(id)!;
    vi.setSystemTime(createdAt + 89 * day);
    const dst = await restartWorld(original);
    operations.newBootForTests();
    await dst.routes!.resumeOperations();
    const [look] = heldImageLooks(dst, 1);
    const pending = dst.f.inject({ method: 'POST', url: '/v1/agents/restore',
      headers: { ...octet(dst.owner), 'x-hatchabot-move': id }, payload: await fileOf() });
    await look!.reached;
    vi.setSystemTime(createdAt + 91 * day);
    try {
      expect(old.bootId).not.toBe(operations.currentBootId());
      expect(dst.db!.prepare('SELECT generation, boot_id FROM move_request_leases WHERE move_id = ?').all(id))
        .toEqual([{ generation: old.generation, boot_id: operations.currentBootId() }]);
      const refused = await dst.f.inject({ method: 'POST', url: '/v1/agents/restore?hostId=absent',
        headers: { ...octet(caller), 'x-hatchabot-move': 'move-refused' }, payload: Buffer.from('fixture') });
      expect(refused.statusCode).toBe(400);
      expect(refused.json().error).toBe('No host available to import onto.');
    } finally { look!.release(); }
    const result = await pending;
    expect(result.statusCode, result.body).toBe(201);
    expect(result.json()).toMatchObject({ state: 'RUNNING', slug: 'kitchen' });
    expect(dst.store.moveReceipts.getMoveReceipt(id)).toMatchObject({
      generation: old.generation, ownerId: dst.owner, opId: result.json().operation, outcome: 'landed',
    });
  });

  it('HB-1836: a second account using the same move id is refused or owns a lease before import', async () => {
    const dst = await makeWorld('owner-b');
    const id = 'move-account-collision';
    const file = await fileOf();
    const post = () => dst.f.inject({ method: 'POST', url: '/v1/agents/restore',
      headers: { ...octet(dst.owner), 'x-hatchabot-move': id }, payload: file });
    await receiveMove(dst.store, id, 'owner-c').finished('failed');
    dst.store.rawDb().prepare("UPDATE move_receipts SET created_at = '2000-01-01' WHERE id = ?").run(id);
    expect((await post()).statusCode).toBe(409);
    expect(dst.store.listAllActiveAgents()).toEqual([]);
    await receiveMove(dst.store, 'move-next-admission', 'owner-c').finished('failed');
    expect(dst.store.moveReceipts.getMoveReceipt(id)).toBeUndefined();
    const [look] = heldImageLooks(dst, 1);
    const second = post();
    await look!.reached;
    try {
      const cancel = await dst.f.inject({ method: 'DELETE', url: '/v1/moves/' + id,
        headers: { ...as(dst.owner), 'x-hatchabot-move-owner': dst.owner } });
      expect(cancel.json()).toMatchObject({ state: 'running', ownerId: dst.owner });
      expect(dst.store.listAllActiveAgents()).toEqual([]);
    } finally { look!.release(); }
    expect((await second).statusCode).toBe(201);
  });

  it('HB-1831: a refused restore under a fresh foreign id preserves every field of an expired finished move', async () => {
    const dst = await makeWorld('owner-b');
    const id = 'move-finished';
    const delivery = receiveMove(dst.store, id, dst.owner);
    const op = beginOperation(quietOperations(dst.store), 'import', null, {});
    delivery.operation(op.id);
    op.done('Imported.');
    await delivery.finished('landed');
    const db = dst.store.rawDb();
    db.prepare("UPDATE move_receipts SET created_at = '2000-01-01' WHERE id = ?").run(id);
    const snapshot = () => ({
      receipt: db.prepare('SELECT * FROM move_receipts WHERE id = ?').get(id),
      leases: db.prepare('SELECT * FROM move_request_leases WHERE move_id = ? ORDER BY id').all(id),
    });
    const before = snapshot();
    expect(before.leases).toMatchObject([{ op_id: op.id, landed: 1 }]);
    const refused = await dst.f.inject({ method: 'POST', url: '/v1/agents/restore?hostId=missing',
      headers: { ...octet('owner-c'), 'x-hatchabot-move': 'move-fresh-foreign' }, payload: Buffer.from('fixture') });
    expect(refused.statusCode).toBe(400);
    expect(dst.store.moveReceipts.getMoveReceipt('move-fresh-foreign')).toMatchObject({ ownerId: 'owner-c', outcome: 'failed' });
    expect(snapshot()).toEqual(before);
  });

  const maintenance = (w: World) => retryHeldOperations({ store: w.store, operations: quietOperations(w.store),
    secrets: w.secrets, channel: w.channel, opsDoor: NO_OPS_DOOR, providerForHost: () => w.provider, afterStart: () => {} });

  it('HB-1831: after a full disk refuses two deliveries of one move, recovery releases both leases on the same boot', async () => {
    const dst = await makeWorld('owner-b');
    const [look] = heldImageLooks(dst, 1);
    const live = 'move-still-reading';
    const failed = 'move-no-space';
    const db = dst.store.rawDb();
    const pending = dst.f.inject({ method: 'POST', url: '/v1/agents/restore',
      headers: { ...octet(dst.owner), 'x-hatchabot-move': live }, payload: await fileOf() });
    await look!.reached;
    try {
      db.prepare("UPDATE move_receipts SET created_at = '2000-01-01' WHERE id = ?").run(live);
      // The receipt update and lease deletion are in one transaction. Fill only this
      // database during deletion, after the update, to exercise SQLite's rollback.
      const maxPages = db.pragma('max_page_count', { simple: true });
      db.pragma('max_page_count = ' + (Number(db.pragma('page_count', { simple: true })) + 16));
      db.exec(`CREATE TEMP TRIGGER full_on_finish BEFORE DELETE ON move_request_leases
        WHEN OLD.move_id = 'move-no-space' BEGIN
          UPDATE move_receipts SET updated_at = zeroblob(4194304) WHERE id = OLD.move_id;
        END`);
      for (let delivery = 0; delivery < 2; delivery++) {
        const response = await dst.f.inject({ method: 'POST', url: '/v1/agents/restore?hostId=missing',
          headers: { ...octet(dst.owner), 'x-hatchabot-move': failed }, payload: Buffer.from('fixture') });
        expect(response.statusCode, response.body).toBe(500);
        expect(response.body).toMatch(/SQLITE_FULL|disk is full/i);
      }
      const leases = db.prepare('SELECT id FROM move_request_leases WHERE move_id = ?');
      expect(leases.all(failed)).toHaveLength(2);
      expect(dst.store.moveReceipts.getMoveReceipt(failed)?.outcome).toBeNull();
      expect(dst.store.moveReceipts.moveState(failed, dst.owner)).toBe('running');
      await maintenance(dst);
      expect(dst.store.moveReceipts.moveState(failed, dst.owner)).toBe('running');
      db.pragma('max_page_count = ' + maxPages);
      db.exec('DROP TRIGGER full_on_finish');
      await maintenance(dst);
      expect(dst.store.moveReceipts.moveState(failed, dst.owner)).toBe('failed');
      expect(dst.store.moveReceipts.getMoveReceipt(failed)?.outcome).toBe('failed');
      expect(leases.all(failed)).toEqual([]);
      expect(dst.store.moveReceipts.moveState(live, dst.owner)).toBe('running');
    } finally {
      look!.release();
      const result = await pending;
      expect(result.statusCode, result.body).toBe(201);
    }
  });

  it('HB-1831: install maintenance reclaims expired finished moves after account deletion and preserves live work', async () => {
    const dst = await makeWorld();
    const owner = 'acct-departed';
    dst.store.insertLocalAccount({ id: owner, username: 'departed', pwHash: 'fixture', pwSalt: 'fixture',
      hostOwner: false, disabled: false, createdAt: 'then' });
    const id = 'move-before-deletion';
    const finished = receiveMove(dst.store, id, owner);
    const op = beginOperation(quietOperations(dst.store), 'import', null, {});
    finished.operation(op.id);
    op.done('Imported.');
    await finished.finished('landed');
    const live = 'move-still-unpacking';
    const unpacking = receiveMove(dst.store, live, owner);
    const linked = 'move-still-importing';
    const importing = receiveMove(dst.store, linked, owner);
    const working = beginOperation(quietOperations(dst.store), 'import', null, {});
    importing.operation(working.id);
    // Receipts from before delivery leases track cleanup only through the primary operation.
    const legacy = 'move-legacy-cleanup';
    const agent = await seedRunningAgent(dst, { owner });
    const cleanup = beginOperation(quietOperations(dst.store), 'import', agent, {});
    dst.store.setAgentState(agent, 'DELETING');
    cleanup.rolledBack('Import undone.');
    dst.store.rawDb().prepare(`INSERT INTO move_receipts (id, owner_id, boot_id, created_at, updated_at, op_id)
      VALUES (?, ?, 'older-boot', '2000-01-01', '2000-01-01', ?)`).run(legacy, owner, cleanup.id);
    const other = 'acct-present';
    dst.store.insertLocalAccount({ id: other, username: 'present', pwHash: 'fixture', pwSalt: 'fixture',
      hostOwner: false, disabled: false, createdAt: 'then' });
    for (const activeOwner of [other, dst.owner]) {
      const retained = receiveMove(dst.store, 'retained-' + activeOwner, activeOwner);
      await retained.finished('failed');
    }
    dst.store.deleteLocalAccount(owner);
    await maintenance(dst);
    expect(dst.store.moveReceipts.moveState(id, owner)).toBe('landed');
    dst.store.rawDb().prepare("UPDATE move_receipts SET created_at = '2000-01-01'").run();
    await maintenance(dst);
    expect(dst.store.moveReceipts.moveState(id, owner)).toBe('unknown');
    expect(dst.store.moveReceipts.moveState(legacy, owner)).toBe('running');
    expect(dst.store.rawDb().prepare('SELECT move_id FROM move_request_leases ORDER BY move_id').pluck().all()).toEqual([linked, live]);
    for (const active of [live, linked]) expect(dst.store.moveReceipts.moveState(active, owner)).toBe('running');
    await unpacking.finished('failed');
    working.rolledBack('Undone.');
    await importing.finished('failed');
    dst.store.setAgentState(agent, 'DELETED');
    await maintenance(dst);
    expect(dst.store.moveReceipts.moveState(legacy, owner)).toBe('unknown');
    expect(dst.store.rawDb().prepare('SELECT id FROM move_receipts WHERE owner_id = ?').all(owner)).toEqual([]);
    for (const activeOwner of [other, dst.owner]) {
      expect(dst.store.moveReceipts.getMoveReceipt('retained-' + activeOwner)?.ownerId).toBe(activeOwner);
    }
  });

  it.each(['operation history', 'startup tombstone'])('recovery follows a refused secondary attach and preserves its landing through %s pruning', async pruner => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-recover-move-'));
    const path = join(dir, 'store.sqlite');
    const dst = { ...testWorld({ db: new Database(path), localOwner: 'owner-b' }), owner: 'owner-b' };
    onTestFinished(() => { if (dst.db.open) dst.db.close(); rmSync(dir, { recursive: true, force: true }); });
    const id = 'move-recovered-secondary';
    const first = receiveMove(dst.store, id, dst.owner);
    const primary = beginOperation(quietOperations(dst.store), 'import', null, {});
    first.operation(primary.id);
    const repeat = receiveMove(dst.store, id, dst.owner);
    const agent = await seedRunningAgent(dst);
    const secondary = beginOperation(quietOperations(dst.store), 'import', agent, {});
    repeat.operation(secondary.id);
    expect(dst.store.moveReceipts.getMoveReceipt(id)?.opId).toBe(primary.id);
    primary.rolledBack('undone');
    first.finished('failed');
    await dst.f.close();
    dst.db.close();
    operations.newBootForTests();
    const next = { ...testWorld({ db: new Database(path), machine: dst }), owner: dst.owner };
    const routes = await next.register();
    onTestFinished(async () => { if (next.db.open) { await routes.stop(); await next.f.close(); next.db.close(); } });
    const poll = async () => (await next.f.inject({ url: '/v1/moves/' + id, headers: as(next.owner) })).json().state;
    expect(await poll()).toBe('running');
    await routes.resumeOperations();
    expect(next.store.getOperation(secondary.id)?.status).toBe('succeeded');
    expect(await poll()).toBe('landed');
    next.store.rawDb().prepare('UPDATE operations SET requested_at = ? WHERE id = ?').run('2000-01-01', secondary.id);
    if (pruner === 'startup tombstone') {
      next.store.setAgentState(agent, 'DELETING');
      next.store.setAgentState(agent, 'DELETED');
      next.db.prepare("UPDATE agents SET updated_at = '2000-01-01' WHERE id = ?").run(agent);
      next.db.prepare("UPDATE move_receipts SET created_at = '2000-01-01' WHERE id = ?").run(id);
      await routes.stop();
      await next.f.close();
      next.db.close();
      const reopened = new Store(new Database(path));
      try {
        expect(reopened.getOperation(secondary.id)).toBeUndefined();
        expect(reopened.moveReceipts.moveState(id, next.owner)).toBe('landed');
      } finally { reopened.rawDb().close(); }
      return;
    }
    for (let i = 0; i < 51; i++) beginOperation(quietOperations(next.store), 'import', agent, {}).done('Finished.');
    next.store.pruneOperations(agent);
    expect(next.store.getOperation(secondary.id)?.status).toBe('succeeded');
    expect(await poll()).toBe('landed');
    next.store.rawDb().prepare('UPDATE move_receipts SET created_at = ? WHERE id = ?').run('2000-01-01', id);
    receiveMove(next.store, 'move-trigger-prune', next.owner);
    next.store.pruneOperations(agent);
    expect(next.store.getOperation(secondary.id)).toBeUndefined();
    expect(await poll()).toBe('unknown');
  });

  it('a Settings park that waits on its secret yields to the import that claimed the channel', async () => {
    const dst = await makeWorld('owner-b', 0, { oauthFetch: async () =>
      Response.json({ ok: true, result: { username: 'kitchenbot' } }) });
    const pool = new TelegramPoolProvisioner(dst.store.rawDb(), dst.secrets);
    dst.channel.pool = pool;
    const file = await fileOf();
    let imported = false;
    const rechecks: boolean[] = [];
    const using = dst.store.findAgentUsingAccount.bind(dst.store);
    vi.spyOn(dst.store, 'findAgentUsingAccount').mockImplementation((...args) => {
      if (imported) rechecks.push(dst.store.rawDb().inTransaction);
      return using(...args);
    });
    const park = pool.addToPool.bind(pool);
    vi.spyOn(pool, 'addToPool').mockImplementationOnce(async (...args) => {
      const res = await dst.f.inject({ method: 'POST', url: '/v1/agents/restore', headers: octet(dst.owner), payload: file });
      expect(res.statusCode, res.body).toBe(201);
      imported = true;
      return park(...args);
    });
    const result = await dst.f.inject({ method: 'POST', url: '/v1/pool', headers: as(dst.owner), payload: { token: '5:made-up' } });
    expect(result.statusCode, result.body).toBe(409);
    expect(rechecks).toEqual([true]);
    expect(pool.list()).toEqual([]);
    expect([...dst.secrets.map.keys()].filter(ref => ref.startsWith('telegram/bot/'))).toEqual([]);
    expect(dst.store.findAgentUsingAccount('kitchenbot')).toBeDefined();
  });

  // Issue #19: the agent row comes after the import has looked at the image;
  // GET /v1/moves/:id answers for the move from the request's first moment.
  it('a move id on the restore is answered for before the agent row exists, then as landed or failed', async () => {
    const file = await fileOf();
    const dst = await makeWorld('owner-b');
    let release!: () => void;
    let reached!: () => void;
    const atImage = new Promise<void>((r) => { reached = r; });
    const gate = new Promise<void>((r) => { release = r; });
    const info = dst.provider.currentImageInfo.bind(dst.provider);
    dst.provider.currentImageInfo = async (image?: string) => { reached(); await gate; return info(image); };
    const move = (id: string, owner = 'owner-b') =>
      dst.f.inject({ method: 'GET', url: `/v1/moves/${id}`, headers: as(owner) }).then((r) => r.json().state);
    const posting = dst.f.inject({ method: 'POST', url: '/v1/agents/restore', headers: { ...octet('owner-b'), 'x-hatchabot-move': 'move-test-0001' }, payload: file });
    await atImage;
    // No row yet: the list is empty, but the move is known and still going.
    const list = (await dst.f.inject({ method: 'GET', url: '/v1/agents', headers: as('owner-b') })).json() as Array<{ slug: string }>;
    expect(list.some((a) => a.slug === 'kitchen')).toBe(false);
    expect(await move('move-test-0001')).toBe('running');
    // Someone else's token, or an id never sent: unknown.
    expect(await move('move-test-0001', 'owner-c')).toBe('unknown');
    expect(await move('move-test-9999')).toBe('unknown');
    release();
    expect((await posting).statusCode).toBe(201);
    expect(await move('move-test-0001')).toBe('landed');
    // The same file again is refused (the agent lives here now): that move failed.
    const again = await dst.f.inject({ method: 'POST', url: '/v1/agents/restore', headers: { ...octet('owner-b'), 'x-hatchabot-move': 'move-test-0002' }, payload: file });
    expect(again.statusCode).toBe(400);
    expect(await move('move-test-0002')).toBe('failed');
  });

  /**
   * Holds each request's image look, in the order they reach it, until the
   * test lets it go: two imports caught between their check of the slug and
   * their row.
   */
  function heldImageLooks(dst: World, n: number) {
    const looks = Array.from({ length: n }, () => {
      let reached!: () => void;
      let release!: () => void;
      return { reached: new Promise<void>((r) => { reached = r; }), arrive: () => reached(), gate: new Promise<void>((r) => { release = r; }), release: () => release() };
    });
    const info = dst.provider.currentImageInfo.bind(dst.provider);
    let seen = 0;
    dst.provider.currentImageInfo = async (image?: string) => {
      const look = looks[seen++];
      if (look) { look.arrive(); await look.gate; }
      return info(image);
    };
    return looks;
  }

  /** The first provision of an import here fails once its row is made, so it is undone. */
  function firstProvisionFails(dst: World) {
    const provision = dst.provider.provision.bind(dst.provider);
    let provisions = 0;
    dst.provider.provision = async (spec) => { if (provisions++ === 0) throw new Error('made-up provisioning failure'); return provision(spec); };
  }

  it.each([
    { winner: 'first', refusalFirst: false },
    { winner: 'repeat', refusalFirst: false },
    { winner: 'repeat', refusalFirst: true },
  ])('migrateAgent follows the receipt when the $winner restore lands (refusal delivered before landing: $refusalFirst)', async ({ winner, refusalFirst }) => {
    const src = await makeWorld();
    const dst = await makeWorld('owner-b');
    const id = await seedRunningAgent(src);
    const ref = src.store.getAgent(id)!.runtimeRef!;
    const restart = vi.spyOn(src.provider, 'start');
    const peer = { id: 'peer', name: 'Family box', url: 'http://peer.invalid', secretRef: 'peer/box' };
    await src.secrets.put(peer.secretRef, 'fixture-peer');
    const [firstLook, repeatLook] = heldImageLooks(dst, 2);
    if (refusalFirst) firstProvisionFails(dst);
    const polls: string[] = [];
    let landing: Promise<number> | undefined;
    let refusal = '';
    const peerFetch: PeerFetch = async (url, init) => {
      const path = new URL(url).pathname;
      if (path.endsWith('/preflight')) return Response.json({ ok: true, reasons: [] });
      if (path.endsWith('/restore')) {
        const headers = { ...octet(dst.owner), 'x-hatchabot-move': init!.headers!['x-hatchabot-move']! };
        const post = () => dst.f.inject({ method: 'POST', url: path, headers, payload: Buffer.from(init!.body as Uint8Array) });
        const first = post();
        await firstLook!.reached;
        const repeat = post();
        await repeatLook!.reached;
        const [wins, loses] = winner === 'first' ? [first, repeat] : [repeat, first];
        const [winLook, loseLook] = winner === 'first' ? [firstLook!, repeatLook!] : [repeatLook!, firstLook!];
        landing = wins.then(r => r.statusCode);
        if (!refusalFirst) {
          winLook.release();
          await landing;
        }
        loseLook.release();
        const refused = await loses;
        refusal = refused.json().error;
        return new Response(refused.body, { status: refused.statusCode });
      }
      if (path.startsWith('/v1/moves/')) {
        const r = await dst.f.inject({ url: path, headers: as(dst.owner) });
        polls.push(r.json().state);
        if (r.json().state === 'running') {
          repeatLook!.release();
          await landing;
        }
        return new Response(r.body, { status: r.statusCode });
      }
      throw new Error(`Unexpected request ${path}`);
    };
    try {
      const deps = { ...src, operations: quietOperations(src.store), opsDoor: NO_OPS_DOOR, afterStart: () => {}, peerFetch, sleep: async () => {} };
      await expect(migrateAgent(deps, id, peer)).rejects.toThrow(/answered 400.*DID arrive/);
      expect(refusal).toContain(refusalFirst ? 'rolled back' : 'already lives here');
      expect(polls).toEqual(refusalFirst ? ['unknown', 'running', 'landed'] : ['unknown', 'landed']);
      expect(await landing).toBe(201);
      expect(restart).not.toHaveBeenCalled();
      expect(await src.provider.status(ref)).toMatchObject({ phase: 'stopped' });
      expect(src.store.getAgent(id)?.migratedTo).toContain(peer.name);
      expect(dst.store.listAllActiveAgents().map(a => a.state)).toEqual(['RUNNING']);
    } finally {
      firstLook!.release();
      repeatLook!.release();
      await landing;
      await src.f.close();
      await dst.f.close();
    }
  });

  // HB-1775, the review's sequence through the routes: a proxy resends the
  // restore while the first request is slow at its image look. HB-1784: the
  // first request's row takes the slug from the resent import's tombstone.
  it("a resent restore whose import made its row first and was undone is not the move's answer while the first request is on its way; the first request's row takes the slug from its tombstone, and its landing answers", async () => {
    const file = await fileOf();
    const dst = await makeWorld('owner-b');
    // The first request's image look waits; the resent one's does not.
    const [firstLook] = heldImageLooks(dst, 1);
    // The resent request's import fails once its row is made, and is undone.
    firstProvisionFails(dst);
    const headers = { ...octet('owner-b'), 'x-hatchabot-move': 'move-test-0003' };
    const move = () => dst.f.inject({ method: 'GET', url: '/v1/moves/move-test-0003', headers: as('owner-b') }).then((r) => r.json().state);
    const posting = dst.f.inject({ method: 'POST', url: '/v1/agents/restore', headers, payload: file });
    await firstLook!.reached;
    const resent = await dst.f.inject({ method: 'POST', url: '/v1/agents/restore', headers, payload: file });
    expect(resent.statusCode).toBe(400);
    // Its import was the one the receipt named, and it is undone, its row gone.
    const theResents = dst.store.getOperation(resent.json().operation)!;
    expect(dst.store.moveReceipts.getMoveReceipt('move-test-0003')?.opId).toBe(theResents.id);
    expect(theResents.status).toBe('rolled_back');
    expect(dst.store.getAgent(theResents.agentId!)?.state).toBe('DELETED');
    // The mover asks now: still going, since the first request may yet land.
    expect(await move()).toBe('running');
    // The first request goes on. Its check of the slug ran before the resent
    // import's tombstone was there; its row looks again and takes the slug
    // (HB-1784), and it lands.
    firstLook!.release();
    const first = await posting;
    expect(first.statusCode).toBe(201);
    expect(dst.store.listAllActiveAgents().filter((a) => a.slug === 'kitchen')).toEqual([expect.objectContaining({ id: first.json().id, state: 'RUNNING' })]);
    expect(await move()).toBe('landed');
    expect(dst.store.moveReceipts.getMoveReceipt('move-test-0003')).toMatchObject({ opId: first.json().operation, outcome: 'landed' });
  });

  // HB-1784: the slug is looked at again where the row is written.
  it("two overlapping restores of one file: the one that reaches its row second is told the agent already lives here (400), never the generic 500, and the move is answered by the one that landed", async () => {
    const file = await fileOf();
    const dst = await makeWorld('owner-b');
    const imports = () => dst.store.rawDb().prepare("SELECT id FROM operations WHERE kind = 'import' ORDER BY id").pluck().all();
    const before = imports();
    const [firstLook] = heldImageLooks(dst, 1);
    const headers = { ...octet('owner-b'), 'x-hatchabot-move': 'move-test-0005' };
    const posting = dst.f.inject({ method: 'POST', url: '/v1/agents/restore', headers, payload: file });
    // The first is past its check of the slug, waiting at its image look; the resent one lands meanwhile.
    await firstLook!.reached;
    const resent = await dst.f.inject({ method: 'POST', url: '/v1/agents/restore', headers, payload: file });
    expect(resent.statusCode).toBe(201);
    firstLook!.release();
    const first = await posting;
    expect(first.statusCode).toBe(400);
    expect(first.json()).toEqual({ error: 'An agent with slug "kitchen" already lives here.' });
    // Nothing of it was made: one agent of the slug, and no operation of its own.
    expect(dst.store.listAllActiveAgents().filter((a) => a.slug === 'kitchen')).toEqual([expect.objectContaining({ id: resent.json().id, state: 'RUNNING' })]);
    expect(imports()).toEqual([...before, resent.json().operation].sort());
    expect(dst.store.moveReceipts.getMoveReceipt('move-test-0005')).toMatchObject({ opId: resent.json().operation, outcome: 'landed' });
    const state = (await dst.f.inject({ method: 'GET', url: '/v1/moves/move-test-0005', headers: as('owner-b') })).json().state;
    expect(state).toBe('landed');
  });

  it('two owners can restore the same slug with distinct bots', async () => {
    const dst = await makeWorld('owner-b');
    dst.store.insertHost({ id: 'host-c', ownerId: 'owner-c', kind: 'local', provider: 'mock', name: 'Family box', settings: {}, createdAt: 'now' });
    dst.store.setAIProfileShared('p1', true);
    for (const [owner, bot] of [['owner-b', 'kitchenbot'], ['owner-c', 'gardenbot']] as const) {
      const file = await fileOf({ accountId: bot });
      const r = await dst.f.inject({ method: 'POST', url: '/v1/agents/restore', headers: octet(owner), payload: file });
      expect(r.statusCode, r.body).toBe(201);
      expect(dst.store.getAgent(r.json().id)).toMatchObject({ ownerId: owner, slug: 'kitchen', state: 'RUNNING' });
      expect(dst.store.getChannelForAgent(r.json().id)?.accountId).toBe(bot);
    }
  });

  it('overlapping restores of distinct slugs with the same bot name the channel in the rollback response', async () => {
    const kitchen = await fileOf();
    const garden = await fileOf({ slug: 'garden' });
    const dst = await makeWorld('owner-b');
    const [look] = heldImageLooks(dst, 1);
    const post = (payload: Buffer) => dst.f.inject({ method: 'POST', url: '/v1/agents/restore', headers: octet(dst.owner), payload });
    const pending = post(kitchen);
    await look!.reached;
    const winner = await post(garden);
    look!.release();
    const loser = await pending;
    expect(winner.statusCode).toBe(201);
    expect(loser.statusCode).toBe(400);
    expect(loser.json().error).toBe('Import failed and was rolled back — fix the cause and import again. (channel telegram:kitchenbot is already attached to an agent)');
  });

  it.each([
    ['', '', 'Send the .hatchabot file'],
    ['?hostId=missing', 'file', 'No host available'],
    ['?aiProfileId=missing', 'file', 'Unknown AI profile'],
  ])('a restore refused before its row records the move (%s, %s)', async (query, body, why) => {
    const dst = await makeWorld('owner-b');
    const move = 'move-admission-refused';
    const r = await dst.f.inject({ method: 'POST', url: '/v1/agents/restore' + query,
      headers: { ...octet(dst.owner), 'x-hatchabot-move': move }, payload: Buffer.from(body) });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toContain(why);
    expect(dst.store.moveReceipts.getMoveReceipt(move)).toMatchObject({ opId: null, outcome: 'failed' });
  });

  it('a rejected background runner records failure for a fresh move before its callback starts', async () => {
    const file = await fileOf();
    const dst = await makeWorld('owner-b');
    const move = 'move-fresh-runner';
    vi.spyOn(operations, 'runInBackground').mockRejectedValueOnce(new Error('fixture runner refused admission'));
    const r = await dst.f.inject({ method: 'POST', url: '/v1/agents/restore?async=1',
      headers: { ...octet(dst.owner), 'x-hatchabot-move': move }, payload: file });
    expect(r.statusCode).toBe(500);
    expect(dst.store.moveReceipts.getMoveReceipt(move)).toMatchObject({ opId: null, outcome: 'failed' });
    expect((await dst.f.inject({ url: `/v1/moves/${move}`, headers: as(dst.owner) })).json().state).toBe('failed');
  });

  it('a refused restore waits for its busy finalization before answering', async () => {
    const dst = await makeWorld('owner-b');
    const id = 'move-busy-refusal';
    const finish = vi.spyOn(dst.store.moveReceipts, 'finishMoveLease').mockImplementationOnce(() => {
      throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
    });
    const refusal = await dst.f.inject({ method: 'POST', url: '/v1/agents/restore?hostId=missing',
      headers: { ...octet(dst.owner), 'x-hatchabot-move': id }, payload: Buffer.from('invalid') });
    expect(refusal.statusCode).toBe(400);
    expect((await dst.f.inject({ url: '/v1/moves/' + id, headers: as(dst.owner) })).json().state).toBe('failed');
    expect(finish).toHaveBeenCalledTimes(2);
  });

  it('a transient attach failure rolls back and answers failed on the same boot', async () => {
    const file = await fileOf();
    const dst = await makeWorld('owner-b');
    const move = 'move-attach-busy';
    const receipts = dst.store.moveReceipts;
    const link = receipts.linkMoveOperation.bind(receipts);
    let linkedWithAgent = false;
    vi.spyOn(receipts, 'linkMoveOperation').mockImplementation((lease, opId) => {
      linkedWithAgent = dst.store.rawDb().inTransaction && !!dst.store.getOperation(opId)?.agentId;
      return link(lease, opId);
    });
    vi.spyOn(dst.store.moveReceipts, 'attachMoveOperation').mockImplementationOnce(() => {
      throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
    });
    const r = await dst.f.inject({ method: 'POST', url: '/v1/agents/restore',
      headers: { ...octet(dst.owner), 'x-hatchabot-move': move }, payload: file });
    expect(r.statusCode).toBe(400);
    const op = dst.store.getOperation(r.json().operation)!;
    expect(linkedWithAgent).toBe(true);
    expect(op.status).toBe('rolled_back');
    expect(dst.store.getAgent(op.agentId!)?.state).toBe('DELETED');
    expect((await dst.f.inject({ url: `/v1/moves/${move}`, headers: as(dst.owner) })).json().state).toBe('failed');
  });

  it('a rejected background runner releases the repeat before its callback starts', async () => {
    const file = await fileOf();
    const dst = await makeWorld('owner-b');
    const move = 'move-test-runner';
    const headers = { ...octet(dst.owner), 'x-hatchabot-move': move };
    firstProvisionFails(dst);
    const first = await dst.f.inject({ method: 'POST', url: '/v1/agents/restore', headers, payload: file });
    expect(first.statusCode).toBe(400);
    const runner = vi.spyOn(operations, 'runInBackground').mockRejectedValueOnce(new Error('fixture runner refused admission'));
    const repeat = await dst.f.inject({ method: 'POST', url: '/v1/agents/restore?async=1', headers, payload: file });
    expect(runner).toHaveBeenCalledOnce();
    expect(repeat.statusCode).toBe(500);
    expect((await dst.f.inject({ url: `/v1/moves/${move}`, headers: as(dst.owner) })).json().state).toBe('failed');
  });

  it('releasing a tombstone created during the image wait rolls back when the agent insert fails', async () => {
    const file = await fileOf();
    const dst = await makeWorld('owner-b');
    const [look] = heldImageLooks(dst, 1);
    const pending = dst.f.inject({ method: 'POST', url: '/v1/agents/restore', headers: octet(dst.owner), payload: file });
    await look!.reached;
    const old = await seedRunningAgent(dst, { accountId: 'gardenbot' });
    dst.store.setAgentState(old, 'DELETING');
    dst.store.setAgentState(old, 'DELETED');
    const insert = vi.spyOn(dst.store, 'insertAgentOnSource').mockImplementationOnce(() => { throw new Error('fixture insert refused'); });
    look!.release();
    expect((await pending).statusCode).toBe(500);
    expect(insert).toHaveBeenCalledOnce();
    expect(dst.store.getAgent(old)).toMatchObject({ slug: 'kitchen', state: 'DELETED' });
  });

  // HB-1786, the review's example through the routes: the first request's
  // import is undone while the resent one is on its way.
  it("the first restore's import is undone while a resent one waits before its row: the resent one takes the slug from the tombstone, attaches over the undone import and lands; the mover is told running, then landed", async () => {
    const file = await fileOf();
    const dst = await makeWorld('owner-b');
    const [firstLook, resentLook] = heldImageLooks(dst, 2);
    // The first request's import fails once its row is made, and is undone.
    firstProvisionFails(dst);
    const headers = { ...octet('owner-b'), 'x-hatchabot-move': 'move-test-0006' };
    const move = () => dst.f.inject({ method: 'GET', url: '/v1/moves/move-test-0006', headers: as('owner-b') }).then((r) => r.json().state);
    const posting = dst.f.inject({ method: 'POST', url: '/v1/agents/restore', headers, payload: file });
    await firstLook!.reached;
    // The proxy gave up on it and resent the request: both are past their check of the slug.
    const resending = dst.f.inject({ method: 'POST', url: '/v1/agents/restore', headers, payload: file });
    await resentLook!.reached;
    firstLook!.release();
    const first = await posting;
    expect(first.statusCode).toBe(400);
    const theFirsts = dst.store.getOperation(first.json().operation)!;
    expect(theFirsts.status).toBe('rolled_back');
    expect(dst.store.getAgent(theFirsts.agentId!)?.state).toBe('DELETED');
    expect(dst.store.moveReceipts.getMoveReceipt('move-test-0006')).toMatchObject({ opId: theFirsts.id, outcome: 'failed' });
    // The mover asks: still going, since the resent request may yet land.
    expect(await move()).toBe('running');
    resentLook!.release();
    const resent = await resending;
    expect(resent.statusCode).toBe(201);
    expect(dst.store.moveReceipts.getMoveReceipt('move-test-0006')).toMatchObject({ opId: resent.json().operation, outcome: 'landed' });
    expect(await move()).toBe('landed');
    expect(dst.store.listAllActiveAgents().filter((a) => a.slug === 'kitchen')).toEqual([expect.objectContaining({ id: resent.json().id, state: 'RUNNING' })]);
  });

  it("a resent restore refused the attach keeps the move running while its clean-up is held", async () => {
    const kitchen = await fileOf();
    // Another file under the same move id: another agent, so both make their rows.
    const src = await makeWorld();
    await seedRunningAgent(src, { name: 'Garden', slug: 'garden', accountId: 'gardenbot' });
    const garden = (await src.f.inject({ method: 'GET', url: '/v1/agents/a1/backup?purpose=run-elsewhere', headers: as() })).rawPayload;
    const dst = await makeWorld('owner-b');
    // The first request's copy of its memory waits, its import attached, then fails.
    let reached!: () => void;
    let release!: () => void;
    const atCopy = new Promise<void>((r) => { reached = r; });
    const gate = new Promise<void>((r) => { release = r; });
    const importState = dst.provider.importState.bind(dst.provider);
    let copies = 0;
    dst.provider.importState = async (ref: string, data: Buffer) => {
      if (copies++ === 0) { reached(); await gate; throw new Error('made-up copy failure'); }
      return importState(ref, data);
    };
    // The resent request's provision fails, and its runtime cannot be removed at once.
    const provision = dst.provider.provision.bind(dst.provider);
    let provisions = 0;
    dst.provider.provision = async (spec) => { if (provisions++ === 1) throw new Error('made-up provisioning failure'); return provision(spec); };
    const destroy = dst.provider.destroy.bind(dst.provider);
    let destroys = 0;
    dst.provider.destroy = async (ref, o) => { if (destroys++ === 0) throw new Error('made-up unreachable machine'); return destroy(ref, o); };
    const headers = { ...octet('owner-b'), 'x-hatchabot-move': 'move-test-0007' };
    const move = () => dst.f.inject({ method: 'GET', url: '/v1/moves/move-test-0007', headers: as('owner-b') }).then((r) => r.json().state);
    const posting = dst.f.inject({ method: 'POST', url: '/v1/agents/restore', headers, payload: kitchen });
    await atCopy;
    const resent = await dst.f.inject({ method: 'POST', url: '/v1/agents/restore', headers, payload: garden });
    expect(resent.statusCode).toBe(503);
    expect(dst.store.getOperation(resent.json().operation)?.status).toBe('held');
    // The first request's import is the one attached; the resent one wrote nothing.
    const receipt = dst.store.moveReceipts.getMoveReceipt('move-test-0007')!;
    expect(receipt.opId).not.toBe(resent.json().operation);
    expect(receipt.outcome).toBeNull();
    release();
    const first = await posting;
    expect(first.statusCode).toBe(400);
    expect(dst.store.moveReceipts.getMoveReceipt('move-test-0007')?.opId).toBe(first.json().operation);
    // Its import is undone. The move still owes the other import's clean-up.
    expect(await move()).toBe('running');
  });

  // HB-1775 review 1: the import's arguments are worked out as it is called;
  // one that throws there still ends the move's receipt.
  it("a restore whose import throws as it is called (its machine has no provider here) writes failed and lets go of the move's id: a resent request's undone import then answers failed", async () => {
    const file = await fileOf();
    const dst = await makeWorld('owner-b');
    dst.store.insertHost({ id: 'h-gone', ownerId: 'owner-b', kind: 'cloud', provider: 'not-registered', name: 'Old Runner', settings: {}, createdAt: 'now' });
    const headers = { ...octet('owner-b'), 'x-hatchabot-move': 'move-test-0004' };
    const move = () => dst.f.inject({ method: 'GET', url: '/v1/moves/move-test-0004', headers: as('owner-b') }).then((r) => r.json().state);
    const first = await dst.f.inject({ method: 'POST', url: '/v1/agents/restore?hostId=h-gone', headers, payload: file });
    expect(first.statusCode).toBe(500);
    // Nothing was made, and the receipt says so.
    expect(dst.store.moveReceipts.getMoveReceipt('move-test-0004')).toMatchObject({ opId: null, outcome: 'failed' });
    // The retry arrives before the mover has polled for a definitive failure.
    // A resent request that reaches an import (here onto this machine) makes its row, fails and is undone: nothing else is on its way.
    const provision = dst.provider.provision.bind(dst.provider);
    let provisions = 0;
    dst.provider.provision = async (spec) => { if (provisions++ === 0) throw new Error('made-up provisioning failure'); return provision(spec); };
    const resent = await dst.f.inject({ method: 'POST', url: '/v1/agents/restore', headers, payload: file });
    expect(resent.statusCode).toBe(400);
    expect(dst.store.moveReceipts.getMoveReceipt('move-test-0004')?.opId).toBe(resent.json().operation);
    expect(await move()).toBe('failed');
  });

  // HB-1784 across two processes on one data folder: the row's own look at
  // the slug takes the write lock first.
  it("the slug's look in the row's own transaction holds the write lock: another process's agent of the slug cannot come between that look and the row", async () => {
    const file = await fileOf();
    const dir = mkdtempSync(join(tmpdir(), 'hb-import-slug-'));
    const path = join(dir, 'store.sqlite');
    // The machine of a world, and its database a file two processes open.
    const dst = await makeWorld('owner-b');
    const store = new Store(new Database(path));
    store.insertHost({ id: 'h1', ownerId: 'owner-b', kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
    store.insertAIProfile({ id: 'p1', ownerId: 'owner-b', name: 'Claude', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' });
    const other = new Store(new Database(path));
    other.rawDb().pragma('busy_timeout = 0');
    onTestFinished(() => {
      for (const s of [store, other]) if (s.rawDb().open) s.rawDb().close();
      rmSync(dir, { recursive: true, force: true });
    });
    // Just after the row's look at the slug (the one in its transaction), the other process writes an agent of it.
    const db = store.rawDb();
    const prepare = db.prepare.bind(db);
    let wrote: unknown = 'not tried';
    vi.spyOn(db, 'prepare').mockImplementation((sql) => {
      const statement = prepare(sql);
      if (sql.includes("FROM agents WHERE state != 'DELETED'")) {
        const all = statement.all.bind(statement) as (...args: unknown[]) => unknown;
        vi.spyOn(statement, 'all').mockImplementation(((...args: unknown[]) => {
          const rows = all(...args);
          if (db.inTransaction && wrote === 'not tried') {
            try {
              other.insertAgent({ id: 'agent-other-process', ownerId: 'owner-b', name: 'Kitchen', slug: 'kitchen', state: 'RUNNING',
                aiProfileId: 'p1', hostId: 'h1', persona: 'helps cook', sharedMemory: true, createdAt: 'now', updatedAt: 'now' });
              wrote = 'written';
            } catch (err) { wrote = err; }
          }
          return rows;
        }) as never);
      }
      return statement;
    });
    const deps = { store, operations: quietOperations(store), opsDoor: NO_OPS_DOOR, secrets: dst.secrets, provider: dst.provider, channel: dst.channel, sleep: async () => {} };
    const agent = await importAgent(deps, file, { afterStart: () => {}, ownerId: 'owner-b' });
    // The other process waited for the lock (here refused at once): the import's row is the agent of the slug.
    expect(wrote).toMatchObject({ code: expect.stringMatching(/^SQLITE_BUSY/) });
    expect(agent).toMatchObject({ slug: 'kitchen', state: 'RUNNING' });
    expect(other.listAllActiveAgents().map((a) => a.id)).toEqual([agent.id]);
  });

  it('masks the recipe diagnostic in the complete import refusal', async () => {
    const manifest = JSON.parse(gunzipSync(await fileOf()).toString());
    const identity = ['guest-' + 'd'.repeat(24), 'hatchabot.invalid'].join('@');
    manifest.image = { tag: 'hatchabot-runtime:garden', problem: 'missing recipe for ' + identity };
    const dst = await makeWorld('owner-b');
    const r = await dst.f.inject({ method: 'POST', url: '/v1/agents/import', headers: octet('owner-b'), payload: gzipSync(JSON.stringify(manifest)) });
    expect(r.statusCode, r.body).toBe(409);
    expect(r.json()).toMatchObject({ error: expect.stringContaining('missing recipe for <redacted>'), problem: 'missing recipe for <redacted>' });
    expect(r.body).not.toContain(identity);
  });

  it('the CLI asks ?async=1 on /restore, and the app imports through /import: both 202 with the operation and the new agent', async () => {
    const file = await fileOf();
    for (const url of ['/v1/agents/restore?async=1', '/v1/agents/import']) {
      const dst = await makeWorld('owner-b');
      const r = await dst.f.inject({ method: 'POST', url, headers: octet('owner-b'), payload: file });
      expect(r.statusCode, url).toBe(202);
      expect(r.json().operation).toMatchObject({ kind: 'import', title: 'Importing' });
      expect(r.json().agent).toMatchObject({ slug: 'kitchen' });
      const opId = r.json().operation.id;
      const op = async () => (await dst.f.inject({ method: 'GET', url: `/v1/operations/${opId}`, headers: as('owner-b') })).json();
      await vi.waitFor(async () => expect((await op()).status).toBe('succeeded'));
      expect(dst.store.getAgent(r.json().agent.id)!.state).toBe('RUNNING');
    }
  });

  it("a file's own refusals come before anything is made — a bot token Telegram rejects leaves no record behind", async () => {
    const src = await makeWorld();
    await seedRunningAgent(src, { name: 'Test Agent' });
    const { data } = await exportAgent({ afterStart: () => {}, opsDoor: NO_OPS_DOOR, store: src.store, secrets: src.secrets, provider: src.provider, channel: src.channel }, 'a1', { purpose: 'run-elsewhere' });
    const dst = await makeWorld('owner-b');
    const deps = { store: dst.store, operations: quietOperations(dst.store), opsDoor: NO_OPS_DOOR, secrets: dst.secrets, provider: dst.provider, channel: dst.channel, sleep: async () => {} };
    let begun = false;
    await expect(importAgent(deps, data, { afterStart: () => {}, ownerId: 'owner-b', verifyToken: async () => { throw new Error('401'); }, onOperation: () => { begun = true; } }))
      .rejects.toThrow(/Telegram rejected the bot token/);
    // Before v2.156.0 the row and its operation were made first, then rolled back.
    expect(begun).toBe(false);
    expect(dst.store.listOperations(dst.store.listAgents('owner-b').map((a) => a.id))).toEqual([]);
    expect(dst.store.listAllActiveAgents().filter((a) => a.ownerId === 'owner-b')).toEqual([]);
  });
});

describe('a snapshot restore', () => {
  it('202 with the operation; the files restored and the undo snapshot come with the outcome', async () => {
    const w = await makeWorld();
    const id = await seedRunningAgent(w, { name: 'Test Agent' });
    w.provider.execResponses.set('sh', { code: 0, stdout: 'soul text', stderr: '' });
    const snap = (await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/snapshots`, headers: as(), payload: { label: 'before the trip' } })).json();
    const r = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/snapshots/${snap.id}/restore`, headers: as(), payload: {} });
    expect(r.statusCode).toBe(202);
    expect(r.json().operation).toMatchObject({ kind: 'restore-snapshot', title: 'Restoring its files from "before the trip"' });
    const opId = r.json().operation.id;
    await vi.waitFor(async () => expect((await opOf(w, opId)).status).toBe('succeeded'));
    const done = await opOf(w, opId);
    expect(done.result.safetySnapshotId).toEqual(expect.any(String));
    expect(Array.isArray(done.result.restored)).toBe(true);
    // A stopped agent is refused synchronously, as before.
    await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/stop`, headers: as() });
    const refused = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/snapshots/${snap.id}/restore`, headers: as(), payload: {} });
    expect(refused.statusCode).toBe(409);
  });
});

describe('Activity: one row per operation', () => {
  it("a move is one row that opens to its steps; its step lines are not rows of their own, and stay in the agent's own timeline", async () => {
    const w = await makeWorld();
    const id = await seedRunningAgent(w, { name: 'Test Agent' });
    w.store.insertHost({ id: 'h2', ownerId: w.owner, kind: 'cloud', provider: 'mock2', name: 'Test Runner', settings: {}, createdAt: 'now' });
    w.providers.set('mock2', new MockProvider());
    w.store.recordEvent(id, 'member.admitted', { who: 'before the move' });
    await new Promise((r) => setTimeout(r, 5));
    const r = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/move-host`, headers: as(), payload: { hostId: 'h2' } });
    const opId = r.json().operation.id;
    await vi.waitFor(async () => expect((await opOf(w, opId)).status).toBe('succeeded'));
    const feed = (await w.f.inject({ method: 'GET', url: '/v1/events?limit=40', headers: as() })).json() as Array<Record<string, any>>;
    const opRows = feed.filter((e) => e.op?.id === opId);
    expect(opRows).toHaveLength(1);
    expect(opRows[0]).toMatchObject({ agentId: id, agentName: 'Test Agent', event: 'op.done', op: { status: 'succeeded', summary: 'Moved to Test Runner' } });
    expect(opRows[0]!.label).toMatch(/^Moved to Test Runner · \d+ s$/);
    expect(opRows[0]!.op.steps.map((s: { label: string }) => s.label)).toEqual(expect.arrayContaining(['its memory copied in (step 5 of 10)', 'Moved to Test Runner.']));
    // No row per step, and none for what the move itself logged (agent.moved…).
    expect(feed.filter((e) => String(e.event).startsWith('op.') && !e.op)).toEqual([]);
    expect(feed.some((e) => e.event === 'agent.moved')).toBe(false);
    // What happened before it is still there.
    expect(feed.some((e) => e.event === 'member.admitted')).toBe(true);
    // The agent's own timeline (the Setup log) keeps every step.
    const own = (await w.f.inject({ method: 'GET', url: `/v1/events?agentId=${id}&limit=100`, headers: as() })).json() as Array<{ event: string }>;
    expect(own.filter((e) => e.event === 'op.step')).toHaveLength(10);
  });

  it('a held operation reads as waiting; another owner sharing the agent sees what, not where or why', async () => {
    const w = await makeWorld();
    const id = await seedRunningAgent(w, { name: 'Test Agent', members: [{ userId: 'user-member', displayName: 'Test Member' }] });
    const op = beginOperation(quietOperations(w.store), 'move-host', id, { toName: 'Test Runner' });
    op.step('checked');
    op.hold('The move to Test Runner was interrupted.', { actions: [{ action: 'put-back', label: 'Put it back' }] });
    const mine = (await w.f.inject({ method: 'GET', url: '/v1/events', headers: as() })).json() as Array<Record<string, any>>;
    expect(mine.find((e) => e.op?.id === op.id)).toMatchObject({ event: 'op.held', op: { summary: 'Move to Test Runner is waiting for your choice', outcome: 'The move to Test Runner was interrupted.' } });
  });
});

describe('the words', () => {
  it('titles and summaries by kind and status; spans as people say them', () => {
    expect(operationTitles('move-host', { toName: 'Test Runner' })).toEqual({ what: 'Move to Test Runner', doing: 'Moving to Test Runner', done: 'Moved to Test Runner' });
    expect(operationSummary('restore-backup', 'failed', { date: '2026-10-01' })).toBe('Restore from the 2026-10-01 backup failed');
    expect(operationSummary('import', 'rolled_back', {})).toBe('Import undone');
    // A clone and a new child are made as imports (copies.ts), and are not called one (HB-1297).
    expect(operationTitles('import', { template: true, cloneOf: 'Kitchen' })).toEqual({ what: 'Clone of Kitchen', doing: 'Cloning Kitchen', done: 'Cloned Kitchen' });
    expect(operationSummary('import', 'interrupted', { template: true, cloneOf: 'Kitchen' })).toBe('Clone of Kitchen was interrupted by a restart');
    expect(operationTitles('import', { template: true, childOf: 'Kitchen' })).toEqual({ what: 'New child of Kitchen', doing: 'Making a child of Kitchen', done: 'Made a child of Kitchen' });
    expect(operationSummary('import', 'rolled_back', { template: true, childOf: 'Kitchen' })).toBe('New child of Kitchen undone');
    expect(operationTitles('import', { template: true, shareId: 'made-up-share' })).toEqual({ what: 'Import', doing: 'Importing', done: 'Imported' });
    expect(spanWords(4_000)).toBe('4 s');
    expect(spanWords(185_000)).toBe('3 min');
    expect(spanWords(2 * 3600_000 + 5 * 60_000)).toBe('2 h 5 min');
  });

  it('runInBackground: a refusal thrown before the operation begins rejects; one begun answers started', async () => {
    const w = await makeWorld();
    await expect(runInBackground(quietOperations(w.store), async () => { throw new Error('refused'); })).rejects.toThrow('refused');
    let release!: () => void;
    const bg = await runInBackground(quietOperations(w.store), async (onOp) => {
      const op = beginOperation(quietOperations(w.store), 'import', null, {});
      onOp(op.id);
      await new Promise<void>((r) => { release = r; });
      op.done('Imported.');
      return 'value';
    });
    expect(bg.started).toBe(true);
    release();
    if (bg.started) expect(await bg.done).toBe('value');
  });

  it("the Hatchabot agent's tools follow an operation to its end (followOperation)", async () => {
    const seen: string[] = [];
    const answers = [
      { id: 'op_t', status: 'running', stepN: 2, steps: 4, stepLabel: 'a copy of how it was saved to disk', title: 'Restoring from the 2026-10-01 backup' },
      { id: 'op_t', status: 'succeeded', outcome: 'Restored from the 2026-10-01 backup.' },
    ];
    const said = await followOperation({ operation: { id: 'op_t', status: 'running' } }, async (p) => { seen.push(p); return answers.shift(); }, { sleep: async () => {} });
    expect(said).toBe('Restored from the 2026-10-01 backup.');
    expect(seen).toEqual(['/v1/operations/op_t', '/v1/operations/op_t']);
    // An old synchronous answer is not followed.
    expect(await followOperation({ restored: ['MEMORY.md'] }, async () => { throw new Error('no'); })).toBeUndefined();
  });
});

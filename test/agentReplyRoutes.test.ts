import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import * as lifecycle from '../src/api/agents/lifecycleRoutes.js';
import { currentBootId } from '../src/orchestrator/coordination/operations.js';
import { futureAgentField, markAgentRows } from './helpers/markedAgentRows.js';
import { as, makeWorld, OWNER, seedRunningAgent } from './support/world.js';

// The other account, roster, creation and backup cases live in agentView.test.ts.
// Here each other route must succeed with a marked Agent and serialize only its allowed fields.
async function world() {
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('This fixture has no network'); }));
  const registered = vi.spyOn(lifecycle, 'registerLifecycleRoutes');
  const w = await makeWorld();
  const ctx = registered.mock.calls[0]![1];
  registered.mockRestore();
  onTestFinished(async () => { w.routes?.stop(); await w.f.close(); });
  markAgentRows(w.store);
  vi.spyOn(ctx.lifecycle.queue, 'kickProvision').mockImplementation(() => {});
  await seedRunningAgent(w);
  const row = () => w.store.getAgent('a1')!;
  const ask = async (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object, status = 200) => {
    const headers = Buffer.isBuffer(payload) ? { ...as(), 'content-type': 'application/octet-stream' } : as();
    const res = await w.f.inject({ method, url, payload, headers });
    expect(res.statusCode, url + ' ' + res.body).toBe(status);
    expect(res.body, url).not.toMatch(futureAgentField);
    const body = res.json();
    expect(body.agent ?? body, url).toMatchObject({ id: 'a1', hasParamFiles: false });
    return body;
  };
  return { ...w, ctx, row, ask };
}
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('projects edits, environment and data source changes, including removal', async () => {
  const w = await world();
  await w.ask('PATCH', '/v1/agents/a1', { persona: 'Keeps a diary' });
  const env = await w.ask('POST', '/v1/agents/a1/env', { name: 'GARDEN_STYLE', value: 'plain' });
  await w.ask('DELETE', '/v1/agents/a1/env/' + env.envVars[0].id);
  const folder = mkdtempSync(join(tmpdir(), 'garden-'));
  try {
    const added = await w.ask('POST', '/v1/agents/a1/data-sources', { kind: 'folder', access: 'ro', path: folder });
    const url = '/v1/agents/a1/data-sources/' + added.dataSources[0].id;
    await w.ask('PATCH', url, { access: 'rw' });
    await w.ask('DELETE', url);
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

it('projects agent lifecycle replies, including the tombstone', async () => {
  const w = await world();
  await w.ask('POST', '/v1/agents/a1/hibernate');
  await w.ask('POST', '/v1/agents/a1/wake');
  await w.ask('POST', '/v1/agents/a1/stop');
  await w.ask('POST', '/v1/agents/a1/start');
  await w.ask('POST', '/v1/agents/a1/archive');
  vi.mocked(w.ctx.lifecycle.queue.kickProvision).mockClear();
  await w.ask('POST', '/v1/agents/a1/restore', {}, 202);
  // Its setup queued on disk with its state, web-only if no bot is free (HB-1698).
  expect(w.ctx.lifecycle.queue.kickProvision).toHaveBeenCalledWith('a1', { queuedOperationId: expect.stringMatching(/^op_/) });
  expect(w.store.getAgent('a1')?.webOnlyIfNoBot).toBe(true);
  // Settled as the queue's run of it, which this fixture stands in for, would.
  const queued = vi.mocked(w.ctx.lifecycle.queue.kickProvision).mock.calls[0]![1]!.queuedOperationId!;
  w.store.updateOperation(queued, { status: 'succeeded', outcome: 'Set up and running.', recovery: null, finishedAt: new Date().toISOString() });
  await w.ask('POST', '/v1/agents/a1/provision', {}, 202);
  await w.ask('DELETE', '/v1/agents/a1');
});

it('projects a stopped agent that Start accepts for a rebuild', async () => {
  const w = await world();
  await w.ask('POST', '/v1/agents/a1/stop');
  const gateway = w.store.ensureGatewayAccess('a1');
  w.store.setRebuildOnStart('a1', 'now');
  const reply = await w.ask('POST', '/v1/agents/a1/start', {}, 202);
  expect(reply.rebuilding).toBe(true);
  expect(reply).not.toHaveProperty('gatewayToken');
  expect(JSON.stringify(reply)).not.toContain(gateway.token);
});

it('projects the manager row on creation and lookup without opening a management socket', async () => {
  const w = await world();
  vi.spyOn(w.ctx.hatchabotAgent, 'create').mockImplementation(async () => {
    w.store.setAgentOps('a1', true);
    return { agent: w.row() };
  });
  await w.ask('POST', '/v1/ops-agent', {}, 202);
  await w.ask('GET', '/v1/ops-agent');
});

it('projects the marked rows returned by the copy services and the destination of a move', async () => {
  const w = await world();
  const { copies, inbox, moves } = w.ctx.transfers;
  // Return the row directly from each service. A route that mixes it into the answer leaks its marker.
  vi.spyOn(copies, 'clone').mockResolvedValue({ clone: w.row(), notCopied: [], envNotCopied: [], carried: { skipped: [], files: {} } });
  vi.spyOn(copies, 'derive').mockResolvedValue(w.row());
  vi.spyOn(inbox, 'accept').mockResolvedValue({ agent: w.row(), needs: {} });
  w.store.insertShare({ id: 'share', fromOwner: 'sender', toOwner: OWNER, toEmail: 'example', agentName: 'Garden',
    blob: Buffer.from('fixture'), createdAt: 'now' });
  await w.ask('POST', '/v1/agents/a1/clone', {}, 201);
  await w.ask('POST', '/v1/agents/a1/derive', { name: 'Garden copy' }, 201);
  await w.ask('POST', '/v1/inbox/share/accept', {}, 201);
  vi.spyOn(copies, 'isTemplate').mockResolvedValueOnce(true).mockResolvedValue(false);
  vi.spyOn(copies, 'importTemplateFile').mockResolvedValue({ agent: w.row(), needs: {} });
  vi.spyOn(copies, 'importCopy').mockResolvedValue(w.row());
  const file = Buffer.from('fixture');
  await w.ask('POST', '/v1/agents/import', file, 201);
  for (const url of ['/v1/agents/import?wait=1', '/v1/agents/import', '/v1/agents/restore', '/v1/agents/restore?async=1']) {
    await w.ask('POST', url, file, 201);
  }
  w.store.insertHost({ id: 'h2', ownerId: OWNER, kind: 'cloud', provider: 'mock', name: 'Runner', settings: {}, createdAt: 'now' });
  vi.spyOn(moves, 'moveToHost').mockResolvedValue(w.row());
  for (const query of ['', '?wait=1']) await w.ask('POST', '/v1/agents/a1/move-host' + query, { hostId: 'h2' });
});

it('projects the nested agent in background and recovery replies', async () => {
  const w = await world();
  const { copies, moves } = w.ctx.transfers;
  const opId = 'fixture-operation';
  w.store.insertOperation({ id: opId, agentId: 'a1', kind: 'migrate', status: 'succeeded', params: {}, bootId: currentBootId(),
    requestedAt: 'now', updatedAt: 'now' });
  vi.spyOn(copies, 'isTemplate').mockResolvedValue(false);
  vi.spyOn(copies, 'importCopy').mockImplementation(async (_host, _file, opts) => { opts.onOperation(opId, w.row().id); return w.row(); });
  const file = Buffer.from('fixture');
  for (const url of ['/v1/agents/import', '/v1/agents/restore?async=1']) await w.ask('POST', url, file, 202);
  vi.spyOn(w.ctx.backups.snapshots, 'restore').mockReturnValue(async onOp => { onOp?.(opId); return { restored: [] }; });
  await w.ask('POST', '/v1/agents/a1/snapshots/snap/restore', {}, 202);
  vi.spyOn(w.ctx.lifecycle.operations, 'recover').mockResolvedValue(w.store.getOperation(opId)!);
  await w.ask('POST', '/v1/operations/' + opId + '/recover', { action: 'retry' });
  w.store.insertHost({ id: 'h2', ownerId: OWNER, kind: 'cloud', provider: 'mock', name: 'Runner', settings: {}, createdAt: 'now' });
  vi.spyOn(moves, 'moveToHost').mockImplementation(async (agent, _host, opts) => { opts.onOperation(opId); return agent; });
  await w.ask('POST', '/v1/agents/a1/move-host', { hostId: 'h2' }, 202);
  w.store.insertPeer({ id: 'peer', ownerId: OWNER, name: 'Other', url: 'https://example.invalid', secretRef: 'unused', createdAt: 'now' });
  vi.spyOn(moves, 'rehost').mockImplementation(async (_agent, _peer, opts) => {
    w.store.updateOperation(opId, { status: 'running', step: 'preflight-ok' });
    opts.onOperation?.(opId);
    return { movedTo: 'Other', remoteAgentId: 'garden', sourceState: 'STOPPED' };
  });
  await w.ask('POST', '/v1/agents/a1/rehost', { peerId: 'peer' }, 202);
});

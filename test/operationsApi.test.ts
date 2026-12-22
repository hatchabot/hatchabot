/**
 * The operations API (GET /v1/operations, GET /v1/operations/:id, POST
 * /v1/operations/:id/recover) and the on-disk guard: an agent whose long
 * operation was interrupted or is held for a choice refuses Start, Rebuild,
 * Archive, Move, Rehost, Delete, Wake and Retry with the operation's line.
 */
import { describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { Store } from '../src/store/store.js';
import { SCHEMA_STEPS } from '../src/store/schemaVersion.js';
import { testWorld } from './helpers/testWorld.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { beginOperation, createOperationRecorder, operationTitles, oweStart, settleOwedStart } from '../src/orchestrator/coordination/operations.js';
import { resumeOperations } from '../src/orchestrator/lifecycle/operationsResume.js';
import { moveAgentToHost } from '../src/orchestrator/transfer/moveHost.js';
import { as, makeWorld, seedRunningAgent, type World } from './support/world.js';
import { quietOperations } from './helpers/quietOperations.js';
import { NO_OPS_DOOR } from '../src/ops/opsServer.js';

const MEMBER = 'user-member';
const OTHER = 'user-other';

/** A move to Test Runner, interrupted before the flip and held: the agent is stopped on box. */
async function heldMove(w: World, id: string) {
  w.store.insertHost({ id: 'h2', ownerId: w.owner, kind: 'cloud', provider: 'mock2', name: 'Test Runner', settings: {}, createdAt: 'now' });
  w.providers.set('mock2', new MockProvider());
  const ref = w.store.getAgent(id)!.runtimeRef!;
  await w.provider.stop(ref);
  w.store.setAgentState(id, 'STOPPED');
  const op = beginOperation(quietOperations(w.store), 'move-host', id, {
    from: 'h1', to: 'h2', fromName: 'box', toName: 'Test Runner', wasRunning: true, oldRef: ref, keyBefore: null,
  });
  op.step('checked');
  op.step('stopped');
  op.hold("The move to Test Runner was interrupted, and Test Runner isn't answering.", {
    actions: [{ action: 'retry', label: 'Try again when Test Runner is back' }, { action: 'put-back', label: 'Put it back on box' }],
    recommended: 'retry',
  });
  return op.id;
}

it('upgrades marked import and app rollback excerpts and preserves newly written diagnostics', async () => {
  const db = new Database(':memory:');
  const old = new Store(db, SCHEMA_STEPS.slice(0, 142));
  const ownerId = 'user-garden';
  old.insertAgent({ id: 'garden', ownerId, slug: 'garden', name: 'Garden', state: 'RUNNING', aiProfileId: 'profile', hostId: 'local',
    persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now' });
  const cases = [
    ['import', 'rolled_back', 'Import failed and was rolled back — fix the cause and import again. (', 500, ')'],
    ['app-rollback', 'failed', 'Could not tell which release of garden is live (', 300, '), so nothing was changed. Try again.'],
    ['app-rollback', 'held', '', 500, ''],
  ] as const;
  const rows = cases.map(([kind, status, head, limit, tail]) => {
    const prefix = 'Cannot read volume on '.padEnd(limit - 10, '.');
    return { kind, status, text: head + prefix + 'guest-cafe' + tail, safe: head + prefix + '<redacted>' + tail };
  });
  // Docker retained the last 500 stderr characters. The import then kept
  // the first 500 characters of that error, including its command prefix.
  const digits = 'd'.repeat(24);
  const addressTail = digits + '@hatchabot.invalid';
  const importHead = 'Import failed and was rolled back — fix the cause and import again. (';
  const volumeError = ('volume import failed (1): ' + addressTail + ' volume offline '.padEnd(500, '.')).slice(0, 500);
  rows.push({ kind: 'import', status: 'rolled_back', text: importHead + volumeError + ')',
    safe: importHead + volumeError.replace(addressTail, '<redacted>') + ')' });
  const appError = "Could not read the agent's scheduled tasks: " + 'volume offline '.padEnd(270, '.') + 'guest-' + digits;
  rows.push({ kind: 'app-rollback', status: 'failed', text: appError + ' Still on abcdef.',
    safe: appError.replace('guest-' + digits, '<redacted>') + ' Still on abcdef.' });
  const stored = rows.map(({ kind, status, text, safe }) => {
    const op = beginOperation(quietOperations(old), kind, 'garden', { shareId: 'garden-share' }, { requestedBy: ownerId });
    db.prepare('UPDATE operations SET status = ?, finished_at = ?, outcome = ?, outcome_masked = 1 WHERE id = ?')
      .run(status, new Date().toISOString(), text, op.id);
    return { id: op.id, kind, text, safe };
  });
  const w = testWorld({ db });
  const routes = await w.register();
  try {
    // After the migration has run, a compatible older writer can mark
    // another clipped rollback with its old value (HB-1858).
    const rollback = stored[0]!;
    const current = beginOperation(quietOperations(w.store), 'import', 'garden', { shareId: 'garden-share' }, { requestedBy: ownerId });
    const marker = () => db.prepare('SELECT outcome_masked FROM operations WHERE id = ?').pluck().get(current.id);
    expect(marker()).toBe(0);
    w.store.updateOperation(current.id, { status: 'rolled_back', outcome: 'Ready', finishedAt: new Date().toISOString() });
    expect(marker()).toBe(2);
    // A compatible release finishing or revising the operation only writes outcome.
    const revised = rollback.text.replace('Cannot', 'Failed');
    const masked = rollback.safe.replace('Cannot', 'Failed');
    db.prepare('UPDATE operations SET outcome = ? WHERE id = ?').run(revised, current.id);
    const reply = await w.f.inject({ url: '/v1/operations/' + current.id, headers: as(ownerId) });
    expect(reply.json().outcome).toBe(masked);
    const olderUpdateActivity = (await w.f.inject({ url: '/v1/events', headers: as(ownerId) })).json();
    expect(olderUpdateActivity).toContainEqual(expect.objectContaining({ event: 'inbox.import_rolled_back', label: masked }));
    expect(olderUpdateActivity.map((e: { label: string }) => e.label)).not.toContain(revised);
    db.prepare('UPDATE operations SET outcome = ?, outcome_masked = 1 WHERE id = ?').run(rollback.text, rollback.id);
    db.prepare('INSERT INTO agent_events (agent_id, at, event, detail) VALUES (?, ?, ?, ?)')
      .run('garden', new Date().toISOString(), 'op.rolled_back', JSON.stringify({
        op: rollback.id, kind: rollback.kind, outcome: rollback.text, outcomeMasked: true,
      }));
    expect(w.store.eventsForOperation('garden', rollback.id).at(-1)?.detail?.outcome).toBe(rollback.safe);
    const activity = (await w.f.inject({ url: '/v1/events', headers: as(ownerId) })).json();
    const inbox = activity.filter((e: { event: string }) => e.event === 'inbox.import_rolled_back');
    for (const { safe } of stored.filter(row => row.kind === 'import')) expect(inbox).toContainEqual(expect.objectContaining({ label: safe }));
    for (const row of stored) {
      const read = async () => (await w.f.inject({ url: '/v1/operations/' + row.id, headers: as(ownerId) })).json().outcome;
      expect(await read()).toBe(row.safe);
      db.prepare('UPDATE operations SET outcome = ?, outcome_masked = 1 WHERE id = ?').run(row.safe, row.id);
      expect(await read()).toBe(row.safe);
      // Same words written after upgrade: a hostname exactly at the limit.
      w.store.updateOperation(row.id, { outcome: row.text });
      expect(await read()).toBe(row.text);
    }
  } finally { await routes.stop(); await w.f.close(); db.close(); }
});

it('masks operation outcomes before the journal and its cut, including an owed start and old API rows', async () => {
  const w = await makeWorld();
  const id = await seedRunningAgent(w, { name: 'Kitchen', accountId: 'kitchenbot' });
  const identity = ['owner-' + 'b'.repeat(24), 'hatchabot.invalid'].join('@');
  const prefix = 'x'.repeat(575);
  const lines: Record<string, unknown>[] = [];
  const op = beginOperation(createOperationRecorder(w.store, (_name, detail) => { lines.push(detail); }), 'rebuild', id, {});
  const read = async () => {
    const res = await w.f.inject({ url: '/v1/operations/' + op.id, headers: as() });
    expect(res.statusCode).toBe(200);
    return res.json().outcome;
  };
  try {
    op.fail(prefix + identity + ' refused');
    const expected = prefix + '<redacted> refused';
    expect(lines.at(-1)?.outcome).toBe(expected);
    expect(w.store.rawDb().prepare('SELECT outcome FROM operations WHERE id = ?').pluck().get(op.id)).toBe(expected);
    expect(await read()).toBe(expected);

    w.store.updateOperation(op.id, { outcome: prefix });
    oweStart(w.store, op.id);
    settleOwedStart(w.store, op.id, identity + ' stopped');
    expect(await read()).toBe(prefix + ' <redacted> stopped');

    expect(w.store.rawDb().prepare('SELECT outcome FROM operations WHERE id = ?').pluck().get(op.id)).toBe(prefix + ' <redacted> stopped');

    const diagnostic = 'Could not reach '.padEnd(590, '.') + 'guest-cafe';
    expect(diagnostic).toHaveLength(600);
    op.fail(diagnostic);
    expect(lines.at(-1)?.outcome).toBe(diagnostic);
    expect(w.store.rawDb().prepare('SELECT outcome FROM operations WHERE id = ?').pluck().get(op.id)).toBe(diagnostic);
    expect(await read()).toBe(diagnostic);

    const seedLegacy = (value: string) => w.store.rawDb()
      .prepare('UPDATE operations SET outcome = ?, outcome_masked = 0 WHERE id = ?').run(value, op.id);
    // Historical move errors contain a 200- or 300-character provider excerpt.
    for (const length of [200, 300]) {
      const before = 'x'.repeat(length - 22);
      seedLegacy('Move undone (' + (before + identity).slice(0, length) + ')');
      expect(await read()).toBe('Move undone (' + before + '<redacted>)');
    }

    const restart = 'Putting it right after a restart failed: ';
    const start = 'Moved. It could not be started (';
    const end = '), so it is stopped: start it once that is put right.';
    for (const [head, limit, tail] of [[restart, 200, ''], [start, 200, end], [start, 300, end]] as const) {
      const before = 'x'.repeat(limit - 22);
      seedLegacy(head + (before + identity).slice(0, limit) + tail);
      expect(await read()).toBe(head + before + '<redacted>' + tail);
    }
    expect(operationTitles('move-host', { toName: 'x'.repeat(65) + identity }).done)
      .toBe('Moved to ' + 'x'.repeat(65) + '<redacted>');

    op.hold('Held.', { actions: [{ action: 'retry', label: 'Retry for ' + identity }] });
    const held = await w.f.inject({ url: '/v1/operations/' + op.id, headers: as() });
    expect(held.json().recovery.actions).toEqual([{ action: 'retry', label: 'Retry for <redacted>' }]);

    for (const old of [identity + ' refused', (prefix + identity).slice(0, 600)]) {
      seedLegacy(old);
      expect(await read()).toBe(old.length === 600 ? prefix + '<redacted>' : '<redacted> refused');
    }
  } finally { await w.f.close(); }
});

it.each([['throw', 200], ['refuse', 300]] as const)('masks an owed start that can %s before recording its excerpt', async (mode, limit) => {
  const w = await makeWorld();
  try {
    const id = await seedRunningAgent(w, { name: 'Kitchen' });
    w.store.setAgentState(id, 'STOPPED');
    const operations = quietOperations(w.store);
    const op = beginOperation(operations, 'move-host', id, { startOwed: 'earlier-boot' });
    op.done('Moved.');
    const identity = ['guest-' + 'c'.repeat(24), 'hatchabot.invalid'].join('@');
    const prefix = 'x'.repeat(limit - 20);
    const log = vi.fn();
    await resumeOperations({ store: w.store, operations, afterStart: () => {}, providerForHost: () => w.provider,
      channel: w.channel, secrets: w.secrets, opsDoor: NO_OPS_DOOR, logFor: () => log,
      startStopped: async () => {
        if (mode === 'throw') throw new Error(prefix + identity);
        return { ok: false, error: prefix + identity };
      },
    });
    const safe = prefix + '<redacted>';
    expect(log).toHaveBeenCalledWith('op.start_failed', { error: safe, errorMasked: true });
    expect(w.store.rawDb().prepare('SELECT outcome FROM operations WHERE id = ?').pluck().get(op.id))
      .toBe(`Moved. It could not be started (${safe}), so it is stopped: start it once that is put right.`);
  } finally { await w.f.close(); }
});

it.each(['failed', 'held'] as const)('masks a %s app rollback in the reply, journal and raw outcome', async status => {
  const w = await makeWorld();
  try {
    const agentId = await seedRunningAgent(w);
    const manifest = { app: 'garden', name: 'Garden' };
    w.store.setAgentApp({ agentId, app: 'garden', ref: 'HEAD', source: '/srv/garden', installedAt: 'now',
      sha: 'a'.repeat(40), manifest, previousSha: 'b'.repeat(40), previousManifest: manifest });
    const prefix = 'x'.repeat(status === 'held' ? 480 : 280);
    const identity = ['guest-' + 'd'.repeat(24), 'hatchabot.invalid'].join('@');
    const message = prefix + identity;
    w.provider.shellAnswers.set('appCurrent', status === 'held' ? Object.assign(new Error(message), { held: true })
      : { code: 1, stdout: '', stderr: message });
    const journal = vi.spyOn(w.f.log, 'info');
    const response = await w.f.inject({ method: 'POST', url: '/v1/agents/' + agentId + '/app/rollback', headers: as() });
    expect(response.statusCode).toBe(status === 'held' ? 502 : 400);
    const safe = prefix + '<redacted>';
    expect(response.json().error).toContain(safe);
    expect(journal).toHaveBeenCalledWith(expect.objectContaining({ outcome: expect.stringContaining(safe) }), 'op.' + status);
    expect(w.store.rawDb().prepare("SELECT outcome FROM operations WHERE kind = 'app-rollback' AND status = ?").pluck().get(status))
      .toContain(safe);
  } finally { await w.f.close(); }
});

it('masks the complete provider error before a move wraps the 300-character excerpt', async () => {
  const w = await makeWorld();
  try {
    w.store.insertHost({ id: 'h2', ownerId: w.owner, kind: 'cloud', provider: 'mock2', name: 'Test Runner', settings: {}, createdAt: 'now' });
    const id = await seedRunningAgent(w, { name: 'Test Agent' });
    const prefix = 'x'.repeat(285);
    const identity = ['guest-' + 'a'.repeat(24), 'hatchabot.invalid'].join('@');
    vi.spyOn(w.provider, 'exportStateToFile').mockRejectedValueOnce(new Error(prefix + identity + ' down'));
    await expect(moveAgentToHost({ afterStart: () => {}, store: w.store, operations: quietOperations(w.store),
      opsDoor: NO_OPS_DOOR, secrets: w.secrets, channel: w.channel, source: w.provider, target: new MockProvider() }, id, 'h2'))
      .rejects.toThrow(prefix + '<redacted> down)');
    expect(w.store.rawDb().prepare("SELECT outcome FROM operations WHERE kind = 'move-host' AND agent_id = ?").pluck().get(id))
      .toContain(prefix + '<redacted> down)');
  } finally { await w.f.close(); }
});

describe('a change only a new container picks up, while an operation is not over (HB-0411, HB-0420)', () => {
  /** The world's channel row, and the agent with its move held. */
  const held = async () => {
    const w = await makeWorld();
    const id = await seedRunningAgent(w, { name: 'Test Agent', accountId: 'testagentbot' });
    const opId = await heldMove(w, id);
    return { w, id, opId };
  };
  const refused = (r: { statusCode: number; json(): { error: string; operation?: string } }, opId: string) => {
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toMatch(/Choose what to do on its page first/);
    expect(r.json().operation).toBe(opId);
  };

  it('giving its bot back is refused: the undo starts the old container, which would still hold it', async () => {
    const { w, id, opId } = await held();
    refused(await w.f.inject({ method: 'DELETE', url: `/v1/agents/${id}/telegram`, headers: as() }), opId);
    expect(w.store.getChannelForAgent(id)?.accountId).toBe('testagentbot');
    expect(w.store.getAgent(id)!.rebuildOnStart).toBeUndefined();
  });

  it('a browser switch and an image pin are refused, and nothing else in the request is saved', async () => {
    const { w, id, opId } = await held();
    refused(await w.f.inject({ method: 'PATCH', url: `/v1/agents/${id}`, headers: as(), payload: { browser: true, group: 'Kitchen' } }), opId);
    expect(w.store.getAgent(id)!.browser).toBeFalsy();
    expect(w.store.getAgent(id)!.group).toBeUndefined();
    refused(await w.f.inject({ method: 'PATCH', url: `/v1/agents/${id}`, headers: as(), payload: { image: 'hatchabot/runtime:other' } }), opId);
    expect(w.store.getAgent(id)!.image).toBeUndefined();
    expect(w.store.getAgent(id)!.rebuildOnStart).toBeUndefined();
    // What needs no new container goes on as before.
    expect((await w.f.inject({ method: 'PATCH', url: `/v1/agents/${id}`, headers: as(), payload: { group: 'Kitchen' } })).statusCode).toBe(200);
  });

  it('a bot added, a chat app added, changed or removed, and a source switch: none is promised for a next start', async () => {
    const { w, id, opId } = await held();
    w.store.deleteChannelForAgent(id);
    refused(await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/telegram`, headers: as(), payload: {} }), opId);
    for (const kind of ['discord', 'slack']) {
      refused(await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/channels/${kind}`, headers: as(), payload: {} }), opId);
    }
    w.store.insertChannel({ id: 'c1', agentId: id, kind: 'discord', accountId: 'app1', secretRef: 'channel/d', deepLink: 'https://discord.example.org/app1', createdAt: 'now' } as never);
    refused(await w.f.inject({ method: 'PATCH', url: `/v1/agents/${id}/channels/discord`, headers: as(), payload: { rooms: { mode: 'off' } } }), opId);
    refused(await w.f.inject({ method: 'DELETE', url: `/v1/agents/${id}/channels/discord`, headers: as() }), opId);
    expect(w.store.getChannelForAgent(id, 'discord')).toBeDefined();
    w.store.insertAIProfile({ id: 'p2', ownerId: w.owner, name: 'Other', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' });
    const before = w.store.getAgent(id)!.aiProfileId;
    const sw = await w.f.inject({ method: 'POST', url: '/v1/ai-profiles/p2/adopt-agents', headers: as(), payload: { apply: [id], rebuild: true } });
    expect(sw.json()).toMatchObject({ switched: 0, atNextStart: 0 });
    expect(sw.json().skipped[0].reason).toMatch(/busy/);
    expect(w.store.getAgent(id)!.aiProfileId).toBe(before);
    expect(w.store.getAgent(id)!.rebuildOnStart).toBeUndefined();
  });

  it('under a move still running, then once it has failed with its source down: refused, then owed to Start', async () => {
    const w = await makeWorld();
    const target = new MockProvider({ failOn: 'provision' });
    w.store.insertHost({ id: 'h2', ownerId: w.owner, kind: 'cloud', provider: 'mock2', name: 'Test Runner', settings: {}, createdAt: 'now' });
    w.providers.set('mock2', target);
    const id = await seedRunningAgent(w, { name: 'Test Agent' });
    const start = w.provider.start.bind(w.provider);
    w.provider.start = async () => { throw new Error('the port is taken'); };
    let go!: () => void;
    const held = new Promise<void>((r) => { go = r; });
    let reached!: () => void;
    const there = new Promise<void>((r) => { reached = r; });
    const provision = target.provision.bind(target);
    target.provision = async (spec) => { reached(); await held; return provision(spec); };
    const move = moveAgentToHost({ afterStart: () => {}, store: w.store, operations: quietOperations(w.store), opsDoor: NO_OPS_DOOR, secrets: w.secrets, channel: w.channel, source: w.provider, target, sleep: async () => {} }, id, 'h2').catch(() => {});
    await there;
    expect(w.store.getAgent(id)!.state).toBe('STOPPED'); // the move's stop, not its owner's
    const r = await w.f.inject({ method: 'PATCH', url: `/v1/agents/${id}`, headers: as(), payload: { browser: true } });
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toMatch(/under way/);
    expect(w.store.getAgent(id)!.browser).toBeFalsy();
    go();
    await move;
    expect(w.store.getAgent(id)).toMatchObject({ hostId: 'h1', state: 'STOPPED' });
    expect(w.store.getAgent(id)!.rebuildOnStart).toBeUndefined();
    // The move is over: a stopped agent like any other. Its next start has the change.
    w.provider.start = start;
    const later = await w.f.inject({ method: 'PATCH', url: `/v1/agents/${id}`, headers: as(), payload: { browser: true } });
    expect(later.statusCode).toBe(200);
    expect(later.json().browserPending).toMatch(/when it next starts/);
    expect(w.store.getAgent(id)!.rebuildOnStart).toBeTruthy();
  });

  it('a change that passed its checks before the operation began promises nothing: a next start it would not get', async () => {
    const w = await makeWorld();
    const id = await seedRunningAgent(w, { name: 'Test Agent' });
    await w.provider.stop(w.store.getAgent(id)!.runtimeRef!);
    w.store.setAgentState(id, 'STOPPED');
    // The operation begins in the one await between the route's check and its answer.
    const orig = w.store.setAgentBrowser.bind(w.store);
    w.store.setAgentBrowser = (...a: Parameters<typeof orig>) => { orig(...a); beginOperation(quietOperations(w.store), 'move-host', id, {}); };
    const r = await w.f.inject({ method: 'PATCH', url: `/v1/agents/${id}`, headers: as(), payload: { browser: true } });
    expect(r.statusCode).toBe(200);
    expect(w.store.getAgent(id)!.rebuildOnStart).toBeUndefined();
    expect(r.json().browserPending ?? '').not.toMatch(/next starts/);
  });

  it('a mark saved while a move ran survives its undo, where the record would have put back its snapshot', async () => {
    const w = await makeWorld();
    const target = new MockProvider({ failOn: 'provision' });
    w.store.insertHost({ id: 'h2', ownerId: w.owner, kind: 'cloud', provider: 'mock2', name: 'Test Runner', settings: {}, createdAt: 'now' });
    const id = await seedRunningAgent(w, { name: 'Test Agent' });
    const provision = target.provision.bind(target);
    target.provision = (spec) => { w.store.setRebuildOnStart(id, new Date().toISOString()); return provision(spec); };
    await moveAgentToHost({ afterStart: () => {}, store: w.store, operations: quietOperations(w.store), opsDoor: NO_OPS_DOOR, secrets: w.secrets, channel: w.channel, source: w.provider, target, sleep: async () => {} }, id, 'h2').catch(() => {});
    expect(w.store.getAgent(id)).toMatchObject({ hostId: 'h1', state: 'RUNNING' });
    expect(w.store.getAgent(id)!.rebuildOnStart).toBeTruthy();
  });
});

describe('a held operation keeps the agent busy on disk', () => {
  it('Start, Rebuild, Archive, Move, Rehost, Delete, Wake and Retry refuse with its line', async () => {
    const w = await makeWorld();
    const id = await seedRunningAgent(w, { name: 'Test Agent' });
    const opId = await heldMove(w, id);
    w.store.insertPeer({ id: 'peer1', ownerId: w.owner, name: 'Test Peer', url: 'http://peer.example.org', secretRef: 'peer/tok', createdAt: 'now' });
    const calls: Array<[string, string, unknown?]> = [
      ['POST', `/v1/agents/${id}/start`],
      ['POST', `/v1/agents/${id}/rebuild`, {}],
      ['POST', `/v1/agents/${id}/archive`, {}],
      ['POST', `/v1/agents/${id}/move-host`, { hostId: 'h2' }],
      ['POST', `/v1/agents/${id}/rehost`, { peerId: 'peer1' }],
      ['DELETE', `/v1/agents/${id}`],
      ['POST', `/v1/agents/${id}/provision`],
    ];
    for (const [method, url, payload] of calls) {
      const r = await w.f.inject({ method: method as 'POST', url, headers: as(), ...(payload ? { payload } : {}) });
      expect(r.statusCode, `${method} ${url}`).toBe(409);
      expect(r.json().error, `${method} ${url}`).toMatch(/Test Runner isn't answering\. Choose what to do on its page first/);
      expect(r.json().operation).toBe(opId);
    }
    // Asleep, a wake is refused the same way.
    w.store.setHibernated(id, new Date().toISOString());
    const wake = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/wake`, headers: as() });
    expect(wake.statusCode).toBe(409);
    expect(w.store.getAgent(id)!.state).toBe('STOPPED');
    expect(w.store.getAgent(id)!.hostId).toBe('h1');
  });

  it('the agent payload carries the operation and its choices — to its owner only', async () => {
    const w = await makeWorld();
    const id = await seedRunningAgent(w, { name: 'Test Agent', members: [{ userId: MEMBER, displayName: 'Test Member' }] });
    const opId = await heldMove(w, id);
    const mine = (await w.f.inject({ method: 'GET', url: `/v1/agents/${id}`, headers: as() })).json();
    expect(mine.operation).toMatchObject({ id: opId, kind: 'move-host', status: 'held', stepLabel: 'stopped here', stepN: 2, steps: 10 });
    expect(mine.operation.recovery.actions.map((a: { action: string }) => a.action)).toEqual(['retry', 'put-back']);
    const list = (await w.f.inject({ method: 'GET', url: '/v1/agents', headers: as(MEMBER) })).json() as Array<{ id: string; operation?: Record<string, unknown> }>;
    const theirs = list.find((a) => a.id === id)!;
    expect(theirs.operation).toEqual({ kind: 'move-host', kindLabel: 'Move to another machine', status: 'held' });
  });
});

describe('GET /v1/operations', () => {
  it("lists an agent's operations for its owner; members and others see nothing", async () => {
    const w = await makeWorld();
    const id = await seedRunningAgent(w, { name: 'Test Agent', members: [{ userId: MEMBER, displayName: 'Test Member' }] });
    const opId = await heldMove(w, id);
    const r = await w.f.inject({ method: 'GET', url: `/v1/operations?agentId=${id}`, headers: as() });
    expect(r.statusCode).toBe(200);
    expect(r.json().operations.map((o: { id: string }) => o.id)).toEqual([opId]);
    expect((await w.f.inject({ method: 'GET', url: '/v1/operations', headers: as() })).json().operations).toHaveLength(1);
    expect((await w.f.inject({ method: 'GET', url: `/v1/operations/${opId}`, headers: as() })).json()).toMatchObject({ id: opId, status: 'held' });
    for (const who of [MEMBER, OTHER]) {
      expect((await w.f.inject({ method: 'GET', url: `/v1/operations?agentId=${id}`, headers: as(who) })).statusCode).toBe(404);
      expect((await w.f.inject({ method: 'GET', url: `/v1/operations/${opId}`, headers: as(who) })).statusCode).toBe(404);
      expect((await w.f.inject({ method: 'GET', url: '/v1/operations', headers: as(who) })).json().operations).toEqual([]);
      expect((await w.f.inject({ method: 'POST', url: `/v1/operations/${opId}/recover`, headers: as(who), payload: { action: 'put-back' } })).statusCode).toBe(404);
    }
  });
});

describe('POST /v1/operations/:id/recover', () => {
  it("runs the held operation's offered choice — and only that", async () => {
    const w = await makeWorld();
    const id = await seedRunningAgent(w, { name: 'Test Agent' });
    const opId = await heldMove(w, id);
    const bad = await w.f.inject({ method: 'POST', url: `/v1/operations/${opId}/recover`, headers: as(), payload: { action: 'finish-anyway' } });
    expect(bad.statusCode).toBe(400);
    expect((await w.f.inject({ method: 'POST', url: `/v1/operations/${opId}/recover`, headers: as(), payload: {} })).statusCode).toBe(400);
    const r = await w.f.inject({ method: 'POST', url: `/v1/operations/${opId}/recover`, headers: as(), payload: { action: 'put-back' } });
    expect(r.statusCode).toBe(200);
    expect(r.json().operation).toMatchObject({ id: opId, status: 'rolled_back' });
    expect(r.json().agent).toMatchObject({ id, state: 'RUNNING', hostId: 'h1' });
    expect(r.json().agent.operation).toBeUndefined();
    // Settled: nothing left to choose, and Start/Stop work again.
    const again = await w.f.inject({ method: 'POST', url: `/v1/operations/${opId}/recover`, headers: as(), payload: { action: 'put-back' } });
    expect(again.statusCode).toBe(409);
    expect((await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/stop`, headers: as() })).statusCode).toBe(200);
    expect((await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/start`, headers: as() })).statusCode).toBe(200);
    // Its timeline says what was chosen.
    expect(w.store.listEvents([id], 20).map((e) => e.event)).toContain('op.recover');
  });

  it('a move through the route answers 202 with its operation, and the record shows every step', async () => {
    const w = await makeWorld();
    const id = await seedRunningAgent(w, { name: 'Test Agent' });
    w.store.insertHost({ id: 'h2', ownerId: w.owner, kind: 'cloud', provider: 'mock2', name: 'Test Runner', settings: {}, createdAt: 'now' });
    w.providers.set('mock2', new MockProvider());
    const r = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/move-host`, headers: as(), payload: { hostId: 'h2' } });
    expect(r.statusCode).toBe(202);
    const opId = r.json().operation.id as string;
    expect(opId).toMatch(/^op_/);
    await vi.waitFor(async () => {
      const op = (await w.f.inject({ method: 'GET', url: `/v1/operations/${opId}`, headers: as() })).json();
      expect(op).toMatchObject({ kind: 'move-host', status: 'succeeded', step: 'source-removed', outcome: 'Moved to Test Runner.', summary: 'Moved to Test Runner' });
    });
    expect(w.store.listEvents([id], 50).filter((e) => e.event === 'op.step')).toHaveLength(10);
  });
});

it('reads an interrupted future operation named constructor with a step through the owner API', async () => {
  const w = await makeWorld();
  try {
    const id = await seedRunningAgent(w);
    w.db!.prepare("INSERT INTO operations (id, agent_id, kind, params, requested_at, updated_at, boot_id, status, step) VALUES ('future', ?, 'constructor', '{}','then','then','old','running','future-step')").run(id);
    await w.routes!.resumeOperations();
    const res = await w.f.inject({ url: '/v1/operations/future', headers: as() });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'failed', kindLabel: 'constructor', step: 'future-step' });
  } finally { await w.f.close(); }
});

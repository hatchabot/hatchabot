import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { expect, it, onTestFinished, vi } from 'vitest';
import { gate } from './support/patchWorld.js';
import * as templates from '../src/orchestrator/transfer/template.js';
import * as queue from '../src/orchestrator/lifecycle/rebuildQueue.js';
import { reconcileAgents } from '../src/orchestrator/lifecycle/reconcile.js';
import { ChannelSetupRequired } from '../src/channels/channel.js';
import { SCHEMA_STEPS, SchemaTooNewError } from '../src/store/schemaVersion.js';
import { holdInstanceLock } from '../src/store/instanceLock.js';
import { Store } from '../src/store/store.js';
import { beginOperation, filesReplacingCount, markInterrupted, newBootForTests, SimulatedCrash } from '../src/orchestrator/coordination/operations.js';
import { recoverOperation, resumeOperations, retryHeldOperations } from '../src/orchestrator/lifecycle/operationsResume.js';
import { resumeImport } from '../src/orchestrator/transfer/transfer.js';
import { testWorld } from './helpers/testWorld.js';
import { quietOperations } from './helpers/quietOperations.js';
import { NO_OPS_DOOR } from '../src/ops/opsServer.js';

const owner = 'user-recipient';
const field = { key: 'garden_key', label: 'Garden key', required: true, type: 'text', target: 'env' };
const blob = gzipSync(JSON.stringify({
  format: 'hatchabot-template', version: 1, exportedAt: 'now',
  agent: { name: 'Garden', persona: '', sharedMemory: false }, files: {},
  ai: { vendor: 'anthropic' }, dataNeeds: [], envNeeds: [], parameters: [field],
}));

async function house(verifiedEmail?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'hb-accept-'));
  const path = join(dir, 'store.sqlite');
  const instanceLock = holdInstanceLock(path);
  const w = testWorld({ store: new Store(new Database(path), undefined, { instanceLock }), localOwner: owner });
  w.f.addHook('onClose', async () => { instanceLock.release(); });
  w.store.insertAIProfile({ id: 'p1', ownerId: owner, name: 'AI', vendor: 'anthropic', kind: 'api_key',
    model: 'm', secretRef: 'ai/p1', createdAt: 'now' });
  w.store.insertAgent({ id: 'master', ownerId: 'user-sender', name: 'Master', slug: 'master', state: 'RUNNING',
    aiProfileId: 'p1', hostId: 'h1', persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now' });
  w.store.insertShare({ id: 'share', fromOwner: 'user-sender', toEmail: 'you@example.com', toOwner: owner,
    sourceAgentId: 'master', agentName: 'Garden', blob, createdAt: 'now' });
  if (verifiedEmail) w.f.addHook('onRequest', async req => {
    req.principal = { ownerId: owner, via: 'identity', email: verifiedEmail };
  });
  const routes = await w.register();
  const open = (options?: { serving: true }) => {
    const store = new Store(new Database(path), undefined, options?.serving ? { instanceLock } : {});
    onTestFinished(() => { if (store.rawDb().open) store.rawDb().close(); });
    return store;
  };
  const accept = (name = 'Garden') => w.f.inject({ method: 'POST', url: '/v1/inbox/share/accept',
    headers: { 'x-hatchabot-owner': owner }, payload: { name, values: { garden_key: 'made-up-answer' } } });
  onTestFinished(async () => {
    await routes.stop();
    await w.f.close();
    if (w.db.open) w.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { ...w, accept, open, path };
}

it('a restart before the template is read leaves the delivery pending', async () => {
  const w = await house();
  vi.spyOn(w.store, 'listHosts').mockImplementationOnce(() => { throw new SimulatedCrash(); });
  expect((await w.accept()).statusCode).toBe(500);
  await w.f.close();
  w.db.close();
  const next = w.open();
  expect(next.listInbox(owner).map(row => row.id)).toEqual(['share']);
  expect(next.listAgents(owner)).toEqual([]);
});

it('a restart during the first template read keeps the share in the new process', async () => {
  const w = await house();
  const read = gate();
  vi.spyOn(templates, 'readTemplate').mockImplementationOnce(async () => {
    read.reach();
    await read.held;
    throw new SimulatedCrash();
  });
  const request = w.accept().then(response => response.statusCode);
  await read.reached;
  w.db.close();
  try {
    const next = w.open();
    expect(next.countInbox(owner)).toBe(1);
    expect(next.listAgents(owner)).toEqual([]);
  } finally {
    read.open();
    await request;
  }
});

it('a competing Accept during the template read wins once', async () => {
  const w = await house();
  const peer = w.open({ serving: true });
  const later = testWorld({ store: peer, machine: w });
  const routes = await later.register();
  const read = templates.readTemplate;
  const wait = gate();
  vi.spyOn(templates, 'readTemplate').mockImplementationOnce(async data => {
    wait.reach();
    await wait.held;
    return read(data);
  });
  const request = w.accept().then(response => response.statusCode);
  try {
    await wait.reached;
    const winner = await later.f.inject({ method: 'POST', url: '/v1/inbox/share/accept',
      headers: { 'x-hatchabot-owner': owner }, payload: { name: 'Other garden', values: { garden_key: 'other-answer' } } });
    expect(winner.statusCode, winner.body).toBe(201);
    wait.open();
    expect(await request).toBe(409);
    const reopened = w.open({ serving: true });
    expect(reopened.listInbox(owner)).toEqual([]);
    const third = testWorld({ store: reopened, machine: w });
    const thirdRoutes = await third.register();
    try {
      const refused = await third.f.inject({ method: 'POST', url: '/v1/inbox/share/accept',
        headers: { 'x-hatchabot-owner': owner }, payload: { name: 'Third garden', values: { garden_key: 'third-answer' } } });
      expect(refused.statusCode).toBe(404);
      expect(reopened.listAgents(owner).map(a => a.id)).toEqual([winner.json().id]);
    } finally { await thirdRoutes.stop(); await third.f.close(); }
  } finally { wait.open(); await request; await routes.stop(); await later.f.close(); }
});

it('even without setup fields a failed recovery-record insert rolls back the draft and claim', async () => {
  const w = await house();
  const manifest = templates.parseTemplate(blob);
  const bare = gzipSync(JSON.stringify({ ...manifest, parameters: [] }));
  w.db.prepare("UPDATE agent_shares SET blob = ? WHERE id = 'share'").run(bare);
  const peer = w.open();
  let beforeInsert: { id: string; pending: number; drafts: number } | undefined;
  w.db.function('before_import_insert', (id: string) => {
    beforeInsert = { id, pending: peer.countInbox(owner), drafts: peer.listAgents(owner).length };
    return 0;
  });
  w.db.exec(`CREATE TRIGGER fail_import BEFORE INSERT ON operations WHEN NEW.kind = 'import'
    BEGIN SELECT before_import_insert(NEW.agent_id); SELECT RAISE(ABORT, 'operation write failed'); END`);
  const response = await w.f.inject({ method: 'POST', url: '/v1/inbox/share/accept', headers: { 'x-hatchabot-owner': owner } });
  expect(response.statusCode, response.body).toBe(500);
  expect(beforeInsert).toMatchObject({ pending: 1, drafts: 0 });
  expect(filesReplacingCount(beforeInsert!.id)).toBe(0);
  expect(w.store.listAgents(owner)).toEqual([]);
  expect(w.store.countInbox(owner)).toBe(1);
});

it('an Accept that aborts after writing its operation row counts no file replacement for the discarded draft', async () => {
  const w = await house();
  const get = w.store.getOperation.bind(w.store);
  let draft: string | undefined;
  vi.spyOn(w.store, 'getOperation').mockImplementation(id => {
    const op = get(id);
    if (!draft && op?.kind === 'import') { draft = op.agentId!; throw new Error('operation read failed'); }
    return op;
  });
  expect((await w.accept()).statusCode).toBe(500);
  expect(draft).toBeDefined();
  expect(filesReplacingCount(draft!)).toBe(0);
  expect(w.store.getAgent(draft!)).toBeUndefined();
  expect(w.store.countInbox(owner)).toBe(1);
});

it('a rejected lineage write leaves no draft or credentials before a second Accept', async () => {
  const w = await house();
  w.db.exec(`CREATE TRIGGER fail_parent BEFORE UPDATE OF parent_agent_id ON agents
    WHEN NEW.parent_agent_id = 'master' BEGIN SELECT RAISE(ABORT, 'parent write failed'); END`);
  expect((await w.accept()).statusCode).toBe(500);
  expect(w.store.listInbox(owner)).toHaveLength(1);
  expect(w.store.listAgents(owner)).toEqual([]);
  expect([...w.secrets.map.values()]).not.toContain('made-up-answer');
  w.db.exec('DROP TRIGGER fail_parent');
  expect((await w.accept('Other garden')).statusCode).toBe(201);
  expect(w.store.listAgents(owner)).toHaveLength(1);
});

it.each(['outcome', 'reopen'])('an interrupted credential write and its claim survive until rollback commits, even after a failed %s', async failure => {
  const w = await house();
  const put = w.secrets.put.bind(w.secrets);
  vi.spyOn(w.secrets, 'put').mockImplementationOnce(async (ref, value) => {
    await put(ref, value);
    throw new SimulatedCrash();
  });
  expect((await w.accept()).statusCode).toBe(500);
  await w.f.close();
  w.db.close();
  const older = new Database(w.path);
  try { expect(() => new Store(older, SCHEMA_STEPS.slice(0, 123))).toThrow(SchemaTooNewError); }
  finally { older.close(); }
  const next = w.open();
  newBootForTests();
  const [op] = markInterrupted(quietOperations(next));
  expect(op).toMatchObject({ kind: 'import', params: { shareId: 'share' } });
  const peer = w.open();
  expect(peer.countInbox(owner)).toBe(0);
  const deps = { afterStart: () => {}, store: next, operations: quietOperations(next), opsDoor: NO_OPS_DOOR, provider: w.provider, secrets: w.secrets, channel: w.channel as never };
  const boundary = failure === 'outcome' ? "operations WHEN NEW.status = 'rolled_back'" : "agent_shares WHEN NEW.status = 'pending'";
  next.rawDb().exec(`CREATE TRIGGER fail_rollback BEFORE UPDATE OF status ON ${boundary}
    BEGIN SELECT RAISE(ABORT, 'rollback write failed'); END`);
  const boot = { ...deps, providerForHost: () => w.provider };
  await resumeOperations(boot);
  expect(peer.countInbox(owner)).toBe(0);
  expect(filesReplacingCount(op!.agentId!)).toBeGreaterThan(0);
  next.rawDb().close();
  const retry = w.open();
  expect(retry.getOperation(op!.id)).toMatchObject({ status: 'held', outcome: expect.stringContaining('rollback write failed') });
  expect(retry.rawDb().prepare('SELECT status, accept_claim FROM agent_shares WHERE id = ?').get('share'))
    .toEqual({ status: 'accepted', accept_claim: op!.params.claim });
  retry.rawDb().exec('DROP TRIGGER fail_rollback');
  await recoverOperation({ ...boot, store: retry, operations: quietOperations(retry), opsDoor: NO_OPS_DOOR }, op!.id, 'retry');
  expect(filesReplacingCount(op!.agentId!)).toBe(0);
  expect(peer.countInbox(owner)).toBe(1);
  expect(peer.getOperation(op!.id)?.status).toBe('rolled_back');
  expect(peer.listAgents(owner)).toEqual([]);
  expect([...w.secrets.map.values()]).not.toContain('made-up-answer');

  const later = testWorld({ store: peer, machine: w });
  const routes = await later.register();
  try {
    const response = await later.f.inject({ method: 'POST', url: '/v1/inbox/share/accept',
      headers: { 'x-hatchabot-owner': owner }, payload: { values: { garden_key: 'new-answer' } } });
    expect(response.statusCode, response.body).toBe(201);
    // Replay a stale recovery still recorded as interrupted on an older install.
    retry.updateOperation(op!.id, { status: 'interrupted' });
    await resumeImport({ ...deps, store: retry, operations: quietOperations(retry), opsDoor: NO_OPS_DOOR }, op!.id);
    expect(peer.countInbox(owner)).toBe(0);
    expect(peer.listAgents(owner).map(a => a.id)).toEqual([response.json().id]);
  } finally { await routes.stop(); await later.f.close(); }
});

it('a competing deletion cannot commit between the live-parent check and the lineage write', async () => {
  const w = await house();
  const peer = w.open();
  peer.rawDb().pragma('busy_timeout = 0');
  const get = w.store.getAgent.bind(w.store);
  let checked = false;
  vi.spyOn(w.store, 'getAgent').mockImplementation(id => {
    const row = get(id);
    if (id === 'master' && !checked) {
      checked = true;
      expect(() => peer.setAgentState('master', 'DELETING')).toThrow(/locked/);
    }
    return row;
  });
  const response = await w.accept();
  expect(response.statusCode, response.body).toBe(201);
  expect(response.json().parentAgentId).toBe('master');
  expect(checked).toBe(true);
  for (const state of ['DELETING', 'DELETED'] as const) {
    peer.setAgentState('master', state);
    peer.insertShare({ id: state, toOwner: owner, fromOwner: 'user-sender', toEmail: 'you@example.com',
      sourceAgentId: 'master', agentName: state, blob, createdAt: 'now' });
    const after = await w.f.inject({ method: 'POST', url: `/v1/inbox/${state}/accept`, headers: { 'x-hatchabot-owner': owner },
      payload: { name: state, values: { garden_key: 'made-up-answer' } } });
    expect(after.statusCode, after.body).toBe(201);
    expect(after.json().parentAgentId).toBeFalsy();
  }
});

it('a legacy page keeps its fields when another connection dismisses the displayed delivery', async () => {
  const email = 'you@example.com';
  const w = await house(email);
  w.db.exec("UPDATE agent_shares SET to_owner = NULL");
  const peer = w.open();
  const list = w.store.inbox.listInbox.bind(w.store.inbox);
  vi.spyOn(w.store.inbox, 'listInbox').mockImplementationOnce((...args) => {
    const rows = list(...args);
    expect(peer.setShareStatus('share', 'dismissed', owner, email)).toBe(true);
    return rows;
  });
  const response = await w.f.inject({ method: 'GET', url: '/v1/inbox', headers: { 'x-hatchabot-owner': owner } });
  expect(response.json()).toMatchObject({ total: 1, shares: [{ id: 'share', parameters: [field] }] });
  expect(peer.countInbox(owner)).toBe(0);
});

it.each(['boot', 'retry'])('a legacy rollback after runner removal reaches its recipient on %s', async via => {
  const w = await house();
  w.store.insertAgent({ ...w.store.getAgent('master')!, id: 'draft', slug: 'draft', ownerId: owner, hostId: 'removed' });
  const old = beginOperation(quietOperations(w.store), 'import', 'draft', { shareId: 'share', template: true }, { hostId: 'removed', requestedBy: owner });
  w.store.setAgentState('draft', 'DELETING');
  w.store.setAgentState('draft', 'DELETED');
  const peer = w.open();
  expect(peer.setShareStatus('share', 'accepted', owner)).toBe(true);
  if (via === 'retry') old.hold('Cleanup pending', { actions: [{ action: 'retry', label: 'Try again' }] });
  await w.f.close();
  w.db.close();
  newBootForTests();
  const next = w.open();
  const boot = { afterStart: () => {}, store: next, operations: quietOperations(next), opsDoor: NO_OPS_DOOR, providerForHost: vi.fn(() => undefined), secrets: w.secrets, channel: w.channel as never };
  if (via === 'retry') await recoverOperation(boot, old.id, 'retry');
  else await resumeOperations(boot);
  expect(boot.providerForHost).not.toHaveBeenCalled();
  expect(peer.countInbox(owner)).toBe(0);
  expect(peer.getOperation(old.id)).toMatchObject({ status: 'rolled_back', outcome: expect.stringMatching(/sender/) });
  next.rawDb().close();
  const later = testWorld({ store: w.open(), machine: w });
  const routes = await later.register();
  try {
    const activity = (id: string) => later.f.inject({ url: '/v1/events', headers: { 'x-hatchabot-owner': id } });
    // Held first, Try again's words name the copy (HB-1714 review 1 #4): "Ask the sender …" either way.
    expect((await activity(owner)).body).toMatch(/ask the sender/i);
    expect((await activity('user-sender')).body).not.toMatch(/ask the sender/i);
  } finally { await routes.stop(); await later.f.close(); }
});

/** What the recipient of a held legacy import is told once it is undone: which copy, from whom, and why (HB-1714 review 1 #4). */
const HELD_WORDS = 'Your accepted copy of Garden from sender@example.com could not be set up after the machine it was going onto was removed, and was undone. Ask sender@example.com to share it again.';

it.each(['boot', 'ten-minute pass'])('a legacy import an older release held for a removed runner, its draft deleted, is settled by the %s and reaches its recipient, naming the copy and its sender (HB-1714)', async via => {
  const w = await house();
  w.db.prepare("UPDATE agent_shares SET from_email = 'sender@example.com' WHERE id = 'share'").run();
  // As an older release left it: Accepted with no claim, held with Try again for a runner gone, its draft deleted.
  w.store.insertAgent({ ...w.store.getAgent('master')!, id: 'draft', slug: 'garden', name: 'Garden', ownerId: owner, hostId: 'removed' });
  const old = beginOperation(quietOperations(w.store), 'import', 'draft', { shareId: 'share', template: true }, { hostId: 'removed', requestedBy: owner });
  old.hold('Putting it right after a restart failed: the machine it was being imported onto is not known here any more',
    { actions: [{ action: 'retry', label: 'Try again' }], recommended: 'retry' });
  w.store.setAgentState('draft', 'DELETING');
  w.store.setAgentState('draft', 'DELETED');
  expect(w.store.setShareStatus('share', 'accepted', owner)).toBe(true);
  // Out of its recipient's sight: no agent of theirs to list it on, so no Try again.
  const before = await w.f.inject({ url: '/v1/operations', headers: { 'x-hatchabot-owner': owner } });
  expect(before.json().operations).toEqual([]);
  await w.f.close();
  w.db.close();
  newBootForTests();
  const next = w.open();
  const boot = { afterStart: () => {}, store: next, operations: quietOperations(next), opsDoor: NO_OPS_DOOR, providerForHost: vi.fn(() => undefined), secrets: w.secrets, channel: w.channel as never };
  if (via === 'boot') await resumeOperations(boot);
  else await retryHeldOperations(boot);
  expect(boot.providerForHost).not.toHaveBeenCalled();
  expect(next.getOperation(old.id)).toMatchObject({ status: 'rolled_back', outcome: HELD_WORDS });
  next.rawDb().close();
  const later = testWorld({ store: w.open(), machine: w });
  const routes = await later.register();
  try {
    const activity = (id: string) => later.f.inject({ url: '/v1/events', headers: { 'x-hatchabot-owner': id } });
    expect((await activity(owner)).body).toContain(HELD_WORDS);
    expect((await activity('user-sender')).body).not.toContain('Your accepted copy');
    const prefix = 'x'.repeat(580);
    later.store.rawDb().prepare('UPDATE operations SET outcome = ?, outcome_masked = 0 WHERE id = ?')
      .run(prefix + 'guest-' + 'a'.repeat(14), old.id);
    expect((await activity(owner)).body).toContain(prefix + '<redacted>');
  } finally { await routes.stop(); await later.f.close(); }
});

it('a held legacy import whose draft row and sender are unknown is still named, by its share, and its recipient told to ask the sender (HB-1714 review 1 #4)', async () => {
  const w = await house();
  const old = beginOperation(quietOperations(w.store), 'import', 'never-made', { shareId: 'share', template: true, slug: 'garden' }, { hostId: 'removed', requestedBy: owner });
  old.hold('Putting it right after a restart failed: storage offline (made up)', { actions: [{ action: 'retry', label: 'Try again' }], recommended: 'retry' });
  await retryHeldOperations({ afterStart: () => {}, store: w.store, operations: quietOperations(w.store), opsDoor: NO_OPS_DOOR, providerForHost: vi.fn(() => undefined), secrets: w.secrets, channel: w.channel as never });
  expect(w.store.getOperation(old.id)).toMatchObject({ status: 'rolled_back',
    outcome: 'Your accepted copy of Garden could not be set up after the machine it was going onto was removed, and was undone. Ask the sender to share it again.' });
});

it('a held legacy import run again by each pass logs its failure when its words change, not at every pass (HB-1714 review 1 #5)', async () => {
  const w = await house();
  w.store.insertAgent({ ...w.store.getAgent('master')!, id: 'draft', slug: 'garden', name: 'Garden', ownerId: owner, hostId: 'removed' });
  const old = beginOperation(quietOperations(w.store), 'import', 'draft', { shareId: 'share', template: true, credentialRefs: ['agent-env/made-up'] }, { hostId: 'removed', requestedBy: owner });
  old.hold('Putting it right after a restart failed: the machine it was being imported onto is not known here any more',
    { actions: [{ action: 'retry', label: 'Try again' }], recommended: 'retry' });
  w.store.setAgentState('draft', 'DELETING');
  w.store.setAgentState('draft', 'DELETED');
  const logged: unknown[] = [];
  const identity = ['guest-' + 'f'.repeat(24), 'hatchabot.invalid'].join('@');
  const first = 'x'.repeat(185);
  const middle = 'y'.repeat(50);
  const refused = vi.spyOn(w.secrets, 'delete').mockRejectedValue(new Error(first + identity + middle + identity));
  const masked = first + '<redacted>' + middle + '<redacted>';
  const pass = { afterStart: () => {}, store: w.store, operations: quietOperations(w.store), opsDoor: NO_OPS_DOOR, providerForHost: vi.fn(() => undefined), secrets: w.secrets, channel: w.channel as never,
    logFor: () => (event: string, detail: Record<string, unknown>) => { if (event === 'op.resume_failed') logged.push(detail.error); } };
  await retryHeldOperations(pass);
  await retryHeldOperations(pass);
  await retryHeldOperations(pass);
  expect(w.store.getOperation(old.id)).toMatchObject({ status: 'held', outcome: 'Putting it right after a restart failed: ' + masked.slice(0, 200) });
  expect(logged).toEqual(['Error: ' + masked]);
  refused.mockRejectedValue(new Error('storage busy (made up)'));
  await retryHeldOperations(pass);
  expect(logged).toEqual(['Error: ' + masked, 'Error: storage busy (made up)']);
  refused.mockRestore();
  await retryHeldOperations(pass);
  expect(w.store.getOperation(old.id)).toMatchObject({ status: 'rolled_back',
    outcome: 'Your accepted copy of Garden could not be set up after the machine it was going onto was removed, and was undone. Ask the sender to share it again.' });
  expect(logged).toHaveLength(2);
});

it.each(['PROVISIONING', 'ARCHIVED'] as const)('a held share import whose draft is still there (%s) waits for its recipient\'s Try again: the passes leave it held (HB-1714; review 1 #3)', async (state) => {
  const w = await house();
  w.store.insertAgent({ ...w.store.getAgent('master')!, id: 'draft', slug: 'draft', ownerId: owner, hostId: 'removed', state });
  const old = beginOperation(quietOperations(w.store), 'import', 'draft', { shareId: 'share', template: true }, { hostId: 'removed', requestedBy: owner });
  old.hold('Putting it right after a restart failed: storage offline (made up)', { actions: [{ action: 'retry', label: 'Try again' }], recommended: 'retry' });
  const boot = { afterStart: () => {}, store: w.store, operations: quietOperations(w.store), opsDoor: NO_OPS_DOOR, providerForHost: vi.fn(() => undefined), secrets: w.secrets, channel: w.channel as never };
  await resumeOperations(boot);
  await retryHeldOperations(boot);
  expect(w.store.getOperation(old.id)?.status).toBe('held');
  expect(w.store.getAgent('draft')?.state).toBe(state);
});

it('a failed secret deletion keeps the share held and the draft recoverable', async () => {
  const w = await house();
  const put = w.secrets.put.bind(w.secrets);
  vi.spyOn(w.secrets, 'put').mockImplementationOnce(async (ref, value) => {
    await put(ref, value);
    throw new Error('write acknowledgement failed');
  });
  vi.spyOn(w.secrets, 'delete').mockRejectedValueOnce(new Error('storage offline'));
  expect((await w.accept()).statusCode).toBe(500);
  const [held] = w.store.operationsWithStatus(['held']);
  expect(held).toMatchObject({ kind: 'import', params: { shareId: 'share' } });
  expect(w.store.countInbox(owner)).toBe(0);
  expect(w.store.listAgentEnv(held!.agentId!)).toHaveLength(1);
  expect([...w.secrets.map.values()]).toContain('made-up-answer');
  await recoverOperation({ afterStart: () => {}, store: w.store, operations: quietOperations(w.store), opsDoor: NO_OPS_DOOR, providerForHost: () => w.provider, secrets: w.secrets, channel: w.channel as never }, held!.id, 'retry');
  expect(w.store.getOperation(held!.id)?.status).toBe('rolled_back');
  expect(w.store.listAgents(owner)).toEqual([]);
  expect([...w.secrets.map.values()]).not.toContain('made-up-answer');
  expect(w.store.countInbox(owner)).toBe(1);
});

it('both removed credential references survive a held cleanup and restart', async () => {
  const w = await house();
  const manifest = templates.parseTemplate(blob);
  const parameters = [...manifest.parameters, { ...field, key: 'repo', target: 'datasource' }];
  w.db.prepare("UPDATE agent_shares SET blob = ? WHERE id = 'share'").run(gzipSync(JSON.stringify({ ...manifest, parameters })));
  const observe = w.open();
  const put = w.secrets.put.bind(w.secrets);
  // What another connection saw on the operation as each secret was written: checked after, since Accept catches a throw here.
  const owned: Array<{ ref: string; recorded: unknown }> = [];
  vi.spyOn(w.secrets, 'put').mockImplementation(async (ref, value) => {
    const [importing] = observe.operationsWithStatus(['running']);
    owned.push({ ref, recorded: importing?.params.credentialRefs });
    await put(ref, value);
    if (ref.startsWith('data-source/')) throw new Error('key write acknowledgement failed');
  });
  const unavailable = vi.spyOn(w.secrets, 'delete').mockRejectedValue(new Error('storage offline'));
  const response = await w.f.inject({ method: 'POST', url: '/v1/inbox/share/accept', headers: { 'x-hatchabot-owner': owner },
    payload: { values: { garden_key: 'made-up-answer', repo: 'git@example.com:garden/notes.git' } } });
  expect(response.statusCode).toBe(500);
  expect(owned.map(o => o.ref.split('/')[0])).toEqual(['agent-env', 'data-source']);
  for (const { ref, recorded } of owned) expect(recorded ?? []).toContain(ref);
  const [held] = w.store.operationsWithStatus(['held']);
  const draft = held!.agentId!;
  const peer = testWorld({ store: w.open({ serving: true }), machine: w });
  const routes = await peer.register();
  const [env] = peer.store.listAgentEnv(draft);
  const [repo] = peer.store.listDataSources(draft);
  try {
    for (const path of [`env/${env!.id}`, `data-sources/${repo!.id}`]) {
      const removed = await peer.f.inject({ method: 'DELETE', url: `/v1/agents/${draft}/${path}`, headers: { 'x-hatchabot-owner': owner } });
      expect(removed.statusCode, removed.body).toBeLessThan(300);
    }
    expect(peer.store.listAgentEnv(draft)).toEqual([]);
    expect(peer.store.listDataSources(draft)).toEqual([]);
    expect(peer.store.dataSourceRemovals(draft).map(row => row.secretRef)).toContain(repo!.secretRef);
    for (const ref of [env!.secretRef, repo!.secretRef!]) expect(w.secrets.map.has(ref)).toBe(true);
  } finally { await routes.stop(); await peer.f.close(); }
  await w.f.close();
  w.db.close();
  const next = w.open();
  unavailable.mockRestore();
  await recoverOperation({ afterStart: () => {}, store: next, operations: quietOperations(next), opsDoor: NO_OPS_DOOR, providerForHost: () => w.provider, secrets: w.secrets, channel: w.channel as never }, held!.id, 'retry');
  expect(next.countInbox(owner)).toBe(1);
  for (const ref of [env!.secretRef, repo!.secretRef!]) expect(w.secrets.map.has(ref)).toBe(false);
});

it('a rolled-back draft keeps no private template content on its tombstone', async () => {
  const w = await house();
  const manifest = templates.parseTemplate(blob);
  const privateTemplate = { ...manifest, agent: { ...manifest.agent, persona: 'Tend {{plant}}', memberPersona: 'Garden instructions' },
    files: { 'SOUL.md': 'Tend {{plant}}' }, parameters: [...manifest.parameters, { key: 'plant', label: 'Plant', required: true, type: 'text', target: 'soul' }],
    schedules: [{ name: 'Garden reminder', message: 'Water the greenhouse.', everyMs: 3_600_000 }] };
  w.db.prepare("UPDATE agent_shares SET blob = ? WHERE id = 'share'").run(gzipSync(JSON.stringify(privateTemplate)));
  let id = '';
  vi.spyOn(w.secrets, 'put').mockImplementationOnce(async () => {
    const [draft] = w.store.listAgents(owner);
    id = draft!.id;
    expect(draft!.persona).toBe('Tend the private garden');
    throw new Error('storage offline');
  });
  const failed = await w.f.inject({ method: 'POST', url: '/v1/inbox/share/accept', headers: { 'x-hatchabot-owner': owner },
    payload: { values: { garden_key: 'made-up-answer', plant: 'the private garden' } } });
  expect(failed.body).toContain('storage offline');
  await w.f.close();
  w.db.close();
  const next = w.open();
  expect(next.countInbox(owner)).toBe(1);
  expect(next.getAgent(id)).toMatchObject({ state: 'DELETED', persona: '', paramValues: undefined, paramFiles: undefined });
  expect(next.rawDb().prepare('SELECT params, member_persona, pending_schedules FROM agents WHERE id = ?').get(id))
    .toEqual({ params: null, member_persona: null, pending_schedules: null });
  expect(next.getAgentSeed(id)).toEqual({});
  expect(filesReplacingCount(id)).toBe(0);
});

it('boot runs the saved setup request with the empty-bot-pool choice after Accept finishes its import', async () => {
  const build = queue.createRebuildQueue;
  vi.spyOn(queue, 'createRebuildQueue').mockImplementationOnce(deps => ({
    ...build(deps), kickProvision: () => { throw new SimulatedCrash(); },
  }));
  const w = await house();
  await w.secrets.put('ai/p1', 'made-up-source');
  Object.assign(w.channel, { provision: async () => { throw new ChannelSetupRequired('Choose a bot', 'test'); } });
  expect((await w.accept()).statusCode).toBe(500);
  await w.f.close();
  w.db.close();
  newBootForTests();
  const next = w.open();
  const [draft] = next.listAgents(owner);
  expect(draft).toMatchObject({ state: 'PROVISIONING', webOnlyIfNoBot: true });
  expect(next.listOperations([draft!.id])).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: 'import', status: 'succeeded' }), expect.objectContaining({ kind: 'provision', status: 'queued' }),
  ]));
  const later = testWorld({ store: next, machine: w });
  const routes = await later.register();
  try {
    markInterrupted(quietOperations(next));
    await reconcileAgents(next, w.providers, () => {}, { markedRunning: () => {} });
    await routes.resumeOperations();
    await vi.waitFor(() => expect(next.getAgent(draft!.id)).toMatchObject({ state: 'RUNNING', webOnly: true }));
    expect(next.listOperations([draft!.id]).filter(op => op.kind === 'provision').map(op => op.status)).toEqual(['succeeded']);
    expect(next.countInbox(owner)).toBe(0);
  } finally { await routes.stop(); await later.f.close(); }
});

it('interrupting the import outcome rolls the setup request and bot choice back together', async () => {
  const w = await house();
  const peer = w.open();
  const update = w.store.updateOperation.bind(w.store);
  let reached = false;
  vi.spyOn(w.store, 'updateOperation').mockImplementation((id, patch) => {
    const importing = w.store.getOperation(id);
    if (importing?.kind === 'import' && patch.status === 'succeeded') {
      const draft = importing.agentId!;
      expect(w.store.operationsWithStatus(['queued']).map(op => [op.kind, op.agentId])).toEqual([['provision', draft]]);
      expect(w.store.getAgent(draft)?.webOnlyIfNoBot).toBe(true);
      expect(peer.operationsWithStatus(['queued'])).toEqual([]);
      expect(peer.getAgent(draft)?.webOnlyIfNoBot).toBeUndefined();
      reached = true;
      throw new SimulatedCrash();
    }
    return update(id, patch);
  });
  expect((await w.accept()).statusCode).toBe(500);
  expect(reached).toBe(true);
  await w.f.close();
  w.db.close();
  newBootForTests();
  const next = w.open();
  await resumeOperations({ afterStart: () => {}, store: next, operations: quietOperations(next), opsDoor: NO_OPS_DOOR, providerForHost: () => w.provider, secrets: w.secrets, channel: w.channel as never });
  expect(next.operationsWithStatus(['queued'])).toEqual([]);
  expect(next.listAgents(owner)).toEqual([]);
  expect(next.countInbox(owner)).toBe(1);
});

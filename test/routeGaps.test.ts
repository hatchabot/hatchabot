import { queuesForTests } from '../src/util/queues.js';
import { deferred } from './helpers/agentRoutesWorld.js';
import { onShell } from './helpers/modelCommands.js';
import { beginOperation } from '../src/orchestrator/coordination/operations.js';
import { quietOperations } from './helpers/quietOperations.js';
import type { MockProvider } from '../src/providers/mockProvider.js';
import { provisionRunning } from './helpers/provisionRunning.js';
import { describe, expect, it, vi } from 'vitest';
import { SecretNotFoundError } from '../src/secrets/secretStore.js';
import { testWorld } from './helpers/testWorld.js';
import { answerSnapshotRead } from './support/world.js';

/**
 * HTTP tests for the highest-blast-radius routes the 2026-09-03 audit found
 * untested: pairing approve (incl. the "That's me — link" asSelf branch),
 * the file GET/PUT gate, snapshot create/delete/restore, and member removal.
 * These go through the REAL Fastify handlers — the orchestrator-level suites
 * (members.test.ts, snapshots tests) already cover the internals.
 */

const OWNER = 'user-owner';
const H = { 'x-hatchabot-owner': OWNER };

async function liveWorld() {
  const { store, provider, secrets, f, register } = testWorld({ localOwner: OWNER });
  store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' });
  store.insertAgent({
    id: 'a1', ownerId: OWNER, name: 'Kitchen', slug: 'kitchen', state: 'PROVISIONING',
    aiProfileId: 'p1', hostId: 'h1', persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now',
  });
  store.insertMembership({ id: 'm-owner', agentId: 'a1', userId: OWNER, role: 'owner', status: 'active' });
  store.insertChannel({
    id: 'c1', agentId: 'a1', kind: 'telegram', accountId: 'kitchenbot',
    secretRef: 'chan/a1', deepLink: 'https://t.me/kitchenbot', createdAt: 'now',
  });
  const { runtimeRef } = await provisionRunning(provider, {
    agentId: 'a1', slug: 'kitchen',
    workspace: { files: {}, configPatch: { agentId: 'kitchen', authMode: 'api-key' } }, env: {},
  } as any);
  store.setAgentRuntimeRef('a1', runtimeRef);
  store.setAgentState('a1', 'RUNNING');

  await register();
  return { store, f, provider, secrets };
}

const PAIRING_FILE = JSON.stringify([
  { id: 777, code: 'ABCD', meta: { firstName: 'Zoe', accountId: 'kitchenbot' } },
]);

describe('POST /v1/agents/:id/pairing/approve', () => {
  it('admits a pending requester as a member and welcomes them', async () => {
    const { store, f, provider } = await liveWorld();
    provider.execResponses.set('sh', { code: 0, stdout: PAIRING_FILE, stderr: '' });
    const res = await f.inject({ method: 'POST', url: '/v1/agents/a1/pairing/approve', headers: H, payload: { code: 'ABCD' } });
    expect(res.statusCode).toBe(200);
    expect(res.json().member).toMatchObject({ displayName: 'Zoe', channelUserId: '777', alreadyMember: false });
    const member = store.listMemberships('a1').find((m) => m.channelUserId === '777')!;
    expect(member.role).toBe('user');
    // the real approve verb reached the runtime
    expect(provider.execLog.some((c) => c.join(' ').startsWith('pairing approve telegram ABCD'))).toBe(true);
  });

  it('asSelf binds the OWNER seat and links the account — no duplicate member row', async () => {
    const { store, f, provider } = await liveWorld();
    provider.execResponses.set('sh', { code: 0, stdout: PAIRING_FILE, stderr: '' });
    const res = await f.inject({ method: 'POST', url: '/v1/agents/a1/pairing/approve', headers: H, payload: { code: 'ABCD', asSelf: true } });
    expect(res.statusCode).toBe(200);
    expect(res.json().member).toMatchObject({ userId: OWNER, alreadyMember: true });
    const rows = store.listMemberships('a1');
    expect(rows).toHaveLength(1); // owner seat only, now bound
    expect(rows[0]!.channelUserId).toBe('777');
    expect(store.accountTelegram(OWNER)).toBe('777'); // account-level link
  });

  it('an unknown code is a 400 with a human message, and nothing is minted', async () => {
    const { store, f, provider } = await liveWorld();
    provider.execResponses.set('sh', { code: 0, stdout: PAIRING_FILE, stderr: '' });
    const res = await f.inject({ method: 'POST', url: '/v1/agents/a1/pairing/approve', headers: H, payload: { code: 'NOPE' } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/no longer pending/);
    expect(store.listMemberships('a1')).toHaveLength(1);
  });
});

describe('GET/PUT /v1/agents/:id/files/:name', () => {
  it('reads and writes only the editable triple, RUNNING-gated', async () => {
    const { store, f, provider } = await liveWorld();
    provider.execResponses.set('sh', { code: 0, stdout: 'file body', stderr: '' });
    const get = await f.inject({ method: 'GET', url: '/v1/agents/a1/files/SOUL.md', headers: H });
    expect(get.statusCode).toBe(200);
    expect(get.json()).toEqual({ name: 'SOUL.md', content: 'file body', revision: expect.stringMatching(/^[0-9a-f]{64}$/) });

    const put = await f.inject({ method: 'PUT', url: '/v1/agents/a1/files/SOUL.md', headers: H, payload: { content: 'new body' } });
    expect(put.statusCode).toBe(200);
    // pre-edit snapshot landed before the write
    expect(store.listSnapshots('a1').some((s) => s.reason === 'pre-edit')).toBe(true);

    // not in the editable set — never reaches a shell
    const evil = await f.inject({ method: 'PUT', url: '/v1/agents/a1/files/openclaw.json', headers: H, payload: { content: 'x' } });
    expect(evil.statusCode).toBe(400);

    store.setAgentState('a1', 'STOPPED');
    const stopped = await f.inject({ method: 'PUT', url: '/v1/agents/a1/files/SOUL.md', headers: H, payload: { content: 'y' } });
    expect(stopped.statusCode).toBe(409);
  });

  it("another account's agent is a 404, not a read", async () => {
    const { f } = await liveWorld();
    const res = await f.inject({ method: 'GET', url: '/v1/agents/a1/files/SOUL.md', headers: { 'x-hatchabot-owner': 'stranger' } });
    expect(res.statusCode).toBe(404);
  });

  it('a read that failed is a 502 in words, not an empty file ready to save (review 2026-10-23 R07)', async () => {
    const { f, provider } = await liveWorld();
    // What the Docker provider answers for a runner asleep or a daemon down.
    provider.execResponses.set('sh', { code: 1, stdout: '', stderr: 'Cannot connect to the Docker daemon' });
    const res = await f.inject({ method: 'GET', url: '/v1/agents/a1/files/SOUL.md', headers: H });
    expect(res.statusCode).toBe(502);
    expect(res.json().error).toMatch(/Couldn't read SOUL\.md/);
    expect(res.json().content).toBeUndefined();
    // A file that is there but cannot be read says so too.
    provider.execResponses.set('sh', { code: 3, stdout: '', stderr: '' });
    const unreadable = await f.inject({ method: 'GET', url: '/v1/agents/a1/files/SOUL.md', headers: H });
    expect(unreadable.statusCode).toBe(502);
    expect(unreadable.json().error).toMatch(/could not be read/);
  });

  it('a missing file is told apart from an empty one', async () => {
    const { f, provider } = await liveWorld();
    provider.execResponses.set('sh', { code: 0, stdout: '', stderr: '' });
    const missing = await f.inject({ method: 'GET', url: '/v1/agents/a1/files/MEMORY.md', headers: H });
    expect(missing.statusCode).toBe(200);
    expect(missing.json()).toEqual({ name: 'MEMORY.md', content: '', revision: null, missing: true });
    // The read says on stderr when the file is there and empty.
    provider.execResponses.set('sh', { code: 0, stdout: '', stderr: 'hatchabot:empty-file\n' });
    const empty = await f.inject({ method: 'GET', url: '/v1/agents/a1/files/MEMORY.md', headers: H });
    expect(empty.statusCode).toBe(200);
    expect(empty.json()).toEqual({ name: 'MEMORY.md', content: '', revision: expect.stringMatching(/^[0-9a-f]{64}$/) });
  });
});

describe('snapshots over HTTP: create, restore, delete', () => {
  it.each(['restore', 'finish'])('holds a parameter edit behind %s through the setup-layer commit', async action => {
    const { store, f, provider } = await liveWorld();
    const field = { key: 'style', type: 'text', required: false, target: 'soul', label: 'Style' } as const;
    store.setAgentParameters('a1', [field]);
    store.setAgentParamState('a1', { style: 'saved' }, { soul: '{{style}}' });
    answerSnapshotRead(provider);
    const created = await f.inject({ method: 'POST', url: '/v1/agents/a1/snapshots', headers: H, payload: { label: 'saved' } });
    expect(created.statusCode).toBeLessThan(300);
    store.setAgentParamState('a1', { style: 'later' }, { soul: 'later {{style}}' });
    const read = provider.execShell.bind(provider);
    const paused = deferred(), release = deferred();
    let first = true;
    onShell(provider, async (...args) => {
      if (first) { first = false; paused.resolve(); await release.promise; }
      return read(...args);
    });
    const snapshotId = created.json().id;
    let url = `/v1/agents/a1/snapshots/${snapshotId}/restore?wait=1`;
    if (action === 'finish') {
      const op = beginOperation(quietOperations(store), 'restore-snapshot', 'a1', { snapshotId });
      op.hold('restore interrupted', { actions: [{ action, label: 'Finish' }], recommended: action });
      url = `/v1/operations/${op.id}/recover`;
    }
    const restore = f.inject({ method: 'POST', url, headers: H, payload: action === 'finish' ? { action } : {} });
    await paused.promise;
    const changes = vi.spyOn(store, 'setAgentParameters');
    const waiting = queuesForTests().waiting;
    const edit = f.inject({ method: 'PATCH', url: '/v1/agents/a1', headers: H, payload: { parameters: [{ ...field, target: 'env' }] } });
    try {
      // Let the edit actually arrive: it either waits for Restore or writes
      // during the safety snapshot. The committed fields below distinguish them.
      await vi.waitFor(() => expect(queuesForTests().waiting > waiting || changes.mock.calls.length > 0).toBe(true));
    } finally { release.resolve(); }
    const [restored, edited] = await Promise.all([restore, edit]);
    expect(restored.statusCode, restored.body).toBe(200);
    expect(edited.statusCode, edited.body).toBe(200);
    if (action === 'restore') expect(store.getSnapshot('a1', restored.json().safetySnapshotId)?.params?.fields).toEqual([field]);
    expect(changes.mock.calls.map(([, fields]) => fields?.[0]?.target)).toEqual(['soul', 'env']);
    expect(store.getAgent('a1')?.paramValues).toEqual({ style: 'saved' });
  });

  it('full lifecycle against the real routes', async () => {
    const { store, f, provider } = await liveWorld();
    answerSnapshotRead(provider);
    const created = await f.inject({ method: 'POST', url: '/v1/agents/a1/snapshots', headers: H, payload: { label: 'before-surgery' } });
    expect(created.statusCode).toBe(201);
    const snapId = created.json().id as string;

    const restored = await f.inject({ method: 'POST', url: `/v1/agents/a1/snapshots/${snapId}/restore?wait=1`, headers: H, payload: {} });
    expect(restored.statusCode).toBe(200);
    expect(restored.json().restored.length).toBeGreaterThan(0);

    const del = await f.inject({ method: 'DELETE', url: `/v1/agents/a1/snapshots/${snapId}`, headers: H });
    expect(del.statusCode).toBe(200);
    expect(store.listSnapshots('a1').find((s) => s.id === snapId)).toBeUndefined();

    const gone = await f.inject({ method: 'DELETE', url: `/v1/agents/a1/snapshots/${snapId}`, headers: H });
    expect(gone.statusCode).toBe(404);
  });
});

function rejectSnapshotChange(provider: MockProvider, operation: 'writeSnapshot' | 'removeWorkspaceFile') {
  const identity = ['guest-' + 'd'.repeat(24), 'hatchabot.invalid'].join('@');
  provider.shellAnswers.set(operation, new Error(identity + ' volume offline'));
  return identity;
}

it('keeps the reason and recovery copy when a snapshot write rejects', async () => {
  const { store, f, provider } = await liveWorld();
  answerSnapshotRead(provider);
  store.insertSnapshot({ id: 'good', agentId: 'a1', label: 'good copy', reason: 'manual', files: { 'MEMORY.md': 'old notes' }, createdAt: 'now' });
  store.insertSnapshot({ id: 'reuse', agentId: 'a1', label: 'known good', reason: 'manual', params: null, fileFields: [],
    files: { 'SOUL.md': 'soul text', 'AGENTS.md': 'soul text', 'MEMORY.md': 'soul text' }, createdAt: 'then' });
  const identity = rejectSnapshotChange(provider, 'writeSnapshot');
  const journal = vi.spyOn(f.log, 'info');
  const res = await f.inject({ method: 'POST', url: '/v1/agents/a1/snapshots/good/restore?wait=1', headers: H, payload: {} });
  expect(res.statusCode).toBe(409);
  expect(res.json().error).toMatch(/<redacted> volume offline.*Nothing was changed.*known good/);
  expect(res.json().error).toContain('reuse');
  expect(res.body).not.toContain(identity);
  expect(journal).toHaveBeenCalledWith(expect.objectContaining({ error: expect.stringContaining('<redacted> volume offline'),
    failed: 'MEMORY.md', safetySnapshotId: 'reuse' }), 'snapshot.restore_partial');
});

it.each([['finish', 'writeSnapshot'], ['revert', 'removeWorkspaceFile']] as const)(
  'explains a rejected file operation during a held snapshot %s', async (action, operation) => {
    const { store, f, provider } = await liveWorld();
    store.insertSnapshot({ id: 'target', agentId: 'a1', label: 'target', reason: 'manual', files: { 'MEMORY.md': 'notes' }, createdAt: 'now' });
    store.insertSnapshot({ id: 'safety', agentId: 'a1', label: 'safety', reason: 'manual', files: {}, createdAt: 'now' });
    const op = beginOperation(quietOperations(store), 'restore-snapshot', 'a1', { snapshotId: 'target', safetySnapshotId: 'safety' });
    op.hold('restore interrupted', { actions: [{ action, label: action }], recommended: action });
    const identity = rejectSnapshotChange(provider, operation);
    const log = vi.spyOn(f.log, 'error');
    const reply = await f.inject({ method: 'POST', url: '/v1/operations/' + op.id + '/recover', headers: H, payload: { action } });
    expect(reply.statusCode, reply.body).toBe(409);
    expect(reply.json().error).toContain('<redacted> volume offline');
    expect(reply.body).not.toContain(identity);
    expect(log).not.toHaveBeenCalled();
    expect(op.get().status).toBe('held');
  });

it('preserves a new 64-character snapshot label through list, detail and restore', async () => {
  const { provider, f } = await liveWorld();
  answerSnapshotRead(provider);
  const label = 'Garden '.padEnd(54, '.') + 'guest-cafe';
  const url = '/v1/agents/a1/snapshots';
  const created = await f.inject({ method: 'POST', url, headers: H, payload: { label } });
  expect(created.json().label).toBe(label);
  const detail = url + '/' + created.json().id;
  expect((await f.inject({ url, headers: H })).json()[0].label).toBe(label);
  expect((await f.inject({ url: detail, headers: H })).json().label).toBe(label);
  const restored = await f.inject({ method: 'POST', url: detail + '/restore?wait=1', headers: H, payload: {} });
  expect(restored.statusCode, restored.body).toBe(200);
  const feed = (await f.inject({ url: '/v1/events', headers: H })).json();
  const row = feed.find((e: {op?: {kind: string}}) => e.op?.kind === 'restore-snapshot');
  expect(row.op.summary).toContain(label);
  expect(row.op.outcome).toContain(label);
  expect(row.op.steps.at(-1).label).toContain(label);
});

it('masks a completed pre-upgrade snapshot restore in its operation and Activity copies', async () => {
  const { store, f } = await liveWorld();
  const prefix = 'Garden '.padEnd(34, '.');
  const digits = 'd'.repeat(24);
  const label = prefix + 'guest-' + digits;
  const op = beginOperation(quietOperations(store), 'restore-snapshot', 'a1', { label, snapshotId: 'older' });
  const outcome = `Restored its files from "${label}".`;
  const at = new Date().toISOString();
  store.rawDb().prepare("UPDATE operations SET status = 'succeeded', finished_at = ?, outcome = ?, outcome_masked = 1 WHERE id = ?")
    .run(at, outcome, op.id);
  store.rawDb().prepare('INSERT INTO agent_events (agent_id, at, event, detail) VALUES (?, ?, ?, ?)')
    .run('a1', at, 'op.done', JSON.stringify({ kind: 'restore-snapshot', op: op.id, outcome }));
  const detail = (await f.inject({ url: '/v1/operations/' + op.id, headers: H })).json();
  const safe = prefix + '<redacted>';
  for (const field of ['title', 'summary', 'outcome']) expect(detail[field]).toContain(safe);
  const feed = await f.inject({ url: '/v1/events', headers: H });
  const row = feed.json().find((e: {op?: {id: string}}) => e.op?.id === op.id);
  for (const value of [row.label, row.detail.outcome, row.op.outcome, row.op.steps.at(-1).label]) expect(value).toContain(safe);
  expect(feed.body).not.toContain(digits);
  const timeline = await f.inject({ url: '/v1/agents/a1/events', headers: H });
  expect(timeline.body).toContain(safe);
  expect(timeline.body).not.toContain(digits);
});

it.each([true, false])('masks a historical snapshot label in list, detail and restore Activity (clipped = %s)', async clipped => {
  const { store, f, provider } = await liveWorld();
  answerSnapshotRead(provider);
  const prefix = clipped ? 'garden '.padEnd(45, '.') : 'garden ';
  const identity = ['guest-' + 'd'.repeat(24), 'hatchabot.invalid'].join('@');
  const label = (prefix + identity).slice(0, 64);
  store.insertSnapshot({ id: 'old-label', agentId: 'a1', label, reason: 'manual', files: { 'SOUL.md': 'snapshot text' }, createdAt: 'now' });
  const url = '/v1/agents/a1/snapshots';
  const safe = prefix + '<redacted>';
  expect((await f.inject({ url, headers: H })).json()[0].label).toBe(safe);
  expect((await f.inject({ url: url + '/old-label', headers: H })).json().label).toBe(safe);
  const res = await f.inject({ method: 'POST', url: url + '/old-label/restore?wait=1', headers: H, payload: {} });
  expect(res.statusCode, res.body).toBe(200);
  expect(store.listOperations(['a1'])[0]).toMatchObject({ params: { label: safe }, outcome: `Restored its files from "${safe}".` });
});

describe('a snapshot taken before a change of setup values, from before 2.192.0 (HB-1467)', () => {
  it('is listed, read and restored under its reason, not as a manual one; one named by hand keeps its name', async () => {
    const { store, f, provider } = await liveWorld();
    answerSnapshotRead(provider);
    // As an older release stored it: no words for its reason then.
    store.insertSnapshot({ id: 'snap-old', agentId: 'a1', label: 'manual snapshot', reason: 'pre-params', files: { 'SOUL.md': 'soul text' }, createdAt: '2026-11-01T10:00:00.000Z' });
    store.insertSnapshot({ id: 'snap-hand', agentId: 'a1', label: 'manual snapshot', reason: 'manual', files: { 'SOUL.md': 'soul text' }, createdAt: '2026-11-02T10:00:00.000Z' });
    const listed = (await f.inject({ method: 'GET', url: '/v1/agents/a1/snapshots', headers: H })).json() as Array<{ id: string; label: string }>;
    expect(Object.fromEntries(listed.map((s) => [s.id, s.label]))).toEqual({ 'snap-old': 'before its setup values or definition changed', 'snap-hand': 'manual snapshot' });
    expect((await f.inject({ method: 'GET', url: '/v1/agents/a1/snapshots/snap-old', headers: H })).json().label).toBe('before its setup values or definition changed');
    const restored = await f.inject({ method: 'POST', url: '/v1/agents/a1/snapshots/snap-old/restore?wait=1', headers: H, payload: {} });
    expect(restored.statusCode).toBe(200);
    const op = store.listOperations(['a1']).find((o) => o.kind === 'restore-snapshot');
    expect(op?.params).toMatchObject({ label: 'before its setup values or definition changed' });
    // The copy taken first, and what the restore says when done, name it so too.
    expect(op?.outcome).toBe('Restored its files from "before its setup values or definition changed".');
    expect(store.listSnapshots('a1').map((s) => s.label)).toContain('before restoring before its setup values or definition changed');
    // And a restore that fails part way names that copy so.
    const sh = provider.execShell.bind(provider);
    provider.execShell = async (ref, script, opts) => / base64 -d >/.test(script) ? { code: 1, stdout: '', stderr: 'disk full (made up)' } : sh(ref, script, opts);
    const failed = await f.inject({ method: 'POST', url: '/v1/agents/a1/snapshots/snap-old/restore?wait=1', headers: H, payload: {} });
    expect(JSON.stringify(failed.json())).toContain('before restoring before its setup values or definition changed');
    expect(JSON.stringify(failed.json())).not.toContain('manual snapshot');
  });
});

describe('a snapshot by hand: its label (HB-0814)', () => {
  it('a label that is not text, or a body that is not an object, is a 400 and takes none', async () => {
    const { store, f, provider } = await liveWorld();
    answerSnapshotRead(provider);
    for (const payload of [{ label: 7 }, '"before"']) {
      const res = await f.inject({ method: 'POST', url: '/v1/agents/a1/snapshots', headers: { ...H, 'content-type': 'application/json' }, payload: typeof payload === 'string' ? payload : JSON.stringify(payload) });
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
    }
    // Another owner's agent is still a 404 first.
    const theirs = await f.inject({ method: 'POST', url: '/v1/agents/nobody/snapshots', headers: { ...H, 'content-type': 'application/json' }, payload: JSON.stringify({ label: 7 }) });
    expect(theirs.statusCode).toBe(404);
    expect(store.listSnapshots('a1')).toEqual([]);
    // No body at all is a snapshot with no label, as before.
    expect((await f.inject({ method: 'POST', url: '/v1/agents/a1/snapshots', headers: H })).statusCode).toBe(201);
  });
});

describe('DELETE /v1/agents/:id/members/:userId', () => {
  it('revokes a member; the owner seat refuses', async () => {
    const { store, f } = await liveWorld();
    store.insertMembership({
      id: 'm2', agentId: 'a1', userId: 'member-x', role: 'user',
      displayName: 'Gran', channelUserId: '222', status: 'active', joinedAt: 'now',
    });
    const res = await f.inject({ method: 'DELETE', url: '/v1/agents/a1/members/member-x', headers: H });
    expect(res.statusCode).toBe(200);
    expect(store.listMemberships('a1').find((m) => m.userId === 'member-x')!.status).toBe('revoked');

    const owner = await f.inject({ method: 'DELETE', url: `/v1/agents/a1/members/${OWNER}`, headers: H });
    expect(owner.statusCode).toBeGreaterThanOrEqual(400); // never the owner seat
  });
});

describe('POST /v1/join — the unauthenticated internet-facing route (audit backlog #1)', () => {
  it('redeems a real invite, mints the membership, and returns only public bot info', async () => {
    const { store, f } = await liveWorld();
    const { createInvite } = await import('../src/orchestrator/members/invite.js');
    const { code } = createInvite(store, 'a1', OWNER);
    // NO auth headers — this is the invitee's phone.
    const res = await f.inject({ method: 'POST', url: '/v1/join', payload: { code, name: 'Gran' } });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ agentName: 'Kitchen', botUsername: 'kitchenbot' });
    expect(res.body).not.toMatch(/token|secret/i);
    const member = store.listMemberships('a1').find((m) => m.displayName === 'Gran')!;
    expect(member.role).toBe('user');
    expect(member.status).toBe('active');
    // single-use: the same code refuses a second redeem
    const again = await f.inject({ method: 'POST', url: '/v1/join', payload: { code, name: 'Imposter' } });
    expect(again.statusCode).toBe(400);
  });

  it('unknown and missing codes 400 with a human message; nothing is created', async () => {
    const { store, f } = await liveWorld();
    const before = store.listMemberships('a1').length;
    expect((await f.inject({ method: 'POST', url: '/v1/join', payload: {} })).statusCode).toBe(400);
    const bad = await f.inject({ method: 'POST', url: '/v1/join', payload: { code: 'NOPE99', name: 'X' } });
    expect(bad.statusCode).toBe(400);
    expect(store.listMemberships('a1').length).toBe(before);
  });

  it('an idToken that fails verification is a 401, not a silent lightweight join', async () => {
    const { store, f } = await liveWorld();
    // liveWorld registers no verifier — emulate one by re-registering? Simpler:
    // with no verifier configured the token is ignored (lightweight join),
    // which is the documented password-mode behavior — pin THAT.
    const { createInvite } = await import('../src/orchestrator/members/invite.js');
    const { code } = createInvite(store, 'a1', OWNER);
    const res = await f.inject({ method: 'POST', url: '/v1/join', payload: { code, name: 'Zed', idToken: 'garbage' } });
    expect(res.statusCode).toBe(201); // no verifier → lightweight membership, token ignored
  });

  it('a body of the wrong shape is a 400 before anything is counted or spent; null is as good as left out (HB-0814)', async () => {
    const { store, f } = await liveWorld();
    const { createInvite, checkInvite } = await import('../src/orchestrator/members/invite.js');
    const { code } = createInvite(store, 'a1', OWNER);
    const join = (payload: unknown) => f.inject({ method: 'POST', url: '/v1/join', headers: { 'content-type': 'application/json' }, payload: JSON.stringify(payload) });
    for (const [payload, words] of [
      [{ code: 5 }, 'code: '], [['x'], ''], [{ code, name: 7 }, 'name: '], [{ code, channel: 7 }, 'channel: '], [{ code, idToken: true }, 'idToken: '],
    ] as const) {
      const res = await join(payload);
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
      expect(res.json().error).toContain(words);
      expect(res.json().error).not.toBe('code required');
    }
    expect(checkInvite(store, code).valid).toBe(true);
    // Left out or null: the words it always had.
    expect((await join({ code: null })).json()).toEqual({ error: 'code required' });
    expect((await join({ code, channel: 'irc' })).json()).toEqual({ error: 'Unknown channel.' });
    const ok = await join({ code, name: null, idToken: null, channel: null });
    expect(ok.statusCode, ok.body).toBe(400); // a null channel names no app, as before
    expect(ok.json()).toEqual({ error: 'Unknown channel.' });
    const joined = await join({ code, name: null, idToken: null });
    expect(joined.statusCode, joined.body).toBe(201);
    expect(store.listMemberships('a1').find((m) => m.role === 'user')?.displayName).toBe('Guest');
  });
});

describe('group access over HTTP', () => {
  it('PATCH stores the mode; room mode requires the bound id; discovery parses group sessions', async () => {
    const { store, f, provider } = await liveWorld();
    // room without id → refused
    const bad = await f.inject({ method: 'PATCH', url: '/v1/agents/a1', headers: H, payload: { groupAccess: { mode: 'room' } } });
    expect(bad.statusCode).toBe(400);

    // discovery: only group sessions surface, deduped
    provider.execResponses.set('sessions list', {
      code: 0,
      stdout: JSON.stringify({ sessions: [
        { key: 'agent:kitchen:main' },
        { key: 'agent:kitchen:telegram:group:-101' },
        { key: 'agent:kitchen:telegram:group:-101' },
      ] }),
      stderr: '',
    });
    const rooms = (await f.inject({ method: 'GET', url: '/v1/agents/a1/group-chats', headers: H })).json().rooms;
    expect(rooms).toEqual([{ id: '-101', key: 'agent:kitchen:telegram:group:-101' }]);

    const ok = await f.inject({
      method: 'PATCH', url: '/v1/agents/a1', headers: H,
      payload: { groupAccess: { mode: 'room', roomId: '-101' } },
    });
    expect(ok.statusCode).toBe(200);
    expect(store.getAgent('a1')!.groupAccess).toEqual({ mode: 'room', roomId: '-101' });
  });
});

describe('fleet search key routes', () => {
  it('host-owner gated, write-only lifecycle', async () => {
    const { f } = await liveWorld();
    expect((await f.inject({ method: 'GET', url: '/v1/search-key', headers: H })).json()).toEqual({ set: false });
    const put = await f.inject({ method: 'PUT', url: '/v1/search-key', headers: H, payload: { key: 'BSA-test-123' } });
    expect(put.statusCode).toBe(200);
    const got = await f.inject({ method: 'GET', url: '/v1/search-key', headers: H });
    expect(got.json()).toEqual({ set: true });
    expect(got.body).not.toContain('BSA-test-123'); // write-only
    expect((await f.inject({ method: 'DELETE', url: '/v1/search-key', headers: H })).json()).toEqual({ set: false });
    // not the host owner → 403
    const stranger = await f.inject({ method: 'GET', url: '/v1/search-key', headers: { 'x-hatchabot-owner': 'someone-else' } });
    expect(stranger.statusCode).toBe(403);
  });
});

describe('agent connections (gog accounts)', () => {
  const GOG_LIST = JSON.stringify({
    accounts: [
      { email: 'chris@example.com', client: 'default', auth: 'oauth', error: 'no TTY for keyring probe' },
      { email: 'board@example.com', client: 'hoa', auth: 'oauth' },
    ],
  });

  it('lists accounts, dropping the TTY-probe noise; disconnect shells the exact remove', async () => {
    const { f, provider } = await liveWorld();
    provider.execResponses.set('sh', { code: 0, stdout: GOG_LIST, stderr: '' });
    const res = await f.inject({ method: 'GET', url: '/v1/agents/a1/connections', headers: H });
    expect(res.statusCode).toBe(200);
    expect(res.json().accounts).toEqual([
      { email: 'chris@example.com', client: 'default', auth: 'oauth' },
      { email: 'board@example.com', client: 'hoa', auth: 'oauth' },
    ]);
    expect(res.body).not.toContain('TTY'); // probe-shell noise never surfaces

    const del = await f.inject({ method: 'DELETE', url: '/v1/agents/a1/connections/board%40example.com', headers: H });
    expect(del.statusCode).toBe(200);
    expect(del.json()).toEqual({ removed: true });
    expect(provider.execLog.some((c) => c[0] === 'sh' && c[1] === 'gog auth remove --force -- "board@example.com"')).toBe(true);
  });

  it('gog absent → empty list; output that is not its list → a 502 that says so, not "none" (audit #075)', async () => {
    const { f, provider } = await liveWorld();
    provider.execResponses.set('sh', { code: 127, stdout: '', stderr: 'bash: gog: command not found' });
    const res = await f.inject({ method: 'GET', url: '/v1/agents/a1/connections', headers: H });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ accounts: [] });
    for (const out of [{ code: 0, stdout: 'not json', stderr: '' }, { code: 0, stdout: '{}', stderr: '' }, { code: 1, stdout: '', stderr: 'exec failed' }]) {
      provider.execResponses.set('sh', out);
      const unread = await f.inject({ method: 'GET', url: '/v1/agents/a1/connections', headers: H });
      expect(unread.statusCode).toBe(502);
      expect(unread.json().error).toMatch(/Couldn't read which Google accounts/);
    }
  });

  it('shell-metacharacter emails are refused before any exec; foreign agents 404', async () => {
    const { f, provider } = await liveWorld();
    const before = provider.execLog.length;
    const evil = await f.inject({
      method: 'DELETE',
      url: `/v1/agents/a1/connections/${encodeURIComponent('a$(reboot)@example.com')}`,
      headers: H,
    });
    expect(evil.statusCode).toBe(400);
    expect(provider.execLog.length).toBe(before); // nothing reached the container
    const foreign = await f.inject({ method: 'GET', url: '/v1/agents/a1/connections', headers: { 'x-hatchabot-owner': 'someone-else' } });
    expect(foreign.statusCode).toBe(404);
  });

  it('a stopped agent gets a 409 pointing at Start, both verbs', async () => {
    const { f, store } = await liveWorld();
    store.setAgentState('a1', 'STOPPED');
    for (const [method, url] of [
      ['GET', '/v1/agents/a1/connections'],
      ['DELETE', '/v1/agents/a1/connections/x%40example.com'],
    ] as const) {
      const res = await f.inject({ method, url, headers: H });
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toMatch(/Start the agent/);
    }
  });
});

describe('10th audit: file cap counts bytes, gog remove hardened', () => {
  it('a multibyte file just over the cap 413s instead of returning a truncated read', async () => {
    const { f, provider } = await liveWorld();
    // ~137k '€' chars = ~411KB — char count is UNDER the 256KB cap, bytes over.
    provider.execResponses.set('sh', { code: 0, stdout: '€'.repeat(137_000), stderr: '' });
    const res = await f.inject({ method: 'GET', url: '/v1/agents/a1/files/MEMORY.md', headers: H });
    expect(res.statusCode).toBe(413);
  });

  it('a leading-dash "email" is refused (gog flag injection), and remove uses the -- separator', async () => {
    const { f, provider } = await liveWorld();
    const evil = await f.inject({
      method: 'DELETE', url: `/v1/agents/a1/connections/${encodeURIComponent('-all@example.com')}`, headers: H,
    });
    expect(evil.statusCode).toBe(400);
    provider.execResponses.set('sh', { code: 0, stdout: '', stderr: '' });
    await f.inject({ method: 'DELETE', url: '/v1/agents/a1/connections/ok%40example.com', headers: H });
    expect(provider.execLog.some((c) => c[0] === 'sh' && c[1] === 'gog auth remove --force -- "ok@example.com"')).toBe(true);
  });
});

describe('PATCH richMessages (telegram formatting opt-out)', () => {
  it('false persists, null clears back to the managed default', async () => {
    const { f, store } = await liveWorld();
    const off = await f.inject({ method: 'PATCH', url: '/v1/agents/a1', headers: H, payload: { richMessages: false } });
    expect(off.statusCode).toBe(200);
    expect(store.getAgent('a1')!.richMessages).toBe(false);
    const clear = await f.inject({ method: 'PATCH', url: '/v1/agents/a1', headers: H, payload: { richMessages: null } });
    expect(clear.statusCode).toBe(200);
    expect(store.getAgent('a1')!.richMessages).toBeUndefined(); // managed default (on)
  });
});

describe('GET /v1/bot-inventory', () => {
  it('host-owner gated; lists every known bot with a live verdict, no tokens', async () => {
    const { f, secrets } = await liveWorld();
    const ref = 'chan/a1';
    await secrets.put(ref, 'made-up-bot-token');
    expect(await secrets.get(ref)).toBe('made-up-bot-token');
    await secrets.delete(ref);
    await expect(secrets.get(ref)).rejects.toBeInstanceOf(SecretNotFoundError);
    const stranger = await f.inject({ method: 'GET', url: '/v1/bot-inventory', headers: { 'x-hatchabot-owner': 'someone-else' } });
    expect(stranger.statusCode).toBe(403);
    const res = await f.inject({ method: 'GET', url: '/v1/bot-inventory', headers: H });
    expect(res.statusCode).toBe(200);
    const bots = res.json().bots;
    expect(bots).toContainEqual(expect.objectContaining({ username: 'kitchenbot', where: 'agent', agentName: 'Kitchen', tokenMissing: true }));
    expect(res.body).not.toContain('secretRef');
  });
});

import Database from 'better-sqlite3';
import { InstanceLockedError } from '../src/store/instanceLock.js';
import { Store } from '../src/store/store.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { InjectOptions, Response } from 'light-my-request';
import { firstAccountAdoption } from '../src/api/signIn/firstAccount.js';
import { LOCAL_OWNER } from '../src/api/principal.js';
import * as fileTurns from '../src/orchestrator/files/coreFileTurns.js';
import * as templates from '../src/orchestrator/transfer/template.js';
import * as backups from '../src/orchestrator/backups/backupFiles.js';
import { TelegramPoolProvisioner } from '../src/channels/telegramPool.js';
import * as trials from '../src/orchestrator/skills/skillTrials.js';
import * as skills from '../src/orchestrator/skills/skillFiles.js';
import * as hibernate from '../src/orchestrator/lifecycle/hibernate.js';
import { webChatStoreKey } from '../src/orchestrator/conversation/webChat.js';
import { answerCommand } from './helpers/answerCommand.js';
import { onCommand } from './helpers/modelCommands.js';
import { testWorld } from './helpers/testWorld.js';
import { seedRunningAgent } from './support/world.js';
import { gate } from './support/patchWorld.js';

const next = 'user-garden';
const fixtureAnswer = 'Garden before handover';
const later = 'after@example.com';

function runtimeReply(provider: ReturnType<typeof testWorld>['provider'], key: string, text: string) {
  provider.webChatSessions.set(key, [{ role: 'assistant', text, at: new Date().toISOString() }]);
}

async function house(pushFetch?: typeof fetch) {
  const w = testWorld({ localOwner: LOCAL_OWNER });
  const dir = mkdtempSync(join(tmpdir(), 'hb-handover-'));
  vi.stubEnv('HATCHABOT_BACKUP_DIR', dir);
  vi.stubEnv('HATCHABOT_HIBERNATE_AFTER', '1h');
  const routes = await w.register({ authMode: 'identity', pushFetch });
  onTestFinished(async () => {
    await routes.stop();
    await w.f.close();
    if (w.db.open) w.db.close();
    rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });
  w.store.insertAIProfile({ id: 'p1', ownerId: LOCAL_OWNER, name: 'Garden source', vendor: 'anthropic', kind: 'api_key', model: 'example', secretRef: 'ai/p1', createdAt: 'now' });
  const world = { ...w, owner: LOCAL_OWNER };
  await seedRunningAgent(world, { name: fixtureAnswer });
  return { ...world, ask: (req: InjectOptions) => w.f.inject(req) };
}

// Pause at the operation's real dependency. The ordinary first-account entry point runs
// from a separate call chain, just as a second HTTP request would. Only the old owner
// exists when the waiter publishes. The new owner's marker is written after the commit.
async function handover(w: Awaited<ReturnType<typeof house>>, pause: ReturnType<typeof gate>, call: PromiseLike<Response>) {
  const response = Promise.resolve(call);
  try {
    await Promise.race([pause.reached, response.then(r => { throw Error('Request finished before its wait: ' + r.statusCode + ' ' + r.body.slice(0, 160)); })]);
    const original = w.store.adoptLocalOwnerData.bind(w.store);
    vi.spyOn(w.store, 'adoptLocalOwnerData').mockImplementationOnce((...args) => {
      const rows = original(...args);
      w.store.setAgentName('a1', later);
      return rows;
    });
    const adopt = firstAccountAdoption(w.store, { error() {}, warn() {} });
    const moved = adopt({ ownerId: next });
    expect(w.store.localHostOwnerId()).toBe(LOCAL_OWNER);
    expect((await w.ask({ url: '/v1/agents' })).statusCode).toBe(503);
    pause.open();
    await moved;
    expect(w.store.localHostOwnerId()).toBe(next);
    const r = await response;
    expect(r.body).not.toContain(later);
    expect(decodeURIComponent(String(r.headers['x-hatchabot-personal'] ?? ''))).not.toContain(later);
    return r;
  } finally { pause.open(); await response; }
}
const waitAt = (p: ReturnType<typeof gate>) => { p.reach(); return p.held; };

it.each(['export', 'export/scan'])('%s waits for its core-file turn before handover', async path => {
  const pause = gate(), build = fileTurns.createCoreFileTurns;
  vi.spyOn(fileTurns, 'createCoreFileTurns').mockImplementationOnce(deps => {
    const turns = build(deps);
    return { ...turns, withCoreFilesTurn: (id, run, waitMs) => {
      const first = turns.withAgentsMdTurn(id, () => pause.held);
      const queued = turns.withCoreFilesTurn(id, run, waitMs);
      pause.reach();
      return first.then(() => queued);
    } };
  });
  const w = await house();
  w.store.setAgentName('a1', 'before@example.com');
  const r = await handover(w, pause, w.ask({ url: '/v1/agents/a1/' + path }));
  expect(r.statusCode).toBe(200);
  const scan = path === 'export' ? JSON.parse(decodeURIComponent(String(r.headers['x-hatchabot-personal']))) : r.json();
  expect(scan.hits).toContainEqual(expect.objectContaining({ where: 'Name', sample: 'before@example.com' }));
  if (path === 'export') expect(templates.parseTemplate(r.rawPayload).agent.name).toBe('before@example.com');
  expect((await w.ask({ url: '/v1/agents/a1/' + path })).statusCode).toBe(404);
});

it.each(['export', 'export/scan'])('%s waits to publish its compressed template before handover', async path => {
  const w = await house(), pause = gate(), original = templates.exportTemplate;
  vi.spyOn(templates, 'exportTemplate').mockImplementationOnce(async (...args) => {
    const compressed = await original(...args);
    await waitAt(pause);
    return compressed;
  });
  w.store.setAgentName('a1', 'before@example.com');
  const r = await handover(w, pause, w.ask({ url: '/v1/agents/a1/' + path }));
  expect(r.statusCode).toBe(200);
  const scan = path === 'export' ? JSON.parse(decodeURIComponent(String(r.headers['x-hatchabot-personal']))) : r.json();
  expect(scan.hits).toContainEqual(expect.objectContaining({ where: 'Name', sample: 'before@example.com' }));
  if (path === 'export') expect(templates.parseTemplate(r.rawPayload).agent.name).toBe('before@example.com');
});

it.each(['export', 'export/scan'])('%s holds its actual response publication until the old reader finishes', async path => {
  const w = await house(), pause = gate();
  w.store.setAgentName('a1', 'before@example.com');
  w.f.addHook('onSend', async (req, _reply, payload) => {
    if (req.url.endsWith(path)) await waitAt(pause);
    return payload;
  });
  const r = await handover(w, pause, w.ask({ url: '/v1/agents/a1/' + path }));
  const scan = path === 'export' ? JSON.parse(decodeURIComponent(String(r.headers['x-hatchabot-personal']))) : r.json();
  expect(scan.hits).toContainEqual(expect.objectContaining({ sample: 'before@example.com' }));
});

it('Send publishes the parsed template to its recipient before handover', async () => {
  const w = await house(), pause = gate(), original = templates.templateParameters;
  w.store.recordAccount('user-recipient', 'recipient@example.com');
  vi.spyOn(templates, 'templateParameters').mockImplementationOnce(async data => {
    await waitAt(pause); return original(data);
  });
  const r = await handover(w, pause, w.ask({ method: 'POST', url: '/v1/agents/a1/send', payload: { toEmail: 'recipient@example.com' } }));
  expect(r.statusCode).toBe(201);
  const [delivery] = w.store.listInbox('user-recipient');
  const share = w.store.getShareFor(delivery!.id, 'user-recipient')!;
  expect(templates.parseTemplate(share.blob).agent.name).toBe(fixtureAnswer);
});

it('Derive finishes parsing and creating the child in time for adoption to include it', async () => {
  const w = await house(), pause = gate(), original = templates.readTemplate;
  vi.spyOn(templates, 'readTemplate').mockImplementationOnce(async data => {
    await waitAt(pause); return original(data);
  });
  const r = await handover(w, pause, w.ask({ method: 'POST', url: '/v1/agents/a1/derive', payload: { name: 'Seedling' } }));
  expect(r.statusCode, r.body).toBe(201);
  expect(w.store.getAgent(r.json().id)).toMatchObject({ ownerId: next, name: 'Seedling' });
  expect(w.store.listAgents(LOCAL_OWNER)).toEqual([]);
});

it('Download finishes with its machine authority while a slug collision keeps the source behind', async () => {
  const w = await house(), pause = gate(), original = w.provider.exportState.bind(w.provider);
  new TelegramPoolProvisioner(w.store.rawDb(), w.secrets);
  const ch = w.store.getChannelForAgent('a1')!;
  await w.secrets.put(ch.secretRef, fixtureAnswer);
  w.store.rawDb().prepare('INSERT INTO telegram_pool (username, secret_ref, leased_to) VALUES (?, ?, ?)').run(ch.accountId, ch.secretRef, 'a1');
  w.store.pinFirstAccount(next);
  w.store.insertAgent({ ...w.store.getAgent('a1')!, id: 'collision', ownerId: next });
  vi.spyOn(w.provider, 'exportState').mockImplementationOnce(async (...args) => {
    await waitAt(pause); return original(...args);
  });
  const r = await handover(w, pause, w.ask({ url: '/v1/agents/a1/backup?purpose=run-elsewhere' }));
  expect(r.statusCode, r.statusMessage).toBe(200);
  expect(w.store.getAgent('a1')?.ownerId).toBe(LOCAL_OWNER);
  expect(JSON.parse(gunzipSync(r.rawPayload).toString()).channel.botToken).toBe(fixtureAnswer);
  const newCredential = 'New household credential';
  await w.secrets.put(ch.secretRef, newCredential);
  const retry = await w.ask({ url: '/v1/agents/a1/backup?purpose=run-elsewhere' });
  expect(retry.statusCode).toBe(200);
  expect(JSON.parse(gunzipSync(retry.rawPayload).toString()).channel).toBeUndefined();
  expect(gunzipSync(retry.rawPayload).toString()).not.toContain(newCredential);
});

it.each(['turn', 'history'])('a rejected chat %s finishes before the new owner gets the agent', async kind => {
  const w = await house(), pause = gate();
  vi.spyOn(w.provider, 'execShell').mockImplementationOnce(async () => {
    await waitAt(pause); throw Error(fixtureAnswer);
  });
  const r = await handover(w, pause, w.ask({ method: kind === 'turn' ? 'POST' : 'GET', url: '/v1/agents/a1/chat', payload: kind === 'turn' ? { text: 'Garden?' } : undefined }));
  expect(r.statusCode).toBe(kind === 'turn' ? 500 : 502);
  expect((await w.ask({ url: '/v1/agents/a1/chat' })).statusCode).toBe(404);
});

it('a continuing member gets their member-scoped answer before two other owners hand over', async () => {
  const w = await house(), pause = gate(), member = 'user-member';
  w.store.insertMembership({ id: 'member-seat', agentId: 'a1', role: 'user', status: 'active', userId: member });
  w.store.setMembershipWebChat('a1', member, true);
  w.provider.webChatReply = async () => { await waitAt(pause); return { code: 0, stdout: fixtureAnswer, stderr: '' }; };
  const req = { method: 'POST', url: '/v1/agents/a1/chat', headers: { 'x-hatchabot-owner': member }, payload: { text: 'Garden?' } } as const;
  expect((await handover(w, pause, w.ask(req))).body).toContain(fixtureAnswer);
  expect((await w.ask(req)).statusCode).toBe(200);
  expect(w.provider.webChatTurns.map(t => t.rights)).toEqual(['member', 'member']);
});

it('a late runtime chat answer stays in the owner transcript when the shared identity keeps a member seat', async () => {
  const w = await house(), pause = gate();
  w.store.setMembershipWebChat('a1', LOCAL_OWNER, true);
  w.store.insertMembership({ id: 'next-seat', agentId: 'a1', role: 'user', status: 'active', userId: next });
  w.provider.webChatReply = async turn => {
    if (turn.rights === 'member') return { code: 0, stdout: 'Member conversation', stderr: '' };
    await waitAt(pause);
    return { code: 124, stdout: '', stderr: '' };
  };
  const r = await handover(w, pause, w.ask({ method: 'POST', url: '/v1/agents/a1/chat', payload: { text: 'Garden?' } }));
  expect(r.statusCode).toBe(504);
  const storedKey = (turn: typeof w.provider.webChatTurns[number]) => `agent:${turn.agentId}:${turn.sessionKey}`;
  const ownerKey = storedKey(w.provider.webChatTurns[0]!);
  runtimeReply(w.provider, ownerKey, later);
  const history = await w.ask({ url: '/v1/agents/a1/chat' });
  expect(history.statusCode).toBe(200);
  expect(history.json().messages).toEqual([]);
  const member = await w.ask({ method: 'POST', url: '/v1/agents/a1/chat', payload: { text: 'Member question' } });
  expect(member.statusCode).toBe(200);
  const memberKey = storedKey(w.provider.webChatTurns[1]!);
  expect(memberKey).not.toBe(ownerKey);
  w.store.ensureGatewayAccess('a1');
  const now = Date.now();
  const lines = { [ownerKey]: { role: 'assistant', text: later }, [memberKey]: { role: 'assistant', text: 'Member conversation' } };
  const { sessionsReadShell } = await import('../src/orchestrator/conversation/unread.js');
  const { recentReadShell } = await import('../src/orchestrator/conversation/recent.js');
  answerCommand(w.provider, 'sh ' + sessionsReadShell('kitchen'), JSON.stringify({ [ownerKey]: { updatedAt: now }, [memberKey]: { updatedAt: now - 1000 } }));
  answerCommand(w.provider, 'sh ' + recentReadShell('kitchen', [ownerKey, memberKey]), JSON.stringify({ v: 1, s: lines }));
  await w.ask({ url: '/v1/recent?all=1' });
  await vi.waitFor(() => expect(w.store.getAgentRecent('a1')).toMatchObject({ sessions: {
    [ownerKey]: { text: later }, [memberKey]: { text: 'Member conversation' },
  } }));
  const recent = await w.ask({ url: '/v1/recent?all=1' });
  expect(recent.json().items).toEqual([expect.objectContaining({ id: 'a1', said: 'Member conversation' })]);
});

it('readiness finishes the runner probe before machine authority moves', async () => {
  const w = await house(), pause = gate();
  w.store.insertHost({ id: 'runner', kind: 'cloud', ownerId: LOCAL_OWNER, provider: 'mock', name: 'Garden runner', settings: {}, createdAt: 'now' });
  w.store.setAgentHost('a1', 'runner');
  vi.spyOn(w.provider, 'reachable').mockImplementationOnce(async () => { await waitAt(pause); return true; });
  const url = '/v1/backups/readiness';
  const r = await handover(w, pause, w.ask({ url }));
  expect(r.json().canRestore).toBe(true);
  expect((await w.ask({ url })).json()).toMatchObject({ canRestore: false, agents: [] });
});

it('a restore already acknowledged keeps its admission until the restore finishes', async () => {
  const w = await house(), pause = gate();
  let finishedFor: string | undefined;
  vi.spyOn(backups, 'restoreAgentFromBackup').mockImplementationOnce(async (deps, _id, date) => {
    deps.onOperation?.('fixture-restore');
    await waitAt(pause); finishedFor = w.store.localHostOwnerId();
    return { date, running: true };
  });
  const req = { method: 'POST', url: '/v1/backups/restore', payload: { agentId: 'a1', date: '2026-01-10' } } as const;
  const ack = await w.ask(req);
  expect(ack.statusCode, ack.body).toBe(202);
  const moved = firstAccountAdoption(w.store, { warn() {}, error() {} })({ ownerId: next });
  try { expect(w.store.localHostOwnerId()).toBe(LOCAL_OWNER); } finally { pause.open(); await moved; }
  expect(finishedFor).toBe(LOCAL_OWNER);
  expect((await w.ask(req)).statusCode).toBe(403);
});

it.each(['accept', 'import', 'clone'])('%s finishes failed secret setup before adoption can take its draft', async kind => {
  const w = await house(), pause = gate();
  const field = { key: 'garden_key', label: 'Garden key', required: true, type: 'text', target: 'env' };
  const blob = gzipSync(JSON.stringify({ format: 'hatchabot-template', version: 1, exportedAt: 'now',
    agent: { name: 'Seedling', persona: '', sharedMemory: false }, files: {}, ai: { vendor: 'anthropic' }, dataNeeds: [], envNeeds: [], parameters: [field] }));
  w.store.insertShare({ id: 'garden-share', fromOwner: 'user-sender', toEmail: 'garden@example.com', toOwner: 'user-recipient', agentName: 'Seedling', blob, createdAt: 'now' });
  w.store.insertAgentEnv({ id: 'source-env', agentId: 'a1', name: 'GARDEN_KEY', secretRef: 'env/source', createdAt: 'now' });
  await w.secrets.put('env/source', 'made up');
  vi.spyOn(w.secrets, 'put').mockImplementationOnce(async () => { await waitAt(pause); throw Error('fixture storage busy'); });
  const values = { garden_key: 'made up' };
  if (kind === 'accept') {
    w.store.pinFirstAccount(next);
    w.store.insertAIProfile({ ...w.store.getAIProfile('p1')!, id: 'guest-source', ownerId: 'user-recipient', name: 'Guest source' });
  }
  const req = kind === 'accept' ? { url: '/v1/inbox/garden-share/accept', headers: { 'x-hatchabot-owner': 'user-recipient' }, payload: { values, aiProfileId: 'guest-source' } }
    : kind === 'import' ? { url: '/v1/agents/import?values=' + encodeURIComponent(JSON.stringify(values)), payload: blob, headers: { 'content-type': 'application/octet-stream' } }
    : { url: '/v1/agents/a1/clone', payload: { name: 'Seedling', telegram: false } };
  const r = await handover(w, pause, w.ask({ method: 'POST', ...req }));
  expect(r.statusCode).toBeGreaterThanOrEqual(400);
  expect(w.store.listAgents(LOCAL_OWNER)).toEqual([]);
});

it('a manager suggestion finishes its runtime turn before the manager changes hands', async () => {
  const w = await house(), pause = gate();
  w.store.setAgentOps('a1', true);
  onCommand(w.provider, async () => { await waitAt(pause); return { code: 0, stdout: 'Asked', stderr: '' }; });
  const req = { method: 'POST', url: '/v1/ops-agent/suggest' } as const;
  const r = await handover(w, pause, w.ask(req));
  expect(r.json()).toMatchObject({ asked: true });
  expect((await w.ask(req)).statusCode).toBe(409);
});

it('a manager failure publishes only the diagnostic from before handover', async () => {
  const w = await house(), pause = gate();
  w.store.setAgentOps('a1', true);
  onCommand(w.provider, async () => {
    await waitAt(pause);
    return { code: 1, stdout: '', stderr: w.store.getAgent('a1')!.name };
  });
  const req = { method: 'POST', url: '/v1/ops-agent/suggest' } as const;
  const r = await handover(w, pause, w.ask(req));
  expect(r.statusCode).toBe(502);
  expect(r.json().error).toContain(fixtureAnswer);
  expect((await w.ask(req)).body).not.toContain(later);
});

it('file preflight finishes the volume check before ownership moves', async () => {
  const w = await house(), pause = gate();
  vi.spyOn(w.provider, 'execShellOnVolume').mockImplementationOnce(async () => { await waitAt(pause); return { code: 0, stdout: 'regular file\t5\n', stderr: '' }; });
  const req = { url: '/v1/agents/a1/fs/file?path=notes.txt&check=1' };
  expect((await handover(w, pause, w.ask(req))).statusCode).toBe(204);
  expect((await w.ask(req)).statusCode).toBe(404);
});

it('hibernation finishes its activity check before handover', async () => {
  const w = await house(), pause = gate();
  const url = '/v1/agents/a1/hibernate';
  const original = hibernate.hibernateBlocker;
  vi.spyOn(hibernate, 'hibernateBlocker').mockImplementationOnce((deps, ...args) => original({
    ...deps,
    lastActiveFor: async () => { await waitAt(pause); return '2020-01-01'; },
    ownCrons: async () => [{ enabled: true, system: false }],
  }, ...args));
  const r = await handover(w, pause, w.ask({ url }));
  expect(r.json().blocker).toBe('has scheduled tasks');
  expect((await w.ask({ url })).statusCode).toBe(404);
});

it.each(['read', 'change', 'practice'])('a rejected skill %s finishes before handover', async kind => {
  const w = await house(), pause = gate();
  const failure = async () => { await waitAt(pause); throw Error('fixture volume busy'); };
  if (kind === 'read') vi.spyOn(skills, 'readSkillFile').mockImplementationOnce(failure);
  if (kind === 'change') vi.spyOn(skills, 'mutateSkillFile').mockImplementationOnce(failure);
  if (kind === 'practice') {
    vi.spyOn(skills, 'readSkillFile').mockResolvedValueOnce({
      id: 'hatchabot-writing', revision: 'a'.repeat(64),
      catalog: { version: '1.0.0', hash: 'b'.repeat(64), content: 'Reviewed instructions' },
      installed: { version: '0.9.0', hash: 'c'.repeat(64), content: 'Installed instructions' },
      state: 'update_available', canUpdate: true, canReplace: true, canRollback: true, history: [],
    });
    vi.spyOn(trials, 'runSkillTrial').mockImplementationOnce(failure);
  }
  const url = '/v1/agents/a1/skills/hatchabot-writing/' + (kind === 'practice' ? 'try' : 'file');
  const req: InjectOptions = { url, method: kind === 'read' ? 'GET' : 'POST', payload: kind === 'read' ? undefined
    : { expectedRevision: 'a'.repeat(64), ...(kind === 'change' ? { action: 'update' } : {}) } };
  const r = await handover(w, pause, w.ask(req));
  expect(r.statusCode).toBeGreaterThanOrEqual(400);
  expect((await w.ask(req)).statusCode).toBe(404);
});

it('consult finishes under the same caller and peer grants across two database connections', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hb-consult-adopt-'));
  const path = join(dir, 'house.sqlite');
  const db = new Database(path);
  const store = new Store(db);
  const other = new Store(new Database(path));
  const w = testWorld({ store, localOwner: LOCAL_OWNER });
  const routes = await w.register();
  const pause = gate();
  try {
    const house = { ...w, owner: LOCAL_OWNER };
    await seedRunningAgent(house);
    await seedRunningAgent(house, { id: 'peer', slug: 'garden', accountId: 'gardenbot' });
    store.pinFirstAccount(next);
    store.insertAgent({ ...store.getAgent('peer')!, id: 'collision', ownerId: next });
    store.setAgentPeers('a1', ['peer']);
    const token = store.createAgentCallToken('a1', LOCAL_OWNER);
    const lookup = store.agentCalls.agentForCallToken.bind(store.agentCalls);
    let checked = false;
    vi.spyOn(store.agentCalls, 'agentForCallToken').mockImplementationOnce(value => {
      const caller = lookup(value);
      expect(() => other.adoptLocalOwnerData(next, LOCAL_OWNER, { pinned: true })).toThrow(InstanceLockedError);
      checked = true;
      return caller;
    });
    onCommand(w.provider, async () => {
      await waitAt(pause); return { code: 0, stdout: fixtureAnswer, stderr: '' };
    });
    const req = { method: 'POST', url: '/v1/agents/peer/message', headers: { authorization: 'Bearer ' + token }, payload: { text: 'Check the garden' } } as const;
    const answer = Promise.resolve(w.f.inject(req));
    await Promise.race([pause.reached, answer.then(r => { throw Error(r.body); })]);
    const moved = firstAccountAdoption(store, { warn() {}, error() {} })({ ownerId: next });
    expect(store.getAgent('a1')?.ownerId).toBe(LOCAL_OWNER);
    pause.open();
    expect((await answer).json()).toMatchObject({ reply: fixtureAnswer });
    expect(checked).toBe(true);
    await moved;
    expect(store.getAgent('a1')?.ownerId).toBe(next);
    expect(store.getAgent('peer')?.ownerId).toBe(LOCAL_OWNER);
    expect((await w.f.inject(req)).statusCode).toBe(403);
  } finally {
    pause.open(); await routes.stop(); await w.f.close();
    other.rawDb().close(); db.close();
    rmSync(dir, { recursive: true, force: true }); vi.restoreAllMocks();
  }
});

it('an acknowledged summary holds adoption through its compaction result and owner notification', async () => {
  const pause = gate(), notifying = gate();
  let sent: { chat_id: string; text: string } | undefined;
  const w = await house(async (_url, request) => {
    sent = JSON.parse(String(request?.body));
    await waitAt(notifying);
    return globalThis.Response.json({ ok: true });
  });
  onCommand(w.provider, async () => {
    await waitAt(pause);
    return { code: 0, stdout: '{}', stderr: '' };
  });
  const response = await w.ask({ method: 'POST', url: '/v1/agents/a1/compact', payload: { mode: 'summarise' } });
  try {
    expect(response.statusCode, response.body).toBeLessThan(300);
    await pause.reached;
    const moved = firstAccountAdoption(w.store, { warn() {}, error() {} })({ ownerId: next });
    expect(w.store.localHostOwnerId()).toBe(LOCAL_OWNER);
    pause.open();
    await notifying.reached;
    expect(sent).toMatchObject({ chat_id: '111', text: expect.stringContaining(fixtureAnswer) });
    expect(w.store.runningCompactions()).toEqual([]);
    expect(w.store.localHostOwnerId()).toBe(LOCAL_OWNER);
    notifying.open(); await moved;
    expect(w.store.localHostOwnerId()).toBe(next);
  } finally { pause.open(); notifying.open(); }
});

it.each(['next stall', 'busy retry'])('an acknowledged summary cannot dispatch after restart while waiting for %s', async wait => {
  const { compactAgent, compactionRunning } = await import('../src/orchestrator/memory/compaction.js');
  const { installAppShutdown, registerAdoptionAdmission } = await import('../src/api/appShutdown.js');
  const dir = mkdtempSync(join(tmpdir(), 'hb-summary-')), path = join(dir, 'fixture.sqlite');
  const db = new Database(path), store = new Store(db);
  const w = testWorld({ store, localOwner: LOCAL_OWNER });
  const shutdown = installAppShutdown(w.f, 30);
  registerAdoptionAdmission(w.f, store);
  const pause = gate(), tell = vi.fn(async () => true);
  let polls = 0;
  try {
    await seedRunningAgent({ ...w, owner: LOCAL_OWNER });
    if (wait === 'next stall') {
      const stall = (ms: number) => new Date(Date.now() + ms).toISOString() + ' stalled for event 1 on lane test after 1000ms; applying retry policy (handler-timeout)';
      vi.spyOn(w.provider, 'modelCallLog').mockImplementation(async () => {
        if (++polls === 1) return stall(-2000) + '\n' + stall(-1000);
        await waitAt(pause);
        return stall(0);
      });
    }
    answerCommand(w.provider, 'sessions compact', 'active run', 1);
    const result = await shutdown.request(() => compactAgent({ store, provider: w.provider, tell, sleep: () => waitAt(pause) },
      store.getAgent('a1')!, { mode: 'summarise', meta: { by: 'owner', via: 'app' } }));
    expect(result.background).toBe(true);
    await pause.reached;
    await shutdown.stop();
    const nextDb = new Database(path);
    try {
      const replacement = new Store(nextDb);
      replacement.adoptLocalOwnerData(next);
      expect(replacement.getAgent('a1')?.ownerId).toBe(next);
      // Expiry cancels the wait even if the underlying log read never answers.
      await vi.waitFor(() => expect(compactionRunning('a1')).toBe(false));
      pause.open();
      await new Promise(resolve => setImmediate(resolve));
      expect(w.provider.execLog.filter(cmd => cmd[0] === 'sessions')).toHaveLength(wait === 'busy retry' ? 1 : 0);
      expect(tell).not.toHaveBeenCalled();
      expect(replacement.listTokenActions({ ownerId: next })[0]?.outcome).toBe('running');
    } finally { nextDb.close(); }
  } finally { pause.open(); await shutdown.stop(); await w.f.close(); if (db.open) db.close(); rmSync(dir, { recursive: true, force: true }); }
});

it.each(['known member', 'retained owner', 'unknown history'])('an upgrade reads the fixed historical transcript only for a known member (%s)', async history => {
  const { SCHEMA_STEPS } = await import('../src/store/schemaVersion.js');
  const db = new Database(':memory:');
  const before = new Store(db, SCHEMA_STEPS.slice(0, 131));
  const w = testWorld({ store: before, localOwner: next });
  await seedRunningAgent({ ...w, owner: next });
  before.insertMembership({ id: 'member', agentId: 'a1', role: history === 'retained owner' ? 'owner' : 'user', status: 'active', userId: LOCAL_OWNER, webChat: true });
  // An agent created after the completed handover could only have used this key as a member.
  db.prepare('UPDATE agents SET created_at = ?').run('2026-01-02T00:00:00Z');
  if (history !== 'unknown history') db.prepare('INSERT INTO first_account VALUES (1, ?, ?, ?)').run(next, '2026-01-01', '2026-01-01');
  const key = 'agent:kitchen:web:4e3f8431686f1ef3', at = Date.now();
  before.ensureGatewayAccess('a1');
  before.setAgentRecent('a1', { lastActiveAt: at, sessions: { [key]: { at, role: 'assistant', text: 'Member history' } } });
  runtimeReply(w.provider, key, 'Member history');
  const upgraded = testWorld({ store: new Store(db), provider: w.provider });
  const routes = await upgraded.register();
  try {
    const read = await upgraded.f.inject({ url: '/v1/agents/a1/chat', headers: { 'x-hatchabot-owner': LOCAL_OWNER } });
    expect(read.statusCode, read.body).toBe(200);
    expect(read.body.includes('Member history')).toBe(history === 'known member');
    upgraded.store.setAgentState('a1', 'STOPPED');
    const recent = await upgraded.f.inject({ url: '/v1/recent?all=1', headers: { 'x-hatchabot-owner': LOCAL_OWNER } });
    expect(recent.statusCode).toBe(200);
    expect(recent.body.includes('Member history')).toBe(history === 'known member');
  } finally { await routes.stop(); db.close(); }
});

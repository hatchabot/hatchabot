import { expect, it, onTestFinished, vi } from 'vitest';
import { answerCommand } from './helpers/answerCommand.js';
import { sessionsReadShell } from '../src/orchestrator/conversation/unread.js';
import { webChatStoreKey } from '../src/orchestrator/conversation/webChat.js';
import { sourceDatabase } from './helpers/sourceDatabase.js';
import { gate } from './support/patchWorld.js';
import { MACHINE_OWNER_ONLY } from '../src/api/routeContext.js';
import Database from 'better-sqlite3';
import { SCHEMA_STEPS } from '../src/store/schemaVersion.js';
import { Store } from '../src/store/store.js';
import type { Agent } from '../src/domain/types.js';
import { PendingClassDetachError } from '../src/orchestrator/coordination/classDetach.js';
import { AgentBusyError } from '../src/orchestrator/coordination/busy.js';
import * as backup from '../src/orchestrator/backups/backupFiles.js';
import { box } from './helpers/routesBox.js';
import { provisionRunning } from './helpers/provisionRunning.js';
import { futureAgentField, markAgentRows } from './helpers/markedAgentRows.js';
import { createAgentView } from '../src/orchestrator/lifecycle/agentView.js';

async function fixture(agentOwner = 'keeper', withSetup = true) {
  const b = await box();
  b.agent('garden', { ownerId: agentOwner, persona: 'Keeps a garden diary' });
  const gateway = b.store.ensureGatewayAccess('garden');
  b.store.setAgentMemoryCap('garden', '3g');
  b.store.setAgentSwapAllowance('garden', 'off');
  b.store.setAgentBrowser('garden', true);
  b.store.setAgentBrowserLogins('garden', 'private profile');
  b.store.setAgentSharedPaths('garden', ['/fixture/owner/notes']);
  if (withSetup) {
    b.store.setAgentParameters('garden', null, { carried: { template: 'Keeps a garden diary', layer: 'Keeps a garden diary' } });
    b.store.setAgentParamState('garden', { tone: 'private choice' });
  }
  b.store.insertMembership({ id: 'seat', agentId: 'garden', userId: 'reader', role: 'user', status: 'active', webChat: true });
  b.store.insertMembership({ id: 'second-seat', agentId: 'garden', userId: 'second', role: 'owner', status: 'active' });
  b.store.insertMembership({ id: 'admin-seat', agentId: 'garden', userId: 'steward', role: 'admin', status: 'active' });
  b.store.insertAgentEnv({ id: 'setting', agentId: 'garden', name: 'FIXTURE_OWNER_NAME', secretRef: 'unused', createdAt: 'now' });
  b.store.insertDataSource({ id: 'repo', agentId: 'garden', kind: 'git', access: 'ro', mountName: 'manual',
    repoUrl: 'https://example.invalid/private-source', pubKey: 'fixture public half', createdAt: 'now' });
  b.store.setDataSourceSync('garden', 'repo', 'Clone failed at the private checkout');
  b.store.insertDataSource({ id: 'volume', agentId: 'garden', kind: 'folder', access: 'rw', mountName: 'seeds',
    hostPath: '/fixture/storage/private-bind/seeds', mountAtHostPath: true, createdAt: 'tomorrow' });
  b.store.insertOperation({ id: 'move', agentId: 'garden', kind: 'move-host', params: {}, status: 'held', bootId: 'fixture',
    requestedAt: 'now', updatedAt: 'now', outcome: 'private outcome', recovery: { actions: [{ action: 'resume', label: 'private choice' }] } });
  const read = async (url: string, viewer: string) => {
    const res = await b.f.inject({ method: 'GET', url, headers: { 'x-hatchabot-owner': viewer } });
    expect(res.statusCode).toBe(200);
    return Array.isArray(res.json()) ? res.json()[0] : res.json();
  };
  return { ...b, read, gateway };
}

it('masks a pre-upgrade event in diagnostics, Activity and the setup log', async () => {
  const b = await fixture();
  const identity = ['owner-' + 'c'.repeat(24), 'hatchabot.invalid'].join('@');
  const output = 'failed for ' + identity;
  b.store['db'].prepare('INSERT INTO agent_events (agent_id, at, event, detail) VALUES (?, ?, ?, ?)')
    .run('garden', new Date().toISOString(), 'rebuild.failed', JSON.stringify({ output, reason: output }));
  const facts = await b.read('/v1/diagnostics', 'keeper');
  expect(JSON.parse(facts.failures[0].detail)).toEqual({ output: 'failed for <redacted>', reason: 'failed for <redacted>' });
  for (const url of ['/v1/events', '/v1/events?agentId=garden']) {
    const response = await b.f.inject({ url, headers: { 'x-hatchabot-owner': 'keeper' } });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toContainEqual(expect.objectContaining({ event: 'rebuild.failed',
      detail: { output: 'failed for <redacted>', reason: 'failed for <redacted>' } }));
  }
  const timeline = await b.read('/v1/agents/garden/events', 'keeper');
  expect(timeline.events[0].note).toBe('failed for <redacted>');
});

it('keeps a stored 900-character event excerpt safe in Activity and diagnostics across upgrades', async () => {
  const b = await fixture();
  const localPart = 'guest-' + 'a'.repeat(24);
  const identity = [localPart, 'hatchabot.invalid'].join('@');
  const prefix = 'log '.repeat(220).slice(0, 900 - '{"output":"'.length - (localPart + '@hatch').length);
  const detail = { output: prefix + identity + ' next line'.repeat(150) };
  const original = JSON.stringify(detail);
  const excerpt = original.slice(0, 900);
  expect(original.length).toBeGreaterThan(2000);
  expect(excerpt.endsWith(localPart + '@hatch')).toBe(true);
  const db = b.store['db'];
  db.prepare('INSERT INTO agent_events (agent_id, at, event, detail) VALUES (?, ?, ?, ?)')
    .run('garden', new Date().toISOString(), 'rebuild.failed', JSON.stringify({ truncated: true, detail: excerpt }));
  b.store.recordEvent('garden', 'provision.failed', detail);
  const stored = db.prepare("SELECT detail FROM agent_events WHERE event = 'provision.failed'").get() as { detail: string };
  expect(JSON.parse(stored.detail)).toEqual({ truncated: true, detail: original.replace(identity, '<redacted>').slice(0, 900) });

  for (const url of ['/v1/diagnostics', '/v1/events', '/v1/events?agentId=garden']) {
    const response = await b.f.inject({ url, headers: { 'x-hatchabot-owner': 'keeper' } });
    expect(response.statusCode).toBe(200);
    const rows = response.json().failures ?? response.json();
    for (const event of ['rebuild.failed', 'provision.failed']) {
      const row = rows.find((r: { event: string }) => r.event === event);
      const saved = typeof row.detail === 'string' ? JSON.parse(row.detail) : row.detail;
      expect(saved.truncated).toBe(true);
      expect(saved.detail).toContain(prefix);
      expect(saved.detail).not.toContain(localPart);
    }
  }
});

const memberSources = [
  { id: 'legacy:notes', kind: 'folder', access: 'ro', mountName: 'notes', legacy: true },
  { id: 'repo', kind: 'git', access: 'ro', mountName: 'manual', legacy: false },
  { id: 'volume', kind: 'folder', access: 'rw', mountName: 'seeds', legacy: false },
];
const common = { id: 'garden', name: 'garden', slug: 'garden', state: 'RUNNING', aiProfileId: 'p1',
  model: 'm', persona: 'Keeps a garden diary', webOnly: true };

// The complete JSON shape for this shared row, independent of the projection's allowlists.
const memberDetail = {
  ...common, ownerId: 'keeper', sharedMemory: true, ops: false, createdAt: 'now', updatedAt: expect.any(String),
  dataSummary: 'reads 1 folder · 1 writable folder · 1 git repo', busy: false, envVars: [], dataSources: memberSources,
  operation: { kind: 'move-host', kindLabel: 'Move to another machine', status: 'held' },
};
const rosterFields = {
  foreign: false, otherChannels: [], openclawVersion: 'mock', latestOpenclawVersion: 'mock', updateAvailable: false,
  memoryCapEffective: '3g', swapAllowanceEffective: 'off',
};

it('keeps the owner fields used by the settings sheet, CLI, manager and live scripts in list and detail', async () => {
  const b = await fixture();
  for (const url of ['/v1/agents', '/v1/agents/garden']) {
    const view = await b.read(url, 'keeper');
    expect(view).toMatchObject({ ...common, role: 'owner', hostId: 'h1', runtimeRef: 'docker://garden',
      hasGateway: true, gatewayPort: b.gateway.port, profileModels: ['m'], sharedPaths: ['/fixture/owner/notes'],
      paramValues: { tone: 'private choice' }, envVars: [{ id: 'setting', name: 'FIXTURE_OWNER_NAME', createdAt: 'now' }],
      dataSources: [{ hostPath: '/fixture/owner/notes' }, { repoUrl: 'https://example.invalid/private-source', pubKey: 'fixture public half', syncError: 'Clone failed at the private checkout' },
        { hostPath: '/fixture/storage/private-bind/seeds', mountAtHostPath: true }],
      operation: { id: 'move', status: 'held', recovery: { actions: [{ action: 'resume' }] } } });
    expect(view).not.toHaveProperty('gatewayToken');
  }
});

it('keeps chat, capability and busy metadata for members without owner settings or recovery choices', async () => {
  const b = await fixture();
  for (const viewer of ['reader', 'second', 'steward', 'o']) {
    const urls = viewer === 'o' ? ['/v1/agents?all=1'] : ['/v1/agents', '/v1/agents/garden'];
    for (const url of urls) {
      const res = await b.f.inject({ url, headers: { 'x-hatchabot-owner': viewer } });
      expect(res.statusCode).toBe(200);
      const detail = viewer === 'o' ? memberDetail : { ...memberDetail, role: viewer === 'steward' ? 'admin' : 'user' };
      const roster = { ...detail, ...rosterFields, foreign: viewer === 'o',
        ...(viewer === 'o' ? {} : { unread: false }), ...(viewer === 'reader' ? { webChat: true } : {}) };
      expect(res.json()).toEqual(url === '/v1/agents/garden' ? detail : [roster]);
    }
  }
});

it('identifies the manager and shares its Discord and Slack links in the roster', async () => {
  const b = await fixture();
  b.store.insertChannel({ id: 'discord', agentId: 'garden', kind: 'discord', accountId: 'fixture-room', secretRef: 'unused',
    settings: { displayName: 'Private garden servers' }, deepLink: 'https://example.invalid/fixture-chat', createdAt: 'now' });
  b.store.insertChannel({ id: 'slack', agentId: 'garden', kind: 'slack', accountId: 'fixture-team', secretRef: 'unused',
    settings: { displayName: 'Private garden workspace' }, deepLink: 'https://example.invalid/team-chat', createdAt: 'tomorrow' });
  b.store.setAgentOps('garden', true);
  for (const viewer of ['keeper', 'reader', 'o']) {
    const view = await b.read(viewer === 'o' ? '/v1/agents?all=1' : '/v1/agents', viewer);
    expect(view.ops).toBe(true);
    expect(view.otherChannels).toEqual([
      { kind: 'discord', deepLink: 'https://example.invalid/fixture-chat', ...(viewer === 'keeper' ? { displayName: 'Private garden servers' } : {}) },
      { kind: 'slack', deepLink: 'https://example.invalid/team-chat', ...(viewer === 'keeper' ? { displayName: 'Private garden workspace' } : {}) },
    ]);
  }
});

it('shares the description without the setup answer rendered into it', async () => {
  const b = await fixture('keeper', false);
  // First setup reads the agent's core files. Only the description has a placeholder here.
  vi.spyOn(b.provider, 'execShell').mockResolvedValue({ code: 0, stdout: '', stderr: '' });
  b.store.updateOperation('move', { status: 'succeeded' });
  const folder = '/fixture/owner/archive';
  const applyFolder = (value: string) => b.f.inject({ method: 'PUT', url: '/v1/agents/garden/params',
    headers: { 'x-hatchabot-owner': 'keeper' }, payload: { values: { folder: value } } });
  b.store.setAgentParameters('garden', [{ key: 'folder', label: 'Folder', type: 'text', required: true, target: 'soul' }]);
  b.store.setAgentPersona('garden', 'Indexes {{folder}}');
  const applied = await applyFolder(folder);
  expect(applied.statusCode, applied.body).toBe(200);
  for (const url of ['/v1/agents', '/v1/agents/garden']) {
    expect((await b.read(url, 'keeper')).persona).toBe('Indexes ' + folder);
    const member = await b.read(url, 'reader');
    expect(member.persona).toBe('Indexes …');
    expect(JSON.stringify(member)).not.toContain(folder);
  }
  const edited = (await b.read('/v1/agents/garden', 'keeper')).persona + '. Also indexes new notes.';
  const saved = await b.f.inject({ method: 'PATCH', url: '/v1/agents/garden', headers: { 'x-hatchabot-owner': 'keeper' },
    payload: { persona: edited } });
  expect(saved.statusCode, saved.body).toBe(200);
  expect(saved.json().persona).toBe(edited);
  expect(b.store.getAgent('garden')?.paramFiles?.persona).toBe(edited);
  for (const url of ['/v1/agents', '/v1/agents/garden']) {
    const res = await b.f.inject({ url, headers: { 'x-hatchabot-owner': 'reader' } });
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain(folder);
    const detail = { ...memberDetail, role: 'user', persona: 'Shared agent', operation: undefined };
    expect(res.json()).toEqual(url === '/v1/agents' ? [{ ...detail, ...rosterFields, webChat: true, unread: false, lastActivityAt: expect.any(String) }] : detail);
  }
  // No text uses the field any more: a new value for it is refused, and nothing changes (HB-2110).
  const newFolder = '/fixture/owner/herbs';
  const changed = await applyFolder(newFolder);
  expect(changed.statusCode, changed.body).toBe(400);
  expect((await b.read('/v1/agents/garden', 'keeper')).paramValues).toEqual({ folder });
  for (const url of ['/v1/agents', '/v1/agents/garden']) {
    const member = await b.read(url, 'reader');
    expect(member.persona).toBe('Shared agent');
    expect(JSON.stringify(member)).not.toContain(folder);
    expect(JSON.stringify(member)).not.toContain(newFolder);
  }
  // A clone goes through the template exporter and importer. Give the owner a
  // host and source for the copy, then read it as a member of that copy alone.
  b.store.insertHost({ id: 'garden-host', ownerId: 'keeper', kind: 'local', provider: 'mock', name: 'Garden', settings: {}, createdAt: 'now' });
  b.store.insertAIProfile({ id: 'garden-ai', ownerId: 'keeper', vendor: 'anthropic', kind: 'api_key', name: 'Garden', model: 'm', secretRef: 'unused', createdAt: 'now' });
  const { runtimeRef } = await provisionRunning(b.provider, { agentId: 'garden', slug: 'garden',
    workspace: { files: {}, configPatch: { agentId: 'garden', authMode: 'api-key' } }, env: {} });
  b.store.setAgentRuntimeRef('garden', runtimeRef);
  const cloned = await b.f.inject({ method: 'POST', url: '/v1/agents/garden/clone', headers: { 'x-hatchabot-owner': 'keeper' },
    payload: { telegram: false } });
  expect(cloned.statusCode, cloned.body).toBe(201);
  const id = cloned.json().id;
  b.store.insertMembership({ id: 'copy-seat', agentId: id, userId: 'copy-reader', role: 'user', status: 'active' });
  for (const url of ['/v1/agents', '/v1/agents/' + id]) {
    const member = await b.read(url, 'copy-reader');
    expect(member.id).toBe(id);
    expect(member.persona).toBe('Shared agent');
    expect(JSON.stringify(member)).not.toContain(folder);
  }
});

it('keeps the original preview when a setup answer happens to match its literal text', async () => {
  const b = await fixture('keeper', false);
  b.store.updateOperation('move', { status: 'succeeded' });
  vi.spyOn(b.provider, 'execShell').mockResolvedValue({ code: 0, stdout: '', stderr: '' });
  b.store.setAgentPersona('garden', 'Grow mint in {{folder}}');
  b.store.setAgentParameters('garden', [{ key: 'folder', label: 'Folder', type: 'text', required: true, target: 'soul' }]);
  for (const [folder, preview] of [['mint', 'Shared agent'], ['herbs', 'Grow mint in …']]) {
    const applied = await b.f.inject({ method: 'PUT', url: '/v1/agents/garden/params', headers: { 'x-hatchabot-owner': 'keeper' },
      payload: { values: { folder } } });
    expect(applied.statusCode, applied.body).toBe(200);
    for (const url of ['/v1/agents', '/v1/agents/garden']) {
      expect((await b.read(url, 'reader')).persona).toBe(preview);
      expect((await b.read(url, 'keeper')).persona).toBe('Grow mint in ' + folder);
    }
  }
});

it.each([undefined, 'Labels the seedlings'])('keeps the description when a native agent declares its first environment field (description edit: %s)', async persona => {
  const b = await fixture('keeper', false);
  b.store.updateOperation('move', { status: 'succeeded' });
  const declared = await b.f.inject({ method: 'PATCH', url: '/v1/agents/garden', headers: { 'x-hatchabot-owner': 'keeper' },
    payload: { persona, parameters: [{ key: 'garden_key', label: 'Garden credential', type: 'text', required: true, target: 'env' }] } });
  expect(declared.statusCode, declared.body).toBe(200);
  for (const url of ['/v1/agents', '/v1/agents/garden']) {
    expect((await b.read(url, 'reader')).persona).toBe(persona ?? 'Keeps a garden diary');
  }
});

it.each([true, false])('withholds an upgraded configured description with a null preview in both member replies (answers present: %s)', async hasAnswers => {
  const db = new Database(':memory:');
  const before = new Store(db, SCHEMA_STEPS.filter(step => step.n < 122));
  expect(db.pragma('user_version', { simple: true })).toBe(121);
  expect(db.prepare("SELECT name FROM pragma_table_info('agents') WHERE name = 'member_persona'").get()).toBeUndefined();
  const persona = 'Indexes the private herb garden';
  before.insertAgent({ id: 'garden', ownerId: 'keeper', name: 'Garden', slug: 'garden', state: 'STOPPED',
    aiProfileId: 'p1', hostId: 'h1', persona, sharedMemory: true, createdAt: 'now', updatedAt: 'now' });
  // The older schema could also keep the rendered description after answers were cleared.
  db.prepare('UPDATE agents SET params = ?, param_values = ? WHERE id = ?').run(
    JSON.stringify([{ key: 'folder', label: 'Folder', type: 'text', required: true, target: 'soul' }]),
    hasAnswers ? JSON.stringify({ folder: 'the private herb garden' }) : null, 'garden');
  before.insertAgent({ id: 'ordinary', ownerId: 'another', name: 'Notes', slug: 'notes', state: 'STOPPED',
    aiProfileId: 'p1', hostId: 'h1', persona: 'Keeps notes', sharedMemory: true, createdAt: 'now', updatedAt: 'now' });
  before.insertMembership({ id: 'seat', agentId: 'garden', userId: 'reader', role: 'user', status: 'active' });
  const b = await box(new Store(db));
  try {
    const preview = db.prepare('SELECT member_persona FROM agents WHERE id = ?').pluck();
    expect(preview.get('garden')).toBe('null');
    expect(preview.get('ordinary')).toBeNull();
    // The preview stays unknown when the last declaration is removed.
    for (const clear of [false, true]) {
      // The previous binary only knows about params. Reopening on upgrade skips step 122.
      if (clear) {
        db.prepare('UPDATE agents SET params = NULL WHERE id = ?').run('garden');
        new Store(db);
      }
      for (const url of ['/v1/agents', '/v1/agents/garden']) {
        for (const [who, expected] of [['keeper', persona], ['reader', 'Shared agent']]) {
          const res = await b.f.inject({ url, headers: { 'x-hatchabot-owner': who } });
          expect(res.statusCode).toBe(200);
          expect((Array.isArray(res.json()) ? res.json()[0] : res.json()).persona).toBe(expected);
          if (who === 'reader') expect(res.body).not.toContain('private herb garden');
        }
      }
    }
  } finally { await b.f.close(); db.close(); }
});

it('marks moved copies in member list and detail without disclosing the destination', async () => {
  const b = await fixture();
  b.store.setAgentMigratedTo('garden', 'private destination');
  for (const url of ['/v1/agents', '/v1/agents/garden']) {
    const member = await b.read(url, 'reader');
    expect(member.movedAway).toBe(true);
    expect(member).not.toHaveProperty('migratedTo');
    expect(JSON.stringify(member)).not.toContain('private destination');
  }
});

it('shares an offline runner’s status and shows its name only to its owner', async () => {
  const b = await fixture();
  const name = 'Private fixture runner';
  b.store.insertHost({ id: 'runner', ownerId: 'keeper', kind: 'cloud', provider: 'mock', name, settings: {}, createdAt: 'now' });
  b.store.setAgentHost('garden', 'runner');
  b.provider.awake = false;
  expect(await b.read('/v1/agents', 'keeper')).toMatchObject({ hostUnreachable: true, hostName: name });
  for (const [url, viewer] of [['/v1/agents', 'reader'], ['/v1/agents?all=1', 'o']] as const) {
    const res = await b.f.inject({ url, headers: { 'x-hatchabot-owner': viewer } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual([{ ...memberDetail, foreign: viewer === 'o', otherChannels: [],
      hostUnreachable: true, updateAvailable: false, memoryCapEffective: '3g',
      ...(viewer === 'reader' ? { role: 'user', webChat: true, unread: false } : {}) }]);
    expect(res.body).not.toContain('hostName');
    expect(res.body).not.toContain(name);
  }
});

it('omits a future stored field from serialized list and detail replies for both viewers', async () => {
  const b = await fixture();
  markAgentRows(b.store);
  for (const viewer of ['keeper', 'reader', 'o']) {
    for (const url of viewer === 'o' ? ['/v1/agents?all=1'] : ['/v1/agents', '/v1/agents/garden']) {
      const res = await b.f.inject({ url, headers: { 'x-hatchabot-owner': viewer } });
      expect(res.statusCode).toBe(200);
      expect(res.body).toContain('"id":"garden"');
      expect(res.body).not.toMatch(futureAgentField);
    }
  }
});

it('requires the viewer and only copies named fields from the row and roster extras', async () => {
  const b = await fixture();
  const { publicAgent } = createAgentView({ store: b.store, providerFor: () => b.provider,
    archivingNow: () => undefined, modelWaitingForImage: () => undefined });
  const row = { ...b.store.getAgent('garden')!, unreviewedRowField: 'private future value',
    state: 'FAILED' as const, stateReason: '/private/fixture/path', pendingAction: {
      type: 'bot_token' as const, instructions: 'private setup instructions',
    } };
  const extra = { botUsername: 'garden_bot', role: 'owner' as const, unreviewedListField: 'private future detail' };
  for (const viewer of ['keeper', 'reader']) {
    const view = publicAgent(row, viewer, extra);
    expect(view).not.toHaveProperty('unreviewedRowField');
    expect(view).not.toHaveProperty('unreviewedListField');
    const received = publicAgent({ ...row, pendingAction: { ...row.pendingAction, received: true } }, viewer, extra);
    expect(JSON.parse(JSON.stringify(received))).not.toHaveProperty('pendingAction');
    expect(view.botUsername).toBe('garden_bot');
    if (viewer === 'keeper') {
      expect(view.stateReason).toBe(row.stateReason);
      expect(view.pendingAction).toEqual(row.pendingAction);
    } else {
      expect(view.role).toBe('user');
      expect(view.pendingAction).toEqual({ type: 'bot_token' });
      expect(typeof view.stateReason).toBe('string');
      expect(JSON.stringify(view)).not.toContain('/private/fixture/path');
    }
  }
  // @ts-expect-error Callers must identify the viewer even without roster metadata.
  const missingViewer = () => publicAgent(row);
  expect(missingViewer()).not.toHaveProperty('gatewayPort');
});

// A create used to return the record handed to insertAgent directly.
it('projects the record before sending the creation acknowledgement', async () => {
  const b = await box();
  markAgentRows(b.store);
  const res = await b.f.inject({ method: 'POST', url: '/v1/agents', headers: { 'x-hatchabot-owner': 'o' },
    payload: { name: 'Planter', aiProfileId: 'p1', hostId: 'h1', telegram: false } });
  expect(res.statusCode).toBe(202);
  expect(res.json()).toMatchObject({ name: 'Planter', slug: 'planter', model: 'm', hasGateway: false, webOnly: true });
  expect(res.body).not.toMatch(futureAgentField);
});

it('shows the class name only while the class and agent belong to the same owner', async () => {
  const b = await fixture('o');
  b.store.upsertAgentClass({ id: 'c', ownerId: 'o', name: 'Fixture class' });
  b.store.setAgentClassIf('garden', null, 'c');
  for (const url of ['/v1/agents/garden', '/v1/agents']) expect((await b.read(url, 'o')).className).toBe('Fixture class');
  b.agent('slow');
  const pause = gate(), info = b.provider.info.bind(b.provider);
  vi.spyOn(b.provider, 'info').mockImplementation(async ref => {
    if (ref === 'docker://slow') { pause.reach(); await pause.held; }
    return info(ref);
  });
  const list = Promise.resolve(b.f.inject({ url: '/v1/agents', headers: { 'x-hatchabot-owner': 'o' } }));
  await pause.reached;
  try {
    await new Promise<void>(resolve => setImmediate(resolve));
    b.store.rawDb().prepare('UPDATE agent_classes SET owner_id = ? WHERE id = ?').run('keeper', 'c');
  } finally { pause.open(); }
  const tiles = await list;
  expect(tiles.statusCode).toBe(200);
  for (const row of [tiles.json().find((a: Agent) => a.id === 'garden'), await b.read('/v1/agents/garden', 'o')]) {
    expect(row).toMatchObject({ ...common, role: 'owner', classId: 'c', sharedPaths: ['/fixture/owner/notes'] });
    expect(row).not.toHaveProperty('className');
  }
});

it('checks the audience of a delayed runtime diagnostic', async () => {
  const b = await fixture('o');
  const read = (viewer: string) => b.f.inject({ url: '/v1/agents/garden/logs', headers: { 'x-hatchabot-owner': viewer } });
  const owner = ['owner-' + 'a'.repeat(24), 'hatchabot.invalid'].join('@');
  const guest = ['guest-' + 'b'.repeat(24), 'hatchabot.invalid'].join('@');
  const diagnostic = `old connection: ${owner}\nnew connection: ${guest} (previous: ${owner})`;
  const logs = vi.spyOn(b.provider, 'logs').mockImplementation(async () => {
    await Promise.resolve();
    b.store.rawDb().prepare('UPDATE agents SET owner_id = ? WHERE id = ?').run('keeper', 'garden');
    return diagnostic;
  });
  try {
    const former = await read('o');
    expect(former.statusCode).toBe(404);
    expect(former.json()).toEqual({ error: 'Not found' });
    expect((await read('keeper')).json()).toEqual({ text: 'old connection: <redacted>\nnew connection: <redacted> (previous: <redacted>)' });
  } finally { logs.mockRestore(); }
});

it.each(['/v1/agents', '/v1/agents?all=1'])('projects the current roles after a second machine answers on %s', async url => {
  const b = await fixture('o');
  b.store.insertHost({ id: 'runner', ownerId: 'o', kind: 'cloud', provider: 'mock', name: 'Runner', settings: {}, createdAt: 'now' });
  b.agent('slow', { hostId: 'runner' });
  b.agent('manager', { ops: true });
  b.agent('leaving');
  b.store.insertMembership({ id: 'continuing', agentId: 'garden', userId: 'o', role: 'user', status: 'active', webChat: true });
  b.store.setBudget('machine', 'o', 20, 'warn', new Date().toISOString());
  const get = () => b.f.inject({ url, headers: { 'x-hatchabot-owner': 'o' } });
  const now = Date.now();
  const { runtimeRef } = await provisionRunning(b.provider, { agentId: 'garden', slug: 'garden',
    workspace: { files: {}, configPatch: { agentId: 'garden', authMode: 'api-key' } }, env: {} });
  b.store.setAgentRuntimeRef('garden', runtimeRef);
  answerCommand(b.provider, 'sh ' + sessionsReadShell('garden'), JSON.stringify({
    'agent:main:main': { updatedAt: now, lastChannel: 'webchat' },
    [webChatStoreKey('garden', 'o')]: { updatedAt: now - 6000, lastChannel: 'webchat' },
  }));
  b.store.setAgentSeen('o', 'garden', now - 5000);
  const initial = await get();
  expect(initial.statusCode).toBe(200);
  expect(initial.json().find((r: Agent) => r.id === 'garden').unread).toBe(true);
  expect(initial.json().find((r: Agent) => r.id === 'manager')).toHaveProperty('machineBudget');
  const info = b.provider.info.bind(b.provider);
  const pause = gate();
  vi.spyOn(b.provider, 'info').mockImplementation(async ref => {
    if (ref === 'docker://slow') { pause.reach(); await pause.held; }
    return info(ref);
  });
  const pending = Promise.resolve(get());
  await Promise.race([pause.reached, pending.then(r => { throw Error(r.body); })]);
  try {
    await new Promise<void>(resolve => setImmediate(resolve));
    b.store.rawDb().prepare("UPDATE agents SET owner_id = ? WHERE id IN ('garden', 'leaving')").run('next');
    b.store.rawDb().prepare('UPDATE hosts SET owner_id = ? WHERE id = ?').run('next', 'h1');
  } finally { pause.open(); }
  const result = await pending;
  if (url.includes('all=1')) {
    expect([result.statusCode, result.json()]).toEqual([403, { error: MACHINE_OWNER_ONLY }]);
  } else {
    expect(result.statusCode).toBe(200);
    const rows = result.json();
    expect(rows.map((r: Agent) => r.id).sort()).toEqual(['garden', 'manager', 'slow']);
    const guest = rows.find((r: Agent) => r.id === 'garden');
    expect(guest).toMatchObject({ role: 'user', ownerId: 'next', webChat: true, unread: false, envVars: [] });
    expect(guest).not.toHaveProperty('sharedPaths');
    expect(rows.find((r: Agent) => r.id === 'manager')).not.toHaveProperty('machineBudget');
    expect(rows).toEqual((await get()).json());
  }
});

it.each(['/v1/agents', '/v1/recent'])('keeps visibility and the fields in %s in one SQLite snapshot', async url => {
  const db = sourceDatabase({ sharedServingLock: true }), writer = db.open(), b = await box(db.store);
  onTestFinished(() => b.f.close());
  b.agent('garden', { state: 'STOPPED' });
  const savePreview = (store: Store, text: string) => store.setAgentRecent('garden', { lastActiveAt: Date.now(), sessions: {
    'agent:main:main': { at: Date.now(), role: 'assistant', text },
  } });
  savePreview(b.store, 'Before handover');
  const adopt = () => writer.adoption.exclusive(() => writer.transact(() => {
    writer.adoptLocalOwnerData('next', 'o');
    savePreview(writer, 'After handover');
    writer.insertChannel({ id: 'new', agentId: 'garden', kind: 'telegram', accountId: 'newbot', secretRef: 'fixture/new', deepLink: 'https://example.invalid/new', createdAt: 'now' });
  }));
  const visible = b.store.listVisibleAgents.bind(b.store);
  vi.spyOn(b.store, 'listVisibleAgents').mockImplementationOnce(visible).mockImplementationOnce(viewer => {
    const rows = visible(viewer);
    // Upgrade the admitted reader, then try to write on a sibling connection between the two reads.
    try { adopt(); } catch (err) { if ((err as { code?: string }).code !== 'SQLITE_BUSY') throw err; }
    return rows;
  });
  const get = async (viewer: string) => {
    const r = await b.f.inject({ url, headers: { 'x-hatchabot-owner': viewer } });
    expect(r.statusCode, r.body).toBe(200);
    return url.endsWith('recent') ? r.json().items : r.json();
  };
  const before = await get('o');
  expect(before).toHaveLength(1);
  if (url.endsWith('recent')) expect(before[0].line).toBe('Before handover');
  else {
    expect(before[0].role).toBe('owner');
    expect(before[0]).not.toHaveProperty('botUsername');
  }
  expect(b.store.listVisibleAgents).toHaveBeenCalledTimes(2);
  if (writer.getAgent('garden')?.ownerId === 'o') await adopt();
  expect(await get('o')).toEqual([]);
  expect((await get('next'))[0]).toMatchObject(url.endsWith('recent') ? { line: 'After handover' } : { botUsername: 'newbot' });
});

it.each(['completion', 'failure'])('uses the owner at backup restore %s', async kind => {
  const b = await fixture('o');
  b.store.updateOperation('move', { status: 'succeeded' });
  const date = '2026-09-26';
  const result = { date, running: true, undone: ['A former member stays removed.'] };
  const diagnostic = 'Could not put back the safety copy in /fixture/restore.';
  const restore = vi.spyOn(backup, 'restoreAgentFromBackup');
  try {
    for (const owner of ['keeper', 'o']) {
      restore.mockImplementationOnce(async () => {
        await Promise.resolve();
        b.store.rawDb().prepare('UPDATE agents SET owner_id = ? WHERE id = ?').run(owner, 'garden');
        if (kind === 'failure') throw new backup.RestoreError(diagnostic);
        return result;
      });
      const response = await b.f.inject({ method: 'POST', url: '/v1/backups/restore?wait=1',
        headers: { 'x-hatchabot-owner': 'o' }, payload: { agentId: 'garden', date } });
      expect(response.statusCode).toBe(kind === 'failure' ? 400 : 200);
      expect(response.json()).toEqual(kind === 'failure'
        ? { error: owner === 'o' ? diagnostic : 'The restore failed. Ask the agent’s owner for details.' }
        : owner === 'o' ? result : { date, running: true });
    }
  } finally { restore.mockRestore(); }
});

it.each(['keeper', 'o'])('scopes backup restore replies when the agent belongs to %s', async agentOwner => {
  const b = await fixture(agentOwner);
  markAgentRows(b.store);
  const mine = agentOwner === 'o';
  const date = '2026-09-26';
  const post = (wait = false) => b.f.inject({ method: 'POST', url: '/v1/backups/restore' + (wait ? '?wait=1' : ''),
    headers: { 'x-hatchabot-owner': 'o' }, payload: { agentId: 'garden', date } });
  const held = await post();
  expect(held.statusCode).toBe(409);
  expect(held.json()).toEqual(mine
    ? { error: 'private outcome Choose what to do on its page first (Alerts).', operation: 'move' }
    : { error: 'An operation is held. The agent’s owner must choose how to recover it in Alerts.' });
  b.store.updateOperation('move', { status: 'succeeded' });
  const completed = { date, running: true, undone: ['Private former member stays removed.'] };
  // Keep the registered route, its checks, reservation and operation replies. Only the volume restore is simulated.
  const restore = vi.spyOn(backup, 'restoreAgentFromBackup');
  try {
    restore.mockResolvedValue(completed);
    for (const wait of [true, false]) {
      const res = await post(wait);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual(mine ? completed : { date, running: true });
    }
    restore.mockRejectedValue(new backup.RestoreError('Failed to read /fixture/owner/archive'));
    const failed = await post(true);
    expect(failed.statusCode).toBe(400);
    expect(failed.json()).toEqual({ error: mine ? 'Failed to read /fixture/owner/archive' : 'The restore failed. Ask the agent’s owner for details.' });
    for (const reason of [new AgentBusyError('private reason for the reservation'), new PendingClassDetachError()]) {
      restore.mockRejectedValue(reason);
      const busy = await post();
      expect(busy.statusCode).toBe(409);
      expect(busy.json()).toEqual({ error: mine ? reason.userMessage : 'Another operation is already running on this agent.' });
    }
    const confirm = 'This set was made under an earlier key. Confirm to continue.';
    restore.mockRejectedValue(new backup.RestoreError(confirm, 'other_key'));
    expect((await post()).json()).toEqual({ code: 'other_key', error: confirm });
    restore.mockRejectedValue(Object.assign(new Error('read failed'), { userMessage: 'Private volume name' }));
    const unexpected = await post(true);
    expect(unexpected.statusCode).toBe(500);
    expect(unexpected.json()).toEqual({ error: mine ? 'Private volume name' : 'The restore failed. Ask the agent’s owner for details.' });
    restore.mockImplementation(async deps => {
      b.store.insertOperation({ ...b.store.getOperation('move')!, id: 'restore-garden', kind: 'restore-backup',
        params: { date }, status: 'held' });
      deps.onOperation?.('restore-garden');
      return completed;
    });
    const accepted = await post();
    expect(accepted.statusCode, accepted.body).toBe(202);
    expect(accepted.body).not.toMatch(futureAgentField);
    const { agent, operation } = accepted.json();
    if (mine) {
      expect(agent).toMatchObject({ id: 'garden', gatewayPort: b.gateway.port, paramValues: { tone: 'private choice' } });
      expect(operation).toMatchObject({ id: 'restore-garden', outcome: 'private outcome', recovery: { actions: [{ action: 'resume' }] } });
    } else {
      expect(accepted.json()).toEqual({ operation: { id: 'restore-garden', status: 'held' }, agent: {
        ...memberDetail, operation: { kind: 'restore-backup', kindLabel: 'Restore from a backup', status: 'held' },
      } });
      expect((await b.f.inject({ url: '/v1/operations/restore-garden', headers: { 'x-hatchabot-owner': 'o' } })).statusCode).toBe(404);
    }
  } finally { restore.mockRestore(); }
});

it('preserves the row and list fields used by each viewer when the optional features are populated', async () => {
  const b = await fixture();
  const { publicAgent } = createAgentView({ store: b.store, providerFor: () => b.provider,
    archivingNow: () => ({ at: 'now', step: 'saving' }), modelWaitingForImage: () => undefined });
  // The consumer inventory is independent of the production field lists. Give each
  // passthrough a distinct value so dropping or swapping two mappings fails here.
  const values = (names: string) => Object.fromEntries(names.trim().split(/\s+/).map(key => [key, 'fixture ' + key]));
  const sharedRow = { icon: '🌱', iconColor: '#008800', hibernatedAt: 'yesterday' };
  const ownerRow = {
    allowKnocks: true, appliedProfileAt: 'yesterday', appliedProfileId: 'old-profile', appliedModel: 'old-model',
    browser: true, classId: 'fleet-class', cronTriggers: true, embedMode: 'shared', appliedEmbedMode: 'baked',
    embedIndexedAt: 'yesterday', embedIndexError: 'private error', exportedAt: 'today', filesMaxMb: 8,
    group: 'Garden', groupAccess: { mode: 'off' }, hibernate: 'never', image: 'garden-image', memoryCap: '4g',
    migratedTo: 'fixture destination', parameters: [{ key: 'tone', label: 'Tone', type: 'text', required: true, target: 'soul' }],
    parentAgentId: 'parent', rebuildOnStart: 'today', richMessages: false, sortOrder: 4, swapAllowance: '1g',
    attentionAck: 'last alert',
  } satisfies Partial<Agent>;
  const sharedList = values(`botUsername deepLink lastActiveAt lastActivityAt unread
    hostUnreachable dockerDown notAnsweringSince queuedForRebuild openclawVersion latestOpenclawVersion updateAvailable
    rebuiltAt rebuildDueAt startedAt restarts lastExitCode selfRestarts memoryCapEffective memoryPeakBytes
    memoryCapHits memoryKills swapAllowanceEffective swapInEffect swapBytes rebuild`);
  const ownerList = values(`hostName peersPending imageTrial imageIsDefault progress modelWarm
    budget budgetPaused budgetSwitch budgetCheaper handoverCutOff machineBudget machineStep spendStep
    spike accessAlert stuck searchTrouble capabilityAlerts instructionSize diskOver telegramSkipped contextReset
    botPooled botNamePending botNamedAt swapAllowanceDefault swapWithheld swapFix`);
  const row = { ...b.store.getAgent('garden')!, ...sharedRow, ...ownerRow, model: 'next model' };
  const extra = { ...sharedList, ...ownerList, webChat: true };
  // Each viewer with the role of its seat, as the roster and the detail route give it (store.accessRole).
  const roleOf = (viewer: string) => b.store.accessRole('garden', viewer);
  expect([roleOf('keeper'), roleOf('reader')]).toEqual(['owner', 'user']);
  const mine = publicAgent(row, 'keeper', { ...extra, role: roleOf('keeper') });
  const member = publicAgent(row, 'reader', { ...extra, role: roleOf('reader') });
  // A model switch under way: the owner sees what it is switching to and whether a rebuild waits.
  expect(mine).toMatchObject({ ...sharedRow, ...ownerRow, ...sharedList, ...ownerList, role: 'owner',
    model: row.appliedModel, modelOverride: row.model, pendingModel: 'm', rebuildWaits: true, profileDefaultModel: 'm',
    hasGateway: true, keepsLogins: true, hasParamFiles: false, busy: false });
  // The member's reply whole, as it goes on the wire: a computed owner field added to it
  // (pendingModel, modelOverride, rebuildWaits during this switch) fails here (HB-1699).
  expect(JSON.parse(JSON.stringify(member))).toEqual({ ...memberDetail, ...sharedRow, ...sharedList, webChat: true, role: 'user',
    model: row.appliedModel, movedAway: true, archiving: { at: 'now', step: 'saving' } });
  for (const field of [...Object.keys(ownerRow), ...Object.keys(ownerList)]) expect(member).not.toHaveProperty(field);
});

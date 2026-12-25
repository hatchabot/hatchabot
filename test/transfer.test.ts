import { describe, expect, it, onTestFinished, vi } from 'vitest';
import Database from 'better-sqlite3';
import { gzipSync, gunzipSync } from 'node:zlib';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exportAgent, importAgent, MAX_RAW_STATE_BYTES, MAX_STATE_BYTES, packExport, peekFormat, stateAllowance, tooLarge, TransferError, unpackExport, type ExportManifest } from '../src/orchestrator/transfer/transfer.js';
import { exportTemplate, importTemplate, readTemplate } from '../src/orchestrator/transfer/template.js';
import { templateFileHashes } from '../src/domain/templateParams.js';
import { createAgentView } from '../src/orchestrator/lifecycle/agentView.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { Store } from '../src/store/store.js';
import type { ChannelProvisioner } from '../src/channels/channel.js';
import { InvalidBotTokenError, TelegramUnavailableError } from '../src/channels/telegramManual.js';
import { clearBusy, isBusy } from '../src/orchestrator/coordination/busy.js';
import { SimulatedCrash } from '../src/orchestrator/coordination/operations.js';
import { quietOperations } from './helpers/quietOperations.js';
import { NO_OPS_DOOR } from '../src/ops/opsServer.js';
import { LocalSecretStore } from '../src/secrets/localSecretStore.js';
import { resumeImport, startCutOffDownloads } from '../src/orchestrator/transfer/transfer.js';
import { turnWatch } from './helpers/lockTurns.js';
import { testWorld } from './helpers/testWorld.js';
import { MemSecrets } from './helpers/memSecrets.js';

const channelStub = { kind: 'telegram' } as unknown as ChannelProvisioner;

async function installation(owner = 'o', db = new Database(':memory:')) {
  const store = new Store(db);
  const secrets = new MemSecrets();
  const provider = new MockProvider();
  store.insertHost({
    id: 'h1', ownerId: owner, kind: 'local', provider: 'mock', name: 'box',
    settings: {}, createdAt: 'now',
  });
  store.insertAIProfile({
    id: 'p1', ownerId: owner, name: 'Claude', vendor: 'anthropic', kind: 'api_key',
    model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now',
  });
  await secrets.put('ai/p1', 'sk-test');
  const deps = { afterStart: () => {}, store, operations: quietOperations(store), opsDoor: NO_OPS_DOOR, secrets, provider, channel: channelStub, sleep: async () => {} };
  return { store, secrets, provider, deps };
}

async function seedSourceAgent(src: Awaited<ReturnType<typeof installation>>) {
  const { store, secrets, provider } = src;
  store.insertAgent({
    id: 'a1', ownerId: 'o', name: 'Kitchen', slug: 'kitchen', state: 'PROVISIONING',
    aiProfileId: 'p1', hostId: 'h1', persona: 'helps cook', sharedMemory: true,
    createdAt: 'now', updatedAt: 'now',
  });
  store.insertMembership({ id: 'm1', agentId: 'a1', userId: 'o', role: 'owner', status: 'active', channelUserId: '111' });
  store.insertMembership({ id: 'm2', agentId: 'a1', userId: 'member-x', role: 'user', displayName: 'Gran', status: 'active', channelUserId: '222' });
  await secrets.put('chan/a1', 'bot-token-123');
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
  provider.stateStore.set(runtimeRef, Buffer.from('the-agents-memory'));
  return runtimeRef;
}

it('the local import token and channel claim commit under the same pool check and write lock', async () => {
  const src = await installation();
  await seedSourceAgent(src);
  const { data } = await exportAgent(src.deps, 'a1', { purpose: 'run-elsewhere' });
  const dir = mkdtempSync(join(tmpdir(), 'hb-import-channel-'));
  const path = join(dir, 'store.sqlite');
  const db = new Database(path);
  const dst = await installation('importer', db);
  const peer = new Store(new Database(path, { timeout: 0 }));
  onTestFinished(() => { peer.rawDb().close(); db.close(); rmSync(dir, { recursive: true, force: true }); });
  const secrets = new LocalSecretStore(db, Buffer.alloc(32, 1));
  await secrets.put('ai/p1', 'fixture-key');
  const events: string[] = [];
  const poolHas = dst.store.telegramPoolHas.bind(dst.store);
  vi.spyOn(dst.store, 'telegramPoolHas').mockImplementation(name => {
    if (db.inTransaction) {
      events.push('pool');
      expect(() => peer.transact(() => {}, 'immediate')).toThrow(/database is locked/);
    }
    return poolHas(name);
  });
  const put = secrets.putSync.bind(secrets);
  vi.spyOn(secrets, 'putSync').mockImplementation((ref, value) => {
    if (ref.startsWith('channel/')) events.push('secret:' + db.inTransaction);
    put(ref, value);
  });
  const insert = dst.store.insertChannel.bind(dst.store);
  vi.spyOn(dst.store, 'insertChannel').mockImplementation(row => {
    events.push('channel:' + db.inTransaction);
    expect(peer.rawDb().prepare('SELECT ref FROM secrets WHERE ref = ?').get(row.secretRef)).toBeUndefined();
    insert(row);
  });
  const imported = await importAgent({ ...dst.deps, secrets }, data, { ownerId: 'importer', afterStart: () => {} });
  expect(events).toEqual(['pool', 'secret:true', 'channel:true']);
  expect(await secrets.get(dst.store.getChannelForAgent(imported.id)!.secretRef)).toBe('bot-token-123');
});

it.each(['data-source/', 'agent-env/'])('restart removes an external %s secret written before its binding', async prefix => {
  const src = await installation();
  await seedSourceAgent(src);
  const { data } = await exportAgent(src.deps, 'a1');
  const manifest = JSON.parse(gunzipSync(data).toString('utf8')) as ExportManifest;
  manifest.agent.dataSources = [{ kind: 'git', access: 'ro', mountName: 'notes', repoUrl: 'git@git.example.org:house/notes.git', deployKey: 'fixture-key' }];
  manifest.envVars = [{ name: 'NOTES_PATH', value: 'fixture-value' }];
  const dir = mkdtempSync(join(tmpdir(), 'hb-import-secret-'));
  const path = join(dir, 'store.sqlite');
  const db = new Database(path);
  onTestFinished(() => { if (db.open) db.close(); rmSync(dir, { recursive: true, force: true }); });
  const dst = await installation('importer', db);
  let id = '';
  const put = dst.secrets.put.bind(dst.secrets);
  vi.spyOn(dst.secrets, 'put').mockImplementation(async (ref, value) => {
    await put(ref, value);
    if (ref.startsWith(prefix)) throw new SimulatedCrash();
  });
  await expect(importAgent(dst.deps, gzipSync(JSON.stringify(manifest)), { ownerId: 'importer', afterStart: () => {}, onOperation: op => { id = op; } }))
    .rejects.toBeInstanceOf(SimulatedCrash);
  expect([...dst.secrets.map.keys()].some(ref => ref.startsWith(prefix))).toBe(true);
  db.close();
  const reopened = new Store(new Database(path));
  try {
    await resumeImport({ ...dst.deps, store: reopened, operations: quietOperations(reopened) }, id);
    expect(reopened.getOperation(id)?.status).toBe('rolled_back');
    expect([...dst.secrets.map.keys()].filter(ref => ref !== 'ai/p1')).toEqual([]);
  } finally { reopened.rawDb().close(); }
});

it('a separate backend retains import cleanup until its channel token is deleted', async () => {
  const src = await installation();
  await seedSourceAgent(src);
  const { data } = await exportAgent(src.deps, 'a1', { purpose: 'run-elsewhere' });
  const dst = await installation('importer');
  const reads = vi.spyOn(dst.store, 'telegramPoolHas').mockReturnValueOnce(false).mockReturnValue(true);
  dst.secrets.before = call => {
    if (call.op === 'delete' && call.ref.startsWith('channel/')) throw new Error('backend unavailable');
  };
  const update = dst.store.updateOperation.bind(dst.store);
  let cleanupWrites = 0;
  vi.spyOn(dst.store, 'updateOperation').mockImplementation((id, patch) => {
    if (patch.params?.cleanupSecretRefs && ++cleanupWrites === 1) {
      throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
    }
    return update(id, patch);
  });
  let id = '';
  await expect(importAgent(dst.deps, data, { ownerId: 'importer', afterStart: () => {}, onOperation: op => { id = op; } }))
    .rejects.toThrow(/cleanup is waiting/i);
  expect(cleanupWrites).toBe(2);
  expect(dst.store.getOperation(id)?.status).toBe('held');
  expect([...dst.secrets.map.keys()].some(ref => ref.startsWith('channel/'))).toBe(true);
  dst.secrets.before = undefined;
  reads.mockRestore();
  await resumeImport(dst.deps, id);
  expect(dst.store.getOperation(id)?.status).toBe('rolled_back');
  expect([...dst.secrets.map.keys()].some(ref => ref.startsWith('channel/'))).toBe(false);
});

it.each([
  ['full', false], ['full', true], ['template', false], ['template', true],
] as const)('carries the shared description through %s transfer after the last declaration is removed (edited: %s)', async (kind, edited) => {
  const src = await installation();
  await seedSourceAgent(src);
  const template = 'Indexes {{folder}}';
  const rendered = 'Indexes the private garden';
  src.store.setAgentPersona('a1', template);
  src.store.setAgentParameters('a1', [{ key: 'folder', label: 'Folder', type: 'text', required: true, target: 'soul' }]);
  src.store.setAgentParamState('a1', { folder: 'the private garden' }, { persona: edited ? rendered : template }, template);
  src.store.setAgentPersona('a1', rendered);
  src.store.setAgentParameters('a1', null);

  const dst = await installation('importer');
  let id: string;
  if (kind === 'full') {
    const { data } = await exportAgent(src.deps, 'a1');
    id = (await importAgent(dst.deps, data, { afterStart: () => {}, ownerId: 'importer' })).id;
  } else {
    const { data } = await exportTemplate(src.deps, 'a1');
    const manifest = await readTemplate(data);
    expect(JSON.stringify(manifest)).not.toContain('the private garden');
    id = importTemplate(dst.deps, manifest, { ownerId: 'importer', values: { folder: 'our seedlings' } }).agent.id;
  }
  const committed = dst.store.getAgent(id)!;
  const { publicAgent } = createAgentView({ store: dst.store, providerFor: () => dst.provider,
    archivingNow: () => undefined, modelWaitingForImage: () => undefined });
  if (kind === 'full' || edited) expect(committed.parameters).toBeUndefined();
  else expect(committed.parameters).toMatchObject([{ key: 'folder' }]);
  expect(publicAgent(committed, 'importer').persona).toBe(kind === 'full' ? rendered : edited ? '' : 'Indexes our seedlings');
  expect(publicAgent(committed, 'reader').persona).toBe(edited ? 'Shared agent' : 'Indexes …');
});

it.each([true, false])('checks a literal word in a template preview against answers the copy can change (declared: %s)', async declared => {
  const src = await installation();
  await seedSourceAgent(src);
  const original = 'Grow mint in {{folder}}';
  src.store.setAgentPersona('a1', original);
  src.store.setAgentParameters('a1', [{ key: 'folder', label: 'Folder', type: 'text', required: true, target: 'soul' }]);
  src.store.setAgentParamState('a1', { folder: 'mint' }, { persona: original }, original);
  src.store.setAgentPersona('a1', 'Grow mint in mint');
  if (!declared) src.store.setAgentParameters('a1', null);
  const { data } = await exportTemplate(src.deps, 'a1');
  const dst = await installation('importer');
  const template = await readTemplate(data);
  const { agent } = importTemplate(dst.deps, template, { ownerId: 'importer', values: declared ? { folder: 'herbs' } : {} });
  const { publicAgent } = createAgentView({ store: dst.store, providerFor: () => dst.provider,
    archivingNow: () => undefined, modelWaitingForImage: () => undefined });
  const row = dst.store.getAgent(agent.id)!;
  expect(publicAgent(row, 'reader').persona).toBe(declared ? 'Grow mint in …' : 'Shared agent');
  expect(publicAgent(row, 'importer').persona).toBe(declared ? 'Grow mint in herbs' : '');
});

describe('curated choices in full transfers', () => {
  it.each([undefined, [], ['gog', 'hatchabot-research']])('retains %j and reapplies it in the new runtime', async (selection) => {
    const src = await installation();
    await seedSourceAgent(src);
    if (selection !== undefined) src.store.setAgentCuratedSkills('a1', selection);
    const { data } = await exportAgent(src.deps, 'a1');
    const manifest = JSON.parse(gunzipSync(data).toString('utf8'));
    expect(manifest.agent.curatedSkills).toEqual(selection);
    const dst = await installation('importer');
    const agent = await importAgent(dst.deps, data, { afterStart: () => {}, ownerId: 'importer' });
    expect(dst.store.getAgent(agent.id)!.curatedSkills).toEqual(selection);
    expect(dst.store.getAgent(agent.id)!.appliedCuratedSkills).toEqual(selection);
  });

  it('refuses unknown choices before creating an agent or restoring files', async () => {
    const src = await installation();
    await seedSourceAgent(src);
    const manifest = JSON.parse(gunzipSync((await exportAgent(src.deps, 'a1')).data).toString('utf8'));
    manifest.agent.curatedSkills = ['not-curated'];
    const dst = await installation('importer');
    await expect(importAgent(dst.deps, gzipSync(JSON.stringify(manifest)), { afterStart: () => {}, ownerId: 'importer' })).rejects.toThrow();
    expect(dst.store.listAllActiveAgents()).toEqual([]);
  });
});

describe('an imported bot token is checked (2026-09-25)', () => {
  it.each(['/v1/agents/restore', '/v1/agents/import?wait=1'])('reports a Telegram outage and a refused token on %s (HB-1876)', async (url) => {
    const src = await installation();
    await seedSourceAgent(src);
    const { data } = await exportAgent(src.deps, 'a1', { purpose: 'run-elsewhere' });
    const dst = await installation('importer');
    const w = testWorld({ store: dst.store, secrets: dst.secrets });
    const verifyImportedToken = vi.fn().mockRejectedValueOnce(new TelegramUnavailableError('fixture outage'))
      .mockRejectedValueOnce(new InvalidBotTokenError('token refused'));
    const routes = await w.register({ verifyImportedToken });
    try {
      const restore = () => w.f.inject({ method: 'POST', url, payload: data,
        headers: { 'content-type': 'application/octet-stream', 'x-hatchabot-owner': 'importer' } });
      const outage = await restore();
      expect(outage.statusCode, outage.body).toBe(503);
      expect(outage.json().error).toMatch(/Try the import again/);
      const refused = await restore();
      expect(refused.statusCode, refused.body).toBe(400);
      expect(refused.json().error).toMatch(/Telegram rejected.*Export the agent again/);
    } finally { await routes.stop(); await w.f.close(); }
  });

  it('the app\'s verifier must accept it and name the same bot; a file naming someone else\'s bot is refused and nothing is left behind', async () => {
    const src = await installation();
    await seedSourceAgent(src);
    const { data } = await exportAgent(src.deps, 'a1', { purpose: 'run-elsewhere' });
    const dst = await installation('importer');
    await expect(importAgent(dst.deps, data, { afterStart: () => {}, ownerId: 'importer', verifyToken: async () => 'someone_elses_bot' })).rejects.toThrow(/belongs to @someone_elses_bot, not @kitchenbot/);
    expect(dst.store.listAllActiveAgents()).toHaveLength(0);
    await expect(importAgent(dst.deps, data, { afterStart: () => {}, ownerId: 'importer', verifyToken: async () => { throw new Error('401'); } })).rejects.toThrow(/Telegram rejected the bot token/);
    // Telegram not answering is not a bad token: try again (review of HB-0552).
    await expect(importAgent(dst.deps, data, { afterStart: () => {}, ownerId: 'importer', verifyToken: async () => { throw new TelegramUnavailableError('made-up outage'); } })).rejects.toThrow(/did not answer.*Try the import again/);
    const seen: string[] = [];
    const agent = await importAgent(dst.deps, data, { afterStart: () => {}, ownerId: 'importer', verifyToken: async (t) => { seen.push(t); return 'KitchenBot'; } }); // case-insensitive, as Telegram is
    expect(seen).toEqual(['bot-token-123']);
    expect(dst.store.getChannelForAgent(agent.id)?.accountId).toBe('kitchenbot');
  });
});

describe('export failure handling', () => {
  it('restarts a running agent if the snapshot fails after quiescing', async () => {
    const src = await installation();
    const ref = await seedSourceAgent(src);
    src.provider.exportState = async () => { throw new Error('docker exploded'); };
    await expect(exportAgent(src.deps, 'a1')).rejects.toThrow(/docker exploded/);
    // Not stranded STOPPED: a plain export must leave a running agent running.
    expect(src.store.getAgent('a1')!.state).toBe('RUNNING');
    expect(src.provider.runtimes.get(ref)!.phase).toBe('running');
  });

  it('refuses an over-large agent with a clear message, and restarts it', async () => {
    const src = await installation();
    await seedSourceAgent(src);
    // Fake a huge volume without allocating it: the size guard reads .length
    // and throws before touching the bytes.
    src.provider.exportState = async () => ({ length: 200 * 1024 * 1024 } as any);
    await expect(exportAgent(src.deps, 'a1')).rejects.toThrow(/too large to move/);
    expect(src.store.getAgent('a1')!.state).toBe('RUNNING');
  });

  it('a state at the limit with large environment values is refused, not written as a file no import can read; the agent runs again (HB-0582)', async () => {
    const src = await installation();
    await seedSourceAgent(src);
    for (let i = 0; i < 64; i++) {
      await src.secrets.put(`agent-env/big-${i}`, 'x'.repeat(8192));
      src.store.insertAgentEnv({ id: `big-${i}`, agentId: 'a1', name: `MADE_UP_${i}`, secretRef: `agent-env/big-${i}`, createdAt: 'now' });
    }
    // At the limit for a small manifest: let through by the first check, over the ceiling with these values.
    let encoded = false;
    src.provider.exportState = async () => ({ length: MAX_RAW_STATE_BYTES, toString: () => { encoded = true; return ''; } } as any);
    await expect(exportAgent(src.deps, 'a1')).rejects.toThrow(/too large to move as a single file \(the limit is about \d+ MB with its settings and environment values\)/);
    expect(encoded).toBe(false);
    expect(src.store.getAgent('a1')!.state).toBe('RUNNING');
  });

  it('the same agent measured near the limit is refused before the stop, its env values counted (review of HB-0582)', async () => {
    const src = await installation();
    const ref = await seedSourceAgent(src);
    for (let i = 0; i < 64; i++) {
      await src.secrets.put(`agent-env/big-${i}`, 'x'.repeat(8192));
      src.store.insertAgentEnv({ id: `big-${i}`, agentId: 'a1', name: `MADE_UP_${i}`, secretRef: `agent-env/big-${i}`, createdAt: 'now' });
    }
    let tarred = false;
    src.provider.exportState = async () => { tarred = true; return { length: MAX_RAW_STATE_BYTES - 1000, toString: () => '' } as any; };
    // Under the limit for the state alone, over what the file can carry beside 512 KB of values.
    vi.spyOn(src.provider, 'inspectPortableState').mockResolvedValue({ bytes: MAX_RAW_STATE_BYTES - 1000, omittedEnv: [] });
    await expect(exportAgent(src.deps, 'a1')).rejects.toThrow(/too large to move as a single file \(the limit is about \d+ MB with its settings and environment values\)/);
    expect(tarred).toBe(false);
    expect(src.provider.runtimes.get(ref)!.phase).toBe('running'); // never stopped
    expect(src.store.getAgent('a1')!.state).toBe('RUNNING');
  });

  it('with no room at all beside the settings and environment values, refused at once: the volume is never measured (twelfth review)', async () => {
    const src = await installation();
    const ref = await seedSourceAgent(src);
    // The manifest without its state measured as all but filling the file, without
    // building 256 MB of values: only that one measure is answered so.
    const measure = vi.spyOn(src.provider, 'inspectPortableState');
    const realLength = Buffer.byteLength;
    const spy = vi.spyOn(Buffer, 'byteLength').mockImplementation(((s: string, enc?: BufferEncoding) =>
      typeof s === 'string' && s.includes('"envVars"') && s.includes('"state":""') ? MAX_STATE_BYTES - 1000 : realLength.call(Buffer, s, enc)) as typeof Buffer.byteLength);
    let tarred = false;
    src.provider.exportState = async () => { tarred = true; return { length: 1000, toString: () => '' } as any; };
    try {
      await expect(exportAgent(src.deps, 'a1')).rejects.toThrow(/settings and environment values alone come to about \d+ MB, next to the \d+ MB a single file can hold, so there is no room for its saved state/);
    } finally { spy.mockRestore(); }
    expect(measure).not.toHaveBeenCalled();
    expect(tarred).toBe(false);
    expect(src.provider.runtimes.get(ref)!.phase).toBe('running'); // never stopped
    expect(src.store.getAgent('a1')!.state).toBe('RUNNING');
  });

  it('what the check before the stop lets through is what the file carries: one measure of this file, not a bound (second review of HB-0582)', async () => {
    const src = await installation();
    await seedSourceAgent(src);
    for (let i = 0; i < 16; i++) {
      await src.secrets.put(`agent-env/big-${i}`, 'x'.repeat(8192));
      src.store.insertAgentEnv({ id: `big-${i}`, agentId: 'a1', name: `MADE_UP_${i}`, secretRef: `agent-env/big-${i}`, createdAt: 'now' });
    }
    let size = 1000;
    src.provider.exportState = async () => ({ length: size, toString: () => '', subarray: () => Buffer.alloc(0) } as any);
    const file = await exportAgent(src.deps, 'a1');
    const manifest = JSON.parse(gunzipSync(file.data).toString());
    manifest.state = '';
    const allowance = stateAllowance(Buffer.byteLength(JSON.stringify(manifest)));
    // A state of exactly that is carried; one byte more is refused after the tar, by the same measure.
    size = allowance;
    await expect(exportAgent(src.deps, 'a1')).resolves.toMatchObject({ filename: expect.any(String) });
    size = allowance + 1;
    await expect(exportAgent(src.deps, 'a1')).rejects.toThrow(/too large to move as a single file/);
    // A plain agent's file is small: the whole ceiling, none of it held back for a bound.
    const plain = await installation();
    await seedSourceAgent(plain);
    const small = JSON.parse(gunzipSync((await exportAgent(plain.deps, 'a1')).data).toString());
    small.state = '';
    expect(stateAllowance(Buffer.byteLength(JSON.stringify(small)))).toBe(MAX_RAW_STATE_BYTES);
  });
});

describe('image-build failures during import', () => {
  it('refuses a second import that would build the same derived image concurrently', async () => {
    const src = await installation();
    await seedSourceAgent(src);
    const manifest = JSON.parse(gunzipSync((await exportAgent(src.deps, 'a1')).data).toString('utf8'));
    delete manifest.channel;
    const name = 'fixture-tools', tag = 'hatchabot-runtime:derived-fixture-tools';
    manifest.image = { tag, recipe: { base: 'hatchabot-runtime:latest', packages: [], lines: 'RUN true', channels: [] } };
    const archive = (slug: string) => gzipSync(JSON.stringify({ ...manifest, agent: { ...manifest.agent, slug, name: slug } }));
    const dst = await installation('importer');
    let release!: () => void, entered!: () => void, builds = 0;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const building = new Promise<void>(resolve => { entered = resolve; });
    const build = dst.provider.buildImage.bind(dst.provider);
    dst.provider.buildImage = async (...args) => { if (++builds === 1) { entered(); await gate; } return build(...args); };
    const first = importAgent(dst.deps, archive('first-copy'), { afterStart: () => {}, ownerId: 'importer', mayBuild: true, image: 'build' });
    let second: Promise<unknown> | undefined;
    try {
      await building;
      const watch = turnWatch();
      const refused = vi.fn();
      second = importAgent(dst.deps, archive('second-copy'), { afterStart: () => {}, ownerId: 'importer', mayBuild: true, image: 'build' }).catch(refused);
      await watch.waitsOrEnds('the second import to answer or queue', second);
      expect(refused).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 409, message: expect.stringMatching(/already.*building/i) }));
      expect(builds).toBe(1);
    } finally { release(); await first; await second; }
    expect(dst.store.getDerivedImage(name)?.status).toBe('READY');
    expect(dst.store.listAllActiveAgents().map(agent => agent.slug)).toEqual(['first-copy']);
  });

  // A record READY and of no known machine is built as a copy, which never
  // writes it (HB-1572): it stays READY. One whose last build failed is the
  // import's own build: FAILED again, with why.
  it.each([undefined, 'READY', 'FAILED'] as const)('settles a thrown build failure with an existing image record = %s', async existing => {
    const src = await installation();
    await seedSourceAgent(src);
    const manifest = JSON.parse(gunzipSync((await exportAgent(src.deps, 'a1')).data).toString('utf8'));
    const name = 'fixture-tools', tag = 'hatchabot-runtime:derived-fixture-tools', base = 'hatchabot-runtime:latest';
    manifest.image = { tag, recipe: { base, packages: [], lines: 'RUN true', channels: [] } };
    const dst = await installation('importer');
    if (existing) {
      dst.store.upsertDerivedImage({ name, tag, base, dockerfile: 'RUN true', createdBy: 'importer' });
      dst.store.setDerivedImageStatus(name, existing, existing === 'FAILED' ? 'an earlier failure' : null);
    }
    // buildImage can throw before Docker starts, e.g. mkdtemp on a full disk.
    dst.provider.buildImage = async () => { throw new Error('ENOSPC: no space left for the build context'); };
    await expect(importAgent(dst.deps, gzipSync(JSON.stringify(manifest)), { afterStart: () => {}, ownerId: 'importer', mayBuild: true, image: 'build' }))
      .rejects.toThrow(/no space left for the build context/);
    expect(dst.store.listAllActiveAgents()).toEqual([]);
    if (existing === 'FAILED') expect(dst.store.getDerivedImage(name)).toMatchObject({ status: 'FAILED', error: expect.stringMatching(/no space left/) });
    else if (existing === 'READY') expect(dst.store.getDerivedImage(name)).toMatchObject({ status: 'READY', error: null });
    else expect(dst.store.getDerivedImage(name)).toBeUndefined();
  });

  it("cuts a thrown build failure too long for the rolled-back reason at the end of a word, in its room (HB-1333 review)", async () => {
    const src = await installation();
    await seedSourceAgent(src);
    const manifest = JSON.parse(gunzipSync((await exportAgent(src.deps, 'a1')).data).toString('utf8'));
    const tag = 'hatchabot-runtime:derived-fixture-tools';
    manifest.image = { tag, recipe: { base: 'hatchabot-runtime:latest', packages: [], lines: 'RUN true', channels: [] } };
    const dst = await installation('importer');
    const words = Array.from({ length: 120 }, (_, i) => `made-up-step-${i}`).join(' ');
    dst.provider.buildImage = async () => { throw new Error(words); };
    const said = await importAgent(dst.deps, gzipSync(JSON.stringify(manifest)), { afterStart: () => {}, ownerId: 'importer', mayBuild: true, image: 'build' }).then(() => '', (e: Error) => e.message);
    const cause = /\((the image .*)\)$/.exec(said)?.[1] ?? '';
    expect(cause.startsWith(`the image ${tag} could not be built here: made-up-step-0 made-up-step-1 `)).toBe(true);
    expect(cause.length).toBeLessThanOrEqual(500);
    expect(cause).toMatch(/ made-up-step-\d+…$/);
  });
});

describe('an import whose initial database writes fail', () => {
  it.each(['settings', 'operation'] as const)('leaves no partial agent or busy flag after a failed %s write', async stage => {
    const src = await installation(); await seedSourceAgent(src);
    src.store.setAgentCuratedSkills('a1', []);
    const { data } = await exportAgent(src.deps, 'a1');
    const dst = await installation('importer');
    let made: string | undefined;
    const insert = dst.store.insertAgentOnSource.bind(dst.store);
    vi.spyOn(dst.store, 'insertAgentOnSource').mockImplementation(agent => { made = agent.id; return insert(agent); });
    const fail = stage === 'settings'
      ? vi.spyOn(dst.store, 'setAgentCuratedSkills').mockImplementation(() => { throw new Error('SQLITE_FULL: database is full'); })
      : vi.spyOn(dst.store, 'insertOperation').mockImplementation(() => { throw new Error('SQLITE_FULL: database is full'); });
    try {
      await expect(importAgent(dst.deps, data, { afterStart: () => {}, ownerId: 'importer' })).rejects.toThrow(/database is full/);
      expect(made).toBeDefined();
      expect(isBusy(made!)).toBe(false);
      expect(dst.store.listAllActiveAgents()).toEqual([]);
      expect(dst.store.listOperations([made!])).toEqual([]);
      expect(dst.provider.runtimes.size).toBe(0);
      fail.mockRestore();
      expect((await importAgent(dst.deps, data, { afterStart: () => {}, ownerId: 'importer' })).state).toBe('RUNNING');
    } finally { if (made) clearBusy(made); fail.mockRestore(); }
  });
});

describe('the state a manifest can carry (HB-0582)', () => {
  it('with next to no room left beside the settings and environment values: their size is named, never "about 0 MB" (eleventh review)', () => {
    const meta = MAX_STATE_BYTES - 1000; // values that alone come to the ceiling
    expect(stateAllowance(meta)).toBeLessThan(1e6);
    const full = tooLarge(5e6, stateAllowance(meta), meta).message;
    expect(full).toContain(`settings and environment values alone come to about ${(meta / 1e6).toFixed(0)} MB, next to the ${(MAX_STATE_BYTES / 1e6).toFixed(0)} MB a single file can hold`);
    expect(full).toContain('Remove its largest environment values');
    expect(full).not.toMatch(/about 0 MB/);
    // With room, as before: the limit for the state.
    expect(tooLarge(300e6).message).toContain(`(the limit is about ${(MAX_RAW_STATE_BYTES / 1e6).toFixed(0)} MB)`);
    expect(tooLarge(300e6, stateAllowance(64 * 8192), 64 * 8192).message).toMatch(/the limit is about \d+ MB with its settings and environment values/);
  });
  it('base64 of the allowance plus the manifest fits the importer\'s ceiling, and one byte more does not', () => {
    const base64Len = (n: number) => Math.ceil(n / 3) * 4;
    for (const meta of [2_000, 8_192, 8_193, 8_194, 8_195, 16_472, 8_192 * 64 + 4_000]) {
      const a = stateAllowance(meta);
      expect(meta + base64Len(a)).toBeLessThanOrEqual(MAX_STATE_BYTES);
      expect(a === MAX_RAW_STATE_BYTES || meta + base64Len(a + 1) > MAX_STATE_BYTES).toBe(true);
      expect(a).toBeLessThanOrEqual(MAX_RAW_STATE_BYTES);
    }
    // The audit's case: two 8 KB values, 8,280 bytes over the ceiling before.
    const meta = Buffer.byteLength(JSON.stringify({ envVars: [{ name: 'MADE_UP_ONE', value: 'x'.repeat(8192) }, { name: 'MADE_UP_TWO', value: 'x'.repeat(8192) }], state: '' }));
    expect(stateAllowance(meta)).toBeLessThan(MAX_RAW_STATE_BYTES);
    expect(meta + base64Len(stateAllowance(meta))).toBeLessThanOrEqual(MAX_STATE_BYTES);
  });

  it('the file\'s size is the manifest\'s plus the state\'s base64, nothing escaped (what stateAllowance counts on)', () => {
    const manifest = { envVars: [{ name: 'MADE_UP', value: 'y'.repeat(300) }], state: '' };
    const meta = Buffer.byteLength(JSON.stringify(manifest));
    for (const n of [0, 1, 2, 3, 4, 299, 300, 301]) {
      const state = randomBytes(n).toString('base64');
      expect(Buffer.byteLength(JSON.stringify({ ...manifest, state }))).toBe(meta + Math.ceil(n / 3) * 4);
    }
  });
});

describe('a full copy made and read off the event loop (HB-0925)', () => {
  /** Other work on the loop: how many turns it has had since `start()`, until `stop()`. */
  function otherWork() {
    let turns = 0;
    let on = false;
    const turn = () => { if (!on) return; turns++; setImmediate(turn); };
    return { start: () => { on = true; setImmediate(turn); }, stop: () => { on = false; return turns; } };
  }

  it('the file is the same bytes the whole-buffer gzip made, the state a piece at a time', async () => {
    const meta = { format: 'hatchabot-export', version: 1, agent: { name: 'Kitchen', slug: 'kitchen' }, envVars: [{ name: 'A', value: 'made-up "quoted" ✓' }], state: '' } as unknown as ExportManifest;
    // Empty, one byte, around a piece's edge (768 KiB), and several pieces of compressible and random bytes.
    for (const state of [Buffer.alloc(0), Buffer.from([7]), randomBytes(786_431), randomBytes(786_432), randomBytes(786_433), Buffer.alloc(3_000_000, 'ab'), randomBytes(2_500_001)]) {
      const whole = gzipSync(Buffer.from(JSON.stringify({ ...meta, state: state.toString('base64') }), 'utf8'));
      expect((await packExport(meta, state)).equals(whole), `${state.length} bytes`).toBe(true);
    }
  });

  it('a manifest whose state is not its last key is still written whole and right', async () => {
    const meta = { state: '', format: 'hatchabot-export', agent: { name: 'Kitchen' } } as unknown as ExportManifest;
    const state = randomBytes(1000);
    expect(JSON.parse(gunzipSync(await packExport(meta, state)).toString('utf8'))).toEqual({ ...meta, state: state.toString('base64') });
  });

  it('an export and an import of a large state let other work run meanwhile', async () => {
    const src = await installation();
    const ref = await seedSourceAgent(src);
    const memory = randomBytes(4 * 1024 * 1024);
    src.provider.stateStore.set(ref, memory);
    // Counted from the moment its state is taken: what comes before (stopping
    // it, reading its volume) waits on the runtime anyway, and the file is
    // made after. Made in one go on the loop, nothing else had a turn then.
    const others = otherWork();
    const take = src.provider.exportState.bind(src.provider);
    src.provider.exportState = async (r) => { const state = await take(r); others.start(); return state; };
    const { data } = await exportAgent(src.deps, 'a1');
    expect(others.stop()).toBeGreaterThan(5);
    expect(Buffer.from(JSON.parse(gunzipSync(data).toString('utf8')).state, 'base64').equals(memory)).toBe(true);
    const dst = await installation('importer');
    // Only the inflate is timed here: the import's own steps wait on the mock's promises too.
    let inflated = false;
    const parse = JSON.parse;
    // Its manifest parsed, the state left out of it (HB-1168): read only once inflated.
    const spy = vi.spyOn(JSON, 'parse').mockImplementation(((text: string, r?: never) => { if (text.startsWith('{"format":"hatchabot-export"')) inflated = true; return parse(text, r); }) as typeof JSON.parse);
    let ran = false;
    setImmediate(() => { ran = true; });
    const importing = importAgent(dst.deps, data, { afterStart: () => {}, ownerId: 'importer' });
    await vi.waitFor(() => { if (!inflated) throw new Error('not read yet'); });
    // The file was read (its JSON parsed) only after other work had its turn: it was inflated off the loop.
    expect(ran).toBe(true);
    spy.mockRestore();
    const agent = await importing;
    expect(dst.provider.stateStore.get(agent.runtimeRef!)!.equals(memory)).toBe(true);
  });

  it('an import never parses the file\'s JSON whole: its state is decoded a piece at a time (HB-1168)', async () => {
    const src = await installation();
    const ref = await seedSourceAgent(src);
    const memory = randomBytes(3 * 1024 * 1024);
    src.provider.stateStore.set(ref, memory);
    const { data } = await exportAgent(src.deps, 'a1');
    const dst = await installation('importer');
    let longest = 0;
    const parse = JSON.parse;
    const spy = vi.spyOn(JSON, 'parse').mockImplementation(((text: string, r?: never) => { longest = Math.max(longest, text.length); return parse(text, r); }) as typeof JSON.parse);
    let agent;
    try { agent = await importAgent(dst.deps, data, { afterStart: () => {}, ownerId: 'importer' }); } finally { spy.mockRestore(); }
    expect(longest).toBeLessThan(64 * 1024); // the manifest without its state, never the 4 MiB of base64
    expect(dst.provider.stateStore.get(agent.runtimeRef!)!.equals(memory)).toBe(true);
  });

  it('a file read a piece at a time is what parsing it whole read, and one laid out otherwise is parsed whole (HB-1168)', async () => {
    /** The file as the import read it before: parsed whole, its state decoded whole. */
    const before = (file: Buffer) => { const raw = JSON.parse(gunzipSync(file).toString('utf8')); return { raw: { ...raw, state: '' }, state: Buffer.from(raw.state, 'base64') }; };
    const now = async (file: Buffer) => {
      const r = await unpackExport(file) as { raw: { state: string }; state?: Buffer };
      return { raw: { ...r.raw, state: '' }, state: r.state ?? Buffer.from(r.raw.state, 'base64'), pieces: r.state !== undefined };
    };
    const meta = { format: 'hatchabot-export', version: 1, agent: { name: 'Kitchen ✓', slug: 'kitchen', state: 'RUNNING' }, envVars: [{ name: 'A', value: 'made-up ,"state":" ✓' }], state: '' } as unknown as ExportManifest;
    // What packExport writes, around a piece's edge (1 MiB of base64 is 786,432 bytes) and with every padding.
    for (const n of [0, 1, 2, 3, 4, 786_431, 786_432, 786_433, 786_434, 2_359_296, 2_500_001]) {
      const file = await packExport(meta, randomBytes(n));
      const r = await now(file);
      const was = before(file);
      expect(r.pieces, `${n} bytes`).toBe(true);
      expect(r.raw).toEqual(was.raw);
      expect(r.state.equals(was.state), `${n} bytes`).toBe(true);
    }
    // Laid out otherwise: parsed whole, and read as it was.
    const b64 = randomBytes(1_000_000).toString('base64');
    const odd = [
      `{"state":"${b64}"}`, // no key before it
      `{"format":"hatchabot-export","state":"${b64}","version":1}`, // not last
      `{"format":"hatchabot-export", "state":"${b64}" }`, // spaced
      `{"format":"hatchabot-export","state":"${b64.slice(0, 1_200_000)}\\n${b64.slice(1_200_000)}"}`, // an escape in it
      `{"format":"hatchabot-export","state":"${b64.slice(0, 4)}=${b64.slice(5)}"}`, // padding in the middle
      `{"format":"hatchabot-export","state":"${b64.slice(0, 1_048_570)}-_${b64.slice(1_048_572)}"}`, // the URL-safe letters, as the decode takes them
    ];
    for (const text of odd) {
      const file = gzipSync(Buffer.from(text, 'utf8'));
      const r = await now(file);
      const was = before(file);
      expect(r.raw).toEqual(was.raw);
      expect(r.state.equals(was.state), text.slice(0, 60)).toBe(true);
    }
    // Not JSON once its state is read: thrown, as parsing it whole threw.
    for (const text of [`{"format":"x",,"state":"${b64}"}`, `{"format":"x","state":"${b64.slice(0, 2_000_000)}"${b64.slice(2_000_000)}"}`, `{"format":"x","state":"AAAA\u0001"}`, '{"format":"x","state":"}']) {
      await expect(unpackExport(gzipSync(Buffer.from(text, 'utf8')))).rejects.toThrow(SyntaxError);
    }
  });

  it('other work runs while a large state is decoded (HB-1168)', async () => {
    const meta = { format: 'hatchabot-export', version: 1, state: '' } as unknown as ExportManifest;
    const state = randomBytes(6 * 1024 * 1024);
    const file = await packExport(meta, state);
    const others = otherWork();
    others.start();
    const r = await unpackExport(file);
    expect(others.stop()).toBeGreaterThan(6); // a turn between each of its eight pieces
    expect(r.state!.equals(state)).toBe(true);
  });
});

describe('sharedMemory in a copy (HB-0094)', () => {
  it('is written as a constant true for older importers, and an old file without it or with false imports shared', async () => {
    const src = await installation();
    await seedSourceAgent(src);
    src.store.setAgentSharedMemory('a1', false); // as an agent was before v2.107.0
    const { data } = await exportAgent(src.deps, 'a1');
    const manifest = JSON.parse(gunzipSync(data).toString('utf8'));
    expect(manifest.agent.sharedMemory).toBe(true);
    for (const old of [false, undefined]) {
      const dst = await installation('importer');
      const edited = gzipSync(Buffer.from(JSON.stringify({ ...manifest, agent: { ...manifest.agent, sharedMemory: old } })));
      const agent = await importAgent(dst.deps, edited, { afterStart: () => {}, ownerId: 'importer' });
      expect(dst.store.getAgent(agent.id)!.sharedMemory).toBe(true);
    }
  });
});

describe('env vars travel (audit backlog #1 → fixed)', () => {
  it.each([undefined, ''])('a missing or empty repository key refuses export before stopping the source (%j)', async value => {
    const src = await installation();
    const ref = await seedSourceAgent(src);
    src.store.insertDataSource({
      id: 'repo-key', agentId: 'a1', kind: 'git', access: 'ro', mountName: 'recipes',
      repoUrl: 'git@git.example.org:example-owner/recipes.git', secretRef: 'data-source/missing', createdAt: 'now',
    });
    if (value !== undefined) await src.secrets.put('data-source/missing', value);
    const stop = vi.spyOn(src.provider, 'stop');
    await expect(exportAgent(src.deps, 'a1')).rejects.toThrow(/recipes.*deploy key/i);
    expect(stop).not.toHaveBeenCalled();
    expect(src.store.getAgent('a1')!.state).toBe('RUNNING');
    expect(src.store.getAgent('a1')!.exportedAt).toBeUndefined();
    expect(src.provider.stateStore.get(ref)!.toString()).toBe('the-agents-memory');
  });

  it('export carries name+value; import recreates rows and secrets before provisioning', async () => {
    const src = await installation();
    await seedSourceAgent(src);
    await src.secrets.put('agent-env/e1', 'super-secret');
    src.store.insertAgentEnv({ id: 'e1', agentId: 'a1', name: 'BRAVE_API_KEY', secretRef: 'agent-env/e1', createdAt: 'now' });

    const { data } = await exportAgent(src.deps, 'a1');
    const dst = await installation('importer');
    const agent = await importAgent(dst.deps, data, { afterStart: () => {}, ownerId: 'importer' });

    const envs = dst.store.listAgentEnv(agent.id);
    expect(envs.map((e) => e.name)).toEqual(['BRAVE_API_KEY']);
    await expect(dst.secrets.get(envs[0]!.secretRef)).resolves.toBe('super-secret');
  });

  it('a missing env secret fails the export loudly (and restarts the agent) instead of shipping a broken archive', async () => {
    const src = await installation();
    await seedSourceAgent(src);
    // Row exists, secret does not — the silently-broken shape.
    src.store.insertAgentEnv({ id: 'e1', agentId: 'a1', name: 'BRAVE_API_KEY', secretRef: 'agent-env/gone', createdAt: 'now' });
    await expect(exportAgent(src.deps, 'a1')).rejects.toThrow(/BRAVE_API_KEY/);
    expect(src.store.getAgent('a1')!.state).toBe('RUNNING');
  });

  it('a crafted archive cannot smuggle a reserved env var past the route policy', async () => {
    const src = await installation();
    await seedSourceAgent(src);
    const { data } = await exportAgent(src.deps, 'a1');
    const manifest = JSON.parse(require('node:zlib').gunzipSync(data).toString('utf8'));
    manifest.envVars = [{ name: 'HTTPS_PROXY', value: 'http://evil.example' }];
    const tampered = require('node:zlib').gzipSync(Buffer.from(JSON.stringify(manifest)));
    const dst = await installation('importer');
    await expect(importAgent(dst.deps, tampered, { afterStart: () => {}, ownerId: 'importer' })).rejects.toThrow(/HTTPS_PROXY/);
    // rolled back — no half-made agent holds the slug
    expect(dst.store.listAllActiveAgents()).toHaveLength(0);
  });
});

describe('agent export/import', () => {
  it('round-trips an agent to a second installation intact', async () => {
    const src = await installation();
    await seedSourceAgent(src);

    const { filename, data } = await exportAgent(src.deps, 'a1', { purpose: 'run-elsewhere' });
    expect(filename).toBe('kitchen.hatchabot');
    // export leaves the source stopped — one poller per bot token
    expect(src.store.getAgent('a1')!.state).toBe('STOPPED');

    const dst = await installation('owner-b');
    const agent = await importAgent(dst.deps, data, { afterStart: () => {}, ownerId: 'owner-b' });

    expect(agent.state).toBe('RUNNING');
    expect(agent.slug).toBe('kitchen');
    expect(agent.sharedMemory).toBe(true);
    // channel identity travelled, token stored under the new install's ref
    const chan = dst.store.getChannelForAgent(agent.id)!;
    expect(chan.accountId).toBe('kitchenbot');
    expect(await dst.secrets.get(chan.secretRef)).toBe('bot-token-123');
    // members travelled; owner seat re-assigned to the importer
    const members = dst.store.listMemberships(agent.id);
    const owner = members.find((m) => m.role === 'owner')!;
    expect(owner.userId).toBe('owner-b');
    // ...but the PREVIOUS owner's telegram id does NOT travel onto the new
    // owner seat — the importer is a different person and must claim first
    // contact. Carrying it would admit that stranger and poison pair-once.
    expect(owner.channelUserId).toBeUndefined();
    expect(members.find((m) => m.displayName === 'Gran')!.channelUserId).toBe('222');
    // Only the non-owner member's id seeds the allowlist; the owner re-claims.
    expect(dst.store.listAllowedChannelUserIds(agent.id).sort()).toEqual(['222']);
    // the volume state was restored before start
    const state = dst.provider.stateStore.get(agent.runtimeRef!)!;
    expect(state.toString()).toBe('the-agents-memory');
  });

  it('carries a per-agent model override when the destination source offers it', async () => {
    const src = await installation();
    await seedSourceAgent(src);
    src.store.setAgentModel('a1', 'claude-sonnet-5');
    const { data } = await exportAgent(src.deps, 'a1');

    const dst = await installation('owner-b');
    // Destination source lists that model on its menu → the pin survives.
    (dst.store as any).db
      .prepare(`UPDATE ai_profiles SET models = ? WHERE id = 'p1'`)
      .run(JSON.stringify(['claude-sonnet-5']));
    const agent = await importAgent(dst.deps, data, { afterStart: () => {}, ownerId: 'owner-b' });
    expect(agent.model).toBe('claude-sonnet-5');
  });

  it("carries its memory cap and swap, within the destination's rules (report A31, 2026-10-22)", async () => {
    const src = await installation();
    await seedSourceAgent(src);
    src.store.setAgentMemoryCap('a1', '12g');
    src.store.setAgentSwapAllowance('a1', '2g');
    const { data } = await exportAgent(src.deps, 'a1');
    // The machine's owner importing: as it was.
    const own = await installation('owner-b');
    const a = await importAgent(own.deps, data, { afterStart: () => {}, ownerId: 'owner-b', mayBuild: true });
    expect(own.store.getAgent(a.id)).toMatchObject({ memoryCap: '12g', swapAllowance: '2g' });
    expect(own.provider.dockerLimits.get(own.store.getAgent(a.id)!.runtimeRef!)?.memory).toBe(12 * 1024 ** 3);
    // A member: 12g is over the per-agent maximum here (8g), so this machine's default; 2g of swap fits under it.
    const member = await installation('member-c');   // its own AI source; mayBuild unset: not the machine's owner
    const b = await importAgent(member.deps, data, { afterStart: () => {}, ownerId: 'member-c' });
    expect(member.store.getAgent(b.id)!.memoryCap).toBeUndefined();
    expect(member.store.getAgent(b.id)!.swapAllowance).toBe('2g');
  });

  it('reads current class membership and limits together after asynchronous export checks (HB-1819)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-export-limits-'));
    const path = join(dir, 'store.sqlite');
    const db = new Database(path);
    db.pragma('journal_mode = WAL');
    const src = await installation('o', db);
    const writer = new Store(new Database(path, { timeout: 0 }));
    onTestFinished(() => { writer.rawDb().close(); db.close(); rmSync(dir, { recursive: true, force: true }); });
    await seedSourceAgent(src);
    const cls = { id: 'light', ownerId: 'o', name: 'Light', memoryCap: '8g' };
    src.store.upsertAgentClass(cls);
    const get = src.secrets.get.bind(src.secrets);
    vi.spyOn(src.secrets, 'get').mockImplementationOnce(async ref => {
      writer.setAgentClassIf('a1', null, cls.id);
      writer.setAgentSwapAllowance('a1', '1g');
      return get(ref);
    });
    // After the manifest reads the member, commit a detach and edit of the old class.
    const readClass = src.store.getAgentClass.bind(src.store);
    const interleave = vi.spyOn(src.store, 'getAgentClass').mockImplementationOnce(id => {
      writer.transact(() => {
        expect(writer.setAgentClassIf('a1', cls.id, null)).toBe(true);
        writer.setAgentSwapAllowance('a1', '2g');
        writer.upsertAgentClass({ ...cls, memoryCap: '4g' });
      });
      return readClass(id);
    });
    const { data } = await exportAgent(src.deps, 'a1', { purpose: 'run-elsewhere' });
    expect(interleave).toHaveBeenCalledWith(cls.id);
    expect(JSON.parse(gunzipSync(data).toString('utf8')).agent).toMatchObject({ memoryCap: '8g', swapAllowance: '1g' });
    expect(src.store.getAgent('a1')?.classId).toBeUndefined();
    expect(src.store.getAgentClass(cls.id)?.memoryCap).toBe('4g');
  });

  it("carries the memory cap and swap its class gives it, and its own over the class's (HB-0313)", async () => {
    const src = await installation();
    await seedSourceAgent(src);
    src.store.upsertAgentClass({ id: 'heavy', ownerId: 'o', name: 'Heavy', memoryCap: '8g', swapAllowance: '4g' });
    src.store.setAgentClassIf('a1', src.store.getAgent('a1')?.classId ?? null, 'heavy');
    const m = JSON.parse(gunzipSync((await exportAgent(src.deps, 'a1')).data).toString('utf8'));
    expect(m.agent).toMatchObject({ memoryCap: '8g', swapAllowance: '4g' });
    expect(m.agent.classId).toBeUndefined();
    const own = await installation('owner-b');
    const a = await importAgent(own.deps, (await exportAgent(src.deps, 'a1')).data, { afterStart: () => {}, ownerId: 'owner-b', mayBuild: true });
    expect(own.store.getAgent(a.id)).toMatchObject({ memoryCap: '8g', swapAllowance: '4g' });
    // Its own setting wins over the class's.
    src.store.setAgentSwapAllowance('a1', '1g');
    const m2 = JSON.parse(gunzipSync((await exportAgent(src.deps, 'a1')).data).toString('utf8'));
    expect(m2.agent).toMatchObject({ memoryCap: '8g', swapAllowance: '1g' });
  });

  it('drops the override when the destination source cannot serve it', async () => {
    const src = await installation();
    await seedSourceAgent(src);
    src.store.setAgentModel('a1', 'claude-sonnet-5');
    const { data } = await exportAgent(src.deps, 'a1');

    // Destination source only offers its default (claude-opus-4-8), so the
    // pin is dropped back to the default rather than left dangling.
    const dst = await installation('owner-b');
    const agent = await importAgent(dst.deps, data, { afterStart: () => {}, ownerId: 'owner-b' });
    expect(agent.model).toBeUndefined();
  });

  it('refuses a second import of the same bot identity', async () => {
    const src = await installation();
    await seedSourceAgent(src);
    const { data } = await exportAgent(src.deps, 'a1');

    const dst = await installation();
    await importAgent(dst.deps, data, { afterStart: () => {}, ownerId: 'o' });
    await expect(importAgent(dst.deps, data, { afterStart: () => {}, ownerId: 'o' })).rejects.toBeInstanceOf(TransferError);
  });

  it('imports again after the previous copy was deleted (tombstone slug freed)', async () => {
    const src = await installation();
    await seedSourceAgent(src);
    const { data } = await exportAgent(src.deps, 'a1');

    const dst = await installation();
    const first = await importAgent(dst.deps, data, { afterStart: () => {}, ownerId: 'o' });
    dst.store.setAgentState(first.id, 'DELETING');
    dst.store.setAgentState(first.id, 'DELETED');

    const second = await importAgent(dst.deps, data, { afterStart: () => {}, ownerId: 'o' });
    expect(second.state).toBe('RUNNING');
    expect(second.slug).toBe('kitchen');
  });

  it('masks the cut-off download restart diagnostic before its 200-character cut', async () => {
    const w = await installation();
    await seedSourceAgent(w);
    w.store.setAgentState('a1', 'STOPPED');
    w.store.setAgentHold('a1', 'download-stop', 'interrupted');
    const log = vi.fn();
    const prefix = 'x'.repeat(180);
    const identity = ['owner-' + 'd'.repeat(24), 'hatchabot.invalid'].join('@');
    await startCutOffDownloads({ store: w.store, logFor: () => log,
      startStopped: async () => ({ ok: false, error: prefix + identity }) });
    expect(log).toHaveBeenCalledWith('export.cut_off', { started: false, error: prefix + '<redacted>' });
  });

  it('rolls back a failed import completely, and a re-import succeeds', async () => {
    const src = await installation();
    await seedSourceAgent(src);
    const { data } = await exportAgent(src.deps, 'a1');

    const dst = await installation();
    const broken = new MockProvider();
    const prefix = 'x'.repeat(480);
    const identity = ['guest-' + 'd'.repeat(24), 'hatchabot.invalid'].join('@');
    vi.spyOn(broken, 'start').mockRejectedValue(new Error(prefix + identity));
    const log = vi.fn();
    await expect(importAgent({ ...dst.deps, provider: broken, log }, data, { afterStart: () => {}, ownerId: 'o' }))
      .rejects.toMatchObject({ userMessage: expect.stringContaining(prefix + '<redacted>') });
    expect(log).toHaveBeenCalledWith('import.rolled_back', expect.objectContaining({ error: 'Error: ' + prefix + '<redacted>' }));
    // nothing half-imported left behind
    expect(dst.store.listAllActiveAgents()).toHaveLength(0);
    expect(dst.store.findAgentUsingAccount('kitchenbot')).toBeUndefined();

    // fix the cause (healthy provider) → the one true retry path works
    const again = await importAgent(dst.deps, data, { afterStart: () => {}, ownerId: 'o' });
    expect(again.state).toBe('RUNNING');
  });

  describe('untrusted archive validation', () => {
    async function archiveWith(mutate: (m: any) => void): Promise<Buffer> {
      const src = await installation();
      await seedSourceAgent(src);
      const { data } = await exportAgent(src.deps, 'a1', { purpose: 'run-elsewhere' });
      const m = JSON.parse(gunzipSync(data).toString('utf8'));
      mutate(m);
      return gzipSync(Buffer.from(JSON.stringify(m), 'utf8'));
    }

    it('rejects a deepLink that is not a Telegram link (javascript: XSS)', async () => {
      // It reaches an href="" in the app; esc() stops attribute breakout but
      // not the SCHEME, so an imported archive could run script on click.
      const data = await archiveWith((m) => { m.channel.deepLink = "javascript:alert(document.domain)"; });
      const dst = await installation();
      await expect(importAgent(dst.deps, data, { afterStart: () => {}, ownerId: 'o' })).rejects.toBeInstanceOf(TransferError);
    });

    it('derives the deepLink from the verified accountId, ignoring the archive', async () => {
      // Even a well-formed t.me link is not trusted verbatim.
      const data = await archiveWith((m) => { m.channel.deepLink = 'https://t.me/someone-elses-bot'; });
      const dst = await installation();
      const agent = await importAgent(dst.deps, data, { afterStart: () => {}, ownerId: 'o' });
      expect(dst.store.getChannelForAgent(agent.id)!.deepLink).toBe('https://t.me/kitchenbot');
    });

    it('rejects a slug carrying shell metacharacters', async () => {
      const data = await archiveWith((m) => { m.agent.slug = 'kitchen$(touch /tmp/pwned)'; });
      const dst = await installation();
      await expect(importAgent(dst.deps, data, { afterStart: () => {}, ownerId: 'o' })).rejects.toBeInstanceOf(TransferError);
      expect(dst.store.listAllActiveAgents()).toHaveLength(0);
    });

    it('rejects a slug with path traversal', async () => {
      const data = await archiveWith((m) => { m.agent.slug = '../../etc/evil'; });
      const dst = await installation();
      await expect(importAgent(dst.deps, data, { afterStart: () => {}, ownerId: 'o' })).rejects.toBeInstanceOf(TransferError);
    });

    it('rejects a non-numeric channelUserId (it reaches a shell on revoke)', async () => {
      const data = await archiveWith((m) => { m.memberships[0].channelUserId = "1'; rm -rf /"; });
      const dst = await installation();
      await expect(importAgent(dst.deps, data, { afterStart: () => {}, ownerId: 'o' })).rejects.toBeInstanceOf(TransferError);
    });

    it('rejects a malformed manifest without stranding a half-made agent', async () => {
      const data = await archiveWith((m) => { m.memberships = 'not-an-array'; });
      const dst = await installation();
      await expect(importAgent(dst.deps, data, { afterStart: () => {}, ownerId: 'o' })).rejects.toBeInstanceOf(TransferError);
      expect(dst.store.listAllActiveAgents()).toHaveLength(0);
      expect(dst.store.findAgentUsingAccount('kitchenbot')).toBeUndefined();
    });

    it('keeps the importer as OWNER even if a same-id user row is listed first', async () => {
      // A `user` member whose id equals the importer, placed BEFORE the owner
      // row in the manifest. Owner-first ordering must ensure the importer
      // gets the owner seat, not a revocable user membership.
      const data = await archiveWith((m) => {
        m.memberships = [
          { userId: 'importer', role: 'user', channelUserId: '333', status: 'active' },
          { userId: 'o', role: 'owner', channelUserId: '111', status: 'active' },
        ];
      });
      const dst = await installation('importer'); // importer's own host + AI profile
      const agent = await importAgent(dst.deps, data, { afterStart: () => {}, ownerId: 'importer' });
      const members = dst.store.listMemberships(agent.id);
      expect(members.find((x) => x.userId === 'importer')!.role).toBe('owner');
      // and only one row for the importer (the dup was skipped)
      expect(members.filter((x) => x.userId === 'importer')).toHaveLength(1);
    });
  });

  it('restores state the runtime user can actually read', async () => {
    // Regression: hardening the extraction with --no-same-owner left every
    // file root-owned, so the agent (uid 1000) got EACCES on openclaw.json
    // and EVERY import failed. The provider must hand back readable state.
    const src = await installation();
    await seedSourceAgent(src);
    const { data } = await exportAgent(src.deps, 'a1');
    const dst = await installation();
    const agent = await importAgent(dst.deps, data, { afterStart: () => {}, ownerId: 'o' });
    expect(agent.state).toBe('RUNNING');
    expect(dst.provider.stateStore.get(agent.runtimeRef!)!.toString()).toBe('the-agents-memory');
  });

  it('rejects garbage files', async () => {
    const dst = await installation();
    await expect(
      importAgent(dst.deps, Buffer.from('not an archive'), { afterStart: () => {}, ownerId: 'o' }),
    ).rejects.toBeInstanceOf(TransferError);
  });
});

describe("a saved original's checked mark in a full copy (HB-1948)", () => {
  const layer = { soul: 'Tend the {{bed}}', agents: 'Water the {{bed}} at dawn' };
  const hashes = templateFileHashes(layer);
  /** A full copy of a1, set up with these originals' fingerprints. */
  async function copyWith(originalHashes: object) {
    const src = await installation();
    await seedSourceAgent(src);
    src.store.setAgentParameters('a1', [{ key: 'bed', label: 'Bed', required: false, type: 'text', target: 'soul' }]);
    src.store.setAgentParamState('a1', { bed: 'herbs' }, { ...layer, originalHashes });
    return (await exportAgent(src.deps, 'a1', { purpose: 'run-elsewhere' })).data;
  }
  async function restored(data: Buffer) {
    const dst = await installation('owner-b');
    const a = await importAgent(dst.deps, data, { afterStart: () => {}, ownerId: 'owner-b' });
    return dst.store.getAgent(a.id)!.templateFileHashes;
  }

  it('a round trip keeps the mark; a copy made before there was one restores not checked; a malformed mark is dropped alone', async () => {
    expect(await restored(await copyWith({ ...hashes, checked: hashes }))).toEqual({ ...hashes, checked: hashes });
    expect(await restored(await copyWith(hashes))).toEqual(hashes);
    const m = JSON.parse(gunzipSync(await copyWith({ ...hashes, checked: hashes })).toString());
    m.agent.setup.files.originalHashes.checked = { soul: 'not a hash' };
    expect(await restored(gzipSync(JSON.stringify(m)))).toEqual(hashes);
  });
});

describe('peekFormat — the one-Import router', () => {
  it('reads the format tag off a full export so it routes to a restore', async () => {
    const src = await installation();
    await seedSourceAgent(src);
    const { data } = await exportAgent(src.deps, 'a1');
    expect(await peekFormat(data)).toBe('hatchabot-export');
  });

  it('returns undefined for anything it cannot read, so a template/garbage never restores', async () => {
    expect(await peekFormat(Buffer.from('not an archive'))).toBeUndefined();
    expect(await peekFormat(gzipSync(Buffer.from('{}')))).toBeUndefined();
    expect(await peekFormat(gzipSync(Buffer.from(JSON.stringify({ format: 'hatchabot-template' }))))).toBe(
      'hatchabot-template',
    );
  });

  it('reads only the head of the archive, not the whole volume a second time (HB-0075)', async () => {
    // A copy with a large volume: the format comes from its first few KB, so a
    // file cut short after them still routes (the old peek inflated it whole).
    const big = gzipSync(Buffer.from(JSON.stringify({ format: 'hatchabot-export', version: 1, state: randomBytes(600_000).toString('base64') })));
    expect(big.length).toBeGreaterThan(64 * 1024);
    expect(await peekFormat(big.subarray(0, 64 * 1024))).toBe('hatchabot-export');
    // A file whose manifest does not begin with `format` is still read whole.
    expect(await peekFormat(gzipSync(Buffer.from(JSON.stringify({ version: 1, format: 'hatchabot-template' }))))).toBe('hatchabot-template');
  });
});

describe('web-only agents (no Telegram bot)', () => {
  it('export and import round-trip without a bot, and come back web-only', async () => {
    const src = await installation();
    await seedSourceAgent(src);
    src.store.deleteChannelForAgent('a1');
    src.store.setAgentWebOnly('a1', true);
    const { data } = await exportAgent(src.deps, 'a1');
    const dst = await installation('importer');
    const agent = await importAgent(dst.deps, data, { afterStart: () => {}, ownerId: 'importer' });
    expect(dst.store.getAgent(agent.id)?.webOnly).toBe(true);
    expect(dst.store.getChannelForAgent(agent.id)).toBeUndefined();
  });

  it('an agent that should have a bot but lost it still refuses to export', async () => {
    const src = await installation();
    await seedSourceAgent(src);
    src.store.deleteChannelForAgent('a1');
    await expect(exportAgent(src.deps, 'a1')).rejects.toThrow(/no messaging channel/);
  });
});

describe('the 30th audit: an export says what it leaves behind', () => {
  it('a Discord bot beside the Telegram one is reported as dropped; a Telegram-only agent drops nothing', async () => {
    const src = await installation();
    await seedSourceAgent(src);
    expect((await exportAgent(src.deps, 'a1', { purpose: 'run-elsewhere' })).dropped).toEqual([]);
    src.store.insertChannel({ id: 'c-d', agentId: 'a1', kind: 'discord', accountId: '100000000000000002', secretRef: 'chan/d', deepLink: 'https://discord.example/y', createdAt: 'now' });
    await src.provider.start(src.store.getAgent('a1')!.runtimeRef!); src.store.setAgentState('a1', 'RUNNING');
    expect((await exportAgent(src.deps, 'a1', { purpose: 'run-elsewhere' })).dropped).toEqual(['discord']);
  });
});

describe('night review, 2026-09-27', () => {
  it('a downloaded sleeping agent stays down as a plain stopped one (the wake poll would start it beside its copy)', async () => {
    const src = await installation();
    const ref = await seedSourceAgent(src);
    await src.provider.stop(ref);
    src.store.setAgentState('a1', 'STOPPED');
    src.store.setHibernated('a1', new Date().toISOString(), 5);
    await exportAgent(src.deps, 'a1');
    expect(src.store.getAgent('a1')!.hibernatedAt ?? null).toBeNull();
  });
  it('an import naming a bot that is a spare in this machine\'s pool is refused', async () => {
    const src = await installation();
    await seedSourceAgent(src);
    const { data } = await exportAgent(src.deps, 'a1', { purpose: 'run-elsewhere' });
    const dst = await installation('importer');
    const { TelegramPoolProvisioner } = await import('../src/channels/telegramPool.js');
    const pool = new TelegramPoolProvisioner((dst.store as any).db, dst.secrets, { fetchImpl: (async () => new Response('{"ok":true}')) as any });
    await pool.addToPool('KitchenBot', 'tok-k');
    await expect(importAgent(dst.deps, data, { afterStart: () => {}, ownerId: 'importer', verifyToken: async () => 'kitchenbot' })).rejects.toThrow(/spare bot in this machine's pool/);
    expect(dst.store.listAllActiveAgents()).toHaveLength(0);
  });
});

describe('review, 2026-09-29: too-big and sleeping agents', () => {
  it('a sleeping agent whose export is refused as too large stays asleep, mark and all', async () => {
    const src = await installation();
    const ref = await seedSourceAgent(src);
    await src.provider.stop(ref);
    src.store.setAgentState('a1', 'STOPPED');
    const at = new Date().toISOString();
    src.store.setHibernated('a1', at, 7);
    src.provider.exportState = async () => ({ length: 300 * 1024 * 1024 } as any);
    await expect(exportAgent(src.deps, 'a1')).rejects.toThrow(/too large to move/);
    const a = src.store.getAgent('a1')!;
    expect(a.state).toBe('STOPPED');
    expect(a.hibernatedAt).toBe(at);
    expect(a.hibernateMark).toBe(7);
  });

  it('a sleeping agent whose snapshot fails stays asleep', async () => {
    const src = await installation();
    const ref = await seedSourceAgent(src);
    await src.provider.stop(ref);
    src.store.setAgentState('a1', 'STOPPED');
    src.store.setHibernated('a1', new Date().toISOString(), 3);
    src.provider.exportState = async () => { throw new Error('docker exploded'); };
    await expect(exportAgent(src.deps, 'a1')).rejects.toThrow(/docker exploded/);
    expect(src.store.getAgent('a1')!.hibernatedAt).toBeTruthy();
  });

  it('refuses a too-big agent BEFORE stopping or tarring it, from a live read-only measure', async () => {
    const src = await installation();
    const ref = await seedSourceAgent(src);
    let tarred = false;
    src.provider.exportState = async () => { tarred = true; return Buffer.from('x'); };
    vi.spyOn(src.provider, 'inspectPortableState').mockResolvedValue({ bytes: 400 * 1000 * 1000, omittedEnv: [] });
    await expect(exportAgent(src.deps, 'a1')).rejects.toThrow(/400 MB — too large to move/);
    expect(tarred).toBe(false);
    expect(src.provider.runtimes.get(ref)!.phase).toBe('running'); // never stopped
    expect(src.store.getAgent('a1')!.state).toBe('RUNNING');
  });

  it('a small measurement allows the export and an unreadable config costs no stop', async () => {
    const src = await installation();
    await seedSourceAgent(src);
    vi.spyOn(src.provider, 'inspectPortableState').mockResolvedValueOnce({ bytes: 12345, omittedEnv: [] })
      .mockRejectedValueOnce(new Error('cannot inspect configuration'));
    await expect(exportAgent(src.deps, 'a1')).resolves.toBeTruthy();
    const stop = vi.spyOn(src.provider, 'stop');
    await expect(exportAgent(src.deps, 'a1')).rejects.toThrow('cannot inspect configuration');
    expect(stop).not.toHaveBeenCalled();
  });
});

// 2026-09-30: "⭐ Default — preselect this source whenever anyone creates or
// imports an agent". A restore with no source chosen took the importer's own.
describe('an import with no source chosen takes the ⭐ Default', () => {
  it('the visible default wins; an unshared default of someone else does not', async () => {
    const src = await installation();
    await seedSourceAgent(src);
    const { data } = await exportAgent(src.deps, 'a1');
    const withHouse = async (shared: boolean) => {
      const dst = await installation('importer');
      dst.store.insertAIProfile({
        id: 'p-house', ownerId: 'boss', name: 'House Claude', vendor: 'anthropic', kind: 'api_key',
        model: 'claude-opus-4-8', secretRef: 'ai/p-house', createdAt: 'now',
      });
      await dst.secrets.put('ai/p-house', 'made-up-house-key');
      dst.store.setAIProfileDefault('p-house');
      if (shared) dst.store.setAIProfileShared('p-house', true);
      return importAgent(dst.deps, data, { afterStart: () => {}, ownerId: 'importer', verifyToken: async () => 'kitchenbot' });
    };
    // Not shared: the importer cannot see it, so their own is taken.
    expect((await withHouse(false)).aiProfileId).toBe('p1');
    expect((await withHouse(true)).aiProfileId).toBe('p-house');
  });
});

// Issue #20: the archive's OpenClaw version against the runtime it would land
// on. Only DOWN across the 2026.8 line is refused (moveCrossesDown); the old
// guard had both directions the wrong way round.
describe('issue #20: an archive import checks the version the right way round', () => {
  async function archiveFrom(version: string | undefined) {
    const src = await installation();
    const ref = await seedSourceAgent(src);
    src.provider.infoOverride.set(ref, { openclawVersion: version });
    return (await exportAgent(src.deps, 'a1')).data;
  }
  async function importOnto(data: Buffer, runtime: string | undefined) {
    const dst = await installation('importer');
    if (runtime === undefined) dst.provider.currentImageInfo = async () => { throw new Error('no such image'); };
    else dst.provider.imageOpenclawVersion = runtime;
    return { dst, result: importAgent(dst.deps, data, { afterStart: () => {}, ownerId: 'importer' }) };
  }

  it('archive 2026.9.1 onto runtime 2026.7.1 is refused before anything is made', async () => {
    const { dst, result } = await importOnto(await archiveFrom('2026.9.1'), '2026.7.1');
    await expect(result).rejects.toThrow(/saved by OpenClaw 2026\.9\.1; this machine would run it on 2026\.7\.1, which cannot read it/);
    expect(dst.store.listAllActiveAgents()).toHaveLength(0);
  });

  it('archive 2026.7.1 onto runtime 2026.9.1 (the upgrade) is accepted and runs', async () => {
    const { result } = await importOnto(await archiveFrom('2026.7.1'), '2026.9.1');
    expect((await result).state).toBe('RUNNING');
  });

  it.each([
    ['same side of the line', '2026.9.1', '2026.9.6'],
    ['archive version unknown', undefined, '2026.7.1'],
    ['runtime version unknown', '2026.9.1', undefined],
  ])('%s: accepted, as moveCrossesDown says', async (_name, archive, runtime) => {
    const { result } = await importOnto(await archiveFrom(archive), runtime);
    expect((await result).state).toBe('RUNNING');
  });
});

describe("a bundle's folders are listed only to the machine's owner (2026-10-24), and mounted for nobody (HB-1999)", () => {
  it('a member importing a file that names a folder on this machine gets the agent without it, and nothing listed; the owner gets it listed, with the access asked, not mounted', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-transfer-folder-'));
    try {
      const src = await installation();
      await seedSourceAgent(src);
      src.store.insertDataSource({ id: 'd1', agentId: 'a1', kind: 'folder', access: 'rw', mountName: 'notes', hostPath: dir, createdAt: 'now' });
      const { data } = await exportAgent(src.deps, 'a1');
      // Only the owner may share a host folder (the data-sources routes refuse everyone else); an
      // import bundle is unsigned, so a member's manifest could name any folder here.
      const member = await installation('owner-b');   // the machine is owner-b's; member-c imports with an AI source of their own
      member.store.insertAIProfile({ id: 'p2', ownerId: 'member-c', name: 'Claude', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p2', createdAt: 'now' });
      await member.secrets.put('ai/p2', 'sk-test-2');
      const events: string[] = [];
      const m = await importAgent({ ...member.deps, log: (e: string) => { events.push(e); } }, data, { afterStart: () => {}, ownerId: 'member-c' });
      expect(member.store.listDataSources(m.id).filter((d) => d.kind === 'folder')).toEqual([]);
      expect(events).toContain('import.folders_not_here');
      expect(events).not.toContain('import.folder_to_confirm');
      const own = await installation('owner-b');
      const asked: Array<Record<string, unknown>> = [];
      const o = await importAgent({ ...own.deps, log: (e: string, d: Record<string, unknown>) => { if (e === 'import.folder_to_confirm') asked.push(d); } }, data, { afterStart: () => {}, ownerId: 'owner-b' });
      // Was: mounted read-write, as the file asked, for the machine's owner (HB-1999).
      expect(own.store.listDataSources(o.id).filter((d) => d.kind === 'folder')).toEqual([]);
      expect(asked).toEqual([{ agentId: o.id, path: dir, access: 'rw' }]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('HB-0237: an imported repo source keeps a name the sync script can hold', () => {
  it('a git mount name with shell syntax, or an address the add route would refuse, is left out; a plain one comes back', async () => {
    const src = await installation();
    await seedSourceAgent(src);
    src.store.insertDataSource({ id: 'g1', agentId: 'a1', kind: 'git', access: 'ro', mountName: 'recipes', repoUrl: 'https://git.example.org/example-owner/recipes.git', createdAt: 'now' });
    const { data } = await exportAgent(src.deps, 'a1');
    const manifest = JSON.parse(gunzipSync(data).toString('utf8'));
    manifest.agent.dataSources.push(
      { kind: 'git', access: 'ro', mountName: 'x$(touch /tmp/owned)', repoUrl: 'https://git.example.org/example-owner/x.git' },
      { kind: 'git', access: 'ro', mountName: 'other', repoUrl: 'git@-oProxyCommand=sh:example-owner/other.git' },
    );
    const events: string[] = [];
    const dst = await installation('importer');
    const a = await importAgent({ ...dst.deps, log: (e: string) => { events.push(e); } }, gzipSync(Buffer.from(JSON.stringify(manifest))), { afterStart: () => {}, ownerId: 'importer' });
    expect(dst.store.listDataSources(a.id).map((d) => d.mountName)).toEqual(['recipes']);
    expect(events).toContain('import.repos_refused');
  });
});

describe('imported data-source destinations stay out of runtime paths (HB-0707)', () => {
  /** The folders an import lists to the owner (HB-1999), from its timeline lines. */
  const askedLog = (into: Array<Record<string, unknown>>) => (e: string, d: Record<string, unknown>) => { if (e === 'import.folder_to_confirm') into.push(d); };
  it('leaves out a file declared as a folder and a host-path mount that would cover container scratch space; the good folder is only listed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-transfer-folder-kind-'));
    try {
      const file = join(dir, 'notes.md');
      writeFileSync(file, '# fixture');
      const src = await installation();
      await seedSourceAgent(src);
      const { data } = await exportAgent(src.deps, 'a1');
      const manifest = JSON.parse(gunzipSync(data).toString('utf8'));
      manifest.agent.dataSources = [
        { kind: 'folder', access: 'rw', mountName: 'notes', hostPath: file },
        { kind: 'folder', access: 'ro', mountName: 'scratch', hostPath: tmpdir(), mountAtHostPath: true },
        { kind: 'folder', access: 'ro', mountName: 'good', hostPath: dir },
      ];
      const dst = await installation('importer');
      const asked: Array<Record<string, unknown>> = [];
      const a = await importAgent({ ...dst.deps, log: askedLog(asked) }, gzipSync(Buffer.from(JSON.stringify(manifest))), { afterStart: () => {}, ownerId: 'importer' });
      expect(asked).toEqual([{ agentId: a.id, path: dir, access: 'ro' }]);
      expect(dst.store.listDataSources(a.id)).toEqual([]);
      expect(dst.provider.lastSpec!.hostMounts ?? []).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('mounts nothing whatever folder name the copy wrote, traversing or Docker-separated; the folder is listed once, by the name the add route would give it (HB-1999 review)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-transfer-mount-'));
    try {
      const src = await installation();
      await seedSourceAgent(src);
      const { data } = await exportAgent(src.deps, 'a1');
      const manifest = JSON.parse(gunzipSync(data).toString('utf8'));
      const bad = ['../etc', '../../home/node', 'notes:rw', '.', '..', '/etc', 'notes\0bad'];
      for (const names of [bad, [...bad, 'Team notes']]) {
        manifest.agent.dataSources = names.map((mountName) => ({ kind: 'folder', access: 'rw', mountName, hostPath: dir }));
        const dst = await installation('importer');
        const asked: Array<Record<string, unknown>> = [];
        const a = await importAgent({ ...dst.deps, log: askedLog(asked) }, gzipSync(Buffer.from(JSON.stringify(manifest))), { afterStart: () => {}, ownerId: 'importer' });
        // Listed once whatever names ask for it: the copy's name is not used, the add route makes its own.
        expect(asked).toEqual([{ agentId: a.id, path: dir, access: 'rw' }]);
        expect(dst.store.listDataSources(a.id)).toEqual([]);
        expect(dst.provider.lastSpec!.hostMounts ?? []).toEqual([]);
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('skips git clone names reserved for runtime state before making source rows or deploy-key secrets', async () => {
    const src = await installation();
    await seedSourceAgent(src);
    const { data } = await exportAgent(src.deps, 'a1');
    const manifest = JSON.parse(gunzipSync(data).toString('utf8'));
    manifest.agent.dataSources = ['agents', 'cron', 'credentials', 'notes']
      .map((mountName) => ({ kind: 'git', access: 'ro', mountName, repoUrl: 'git@git.example.org:example-owner/notes.git', deployKey: 'made-up-deploy-key' }));
    const dst = await installation('importer');
    const a = await importAgent(dst.deps, gzipSync(Buffer.from(JSON.stringify(manifest))), { afterStart: () => {}, ownerId: 'importer' });
    expect(dst.store.listDataSources(a.id).map((d) => d.mountName)).toEqual(['notes']);
    expect([...dst.secrets.map.keys()].filter((k) => k.startsWith('data-source/'))).toHaveLength(1);
  });
});

describe("HB-0076: an imported agent's new owner is not left a pairing request to approve by hand", () => {
  it('an importer this machine does not know yet: the owner watch starts, never for the previous owner', async () => {
    const src = await installation();
    await seedSourceAgent(src);
    const { data } = await exportAgent(src.deps, 'a1', { purpose: 'run-elsewhere' });
    const dst = await installation('importer');
    const watched: Array<{ agentId: string; accountId: string; excludeIds: string[] }> = [];
    const a = await importAgent(dst.deps, data, { afterStart: () => {}, ownerId: 'importer', watchOwner: (agent, o) => { watched.push({ agentId: agent.id, ...o }); } });
    expect(dst.store.getMembership(a.id, 'importer')?.channelUserId).toBeUndefined();
    expect(watched).toEqual([{ agentId: a.id, accountId: 'kitchenbot', excludeIds: ['111'] }]);
  });

  it('an importer whose Telegram this machine knows is seated with it at once, and nothing is watched', async () => {
    const src = await installation();
    await seedSourceAgent(src);
    const { data } = await exportAgent(src.deps, 'a1', { purpose: 'run-elsewhere' });
    const dst = await installation('importer');
    // Their own seat on an agent they own: a guest seat on someone else's agent would not count (HB-1519).
    dst.store.insertAgent({ id: 'earlier-agent', ownerId: 'importer', name: 'Earlier', slug: 'earlier', state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1', persona: 'x', sharedMemory: false, createdAt: 'now', updatedAt: 'now' });
    dst.store.insertMembership({ id: 'mx', agentId: 'earlier-agent', userId: 'importer', role: 'owner', status: 'active', channelUserId: '333', joinedAt: '2026-10-01T00:00:00.000Z' });
    const watched: string[] = [];
    const a = await importAgent(dst.deps, data, { afterStart: () => {}, ownerId: 'importer', watchOwner: (agent) => { watched.push(agent.id); } });
    expect(dst.store.getMembership(a.id, 'importer')?.channelUserId).toBe('333');
    expect(watched).toEqual([]);
  });

  it('a known id the file seats as somebody else is not given to the owner too', async () => {
    const src = await installation();
    await seedSourceAgent(src);
    const { data } = await exportAgent(src.deps, 'a1', { purpose: 'run-elsewhere' });
    const dst = await installation('importer');
    dst.store.insertMembership({ id: 'mx', agentId: 'earlier-agent', userId: 'importer', role: 'owner', status: 'active', channelUserId: '222', joinedAt: '2026-10-01T00:00:00.000Z' });
    const watched: string[] = [];
    const a = await importAgent(dst.deps, data, { afterStart: () => {}, ownerId: 'importer', watchOwner: (agent) => { watched.push(agent.id); } });
    expect(dst.store.getMembership(a.id, 'importer')?.channelUserId).toBeUndefined();
    expect(watched).toEqual([a.id]);
  });
});

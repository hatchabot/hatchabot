/**
 * What a full copy (Download copy, a move to another Hatchabot) carries
 * besides the volume (deep audit of v2.166.2, 2026-10-24): the editable setup
 * layer (#005), the installed app's record (#006) and the runtime switches
 * provisioning writes into its config (#007).
 */
import { describe, expect, it, afterEach, onTestFinished, vi } from 'vitest';
import { chmodSync, existsSync, readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { LocalDockerProvider } from '../src/providers/localDockerProvider.js';
import type { PortableCopyConfig } from '../src/providers/provider.js';
import { fixtureToolPath, scriptEnv, shellWord } from './helpers/scriptEnv.js';
import Database from 'better-sqlite3';
import { gunzipSync, gzipSync } from 'node:zlib';
import { parsePairingList } from '../src/orchestrator/members/pairingRequests.js';
import { migrateAgent } from '../src/orchestrator/transfer/migrate.js';
import * as files from '../src/orchestrator/transfer/downloadFile.js';
import { exportAgent, importAgent } from '../src/orchestrator/transfer/transfer.js';
import { parseManifest } from '../src/orchestrator/apps/apps.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { Store } from '../src/store/store.js';
import { MemSecrets, makeWorld, type World, seedRunningAgent, as } from './support/world.js';
import { discordConnector } from '../src/channels/discord.js';
import { slackConnector } from '../src/channels/slack.js';
import { offline } from './helpers/testWorld.js';
import type { ChannelProvisioner } from '../src/channels/channel.js';
import { ranOnAnEarlierSource } from '../src/orchestrator/usage/usageReadings.js';
import { TelegramPoolProvisioner } from '../src/channels/telegramPool.js';
import { archiveAgent } from '../src/orchestrator/lifecycle/archive.js';
import { worlds, world } from './helpers/trackedWorlds.js';
import { until } from './helpers/until.js';
import { quietOperations } from './helpers/quietOperations.js';
import { NO_OPS_DOOR } from '../src/ops/opsServer.js';

// Select the real writer's framed branch with a small fixture.
function smallLegacyAllowance() {
  const write = files.downloadFile;
  return vi.spyOn(files, 'downloadFile').mockImplementation((provider, ref, config, manifest, _allowance, signal, db) =>
    write(provider, ref, config, manifest, 1_100_000, signal, db));
}

function portableVolume(layout: 'modern' | 'legacy', stateOverride?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'garden-volume-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const volume = join(dir, 'volume'), bin = join(dir, 'bin');
  mkdirSync(layout === 'modern' ? join(volume, '.openclaw') : volume, { recursive: true });
  mkdirSync(bin);
  const path = fixtureToolPath(bin, ['tar', 'gzip']);
  const docker = join(bin, 'docker');
  writeFileSync(docker, `#!/bin/bash
set -eu
[[ "$1" = volume && "$2" = inspect ]] && exit 0
if [[ "$1" = container && "$2" = inspect && "$4" = *'.State.StartedAt'* ]]; then echo 'No such container' >&2; exit 1; fi
if [[ "$1" = container && "$2" = inspect && "$3" = --format ]]; then
  echo '${JSON.stringify([{ Destination: layout === 'modern' ? '/home/node' : '/home/node/.openclaw', Type: 'volume', Name: 'hatchabot-kitchen-helper-df918a55-vol' }])}'
  echo '"HOME=/home/node"'
  if [[ "$4" == *'"OPENCLAW_STATE_DIR"'* ]]; then
    ${stateOverride ? 'echo ' + shellWord(JSON.stringify('OPENCLAW_STATE_DIR=' + stateOverride)) : ':'}
  fi
  if [[ "$4" == *'"OPENCLAW_CONFIG_PATH"'* ]]; then
    ${stateOverride ? `echo '"OPENCLAW_CONFIG_PATH=/home/node/.openclaw/openclaw.json"'` : ':'}
  fi
  echo end
  exit 0
fi
if [[ "$1" = inspect ]]; then echo 'fixture-running-image'; exit 0; fi
[[ "$1" = run ]]
while [[ "$1" != --entrypoint ]]; do shift; done
[[ "$2" = node && "$3" = fixture-running-image && "$4" = -e ]]
script=$5; shift 5
[[ "$1" = /vol ]]; shift
export TMPDIR=${shellWord(dir)} HOME=${shellWord(dir)} PATH=${shellWord(path)}
if [[ "$1" != write && -f ${shellWord(join(dir, 'writer.cjs'))} ]]; then export NODE_OPTIONS=${shellWord('--require=' + join(dir, 'writer.cjs'))}; fi
exec ${shellWord(process.execPath)} -e "$script" ${shellWord(volume)} "$@"
`, { mode: 0o700 });
  const local = new LocalDockerProvider({ docker, image: 'missing-fleet-default', volumeEvent: () => {} });
  const ref = 'docker://hatchabot-kitchen-helper-df918a55';
  const tar = (args: string[]) => promisify(execFile)(join(bin, 'tools', 'tar'), args, { env: scriptEnv(dir, path), encoding: 'buffer', maxBuffer: 4 * 1024 * 1024 });
  const stateDir = layout === 'modern' ? '.openclaw' : '.';
  const entryBytes = async (data: Buffer, name: string) => {
    const archive = join(dir, 'copy.tar.gz');
    writeFileSync(archive, data);
    return (await tar(['xOzf', archive, name])).stdout;
  };
  return {
    dir, volume,
    primary: layout === 'modern' ? '.openclaw/openclaw.json' : 'openclaw.json',
    write: (name: string, data: string) => writeFileSync(join(volume, name), data),
    rawArchive: async () => (await tar(['czf', '-', '-C', volume, '.'])).stdout,
    entryBytes,
    entry: async (data: Buffer, name: string) => (await entryBytes(data, name)).toString(),
    mkdir: (name: string) => mkdirSync(join(volume, name), { recursive: true }),
    seedPairing(account: string, matrix = false) {
      const credentials = join(volume, stateDir, 'credentials');
      mkdirSync(credentials);
      mkdirSync(join(volume, stateDir, 'state'));
      const dbName = join(stateDir, 'state/openclaw.sqlite');
      const db = new Database(join(volume, dbName));
      try {
        db.exec(`CREATE TABLE channel_pairing_requests(channel_key TEXT, account_id TEXT, request_id TEXT, code TEXT, PRIMARY KEY(channel_key, account_id, request_id));
          CREATE TABLE channel_pairing_allow_entries(channel_key TEXT, account_id TEXT, entry TEXT, PRIMARY KEY(channel_key, account_id, entry));
          CREATE TABLE notes(note);
          PRAGMA journal_mode=WAL;`);
        db.prepare('INSERT INTO notes VALUES (?)').run('committed garden note');
        for (const [kind, bot] of [['slack', account], ['discord', 'garden'], ['telegram', 'former'], ['telegram', account], ...(matrix ? [['matrix', 'garden'] as const] : [])] as const) {
          const marker = kind + '-' + bot;
          db.prepare('INSERT INTO channel_pairing_requests VALUES (?, ?, ?, ?)').run(kind, bot, marker + '-id', marker + '-code');
          db.prepare('INSERT INTO channel_pairing_allow_entries VALUES (?, ?, ?)').run(kind, bot, marker + '-user');
          writeFileSync(join(credentials, marker + '-allowFrom.json'), JSON.stringify({ allowFrom: [marker + '-approved'] }));
          const requests = [{ id: marker + '-id', code: marker + '-pending', meta: { accountId: bot } }];
          if (kind === 'telegram' && bot === account) requests.push({ id: 'telegram-former-id', code: 'telegram-former-pending', meta: { accountId: 'former' } });
          writeFileSync(join(credentials, kind + '-pairing.json'), JSON.stringify({ version: 1, requests }));
        }
        db.exec('ANALYZE');
        for (const suffix of ['-user', '-id']) {
          expect(db.prepare('SELECT sample FROM sqlite_stat4').pluck().all().some(sample =>
            Buffer.isBuffer(sample) && sample.includes('slack-' + account + suffix))).toBe(true);
        }
        writeFileSync(join(credentials, 'telegram-allowFrom.json'), JSON.stringify({ allowFrom: ['channel-wide-approval'] }));
        writeFileSync(join(credentials, 'telegram-pairing.json.bak'), 'old-requests-backup');
        writeFileSync(join(credentials, 'other-setting.json'), 'garden-credential-setting');
      } catch (err) { db.close(); throw err; }
      onTestFinished(() => { db.close(); });
      return async (archive: Buffer, carries: boolean) => {
        const bytes = gunzipSync(archive);
        for (const marker of ['slack-' + account, 'discord-garden', 'telegram-former', 'telegram-' + account]) {
          for (const suffix of ['-code', '-user', '-id', '-pending', '-approved']) {
            expect.soft(bytes.includes(marker + suffix), marker + suffix).toBe(carries && marker === 'telegram-' + account);
          }
        }
        const kept = [...(carries ? [['telegram', account]] : []), ...(matrix && carries ? [['matrix', 'garden']] : [])];
        for (const [kind, bot] of kept) {
          const marker = kind + '-' + bot, prefix = join(stateDir, 'credentials');
          const pending = (await entryBytes(archive, join(prefix, kind + '-pairing.json'))).toString();
          expect(JSON.parse(pending).requests).toBeInstanceOf(Array);
          const requests = parsePairingList(pending);
          expect(requests.map(({ id, code }) => [id, code])).toEqual([[marker + '-id', marker + '-pending']]);
          expect(JSON.parse((await entryBytes(archive, join(prefix, marker + '-allowFrom.json'))).toString()).allowFrom).toEqual([marker + '-approved']);
        }
        expect(bytes.includes('channel-wide-approval')).toBe(carries);
        expect(bytes.includes('old-requests-backup')).toBe(false);
        expect(bytes.includes('openclaw.sqlite-wal')).toBe(false);
        expect(bytes.includes('openclaw.sqlite-shm')).toBe(false);
        expect(bytes.includes('garden-credential-setting')).toBe(true);
        const restoredFile = join(dir, 'restored.sqlite');
        writeFileSync(restoredFile, await entryBytes(archive, dbName));
        const restored = new Database(restoredFile);
        try {
          expect(restored.pragma('journal_mode', { simple: true })).toBe('wal');
          expect(restored.prepare('SELECT note FROM notes').pluck().all()).toEqual(['committed garden note']);
          for (const table of ['channel_pairing_requests', 'channel_pairing_allow_entries']) {
            for (const stats of ['sqlite_stat1', 'sqlite_stat4']) {
              expect(restored.prepare('SELECT count(*) FROM ' + stats + ' WHERE tbl = ?').pluck().get(table)).toBe(0);
            }
            expect(restored.prepare('SELECT channel_key, account_id FROM ' + table + ' ORDER BY channel_key DESC').raw().all()).toEqual(kept);
            expect(db.prepare('SELECT count(*) FROM ' + table).pluck().get()).toBe(matrix ? 5 : 4);
          }
        } finally { restored.close(); }
      };
    },
    useDocker(w: World) {
      w.provider.exportState = (_ref: string, options?: PortableCopyConfig) => local.exportState(ref, options);
      w.provider.exportStateToFile = (_ref, file, options, signal) => local.exportStateToFile(ref, file, options, signal);
      w.provider.inspectPortableState = (_ref, config, options) => local.inspectPortableState(ref, config, options);
    },
  };
}

async function installation(owner: string, sourceId = 'p1') {
  const store = new Store(new Database(':memory:'));
  const secrets = new MemSecrets();
  const provider = new MockProvider();
  store.insertHost({ id: 'h1', ownerId: owner, kind: 'local', provider: 'mock', name: 'Family box', settings: {}, createdAt: 'now' });
  store.insertAIProfile({ id: sourceId, ownerId: owner, name: 'Claude', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: `ai/${sourceId}`, createdAt: 'now' });
  await secrets.put(`ai/${sourceId}`, 'fixture-value');
  return { store, secrets, provider, deps: { afterStart: () => {}, store, operations: quietOperations(store), opsDoor: NO_OPS_DOOR, secrets, provider, channel: { kind: 'telegram' } as unknown as ChannelProvisioner, sleep: async () => {} } };
}

const APP = parseManifest(JSON.stringify({ app: 'garden-log', name: 'Garden log', tasks: [{ name: 'daily', every: '1d', command: ['garden-log', 'run'] }] }));
const OLDER_APP = parseManifest(JSON.stringify({ app: 'garden-log', name: 'Garden log', tasks: [{ name: 'weekly', every: '7d', command: ['garden-log', 'run'] }] }));

/** A running web-only agent with everything the copy should carry. */
async function source() {
  const src = await installation('owner-src');
  src.store.insertAgent({ id: 'a1', ownerId: 'owner-src', name: 'Garden Notes', slug: 'garden-notes', state: 'PROVISIONING',
    aiProfileId: 'p1', hostId: 'h1', persona: 'Helps with roses.', sharedMemory: true, webOnly: true, createdAt: 'now', updatedAt: 'now' });
  src.store.insertMembership({ id: 'm1', agentId: 'a1', userId: 'owner-src', role: 'owner', status: 'active' });
  const { runtimeRef } = await src.provider.provision({ agentId: 'a1', slug: 'garden-notes', workspace: { files: {}, configPatch: { agentId: 'garden-notes', authMode: 'api-key' } }, env: {} });
  src.store.setAgentRuntimeRef('a1', runtimeRef);
  await src.provider.start(runtimeRef);
  src.store.setAgentState('a1', 'RUNNING');
  src.provider.stateStore.set(runtimeRef, Buffer.from('app files and scheduled jobs'));
  src.store.setAgentParameters('a1', [{ key: 'plant', label: 'Plant', type: 'text', required: true, target: 'soul' }]);
  src.store.setAgentParamState('a1', { plant: 'roses' }, { soul: 'Help with {{plant}}.', agents: 'Water the {{plant}}.', persona: 'Helps with {{plant}}.' });
  src.store.setAgentBrowser('a1', true);
  src.store.setAgentCronTriggers('a1', true);
  src.store.setAgentRichMessages('a1', false);
  src.store.setAgentFilesMaxMb('a1', 40);
  src.store.setAgentApp({ agentId: 'a1', app: 'garden-log', source: 'https://example.invalid/household/garden-log.git', ref: 'main',
    guidanceNotice: 'changed', sha: 'b'.repeat(40), manifest: APP, previousSha: 'a'.repeat(40), previousManifest: OLDER_APP, installedAt: '2026-10-19T00:00:00Z', testOk: true });
  return src;
}

describe('a full copy keeps what manages the agent, not only its volume', () => {
  it('the setup layer, the app record and the switches come back, and the second provision writes the switches as they were', async () => {
    const src = await source();
    const { data } = await exportAgent(src.deps, 'a1');
    const dst = await installation('owner-dst');
    const a = await importAgent(dst.deps, data, { afterStart: () => {}, ownerId: 'owner-dst' });
    // #005: re-configurable, and re-shareable with its placeholders.
    expect(a.parameters).toEqual([{ key: 'plant', label: 'Plant', type: 'text', required: true, target: 'soul' }]);
    expect(a.paramValues).toEqual({ plant: 'roses' });
    expect(a.paramFiles).toEqual({ soul: 'Help with {{plant}}.', agents: 'Water the {{plant}}.', persona: 'Helps with {{plant}}.' });
    // #006: Update, Roll back and Stop app have their record.
    expect(dst.store.getAgentApp(a.id)).toMatchObject({ guidanceNotice: 'changed', app: 'garden-log', ref: 'main', sha: 'b'.repeat(40), previousSha: 'a'.repeat(40), testOk: true,
      manifest: { app: 'garden-log', tasks: [{ name: 'daily' }] }, previousManifest: { tasks: [{ name: 'weekly' }] } });
    expect(dst.provider.stateStore.get(a.runtimeRef!)?.toString()).toBe('app files and scheduled jobs');
    // #007: the runtime config the import writes over the restored one.
    expect(a).toMatchObject({ browser: true, cronTriggers: true, richMessages: false, filesMaxMb: 40 });
    expect(dst.provider.lastSpec?.workspace.configPatch).toMatchObject({ browser: true, cronTriggers: true, filesMaxMb: 40 });
  });

  it.each([
    [undefined, undefined], ['future-notice', undefined], [42, undefined],
    ['current', 'current'], ['changed', 'changed'],
  ])('imports the App record with guidance notice %s', async (notice, expected) => {
    const src = await source();
    const { data } = await exportAgent(src.deps, 'a1');
    const copy = JSON.parse(gunzipSync(data).toString());
    copy.agent.app.guidanceNotice = notice;
    const dst = await installation('owner-dst');
    const a = await importAgent(dst.deps, gzipSync(JSON.stringify(copy)), { afterStart: () => {}, ownerId: 'owner-dst' });
    expect(dst.store.getAgentApp(a.id)).toEqual({ ...src.store.getAgentApp('a1'), agentId: a.id, guidanceNotice: expected });
  });

  it('a part that fails its own rules is left out, and the agent still comes back', async () => {
    const src = await source();
    const { data } = await exportAgent(src.deps, 'a1');
    const m = JSON.parse(gunzipSync(data).toString());
    m.agent.setup.parameters[0].key = 'Not A Key';                 // not a setup field's key
    m.agent.app.manifest.app = 'another-app';                       // the record names another app than its manifest
    m.agent.switches = { browser: 'yes', cronTriggers: true, groupAccess: { mode: 'room' }, filesMaxMb: 5000 };
    const dst = await installation('owner-dst');
    const a = await importAgent(dst.deps, gzipSync(JSON.stringify(m)), { afterStart: () => {}, ownerId: 'owner-dst' });
    expect(a.state).toBe('RUNNING');
    expect(a.parameters).toBeUndefined();
    expect(a.paramFiles).toBeUndefined();
    expect(dst.store.getAgentApp(a.id)).toBeUndefined();
    expect(a.browser).toBeFalsy();
    expect(a.cronTriggers).toBe(true);
    expect(a.groupAccess).toBeUndefined();
    expect(a.filesMaxMb).toBeUndefined();
  });

  it('its lifetime totals are marked for its time on the other machine\'s source, or an earlier one there, and kept so after its build here (HB-1551)', async () => {
    const src = await source();
    src.store.setAgentApplied('a1', 'p1', 'claude-opus-4-8');
    const copy = (await exportAgent(src.deps, 'a1')).data;
    // Moved to another Hatchabot: its transcripts came, and they were on that machine's source.
    const there = await installation('owner-dst', 'p-dst');
    const moved = await importAgent(there.deps, copy, { afterStart: () => {}, ownerId: 'owner-dst' });
    // Was: unmarked, its record starting with the source it runs here.
    expect(moved.appliedProfileId).toBe('p-dst');
    expect(ranOnAnEarlierSource(there.store.getAgent(moved.id)!)).toBe(true);
    // Restored where it was made, onto the source it ran on: nothing to mark.
    const home = await installation('owner-src');
    const back = await importAgent(home.deps, copy, { afterStart: () => {}, ownerId: 'owner-src' });
    expect(ranOnAnEarlierSource(home.store.getAgent(back.id)!)).toBe(false);
    // One that ran on an earlier source there before, restored onto the one it runs: marked for the earlier one.
    src.store.insertAIProfile({ id: 'p0', ownerId: 'owner-src', name: 'Plan', vendor: 'anthropic', kind: 'subscription', model: 'claude-sonnet-5', createdAt: 'now' });
    src.store.setAgentApplied('a1', 'p0', 'claude-sonnet-5');
    src.store.setAgentApplied('a1', 'p1', 'claude-opus-4-8');
    const earlier = await importAgent((await installation('owner-src')).deps, (await exportAgent(src.deps, 'a1')).data, { afterStart: () => {}, ownerId: 'owner-src' });
    expect(earlier.appliedProfilePrevId).toBe('p0');
    // An older file, with no mark: as before.
    const m = JSON.parse(gunzipSync(copy).toString());
    expect(m.ai).toMatchObject({ ranOn: 'p1' });
    delete m.ai.ranOn;
    const old = await installation('owner-dst', 'p-dst');
    const unmarked = await importAgent(old.deps, gzipSync(JSON.stringify(m)), { afterStart: () => {}, ownerId: 'owner-dst' });
    expect(ranOnAnEarlierSource(old.store.getAgent(unmarked.id)!)).toBe(false);
  });
});

afterEach(async () => { vi.restoreAllMocks(); for (const w of worlds.splice(0)) await w.f.close(); });

describe('download purpose decides which bots archive and delete can reuse', () => {
  const deps = (w: World) => ({ afterStart: () => {}, store: w.store, operations: quietOperations(w.store), opsDoor: NO_OPS_DOOR, secrets: w.secrets, provider: w.provider, channel: w.channel, sleep: async () => {} });
  /** The real pool behind the world's channel; every call to Telegram is recorded, none is made. */
  function realPool(w: World) {
    const calls: string[] = [];
    const pool = new TelegramPoolProvisioner((w.store as unknown as { db: Database.Database }).db, w.secrets, {
      fetchImpl: (async (url: string) => { calls.push(String(url).split('/').at(-1)!); return new Response('{"ok":true,"result":true}', { headers: { 'content-type': 'application/json' } }); }) as unknown as typeof fetch,
      renameBackoffMs: [],
    });
    w.channel.pool = pool;
    w.channel.release = (name: string, opts: unknown) => pool.release(name, opts as never);
    w.channel.provision = (req: unknown) => pool.provision(req as never);
    return { pool, calls };
  }
  async function stoppedSource(kind: 'pool' | 'pasted', fixture?: World) {
    const source = fixture ?? await world();
    const id = await seedRunningAgent(source, { accountId: 'kitchenfixturebot' });
    const { pool, calls } = realPool(source);
    if (kind === 'pool') {
      await pool.addToPool('kitchenpoolbot', 'fixture-pool-bot-value', source.owner);
      const chan = await pool.provision({ agentId: id, agentName: 'Kitchen', slug: 'kitchen', ownerId: source.owner });
      source.store.deleteChannelForAgent(id);
      source.store.insertChannel({ id: 'pooled', agentId: id, kind: 'telegram', accountId: chan.accountId, secretRef: chan.secretRef, deepLink: chan.deepLink, createdAt: 'now' });
    }
    const ref = source.store.getAgent(id)!.runtimeRef!;
    await source.provider.stop(ref);
    source.store.setAgentState(id, 'STOPPED');
    return { source, id, pool, calls, bot: kind === 'pool' ? 'kitchenpoolbot' : 'kitchenfixturebot' };
  }
  function download(source: World, id: string, query = '') {
    return source.f.inject({ method: 'GET', url: `/v1/agents/${id}/backup${query}`, headers: as() });
  }
  async function movedByFile(kind: 'pool' | 'pasted') {
    const w = await stoppedSource(kind);
    const { source, id } = w;
    const copy = await download(source, id, '?purpose=run-elsewhere');
    expect(copy.statusCode).toBe(200);
    const target = await world();
    const remote = await importAgent(deps(target), copy.rawPayload, { afterStart: () => {}, ownerId: target.owner });
    expect(remote.state).toBe('RUNNING');
    expect(source.store.getAgent(id)).toMatchObject({ state: 'STOPPED', exportedAt: expect.any(String) });
    w.calls.length = 0;
    return w;
  }
  const nextLease = (w: World, pool: TelegramPoolProvisioner) => pool.provision({ agentId: 'next', agentName: 'Next', slug: 'next', ownerId: w.owner });

  it.each([
    ['archive', ''], ['delete', '?purpose=keep'],
  ])('a kept copy followed by %s returns Telegram and leaves Discord and Slack reusable', async (action, query) => {
    const credentials = { discord: 'garden-discord-value', slack: JSON.stringify({ botToken: 'garden-bot-value', appToken: 'garden-app-value' }) };
    const connectors = { discord: discordConnector(offline), slack: slackConnector(offline) };
    for (const kind of ['discord', 'slack'] as const) {
      const connector = connectors[kind];
      vi.spyOn(connector, 'verify').mockImplementation(async fields => {
        expect(fields).toEqual(kind === 'discord' ? { token: credentials.discord } : JSON.parse(credentials.slack));
        return { accountId: `garden-${kind}`, displayName: 'Garden', deepLink: '', settings: {}, warnings: [] };
      });
      vi.spyOn(connector, 'secretValue').mockReturnValue(credentials[kind]);
    }
    const fixture = await makeWorld(undefined, 0, { connectors });
    worlds.push(fixture);
    const { source, id, pool, bot } = await stoppedSource('pool', fixture);
    for (const kind of ['discord', 'slack'] as const) {
      const secretRef = `channel/${id}/${kind}`;
      await source.secrets.put(secretRef, credentials[kind]);
      source.store.insertChannel({ id: kind, agentId: id, kind, accountId: `garden-${kind}`, secretRef, deepLink: '', createdAt: 'now' });
    }
    const copy = await download(source, id, query);
    expect(copy.statusCode).toBe(200);
    expect(JSON.parse(gunzipSync(copy.rawPayload).toString()).agent.name).toBe('Kitchen');
    const archived = action === 'archive';
    const done = await source.f.inject({ method: archived ? 'POST' : 'DELETE', url: `/v1/agents/${id}${archived ? '/archive' : ''}`, headers: as() });
    expect(done.statusCode, done.body).toBe(200);
    expect((await nextLease(source, pool)).accountId).toBe(bot);
    const other = await seedRunningAgent(source, { id: 'a2', slug: 'other', accountId: 'otherbot' });
    await source.provider.stop(source.store.getAgent(other)!.runtimeRef!);
    source.store.setAgentState(other, 'STOPPED');
    for (const kind of ['discord', 'slack'] as const) {
      const spares = await source.f.inject({ method: 'GET', url: kind === 'discord' ? '/v1/discord-bots' : '/v1/slack-apps', headers: as() });
      const spare = spares.json().bots.find((b: { applicationId: string }) => b.applicationId === `garden-${kind}`);
      expect(spare).toBeDefined();
      expect(spare.restoreOnly).toBeFalsy();
      const attach = await source.f.inject({ method: 'POST', url: `/v1/agents/${other}/channels/${kind}`, headers: as(), payload: { pooled: spare.applicationId } });
      expect(attach.statusCode, attach.body).toBe(202);
      const assigned = source.store.getChannelForAgent(other, kind)!;
      expect(assigned.accountId).toBe(spare.applicationId);
      expect(await source.secrets.get(assigned.secretRef)).toBe(credentials[kind]);
    }
    expect(source.store.getAgent(id)?.exportedAt).toBeUndefined();
  });

  it.each([
    ['keep', 'own', 'modern'], ['keep', 'own', 'legacy'], ['run-elsewhere', 'own', 'modern'], ['run-elsewhere', 'own', 'legacy'],
    ['run-elsewhere', 'none', 'legacy'], ['run-elsewhere', 'house', 'modern'],
  ] as const)('%s with Telegram %s exports the selected %s workspace and eligible settings', async (purpose, bot, layout) => {
    const w = await world();
    const owner = bot === 'house' ? 'garden-member' : w.owner;
    const id = await seedRunningAgent(w, { owner, accountId: 'kitchenfixturebot' });
    if (bot === 'house') {
      realPool(w);
      w.store.rawDb().prepare('INSERT INTO telegram_pool (username, secret_ref, leased_to) VALUES (?, ?, ?)').run('kitchenfixturebot', `chan/${id}`, id);
    }
    const tokens = { telegram: 'garden-telegram-value', discord: 'garden-discord-value', slack: 'garden-slack-value' };
    if (bot !== 'none') await w.secrets.put(`chan/${id}`, tokens.telegram);
    else {
      w.store.deleteChannelForAgent(id);
      w.store.setAgentWebOnly(id, true);
    }
    for (const kind of ['discord', 'slack'] as const) {
      w.store.insertChannel({ id: kind, agentId: id, kind, accountId: kind, secretRef: kind, deepLink: '', createdAt: 'now' });
    }
    const customPath = layout === 'modern';
    for (const [name, value] of Object.entries({ ...(layout === 'modern' ? { TELEGRAM_BOT_TOKEN: tokens.telegram } : {}), GARDEN_KEY: tokens.slack,
      ...(customPath ? { OPENCLAW_CONFIG_PATH: '/home/node/garden.json' } : {}) })) {
      await w.secrets.put('env/' + name, value);
      w.store.insertAgentEnv({ id: name, agentId: id, name, secretRef: 'env/' + name, createdAt: 'now' });
    }
    const fixture = portableVolume(layout);
    const checkPairing = fixture.seedPairing('kitchenfixturebot');
    const workspace = bot === 'house' ? '/home/node/.openclaw/agents/kitchen/agent' : '/home/node/garden-' + layout;
    const config = { commands: { ownerAllowFrom: ['telegram:9876', 'slack:gardenowner', 'discord:gardenowner'] }, agents: { entries: { kitchen: { workspace } } },
      channels: { telegram: { botToken: '${TELEGRAM_BOT_TOKEN}', proxy: 'http://proxy.example.invalid',
          accounts: { kitchenfixturebot: { timeoutSeconds: 75, botToken: tokens.telegram } } },
        discord: { token: tokens.discord }, slack: { accounts: { garden: { appToken: layout === 'legacy' ? { source: 'env', provider: 'default', id: 'GARDEN_KEY' } : '${GARDEN_KEY}' } } } },
      env: { vars: { TELEGRAM_BOT_TOKEN: tokens.telegram, GARDEN_KEY: tokens.slack, GARDEN_NOTE: bot === 'house' ? tokens.telegram : 'mint' } },
      bindings: [{ agentId: 'kitchen', match: { channel: 'discord' } }] };
    fixture.write(fixture.primary, JSON.stringify(customPath ? { agents: {}, channels: { telegram: { botToken: tokens.telegram } } } : config));
    fixture.write(fixture.primary + '.bak.1', JSON.stringify(config));
    if (customPath) {
      fixture.write('garden.json', JSON.stringify(config));
      fixture.write('garden.json.agentclaw-bak', 'garden-backup-identity');
      fixture.write('garden.json.hatchabot-345.tmp', 'garden-temp-identity');
    }
    fixture.write('MEMORY.md', 'Save the garden notes');
    fixture.useDocker(w);
    const copy = await w.f.inject({ method: 'GET', url: `/v1/agents/${id}/backup?purpose=${purpose}`, headers: as(owner) });
    expect(copy.statusCode, copy.statusCode === 200 ? '' : copy.body).toBe(200);
    const manifest = JSON.parse(gunzipSync(copy.rawPayload).toString());
    const archive = Buffer.from(manifest.state, 'base64');
    const tar = gunzipSync(archive).toString();
    const carries = bot === 'own' && purpose === 'run-elsewhere';
    await checkPairing(archive, carries);
    expect(tar).not.toContain('garden-backup-identity');
    expect(tar).not.toContain('garden-temp-identity');
    expect(tar).toContain('Save the garden notes');
    for (const token of Object.values(tokens)) expect(tar.includes(token)).toBe(false);
    expect(tar).not.toContain('openclaw.json.bak');
    expect(tar).not.toContain('GARDEN_KEY');
    expect(manifest.envVars).toEqual(carries ? [{ name: 'TELEGRAM_BOT_TOKEN', value: tokens.telegram }] : []);
    const restoredConfig = JSON.parse(await fixture.entry(archive, fixture.primary));
    expect(restoredConfig.commands?.ownerAllowFrom).toEqual(bot === 'house' ? undefined : carries ? ['telegram:9876'] : ['telegram:0']);
    expect(restoredConfig.agents.entries.kitchen.workspace).toBe(config.agents.entries.kitchen.workspace);
    expect(restoredConfig.env?.vars?.GARDEN_NOTE).toBe(bot === 'house' ? undefined : 'mint');
    if (carries) {
      expect(restoredConfig.channels.telegram).toMatchObject({ proxy: config.channels.telegram.proxy, timeoutSeconds: 75 });
      const dst = await installation('importer');
      const imported = await importAgent(dst.deps, copy.rawPayload, { afterStart: () => {}, ownerId: 'importer' });
      expect(dst.store.getChannelForAgent(imported.id)?.accountId).toBe('kitchenfixturebot');
      const binding = dst.store.listAgentEnv(imported.id).find(e => e.name === 'TELEGRAM_BOT_TOKEN');
      expect(await dst.secrets.get(binding!.secretRef)).toBe(tokens.telegram);
      expect(JSON.parse(await fixture.entry(dst.provider.stateStore.get(imported.runtimeRef!)!, fixture.primary)).channels.telegram.proxy).toBe(config.channels.telegram.proxy);
    } else {
      expect(manifest.channel).toBeUndefined();
      expect(restoredConfig.channels?.telegram).toBeUndefined();
    }
    expect(copy.headers['x-hatchabot-dropped']?.toString().split(',').sort()).toEqual(
      bot === 'house' || (bot === 'own' && purpose === 'keep') ? ['discord', 'slack', 'telegram'] : ['discord', 'slack']);
  });

  it.each(['own', 'house'])('rehosts with Telegram %s and the source image after its default tag is gone', async bot => {
    const f = portableVolume('modern');
    f.write(f.primary, JSON.stringify({ env: { OPENCLAW_CONFIG_PATH: '/home/node/garden.json' } }));
    const env = { MATRIX_KEY: 'garden matrix credential', OWNER_ID: 'garden slack owner' };
    f.write('garden.json', JSON.stringify({ commands: { ownerAllowFrom: ['telegram:9876', 'slack:${OWNER_ID}', 'discord:gardenowner'] },
      channels: { telegram: { proxy: 'http://proxy.example.invalid' }, matrix: { token: '${MATRIX_KEY}' } }, env }));
    f.write('garden.json.agentclaw-bak', 'garden-backup-identity');
    f.write('garden.json.hatchabot-345.tmp', 'garden-temp-identity');
    const w = await world(), id = await seedRunningAgent(w, { owner: bot === 'house' ? 'garden-member' : w.owner });
    for (const [name, value] of Object.entries(env)) {
      await w.secrets.put('env/' + name, value);
      w.store.insertAgentEnv({ id: name, agentId: id, name, secretRef: 'env/' + name, createdAt: 'now' });
    }
    if (bot === 'house') {
      realPool(w);
      w.store.rawDb().prepare('INSERT INTO telegram_pool (username, secret_ref, leased_to) VALUES (?, ?, ?)').run('kitchenbot', 'chan/' + id, id);
    }
    f.useDocker(w);
    await w.secrets.put('garden-peer', 'fixture-peer-value');
    let received: Buffer | undefined;
    const checkPairing = f.seedPairing('kitchenbot');
    const result = await migrateAgent({ ...deps(w), peerFetch: async (url, init) => {
      if (url.endsWith('/preflight')) return Response.json({ ok: true, reasons: [], ownerId: 'garden-owner' });
      if (url.includes('/v1/moves/')) return Response.json({ state: 'unknown' });
      if (url.endsWith('/restore')) {
        if (!init?.body || typeof init.body === 'string') throw Error('Expected the portable file in the restore request.');
        received = Buffer.from(init.body);
        return Response.json({ id: 'garden-copy', state: 'RUNNING' }, { status: 201 });
      }
      throw Error('Unexpected peer request');
    } }, id, { id: 'garden', name: 'Garden', url: 'https://garden.example.invalid', secretRef: 'garden-peer' });
    expect(result.remoteAgentId).toBe('garden-copy');
    const manifest = JSON.parse(gunzipSync(received!).toString());
    const archive = Buffer.from(manifest.state, 'base64');
    await checkPairing(archive, bot === 'own');
    expect(gunzipSync(archive).includes('garden-backup-identity')).toBe(false);
    expect(gunzipSync(archive).includes('garden-temp-identity')).toBe(false);
    expect(manifest.channel?.accountId).toBe(bot === 'own' ? 'kitchenbot' : undefined);
    const config = JSON.parse(await f.entry(archive, f.primary));
    expect(manifest.envVars).toEqual(bot === 'own' ? [{ name: 'MATRIX_KEY', value: env.MATRIX_KEY }] : []);
    expect(gunzipSync(archive).includes(env.OWNER_ID)).toBe(false);
    expect(gunzipSync(archive).includes(env.MATRIX_KEY)).toBe(bot === 'own');
    expect(config.commands?.ownerAllowFrom).toEqual(bot === 'own' ? ['telegram:9876'] : undefined);
    expect(config.channels?.telegram?.proxy).toBe(bot === 'own' ? 'http://proxy.example.invalid' : undefined);
  });

  it.each(['keep', 'run-elsewhere'])('%s download of an imported mock volume carries the selected pairings and memory', async purpose => {
    const f = portableVolume('modern');
    f.write(f.primary, JSON.stringify({ channels: { matrix: { accounts: { garden: {} } }, telegram: { botToken: 'old-garden-value' } } }));
    f.write('MEMORY.md', 'garden memory');
    const w = await world();
    const id = await seedRunningAgent(w);
    const checkPairing = f.seedPairing('kitchenbot', true);
    await w.provider.importState(w.store.getAgent(id)!.runtimeRef!, await f.rawArchive());
    const copy = await download(w, id, '?purpose=' + purpose);
    expect(copy.statusCode, copy.statusCode === 200 ? '' : copy.body).toBe(200);
    const archive = Buffer.from(JSON.parse(gunzipSync(copy.rawPayload).toString()).state, 'base64');
    await checkPairing(archive, purpose === 'run-elsewhere');
    expect(gunzipSync(archive).toString()).not.toContain('old-garden-value');
    expect(!!JSON.parse(await f.entry(archive, f.primary)).channels.telegram).toBe(purpose === 'run-elsewhere');
    expect(gunzipSync(archive).toString()).toContain('garden memory');
  });

  it.each(['keep', 'run-elsewhere'])('%s preserves an adopted member seat and carries its identity only with Telegram', async purpose => {
    const w = await world(), channelUserId = '4242';
    const userId = 'telegram:' + channelUserId;
    const id = await seedRunningAgent(w, { members: [
      { userId, channelUserId, displayName: 'Gardener' },
      { userId: 'garden-helper', channelUserId: '4343', displayName: 'Member 4343' },
      { userId: 'garden-reader', displayName: 'Member garden-reader-id' },
    ] });
    expect(w.store.bindMemberIdentity(id, 'garden-reader', 'slack', 'garden-reader-id')).toBe(true);
    const copy = await download(w, id, '?purpose=' + purpose);
    expect(copy.statusCode).toBe(200);
    const payload = gunzipSync(copy.rawPayload).toString();
    const member = JSON.parse(payload).memberships.find((m: { displayName?: string }) => m.displayName === 'Gardener');
    for (const identity of [channelUserId, userId]) {
      expect(payload.includes(JSON.stringify(identity))).toBe(purpose === 'run-elsewhere');
    }
    const dst = await installation('importer');
    const agent = await importAgent(dst.deps, copy.rawPayload, { afterStart: () => {}, ownerId: 'importer' });
    const fallback = purpose === 'keep' ? 'Member' : 'Member 4343';
    expect(payload.includes('Member 4343')).toBe(purpose === 'run-elsewhere');
    expect(payload).not.toContain('garden-reader-id');
    expect(dst.store.getMembership(agent.id, 'garden-helper')?.displayName).toBe(fallback);
    expect(dst.store.getMembership(agent.id, 'garden-reader')?.displayName).toBe('Member');
    const seat = dst.store.getMembership(agent.id, member.userId);
    expect(seat).toMatchObject({ displayName: 'Gardener', status: 'active', userId: member.userId });
    expect(seat?.channelUserId).toBe(purpose === 'run-elsewhere' ? channelUserId : undefined);
    expect(seat?.userId === userId).toBe(purpose === 'run-elsewhere');
    expect(w.store.getMembership(id, userId)?.channelUserId).toBe(channelUserId);
  });

  it.each(['keep', 'run-elsewhere'])('%s filters a configured custom channel and a removed channel with a shared prefix', async purpose => {
    const f = portableVolume('modern');
    const check = f.seedPairing('kitchenbot', true);
    const carries = purpose === 'run-elsewhere';
    const matrix = { accounts: { garden: {} }, token: 'garden matrix credential' };
    const bindings = [{ match: { channel: 'matrix', peer: { id: 'garden-matrix-peer' } } }];
    f.write(f.primary, JSON.stringify({ channels: { matrix }, commands: { ownerAllowFrom: ['matrix:garden-owner'] },
      bindings: [...bindings, { match: { channel: 'matrix-bridge', peer: { id: 'removed-bridge-peer' } } }] }));
    f.write('.openclaw/credentials/matrix-bridge-allowFrom.json', JSON.stringify({ allowFrom: ['removed-bridge-owner'] }));
    const w = await world(), id = await seedRunningAgent(w);
    f.useDocker(w);
    const response = await download(w, id, '?purpose=' + purpose);
    expect(response.statusCode).toBe(200);
    const archive = Buffer.from(JSON.parse(gunzipSync(response.rawPayload).toString()).state, 'base64');
    const config = JSON.parse(await f.entry(archive, f.primary));
    expect.soft(config.channels.matrix).toEqual(carries ? matrix : undefined);
    expect.soft(config.commands.ownerAllowFrom).toEqual(carries ? ['matrix:garden-owner'] : ['telegram:0']);
    expect.soft(config.bindings).toEqual(carries ? bindings : []);
    const bytes = gunzipSync(archive);
    for (const value of ['matrix-garden-approved', 'matrix-garden-pending', matrix.token]) expect.soft(bytes.includes(value)).toBe(carries);
    expect.soft(bytes.includes('removed-bridge-owner')).toBe(false);
    await check(archive, carries);
  });

  it.each(['keep', 'run-elsewhere'])('%s filters the legacy mount still running after a migration wrote its marker', async purpose => {
    const f = portableVolume('legacy');
    f.mkdir('.openclaw');
    f.write('.openclaw/.agentclaw-home-v2', '');
    f.write('.openclaw/openclaw.json', '{}');
    f.write(f.primary, JSON.stringify({ channels: { matrix: { accounts: { garden: {} } } } }));
    const check = f.seedPairing('kitchenbot', true);
    const w = await world(), id = await seedRunningAgent(w);
    f.useDocker(w);
    const response = await download(w, id, '?purpose=' + purpose);
    expect(response.statusCode).toBe(200);
    await check(Buffer.from(JSON.parse(gunzipSync(response.rawPayload).toString()).state, 'base64'), purpose === 'run-elsewhere');
  });

  it('exports when the inspected state directory uses the standard home shorthand', async () => {
    const f = portableVolume('modern', '~/.openclaw');
    f.write(f.primary, '{}');
    const w = await world(), id = await seedRunningAgent(w);
    f.useDocker(w);
    const response = await download(w, id);
    expect(response.statusCode, response.statusCode === 200 ? '' : response.body).toBe(200);
  });

  it('refuses an image-provided state override even with a separately selected standard config', async () => {
    const f = portableVolume('modern', '/home/node/garden');
    f.write(f.primary, '{}');
    f.mkdir('garden/credentials');
    f.write('garden/credentials/slack-allowFrom.json', 'private garden fixture');
    const w = await world(), id = await seedRunningAgent(w);
    f.useDocker(w);
    const stop = vi.spyOn(w.provider, 'stop');
    const response = await download(w, id);
    expect(response.statusCode).toBeGreaterThanOrEqual(400);
    expect(response.body).toContain('nonstandard OpenClaw state directory');
    expect(stop).not.toHaveBeenCalled();
  });

  it.each([true, false])('filters the OpenClaw folders for a migration with completion marker %s', async complete => {
    const f = portableVolume('modern');
    const check = f.seedPairing('kitchenbot');
    f.write(f.primary, '{}');
    f.mkdir('credentials');
    f.write('credentials/project-allowFrom.json', 'garden project list');
    if (complete) {
      f.write('.openclaw/.agentclaw-home-v2', '');
      f.write('state', 'garden project state');
    }
    const w = await world(), id = await seedRunningAgent(w);
    f.useDocker(w);
    const response = await download(w, id);
    expect(response.statusCode).toBe(200);
    const archive = Buffer.from(JSON.parse(gunzipSync(response.rawPayload).toString()).state, 'base64');
    await check(archive, false);
    expect(gunzipSync(archive).includes('garden project list')).toBe(complete);
    if (complete) expect(await f.entry(archive, './state')).toBe('garden project state');
  });

  it('measures a checkpointed WAL database on a read-only volume', async () => {
    const f = portableVolume('modern');
    // Only the stopped snapshot gets to run tar. This preload is present
    // just during inspection of the live volume.
    writeFileSync(join(f.dir, 'writer.cjs'), `
      const cp = require('node:child_process'), spawn = cp.spawn;
      cp.spawn = (cmd, ...args) => {
        if (cmd === 'tar') throw Error('unexpected size-only compression');
        return spawn(cmd, ...args);
      };`);
    f.write(f.primary, '{}');
    const state = '.openclaw/state', dbName = state + '/openclaw.sqlite';
    f.mkdir(state);
    const db = new Database(join(f.volume, dbName));
    db.exec("PRAGMA journal_mode=WAL; CREATE TABLE notes(note); INSERT INTO notes VALUES ('mint planted')");
    db.close();
    chmodSync(join(f.volume, dbName), 0o444);
    chmodSync(join(f.volume, state), 0o555);
    try {
      const w = await world(), id = await seedRunningAgent(w);
      f.useDocker(w);
      const response = await download(w, id);
      expect(response.statusCode, response.statusCode === 200 ? '' : response.body).toBe(200);
      const archive = Buffer.from(JSON.parse(gunzipSync(response.rawPayload).toString()).state, 'base64');
      const restoredFile = join(f.dir, 'checked.sqlite');
      writeFileSync(restoredFile, await f.entryBytes(archive, dbName));
      const restored = new Database(restoredFile);
      try { expect(restored.prepare('SELECT note FROM notes').pluck().all()).toEqual(['mint planted']); }
      finally { restored.close(); }
    } finally { chmodSync(join(f.volume, state), 0o755); }
  });

  it('measures a live SQLite transaction and archives its subsequent commit', async () => {
    const f = portableVolume('modern');
    f.write(f.primary, '{}');
    f.mkdir('.openclaw/state');
    const file = join(f.volume, '.openclaw/state/openclaw.sqlite');
    const db = new Database(file);
    db.exec('CREATE TABLE notes(note)');
    db.close();
    // The source writer commits after the old live file check observed its rollback journal.
    // With online backup, commit as SQLite takes over the snapshot.
    writeFileSync(join(f.dir, 'writer.cjs'), `
      const fs = require('node:fs'), sqlite = require('node:sqlite');
      const db = new sqlite.DatabaseSync(${JSON.stringify(file)});
      db.exec("BEGIN IMMEDIATE; INSERT INTO notes VALUES ('mint planted')");
      let pending = true;
      function commit() {
        if (pending) { db.exec('COMMIT'); db.close(); pending = false; }
      }
      const stat = fs.lstatSync;
      fs.lstatSync = function(name, ...args) {
        const result = stat.call(this, name, ...args);
        if (result && name === ${JSON.stringify(file + '-journal')}) commit();
        return result;
      };
      const backup = sqlite.backup;
      sqlite.backup = (...args) => { commit(); return backup(...args); };
    `);
    const w = await world(), id = await seedRunningAgent(w);
    f.useDocker(w);
    const response = await download(w, id);
    expect(response.statusCode, response.statusCode === 200 ? '' : response.body).toBe(200);
    const archive = Buffer.from(JSON.parse(gunzipSync(response.rawPayload).toString()).state, 'base64');
    const restoredFile = join(f.dir, 'checked.sqlite');
    writeFileSync(restoredFile, await f.entryBytes(archive, '.openclaw/state/openclaw.sqlite'));
    const restored = new Database(restoredFile);
    try { expect(restored.prepare('SELECT note FROM notes').pluck().all()).toEqual(['mint planted']); }
    finally { restored.close(); }
  });

  it('disconnects during the Docker helper’s live SQLite inspection before stopping the source', async () => {
    const f = portableVolume('modern');
    f.write(f.primary, '{}');
    f.seedPairing('kitchenbot');
    const inspecting = join(f.dir, 'inspecting');
    const release = join(f.dir, 'release');
    // Hold the helper inside its online backup. The real execFile must be
    // cancelled for the request to release the hold while this gate is shut.
    writeFileSync(join(f.dir, 'writer.cjs'), `
      const fs = require('node:fs'), sqlite = require('node:sqlite');
      const backup = sqlite.backup;
      sqlite.backup = async (...args) => {
        fs.writeFileSync(${JSON.stringify(inspecting)}, String(process.pid));
        while (!fs.existsSync(${JSON.stringify(release)})) await new Promise(r => setTimeout(r, 10));
        return backup(...args);
      };`);
    const w = await world(), id = await seedRunningAgent(w);
    f.useDocker(w);
    let disconnect!: () => void;
    w.f.addHook('onRequest', async (_req, reply) => { disconnect = () => reply.raw.destroy(); });
    // The route still answers a closed socket: a reply returned unsent stays in
    // flight, and closing the app then waits for Fastify's timeout.
    const answered: number[] = [];
    w.f.addHook('onSend', async (req, reply) => { if (req.url.includes('/backup')) answered.push(reply.statusCode); });
    const stop = vi.spyOn(w.provider, 'stop');
    const response = expect(download(w, id)).rejects.toThrow('before completion');
    try {
      await until('SQLite inspection to begin', () => existsSync(inspecting));
      disconnect();
      await response;
      await until('the aborted inspection to release the source', () => !w.store.agentHold(id, 'download-stop'));
      const pid = Number(readFileSync(inspecting, 'utf8'));
      expect(() => process.kill(pid, 0)).toThrow();
      expect(stop).not.toHaveBeenCalled();
      await until('the route to answer the closed request', () => answered.length > 0);
      expect(answered).toHaveLength(1);
    } finally { writeFileSync(release, 'done'); }
  });

  it('carries committed WAL data when the copy outgrows the legacy format', async () => {
    const f = portableVolume('modern');
    f.write(f.primary, '{}');
    f.mkdir('.openclaw/state');
    const db = new Database(join(f.volume, '.openclaw/state/openclaw.sqlite'));
    try {
      db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE notes(note); PRAGMA wal_checkpoint(TRUNCATE)');
      db.prepare('INSERT INTO notes VALUES (?)').run(randomBytes(2_000_000));
      const w = await world(), id = await seedRunningAgent(w);
      f.useDocker(w);
      expect(db.prepare('SELECT length(note) FROM notes').pluck().get()).toBe(2_000_000);
      const size = smallLegacyAllowance();
      try {
        const response = await download(w, id);
        expect(response.statusCode).toBe(200);
        expect(response.rawPayload.subarray(0, 12).toString()).toBe('HATCHABOT/2\n');
        const target = await world();
        const imported = await target.f.inject({ method: 'POST', url: '/v1/agents/import?wait=1',
          headers: { ...as(), 'content-type': 'application/octet-stream' }, payload: response.rawPayload });
        expect(imported.statusCode, imported.body).toBe(201);
        const ref = target.store.getAgent(imported.json().id)!.runtimeRef!;
        const restoredVolume = target.provider.stateStore.get(ref)!;
        const file = join(f.dir, 'checked.sqlite');
        writeFileSync(file, await f.entryBytes(restoredVolume, '.openclaw/state/openclaw.sqlite'));
        const saved = new Database(file);
        try {
          const note = saved.prepare('SELECT note FROM notes').pluck().get() as Buffer;
          expect(note.equals(db.prepare('SELECT note FROM notes').pluck().get() as Buffer)).toBe(true);
        }
        finally { saved.close(); }
      } finally { size.mockRestore(); }
    } finally { db.close(); }
  });

  it('refuses a damaged pairing database during preflight while the source is still running', async () => {
    const f = portableVolume('modern');
    f.write(f.primary, '{}');
    f.mkdir('.openclaw/state');
    const w = await world(), id = await seedRunningAgent(w);
    f.useDocker(w);
    f.write('.openclaw/state/openclaw.sqlite', 'damaged fixture database');
    const stop = vi.spyOn(w.provider, 'stop');
    const response = await download(w, id);
    expect(response.statusCode).toBeGreaterThanOrEqual(400);
    expect(response.body).toContain('pairing');
    expect(stop).not.toHaveBeenCalled();
  });

  it('refuses a config selected through a nonstandard state directory before stopping', async () => {
    const f = portableVolume('modern');
    f.write(f.primary, JSON.stringify({}));
    const w = await world(), id = await seedRunningAgent(w);
    await w.secrets.put('env/state', '/home/node/garden');
    w.store.insertAgentEnv({ id: 'garden-state', agentId: id, name: 'OPENCLAW_STATE_DIR', secretRef: 'env/state', createdAt: 'now' });
    f.useDocker(w);
    const stop = vi.spyOn(w.provider, 'stop');
    const refusal = await download(w, id);
    expect(refusal.statusCode).toBeGreaterThanOrEqual(400);
    expect(refusal.body).toContain('nonstandard OpenClaw state directory');
    expect(stop).not.toHaveBeenCalled();
  });

  it('refuses an unresolved config include before stopping the source', async () => {
    const f = portableVolume('modern');
    f.write(f.primary, JSON.stringify({ channels: { $include: 'garden.json' } }));
    f.write('.openclaw/garden.json', JSON.stringify({ telegram: { botToken: 'old-garden-value' } }));
    const w = await world(), id = await seedRunningAgent(w);
    f.useDocker(w);
    const stop = vi.spyOn(w.provider, 'stop');
    const refusal = await download(w, id);
    expect(refusal.statusCode).toBeGreaterThanOrEqual(400);
    expect(refusal.body).toContain('Inline the OpenClaw $include');
    expect(stop).not.toHaveBeenCalled();
  });

  it('imports a framed download with its sanitized config and memory through both upload routes', async () => {
    const f = portableVolume('modern');
    // Incompressible settings and memory each fit the 1.1 MB allowance, together they exceed it.
    const noise = () => randomBytes(700_000).toString('base64');
    const notes = noise();
    f.write(f.primary, JSON.stringify({ agents: { defaults: { notes } }, channels: { discord: { label: 'old channel value' } } }));
    f.write('MEMORY.md', noise());
    f.mkdir('.npm');
    f.write('.npm/cached-package', 'made-up cache content');
    const w = await world(), id = await seedRunningAgent(w);
    f.useDocker(w);
    const size = smallLegacyAllowance();
    try {
      const copy = await download(w, id);
      expect(copy.statusCode).toBe(200);
      expect(copy.rawPayload.subarray(0, 12).toString()).toBe('HATCHABOT/2\n');
      for (const route of ['restore', 'import', 'import?wait=1']) {
        const target = await world();
        let staged!: string;
        let resume!: () => void;
        const allowRead = new Promise<void>(resolve => { resume = resolve; });
        let closed!: () => void;
        const responseClosed = new Promise<void>(resolve => { closed = resolve; });
        target.f.addHook('onRequest', async (_req, reply) => { reply.raw.once('close', closed); });
        const importFile = target.provider.importStateFromFile.bind(target.provider);
        vi.spyOn(target.provider, 'importStateFromFile').mockImplementation(async (ref, path, options) => {
          staged = path;
          if (route === 'import') await allowRead;
          expect(options?.ownCopy).toBeFalsy();
          await importFile(ref, path, options);
        });
        const withValues = route === 'import?wait=1';
        const response = await target.f.inject({ method: 'POST', url: '/v1/agents/' + route,
          headers: { ...as(), 'content-type': withValues ? 'application/vnd.hatchabot.import' : 'application/octet-stream' },
          payload: withValues ? Buffer.concat([Buffer.from('{"values":{}}\n'), copy.rawPayload]) : copy.rawPayload });
        try {
          expect(response.statusCode, response.body).toBe(route === 'import' ? 202 : 201);
          if (route === 'import') {
            await responseClosed;
            await until('background provider to receive its stage', () => staged);
            expect(existsSync(staged)).toBe(true);
          }
        } finally { resume(); }
        await until('the imported volume to be released after the operation', () =>
          staged && !existsSync(staged) && target.store.listAllActiveAgents().some(a => a.state === 'RUNNING'));
        const ref = target.store.listAllActiveAgents()[0]!.runtimeRef!;
        const volume = target.provider.stateStore.get(ref)!;
        const config = JSON.parse(await f.entry(volume, f.primary));
        expect(config.agents.defaults.notes).toBe(notes);
        expect(config.channels?.discord).toBeUndefined();
        expect(JSON.stringify(config)).not.toContain('old channel value');
        expect(gunzipSync(volume).includes('made-up cache content')).toBe(false);
        expect(await f.entry(volume, './MEMORY.md')).toBe(readFileSync(join(f.volume, 'MEMORY.md'), 'utf8'));
      }
    } finally { size.mockRestore(); }
  });

  it('restores the kept file web-only locally and on another installation after Telegram has a new wearer', async () => {
    const { source, id, bot, pool } = await stoppedSource('pool');
    const copy = await download(source, id);
    expect(copy.statusCode).toBe(200);
    expect((await source.f.inject({ method: 'DELETE', url: `/v1/agents/${id}`, headers: as() })).statusCode).toBe(200);
    expect((await nextLease(source, pool)).accountId).toBe(bot);
    for (const target of [source, await world()]) {
      const start = vi.spyOn(target.provider, 'start');
      const provision = vi.spyOn(target.provider, 'provision');
      const restored = await target.f.inject({ method: 'POST', url: '/v1/agents/restore', headers: { ...as(), 'content-type': 'application/octet-stream' }, payload: copy.rawPayload });
      expect(restored.statusCode, restored.body).toBe(201);
      const agent = target.store.getAgent(restored.json().id)!;
      expect(agent).toMatchObject({ state: 'RUNNING', webOnly: true });
      expect(target.store.getChannelForAgent(agent.id)).toBeUndefined();
      expect(start).toHaveBeenCalledWith(agent.runtimeRef);
      for (const [spec] of provision.mock.calls) {
        expect(spec.workspace.configPatch.telegram).toBeUndefined();
        expect(JSON.stringify(spec)).not.toContain('fixture-pool-bot-value');
      }
    }
    expect(pool.list().find(entry => entry.username === bot)?.leasedTo).toBe('next');
  });

  it.each([
    ['keep', 'keep', 'run-elsewhere', 'run-elsewhere'],
    ['run-elsewhere', 'run-elsewhere', 'keep', 'default'],
  ])('preserves reservations across real downloads in order %s, %s, %s, %s', async (...purposes) => {
    const { source, id, pool } = await stoppedSource('pool');
    let mark: string | undefined;
    for (const purpose of purposes) {
      const file = await download(source, id, purpose === 'default' ? '' : '?purpose=' + purpose);
      expect(file.statusCode).toBe(200);
      expect(file.headers['x-hatchabot-copy-purpose']).toBe(purpose === 'default' ? 'keep' : purpose);
      const manifest = JSON.parse(gunzipSync(file.rawPayload).toString());
      if (purpose === 'run-elsewhere') expect(manifest.channel.botToken).toBe('fixture-pool-bot-value');
      else expect(manifest.channel).toBeUndefined();
      const at = source.store.getAgent(id)?.exportedAt;
      if (purpose !== 'run-elsewhere') expect(at).toBe(mark);
      else expect(at).toEqual(expect.any(String));
      mark = at;
    }
    expect((await source.f.inject({ method: 'DELETE', url: `/v1/agents/${id}`, headers: as() })).statusCode).toBe(200);
    await expect(nextLease(source, pool)).rejects.toThrow(/exhausted/);
  });

  it.each([['GET', 'typo', 400], ['HEAD', 'run-elsewhere', 404]] as const)('%s with purpose %s has no download side effects', async (method, purpose, status) => {
    const source = await world();
    const id = await seedRunningAgent(source);
    const stop = vi.spyOn(source.provider, 'stop');
    const res = await source.f.inject({ method, url: `/v1/agents/${id}/backup?purpose=${purpose}`, headers: as() });
    expect(stop).not.toHaveBeenCalled();
    expect(source.store.getAgent(id)?.state).toBe('RUNNING');
    expect(source.store.getAgent(id)?.exportedAt).toBeUndefined();
    expect(res.statusCode).toBe(status);
  });

  it('delete: a pool bot leaves the pool quietly instead of going to the next agent', async () => {
    const { source, id, pool, calls, bot } = await movedByFile('pool');
    const del = await source.f.inject({ method: 'DELETE', url: `/v1/agents/${id}`, headers: as() });
    expect(del.statusCode, del.body).toBe(200);
    expect(pool.availableCount(source.owner)).toBe(0);
    expect(pool.list().some((e) => e.username === bot)).toBe(false);
    await expect(nextLease(source, pool)).rejects.toThrow(/exhausted/);
    // No goodbye through a bot the copy is answering on.
    expect(calls).not.toContain('sendMessage');
  });

  it('delete with ?recycleBot=1: the owner asked, so it is parked for the next agent as before', async () => {
    const { source, id, pool, bot } = await movedByFile('pool');
    expect((await source.f.inject({ method: 'DELETE', url: `/v1/agents/${id}?recycleBot=1`, headers: as() })).statusCode).toBe(200);
    expect(pool.availableCount(source.owner)).toBe(1);
    expect((await nextLease(source, pool)).accountId).toBe(bot);
  });

  it('archive: neither a pasted bot nor a pool bot is parked or freed', async () => {
    for (const kind of ['pasted', 'pool'] as const) {
      const { source, id, pool, calls, bot } = await movedByFile(kind);
      await archiveAgent({ ...deps(source), log: () => {} }, id);
      expect(source.store.getAgent(id)!.state).toBe('ARCHIVED');
      expect(pool.availableCount(source.owner), kind).toBe(0);
      expect(pool.list().some((e) => e.username === bot), kind).toBe(false);
      await expect(nextLease(source, pool)).rejects.toThrow(/exhausted/);
      expect(calls, kind).not.toContain('sendMessage');
    }
  });
});

import { tailscaleShim, SHIM_DNS } from './helpers/tailscaleShim.js';
import { until } from './helpers/until.js';
import { stubCapabilityProbe } from './helpers/capabilityContainer.js';
import { bindLiveSettings, readSetting, serviceEnvironment } from '../src/config/liveSettings.js';
import inject from 'light-my-request';
import { connect, Server, type Socket } from 'node:net';
import { channel } from 'node:diagnostics_channel';
import { EventEmitter, once } from 'node:events';
import { get as httpGet, type IncomingMessage } from 'node:http';
import { text } from 'node:stream/consumers';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { tmpdir, uptime } from 'node:os';
import { basename, dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import { afterEach, beforeEach, expect, it, onTestFinished, vi, type MockInstance } from 'vitest';
import type { StartDeps, StartedApp } from '../src/index.js';
import type { RuntimeProvider } from '../src/providers/provider.js';
import * as publicStartup from '../src/api/publicStartup.js';
import * as publicGate from '../src/api/publicAccess.js';
import * as proxy from '../src/api/proxyListener.js';
import * as security from '../src/orchestrator/accounts/security.js';
import * as auth from '../src/api/signIn/auth.js';
import * as intent from '../src/ops/publicIntent.js';
import * as routes from '../src/api/routes.js';
import { eventLabel } from '../src/orchestrator/health/eventLabels.js';
import * as databaseShutdown from '../src/api/databaseShutdown.js';
import * as offMark from '../src/ops/publicOffMark.js';
import * as publicSettings from '../src/ops/publicSettings.js';
import * as tailnet from '../src/ops/tailnet.js';
import * as moves from '../src/orchestrator/transfer/moves.js';
import { AppShutdown, currentShutdown, trackedWork } from '../src/util/appShutdown.js';
import { installAppShutdown } from '../src/api/appShutdown.js';
import * as embedder from '../src/embedder/embedder.js';
import * as snapshots from '../src/orchestrator/backups/agentSnapshots.js';
import { LOCAL_OWNER, internalHeaders } from '../src/api/principal.js';
import { opsToolsFingerprint } from '../src/ops/opsTools.js';
import * as ledger from '../src/orchestrator/usage/modelLedger.js';
import { seedRunningAgent } from './support/world.js';
import { nobodyAt } from './helpers/listenerProbe.js';
import { connectListener } from '../src/ops/tailnet.js';
import * as memory from '../src/orchestrator/memory/agentMemory.js';
import * as lifecycle from '../src/orchestrator/lifecycle/agentLifecycle.js';
import * as consoles from '../src/orchestrator/console/consoles.js';
import * as appReleases from '../src/orchestrator/apps/apps.js';
import { recordApplied } from '../src/orchestrator/provisioning/runtimeSpec.js';
import * as toolsRefresh from '../src/orchestrator/ops/opsToolsRefresh.js';
import * as agentApps from '../src/orchestrator/apps/appsAndSources.js';
import * as backupFiles from '../src/orchestrator/backups/backupFiles.js';
import * as operations from '../src/orchestrator/coordination/operations.js';
import * as hostProviders from '../src/orchestrator/machines/hostProviders.js';
import * as schema from '../src/store/schemaVersion.js';
import { createMachines } from '../src/orchestrator/machines/machines.js';
import * as bootFactories from '../src/api/bootFactories.js';
import { managerRefreshPhases } from '../src/api/bootManagement.js';
import { googleStartup } from '../src/orchestrator/google/connectionVault.js';
import { imageStartup } from '../src/orchestrator/machines/runtimeImages.js';
import { classStartup } from '../src/orchestrator/lifecycle/classChanges.js';
import * as phaseRunner from '../src/util/startPhases.js';
import * as recovery from '../src/orchestrator/lifecycle/bootRecovery.js';
import * as reconcile from '../src/orchestrator/lifecycle/reconcile.js';
import * as dockerHold from '../src/orchestrator/coordination/dockerHold.js';
import { LocalDockerProvider, resetVolumeWritersForTests, type VolumeEventSink } from '../src/providers/localDockerProvider.js';
import { DAEMON_KIND_FORMAT } from '../src/providers/daemonKind.js';
import { contextRecordPath } from '../src/providers/dockerContext.js';
import { imageIdNow } from '../src/providers/imageProbe.js';
import { pingRunner } from '../src/providers/resolveProvider.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import * as lock from '../src/store/instanceLock.js';
import * as folder from '../src/store/folderMark.js';
import * as rollback from '../src/store/rollbackMark.js';
import * as schemaCopy from '../src/store/schemaCopy.js';
import { SCHEMA_VERSION, SchemaTooNewError } from '../src/store/schemaVersion.js';
import { LocalSecretStore } from '../src/secrets/localSecretStore.js';
import { TelegramPoolProvisioner } from '../src/channels/telegramPool.js';
import { createSourceChanges } from '../src/orchestrator/sources/sourceChanges.js';
import { Store } from '../src/store/store.js';
import { busyWaiters, heldFor, markBusy } from '../src/orchestrator/coordination/busy.js';
import { testWorld } from './helpers/testWorld.js';
import { envMap, publicAccessFacts, publicAccessLines } from '../src/doctor.js';
import { PublicCleanupStore } from '../src/store/publicCleanupStore.js';
import * as envFile from '../src/config/envFile.js';
import { activeValues, syncEnvText } from '../src/config/envFile.js';
import { pathEntry } from './helpers/scriptEnv.js';

let start: typeof import('../src/index.js').start;
let prepareHttp: (app: FastifyInstance) => void;
// Deny the service one marker read even when the tests run as root.
const markFault = vi.hoisted(() => ({
  write: undefined as ((path: string) => void) | undefined,
  resolve: undefined as ((path: string) => void) | undefined,
  list: undefined as ((path: string) => void) | undefined,
  unlink: undefined as ((path: string) => void) | undefined,
}));
const intentReadFault = vi.hoisted(() => ({ path: '' }));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs,
    writeFileSync: (...args: Parameters<typeof fs.writeFileSync>) => {
      if (String(args[0]).includes('.public-off-unkept.')) markFault.write?.(String(args[0]));
      return fs.writeFileSync(...args);
    },
    realpathSync: (path: string) => { markFault.resolve?.(path); return fs.realpathSync(path); },
    readdirSync: (...args: Parameters<typeof fs.readdirSync>) => {
      markFault.list?.(String(args[0]));
      return fs.readdirSync(...args);
    },
    unlinkSync: (path: string) => {
      if (path.includes('.public-off-unkept.')) markFault.unlink?.(path);
      return fs.unlinkSync(path);
    },
    openSync: (...args: Parameters<typeof fs.openSync>) => {
    if (args[0] === intentReadFault.path) throw Object.assign(new Error('EACCES: fixture marker read denied'), { code: 'EACCES' });
    return fs.openSync(...args);
  } };
});

// Hold the start's tidy of the settings file once its copy is written, before that copy goes over the file (HB-1753).
const stagedCopy = vi.hoisted(() => ({ hold: undefined as undefined | ((copy: string) => Promise<void>) }));
vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>();
  return { ...fs, writeFile: async (...args: Parameters<typeof fs.writeFile>) => {
    await fs.writeFile(...args);
    if (stagedCopy.hold && typeof args[0] === 'string') await stagedCopy.hold(args[0]);
  } };
});

vi.mock('fastify', async (original) => {
  const actual = await original<typeof import('fastify')>();
  return { ...actual, default: (options: FastifyServerOptions) => {
    const app = actual.default({ ...options, logger: false });
    prepareHttp(app);
    return app;
  } };
});

let dir: string, dbPath: string, mark: string, deps: StartDeps, provider: MockProvider;
let running: StartedApp | undefined;
let signals: EventEmitter;
const warn = vi.fn();
const info = vi.fn();
const request = globalThis.fetch;
const registerDatabaseShutdown = databaseShutdown.registerDatabaseShutdown;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'hb-start-'));
  dbPath = join(dir, 'fixture.sqlite');
  mark = rollback.rollbackMarkPath(dbPath);
  signals = new EventEmitter();
  provider = new MockProvider();
  const env = {
    HOME: dir, PATH: pathEntry(dir), HATCHABOT_DB: dbPath, HATCHABOT_ENV_FILE: join(dir, 'service-settings'),
    HATCHABOT_SECRET_KEY: 'fixture passphrase', HATCHABOT_BIND: '127.0.0.1', HATCHABOT_AUTH: 'password',
    HATCHABOT_DOCKER_DESKTOP: '0', HATCHABOT_PUBLIC_ACCESS: '', HATCHABOT_BACKUP_DIR: join(dir, 'backups'),
  };
  // Only fixture settings can name an executable, socket, credential or install.
  for (const name of Object.keys(process.env)) {
    if (/^(HATCHABOT_|AGENTCLAW_|DOCKER_|XDG_)/.test(name)) vi.stubEnv(name, undefined);
  }
  // Services below the entry point still take their settings from the process.
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  deps = { env, dbPath, port: 0, createProviders: () => new Map([['local-docker', provider]]), signals };
  vi.spyOn(databaseShutdown, 'registerDatabaseShutdown').mockImplementation((owner, db) =>
    registerDatabaseShutdown(owner, db, async () => {}));
  vi.spyOn(proxy, 'openProxyListener').mockResolvedValue({ listening: true, port: 0, close: async () => {} });
  vi.spyOn(tailnet, 'repointServe').mockResolvedValue({ moved: [], left: [] });
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Fixture has no network transport'));
  vi.spyOn(intent, 'readPublicIntent');
  vi.spyOn(intent, 'clearPublicIntent').mockImplementation(() => {});
  vi.spyOn(tailnet, 'serveStatus').mockResolvedValue({ readable: false, handlers: [] });
  vi.spyOn(tailnet, 'funnelStatus').mockResolvedValue({ readable: true, entries: [] });
  vi.spyOn(tailnet, 'funnelStatusForStart').mockImplementation(() => tailnet.funnelStatus());
  vi.spyOn(tailnet, 'funnelOff').mockResolvedValue({ ok: true });
  vi.spyOn(tailnet, 'unsetEnvVar').mockResolvedValue({ ok: true });
  vi.spyOn(tailnet, 'tailnetInfo').mockResolvedValue({ installed: false });
  vi.spyOn(tailnet, 'writeEnvVar').mockResolvedValue({ ok: true });
  warn.mockClear();
  info.mockClear();
  // Ordering tests can observe the moment the listener would accept its first request.
  prepareHttp = (app) => { app.log.warn = warn; app.log.info = info; vi.spyOn(app, 'listen').mockImplementation(async () => ''); };
  ({ start } = await import('../src/index.js'));
});
afterEach(async () => {
  try { await running?.stop(); }
  finally {
    markFault.resolve = markFault.list = markFault.write = markFault.unlink = undefined;
    intentReadFault.path = '';
    stagedCopy.hold = undefined;
    running = undefined;
    // Spies first: one made on a faked timer (vi.spyOn(globalThis, 'setInterval')
    // under vi.useFakeTimers) puts that fake back when restored, and no later
    // test's interval would ever fire.
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('sweeps orphaned AI keys on startup even when another secret cleanup fails', async () => {
  const db = new Database(dbPath);
  const store = new Store(db);
  const key = LocalSecretStore.keyFromEnv(deps.env);
  const keys = new LocalSecretStore(db, key);
  const changes = createSourceChanges({ store, keys, pushModelList: vi.fn() });
  const source = { name: 'Fixture', vendor: 'openai', kind: 'api_key', model: 'm' } as const;
  const live = await changes.add(LOCAL_OWNER, source, 'in use');
  // Older sources can name a key whose suffix differs from the profile ID.
  db.prepare('UPDATE ai_profiles SET id = ? WHERE id = ?').run('restored', live.id);
  const removed = await changes.add(LOCAL_OWNER, source, 'removed');
  await keys.put('ai-profile/failed-legacy-add', 'unused');
  await keys.put('agent-env/failed-delete', 'unused');
  db.exec(`CREATE TRIGGER refuse_env BEFORE DELETE ON secrets WHEN OLD.ref = 'agent-env/failed-delete'
    BEGIN SELECT RAISE(ABORT, 'env cleanup failed'); END;
    CREATE TEMP TRIGGER refuse_ai BEFORE DELETE ON secrets WHEN OLD.ref GLOB 'ai-profile/*'
    BEGIN SELECT RAISE(ABORT, 'AI cleanup failed'); END`);
  expect(await changes.remove(removed)).toBe(true);
  expect(db.prepare('SELECT count(*) FROM secrets').pluck().get()).toBe(4);
  db.close();

  running = await start(deps);
  const reopened = new Database(dbPath);
  try {
    expect(reopened.prepare("SELECT ref FROM secrets WHERE ref GLOB 'ai-profile/*'").pluck().all()).toEqual([live.secretRef]);
    expect(reopened.prepare("SELECT 1 FROM secrets WHERE ref = 'agent-env/failed-delete'").pluck().get()).toBe(1);
    await expect(new LocalSecretStore(reopened, key).get(live.secretRef!)).resolves.toBe('in use');
    expect(warn).toHaveBeenCalledWith({ count: 2 }, 'deleted orphaned AI source keys');
  } finally { reopened.close(); }
});

it('a pool bot a failed retire left leased to a deleted agent is taken out of the pool with its token at the start where a copy or a move may answer on it, and any other is kept as it is and counted, never freed (HB-1767)', async () => {
  const db = new Database(dbPath);
  const store = new Store(db);
  const secrets = new LocalSecretStore(db, LocalSecretStore.keyFromEnv(deps.env));
  const pool = new TelegramPoolProvisioner(db, secrets);
  for (const [id, state] of [['tombstone', 'DELETED'], ['copied', 'DELETED'], ['moved', 'DELETED'], ['living', 'RUNNING']] as const) {
    store.insertAgent({ id, ownerId: LOCAL_OWNER, name: id, slug: id, state, aiProfileId: 'profile', hostId: 'host-local-default', persona: '',
      sharedMemory: false, webOnly: true, createdAt: 'now', updatedAt: 'now' } as never);
    await pool.addToPool(`${id}bot`, `made-up-token-${id}`, LOCAL_OWNER);
    db.prepare('UPDATE telegram_pool SET leased_to = ?, leased_at = ? WHERE username = ?').run(id, 'now', `${id}bot`);
  }
  // This living agent's old channel still names its bot. Two unfinished adds/swaps left
  // other leases with no channel. Startup returns both, with one count in the journal.
  const livingRef = pool.list().find((b) => b.username === 'livingbot')!.secretRef;
  store.insertChannel({ id: 'current', agentId: 'living', kind: 'telegram', accountId: 'LivingBot', secretRef: livingRef, deepLink: 'x', createdAt: 'now' });
  for (const bot of ['pantrybot', 'gardenbot']) {
    await pool.addToPool(bot, 'made-up-spare', LOCAL_OWNER);
    db.prepare("UPDATE telegram_pool SET leased_to = 'living', leased_at = 'now' WHERE username = ?").run(bot);
  }
  store.setAgentExportedAt('copied', '2026-12-01T08:00:00.000Z');
  db.prepare('UPDATE agents SET migrated_to = ? WHERE id = ?').run('Cabin (made up), 2026-12-01', 'moved');
  const retired = 'telegram/bot/gardenbot/abandoned';
  await secrets.put(retired, 'previous credential');
  db.close();

  const setup = prepareHttp;
  let availableAtListen: unknown;
  prepareHttp = app => {
    setup(app);
    vi.mocked(app.listen).mockImplementation(async () => {
      const reader = new Database(dbPath, { readonly: true });
      try { availableAtListen = reader.prepare('SELECT username FROM telegram_pool WHERE leased_to IS NULL ORDER BY username').pluck().all(); }
      finally { reader.close(); }
      return '';
    });
  };
  running = await start(deps);
  expect(availableAtListen).toEqual(['gardenbot', 'pantrybot']);
  const reopened = new Database(dbPath);
  try {
    expect(reopened.prepare('SELECT 1 FROM secrets WHERE ref = ?').get(retired)).toBeUndefined();
    expect(reopened.prepare('SELECT username, leased_to, desired_name FROM telegram_pool ORDER BY username').all()).toEqual([
      { username: 'gardenbot', leased_to: null, desired_name: TelegramPoolProvisioner.IDLE_NAME },
      { username: 'livingbot', leased_to: 'living', desired_name: null },
      { username: 'pantrybot', leased_to: null, desired_name: TelegramPoolProvisioner.IDLE_NAME },
      { username: 'tombstonebot', leased_to: 'tombstone', desired_name: null },
    ]);
    expect(reopened.prepare("SELECT ref FROM secrets WHERE ref LIKE 'telegram/bot/%' ORDER BY ref").pluck().all()).toEqual(['telegram/bot/gardenbot', 'telegram/bot/livingbot', 'telegram/bot/pantrybot', 'telegram/bot/tombstonebot']);
    expect(info).toHaveBeenCalledWith({ username: 'copiedbot', agentId: 'copied', outcome: 'retired' }, 'pool.deleted_lease_settled');
    expect(info).toHaveBeenCalledWith({ username: 'movedbot', agentId: 'moved', outcome: 'retired' }, 'pool.deleted_lease_settled');
    expect(info).toHaveBeenCalledWith({ count: 2 }, 'pool.unused_leases_returned');
    expect(warn).toHaveBeenCalledWith({ count: 1, some: [{ username: 'tombstonebot', agentId: 'tombstone' }] }, 'pool.deleted_leases_kept');
  } finally { reopened.close(); }
});

it('reports an AI key cleanup failure and retries on the next startup', async () => {
  const db = new Database(dbPath);
  new Store(db);
  const keys = new LocalSecretStore(db, LocalSecretStore.keyFromEnv(deps.env));
  await keys.put('ai-profile/unused', 'unused');
  db.exec(`CREATE TRIGGER refuse_ai BEFORE DELETE ON secrets WHEN OLD.ref GLOB 'ai-profile/*'
    BEGIN SELECT RAISE(ABORT, 'fixture cleanup failed'); END`);
  db.close();
  const error = vi.fn();
  const prepare = prepareHttp;
  prepareHttp = app => { prepare(app); app.log.error = error; };
  running = await start(deps);
  expect(error).toHaveBeenCalledWith({ err: expect.stringContaining('fixture cleanup failed') }, 'AI source key sweep failed');
  await running.stop();
  const repair = new Database(dbPath);
  repair.exec('DROP TRIGGER refuse_ai');
  repair.close();
  running = await start(deps);
  const reopened = new Database(dbPath);
  try { expect(reopened.prepare("SELECT ref FROM secrets WHERE ref GLOB 'ai-profile/*'").all()).toEqual([]); }
  finally { reopened.close(); }
});

it('drops live guest exceptions between two starts of the service', async () => {
  const key = 'HATCHABOT_PUBLIC_GUESTS_WITHOUT_SECOND_FACTOR';
  running = await start(deps);
  expect((await running.app.inject({ method: 'POST', url: '/v1/public-access/guests', payload: { on: true, confirm: true } })).statusCode).toBe(200);
  expect(running.publicAccess.config().guestsWithoutSecondFactor).toBe(true);
  await running.stop();
  vi.stubEnv(key, '0');
  running = await start(deps);
  expect(running.publicAccess.config().guestsWithoutSecondFactor).toBe(false);
});

it('a held guest write released after the replacement starts belongs to the stopped service', async () => {
  vi.stubEnv('HATCHABOT_PUBLIC_GUESTS_WITHOUT_SECOND_FACTOR', '0');
  vi.spyOn(databaseShutdown, 'registerDatabaseShutdown').mockImplementation((owner, db) => {
    Object.defineProperty(owner, 'deadlineMs', { value: 50 });
    registerDatabaseShutdown(owner, db, async () => {});
  });
  const entered = latch(), finish = latch();
  vi.mocked(tailnet.writeEnvVar).mockImplementationOnce(async () => {
    entered.release();
    await finish.wait;
    return { ok: true };
  });
  running = await start(deps);
  const old = running;
  const write = old.app.inject({ method: 'POST', url: '/v1/public-access/guests', payload: { on: true, confirm: true } }).then(res => res.statusCode, (err: NodeJS.ErrnoException) => err.code);
  try {
    await Promise.race([entered.wait, write.then(code => { throw new Error('Guest save answered early with ' + code); })]);
    await old.stop();
    running = await start(deps);
    expect(running.publicAccess.config().guestsWithoutSecondFactor).toBe(false);
  } finally { finish.release(); }
  expect(await write).toBe('ABORT_ERR');
  await vi.waitFor(() => expect(old.publicAccess.config().guestsWithoutSecondFactor).toBe(true));
  expect(running.publicAccess.config().guestsWithoutSecondFactor).toBe(false);
});

it('a failed SQLite close still permits restart and fences the old connection after the iterator returns', async () => {
  const registration = vi.mocked(databaseShutdown.registerDatabaseShutdown);
  running = await start(deps);
  const [owner, db] = registration.mock.calls[0]!;
  Object.defineProperty(owner, 'deadlineMs', { value: 30 });
  const finish = latch(), entered = latch();
  const late = owner.run(async () => {
    const rows = db.prepare('SELECT name FROM sqlite_schema').iterate();
    rows.next();
    entered.release();
    try { await finish.wait; } finally { rows.return?.(); }
    db.exec('CREATE TABLE late_write (value TEXT)');
  });
  try {
    await entered.wait;
    await running.stop();
    expect(db.open).toBe(true);
    running = await start(deps);
    finish.release();
    await expect(late).rejects.toMatchObject({ name: 'AbortError' });
    const replacement = registration.mock.calls[1]![1];
    expect(replacement.prepare("SELECT name FROM sqlite_schema WHERE name = 'late_write'").get()).toBeUndefined();
  } finally { finish.release(); await late.catch(() => {}); if (db.open) db.close(); }
});

it('a guest setting staged before the deadline cannot replace the settings file after restart', async () => {
  const settings = deps.env!.HATCHABOT_ENV_FILE!;
  const original = 'HATCHABOT_PUBLIC_GUESTS_WITHOUT_SECOND_FACTOR=0\n';
  writeFileSync(settings, original);
  vi.spyOn(envFile, 'syncEnvFile').mockResolvedValue({ changed: false });
  vi.mocked(tailnet.writeEnvVar).mockRestore();
  const save = vi.spyOn(tailnet, 'writeEnvVar');
  vi.spyOn(databaseShutdown, 'registerDatabaseShutdown').mockImplementation((owner, db) => {
    Object.defineProperty(owner, 'deadlineMs', { value: 50 });
    registerDatabaseShutdown(owner, db, async () => {});
  });
  running = await start(deps);
  const copy = holdTidyCopy(settings);
  const write = running.app.inject({ method: 'POST', url: '/v1/public-access/guests', payload: { on: true, confirm: true } })
    .then(res => res.statusCode, (err: NodeJS.ErrnoException) => err.code);
  try {
    await Promise.race([copy.held, write.then(result => { throw new Error('Guest save answered early with ' + result); })]);
    await running.stop();
    running = await start(deps);
  } finally { copy.release(); }
  expect(await write).toBe('ABORT_ERR');
  await expect(save.mock.results[0]!.value).rejects.toMatchObject({ name: 'AbortError' });
  expect(readFileSync(settings, 'utf8')).toBe(original);
  expect(copiesBeside(settings)).toEqual([]);
});

it('releases both signal listeners after every failed embedded start (HB-1870)', async () => {
  const hostListener = () => {};
  const signalNames = ['SIGTERM', 'SIGINT'] as const;
  for (const signal of signalNames) signals.on(signal, hostListener);
  const createProviders = () => { throw new Error('fixture provider failed'); };

  for (let attempt = 0; attempt < 3; attempt++) {
    await expect(start({ ...deps, createProviders })).rejects.toThrow('fixture provider failed');
    for (const signal of signalNames) expect(signals.listeners(signal)).toEqual([hostListener]);
  }
});

it('removes SIGTERM if registering SIGINT fails during embedded start (HB-1870)', async () => {
  const term = () => {}, interrupt = () => {};
  signals.on('SIGTERM', term);
  signals.on('SIGINT', interrupt);
  const register = signals.on.bind(signals);
  vi.spyOn(signals, 'on').mockImplementation((signal, listener) => {
    if (signal === 'SIGINT') {
      expect(signals.listeners('SIGTERM')).toHaveLength(2);
      throw new Error('fixture refused SIGINT');
    }
    return register(signal, listener);
  });

  await expect(start(deps)).rejects.toThrow('fixture refused SIGINT');
  expect(signals.listeners('SIGTERM')).toEqual([term]);
  expect(signals.listeners('SIGINT')).toEqual([interrupt]);
});

it('refuses the retired providers option before acquiring the install or contacting Docker', async () => {
  const acquire = vi.spyOn(lock, 'holdInstanceLock');
  const daemonCalls = join(dir, 'docker-calls');
  writeFileSync(join(dir, 'docker'), '#!/bin/sh\necho called >> "$HOME/docker-calls"\n', { mode: 0o700 });
  const legacy = { dbPath, providers: new Map([['local-docker', provider]]) };
  // @ts-expect-error Even an options variable carrying the retired map must be refused.
  const boot = start(legacy).then(app => { running = app; });
  await expect(boot).rejects.toThrow(/providers.*createProviders/);
  expect(acquire).not.toHaveBeenCalled();
  expect(existsSync(dbPath)).toBe(false);
  expect(existsSync(daemonCalls)).toBe(false);
});

async function checkPrivatePort({ app, publicAccess }: StartedApp) {
  const port = (app.server.address() as AddressInfo).port;
  const status = await app.inject('/v1/tailscale');
  expect(status.statusCode).toBe(200);
  expect(status.json().port).toBe(port);
  const probe = vi.fn(async () => false);
  publicAccess.setProbes({ funnelOnPrivatePort: probe });
  await publicAccess.evaluate();
  expect(probe).toHaveBeenCalledExactlyOnceWith(port);
}

function observePublicListener() {
  const sync = vi.fn(async () => ({ listening: true }));
  const register = publicGate.registerPublicAccess;
  vi.spyOn(publicGate, 'registerPublicAccess').mockImplementation((...args) => {
    const gate = register(...args);
    gate.syncListener = sync;
    return gate;
  });
  return sync;
}

// A target handed to Funnel: every private listener, and the public one Hatchabot's only while it holds it (HB-1862).
const recordedPortCleanup = {
  bindings: expect.any(Object), privatePorts: expect.arrayContaining([8091, 8093, 8094]), servePort: expect.any(Number), handedToFunnel: true, probe: expect.any(Function),
};
// The same for a target Hatchabot has no evidence it handed to Funnel (today's, with access off and the note
// naming another): a / forward there to a program that answers is that program's (HB-1862 review 1, #2).
const unhandedCleanup = { ...recordedPortCleanup, handedToFunnel: false };
// A target verified gone: only what lands on its public listener, which this process does not hold.
const verifiedCleanup = { onlyTargeting: true, bindings: [expect.objectContaining({ unconfirmed: true })], probe: expect.any(Function) };

it.each([
  ['GET', '/v1/public-access', 200],
  ['POST', '/v1/public-access/on', 400],
  ['POST', '/v1/public-access/off', 200],
  ['POST', '/v1/public-access/guests', 400],
  ['POST', '/v1/public-access/invited-only', 200],
  ['GET', '/v1/public-access/qr.svg', 409],
] as const)('finishes rollback before the first private %s %s can use the public switch', async (method, url, expected) => {
  vi.stubEnv('HATCHABOT_PUBLIC_ACCESS', 'funnel');
  writeFileSync(deps.env!.HATCHABOT_ENV_FILE!, '');
  vi.stubEnv('HATCHABOT_PUBLIC_PORT', '38123');
  vi.mocked(intent.readPublicIntent).mockReturnValue({ port: 38123, funnelPort: 8443 });
  vi.mocked(intent.clearPublicIntent).mockImplementation(() => {
    vi.mocked(intent.readPublicIntent).mockReturnValue(undefined);
  });
  const rollingBack = latch(), finishRollback = latch();
  let accessAtRemoval: string | undefined = 'pending';
  vi.mocked(tailnet.funnelOff).mockImplementation(async () => {
    accessAtRemoval = readSetting('HATCHABOT_PUBLIC_ACCESS');
    rollingBack.release();
    await finishRollback.wait;
    return { ok: true };
  });
  const sync = observePublicListener();
  const arrived = latch(), answered = vi.fn();
  let app!: FastifyInstance, firstRequest: Promise<void> | undefined, readsAtBind: number | undefined;
  prepareHttp = server => {
    app = server;
    app.addHook('preHandler', async req => { if (req.routeOptions.url === url) arrived.release(); });
    vi.spyOn(app, 'listen').mockImplementation(async () => {
      // Exercise the route-level interlock with an internal Fastify request during bind.
      firstRequest = app.inject({ method, url, payload: method === 'POST' ? { on: true } : undefined })
        .then(res => { answered(res.statusCode); });
      await arrived.wait;
      readsAtBind = vi.mocked(intent.readPublicIntent).mock.calls.length;
      return '';
    });
  };
  const boot = start(deps);
  try {
    await Promise.race([rollingBack.wait, boot.then(() => { throw new Error('Startup finished before rollback'); })]);
    expect(readsAtBind, 'marker reads before the private bind succeeded').toBe(0);
    expect(answered).not.toHaveBeenCalled();
    expect(tailnet.funnelOff).toHaveBeenCalledExactlyOnceWith(38123, 8443, recordedPortCleanup);
    expect(accessAtRemoval).toBeUndefined();
    expect(sync).not.toHaveBeenCalled();
  } finally {
    finishRollback.release();
    running = await boot;
    await firstRequest;
  }
  expect(answered).toHaveBeenCalledExactlyOnceWith(expected);
  const undos = url === '/v1/public-access/off' ? 2 : 1;
  expect(tailnet.funnelOff).toHaveBeenCalledTimes(undos);
  expect(intent.clearPublicIntent).toHaveBeenCalledTimes(undos);
  expect(running.publicAccess.config().on).toBe(false);
  expect(sync).not.toHaveBeenCalled();
});

it('retires HTTP, upgrades and idle connections on every localhost binding during rollback', async () => {
  deps.env!.HATCHABOT_BIND = 'localhost';
  const saved = { port: 38123, funnelPort: 443 };
  const settings = deps.env!.HATCHABOT_ENV_FILE!;
  writeFileSync(settings, '');
  intent.writePublicIntent(saved, settings);
  const removing = latch(), finish = latch();
  vi.mocked(tailnet.funnelOff).mockImplementation(async () => {
    removing.release();
    await finish.wait;
    return { ok: true };
  });
  let app!: FastifyInstance;
  const handled = vi.fn(), upgraded = vi.fn();
  prepareHttp = server => {
    app = server;
    app.get('/ordinary', async () => { handled(); return 'ready'; });
    app.server.on('upgrade', upgraded);
  };
  const boot = start(deps);
  const clients: Socket[] = [];
  try {
    await Promise.race([removing.wait, boot.then(() => { throw new Error('Rollback did not pause'); })]);
    const bindings = app.addresses();
    expect(bindings.map(a => a.address)).toContain('127.0.0.1');
    async function client({ address: host, port }: AddressInfo) {
      // Wait for the server's accept, including on the secondary binding.
      const accepted = latch();
      const connections = channel('net.server.socket');
      const saw = (event: unknown) => {
        const { socket } = event as { socket: Socket };
        if (socket.localPort === port && socket.localAddress === host) accepted.release();
      };
      connections.subscribe(saw);
      try {
        const socket = connect(port, host);
        clients.push(socket);
        await Promise.all([accepted.wait, once(socket, 'connect')]);
        return socket;
      } finally { connections.unsubscribe(saw); }
    }
    async function getOrdinary(socket: Socket) {
      const response = await new Promise<IncomingMessage>((resolve, reject) => {
        httpGet({ path: '/ordinary', createConnection: () => socket }, resolve).once('error', reject);
      });
      return { status: response.statusCode, body: await text(response) };
    }
    const connections = [];
    for (const binding of bindings) {
      const http = await client(binding), upgrade = await client(binding), idle = await client(binding);
      const response = getOrdinary(http), rawUpgrade = text(upgrade);
      upgrade.write('GET /ordinary HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
      connections.push({ response, rawUpgrade, idle });
    }
    expect(handled).not.toHaveBeenCalled();
    expect(upgraded).not.toHaveBeenCalled();
    finish.release();
    running = await boot;
    for (const { response, rawUpgrade, idle } of connections) {
      expect(await response).toEqual({ status: 503, body: 'starting' });
      expect(await rawUpgrade).toMatch(/^HTTP\/1\.1 503[^\r]*\r\n[\s\S]*\r\n\r\nstarting$/);
      expect(await getOrdinary(idle)).toEqual({ status: 503, body: 'starting' });
    }
    expect(handled).not.toHaveBeenCalled();
    expect(upgraded).not.toHaveBeenCalled();
    for (const { address, family, port } of bindings) {
      const host = family === 'IPv6' ? `[${address}]` : address;
      expect(await (await request(`http://${host}:${port}/ordinary`)).text()).toBe('ready');
    }
  } finally {
    finish.release();
    for (const socket of clients) socket.destroy();
    running = await boot;
  }
});

it('no note allows ordinary private connections during the leftover check', async () => {
  vi.stubEnv('HATCHABOT_TAILSCALE_BIN', join(dir, 'fixture-tailscale'));
  const entered = latch(), finish = latch();
  vi.mocked(tailnet.funnelStatus).mockImplementation(async () => {
    entered.release();
    await finish.wait;
    return { readable: true, entries: [] };
  });
  let app!: FastifyInstance;
  prepareHttp = server => { app = server; vi.spyOn(app, 'listen').mockImplementation(async () => ''); };
  const boot = start(deps);
  await entered.wait;
  try {
    await app.ready();
    const answer = inject((req, res) => app.server.emit('request', req, res), { url: '/v1/config' });
    expect(await Promise.race([answer.then(r => r.statusCode), new Promise(resolve => setImmediate(() => resolve('held')))])).toBe(200);
  } finally {
    finish.release();
    running = await boot;
  }
});

it('leaves the running install’s Funnel entry alone when the private port is in use', async () => {
  // Enable the leftover probe against a stand-in whose public port matches this install's default.
  vi.stubEnv('HATCHABOT_TAILSCALE_BIN', join(dir, 'fixture-tailscale'));
  vi.mocked(tailnet.funnelStatus).mockResolvedValue({ readable: true, entries: [
    { hostPort: 'fixture.example:8443', port: 8443, targets: ['http://127.0.0.1:8092'] },
  ] });
  const inUse = Object.assign(new Error('fixture private port in use'), { code: 'EADDRINUSE' });
  prepareHttp = app => { vi.spyOn(app, 'listen').mockRejectedValue(inUse); };
  await expect(start({ ...deps, port: 8080 })).rejects.toBe(inUse);
  expect(tailnet.funnelOff).not.toHaveBeenCalled();
  expect(tailnet.funnelStatus).not.toHaveBeenCalled();
});

it('keeps public access closed and serves the private address if startup rollback throws', async () => {
  vi.stubEnv('HATCHABOT_PUBLIC_ACCESS', 'funnel');
  vi.mocked(intent.readPublicIntent).mockReturnValue({ port: 38123, funnelPort: 8443 });
  vi.mocked(tailnet.funnelOff).mockRejectedValue(new Error('fixture rollback failed'));
  const sync = observePublicListener();
  running = await start(deps);
  expect((await running.app.inject('/v1/config')).statusCode).toBe(200);
  expect(intent.clearPublicIntent).not.toHaveBeenCalled();
  expect(sync).not.toHaveBeenCalled();
});

it('serves private requests and keeps the public listener closed when the pending switch read is denied', async () => {
  vi.stubEnv('HATCHABOT_PUBLIC_ACCESS', 'funnel');
  intentReadFault.path = intent.publicIntentPath();
  writeFileSync(intentReadFault.path, JSON.stringify({ port: 38123, funnelPort: 8443 }));
  const sync = observePublicListener();
  running = await start(deps);
  expect((await running.app.inject('/v1/config')).statusCode).toBe(200);
  const notices = await running.app.inject('/v1/security/notices');
  expect(notices.json().notices).toContainEqual(expect.objectContaining({ kind: 'public.recover_failed', text: expect.stringMatching(/EACCES.*reach off/) }));
  expect(notices.body).not.toContain(intentReadFault.path);
  const status = await running.app.inject('/v1/public-access');
  expect(status.json()).toMatchObject({ serving: false, listening: false, recovered: { warning: expect.stringMatching(/permissions.*reach off/i) } });
  expect(status.body).not.toContain(intentReadFault.path);
  const on = await running.app.inject({ method: 'POST', url: '/v1/public-access/on', payload: { confirm: true } });
  expect(on.statusCode).toBe(409);
  expect(on.json().error).toMatch(/Read switch note \(EACCES\)/);
  const off = await running.app.inject({ method: 'POST', url: '/v1/public-access/off' });
  expect(off.json()).toMatchObject({ warning: expect.stringMatching(/permissions.*reach off/i) });
  expect(tailnet.funnelOff).toHaveBeenCalledWith(8092, 8443, recordedPortCleanup);
  expect(running.publicAccess.config().on).toBe(false);
  expect(intent.clearPublicIntent).not.toHaveBeenCalled();
  expect(sync).not.toHaveBeenCalled();
});

it('Off keeps an unreadable note, then status removes both recorded and current targets', async () => {
  const settings = deps.env!.HATCHABOT_ENV_FILE!;
  writeFileSync(settings, 'AGENTCLAW_PUBLIC_ACCESS=funnel\nAGENTCLAW_PUBLIC_ACCESS_URL=https://house.example\n');
  const saved = { port: 38123, funnelPort: 443 };
  intent.writePublicIntent(saved, settings);
  vi.mocked(intent.clearPublicIntent).mockRestore();
  vi.mocked(tailnet.unsetEnvVar).mockRestore();
  intentReadFault.path = intent.publicIntentPath();
  running = await start(deps);
  const off = await running.app.inject({ method: 'POST', url: '/v1/public-access/off' });
  expect(off.json().warning).toMatch(/permissions.*reach off/i);
  expect(readFileSync(settings, 'utf8')).not.toMatch(/^AGENTCLAW_PUBLIC_ACCESS/m);
  expect(existsSync(intentReadFault.path)).toBe(true);
  expect(tailnet.funnelOff).toHaveBeenCalledWith(8092, 8443, recordedPortCleanup);
  vi.mocked(tailnet.funnelOff).mockClear();
  intentReadFault.path = '';
  expect((await running.app.inject('/v1/public-access')).json().recovered).toEqual({ rolledBack: true });
  // Today's target was verified gone by Off, and the store says so: this time only what lands on the listener goes (HB-1707).
  expect(vi.mocked(tailnet.funnelOff).mock.calls).toEqual([[38123, 443, recordedPortCleanup], [8092, 8443, verifiedCleanup]]);
  expect(existsSync(intent.publicIntentPath())).toBe(false);
});

it.each([true, false])('remembers a failed target across a second port change and restart (old target removed: %s)', async oldRemoved => {
  const settings = deps.env!.HATCHABOT_ENV_FILE!;
  writeFileSync(settings, '');
  vi.mocked(intent.clearPublicIntent).mockRestore();
  vi.spyOn(publicSettings, 'verifyPublicSettingsOff').mockResolvedValue();
  intent.writePublicIntent({ port: 38001, funnelPort: 443 }, settings);
  vi.stubEnv('HATCHABOT_PUBLIC_PORT', '38002');
  const journal: Array<intent.PublicIntent | undefined> = [];
  const remove = vi.mocked(tailnet.funnelOff).mockImplementation(async port => {
    journal.push(intent.readPublicIntent(settings));
    return { ok: oldRemoved && port === 38001 };
  });
  running = await start(deps);
  expect(remove.mock.calls).toEqual([[38001, 443, recordedPortCleanup], [38002, 8443, unhandedCleanup]]);
  expect(journal[0]).toMatchObject({ port: 38001, funnelPort: 443, additionalTargets: [{ port: 38002, funnelPort: 8443 }] });
  // The note keeps every target, the old one marked once verified gone (HB-1722 review 2), as the record does.
  expect(intent.readPublicIntent(settings)).toEqual(oldRemoved
    ? { port: 38001, funnelPort: 443, verified: true, additionalTargets: [{ port: 38002, funnelPort: 8443 }], at: expect.any(String) }
    : { ...journal[0]!, at: expect.any(String) });
  await running.stop();
  running = undefined;
  vi.stubEnv('HATCHABOT_PUBLIC_PORT', '38003');
  vi.stubEnv('HATCHABOT_PUBLIC_FUNNEL_PORT', '10000');
  remove.mockClear().mockResolvedValue({ ok: true });
  running = await start(deps);
  // Verified gone: only what lands on its listener there goes.
  expect(remove.mock.calls).toEqual([oldRemoved ? [38001, 443, verifiedCleanup] : [38001, 443, recordedPortCleanup], [38002, 8443, unhandedCleanup], [38003, 10000, unhandedCleanup]]);
  expect(intent.readPublicIntent(settings)).toBeUndefined();
});

it.each([
  ['startup', 38123, 8443], ['Off', 38123, 8443],
  ['startup', 8092, 443], ['Off', 8092, 443],
] as const)('%s cleans a single changed port (%i, %i)', async (when, port, funnelPort) => {
  const settings = deps.env!.HATCHABOT_ENV_FILE!;
  writeFileSync(settings, '');
  vi.mocked(intent.clearPublicIntent).mockRestore();
  vi.spyOn(publicSettings, 'verifyPublicSettingsOff').mockResolvedValue();
  if (when === 'startup') intent.writePublicIntent({ port, funnelPort }, settings);
  running = await start(deps);
  if (when === 'Off') {
    intent.writePublicIntent({ port, funnelPort }, settings);
    expect((await running.app.inject({ method: 'POST', url: '/v1/public-access/off' })).statusCode).toBe(200);
  }
  expect(vi.mocked(tailnet.funnelOff).mock.calls).toEqual([[port, funnelPort, recordedPortCleanup], [8092, 8443, unhandedCleanup]]);
});

it('Off clears current and legacy settings even when the note cannot be read', async () => {
  const settings = deps.env!.HATCHABOT_ENV_FILE!;
  const names = ['AGENTCLAW_PUBLIC_ACCESS', 'AGENTCLAW_PUBLIC_ACCESS_URL', 'HATCHABOT_PUBLIC_ACCESS', 'HATCHABOT_PUBLIC_ACCESS_URL'];
  const rows = names.map(name => {
    const value = name.endsWith('_URL') ? 'https://house.example' : 'funnel';
    vi.stubEnv(name, value);
    return `${name}=${value}`;
  });
  writeFileSync(settings, rows.join('\n'));
  vi.mocked(tailnet.unsetEnvVar).mockRestore();
  const verify = publicSettings.verifyPublicSettingsOff;
  let liveAtVerification: Array<string | undefined> = [];
  vi.spyOn(publicSettings, 'verifyPublicSettingsOff').mockImplementation(path => {
    liveAtVerification = names.map(name => readSetting(name));
    return verify(path);
  });
  intentReadFault.path = intent.publicIntentPath();
  writeFileSync(intentReadFault.path, 'unreadable during this test');
  running = await start(deps);
  const off = await running.app.inject({ method: 'POST', url: '/v1/public-access/off' });
  expect(off.statusCode).toBe(409);
  const saved = readFileSync(settings, 'utf8');
  expect(liveAtVerification).toEqual(names.map(() => undefined));
  for (const name of names) {
    expect(saved.split('\n').some(line => line.startsWith(name + '='))).toBe(false);
  }
  expect(intent.clearPublicIntent).not.toHaveBeenCalled();
});
it.each(['missed setting', 'write failure'])('Off reports incomplete cleanup after a %s', async kind => {
  const settings = deps.env!.HATCHABOT_ENV_FILE!;
  writeFileSync(settings, kind === 'missed setting' ? 'PORT=8080\rAGENTCLAW_PUBLIC_ACCESS="funnel"\r' : '');
  running = await start(deps);
  if (kind === 'write failure') vi.mocked(tailnet.unsetEnvVar).mockResolvedValue({ ok: false, error: settings });
  const off = await running.app.inject({ method: 'POST', url: '/v1/public-access/off' });
  expect(off.statusCode).toBe(409);
  expect(off.json().warning).toMatch(kind === 'write failure' ? /Clear public settings \(EIO\)/ : /Verify public settings \(EBUSY\)/);
  expect(off.body).not.toContain(settings);
  expect(existsSync(intent.publicIntentPath())).toBe(true);
});

/** The Funnel targets a fake Tailscale still publishes, as `port:funnelPort`; removing one in `failing` fails. */
function fakeFunnel(published: Set<string>, failing: Set<string>) {
  return vi.mocked(tailnet.funnelOff).mockImplementation(async (port, funnelPort) => {
    const key = `${port}:${funnelPort}`;
    if (failing.has(key)) return { ok: false, command: 'hatchabot reach off' };
    published.delete(key);
    return { ok: true };
  });
}
/**
 * One forward per HTTPS port. A recorded port may also have a forward to a private listener.
 */
function funnelEntries(published: Map<number, number>, failing: Set<string>) {
  return vi.mocked(tailnet.funnelOff).mockImplementation(async (port, funnelPort, opts) => {
    if (failing.has(`${port}:${funnelPort}`)) return { ok: false, command: 'hatchabot reach off' };
    // An entry Tailscale refuses to turn off stays, whichever removal reaches it.
    for (const [https, to] of [...published]) if ((to === port || (https === funnelPort && opts?.privatePorts?.includes(to))) && !failing.has(`${to}:${https}`)) published.delete(https);
    return { ok: true };
  });
}
/** What the store beside the data holds of a cleanup (HB-1707), read from a connection of its own. */
function heldCleanup(): unknown {
  const db = new Database(dbPath, { readonly: true });
  try { return (db.prepare('SELECT targets FROM public_cleanup').pluck().get() as string | undefined) ?? null; }
  finally { db.close(); }
}

it('keeps a target Off could not add to an unreadable note through two port changes and a restart (HB-1707)', async () => {
  const settings = deps.env!.HATCHABOT_ENV_FILE!;
  writeFileSync(settings, '');
  vi.mocked(intent.clearPublicIntent).mockRestore();
  vi.spyOn(publicSettings, 'verifyPublicSettingsOff').mockResolvedValue();
  intent.writePublicIntent({ port: 38001, funnelPort: 443 }, settings);
  const published = new Set(['38001:443', '38002:8443']), failing = new Set(['38002:8443']);
  const remove = fakeFunnel(published, failing);
  const ports = (port: string, funnelPort: string) => { vi.stubEnv('HATCHABOT_PUBLIC_PORT', port); vi.stubEnv('HATCHABOT_PUBLIC_FUNNEL_PORT', funnelPort); };
  intentReadFault.path = intent.publicIntentPath(settings);
  ports('38002', '8443');
  running = await start(deps);
  const off = await running.app.inject({ method: 'POST', url: '/v1/public-access/off' });
  expect(off.statusCode).toBe(409);
  expect(off.json().warning).toMatch(/Read switch note \(EACCES\)/);
  expect(remove.mock.calls).toEqual([[38002, 8443, recordedPortCleanup]]);
  expect(JSON.parse(heldCleanup() as string)).toEqual([{ port: 38002, funnelPort: 8443 }]);
  // Two more port changes while the note stays unreadable, then it is repaired.
  await running.stop();
  ports('38003', '10000');
  running = await start(deps);
  await running.stop();
  running = undefined;
  ports('38004', '443');
  intentReadFault.path = '';
  failing.clear();
  remove.mockClear();
  running = await start(deps);
  expect(remove.mock.calls).toEqual([[38001, 443, recordedPortCleanup], [38002, 8443, recordedPortCleanup], [38004, 443, unhandedCleanup]]);
  expect([...published]).toEqual([]);
  expect(intent.readPublicIntent(settings)).toBeUndefined();
  expect(heldCleanup()).toBeNull();
});

// Root writes in a read-only folder anyway: the fault this needs is not there.
it.skipIf(process.getuid?.() === 0).each([true, false])('an Off the settings folder could not keep holds the public listener closed across restarts (Funnel removal fails too: %s)', async funnelFails => {
  const folder = join(dir, 'settings');
  mkdirSync(folder);
  const settings = join(folder, 'service-settings');
  const saved = { HATCHABOT_PUBLIC_ACCESS: 'funnel', HATCHABOT_PUBLIC_ACCESS_URL: 'https://house.example:8443' };
  writeFileSync(settings, Object.entries(saved).map(([k, v]) => `${k}=${v}\n`).join(''));
  // Each start reads what the settings file says, as the service manager would load it.
  Object.assign(deps.env!, saved, { HATCHABOT_ENV_FILE: settings });
  for (const [k, v] of Object.entries({ ...saved, HATCHABOT_ENV_FILE: settings })) vi.stubEnv(k, v);
  vi.mocked(tailnet.unsetEnvVar).mockRestore();
  vi.mocked(intent.clearPublicIntent).mockRestore();
  // What the store holds as each setting is cleared: the journal comes first (HB-1702's order).
  const atClear: unknown[] = [];
  const unset = tailnet.unsetEnvVar;
  vi.spyOn(tailnet, 'unsetEnvVar').mockImplementation(async (...args) => { atClear.push(heldCleanup()); return unset(...args); });
  // Hatchabot's own forward: 8443 → the public listener.
  const published = new Map([[8443, 8092]]);
  const remove = funnelEntries(published, new Set(funnelFails ? ['8092:8443'] : []));
  // Once verified gone, a target is removed only where it lands on the listener (review 2).
  const retried = funnelFails ? [8092, 8443, recordedPortCleanup] : [8092, 8443, verifiedCleanup];
  const enable = vi.spyOn(tailnet, 'funnelOn');
  const register = publicGate.registerPublicAccess;
  const opens = vi.fn();
  vi.spyOn(publicGate, 'registerPublicAccess').mockImplementation((...args) => {
    const gate = register(...args), open = gate.syncListener;
    gate.syncListener = async () => { opens(); return open(0); };
    return gate;
  });
  running = await start(deps);
  expect(opens).toHaveBeenCalledTimes(1);
  expect(running.publicAccess.status().listening).toBe(true);
  chmodSync(folder, 0o555);
  try {
    atClear.length = 0;
    const off = await running.app.inject({ method: 'POST', url: '/v1/public-access/off' });
    expect(off.statusCode).toBe(409);
    expect(off.json().warning).toMatch(/Clear public settings \(EACCES\)/);
    expect(off.json().warning).not.toMatch(/Nothing could keep/);
    expect(atClear[0]).toBe(JSON.stringify([{ port: 8092, funnelPort: 8443 }]));
    expect(existsSync(intent.publicIntentPath(settings))).toBe(false);
    expect(running.publicAccess.status().listening).toBe(false);
    expect(heldCleanup()).toBe(JSON.stringify([{ port: 8092, funnelPort: 8443, ...(funnelFails ? {} : { verified: true }) }]));
    expect([...published]).toEqual(funnelFails ? [[8443, 8092]] : []);
    // Meanwhile another service is published on that HTTPS port, and a forward to the public listener appears on another.
    if (!funnelFails) { published.set(8443, 3000); published.set(10000, 8092); }
    await running.stop();
    running = undefined;
    remove.mockClear();
    running = await start(deps);
    // The saved setting still says funnel, and the start keeps the listener closed: it tried the cleanup again.
    expect(opens).toHaveBeenCalledTimes(1);
    expect(running.publicAccess.status()).toMatchObject({ listening: false, serving: false });
    expect(remove.mock.calls).toEqual([retried]);
    expect(enable).not.toHaveBeenCalled();
    expect([...published]).toEqual(funnelFails ? [[8443, 8092]] : [[8443, 3000]]);
    // A look at Settings tries again, the same way.
    remove.mockClear();
    if (!funnelFails) published.set(443, 8092);
    expect((await running.app.inject('/v1/public-access')).json().recovered).toMatchObject({ warning: expect.stringMatching(/Clear public settings \(EACCES\)/) });
    expect(remove.mock.calls).toEqual([retried]);
    expect([...published]).toEqual(funnelFails ? [[8443, 8092]] : [[8443, 3000]]);
    const notices = await running.app.inject('/v1/security/notices');
    expect(notices.json().notices).toContainEqual(expect.objectContaining({ kind: 'public.recover_failed', text: expect.stringMatching(/Clear public settings \(EACCES\).*reach off/) }));
    const on = await running.app.inject({ method: 'POST', url: '/v1/public-access/on', payload: { confirm: true } });
    expect(on.statusCode).toBe(409);
    expect(on.json().error).toBe('Public cleanup is incomplete. Run hatchabot reach off.');
    expect(enable).not.toHaveBeenCalled();
    const facts = await publicAccessFacts(saved, dbPath, 8080, { autoUpgrade: async () => ({ ok: true }), funnel: async () => ({ readable: false, entries: [] }), envPath: settings });
    // Said by the fact: Off has not finished. Its cause is in Off's answer and the notice.
    const held = publicAccessLines(facts).find(line => /^Turning public access off has not finished/.test(line.text));
    expect(held).toMatchObject({ level: 'fail', text: expect.not.stringMatching(/settings/), fix: expect.stringMatching(/^Run hatchabot reach off.*If the settings file is missing, create an empty one first\.$/) });
    expect(publicAccessLines(facts).some(line => /Public access is ON/.test(line.text))).toBe(false);
  } finally { chmodSync(folder, 0o755); }
  // Once the folder can be written, the next start finishes it.
  await running.stop();
  running = undefined;
  remove.mockImplementation(async () => ({ ok: true }));
  running = await start(deps);
  expect(opens).toHaveBeenCalledTimes(1);
  expect(running.publicAccess.status().listening).toBe(false);
  expect(readFileSync(settings, 'utf8')).not.toMatch(/^HATCHABOT_PUBLIC_ACCESS/m);
  expect(heldCleanup()).toBeNull();
  expect(existsSync(intent.publicIntentPath(settings))).toBe(false);
});

it('a cleanup record that cannot be read holds the start, keeps the public listener closed, and is refused by On and Off (HB-1707)', async () => {
  const settings = deps.env!.HATCHABOT_ENV_FILE!;
  writeFileSync(settings, '');
  // A first start makes the table; the record is then one this release cannot read (damaged, or from a release with other ports).
  running = await start(deps);
  await running.stop();
  running = undefined;
  const db = new Database(dbPath);
  try { db.prepare('INSERT INTO public_cleanup (id, targets, at) VALUES (1, ?, ?)').run(JSON.stringify([{ port: 8092, funnelPort: 8080 }]), '2026-12-01T00:00:00.000Z'); }
  finally { db.close(); }
  const saved = { HATCHABOT_PUBLIC_ACCESS: 'funnel', HATCHABOT_PUBLIC_ACCESS_URL: 'https://house.example:8443' };
  writeFileSync(settings, Object.entries(saved).map(([k, v]) => `${k}=${v}\n`).join(''));
  Object.assign(deps.env!, saved);
  for (const [k, v] of Object.entries(saved)) vi.stubEnv(k, v);
  const register = publicGate.registerPublicAccess;
  const opens = vi.fn(), paused = latch(), resume = latch();
  vi.spyOn(publicGate, 'registerPublicAccess').mockImplementation((...args) => {
    const gate = register(...args), open = gate.syncListener, stop = gate.stopListener;
    gate.syncListener = async () => { opens(); return open(0); };
    // Recovery's first step that waits: held there while a private connection arrives.
    let first = true;
    gate.stopListener = async (...a: Parameters<typeof stop>) => { if (first) { first = false; paused.release(); await resume.wait; } return stop(...a); };
    return gate;
  });
  let app!: FastifyInstance;
  const handled = vi.fn();
  prepareHttp = server => { app = server; app.get('/ordinary', async () => { handled(); return 'ready'; }); };
  const boot = start(deps);
  const clients: Socket[] = [];
  try {
    await Promise.race([paused.wait, boot.then(() => { throw new Error('Recovery did not pause'); })]);
    const { address, port } = app.addresses()[0]!;
    const accepted = once(app.server, 'connection');
    const socket = connect(port, address);
    clients.push(socket);
    await Promise.all([accepted, once(socket, 'connect')]);
    const response = new Promise<IncomingMessage>((resolve, reject) => {
      httpGet({ path: '/ordinary', createConnection: () => socket }, resolve).once('error', reject);
    }).then(async r => ({ status: r.statusCode, body: await text(r) }));
    resume.release();
    running = await boot;
    expect(await response).toEqual({ status: 503, body: 'starting' });
    expect(handled).not.toHaveBeenCalled();
    expect(await (await request(`http://${address}:${port}/ordinary`)).text()).toBe('ready');
  } finally {
    resume.release();
    for (const socket of clients) socket.destroy();
    running = await boot;
  }
  expect(opens).not.toHaveBeenCalled();
  expect(running.publicAccess.status()).toMatchObject({ listening: false, serving: false });
  const notices = await running.app.inject('/v1/security/notices');
  expect(notices.json().notices).toContainEqual(expect.objectContaining({ kind: 'public.recover_failed', text: expect.stringMatching(/Read cleanup record \(EINVAL\)/) }));
  const facts = await publicAccessFacts(saved, dbPath, 8080, { autoUpgrade: async () => ({ ok: true }), funnel: async () => ({ readable: false, entries: [] }), envPath: settings });
  const lines = publicAccessLines(facts);
  expect(lines).toContainEqual(expect.objectContaining({ level: 'fail', text: expect.stringMatching(/record in the database cannot be read/), fix: expect.stringMatching(/tailscale funnel status.*DELETE FROM public_cleanup/) }));
  expect(lines.some(line => /Public access is ON/.test(line.text))).toBe(false);
  const on = await running.app.inject({ method: 'POST', url: '/v1/public-access/on', payload: { confirm: true } });
  expect(on.statusCode).toBe(409);
  expect(on.json().error).toMatch(/^Public cleanup is incomplete\. Read cleanup record \(EINVAL\)\./);
  const off = await running.app.inject({ method: 'POST', url: '/v1/public-access/off' });
  expect(off.statusCode).toBe(409);
  expect(off.json().warning).toMatch(/Read cleanup record \(EINVAL\)/);
  expect(opens).not.toHaveBeenCalled();
});

it('an Off that neither the note nor the store could keep says its mark keeps a restart off (HB-1707)', async () => {
  const settings = deps.env!.HATCHABOT_ENV_FILE!;
  // Saved on, as the readback finds it: with nothing saved, a failed write leaves nothing a restart could reopen (HB-1722 review 1).
  writeFileSync(settings, 'HATCHABOT_PUBLIC_ACCESS=funnel\n');
  running = await start(deps);
  // A full disk: the note, the store and the settings all refuse.
  const full = () => { throw Object.assign(new Error('fixture disk full'), { code: 'ENOSPC' }); };
  vi.spyOn(intent, 'writePublicIntent').mockImplementation(full);
  vi.spyOn(PublicCleanupStore.prototype, 'keepPublicCleanup').mockImplementation(full);
  vi.mocked(tailnet.unsetEnvVar).mockResolvedValue({ ok: false, error: settings });
  const off = await running.app.inject({ method: 'POST', url: '/v1/public-access/off' });
  expect(off.statusCode).toBe(409);
  expect(off.json().error).toBe('Public cleanup is incomplete. Write switch note (ENOSPC). Run hatchabot reach off. Nothing could keep this decision in the settings or cleanup record. The mark beside the database means a restart keeps public access off.');
  expect(off.body).not.toContain(settings);
  expect(heldCleanup()).toBeNull();
  expect(existsSync(intent.publicIntentPath(settings))).toBe(false);
  // Once the settings are cleared and read back, a restart cannot: the same refusals say nothing more.
  vi.mocked(tailnet.unsetEnvVar).mockResolvedValue({ ok: true });
  vi.spyOn(publicSettings, 'verifyPublicSettingsOff').mockResolvedValue();
  const again = await running.app.inject({ method: 'POST', url: '/v1/public-access/off' });
  expect(again.statusCode).toBe(409);
  expect(again.json().error).toBe('Public cleanup is incomplete. Write switch note (ENOSPC). Run hatchabot reach off.');
  // Nor is the decision held any longer (HB-1722): On is judged on its safeguards again.
  const on = await running.app.inject({ method: 'POST', url: '/v1/public-access/on', payload: { confirm: true } });
  expect(on.json().error).toMatch(/^Not yet: /);
});

const fullDisk = () => { throw Object.assign(new Error('fixture disk full'), { code: 'ENOSPC' }); };
/** The error log of each start from here on. */
function errorLog() {
  const logged = vi.fn();
  const prepare = prepareHttp;
  prepareHttp = app => { prepare(app); app.log.error = logged; };
  return logged;
}
const offUnkept = [expect.anything(), expect.stringMatching(/^public\.off_unkept: /)] as const;
/** The marks of an Off nothing could keep beside the fixture's database (HB-1726). */
const offMarks = () => readdirSync(dir).filter((f) => f.startsWith('fixture.sqlite.public-off-unkept.'));
/**
 * The stop's deadline from the next start on: a stop that waits on the real
 * settings write and readback is decided by their answer, not by how loaded
 * the machine is (HB-1750).
 */
function stopDeadline(ms: number) {
  vi.spyOn(databaseShutdown, 'registerDatabaseShutdown').mockImplementation((owner, db) => {
    Object.defineProperty(owner, 'deadlineMs', { value: ms });
    registerDatabaseShutdown(owner, db, async () => {});
  });
}
/**
 * A service whose settings say funnel, to be started: its public listener opens at each start (`opens`), and
 * Funnel publishes Hatchabot's own forward 8443 → that listener, whose removal fails when `funnelFails`.
 */
function servingPublicly(funnelFails: boolean) {
  const settings = deps.env!.HATCHABOT_ENV_FILE!;
  const saved = { HATCHABOT_PUBLIC_ACCESS: 'funnel', HATCHABOT_PUBLIC_ACCESS_URL: 'https://house.example:8443' };
  writeFileSync(settings, Object.entries(saved).map(([k, v]) => `${k}=${v}\n`).join(''));
  Object.assign(deps.env!, saved);
  for (const [k, v] of Object.entries(saved)) vi.stubEnv(k, v);
  const register = publicGate.registerPublicAccess;
  const opens = vi.fn();
  vi.spyOn(publicGate, 'registerPublicAccess').mockImplementation((...args) => {
    const gate = register(...args), open = gate.syncListener;
    gate.syncListener = async () => { opens(); return open(0); };
    return gate;
  });
  const published = new Map([[8443, 8092]]);
  const remove = funnelEntries(published, new Set(funnelFails ? ['8092:8443'] : []));
  const enable = vi.spyOn(tailnet, 'funnelOn');
  return { settings, saved, opens, published, remove, enable };
}
/** Off on a full disk (HB-1722): the note, the store and the settings all refuse, from a service `servingPublicly`. */
async function offOnAFullDisk(funnelFails: boolean) {
  const serving = servingPublicly(funnelFails);
  vi.spyOn(intent, 'writePublicIntent').mockImplementation(fullDisk);
  const store = vi.spyOn(PublicCleanupStore.prototype, 'keepPublicCleanup').mockImplementation(fullDisk);
  vi.mocked(tailnet.unsetEnvVar).mockResolvedValue({ ok: false, code: 'ENOSPC' });
  const tidy = vi.spyOn(envFile, 'syncEnvFile');
  running = await start(deps);
  // The start puts the settings file in order in the background (syncEnvFile): read
  // before a test's edit by hand and written after, it put funnel back under the edit,
  // and the stop rightly said a restart could reopen (HB-1750). Done before the test goes on.
  expect(tidy).toHaveBeenCalledOnce();
  await tidy.mock.results[0]!.value;
  expect(serving.opens).toHaveBeenCalledTimes(1);
  const off = await running.app.inject({ method: 'POST', url: '/v1/public-access/off' });
  expect(off.statusCode).toBe(409);
  expect(off.json().error).toMatch(/^Public cleanup is incomplete\. Write switch note \(ENOSPC\)\. Run hatchabot reach off\. Nothing could keep this decision/);
  expect(running.publicAccess.status().listening).toBe(false);
  expect(heldCleanup()).toBeNull();
  return { ...serving, store, app: running.app };
}

it.each([
  ['a status look', true],
  ['the stop', true],
  ['the stop, its Funnel entry verified gone', false],
] as const)('an Off nothing could keep is kept once the store has room, at %s, and the restart keeps the public listener closed (HB-1722)', async (when, funnelFails) => {
  const logged = errorLog();
  const { opens, published, remove, enable, store, app } = await offOnAFullDisk(funnelFails);
  if (!funnelFails) {
    // Hatchabot's own forward went (verified); since, the owner publishes another service at that HTTPS port.
    expect([...published]).toEqual([]);
    published.set(8443, 3000);
  }
  // Space is freed for the database; the settings folder still refuses, and Funnel will not let go of a failing forward.
  store.mockRestore();
  const record = JSON.stringify([{ port: 8092, funnelPort: 8443, ...(funnelFails ? {} : { verified: true }) }]);
  if (when === 'a status look') {
    const look = (await app.inject('/v1/public-access')).json();
    // Kept now: the look says what still fails, and no longer that a restart can reopen.
    expect(look.recovered.warning).toMatch(/^Public cleanup is incomplete\. Clear public settings \(ENOSPC\)\./);
    expect(look.recovered.warning).not.toMatch(/Nothing could keep/);
    expect(heldCleanup()).toBe(record);
  }
  await running!.stop();
  running = undefined;
  // Kept, with the mark of what was verified gone: the stop says nothing of a restart reopening.
  expect(heldCleanup()).toBe(record);
  expect(logged).not.toHaveBeenCalledWith(...offUnkept);
  // Nor does the doctor until the next start: the stop took the mark away with the Off it kept (HB-1726 review 1).
  expect(offMarks()).toEqual([]);
  remove.mockClear();
  running = await start(deps);
  // The saved setting still says funnel: the start found the record, tried the cleanup again and kept the listener closed.
  expect(opens).toHaveBeenCalledTimes(1);
  expect(running.publicAccess.status()).toMatchObject({ listening: false, serving: false });
  // A target verified gone loses only what lands on the public listener: the owner's service at 8443 stays.
  expect(remove.mock.calls).toEqual([funnelFails ? [8092, 8443, recordedPortCleanup] : [8092, 8443, verifiedCleanup]]);
  expect(enable).not.toHaveBeenCalled();
  expect([...published]).toEqual([funnelFails ? [8443, 8092] : [8443, 3000]]);
  const on = await running.app.inject({ method: 'POST', url: '/v1/public-access/on', payload: { confirm: true } });
  expect(on.json().error).toBe('Public cleanup is incomplete. Run hatchabot reach off.');
});

it('an Off nothing could keep clears the saved settings at the stop when only they have room, and the restart reads public access off (HB-1722)', async () => {
  const logged = errorLog();
  stopDeadline(10 * 60_000);
  const { settings, saved, opens, enable } = await offOnAFullDisk(true);
  // The database still refuses; the settings folder has room again.
  vi.mocked(tailnet.unsetEnvVar).mockRestore();
  expect(offMarks()).toHaveLength(1);
  await running!.stop();
  running = undefined;
  expect(heldCleanup()).toBeNull();
  expect(logged).not.toHaveBeenCalledWith(...offUnkept);
  // The settings it cleared hold the Off: its mark went at the stop (HB-1726 review 1).
  expect(offMarks()).toEqual([]);
  // The service manager loads what the settings file says now.
  const now = activeValues(readFileSync(settings, 'utf8'));
  for (const key of Object.keys(saved)) {
    expect(now.has(key)).toBe(false);
    delete deps.env![key];
    vi.stubEnv(key, undefined);
  }
  running = await start(deps);
  expect(opens).toHaveBeenCalledTimes(1);
  expect(running.publicAccess.status()).toMatchObject({ on: false, listening: false });
  expect(enable).not.toHaveBeenCalled();
});

it('an Off nothing could keep stays unkept at the stop when the settings edit says done but the file still says funnel, and the mark holds the restart off (HB-1722 review 1)', async () => {
  const logged = errorLog();
  const { settings, opens, enable } = await offOnAFullDisk(true);
  // The edit answers done, yet what the service manager loads still says funnel: only the readback can tell.
  vi.mocked(tailnet.unsetEnvVar).mockResolvedValue({ ok: true });
  await running!.stop();
  running = undefined;
  expect(activeValues(readFileSync(settings, 'utf8')).get('HATCHABOT_PUBLIC_ACCESS')).toBe('funnel');
  expect(logged).toHaveBeenCalledWith(...offUnkept);
  expect(heldCleanup()).toBeNull();
  running = await start(deps);
  expect(opens).toHaveBeenCalledTimes(1);
  expect(running.publicAccess.status().listening).toBe(false);
  expect(enable).not.toHaveBeenCalled();
});

it('an Off nothing could keep is let go at the stop once the saved settings say public access is off, though their write still fails (HB-1722 review 1)', async () => {
  const logged = errorLog();
  stopDeadline(10 * 60_000);
  const { settings, saved, opens, enable } = await offOnAFullDisk(true);
  // The owner empties the settings file by hand; the database and the settings write still refuse.
  writeFileSync(settings, '');
  await running!.stop();
  running = undefined;
  // The readback decides: nothing there for a restart to reopen, so nothing to keep and nothing to warn of.
  expect(logged).not.toHaveBeenCalledWith(...offUnkept);
  expect(heldCleanup()).toBeNull();
  for (const key of Object.keys(saved)) {
    delete deps.env![key];
    vi.stubEnv(key, undefined);
  }
  running = await start(deps);
  expect(opens).toHaveBeenCalledTimes(1);
  expect(running.publicAccess.status()).toMatchObject({ on: false, listening: false });
  expect(enable).not.toHaveBeenCalled();
});

/**
 * Hold the start's tidy once it has read the settings file and written its copy
 * beside it, before the copy goes over the file, until released (HB-1753). Once
 * let go, the tidy says whether it is work of the drain by the drain's own rule:
 * it belongs to a shutdown (`owned`), and work it starts is admitted after the
 * stop began (`admitted`), which `AppShutdown.during` allows only while the work
 * it comes from is still in the drain.
 */
function holdTidyCopy(settings: string) {
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  let holding = false;
  const after: { owned?: boolean; admitted?: boolean } = {};
  const held = new Promise<string>((resolve) => {
    stagedCopy.hold = async (copy) => {
      if (!copy.startsWith(`${settings}.tmp-`)) return;
      stagedCopy.hold = undefined;
      holding = true;
      resolve(copy);
      await released;
      after.owned = currentShutdown() !== undefined;
      after.admitted = await trackedWork(async () => true).catch(() => false);
      holding = false;
    };
  });
  return { held, release, holding: () => holding, after };
}
const copiesBeside = (settings: string) => readdirSync(dirname(settings)).filter((n) => n.includes('.tmp-'));

it('a setting changed by hand while the start tidies the settings file stays as changed: the tidy puts in order what it finds then (HB-1753)', async () => {
  const settings = deps.env!.HATCHABOT_ENV_FILE!;
  writeFileSync(settings, 'HATCHABOT_PUBLIC_ACCESS=funnel\nHATCHABOT_HIBERNATE_AFTER=36h\n', { mode: 0o600 });
  const copy = holdTidyCopy(settings);
  const tidy = vi.spyOn(envFile, 'syncEnvFile');
  running = await start(deps);
  // The tidy has read the file and written its copy; meanwhile the owner empties
  // public access by hand (the edit HB-1750's test makes).
  expect(existsSync(await copy.held)).toBe(true);
  writeFileSync(settings, 'HATCHABOT_HIBERNATE_AFTER=36h\n');
  copy.release();
  expect(tidy).toHaveBeenCalledOnce();
  expect(await tidy.mock.results[0]!.value).toMatchObject({ changed: true });
  const text = readFileSync(settings, 'utf8');
  expect(activeValues(text)).toEqual(new Map([['HATCHABOT_HIBERNATE_AFTER', '36h']]));
  expect(syncEnvText(text)).toEqual({ ok: true, changed: false });
  expect(copiesBeside(settings)).toEqual([]);
});

it('an expired startup tidy deletes its own backup and staged copy', async () => {
  const settings = deps.env!.HATCHABOT_ENV_FILE!;
  const original = 'HATCHABOT_HIBERNATE_AFTER=36h\n';
  writeFileSync(settings, original);
  const prior = settings + '.bak-prior';
  writeFileSync(prior, 'prior fixture', { mode: 0o600 });
  const copy = holdTidyCopy(settings);
  const tidy = vi.spyOn(envFile, 'syncEnvFile');
  vi.spyOn(databaseShutdown, 'registerDatabaseShutdown').mockImplementation((owner, db) => {
    Object.defineProperty(owner, 'deadlineMs', { value: 30 });
    registerDatabaseShutdown(owner, db, async () => {});
  });
  running = await start(deps);
  await copy.held;
  try { await running.stop(); } finally { copy.release(); }
  expect(await tidy.mock.results[0]!.value).toMatchObject({ changed: false, error: expect.any(String) });
  expect(readFileSync(settings, 'utf8')).toBe(original);
  expect(copiesBeside(settings)).toEqual([]);
  expect(readdirSync(dirname(settings)).filter(n => n.startsWith(basename(settings) + '.bak-'))).toEqual([basename(prior)]);
  expect(readFileSync(prior, 'utf8')).toBe('prior fixture');
});

it('a stop while the start tidies the settings file waits for the tidy, and leaves no copy of the file beside it (HB-1753)', async () => {
  const settings = deps.env!.HATCHABOT_ENV_FILE!;
  writeFileSync(settings, 'HATCHABOT_HIBERNATE_AFTER=36h\n', { mode: 0o600 });
  const copy = holdTidyCopy(settings);
  // What the stop's last steps find (the checkpoint comes after the drain): the tidy still held, a copy beside the file.
  let atCheckpoint: { holding: boolean; copies: string[] } | undefined;
  vi.spyOn(databaseShutdown, 'registerDatabaseShutdown').mockImplementation((owner, db) =>
    registerDatabaseShutdown(owner, db, async () => {
      atCheckpoint ??= { holding: copy.holding(), copies: copiesBeside(settings) };
      copy.release();
    }));
  running = await start(deps);
  await copy.held;
  // Let go as soon as the stop has begun: the tidy goes on inside the stop.
  const stopped = running.stop();
  running = undefined;
  copy.release();
  await stopped;
  // Work of the drain: what it starts is still admitted, and the stop's checkpoint came after it.
  expect(copy.after).toEqual({ owned: true, admitted: true });
  expect(atCheckpoint).toEqual({ holding: false, copies: [] });
  const text = readFileSync(settings, 'utf8');
  expect(activeValues(text)).toEqual(new Map([['HATCHABOT_HIBERNATE_AFTER', '36h']]));
  expect(syncEnvText(text)).toEqual({ ok: true, changed: false });
});

it('an Off with no public setting saved, on a full disk, holds nothing: its answer says nothing of a restart reopening, and On is judged on its safeguards (HB-1722 review 1)', async () => {
  writeFileSync(deps.env!.HATCHABOT_ENV_FILE!, '');
  running = await start(deps);
  vi.spyOn(intent, 'writePublicIntent').mockImplementation(fullDisk);
  vi.spyOn(PublicCleanupStore.prototype, 'keepPublicCleanup').mockImplementation(fullDisk);
  // The settings write fails on a full disk though it has nothing to clear.
  vi.mocked(tailnet.unsetEnvVar).mockResolvedValue({ ok: false, code: 'ENOSPC' });
  const off = await running.app.inject({ method: 'POST', url: '/v1/public-access/off' });
  expect(off.statusCode).toBe(409);
  expect(off.json().error).toBe('Public cleanup is incomplete. Write switch note (ENOSPC). Run hatchabot reach off.');
  expect(heldCleanup()).toBeNull();
  const on = await running.app.inject({ method: 'POST', url: '/v1/public-access/on', payload: { confirm: true } });
  expect(on.json().error).toMatch(/^Not yet: /);
});

it.each(['once space is freed', 'with room for one write'])('an Off nothing could keep goes to the note with its verified marks %s, and later looks leave another service at that HTTPS port (HB-1722 review 1)', async room => {
  const { settings, published, remove, app } = await offOnAFullDisk(false);
  // Hatchabot's own forward went (verified); since, the owner publishes another service at that HTTPS port.
  expect([...published]).toEqual([]);
  published.set(8443, 3000);
  // The settings folder has room for the note again (for one write of it, in the second row); the settings edit still refuses.
  vi.mocked(intent.writePublicIntent).mockRestore();
  if (room === 'with room for one write') {
    const write = intent.writePublicIntent;
    vi.spyOn(intent, 'writePublicIntent').mockImplementation(fullDisk).mockImplementationOnce(write);
  }
  const first = (await app.inject('/v1/public-access')).json();
  expect(first.recovered.warning).toMatch(/^Public cleanup is incomplete\. Clear public settings \(ENOSPC\)\./);
  expect(first.recovered.warning).not.toMatch(/Nothing could keep/);
  expect(intent.readPublicIntent(settings)).toMatchObject({ port: 8092, funnelPort: 8443, verified: true });
  expect(heldCleanup()).toBeNull();
  remove.mockClear();
  // The note holds the decision now, mark and all: the next look removes only what lands on the public listener.
  expect((await app.inject('/v1/public-access')).json().recovered.warning).toMatch(/^Public cleanup is incomplete\. Clear public settings \(ENOSPC\)\./);
  expect(remove.mock.calls).toEqual([[8092, 8443, verifiedCleanup]]);
  expect([...published]).toEqual([[8443, 3000]]);
});

it('an Off whose note keeps the decision while the settings refuse marks there which targets were verified gone, and later looks leave another service at that HTTPS port (HB-1722 review 1)', async () => {
  const { settings, published, remove } = servingPublicly(false);
  // A settings file the editor refuses (as one with a bare carriage return is); the note has room.
  vi.mocked(tailnet.unsetEnvVar).mockResolvedValue({ ok: false, code: 'ENOTSUP' });
  running = await start(deps);
  const off = await running.app.inject({ method: 'POST', url: '/v1/public-access/off' });
  expect(off.statusCode).toBe(409);
  expect(off.json().error).toBe('Public cleanup is incomplete. Clear public settings (ENOTSUP). Run hatchabot reach off.');
  // Hatchabot's own forward went (verified), and the note says so; since, the owner publishes another service at that HTTPS port.
  expect([...published]).toEqual([]);
  expect(intent.readPublicIntent(settings)).toMatchObject({ port: 8092, funnelPort: 8443, verified: true });
  published.set(8443, 3000);
  remove.mockClear();
  const look = (await running.app.inject('/v1/public-access')).json();
  expect(look.recovered.warning).toMatch(/^Public cleanup is incomplete\. Clear public settings \(ENOTSUP\)\./);
  expect(remove.mock.calls).toEqual([[8092, 8443, verifiedCleanup]]);
  expect([...published]).toEqual([[8443, 3000]]);
});

it("a note keeps today's target with its mark while another target stays published, so later looks leave another service at that HTTPS port (HB-1722 review 2)", async () => {
  const settings = deps.env!.HATCHABOT_ENV_FILE!;
  writeFileSync(settings, '');
  running = await start(deps);
  // An On at HTTPS port 10000 died after its Funnel step; Hatchabot's HTTPS port is 8443 since, and Tailscale refuses to turn 10000 off.
  intent.writePublicIntent({ port: 8092, funnelPort: 10000 }, settings);
  const published = new Map([[10000, 8092]]);
  const remove = funnelEntries(published, new Set(['8092:10000']));
  const off = await running.app.inject({ method: 'POST', url: '/v1/public-access/off' });
  expect(off.statusCode).toBe(409);
  expect(remove.mock.calls).toEqual([[8092, 10000, recordedPortCleanup], [8092, 8443, unhandedCleanup]]);
  // 8443 verified gone (today's), 10000 still published: the note keeps both.
  expect(intent.readPublicIntent(settings)).toMatchObject({ port: 8092, funnelPort: 10000, additionalTargets: [{ port: 8092, funnelPort: 8443, verified: true }] });
  // The owner publishes another service at 8443. Each look adds today's target again; the note's mark goes with it.
  published.set(8443, 3000);
  for (let look = 0; look < 2; look++) {
    remove.mockClear();
    expect((await running.app.inject('/v1/public-access')).json().recovered.warning).toMatch(/Remove Funnel entry/);
    expect(remove.mock.calls).toEqual([[8092, 10000, recordedPortCleanup], [8092, 8443, verifiedCleanup]]);
  }
  expect([...published]).toEqual([[10000, 8092], [8443, 3000]]);
});

it('a note target verified gone keeps its mark through a look whose removal fails, so the next leaves another service at that HTTPS port (HB-1722 review 2)', async () => {
  const settings = deps.env!.HATCHABOT_ENV_FILE!;
  writeFileSync(settings, '');
  running = await start(deps);
  // A held Off whose 8443 was verified gone; since, the owner publishes another service there.
  intent.writePublicIntent({ port: 8092, funnelPort: 8443, verified: true }, settings);
  const published = new Map([[8443, 3000]]);
  const failing = new Set(['8092:8443']);
  const remove = funnelEntries(published, failing);
  // In this look Funnel cannot be read (tailscaled restarting): the removal of what lands on the listener fails.
  expect((await running.app.inject('/v1/public-access')).json().recovered.warning).toMatch(/Remove Funnel entry/);
  expect(intent.readPublicIntent(settings)).toMatchObject({ port: 8092, funnelPort: 8443, verified: true });
  failing.clear();
  expect((await running.app.inject('/v1/public-access')).json().recovered).toEqual({ rolledBack: true });
  expect(remove.mock.calls).toEqual([[8092, 8443, verifiedCleanup], [8092, 8443, verifiedCleanup]]);
  expect([...published]).toEqual([[8443, 3000]]);
});

it('a clean stop with nothing held leaves the saved settings and the store alone, and the restart opens the public listener (HB-1722 review 2)', async () => {
  const logged = errorLog();
  const { settings, opens, enable } = servingPublicly(false);
  vi.mocked(tailnet.unsetEnvVar).mockRestore();
  running = await start(deps);
  expect(running.publicAccess.status().listening).toBe(true);
  await running.stop();
  running = undefined;
  expect(activeValues(readFileSync(settings, 'utf8')).get('HATCHABOT_PUBLIC_ACCESS')).toBe('funnel');
  expect(heldCleanup()).toBeNull();
  expect(logged).not.toHaveBeenCalledWith(...offUnkept);
  running = await start(deps);
  expect(opens).toHaveBeenCalledTimes(2);
  expect(running.publicAccess.status().listening).toBe(true);
  expect(enable).not.toHaveBeenCalled();
});

it('an Off nothing could keep, with nothing freed: On is refused, a look and the stop say its mark keeps the restart off (HB-1722)', async () => {
  const logged = errorLog();
  const { opens, enable, app } = await offOnAFullDisk(true);
  const on = await app.inject({ method: 'POST', url: '/v1/public-access/on', payload: { confirm: true } });
  expect(on.statusCode).toBe(409);
  expect(on.json().error).toBe('Public cleanup is incomplete. Run hatchabot reach off.');
  const look = (await app.inject('/v1/public-access')).json();
  expect(look.recovered.warning).toMatch(/^Public cleanup is incomplete\. Write switch note \(ENOSPC\)\..* Nothing could keep this decision.*mark.*restart keeps public access off\.$/);
  await running!.stop();
  running = undefined;
  expect(logged).toHaveBeenCalledWith(expect.anything(), expect.stringMatching(/^public\.off_unkept: .*restart keeps public access off\.$/));
  expect(heldCleanup()).toBeNull();
  // As the answer said: the next start honours the mark even with Funnel still saved.
  running = await start(deps);
  expect(opens).toHaveBeenCalledTimes(1);
  expect(running.publicAccess.status().listening).toBe(false);
  expect(enable).not.toHaveBeenCalled();
});

/**
 * The doctor reads the saved settings, the database and Tailscale: an Off
 * the service holds in memory because nothing could keep it was "Public
 * access is ON" to it, with `hatchabot reach on` for advice, which the
 * service refuses meanwhile (HB-1726). Its mark beside the database says so.
 */
/** What `hatchabot doctor` says of public access on this fixture's install, its settings saved on. */
async function doctorOnPublicAccess() {
  return publicAccessLines(await publicAccessFacts({ HATCHABOT_PUBLIC_ACCESS: 'funnel', HATCHABOT_PUBLIC_ACCESS_URL: 'https://house.example:8443' }, dbPath, 8080,
    { autoUpgrade: async () => ({ ok: true }), funnel: async () => ({ readable: true, entries: [] }), envPath: deps.env!.HATCHABOT_ENV_FILE }));
}

it('an Off with nothing freed and no writable mark warns about restart and retries the mark (HB-1761)', async () => {
  markFault.write = fullDisk;
  const { opens } = servingPublicly(false);
  vi.spyOn(intent, 'writePublicIntent').mockImplementation(fullDisk);
  vi.spyOn(PublicCleanupStore.prototype, 'keepPublicCleanup').mockImplementation(fullDisk);
  vi.mocked(tailnet.unsetEnvVar).mockResolvedValue({ ok: false, code: 'ENOSPC' });
  running = await start(deps);
  const off = await running.app.inject({ method: 'POST', url: '/v1/public-access/off' });
  expect(off.json().warning).toMatch(/restart can turn public access back on/);
  expect((await doctorOnPublicAccess()).some(l => /public access is on/i.test(l.text))).toBe(true);
  expect(offMarks()).toEqual([]);
  await running.stop();
  running = undefined;
  expect(offMarks()).toEqual([]);
  running = await start(deps);
  expect(opens).toHaveBeenCalledTimes(2);
  expect(running.publicAccess.config().on).toBe(true);
  await running.app.inject({ method: 'POST', url: '/v1/public-access/off' });
  markFault.write = undefined;
  const look = await running.app.inject('/v1/public-access');
  expect(look.json().recovered.warning).toMatch(/mark.*restart keeps public access off/i);
  expect(offMarks()).toHaveLength(1);
});

it('an unreadable held-Off mark directory keeps startup private and On waits for a readable directory (HB-1761)', async () => {
  const { opens, enable } = servingPublicly(false);
  markFault.list = path => {
    if (path === dir) throw Object.assign(new Error('fixture folder'), { code: 'EACCES' });
  };
  running = await start(deps);
  expect(opens).not.toHaveBeenCalled();
  const lines = await doctorOnPublicAccess();
  expect(lines.some(l => /cannot check the database folder.*EACCES/i.test(l.text))).toBe(true);
  expect(lines.some(l => /public access is on/i.test(l.text))).toBe(false);
  const look = await running.app.inject('/v1/public-access');
  expect(look.json()).toMatchObject({ on: false, recovered: { warning: expect.stringMatching(/database folder.*EACCES/i) } });
  const on = () => running!.app.inject({ method: 'POST', url: '/v1/public-access/on', payload: { confirm: true } });
  expect((await on()).json().error).toMatch(/database folder.*EACCES/i);
  markFault.list = undefined;
  expect((await on()).json().error).toMatch(/^Not yet:/);
  expect(enable).not.toHaveBeenCalled();
});

it.each(['startup', 'status', 'forward missing', 'status unreadable', 'wrong HTTPS port'])('a directory-read retry at %s that finds no mark resumes the saved setting through listener checks (HB-1761)', async when => {
  const { opens, published } = servingPublicly(false);
  deps.port = 38001;
  vi.mocked(tailnet.funnelStatus).mockImplementation(async () => ({
    readable: true, entries: [...published].map(([port, to]) => ({ hostPort: 'fixture:' + port, port, targets: [String(to)] })),
  }));
  // Arm the filesystem fault when this start locates its cleanup database.
  const file = PublicCleanupStore.prototype.file;
  vi.spyOn(PublicCleanupStore.prototype, 'file').mockImplementation(function (this: PublicCleanupStore) {
    markFault.list = path => {
      if (path !== dir) return;
      if (when === 'startup') markFault.list = undefined;
      throw Object.assign(new Error('fixture listing'), { code: 'EACCES' });
    };
    return file.call(this);
  });
  running = await start(deps);
  expect(warn).toHaveBeenCalledWith(expect.anything(), expect.stringContaining('EACCES'));
  expect(opens).toHaveBeenCalledTimes(when === 'startup' ? 1 : 0);
  markFault.list = undefined;
  if (when === 'forward missing') published.clear();
  if (when === 'wrong HTTPS port') { published.clear(); published.set(10000, 8092); }
  if (when === 'status unreadable') vi.mocked(tailnet.funnelStatus).mockResolvedValue({ readable: false, entries: [] });
  if (when !== 'startup' && when !== 'status') {
    expect((await running.app.inject('/v1/public-access')).json()).toMatchObject({ on: false, serving: false, recovered: { warning: expect.stringMatching(/public address could not be verified/) } });
    expect(opens).not.toHaveBeenCalled();
    return;
  }
  for (let i = 0; i < 2; i++) expect((await running.app.inject('/v1/public-access')).json()).toMatchObject({ on: true });
  expect([...published]).toEqual([[8443, 8092]]);
  expect(opens).toHaveBeenCalledTimes(1);
  expect((await doctorOnPublicAccess()).some(l => /public access is on/i.test(l.text))).toBe(true);
});

it('a deferred listing excludes the running service’s own mark after cleanup and a clean stop (HB-1761)', async () => {
  const { opens } = servingPublicly(false);
  markFault.list = path => {
    if (path === dir) throw Object.assign(new Error('fixture listing'), { code: 'EACCES' });
  };
  const note = vi.spyOn(intent, 'writePublicIntent').mockImplementation(fullDisk);
  vi.spyOn(PublicCleanupStore.prototype, 'keepPublicCleanup').mockImplementation(fullDisk);
  vi.mocked(tailnet.unsetEnvVar).mockResolvedValue({ ok: false, code: 'ENOSPC' });
  const verify = vi.spyOn(publicSettings, 'verifyPublicSettingsOff').mockImplementation(fullDisk);
  running = await start(deps);
  const off = await running.app.inject({ method: 'POST', url: '/v1/public-access/off' });
  expect(off.json().warning).toMatch(/mark.*restart keeps/i);
  markFault.list = undefined;
  expect(offMarks()).toHaveLength(1);
  note.mockRestore();
  vi.mocked(intent.clearPublicIntent).mockRestore();
  vi.mocked(tailnet.unsetEnvVar).mockResolvedValue({ ok: true });
  verify.mockResolvedValue();
  const status = (await running.app.inject('/v1/public-access')).json();
  expect(status.heldOffReason).toBeUndefined();
  expect(status.recovered).toEqual({ rolledBack: true });
  const again = (await running.app.inject('/v1/public-access')).json();
  expect(again).toMatchObject({ on: false, listening: false });
  expect(again.recovered).toBeUndefined();
  expect(opens).not.toHaveBeenCalled();
  expect(offMarks()).toEqual([]);
  await running.stop();
  running = undefined;
  expect(offMarks()).toEqual([]);
});

it.each(['switch note', 'database alone'])('keeps the private proxy closed on restart after a refused private mount (%s, HB-1853)', async journal => {
  const shim = tailscaleShim();
  symlinkSync('/bin/cat', join(dir, 'cat'));
  onTestFinished(() => shim.cleanup());
  vi.stubEnv('HATCHABOT_TAILSCALE_BIN', shim.bin);
  vi.mocked(tailnet.funnelStatus).mockRestore();
  vi.mocked(tailnet.funnelOff).mockRestore();
  vi.spyOn(publicSettings, 'verifyPublicSettingsOff').mockResolvedValue();
  const settings = deps.env!.HATCHABOT_ENV_FILE!;
  writeFileSync(settings, '');
  running = await start(deps);
  const hp = SHIM_DNS + ':8443';
  const sibling = { '/other': { Text: 'fixture' } };
  const config = { AllowFunnel: { [hp]: true }, Web: { [hp]: { Handlers: {
    ...sibling, '/app': { Proxy: 'http://127.0.0.1:' + running.publicAccess.privatePorts().proxy },
  } } } };
  shim.setConfig(config);
  shim.failOff(true);
  if (journal === 'database alone') vi.spyOn(intent, 'writePublicIntent').mockImplementation(() => {
    throw Object.assign(new Error('fixture settings directory is read-only'), { code: 'EACCES' });
  });
  const off = await running.app.inject({ method: 'POST', url: '/v1/public-access/off' });
  expect(off.statusCode).toBe(409);
  if (journal === 'database alone') {
    expect(intent.readPublicIntent(settings)).toBeUndefined();
    expect(heldCleanup()).toBeTruthy();
  } else expect(intent.readPublicIntent(settings)?.verifyPrivate).toBe(true);
  await running.stop();
  running = undefined;
  vi.mocked(proxy.openProxyListener).mockClear();
  const moved = SHIM_DNS + ':443';
  const remaining = journal === 'database alone'
    ? { AllowFunnel: { [moved]: true }, Web: { [moved]: config.Web[hp] } } : config;
  shim.setConfig(remaining);
  await expect(start(deps)).rejects.toThrow(/held-Off startup|private listeners/i);
  expect(proxy.openProxyListener).not.toHaveBeenCalled();
  expect(shim.config()).toEqual(remaining);
});

it.each(['main', 'proxy', 'ops', 'embed', 'query', 'shared port', 'empty stdout', 'unreadable', 'removal refused', 'dynamic port', 'changed during cleanup', 'failed final read'])('marked startup verifies Funnel before private admission (%s, HB-1761)', async target => {
  const shim = tailscaleShim();
  symlinkSync('/bin/cat', join(dir, 'cat')); // The shim reads its fixture JSON with cat on the isolated PATH.
  onTestFinished(() => shim.cleanup());
  vi.stubEnv('HATCHABOT_TAILSCALE_BIN', shim.bin);
  vi.mocked(tailnet.funnelStatus).mockRestore();
  vi.mocked(tailnet.funnelOff).mockRestore();
  deps.port = 39011;
  deps.env!.HATCHABOT_PROXY_PORT = '39014';
  vi.stubEnv('HATCHABOT_OPS_BIND', '127.0.0.1');
  vi.stubEnv('HATCHABOT_EMBED_BIND', '127.0.0.1');
  vi.stubEnv('HATCHABOT_BIND', '127.0.0.1');
  const ports = { main: deps.port, proxy: 39014, ops: 8091, embed: 8093 };
  // Nothing listens at the listeners this start has yet to open (a stand-in that never connects; HB-1862).
  deps.listenerProbe = nobodyAt(() => Object.values(ports));
  const port = ports[target as keyof typeof ports] ?? deps.port;
  const mine = SHIM_DNS + ':10000', other = SHIM_DNS + ':8443';
  const siblings = target === 'shared port' ? { '/other': { Proxy: 'http://localhost:3000' } } : {};
  shim.setConfig({ AllowFunnel: { [mine]: true, [other]: true }, Web: {
    [mine]: { Handlers: { ...siblings, '/': { Proxy: 'http://127.0.0.1:' + port + (target === 'query' ? '?check=1' : '') } } },
    [other]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:3000' } } },
  } });
  if (target === 'dynamic port') vi.stubEnv('HATCHABOT_OPS_PORT', '0');
  if (target === 'changed during cleanup' || target === 'failed final read') {
    const remove = tailnet.funnelOff;
    vi.spyOn(tailnet, 'funnelOff').mockImplementation(async (...args) => {
      const result = await remove(...args);
      shim.setConfig({ AllowFunnel: { [mine]: true }, Web: { [mine]: { Handlers: { '/': { Proxy: 'http://localhost:' + ports.proxy } } } } });
      if (target === 'failed final read') writeFileSync(join(shim.dir, 'serve.json'), '');
      return result;
    });
  }
  if (target === 'empty stdout') writeFileSync(join(shim.dir, 'serve.json'), '');
  if (target === 'unreadable') writeFileSync(join(shim.dir, 'serve.json'), 'invalid');
  if (target === 'removal refused') shim.failOff(true);
  writeFileSync(dbPath + '.public-off-unkept.1234', '');
  if (['empty stdout', 'unreadable', 'removal refused', 'dynamic port', 'changed during cleanup', 'failed final read'].includes(target)) {
    const why = ['unreadable', 'empty stdout'].includes(target) ? /Cannot read Tailscale Funnel status/ :
      target === 'removal refused' ? /Remove Funnel entry/ : /may still forward/;
    const order: string[] = [];
    let admission: Promise<string> | undefined;
    const hold = publicStartup.holdForPublicRecovery;
    vi.spyOn(publicStartup, 'holdForPublicRecovery').mockImplementation(server => {
      const release = hold(server);
      return admit => { order.push('release'); release(admit); };
    });
    const setup = prepareHttp;
    prepareHttp = app => {
      setup(app);
      app.addHook('preClose', async () => {
        order.push('closing');
        admission = inject((req, res) => app.server.emit('request', req, res), { url: '/v1/config' }).then(res => res.payload);
      });
    };
    await expect(start(deps)).rejects.toThrow(why);
    expect(order).toEqual(['closing', 'release']);
    expect(await admission).toBe('starting');
    expect(proxy.openProxyListener).not.toHaveBeenCalled();
  } else {
    const stillPublic = target === 'shared port' ? { [mine]: true, [other]: true } : { [other]: true };
    vi.mocked(proxy.openProxyListener).mockImplementation(async () => {
      expect(shim.config().AllowFunnel).toEqual(stillPublic);
      if (target === 'shared port') expect(shim.config().Web?.[mine]?.Handlers).toEqual(siblings);
      return { listening: true, port: 0, close: async () => {} };
    });
    running = await start(deps);
    expect(proxy.openProxyListener).toHaveBeenCalledOnce();
    expect(shim.config().AllowFunnel).toEqual(stillPublic);
    // What the start removed is on the security record, as a look's removals are (HB-1862 review 1, #8).
    const log = (await running.app.inject('/v1/security/log')).json();
    expect(log.entries).toContainEqual(expect.objectContaining({ kind: 'public.funnel_leftover', detail: expect.objectContaining({ heldOff: true, removed: true }) }));
  }
  expect(offMarks()).toHaveLength(1);
});

it('an Off with public access off and no note that dies after its journal: the next start still takes back a forward to the private main port (release review B, #1)', async () => {
  const shim = tailscaleShim();
  symlinkSync('/bin/cat', join(dir, 'cat')); // The shim reads its fixture JSON with cat on the isolated PATH.
  onTestFinished(() => shim.cleanup());
  vi.stubEnv('HATCHABOT_TAILSCALE_BIN', shim.bin);
  vi.mocked(tailnet.funnelStatus).mockRestore();
  vi.mocked(tailnet.funnelOff).mockRestore();
  vi.spyOn(publicSettings, 'verifyPublicSettingsOff').mockResolvedValue();
  vi.mocked(intent.clearPublicIntent).mockRestore();
  deps.port = 39011;
  deps.env!.HATCHABOT_PROXY_PORT = '39014';
  vi.stubEnv('HATCHABOT_OPS_BIND', '127.0.0.1');
  vi.stubEnv('HATCHABOT_EMBED_BIND', '127.0.0.1');
  vi.stubEnv('HATCHABOT_BIND', '127.0.0.1');
  // Nothing listens at the listeners this start has yet to open (a stand-in that never connects; HB-1862).
  deps.listenerProbe = nobodyAt(() => [deps.port!, 39014, 8091, 8092, 8093]);
  const settings = deps.env!.HATCHABOT_ENV_FILE!;
  writeFileSync(settings, '');
  // Funnel publishes the private main listener on Hatchabot's HTTPS port; the doctor says to run reach off.
  const hp = SHIM_DNS + ':8443';
  const entry = { AllowFunnel: { [hp]: true }, Web: { [hp]: { Handlers: { '/': { Proxy: `http://127.0.0.1:${deps.port}` } } } } };
  running = await start(deps);
  shim.setConfig(entry);
  // The journal Off writes before its first removal is what a service that dies there leaves.
  const remove = tailnet.funnelOff;
  const journals: Array<intent.PublicIntent | undefined> = [];
  vi.spyOn(tailnet, 'funnelOff').mockImplementation(async (...args) => { journals.push(intent.readPublicIntent(settings)); return remove(...args); });
  expect((await running.app.inject({ method: 'POST', url: '/v1/public-access/off' })).statusCode).toBe(200);
  vi.mocked(tailnet.funnelOff).mockRestore();
  expect(journals[0]).toMatchObject({ port: 8092, funnelPort: 8443, beforeFunnel: true });
  // It died there: the forward and the journal are as they were at that step.
  await running.stop();
  running = undefined;
  shim.setConfig(entry);
  intent.writePublicIntent(journals[0]!, settings);
  const before = shim.calls().length;
  running = await start(deps);
  // The start took the forward to the private listener back (main's sweep did), and cleared the note.
  expect(shim.calls().slice(before)).toContainEqual(['funnel', '--https=8443', '--set-path=/', 'off']);
  expect(shim.config().AllowFunnel ?? {}).toEqual({});
  expect(intent.readPublicIntent(settings)).toBeUndefined();
});

it('the start hands serve\'s move the addresses the private port holds, so an entry that reaches none of them is not Hatchabot\'s (HB-2057)', async () => {
  // HATCHABOT_BIND a LAN address (made up): the private port holds only that, once it has opened. Read before
  // then, it holds nothing, and the move would be handed nothing (S109 review 1, #5).
  const lan = [{ address: '192.0.2.20', family: 'IPv4', port: 39011 }];
  const setup = prepareHttp;
  prepareHttp = app => {
    setup(app);
    let bound = false;
    vi.spyOn(app, 'listen').mockImplementation(async () => { await Promise.resolve(); bound = true; return ''; });
    vi.spyOn(app, 'addresses').mockImplementation(() => (bound ? lan : []));
  };
  deps.port = 39011;
  // Another program's entry, left: said once, with the command that serves Hatchabot beside it.
  vi.mocked(tailnet.repointServe).mockResolvedValue({ moved: [], left: [], others: [{ where: 'box.example.com:443', target: '127.0.0.1:39011' }] });
  running = await start(deps);
  expect(tailnet.repointServe).toHaveBeenCalledWith(39011, expect.objectContaining({ listening: true }), lan);
  await until('the other program\'s entry said', () => info.mock.calls.some((c) => String(c[1]).startsWith('tailscale.serve_other_program')));
  const said = info.mock.calls.find((c) => String(c[1]).startsWith('tailscale.serve_other_program'))!;
  expect(said[1]).toBe("tailscale.serve_other_program: Tailscale serve sends box.example.com:443 to 127.0.0.1:39011, but Hatchabot listens on 192.0.2.20:39011 only, so that is another program's, and Hatchabot leaves it as it is. To reach Hatchabot on your tailnet too, serve it on another HTTPS port.");
  expect(said[0]).toMatchObject({ command: expect.stringMatching(/^tailscale serve --bg --https=8444 http:\/\/127\.0\.0\.1:\d+$/) });
});

it('with the listener for serve closed, the start\'s words leave out another program\'s entry at the private port (HB-2057)', async () => {
  const lan = [{ address: '192.0.2.20', family: 'IPv4', port: 39011 }];
  const error = vi.fn();
  const setup = prepareHttp;
  prepareHttp = app => { setup(app); app.log.error = error; vi.spyOn(app, 'addresses').mockReturnValue(lan); };
  deps.port = 39011;
  vi.mocked(proxy.openProxyListener).mockResolvedValue({ listening: false, port: 39015, error: 'Fixture: the port is taken', close: async () => {} });
  vi.mocked(tailnet.serveStatus).mockResolvedValue(tailnet.parseServeStatus(JSON.stringify({ Web: { 'box.example.com:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:39011' } } } } })));
  running = await start(deps);
  await until('the closed listener said', () => error.mock.calls.some((c) => /listener for it, 127\.0\.0\.1:39015, is not open/.test(String(c[1]))));
  const said = String(error.mock.calls.find((c) => /is not open/.test(String(c[1])))![1]);
  expect(said).toBe("Tailscale serve was left as it is: Hatchabot's listener for it, 127.0.0.1:39015, is not open. Fixture: the port is taken. hatchabot doctor says what to do.");
});

it('a Funnel forward to another machine on the app\'s port number is not Hatchabot\'s: Off finishes, and the next start is not refused (HB-2181)', async () => {
  const shim = tailscaleShim();
  symlinkSync('/bin/cat', join(dir, 'cat')); // The shim reads its fixture JSON with cat on the isolated PATH.
  onTestFinished(() => shim.cleanup());
  vi.stubEnv('HATCHABOT_TAILSCALE_BIN', shim.bin);
  vi.mocked(tailnet.funnelStatus).mockRestore();
  vi.mocked(tailnet.funnelOff).mockRestore();
  vi.spyOn(publicSettings, 'verifyPublicSettingsOff').mockResolvedValue();
  writeFileSync(deps.env!.HATCHABOT_ENV_FILE!, '');
  const setup = prepareHttp; // The default bind: every address of this machine.
  prepareHttp = app => { setup(app); vi.spyOn(app, 'addresses').mockReturnValue([{ address: '0.0.0.0', family: 'IPv4', port: 39011 }]); };
  deps.port = 39011;
  const hp = `${SHIM_DNS}:443`;
  const nas = { AllowFunnel: { [hp]: true }, Web: { [hp]: { Handlers: { '/': { Proxy: 'http://192.0.2.50:39011' } } } } };
  shim.setConfig(nas);
  running = await start(deps);
  const off = await running.app.inject({ method: 'POST', url: '/v1/public-access/off' });
  expect(off.statusCode, off.body).toBe(200);
  await running.stop();
  running = undefined;
  running = await start(deps); // was refused: "Cannot verify held-Off startup"
  expect(shim.config()).toEqual(nas);
});

it.each(['public', 'proxy', 'ops'] as const)('a held-Off start with another program on the %s port leaves its mount (HB-1862, design S99 R1)', async where => {
  const shim = tailscaleShim();
  symlinkSync('/bin/cat', join(dir, 'cat')); // The shim reads its fixture JSON with cat on the isolated PATH.
  onTestFinished(() => shim.cleanup());
  vi.stubEnv('HATCHABOT_TAILSCALE_BIN', shim.bin);
  vi.mocked(tailnet.funnelStatus).mockRestore();
  vi.mocked(tailnet.funnelOff).mockRestore();
  // Another program on this machine: a listener the test opened.
  const other = new Server((socket) => socket.destroy());
  await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve));
  onTestFinished(() => new Promise<void>((resolve) => { other.close(() => resolve()); }));
  const port = (other.address() as AddressInfo).port;
  if (where === 'public') vi.stubEnv('HATCHABOT_PUBLIC_PORT', String(port));
  else if (where === 'proxy') deps.env!.HATCHABOT_PROXY_PORT = String(port);
  else vi.stubEnv('HATCHABOT_OPS_PORT', String(port));
  deps.port = 39011;
  vi.stubEnv('HATCHABOT_OPS_BIND', '127.0.0.1');
  vi.stubEnv('HATCHABOT_BIND', '127.0.0.1');
  // The probe connects for real only to that port; nothing listens at the start's other ports (a stand-in that never connects).
  deps.listenerProbe = async (ip, p) => (p === port ? connectListener(ip, p) : 'refused');
  const hp = SHIM_DNS + ':10000';
  const entry = { AllowFunnel: { [hp]: true }, Web: { [hp]: { Handlers: { '/': { Proxy: `http://127.0.0.1:${port}` } } } } };
  shim.setConfig(entry);
  writeFileSync(dbPath + '.public-off-unkept.1234', '');
  if (where !== 'public') {
    // A program on a private listener's port now may be gone before that listener opens: the start refuses, and leaves the mount to the owner.
    // It says which forward, and the command that removes it.
    // Never tried, and not known to be Hatchabot's: the words do not call it Hatchabot's own forward, and say that
    // the start refuses whoever answers there, never that the owner may keep it (S109 review 1, #2).
    const refused = await start(deps).then(() => '', (err: Error) => err.message);
    expect(refused).toMatch(new RegExp(`Cannot verify held-Off startup.*Something listens at http://127\\.0\\.0\\.1:${port}, a port of Hatchabot's at an address this process does not hold.*another program's.*whoever answers there, Hatchabot will not start or finish turning public access off: remove the forward\\..*Run tailscale funnel --https=10000 --set-path=/ off\\.`));
    expect(refused).not.toMatch(/If you did not publish it/);
    expect(proxy.openProxyListener).not.toHaveBeenCalled();
  } else {
    running = await start(deps);
    const status = (await running.app.inject('/v1/public-access')).json();
    expect(status).toMatchObject({ listening: false, recovered: { notice: expect.stringContaining('tailscale funnel --https=10000 --set-path=/ off') } });
    expect(proxy.openProxyListener).toHaveBeenCalledOnce();
  }
  expect(shim.config()).toEqual(entry);
  expect(shim.calls().filter((c) => c[0] === 'funnel' && c[1] !== 'status')).toEqual([]);
});

it('an Off whose check for a forward to the listener for tailscale serve neither the note nor the store could keep writes the mark before that listener is held; the stop leaves it, and the next start is refused (HB-1861, design S99 §3.6)', async () => {
  const shim = tailscaleShim();
  symlinkSync('/bin/cat', join(dir, 'cat')); // The shim reads its fixture JSON with cat on the isolated PATH.
  onTestFinished(() => shim.cleanup());
  vi.stubEnv('HATCHABOT_TAILSCALE_BIN', shim.bin);
  vi.mocked(tailnet.funnelStatus).mockRestore();
  vi.mocked(tailnet.funnelOff).mockRestore();
  vi.spyOn(publicSettings, 'verifyPublicSettingsOff').mockResolvedValue();
  // Saved off: the settings hold nothing a restart could reopen, so only the start's check for the forward is at stake.
  writeFileSync(deps.env!.HATCHABOT_ENV_FILE!, '');
  // The listener for tailscale serve, real, on a port the kernel chooses (listen(0)).
  vi.mocked(proxy.openProxyListener).mockRestore();
  const open = proxy.openProxyListener;
  vi.spyOn(proxy, 'openProxyListener').mockImplementation((app, _port, env, opts) => open(app, 0, env, { peerUser: async () => 0, ownUid: 1000, ...opts }));
  running = await start(deps);
  const served = proxy.proxyListenerState();
  expect(served?.listening).toBe(true);
  const hp = SHIM_DNS + ':8443';
  const entry = { AllowFunnel: { [hp]: true }, Web: { [hp]: { Handlers: { '/': { Proxy: `http://127.0.0.1:${served!.port}` } } } } };
  shim.setConfig(entry);
  shim.failOff(true);
  // A full disk for the note and the database; an empty file beside the database still fits.
  vi.spyOn(intent, 'writePublicIntent').mockImplementation(fullDisk);
  vi.spyOn(PublicCleanupStore.prototype, 'keepPublicCleanup').mockImplementation(fullDisk);
  const marksAtHold: number[] = [];
  const hold = proxy.holdProxy;
  vi.spyOn(proxy, 'holdProxy').mockImplementation((answering) => { marksAtHold.push(offMarks().length); hold(answering); });
  const off = await running.app.inject({ method: 'POST', url: '/v1/public-access/off' });
  expect(off.statusCode).toBe(409);
  expect(off.json().warning).toContain('Hatchabot closed its tailnet address');
  // The mark was there when the listener was held: a crash right after leaves the check behind.
  expect(marksAtHold).toEqual([1]);
  expect(proxy.proxyHeld()).toBe(true);
  await running.stop();
  running = undefined;
  // The stop's settings fallback has nothing to keep (the settings read off) and leaves the mark.
  expect(offMarks()).toHaveLength(1);
  // The next start, as after a crash: refused while the forward is there, and the listener never opens.
  vi.mocked(proxy.openProxyListener).mockClear();
  deps.env!.HATCHABOT_PROXY_PORT = String(served!.port);
  vi.stubEnv('HATCHABOT_PROXY_PORT', String(served!.port));
  await expect(start(deps)).rejects.toThrow(/Cannot verify held-Off startup/);
  expect(proxy.openProxyListener).not.toHaveBeenCalled();
  expect(shim.config()).toEqual(entry);
  expect(offMarks()).toHaveLength(1);
});

it('an Off whose check for a forward to the listener for tailscale serve nothing could keep, not even the mark, says so, and the stop logs the forward (HB-1861, design S99 §4)', async () => {
  const shim = tailscaleShim();
  symlinkSync('/bin/cat', join(dir, 'cat'));
  onTestFinished(() => shim.cleanup());
  vi.stubEnv('HATCHABOT_TAILSCALE_BIN', shim.bin);
  vi.mocked(tailnet.funnelStatus).mockRestore();
  vi.mocked(tailnet.funnelOff).mockRestore();
  vi.spyOn(publicSettings, 'verifyPublicSettingsOff').mockResolvedValue();
  writeFileSync(deps.env!.HATCHABOT_ENV_FILE!, '');
  vi.mocked(proxy.openProxyListener).mockRestore();
  const open = proxy.openProxyListener;
  vi.spyOn(proxy, 'openProxyListener').mockImplementation((app, _port, env, opts) => open(app, 0, env, { peerUser: async () => 0, ownUid: 1000, ...opts }));
  const logged = errorLog();
  running = await start(deps);
  const served = proxy.proxyListenerState()!;
  const hp = SHIM_DNS + ':8443';
  shim.setConfig({ AllowFunnel: { [hp]: true }, Web: { [hp]: { Handlers: { '/': { Proxy: `http://127.0.0.1:${served.port}` } } } } });
  shim.failOff(true);
  // A full disk: the note, the database and the empty mark beside it all refuse.
  vi.spyOn(intent, 'writePublicIntent').mockImplementation(fullDisk);
  vi.spyOn(PublicCleanupStore.prototype, 'keepPublicCleanup').mockImplementation(fullDisk);
  markFault.write = () => fullDisk();
  const off = await running.app.inject({ method: 'POST', url: '/v1/public-access/off' });
  expect(off.json().warning).toMatch(/Nothing could keep the check a start makes for that forward .*: a restart would not refuse while it is there\.$/);
  expect(offMarks()).toEqual([]);
  await running.stop();
  running = undefined;
  expect(logged).toHaveBeenCalledWith({ forwards: [`${hp}/ → http://127.0.0.1:${served.port}`] }, expect.stringMatching(/^public\.private_unkept: /));
});

it.each(['off', 'on'])('a held-Off start whose saved settings read back %s, with no forward to a private listener: lets go of the marks only when off (HB-1861, design S99 §3.6, review 1 #9)', async (saved) => {
  writeFileSync(dbPath + '.public-off-unkept.1234', '');
  writeFileSync(deps.env!.HATCHABOT_ENV_FILE!, saved === 'on' ? 'HATCHABOT_PUBLIC_ACCESS=funnel\n' : '');
  running = await start(deps);
  // Readable, and nothing at a private listener (the start's stand-in for Funnel's listing).
  expect(tailnet.funnelStatus).toHaveBeenCalled();
  const status = (await running.app.inject('/v1/public-access')).json();
  if (saved === 'off') {
    // They held nothing: a Tailscale that is slow at a later boot, or gone, does not refuse every start until an On.
    expect(offMarks()).toEqual([]);
    expect(status.heldOffReason).toBeUndefined();
  } else {
    expect(offMarks()).toHaveLength(1);
    expect(status.heldOffReason).toMatch(/stopped/);
  }
  await running.stop();
  running = undefined;
  expect(offMarks()).toHaveLength(saved === 'off' ? 0 : 1);
});

it.each(['ready', 'pending', 'record', 'unreadable', 'private forward', 'management', 'embed', 'dynamic port', 'private note', 'owner On'])('the doctor checks the closed port without changing Funnel (%s, HB-1761)', async result => {
  const gone = spawnSync(process.execPath, ['-e', '']).pid!;
  const mark = dbPath + '.public-off-unkept.' + gone;
  writeFileSync(mark, '');
  const settings = deps.env!.HATCHABOT_ENV_FILE!;
  writeFileSync(settings, 'HATCHABOT_PUBLIC_ACCESS=funnel\n');
  if (result === 'pending' || result === 'owner On') intent.writePublicIntent({ port: 8092, funnelPort: 8443 }, settings);
  if (result === 'private note') {
    rmSync(mark);
    intent.writePublicIntent({ port: 8092, funnelPort: 8443, verifyPrivate: true }, settings);
  }
  if (result === 'record') {
    const db = new Database(dbPath);
    try { new Store(db).publicCleanup.keepPublicCleanup('[{"port":8092,"funnelPort":8443}]', 'now'); } finally { db.close(); }
  }
  const env = { HATCHABOT_PUBLIC_ACCESS: 'funnel', HATCHABOT_OPS_PORT: result === 'dynamic port' ? '0' : '39011', HATCHABOT_EMBED_PORT: '39013' };
  const destinations: Record<string, string> = { 'private forward': '8080', management: '39011', embed: '39013', 'private note': '39013' };
  const facts = await publicAccessFacts(env, dbPath, 8080, {
    envPath: settings, autoUpgrade: async () => ({ ok: true }),
    funnel: async () => {
      if (result === 'owner On') { rmSync(mark); rmSync(intent.publicIntentPath(settings)); }
      return { readable: result !== 'unreadable', entries: [{ hostPort: 'fixture:10000', port: 10000, targets: [destinations[result] ?? '8092'] }] };
    },
  });
  expect(tailnet.funnelOff).not.toHaveBeenCalled();
  if (result !== 'private note') expect(facts.on).toBe(false);
  const lines = publicAccessLines(facts);
  const advice = lines.map(l => [l.text, l.fix].join(' ')).join(' ');
  if (result === 'private note') expect(advice).toMatch(/held.off startup/i);
  if (result === 'ready') expect(advice).toMatch(/reach on/);
  if (result === 'unreadable') {
    expect(lines).toContainEqual(expect.objectContaining({
      level: 'fail', fix: 'Restore access to tailscale funnel status --json, then restart Hatchabot. Do not delete a mark while Tailscale is only stopped: tailscaled keeps its Funnel settings and restores them when it starts. If you removed Tailscale, remove what it left as well, so that none of /var/lib/tailscale, /var/snap/tailscale, /Library/Tailscale or the Tailscale app is left (on Debian or Ubuntu, sudo apt purge tailscale does it): the next start then finds no Tailscale and goes ahead. The marks are the files beside the database whose names contain .public-off-unkept.; a start lets go of them once the saved settings read back off.',
    }));
  }
  if (['pending', 'record', 'unreadable', 'private forward', 'management', 'embed', 'dynamic port'].includes(result)) {
    expect(advice).not.toMatch(/reach on|turn on public access/i);
    expect(advice).toMatch(/tailscale funnel status|reach off|held.off/i);
  }
});

it.each(['available', 'inaccessible'])('a migrated database opened on another disk finds its sole legacy mark (%s, HB-1761)', async access => {
  const disk = join(dir, 'disk');
  const old = join(dir, 'agentclaw-prod', 'data');
  mkdirSync(disk);
  mkdirSync(old, { recursive: true });
  symlinkSync(disk, join(dir, 'hatchabot-data'));
  const real = join(disk, 'hatchabot.sqlite'), alias = join(old, 'agentclaw.sqlite');
  writeFileSync(real, '');
  symlinkSync(real, alias);
  const legacy = alias + '.public-off-unkept.42';
  writeFileSync(legacy, '');
  if (access === 'inaccessible') markFault.resolve = path => {
    if (path === alias) throw Object.assign(new Error('fixture directory'), { code: 'EACCES' });
  };
  const { opens } = servingPublicly(false);
  running = await start({ ...deps, dbPath: real });
  const look = (await running.app.inject('/v1/public-access')).json();
  expect(look).toMatchObject({ on: false, listening: false });
  if (access === 'inaccessible') expect(look.recovered.warning).toContain('EACCES');
  else {
    expect(look.heldOffReason).toMatch(/stopped/);
    expect(offMark.unkeptOffMarks(real).map(m => m.path)).toEqual([legacy]);
  }
  expect(opens).not.toHaveBeenCalled();
});

it('Reach checks the locked database after its configured alias is retargeted (HB-1761)', async () => {
  const alias = join(dir, 'current.sqlite');
  symlinkSync(dbPath, alias);
  writeFileSync(dbPath + '.public-off-unkept.42', '');
  const register = routes.registerInstallSignIn;
  vi.spyOn(routes, 'registerInstallSignIn').mockImplementation(async (...args) => {
    const signIn = await register(...args);
    rmSync(alias);
    const other = join(dir, 'replacement.sqlite');
    writeFileSync(other, '');
    symlinkSync(other, alias);
    return signIn;
  });
  const { opens } = servingPublicly(false);
  running = await start({ ...deps, dbPath: alias });
  expect((await running.app.inject('/v1/public-access')).json().heldOffReason).toMatch(/stopped/);
  expect(opens).not.toHaveBeenCalled();
});

it.each(['boot-stamped', 'legacy', 'partial release'])('a crash with a held-Off mark (%s) keeps consecutive starts off until a confirmed On clears it (HB-1761)', async format => {
  const { opens, enable, settings } = servingPublicly(false);
  const alias = join(dir, 'old.sqlite');
  symlinkSync(dbPath, alias);
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import { writeFileSync } from 'node:fs';
    import { markUnkeptOff } from './src/ops/publicOffMark.ts';
    const [alias, format] = process.argv.slice(1);
    if (format !== 'legacy' && !markUnkeptOff(alias)) process.exit(1);
    if (format !== 'boot-stamped') writeFileSync(alias + '.public-off-unkept.' + process.pid, '');
    process.kill(process.pid, 'SIGKILL');
  `, alias, format], { env: { HOME: dir, PATH: pathEntry(dir) } });
  expect(child.signal, child.stderr.toString()).toBe('SIGKILL');
  const paths = () => offMark.unkeptOffMarks(dbPath).map(m => m.path);
  const count = format === 'partial release' ? 2 : 1;
  if (format !== 'legacy') expect(offMarks()).toHaveLength(1);
  const released = vi.fn();
  const hold = publicStartup.holdForPublicRecovery;
  vi.spyOn(publicStartup, 'holdForPublicRecovery').mockImplementation(server => {
    const release = hold(server);
    return noPendingSwitch => { released(noPendingSwitch); release(noPendingSwitch); };
  });
  for (let i = 0; i < 2; i++) {
    running = await start(deps);
    expect(opens).not.toHaveBeenCalled();
    expect(released).not.toHaveBeenCalledWith(true);
    expect(running.publicAccess.status()).toMatchObject({ on: false, serving: false, listening: false });
    const status = await running.app.inject('/v1/public-access');
    expect(status.json().heldOffReason).toMatch(/stopped.*turn on public access/i);
    expect((await doctorOnPublicAccess()).some(l => /stopped/.test(l.text) && /hatchabot reach on/.test(l.fix ?? ''))).toBe(true);
    expect(paths()).toHaveLength(count);
    if (!i) { await running.stop(); running = undefined; }
  }
  const on = (confirm: boolean) => running!.app.inject({ method: 'POST', url: '/v1/public-access/on', payload: { confirm } });
  expect((await on(false)).statusCode).toBe(400);
  expect((await on(true)).json().error).toMatch(/^Not yet:/);
  expect(paths()).toHaveLength(count);
  expect(enable).not.toHaveBeenCalled();
  const allowFixtureOn = (gate: StartedApp['publicAccess']) => {
    vi.spyOn(gate, 'evaluate').mockResolvedValue([]);
    const status = gate.status;
    vi.spyOn(gate, 'status').mockImplementation(() => ({ ...status(), serving: gate.config().on }));
    vi.spyOn(gate, 'syncListener').mockResolvedValue({ listening: true });
    vi.spyOn(gate, 'readyToServe').mockReturnValue(true);
  };
  allowFixtureOn(running!.publicAccess);
  vi.spyOn(tailnet, 'funnelPreflight').mockResolvedValue({ ok: true, missing: [] });
  enable.mockResolvedValue({ ok: true, url: 'https://house.example:8443' });
  vi.mocked(intent.clearPublicIntent).mockRestore();
  const unlinks: string[] = [];
  markFault.unlink = path => {
    expect(intent.readPublicIntent(settings)).toBeDefined();
    unlinks.push(path);
    if (unlinks.length === count) throw Object.assign(new Error('fixture unlink'), { code: 'EACCES' });
  };
  vi.spyOn(publicSettings, 'verifyPublicSettingsOff').mockResolvedValue();
  expect((await on(true)).json().error).toMatch(/Remove held-Off mark \(EACCES\)/);
  expect(running!.publicAccess.config().on).toBe(false);
  expect(paths()).toHaveLength(1);
  if (format === 'legacy') {
    await running!.stop();
    running = await start({ ...deps, dbPath: alias });
    expect(running.publicAccess.status()).toMatchObject({ on: false, serving: false, listening: false });
    expect((await running.app.inject('/v1/public-access')).json().heldOffReason).toMatch(/stopped/i);
    allowFixtureOn(running.publicAccess);
  }
  let crashNote: Buffer | undefined;
  const clear = intent.clearPublicIntent;
  vi.spyOn(intent, 'clearPublicIntent').mockImplementation((...args) => {
    expect(paths()).toEqual([]);
    crashNote = readFileSync(intent.publicIntentPath(settings));
    clear(...args);
  });
  expect((await on(true)).json()).toMatchObject({ turnedOn: true });
  expect(paths()).toEqual([]);
  const attempts = unlinks.length;
  expect((await on(true)).json()).toMatchObject({ alreadyOn: true });
  expect(unlinks).toHaveLength(attempts);
  expect(enable).toHaveBeenCalledTimes(2);
  expect((await running!.app.inject('/v1/public-access')).json().heldOffReason).toBeUndefined();
  await running!.stop();
  running = undefined;
  if (format === 'boot-stamped') {
    // Resume from the files at the last successful unlink, before the note was cleared.
    writeFileSync(intent.publicIntentPath(settings), crashNote!);
    const port = 8092;
    vi.mocked(tailnet.funnelStatus).mockResolvedValue({ readable: true, entries: [{ hostPort: 'fixture:8443', port: 8443, targets: [String(port)] }] });
    vi.mocked(tailnet.funnelOff).mockResolvedValue({ ok: false });
    await expect(start({ ...deps, port })).rejects.toThrow(/Cannot verify held-Off startup/);
    expect(opens).not.toHaveBeenCalled();
  } else {
    running = await start(deps);
    expect(opens).toHaveBeenCalledTimes(1);
  }
});

it('the doctor says an Off nothing could keep is held by the running Hatchabot, and stops saying so once it is kept (HB-1726)', async () => {
  const { store, app } = await offOnAFullDisk(true);
  expect(offMarks()).toEqual([basename(offMark.offMarkPath(dbPath))]);
  let lines = await doctorOnPublicAccess();
  expect(lines.filter((l) => l.level === 'fail')).toEqual([{
    level: 'fail', text: expect.stringContaining(`A held-Off mark names process ${process.pid}`),
    fix: expect.stringMatching(/cleanup is incomplete.*reach off.*stopped holder.*Turn on/i),
  }]);
  // Not "on", and never the advice to turn it on, which the service refuses while it holds the Off.
  expect(lines.filter((l) => /Public access is on|Public access is ON/.test(l.text) || l.fix?.includes('hatchabot reach on'))).toEqual([]);
  // A look that still keeps nothing leaves the mark as it is.
  await app.inject('/v1/public-access');
  expect(offMarks()).toHaveLength(1);
  // The database has room again: the next look keeps the Off there, and the mark goes with the hold.
  store.mockRestore();
  expect((await app.inject('/v1/public-access')).json().recovered.warning).not.toMatch(/Nothing could keep/);
  expect(offMarks()).toEqual([]);
  lines = await doctorOnPublicAccess();
  expect(lines.filter((l) => /holds public access off|stopped before it could finish/.test(l.text))).toEqual([]);
  expect(lines.filter((l) => /^Turning public access off has not finished/.test(l.text))).toHaveLength(1);
});

it('an Off the stop could not keep leaves its mark for the doctor, and the next start honours it, saying so (HB-1726)', async () => {
  const logged = errorLog();
  await offOnAFullDisk(true);
  await running!.stop();
  running = undefined;
  expect(logged).toHaveBeenCalledWith(...offUnkept);
  expect(offMarks()).toEqual([basename(offMark.offMarkPath(dbPath))]);
  warn.mockClear();
  running = await start(deps);
  expect(offMarks()).toEqual([basename(offMark.offMarkPath(dbPath))]);
  expect(warn).toHaveBeenCalledWith({ marks: 1 }, expect.stringMatching(/^public\.off_held: /));
  expect(running.publicAccess.status()).toMatchObject({ on: false, listening: false });
});

it('the doctor explains how to restore access after a holder stopped (HB-1726)', async () => {
  const gone = spawnSync(process.execPath, ['-e', '']).pid!;
  writeFileSync(`${dbPath}.public-off-unkept.${gone}`, '');
  // Not a mark: another file of the same start, or a name with no process in it.
  writeFileSync(`${dbPath}.public-off-unkept.x`, '');
  const facts = await publicAccessFacts({ HATCHABOT_PUBLIC_ACCESS: 'funnel' }, dbPath, 8080,
    { autoUpgrade: async () => ({ ok: true }), funnel: async () => ({ readable: true, entries: [] }), envPath: deps.env!.HATCHABOT_ENV_FILE });
  expect(facts.offUnkept).toEqual({ pid: gone, running: false });
  const lines = publicAccessLines(facts);
  expect(lines).toContainEqual({
    level: 'warn', text: expect.stringContaining(`Hatchabot (process ${gone}) stopped before it could finish turning public access off`),
    fix: expect.stringMatching(/Turn on public access.*private address.*hatchabot reach on/),
  });
  expect(lines.some(l => /Public access is ON/.test(l.text))).toBe(false);
});

it('the doctor takes a mark written before this machine started for a process that stopped, whatever runs with its id now (HB-1726 review 1)', async () => {
  // This process runs, as anything that has the id of a process from before the boot may.
  const mark = `${dbPath}.public-off-unkept.${process.pid}`;
  writeFileSync(mark, '');
  const look = async () => (await publicAccessFacts({ HATCHABOT_PUBLIC_ACCESS: 'funnel' }, dbPath, 8080,
    { autoUpgrade: async () => ({ ok: true }), funnel: async () => ({ readable: true, entries: [] }), envPath: deps.env!.HATCHABOT_ENV_FILE })).offUnkept;
  expect(await look()).toEqual({ pid: process.pid, running: true });
  const beforeBoot = (Date.now() - uptime() * 1000) / 1000 - 3600;
  utimesSync(mark, beforeBoot, beforeBoot);
  expect(await look()).toEqual({ pid: process.pid, running: false });
});

it.each(['off', 'funnel'])('the doctor shows a potentially reused PID with settings saved %s (HB-1726)', async saved => {
  writeFileSync(`${dbPath}.public-off-unkept.${process.pid}`, '');
  const facts = await publicAccessFacts({ HATCHABOT_PUBLIC_ACCESS: saved }, dbPath, 8080,
    { autoUpgrade: async () => ({ ok: true }), funnel: async () => ({ readable: true, entries: [] }), envPath: deps.env!.HATCHABOT_ENV_FILE });
  expect(facts.on).toBe(false);
  expect(facts.offUnkept).toEqual({ pid: process.pid, running: true });
  expect(publicAccessLines(facts)).toContainEqual(expect.objectContaining({
    text: expect.stringMatching(/PID.*may have been reassigned/),
    fix: expect.stringMatching(/cleanup is incomplete.*reach off.*stopped holder.*Turn on/i),
  }));
  expect(publicAccessLines(facts).some(l => /^Public access: off/.test(l.text))).toBe(false);
});

it('an Off nothing could keep brings every target, and which were verified gone, to the record a look writes (HB-1722)', async () => {
  const { published, remove, store, app } = await offOnAFullDisk(false);
  // Hatchabot's own forward went (verified). Since, another service is published at that HTTPS port, and Hatchabot's address moved to 10000.
  expect([...published]).toEqual([]);
  published.set(8443, 3000);
  vi.stubEnv('HATCHABOT_PUBLIC_FUNNEL_PORT', '10000');
  store.mockRestore();
  remove.mockClear();
  expect((await app.inject('/v1/public-access')).json().recovered.warning).toMatch(/^Public cleanup is incomplete\. Clear public settings \(ENOSPC\)\./);
  // Verified gone: only what lands on the public listener is removed there, so the other service stays.
  expect(remove.mock.calls).toEqual([[8092, 8443, verifiedCleanup], [8092, 10000, unhandedCleanup]]);
  expect([...published]).toEqual([[8443, 3000]]);
  expect(JSON.parse(heldCleanup() as string)).toEqual([{ port: 8092, funnelPort: 8443, verified: true }, { port: 8092, funnelPort: 10000, verified: true }]);
});

it('the stop gives an Off nothing could keep five seconds of its time at most, while the settings write hangs (HB-1722)', async () => {
  const logged = errorLog();
  await offOnAFullDisk(true);
  // The settings folder answers nothing at all (a hung mount).
  vi.mocked(tailnet.unsetEnvVar).mockReturnValue(new Promise(() => {}));
  const realTimeout = globalThis.setTimeout;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  let stopped = false;
  const stopping = running!.stop().then(() => { stopped = true; });
  running = undefined;
  await vi.advanceTimersByTimeAsync(4_900);
  expect(stopped).toBe(false);
  // Well inside the stop's own ten seconds: the drain's checkpoint and the database's close still get theirs.
  await vi.advanceTimersByTimeAsync(200);
  await Promise.race([stopping, new Promise((_, fail) => realTimeout(() => fail(new Error('still stopping after 5.1 s of its time')), 2_000))]);
  expect(logged).toHaveBeenCalledWith(...offUnkept);
});

it('the stop lets a readback of the saved settings that outlasts their five seconds finish, and takes its answer: nothing is said of a restart reopening (HB-1750)', async () => {
  const logged = errorLog();
  const { settings } = await offOnAFullDisk(true);
  writeFileSync(settings, '');
  // The write fails at once (a full disk); the readback answers only when let (a loaded machine).
  const reading = latch(), answer = latch();
  const verify = vi.spyOn(publicSettings, 'verifyPublicSettingsOff').mockImplementation(async () => { reading.release(); await answer.wait; });
  const realTimeout = globalThis.setTimeout;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  let stopped = false;
  const stopping = running!.stop().then(() => { stopped = true; });
  running = undefined;
  await reading.wait;
  // The reader itself is given all the stop's ten seconds but the quarter kept for the checkpoint and the close, not its own four.
  expect(verify).toHaveBeenCalledWith(settings, process.platform, process.execPath, 7_500);
  // Past the five seconds the write may take, well inside the stop's ten.
  await vi.advanceTimersByTimeAsync(6_000);
  expect(stopped).toBe(false);
  expect(logged).not.toHaveBeenCalledWith(...offUnkept);
  answer.release();
  await Promise.race([stopping, new Promise((_, fail) => realTimeout(() => fail(new Error('still stopping once the readback answered')), 10_000))]);
  expect(logged).not.toHaveBeenCalledWith(...offUnkept);
  expect(heldCleanup()).toBeNull();
});

/**
 * The stop's checkpoint from the next start on: a stand-in that takes `ms` of
 * the faked clock unless the stop's deadline cuts it off. Says whether it ran
 * to its end.
 */
function slowCheckpoint(ms: number) {
  const seen = { done: false, cut: false };
  vi.spyOn(databaseShutdown, 'registerDatabaseShutdown').mockImplementation((owner, db) =>
    registerDatabaseShutdown(owner, db, (_path, _lockWaitMs, signal) => new Promise<void>((resolve) => {
      const timer = setTimeout(() => { seen.done = true; resolve(); }, ms);
      signal.addEventListener('abort', () => { clearTimeout(timer); seen.cut = true; resolve(); });
    })));
  return seen;
}

it('the stop gives up a readback of the saved settings that never answers when only its reserve is left: it says a restart can reopen, and a checkpoint of two seconds still ends inside the deadline (HB-1750 review 1)', async () => {
  const logged = errorLog();
  const checkpoint = slowCheckpoint(2_000);
  await offOnAFullDisk(true);
  const reading = latch();
  vi.spyOn(publicSettings, 'verifyPublicSettingsOff').mockImplementation(async () => { reading.release(); await new Promise(() => {}); });
  const realTimeout = globalThis.setTimeout;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  let stopped = false;
  const stopping = running!.stop().then(() => { stopped = true; });
  running = undefined;
  await reading.wait;
  await vi.advanceTimersByTimeAsync(7_400);
  expect(stopped).toBe(false);
  expect(logged).not.toHaveBeenCalledWith(...offUnkept);
  // At seven and a half seconds, a quarter of the stop's ten left: given up, and said.
  await vi.advanceTimersByTimeAsync(200);
  expect(logged).toHaveBeenCalledWith(...offUnkept);
  expect(checkpoint).toEqual({ done: false, cut: false });
  // The checkpoint takes two seconds of the two and a half kept for it and the close.
  await vi.advanceTimersByTimeAsync(2_000);
  await Promise.race([stopping, new Promise((_, fail) => realTimeout(() => fail(new Error('still stopping after the checkpoint')), 10_000))]);
  expect(checkpoint).toEqual({ done: true, cut: false });
  expect(logged).not.toHaveBeenCalledWith(expect.objectContaining({ service: 'drain' }), expect.anything());
});

it('the stop gives a readback of the saved settings what is left but the reserve after a settings write that took two seconds: one that never answers is given up at seven and a half seconds (HB-1750 review 2)', async () => {
  const logged = errorLog();
  const { settings } = await offOnAFullDisk(true);
  const reading = latch();
  const verify = vi.spyOn(publicSettings, 'verifyPublicSettingsOff').mockImplementation(async () => { reading.release(); await new Promise(() => {}); });
  const realTimeout = globalThis.setTimeout;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  // The write fails after two seconds (a lock held, a loaded disk): inside its five.
  vi.mocked(tailnet.unsetEnvVar).mockImplementation(() => new Promise(r => setTimeout(() => r({ ok: false, code: 'ENOSPC' }), 2_000)));
  let stopped = false;
  const stopping = running!.stop().then(() => { stopped = true; });
  running = undefined;
  await vi.advanceTimersByTimeAsync(2_000);
  await reading.wait;
  // Ten seconds, two and a half kept, two taken by the write.
  expect(verify).toHaveBeenCalledWith(settings, process.platform, process.execPath, 5_500);
  await vi.advanceTimersByTimeAsync(5_400);
  expect(stopped).toBe(false);
  expect(logged).not.toHaveBeenCalledWith(...offUnkept);
  await vi.advanceTimersByTimeAsync(200);
  await Promise.race([stopping, new Promise((_, fail) => realTimeout(() => fail(new Error('still stopping at seven and a half seconds')), 10_000))]);
  expect(logged).toHaveBeenCalledWith(...offUnkept);
  expect(logged).not.toHaveBeenCalledWith(expect.objectContaining({ service: 'drain' }), expect.anything());
});

/** A step of the stop before the settings' (a slow Docker call to a runner), from the next start on: it holds the drain until let. */
function heldDrain() {
  const drained = latch();
  vi.spyOn(databaseShutdown, 'registerDatabaseShutdown').mockImplementation((owner, db) => {
    owner.onStop('fixture slow step', () => drained.wait);
    registerDatabaseShutdown(owner, db, async () => {});
  });
  return drained;
}

it.each([
  ['the readback', false],
  ['a settings write that hangs', true],
] as const)('after a drain that took six of the stop\'s ten seconds, %s is given only what is left but the reserve, and the stop says a restart can reopen before its deadline (HB-1750 review 1)', async (_, hangs) => {
  const logged = errorLog();
  const drained = heldDrain();
  const { settings } = await offOnAFullDisk(true);
  const reading = latch();
  const verify = vi.spyOn(publicSettings, 'verifyPublicSettingsOff').mockImplementation(async () => { reading.release(); await new Promise(() => {}); });
  if (hangs) vi.mocked(tailnet.unsetEnvVar).mockReturnValue(new Promise(() => {}));
  const realTimeout = globalThis.setTimeout;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  let stopped = false;
  const stopping = running!.stop().then(() => { stopped = true; });
  running = undefined;
  await vi.advanceTimersByTimeAsync(6_000);
  expect(stopped).toBe(false);
  drained.release();
  // Four seconds left, half of them kept: two for the write, or for the reader.
  if (!hangs) {
    await reading.wait;
    expect(verify).toHaveBeenCalledWith(settings, process.platform, process.execPath, 2_000);
  }
  await vi.advanceTimersByTimeAsync(1_900);
  expect(stopped).toBe(false);
  expect(logged).not.toHaveBeenCalledWith(...offUnkept);
  await vi.advanceTimersByTimeAsync(200);
  await Promise.race([stopping, new Promise((_, fail) => realTimeout(() => fail(new Error('still stopping at eight seconds')), 10_000))]);
  expect(logged).toHaveBeenCalledWith(...offUnkept);
  if (hangs) expect(verify).not.toHaveBeenCalled();
  expect(logged).not.toHaveBeenCalledWith(expect.objectContaining({ service: 'drain' }), expect.anything());
});

it('after a drain that took eight of the stop\'s ten seconds, settings already off are read back in the half of what is left kept for them, and the Off is let go: nothing is said of a restart reopening (HB-1750 review 2)', async () => {
  const logged = errorLog();
  const drained = heldDrain();
  const { settings } = await offOnAFullDisk(true);
  // The owner emptied the settings file by hand; the reader finds it clear in thirty milliseconds.
  writeFileSync(settings, '');
  const verify = vi.spyOn(publicSettings, 'verifyPublicSettingsOff').mockImplementation(async (path) => {
    await new Promise(r => setTimeout(r, 30));
    if (/^HATCHABOT_PUBLIC_ACCESS=funnel/m.test(readFileSync(path, 'utf8'))) throw new Error('fixture: still funnel');
  });
  const realTimeout = globalThis.setTimeout;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const stopping = running!.stop();
  running = undefined;
  await vi.advanceTimersByTimeAsync(8_000);
  drained.release();
  await vi.advanceTimersByTimeAsync(100);
  await Promise.race([stopping, new Promise((_, fail) => realTimeout(() => fail(new Error('still stopping after the readback answered')), 10_000))]);
  // Two seconds left: one kept for the checkpoint and the close, one for the settings.
  expect(verify).toHaveBeenCalledWith(settings, process.platform, process.execPath, 1_000);
  expect(logged).not.toHaveBeenCalledWith(...offUnkept);
  expect(logged).not.toHaveBeenCalledWith(expect.objectContaining({ service: 'drain' }), expect.anything());
});

it.each(['controlled bind', 'loopback bind'])('serializes Off with the startup listener probe and leaves the listener closed (%s)', async bind => {
  vi.stubEnv('HATCHABOT_PUBLIC_ACCESS', 'funnel');
  writeFileSync(deps.env!.HATCHABOT_ENV_FILE!, '');
  vi.spyOn(publicSettings, 'verifyPublicSettingsOff').mockResolvedValue();
  const probe = latch(), resume = latch(), arrived = latch();
  let app!: FastifyInstance, listening = false, port: number | undefined;
  prepareHttp = server => {
    app = server;
    app.addHook('preHandler', async req => { if (req.url === '/v1/public-access/off') arrived.release(); });
    vi.spyOn(app, 'listen').mockImplementation(async () => '');
  };
  const register = publicGate.registerPublicAccess;
  vi.spyOn(publicGate, 'registerPublicAccess').mockImplementation((...args) => {
    const gate = register(...args);
    gate.setProbes({ autoUpgrade: async () => { probe.release(); await resume.wait; return { ok: true }; } });
    const open = gate.syncListener;
    gate.syncListener = async () => {
      if (bind === 'loopback bind') {
        const result = await open(0);
        expect(result.listening, result.error).toBe(true);
        port = result.port;
        return result;
      }
      await gate.evaluate();
      listening = true;
      return { listening };
    };
    if (bind === 'controlled bind') gate.stopListener = async () => { listening = false; };
    return gate;
  });
  const boot = start(deps);
  await Promise.race([probe.wait, boot.then(() => { throw new Error('Startup skipped its probe'); })]);
  const off = app.inject({ method: 'POST', url: '/v1/public-access/off' }).then(r => r.statusCode);
  try {
    await arrived.wait;
    expect(await Promise.race([off, new Promise(resolve => setImmediate(() => resolve('waiting')))])).toBe('waiting');
    expect(tailnet.unsetEnvVar).not.toHaveBeenCalled();
  } finally {
    resume.release();
    running = await boot;
    await off;
  }
  expect(await off).toBe(200);
  expect(listening).toBe(false);
  expect(running.publicAccess.status().listening).toBe(false);
  if (port) await expect(request(`http://127.0.0.1:${port}/healthz`)).rejects.toThrow();
});

it('starts the public listener once on a healthy restart with no pending switch', async () => {
  vi.stubEnv('HATCHABOT_PUBLIC_ACCESS', 'funnel');
  writeFileSync(deps.env!.HATCHABOT_ENV_FILE!, 'HATCHABOT_AUTH=accounts\nHATCHABOT_PUBLIC_ACCESS=funnel\nHATCHABOT_PUBLIC_ACCESS_URL=https://house.example:8443\n');
  vi.stubEnv('HATCHABOT_PUBLIC_ACCESS_URL', 'https://house.example:8443');
  vi.stubEnv('HATCHABOT_AUTH', 'accounts');
  vi.stubEnv('HATCHABOT_PUBLIC_INVITED_ONLY', '1');
  const db = new Database(dbPath);
  const store = new Store(db);
  addLocalOwner(store);
  store.accounts.insertSecondFactor({ id: 'made-up-factor', ownerId: 'acct-sam', kind: 'totp', data: 'fixture', confirmed: true });
  db.close();
  Object.assign(deps.env!, { HATCHABOT_AUTH: 'accounts', HATCHABOT_PUBLIC_ACCESS: 'funnel', HATCHABOT_PUBLIC_ACCESS_URL: process.env.HATCHABOT_PUBLIC_ACCESS_URL });
  expect(existsSync(intent.publicIntentPath())).toBe(false);
  const register = publicGate.registerPublicAccess;
  let bound: number | undefined, result: unknown;
  const opens = vi.fn();
  vi.spyOn(publicGate, 'registerPublicAccess').mockImplementation((...args) => {
    const gate = register(...args), open = gate.syncListener;
    gate.syncListener = async () => {
      opens();
      gate.setProbes({ autoUpgrade: async () => ({ ok: true }), funnelOnPrivatePort: async () => false });
      const r = await open(0);
      result = r;
      bound = r.port;
      return r;
    };
    return gate;
  });
  running = await start(deps);
  expect(opens).toHaveBeenCalledTimes(1);
  expect(running.publicAccess.status().listening, JSON.stringify(result)).toBe(true);
  expect(running.publicAccess.status()).toMatchObject({ serving: true, url: 'https://house.example:8443' });
  await running.app.ready();
  expect((await request(`http://127.0.0.1:${bound}/healthz`)).status).toBe(200);
  expect(tailnet.funnelOff).not.toHaveBeenCalled();
});

it('tells the machine\'s owner once, across restarts, of another program public at the public address\'s port, and changes nothing (HB-2109)', async () => {
  const shim = tailscaleShim();
  symlinkSync('/bin/cat', join(dir, 'cat')); // The shim reads its fixture JSON with cat on the isolated PATH.
  onTestFinished(() => shim.cleanup());
  const at = `${SHIM_DNS}:8443`;
  const listing = { TCP: { 8443: { HTTPS: true } }, AllowFunnel: { [at]: true }, Web: { [at]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:8092' }, '/photos': { Proxy: 'http://127.0.0.1:2342' } } } } };
  shim.setConfig(listing);
  const env = { HATCHABOT_AUTH: 'accounts', HATCHABOT_PUBLIC_ACCESS: 'funnel', HATCHABOT_PUBLIC_ACCESS_URL: `https://${at}`, HATCHABOT_TAILSCALE_BIN: shim.bin };
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  Object.assign(deps.env!, env);
  writeFileSync(deps.env!.HATCHABOT_ENV_FILE!, Object.entries(env).map(([name, value]) => `${name}=${value}\n`).join(''));
  const db = new Database(dbPath);
  addLocalOwner(new Store(db));
  db.close();
  const register = publicGate.registerPublicAccess;
  vi.spyOn(publicGate, 'registerPublicAccess').mockImplementation((...args) => Object.assign(register(...args), { syncListener: async () => ({ listening: true }) }));
  const notices = () => { const d = new Database(dbPath, { readonly: true }); try { return d.prepare("SELECT owner_id, text FROM security_notices WHERE kind = 'public.beside'").all(); } finally { d.close(); } };
  const said = () => warn.mock.calls.filter(([m]) => typeof m === 'string' && m.startsWith(`public.beside: Tailscale Funnel publishes ${at}/photos → http://127.0.0.1:2342 at the same port`)).length;
  running = await start(deps);
  await vi.waitFor(() => expect(said(), JSON.stringify(warn.mock.calls)).toBe(1), { timeout: 10_000 });
  await vi.waitFor(() => expect(notices()).toEqual([{ owner_id: 'acct-sam', text: expect.stringContaining(`${at}/photos`) }]), { timeout: 10_000 });
  await running.stop();
  running = await start(deps);
  await vi.waitFor(() => expect(said()).toBe(2), { timeout: 10_000 });
  await running.stop();
  expect(notices()).toHaveLength(1);
  expect(shim.config()).toEqual(listing);
  // More of them than a notice holds: their number and where they are named, never a command cut short.
  for (const n of [1, 2, 3, 4, 5]) Object.assign(listing.Web[at]!.Handlers, { [`/album-${n}`]: { Proxy: `http://127.0.0.1:234${n}` } });
  shim.setConfig(listing);
  running = await start(deps);
  await vi.waitFor(() => expect(notices().at(-1)).toEqual({ owner_id: 'acct-sam', text: expect.stringMatching(/^6 paths of other programs are on the internet .* hatchabot reach status names them, with the commands that move them\.$/) }), { timeout: 10_000 });
  await running.stop();
});

it('uses the bound port for reach and the Funnel safeguard', async () => {
  prepareHttp = (app) => {
    vi.spyOn(app, 'listen').mockImplementation(async () => {
      vi.spyOn(app.server, 'address').mockReturnValue({ address: '127.0.0.1', family: 'IPv4', port: 37583 });
      return '';
    });
  };
  running = await start(deps);
  await checkPrivatePort(running);
  const gate = running.publicAccess;
  vi.spyOn(gate, 'evaluate').mockResolvedValue([]);
  vi.spyOn(gate, 'syncListener').mockResolvedValue({ listening: true });
  vi.spyOn(tailnet, 'funnelPreflight').mockResolvedValue({ ok: true, missing: [] });
  vi.spyOn(intent, 'writePublicIntent').mockImplementation(() => {});
  const publish = vi.spyOn(tailnet, 'funnelOn').mockResolvedValue({ ok: false, error: 'fixture stop' });
  const result = await running.app.inject({ method: 'POST', url: '/v1/public-access/on', payload: { confirm: true } });
  expect(result.statusCode).toBe(409);
  expect(result.json().error).toBe('Turn on Funnel (EIO)');
  expect(publish.mock.calls[0]![2]).toBe((running.app.server.address() as AddressInfo).port);
});

it.each(['service construction', 'web registration'])('stops the production service timers when %s fails', async (stage) => {
  vi.stubEnv('VITEST', undefined);
  vi.stubEnv('NODE_ENV', 'production');
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
  const intervals = vi.spyOn(globalThis, 'setInterval');
  if (stage === 'service construction') {
    vi.spyOn(agentApps, 'createAppsAndSources').mockImplementation(() => { throw new Error('fixture factory failed'); });
  }
  const message = stage === 'service construction' ? 'fixture factory failed' : 'upgraded.js is missing';
  await expect(start({ ...deps, webIndexPath: join(dir, 'index.html') })).rejects.toThrow(message);
  // The backup service reached its recurring restore drill before the failure.
  expect(intervals.mock.calls.some(([, ms]) => ms === 15 * 60_000)).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
  lock.holdInstanceLock(dbPath, 0).release();
});

it('drains a failed snapshot constructor before the backup service returns', async () => {
  vi.stubEnv('VITEST', undefined);
  vi.stubEnv('NODE_ENV', 'production');
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
  vi.spyOn(snapshots, 'createAgentSnapshots').mockImplementation(() => { throw new Error('snapshot build failed'); });
  await expect(start(deps)).rejects.toThrow('snapshot build failed');
  expect(vi.getTimerCount()).toBe(0);
  lock.holdInstanceLock(dbPath, 0).release();
});

it.each(['cancel', 'complete'])('starts ledger backfill and memory scheduling only after the final route can %s', async outcome => {
  vi.stubEnv('VITEST', undefined);
  vi.stubEnv('NODE_ENV', 'production');
  const w = testWorld();
  const shutdown = installAppShutdown(w.f);
  const backfill = vi.spyOn(ledger, 'backfillModelLedger');
  const schedule = vi.spyOn(embedder, 'scheduleEmbedderBoot');
  const lastRoute = vi.fn();
  w.f.addHook('onRoute', route => {
    if (route.url !== '/join/:code' || route.method !== 'GET') return;
    lastRoute();
    if (outcome === 'cancel') void shutdown.stop();
  });
  try {
    const registration = w.register({ shutdown, webJoinPath: join(import.meta.dirname, '..', 'web', 'join.html') });
    if (outcome === 'cancel') await expect(registration).rejects.toThrow('Hatchabot is stopping');
    else await registration;
    expect(lastRoute).toHaveBeenCalledOnce();
    for (const job of [backfill, schedule]) {
      if (outcome === 'cancel') expect(job).not.toHaveBeenCalled();
      else {
        expect(job).toHaveBeenCalledOnce();
        expect(job.mock.invocationCallOrder[0]).toBeGreaterThan(lastRoute.mock.invocationCallOrder[0]!);
      }
    }
  } finally {
    await shutdown.stop();
    for (const stop of schedule.mock.results) if (stop.type === 'return') stop.value();
    w.db.close();
  }
});

it('drains failed registration inside a plugin while the host keeps serving', async () => {
  const host = testWorld();
  const close = vi.spyOn(host.f, 'close');
  host.f.get('/host', async () => 'available');
  host.f.register(async plugin => {
    const w = testWorld({ app: plugin, db: host.db });
    await expect(w.register({ webIndexPath: join(dir, 'index.html') })).rejects.toThrow('upgraded.js is missing');
  });
  try {
    await host.f.ready();
    expect(close).not.toHaveBeenCalled();
    expect((await host.f.inject('/host')).payload).toBe('available');
  } finally { await host.f.close(); host.db.close(); }
});

it.each(['normal shutdown', 'late registration failure'])('stops every owned service once on %s', async stage => {
  const w = testWorld();
  const siblingUpgrade = () => {};
  w.f.server.on('upgrade', siblingUpgrade);
  const originalListeners = w.f.server.listeners('upgrade');
  const stops = new Map<string, ReturnType<typeof vi.fn>>();
  const observe = (name: string, service: { stop(): void }) => {
    const stop = vi.fn(service.stop.bind(service));
    vi.spyOn(service, 'stop').mockImplementation(stop);
    stops.set(name, stop);
  };
  const build = consoles.createConsoles;
  vi.spyOn(consoles, 'createConsoles').mockImplementation((...args) => {
    const service = build(...args);
    observe('consoles', service);
    for (const child of ['gateway', 'browsers', 'panels'] as const) observe(child, service[child]);
    return service;
  });
  const buildLifecycle = lifecycle.createAgentLifecycle;
  vi.spyOn(lifecycle, 'createAgentLifecycle').mockImplementation(deps => {
    for (const part of ['rebuilds', 'queue', 'power'] as const) observe(part, deps[part]);
    return buildLifecycle(deps);
  });
  const buildMemory = memory.createAgentMemory;
  vi.spyOn(memory, 'createAgentMemory').mockImplementation(deps => {
    const service = buildMemory(deps);
    observe('proposals', service.proposals);
    return service;
  });
  const registerStops = AppShutdown.prototype.stopServices;
  vi.spyOn(AppShutdown.prototype, 'stopServices').mockImplementation(function (this: AppShutdown, services) {
    for (const [name, service] of Object.entries(services)) observe(name, service);
    registerStops.call(this, services);
  });
  if (stage === 'late registration failure') w.f.addHook('onRoute', route => {
    if (route.url === '/join/:code') throw new Error('final route failed');
  });
  try {
    const registration = w.register({ webJoinPath: join(import.meta.dirname, '..', 'web', 'join.html') });
    if (stage === 'normal shutdown') await (await registration).stop();
    else await expect(registration).rejects.toThrow('final route failed');
    expect(w.f.server.listeners('upgrade')).toEqual(originalListeners);
    expect([...stops.keys()].sort()).toEqual([
      'lifecycle', 'queue', 'rebuilds', 'power', 'reach', 'files', 'settings', 'channels', 'backups', 'consoles', 'gateway', 'browsers', 'panels',
      'machines', 'usage', 'schedules', 'google', 'hatchabotAgent', 'health', 'machineSettings', 'skills',
      'memorySearch', 'history', 'proposals', 'accounts', 'hibernation', 'bootPinSweep',
    ].sort());
    for (const [name, stop] of stops) expect(stop, name).toHaveBeenCalledTimes(1);
    await w.f.close();
    for (const [name, stop] of stops) expect(stop, name).toHaveBeenCalledTimes(1);
  } finally { await w.f.close(); w.db.close(); }
});

it('drains a failed registration when it created its own shutdown owner', async () => {
  vi.stubEnv('VITEST', undefined);
  vi.stubEnv('NODE_ENV', 'production');
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
  const w = testWorld();
  w.f.get('/before', async () => 'before');
  try {
    await expect(w.register({ webIndexPath: join(dir, 'index.html') })).rejects.toThrow('upgraded.js is missing');
    expect(vi.getTimerCount()).toBe(0);
    w.f.get('/after', async () => 'after');
    for (const route of ['before', 'after']) expect((await w.f.inject('/' + route)).payload).toBe(route);
    vi.spyOn(embedder.EmbedderService.prototype, 'enabled', 'get').mockReturnValue(true);
    const syncKeys = vi.spyOn(embedder.EmbedderService.prototype, 'syncKeys').mockImplementation(() => {});
    w.store.insertAgent({ id: 'fixture', ownerId: 'owner', name: 'Fixture', slug: 'fixture', state: 'STOPPED',
      aiProfileId: 'profile', hostId: 'host-local-default', persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now' });
    w.store.setEmbedToken('fixture', 'fixture-hash', null);
    w.store.setAgentState('fixture', 'ARCHIVED');
    expect(w.store.embedTokenHost('fixture')).toBeUndefined();
    expect(syncKeys).not.toHaveBeenCalled();
  } finally { await w.f.close(); w.db.close(); }
});

it('preserves caller-owned providers when standalone registration fails', async () => {
  const w = testWorld();
  const runner = Object.assign(new MockProvider(), { dispose: vi.fn() });
  const localDispose = vi.fn();
  Object.assign(w.provider, { dispose: localDispose });
  const remoteProviders = new Map([['fixture:runner', runner]]);
  try {
    const buildCache = vi.fn(() => remoteProviders);
    await expect(w.register({ remoteProviders: buildCache, webIndexPath: join(dir, 'index.html') })).rejects.toThrow('upgraded.js is missing');
    expect(buildCache).not.toHaveBeenCalled();
    expect(remoteProviders.get('fixture:runner')).toBe(runner);
    expect(runner.dispose).not.toHaveBeenCalled();
    expect(localDispose).not.toHaveBeenCalled();
  } finally { await w.f.close(); w.db.close(); }
});

it.each(['shutdown during archive', 'failed second registration'])('retires the archived key from the serving embedder after %s', async stage => {
  const w = testWorld({ localOwner: LOCAL_OWNER });
  const handle = await w.register();
  const id = await seedRunningAgent({ ...w, owner: LOCAL_OWNER });
  const memorySearch = handle.services.memorySearch;
  const local = memorySearch.local;
  vi.spyOn(local, 'enabled', 'get').mockReturnValue(true);
  w.store.setEmbedToken(id, 'fixture-hash', null);
  local.syncKeys();
  const keys = () => JSON.parse(readFileSync(local.keysFile, 'utf8'));
  const held = latch(), entered = latch();
  const stopTimers = vi.fn();
  try {
    expect(keys()).toEqual({ 'fixture-hash': id });
    if (stage === 'failed second registration') {
      const second = Fastify();
      try {
        await expect(w.register({ webIndexPath: join(dir, 'index.html') }, second)).rejects.toThrow('upgraded.js is missing');
      } finally { await second.close(); }
    } else {
      vi.spyOn(embedder, 'scheduleEmbedderBoot').mockReturnValue(stopTimers);
      memorySearch.startTimers();
      const stop = w.provider.stop.bind(w.provider);
      vi.spyOn(w.provider, 'stop').mockImplementationOnce(async ref => {
        entered.release(); await held.wait; return stop(ref);
      });
    }
    const archiving = w.f.inject({ method: 'POST', url: `/v1/agents/${id}/archive`, payload: {} });
    if (stage === 'shutdown during archive') {
      await entered.wait;
      const draining = handle.stop();
      expect(stopTimers).toHaveBeenCalledOnce();
      held.release();
      await draining;
    }
    const response = await archiving;
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().state).toBe('ARCHIVED');
    expect(w.store.embedTokenHost(id)).toBeUndefined();
    expect(keys()).toEqual({});
  } finally { held.release(); await handle.stop(); w.db.close(); }
});

it('serves a real request on an OS-assigned loopback port and relinquishes the listener and database', async () => {
  prepareHttp = () => {};
  running = await start(deps);
  const server = running.app.server;
  const address = server.address() as AddressInfo;
  expect(address.address).toBe('127.0.0.1');
  expect(address.port).toBeGreaterThan(0);
  await checkPrivatePort(running);
  const response = await request(`http://127.0.0.1:${address.port}/healthz`);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ok: true });
  await running.stop();
  expect(server.listening).toBe(false);
  lock.holdInstanceLock(dbPath, 0).release();
});

it('refuses a competing start before SQLite creates the database', async () => {
  const hold = lock.holdInstanceLock;
  const first = hold(dbPath, 0);
  vi.spyOn(lock, 'holdInstanceLock').mockImplementation((path) => hold(path, 0));
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const exit = vi.fn();
  try {
    await expect(start({ ...deps, exit })).rejects.toThrow(lock.InstanceLockedError);
    expect(error.mock.calls).toEqual([[new lock.InstanceLockedError(dbPath).message]]);
    expect(exit.mock.calls).toEqual([[1]]);
    expect(existsSync(dbPath)).toBe(false);
  } finally { first.release(); }
});

it('reports an unwritable lock before opening the database', async () => {
  mkdirSync(`${dbPath}.lock`);
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const exit = vi.fn();
  const failure = await start({ ...deps, exit }).catch((err: unknown) => err);
  expect(failure).toBeInstanceOf(lock.InstanceLockUnwritableError);
  expect(error.mock.calls).toEqual([[(failure as Error).message]]);
  expect(exit.mock.calls).toEqual([[1]]);
  expect(existsSync(dbPath)).toBe(false);
});

it('reports an incompatible schema in one line and releases the failed start', async () => {
  const db = new Database(dbPath);
  db.pragma(`user_version = ${SCHEMA_VERSION + 1}`);
  db.close();
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const exit = vi.fn();
  const check = vi.spyOn(schema, 'checkSchemaVersion');
  const failure = await start({ ...deps, exit }).catch((err: unknown) => err);
  expect(failure).toBeInstanceOf(SchemaTooNewError);
  expect(check.mock.calls[0]![0].open).toBe(false);
  expect(error.mock.calls).toEqual([[(failure as Error).message]]);
  expect(exit.mock.calls).toEqual([[1]]);
  lock.holdInstanceLock(dbPath, 0).release();
});

it('reports a refused schema copy without a stack and releases the failed start', async () => {
  const failure = new schemaCopy.SchemaCopyError('fixture could not save the copy');
  const work = vi.spyOn(schemaCopy, 'beginSchemaWork').mockImplementation(() => { throw failure; });
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const exit = vi.fn();
  await expect(start({ ...deps, exit })).rejects.toBe(failure);
  expect(work.mock.calls[0]![0].open).toBe(false);
  expect(error.mock.calls).toEqual([[failure.message]]);
  expect(exit.mock.calls).toEqual([[1]]);
  lock.holdInstanceLock(dbPath, 0).release();
});

const ownedTables = ['hosts', 'agents', 'ai_profiles', 'connections'] as const;
type OwnedTable = typeof ownedTables[number];

function seedOwners(db: Database.Database, googleOwned?: OwnedTable, otherOwner = 'dev-owner') {
  const store = new Store(db);
  const owner = (table: OwnedTable) => table === googleOwned ? 'user-robin' : otherOwner;
  store.insertHost({ id: 'host-local-default', ownerId: owner('hosts'), kind: 'local', provider: 'mock',
    name: 'Fixture machine', settings: {}, createdAt: 'then' });
  store.insertAIProfile({ id: 'source', ownerId: owner('ai_profiles'), name: 'Fixture source',
    vendor: 'anthropic', kind: 'api_key', model: 'fixture', createdAt: 'then' });
  store.insertAgent({ id: 'agent', ownerId: owner('agents'), name: 'Fixture agent', slug: 'fixture', state: 'STOPPED',
    aiProfileId: 'source', hostId: 'host-local-default', persona: '', sharedMemory: false, createdAt: 'then', updatedAt: 'then' });
  store.insertConnection({ id: 'connection', ownerId: owner('connections'), kind: 'google',
    email: 'robin@example.com', services: ['gmail'], secretRef: 'connection/fixture' });
  return store;
}

const ownershipRefusal = 'This database records an owner from identity mode. Switching from identity mode (Google sign-in or Identity Platform email/password) to accounts is not supported.';
const startupRefusal = ownershipRefusal + ' Set HATCHABOT_AUTH=identity again, restore your original project and sign-in settings ' +
  '(HATCHABOT_GCP_PROJECT, HATCHABOT_IDENTITY_API_KEY and, if configured, HATCHABOT_GOOGLE_CLIENT_ID), and restart Hatchabot.';

function ownershipRows(db: Database.Database) {
  return [...ownedTables, 'local_accounts', 'accounts', 'first_account', 'store_migrations'].map((table) =>
    db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
}

async function expectRefusedStart(db: Database.Database) {
  deps.env!.HATCHABOT_AUTH = 'accounts';
  const before = ownershipRows(db);
  const listen = vi.fn(async () => '');
  prepareHttp = (app) => { vi.spyOn(app, 'listen').mockImplementation(listen); };
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const close = vi.spyOn(Database.prototype, 'close');
  const exit = vi.fn(() => {
    expect(close.mock.contexts.some((connection) => connection instanceof Database && connection.name === dbPath && !connection.open)).toBe(true);
    lock.holdInstanceLock(dbPath, 0).release();
  });
  await expect(async () => { running = await start({ ...deps, exit }); }).rejects.toThrow(new Error(startupRefusal));
  expect(error.mock.calls).toEqual([[startupRefusal]]);
  expect(exit.mock.calls).toEqual([[1]]);
  expect(listen).not.toHaveBeenCalled();
  expect(proxy.openProxyListener).not.toHaveBeenCalled();
  expect(ownershipRows(db)).toEqual(before);
}

it.each([...ownedTables, 'unfinished pin', 'completed pin'] as const)('refuses accounts mode for a Google owner in %s before hand-over or listen', async (table) => {
  const db = new Database(dbPath);
  try {
    if (table === 'unfinished pin' || table === 'completed pin') {
      const store = seedOwners(db);
      expect(store.pinFirstAccount('user-robin')).toEqual({ ownerId: 'user-robin', done: false });
      if (table === 'completed pin') db.prepare("UPDATE first_account SET done_at = 'then' WHERE id = 1").run();
    } else {
      seedOwners(db, table);
    }
    // On an upgrade, opening the Store itself can hand legacy rows to the pinned owner.
    db.prepare("DELETE FROM store_migrations WHERE name = 'legacy-owner-leftovers-v1'").run();
    await expectRefusedStart(db);
  } finally { db.close(); }
});

it('refuses a Google-owned install before applying a pending schema step', async () => {
  const db = new Database(dbPath);
  try {
    seedOwners(db, 'hosts');
    // Step 123 adds setup_binding. Put this table and its ledger back at step 122.
    db.exec('ALTER TABLE data_sources DROP COLUMN setup_binding');
    db.exec('DELETE FROM schema_steps WHERE step > 122');
    db.pragma('user_version = 122');
    const definition = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'data_sources'").pluck();
    const ledger = db.prepare('SELECT * FROM schema_steps ORDER BY step');
    const beforeTable = definition.get();
    const beforeSteps = ledger.all();
    await expectRefusedStart(db);
    expect(db.pragma('user_version', { simple: true })).toBe(122);
    expect(definition.get()).toBe(beforeTable);
    expect(ledger.all()).toEqual(beforeSteps);
  } finally { db.close(); }
});

function addLocalOwner(store: Store) {
  store.insertLocalAccount({ id: 'acct-sam', username: 'sam', pwHash: 'fixture hash', pwSalt: 'fixture salt',
    hostOwner: true, disabled: false, createdAt: 'then' });
}

function seedFormerMemberAgent(db: Database.Database, state: 'ARCHIVED' | 'DELETED') {
  const store = seedOwners(db, 'agents', 'acct-sam');
  addLocalOwner(store);
  db.prepare('UPDATE agents SET state = ?').run(state);
  return store;
}

it('refuses an archived Google-owned agent on a migrated install with a local owner', async () => {
  const db = new Database(dbPath);
  try {
    seedFormerMemberAgent(db, 'ARCHIVED');
    expect(db.prepare("SELECT 1 FROM store_migrations WHERE name = 'legacy-owner-leftovers-v1'").get()).toBeTruthy();
    await expectRefusedStart(db);
  } finally { db.close(); }
});

it('starts an accounts install whose only Google-owned agent was deleted', async () => {
  const db = new Database(dbPath);
  try {
    const store = seedFormerMemberAgent(db, 'DELETED');
    deps.env!.HATCHABOT_AUTH = 'accounts';
    running = await start(deps);
    expect(store.getAgent('agent')).toMatchObject({ ownerId: 'user-robin', state: 'DELETED' });
    expect(store.machineOwners()).toEqual(['acct-sam']);
  } finally { db.close(); }
});

it('recreates a missing host in accounts mode with the stand-in owner even with a recorded identity email', async () => {
  const db = new Database(dbPath);
  try {
    const store = new Store(db);
    store.recordAccount('user-robin', 'robin@example.com');
    Object.assign(deps.env!, { HATCHABOT_AUTH: 'accounts', HATCHABOT_OWNER_EMAIL: 'robin@example.com' });
    running = await start(deps);
    expect(store.localHostOwnerId()).toBe('dev-owner');
    await running.stop();
    running = await start(deps);
    expect(store.localHostOwnerId()).toBe('dev-owner');
    expect(db.prepare('SELECT * FROM first_account').all()).toEqual([]);
  } finally { db.close(); }
});

async function signIn(payload: { username?: string; password: string }) {
  const login = await running!.app.inject({ method: 'POST', url: '/v1/login', payload });
  expect(login.statusCode, login.body).toBe(200);
  expect(login.cookies.length).toBeGreaterThan(0);
  return { cookie: login.cookies.map(({ name, value }) => `${name}=${value}`).join('; ') };
}

it.each([false, true])('saves both settings in the startup file with checkout .env present=%s (HB-1868)', async present => {
  const selected = deps.env!.HATCHABOT_ENV_FILE!;
  const shell = join(dir, 'shell-settings');
  const checkout = join(dir, '.env');
  vi.spyOn(process, 'cwd').mockReturnValue(dir);
  vi.stubEnv('HATCHABOT_ENV_FILE', shell);
  writeFileSync(selected, 'PORT=9011\nHATCHABOT_AUTH=password\n');
  writeFileSync(shell, 'PORT=9012\n');
  if (present) writeFileSync(checkout, 'PORT=9013\n');
  vi.mocked(tailnet.writeEnvVar).mockRestore();
  const url = 'https://box.example.org';
  vi.mocked(tailnet.tailnetInfo).mockResolvedValue({ installed: true, url });
  running = await start(deps);
  const link = await running.app.inject({ method: 'POST', url: '/v1/tailscale/use-for-links' });
  expect(link.statusCode, link.body).toBe(200);
  const family = await running.app.inject({ method: 'POST', url: '/v1/auth/family-accounts',
    payload: { username: 'robin', password: 'fixture password' } });
  expect(family.statusCode, family.body).toBe(200);
  await running.stop();
  expect(envMap(selected)).toMatchObject({ PORT: '9011', HATCHABOT_AUTH: 'accounts', HATCHABOT_PUBLIC_URL: url });
  expect(readFileSync(shell, 'utf8')).toBe('PORT=9012\n');
  expect(existsSync(checkout)).toBe(present);
  if (present) expect(readFileSync(checkout, 'utf8')).toBe('PORT=9013\n');
});

it.each([false, true])('keeps a password install usable when Turn on family accounts finds an identity-owned source (existing local owner: %s)', async (existingOwner) => {
  const db = new Database(dbPath);
  try {
    const store = seedOwners(db, 'ai_profiles');
    if (existingOwner) addLocalOwner(store);
    const shared = { password: 'shared fixture password' };
    Object.assign(deps.env!, { HATCHABOT_PASSWORD: shared.password, INVOCATION_ID: 'fixture-service' });
    const exit = vi.fn();
    running = await start({ ...deps, exit });
    vi.spyOn(process, 'cwd').mockReturnValue(dir); // The settings action looks for its service settings here.
    const headers = await signIn(shared);
    const before = ownershipRows(db);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const result = await running.app.inject({ method: 'POST', url: '/v1/auth/family-accounts', headers,
      payload: { username: 'robin', password: 'fixture password' } });
    expect(result.statusCode, result.body).toBe(409);
    expect(result.json().error).toBe(ownershipRefusal + ' You can keep using the shared password.');
    expect(ownershipRows(db)).toEqual(before);
    expect(tailnet.writeEnvVar).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1200); // A successful supervised switch would restart now.
    vi.useRealTimers();
    expect(exit).not.toHaveBeenCalled();
    const agent = await running.app.inject({ url: '/v1/agents/agent', headers });
    expect(agent.statusCode, agent.body).toBe(200);
    expect(agent.json().id).toBe('agent');
    await signIn(shared);
  } finally { db.close(); }
});

it('hands the live agent to account #1 when Turn on family accounts finds only a deleted Google-owned agent', async () => {
  const db = new Database(dbPath);
  try {
    const store = seedOwners(db);
    store.insertAgent({ ...store.getAgent('agent')!, id: 'deleted', slug: 'deleted', ownerId: 'user-robin', state: 'DELETED' });
    const shared = { password: 'shared fixture password' };
    const account = { username: 'robin', password: 'fixture password' };
    deps.env!.HATCHABOT_PASSWORD = shared.password;
    running = await start(deps);
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    const result = await running.app.inject({ method: 'POST', url: '/v1/auth/family-accounts',
      headers: await signIn(shared), payload: account });
    expect(result.statusCode, result.body).toBe(200);
    const { ownerId } = result.json();
    expect(store.getAgent('agent')?.ownerId).toBe(ownerId);
    await running.stop();
    deps.env!.HATCHABOT_AUTH = 'accounts';
    running = await start(deps);
    const agent = await running.app.inject({ url: '/v1/agents/agent', headers: await signIn(account) });
    expect(agent.statusCode, agent.body).toBe(200);
    expect(agent.json()).toMatchObject({ id: 'agent', role: 'owner' });
    expect(store.getAgent('deleted')).toMatchObject({ ownerId: 'user-robin', state: 'DELETED' });
  } finally { db.close(); }
});

it('starts accounts mode on a stand-in-owner database and hands its data to account #1', async () => {
  deps.env!.HATCHABOT_AUTH = 'accounts';
  const db = new Database(dbPath);
  try {
    const store = seedOwners(db);
    running = await start(deps);
    const result = await running.app.inject({ method: 'POST', url: '/v1/local-accounts/bootstrap',
      remoteAddress: '127.0.0.1', payload: { username: 'robin', password: 'fixture password' } });
    expect(result.statusCode, result.body).toBe(201);
    const account = result.json();
    expect(account.hostOwner).toBe(true);
    for (const table of ownedTables) {
      expect(db.prepare(`SELECT owner_id FROM ${table}`).pluck().all(), table).toEqual([account.id]);
    }
    store.insertMembership({ id: 'seat', agentId: 'agent', userId: 'user-sam', role: 'user', status: 'active' });
    await running.stop();
    running = await start(deps);
    const headers = await signIn({ username: 'robin', password: 'fixture password' });
    const agent = await running.app.inject({ url: '/v1/agents/agent', headers });
    expect(agent.statusCode, agent.body).toBe(200);
    expect(agent.json()).toMatchObject({ id: 'agent', role: 'owner' });
  } finally { db.close(); }
});

/** The local runtime answers at once what Docker it is (`loopbackPeers`, HB-1720); each read is counted. */
function probeDocker(kind: 'rootless Docker' | 'Docker Desktop' | 'rootful Docker') {
  delete deps.env!.HATCHABOT_DOCKER_DESKTOP;
  const loopbackPeers = vi.fn(async () => ({ rootless: kind === 'rootless Docker', desktop: kind === 'Docker Desktop' }));
  Object.assign(provider, { hostAddresses: { loopbackPeers } });
  return loopbackPeers;
}

it('asks the Docker daemon selected by the startup environment', async () => {
  vi.stubEnv('DOCKER_HOST', 'unix:///fixture-rootful');
  deps.env!.DOCKER_HOST = 'unix:///fixture-rootless';
  deps.env!.HATCHABOT_AUTH = 'accounts';
  writeFileSync(join(dir, 'docker'), `#!/bin/sh
case "$1 $2" in
  'info --format')
    case "$DOCKER_HOST" in
      unix:///fixture-rootless) echo 'Linux|[name=rootless]' ;;
      *) echo 'Linux|[]' ;;
    esac ;;
esac
`, { mode: 0o700 });
  running = await start({ ...deps, createProviders: undefined });
  expect((await running.app.inject('/v1/config')).json().setupCodeRequired).toBe(true);
});

it.each(['rootless Docker', 'Docker Desktop'] as const)('probes again after stopping a %s start with the same environment', async (kind) => {
  probeDocker(kind);
  deps.env!.HATCHABOT_AUTH = 'accounts';
  const settings = { ...deps.env };
  running = await start(deps);
  expect((await running.app.inject('/v1/config')).json().setupCodeRequired).toBe(true);
  await running.stop();

  const loopbackPeers = vi.fn(async () => ({ rootless: false, desktop: false }));
  Object.assign(provider, { hostAddresses: { loopbackPeers } });
  running = await start(deps);
  expect(loopbackPeers).toHaveBeenCalledOnce();
  expect((await running.app.inject('/v1/config')).json().setupCodeRequired)
    .toBe(process.platform === 'darwin' || process.platform === 'win32');
  expect(deps.env).toEqual(settings);
});

it.each(['rootless Docker', 'Docker Desktop'] as const)('refuses unsigned-in %s before listening', async (kind) => {
  probeDocker(kind);
  const listen = vi.fn(async () => '');
  prepareHttp = (app) => { vi.spyOn(app, 'listen').mockImplementation(listen); };
  const exit = vi.fn();
  await expect(start({ ...deps, exit })).rejects.toThrow(`under ${kind}`);
  expect(listen).not.toHaveBeenCalled();
  expect(exit.mock.calls).toEqual([[1]]);
  expect(signals.listenerCount('SIGTERM')).toBe(0);
  lock.holdInstanceLock(dbPath, 0).release();
});

it.each(['rootless Docker', 'Docker Desktop'] as const)('requires the advertised setup code for a loopback peer on %s', async (kind) => {
  vi.stubEnv('HATCHABOT_CONTAINERS_ON_LOOPBACK', '0');
  probeDocker(kind);
  deps.env!.HATCHABOT_AUTH = 'accounts';
  running = await start(deps);
  const guidance = await running.app.inject('/v1/config');
  expect(guidance.json()).toMatchObject({ needsSetup: true, setupCodeRequired: true });
  const claim = await running.app.inject({ method: 'POST', url: '/v1/local-accounts/bootstrap',
    remoteAddress: '127.0.0.1', payload: {} });
  expect(claim.statusCode).toBe(403);
  expect(claim.json().error).toContain('hatchabot accounts create');
  const logged = warn.mock.calls.find(([, message]) => message?.startsWith('first-run setup code'));
  expect(logged?.[0].setupCode).toEqual(expect.any(String));
  const account = await running.app.inject({ method: 'POST', url: '/v1/local-accounts/bootstrap',
    remoteAddress: '127.0.0.1', payload: { username: 'fixture', password: 'fixture password', setupCode: logged?.[0].setupCode } });
  expect(account.statusCode).toBe(201);
  expect(account.json()).toMatchObject({ hostOwner: true, username: 'fixture' });

  const db = new Database(dbPath);
  try {
    new Store(db).insertAgent({ id: 'fixture', ownerId: account.json().id, name: 'Fixture', slug: 'fixture', state: 'STOPPED',
      aiProfileId: 'profile', hostId: 'host-local-default', persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now' });
  } finally { db.close(); }
  const cookie = account.cookies.map(({ name, value }) => `${name}=${value}`).join('; ');
  const panel = '/v1/agents/fixture/browser/panel';
  for (const url of [panel, `${panel}/fixture/input`]) {
    const response = await running.app.inject({ method: 'POST', url, remoteAddress: '127.0.0.1', headers: { cookie } });
    expect(response.statusCode).toBe(403);
    expect(response.json().error).toContain('only over an encrypted connection');
  }
});

/** start()'s own route registration, passed through: `seen` gets its arguments and the handle it made, before start() does. */
function throughRegistration(seen: (args: Parameters<typeof routes.registerRoutes>, handle: Awaited<ReturnType<typeof routes.registerRoutes>>) => void) {
  const register = routes.registerRoutes;
  return vi.spyOn(routes, 'registerRoutes').mockImplementation(async (...args) => {
    const handle = await register(...args);
    seen(args, handle);
    return handle;
  });
}

/**
 * This machine's Docker as the installed provider asks it (`docker info`,
 * through a shim on the fixture PATH): it does not answer until `answer`
 * says what it is, as Docker Desktop on Linux started after Hatchabot, or a
 * daemon still starting (HB-1720). `reads`: how many times it was asked
 * what it is, each counted once the shim has decided. `oldClient`: until it
 * answers, the client prints the template's own text, writes the connection
 * error to stderr and exits 0, as a docker CLI before 28.1 does (HB-1720's
 * first review); otherwise it exits 1.
 * Its PATH is the fixture's, which has only the shim: full paths otherwise.
 */
function dockerShim({ oldClient = false } = {}) {
  const up = join(dir, 'docker-up'), log = join(dir, 'docker-info-reads');
  writeFileSync(join(dir, 'docker'), `#!/bin/sh
if [ "$1" = info ]; then
  if [ ! -f '${up}' ]; then
    echo 'Cannot connect to the Docker daemon at unix:///fixture.sock. Is the docker daemon running?' >&2
    [ "$3" = '${DAEMON_KIND_FORMAT}' ] || exit 1
    echo down >> '${log}'
    ${oldClient ? "echo '||[]'; exit 0" : 'exit 1'}
  fi
  [ "$3" = '${DAEMON_KIND_FORMAT}' ] && echo up >> '${log}' && /bin/cat '${up}'
fi
exit 0
`, { mode: 0o700 });
  const said = { root: '29.1.3|Ubuntu 24.04|[name=seccomp]', rootless: '29.1.3|Ubuntu 24.04|[name=seccomp name=rootless]', desktop: '29.1.3|Docker Desktop|[name=seccomp]' };
  return {
    answer: (kind: keyof typeof said) => writeFileSync(up, `${said[kind]}\n`),
    reads: () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).length : 0),
  };
}
const askedForSetupCode = async () => (await running!.app.inject('/v1/config')).json().setupCodeRequired as boolean;
const claimFromLoopback = () => running!.app.inject({ method: 'POST', url: '/v1/local-accounts/bootstrap',
  remoteAddress: '127.0.0.1', payload: { username: 'fixture', password: 'fixture password' } });
const waitingLine = (holding: boolean) => [{ error: expect.stringContaining('Cannot connect to the Docker daemon'), holding }, 'signin.loopback_waiting'];

it.each([['exits 1', false], ['exits 0, as a docker CLI before 28.1 does', true]] as const)(
  'a start before Docker answers takes no loopback peer for this machine until it does, then does on root Docker, when the client %s (HB-1720)', async (_, oldClient) => {
    // HATCHABOT_DOCKER_DESKTOP=0 (the fixture's) says it is not Desktop on any platform: only rootless is asked.
    const docker = dockerShim({ oldClient });
    deps.env!.HATCHABOT_AUTH = 'accounts';
    running = await start({ ...deps, createProviders: undefined });
    expect(await askedForSetupCode()).toBe(true);
    const refused = await claimFromLoopback();
    expect(refused.statusCode).toBe(403);
    expect(refused.json().error).toMatch(/setup code/);
    expect(warn).toHaveBeenCalledWith(...waitingLine(false));
    docker.answer('root');
    await vi.waitFor(async () => { if (await askedForSetupCode()) throw new Error('Docker has not been asked again yet'); }, { timeout: 10_000 });
    expect((await claimFromLoopback()).statusCode).toBe(201);
    expect(warn).toHaveBeenCalledWith({ rootless: false, desktop: false, remote: false }, 'signin.loopback_known');
    expect(docker.reads()).toBe(2);
  });

it.each(['desktop', 'rootless'] as const)('a start before Docker answers takes no loopback peer for this machine, before or after it says %s (HB-1720)', async (kind) => {
  const docker = dockerShim();
  delete deps.env!.HATCHABOT_DOCKER_DESKTOP;
  deps.env!.HATCHABOT_AUTH = 'accounts';
  const registration = vi.spyOn(routes, 'registerRoutes');
  running = await start({ ...deps, createProviders: undefined });
  const dockerEnv = registration.mock.calls[0]![1].dockerEnv!;
  expect(await askedForSetupCode()).toBe(true);
  expect((await claimFromLoopback()).statusCode).toBe(403);
  docker.answer(kind);
  // What it said is written where the ops door reads it too (its loopback allowance, opsServer.ts).
  const said = kind === 'desktop' ? { HATCHABOT_DOCKER_DESKTOP: '1' } : { HATCHABOT_CONTAINERS_ON_LOOPBACK: '1' };
  await vi.waitFor(() => expect(dockerEnv).toMatchObject(said), { timeout: 10_000 });
  expect(await askedForSetupCode()).toBe(true);
  expect((await claimFromLoopback()).statusCode).toBe(403);
  expect(docker.reads()).toBe(2);
});

it('a start after Docker answered asks it once and waits for nothing (HB-1720)', async () => {
  const docker = dockerShim();
  docker.answer('root');
  deps.env!.HATCHABOT_AUTH = 'accounts';
  running = await start({ ...deps, createProviders: undefined });
  expect(await askedForSetupCode()).toBe(false);
  expect((await claimFromLoopback()).statusCode).toBe(201);
  expect(warn).not.toHaveBeenCalledWith(expect.anything(), 'signin.loopback_waiting');
  await running.stop();
  running = undefined;
  expect(docker.reads()).toBe(1);
});

it('holds an unsigned-in start while Docker has not answered: nothing is marked interrupted, resumed or served until it answers, then it starts (HB-1720)', async () => {
  const docker = dockerShim();
  // An operation and a confirmed change a previous process left running.
  const db = new Database(dbPath);
  const store = new Store(db);
  store.insertOperation({ id: 'previous', agentId: 'fixture', kind: 'import', status: 'running',
    bootId: 'previous-boot', params: {}, requestedAt: '2026-01-01', updatedAt: '2026-01-01' });
  store.mgmtCards.putMgmtProposal({ id: 'card', ownerId: 'owner', status: 'pending', createdAtMs: 1, expiresAtMs: 100 });
  store.mgmtCards.resolveMgmtProposal('card', 'confirmed', 2);
  const status = () => store.getOperation('previous')?.status;
  const marked = vi.spyOn(operations, 'markInterrupted');
  const resumed = vi.fn(), told = vi.fn();
  const registration = throughRegistration((_, handle) => {
    const resume = handle.resumeOperations, tell = handle.tellInterruptedConfirms;
    handle.resumeOperations = async (early) => { resumed(); await resume(early); };
    handle.tellInterruptedConfirms = async (cards) => { told(cards); await tell(cards); };
  });
  const listen = vi.fn(async () => '');
  prepareHttp = (app) => { app.log.warn = warn; vi.spyOn(app, 'listen').mockImplementation(listen); };
  const exit = vi.fn();
  try {
    const starting = start({ ...deps, createProviders: undefined, exit });
    // The boot's read, and the one a second later: both unanswered.
    await vi.waitFor(() => expect(docker.reads()).toBe(2), { timeout: 10_000 });
    expect(warn).toHaveBeenCalledWith(...waitingLine(true));
    expect(marked).not.toHaveBeenCalled();
    expect(status()).toBe('running');
    // The confirmed change is not marked interrupted either: a start that went no further would lose its note.
    expect(store.getMgmtProposal('card')?.outcome).toBeUndefined();
    expect(registration).not.toHaveBeenCalled();
    expect(resumed).not.toHaveBeenCalled();
    expect(listen).not.toHaveBeenCalled();
    docker.answer('root');
    running = await starting;
    expect(docker.reads()).toBe(3);
    expect(marked).toHaveBeenCalled(); // the boot's; the resume marks again
    expect(status()).not.toBe('running');
    expect(store.getMgmtProposal('card')?.outcome).toMatch(/^⚠ Interrupted/);
    expect(listen).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(resumed).toHaveBeenCalledOnce());
    // The note of the change the last restart cut off is not lost to a refused start.
    await vi.waitFor(() => expect(told).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ id: 'card', ownerId: 'owner' })]));
    expect(warn).toHaveBeenCalledWith({ rootless: false, desktop: false, remote: false }, 'signin.loopback_known');
    expect(exit).not.toHaveBeenCalled();
  } finally { db.close(); }
});

it('an unsigned-in start with HATCHABOT_DOCKER_ROOTLESS=0 and HATCHABOT_DOCKER_DESKTOP=0 asks Docker nothing and waits for it not at all (HB-1720)', async () => {
  const docker = dockerShim();
  deps.env!.HATCHABOT_DOCKER_ROOTLESS = '0'; // HATCHABOT_DOCKER_DESKTOP=0 is the fixture's
  const listen = vi.fn(async () => '');
  prepareHttp = (app) => { app.log.warn = warn; vi.spyOn(app, 'listen').mockImplementation(listen); };
  running = await start({ ...deps, createProviders: undefined });
  expect(listen).toHaveBeenCalledOnce();
  expect(docker.reads()).toBe(0);
  expect(warn).not.toHaveBeenCalledWith(expect.anything(), 'signin.loopback_waiting');
});

it('HATCHABOT_DOCKER_ROOTLESS=1 alone waits for no Docker and asks it nothing: the setup code at once with sign-in on, and refused at once with sign-in off, as before HB-1720 (HB-1725)', async () => {
  const docker = dockerShim();
  // Docker Desktop not said, and Docker does not answer: rootless alone settles it.
  delete deps.env!.HATCHABOT_DOCKER_DESKTOP;
  deps.env!.HATCHABOT_DOCKER_ROOTLESS = '1';
  deps.env!.HATCHABOT_AUTH = 'accounts';
  running = await start({ ...deps, createProviders: undefined });
  expect(await askedForSetupCode()).toBe(true);
  expect((await claimFromLoopback()).statusCode).toBe(403);
  expect(warn).not.toHaveBeenCalledWith(expect.anything(), 'signin.loopback_waiting');
  await running.stop();
  running = undefined;

  deps.env!.HATCHABOT_AUTH = 'password';
  const exit = vi.fn();
  await expect(start({ ...deps, createProviders: undefined, exit })).rejects.toThrow(/under rootless Docker/);
  expect(exit.mock.calls).toEqual([[1]]);
  expect(docker.reads()).toBe(0);
  expect(warn).not.toHaveBeenCalledWith(expect.anything(), 'signin.loopback_waiting');
  lock.holdInstanceLock(dbPath, 0).release();
});

it('HATCHABOT_DOCKER_ROOTLESS=1 with HATCHABOT_CONTAINERS_ON_LOOPBACK=0 asks Docker as before: the setup code while it does not answer, and after it says Docker Desktop (HB-1725, review 1)', async () => {
  const docker = dockerShim();
  delete deps.env!.HATCHABOT_DOCKER_DESKTOP;
  deps.env!.HATCHABOT_DOCKER_ROOTLESS = '1';
  deps.env!.HATCHABOT_CONTAINERS_ON_LOOPBACK = '0';
  deps.env!.HATCHABOT_AUTH = 'accounts';
  // The misses of the claims before this one, from the same loopback address, count to its limit of ten: not this test's.
  auth._resetLoginThrottle();
  try {
    const registration = vi.spyOn(routes, 'registerRoutes');
    running = await start({ ...deps, createProviders: undefined });
    const dockerEnv = registration.mock.calls[0]![1].dockerEnv!;
    expect(await askedForSetupCode()).toBe(true);
    expect((await claimFromLoopback()).statusCode).toBe(403);
    expect(warn).toHaveBeenCalledWith(...waitingLine(false));
    docker.answer('desktop');
    await vi.waitFor(() => expect(dockerEnv).toMatchObject({ HATCHABOT_DOCKER_DESKTOP: '1' }), { timeout: 10_000 });
    expect(dockerEnv.HATCHABOT_CONTAINERS_ON_LOOPBACK).toBe('0');
    expect(await askedForSetupCode()).toBe(true);
    const refused = await claimFromLoopback();
    expect(refused.statusCode).toBe(403);
    expect(refused.json().error).toMatch(/setup code/);
    expect(docker.reads()).toBe(2);
  } finally { auth._resetLoginThrottle(); }
});

it('a setting that already makes loopback remote waits for no Docker: asked once with sign-in on, and refused at once with sign-in off, as before (HB-1720)', async () => {
  const docker = dockerShim();
  // Docker Desktop not said: it is asked for that, and does not answer.
  delete deps.env!.HATCHABOT_DOCKER_DESKTOP;
  deps.env!.HATCHABOT_CONTAINERS_ON_LOOPBACK = '1';
  deps.env!.HATCHABOT_AUTH = 'accounts';
  running = await start({ ...deps, createProviders: undefined });
  expect(await askedForSetupCode()).toBe(true);
  expect(warn).not.toHaveBeenCalledWith(expect.anything(), 'signin.loopback_waiting');
  await running.stop();
  running = undefined;
  expect(docker.reads()).toBe(1);

  deps.env!.HATCHABOT_AUTH = 'password';
  // A confirmed change the last process left: a refused start does not mark it, so the start that goes ahead tells it.
  const db = new Database(dbPath);
  const store = new Store(db);
  store.mgmtCards.putMgmtProposal({ id: 'card', ownerId: 'owner', status: 'pending', createdAtMs: 1, expiresAtMs: 100 });
  store.mgmtCards.resolveMgmtProposal('card', 'confirmed', 2);
  const marked = vi.spyOn(operations, 'markInterrupted');
  const exit = vi.fn();
  try {
    await expect(start({ ...deps, createProviders: undefined, exit })).rejects.toThrow(/under rootless Docker/);
    expect(store.getMgmtProposal('card')?.outcome).toBeUndefined();
  } finally { db.close(); }
  expect(marked).not.toHaveBeenCalled();
  expect(exit.mock.calls).toEqual([[1]]);
  expect(docker.reads()).toBe(2);
  expect(warn).not.toHaveBeenCalledWith(expect.anything(), 'signin.loopback_waiting');
  lock.holdInstanceLock(dbPath, 0).release();
});

/**
 * Docker Engine and Docker Desktop on one Linux machine, as the docker CLI
 * picks between them at each call (HB-1724; the order of docker CLI 29.1's
 * `resolveContextName`): `-H` first, then DOCKER_HOST, then DOCKER_CONTEXT,
 * then the current context its config names, which `switchTo` rewrites as
 * `docker context use` does, and Docker Desktop on Linux when it opens
 * (`desktop-linux`). `default` is the Engine; `gone`, a context the config
 * names and the client does not have (HB-1728). A daemon answers `docker info`
 * as the kind `up` gave it, and not at all before. `calls`: each call and the
 * daemon it went to (`to`: a context's name, or the address it was given).
 * Its PATH is the fixture's, which has only the shim: full paths otherwise.
 */
function twoDaemons(buildAgent = false) {
  const current = join(dir, 'current-context'), log = join(dir, 'docker-calls');
  writeFileSync(current, 'default\n');
  writeFileSync(join(dir, 'docker'), `#!/bin/sh
if [ "$1" = -H ]; then to=$2; shift 2
elif [ -n "$DOCKER_HOST" ]; then to=$DOCKER_HOST
elif [ -n "$DOCKER_CONTEXT" ]; then to=$DOCKER_CONTEXT
else read -r to < '${current}'; fi
echo "$to $*" >> '${log}'
case "$to" in *://*) name=default ;; *) name=$to ;; esac
# A context by name (the record's, HB-1732): read from the config as docker CLI 29.1 does, whatever is current.
# The client has every context but \`gone\` and those named in the file \`removed\`.
if [ "$1 $2" = 'context inspect' ] && [ $# -ge 5 ]; then
  [ ! -f '${dir}/no-contexts' ] || { echo "docker: 'context' is not a docker command." >&2; exit 1; }
  if [ -f '${dir}/named-hangs' ]; then
    read -r n < '${dir}/named-hangs'
    if [ "$n" -gt 0 ]; then echo $((n - 1)) > '${dir}/named-hangs'; exec /bin/sleep 30; fi
  fi
  if [ "$5" = gone ] || { [ -f '${dir}/removed' ] && /bin/grep -qx "$5" '${dir}/removed'; }; then echo "context \\"$5\\": context not found: fixture" >&2; exit 1; fi
  echo "$5"; exit 0
fi
# A context the config names and the client does not have: nothing works.
[ "$name" != gone ] || { echo 'context "gone": context not found: fixture' >&2; exit 1; }
{ [ -f '${dir}/removed' ] && /bin/grep -qx "$name" '${dir}/removed'; } && { echo "context \\"$name\\": context not found: fixture" >&2; exit 1; }
if [ "$1 $2" = 'context inspect' ]; then
  # A client from before contexts: its own refusal, at every ask.
  [ ! -f '${dir}/no-contexts' ] || { echo "docker: 'context' is not a docker command." >&2; exit 1; }
  # A client so slow it is killed at the time limit, for the next few asks (inspect-hangs: how many).
  if [ -f '${dir}/inspect-hangs' ]; then
    read -r n < '${dir}/inspect-hangs'
    if [ "$n" -gt 0 ]; then echo $((n - 1)) > '${dir}/inspect-hangs'; exec /bin/sleep 30; fi
  fi
  # A client too slow to name it, for the next few asks (inspect-fails: how many).
  if [ -f '${dir}/inspect-fails' ]; then
    read -r n < '${dir}/inspect-fails'
    if [ "$n" -gt 0 ]; then echo $((n - 1)) > '${dir}/inspect-fails'; echo 'docker context inspect: fixture: timed out' >&2; exit 1; fi
  fi
  echo "$name"; exit 0
fi
if [ "$1" = info ]; then
  [ -f "${dir}/up-$name" ] || { echo "Cannot connect to the Docker daemon at unix:///fixture-$name.sock. Is the docker daemon running?" >&2; exit 1; }
  /bin/cat "${dir}/up-$name"
  # Another context made current as this daemon first answers (switch-on-answer names it).
  [ ! -f '${dir}/switch-on-answer' ] || /bin/mv '${dir}/switch-on-answer' '${current}'
fi
# The rebuild fixture starts with a stopped predecessor and returns Docker's create ID.
if [ "${buildAgent}" = true ]; then
  if [ "$1" = create ]; then
    case " $* " in *" --name hatchabot-kitchen-helper "*) echo "${'b'.repeat(64)}"; : > '${dir}/created-agent' ;; esac
  fi
  if [ "$1 $2" = 'inspect -f' ] && [ "$4" = hatchabot-kitchen-helper ]; then
    if [ -f '${dir}/created-agent' ]; then echo dead; else echo "exited||||${'a'.repeat(64)}"; fi
  fi
fi
# The volumes on each daemon (volumes-<context>), one a line, while it is up (HB-1733).
if [ "$1 $2" = 'volume ls' ]; then
  [ -f "${dir}/up-$name" ] || { echo "Cannot connect to the Docker daemon at unix:///fixture-$name.sock. Is the docker daemon running?" >&2; exit 1; }
  [ ! -f "${dir}/volumes-$name" ] || /bin/cat "${dir}/volumes-$name"
fi
exit 0
`, { mode: 0o700 });
  // A service not run as uid 1000 streams an agent's seed to its one-shot as a tar
  // (localDockerProvider #seed), as CI's runners do: a tar of its own, so the
  // sandbox's PATH holds what each machine's run needs.
  writeFileSync(join(dir, 'tar'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  const said = { root: '29.1.3|Ubuntu 24.04|[name=seccomp]', desktop: '29.1.3|Docker Desktop|[name=seccomp]' };
  return {
    up: (context: string, kind: keyof typeof said) => writeFileSync(join(dir, `up-${context}`), `${said[kind]}\n`),
    switchTo: (context: string) => writeFileSync(current, `${context}\n`),
    /** The next `n` asks for the current context fail, as a client too slow to answer them. */
    failInspect: (n: number) => writeFileSync(join(dir, 'inspect-fails'), `${n}\n`),
    /** The next `n` asks for the current context hang until the start's time limit kills them. */
    hangInspect: (n: number) => writeFileSync(join(dir, 'inspect-hangs'), `${n}\n`),
    /** A client from before contexts: every `context` command is refused. */
    noContexts: () => writeFileSync(join(dir, 'no-contexts'), ''),
    /** `context` becomes the current one as a daemon first answers `docker info`. */
    switchOnAnswer: (context: string) => writeFileSync(join(dir, 'switch-on-answer'), `${context}\n`),
    /** The client no longer has these contexts (`docker context rm`): asked for by name or used, each is not found. */
    remove: (...contexts: string[]) => writeFileSync(join(dir, 'removed'), `${contexts.join('\n')}\n`),
    /** The next `n` asks for a context by name hang until the start's time limit kills them. */
    hangNamed: (n: number) => writeFileSync(join(dir, 'named-hangs'), `${n}\n`),
    /** The volumes on the daemon of `context`, as `docker volume ls` lists them (HB-1733). */
    volumes: (context: string, ...names: string[]) => writeFileSync(join(dir, `volumes-${context}`), names.map((n) => `${n}\n`).join('')),
    calls: () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : [])
      .map((line) => { const [to, ...args] = line.split(' '); return { to: to!, args }; }),
  };
}

/** Run work as the started service runs its own (with its settings), taken from inside its route registration. */
function inStartedService() {
  const runner: { run?: (work: () => Promise<unknown>) => Promise<unknown> } = {};
  const registration = throughRegistration(() => { runner.run = bindLiveSettings((work: () => Promise<unknown>) => work()); });
  return { registration, inService: <T>(work: () => Promise<T>) => runner.run!(work) as Promise<T> };
}

it('a docker context switched after the start moves none of its docker calls: a request, the provider and a helper each go to the daemon it judged (HB-1724)', async () => {
  const docker = twoDaemons();
  docker.up('default', 'root');
  docker.up('desktop-linux', 'desktop');
  delete deps.env!.HATCHABOT_DOCKER_DESKTOP;
  deps.env!.HATCHABOT_AUTH = 'accounts';
  const { inService, registration } = inStartedService();
  running = await start({ ...deps, createProviders: undefined });
  const { hostProviders } = registration.mock.calls[0]![1];
  expect(await askedForSetupCode()).toBe(false);
  expect(docker.calls().filter((c) => c.args[0] === 'info').map((c) => c.to)).toEqual(['default']);
  const judged = docker.calls().length;

  // Docker Desktop opens on this Linux machine, and makes its context the current one.
  docker.switchTo('desktop-linux');
  // A request (Status → Resources, as the account just made sees it), the
  // provider's own call, a docker helper outside it, and the environment
  // every script the service runs inherits (the backups', the drills', a base build's).
  const account = await claimFromLoopback();
  expect(account.statusCode).toBe(201);
  const cookie = account.cookies.map(({ name, value }) => `${name}=${value}`).join('; ');
  expect((await running.app.inject({ url: '/v1/resources', headers: { cookie } })).statusCode).toBe(200);
  await inService(() => hostProviders!.providerFor('host-local-default').status('docker://hatchabot-kitchen-helper'));
  await inService(() => imageIdNow('docker', 'hatchabot-runtime:latest'));
  const after = docker.calls().slice(judged);
  expect(after.map((c) => c.args[0])).toEqual(expect.arrayContaining(['stats', 'inspect', 'image']));
  expect(after.filter((c) => c.to !== 'default')).toEqual([]);
  expect(await inService(async () => serviceEnvironment().DOCKER_CONTEXT)).toBe('default');
  // Written down beside the database for the commands and the nightly backup (HB-1728).
  expect(readFileSync(contextRecordPath(dbPath), 'utf8').split('\n')[0]).toBe('default');

  // A runner's calls name its machine (-H), which the CLI takes before any context: as they were.
  const runner = 'ssh://fixture-runner.invalid';
  await inService(() => pingRunner(runner));
  expect(docker.calls().slice(-1)).toEqual([{ to: runner, args: ['version', '--format', '{{.Server.Version}}'] }]);
});

it('a Docker that had not answered when the context switched is still the one asked: the start judges the daemon its calls go to (HB-1724)', async () => {
  const docker = twoDaemons();
  // Docker Engine is still starting; Docker Desktop is up, but not the current context.
  docker.up('desktop-linux', 'desktop');
  delete deps.env!.HATCHABOT_DOCKER_DESKTOP;
  deps.env!.HATCHABOT_AUTH = 'accounts';
  const registration = vi.spyOn(routes, 'registerRoutes');
  running = await start({ ...deps, createProviders: undefined });
  const dockerEnv = registration.mock.calls[0]![1].dockerEnv!;
  expect(await askedForSetupCode()).toBe(true);
  docker.switchTo('desktop-linux');
  const reads = () => docker.calls().filter((c) => c.args[0] === 'info');
  const before = reads().length;
  await vi.waitFor(() => expect(reads().length).toBeGreaterThan(before), { timeout: 10_000 });
  expect(dockerEnv.HATCHABOT_DOCKER_DESKTOP).toBeUndefined();
  expect(await askedForSetupCode()).toBe(true);
  docker.up('default', 'root');
  await vi.waitFor(async () => { if (await askedForSetupCode()) throw new Error('Docker Engine has not been asked again yet'); }, { timeout: 10_000 });
  expect(reads().filter((c) => c.to !== 'default')).toEqual([]);
  expect(dockerEnv.HATCHABOT_DOCKER_DESKTOP).toBeUndefined();
  expect(warn).toHaveBeenCalledWith({ rootless: false, desktop: false, remote: false }, 'signin.loopback_known');
});

it.each([['DOCKER_HOST', 'unix:///fixture/engine.sock'], ['DOCKER_CONTEXT', 'fixture-engine']] as const)(
  'a service whose %s is set already has its daemon pinned: left as it is, and no context is asked (HB-1724)', async (name, value) => {
    const docker = twoDaemons();
    docker.up(name === 'DOCKER_HOST' ? 'default' : value, 'root');
    docker.up('desktop-linux', 'desktop');
    deps.env![name] = value;
    vi.stubEnv(name, value);
    delete deps.env!.HATCHABOT_DOCKER_DESKTOP;
    deps.env!.HATCHABOT_AUTH = 'accounts';
    const { inService } = inStartedService();
    running = await start({ ...deps, createProviders: undefined });
    expect(await askedForSetupCode()).toBe(false);
    docker.switchTo('desktop-linux');
    await inService(() => imageIdNow('docker', 'hatchabot-runtime:latest'));
    const env = await inService(async () => serviceEnvironment());
    expect({ DOCKER_HOST: env.DOCKER_HOST, DOCKER_CONTEXT: env.DOCKER_CONTEXT }).toEqual({ DOCKER_HOST: undefined, DOCKER_CONTEXT: undefined, [name]: value });
    expect(docker.calls().filter((c) => c.args[0] === 'context')).toEqual([]);
    expect(new Set(docker.calls().map((c) => c.to))).toEqual(new Set([value]));
    // Nothing pinned. A context it names is written down, so a later start without it in .env stays there; a DOCKER_HOST names none (HB-1732 review).
    if (name === 'DOCKER_CONTEXT') expect(readFileSync(contextRecordPath(dbPath), 'utf8').split('\n')[0]).toBe(value);
    else expect(existsSync(contextRecordPath(dbPath))).toBe(false);
  });

it('a start whose client named no context pins the one it names when Docker is next asked what it is: once Docker answers, a context switched later moves none of its calls (HB-1728)', async () => {
  const docker = twoDaemons();
  // The config names a context the client does not have: no docker call works, and nothing is pinned.
  docker.switchTo('gone');
  docker.up('default', 'root');
  docker.up('desktop-linux', 'desktop');
  delete deps.env!.HATCHABOT_DOCKER_DESKTOP;
  deps.env!.HATCHABOT_AUTH = 'accounts';
  const { inService, registration } = inStartedService();
  running = await start({ ...deps, createProviders: undefined });
  const { hostProviders } = registration.mock.calls[0]![1];
  expect(warn).toHaveBeenCalledWith({ error: expect.stringContaining('context not found') }, 'docker.context_unpinned');
  expect(existsSync(contextRecordPath(dbPath))).toBe(false);
  expect(await askedForSetupCode()).toBe(true);
  // The owner puts the config right: Docker Engine is the current context again.
  docker.switchTo('default');
  await vi.waitFor(async () => { if (await askedForSetupCode()) throw new Error('Docker has not been asked again yet'); }, { timeout: 10_000 });
  const reads = docker.calls().filter((c) => c.args[0] === 'info');
  expect(reads.map((c) => c.to).filter((to) => to !== 'gone')).toEqual(['default']);
  expect(await inService(async () => serviceEnvironment().DOCKER_CONTEXT)).toBe('default');
  expect(readFileSync(contextRecordPath(dbPath), 'utf8').split('\n')[0]).toBe('default');
  // Said once, though asked again at each read.
  expect(warn.mock.calls.filter(([, event]) => event === 'docker.context_unpinned')).toHaveLength(1);

  // Docker Desktop opens later and makes its context the current one: nothing moves.
  docker.switchTo('desktop-linux');
  const judged = docker.calls().length;
  const account = await claimFromLoopback();
  expect(account.statusCode).toBe(201);
  const cookie = account.cookies.map(({ name, value }) => `${name}=${value}`).join('; ');
  expect((await running.app.inject({ url: '/v1/resources', headers: { cookie } })).statusCode).toBe(200);
  await inService(() => hostProviders!.providerFor('host-local-default').status('docker://hatchabot-kitchen-helper'));
  await inService(() => imageIdNow('docker', 'hatchabot-runtime:latest'));
  const after = docker.calls().slice(judged);
  expect(after.map((c) => c.args[0])).toEqual(expect.arrayContaining(['stats', 'inspect', 'image']));
  expect(after.filter((c) => c.to !== 'default')).toEqual([]);
  expect(await inService(async () => serviceEnvironment().DOCKER_CONTEXT)).toBe('default');
});

it('a context pinned when Docker is next asked is the one asked until it answers: Docker Desktop, opened before Docker Engine answered, is never judged (HB-1728)', async () => {
  const docker = twoDaemons();
  docker.switchTo('gone');
  delete deps.env!.HATCHABOT_DOCKER_DESKTOP;
  deps.env!.HATCHABOT_AUTH = 'accounts';
  const registration = vi.spyOn(routes, 'registerRoutes');
  running = await start({ ...deps, createProviders: undefined });
  const dockerEnv = registration.mock.calls[0]![1].dockerEnv!;
  // Docker Engine is current again, and still starting: pinned at the next read, which it does not answer.
  docker.switchTo('default');
  await vi.waitFor(() => expect(existsSync(contextRecordPath(dbPath))).toBe(true), { timeout: 10_000 });
  const pinnedAt = docker.calls().length;
  const reads = () => docker.calls().slice(pinnedAt).filter((c) => c.args[0] === 'info');
  // Docker Desktop opens, answering, and makes its context the current one.
  docker.up('desktop-linux', 'desktop');
  docker.switchTo('desktop-linux');
  await vi.waitFor(() => expect(reads().length).toBeGreaterThan(0), { timeout: 10_000 });
  expect(await askedForSetupCode()).toBe(true);
  expect(dockerEnv.HATCHABOT_DOCKER_DESKTOP).toBeUndefined();
  docker.up('default', 'root');
  await vi.waitFor(async () => { if (await askedForSetupCode()) throw new Error('Docker Engine has not been asked again yet'); }, { timeout: 10_000 });
  expect(reads().filter((c) => c.to !== 'default')).toEqual([]);
  expect(dockerEnv.HATCHABOT_DOCKER_DESKTOP).toBeUndefined();
  expect(readFileSync(contextRecordPath(dbPath), 'utf8').split('\n')[0]).toBe('default');
});

it('the context is pinned before the read that answers, never after it: Docker Desktop, made current as Docker Engine answers, is never where the calls go (HB-1728 review)', async () => {
  const docker = twoDaemons();
  docker.up('default', 'root');
  docker.up('desktop-linux', 'desktop');
  // The start's own ask is too slow (a loaded boot); the next one, before the first read, names Docker Engine's.
  docker.failInspect(1);
  // Docker Desktop opens on this Linux machine as Docker Engine first answers.
  docker.switchOnAnswer('desktop-linux');
  delete deps.env!.HATCHABOT_DOCKER_DESKTOP;
  deps.env!.HATCHABOT_AUTH = 'accounts';
  const { inService, registration } = inStartedService();
  running = await start({ ...deps, createProviders: undefined });
  const { hostProviders } = registration.mock.calls[0]![1];
  expect(warn).toHaveBeenCalledWith({ error: expect.stringContaining('timed out') }, 'docker.context_unpinned');
  // Docker Engine was judged, on the context pinned just before it answered: loopback is this machine.
  expect(await askedForSetupCode()).toBe(false);
  expect(docker.calls().filter((c) => c.args[0] === 'info').map((c) => c.to)).toEqual(['default']);
  expect(readFileSync(contextRecordPath(dbPath), 'utf8').split('\n')[0]).toBe('default');
  const judged = docker.calls().length;
  const account = await claimFromLoopback();
  expect(account.statusCode).toBe(201);
  const cookie = account.cookies.map(({ name, value }) => `${name}=${value}`).join('; ');
  expect((await running.app.inject({ url: '/v1/resources', headers: { cookie } })).statusCode).toBe(200);
  await inService(() => hostProviders!.providerFor('host-local-default').status('docker://hatchabot-kitchen-helper'));
  await inService(() => imageIdNow('docker', 'hatchabot-runtime:latest'));
  const after = docker.calls().slice(judged);
  expect(after.map((c) => c.args[0])).toEqual(expect.arrayContaining(['stats', 'inspect', 'image']));
  expect(after.filter((c) => c.to !== 'default')).toEqual([]);
  expect(await inService(async () => serviceEnvironment().DOCKER_CONTEXT)).toBe('default');
});

it('an answer read while no context was held is dropped once the client names one, and the daemon read again there: the daemon judged is the one the calls go to (HB-1728 review)', async () => {
  const docker = twoDaemons();
  docker.up('default', 'root');
  docker.up('desktop-linux', 'desktop');
  // Too slow for the start's ask and for the one before the first read.
  docker.failInspect(2);
  docker.switchOnAnswer('desktop-linux');
  delete deps.env!.HATCHABOT_DOCKER_DESKTOP;
  deps.env!.HATCHABOT_AUTH = 'accounts';
  const { inService, registration } = inStartedService();
  running = await start({ ...deps, createProviders: undefined });
  const { hostProviders } = registration.mock.calls[0]![1];
  // Docker Engine answered on the context current then, and Docker Desktop's was current by the time the
  // client named one: that answer was dropped, and Docker Desktop, where the calls now go, was read and judged.
  expect(docker.calls().filter((c) => c.args[0] === 'info').map((c) => c.to)).toEqual(['default', 'desktop-linux']);
  expect(readFileSync(contextRecordPath(dbPath), 'utf8').split('\n')[0]).toBe('desktop-linux');
  expect(await askedForSetupCode()).toBe(true);
  expect(warn.mock.calls.filter(([, event]) => event === 'docker.context_unpinned')).toHaveLength(1);
  // Docker Engine made current again later: nothing moves.
  docker.switchTo('default');
  const judged = docker.calls().length;
  await inService(() => hostProviders!.providerFor('host-local-default').status('docker://hatchabot-kitchen-helper'));
  await inService(() => imageIdNow('docker', 'hatchabot-runtime:latest'));
  const after = docker.calls().slice(judged);
  expect(after.length).toBeGreaterThan(0);
  expect(after.filter((c) => c.to !== 'desktop-linux')).toEqual([]);
});

it('an answer read while the client was too slow to name its context is not kept: loopback is not this machine until a context is pinned, and no call after it goes to a daemon never judged (HB-1728 review 2)', async () => {
  const docker = twoDaemons();
  docker.up('default', 'root');
  docker.up('desktop-linux', 'desktop');
  // A starved boot: the start's ask and the two around the first read are each killed at the time limit.
  docker.hangInspect(3);
  delete deps.env!.HATCHABOT_DOCKER_DESKTOP;
  deps.env!.HATCHABOT_AUTH = 'accounts';
  const { inService, registration } = inStartedService();
  running = await start({ ...deps, createProviders: undefined, contextAskMs: 300 });
  const { hostProviders } = registration.mock.calls[0]![1];
  const record = contextRecordPath(dbPath);
  // Docker Engine answered, but with no context held that answer is not kept: as for a Docker that has not answered.
  expect(docker.calls().filter((c) => c.args[0] === 'info').map((c) => c.to)).toEqual(['default']);
  expect(await askedForSetupCode()).toBe(true);
  expect(existsSync(record)).toBe(false);
  // Docker Desktop opens and makes its context current; the trust asks again.
  docker.switchTo('desktop-linux');
  await vi.waitFor(() => expect(existsSync(record)).toBe(true), { timeout: 15_000 });
  const pinned = readFileSync(record, 'utf8').split('\n')[0]!;
  const provider = hostProviders!.providerFor('host-local-default');
  // The daemon judged is the one pinned, and every call after the pin goes there.
  const peers = await inService(() => (provider as unknown as { loopbackPeers(): Promise<{ desktop: boolean }> }).loopbackPeers());
  expect(peers.desktop).toBe(pinned === 'desktop-linux');
  const from = docker.calls().findIndex((c, i) => i > 0 && c.args[0] === 'info' && c.to === pinned && docker.calls().slice(0, i).some((p) => p.args[0] === 'context'));
  await inService(() => provider.status('docker://hatchabot-kitchen-helper'));
  await inService(() => imageIdNow('docker', 'hatchabot-runtime:latest'));
  const after = docker.calls().slice(from).filter((c) => c.args[0] !== 'context');
  expect(after.map((c) => c.args[0])).toEqual(expect.arrayContaining(['info', 'inspect', 'image']));
  expect(after.filter((c) => c.to !== pinned)).toEqual([]);
}, 30_000);

it('a docker client from before contexts keeps the answer it read: it names none, cannot be switched, and its calls go where that answer came from (HB-1728 review 2)', async () => {
  const docker = twoDaemons();
  docker.up('default', 'root');
  docker.noContexts();
  delete deps.env!.HATCHABOT_DOCKER_DESKTOP;
  deps.env!.HATCHABOT_AUTH = 'accounts';
  running = await start({ ...deps, createProviders: undefined });
  expect(warn).toHaveBeenCalledWith({ error: expect.stringContaining("'context' is not a docker command") }, 'docker.context_unpinned');
  // Docker Engine answered and is judged: loopback is this machine.
  expect(await askedForSetupCode()).toBe(false);
  expect(docker.calls().filter((c) => c.args[0] === 'info').map((c) => c.to)).toEqual(['default']);
  expect(existsSync(contextRecordPath(dbPath))).toBe(false);
});

it('a restart after Docker Desktop became the current context stays on the Docker its agents are on: the start pins the context its last start wrote down, Docker Engine is the one judged and called, and both names are said (HB-1732)', async () => {
  const docker = twoDaemons();
  docker.up('default', 'root');
  docker.up('desktop-linux', 'desktop');
  // The last start pinned Docker Engine; Docker Desktop opened since (or opens at the reboot) and made its context current.
  writeFileSync(contextRecordPath(dbPath), 'default\n', { mode: 0o600 });
  docker.switchTo('desktop-linux');
  delete deps.env!.HATCHABOT_DOCKER_DESKTOP;
  deps.env!.HATCHABOT_AUTH = 'accounts';
  const { inService, registration } = inStartedService();
  running = await start({ ...deps, createProviders: undefined });
  const { hostProviders } = registration.mock.calls[0]![1];
  // Docker Engine judged: loopback is this machine, as on a rootful Engine.
  expect(await askedForSetupCode()).toBe(false);
  expect(docker.calls().filter((c) => c.args[0] === 'info').map((c) => c.to)).toEqual(['default']);
  expect(warn).toHaveBeenCalledWith({ context: 'default', current: 'desktop-linux' }, 'docker.context_kept');
  const judged = docker.calls().length;
  const account = await claimFromLoopback();
  expect(account.statusCode).toBe(201);
  const cookie = account.cookies.map(({ name, value }) => `${name}=${value}`).join('; ');
  expect((await running.app.inject({ url: '/v1/resources', headers: { cookie } })).statusCode).toBe(200);
  await inService(() => hostProviders!.providerFor('host-local-default').status('docker://hatchabot-kitchen-helper'));
  await inService(() => imageIdNow('docker', 'hatchabot-runtime:latest'));
  const after = docker.calls().slice(judged);
  expect(after.map((c) => c.args[0])).toEqual(expect.arrayContaining(['stats', 'inspect', 'image']));
  expect(after.filter((c) => c.to !== 'default')).toEqual([]);
  // The client was asked for the record's context by name, then for the current one's name, for the log: its config only.
  expect(docker.calls().filter((c) => c.args[0] === 'context').map((c) => c.args.join(' '))).toEqual(['context inspect --format {{.Name}} default', 'context inspect --format {{.Name}}']);
  // Docker Desktop was asked nothing.
  expect(docker.calls().filter((c) => c.to === 'desktop-linux' && c.args[0] !== 'context')).toEqual([]);
  expect(await inService(async () => serviceEnvironment().DOCKER_CONTEXT)).toBe('default');
  expect(readFileSync(contextRecordPath(dbPath), 'utf8').split('\n')[0]).toBe('default');
});

it('a restart whose recorded Docker does not answer does not move to the current one: it waits for Docker Engine, and the page says Docker does not answer on that context and how to go on (HB-1732)', async () => {
  const docker = twoDaemons();
  // Docker Engine, where the agents are, is not up yet; Docker Desktop is, and is the current context.
  docker.up('desktop-linux', 'desktop');
  writeFileSync(contextRecordPath(dbPath), 'default\n', { mode: 0o600 });
  docker.switchTo('desktop-linux');
  delete deps.env!.HATCHABOT_DOCKER_DESKTOP;
  deps.env!.HATCHABOT_AUTH = 'accounts';
  const { inService, registration } = inStartedService();
  running = await start({ ...deps, createProviders: undefined });
  const { hostProviders } = registration.mock.calls[0]![1];
  const provider = hostProviders!.providerFor('host-local-default') as unknown as { loopbackPeers(): Promise<unknown> };
  // Not judged yet: as for any Docker that has not answered.
  expect(await askedForSetupCode()).toBe(true);
  const refused = await inService(() => provider.loopbackPeers()).then(() => undefined, (err: unknown) => err);
  expect((refused as { userMessage?: string }).userMessage).toBe('Docker did not answer on the docker context "default", the one Hatchabot runs its agents on. Start that Docker; or, to move Hatchabot to another, set DOCKER_CONTEXT=<its context> in .env and restart Hatchabot (its agents\' containers and volumes stay on the Docker they were made on).');
  // Docker Desktop answers, and is never read for what it is, nor called.
  expect(docker.calls().filter((c) => c.to === 'desktop-linux' && c.args[0] !== 'context')).toEqual([]);
  expect(await inService(async () => serviceEnvironment().DOCKER_CONTEXT)).toBe('default');
  // Docker Engine comes up: judged, and every call goes there.
  docker.up('default', 'root');
  await vi.waitFor(async () => { if (await askedForSetupCode()) throw new Error('Docker Engine has not been asked again yet'); }, { timeout: 10_000 });
  await inService(() => imageIdNow('docker', 'hatchabot-runtime:latest'));
  expect(docker.calls().filter((c) => c.to !== 'default' && c.args[0] !== 'context')).toEqual([]);
  expect(readFileSync(contextRecordPath(dbPath), 'utf8').split('\n')[0]).toBe('default');
});

it('a restart whose recorded context the client lacks now (a Docker app not started yet) runs on the current one, says so, and keeps the record: the next start, once it is back, goes back there (HB-1732 review)', async () => {
  const docker = twoDaemons();
  docker.up('desktop-linux', 'desktop');
  docker.up('colima', 'root');
  writeFileSync(contextRecordPath(dbPath), 'colima\n', { mode: 0o600 });
  // A Mac's reboot: the service starts before Colima, which has removed its context while stopped.
  docker.remove('colima');
  docker.switchTo('desktop-linux');
  delete deps.env!.HATCHABOT_DOCKER_DESKTOP;
  deps.env!.HATCHABOT_AUTH = 'accounts';
  running = await start({ ...deps, createProviders: undefined });
  expect(warn).toHaveBeenCalledWith({ record: contextRecordPath(dbPath), context: 'colima', error: 'context "colima": context not found: fixture' }, 'docker.context_recorded_missing');
  expect(docker.calls().filter((c) => c.args[0] === 'info').map((c) => c.to)).toEqual(['desktop-linux']);
  // Docker Desktop judged: its agents reach loopback.
  expect(await askedForSetupCode()).toBe(true);
  // Kept for the next start.
  expect(readFileSync(contextRecordPath(dbPath), 'utf8').split('\n')[0]).toBe('colima');
  await running.stop();
  running = undefined;
  // Colima started, and with it its context: the next start goes back there.
  docker.remove();
  warn.mockClear();
  running = await start({ ...deps, createProviders: undefined });
  expect(docker.calls().filter((c) => c.args[0] === 'info').map((c) => c.to)).toEqual(['desktop-linux', 'colima']);
  expect(warn).toHaveBeenCalledWith({ context: 'colima', current: 'desktop-linux' }, 'docker.context_kept');
  expect(await askedForSetupCode()).toBe(false);
});

/** This machine's agents in the database before a start: on this machine's host, their volumes named as the provider names them (HB-1733). Made up. */
function seedLocalAgents(...agents: Array<{ id: string; ref: string; state: 'RUNNING' | 'STOPPED' | 'FAILED' | 'ARCHIVED'; reason?: string; onRunner?: boolean }>) {
  const db = new Database(dbPath);
  const store = new Store(db);
  store.insertHost({ id: 'host-local-default', ownerId: LOCAL_OWNER, kind: 'local', provider: 'local-docker', name: 'this machine', settings: {}, createdAt: 'then' });
  // A runner (review 1 #7e): its agents' volumes are on its own Docker.
  if (agents.some((a) => a.onRunner)) store.insertHost({ id: 'host-shed', ownerId: LOCAL_OWNER, kind: 'cloud', provider: 'local-docker', name: 'shed', settings: { dockerHost: 'ssh://made-up-shed' }, createdAt: 'then' });
  for (const a of agents) {
    store.insertAgent({ id: a.id, ownerId: LOCAL_OWNER, name: a.id, slug: a.id, state: 'PROVISIONING', aiProfileId: 'p1', hostId: a.onRunner ? 'host-shed' : 'host-local-default',
      persona: '', sharedMemory: true, webOnly: true, createdAt: 'then', updatedAt: 'then' });
    store.setAgentRuntimeRef(a.id, a.ref);
    if (a.state === 'STOPPED' || a.state === 'ARCHIVED') store.setAgentState(a.id, 'RUNNING');
    store.setAgentState(a.id, a.state, a.reason);
  }
  db.close();
}

it('a first start with no record whose Docker answers with none of the database\'s agents writes none down: it runs there this time only, says so, and holds the agents; once they are there a start writes it down (HB-1733)', async () => {
  const docker = twoDaemons();
  docker.up('default', 'root');
  docker.up('desktop-linux', 'desktop');
  // The agents are on Docker Engine; Docker Desktop opened before the first start of the release with the record.
  docker.volumes('default', 'hatchabot-kitchen-1-vol', 'hatchabot-garden-2-vol');
  seedLocalAgents({ id: 'kitchen', ref: 'docker://hatchabot-kitchen-1', state: 'RUNNING' }, { id: 'garden', ref: 'docker://hatchabot-garden-2', state: 'STOPPED' },
    // A first setup that failed purged its volume: not one of the agents looked for.
    { id: 'porch', ref: 'docker://hatchabot-porch-3', state: 'FAILED', reason: 'Setup failed: the agent did not pass its health check' });
  docker.switchTo('desktop-linux');
  const record = contextRecordPath(dbPath);
  const { inService, registration } = inStartedService();
  running = await start({ ...deps, createProviders: undefined });
  expect(warn).toHaveBeenCalledWith({ record, context: 'desktop-linux', agents: 2 }, 'docker.context_record_withheld');
  expect(eventLabel('docker.context_record_withheld', { context: 'desktop-linux', agents: 2 })).toMatch(/^the Docker on the context "desktop-linux" this start went to has none of the 2 agents of this machine .* not written down: this run goes there, and the next start looks again/);
  expect(existsSync(record)).toBe(false);
  // Pinned for this run all the same: every call goes to the Docker it judged.
  expect(await inService(async () => serviceEnvironment().DOCKER_CONTEXT)).toBe('desktop-linux');
  // The boot's reconcile holds them, naming the context it asked: no Retry, no empty volume made.
  const { store } = registration.mock.calls[0]![1];
  for (const id of ['kitchen', 'garden']) {
    expect(store.agentHold(id, 'docker-elsewhere')).toBeDefined();
    expect(store.getAgent(id)).toMatchObject({ state: 'STOPPED', stateReason: expect.stringMatching(/^Held: Hatchabot's Docker \(the docker context "desktop-linux"\) has none of this machine's agents/) });
  }
  expect(store.agentHold('porch', 'docker-elsewhere')).toBeUndefined();
  expect(docker.calls().filter((c) => c.args[0] === 'volume' && c.args[1] !== 'ls')).toEqual([]);
  await running.stop();
  running = undefined;
  // The move: DOCKER_CONTEXT=default in .env, then a restart. Its volumes are there: written down, and the hold goes.
  deps.env!.DOCKER_CONTEXT = 'default';
  vi.stubEnv('DOCKER_CONTEXT', 'default');
  registration.mockClear();
  running = await start({ ...deps, createProviders: undefined });
  expect(readFileSync(record, 'utf8').split('\n')[0]).toBe('default');
  const after = registration.mock.calls[0]![1].store;
  for (const id of ['kitchen', 'garden']) expect(after.agentHold(id, 'docker-elsewhere')).toBeUndefined();
  await running.stop();
  running = undefined;
  // With the line gone again, a start stays there, as the record says.
  delete deps.env!.DOCKER_CONTEXT;
  vi.stubEnv('DOCKER_CONTEXT', undefined);
  running = await start({ ...deps, createProviders: undefined });
  expect(await inService(async () => serviceEnvironment().DOCKER_CONTEXT)).toBe('default');
});

it('under an empty HATCHABOT_PREFIX and HATCHABOT_IMAGE the start, its local provider and the backup name this machine\'s agent\'s volume as hatchabot\'s, as the doctor does (HB-1731)', async () => {
  const docker = twoDaemons();
  docker.up('default', 'root');
  docker.volumes('default', 'hatchabot-kitchen-1-vol');
  seedLocalAgents({ id: 'kitchen', ref: 'docker://hatchabot-kitchen-1', state: 'RUNNING' });
  for (const name of ['HATCHABOT_PREFIX', 'HATCHABOT_IMAGE']) { deps.env![name] = ''; vi.stubEnv(name, ''); }
  const { registration } = inStartedService();
  running = await start({ ...deps, createProviders: undefined });
  // The start's look for its agents' volumes found it: the first record is written, nothing withheld.
  expect(warn.mock.calls.filter((c) => c[1] === 'docker.context_record_withheld')).toEqual([]);
  expect(readFileSync(contextRecordPath(dbPath), 'utf8').split('\n')[0]).toBe('default');
  // Its local provider names it so: the reconcile finds the volume and holds nothing, and the image is the default.
  const { store, hostProviders } = registration.mock.calls[0]![1];
  expect(store.agentHold('kitchen', 'docker-elsewhere')).toBeUndefined();
  expect(hostProviders!.providerFor('host-local-default')).toMatchObject({ prefix: 'hatchabot', image: 'hatchabot-runtime:latest' });
  // The backup archives that volume (the doctor's case is in test/doctorServiceTargets.test.ts).
  expect(backupFiles.agentArchiveName('docker://hatchabot-kitchen-1')).toBe('hatchabot-kitchen-1-vol.tgz');
});

it('a first start with no record whose Docker has the agents writes it down, as before, and a record already there is left to its own rules (HB-1733)', async () => {
  const docker = twoDaemons();
  docker.up('default', 'root');
  docker.volumes('default', 'hatchabot-kitchen-1-vol');
  seedLocalAgents({ id: 'kitchen', ref: 'docker://hatchabot-kitchen-1', state: 'RUNNING' });
  const record = contextRecordPath(dbPath);
  running = await start({ ...deps, createProviders: undefined });
  expect(readFileSync(record, 'utf8').split('\n')[0]).toBe('default');
  expect(warn.mock.calls.filter((c) => c[1] === 'docker.context_record_withheld')).toEqual([]);
  await running.stop();
  running = undefined;
  // A record there already: the start keeps to it, and asks Docker Desktop nothing, for the agents' volumes or else.
  docker.up('desktop-linux', 'desktop');
  docker.switchTo('desktop-linux');
  const asked = docker.calls().length;
  running = await start({ ...deps, createProviders: undefined });
  expect(readFileSync(record, 'utf8').split('\n')[0]).toBe('default');
  expect(docker.calls().slice(asked).filter((c) => c.to === 'desktop-linux' && c.args[0] !== 'context')).toEqual([]);
});

it('a first start with no record whose database names only an agent on a runner writes it down: that agent\'s volume is on the runner\'s Docker, not looked for here (HB-1733 review 1)', async () => {
  const docker = twoDaemons();
  docker.up('default', 'root');
  // Archived on the runner: nothing at the boot asks the runner, and its volume is there, not here.
  seedLocalAgents({ id: 'notes', ref: 'docker://hatchabot-notes-3', state: 'ARCHIVED', onRunner: true });
  const record = contextRecordPath(dbPath);
  running = await start({ ...deps, createProviders: undefined });
  expect(readFileSync(record, 'utf8').split('\n')[0]).toBe('default');
  expect(warn.mock.calls.filter((c) => c[1] === 'docker.context_record_withheld')).toEqual([]);
});

it('a restart whose record\'s context the client is too slow to confirm (a starved boot) stays on it all the same: Docker Engine is judged, and every call goes there (HB-1732 review)', async () => {
  const docker = twoDaemons();
  docker.up('default', 'root');
  docker.up('desktop-linux', 'desktop');
  writeFileSync(contextRecordPath(dbPath), 'default\n', { mode: 0o600 });
  docker.switchTo('desktop-linux');
  // The ask for the record's context by name never answers, and is killed at the start's time limit.
  docker.hangNamed(1);
  delete deps.env!.HATCHABOT_DOCKER_DESKTOP;
  deps.env!.HATCHABOT_AUTH = 'accounts';
  const { inService, registration } = inStartedService();
  running = await start({ ...deps, createProviders: undefined, contextAskMs: 300 });
  const { hostProviders } = registration.mock.calls[0]![1];
  expect(info).toHaveBeenCalledWith({ context: 'default', recorded: true, unchecked: 'docker context inspect did not answer in 0.3 s' }, 'docker.context_pinned');
  // Docker Engine judged: loopback is this machine, as on a rootful Engine; Docker Desktop never read.
  expect(await askedForSetupCode()).toBe(false);
  expect(docker.calls().filter((c) => c.args[0] === 'info').map((c) => c.to)).toEqual(['default']);
  const judged = docker.calls().length;
  const account = await claimFromLoopback();
  expect(account.statusCode).toBe(201);
  const cookie = account.cookies.map(({ name, value }) => `${name}=${value}`).join('; ');
  expect((await running.app.inject({ url: '/v1/resources', headers: { cookie } })).statusCode).toBe(200);
  await inService(() => hostProviders!.providerFor('host-local-default').status('docker://hatchabot-kitchen-helper'));
  await inService(() => imageIdNow('docker', 'hatchabot-runtime:latest'));
  const after = docker.calls().slice(judged);
  expect(after.map((c) => c.args[0])).toEqual(expect.arrayContaining(['stats', 'inspect', 'image']));
  expect(after.filter((c) => c.to !== 'default')).toEqual([]);
  expect(docker.calls().filter((c) => c.to === 'desktop-linux' && c.args[0] !== 'context')).toEqual([]);
  // The record is left as it was.
  expect(readFileSync(contextRecordPath(dbPath), 'utf8')).toBe('default\n');
});

it('an agent built after the docker context switched is made and started on the daemon the start judged, the one whose loopback the sign-in trusts: its credential with a line break rides in the env file while the client runs on the pin, and a DOCKER_HOST row an older release kept stays out (HB-1724, HB-1727, HB-1729)', async () => {
  const docker = twoDaemons(true);
  docker.up('default', 'root');
  docker.up('desktop-linux', 'desktop');
  delete deps.env!.HATCHABOT_DOCKER_DESKTOP;
  deps.env!.HATCHABOT_AUTH = 'accounts';
  const registration = vi.spyOn(routes, 'registerRoutes');
  running = await start({ ...deps, createProviders: undefined });
  const { store, secrets, dockerEnv } = registration.mock.calls[0]![1];
  // The Engine answered, so loopback is this machine: what the sign-in now trusts.
  expect(await askedForSetupCode()).toBe(false);
  expect(dockerEnv!.HATCHABOT_DOCKER_DESKTOP).toBeUndefined();
  const account = await claimFromLoopback();
  expect(account.statusCode).toBe(201);
  const cookie = account.cookies.map(({ name, value }) => `${name}=${value}`).join('; ');
  const ownerId = account.json().id as string;
  store.insertAIProfile({ id: 'p1', ownerId, name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' });
  await secrets.put('ai/p1', 'fixture-ai-key');
  store.insertAgent({ id: 'a1', ownerId, name: 'Kitchen', slug: 'kitchen-helper', state: 'STOPPED', aiProfileId: 'p1', hostId: 'host-local-default',
    persona: '', sharedMemory: true, webOnly: true, createdAt: 'now', updatedAt: 'now' });
  store.setAgentRuntimeRef('a1', 'docker://hatchabot-kitchen-helper');
  // Its volume is on Docker Engine, where the rebuild's first look asks for it (HB-1739).
  docker.volumes('default', 'hatchabot-kitchen-helper-vol');
  // Values with a line break: a credential the agent may have, which rides in the env file encoded
  // (HB-1729), and a row an older release could store, which the build leaves out (HB-1727).
  await secrets.put('env/a1/SERVICE_KEY_JSON', '{\n}');
  store.insertAgentEnv({ id: 'e0', agentId: 'a1', name: 'SERVICE_KEY_JSON', secretRef: 'env/a1/SERVICE_KEY_JSON', createdAt: 'now' });
  await secrets.put('env/a1/DOCKER_HOST', 'tcp://fixture.invalid:2375\n');
  store.insertAgentEnv({ id: 'e1', agentId: 'a1', name: 'DOCKER_HOST', secretRef: 'env/a1/DOCKER_HOST', createdAt: 'now' });

  docker.switchTo('desktop-linux');
  const judged = docker.calls().length;
  const after = () => docker.calls().slice(judged);
  expect((await running.app.inject({ method: 'POST', url: '/v1/agents/a1/rebuild', headers: { cookie } })).statusCode).toBe(202);
  // The shim reports the replacement dead at its first health check, ending the rebuild.
  await vi.waitFor(() => {
    expect(after().map((c) => c.args[0])).toEqual(expect.arrayContaining(['create', 'start']));
    expect(store.getAgent('a1')!.state).not.toBe('REBUILDING');
  }, { timeout: 10_000 });
  expect(after().find(c => c.args[0] === 'start')?.args).toEqual(['start', 'b'.repeat(64)]);
  const create = after().find((c) => c.args[0] === 'create')!;
  expect(create.args).toEqual(expect.arrayContaining(['--name', 'hatchabot-kitchen-helper']));
  // The credential rides in the env file, decoded by the container's command, never as -e from the client's environment.
  expect(create.args.join(' ')).not.toContain('-e SERVICE_KEY_JSON');
  expect(create.args).toEqual(expect.arrayContaining(['--env-file', 'sh', '-c', 'hatchabot-env', 'openclaw', 'gateway']));
  expect(create.args).not.toContain('DOCKER_HOST');
  expect(create.to).toBe('default');
  expect(after().filter((c) => c.to !== 'default')).toEqual([]);
  expect(store.listEvents(['a1']).filter((e) => e.event === 'runtime.env_left_out').map((e) => e.detail?.names)).toEqual(['DOCKER_HOST']);
});

it('background work after the docker context switched goes to the daemon the start judged: a reconcile sweep reads its agents there (HB-1724)', async () => {
  const docker = twoDaemons();
  docker.up('default', 'root');
  docker.up('desktop-linux', 'desktop');
  deps.env!.HATCHABOT_RECONCILE_MS = '100';
  const registration = vi.spyOn(routes, 'registerRoutes');
  running = await start({ ...deps, createProviders: undefined });
  const { store } = registration.mock.calls[0]![1];
  docker.switchTo('desktop-linux');
  const judged = docker.calls().length;
  // One no sweep had seen: each of its reads is made after the switch, on a timer the start set.
  // Its volume is on Docker Engine, so the sweep's look for the agents' volumes finds it there (HB-1733).
  docker.volumes('default', 'hatchabot-reconciled-vol');
  store.insertAgent({ id: 'agent-reconciled', ownerId: 'owner', name: 'Kitchen', slug: 'reconciled', state: 'RUNNING', aiProfileId: 'p1', hostId: 'host-local-default',
    persona: '', sharedMemory: true, webOnly: true, createdAt: 'now', updatedAt: 'now' });
  store.setAgentRuntimeRef('agent-reconciled', 'docker://hatchabot-reconciled');
  const after = () => docker.calls().slice(judged);
  await vi.waitFor(() => expect(after().filter((c) => c.args[0] === 'inspect' && c.args.includes('hatchabot-reconciled')).length).toBeGreaterThan(0), { timeout: 10_000 });
  expect(after().filter((c) => c.args.join(' ') === 'volume ls --format {{.Name}}').length).toBeGreaterThan(0);
  expect(after().filter((c) => c.to !== 'default')).toEqual([]);
});

it('an agent recorded stopped whose container a reconcile sweep finds running has what follows a start: its waiting app install is asked for (HB-1756)', async () => {
  deps.env!.HATCHABOT_RECONCILE_MS = '100';
  let handle: Awaited<ReturnType<typeof routes.registerRoutes>> | undefined;
  let store: Store | undefined;
  throughRegistration((args, h) => { handle = h; store = args[1].store; });
  running = await start(deps);
  const asked = vi.spyOn(handle!.services.apps.installed, 'runPendingApp').mockResolvedValue(undefined);
  // Started outside Hatchabot after the boot's sweeps: its container runs, its record says stopped.
  const { runtimeRef } = await provider.provision({ agentId: 'garden', slug: 'garden', workspace: { files: {}, configPatch: { agentId: 'garden', authMode: 'api-key' } }, env: {} } as never);
  await provider.start(runtimeRef);
  store!.insertAgent({ id: 'garden', ownerId: LOCAL_OWNER, name: 'Garden', slug: 'garden', state: 'PROVISIONING', aiProfileId: 'p1', hostId: 'host-local-default',
    persona: '', sharedMemory: true, webOnly: true, createdAt: 'now', updatedAt: 'now' });
  store!.setAgentRuntimeRef('garden', runtimeRef);
  store!.setAgentState('garden', 'RUNNING');
  store!.setAgentState('garden', 'STOPPED');
  store!.setAppPending('garden', { source: '/srv/made-up-app', ref: 'HEAD', values: {} });
  await vi.waitFor(() => expect(asked).toHaveBeenCalledWith('garden', { failedToo: false }), { timeout: 10_000 });
  expect(store!.getAgent('garden')!.state).toBe('RUNNING');
});

/**
 * Garden, recorded stopped, its container running on the fixture provider,
 * with what `seed` gives it; its status held until `open()`, then running and
 * as healthy as `health.healthy` says: a boot reconcile that outlives its
 * wait (HATCHABOT_BOOT_RECONCILE_MS) marks it running late (HB-1756 review 1).
 */
async function gardenFoundRunningLate(seed: (store: Store) => void) {
  deps.env!.HATCHABOT_BOOT_RECONCILE_MS = '50';
  const { runtimeRef } = await provider.provision({ agentId: 'garden', slug: 'garden', workspace: { files: {}, configPatch: { agentId: 'garden', authMode: 'api-key' } }, env: {} } as never);
  await provider.start(runtimeRef);
  const db = new Database(dbPath);
  const store = new Store(db);
  store.insertAgent({ id: 'garden', ownerId: LOCAL_OWNER, name: 'Garden', slug: 'garden', state: 'PROVISIONING', aiProfileId: 'p1', hostId: 'host-local-default',
    persona: '', sharedMemory: true, webOnly: true, createdAt: 'now', updatedAt: 'now' });
  store.setAgentRuntimeRef('garden', runtimeRef);
  store.setAgentState('garden', 'RUNNING');
  store.setAgentState('garden', 'STOPPED');
  seed(store);
  db.close();
  let open!: () => void;
  const gate = new Promise<void>((done) => { open = done; });
  const health = { healthy: true };
  const status = provider.status.bind(provider);
  provider.status = async (ref) => {
    if (ref !== runtimeRef) return status(ref);
    await gate;
    return { phase: 'running', healthy: health.healthy } as never;
  };
  onTestFinished(() => open());
  return { open, health };
}

it('an agent the boot reconcile marks running after the boot\'s resume pass began has what follows a start: its waiting app install is asked for (HB-1756 review 1 #3)', async () => {
  const late = await gardenFoundRunningLate((store) => store.setAppPending('garden', { source: '/srv/made-up-app', ref: 'HEAD', values: {} }));
  let store: Store | undefined;
  let resumed = false;
  let asked: MockInstance | undefined;
  throughRegistration((args, handle) => {
    store = args[1].store;
    asked = vi.spyOn(handle.services.apps.installed, 'runPendingApp').mockResolvedValue(undefined);
    const resume = handle.resumeOperations;
    handle.resumeOperations = async (early) => { await resume(early); resumed = true; };
  });
  running = await start(deps);
  // The boot's pass is over, and found it stopped: its sweep of waiting installs passed it by.
  await vi.waitFor(() => expect(resumed).toBe(true), { timeout: 10_000 });
  expect(store!.getAgent('garden')!.state).toBe('STOPPED');
  expect(asked).not.toHaveBeenCalled();
  late.open();
  await vi.waitFor(() => expect(asked).toHaveBeenCalledWith('garden', { failedToo: false }), { timeout: 10_000 });
  expect(store!.getAgent('garden')!.state).toBe('RUNNING');
});

it('an agent the boot reconcile marks running before the routes exist has all of what follows a start once, though its record owes none of it (HB-1756)', async () => {
  const { runtimeRef } = await provider.provision({ agentId: 'garden', slug: 'garden', workspace: { files: {}, configPatch: { agentId: 'garden', authMode: 'api-key' } }, env: {} } as never);
  await provider.start(runtimeRef);
  {
    const db = new Database(dbPath);
    const seeded = new Store(db);
    seeded.insertAgent({ id: 'garden', ownerId: LOCAL_OWNER, name: 'Garden', slug: 'garden', state: 'PROVISIONING', aiProfileId: 'p1', hostId: 'host-local-default',
      persona: '', sharedMemory: true, webOnly: true, createdAt: 'now', updatedAt: 'now' });
    seeded.setAgentRuntimeRef('garden', runtimeRef);
    seeded.setAgentState('garden', 'RUNNING');
    seeded.setAgentState('garden', 'STOPPED');
    db.close();
  }
  let store: Store | undefined;
  let limits: MockInstance | undefined;
  let atRegistration: string | undefined;
  let resumed = false;
  const forGarden = () => limits!.mock.calls.filter(([o]) => JSON.stringify(o) === JSON.stringify({ agentIds: ['garden'] })).length;
  throughRegistration((args, handle) => {
    store = args[1].store;
    atRegistration = store.getAgent('garden')?.state;
    limits = vi.spyOn(handle.services.health, 'limitsCheck');
    const resume = handle.resumeOperations;
    handle.resumeOperations = async (early) => { await resume(early); resumed = true; };
  });
  running = await start(deps);
  // Marked by the boot's own reconcile, before the routes were made.
  expect(atRegistration).toBe('RUNNING');
  await vi.waitFor(() => expect(resumed).toBe(true), { timeout: 20_000 });
  await vi.waitFor(() => expect(forGarden()).toBe(1), { timeout: 10_000 });
  // Once the app's work is over, nothing more of it can run.
  await running!.stop();
  running = undefined;
  expect(forGarden()).toBe(1);
});

it('an agent the boot reconcile marks running while the old waiting installs are moved has what follows a start once, from the boot\'s pass (HB-1756 review 1 #2)', async () => {
  // It owes its rebuild hook, so the boot's pass runs what follows a start for it; unhealthy, that hook waits, still owed.
  const late = await gardenFoundRunningLate((store) => store.setRebuildHookDue('garden', '2026-01-01T00:00:00.000Z'));
  late.health.healthy = false;
  let store: Store | undefined;
  let limits: MockInstance | undefined;
  let resumed = false;
  let duringTheMove: number | undefined;
  const forGarden = () => limits!.mock.calls.filter(([o]) => JSON.stringify(o) === JSON.stringify({ agentIds: ['garden'] })).length;
  throughRegistration((args, handle) => {
    store = args[1].store;
    limits = vi.spyOn(handle.services.health, 'limitsCheck');
    const stash = handle.stashOldPendingSecrets, resume = handle.resumeOperations;
    handle.stashOldPendingSecrets = async () => {
      late.open();
      await vi.waitFor(() => expect(store!.getAgent('garden')!.state).toBe('RUNNING'), { timeout: 10_000 });
      duringTheMove = forGarden();
      await stash();
    };
    handle.resumeOperations = async (early) => { await resume(early); resumed = true; };
  });
  running = await start(deps);
  // Marked during the move, it was not handed on then: it is the pass's, once.
  expect(duringTheMove).toBe(0);
  await vi.waitFor(() => expect(forGarden()).toBe(1), { timeout: 10_000 });
  late.health.healthy = true;
  await vi.waitFor(() => expect(resumed).toBe(true), { timeout: 20_000 });
  expect(forGarden()).toBe(1);
});

it('an agent the boot reconcile marks running while the boot settles an owner\'s Start has what follows a start once (HB-1717 review 1 #2)', async () => {
  // It owes its rebuild hook, so what follows a start runs for it; unhealthy, that hook waits, still owed.
  const late = await gardenFoundRunningLate((store) => store.setRebuildHookDue('garden', '2026-01-01T00:00:00.000Z'));
  late.health.healthy = false;
  // An owner's Start of another agent a restart cut off: the boot's settle asks its runtime, which waits.
  const { runtimeRef: kitchenRef } = await provider.provision({ agentId: 'kitchen', slug: 'kitchen', workspace: { files: {}, configPatch: { agentId: 'kitchen', authMode: 'api-key' } }, env: {} } as never);
  await provider.start(kitchenRef);
  {
    const db = new Database(dbPath);
    const store = new Store(db);
    store.insertAgent({ id: 'kitchen', ownerId: LOCAL_OWNER, name: 'Kitchen', slug: 'kitchen', state: 'PROVISIONING', aiProfileId: 'p1', hostId: 'host-local-default',
      persona: '', sharedMemory: true, webOnly: true, createdAt: 'now, later', updatedAt: 'now' });
    store.setAgentRuntimeRef('kitchen', kitchenRef);
    store.setAgentState('kitchen', 'RUNNING');
    store.setAgentState('kitchen', 'STOPPED');
    store.setAgentHold('kitchen', 'owner-start', JSON.stringify({ at: new Date().toISOString(), ref: kitchenRef, host: 'host-local-default' }));
    db.close();
  }
  let letGo!: () => void;
  const kitchenGate = new Promise<void>((done) => { letGo = done; });
  let kitchenAsked = 0;
  const status = provider.status.bind(provider);
  provider.status = async (ref) => {
    if (ref !== kitchenRef) return status(ref);
    kitchenAsked++;
    await kitchenGate;
    return { phase: 'running', healthy: true } as never;
  };
  onTestFinished(() => letGo());
  let store: Store | undefined;
  let limits: MockInstance | undefined;
  let resumed = false;
  const forGarden = () => limits!.mock.calls.filter(([o]) => JSON.stringify(o) === JSON.stringify({ agentIds: ['garden'] })).length;
  throughRegistration((args, handle) => {
    store = args[1].store;
    limits = vi.spyOn(handle.services.health, 'limitsCheck');
    const resume = handle.resumeOperations;
    handle.resumeOperations = async (early) => { await resume(early); resumed = true; };
  });
  running = await start(deps);
  // The boot reconcile waits on Garden, listed first, so this ask is the settle's.
  await vi.waitFor(() => expect(kitchenAsked).toBe(1), { timeout: 10_000 });
  late.open();
  await vi.waitFor(() => expect(store!.getAgent('garden')!.state).toBe('RUNNING'), { timeout: 10_000 });
  await vi.waitFor(() => expect(forGarden()).toBe(1), { timeout: 10_000 });
  letGo();
  late.health.healthy = true;
  await vi.waitFor(() => expect(resumed).toBe(true), { timeout: 20_000 });
  expect(forGarden()).toBe(1);
});

it('a stop signal while the start reads the docker context stops it in order: the database closed, the install let go, and the start cancelled (HB-1724)', async () => {
  const asked = join(dir, 'asked'), release = join(dir, 'release');
  // A client that holds its answer until released (20 s at most).
  writeFileSync(join(dir, 'docker'), `#!/bin/sh
if [ "$1 $2" = 'context inspect' ]; then
  : > '${asked}'; i=0
  while [ ! -f '${release}' ] && [ $i -lt 400 ]; do /bin/sleep 0.05; i=$((i+1)); done
  echo default
fi
exit 0
`, { mode: 0o700 });
  const database = vi.spyOn(databaseShutdown, 'registerDatabaseShutdown');
  const listen = vi.fn(async () => '');
  prepareHttp = (app) => { vi.spyOn(app, 'listen').mockImplementation(listen); };
  const exit = vi.fn();
  let settled: string | undefined;
  const starting = start({ ...deps, exit }).then((app) => { running = app; settled = 'started'; }, (error: Error) => { settled = error.name; });
  try {
    await vi.waitFor(() => expect(existsSync(asked)).toBe(true), { timeout: 10_000 });
    expect(signals.emit('SIGTERM')).toBe(true);
    await vi.waitFor(() => expect(exit).toHaveBeenCalled(), { timeout: 10_000 });
    expect(database.mock.calls[0]![1].open).toBe(false);
  } finally { writeFileSync(release, ''); await starting; }
  expect(settled).toBe('StartupCancelledError');
  expect(exit.mock.calls).toEqual([[0]]);
  expect(listen).not.toHaveBeenCalled();
  lock.holdInstanceLock(dbPath, 0).release();
});

it('shares the sign-in link count with the invitation routes', async () => {
  const create = auth.createSignInThrottle;
  const build = vi.spyOn(auth, 'createSignInThrottle').mockImplementation(recorder => {
    const guard = create(recorder);
    return { ...guard, throttled: vi.fn(guard.throttled), noteFailure: vi.fn(guard.noteFailure) };
  });
  vi.stubEnv('HATCHABOT_LOGIN_FAILS_PER_WINDOW', '1');
  deps.env!.HATCHABOT_AUTH = 'accounts';
  running = await start(deps);
  const claim = '/v1/local-accounts/claim?code=fixture';
  const invite = '/v1/invites/fixture';
  const get = (remoteAddress: string, url: string) => running!.app.inject({ remoteAddress, url });
  try {
    expect(build).toHaveBeenCalledTimes(1);
    expect((await get('192.0.2.42', claim)).statusCode).toBe(404);
    expect((await get('192.0.2.42', invite)).statusCode).toBe(429);
    const miss = await get('192.0.2.43', invite);
    expect(miss.statusCode).toBe(200);
    expect(miss.json()).toMatchObject({ valid: false, reason: 'unknown' });
    expect((await get('192.0.2.43', claim)).statusCode).toBe(429);
    const guard: ReturnType<typeof auth.createSignInThrottle> = build.mock.results[0]!.value!;
    const linkCalls = (calls: Parameters<typeof guard.noteFailure>[]) =>
      calls.map(([req, who, scope]) => [req.url, who, scope]);
    expect(linkCalls(vi.mocked(guard.throttled).mock.calls)).toEqual([
      [claim, undefined, 'link'], [invite, undefined, 'link'], [invite, undefined, 'link'], [claim, undefined, 'link'],
    ]);
    expect(linkCalls(vi.mocked(guard.noteFailure).mock.calls)).toEqual([
      [claim, undefined, 'link'], [invite, undefined, 'link'],
    ]);
  } finally { auth._resetLoginThrottle(); }
});

it.each(['accounts', 'identity', 'password'] as const)('shares the security instance with both registrations in %s mode', async mode => {
  Object.assign(deps.env!, { HATCHABOT_AUTH: mode, HATCHABOT_GCP_PROJECT: 'fixture-project' });
  const build = vi.spyOn(security, 'createSecurity');
  const signIn = vi.spyOn(auth, 'registerAuth');
  const routesBuilt = vi.spyOn(routes, 'registerRoutes');
  running = await start(deps);
  expect(build).toHaveBeenCalledTimes(1);
  expect(build.mock.calls[0]![0].store).toBe(routesBuilt.mock.calls[0]![1].store.accounts);
  const instance = build.mock.results[0]!.value;
  expect(signIn.mock.calls[0]![2]?.security).toBe(instance);
  expect(routesBuilt.mock.calls[0]![1].security).toBe(instance);
  const graph = await routesBuilt.mock.results[0]!.value!;
  expect(graph.services.accounts.security).toBe(instance);
});

it('uses one security service for personal and machine-owner sign-out', async () => {
  const build = vi.spyOn(security, 'createSecurity');
  deps.env!.HATCHABOT_AUTH = 'accounts';
  running = await start(deps);
  expect(build).toHaveBeenCalledTimes(1);
  const end = vi.spyOn(build.mock.results[0]!.value!, 'endSessions');
  const credentials = { username: 'fixture', password: 'fixture password' };
  const bootstrap = await running.app.inject({ method: 'POST', url: '/v1/local-accounts/bootstrap', payload: credentials });
  expect(bootstrap.statusCode).toBe(201);
  const { id } = bootstrap.json();
  for (const url of ['/v1/logout/everywhere', '/v1/security/sign-out/' + id]) {
    const login = await running.app.inject({ method: 'POST', url: '/v1/login', payload: credentials });
    const headers = { cookie: login.cookies.map(c => c.name + '=' + c.value).join('; ') };
    expect((await running.app.inject({ method: 'POST', url, headers })).statusCode).toBe(200);
    expect((await running.app.inject({ url: '/v1/agents', headers })).statusCode).toBe(401);
  }
  expect(end.mock.calls).toEqual([[id], [id, { recordBy: { by: id } }]]);
});

it('starts a Google-owned database in identity mode with the configured project for both registrations', async () => {
  const db = new Database(dbPath);
  try { seedOwners(db, 'hosts'); } finally { db.close(); }
  Object.assign(deps.env!, { HATCHABOT_AUTH: 'identity', HATCHABOT_GCP_PROJECT: 'fixture-project' });
  const signIn = vi.spyOn(auth, 'registerAuth');
  const api = vi.spyOn(routes, 'registerRoutes');
  running = await start(deps);
  const verifier = signIn.mock.calls[0]![1].verifier;
  expect(verifier?.issuer).toBe('https://securetoken.google.com/fixture-project');
  expect(api.mock.calls[0]![1].verifier).toBe(verifier);
});

// Both CLI tools belong to this fixture. A jump-host configuration leaves
// reachability to the Docker client, so the SSH probe never opens a socket.
function volumeWarningDaemons() {
  writeFileSync(join(dir, 'ssh'), '#!/bin/sh\necho "proxyjump fixture-jump"\n', { mode: 0o700 });
  writeFileSync(join(dir, 'docker'), `#!/bin/sh
daemon=local
if [ "$1" = -H ]; then daemon=$2; shift 2; fi
if [ "$1" = ps ]; then echo "$daemon cannot list writers" >&2; exit 1; fi
# Root Docker, as a daemon answers (HB-1720): sign-in is off here.
if [ "$1 $3" = 'info ${DAEMON_KIND_FORMAT}' ]; then echo '29.1.3|Ubuntu 24.04|[name=seccomp]'; exit 0; fi
if [ "$1" = run ]; then
  case " $* " in *" -i "*)
    echo "$daemon" > "$HOME/upload-daemon"
    /bin/cat > "$HOME/upload-bytes" ;;
  esac
fi
exit 0
`, { mode: 0o700 });
  resetVolumeWritersForTests();
}

function insertWriter(store: Store, id: string, hostId: string, runtimeRef: string) {
  store.insertAgent({ id, ownerId: LOCAL_OWNER, name: 'Kitchen Helper', slug: id, state: 'RUNNING',
    aiProfileId: 'profile', hostId, runtimeRef, persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now' });
}

function expectWriterWarning(store: Store, id: string, runtimeRef: string, daemon: string) {
  const detail = { runtimeRef, error: expect.stringContaining(daemon + ' cannot list writers') };
  expect(store.listEvents([id], 1, { eventLike: ['volume.writers_unlisted'] })).toMatchObject([
    { agentId: id, event: 'volume.writers_unlisted', detail },
  ]);
  expect(warn).toHaveBeenCalledWith(expect.objectContaining({ agentId: id, ...detail }), 'volume.writers_unlisted');
}

it.each(['installed', 'caller-built'])('records a volume warning from the %s local provider and a registered runner', async source => {
  volumeWarningDaemons();
  const registration = vi.spyOn(routes, 'registerRoutes');
  let callerLocal: LocalDockerProvider | undefined;
  const custom = vi.fn((volumeEvent: VolumeEventSink) => {
    callerLocal = new LocalDockerProvider({ volumeEvent, docker: join(dir, 'docker') });
    return new Map([['local-docker', callerLocal]]);
  });
  running = await start({ ...deps, createProviders: source === 'caller-built' ? custom : undefined });
  const { store, hostProviders } = registration.mock.calls[0]![1];
  if (source === 'caller-built') {
    expect(custom).toHaveBeenCalledOnce();
    expect(hostProviders!.providerFor('host-local-default')).toBe(callerLocal);
  }
  const endpoint = 'ssh://fixture-runner.invalid';
  store.insertHost({ id: 'runner', ownerId: LOCAL_OWNER, kind: 'cloud', name: 'Fixture runner',
    provider: 'remote-docker', settings: { dockerHost: endpoint }, createdAt: 'now' });
  // Two daemons can have containers with exactly the same name.
  const ref = 'docker://hatchabot-kitchen-helper';
  insertWriter(store, 'local-agent', 'host-local-default', ref);
  insertWriter(store, 'runner-agent', 'runner', ref);
  for (const [host, id, daemon] of [['host-local-default', 'local-agent', 'local'], ['runner', 'runner-agent', endpoint]] as const) {
    expect((await hostProviders!.providerFor(host).execShellOnVolume(ref, 'echo fixture')).code).toBe(0);
    expectWriterWarning(store, id, ref, daemon);
  }
});

it.each(['default cache', 'cache factory'])('records standalone route warnings with the %s before and after an endpoint change', async cache => {
  volumeWarningDaemons();
  const w = testWorld({ localOwner: LOCAL_OWNER });
  w.f.log.warn = warn;
  const ref = 'docker://hatchabot-standalone';
  const first = 'ssh://first.invalid', second = 'ssh://second.invalid';
  w.store.insertHost({ id: 'runner', ownerId: LOCAL_OWNER, kind: 'cloud', provider: 'remote-docker',
    name: 'Fixture runner', settings: { dockerHost: first }, createdAt: 'now' });
  insertWriter(w.store, 'local-agent', 'h1', ref);
  insertWriter(w.store, 'runner-agent', 'runner', ref);
  try {
    let cached!: LocalDockerProvider;
    if (cache === 'cache factory') {
      await w.register({ remoteProviders: volumeEventForHost => {
        cached = new LocalDockerProvider({ host: first, volumeEvent: volumeEventForHost('runner') });
        vi.spyOn(cached, 'writeToVolume');
        return new Map([['runner:' + first, cached]]);
      } });
    } else {
      await w.register();
    }
    const upload = async (endpoint: string) => {
      const payload = Buffer.from('note for ' + endpoint);
      const response = await w.f.inject({ method: 'PUT', url: '/v1/agents/runner-agent/fs/file?name=note.txt',
        headers: { 'content-type': 'application/octet-stream' }, payload });
      expect(response.statusCode, response.payload).toBe(200);
      expectWriterWarning(w.store, 'runner-agent', ref, endpoint);
      expect(readFileSync(join(dir, 'upload-daemon'), 'utf8').trim()).toBe(endpoint);
      expect(readFileSync(join(dir, 'upload-bytes'))).toEqual(payload);
    };
    await upload(first);
    if (cache === 'cache factory') expect(cached.writeToVolume).toHaveBeenCalledOnce();
    w.db.prepare('UPDATE hosts SET settings = ? WHERE id = ?').run(JSON.stringify({ dockerHost: second }), 'runner');
    await upload(second);
    expect(w.store.listEvents(['local-agent'])).toEqual([]);
  } finally { await w.f.close(); w.db.close(); }
});

it('sweeps old one-shots at start and every ten minutes until stopped', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'clearTimeout', 'setTimeout'] });
  const sweep = vi.fn(async () => 0);
  provider.oneShots = { sweepOneShots: sweep, stopVolumeWriters: async () => undefined, forgetVolumeWriters: () => {} };
  const runner = new MockProvider();
  const runnerSweep = vi.fn(async () => 0);
  runner.oneShots = { ...provider.oneShots, sweepOneShots: runnerSweep };
  const db = new Database(dbPath);
  new Store(db).insertHost({ id: 'runner', kind: 'cloud', name: 'Fixture runner', ownerId: 'owner',
    provider: 'mock', settings: {}, createdAt: 'now' });
  db.close();
  const build = hostProviders.createHostProviders;
  vi.spyOn(hostProviders, 'createHostProviders').mockImplementation((input) => {
    const hosts = build(input);
    const resolve = hosts.providerFor;
    return { ...hosts, providerFor: (id) => id === 'runner' ? runner : resolve(id) };
  });
  const args = [{ created: true, notThisProcess: true }];
  const listen = vi.fn(async () => {
    expect(sweep.mock.calls).toEqual([args]);
    expect(runnerSweep.mock.calls).toEqual([args]);
    return '';
  });
  prepareHttp = (app) => { vi.spyOn(app, 'listen').mockImplementation(listen); };
  running = await start(deps);
  expect(listen).toHaveBeenCalledOnce();
  expect(sweep.mock.calls).toEqual([args]);
  await vi.advanceTimersByTimeAsync(599_999);
  expect(runnerSweep).toHaveBeenCalledTimes(1);
  expect(sweep).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(runnerSweep.mock.calls).toEqual([args, args]);
  expect(sweep.mock.calls).toEqual([args, args]);
  await vi.advanceTimersByTimeAsync(600_000);
  expect(runnerSweep.mock.calls).toEqual([args, args, args]);
  expect(sweep.mock.calls).toEqual([args, args, args]);
  await running.stop();
  await vi.advanceTimersByTimeAsync(600_000);
  expect(runnerSweep).toHaveBeenCalledTimes(3);
  expect(sweep).toHaveBeenCalledTimes(3);
});

it('drops obsolete holds before reconcile and passes the interrupted cards to the notification service before serving', async () => {
  const db = new Database(dbPath);
  const store = new Store(db);
  store.setAgentHold('fixture', 'model-apply', 'previous');
  db.prepare("UPDATE agent_holds SET at = '2026-01-01'").run();
  db.prepare("INSERT INTO agent_holds VALUES (?, ?, ?, ?)").run('fixture', 'later-kind', 'value', '2026-01-01');
  store.insertOperation({ id: 'previous', agentId: 'fixture', kind: 'import', status: 'running',
    bootId: 'previous-boot', params: {}, requestedAt: '2026-01-01', updatedAt: '2026-01-01' });
  store.mgmtCards.putMgmtProposal({ id: 'card', ownerId: 'owner', status: 'pending', createdAtMs: 1, expiresAtMs: 100 });
  store.mgmtCards.resolveMgmtProposal('card', 'confirmed', 2);
  db.close();
  writeFileSync(mark, '2026-02-01T00:00:00Z\n');

  const interrupt = operations.markInterrupted;
  const atInterruption: unknown[] = [];
  let markedWith: operations.OperationRecorder | undefined;
  vi.spyOn(operations, 'markInterrupted').mockImplementationOnce((recorder) => {
    markedWith = recorder;
    atInterruption.push((recorder.store as Store).agentHold('fixture', 'model-apply')); // the boot's whole store, read here
    return interrupt(recorder);
  });
  const reconcileAgents = reconcile.reconcileAgents;
  const seen: unknown[] = [];
  vi.spyOn(reconcile, 'reconcileAgents').mockImplementation((...args) => {
    seen.push(args[0].getOperation('previous')?.status);
    return reconcileAgents(...args);
  });
  const told = vi.fn();
  let handed: { journal?: unknown; store?: unknown } = {};
  throughRegistration((args, handle) => {
    handed = { journal: args[1].operationJournal, store: args[1].store };
    const tell = handle.tellInterruptedConfirms;
    handle.tellInterruptedConfirms = async (cards) => { told(cards); await tell(cards); };
  });
  // The boot's operation lines go to the app's log (the journal).
  const journal: unknown[] = [];
  prepareHttp = (app) => {
    app.log.warn = warn;
    app.log.info = ((detail: { op?: unknown }, event?: unknown) => { if (typeof event === 'string' && event.startsWith('op.')) journal.push([event, detail.op]); }) as never;
    vi.spyOn(app, 'listen').mockImplementation(async () => {
      expect(atInterruption).toEqual([undefined]);
      expect(seen).toEqual(['interrupted']);
      expect(told).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ id: 'card', ownerId: 'owner' })]);
      return '';
    });
  };
  running = await start(deps);
  // The boot's restart and the routes' operations and recovery: one store and one journal (HB-1654).
  expect(markedWith).toBeDefined();
  expect(handed.journal).toBe(markedWith!.journal);
  expect(handed.store).toBe(markedWith!.store);
  expect(journal).toContainEqual(['op.interrupted', 'previous']);
  expect(warn).toHaveBeenCalledWith(expect.objectContaining({ noteKept: expect.stringContaining('later-kind') }), 'holds.dropped_after_rollback');
  expect(existsSync(mark)).toBe(true);
  expect(JSON.parse(readFileSync(folder.folderMarkPath(dbPath), 'utf8')).database).toBe(dbPath);
});

it('logs a rollback read failure and folder-mark warnings and continues startup', async () => {
  vi.spyOn(rollback, 'takeRollbackMark').mockImplementation(() => { throw new Error('fixture read failed'); });
  const other = join(dir, 'other.sqlite');
  vi.spyOn(folder, 'markFolder').mockReturnValue({ others: [other], unwritten: 'fixture read-only' });
  running = await start(deps);
  expect(warn).toHaveBeenCalledWith(expect.objectContaining({ failed: 'fixture read failed' }), 'holds.rollback_drop_failed');
  expect(warn).toHaveBeenCalledWith({ folder: dir, others: [other] }, expect.stringContaining(folder.sharedFolderFix(dbPath)));
  expect(warn).toHaveBeenCalledWith(expect.objectContaining({ mark: folder.folderMarkPath(dbPath), error: 'fixture read-only' }), expect.stringContaining('data.folder_mark_unwritten'));
  expect((await running.app.inject('/healthz')).json()).toEqual({ ok: true });
});

it('continues after a folder-mark error and sweeps only the given database’s move copies', async () => {
  vi.spyOn(folder, 'markFolder').mockImplementation(() => { throw new Error('fixture mark failed'); });
  const other = join(dir, 'other.sqlite');
  vi.stubEnv('HATCHABOT_DB', other);
  deps.env!.HATCHABOT_DB = other;
  const otherCopy = join(folder.moveCopyFolder(other), 'other.tgz');
  mkdirSync(dirname(otherCopy));
  writeFileSync(otherCopy, 'other install');
  const runner = new MockProvider();
  runner.daemonId = async () => 'fixture-runner';
  deps.createProviders = () => new Map([['local-docker', provider], ['mock', runner]]);
  const build = vi.spyOn(moves, 'createMoves');
  running = await start(deps);
  expect(warn).toHaveBeenCalledWith({ err: 'Error: fixture mark failed' }, 'data.folder_mark_failed');
  const store = build.mock.calls[0]![0].store;
  store.insertHost({ id: 'target', kind: 'cloud', provider: 'mock', name: 'Runner', settings: {}, ownerId: 'owner', createdAt: 'now' });
  store.insertAgent({ id: 'fixture', ownerId: 'owner', name: 'Fixture', slug: 'fixture', state: 'STOPPED',
    aiProfileId: 'profile', hostId: 'host-local-default', runtimeRef: 'fixture', persona: '', sharedMemory: false,
    createdAt: 'now', updatedAt: 'now' });
  // Interrupt a real move at the snapshot write, leaving the file for the next boot.
  const write = vi.spyOn(provider, 'exportStateToFile').mockImplementation(async (_ref, path) => {
    writeFileSync(path, 'partial fixture');
    throw new Error('interrupted write');
  });
  vi.spyOn(backupFiles, 'dropMoveCopy').mockImplementationOnce(() => {});
  const service = build.mock.results[0]!.value as moves.Moves;
  await expect(service.moveToHost(store.getAgent('fixture')!, store.getHost('target')!,
    { dropPin: false, requestedBy: 'owner', preflightRefusal: () => undefined, onOperation: () => {} })).rejects.toThrow('interrupted write');
  const path = write.mock.calls[0]![1];
  try {
    expect(dirname(path)).toBe(folder.moveCopyFolder(dbPath));
    expect(existsSync(path)).toBe(true);
    await running.stop();
    running = await start(deps);
    expect(existsSync(path)).toBe(false);
    expect(readFileSync(otherCopy, 'utf8')).toBe('other install');
  } finally { backupFiles.dropMoveCopy(path); }
});

it('a failed listen releases the install and leaves the rollback note at the time the script wrote it', async () => {
  const boot = Date.parse('2026-01-01T00:00:00Z');
  const note = '2026-01-01T00:00:03Z\n';
  prepareHttp = (app) => {
    vi.spyOn(app, 'listen').mockImplementation(async () => {
      writeFileSync(mark, note);
      utimesSync(mark, new Date(boot + 3000), new Date(boot + 3000));
      throw new Error('fixture listen failed');
    });
  };
  await expect(start({ ...deps, now: () => boot })).rejects.toThrow('fixture listen failed');
  expect(readFileSync(mark, 'utf8')).toBe(note);
  expect(signals.listenerCount('SIGTERM')).toBe(0);
  lock.holdInstanceLock(dbPath, 0).release();
});

function latch() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  return { wait, release };
}

it('reports a fatal listen error even when a signal joins the failed start’s drain', async () => {
  const checkpoint = latch(), entered = latch();
  vi.spyOn(databaseShutdown, 'registerDatabaseShutdown').mockImplementation((owner, db) =>
    registerDatabaseShutdown(owner, db, async () => { entered.release(); await checkpoint.wait; }));
  const failure = new Error('fixture address in use');
  prepareHttp = (app) => { vi.spyOn(app, 'listen').mockRejectedValue(failure); };
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const exit = vi.fn();
  const starting = start({ ...deps, exit });
  await entered.wait;
  try { expect(signals.emit('SIGTERM')).toBe(true); }
  finally { checkpoint.release(); }
  await expect(starting).rejects.toBe(failure);
  expect(error).toHaveBeenCalledWith(failure);
  expect(exit.mock.calls).toEqual([[1]]);
});

it('a signal during reconciliation cancels startup after the last write and unlock', async () => {
  const held = latch(), entered = latch();
  vi.spyOn(reconcile, 'reconcileAgents').mockImplementation(async () => {
    entered.release(); await held.wait;
  });
  const database = vi.spyOn(databaseShutdown, 'registerDatabaseShutdown');
  const listen = vi.fn(async () => '');
  prepareHttp = (app) => { vi.spyOn(app, 'listen').mockImplementation(listen); };
  const settled = vi.fn();
  const starting = start(deps).then(settled, (error: Error) => { settled(error.name); });
  await entered.wait;
  const db = database.mock.calls[0]![1];
  signals.emit('SIGINT');
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(db.open).toBe(true);
    expect(settled).not.toHaveBeenCalled();
  } finally { held.release(); await starting; }
  expect(settled.mock.calls).toEqual([['StartupCancelledError']]);
  expect(listen).not.toHaveBeenCalled();
  expect(db.open).toBe(false);
  lock.holdInstanceLock(dbPath, 0).release();
});

it('a supervised account switch drains and calls the embedded exit policy', async () => {
  const processExit = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('Unexpected process exit'); });
  deps.env!.INVOCATION_ID = 'fixture-service';
  const exit = vi.fn();
  const database = vi.spyOn(databaseShutdown, 'registerDatabaseShutdown');
  running = await start({ ...deps, exit });
  const response = await running.app.inject({ method: 'POST', url: '/v1/auth/family-accounts',
    payload: { username: 'fixture', password: 'fixture password' } });
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json().restarting).toBe(true);
  await vi.waitFor(() => expect(exit.mock.calls).toEqual([[0]]), { timeout: 5000 });
  expect(processExit).not.toHaveBeenCalled();
  expect(database.mock.calls[0]![1].open).toBe(false);
  lock.holdInstanceLock(dbPath, 0).release();
});

it('finishes an admitted write, closes the database, stamps the note and then releases the lock on SIGTERM', async () => {
  const boot = Date.parse('2026-01-01T00:00:00Z');
  const stopped = boot + 60_000;
  let now = boot;
  const checkpoint = latch(), entered = latch();
  const database = vi.spyOn(databaseShutdown, 'registerDatabaseShutdown').mockImplementation((owner, db) =>
    registerDatabaseShutdown(owner, db, async () => { entered.release(); await checkpoint.wait; }));
  const hold = vi.spyOn(lock, 'holdInstanceLock');
  const exit = vi.fn();
  running = await start({ ...deps, now: () => now, exit });
  const [owner, db] = database.mock.calls[0]!;
  const close = vi.spyOn(db, 'close');
  const unlock = vi.spyOn(hold.mock.results[0]!.value as lock.InstanceLock, 'release');
  const note = '2026-01-01T00:00:03Z\n';
  writeFileSync(mark, note);
  utimesSync(mark, new Date(boot + 3000), new Date(boot + 3000));
  const restamp = rollback.restampRollbackMark;
  const atStamp: Array<{ open: boolean; locked: boolean }> = [];
  vi.spyOn(rollback, 'restampRollbackMark').mockImplementation((...args) => {
    let locked = false;
    try { lock.holdInstanceLock(dbPath, 0).release(); }
    catch (err) { if (!(err instanceof lock.InstanceLockedError)) throw err; locked = true; }
    atStamp.push({ open: db.open, locked });
    return restamp(...args);
  });
  let release!: () => void;
  const write = owner.run(async () => {
    await new Promise<void>((resolve) => { release = resolve; });
    db.exec('CREATE TABLE final_write (value INTEGER)');
    now = stopped;
  });
  signals.emit('SIGTERM');
  try {
    expect(readFileSync(mark, 'utf8')).toBe(note);
    expect(exit).not.toHaveBeenCalled();
  } finally { release(); await write; }
  await entered.wait;
  try {
    expect(signals.listenerCount('SIGTERM')).toBe(1);
    expect(signals.listenerCount('SIGINT')).toBe(1);
    expect(signals.emit('SIGINT')).toBe(true);
    expect(exit).not.toHaveBeenCalled();
    expect(db.open).toBe(true);
  } finally { checkpoint.release(); }
  await running.stop();
  expect(close).toHaveBeenCalledOnce();
  expect(unlock).toHaveBeenCalledOnce();
  expect(atStamp).toEqual([{ open: false, locked: true }]);
  expect(readFileSync(mark, 'utf8').trim()).toBe(new Date(stopped).toISOString());
  const check = new Database(dbPath, { readonly: true });
  try { expect(check.prepare('SELECT * FROM final_write').all()).toEqual([]); } finally { check.close(); }
  lock.holdInstanceLock(dbPath, 0).release();
  expect(exit.mock.calls).toEqual([[0]]);
  expect(signals.listenerCount('SIGTERM') + signals.listenerCount('SIGINT')).toBe(0);
});

/**
 * A start with a management agent opens the door where its doorman dials
 * (HB-1716): the door reads where from the local runtime itself, as for
 * making and building one. A gateway that cannot be read yet (Docker not
 * answering) settles nothing: the start opens again until it can, or until
 * it stops (HB-1718). The port is any free one, never the real door's.
 * `logged`: what the door's wait wrote to the log.
 */
async function startManager(gateway: () => Promise<string | undefined>, opts: { running?: boolean; startedAt?: string; listed?: string; tools?: string; hookDue?: boolean; cutOffStart?: boolean; waitingInstall?: boolean; seed?: (store: Store) => void | Promise<void> } = {}) {
  vi.stubEnv('HATCHABOT_OPS_PORT', '0');
  const db = new Database(dbPath);
  const store = new Store(db);
  store.insertHost({ id: 'host-local-default', ownerId: LOCAL_OWNER, kind: 'local', provider: 'local-docker', name: 'Fixture machine', settings: {}, createdAt: 'now' });
  // `running`: its container up (Docker started it with itself), and the tool list it has is today's (`tools`: another).
  const runtimeRef = opts.running
    ? (await provider.provision({ agentId: 'manager', slug: 'hatchabot', workspace: { files: {}, configPatch: { agentId: 'hatchabot', authMode: 'api-key' } }, env: {} } as never)).runtimeRef
    : undefined;
  if (runtimeRef) await provider.start(runtimeRef);
  // `cutOffStart`: its owner's Start a restart cut off after the runtime started it, so its record still says stopped (HB-1717).
  store.insertAgent({ id: 'manager', ownerId: LOCAL_OWNER, name: 'Hatchabot', slug: 'hatchabot', state: runtimeRef && !opts.cutOffStart ? 'RUNNING' : 'STOPPED', runtimeRef,
    aiProfileId: 'profile', hostId: 'host-local-default', persona: '', sharedMemory: false, webOnly: true, ops: true, createdAt: 'now', updatedAt: 'now' } as never);
  if (runtimeRef) store.setAppliedAppVersion('manager', opts.tools ?? opsToolsFingerprint());
  // When Docker says its container started, and when its gateway last asked the door for its tools (HB-1721).
  if (runtimeRef && opts.startedAt) provider.infoOverride.set(runtimeRef, { startedAt: opts.startedAt });
  if (opts.listed) store.setAgentHold('manager', 'ops-tools-listed', opts.listed);
  // `hookDue`: its rebuild hook owed to its next start (moved while stopped), so the boot's pass owes it what follows a start.
  if (opts.waitingInstall) store.setAppPending('manager', { source: '/srv/made-up-app', ref: 'HEAD', values: {} });
  if (opts.hookDue) store.setRebuildHookDue('manager', '2026-12-01T08:00:00.000Z');
  if (runtimeRef && opts.cutOffStart) store.setAgentHold('manager', 'owner-start', JSON.stringify({ at: new Date().toISOString(), ref: runtimeRef, host: 'host-local-default' }));
  await opts.seed?.(store);
  // Observe only calls issued by Hatchabot, after all fixture containers are up.
  const stop = vi.spyOn(provider, 'stop'), begin = vi.spyOn(provider, 'start');
  const stopsBefore = stop.mock.calls.length, startsBefore = begin.mock.calls.length;
  const calls = (id = 'manager') => [
    ...stop.mock.calls.slice(stopsBefore).map(([ref], i) => ({ ref, call: 'stop', order: stop.mock.invocationCallOrder[i + stopsBefore]! })),
    ...begin.mock.calls.slice(startsBefore).map(([ref], i) => ({ ref, call: 'start', order: begin.mock.invocationCallOrder[i + startsBefore]! })),
  ].filter(e => e.ref === `mock://${id}`).sort((a, b) => a.order - b.order).map(e => e.call);
  db.close();
  provider.hostAddresses = {
    hostGatewayAddress: gateway, desktop: async () => false, loopbackPeers: async () => ({ rootless: false, desktop: false }), hostAddressForAgents: gateway, agentProxySource: async () => undefined,
  };
  const logged: string[] = [];
  const warned: string[] = [];
  const prepared = prepareHttp;
  prepareHttp = (app) => {
    prepared(app);
    app.log.info = ((detail: unknown, event?: string) => { if (typeof event === 'string' && event.startsWith('ops.door')) logged.push(`${event} ${JSON.stringify(detail)}`); }) as typeof app.log.info;
    // The late look's warnings (HB-1721).
    app.log.warn = ((detail: unknown, event?: string) => { if (typeof event === 'string' && event.startsWith('ops.tools_')) warned.push(`${event} ${JSON.stringify(detail)}`); }) as typeof app.log.warn;
  };
  const registration = vi.spyOn(routes, 'registerRoutes');
  running = await start(deps);
  const handle = await registration.mock.results[0]!.value as Awaited<ReturnType<typeof routes.registerRoutes>>;
  return { door: handle.opsDoor, logged, warned, runtimeRef, handle, calls };
}
async function startWithManager(gateway: () => Promise<string | undefined>) {
  const { door } = await startManager(gateway);
  await vi.waitFor(() => { if (!door.boundHost()) throw new Error('the boot has not opened the door yet'); });
  return door.boundHost();
}
/** What the Docker provider throws while its daemon does not answer (localDockerProvider.ts `hostGatewayAddress`). */
const notAnswering = () => Object.assign(new Error('docker did not answer the bridge gateway\'s read: failed to connect'), { userMessage: 'Docker did not answer. Try again once it is running.' });

// Only Linux answers on all of 127/8: a Mac has 127.0.0.1 alone (127.0.0.2 stands in for the bridge gateway).
it.skipIf(process.platform !== 'linux')('a start with a management agent opens its door on the local runtime\'s bridge gateway (HB-1716)', async () => {
  expect(await startWithManager(async () => '127.0.0.2')).toBe('127.0.0.2');
});

it.skipIf(process.platform !== 'linux')('a start before Docker answers opens the door on the gateway once it does, and never on loopback first (HB-1718)', async () => {
  // Where the door was at each read (the first is before the boot could open it): Docker answers from the second on.
  const seen: string[] = [];
  let door: { boundHost(): string } | undefined;
  const started = await startManager(async () => {
    seen.push(door?.boundHost() ?? '');
    if (seen.length === 1) throw notAnswering();
    return '127.0.0.2';
  });
  door = started.door;
  await vi.waitFor(() => { if (!started.door.boundHost()) throw new Error('the boot has not opened the door yet'); }, { timeout: 20_000 });
  expect(started.door.boundHost()).toBe('127.0.0.2');
  expect(seen).toEqual(['', '']);
  expect(started.logged.map((l) => l.split(' ')[0])).toEqual(['ops.door_waiting', 'ops.door_wait_ended']);
});

it('a start on Docker Desktop or rootless Docker, which has nothing to bind, opens loopback at once, with one read and no wait (HB-1718)', async () => {
  let reads = 0;
  const { door, logged } = await startManager(async () => { reads++; return undefined; });
  await vi.waitFor(() => { if (!door.boundHost()) throw new Error('the boot has not opened the door yet'); });
  expect(door.boundHost()).toBe('127.0.0.1');
  expect(reads).toBe(1);
  expect(logged).toEqual([]);
});

it('a start whose Docker never answers opens no door, and its wait ends with the stop, reading no more (HB-1718)', async () => {
  let reads = 0;
  const { door, logged } = await startManager(async () => { reads++; throw notAnswering(); });
  await vi.waitFor(() => { if (!logged.length) throw new Error('the boot has not started waiting yet'); });
  expect(logged[0]).toMatch(/^ops\.door_waiting .*did not answer/);
  expect(door.boundHost()).toBe('');
  await running!.stop();
  running = undefined;
  await vi.waitFor(() => { if (logged.length < 2) throw new Error('the wait has not ended yet'); });
  // Written once its loop is over: it reads no more (test/opsListener.test.ts counts the reads and the timers on a faked clock).
  expect(logged[1]).toMatch(/^ops\.door_wait_ended \{"opened":false,"waits":\d+\}$/);
  expect(reads).toBeGreaterThan(0);
  expect(door.boundHost()).toBe('');
});

/**
 * A manager reads its tool list once, when its gateway starts, and Docker
 * starts it with itself: one whose gateway asked while the boot's door was
 * still waiting for Docker found no door. A door that opened only after a
 * wait has each running manager restarted once (HB-1718 review). Each stop of
 * the manager's container notes where the door was then.
 */
async function managerRestarts(gateway: () => Promise<string | undefined>, opts: { startedAt?: string; listed?: string } = {}) {
  const stops: string[] = [];
  let door: { boundHost(): string } | undefined;
  vi.spyOn(provider, 'stop').mockImplementation(async function (this: MockProvider, ref: string) {
    stops.push(door?.boundHost() ?? '');
    return MockProvider.prototype.stop.call(this, ref);
  });
  const begin = vi.spyOn(provider, 'start');
  const started = await startManager(gateway, { running: true, ...opts });
  door = started.door;
  await vi.waitFor(() => { if (!started.door.boundHost()) throw new Error('the boot has not opened the door yet'); }, { timeout: 20_000 });
  return { ...started, stops, starts: () => begin.mock.calls.filter(([ref]) => ref === started.runtimeRef).length - 1 };
}

it('a start before Docker answers restarts its running manager once, after the door opened, so it asks for its tools again (HB-1718)', async () => {
  let reads = 0;
  const m = await managerRestarts(async () => { if (++reads === 1) throw notAnswering(); return undefined; });
  await vi.waitFor(() => { if (m.starts() < 1) throw new Error('the manager has not been started again yet'); }, { timeout: 20_000 });
  // Its work is the app's: once the app has stopped, nothing more of it can run.
  await running!.stop();
  running = undefined;
  expect(m.stops).toEqual(['127.0.0.1']);
  expect(m.starts()).toBe(1);
});

it('a start whose door opened at once restarts no manager whose tools are current (HB-1718)', async () => {
  const m = await managerRestarts(async () => undefined);
  // The restart would have been asked for as the door opened, as the app's work: the stop waits for it.
  await running!.stop();
  running = undefined;
  expect(m.stops).toEqual([]);
  expect(m.starts()).toBe(0);
});

it('a start whose door opened at once restarts, a while later, a running manager Docker started before the door that has not asked for its tools since its start, once (HB-1721)', async () => {
  deps.opsToolsLate = { graceMs: 50 };
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
  // Docker started it a minute ago, with itself; its gateway last asked two days ago, at its start before that.
  const m = await managerRestarts(async () => undefined, { startedAt: ago(60_000), listed: ago(2 * 86_400_000) });
  await vi.waitFor(() => { if (m.starts() < 1) throw new Error('the manager has not been started again yet'); }, { timeout: 10_000 });
  await running!.stop();
  running = undefined;
  expect(m.stops).toEqual(['127.0.0.1']);
  expect(m.starts()).toBe(1);
});

it("the late look's restart of a manager hands it to what follows a start, once (HB-1756)", async () => {
  deps.opsToolsLate = { graceMs: 50 };
  let limits: MockInstance | undefined;
  throughRegistration((_args, handle) => { limits = vi.spyOn(handle.services.health, 'limitsCheck'); });
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
  const m = await managerRestarts(async () => undefined, { startedAt: ago(60_000), listed: ago(2 * 86_400_000) });
  const forManager = () => limits!.mock.calls.filter(([o]) => JSON.stringify(o) === JSON.stringify({ agentIds: ['manager'] })).length;
  await vi.waitFor(() => { if (m.starts() < 1) throw new Error('the manager has not been started again yet'); }, { timeout: 10_000 });
  await vi.waitFor(() => expect(forManager()).toBe(1), { timeout: 10_000 });
  await running!.stop();
  running = undefined;
  expect(m.starts()).toBe(1);
  expect(forManager()).toBe(1);
});

it('a start whose door opened at once leaves running a manager that asked for its tools after its container started (HB-1721)', async () => {
  deps.opsToolsLate = { graceMs: 50 };
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
  const looked = vi.spyOn(provider, 'info');
  const m = await managerRestarts(async () => undefined, { startedAt: ago(60_000), listed: ago(30_000) });
  // The late look asked Docker when it started, and found its ask after that.
  await vi.waitFor(() => { if (!looked.mock.calls.some(([ref]) => ref === m.runtimeRef)) throw new Error('the late look has not run yet'); }, { timeout: 10_000 });
  await running!.stop();
  running = undefined;
  expect(m.stops).toEqual([]);
  expect(m.starts()).toBe(0);
});

it('the start\'s late look asks whether the manager is at work, as the idle sweep does, and leaves one that stays at work to the next start, said (HB-1721 review 1 #2)', async () => {
  deps.opsToolsLate = { graceMs: 50, retryMs: 20, looks: 2 };
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
  const busy = vi.fn(() => true);
  const m = await managerRestarts(async () => undefined, { startedAt: ago(60_000), listed: ago(2 * 86_400_000) });
  // At work (a turn in its conversation, a web chat): what the hibernation service asks, read when the look runs.
  m.handle.services.hibernation.deps.isBusy = busy;
  await vi.waitFor(() => { if (!m.warned.length) throw new Error('the late look has not given up yet'); }, { timeout: 10_000 });
  await running!.stop();
  running = undefined;
  expect(busy.mock.calls).toEqual([['manager'], ['manager']]);
  expect(m.warned).toEqual(['ops.tools_restart_left {"agentId":"manager","looks":2}']);
  expect(m.stops).toEqual([]);
  expect(m.starts()).toBe(0);
});

it('the start\'s late look leaves a manager its owner talked to on Telegram or in its console a minute before, to the next start, said (HB-1721 review 2 #2)', async () => {
  deps.opsToolsLate = { graceMs: 50, retryMs: 20, looks: 2 };
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
  const m = await managerRestarts(async () => undefined, { startedAt: ago(60_000), listed: ago(2 * 86_400_000) });
  // Its conversations, read now in its container (as for an unattended rebuild): the newest updated a minute ago, a turn that takes a while.
  const activity = vi.fn(async (_a: { id: string }) => ({ read: true, lastActiveAt: ago(60_000) }));
  m.handle.services.conversations.activityEvidence = activity;
  await vi.waitFor(() => { if (!m.warned.length) throw new Error('the late look has not given up yet'); }, { timeout: 10_000 });
  await running!.stop();
  running = undefined;
  expect(activity.mock.calls.map(([a]) => a.id)).toEqual(['manager', 'manager']);
  expect(m.warned).toEqual(['ops.tools_restart_left {"agentId":"manager","looks":2}']);
  expect(m.stops).toEqual([]);
  expect(m.starts()).toBe(0);
});

it('the start that restarted a manager confirms, a while later with its door open, that the door has not heard it, and says so (HB-1721 review 2 #1)', async () => {
  deps.opsToolsLate = { graceMs: 50, confirmMs: 50 };
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
  const m = await managerRestarts(async () => undefined, { startedAt: ago(60_000), listed: ago(2 * 86_400_000) });
  await vi.waitFor(() => { if (!m.warned.length) throw new Error('the restart has not been confirmed yet'); }, { timeout: 10_000 });
  await running!.stop();
  running = undefined;
  expect(m.starts()).toBe(1);
  expect(m.warned).toHaveLength(1);
  expect(m.warned[0]).toMatch(/^ops\.tools_unheard \{"agentId":"manager","restartedAt":"[^"]+","why":"Hatchabot restarted this manager for its tools then, and the door has not heard it ask since: its doorman cannot reach the door/);
});

it('a start restarts a running manager whose tool list changed, and the restarted manager has what follows a start, once (HB-1756)', async () => {
  let limits: MockInstance | undefined;
  throughRegistration((_args, handle) => { limits = vi.spyOn(handle.services.health, 'limitsCheck'); });
  const begin = vi.spyOn(provider, 'start');
  const started = await startManager(async () => undefined, { running: true, tools: 'an older tool list' });
  const forManager = () => limits!.mock.calls.filter(([o]) => JSON.stringify(o) === JSON.stringify({ agentIds: ['manager'] })).length;
  await vi.waitFor(() => expect(begin.mock.calls.filter(([ref]) => ref === started.runtimeRef).length).toBe(2), { timeout: 20_000 });
  await vi.waitFor(() => expect(forManager()).toBe(1), { timeout: 10_000 });
  await running!.stop();
  running = undefined;
  expect(forManager()).toBe(1);
});

it("a manager whose tool list changed and that owes its rebuild hook has what follows a start once, from its restart: the boot's pass leaves it to the restart (HB-1756 review 1 #3)", async () => {
  let limits: MockInstance | undefined;
  throughRegistration((_args, handle) => { limits = vi.spyOn(handle.services.health, 'limitsCheck'); });
  const begin = vi.spyOn(provider, 'start');
  const started = await startManager(async () => undefined, { running: true, tools: 'an older tool list', hookDue: true });
  const forManager = () => limits!.mock.calls.filter(([o]) => JSON.stringify(o) === JSON.stringify({ agentIds: ['manager'] })).length;
  await vi.waitFor(() => expect(begin.mock.calls.filter(([ref]) => ref === started.runtimeRef).length).toBe(2), { timeout: 20_000 });
  await vi.waitFor(() => expect(forManager()).toBeGreaterThanOrEqual(1), { timeout: 10_000 });
  await running!.stop();
  running = undefined;
  expect(forManager()).toBe(1);
});

// The refresh's stop fails (it throws), or the refresh finds the runtime
// not answering that it runs (it restarts nothing and says false): either
// way the manager keeps running, not restarted.
it.each([
  ['the runtime then refused to stop it', () => vi.spyOn(provider, 'stop').mockRejectedValue(new Error('made-up refusal to stop'))],
  ["the runtime's status then did not answer", () => vi.spyOn(provider, 'status').mockResolvedValue({ phase: 'unknown' } as never)],
] as const)("a manager the boot's pass left to its tools restart, which %s, has what follows a start once, from the pass (HB-1756)", async (_how, refuse) => {
  let limits: MockInstance | undefined;
  throughRegistration((_args, handle) => { limits = vi.spyOn(handle.services.health, 'limitsCheck'); });
  const begin = vi.spyOn(provider, 'start');
  const refused = refuse();
  const started = await startManager(async () => undefined, { running: true, tools: 'an older tool list', hookDue: true });
  const forManager = () => limits!.mock.calls.filter(([o]) => JSON.stringify(o) === JSON.stringify({ agentIds: ['manager'] })).length;
  await vi.waitFor(() => expect(refused).toHaveBeenCalledWith(started.runtimeRef), { timeout: 20_000 });
  await vi.waitFor(() => expect(forManager()).toBe(1), { timeout: 10_000 });
  await running!.stop();
  running = undefined;
  expect(begin.mock.calls.filter(([ref]) => ref === started.runtimeRef)).toHaveLength(1);
  expect(forManager()).toBe(1);
});

// Observe each manager reaching the real late check, after its own queued refresh.
function observeLateChecks() {
  deps.opsToolsLate = { graceMs: 1 };
  const checked = vi.fn(), finished = vi.fn();
  const look = toolsRefresh.lookForManagersThatAskedWithNoDoor;
  vi.spyOn(toolsRefresh, 'lookForManagersThatAskedWithNoDoor').mockImplementation((deps, at) => {
    const owner = deps.shutdown;
    look({ ...deps, busy: id => { checked(id); return deps.busy(id); }, shutdown: {
      get stopping() { return owner.stopping; },
      later: owner.later.bind(owner),
      run: job => owner.run(job).finally(finished),
    } }, at);
  });
  return { checked, finished };
}

function stubManagerInstall(installing = Promise.resolve()) {
  const release = { sha: 'made-up-revision', manifest: { name: 'Garden', app: 'garden', tasks: [] }, tar: Buffer.alloc(0) };
  vi.spyOn(appReleases, 'repoFor').mockResolvedValue('/srv/made-up-app');
  vi.spyOn(appReleases, 'resolveRelease').mockResolvedValue(release);
  // An install reads its release through resolveRequested (HB-1939), which calls resolveRelease inside apps.ts.
  vi.spyOn(appReleases, 'resolveRequested').mockResolvedValue(release);
  return vi.spyOn(appReleases, 'installRelease').mockImplementation(async d => {
    await installing;
    const installed = { app: 'garden', sha: release.sha, manifest: release.manifest, tasks: [] };
    d.record!(installed);
    return installed;
  });
}

function holdManagerStatus(reconcileRead: Promise<void>, settleRead: Promise<void>) {
  deps.env!.HATCHABOT_BOOT_RECONCILE_MS = '1';
  // Hold the boot reconcile's own status read. The settle reads the same provider independently.
  const sweep = reconcile.reconcileAgents;
  const heldProvider = (p: RuntimeProvider | undefined) => p && new Proxy(p, {
    get(target, key) {
      if (key === 'status') return async (ref: string) => {
        if (ref === 'mock://manager') await reconcileRead;
        return target.status(ref);
      };
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  vi.spyOn(reconcile, 'reconcileAgents').mockImplementation((st, providers, ...args) =>
    sweep(st, typeof providers === 'function' ? host => heldProvider(providers(host)) : providers, ...args));
  const status = provider.status.bind(provider);
  let settleReading = false;
  vi.spyOn(provider, 'status').mockImplementation(async ref => {
    if (ref === 'mock://manager' && !settleReading) {
      settleReading = true;
      await settleRead;
    }
    return status(ref);
  });
  return () => settleReading;
}

it.each(['settle first', 'refresh first', 'status after deadline', 'budget after deadline', 'cancelled disk intent', 'disk intent after deadline', 'current cancelled intent'] as const)(
  "a manager whose owner's Start was cut off restarts for its tools once, with one hand-off per container start (%s, HB-1790)", async order => {
    const reconcileRead = latch(), settleRead = latch(), unrelated = latch(), passOver = latch(), open = latch();
    const closed = order === 'cancelled disk intent' || order === 'disk intent after deadline';
    const cancelled = order === 'current cancelled intent';
    const install = cancelled ? stubManagerInstall() : undefined;
    const expected = cancelled ? [] : ['stop', 'start'];
    const late = observeLateChecks();
    const settlementStarted = holdManagerStatus(reconcileRead.wait, order === 'settle first' ? Promise.resolve() : settleRead.wait);
    const resume = recovery.resumeBootOperations;
    vi.spyOn(recovery, 'resumeBootOperations').mockImplementation((d, ...args) => resume({
      ...d, startOperations: () => {
        const pass = d.startOperations();
        return order === 'refresh first' ? { ...pass, all: pass.all.then(() => unrelated.wait) } : pass;
      },
    }, ...args).finally(passOver.release));
    let store!: Store, refreshed!: Promise<boolean>, limits!: MockInstance;
    throughRegistration((args, handle) => {
      store = args[1].store;
      limits = vi.spyOn(handle.services.health, 'limitsCheck');
      const pass = handle.resumeOperations;
      handle.resumeOperations = (...args) => { refreshed = args[2]!('manager'); return pass(...args); };
      handle.opsDoor = { ...handle.opsDoor, openWhenReadable: async (_machine, wait) => {
        if (order === 'settle first') await passOver.wait;
        if (closed) { wait?.waiting?.(); await open.wait; }
        return { host: '127.0.0.1', port: 0, waits: Number(closed) };
      } };
    });
    try {
      const m = await startManager(async () => undefined, {
        running: true, tools: cancelled ? opsToolsFingerprint() : 'old tools', waitingInstall: cancelled, cutOffStart: true, startedAt: '2026-01-01T00:00:00.000Z', listed: '2026-01-01T01:00:00.000Z',
        seed: st => { if (closed || cancelled) st.setAgentHold('manager', 'ops-tools-restart', JSON.stringify({ hostId: 'host-local-default', runtimeRef: 'mock://manager' })); },
      });
      if (order !== 'settle first') {
        expect(settlementStarted()).toBe(true);
        expect(store.getAgent('manager')!.state).toBe('STOPPED');
      }
      if (order === 'status after deadline' || order === 'budget after deadline') {
        await passOver.wait;
        await refreshed;
        expect(store.agentHold('manager', 'owner-start')).toBeDefined();
        expect(m.calls()).toEqual([]);
        if (order === 'status after deadline') reconcileRead.release();
        else await m.handle.services.usage.budgets.runPass();
      }
      if (order === 'disk intent after deadline') {
        await passOver.wait;
        await refreshed;
        expect(m.calls()).toEqual([]);
        await m.handle.services.usage.budgets.runPass();
      }
      settleRead.release();
      if (closed) {
        await refreshed;
        expect(store.agentHold('manager', 'ops-tools-restart')).toBeUndefined();
        expect(m.calls()).toEqual([]);
        open.release();
      }
      await vi.waitFor(() => expect(m.calls()).toEqual(expected));
      // The manager finished before the unrelated operation is allowed to finish.
      unrelated.release();
      if (!cancelled) reconcileRead.release();
      await passOver.wait;
      await vi.waitFor(() => expect(late.finished).toHaveBeenCalledOnce());
      if (install) {
        await vi.waitFor(() => expect(install).toHaveBeenCalledOnce());
        expect(store.getAppPending('manager')).toBeFalsy();
        reconcileRead.release();
      }
      await running!.stop();
      expect(m.calls()).toEqual(expected);
      expect(limits.mock.calls.filter(([o]) => JSON.stringify(o) === JSON.stringify({ agentIds: ['manager'] }))).toHaveLength(closed ? 2 : 1);
      if (closed) {
        const firstCheck = limits.mock.calls.findIndex(([o]) => JSON.stringify(o) === JSON.stringify({ agentIds: ['manager'] }));
        const stop = vi.mocked(provider.stop).mock;
        const managerStop = stop.calls.findIndex(([ref]) => ref === m.runtimeRef);
        expect(limits.mock.invocationCallOrder[firstCheck]).toBeLessThan(stop.invocationCallOrder[managerStop]!);
      }
    } finally { reconcileRead.release(); settleRead.release(); unrelated.release(); open.release(); }
  });

it.each(['stayed stopped', 'reconcile marked running'] as const)('resumes both disk intents after settlement (%s, HB-1790)', async outcome => {
  const reconcileRead = latch(), settleRead = latch(), open = latch();
  holdManagerStatus(reconcileRead.wait, settleRead.wait);
  const late = observeLateChecks();
  let closedJob!: Promise<boolean>, store!: Store;
  throughRegistration((args, handle) => {
    store = args[1].store;
    const resume = handle.resumeOperations;
    handle.resumeOperations = (...args) => { closedJob = args[2]!('manager'); return resume(...args); };
    handle.opsDoor = { ...handle.opsDoor, openWhenReadable: async (_, wait) => {
      wait?.waiting?.();
      await open.wait;
      return { host: '127.0.0.1', port: 0, waits: 1 };
    } };
  });
  try {
    const m = await startManager(async () => undefined, { running: true, cutOffStart: true, seed: async st => {
      st.setAgentHold('manager', 'ops-tools-restart', JSON.stringify({ hostId: 'host-local-default', runtimeRef: 'mock://manager' }));
      if (outcome === 'stayed stopped') await provider.stop('mock://manager');
    } });
    reconcileRead.release();
    if (outcome === 'reconcile marked running') await vi.waitFor(() => expect(store.getAgent('manager')?.state).toBe('RUNNING'));
    await closedJob; // the bounded boot settle timed out, leaving the owner intent on disk
    expect(store.agentHold('manager', 'owner-start')).toBeDefined();
    expect(m.calls()).toEqual([]);
    if (outcome === 'stayed stopped') {
      open.release();
      await vi.waitFor(() => expect(late.finished).toHaveBeenCalledOnce());
    }
    await m.handle.services.usage.budgets.runPass();
    expect(store.agentHold('manager', 'owner-start')).toBeUndefined();
    open.release();
    const expected = outcome === 'stayed stopped' ? ['start'] : ['stop', 'start'];
    await vi.waitFor(() => expect(m.calls()).toEqual(expected));
    await vi.waitFor(() => expect(late.finished).toHaveBeenCalledOnce());
    expect(store.agentHold('manager', 'ops-tools-restart')).toBeUndefined();
    expect(store.appliedAppVersion('manager')).toBe(opsToolsFingerprint());
    await running!.stop();
    expect(m.calls()).toEqual(expected);
  } finally { reconcileRead.release(); settleRead.release(); open.release(); }
});

it('the immediately open door retries after reconcile started the waiting install (HB-1790)', async () => {
  const reconcileRead = latch(), settleRead = latch(), finishInstall = latch();
  holdManagerStatus(reconcileRead.wait, settleRead.wait);
  const install = stubManagerInstall(finishInstall.wait);
  const late = observeLateChecks();
  const refresh = vi.spyOn(toolsRefresh, 'refreshOpsAgentTools');
  let store!: Store;
  throughRegistration((args, handle) => {
    store = args[1].store;
    handle.opsDoor = { ...handle.opsDoor, openWhenReadable: async () => ({ host: '127.0.0.1', port: 0, waits: 0 }) };
  });
  try {
    const m = await startManager(async () => undefined, { running: true, cutOffStart: true, waitingInstall: true, tools: 'old tools',
      startedAt: '2026-01-01T00:00:00.000Z', listed: '2026-01-01T01:00:00.000Z' });
    reconcileRead.release();
    await vi.waitFor(() => expect(install).toHaveBeenCalledOnce());
    settleRead.release();
    await vi.waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(heldFor('manager')).toBe('app-install');
    expect(m.calls()).toEqual([]);
    finishInstall.release();
    await vi.waitFor(() => expect(late.finished).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(store.getAppPending('manager')).toBeFalsy());
    expect(store.appliedAppVersion('manager')).toBe(opsToolsFingerprint());
    await running!.stop();
    expect(m.calls()).toEqual(['stop', 'start']);
    expect(install).toHaveBeenCalledOnce();
  } finally { reconcileRead.release(); settleRead.release(); finishInstall.release(); }
});

it('a start with no ops agent settles the boot refresh (HB-1790)', async () => {
  let completion!: Promise<boolean>;
  throughRegistration((_, handle) => {
    const resume = handle.resumeOperations;
    handle.resumeOperations = (...args) => {
      completion = args[2]!('missing-manager');
      return resume(...args);
    };
  });
  running = await start(deps);
  expect(await completion).toBe(false);
});

it('a door that opens late restarts a manager with stale tools only after it can ask for the new list (HB-1790)', async () => {
  let open!: () => void;
  const door = new Promise<void>((done) => { open = done; });
  let opened = false;
  const checked = observeLateChecks();
  const stops: boolean[] = [];
  const stop = provider.stop.bind(provider);
  vi.spyOn(provider, 'stop').mockImplementation(async ref => { stops.push(opened); await stop(ref); });
  throughRegistration((_args, handle) => {
    handle.opsDoor = { ...handle.opsDoor, openWhenReadable: async (_machine, wait) => {
      wait?.waiting?.();
      await door;
      opened = true;
      return { host: '127.0.0.1', port: 0, waits: 1 };
    } };
  });
  const m = await startManager(async () => undefined, { running: true, tools: 'old tools' });
  open();
  await vi.waitFor(() => expect(stops).toContain(true));
  await vi.waitFor(() => expect(checked.finished).toHaveBeenCalledOnce());
  await running!.stop();
  expect(stops).toEqual([true]);
  expect(m.calls()).toEqual(['stop', 'start']);
});

it.each(['current', 'stale'])('the delayed door retries the tools restart a waiting app install held, and runs its late look (%s list, HB-1790)', async tools => {
  let finishInstall!: () => void;
  const installing = new Promise<void>((done) => { finishInstall = done; });
  const install = stubManagerInstall(installing);
  let open!: () => void;
  const door = new Promise<void>((done) => { open = done; });
  const checked = observeLateChecks();
  const refresh = vi.spyOn(toolsRefresh, 'refreshOpsAgentTools');

  let store!: Store, secondRefresh = true;
  const status = provider.status.bind(provider);
  vi.spyOn(provider, 'status').mockImplementation(async ref => {
    if (ref === 'mock://manager-two' && secondRefresh && heldFor('manager-two') === 'ops-tools-restart') {
      secondRefresh = false;
      return { phase: 'unknown' };
    }
    return status(ref);
  });
  throughRegistration((args, handle) => {
    store = args[1].store;
    vi.spyOn(handle.services.conversations, 'activityEvidence').mockResolvedValue({ read: true });
    handle.opsDoor = { ...handle.opsDoor, openWhenReadable: async (_machine, wait) => {
      wait?.waiting?.();
      await door;
      return { host: '127.0.0.1', port: 0, waits: 1 };
    } };
  });
  const m = await startManager(async () => undefined, { running: true, tools: tools === 'current' ? opsToolsFingerprint() : 'old tools', waitingInstall: true,
    seed: async st => {
      const { runtimeRef } = await provider.provision({ agentId: 'manager-two', slug: 'second', workspace: { files: {}, configPatch: {} }, env: {} } as never);
      await provider.start(runtimeRef);
      st.insertAgent({ ...st.getAgent('manager')!, id: 'manager-two', ownerId: 'second-owner', slug: 'second', runtimeRef });
      provider.infoOverride.set(runtimeRef, { startedAt: '2026-01-02T00:00:00.000Z' });
      st.setAgentHold('manager-two', 'ops-tools-listed', '2026-01-01T00:00:00.000Z');
    },
  });
  try {
    await vi.waitFor(() => expect(install).toHaveBeenCalledOnce());
    expect(heldFor('manager')).toBe('app-install');
    open();
    await vi.waitFor(() => expect(refresh.mock.calls.some(args => args[4].force)).toBe(true));
    await vi.waitFor(() => expect(checked.checked).toHaveBeenCalledWith('manager-two'));
    await vi.waitFor(() => expect(store.agentHold('manager-two', 'ops-tools-listed')).toMatch(/^restarted /));
    expect(heldFor('manager')).toBe('app-install');
    expect(checked.checked).not.toHaveBeenCalledWith('manager');
    expect(m.calls('manager-two')).toEqual(['stop', 'start']);
    expect(m.calls()).toEqual([]);
  } finally { finishInstall(); open(); }
  await vi.waitFor(() => expect(store.getAppPending('manager')).toBeFalsy());
  await vi.waitFor(() => expect(checked.finished).toHaveBeenCalledTimes(2));
  expect(store.appliedAppVersion('manager')).toBe(opsToolsFingerprint());
  await running!.stop();
  expect(m.calls()).toEqual(['stop', 'start']);
  expect(m.calls('manager-two')).toEqual(['stop', 'start']);
  expect(install).toHaveBeenCalledOnce();
});

it.each(['opening during recovery', 'build opened during backoff', 'shutdown before opening'] as const)('a disk restart records the door at the container start (%s, HB-1790)', async order => {
  const door = latch(), reading = latch(), answer = latch();
  let boots = 0, store!: Store, boundAt: string | undefined;
  const checked = observeLateChecks();
  const status = provider.status.bind(provider);
  vi.spyOn(provider, 'status').mockImplementation(async ref => {
    if (heldFor('manager') === 'ops-tools-restart') { reading.release(); await answer.wait; }
    return status(ref);
  });
  throughRegistration((args, handle) => {
    store = args[1].store;
    const first = ++boots === 1;
    handle.opsDoor = { ...handle.opsDoor, openedAt: () => boundAt, openWhenReadable: async (_machine, wait) => {
      if (first) { wait?.waiting?.(); await door.wait; }
      return { host: '127.0.0.1', port: 0, waits: Number(first) };
    } };
  });
  try {
    const m = await startManager(async () => undefined, { running: true, seed: st =>
      st.setAgentHold('manager', 'ops-tools-restart', JSON.stringify({ hostId: 'host-local-default', runtimeRef: 'mock://manager' })) });
    await reading.wait;
    if (order === 'opening during recovery') {
      door.release();
      // Let the opener queue its turn while the recovery still owns this container.
      await new Promise<void>(done => setImmediate(done));
    }
    if (order === 'build opened during backoff') boundAt = new Date().toISOString();
    answer.release();
    await vi.waitFor(() => expect(store.agentHold('manager', 'ops-tools-restart')).toBeUndefined());
    if (order === 'build opened during backoff') door.release();
    if (order === 'shutdown before opening') {
      expect(m.calls()).toEqual(['stop', 'start']);
      await running!.stop();
      door.release();
      running = await start(deps); // same SQLite file and container, no recorded tools/list
    }
    await vi.waitFor(() => expect(checked.finished).toHaveBeenCalledOnce());
    await running!.stop();
    const expected = order === 'shutdown before opening' ? ['stop', 'start', 'stop', 'start'] : ['stop', 'start'];
    expect(m.calls()).toEqual(expected);
    if (order === 'shutdown before opening') {
      running = await start(deps);
      await vi.waitFor(() => expect(checked.finished).toHaveBeenCalledTimes(2));
      expect(store.appliedAppVersion('manager')).toBe(opsToolsFingerprint());
      await running.stop();
      expect(m.calls()).toEqual(expected);
    }
  } finally { door.release(); answer.release(); }
});

it('the grace check leaves the known open-door retry alone with a slow Docker clock (HB-1790)', async () => {
  const opening = latch(), late = observeLateChecks();
  let bound: string | undefined;
  throughRegistration((_, handle) => {
    vi.spyOn(handle.services.conversations, 'activityEvidence').mockResolvedValue({ read: true });
    handle.opsDoor = { ...handle.opsDoor, openedAt: () => bound, openWhenReadable: async (_, wait) => {
      wait?.waiting?.();
      await opening.wait;
      return { host: '127.0.0.1', port: 0, waits: 1 };
    } };
  });
  const begin = provider.start.bind(provider);
  vi.spyOn(provider, 'start').mockImplementation(async ref => {
    await begin(ref);
    if (heldFor('manager') === 'ops-tools-restart') {
      bound = '2026-10-01T12:00:00.000Z';
      provider.infoOverride.set(ref, { startedAt: '2026-10-01T11:00:00.000Z' });
      opening.release();
    }
  });
  const m = await startManager(async () => undefined, { running: true, listed: '2026-09-01T00:00:00.000Z',
    seed: st => st.setAgentHold('manager', 'ops-tools-restart', JSON.stringify({ hostId: 'host-local-default', runtimeRef: 'mock://manager' })) });
  await vi.waitFor(() => expect(late.finished).toHaveBeenCalledOnce());
  await running!.stop();
  expect(m.calls()).toEqual(['stop', 'start', 'stop', 'start']);
});

it.each(['replacement listed', 'old runtime listed', 'no listing'] as const)('a rebuild opened the door during backoff without a disk intent (%s, HB-1790)', async listing => {
  const late = observeLateChecks();
  const bound = '2026-10-01T09:00:00.000Z', listedAt = new Date(bound);
  let openedAt: string | undefined;
  throughRegistration(([_, { store }], handle) => {
    handle.opsDoor = { ...handle.opsDoor, openedAt: () => openedAt, openWhenReadable: async (_, wait) => {
      wait?.waiting?.();
      openedAt = bound;
      if (listing === 'old runtime listed') toolsRefresh.noteToolsListed(store, 'manager', listedAt);
      recordApplied(store, 'manager', { workspace: { configPatch: {}, files: {} } } as never);
      store.insertOperation({ id: 'backoff-build', agentId: 'manager', kind: 'rebuild', requestedAt: bound,
        params: {}, status: 'succeeded', bootId: 'fixture', updatedAt: bound, finishedAt: bound });
      if (listing === 'replacement listed') toolsRefresh.noteToolsListed(store, 'manager', listedAt);
      return { host: '127.0.0.1', port: 0, waits: 1 };
    } };
  });
  const m = await startManager(async () => undefined, { running: true, listed: '2026-09-01T08:00:00.000Z' });
  await vi.waitFor(() => expect(late.finished).toHaveBeenCalledOnce());
  await running!.stop();
  expect(m.calls()).toEqual(listing === 'replacement listed' ? [] : ['stop', 'start']);
});

it.each([true, false])('a forced retry checks a rebuild at the bind with the same runtime reference (replacement listed: %s, HB-1790)', async listed => {
  const late = observeLateChecks();
  let release!: () => void, store!: Store;
  throughRegistration((args, handle) => {
    store = args[1].store;
    handle.opsDoor = { ...handle.opsDoor, openWhenReadable: async (_machine, wait) => {
      wait?.waiting?.();
      release = markBusy('manager', 'rebuild');
      const at = new Date().toISOString();
      store.insertOperation({ id: 'fixture-rebuild', agentId: 'manager', kind: 'rebuild', requestedAt: at,
        params: {}, status: 'running', bootId: 'fixture-boot', updatedAt: at });
      return { host: '127.0.0.1', port: 0, waits: 1 };
    } };
  });
  const m = await startManager(async () => undefined, { running: true });
  try {
    await vi.waitFor(() => expect(busyWaiters('manager')).toBeGreaterThan(0));
    store.updateOperation('fixture-rebuild', { status: 'succeeded', finishedAt: new Date().toISOString() });
    if (listed) toolsRefresh.noteToolsListed(store, 'manager');
    expect(store.getAgent('manager')?.runtimeRef).toBe(m.runtimeRef);
  } finally { release(); }
  await vi.waitFor(() => expect(late.finished).toHaveBeenCalledOnce());
  await running!.stop();
  expect(m.calls()).toEqual(listed ? [] : ['stop', 'start']);
});

it('shutdown during the forced retry status read writes no tools intent (HB-1790)', async () => {
  const reading = latch(), answer = latch();
  let release!: () => void, writes!: MockInstance;
  const status = provider.status.bind(provider);
  vi.spyOn(provider, 'status').mockImplementation(async ref => {
    if (heldFor('manager') === 'ops-tools-restart') { reading.release(); await answer.wait; }
    return status(ref);
  });
  throughRegistration((args, handle) => {
    writes = vi.spyOn(args[1].store, 'setAgentHold');
    handle.opsDoor = { ...handle.opsDoor, openWhenReadable: async (_machine, wait) => {
      wait?.waiting?.();
      release = markBusy('manager', 'app-install');
      return { host: '127.0.0.1', port: 0, waits: 1 };
    } };
  });
  try {
    const m = await startManager(async () => undefined, { running: true });
    await vi.waitFor(() => expect(busyWaiters('manager')).toBeGreaterThan(0));
    release();
    await reading.wait;
    const stopped = running!.stop();
    answer.release();
    await stopped;
    expect(writes.mock.calls.filter(([, kind]) => kind === 'ops-tools-restart')).toEqual([]);
    expect(m.calls()).toEqual([]);
  } finally { release?.(); answer.release(); }
});

it('logs a manager enumeration failure when the grace timer fires (HB-1790)', async () => {
  deps.opsToolsLate = { graceMs: 1 };
  const logged = vi.fn(), prepared = prepareHttp;
  prepareHttp = app => { prepared(app); app.log.error = logged; };
  throughRegistration((_, handle) => {
    handle.opsDoor = { ...handle.opsDoor, openWhenReadable: async (_, wait) => {
      wait?.waiting?.();
      return { host: '127.0.0.1', port: 0, waits: 1 };
    } };
  });
  const look = toolsRefresh.lookForManagersThatAskedWithNoDoor;
  vi.spyOn(toolsRefresh, 'lookForManagersThatAskedWithNoDoor').mockImplementation((deps, at) => {
    vi.spyOn(deps.store, 'listOpsAgents').mockImplementationOnce(() => { throw new Error('fixture enumeration'); });
    look(deps, at);
  });
  await startManager(async () => undefined, { running: true });
  await vi.waitFor(() => expect(logged).toHaveBeenCalledWith({ err: 'Error: fixture enumeration' }, 'ops.restart_for_tools_failed'));
});

it.each(['first wait', 'bind failure'] as const)('a closed-door database read failure releases boot recovery (%s, HB-1790)', async path => {
  let completion!: Promise<boolean>;
  const checked = observeLateChecks();
  const failed = vi.fn();
  throughRegistration((args, handle) => {
    const store = args[1].store, pass = handle.resumeOperations;
    handle.resumeOperations = (...args) => { completion = args[2]!('missing-manager'); return pass(...args); };
    handle.opsDoor = { ...handle.opsDoor, openWhenReadable: async (_machine, wait) => {
      vi.spyOn(store, 'listOpsAgents').mockImplementationOnce(() => { failed(); throw new Error('fixture disk read'); });
      if (path === 'bind failure') throw new Error('fixture bind failure');
      wait?.waiting?.();
      return { host: '127.0.0.1', port: 0, waits: 1 };
    } };
  });
  const m = await startManager(async () => undefined, { running: true });
  expect(failed).toHaveBeenCalledOnce();
  expect(await completion).toBe(false);
  if (path === 'first wait') await vi.waitFor(() => expect(checked.finished).toHaveBeenCalledOnce());
  await running!.stop();
  expect(m.calls()).toEqual(path === 'first wait' ? ['stop', 'start'] : []);
});

it('the start marks the first setups that failed before their purge was marked, before its first sweep, on its own store; and a later sweep that lets a held agent go queues the setup that waits on it (HB-1739 review 1 #2, #7)', async () => {
  const order: string[] = [];
  const mark = dockerHold.markFailedFirstSetups;
  const marking = vi.spyOn(dockerHold, 'markFailedFirstSetups').mockImplementation((...args) => { order.push('mark'); return mark(...args); });
  const sweep = reconcile.reconcileAgents;
  vi.spyOn(reconcile, 'reconcileAgents').mockImplementation((...args) => { order.push('sweep'); return sweep(...args); });
  const loop = vi.spyOn(reconcile, 'startReconcileLoop');
  let handed: { store?: unknown; handle?: Awaited<ReturnType<typeof routes.registerRoutes>> } = {};
  throughRegistration((args, handle) => { handed = { store: args[1].store, handle }; });
  running = await start(deps);
  expect(order.slice(0, 2)).toEqual(['mark', 'sweep']);
  expect(marking.mock.calls[0]![0]).toBe(handed.store);
  const setupWaits = loop.mock.calls[0]![6]?.setupWaits;
  expect(setupWaits).toBeTypeOf('function');
  const queued = vi.spyOn(handed.handle!.services.lifecycle.queue, 'provisionWhenFree').mockImplementation(() => {});
  setupWaits!('fixture');
  expect(queued).toHaveBeenCalledExactlyOnceWith('fixture');
});

it('checks a running agent on the boot and daily health timers, keeping its unread finding through startup', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'clearTimeout', 'setTimeout'] });
  deps.env!.HATCHABOT_POSTURE_SWEEP_MS = '70000';
  const db = new Database(dbPath);
  const store = new Store(db);
  const { runtimeRef } = await provider.provision({ agentId: 'garden', slug: 'garden',
    workspace: { files: {}, configPatch: { agentId: 'garden', authMode: 'api-key' } }, env: {} } as never);
  await provider.start(runtimeRef);
  store.insertAgent({ id: 'garden', ownerId: LOCAL_OWNER, name: 'Garden', slug: 'garden', state: 'RUNNING', aiProfileId: 'p1',
    hostId: 'host-local-default', persona: '', runtimeRef, sharedMemory: false, createdAt: 'now', updatedAt: 'now' });
  const prior = JSON.stringify({ memory: "Memory search isn't using the built-in engine" });
  store.setAgentHold('garden', 'capability-alerts', prior);
  const reads: string[] = [];
  stubCapabilityProbe(provider, async ref => {
    reads.push(ref);
    return { code: 0, stdout: reads.length === 1 ? '{}' : '{"memory":true}', stderr: '' };
  });
  try {
    running = await start(deps);
    expect(store.agentHold('garden', 'capability-alerts')).toBe(prior);
    await vi.advanceTimersByTimeAsync(60000);
    expect(reads).toEqual([runtimeRef]);
    expect(store.agentHold('garden', 'capability-alerts')).toBe(prior);
    await vi.advanceTimersByTimeAsync(10000);
    expect(reads).toEqual([runtimeRef, runtimeRef]);
    expect(store.agentHold('garden', 'capability-alerts')).toBeUndefined();
  } finally { db.close(); }
});

it('settles a persisted row of every operation and hold kind through start, in recovery order', async () => {
  // These holds belong to agents already removed. Active work that no longer applies is
  // cleared by its feature. A saved guard or observation stays until its own consumer runs.
  const holds = {
    'class-limits': true, // the settings retry applies it after resume (HB-1819)
    'class-detach': false, 'model-apply': false, 'model-waits-image': true,
    'embed-reindex': true, 'skip-pool': true, 'pending-joins': false,
    'budget-pause': false, 'docs-sync': false, 'first-contact': false,
    'download-stop': false, 'knock-door': false, 'ops-tools-restart': true,
    'ops-tools-listed': true, 'bot-handover': false, 'owner-start': false,
    'docker-elsewhere': false, 'setup-purged': true, 'judged-image': true, 'capability-alerts': true, 'owed-hook-attempt': false, 'app-stop': true,
    'instruction-alert': true, // an observation: the next usage pass reads it (HB-0518)
    'not-answering': true, // an observation: the next sweep counts on from it, or clears it (HB-2147)
    'pending-image': true, // a guard: inert once its import or move has ended (design S91)
    'folders-at-build': true, // a fact: what its container was made with, until the next one (HB-2118)
    'copy-without-bot': true, // a fact: Archive and Delete read it (HB-2132)
    'google-to-attach': true, // a fact: its AGENTS.md and its view read it (HB-2135)
  } satisfies Record<import('../src/store/store.js').AgentHoldKind, boolean>;
  const outcomes = {
    'move-host': ['failed', /before it changed anything/], migrate: ['failed', /before anything was sent/],
    import: ['succeeded', /Imported/], 'restore-backup': ['held', /half-restored/],
    'restore-snapshot': ['succeeded', /Restored its files from "garden"/], 'adopt-workspace': ['succeeded', /after the copy/],
    archive: ['succeeded', /archived/i], provision: ['succeeded', /setup/i], rebuild: ['succeeded', /Rebuilt/],
    'app-install': ['rolled_back', /orchard install/], 'app-update': ['rolled_back', /orchard update/],
    'app-rollback': ['rolled_back', /orchard/], unarchive: ['failed', /archive/i], 'install-image': ['failed', /install it again/],
    'base-build': ['succeeded', /names candidate now/], 'backup-run': ['failed', /set it was writing is incomplete/],
    'restore-drill': ['failed', /proved nothing/],
  } satisfies Record<operations.OpKind, [string, RegExp]>;
  deps.env!.HATCHABOT_READY_POLL_MS = '1';
  vi.stubEnv('HATCHABOT_READY_POLL_MS', '1');
  const machine = new Set(['base-build', 'install-image', 'backup-run', 'restore-drill']);
  const ops = Object.keys(outcomes) as operations.OpKind[];
  const agents = ops.filter(kind => !machine.has(kind));
  seedLocalAgents(...agents.map(id => ({ id, ref: `mock://${id}`, state: 'RUNNING' as const })));
  const db = new Database(dbPath);
  const store = new Store(db);
  const kinds = Object.keys(holds) as Array<keyof typeof holds>;
  for (const kind of kinds) store.setAgentHold('orphan-' + kind, kind, 'fixture');
  const rows: Partial<Record<operations.OpKind, { step?: string; params?: Record<string, unknown> }>> = {
    'move-host': { params: { from: 'host-local-default', to: 'shed' } },
    migrate: { params: { wasRunning: false, peerName: 'Shed' } },
    'restore-backup': { step: 'replaced', params: { date: '2026-01-01' } },
    'restore-snapshot': { step: 'written', params: { label: 'garden' } },
    'adopt-workspace': { step: 'copied', params: { from: '/fixture/.openclaw/workspace-garden' } },
    archive: { step: 'bot-released' }, rebuild: { step: 'rebuilt', params: { rebuildOutcome: 'Rebuilt.' } },
    'base-build': { params: { tag: 'candidate', latest: 'fleet:latest' } },
  };
  for (const kind of ops) {
    const agentId = machine.has(kind) ? null : kind;
    if (agentId) {
      const { runtimeRef } = await provider.provision({ agentId, slug: agentId, workspace: { files: {}, configPatch: { agentId, authMode: 'api-key' } }, env: {} });
      await provider.start(runtimeRef);
    }
    const row = rows[kind];
    store.insertOperation({ id: kind, agentId, hostId: 'host-local-default', kind,
      params: row?.params ?? (kind.startsWith('app-') ? { app: 'orchard', toSha: 'abcdef' } : {}),
      step: row?.step, status: 'running', bootId: 'old', requestedAt: 'now', updatedAt: 'now' });
  }
  store.setAgentHold('import', 'setup-purged', 'old purge');
  store.insertAIProfile({ id: 'p1', ownerId: LOCAL_OWNER, name: 'Fixture source', vendor: 'anthropic', kind: 'api_key',
    model: 'claude-sonnet-4-6', secretRef: 'source-fixture', createdAt: 'then' });
  await new LocalSecretStore(db, LocalSecretStore.keyFromEnv(deps.env)).put('source-fixture', 'made-up-source');
  store.insertAgent({ ...store.getAgent('provision')!, id: 'queued-setup', slug: 'queued-setup', runtimeRef: undefined, state: 'PROVISIONING' });
  store.insertOperation({ id: 'queued-setup', agentId: 'queued-setup', kind: 'provision', params: {}, status: 'queued',
    bootId: 'old', requestedAt: 'now', updatedAt: 'now' });
  // Lose the factory's first claim and leave its tag comparison to operation recovery.
  const update = Store.prototype.updateOperation;
  let claimsRefused = 0;
  let storageFull = true;
  vi.spyOn(Store.prototype, 'updateOperation').mockImplementation(function (this: Store, id, patch) {
    if (storageFull && id === 'base-build' && patch.status === 'running') { claimsRefused++; throw new Error('fixture claim write failed'); }
    return update.call(this, id, patch);
  });
  const inspected = vi.spyOn(provider, 'inspectImage').mockResolvedValue({ id: 'same-image', labels: {}, layers: [], user: 'node' });
  for (const [id, status] of [['future-kind', 'running'], ['constructor', 'running'], ['future-queued', 'queued']]) {
    db.prepare("INSERT INTO operations (id, agent_id, kind, params, requested_at, updated_at, boot_id, status) VALUES (?, ?, ?, '{}','now','now','old',?)").run(id, id, id, status);
  }
  db.close();
  const order: string[] = [];
  const clear = Store.prototype.clearAgentHold;
  vi.spyOn(Store.prototype, 'clearAgentHold').mockImplementation(function (this: Store, ...args) {
    const changed = clear.apply(this, args);
    if (changed && ['owner-start', 'budget-pause', 'pending-joins', 'first-contact'].includes(args[1])) {
      order.push(`${args[1]} while backup-run is ${this.getOperation('backup-run')?.status}`);
    }
    return changed;
  });
  let pass!: Promise<void>;
  let retry!: () => NodeJS.Timeout;
  throughRegistration((_, handle) => {
    const resume = handle.resumeOperations;
    handle.resumeOperations = (...args) => (pass = resume(...args));
    retry = () => handle.startOperationRetryLoop(1);
  });
  running = await start(deps);
  await pass;
  const reopened = new Database(dbPath);
  try {
    const after = new Store(reopened);
    expect(claimsRefused).toBe(2);
    expect(after.getOperation('base-build')?.status).toBe('interrupted');
    storageFull = false;
    const timer = retry();
    try { await vi.waitFor(() => expect(after.getOperation('base-build')?.status).toBe('succeeded')); }
    finally { clearInterval(timer); }
    for (const [kind, [status, outcome]] of Object.entries(outcomes)) {
      expect(after.getOperation(kind), kind).toMatchObject({ status, outcome: expect.stringMatching(outcome) });
    }
    for (const kind of ['future-kind', 'constructor', 'future-queued']) {
      expect(after.getOperation(kind)).toMatchObject({ status: 'failed', outcome: 'Interrupted by a restart.' });
    }
    expect(inspected).toHaveBeenCalledWith('candidate');
    expect(inspected).toHaveBeenCalledWith('fleet:latest');
    expect(after.getAgent('archive')?.state).toBe('ARCHIVED');
    expect(after.getAgent('restore-backup')?.state).toBe('STOPPED');
    expect((await provider.status('mock://restore-backup')).phase).toBe('stopped');
    expect(after.getOperation('restore-backup')?.recovery?.actions.map(a => a.action)).toContain('put-back');
    expect(after.agentHold('import', 'setup-purged')).toBeUndefined();
    await vi.waitFor(() => expect(after.getOperation('queued-setup')?.status).toBe('succeeded'), { timeout: 15000 });
    expect((await provider.status(after.getAgent('queued-setup')!.runtimeRef!)).phase).toBe('running');
    for (const kind of kinds) expect(after.agentHold('orphan-' + kind, kind), kind).toBe(holds[kind] ? 'fixture' : undefined);
    expect(order).toEqual(['owner-start', 'budget-pause', 'pending-joins', 'first-contact']
      .map(kind => `${kind} while backup-run is interrupted`));
  } finally { reopened.close(); }
});

it.each([false, true])('observes restart dependencies with failed setups registered first (omit its marking dependency: %s)', async omitMark => {
  const order = phaseRunner.StartPlan.prototype.order;
  vi.spyOn(phaseRunner.StartPlan.prototype, 'order').mockImplementation(function (this: phaseRunner.StartPlan, phases, completed) {
    const sweep = phases.find(p => p.name === 'failed-setups');
    return order.call(this, sweep ? [sweep, ...phases.filter(p => p !== sweep)] : phases, completed);
  });
  const declare = phaseRunner.startPhase;
  vi.spyOn(phaseRunner, 'startPhase').mockImplementation((name, needs, action) =>
    declare(name, omitMark && name === 'failed-setups' ? needs.filter(n => n !== 'interrupted-work') : needs, action));
  const db = new Database(dbPath);
  const store = new Store(db);
  store.insertAgent({ id: 'garden', ownerId: LOCAL_OWNER, name: 'Garden', slug: 'garden', state: 'PROVISIONING',
    aiProfileId: 'p1', hostId: 'host-local-default', persona: '', sharedMemory: true, createdAt: 'then', updatedAt: 'then' });
  store.setAgentRuntimeRef('garden', 'mock://garden');
  store.setAgentPendingAction('garden', { type: 'bot_token', instructions: 'Fixture step' });
  store.recordEvent('garden', 'provision.failed');
  store.insertOperation({ id: 'setup', agentId: 'garden', kind: 'provision', params: {}, status: 'running',
    bootId: 'previous', requestedAt: 'then', updatedAt: 'then' });
  const sweep = reconcile.reconcileAgents;
  const observed: unknown[] = [];
  vi.spyOn(reconcile, 'reconcileAgents').mockImplementation((...args) => {
    observed.push([store.getOperation('setup')?.status, store.agentHold('garden', 'setup-purged') !== undefined]);
    return sweep(...args);
  });
  try {
    running = await start(deps);
    expect(observed[0]).toEqual(['interrupted', omitMark]);
  } finally { await running?.stop(); db.close(); }
});

it('holds only the affected class edit across a second refused startup detach, then retries it (HB-1819)', async () => {
  const db = new Database(dbPath);
  const store = new Store(db);
  store.insertAIProfile({ id: 'p1', ownerId: LOCAL_OWNER, name: 'Fixture source', vendor: 'anthropic', kind: 'api_key',
    model: 'claude-opus-4-8', models: ['claude-haiku-4-5'], secretRef: 'ai/p1', createdAt: 'then' });
  store.upsertAgentClass({ id: 'fast', name: 'Fast', ownerId: LOCAL_OWNER, model: 'claude-haiku-4-5' });
  store.upsertAgentClass({ id: 'other', name: 'Other', ownerId: LOCAL_OWNER });
  store.insertAgent({ id: 'garden', ownerId: LOCAL_OWNER, name: 'Garden', slug: 'garden', state: 'STOPPED',
    aiProfileId: 'p1', hostId: 'host-local-default', persona: '', sharedMemory: true, createdAt: 'then', updatedAt: 'then' });
  store.setAgentClassIf('garden', null, 'fast');
  store.setAgentHold('garden', 'class-detach', 'fast');
  store.insertAgent({ ...store.getAgent('garden')!, id: 'pond', name: 'Pond', slug: 'pond' });
  store.setAgentClassIf('pond', null, 'fast');
  store.setAgentModel('pond', 'claude-haiku-4-5');
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const edit = (app: FastifyInstance, id: string, owner = LOCAL_OWNER) => app.inject({ method: 'PUT',
    url: '/v1/agent-classes/' + id, headers: internalHeaders(owner), payload: { name: 'Edited ' + id, model: 'claude-opus-4-8' } });
  const admitted: number[][] = [];
  prepareHttp = app => {
    vi.spyOn(app, 'listen').mockImplementation(async () => {
      const blocked = await edit(app, 'fast');
      const stranger = await edit(app, 'fast', 'user-pond');
      admitted.push([blocked.statusCode, stranger.statusCode]);
      expect(stranger.json()).toEqual({ error: 'Not found' });
      expect(blocked.json().error).toMatch(/busy.*try again/i);
      return '';
    });
  };
  try {
    for (let boot = 0; boot < 2; boot++) {
      const refusal = vi.spyOn(Store.prototype, 'setAgentClassIf').mockImplementationOnce(() => { throw new Error('fixture disk full'); });
      running = await start(deps);
      expect(refusal).toHaveBeenCalledWith('garden', 'fast', null);
      refusal.mockRestore();
      expect(admitted[boot]).toEqual([409, 404]);
      expect.soft(store.getAgent('garden')?.model).toBeUndefined();
      expect(store.getAgentClass('fast')?.name).toBe('Fast');
      expect(store.getAgent('garden')?.classId).toBe('fast');
      expect(store.agentHold('garden', 'class-detach')).toBe('fast');
      expect((await edit(running.app, 'other')).statusCode).toBe(200);
      if (boot === 0) await running.stop();
    }
    await vi.advanceTimersByTimeAsync(10_000);
    expect(store.getAgent('garden')?.classId).toBeUndefined();
    expect(store.agentHold('garden', 'class-detach')).toBeUndefined();
    expect((await edit(running!.app, 'fast')).statusCode).toBe(200);
    expect(store.getAgentClass('fast')?.name).toBe('Edited fast');
    expect(store.getAgent('pond')?.model).toBe('claude-opus-4-8');
    expect(store.getAgent('garden')?.model).toBeUndefined();
  } finally { await running?.stop(); db.close(); }
});

it('detaches a drifted class member and claims the base build before resume, admitting requests during inspection', async () => {
  const world = testWorld({ db: new Database(dbPath), localOwner: LOCAL_OWNER });
  const { store } = world;
  store.upsertAgentClass({ id: 'old-class', ownerId: LOCAL_OWNER, name: 'Old class', aiProfileId: 'class-source' });
  store.insertAgent({ id: 'garden', ownerId: LOCAL_OWNER, name: 'Garden', slug: 'garden', state: 'STOPPED',
    aiProfileId: 'other-source', hostId: 'h1', persona: '', sharedMemory: true, createdAt: 'then', updatedAt: 'then' });
  expect(store.setAgentClassIf('garden', null, 'old-class')).toBe(true);
  store.setAgentHold('garden', 'class-detach', 'old-class');
  store.insertOperation({ id: 'build', kind: 'base-build', agentId: null, hostId: 'h1', bootId: 'previous',
    params: { tag: 'candidate', latest: 'fleet:latest' }, requestedAt: 'then', updatedAt: 'then', status: 'running' });
  deps.createProviders = () => new Map([...world.providers, ['local-docker', world.provider]]);
  const inspection = latch();
  const atInspect = vi.fn();
  vi.spyOn(world.provider, 'inspectImage').mockImplementation(async tag => {
    atInspect(tag, store.getOperation('build')?.step);
    await inspection.wait;
    return { id: 'same', labels: {}, layers: [], user: 'node' };
  });
  const atResume = vi.fn();
  throughRegistration((_, handle) => {
    const resume = handle.resumeOperations;
    handle.resumeOperations = (...args) => { atResume(store.getOperation('build')); return resume(...args); };
  });
  const atListen = vi.fn();
  let server!: FastifyInstance;
  prepareHttp = app => {
    server = app;
    vi.spyOn(app, 'listen').mockImplementation(async () => {
      atListen({
        classId: store.getAgent('garden')!.classId, detachHold: store.agentHold('garden', 'class-detach'),
        resuming: atResume.mock.calls.length > 0, inspecting: atInspect.mock.calls.length > 0,
      });
      return '';
    });
  };
  const boot = start(deps);
  try {
    await vi.waitFor(() => expect(atListen).toHaveBeenCalledOnce());
    expect(atListen).toHaveBeenCalledWith({ classId: undefined, detachHold: undefined, resuming: true, inspecting: true });
    expect(atResume).toHaveBeenCalledWith(expect.objectContaining({ step: 'checking-tags', status: 'running', bootId: operations.currentBootId() }));
    expect(atInspect).toHaveBeenCalledWith('candidate', 'checking-tags');
    await server.ready();
    const reply = vi.fn();
    inject((req, res) => server.server.emit('request', req, res), { url: '/v1/config' },
      (error, response) => reply(error, response?.statusCode));
    await vi.waitFor(() => expect(reply).toHaveBeenCalledWith(null, 200));
  } finally {
    inspection.release();
    try { running = await boot; await vi.waitFor(() => expect(store.getOperation('build')?.status).toBe('succeeded')); }
    finally { await running?.stop(); await world.f.close(); world.db.close(); }
  }
});

it('marks interrupted work and reconciles when a signed-in Docker probe answers during shutdown', async () => {
  deps.env!.HATCHABOT_PASSWORD = 'fixture password';
  const entered = latch(), probe = latch();
  Object.assign(provider, { hostAddresses: { loopbackPeers: async () => {
    entered.release(); await probe.wait; return { rootless: false, desktop: false };
  } } });
  const db = new Database(dbPath);
  const store = new Store(db);
  store.insertOperation({ id: 'copy', agentId: 'garden', kind: 'import', status: 'running',
    bootId: 'previous', params: {}, requestedAt: 'then', updatedAt: 'then' });
  const sweep = vi.spyOn(reconcile, 'reconcileAgents');
  const leases = vi.spyOn(TelegramPoolProvisioner.prototype, 'settleDeletedLeases');
  const boot = start(deps);
  try {
    await entered.wait;
    signals.emit('SIGTERM');
    probe.release();
    await expect(boot).rejects.toMatchObject({ name: 'StartupCancelledError' });
    expect(store.getOperation('copy')?.status).toBe('interrupted');
    expect(sweep).toHaveBeenCalledOnce();
    expect(leases).not.toHaveBeenCalled();
  } finally { probe.release(); db.close(); }
});

it('finishes the orphan sweep before the sign-in checkpoint when stopped during lease settlement', async () => {
  const db = new Database(dbPath);
  new Store(db);
  const secrets = new LocalSecretStore(db, LocalSecretStore.keyFromEnv(deps.env));
  const orphan = 'agent-env/failed-delete';
  await secrets.put(orphan, 'fixture residue');
  const entered = latch(), leases = latch();
  const settle = TelegramPoolProvisioner.prototype.settleDeletedLeases;
  vi.spyOn(TelegramPoolProvisioner.prototype, 'settleDeletedLeases').mockImplementation(async function (this: TelegramPoolProvisioner) {
    entered.release();
    await leases.wait;
    return settle.call(this);
  });
  const sweep = vi.spyOn(Store.prototype, 'sweepOrphanBotSecrets');
  const registration = vi.spyOn(routes, 'registerRoutes');
  const boot = start(deps);
  try {
    await entered.wait;
    signals.emit('SIGTERM');
    leases.release();
    await expect(boot).rejects.toMatchObject({ name: 'StartupCancelledError' });
    expect(sweep).toHaveBeenCalledOnce();
    expect(db.prepare('SELECT ref FROM secrets WHERE ref = ?').get(orphan)).toBeUndefined();
    expect(registration).not.toHaveBeenCalled();
  } finally { leases.release(); db.close(); }
});

it.each([
  ['manager missing need', /refresh-manager-tools needs missing phase unknown/],
  ['manager cycle', /Startup phase cycle/],
  ['missing class decision', /needs missing phase class-detaches-decided/],
  ['missing base claim', /agent-handoffs needs missing phase base-build-claims/],
  ['missing image factory binding', /Missing factory binding: createMachines/],
  ['factory missing need', /needs missing phase unknown/],
  ['factory cycle', /Startup phase cycle/],
  ['duplicate between factories', /Duplicate startup phase: class-settings/],
  ['duplicate between factory and listener', /Duplicate startup phase: private-port/],
] as const)('rejects %s before opening listeners or consuming confirmed recovery', async (fault, reason) => {
  // Change the production declarations. Both compilation and execution read these.
  function change<T extends phaseRunner.PhaseNeeds>(phases: T[], name: string, patch?: Partial<phaseRunner.PhaseNeeds>) {
    const i = phases.findIndex(p => p.name === name);
    expect(i).toBeGreaterThanOrEqual(0);
    const original = phases[i]!;
    phases.splice(i, 1, ...(patch ? [{ ...original, ...patch }] : []));
    onTestFinished(() => { phases.splice(i, patch ? 1 : 0, original); });
  }
  switch (fault) {
    case 'manager missing need': change(managerRefreshPhases, 'refresh-manager-tools', { needs: ['unknown'] }); break;
    case 'manager cycle': change(managerRefreshPhases, 'owner-start-settled', { needs: ['refresh-manager-tools'] }); break;
    case 'missing class decision': change(classStartup.phases, 'class-detaches-decided'); break;
    case 'missing base claim':
      // Leave both factory groups valid. Only the later resume phase still needs this missing producer.
      change(imageStartup.phases, 'base-build-claims');
      change(googleStartup.phases, 'google-token-cleanup', { needs: ['derived-image-recovery'] });
      break;
    case 'missing image factory binding': {
      // Keep every phase and the real image factory, but use its standalone constructor.
      const compile = bootFactories.routeFactoryStartup;
      vi.spyOn(bootFactories, 'routeFactoryStartup').mockImplementation(plan => compile(plan, startup =>
        Object.assign(bootFactories.routeFactoryBindings(startup), { createMachines })));
      break;
    }
    case 'factory missing need': change(imageStartup.phases, 'derived-image-recovery', { needs: ['unknown'] }); break;
    case 'factory cycle': change(imageStartup.phases, 'derived-image-recovery', { needs: ['base-build-claims'] }); break;
    case 'duplicate between factories':
    case 'duplicate between factory and listener': {
      const name = fault === 'duplicate between factories' ? 'class-settings' : 'private-port';
      change(imageStartup.phases, 'image-service', { name });
      change(imageStartup.phases, 'derived-image-recovery', { needs: ['snapshots', name] });
      break;
    }
  }
  const db = new Database(dbPath);
  const store = new Store(db);
  store.insertAgent({ id: 'manager', ownerId: LOCAL_OWNER, name: 'Hatchabot', slug: 'hatchabot', state: 'STOPPED',
    aiProfileId: 'p1', hostId: 'host-local-default', persona: '', ops: true, sharedMemory: false, createdAt: 'then', updatedAt: 'then' });
  store.mgmtCards.putMgmtProposal({ id: 'card', ownerId: LOCAL_OWNER, status: 'pending', createdAtMs: 1, expiresAtMs: 100 });
  store.mgmtCards.resolveMgmtProposal('card', 'confirmed', 2);
  store.insertAgent({ ...store.getAgent('manager')!, id: 'removed', slug: 'removed', state: 'DELETED' });
  store.setAgentHold('removed', 'class-detach', 'old-class');
  const files = [dbPath, dbPath + '-wal', dbPath + '-shm'];
  for (const file of files) chmodSync(file, 0o644);
  const listen = vi.fn(async () => '');
  prepareHttp = app => { vi.spyOn(app, 'listen').mockImplementation(listen); };
  const rollbackRead = vi.spyOn(rollback, 'takeRollbackMark');
  const socket = vi.spyOn(Server.prototype, 'listen').mockImplementation(() => { throw Error('unexpected listener'); });
  try {
    await expect.soft(start(deps).then(app => { running = app; })).rejects.toThrow(reason);
    expect(store.getMgmtProposal('card')).toMatchObject({ status: 'confirmed' });
    expect(store.getMgmtProposal('card')?.outcome).toBeUndefined();
    expect(store.agentHold('removed', 'class-detach')).toBe('old-class');
    expect(files.map(file => statSync(file).mode & 0o777)).toEqual([0o600, 0o600, 0o600]);
    expect(rollbackRead).not.toHaveBeenCalled();
    expect(socket).not.toHaveBeenCalled();
    expect(listen).not.toHaveBeenCalled();
    expect(proxy.openProxyListener).not.toHaveBeenCalled();
  } finally { db.close(); }
});

it('the production sign-in callback waits for adoption with a pending reader', async () => {
  const hold = latch(), entered = latch(), prepared = prepareHttp;
  prepareHttp = app => {
    prepared(app);
    app.addHook('onSend', async (req, _reply, body) => {
      if (req.url === '/healthz?reader') { entered.release(); await hold.wait; }
      return body;
    });
  };
  deps.env!.HATCHABOT_AUTH = 'accounts';
  const db = new Database(dbPath);
  try {
    const store = seedOwners(db);
    running = await start(deps);
    const { hashPassword } = await import('../src/api/signIn/accountsAuth.js');
    const pw = await hashPassword('made-up-password');
    store.insertLocalAccount({ id: 'acct-garden', username: 'garden', pwHash: pw.hash, pwSalt: pw.salt,
      hostOwner: true, disabled: false, createdAt: 'then' });
    const old = Promise.resolve(running.app.inject('/healthz?reader'));
    await entered.wait;
    let answered = false;
    const signed = Promise.resolve(running.app.inject({ method: 'POST', url: '/v1/login', payload: { username: 'garden', password: 'made-up-password' } }))
      .then(r => { answered = true; return r; });
    await vi.waitFor(() => expect(db.prepare('SELECT owner_id FROM first_account').pluck().get()).toBe('acct-garden'));
    await new Promise(resolve => setImmediate(resolve));
    expect(answered).toBe(false);
    hold.release(); await old;
    expect((await signed).statusCode).toBe(200);
    expect(store.getAgent('agent')?.ownerId).toBe('acct-garden');
  } finally { hold.release(); db.close(); }
});

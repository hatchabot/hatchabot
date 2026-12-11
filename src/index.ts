import { applyLegacyEnv, defaultDbPath } from './envCompat.js'; // Install legacy aliases before evaluating the services.
import { sweepMoveCopies } from './orchestrator/backups/backupFiles.js';
import { refreshOpsAgentTools } from './orchestrator/ops/opsToolsRefresh.js';
import { opsToolsFingerprint } from './ops/opsTools.js';
import { requestLogSerializer } from './api/requestLog.js';
import { APP_VERSION } from './domain/appVersion.js';
import { chmodSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { switchErrorCode } from './ops/publicIntent.js';
import { holdForPublicRecovery } from './api/publicStartup.js';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { hostname } from 'node:os';
import Database from 'better-sqlite3';
import { installErrorHandler } from './api/errorHandler.js';
import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import { Store } from './store/store.js';
import { assertAccountsModeSupported, IdentityOwnedDataError } from './store/machineOwner.js';
import { registerDatabaseShutdown } from './api/databaseShutdown.js';
import { registerBootSchedules } from './api/bootSchedules.js';
import { SchemaTooNewError } from './store/schemaVersion.js';
import { SchemaCopyError } from './store/schemaCopy.js';
import { holdInstanceLock, type InstanceLock, InstanceLockedError, InstanceLockUnwritableError } from './store/instanceLock.js';
import { restampRollbackMark, takeRollbackMark, type RollbackTaken } from './store/rollbackMark.js';
import { folderMarkPath, markFolder, sharedFolderFix, sharedFolderWords } from './store/folderMark.js';
import { LocalSecretStore } from './secrets/localSecretStore.js';
import { MockProvider } from './providers/mockProvider.js';
import { LocalDockerProvider, type VolumeEventSink } from './providers/localDockerProvider.js';
import { contextRecordPath, pinDockerContext } from './providers/dockerContext.js';
import { isThisMachine, liveForHold, markFailedFirstSetups } from './orchestrator/coordination/dockerHold.js';
import { dockerNames } from './domain/dockerNames.js';
import { createHostProviders, createRuntimeEventLog } from './orchestrator/machines/hostProviders.js';
import type { Host } from './domain/types.js';
import { TelegramPoolProvisioner } from './channels/telegramPool.js';
import { TelegramManualProvisioner, verifyBotToken } from './channels/telegramManual.js';
import { CompositeTelegramProvisioner } from './channels/composite.js';
import { waitAtMost } from './util/appShutdown.js';
import { installAppShutdown } from './api/appShutdown.js';
import type { PublicAccessApi } from './api/publicAccess.js';
import { registerInstallSignIn, registerRoutes, type RoutesHandle } from './api/routes.js';
import { markInterruptedConfirms, type InterruptedConfirm } from './orchestrator/ops/mgmtCards.js';
import { authIsEnabled, authModeFromEnv, bindHostFor, noSignInRefusal } from './api/signIn/auth.js';
import { loopbackTrust } from './api/signIn/signInGuards.js';
import { openProxyListener, proxyPort, serveOffAppPort, watchForwardedOnAppPort } from './api/proxyListener.js';
import { listenerDownWords, repointServe, serveStatus, type ServeHandler } from './ops/tailnet.js';
import { reconcileAgents, reconcileEventLog } from './orchestrator/lifecycle/reconcile.js';
import { createOperationRecorder, markInterrupted, type OperationJournal } from './orchestrator/coordination/operations.js';
import { runPostureSweep } from './orchestrator/health/posture.js';
import { LOCAL_OWNER } from './api/principal.js';
import { firstAccountAdoption } from './api/signIn/firstAccount.js';
import type { RuntimeProvider } from './providers/provider.js';
import type { PinAsk } from './providers/daemonKind.js';
import { bindLiveSettings, withServiceSettings } from './config/liveSettings.js';
import { envSettings } from './config/envCatalog.js';
import { syncEnvFile } from './config/envFile.js';

export interface StartDeps {
  /** The boot environment. Services that read process settings expect the same install there. */
  env?: NodeJS.ProcessEnv;
  dbPath?: string;
  webIndexPath?: string;
  webJoinPath?: string;
  /** An explicit zero asks the OS for a port. Installed services use the catalogue. */
  port?: number;
  /** Retired. A prebuilt map cannot receive the install's volume warning sink. */
  providers?: never;
  /** Build this machine’s providers with the install’s volume warning destination. */
  createProviders?: (volumeEvent: VolumeEventSink, env: NodeJS.ProcessEnv, pinContext?: PinAsk) => Map<string, RuntimeProvider>;
  now?: () => number;
  /** Tests: how long each ask for the docker CLI's current context may take (pinDockerContext's timeoutMs; 10 s). */
  contextAskMs?: number;
  signals?: Parameters<typeof registerBootSchedules>[1];
  /** Only the service entry point terminates its process. */
  exit?: (code: number) => void;
}

export class StartupCancelledError extends Error {
  constructor() {
    super('Hatchabot stopped during startup');
    this.name = 'StartupCancelledError';
  }
}

export interface StartedApp {
  publicAccess: PublicAccessApi;
  app: FastifyInstance;
  stop(): Promise<void>;
}

function createInstallProviders(volumeEvent: VolumeEventSink, env: NodeJS.ProcessEnv, pinContext?: PinAsk): Map<string, RuntimeProvider> {
  const providers = new Map<string, RuntimeProvider>();
  providers.set('mock', new MockProvider());
  // HATCHABOT_PREFIX namespaces docker container/volume names so a second
  // installation on the same box (another unix user) never collides. Docker is
  // host-wide even though systemd --user, HOME, and the DB are per-user.
  providers.set(
    'local-docker',
    new LocalDockerProvider({
      env, volumeEvent, pinContext,
      image: env.HATCHABOT_IMAGE,
      prefix: env.HATCHABOT_PREFIX,
    }),
  );
  return providers;
}

/** Acquire the install before opening its database, and keep both until stop finishes. */
export function start(deps: StartDeps = {}): Promise<StartedApp> {
  return withServiceSettings(() => startInstall(deps));
}

async function startInstall(deps: StartDeps): Promise<StartedApp> {
  if ('providers' in deps) throw new Error('The providers option was retired. Pass createProviders to start().');
  const env = deps.env ?? process.env;
  if (deps.env) applyLegacyEnv(env);
  const dbPath = deps.dbPath ?? env.HATCHABOT_DB ?? defaultDbPath();
  const port = deps.port ?? envSettings.appPort.read(env);
  mkdirSync(dirname(dbPath), { recursive: true });
  // The data dir holds the DB, CLI scratch homes, and build logs — no other
  // local user has any business even listing it (audit 2026-09-04 #4).
  try {
    chmodSync(dirname(dbPath), 0o700);
  } catch {
    /* best-effort — a shared/system-owned dir shouldn't block boot */
  }
  // One server process per database, before anything reads or writes it: a
  // second one's start swept the first's secrets in flight (HB-1436). Held
  // until the process ends; a crashed one's lets go with it.
  let lock: InstanceLock | undefined;
  const releaseLock = () => { lock?.release(); lock = undefined; };
  let db: Database.Database | undefined;
  try {
    lock = holdInstanceLock(dbPath);
    db = new Database(dbPath);
    return await startOnDatabase(deps, env, dbPath, port, db, releaseLock);
  } catch (err) {
    // A failure can precede installation of the shutdown owner.
    try { if (db?.open) db.close(); } finally { releaseLock(); }
    if (err instanceof InstanceLockedError || err instanceof InstanceLockUnwritableError ||
        err instanceof SchemaTooNewError || err instanceof SchemaCopyError || err instanceof IdentityOwnedDataError) {
      console.error(err.message);
      deps.exit?.(1);
    }
    throw err;
  }
}

async function startOnDatabase(deps: StartDeps, env: NodeJS.ProcessEnv, dbPath: string, port: number,
  db: Database.Database, releaseLock: () => void): Promise<StartedApp> {
  const now = deps.now ?? Date.now;
  // The DB holds encrypted secrets AND cleartext gateway tokens — no other
  // local user has any business reading it. (WAL siblings too.)
  for (const f of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    try {
      chmodSync(f, 0o600);
    } catch {
      /* not created yet — sqlite makes them on first write */
    }
  }

  // Keep the main DB file current. In WAL mode all writes land in -wal until a
  // checkpoint, so an un-checkpointed database copies as an EMPTY file — which
  // has already produced one worthless backup on this host.
  db.pragma('wal_autocheckpoint = 256');

  // A database a newer release changed in a way this one cannot work with, or
  // one this release would change in a way the one before cannot read when no
  // copy of it could be saved first: its message alone, where the service log
  // and restart.sh show it, not a stack trace (HB-0813, HB-1634;
  // docs/troubleshooting.md). An upgrade's restart then fails its health check,
  // and the upgrade puts the release before back.
  const mode = authModeFromEnv(env);
  const store = new Store(db, undefined, { beforeMigrate: mode === 'accounts' ? assertAccountsModeSupported : undefined });
  // A rollback since the last start (scripts/upgrade.sh, deploy-release.sh and
  // restart.sh write its time beside the database): the holds kept before it
  // that would change an agent if served are let go, before anything reads
  // one. The release gone back to may have neither served nor cleared them,
  // and taken up now they would act days late (HB-0840; which kinds:
  // HOLDS_AFTER_ROLLBACK in src/store/rollbackMark.ts). Logged once `app` is built.
  // Never a reason not to start: a drop the database refuses leaves the note
  // for the next start (it says so), and anything else is said and passed by.
  // This start, for a note written while it runs (restampRollbackMark, at the stop).
  const startedAt = new Date(now());
  const rolledBack: RollbackTaken | undefined = (() => {
    try { return takeRollbackMark(store, dbPath); } catch (err) { return { dropped: [], failed: String((err as Error)?.message ?? err) }; }
  })();
  const secrets = new LocalSecretStore(db, LocalSecretStore.keyFromEnv(env));
  // The log callback is deferred on purpose: `app` is built further down, and
  // nothing here logs before then. Rename outcomes are worth having — a lease
  // that silently failed to rename its bot was undiagnosable without them.
  const pool = new TelegramPoolProvisioner(db, secrets, {
    log: (event, detail) => app.log.info(detail, event),
  });
  const manual = new TelegramManualProvisioner(secrets);
  const channel = new CompositeTelegramProvisioner(pool, manual);

  // This box is a host from day one — the MVP is local-first (see memory:
  // agentclaw-retail-pivot). A stable id keeps re-runs from duplicating it.
  const LOCAL_HOST_ID = 'host-local-default';
  if (!store.getHost(LOCAL_HOST_ID)) {
    store.insertHost({
      id: LOCAL_HOST_ID,
      // Made again after the install went to accounts: the owner's, not
      // dev-owner's, whom nobody signed in can see (and whose data no account
      // takes once the hand-over is done).
      ownerId: store.installOwner(mode, LOCAL_OWNER, env.HATCHABOT_OWNER_EMAIL),
      kind: 'local',
      provider: 'local-docker',
      name: `This machine (${hostname()})`,
      settings: {},
      createdAt: new Date(now()).toISOString(),
    });
  }

  // Optional native TLS: point HATCHABOT_TLS_CERT and HATCHABOT_TLS_KEY at PEM
  // files to serve HTTPS directly, no reverse proxy needed. It's both or neither
  // — a cert without a key (or vice versa) is a misconfiguration we'd rather fail
  // loudly on than silently fall back to plaintext for.
  const tlsCertPath = env.HATCHABOT_TLS_CERT;
  const tlsKeyPath = env.HATCHABOT_TLS_KEY;
  if (!!tlsCertPath !== !!tlsKeyPath) {
    throw new Error(
      'TLS is half-configured: set BOTH HATCHABOT_TLS_CERT and HATCHABOT_TLS_KEY (PEM file paths), or neither.',
    );
  }
  const tls =
    tlsCertPath && tlsKeyPath
      ? { cert: readFileSync(tlsCertPath), key: readFileSync(tlsKeyPath) }
      : undefined;

  // Fastify reads `https` at runtime to build a TLS server, but that option lives
  // on a different overload that infers a secure-server instance type — which the
  // rest of the app (registerRoutes/registerAuth expecting the default instance)
  // then rejects. Attach it past the base type so `app` stays the default type;
  // the runtime behaviour is identical.
  // The request log keeps method and path but never a query string: media
  // capability tickets rode there into the journal (review, 2026-09-29).
  const serverOptions: FastifyServerOptions = { logger: { serializers: { req: requestLogSerializer as never } } };
  if (tls) (serverOptions as FastifyServerOptions & { https: unknown }).https = tls;
  const app = Fastify(serverOptions);
  app.addHook('onRequest', bindLiveSettings((_req, _reply, next: () => void) => next()));
  const shutdown = installAppShutdown(app);
  // The holds a rollback let go of (takeRollbackMark, above).
  if (rolledBack) {
    const kinds: Record<string, number> = {};
    for (const h of rolledBack.dropped) kinds[h.kind] = (kinds[h.kind] ?? 0) + 1;
    const { before, unread, failed, leftBehind, keptFor } = rolledBack;
    // Kept on purpose: a later release's kinds of hold are there, and the release that knows them lets go of them.
    const noteKept = keptFor ? `holds of kinds this release does not know (${keptFor.join(', ')}) were kept before the rollback: the note stays for the release that knows them` : undefined;
    app.log.warn({ before, dropped: rolledBack.dropped.length, kinds, agents: rolledBack.dropped.map((h) => h.agentId).filter((id, i, all) => all.indexOf(id) === i), ...(unread ? { unread } : {}), ...(failed ? { failed } : {}), ...(leftBehind ? { leftBehind } : {}), ...(noteKept ? { noteKept } : {}) }, failed ? 'holds.rollback_drop_failed' : 'holds.dropped_after_rollback');
  }
  // Another install's database in this one's folder: both write the same files
  // beside them, its memory search keys among them (HB-1151). Said, never a
  // reason not to start; a folder the mark cannot be written in neither.
  try {
    const marked = markFolder(dbPath);
    const folder = dirname(resolve(dbPath));
    if (marked.others.length) app.log.warn({ folder, others: marked.others }, `data.folder_shared: ${sharedFolderWords(folder, marked.others)}. ${sharedFolderFix(dbPath)}`);
    if (marked.unwritten) {
      app.log.warn({ mark: folderMarkPath(dbPath), error: marked.unwritten },
        `data.folder_mark_unwritten: Hatchabot could not write ${folderMarkPath(dbPath)} (${marked.unwritten}), so another install whose database is in this folder is not told that this one's is too`);
    }
  } catch (err) { app.log.warn({ err: String(err) }, 'data.folder_mark_failed'); }
  installErrorHandler(app);

  // The stop's last steps, and the signals that start it, before anything
  // here awaits: a SIGTERM during the Docker context pin below met Node's
  // default and ended the boot without them (HB-1724).
  registerDatabaseShutdown(shutdown, db);
  let startupFailed = false;
  shutdown.last('rollback note', () => {
    // A failed boot never acknowledged an orderly stop of this release.
    if (startupFailed) return;
    const stamp = restampRollbackMark(dbPath, startedAt, () => new Date(now()));
    if (stamp) app.log.warn({ at: stamp }, 'holds.rollback_note_restamped');
  });
  shutdown.last('instance lock', releaseLock);
  // Every docker call of this process, its scripts' too, goes to the daemon
  // judged below (HB-1724): the context the last start wrote down beside the
  // database, where the agents are, while the client has it (HB-1732), else
  // the docker CLI's current one, pinned before anything asks Docker, unless
  // DOCKER_HOST or DOCKER_CONTEXT pins it already. Opening Docker Desktop on
  // Linux moved the later calls to its daemon, and then a restart. The record
  // takes the commands and the nightly backup there too (HB-1728).
  const schedules = registerBootSchedules(shutdown, deps.signals, (code) => {
    if (!startupFailed) deps.exit?.(code);
  }, env);
  // The first record is written only on a Docker that has one of this machine's agents' volumes (HB-1733).
  const agentVolumes = () => store.listAllActiveAgents()
    .filter((a) => { const host = store.getHost(a.hostId); return !!host && isThisMachine(host) && liveForHold(store, a); })
    .map((a) => dockerNames(a.runtimeRef!, env.HATCHABOT_PREFIX).volume);
  const contextPin = await pinDockerContext(env, app.log, { record: contextRecordPath(dbPath), agentVolumes, ...(deps.contextAskMs ? { timeoutMs: deps.contextAskMs } : {}) });
  const providerEnv = contextPin.env;

  // Mend any state drift from reboots/crashes before serving a single request —
  // containers auto-restart with the box, the DB doesn't know that.
  // Time-boxed: a stalled daemon must not keep the API (and /healthz) down for
  // the whole sweep — the periodic loop below finishes whatever this didn't.
  // Runner providers, built per host from its Docker endpoint: one cache for the
  // whole process, shared with the routes, so the health sweep and the API talk
  // to a runner through the same provider (and its reachability check).
  const volumeEventForHost = createRuntimeEventLog(store, (event, detail) => app.log.warn(detail, event));
  // A start whose client named no context asks again before each read of what
  // the daemon is, so the read that first answers is made on the one it pins.
  const providers = (deps.createProviders ?? createInstallProviders)(volumeEventForHost(LOCAL_HOST_ID), providerEnv, contextPin.pin);
  // Requests can only be local once Docker has said that its containers are
  // not loopback peers (HB-1720): asked first thing in finishStartup, before
  // anything is marked or started. What it says is written into this copy of
  // the settings, which the sign-in and the ops door read.
  const dockerEnv = { ...env };
  const localAddresses = providers.get('local-docker')?.hostAddresses;
  const loopback = loopbackTrust(dockerEnv, localAddresses && (() => localAddresses.loopbackPeers()),
    (event, detail) => { if (detail) app.log.warn(detail, event); else app.log.info(event); });
  const hostProviders = createHostProviders({ store, providers, volumeEventForHost, shutdown });
  const providerForHost = (host: Host): RuntimeProvider | undefined => {
    try {
      return hostProviders.providerFor(host.id);
    } catch { return undefined; }
  };
  // Long operations (orchestrator/coordination/operations.ts) write their steps to the
  // journal too: this one, which the routes are handed and record over this
  // same store, so the boot, the services that begin operations and the
  // recovery that settles them share it.
  const operationJournal: OperationJournal = (event, detail) => app.log.info(detail, event);
  // A confirmed card whose change the restart cut off says so (HB-1053): marked in finishStartup.
  let interruptedConfirms: InterruptedConfirm[] = [];
  // Reconcile's findings about an agent go to its timeline as well as the
  // journal (they were journal-only: "found stopped" never reached Activity).
  const reconcileLog = reconcileEventLog(store, (e, d) => app.log.info(d, e));

  async function finishStartup(): Promise<PublicAccessApi | undefined> {
    // Under a rootless daemon every agent container reaches this process from
    // 127.0.0.1: loopback is not "this machine" then (auth.ts, accountsAuth.ts).
    // Docker Desktop (its Linux edition too): containers reach this machine's
    // loopback through the VM, so loopback is not "this machine" either, and
    // the ops door's loopback allowance applies only here (opsServer.ts).
    // A Docker that has not answered says neither: loopback stays remote, and
    // it is asked again until it answers (HB-1720), unless the settings
    // already make loopback remote, which nothing it says can change.
    if (!(await loopback.read()) && !loopback.settled()) {
      // With no sign-in every request is the owner, and loopback-only binding
      // does not keep agents out when they reach this process from 127.0.0.1:
      // such a start waits for Docker here, before anything is marked,
      // resumed or served. It was refused instead, late in the boot, and the
      // service manager started it again every few seconds.
      if (!authIsEnabled(mode, env.HATCHABOT_PASSWORD)) {
        await loopback.readUntilKnown(shutdown, { holding: true });
        if (shutdown.stopping) return;
      } else {
        void shutdown.run(() => loopback.readUntilKnown(shutdown))
          .catch((err) => app.log.error({ err: String(err) }, 'signin.loopback_read_failed'));
      }
    }
    {
      const refusal = noSignInRefusal(mode, env.HATCHABOT_PASSWORD, dockerEnv, loopback.remote());
      if (refusal) {
        app.log.error(refusal);
        deps.exit?.(1);
        throw new Error(refusal);
      }
    }
    // Rows a previous process left `running` were cut off by the restart: marked
    // interrupted BEFORE reconcile, so reconcile leaves those agents to
    // resumeOperations below (an interrupted import is undone, never marked "tap Retry").
    markInterrupted(createOperationRecorder(store, operationJournal));
    try { interruptedConfirms = markInterruptedConfirms(store); } catch (err) { app.log.warn({ error: String(err) }, 'mgmt.interrupted_confirms_unmarked'); }
    // A hold names the context asked (HB-1733): the one pinned, or DOCKER_CONTEXT's.
    const dockerContext = () => contextPin.context() ?? (env.DOCKER_HOST?.trim() ? undefined : env.DOCKER_CONTEXT?.trim() || undefined);
    // First setups that failed before their purge was marked, by their trail:
    // their Retry is a first setup again, not held (HB-1739 review 1 #2).
    try { markFailedFirstSetups(store, reconcileLog); } catch (err) { app.log.warn({ error: String(err) }, 'setup.purge_mark_failed'); }
    const bootReconcile = shutdown.run(() => reconcileAgents(store, providerForHost, reconcileLog, { dockerContext }));
    await waitAtMost(() => bootReconcile.catch(() => {}), Number(env.HATCHABOT_BOOT_RECONCILE_MS ?? 30_000));
    if (shutdown.stopping) return;

    // Volume one-shots whose client died with the last process (a restart mid-
    // sweep) stay 'created' and pin their agent's volume (review, 2026-09-29).
    // Only this install's labelled ones; in the background, never blocking boot.
    // Runners too, and again every 10 minutes (HB-0385): an import's one-shot is
    // not --rm, and one whose client was killed goes on to the end and stays
    // 'exited' with its files; a runner asleep at boot is swept soon after it
    // answers. A 'created' one goes only when another process made it: this
    // one's calls (resumed operations, reconcile) may be making their own on a
    // runner. Told apart by a label, not by this machine's clock: a runner's is
    // not the same (HB-0511). And only once made over 5 minutes ago by the
    // daemon's clock: another process (a CLI command) may be making one now.
    // The same at boot and after, so a crashed process's go within 10 minutes,
    // not at the next boot.
    let oneShotSweepWarned = false;
    const sweepOneShots = () => shutdown.run(async () => {
      try {
        const all = new Set<RuntimeProvider>(providers.values());
        for (const id of store.listRunnerHostIds()) {
          const host = store.getHost(id);
          const p = host ? providerForHost(host) : undefined;
          if (p) all.add(p);
        }
        await Promise.all(Array.from(all, (p) =>
          p.oneShots?.sweepOneShots({ created: true, notThisProcess: true })
            .then((n) => { if (n) app.log.warn({ provider: p.key, removed: n }, 'removed leftover volume one-shots'); })
            .catch((err) => app.log.error({ err: String(err) }, 'one-shot sweep failed'))));
      } catch (err) {
        // A timer's throw would end the process; said once, not every 10 minutes.
        if (!oneShotSweepWarned) app.log.warn({ err: String(err) }, 'one-shot sweep failed');
        oneShotSweepWarned = true;
      }
    }).catch((err) => app.log.warn({ err }, 'one-shot sweep failed'));
    schedules.startOneShotSweeps(sweepOneShots);

    // Copies of a volume a move held when the process ended: they hold an agent's
    // secrets, and no move runs yet. On disk in the data folder, read by nothing.
    try {
      const n = sweepMoveCopies(dbPath);
      if (n) app.log.warn({ removed: n }, 'removed leftover move copies');
    } catch (err) { app.log.error({ err: String(err) }, 'move copy sweep failed'); }

    try {
      const keys = store.aiSources.sweepOrphanKeys();
      if (keys.length) app.log.warn({ count: keys.length }, 'deleted orphaned AI source keys');
    } catch (err) { app.log.error({ err: String(err) }, 'AI source key sweep failed'); }

    // Bot-token secrets no table references anymore are dead weight holding a live
    // credential (a failed best-effort pool release on delete leaks them). All
    // referencing stores are constructed above, so the sweep sees every table.
    const sweptRefs = store.sweepOrphanBotSecrets();
    if (sweptRefs.length) app.log.warn({ refs: sweptRefs }, 'deleted orphaned bot-token secrets');
    // Env values, deploy keys and call tokens a failed delete left behind (an
    // agent's removal, an import's rollback, a source's removal).
    const sweptAgentRefs = store.sweepOrphanAgentSecrets();
    if (sweptAgentRefs.length) app.log.warn({ count: sweptAgentRefs.length }, 'deleted orphaned agent secrets');
    // A reverse proxy still pointed at this port, not at the listener for it: said once a start, and under
    // Alerts. Counted once the move of serve below has left nothing on this port (serveOffAppPort).
    const ports = { main: port, proxy: proxyPort(env), env, now };
    const mainPort = deps.port === undefined ? () => envSettings.appPort.read(env) : () => ports.main;
    const appPortWatch = watchForwardedOnAppPort(app, ports);
    const adoptForFirstAccount = firstAccountAdoption(store, app.log, now,
      mode === 'identity'
        ? { identityOwner: () => store.identityInstallOwner(env.HATCHABOT_OWNER_EMAIL) }
        : {});
    const isRemoteLoopback = () => loopback.remote();
    const signIn = await shutdown.run(() => registerInstallSignIn(app, {
      mainPort,
      loopbackIsRemote: isRemoteLoopback,
      env,
      password: env.HATCHABOT_PASSWORD,
      store,
      secret: LocalSecretStore.keyFromEnv(env),
      mode,
      cliTokenOwner: (token) => store.ownerForCliToken(token),
      cliTokenScope: (token) => store.cliTokenScope(token),
      onAuthenticated: (principal) => {
        // Register the account (email <-> owner) so agents can be shared to it by
        // email, and bind any shares that were addressed to this email before its
        // first sign-in. Cheap and idempotent; runs per authenticated request but
        // the writes are no-ops once steady.
        if (principal.ownerId !== LOCAL_OWNER) {
          store.recordAccount(principal.ownerId, principal.email);
          if (principal.via === 'identity' && principal.email) store.claimSharesForEmail(principal.ownerId, principal.email);
        }
        // Phase 3: the first real account adopts what password mode owned.
        adoptForFirstAccount(principal);
      },
    }));
    if (shutdown.stopping) return;
    const routes: RoutesHandle = await registerRoutes(app, {
      ...signIn,
      shutdown,
      store,
      operationJournal,
      secrets,
      providers,
      hostProviders,
      restart: schedules.restart,
      mainPort,
      dbPath,
      channel,
      webIndexPath: deps.webIndexPath ?? resolve(import.meta.dirname, '../web/index.html'),
      webJoinPath: deps.webJoinPath ?? resolve(import.meta.dirname, '../web/join.html'),
      publicUrl: env.HATCHABOT_PUBLIC_URL,
      dockerEnv,
      verifyImportedToken: (token) => verifyBotToken(token),
      authMode: mode,
      loopbackIsRemote: isRemoteLoopback,
    });
    if (shutdown.stopping) return;

    // First run in accounts mode: creating account #1 is the one action with no
    // credential behind it. From this machine it needs nothing; from anywhere else
    // it needs this code, which is why it goes to the log and nowhere else.
    if (mode === 'accounts' && store.countLocalAccounts() === 0) {
      const { setupCode } = await import('./api/signIn/accountsAuth.js');
      app.log.warn(
        { setupCode: setupCode() },
        'first-run setup code — enter this code if asked when creating the first account',
      );
    }

    // Without a password every request is treated as the owner. Agent containers
    // can reach this process on the docker bridge, so binding 0.0.0.0 in that
    // state hands the whole fleet to any prompt-injected agent. Bind loopback
    // instead and say so.
    const bindHost = bindHostFor(env, mode);
    if (!authIsEnabled(mode, env.HATCHABOT_PASSWORD)) {
      app.log.warn(
        `HATCHABOT_PASSWORD is not set — auth is disabled, so binding ${bindHost} only. ` +
          'Set a password, switch to HATCHABOT_AUTH=accounts, or set HATCHABOT_BIND ' +
          'to accept connections from elsewhere.',
      );
    }
    // Reachable from off-box but serving plaintext: the password and every request
    // travel in the clear. Loud warning, not a refusal — a TLS-terminating proxy in
    // front (Caddy/nginx/LB) is a valid setup where the app itself needn't do TLS.
    if (bindHost !== '127.0.0.1' && !tls) {
      app.log.warn(
        'Serving plain HTTP on a non-loopback address — the password and all traffic are ' +
          'unencrypted in transit. Set HATCHABOT_TLS_CERT/HATCHABOT_TLS_KEY, or put a TLS ' +
          'proxy in front, before exposing this to an untrusted network.',
      );
    }
    // Keep mending state after boot: a container that wedges at 3am should not
    // stay green until someone notices.
    // A held agent let go whose setup waits on it runs it (HB-1739 review 1 #7).
    schedules.startReconcile(store, providerForHost, reconcileLog, bootReconcile, { dockerContext, setupWaits: (id) => routes.services.lifecycle.queue.provisionWhenFree(id) });

    // Settle the long operations the last process left running (a move, a move to
    // another Hatchabot, an import): finished or undone where the direction is
    // certain, held for the owner otherwise. After the first reconcile; in the
    // background, since asking another server whether an agent arrived can take
    // minutes. Held questions are asked again every 10 minutes.
    // Waiting app installs from before v2.160.0 kept secret values in plain text:
    // moved to the secret store before any request or install can touch the rows.
    await routes.stashOldPendingSecrets().catch((err) => app.log.error({ err: String(err) }, 'app_pending.secrets_migration_failed'));
    if (shutdown.stopping) return;
    void shutdown.run(routes.resumeOperations).catch((err) => app.log.error({ err: String(err) }, 'operations.resume_failed'));
    // Each owner whose confirmed changes the restart cut off (above) hears it from their management agent too (HB-1053).
    void shutdown.run(() => routes.tellInterruptedConfirms(interruptedConfirms)).catch((err) => app.log.warn({ err: String(err) }, 'mgmt.interrupted_note_failed'));
    routes.startOperationRetryLoop();

    // Finish any bot rename that didn't land. Renaming happens at the worst moment
    // for network calls — mid-provision, while the box is churning docker — and a
    // failure used to leave the bot advertising the wrong agent (or "unassigned")
    // until someone rebuilt it. Nothing to do unless a rename actually failed, so
    // this is free on a healthy pool.
    const retryNames = () => {
      void shutdown.run(() => pool.retryPendingNames())
        .then((n) => { if (n) app.log.info({ fixed: n }, 'channel.names_repaired'); })
        .catch((err) => app.log.warn({ err: String(err) }, 'channel.name_repair_failed'));
    };

    // Daily security-posture sweep: snapshot each owner's config-risk set and log
    // anything that newly appeared (a shared machine-login source, an agent that
    // gained send-email while reachable by a group). Runs once shortly after boot,
    // then daily — a cheap DB-only pass. The UI's "Run check" button shows the same.
    // Before it, each agent's storage is measured (at most once a day per agent,
    // so the boot run after a deploy measures nothing new) — the disk warning the
    // check shows had nothing behind it until 2026-09-30.
    const postureSweep = async () => {
      try {
        const r = await routes.services.health.diskSweep();
        if (r && (r.measured || r.failed)) app.log.info(r, 'security.disk_measured');
      } catch (err) {
        app.log.warn({ err: String(err) }, 'security.disk_sweep_failed');
      }
      try {
        runPostureSweep(store, { authMode: authModeFromEnv(env), log: (e, d) => app.log.info(d, e) });
      } catch (err) {
        app.log.warn({ err: String(err) }, 'security.posture_sweep_failed');
      }
    };
    const checkPosture = () => shutdown.run(postureSweep).catch((err) => app.log.warn({ err }, 'security.posture_sweep_failed'));
    schedules.startMaintenanceTimers(retryNames, checkPosture);

    if (shutdown.stopping) return;
    async function bindPrivatePort() {
      try {
        await app.listen({ port, host: bindHost });
      } catch (error) {
        // Service managers must see the failed bind even if a signal joins the drain.
        startupFailed = true;
        if (deps.exit) { console.error(error); deps.exit(1); }
        throw error;
      }
      if (port === 0) {
        const address = app.server.address();
        if (address && typeof address === 'object') ports.main = address.port;
      }
    }

    let recoveryFailed = false;
    async function recoverPublicSwitch() {
      if (shutdown.stopping) return;
      let warning: string | undefined;
      try {
        const rec = await routes.recoverPublicAccess('startup', pending => { if (!pending) releaseRequests(true); });
        warning = rec?.warning;
      } catch (err) {
        warning = `Recover public switch (${switchErrorCode(err)}). Run hatchabot reach off.`;
      }
      if (warning) {
        recoveryFailed = true;
        app.log.error({ warning }, 'public.recover_failed');
        try {
          for (const ownerId of store.machineOwners()) {
            store.addSecurityNotice({ id: randomUUID(), ownerId, kind: 'public.recover_failed', text: warning });
          }
        } catch (err) { app.log.error({ code: switchErrorCode(err) }, 'public.recovery_notice_failed'); }
      }
    }

    // The proxy's own listener (HB-1239): `tailscale serve` is pointed at it, and
    // only there is a request's X-Forwarded-For believed, so each tailnet device
    // has its own sign-in limit while a loopback peer on PORT (an agent's
    // container, under a rootless daemon or Docker Desktop) cannot choose one.
    // An install whose serve still lands on PORT is pointed here at each start;
    // where Tailscale refuses (a Linux user who is not its operator), the log,
    // hatchabot doctor and the setup guide say what to run. Never onto a
    // listener that did not open: then serve is left as it is, and moved back
    // by nothing (the owner's call, 2026-11-24).
    async function openTailnetProxy() {
      if (shutdown.stopping) return;
      const proxy = await openProxyListener(app, proxyPort(env), env);
      if (shutdown.stopping) return;
      if (!proxy.listening) {
        // What that means for the tailnet depends on where serve sends it: said as it is.
        const say = (handlers: ServeHandler[]) => app.log.error({ error: proxy.error }, listenerDownWords(handlers, ports.main, proxy.port, proxy.error));
        void serveStatus().then((st) => say(st.handlers)).catch(() => say([]));
      } else {
        void repointServe(ports.main, proxy).then((r) => {
          if (r.moved.length) app.log.warn({ moved: r.moved, port: proxy.port }, 'tailscale.serve_repointed: tailscale serve now sends the tailnet to the listener for it');
          if (r.left.length) app.log.error({ left: r.left, error: r.error }, `Tailscale serve still sends your tailnet to port ${ports.main}, where every device on it shares one sign-in limit: run the command shown`);
          else if (r.error) app.log.warn({ error: r.error }, `tailscale.serve_repoint_failed: ${r.error}`);
          if (serveOffAppPort(r)) appPortWatch.arm();
        }).catch((err: unknown) => app.log.warn({ err: String(err) }, 'tailscale.serve_repoint_failed'));
      }
    }

    const { publicAccess } = signIn.sessions;
    async function openSavedPublicListener() {
      // Public access (docs/public-access.md): off unless HATCHABOT_PUBLIC_ACCESS says
      // otherwise. When it is on, the public listener opens on loopback for
      // Tailscale Funnel, and serves only while every safeguard holds: with one
      // off it answers 503 to everyone and the log says which (publicAccess.ts).
      if (shutdown.stopping) return;
      if (!recoveryFailed && publicAccess.config().on) {
        const r = await publicAccess.syncListener();
        if (shutdown.stopping) return;
        const st = publicAccess.status();
        if (!r.listening) app.log.error({ error: r.error }, 'public access is on but its listener did not open: nothing is served at the public address');
        else if (!st.serving) app.log.error({ failing: st.failing.map((c) => `${c.letter}. ${c.title}`) }, 'public access is on but REFUSED: fix the safeguards listed (hatchabot doctor), or turn it off (hatchabot reach off)');
        else app.log.warn({ url: st.url, port: st.port }, 'public access is ON: this Hatchabot\'s sign-in page is reachable from the internet');
      }
    }

    // With no note ordinary traffic proceeds while the existing leftover check finishes.
    app.addHook('preHandler', async (req, reply) => {
      if (req.routeOptions.url?.startsWith('/v1/public-access')) {
        await publicSwitchReady;
        if (shutdown.stopping) return reply.code(503).send({ error: 'Hatchabot is stopping' });
      }
    });
    const releaseRequests = holdForPublicRecovery(app.server);
    const publicSwitchReady = bindPrivatePort().then(recoverPublicSwitch).finally(() => releaseRequests())
      .then(openTailnetProxy).then(openSavedPublicListener);
    await publicSwitchReady;
    if (shutdown.stopping) return;
    // Keep .env listing every setting (what's set stays in force; everything else
    // commented with its default). This process already read it; the file is only
    // put in order, never changed in meaning (src/config/envFile.ts).
    {
      const envPath = env.HATCHABOT_ENV_FILE ?? resolve(process.cwd(), '.env');
      void syncEnvFile(envPath).then((r) => {
        if (r.error && !/can't read/.test(r.error)) app.log.warn({ error: r.error }, 'env.sync_refused');
        else if (r.changed) app.log.info({ backup: r.backup }, 'env.synced');
      }).catch((err) => app.log.warn({ err: String(err) }, 'env.sync_failed')); // a tidy that failed must not end the process (HB-0374)
    }
    // Management agents reach their tools and their AI provider only through the
    // ops server; bring it up with the control plane whenever one exists.
    if (store.listOpsAgents().length) {
      // A management agent asks Hatchabot for its tool list ONCE, when its gateway
      // starts. After an upgrade that adds or changes a tool it would keep
      // describing the old set — and tell its owner it cannot do something it now
      // can (reported 2026-09-19: it refused to add a package to a base image, a
      // release after that became possible). Restarting the container is enough;
      // its memory lives on the volume.
      // Keyed on a hash of the list the door serves, not the app version: every
      // release used to restart it, cutting off its turn (review, 2026-09-29).
      // `force`: restart a running one even when it has that list (below).
      const toolsKey = opsToolsFingerprint();
      const refreshTools = (force: boolean) => {
        for (const a of store.listOpsAgents()) {
          void shutdown.run(() => refreshOpsAgentTools(store, providerForHost, a.id, toolsKey, { force })).then((refreshed) => {
            if (refreshed) app.log.info({ agentId: a.id, version: APP_VERSION, tools: toolsKey, ...(force ? { afterDoorWait: true } : {}) }, 'ops.restarted_for_tools');
          }).catch((err) => app.log.error({ agentId: a.id, err: String(err) }, 'ops.restart_for_tools_failed'));
        }
      };
      // The door reads where to listen from this machine's runtime, as it does
      // for making and building a manager (opsDoorCandidates): it must land on
      // the address Docker's host alias points at, or no doorman can reach it.
      // A gateway that cannot be read yet (Docker not answering) settles
      // nothing: the door is opened again until it is read or Hatchabot stops
      // (HB-1718). Docker Desktop and rootless Docker answer "nothing to
      // bind" and open loopback at once, where their doormen dial. A door
      // that opened only after a wait opened after Docker started the
      // managers (they restart with it): one whose gateway asked for its tools
      // meanwhile found no door, and asks only at a start, so each running
      // one is restarted once, as for a new tool list. That also does the
      // refresh below, which Docker being down defeated.
      void routes.opsDoor.openWhenReadable(providers.get('local-docker'))
        .then((at) => { if (at?.waits && !shutdown.stopping) refreshTools(true); })
        .catch((err) => app.log.error({ err: String(err) }, 'ops server failed to start'));
      refreshTools(false);
    }
    app.log.info(
      {
        availableBots: pool.availableCount(),
        localHostId: LOCAL_HOST_ID,
        tls: !!tls,
        url: `${tls ? 'https' : 'http'}://localhost:${ports.main}`,
      },
      'Hatchabot control plane up',
    );
    return publicAccess;
  }
  let publicAccess: PublicAccessApi | undefined;
  try {
    publicAccess = await shutdown.run(finishStartup);
  } catch (err) {
    startupFailed ||= !shutdown.stopping;
    await shutdown.stop();
    if (startupFailed) throw err;
  }
  if (shutdown.stopping || !publicAccess) {
    await shutdown.stop();
    throw new StartupCancelledError();
  }
  return { app, publicAccess, stop: bindLiveSettings(() => shutdown.stop()) };
}

// Service managers and tsx can invoke the entry point through a symlink.
function invokedAsServer(): boolean {
  if (!process.argv[1]) return false;
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
}

if (invokedAsServer()) await start({ exit: (code) => process.exit(code) });

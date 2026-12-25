import type { AppShutdown } from '../../src/util/appShutdown.js';
import { registerInstallSignIn } from '../../src/api/routes.js';
import { installAppShutdown } from '../../src/api/appShutdown.js';
import { registerDatabaseShutdown } from '../../src/api/databaseShutdown.js';
/**
 * Shared end-to-end harness: a real Fastify app with the real routes, backed by
 * an in-memory store, a MockProvider runtime, and a stub channel — so tests can
 * drive the actual HTTP endpoints the web UI and CLI call, no Docker or Telegram
 * required. Auth is the `x-hatchabot-owner` header the test principal reads.
 */
import { vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import Database from 'better-sqlite3';

// Route-driven flows that wait for the runtime to settle (rebuild, move,
// import) use the real 3s poll interval by default — far too slow for the
// route tests, which run a MockProvider that settles immediately. Shrink the
// poll/timeout so those waits resolve in milliseconds (??= keeps any explicit
// override a test sets).
process.env.HATCHABOT_READY_POLL_MS ??= '1';
process.env.HATCHABOT_READY_TIMEOUT_MS ??= '2000';
import type { Store } from '../../src/store/store.js';
import type { MockProvider } from '../../src/providers/mockProvider.js';
import { testWorld, offline, type MemSecrets } from '../helpers/testWorld.js';
export { MemSecrets } from '../helpers/testWorld.js';

export const OWNER = 'user-owner';
/** Auth header for a given principal (defaults to the local-host owner). */
export const as = (owner: string = OWNER) => ({ 'x-hatchabot-owner': owner });

type WorldTransports = Pick<import('../../src/api/routes.js').ApiDeps, 'oauthFetch' | 'peerFetch' | 'searchFetch' | 'connectors'>;

type WorldOptions = WorldTransports & { closeDatabase?: boolean; accountSecret?: Buffer };

export interface World extends WorldTransports {
  accountSecret?: Buffer;
  sessions?: import('../../src/api/routes.js').ApiDeps['sessions'];
  shutdown?: AppShutdown;
  store: Store;
  secrets: MemSecrets;
  provider: MockProvider;
  /** The name→provider map the routes resolve against. Register a second mock
   *  (e.g. for a runner host) to exercise genuine cross-daemon flows. */
  providers: Map<string, MockProvider>;
  f: FastifyInstance;
  owner: string;
  /** The channel stub, including its in-memory pool (`channel.pool.entries`). */
  channel: any;
  /** What registerRoutes hands back (resumeOperations, the retry loop). */
  routes?: import("./../../src/api/routes.js").RoutesHandle;
  /** The database under the store: what a restart keeps (restartWorld). A world made by makeWorld has it. */
  db?: Database.Database;
  /** A world that closes SQLite keeps its committed rows for the next process. */
  reopenDatabase?: () => Database.Database;
}

function closeDatabaseOnStop(shutdown: AppShutdown, db: Database.Database) {
  let snapshot: Buffer | undefined;
  shutdown.last('restart snapshot', () => { snapshot = db.serialize(); });
  registerDatabaseShutdown(shutdown, db);
  return () => {
    if (!snapshot) throw new Error('The stopped world has no database snapshot');
    return new Database(snapshot);
  };
}

async function registerWorld(
  { register, ...world }: ReturnType<typeof testWorld<MemSecrets>>, owner: string,
  { closeDatabase, accountSecret, ...transports }: WorldOptions,
): Promise<World> {
  const shutdown = installAppShutdown(world.f);
  const reopenDatabase = closeDatabase ? closeDatabaseOnStop(shutdown, world.db) : undefined;
  const oauthFetch = transports.oauthFetch ?? offline;
  const auth = accountSecret && await registerInstallSignIn(world.f, {
    mode: 'accounts', secret: accountSecret, store: world.store, cliToken: t => world.store.resolveCliToken(t),
  });
  const sessions = auth?.sessions ?? {};
  const routes = await register({ ...auth, sessions, authMode: auth ? 'accounts' : undefined, ...transports, oauthFetch, shutdown });
  return { ...world, sessions, accountSecret, ...transports, oauthFetch, owner, routes, shutdown, reopenDatabase };
}

/**
 * A fresh installation whose local host + AI profile belong to `owner`.
 * Tests supply any Telegram, Google, search or peer replies they need.
 * restartWorld keeps those transports across the simulated restart.
 */
export async function makeWorld(owner: string = OWNER, availableBots = 0, options: WorldOptions = {}): Promise<World> {
  const world = testWorld({ localOwner: owner, availableBots });
  world.store.insertAIProfile({ id: 'p1', ownerId: owner, name: 'Claude', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' });
  await world.secrets.put('ai/p1', 'sk-test');
  return registerWorld(world, owner, options);
}

/**
 * The same installation after a restart of Hatchabot: a new Store over the
 * same database and a new app with new routes, so everything the last
 * process held in memory is gone (its queues, its holds, its services). The
 * machine goes on as it was: the same provider (its containers), secrets and
 * channel stub. The old app is closed; `resumeOperations` is the caller's to
 * run, as src/index.ts runs it after a start.
 */
export async function restartWorld(w: World): Promise<World> {
  if (!w.db) throw new Error('restartWorld needs the world makeWorld made (its database)');
  await w.routes?.stop();
  await w.f.close();
  return nextWorld(w, w.reopenDatabase ? w.reopenDatabase() : w.db);
}

/** Freeze the committed rows at the crash. Teardown of the discarded app
 * gets no drain budget and cannot write into the recovered database. */
export async function crashWorld(w: World): Promise<World> {
  if (!w.db || !w.shutdown) throw new Error('crashWorld needs a running world');
  const recovered = new Database(w.db.serialize());
  const expired = vi.spyOn(w.shutdown, 'remainingMs').mockReturnValue(0);
  try { await w.routes!.stop(); }
  finally { expired.mockRestore(); }
  return nextWorld(w, recovered);
}

async function nextWorld(w: World, db: Database.Database): Promise<World> {
  const world = testWorld({ db, machine: w });
  const { oauthFetch, peerFetch, searchFetch, connectors } = w;
  return registerWorld(world, w.owner, { oauthFetch, peerFetch, searchFetch, connectors, accountSecret: w.accountSecret, closeDatabase: Boolean(w.reopenDatabase) });
}

export interface SeedOpts {
  id?: string;
  name?: string;
  slug?: string;
  owner?: string;
  accountId?: string;
  botToken?: string;
  memory?: string;
  sharedMemory?: boolean;
  /** extra members beyond the owner: [userId, displayName, channelUserId] */
  members?: Array<{ userId: string; displayName?: string; channelUserId?: string; role?: 'user' | 'owner' }>;
  ownerChannelUserId?: string;
}

/**
 * The agent's files read for a snapshot (the soul, the agents file, memory), so taking one works:
 * by the checked read every core-file read makes since HB-2051 (readOwnCoreFile; `head` before).
 */
export function answerSnapshotRead(provider: MockProvider) {
  provider.shellAnswers.set('readOwnCoreFile', { code: 0, stdout: 'soul text', stderr: '' });
}

/** Insert a RUNNING agent with a real MockProvider runtime + channel + members,
 *  the state a Download/Rehost/Clone would act on. Returns its id. */
export async function seedRunningAgent(w: World, opts: SeedOpts = {}): Promise<string> {
  const id = opts.id ?? 'a1';
  const slug = opts.slug ?? 'kitchen';
  const owner = opts.owner ?? w.owner;
  const accountId = opts.accountId ?? 'kitchenbot';
  w.store.insertAgent({
    id, ownerId: owner, name: opts.name ?? 'Kitchen', slug, state: 'PROVISIONING',
    aiProfileId: 'p1', hostId: 'h1', persona: 'helps cook', sharedMemory: opts.sharedMemory ?? true,
    createdAt: 'now', updatedAt: 'now',
  });
  const { runtimeRef } = await w.provider.provision({
    agentId: id, slug,
    workspace: { files: {}, configPatch: { agentId: slug, authMode: 'api-key' } },
    env: {},
  });
  w.store.setAgentRuntimeRef(id, runtimeRef);
  await w.provider.start(runtimeRef);
  w.store.setAgentState(id, 'RUNNING');
  w.provider.stateStore.set(runtimeRef, Buffer.from(opts.memory ?? 'the-agents-memory'));

  await w.secrets.put(`chan/${id}`, opts.botToken ?? 'bot-token-123');
  w.store.insertChannel({ id: `c-${id}`, agentId: id, kind: 'telegram', accountId, secretRef: `chan/${id}`, deepLink: `https://t.me/${accountId}`, createdAt: 'now' });

  w.store.insertMembership({ id: `m-${id}-owner`, agentId: id, userId: owner, role: 'owner', status: 'active', channelUserId: opts.ownerChannelUserId ?? '111' });
  for (const [i, m] of (opts.members ?? []).entries()) {
    w.store.insertMembership({ id: `m-${id}-${i}`, agentId: id, userId: m.userId, role: m.role ?? 'user', displayName: m.displayName, status: 'active', channelUserId: m.channelUserId });
  }
  return id;
}

/** Calls another Hatchabot through globalThis.fetch (spied on by the tests) instead of the pinned transport. */
export const viaGlobalFetch = (url: string, init?: object) => globalThis.fetch(url, init as RequestInit);

import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, expectTypeOf, it, onTestFinished, vi } from 'vitest';
import type { Agent, Channel, ChannelKind } from '../src/domain/types.js';
import { createAgentApps, type AgentApps, type AgentAppsStore } from '../src/orchestrator/apps/agentApps.js';
import type { Git, Installed } from '../src/orchestrator/apps/apps.js';
import { dropAppPending, stashOldPendingSecrets, type OldPendingStore, type PendingDropStore } from '../src/orchestrator/apps/appPending.js';
import type { OperationRecorder } from '../src/orchestrator/coordination/operations.js';
import type { RuntimeProvider } from '../src/providers/provider.js';
import type { SecretStore } from '../src/secrets/secretStore.js';
import type { AppPendingStore } from '../src/store/appPendingStore.js';
import { Store, type AgentApp, type OperationRow } from '../src/store/store.js';
import { quietOperations } from './helpers/quietOperations.js';
import { MemSecrets } from './helpers/testWorld.js';

/**
 * An app install waiting for its agent (a new agent "from a repo";
 * src/orchestrator/apps/agentApps.ts and appPending.ts), held across two
 * connections to one database, as two processes would open it, and across a
 * restart: a failed run's failure, the drop of a request that went in or was
 * stopped, and the move of an old row's secrets each change the row only
 * while it is still the request they read, and the request saved before a
 * restart is the one the next start runs. Made-up data only.
 */
const OWNER = 'user-household';
const MANIFEST = {
  app: 'meal-plan',
  name: 'Meal Plan',
  tasks: [{ name: 'shop', every: '1d', command: ['python3', '-m', 'mealplan', 'shop'] }],
  config: { fields: [{ key: 'mailbox', label: 'its address', type: 'email', required: true }, { key: 'app_password', type: 'text', secret: true }] },
};
const FIRST = { mailbox: 'meals@example.org' };
const NEWER = { mailbox: 'pantry@example.org' };

/** The household's machine, its AI source, a running agent and a stopped one. */
function household(store: Store): Store {
  store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'This machine', settings: {}, createdAt: 'now' });
  store.insertAIProfile({
    id: 'p1', ownerId: OWNER, name: 'Anthropic API (household)', vendor: 'anthropic', kind: 'api_key',
    model: 'claude-sonnet-5', secretRef: 'ai/p1', createdAt: 'now',
  });
  for (const [id, name, state] of [['meals', 'Meal Planner', 'RUNNING'], ['garden', 'Garden Notes', 'STOPPED']] as const) {
    store.insertAgent({
      id, ownerId: OWNER, name, slug: id, state, aiProfileId: 'p1', hostId: 'h1', persona: '', sharedMemory: true,
      createdAt: 'now', updatedAt: 'now', ...(state === 'RUNNING' ? { runtimeRef: `mock://${id}` } : {}),
    });
  }
  return store;
}

/** Two stores over one database file, as two processes would open it. */
function twoStores() {
  const dir = mkdtempSync(join(tmpdir(), 'hb-app-pending-'));
  const path = join(dir, 'store.sqlite');
  const first = household(new Store(new Database(path)));
  const second = new Store(new Database(path));
  second.rawDb().pragma('busy_timeout = 0');
  const open = [first, second];
  onTestFinished(() => {
    for (const s of open) if (s.rawDb().open) s.rawDb().close();
    rmSync(dir, { recursive: true, force: true });
  });
  /** The first store closed (the process ended) and the file opened again, as the next start opens it. */
  const restart = () => {
    first.rawDb().close();
    const restarted = new Store(new Database(path));
    open.push(restarted);
    return restarted;
  };
  return { first, second, dir, restart };
}

const rows = (store: Store) => store.rawDb().prepare('SELECT * FROM agent_app_pending ORDER BY agent_id').all();

/** Run `before` on the other connection just as `first` executes a write whose SQL contains `marker`. */
function interleave(first: Store, marker: string, before: () => void) {
  const db = first.rawDb();
  const prepare = db.prepare.bind(db);
  let ran = 0;
  const hook = vi.spyOn(db, 'prepare').mockImplementation(sql => {
    const statement = prepare(sql);
    if (sql.includes(marker) && !ran) {
      const run = statement.run.bind(statement);
      vi.spyOn(statement, 'run').mockImplementationOnce((...args) => {
        ran++;
        before();
        return run(...args);
      });
    }
    return statement;
  });
  onTestFinished(() => hook.mockRestore());
  return () => ran;
}

/**
 * The apps service over one store, as the routes build it. Git fails as a
 * source that is not a repository does, so every install here fails before
 * it reaches the agent's runtime; `w.beforeGit` runs as it is asked. No
 * runtime is reached.
 */
function appsOver(store: Store, repo: string) {
  const w = { beforeGit: undefined as (() => void) | undefined, traced: [] as string[], warned: [] as string[], secrets: new MemSecrets() };
  const git: Git = async () => {
    w.beforeGit?.();
    return { code: 128, stdout: Buffer.from(''), stderr: 'fatal: not a git repository (made-up)' };
  };
  const apps = createAgentApps({
    store, operations: quietOperations(store), secrets: w.secrets,
    providerFor: () => { throw new Error('no runtime is reached here'); },
    trace: () => (event) => { w.traced.push(event); },
    agentGone: () => false,
    appGit: git,
    appCacheDir: join(repo, 'app-sources'),
    warn: (_detail, event) => { w.warned.push(event); },
  });
  return { apps, w };
}

it("a failed run's failure goes on the request it ran: a newer request another connection saved just before it is written keeps no error", async () => {
  const { first, second, dir } = twoStores();
  const { apps, w } = appsOver(first, dir);
  const ran = first.setAppPending('meals', { source: dir, ref: 'HEAD', values: FIRST });
  let newer = '';
  const wrote = interleave(first, 'SET error = ?', () => {
    newer = second.setAppPending('meals', { source: dir, ref: 'HEAD', values: NEWER });
  });
  await apps.runPendingApp('meals');
  expect(wrote()).toBe(1);
  expect(w.traced).toEqual(['app.install_failed']);
  expect(newer).not.toBe(ran);
  expect(second.getAppPending('meals')).toEqual({ source: dir, ref: 'HEAD', values: NEWER, createdAt: expect.any(String), gen: newer });
  // The boot sweep runs it: a request with a failure on it would wait for Try again.
  expect(second.listAppPendingAgents()).toEqual(['meals']);
});

it.each([
  ['named', true],
  ['not named (Stop app, an archive, a delete)', false],
] as const)('forgetting a waiting install, its request %s, deletes only the request it read: a newer one another connection saved just before the row goes stays', async (_how, named) => {
  const { first, second, dir } = twoStores();
  const { w } = appsOver(first, dir);
  const read = first.setAppPending('meals', { source: dir, ref: 'HEAD', values: FIRST });
  let newer = '';
  const deleted = interleave(first, 'DELETE FROM agent_app_pending', () => {
    newer = second.setAppPending('meals', { source: dir, ref: 'HEAD', values: NEWER });
  });
  expect(await dropAppPending(first, w.secrets, 'meals', named ? read : undefined)).toBe(false);
  expect(deleted()).toBe(1);
  expect(second.getAppPending('meals')).toMatchObject({ values: NEWER, gen: newer });
});

it("moving an old row's secret values writes only over the row it read: a newer request another connection saved meanwhile keeps its values", async () => {
  const { first, second, dir } = twoStores();
  const { w } = appsOver(first, dir);
  // As a release before v2.160.0 wrote it: the secret value in the row itself.
  first.setAppPending('meals', { source: dir, ref: 'HEAD', values: { ...FIRST, app_password: 'made-up-app-password' } });
  let newer = '';
  const wrote = interleave(first, 'SET vals = ?', () => {
    newer = second.setAppPending('meals', { source: dir, ref: 'HEAD', values: NEWER });
  });
  expect(await stashOldPendingSecrets(first, w.secrets, async () => MANIFEST as never)).toEqual({ moved: [], unknown: [] });
  expect(wrote()).toBe(1);
  expect(second.getAppPending('meals')).toMatchObject({ values: NEWER, gen: newer });
  // With no other connection, the same row is moved.
  first.setAppPending('garden', { source: dir, ref: 'HEAD', values: { ...FIRST, app_password: 'made-up-app-password' } });
  expect(await stashOldPendingSecrets(first, w.secrets, async () => MANIFEST as never)).toEqual({ moved: ['garden'], unknown: [] });
  expect(second.getAppPending('garden')!.values).toEqual({ ...FIRST, app_password: { $secretRef: 'app-pending/garden/app_password' } });
});

it('an aborted outer transaction leaves every waiting-install write unmade for the other connection', () => {
  const { first, second, dir } = twoStores();
  const failed = first.setAppPending('meals', { source: dir, ref: 'HEAD', values: FIRST });
  const stale = first.setAppPending('garden', { source: dir, ref: 'HEAD', values: FIRST });
  const was = JSON.stringify(FIRST);
  const before = rows(second);
  const waiting = first.appPending;
  expect(() => first.transact(() => {
    expect(waiting.setAppPendingError('meals', 'tests failed (made-up)', failed)).toBe(true);
    expect(waiting.replaceAppPendingValues('meals', was, NEWER)).toBe(true);
    expect(waiting.deleteAppPending('garden', stale)).toBe(true);
    waiting.setAppPending('garden', { source: dir, ref: 'HEAD', values: NEWER });
    // Each write is there inside the transaction.
    expect(waiting.getAppPending('meals')).toMatchObject({ values: NEWER, error: 'tests failed (made-up)', gen: failed });
    expect(waiting.getAppPending('garden')!.gen).not.toBe(stale);
    throw new Error('the change it was part of failed');
  })).toThrow('the change it was part of failed');
  expect(rows(second)).toEqual(before);
  expect(second.getAppPending('garden')!.gen).toBe(stale);
});

it('the request saved before a restart is the one the next start runs: its failure goes on it, a failed one waits for Try again, and a row an older release wrote is matched too', async () => {
  const { first, dir, restart } = twoStores();
  const saved = first.setAppPending('meals', { source: dir, ref: 'HEAD', values: FIRST });
  first.setAppPending('garden', { source: dir, ref: 'HEAD', values: FIRST });
  first.setAppPendingError('garden', 'tests failed (made-up)');
  // A row written before v2.170.0: no request id.
  first.insertAgent({
    id: 'pantry', ownerId: OWNER, name: 'Grocery Runner', slug: 'pantry', state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1',
    runtimeRef: 'mock://pantry', persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now',
  });
  first.rawDb().prepare(`INSERT INTO agent_app_pending (agent_id, source, ref, vals, created_at, error, gen) VALUES ('pantry', ?, 'HEAD', ?, 'then', NULL, NULL)`)
    .run(dir, JSON.stringify(NEWER));

  const restarted = restart();
  // What the boot sweep runs (bootRecovery.ts): not the one that failed.
  expect(restarted.listAppPendingAgents().sort()).toEqual(['meals', 'pantry']);
  expect(restarted.getAppPending('meals')!.gen).toBe(saved);
  expect(restarted.getAppPending('pantry')!.gen).toBeNull();
  const { apps, w } = appsOver(restarted, dir);
  for (const id of restarted.listAppPendingAgents()) await apps.runPendingApp(id);
  // Each failure went on the request that ran, the older release's too.
  expect(restarted.getAppPending('meals')).toMatchObject({ gen: saved, error: expect.stringMatching(/not a git repository/) });
  expect(restarted.getAppPending('pantry')).toMatchObject({ gen: null, error: expect.stringMatching(/not a git repository/) });
  expect(restarted.getAppPending('garden')).toMatchObject({ error: 'tests failed (made-up)' });
  // And forgetting it, by the request read after the restart, deletes it.
  expect(await dropAppPending(restarted, w.secrets, 'meals', saved)).toBe(true);
  expect(await dropAppPending(restarted, w.secrets, 'pantry', null)).toBe(true);
  expect(restarted.listAppPendingAgents()).toEqual([]);
  expect(restarted.getAppPending('garden')).toBeDefined();
});

it('Try again clears the failure of the request waiting and runs it; on a request another connection forgot just before, it says none waits and runs nothing', async () => {
  const { first, second, dir } = twoStores();
  const { apps, w } = appsOver(first, dir);
  for (const id of ['meals', 'garden']) {
    first.setAppPending(id, { source: dir, ref: 'HEAD', values: FIRST });
    first.setAppPendingError(id, 'tests failed (made-up)');
  }
  // A stopped agent's: cleared, and run when it runs.
  expect(apps.retryPending(first.getAgent('garden')!)).toBe(true);
  expect(apps.pendingView(first.getAgent('garden')!)).toEqual({ source: dir, since: expect.any(String), error: null });
  // A running one's: cleared, and run now (it fails again here).
  expect(apps.retryPending(first.getAgent('meals')!)).toBe(true);
  await vi.waitFor(() => expect(w.traced).toEqual(['app.install_failed']));
  expect(apps.pendingView(first.getAgent('meals')!)).toEqual({ source: dir, since: expect.any(String), error: expect.stringMatching(/not a git repository/) });
  // Forgotten by another connection just as its failure is cleared.
  const cleared = interleave(first, 'SET error = ?', () => {
    expect(second.deleteAppPending('meals')).toBe(true);
  });
  // A run asked for reads the waiting row first (runPendingOnce): none may.
  const looked = vi.spyOn(first.appPending, 'getAppPending');
  expect(apps.retryPending(first.getAgent('meals')!)).toBe(false);
  expect(cleared()).toBe(1);
  await new Promise((r) => setTimeout(r, 20));
  expect(looked).not.toHaveBeenCalled();
  looked.mockRestore();
  expect(apps.pendingView(first.getAgent('meals')!)).toBeNull();
  expect(w.traced).toEqual(['app.install_failed']);
});

it('an install now that fails keeps the request waiting when it began; one another connection saved while it ran is run after it', async () => {
  const { first, second, dir } = twoStores();
  const { apps, w } = appsOver(first, dir);
  const meals = first.getAgent('meals')!;
  const began = first.setAppPending('meals', { source: dir, ref: 'HEAD', values: FIRST });
  await expect(apps.installNow(meals, dir, 'HEAD', FIRST, false, OWNER)).rejects.toThrow(/not a git repository/);
  await new Promise((r) => setTimeout(r, 20));
  expect(second.getAppPending('meals')).toMatchObject({ gen: began, values: FIRST });
  expect(second.getAppPending('meals')!.error).toBeUndefined();
  // Today's behaviour, recorded rather than intended: the request waiting
  // when a direct install failed is not run after it, and waits for the next
  // start (HB-1736). The fix for that item changes this line.
  expect(w.traced).toEqual([]);
  // Saved by another connection while the install reads its source.
  let newer = '';
  w.beforeGit = () => {
    w.beforeGit = undefined;
    newer = second.setAppPending('meals', { source: dir, ref: 'HEAD', values: NEWER });
  };
  await expect(apps.installNow(meals, dir, 'HEAD', FIRST, false, OWNER)).rejects.toThrow(/not a git repository/);
  await vi.waitFor(() => expect(w.traced).toEqual(['app.install_failed']));
  expect(second.getAppPending('meals')).toMatchObject({ gen: newer, values: NEWER, error: expect.stringMatching(/not a git repository/) });
});

/** A waiting install as the store gives it back, written out here rather than taken from the store. */
interface ExpectedPending { source: string; ref: string; values: Record<string, unknown>; createdAt: string; error?: string; gen: string | null }

interface PendingOperations {
  getAppPending(agentId: string): ExpectedPending | undefined;
  setAppPending(agentId: string, p: { source: string; ref: string; values: Record<string, unknown> }): string;
  listAppPendingRows(): Array<{ agentId: string; source: string; ref: string; vals: string }>;
  replaceAppPendingValues(agentId: string, was: string, values: Record<string, unknown>): boolean;
  setAppPendingError(agentId: string, error: string | null, gen?: string | null): boolean;
  deleteAppPending(agentId: string, gen?: string | null): boolean;
}

/** The shared Store operations the apps service reads and writes beside them, each written out here. */
interface SharedOperations {
  getAgent(id: string): Agent | undefined;
  getAgentApp(agentId: string): AgentApp | undefined;
  setAgentApp(a: AgentApp): void;
  deleteAgentApp(agentId: string): void;
  getChannelForAgent(agentId: string, kind?: ChannelKind): Channel | undefined;
  accountTelegram(ownerId: string): string | undefined;
  emailForOwner(ownerId: string): string | undefined;
  listConnections(ownerId: string): Array<{ id: string; kind: string; email: string; services: string[]; createdAt: string; clientId: string | null; clientSecretAt: string | null }>;
  listConnectionAttachments(connectionId: string): Array<{ agentId: string; attachedAt: string | null; materializedAt: string | null }>;
  activeOperationFor(agentId: string): OperationRow | undefined;
  transact<T>(fn: () => T, mode?: 'deferred' | 'immediate'): T;
  storeMigrationDone(name: string): boolean;
  recordStoreMigration(name: string): void;
}

/** A store type as one flat object, its waiting installs flattened too, so an intersection compares by its members. */
type Flat<T> = { [K in keyof T]: K extends 'appPending' ? { [M in keyof T[K]]: T[K][M] } : T[K] };
type Shape<T> = { [K in keyof T]: T[K] };

it('the waiting-install store holds exactly its six operations, and Store delegates them with the same signatures', () => {
  expectTypeOf<keyof AppPendingStore>().toEqualTypeOf<keyof PendingOperations>();
  expectTypeOf<Pick<AppPendingStore, keyof PendingOperations>>().toEqualTypeOf<PendingOperations>();
  expectTypeOf<Pick<Store, keyof PendingOperations>>().toEqualTypeOf<PendingOperations>();
  expectTypeOf<Store['appPending']>().toEqualTypeOf<AppPendingStore>();
  // What the boot sweep reads stays on Store, as do the shared operations.
  expectTypeOf<Store['listAppPendingAgents']>().toEqualTypeOf<() => string[]>();
  expectTypeOf<Pick<Store, keyof SharedOperations>>().toEqualTypeOf<SharedOperations>();
});

it('the apps service and its waiting-install helpers reach only those operations and the shared ones they need, and the routes ask the service', () => {
  type Deps = Parameters<typeof createAgentApps>[0];
  expectTypeOf<Flat<AgentAppsStore>>().toEqualTypeOf<Flat<{ appPending: PendingOperations } & SharedOperations>>();
  expectTypeOf<Deps['store']>().toEqualTypeOf<AgentAppsStore>();
  expectTypeOf<Shape<Omit<Deps, 'store'>>>().toEqualTypeOf<{
    operations: OperationRecorder;
    secrets: SecretStore;
    providerFor: (hostId: string) => RuntimeProvider;
    trace: (agentId?: string) => (event: string, detail: Record<string, unknown>) => void;
    agentGone: (id: string) => boolean;
    appGit: Git;
    appCacheDir: string;
    warn: (detail: Record<string, unknown>, event: string) => void;
  }>();
  // Forgetting a waiting install (an install, Stop app, an archive, a delete): the row read and its delete, nothing else.
  expectTypeOf<Parameters<typeof dropAppPending>[0]>().toEqualTypeOf<PendingDropStore>();
  expectTypeOf<Flat<PendingDropStore>>().toEqualTypeOf<{ appPending: Pick<PendingOperations, 'getAppPending' | 'deleteAppPending'> }>();
  // The boot's move of old rows' secrets: every row, the rewrite, and whether one is still there.
  expectTypeOf<Parameters<typeof stashOldPendingSecrets>[0]>().toEqualTypeOf<OldPendingStore>();
  expectTypeOf<Flat<OldPendingStore>>().toEqualTypeOf<{ appPending: Pick<PendingOperations, 'listAppPendingRows' | 'replaceAppPendingValues' | 'getAppPending'> }>();
  // What the routes asked the store for: the view, an install that supersedes the waiting one, and Try again.
  expectTypeOf<AgentApps['pendingView']>().toEqualTypeOf<(a: Agent) => { source: string; since: string; error: string | null } | null>();
  expectTypeOf<AgentApps['installNow']>().toEqualTypeOf<
    (a: Agent, source: string, ref: string, values: Record<string, unknown>, allowShared: boolean, requestedBy: string) => Promise<Installed>>();
  expectTypeOf<AgentApps['retryPending']>().toEqualTypeOf<(a: Agent) => boolean>();
  // An install that leaves the waiting request in place is the service's own (installNow's and a waiting run's), never offered (HB-0252).
  expectTypeOf<'installFromSource' extends keyof AgentApps ? true : false>().toEqualTypeOf<false>();
});

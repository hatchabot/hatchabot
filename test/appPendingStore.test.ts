import Database from 'better-sqlite3';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, expectTypeOf, it, onTestFinished, vi } from 'vitest';
import type { Agent, Channel, ChannelKind } from '../src/domain/types.js';
import { createAgentApps, type AgentApps, type AgentAppsStore } from '../src/orchestrator/apps/agentApps.js';
import type { Git, Installed } from '../src/orchestrator/apps/apps.js';
import {
  dropAppPending, pendingSecretRefs, resolvePendingValues, stashOldPendingSecrets, stashPendingSecrets, type OldPendingStore, type PendingDropStore,
} from '../src/orchestrator/apps/appPending.js';
import { AgentBusyError, busyWaiters, markBusy, OWED_BUSY_WAIT_MS, OWED_BUSY_WAITS, whileBusy } from '../src/orchestrator/coordination/busy.js';
import { beginOperation, type OperationRecorder } from '../src/orchestrator/coordination/operations.js';
import type { RuntimeProvider } from '../src/providers/provider.js';
import { LocalSecretStore } from '../src/secrets/localSecretStore.js';
import type { SecretStore } from '../src/secrets/secretStore.js';
import type { AppPendingStore } from '../src/store/appPendingStore.js';
import { Store, type AgentApp, type OperationRow } from '../src/store/store.js';
import { quietOperations } from './helpers/quietOperations.js';
import { MemSecrets, type MemSecretsOptions } from './helpers/testWorld.js';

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
 * it reaches the agent's runtime; `w.beforeGit` runs as it is asked. With
 * `serve`, git serves MANIFEST at a made-up commit instead, so a save is
 * checked and stored as the routes' is, and an install fails only at the
 * agent's runtime, which is never reached. `secrets`: the secret store this
 * process writes (two services given MemSecrets over one map share it, as
 * two processes share the database's).
 */
function appsOver(store: Store, repo: string, o: { secrets?: SecretStore; serve?: boolean; create?: typeof createAgentApps; stopped?: AbortSignal } = {}) {
  const w = { beforeGit: undefined as (() => void | Promise<void>) | undefined, traced: [] as string[], warned: [] as string[], secrets: o.secrets ?? new MemSecrets(), serve: o.serve ?? false };
  const ok = (out: string) => ({ code: 0, stdout: Buffer.from(out), stderr: '' });
  const git: Git = async (args) => {
    await w.beforeGit?.();
    if (w.serve) {
      if (args.includes('rev-parse') && args.at(-1) === '--git-dir') return ok('.git\n');
      if (args.includes('--verify')) return ok(`${'c'.repeat(40)}\n`);
      if (args[2] === 'show') return ok(JSON.stringify(MANIFEST));
      if (args.includes('archive')) return ok('tar');
    }
    return { code: 128, stdout: Buffer.from(''), stderr: 'fatal: not a git repository (made-up)' };
  };
  const apps = (o.create ?? createAgentApps)({
    store, operations: quietOperations(store), secrets: w.secrets,
    providerFor: () => { throw new Error('no runtime is reached here'); },
    trace: () => (event) => { w.traced.push(event); },
    agentGone: () => false,
    appGit: git,
    appCacheDir: join(repo, 'app-sources'),
    warn: (_detail, event) => { w.warned.push(event); },
    stopped: o.stopped ?? new AbortController().signal,
  });
  return { apps, w };
}

/**
 * The apps service as another process builds it: its modules loaded afresh,
 * so its locks (the waiting row's turn, the runs) and busy flags are its own,
 * not this one's, and only the database and the secret store are shared.
 */
async function elsewhere(store: Store, repo: string, o: { secrets?: SecretStore; serve?: boolean } = {}) {
  vi.resetModules();
  const { createAgentApps: create } = await import('../src/orchestrator/apps/agentApps.js');
  return appsOver(store, repo, { ...o, create });
}

/** A secret store over `map`, which another made over the same map shares: its own hooks see only its own calls. */
const sharing = (map: Map<string, string>, hooks: Pick<MemSecretsOptions, 'before' | 'after'> = {}) => new MemSecrets({ map, ...hooks });
const OLD_PASSWORD = 'made-up-first-password';
const NEW_PASSWORD = 'made-up-newer-password';

it.each([false, true])('reopening after an older creation committed retires only its own waiting request (replacement %s, HB-0269)', async replacement => {
  const { first, restart, dir } = twoStores();
  const notes = 'Keep a weekly meal plan.';
  const sha = 'c'.repeat(40);
  first.setAgentPersona('meals', notes);
  first.setAppPending('meals', { source: dir, ref: 'HEAD', values: FIRST });
  // A request saved during provisioning, before the original install started.
  first.rawDb().prepare('UPDATE agent_app_pending SET created_at = ? WHERE agent_id = ?').run('2026-10-01T00:00:00Z', 'meals');
  const now = '2026-10-01T00:01:00Z';
  const installed = { agentId: 'meals', app: MANIFEST.app, sha, source: dir, ref: 'HEAD', manifest: { ...MANIFEST, chat: notes }, installedAt: now };
  first.setAgentApp(installed);
  first.insertOperation({ id: 'install-one', agentId: 'meals', kind: 'app-install', status: 'succeeded', requestedAt: now,
    params: { app: MANIFEST.app, source: dir, ref: 'HEAD', toSha: sha, fromApp: null }, bootId: 'old-boot', updatedAt: now, finishedAt: now });
  if (replacement) first.setAppPending('meals', { source: dir, ref: 'HEAD', values: NEWER });
  const reopened = restart();
  const { apps, w } = appsOver(reopened, dir);
  await apps.runPendingApp('meals');
  expect(reopened.getAgentApp('meals')).toEqual(installed);
  if (replacement) {
    expect(reopened.getAppPending('meals')).toMatchObject({ values: NEWER, error: expect.stringContaining('not a git repository') });
  } else {
    expect(w.traced).toEqual([]);
    expect(reopened.getAppPending('meals')).toBeUndefined();
  }
});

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
] as const)('forgetting a waiting install, its request %s, deletes only the request it read and its secrets: a newer one another connection saved just before the row goes stays, with its own secret (HB-1735)', async (_how, named) => {
  const { first, second, dir } = twoStores();
  const { w } = appsOver(first, dir);
  const own = await stashPendingSecrets(w.secrets, 'meals', MANIFEST as never, { app_password: OLD_PASSWORD });
  const read = first.setAppPending('meals', { source: dir, ref: 'HEAD', values: { ...FIRST, ...own.values } });
  // The other connection's save: its secret stored first (before the drop reads the row), then its row, just before the row goes.
  const theirs = await stashPendingSecrets(w.secrets, 'meals', MANIFEST as never, { app_password: NEW_PASSWORD });
  let newer = '';
  const deleted = interleave(first, 'DELETE FROM agent_app_pending', () => {
    newer = second.setAppPending('meals', { source: dir, ref: 'HEAD', values: { ...NEWER, ...theirs.values } });
  });
  expect(await dropAppPending(first, w.secrets, 'meals', named ? read : undefined)).toBe(false);
  expect(deleted()).toBe(1);
  const kept = second.getAppPending('meals')!;
  expect(kept).toMatchObject({ values: { ...NEWER, ...theirs.values }, gen: newer });
  // Its secret is still stored, and is its own: the drop deleted none of it.
  expect(await resolvePendingValues(w.secrets, 'meals', kept.values)).toEqual({ ...NEWER, app_password: NEW_PASSWORD });
});

it('a drop whose row delete fails (a full disk) leaves the request waiting with its secrets: they go only once its row has (HB-1735)', async () => {
  const { first, dir } = twoStores();
  const { w } = appsOver(first, dir);
  const own = await stashPendingSecrets(w.secrets, 'meals', MANIFEST as never, { app_password: OLD_PASSWORD });
  const gen = first.setAppPending('meals', { source: dir, ref: 'HEAD', values: { ...FIRST, ...own.values } });
  interleave(first, 'DELETE FROM agent_app_pending', () => { throw new Error('SQLITE_FULL: database or disk is full (made-up)'); });
  await expect(dropAppPending(first, w.secrets, 'meals', gen)).rejects.toThrow(/SQLITE_FULL/);
  const left = first.getAppPending('meals')!;
  expect(left.gen).toBe(gen);
  expect(await resolvePendingValues(w.secrets, 'meals', left.values)).toEqual({ ...FIRST, app_password: OLD_PASSWORD });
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
  const moved = second.getAppPending('garden')!.values;
  expect(moved).toEqual({ ...FIRST, app_password: { $secretRef: expect.stringMatching(/^app-pending\/garden\/[0-9a-f-]{36}\/app_password$/) } });
  expect(await resolvePendingValues(w.secrets, 'garden', moved)).toEqual({ ...FIRST, app_password: 'made-up-app-password' });
});

it("moving an old row's secret values stores them where no other request's are: a newer request another connection saved, with a secret, after the move read the rows keeps its own, and the move leaves nothing behind (HB-1735)", async () => {
  const { first, second, dir } = twoStores();
  const map = new Map<string, string>();
  const { w } = appsOver(first, dir, { secrets: sharing(map) });
  const { apps: there } = await elsewhere(second, dir, { secrets: sharing(map), serve: true });
  // As a release before v2.160.0 wrote it: the secret value in the row itself.
  first.setAppPending('garden', { source: dir, ref: 'HEAD', values: { ...FIRST, app_password: OLD_PASSWORD } });
  // Once the move has read the rows, and before it stores this one's secret, the other process saves a newer request.
  const manifestFor = async () => {
    expect(await there.savePending(second.getAgent('garden')!, { source: dir, ref: 'HEAD', values: { ...NEWER, app_password: NEW_PASSWORD }, allowShared: false }))
      .toMatchObject({ saved: true });
    return MANIFEST as never;
  };
  expect(await stashOldPendingSecrets(first, w.secrets, manifestFor)).toEqual({ moved: [], unknown: [] });
  const kept = second.getAppPending('garden')!;
  expect(kept.values).toMatchObject(NEWER);
  expect(await resolvePendingValues(w.secrets, 'garden', kept.values)).toEqual({ ...NEWER, app_password: NEW_PASSWORD });
  // Only the newer request's secret is stored: what the move stored went when its rewrite was refused.
  expect([...map.keys()]).toEqual(pendingSecretRefs('garden', kept.values));
});

it("a run reads only its own request's secrets: a newer request another connection saves while the run reads them is not read in its place (HB-1735)", async () => {
  const { first, second, dir } = twoStores();
  const map = new Map<string, string>();
  const got: string[] = [];
  let save: (() => Promise<unknown>) | undefined;
  const { apps: here, w } = appsOver(first, dir, {
    serve: true,
    secrets: sharing(map, {
      // The run's first read of a waiting secret waits while the other process saves its request.
      before: ({ op, ref }) => {
        if (op !== 'get' || !ref.startsWith('app-pending/') || !save) return;
        const saving = save;
        save = undefined;
        return saving().then(() => undefined);
      },
      after: ({ op, value }) => { if (op === 'get') got.push(value!); return undefined; },
    }),
  });
  const { apps: there } = await elsewhere(second, dir, { secrets: sharing(map), serve: true });
  const own = await stashPendingSecrets(w.secrets, 'meals', MANIFEST as never, { app_password: OLD_PASSWORD });
  first.setAppPending('meals', { source: dir, ref: 'HEAD', values: { ...FIRST, ...own.values } });
  got.length = 0;
  save = () => there.savePending(second.getAgent('meals')!, { source: dir, ref: 'HEAD', values: { ...NEWER, app_password: NEW_PASSWORD }, allowShared: false });
  await here.runPendingApp('meals');
  expect(save).toBeUndefined();
  // Whatever it read was its own request's: never the newer one's password.
  expect(got.filter((v) => v.includes(NEW_PASSWORD))).toEqual([]);
  expect(second.getAppPending('meals')!.values).toMatchObject(NEWER);
});

it("a save cut off between storing its secrets and writing its row leaves the request waiting with its own secret, across a restart, and the start sweeps what the save stored (HB-1735)", async () => {
  const { first, dir, restart } = twoStores();
  const key = randomBytes(32);
  const { apps } = appsOver(first, dir, { secrets: new LocalSecretStore(first.rawDb(), key), serve: true });
  const garden = first.getAgent('garden')!;
  expect(await apps.savePending(garden, { source: dir, ref: 'HEAD', values: { ...FIRST, app_password: OLD_PASSWORD }, allowShared: false })).toMatchObject({ saved: true });
  const waiting = first.getAppPending('garden')!;
  // The process ends as a newer request's row is written: its secret is stored, its row never is.
  interleave(first, 'INSERT INTO agent_app_pending', () => { throw new Error('the process ended here (made-up)'); });
  await expect(apps.savePending(garden, { source: dir, ref: 'HEAD', values: { ...NEWER, app_password: NEW_PASSWORD }, allowShared: false }))
    .rejects.toThrow(/the process ended here/);
  const restarted = restart();
  const secrets = new LocalSecretStore(restarted.rawDb(), key);
  // The start sweeps what no row names: the newer request's secret, and only that.
  const swept = restarted.sweepOrphanAgentSecrets();
  expect(swept).toHaveLength(1);
  expect(swept[0]).toMatch(/^app-pending\/garden\//);
  expect(swept).not.toEqual(pendingSecretRefs('garden', waiting.values));
  // The request saved before it is the one waiting, with its own secret.
  const now = restarted.getAppPending('garden')!;
  expect(now.gen).toBe(waiting.gen);
  expect(await resolvePendingValues(secrets, 'garden', now.values)).toEqual({ ...FIRST, app_password: OLD_PASSWORD });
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

it('the request saved before a restart is the one the next start runs: its failure goes on it, a failed one waits for Try again, and a pre-Stop-tracking row waits for the owner', async () => {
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
  expect(restarted.listAppPendingAgents()).toEqual(['meals']);
  expect(restarted.getAppPending('meals')!.gen).toBe(saved);
  expect(restarted.getAppPending('pantry')!.gen).toBeNull();
  const { apps, w } = appsOver(restarted, dir);
  for (const id of restarted.listAppPendingAgents()) await apps.runPendingApp(id);
  // Even a setup-triggered run cannot start the old request.
  expect(restarted.getAppPending('meals')).toMatchObject({ gen: saved, error: expect.stringMatching(/not a git repository/) });
  const pantry = restarted.getAgent('pantry')!;
  await apps.runPendingApp('pantry');
  expect(restarted.getAppPending('pantry')).toMatchObject({ gen: null, error: undefined });
  expect(apps.pendingView(pantry)?.error).toContain('Choose Try again');
  expect(apps.retryPending(pantry, apps.pendingView(pantry)!.requestId)).toBe(true);
  await vi.waitFor(() => expect(restarted.getAppPending('pantry')?.error).toMatch(/not a git repository/));
  expect(restarted.getAppPending('pantry')!.gen).toEqual(expect.any(String));
  expect(restarted.getAppPending('garden')).toMatchObject({ error: 'tests failed (made-up)' });
  // And forgetting it, by the request read after the restart, deletes it.
  expect(await dropAppPending(restarted, w.secrets, 'meals', saved)).toBe(true);
  expect(await dropAppPending(restarted, w.secrets, 'pantry', restarted.getAppPending('pantry')!.gen)).toBe(true);
  expect(restarted.listAppPendingAgents()).toEqual([]);
  expect(restarted.getAppPending('garden')).toBeDefined();
});

it('a save begun before Stop cannot replace a submission begun after Stop (HB-0270)', async () => {
  const { first, second, dir } = twoStores();
  const map = new Map<string, string>();
  const { apps, w } = appsOver(first, dir, { serve: true, secrets: sharing(map) });
  const { apps: other } = await elsewhere(second, dir, { serve: true, secrets: sharing(map) });
  const a = first.getAgent('garden')!;
  const submission = (password: string) => ({ source: dir, ref: 'HEAD', values: { ...FIRST, app_password: password }, allowShared: false });
  await apps.savePending(a, submission(OLD_PASSWORD));
  w.beforeGit = async () => {
    w.beforeGit = undefined;
    expect(await other.cancelPending(a)).toBe(true);
    expect(await other.savePending(a, submission(NEW_PASSWORD))).toMatchObject({ saved: true });
  };
  await expect(apps.savePending(a, submission(OLD_PASSWORD))).rejects.toMatchObject({ stale: true });
  const kept = first.getAppPending(a.id)!.values;
  expect(await resolvePendingValues(w.secrets, a.id, kept)).toEqual(submission(NEW_PASSWORD).values);
  expect([...map.keys()]).toEqual(pendingSecretRefs(a.id, kept));
});

it('Stop during a source read discards its secrets and a later save cannot revive that run (HB-0270)', async () => {
  const { first, dir, restart } = twoStores();
  const { apps, w } = appsOver(first, dir, { serve: true, secrets: new MemSecrets() });
  const garden = first.getAgent('garden')!;
  await apps.savePending(garden, { source: dir, ref: 'HEAD', values: { ...FIRST, app_password: OLD_PASSWORD }, allowShared: false });
  const [secret] = pendingSecretRefs('garden', first.getAppPending('garden')!.values);
  expect(await w.secrets.get(secret!)).toBe(JSON.stringify(OLD_PASSWORD));
  first.setAgentState('garden', 'RUNNING');
  first.setAgentRuntimeRef('garden', 'mock://garden');
  const running = first.getAgent('garden')!;
  w.beforeGit = async () => {
    w.beforeGit = undefined;
    await whileBusy('garden', 'docs-sync', async () => {
      expect(await apps.cancelPending(running)).toBe(true);
    });
    first.setAppPending('garden', { source: dir, ref: 'HEAD', values: NEWER });
  };
  await apps.runPendingApp('garden');
  expect(w.beforeGit).toBeUndefined();
  await expect(w.secrets.get(secret!)).rejects.toThrow();
  expect(w.traced).toEqual(['app.pending']);
  expect(first.listOperations(['garden'])).toEqual([]);
  expect(restart().getAppPending('garden')?.values).toEqual(NEWER);
});

it('Try again clears the failure of the request waiting and runs it; on a request another connection forgot just before, it says none waits and runs nothing', async () => {
  const { first, second, dir } = twoStores();
  const { apps, w } = appsOver(first, dir);
  for (const id of ['meals', 'garden']) {
    first.setAppPending(id, { source: dir, ref: 'HEAD', values: FIRST });
    first.setAppPendingError(id, 'tests failed (made-up)');
  }
  // A stopped agent's: cleared, and run when it runs.
  expect(apps.retryPending(first.getAgent('garden')!, first.getAppPending('garden')!.gen!)).toBe(true);
  expect(apps.pendingView(first.getAgent('garden')!)).toEqual({ requestId: expect.any(String), source: dir, since: expect.any(String), error: null });
  const mealsRequest = apps.pendingView(first.getAgent('meals')!)!.requestId;
  // A running one's: cleared, and run now (it fails again here).
  expect(apps.retryPending(first.getAgent('meals')!, mealsRequest)).toBe(true);
  await vi.waitFor(() => expect(w.traced).toEqual(['app.install_failed']));
  expect(apps.pendingView(first.getAgent('meals')!)).toEqual({ requestId: expect.any(String), source: dir, since: expect.any(String), error: expect.stringMatching(/not a git repository/) });
  // Forgotten by another connection just as its failure is cleared.
  const cleared = interleave(first, 'SET error = ?', () => {
    expect(second.deleteAppPending('meals')).toBe(true);
  });
  // A run asked for reads the waiting row first (runPendingOnce): none may.
  const looked = vi.spyOn(first.appPending, 'getAppPending');
  expect(apps.retryPending(first.getAgent('meals')!, mealsRequest)).toBe(false);
  expect(cleared()).toBe(1);
  await new Promise((r) => setTimeout(r, 20));
  expect(looked).not.toHaveBeenCalled();
  looked.mockRestore();
  expect(apps.pendingView(first.getAgent('meals')!)).toBeNull();
  expect(w.traced).toEqual(['app.install_failed']);
});

it('an install now that fails marks the request waiting when it began failed, saying so, for Try again (HB-1736); one another connection saved while it ran is run after it', async () => {
  const { first, second, dir } = twoStores();
  const { apps, w } = appsOver(first, dir);
  const meals = first.getAgent('meals')!;
  const began = first.setAppPending('meals', { source: dir, ref: 'HEAD', values: FIRST });
  await expect(apps.installNow(meals, dir, 'HEAD', FIRST, false, OWNER)).rejects.toThrow(/not a git repository/);
  // Not left waiting with nothing said while the agent runs, and not run in
  // the direct install's place: its failure says why, at once.
  expect(second.getAppPending('meals')).toMatchObject({ gen: began, values: FIRST });
  const said = second.getAppPending('meals')!.error!;
  expect(said).toBe(`Not installed: while this waited, an install of ${dir} was started on it directly, and it failed: ${dir} is not a git repository. Try again to install this one instead.`);
  expect(apps.pendingView(meals)).toEqual({ requestId: expect.any(String), source: dir, since: expect.any(String), error: said });
  // The boot sweep leaves it for Try again, which runs it.
  expect(second.listAppPendingAgents()).toEqual([]);
  expect(w.traced).toEqual([]);
  expect(apps.retryPending(meals, began)).toBe(true);
  await vi.waitFor(() => expect(w.traced).toEqual(['app.install_failed']));
  // One that already failed keeps its own failure.
  const own = second.getAppPending('meals')!.error;
  await expect(apps.installNow(meals, dir, 'HEAD', FIRST, false, OWNER)).rejects.toThrow(/not a git repository/);
  expect(second.getAppPending('meals')!.error).toBe(own);
  // Saved by another connection while the install reads its source: run after it, its failure its own.
  let newer = '';
  w.beforeGit = () => {
    w.beforeGit = undefined;
    newer = second.setAppPending('meals', { source: dir, ref: 'HEAD', values: NEWER });
  };
  await expect(apps.installNow(meals, dir, 'HEAD', FIRST, false, OWNER)).rejects.toThrow(/not a git repository/);
  await vi.waitFor(() => expect(w.traced).toEqual(['app.install_failed', 'app.install_failed']));
  expect(second.getAppPending('meals')).toMatchObject({ gen: newer, values: NEWER, error: expect.stringMatching(/is not a git repository/) });
});

it('an install now that fails marks a request whose run is under way, which then ends; leaves alone one another connection replaced meanwhile, and one it failed meanwhile (HB-1736)', async () => {
  const { first, second, dir } = twoStores();
  const { apps, w } = appsOver(first, dir, { serve: true });
  const meals = first.getAgent('meals')!;
  const failures = () => w.traced.filter((e) => e === 'app.install_failed').length;
  // Its run is under way, held reading its source, when the direct install
  // fails: the request says so, and the run, once it holds the agent, finds
  // it failed and ends with nothing begun (HB-1737 review 2).
  const began = first.setAppPending('meals', { source: dir, ref: 'HEAD', values: FIRST });
  let letGo!: () => void, reached!: () => void;
  const gate = new Promise<void>((r) => { letGo = r; });
  const inRun = new Promise<void>((r) => { reached = r; });
  w.beforeGit = () => { w.beforeGit = undefined; reached(); return gate; };
  const running = apps.runPendingApp('meals');
  await inRun;
  await expect(apps.installNow(meals, dir, 'HEAD', FIRST, false, OWNER)).rejects.toThrow(/no runtime is reached here/);
  const mark = second.getAppPending('meals')!.error;
  expect(second.getAppPending('meals')).toMatchObject({ gen: began, error: expect.stringMatching(/^Not installed: while this waited, an install of .+ was started on it directly, and it failed: no runtime is reached here\. Try again to install this one instead\.$/) });
  letGo();
  await running;
  expect(second.getAppPending('meals')).toMatchObject({ gen: began, error: mark });
  expect(w.traced).toEqual([]);
  expect(first.listOperations(['meals'], 10).filter((o) => o.kind === 'app-install')).toHaveLength(1);
  w.serve = false;
  // Replaced by another connection while the direct install reads its source: the newer request is not marked, and runs after it.
  first.setAppPendingError('meals', null);
  let newer = '';
  w.beforeGit = () => { w.beforeGit = undefined; newer = second.setAppPending('meals', { source: dir, ref: 'HEAD', values: NEWER }); };
  await expect(apps.installNow(meals, dir, 'HEAD', FIRST, false, OWNER)).rejects.toThrow(/not a git repository/);
  await vi.waitFor(() => expect(failures()).toBe(1));
  expect(second.getAppPending('meals')).toMatchObject({ gen: newer, error: expect.stringMatching(/is not a git repository/) });
  // Failed by another connection's run meanwhile: its own failure stays.
  first.setAppPendingError('meals', null);
  w.beforeGit = () => { w.beforeGit = undefined; second.setAppPendingError('meals', 'its tests failed (made-up)', newer); };
  await expect(apps.installNow(meals, dir, 'HEAD', FIRST, false, OWNER)).rejects.toThrow(/not a git repository/);
  expect(second.getAppPending('meals')).toMatchObject({ gen: newer, error: 'its tests failed (made-up)' });
});

it('asked after a start (failedToo false), a waiting install that failed is left for Try again; asked by Try again or setup, it runs (HB-1737)', async () => {
  const { first, dir } = twoStores();
  const { apps, w } = appsOver(first, dir);
  first.setAppPending('meals', { source: dir, ref: 'HEAD', values: FIRST });
  first.setAppPendingError('meals', 'its tests failed (made-up)');
  await apps.runPendingApp('meals', { failedToo: false });
  expect(w.traced).toEqual([]);
  expect(first.getAppPending('meals')!.error).toBe('its tests failed (made-up)');
  await apps.runPendingApp('meals');
  expect(w.traced).toEqual(['app.install_failed']);
});

it('a waiting install that finds its agent held by another waits for it to let go, then runs: not skipped with nothing said (HB-1737)', async () => {
  const { first, dir } = twoStores();
  const { apps, w } = appsOver(first, dir);
  first.setAppPending('meals', { source: dir, ref: 'HEAD', values: FIRST });
  // What a start runs beside it (its AGENTS.md sections, its template tasks) holds the agent.
  const release = markBusy('meals');
  onTestFinished(release);
  await apps.runPendingApp('meals', { failedToo: false });
  expect(w.traced).toEqual([]);
  expect(first.getAppPending('meals')!.error).toBeUndefined();
  release();
  await vi.waitFor(() => expect(w.traced).toEqual(['app.install_failed']));
  expect(first.getAppPending('meals')!.error).toMatch(/is not a git repository/);
});

it("a waiting install refused at the agent's lock, taken by another while its source was read, is not failed for it: it runs once that lets go (HB-1737)", async () => {
  const { first, dir } = twoStores();
  const { apps, w } = appsOver(first, dir, { serve: true });
  first.setAppPending('meals', { source: dir, ref: 'HEAD', values: FIRST });
  let release: (() => void) | undefined;
  w.beforeGit = () => { w.beforeGit = undefined; release = markBusy('meals'); };
  onTestFinished(() => release?.());
  await apps.runPendingApp('meals', { failedToo: false });
  expect(release).toBeDefined();
  // Not "Another operation is already running on this agent." on its page.
  expect(first.getAppPending('meals')!.error).toBeUndefined();
  expect(w.traced).toEqual([]);
  release!();
  await vi.waitFor(() => expect(w.traced).toEqual(['app.install_failed']));
  // Run again, it went as far as the agent's runtime (none here).
  expect(first.getAppPending('meals')!.error).toMatch(/no runtime is reached here/);
});

it("a waiting install its agent's other holders keep from running every time it is asked is failed saying so, for Try again (HB-1737)", async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => { vi.useRealTimers(); });
  const { first, dir } = twoStores();
  const { apps, w } = appsOver(first, dir);
  first.setAppPending('meals', { source: dir, ref: 'HEAD', values: FIRST });
  const release = markBusy('meals');
  onTestFinished(release);
  await apps.runPendingApp('meals', { failedToo: false });
  for (let i = 1; i < OWED_BUSY_WAITS; i++) {
    await vi.advanceTimersByTimeAsync(OWED_BUSY_WAIT_MS);
    expect(first.getAppPending('meals')!.error, `after wait ${i}`).toBeUndefined();
  }
  await vi.advanceTimersByTimeAsync(OWED_BUSY_WAIT_MS);
  expect(first.getAppPending('meals')!.error).toBe('Not installed: the agent was busy with other work every time this was tried. Try again once it is free.');
  expect(w.traced).toEqual(['app.install_failed']);
});

it("shutdown ends a waiting install's wait for its agent: nothing runs after it, and the request is left for the next start (HB-1737)", async () => {
  const stop = new AbortController();
  const { first, dir } = twoStores();
  const { apps, w } = appsOver(first, dir, { stopped: stop.signal });
  first.setAppPending('meals', { source: dir, ref: 'HEAD', values: FIRST });
  const release = markBusy('meals');
  onTestFinished(release);
  await apps.runPendingApp('meals', { failedToo: false });
  expect(busyWaiters('meals')).toBe(1);
  stop.abort();
  // Its wait ends at the abort, not when the agent is let go or half an hour on.
  expect(busyWaiters('meals')).toBe(0);
  release();
  await new Promise((r) => setTimeout(r, 20));
  expect(w.traced).toEqual([]);
  expect(first.getAppPending('meals')!.error).toBeUndefined();
  expect(first.listAppPendingAgents()).toEqual(['meals']);
});

it('after a restart in the middle of that wait, the next start runs the request (HB-1737 review)', async () => {
  const stop = new AbortController();
  const { first, second, dir } = twoStores();
  const { apps } = appsOver(first, dir, { stopped: stop.signal });
  first.setAppPending('meals', { source: dir, ref: 'HEAD', values: FIRST });
  const release = markBusy('meals');
  onTestFinished(release);
  await apps.runPendingApp('meals', { failedToo: false });
  // The process ends while it waits: its busy flags and waits with it.
  stop.abort();
  // The next one, over the same database, runs what its start's sweep finds.
  const again = await elsewhere(second, dir);
  expect(second.listAppPendingAgents()).toEqual(['meals']);
  for (const id of second.listAppPendingAgents()) await again.apps.runPendingApp(id);
  expect(again.w.traced).toEqual(['app.install_failed']);
  expect(second.getAppPending('meals')!.error).toMatch(/is not a git repository/);
});

it('a waiting install looked at while an operation holding its agent runs (a restore by its id, starting it again) waits for it, and runs once it lets go (HB-1737 review)', async () => {
  const { first, dir } = twoStores();
  const { apps, w } = appsOver(first, dir);
  first.setAppPending('meals', { source: dir, ref: 'HEAD', values: FIRST });
  await whileBusy('meals', 'restore-backup', async () => {
    const op = beginOperation(quietOperations(first), 'restore-backup', 'meals', { date: '2026-08-20' }, { requestedBy: OWNER });
    // What the restore's start runs once the agent is up (afterStart), before the restore's end.
    await apps.runPendingApp('meals', { failedToo: false });
    expect(w.traced).toEqual([]);
    expect(busyWaiters('meals')).toBe(1);
    op.done('Restored from the 2026-08-20 backup.');
  });
  await vi.waitFor(() => expect(w.traced).toEqual(['app.install_failed']));
  expect(first.getAppPending('meals')!.error).toMatch(/is not a git repository/);
});

it('a Stop while a waiting install reads its source leaves the request unfailed: it did not run, and the next start runs it (HB-1737 review)', async () => {
  const { first, dir } = twoStores();
  const { apps, w } = appsOver(first, dir, { serve: true });
  first.setAppPending('meals', { source: dir, ref: 'HEAD', values: FIRST });
  w.beforeGit = () => { w.beforeGit = undefined; first.setAgentState('meals', 'STOPPED'); };
  await apps.runPendingApp('meals', { failedToo: false });
  expect(first.getAppPending('meals')!.error).toBeUndefined();
  expect(w.traced).toEqual([]);
  expect(first.listAppPendingAgents()).toEqual(['meals']);
});

it("an older request's wait never fails a newer one: its chain ends when it finds another request held, and that one counts its own waits (HB-1737 review)", async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => { vi.useRealTimers(); });
  const { first, dir } = twoStores();
  const { apps, w } = appsOver(first, dir);
  first.setAppPending('meals', { source: dir, ref: 'HEAD', values: FIRST });
  const release = markBusy('meals');
  onTestFinished(release);
  await apps.runPendingApp('meals', { failedToo: false });
  const spent = 3;
  for (let i = 0; i < spent; i++) await vi.advanceTimersByTimeAsync(OWED_BUSY_WAIT_MS);
  // A minute on, a newer request is saved, and asks for itself, as a save does.
  await vi.advanceTimersByTimeAsync(60_000);
  const newer = first.setAppPending('meals', { source: dir, ref: 'HEAD', values: NEWER });
  await apps.runPendingApp('meals', { failedToo: false });
  // The older request's waits are spent here: the newer is not failed for them.
  for (let i = spent; i < OWED_BUSY_WAITS; i++) await vi.advanceTimersByTimeAsync(OWED_BUSY_WAIT_MS);
  expect(first.getAppPending('meals')).toMatchObject({ gen: newer });
  expect(first.getAppPending('meals')!.error).toBeUndefined();
  expect(w.traced).toEqual([]);
  // Once its own are, it is.
  for (let i = 0; i < spent; i++) await vi.advanceTimersByTimeAsync(OWED_BUSY_WAIT_MS);
  expect(first.getAppPending('meals')).toMatchObject({ gen: newer, error: 'Not installed: the agent was busy with other work every time this was tried. Try again once it is free.' });
  expect(w.traced).toEqual(['app.install_failed']);
});

it("a request saved while an older one's woken run is under way keeps a wait of its own: held after it, it runs once the agent is let go (HB-1737 review)", async () => {
  const { first, dir } = twoStores();
  const { apps, w } = appsOver(first, dir, { serve: true });
  first.setAppPending('meals', { source: dir, ref: 'HEAD', values: FIRST });
  // The older request's wait: held at its look.
  const holder = markBusy('meals');
  await apps.runPendingApp('meals', { failedToo: false });
  expect(busyWaiters('meals')).toBe(1);
  // Woken, its run reads its source at a gate.
  let letGo!: () => void, reached!: () => void;
  const gate = new Promise<void>((r) => { letGo = r; });
  const inGit = new Promise<void>((r) => { reached = r; });
  w.beforeGit = () => { w.beforeGit = undefined; reached(); return gate; };
  holder();
  await inGit;
  // A newer request is saved meanwhile, and asks for itself; another holder takes the agent.
  const newer = first.setAppPending('meals', { source: dir, ref: 'HEAD', values: NEWER });
  await apps.runPendingApp('meals', { failedToo: false });
  const second = markBusy('meals');
  onTestFinished(second);
  letGo();
  // The older run is refused at the lock, and the newer request is waited for.
  await vi.waitFor(() => expect(busyWaiters('meals')).toBeGreaterThan(0));
  expect(w.traced).toEqual([]);
  second();
  // Run once the agent is let go: as far as its runtime (none here).
  await vi.waitFor(() => expect(first.getAppPending('meals')).toMatchObject({ gen: newer, error: expect.stringMatching(/no runtime is reached here/) }));
});

it('a direct install refused as busy never began: the request waiting when it was asked for stays as it was (HB-1737 review)', async () => {
  const { first, dir } = twoStores();
  const { apps, w } = appsOver(first, dir, { serve: true });
  const meals = first.getAgent('meals')!;
  first.setAppPending('meals', { source: dir, ref: 'HEAD', values: FIRST });
  const release = markBusy('meals');
  onTestFinished(release);
  await expect(apps.installNow(meals, dir, 'HEAD', FIRST, false, OWNER)).rejects.toBeInstanceOf(AgentBusyError);
  expect(first.getAppPending('meals')!.error).toBeUndefined();
  expect(w.traced).toEqual([]);
});

/** A waiting install as the store gives it back, written out here rather than taken from the store. */
interface ExpectedPending { fromCreation?: boolean; source: string; ref: string; commit?: string; values: Record<string, unknown>; createdAt: string; error?: string; gen: string | null }

interface PendingOperations {
  getAppPending(agentId: string): ExpectedPending | undefined;
  setAppPending(agentId: string, p: { source: string; ref: string; commit?: string; values: Record<string, unknown>; fromCreation?: boolean }): string;
  listAppPendingRows(): Array<{ agentId: string; source: string; ref: string; vals: string }>;
  replaceAppPendingValues(agentId: string, was: string, values: Record<string, unknown>): boolean;
  setAppPendingError(agentId: string, error: string | null, gen?: string | null): boolean;
  deleteAppPending(agentId: string, gen?: string | null): boolean;
}

/** The shared Store operations the apps service reads and writes beside them, each written out here. */
interface SharedOperations {
  agentHold: Store['agentHold'];
  setAgentHold: Store['setAgentHold'];
  withAppSecretRead<T>(secrets: SecretStore, refs: string[], read: () => Promise<T>): Promise<T>;
  retireAppSecrets(secrets: SecretStore, refs: string[]): void;
  getAgent(id: string): Agent | undefined;
  listAgents(ownerId: string): Agent[];
  getAgentApp(agentId: string): AgentApp | undefined;
  setAgentApp(a: AgentApp): void;
  deleteAgentApp(agentId: string): void;
  getChannelForAgent(agentId: string, kind?: ChannelKind): Channel | undefined;
  accountTelegram(ownerId: string): string | undefined;
  emailForOwner(ownerId: string): string | undefined;
  listConnections(ownerId: string): Array<{ id: string; kind: string; email: string; services: string[]; createdAt: string; clientId: string | null; clientSecretAt: string | null }>;
  listConnectionAttachments(connectionId: string): Array<{ agentId: string; gmailNoSend: boolean; attachedAt: string | null; materializedAt: string | null }>;
  listOperations(agentIds: string[], limit?: number, opts?: { exceptKinds?: readonly string[] }): OperationRow[];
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
    stopped: AbortSignal;
  }>();
  // Forgetting a waiting install (an install, Stop app, an archive, a delete): the row read and its delete, nothing else.
  expectTypeOf<Parameters<typeof dropAppPending>[0]>().toEqualTypeOf<PendingDropStore>();
  expectTypeOf<Flat<PendingDropStore>>().toEqualTypeOf<{ transact: Store['transact']; retireAppSecrets: SharedOperations['retireAppSecrets']; appPending: Pick<PendingOperations, 'getAppPending' | 'deleteAppPending'> }>();
  // The boot's move of old rows' secrets: every row, and the rewrite. A rewrite refused leaves secrets only it named (HB-1735), so it no longer looks for the row.
  expectTypeOf<Parameters<typeof stashOldPendingSecrets>[0]>().toEqualTypeOf<OldPendingStore>();
  expectTypeOf<Flat<OldPendingStore>>().toEqualTypeOf<{ appPending: Pick<PendingOperations, 'listAppPendingRows' | 'replaceAppPendingValues'> }>();
  // What the routes asked the store for: the view, an install that supersedes the waiting one, and Try again.
  expectTypeOf<AgentApps['pendingView']>().toEqualTypeOf<(a: Agent) => { requestId: string; source: string; since: string; error: string | null } | null>();
  expectTypeOf<AgentApps['installNow']>().toEqualTypeOf<
    (a: Agent, source: string, ref: string, values: Record<string, unknown>, allowShared: boolean, requestedBy: string, fromCreation?: boolean, commit?: string) => Promise<Installed>>();
  expectTypeOf<AgentApps['retryPending']>().toEqualTypeOf<(a: Agent, requestId: string) => boolean>();
  // An install that leaves the waiting request in place is the service's own (installNow's and a waiting run's), never offered (HB-0252).
  expectTypeOf<'installFromSource' extends keyof AgentApps ? true : false>().toEqualTypeOf<false>();
});

it('a failed request run again with its failures too (as setup ends, or Try again) reaches the runtime: its new answer replaces the old failure (HB-1737 review 2)', async () => {
  const { first, second, dir } = twoStores();
  const { apps, w } = appsOver(first, dir, { serve: true });
  const gen = first.setAppPending('meals', { source: dir, ref: 'HEAD', values: FIRST });
  first.setAppPendingError('meals', 'its tests failed (made-up)', gen);
  await apps.runPendingApp('meals');
  // Still wanted at the lock: the failure it was run with is the one it read.
  expect(second.getAppPending('meals')).toMatchObject({ gen, error: 'no runtime is reached here' });
  expect(w.traced).toEqual(['app.install_failed']);
});

it("a waiting run refused because the agent's app changed while its source was read, the agent still running, says so for Try again (HB-1737 review 2)", async () => {
  const { first, second, dir } = twoStores();
  const { apps, w } = appsOver(first, dir, { serve: true });
  const gen = first.setAppPending('meals', { source: dir, ref: 'HEAD', values: FIRST });
  // Another install finishes while its source is read.
  w.beforeGit = () => {
    w.beforeGit = undefined;
    second.setAgentApp({ agentId: 'meals', app: MANIFEST.app, source: '/srv/meal-plan', ref: 'HEAD', sha: 'b'.repeat(40), manifest: MANIFEST, installedAt: 'now' });
  };
  await apps.runPendingApp('meals');
  expect(first.getAgent('meals')!.state).toBe('RUNNING');
  expect(second.getAppPending('meals')).toMatchObject({ gen, error: expect.stringMatching(/^Its app changed meanwhile/) });
  expect(w.traced).toEqual(['app.install_failed']);
});

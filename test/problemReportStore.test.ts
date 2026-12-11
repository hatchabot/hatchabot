import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, expectTypeOf, it, onTestFinished, vi } from 'vitest';
import type { Agent, AgentEnvVar, AIProfile, Channel, Host, LocalAccount } from '../src/domain/types.js';
import type { ReportFacts } from '../src/orchestrator/diagnostics/problemReport.js';
import { createProblemReports, type ReportsServiceStore, type ReportCaller } from '../src/orchestrator/diagnostics/problemReports.js';
import type { RuntimeProvider } from '../src/providers/provider.js';
import type { SecretStore } from '../src/secrets/secretStore.js';
import type { ProblemReportStore } from '../src/store/problemReportStore.js';
import { Store } from '../src/store/store.js';
import { MemSecrets } from './helpers/testWorld.js';

/**
 * "Report a problem" drafts (src/orchestrator/diagnostics/problemReports.ts),
 * held across two connections to one database, as two processes would open
 * it: an edit and a sent mark each change only the fields they were asked
 * to, whatever another connection wrote just before them, and a draft
 * deleted between an edit's read and its write is not found, not an error
 * (HB-1738); a new draft keeps its writer's newest 30 and nobody else's; and
 * an aborted outer transaction leaves no draft written. Nothing of a draft is
 * kept in memory, so a restart has nothing to lose. Made-up data only.
 */
const OWNER = 'user-household';
const MEMBER = 'user-guest';
/** The repository as the installed release: the known problems a view lists are read from its docs. */
const APP_DIR = resolve(import.meta.dirname, '..');

/** The household's machine, its AI source and an agent. */
function household(store: Store): Store {
  store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'This machine', settings: {}, createdAt: 'now' });
  store.insertAIProfile({
    id: 'p1', ownerId: OWNER, name: 'Anthropic API (household)', vendor: 'anthropic', kind: 'api_key',
    model: 'claude-sonnet-5', secretRef: 'ai/p1', createdAt: 'now',
  });
  store.insertAgent({
    id: 'meals', ownerId: OWNER, name: 'Meal Planner', slug: 'meal-planner', state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1',
    runtimeRef: 'mock://meals', persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now',
  });
  return store;
}

/** Two stores over one database file, as two processes would open it. */
function twoStores() {
  const dir = mkdtempSync(join(tmpdir(), 'hb-problem-reports-'));
  const path = join(dir, 'store.sqlite');
  const first = household(new Store(new Database(path)));
  const second = new Store(new Database(path));
  second.rawDb().pragma('busy_timeout = 0');
  onTestFinished(() => {
    for (const s of [first, second]) if (s.rawDb().open) s.rawDb().close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { first, second };
}

/** The Report a problem service over one store, as the routes build it. No runtime and no doctor are reached. */
function reportsOver(store: Store) {
  const provider = { currentImageInfo: async () => ({ openclawVersion: '2026.9.8' }), logs: async () => '' } as unknown as RuntimeProvider;
  return createProblemReports({
    store, secrets: new MemSecrets(),
    providerFor: () => provider,
    appDir: APP_DIR,
    version: 'v9.9.9',
    reportDoctor: async () => [],
    addressHosts: () => ['hatch.example.test'],
  });
}

const caller = (store: Store, ownerId = OWNER): ReportCaller => ({
  ownerId, ownsMachine: () => ownerId === OWNER,
  owned: (id) => { const a = store.getAgent(id); return a && a.ownerId === ownerId ? a : undefined; },
});

/** A draft as the service keeps it, written straight to the store. */
function draft(store: Store, id: string, at: string, ownerId = OWNER) {
  store.addProblemReport({ id, ownerId, createdAt: at, by: 'person', title: `The pantry list is empty (${id})`, body: 'It was full on Monday.' });
}

const rows = (store: Store) => store.rawDb().prepare('SELECT * FROM problem_reports ORDER BY id').all();

/**
 * Run `other` on the other connection just as `first` runs (or, `after`,
 * just after it ran) a statement whose SQL contains `marker`: its first one.
 */
function interleave(first: Store, marker: string, other: () => void, when: 'before' | 'after' = 'before') {
  const db = first.rawDb();
  const prepare = db.prepare.bind(db);
  let ran = 0;
  const hook = vi.spyOn(db, 'prepare').mockImplementation((sql) => {
    const statement = prepare(sql);
    if (sql.includes(marker) && !ran) {
      const run = statement.run.bind(statement);
      vi.spyOn(statement, 'run').mockImplementationOnce((...args) => {
        ran++;
        if (when === 'before') other();
        const done = run(...args);
        if (when === 'after') other();
        return done;
      });
    }
    return statement;
  });
  onTestFinished(() => hook.mockRestore());
  /** How many times it ran; `.stop()` takes the hook away now. */
  return Object.assign(() => ran, { stop: () => hook.mockRestore() });
}

it('an edit keeps the sent mark another connection writes just before the edit is written (HB-1738)', async () => {
  const { first, second } = twoStores();
  const reports = reportsOver(first);
  const view = await reports.create(caller(first), { title: 'The pantry list is empty', whatHappened: 'It was full on Monday.', by: 'person' }, 'meals');
  const other = reportsOver(second);
  const wrote = interleave(first, 'UPDATE problem_reports', () => {
    expect(other.markSent(OWNER, view.id)).toBe(true);
  });
  const edited = await reports.edit(caller(first), view.id, { body: 'It was full on Monday, and empty by Tuesday.' });
  expect(wrote()).toBe(1);
  const sentAt = second.getProblemReport(OWNER, view.id)!.sentAt;
  expect(sentAt).toEqual(expect.any(String));
  expect(second.getProblemReport(OWNER, view.id)).toMatchObject({ title: view.title, body: 'It was full on Monday, and empty by Tuesday.', sentAt });
  // What the edit answers is the draft as it now is: edited, and marked sent.
  expect(edited).toMatchObject({ id: view.id, body: 'It was full on Monday, and empty by Tuesday.', sentAt });
});

it('a sent mark keeps the edit another connection writes just before the mark is written (HB-1738)', async () => {
  const { first, second } = twoStores();
  const reports = reportsOver(first);
  const view = await reports.create(caller(first), { title: 'The pantry list is empty', whatHappened: 'It was full on Monday.', by: 'person' }, 'meals');
  const wrote = interleave(first, 'UPDATE problem_reports', () => {
    // What an edit on the other connection writes (its masking done).
    expect(second.updateProblemReport(OWNER, view.id, { title: 'The pantry list empties itself' })).toBe(true);
  });
  expect(reports.markSent(OWNER, view.id)).toBe(true);
  expect(wrote()).toBe(1);
  expect(second.getProblemReport(OWNER, view.id)).toMatchObject({ title: 'The pantry list empties itself', body: view.body, sentAt: expect.any(String) });
});

it('an edit or a sent mark of a draft another connection deletes just before it is written finds none: the route\'s 404, not an error (HB-1738)', async () => {
  const { first, second } = twoStores();
  const reports = reportsOver(first);
  const other = reportsOver(second);
  const edit = await reports.create(caller(first), { title: 'The pantry list is empty', whatHappened: 'It was full on Monday.', by: 'person' }, 'meals');
  const mark = await reports.create(caller(first), { title: 'The grocery run was skipped', whatHappened: 'Nothing came on Friday.', by: 'person' }, undefined);
  const edited = interleave(first, 'UPDATE problem_reports', () => {
    expect(other.remove(OWNER, edit.id)).toBe(true);
  });
  await expect(reports.edit(caller(first), edit.id, { body: 'It was full on Monday, and empty by Tuesday.' })).resolves.toBeUndefined();
  expect(edited()).toBe(1);
  edited.stop();
  const marked = interleave(first, 'UPDATE problem_reports', () => {
    expect(other.remove(OWNER, mark.id)).toBe(true);
  });
  expect(reports.markSent(OWNER, mark.id)).toBe(false);
  expect(marked()).toBe(1);
  expect(rows(second)).toEqual([]);
});

it('an edit of a draft another connection deletes just after the edit is written finds none: the route\'s 404, not an error (HB-1738)', async () => {
  const { first, second } = twoStores();
  const reports = reportsOver(first);
  const view = await reports.create(caller(first), { title: 'The pantry list is empty', whatHappened: 'It was full on Monday.', by: 'person' }, 'meals');
  const wrote = interleave(first, 'UPDATE problem_reports', () => {
    expect(second.deleteProblemReport(OWNER, view.id)).toBe(true);
  }, 'after');
  await expect(reports.edit(caller(first), view.id, { title: 'The pantry list empties itself' })).resolves.toBeUndefined();
  expect(wrote()).toBe(1);
});

it('a new draft keeps its writer\'s newest 30 and nobody else\'s, whichever connection wrote them', () => {
  const { first, second } = twoStores();
  // Another person's: one older than all the household's, one newer.
  draft(first, 'guest-1', '2026-11-01T08:00:00.000Z', MEMBER);
  draft(second, 'guest-2', '2026-11-03T08:00:00.000Z', MEMBER);
  // Each a minute after the last, written by the two connections in turn.
  for (let n = 1; n <= 31; n++) draft(n % 2 ? first : second, `own-${String(n).padStart(2, '0')}`, new Date(Date.UTC(2026, 10, 2, 8, n)).toISOString());
  const kept = second.listProblemReports(OWNER).map((r) => r.id);
  expect(kept).toHaveLength(30);
  // The oldest went, the newest stayed, newest first.
  expect(kept).not.toContain('own-01');
  expect(kept[0]).toBe('own-31');
  // Another person's are theirs to keep: the household's 31st draft took none of them.
  expect(first.listProblemReports(MEMBER).map((r) => r.id)).toEqual(['guest-2', 'guest-1']);
});

it('a draft is only its writer\'s to read, edit, mark or delete, on either connection', async () => {
  const { first, second } = twoStores();
  const reports = reportsOver(first);
  const view = await reports.create(caller(first), { title: 'The pantry list is empty', whatHappened: 'It was full on Monday.', by: 'person' }, 'meals');
  const other = reportsOver(second);
  expect(other.list(MEMBER)).toEqual([]);
  expect(await other.get(caller(second, MEMBER), view.id)).toBeUndefined();
  expect(await other.edit(caller(second, MEMBER), view.id, { title: 'Mine now' })).toBeUndefined();
  expect(other.markSent(MEMBER, view.id)).toBe(false);
  expect(other.remove(MEMBER, view.id)).toBe(false);
  expect(second.getProblemReport(OWNER, view.id)).toMatchObject({ title: view.title, agentId: 'meals' });
  expect(second.getProblemReport(OWNER, view.id)!.sentAt).toBeUndefined();
  expect(other.list(OWNER).map((r) => r.id)).toEqual([view.id]);
});

it('an aborted outer transaction leaves every draft write unmade for the other connection', () => {
  const { first, second } = twoStores();
  draft(first, 'kept', '2026-11-01T08:00:00.000Z');
  draft(first, 'sent', '2026-11-01T09:00:00.000Z');
  const before = rows(second);
  const drafts = first.problemReports;
  expect(() => first.transact(() => {
    drafts.addProblemReport({ id: 'new', ownerId: OWNER, createdAt: '2026-11-02T08:00:00.000Z', by: 'agent', title: 'The grocery run was skipped', body: 'Nothing came on Friday.', agentId: 'meals' });
    expect(drafts.updateProblemReport(OWNER, 'kept', { title: 'Edited', body: 'Edited too' })).toBe(true);
    expect(drafts.updateProblemReport(OWNER, 'sent', { sentAt: '2026-11-02T09:00:00.000Z' })).toBe(true);
    expect(drafts.deleteProblemReport(OWNER, 'sent')).toBe(true);
    // Each write is there inside the transaction.
    expect(drafts.listProblemReports(OWNER).map((r) => [r.id, r.title])).toEqual([['new', 'The grocery run was skipped'], ['kept', 'Edited']]);
    throw new Error('the change it was part of failed');
  })).toThrow('the change it was part of failed');
  expect(rows(second)).toEqual(before);
});

it('a draft whose prune fails is not kept: the add and the prune are one transaction (review 1)', async () => {
  const { first, second } = twoStores();
  const reports = reportsOver(first);
  const wrote = interleave(first, 'id NOT IN (SELECT id FROM problem_reports', () => { throw new Error('SQLITE_FULL: database or disk is full'); });
  await expect(reports.create(caller(first), { title: 'The pantry list is empty', whatHappened: 'It was full on Monday.', by: 'person' }, 'meals')).rejects.toThrow('SQLITE_FULL');
  expect(wrote()).toBe(1);
  expect(rows(second)).toEqual([]);
  expect(rows(first)).toEqual([]);
});

it('sentAt null clears the sent mark (review 1)', () => {
  const { first } = twoStores();
  draft(first, 'marked', '2026-11-01T08:00:00.000Z');
  expect(first.updateProblemReport(OWNER, 'marked', { sentAt: '2026-11-02T09:00:00.000Z' })).toBe(true);
  expect(first.getProblemReport(OWNER, 'marked')!.sentAt).toBe('2026-11-02T09:00:00.000Z');
  expect(first.updateProblemReport(OWNER, 'marked', { sentAt: null })).toBe(true);
  expect(first.getProblemReport(OWNER, 'marked')!.sentAt).toBeUndefined();
});

/** A draft as the store gives it back, written out here rather than taken from the store. */
interface ExpectedDraft {
  id: string; ownerId: string; createdAt: string; by: 'person' | 'agent';
  title: string; body: string; agentId?: string; sentAt?: string;
}

interface DraftOperations {
  addProblemReport(r: ExpectedDraft): void;
  listProblemReports(ownerId: string): ExpectedDraft[];
  getProblemReport(ownerId: string, id: string): ExpectedDraft | undefined;
  updateProblemReport(ownerId: string, id: string, patch: { title?: string; body?: string; sentAt?: string | null }): boolean;
  deleteProblemReport(ownerId: string, id: string): boolean;
}

/** The shared Store reads a report's facts and its masking make, each written out here. */
interface SharedOperations {
  listAllActiveAgents(): Agent[];
  listAgents(ownerId: string): Agent[];
  getAgent(id: string): Agent | undefined;
  listMemberships(agentId: string): Array<{
    userId: string; role: string; displayName?: string; channelUserId?: string; status: string; joinedAt?: string; webChat: boolean;
  }>;
  listChannelsForAgent(agentId: string): Channel[];
  listAgentEnv(agentId: string): AgentEnvVar[];
  getAIProfile(id: string): AIProfile | undefined;
  listHosts(ownerId: string): Host[];
  getHost(id: string): Host | undefined;
  listLocalAccounts(): LocalAccount[];
  listEvents(agentIds: string[], limit?: number, opts?: { withoutOps?: boolean; eventLike?: readonly string[] }): Array<{
    agentId: string; at: string; event: string; detail?: Record<string, unknown>;
  }>;
}

/** A store type as one flat object, its drafts flattened too, so an intersection compares by its members. */
type Flat<T> = { [K in keyof T]: K extends 'problemReports' ? { [M in keyof T[K]]: T[K][M] } : T[K] };
type Shape<T> = { [K in keyof T]: T[K] };

/** What only an account's delete asks of it (OWNER_CLEANUP, src/store/ownerCleanup.ts, HB-1742): never the service's, and not on Store. */
interface AccountDeleteOperations {
  forgetOwnerReports(ownerId: string): number;
}

it("the draft store holds exactly its five operations and the account delete's one, and Store delegates the five with the same signatures", () => {
  expectTypeOf<keyof ProblemReportStore>().toEqualTypeOf<keyof DraftOperations | keyof AccountDeleteOperations>();
  expectTypeOf<Pick<ProblemReportStore, keyof DraftOperations>>().toEqualTypeOf<DraftOperations>();
  expectTypeOf<Pick<ProblemReportStore, keyof AccountDeleteOperations>>().toEqualTypeOf<AccountDeleteOperations>();
  expectTypeOf<'forgetOwnerReports' extends keyof Store ? true : false>().toEqualTypeOf<false>();
  expectTypeOf<Pick<Store, keyof DraftOperations>>().toEqualTypeOf<DraftOperations>();
  expectTypeOf<Store['problemReports']>().toEqualTypeOf<ProblemReportStore>();
  // The shared reads stay on Store.
  expectTypeOf<Pick<Store, keyof SharedOperations>>().toEqualTypeOf<SharedOperations>();
});

it('the Report a problem service reaches only the draft operations and the shared reads its facts and masking make', () => {
  type Deps = Parameters<typeof createProblemReports>[0];
  expectTypeOf<Flat<ReportsServiceStore>>().toEqualTypeOf<Flat<{ problemReports: DraftOperations } & SharedOperations>>();
  expectTypeOf<Deps['store']>().toEqualTypeOf<ReportsServiceStore>();
  expectTypeOf<Shape<Omit<Deps, 'store'>>>().toEqualTypeOf<{
    secrets: SecretStore;
    providerFor: (hostId: string) => RuntimeProvider;
    appDir: string;
    version: string;
    reportDoctor?: () => Promise<ReportFacts['doctor'] | undefined>;
    addressHosts: () => string[];
  }>();
});

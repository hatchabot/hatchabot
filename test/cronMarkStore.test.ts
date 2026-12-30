import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, expectTypeOf, it, onTestFinished, vi } from 'vitest';
import type { ChannelKindForFiles } from '../src/domain/filesLimit.js';
import type { Agent, Channel, ChannelKind, Host } from '../src/domain/types.js';
import type { Trace } from '../src/orchestrator/coordination/trace.js';
import { cronStoreReadShell, cronTargetFor, type CronTargetStore } from '../src/orchestrator/schedules/crons.js';
import { createSchedules, type SchedulesDeps } from '../src/orchestrator/schedules/schedules.js';
import { createTaskSweeps, type SweepsStore } from '../src/orchestrator/schedules/sweeps.js';
import { createScheduledTasks, type TasksStore } from '../src/orchestrator/schedules/tasks.js';
import { applyPendingSchedules, retryPendingSchedules, retryPendingSchedulesWhenUp, type TemplateTasksStore } from '../src/orchestrator/schedules/templateTasks.js';
import { createCronTriggers, type TriggersStore } from '../src/orchestrator/schedules/triggers.js';
import { syncModelReviewCron, type ModelReviewStore } from '../src/orchestrator/usage/modelReview.js';
import type { OpsPush } from '../src/ops/push.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import type { RuntimeProvider } from '../src/providers/provider.js';
import type { CronMarkStore } from '../src/store/cronMarkStore.js';
import { Store } from '../src/store/store.js';
import type { AppShutdown } from '../src/util/appShutdown.js';
import { provisionRunning } from './helpers/provisionRunning.js';

/**
 * What Hatchabot keeps of an agent's scheduled tasks beside the tasks
 * themselves (src/orchestrator/schedules/): the tasks made quiet until the
 * owner can be reached (`cron_quieted`), and the tasks told on the owner's
 * phone when they run, with the run last told (`cron_notes`). Held across two
 * connections to one database, as two processes would open it, and across a
 * restart: a pass settles only the quiet marks it started from, so one made
 * meanwhile stays; its settle is one transaction; a note is checked again
 * after the send is prepared, so one turned off, turned on again or told by
 * another pass meanwhile is not sent, and its claim on the run is one
 * statement, so a run marked between a read and a write is not told twice;
 * a run is marked seen only forward; turning a note on that is on keeps when
 * it was turned on and the run it last told; a note is forgotten for a task
 * gone from a read only if it was on before that read began; a run is marked
 * told before its note goes, so a restart while it goes tells nothing twice;
 * and an aborted outer transaction leaves no mark written. (A task marked quiet before it is made quiet, kept by a
 * restart in between: test/schedulesService.test.ts, HB-1086.) Each service
 * of the schedules, and the model review, reaches only the mark operations
 * and the shared reads its type test names. Made-up data only.
 */
const OWNER = 'user-household';

/** Two stores over one database file, as two processes would open it, with the household's agent (in no chat app) on the first. */
async function twoStores() {
  const dir = mkdtempSync(join(tmpdir(), 'hb-cron-marks-'));
  const path = join(dir, 'store.sqlite');
  const provider = new MockProvider();
  const first = new Store(new Database(path));
  first.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'This machine', settings: {}, createdAt: 'now' });
  first.insertAIProfile({
    id: 'p1', ownerId: OWNER, name: 'Anthropic API (household)', vendor: 'anthropic', kind: 'api_key',
    model: 'claude-sonnet-5', secretRef: 'ai/p1', createdAt: 'now',
  });
  const { runtimeRef } = await provisionRunning(provider, { agentId: 'meals', slug: 'meal-planner', workspace: { files: {}, configPatch: {} }, env: {} } as never);
  first.insertAgent({
    id: 'meals', ownerId: OWNER, name: 'Meal Planner', slug: 'meal-planner', state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1',
    runtimeRef, persona: '', sharedMemory: true, webOnly: true, createdAt: 'now', updatedAt: 'now',
  });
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
  return { first, second, provider, restart };
}

/**
 * The schedules service over one store, as the routes build it, with no
 * timers. Its notes go to `told`; `preparing` runs as a note is prepared,
 * before it is checked again (a bot token's lookup, say); with `sendHangs`
 * the send never comes back (the process stops while it is under way);
 * `lookingUp` runs each time it looks up the agent's runtime, which a pass
 * does before each step to see the agent is still where it read it.
 */
function schedulesOver(store: Store, provider: MockProvider) {
  const w = {
    told: [] as string[],
    preparing: undefined as (() => unknown) | undefined,
    lookingUp: undefined as (() => void) | undefined,
    sendHangs: false,
    /** A send is under way that never came back. */
    hung: false,
  };
  const deps: SchedulesDeps = {
    store,
    providerFor: () => { w.lookingUp?.(); return provider; },
    trace: () => () => {},
    agentGone: (id) => { const s = store.getAgent(id)?.state; return !s || s === 'DELETED' || s === 'DELETING'; },
    oweRebuild: () => 'owed',
    noteReach: () => true,
    taskNotePush: {
      waiting: async (_ownerId, headline, _detail, opts) => {
        await w.preparing?.();
        if (opts?.beforeSend && !opts.beforeSend()) return false;
        if (w.sendHangs) { w.hung = true; return new Promise<boolean>(() => {}); }
        w.told.push(headline);
        return true;
      },
    },
    appUrl: () => 'https://hatch.example.test',
    applyFilesCap: async () => ({ applied: 0 }),
    finishDeferredAdopts: async () => {},
    warn: () => {},
    sweepsOn: false,
  };
  return Object.assign(w, { schedules: createSchedules(deps) });
}

/** A task bound to the agent's console conversation that ran at `lastRunAtMs`: nothing to re-point. */
const ranAt = (lastRunAtMs: number) => ({
  id: 'j1', name: 'Weekly menu', enabled: true, sessionTarget: 'current', sessionKey: 'agent:meal-planner:main',
  delivery: { mode: 'announce' }, payload: { kind: 'agentTurn', message: 'Plan the dinners.' }, updatedAtMs: 1000,
  state: { lastRunAtMs, lastRunStatus: 'ok' },
});
/** What the quick pass reads of the agent's task store. */
const taskStore = (provider: MockProvider, jobs: unknown[]) =>
  provider.shellAnswers.set('readCronStore', { code: 0, stderr: '', stdout: JSON.stringify({ jobs }) });
/** The note for that task's run (a run long ago says when it ran). */
const TOLD = expect.stringMatching(/^"Weekly menu" from Meal Planner has run/);
/** Whether the agent's tasks were listed (`cron list`): a pass has read where they stand. */
const listed = (provider: MockProvider) => provider.execLog.some((a) => a[0] === 'cron' && a[1] === 'list');

/** Both tables as one connection sees them. */
const rows = (store: Store) => ({
  quieted: store.rawDb().prepare('SELECT * FROM cron_quieted ORDER BY agent_id, job_id').all(),
  notes: store.rawDb().prepare('SELECT * FROM cron_notes ORDER BY agent_id, job_id').all(),
});

/** Run `other` just as `first` runs its first statement whose SQL contains `marker` (with `when`, the first whose values pass it). */
function interleave(first: Store, marker: string, other: () => void, when: (values: unknown[]) => boolean = () => true) {
  const db = first.rawDb();
  const prepare = db.prepare.bind(db);
  let ran = 0;
  const hook = vi.spyOn(db, 'prepare').mockImplementation((sql) => {
    const statement = prepare(sql);
    if (sql.includes(marker)) {
      const run = statement.run.bind(statement);
      vi.spyOn(statement, 'run').mockImplementation((...args) => {
        if (!ran && when(args)) {
          ran++;
          other();
        }
        return run(...args);
      });
    }
    return statement;
  });
  onTestFinished(() => hook.mockRestore());
  return () => ran;
}

/** Run `other` while the quick pass's read of the agent's task store is out (MockProvider logs a call before it answers). */
function whileReading(provider: MockProvider, other: () => void) {
  const log = provider.execLog;
  const push = log.push.bind(log);
  let ran = 0;
  vi.spyOn(log, 'push').mockImplementation((...calls) => {
    if (!ran && calls.some((c) => c[0] === 'sh' && c[1] === cronStoreReadShell('meal-planner'))) {
      ran++;
      other();
    }
    return push(...calls);
  });
  return () => ran;
}

it('a pass settles only the quiet marks it started from: one another connection made while it ran stays (regression audit, 2026-10-22)', async () => {
  const { first, second, provider } = await twoStores();
  // j1 was made quiet, and its task has since been deleted: the pass settles it.
  first.addQuietedCron('meals', 'j1', '2026-11-02T08:00:00.000Z');
  const w = schedulesOver(first, provider);
  // Once the pass has read the agent's tasks, the other process makes a task it just added quiet.
  let made = false;
  w.lookingUp = () => {
    if (made || !listed(provider)) return;
    made = true;
    second.addQuietedCron('meals', 'j3', '2026-11-02T09:00:00.000Z');
  };
  await w.schedules.sweeps.retargetCronSweep();
  expect(made).toBe(true);
  // j1 is settled; j3 waits for the next pass.
  expect(second.quietedCrons('meals')).toEqual(['j3']);
});

it("a pass's settle is one transaction: one that fails at its last write leaves the quiet marks as they were", async () => {
  const { first, second } = await twoStores();
  first.addQuietedCron('meals', 'j1', '2026-11-02T08:00:00.000Z');
  first.addQuietedCron('meals', 'j2', '2026-11-02T08:00:00.000Z');
  const before = rows(second);
  // j1 settled, j2 still quiet, and j3 and j4 made quiet as the pass ran. Its
  // last mark (j4) fails, so another of its writes comes first in any order.
  const wrote = interleave(first, 'INSERT OR IGNORE INTO cron_quieted', () => { throw new Error('SQLITE_FULL: database or disk is full'); }, (values) => values.includes('j4'));
  expect(() => first.setQuietedCrons('meals', ['j2', 'j3', 'j4'], '2026-11-02T09:00:00.000Z', ['j1', 'j2'])).toThrow('SQLITE_FULL');
  expect(wrote()).toBe(1);
  expect(rows(second)).toEqual(before);
  // j1 is still there, and j4 (and j3) are not.
  expect(second.quietedCrons('meals')).toEqual(['j1', 'j2']);
});

it.each([
  ['turned off', (s: Store) => s.setCronNote('meals', 'j1', false, 0), []],
  // On again from before the run (a clock behind): only the setting's own time tells it from the one read.
  ['turned off and on again', (s: Store) => { s.setCronNote('meals', 'j1', false, 0); s.setCronNote('meals', 'j1', true, 4000); }, [{ jobId: 'j1', sinceMs: 4000 }]],
] as const)('a note %s on another connection while it is prepared is not sent, nor its run marked told', async (_what, change, after) => {
  const { first, second, provider } = await twoStores();
  first.setCronNote('meals', 'j1', true, 0);
  taskStore(provider, [ranAt(5000)]);
  const w = schedulesOver(first, provider);
  w.preparing = () => change(second);
  await w.schedules.sweeps.quickCronRetarget();
  expect(w.told).toEqual([]);
  expect(second.cronNotes('meals')).toEqual(after);
});

it("a run another connection's pass told while this one prepared its note is told once", async () => {
  const { first, second, provider } = await twoStores();
  first.setCronNote('meals', 'j1', true, 0);
  taskStore(provider, [ranAt(5000)]);
  const here = schedulesOver(first, provider);
  const there = schedulesOver(second, provider);
  here.preparing = () => there.schedules.sweeps.quickCronRetarget();
  await here.schedules.sweeps.quickCronRetarget();
  expect(there.told).toEqual([TOLD]);
  expect(here.told).toEqual([]);
  expect(second.cronNotes('meals')).toEqual([{ jobId: 'j1', sinceMs: 0, seenRunMs: 5000 }]);
});

it('turning on a note another connection turned on keeps when it was turned on and the run it last told: that run is not told again, a later one is', async () => {
  const { first, second, provider } = await twoStores();
  const since = Date.now() - 60_000;
  second.setCronNote('meals', 'j1', true, since);
  second.markCronNoted('meals', 'j1', since + 1000);
  // An edit with "Tell me" still ticked turns it on again (tasks.ts keepNote).
  const w = schedulesOver(first, provider);
  w.schedules.tasks.setNote(first.getAgent('meals')!, 'j1', true);
  expect(second.cronNotes('meals')).toEqual([{ jobId: 'j1', sinceMs: since, seenRunMs: since + 1000 }]);
  taskStore(provider, [ranAt(since + 1000)]);
  await w.schedules.sweeps.quickCronRetarget();
  expect(w.told).toEqual([]);
  expect(second.cronNotes('meals')).toEqual([{ jobId: 'j1', sinceMs: since, seenRunMs: since + 1000 }]);
  // A run since then, before this turn on, is told.
  taskStore(provider, [ranAt(since + 2000)]);
  await w.schedules.sweeps.quickCronRetarget();
  expect(w.told).toEqual([TOLD]);
});

it("a note's claim is one statement: a run another connection marks told between this pass's read and its write is not told again", async () => {
  const { first, second, provider } = await twoStores();
  first.setCronNote('meals', 'j1', true, 0);
  taskStore(provider, [ranAt(5000)]);
  const w = schedulesOver(first, provider);
  // The other process's pass claims the run just as this one writes its claim.
  const raced = interleave(first, 'UPDATE cron_notes SET seen_run_ms', () => { second.markCronNoted('meals', 'j1', 5000); });
  await w.schedules.sweeps.quickCronRetarget();
  expect(raced()).toBe(1);
  expect(w.told).toEqual([]);
  expect(second.cronNotes('meals')).toEqual([{ jobId: 'j1', sinceMs: 0, seenRunMs: 5000 }]);
});

it('a run not to tell is marked seen only forward: a later run another connection told meanwhile stays the one last told, and is not told again', async () => {
  const { first, second, provider } = await twoStores();
  first.setCronNote('meals', 'j1', true, 0);
  const skipped = ranAt(5000);
  taskStore(provider, [{ ...skipped, state: { lastRunAtMs: 5000, lastRunStatus: 'skipped' } }]);
  const w = schedulesOver(first, provider);
  const raced = interleave(first, 'UPDATE cron_notes SET seen_run_ms', () => { second.markCronNoted('meals', 'j1', 7000); });
  await w.schedules.sweeps.quickCronRetarget();
  expect(raced()).toBe(1);
  expect(second.cronNotes('meals')).toEqual([{ jobId: 'j1', sinceMs: 0, seenRunMs: 7000 }]);
  taskStore(provider, [ranAt(7000)]);
  await w.schedules.sweeps.quickCronRetarget();
  expect(w.told).toEqual([]);
});

it("the quick pass forgets a note whose task is gone only if it was on before its read began: one turned on while the read was out stays", async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  onTestFinished(() => { vi.useRealTimers(); });
  vi.setSystemTime(new Date('2026-11-02T09:00:00.000Z'));
  const { first, second, provider } = await twoStores();
  // j9's task was deleted: its note goes. j1's task is there.
  first.setCronNote('meals', 'j1', true, 0);
  first.setCronNote('meals', 'j9', true, 0);
  taskStore(provider, [ranAt(0)]);
  // While the read is out, the owner adds j2 with "Tell me" ticked on the
  // other connection; the read, begun before, does not hold it.
  const read = whileReading(provider, () => {
    vi.setSystemTime(new Date('2026-11-02T09:00:01.000Z'));
    second.setCronNote('meals', 'j2', true, Date.now());
    vi.setSystemTime(new Date('2026-11-02T09:00:02.000Z'));
  });
  const w = schedulesOver(first, provider);
  await w.schedules.sweeps.quickCronRetarget();
  expect(read()).toBe(1);
  expect(second.cronNotes('meals').map((n) => n.jobId)).toEqual(['j1', 'j2']);
});

it('a run is marked told before its note goes: a restart while the note is under way does not tell it again', async () => {
  const { first, provider, restart } = await twoStores();
  first.setCronNote('meals', 'j1', true, 0);
  taskStore(provider, [ranAt(5000)]);
  const before = schedulesOver(first, provider);
  before.sendHangs = true;
  const cutOff = before.schedules.sweeps.quickCronRetarget();
  await vi.waitFor(() => expect(before.hung).toBe(true));
  // The process stops with the send under way; the next start opens the file again.
  const restarted = restart();
  expect(restarted.cronNotes('meals')).toEqual([{ jobId: 'j1', sinceMs: 0, seenRunMs: 5000 }]);
  const after = schedulesOver(restarted, provider);
  await after.schedules.sweeps.quickCronRetarget();
  expect(after.told).toEqual([]);
  // A run after the restart is told.
  taskStore(provider, [ranAt(7000)]);
  await after.schedules.sweeps.quickCronRetarget();
  expect(after.told).toEqual([TOLD]);
  expect(await Promise.race([cutOff.then(() => 'ended'), Promise.resolve('still under way')])).toBe('still under way');
});

it('an aborted outer transaction leaves every quiet mark and note write unmade for the other connection', async () => {
  const { first, second } = await twoStores();
  first.addQuietedCron('meals', 'j1', '2026-11-02T08:00:00.000Z');
  first.setCronNote('meals', 'j1', true, 1000);
  const before = rows(second);
  const marks = first.cronMarks;
  expect(() => first.transact(() => {
    marks.addQuietedCron('meals', 'j2', '2026-11-02T09:00:00.000Z');
    marks.setQuietedCrons('meals', ['j3'], '2026-11-02T09:00:00.000Z', ['j1', 'j2']);
    marks.setCronNote('meals', 'j2', true, 2000);
    marks.markCronNoted('meals', 'j1', 5000);
    expect(marks.cronNotes('meals')).toEqual([{ jobId: 'j1', sinceMs: 1000, seenRunMs: 5000 }, { jobId: 'j2', sinceMs: 2000 }]);
    marks.setCronNote('meals', 'j1', false, 0);
    // Each write is there inside the transaction.
    expect(marks.quietedCrons('meals')).toEqual(['j3']);
    expect([...marks.agentsWithCronNotes()]).toEqual(['meals']);
    expect(marks.cronNotes('meals')).toEqual([{ jobId: 'j2', sinceMs: 2000 }]);
    throw new Error('the change it was part of failed');
  })).toThrow('the change it was part of failed');
  expect(rows(second)).toEqual(before);
  expect(rows(first)).toEqual(before);
});

/** The mark operations, written out here rather than taken from the store. */
interface MarkOperations {
  recordCarriedTask(agentId: string, sourceAgent: string, sourceId: string, copyId: string | undefined, fingerprint?: string): void;
  rememberAdoptFingerprint(agentId: string, jobId: string, fingerprint: string): void;
  adoptFingerprints(agentId: string): Map<string, string>;
  forgetAdoptFingerprint(agentId: string, jobId: string): void;
  quietedCrons(agentId: string): string[];
  addQuietedCron(agentId: string, jobId: string, at: string): void;
  setQuietedCrons(agentId: string, jobIds: readonly string[], at: string, from?: readonly string[]): void;
  cronNotes(agentId: string): Array<{ jobId: string; sinceMs: number; seenRunMs?: number; destination?: 'slack'; once?: string; goneAtMs?: number }>;
  agentsWithCronNotes(): Set<string>;
  setCronNote(agentId: string, jobId: string, on: boolean | 'slack', sinceMs: number): void;
  setCronNoteOnce(agentId: string, jobId: string, name: string | undefined): void;
  markCronNoteGone(agentId: string, jobId: string, atMs: number): void;
  forgetCronNote(agentId: string, jobId: string, readAtMs: number): void;
  markCronNoted(agentId: string, jobId: string, runMs: number, sinceMs?: number): boolean;
}

/** The mark operations Store delegates for its callers from before the move; one added since is the mark store's only. */
type Delegated = Exclude<keyof MarkOperations, 'forgetCronNote' | 'setCronNoteOnce' | 'markCronNoteGone' | 'rememberAdoptFingerprint' | 'adoptFingerprints' | 'forgetAdoptFingerprint'>;

/** What cronTargetFor reads: the agent's chat apps, and the owner's ids there. */
interface TargetReads {
  memberIdentities(agentId: string, userId: string): Partial<Record<ChannelKind, string>>;
  getChannelForAgent(agentId: string, kind?: ChannelKind): Channel | undefined;
  knownChannelUserId(userId: string): string | undefined;
  listChannelsForAgent(agentId: string): Channel[];
}

/** A template task parked for the agent, as the store gives it back. */
interface ParkedTask {
  name: string; message: string; cron?: string; everyMs?: number; tz?: string; announce?: boolean; why?: string; sentQuiet?: true;
  beside?: Array<{ message: string; cron?: string; everyMs?: number; tz?: string }>;
}

/** What the template tasks read and write of Store: the parked tasks and the agent. */
interface ParkedOperations {
  getPendingSchedules(id: string): ParkedTask[];
  setPendingSchedules(id: string, schedules: unknown[] | null): void;
  getAgent(id: string): Agent | undefined;
}

/** What the passes read of Store besides: the running agents, their machines and the adopts still waiting. */
interface SweepReads {
  listAllActiveAgents(): Agent[];
  getAgent(id: string): Agent | undefined;
  getHost(id: string): Host | undefined;
  listAdoptPending(): Array<{ agentId: string; path: string; at: string }>;
}

/** The permission's write: the agent, and its rebuild mark. */
interface TriggerOperations {
  getAgent(id: string): Agent | undefined;
  setRebuildOnStart(agentId: string, at: string | null): void;
}

/** The model review's record of its task (managed_crons). */
interface ManagedCronOperations {
  managedCron(agentId: string, name: string): { jobId?: string; at: string; messageHash?: string; afterCopy?: true } | undefined;
  setManagedCron(agentId: string, name: string, jobId: string | undefined, at: string, messageHash?: string): void;
  deleteManagedCron(agentId: string, name: string): void;
}

/** A store type as one flat object, its marks flattened too, so an intersection compares by its members. */
type Flat<T> = { [K in keyof T]: K extends 'cronMarks' ? { [M in keyof T[K]]: T[K][M] } : T[K] };
type Shape<T> = { [K in keyof T]: T[K] };
type Marks<K extends keyof MarkOperations> = { cronMarks: Pick<MarkOperations, K> };

it('the mark store holds its task marks and legacy fingerprints, and Store delegates its existing operations with the same signatures', () => {
  expectTypeOf<keyof CronMarkStore>().toEqualTypeOf<keyof MarkOperations>();
  expectTypeOf<Pick<CronMarkStore, keyof MarkOperations>>().toEqualTypeOf<MarkOperations>();
  expectTypeOf<Pick<Store, Delegated>>().toEqualTypeOf<Pick<MarkOperations, Delegated>>();
  expectTypeOf<'forgetCronNote' extends keyof Store ? true : false>().toEqualTypeOf<false>();
  expectTypeOf<Store['cronMarks']>().toEqualTypeOf<CronMarkStore>();
  // The shared reads stay on Store.
  expectTypeOf<Pick<Store, keyof TargetReads>>().toEqualTypeOf<TargetReads>();
  expectTypeOf<Pick<Store, keyof ParkedOperations>>().toEqualTypeOf<ParkedOperations>();
  expectTypeOf<Pick<Store, keyof SweepReads>>().toEqualTypeOf<SweepReads>();
  expectTypeOf<Pick<Store, keyof TriggerOperations>>().toEqualTypeOf<TriggerOperations>();
  expectTypeOf<Pick<Store, keyof ManagedCronOperations>>().toEqualTypeOf<ManagedCronOperations>();
});

it('each schedules service, the template tasks and the model review reach only the mark operations and the shared reads they need', () => {
  // Where a task's results go.
  expectTypeOf<Parameters<typeof cronTargetFor>[0]>().toEqualTypeOf<CronTargetStore>();
  expectTypeOf<Shape<CronTargetStore>>().toEqualTypeOf<Shape<TargetReads>>();

  // The passes: every mark operation but turning a note on or off.
  type Sweeps = Parameters<typeof createTaskSweeps>[0];
  expectTypeOf<Flat<SweepsStore>>().toEqualTypeOf<Flat<{ cronMarks: Omit<MarkOperations, 'setCronNote' | 'recordCarriedTask'> } & SweepReads & TargetReads>>();
  expectTypeOf<Sweeps['store']>().toEqualTypeOf<SweepsStore>();
  expectTypeOf<Shape<Omit<Sweeps, 'store'>>>().toEqualTypeOf<{
    shutdown?: AppShutdown;
    providerFor: (hostId: string) => RuntimeProvider;
    trace: Trace;
    taskNotePush: Pick<OpsPush, 'waiting'>;
    appUrl: () => string | undefined;
    applyFilesCap: (a: Agent, kind: ChannelKindForFiles) => Promise<{ applied: number }>;
    finishDeferredAdopts: () => Promise<void>;
    warn: (detail: Record<string, unknown>, msg: string) => void;
    sweepsOn: boolean;
  }>();

  // The template tasks: the quiet mark of a task added quiet.
  expectTypeOf<Flat<TemplateTasksStore>>().toEqualTypeOf<Flat<Marks<'addQuietedCron'> & ParkedOperations & TargetReads>>();
  type TemplateDeps = { store: TemplateTasksStore; provider: RuntimeProvider };
  expectTypeOf<Parameters<typeof applyPendingSchedules>[0]>().toEqualTypeOf<TemplateDeps>();
  expectTypeOf<Parameters<typeof retryPendingSchedules>[0]>().toEqualTypeOf<TemplateDeps>();
  expectTypeOf<Parameters<typeof retryPendingSchedulesWhenUp>[0]>().toEqualTypeOf<TemplateDeps & { stop?: AbortSignal }>();

  // The tasks: a task's note and quiet mark, whether the agent has a TZ of its own, and the template tasks still waiting.
  type Tasks = Parameters<typeof createScheduledTasks>[0];
  expectTypeOf<Flat<TasksStore>>().toEqualTypeOf<Flat<Marks<'cronNotes' | 'setCronNote' | 'setCronNoteOnce' | 'addQuietedCron' | 'forgetAdoptFingerprint'> & Pick<Store, 'listAgentEnv'> & ParkedOperations & TargetReads>>();
  expectTypeOf<Tasks['store']>().toEqualTypeOf<TasksStore>();
  expectTypeOf<Shape<Omit<Tasks, 'store'>>>().toEqualTypeOf<{
    providerFor: (hostId: string) => RuntimeProvider;
    trace: Trace;
    noteReach: (ownerId: string, kind?: 'telegram' | 'slack') => boolean;
  }>();

  // The permission to run event-triggered tasks: no mark at all.
  type Triggers = Parameters<typeof createCronTriggers>[0];
  expectTypeOf<Shape<TriggersStore>>().toEqualTypeOf<Shape<TriggerOperations>>();
  expectTypeOf<Triggers['store']>().toEqualTypeOf<TriggersStore>();
  expectTypeOf<Shape<Omit<Triggers, 'store'>>>().toEqualTypeOf<{
    providerFor: (hostId: string) => RuntimeProvider;
    trace: Trace;
    agentGone: (id: string) => boolean;
    oweRebuild: (agentId: string) => string;
  }>();

  // The service the routes build is the three together (the agent read once).
  expectTypeOf<Flat<SchedulesDeps['store']>>()
    .toEqualTypeOf<Flat<{ cronMarks: Omit<MarkOperations, 'recordCarriedTask'> } & SweepReads & TargetReads & Pick<Store, 'listAgentEnv'> & Omit<ParkedOperations, 'getAgent'> & Omit<TriggerOperations, 'getAgent'>>>();

  // The model review: the quiet mark of its task made quiet.
  type Review = Parameters<typeof syncModelReviewCron>[0];
  expectTypeOf<Flat<ModelReviewStore>>().toEqualTypeOf<Flat<Marks<'addQuietedCron'> & ManagedCronOperations & TargetReads>>();
  expectTypeOf<Shape<Review>>().toEqualTypeOf<{
    store: ModelReviewStore;
    provider: RuntimeProvider;
    log?: (event: string, detail: Record<string, unknown>) => void;
  }>();
});

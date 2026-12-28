import { answerCommand } from './helpers/answerCommand.js';
import { provisionRunning } from './helpers/provisionRunning.js';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store/store.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { AgentBusyError, clearBusy, markBusy } from '../src/orchestrator/coordination/busy.js';
import { CRON_QUICK_CHECK_MS, CUT_OFF_LOOK_MS, CronSystemOwnedError, cronStoreReadShell } from '../src/orchestrator/schedules/crons.js';
import { NAME_TAKEN_WHY } from '../src/orchestrator/schedules/templateTasks.js';
import { createSchedules, type Schedules, type SchedulesDeps } from '../src/orchestrator/schedules/schedules.js';
import type { Agent } from '../src/domain/types.js';

/**
 * The schedules service (HB-0808), driven as the routes and the timers drive
 * it but with no HTTP server: a task added, edited, switched, run now and
 * deleted; the passes that re-point a task and tell the owner of a run; the
 * permission to run event-triggered tasks; and the passes' timers. A real
 * store on an in-memory database and the mock runtime, whose answers stand
 * in for the agent's gateway. The agent and its tasks are made up.
 */
const OWNER = 'user-owner';

interface World {
  store: Store;
  provider: MockProvider;
  schedules: Schedules;
  agent: Agent;
  traced: string[];
  events: Array<{ event: string; detail: unknown }>;
  owed: string[];
  told: Array<{ ownerId: string; headline: string; tail?: string }>;
  adoptsFinished: number;
  /** Answer the gateway's `<command> …` with this (`cutOff`: it timed out, as an exec that never answered does). */
  answer(command: string, stdout: string, code?: number, cutOff?: boolean): void;
  /** `answer` for `cron <verb>`. */
  cron(verb: string, stdout: string, code?: number, cutOff?: boolean): void;
  /** What a read of the agent's task store finds (readCronStore). */
  taskStore(jobs: Array<Record<string, unknown>>): void;
  /** What the service was built with (a restart builds another from them). */
  deps: SchedulesDeps;
}

/** `file`: the store on a database file (a restart opens it again), not in memory. */
async function world(opts: { state?: Agent['state']; sweepsOn?: boolean; openclaw?: string; file?: string } = {}): Promise<World> {
  const store = new Store(new Database(opts.file ?? ':memory:'));
  const provider = new MockProvider();
  store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
  store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' });
  const { runtimeRef } = await provider.provision({ agentId: 'a1', slug: 'kitchen', workspace: { files: {}, configPatch: {} }, env: {} } as never);
  if ((opts.state ?? 'RUNNING') === 'RUNNING') await provider.start(runtimeRef);
  if (opts.openclaw) provider.infoOverride.set(runtimeRef, { openclawVersion: opts.openclaw });
  store.insertAgent({
    id: 'a1', ownerId: OWNER, name: 'Kitchen', slug: 'kitchen', state: opts.state ?? 'RUNNING', aiProfileId: 'p1', hostId: 'h1',
    runtimeRef, persona: '', sharedMemory: true, webOnly: true, createdAt: 'now', updatedAt: 'now',
  } as never);
  const w = { store, provider, traced: [], events: [], owed: [], told: [], adoptsFinished: 0 } as unknown as World;
  const deps: SchedulesDeps = {
    store,
    providerFor: () => provider,
    trace: () => (event, detail) => { w.traced.push(event); w.events.push({ event, detail }); },
    agentGone: (id) => { const s = store.getAgent(id)?.state; return !s || s === 'DELETED' || s === 'DELETING'; },
    oweRebuild: (agentId) => { w.owed.push(agentId); const at = new Date().toISOString(); store.setRebuildOnStart(agentId, at); return at; },
    noteReach: (ownerId) => ownerId === OWNER,
    taskNotePush: {
      waiting: async (ownerId, headline, _detail, o) => {
        if (o?.beforeSend && !o.beforeSend()) return false;
        w.told.push({ ownerId, headline, tail: o?.tail });
        return true;
      },
    },
    appUrl: () => 'https://box.example.org',
    applyFilesCap: async () => ({ applied: 0 }),
    finishDeferredAdopts: async () => { w.adoptsFinished++; },
    warn: () => {},
    sweepsOn: opts.sweepsOn ?? false,
  };
  w.deps = deps;
  w.schedules = createSchedules(deps);
  w.agent = store.getAgent('a1')!;
  w.answer = (command, stdout, code, cutOff) => answerCommand(provider, command, stdout, code, cutOff);
  w.cron = (verb, stdout, code, cutOff) => w.answer(`cron ${verb}`, stdout, code, cutOff);
  w.taskStore = (jobs) => provider.shellAnswers.set('readCronStore', { code: 0, stderr: '', stdout: JSON.stringify({ jobs }) });
  return w;
}

const LIST = JSON.stringify({
  jobs: [
    { id: 'job-1', name: 'Morning scan', enabled: true, agentId: 'kitchen', schedule: { kind: 'cron', expr: '0 9 * * 1-5', tz: 'UTC' }, payload: { kind: 'agentTurn', message: 'Do the scan' } },
    { id: 'job-2', name: 'Hourly shell', enabled: false, schedule: { kind: 'every', every_ms: 3600000 }, payload: { kind: 'command', command: 'echo hi' } },
  ],
});
const cli = (w: World, verb: string) => w.provider.execLog.filter((a) => a[0] === 'cron' && a[1] === verb);

afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

describe('a task added', () => {
  it('is added under the agent, quiet until the owner can be reached, and told on the phone when asked', async () => {
    const w = await world();
    w.cron('add', '{"id":"menu-1"}');
    const out = await w.schedules.tasks.add(w.agent, { name: 'Weekly menu', message: 'Plan the dinners', everyMinutes: 1.5, notify: true });
    expect(out).toEqual({ id: 'menu-1', noted: true });
    expect(cli(w, 'add')[0]).toEqual(expect.arrayContaining(['--agent', 'kitchen', '--name', 'Weekly menu', '--message', 'Plan the dinners', '--every', '90s']));
    // This OpenClaw cannot post to a conversation, so the task is quiet and remembered for the repair pass.
    expect(w.store.quietedCrons('a1')).toEqual(['menu-1']);
    expect(w.store.cronNotes('a1').map((n) => n.jobId)).toEqual(['menu-1']);
    expect(w.traced).toContain('cron.created');
  });

  it('says what the gateway said when it refuses, and stores nothing', async () => {
    const w = await world();
    w.cron('add', 'gateway restarting', 1);
    expect(await w.schedules.tasks.add(w.agent, { name: 'Weekly menu', message: 'Plan', cron: '0 9 * * 1', notify: true }))
      .toEqual({ refused: 'failed', error: 'gateway restarting' });
    expect(w.store.cronNotes('a1')).toEqual([]);
    expect(w.traced).not.toContain('cron.created');
  });

  /** A quiet "Weekly menu" for Mondays at 9, as the Tasks add below makes it. */
  const menu = { id: 'menu-1', name: 'Weekly menu', enabled: true, schedule: { kind: 'cron', expr: '0 9 * * 1' }, delivery: { mode: 'none' }, payload: { kind: 'agentTurn', message: 'Plan the dinners' } };
  const addMenu = (w: World, announce?: boolean) => w.schedules.tasks.add(w.agent, { name: 'Weekly menu', message: 'Plan the dinners', cron: '0 9 * * 1', announce });
  /** A Telegram agent whose owner has not written to it yet: no one to post to, so a task is made quiet. */
  const inTelegram = (w: World) => w.store.insertChannel({ id: 'c1', agentId: 'a1', kind: 'telegram', accountId: 'kitchenbot', secretRef: 'channel/a1/bot-token', deepLink: 'https://t.me/kitchenbot', createdAt: 'now' });
  const ownerWrites = (w: World) => w.store.insertMembership({ id: 'm-owner', agentId: 'a1', userId: OWNER, role: 'owner', status: 'active', channelUserId: '4242' });
  const storeReads = (w: World) => w.provider.execLog.filter((a) => a[0] === 'sh' && a[1] === cronStoreReadShell('kitchen'));

  it('sent quiet with no one to post to yet and cut off: looked for at once in the task store under a short limit, only it marked, and pointed at the owner by the next pass once they write (HB-1660)', async () => {
    vi.stubEnv('HATCHABOT_TIMEZONE', 'America/Toronto');
    const w = await world();
    inTelegram(w);
    w.cron('add', 'docker exec timed out', 124, true);
    // It was sent with the agents' zone, and the store holds it so (HB-2193).
    const schedule = { kind: 'cron', expr: '0 9 * * 1', tz: 'America/Toronto' }, sent = { ...menu, schedule };
    // Beside it, the owner's own quiet "Weekly menu"s: on Fridays, of soups, and one with no zone (or another), made before.
    const theirs = [{ ...sent, id: 'menu-fri', schedule: { ...schedule, expr: '0 9 * * 5' } }, { ...sent, id: 'menu-soup', payload: { kind: 'agentTurn', message: 'Plan the soups' } },
      { ...menu, id: 'menu-old' }, { ...sent, id: 'menu-paris', schedule: { ...schedule, tz: 'Europe/Paris' } }];
    w.taskStore([sent, ...theirs]);
    const shell = vi.spyOn(w.provider, 'execShell');
    expect(await addMenu(w)).toEqual({ refused: 'failed', error: 'docker exec timed out' });
    expect(cli(w, 'add')[0]).toEqual(expect.arrayContaining(['--no-deliver', '--tz', 'America/Toronto']));
    // One read of the store, under its own short limit; no second `cron list` under the exec's.
    expect(shell.mock.calls.filter((c) => c[1] === cronStoreReadShell('kitchen')).map((c) => c[2])).toEqual([{ timeoutMs: CUT_OFF_LOOK_MS }]);
    expect(cli(w, 'list')).toEqual([]);
    expect(w.store.quietedCrons('a1')).toEqual(['menu-1']);
    ownerWrites(w);
    w.cron('list', JSON.stringify({ jobs: [sent, ...theirs] }));
    w.provider.execLog.length = 0;
    await w.schedules.sweeps.retargetCronSweep();
    expect(cli(w, 'edit').map((a) => a.slice(2))).toEqual([['menu-1', '--announce', '--best-effort-deliver', '--channel', 'telegram', '--to', '4242']]);
    expect(w.store.quietedCrons('a1')).toEqual([]);
  });

  it('not looked for after a refusal, a quiet one asked for, or one sent announcing (the owner reachable): a quiet twin in the store stays unmarked (HB-1660)', async () => {
    const w = await world();
    inTelegram(w);
    w.taskStore([menu]);
    w.cron('add', 'gateway restarting', 1);
    await addMenu(w);
    w.cron('add', 'docker exec timed out', 124, true);
    await addMenu(w, false);
    ownerWrites(w);
    await addMenu(w);
    expect(cli(w, 'add').at(-1)).toContain('--announce');
    expect(storeReads(w)).toEqual([]);
    expect(w.store.quietedCrons('a1')).toEqual([]);
  });

  /** "Morning brief", a template's task, and the task its add makes, quiet. */
  const brief = { name: 'Morning brief', message: 'Post the brief.', cron: '0 7 * * *' };
  const briefTask = { id: 'brief-1', name: 'Morning brief', enabled: true, schedule: { kind: 'cron', expr: '0 7 * * *' }, delivery: { mode: 'none' }, payload: { kind: 'agentTurn', message: 'Post the brief.' } };
  const CUT_WHY = 'the agent refused it: exec failed';

  it("a template's task sent quiet and cut off is parked so, and marked when its retry finds it there (HB-1660)", async () => {
    const w = await world();
    inTelegram(w);
    w.store.setPendingSchedules('a1', [brief]);
    w.cron('add', 'docker exec timed out', 124, true);
    await w.schedules.tasks.retryWaiting(w.agent);
    expect(w.store.getPendingSchedules('a1')).toEqual([{ ...brief, why: CUT_WHY, sentQuiet: true }]);
    w.cron('list', JSON.stringify({ jobs: [briefTask] }));
    expect((await w.schedules.tasks.retryWaiting(w.agent)).waiting).toEqual([]);
    expect(w.store.quietedCrons('a1')).toEqual(['brief-1']);
  });

  it("a template's task found quiet is not marked unless its add was sent quiet: one sent announcing and silenced by the owner, one an older release parked, or one settled by the owner's own quiet task (HB-1660)", async () => {
    const w = await world();
    inTelegram(w);
    ownerWrites(w);
    // Sent announcing (the owner can be reached), and cut off: parked with no such mark.
    w.store.setPendingSchedules('a1', [brief]);
    w.cron('add', 'docker exec timed out', 124, true);
    await w.schedules.tasks.retryWaiting(w.agent);
    expect(w.store.getPendingSchedules('a1')).toEqual([{ ...brief, why: CUT_WHY }]);
    // It landed; the owner asked the agent to stop posting it, so it is quiet.
    w.cron('list', JSON.stringify({ jobs: [briefTask] }));
    expect((await w.schedules.tasks.retryWaiting(w.agent)).waiting).toEqual([]);
    // Parked by an older release, which kept no such mark.
    w.store.setPendingSchedules('a1', [{ ...brief, why: CUT_WHY }]);
    expect((await w.schedules.tasks.retryWaiting(w.agent)).waiting).toEqual([]);
    expect(w.store.quietedCrons('a1')).toEqual([]);
    // Sent quiet, but did not land: the owner's own task of its name is there
    // instead, and the mark goes. The owner settles it by giving theirs the
    // template's message, kept quiet: not marked.
    w.store.setPendingSchedules('a1', [{ ...brief, why: CUT_WHY, sentQuiet: true }]);
    w.cron('list', JSON.stringify({ jobs: [{ ...briefTask, id: 'theirs', payload: { kind: 'agentTurn', message: 'Something else' } }] }));
    await w.schedules.tasks.retryWaiting(w.agent);
    expect(w.store.getPendingSchedules('a1')).toEqual([{ ...brief, why: NAME_TAKEN_WHY }]);
    w.cron('list', JSON.stringify({ jobs: [{ ...briefTask, id: 'theirs' }] }));
    expect((await w.schedules.tasks.retryWaiting(w.agent)).waiting).toEqual([]);
    expect(w.store.quietedCrons('a1')).toEqual([]);
  });

  it('is refused while something else holds the agent', async () => {
    const w = await world();
    markBusy('a1');
    await expect(w.schedules.tasks.add(w.agent, { name: 'x', message: 'y', cron: '0 9 * * 1' })).rejects.toBeInstanceOf(AgentBusyError);
    expect(cli(w, 'add')).toEqual([]);
  });
});

describe('a task edited', () => {
  it('patches only what changed, then switches it, and keeps its note once that took', async () => {
    const w = await world();
    w.cron('list', LIST);
    const out = await w.schedules.tasks.edit(w.agent, 'job-1', { name: 'Evening scan' }, false, true);
    expect(out).toEqual({ ok: true, edited: true, enabled: false });
    expect(cli(w, 'edit').map((a) => a.slice(2))).toEqual([['job-1', '--name', 'Evening scan']]);
    expect(cli(w, 'disable').map((a) => a[2])).toEqual(['job-1']);
    expect(w.store.cronNotes('a1').map((n) => n.jobId)).toEqual(['job-1']);
  });

  it('refuses a task that is gone, OpenClaw\'s own, or a shell command, in their words, and leaves the note alone', async () => {
    const w = await world();
    w.cron('list', LIST);
    expect(await w.schedules.tasks.edit(w.agent, 'job-9', { name: 'x' }, undefined, true)).toEqual({ refused: 'not-found', error: 'That task no longer exists.' });
    expect(await w.schedules.tasks.edit(w.agent, 'job-2', { name: 'x' }, undefined, true)).toEqual({ refused: 'conflict', error: 'Shell-command tasks are edited by asking the agent.' });
    w.cron('list', JSON.stringify({ jobs: [{ id: 'sys', name: 'Skill review', enabled: true, declarationKey: 'openclaw.skill-review', payload: { kind: 'agentTurn', message: 'Review' } }] }));
    expect(await w.schedules.tasks.edit(w.agent, 'sys', { name: 'x' }, undefined, true)).toEqual({ refused: 'conflict', error: new CronSystemOwnedError().userMessage });
    expect(cli(w, 'edit')).toEqual([]);
    expect(w.store.cronNotes('a1')).toEqual([]);
  });

  it('an edit that took keeps its note when the switch after it fails', async () => {
    const w = await world();
    w.cron('list', LIST);
    w.cron('enable', 'no such job', 1);
    expect(await w.schedules.tasks.edit(w.agent, 'job-1', { message: 'Scan twice' }, true, true))
      .toEqual({ refused: 'failed', error: 'The task was changed, but couldn\'t be enabled — try that again.' });
    expect(w.store.cronNotes('a1').map((n) => n.jobId)).toEqual(['job-1']);
  });

  it('a move that ends while the tasks are read is seen before the write, and nothing goes to the old runtime (HB-0906)', async () => {
    const w = await world();
    w.cron('list', LIST);
    // Every exec, with the runtime it went to; the list read waits for the test.
    const real = w.provider.exec.bind(w.provider);
    const sent: Array<{ ref: string; verb: string }> = [];
    let answerList!: () => void;
    const listHeld = new Promise<void>((r) => { answerList = r; });
    w.provider.exec = async (ref, argv, opts) => {
      sent.push({ ref, verb: `${argv[0]} ${argv[1]}` });
      if (argv[0] === 'cron' && argv[1] === 'list') await listHeld;
      return real(ref, argv, opts);
    };
    const old = w.agent.runtimeRef!;
    const editing = w.schedules.tasks.edit(w.agent, 'job-1', { name: 'Evening scan' }, false, true);
    await vi.waitFor(() => expect(sent.map((s) => s.verb)).toEqual(['cron list']));
    // A move to another machine runs, holding the agent, and finishes meanwhile.
    w.store.insertHost({ id: 'h2', ownerId: OWNER, kind: 'cloud', provider: 'mock', name: 'runner', settings: {}, createdAt: 'now' });
    markBusy('a1');
    const { runtimeRef: moved } = await provisionRunning(w.provider, { agentId: 'a1-on-h2', slug: 'kitchen', workspace: { files: {}, configPatch: {} }, env: {} } as never);
    w.store.setAgentHost('a1', 'h2');
    w.store.setAgentRuntimeRef('a1', moved);
    clearBusy('a1');
    answerList();
    expect(await editing).toEqual({ refused: 'conflict', error: 'The agent was moved to another machine or replaced from a copy while its tasks were being read, so nothing was changed. Open its tasks again and make the change once more.' });
    expect(sent).toEqual([{ ref: old, verb: 'cron list' }]);
    expect(w.store.cronNotes('a1')).toEqual([]);
    expect(w.traced).not.toContain('cron.edited');
    // Read again from the agent as it is now, the edit goes to the runtime it has.
    const edited = await w.schedules.tasks.edit(w.store.getAgent('a1')!, 'job-1', { name: 'Evening scan' }, false, true);
    expect(edited).toEqual({ ok: true, edited: true, enabled: false });
    expect(sent.slice(1).map((s) => `${s.ref} ${s.verb}`)).toEqual([`${moved} cron list`, `${moved} cron edit`, `${moved} cron disable`]);
  });
});

describe('a task switched, run now and deleted', () => {
  it('each says whether OpenClaw did it; a switch keeps the note, a delete forgets it', async () => {
    const w = await world();
    expect(await w.schedules.tasks.setEnabled(w.agent, 'job-1', true, true)).toBe(true);
    expect(w.store.cronNotes('a1').map((n) => n.jobId)).toEqual(['job-1']);
    expect(await w.schedules.tasks.runNow(w.agent, 'job-1')).toBe(true);
    expect(cli(w, 'run').map((a) => a[2])).toEqual(['job-1']);
    w.cron('run', 'unknown job', 1);
    expect(await w.schedules.tasks.runNow(w.agent, 'job-9')).toBe(false);
    expect(await w.schedules.tasks.remove(w.agent, 'job-1')).toBe(true);
    expect(w.store.cronNotes('a1')).toEqual([]);
    w.cron('disable', 'unknown job', 1);
    expect(await w.schedules.tasks.setEnabled(w.agent, 'job-9', false, true)).toBe(false);
    expect(w.store.cronNotes('a1')).toEqual([]);
  });

  it('the list holds the tasks, those still waiting, the noted ones and whether a note can reach the owner', async () => {
    const w = await world();
    w.cron('list', LIST);
    w.store.setPendingSchedules('a1', [{ name: 'Weekly menu', message: 'Plan', cron: '0 9 * * 1', why: 'the gateway was busy' }]);
    w.schedules.tasks.setNote(w.agent, 'job-1', true);
    const list = await w.schedules.tasks.list(w.agent);
    expect(list.crons.map((c) => c.id)).toEqual(['job-1', 'job-2']);
    expect(list.waiting).toEqual([{ name: 'Weekly menu', message: 'Plan', cron: '0 9 * * 1', everyMs: undefined, tz: undefined, why: 'the gateway was busy' }]);
    expect(list.notes).toEqual(['job-1']);
    expect(list.noteReach).toBe(true);
  });
});

describe('the passes', () => {
  const madeInChat = { id: 'j1', name: 'Market summary', enabled: true, sessionTarget: 'isolated', delivery: { mode: 'announce' }, payload: { kind: 'agentTurn', message: 'Summarise.' }, updatedAtMs: 1000 };

  it('one quick pass at a time: one asked while a pass runs does nothing; the next after it runs (HB-1622)', async () => {
    const w = await world({ openclaw: '2026.9.8' });
    let open!: () => void;
    const held = new Promise<void>((r) => { open = r; });
    const schedules = createSchedules({ ...w.deps, finishDeferredAdopts: async () => { w.adoptsFinished++; await held; } });
    const first = schedules.sweeps.quickCronRetarget();
    expect(w.adoptsFinished).toBe(1);
    await schedules.sweeps.quickCronRetarget();
    expect(w.adoptsFinished).toBe(1);
    open();
    await first;
    await schedules.sweeps.quickCronRetarget();
    expect(w.adoptsFinished).toBe(2);
  });

  it('the quick pass gives waiting adopts their turn, re-points a task made in chat once, and not again until it changes', async () => {
    const w = await world({ openclaw: '2026.9.8' });
    w.taskStore([madeInChat]);
    w.cron('list', JSON.stringify({ jobs: [madeInChat] }));
    await w.schedules.sweeps.quickCronRetarget();
    expect(w.adoptsFinished).toBe(1);
    expect(cli(w, 'edit').map((a) => a.slice(2))).toEqual([['j1', '--session', 'current', '--session-key', 'agent:kitchen:main', '--announce', '--best-effort-deliver']]);
    expect(w.traced).toContain('cron.retargeted');
    w.provider.execLog.length = 0;
    await w.schedules.sweeps.quickCronRetarget();
    expect(cli(w, 'edit')).toEqual([]);
    w.taskStore([{ ...madeInChat, updatedAtMs: 2000 }]);
    await w.schedules.sweeps.quickCronRetarget();
    expect(cli(w, 'edit')).toHaveLength(1);
  });

  it('the quick pass tells a finished run of a noted task once, with a link, and never the result', async () => {
    const w = await world();
    w.store.setCronNote('a1', 'j1', true, 0);
    const ran = { id: 'j1', name: 'Market report', enabled: true, sessionTarget: 'current', sessionKey: 'agent:kitchen:main', delivery: { mode: 'announce' }, payload: { kind: 'agentTurn', message: 'Write it.' }, updatedAtMs: 1, state: { lastRunAtMs: 5000, lastRunStatus: 'ok' } };
    w.taskStore([ran]);
    await w.schedules.sweeps.quickCronRetarget();
    expect(w.told).toHaveLength(1);
    expect(w.told[0]!.ownerId).toBe(OWNER);
    expect(`${w.told[0]!.headline} ${w.told[0]!.tail}`).toContain('Market report');
    expect(w.told[0]!.tail).toContain('https://box.example.org/#console=kitchen');
    expect(w.store.cronNotes('a1')[0]!.seenRunMs).toBe(5000);
    await w.schedules.sweeps.quickCronRetarget();
    expect(w.told).toHaveLength(1);
    expect(w.traced.filter((e) => e === 'cron.noted')).toHaveLength(1);
  });

  it.each([{ read: '', was: null }, { read: 'Pacific/Honolulu', was: 'Pacific/Honolulu' }])(
    'the full pass sets UTC when the prior timezone was $was and leaves a busy agent alone', async ({ read, was }) => {
      vi.stubEnv('HATCHABOT_TIMEZONE', 'UTC');
      const w = await world();
      w.provider.shellAnswers.set('readTimezone', { code: 0, stdout: read, stderr: '' });
      await w.schedules.sweeps.retargetCronSweep();
      expect(w.provider.execLog).toContainEqual(['config', 'set', 'agents.defaults.userTimezone', 'UTC']);
      expect(w.traced).toContain('timezone.set');
      expect(w.events).toContainEqual({ event: 'timezone.set', detail: { ok: true, was, now: 'UTC' } });
      expect(w.adoptsFinished).toBe(0);
      w.provider.execLog.length = 0;
      markBusy('a1');
      await w.schedules.sweeps.retargetCronSweep();
      expect(w.provider.execLog).toEqual([]);
    },
  );

  it('a task made quiet as the owner first writes is remembered, and pointed at them by the next pass, after a restart too (HB-1086)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-schedules-'));
    const file = join(dir, 'store.sqlite');
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const w = await world({ file });
    // A Telegram agent whose owner has not written to it yet: no one to post to.
    w.store.insertChannel({ id: 'c1', agentId: 'a1', kind: 'telegram', accountId: 'kitchenbot', secretRef: 'channel/a1/bot-token', deepLink: 'https://t.me/kitchenbot', createdAt: 'now' });
    const brief = { id: 'j1', name: 'Morning brief', enabled: true, delivery: { mode: 'announce', channel: 'last' }, payload: { kind: 'agentTurn', message: 'Brief me.' } };
    w.cron('list', JSON.stringify({ jobs: [brief] }));
    // What a restart while the quiet write is under way leaves: the file as
    // another connection reads it the moment `cron edit j1 --no-deliver` is
    // sent (MockProvider logs a call before it answers).
    const atTheWrite: unknown[] = [];
    const log = w.provider.execLog;
    const push = log.push.bind(log);
    vi.spyOn(log, 'push').mockImplementation((...calls) => {
      if (calls.some((argv) => argv.join(' ') === 'cron edit j1 --no-deliver')) {
        const other = new Database(file);
        try { atTheWrite.push(other.prepare(`SELECT job_id FROM cron_quieted WHERE agent_id = 'a1'`).all()); } finally { other.close(); }
      }
      return push(...calls);
    });
    // The owner's first message lands just as the quiet write is done, before
    // the pass settles: the pass is cut off there (where results go changed),
    // as a restart would cut it off.
    let written = false;
    const pass = createSchedules({ ...w.deps, providerFor: () => {
      if (!written && cli(w, 'edit').length) {
        written = true;
        w.store.insertMembership({ id: 'm-owner', agentId: 'a1', userId: OWNER, role: 'owner', status: 'active', channelUserId: '4242' });
      }
      return w.provider;
    } });
    await pass.sweeps.retargetCronSweep();
    expect(written).toBe(true);
    expect(cli(w, 'edit').map((a) => a.slice(2))).toEqual([['j1', '--no-deliver']]);
    // Marked before it was made quiet: a restart during that write leaves it remembered.
    expect(atTheWrite).toEqual([[{ job_id: 'j1' }]]);
    expect(w.store.quietedCrons('a1')).toEqual(['j1']);
    // Hatchabot restarts: the file opened again, and a new service over it. The next pass points it at the owner.
    w.store.rawDb().close();
    const store = new Store(new Database(file));
    onTestFinished(() => { store.rawDb().close(); });
    const next = createSchedules({ ...w.deps, store });
    w.cron('list', JSON.stringify({ jobs: [{ ...brief, delivery: { mode: 'none' } }] }));
    w.provider.execLog.length = 0;
    await next.sweeps.retargetCronSweep();
    expect(cli(w, 'edit').map((a) => a.slice(2))).toEqual([['j1', '--announce', '--best-effort-deliver', '--channel', 'telegram', '--to', '4242']]);
    expect(store.quietedCrons('a1')).toEqual([]);
  });

  it('a store that fails is not the end of either pass', async () => {
    const w = await world();
    (w.store as unknown as Record<string, unknown>).listAllActiveAgents = () => { throw new Error('SQLITE_FULL: database or disk is full'); };
    await expect(w.schedules.sweeps.retargetCronSweep()).resolves.toBeUndefined();
    await expect(w.schedules.sweeps.quickCronRetarget()).resolves.toBeUndefined();
    await expect(w.schedules.sweeps.quickCronRetarget()).resolves.toBeUndefined();
  });

  it('their timers: none in tests; with sweepsOn, the full pass after three minutes and daily, the quick one every CRON_QUICK_CHECK_MS, and stop() ends them', async () => {
    vi.useFakeTimers();
    const off = await world();
    expect(vi.getTimerCount()).toBe(0);
    off.schedules.stop();
    const w = await world({ sweepsOn: true });
    expect(vi.getTimerCount()).toBe(3);
    const reads = vi.spyOn(w.store, 'listAllActiveAgents');
    // The full pass, three minutes in (the quick one is longer: it gives the adopts their turn first).
    expect(CRON_QUICK_CHECK_MS).toBeGreaterThan(3 * 60_000);
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(reads).toHaveBeenCalledTimes(1);
    expect(w.adoptsFinished).toBe(0);
    await vi.advanceTimersByTimeAsync(CRON_QUICK_CHECK_MS - 3 * 60_000);
    expect(w.adoptsFinished).toBe(1);
    // The full pass again a day after the start; the quick one many times by then.
    await vi.advanceTimersByTimeAsync(24 * 3_600_000 - CRON_QUICK_CHECK_MS);
    expect(w.adoptsFinished).toBe(24 * 3_600_000 / CRON_QUICK_CHECK_MS);
    expect(reads).toHaveBeenCalledTimes(2 + 24 * 3_600_000 / CRON_QUICK_CHECK_MS);
    w.schedules.stop();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('the permission to run event-triggered tasks', () => {
  it('written to a running agent, live: nothing to say, and only the caller\'s own rebuild mark cleared', async () => {
    const w = await world();
    w.store.setAgentCronTriggers('a1', true);
    w.store.setRebuildOnStart('a1', 'mark-1');
    expect(await w.schedules.triggers.applyCronTriggers('a1', 'mark-1')).toBeUndefined();
    expect(w.provider.execLog).toContainEqual(['config', 'set', 'cron.triggers.enabled', 'true']);
    expect(w.store.getAgent('a1')!.rebuildOnStart ?? null).toBeNull();
    w.store.setRebuildOnStart('a1', 'someone-else');
    expect(await w.schedules.triggers.applyCronTriggers('a1', 'mark-1')).toBeUndefined();
    expect(w.store.getAgent('a1')!.rebuildOnStart).toBe('someone-else');
    expect(w.owed).toEqual([]);
  });

  it('a write that fails owes a rebuild and says so; a stopped agent gets it at its next start', async () => {
    const w = await world();
    w.answer('config set cron.triggers.enabled', 'gateway down', 1);
    expect(await w.schedules.triggers.applyCronTriggers('a1')).toMatch(/^Saved, but its running permission could not be changed\./);
    expect(w.owed).toEqual(['a1']);
    const stopped = await world({ state: 'STOPPED' });
    stopped.store.setAgentCronTriggers('a1', true);
    expect(await stopped.schedules.triggers.applyCronTriggers('a1')).toBe('Saved. Event-triggered tasks will be enabled when the agent next starts.');
    expect(stopped.provider.execLog).toEqual([]);
    expect(stopped.owed).toEqual(['a1']);
  });

  it('nothing for an agent that is gone', async () => {
    const w = await world();
    w.store.setAgentState('a1', 'DELETING');
    expect(await w.schedules.triggers.applyCronTriggers('a1')).toBeUndefined();
    expect(w.provider.execLog).toEqual([]);
    expect(w.owed).toEqual([]);
  });
});

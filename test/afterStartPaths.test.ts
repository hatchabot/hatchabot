import Database from 'better-sqlite3';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseAst } from 'vite';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { Store } from '../src/store/store.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import type { Agent } from '../src/domain/types.js';
import { lookForManagersThatAskedWithNoDoor, noteToolsListed, refreshOpsAgentTools } from '../src/orchestrator/ops/opsToolsRefresh.js';
import { AppShutdown } from '../src/util/appShutdown.js';
import { exportAgent } from '../src/orchestrator/transfer/transfer.js';
import { resumeArchive } from '../src/orchestrator/lifecycle/archive.js';
import { resumeAdoptWorkspace } from '../src/orchestrator/transfer/adopt.js';
import { createMonthlyBudgets } from '../src/orchestrator/usage/monthlyBudgets.js';
import { resumeBootOperations } from '../src/orchestrator/lifecycle/bootRecovery.js';
import { createAfterStart } from '../src/orchestrator/lifecycle/afterStart.js';
import { handleFor } from '../src/orchestrator/coordination/operations.js';
import { NO_OPS_DOOR } from '../src/ops/opsServer.js';
import { TOMBSTONE } from '../src/store/agentCleanup.js';
import { quietOperations } from './helpers/quietOperations.js';
import { MemSecrets } from './helpers/memSecrets.js';
import { as, makeWorld, seedRunningAgent } from './support/world.js';

/**
 * HB-1756, the writers of RUNNING that reconcile and the moves did not
 * cover: each hands the agent to what follows a start (the after-start's
 * startHooksFor, here a recorder) once, after RUNNING is recorded, and
 * never throws into its caller (startHooksFor never throws). A budget's
 * resume, an unarchive and a cut-off download's start already went through
 * Start (power.ts startStopped) or a setup, which run it themselves.
 */
async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'hb-after-start-'));
  const db = new Database(join(dir, 'store.db'));
  const store = new Store(db);
  onTestFinished(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  store.insertHost({ id: 'h1', ownerId: 'o', kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' } as never);
  store.insertAIProfile({ id: 'p1', ownerId: 'o', name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'm', secretRef: 'ai/p1', createdAt: 'now' } as never);
  const secrets = new MemSecrets();
  await secrets.put('ai/p1', 'made-up-key');
  const provider = new MockProvider();
  /** An agent recorded `state`, its container `container` (running unless it says). */
  const agent = async (id: string, state: 'RUNNING' | 'STOPPED', container: 'running' | 'stopped' = 'running', extra: Partial<Agent> = {}) => {
    const { runtimeRef } = await provider.provision({ agentId: id, slug: id, workspace: { files: {}, configPatch: { agentId: id, authMode: 'api-key' } }, env: {} });
    store.insertAgent({ id, ownerId: 'o', name: id, slug: id, state: 'PROVISIONING', aiProfileId: 'p1', hostId: 'h1', persona: '', sharedMemory: true,
      webOnly: true, createdAt: 'now', updatedAt: 'now', ...extra } as never);
    store.setAgentRuntimeRef(id, runtimeRef);
    store.setAgentState(id, 'RUNNING');
    if (state === 'STOPPED') store.setAgentState(id, 'STOPPED');
    if (container === 'running') await provider.start(runtimeRef);
    return runtimeRef;
  };
  /** What follows a start, recorded with the agent's state when it was handed on. */
  const handed: Array<[string, string | undefined]> = [];
  const afterStart = (agentId: string): void => { handed.push([agentId, store.getAgent(agentId)?.state]); };
  const operation = (id: string, agentId: string, kind: import('../src/domain/types.js').OpKind, params: Record<string, unknown>) =>
    store.insertOperation({ id, agentId, kind, status: 'interrupted', params, step: null, bootId: 'previous-boot', requestedAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' });
  return { store, secrets, provider, agent, handed, afterStart, operation };
}
type World = Awaited<ReturnType<typeof world>>;

/** The boot's pass with its other steps stubbed, on the world's store: what follows a start goes to the world's recorder. */
function bootPass(w: World, opts: { marked?: string[]; settle?: () => Promise<string[]>; owed?: (a: Agent) => boolean; restarting?: (id: string) => boolean;
  afterStart?: ReturnType<typeof createAfterStart>; settledFor?: (id: string) => Promise<void>;
  holdRecovery?: () => Promise<void>; restarted?: (id: string) => Promise<boolean>; runWaitingAppWhenUp?: (a: Agent) => Promise<void>; runPendingApp?: (id: string) => Promise<void> } = {}) {
  const did: string[] = [];
  /** The agents the pass holds (holdForPass), each let go by its own let-go or at its resume, as the after-start's last check does. */
  const held = new Set<string>();
  const run = resumeBootOperations({
    store: w.store,
    bootUpWait: { tries: 1, everyMs: 0, sleep: async () => {}, stopped: () => false },
    logError: (_detail, message) => { did.push(`error: ${message}`); },
    settleOwnerStarts: opts.settle ?? (async () => []),
    recordCutOffPauses: () => {}, resumePendingJoins: () => {}, resumeContacts: () => {},
    startOperations: () => ({ all: Promise.resolve(), settledFor: opts.settledFor ?? (async () => {}) }),
    resumeSettings: async () => {}, resumeKnockDoors: () => {}, handoversCutOff: () => {},
    afterStart: opts.afterStart ?? {
      owedAfterStart: opts.owed ?? (() => false),
      resumeOwedStart: async (a) => { did.push(`owed ${a.id}`); held.delete(a.id); w.afterStart(a.id); return opts.holdRecovery?.(); },
      resumeMarkedStart: async (a) => { did.push(`all ${a.id}`); held.delete(a.id); w.afterStart(a.id); return opts.holdRecovery?.(); },
      holdForPass: (ids) => { for (const id of ids) held.add(id); return () => { for (const id of ids) held.delete(id); }; },
      runWaitingAppWhenUp: opts.runWaitingAppWhenUp ?? (async (a) => { did.push(`waiting app once up ${a.id}`); }),
    },
    resumeDocs: async () => {}, resumeAnsweredSteps: async () => {},
    runPendingApp: opts.runPendingApp ?? (async (id) => { did.push(`waiting app ${id}`); }),
  }, opts.marked, opts.restarting, opts.restarted);
  return { did, run, held };
}

/**
 * The late look over the world's manager, its container started at
 * 07:59:30 and its door opened at 08:00 (HB-1721), its gateway's last ask at
 * `listed`: what it logged, once it has.
 */
async function lateLook(w: World, listed: string): Promise<string[]> {
  const ref = await w.agent('manager', 'RUNNING', 'running', { ops: true });
  w.provider.infoOverride.set(ref, { startedAt: '2026-12-11T07:59:30.000Z' });
  noteToolsListed(w.store, 'manager', new Date(listed));
  const shutdown = new AppShutdown(() => {});
  onTestFinished(() => shutdown.stop());
  const logged: string[] = [];
  const info = vi.spyOn(w.provider, 'info');
  lookForManagersThatAskedWithNoDoor({ store: w.store, providerFor: () => w.provider, toolsKey: 'new-tools', busy: () => false,
    activity: async () => ({ read: true }), shutdown, log: (_level, _detail, event) => { logged.push(event); }, afterStart: w.afterStart },
  '2026-12-11T08:00:00.000Z');
  // It asks Docker when the container started, then leaves it or restarts it, said once it is restarted.
  await vi.waitFor(() => { if (!info.mock.calls.length) throw new Error('the look has not asked Docker yet'); });
  await new Promise((done) => setTimeout(done, 20));
  if (w.store.agentHold('manager', 'ops-tools-listed')?.startsWith('restarted ')) {
    await vi.waitFor(() => { if (!logged.length) throw new Error('the restart has not been said yet'); });
  }
  return logged;
}

/** Each path, run on its own world: the agent it should hand on. */
const PATHS: Array<[string, (w: World) => Promise<string>]> = [
  ['the ops-tools refresh, restarting the manager for a new tool list', async (w) => {
    await w.agent('manager', 'RUNNING', 'running', { ops: true });
    w.store.setAppliedAppVersion('manager', 'old-tools');
    expect(await refreshOpsAgentTools(w.store, () => w.provider, 'manager', 'new-tools', { afterStart: w.afterStart })).toBe(true);
    return 'manager';
  }],
  ["the late look, restarting a manager Docker started before the door that has not asked for its tools since (lookForManagersThatAskedWithNoDoor)", async (w) => {
    await lateLook(w, '2026-12-11T07:00:00.000Z');
    return 'manager';
  }],
  ['a download whose copy failed, starting the agent again (exportAgent)', async (w) => {
    await w.agent('kitchen', 'RUNNING');
    w.provider.exportState = async () => { throw new Error('made-up copy failure'); };
    await expect(exportAgent({ store: w.store, secrets: w.secrets, provider: w.provider, channel: { kind: 'telegram' } as never, opsDoor: NO_OPS_DOOR,
      afterStart: w.afterStart }, 'kitchen')).rejects.toThrow('made-up copy failure');
    return 'kitchen';
  }],
  ['an archive a restart cut off before its bot went, undone (resumeArchive)', async (w) => {
    // The archive had stopped its container; its record still says running, as an archive leaves it.
    await w.agent('garden', 'RUNNING', 'stopped');
    w.operation('archive-cut-off', 'garden', 'archive', { wasRunning: true, accountId: null });
    await resumeArchive({ store: w.store, operations: quietOperations(w.store), secrets: w.secrets, provider: w.provider,
      channel: { pool: { list: () => [] }, release: async () => {} } as never, log: () => {}, afterStart: w.afterStart }, 'archive-cut-off');
    expect(w.store.getOperation('archive-cut-off')?.status).toBe('rolled_back');
    return 'garden';
  }],
  ['an adopt a restart cut off before its stop, its container still running and its record stopped (resumeAdoptWorkspace)', async (w) => {
    await w.agent('study', 'STOPPED', 'running');
    w.operation('adopt-cut-off', 'study', 'adopt-workspace', { from: '/srv/made-up-workspace', wasRunning: true });
    await resumeAdoptWorkspace({ store: w.store, operations: quietOperations(w.store), provider: w.provider, afterStart: w.afterStart }, 'adopt-cut-off');
    return 'study';
  }],
  ["an owner's Start a restart cut off that a budget pass finds took (runBudgets)", async (w) => {
    const ref = await w.agent('porch', 'STOPPED', 'running');
    w.store.setAgentHold('porch', 'owner-start', JSON.stringify({ at: new Date().toISOString(), ref, host: 'h1' }));
    const budgets = createMonthlyBudgets({ store: w.store, providerFor: () => w.provider, trace: () => () => {}, inFlight: () => false,
      tell: async () => true, chatReaches: () => false, secretOf: async () => '', startStopped: async () => ({ ok: true }),
      applyModelToRuntime: async () => 'live', subscriptionRuntimeProblem: async () => undefined, pausedReplyEveryMs: 0, warn: () => {},
      afterStart: w.afterStart });
    onTestFinished(() => budgets.stop());
    await budgets.runPass({ record: false });
    expect(w.store.agentHold('porch', 'owner-start')).toBeUndefined();
    return 'porch';
  }],
  ['the start\'s reconcile, before the boot\'s pass (resumeBootOperations, marked)', async (w) => {
    // Marked running by the boot reconcile; it owes nothing on its record.
    await w.agent('attic', 'RUNNING');
    await bootPass(w, { marked: ['attic'] }).run;
    return 'attic';
  }],
  ["an owner's Start a restart cut off that the boot's settle finds took (resumeBootOperations)", async (w) => {
    await w.agent('hall', 'STOPPED', 'running');
    await bootPass(w, { settle: async () => { w.store.setAgentState('hall', 'RUNNING'); return ['hall']; } }).run;
    return 'hall';
  }],
];

describe('every writer of RUNNING hands its agent to what follows a start, once (HB-1756)', () => {
  it.each(PATHS)('%s', async (_name, path) => {
    const w = await world();
    const id = await path(w);
    expect(w.handed).toEqual([[id, 'RUNNING']]);
  });

  it('each path runs what follows a start once, and none for an agent it did not start', async () => {
    const counts: Record<string, number> = {};
    for (const [name, path] of PATHS) {
      const w = await world();
      const id = await path(w);
      counts[name] = w.handed.filter(([a]) => a === id).length;
      expect(w.handed.filter(([a]) => a !== id)).toEqual([]);
    }
    expect(counts).toEqual(Object.fromEntries(PATHS.map(([name]) => [name, 1])));
  });
});

describe('the paths hand on nothing when they start nothing', () => {
  it('the ops-tools refresh of a manager that has this tool list', async () => {
    const w = await world();
    await w.agent('manager', 'RUNNING', 'running', { ops: true });
    w.store.setAppliedAppVersion('manager', 'new-tools');
    expect(await refreshOpsAgentTools(w.store, () => w.provider, 'manager', 'new-tools', { afterStart: w.afterStart })).toBe(false);
    expect(w.handed).toEqual([]);
  });

  it('the late look at a manager that asked for its tools after its container started', async () => {
    const w = await world();
    expect(await lateLook(w, '2026-12-11T07:59:45.000Z')).toEqual([]);
    expect(w.handed).toEqual([]);
  });

  it('a download whose copy failed on an agent that was stopped', async () => {
    const w = await world();
    await w.agent('kitchen', 'STOPPED', 'stopped');
    w.provider.exportState = async () => { throw new Error('made-up copy failure'); };
    await expect(exportAgent({ store: w.store, secrets: w.secrets, provider: w.provider, channel: { kind: 'telegram' } as never, opsDoor: NO_OPS_DOOR,
      afterStart: w.afterStart }, 'kitchen')).rejects.toThrow('made-up copy failure');
    expect(w.store.getAgent('kitchen')?.state).toBe('STOPPED');
    expect(w.handed).toEqual([]);
  });

  it('an archive undone for an agent that was not running', async () => {
    const w = await world();
    await w.agent('garden', 'STOPPED', 'stopped');
    w.operation('archive-cut-off', 'garden', 'archive', { wasRunning: false, accountId: null });
    await resumeArchive({ store: w.store, operations: quietOperations(w.store), secrets: w.secrets, provider: w.provider,
      channel: { pool: { list: () => [] }, release: async () => {} } as never, log: () => {}, afterStart: w.afterStart }, 'archive-cut-off');
    expect(w.handed).toEqual([]);
  });

  it("a budget pass whose owner's Start found the runtime stopped", async () => {
    const w = await world();
    const ref = await w.agent('porch', 'STOPPED', 'stopped');
    w.store.setAgentHold('porch', 'owner-start', JSON.stringify({ at: new Date().toISOString(), ref, host: 'h1' }));
    const budgets = createMonthlyBudgets({ store: w.store, providerFor: () => w.provider, trace: () => () => {}, inFlight: () => false,
      tell: async () => true, chatReaches: () => false, secretOf: async () => '', startStopped: async () => ({ ok: true }),
      applyModelToRuntime: async () => 'live', subscriptionRuntimeProblem: async () => undefined, pausedReplyEveryMs: 0, warn: () => {},
      afterStart: w.afterStart });
    onTestFinished(() => budgets.stop());
    await budgets.runPass({ record: false });
    expect(w.store.getAgent('porch')?.state).toBe('STOPPED');
    expect(w.handed).toEqual([]);
  });
});

describe("the boot's pass gives an agent marked running before it all of what follows a start, once (HB-1756)", () => {
  it('shares six recovery slots across owed, marked and skipped-restart agents (HB-1869)', async () => {
    const w = await world();
    const owed = Array.from({ length: 6 }, (_, i) => `owed-${i}`);
    const marked = Array.from({ length: 6 }, (_, i) => `marked-${i}`);
    for (const id of [...owed, ...marked, 'skipped']) await w.agent(id, 'RUNNING');

    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let active = 0, peak = 0;
    const { did, run } = bootPass(w, {
      marked, owed: () => true, restarting: id => id === 'skipped', restarted: async () => false,
      holdRecovery: async () => {
        peak = Math.max(peak, ++active);
        await held;
        active--;
      },
    });
    try {
      // Every readiness promise has resolved by the next event loop turn.
      await new Promise(resolve => setImmediate(resolve));
      expect(active).toBe(6);
    } finally {
      release();
      await run;
    }
    expect(peak).toBe(6);
    expect(did.sort()).toEqual([...owed.map(id => `owed ${id}`), ...marked.map(id => `all ${id}`), 'owed skipped'].sort());
  });

  it('starts a ready seventh agent while the first six wait for their operations (HB-1869)', async () => {
    const w = await world();
    const marked = Array.from({ length: 7 }, (_, i) => `agent-${i}`);
    for (const id of marked) await w.agent(id, 'RUNNING');
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const { did, run } = bootPass(w, { marked, settledFor: id => id === marked[6] ? Promise.resolve() : pending });
    try {
      await new Promise(resolve => setImmediate(resolve));
      expect([...did]).toEqual([`all ${marked[6]}`]);
    } finally { release(); await run; }
    expect(did.sort()).toEqual(marked.map(id => `all ${id}`));
  });

  it.each(['held snapshot restore', 'skipped manager with only an install'] as const)(
    'shares the six slots through completion of a %s (HB-1869)', async path => {
      const w = await world();
      const ready = ['attic', 'cellar', 'hall', 'pantry', 'porch', 'study'];
      const restored = path === 'held snapshot restore';
      const seventh = restored ? 'garden' : 'manager';
      for (const id of [...ready, seventh, 'kitchen']) await w.agent(id, 'RUNNING');
      // Three owed handlers and three marked handlers will be held inside Docker.
      for (const id of ready.slice(0, 3)) w.store.setRebuildHookDue(id, '2026-01-01T00:00:00Z');
      if (restored) {
        w.operation('restore', seventh, 'restore-snapshot', {});
        w.store.updateOperation('restore', { status: 'held' });
      } else {
        w.store.setAgentOps(seventh, true);
        w.store.setAppPending(seventh, { source: '/srv/made-up-app', ref: 'HEAD', values: {} });
      }

      const gate = () => {
        let open!: () => void;
        const wait = new Promise<void>(resolve => { open = resolve; });
        return { wait, open };
      };
      const gates = new Map([...ready, seventh].map(id => [id, gate()]));
      const eligible = gate(), next = gate();
      const probed = new Set<string>();
      const status = w.provider.status.bind(w.provider);
      vi.spyOn(w.provider, 'status').mockImplementation(async ref => {
        const id = ref.slice('mock://'.length);
        probed.add(id);
        if (id !== seventh || restored) await gates.get(id)?.wait;
        return status(ref);
      });
      const install = vi.fn(async () => { await gates.get(seventh)!.wait; });
      const after = createAfterStart({
        store: w.store, secrets: w.secrets as never, providerFor: () => w.provider, trace: () => () => {},
        browsersNow: async () => {}, limitsCheck: async () => {}, syncConsoleWhenUp: async () => {},
        connSyncDeps: () => ({}) as never, syncDocsHeld: async () => {}, runWaitingApp: install,
        isInFlight: () => false, stopped: new AbortController().signal, warn: () => {},
      });
      const { run } = bootPass(w, {
        afterStart: after, marked: [...(restored ? [seventh] : []), ...ready.slice(3), 'kitchen'],
        settledFor: id => id === 'kitchen' ? next.wait : Promise.resolve(),
        restarting: id => !restored && id === seventh, restarted: async () => { await eligible.wait; return false; },
      });
      try {
        await vi.waitFor(() => expect([...probed].sort()).toEqual([...ready].sort()));
        if (restored) handleFor(quietOperations(w.store), 'restore').done('Snapshot restored.');
        else eligible.open();
        await new Promise(resolve => setImmediate(resolve));
        expect(probed.has(seventh)).toBe(false);

        gates.get('attic')!.open();
        await vi.waitFor(() => expect(restored ? probed.has(seventh) : install.mock.calls.length === 1).toBe(true));
        next.open();
        await new Promise(resolve => setImmediate(resolve));
        expect(probed.has('kitchen')).toBe(false);
        gates.get(seventh)!.open();
        await vi.waitFor(() => expect(probed.has('kitchen')).toBe(true));
      } finally {
        eligible.open();
        next.open();
        for (const g of gates.values()) g.open();
        await run;
      }
    });

  it('one marked and owed too has it once, as marked; one only owed has what it owes', async () => {
    const w = await world();
    await w.agent('attic', 'RUNNING');
    await w.agent('cellar', 'RUNNING');
    const { did, run } = bootPass(w, { marked: ['attic', 'attic'], owed: () => true });
    await run;
    expect(did.filter((d) => !d.startsWith('waiting')).sort()).toEqual(['all attic', 'owed cellar']);
  });

  it("one the boot's settle marked, owed too, has it once, as marked", async () => {
    const w = await world();
    await w.agent('hall', 'STOPPED', 'running');
    const { did, run } = bootPass(w, { owed: () => true, settle: async () => { w.store.setAgentState('hall', 'RUNNING'); return ['hall']; } });
    await run;
    expect(did).toEqual(['all hall']);
  });

  it('its waiting app install is left to what follows its start, and an unmarked running agent\'s goes in from the pass', async () => {
    const w = await world();
    await w.agent('attic', 'RUNNING');
    await w.agent('cellar', 'RUNNING');
    for (const id of ['attic', 'cellar']) w.store.setAppPending(id, { source: '/srv/made-up-app', ref: 'HEAD', values: {} });
    const { did, run } = bootPass(w, { marked: ['attic'] });
    await run;
    expect(did.sort()).toEqual(['all attic', 'waiting app cellar']);
  });

  it('one the start is about to restart (a manager for its tools) is left to its restart, marked or owed, and its waiting install too', async () => {
    const w = await world();
    for (const id of ['attic', 'cellar', 'study']) await w.agent(id, 'RUNNING');
    w.store.setAppPending('study', { source: '/srv/made-up-app', ref: 'HEAD', values: {} });
    const { did, run } = bootPass(w, { marked: ['attic'], owed: () => true, restarting: (id) => id !== 'cellar' });
    await run;
    expect(did).toEqual(['owed cellar']);
  });

  // The start's refresh may not restart a manager it meant to (an operation
  // took it first, the runtime refused, a reservation held it): the pass
  // hands it on as it would have, once the start says so, which may be
  // after the pass is over; one restarted had it from its restart.
  it('one left to the restart that the restart did not restart is handed on as it would have been, once the start says so (HB-1756)', async () => {
    const w = await world();
    for (const id of ['attic', 'cellar', 'hall', 'study']) await w.agent(id, id === 'hall' ? 'STOPPED' : 'RUNNING');
    const answers = new Map<string, (restarted: boolean) => void>();
    const asked = new Map<string, Promise<boolean>>();
    for (const id of ['attic', 'cellar', 'hall', 'study']) asked.set(id, new Promise((give) => answers.set(id, give)));
    const { did, run, held } = bootPass(w, {
      marked: ['attic'], owed: (a) => a.id !== 'study', restarting: (id) => id !== 'study',
      settle: async () => { w.store.setAgentState('hall', 'RUNNING'); return ['hall']; },
      restarted: (id) => asked.get(id)!,
    });
    await run;
    // Over, and none handed on yet: each waits for its answer, held.
    expect(did).toEqual([]);
    expect([...held].sort()).toEqual(['attic', 'cellar', 'hall']);
    answers.get('attic')!(false);
    answers.get('cellar')!(false);
    answers.get('hall')!(false);
    await vi.waitFor(() => { expect(did.sort()).toEqual(['all attic', 'all hall', 'owed cellar']); });
    expect(held.size).toBe(0);
    expect(w.handed.map(([id]) => id).sort()).toEqual(['attic', 'cellar', 'hall']);
  });

  it('one left to the restart that the restart restarted is handed nothing by the pass, and let go (HB-1756)', async () => {
    const w = await world();
    for (const id of ['attic', 'cellar']) await w.agent(id, 'RUNNING');
    const { did, run, held } = bootPass(w, { marked: ['attic'], owed: () => true, restarting: () => true, restarted: async () => true });
    await run;
    await vi.waitFor(() => { expect(held.size).toBe(0); });
    expect(did).toEqual([]);
    expect(w.handed).toEqual([]);
  });

  // HB-1783 (1): one the pass would hand nothing (neither marked nor owed)
  // that waits for an app install was left to the restart, the last loop
  // skipping it: not restarted, its install waited for its next start.
  it('one left to the restart that the pass hands nothing has its waiting install run once the start says the restart did not happen, and not from the pass when it did (HB-1783 (1))', async () => {
    const w = await world();
    for (const id of ['attic', 'study']) {
      await w.agent(id, 'RUNNING');
      w.store.setAppPending(id, { source: '/srv/made-up-app', ref: 'HEAD', values: {} });
    }
    const answers = new Map<string, (restarted: boolean) => void>();
    const asked = new Map(['attic', 'study'].map((id) => [id, new Promise<boolean>((give) => answers.set(id, give))] as const));
    const { did, run } = bootPass(w, { restarting: () => true, restarted: (id) => asked.get(id)! });
    await run;
    expect(did).toEqual([]);
    answers.get('attic')!(true);
    answers.get('study')!(false);
    await vi.waitFor(() => { expect(did).toEqual(['waiting app once up study']); });
    await new Promise((done) => setTimeout(done, 20));
    expect(did).toEqual(['waiting app once up study']);
  });

  // Review 1 #3: the tools restart stopped the container and could not start
  // it again (its start refused), so `restarted` says no and the record still
  // says running. Sent to the stopped container, the install failed and was
  // marked so, and the next start's hand-off, which runs only an unfailed
  // one, left it for Try again. It now waits for the gateway as what follows
  // a start does: the container down, it is left waiting, unfailed, and goes
  // in at the next start.
  it("one left to the restart whose container that restart stopped and could not start again is never sent its install: unfailed, it goes in at the next start (HB-1783 review 1 #3)", async () => {
    const w = await world();
    const ref = await w.agent('study', 'RUNNING', 'stopped');
    w.store.setAppPending('study', { source: '/srv/made-up-app', ref: 'HEAD', values: {} });
    const stop = new AbortController();
    onTestFinished(() => stop.abort());
    const ran: string[] = [];
    const after = createAfterStart({
      store: w.store, secrets: w.secrets as never, providerFor: () => w.provider, trace: () => () => {},
      browsersNow: async () => undefined, limitsCheck: async () => undefined,
      syncConsoleWhenUp: async () => undefined, connSyncDeps: () => ({}) as never, syncDocsHeld: async () => {},
      // The apps service's: an unfailed request only (failedToo false).
      runWaitingApp: async (id) => { if (!w.store.getAppPending(id)?.error) ran.push(id); },
      upPollMs: 1, isInFlight: () => false, stopped: stop.signal, warn: () => {},
    });
    const looked = vi.spyOn(w.provider, 'status');
    // A request from before Stop tracking waits for the owner, including on Start.
    const gen = w.store.getAppPending('study')!.gen;
    const setGen = w.store.rawDb().prepare("UPDATE agent_app_pending SET gen = ? WHERE agent_id = 'study'");
    setGen.run(null);
    await after.runWaitingAppWhenUp(w.store.getAgent('study')!);
    expect(looked).not.toHaveBeenCalled();
    expect(ran).toEqual([]);
    setGen.run(gen);
    // The pass's own sweep sends the install as on a running agent: on a stopped container it fails, marked for Try again (agentApps.ts).
    const sent: string[] = [];
    const { run } = bootPass(w, {
      restarting: () => true, restarted: async () => false, runWaitingAppWhenUp: (a) => after.runWaitingAppWhenUp(a),
      runPendingApp: async (id) => { sent.push(id); w.store.setAppPendingError(id, 'Not installed: made-up failure on a stopped container.', w.store.getAppPending(id)!.gen); },
    });
    await run;
    // Its gateway looked at, or the install sent.
    await vi.waitFor(() => { expect(looked.mock.calls.filter(([r]) => r === ref).length + sent.length).toBeGreaterThan(0); });
    await new Promise((done) => setTimeout(done, 20));
    expect(sent).toEqual([]);
    expect(ran).toEqual([]);
    expect(w.store.getAppPending('study')?.error).toBeFalsy();
    // The next start: its tools restart goes through and hands it on.
    await w.provider.start(ref);
    after.startHooksFor('study');
    await vi.waitFor(() => { expect(ran).toEqual(['study']); });
    await vi.waitFor(() => expect(w.provider.secretShells.filter(s => s.includes('HB_CAPABILITY_READ'))).toHaveLength(1));
  });

  // HB-1783 (2): read stopped before the settle marked it running, a manager
  // whose tool list changed was handed on as marked, and then restarted and
  // handed on by the start's refresh. Asked again once it runs, it is left
  // to that restart, as one marked by a reconcile is.
  it.each([[true, []], [false, ['all hall']]] as const)("one the boot's settle marked running that the start then means to restart is left to that restart (restarted: %s)", async (restarted, handed) => {
    const w = await world();
    await w.agent('hall', 'STOPPED', 'running');
    // As toolsRestartOwed reads it: a running manager whose tool list changed; stopped, none owed.
    const restarting = (id: string) => id === 'hall' && w.store.getAgent(id)?.state === 'RUNNING';
    let answer!: (yes: boolean) => void;
    const { did, run, held } = bootPass(w, { restarting, restarted: () => new Promise((give) => { answer = give; }),
      settle: async () => { w.store.setAgentState('hall', 'RUNNING'); return ['hall']; } });
    await run;
    expect(did).toEqual([]);
    expect([...held]).toEqual(['hall']);
    answer(restarted);
    await vi.waitFor(() => { expect(held.size).toBe(0); });
    expect(did).toEqual(handed);
  });

  it('one marked that is no longer running when the pass reads it is handed nothing', async () => {
    const w = await world();
    await w.agent('attic', 'STOPPED', 'stopped');
    const { did, run } = bootPass(w, { marked: ['attic', 'never-made'] });
    await run;
    expect(did).toEqual([]);
  });
});

/**
 * The same paths as the routes wire them (routes.ts): what follows a start is
 * the after-start's own, seen here as its limits check for that agent alone,
 * which it asks for once per start.
 */
describe('the routes hand each of these paths to what follows a start (HB-1756)', () => {
  async function app() {
    const w = await makeWorld();
    onTestFinished(async () => { await w.routes?.stop(); await w.f.close(); });
    const id = await seedRunningAgent(w, { id: 'pantry', name: 'Pantry', slug: 'pantry' });
    const ref = w.store.getAgent(id)!.runtimeRef!;
    const limits = vi.spyOn(w.routes!.services.health, 'limitsCheck');
    const started = () => limits.mock.calls.filter(([o]) => JSON.stringify(o) === JSON.stringify({ agentIds: [id] })).length;
    const operation = (kind: import('../src/domain/types.js').OpKind, params: Record<string, unknown>) =>
      w.store.insertOperation({ id: `${kind}-cut-off`, agentId: id, kind, status: 'interrupted', params, step: null, bootId: 'previous-boot', requestedAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' });
    return { w, id, ref, started, operation };
  }
  // What follows a start asks for its limits check as it begins, before its first wait: by the time the path is over.
  const once = (started: () => number) => { expect(started()).toBe(1); };

  it('a download whose copy failed', async () => {
    const { w, id, started } = await app();
    w.provider.exportState = async () => { throw new Error('made-up copy failure'); };
    const res = await w.f.inject({ method: 'GET', url: `/v1/agents/${id}/backup`, headers: as() });
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect(w.store.getAgent(id)?.state).toBe('RUNNING');
    once(started);
  });

  it('an archive a restart cut off, undone by the boot\'s pass', async () => {
    const { w, ref, started, operation } = await app();
    await w.provider.stop(ref);
    operation('archive', { wasRunning: true, accountId: 'kitchenbot' });
    await w.routes!.resumeOperations();
    once(started);
  });

  // Its record owes what follows a start too (a template task still to add,
  // which the start the undo handed on is still adding when the archive's
  // resume is over), so the boot's pass would hand it on as well: the start
  // the undo handed on has it once (review 1 #3).
  it("an archive a restart cut off, undone by the boot's pass, of an agent its record owes what follows a start: once", async () => {
    const { w, id, ref, started, operation } = await app();
    w.store.setPendingSchedules(id, [{ name: 'Pantry count', message: 'Count the jars.', cron: '0 9 * * 1' }]);
    await w.provider.stop(ref);
    operation('archive', { wasRunning: true, accountId: 'kitchenbot' });
    await w.routes!.resumeOperations();
    expect(w.store.getOperation('archive-cut-off')?.status).toBe('rolled_back');
    once(started);
  });

  it('an adopt a restart cut off, its record put right by the boot\'s pass', async () => {
    const { w, id, started, operation } = await app();
    w.store.setAgentState(id, 'STOPPED');
    operation('adopt-workspace', { from: '/srv/made-up-workspace', wasRunning: true });
    await w.routes!.resumeOperations();
    expect(w.store.getAgent(id)?.state).toBe('RUNNING');
    once(started);
  });

  it("an owner's Start a restart cut off, found taken by a budget pass", async () => {
    const { w, id, ref, started } = await app();
    w.store.setAgentState(id, 'STOPPED');
    w.store.setAgentHold(id, 'owner-start', JSON.stringify({ at: new Date().toISOString(), ref, host: 'h1' }));
    await w.routes!.services.usage.budgets.runPass({ record: false });
    expect(w.store.getAgent(id)?.state).toBe('RUNNING');
    once(started);
  });

  it('an agent the start\'s reconcile marked running before the pass', async () => {
    const { w, id, started } = await app();
    await w.routes!.resumeOperations([id]);
    once(started);
  });
});

// What the boot's pass holds lives only as long as the pass: an entry for
// each agent it resumes, let go at that agent's last check, and none for an
// agent handed on outside it (HB-1756 review 2 #5). It grew by every agent
// ever handed on, for the life of the process.
describe("what follows a start: the boot's pass holds only its own agents, each until its last check", () => {
  it('none is left once the pass is over: one handed on, one owing nothing, one whose operation outlived the stop', async () => {
    const w = await world();
    for (const id of ['kitchen', 'pantry', 'larder', 'cellar']) await w.agent(id, 'RUNNING');
    w.operation('archive-held', 'cellar', 'archive', { wasRunning: true });
    const stop = new AbortController();
    const limits: string[] = [];
    const after = createAfterStart({
      store: w.store, secrets: w.secrets as never, providerFor: () => w.provider, trace: () => () => {},
      browsersNow: async () => undefined, limitsCheck: async ({ agentIds }) => { limits.push(...agentIds); },
      syncConsoleWhenUp: async () => undefined, connSyncDeps: () => ({}) as never, syncDocsHeld: async () => {},
      runWaitingApp: async () => {}, isInFlight: () => false, stopped: stop.signal, warn: () => {},
    });
    const was = (id: string) => w.store.getAgent(id)!;
    after.holdForPass(['kitchen', 'larder', 'cellar']);
    expect(after.heldForPass()).toBe(3);
    // Handed on outside the pass: nothing is noted for it.
    after.startHooksFor('pantry');
    expect(after.heldForPass()).toBe(3);
    // Handed on while the pass holds it: the pass leaves it, and lets it go.
    after.startHooksFor('kitchen');
    await after.resumeMarkedStart(was('kitchen'));
    expect(limits.filter((id) => id === 'kitchen')).toEqual(['kitchen']);
    // Owing nothing at its check: let go.
    await after.resumeOwedStart(was('larder'));
    expect(after.heldForPass()).toBe(1);
    // Its operation still active: held until its operation's end is checked, here cut short by the stop.
    await after.resumeMarkedStart(was('cellar'));
    expect(after.heldForPass()).toBe(1);
    stop.abort();
    await vi.waitFor(() => { expect(after.heldForPass()).toBe(0); });
  });

  // HB-1783 (3): a later forced tools restart (the door opened only after a
  // wait) is a container start of its own, and hands the manager on; the
  // pass's check of a manager it holds came whenever its operations were
  // settled, so it could hand on the container that restart was stopping.
  // It waits the restart out: restarted, the restart's hand-off is the one
  // (noted, the pass leaves it); refused, the pass hands on the container
  // still running, once.
  it.each([['restarted', true], ['refused by the runtime', false]] as const)("the pass's check of a manager under a tools restart waits the restart out, and it is handed on once (%s) (HB-1783 (3))", async (_how, restarts) => {
    const w = await world();
    await w.agent('manager', 'RUNNING', 'running', { ops: true });
    const stop = new AbortController();
    onTestFinished(() => stop.abort());
    const limits: string[] = [];
    const after = createAfterStart({
      store: w.store, secrets: w.secrets as never, providerFor: () => w.provider, trace: () => () => {},
      browsersNow: async () => undefined, limitsCheck: async ({ agentIds }) => { limits.push(...agentIds); },
      syncConsoleWhenUp: async () => undefined, connSyncDeps: () => ({}) as never, syncDocsHeld: async () => {},
      runWaitingApp: async () => {}, isInFlight: () => false, stopped: stop.signal, warn: () => {},
    });
    // The forced restart: its stop held until the test lets it go, and then done or refused.
    let letStop!: () => void;
    const stopping = new Promise<void>((done) => { letStop = done; });
    let stopAsked!: () => void;
    const asked = new Promise<void>((done) => { stopAsked = done; });
    const realStop = w.provider.stop.bind(w.provider);
    vi.spyOn(w.provider, 'stop').mockImplementation(async (ref) => {
      stopAsked();
      await stopping;
      if (!restarts) throw new Error('made-up refusal to stop');
      return realStop(ref);
    });
    after.holdForPass(['manager']);
    const restart = refreshOpsAgentTools(w.store, () => w.provider, 'manager', 'any-tools', { force: true, afterStart: (id) => after.startHooksFor(id) });
    await asked;
    // The pass's check comes while the container is being restarted.
    const check = after.resumeMarkedStart(w.store.getAgent('manager')!);
    await new Promise((done) => setTimeout(done, 20));
    expect(limits).toEqual([]);
    letStop();
    if (restarts) expect(await restart).toBe(true);
    else await expect(restart).rejects.toThrow('made-up refusal to stop');
    await check;
    await vi.waitFor(() => { expect(after.heldForPass()).toBe(0); });
    await new Promise((done) => setTimeout(done, 20));
    expect(limits).toEqual(['manager']);
  });

  // The late look's restart hands the manager on a few turns after it lets
  // it go (through the shutdown's run and a then): the pass's check, freed
  // by the same let-go, waits a turn of the event loop for it.
  it("the pass's check of a manager the late look restarts waits for the look's hand-off, and it is handed on once (HB-1783 (3))", async () => {
    const w = await world();
    const ref = await w.agent('manager', 'RUNNING', 'running', { ops: true });
    w.provider.infoOverride.set(ref, { startedAt: '2026-12-11T07:59:30.000Z' });
    noteToolsListed(w.store, 'manager', new Date('2026-12-11T07:00:00.000Z'));
    const stop = new AbortController();
    onTestFinished(() => stop.abort());
    const limits: string[] = [];
    const after = createAfterStart({
      store: w.store, secrets: w.secrets as never, providerFor: () => w.provider, trace: () => () => {},
      browsersNow: async () => undefined, limitsCheck: async ({ agentIds }) => { limits.push(...agentIds); },
      syncConsoleWhenUp: async () => undefined, connSyncDeps: () => ({}) as never, syncDocsHeld: async () => {},
      runWaitingApp: async () => {}, isInFlight: () => false, stopped: stop.signal, warn: () => {},
    });
    let letStop!: () => void;
    const stopping = new Promise<void>((done) => { letStop = done; });
    let stopAsked!: () => void;
    const asked = new Promise<void>((done) => { stopAsked = done; });
    const realStop = w.provider.stop.bind(w.provider);
    vi.spyOn(w.provider, 'stop').mockImplementation(async (r) => { stopAsked(); await stopping; return realStop(r); });
    const shutdown = new AppShutdown(() => {});
    onTestFinished(() => shutdown.stop());
    const logged: string[] = [];
    after.holdForPass(['manager']);
    lookForManagersThatAskedWithNoDoor({ store: w.store, providerFor: () => w.provider, toolsKey: 'new-tools', busy: () => false,
      activity: async () => ({ read: true }), shutdown, log: (_level, _detail, event) => { logged.push(event); }, afterStart: (id) => after.startHooksFor(id) },
    '2026-12-11T08:00:00.000Z');
    await asked;
    const check = after.resumeMarkedStart(w.store.getAgent('manager')!);
    await new Promise((done) => setTimeout(done, 20));
    expect(limits).toEqual([]);
    letStop();
    await check;
    await vi.waitFor(() => { expect(logged).toContain('ops.restarted_for_tools'); });
    await vi.waitFor(() => { expect(after.heldForPass()).toBe(0); });
    await new Promise((done) => setTimeout(done, 20));
    expect(limits).toEqual(['manager']);
  });

  // HB-1783 (2): the settle asks each runtime in turn, and the start's
  // refresh may restart a manager it marked, and hand it on, before the
  // settle has asked the rest. Asked again then, it is not owed a restart
  // any more: the pass would hand on the container the restart handed on.
  // Held across the settle, the restart's hand-off is noted, and the pass
  // leaves it; one the settle did not mark is let go.
  it("a manager the start's refresh restarts and hands on while the settle that marked it goes on has what follows a start once, from that restart (HB-1783 (2))", async () => {
    const w = await world();
    const ref = await w.agent('hall', 'STOPPED', 'running', { ops: true });
    await w.agent('porch', 'STOPPED', 'stopped');
    for (const id of ['hall', 'porch']) w.store.setAgentHold(id, 'owner-start', JSON.stringify({ at: '2026-12-11T08:00:00.000Z', ref, host: 'h1' }));
    const stop = new AbortController();
    onTestFinished(() => stop.abort());
    const limits: string[] = [];
    const after = createAfterStart({
      store: w.store, secrets: w.secrets as never, providerFor: () => w.provider, trace: () => () => {},
      browsersNow: async () => undefined, limitsCheck: async ({ agentIds }) => { limits.push(...agentIds); },
      syncConsoleWhenUp: async () => undefined, connSyncDeps: () => ({}) as never, syncDocsHeld: async () => {},
      runWaitingApp: async () => {}, isInFlight: () => false, stopped: stop.signal, warn: () => {},
    });
    let restartedByRefresh = false;
    await resumeBootOperations({
      store: w.store,
      bootUpWait: { tries: 1, everyMs: 0, sleep: async () => {}, stopped: () => false },
      logError: () => {},
      settleOwnerStarts: async () => {
        w.store.setAgentState('hall', 'RUNNING');
        // The porch's runtime is still answering when the refresh restarts the hall and hands it on.
        restartedByRefresh = true;
        after.startHooksFor('hall');
        return ['hall'];
      },
      recordCutOffPauses: () => {}, resumePendingJoins: () => {}, resumeContacts: () => {},
      startOperations: () => ({ all: Promise.resolve(), settledFor: async () => {} }),
      resumeSettings: async () => {}, resumeKnockDoors: () => {}, handoversCutOff: () => {},
      afterStart: after, resumeDocs: async () => {}, resumeAnsweredSteps: async () => {}, runPendingApp: async () => {},
    }, [], (id) => id === 'hall' && w.store.getAgent(id)?.state === 'RUNNING' && !restartedByRefresh, async () => restartedByRefresh);
    await vi.waitFor(() => { expect(after.heldForPass()).toBe(0); });
    await new Promise((done) => setTimeout(done, 20));
    expect(limits).toEqual(['hall']);
  });
});

/**
 * Every writer of RUNNING in src/ (HB-1756): a call of `setAgentState` whose
 * state is 'RUNNING' or is not a literal; an insert of an agent row
 * (`insertAgent`, `insertAgentOnSource`) whose agent's `state` is 'RUNNING'
 * or cannot be read as a literal from the call (HB-1783 (4)); and any other
 * use of those names (taken off the store, passed as a value), which the
 * scan cannot follow. Named by its file under src/ and the functions it is
 * in; a block passed to `transact` is part of the function it is in. Each is
 * listed below with the call that hands its agent to what follows a start
 * (in the function it is in, or in the one named), which must still be
 * there; or with the reason it owes none. A new writer, or one moved to
 * another function, fails until it is listed; one listed and gone fails
 * until it is taken off. The late look that restarts a manager asked before
 * its door (HB-1721) came after the paths were traced, with no hand-off:
 * this caught it. SQL that writes an agent's state other than through these
 * (STATE_SQL, below) fails too.
 */
const RUNNING_WRITERS: Array<{ at: string; sites: number } & ({ handOff: Array<{ in?: string; call: string }> } | { reason: string })> = [
  { at: 'orchestrator/backups/backupFiles.ts#restartAfterRestore', sites: 1, handOff: [{ call: 'deps.afterStart(agentId)' }] },
  { at: 'orchestrator/lifecycle/archive.ts#resumeArchive', sites: 1, handOff: [{ call: 'deps.afterStart(agent.id)' }] },
  { at: 'orchestrator/lifecycle/hibernate.ts#hibernateAgent', sites: 1,
    reason: 'a stop that failed puts back the RUNNING the sleep had just written over: its container never stopped, so nothing started' },
  { at: 'orchestrator/lifecycle/hibernate.ts#wakeAgent', sites: 1, handOff: [{ call: 'deps.afterWake(woken)' },
    { in: 'orchestrator/lifecycle/hibernation.ts#createHibernation > afterWake', call: 'deps.afterUp(a)' },
    { in: 'api/routes.ts#buildRouteServices', call: 'afterUp: (a) => clearPinsWhenUp(a)' }] },
  { at: 'orchestrator/lifecycle/power.ts#createPower > startStopped > markRunning', sites: 1,
    handOff: [{ in: 'orchestrator/lifecycle/power.ts#createPower > startStopped', call: 'clearPinsWhenUp(started)' }] },
  { at: 'orchestrator/lifecycle/operationsResume.ts#resumeBackground', sites: 1,
    reason: 'an unverified replacement leaves the already running container alone and owes a rebuild' },
  // Its other caller, an interrupted setup's or rebuild's resume (operationsResume.ts), settles a container that answers by the setup's or rebuild's own end first, so it marks none running.
  { at: 'orchestrator/lifecycle/reconcile.ts#applyReconcileRule', sites: 3,
    handOff: [{ in: 'orchestrator/lifecycle/reconcile.ts#reconcileAgents', call: 'opts.markedRunning(agent.id)' }] },
  { at: 'orchestrator/ops/opsToolsRefresh.ts#refreshOpsAgentTools', sites: 1, handOff: [{ call: 'opts.afterStart(agentId)' }] },
  { at: 'orchestrator/ops/opsToolsRefresh.ts#restartIfAskedWithNoDoor', sites: 1,
    handOff: [{ in: 'orchestrator/ops/opsToolsRefresh.ts#lookForManagersThatAskedWithNoDoor', call: 'deps.afterStart(agentId)' }] },
  { at: 'orchestrator/provisioning/rebuild.ts#markRebuilt > record', sites: 1,
    reason: "a rebuild's end, after finishRebuild in each caller (CALLED_FROM): a rebuild's own end is what follows it (finishRebuild: sources, the rebuild hook, schedules; the queue's end: its browser, its waiting install), the boot's pass leaves an agent being rebuilt to it (STARTS_IT_AT_ITS_END) and runs an interrupted one's waiting install in its last loop; one a budget called off is stopped again, RUNNING only when its stop is unconfirmed, for the next pass" },
  { at: 'orchestrator/provisioning/rebuild.ts#rebuildAgentInner', sites: 1,
    reason: "its early return, for an agent running on what it would render: it touches no container" },
  { at: 'orchestrator/provisioning/setup.ts#runProvisionStepsInner', sites: 1,
    reason: "a setup's own steps are what follows it (connections, sources, the rebuild hook, schedules), and its queue's end runs its waiting install; an unarchive is a setup" },
  { at: 'orchestrator/transfer/adopt.ts#copyIn', sites: 1, handOff: [{ call: 'deps.afterStart(agentId)' }] },
  { at: 'orchestrator/transfer/adopt.ts#startAgain', sites: 1, handOff: [{ call: 'deps.afterStart(agentId)' }] },
  { at: 'orchestrator/transfer/migrate.ts#undoSource', sites: 1, handOff: [{ call: 'deps.afterStart(agentId)' }] },
  { at: 'orchestrator/transfer/moveHost.ts#moveInner', sites: 1, handOff: [{ call: 'deps.afterStart(agentId)' }] },
  { at: 'orchestrator/transfer/moveHost.ts#completeOnTarget', sites: 1, handOff: [{ call: 'tdeps.afterStart(agentId)' }] },
  { at: 'orchestrator/transfer/moveHost.ts#putBack', sites: 1, handOff: [{ call: 'deps.afterStart(agentId)' }] },
  { at: 'orchestrator/transfer/transfer.ts#exportAgent', sites: 1, handOff: [{ call: 'deps.afterStart(agentId)' }] },
  { at: 'orchestrator/transfer/transfer.ts#importAgentInner', sites: 1, handOff: [{ call: 'opts.afterStart(agent.id)' }] },
  { at: 'orchestrator/usage/budgets.ts#settleOwnerStarts', sites: 1, handOff: [
    { in: 'orchestrator/usage/budgets.ts#runBudgets', call: 'deps.afterStart?.(id)' },
    { in: 'orchestrator/lifecycle/operationsResume.ts#resume', call: 'deps.settleOwnerStarts()' }] },
  // The store's own wrappers of the agent row's insert: the agent each is handed is read at each of its callers (HB-1783 (4), review 1 #4).
  { at: 'store/store.ts#insertAgent', sites: 1,
    reason: "the store's own call of #insertAgentRow, in a transaction: the state it inserts is its caller's, and every caller of insertAgent is read for it here" },
  { at: 'store/store.ts#insertAgentOnSource', sites: 1,
    reason: "the store's wrapper of insertAgent (a source that is there now, or refused): the state it inserts is its caller's, and every caller of either is read for it here" },
];

/**
 * Every SQL text in src/ that writes an agent's state (an UPDATE of agents
 * whose SET names `state` or is built at run time, an INSERT or REPLACE into
 * agents), by file and function, with how its writes are read here: a new
 * one fails until it is listed (HB-1783 (4)). There was no test of a raw
 * `UPDATE agents SET state = 'RUNNING'`: the scan read `setAgentState` alone.
 */
const STATE_SQL: Record<string, { sites: number; how: string }> = {
  'store/store.ts#setAgentState': { sites: 1, how: "setAgentState's own statement: every call of it is read above (RUNNING_WRITERS)" },
  'store/store.ts##insertAgentRow': { sites: 1, how: "the agent row's insert, through insertAgent and insertAgentOnSource: every call of them is read above for the state it inserts" },
  'store/agentCleanup.ts#forgetAgentRows': { sites: 2,
    how: "blanks a deleted agent's columns (TOMBSTONE's blank entries, never its state: held below), for every deleted agent or for the one being deleted" },
};

type AstNode = { type: string; start: number; end: number; [k: string]: unknown };
const FUNCTION_TYPES = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);
/** The name a function node goes by: its own, or the variable, property or method (`#name` for a private one) it is the value of. */
function functionName(n: AstNode, parent: AstNode | undefined): string | undefined {
  if (!FUNCTION_TYPES.has(n.type)) return undefined;
  const id = n.id as { name?: string } | null | undefined;
  if (id?.name) return id.name;
  const key = (parent?.type === 'VariableDeclarator' ? parent.id : ['Property', 'MethodDefinition', 'PropertyDefinition'].includes(parent?.type ?? '') ? parent!.key : undefined) as AstNode | undefined;
  return key?.type === 'Identifier' ? key.name as string : key?.type === 'PrivateIdentifier' ? `#${key.name as string}` : undefined;
}
/**
 * The writers whose hand-off is in their caller, not in their own text (an
 * `in:` above): every call of each in src/, by the function it is in. A new
 * caller fails here, as it would hand on nothing (HB-1756 review 1 #4).
 */
const CALLED_FROM: Record<string, Record<string, number>> = {
  applyReconcileRule: {
    'orchestrator/lifecycle/reconcile.ts#reconcileAgents': 2,
    // An interrupted setup's or rebuild's resume: it settles a container that answers by the setup's or rebuild's own end first (the writer's note above).
    'orchestrator/lifecycle/operationsResume.ts#resumeBackground': 1,
  },
  restartIfAskedWithNoDoor: { 'orchestrator/ops/opsToolsRefresh.ts#lookForManagersThatAskedWithNoDoor > lookAt': 1 },
  markRunning: { 'orchestrator/lifecycle/power.ts#createPower > startStopped': 1 },
  // A budget pass hands on what it settles; the boot's pass asks the monthly budgets' wrapper and hands on (the writer's entry above).
  // A rebuild's end and an interrupted rebuild's resume, each after finishRebuild (the writer's entry above).
  markRebuilt: {
    'orchestrator/provisioning/rebuild.ts#rebuildAgentInner': 1,
    'orchestrator/provisioning/rebuild.ts#finishInterruptedRebuild > run': 1,
  },
  settleOwnerStarts: {
    'orchestrator/usage/budgets.ts#runBudgets': 1,
    'orchestrator/usage/monthlyBudgets.ts#createMonthlyBudgets > settleOwnerStarts': 1,
    'orchestrator/lifecycle/operationsResume.ts#resume': 1,
  },
};

/** The store's writers of an agent's state, as its callers call them (HB-1783 (4)); the store's own private insert too (`#insertAgentRow`, review 1 #4). */
const STATE_WRITERS = new Set(['setAgentState', 'insertAgent', 'insertAgentOnSource', 'insertAgentRow']);
/** Nodes that hold types alone: nothing in one runs, so nothing in one writes. A type literal's keys (in `as` or `satisfies`) among them (review 1 #4). */
const TYPE_ONLY = new Set(['TSTypeAnnotation', 'TSInterfaceDeclaration', 'TSTypeAliasDeclaration', 'TSTypeParameterInstantiation', 'TSTypeParameterDeclaration',
  'TSTypeQuery', 'TSIndexSignature', 'TSDeclareFunction', 'TSTypeLiteral', 'TSMethodSignature', 'TSPropertySignature']);
/** Keys that hold a type alone, whatever node they are on: `x as T`'s T, a parameter's type, a return type. */
const TYPE_KEYS = new Set(['typeAnnotation', 'returnType', 'typeParameters', 'typeArguments']);
/** Where a name is declared or moved between modules, not used: an import or export's names. */
const SPECIFIERS = new Set(['ImportSpecifier', 'ImportDefaultSpecifier', 'ImportNamespaceSpecifier', 'ExportSpecifier']);
/** The name a member expression reads: `a.b`, `a.#b`, or `a['b']`. */
function memberName(m: AstNode): string | undefined {
  const p = m.property as AstNode;
  if (!m.computed) return p.type === 'Identifier' || p.type === 'PrivateIdentifier' ? p.name as string : undefined;
  return p.type === 'Literal' && typeof p.value === 'string' ? p.value : undefined;
}
/** An object's `state` as the last of its properties gives it: the literal's value, or undefined when it is not a literal or a spread after it may give another. */
function objectState(obj: AstNode): unknown {
  let state: unknown;
  for (const prop of obj.properties as AstNode[]) {
    if (prop.type === 'SpreadElement') state = undefined;
    else if (!prop.computed && (prop.key as AstNode).type === 'Identifier' && (prop.key as AstNode).name === 'state') {
      const v = prop.value as AstNode;
      state = v.type === 'Literal' ? v.value : undefined;
    }
  }
  return state;
}
/** An expression with its type wrappers taken off (`x as Agent`, `x satisfies Agent`, `x!`). */
function bare(n: AstNode | undefined): AstNode | undefined {
  while (n && ['TSAsExpression', 'TSSatisfiesExpression', 'TSNonNullExpression'].includes(n.type)) n = n.expression as AstNode;
  return n;
}
/** Each variable declared in `scope` under `name`, with its value. */
function declared(scope: AstNode, name: string): Array<AstNode | undefined> {
  const found: Array<AstNode | undefined> = [];
  const look = (n: unknown): void => {
    if (Array.isArray(n)) { n.forEach(look); return; }
    if (!n || typeof n !== 'object') return;
    const node = n as AstNode;
    if (node.type === 'VariableDeclarator' && (node.id as AstNode).type === 'Identifier' && (node.id as AstNode).name === name) found.push(bare(node.init as AstNode | undefined));
    for (const [k, v] of Object.entries(node)) if (k !== 'type' && v && typeof v === 'object') look(v);
  };
  look(scope);
  return found;
}
/** A variable's values as the innermost function (of `scopes`, innermost last) that declares it gives them: a block passed to `transact` reads one its function declared. */
function declaredFrom(scopes: AstNode[], name: string): Array<AstNode | undefined> {
  for (let i = scopes.length - 1; i >= 0; i--) {
    const found = declared(scopes[i]!, name);
    if (found.length) return found;
  }
  return [];
}
/** SQL that writes an agent's state: an UPDATE of agents whose SET names state or is built at run time, or an INSERT or REPLACE into agents. */
function writesAgentState(sql: string): boolean {
  const set = /\bUPDATE(?:\s+OR\s+\w+)?\s+agents\s+SET\b([\s\S]*?)(?:\bWHERE\b|$)/i.exec(sql)?.[1];
  if (set !== undefined && (/\bstate\s*=/i.test(set) || set.includes('${'))) return true;
  return /\b(?:INSERT|REPLACE)\b(?:\s+OR\s+\w+)?\s+INTO\s+agents\b/i.test(sql);
}

/**
 * Each named function in a source text, by its chain of names (`outer >
 * inner`), with its text; each writer of RUNNING, by the chain it is in
 * (RUNNING_WRITERS' doc); each call, by the name called (a function's, or a
 * method's), with the chain it is in; and each SQL text that writes an
 * agent's state, by the chain it is in.
 */
function readSource(text: string): { functions: Map<string, string[]>; writers: string[]; calls: Map<string, string[]>; stateSql: string[] } {
  const functions = new Map<string, string[]>();
  const writers: string[] = [];
  const calls = new Map<string, string[]>();
  const stateSql: string[] = [];
  const program = parseAst(text, { lang: 'ts' } as never) as unknown as AstNode;
  /** The functions the walk is in, innermost last: where an agent handed to an insert is looked for. */
  const scopes: AstNode[] = [program];
  /** The names of writers seen as the callee of a call: not uses of their own. */
  const called = new Set<AstNode>();
  /** Where a loose use was counted: a shorthand property's key and value are one name. */
  const usedAt = new Set<number>();
  const walk = (n: unknown, parent: AstNode | undefined, chain: string[], grand: AstNode | undefined): void => {
    if (Array.isArray(n)) { n.forEach((c) => walk(c, parent, chain, grand)); return; }
    if (!n || typeof n !== 'object') return;
    const node = n as AstNode;
    if (TYPE_ONLY.has(node.type)) return;
    const name = functionName(node, parent);
    const here = name ? [...chain, name] : chain;
    const at = here.join(' > ') || '(top level)';
    if (name) functions.set(here.join(' > '), [...(functions.get(here.join(' > ')) ?? []), text.slice(node.start, node.end)]);
    const callee = node.callee as AstNode | undefined;
    if (node.type === 'CallExpression' && callee) {
      const calledName = callee.type === 'Identifier' ? callee.name as string : callee.type === 'MemberExpression' ? memberName(callee) : undefined;
      if (calledName) calls.set(calledName, [...(calls.get(calledName) ?? []), at]);
      if (calledName && STATE_WRITERS.has(calledName)) {
        called.add(callee.type === 'MemberExpression' ? callee.property as AstNode : callee);
        const args = node.arguments as AstNode[];
        if (calledName === 'setAgentState') {
          const state = args[1];
          if (!state || state.type !== 'Literal' || state.value === 'RUNNING') writers.push(at);
        } else {
          // The agent inserted: an object given there, or a variable of this function's given one.
          const agent = bare(args[0]);
          const objects = agent?.type === 'ObjectExpression' ? [agent] : agent?.type === 'Identifier' ? declaredFrom(scopes, agent.name as string) : [];
          const states = objects.map((o) => (o?.type === 'ObjectExpression' ? objectState(o) : undefined));
          if (!states.length || states.some((st) => typeof st !== 'string' || st === 'RUNNING')) writers.push(at);
        }
      }
    }
    // Any other use of a writer's name: taken off the store, or passed as a value. A member's definition is none,
    // nor a function's own name, nor an import's or export's (review 1 #4).
    if ((node.type === 'Identifier' || node.type === 'PrivateIdentifier') && STATE_WRITERS.has(node.name as string) && !called.has(node)) {
      const defined = (parent?.type === 'MethodDefinition' || parent?.type === 'PropertyDefinition') && parent.key === node
        || (parent?.type === 'Property' && parent.key === node && !parent.computed && grand?.type === 'ObjectExpression' && !parent.shorthand)
        || (!!parent && FUNCTION_TYPES.has(parent.type) && parent.id === node)
        || (!!parent && SPECIFIERS.has(parent.type));
      if (!defined && !usedAt.has(node.start)) { usedAt.add(node.start); writers.push(at); }
    }
    const sql = node.type === 'Literal' && typeof node.value === 'string' ? node.value
      : node.type === 'TemplateLiteral' ? (node.quasis as Array<{ value: { cooked?: string; raw: string } }>).map((q) => q.value.cooked ?? q.value.raw).join('${}') : undefined;
    if (sql !== undefined && writesAgentState(sql)) stateSql.push(at);
    const isScope = FUNCTION_TYPES.has(node.type);
    if (isScope) scopes.push(node);
    for (const [k, v] of Object.entries(node)) if (k !== 'type' && !TYPE_KEYS.has(k) && v && typeof v === 'object') walk(v, node, here, parent);
    if (isScope) scopes.pop();
  };
  walk(program, undefined, [], undefined);
  return { functions, writers, calls, stateSql };
}
function tsFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) => d.isDirectory() ? tsFiles(join(dir, d.name)) : d.name.endsWith('.ts') ? [join(dir, d.name)] : []);
}

describe('every writer of RUNNING in src/ is listed with its hand-off to what follows a start, or why it owes none (HB-1756)', () => {
  const read = new Map<string, ReturnType<typeof readSource>>();
  const source = (path: string) => { let r = read.get(path); if (!r) read.set(path, r = readSource(readFileSync(join('src', path), 'utf8'))); return r; };

  it('finds each listed writer, and no other', () => {
    const found: Record<string, number> = {};
    for (const file of tsFiles('src')) {
      const text = readFileSync(file, 'utf8');
      if (![...STATE_WRITERS].some((w) => text.includes(w))) continue;
      const path = file.slice('src/'.length);
      for (const fn of source(path).writers) found[`${path}#${fn}`] = (found[`${path}#${fn}`] ?? 0) + 1;
    }
    expect(found).toEqual(Object.fromEntries(RUNNING_WRITERS.map((w) => [w.at, w.sites])));
  });

  it("each listed hand-off is still in its function, and each reason says something", () => {
    const missing: string[] = [];
    for (const w of RUNNING_WRITERS) {
      if ('reason' in w) { expect(w.reason.length, w.at).toBeGreaterThan(40); continue; }
      for (const h of w.handOff) {
        const [path, fn] = (h.in ?? w.at).split('#') as [string, string];
        if (!(source(path).functions.get(fn) ?? []).some((body) => body.includes(h.call))) missing.push(`${w.at}: ${h.call} in ${h.in ?? 'its function'}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it('a writer whose hand-off is in its caller has no caller but the ones listed', () => {
    const found: Record<string, Record<string, number>> = {};
    for (const file of tsFiles('src')) {
      const text = readFileSync(file, 'utf8');
      const path = file.slice('src/'.length);
      for (const name of Object.keys(CALLED_FROM)) {
        if (!text.includes(name)) continue;
        for (const at of source(path).calls.get(name) ?? []) (found[name] ??= {})[`${path}#${at}`] = (found[name]?.[`${path}#${at}`] ?? 0) + 1;
      }
    }
    expect(found).toEqual(CALLED_FROM);
  });

  it("finds each SQL text that writes an agent's state, and no other, each with how its writes are read (HB-1783 (4))", () => {
    const found: Record<string, number> = {};
    for (const file of tsFiles('src')) {
      const path = file.slice('src/'.length);
      if (!/\bagents\b/i.test(readFileSync(file, 'utf8'))) continue;
      for (const at of source(path).stateSql) found[`${path}#${at}`] = (found[`${path}#${at}`] ?? 0) + 1;
    }
    expect(found).toEqual(Object.fromEntries(Object.entries(STATE_SQL).map(([at, { sites }]) => [at, sites])));
    for (const [at, { how }] of Object.entries(STATE_SQL)) expect(how.length, at).toBeGreaterThan(40);
    // The clean-up's SET is built from TOMBSTONE's blank entries: none is the state.
    expect(TOMBSTONE.filter((c) => 'blank' in c).map((c) => c.column)).not.toContain('state');
  });

  // The scan itself, on made-up source: each way to write RUNNING that it
  // did not read before is found (HB-1783 (4)), and the plain ones it
  // leaves are left.
  it('reads every way the store can be asked to write RUNNING, and leaves a literal other state alone', () => {
    const made = readSource(`
      type Writes = Pick<Store, 'setAgentState' | 'insertAgent'>;
      interface Stub { setAgentState(id: string, s: string): void }
      class Store {
        setAgentState(id, s) { this.db.prepare(\`UPDATE agents SET state = ?, updated_at = ? WHERE id = ?\`).run(s, id); }
        #insertAgentRow(a) { this.db.prepare(\`INSERT INTO agents (id, state) VALUES (@id, @state)\`).run(a); }
      }
      function plain(store) {
        store.setAgentState('a', 'STOPPED');
        const agent = { id: 'a', state: 'PROVISIONING' };
        store.insertAgent(agent);
        store.insertAgentOnSource({ ...agent, state: 'PROVISIONING' } as Agent);
        db.prepare("UPDATE agents SET persona = '' WHERE state = 'DELETED'").run();
      }
      function inABlock(store) { store.transact(() => { store.setAgentState('a', 'RUNNING'); }); }
      function byIndex(store) { store['setAgentState']('a', 'RUNNING'); }
      function takenOff(store) { const { setAgentState } = store; setAgentState('a', 'RUNNING'); }
      function passed(store) { return [1].map(store.setAgentState); }
      function inserted(store) { store.insertAgent({ id: 'a', state: 'RUNNING' }); }
      function spread(store, was) { const agent = { id: 'a', state: 'PROVISIONING', ...was }; store.insertAgentOnSource(agent); }
      function outer(store) { const agent = { id: 'a', state: 'PROVISIONING' }; store.transact(() => { store.insertAgentOnSource(agent); }); }
      function outerRunning(store) { const agent = { id: 'a', state: 'RUNNING' }; store.transact(() => { store.insertAgentOnSource(agent); }); }
      function raw(db) { db.prepare("UPDATE agents SET state = 'RUNNING' WHERE id = ?").run('a'); }
      function built(db, set) { db.prepare(\`UPDATE agents SET \${set} WHERE id = ?\`).run('a'); }
      function replaced(db) { db.prepare('INSERT OR REPLACE INTO agents (id, state) VALUES (?, ?)').run('a', 'RUNNING'); }
      function orIgnore(db) { db.prepare("UPDATE OR IGNORE agents SET state = 'RUNNING' WHERE id = ?").run('a'); }
      class Rows { #insertAgentRow(a) { return a; } sneak(a) { this.#insertAgentRow({ ...a, state: 'RUNNING' }); } plainRow() { this.#insertAgentRow({ id: 'a', state: 'STOPPED' }); } }
      import { setAgentState as fromElsewhere, insertAgent } from './made-up-module';
      export { insertAgentOnSource } from './made-up-module';
      function setAgentState(id, s) { return [id, s]; }
      const typed = thing as { setAgentState(id: string, s: string): void; insertAgent: (a: unknown) => void };
      const sat = thing satisfies { insertAgentOnSource(a: unknown): void };
      function annotated(x: { insertAgentRow(a: unknown): void }): { setAgentState: number } { return x as never; }
    `);
    expect(made.writers.sort()).toEqual(['byIndex', 'inABlock', 'inserted', 'outerRunning', 'passed', 'sneak', 'spread', 'takenOff', 'takenOff'].sort());
    expect(made.stateSql.sort()).toEqual(['#insertAgentRow', 'built', 'orIgnore', 'raw', 'replaced', 'setAgentState'].sort());
  });
});

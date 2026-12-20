import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { envFilePath } from '../src/config/envFile.js';
import { envSettings, type EnvSetting } from '../src/config/envCatalog.js';
import { setLiveSetting } from '../src/config/liveSettings.js';
import { registerBootSchedules } from '../src/api/bootSchedules.js';
import { envFilePath as noteEnvFilePath, publicIntentPath } from '../src/ops/publicIntent.js';
import { AppShutdown } from '../src/util/appShutdown.js';
import type { Agent } from '../src/domain/types.js';
import type { Store } from '../src/store/store.js';
import { createAutoRebuilds } from '../src/orchestrator/lifecycle/autoRebuilds.js';
import { createCapacity, type Capacity } from '../src/orchestrator/lifecycle/capacity.js';
import { createHibernation, type Hibernation, type HibernationDeps } from '../src/orchestrator/lifecycle/hibernation.js';

/**
 * The lifecycle folder's settings (HB-1650): the agent caps, the wait for a
 * waking agent, the sleep and wake sweeps, the reconcile loop, and the .env
 * the automatic rebuild settings are written to. Each is read where and when
 * it was, with the same default, parse and precedence, through the code that
 * uses it (the reconcile loop's interval as the start reads it, in
 * src/api/bootSchedules.ts). Ids and paths are made up.
 */

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tempDir = () => { const d = mkdtempSync(join(tmpdir(), 'hb-lifecycle-settings-')); dirs.push(d); return d; };

const CAPS = ['HATCHABOT_MAX_AGENTS_PER_ACCOUNT', 'HATCHABOT_MAX_AGENTS_PER_MEMBER', 'HATCHABOT_MAX_AGENTS_TOTAL'] as const;
/** Each cap: its setting, whether a member asks (the member cap binds only them), and what a claim past it is told. */
const CAP_TOLD = [
  ['HATCHABOT_MAX_AGENTS_PER_ACCOUNT', true, (n: string) => `You've reached the limit of ${n} agents on this server. Delete one first.`],
  ['HATCHABOT_MAX_AGENTS_PER_MEMBER', true, (n: string) => `Members may run up to ${n} agents on this server. Delete one first, or ask the host owner.`],
  ['HATCHABOT_MAX_AGENTS_TOTAL', false, (n: string) => `This server is at its capacity of ${n} agents. Ask the host owner to free one up.`],
] as const;

/** A capacity over `live` running agents of one owner, as the store counts them. */
function capacityOver(live: number): Capacity {
  const agents = Array.from({ length: live }, (_, i) => ({ id: `cap-${i}`, ownerId: 'owner-a', state: 'RUNNING' }));
  const store = { listAgents: () => agents, countLiveAgents: () => agents.length } as unknown as Store;
  return createCapacity({ store });
}
/** One claim, its place let go at once: why it was refused, or undefined. */
function ask(capacity: Capacity, member = false): string | undefined {
  const refused = capacity.claim('req-1', 'owner-a', () => !member);
  capacity.release('req-1');
  return refused;
}

describe('the agent caps', () => {
  it('let two agents through at their defaults, and exempt the machine owner from the member cap', () => {
    for (const name of CAPS) vi.stubEnv(name, undefined);
    const two = capacityOver(2);
    expect(ask(two, true)).toBeUndefined();
    for (const raw of ['', '0', ' ', '-1', '-Infinity', 'Infinity', 'abc', '2 agents']) {
      for (const name of CAPS) vi.stubEnv(name, raw);
      expect(ask(two, true), JSON.stringify(raw)).toBeUndefined();
    }
    for (const name of CAPS) vi.stubEnv(name, undefined);
    // The member cap binds members only: the machine's owner is past it.
    vi.stubEnv('HATCHABOT_MAX_AGENTS_PER_MEMBER', '2');
    expect(ask(two, true)).toBe(CAP_TOLD[1][2]('2'));
    expect(ask(two, false)).toBeUndefined();
  });

  it.each(CAP_TOLD)('%s, set while the capacity is in use, is read back at the next claim, as Number reads it: spaces, hex, an exponent and a fraction (HB-1650)', (name, member, told) => {
    for (const cap of CAPS) vi.stubEnv(cap, undefined);
    const two = capacityOver(2);
    expect(ask(two, member)).toBeUndefined();
    for (const raw of ['2', ' 2 ', '0x2', '2e0', '20e-1']) {
      vi.stubEnv(name, raw);
      expect(ask(two, member), raw).toBe(told('2'));
    }
    // A fraction is kept: two agents are under 2.5, three are past it.
    vi.stubEnv(name, '2.5');
    expect(ask(two, member)).toBeUndefined();
    expect(ask(capacityOver(3), member)).toBe(told('2.5'));
    vi.stubEnv(name, '3');
    expect(ask(two, member)).toBeUndefined();
    for (const raw of ['-2', '-0x2', 'Infinity', '1e400', '0x', '2.5.1']) {
      vi.stubEnv(name, raw);
      expect(ask(two, member), raw).toBeUndefined();
    }
  });
});

/** A sleeper whose wake is a rebuild that never ends: ensureAwake waits for it as long as the wake timeout says. */
function sleeperWorld(sweepsOn = false) {
  const agent = {
    id: 'wake-1', ownerId: 'owner-a', name: 'Sleeper', slug: 'wake-1', state: 'STOPPED', hostId: 'h1',
    runtimeRef: 'mock://wake-1', hibernatedAt: '2026-11-01T00:00:00.000Z', rebuildOnStart: true,
  } as unknown as Agent;
  const deps = {
    store: { getAgent: () => agent, agentHold: () => undefined, setHibernated: () => {} },
    secrets: {}, providerFor: () => ({}), trace: () => () => {}, agentBusy: () => false,
    settle: async () => {}, afterUp: async () => {}, tellMemoryBudget: async () => {},
    inLimitsTurn: async (_id: string, fn: () => Promise<unknown>) => fn(), applyCurrentLimits: async () => {},
    kickRebuild: () => true, inFlight: () => new Promise<void>(() => {}),
    rebuildNeedOf: async () => undefined, readSessions: async () => undefined, newestActivity: () => undefined,
    warn: () => {}, sweepsOn,
  } as unknown as HibernationDeps<unknown>;
  return { agent, deps };
}

/** How long ensureAwake waits: still waiting a millisecond before `ms`, done at it. */
async function expectWakeWait(hib: Hibernation, agent: Agent, ms: number): Promise<void> {
  let done = false;
  const woken = hib.ensureAwake(agent, 'a test').then(() => { done = true; });
  for (let i = 0; i < 50; i++) await Promise.resolve();
  if (ms > 0) {
    await vi.advanceTimersByTimeAsync(ms - 1);
    expect(done, `still waiting at ${ms - 1} ms`).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
  } else {
    await vi.advanceTimersByTimeAsync(0);
  }
  expect(done, `done at ${ms} ms`).toBe(true);
  await woken;
}

describe('waking a sleeping agent', () => {
  it('waits as long as HATCHABOT_WAKE_TIMEOUT_MS says, read at each wake: 120000 when unset, the number as written otherwise', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.stubEnv('HATCHABOT_WAKE_TIMEOUT_MS', undefined);
    const { agent, deps } = sleeperWorld();
    const hib = createHibernation(deps);
    await expectWakeWait(hib, agent, 120_000);
    // Set while the service runs: the next wake waits that long.
    vi.stubEnv('HATCHABOT_WAKE_TIMEOUT_MS', '45000');
    await expectWakeWait(hib, agent, 45_000);
    vi.stubEnv('HATCHABOT_WAKE_TIMEOUT_MS', ' 9000 ');
    await expectWakeWait(hib, agent, 9_000);
    // Empty is 0 (the default stands only for a missing value): no wait at all.
    vi.stubEnv('HATCHABOT_WAKE_TIMEOUT_MS', '');
    await expectWakeWait(hib, agent, 0);
    hib.stop();
  });
});

/** The delays setInterval was handed while `start` ran; no timer is really made. */
function intervalsOf(start: () => void): unknown[] {
  const handle = { unref() { return handle; }, ref() { return handle; }, hasRef: () => false, refresh() { return handle; }, [Symbol.toPrimitive]: () => 0 };
  const spy = vi.spyOn(globalThis, 'setInterval').mockImplementation((() => handle) as never);
  try {
    start();
    return spy.mock.calls.map((call) => call[1]);
  } finally { spy.mockRestore(); }
}

describe('the sleep and wake sweeps', () => {
  it('take their intervals when the service is made: 300000 and 20000 when unset, empty, 0 or not a number', () => {
    const { deps } = sleeperWorld(true);
    const made = () => intervalsOf(() => createHibernation(deps).stop());
    vi.stubEnv('HATCHABOT_HIBERNATE_SWEEP_MS', undefined);
    vi.stubEnv('HATCHABOT_WAKE_POLL_MS', undefined);
    expect(made()).toEqual([300_000, 20_000]);
    for (const raw of ['', '0', 'abc']) {
      vi.stubEnv('HATCHABOT_HIBERNATE_SWEEP_MS', raw);
      vi.stubEnv('HATCHABOT_WAKE_POLL_MS', raw);
      expect(made(), JSON.stringify(raw)).toEqual([300_000, 20_000]);
    }
    vi.stubEnv('HATCHABOT_HIBERNATE_SWEEP_MS', '1500');
    vi.stubEnv('HATCHABOT_WAKE_POLL_MS', ' 700 ');
    expect(made()).toEqual([1_500, 700]);
    vi.stubEnv('HATCHABOT_HIBERNATE_SWEEP_MS', '-5');
    expect(made()).toEqual([-5, 700]);
    // Under tests the sweeps are off: nothing is read into a timer.
    expect(intervalsOf(() => createHibernation(sleeperWorld(false).deps).stop())).toEqual([]);
  });
});

/**
 * The reconcile loop's interval as the service starts the loop
 * (src/api/bootSchedules.ts, `startReconcile`, which src/index.ts calls): the
 * boot's settings are the process's own unless `env` is handed in.
 */
function reconcileEvery(env?: NodeJS.ProcessEnv): unknown[] {
  const boot = registerBootSchedules(new AppShutdown(() => {}), new EventEmitter(), () => {}, env);
  return intervalsOf(() => { boot.startReconcile({} as Store, new Map(), () => {}, Promise.resolve(), { markedRunning: () => {} }); });
}

describe('the reconcile loop', () => {
  it('runs every HATCHABOT_RECONCILE_MS, read as the service starts it: 120000 when unset, as Number reads it otherwise, so empty is 0 (HB-1650)', () => {
    vi.stubEnv('HATCHABOT_RECONCILE_MS', undefined);
    expect(reconcileEvery()).toEqual([120_000]);
    for (const [raw, ms] of [['5000', 5_000], [' 5000 ', 5_000], ['0x10', 16], ['', 0], ['0', 0], ['abc', NaN], ['-1', -1]] as const) {
      vi.stubEnv('HATCHABOT_RECONCILE_MS', raw);
      expect(reconcileEvery(), JSON.stringify(raw)).toEqual([ms]);
    }
    // Settings handed to the boot are read alone.
    expect(reconcileEvery({ HATCHABOT_RECONCILE_MS: '7000' })).toEqual([7_000]);
    expect(reconcileEvery({ HATCHABOT_RECONCILE_MS: '' })).toEqual([0]);
    expect(reconcileEvery({})).toEqual([120_000]);
  });
});

function autoRebuilds() {
  return createAutoRebuilds({
    store: {} as Store, providerFor: () => { throw new Error('no provider is asked'); }, trace: () => () => {},
    kickRebuild: () => false, isInFlight: () => false, queueAtOnce: () => 6, queueCounts: () => ({ queued: 0, running: 0 }),
    setQueueAtOnce: () => {}, switchPendingFor: () => false, activityEvidence: async () => ({ read: false }),
    warn: () => {}, sweepEveryMs: 0,
  });
}

describe('where the automatic rebuild settings are written', () => {
  it('HATCHABOT_ENV_FILE, read at each change; unset, the .env in the folder it runs from; empty is kept as written', async () => {
    const auto = autoRebuilds();
    const one = join(tempDir(), '.env');
    const two = join(tempDir(), '.env');
    writeFileSync(one, 'PORT=8080\n');
    writeFileSync(two, 'PORT=8080\n');
    vi.stubEnv('HATCHABOT_ENV_FILE', one);
    expect(await auto.setPolicy('manual')).toEqual({ ok: true });
    expect(readFileSync(one, 'utf8')).toContain('HATCHABOT_REBUILD_POLICY=manual');
    // Changed while it runs: the next change goes to the new file.
    vi.stubEnv('HATCHABOT_ENV_FILE', two);
    expect(await auto.setAtOnce(3)).toEqual({ ok: true });
    expect(readFileSync(two, 'utf8')).toContain('HATCHABOT_REBUILD_CONCURRENCY=3');
    expect(readFileSync(one, 'utf8')).not.toContain('HATCHABOT_REBUILD_CONCURRENCY');
    const missing = join(tempDir(), 'none', '.env');
    vi.stubEnv('HATCHABOT_ENV_FILE', missing);
    expect(await auto.setMaxAgeDays(9)).toEqual({ ok: false, error: `No .env at ${missing}` });

    const here = tempDir();
    vi.spyOn(process, 'cwd').mockReturnValue(here);
    vi.stubEnv('HATCHABOT_ENV_FILE', undefined);
    expect(await auto.setMaxAgeDays(9)).toEqual({ ok: false, error: `No .env at ${join(here, '.env')}` });
    writeFileSync(join(here, '.env'), 'PORT=8080\n');
    expect(await auto.setMaxAgeDays(9)).toEqual({ ok: true });
    expect(readFileSync(join(here, '.env'), 'utf8')).toContain('HATCHABOT_REBUILD_MAX_AGE_DAYS=9');
    vi.stubEnv('HATCHABOT_ENV_FILE', '');
    expect(await auto.setPolicy('auto')).toEqual({ ok: false, error: 'No .env at ' });
  });
});

/** Run `fn` with these catalogue defaults, put back after. */
function withDefaults<T>(defaults: Array<[EnvSetting, string]>, fn: () => T): T {
  const was = defaults.map(([entry]) => [entry, entry.default] as const);
  for (const [entry, value] of defaults) entry.default = value;
  const back = () => { for (const [entry, value] of was) entry.default = value; };
  let out: T;
  try { out = fn(); } catch (err) { back(); throw err; }
  if (out instanceof Promise) return out.finally(back) as T;
  back();
  return out;
}

describe('through the catalogue and the live settings', () => {
  it('the caps take a missing or malformed value from the catalogue, and a live value over the inherited one, at each claim', () => {
    const two = capacityOver(2);
    withDefaults([[envSettings.maxAgentsPerAccount, '2'], [envSettings.maxAgentsPerMember, '2'], [envSettings.maxAgentsTotal, '2']], () => {
      for (const [name, member, told] of CAP_TOLD) {
        // The other two above what runs, so this one is the cap that answers.
        for (const cap of CAPS) vi.stubEnv(cap, '9');
        for (const raw of [undefined, '', '0', 'abc', '-1', 'Infinity']) {
          vi.stubEnv(name, raw);
          const expected = name === 'HATCHABOT_MAX_AGENTS_PER_ACCOUNT' && raw === '0' ? undefined : told('2');
          expect(ask(two, member), `${name}=${JSON.stringify(raw)}`).toBe(expected);
        }
      }
    });
    for (const name of CAPS) vi.stubEnv(name, '9');
    setLiveSetting('HATCHABOT_MAX_AGENTS_TOTAL', '2');
    expect(ask(two)).toBe('This server is at its capacity of 2 agents. Ask the host owner to free one up.');
    // A live clear masks the inherited cap: the default, no cap.
    vi.stubEnv('HATCHABOT_MAX_AGENTS_TOTAL', '2');
    setLiveSetting('HATCHABOT_MAX_AGENTS_TOTAL', undefined);
    expect(ask(two)).toBeUndefined();
  });

  it('the wake wait takes a missing value from the catalogue (a malformed one stays as Number reads it), and a live value first', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { agent, deps } = sleeperWorld();
    const hib = createHibernation(deps);
    vi.stubEnv('HATCHABOT_WAKE_TIMEOUT_MS', undefined);
    await withDefaults([[envSettings.wakeTimeoutMs, '45000']], () => expectWakeWait(hib, agent, 45_000));
    vi.stubEnv('HATCHABOT_WAKE_TIMEOUT_MS', '45000');
    setLiveSetting('HATCHABOT_WAKE_TIMEOUT_MS', '9000');
    await expectWakeWait(hib, agent, 9_000);
    setLiveSetting('HATCHABOT_WAKE_TIMEOUT_MS', undefined);
    await expectWakeWait(hib, agent, 120_000);
    hib.stop();
    expect(withDefaults([[envSettings.wakeTimeoutMs, '45000']], () => envSettings.wakeTimeoutMs.read({ HATCHABOT_WAKE_TIMEOUT_MS: 'abc' }))).toBeNaN();
  });

  it('the sweep and reconcile intervals take a missing value from the catalogue, the sweeps a malformed one too, and a live value first', () => {
    const { deps } = sleeperWorld(true);
    const sweeps = () => intervalsOf(() => createHibernation(deps).stop());
    withDefaults([[envSettings.hibernateSweepMs, '1500'], [envSettings.wakePollMs, '700'], [envSettings.reconcileMs, '5000']], () => {
      for (const raw of [undefined, '', '0', 'abc']) {
        vi.stubEnv('HATCHABOT_HIBERNATE_SWEEP_MS', raw);
        vi.stubEnv('HATCHABOT_WAKE_POLL_MS', raw);
        expect(sweeps(), JSON.stringify(raw)).toEqual([1_500, 700]);
      }
      vi.stubEnv('HATCHABOT_RECONCILE_MS', undefined);
      expect(reconcileEvery()).toEqual([5_000]);
      expect(reconcileEvery({})).toEqual([5_000]);
      // Only a missing value takes the default: empty is 0, as it always was.
      vi.stubEnv('HATCHABOT_RECONCILE_MS', '');
      expect(reconcileEvery()).toEqual([0]);
      vi.stubEnv('HATCHABOT_RECONCILE_MS', 'abc');
      expect(reconcileEvery()).toEqual([NaN]);
    });
    vi.stubEnv('HATCHABOT_HIBERNATE_SWEEP_MS', '1500');
    vi.stubEnv('HATCHABOT_WAKE_POLL_MS', '700');
    vi.stubEnv('HATCHABOT_RECONCILE_MS', '5000');
    setLiveSetting('HATCHABOT_HIBERNATE_SWEEP_MS', '2500');
    setLiveSetting('HATCHABOT_WAKE_POLL_MS', undefined);
    setLiveSetting('HATCHABOT_RECONCILE_MS', '6000');
    expect(sweeps()).toEqual([2_500, 20_000]);
    expect(reconcileEvery()).toEqual([6_000]);
    // Settings handed to the boot are read alone, live values or not.
    expect(reconcileEvery({ HATCHABOT_RECONCILE_MS: '7000' })).toEqual([7_000]);
    // A live clear masks the inherited value: the default.
    setLiveSetting('HATCHABOT_RECONCILE_MS', undefined);
    expect(reconcileEvery()).toEqual([120_000]);
  });

  it('the .env path is never a live value: the automatic rebuild settings and the public switch\'s note name the file the process has; a caller\'s own settings are read alone (HB-1650)', async () => {
    const auto = autoRebuilds();
    const inherited = join(tempDir(), '.env');
    writeFileSync(inherited, 'PORT=8080\n');
    const live = join(tempDir(), 'live', '.env');
    vi.stubEnv('HATCHABOT_ENV_FILE', inherited);
    setLiveSetting('HATCHABOT_ENV_FILE', live);
    expect(await auto.setPolicy('manual')).toEqual({ ok: true });
    expect(readFileSync(inherited, 'utf8')).toContain('HATCHABOT_REBUILD_POLICY=manual');
    expect(envFilePath()).toBe(inherited);
    // A live clear does not send it to the folder it runs from either.
    const here = tempDir();
    vi.spyOn(process, 'cwd').mockReturnValue(here);
    setLiveSetting('HATCHABOT_ENV_FILE', undefined);
    expect(await auto.setAtOnce(3)).toEqual({ ok: true });
    expect(readFileSync(inherited, 'utf8')).toContain('HATCHABOT_REBUILD_CONCURRENCY=3');
    // One rule for every writer of the file: the public switch's note is beside the same one.
    expect(noteEnvFilePath).toBe(envFilePath);
    expect(publicIntentPath()).toBe(`${inherited}.public-access-pending`);
    expect(envFilePath({ HATCHABOT_ENV_FILE: '/srv/example/.env' })).toBe('/srv/example/.env');
    expect(envFilePath({})).toBe(join(here, '.env'));
  });
});

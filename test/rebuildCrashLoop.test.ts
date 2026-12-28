import { afterEach, describe, expect, it, vi } from 'vitest';
import { rmSync } from 'node:fs';
import type { Operation } from '../src/orchestrator/coordination/operations.js';
import type { RuntimeStatus } from '../src/providers/provider.js';
import { as, seedRunningAgent, type World } from './support/world.js';
import { dirs, world, worlds } from './helpers/trackedWorlds.js';
import { until } from './helpers/until.js';

/*
 * An agent's container is made with `--restart unless-stopped`: one whose
 * gateway keeps quitting is "restarting" to Docker for most of the time, not
 * running and not stopped. That is the ordinary look of an agent whose
 * gateway cannot start, and Rebuild is the button its owner has for it.
 */
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const w of worlds.splice(0)) await w.f.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const container = (w: World, id: string) => w.provider.runtimes.get(w.store.getAgent(id)!.runtimeRef!)!;
const rebuild = async (w: World, id: string) =>
  expect((await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/rebuild`, headers: as() })).statusCode).toBe(202);
const ended = async (w: World, id: string): Promise<Operation> => (await until('the rebuild to end', () => {
  const op = w.store.listOperations([id], 1)[0];
  return op?.kind === 'rebuild' && !['queued', 'running'].includes(op.status) ? op : undefined;
}))!;

/** Its end, for a rebuild that waits for minutes: on faked timers. */
async function endedInTime(w: World, id: string): Promise<Operation> {
  for (let i = 0; i < 400 && ['queued', 'running'].includes(w.store.listOperations([id], 1)[0]!.status); i++) await vi.advanceTimersByTimeAsync(1000);
  vi.useRealTimers();
  return ended(w, id);
}

describe('Rebuild of a running agent whose container is not up (HB-2095)', () => {
  it.each(['running', 'restarting', 'paused', 'dead'] as const)('makes it a new container: its old one is %s', async (was) => {
    const w = await world();
    const id = await seedRunningAgent(w);
    const old = container(w, id);
    old.phase = was;
    await rebuild(w, id);
    expect(await ended(w, id)).toMatchObject({ status: 'succeeded', outcome: 'Rebuilt.' });
    expect(container(w, id)).toMatchObject({ phase: 'running' });
    expect(container(w, id).instanceRef).not.toBe(old.instanceRef);
    expect(w.store.getAgent(id)).toMatchObject({ state: 'RUNNING' });
  });

  it('changes nothing while its machine does not answer', async () => {
    const w = await world();
    const id = await seedRunningAgent(w);
    const old = container(w, id);
    const status = w.provider.status.bind(w.provider);
    vi.spyOn(w.provider, 'status').mockImplementation(async (ref, identify, credential) => identify ? { phase: 'unknown' } : status(ref, identify, credential));
    await rebuild(w, id);
    expect(await ended(w, id)).toMatchObject({ status: 'failed', outcome: expect.stringMatching(/could not be identified. Try again when the runtime answers/) });
    expect(container(w, id)).toBe(old);
    expect(old.phase).toBe('running');
    expect(w.store.getAgent(id)).toMatchObject({ state: 'RUNNING' });
  });

  it.each(['restarting', 'paused'] as const)('refused as it is prepared, leaves it as it was: %s, and marked running', async (was) => {
    const w = await world();
    const id = await seedRunningAgent(w);
    w.store.insertAIProfile({ id: 'p2', ownerId: w.owner, name: 'No key yet', vendor: 'anthropic', kind: 'api_key', model: 'claude-sonnet-4-6', secretRef: 'ai/not-stored', createdAt: 'now' });
    w.store.setAgentAIProfile(id, 'p2');
    const old = container(w, id);
    old.phase = was;
    await rebuild(w, id);
    expect(await ended(w, id)).toMatchObject({ status: 'failed', outcome: expect.stringMatching(/^Not rebuilt: .*It keeps running as it was\.$/) });
    expect(container(w, id)).toBe(old);
    expect(old.phase).toBe(was);
    expect(w.store.getAgent(id)).toMatchObject({ state: 'RUNNING' });
  });
});

describe('Try again of a rebuild an agent is owed (HB-2096)', () => {
  it.each(['stopped', 'running', 'restarting', 'paused', 'dead'] as const)('says why it failed, whatever its container was doing: %s', async (was) => {
    const w = await world();
    const id = await seedRunningAgent(w);
    w.store.setRebuildOnStart(id, new Date().toISOString());
    w.store.setAgentState(id, 'FAILED', 'The rebuild before this one failed.');
    const left = container(w, id);
    left.phase = was;
    vi.spyOn(w.provider, 'provision').mockRejectedValueOnce(Object.assign(new Error('fixture seed failed'), { userMessage: 'Setting up the agent workspace failed.' }));
    expect((await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/provision`, headers: as() })).statusCode).toBe(202);
    expect(await ended(w, id)).toMatchObject({ kind: 'rebuild', status: 'failed', outcome: 'Setting up the agent workspace failed.' });
    expect(w.store.getAgent(id)).toMatchObject({ state: 'FAILED', stateReason: 'Setting up the agent workspace failed.', rebuildOnStart: expect.any(String) });
    // The mock refuses to stop a paused one, and a dead one runs nothing.
    expect(left.phase).toBe(was === 'paused' || was === 'dead' ? was : 'stopped');
  });
});

describe('A rebuild whose new gateway keeps quitting (HB-2096)', () => {
  it('leaves its container stopped, as its message says', async () => {
    const w = await world();
    const id = await seedRunningAgent(w);
    const old = container(w, id);
    const start = w.provider.start.bind(w.provider);
    vi.spyOn(w.provider, 'start').mockImplementation(async (ref) => { await start(ref); container(w, id).phase = 'restarting'; });
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    await rebuild(w, id);
    expect(await endedInTime(w, id)).toMatchObject({ status: 'failed' });
    expect(w.store.getAgent(id)).toMatchObject({ state: 'FAILED', stateReason: expect.stringContaining('We stopped it') });
    expect(container(w, id).instanceRef).not.toBe(old.instanceRef);
    expect(container(w, id).phase).toBe('stopped');
  });
});

describe('A rebuilt agent whose gateway is away as its rebuild ends (HB-2098)', () => {
  /** What happens to its new container at each look (0 is the first) once the rebuild's last steps have run; an answer given stands for the look. */
  function onceItsStepsRan(w: World, id: string, at: (look: number) => RuntimeStatus | void | Promise<void>) {
    const status = w.provider.status.bind(w.provider);
    const seen = { looks: 0 };
    vi.spyOn(w.provider, 'status').mockImplementation(async (ref, identify, credential) => {
      const ran = w.store.getAgent(id)!.state === 'REBUILDING' && w.store.listEvents([id], 50).some((e) => e.event === 'runtime.rebuilt');
      return (ran && await at(seen.looks++)) || status(ref, identify, credential);
    });
    return seen;
  }
  const busy = (w: World, id: string): RuntimeStatus => ({ phase: 'running', healthy: false, instanceRef: container(w, id).instanceRef, buildRevision: container(w, id).spec.buildRevision });

  it.each([
    ['is too busy to answer', (w: World, id: string, away: boolean) => (away ? busy(w, id) : undefined)],
    ['quit, and Docker starts it again', (w: World, id: string, away: boolean) => { container(w, id).phase = away ? 'restarting' : 'running'; }],
    ['is on a machine that does not answer', (_w: World, _id: string, away: boolean): RuntimeStatus | undefined => (away ? { phase: 'unknown' } : undefined)],
  ])('is running once it answers again: for a minute it %s', async (_how, during) => {
    const w = await world();
    const id = await seedRunningAgent(w);
    onceItsStepsRan(w, id, (look) => during(w, id, look < 60));
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    await rebuild(w, id);
    const op = await endedInTime(w, id);
    expect(op).toMatchObject({ status: 'succeeded', outcome: 'Rebuilt.' });
    expect(w.store.getAgent(id)).toMatchObject({ state: 'RUNNING' });
    expect(container(w, id)).toMatchObject({ phase: 'running', instanceRef: op.params.replacementRef });
  });

  it.each(['busy', 'restarting'] as const)('is stopped and says so when it stays away (%s), and Try again rebuilds it', async (how) => {
    const w = await world();
    const id = await seedRunningAgent(w);
    let mended = false;
    onceItsStepsRan(w, id, () => {
      if (mended) return;
      if (how === 'busy') return container(w, id).phase === 'running' ? busy(w, id) : undefined;
      if (container(w, id).phase === 'running') container(w, id).phase = 'restarting';
    });
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    await rebuild(w, id);
    const why = expect.stringMatching(/its gateway stopped answering before the rebuild was finished\. We stopped it\. Choose Try again/);
    expect(await endedInTime(w, id)).toMatchObject({ status: 'failed', outcome: why });
    expect(w.store.getAgent(id)).toMatchObject({ state: 'FAILED', stateReason: why });
    const left = container(w, id);
    expect(left.phase).toBe('stopped');

    mended = true;
    expect((await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/provision`, headers: as() })).statusCode).toBe(202);
    expect(await ended(w, id)).toMatchObject({ status: 'succeeded', outcome: 'Rebuilt.' });
    expect(w.store.getAgent(id)).toMatchObject({ state: 'RUNNING' });
    expect(container(w, id).instanceRef).not.toBe(left.instanceRef);
  });

  it('is held for Try again, not called stopped, when Docker does not stop it', async () => {
    const w = await world();
    const id = await seedRunningAgent(w);
    let refuses = false;
    onceItsStepsRan(w, id, () => { refuses = true; if (container(w, id).phase === 'running') container(w, id).phase = 'restarting'; });
    const stop = w.provider.stop.bind(w.provider);
    vi.spyOn(w.provider, 'stop').mockImplementation(async (ref) => { if (refuses) throw new Error('fixture stop refused'); return stop(ref); });
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    await rebuild(w, id);
    expect(await endedInTime(w, id)).toMatchObject({ status: 'held', outcome: expect.not.stringContaining('stopped'), recovery: { recommended: 'retry' } });
    expect(w.store.getAgent(id)).toMatchObject({ state: 'REBUILDING' });
    expect(container(w, id).phase).toBe('restarting');
  });

  it('is not waited for, nor stopped, when another container took its name', async () => {
    const w = await world();
    const id = await seedRunningAgent(w);
    const another = w.provider.lastSpec!;
    const seen = onceItsStepsRan(w, id, async (look) => {
      if (look > 0) return;
      await w.provider.provision(another);
      container(w, id).phase = 'restarting';
    });
    await rebuild(w, id);
    expect(await ended(w, id)).toMatchObject({ status: 'failed', outcome: expect.stringContaining('could not be identified') });
    expect(seen.looks).toBe(1);
    expect(container(w, id).phase).toBe('restarting');
  });

  it('is left as it is, for the next check, when its machine does not answer at all', async () => {
    const w = await world();
    const id = await seedRunningAgent(w);
    onceItsStepsRan(w, id, () => ({ phase: 'unknown' }));
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    await rebuild(w, id);
    expect(await endedInTime(w, id)).toMatchObject({ status: 'held' });
    expect(w.store.getAgent(id)).toMatchObject({ state: 'REBUILDING' });
    expect(container(w, id).phase).toBe('running');
  });
});

/**
 * Move-to-host orchestrator: the intra-cluster relocation (local ⇄ runner).
 * Uses TWO MockProvider instances to simulate two Docker daemons — the shape
 * the route tests can't exercise (the shared world has one provider), and the
 * one where the dangerous steps live: copying state across daemons and
 * retiring the source runtime afterwards.
 */
import { describe, expect, it, vi, afterEach } from 'vitest';
import { MockProvider } from '../src/providers/mockProvider.js';
import { moveAgentToHost, resumeMoveHost, recoverMoveHost } from '../src/orchestrator/transfer/moveHost.js';
import { operationRefusal, SimulatedCrash, setStepHookForTests, newBootForTests } from '../src/orchestrator/coordination/operations.js';
import { TransferError } from '../src/orchestrator/transfer/transfer.js';
import { as, makeWorld, seedRunningAgent, type World } from './support/world.js';
import { markBusy, clearBusy } from '../src/orchestrator/coordination/busy.js';
import { box } from './helpers/routesBox.js';
import { buildRuntimeSpec, recordApplied } from '../src/orchestrator/provisioning/runtimeSpec.js';
import { rmSync } from 'node:fs';
import { dirs, worlds, world } from './helpers/trackedWorlds.js';
import { onShell } from './helpers/modelCommands.js';
import { runOwedRebuildHook } from '../src/orchestrator/provisioning/readiness.js';
import { quietOperations } from './helpers/quietOperations.js';
import { NO_OPS_DOOR } from '../src/ops/opsServer.js';

const channelStub = { kind: 'telegram', pool: { availableCount: () => 0, owns: () => false } } as any;

async function crossDaemonWorld(): Promise<{ w: World; target: MockProvider; deps: any }> {
  const w = await makeWorld();
  w.store.insertHost({
    id: 'h2', ownerId: w.owner, kind: 'cloud', provider: 'mock', name: 'Runner',
    settings: {}, createdAt: 'now',
  });
  const target = new MockProvider();
  // Pin distinct daemon identities: the guard is daemon-id based now, so two
  // genuinely-separate daemons must report different ids for a move to run.
  w.provider.daemonId = async () => 'daemon-source';
  target.daemonId = async () => 'daemon-target';
  const deps = {
    afterStart: () => {},
    store: w.store, operations: quietOperations(w.store), opsDoor: NO_OPS_DOOR, secrets: w.secrets, channel: channelStub,
    source: w.provider, target, sleep: async () => {},
  };
  return { w, target, deps };
}

describe('moveAgentToHost — across two daemons', () => {
  it('starts, rebuilds and moves an existing member agent over its cap', async () => {
    const w = await world();
    vi.stubEnv('HATCHABOT_MAX_AGENTS_PER_ACCOUNT', '1');
    try {
      const id = await seedRunningAgent(w);
      await seedRunningAgent(w, { id: 'garden', slug: 'garden', name: 'Garden', accountId: 'gardenbot' });
      w.db!.prepare("UPDATE hosts SET owner_id = 'house' WHERE kind = 'local'").run();
      w.store.insertHost({ id: 'h2', ownerId: w.owner, name: 'Runner', kind: 'cloud', provider: 'mock2', settings: {}, createdAt: 'now' });
      const target = new MockProvider();
      w.providers.set('mock2', target);
      const post = (path: string, payload: object = {}) => w.f.inject({ method: 'POST', headers: as(), url: `/v1/agents/${id}/${path}`, payload });
      const ref = w.store.getAgent(id)!.runtimeRef!;
      expect((await post('stop')).statusCode).toBe(200);
      expect((await post('start')).statusCode).toBe(200);
      const predecessor = await w.provider.status(ref, true);
      expect(predecessor.phase).toBe('running');

      // The daemon has no CPU quota controller. Keep the predecessor running until
      // its replacement ceiling is decided, then carry that decision into provision.
      let finish!: (n: null) => void;
      const deciding = new Promise<null>(resolve => { finish = resolve; });
      const probe = vi.spyOn(w.provider, 'agentCpuLimit').mockReturnValue(deciding);
      const stop = vi.spyOn(w.provider, 'stop');
      const build = vi.spyOn(w.provider, 'provision');
      const rebuilt = await post('rebuild');
      expect(rebuilt.statusCode).toBe(202);
      try {
        await vi.waitFor(() => expect(probe).toHaveBeenCalled());
        expect(stop).not.toHaveBeenCalled();
        expect(build).not.toHaveBeenCalled();
        expect(await w.provider.status(ref, true)).toMatchObject(predecessor);
      } finally { finish(null); }
      await vi.waitFor(() => expect(w.store.getOperation(rebuilt.json().operation.id)?.status).toBe('succeeded'));
      expect(build).toHaveBeenCalledWith(expect.objectContaining({ cpuLimit: null }));
      const running = await w.provider.status(ref, true);
      if (running.phase !== 'running' || predecessor.phase !== 'running') throw new Error('Expected running containers before and after the rebuild');
      expect(running.instanceRef).not.toBe(predecessor.instanceRef);

      const moved = await post('move-host?wait=1', { hostId: 'h2' });
      expect(moved.statusCode, moved.body).toBe(200);
      expect(w.store.getAgent(id)).toMatchObject({ hostId: 'h2', state: 'RUNNING' });
      expect((await target.status(w.store.getAgent(id)!.runtimeRef!)).phase).toBe('running');
    } finally { vi.unstubAllEnvs(); }
  });

  it('recovers the prior empty skill selection from the durable move record after interruption', async () => {
    const { w, target, deps } = await crossDaemonWorld();
    try {
      const id = await seedRunningAgent(w);
      w.store.setAgentCuratedSkillsApplied(id, []);
      w.store.setAgentCuratedSkills(id, ['hatchabot-writing']);
      target.start = async () => { throw new SimulatedCrash(); };
      await expect(moveAgentToHost(deps, id, 'h2')).rejects.toBeInstanceOf(SimulatedCrash);
      expect(w.store.getAgent(id)?.appliedCuratedSkills).toEqual(['hatchabot-writing']);
      const op = w.store.listOperations([id])[0]!;
      expect(op.params.appliedBefore).toMatchObject({ curatedSkills: [] });
      target.start = async () => { throw new Error('isolated target start failure'); };
      await resumeMoveHost({ ...deps, providerForHost: (hostId: string) => hostId === 'h1' ? w.provider : target }, op.id);
      expect(w.store.getOperation(op.id)?.status).toBe('rolled_back');
      expect(w.store.getAgent(id)).toMatchObject({ hostId: 'h1', state: 'RUNNING', curatedSkills: ['hatchabot-writing'], appliedCuratedSkills: [] });
    } finally { await w.f.close(); }
  });

  it.each([[undefined], [[]], [['gog']]])('restores the source skill selection %j when the configured target fails', async (appliedBefore) => {
    const { w, target, deps } = await crossDaemonWorld();
    try {
      const id = await seedRunningAgent(w);
      if (appliedBefore !== undefined) w.store.setAgentCuratedSkillsApplied(id, appliedBefore);
      w.store.setAgentCuratedSkills(id, ['hatchabot-writing']);
      w.store.setRebuildOnStart(id, '2026-11-05T00:00:00.000Z');
      target.start = async () => {
        // The target accepted the new configuration before it failed to boot.
        expect(w.store.getAgent(id)?.appliedCuratedSkills).toEqual(['hatchabot-writing']);
        throw new Error('isolated target start failure');
      };
      await expect(moveAgentToHost(deps, id, 'h2')).rejects.toThrow(/rolled back/);
      expect(w.store.getAgent(id)).toMatchObject({ hostId: 'h1', state: 'RUNNING', curatedSkills: ['hatchabot-writing'], appliedCuratedSkills: appliedBefore, rebuildOnStart: '2026-11-05T00:00:00.000Z' });
      const view = await w.f.inject({ method: 'GET', url: `/v1/agents/${id}/skills`, headers: as(w.owner) });
      expect(view.statusCode).toBe(200);
      expect(view.json()).toMatchObject({ selected: ['hatchabot-writing'], applied: appliedBefore ?? null, pending: true });
    } finally { await w.f.close(); }
  });

  it('copies the volume, starts on the target, and retires the source runtime', async () => {
    const { w, target, deps } = await crossDaemonWorld();
    const id = await seedRunningAgent(w, { memory: 'precious-memory' });
    const oldRef = w.store.getAgent(id)!.runtimeRef!;

    const moved = await moveAgentToHost(deps, id, 'h2');

    expect(moved.hostId).toBe('h2');
    expect(moved.state).toBe('RUNNING');
    // The memory crossed daemons: the target's volume holds the snapshot.
    expect(target.stateStore.get(moved.runtimeRef!)?.toString()).toBe('precious-memory');
    expect((await target.status(moved.runtimeRef!)).phase).toBe('running');
    // The agent's on-rebuild hook ran on the new host, so tools it installed
    // outside $HOME (which don't ride the volume) are reconstituted.
    expect(target.execLog.some((c) => c[0] === 'sh' && String(c[1] ?? '').includes('on-rebuild.sh'))).toBe(true);
    // The source runtime — container AND volume — was purged.
    expect((await w.provider.status(oldRef)).phase).toBe('absent');
  });

  it('a STOPPED agent moves stopped — it is not started on the target', async () => {
    const { w, target, deps } = await crossDaemonWorld();
    const id = await seedRunningAgent(w);
    await w.provider.stop(w.store.getAgent(id)!.runtimeRef!);
    w.store.setAgentState(id, 'STOPPED');

    const moved = await moveAgentToHost(deps, id, 'h2');
    expect(moved.state).toBe('STOPPED');
    expect((await target.status(moved.runtimeRef!)).phase).toBe('stopped');
  });

  it('a removed repo still to be scrubbed is scrubbed on the moved volume before it starts there (HB-0317)', async () => {
    const { w, target, deps } = await crossDaemonWorld();
    const id = await seedRunningAgent(w);
    w.store.addDataSourceRemoval({ id: 'gone', agentId: id, mountName: 'recipes', repoUrl: 'git@example.org:example-owner/recipes.git' });
    const order: string[] = [];
    const onVolume = target.execShellOnVolume.bind(target);
    target.execShellOnVolume = async (ref, script, opts) => { if (script.includes('recipes_deploy')) order.push('scrub'); return onVolume(ref, script, opts); };
    const start = target.start.bind(target);
    target.start = async (ref) => { order.push('start'); return start(ref); };

    const moved = await moveAgentToHost(deps, id, 'h2');
    expect(moved.state).toBe('RUNNING');
    expect(order).toEqual(['scrub', 'start']);
    expect(w.store.dataSourceRemovals(id)).toEqual([]);
  });

  it('a move rolled back after scrubbing its copy keeps the removal recorded for the source (HB-0317)', async () => {
    const { w, target, deps } = await crossDaemonWorld();
    const id = await seedRunningAgent(w);
    w.store.addDataSourceRemoval({ id: 'gone', agentId: id, mountName: 'recipes', repoUrl: 'git@example.org:example-owner/recipes.git' });
    let scrubbedCopy = false;
    const onVolume = target.execShellOnVolume.bind(target);
    target.execShellOnVolume = async (ref, script, opts) => { if (script.includes('recipes_deploy')) scrubbedCopy = true; return onVolume(ref, script, opts); };
    // The copy starts but never answers: the move is rolled back.
    target.status = async () => ({ phase: 'running', healthy: false });

    await expect(moveAgentToHost(deps, id, 'h2')).rejects.toThrow(/rolled back/);
    expect(scrubbedCopy).toBe(true);
    const agent = w.store.getAgent(id)!;
    expect(agent.hostId).toBe('h1');
    expect(agent.state).toBe('RUNNING');
    // The source's volume still holds the key: its next start must scrub it.
    expect(w.store.dataSourceRemovals(id).map((r) => r.id)).toEqual(['gone']);
  });

  it('a change owed to its next start: the new container has it, and an undone move still owes it (HB-0411)', async () => {
    const { w, deps } = await crossDaemonWorld();
    const id = await seedRunningAgent(w);
    await w.provider.stop(w.store.getAgent(id)!.runtimeRef!);
    w.store.setAgentState(id, 'STOPPED');
    w.store.setRebuildOnStart(id, '2026-11-05T00:00:00.000Z');
    const moved = await moveAgentToHost(deps, id, 'h2');
    expect(moved.rebuildOnStart).toBeUndefined();

    const back = await crossDaemonWorld();
    const id2 = await seedRunningAgent(back.w);
    await back.w.provider.stop(back.w.store.getAgent(id2)!.runtimeRef!);
    back.w.store.setAgentState(id2, 'STOPPED');
    back.w.store.setRebuildOnStart(id2, '2026-11-05T00:00:00.000Z');
    // It fails after the new container was recorded, so only an undo can bring the mark back.
    back.w.store.setRebuildHookDue = () => { throw new Error('the last step failed'); };
    await expect(moveAgentToHost(back.deps, id2, 'h2')).rejects.toThrow(/rolled back/);
    expect(back.w.store.getAgent(id2)!.hostId).toBe('h1');
    expect(back.w.store.getAgent(id2)!.rebuildOnStart).toBe('2026-11-05T00:00:00.000Z');
  });

  it('rolls back onto the source host when the target provision fails', async () => {
    const w = await makeWorld();
    w.store.insertHost({
      id: 'h2', ownerId: w.owner, kind: 'cloud', provider: 'mock', name: 'Runner',
      settings: {}, createdAt: 'now',
    });
    const target = new MockProvider({ failOn: 'provision' });
    const deps = {
      afterStart: () => {},
      store: w.store, operations: quietOperations(w.store), opsDoor: NO_OPS_DOOR, secrets: w.secrets, channel: channelStub,
      source: w.provider, target, sleep: async () => {},
    };
    const id = await seedRunningAgent(w);

    await expect(moveAgentToHost(deps, id, 'h2')).rejects.toThrow(/rolled back/);
    const agent = w.store.getAgent(id)!;
    expect(agent.hostId).toBe('h1');
    // The quiesced source was restarted — the move must not strand it stopped.
    expect(agent.state).toBe('RUNNING');
    expect((await w.provider.status(agent.runtimeRef!)).phase).toBe('running');
  });

  it('a source that did not come back after a failed move: failed, said so, and Start is open (HB-0416)', async () => {
    const w = await makeWorld();
    w.store.insertHost({ id: 'h2', ownerId: w.owner, kind: 'cloud', provider: 'mock', name: 'Runner', settings: {}, createdAt: 'now' });
    const target = new MockProvider({ failOn: 'provision' });
    const deps = { afterStart: () => {}, store: w.store, operations: quietOperations(w.store), opsDoor: NO_OPS_DOOR, secrets: w.secrets, channel: channelStub, source: w.provider, target, sleep: async () => {} };
    const id = await seedRunningAgent(w);
    const start = w.provider.start.bind(w.provider);
    w.provider.start = async () => { throw new Error('the port is taken'); };
    const err = await moveAgentToHost(deps, id, 'h2').catch((e: Error) => e);
    expect(String(err)).toMatch(/failed.*did not start again on .*stopped there.*Start.*Rebuild/);
    expect(String(err)).not.toMatch(/stays on|rolled back|Try again/);
    const op = w.store.listOperations([id], 1)[0]!;
    expect(op).toMatchObject({ kind: 'move-host', status: 'failed', outcome: expect.stringMatching(/did not start again/) });
    expect(op.recovery).toBeFalsy();
    expect(w.store.getAgent(id)).toMatchObject({ state: 'STOPPED', hostId: 'h1' });
    expect(w.store.activeOperationFor(id)).toBeUndefined();
    // It says why, on its card and in Alerts, not just in a toast.
    expect(w.store.getAgent(id)!.stateReason).toMatch(/move to Runner failed.*did not start again on .*press Start, or Rebuild/);
    const seen = await w.f.inject({ method: 'GET', url: `/v1/agents/${id}`, headers: as() });
    expect(seen.json().stateReason).toMatch(/did not start again/);
    // Nothing is held: the machine answers again, and Start starts it.
    w.provider.start = start;
    const r = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/start`, headers: as(), payload: {} });
    expect(r.statusCode, r.body).toBe(200);
    expect(w.store.getAgent(id)!.state).toBe('RUNNING');
    expect(w.store.getAgent(id)!.stateReason).toBeUndefined();
  });

  it('a move that failed on an agent left stopped says nothing: nobody expected it to run', async () => {
    const w = await makeWorld();
    w.store.insertHost({ id: 'h2', ownerId: w.owner, kind: 'cloud', provider: 'mock', name: 'Runner', settings: {}, createdAt: 'now' });
    const target = new MockProvider({ failOn: 'provision' });
    const deps = { afterStart: () => {}, store: w.store, operations: quietOperations(w.store), opsDoor: NO_OPS_DOOR, secrets: w.secrets, channel: channelStub, source: w.provider, target, sleep: async () => {} };
    const id = await seedRunningAgent(w);
    w.store.setAgentState(id, 'STOPPED');
    await moveAgentToHost(deps, id, 'h2').catch(() => {});
    expect(w.store.getAgent(id)).toMatchObject({ state: 'STOPPED', hostId: 'h1' });
    expect(w.store.getAgent(id)!.stateReason).toBeUndefined();
  });

  it('what a failed move said goes with a later move that works, and a Clear from Alerts does not hide the next one (HB-0416)', async () => {
    const w = await makeWorld();
    w.store.insertHost({ id: 'h2', ownerId: w.owner, kind: 'cloud', provider: 'mock', name: 'Runner', settings: {}, createdAt: 'now' });
    const bad = new MockProvider({ failOn: 'provision' });
    bad.daemonId = async () => 'daemon-target';
    w.provider.daemonId = async () => 'daemon-source';
    const id = await seedRunningAgent(w);
    const start = w.provider.start.bind(w.provider);
    w.provider.start = async () => { throw new Error('the port is taken'); };
    const deps = { afterStart: () => {}, store: w.store, operations: quietOperations(w.store), opsDoor: NO_OPS_DOOR, secrets: w.secrets, channel: channelStub, source: w.provider, target: bad, sleep: async () => {} };
    await moveAgentToHost(deps, id, 'h2').catch(() => {});
    expect(w.store.getAgent(id)!.stateReason).toMatch(/did not start again/);
    w.provider.start = start;
    // Cleared, then it happens again from RUNNING: the Clear does not cover the new one.
    w.store.setAgentAttentionAck(id, 'not-started');
    w.store.markNotStarted(id, 'made up: again');
    expect(w.store.getAgent(id)!.attentionAck ?? '').not.toContain('not-started');
    const good = new MockProvider();
    good.daemonId = async () => 'daemon-target';
    const moved = await moveAgentToHost({ ...deps, target: good }, id, 'h2');
    expect(moved).toMatchObject({ state: 'STOPPED', hostId: 'h2' });
    expect(moved.stateReason).toBeUndefined();
  });

  it('a state read that failed, and a source that did not come back: not "nothing was changed", and Rebuild is open (HB-0416)', async () => {
    const { w, deps } = await crossDaemonWorld();
    const id = await seedRunningAgent(w);
    const read = w.provider.exportStateToFile.bind(w.provider);
    w.provider.exportStateToFile = async () => { throw new Error('read failed'); };
    const start = w.provider.start.bind(w.provider);
    w.provider.start = async () => { throw new Error('the port is taken'); };
    const err = await moveAgentToHost(deps, id, 'h2').catch((e: Error) => e);
    expect(String(err)).toMatch(/did not start again on .*stopped there/);
    expect(String(err)).not.toMatch(/nothing was changed|Try again/);
    const op = w.store.listOperations([id], 1)[0]!;
    expect(op).toMatchObject({ kind: 'move-host', status: 'failed' });
    expect(op.recovery).toBeFalsy();
    expect(w.store.getAgent(id)).toMatchObject({ state: 'STOPPED', hostId: 'h1' });
    expect(w.store.getAgent(id)!.stateReason).toMatch(/did not start again on /);
    // The old container is the fault (a pruned image, a taken port): Start still
    // fails, and Rebuild, the cure, is not refused.
    w.provider.exportStateToFile = read;
    w.provider.start = start;
    const r = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/rebuild`, headers: as(), payload: {} });
    expect(r.statusCode, r.body).toBe(202);
    await vi.waitFor(() => expect(w.store.getAgent(id)!.state).toBe('RUNNING'), { timeout: 4000, interval: 20 });
  });

  it('a failed move leaves no operation that refuses Move or Delete either (HB-0416)', async () => {
    const { w, deps } = await crossDaemonWorld();
    const id = await seedRunningAgent(w);
    w.provider.exportStateToFile = async () => { throw new Error('read failed'); };
    w.provider.start = async () => { throw new Error('the runner is gone'); };
    await moveAgentToHost(deps, id, 'h2').catch(() => {});
    expect(operationRefusal(w.store, id)).toBeUndefined();
    const del = await w.f.inject({ method: 'DELETE', url: `/v1/agents/${id}`, headers: as() });
    expect(del.statusCode, del.body).not.toBe(409);
  });

  it('refuses two host rows that are the SAME daemon (aliased endpoints), volume untouched', async () => {
    const { w, target, deps } = await crossDaemonWorld();
    // The endpoints differ as strings (ssh://h vs ssh://h:22) but resolve to
    // one daemon — the trap that string-equality missed and that would purge
    // the moved volume. Both providers now report the same daemon id.
    target.daemonId = async () => 'daemon-source';
    const id = await seedRunningAgent(w, { memory: 'do-not-lose-me' });
    const oldRef = w.store.getAgent(id)!.runtimeRef!;
    await expect(moveAgentToHost(deps, id, 'h2')).rejects.toThrow(/same Docker daemon/);
    // Nothing was touched — still on the source, still running, memory intact.
    expect(w.store.getAgent(id)!.hostId).toBe('h1');
    expect((await w.provider.status(oldRef)).phase).toBe('running');
    expect(w.provider.stateStore.get(oldRef)?.toString()).toBe('do-not-lose-me');
  });

  it('refuses (without touching the agent) when a daemon can\'t be reached', async () => {
    const { w, target, deps } = await crossDaemonWorld();
    target.daemonId = async () => { throw new Error('daemon down'); };
    const id = await seedRunningAgent(w);
    await expect(moveAgentToHost(deps, id, 'h2')).rejects.toThrow(/didn't answer/);
    expect(w.store.getAgent(id)!.state).toBe('RUNNING'); // never quiesced
  });

  it('rollback leaves the agent STOPPED (not dual-polling) when the target can\'t be cleaned up', async () => {
    const { w, target, deps } = await crossDaemonWorld();
    const id = await seedRunningAgent(w);
    // Target boots but never becomes healthy → waitForHealthy throws; then the
    // rollback destroy also fails and the container is still running (phase
    // running), so restarting the source would dual-poll.
    target.status = async () => ({ phase: 'running', healthy: false });
    target.destroy = async () => { throw new Error('daemon hung'); };
    await expect(moveAgentToHost(deps, id, 'h2')).rejects.toThrow(/STOPPED to avoid two bots/);
    // Source NOT restarted — left stopped so an operator resolves the orphan.
    expect(w.store.getAgent(id)!.state).toBe('STOPPED');
  });

  it('refuses when the agent left the host its source provider was made for (2026-10-09)', async () => {
    const { w, target, deps } = await crossDaemonWorld();
    const id = await seedRunningAgent(w, { memory: 'precious-memory' });
    w.store.insertHost({ id: 'h3', ownerId: w.owner, kind: 'cloud', provider: 'mock', name: 'Third', settings: {}, createdAt: 'now' });
    // The route made `source` for h1; a move to h3 finished before this one took the lock.
    (w.store as any).db.prepare(`UPDATE agents SET host_id = 'h3' WHERE id = ?`).run(id);
    await expect(moveAgentToHost({ ...deps, sourceHostId: 'h1' }, id, 'h2')).rejects.toThrow(/moved to another machine meanwhile/);
    expect(w.store.getAgent(id)!.hostId).toBe('h3');
    expect(target.stateStore.size).toBe(0);
  });

  it('refuses states that are not RUNNING/STOPPED', async () => {
    const { w, deps } = await crossDaemonWorld();
    const id = await seedRunningAgent(w);
    (w.store as any).db.prepare(`UPDATE agents SET state = 'REBUILDING' WHERE id = ?`).run(id);
    await expect(moveAgentToHost(deps, id, 'h2')).rejects.toThrow(TransferError);
  });

  describe('the memory search key (2026-10-09)', () => {
    /** A stand-in for routes.ts's adapter: a new key per build, for the machine named. */
    const keys = (w: World) => {
      let n = 0;
      const synced: Array<Array<string | null>> = [];
      return {
        synced,
        credentialsFor: async (agentId: string, hostId?: string) => {
          w.store.setEmbedToken(agentId, `hash-${++n}`, hostId ?? null);
          return { baseUrl: 'http://door.example.org/v1', token: `t-${n}`, model: 'embeddinggemma' };
        },
        syncKeys: async (hosts: Array<string | null>) => { synced.push(hosts); },
      };
    };

    it('a move that rolls back gives the source its old key back, and both doors are told', async () => {
      const { w, target, deps } = await crossDaemonWorld();
      const id = await seedRunningAgent(w);
      w.store.setAgentEmbedMode(id, 'shared');
      w.store.setEmbedToken(id, 'hash-old', 'h1');
      w.store.commitEmbedToken(id);
      const embedder = keys(w);
      target.status = async () => ({ phase: 'stopped', healthy: false }); // never healthy → rollback
      await expect(moveAgentToHost({ ...deps, embedder }, id, 'h2')).rejects.toThrow(/rolled back/);
      expect(w.store.getAgent(id)!.hostId).toBe('h1');
      // Before: host h2 and the old key only as a "previous" one — the source's door
      // (which keeps only its own machine's keys) dropped the agent: 401 on every recall.
      expect(w.store.embedTokenRow(id)).toMatchObject({ tokenHash: 'hash-old', prevTokenHash: null, hostId: 'h1' });
      expect(embedder.synced).toEqual([['h1', 'h2']]);
    });

    it('a move that lands retires the old key (only the new one opens the door there)', async () => {
      const { w, deps } = await crossDaemonWorld();
      const id = await seedRunningAgent(w);
      w.store.setAgentEmbedMode(id, 'shared');
      w.store.setEmbedToken(id, 'hash-old', 'h1');
      w.store.commitEmbedToken(id);
      const embedder = keys(w);
      await moveAgentToHost({ ...deps, embedder }, id, 'h2');
      const row = w.store.embedTokenRow(id)!;
      expect(row.hostId).toBe('h2');
      expect(row.prevTokenHash).toBeNull();
      expect(row.tokenHash).not.toBe('hash-old');
      expect(embedder.synced).toEqual([]);
    });
  });
});

it('host move quiesces a stale STOPPED record before snapshot',async()=>{
 const w=await makeWorld();const id=await seedRunningAgent(w,{name:'Fixture',slug:'fixture',accountId:'fixturebot',botToken:'fixture-value'});
 const ref=w.store.getAgent(id)!.runtimeRef!;w.store.setAgentState(id,'STOPPED');
 w.store.insertHost({id:'h2',ownerId:w.owner,kind:'cloud',provider:'mock',name:'Fixture runner',settings:{},createdAt:'now'});
 const target=new MockProvider();w.provider.daemonId=async()=> 'fixture-source';target.daemonId=async()=> 'fixture-target';
 let copiedRunning=false;const exp=w.provider.exportState.bind(w.provider);
 w.provider.exportState=async r=>{copiedRunning=(await w.provider.status(r)).phase==='running';return exp(r);};
 try {
  await moveAgentToHost({ afterStart: () => {}, store:w.store,operations:quietOperations(w.store), opsDoor: NO_OPS_DOOR,secrets:w.secrets,channel:w.channel,source:w.provider,target,sleep:async()=>{}},id,'h2');
  expect(copiedRunning).toBe(false);
  expect(await w.provider.status(ref)).toMatchObject({phase:'absent'});
 } finally {await w.f.close();}
});

// From the 26th audit (2026-09-23): each test is the attack, or the failure, as reported.

const OWNER = 'o';

const H = { 'x-hatchabot-owner': OWNER };

describe('move-host with dropPin', () => {
  it('keeps the pin when the move is refused', async () => {
    const b = await box();
    b.store.insertHost({ id: 'h2', ownerId: OWNER, kind: 'cloud', provider: 'mock2', name: 'Laptop', settings: {}, createdAt: 'now' } as never);
    b.agent('pinned');
    b.store.setAgentImage('pinned', 'hatchabot-runtime:derived-media');
    markBusy('pinned');
    try {
      const r = await b.f.inject({ method: 'POST', url: '/v1/agents/pinned/move-host', headers: H, payload: { hostId: 'h2', dropPin: true } });
      expect(r.statusCode).toBe(409);
    } finally { clearBusy('pinned'); }
    expect(b.store.getAgent('pinned')!.image).toBe('hatchabot-runtime:derived-media');
  });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  setStepHookForTests(undefined);
  for (const w of worlds.splice(0)) await w.f.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('moving between machines on this Hatchabot (audit #081, #085, #086, #087)', () => {
  const runner = (w: World, n: string) => {
    w.store.insertHost({ id: `h${n}`, ownerId: w.owner, name: `Runner ${n}`, kind: 'cloud', provider: `mock${n}`, settings: {}, createdAt: 'now' });
    const p = new MockProvider();
    w.providers.set(`mock${n}`, p);
    return p;
  };
  const hasHookRun = (p: MockProvider) => p.execLog.some((c) => c[0] === 'sh' && String(c[1] ?? '').includes('on-rebuild.sh'));

  it('a move undone puts back the record of what the source runs: its AI source and model', async () => {
    const w = await world();
    const id = await seedRunningAgent(w);
    const base = { store: w.store, operations: quietOperations(w.store), opsDoor: NO_OPS_DOOR, secrets: w.secrets, channel: w.channel, provider: w.provider, sleep: async () => {} };
    await w.provider.provision(await buildRuntimeSpec(base, id));
    recordApplied(w.store, id);
    w.store.insertHost({ id: 'h2', ownerId: w.owner, name: 'Runner 2', kind: 'cloud', provider: 'mock2', settings: {}, createdAt: 'now' });
    w.store.insertAIProfile({ id: 'p2', ownerId: w.owner, name: 'Second source', vendor: 'anthropic', kind: 'api_key', model: 'claude-sonnet-4-6', secretRef: 'ai/p2', createdAt: 'now' });
    await w.secrets.put('ai/p2', 'made-up-second-credential');
    w.store.setAgentAIProfile(id, 'p2');
    const target = new MockProvider({ failOn: 'start' });
    await expect(moveAgentToHost({ afterStart: () => {}, ...base, source: w.provider, target }, id, 'h2')).rejects.toThrow(/rolled back/);
    expect(w.store.getAgent(id)).toMatchObject({ hostId: 'h1', state: 'RUNNING', aiProfileId: 'p2', appliedProfileId: 'p1', appliedModel: 'claude-opus-4-8' });
  });

  it('the machine a held move came from cannot be removed while Put back still needs it', async () => {
    const w = await world();
    const id = await seedRunningAgent(w);
    runner(w, '2');
    const target = runner(w, '3');
    w.store.setAgentHost(id, 'h2');
    const base = { afterStart: () => {}, store: w.store, operations: quietOperations(w.store), opsDoor: NO_OPS_DOOR, secrets: w.secrets, channel: w.channel, sleep: async () => {} };
    setStepHookForTests((_op, step) => { if (step === 'host-flipped') throw new SimulatedCrash(); });
    await expect(moveAgentToHost({ ...base, source: w.provider, target }, id, 'h3')).rejects.toBeInstanceOf(SimulatedCrash);
    setStepHookForTests(undefined);
    const op = w.store.listOperations([id])[0]!;
    const resume = { ...base, providerForHost: (h: string) => (w.store.getHost(h) ? (h === 'h3' ? target : w.provider) : undefined), answers: async () => false };
    await resumeMoveHost(resume, op.id);
    expect(w.store.getOperation(op.id)?.status).toBe('held');
    const removal = await w.f.inject({ method: 'DELETE', url: '/v1/hosts/h2', headers: as() });
    expect(removal.statusCode).toBe(409);
    expect(removal.json().error).toMatch(/move to or from this host is not over/);
    expect(w.store.getHost('h2')).toBeDefined();
    await recoverMoveHost(resume, op.id, 'put-back');
    expect(w.store.getOperation(op.id)?.status).toBe('rolled_back');
    expect(w.store.getAgent(id)).toMatchObject({ hostId: 'h2', state: 'RUNNING' });
    expect((await w.f.inject({ method: 'DELETE', url: '/v1/hosts/h3', headers: as() })).statusCode).toBe(200);
  });

  it('a drop-pin move a restart undid keeps its image pin', async () => {
    const w = await world();
    const id = await seedRunningAgent(w);
    w.store.setAgentImage(id, 'hatchabot-runtime:2026.7.1-2-plus-jq');
    const target = runner(w, '2');
    let reached!: () => void;
    const provisioning = new Promise<void>((r) => { reached = r; });
    // The process dies during the remote provision: this call never returns while it runs…
    let died!: (err: Error) => void;
    target.provision = async () => { reached(); return new Promise<never>((_, reject) => { died = reject; }); };
    const res = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/move-host`, headers: as(), payload: { hostId: 'h2', dropPin: true } });
    expect(res.statusCode).toBe(202);
    await provisioning;
    expect(w.store.getAgent(id)?.image).toBeUndefined(); // dropped for the move…
    clearBusy(id);
    newBootForTests();
    await w.routes!.resumeOperations();
    expect(w.store.listOperations([id])[0]?.status).toBe('rolled_back');
    expect(w.store.getAgent(id)).toMatchObject({ hostId: 'h1', state: 'RUNNING', image: 'hatchabot-runtime:2026.7.1-2-plus-jq' }); // …and back with it undone
    // …and ends with the process. Left pending, the app's close waited on it until Fastify's 10 s limit (HB-1860).
    died(new Error('the process ended'));
    await vi.waitFor(() => expect(w.store.getAgent(id)).toMatchObject({ hostId: 'h1', state: 'RUNNING', image: 'hatchabot-runtime:2026.7.1-2-plus-jq' }));
  });

  it('a drop-pin move that fails in one go keeps its pin, and one that lands drops it', async () => {
    const w = await world();
    const id = await seedRunningAgent(w);
    w.store.setAgentImage(id, 'hatchabot-runtime:2026.7.1-2-plus-jq');
    w.store.insertHost({ id: 'h2', ownerId: w.owner, name: 'Runner 2', kind: 'cloud', provider: 'mock2', settings: {}, createdAt: 'now' });
    w.providers.set('mock2', new MockProvider({ failOn: 'start' }));
    const failed = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/move-host?wait=1`, headers: as(), payload: { hostId: 'h2', dropPin: true } });
    expect(failed.statusCode).toBe(400);
    expect(w.store.getAgent(id)).toMatchObject({ hostId: 'h1', image: 'hatchabot-runtime:2026.7.1-2-plus-jq' });
    w.providers.set('mock2', new MockProvider());
    const moved = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/move-host?wait=1`, headers: as(), payload: { hostId: 'h2', dropPin: true } });
    expect(moved.statusCode).toBe(200);
    expect(w.store.getAgent(id)?.hostId).toBe('h2');
    expect(w.store.getAgent(id)?.image ?? null).toBeNull();
  });

  it('an agent moved while stopped stays stopped, and runs its rebuild hook when it is next started', async () => {
    vi.stubEnv('HATCHABOT_REBUILD_POLICY', 'manual');
    const w = await world();
    const id = await seedRunningAgent(w);
    const ref = w.store.getAgent(id)!.runtimeRef!;
    await w.provider.stop(ref);
    w.store.setAgentState(id, 'STOPPED');
    const target = runner(w, '2');
    const moved = await moveAgentToHost({ afterStart: () => {}, store: w.store, operations: quietOperations(w.store), opsDoor: NO_OPS_DOOR, secrets: w.secrets, channel: w.channel, source: w.provider, target, sleep: async () => {} }, id, 'h2');
    expect(moved.state).toBe('STOPPED');
    expect(hasHookRun(target)).toBe(false);
    expect(w.store.getAgent(id)?.rebuildHookDue).toBeTruthy();
    expect((await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/start`, headers: as() })).statusCode).toBe(200);
    await vi.waitFor(() => expect(hasHookRun(target)).toBe(true));
    await vi.waitFor(() => expect(w.store.getAgent(id)?.rebuildHookDue).toBeUndefined());
  });

  it.each(['handoff', 'restart'])('a running move consumes an earlier obligation when the destination hook loses its reply (%s)', async cut => {
    const { w, target, deps } = await crossDaemonWorld();
    try {
      const id = await seedRunningAgent(w);
      const ref = w.store.getAgent(id)!.runtimeRef!;
      w.store.setRebuildHookDue(id, 'first move');
      const effects: string[] = [];
      const shell = target.execShell.bind(target);
      onShell(target, async (...args) => {
        if (!args[1].includes('300 bash')) return shell(...args);
        effects.push(args[0]);
        return { code: 255, stdout: '', stderr: 'fixture connection lost' };
      });
      let handed: Promise<void> | undefined;
      const moveDeps = { ...deps, afterStart: () => {
        handed = runOwedRebuildHook({ ...deps, provider: target }, id, ref, () => {}, 'h2');
      } };
      if (cut === 'restart') {
        setStepHookForTests((_op, step) => { if (step === 'settled') throw new SimulatedCrash(); });
        await expect(moveAgentToHost(moveDeps, id, 'h2')).rejects.toBeInstanceOf(SimulatedCrash);
        setStepHookForTests(undefined);
        newBootForTests();
        const op = w.store.listOperations([id])[0]!;
        await resumeMoveHost({ ...moveDeps, providerForHost: (host: string) => host === 'h2' ? target : w.provider }, op.id);
        expect(w.store.getOperation(op.id)?.status).toBe('succeeded');
      } else await moveAgentToHost(moveDeps, id, 'h2');
      expect(handed).toBeDefined();
      await handed;
      expect(effects).toEqual([target.runtimes.get(ref)!.instanceRef]);
      expect(w.store.listEvents([id]).filter(e => e.event === 'rebuild_hook.interrupted')).toHaveLength(1);
    } finally { await w.f.close(); }
  });

  it('a running agent moved runs its hook on the way, and owes nothing', async () => {
    const w = await world();
    const id = await seedRunningAgent(w);
    const target = runner(w, '2');
    await moveAgentToHost({ afterStart: () => {}, store: w.store, operations: quietOperations(w.store), opsDoor: NO_OPS_DOOR, secrets: w.secrets, channel: w.channel, source: w.provider, target, sleep: async () => {} }, id, 'h2');
    expect(hasHookRun(target)).toBe(true);
    expect(w.store.getAgent(id)?.rebuildHookDue).toBeUndefined();
  });
});

it('refuses a host move and full export before copying until member access cleanup settles', async () => {
  const { w, target } = await crossDaemonWorld();
  try {
    w.providers.set('runner-fixture', target);
    w.store.rawDb().prepare("UPDATE hosts SET provider = 'runner-fixture' WHERE id = 'h2'").run();
    const id = await seedRunningAgent(w);
    w.store.members.reserveAccess('grant', { agent_id: id, kind: 'telegram', bot_account: 'kitchenbot', sender_id: '50942',
      user_id: 'pending-guest', seat_id: 'pending-seat', generation: 0, source_user_id: null });
    const move = () => w.f.inject({ method: 'POST', headers: as(), url: `/v1/agents/${id}/move-host?wait=1`, payload: { hostId: 'h2' } });
    const download = () => w.f.inject({ method: 'GET', headers: as(), url: `/v1/agents/${id}/backup` });
    const copy = vi.spyOn(w.provider, 'exportStateToFile');
    for (const operation of [move, download]) {
      const answer = await operation();
      expect(answer.statusCode, answer.body).toBe(409);
      expect(answer.json().error).toMatch(/member's access is still being settled/);
      expect(w.store.getAgent(id)?.state).toBe('RUNNING');
      expect(copy).not.toHaveBeenCalled();
    }
    await w.routes!.resumeOperations();
    expect((await download()).statusCode).toBe(200);
    const moved = await move();
    expect(moved.statusCode, moved.body).toBe(200);
    expect(w.store.getAgent(id)?.hostId).toBe('h2');
  } finally { await w.f.close(); }
});

it.each(['host stop', 'host target copy', 'host commit', 'backup volume copy'])('%s refuses unlink during volume copy or stop with the source intact', async boundary => {
  const { w, target } = await crossDaemonWorld();
  try {
    w.providers.set('runner-fixture', target);
    w.store.rawDb().prepare("UPDATE hosts SET provider = 'runner-fixture' WHERE id = 'h2'").run();
    const id = await seedRunningAgent(w);
    const before = w.store.getAgent(id)!;
    const sender = '3000000000000000001';
    w.store.bindMemberIdentity(id, w.owner, 'discord', sender);
    const unlink = () => w.store.members.beginUnlink(w.owner, 'hatchabot');
    if (boundary === 'host commit') {
      setStepHookForTests((_op, step) => { if (step === 'target-started') unlink(); });
    } else if (boundary === 'host stop') {
      const stop = w.provider.stop.bind(w.provider);
      vi.spyOn(w.provider, 'stop').mockImplementationOnce(async (...args) => { await stop(...args); unlink(); });
    } else if (boundary === 'host target copy') {
      const copy = target.importStateFromFile.bind(target);
      vi.spyOn(target, 'importStateFromFile').mockImplementationOnce(async (...args) => { await copy(...args); unlink(); });
    } else {
      const copy = w.provider.exportStateToFile.bind(w.provider);
      vi.spyOn(w.provider, 'exportStateToFile').mockImplementationOnce(async (...args) => { await copy(...args); unlink(); });
    }
    const res = boundary.startsWith('host')
      ? await w.f.inject({ method: 'POST', headers: as(), url: `/v1/agents/${id}/move-host?wait=1`, payload: { hostId: 'h2' } })
      : await w.f.inject({ method: 'GET', headers: as(), url: `/v1/agents/${id}/backup` });
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json().error).toMatch(/member's access is still being settled/);
    expect(w.store.getAgent(id)).toMatchObject({ state: before.state, hostId: before.hostId, runtimeRef: before.runtimeRef });
    expect((await w.provider.status(before.runtimeRef!)).phase).toBe('running');
    expect(w.store.agentHold(id, 'download-stop')).toBeUndefined();
    expect(w.store.activeOperationFor(id)).toBeUndefined();
    if (boundary.startsWith('host')) expect(w.store.listOperations([id])[0]?.status).toBe('rolled_back');
  } finally { await w.f.close(); }
});

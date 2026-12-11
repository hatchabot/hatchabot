import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAgentRecord, runProvisionSteps } from '../src/orchestrator/provisioning/setup.js';
import { type World, as, seedRunningAgent } from './support/world.js';
import { worlds, world } from './helpers/trackedWorlds.js';
import { quietOperations } from './helpers/quietOperations.js';
import { NO_OPS_DOOR } from '../src/ops/opsServer.js';
import { DOCKER_HOLD, SETUP_PURGED } from '../src/orchestrator/coordination/dockerHold.js';

/** A first setup that fails part way: what it takes back (runProvisionSteps). The data is made up. */

afterEach(async () => { vi.restoreAllMocks(); for (const w of worlds.splice(0)) await w.f.close(); });

describe('a first setup that fails after its volume was made leaves nothing behind (audit #101)', () => {
  const provisionDeps = (w: World) => ({ store: w.store, operations: quietOperations(w.store), opsDoor: NO_OPS_DOOR, secrets: w.secrets, provider: w.provider, channel: w.channel, sleep: async () => {} });
  /** The provider makes its storage, then its seed fails: an ordinary rejected call, not a crash. */
  const failAfterStorage = (w: World) => {
    const provision = w.provider.provision.bind(w.provider);
    w.provider.provision = async (spec) => { await provision(spec); throw new Error('made-up seed failure after the volume'); };
  };

  it('the rollback purges the volume it made; Delete then has nothing left to find', async () => {
    const w = await world();
    const agent = createAgentRecord(w.store, { ownerId: w.owner, name: 'Made-up failed setup', aiProfileId: 'p1', hostId: 'h1' });
    w.store.setAgentWebOnly(agent.id, true);
    failAfterStorage(w);
    const made = w.provider.runtimeRefFor({ agentId: agent.id, slug: agent.slug });
    const result = await runProvisionSteps(provisionDeps(w), agent.id);
    expect(result.agent.state).toBe('FAILED');
    expect(w.provider.runtimes.get(made)?.purged).toBe(true);
    const del = await w.f.inject({ method: 'DELETE', url: `/v1/agents/${agent.id}`, headers: as() });
    expect(del.statusCode, del.body).toBe(200);
    expect(w.store.getAgent(agent.id)?.state).toBe('DELETED');
  });

  it('when the purge fails too, the agent keeps the ref, so Delete removes the volume', async () => {
    const w = await world();
    const agent = createAgentRecord(w.store, { ownerId: w.owner, name: 'Made-up stuck setup', aiProfileId: 'p1', hostId: 'h1' });
    w.store.setAgentWebOnly(agent.id, true);
    failAfterStorage(w);
    const made = w.provider.runtimeRefFor({ agentId: agent.id, slug: agent.slug });
    const destroy = w.provider.destroy.bind(w.provider);
    let refuse = true;
    w.provider.destroy = async (ref, opts) => { if (refuse) throw new Error('made-up docker hiccup'); return destroy(ref, opts); };
    expect((await runProvisionSteps(provisionDeps(w), agent.id)).agent.state).toBe('FAILED');
    expect(w.store.getAgent(agent.id)!.runtimeRef).toBe(made);
    expect(w.provider.runtimes.get(made)?.purged).toBe(false);
    refuse = false;
    expect((await w.f.inject({ method: 'DELETE', url: `/v1/agents/${agent.id}`, headers: as() })).statusCode).toBe(200);
    expect(w.provider.runtimes.get(made)?.purged).toBe(true);
  });

  it('when Docker is not up yet, a first setup fails before its volume is made and its purge fails too: it keeps the ref and the mark of its own failed first setup, so its Retry provisions it, never asking whether its volume is elsewhere (HB-1739 review 1 #1)', async () => {
    const w = await world();
    // Another agent's volume is on this Docker: the partial case, where an agent without its volume is held.
    await seedRunningAgent(w);
    const agent = createAgentRecord(w.store, { ownerId: w.owner, name: 'Made-up early setup', aiProfileId: 'p1', hostId: 'h1' });
    w.store.setAgentWebOnly(agent.id, true);
    const provision = w.provider.provision.bind(w.provider), destroy = w.provider.destroy.bind(w.provider);
    let down = true;
    w.provider.provision = async (spec) => { if (down) throw new Error('made-up: cannot connect to the Docker daemon'); return provision(spec); };
    w.provider.destroy = async (ref, opts) => { if (down) throw new Error('made-up: cannot connect to the Docker daemon'); return destroy(ref, opts); };
    const made = w.provider.runtimeRefFor({ agentId: agent.id, slug: agent.slug });
    expect((await runProvisionSteps(provisionDeps(w), agent.id)).agent.state).toBe('FAILED');
    expect(w.store.getAgent(agent.id)!.runtimeRef).toBe(made);
    expect(w.store.agentHold(agent.id, SETUP_PURGED)).toBeDefined();
    expect(await w.provider.volumesThere([made])).toEqual(new Set());
    // Docker is up now: its Retry is a first setup again.
    down = false;
    const asked = vi.spyOn(w.provider, 'volumesThere');
    expect((await runProvisionSteps(provisionDeps(w), agent.id)).agent.state).toBe('RUNNING');
    expect(asked).not.toHaveBeenCalled();
    expect(w.store.agentHold(agent.id, DOCKER_HOLD)).toBeUndefined();
    expect(w.store.agentHold(agent.id, SETUP_PURGED)).toBeUndefined();
  });

  it('a retry over an existing volume never purges it on a failure', async () => {
    const w = await world();
    const id = await seedRunningAgent(w);
    const ref = w.store.getAgent(id)!.runtimeRef!;
    w.store.setAgentState(id, 'FAILED', 'made-up earlier failure');
    failAfterStorage(w);
    expect((await runProvisionSteps(provisionDeps(w), id)).agent.state).toBe('FAILED');
    expect(w.provider.runtimes.get(ref)?.purged).toBe(false);
  });
});

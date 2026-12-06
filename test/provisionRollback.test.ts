import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAgentRecord, runProvisionSteps } from '../src/orchestrator/provisioning/setup.js';
import { type World, as, seedRunningAgent } from './support/world.js';
import { worlds, world } from './helpers/trackedWorlds.js';

/** A first setup that fails part way: what it takes back (runProvisionSteps). The data is made up. */

afterEach(async () => { vi.restoreAllMocks(); for (const w of worlds.splice(0)) await w.f.close(); });

describe('a first setup that fails after its volume was made leaves nothing behind (audit #101)', () => {
  const provisionDeps = (w: World) => ({ store: w.store, secrets: w.secrets, provider: w.provider, channel: w.channel, sleep: async () => {} });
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

import { recordChanges } from '../src/orchestrator/usage/modelLedger.js';
import { sourceDatabase } from './helpers/sourceDatabase.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { Store } from '../src/store/store.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { markBusy } from '../src/orchestrator/coordination/busy.js';
import { beginOperation, createOperationRecorder } from '../src/orchestrator/coordination/operations.js';
import { createSourceHolds, type SourceHolds } from '../src/orchestrator/lifecycle/sourceHolds.js';
import { createModelRuntime } from '../src/orchestrator/lifecycle/modelRuntime.js';
import {
  checkLocalServer, createAiSources, CURATED_ANTHROPIC_MODELS, keptLine, limitsSaid, switchSkips, usesSource,
  type AiSources, type KeptLine, type SwitchTally,
} from '../src/orchestrator/sources/aiSources.js';
import type { Agent, AIProfile } from '../src/domain/types.js';
import { eventLabel } from '../src/orchestrator/health/eventLabels.js';

/**
 * The AI sources service (HB-0808): bulk switches onto a source, a default
 * model applied to the agents on one, and a source's model list, driven as
 * the routes drive it but with no HTTP server. A real store on an in-memory
 * database and the real source holds; plain functions for what the service
 * asks of the agent settings service and of the setup and rebuild queue.
 */
const OWNER = 'user-owner';
const NEIGHBOUR = 'user-neighbour';
const DEFAULT = 'claude-opus-4-8';
const OTHER = 'claude-haiku-4-5';

interface World {
  store: Store;
  provider: MockProvider;
  holds: SourceHolds;
  sources: AiSources;
  /** What the service asked for, in order. */
  asked: string[];
  /** What it wrote on agents' timelines. */
  traced: Array<{ agentId?: string; event: string; detail: Record<string, unknown> }>;
  /** What the source-switch runtime check answers (and how long it waits). */
  runtime: { dropPin?: boolean; problem?: string; wait?: Promise<void> };
  /** What the subscription check answers per agent id, and what it waits for first. */
  tooOld: Map<string, string>;
  tooOldWait?: Promise<void>;
  /** Whether a rebuild is queued when asked. */
  rebuildQueued: boolean;
  agent(id: string, opts?: { name?: string; owner?: string; profile?: string; state?: 'RUNNING' | 'STOPPED'; model?: string; ops?: boolean }): Agent;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

/**
 * `realChecks`: the runtime checks are the agent settings service's own
 * (modelRuntime.ts) on the mock provider, so what each reads is what it
 * reads in the app; `runtime.wait` and `tooOldWait` come after the read.
 */
function world(store = new Store(new Database(':memory:')), opts: { realChecks?: boolean } = {}): World {
  const provider = new MockProvider();
  store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
  store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'Claude', vendor: 'anthropic', kind: 'api_key', model: DEFAULT, models: [OTHER], secretRef: 'ai/p1', createdAt: 'now' });
  store.insertAIProfile({ id: 'p2', ownerId: OWNER, name: 'Other key', vendor: 'anthropic', kind: 'api_key', model: DEFAULT, secretRef: 'ai/p2', createdAt: 'now' });
  const holds = createSourceHolds();
  const w = { store, provider, holds, asked: [] as string[], runtime: {} as World['runtime'], tooOld: new Map<string, string>(), rebuildQueued: true } as World;
  w.traced = [];
  w.sources = createAiSources({
    store,
    trace: (agentId) => (event, detail) => { w.traced.push({ agentId, event, detail }); },
    secretOf: async (ref) => `secret-for-${ref}`,
    providerFor: (hostId) => { if (hostId !== 'h1') throw new Error(`no host ${hostId}`); return provider; },
    agentGone: (id) => { const state = store.getAgent(id)?.state; return !state || state === 'DELETED' || state === 'DELETING'; },
    models: {
      ...(opts.realChecks ? (() => {
        const real = createModelRuntime({ store, providerFor: () => provider, inFlight: () => undefined, trace: () => () => {}, upWait: { tries: 1, everyMs: 0, sleep: async () => {}, stopped: () => false } });
        return {
          sourceSwitchRuntime: async (a: Agent, target: AIProfile, image?: string | null) => { const r = await real.sourceSwitchRuntime(a, target, image); await w.runtime.wait; return r; },
          subscriptionRuntimeCheck: async (a: Agent, p: AIProfile, model: string | null | undefined, rebuildOn?: string | null, runs?: string) => { const r = await real.subscriptionRuntimeCheck(a, p, model, rebuildOn, runs); await w.tooOldWait; return r; },
        };
      })() : {
        sourceSwitchRuntime: async () => { await w.runtime.wait; return { dropPin: w.runtime.dropPin, problem: w.runtime.problem }; },
        subscriptionRuntimeCheck: async (a: Agent) => { await w.tooOldWait; const problem = w.tooOld.get(a.id); return problem ? { problem } : {}; },
      }),
      applyModelToRuntime: async (agentId) => { w.asked.push(`apply ${agentId}`); return 'live'; },
      askToApply: (agentId) => { store.setAgentHold(agentId, 'model-apply', 'new ask'); w.asked.push(`ask ${agentId}`); },
      pushModelList: async (profileId) => { w.asked.push(`list ${profileId}`); },
    },
    detachClassIfDrifted: () => ({ detached: false }),
    withSourceHold: holds.withSourceHold,
    kickRebuild: (agentId, opts) => { w.asked.push(`rebuild ${agentId}${opts.checkpoint ? ' checkpoint' : ''}${opts.recoverOn ? ` recover-on ${opts.recoverOn}` : ''}`); return w.rebuildQueued; },
    oweRebuild: (agentId) => { w.asked.push(`owe ${agentId}`); },
    recoverAfterRebuild: (agentId) => { w.asked.push(`recover ${agentId}`); },
  });
  w.agent = (id, opts = {}) => {
    const name = opts.name ?? 'Kitchen';
    store.insertAgent({ id, ownerId: opts.owner ?? OWNER, name, slug: name.toLowerCase(), state: 'PROVISIONING', aiProfileId: opts.profile ?? 'p1', hostId: 'h1', persona: 'helps cook', sharedMemory: true, ...(opts.ops ? { ops: true } : {}), createdAt: 'now', updatedAt: 'now' });
    store.setAgentRuntimeRef(id, `ref-${id}`);
    store.setAgentState(id, 'RUNNING');
    if (opts.state === 'STOPPED') store.setAgentState(id, 'STOPPED');
    if (opts.model) store.setAgentModel(id, opts.model);
    return store.getAgent(id)!;
  };
  return w;
}

const tally = (): SwitchTally => ({ switched: 0, rebuilding: 0, atNextStart: 0, notRecovered: 0, classDetached: 0, skipped: [] });

describe('switchAgentToSource', () => {
  it('skips a target unshared by a second connection during the runtime check', async () => {
    const { store, open } = sourceDatabase();
    const w = world(store);
    const other = open();
    store.setAIProfileShared('p2', true);
    const agent = w.agent('a1', { owner: NEIGHBOUR, model: OTHER });
    let resume!: () => void;
    w.runtime.wait = new Promise(resolve => { resume = resolve; });
    const result = tally();
    const switching = w.sources.switchAgentToSource(agent, store.getAIProfile('p2')!, { rebuild: true }, result, []);
    other.setAIProfileShared('p2', false);
    resume();
    await switching;
    expect(result.switched).toBe(0);
    expect(result.skipped[0]?.reason).toMatch(/shared/);
    expect(other.getAgent(agent.id)).toMatchObject({ aiProfileId: 'p1', model: OTHER });
    expect(w.asked).toEqual([]);
  });

  it.each(['source', 'owner'])('keeps a newer %s choice committed during the switch', async change => {
    const { store, open } = sourceDatabase();
    const w = world(store);
    const agent = w.agent('a1');
    const target = store.getAIProfile('p2')!;
    store.setAIProfileShared(target.id, true);
    const other = open();
    const result = tally();
    const switching = w.sources.switchAgentToSource(agent, target, {}, result, []);
    if (change === 'source') {
      other.insertAIProfile({ ...target, id: 'p3' });
      other.setAgentAIProfile(agent.id, 'p3');
    } else {
      other.rawDb().prepare('UPDATE agents SET owner_id = ?, name = ? WHERE id = ?')
        .run(NEIGHBOUR, 'Renamed after handover', agent.id);
    }
    await switching;
    expect(result.switched).toBe(0);
    expect(result.skipped).toEqual([{ name: agent.name, reason: expect.stringMatching(/changed/) }]);
    expect(store.getAgent(agent.id)?.aiProfileId).toBe(change === 'source' ? 'p3' : 'p1');
  });

  it.each(['source', 'owner'])('skips an agent whose %s changed between the batch listing and its step', async change => {
    const { store, open } = sourceDatabase();
    const w = world(store);
    const listed = w.agent('a1');
    const target = store.getAIProfile('p2')!;
    store.setAIProfileShared(target.id, true);
    const other = open();
    if (change === 'source') {
      other.insertAIProfile({ ...target, id: 'p3' });
      other.setAgentAIProfile(listed.id, 'p3');
    } else {
      other.rawDb().prepare('UPDATE agents SET owner_id = ? WHERE id = ?').run(NEIGHBOUR, listed.id);
    }
    const result = tally();
    await w.sources.switchAgentToSource(listed, target, {}, result, []);
    expect(result.switched).toBe(0);
    expect(result.skipped).toEqual([{ name: listed.name, reason: expect.stringMatching(change === 'source' ? /source changed/ : /owner changed/) }]);
    expect(other.getAgent(listed.id)).toMatchObject(change === 'source' ? { aiProfileId: 'p3', ownerId: OWNER } : { aiProfileId: 'p1', ownerId: NEIGHBOUR });
  });

  it('holds the writer lock from the final sharing check through assignment', async () => {
    const { store, open } = sourceDatabase();
    const w = world(store);
    const other = open();
    store.setAIProfileShared('p2', true);
    const agent = w.agent('a1', { owner: NEIGHBOUR });
    const target = store.getAIProfile('p2')!;
    const read = store.getAIProfile.bind(store);
    const revoke = vi.fn(() => other.setAIProfileShared('p2', false));
    vi.spyOn(store, 'getAIProfile').mockImplementationOnce(id => {
      const profile = read(id);
      expect(() => revoke()).toThrow(/locked/);
      return profile;
    });
    const write = store.setAgentAIProfile.bind(store);
    const revokeAtWrite = vi.fn(() => other.setAIProfileShared('p2', false));
    vi.spyOn(store, 'setAgentAIProfile').mockImplementationOnce((...args) => {
      expect(() => revokeAtWrite()).toThrow(/locked/);
      return write(...args);
    });
    const result = tally();
    await w.sources.switchAgentToSource(agent, target, {}, result, []);
    expect(revoke).toHaveBeenCalledOnce();
    expect(revokeAtWrite).toHaveBeenCalledOnce();
    expect(result.switched).toBe(1);
    expect(other.getAgent(agent.id)?.aiProfileId).toBe('p2');
  });

  it.each(['default model', 'host', 'image', 'runtime'])('skips a source switch after the checked %s changes', async change => {
    const { store, open } = sourceDatabase();
    const w = world(store);
    const agent = w.agent('a1');
    const other = open();
    other.rawDb().prepare("UPDATE ai_profiles SET kind = 'subscription' WHERE id = 'p2'").run();
    const target = store.getAIProfile('p2')!;
    const result = tally();
    const switching = w.sources.switchAgentToSource(agent, target, {}, result, []);
    if (change === 'default model') other.setAIProfileModel(target.id, 'claude-opus-5-5');
    if (change === 'runtime') other.setAgentRuntimeRef(agent.id, 'replacement');
    if (change === 'image') other.setAgentImage(agent.id, 'fixture:replacement');
    if (change === 'host') {
      other.insertHost({ ...other.getHost('h1')!, id: 'h2' });
      other.rawDb().prepare("UPDATE agents SET host_id = 'h2' WHERE id = ?").run(agent.id);
    }
    await switching;
    expect(result).toMatchObject({ switched: 0, skipped: [{ reason: expect.stringMatching(/changed/) }] });
    expect(other.getAgent(agent.id)?.aiProfileId).toBe('p1');
  });

  // HB-1713 (review 1): a switch lands with a rebuild on the agent's own
  // image, the fleet default for one with no pin, so its check of a model
  // with an OpenClaw minimum reads that image, never the running container.
  // The fleet default tag moved to another image while the check waited (a
  // roll back, with no rebuild of the agent): the switch's rebuild would land
  // on an image nobody checked, so it is skipped. Before, it went through.
  it('skips a switch to a Claude plan whose fleet default image moved while the check waited', async () => {
    const { store, open } = sourceDatabase();
    const w = world(store, { realChecks: true });
    const agent = w.agent('a1');
    const other = open();
    other.rawDb().prepare("UPDATE ai_profiles SET kind = 'subscription', model = 'claude-opus-5-5' WHERE id = 'p2'").run();
    const target = store.getAIProfile('p2')!;
    let go!: () => void;
    w.runtime.wait = new Promise((resolve) => { go = resolve; });
    const result = tally();
    const switching = w.sources.switchAgentToSource(agent, target, {}, result, []);
    await new Promise((resolve) => setImmediate(resolve));
    w.provider.tags = [{ tag: w.provider.image, imageId: 'image-rolled-back' }];
    go();
    await switching;
    expect(result).toMatchObject({ switched: 0, skipped: [{ reason: expect.stringMatching(/runtime changed/) }] });
    expect(other.getAgent(agent.id)).toMatchObject({ aiProfileId: 'p1', runtimeRef: 'ref-a1' });
  });

  // What the switch's check read is the image, not the container: a rebuild
  // of the agent in place while it waited changes nothing it judged, so the
  // switch goes through, on a Claude plan as on an API key source (which
  // reads nothing). Before review 1, a plan source's switch was skipped.
  it.each(['a Claude plan', 'an API key'] as const)('switches an agent onto %s source though it was rebuilt in place while the check waited', async (kind) => {
    const { store, open } = sourceDatabase();
    const w = world(store, { realChecks: true });
    const agent = w.agent('a1');
    const other = open();
    if (kind === 'a Claude plan') other.rawDb().prepare("UPDATE ai_profiles SET kind = 'subscription', model = 'claude-opus-5-5' WHERE id = 'p2'").run();
    const target = store.getAIProfile('p2')!;
    let go!: () => void;
    w.runtime.wait = new Promise((resolve) => { go = resolve; });
    const result = tally();
    const switching = w.sources.switchAgentToSource(agent, target, {}, result, []);
    await new Promise((resolve) => setImmediate(resolve));
    beginOperation(createOperationRecorder(other, () => {}), 'rebuild', agent.id, { checkpoint: false }).done('Rebuilt.');
    go();
    await switching;
    expect(result).toMatchObject({ switched: 1, skipped: [] });
    expect(other.getAgent(agent.id)?.aiProfileId).toBe('p2');
  });

  it('skips a switch whose dropped pin was checked against a default changed on a second connection', async () => {
    const { store, open } = sourceDatabase();
    const w = world(store);
    const agent = w.agent('a1', { model: OTHER });
    const other = open();
    other.rawDb().prepare("UPDATE ai_profiles SET kind = 'subscription' WHERE id = 'p2'").run();
    other.setAIProfileModels('p2', [OTHER]);
    const target = store.getAIProfile('p2')!;
    // The pin is on the target's menu, but its runtime cannot run it there: the check passed the old default instead.
    w.runtime.dropPin = true;
    const result = tally();
    const switching = w.sources.switchAgentToSource(agent, target, {}, result, []);
    other.setAIProfileModel(target.id, 'claude-opus-5-5');
    await switching;
    expect(result).toMatchObject({ switched: 0, skipped: [{ reason: expect.stringMatching(/changed/) }] });
    expect(other.getAgent(agent.id)).toMatchObject({ aiProfileId: 'p1', model: OTHER });
  });

  it('moves the agent and holds the source it goes to until it is written', async () => {
    const w = world();
    const a = w.agent('a1');
    let open!: () => void;
    w.runtime.wait = new Promise<void>((r) => { open = r; });
    const t = tally();
    const going = w.sources.switchAgentToSource(a, w.store.getAIProfile('p2')!, {}, t, []);
    // The runtime check is waiting: the source may not be deleted meanwhile.
    expect(w.holds.sourceHeld('p2')).toBe(true);
    open();
    await going;
    expect(w.holds.sourceHeld('p2')).toBe(false);
    expect(w.store.getAgent('a1')!.aiProfileId).toBe('p2');
    expect(t).toMatchObject({ switched: 1, rebuilding: 0, skipped: [] });
    // No rebuild was asked for.
    expect(w.asked).toEqual([]);
  });

  it('takes no hold and changes nothing for an agent already on the source', async () => {
    const w = world();
    const a = w.agent('a1', { profile: 'p2' });
    const t = tally();
    await w.sources.switchAgentToSource(a, w.store.getAIProfile('p2')!, { rebuild: true }, t, []);
    expect(t.switched).toBe(0);
    expect(w.asked).toEqual([]);
  });

  it('skips a busy agent, a deleted one, and one the runtime check refuses, and says why', async () => {
    const w = world();
    const busy = w.agent('a1', { name: 'Busy' });
    markBusy('a1');
    const gone = w.agent('a2', { name: 'Gone' });
    w.store.setAgentState('a2', 'DELETING');
    const t = tally();
    const target = w.store.getAIProfile('p2')!;
    await w.sources.switchAgentToSource(busy, target, {}, t, []);
    await w.sources.switchAgentToSource(gone, target, {}, t, []);
    const refused = w.agent('a3', { name: 'Old' });
    w.runtime.problem = 'its OpenClaw is too old for that model';
    await w.sources.switchAgentToSource(refused, target, {}, t, []);
    expect(t.switched).toBe(0);
    expect(switchSkips(t.skipped)).toEqual([
      { name: 'Busy', reason: 'busy (a rebuild, a move or a backup) — switch it when that is done' },
      { name: 'Gone', reason: 'it was deleted' },
      { name: 'Old', reason: 'its OpenClaw is too old for that model' },
    ]);
    expect(w.store.getAgent('a1')!.aiProfileId).toBe('p1');
    expect(w.store.getAgent('a3')!.aiProfileId).toBe('p1');
    w.store.rawDb().prepare('UPDATE agents SET owner_id = ? WHERE id = ?').run(NEIGHBOUR, refused.id);
    expect(switchSkips(t.skipped).at(-1)).toEqual({ name: 'Old', reason: 'Its runtime could not use that source. Ask the agent’s owner for details.' });
  });

  it("refuses another account's agent on a machine-login source, and the manager on a local model", async () => {
    const w = world();
    w.store.insertAIProfile({ id: 'login', ownerId: OWNER, name: 'Machine login', vendor: 'anthropic', kind: 'subscription', model: DEFAULT, createdAt: 'now' });
    w.store.insertAIProfile({ id: 'local', ownerId: OWNER, name: 'Local', vendor: 'local', kind: 'api_key', model: 'llama3', baseUrl: 'http://172.17.0.1:11434/v1', createdAt: 'now' });
    const theirs = w.agent('a1', { name: 'Theirs', owner: NEIGHBOUR });
    const t = tally();
    await w.sources.switchAgentToSource(theirs, w.store.getAIProfile('login')!, {}, t, []);
    const ops = w.agent('a2', { name: 'Manager', ops: true });
    await w.sources.switchAgentToSource(ops, w.store.getAIProfile('local')!, {}, t, []);
    expect(t.skipped).toEqual([
      { name: 'Theirs', reason: "a machine-login Max source can't run another account's agent" },
      { name: 'Manager', reason: "the Hatchabot agent can't use a local model" },
    ]);
  });

  it('drops a model pin the new source does not offer, and keeps one it does', async () => {
    const w = world();
    const pinned = w.agent('a1', { model: OTHER });
    await w.sources.switchAgentToSource(pinned, w.store.getAIProfile('p2')!, {}, tally(), []);
    expect(w.store.getAgent('a1')!.model).toBeUndefined();
    const kept = w.agent('a2', { name: 'Garden', profile: 'p2', model: DEFAULT });
    await w.sources.switchAgentToSource(kept, w.store.getAIProfile('p1')!, {}, tally(), []);
    expect(w.store.getAgent('a2')!.model).toBe(DEFAULT);
  });

  it('rebuilds a running agent now (checkpoint first, recovery after) and owes a stopped one its next start', async () => {
    const w = world();
    const running = w.agent('a1');
    const stopped = w.agent('a2', { name: 'Garden', state: 'STOPPED' });
    const t = tally();
    const target = w.store.getAIProfile('p2')!;
    const opts = { rebuild: true, checkpoint: true, recoverAfter: true };
    await w.sources.switchAgentToSource(running, target, opts, t, []);
    await w.sources.switchAgentToSource(stopped, target, opts, t, []);
    // The recovery is kept with the rebuild's record too, for a restart before it runs (HB-0832).
    expect(w.asked).toEqual(['rebuild a1 checkpoint recover-on p2', 'recover a1', 'owe a2']);
    // The stopped one's next start is a plain rebuild: its recovery does not run, and is counted.
    expect(t).toMatchObject({ switched: 2, rebuilding: 1, atNextStart: 1, notRecovered: 1 });
  });

  it('chains no recovery when the rebuild was not queued', async () => {
    const w = world();
    w.rebuildQueued = false;
    const t = tally();
    await w.sources.switchAgentToSource(w.agent('a1'), w.store.getAIProfile('p2')!, { rebuild: true, recoverAfter: true }, t, []);
    expect(w.asked).toEqual(['rebuild a1 recover-on p2']);
    expect(t).toMatchObject({ switched: 1, rebuilding: 0, notRecovered: 1 });
  });
});

describe('applyDefaultModel', () => {
  it('uses the menu and membership committed just before apply takes the writer lock', async () => {
    const { store, open } = sourceDatabase();
    const w = world(store);
    const other = open();
    const agent = w.agent('a1', { model: OTHER });
    const source = store.getAIProfile('p1')!;
    other.setAIProfileModel('p2', 'destination default');
    const transact = store.transact.bind(store);
    vi.spyOn(store, 'transact').mockImplementationOnce((work, mode) => {
      other.setAIProfileModels(source.id, ['new extra']);
      other.setAgentAIProfile(agent.id, 'p2');
      return transact(work, mode);
    });
    const result = await w.sources.applyDefaultModel(source, OWNER, { model: 'new default', models: [OTHER], apply: [agent.id] }, (source, before) => {
      recordChanges(store, before, { by: 'owner', via: 'app', source });
    });
    expect(other.listModelChanges({ ownerId: OWNER, agentId: agent.id })).toEqual([]);
    expect(result).toMatchObject({ applied: 0, held: 0 });
    expect(other.getAgent(agent.id)).toMatchObject({ aiProfileId: 'p2', model: OTHER });
    expect(other.getAIProfile(source.id)?.models).toEqual(['new default', 'new extra']);
    expect(w.asked).toEqual(['list p1']);
  });

  it('excludes a competing writer from the final membership and menu decision through the writes', async () => {
    const { store, open } = sourceDatabase();
    const w = world(store);
    const other = open();
    const agent = w.agent('a1', { model: OTHER });
    const source = store.getAIProfile('p1')!;
    const write = store.setAgentModel.bind(store);
    vi.spyOn(store, 'setAgentModel').mockImplementationOnce((...args) => {
      expect(() => other.setAgentAIProfile(agent.id, 'p2')).toThrow(/locked/);
      return write(...args);
    });
    const result = await w.sources.applyDefaultModel(source, OWNER, { model: 'new default', apply: [agent.id] }, () => {});
    expect(result).toMatchObject({ applied: 1 });
    expect(other.getAgent(agent.id)?.model).toBeUndefined();
  });

  it('holds a selected agent and a shared follower whose checked runtimes were replaced', async () => {
    const { store, open } = sourceDatabase();
    const w = world(store);
    const other = open();
    store.rawDb().exec("UPDATE ai_profiles SET kind = 'subscription', shared = 1 WHERE id = 'p1'");
    const selected = w.agent('a1');
    const follower = w.agent('a2', { name: 'Follower', owner: NEIGHBOUR });
    const source = store.getAIProfile('p1')!;
    const transact = store.transact.bind(store);
    vi.spyOn(store, 'transact').mockImplementationOnce((work, mode) => {
      for (const a of [selected, follower]) other.setAgentRuntimeRef(a.id, 'replacement-' + a.id);
      return transact(work, mode);
    });
    const result = await w.sources.applyDefaultModel(source, OWNER, { model: 'claude-opus-5-5', apply: [selected.id] }, () => {});
    expect(result).toMatchObject({ applied: 0, held: 1, othersHeld: 1, othersRechecked: 1, notSwitched: [{ id: selected.id, why: 'recheck' }] });
    for (const a of [selected, follower]) expect(other.getAgent(a.id)?.model).toBe(DEFAULT);
    expect(store.agentHold(selected.id, 'model-apply')).toBeUndefined();
  });

  // HB-1713 (the runtime replaced in place): a selected agent with no image
  // of its own is rebuilt, onto a fleet default changed meanwhile, while the
  // checks of a model with an OpenClaw minimum read its running container
  // (its rebuild asked for then, or one under way when they began that ends
  // during them, or is not over yet): its row keeps the same host, image and
  // runtime name, and only its rebuild's operation says the container checked
  // is not what it runs. It is held on what it runs, as one whose runtime name
  // changed is. Before, it followed the new default on a check of a container
  // that no longer runs.
  it.each(['asked for', 'ending', 'still under way'] as const)('holds a selected agent whose runtime was rebuilt in place, a rebuild %s while the checks waited', async (when) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-12T12:00:00Z'));
    try {
      const { store, open } = sourceDatabase();
      const w = world(store, { realChecks: true });
      const other = open();
      store.rawDb().exec("UPDATE ai_profiles SET kind = 'subscription' WHERE id = 'p1'");
      const selected = w.agent('a1');
      const operations = createOperationRecorder(other, () => {});
      const underWay = when !== 'asked for' ? beginOperation(operations, 'rebuild', selected.id, { checkpoint: false }) : undefined;
      underWay?.start();
      vi.setSystemTime(new Date('2026-10-12T12:00:05Z'));
      let go!: () => void;
      w.tooOldWait = new Promise((resolve) => { go = resolve; });
      const applying = w.sources.applyDefaultModel(store.getAIProfile('p1')!, OWNER, { model: 'claude-opus-5-5', apply: [selected.id] }, () => {});
      await Promise.resolve();
      vi.setSystemTime(new Date('2026-10-12T12:00:10Z'));
      if (when === 'ending') underWay!.done('Rebuilt.');
      else if (when === 'asked for') beginOperation(operations, 'rebuild', selected.id, { checkpoint: false }).done('Rebuilt.');
      go();
      // Said as its runtime changed during the check, not as too old for the model (HB-1763 (4)).
      expect(await applying).toMatchObject({ applied: 0, held: 1, notSwitched: [{ id: selected.id, reason: expect.stringMatching(/runtime changed/), why: 'recheck' }] });
      expect(other.getAgent(selected.id)).toMatchObject({ model: DEFAULT, runtimeRef: 'ref-a1' });
    } finally { vi.useRealTimers(); }
  });

  // HB-1713 review 1: only a check that read the container is judged by a
  // remake. On a Claude plan source, a model with no OpenClaw minimum is
  // checked against no runtime, so a rebuild queued (the sweep's, after the
  // fleet default changed) changes nothing it judged: the ticked agent
  // follows the new default and another account's follower is left
  // unpinned. Before, both were held, and the follower was pinned to a model
  // its owner never chose.
  it('applies a model with no OpenClaw minimum on a Claude plan to agents with a rebuild queued, and pins no other account\'s follower', async () => {
    const { store, open } = sourceDatabase();
    const w = world(store, { realChecks: true });
    const other = open();
    store.rawDb().exec("UPDATE ai_profiles SET kind = 'subscription', shared = 1 WHERE id = 'p1'");
    const ticked = w.agent('a1', { name: 'Ticked' });
    const follower = w.agent('n1', { name: 'Neighbours', owner: NEIGHBOUR });
    const operations = createOperationRecorder(other, () => {});
    for (const a of [ticked, follower]) beginOperation(operations, 'rebuild', a.id, { checkpoint: false });
    expect(await w.sources.applyDefaultModel(store.getAIProfile('p1')!, OWNER, { model: 'claude-sonnet-5', apply: [ticked.id] }, () => {}))
      .toMatchObject({ applied: 1, held: 0 });
    expect(other.getAgent(ticked.id)?.model).toBeUndefined();
    expect(other.getAgent(follower.id)?.model).toBeUndefined();
    expect(w.traced.filter((t) => t.event === 'model.held_on_default_change')).toEqual([]);
  });

  // Nor is a check judged by an operation that keeps the container: a
  // snapshot restored, or an app installed, while it read the container.
  it.each([['a snapshot restore', 'restore-snapshot'], ['an app install', 'app-install']] as const)('switches a selected agent on a Claude plan though %s ran while the checks waited', async (_said, kind) => {
    const { store, open } = sourceDatabase();
    const w = world(store, { realChecks: true });
    const other = open();
    store.rawDb().exec("UPDATE ai_profiles SET kind = 'subscription' WHERE id = 'p1'");
    const selected = w.agent('a1');
    let go!: () => void;
    w.tooOldWait = new Promise((resolve) => { go = resolve; });
    const applying = w.sources.applyDefaultModel(store.getAIProfile('p1')!, OWNER, { model: 'claude-opus-5-5', apply: [selected.id] }, () => {});
    await new Promise((resolve) => setImmediate(resolve));
    beginOperation(createOperationRecorder(other, () => {}), kind, selected.id, {}).start();
    go();
    expect(await applying).toMatchObject({ applied: 1, held: 0 });
    expect(other.getAgent(selected.id)?.model).toBeUndefined();
  });

  // An agent with no container is checked on the image it would be built
  // on; that image's tag moved to another image while the checks waited, so
  // it is held, as one whose runtime changed is (HB-1713 review 1).
  // Said as its runtime changed during the check, apart from a runtime too
  // old for the model, for the caller's agent and for another account's
  // follower held the same way (counted, and told on its timeline), HB-1763
  // (4). Before, both were filed under "too old".
  it('holds a selected agent with no container whose image moved while the checks waited', async () => {
    const { store } = sourceDatabase();
    const w = world(store, { realChecks: true });
    store.rawDb().exec("UPDATE ai_profiles SET kind = 'subscription', shared = 1 WHERE id = 'p1'");
    const selected = w.agent('a1');
    const follower = w.agent('n1', { name: 'Neighbours', owner: NEIGHBOUR });
    for (const a of [selected, follower]) store.rawDb().prepare('UPDATE agents SET runtime_ref = NULL WHERE id = ?').run(a.id);
    // Each check reads the image, then waits: the tag moves once both have read it.
    let go!: () => void, goFollower!: () => void;
    w.tooOldWait = new Promise((resolve) => { go = resolve; });
    const applying = w.sources.applyDefaultModel(store.getAIProfile('p1')!, OWNER, { model: 'claude-opus-5-5', apply: [selected.id] }, () => {});
    await new Promise((resolve) => setImmediate(resolve));
    w.tooOldWait = new Promise((resolve) => { goFollower = resolve; });
    go();
    await new Promise((resolve) => setImmediate(resolve));
    w.provider.tags = [{ tag: w.provider.image, imageId: 'image-rolled-back' }];
    goFollower();
    const out = await applying;
    expect(out).toMatchObject({ applied: 0, held: 1, notSwitched: [{ id: selected.id, reason: expect.stringMatching(/runtime changed/), why: 'recheck' }], othersHeld: 1, othersRechecked: 1 });
    expect(out).not.toHaveProperty('othersUnchecked');
    const told = w.traced.filter((t) => t.event === 'model.held_on_default_change');
    expect(told.map((t) => [t.agentId, t.detail])).toEqual([[follower.id, { kept: DEFAULT, to: 'claude-opus-5-5', why: 'recheck' }]]);
    expect(eventLabel('model.held_on_default_change', told[0]!.detail)).toBe(`kept on ${DEFAULT}: its runtime changed while its AI source's new default claude-opus-5-5 was being checked for it`);
  });

  // On a source that is not a Claude plan the check asks no runtime: a
  // rebuild under way decides nothing, and the selected agent follows.
  it('switches a selected agent on an API key source though a rebuild of it is under way', async () => {
    const { store, open } = sourceDatabase();
    const w = world(store, { realChecks: true });
    const other = open();
    const selected = w.agent('a1');
    beginOperation(createOperationRecorder(other, () => {}), 'rebuild', selected.id, { checkpoint: false }).start();
    expect(await w.sources.applyDefaultModel(store.getAIProfile('p1')!, OWNER, { model: 'claude-opus-5-5', apply: [selected.id] }, () => {}))
      .toMatchObject({ applied: 1, held: 0 });
  });

  // The control: a rebuild that ended before the checks began is the runtime they judged.
  it('switches a selected agent rebuilt before the checks began', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-12T12:00:00Z'));
    try {
      const { store, open } = sourceDatabase();
      const w = world(store, { realChecks: true });
      const other = open();
      store.rawDb().exec("UPDATE ai_profiles SET kind = 'subscription' WHERE id = 'p1'");
      const selected = w.agent('a1');
      beginOperation(createOperationRecorder(other, () => {}), 'rebuild', selected.id, { checkpoint: false }).done('Rebuilt.');
      vi.setSystemTime(new Date('2026-10-12T12:00:05Z'));
      expect(await w.sources.applyDefaultModel(store.getAIProfile('p1')!, OWNER, { model: 'claude-opus-5-5', apply: [selected.id] }, () => {}))
        .toMatchObject({ applied: 1, held: 0 });
      expect(other.getAgent(selected.id)?.model).toBeUndefined();
    } finally { vi.useRealTimers(); }
  });

  it('keeps a new model pin chosen through a second connection during apply', async () => {
    const { store, open } = sourceDatabase();
    const w = world(store);
    const other = open();
    const agent = w.agent('a1');
    const applying = w.sources.applyDefaultModel(store.getAIProfile('p1')!, OWNER, { model: 'new default', apply: [agent.id] }, () => {});
    other.setAgentModel(agent.id, OTHER);
    expect(await applying).toMatchObject({ applied: 0, notSwitched: [{ id: agent.id, why: 'changed' }] });
    expect(other.getAgent(agent.id)?.model).toBe(OTHER);
  });

  it('keeps the same pin saved again through a second connection during apply (HB-1713, HB-1709)', async () => {
    const { store, open } = sourceDatabase();
    const w = world(store);
    const other = open();
    const agent = w.agent('a1', { model: OTHER });
    const applying = w.sources.applyDefaultModel(store.getAIProfile('p1')!, OWNER, { model: 'new default', apply: [agent.id] }, () => {});
    // The same model, chosen again: only its revision on disk says it is newer than the apply.
    other.setAgentModel(agent.id, OTHER);
    expect(await applying).toMatchObject({ applied: 0, notSwitched: [{ id: agent.id, why: 'changed' }] });
    expect(other.getAgent(agent.id)?.model).toBe(OTHER);
  });

  it.each(['menu', 'apply request'])('rolls back the default, menu, pins and apply state after a failed %s', async failure => {
    const w = world();
    w.agent('a1', { name: 'Ticked', model: OTHER });
    w.agent('a2', { name: 'Held' });
    const profile = w.store.getAIProfile('p1')!;
    const generation = w.store.modelGeneration('a1');
    w.store.setAgentHold('a1', 'model-apply', 'previous ask');
    if (failure === 'apply request') w.store.rawDb().exec(`CREATE TEMP TRIGGER keep_ask BEFORE INSERT ON agent_holds
      WHEN NEW.kind = 'model-apply' BEGIN SELECT RAISE(ABORT, 'keep ask'); END`);
    else w.store.rawDb().exec(`CREATE TEMP TRIGGER keep_menu BEFORE UPDATE OF models ON ai_profiles
      BEGIN SELECT RAISE(ABORT, 'keep menu'); END`);
    await expect(w.sources.applyDefaultModel(profile, OWNER, { model: 'claude-sonnet-5', apply: ['a1'] }, () => {}))
      .rejects.toThrow(failure === 'menu' ? 'keep menu' : 'keep ask');
    expect(w.store.getAIProfile('p1')).toEqual(profile);
    expect(w.store.getAgent('a1')!.model).toBe(OTHER);
    expect(w.store.getAgent('a2')!.model).toBeUndefined();
    expect(w.store.agentHold('a1', 'model-apply')).toBe('previous ask');
    expect(w.store.modelGeneration('a1')).toBe(generation);
  });

  it('moves the ticked agents to the new default and holds the rest on what they run', async () => {
    const w = world();
    w.agent('a1', { name: 'Ticked', model: OTHER });
    w.agent('a2', { name: 'Held' });
    w.store.setAgentApplied('a2', 'p1', DEFAULT);
    const ledger: string[] = [];
    const out = await w.sources.applyDefaultModel(w.store.getAIProfile('p1')!, OWNER, { model: 'claude-sonnet-5', apply: ['a1'] }, (source, before) => { ledger.push(`${source}:${[...before.keys()].sort().join(',')}`); });
    expect(out).toMatchObject({ applied: 1, held: 1, live: 1, staged: 0, classDetached: 0 });
    expect('profile' in out && out.profile).not.toHaveProperty('secretRef');
    expect(w.store.getAgent('a1')!.model).toBeUndefined();
    expect(w.store.getAgent('a2')!.model).toBe(DEFAULT);
    const p = w.store.getAIProfile('p1')!;
    expect(p.model).toBe('claude-sonnet-5');
    // The held model stays on the menu, so its pin stays valid.
    expect(p.models).toEqual(expect.arrayContaining(['claude-sonnet-5', OTHER, DEFAULT]));
    expect(ledger).toEqual(['default-model:a1,a2', 'source-default:']);
    // The ticked agent's model is asked for with the writes (HB-0832), applied, then every agent on the source gets the list.
    expect(w.asked).toEqual(['ask a1', 'apply a1', 'list p1']);
  });

  it('holds a ticked agent whose OpenClaw is too old for the new default, and says so', async () => {
    const w = world();
    w.agent('a1', { name: 'Old' });
    w.tooOld.set('a1', 'needs OpenClaw 2026.9 or later');
    const out = await w.sources.applyDefaultModel(w.store.getAIProfile('p1')!, OWNER, { model: 'claude-sonnet-5', apply: ['a1'] }, () => {});
    expect(out).toMatchObject({ applied: 0, held: 1, notSwitched: [{ id: 'a1', name: 'Old', reason: 'needs OpenClaw 2026.9 or later' }] });
    expect(w.store.getAgent('a1')!.model).toBe(DEFAULT);
  });

  it("leaves another account's agents unnamed: a follower too old for the new default is pinned and counted", async () => {
    const w = world();
    w.store.setAIProfileShared('p1', true);
    w.agent('a1', { name: 'Theirs', owner: NEIGHBOUR });
    w.tooOld.set('a1', 'too old');
    const out = await w.sources.applyDefaultModel(w.store.getAIProfile('p1')!, OWNER, { model: 'claude-sonnet-5' }, () => {});
    expect(out).toMatchObject({ applied: 0, held: 0, othersHeld: 1 });
    expect(w.store.getAgent('a1')!.model).toBe(DEFAULT);
  });

  // A full list: the default and 15 more, the most a source holds (HB-0907).
  const FIFTEEN = Array.from({ length: 15 }, (_, i) => `claude-extra-${String(i + 1).padStart(2, '0')}`);
  const FIRST = FIFTEEN[0]!;
  const fullList = (w: World) => w.store.setAIProfileModels('p1', [DEFAULT, ...FIFTEEN]);

  it('a new default whose list, with the models kept for agents that stay on theirs, would hold over 16 is refused, and nothing changes (HB-0907)', async () => {
    const w = world();
    fullList(w);
    w.agent('a1', { name: 'Held' });
    w.store.setAgentApplied('a1', 'p1', DEFAULT);
    const before = w.store.getAIProfile('p1')!;
    const ledger: string[] = [];
    const out = await w.sources.applyDefaultModel(before, OWNER, { model: 'claude-new-1', models: ['claude-new-1', ...FIFTEEN], apply: [] }, (source) => { ledger.push(source); });
    expect(out).toEqual({ refused: 'menu-full', error: "This source's list would hold 17 models: the new default, 15 you chose and 1 kept for an agent that stays on its. A source holds 16: remove 1 from Also switchable, then save again." });
    expect(w.store.getAIProfile('p1')).toEqual(before);
    expect(w.store.getAgent('a1')!.model).toBeUndefined();
    expect(ledger).toEqual([]);
    expect(w.asked).toEqual([]);

    // Two agents kept on two models the list leaves off: counted, and said, as theirs.
    w.agent('a2', { name: 'Pinned', model: FIRST });
    expect(await w.sources.applyDefaultModel(before, OWNER, { model: 'claude-new-1', models: ['claude-new-1', ...FIFTEEN.slice(1)], apply: [] }, () => {})).toEqual({
      refused: 'menu-full',
      error: "This source's list would hold 17 models: the new default, 14 you chose and 2 kept for agents that stay on theirs. A source holds 16: remove 1 from Also switchable, then save again.",
    });
    expect(w.store.getAgent('a2')!.model).toBe(FIRST);

    // Kept models that fill the list alone: taking off what no agent keeps
    // is not enough, or there is nothing to take off.
    FIFTEEN.forEach((m, i) => w.agent(`k${i}`, { name: `Kept ${i}`, model: m }));
    expect(await w.sources.applyDefaultModel(before, OWNER, { model: 'claude-new-1', models: ['claude-new-1', 'claude-new-2', FIRST], apply: [] }, () => {})).toEqual({
      refused: 'menu-full',
      error: "This source's list would hold 18 models: the new default, 2 you chose and 15 kept for agents that stay on theirs. A source holds 16: remove 1 from Also switchable and tick more agents to follow the new default, then save again.",
    });
    expect(await w.sources.applyDefaultModel(before, OWNER, { model: 'claude-new-1', models: ['claude-new-1'], apply: [] }, () => {})).toEqual({
      refused: 'menu-full',
      error: "This source's list would hold 17 models: the new default and 16 kept for agents that stay on theirs. A source holds 16: tick more agents to follow the new default, then save again.",
    });
    expect(w.store.getAIProfile('p1')).toEqual(before);
  });

  it("models kept for other accounts' agents are said apart, and only what the caller can do is offered (HB-0907)", async () => {
    const w = world();
    w.store.setAIProfileShared('p1', true);
    fullList(w);
    const before = w.store.getAIProfile('p1')!;
    // Every model on the list is another account's agent's own.
    [DEFAULT, ...FIFTEEN].forEach((m, i) => w.agent(`n${i}`, { name: `Theirs ${i}`, owner: NEIGHBOUR, model: m }));
    expect(await w.sources.applyDefaultModel(before, OWNER, { model: 'claude-new-1', models: ['claude-new-1'], apply: [] }, () => {})).toEqual({
      refused: 'menu-full',
      error: "This source's list would hold 17 models: the new default and 16 kept for other accounts' agents. A source holds 16: choose as the new default a model already on the list, then save again.",
    });
    // One more the caller chose, that no agent stays on: that can come off too.
    expect(await w.sources.applyDefaultModel(before, OWNER, { model: 'claude-new-1', models: ['claude-new-1', 'claude-new-2'], apply: [] }, () => {})).toMatchObject({
      error: "This source's list would hold 18 models: the new default, 1 you chose and 16 kept for other accounts' agents. A source holds 16: remove 1 from Also switchable and choose as the new default a model already on the list, then save again.",
    });
    // Two models only the caller's agents stay on: theirs to tick.
    w.agent('a1', { name: 'Mine', model: 'claude-old-1' });
    w.agent('a2', { name: 'Mine too', model: 'claude-old-2' });
    expect(await w.sources.applyDefaultModel(before, OWNER, { model: 'claude-new-1', models: ['claude-new-1'], apply: [] }, () => {})).toMatchObject({
      error: "This source's list would hold 19 models: the new default, 2 kept for your agents that stay on theirs and 16 kept for other accounts' agents. A source holds 16: tick more of your agents to follow the new default and choose as the new default a model already on the list, then save again.",
    });
    // Over by more than the caller can free: only those accounts can.
    w.agent('n-extra', { name: 'Theirs more', owner: NEIGHBOUR });
    w.store.setAIProfileModels('p1', [DEFAULT, ...FIFTEEN, 'claude-their-1']);
    w.store.setAgentModel('n-extra', 'claude-their-1');
    expect(await w.sources.applyDefaultModel(w.store.getAIProfile('p1')!, OWNER, { model: 'claude-new-1', models: ['claude-new-1'], apply: ['a1', 'a2'] }, () => {})).toMatchObject({
      error: "This source's list would hold 18 models: the new default and 17 kept for other accounts' agents. A source holds 16, and 17 of these stay on it for other accounts' agents until those accounts move them to other models: ask them to, then save again.",
    });
    expect(w.store.getAIProfile('p1')!.model).toBe(DEFAULT);
    expect(w.store.getAgent('a1')!.model).toBe('claude-old-1');
  });

  it("models the caller chose that only their own agents stay on count as theirs to free, by ticking those agents; one too old to follow does not (HB-0907)", async () => {
    const w = world();
    w.store.setAIProfileShared('p1', true);
    fullList(w);
    FIFTEEN.forEach((m, i) => w.agent(`n${i}`, { name: `Theirs ${i}`, owner: NEIGHBOUR, model: m }));
    w.agent('a1', { name: 'Mine follower' }); // held on the old default
    w.agent('a2', { name: 'Mine pinned', model: 'claude-mine-1' });
    const before = w.store.getAIProfile('p1')!;
    expect(await w.sources.applyDefaultModel(before, OWNER, { model: 'claude-new-1', models: ['claude-new-1', DEFAULT, 'claude-mine-1'], apply: [] }, () => {})).toEqual({
      refused: 'menu-full',
      error: "This source's list would hold 18 models: the new default, 2 you chose and 15 kept for other accounts' agents. A source holds 16: remove 2 from Also switchable and tick more of your agents to follow the new default, then save again.",
    });
    // Doing just that fits.
    expect(await w.sources.applyDefaultModel(before, OWNER, { model: 'claude-new-1', models: ['claude-new-1'], apply: ['a1', 'a2'] }, () => {})).toMatchObject({ applied: 2 });
    expect(w.store.getAIProfile('p1')!.models).toHaveLength(16);

    // Ticked, but too old for the new default: held, and ticking it again frees nothing.
    const w2 = world();
    w2.store.setAIProfileShared('p1', true);
    fullList(w2);
    FIFTEEN.forEach((m, i) => w2.agent(`n${i}`, { name: `Theirs ${i}`, owner: NEIGHBOUR, model: m }));
    w2.agent('a1', { name: 'Mine old', model: 'claude-mine-1' });
    w2.tooOld.set('a1', 'needs OpenClaw 2026.9 or later');
    expect(await w2.sources.applyDefaultModel(w2.store.getAIProfile('p1')!, OWNER, { model: 'claude-new-1', models: ['claude-new-1', 'claude-mine-1'], apply: ['a1'] }, () => {})).toEqual({
      refused: 'menu-full',
      error: "This source's list would hold 17 models: the new default, 1 you chose and 15 kept for other accounts' agents. A source holds 16: choose as the new default a model already on the list, then save again.",
    });

    // Only the caller's own agents, every one ticked and too old to follow: nothing to tick, and it says what would help.
    const w3 = world();
    fullList(w3);
    [DEFAULT, ...FIFTEEN, 'claude-mine-2'].forEach((m, i) => { w3.agent(`o${i}`, { name: `Old ${i}`, model: m }); w3.tooOld.set(`o${i}`, 'too old'); });
    expect(await w3.sources.applyDefaultModel(w3.store.getAIProfile('p1')!, OWNER, { model: 'claude-new-1', models: ['claude-new-1'], apply: [DEFAULT, ...FIFTEEN, 'x'].map((_, i) => `o${i}`) }, () => {})).toEqual({
      refused: 'menu-full',
      error: "This source's list would hold 18 models: the new default and 17 kept for agents that stay on theirs. A source holds 16, and what is left stays on it for your agents too old to follow the new default: give them a newer runtime image first, then save again.",
    });
  });

  it('a list of 16 exactly, the kept model among them, is taken; a kept model chosen too counts once (HB-0907)', async () => {
    for (const chosen of [FIFTEEN.slice(1), [DEFAULT, ...FIFTEEN.slice(1)]]) {
      const w = world();
      fullList(w);
      w.agent('a1', { name: 'Held' });
      w.store.setAgentApplied('a1', 'p1', DEFAULT);
      const out = await w.sources.applyDefaultModel(w.store.getAIProfile('p1')!, OWNER, { model: 'claude-new-1', models: ['claude-new-1', ...chosen], apply: [] }, () => {});
      expect(out).toMatchObject({ applied: 0, held: 1 });
      const menu = w.store.getAIProfile('p1')!.models!;
      expect(menu).toHaveLength(16);
      expect(new Set(menu)).toEqual(new Set(['claude-new-1', DEFAULT, ...FIFTEEN.slice(1)]));
      expect(w.store.getAgent('a1')!.model).toBe(DEFAULT);
    }
  });

  it("another account's agent whose pin is cleared, or that joins the source, while the checks wait is held unless its check let it follow (HB-0907, HB-1342)", async () => {
    const w = world();
    w.store.setAIProfileShared('p1', true);
    w.agent('a1', { name: 'Mine' });
    w.agent('n1', { name: 'Theirs', owner: NEIGHBOUR, model: DEFAULT });
    w.agent('n2', { name: 'Current', owner: NEIGHBOUR, model: DEFAULT });
    w.agent('n3', { name: 'Elsewhere', owner: NEIGHBOUR, profile: 'p2' });
    w.tooOld.set('n1', 'too old');
    let go!: () => void;
    w.tooOldWait = new Promise((resolve) => { go = resolve; });
    const applying = w.sources.applyDefaultModel(w.store.getAIProfile('p1')!, OWNER, { model: 'claude-sonnet-5', apply: ['a1'] }, () => {});
    await Promise.resolve();
    // Their owner sets both back to follow the default, and moves a third onto this source.
    w.store.setAgentModel('n1', null);
    w.store.setAgentModel('n2', null);
    w.store.setAgentAIProfile('n3', 'p1');
    go();
    const out = await applying;
    // Too old for the new default: held on what it runs. Checked and current: it follows.
    // Joined meanwhile: checked as well, and it follows (HB-1342; was held unchecked, a pin its owner did not choose).
    expect(w.store.getAgent('n1')!.model).toBe(DEFAULT);
    expect(w.store.getAgent('n2')!.model).toBeUndefined();
    expect(w.store.getAgent('n3')!.model).toBeUndefined();
    expect(out).toMatchObject({ applied: 1, othersHeld: 1 });
  });

  it("an agent that joins the source while the checks wait is checked before it follows the new default, the caller's own and another account's (HB-1342)", async () => {
    const w = world();
    w.store.setAIProfileShared('p1', true);
    w.agent('a1', { name: 'Ticked' });
    w.agent('m2', { name: 'Joins', profile: 'p2' });
    w.agent('m3', { name: 'Joins old', profile: 'p2' });
    w.agent('m4', { name: 'Joins pinned', profile: 'p2' });
    w.agent('n4', { name: 'Theirs joins', owner: NEIGHBOUR, profile: 'p2' });
    w.agent('n5', { name: 'Theirs joins old', owner: NEIGHBOUR, profile: 'p2' });
    w.tooOld.set('m3', 'needs OpenClaw 2026.9 or later');
    w.tooOld.set('n5', 'too old');
    let go!: () => void;
    w.tooOldWait = new Promise((resolve) => { go = resolve; });
    const ledger: Array<[string, string[]]> = [];
    const applying = w.sources.applyDefaultModel(w.store.getAIProfile('p1')!, OWNER, { model: 'claude-sonnet-5', apply: ['a1'] }, (source, before) => { ledger.push([source, [...before.keys()].sort()]); });
    await Promise.resolve();
    // Moved onto this source while the checks wait.
    for (const id of ['m2', 'm3', 'm4', 'n4', 'n5']) w.store.setAgentAIProfile(id, 'p1');
    w.store.setAgentModel('m4', OTHER);
    go();
    const out = await applying;
    // Checked and able: it follows the new default. Too old: held on what it runs, and the caller is told why.
    expect(w.store.getAgent('m2')!.model).toBeUndefined();
    expect(w.store.getAgent('m3')!.model).toBe(DEFAULT);
    expect(w.store.getAgent('m4')!.model).toBe(OTHER);
    expect(w.store.getAgent('n4')!.model).toBeUndefined();
    expect(w.store.getAgent('n5')!.model).toBe(DEFAULT);
    expect(out).toMatchObject({ applied: 1, held: 1, othersHeld: 1, notSwitched: [{ id: 'm3', name: 'Joins old', reason: 'needs OpenClaw 2026.9 or later', why: 'runtime' }] });
    expect(out).not.toHaveProperty('othersUnchecked');
    // Their moves to the new default go in the ledger.
    expect(ledger).toEqual([['default-model', ['a1', 'm2', 'm3', 'm4']], ['source-default', ['n4', 'n5']]]);
    // The models the held ones stay on stay on the list.
    expect(w.store.getAIProfile('p1')!.models).toEqual(expect.arrayContaining(['claude-sonnet-5', OTHER, DEFAULT]));
  });

  it('one of the caller\'s that joins during the last round of checks, too late to be checked, is held on what it runs and named (HB-1342)', async () => {
    const w = world();
    w.agent('a1', { name: 'Ticked' });
    const queue = ['j1', 'j2', 'j3', 'j4', 'j5', 'j6'];
    for (const id of queue) w.agent(id, { name: `Joins ${id}`, profile: 'p2' });
    // Each check lets the next one move onto the source.
    const checked = new Set<string>();
    w.tooOld = new (class extends Map<string, string> { override get(k: string) { checked.add(k); return super.get(k); } })();
    w.tooOldWait = { then: (done: () => void) => { const next = queue.shift(); if (next) w.store.setAgentAIProfile(next, 'p1'); done(); } } as never;
    const out = await w.sources.applyDefaultModel(w.store.getAIProfile('p1')!, OWNER, { model: 'claude-sonnet-5', apply: ['a1'] }, () => {});
    const onIt = ['j1', 'j2', 'j3', 'j4', 'j5', 'j6'].filter((id) => w.store.getAgent(id)!.aiProfileId === 'p1');
    const late = onIt.filter((id) => !checked.has(id));
    expect(late.length).toBeGreaterThan(0);
    // Checked: it follows the new default. Not checked: held on what it runs, never following unchecked.
    for (const id of onIt) expect([id, w.store.getAgent(id)!.model]).toEqual([id, checked.has(id) ? undefined : DEFAULT]);
    expect(out).toMatchObject({ notSwitched: late.map((id) => ({ id, name: `Joins ${id}`, reason: 'it joined this source while the new default was applied, too late to be checked, so it stays on what it runs', why: 'late' })) });
  });

  it("another account's agent that joins during the last round is kept on its model and counted as never checked, apart from one too old (HB-1342 review)", async () => {
    const w = world();
    w.store.setAIProfileShared('p1', true);
    w.agent('a1', { name: 'Ticked' });
    w.agent('n8', { name: 'Theirs old', owner: NEIGHBOUR });
    w.tooOld.set('n8', 'too old');
    // Two checks a round (and two before them): n9 moves onto it during the last round's.
    const queue = ['j1', 'j2', 'j3', 'j4', 'j5', 'j6', 'j7', 'n9'];
    for (const id of queue) w.agent(id, { name: `Joins ${id}`, profile: 'p2', ...(id.startsWith('n') ? { owner: NEIGHBOUR } : {}) });
    w.tooOldWait = { then: (done: () => void) => { const next = queue.shift(); if (next) w.store.setAgentAIProfile(next, 'p1'); done(); } } as never;
    const out = await w.sources.applyDefaultModel(w.store.getAIProfile('p1')!, OWNER, { model: 'claude-sonnet-5', apply: ['a1'] }, () => {});
    expect(w.store.getAgent('n9')!.aiProfileId).toBe('p1');
    expect(w.store.getAgent('n9')!.model).toBe(DEFAULT);
    // Was: counted with the one too old, and the app said both were too old.
    expect(out).toMatchObject({ othersHeld: 2, othersUnchecked: 1 });
    // Each is told on its own timeline, with why (HB-1577): its owner did not make the change.
    expect(w.traced.filter((t) => t.event === 'model.held_on_default_change').map((t) => [t.agentId, t.detail])).toEqual(expect.arrayContaining([
      ['n8', { kept: DEFAULT, to: 'claude-sonnet-5', why: 'runtime' }],
      ['n9', { kept: DEFAULT, to: 'claude-sonnet-5', why: 'late' }],
    ]));
    expect(w.traced.filter((t) => t.event === 'model.held_on_default_change')).toHaveLength(2);
  });

  it('one not ticked, set back to follow the default while this applies, takes the new default after its own check; too old or too late, it is held and named (HB-1181)', async () => {
    const w = world();
    w.agent('a1', { name: 'Ticked' });
    for (const id of ['a2', 'a3', 'a4']) w.agent(id, { name: `Own ${id}`, model: OTHER });
    // In the order the apply reads them: the first is set back too late, the second in time, the third in time and too old.
    const [late, fine, old] = w.store.listAgents(OWNER).map((a) => a.id).filter((id) => id !== 'a1') as [string, string, string];
    w.tooOld.set(old, 'needs OpenClaw 2026.9 or later');
    // During the ticked one's check two are set back; during the first of their own checks, the one already passed over.
    const steps = [() => { w.store.setAgentModel(fine, null); w.store.setAgentModel(old, null); }, () => w.store.setAgentModel(late, null)];
    w.tooOldWait = { then: (done: () => void) => { steps.shift()?.(); done(); } } as never;
    const out = await w.sources.applyDefaultModel(w.store.getAIProfile('p1')!, OWNER, { model: 'claude-sonnet-5', apply: ['a1'] }, () => {});
    expect(out).toMatchObject({ applied: 2, held: 2 });
    expect((out as { notSwitched: Array<{ id: string; why: string }> }).notSwitched.map((n) => [n.id, n.why])).toEqual([[late, 'late'], [old, 'runtime']]);
    // The one in time follows the new default; the two held are pinned to what they ran. Was: all three pinned.
    expect(w.store.getAgent(fine)!.model).toBeUndefined();
    expect([late, old].map((id) => w.store.getAgent(id)!.model)).toEqual([DEFAULT, DEFAULT]);
    expect(w.store.getAIProfile('p1')!.model).toBe('claude-sonnet-5');
  });

  it('an agent being deleted is neither pinned nor switched, whoever it belongs to (HB-0907)', async () => {
    const w = world();
    w.store.setAIProfileShared('p1', true);
    w.agent('a1', { name: 'Going' });
    w.agent('a2', { name: 'Ticked going' });
    w.agent('n1', { name: 'Theirs going', owner: NEIGHBOUR });
    w.tooOld.set('n1', 'too old');
    for (const id of ['a1', 'a2', 'n1']) w.store.setAgentState(id, 'DELETING');
    const out = await w.sources.applyDefaultModel(w.store.getAIProfile('p1')!, OWNER, { model: 'claude-sonnet-5', apply: ['a2'] }, () => {});
    expect(out).toMatchObject({ applied: 0, held: 0 });
    expect(out).not.toHaveProperty('othersHeld');
    expect(['a1', 'a2', 'n1'].map((id) => w.store.getAgent(id)!.model)).toEqual([undefined, undefined, undefined]);
    expect(w.store.getAIProfile('p1')!.models).toEqual(['claude-sonnet-5', OTHER]);
  });

  it('an agent changed while the runtime checks wait is counted, and held, as it is when the writes begin (HB-0907)', async () => {
    const w = world();
    w.store.setAIProfileShared('p1', true);
    fullList(w);
    w.agent('n1', { name: 'Theirs', owner: NEIGHBOUR });
    w.tooOld.set('n1', 'too old');
    let go!: () => void;
    w.tooOldWait = new Promise((resolve) => { go = resolve; });
    const applying = w.sources.applyDefaultModel(w.store.getAIProfile('p1')!, OWNER, { model: 'claude-new-1', models: ['claude-new-1', ...FIFTEEN], apply: [] }, () => {});
    // Its owner picks a model on the list for it while its check waits: it is
    // held on that, which the list has, and that choice is not written over.
    await Promise.resolve();
    w.store.setAgentModel('n1', FIRST);
    go();
    const out = await applying;
    expect(out).toMatchObject({ applied: 0, held: 0 });
    expect(out).not.toHaveProperty('othersHeld');
    expect(w.store.getAgent('n1')!.model).toBe(FIRST);
    expect(w.store.getAIProfile('p1')!.models).toEqual(['claude-new-1', ...FIFTEEN]);
  });
  it('a list sent with the apply, as the app sends one, keeps a model added or taken off while the checks wait (HB-1340 review)', async () => {
    const w = world();
    w.store.setAIProfileModels('p1', [OTHER, 'claude-extra-03', 'claude-extra-04']);
    w.agent('a1', { name: 'Ticked' });
    let go!: () => void;
    w.tooOldWait = new Promise((resolve) => { go = resolve; });
    // The list as the editor showed it when Save was pressed, the new default first, one model taken off it there.
    const applying = w.sources.applyDefaultModel(w.store.getAIProfile('p1')!, OWNER,
      { model: 'claude-sonnet-5', models: ['claude-sonnet-5', OTHER, 'claude-extra-03'], apply: ['a1'] }, () => {});
    await Promise.resolve();
    // Meanwhile another edit adds a model and takes one off.
    w.store.setAIProfileModels('p1', [OTHER, 'claude-extra-04', 'claude-extra-01']);
    go();
    expect(await applying).toMatchObject({ applied: 1 });
    // Was: the list sent, written over the edit: claude-extra-01 lost and claude-extra-03 back.
    expect([...w.store.getAIProfile('p1')!.models!].sort()).toEqual(['claude-extra-01', 'claude-haiku-4-5', 'claude-sonnet-5']);
  });

  // HB-1713 (finding 8): the Apply dialog was opened on one list, and another
  // window changed the source's list before the dialog was sent, so the
  // record the request finds already has the change. The list the dialog
  // opened on (`modelsWas`) is what the merge starts from: the other window's
  // addition stays and its removal stays off. Before, the record read when
  // the request arrived was the baseline, and the older dialog's list was
  // written over the other window's edit.
  it.each(['added', 'taken off'] as const)('a model another window %s after the Apply dialog opened stays so (HB-1713)', async (change) => {
    const w = world();
    const opened = [OTHER, 'claude-extra-03', 'claude-extra-04'];
    w.store.setAIProfileModels('p1', opened);
    w.agent('a1', { name: 'Ticked' });
    // Another window, after the dialog opened and before it was sent.
    w.store.setAIProfileModels('p1', change === 'added' ? [...opened, 'claude-extra-05'] : [OTHER, 'claude-extra-03']);
    const out = await w.sources.applyDefaultModel(w.store.getAIProfile('p1')!, OWNER,
      { model: 'claude-sonnet-5', models: ['claude-sonnet-5', ...opened], modelsWas: opened, apply: ['a1'] }, () => {});
    expect(out).toMatchObject({ applied: 1 });
    const menu = [...w.store.getAIProfile('p1')!.models!].sort();
    expect(menu).toEqual(change === 'added'
      ? ['claude-extra-03', 'claude-extra-04', 'claude-extra-05', 'claude-haiku-4-5', 'claude-sonnet-5']
      : ['claude-extra-03', 'claude-haiku-4-5', 'claude-sonnet-5']);
  });

  it('a source deleted while the checks wait is answered as gone, with nothing written (HB-1340 review)', async () => {
    const w = world();
    w.agent('a1', { name: 'Ticked' });
    let go!: () => void;
    w.tooOldWait = new Promise((resolve) => { go = resolve; });
    const applying = w.sources.applyDefaultModel(w.store.getAIProfile('p1')!, OWNER, { model: 'claude-sonnet-5', models: ['claude-sonnet-5', OTHER], apply: ['a1'] }, () => {});
    await Promise.resolve();
    w.store.setAgentAIProfile('a1', 'p2');
    w.store.deleteAIProfile('p1');
    go();
    // Was: a TypeError after the writes (a 500).
    expect(await applying).toEqual({ refused: 'gone', error: 'This AI source was deleted while its new default was being applied: nothing was changed.' });
    expect(w.store.getAgent('a1')!.model).toBeUndefined();
  });

  it("an edit of the source while the checks wait is what the new default's list starts from, not the record it was given (HB-1340)", async () => {
    const w = world();
    w.store.setAIProfileShared('p1', true);
    w.agent('a1', { name: 'Ticked' });
    w.agent('a2', { name: 'Held' });
    w.agent('n1', { name: 'Theirs', owner: NEIGHBOUR, model: 'claude-extra-01' });
    let go!: () => void;
    w.tooOldWait = new Promise((resolve) => { go = resolve; });
    const applying = w.sources.applyDefaultModel(w.store.getAIProfile('p1')!, OWNER, { model: 'claude-sonnet-5', apply: ['a1'] }, () => {});
    await Promise.resolve();
    // The source is edited while the checks wait: another model added, and its default changed.
    w.store.setAIProfileModels('p1', [OTHER, 'claude-extra-01']);
    w.store.setAIProfileModel('p1', 'claude-extra-02');
    go();
    const out = await applying;
    expect(out).toMatchObject({ applied: 1, held: 1 });
    const p = w.store.getAIProfile('p1')!;
    // Was: the list it was given ([haiku]) written over the edit, and the held agent pinned to the default before it.
    expect(p.models).toEqual(expect.arrayContaining(['claude-sonnet-5', OTHER, 'claude-extra-01', 'claude-extra-02']));
    expect(w.store.getAgent('a2')!.model).toBe('claude-extra-02');
    // Another account's pin the edit put on the list is valid, so it stays theirs.
    expect(w.store.getAgent('n1')!.model).toBe('claude-extra-01');
    expect(out).not.toHaveProperty('othersHeld');
  });
});

describe('availableModels', () => {
  it('offers the curated Claude list when no running agent can be asked', async () => {
    const w = world();
    expect(await w.sources.availableModels(w.store.getAIProfile('p1')!, OWNER)).toEqual({ models: [...CURATED_ANTHROPIC_MODELS], source: 'curated' });
  });

  it("lists a local server's models, and says when it cannot be reached", async () => {
    const w = world();
    w.store.insertAIProfile({ id: 'local', ownerId: OWNER, name: 'Local', vendor: 'local', kind: 'api_key', model: 'llama3', baseUrl: 'http://172.17.0.1:11434/v1', createdAt: 'now' });
    const fetched: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => { fetched.push(url); return new Response(JSON.stringify({ models: [{ name: 'llama3' }, { name: 'qwen3' }] })); });
    expect(await w.sources.availableModels(w.store.getAIProfile('local')!, OWNER)).toEqual({ models: ['llama3', 'qwen3'] });
    expect(fetched).toEqual(['http://172.17.0.1:11434/api/tags']);
    vi.stubGlobal('fetch', async () => { throw new Error('refused'); });
    expect(await w.sources.availableModels(w.store.getAIProfile('local')!, OWNER)).toEqual({ models: [], error: "Couldn't reach the model server to list its models." });
  });

  it("lists an OpenAI key's chat models only, with the stored key", async () => {
    const w = world();
    w.store.insertAIProfile({ id: 'oa', ownerId: OWNER, name: 'OpenAI', vendor: 'openai', kind: 'api_key', model: 'gpt-5', secretRef: 'ai/oa', createdAt: 'now' });
    let auth = '';
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      auth = String((init.headers as Record<string, string>).authorization);
      return new Response(JSON.stringify({ data: [{ id: 'gpt-5' }, { id: 'text-embedding-3' }, { id: 'gpt-audio' }, { id: 'o3' }] }));
    });
    expect(await w.sources.availableModels(w.store.getAIProfile('oa')!, OWNER)).toEqual({ models: ['gpt-5', 'o3'] });
    expect(auth).toBe('Bearer secret-for-ai/oa');
  });

  it("lists every page of a Google key's models, each once, and says so when a later page cannot be read (HB-1129)", async () => {
    const w = world();
    w.store.insertAIProfile({ id: 'g', ownerId: OWNER, name: 'Gemini', vendor: 'google', kind: 'api_key', model: 'gemini-example-a', secretRef: 'ai/g', createdAt: 'now' });
    const chat = (name: string) => ({ name: `models/${name}`, supportedGenerationMethods: ['generateContent'] });
    const pages: Record<string, unknown> = {
      '': { models: [chat('gemini-example-a'), { name: 'models/embedding-example', supportedGenerationMethods: ['embedContent'] }], nextPageToken: 'page-two' },
      'page-two': { models: [chat('gemini-example-b'), chat('gemini-example-a')], nextPageToken: 'page-three' },
      'page-three': { models: [chat('gemini-example-c')] },
    };
    const asked: Array<string | null> = [];
    let failOn: string | undefined;
    vi.stubGlobal('fetch', async (url: string) => {
      const u = new URL(url);
      const token = u.searchParams.get('pageToken');
      asked.push(token);
      expect(u.searchParams.get('key')).toBe('secret-for-ai/g');
      if (failOn !== undefined && (token ?? '') === failOn) {
        if (failOn === 'page-three') throw new Error('The operation was aborted due to timeout');
        return new Response('{}', { status: 503 });
      }
      return new Response(JSON.stringify(pages[token ?? '']));
    });
    expect(await w.sources.availableModels(w.store.getAIProfile('g')!, OWNER)).toEqual({ models: ['gemini-example-a', 'gemini-example-b', 'gemini-example-c'] });
    expect(asked).toEqual([null, 'page-two', 'page-three']);
    // A list read only in part is not offered as the whole: Sync would take the rest off the menu.
    for (failOn of ['page-two', 'page-three']) {
      expect(await w.sources.availableModels(w.store.getAIProfile('g')!, OWNER)).toEqual({ models: [], error: expect.stringContaining('only in part') });
    }
    // The first page refused: no list, as before.
    failOn = '';
    expect(await w.sources.availableModels(w.store.getAIProfile('g')!, OWNER)).toEqual({ models: [] });
    // A server that never stops giving another page is asked a bounded number of times.
    asked.length = 0;
    failOn = undefined;
    vi.stubGlobal('fetch', async (url: string) => { asked.push(new URL(url).searchParams.get('pageToken')); return new Response(JSON.stringify({ models: [chat('gemini-example-a')], nextPageToken: 'again' })); });
    expect(await w.sources.availableModels(w.store.getAIProfile('g')!, OWNER)).toEqual({ models: [], error: expect.stringContaining('only in part') });
    expect(asked).toHaveLength(10);
  });
});

describe('the stateless rules', () => {
  it('usesSource: what an agent will use, or what its container still runs', () => {
    const base = { aiProfileId: 'p2', appliedProfileId: 'p1', state: 'RUNNING', runtimeRef: 'ref' } as Agent;
    expect(usesSource(base, 'p2')).toBe(true);
    expect(usesSource(base, 'p1')).toBe(true);
    expect(usesSource({ ...base, state: 'ARCHIVED' }, 'p1')).toBe(false);
    expect(usesSource({ ...base, runtimeRef: undefined }, 'p1')).toBe(false);
  });

  it('limitsSaid: the kept limits of a batch, in its order, and nothing when none were kept', async () => {
    const lines: Array<Promise<KeptLine | undefined>> = [
      keptLine({ id: 'k', name: 'Kitchen' }, Promise.resolve({ memoryPending: 'kept 2g until its rebuild', why: 'busy' })),
      keptLine({ id: 'g', name: 'Garden' }, Promise.resolve({})),
      keptLine({ id: 'o', name: 'Office' }, Promise.reject(new Error('never said'))),
    ];
    expect(limitsSaid(await Promise.all(lines), () => true)).toEqual({ memoryPending: ['Kitchen: kept 2g until its rebuild'], limitsKept: [{ name: 'Kitchen', why: 'busy' }] });
    expect(limitsSaid(await Promise.all(lines), () => false)).toEqual({});
  });

  it('checkLocalServer: a server that lists no models has none to run; one that lists others names them (HB-1130)', async () => {
    let tags: unknown = { models: [] };
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify(tags)));
    const empty = await checkLocalServer('http://172.17.0.1:11434/v1', 'llama3');
    expect(empty.ok).toBe(false);
    expect(!empty.ok && empty.error).toBe('That server has no models yet, so it cannot run "llama3". Pull one there first (Ollama: ollama pull llama3), then add the source.');
    tags = { models: [{ name: 'qwen3' }] };
    expect(await checkLocalServer('http://172.17.0.1:11434/v1', 'llama3')).toEqual({ ok: false, error: 'That server has no model "llama3". It offers: qwen3.' });
    tags = { models: [{ name: 'llama3' }] };
    expect(await checkLocalServer('http://172.17.0.1:11434/v1', 'llama3')).toEqual({ ok: true });
    // An answer that is not a model list says nothing either way: taken, as before.
    tags = {};
    expect(await checkLocalServer('http://172.17.0.1:11434/v1', 'llama3')).toEqual({ ok: true });
  });

  it('checkLocalServer: a model named with no tag is the one the server lists as its :latest, as Ollama serves it (HB-1339)', async () => {
    let tags: unknown = { models: [{ name: 'llama3:latest' }, { name: 'qwen3:8b' }] };
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify(tags)));
    expect(await checkLocalServer('http://172.17.0.1:11434/v1', 'llama3')).toEqual({ ok: true });
    expect(await checkLocalServer('http://172.17.0.1:11434/v1', 'llama3:latest')).toEqual({ ok: true });
    // Another tag is another model: Ollama would look for qwen3:latest, which this server lacks.
    expect(await checkLocalServer('http://172.17.0.1:11434/v1', 'qwen3')).toEqual({ ok: false, error: 'That server has no model "qwen3". It offers: llama3:latest, qwen3:8b.' });
    expect(await checkLocalServer('http://172.17.0.1:11434/v1', 'llama3:8b')).toEqual({ ok: false, error: 'That server has no model "llama3:8b". It offers: llama3:latest, qwen3:8b.' });
    // A namespaced name, the same rule.
    tags = { models: [{ name: 'made-up/helper:latest' }] };
    expect(await checkLocalServer('http://172.17.0.1:11434/v1', 'made-up/helper')).toEqual({ ok: true });
  });

  it("checkLocalServer refuses the machine's loopback without asking it", async () => {
    const r = await checkLocalServer('http://127.0.0.1:11434/v1', 'llama3');
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).toContain("points at this machine's loopback");
  });
});

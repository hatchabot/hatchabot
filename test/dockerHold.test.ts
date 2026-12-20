import { afterEach, describe, expect, it, vi } from 'vitest';
import { as, crashWorld, makeWorld, seedRunningAgent, type World } from './support/world.js';
import { applyReconcileRule, reconcileAgents, reconcileEventLog, RUNTIME_MISSING_REASON } from '../src/orchestrator/lifecycle/reconcile.js';
import { allowEmptyHere, copyingWords, copyOf, DOCKER_HOLD, dockerHoldOf, dockerHoldWords, EVENTS_KEPT, markFailedFirstSetups, SETUP_PURGED, volumeGoneWords, volumesUnansweredWords } from '../src/orchestrator/coordination/dockerHold.js';
import { renderRefusalOf, renderRefusedRecently } from '../src/orchestrator/coordination/renderRefusals.js';
import { createAgentRecord, provisionAgent, runProvisionSteps } from '../src/orchestrator/provisioning/setup.js';
import { ChannelSetupRequired } from '../src/channels/channel.js';
import { ProviderError } from '../src/domain/runtimeHost.js';
import { clearBusy, markBusy } from '../src/orchestrator/coordination/busy.js';
import { beginOperation, markInterrupted } from '../src/orchestrator/coordination/operations.js';
import { rebuildAgent } from '../src/orchestrator/provisioning/rebuild.js';
import { reapplyCurrentSettings } from '../src/orchestrator/provisioning/runtimeSpec.js';
import type { ProvisionDeps } from '../src/orchestrator/provisioning/provisionDeps.js';
import { eventLabel } from '../src/orchestrator/health/eventLabels.js';
import { quietOperations } from './helpers/quietOperations.js';
import { until } from './helpers/until.js';
import { NO_OPS_DOOR } from '../src/ops/opsServer.js';
import { hibernateAgent, wakeAgent, type HibernateDeps } from '../src/orchestrator/lifecycle/hibernate.js';
import { rollbackMarkPath, takeRollbackMark } from '../src/store/rollbackMark.js';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * HB-1733: a Docker that answers with none of this machine's agents is not
 * where they are. On a machine with two Dockers (Docker Engine, and Docker
 * Desktop opened on Linux), Hatchabot on the one without them found every
 * container gone: each agent "runtime missing… tap Retry", and a Retry made
 * an empty volume under its name, which the doctor and the nightly backup
 * then took for the agent's. Here the MockProvider is that Docker: the
 * agents' containers and volumes are gone from it (purged), as they are
 * from a Docker that never had them, and a restore or the move puts them
 * back (importState). The names and memories are made up.
 */
const closers: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const c of closers.splice(0)) await c(); });

async function house(): Promise<World> {
  const w = await makeWorld();
  closers.push(() => w.f.close());
  return w;
}
const send = (w: World, method: 'GET' | 'POST', url: string, payload?: unknown) =>
  w.f.inject({ method, url, headers: as(), ...(payload !== undefined ? { payload: payload as object } : {}) });
const refOf = (w: World, id: string) => w.store.getAgent(id)!.runtimeRef!;
/** The agents' Docker is not this one: their containers and volumes are not on it. */
async function onAnotherDocker(w: World, ...ids: string[]) {
  for (const id of ids) await w.provider.destroy(refOf(w, id), { purge: true });
}
const deps = (w: World): ProvisionDeps => ({ store: w.store, operations: quietOperations(w.store), opsDoor: NO_OPS_DOOR, secrets: w.secrets, provider: w.provider, channel: w.channel, sleep: async () => {} });
const reconcile = (w: World, context?: string) => reconcileAgents(w.store, w.providers, () => {}, { markedRunning: () => {}, dockerContext: () => context });
const HELD = /^Held: Hatchabot's Docker \(the docker context "desktop-linux"\) has none of this machine's agents, neither container nor volume, so they are likely on another Docker\. Set DOCKER_CONTEXT=<the context that has them> in \.env, then restart Hatchabot/;

describe('reconcile holds this machine\'s agents while its Docker has none of them (HB-1733)', () => {
  it('holds each live agent, naming the context asked and the move, in place of "runtime missing… tap Retry": stopped ones stay stopped, failed ones keep failed, with the words', async () => {
    const w = await house();
    const kitchen = await seedRunningAgent(w, { id: 'kitchen', slug: 'kitchen', accountId: 'kitchenbot', memory: 'pancakes on sundays' });
    const garden = await seedRunningAgent(w, { id: 'garden', slug: 'garden', accountId: 'gardenbot', memory: 'water the beans' });
    const porch = await seedRunningAgent(w, { id: 'porch', slug: 'porch', accountId: 'porchbot', memory: 'the porch light' });
    await w.provider.stop(refOf(w, garden));
    w.store.setAgentState(garden, 'STOPPED');
    // Marked by an older release's reconcile, on this same Docker.
    w.store.setAgentState(porch, 'FAILED', RUNTIME_MISSING_REASON);
    await onAnotherDocker(w, kitchen, garden, porch);
    const events: Array<[string, Record<string, unknown>]> = [];
    await reconcileAgents(w.store, w.providers, (e, d) => { events.push([e, d]); }, { markedRunning: () => {}, dockerContext: () => 'desktop-linux' });
    const words = dockerHoldWords('desktop-linux');
    expect(words).toMatch(HELD);
    expect(words).toContain('Retry, Start and Rebuild wait until then, so that no empty volume is made under its name here');
    expect(words).toContain('If its data is gone on purpose (its volume removed by hand), choose "Rebuild here, empty".');
    expect(w.store.getAgent(kitchen)).toMatchObject({ state: 'STOPPED', stateReason: words });
    expect(w.store.getAgent(garden)).toMatchObject({ state: 'STOPPED', stateReason: words });
    expect(w.store.getAgent(porch)).toMatchObject({ state: 'FAILED', stateReason: words });
    for (const id of [kitchen, garden, porch]) expect(dockerHoldOf(w.store, id)).toMatchObject({ context: 'desktop-linux' });
    expect(events.filter(([e]) => e === 'reconcile.docker_held').map(([, d]) => d.agentId)).toEqual([kitchen, garden, porch]);
    expect(events.some(([e]) => e === 'reconcile.runtime_missing')).toBe(false);
    expect(eventLabel('reconcile.docker_held', { context: 'desktop-linux', agents: 3 })).toMatch(/^held: Hatchabot's Docker \(the docker context "desktop-linux"\) has none of this machine's 3 agents/);
    // A sweep again changes nothing, and makes nothing.
    const made = vi.spyOn(w.provider, 'provision');
    await reconcile(w, 'desktop-linux');
    expect(w.store.getAgent(kitchen)).toMatchObject({ state: 'STOPPED', stateReason: words });
    expect(made).not.toHaveBeenCalled();
    // A step that did not know of the hold changed what shows (an older release's reconcile, after a
    // rollback that kept the row; an interrupted setup settled at a boot): the next sweep shows it again.
    w.store.setAgentState(garden, 'RUNNING');
    w.store.setAgentState(porch, 'FAILED', RUNTIME_MISSING_REASON);
    await reconcile(w, 'somewhere-else');
    expect(w.store.getAgent(garden)).toMatchObject({ state: 'STOPPED', stateReason: words });
    expect(w.store.getAgent(porch)).toMatchObject({ state: 'FAILED', stateReason: words });
    // The owner's view says it is held, for the page's "Rebuild here, empty".
    const listed = (await send(w, 'GET', '/v1/agents')).json() as Array<{ id: string; dockerHold?: unknown }>;
    expect(listed.find((a) => a.id === kitchen)?.dockerHold).toEqual({ context: 'desktop-linux' });
  });

  it('does not take the machine for another Docker while it has one of them: the one whose container alone is gone is missing as before, with Retry (the other is held by itself, HB-1739)', async () => {
    const w = await house();
    const kitchen = await seedRunningAgent(w, { id: 'kitchen', slug: 'kitchen', accountId: 'kitchenbot' });
    const garden = await seedRunningAgent(w, { id: 'garden', slug: 'garden', accountId: 'gardenbot' });
    await onAnotherDocker(w, kitchen);
    // The garden's container is gone, its volume kept.
    await w.provider.destroy(refOf(w, garden));
    await reconcile(w);
    expect(w.store.getAgent(garden)).toMatchObject({ state: 'FAILED', stateReason: RUNTIME_MISSING_REASON });
    expect(dockerHoldOf(w.store, garden)).toBeUndefined();
    expect(dockerHoldOf(w.store, kitchen)).toEqual(expect.objectContaining({ alone: true }));
    expect(w.store.getAgent(kitchen)?.stateReason).not.toBe(dockerHoldWords());
  });

  it('holds none while the Docker does not answer, and changes nothing', async () => {
    const w = await house();
    const kitchen = await seedRunningAgent(w, { id: 'kitchen', slug: 'kitchen', accountId: 'kitchenbot' });
    await onAnotherDocker(w, kitchen);
    w.provider.statusUnavailable = true;
    await reconcile(w);
    expect(w.store.getAgent(kitchen)).toMatchObject({ state: 'RUNNING' });
    expect(dockerHoldOf(w.store, kitchen)).toBeUndefined();
  });

  it('a first setup that failed, its volume purged, is no reason to hold, and is not held: its Retry is a first setup again', async () => {
    const w = await house();
    const porch = await seedRunningAgent(w, { id: 'porch', slug: 'porch', accountId: 'porchbot' });
    w.store.setAgentState(porch, 'FAILED', 'Setup failed: the agent did not pass its health check');
    await onAnotherDocker(w, porch);
    await reconcile(w);
    expect(dockerHoldOf(w.store, porch)).toBeUndefined();
    expect(w.store.getAgent(porch)).toMatchObject({ state: 'FAILED', stateReason: 'Setup failed: the agent did not pass its health check' });
  });

  it('an agent on a runner is not this machine\'s: its Docker having none of them holds nothing here', async () => {
    const w = await house();
    const kitchen = await seedRunningAgent(w, { id: 'kitchen', slug: 'kitchen', accountId: 'kitchenbot' });
    w.store.insertHost({ id: 'h2', ownerId: w.owner, kind: 'cloud', provider: 'mock', name: 'shed', settings: { dockerHost: 'ssh://made-up-shed' }, createdAt: 'now' });
    w.store.setAgentHost(kitchen, 'h2');
    await onAnotherDocker(w, kitchen);
    await reconcile(w);
    expect(dockerHoldOf(w.store, kitchen)).toBeUndefined();
  });
});

describe('while it holds, nothing makes a volume under its agents\' names (HB-1733)', () => {
  async function held() {
    const w = await house();
    const kitchen = await seedRunningAgent(w, { id: 'kitchen', slug: 'kitchen', accountId: 'kitchenbot' });
    const porch = await seedRunningAgent(w, { id: 'porch', slug: 'porch', accountId: 'porchbot' });
    w.store.setAgentState(porch, 'FAILED', RUNTIME_MISSING_REASON);
    await onAnotherDocker(w, kitchen, porch);
    await reconcile(w, 'desktop-linux');
    return { w, kitchen, porch, made: vi.spyOn(w.provider, 'provision'), words: dockerHoldWords('desktop-linux') };
  }

  it('Retry, Start, Rebuild, wake and Restore from the archive are refused with the hold\'s words', async () => {
    const { w, kitchen, porch, made, words } = await held();
    for (const [id, action] of [[porch, 'provision'], [kitchen, 'start'], [kitchen, 'rebuild']] as const) {
      const r = await send(w, 'POST', `/v1/agents/${id}/${action}`, {});
      expect(r.statusCode, `${action}: ${r.body}`).toBe(409);
      expect(r.json()).toEqual({ error: words, held: 'docker' });
    }
    w.store.setHibernated(kitchen, '2026-12-01T03:00:00.000Z');
    const wake = await send(w, 'POST', `/v1/agents/${kitchen}/wake`, {});
    expect(wake.json()).toEqual({ error: words, held: 'docker' });
    w.store.setHibernated(kitchen, null);
    w.store.setAgentState(kitchen, 'ARCHIVED');
    const restore = await send(w, 'POST', `/v1/agents/${kitchen}/restore`, {});
    expect(restore.statusCode).toBe(409);
    expect(restore.json()).toEqual({ error: words, held: 'docker' });
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    expect(made).not.toHaveBeenCalled();
    expect(await w.provider.volumesThere([refOf(w, kitchen), refOf(w, porch)])).toEqual(new Set());
  });

  it('a setup or rebuild that reaches it anyway (the boot\'s resumed one, the rebuild policy\'s, a start\'s) makes nothing, and says why', async () => {
    const { w, kitchen, porch, made, words } = await held();
    const setup = await runProvisionSteps(deps(w), porch);
    expect(setup.agent).toMatchObject({ state: 'FAILED', stateReason: words });
    const rebuilt = await rebuildAgent(deps(w), kitchen);
    expect(rebuilt).toMatchObject({ state: 'STOPPED', stateReason: words });
    await expect(reapplyCurrentSettings(deps(w), kitchen)).rejects.toThrow(words);
    expect(made).not.toHaveBeenCalled();
    expect(eventLabel('provision.held', {})).toMatch(/^setup refused: Hatchabot's Docker has none of this machine's agents/);
    expect(eventLabel('rebuild.held', {})).toMatch(/^rebuild refused: Hatchabot's Docker has none of this machine's agents/);
  });

  it('a start that does not come from the Start button (a budget\'s pause ending, a start a restart owed) is refused with the words too, and makes nothing', async () => {
    const { w, kitchen, made, words } = await held();
    const power = w.routes!.services.lifecycle.power;
    expect(power.startRefusal(w.store.getAgent(kitchen))).toBe(words);
    w.store.setRebuildOnStart(kitchen, '2026-12-01T03:00:00.000Z');
    const r = await power.startStopped(w.store.getAgent(kitchen)!, {});
    expect(r).toMatchObject({ ok: false, error: words });
    for (let i = 0; i < 5; i++) await new Promise((res) => setImmediate(res));
    expect(made).not.toHaveBeenCalled();
    expect(w.store.getAgent(kitchen)).toMatchObject({ state: 'STOPPED', stateReason: words });
  });

  it('a sleeping agent is not woken by a message while held: not started, not rebuilt, its words kept', async () => {
    const { w, kitchen, words } = await held();
    w.store.setHibernated(kitchen, '2026-12-01T03:00:00.000Z');
    w.store.setRebuildOnStart(kitchen, '2026-12-01T03:00:00.000Z');
    const rebuildOnWake = vi.fn();
    const start = vi.spyOn(w.provider, 'start');
    const wakeDeps = { store: w.store, secrets: {}, providerFor: () => w.provider, isBusy: () => false, rebuildOnWake, log: () => () => {} } as unknown as HibernateDeps;
    await wakeAgent(wakeDeps, w.store.getAgent(kitchen)!, 'a Telegram message is waiting');
    expect(rebuildOnWake).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    expect(w.store.getAgent(kitchen)).toMatchObject({ state: 'STOPPED', stateReason: words });
  });

  it('a setup held only once it has begun (the sweep came while it waited for its bot) still makes nothing', async () => {
    const w = await house();
    const porch = await seedRunningAgent(w, { id: 'porch', slug: 'porch', accountId: 'porchbot' });
    w.store.setAgentState(porch, 'FAILED', RUNTIME_MISSING_REASON);
    // Its container gone, its volume there when the Retry begins (its first look passes, HB-1739).
    await w.provider.destroy(refOf(w, porch));
    const made = vi.spyOn(w.provider, 'provision');
    // The volume gone, and held, as its bot's name is put right, before its spec is built.
    w.channel.syncDisplayName = async () => { await onAnotherDocker(w, porch); await reconcile(w, 'desktop-linux'); };
    const setup = await runProvisionSteps(deps(w), porch);
    expect(setup.agent).toMatchObject({ state: 'FAILED', stateReason: dockerHoldWords('desktop-linux') });
    expect(made).not.toHaveBeenCalled();
  });
});

describe('once the Docker has them, it goes on as before (HB-1733)', () => {
  it('a restore that lands the database first and the volumes after is not stuck, and its volumes are not overwritten: held until each volume is there, then a Retry brings it back on its own memory', async () => {
    const w = await house();
    const kitchen = await seedRunningAgent(w, { id: 'kitchen', slug: 'kitchen', accountId: 'kitchenbot', memory: 'pancakes on sundays' });
    const garden = await seedRunningAgent(w, { id: 'garden', slug: 'garden', accountId: 'gardenbot', memory: 'water the beans' });
    // A new machine: the database restored, started before the volumes are put back (README, "Restoring from backup").
    await onAnotherDocker(w, kitchen, garden);
    await reconcile(w);
    expect(dockerHoldOf(w.store, kitchen)).toBeDefined();
    // A Retry tapped meanwhile is refused: no empty volume for the restore to land on.
    expect((await send(w, 'POST', `/v1/agents/${kitchen}/start`, {})).statusCode).toBe(409);
    // The kitchen's volume lands (docker run … tar xzf into it).
    await w.provider.importState(refOf(w, kitchen), Buffer.from('pancakes on sundays'));
    const events: string[] = [];
    await reconcileAgents(w.store, w.providers, (e) => { events.push(e); }, { markedRunning: () => {} });
    expect(events).toContain('reconcile.docker_released');
    expect(eventLabel('reconcile.docker_released', {})).toBe("its volume is on Hatchabot's Docker again: no longer held");
    // Let go, then judged by its container as before: gone, so Retry.
    expect(dockerHoldOf(w.store, kitchen)).toBeUndefined();
    expect(w.store.getAgent(kitchen)).toMatchObject({ state: 'FAILED', stateReason: RUNTIME_MISSING_REASON });
    // The garden's has not landed yet: still held, by itself now that the kitchen's is here (HB-1739 review 1 #4).
    expect(w.store.getAgent(garden)).toMatchObject({ state: 'STOPPED', stateReason: volumeGoneWords(copyOf(w.provider, w.store.getAgent(garden)!)) });
    expect((await send(w, 'POST', `/v1/agents/${kitchen}/provision`, {})).statusCode).toBe(202);
    await until('the kitchen is back', () => w.store.getAgent(kitchen)?.state === 'RUNNING');
    expect((await w.provider.exportState(refOf(w, kitchen))).toString()).toBe('pancakes on sundays');
    // The garden's lands too: let go, back on its memory.
    await w.provider.importState(refOf(w, garden), Buffer.from('water the beans'));
    await reconcile(w);
    expect(w.store.getAgent(garden)).toMatchObject({ state: 'FAILED', stateReason: RUNTIME_MISSING_REASON });
    expect((await send(w, 'POST', `/v1/agents/${garden}/provision`, {})).statusCode).toBe(202);
    await until('the garden is back', () => w.store.getAgent(garden)?.state === 'RUNNING');
    expect((await w.provider.exportState(refOf(w, garden))).toString()).toBe('water the beans');
  });

  it('the move (DOCKER_CONTEXT in .env, then a restart) finds them: let go, and judged by their containers, running ones running', async () => {
    const w = await house();
    const kitchen = await seedRunningAgent(w, { id: 'kitchen', slug: 'kitchen', accountId: 'kitchenbot', memory: 'pancakes on sundays' });
    const ref = refOf(w, kitchen);
    await onAnotherDocker(w, kitchen);
    await reconcile(w);
    expect(w.store.getAgent(kitchen)?.state).toBe('STOPPED');
    // On the right Docker: its container and volume are there, the container up (its restart policy).
    await w.provider.provision({ agentId: kitchen, slug: 'kitchen', previousRef: ref, workspace: { files: {}, configPatch: { agentId: 'kitchen', authMode: 'api-key' } }, env: {} });
    await w.provider.importState(ref, Buffer.from('pancakes on sundays'));
    await w.provider.start(ref);
    await reconcile(w);
    expect(dockerHoldOf(w.store, kitchen)).toBeUndefined();
    expect(w.store.getAgent(kitchen)).toMatchObject({ state: 'RUNNING' });
    expect(w.store.getAgent(kitchen)?.stateReason).toBeFalsy();
  });

  it('"Rebuild here, empty", confirmed: that agent is set up again here with a new volume; the others stay held', async () => {
    const w = await house();
    const kitchen = await seedRunningAgent(w, { id: 'kitchen', slug: 'kitchen', accountId: 'kitchenbot' });
    const porch = await seedRunningAgent(w, { id: 'porch', slug: 'porch', accountId: 'porchbot' });
    w.store.setAgentState(porch, 'FAILED', RUNTIME_MISSING_REASON);
    await onAnotherDocker(w, kitchen, porch);
    await reconcile(w);
    // Its yes is in the body.
    const unconfirmed = await send(w, 'POST', `/v1/agents/${kitchen}/rebuild-empty`, {});
    expect(unconfirmed.statusCode).toBe(400);
    expect(dockerHoldOf(w.store, kitchen)?.here).toBeUndefined();
    const stopped = await send(w, 'POST', `/v1/agents/${kitchen}/rebuild-empty`, { confirm: true });
    expect(stopped.statusCode, stopped.body).toBe(202);
    await until('the kitchen is up again, empty', () => w.store.getAgent(kitchen)?.state === 'RUNNING');
    expect(dockerHoldOf(w.store, kitchen)).toBeUndefined();
    expect(w.store.listEvents([kitchen], 50).map((e) => e.event)).toContain('docker.empty_here');
    expect(eventLabel('docker.empty_here', {})).toMatch(/^its owner chose "Rebuild here, empty"/);
    // The porch is still held, by itself now that this Docker has one of the agents' volumes (HB-1739 review 1 #4).
    await reconcile(w);
    expect(w.store.getAgent(porch)).toMatchObject({ state: 'FAILED', stateReason: volumeGoneWords(copyOf(w.provider, w.store.getAgent(porch)!)) });
    expect(dockerHoldOf(w.store, porch)).toMatchObject({ alone: true });
    expect((await send(w, 'POST', `/v1/agents/${porch}/provision`, {})).statusCode).toBe(409);
    // A failed one is set up again.
    expect((await send(w, 'POST', `/v1/agents/${porch}/rebuild-empty`, { confirm: true })).statusCode).toBe(202);
    await until('the porch is up again, empty', () => w.store.getAgent(porch)?.state === 'RUNNING');
    // One not held has no such choice.
    const notHeld = await send(w, 'POST', `/v1/agents/${porch}/rebuild-empty`, { confirm: true });
    expect(notHeld.statusCode).toBe(409);
  });
});

it('a hold that cannot be read is a hold all the same, naming no context', async () => {
  const w = await house();
  const kitchen = await seedRunningAgent(w, { id: 'kitchen', slug: 'kitchen', accountId: 'kitchenbot' });
  w.store.setAgentHold(kitchen, DOCKER_HOLD, 'not json');
  expect(dockerHoldOf(w.store, kitchen)).toEqual({ was: 'STOPPED', at: '' });
  const r = await send(w, 'POST', `/v1/agents/${kitchen}/rebuild`, {});
  expect(r.json()).toEqual({ error: dockerHoldWords(), held: 'docker' });
});

describe('a failed first setup\'s Retry, on a machine with no other agent\'s volume, is not taken for agents on another Docker (HB-1733 review 1 #1)', () => {
  /** Its bot step: a bot for each ask, or a token to wait for while `parked` says so; `during` runs in it first. */
  function botStep(w: World, opts: { parked?: () => boolean; during?: () => Promise<unknown> } = {}) {
    w.channel.provision = async (req: { agentId: string }) => {
      await opts.during?.();
      if (opts.parked?.()) throw new ChannelSetupRequired('paste a token', req.agentId);
      await w.secrets.put('chan/kitchen', 'made-up-kitchen-token');
      return { accountId: 'kitchenbot', secretRef: 'chan/kitchen', deepLink: 'https://t.me/kitchenbot' };
    };
  }
  /**
   * A fresh install's only agent, whose first setup failed after its provision (a cold first boot): its rollback
   * purged the volume it made, its runtime ref kept. `aroundPurge`: runs that purge, inside the setup's reservation.
   */
  async function failedFirstSetup(w: World, aroundPurge?: (purge: () => Promise<void>) => Promise<void>): Promise<string> {
    botStep(w);
    const start = vi.spyOn(w.provider, 'start').mockRejectedValueOnce(new ProviderError('mock start failure', 'The agent could not start. Try again?'));
    const destroy = w.provider.destroy.bind(w.provider);
    const purges = vi.spyOn(w.provider, 'destroy').mockImplementation((ref, opts) => (opts?.purge && aroundPurge ? aroundPurge(() => destroy(ref, opts)) : destroy(ref, opts)));
    const { agent } = await provisionAgent(deps(w), { ownerId: w.owner, name: 'Kitchen', aiProfileId: 'p1', hostId: 'h1' });
    start.mockRestore();
    purges.mockRestore();
    expect(agent).toMatchObject({ state: 'FAILED' });
    expect(agent.runtimeRef).toBeDefined();
    expect(await w.provider.volumesThere([agent.runtimeRef!])).toEqual(new Set());
    expect(w.store.agentHold(agent.id, SETUP_PURGED)).toBeDefined();
    return agent.id;
  }

  it('a Retry parked on its bot step is not held by the sweep, and provisions once its token comes', async () => {
    const w = await house();
    const id = await failedFirstSetup(w);
    let parked = true;
    botStep(w, { parked: () => parked });
    expect((await runProvisionSteps(deps(w), id)).setupRequired).toBeDefined();
    expect(w.store.getAgent(id)).toMatchObject({ state: 'PROVISIONING', pendingAction: { type: 'bot_token' } });
    await reconcile(w, 'default');
    expect(dockerHoldOf(w.store, id)).toBeUndefined();
    parked = false;
    const made = vi.spyOn(w.provider, 'provision');
    expect((await runProvisionSteps(deps(w), id)).agent).toMatchObject({ state: 'RUNNING' });
    expect(made).toHaveBeenCalledOnce();
    expect(dockerHoldOf(w.store, id)).toBeUndefined();
    expect(w.store.agentHold(id, SETUP_PURGED)).toBeUndefined();
  });

  it('a Retry with a sweep inside its bot step is not held, and provisions', async () => {
    const w = await house();
    const id = await failedFirstSetup(w);
    botStep(w, { during: () => reconcile(w, 'default') });
    const made = vi.spyOn(w.provider, 'provision');
    expect((await runProvisionSteps(deps(w), id)).agent).toMatchObject({ state: 'RUNNING' });
    expect(made).toHaveBeenCalledOnce();
    expect(dockerHoldOf(w.store, id)).toBeUndefined();
  });

  it('a Retry cut off by a restart is not held at the next boot, and its Retry provisions', async () => {
    let w = await house();
    const id = await failedFirstSetup(w);
    // The owner's Retry, still in its bot step when Hatchabot restarts.
    botStep(w, { during: () => new Promise(() => {}) });
    expect((await send(w, 'POST', `/v1/agents/${id}/provision`, {})).statusCode).toBe(202);
    await until('its Retry is under way', () => w.store.getAgent(id)?.state === 'PROVISIONING');
    w = await crashWorld(w);
    closers.push(() => w.f.close());
    clearBusy(id);
    // The next process's boot, as src/index.ts runs it: what was cut off marked, reconcile, then the work it resumes.
    markInterrupted(quietOperations(w.store));
    await reconcile(w, 'default');
    await w.routes!.resumeOperations();
    expect(dockerHoldOf(w.store, id)).toBeUndefined();
    await reconcile(w, 'default');
    expect(dockerHoldOf(w.store, id)).toBeUndefined();
    botStep(w);
    const made = vi.spyOn(w.provider, 'provision');
    if (w.store.getAgent(id)?.state === 'FAILED') expect((await send(w, 'POST', `/v1/agents/${id}/provision`, {})).statusCode).toBe(202);
    await until('it is up', () => w.store.getAgent(id)?.state === 'RUNNING');
    expect(made).toHaveBeenCalled();
    expect(dockerHoldOf(w.store, id)).toBeUndefined();
  });

  it.each([
    ['a sweep after the purge, before the setup ends', (w: World) => async (purge: () => Promise<void>) => { await purge(); await reconcile(w); }],
    ['a listing taken before the purge, answered after it', (w: World) => async (purge: () => Promise<void>) => {
      const list = w.provider.volumesThere.bind(w.provider);
      let listed = false, answer!: () => void;
      const answered = new Promise<void>((r) => { answer = r; });
      w.provider.volumesThere = async (refs) => { const there = await list(refs); listed = true; await answered; return there; };
      const sweep = reconcile(w);
      await until('its volume is listed', () => listed);
      await purge();
      answer();
      await sweep;
      w.provider.volumesThere = list;
    }],
  ])('review 2 #1: %s does not hold it or let its mark go, and its Retry later, parked on its bot, is not held', async (_when, around) => {
    const w = await house();
    const id = await failedFirstSetup(w, around(w));
    expect(dockerHoldOf(w.store, id)).toBeUndefined();
    expect(w.store.agentHold(id, SETUP_PURGED)).toBeDefined();
    let parked = true;
    botStep(w, { parked: () => parked });
    expect((await runProvisionSteps(deps(w), id)).setupRequired).toBeDefined();
    await reconcile(w, 'default');
    expect(dockerHoldOf(w.store, id)).toBeUndefined();
    parked = false;
    expect((await runProvisionSteps(deps(w), id)).agent).toMatchObject({ state: 'RUNNING' });
  });

  it('HB-1739: neither its first setup nor its Retry asks the Docker whether its volume is there: a first setup is never taken for one that had a volume', async () => {
    const w = await house();
    const asked = vi.spyOn(w.provider, 'volumesThere');
    const id = await failedFirstSetup(w);
    expect(asked).toHaveBeenCalledOnce(); // the helper's own look, after
    asked.mockClear();
    botStep(w);
    expect((await runProvisionSteps(deps(w), id)).agent).toMatchObject({ state: 'RUNNING' });
    expect(asked).not.toHaveBeenCalled();
    expect(dockerHoldOf(w.store, id)).toBeUndefined();
  });

  it('a purge mark whose volume is there (an older release\'s Retry made it) goes at the next sweep', async () => {
    const w = await house();
    const kitchen = await seedRunningAgent(w, { id: 'kitchen', slug: 'kitchen', accountId: 'kitchenbot' });
    w.store.setAgentHold(kitchen, SETUP_PURGED, '2026-12-01T03:00:00.000Z');
    await reconcile(w);
    expect(w.store.agentHold(kitchen, SETUP_PURGED)).toBeUndefined();
  });
});

describe('the hold\'s edges (HB-1733 review 1)', () => {
  async function twoHeld() {
    const w = await house();
    const kitchen = await seedRunningAgent(w, { id: 'kitchen', slug: 'kitchen', accountId: 'kitchenbot' });
    const porch = await seedRunningAgent(w, { id: 'porch', slug: 'porch', accountId: 'porchbot' });
    w.store.setAgentState(porch, 'FAILED', RUNTIME_MISSING_REASON);
    await onAnotherDocker(w, kitchen, porch);
    await reconcile(w, 'desktop-linux');
    expect(dockerHoldOf(w.store, kitchen)).toBeDefined();
    return { w, kitchen, porch };
  }

  it('#3: "Rebuild here, empty" is kept until the volume is made: a sweep in the setup\'s bot step does not hold it again, and the setup provisions', async () => {
    const { w, kitchen, porch } = await twoHeld();
    expect(allowEmptyHere(w.store, porch)).toBe(true);
    w.channel.syncDisplayName = async () => { await reconcile(w, 'desktop-linux'); };
    const made = vi.spyOn(w.provider, 'provision');
    expect((await runProvisionSteps(deps(w), porch)).agent).toMatchObject({ state: 'RUNNING' });
    expect(made).toHaveBeenCalledOnce();
    expect(dockerHoldOf(w.store, porch)).toBeUndefined();
    expect(dockerHoldOf(w.store, kitchen)).toBeDefined();
  });

  it.each([
    ['moved to a runner', (w: World, id: string) => w.store.setAgentHost(id, 'h2')],
    ['given another runtime (a move back undone)', (w: World, id: string) => w.store.setAgentRuntimeRef(id, 'mock://elsewhere')],
  ])('#4: an agent %s while the Docker was asked for its volumes is not held', async (_what, change) => {
    const w = await house();
    const kitchen = await seedRunningAgent(w, { id: 'kitchen', slug: 'kitchen', accountId: 'kitchenbot' });
    w.store.insertHost({ id: 'h2', ownerId: w.owner, kind: 'cloud', provider: 'mock', name: 'shed', settings: { dockerHost: 'ssh://made-up-shed' }, createdAt: 'now' });
    await onAnotherDocker(w, kitchen);
    const list = w.provider.volumesThere.bind(w.provider);
    let once = true;
    w.provider.volumesThere = async (refs) => { const there = await list(refs); if (once) { once = false; change(w, kitchen); } return there; };
    await reconcile(w);
    expect(dockerHoldOf(w.store, kitchen)).toBeUndefined();
  });

  it('#4: a hold on an agent that is no longer this machine\'s, or has no runtime, is let go at the next sweep; the others stay held', async () => {
    const w = await house();
    const kitchen = await seedRunningAgent(w, { id: 'kitchen', slug: 'kitchen', accountId: 'kitchenbot' });
    const garden = await seedRunningAgent(w, { id: 'garden', slug: 'garden', accountId: 'gardenbot' });
    const porch = await seedRunningAgent(w, { id: 'porch', slug: 'porch', accountId: 'porchbot' });
    w.store.insertHost({ id: 'h2', ownerId: w.owner, kind: 'cloud', provider: 'mock', name: 'shed', settings: { dockerHost: 'ssh://made-up-shed' }, createdAt: 'now' });
    await onAnotherDocker(w, kitchen, garden, porch);
    await reconcile(w);
    for (const id of [kitchen, garden, porch]) expect(dockerHoldOf(w.store, id)).toBeDefined();
    w.store.setAgentHost(kitchen, 'h2');
    w.db!.prepare('UPDATE agents SET runtime_ref = NULL WHERE id = ?').run(garden);
    const events: Array<[string, Record<string, unknown>]> = [];
    await reconcileAgents(w.store, w.providers, (e, d) => { events.push([e, d]); }, { markedRunning: () => {} });
    expect(dockerHoldOf(w.store, kitchen)).toBeUndefined();
    expect(dockerHoldOf(w.store, garden)).toBeUndefined();
    expect(dockerHoldOf(w.store, porch)).toBeDefined();
    expect(events.filter(([e]) => e === 'reconcile.docker_released').map(([, d]) => d).sort((a, b) => String(a.agentId).localeCompare(String(b.agentId)))).toEqual([{ agentId: garden, why: 'not on this machine' }, { agentId: kitchen, why: 'not on this machine' }]);
    expect(eventLabel('reconcile.docker_released', { why: 'not on this machine' })).toMatch(/^no longer held: it is not one of this machine's agents now/);
  });

  it('review 2 #4: a wake once "Rebuild here, empty" is chosen, before a rebuild has made its volume, is refused, not answered as done: Rebuild is the way', async () => {
    const { w, kitchen } = await twoHeld();
    w.store.setHibernated(kitchen, '2026-12-01T03:00:00.000Z');
    expect(allowEmptyHere(w.store, kitchen)).toBe(true);
    const start = vi.spyOn(w.provider, 'start');
    const r = await send(w, 'POST', `/v1/agents/${kitchen}/wake`, {});
    expect(r.statusCode).toBe(409);
    expect(r.json()).toEqual({ error: '"Rebuild here, empty" was chosen for it, and no rebuild has made its volume here yet, so there is nothing here to wake: choose Rebuild.', held: 'docker' });
    expect(start).not.toHaveBeenCalled();
    expect((await send(w, 'POST', `/v1/agents/${kitchen}/rebuild`, {})).statusCode).toBe(202);
    await until('rebuilt here', () => w.store.getAgent(kitchen)?.state === 'RUNNING' && !dockerHoldOf(w.store, kitchen));
  });

  it('#5: the hold\'s words say to stop its container on the other Docker first, or both answer its bot', () => {
    expect(dockerHoldWords('desktop-linux')).toMatch(/If its container may still run on the other Docker, stop it there first \(docker --context <it> stop <its container>\), or both answer its bot\.$/);
  });

  it('#5: Archive of a held agent leaves its bot out of the pool, and says why', async () => {
    const { w, kitchen } = await twoHeld();
    const r = await send(w, 'POST', `/v1/agents/${kitchen}/archive`, {});
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().botReturn).toEqual({ username: 'kitchenbot', outcome: 'left-to-other-docker' });
    expect(w.channel.pool.entries.map((e: { username: string }) => e.username)).not.toContain('kitchenbot');
    expect(w.store.getAgent(kitchen)?.state).toBe('ARCHIVED');
    expect(eventLabel('bot.not_parked', { why: 'held' })).toMatch(/its container may still answer on that bot from the other Docker/);
  });

  it('#5: Delete of a held agent leaves its bot out of the pool, and says why', async () => {
    const { w, kitchen } = await twoHeld();
    const rowSecretRef = w.store.getChannelForAgent(kitchen)!.secretRef;
    const release = vi.spyOn(w.channel, 'release');
    const r = await send(w, 'DELETE' as 'POST', `/v1/agents/${kitchen}`);
    expect(r.statusCode, r.body).toBe(200);
    expect(w.store.getAgent(kitchen)?.state).toBe('DELETED');
    expect(w.channel.pool.entries.map((e: { username: string }) => e.username)).not.toContain('kitchenbot');
    // Given up as to a copy: no goodbye, no idle name, through a bot its container may still answer on.
    expect(release).toHaveBeenCalledExactlyOnceWith('kitchenbot', { reason: 'moved', agentId: kitchen, rowSecretRef });
  });

  it('HB-1741: "Rebuild here, empty" chosen and no rebuild since, then archived: its bot goes back to the pool as for one not held, and the choice stays for its restore', async () => {
    const { w, kitchen } = await twoHeld();
    expect(allowEmptyHere(w.store, kitchen)).toBe(true);
    const r = await send(w, 'POST', `/v1/agents/${kitchen}/archive`, {});
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().botReturn).toEqual({ username: 'kitchenbot', outcome: 'pool' });
    expect(w.channel.pool.entries.map((e: { username: string }) => e.username)).toContain('kitchenbot');
    expect(w.store.listEvents([kitchen], 50).some((e) => e.event === 'bot.not_parked')).toBe(false);
    expect(w.store.getAgent(kitchen)?.state).toBe('ARCHIVED');
    expect(dockerHoldOf(w.store, kitchen)).toMatchObject({ here: true });
  });

  it('HB-1741: "Rebuild here, empty" chosen and no rebuild since, then deleted: its bot is parked as for one not held', async () => {
    const { w, kitchen } = await twoHeld();
    expect(allowEmptyHere(w.store, kitchen)).toBe(true);
    const release = vi.spyOn(w.channel, 'release');
    const r = await send(w, 'DELETE' as 'POST', `/v1/agents/${kitchen}`);
    expect(r.statusCode, r.body).toBe(200);
    expect(w.store.getAgent(kitchen)?.state).toBe('DELETED');
    expect(w.channel.pool.entries.map((e: { username: string }) => e.username)).toContain('kitchenbot');
    expect(release).not.toHaveBeenCalledWith('kitchenbot', { reason: 'moved', agentId: kitchen });
  });

  it('#7b: a busy agent, or one with an operation under way, gets the row but keeps its state: its run\'s own end judges it', async () => {
    const w = await house();
    const kitchen = await seedRunningAgent(w, { id: 'kitchen', slug: 'kitchen', accountId: 'kitchenbot' });
    const garden = await seedRunningAgent(w, { id: 'garden', slug: 'garden', accountId: 'gardenbot' });
    await onAnotherDocker(w, kitchen, garden);
    const free = markBusy(kitchen, 'rebuild');
    // A move to a runner under way (its export, say): a long operation on disk.
    const op = beginOperation(quietOperations(w.store), 'move-host', garden, {});
    try {
      await reconcile(w, 'desktop-linux');
      for (const id of [kitchen, garden]) {
        expect(dockerHoldOf(w.store, id)).toBeDefined();
        expect(w.store.getAgent(id)).toMatchObject({ state: 'RUNNING' });
        expect(w.store.getAgent(id)?.stateReason).toBeFalsy();
      }
    } finally { free(); op.done('Moved.'); }
    await reconcile(w, 'desktop-linux');
    for (const id of [kitchen, garden]) expect(w.store.getAgent(id)).toMatchObject({ state: 'STOPPED', stateReason: dockerHoldWords('desktop-linux') });
  });

  it('#7c: Docker not answering at the provision keeps the hold: nothing is made', async () => {
    const { w, porch } = await twoHeld();
    w.provider.statusUnavailable = true;
    const made = vi.spyOn(w.provider, 'provision');
    expect((await runProvisionSteps(deps(w), porch)).agent).toMatchObject({ state: 'FAILED', stateReason: dockerHoldWords('desktop-linux') });
    expect(made).not.toHaveBeenCalled();
    expect(dockerHoldOf(w.store, porch)).toBeDefined();
  });
});

describe('HB-1739: an agent that had a volume, whose volume is not on this Docker while others\' are, is held by itself', () => {
  const ALONE = /^Held: its volume is not on Hatchabot's Docker \(the docker context "desktop-linux"\), so a Retry here would start it empty; Retry, Start and Rebuild wait until its volume is there\. If it is on another Docker that has the other agents' volumes too, set DOCKER_CONTEXT=<that context> in \.env, then restart Hatchabot \(hatchabot doctor names the agents whose volumes are not here\)\. If only its volume is there, copy its volume \(kitchen-vol\) here with Hatchabot stopped and its container on the other Docker stopped, as Hatchabot's troubleshooting entry for "Held: its volume is not on Hatchabot's Docker" says \(docs\/troubleshooting\/docker-disk-and-memory\.md\)\. /;
  /** The kitchen's container and volume gone (removed, or on another Docker), the garden's container alone gone, the porch running; this Docker on "desktop-linux". */
  async function split() {
    const w = await house();
    w.provider.context = 'desktop-linux';
    const kitchen = await seedRunningAgent(w, { id: 'kitchen', slug: 'kitchen', accountId: 'kitchenbot', memory: 'pancakes on sundays' });
    const garden = await seedRunningAgent(w, { id: 'garden', slug: 'garden', accountId: 'gardenbot', memory: 'water the beans' });
    const porch = await seedRunningAgent(w, { id: 'porch', slug: 'porch', accountId: 'porchbot', memory: 'the porch light' });
    await onAnotherDocker(w, kitchen);
    await w.provider.destroy(refOf(w, garden));
    /** Each one's words: its own volume and image in the copy they give. */
    const words = (id: string) => volumeGoneWords({ context: 'desktop-linux', ...copyOf(w.provider, w.store.getAgent(id)!) });
    return { w, kitchen, garden, porch, words };
  }

  it('reconcile holds the one whose volume is gone, with words of its own volume naming the context asked and both ways on; the one whose container alone is gone is missing as before, and its Retry brings it back on its own volume; the running one runs', async () => {
    const { w, kitchen, garden, porch, words } = await split();
    const events: Array<[string, Record<string, unknown>]> = [];
    await reconcileAgents(w.store, w.providers, (e, d) => { events.push([e, d]); }, { markedRunning: () => {}, dockerContext: () => 'desktop-linux' });
    // The move only where the others' volumes are too; else a copy of its own volume, named, as its playbook entry says; else "Rebuild here, empty" and its newest backup (review 1 #3, review 2 #1).
    expect(words(kitchen)).toMatch(ALONE);
    expect(words(kitchen)).toContain('Otherwise (its data gone: its volume removed by hand, or a first setup that never finished), choose "Rebuild here, empty", then restore its newest backup.');
    expect(dockerHoldOf(w.store, kitchen)).toMatchObject({ volume: 'kitchen-vol' });
    expect(w.store.getAgent(kitchen)).toMatchObject({ state: 'STOPPED', stateReason: words(kitchen) });
    expect(dockerHoldOf(w.store, kitchen)).toMatchObject({ context: 'desktop-linux', alone: true, was: 'RUNNING' });
    expect(w.store.getAgent(garden)).toMatchObject({ state: 'FAILED', stateReason: RUNTIME_MISSING_REASON });
    expect(w.store.getAgent(porch)).toMatchObject({ state: 'RUNNING' });
    for (const id of [garden, porch]) expect(dockerHoldOf(w.store, id)).toBeUndefined();
    expect(events.filter(([e]) => e === 'reconcile.volume_held')).toEqual([['reconcile.volume_held', { agentId: kitchen, was: 'RUNNING', context: 'desktop-linux', there: 2 }]]);
    expect(events.some(([e]) => e === 'reconcile.docker_held')).toBe(false);
    expect(events.filter(([e]) => e === 'reconcile.runtime_missing').map(([, d]) => d.agentId)).toEqual([garden]);
    expect(eventLabel('reconcile.volume_held', { context: 'desktop-linux', there: 2 })).toMatch(/^held: its volume is not on Hatchabot's Docker \(the docker context "desktop-linux"\), while 2 of this machine's agents' volumes are, so a Retry would start it empty/);
    // The owner's view says so, for the page's "Rebuild here, empty".
    const listed = (await send(w, 'GET', '/v1/agents')).json() as Array<{ id: string; dockerHold?: unknown }>;
    expect(listed.find((a) => a.id === kitchen)?.dockerHold).toEqual({ context: 'desktop-linux', alone: true });
    expect(listed.find((a) => a.id === garden)?.dockerHold).toBeUndefined();
    // A sweep again changes nothing; the garden's Retry makes its container on its own volume.
    await reconcile(w, 'desktop-linux');
    expect(w.store.getAgent(kitchen)).toMatchObject({ state: 'STOPPED', stateReason: words(kitchen) });
    expect((await send(w, 'POST', `/v1/agents/${garden}/provision`, {})).statusCode).toBe(202);
    await until('the garden is back', () => w.store.getAgent(garden)?.state === 'RUNNING');
    expect((await w.provider.exportState(refOf(w, garden))).toString()).toBe('water the beans');
  });

  it('Retry, Start, Rebuild, wake and Restore from the archive are refused with its words, a message wakes no sleeping one, a restart keeps it, and nothing is made', async () => {
    let { w, kitchen, porch, words } = await split();
    w.store.setAgentState(porch, 'FAILED', RUNTIME_MISSING_REASON);
    await onAnotherDocker(w, porch);
    await reconcile(w, 'desktop-linux');
    expect(w.store.getAgent(porch)).toMatchObject({ state: 'FAILED', stateReason: words(porch) });
    const made = vi.spyOn(w.provider, 'provision');
    for (const [id, action] of [[porch, 'provision'], [kitchen, 'start'], [kitchen, 'rebuild']] as const) {
      const r = await send(w, 'POST', `/v1/agents/${id}/${action}`, {});
      expect(r.statusCode, `${action}: ${r.body}`).toBe(409);
      expect(r.json()).toEqual({ error: words(id), held: 'docker' });
    }
    w.store.setHibernated(kitchen, '2026-12-01T03:00:00.000Z');
    expect((await send(w, 'POST', `/v1/agents/${kitchen}/wake`, {})).json()).toEqual({ error: words(kitchen), held: 'docker' });
    w.store.setRebuildOnStart(kitchen, '2026-12-01T03:00:00.000Z');
    const rebuildOnWake = vi.fn();
    const wakeDeps = { store: w.store, secrets: {}, providerFor: () => w.provider, isBusy: () => false, rebuildOnWake, log: () => () => {} } as unknown as HibernateDeps;
    await wakeAgent(wakeDeps, w.store.getAgent(kitchen)!, 'a Telegram message is waiting');
    expect(rebuildOnWake).not.toHaveBeenCalled();
    w.store.setHibernated(kitchen, null);
    expect(w.routes!.services.lifecycle.power.startRefusal(w.store.getAgent(kitchen))).toBe(words(kitchen));
    // A restart keeps it.
    w = await crashWorld(w);
    closers.push(() => w.f.close());
    const after = await send(w, 'POST', `/v1/agents/${porch}/provision`, {});
    expect(after.json()).toEqual({ error: words(porch), held: 'docker' });
    w.store.setAgentState(kitchen, 'ARCHIVED');
    const restore = await send(w, 'POST', `/v1/agents/${kitchen}/restore`, {});
    expect(restore.statusCode).toBe(409);
    expect(restore.json()).toEqual({ error: words(kitchen), held: 'docker' });
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    expect(made).not.toHaveBeenCalled();
    expect(await w.provider.volumesThere([refOf(w, kitchen), refOf(w, porch)])).toEqual(new Set());
  });

  it('a Retry before any sweep found it (its volume removed since its container was found gone): its setup asks the Docker once, is refused with its words, holds it by itself, and makes nothing; its next Retry is refused at once', async () => {
    const { w, garden, words } = await split();
    w.store.setAgentState(garden, 'FAILED', RUNTIME_MISSING_REASON);
    await onAnotherDocker(w, garden);
    const asked = vi.spyOn(w.provider, 'volumesThere');
    const made = vi.spyOn(w.provider, 'provision');
    expect((await send(w, 'POST', `/v1/agents/${garden}/provision`, {})).statusCode).toBe(202);
    await until('its setup is refused', () => w.store.getAgent(garden)?.stateReason === words(garden));
    expect(w.store.getAgent(garden)).toMatchObject({ state: 'FAILED', stateReason: words(garden) });
    expect(dockerHoldOf(w.store, garden)).toMatchObject({ context: 'desktop-linux', alone: true, was: 'FAILED' });
    expect(made).not.toHaveBeenCalled();
    expect(asked).toHaveBeenCalledExactlyOnceWith([refOf(w, garden)]);
    expect(w.store.listEvents([garden], 20).find((e) => e.event === 'provision.held')?.detail).toMatchObject({ why: 'volume' });
    expect(eventLabel('provision.held', { why: 'volume' })).toMatch(/^setup refused: its volume is not on Hatchabot's Docker, so a setup would make an empty one under its name there/);
    const again = await send(w, 'POST', `/v1/agents/${garden}/provision`, {});
    expect(again.statusCode).toBe(409);
    expect(again.json()).toEqual({ error: words(garden), held: 'docker' });
    expect(await w.provider.volumesThere([refOf(w, garden)])).toEqual(new Set());
  });

  it('the sweep holds an interrupted rebuild with a missing volume before the nightly backup or any Retry (HB-1743)', async () => {
    const { w, porch, words } = await split();
    w.store.setAgentState(porch, 'FAILED', 'The rebuild was interrupted — tap Retry.');
    const ref = refOf(w, porch);
    await w.provider.stop(ref);
    w.provider.goneVolumes.add(ref);
    await reconcile(w, 'desktop-linux');
    expect(dockerHoldOf(w.store, porch)).toMatchObject({ was: 'FAILED', alone: true });
    const made = vi.spyOn(w.provider, 'provision');
    expect((await runProvisionSteps(deps(w), porch)).agent).toMatchObject({ state: 'FAILED', stateReason: words(porch) });
    expect(dockerHoldOf(w.store, porch)).toMatchObject({ alone: true });
    expect(made).not.toHaveBeenCalled();
    w.provider.goneVolumes.delete(ref);
    await reconcile(w, 'desktop-linux');
    expect(dockerHoldOf(w.store, porch)).toBeUndefined();
    expect(w.store.getAgent(porch)).toMatchObject({ state: 'FAILED', stateReason: 'The rebuild was interrupted — tap Retry.' });
  });

  it('a rebuild (the owner\'s, one owed at a start or a wake, the rebuild policy\'s), the boot\'s resumed setup and a restore\'s second provision ask too, before any sweep: refused with its words, held by itself, nothing made', async () => {
    const { w, kitchen, garden, porch, words } = await split();
    const made = vi.spyOn(w.provider, 'provision');
    const events: Array<[string, Record<string, unknown>]> = [];
    // The kitchen still reads RUNNING: no sweep has looked since its volume went.
    expect(await rebuildAgent({ ...deps(w), log: (e, d) => { events.push([e, d]); } }, kitchen)).toMatchObject({ state: 'STOPPED', stateReason: words(kitchen) });
    expect(events).toContainEqual(['rebuild.held', { agentId: kitchen, why: 'volume' }]);
    // A Retry a restart cut off, which the boot resumes.
    w.store.setAgentState(porch, 'FAILED', RUNTIME_MISSING_REASON);
    w.store.setAgentState(porch, 'PROVISIONING');
    await onAnotherDocker(w, porch);
    expect((await runProvisionSteps(deps(w), porch)).agent).toMatchObject({ state: 'FAILED', stateReason: words(porch) });
    // A restore's second provision, its volume not put back.
    await onAnotherDocker(w, garden);
    await expect(reapplyCurrentSettings(deps(w), garden)).rejects.toThrow(words(garden));
    for (const id of [kitchen, porch, garden]) expect(dockerHoldOf(w.store, id)).toMatchObject({ context: 'desktop-linux', alone: true });
    expect(made).not.toHaveBeenCalled();
    expect(eventLabel('rebuild.held', { why: 'volume' })).toMatch(/^rebuild refused: its volume is not on Hatchabot's Docker/);
  });

  it('a Restore from the archive before any sweep found its volume gone: its setup is refused with its words, held by itself, nothing made', async () => {
    const { w, porch, words } = await split();
    w.store.setAgentState(porch, 'ARCHIVED');
    await onAnotherDocker(w, porch);
    const made = vi.spyOn(w.provider, 'provision');
    expect((await send(w, 'POST', `/v1/agents/${porch}/restore`, {})).statusCode).toBe(202);
    await until('its setup is refused', () => w.store.getAgent(porch)?.state === 'FAILED');
    expect(w.store.getAgent(porch)).toMatchObject({ state: 'FAILED', stateReason: words(porch) });
    expect(dockerHoldOf(w.store, porch)).toMatchObject({ alone: true });
    expect(made).not.toHaveBeenCalled();
  });

  it('a Retry or a rebuild of an agent whose volume is there asks the Docker once, and goes on', async () => {
    const { w, garden, porch } = await split();
    const asked = vi.spyOn(w.provider, 'volumesThere');
    expect(await rebuildAgent(deps(w), porch)).toMatchObject({ state: 'RUNNING' });
    expect(asked).toHaveBeenCalledExactlyOnceWith([refOf(w, porch)]);
    asked.mockClear();
    w.store.setAgentState(garden, 'FAILED', RUNTIME_MISSING_REASON);
    expect((await runProvisionSteps(deps(w), garden)).agent).toMatchObject({ state: 'RUNNING' });
    expect(asked).toHaveBeenCalledExactlyOnceWith([refOf(w, garden)]);
    expect((await w.provider.exportState(refOf(w, garden))).toString()).toBe('water the beans');
  });

  it('an agent on a runner is not asked: its runner\'s Docker is not the one Hatchabot is on, and its setup goes on there', async () => {
    const { w, garden } = await split();
    w.store.insertHost({ id: 'h2', ownerId: w.owner, kind: 'cloud', provider: 'mock', name: 'shed', settings: { dockerHost: 'ssh://made-up-shed' }, createdAt: 'now' });
    w.store.setAgentHost(garden, 'h2');
    w.store.setAgentState(garden, 'FAILED', RUNTIME_MISSING_REASON);
    await onAnotherDocker(w, garden);
    const asked = vi.spyOn(w.provider, 'volumesThere');
    expect((await runProvisionSteps(deps(w), garden)).agent).toMatchObject({ state: 'RUNNING' });
    expect(asked).not.toHaveBeenCalled();
    expect(dockerHoldOf(w.store, garden)).toBeUndefined();
  });

  it('a Docker that does not answer whether its volume is there decides nothing: refused with words that say so, nothing made, not held; a running one is left running', async () => {
    const { w, garden, porch } = await split();
    w.store.setAgentState(garden, 'FAILED', RUNTIME_MISSING_REASON);
    w.provider.volumesThere = async () => { throw new ProviderError('volume ls failed: made-up timeout', "Couldn't ask Docker for its volumes."); };
    const made = vi.spyOn(w.provider, 'provision');
    const words = volumesUnansweredWords('desktop-linux');
    expect(words).toMatch(/^Hatchabot's Docker \(the docker context "desktop-linux"\) did not answer whether its volume is there, so nothing was made/);
    expect((await runProvisionSteps(deps(w), garden)).agent).toMatchObject({ state: 'FAILED', stateReason: words });
    expect(await rebuildAgent(deps(w), porch)).toMatchObject({ state: 'RUNNING' });
    expect(w.store.getAgent(porch)?.stateReason).toBeFalsy();
    await expect(reapplyCurrentSettings(deps(w), porch)).rejects.toThrow(words);
    for (const id of [garden, porch]) expect(dockerHoldOf(w.store, id)).toBeUndefined();
    expect(made).not.toHaveBeenCalled();
    expect(eventLabel('provision.held', { why: 'unanswered' })).toMatch(/^setup refused: Hatchabot's Docker did not answer whether its volume is there, so nothing was made/);
  });

  it.each([
    ['busy (its own run under way)', (w: World, id: string) => { const free = markBusy(id, 'rebuild'); return () => free(); }],
    ['in a long operation (a move under way)', (w: World, id: string) => { const op = beginOperation(quietOperations(w.store), 'move-host', id, {}); return () => op.done('Moved.'); }],
  ])('one %s when the sweep finds its volume gone is left to that run\'s own look, and held at the next sweep after', async (_what, hold) => {
    const { w, kitchen, words } = await split();
    const letGo = hold(w, kitchen);
    try {
      await reconcile(w, 'desktop-linux');
      expect(dockerHoldOf(w.store, kitchen)).toBeUndefined();
    } finally { letGo(); }
    await reconcile(w, 'desktop-linux');
    expect(w.store.getAgent(kitchen)).toMatchObject({ state: 'STOPPED', stateReason: words(kitchen) });
  });

  it('once its volume is back (a restore, or the move), it is let go, and its Retry brings it back on its own memory', async () => {
    const { w, kitchen } = await split();
    await reconcile(w, 'desktop-linux');
    expect(dockerHoldOf(w.store, kitchen)).toBeDefined();
    await w.provider.importState(refOf(w, kitchen), Buffer.from('pancakes on sundays'));
    const events: string[] = [];
    await reconcileAgents(w.store, w.providers, (e) => { events.push(e); }, { markedRunning: () => {} });
    expect(events).toContain('reconcile.docker_released');
    expect(dockerHoldOf(w.store, kitchen)).toBeUndefined();
    expect(w.store.getAgent(kitchen)).toMatchObject({ state: 'FAILED', stateReason: RUNTIME_MISSING_REASON });
    expect((await send(w, 'POST', `/v1/agents/${kitchen}/provision`, {})).statusCode).toBe(202);
    await until('the kitchen is back', () => w.store.getAgent(kitchen)?.state === 'RUNNING');
    expect((await w.provider.exportState(refOf(w, kitchen))).toString()).toBe('pancakes on sundays');
  });

  it('"Rebuild here, empty", confirmed: a stopped one is rebuilt here with a new volume, a failed one set up again; the others carry on', async () => {
    const { w, kitchen, garden, porch } = await split();
    w.store.setAgentState(porch, 'FAILED', RUNTIME_MISSING_REASON);
    await onAnotherDocker(w, porch);
    await reconcile(w, 'desktop-linux');
    expect((await send(w, 'POST', `/v1/agents/${kitchen}/rebuild-empty`, {})).statusCode).toBe(400);
    for (const id of [kitchen, porch]) {
      const r = await send(w, 'POST', `/v1/agents/${id}/rebuild-empty`, { confirm: true });
      expect(r.statusCode, r.body).toBe(202);
      await until(`${id} is up again, empty`, () => w.store.getAgent(id)?.state === 'RUNNING');
      expect(dockerHoldOf(w.store, id)).toBeUndefined();
      expect(await w.provider.volumesThere([refOf(w, id)])).toEqual(new Set([refOf(w, id)]));
    }
    expect(w.store.getAgent(garden)).toMatchObject({ state: 'FAILED', stateReason: RUNTIME_MISSING_REASON });
  });
});

describe('HB-1739 review 1', () => {
  /** A log that writes each agent's events to its trail, as the app's does. */
  const trail = (w: World) => (event: string, detail: Record<string, unknown>) => { if (typeof detail.agentId === 'string') w.store.recordEvent(detail.agentId, event, detail); };
  /**
   * An agent whose first setup failed at its start, its volume purged, on a
   * release from before the mark (HB-1733): its mark taken away. The porch
   * runs, so this Docker has another agent's volume (the partial case).
   */
  async function preMarkFailedSetup() {
    const w = await house();
    w.provider.context = 'desktop-linux';
    const porch = await seedRunningAgent(w, { id: 'porch', slug: 'porch', accountId: 'porchbot' });
    const start = w.provider.start.bind(w.provider);
    w.provider.start = async () => { throw new Error('made-up: the gateway did not come up'); };
    const agent = createAgentRecord(w.store, { ownerId: w.owner, name: 'Shed', aiProfileId: 'p1', hostId: 'h1' });
    w.store.setAgentWebOnly(agent.id, true);
    await runProvisionSteps({ ...deps(w), log: trail(w) }, agent.id);
    w.provider.start = start;
    expect(w.store.getAgent(agent.id)).toMatchObject({ state: 'FAILED' });
    expect(w.store.getAgent(agent.id)!.runtimeRef).toBeTruthy();
    expect(await w.provider.volumesThere([refOf(w, agent.id)])).toEqual(new Set());
    w.store.clearAgentHold(agent.id, SETUP_PURGED);
    return { w, shed: agent.id, porch };
  }

  it('#2: a trail as long as EVENTS_KEPT is as long as the store keeps: its oldest may be gone', async () => {
    const { w, shed } = await preMarkFailedSetup();
    const earlier = w.store.getAgent(shed)!.stateReason;
    for (let n = 0; n <= EVENTS_KEPT; n++) w.store.recordEvent(shed, 'memory.cap_set', { agentId: shed });
    expect(w.store.listEvents([shed], EVENTS_KEPT + 10)).toHaveLength(EVENTS_KEPT);
  });

  /** A Retry parked on its bot: no pool bot was free, so it waits for a token. */
  const parkOnBot = (w: World, id: string) => {
    w.store.setAgentState(id, 'PROVISIONING');
    w.store.setAgentPendingAction(id, { type: 'bot_token', instructions: 'made-up: paste a token' });
  };

  it.each([
    ['a Retry parked on its bot', (w: World, id: string) => { parkOnBot(w, id); }],
    ['a Retry cut off by a restart before its provision (reconcile then found its runtime missing)', (w: World, id: string) => {
      w.store.setAgentState(id, 'PROVISIONING');
      applyReconcileRule(w.store, w.store.getAgent(id)!, { phase: 'absent' }, trail(w));
    }],
    ['a Retry cut off before its gateway answered (reconcile found it interrupted, with no state named)', (w: World, id: string) => {
      w.store.setAgentState(id, 'PROVISIONING');
      applyReconcileRule(w.store, w.store.getAgent(id)!, undefined, trail(w));
    }],
  ])('review 2 #2: a pre-mark first setup, then %s, is marked, and a sweep with another agent\'s volume there does not hold it', async (_what, then) => {
    const { w, shed } = await preMarkFailedSetup();
    then(w, shed);
    expect(markFailedFirstSetups(w.store)).toEqual([shed]);
    await reconcile(w, 'desktop-linux');
    expect(dockerHoldOf(w.store, shed)).toBeUndefined();
  });

  it('HB-1741 #3: a first setup that failed on this release, then a rollback (its mark dropped) and the older release\'s Retry parked on its bot, then this release again: marked again at the start, not held by the sweep, and its token\'s setup provisions it', async () => {
    const w = await house();
    w.provider.context = 'desktop-linux';
    await seedRunningAgent(w, { id: 'porch', slug: 'porch', accountId: 'porchbot' });
    const start = w.provider.start.bind(w.provider);
    w.provider.start = async () => { throw new Error('made-up: the gateway did not come up'); };
    const shed = createAgentRecord(w.store, { ownerId: w.owner, name: 'Shed', aiProfileId: 'p1', hostId: 'h1' }).id;
    w.store.setAgentWebOnly(shed, true);
    await runProvisionSteps({ ...deps(w), log: trail(w) }, shed);
    w.provider.start = start;
    expect(w.store.agentHold(shed, SETUP_PURGED)).toBeDefined();
    // Rolled back after it: the mark's fate is drop.
    const dir = mkdtempSync(join(tmpdir(), 'hb-hold-rollback-'));
    try {
      const dbPath = join(dir, 'fixture.sqlite');
      writeFileSync(rollbackMarkPath(dbPath), `${new Date(Date.now() + 60_000).toISOString()}\n`);
      takeRollbackMark(w.store, dbPath);
    } finally { rmSync(dir, { recursive: true, force: true }); }
    expect(w.store.agentHold(shed, SETUP_PURGED)).toBeUndefined();
    // The older release's Retry, parked on its bot (it writes no event of a run).
    parkOnBot(w, shed);
    // This release's start, as src/index.ts runs it: the marks, then the boot's reconcile.
    expect(markFailedFirstSetups(w.store)).toEqual([shed]);
    await reconcile(w, 'desktop-linux');
    expect(dockerHoldOf(w.store, shed)).toBeUndefined();
    expect(w.store.getAgent(shed)).toMatchObject({ state: 'PROVISIONING' });
    // Its answer in: the setup goes on to RUNNING, its volume made here.
    w.store.setAgentPendingAction(shed, null);
    expect((await runProvisionSteps(deps(w), shed)).agent).toMatchObject({ state: 'RUNNING' });
    expect(w.store.agentHold(shed, SETUP_PURGED)).toBeUndefined();
  });

  it('#2: at the start, a first setup that failed before the mark was written is marked from its trail, so its Retry provisions it to RUNNING, never asking whether its volume is elsewhere; marking again changes nothing', async () => {
    const { w, shed } = await preMarkFailedSetup();
    const events: Array<[string, Record<string, unknown>]> = [];
    expect(markFailedFirstSetups(w.store, (e, d) => { events.push([e, d]); })).toEqual([shed]);
    expect(events).toEqual([['setup.purge_marked', { agentId: shed }]]);
    expect(eventLabel('setup.purge_marked', {})).toMatch(/^marked at the start as a first setup that failed/);
    expect(markFailedFirstSetups(w.store)).toEqual([]);
    const asked = vi.spyOn(w.provider, 'volumesThere');
    expect((await runProvisionSteps(deps(w), shed)).agent).toMatchObject({ state: 'RUNNING' });
    expect(asked).not.toHaveBeenCalled();
    expect(dockerHoldOf(w.store, shed)).toBeUndefined();
  });

  it.each([
    ['one that ran once and failed later', (w: World, id: string) => { w.store.recordEvent(id, 'runtime.healthy', { agentId: id }); w.store.recordEvent(id, 'provision.failed', { agentId: id, reason: 'made-up later failure' }); }],
    ['one whose trail is cut at what the store keeps', (w: World, id: string) => { for (let n = w.store.listEvents([id], EVENTS_KEPT).length; n < EVENTS_KEPT; n++) w.store.recordEvent(id, 'memory.cap_set', { agentId: id }); }],
    ['one restored from a backup', (w: World, id: string) => { w.store.recordEvent(id, 'agent.restored', { agentId: id }); }],
    ['one that slept and woke', (w: World, id: string) => { w.store.recordEvent(id, 'agent.woken', { agentId: id }); }],
    ['one with a snapshot', (w: World, id: string) => { w.store.recordEvent(id, 'snapshot.captured', { agentId: id }); }],
    ['one with an operation other than a setup', (w: World, id: string) => { beginOperation(quietOperations(w.store), 'restore-backup', id, {}).done('Restored.'); }],
    ['one held already', (w: World, id: string) => { w.store.setAgentHold(id, DOCKER_HOLD, JSON.stringify({ was: 'FAILED', at: 'now' })); }],
    ['one whose runtime reconcile found missing while it ran', (w: World, id: string) => { w.store.recordEvent(id, 'reconcile.runtime_missing', { agentId: id, was: 'RUNNING' }); }],
    ['one whose rebuild was interrupted', (w: World, id: string) => { w.store.recordEvent(id, 'reconcile.interrupted', { agentId: id, was: 'REBUILDING' }); }],
    ['one setting up with no human step (cut off by the restart, which the boot resumes)', (w: World, id: string) => { w.store.setAgentState(id, 'PROVISIONING'); }],
    ['one parked on its bot while its own run is under way', (w: World, id: string) => { parkOnBot(w, id); markBusy(id, 'provision'); }],
    ['one parked on its bot with its setup queued as an operation', (w: World, id: string) => {
      parkOnBot(w, id);
      const active = w.store.activeOperationFor.bind(w.store);
      vi.spyOn(w.store, 'activeOperationFor').mockImplementation((agentId) => agentId === id ? { kind: 'provision', status: 'queued' } as never : active(agentId));
    }],
  ])('#2: %s is not marked: anything uncertain stays held at its Retry', async (_what, make) => {
    const { w, shed } = await preMarkFailedSetup();
    make(w, shed);
    expect(markFailedFirstSetups(w.store)).toEqual([]);
    expect(w.store.agentHold(shed, SETUP_PURGED)).toBeUndefined();
    clearBusy(shed);
  });

  it('#2: one left unmarked is held at its Retry, its setup\'s own error shown beside the hold\'s words, and let go with its state put back once its volume is there', async () => {
    const { w, shed } = await preMarkFailedSetup();
    const earlier = w.store.getAgent(shed)!.stateReason;
    for (let n = w.store.listEvents([shed], EVENTS_KEPT).length; n < EVENTS_KEPT; n++) w.store.recordEvent(shed, 'memory.cap_set', { agentId: shed });
    expect(markFailedFirstSetups(w.store)).toEqual([]);
    const reason = w.store.listEvents([shed], EVENTS_KEPT, { eventLike: ['provision.failed'] })[0]!.detail!.reason as string;
    const words = volumeGoneWords({ context: 'desktop-linux', ...copyOf(w.provider, w.store.getAgent(shed)!) });
    expect((await runProvisionSteps(deps(w), shed)).agent).toMatchObject({ state: 'FAILED', stateReason: `${words} Its last setup had failed: ${reason}` });
    expect(dockerHoldOf(w.store, shed)).toMatchObject({ alone: true, setupError: reason });
    // A refusal answers with the hold's words.
    expect((await send(w, 'POST', `/v1/agents/${shed}/provision`, {})).json()).toEqual({ error: words, held: 'docker' });
    // Its volume there (a restore): let go, its state put back.
    await w.provider.importState(refOf(w, shed), Buffer.from('made-up shed notes'));
    await reconcile(w, 'desktop-linux');
    expect(dockerHoldOf(w.store, shed)).toBeUndefined();
    expect(w.store.getAgent(shed)).toMatchObject({ state: 'FAILED', stateReason: earlier });
  });

  it('#3: the words give the move only where the others\' volumes are too, else the copy of its volume, named, with Hatchabot and its container stopped, as its playbook entry says, else "Rebuild here, empty" then its newest backup; the doctor only where it looks, on a context', () => {
    const named = volumeGoneWords({ context: 'default', volume: 'hatchabot-shed-vol' });
    expect(named).toContain('If it is on another Docker that has the other agents\' volumes too, set DOCKER_CONTEXT=<that context> in .env, then restart Hatchabot (hatchabot doctor names the agents whose volumes are not here).');
    expect(named).toContain('If only its volume is there, copy its volume (hatchabot-shed-vol) here with Hatchabot stopped and its container on the other Docker stopped, as Hatchabot\'s troubleshooting entry for "Held: its volume is not on Hatchabot\'s Docker" says (docs/troubleshooting/docker-disk-and-memory.md).');
    expect(named).toContain('Otherwise (its data gone: its volume removed by hand, or a first setup that never finished), choose "Rebuild here, empty", then restore its newest backup.');
    const unnamed = volumeGoneWords({ volume: 'hatchabot-shed-vol' });
    expect(unnamed).not.toMatch(/hatchabot doctor/);
  });

  it('review 2 #1: the words give no command to paste that would make its volume here: no pipe, no docker run, no "lets it go"', () => {
    for (const words of [volumeGoneWords({ context: 'default', volume: 'hatchabot-shed-vol' }), volumeGoneWords({})]) {
      expect(words).not.toContain('|');
      expect(words).not.toMatch(/docker\s+(--context\s+\S+\s+)?run\b/);
      expect(words).not.toMatch(/lets it go/);
    }
  });

  it('#4: a hold kept from while the Docker had none of the agents is held by itself once another\'s volume is back: its view, its words, and let go with its state put back once its own is there', async () => {
    const w = await house();
    const kitchen = await seedRunningAgent(w, { id: 'kitchen', slug: 'kitchen', accountId: 'kitchenbot' });
    const garden = await seedRunningAgent(w, { id: 'garden', slug: 'garden', accountId: 'gardenbot' });
    for (const id of [kitchen, garden]) w.provider.goneVolumes.add(refOf(w, id));
    await reconcile(w, 'desktop-linux');
    expect(w.store.getAgent(garden)).toMatchObject({ state: 'STOPPED', stateReason: dockerHoldWords('desktop-linux') });
    w.provider.goneVolumes.delete(refOf(w, kitchen));
    await reconcile(w, 'desktop-linux');
    const words = volumeGoneWords({ context: 'desktop-linux', ...copyOf(w.provider, w.store.getAgent(garden)!) });
    expect(w.store.getAgent(garden)).toMatchObject({ state: 'STOPPED', stateReason: words });
    expect(dockerHoldOf(w.store, garden)).toMatchObject({ alone: true, was: 'RUNNING', volume: 'garden-vol' });
    const listed = (await send(w, 'GET', '/v1/agents')).json() as Array<{ id: string; dockerHold?: unknown }>;
    expect(listed.find((a) => a.id === garden)?.dockerHold).toEqual({ context: 'desktop-linux', alone: true });
    expect((await send(w, 'POST', `/v1/agents/${garden}/start`, {})).json()).toEqual({ error: words, held: 'docker' });
    w.provider.goneVolumes.delete(refOf(w, garden));
    await reconcile(w, 'desktop-linux');
    expect(dockerHoldOf(w.store, garden)).toBeUndefined();
    expect(w.store.getAgent(garden)).toMatchObject({ state: 'RUNNING' });
    expect(w.store.getAgent(garden)?.stateReason).toBeFalsy();
  });

  it.each([
    ['stopped', 'STOPPED'],
    ['running', 'RUNNING'],
  ] as const)('#5: held by itself while its volume alone was gone, its container %s: let go once the volume is back, and %s with no reason', async (_how, after) => {
    const w = await house();
    const kitchen = await seedRunningAgent(w, { id: 'kitchen', slug: 'kitchen', accountId: 'kitchenbot' });
    const porch = await seedRunningAgent(w, { id: 'porch', slug: 'porch', accountId: 'porchbot' });
    if (after === 'STOPPED') { await w.provider.stop(refOf(w, porch)); w.store.setAgentState(porch, 'STOPPED'); }
    w.provider.goneVolumes.add(refOf(w, porch));
    await reconcile(w, 'desktop-linux');
    expect(w.store.getAgent(porch)).toMatchObject({ state: 'STOPPED', stateReason: volumeGoneWords({ context: 'desktop-linux', ...copyOf(w.provider, w.store.getAgent(porch)!) }) });
    w.provider.goneVolumes.delete(refOf(w, porch));
    await reconcile(w, 'desktop-linux');
    expect(dockerHoldOf(w.store, porch)).toBeUndefined();
    expect(w.store.getAgent(porch)).toMatchObject({ state: after });
    expect(w.store.getAgent(porch)?.stateReason).toBeFalsy();
    expect(w.store.getAgent(kitchen)).toMatchObject({ state: 'RUNNING' });
  });

  it('#6: a rebuild a Docker did not answer for fails its operation with the words, but the rebuild policy and a start do not wait on it; one refused by the hold does', async () => {
    const w = await house();
    const kitchen = await seedRunningAgent(w, { id: 'kitchen', slug: 'kitchen', accountId: 'kitchenbot' });
    const porch = await seedRunningAgent(w, { id: 'porch', slug: 'porch', accountId: 'porchbot' });
    const listing = w.provider.volumesThere.bind(w.provider);
    w.provider.volumesThere = async () => { throw new ProviderError('volume ls failed: made-up timeout', "Couldn't ask Docker for its volumes."); };
    expect(await rebuildAgent(deps(w), kitchen)).toMatchObject({ state: 'RUNNING' });
    expect(renderRefusalOf(kitchen)).toBe(volumesUnansweredWords());
    expect(renderRefusedRecently(kitchen)).toBe(false);
    w.provider.volumesThere = listing;
    w.provider.goneVolumes.add(refOf(w, porch));
    await rebuildAgent(deps(w), porch);
    expect(renderRefusedRecently(porch)).toBe(true);
  });

  it('review 2 #3: a wake\'s rebuild a Docker did not answer for leaves it asleep, to wake at its next message; one refused by the hold gives the wake up', async () => {
    const w = await house();
    const kitchen = await seedRunningAgent(w, { id: 'kitchen', slug: 'kitchen', accountId: 'kitchenbot' });
    const porch = await seedRunningAgent(w, { id: 'porch', slug: 'porch', accountId: 'porchbot' });
    const garden = await seedRunningAgent(w, { id: 'garden', slug: 'garden', accountId: 'gardenbot' });
    const hib = w.routes!.services.hibernation.deps;
    for (const id of [kitchen, porch]) await hibernateAgent(hib, w.store.getAgent(id)!, 'test');
    const wakeRebuild = async (id: string) => {
      hib.rebuildOnWake!(w.store.getAgent(id)!, 'a change waited while it slept');
      await w.routes!.services.lifecycle.queue.inFlight(id);
      for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    };
    const listing = w.provider.volumesThere.bind(w.provider);
    w.provider.volumesThere = async () => { throw new ProviderError('volume ls failed: made-up timeout', "Couldn't ask Docker for its volumes."); };
    await wakeRebuild(kitchen);
    expect(w.store.listEvents([kitchen], 20).map((e) => e.event)).toContain('rebuild.on_wake');
    expect(w.store.getAgent(kitchen)).toMatchObject({ state: 'STOPPED', hibernatedAt: expect.any(String) });
    expect(w.store.listEvents([kitchen], 20).map((e) => e.event)).not.toContain('hibernate.wake_abandoned');
    w.provider.volumesThere = listing;
    w.provider.goneVolumes.add(refOf(w, porch));
    await wakeRebuild(porch);
    expect(w.store.getAgent(porch)?.hibernatedAt).toBeFalsy();
    expect(w.store.listEvents([porch], 20).map((e) => e.event)).toContain('hibernate.wake_abandoned');
    expect(w.store.getAgent(garden)).toMatchObject({ state: 'RUNNING' });
  });

  it('#7: a setup a Docker did not answer for fails as a setup does: FAILED with the words, its answered step no longer waiting, not left parked with nothing to run it', async () => {
    const w = await house();
    const kitchen = await seedRunningAgent(w, { id: 'kitchen', slug: 'kitchen', accountId: 'kitchenbot' });
    w.store.setAgentState(kitchen, 'FAILED', RUNTIME_MISSING_REASON);
    w.store.setAgentState(kitchen, 'PROVISIONING');
    w.store.setAgentPendingAction(kitchen, { type: 'bot_token', instructions: 'made-up: paste a token', received: true });
    w.provider.volumesThere = async () => { throw new ProviderError('volume ls failed: made-up timeout', "Couldn't ask Docker for its volumes."); };
    expect((await runProvisionSteps(deps(w), kitchen)).agent).toMatchObject({ state: 'FAILED', stateReason: volumesUnansweredWords() });
    expect(w.store.getAgent(kitchen)?.pendingAction).toBeFalsy();
    expect(dockerHoldOf(w.store, kitchen)).toBeUndefined();
  });

  it('#7: one parked on its bot with the answer in, its setup refused by the hold, has its setup queued when the sweep lets it go; one not parked does not', async () => {
    const w = await house();
    w.provider.context = 'desktop-linux';
    const kitchen = await seedRunningAgent(w, { id: 'kitchen', slug: 'kitchen', accountId: 'kitchenbot' });
    const garden = await seedRunningAgent(w, { id: 'garden', slug: 'garden', accountId: 'gardenbot' });
    const porch = await seedRunningAgent(w, { id: 'porch', slug: 'porch', accountId: 'porchbot' });
    w.store.setAgentState(kitchen, 'FAILED', RUNTIME_MISSING_REASON);
    w.store.setAgentState(kitchen, 'PROVISIONING');
    w.store.setAgentPendingAction(kitchen, { type: 'bot_token', instructions: 'made-up: paste a token', received: true });
    w.store.setAgentState(garden, 'FAILED', RUNTIME_MISSING_REASON);
    for (const id of [kitchen, garden]) w.provider.goneVolumes.add(refOf(w, id));
    for (const id of [kitchen, garden]) await runProvisionSteps(deps(w), id);
    expect(w.store.getAgent(kitchen)).toMatchObject({ state: 'PROVISIONING', pendingAction: { received: true } });
    expect(dockerHoldOf(w.store, kitchen)).toMatchObject({ alone: true });
    expect(dockerHoldOf(w.store, garden)).toMatchObject({ alone: true });
    for (const id of [kitchen, garden]) w.provider.goneVolumes.delete(refOf(w, id));
    const setupWaits = vi.fn();
    await reconcileAgents(w.store, w.providers, () => {}, { markedRunning: () => {}, dockerContext: () => 'desktop-linux', setupWaits });
    expect(setupWaits.mock.calls).toEqual([[kitchen]]);
    for (const id of [kitchen, garden]) expect(dockerHoldOf(w.store, id)).toBeUndefined();
    expect(w.store.getAgent(porch)).toMatchObject({ state: 'RUNNING' });
  });
});


describe('HB-1743: a copy into a held agent\'s volume made while Hatchabot runs does not let the hold go before it ends', () => {
  /**
   * The kitchen held by itself (its volume not on this Docker, the porch's
   * is); then a copy into its volume begins, by hand, with Hatchabot
   * running: its volume is there from the copy's first byte, and the copy's
   * container, which is not Hatchabot's, has it mounted until it ends.
   */
  async function copying() {
    const w = await house();
    w.provider.context = 'desktop-linux';
    const kitchen = await seedRunningAgent(w, { id: 'kitchen', slug: 'kitchen', accountId: 'kitchenbot', memory: 'pancakes on sundays' });
    const porch = await seedRunningAgent(w, { id: 'porch', slug: 'porch', accountId: 'porchbot' });
    await onAnotherDocker(w, kitchen);
    await reconcile(w, 'desktop-linux');
    const words = w.store.getAgent(kitchen)!.stateReason!;
    expect(dockerHoldOf(w.store, kitchen)).toMatchObject({ alone: true });
    // The copy has begun: half its files, and its container on the volume.
    await w.provider.importState(refOf(w, kitchen), Buffer.from('pancakes on'));
    w.provider.othersOn.set(refOf(w, kitchen), ['made-up-copy']);
    return { w, kitchen, porch, words };
  }

  it('the sweep keeps it held, stopped, its reason and its Retry and Start refusals naming the copy\'s container, and says why on its timeline once; once that container has stopped it is let go, and Retry brings it back on the whole copy', async () => {
    const { w, kitchen, words } = await copying();
    const events: Array<[string, Record<string, unknown>]> = [];
    await reconcileAgents(w.store, w.providers, (e, d) => { events.push([e, d]); }, { markedRunning: () => {}, dockerContext: () => 'desktop-linux' });
    expect(dockerHoldOf(w.store, kitchen)).toMatchObject({ alone: true, copying: ['made-up-copy'] });
    // Its words alone said to copy its volume, which its owner is doing: they say who still writes into it (S14 review 1 #2).
    const kept = copyingWords(['made-up-copy'], 'desktop-linux');
    expect(kept).toContain("a container that is not Hatchabot's (made-up-copy) can still write into it, so a copy into it may not have finished: it is let go once that container has stopped. If it is no copy, stop it (docker --context desktop-linux stop made-up-copy).");
    expect(w.store.getAgent(kitchen)).toMatchObject({ state: 'STOPPED', stateReason: kept });
    expect(events.filter(([e]) => e === 'reconcile.hold_kept')).toEqual([['reconcile.hold_kept', { agentId: kitchen, others: ['made-up-copy'] }]]);
    expect(events.some(([e]) => e === 'reconcile.docker_released')).toBe(false);
    expect(eventLabel('reconcile.hold_kept', { others: ['made-up-copy'] })).toMatch(/^still held: its volume is on Hatchabot's Docker now, but a container that is not Hatchabot's \(made-up-copy\) can still write into it \(running, paused or not started yet, mounted read-write\), so a copy into it may not have finished/);
    // The page is given the copy's container and its context, so its 🐳 notice gives the copy's words, not the hold's own (HB-1759); a Retry and a Start are refused, naming the container, nothing made.
    expect(((await send(w, 'GET', '/v1/agents')).json() as Array<{ id: string; dockerHold?: unknown }>).find((a) => a.id === kitchen)?.dockerHold)
      .toEqual({ context: 'desktop-linux', alone: true, copying: ['made-up-copy'], copyingContext: 'desktop-linux' });
    const made = vi.spyOn(w.provider, 'provision');
    for (const asked of ['provision', 'start']) {
      const refused = await send(w, 'POST', `/v1/agents/${kitchen}/${asked}`, {});
      expect(refused.statusCode).toBe(409);
      expect(refused.json()).toEqual({ error: kept, held: 'docker' });
    }
    // Written once on its timeline while it lasts, not at every pass.
    const log = reconcileEventLog(w.store, () => {});
    await reconcileAgents(w.store, w.providers, log, { markedRunning: () => {}, dockerContext: () => 'desktop-linux' });
    await reconcileAgents(w.store, w.providers, log, { markedRunning: () => {}, dockerContext: () => 'desktop-linux' });
    expect(w.store.listEvents([kitchen], 50).filter((e) => e.event === 'reconcile.hold_kept')).toHaveLength(1);
    // The copy ends: its container goes (--rm), the whole volume is there.
    await w.provider.importState(refOf(w, kitchen), Buffer.from('pancakes on sundays'));
    w.provider.othersOn.delete(refOf(w, kitchen));
    await reconcile(w, 'desktop-linux');
    expect(dockerHoldOf(w.store, kitchen)).toBeUndefined();
    expect(made).not.toHaveBeenCalled();
    expect((await send(w, 'POST', `/v1/agents/${kitchen}/provision`, {})).statusCode).toBe(202);
    await until('the kitchen is back', () => w.store.getAgent(kitchen)?.state === 'RUNNING');
    expect((await w.provider.exportState(refOf(w, kitchen))).toString()).toBe('pancakes on sundays');
  });

  it('a setup parked on its bot with its answer in is not queued while the copy runs; it is once the copy\'s container is gone', async () => {
    const { w, kitchen } = await copying();
    w.store.setAgentState(kitchen, 'FAILED', RUNTIME_MISSING_REASON);
    w.store.setAgentState(kitchen, 'PROVISIONING');
    w.store.setAgentPendingAction(kitchen, { type: 'bot_token', instructions: 'made-up: paste a token', received: true });
    const setupWaits = vi.fn();
    await reconcileAgents(w.store, w.providers, () => {}, { markedRunning: () => {}, dockerContext: () => 'desktop-linux', setupWaits });
    expect(setupWaits).not.toHaveBeenCalled();
    expect(dockerHoldOf(w.store, kitchen)).toBeDefined();
    w.provider.othersOn.delete(refOf(w, kitchen));
    await reconcileAgents(w.store, w.providers, () => {}, { markedRunning: () => {}, dockerContext: () => 'desktop-linux', setupWaits });
    expect(setupWaits.mock.calls).toEqual([[kitchen]]);
  });

  it('a setup or rebuild that reaches it while the copy runs (the boot\'s resumed one, a token come in) is refused at its provision, in words that name the copy\'s container, keeps it held, and makes nothing', async () => {
    const { w, kitchen, words } = await copying();
    const kept = copyingWords(['made-up-copy'], 'desktop-linux');
    const made = vi.spyOn(w.provider, 'provision');
    expect(await rebuildAgent(deps(w), kitchen)).toMatchObject({ state: 'STOPPED', stateReason: kept });
    w.store.setAgentState(kitchen, 'FAILED', words);
    expect((await runProvisionSteps(deps(w), kitchen)).agent).toMatchObject({ state: 'FAILED', stateReason: kept });
    expect(made).not.toHaveBeenCalled();
    expect(dockerHoldOf(w.store, kitchen)).toMatchObject({ alone: true, copying: ['made-up-copy'] });
  });

  it('a copy made with docker create and docker cp, its container made and not started, keeps it held; one that has exited, or a container that mounts the volume read-only, does not (S14 review 1 #2, #5)', async () => {
    const { w, kitchen, words } = await copying();
    w.provider.othersOn.set(refOf(w, kitchen), [{ name: 'made-up-copy', state: 'created' }]);
    await reconcile(w, 'desktop-linux');
    expect(dockerHoldOf(w.store, kitchen)).toMatchObject({ copying: ['made-up-copy'] });
    expect(w.store.getAgent(kitchen)!.stateReason).toBe(copyingWords(['made-up-copy'], 'desktop-linux'));
    // It has ended (or it was a backup of the owner's that only reads): let go, its Retry offered on the copy.
    w.provider.othersOn.set(refOf(w, kitchen), [{ name: 'made-up-copy', state: 'exited' }, { name: 'made-up-backup-reader', readOnly: true }]);
    await reconcile(w, 'desktop-linux');
    expect(dockerHoldOf(w.store, kitchen)).toBeUndefined();
    expect(w.store.getAgent(kitchen)).toMatchObject({ state: 'FAILED', stateReason: RUNTIME_MISSING_REASON });
  });

  it('its volume gone again while the copy\'s container was named: the hold no longer names it, and its reason is the hold\'s own words again', async () => {
    const { w, kitchen, words } = await copying();
    await reconcile(w, 'desktop-linux');
    expect(dockerHoldOf(w.store, kitchen)?.copying).toEqual(['made-up-copy']);
    w.provider.othersOn.delete(refOf(w, kitchen));
    await w.provider.destroy(refOf(w, kitchen), { purge: true });
    await reconcile(w, 'desktop-linux');
    expect(dockerHoldOf(w.store, kitchen)).toMatchObject({ alone: true });
    expect(dockerHoldOf(w.store, kitchen)?.copying).toBeUndefined();
    expect(w.store.getAgent(kitchen)!.stateReason).toBe(words);
  });

  it('a Docker that does not say which containers have the volume decides nothing: kept, and said', async () => {
    const { w, kitchen } = await copying();
    w.provider.othersOn.delete(refOf(w, kitchen));
    w.provider.othersOnVolume = async () => { throw new ProviderError('made-up: ps did not answer', "Couldn't ask Docker which containers have its volume."); };
    const events: Array<[string, Record<string, unknown>]> = [];
    await reconcileAgents(w.store, w.providers, (e, d) => { events.push([e, d]); }, { markedRunning: () => {}, dockerContext: () => 'desktop-linux' });
    expect(dockerHoldOf(w.store, kitchen)).toBeDefined();
    expect(events.filter(([e]) => e === 'reconcile.hold_kept')).toEqual([['reconcile.hold_kept', { agentId: kitchen, unanswered: 'made-up: ps did not answer' }]]);
    expect(eventLabel('reconcile.hold_kept', { unanswered: 'x' })).toMatch(/^still held: its volume is on Hatchabot's Docker now, but Docker did not say which containers can write into it/);
  });

  it('held while the Docker had none of the agents: a copy into one\'s volume keeps that one held too, and is asked only for the one whose volume is there', async () => {
    const w = await house();
    w.provider.context = 'desktop-linux';
    const kitchen = await seedRunningAgent(w, { id: 'kitchen', slug: 'kitchen', accountId: 'kitchenbot', memory: 'pancakes on sundays' });
    const porch = await seedRunningAgent(w, { id: 'porch', slug: 'porch', accountId: 'porchbot' });
    await onAnotherDocker(w, kitchen, porch);
    await reconcile(w, 'desktop-linux');
    expect(w.store.getAgent(kitchen)!.stateReason).toMatch(HELD);
    await w.provider.importState(refOf(w, kitchen), Buffer.from('pancakes'));
    w.provider.othersOn.set(refOf(w, kitchen), ['made-up-copy']);
    const asked = vi.spyOn(w.provider, 'othersOnVolume');
    await reconcile(w, 'desktop-linux');
    expect(asked.mock.calls).toEqual([[refOf(w, kitchen)]]);
    expect(dockerHoldOf(w.store, kitchen)).toBeDefined();
    expect(dockerHoldOf(w.store, porch)).toBeDefined();
  });

  it('held on one context, moved as its words ask, a copy container on the new one: its reason and its Retry and Start refusals name the new context in the stop command, and no longer say the Docker has none of the agents (S14 review 2 #1)', async () => {
    const w = await house();
    w.provider.context = 'desktop-linux';
    const kitchen = await seedRunningAgent(w, { id: 'kitchen', slug: 'kitchen', accountId: 'kitchenbot', memory: 'pancakes on sundays' });
    const porch = await seedRunningAgent(w, { id: 'porch', slug: 'porch', accountId: 'porchbot' });
    await onAnotherDocker(w, kitchen, porch);
    await reconcile(w, 'desktop-linux');
    expect(dockerHoldOf(w.store, kitchen)).toMatchObject({ context: 'desktop-linux' });
    // DOCKER_CONTEXT=default in .env and a restart: the kitchen's volume is there, a container still writing into it.
    w.provider.context = 'default';
    await w.provider.importState(refOf(w, kitchen), Buffer.from('pancakes'));
    w.provider.othersOn.set(refOf(w, kitchen), ['made-up-copy']);
    await reconcile(w, 'default');
    const reason = w.store.getAgent(kitchen)!.stateReason!;
    expect(reason).toBe(copyingWords(['made-up-copy'], 'default'));
    expect(reason).toContain('(docker --context default stop made-up-copy)');
    expect(reason).toContain('its volume is on Hatchabot\'s Docker (the docker context "default") now');
    expect(reason).not.toContain('desktop-linux');
    expect(reason).not.toMatch(HELD);
    for (const asked of ['provision', 'start']) {
      const refused = await send(w, 'POST', `/v1/agents/${kitchen}/${asked}`, {});
      expect(refused.statusCode).toBe(409);
      expect(refused.json()).toEqual({ error: reason, held: 'docker' });
    }
    // And a setup that reaches it is refused in the same words, from the provision's guard.
    w.store.setAgentState(kitchen, 'FAILED', reason);
    expect((await runProvisionSteps(deps(w), kitchen)).agent).toMatchObject({ state: 'FAILED', stateReason: reason });
  });
});

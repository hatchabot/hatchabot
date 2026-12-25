import { createServer, type AddressInfo } from 'node:net';
import { expect, it, vi } from 'vitest';
import type { ChannelConnector } from '../src/channels/connector.js';
import { ChannelSetupRequired } from '../src/channels/channel.js';
import * as lifecycle from '../src/api/agents/lifecycleRoutes.js';
import { busyWaiters, heldFor, markBusy } from '../src/orchestrator/coordination/busy.js';
import { newBootForTests } from '../src/orchestrator/coordination/operations.js';
import { reconcileAgents } from '../src/orchestrator/lifecycle/reconcile.js';
import { inChannelConfigTurn } from '../src/orchestrator/members/members.js';
import { as, makeWorld, OWNER, restartWorld, seedRunningAgent, type World } from './support/world.js';
import { until } from './helpers/until.js';
import { onShell } from './helpers/modelCommands.js';
import { gate } from './support/patchWorld.js';
import { BUDGET_READ } from './helpers/agentsMdReads.js';

/**
 * Work a stop's drain must carry to its end, or leave on disk for the next
 * start (HB-1698): stopped in the middle, as a machine stops, and judged in
 * the process after it, over the database the stop closed.
 *
 * The data is made up.
 */

/** A Discord application id: Discord-shaped, as the code requires. */
const APP = '1234567890123456789';

/** A Discord platform whose answer to a bot's check the test holds. */
function heldDiscord() {
  let asked!: () => void, answer!: () => void;
  const checking = new Promise<void>((r) => { asked = r; });
  const answered = new Promise<void>((r) => { answer = r; });
  const connector: ChannelConnector = {
    kind: 'discord', label: 'Discord',
    fields: [{ key: 'token', label: 'Token', pattern: /^made-up-/, help: 'starts with made-up-' }],
    secretValue: (c) => String(c.token),
    credsFromSecret: (secret) => ({ token: secret }),
    async verify() {
      asked();
      await answered;
      return { accountId: APP, displayName: '@Pantry in Home', deepLink: 'https://example.invalid/discord', settings: {}, warnings: [] };
    },
  };
  return { connector, checking, answer };
}

/** Its setups' operations. */
const setups = (w: World, id: string) => w.store.listOperations([id], 20).filter((o) => o.kind === 'provision');

/** No Telegram bot is free: a setup makes the agent web-only. Counts the setups that asked. */
function noBotFree(w: World) {
  let asked = 0;
  w.channel.provision = async () => { asked++; throw new ChannelSetupRequired('No Telegram bot is free.', 'made-up-resume'); };
  return () => asked;
}

/**
 * An archived agent whose Unarchive was taken before the stop: its parked
 * Discord bot was still being checked when the stop began, and the request
 * answered once it was. Then the process after it, before its start's
 * recovery, with the one setup the Unarchive queued.
 */
async function unarchivedAcrossStop() {
  const discord = heldDiscord();
  const w = await makeWorld(OWNER, 0, { closeDatabase: true, connectors: { discord: discord.connector } });
  const id = await seedRunningAgent(w);
  const archived = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/archive`, headers: as(), payload: {} });
  expect(archived.statusCode, archived.body).toBe(200);
  await w.secrets.put(`discord-pool/${APP}`, 'made-up-discord-value');
  w.store.upsertDiscordBot({ applicationId: APP, secretRef: `discord-pool/${APP}`, ownerId: OWNER, servers: [], warnings: [], addedAt: 'now', kind: 'discord', archivedFor: id });
  // The machine's channel, so every process after shares it and its count.
  const provisions = noBotFree(w);

  const restoring = w.f.inject({ method: 'POST', url: `/v1/agents/${id}/restore`, headers: as(), payload: {} });
  await discord.checking;
  const stopping = w.routes!.stop();
  discord.answer();
  const restored = await restoring;
  expect(restored.statusCode, restored.body).toBe(202);
  await stopping;

  const next = await restartWorld(w);
  newBootForTests();
  const [queued, ...more] = setups(next, id);
  expect(more).toEqual([]);
  expect(queued).toMatchObject({ status: 'queued' });
  expect(provisions()).toBe(0);
  return { next, id, opId: queued!.id, provisions };
}

/** The start's first sweep, as the boot runs it before its recovery. */
const reconcile = (w: World) => reconcileAgents(w.store, w.providers, () => {}, { markedRunning: () => {} });

/** Its setup ran once, as the operation queued for it, and no other setup is left. */
function setUpOnce(w: World, id: string, opId: string, provisions: number) {
  expect(w.store.getAgent(id)).toMatchObject({ state: 'RUNNING', webOnly: true });
  expect(w.store.getChannelForAgent(id, 'discord')?.accountId).toBe(APP);
  expect(setups(w, id).map((o) => [o.id, o.status])).toEqual([[opId, 'succeeded']]);
  expect(provisions).toBe(1);
}

const setupEnded = (w: World, id: string) => until('its setup to end', () => w.store.getAgent(id)?.state === 'RUNNING' && setups(w, id).every((o) => o.status !== 'running'));

// Its Unarchive was taken before the stop, and its parked Discord bot was
// still being checked when the stop began. Then it marked the agent
// PROVISIONING and asked for its setup, which the stopping queue dropped: the
// request answered as if setup ran, and the next start's reconcile failed the
// agent ("Setup was interrupted — tap Retry").
it('an Unarchive taken before the stop has its setup run once at the next start, not failed by it (HB-1698)', async () => {
  const { next, id, opId, provisions } = await unarchivedAcrossStop();
  let again: World | undefined;
  try {
    await reconcile(next);
    expect(next.store.getAgent(id)).toMatchObject({ state: 'PROVISIONING' });
    await next.routes!.resumeOperations();
    await setupEnded(next, id);
    setUpOnce(next, id, opId, provisions());
    // And the start after that has nothing of it left to run.
    again = await restartWorld(next);
    newBootForTests();
    await reconcile(again);
    await again.routes!.resumeOperations();
    setUpOnce(again, id, opId, provisions());
  } finally {
    const last = again ?? next;
    await last.routes!.stop();
    await last.f.close();
  }
});

// The start's clean-up of a member's access held the agent when the setup
// left for it came up: the setup was marked running, refused by the holder,
// and failed, with no answered step to ask for it again (HB-1698 review).
it("a setup left for the next start waits, queued, for the start's member clean-up holding its agent, then runs once (HB-1698)", async () => {
  const { next, id, opId, provisions } = await unarchivedAcrossStop();
  // A member's access the start settles, in a turn the test holds: the clean-up holds the agent all that time.
  next.store.members.reserveAccess('grant', {
    agent_id: id, kind: 'telegram', bot_account: 'kitchenbot', sender_id: '100200300', user_id: 'user-member', source_user_id: null, seat_id: 'seat-made-up', generation: 0,
  });
  let letGo!: () => void;
  const held = new Promise<void>((r) => { letGo = r; });
  const turn = inChannelConfigTurn(next.store, id, () => held);
  try {
    await reconcile(next);
    const resuming = next.routes!.resumeOperations();
    await until('the clean-up to hold the agent, and its setup to be asked for',
      () => heldFor(id) === 'member-grant' && (busyWaiters(id) > 0 || next.store.getOperation(opId)?.status !== 'queued'));
    expect(next.store.getOperation(opId)).toMatchObject({ status: 'queued' });
    expect(next.store.getAgent(id)).toMatchObject({ state: 'PROVISIONING' });
    expect(provisions()).toBe(0);
    letGo();
    await turn;
    await resuming;
    await setupEnded(next, id);
    setUpOnce(next, id, opId, provisions());
  } finally {
    letGo();
    await next.routes!.stop();
    await next.f.close();
  }
});

// The state came first, on its own, and the setup's operation after it: an
// operation that could not be written left an agent setting up with nothing
// to run it, and the request answered as if all was well (HB-1698 review).
it('an Unarchive whose setup cannot be queued changes nothing and says so; asked again, it brings the agent back (HB-1698)', async () => {
  const w = await makeWorld(OWNER, 0);
  const id = await seedRunningAgent(w);
  try {
    const archived = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/archive`, headers: as(), payload: {} });
    expect(archived.statusCode, archived.body).toBe(200);
    const provisions = noBotFree(w);
    const refused = vi.spyOn(w.store, 'insertOperation').mockImplementationOnce(() => { throw new Error('database or disk is full'); });
    const failed = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/restore`, headers: as(), payload: {} });
    expect(failed.statusCode, failed.body).toBe(500);
    expect(failed.json().error).toMatch(/try again/);
    expect(w.store.getAgent(id)).toMatchObject({ state: 'ARCHIVED' });
    expect(w.store.getAgent(id)?.webOnlyIfNoBot).toBeFalsy();
    expect(setups(w, id)).toEqual([]);
    refused.mockRestore();
    const restored = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/restore`, headers: as(), payload: {} });
    expect(restored.statusCode, restored.body).toBe(202);
    await setupEnded(w, id);
    expect(setups(w, id).map((o) => o.status)).toEqual(['succeeded']);
    expect(provisions()).toBe(1);
  } finally {
    await w.routes!.stop();
    await w.f.close();
  }
});

/** Let the stop take every step it can without what the test holds. */
const stepsAround = async () => { for (let i = 0; i < 20; i++) await new Promise<void>((r) => setImmediate(r)); };

/** Its first provider call of what follows a Start or a Rebuild, held, through the services as the routes wire them. */
function holdOnce(when: () => boolean) {
  const g = gate();
  let taken = false;
  return {
    ...g,
    /** In the call: held if it is the first one asked while `when` holds. */
    async pass() { if (!taken && when()) { taken = true; g.reach(); await g.held; } },
  };
}

/** A stopped agent of a world, and a closing step that says when the stop has let the database go. */
async function stoppedAgent() {
  const w = await makeWorld();
  const id = await seedRunningAgent(w);
  const stopped = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/stop`, headers: as(), payload: {} });
  expect(stopped.statusCode, stopped.body).toBe(200);
  const closed = vi.fn();
  w.shutdown!.last('the test sees the database let go', closed);
  const report = vi.spyOn(w.shutdown!, 'report');
  return { w, id, closed, report };
}

// What follows a Start (its stale pins and console guests, which wait for its
// gateway; its memory budget's words, which read its AGENTS.md) was a
// dropped promise: the stop closed the database and disposed of the
// providers under it (HB-1698). Each is held at its first provider call, as
// the routes wire it, and let go one after the other.
it.each(['the gateway check first', 'the budget read first'] as const)("what follows a Start is the stop's drain's until each part ends, through the wired services: %s (HB-1698)", async (order) => {
  const { w, id, closed, report } = await stoppedAgent();
  const up = () => w.store.getAgent(id)?.state === 'RUNNING';
  const gatewayLook = holdOnce(up);
  const budgetRead = holdOnce(up);
  const status = w.provider.status.bind(w.provider);
  vi.spyOn(w.provider, 'status').mockImplementation(async (ref) => { await gatewayLook.pass(); return status(ref); });
  const shell = w.provider.execShell.bind(w.provider);
  onShell(w.provider, async (ref, script, opts) => {
    if (BUDGET_READ.test(script)) await budgetRead.pass();
    return shell(ref, script, opts);
  });
  try {
    const started = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/start`, headers: as(), payload: {} });
    expect(started.statusCode, started.body).toBe(200);
    await Promise.all([gatewayLook.reached, budgetRead.reached]);
    const stopping = w.routes!.stop();
    await stepsAround();
    expect(closed).not.toHaveBeenCalled();
    const [first, second] = order === 'the gateway check first' ? [gatewayLook, budgetRead] : [budgetRead, gatewayLook];
    first.open();
    await stepsAround();
    expect(closed).not.toHaveBeenCalled();
    second.open();
    await stopping;
    expect(closed).toHaveBeenCalledOnce();
    expect(report).not.toHaveBeenCalled();
  } finally {
    gatewayLook.open(); budgetRead.open();
    await w.routes!.stop();
    await w.f.close();
  }
});

it("a rebuilt agent's browser sweep is the stop's drain's until it ends, through the wired services (HB-1698)", async () => {
  const w = await makeWorld();
  const id = await seedRunningAgent(w);
  w.store.setAgentBrowser(id, true);
  const closed = vi.fn();
  w.shutdown!.last('the test sees the database let go', closed);
  const rebuilt = () => w.store.listOperations([id], 20).some((o) => o.kind === 'rebuild' && o.status === 'succeeded');
  const sweep = holdOnce(rebuilt);
  const ensure = w.provider.ensureBrowser.bind(w.provider);
  vi.spyOn(w.provider, 'ensureBrowser').mockImplementation(async (spec) => { await sweep.pass(); return ensure(spec); });
  try {
    const asked = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/rebuild`, headers: as(), payload: {} });
    expect(asked.statusCode, asked.body).toBe(202);
    await sweep.reached;
    const stopping = w.routes!.stop();
    await stepsAround();
    expect(closed).not.toHaveBeenCalled();
    sweep.open();
    await stopping;
    expect(closed).toHaveBeenCalledOnce();
  } finally {
    sweep.open();
    await w.routes!.stop();
    await w.f.close();
  }
});

// Its stale pins and its console guests each waited for its gateway five
// seconds at a time, up to two minutes, deaf to the stop: one that stayed
// unhealthy held the stop's drain to its deadline (HB-1698 review).
it("a Start whose gateway stays unhealthy does not hold the stop: what follows it stops waiting as the stop begins (HB-1698)", async () => {
  const { w, id, closed, report } = await stoppedAgent();
  // A gateway of its own (listen(0)), never asked: its console guests' wait looks for it.
  const gateway = createServer();
  await new Promise<void>((r) => gateway.listen(0, '127.0.0.1', r));
  w.store.rawDb().prepare('UPDATE agents SET gateway_port = ?, gateway_token = ? WHERE id = ?').run((gateway.address() as AddressInfo).port, 'made-up-gateway-value', id);
  const status = w.provider.status.bind(w.provider);
  let looks = 0;
  vi.spyOn(w.provider, 'status').mockImplementation(async (ref) => {
    const st = await status(ref);
    if (w.store.getAgent(id)?.state !== 'RUNNING') return st;
    looks++;
    return { ...st, healthy: false };
  });
  try {
    const started = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/start`, headers: as(), payload: {} });
    expect(started.statusCode, started.body).toBe(200);
    // Its stale pins' and its console guests' first looks, each then waiting five seconds.
    await until('what follows the Start to find its gateway unhealthy', () => looks >= 2);
    await w.routes!.stop();
    expect(closed).toHaveBeenCalledOnce();
    expect(report).not.toHaveBeenCalled();
    expect(looks).toBe(2);
  } finally {
    await w.f.close();
    await new Promise<void>((r) => gateway.close(() => r()));
  }
});

// HB-1698 release review: a queued setup waiting behind another holder of its
// agent (inItsTurn) had no test of its ways out: the stop, the agent no longer
// waiting for it, and the half hour it waits at most.

/** Another holder of the agent (a change, a member's clean-up), as long as the test says: its release is safe to call twice. */
const holdAgent = (id: string) => markBusy(id);

/** The start's recovery, as the boot runs it: the stop's work (bootManagement.ts), so what it starts is the drain's. */
const recover = (w: World) => w.shutdown!.run(() => w.routes!.resumeOperations());

/** Its queued setup, waiting for the agent: asked for, refused by the holder, its operation still queued. */
const waitingBehind = (w: World, id: string, opId: string) =>
  until('its setup to wait for the agent', () => busyWaiters(id) > 0 && w.store.getOperation(opId)?.status === 'queued');

it.each(['keeps it through the stop', 'lets go as the stop begins'] as const)("a queued setup waiting for its agent when the stop comes is left queued, the stop does not wait for it, and the next start runs it once: the other holder %s (HB-1698)", async (holder) => {
  const { next, id, opId, provisions } = await unarchivedAcrossStop();
  const letGo = holdAgent(id);
  let again: World | undefined;
  try {
    await reconcile(next);
    await recover(next);
    await waitingBehind(next, id, opId);
    // A holder whose own end comes with the stop's first steps, after the queue's.
    if (holder === 'lets go as the stop begins') next.shutdown!.onStop('the other holder lets go', () => letGo());
    const report = vi.spyOn(next.shutdown!, 'report');
    await next.routes!.stop();
    expect(report).not.toHaveBeenCalledWith('drain', expect.anything());
    letGo();
    // Read in the process after it, from the database the stop closed.
    again = await restartWorld(next);
    newBootForTests();
    expect(again.store.getOperation(opId)).toMatchObject({ status: 'queued' });
    expect(provisions()).toBe(0);
    await reconcile(again);
    await again.routes!.resumeOperations();
    await setupEnded(again, id);
    setUpOnce(again, id, opId, provisions());
  } finally {
    letGo();
    const last = again ?? next;
    await last.routes!.stop();
    await last.f.close();
  }
});

it('a queued setup whose agent stops waiting for it while it waits is rolled back, and never runs (HB-1698)', async () => {
  const { next, id, opId, provisions } = await unarchivedAcrossStop();
  const letGo = holdAgent(id);
  try {
    await reconcile(next);
    await recover(next);
    await waitingBehind(next, id, opId);
    next.store.setAgentState(id, 'FAILED', 'Made up: set up another way meanwhile.');
    letGo();
    await until('its setup to be settled', () => next.store.getOperation(opId)?.status !== 'queued');
    expect(next.store.getOperation(opId)).toMatchObject({ status: 'rolled_back', outcome: 'The agent no longer needs its queued setup.' });
    expect(setups(next, id).map((o) => o.id)).toEqual([opId]);
    expect(next.store.getAgent(id)).toMatchObject({ state: 'FAILED' });
    expect(provisions()).toBe(0);
  } finally {
    letGo();
    await next.routes!.stop();
    await next.f.close();
  }
});

it('a queued setup whose agent stays held for half an hour fails it for a Retry, and keeps its held bot token (HB-1698)', async () => {
  const registered = vi.spyOn(lifecycle, 'registerLifecycleRoutes');
  const { next, id, opId, provisions } = await unarchivedAcrossStop();
  const queue = registered.mock.calls.at(-1)![1].lifecycle.queue;
  registered.mockRestore();
  // A pasted token, held by the channel for the setup to take.
  next.store.setAgentPendingAction(id, { type: 'bot_token', instructions: 'Paste its bot token.', received: true });
  const discarded = vi.spyOn(next.channel, 'discardPending');
  const letGo = holdAgent(id);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  try {
    // As the start's recovery asks for it (resumeAnsweredSteps), on the faked clock.
    queue.kickProvision(id, { queuedOperationId: opId });
    await vi.advanceTimersByTimeAsync(0);
    expect(busyWaiters(id)).toBe(1);
    await vi.advanceTimersByTimeAsync(30 * 60_000 - 1);
    expect(next.store.getOperation(opId)).toMatchObject({ status: 'queued' });
    await vi.advanceTimersByTimeAsync(1);
    const why = 'Setup could not start: the agent was busy with another change for 30 minutes. Tap Retry.';
    expect(next.store.getAgent(id)).toMatchObject({ state: 'FAILED', stateReason: why });
    expect(next.store.getAgent(id)?.pendingAction).toBeFalsy();
    expect(next.store.getOperation(opId)).toMatchObject({ status: 'failed', outcome: why });
    expect(discarded).not.toHaveBeenCalled();
    expect(provisions()).toBe(0);
  } finally {
    vi.useRealTimers();
    letGo();
    await next.routes!.stop();
    await next.f.close();
  }
});

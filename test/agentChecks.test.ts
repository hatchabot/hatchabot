import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyReply } from 'fastify';
import Database from 'better-sqlite3';
import { as, makeWorld, OWNER, seedRunningAgent, type World } from './support/world.js';
import { createAgentChecks } from '../src/api/agentChecks.js';
import { MACHINE_OWNER_ONLY } from '../src/api/routeContext.js';
import { markBusy } from '../src/orchestrator/coordination/busy.js';
import type { PendingConfirm } from '../src/mgmt/pendingStore.js';
import { opsNoteText } from '../src/ops/notify.js';
import { gate } from './support/patchWorld.js';
import { Store } from '../src/store/store.js';

/**
 * The checks a by-id route makes before it acts on an agent
 * (src/api/agentChecks.ts, HB-1619): who may see it, who may change it, who
 * is the machine's owner, and whether a long operation on disk or the busy
 * flag holds it. Each is a public-access guard (scripts/public-access-mutants.mjs
 * runs this file with each one taken out), so each is asked here through a
 * real route, as an owner, a member and a stranger see it. Every name is made up.
 */

const MEMBER = 'user-piano-teacher';
const STRANGER = 'user-next-door';
const BUSY_LINE = 'Another operation is already running on this agent.';

let w: World;
let agentId: string;
beforeEach(async () => {
  w = await makeWorld();
  agentId = await seedRunningAgent(w, {
    id: 'meal', name: 'Meal Planner', slug: 'meal-planner', accountId: 'MealPlannerBot',
    members: [{ userId: MEMBER, displayName: 'Piano teacher', channelUserId: '222', role: 'user' }],
  });
});
afterEach(async () => {
  w.routes?.stop();
  await w.f.close();
});

const call = (method: 'GET' | 'POST', url: string, who: string = OWNER) => w.f.inject({ method, url, headers: as(who) });

/** A long operation held for the owner's choice on disk: what operationRefuses answers, and its id. */
const holdOperation = (id: string) => {
  const at = new Date().toISOString();
  w.store.insertOperation({ id: `op-${id}`, agentId: id, hostId: 'h1', kind: 'move-host', params: {}, requestedAt: at, status: 'held', outcome: 'The move stopped half-way.', bootId: 'boot-0', finishedAt: null, updatedAt: at });
  return { error: 'The move stopped half-way. Choose what to do on its page first (Alerts).', operation: `op-${id}` };
};

describe('ownedAgent: only the owner may change an agent (HB-1619)', () => {
  it('its owner reads what the idle rule would do with it; a member and a stranger get 404', async () => {
    expect((await call('GET', `/v1/agents/${agentId}/hibernate`)).statusCode).toBe(200);
    for (const who of [MEMBER, STRANGER]) {
      const r = await call('GET', `/v1/agents/${agentId}/hibernate`, who);
      expect(r.statusCode, who).toBe(404);
      expect(r.json()).toEqual({ error: 'Not found' });
    }
  });

  it('a member and a stranger cannot stop it: 404, and it is still running', async () => {
    for (const who of [MEMBER, STRANGER]) {
      const r = await call('POST', `/v1/agents/${agentId}/stop`, who);
      expect(r.statusCode, who).toBe(404);
      expect(r.json()).toEqual({ error: 'Not found' });
    }
    expect(w.store.getAgent(agentId)!.state).toBe('RUNNING');
  });
});

describe('visibleAgent: an agent is seen by its owner and its members, nobody else (HB-1619)', () => {
  it('the owner and a member see it, each with their role; a stranger gets 404', async () => {
    const mine = await call('GET', `/v1/agents/${agentId}`);
    expect(mine.statusCode).toBe(200);
    expect(mine.json()).toMatchObject({ id: agentId, name: 'Meal Planner', role: 'owner' });
    const member = await call('GET', `/v1/agents/${agentId}`, MEMBER);
    expect(member.statusCode).toBe(200);
    expect(member.json()).toMatchObject({ id: agentId, role: 'user' });
    const stranger = await call('GET', `/v1/agents/${agentId}`, STRANGER);
    expect(stranger.statusCode).toBe(404);
    expect(stranger.json()).toEqual({ error: 'Not found' });
  });

  it('a member let go no longer sees it', async () => {
    w.store.revokeMembership(agentId, MEMBER);
    expect((await call('GET', `/v1/agents/${agentId}`, MEMBER)).statusCode).toBe(404);
  });
});

describe('ownsLocalHost: only the account that set the machine up is its owner (HB-1619)', () => {
  it('every account runs agents on this machine, but only its owner reads the machine\'s rebuild policy', async () => {
    // The local host is listed for every account (store.listHosts): its owner_id is what decides.
    expect(w.store.listHosts(STRANGER).some((h) => h.kind === 'local')).toBe(true);
    expect((await call('GET', '/v1/rebuild-policy')).statusCode).toBe(200);
    for (const who of [MEMBER, STRANGER]) {
      const r = await call('GET', '/v1/rebuild-policy', who);
      expect(r.statusCode, who).toBe(403);
      expect(r.json()).toEqual({ error: MACHINE_OWNER_ONLY });
    }
  });
});

describe('refuseAgentWork and operationRefuses: an agent held by other work refuses (HB-1619)', () => {
  it.each([
    ['GET', 'skills', 200, { canEdit: false }],
    ['GET', 'skills/status', 200, { status: 'busy', skills: [] }],
    ['GET', 'skills/hatchabot-writing/file', 409, { error: 'Wait for the current operation, then reopen the preview.' }],
    ['POST', 'console/approve', 409, { error: 'The agent is busy. Try again when its operation finishes.' }],
  ] as const)('answers %s %s from the reservation before querying operations', async (method, path, status, body) => {
    const release = markBusy(agentId, 'stop');
    try {
      const read = vi.spyOn(w.store, 'activeOperationFor').mockImplementation(() => { throw Error('reserved agent queried operations'); });
      const r = await call(method, `/v1/agents/${agentId}/${path}`);
      expect(r.statusCode, r.body).toBe(status);
      expect(r.json()).toMatchObject(body);
      expect(read).not.toHaveBeenCalled();
    } finally { release(); }
  });

  it.each(['start', 'patch'])('rechecks ownership for an early %s refusal', async path => {
    holdOperation(agentId);
    const get = w.store.getAgent.bind(w.store);
    vi.spyOn(w.store, 'getAgent').mockImplementationOnce(id => {
      const admitted = get(id);
      w.store.rawDb().prepare('UPDATE agents SET owner_id = ? WHERE id = ?').run(STRANGER, agentId);
      return admitted;
    });
    const operation = vi.spyOn(w.store, 'activeOperationFor');
    const r = path === 'start' ? await call('POST', `/v1/agents/${agentId}/start`)
      : await w.f.inject({ method: 'PATCH', url: `/v1/agents/${agentId}`, headers: as(), payload: { name: 400 } });
    expect([r.statusCode, r.json()]).toEqual([404, { error: 'Not found' }]);
    expect(operation).not.toHaveBeenCalled();
  });

  it.each(['runtime', 'rebuild', 'start_agent card'].flatMap(path =>
    ['held', 'running', 'busy', 'none'].map(state => ({ path, state }))
  ))('checks the requester after adoption during Start ($path, $state)', async ({ path, state }) => {
    w.store.setAgentState(agentId, 'STOPPED');
    w.store.setAgentImage(agentId, 'fixture-image');
    const pause = gate();
    vi.spyOn(w.provider, 'info').mockResolvedValue({ imageId: 'running-image' });
    vi.spyOn(w.provider, 'currentImageInfo').mockImplementation(async () => {
      pause.reach(); await pause.held;
      return { imageId: path === 'rebuild' ? 'other-image' : 'running-image' };
    });
    const card = path === 'start_agent card';
    if (card) {
      // The first account already has this slug, so the former owner's manager stays to hear the result.
      const manager = await seedRunningAgent(w, { id: 'manager', slug: 'manager', accountId: 'fixturemanager' });
      w.store.setAgentOps(manager, true);
      w.store.pinFirstAccount(STRANGER, OWNER);
      w.store.insertAgent({ ...w.store.getAgent(manager)!, id: 'other-manager', ownerId: STRANGER, runtimeRef: undefined, state: 'STOPPED' });
      const proposal: PendingConfirm = {
        id: 'c_start', ownerId: OWNER, chatId: 0, fromUserId: 0, messageId: 0, tool: 'start_agent', resolved: { agentId, agentName: 'Meal Planner' },
        summary: 'Start Meal Planner', source: 'agent', status: 'pending', createdAtMs: Date.now(), expiresAtMs: Date.now() + 60_000,
      };
      w.store.mgmtCards.putMgmtProposal(proposal);
    }
    const start = vi.spyOn(w.provider, 'start');
    const request = Promise.resolve(call('POST', card ? '/v1/proposals/c_start/confirm' : `/v1/agents/${agentId}/start`));
    await Promise.race([pause.reached, request.then(r => { throw Error(r.body); })]);
    let release: (() => void) | undefined;
    try {
      // Exercise the independent delivery check even with admission already held.
      w.store.rawDb().prepare('UPDATE agents SET owner_id = ? WHERE id = ?').run(STRANGER, agentId);
      expect(w.store.getAgent(agentId)?.ownerId).toBe(STRANGER);
      if (state === 'busy') release = markBusy(agentId);
      if (state === 'held' || state === 'running') {
        holdOperation(agentId);
        w.store.updateOperation(`op-${agentId}`, { status: state });
      }
    } finally { pause.open(); }
    const r = await request;
    release?.();
    if (card) {
      expect(r.statusCode).toBe(200);
      const outcome = `⚠ Failed — Start Meal Planner: Not found`;
      const note = opsNoteText(`Your owner confirmed the change you filed: "Start Meal Planner". Hatchabot reports: ${outcome}`);
      expect(w.store.getAgent('manager')?.ownerId).toBe(OWNER);
      expect(w.provider.execLog.filter(args => args[0] === 'agent' && args[2] === 'manager')).toEqual([['agent', '--agent', 'manager', '-m', note]]);
      expect(r.json().text).toBe(outcome);
      expect(w.store.getMgmtProposal<{ outcome: string }>('c_start')?.outcome).toBe(r.json().text);
    } else expect([r.statusCode, r.json()]).toEqual([404, { error: 'Not found' }]);
    expect(start).not.toHaveBeenCalled();
    expect(w.store.getAgent(agentId)?.state).toBe('STOPPED');
  });

  it('while the busy flag is held, Wake is refused with the busy line, not judged on its own rule', async () => {
    const release = markBusy(agentId, 'stop');
    try {
      const r = await call('POST', `/v1/agents/${agentId}/wake`);
      expect(r.statusCode).toBe(409);
      expect(r.json()).toEqual({ error: BUSY_LINE });
    } finally { release(); }
    // Let go, the route's own rule answers: it is not asleep.
    const free = await call('POST', `/v1/agents/${agentId}/wake`);
    expect(free.statusCode).toBe(409);
    expect(free.json()).toEqual({ error: 'It is not asleep.' });
  });

  it('a long operation on disk refuses with its own line and its id, before any rule of the route', async () => {
    const refusal = holdOperation(agentId);
    const release = markBusy(agentId, 'stop');
    try {
      const power = w.routes!.services.lifecycle.power;
      expect(power.startRefusal(w.store.getAgent(agentId))).toBe(refusal.error);
      const r = await call('POST', `/v1/agents/${agentId}/wake`);
      expect(r.statusCode).toBe(409);
      expect(r.json()).toEqual(refusal);
    } finally { release(); }
  });
});

describe('createAgentChecks, asked directly (HB-1619)', () => {
  /** A reply that keeps what was sent. */
  const replyStub = () => {
    const sent: { status?: number; body?: unknown } = {};
    const reply = { request: { principal: { ownerId: OWNER, via: 'identity' } }, code(n: number) { sent.status = n; return reply; }, send(b: unknown) { sent.body = b; return reply; } };
    return { reply: reply as unknown as FastifyReply, sent };
  };
  const world = () => {
    const store = new Store(new Database(':memory:'));
    store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
    store.insertAgent({ id: 'garden', ownerId: OWNER, name: 'Garden Notes', slug: 'garden-notes', state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1', persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now' } as never);
    return { store, agent: store.getAgent('garden')! };
  };

  it('refuseAgentWork refuses an agent being archived, whose checkpoint turn runs before the busy flag is taken', () => {
    const { store, agent } = world();
    let archiving = true;
    const checks = createAgentChecks({ store, isArchiving: (id) => id === 'garden' && archiving });
    const held = replyStub();
    expect(checks.refuseAgentWork(agent, held.reply)).toBe(true);
    expect(held.sent).toEqual({ status: 409, body: { error: BUSY_LINE } });
    archiving = false;
    const free = replyStub();
    expect(checks.refuseAgentWork(agent, free.reply)).toBe(false);
    expect(free.sent).toEqual({});
  });

  it('operationRefuses answers an operation on disk with its line and id, and nothing without one', () => {
    const { store, agent } = world();
    const checks = createAgentChecks({ store, isArchiving: () => false });
    const none = replyStub();
    expect(checks.operationRefuses(agent, none.reply)).toBe(false);
    expect(none.sent).toEqual({});
    const at = new Date().toISOString();
    store.insertOperation({ id: 'op-garden', agentId: 'garden', hostId: 'h1', kind: 'move-host', params: {}, requestedAt: at, status: 'held', outcome: 'The move stopped half-way.', bootId: 'boot-0', finishedAt: null, updatedAt: at });
    const held = replyStub();
    expect(checks.operationRefuses(agent, held.reply)).toBe(true);
    expect(held.sent).toEqual({ status: 409, body: { error: 'The move stopped half-way. Choose what to do on its page first (Alerts).', operation: 'op-garden' } });
  });
});

import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { Store } from '../src/store/store.js';
import { findUsageSpikes, runUsageAlerts, usageSpikeText } from '../src/orchestrator/usage/usageAlerts.js';
import { buildRecommendations } from '../src/orchestrator/usage/recommendations.js';

// "Token use went up and I don't know where it's from" (2026-09-28).

const OWNER = 'user-o';
const NOW = Date.parse('2026-09-28T12:00:00.000Z');
const H = 3_600_000, D = 24 * H;
const RULES = { ratio: 3, minTokens: 20_000_000, newAgentTokens: 100_000_000 };

function alertDeps(store: Store, tell: Parameters<typeof runUsageAlerts>[0]['tell']) {
  return { store: store.usage, listActiveAgents: () => store.listAllActiveAgents(), tell, rules: RULES };
}

/** An agent whose counter rises `perDay[k]` on the k-th day back (k = 0 is the last 24 hours). */
function world(agents: Array<{ id: string; name: string; perDay: number[]; createdDaysAgo?: number }>) {
  const store = new Store(new Database(':memory:'));
  store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
  store.insertAIProfile({ id: 'p', ownerId: OWNER, name: 'Max', vendor: 'anthropic', kind: 'subscription', model: 'claude-opus-4-8', secretRef: 'ai/p', createdAt: 'now' } as never);
  for (const a of agents) {
    const created = new Date(NOW - (a.createdDaysAgo ?? 30) * D).toISOString();
    store.insertAgent({ id: a.id, ownerId: OWNER, name: a.name, slug: a.id, state: 'RUNNING', aiProfileId: 'p', hostId: 'h1', runtimeRef: `mock://${a.id}`, persona: '', sharedMemory: true, createdAt: created, updatedAt: created } as never);
    // One reading at the start, then one in the middle of each day with that day's rise.
    const start = Math.max(NOW - 8 * D, NOW - (a.createdDaysAgo ?? 30) * D);
    let total = 1_000;
    store.addTokenSample(a.id, 'p', new Date(start).toISOString(), total);
    for (let k = a.perDay.length - 1; k >= 0; k--) {
      const at = NOW - k * D - D / 2;
      if (at <= start) continue;
      total += a.perDay[k]!;
      store.addTokenSample(a.id, 'p', new Date(at).toISOString(), total);
    }
  }
  return store;
}

describe('usage spikes', () => {
  it('an agent using 5× its usual day is news; one always this busy is not', () => {
    const store = world([
      { id: 'sched', name: 'Scheduler', perDay: [100e6, 20e6, 20e6, 20e6, 20e6, 20e6, 20e6, 20e6] },
      { id: 'qa', name: 'QA', perDay: [500e6, 500e6, 500e6, 500e6, 500e6, 500e6, 500e6, 500e6] },
    ]);
    const spikes = findUsageSpikes(store, store.listAllActiveAgents(), RULES, NOW);
    expect(spikes.map((s) => [s.agent.name, s.tokens, Math.round(s.usual)])).toEqual([['Scheduler', 100e6, 20e6]]);
    expect(usageSpikeText(spikes[0]!)).toMatch(/"Scheduler" used 100M tokens in the last 24 hours — about 5× its usual day \(20M\)/);
  });

  it('the busiest hour is the one with the most in all, not the one with the largest reading', () => {
    const store = world([{ id: 'sched', name: 'Scheduler', perDay: [0, 20e6, 20e6, 20e6, 20e6, 20e6, 20e6, 20e6] }]);
    let total = 1_000 + 7 * 20e6;
    for (const [at, rise] of [['09:10', 30e6], ['09:50', 30e6], ['11:05', 45e6]] as const) {
      total += rise;
      store.addTokenSample('sched', 'p', `2026-09-28T${at}:00.000Z`, total);
    }
    const [spike] = findUsageSpikes(store, store.listAllActiveAgents(), RULES, NOW);
    expect(spike!.peakHour).toMatchObject({ tokens: 60e6 });
    expect(usageSpikeText(spike!)).toContain('The busiest hour began 09:00 UTC (60M).');
  });

  it('a busy two days a week is its usual, not news (an average, not a median)', () => {
    const store = world([{ id: 'wk', name: 'Weekly', perDay: [50e6, 0, 0, 0, 0, 0, 70e6, 70e6] }]);
    expect(findUsageSpikes(store, store.listAllActiveAgents(), RULES, NOW)).toEqual([]);
  });

  it('small numbers say nothing, however many times usual', () => {
    const store = world([{ id: 'q', name: 'Quiet', perDay: [5e6, 10_000, 10_000, 10_000, 10_000, 10_000, 10_000, 10_000] }]);
    expect(findUsageSpikes(store, store.listAllActiveAgents(), RULES, NOW)).toEqual([]);
  });

  it('a new agent has no usual day: judged on size alone', () => {
    const store = world([
      { id: 'n1', name: 'New big', perDay: [150e6, 1e6], createdDaysAgo: 2 },
      { id: 'n2', name: 'New fine', perDay: [60e6, 1e6], createdDaysAgo: 2 },
      { id: 'old', name: 'Old', perDay: [0, 0, 0, 0, 0, 0, 0, 0] },
    ]);
    const spikes = findUsageSpikes(store, store.listAllActiveAgents(), RULES, NOW);
    expect(spikes.map((s) => s.agent.name)).toEqual(['New big']);
    expect(usageSpikeText(spikes[0]!)).toContain('a lot for an agent this new');
  });

  it('an old agent first measured today is judged as new, not against a week it was not measured (#91)', () => {
    const store = world([{ id: 'sched', name: 'Scheduler', perDay: [20e6, 20e6, 20e6, 20e6, 20e6, 20e6, 20e6, 20e6] }]);
    store.insertAgent({ id: 'late', ownerId: OWNER, name: 'Late Reader', slug: 'late', state: 'RUNNING', aiProfileId: 'p', hostId: 'h1', runtimeRef: 'mock://late', persona: '', sharedMemory: true,
      createdAt: new Date(NOW - 90 * D).toISOString(), updatedAt: 'now' } as never);
    // Its first reading is this morning: 60M since then.
    store.addTokenSample('late', 'p', new Date(NOW - 6 * H).toISOString(), 1_000);
    store.addTokenSample('late', 'p', new Date(NOW - H).toISOString(), 60_001_000);
    expect(findUsageSpikes(store, store.listAllActiveAgents(), RULES, NOW)).toEqual([]);
  });

  it('tells the owner once a day per agent, and records whether it reached them', async () => {
    const store = world([{ id: 'sched', name: 'Scheduler', perDay: [100e6, 20e6, 20e6, 20e6, 20e6, 20e6, 20e6, 20e6] }]);
    const told: string[] = [];
    const tell = async (ownerId: string, _a: unknown, text: string) => { told.push(`${ownerId}: ${text.slice(0, 30)}`); return false; };
    await runUsageAlerts(alertDeps(store, tell), NOW);
    await runUsageAlerts(alertDeps(store, tell), NOW + 10 * 60_000);
    expect(told).toEqual(['user-o: ⚠️ Hatchabot: "Scheduler" used']);
    expect(store.usageAlertsSince(new Date(NOW - D).toISOString(), { ownerId: OWNER })).toMatchObject([{ agentId: 'sched', tokens: 100e6, usual: 20e6, told: false }]);
    expect(store.usageAlertsSince(new Date(NOW - D).toISOString(), { ownerId: 'someone-else' })).toEqual([]);
  });

  it('an agent archived after a busy day is not warned about; one still in use is', async () => {
    const busy = [100e6, 20e6, 20e6, 20e6, 20e6, 20e6, 20e6, 20e6];
    const store = world([{ id: 'sched', name: 'Scheduler', perDay: busy }, { id: 'old', name: 'Old Garden', perDay: busy }]);
    store.setAgentState('old', 'ARCHIVED');
    const told: string[] = [];
    await runUsageAlerts(alertDeps(store, async (_o, a) => { told.push(a.name); return true; }), NOW);
    expect(told).toEqual(['Scheduler']);
    // Nor a line about it on Usage.
    expect(store.usageAlertsSince(new Date(NOW - D).toISOString(), { ownerId: OWNER }).map((x) => x.agentId)).toEqual(['sched']);
  });

  it('a warning that did not reach the owner is tried again hourly until it does (report A30, 2026-10-22)', async () => {
    const store = world([{ id: 'sched', name: 'Scheduler', perDay: [100e6, 20e6, 20e6, 20e6, 20e6, 20e6, 20e6, 20e6] }]);
    let reach = false, tries = 0;
    const tell = async () => { tries++; return reach; };
    await runUsageAlerts(alertDeps(store, tell), NOW);
    await runUsageAlerts(alertDeps(store, tell), NOW + 10 * 60_000);
    expect(tries).toBe(1);                                  // not every pass
    reach = true;
    await runUsageAlerts(alertDeps(store, tell), NOW + H + 60_000);
    expect(tries).toBe(2);
    await runUsageAlerts(alertDeps(store, tell), NOW + 3 * H);
    expect(tries).toBe(2);                                  // told now: once a day again
    expect(store.usageAlertsSince(new Date(NOW - D).toISOString(), { ownerId: OWNER })).toMatchObject([{ agentId: 'sched', told: true }]);
  });

  it('a loop that was to speak for the spike but ended untold leaves the spike to be told (HB-1006)', async () => {
    const store = world([{ id: 'sched', name: 'Scheduler', perDay: [150e6, 20e6, 20e6, 20e6, 20e6, 20e6, 20e6, 20e6] }]);
    // A loop on it, open, its message held back by the hourly cap.
    store.openTokenIncident({ id: 'loop1', agentId: 'sched', ownerId: OWNER, kind: 'tool-loop', key: 'k', openedAt: new Date(NOW - H).toISOString(), updatedAt: new Date(NOW - H).toISOString(), count: 9, text: 'Stuck' } as never);
    const told: string[] = [];
    const tell = async (_o: string, _a: unknown, text: string) => { told.push(text.slice(0, 30)); return true; };
    await runUsageAlerts(alertDeps(store, tell), NOW);
    expect(told).toEqual([]);
    expect(store.usageAlertsSince(new Date(NOW - D).toISOString(), { agentId: 'sched' })).toMatchObject([{ told: false, covered: 'loop1' }]);
    // While it is still to be told, it speaks for the spike.
    await runUsageAlerts(alertDeps(store, tell), NOW + H + 60_000);
    expect(told).toEqual([]);
    // It stops before its message went out: the spike is told, under the hourly rule.
    store.clearTokenIncident('loop1', new Date(NOW + H + 2 * 60_000).toISOString());
    await runUsageAlerts(alertDeps(store, tell), NOW + 2 * H);
    expect(told).toEqual(['⚠️ Hatchabot: "Scheduler" used']);
    expect(store.usageAlertsSince(new Date(NOW - D).toISOString(), { agentId: 'sched' })).toMatchObject([{ told: true }]);
  });

  it('a spike told on its own after its loop ended untold reads as told on the chat, not with its loop (HB-1006)', async () => {
    const store = world([{ id: 'sched', name: 'Scheduler', perDay: [150e6, 20e6, 20e6, 20e6, 20e6, 20e6, 20e6, 20e6] }]);
    store.openTokenIncident({ id: 'loop1', agentId: 'sched', ownerId: OWNER, kind: 'tool-loop', key: 'k', openedAt: new Date(NOW - H).toISOString(), updatedAt: new Date(NOW - H).toISOString(), count: 9, text: 'Stuck' } as never);
    const tell = async () => true;
    await runUsageAlerts(alertDeps(store, tell), NOW);
    store.clearTokenIncident('loop1', new Date(NOW + 60_000).toISOString());
    await runUsageAlerts(alertDeps(store, tell), NOW + 2 * H);
    // What Usage reads (its "told with its loop") and Recommended words.
    const [row] = store.usageAlertsSince(new Date(NOW - D).toISOString(), { agentId: 'sched' });
    expect(row).toMatchObject({ told: true });
    expect(row!.covered).toBeUndefined();
    const spike = buildRecommendations(store, OWNER, { now: NOW + 2 * H }).items.find((x) => x.kind === 'spike')!;
    expect(spike.evidence[0]).toMatch(/^Warned .* on your chat$/);
  });

  it('clearing the warning on Usage does not make it be told again the same day', async () => {
    const store = world([{ id: 'sched', name: 'Scheduler', perDay: [100e6, 20e6, 20e6, 20e6, 20e6, 20e6, 20e6, 20e6] }]);
    const told: string[] = [];
    const tell = async (_o: string, _a: unknown, text: string) => { told.push(text.slice(0, 20)); return true; };
    await runUsageAlerts(alertDeps(store, tell), NOW);
    store.dismissUsageAlerts(OWNER, new Date(NOW + 60_000).toISOString());
    await runUsageAlerts(alertDeps(store, tell), NOW + 10 * 60_000);
    expect(told).toHaveLength(1);
  });
});

it('the service usage sampler holds ownership while notification and its alert write are pending', async () => {
  const { createUsageSampler } = await import('../src/orchestrator/usage/usageSampler.js');
  const { AppShutdown } = await import('../src/util/appShutdown.js');
  const { testWorld } = await import('./helpers/testWorld.js');
  const { gate } = await import('./support/patchWorld.js');
  const { vi } = await import('vitest');
  const store = world([{ id: 'sched', name: 'Garden', perDay: [200e6, 20e6, 20e6, 20e6, 20e6, 20e6, 20e6, 20e6] }]);
  const w = testWorld({ store }), hold = gate(), shutdown = new AppShutdown(() => {});
  shutdown.adoption = store.adoption;
  vi.spyOn(Date, 'now').mockReturnValue(NOW);
  const sampler = createUsageSampler({ store, secrets: w.secrets, providerFor: () => w.provider,
    shutdown, sampleEveryMs: 0, trace: () => () => {}, push() {}, budgetPass: async () => {},
    cappedModelOf: () => undefined, syncContextCap: async () => 'skipped', log: { info() {}, warn() {} },
    tell: async owner => { expect(owner).toBe(OWNER); hold.reach(); await hold.held; return true; } });
  const sample = sampler.sample();
  try {
    await Promise.race([hold.reached, sample.then(() => { throw Error('sample missed the spike'); })]);
    const move = store.adoption.exclusive(() => store.adoptLocalOwnerData('new-owner', OWNER));
    expect(store.localHostOwnerId()).toBe(OWNER);
    hold.open(); await sample; await move;
    expect(store.usageAlertsSince('', { ownerId: OWNER })).toEqual([]);
    expect(store.usageAlertsSince('', { ownerId: 'new-owner' })).toMatchObject([{ agentId: 'sched', told: true }]);
  } finally { hold.open(); await sample; await shutdown.stop(); store.rawDb().close(); vi.restoreAllMocks(); }
});

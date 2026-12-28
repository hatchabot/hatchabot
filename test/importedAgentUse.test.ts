import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { entry, reading, reply, text, usagePass, type Entry } from './helpers/transcriptRows.js';
import { as, makeWorld, seedRunningAgent, type World } from './support/world.js';
import { firstOwnHour } from '../src/orchestrator/usage/budgets.js';

/**
 * An agent that came here from a copy (Restore, Import, a move from another
 * Hatchabot) has a new id, and its transcripts come with it. What they tell from
 * before that is counted under the agent it was, whose days stay when it is
 * deleted, or on the other Hatchabot: counted again here, a restore doubled the
 * month and the budget for the whole machine stopped every agent (HB-2169).
 * Through the routes a person's clicks use. Made-up conversations.
 */
const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const START = Date.parse('2026-11-18T15:20:00Z');
/** `n` calls of $0.04 from `at` on, each with a web search. */
const calls = (at: number, n: number): Entry[] => Array.from({ length: n }, (_, i) => i).flatMap((i) => [
  reply(at + i * 1000, `Answer ${at}.${i}`, { stopReason: 'toolUse' }),
  entry(at + i * 1000 + 500, { role: 'toolResult', toolCallId: `call-${at}-${i}`, toolName: 'web_search', content: [text('Trains to Halifax')], details: { provider: 'brave' } }),
]);
const TRIPS = [...calls(START - 2 * DAY, 500), ...calls(START - 30 * MIN, 500)]; // $20 two days ago, $20 in the hour before
const json = { ...as(), 'content-type': 'application/json' };

afterEach(() => { vi.useRealTimers(); });

/** A household of two agents, Trip Planner and Garden Notes ($5), and a machine budget of $60 that pauses. */
async function household() {
  vi.useFakeTimers({ toFake: ['Date'], now: START });
  const w = await makeWorld();
  await seedRunningAgent(w, { id: 'a1', name: 'Trip Planner', slug: 'trip-planner', accountId: 'tripbot' });
  await seedRunningAgent(w, { id: 'a2', name: 'Garden Notes', slug: 'garden-notes', accountId: 'gardenbot' });
  const set = await w.f.inject({ method: 'PUT', url: '/v1/budgets/machine', headers: json, payload: JSON.stringify({ usd: 60, atLimit: 'pause' }) });
  expect(set.statusCode, set.body).toBe(200);
  await usagePass(w, { a1: reading(TRIPS, START), a2: reading(calls(START - 3 * HOUR, 125), START) });
  return w;
}
/** Trip Planner's downloaded copy, put into `to` by Restore or Import: its new id. */
async function copyInto(to: World, from: World, door: 'restore' | 'import'): Promise<string> {
  const copy = await from.f.inject({ method: 'GET', url: '/v1/agents/a1/backup', headers: as() });
  expect(copy.statusCode, copy.body.slice(0, 300)).toBe(200);
  if (to === from) expect((await from.f.inject({ method: 'DELETE', url: '/v1/agents/a1', headers: as() })).statusCode).toBeLessThan(300);
  const back = await to.f.inject({ method: 'POST', url: `/v1/agents/${door}`, headers: { ...as(), 'content-type': 'application/octet-stream' }, payload: copy.rawPayload });
  expect(back.statusCode, back.body).toBeLessThan(300);
  const id = back.json().id ?? back.json().operation.agentId;
  await vi.waitFor(() => expect(to.store.getAgent(id)?.state).toBe('RUNNING'));
  return id;
}
const month = async (w: World) => (await w.f.inject({ method: 'GET', url: '/v1/budgets', headers: as() })).json();
/** What the household sees: the month, who runs, the trend's points, and the month's web searches. */
async function seen(w: World) {
  const { points } = (await w.f.inject({ method: 'GET', url: '/v1/usage/history', headers: as() })).json();
  return {
    spent: (await month(w)).machine.budget.spent,
    states: w.store.listAllActiveAgents().map((a) => `${a.name} ${a.state}`).sort(),
    trend: points.map((p: { day: string; delta?: number; costHigh?: number }) => [p.day, p.delta, p.costHigh]),
    searches: w.store.searchHours('2026-11', '2026-12').reduce((n, r) => n + r.n, 0),
  };
}

it.each(['restore', 'import'] as const)('deleted and put back from its copy (%s): the month, the trend and the web searches count its use once, and nobody is stopped', async (door) => {
  const w = await household();
  const before = await seen(w);
  expect(before).toMatchObject({ spent: expect.closeTo(45, 6), states: ['Garden Notes RUNNING', 'Trip Planner RUNNING'], searches: 1125 });
  const id = await copyInto(w, w, door);
  for (let i = 1; i <= 4; i++) { vi.setSystemTime(START + i * 10 * MIN); await usagePass(w, { [id]: reading(TRIPS, Date.now()) }); }
  expect(await seen(w)).toEqual(before);
  // What it uses from here on counts, for the machine and for itself.
  const later = [...TRIPS, ...calls(START + 2 * HOUR, 50)]; // $2
  vi.setSystemTime(START + 3 * HOUR);
  await usagePass(w, { [id]: reading(later, Date.now()) });
  expect(await seen(w)).toMatchObject({ spent: expect.closeTo(47, 6), searches: before.searches + 50 });
  expect((await month(w)).agents.find((a: { id: string }) => a.id === id).spent).toBeCloseTo(2, 6);
}, 60_000);

it('moved here from another Hatchabot: what it spent there is not this one\'s', async () => {
  const there = await household(), here = await makeWorld();
  const id = await copyInto(here, there, 'import');
  vi.setSystemTime(START + 2 * HOUR);
  await usagePass(here, { [id]: reading([...TRIPS, ...calls(START + HOUR, 25)], Date.now()) });
  expect((await month(here)).agents.find((a: { id: string }) => a.id === id).spent).toBeCloseTo(1, 6);
}, 60_000);

it('what an older release counted twice goes at the next pass, so the agents it stopped run again', async () => {
  const w = await household();
  const id = await copyInto(w, w, 'restore');
  // As v2.211.1 left it: the copy's days filed again, everyone stopped by the budget and none read since.
  vi.setSystemTime(START + 10 * MIN);
  await usagePass(w, { [id]: reading(TRIPS, Date.now()) });
  w.store.setCostDays(id, new Map([['2026-10-30', 7], ['2026-11-16', 20], ['2026-11-18', 20]]));
  w.store.setSearchHours(id, '2026-11-16T15', { '2026-11-16T15': { brave: 500 }, '2026-11-18T14': { brave: 500 } });
  const at = new Date().toISOString();
  for (const a of ['a2', id]) {
    await w.provider.stop(w.store.getAgent(a)!.runtimeRef!);
    w.store.setAgentState(a, 'STOPPED');
    w.store.addBudgetPause(a, '2026-11', '*', at);
  }
  vi.setSystemTime(START + 20 * MIN);
  await usagePass(w, {});
  expect(await seen(w)).toMatchObject({ spent: expect.closeTo(45, 6), states: ['Garden Notes RUNNING', 'Trip Planner RUNNING'], searches: 1125 });
  expect([...w.store.costBetween('2026-10-01', '2026-10-31')]).toEqual([]);
  // The deleted agent's own days are the household's record: they stay.
  expect(w.store.costBetween('2026-11-01', '2026-11-30', ['a1']).get('a1')).toBeCloseTo(40, 6);
}, 60_000);

it('its first day here stays as it was counted, once the transcripts are no longer read that far back', async () => {
  const w = await household();
  const id = await copyInto(w, w, 'restore');
  const own = calls(START + 2 * HOUR, 25); // $1, two hours after it came
  vi.setSystemTime(START + 3 * HOUR);
  await usagePass(w, { [id]: reading([...TRIPS, ...own], Date.now()) });
  vi.setSystemTime(START + 40 * DAY);
  await usagePass(w, { [id]: reading([...TRIPS, ...own, ...calls(START + 39 * DAY, 50)], Date.now()) });
  expect(w.store.costBetween('2026-11-01', '2026-11-30', [id]).get(id)).toBeCloseTo(1, 6);
  expect(w.store.costBetween('2026-12-01', '2026-12-31', [id]).get(id)).toBeCloseTo(2, 6);
}, 60_000);

it('only an agent that brought its conversations: a clone or an agent from a template counts from its first hour, an adopted one with its history', async () => {
  const w = await household();
  const made = (id: string, params?: Record<string, unknown>) => {
    w.store.insertAgent({ ...w.store.getAgent('a2')!, id, slug: id, name: id, runtimeRef: undefined, createdAt: new Date(START).toISOString() });
    const at = new Date(START).toISOString();
    if (params) w.store.insertOperation({ id: `op_${id}`, agentId: id, hostId: null, kind: 'import', requestedBy: null, requestedAt: at, params, step: null, stepAt: null, status: 'succeeded', outcome: null, recovery: null, bootId: 'b', updatedAt: at, finishedAt: at } as never);
  };
  made('copied', { slug: 'copied', from: '2026-11-18T15:00:00.000Z' });
  made('cloned', { slug: 'cloned', template: true, cloneOf: 'Garden Notes' });
  made('adopted');
  expect([...w.store.usage.importedAt(['a1', 'a2', 'copied', 'cloned', 'adopted', randomUUID()])]).toEqual([['copied', new Date(START).toISOString()]]);
  // Counted by the hour: from the first whole one it was here for.
  expect(firstOwnHour('2026-11-18T15:20:00.000Z')).toBe('2026-11-18T16');
  expect(firstOwnHour('2026-11-18T16:00:00.000Z')).toBe('2026-11-18T16');
});

import { beforeEach, expect, it } from 'vitest';
import { reconcileAgents } from '../src/orchestrator/lifecycle/reconcile.js';
import type { RuntimeStatus } from '../src/providers/provider.js';
import { AS_OWNER, managerDoor } from './helpers/managerDoor.js';

/**
 * An agent whose container runs while OpenClaw in it hangs (HB-2147). The two-minute sweep found it and wrote a line in the
 * timeline, and its tile said Ready for as long as it lasted. Three sweeps in a row without an answer, and the owner's list
 * and the Hatchabot agent's say since when; what the page makes of it is scripts/ui/agent-lifecycle.js, notAnswering.
 */
const HUNG: RuntimeStatus = { phase: 'running', healthy: false };
let w: Awaited<ReturnType<typeof kitchen>>;

async function kitchen() {
  const door = await managerDoor([{ id: 't1', name: 'Kitchen', slug: 'kitchen' }, { id: 't2', name: 'Garden', slug: 'garden' }]);
  const real = door.provider.status.bind(door.provider);
  let now: RuntimeStatus | undefined;
  door.provider.status = async (ref, ...rest) => (ref === door.refs[0] && now ? now : real(ref, ...rest));
  return {
    ...door,
    /** What Docker and its gateway say of Kitchen from now on; nothing given: what is so (it runs, and answers). */
    says: (status?: RuntimeStatus) => { now = status; },
    sweep: async (times: number) => {
      for (let i = 0; i < times; i++) await reconcileAgents(door.store, new Map([['mock', door.provider]]), () => {}, { markedRunning: () => {} });
    },
    since: async (id = 't1') => ((await door.f.inject({ url: '/v1/agents', headers: AS_OWNER })).json() as Array<{ id: string; notAnsweringSince?: string }>).find((a) => a.id === id)!.notAnsweringSince,
  };
}
beforeEach(async () => { w = await kitchen(); });

it('three sweeps in a row without an answer: the owner and the Hatchabot agent are told since when, until it answers', async () => {
  w.says(HUNG);
  const from = new Date().toISOString();
  await w.sweep(1);
  const to = new Date().toISOString();
  await w.sweep(1);
  expect(await w.since(), 'two looks of 2.5 seconds each may only be a busy machine').toBeUndefined();
  await w.sweep(1);
  const since = (await w.since())!;
  expect(since >= from && since <= to, `${since}: from its first miss, not from the third`).toBe(true);
  await w.sweep(3);
  expect(await w.since()).toBe(since);
  expect(await w.since('t2')).toBeUndefined();
  expect((JSON.parse(await w.tool('list_agents')) as Array<{ id: string; notAnsweringSince?: string }>).filter((a) => a.notAnsweringSince))
    .toEqual([expect.objectContaining({ id: 't1', state: 'RUNNING', notAnsweringSince: since })]);

  w.says();
  await w.sweep(1);
  expect(await w.since()).toBeUndefined();
  // In a row: one answer, and the count starts again.
  w.says(HUNG);
  await w.sweep(2);
  expect(await w.since()).toBeUndefined();
});

it('Docker not answering, or starting it again after a crash, is no miss, and does not end the count', async () => {
  w.says(HUNG);
  await w.sweep(2);
  for (const phase of ['unknown', 'starting'] as const) { w.says({ phase }); await w.sweep(3); }
  expect(await w.since()).toBeUndefined();
  w.says(HUNG);
  await w.sweep(1);
  expect(await w.since()).toBeDefined();
});

it('its container started again: what the one before missed says nothing of it, on the page at once', async () => {
  w.says(HUNG);
  w.provider.infoOverride.set(w.refs[0]!, { startedAt: '2026-10-07T19:41:52.000Z' });
  await w.sweep(3);
  expect(await w.since()).toBeDefined();
  const again = new Date(Date.now() + 1).toISOString();
  w.provider.infoOverride.set(w.refs[0]!, { startedAt: again });
  expect(await w.since()).toBeUndefined();
  await w.sweep(2);
  expect(await w.since(), 'still coming up').toBeUndefined();
  await w.sweep(1);
  expect((await w.since())! >= again).toBe(true);
});

it('stopped, it says nothing of an answer, and its next start is not held to it', async () => {
  w.says(HUNG);
  await w.sweep(3);
  w.store.setAgentState('t1', 'STOPPED');
  expect(await w.since()).toBeUndefined();
  w.says({ phase: 'stopped' });
  await w.sweep(1);
  w.store.setAgentState('t1', 'RUNNING');
  w.says(HUNG);
  await w.sweep(1);
  expect(await w.since()).toBeUndefined();
});

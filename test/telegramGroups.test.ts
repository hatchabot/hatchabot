import { expect, it } from 'vitest';
import { chatHousehold, FAMILY_GROUP } from './helpers/chatHousehold.js';
import { until } from './helpers/until.js';

/**
 * Whom an agent answers in a Telegram group, as people are let in and removed without a build between (HB-2140): those
 * the app lists, in the groups the owner chose, and nobody while it lists nobody.
 */
const MARIA_ID = '10001', SAM = '10002', NEIGHBOUR = '10003';

/** Maria's first Telegram agent: built before anyone had written to its bot. */
async function firstAgent() {
  const h = await chatHousehold();
  await h.ask('POST', '/v1/pool', { token: '1:made-up' });
  const id = await h.make('Family Planner');
  return { ...h, id, answers: () => Object.fromEntries(Object.entries({ maria: MARIA_ID, sam: SAM, neighbour: NEIGHBOUR }).map(([who, sender]) => [who, h.inGroup(id, sender)])) };
}
const NOBODY = { maria: 'ignored', sam: 'ignored', neighbour: 'ignored' };

/** The agent answers in the family's group only, with Sam let in and its owner not on Telegram; the group is on its volume since a Rebuild. */
async function oneGroupForSam() {
  const h = await firstAgent();
  const sam = await h.letIn(h.id, 'telegram', SAM, 'sam');
  await h.ask('PATCH', `/v1/agents/${h.id}`, { groupAccess: { mode: 'room', roomId: FAMILY_GROUP } });
  await h.rebuiltBy(h.id, 'POST', '/rebuild');
  expect(h.answers()).toEqual({ ...NOBODY, sam: 'answered' });
  return { ...h, remove: () => h.ask('DELETE', `/v1/agents/${h.id}/members/${sam}`) };
}

it('the first agent answers its owner in a group as soon as they are linked, with no Rebuild', async () => {
  const h = await firstAgent();
  expect(h.answers()).toEqual(NOBODY);
  expect(h.dm(h.id, 'telegram', MARIA_ID, 'maria')).toBe('asked'); // the first message claims it
  await until('Maria to be linked', async () => (await h.card(h.id, 'telegram')).youAreLinked);
  expect((await h.card(h.id, 'telegram')).rooms).toEqual({ mode: 'members' }); // "any group, for people you admitted"
  await until('her group to be answered', () => h.inGroup(h.id, MARIA_ID) === 'answered');
  expect(h.answers()).toEqual({ ...NOBODY, maria: 'answered' });
});

it('someone let in while "Anyone can knock" stays on is answered in groups too', async () => {
  const h = await firstAgent();
  await h.ask('POST', `/v1/agents/${h.id}/allow-knocks`, { on: true });
  expect(h.dm(h.id, 'telegram', SAM, 'sam')).toBe('asked');
  await h.ask('POST', `/v1/agents/${h.id}/pairing/approve`, { code: h.requests[0]!.code, kind: 'telegram' });
  expect(h.answers()).toEqual({ ...NOBODY, sam: 'answered' });
  expect(h.dm(h.id, 'telegram', NEIGHBOUR, 'neighbour')).toBe('asked'); // the door is still open to requests
  // An older release left Sam out until a Rebuild: put right by the sweep, which does not say a door was opened that stood open.
  h.leaveGroups(h.id, 'allowlist', {});
  expect(h.answers()).toEqual(NOBODY);
  await h.sweep();
  expect(h.answers()).toEqual({ ...NOBODY, sam: 'answered' });
  expect(h.said).not.toContain('agent.knock_door_opened');
});

it('an agent that answers in one group answers nobody there once the last person let in is removed, and the next one again', async () => {
  const h = await oneGroupForSam();
  await h.remove();
  expect((await h.card(h.id, 'telegram')).people).toEqual([]);
  expect(h.answers()).toEqual(NOBODY);
  await h.letIn(h.id, 'telegram', MARIA_ID, 'maria');
  expect(h.answers()).toEqual({ ...NOBODY, maria: 'answered' });
});

it('groups turned off stay off when somebody is let in', async () => {
  const h = await firstAgent();
  await h.ask('PATCH', `/v1/agents/${h.id}`, { groupAccess: { mode: 'off' } });
  await h.letIn(h.id, 'telegram', SAM, 'sam');
  expect(h.answers()).toEqual(NOBODY);
});

it('an agent an older release left with its groups shut, or its one group open to everyone, is put right by the sweep', async () => {
  const h = await oneGroupForSam();
  const door = () => (Object.values(h.cfg(h.id).channels.telegram.accounts) as Array<{ dmPolicy: string }>)[0]!.dmPolicy;
  h.leaveGroups(h.id, 'disabled', {}); // built before Sam was let in
  expect(h.answers()).toEqual(NOBODY);
  await h.sweep();
  expect(h.answers()).toEqual({ ...NOBODY, sam: 'answered' });

  await h.remove();
  h.leaveGroups(h.id, 'allowlist', { [FAMILY_GROUP]: { groupPolicy: 'allowlist', requireMention: true } }); // as a removal did up to 2.211.1
  expect(h.answers()).toEqual({ maria: 'answered', sam: 'answered', neighbour: 'answered' });
  const was = door();
  await h.sweep();
  expect(h.answers()).toEqual(NOBODY);
  expect(door()).toBe(was); // a door with nobody on its list is left as it is
});

it('a new group setting still waits for its Rebuild while somebody is let in', async () => {
  const h = await oneGroupForSam();
  await h.ask('PATCH', `/v1/agents/${h.id}`, { groupAccess: { mode: 'off' } });
  await h.sweep();
  expect(h.answers()).toEqual({ ...NOBODY, sam: 'answered' });
  await h.rebuiltBy(h.id, 'POST', '/rebuild');
  expect(h.answers()).toEqual(NOBODY);
});

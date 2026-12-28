import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { freeSlug, slugLosesPart } from '../src/domain/slug.js';
import { LocalDockerProvider } from '../src/providers/localDockerProvider.js';
import { answerSnapshotRead, as, makeWorld, OWNER, seedRunningAgent, type World } from './support/world.js';

/**
 * Two names that share nothing but a slug are two agents, whichever way the
 * second is made (HB-2185). A slug holds only Latin letters and digits, so
 * "Кухня", "庭" and "🍳" are all `agent`, and there could be one such agent;
 * and a renamed agent keeps its slug, so its first name was refused as the
 * name of an agent that is called something else.
 */
const json = (w: World, method: 'POST' | 'PATCH', url: string, payload: object = {}) =>
  w.f.inject({ method, url, headers: as(), payload });
const gone = async (w: World, id: string) => {
  expect((await w.f.inject({ method: 'DELETE', url: `/v1/agents/${id}`, headers: as() })).statusCode).toBe(200);
  await expect.poll(() => w.store.getAgent(id)?.state).toBe('DELETED');
};
const runs = (w: World, id: string) => expect.poll(() => w.store.getAgent(id)?.state).toBe('RUNNING');
const shared = async (w: World) => (await w.f.inject({ method: 'GET', url: '/v1/agents/a1/export', headers: as() })).rawPayload;

const create = (w: World, name: string) => json(w, 'POST', '/v1/agents', { name, persona: 'helps', aiProfileId: 'p1', hostId: 'h1', telegram: false });
/** Every way to name a new agent, beside one ("a1") that is running already. */
const WAYS: Array<[string, (w: World, name: string) => ReturnType<typeof json>]> = [
  ['made', create],
  ['cloned', (w, name) => json(w, 'POST', '/v1/agents/a1/clone', { name, telegram: false })],
  ['made a child', (w, name) => json(w, 'POST', '/v1/agents/a1/derive', { name })],
  ['imported from a shared file', async (w, name) => w.f.inject({
    method: 'POST', url: `/v1/agents/import?telegram=0&name=${encodeURIComponent(name)}`,
    headers: { ...as(), 'content-type': 'application/octet-stream' }, payload: await shared(w),
  })],
  ['accepted from the inbox', async (w, name) => {
    const id = randomUUID();
    w.store.insertShare({ id, fromOwner: 'user-sender', toEmail: 'you@example.com', toOwner: OWNER, agentName: 'Theirs', blob: await shared(w), createdAt: 'now' });
    return json(w, 'POST', `/v1/inbox/${id}/accept`, { name });
  }],
];

async function house(name: string, slug: string) {
  const w = await makeWorld();
  answerSnapshotRead(w.provider);
  await seedRunningAgent(w, { name, slug });
  return w;
}

describe.each(WAYS)('an agent %s', (_way, make) => {
  it.each([
    ['Сад', 'agent', 'Кухня', 'agent-2'],
    ['🌱', 'agent', '🍳', 'agent-2'],
    ['班级 1', '1', '年级 1', '1-2'],
    ['Café', 'caf', 'Cafú', 'caf-2'],
    ['Garden', 'garden', 'Gardenø', 'garden-2'],
  ])('may be called what no other is, though its slug is taken: beside "%s" (%s), "%s" is %s', async (first, slug, second, itsSlug) => {
    const w = await house(first, slug);
    const r = await make(w, second);
    expect([201, 202], r.body).toContain(r.statusCode);
    expect(w.store.listAgents(OWNER).find((a) => a.name === second)?.slug).toBe(itsSlug);
    expect(w.store.getAgent('a1')).toMatchObject({ name: first, slug, state: 'RUNNING' });
  });

  it('may not have a name one of yours has now, in any case, an archived one too', async () => {
    const w = await house('Cooking', 'kitchen');
    expect((await make(w, ' COOKING ')).json().error).toBe('You already have an agent called "Cooking" (running). Pick a different name, or delete that one first.');
    w.store.insertAgent({ ...w.store.getAgent('a1')!, id: 'a2', name: 'Кухня', slug: 'agent', state: 'ARCHIVED' });
    expect((await make(w, 'кухня')).json().error).toBe('You already have an agent called "Кухня" (archived). Pick a different name, or delete that one first.');
    expect(w.store.listAgents(OWNER)).toHaveLength(2);
  });

  it.each([
    ['Cooking', 'kitchen', 'Kitchen'], // renamed since it was made
    ['C++', 'c', 'C#'],
    ['Кухня', 'agent-2', 'Agent 2'],
  ])('is told which of yours has its short name: "%s" has %s, which "%s" would need', async (first, slug, second) => {
    const w = await house(first, slug);
    const r = await make(w, second);
    expect([400, 409]).toContain(r.statusCode);
    const error = (state = '') => `"${second}" would need the short name "${slug}", which your agent "${first}"${state} has kept since it was made. Pick a different name.`;
    expect(r.json().error).toBe(error());
    expect(w.store.listAgents(OWNER)).toHaveLength(1);
    // An archived one is not on the home screen: say that it is.
    w.store.insertAgent({ ...w.store.getAgent('a1')!, id: 'a2', name: 'Pantry', slug: 'larder', state: 'ARCHIVED' });
    expect((await make(w, 'Larder')).json().error).toBe('"Larder" would need the short name "larder", which your agent "Pantry" (archived) has kept since it was made. Pick a different name.');
  });
});

it('a numbered slug never takes an archived agent\'s, which waits for it with its volume; a deleted one\'s is free, since all that is left of it carries its id', async () => {
  const w = await makeWorld();
  const first = (await create(w, 'Сад')).json();
  await runs(w, first.id);
  expect((await json(w, 'POST', `/v1/agents/${first.id}/archive`, { checkpoint: false })).statusCode).toBe(200);
  const second = (await create(w, 'Кухня')).json();
  await runs(w, second.id);
  expect((await json(w, 'POST', `/v1/agents/${first.id}/restore`)).statusCode).toBe(202);
  await runs(w, first.id);
  expect([first, second].map((a) => w.store.getAgent(a.id)!.slug)).toEqual(['agent', 'agent-2']);

  await gone(w, second.id);
  const third = (await create(w, 'Дом')).json();
  expect(third.slug).toBe('agent-2');
  // Its container, its volume, and the backups, named after the volume.
  const docker = new LocalDockerProvider({ volumeEvent: () => {} });
  const [was, is] = [second, third].map((a) => docker.runtimeRefFor({ agentId: a.id, slug: 'agent-2' }));
  expect(docker.containerName(was!)).not.toBe(docker.containerName(is!));
  expect(docker.volumeName(was!)).not.toBe(docker.volumeName(is!));
});

it.each([
  ['Kitchen', 'Kitchen (copy)'],
  ['K'.repeat(60), `${'K'.repeat(57)} (copy)`],
  [`${'K'.repeat(56)}🍳 helper`, `${'K'.repeat(56)} (copy)`], // the cut would be inside the emoji
])('a clone nobody names is called after its original, cut to fit a name: %s', async (name, itsName) => {
  const w = await house(name, 'kitchen');
  const r = await json(w, 'POST', '/v1/agents/a1/clone');
  expect(r.statusCode, r.body).toBe(201);
  expect(r.json().name).toBe(itsName);
});

it('a slug is at most 64 characters, its number included', () => {
  const long = `${'a'.repeat(60)} bcø`, taken = new Set<string>();
  for (let n = 0; n < 12; n++) taken.add(freeSlug(long, (s) => taken.has(s)));
  expect([...taken].slice(0, 3)).toEqual([`${'a'.repeat(60)}-bc`, `${'a'.repeat(60)}-b-2`, `${'a'.repeat(60)}-b-3`]);
  expect(taken.size).toBe(12);
  for (const s of taken) expect(s).toMatch(/^[a-z0-9][a-z0-9-]{0,63}$/);
  expect(freeSlug('İ'.repeat(64), () => false).length).toBeLessThanOrEqual(64);
});

it('a name loses part of itself in a slug by a letter or digit it cannot hold, or by all of it; not by its signs and spaces', () => {
  for (const name of ['Кухня', '班级 1', 'Café', '🍳', '!!', 'Straße', '½']) expect(slugLosesPart(name), name).toBe(true);
  for (const name of ['Kitchen', 'C#', "O'Brien’s list", 'Garden 🌱', 'Agent 2', 'a_b']) expect(slugLosesPart(name), name).toBe(false);
});

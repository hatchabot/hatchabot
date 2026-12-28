import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { as, makeWorld, OWNER, seedRunningAgent, type World } from './support/world.js';

/**
 * An agent's own copy, brought back to the Hatchabot it was made on, comes
 * back with its people (docs/moving-agents.md), those who chat with it on
 * the web included (HB-2186): the copy said who had web chat, and the import
 * dropped it, so its tile was on their home screen and had no Chat button.
 * Web chat is an account's here: another Hatchabot gives none.
 */
const SAM = 'user-sam';        // Google, web chat
const ROBIN = 'acct-robin';    // a password account, web chat
const PAT = 'user-pat';        // a member, no web chat
const RAE = 'user-rae';        // had web chat, removed since
const seats = (w: World, id: string) => Object.fromEntries([SAM, ROBIN, PAT, RAE].map((who) => [who, w.store.webChatAllowed(id, who)]));
/** The agents this person's home screen offers a Chat with. */
const chats = async (w: World, who: string) =>
  (await w.f.inject({ method: 'GET', url: '/v1/agents', headers: as(who) })).json()
    .filter((a: { webChat?: boolean }) => a.webChat).map((a: { name: string }) => a.name);

/** Everyone but the owner signs in here; the agent runs on `source`. */
async function house(source = 'p1') {
  const w = await makeWorld();
  if (source !== 'p1') w.store.insertAIProfile({ ...w.store.getAIProfile('p1')!, id: source, secretRef: 'ai/p1' });
  for (const [id, email] of [[SAM, 'sam@example.com'], [PAT, 'pat@example.com'], [RAE, 'rae@example.com']]) w.store.recordAccount(id!, email!);
  w.store.insertLocalAccount({ id: ROBIN, username: 'robin', pwHash: 'made-up', pwSalt: 'made-up', hostOwner: false, disabled: false, createdAt: 'now' } as never);
  return w;
}
async function agentIn(w: World, source: string) {
  await seedRunningAgent(w, { name: 'Kitchen', slug: 'kitchen' });
  expect(w.store.setAgentAIProfile('a1', source)).toBe('ok');
  w.store.setAgentApplied('a1', source, 'claude-opus-4-8');
  for (const [userId, webChat, status] of [[SAM, true, 'active'], [ROBIN, true, 'active'], [PAT, false, 'active'], [RAE, true, 'revoked']] as const) {
    w.store.insertMembership({ id: randomUUID(), agentId: 'a1', userId, role: 'user', status, webChat });
  }
}
const copy = async (w: World) => (await w.f.inject({ method: 'GET', url: '/v1/agents/a1/backup', headers: as() })).rawPayload;
async function bring(w: World, payload: Buffer) {
  const r = await w.f.inject({ method: 'POST', url: '/v1/agents/import', headers: { ...as(), 'content-type': 'application/octet-stream' }, payload });
  expect([201, 202], r.body).toContain(r.statusCode);
  return w.store.listAgents(OWNER).find((a) => a.name === 'Kitchen')!.id;
}

describe('an agent\'s own copy, imported again', () => {
  it('where it was made: the people who chatted with it on the web can again; one without web chat, or removed since, cannot', async () => {
    const w = await house();
    await agentIn(w, 'p1');
    expect(seats(w, 'a1')).toEqual({ [SAM]: true, [ROBIN]: true, [PAT]: false, [RAE]: false });
    const file = await copy(w);
    expect((await w.f.inject({ method: 'DELETE', url: '/v1/agents/a1', headers: as() })).statusCode).toBe(200);
    await expect.poll(() => w.store.getAgent('a1')?.state).toBe('DELETED');
    expect(await chats(w, SAM)).toEqual([]);

    const id = await bring(w, file);
    expect(seats(w, id)).toEqual({ [SAM]: true, [ROBIN]: true, [PAT]: false, [RAE]: false });
    expect(w.store.getMembership(id, RAE)?.status).toBe('revoked');
    expect(await chats(w, SAM)).toEqual(['Kitchen']);
    expect(await chats(w, ROBIN)).toEqual(['Kitchen']);
    expect(await chats(w, PAT)).toEqual([]);
  });

  it('on another Hatchabot: nobody is given web chat, not even a Google account that signs in there too', async () => {
    const source = randomUUID();
    const one = await house(source);
    await agentIn(one, source);
    const other = await house();
    other.store.deleteLocalAccount(ROBIN);
    const id = await bring(other, await copy(one));
    expect(seats(other, id)).toEqual({ [SAM]: false, [ROBIN]: false, [PAT]: false, [RAE]: false });
    expect(await chats(other, SAM)).toEqual([]);
    // They are its people there all the same, as before.
    expect(other.store.listMemberships(id).map((m) => m.userId).sort()).toEqual([OWNER, PAT, RAE, ROBIN, SAM].sort());
  });
});

import { describe, expect, it, vi } from 'vitest';
import { TelegramPoolProvisioner } from '../src/channels/telegramPool.js';
import { telegramDetachOutcome } from '../src/domain/detachOutcome.js';
import { DOCKER_HOLD } from '../src/orchestrator/coordination/dockerHold.js';
import { as, makeWorld, OWNER, seedRunningAgent } from './support/world.js';

/**
 * An agent moved by file, as docs/moving-agents.md says: Download copy, "A
 * copy to run elsewhere", imported on the other Hatchabot, which answers on
 * @kitchenbot from then on. The original stays here, stopped. To go on with it
 * beside the copy its owner takes the bot off it, by Detach Telegram or Change
 * bot. Both put the bot in the pool here: the next agent made was given it,
 * two agents on one bot, and its people were told that it no longer replies.
 * One poller per bot: as Archive and Delete do, both leave it to the copy
 * (HB-2200). A house bot the copy went without goes back to the house:
 * test/houseBotStays.test.ts.
 */
const TOKEN = 'made-up-kitchen-token';

async function stopped(o: { pooled?: boolean; elsewhere: 'a copy' | 'the other Docker' }) {
  const w = await makeWorld();
  const said: string[] = [];
  const pool = new TelegramPoolProvisioner(w.store.rawDb(), w.secrets, {
    renameBackoffMs: [0], sleep: async () => {},
    fetchImpl: (async (url: string, init?: { body?: string }) => {
      if (/sendMessage/.test(String(url))) said.push(String(JSON.parse(String(init?.body ?? '{}')).text ?? ''));
      return new Response(JSON.stringify({ ok: true, result: { username: 'kitchenbot' } }), { status: 200 });
    }) as never,
  });
  // The app's own channel on this install's real pool, whose Telegram is the stand-in above.
  Object.assign(w.channel, { pool, release: pool.release.bind(pool), provision: pool.provision.bind(pool) });
  await seedRunningAgent(w, { botToken: TOKEN, members: [{ userId: 'member-x', displayName: 'Gran', channelUserId: '222' }] });
  if (o.pooled) w.store.rawDb().prepare(`INSERT INTO telegram_pool (username, secret_ref, leased_to, owner_id) VALUES ('kitchenbot', 'chan/a1', 'a1', ?)`).run(OWNER);
  if (o.elsewhere === 'a copy') {
    const file = await w.f.inject({ method: 'GET', url: '/v1/agents/a1/backup?purpose=run-elsewhere', headers: as() });
    const there = await makeWorld('owner-b');
    const back = await there.f.inject({ method: 'POST', url: '/v1/agents/restore', headers: { ...as('owner-b'), 'content-type': 'application/octet-stream' }, payload: file.rawPayload });
    expect(back.json()).toMatchObject({ state: 'RUNNING' });
    expect(there.store.getChannelForAgent(there.store.listAllActiveAgents()[0]!.id)!.accountId).toBe('kitchenbot');
  } else {
    // Hatchabot's Docker had none of this machine's agents: its container may still run on the one that has its volume.
    w.store.setAgentState('a1', 'STOPPED');
    w.store.setAgentHold('a1', DOCKER_HOLD, JSON.stringify({ was: 'STOPPED', at: '2026-12-01T08:00:00.000Z' }));
  }
  expect(w.store.getAgent('a1')!.state).toBe('STOPPED');
  const ask = (method: 'POST' | 'DELETE', url: string) => w.f.inject({ method, url, headers: as(), ...(method === 'POST' ? { payload: {} } : {}) });
  /** The spares the next agent here can take, and the one it is given. */
  const spares = () => pool.list().filter((b) => !b.leasedTo).map((b) => b.username);
  const next = (agentId = 'a2') => pool.provision({ agentId, agentName: 'Garden', slug: 'garden', ownerId: OWNER } as never).then((b) => b.accountId, () => 'none');
  return { w, pool, said, ask, spares, next };
}

const LEFT = {
  'a copy': '@kitchenbot was left to the downloaded copy, which may be answering on it: it was not put back in its pool, and nobody on it was told. If no copy uses it, add it again with its token from @BotFather.',
  'the other Docker': expect.stringMatching(/^@kitchenbot was not put back in its pool: its container may still answer on it from the other Docker\. Stop it there/),
};

describe.each([
  ['a pasted bot, answered on by a downloaded copy', { elsewhere: 'a copy' }],
  ['a pool bot, answered on by a downloaded copy', { elsewhere: 'a copy', pooled: true }],
  ['a pool bot, answered on from its other Docker', { elsewhere: 'the other Docker', pooled: true }],
] as const)('a stopped agent on %s', (_what, how) => {
  it('Detach Telegram leaves the bot there: not for the next agent here, nobody told, and said', async () => {
    const { w, said, ask, spares, next } = await stopped(how);
    const r = await ask('DELETE', '/v1/agents/a1/telegram');
    expect(r.statusCode, r.body).toBe(202);
    expect(r.json()).toMatchObject({ released: 'kitchenbot', botLeft: LEFT[how.elsewhere], atNextStart: true });
    // Read as a token that could not be saved by every page and CLI since v2.166.0.
    expect(r.json()).not.toHaveProperty('parked');
    expect(telegramDetachOutcome(r.json())).toBe(`Telegram detached. ${r.json().botLeft}`);
    expect(said).toEqual([]);
    expect(spares()).toEqual([]);
    expect(await next()).toBe('none');
    // Off this agent as after any detach, and its token no longer here.
    expect(w.store.getChannelForAgent('a1')).toBeUndefined();
    expect(w.store.getAgent('a1')).toMatchObject({ state: 'STOPPED', webOnly: true });
    await expect(w.secrets.get('chan/a1')).rejects.toThrow();
  });

  it('Change bot leaves it there too, and the new bot, which the copy never had, goes back to its pool when the agent is deleted', async () => {
    const { w, pool, said, ask, spares } = await stopped(how);
    await pool.addToPool('gardenbot', 'made-up-garden-token', OWNER);
    const r = await ask('POST', '/v1/agents/a1/channel/swap');
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ from: 'kitchenbot', to: 'gardenbot', told: 0, botLeft: LEFT[how.elsewhere] });
    expect(said.join()).not.toMatch(/is moving to/);
    expect(w.store.getChannelForAgent('a1')).toMatchObject({ accountId: 'gardenbot' });
    expect(pool.list()).toMatchObject([{ username: 'gardenbot', leasedTo: 'a1' }]);
    await expect(w.secrets.get('chan/a1')).rejects.toThrow();
    if (how.elsewhere !== 'a copy') return; // held, it is left there whatever its bot
    expect((await ask('DELETE', '/v1/agents/a1')).statusCode).toBeLessThan(300);
    expect(spares()).toEqual(['gardenbot']);
  });
});

it('a pool bot that could not be taken out at once stays out of the way: not the next bot of this agent, nor of another', async () => {
  const { pool, ask, spares, next } = await stopped({ elsewhere: 'a copy', pooled: true });
  vi.spyOn(pool, 'removeFromPool').mockRejectedValueOnce(new Error('made-up: the disk is full'));
  expect((await ask('DELETE', '/v1/agents/a1/telegram')).json()).toMatchObject({ botLeft: LEFT['a copy'] });
  expect(spares()).toEqual([]);
  expect(await next()).toBe('none');
  expect(await next('a1')).toBe('none');
  expect(pool.list()).toEqual([]);
});

it('a bot added after Detach is not with the copy: it goes back to its pool with the agent', async () => {
  const { pool, ask, spares } = await stopped({ elsewhere: 'a copy' });
  expect((await ask('DELETE', '/v1/agents/a1/telegram')).statusCode).toBe(202);
  await pool.addToPool('gardenbot', 'made-up-garden-token', OWNER);
  expect((await ask('POST', '/v1/agents/a1/telegram')).statusCode).toBeLessThan(300);
  expect(pool.list()).toMatchObject([{ username: 'gardenbot', leasedTo: 'a1' }]);
  expect((await ask('DELETE', '/v1/agents/a1')).statusCode).toBeLessThan(300);
  expect(spares()).toEqual(['gardenbot']);
});

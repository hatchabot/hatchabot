import { expect, it } from 'vitest';
import { CompositeTelegramProvisioner } from '../src/channels/composite.js';
import { TelegramManualProvisioner } from '../src/channels/telegramManual.js';
import { TelegramPoolProvisioner } from '../src/channels/telegramPool.js';
import { isBusy } from '../src/orchestrator/coordination/busy.js';
import { testWorld } from './helpers/testWorld.js';
import { until } from './helpers/until.js';
import { as, OWNER } from './support/world.js';

/**
 * A spare bot nobody can be set up on: deleted at BotFather, its token reset there, or its token gone from this server.
 * Settings says of it that it "can never be leased"; it was, before the spares that work (HB-2139). The real routes, a
 * real pool, and a Telegram that answers for the bots there are.
 */
async function install() {
  /** The bots at BotFather, by token. */
  const bots = new Map<string, string>();
  /** What Telegram says to a getMe instead, by token: an outage, a rate limit. */
  const instead = new Map<string, () => Response>();
  const events: string[] = [];
  const telegram = (async (input: string | URL | Request) => {
    const [, token, method] = /\/bot([^/]+)\/(\w+)/.exec(String(input))!;
    if (method === 'getMe' && instead.has(token!)) return instead.get(token!)!();
    const username = bots.get(token!);
    if (!username) return new Response(JSON.stringify({ ok: false, error_code: 401, description: 'Unauthorized' }), { status: 401 });
    const result = method === 'getMe' ? { username, first_name: 'A bot' } : method === 'getUpdates' ? [] : true;
    return new Response(JSON.stringify({ ok: true, result }), { status: 200 });
  }) as typeof fetch;
  const w = testWorld({ localOwner: OWNER });
  w.store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'Claude', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' });
  await w.secrets.put('ai/p1', 'made-up');
  const pool = new TelegramPoolProvisioner(w.db, w.secrets, { fetchImpl: telegram, renameBackoffMs: [], log: (event, d) => { events.push(`${event} ${String(d.username)}`); } });
  await w.register({ channel: new CompositeTelegramProvisioner(pool, new TelegramManualProvisioner(w.secrets)), oauthFetch: telegram });
  const ask = async (method: 'GET' | 'POST', url: string, payload?: object, code = 200) => {
    const res = await w.f.inject({ method, url, headers: as(), ...(payload ? { payload } : {}) });
    expect(Math.floor(res.statusCode / 100), `${method} ${url}: ${res.body}`).toBe(Math.floor(code / 100));
    return res.json();
  };
  const park = async (token: string, username: string) => { bots.set(token, username); await ask('POST', '/v1/pool', { token }); };
  /** A new agent, once it runs, or once it asks for something. */
  const make = async (name: string) => {
    const { id } = await ask('POST', '/v1/agents', { name, aiProfileId: 'p1', hostId: 'h1' });
    await until(`${name} to settle`, () => w.store.getAgent(id)?.state === 'RUNNING' || w.store.getAgent(id)?.pendingAction);
    return id as string;
  };
  const botOf = (id: string) => w.store.getChannelForAgent(id, 'telegram')?.accountId;
  /** Two spares, the first by name dead at Telegram. */
  const deadAndGood = async () => {
    await park('101:made-up', 'garden_one_bot');
    await park('102:made-up', 'meal_two_bot');
    bots.delete('101:made-up');
  };
  return { ...w, pool, bots, instead, events, ask, park, make, botOf, deadAndGood };
}

it('a new agent is given the spare that works, not the one Telegram refuses, which stays a spare', async () => {
  const w = await install();
  await w.deadAndGood();
  expect(w.botOf(await w.make('Meal Planner'))).toBe('meal_two_bot');
  expect(w.events).toContain('pool.dead_spare_skipped garden_one_bot');
  const { bots } = await w.ask('GET', '/v1/bot-inventory');
  expect(bots.map((b: { username: string; where: string; alive: boolean }) => [b.username, b.where, b.alive])).toEqual([['garden_one_bot', 'pool-free', false], ['meal_two_bot', 'agent', true]]);
});

it('a spare whose token this server no longer has is passed over too', async () => {
  const w = await install();
  await w.park('101:made-up', 'garden_one_bot');
  await w.park('102:made-up', 'meal_two_bot');
  await w.secrets.delete((w.db.prepare("SELECT secret_ref FROM telegram_pool WHERE username = 'garden_one_bot'").pluck().get()) as string);
  expect(w.botOf(await w.make('Meal Planner'))).toBe('meal_two_bot');
});

it('Change bot moves an agent to the spare that works; with none that works it stays on its bot, and says so', async () => {
  const w = await install();
  await w.park('100:made-up', 'home_zero_bot');
  const id = await w.make('Home Desk');
  await w.deadAndGood();
  expect((await w.ask('POST', `/v1/agents/${id}/channel/swap`, {})).to).toBe('meal_two_bot');
  expect(w.botOf(id)).toBe('meal_two_bot');
  w.bots.delete('100:made-up'); // the one it left, a spare now
  await until('its rebuild on the new bot', () => !isBusy(id));
  const { error } = await w.ask('POST', `/v1/agents/${id}/channel/swap`, {}, 409);
  expect(error).toBe('No spare bot to move to that works. Add one under ⚙ Settings → Messaging → Telegram → Add a bot, then try again.');
  expect([w.botOf(id), w.store.getAgent(id)!.state]).toEqual(['meal_two_bot', 'RUNNING']);
});

it('with no spare that works, a new agent asks for a bot of its own, as with none at all', async () => {
  const w = await install();
  await w.park('101:made-up', 'garden_one_bot');
  w.bots.delete('101:made-up');
  const id = await w.make('Meal Planner');
  expect([w.store.getAgent(id)!.pendingAction?.type, w.botOf(id)]).toEqual(['bot_token', undefined]);
});

it.each<[string, () => Response]>([
  ['a rate limit', () => new Response(JSON.stringify({ ok: false, error_code: 429, description: 'Too Many Requests: retry after 9' }), { status: 429 })],
  ['an outage page', () => new Response('<html>502 Bad Gateway</html>', { status: 502 })],
  ['no answer', () => { throw new TypeError('fetch failed'); }],
])('%s says nothing of the spare: it is given as ever', async (_what, says) => {
  const w = await install();
  await w.park('101:made-up', 'garden_one_bot');
  w.instead.set('101:made-up', says);
  expect(w.botOf(await w.make('Meal Planner'))).toBe('garden_one_bot');
});

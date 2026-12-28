import { expect, it } from 'vitest';
import { chatHousehold, MARIA } from './helpers/chatHousehold.js';

/**
 * Who a bot lets in after its agent was archived and brought back, or moved off it and back on: exactly the people the
 * app lists (HB-2138). OpenClaw keeps its own approvals on the agent's volume, where no page shows them.
 */
const IDS = { discord: { maria: '3000000000000000001', sam: '3000000000000000002' }, slack: { maria: 'U0MARIA01', sam: 'U0SAM0002' } } as const;
const TOKENS = { token: 'made-up', botToken: 'made-up', appToken: 'made-up' };
const OTHER_TOKENS = { token: 'made-up-2', botToken: 'made-up-2', appToken: 'made-up-2' };

/** An agent on Discord or Slack with Maria, its owner, linked and Sam let in, each by the app's own buttons. */
async function mariaAndSam(app: 'discord' | 'slack' = 'discord') {
  const h = await chatHousehold();
  const id = await h.make('Garden Helper');
  const at = IDS[app];
  await h.rebuiltBy(id, 'POST', `/channels/${app}`, TOKENS);
  expect(h.dm(id, app, at.maria, 'maria')).toBe('asked');
  await h.ask('POST', `/v1/agents/${id}/pairing/approve`, { code: h.requests[0]!.code, kind: app, asSelf: true }); // "That's me"
  const sam = await h.letIn(id, app, at.sam, 'sam');
  return { ...h, id, app, at, sam, talk: () => ({ maria: h.dm(id, app, at.maria, 'maria'), sam: h.dm(id, app, at.sam, 'sam') }) };
}

it.each(['discord', 'slack'] as const)('archived and brought back, an agent on %s knows its people, and one removed then is shut out', async (app) => {
  const h = await mariaAndSam(app);
  await h.ask('POST', `/v1/agents/${h.id}/archive`, {});
  await h.rebuiltBy(h.id, 'POST', '/restore');
  expect(await h.card(h.id, app)).toMatchObject({ youAreLinked: true, people: [{}, {}] });
  expect(h.talk()).toEqual({ maria: 'answered', sam: 'answered' });
  await h.rebuiltBy(h.id, 'PATCH', `/channels/${app}`, { rooms: { mode: 'members' } }); // refused while nobody is linked
  await h.ask('DELETE', `/v1/agents/${h.id}/members/${h.sam}`);
  expect(h.talk()).toEqual({ maria: 'answered', sam: 'silence' });
});

it('someone removed while the agent is archived stays out when it comes back, with "Anyone can knock" on too', async () => {
  const h = await mariaAndSam();
  await h.ask('POST', `/v1/agents/${h.id}/allow-knocks`, { on: true });
  await h.ask('POST', `/v1/agents/${h.id}/archive`, {});
  await h.ask('DELETE', `/v1/agents/${h.id}/members/${h.sam}`);
  await h.rebuiltBy(h.id, 'POST', '/restore');
  expect(h.talk()).toEqual({ maria: 'answered', sam: 'asked' });
});

it('Discord unlinked in Settings while the agent is archived is unlinked on it too', async () => {
  const h = await mariaAndSam();
  await h.ask('POST', `/v1/agents/${h.id}/archive`, {});
  expect(await h.ask('DELETE', '/v1/account/discord')).toEqual({ unlinked: true, agents: 1 });
  await h.rebuiltBy(h.id, 'POST', '/restore');
  expect(h.dm(h.id, 'discord', h.at.maria, 'maria')).not.toBe('answered');
  expect((await h.card(h.id, 'discord')).youAreLinked).toBe(false);
});

it('an agent an older release archived, which forgot who was linked, lets nobody in unlisted: its owner links again', async () => {
  const h = await mariaAndSam();
  await h.ask('POST', `/v1/agents/${h.id}/archive`, {});
  for (const m of h.store.listMemberships(h.id)) h.store.members.clearMemberIdentities(h.id, m.userId); // as releases up to 2.211.1 did
  await h.rebuiltBy(h.id, 'POST', '/restore');
  expect(h.talk()).toEqual({ maria: 'asked', sam: 'asked' });
  await h.ask('POST', `/v1/agents/${h.id}/pairing/approve`, { code: h.requests[0]!.code, kind: 'discord', asSelf: true });
  expect((await h.card(h.id, 'discord')).youAreLinked).toBe(true);
  expect(h.talk().maria).toBe('answered');
});

it('an agent on Slack that comes back without its app asks its people again on the next one: in another workspace their ids are others', async () => {
  const h = await mariaAndSam('slack');
  const { accountId } = h.store.listChannelsForAgent(h.id)[0]!;
  await h.ask('POST', `/v1/agents/${h.id}/archive`, {});
  await h.ask('DELETE', `/v1/slack-apps/${accountId}`); // Settings: the app it left is taken out
  await h.rebuiltBy(h.id, 'POST', '/restore');
  await h.rebuiltBy(h.id, 'POST', '/channels/slack', OTHER_TOKENS);
  expect(await h.card(h.id, 'slack')).toMatchObject({ youAreLinked: false, people: [] });
  const there = 'U9MARIA99';
  expect(h.dm(h.id, 'slack', there, 'maria')).toBe('asked');
  await h.ask('POST', `/v1/agents/${h.id}/pairing/approve`, { code: h.requests.at(-1)!.code, kind: 'slack', asSelf: true });
  expect(h.dm(h.id, 'slack', there, 'maria')).toBe('answered');
});

it('on Discord, where an id is the same everywhere, an agent that comes back without its bot knows its people on the next one', async () => {
  const h = await mariaAndSam('discord');
  const { accountId } = h.store.listChannelsForAgent(h.id)[0]!;
  await h.ask('POST', `/v1/agents/${h.id}/archive`, {});
  await h.ask('DELETE', `/v1/discord-bots/${accountId}`);
  await h.rebuiltBy(h.id, 'POST', '/restore');
  await h.rebuiltBy(h.id, 'POST', '/channels/discord', OTHER_TOKENS);
  expect(h.talk()).toEqual({ maria: 'answered', sam: 'answered' });
});

it.each([['slack', 'U9MARIA99', 'asked'], ['discord', IDS.discord.maria, 'answered']] as const)('while the agent its owner is linked on is archived, a new agent on another %s bot does not take a Slack id of one workspace for theirs in the next', async (app, there, hears) => {
  const h = await mariaAndSam(app);
  await h.ask('POST', `/v1/agents/${h.id}/archive`, {});
  const id = await h.make('Meal Planner');
  await h.rebuiltBy(id, 'POST', `/channels/${app}`, OTHER_TOKENS);
  expect(h.dm(id, app, there, 'maria')).toBe(hears);
});

it('someone removed after Change bot is not let in again when the agent goes back to its first Telegram bot', async () => {
  const h = await chatHousehold();
  await h.ask('POST', '/v1/pool', { token: '1:made-up' });
  const id = await h.make('Meal Planner');
  await h.ask('POST', '/v1/pool', { token: '2:made-up' });
  const sam = await h.letIn(id, 'telegram', '10002', 'sam');
  expect(await h.rebuiltBy(id, 'POST', '/channel/swap')).toMatchObject({ from: 'bot_1_bot', to: 'bot_2_bot' });
  await h.ask('DELETE', `/v1/agents/${id}/members/${sam}`);
  await h.ask('POST', `/v1/agents/${id}/allow-knocks`, { on: true });
  expect(await h.rebuiltBy(id, 'POST', '/channel/swap')).toMatchObject({ from: 'bot_2_bot', to: 'bot_1_bot' });
  expect(h.dm(id, 'telegram', '10002', 'sam')).toBe('asked');
  expect(h.store.getMembership(id, MARIA)).toMatchObject({ status: 'active' });
});

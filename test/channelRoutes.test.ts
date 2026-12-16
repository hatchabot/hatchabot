import { describe, expect, it, onTestFinished } from 'vitest';
import { testWorld } from './helpers/testWorld.js';
import { ConnectorError, type ChannelConnector } from '../src/channels/connector.js';
import { DOCKER_HOLD } from '../src/orchestrator/coordination/dockerHold.js';
import { KEPT_FOR_RESTORE } from '../src/orchestrator/channels/botChanges.js';

/** Adding, changing and removing Slack and Discord on an agent, with fake platforms. */

const OWNER = 'o';
const H = { 'x-hatchabot-owner': OWNER };

/** The fake Discord platform's bot (fakeConnector's first account) and a member's Discord id: Discord-shaped, 15 digits or more, as the code requires (ID_SHAPE). */
const DISCORD_APP = '1234567890123456789';
const MEMBER = '3000000000000000001';
function fakeConnector(kind: 'slack' | 'discord', firstAccount = kind === 'slack' ? 'U0BOT' : DISCORD_APP): ChannelConnector {
  return {
    kind, label: kind === 'slack' ? 'Slack' : 'Discord',
    fields: [{ key: 'token', label: 'Token', pattern: /^ok-/, help: 'starts with ok-' }],
    secretValue: (c) => String(c.token),
    credsFromSecret: (secret) => ({ token: secret }),
    async rename(secret, name) {
      renameCalls.push([kind, secret, name]);
      if (name === 'Refused') return { ok: false, note: 'Discord allows a bot only a few name changes an hour — try again later.' };
      return { ok: true, name };
    },
    async verify(c) {
      if (verifyHold) await verifyHold;   // a test holds the platform's answer to overlap two calls
      let accountId = firstAccount;
      if (c.token !== 'ok-good' && c.token !== 'ok-spare') throw new ConnectorError('The platform refused it.');
      // A second bot of the same app: its own account id (a swap onto it has to work).
      if (c.token === 'ok-spare') accountId = kind === 'slack' ? 'U0SPARE' : '1999999999999999999';
      verifyCalls.push(kind);
      // The second look finds the bot in a server and the intent turned on.
      const later = verifyCalls.filter((k) => k === kind).length > 1;
      return {
        accountId, displayName: later ? '@Bot in Home, Work' : '@Bot in Home', deepLink: `https://x/${kind}`,
        ...(kind === 'discord' ? { addToServerUrl: 'https://discord.com/oauth2/authorize?client_id=1' } : {}),
        settings: { team: 'Home', botName: 'Bot', servers: later ? [{ id: '100', name: 'Home' }, { id: '200', name: 'Work' }] : [{ id: '100', name: 'Home' }] },
        warnings: kind === 'discord' && !later ? ['Message Content Intent is off'] : [],
      };
    },
  };
}
const verifyCalls: string[] = [];
let verifyHold: Promise<void> | undefined;
const renameCalls: Array<[string, string, string]> = [];

async function setup(opts: { imageChannels?: string[]; dm?: ChannelConnector['dm'] } = {}) {
  const { store, secrets, provider, f, register } = testWorld({ localOwner: OWNER });
  store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'm', secretRef: 'ai/p1', createdAt: 'now' });
  if (opts.imageChannels) provider.imageChannels = opts.imageChannels;

  await register({
    connectors: { slack: fakeConnector('slack'), discord: { ...fakeConnector('discord'), ...(opts.dm ? { dm: opts.dm } : {}) } },
  });
  let n = 0;
  const add = (over: Record<string, unknown> = {}) => {
    const id = `chr-${++n}-${Math.random().toString(36).slice(2, 8)}`;
    store.insertAgent({
      id, ownerId: OWNER, name: 'Tax', slug: id, state: 'STOPPED', aiProfileId: 'p1', hostId: 'h1', runtimeRef: 'mock://' + id,
      persona: '', sharedMemory: true, webOnly: true, createdAt: 'now', updatedAt: 'now', ...over,
    } as never);
    // The owner seat every real agent is born with.
    store.insertMembership({ id: `m-${id}`, agentId: id, userId: String(over.ownerId ?? OWNER), role: 'owner', status: 'active' });
    return id;
  };
  const inject = (method: string, url: string, payload?: unknown, headers = H) => f.inject({ method: method as never, url, headers, payload: payload as never });
  return { store, secrets, f, add, inject, provider };
}

describe('adding Slack or Discord', () => {
  it('verifies, stores the token as a secret, and records the channel', async () => {
    const { store, secrets, add, inject } = await setup();
    const id = add();
    const r = await inject('POST', `/v1/agents/${id}/channels/slack`, { token: 'ok-good' });
    expect(r.statusCode).toBe(202);
    expect(r.json()).toMatchObject({ kind: 'slack', accountId: 'U0BOT', displayName: '@Bot in Home', rooms: { mode: 'off' } });
    expect(JSON.stringify(r.json())).not.toContain('ok-good');
    const row = store.getChannelForAgent(id, 'slack')!;
    expect(row.secretRef).toBe(`channel/${id}/slack`);
    expect(secrets.map.get(row.secretRef)).toBe('ok-good');
    expect(store.getChannelForAgent(id)).toBeUndefined(); // Telegram untouched
  });

  it('passes on the platform\'s plain-words refusal and stores nothing', async () => {
    const { store, secrets, add, inject } = await setup();
    const id = add();
    const r = await inject('POST', `/v1/agents/${id}/channels/discord`, { token: 'ok-bad' });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toBe('The platform refused it.');
    expect(store.getChannelForAgent(id, 'discord')).toBeUndefined();
    expect(secrets.map.size).toBe(0);
  });

  it('keeps Discord\'s warnings and add-to-server link for the app', async () => {
    const { add, inject } = await setup();
    const id = add();
    await inject('POST', `/v1/agents/${id}/channels/discord`, { token: 'ok-good' });
    const list = (await inject('GET', `/v1/agents/${id}/channels`)).json();
    expect(list.imageSupports).toEqual(['telegram', 'slack', 'discord']);
    expect(list.channels[0]).toMatchObject({ kind: 'discord', warnings: ['Message Content Intent is off'], addToServerUrl: expect.stringContaining('discord.com/oauth2') });
  });

  it('refuses when the agent\'s image does not carry the plugin', async () => {
    const { add, inject } = await setup({ imageChannels: [] });
    const r = await inject('POST', `/v1/agents/${add()}/channels/slack`, { token: 'ok-good' });
    expect(r.statusCode).toBe(409);
    expect(r.json().needsImage).toBe(true);
    // The way onto an image that can, which Promote is not while HATCHABOT_IMAGE pins the default (HB-1256 review).
    expect(r.json().error).toBe("This agent's base image can't do Slack yet. Rebuild it onto one that can: pick that Image in its Advanced tab, under Runtime, and press Pin & rebuild; or, unless HATCHABOT_IMAGE pins the fleet default, promote one (Settings → Advanced → Runtime images) and Rebuild. Then try again.");
    // Review (N2): those controls are the machine owner's; someone else is sent to them.
    const member = add({ ownerId: 'member-1' });
    const m = await inject('POST', `/v1/agents/${member}/channels/slack`, { token: 'ok-good' }, { 'x-hatchabot-owner': 'member-1' });
    expect(m.statusCode).toBe(409);
    expect(m.json()).toMatchObject({ needsImage: true, error: "This agent's base image can't do Slack yet. Ask the machine's owner to rebuild it onto an image that can (or to promote one), then try again." });
  });

  it('refuses a second of the same kind, and one app on two agents', async () => {
    const { add, inject } = await setup();
    const a = add(), b = add();
    expect((await inject('POST', `/v1/agents/${a}/channels/slack`, { token: 'ok-good' })).statusCode).toBe(202);
    expect((await inject('POST', `/v1/agents/${a}/channels/slack`, { token: 'ok-good' })).statusCode).toBe(409);
    const r = await inject('POST', `/v1/agents/${b}/channels/slack`, { token: 'ok-good' });
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toMatch(/already connected to "Tax"/);
  });

  it('is the owner\'s alone; the Hatchabot agent may have Discord (its pushes) but not Slack yet', async () => {
    const { add, inject } = await setup();
    const id = add();
    expect((await inject('POST', `/v1/agents/${id}/channels/slack`, { token: 'ok-good' }, { 'x-hatchabot-owner': 'stranger' })).statusCode).toBe(404);
    const ops = add({ ops: true });
    expect((await inject('POST', `/v1/agents/${ops}/channels/slack`, { token: 'ok-good' })).statusCode).toBe(409);
    expect((await inject('POST', `/v1/agents/${ops}/channels/discord`, { token: 'ok-good' })).statusCode).toBe(202);
    expect((await inject('POST', `/v1/agents/${id}/channels/whatsapp`, { token: 'ok-good' })).statusCode).toBe(404);
  });
});

describe('checking again, and who it answers', () => {
  it('one re-check per agent at a time: a second while the platform is still answering is 409, and the next one after runs (CodeQL #74)', async () => {
    const { inject, add } = await setup();
    const id = add();
    expect([200, 202]).toContain((await inject('POST', `/v1/agents/${id}/channels/discord`, { token: 'ok-good' })).statusCode);
    let release!: () => void;
    verifyHold = new Promise<void>((r) => { release = r; });
    try {
      const first = inject('POST', `/v1/agents/${id}/channels/discord/recheck`);
      await new Promise((r) => setTimeout(r, 20));   // the first is inside the platform call
      const second = await inject('POST', `/v1/agents/${id}/channels/discord/recheck`);
      expect(second.statusCode).toBe(409);
      expect(second.json().error).toMatch(/re-checked already/);
      release();
      expect((await first).statusCode).toBe(200);
    } finally { verifyHold = undefined; release(); }
    expect((await inject('POST', `/v1/agents/${id}/channels/discord/recheck`)).statusCode).toBe(200);
  });

  it('re-check asks the platform again from the stored token: servers and warnings refresh, nothing is pasted or returned', async () => {
    const { inject, add, secrets, store } = await setup();
    const id = add();
    verifyCalls.length = 0;
    const first = (await inject('POST', `/v1/agents/${id}/channels/discord`, { token: 'ok-good' })).json();
    expect(first.warnings).toEqual(['Message Content Intent is off']);
    expect(first.servers).toEqual([{ id: '100', name: 'Home' }]);
    const again = await inject('POST', `/v1/agents/${id}/channels/discord/recheck`);
    expect(again.statusCode).toBe(200);
    expect(again.json().placesChanged).toBe(false); // group chats are off: new servers change nothing
    expect(again.json().warnings).toEqual([]);
    expect(again.json().servers).toEqual([{ id: '100', name: 'Home' }, { id: '200', name: 'Work' }]);
    expect(again.json().displayName).toBe('@Bot in Home, Work');
    expect(again.json().checkedAt).toBeTruthy();
    expect(JSON.stringify(again.json())).not.toContain('ok-good');
    expect(secrets.map.get(`channel/${id}/discord`)).toBe('ok-good'); // untouched
    // Rooms survive a re-check. (A room needs someone linked first.)
    store.bindMemberIdentity(id, OWNER, 'discord', '111111111111111111');
    await inject('PATCH', `/v1/agents/${id}/channels/discord`, { rooms: { mode: 'room', roomId: '123456789012345678' } });
    const third = (await inject('POST', `/v1/agents/${id}/channels/discord/recheck`)).json();
    expect(third.rooms).toEqual({ mode: 'room', roomId: '123456789012345678' });
    expect((await inject('POST', `/v1/agents/${id}/channels/slack/recheck`)).statusCode).toBe(404); // it has no Slack
  });

  it('the list says who is linked on each channel', async () => {
    const { inject, add, store } = await setup();
    const id = add();
    await inject('POST', `/v1/agents/${id}/channels/discord`, { token: 'ok-good' });
    store.insertMembership({ id: 'm2', agentId: id, userId: 'user-ann', role: 'user', status: 'active', displayName: 'Ann' } as never);
    store.insertMembership({ id: 'm3', agentId: id, userId: 'user-bob', role: 'user', status: 'active', displayName: 'Bob' } as never);
    store.bindMemberIdentity(id, OWNER, 'discord', '1');
    store.bindMemberIdentity(id, 'user-ann', 'discord', '2');
    const r = (await inject('GET', `/v1/agents/${id}/channels`)).json();
    const d = r.channels.find((c: any) => c.kind === 'discord');
    expect(d.youAreLinked).toBe(true);
    expect(d.people.map((p: any) => [p.displayName ?? 'you', p.you])).toEqual([['you', true], ['Ann', false]]); // Bob has no Discord identity
  });
});

describe('changing and removing', () => {
  it('room access takes ids only, per platform — and waits for the first link, or the room would be open to everyone in it (2026-09-25)', async () => {
    const { add, inject, store } = await setup();
    const id = add();
    await inject('POST', `/v1/agents/${id}/channels/slack`, { token: 'ok-good' });
    const early = await inject('PATCH', `/v1/agents/${id}/channels/slack`, { rooms: { mode: 'room', roomId: 'C012AB3CD' } });
    expect(early.statusCode).toBe(409);
    expect(early.json().error).toContain('Link yourself first');
    expect((await inject('PATCH', `/v1/agents/${id}/channels/slack`, { rooms: { mode: 'off' } })).statusCode).toBe(200); // off is always allowed
    store.bindMemberIdentity(id, OWNER, 'slack', 'U0OWNER');
    expect((await inject('PATCH', `/v1/agents/${id}/channels/slack`, { rooms: { mode: 'room', roomId: '#general' } })).statusCode).toBe(400);
    const ok = await inject('PATCH', `/v1/agents/${id}/channels/slack`, { rooms: { mode: 'room', roomId: 'C012AB3CD' } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().rooms).toEqual({ mode: 'room', roomId: 'C012AB3CD' });
    expect(ok.json().displayName).toBe('@Bot in Home'); // other settings kept
    expect((await inject('PATCH', `/v1/agents/${id}/channels/slack`, { rooms: { mode: 'everyone' } })).statusCode).toBe(400);
  });

  it('removing Discord parks the bot: row gone, token moved to the pool, name and servers kept', async () => {
    const { store, secrets, add, inject } = await setup();
    const id = add();
    await inject('POST', `/v1/agents/${id}/channels/discord`, { token: 'ok-good' });
    const r = await inject('DELETE', `/v1/agents/${id}/channels/discord`);
    expect(r.statusCode).toBe(202);
    expect(r.json().parked).toBe(true);
    expect(store.getChannelForAgent(id, 'discord')).toBeUndefined();
    expect([...secrets.map.keys()]).toEqual([store.getDiscordBot('1234567890123456789')!.secretRef]);
    const parked = store.getDiscordBot('1234567890123456789')!;
    expect(parked).toMatchObject({ ownerId: OWNER, botName: 'Bot' });
    expect(parked.servers.length).toBeGreaterThan(0); // what the last check knew travels with it
    expect((await inject('DELETE', `/v1/agents/${id}/channels/discord`)).statusCode).toBe(404);
  });

  it('removing Discord says goodbye only once the agent is stopped: a stop that fails tells nobody (HB-0064)', async () => {
    const told: string[] = [];
    const { store, add, inject, provider } = await setup({ dm: async (_secret, id) => { told.push(id); return true; } });
    const id = add({ state: 'RUNNING' });
    await inject('POST', `/v1/agents/${id}/channels/discord`, { token: 'ok-good' });
    store.bindMemberIdentity(id, OWNER, 'discord', '3000000000000000001');
    // The runtime cannot be confirmed stopped: the bot stays, and nobody hears it has gone.
    const realStatus = provider.status.bind(provider);
    provider.status = async () => ({ phase: 'running' }) as never;
    const r = await inject('DELETE', `/v1/agents/${id}/channels/discord`);
    expect(r.statusCode).toBe(409);
    expect(told).toEqual([]);
    expect(store.getChannelForAgent(id, 'discord')).toBeDefined();
    // Once it stops, the goodbye goes out with the removal.
    provider.status = realStatus;
    expect((await inject('DELETE', `/v1/agents/${id}/channels/discord`)).statusCode).toBe(202);
    expect(told).toEqual(['3000000000000000001']);
  });

  it('removing Slack parks the app too: both tokens move to the pool, workspace and channels kept (2026-09-25)', async () => {
    const { store, secrets, add, inject } = await setup();
    const id = add();
    await inject('POST', `/v1/agents/${id}/channels/slack`, { token: 'ok-good' });
    const r = await inject('DELETE', `/v1/agents/${id}/channels/slack`);
    expect(r.statusCode).toBe(202);
    expect(r.json().parked).toBe(true);
    expect([...secrets.map.keys()]).toEqual([store.getDiscordBot('U0BOT')!.secretRef]);
    expect(store.getDiscordBot('U0BOT')).toMatchObject({ kind: 'slack', ownerId: OWNER, botName: 'Bot' });
    // It is offered back: the pool view for Slack lists it, Discord's does not.
    expect((await inject('GET', '/v1/slack-apps')).json().bots.map((b: any) => b.applicationId)).toEqual(['U0BOT']);
    expect((await inject('GET', '/v1/discord-bots')).json().bots).toEqual([]);
    // And taken from the pool by another agent, with its tokens, no paste.
    const next = add();
    const back = await inject('POST', `/v1/agents/${next}/channels/slack`, { pooled: 'first' });
    expect(back.statusCode).toBe(202);
    expect(secrets.map.get(`channel/${next}/slack`)).toBe('ok-good');
    expect(store.getDiscordBot('U0BOT')).toBeUndefined();
  });

  it('deleting the agent parks its Slack app and its Discord bot', async () => {
    const { store, secrets, add, inject } = await setup();
    const id = add();
    await inject('POST', `/v1/agents/${id}/channels/slack`, { token: 'ok-good' });
    // (a second add would wait for the first rebuild; seed it directly)
    await secrets.put(`channel/${id}/discord`, 'ok-good');
    store.insertChannel({ id: 'd1', agentId: id, kind: 'discord', accountId: '1', secretRef: `channel/${id}/discord`, deepLink: 'x', createdAt: 'now', settings: { botName: 'Bot' } });
    expect(secrets.map.size).toBe(2);
    const r = await inject('DELETE', `/v1/agents/${id}`);
    expect(r.statusCode).toBeLessThan(300);
    expect([...secrets.map.keys()].sort()).toEqual([store.getDiscordBot('1')!.secretRef, store.getDiscordBot('U0BOT')!.secretRef]);
    expect(store.getDiscordBot('1')?.botName).toBe('Bot');
    expect(store.getDiscordBot('U0BOT')).toMatchObject({ kind: 'slack', ownerId: OWNER });
    // Opting out of recycling discards it too.
    const id2 = add();
    await secrets.put(`channel/${id2}/discord`, 'ok-good');
    store.insertChannel({ id: 'd2', agentId: id2, kind: 'discord', accountId: '2', secretRef: `channel/${id2}/discord`, deepLink: 'x', createdAt: 'now' });
    await inject('DELETE', `/v1/agents/${id2}?recycleBot=0`);
    expect(store.getDiscordBot('2')).toBeUndefined();
    expect(secrets.map.has(`channel/${id2}/discord`)).toBe(false);
  });
});

describe('a delete that forgets its bots (?recycleBot=0, the CLI\'s --no-recycle) forgets only one the owner gave (HB-1419 review)', () => {
  const APP = '1234567890123456789';
  it("a bot leased from the owner's spares goes back to them, a shared one to the house; a pasted one is forgotten", async () => {
    const { store, secrets, add, inject } = await setup();
    await inject('POST', '/v1/discord-bots', { token: 'ok-good' });
    const mine = add();
    expect((await inject('POST', `/v1/agents/${mine}/channels/discord`, { pooled: APP })).statusCode).toBe(202);
    expect((await inject('DELETE', `/v1/agents/${mine}?recycleBot=0`)).statusCode).toBeLessThan(300);
    expect(store.getDiscordBot(APP)).toMatchObject({ ownerId: OWNER, secretRef: `discord-pool/${APP}` });
    expect(secrets.map.get(store.getDiscordBot(APP)!.secretRef)).toBe('ok-good');
    expect(secrets.map.has(`channel/${mine}/discord`)).toBe(false);
    // The house's: back to the house, not the private bot of whoever used it last.
    expect((await inject('DELETE', `/v1/discord-bots/${APP}`)).statusCode).toBe(200);
    await inject('POST', '/v1/discord-bots', { token: 'ok-good', shared: true });
    const house = add();
    expect((await inject('POST', `/v1/agents/${house}/channels/discord`, { pooled: APP })).statusCode).toBe(202);
    expect((await inject('DELETE', `/v1/agents/${house}?recycleBot=0`)).statusCode).toBeLessThan(300);
    expect(store.getDiscordBot(APP)).toMatchObject({ ownerId: null });
    expect(secrets.map.get(store.getDiscordBot(APP)!.secretRef)).toBe('ok-good');
    // Pasted: the owner's own, forgotten as asked.
    expect((await inject('DELETE', `/v1/discord-bots/${APP}`)).statusCode).toBe(200);
    const pasted = add();
    expect((await inject('POST', `/v1/agents/${pasted}/channels/discord`, { token: 'ok-good' })).statusCode).toBe(202);
    expect((await inject('DELETE', `/v1/agents/${pasted}?recycleBot=0`)).statusCode).toBeLessThan(300);
    expect(store.getDiscordBot(APP)).toBeUndefined();
    expect([...secrets.map.keys()].filter((k) => k.includes(APP) || k.includes(pasted))).toEqual([]);
  });
});

/**
 * A spare bot kept for an archived agent (`archivedFor`), at that agent's
 * delete: decided by the delete route, which knows whether a copy was
 * downloaded or its other Docker may answer, and leaves none kept for the
 * tombstone (HB-1661 reviews 1 #2 and 2). Before, the scrub offered it
 * whatever the owner asked.
 */
describe("a delete leaves no spare bot kept for the archived agent: offered, or the copy's (HB-1661 reviews 1 #2 and 2)", () => {
  const DISCORD = '1234567890123456789';
  async function archivedWithSpares(over: Record<string, unknown> = {}) {
    const w = await setup();
    const id = w.add({ state: 'ARCHIVED', runtimeRef: null, ...over });
    await w.secrets.put(`discord-pool/${DISCORD}`, 'ok-good');
    await w.secrets.put('slack-pool/U0BOT', 'ok-good');
    // Its owner's Discord bot, and a house Slack app (taken from the shared pool).
    w.store.upsertDiscordBot({ applicationId: DISCORD, secretRef: `discord-pool/${DISCORD}`, ownerId: OWNER, servers: [], warnings: [], addedAt: 'now', kind: 'discord', archivedFor: id });
    w.store.upsertDiscordBot({ applicationId: 'U0BOT', secretRef: 'slack-pool/U0BOT', ownerId: null, servers: [], warnings: [], addedAt: 'now', kind: 'slack', archivedFor: id });
    onTestFinished(() => w.f.close());
    return { ...w, id };
  }

  it('offers them to the next agent', async () => {
    const { store, id, inject } = await archivedWithSpares();
    expect((await inject('DELETE', `/v1/agents/${id}`)).statusCode).toBeLessThan(300);
    expect(store.getDiscordBot(DISCORD)).toMatchObject({ ownerId: OWNER, archivedFor: undefined });
    expect(store.getDiscordBot('U0BOT')).toMatchObject({ ownerId: null, archivedFor: undefined });
  });

  // Where a kept bot came from is not recorded: one taken from the owner's
  // own spare bots, forgotten, could not be got back. Offered, the owner can
  // remove it there (review 2 #2).
  it('?recycleBot=0 offers them too, their tokens kept', async () => {
    const { store, secrets, id, inject } = await archivedWithSpares();
    expect((await inject('DELETE', `/v1/agents/${id}?recycleBot=0`)).statusCode).toBeLessThan(300);
    expect(store.getDiscordBot(DISCORD)).toMatchObject({ ownerId: OWNER, archivedFor: undefined });
    expect(secrets.map.get(`discord-pool/${DISCORD}`)).toBe('ok-good');
    expect(store.getDiscordBot('U0BOT')).toMatchObject({ ownerId: null, archivedFor: undefined });
    expect(secrets.map.get('slack-pool/U0BOT')).toBe('ok-good');
  });

  // A restore that could not wear its kept bot leaves it kept, and the next archive keeps another (review 2 #4).
  it('offers every one kept for it, two of a kind among them', async () => {
    const { store, secrets, id, inject } = await archivedWithSpares();
    await secrets.put('discord-pool/second-kitchen-app', 'ok-good');
    store.upsertDiscordBot({ applicationId: 'second-kitchen-app', secretRef: 'discord-pool/second-kitchen-app', ownerId: OWNER, servers: [], warnings: [], addedAt: 'now', kind: 'discord', archivedFor: id });
    expect(store.discordBotsArchivedFor(id, 'discord')).toHaveLength(2);
    expect((await inject('DELETE', `/v1/agents/${id}`)).statusCode).toBeLessThan(300);
    expect(store.getDiscordBot(DISCORD)).toMatchObject({ archivedFor: undefined });
    expect(store.getDiscordBot('second-kitchen-app')).toMatchObject({ archivedFor: undefined });
    expect(store.getDiscordBot('U0BOT')).toMatchObject({ archivedFor: undefined });
  });

  // The copy holds their tokens, as it does the bots it wore: the bots are the copy's now (review 2 #1).
  it('a downloaded copy may answer on them: forgotten, their tokens too, even a house bot and on ?recycleBot=0, unless ?recycleBot=1', async () => {
    const kept = await archivedWithSpares({ exportedAt: '2026-12-01T08:00:00.000Z' });
    kept.store.setAgentExportedAt(kept.id, '2026-12-01T08:00:00.000Z');
    expect((await kept.inject('DELETE', `/v1/agents/${kept.id}?recycleBot=0`)).statusCode).toBeLessThan(300);
    expect(kept.store.getAgent(kept.id)?.state).toBe('DELETED');
    expect(kept.store.getDiscordBot(DISCORD)).toBeUndefined();
    expect(kept.store.getDiscordBot('U0BOT')).toBeUndefined();
    expect(kept.secrets.map.has(`discord-pool/${DISCORD}`)).toBe(false);
    expect(kept.secrets.map.has('slack-pool/U0BOT')).toBe(false);

    const asked = await archivedWithSpares();
    asked.store.setAgentExportedAt(asked.id, '2026-12-01T08:00:00.000Z');
    expect((await asked.inject('DELETE', `/v1/agents/${asked.id}?recycleBot=1`)).statusCode).toBeLessThan(300);
    expect(asked.store.getDiscordBot(DISCORD)).toMatchObject({ archivedFor: undefined });
    expect(asked.store.getDiscordBot('U0BOT')).toMatchObject({ archivedFor: undefined });
  });

  // HB-1766, the delete's half: a stopped agent's own Discord bot, its copy downloaded, was parked for the next agent beside the copy.
  it("a stopped agent's Discord bot, a copy of it downloaded, is not parked nor said goodbye on, unless ?recycleBot=1", async () => {
    const told: string[] = [];
    const w = await setup({ dm: async (_secret, to) => { told.push(to); return true; } });
    onTestFinished(() => w.f.close());
    const worn = async () => {
      const id = w.add({ runtimeRef: null });
      await w.secrets.put(`channel/${id}/discord`, 'ok-good');
      w.store.insertChannel({ id: `d-${id}`, agentId: id, kind: 'discord', accountId: DISCORD, secretRef: `channel/${id}/discord`, deepLink: 'x', createdAt: 'now', settings: { botName: 'Bot' } });
      w.store.bindMemberIdentity(id, OWNER, 'discord', '3000000000000000001');
      w.store.setAgentExportedAt(id, '2026-12-01T08:00:00.000Z');
      return id;
    };
    const copied = await worn();
    expect((await w.inject('DELETE', `/v1/agents/${copied}`)).statusCode).toBeLessThan(300);
    expect(w.store.getDiscordBot(DISCORD)).toBeUndefined();
    expect(w.secrets.map.has(`channel/${copied}/discord`)).toBe(false);
    expect(told).toEqual([]);
    const asked = await worn();
    expect((await w.inject('DELETE', `/v1/agents/${asked}?recycleBot=1`)).statusCode).toBeLessThan(300);
    expect(w.store.getDiscordBot(DISCORD)).toMatchObject({ ownerId: OWNER });
    expect(told).toEqual(['3000000000000000001']);
  });

  // Its other Docker may answer on them (a Docker hold), as a downloaded copy may (review 2 #6).
  it("an agent held on its other Docker: its worn Discord bot is not parked, and its spare is forgotten, without ?recycleBot=1", async () => {
    const w = await setup();
    onTestFinished(() => w.f.close());
    const id = w.add({ runtimeRef: null });
    await w.secrets.put(`channel/${id}/discord`, 'ok-good');
    w.store.insertChannel({ id: `d-${id}`, agentId: id, kind: 'discord', accountId: DISCORD, secretRef: `channel/${id}/discord`, deepLink: 'x', createdAt: 'now', settings: { botName: 'Bot' } });
    await w.secrets.put('slack-pool/U0BOT', 'ok-good');
    w.store.upsertDiscordBot({ applicationId: 'U0BOT', secretRef: 'slack-pool/U0BOT', ownerId: OWNER, servers: [], warnings: [], addedAt: 'now', kind: 'slack', archivedFor: id });
    w.store.setAgentHold(id, DOCKER_HOLD, JSON.stringify({ was: 'STOPPED', at: '2026-12-01T08:00:00.000Z' }));
    expect((await w.inject('DELETE', `/v1/agents/${id}`)).statusCode).toBeLessThan(300);
    expect(w.store.getAgent(id)?.state).toBe('DELETED');
    expect(w.store.getDiscordBot(DISCORD)).toBeUndefined();
    expect(w.secrets.map.has(`channel/${id}/discord`)).toBe(false);
    expect(w.store.getDiscordBot('U0BOT')).toBeUndefined();
    expect(w.secrets.map.has('slack-pool/U0BOT')).toBe(false);
  });
});

describe('the Discord bot pool', () => {
  it('parks a bot by token (checked, never returned), lists it, and an agent attaches it without pasting', async () => {
    const { store, secrets, add, inject } = await setup();
    const parked = await inject('POST', '/v1/discord-bots', { token: 'ok-good' });
    expect(parked.statusCode).toBe(200);
    expect(JSON.stringify(parked.json())).not.toContain('ok-good');
    expect(parked.json().bot).toMatchObject({ applicationId: '1234567890123456789', botName: 'Bot', mine: true, shared: false });
    expect(secrets.map.get(store.getDiscordBot('1234567890123456789')!.secretRef)).toBe('ok-good');
    expect((await inject('POST', '/v1/discord-bots', { token: 'ok-good' })).statusCode).toBe(409); // already parked
    expect((await inject('POST', '/v1/discord-bots', { token: 'ok-bad' })).statusCode).toBe(400);
    const list = (await inject('GET', '/v1/discord-bots')).json();
    expect(list.bots.map((b: any) => b.applicationId)).toEqual(['1234567890123456789']);

    const id = add();
    const att = await inject('POST', `/v1/agents/${id}/channels/discord`, { pooled: '1234567890123456789' });
    expect(att.statusCode).toBe(202);
    expect(store.getChannelForAgent(id, 'discord')?.accountId).toBe('1234567890123456789');
    expect(store.getDiscordBot('1234567890123456789')).toBeUndefined(); // taken
    expect([...secrets.map.keys()]).toEqual([`channel/${id}/discord`]);
    expect(secrets.map.get(`channel/${id}/discord`)).toBe('ok-good');
    // A bot that is in use cannot be parked again from a token.
    expect((await inject('POST', '/v1/discord-bots', { token: 'ok-good' })).statusCode).toBe(409);
  });

  it('a parked bot is its owner\'s; a shared one is everyone\'s to take and the machine owner\'s to delete', async () => {
    const { add, inject } = await setup();
    await inject('POST', '/v1/discord-bots', { token: 'ok-good' });
    const other = { 'x-hatchabot-owner': 'user-other' };
    expect((await inject('GET', '/v1/discord-bots', undefined, other)).json().bots).toEqual([]);
    const id = add({ ownerId: 'user-other' });
    expect((await inject('POST', `/v1/agents/${id}/channels/discord`, { pooled: '1234567890123456789' }, other)).statusCode).toBe(404);
    expect((await inject('DELETE', '/v1/discord-bots/1234567890123456789', undefined, other)).statusCode).toBe(404);
    // Only the machine owner may share; setup()'s OWNER owns the host.
    expect((await inject('POST', '/v1/discord-bots', { token: 'ok-good', shared: true }, other)).statusCode).toBe(403);
    expect((await inject('DELETE', '/v1/discord-bots/1234567890123456789')).statusCode).toBe(200);
    const shared = await inject('POST', '/v1/discord-bots', { token: 'ok-good', shared: true });
    expect(shared.json().bot.shared).toBe(true);
    expect((await inject('GET', '/v1/discord-bots', undefined, other)).json().bots.map((b: any) => b.shared)).toEqual([true]);
    expect((await inject('DELETE', '/v1/discord-bots/1234567890123456789', undefined, other)).statusCode).toBe(403);
  });

  it('re-check refreshes a parked bot from Discord', async () => {
    const { inject } = await setup();
    verifyCalls.length = 0;
    await inject('POST', '/v1/discord-bots', { token: 'ok-good' });
    const r = await inject('POST', '/v1/discord-bots/1234567890123456789/recheck');
    expect(r.statusCode).toBe(200);
    expect(r.json().bot.servers).toEqual([{ id: '100', name: 'Home' }, { id: '200', name: 'Work' }]);
    expect(r.json().bot.warnings).toEqual([]);
  });
});

describe('the Slack manifest', () => {
  it('is Socket Mode, named for the agent', async () => {
    const { inject } = await setup();
    const m = (await inject('GET', '/v1/channels/slack/manifest?name=Budget%20Tracker')).json();
    expect(m.display_information.name).toBe('Budget Tracker');
    expect(m.settings.socket_mode_enabled).toBe(true);
    expect(m.oauth_config.scopes.bot).toEqual(expect.arrayContaining(['im:history', 'im:write', 'chat:write']));
  });
});

describe('the management agent\'s remove_channel tool', () => {
  it('builds the DELETE for Slack or Discord only, with a plain card', async () => {
    const { REST_TOOLS } = await import('../src/mgmt/restTools.js');
    const { riskOf } = await import('../src/mgmt/broker.js');
    const t = REST_TOOLS.find((x: { name: string }) => x.name === 'remove_channel')!;
    const ctx = (channel: unknown) => ({ agent: { id: 'a1', name: 'Tax' }, input: { channel }, resolve: async () => ({ id: '', name: '' }), get: async () => ({}) });
    expect(await t.call(ctx('discord'))).toEqual({ method: 'DELETE', path: '/v1/agents/a1/channels/discord' });
    expect(t.card!(ctx('slack'))).toMatch(/from Slack/);
    await expect(async () => t.call(ctx('telegram'))).rejects.toThrow(/slack" or "discord/);
    expect(riskOf('remove_channel')).toBe('disruptive');
  });
});

describe('who the owner is on a new channel (2026-09-25)', () => {
  it('unknown: no first-message window — the owner approves their own knock with "That\'s me"', async () => {
    const { store, add, inject } = await setup();
    const id = add();
    expect((await inject('POST', `/v1/agents/${id}/channels/discord`, { token: 'ok-good' })).statusCode).toBe(202);
    expect(store.pairingWindow(id)).toBeFalsy(); // a Discord bot is visible to a whole server: nobody is linked on a first message alone
    expect(store.memberIdentities(id, OWNER).discord).toBeUndefined();
    expect((await inject('GET', `/v1/agents/${id}/channels`)).json().channels[0].youAreLinked).toBe(false);
  });

  it('known from another agent: bound at once, admitted from the first build, still no window', async () => {
    const { store, add, inject } = await setup();
    const other = add(); // where the owner linked before (their knock, approved as "That's me")
    store.bindMemberIdentity(other, OWNER, 'discord', '111111111111111111');
    const id = add();
    expect((await inject('POST', `/v1/agents/${id}/channels/discord`, { token: 'ok-good' })).statusCode).toBe(202);
    expect(store.memberIdentities(id, OWNER).discord).toBe('111111111111111111');
    expect(store.listAllowedChannelUserIds(id, 'discord')).toEqual(['111111111111111111']);
    expect(store.pairingWindow(id)).toBeFalsy();
    expect((await inject('GET', `/v1/agents/${id}/channels`)).json().channels[0].youAreLinked).toBe(true);
  });

  it('a bot taken from the shared pool goes back to the shared pool when removed', async () => {
    const { store, secrets, add, inject } = await setup();
    await secrets.put('discord-pool/1234567890123456789', 'ok-good');
    store.upsertDiscordBot({ applicationId: '1234567890123456789', secretRef: 'discord-pool/1234567890123456789', ownerId: null, servers: [], warnings: [], addedAt: 'now' });
    const id = add();
    expect((await inject('POST', `/v1/agents/${id}/channels/discord`, { pooled: '1234567890123456789' })).statusCode).toBe(202);
    expect(store.getDiscordBot('1234567890123456789')).toBeUndefined();
    expect((await inject('DELETE', `/v1/agents/${id}/channels/discord`)).json().parked).toBe(true);
    expect(store.getDiscordBot('1234567890123456789')?.ownerId).toBeNull();
    // A bot the owner pasted themselves parks under them.
    const mine = add();
    store.deleteDiscordBot('1234567890123456789'); await secrets.delete('discord-pool/1234567890123456789');
    await inject('POST', `/v1/agents/${mine}/channels/discord`, { token: 'ok-good' });
    await inject('DELETE', `/v1/agents/${mine}/channels/discord`);
    expect(store.getDiscordBot('1234567890123456789')?.ownerId).toBe(OWNER);
  });

  it('one agent per bot is enforced by the database too, and the clash message names only the caller\'s own agent', async () => {
    const { store, add, inject } = await setup();
    const a = add(), b = add({ ownerId: 'someone-else' });
    store.insertChannel({ id: 'c-b', agentId: b, kind: 'discord', accountId: '1234567890123456789', secretRef: 'x', deepLink: 'x', createdAt: 'now' });
    const r = await inject('POST', `/v1/agents/${a}/channels/discord`, { token: 'ok-good' });
    expect(r.statusCode).toBe(409);
    expect(r.json().error).not.toContain('Tax'); // another owner's agent name stays theirs
    expect(() => store.insertChannel({ id: 'c-a', agentId: a, kind: 'discord', accountId: '1234567890123456789', secretRef: 'y', deepLink: 'y', createdAt: 'now' }))
      .toThrow(/already attached/);
  });
});

describe('the bot is named for the agent (2026-09-25)', () => {
  it('a pool bot is renamed on attach and the card follows; a pasted bot keeps its name until Sync name; the Setup log has the outcome', async () => {
    const { store, secrets, add, inject } = await setup();
    renameCalls.length = 0;
    await secrets.put('discord-pool/1234567890123456789', 'ok-good');
    store.upsertDiscordBot({ applicationId: '1234567890123456789', botName: 'Bot Pool 10', secretRef: 'discord-pool/1234567890123456789', ownerId: OWNER, servers: [], warnings: [], addedAt: 'now' });
    const id = add({ name: 'To Do Agent' });
    const r = await inject('POST', `/v1/agents/${id}/channels/discord`, { pooled: '1234567890123456789' });
    expect(r.statusCode).toBe(202);
    expect(renameCalls).toEqual([['discord', 'ok-good', 'To Do Agent']]);
    expect(r.json().botName).toBe('To Do Agent');
    expect(r.json().displayName).toMatch(/^@To Do Agent in Home/);
    expect(store.listEvents([id]).some((e) => e.event === 'channel.renamed' && (e.detail as any).ok === true)).toBe(true);
    // Pasted: not renamed unasked.
    const other = add({ name: 'Recipe' });
    store.deleteChannelForAgent(id, 'discord'); renameCalls.length = 0;
    await inject('POST', `/v1/agents/${other}/channels/discord`, { token: 'ok-good' });
    expect(renameCalls).toEqual([]);
    const sync = await inject('POST', `/v1/agents/${other}/bot-name/sync`, { kind: 'discord' });
    expect(sync.json()).toEqual({ ok: true, name: 'Recipe' });
    expect(renameCalls).toEqual([['discord', 'ok-good', 'Recipe']]);
    // Renaming the agent renames its bot too; a refusal is recorded, not fatal.
    renameCalls.length = 0;
    expect((await inject('PATCH', `/v1/agents/${other}`, { name: 'Refused' })).statusCode).toBe(200);
    await new Promise((r) => setTimeout(r, 20));
    expect(renameCalls).toEqual([['discord', 'ok-good', 'Refused']]);
    expect(store.getChannelForAgent(other, 'discord')?.settings?.botName).toBe('Recipe');
    expect(store.listEvents([other]).some((e) => e.event === 'channel.renamed' && (e.detail as any).ok === false && String((e.detail as any).note).includes('few name changes'))).toBe(true);
    expect((await inject('POST', `/v1/agents/${other}/bot-name/sync`, { kind: 'slack' })).statusCode).toBe(409); // it has no Slack
  });
});

describe('a successful swap keeps BOTH tokens (use-case audit, 2026-09-27)', () => {
  it('the agent runs on the spare\'s token, the old bot is parked with its own token, nothing points at a deleted secret', async () => {
    const { store, secrets, add, inject, provider } = await setup();
    // Its container is a name in this world, not a mock runtime: stopping it (the swap now does, before parking) succeeds.
    provider.stop = async () => {};
    const id = add();
    await inject('POST', `/v1/agents/${id}/channels/discord`, { token: 'ok-good' });
    // The attach kicks a rebuild the mock world cannot finish; the swap wants a settled agent.
    const settle = async () => { await new Promise((r) => setTimeout(r, 30)); store['db'].prepare(`UPDATE agents SET state = 'RUNNING' WHERE id = ?`).run(id); };
    await settle();
    await secrets.put('discord-pool/1999999999999999999', 'ok-spare');
    store.upsertDiscordBot({ applicationId: '1999999999999999999', botName: 'Spare', secretRef: 'discord-pool/1999999999999999999', ownerId: OWNER, servers: [], warnings: [], addedAt: 'now', kind: 'discord' });
    const r = await inject('POST', `/v1/agents/${id}/channels/discord/swap`, {});
    expect(r.statusCode, r.body).toBe(200);
    const row = store.getChannelForAgent(id, 'discord')!;
    expect(row.accountId).toBe('1999999999999999999');
    expect(await secrets.get(row.secretRef)).toBe('ok-spare');           // the agent's new bot, readable
    const parked = store.getDiscordBot('1234567890123456789')!;
    expect(parked).toMatchObject({ kind: 'discord', ownerId: OWNER });
    expect(await secrets.get(parked.secretRef)).toBe('ok-good');         // the old bot, parked with ITS token
    expect(store.getDiscordBot('1999999999999999999')).toBeUndefined();  // the spare left the pool
    // And back again: the old bot is a spare now, and swapping onto it works the same way.
    await settle();
    const back = await inject('POST', `/v1/agents/${id}/channels/discord/swap`, {});
    expect(back.statusCode, back.body).toBe(200);
    const row2 = store.getChannelForAgent(id, 'discord')!;
    expect(row2.accountId).toBe('1234567890123456789');
    expect(await secrets.get(row2.secretRef)).toBe('ok-good');
    expect(await secrets.get(store.getDiscordBot('1999999999999999999')!.secretRef)).toBe('ok-spare');
  });
});

describe('a spare of the same app: swap, archive and restore (2026-09-25)', () => {
  it.each(['discord', 'slack'] as const)('holds the lifecycle lock while restoring its parked %s bot', async (kind) => {
    const w = await setup();
    const id = w.add({ state: 'ARCHIVED' });
    const secretRef = `parked/${kind}`;
    const accountId = kind === 'discord' ? '1234567890123456789' : 'U0BOT';
    await w.secrets.put(secretRef, 'ok-good');
    w.store.upsertDiscordBot({ applicationId: accountId, secretRef, ownerId: OWNER, servers: [], warnings: [], addedAt: 'now', kind, archivedFor: id });
    let entered!: () => void;
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const get = w.secrets.get.bind(w.secrets);
    w.secrets.get = async ref => {
      const value = await get(ref);
      if (ref === secretRef) { entered(); await gate; }
      return value;
    };
    const restoring = Promise.resolve(w.inject('POST', `/v1/agents/${id}/restore`, {}));
    try {
      await waiting;
      expect(w.store.getChannelForAgent(id, kind)).toBeUndefined();
      const deletion = await w.inject('DELETE', `/v1/agents/${id}`);
      expect(deletion.statusCode, deletion.body).toBe(409);
      expect(w.store.getAgent(id)?.state).toBe('ARCHIVED');
      release();
      const restored = await restoring;
      expect(restored.statusCode, restored.body).toBe(202);
      expect(w.store.getChannelForAgent(id, kind)?.accountId).toBe(accountId);
      expect(w.secrets.map.get(`channel/${id}/${kind}`)).toBe('ok-good');
    } finally { release(); await restoring; await w.f.close(); }
  });

  it.each(['discord', 'slack'] as const)('Restore leaves a %s spare whose reservation changed during verification', async kind => {
    const w = await setup();
    const id = w.add({ state: 'ARCHIVED' });
    const accountId = kind === 'discord' ? '1234567890123456789' : 'U0BOT';
    const ref = kind + '-pool/' + accountId;
    const spare = { applicationId: accountId, secretRef: ref, ownerId: OWNER, servers: [], warnings: [], addedAt: 'now', kind, archivedFor: id };
    await w.secrets.put(ref, 'ok-good');
    w.store.upsertDiscordBot(spare);
    const get = w.secrets.get.bind(w.secrets);
    w.secrets.get = async key => {
      const value = await get(key);
      if (key === ref) w.store.upsertDiscordBot({ ...spare, archivedFor: 'another-agent' });
      return value;
    };
    try {
      expect((await w.inject('POST', `/v1/agents/${id}/restore`, {})).statusCode).toBe(202);
      expect(w.store.getChannelForAgent(id, kind)).toBeUndefined();
      expect(w.store.getDiscordBot(accountId)?.archivedFor).toBe('another-agent');
      expect(await get(ref)).toBe('ok-good');
    } finally { await w.f.close(); }
  });

  it('swap moves the agent onto a parked app, parks the old one, keeps the people linked; restore takes a kept app back', async () => {
    const { store, secrets, add, inject } = await setup();
    const id = add();
    await inject('POST', `/v1/agents/${id}/channels/slack`, { token: 'ok-good' });
    store.bindMemberIdentity(id, OWNER, 'slack', 'U0OWNER');
    // Nothing spare: refused with a pointer.
    expect((await inject('POST', `/v1/agents/${id}/channels/slack/swap`, {})).statusCode).toBe(409);
    // A spare parked ahead (the fake platform answers the same app id, so park it under another id by hand).
    await secrets.put('slack-pool/U0SPARE', 'ok-good');
    store.upsertDiscordBot({ applicationId: 'U0SPARE', botName: 'Spare', secretRef: 'slack-pool/U0SPARE', ownerId: OWNER, servers: [], warnings: [], addedAt: 'now', kind: 'slack' });
    // The fake verify reports U0BOT for every token, which the agent already wears: the clash check refuses.
    expect((await inject('POST', `/v1/agents/${id}/channels/slack/swap`, {})).statusCode).toBe(409);
    store.deleteDiscordBot('U0SPARE');
    // Archive parks the app for the agent; a Discord bot the same way.
    await secrets.put(`channel/${id}/discord`, 'ok-good');
    store.insertChannel({ id: 'd-arch', agentId: id, kind: 'discord', accountId: '1234567890123456789', secretRef: `channel/${id}/discord`, deepLink: 'x', createdAt: 'now', settings: { botName: 'Bot' } });
    expect((await inject('POST', `/v1/agents/${id}/archive`, {})).statusCode).toBeLessThan(300);
    expect(store.getChannelForAgent(id, 'slack')).toBeUndefined();
    expect(store.getChannelForAgent(id, 'discord')).toBeUndefined();
    expect(store.getDiscordBot('U0BOT')).toMatchObject({ kind: 'slack', archivedFor: id });
    expect(store.getDiscordBot('1234567890123456789')).toMatchObject({ kind: 'discord', archivedFor: id });
    expect(store.memberIdentities(id, OWNER).slack).toBeUndefined(); // the row went; the person re-links as any member does
    // Kept apps are listed apart, and offered to nobody by "first".
    expect((await inject('GET', '/v1/slack-apps')).json().bots[0].archivedFor).toBe(id);
    const other = add();
    expect((await inject('POST', `/v1/agents/${other}/channels/slack`, { pooled: 'first' })).statusCode).toBe(404);
    // Restore takes both back, whole.
    expect((await inject('POST', `/v1/agents/${id}/restore`, {})).statusCode).toBe(202);
    expect(store.getChannelForAgent(id, 'slack')).toMatchObject({ accountId: 'U0BOT', secretRef: `channel/${id}/slack` });
    expect(store.getChannelForAgent(id, 'discord')).toMatchObject({ accountId: '1234567890123456789' });
    expect(store.getDiscordBot('U0BOT')).toBeUndefined();
    expect(secrets.map.get(`channel/${id}/slack`)).toBe('ok-good');
  });

  // What an archive does with its Discord bot, said on its timeline and to the people on it (HB-1619 pins it before it moves).
  it('an archive tells the people on its Discord bot, parks it, and says so on the agent', async () => {
    const told: Array<[string, string]> = [];
    const { store, add, inject } = await setup({ dm: async (_secret, to, text) => { told.push([to, text]); return true; } });
    const id = add();
    await inject('POST', `/v1/agents/${id}/channels/discord`, { token: 'ok-good' });
    store.bindMemberIdentity(id, OWNER, 'discord', '3000000000000000001');
    expect((await inject('POST', `/v1/agents/${id}/archive`, {})).statusCode).toBeLessThan(300);
    expect(told).toEqual([['3000000000000000001', '📥 Tax has been archived by its owner. This bot does not answer for it while it is archived.']]);
    expect(store.getChannelForAgent(id, 'discord')).toBeUndefined();
    expect(store.getDiscordBot('1234567890123456789')).toMatchObject({ kind: 'discord', archivedFor: id });
    const detached = store.listEvents([id], 50).filter((e) => e.event === 'channel.detached').map((e) => e.detail);
    expect(detached).toEqual([{ kind: 'discord', accountId: '1234567890123456789', parked: true, told: 1, archived: true }]);
  });

  it('an archive whose Discord bot cannot be parked still removes it: the failure and its token deleted', async () => {
    const { store, secrets, add, inject } = await setup();
    const id = add();
    // A row whose token is gone: the park reads it first, and fails.
    store.insertChannel({ id: 'd-gone', agentId: id, kind: 'discord', accountId: '1234567890123456789', secretRef: `channel/${id}/discord`, deepLink: 'x', createdAt: 'now', settings: { botName: 'Bot' } });
    expect((await inject('POST', `/v1/agents/${id}/archive`, {})).statusCode).toBeLessThan(300);
    expect(store.getChannelForAgent(id, 'discord')).toBeUndefined();
    expect(store.getDiscordBot('1234567890123456789')).toBeUndefined();
    expect(secrets.map.has(`channel/${id}/discord`)).toBe(false);
    const events = store.listEvents([id], 50).filter((e) => e.event === 'channel.park_failed' || e.event === 'channel.detached');
    expect(events.map((e) => e.event).sort()).toEqual(['channel.detached', 'channel.park_failed']);
    expect(events.find((e) => e.event === 'channel.park_failed')!.detail).toMatchObject({ kind: 'discord', error: expect.stringContaining(`No secret stored under ref "channel/${id}/discord"`) });
    expect(events.find((e) => e.event === 'channel.detached')!.detail).toEqual({ kind: 'discord', accountId: '1234567890123456789', parked: false, told: 0, archived: true });
  });

  // HB-1766, the archive's half (review 1 #2): kept for the archived agent,
  // token and all, as any archive's are, so its Unarchive wears them again;
  // but nobody is told it no longer answers there, as it may, and no other
  // agent takes them by name, as a copy may answer on them.
  it.each(['a downloaded copy', 'its other Docker'] as const)('an archive whose bots %s may answer on keeps its Discord bot and Slack app for its restore alone, tells nobody, and its restore wears them again', async (why) => {
    const told: string[] = [];
    const { store, secrets, add, inject, f } = await setup({ dm: async (_secret, to) => { told.push(to); return true; } });
    onTestFinished(() => f.close());
    const id = add();
    expect((await inject('POST', `/v1/agents/${id}/channels/discord`, { token: 'ok-good' })).statusCode).toBe(202);
    expect((await inject('POST', `/v1/agents/${id}/channels/slack`, { token: 'ok-good' })).statusCode).toBe(202);
    store.bindMemberIdentity(id, OWNER, 'discord', MEMBER);
    if (why === 'a downloaded copy') store.setAgentExportedAt(id, '2026-12-01T08:00:00.000Z');
    else store.setAgentHold(id, DOCKER_HOLD, JSON.stringify({ was: 'STOPPED', at: '2026-12-01T08:00:00.000Z' }));
    const archived = await inject('POST', `/v1/agents/${id}/archive`, {});
    expect(archived.statusCode, archived.body).toBeLessThan(300);
    expect(store.getAgent(id)?.state).toBe('ARCHIVED');
    expect(store.getChannelForAgent(id, 'discord')).toBeUndefined();
    expect(store.getChannelForAgent(id, 'slack')).toBeUndefined();
    expect(store.getDiscordBot(DISCORD_APP)).toMatchObject({ archivedFor: id, kind: 'discord' });
    expect(store.getDiscordBot('U0BOT')).toMatchObject({ archivedFor: id, kind: 'slack' });
    expect(secrets.map.get(store.getDiscordBot(DISCORD_APP)!.secretRef)).toBe('ok-good');
    expect(secrets.map.get(store.getDiscordBot('U0BOT')!.secretRef)).toBe('ok-good');
    expect(told).toEqual([]);
    const whyWord = why === 'a downloaded copy' ? 'a copy was downloaded' : 'held';
    const said = store.listEvents([id], 50).filter((e) => e.event === 'bot.kept_for_restore' || e.event === 'channel.detached' || e.event === 'bot.not_parked')
      .map((e) => [e.event, e.detail]).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    expect(said).toEqual([
      ['bot.kept_for_restore', { kind: 'discord', why: whyWord }],
      ['bot.kept_for_restore', { kind: 'slack', why: whyWord }],
      ['channel.detached', { kind: 'discord', accountId: DISCORD_APP, parked: true, told: 0, archived: true }],
      ['channel.detached', { kind: 'slack', accountId: 'U0BOT', parked: true, told: 0, archived: true }],
    ]);
    // Decided with the stop, with no Telegram bot to record (review 1 #3).
    expect(store.listOperations([id]).find((o) => o.kind === 'archive')?.params).toMatchObject({ othersElsewhere: whyWord });

    // Another agent of the owner's: neither offered nor taken by name, in either app.
    const other = add();
    const listed = (await inject('GET', '/v1/discord-bots')).json();
    expect(listed.bots).toEqual([expect.objectContaining({ applicationId: DISCORD_APP, archivedFor: id, restoreOnly: true })]);
    expect(listed.availableBots).toBe(0);
    const picked = await inject('POST', `/v1/agents/${other}/channels/discord`, { pooled: DISCORD_APP });
    expect(picked.statusCode).toBe(409);
    expect(picked.json().error).toMatch(/only that agent takes it back, when it is restored/);
    expect((await inject('POST', `/v1/agents/${other}/channels/slack`, { pooled: 'U0BOT' })).statusCode).toBe(409);
    expect((await inject('POST', `/v1/agents/${other}/channels/discord`, { pooled: 'first' })).statusCode).toBe(404);
    // Nor by a pasted token of it (review 2 #1), refused before the token is stored: the kept row and its token stay.
    const stored: string[] = [];
    const put = secrets.put.bind(secrets);
    secrets.put = async (ref: string, value: string) => { stored.push(ref); return put(ref, value); };
    for (const [kind, app] of [['discord', DISCORD_APP], ['slack', 'U0BOT']] as const) {
      const pasted = await inject('POST', `/v1/agents/${other}/channels/${kind}`, { token: 'ok-good' });
      expect([pasted.statusCode, pasted.json().error], kind).toEqual([409, KEPT_FOR_RESTORE]);
      expect(store.getChannelForAgent(other, kind), kind).toBeUndefined();
      expect(secrets.map.has(`channel/${other}/${kind}`), kind).toBe(false);
      expect(store.getDiscordBot(app), kind).toMatchObject({ archivedFor: id, secretRef: `${kind}-pool/${app}` });
      expect(secrets.map.get(store.getDiscordBot(app)!.secretRef), kind).toBe('ok-good');
    }
    expect(stored).toEqual([]);
    secrets.put = put;

    // Its own restore wears both again, as for any archive. Held, it is refused until the hold is settled, the bots still kept.
    if (why === 'its other Docker') {
      const refused = await inject('POST', `/v1/agents/${id}/restore`, {});
      expect(refused.statusCode).toBe(409);
      expect(store.getDiscordBot(DISCORD_APP)).toMatchObject({ archivedFor: id });
      store.rawDb().prepare('DELETE FROM agent_holds WHERE agent_id = ?').run(id);
      expect((await inject('GET', '/v1/discord-bots')).json().bots).toEqual([expect.not.objectContaining({ restoreOnly: true })]);
    }
    expect((await inject('POST', `/v1/agents/${id}/restore`, {})).statusCode).toBe(202);
    expect(store.getChannelForAgent(id, 'discord')?.accountId).toBe(DISCORD_APP);
    expect(store.getChannelForAgent(id, 'slack')?.accountId).toBe('U0BOT');
    expect(store.getDiscordBot(DISCORD_APP)).toBeUndefined();
    expect(store.getDiscordBot('U0BOT')).toBeUndefined();
  });

  it("an archive with no copy that may answer keeps its Discord bot for its restore as before: its people told, and another agent may take it by name", async () => {
    const told: string[] = [];
    const { store, add, inject, f } = await setup({ dm: async (_secret, to) => { told.push(to); return true; } });
    onTestFinished(() => f.close());
    const id = add();
    expect((await inject('POST', `/v1/agents/${id}/channels/discord`, { token: 'ok-good' })).statusCode).toBe(202);
    store.bindMemberIdentity(id, OWNER, 'discord', MEMBER);
    expect((await inject('POST', `/v1/agents/${id}/archive`, {})).statusCode).toBeLessThan(300);
    expect(told).toEqual([MEMBER]);
    expect(store.listOperations([id]).find((o) => o.kind === 'archive')?.params).toMatchObject({ othersElsewhere: false });
    expect((await inject('GET', '/v1/discord-bots')).json().bots).toEqual([expect.not.objectContaining({ restoreOnly: true })]);
    const other = add();
    expect((await inject('POST', `/v1/agents/${other}/channels/discord`, { pooled: DISCORD_APP })).statusCode).toBe(202);
  });

  it('a pasted token of a kept bot whose archived agent gets a copy while the token is stored is refused under the lock, the kept row whole (review 2 #1)', async () => {
    const { store, secrets, add, inject } = await setup();
    const id = add();
    expect((await inject('POST', `/v1/agents/${id}/channels/discord`, { token: 'ok-good' })).statusCode).toBe(202);
    expect((await inject('POST', `/v1/agents/${id}/archive`, {})).statusCode).toBeLessThan(300);
    const other = add();
    const find = store.getDiscordBot.bind(store);
    store.getDiscordBot = app => {
      if (store.rawDb().inTransaction) store.setAgentExportedAt(id, '2026-12-01T08:00:00.000Z');
      return find(app);
    };
    const pasted = await inject('POST', `/v1/agents/${other}/channels/discord`, { token: 'ok-good' });
    expect([pasted.statusCode, pasted.json().error]).toEqual([409, KEPT_FOR_RESTORE]);
    expect(store.getChannelForAgent(other, 'discord')).toBeUndefined();
    expect(secrets.map.has(`channel/${other}/discord`)).toBe(false);
    expect(store.getDiscordBot(DISCORD_APP)).toMatchObject({ archivedFor: id, secretRef: `discord-pool/${DISCORD_APP}` });
    expect(secrets.map.get(store.getDiscordBot(DISCORD_APP)!.secretRef)).toBe('ok-good');
  });
});

describe('use-case walk-through: every server it is in (2026-09-27)', () => {
  it('a re-check that finds the bot in new servers says so when the agent answers in every server', async () => {
    const { inject, add, store } = await setup();
    const id = add();
    verifyCalls.length = 0;
    await inject('POST', `/v1/agents/${id}/channels/discord`, { token: 'ok-good' });
    store.bindMemberIdentity(id, OWNER, 'discord', '111111111111111111');
    await inject('PATCH', `/v1/agents/${id}/channels/discord`, { rooms: { mode: 'members' } });
    const r = (await inject('POST', `/v1/agents/${id}/channels/discord/recheck`)).json();
    expect(r.servers.map((g: any) => g.id)).toEqual(['100', '200']);
    expect(r.placesChanged).toBe(true);
    // The same places again: nothing to rebuild for.
    expect((await inject('POST', `/v1/agents/${id}/channels/discord/recheck`)).json().placesChanged).toBe(false);
  });
});


describe('two attaches at once (night review, 2026-09-28)', () => {
  it('one wins, the other is refused, and the winner keeps its token', async () => {
    const { store, secrets, add, inject } = await setup();
    const id = add();
    const [a, b] = await Promise.all([
      inject('POST', `/v1/agents/${id}/channels/discord`, { token: 'ok-good' }),
      inject('POST', `/v1/agents/${id}/channels/discord`, { token: 'ok-good' }),
    ]);
    const codes = [a.statusCode, b.statusCode].sort();
    expect(codes[1]).toBe(409);
    expect(codes[0]).toBeLessThan(300);
    const row = store.getChannelForAgent(id, 'discord')!;
    expect(await secrets.get(row.secretRef)).toBe('ok-good');
  });
});

describe('connecting a chat app to an agent that is not running', () => {
  it('a stopped agent stays stopped and says so; a sleeping one comes up, since nothing wakes it for Discord (HB-0420)', async () => {
    const { store, add, inject } = await setup();
    const stopped = add();
    const r = await inject('POST', `/v1/agents/${stopped}/channels/discord`, { token: 'ok-good' });
    expect(r.statusCode).toBe(202);
    expect(r.json().atNextStart).toBe(true);
    expect(store.getAgent(stopped)!.rebuildOnStart).toBeTruthy();
    expect(store.listOperations([stopped], 1).filter((o) => o.kind === 'rebuild')).toEqual([]);

    const asleep = add();
    store.setHibernated(asleep, new Date().toISOString(), 1);
    const woke = await inject('POST', `/v1/agents/${asleep}/channels/discord`, { token: 'ok-spare' });
    expect(woke.statusCode).toBe(202);
    expect(woke.json().atNextStart).toBeUndefined();
    expect(store.listOperations([asleep], 1).filter((o) => o.kind === 'rebuild').length).toBe(1);
  });
});

describe('a body of the wrong shape (HB-0814)', () => {
  it('parking a bot: a body that is not an object, or a `shared` that is not true or false, is a 400 that names it; nothing is checked or stored', async () => {
    const { store, secrets, inject } = await setup();
    verifyCalls.length = 0;
    for (const body of [['ok-good'], { token: 'ok-good', shared: 'yes' }]) {
      const r = await inject('POST', '/v1/discord-bots', body);
      expect(r.statusCode, JSON.stringify(body)).toBe(400);
      expect(r.json().error).toMatch(/expected/i);
    }
    expect((await inject('POST', '/v1/slack-apps', { token: 'ok-good', shared: 1 })).statusCode).toBe(400);
    expect(verifyCalls).toEqual([]);
    expect(store.listAllDiscordBots('discord')).toEqual([]);
    expect(secrets.map.size).toBe(0);
    // A field that is not text is read as text, as before: the platform is asked, and refuses it.
    expect((await inject('POST', '/v1/discord-bots', { token: 12345 })).json().error).toBe('The platform refused it.');
  });

  it('connecting an app: a body that is not an object is a 400; a field that is not text is missing, as before', async () => {
    const { store, add, inject } = await setup();
    const id = add();
    const r = await inject('POST', `/v1/agents/${id}/channels/slack`, ['ok-good']);
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toMatch(/expected/i);
    expect(store.getChannelForAgent(id, 'slack')).toBeUndefined();
    // The fake connector reads its field as given; a pooled that is not text is not a parked bot's id.
    const n = await inject('POST', `/v1/agents/${id}/channels/slack`, { token: 5, pooled: 7 });
    expect(n.statusCode).toBe(400);
    expect(n.json().error).toBe('The platform refused it.');
  });
});

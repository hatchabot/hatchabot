import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { APP_DEFAULT, testWorld } from './helpers/testWorld.js';
import { TelegramPoolProvisioner } from '../src/channels/telegramPool.js';

/**
 * Who may call each route, written down and held (HB-1686). Who may do what
 * is a line in each handler (`ownedAgent`, `ownsLocalHost`, an owner's id
 * handed to a service), and a route that forgot its line was open to every
 * signed-in account with no test failing: the cases were spread over the
 * features' own tests. Here every route is asked by three callers, an account
 * that owns nothing here, a member of the agent, and the owner (who also
 * owns the machine), and what tells them apart is its kind:
 *
 *   owner          refused to the other account and to a member as if it were
 *                  not there (404); answered to the owner of the agent, or of
 *                  the thing the id names
 *   member         refused to the other account; a member is answered
 *   machine-owner  refused (403) to anyone but the account that owns this machine
 *   account        any signed-in account, about its own things
 *   same-<status>  everyone is answered alike, and SAME says why that is no way in
 *
 * test/fixtures/route-callers.txt has a line a route. A new route fails here
 * until it has its line: read its kind, and if it is not the one meant, the
 * handler is missing its check.
 *
 * Nothing here leaves the machine or reaches the install on it: every way
 * the routes reach out goes through one stub that refuses and notes what was
 * asked, and the agent's gateway is a listener of this test's own (see
 * `gatewayPort`).
 */

const OWNER = 'user-owner', OTHER = 'user-other', MEMBER = 'user-member';
// In every name of the owner's, and nowhere else: an answer that holds it has told its reader something of the owner's.
const MARK = '7f3a';
const AGENT = `agent-${MARK}`;
const OTHER_AGENT = 'agent-other';
/** A Telegram bot the owner keeps spare: their own, not the house's (HB-1744). */
const SPARE_BOT = `spare_${MARK}_bot`;
/** A house bot the owner's agent wears: everyone is shown it, and so no mark in its name; what it says of its wearer is held (HB-1744 review). */
const HOUSE_BOT = 'house_helper_bot';
const FIXTURE = 'test/fixtures/route-callers.txt';
const ENDING = 'DELETE /v1/connections/ending/:id';
const RECOMMENDATION = 'POST /v1/recommendations/:id/dismiss';
const RECOMMENDATION_ID = `spike:${AGENT}`;
const PANEL_STREAM = 'GET /v1/agents/:id/browser/panel/:panel/stream';
const PANEL_INPUT = 'POST /v1/agents/:id/browser/panel/:panel/input';
const PANEL_URL = `https://example.org/${MARK}`;
const PANEL_TEXT = 'made-up input';
const OWNER_SUCCEEDS: Record<string, number> = { [ENDING]: 200, [RECOMMENDATION]: 200, [PANEL_STREAM]: 200, [PANEL_INPUT]: 204 };

type Answer = { status: number; body: string; location: string; contentType: string };

/**
 * The agent's gateway is a listener of this test's own. A port from the
 * store's range (19100 up) is where this machine's real agents listen, and
 * the owner's console requests are sent on to the agent's port: so the port
 * is one the kernel gave this test, and the record points nowhere else.
 */
let gateway: Server | undefined;
const gatewayPort = (): number => {
  const port = (gateway?.address() as AddressInfo | null)?.port;
  if (!port) throw new Error('the made-up gateway is not listening');
  return port;
};

/**
 * The Telegram pool this sweep has always had: no list of bots, so the service
 * that decides who may take a parked bot out or recheck it fails for every
 * caller (SAME's same-500), and those two routes are not told apart. On the
 * test world's own pool with a bot of the owner's parked, the recheck is the
 * owner's alone, but DELETE /v1/pool/:username answers another account 403
 * with the bot's name where a name nobody parked gets 404: HB-1744. It moves
 * this sweep to the world's pool, with a bot of the owner's parked and an
 * `ids` entry for /v1/pool/:username (without them every caller gets the
 * same 404 and the line is untold).
 */

async function world({ withPanel = false, withOtherResources = false } = {}) {
  // Every way out of the machine (Telegram, Discord, Slack, a peer, a search) through the stubbed fetch, which notes it.
  const { store, provider, secrets, f, register } = testWorld({ outside: (input, init) => globalThis.fetch(input, init) });
  // This machine is every account's to place agents on (Store.listHosts), so its name is no secret of the owner's: no mark in it.
  store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
  store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: `AI-${MARK}`, vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' });
  store.insertAgent({
    id: AGENT, ownerId: OWNER, name: `Kitchen-${MARK}`, slug: `kitchen-${MARK}`, state: 'PROVISIONING',
    aiProfileId: 'p1', hostId: 'h1', persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now',
  });
  store.insertMembership({ id: 'm-owner', agentId: AGENT, userId: OWNER, role: 'owner', status: 'active' });
  store.insertMembership({ id: 'm-member', agentId: AGENT, userId: MEMBER, role: 'user', status: 'active', webChat: true, displayName: 'A member' });
  const { runtimeRef } = await provider.provision({
    agentId: AGENT, slug: `kitchen-${MARK}`,
    workspace: { files: {}, configPatch: { agentId: `kitchen-${MARK}`, authMode: 'api-key' } }, env: {},
  } as any);
  store.setAgentRuntimeRef(AGENT, runtimeRef);
  store.setAgentState(AGENT, 'RUNNING');
  // One of each thing an id can name, the owner's: a route by that id then answers its owner, and is seen to refuse anyone else.
  const at = new Date().toISOString();
  const move = 'move-account-sweep';
  const lease = store.moveReceipts.insertMoveReceipt({ id: move, ownerId: OWNER, bootId: 'fixture-boot' });
  if (lease === 'closed') throw new Error('Expected a fresh move');
  store.moveReceipts.finishMoveLease(lease, null, false, 'failed');
  store.upsertAgentClass({ id: 'class-1', ownerId: OWNER, name: `Class-${MARK}` });
  const todo = store.addAgentTodo(OWNER, `Todo-${MARK}`).id;
  const cli = store.createCliToken(OWNER, `cli-${MARK}`).id;
  store.insertConnection({ id: 'conn-1', ownerId: OWNER, kind: 'google', email: `owner-${MARK}@example.com`, services: [], secretRef: 'conn/1' });
  const endingRef = 'conn/retired';
  store.recordConnectionCleanup({ secretRef: endingRef, ownerId: OWNER, kind: 'google', email: `retired-${MARK}@example.com`, clientId: null });
  store.giveUpConnectionCleanup(endingRef, 'Google did not confirm removal', at);
  store.addUsageAlert({ agentId: AGENT, ownerId: OWNER, at, tokens: 90e6, usual: 20e6, told: true });
  if (withOtherResources) {
    store.insertAIProfile({ id: 'p-other', ownerId: OTHER, name: 'Other AI', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/other', createdAt: 'now' });
    store.insertAgent({
      id: OTHER_AGENT, ownerId: OTHER, name: 'Study', slug: 'study', state: 'STOPPED',
      aiProfileId: 'p-other', hostId: 'h1', persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now',
    });
    store.insertMembership({ id: 'm-other', agentId: OTHER_AGENT, userId: OTHER, role: 'owner', status: 'active' });
    store.recordConnectionCleanup({ secretRef: 'conn/retired-other', ownerId: OTHER, kind: 'google', email: 'retired-other@example.com', clientId: null });
    store.giveUpConnectionCleanup('conn/retired-other', 'Google did not confirm removal', at);
    store.addUsageAlert({ agentId: OTHER_AGENT, ownerId: OTHER, at, tokens: 80e6, usual: 20e6, told: true });
  }
  store.insertPeer({ id: 'peer-1', ownerId: OWNER, name: `Peer-${MARK}`, url: 'https://peer.example.com', secretRef: 'peer/1', createdAt: at });
  store.addProblemReport({ id: 'report-1', ownerId: OWNER, createdAt: at, by: 'person', title: `Report-${MARK}`, body: 'made up' });
  store.insertOperation({ id: 'op-1', agentId: AGENT, kind: 'rebuild', requestedBy: OWNER, requestedAt: at, params: {}, status: 'failed', outcome: `failed-${MARK}`, bootId: 'boot', updatedAt: at, finishedAt: at });
  store.insertShare({ id: 'share-1', fromOwner: 'user-sender', toEmail: 'owner@example.com', toOwner: OWNER, agentName: `Sent-${MARK}`, blob: Buffer.from('made up'), createdAt: at });
  store.insertSnapshot({ id: 'snap-1', agentId: AGENT, label: `Snap-${MARK}`, reason: 'manual', files: {}, createdAt: at });
  store.insertInvite({ id: 'invite-1', agentId: AGENT, code: 'CODE1', role: 'user', createdBy: OWNER, createdAt: at, expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
  // The agent's Telegram bot and its gateway; a change the Hatchabot agent proposed; a Discord bot and a Slack app kept spare.
  store.insertChannel({ id: 'channel-1', agentId: AGENT, kind: 'telegram', accountId: `kitchen_${MARK}_bot`, secretRef: 'tg/1', deepLink: `https://t.me/kitchen_${MARK}_bot`, createdAt: at });
  await secrets.put('tg/1', 'a-made-up-bot-token');
  store.rawDb().prepare(`UPDATE agents SET gateway_port = ?, gateway_token = ? WHERE id = ?`).run(gatewayPort(), 'a-made-up-gateway-token', AGENT);
  store.mgmtCards.putMgmtProposal({ id: 'proposal-1', ownerId: OWNER, status: 'pending', createdAtMs: Date.now(), expiresAtMs: Date.now() + 3_600_000 });
  for (const kind of ['discord', 'slack'] as const) {
    store.upsertDiscordBot({ applicationId: `${kind}-1`, botName: `${kind}-${MARK}`, secretRef: `${kind}/1`, ownerId: OWNER, servers: [], warnings: [], addedAt: at, kind });
    await secrets.put(`${kind}/1`, 'a-made-up-bot-token');
    // A house bot and a house app kept for the owner's agent, as its archive leaves them: listed to everyone, so no mark
    // in their ids; the agent they are kept for, the Discord bot's name (its lease named it for that agent) and the
    // server (Slack: channel) its wearer put it in, by name, are the owner's (HB-1749, HB-1747 review 1). A Slack app
    // keeps its own name.
    store.upsertDiscordBot({
      applicationId: `${kind}-house`, botName: kind === 'discord' ? `Kitchen-${MARK}` : 'house-app', secretRef: `${kind}/house`,
      ownerId: null, servers: [{ id: `${kind}-house-room`, name: `Room-${MARK}` }], warnings: [], addedAt: at, archivedFor: AGENT, kind,
    });
    await secrets.put(`${kind}/house`, 'a-made-up-bot-token');
    // The owner's agent wears a bot of each app too: the pools' "in use" lists it to its owner and the machine owner only.
    store.insertChannel({
      id: `channel-${kind}`, agentId: AGENT, kind, accountId: `${kind}-kitchen-${MARK}`, secretRef: `${kind}/kitchen`, deepLink: `https://example.org/${kind}`, createdAt: at,
      settings: { botName: `Kitchen-${MARK}`, servers: [{ id: `${kind}-kitchen-room`, name: `Room-${MARK}` }] },
    });
    await secrets.put(`${kind}/kitchen`, 'a-made-up-bot-token');
  }
  // Telegram's pool is the real one, over this world's database, with a bot of the owner's parked in it: a route by a
  // bot's name is then asked about one that is there, and is seen to answer another account as for a name nobody parked.
  const pool = new TelegramPoolProvisioner(store.rawDb(), secrets);
  await pool.addToPool(SPARE_BOT, 'a-made-up-bot-token', OWNER);
  await pool.addToPool(HOUSE_BOT, 'a-made-up-bot-token');
  store.rawDb().prepare(`UPDATE telegram_pool SET leased_to = ?, leased_at = ? WHERE username = ?`).run(AGENT, at, HOUSE_BOT);
  const found = new Set<string>();
  f.addHook('onRoute', (r) => { for (const m of [r.method].flat()) if (m !== 'HEAD' && m !== 'OPTIONS') found.add(`${m} ${r.url}`); });
  // npm's list is asked with the app's own lookup, as on an install, so ASKS_OUTSIDE watches what that sends:
  // it reads the global fetch, which this describe stubs. The others keep `outside`: a peer's own default
  // (pinnedPeerFetch) would look the made-up peer's name up in DNS, past the stub.
  await register({ channel: { pool, release: async () => {} } as never, openclawDistTags: APP_DEFAULT });
  const ownerHeaders = { 'x-hatchabot-owner': OWNER };
  const connections = await f.inject({ method: 'GET', url: '/v1/connections', headers: ownerHeaders });
  const { ending } = connections.json<{ ending: Array<{ id: string }> }>();
  expect(ending).toHaveLength(1);
  let panelId: string | undefined;
  if (withPanel) {
    store.setAgentBrowser(AGENT, true);
    provider.browsers.set(AGENT, true);
    // Open through the route, backed by MockProvider's in-memory relay. Queue
    // one browser event so the stream has data to return as soon as it opens.
    const opened = await f.inject({ method: 'POST', url: `/v1/agents/${AGENT}/browser/panel`, headers: ownerHeaders, payload: { w: 1000, h: 700 } });
    expect(opened.statusCode, opened.body).toBe(201);
    panelId = opened.json<{ panel: string }>().panel;
  }
  const relay = provider.panelRelays[0];
  relay?.emit({ method: 'Page.frameNavigated', params: { frame: { id: 'main', url: PANEL_URL } } });
  // The route's own words for the id, then what stands in them: the longest first.
  const ids: Array<[string, string]> = [
    ['/v1/agents/:id/snapshots/:snapId', `/v1/agents/${AGENT}/snapshots/snap-1`],
    ['/v1/agents/:id/invites/:code', `/v1/agents/${AGENT}/invites/CODE1`],
    ['/v1/proposals/:id/:verb', '/v1/proposals/proposal-1/cancel'], ['/v1/proposals/:id', '/v1/proposals/proposal-1'],
    ['/v1/discord-bots/:id', '/v1/discord-bots/discord-1'], ['/v1/slack-apps/:id', '/v1/slack-apps/slack-1'], ['/v1/pool/:username', `/v1/pool/${SPARE_BOT}`],
    ['/v1/agents/:id', `/v1/agents/${AGENT}`], ['/v1/ai-profiles/:id', '/v1/ai-profiles/p1'], ['/v1/hosts/:id', '/v1/hosts/h1'],
    ['/v1/agent-classes/:id', '/v1/agent-classes/class-1'], ['/v1/agent-todos/:id', `/v1/agent-todos/${todo}`], ['/v1/cli-tokens/:id', `/v1/cli-tokens/${cli}`],
    ['/v1/connections/ending/:id', `/v1/connections/ending/${ending[0]!.id}`],
    ['/v1/recommendations/:id', `/v1/recommendations/${encodeURIComponent(RECOMMENDATION_ID)}`],
    ['/v1/connections/:id', '/v1/connections/conn-1'], ['/v1/peers/:id', '/v1/peers/peer-1'], ['/v1/problem-reports/:id', '/v1/problem-reports/report-1'],
    ['/v1/moves/:id', '/v1/moves/' + move], ['/v1/operations/:id', '/v1/operations/op-1'], ['/v1/inbox/:id', '/v1/inbox/share-1'],
  ];
  if (panelId) ids.unshift(['/v1/agents/:id/browser/panel/:panel', `/v1/agents/${AGENT}/browser/panel/${panelId}`]);
  const recommendationState = (ownerId: string) => ({
    dismissals: [...store.recommendationDismissals(ownerId)],
    usageAlerts: store.usageAlertsSince(at, { ownerId }),
  });
  const relayState = () => provider.panelRelays.map(({ closed, sent }) => ({ closed, sent: [...sent] }));
  const routeState = () => ({
    ending: { owner: store.connectionCleanupsOf(OWNER), other: store.connectionCleanupsOf(OTHER) },
    recommendations: { owner: recommendationState(OWNER), other: recommendationState(OTHER) },
    panels: relayState(),
  });
  /** What the owner has, by its ids: unchanged by anything another account or a member asks. */
  const things = () => JSON.stringify({
    move: store.moveReceipts.getMoveReceipt(move), classes: store.listAgentClasses(OWNER).map((c) => c.id), todos: store.listAgentTodos(OWNER).map((t) => t.id), tokens: store.listCliTokens(OWNER).map((t) => t.id),
    connections: store.listConnections(OWNER).map((c) => c.id), peers: store.listPeers(OWNER).map((x) => x.id), reports: store.listProblemReports(OWNER).map((r) => [r.id, r.title, r.sentAt]),
    operation: store.getOperation('op-1'), share: !!store.getShareFor('share-1', OWNER), snapshots: store.listSnapshots(AGENT).map((x) => x.id),
    invite: store.getInviteByCode('CODE1'), channel: store.getChannelForAgent(AGENT)?.accountId, proposal: store.getMgmtProposal('proposal-1')?.status,
    bots: [store.listDiscordBots(OWNER, 'discord').map((b) => b.applicationId), store.listDiscordBots(OWNER, 'slack').map((b) => b.applicationId)], pool: pool.list(),
    ending: store.connectionCleanupsOf(OWNER), ...recommendationState(OWNER), panels: relayState(),
  });
  const ask = async (line: string, as: string, agentId = AGENT): Promise<Answer> => {
    const [method, route] = line.split(' ') as [any, string];
    // The owner's own agent, source, machine, member and things by their ids; any other id is one nobody has ("x").
    const [from, to] = ids.find(([f]) => route.includes(f)) ?? ['', ''];
    const url = route.replace(from, to).replace(`/v1/agents/${AGENT}/`, `/v1/agents/${agentId}/`)
      .replace(':userId', MEMBER).replace(/:([A-Za-z]+)/g, 'x').replace(/\*$/, 'x');
    const sends = method !== 'GET' && method !== 'DELETE';
    const payload = line === PANEL_INPUT ? JSON.stringify({ ops: [{ k: 'text', text: PANEL_TEXT }] }) : '{}';
    const res = await f.inject({ method, url, headers: { 'x-hatchabot-owner': as, ...(route === '/v1/moves/:id' ? { 'x-hatchabot-move-owner': as } : {}), ...(sends ? { 'content-type': 'application/json' } : {}) }, ...(sends ? { payload } : {}), payloadAsStream: true });
    const stream = res.stream();
    const contentType = String(res.headers['content-type'] ?? '');
    const isEventStream = contentType.startsWith('text/event-stream');
    let body = '';
    // Read the queued browser event and use the status for other live streams.
    if (isEventStream && line !== PANEL_STREAM) stream.destroy();
    else for await (const chunk of stream) {
      body += String(chunk);
      if (isEventStream) break;
    }
    return { status: res.statusCode, body, location: String(res.headers.location ?? ''), contentType };
  };
  return { store, provider, routes: [...found].sort(), ask, things, relay, routeState };
}

const refusal = (a: Answer) => a.status === 404 || a.status === 403;
const alike = (a: Answer, b: Answer) => a.status === b.status && (a.body === b.body || !refusal(a));

/** What tells the three callers apart on one route (the file's opening lists the kinds). */
function kindOf(line: string, other: Answer, member: Answer, owner: Answer): string {
  const byId = line.includes(':');
  if (alike(other, owner)) return !byId ? 'account' : refusal(other) ? 'untold' : `same-${other.status}`;
  if (other.status === 403) return 'machine-owner';
  if (!byId) return 'account';
  if (other.status === 404) return alike(member, other) ? 'owner' : 'member';
  return `differs-${other.status}-${owner.status}`;
}

/** Where a member is shown the agent itself: its name and what was said in it are the owner's to show them. */
const MEMBER_SEES_AGENT = ['GET /v1/agents/:id', 'GET /v1/agents/:id/chat', 'POST /v1/agents/:id/chat', 'POST /v1/agents/:id/seen'];
/**
 * With web chat on, a member is a guest of the agent's console (ConsoleAccess.admitGuest): told their
 * role, given the guest's script, and let through the proxy to what a guest may reach. What that is, and
 * that a member without web chat is refused, is held by test/consoleGuests.test.ts and test/guestAdmission.test.ts.
 */
const MEMBER_IS_GUEST = ['GET /v1/agents/:id/console/access', 'GET /v1/agents/:id/console-ui/__hatchabot/guest-view.js',
  ...['DELETE', 'GET', 'PATCH', 'POST', 'PUT', 'QUERY', 'TRACE'].flatMap((m) => [`${m} /v1/agents/:id/ui/*`, `${m} /v1/agents/:id/console-ui/*`])];
/** What a route asks outside this machine for any account that calls it: a public list, and nothing of anyone's goes with the question. */
const ASKS_OUTSIDE: Record<string, string[]> = {
  'GET /v1/runtime': ['https://registry.npmjs.org/-/package/openclaw/dist-tags'], // which OpenClaw is the newest
};

/** Why a route by an id that answers everyone alike is no way in. A new line here is a decision. */
const SAME: Record<string, string> = {
  'same-302': "the console's address without its last slash: sent on to the one with it, before anything is read",
  'same-401': "an agent's call to another, by its own token: no account's sign-in counts here",
  'same-204': '"closed" is the answer whether or not there was a panel: for an agent that is not the caller\'s, none is looked for',
  'same-200': 'an invitation is its code, and a move\'s state is read for the caller alone ("unknown" for one that is not theirs)',
};

describe('who may call each route (HB-1686)', () => {
  // Nothing here leaves the machine: a route that would ask Telegram, Discord or Slack is told there is no network.
  const asked: string[] = [];
  beforeAll(async () => {
    vi.stubGlobal('fetch', async (input: unknown) => { asked.push(String(input instanceof Request ? input.url : input).replace(/\/bot[^/]+\//, '/bot…/')); throw new Error('no network in this test'); });
    gateway = createServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/plain', connection: 'close' }); res.end('a made-up gateway'); });
    await new Promise<void>((done) => gateway!.listen(0, '127.0.0.1', done));
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    gateway?.closeAllConnections();
    await new Promise((done) => gateway!.close(done));
  });

  it('is written down, a line a route, and the app is held to it: three callers asked, nothing of the owner\'s told or changed', async ({ onTestFinished }) => {
    const shared = await world({ withPanel: true });
    onTestFinished(() => shared.relay?.end());
    const before = JSON.stringify(shared.store.getAgent(AGENT));
    const had = shared.things();
    const now: string[] = [];
    for (const line of shared.routes) {
      const ofAgent = line.split(' ')[1]!.startsWith('/v1/agents/:id');
      const success = OWNER_SUCCEEDS[line];
      const withPanel = line === PANEL_STREAM || line === PANEL_INPUT;
      // Keep each of these four targets in one world for every caller. The
      // owner's success comes last so it also proves the target survived.
      const targetWorld = success === undefined ? undefined : await world({ withPanel, withOtherResources: true });
      if (targetWorld?.relay) onTestFinished(() => targetWorld.relay?.end());
      const callersWorld = targetWorld ?? shared;
      if (line === RECOMMENDATION) {
        const listed = await callersWorld.ask('GET /v1/recommendations', OTHER);
        expect(listed.status, listed.body).toBe(200);
        expect(JSON.parse(listed.body).items).toContainEqual(expect.objectContaining({ id: `spike:${OTHER_AGENT}` }));
      }
      const state = targetWorld?.routeState();
      if (line === ENDING) expect(state?.ending.other).toEqual([expect.objectContaining({ givenUpAt: expect.any(String) })]);
      const ran = callersWorld.provider.execLog.length;
      const out = asked.length;
      const other = await callersWorld.ask(line, OTHER);
      expect(callersWorld.provider.execLog.length, `${line} ran something in the agent for another account`).toBe(ran);
      if (state) {
        expect(other.status, `${line} must refuse another account`).toBe(404);
        expect(callersWorld.routeState(), `${line} changed state for another account`).toEqual(state);
      }
      if (line.endsWith(' /v1/moves/:id')) {
        expect(JSON.parse(other.body).state).toBe('unknown');
        expect(callersWorld.store.moveReceipts.getMoveReceipt('move-account-sweep')).toMatchObject({ closed: 0, ownerId: OWNER });
      }
      const member = ofAgent || targetWorld ? await callersWorld.ask(line, MEMBER) : other;
      if (state) {
        expect(member.status, `${line} must refuse a member`).toBe(404);
        expect(callersWorld.routeState(), `${line} changed state for a member`).toEqual(state);
        if (withPanel) {
          const mismatched = await callersWorld.ask(line, OTHER, OTHER_AGENT);
          expect(mismatched.status, `${line} paired the other account's agent with the owner's panel`).toBe(404);
          expect(callersWorld.routeState(), `${line} touched the relay for a mismatched agent`).toEqual(state);
        }
      }
      // Telegram, Discord, Slack, a peer: none is asked anything on the say-so of someone who is not the owner.
      expect(asked.slice(out), `${line} asked an outside service for another account or a member`).toEqual(ASKS_OUTSIDE[line] ?? []);
      const ranAfterOtherCallers = callersWorld.provider.execLog.length;
      // Outside the four route-specific worlds, give the owner a fresh world
      // so their changes cannot reach the next question.
      const ownerWorld = targetWorld ?? await world();
      let owner: Answer;
      try {
        owner = await ownerWorld.ask(line, OWNER);
        if (line.endsWith(' /v1/moves/:id')) {
          expect(JSON.parse(owner.body)).toMatchObject({ state: 'failed', closedForMs: expect.any(Number) });
        }
        if (success !== undefined) expect(owner.status, `${line}: ${owner.body}`).toBe(success);
        if (state && line === ENDING) {
          expect(ownerWorld.routeState()).toEqual({ ...state, ending: { ...state.ending, owner: [] } });
        }
        if (state && line === RECOMMENDATION) {
          const fingerprint = state.recommendations.owner.usageAlerts[0]!.at;
          expect(ownerWorld.routeState()).toEqual({
            ...state,
            recommendations: { ...state.recommendations, owner: { dismissals: [[RECOMMENDATION_ID, fingerprint]], usageAlerts: [] } },
          });
        }
        if (line === PANEL_STREAM) {
          expect(owner.contentType).toMatch(/^text\/event-stream/);
          expect(owner.body).toContain(PANEL_URL);
        }
        if (line === PANEL_INPUT) expect(ownerWorld.relay?.sent.at(-1)).toMatchObject({ method: 'Input.insertText', params: { text: PANEL_TEXT } });
      } finally {
        ownerWorld.relay?.end();
      }
      const kind = kindOf(line, other, member, owner);
      now.push(`${kind} ${line}`);
      // A member's question runs something in the agent only where members are answered (their own chat, the console's door).
      if (kind !== 'member') expect(ranAfterOtherCallers, `${line} ran something in the agent for a member`).toBe(ran);
      // Whatever the kind, the account that owns nothing here is told nothing of the owner's; a member only the agent itself, where it is shown to them.
      for (const [who, a] of [['another account', other], ...(MEMBER_SEES_AGENT.includes(line) ? [] : [['a member', member]])] as Array<[string, Answer]>) {
        expect(a.body.includes(MARK), `${line} names something of the owner's to ${who}`).toBe(false);
        expect(a.location.replace(AGENT, '').includes(MARK), `${line} sends ${who} on to something of the owner's`).toBe(false);
      }
    }
    expect(now.length).toBeGreaterThan(330); // the whole API, not a stub

    const pinned = readFileSync(resolve(import.meta.dirname, '..', FIXTURE), 'utf8').split('\n').filter((l) => l && !l.startsWith('#'));
    expect({
      [`add to ${FIXTURE}, once its kind is the one meant for it`]: now.filter((l) => !pinned.includes(l)),
      [`take out of ${FIXTURE}: the route is gone, or its kind is another now`]: pinned.filter((l) => !now.includes(l)),
    }).toEqual({
      [`add to ${FIXTURE}, once its kind is the one meant for it`]: [],
      [`take out of ${FIXTURE}: the route is gone, or its kind is another now`]: [],
    });
    expect(pinned, 'in order, one line a route').toEqual([...now].sort());

    // Every kind is one the opening names, and each "alike for everyone" has its reason.
    const kinds = new Set(now.map((l) => l.split(' ')[0]!));
    for (const k of kinds) expect(['owner', 'member', 'machine-owner', 'account', ...Object.keys(SAME)], k).toContain(k);

    // Nothing the other account or the member asked changed the agent's record, or took anyone out of it.
    expect(JSON.stringify(shared.store.getAgent(AGENT))).toBe(before);
    expect(shared.things(), 'what the owner has, after everything the other two asked').toBe(had);
    expect(shared.store.getMembership(AGENT, MEMBER)?.status).toBe('active');
    expect(shared.store.listAgents(OTHER)).toEqual([]);
    expect(shared.store.listAIProfiles(OWNER).map((p) => p.id)).toEqual(['p1']);
    expect(shared.store.listHosts(OWNER).map((h) => h.id)).toEqual(['h1']);
  }, 300_000);

  it('the table says what it should of the routes that matter most and leaves none untold', () => {
    const pinned = readFileSync(resolve(import.meta.dirname, '..', FIXTURE), 'utf8').split('\n').filter((l) => l && !l.startsWith('#'));
    const kind = (line: string) => pinned.find((l) => l.endsWith(` ${line}`))?.split(' ')[0];
    // The agent's life, files, people and secrets: its owner's alone.
    for (const line of ['DELETE /v1/agents/:id', 'PATCH /v1/agents/:id', 'POST /v1/agents/:id/rebuild', 'PUT /v1/agents/:id/files/:name', 'GET /v1/agents/:id/export',
      'POST /v1/agents/:id/invites', 'DELETE /v1/agents/:id/members/:userId', 'POST /v1/agents/:id/env', 'POST /v1/agents/:id/send', 'POST /v1/agents/:id/push-definition',
      'GET /v1/ai-profiles/:id/credential', 'DELETE /v1/ai-profiles/:id']) expect(kind(line), line).toBe('owner');
    // A member sees the agent and chats with it; with web chat on, they are a guest of its console; and nothing else of it.
    expect(pinned.filter((l) => l.startsWith('member ')).map((l) => l.slice('member '.length)).sort()).toEqual([...MEMBER_SEES_AGENT, ...MEMBER_IS_GUEST].sort());
    // The machine: its owner's alone.
    for (const line of ['POST /v1/hosts', 'DELETE /v1/hosts/:id', 'POST /v1/hosts/:id/drain', 'DELETE /v1/images/:name', 'DELETE /v1/backups/:date',
      'GET /v1/bots/:username/token', 'DELETE /v1/runtime/images/:tag']) expect(kind(line), line).toBe('machine-owner');
    // An agent's bot, its gateway and what is kept beside it; and each thing an id names: its owner's alone.
    for (const line of ['GET /v1/agents/:id/bot-token', 'GET /v1/agents/:id/gateway', 'GET /v1/agents/:id/snapshots/:snapId', 'DELETE /v1/cli-tokens/:id', 'DELETE /v1/connections/:id',
      'DELETE /v1/peers/:id', 'GET /v1/problem-reports/:id', 'GET /v1/operations/:id', 'POST /v1/inbox/:id/accept', 'POST /v1/proposals/:id/:verb', 'DELETE /v1/discord-bots/:id',
      'DELETE /v1/pool/:username', 'POST /v1/pool/:username/recheck',
      ...Object.keys(OWNER_SUCCEEDS)]) expect(kind(line), line).toBe('owner');
    expect(pinned.filter((l) => l.startsWith('untold '))).toEqual([]);
  });
});

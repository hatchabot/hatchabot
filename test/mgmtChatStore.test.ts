import Database from 'better-sqlite3';
import Fastify from 'fastify';
import { afterEach, expect, expectTypeOf, it } from 'vitest';
import { createOpsDoorHandlers, registerMgmtChat, type MgmtChatDeps, type MgmtChatStore, type OpsDoorDeps, type OpsDoorStore } from '../src/api/ops/mgmtChat.js';
import type { PendingConfirm } from '../src/mgmt/pendingStore.js';
import { createMgmtCards } from '../src/orchestrator/ops/mgmtCards.js';
import { noteToolsListed } from '../src/orchestrator/ops/opsToolsRefresh.js';
import { createRecommended, type RecommendedStore } from '../src/orchestrator/usage/recommended.js';
import { buildRecommendations, inRecommended, type InRecommendedStore, type RecommendationsStore } from '../src/orchestrator/usage/recommendations.js';
import { grantVoiceNetwork, voiceNetworkHosts, voiceNetworkReady, type VoiceNetworkStore } from '../src/orchestrator/voice/voiceNetwork.js';
import { Store } from '../src/store/store.js';
import { as, MemSecrets } from './support/world.js';

/**
 * What the cards routes and the management agents' door take of the store
 * (src/api/ops/mgmtChat.ts, HB-1762): only what they use, never the whole
 * Store. The routes read a card, an owner's cards, and what Recommended and
 * whether a card can show there read (buildRecommendations, inRecommended);
 * the door reads the live manager a key belongs to, its AI source and chat
 * apps, the hosts its Talk grant admits (voiceNetworkHosts), the note of its
 * tools list and the doormen's keys. Each list is written out here, not taken
 * from the source; each member is Store's own, with its signature. At run
 * time too: the routes and the door run over a store that answers only those
 * members and records any other one reached (a build of Recommended that
 * fails is caught by the list, so a throw alone would not show). Made-up
 * data only.
 */
const OWNER = 'owner-household';

/** What Recommended reads of Store, through every check it is built from. */
const RECOMMENDATION_READS = [
  'listAgents', 'getAIProfile', 'modelProfiles', 'listTokenIncidents', 'getBudget', 'getBudgetPause', 'getSpendAlert',
  'usageAlertsSince', 'getModelChange', 'listModelChanges', 'tokenHealths', 'listMgmtProposals', 'recommendationDismissals',
  'pruneRecommendationDismissals', 'costBetween',
  // budgetView
  'getAgent', 'openBudgetPauses',
  // machineMostly: the account of the agent with most of the machine's month (HB-2025)
  'localAccount', 'emailForOwner',
  // summarizeSourceUsage
  'listAllActiveAgents', 'listAIProfiles', 'usageCursor', 'practiceUsageFor', 'modelCallHoursFor', 'modelCallSlotsFor',
  'tokenIncreases', 'tokenIncreasesByAgent', 'limitHitsFor', 'firstTokenSampleAt',
  // buildScorecard, assessModelChange and buildTokenHealth (runningModelOf: a deleted source's record too)
  'formerAIProfile', 'listAgentClasses', 'modelCallHoursForAgents', 'loopMarks', 'consultEvents', 'listTokenActions',
  'getContextCap', 'lastMainCompactions',
  // costsFor
  'listVisibleAgents', 'accessRole', 'webChatAllowed',
] as const;
type RecommendationReads = typeof RECOMMENDATION_READS[number];

/** What the cards routes read: a card, and what Recommended and a card's place in it read. */
const ROUTE_READS = [...RECOMMENDATION_READS, 'getMgmtProposal'] as const;
type RouteReads = typeof ROUTE_READS[number];

/** What the hosts a Talk grant admits read and write: the manager fresh, its machine and sources, the grant. */
const VOICE_READS = ['getAgent', 'getHost', 'getAIProfile', 'getVoiceNetworkGrant', 'setVoiceNetworkGrant'] as const;
type VoiceReads = typeof VOICE_READS[number];

/** What the door reads and writes: the manager a key belongs to, its source and chat apps, the doormen's keys, the note of its tools list (its hold written, never read), and the Talk grant's. */
const DOOR_READS = ['opsAgentForToken', 'getAIProfile', 'getChannelForAgent', 'listDoormanKeys', 'setAgentHold', ...VOICE_READS] as const;
type DoorReads = typeof DOOR_READS[number];

/** A store type as one flat object, so an intersection of Picks compares by its members. */
type Flat<T> = { [K in keyof T]: T[K] };

it('the cards routes take a card, an owner\'s cards and what Recommended reads; the door the manager, what its jail admits and the doormen\'s keys: no other member of Store', () => {
  expectTypeOf<MgmtChatDeps['store']>().toEqualTypeOf<MgmtChatStore>();
  expectTypeOf<keyof MgmtChatStore>().toEqualTypeOf<RouteReads>();
  expectTypeOf<Flat<MgmtChatStore>>().toEqualTypeOf<Pick<Store, RouteReads>>();
  expectTypeOf<Parameters<typeof registerMgmtChat>[1]>().toEqualTypeOf<MgmtChatDeps>();
  expectTypeOf<OpsDoorDeps['store']>().toEqualTypeOf<OpsDoorStore>();
  expectTypeOf<keyof OpsDoorStore>().toEqualTypeOf<DoorReads>();
  expectTypeOf<Flat<OpsDoorStore>>().toEqualTypeOf<Pick<Store, DoorReads>>();
  expectTypeOf<Parameters<typeof createOpsDoorHandlers>[1]>().toEqualTypeOf<OpsDoorDeps>();
  // The note of its tools list writes its hold and reads none.
  expectTypeOf<Parameters<typeof noteToolsListed>[0]>().toEqualTypeOf<Pick<Store, 'setAgentHold'>>();
});

it('Recommended, whether a card can show there and the hosts a Talk grant admits each take a named part of the store, and the Recommended service only those and a Not now\'s two writes', () => {
  expectTypeOf<Parameters<typeof buildRecommendations>[0]>().toEqualTypeOf<RecommendationsStore>();
  expectTypeOf<keyof RecommendationsStore>().toEqualTypeOf<RecommendationReads>();
  expectTypeOf<Flat<RecommendationsStore>>().toEqualTypeOf<Pick<Store, RecommendationReads>>();
  expectTypeOf<Parameters<typeof inRecommended>[0]>().toEqualTypeOf<InRecommendedStore>();
  expectTypeOf<InRecommendedStore>().toEqualTypeOf<Pick<Store, 'getAgent'>>();
  for (const f of [voiceNetworkHosts, voiceNetworkReady]) expectTypeOf<Parameters<typeof f>[0]>().toEqualTypeOf<VoiceNetworkStore>();
  expectTypeOf<keyof VoiceNetworkStore>().toEqualTypeOf<VoiceReads>();
  expectTypeOf<Flat<VoiceNetworkStore>>().toEqualTypeOf<Pick<Store, VoiceReads>>();
  expectTypeOf<keyof Parameters<typeof grantVoiceNetwork>[0]>().toEqualTypeOf<Exclude<VoiceReads, 'getVoiceNetworkGrant'>>();
  expectTypeOf<Parameters<typeof createRecommended>[0]['store']>().toEqualTypeOf<RecommendedStore>();
  expectTypeOf<keyof RecommendedStore>().toEqualTypeOf<RecommendationReads | 'dismissRecommendation' | 'dismissUsageAlerts'>();
});

const databases: Database.Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) if (db.open) db.close(); });

/** The household's machine, AI source, a running agent and its management agent. */
function household() {
  const db = new Database(':memory:'); databases.push(db);
  const store = new Store(db);
  store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'This machine', settings: {}, createdAt: 'now' });
  store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'Anthropic API (household)', vendor: 'anthropic', kind: 'api_key', model: 'claude-sonnet-5', secretRef: 'ai/p1', createdAt: 'now' });
  for (const [id, name, ops] of [['a1', 'Kitchen', false], ['m1', 'Hatchabot', true]] as const) {
    store.insertAgent({ id, ownerId: OWNER, name, slug: id, state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1', runtimeRef: `mock://${id}`, ops, persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now' });
  }
  return store;
}

/** `store` answering only `keys`: any other member reached is recorded (and refused). */
function only<T>(store: Store, keys: readonly string[]): { store: T; reached: string[] } {
  const allowed = new Set(keys);
  const reached: string[] = [];
  const proxy = new Proxy(store, {
    get(target, prop) {
      if (typeof prop === 'string' && !allowed.has(prop)) {
        reached.push(prop);
        throw new Error(`reached Store.${prop}`);
      }
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
  return { store: proxy as unknown as T, reached };
}

/** A cost card the management agent filed: shown under Usage → Recommended, so the list builds Recommended. */
const compactCard = (now: number): PendingConfirm => ({
  id: 'c_compact', ownerId: OWNER, chatId: 0, fromUserId: 0, messageId: 0, tool: 'compact_agent',
  resolved: { agentId: 'a1', agentName: 'Kitchen', rest: { call: { method: 'POST', path: '/v1/agents/a1/compact', body: {} }, card: 'Compact Kitchen' } },
  summary: 'Compact Kitchen\nIts conversation is large.', createdAtMs: now - 60_000, expiresAtMs: now + 3600_000, status: 'pending', source: 'agent',
});

it('the cards routes run over a store that answers only what they take: the list builds Recommended and places the cost card there, and a cancel reads the card', async () => {
  const store = household();
  store.mgmtCards.putMgmtProposal(compactCard(Date.now()));
  const narrow = only<MgmtChatStore>(store, ROUTE_READS);
  const f = Fastify();
  try {
    registerMgmtChat(f, { store: narrow.store, cards: createMgmtCards({ store }) });
    const list = await f.inject({ method: 'GET', url: '/v1/proposals', headers: as(OWNER) });
    expect(list.statusCode).toBe(200);
    expect(list.json().pending).toEqual([expect.objectContaining({ confirmId: 'c_compact', recommended: true })]);
    const cancel = await f.inject({ method: 'POST', url: '/v1/proposals/c_compact/cancel', headers: as(OWNER), payload: {} });
    expect(cancel.statusCode).toBe(200);
    expect(store.getMgmtProposal<PendingConfirm>('c_compact')).toMatchObject({ status: 'cancelled' });
  } finally { await f.close(); }
  expect(narrow.reached).toEqual([]);
});

it('the door runs over a store that answers only what it takes: a key\'s manager, the hosts its jail admits with a Talk grant, its tools list and a doorman\'s key', async () => {
  const store = household();
  store.setOpsToken('m1', OWNER, 'fixture-door', 'fixture-doorman');
  grantVoiceNetwork(store, store.getAgent('m1')!, 'Google');
  const narrow = only<OpsDoorStore>(store, DOOR_READS);
  const app = Fastify();
  try {
    const door = createOpsDoorHandlers(app, { store: narrow.store, cards: createMgmtCards({ store }), secrets: new MemSecrets() });
    expect(door.allowedHosts('fixture-door')).toEqual(['api.anthropic.com', 'generativelanguage.googleapis.com']);
    expect(door.allowedHosts('unknown-door')).toBeUndefined();
    expect(await door.mcp('fixture-door', { jsonrpc: '2.0', id: 1, method: 'tools/list' })).toMatchObject({ id: 1, result: { tools: expect.any(Array) } });
    expect(store.agentHold('m1', 'ops-tools-listed')).toBeDefined();
    expect(door.doormanKeyOk?.('fixture-doorman')).toBe(true);
    expect(door.doormanKeyOk?.('another-key')).toBe(false);
  } finally { await app.close(); }
  expect(narrow.reached).toEqual([]);
});

it('Recommended, and Not now on one of its items, run over a store that answers only what the service takes', () => {
  const store = household();
  store.mgmtCards.putMgmtProposal(compactCard(Date.now()));
  const narrow = only<RecommendedStore>(store, [...RECOMMENDATION_READS, 'dismissRecommendation', 'dismissUsageAlerts']);
  const recommended = createRecommended({ store: narrow.store, trace: () => () => {} });
  const list = recommended.list(OWNER, true);
  expect(list.items.map((it) => it.id)).toContain('card:c_compact');
  expect(recommended.dismiss(OWNER, true, 'card:c_compact')).toMatchObject({ id: 'card:c_compact' });
  expect(recommended.list(OWNER, true).items.map((it) => it.id)).not.toContain('card:c_compact');
  expect(narrow.reached).toEqual([]);
});

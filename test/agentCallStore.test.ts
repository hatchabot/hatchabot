import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, expectTypeOf, it, onTestFinished, vi } from 'vitest';
import type { Agent } from '../src/domain/types.js';
import { createConsults, type ConsultsStore } from '../src/orchestrator/consult/consults.js';
import { createPeers, type PeersStore } from '../src/orchestrator/consult/peers.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import type { RuntimeProvider } from '../src/providers/provider.js';
import type { SecretStore } from '../src/secrets/secretStore.js';
import type { AgentCallStore } from '../src/store/agentCallStore.js';
import { Store } from '../src/store/store.js';
import { hashToken } from '../src/store/tokenHash.js';
import { fullDisk } from './helpers/fullDisk.js';
import { MemSecrets } from './helpers/testWorld.js';

/**
 * Which agents may consult which, and the call token each caller holds
 * (src/orchestrator/consult/), held across two connections to one database,
 * as two processes would open it, and across a restart: a grant set and a
 * link and a mint are each written whole or not at all, a consult checks the
 * grant and the caller's token again as another connection left them, a
 * token minted before a restart (or by an older release) still calls after
 * it, and a restart clears what a deleted agent kept.
 */
const OWNER = 'user-household';

/** Three agents of one household, running, with no grants yet. */
function household(store: Store): Store {
  store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'This machine', settings: {}, createdAt: 'now' });
  store.insertAIProfile({
    id: 'p1', ownerId: OWNER, name: 'Anthropic API (household)', vendor: 'anthropic', kind: 'api_key',
    model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now',
  });
  for (const [id, name] of [['maint', 'Home Maintenance'], ['garden', 'Garden Notes'], ['meals', 'Meal Planner']] as const) {
    store.insertAgent({
      id, ownerId: OWNER, name, slug: id, state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1',
      runtimeRef: `ref-${id}`, persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now',
    });
  }
  return store;
}

/** A database file in a folder of its own, removed when the test ends. */
function databaseFile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'hb-agent-calls-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'store.sqlite');
}

/** Two stores over one database file, as two processes would open it. */
function twoStores() {
  const path = databaseFile();
  const first = household(new Store(new Database(path)));
  const second = new Store(new Database(path));
  second.rawDb().pragma('busy_timeout = 0');
  onTestFinished(() => {
    second.rawDb().close();
    first.rawDb().close();
  });
  return { first, second };
}

/** An agent's grants as the table holds them. */
const grants = (store: Store, agentId: string) =>
  store.rawDb().prepare('SELECT peer_id, allow_actions FROM agent_peers WHERE agent_id = ? ORDER BY peer_id').all(agentId);
const allGrants = (store: Store) => store.rawDb().prepare('SELECT * FROM agent_peers ORDER BY agent_id, peer_id').all();
const allTokens = (store: Store) => store.rawDb().prepare('SELECT * FROM cli_tokens ORDER BY id').all();

/** The other connection makes SQLite refuse a change to the table that `when` names, as a full disk or a crash would refuse it part-way. */
function refuse(other: Store, change: 'INSERT' | 'DELETE', when: string, table: 'agent_peers' | 'cli_tokens' = 'agent_peers') {
  other.rawDb().exec(`CREATE TRIGGER refuse_${change.toLowerCase()}_${table} BEFORE ${change} ON ${table} WHEN ${when}
    BEGIN SELECT RAISE(ABORT, 'refused part-way'); END`);
}

/** Who each call token belongs to, as the table holds them. */
const tokenOwners = (store: Store) => store.rawDb().prepare('SELECT agent_id, owner_id FROM cli_tokens ORDER BY agent_id').all();

it("a grant set is written whole or not at all: one refused part-way leaves the agent's grants as another connection read them", () => {
  const { first, second } = twoStores();
  first.setAgentPeers('maint', ['garden', 'meals'], ['garden']);
  refuse(second, 'INSERT', "NEW.peer_id = 'pantry'");
  expect(() => first.setAgentPeers('maint', ['meals', 'pantry'], [])).toThrow('refused part-way');
  // Not the grants taken away and half the new ones given.
  expect(grants(second, 'maint')).toEqual([{ peer_id: 'garden', allow_actions: 1 }, { peer_id: 'meals', allow_actions: 0 }]);
  expect(second.agentMayCall('maint', 'garden') && second.peerMayRequestActions('maint', 'garden')).toBe(true);
});

it('a link is written whole or not at all: a refused reverse grant leaves the forward grant and its act flag as they were', () => {
  const { first, second } = twoStores();
  first.setAgentPeerLink('maint', 'garden', true, false);
  refuse(second, 'INSERT', "NEW.agent_id = 'garden'");
  // Asked to give the reverse grant and to drop the act flag: neither is made.
  expect(() => first.setAgentPeerLink('maint', 'garden', false, true)).toThrow('refused part-way');
  expect(grants(second, 'maint')).toEqual([{ peer_id: 'garden', allow_actions: 1 }]);
  expect(grants(second, 'garden')).toEqual([]);
});

it('a link is written whole or not at all: a refused removal of the reverse grant leaves the forward grant and its act flag as they were', () => {
  const { first, second } = twoStores();
  first.setAgentPeerLink('maint', 'garden', false, true);
  refuse(second, 'DELETE', "OLD.agent_id = 'garden'");
  // Asked to take the reverse grant away and to give the act flag: neither is made.
  expect(() => first.setAgentPeerLink('maint', 'garden', true, false)).toThrow('refused part-way');
  expect(grants(second, 'maint')).toEqual([{ peer_id: 'garden', allow_actions: 0 }]);
  expect(grants(second, 'garden')).toEqual([{ peer_id: 'maint', allow_actions: 0 }]);
});

it('a call token goes on calling on a full disk; its last use is written every five minutes at most (HB-2167)', () => {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-10-02T08:00:00Z') });
  const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => { vi.useRealTimers(); warned.mockRestore(); });
  const { first } = twoStores();
  const token = first.createAgentCallToken('maint', OWNER);
  const used = (time: string) => {
    vi.setSystemTime(Date.parse(`2026-10-02T${time}Z`));
    expect(first.agentForCallToken(token)).toEqual({ agentId: 'maint', ownerId: OWNER });
    return (first.rawDb().prepare(`SELECT last_used_at FROM cli_tokens WHERE agent_id = 'maint'`).pluck().get() as string).slice(11, 19);
  };
  expect(['08:00:00', '08:04:59', '08:05:00'].map(used)).toEqual(['08:00:00', '08:00:00', '08:05:00']);
  const freeDisk = fullDisk(first.rawDb());
  expect(used('09:00:00')).toBe('08:05:00');
  freeDisk();
  expect(used('09:00:01')).toBe('09:00:01');
});

it('a mint is written whole or not at all: a refused new token leaves the old one calling, for this connection and the other', () => {
  const { first, second } = twoStores();
  const old = first.createAgentCallToken('maint', OWNER);
  refuse(second, 'INSERT', "NEW.agent_id = 'maint'", 'cli_tokens');
  expect(() => first.createAgentCallToken('maint', OWNER)).toThrow('refused part-way');
  // Not the old token taken away and no new one in its place: the container still holds the old one.
  expect(second.agentForCallToken(old)).toEqual({ agentId: 'maint', ownerId: OWNER });
  expect(first.agentCallTokenIs('maint', old) && first.hasAgentCallToken('maint')).toBe(true);
});

it.each([
  ['a grant set', (s: Store) => s.setAgentPeers('maint', ['meals', 'pantry'], []), 'INSERT', "NEW.peer_id = 'pantry'", 'agent_peers'],
  ['a link', (s: Store) => s.setAgentPeerLink('maint', 'garden', false, true), 'INSERT', "NEW.agent_id = 'garden'", 'agent_peers'],
  ['a mint', (s: Store) => { s.createAgentCallToken('maint', OWNER); }, 'INSERT', "NEW.agent_id = 'maint'", 'cli_tokens'],
] as const)('%s refused part-way inside an outer transaction that goes on leaves the grants and the token as they were', (_what, change, refused, when, table) => {
  const { first, second } = twoStores();
  first.setAgentPeers('maint', ['garden', 'meals'], ['garden']);
  const old = first.createAgentCallToken('maint', OWNER);
  const grantsBefore = allGrants(second), tokensBefore = allTokens(second);
  refuse(second, refused, when, table);
  // A caller that catches the refusal and carries on commits the rest of its transaction.
  first.transact(() => {
    expect(() => change(first)).toThrow('refused part-way');
  });
  expect(allGrants(second)).toEqual(grantsBefore);
  expect(allTokens(second)).toEqual(tokensBefore);
  expect(second.agentForCallToken(old)).toEqual({ agentId: 'maint', ownerId: OWNER });
});

it.each([
  ['takes the grant away', (s: Store) => s.removeAgentPeerLink('maint', 'garden')],
  ["mints the caller's call token again", (s: Store) => { s.createAgentCallToken('maint', OWNER); }],
  ['starts deleting the caller', (s: Store) => { s.setAgentState('maint', 'DELETING'); }],
  ['moves the caller away', (s: Store) => s.setAgentMigratedTo('maint', 'moved to another machine')],
] as const)('a consult is refused when another connection %s while the peer reads its unread state, and nothing reaches the peer', async (_what, change) => {
  const { first, second } = twoStores();
  // Other grants of both stay: the check is of this caller and this peer.
  first.setAgentPeers('maint', ['garden', 'meals']);
  first.setAgentPeers('meals', ['garden']);
  const token = first.createAgentCallToken('maint', OWNER);
  const provider = new MockProvider();
  const consults = createConsults({
    store: first, secrets: new MemSecrets(), providerFor: () => provider,
    trace: () => () => {}, agentGone: (id) => first.getAgent(id)?.state === 'DELETED', warn: () => {},
    ensureAwake: async (a) => a, forgetSessions: () => {},
    unreadFor: async () => { change(second); return false; },
    maxConcurrent: 4, perHour: 60, timeoutMs: 1_000,
  });
  expect(await consults.consult(token, 'garden', 'Is the frost cover on the tomatoes?'))
    .toEqual({ ok: false, status: 403, error: 'Not allowed to consult that agent.' });
  expect(provider.execLog).toEqual([]);
});

it('an aborted outer transaction leaves every grant and call-token write unmade for the other connection', () => {
  const { first, second } = twoStores();
  first.setAgentPeers('maint', ['garden'], ['garden']);
  first.setAgentPeerLink('garden', 'meals', false, true);
  const token = first.createAgentCallToken('maint', OWNER);
  const grantsBefore = allGrants(second), tokensBefore = allTokens(second);
  expect(() => first.transact(() => {
    first.setAgentPeers('maint', ['meals'], ['meals']);
    first.setAgentPeerLink('meals', 'maint', true, true);
    first.removeAgentPeerLink('garden', 'meals');
    const fresh = first.createAgentCallToken('garden', OWNER);
    // A use is recorded on the token's row.
    expect(first.agentForCallToken(token)).toEqual({ agentId: 'maint', ownerId: OWNER });
    // Each write is there inside the transaction.
    expect(first.agentMayCall('maint', 'meals') && !first.agentMayCall('maint', 'garden')).toBe(true);
    expect(first.peerMayRequestActions('meals', 'maint') && first.peerMayRequestActions('maint', 'meals')).toBe(true);
    expect(first.agentMayCall('garden', 'meals') || first.agentMayCall('meals', 'garden')).toBe(false);
    expect(first.agentCallTokenIs('garden', fresh) && first.hasAgentCallToken('garden')).toBe(true);
    throw new Error('the change it was part of failed');
  })).toThrow('the change it was part of failed');
  expect(allGrants(second)).toEqual(grantsBefore);
  expect(allTokens(second)).toEqual(tokensBefore);
  expect(second.hasAgentCallToken('garden')).toBe(false);
});

it("after a restart a caller's call token still calls and its grants still hold, and a grant mints no new token: the one its container holds stays live", async () => {
  const path = databaseFile();
  const secrets = new MemSecrets();
  const before = household(new Store(new Database(path)));
  const peers = createPeers({ store: before, secrets, agentGone: () => false, warn: () => {} });
  await peers.set(before.getAgent('maint')!, OWNER, ['garden'], ['garden']);
  const token = secrets.map.get('agent-call-token/maint')!;
  expect(before.agentForCallToken(token)).toEqual({ agentId: 'maint', ownerId: OWNER });
  const rows = allTokens(before);
  before.rawDb().close();

  const after = new Store(new Database(path));
  onTestFinished(() => { after.rawDb().close(); });
  expect(after.agentMayCall('maint', 'garden') && after.peerMayRequestActions('maint', 'garden')).toBe(true);
  expect(after.hasAgentCallToken('maint') && after.agentCallTokenIs('maint', token)).toBe(true);
  const again = createPeers({ store: after, secrets, agentGone: () => false, warn: () => {} });
  await again.set(after.getAgent('maint')!, OWNER, ['garden', 'meals'], []);
  await again.ensureCallToken('maint', OWNER);
  expect(secrets.map.get('agent-call-token/maint')).toBe(token);
  expect(allTokens(after).map((r) => (r as { id: string }).id)).toEqual(rows.map((r) => (r as { id: string }).id));
  expect(after.agentForCallToken(token)).toEqual({ agentId: 'maint', ownerId: OWNER });
});

it('a token is hashed as every release has hashed it: SHA-256, in hex', () => {
  const token = 'a-made-up-token-for-the-hash';
  expect(hashToken(token)).toBe(createHash('sha256').update(token).digest('hex'));
});

it("a call token and a person's CLI token an older release wrote, by their SHA-256 hex hash, still resolve, each only as itself", () => {
  const store = household(new Store(new Database(':memory:')));
  onTestFinished(() => { store.rawDb().close(); });
  const callToken = 'an-older-release-call-token', cliToken = 'an-older-release-cli-token';
  const written = (token: string) => createHash('sha256').update(token).digest('hex');
  const insert = store.rawDb().prepare(`INSERT INTO cli_tokens (id, owner_id, token_hash, label, created_at, expires_at, agent_id) VALUES (?, ?, ?, ?, ?, ?, ?)`);
  insert.run('t-call', OWNER, written(callToken), 'a2a', '2026-11-01T00:00:00.000Z', '2036-11-01T00:00:00.000Z', 'maint');
  insert.run('t-cli', OWNER, written(cliToken), 'laptop', '2026-11-01T00:00:00.000Z', '2027-02-01T00:00:00.000Z', null);
  expect(store.agentForCallToken(callToken)).toEqual({ agentId: 'maint', ownerId: OWNER });
  expect(store.agentCallTokenIs('maint', callToken)).toBe(true);
  expect(store.ownerForCliToken(cliToken)).toBe(OWNER);
  expect(store.ownerForCliToken(callToken)).toBeUndefined();
  expect(store.agentForCallToken(cliToken)).toBeUndefined();
});

it("a restart clears the grants to and from a deleted agent and its call token, as an older release's delete left them, and keeps every other, an archived or moved-away agent's and a person's CLI token among them", () => {
  const path = databaseFile();
  const before = household(new Store(new Database(path)));
  before.setAgentPeers('maint', ['garden', 'meals'], ['garden']);
  before.setAgentPeers('garden', ['maint', 'meals']);
  before.setAgentPeers('meals', ['maint', 'garden']);
  const kept = before.createAgentCallToken('maint', OWNER);
  before.createAgentCallToken('garden', OWNER);
  // An older release's delete: the tombstone, with its grants and its token left behind.
  before.rawDb().prepare(`UPDATE agents SET state = 'DELETED' WHERE id = 'garden'`).run();
  // An archived agent and one moved away keep their grants and call tokens: a restore or a "Runs here" mints none again.
  for (const [id, name] of [['attic', 'Attic Inventory'], ['shed', 'Shed Tools']] as const) {
    before.insertAgent({
      id, ownerId: OWNER, name, slug: id, state: id === 'attic' ? 'ARCHIVED' : 'RUNNING', aiProfileId: 'p1', hostId: 'h1',
      runtimeRef: `ref-${id}`, persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now',
    });
  }
  before.setAgentMigratedTo('shed', 'another machine');
  before.setAgentPeers('attic', ['maint']);
  before.setAgentPeers('shed', ['meals']);
  before.setAgentPeers('maint', ['garden', 'meals', 'attic', 'shed'], ['garden']);
  const atticToken = before.createAgentCallToken('attic', OWNER);
  const shedToken = before.createAgentCallToken('shed', OWNER);
  const cliToken = before.createCliToken(OWNER, 'laptop').token;
  before.rawDb().close();

  const after = new Store(new Database(path));
  onTestFinished(() => { after.rawDb().close(); });
  expect(after.rawDb().prepare('SELECT agent_id, peer_id FROM agent_peers ORDER BY agent_id, peer_id').all())
    .toEqual([
      { agent_id: 'attic', peer_id: 'maint' }, { agent_id: 'maint', peer_id: 'attic' }, { agent_id: 'maint', peer_id: 'meals' },
      { agent_id: 'maint', peer_id: 'shed' }, { agent_id: 'meals', peer_id: 'maint' }, { agent_id: 'shed', peer_id: 'meals' },
    ]);
  expect(tokenOwners(after)).toEqual([
    { agent_id: null, owner_id: OWNER }, { agent_id: 'attic', owner_id: OWNER },
    { agent_id: 'maint', owner_id: OWNER }, { agent_id: 'shed', owner_id: OWNER },
  ]);
  expect(after.agentForCallToken(kept)).toEqual({ agentId: 'maint', ownerId: OWNER });
  expect(after.agentCallTokenIs('attic', atticToken)).toBe(true);
  expect(after.agentCallTokenIs('shed', shedToken)).toBe(true);
  expect(after.ownerForCliToken(cliToken)).toBe(OWNER);
});

/** The grant and call-token operations, written out here rather than taken from the store. */
interface AgentCallOperations {
  setAgentPeers(agentId: string, peerIds: string[], allowActions?: string[]): void;
  setAgentPeerLink(agentId: string, peerId: string, allowActions: boolean, asksBack: boolean): void;
  removeAgentPeerLink(agentId: string, peerId: string): void;
  peerMayRequestActions(agentId: string, peerId: string): boolean;
  agentMayCall(agentId: string, peerId: string): boolean;
  createAgentCallToken(agentId: string, ownerId: string, token?: string): string;
  agentCallTokenIs(agentId: string, token: string): boolean;
  agentForCallToken(token: string): { agentId: string; ownerId: string } | undefined;
  hasAgentCallToken(agentId: string): boolean;
}

/** The shared Store operations the two services read and write beside them, each written out here. */
interface SharedOperations {
  getAgent(id: string): Agent | undefined;
  listAgents(ownerId: string): Agent[];
  listAgentPeers(agentId: string): string[];
  listAgentActionPeers(agentId: string): string[];
  listAgentCallers(agentId: string): Array<{ agentId: string; actions: boolean }>;
  agentsWithPeersPending(ownerId: string): Set<string>;
  transact<T>(fn: () => T, mode?: 'deferred' | 'immediate'): T;
  rateHitsSince(bucket: string, sinceMs: number): number[];
  addRateHit(bucket: string, at: number, keepMs?: number): void;
  setAgentSeen(ownerId: string, agentId: string, at: number): void;
}

type PeersCalls = 'setAgentPeers' | 'setAgentPeerLink' | 'removeAgentPeerLink' | 'agentMayCall' | 'createAgentCallToken' | 'agentCallTokenIs' | 'hasAgentCallToken';
type PeersShared = 'getAgent' | 'listAgents' | 'listAgentPeers' | 'listAgentActionPeers' | 'listAgentCallers' | 'agentsWithPeersPending' | 'transact';

/** A store type as one flat object, its grant store flattened too, so an intersection compares by its members. */
type Flat<T> = { [K in keyof T]: K extends 'agentCalls' ? { [M in keyof T[K]]: T[K][M] } : T[K] };
type Shape<T> = { [K in keyof T]: T[K] };

/** What both services take beside their store, written out. */
interface PeersOwnDeps {
  secrets: SecretStore;
  agentGone: (id: string) => boolean;
  warn: (detail: Record<string, unknown>, msg: string) => void;
}

it('the grant store holds exactly the grant and call-token operations, and Store delegates them with the same signatures', () => {
  expectTypeOf<keyof AgentCallStore>().toEqualTypeOf<keyof AgentCallOperations>();
  expectTypeOf<Pick<AgentCallStore, keyof AgentCallOperations>>().toEqualTypeOf<AgentCallOperations>();
  expectTypeOf<Pick<Store, keyof AgentCallOperations>>().toEqualTypeOf<AgentCallOperations>();
  expectTypeOf<Store['agentCalls']>().toEqualTypeOf<AgentCallStore>();
  expectTypeOf<Pick<Store, keyof SharedOperations>>().toEqualTypeOf<SharedOperations>();
});

it('the peers service reaches only the grant operations it changes and checks, and the shared reads, agents and transaction it needs', () => {
  type Deps = Parameters<typeof createPeers>[0];
  expectTypeOf<Flat<PeersStore>>().toEqualTypeOf<Flat<{ agentCalls: Pick<AgentCallOperations, PeersCalls> } & Pick<SharedOperations, PeersShared>>>();
  expectTypeOf<Deps['store']>().toEqualTypeOf<PeersStore>();
  expectTypeOf<Shape<Omit<Deps, 'store'>>>().toEqualTypeOf<PeersOwnDeps>();
});

it("the consult service reaches the peers service's store, the caller's token and act checks, the hour's hits and the read mark, nothing more", () => {
  type Deps = Parameters<typeof createConsults>[0];
  expectTypeOf<Flat<ConsultsStore>>().toEqualTypeOf<Flat<
    { agentCalls: Pick<AgentCallOperations, PeersCalls | 'agentForCallToken' | 'peerMayRequestActions'> }
    & Pick<SharedOperations, PeersShared | 'rateHitsSince' | 'addRateHit' | 'setAgentSeen'>>>();
  expectTypeOf<Deps['store']>().toEqualTypeOf<ConsultsStore>();
  expectTypeOf<Shape<Omit<Deps, 'store'>>>().toEqualTypeOf<Shape<PeersOwnDeps & {
    providerFor: (hostId: string) => RuntimeProvider;
    trace: (agentId?: string) => (event: string, detail: Record<string, unknown>) => void;
    ensureAwake: (agent: Agent, why: string) => Promise<Agent>;
    forgetSessions: (agentId: string) => void;
    unreadFor: (agent: Agent, ownerId: string) => Promise<boolean>;
    maxConcurrent: number;
    perHour: number;
    timeoutMs: number;
    alsoAnswering?: (agentId: string) => boolean;
  }>>();
});

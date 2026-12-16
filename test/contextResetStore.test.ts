import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, expectTypeOf, it, onTestFinished } from 'vitest';
import type { Agent, AgentState } from '../src/domain/types.js';
import type { AgentTurns } from '../src/orchestrator/consult/consults.js';
import { createContextRecovery, type ContextRecoveryDeps, type ContextRecoveryStore } from '../src/orchestrator/memory/contextRecovery.js';
import type { RuntimeProvider } from '../src/providers/provider.js';
import type { ContextResetStore } from '../src/store/contextResetStore.js';
import { Store } from '../src/store/store.js';

/**
 * The lost-context offer (src/orchestrator/memory/contextRecovery.ts, the
 * agent list's `contextReset`): one row per agent saying its chat lost its
 * context and how much went with it, until its owner recovers or dismisses
 * it. Held across two connections to one database, as two processes would
 * open it: the owner's dismissal is kept by the same reset written again,
 * from either side, and only a newer reset is news again (one conditional
 * statement), while an older one written again changes nothing of a newer
 * offer (HB-1760); each offer is its agent's; an aborted outer transaction leaves
 * no offer written (ContextResetStore is on the Store's connection); an
 * agent's clean-up (Store's scrubAgentResidue, by the offer's own store)
 * takes its offer and no other agent's. Nothing of an offer is kept in memory: a
 * reopen of the file reads each agent's offer, an archived, stopped or failed
 * agent's too, and a dismissed one stays dismissed. The look again after a
 * switch's rebuild, an offer dismissed on another connection while the
 * context is read, and Recover context taking the offer are
 * test/memoryService.test.ts's (its world has the container). The owner's
 * Dismiss takes only the reset the page showed, and an older one: a newer
 * reset another connection recorded after the page read it stays offered,
 * and the dismissal says so (HB-1757). Made-up data only.
 */
const OWNER = 'user-household';
const OLD = '2026-09-01T10:00:00.000Z';
const NEWER = '2026-09-21T18:00:00.000Z';

/** The household's machine and AI source, for agents of its own. */
function household(store: Store): Store {
  store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'This machine', settings: {}, createdAt: 'now' });
  store.insertAIProfile({
    id: 'p1', ownerId: OWNER, name: 'Anthropic API (household)', vendor: 'anthropic', kind: 'api_key',
    model: 'claude-sonnet-5', secretRef: 'ai/p1', createdAt: 'now',
  });
  return store;
}

/** An agent of the owner's, running on its source, written straight to the store. */
function agent(store: Store, id: string, name: string) {
  store.insertAgent({
    id, ownerId: OWNER, name, slug: id, state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1',
    runtimeRef: `mock://${id}`, persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now',
  });
  store.setAgentApplied(id, 'p1', 'claude-sonnet-5');
  return store.getAgent(id)!;
}

/** Agents that are not running but not deleted: each keeps its offer, which its unarchive or start shows again. */
const KEPT_STATES: ReadonlyArray<readonly [id: string, name: string, state: AgentState]> = [
  ['shelf', 'Shelf Helper', 'ARCHIVED'], ['paused', 'Piano Practice', 'STOPPED'], ['stuck', 'Budget Tracker', 'FAILED'],
];

/** The agent's state set straight in the store. */
const setState = (store: Store, id: string, state: AgentState) => store.rawDb().prepare('UPDATE agents SET state = ? WHERE id = ?').run(state, id);

/** Two stores over one database file, as two processes would open it. */
function twoStores() {
  const dir = mkdtempSync(join(tmpdir(), 'hb-context-reset-'));
  const path = join(dir, 'store.sqlite');
  const first = household(new Store(new Database(path)));
  const second = new Store(new Database(path));
  second.rawDb().pragma('busy_timeout = 0');
  onTestFinished(() => {
    for (const s of [first, second]) if (s.rawDb().open) s.rawDb().close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { first, second };
}

const rows = (store: Store) => store.rawDb().prepare('SELECT agent_id, reset_at, lost_messages, dismissed_at IS NOT NULL AS dismissed FROM agent_context_reset ORDER BY agent_id').all() as Array<{ agent_id: string; reset_at: string; lost_messages: number; dismissed: number }>;

/**
 * The recovery service over `store`, for the owner's Dismiss: no container is
 * asked (the recovery and the look after a switch's rebuild are
 * test/memoryService.test.ts's, with its world's container).
 */
function serviceOn(store: Store) {
  const history = createContextRecovery({
    store, providerFor: () => { throw new Error('no container is asked to dismiss an offer'); },
    inFlight: () => undefined, turns: { inFlight: () => false }, trace: () => () => {},
  });
  onTestFinished(() => history.stop());
  return history;
}

it("the owner's dismissal on another connection is kept by the same reset written again, and by an older one, and only a newer reset is news again", () => {
  const { first, second } = twoStores();
  agent(first, 'a1', 'Kitchen');
  first.setContextReset('a1', { resetAt: OLD, lostMessages: 148 });
  expect(second.getContextReset('a1')).toMatchObject({ resetAt: OLD, lostMessages: 148 });
  // "I have seen it" (DELETE /v1/agents/:id/context-reset asks the service), in the other process.
  serviceOn(second).dismiss('a1');
  expect(first.getContextReset('a1')).toBeUndefined();
  // The rebuild after it finds the same reset again: the owner dismissed it, so it is not offered again.
  first.setContextReset('a1', { resetAt: OLD, lostMessages: 148 });
  expect(second.getContextReset('a1')).toBeUndefined();
  first.setContextReset('a1', { resetAt: '2026-08-30T10:00:00.000Z', lostMessages: 3 });
  expect(second.getContextReset('a1')).toBeUndefined();
  // A newer one is news again.
  first.setContextReset('a1', { resetAt: NEWER, lostMessages: 42 });
  expect(second.getContextReset('a1')).toMatchObject({ resetAt: NEWER, lostMessages: 42 });
  expect(rows(first)).toEqual([{ agent_id: 'a1', reset_at: NEWER, lost_messages: 42, dismissed: 0 }]);
});

it("an older reset written again on another connection never replaces a newer offer's time, count or finding, nor makes the reset the owner dismissed news again; only a newer one does (HB-1760)", () => {
  const { first, second } = twoStores();
  agent(first, 'a1', 'Kitchen');
  const [nine, ten, eleven] = ['2026-09-20T09:00:00.000Z', '2026-09-20T10:00:00.000Z', '2026-09-20T11:00:00.000Z'];
  const FOUND = '2026-09-20T10:05:00.000Z';
  first.setContextReset('a1', { resetAt: ten, lostMessages: 12 });
  first.rawDb().prepare('UPDATE agent_context_reset SET found_at = ?').run(FOUND);
  // A rebuild's look that read an old archive, in the other process, records the reset before it.
  second.setContextReset('a1', { resetAt: nine, lostMessages: 3 });
  expect(first.getContextReset('a1')).toEqual({ resetAt: ten, lostMessages: 12, foundAt: FOUND });
  // The same reset again changes nothing either.
  second.setContextReset('a1', { resetAt: ten, lostMessages: 12 });
  expect(first.getContextReset('a1')).toEqual({ resetAt: ten, lostMessages: 12, foundAt: FOUND });
  // Dismissed: the older one written again does not lower the row's reset, so the dismissed one found again stays dismissed.
  expect(serviceOn(second).dismiss('a1', ten)).toBe(true);
  first.setContextReset('a1', { resetAt: nine, lostMessages: 3 });
  second.setContextReset('a1', { resetAt: ten, lostMessages: 12 });
  expect(first.getContextReset('a1')).toBeUndefined();
  expect(rows(second)).toEqual([{ agent_id: 'a1', reset_at: ten, lost_messages: 12, dismissed: 1 }]);
  // A newer one replaces it, and is news again.
  first.setContextReset('a1', { resetAt: eleven, lostMessages: 4 });
  expect(second.getContextReset('a1')).toMatchObject({ resetAt: eleven, lostMessages: 4 });
  expect(second.getContextReset('a1')!.foundAt).not.toBe(FOUND);
});

it("the owner's Dismiss takes only the reset the page showed, and an older one: a newer reset another connection recorded after the page read it stays offered, and the dismissal says so (HB-1757)", () => {
  const { first, second } = twoStores();
  agent(first, 'a1', 'Kitchen');
  first.setContextReset('a1', { resetAt: OLD, lostMessages: 148 });
  // The page reads the agent list and shows the offer for OLD.
  const shown = first.getContextReset('a1')!.resetAt;
  // The agent loses its context again: the other process records the newer reset.
  second.setContextReset('a1', { resetAt: NEWER, lostMessages: 42 });
  // The owner presses Dismiss on what the page showed.
  expect(serviceOn(first).dismiss('a1', shown)).toBe(false);
  expect(second.getContextReset('a1')).toMatchObject({ resetAt: NEWER, lostMessages: 42 });
  // The page shows the newer one now, and its Dismiss takes it.
  expect(serviceOn(second).dismiss('a1', NEWER)).toBe(true);
  expect(first.getContextReset('a1')).toBeUndefined();
  // A row holding an older reset than the one shown (an older reset written again over it) is dismissed too.
  agent(first, 'a2', 'Garden Notes');
  first.setContextReset('a2', { resetAt: OLD, lostMessages: 1 });
  expect(serviceOn(second).dismiss('a2', NEWER)).toBe(true);
  expect(first.getContextReset('a2')).toBeUndefined();
});

it("the store's dismissal of a shown reset leaves a newer one in its own statement, on either connection, and without a reset given takes whatever the row holds", () => {
  const { first, second } = twoStores();
  agent(first, 'a1', 'Kitchen');
  first.setContextReset('a1', { resetAt: NEWER, lostMessages: 42 });
  second.contextResets.clearContextReset('a1', OLD);
  expect(first.contextResets.contextResetRow('a1')).toEqual({ resetAt: NEWER });
  first.contextResets.clearContextReset('a1', NEWER);
  expect(second.contextResets.contextResetRow('a1')).toEqual({ resetAt: NEWER, dismissedAt: expect.any(String) });
  second.setContextReset('a1', { resetAt: '2026-09-22T08:00:00.000Z', lostMessages: 11 });
  first.contextResets.clearContextReset('a1');
  expect(second.getContextReset('a1')).toBeUndefined();
  expect(second.contextResets.contextResetRow('a2')).toBeUndefined();
});

it("each offer is its agent's: a write, a read and a dismissal of one agent's never reach another's", () => {
  const { first, second } = twoStores();
  agent(first, 'a1', 'Kitchen');
  agent(first, 'a2', 'Garden Notes');
  first.setContextReset('a1', { resetAt: OLD, lostMessages: 5 });
  expect(second.getContextReset('a2')).toBeUndefined();
  first.setContextReset('a2', { resetAt: NEWER, lostMessages: 9 });
  second.contextResets.clearContextReset('a1');
  expect(first.getContextReset('a1')).toBeUndefined();
  expect(first.getContextReset('a2')).toMatchObject({ resetAt: NEWER, lostMessages: 9 });
  second.setContextReset('a2', { resetAt: '2026-09-22T08:00:00.000Z', lostMessages: 11 });
  expect(first.getContextReset('a1')).toBeUndefined();
  expect(rows(second)).toEqual([
    { agent_id: 'a1', reset_at: OLD, lost_messages: 5, dismissed: 1 },
    { agent_id: 'a2', reset_at: '2026-09-22T08:00:00.000Z', lost_messages: 11, dismissed: 0 },
  ]);
});

it("an agent's clean-up takes its offer and no other agent's", () => {
  const { first, second } = twoStores();
  agent(first, 'a1', 'Kitchen');
  agent(first, 'a2', 'Garden Notes');
  agent(first, 'shelf', 'Shelf Helper');
  first.setContextReset('a1', { resetAt: OLD, lostMessages: 5 });
  first.setContextReset('a2', { resetAt: OLD, lostMessages: 9 });
  first.setContextReset('shelf', { resetAt: NEWER, lostMessages: 2 });
  first.contextResets.clearContextReset('shelf');
  setState(first, 'shelf', 'ARCHIVED');
  first.scrubAgentResidue('a1');
  expect(rows(second)).toEqual([
    { agent_id: 'a2', reset_at: OLD, lost_messages: 9, dismissed: 0 },
    { agent_id: 'shelf', reset_at: NEWER, lost_messages: 2, dismissed: 1 },
  ]);
  expect(second.getContextReset('a1')).toBeUndefined();
});

it("a restart keeps each agent's offer and each dismissal: an archived, stopped or failed agent's offer is read after it, and a dismissed one stays dismissed when the same reset is found again", () => {
  const dir = mkdtempSync(join(tmpdir(), 'hb-context-reset-'));
  const path = join(dir, 'store.sqlite');
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const before = household(new Store(new Database(path)));
  agent(before, 'a1', 'Kitchen');
  agent(before, 'a2', 'Garden Notes');
  before.setContextReset('a1', { resetAt: OLD, lostMessages: 148 });
  before.setContextReset('a2', { resetAt: OLD, lostMessages: 20 });
  before.contextResets.clearContextReset('a2');
  // An archived, a stopped and a failed agent, each with an offer made before it came to that state.
  KEPT_STATES.forEach(([id, name, state], i) => {
    agent(before, id, name);
    before.setContextReset(id, { resetAt: NEWER, lostMessages: 30 + i });
    setState(before, id, state);
  });
  before.rawDb().close();

  // The process starts again: a new Store over the same file.
  const after = new Store(new Database(path));
  onTestFinished(() => { if (after.rawDb().open) after.rawDb().close(); });
  expect(after.getContextReset('a1')).toMatchObject({ resetAt: OLD, lostMessages: 148 });
  KEPT_STATES.forEach(([id], i) => expect(after.getContextReset(id)).toMatchObject({ resetAt: NEWER, lostMessages: 30 + i }));
  expect(after.getContextReset('a2')).toBeUndefined();
  // The first rebuild after the restart finds the same reset: the owner's dismissal from before it holds.
  after.setContextReset('a2', { resetAt: OLD, lostMessages: 20 });
  expect(after.getContextReset('a2')).toBeUndefined();
  after.setContextReset('a2', { resetAt: NEWER, lostMessages: 21 });
  expect(after.getContextReset('a2')).toMatchObject({ resetAt: NEWER, lostMessages: 21 });
});

it("an aborted outer transaction leaves every offer write unmade for the other connection, an agent's clean-up included", () => {
  const { first, second } = twoStores();
  agent(first, 'a1', 'Kitchen');
  agent(first, 'a2', 'Garden Notes');
  for (const [id, name, state] of KEPT_STATES) { agent(first, id, name); setState(first, id, state); }
  first.setContextReset('a1', { resetAt: OLD, lostMessages: 5 });
  first.setContextReset('shelf', { resetAt: OLD, lostMessages: 8 });
  first.contextResets.clearContextReset('shelf');
  first.setContextReset('paused', { resetAt: NEWER, lostMessages: 3 });
  const before = rows(second);
  const offers = first.contextResets;
  expect(() => first.transact(() => {
    offers.setContextReset('a2', { resetAt: NEWER, lostMessages: 9 });
    offers.setContextReset('shelf', { resetAt: NEWER, lostMessages: 12 });
    offers.clearContextReset('a1');
    expect(offers.forgetContextReset('paused')).toBe(1);
    // Each write is there inside the transaction, and an agent's clean-up through Store too.
    expect(offers.getContextReset('a2')).toMatchObject({ resetAt: NEWER, lostMessages: 9 });
    expect(offers.getContextReset('shelf')).toMatchObject({ resetAt: NEWER, lostMessages: 12 });
    first.scrubAgentResidue('a2');
    expect(rows(first).map((r) => r.agent_id)).toEqual(['a1', 'shelf']);
    throw new Error('the change it was part of failed');
  })).toThrow('the change it was part of failed');
  expect(rows(second)).toEqual(before);
  expect(second.getContextReset('a1')).toMatchObject({ resetAt: OLD, lostMessages: 5 });
  expect(second.getContextReset('shelf')).toBeUndefined();
  expect(second.getContextReset('paused')).toMatchObject({ resetAt: NEWER, lostMessages: 3 });
});

/** The offer as the store gives it, written out here rather than taken from the store. */
type Offer = { resetAt: string; lostMessages: number; foundAt: string };

/** The offer's operations as Store's callers use them (Store delegates these two: the rebuild's look and the agent list). */
interface SharedOperations {
  setContextReset(agentId: string, r: { resetAt: string; lostMessages: number }): void;
  getContextReset(agentId: string): Offer | undefined;
}

/**
 * The offer's operations as the service uses them: the write, the row as it
 * is (dismissed or not, which the look again after a switch's rebuild reads),
 * and the dismissal of the reset shown, which only the service makes (Recover
 * context, and the owner's Dismiss).
 */
interface OfferOperations extends Pick<SharedOperations, 'setContextReset'> {
  contextResetRow(agentId: string): { resetAt: string; dismissedAt?: string } | undefined;
  clearContextReset(agentId: string, upTo?: string): void;
}

/** What only an agent's clean-up asks of it: its delete (scrubAgentResidue) and the start's sweep of tombstones (AGENT_CLEANUP). Never the service's, and not on Store. */
interface CleanUpOperations {
  forgetContextReset(agentId: string): number;
  forgetDeletedContextResets(): number;
}

/** The one Store read the service makes besides: the agent, fresh, after a rebuild and while its recovery's turn is watched. */
interface AgentRead {
  getAgent(id: string): Agent | undefined;
}

/** A store type as one flat object, its offers flattened too, so an intersection compares by its members. */
type Flat<T> = { [K in keyof T]: K extends 'contextResets' ? { [M in keyof T[K]]: T[K][M] } : T[K] };

it("the offer's store holds exactly its four operations and an agent's clean-up's two, and Store delegates the two its callers use with the same signatures", () => {
  expectTypeOf<keyof ContextResetStore>().toEqualTypeOf<keyof SharedOperations | keyof OfferOperations | keyof CleanUpOperations>();
  expectTypeOf<{ [K in keyof OfferOperations]: ContextResetStore[K] }>().toEqualTypeOf<{ [K in keyof OfferOperations]: OfferOperations[K] }>();
  expectTypeOf<{ [K in keyof SharedOperations]: ContextResetStore[K] }>().toEqualTypeOf<{ [K in keyof SharedOperations]: SharedOperations[K] }>();
  expectTypeOf<Pick<ContextResetStore, keyof CleanUpOperations>>().toEqualTypeOf<CleanUpOperations>();
  expectTypeOf<Extract<keyof Store, keyof CleanUpOperations | 'clearContextReset' | 'contextResetRow'>>().toEqualTypeOf<never>();
  expectTypeOf<Pick<Store, keyof SharedOperations>>().toEqualTypeOf<SharedOperations>();
  expectTypeOf<Store['contextResets']>().toEqualTypeOf<ContextResetStore>();
  // The agent read stays on Store.
  expectTypeOf<Pick<Store, keyof AgentRead>>().toEqualTypeOf<AgentRead>();
});

it("the recovery service reaches only the offer's three operations it uses and the agent read of the store", () => {
  expectTypeOf<Parameters<typeof createContextRecovery>[0]>().toEqualTypeOf<ContextRecoveryDeps>();
  expectTypeOf<{ [K in keyof ContextRecoveryDeps]: ContextRecoveryDeps[K] }>().toEqualTypeOf<{
    store: ContextRecoveryStore;
    rebuilds?: Pick<Store, 'getOperation' | 'listOperations' | 'transact' | 'updateOperation'>;
    providerFor: (hostId: string) => RuntimeProvider;
    trace: (agentId?: string) => (event: string, detail: Record<string, unknown>) => void;
    inFlight: (agentId: string) => Promise<void> | undefined;
    turns: Pick<AgentTurns, 'inFlight'>;
  }>();
  expectTypeOf<Flat<ContextRecoveryStore>>().toEqualTypeOf<Flat<{ contextResets: OfferOperations } & AgentRead>>();
});

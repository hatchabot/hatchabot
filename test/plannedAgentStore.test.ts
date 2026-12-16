import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, expectTypeOf, it, onTestFinished, vi } from 'vitest';
import type { Agent } from '../src/domain/types.js';
import { createPlannedAgents, type PlansStore } from '../src/orchestrator/homeScreen/plannedAgents.js';
import type { OwnerRowStores } from '../src/store/ownerCleanup.js';
import type { PlannedAgentStore } from '../src/store/plannedAgentStore.js';
import { Store } from '../src/store/store.js';

/**
 * Planned agents (src/orchestrator/homeScreen/plannedAgents.ts, the home
 * screen's "Planned" group), held across two connections to one database, as
 * two processes would open it: the hundred-plan limit and the name an agent
 * already has are checked against what is in the database at the add, plans
 * another connection made included; a plan is only its owner's to list or
 * remove; a plan another connection removed just before a remove's write
 * is not found (the route's 404), never an error; an aborted outer
 * transaction leaves no plan written, and deleting an account takes its plans
 * in the delete's own transaction (PlannedAgentStore is on the Store's
 * connection). Nothing of a plan is kept in memory: a reopen of the file
 * lists what was planned, not what was removed, and counts it toward the
 * hundred. Made-up data only.
 */
const OWNER = 'user-household';
const NEIGHBOUR = 'user-neighbour';
const LIMIT = 'That is a lot of plans — create or remove some first.';

/** The household's machine and AI source, for an agent of its own. */
function household(store: Store): Store {
  store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'This machine', settings: {}, createdAt: 'now' });
  store.insertAIProfile({
    id: 'p1', ownerId: OWNER, name: 'Anthropic API (household)', vendor: 'anthropic', kind: 'api_key',
    model: 'claude-sonnet-5', secretRef: 'ai/p1', createdAt: 'now',
  });
  return store;
}

/** Two stores over one database file, as two processes would open it. */
function twoStores() {
  const dir = mkdtempSync(join(tmpdir(), 'hb-planned-agents-'));
  const path = join(dir, 'store.sqlite');
  const first = household(new Store(new Database(path)));
  const second = new Store(new Database(path));
  second.rawDb().pragma('busy_timeout = 0');
  onTestFinished(() => {
    for (const s of [first, second]) if (s.rawDb().open) s.rawDb().close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { first, second, plans: createPlannedAgents({ store: first }), other: createPlannedAgents({ store: second }) };
}

/** An agent of the owner's, written straight to the store. */
function agent(store: Store, id: string, name: string) {
  store.insertAgent({
    id, ownerId: OWNER, name, slug: id, state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1',
    runtimeRef: `mock://${id}`, persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now',
  });
}

const rows = (store: Store) => store.rawDb().prepare('SELECT owner_id, name, note FROM agent_todos ORDER BY owner_id, created_at, name').all();

/**
 * Run `other` on the other connection just as `store` runs a statement whose
 * SQL contains `marker` (its first one), by `how` (`run` for a write, `all`
 * for a list).
 */
function interleave(store: Store, marker: string, how: 'run' | 'all', other: () => void) {
  const db = store.rawDb();
  const prepare = db.prepare.bind(db);
  let ran = 0;
  const hook = vi.spyOn(db, 'prepare').mockImplementation((sql) => {
    const statement = prepare(sql);
    if (sql.includes(marker) && !ran) {
      const original = statement[how].bind(statement) as (...args: unknown[]) => unknown;
      vi.spyOn(statement, how).mockImplementationOnce(((...args: unknown[]) => {
        ran++;
        other();
        return original(...args);
      }) as never);
    }
    return statement;
  });
  onTestFinished(() => hook.mockRestore());
  return () => ran;
}

it('a plan another connection made counts toward the hundred, the hundredth too when it lands just before the add counts them', () => {
  const { second, first, plans, other } = twoStores();
  for (let i = 0; i < 99; i++) expect(other.add(OWNER, { name: `Plan ${i}` }).ok).toBe(true);
  const counted = interleave(first, 'FROM agent_todos WHERE owner_id', 'all', () => {
    expect(other.add(OWNER, { name: 'Plan 99' }).ok).toBe(true);
  });
  expect(plans.add(OWNER, { name: 'Grocery Runner' })).toEqual({ ok: false, status: 400, error: LIMIT });
  expect(counted()).toBe(1);
  expect(rows(second)).toHaveLength(100);
  expect(plans.list(OWNER).map((t) => t.name)).not.toContain('Grocery Runner');
  // The neighbour's own hundred are theirs: the household's plans take none of them.
  expect(plans.add(NEIGHBOUR, { name: 'Grocery Runner' })).toMatchObject({ ok: true });
});

it('a name another connection gives an agent just before the add looks is refused, as one the owner has already', () => {
  const { second, first, plans } = twoStores();
  const looked = interleave(first, `FROM agents WHERE owner_id = ? AND state != 'DELETED'`, 'all', () => {
    agent(second, 'garden', 'Garden Notes');
  });
  expect(plans.add(OWNER, { name: 'garden notes' })).toEqual({ ok: false, status: 409, error: 'You already have an agent called "Garden Notes". Plan another name.' });
  expect(looked()).toBe(1);
  expect(rows(second)).toEqual([]);
  // A name no agent has is planned.
  expect(plans.add(OWNER, { name: 'Meal Planner', note: 'for the week' })).toMatchObject({ ok: true, body: { todo: { name: 'Meal Planner', note: 'for the week' } } });
  expect(rows(second)).toEqual([{ owner_id: OWNER, name: 'Meal Planner', note: 'for the week' }]);
});

it("a plan is only its owner's to list or remove, on either connection", () => {
  const { second, plans, other } = twoStores();
  const made = plans.add(OWNER, { name: 'Homework Helper' });
  const id = made.ok ? made.body.todo.id : '';
  expect(other.add(NEIGHBOUR, { name: 'Stock Watcher' })).toMatchObject({ ok: true });
  expect(other.list(NEIGHBOUR).map((t) => t.name)).toEqual(['Stock Watcher']);
  expect(other.remove(NEIGHBOUR, id)).toBe(false);
  expect(plans.list(NEIGHBOUR).map((t) => t.name)).toEqual(['Stock Watcher']);
  expect(other.list(OWNER)).toEqual([{ id, name: 'Homework Helper', createdAt: expect.any(String) }]);
  expect(rows(second)).toEqual([
    { owner_id: OWNER, name: 'Homework Helper', note: null },
    { owner_id: NEIGHBOUR, name: 'Stock Watcher', note: null },
  ]);
});

it("a plan another connection removed just before the remove's write is not found: false, the route's 404, and no other plan goes", () => {
  const { second, first, plans, other } = twoStores();
  const gone = plans.add(OWNER, { name: 'Budget Tracker' });
  const id = gone.ok ? gone.body.todo.id : '';
  expect(plans.add(OWNER, { name: 'Piano Practice' })).toMatchObject({ ok: true });
  const removed = interleave(first, 'DELETE FROM agent_todos WHERE id', 'run', () => {
    expect(other.remove(OWNER, id)).toBe(true);
  });
  expect(plans.remove(OWNER, id)).toBe(false);
  expect(removed()).toBe(1);
  expect(rows(second)).toEqual([{ owner_id: OWNER, name: 'Piano Practice', note: null }]);
});

it('an aborted outer transaction leaves every plan write unmade for the other connection', () => {
  const { first, second, plans } = twoStores();
  const kept = plans.add(OWNER, { name: 'Garden Notes' });
  const keptId = kept.ok ? kept.body.todo.id : '';
  expect(plans.add(NEIGHBOUR, { name: 'Stock Watcher' })).toMatchObject({ ok: true });
  const before = rows(second);
  const store = first.plannedAgents;
  expect(() => first.transact(() => {
    store.addAgentTodo(OWNER, 'Meal Planner', 'for the week');
    expect(store.deleteAgentTodo(OWNER, keptId)).toBe(true);
    expect(store.forgetAgentTodos(NEIGHBOUR)).toBe(1);
    // Each write is there inside the transaction.
    expect(rows(first)).toEqual([{ owner_id: OWNER, name: 'Meal Planner', note: 'for the week' }]);
    throw new Error('the change it was part of failed');
  })).toThrow('the change it was part of failed');
  expect(rows(second)).toEqual(before);
});

it("deleting an account takes its plans in the delete's own transaction: one that fails after the step leaves them, and another account's stay", () => {
  const { first, second, other } = twoStores();
  const [leaving, staying] = ['acct-leaving', 'acct-staying'];
  for (const id of [leaving, staying]) {
    first.insertLocalAccount({ id, username: id, pwHash: 'made-up-hash', pwSalt: 'made-up-salt', hostOwner: false, disabled: false, createdAt: 'now' });
    expect(other.add(id, { name: 'Homework Helper' })).toMatchObject({ ok: true });
  }
  // A later step of the delete's fails (usage_snapshots), and says whether the plans' step had already
  // taken the leaving account's plans inside the transaction, so the rollback below is of a delete made.
  first.upsertUsageSnapshot(leaving, { day: '2026-12-01', totalTokens: 100, byBilling: {} });
  first.rawDb().exec(`CREATE TEMP TRIGGER keep_usage BEFORE DELETE ON usage_snapshots BEGIN
    SELECT CASE WHEN EXISTS (SELECT 1 FROM agent_todos WHERE owner_id = '${leaving}')
      THEN RAISE(ABORT, 'keep usage; the plans not taken yet') ELSE RAISE(ABORT, 'keep usage; the plans already taken') END;
  END`);
  expect(() => first.deleteLocalAccount(leaving)).toThrow('keep usage; the plans already taken');
  expect(other.list(leaving).map((t) => t.name)).toEqual(['Homework Helper']);
  first.rawDb().exec('DROP TRIGGER keep_usage');
  first.deleteLocalAccount(leaving);
  expect(rows(second)).toEqual([{ owner_id: staying, name: 'Homework Helper', note: null }]);
});

it('a restart keeps what was planned: a plan made before it is listed after it, one removed stays removed, and the hundred still count', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hb-planned-agents-'));
  const path = join(dir, 'store.sqlite');
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const before = new Store(new Database(path));
  const plans = createPlannedAgents({ store: before });
  const kept = plans.add(OWNER, { name: 'Meal Planner', note: 'for the week' });
  const gone = plans.add(OWNER, { name: 'Budget Tracker' });
  expect(plans.remove(OWNER, gone.ok ? gone.body.todo.id : '')).toBe(true);
  for (let i = 0; i < 99; i++) expect(plans.add(NEIGHBOUR, { name: `Plan ${i}` }).ok).toBe(true);
  before.rawDb().close();

  // The process starts again: a new Store over the same file.
  const after = new Store(new Database(path));
  onTestFinished(() => { if (after.rawDb().open) after.rawDb().close(); });
  const again = createPlannedAgents({ store: after });
  expect(again.list(OWNER)).toEqual([{ id: kept.ok ? kept.body.todo.id : '', name: 'Meal Planner', note: 'for the week', createdAt: expect.any(String) }]);
  expect(again.add(NEIGHBOUR, { name: 'Plan 99' }).ok).toBe(true);
  expect(again.add(NEIGHBOUR, { name: 'Garden Notes' })).toEqual({ ok: false, status: 400, error: LIMIT });
  expect(again.list(NEIGHBOUR)).toHaveLength(100);
});

/** The plans' operations as the service and Store's callers use them, written out here rather than taken from the store. */
interface PlanOperations {
  listAgentTodos(ownerId: string): Array<{ id: string; name: string; note?: string; createdAt: string }>;
  addAgentTodo(ownerId: string, name: string, note?: string): { id: string; name: string; note?: string; createdAt: string };
  deleteAgentTodo(ownerId: string, id: string): boolean;
}

/** What only an account's delete asks of it (OWNER_CLEANUP, src/store/ownerCleanup.ts, HB-1742): never the service's, and not on Store. */
interface AccountDeleteOperations {
  forgetAgentTodos(ownerId: string): number;
}

/** The one shared Store read the service makes: the owner's agents, for a name one has already. */
interface SharedOperations {
  listAgents(ownerId: string): Agent[];
}

/** A store type as one flat object, its plans flattened too, so an intersection compares by its members. */
type Flat<T> = { [K in keyof T]: K extends 'plannedAgents' ? { [M in keyof T[K]]: T[K][M] } : T[K] };

it("the plan store holds exactly its three operations and the account delete's one, and Store delegates the three with the same signatures", () => {
  expectTypeOf<keyof PlannedAgentStore>().toEqualTypeOf<keyof PlanOperations | keyof AccountDeleteOperations>();
  expectTypeOf<Pick<PlannedAgentStore, keyof PlanOperations>>().toEqualTypeOf<PlanOperations>();
  expectTypeOf<Pick<PlannedAgentStore, keyof AccountDeleteOperations>>().toEqualTypeOf<AccountDeleteOperations>();
  expectTypeOf<'forgetAgentTodos' extends keyof Store ? true : false>().toEqualTypeOf<false>();
  expectTypeOf<Pick<Store, keyof PlanOperations>>().toEqualTypeOf<PlanOperations>();
  expectTypeOf<Store['plannedAgents']>().toEqualTypeOf<PlannedAgentStore>();
  // The account's delete reaches the plans through their own store, and only to forget them.
  expectTypeOf<{ [K in keyof OwnerRowStores['plannedAgents']]: OwnerRowStores['plannedAgents'][K] }>().toEqualTypeOf<AccountDeleteOperations>();
  // The shared read stays on Store.
  expectTypeOf<Pick<Store, keyof SharedOperations>>().toEqualTypeOf<SharedOperations>();
});

it("the planned agents service reaches only the plans' three operations and the owner's agents", () => {
  expectTypeOf<Parameters<typeof createPlannedAgents>[0]>().toEqualTypeOf<{ store: PlansStore }>();
  expectTypeOf<Flat<PlansStore>>().toEqualTypeOf<Flat<{ plannedAgents: PlanOperations } & SharedOperations>>();
});

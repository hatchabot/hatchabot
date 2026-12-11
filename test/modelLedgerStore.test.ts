import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, expectTypeOf, it, onTestFinished, vi } from 'vitest';
import type { CapOutcome } from '../src/domain/capOutcome.js';
import type { Agent, AIProfile } from '../src/domain/types.js';
import type { PendingConfirm } from '../src/mgmt/pendingStore.js';
import { createModelChanges, type ModelChangesStore } from '../src/orchestrator/usage/modelChanges.js';
import {
  backfillModelLedger, evaluateModelChanges, fileGuardProposals, recordChange, recordChanges, rightSizeSavings,
} from '../src/orchestrator/usage/modelLedger.js';
import type { RuntimeProvider } from '../src/providers/provider.js';
import type { ModelLedgerStore } from '../src/store/modelLedgerStore.js';
import { Store, type ModelChangeRow, type TokenActionRow } from '../src/store/store.js';

const OWNER = 'user-household';
const DAY = 86_400_000;
const NOW = Date.parse('2026-11-20T12:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();

/** One household machine with an API-key source offering two models, and one agent moved to the cheaper one. */
function household(store: Store): Store {
  store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'This machine', settings: {}, createdAt: 'now' });
  store.insertAIProfile({
    id: 'p1', ownerId: OWNER, name: 'Anthropic API (household)', vendor: 'anthropic', kind: 'api_key',
    model: 'claude-opus-4-8', models: ['claude-haiku-4-5'], secretRef: 'ai/p1', createdAt: 'now',
  });
  store.insertAgent({
    id: 'meals', ownerId: OWNER, name: 'Meal Planner', slug: 'meal-planner', state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1',
    runtimeRef: 'ref-meals', persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now',
  });
  store.setAgentModel('meals', 'claude-haiku-4-5');
  return store;
}

/** Two stores over one database file, as two processes would open it. */
function twoLedgers() {
  const dir = mkdtempSync(join(tmpdir(), 'hb-ledger-'));
  const path = join(dir, 'store.sqlite');
  const first = household(new Store(new Database(path)));
  const second = new Store(new Database(path));
  second.rawDb().pragma('busy_timeout = 0');
  onTestFinished(() => {
    second.rawDb().close();
    first.rawDb().close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { first, second, path };
}

const change = (id: string, at: number, extra: Partial<ModelChangeRow> = {}): ModelChangeRow => ({
  id, agentId: 'meals', ownerId: OWNER, from: 'claude-opus-4-8', to: 'claude-haiku-4-5', at: iso(at),
  by: 'owner', via: 'app', source: 'model', outcome: 'pending', ...extra,
});

/** A change judged worse a day ago, still waiting for the guard's card. */
function worseChange(store: Store): ModelChangeRow {
  const row = change('mc_worse', NOW - 8 * DAY);
  expect(store.addModelChange(row)).toBe(true);
  store.setModelChangeOutcome(row.id, 'worse', undefined, ['failed turns rose'], iso(NOW - DAY));
  return row;
}

const guardOf = (store: Store, id: string) =>
  (store.rawDb().prepare('SELECT guard_proposal_id FROM model_changes WHERE id = ?').get(id) as { guard_proposal_id: string | null }).guard_proposal_id;
const cards = (store: Store) => store.rawDb().prepare('SELECT id FROM mgmt_proposals ORDER BY id').pluck().all() as string[];

/** Run `before` on the other connection just as `first` executes a write whose SQL contains `marker`. */
function interleave(first: Store, marker: string, before: () => void) {
  const db = first.rawDb();
  const prepare = db.prepare.bind(db);
  let ran = 0;
  const hook = vi.spyOn(db, 'prepare').mockImplementation(sql => {
    const statement = prepare(sql);
    if (sql.includes(marker) && !ran) {
      const run = statement.run.bind(statement);
      vi.spyOn(statement, 'run').mockImplementationOnce((...args) => {
        ran++;
        before();
        return run(...args);
      });
    }
    return statement;
  });
  onTestFinished(() => hook.mockRestore());
  return () => ran;
}

it('the guard files no card when another connection claims the change just before its claim', () => {
  const { first, second } = twoLedgers();
  const row = worseChange(first);
  const ran = interleave(first, 'SET guard_proposal_id', () => {
    expect(second.claimModelChangeGuard(row.id, 'c_other')).toBe(true);
  });
  expect(fileGuardProposals({ store: first, now: NOW })).toEqual([]);
  expect(ran()).toBe(1);
  expect(guardOf(second, row.id)).toBe('c_other');
  expect(cards(second)).toEqual([]);
});

it("the guard's claim and its card commit together, as another connection sees them", () => {
  const { first, second } = twoLedgers();
  const row = worseChange(first);
  second.rawDb().exec("CREATE TRIGGER cards_refused BEFORE INSERT ON mgmt_proposals BEGIN SELECT RAISE(ABORT, 'disk is full'); END");
  const events: string[] = [];
  expect(fileGuardProposals({ store: first, now: NOW, log: event => events.push(event) })).toEqual([]);
  expect(events).toEqual(['model.guard_failed']);
  expect(guardOf(second, row.id)).toBeNull();
  expect(cards(second)).toEqual([]);

  second.rawDb().exec('DROP TRIGGER cards_refused');
  const filed = fileGuardProposals({ store: first, now: NOW });
  expect(filed).toHaveLength(1);
  expect(guardOf(second, row.id)).toBe(filed[0]);
  expect(second.getMgmtProposal<PendingConfirm>(filed[0]!)).toMatchObject({
    tool: 'set_model', source: 'guard', resolved: { agentId: 'meals', model: 'claude-opus-4-8', guardOf: row.id },
  });
});

it('a process that ends as the card is written leaves the restart no claim, and the restart files the card', () => {
  const { first, second, path } = twoLedgers();
  const row = worseChange(first);
  // What a restart finds is what was committed at that instant, read by the other connection.
  const atExit = path.replace(/\.sqlite$/, '-at-exit.sqlite');
  const ran = interleave(first, 'INTO mgmt_proposals', () => {
    second.rawDb().exec(`VACUUM INTO '${atExit}'`);
    throw new Error('process ended');
  });
  expect(fileGuardProposals({ store: first, now: NOW })).toEqual([]);
  expect(ran()).toBe(1);
  const restarted = new Store(new Database(atExit));
  onTestFinished(() => { restarted.rawDb().close(); });
  expect(guardOf(restarted, row.id)).toBeNull();
  const filed = fileGuardProposals({ store: restarted, now: NOW });
  expect(filed).toHaveLength(1);
  expect(guardOf(restarted, row.id)).toBe(filed[0]);
});

it('an aborted outer transaction leaves every ledger write unmade for the other connection', () => {
  const { first, second } = twoLedgers();
  const kept = change('mc_kept', NOW - 2 * DAY);
  const old = change('mc_old', NOW - 500 * DAY);
  first.addModelChange(kept);
  first.addModelChange(old);
  const snapshot = () => second.rawDb().prepare('SELECT * FROM model_changes ORDER BY id').all();
  const before = snapshot();
  const ledger = first.modelLedger;
  expect(() => first.transact(() => {
    expect(ledger.addModelChange(change('mc_new', NOW))).toBe(true);
    ledger.setModelChangeOutcome(kept.id, 'worse', { model: 'claude-haiku-4-5' }, ['failed turns rose'], iso(NOW));
    ledger.setModelChangeBefore(kept.id, { model: 'claude-opus-4-8', basis: 'hours' });
    expect(ledger.claimModelChangeGuard(kept.id, 'c_guard')).toBe(true);
    expect(ledger.pruneModelChanges(iso(NOW - 400 * DAY))).toBe(1);
    // Each write is there inside the transaction.
    expect(ledger.getModelChange('mc_new')).toBeDefined();
    expect(ledger.getModelChange(kept.id)).toMatchObject({ outcome: 'worse', before: { basis: 'hours' }, guardProposalId: 'c_guard' });
    expect(ledger.getModelChange(old.id)).toBeUndefined();
    throw new Error('the change it follows failed');
  })).toThrow('the change it follows failed');
  expect(snapshot()).toEqual(before);
  expect(second.getModelChange(kept.id)).toMatchObject({ outcome: 'pending' });
  expect(second.getModelChange(kept.id)?.guardProposalId).toBeUndefined();
  expect(second.getModelChange(old.id)).toBeDefined();
});

/** A set_model card its owner confirmed before the ledger existed, for the agent's model today. */
function confirmedCard(store: Store) {
  store.putMgmtProposal({
    id: 'c_meals', ownerId: OWNER, chatId: 0, fromUserId: 0, messageId: 0, tool: 'set_model',
    resolved: { agentId: 'meals', agentName: 'Meal Planner', model: 'claude-haiku-4-5' },
    summary: 'Set "Meal Planner" model → claude-haiku-4-5', createdAtMs: NOW - 3 * DAY, expiresAtMs: NOW + DAY,
    status: 'pending', source: 'agent', note: 'Mostly short replies',
  } as PendingConfirm);
  store.resolveMgmtProposal('c_meals', 'confirmed', NOW - 2 * DAY);
  store.setMgmtProposalOutcome('c_meals', '✅ Set "Meal Planner" model → claude-haiku-4-5');
}

it('the start-up backfill records a card once when another connection backfills between its check and its insert', () => {
  const { first, second } = twoLedgers();
  confirmedCard(first);
  const ran = interleave(first, 'INTO model_changes', () => {
    expect(backfillModelLedger(second, NOW)).toBe(1);
  });
  expect(backfillModelLedger(first, NOW)).toBe(0);
  expect(ran()).toBe(1);
  expect(second.listModelChanges({ agentId: 'meals' })).toEqual([
    expect.objectContaining({ id: 'mcb_c_meals', to: 'claude-haiku-4-5', via: 'backfill', proposalId: 'c_meals' }),
  ]);
});

it('the start-up backfill records nothing for a card whose change was recorded live, so the switch is in the ledger once', () => {
  const store = household(new Store(new Database(':memory:')));
  confirmedCard(store);
  // The route recorded the change as the card was confirmed (requestLedger.ts ledgerMeta), under an id of its own.
  const live = recordChange(store, {
    agentId: 'meals', from: 'claude-opus-4-8', to: 'claude-haiku-4-5', profileId: 'p1',
    by: 'agent', via: 'proposal', source: 'model', proposalId: 'c_meals', why: 'Mostly short replies',
  }, NOW - 2 * DAY);
  expect(live?.id).toMatch(/^mc_/);
  expect(backfillModelLedger(store, NOW)).toBe(0);
  expect(store.listModelChanges({ agentId: 'meals' }).map(r => r.id)).toEqual([live!.id]);
  expect(store.getModelChange('mcb_c_meals')).toBeUndefined();
});

it('after a restart the backfill finds its rows and the guard its claim, so nothing is recorded or filed twice', () => {
  const { first, path } = twoLedgers();
  confirmedCard(first);
  const row = worseChange(first);
  expect(backfillModelLedger(first, NOW)).toBe(1);
  const filed = fileGuardProposals({ store: first, now: NOW });
  expect(filed).toHaveLength(1);
  const rows = first.rawDb().prepare('SELECT * FROM model_changes ORDER BY id').all();
  first.rawDb().close();

  const restarted = new Store(new Database(path));
  onTestFinished(() => { restarted.rawDb().close(); });
  expect(backfillModelLedger(restarted, NOW)).toBe(0);
  expect(fileGuardProposals({ store: restarted, now: NOW })).toEqual([]);
  expect(restarted.rawDb().prepare('SELECT * FROM model_changes ORDER BY id').all()).toEqual(rows);
  expect(guardOf(restarted, row.id)).toBe(filed[0]);
  expect(cards(restarted)).toEqual(['c_meals', filed[0]].sort());
});

/** The ledger's row, written out here rather than taken from the store. */
interface ExpectedChange {
  id: string; agentId: string; ownerId: string; from?: string; to: string; profileId?: string; at: string;
  by: 'owner' | 'agent' | 'hatchabot';
  via: 'app' | 'api' | 'proposal' | 'guard' | 'backfill' | 'budget' | 'recommendation';
  source: string; why?: string; proposalId?: string; approx?: boolean; before?: unknown; after?: unknown;
  outcome: 'pending' | 'kept-ok' | 'worse' | 'not-enough-data'; outcomeAt?: string; reasons?: string[]; guardProposalId?: string;
}

interface LedgerOperations {
  addModelChange(change: ExpectedChange): boolean;
  listModelChanges(opts?: { ownerId?: string; agentId?: string; outcomes?: string[]; sinceIso?: string; unguarded?: boolean; limit?: number }): ExpectedChange[];
  getModelChange(id: string): ExpectedChange | undefined;
  nextModelChange(id: string): ExpectedChange | undefined;
  modelChangeForProposal(proposalId: string): ExpectedChange | undefined;
  setModelChangeOutcome(id: string, outcome: string, after: unknown, reasons: string[], at: string): void;
  setModelChangeBefore(id: string, before: unknown): void;
  claimModelChangeGuard(id: string, proposalId: string): boolean;
  pruneModelChanges(beforeIso: string): number;
}

/** What deleting an account asks of the ledger (OWNER_CLEANUP, src/store/ownerCleanup.ts): Store does not offer it. */
interface AccountDeleteOperations {
  forgetOwnerChanges(ownerId: string): number;
}

/** The shared Store operations the ledger's functions read beside it, each written out here. */
interface SharedOperations {
  getAgent(id: string): Agent | undefined;
  getAIProfile(id: string): AIProfile | undefined;
  modelProfiles(agentIds: string[]): Map<string, { profile: unknown; at: string }>;
  listAllActiveAgents(): Agent[];
  listAIProfiles(ownerId: string): AIProfile[];
  listAgents(ownerId: string): Agent[];
  listTokenActions(opts?: { ownerId?: string; agentId?: string; limit?: number }): TokenActionRow[];
  getContextCap(agentId: string): { tokens?: number; appliedModel?: string; appliedAt?: string; setAt: string } | undefined;
  afterCommit(effect: () => void): void;
  transact<T>(fn: () => T, mode?: 'deferred' | 'immediate'): T;
  listMgmtProposals<T>(ownerId: string, nowMs: number): Array<T & { status: string; outcome?: string; resolvedAtMs?: number }>;
  putMgmtProposal(rec: { id: string; ownerId: string; status: string; createdAtMs: number; expiresAtMs: number }): void;
  confirmedModelProposals(): Array<{ id: string; ownerId: string; record: unknown; outcome?: string; resolvedAtMs?: number }>;
}

/** A store type as one flat object, its ledger flattened too, so an intersection compares by its members. */
type Flat<T> = { [K in keyof T]: K extends 'modelLedger' ? { [M in keyof T[K]]: T[K][M] } : T[K] };
type Expected<L extends keyof LedgerOperations, S extends keyof SharedOperations = never> =
  Flat<{ modelLedger: Pick<LedgerOperations, L> } & Pick<SharedOperations, S>>;
type StoreOf<F extends (...args: never[]) => unknown> = Flat<Parameters<F>[0]>;
type Shape<T> = { [K in keyof T]: T[K] };

it("the ledger store holds exactly the ledger operations and the account delete's one, and Store delegates the ledger's with the same signatures", () => {
  // model_changes alone: the management cards' read of their own table stays on Store.
  expectTypeOf<'confirmedModelProposals' extends keyof ModelLedgerStore ? true : false>().toEqualTypeOf<false>();
  expectTypeOf<Pick<Store, 'confirmedModelProposals'>>().toEqualTypeOf<Pick<SharedOperations, 'confirmedModelProposals'>>();
  expectTypeOf<ModelChangeRow>().toEqualTypeOf<ExpectedChange>();
  expectTypeOf<keyof ModelLedgerStore>().toEqualTypeOf<keyof LedgerOperations | keyof AccountDeleteOperations>();
  expectTypeOf<Pick<ModelLedgerStore, keyof AccountDeleteOperations>>().toEqualTypeOf<AccountDeleteOperations>();
  expectTypeOf<'forgetOwnerChanges' extends keyof Store ? true : false>().toEqualTypeOf<false>();
  expectTypeOf<Pick<ModelLedgerStore, keyof LedgerOperations>>().toEqualTypeOf<LedgerOperations>();
  expectTypeOf<Pick<Store, keyof LedgerOperations>>().toEqualTypeOf<LedgerOperations>();
  expectTypeOf<Store['modelLedger']>().toEqualTypeOf<ModelLedgerStore>();
});

it("each of the ledger's functions takes only its ledger operations and the shared reads it needs", () => {
  expectTypeOf<StoreOf<typeof recordChange>>().toEqualTypeOf<Expected<'addModelChange', 'getAgent' | 'modelProfiles'>>();
  expectTypeOf<StoreOf<typeof recordChanges>>().toEqualTypeOf<Expected<'addModelChange', 'getAgent' | 'getAIProfile' | 'modelProfiles'>>();
  expectTypeOf<StoreOf<typeof evaluateModelChanges>>().toEqualTypeOf<
    Expected<'listModelChanges' | 'nextModelChange' | 'setModelChangeBefore' | 'setModelChangeOutcome', 'modelProfiles'>>();
  expectTypeOf<StoreOf<typeof rightSizeSavings>>().toEqualTypeOf<
    Expected<'listModelChanges', 'modelProfiles' | 'getAIProfile' | 'getAgent' | 'listAllActiveAgents'>>();
  expectTypeOf<StoreOf<typeof backfillModelLedger>>().toEqualTypeOf<
    Expected<'modelChangeForProposal' | 'getModelChange' | 'listModelChanges' | 'addModelChange',
      'confirmedModelProposals' | 'modelProfiles' | 'getAgent' | 'getAIProfile'>>();
  type Guard = Parameters<typeof fileGuardProposals>[0];
  expectTypeOf<Shape<Omit<Guard, 'store'>>>().toEqualTypeOf<{
    push?: (ownerId: string, headline: string, detail?: string) => void;
    log?: (event: string, detail: Record<string, unknown>) => void;
    now?: number;
  }>();
  expectTypeOf<Flat<Guard['store']>>().toEqualTypeOf<Expected<'listModelChanges' | 'claimModelChangeGuard',
    'getAgent' | 'getAIProfile' | 'listMgmtProposals' | 'transact' | 'putMgmtProposal'>>();
});

it('the model changes service reaches only its ledger operations and shared reads, and hands the store on unopened', () => {
  type Deps = Parameters<typeof createModelChanges>[0];
  type LogLine = (detail: object, msg: string) => void;
  expectTypeOf<Flat<ModelChangesStore>>().toEqualTypeOf<Expected<
    'listModelChanges' | 'nextModelChange' | 'setModelChangeBefore' | 'setModelChangeOutcome' | 'pruneModelChanges'
    | 'modelChangeForProposal' | 'getModelChange' | 'addModelChange',
    'listAIProfiles' | 'listAgents' | 'listAllActiveAgents' | 'listTokenActions' | 'getAgent' | 'getAIProfile' | 'modelProfiles'
    | 'getContextCap' | 'afterCommit' | 'confirmedModelProposals'>>();
  expectTypeOf<Deps['store']>().toEqualTypeOf<ModelChangesStore>();
  expectTypeOf<Shape<Omit<Deps, 'store' | 'syncContextCap'>>>().toEqualTypeOf<{
    log: { info: LogLine; warn: LogLine };
    providerFor: (hostId: string) => RuntimeProvider;
    trace: (agentId?: string) => (event: string, detail: Record<string, unknown>) => void;
  }>();
  expectTypeOf<Parameters<Deps['syncContextCap']>>().toEqualTypeOf<[
    { store: ModelChangesStore; provider: RuntimeProvider; log?(e: string, d: Record<string, unknown>): void }, Agent, string,
  ]>();
  expectTypeOf<ReturnType<Deps['syncContextCap']>>().toEqualTypeOf<Promise<CapOutcome>>();
});

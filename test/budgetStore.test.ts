import { expect, expectTypeOf, it, onTestFinished, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import {
  Store, type AgentHoldKind, type BudgetPauseRow, type BudgetRow, type ModelChangeRow,
  type OperationRow, type SpendAlertRow, type TokenActionRow,
} from '../src/store/store.js';
import type { BudgetStore } from '../src/store/budgetStore.js';
import type { Agent, AgentState, AIProfile, Channel, LocalAccount } from '../src/domain/types.js';
import type { ModelApplied } from '../src/domain/sourceRules.js';
import type { RuntimeProvider } from '../src/providers/provider.js';
import type { AppShutdown } from '../src/util/appShutdown.js';
import type { createMonthlyBudgets } from '../src/orchestrator/usage/monthlyBudgets.js';
import { beginOperation, oweStart, startOwedIn } from '../src/orchestrator/coordination/operations.js';
import { recordCutOffPauses, startedOverCutOffPause, type runBudgets, type pausedReplySweep } from '../src/orchestrator/usage/budgets.js';
import { quietOperations } from './helpers/quietOperations.js';

const month = '2026-10';
const at = '2026-10-08T12:00:00Z';

/** Independent connections to one temporary database, including across a restart. */
function budgetDatabase() {
  const dir = mkdtempSync(join(tmpdir(), 'hb-budget-'));
  const path = join(dir, 'budget.sqlite');
  const connections: Database.Database[] = [];
  onTestFinished(() => {
    for (const db of connections) if (db.open) db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return () => {
    const db = new Database(path);
    connections.push(db);
    return db;
  };
}

it.each([
  ['start cancellation', 'BEFORE UPDATE ON operations'],
  ['pause hold deletion', "BEFORE DELETE ON agent_holds WHEN OLD.kind = 'budget-pause'"],
])('reopens an interrupted pause recovery after %s fails and cancels the outstanding start on retry', (step, when) => {
  const connect = budgetDatabase();
  const db = connect();
  const store = new Store(db);
  const id = 'agent';
  store.insertAgent({ id, name: 'Kitchen', slug: 'kitchen', ownerId: 'owner', aiProfileId: 'source', hostId: 'host',
    state: 'STOPPED', persona: '', sharedMemory: true, createdAt: at, updatedAt: at });
  const op = beginOperation(quietOperations(store), 'adopt-workspace', id, { wasRunning: true });
  oweStart(store, op.id);
  op.done('Adopted the workspace.');
  const owed = startOwedIn(store.getOperation(op.id)!);
  expect(owed).toBeDefined();
  const intent = JSON.stringify({ month, scope: id, at });
  store.setAgentHold(id, 'budget-pause', intent);
  db.exec(`CREATE TEMP TRIGGER interrupt_recovery ${when}
    BEGIN SELECT RAISE(ABORT, '${step} interrupted'); END`);

  expect(() => recordCutOffPauses(store)).toThrow(`${step} interrupted`);
  db.close();
  const next = new Store(connect());
  expect(next.agentHold(id, 'budget-pause')).toBe(intent);
  expect(next.getBudgetPause(id, month)).toBeUndefined();
  expect(startOwedIn(next.getOperation(op.id)!)).toBe(owed);
  const pauseEvents = () => next.listEvents([id]).filter(e => e.event === 'budget.paused');
  expect(pauseEvents()).toEqual([]);

  recordCutOffPauses(next);
  expect(next.getBudgetPause(id, month)).toMatchObject({ scope: id, kind: 'pause', pausedAt: at });
  expect(next.agentHold(id, 'budget-pause')).toBeUndefined();
  expect(startOwedIn(next.getOperation(op.id)!)).toBeUndefined();
  expect(next.operationsOwingStart()).toEqual([]);
  recordCutOffPauses(next);
  expect(pauseEvents()).toMatchObject([{ detail: { agentId: id, scope: 'agent', afterRestart: true } }]);
});

it.each([
  ['hold deletion', 'BEFORE DELETE ON agent_holds'],
  ['pause write', 'BEFORE INSERT ON budget_pauses'],
  ['owner resume', 'BEFORE UPDATE OF resumed_at ON budget_pauses'],
])('retries a cut-off budget stop if the %s fails while recording the owner’s start', (_step, when) => {
  const db = new Database(':memory:');
  const store = new Store(db);
  const intent = JSON.stringify({ month, scope: 'machine', at });
  store.setAgentHold('agent', 'budget-pause', intent);
  db.exec(`CREATE TEMP TRIGGER interrupt_start ${when}
    BEGIN SELECT RAISE(ABORT, 'owner start interrupted'); END`);

  expect(() => startedOverCutOffPause(store, 'agent', at)).toThrow('owner start interrupted');
  expect(store.agentHold('agent', 'budget-pause')).toBe(intent);
  expect(store.getBudgetPause('agent', month)).toBeUndefined();

  db.exec('DROP TRIGGER interrupt_start');
  expect(startedOverCutOffPause(store, 'agent', at)).toBe(month);
  expect(store.getBudgetPause('agent', month)).toMatchObject({ scope: 'machine', resumedBy: 'owner', resumedAt: at });
  expect(store.agentHold('agent', 'budget-pause')).toBeUndefined();
});

it('only the first mark claims a threshold, and only the matching open switch can be dropped', () => {
  const store = new Store(new Database(':memory:'));
  expect(store.addBudgetMark('agent', month, 100, 12, at)).toBe(true);
  expect(store.addBudgetMark('agent', month, 100, 12, 'later')).toBe(false);
  expect(store.budgetMark('agent', month, 100, 12)).toEqual({ at });

  const cheaper = { fromModel: null, toModel: 'small' };
  store.addBudgetPause('agent', month, 'machine', at, cheaper);
  store.dropCheaperPause('agent', month, 'agent');
  expect(store.getBudgetPause('agent', month)).toMatchObject({ scope: 'machine', kind: 'cheaper' });
  store.resumeBudgetPause('agent', month, at, 'owner');
  store.dropCheaperPause('agent', month, 'machine');
  expect(store.getBudgetPause('agent', month)?.resumedBy).toBe('owner');

  store.addBudgetPause('agent', month, 'machine', at);
  store.dropCheaperPause('agent', month, 'machine');
  expect(store.getBudgetPause('agent', month)?.kind).toBe('pause');
  store.addBudgetPause('agent', month, 'machine', at, cheaper);
  store.dropCheaperPause('agent', month, 'machine');
  expect(store.getBudgetPause('agent', month)).toBeUndefined();
});

it('prunes old notices and completed pauses while keeping the work to resume and its cost history', () => {
  const store = new Store(new Database(':memory:'));
  const next = '2026-11';
  const day = '2026-10-08';
  store.setCostDays('paused', new Map([[day, 12]]));
  for (const m of [month, next]) {
    store.addBudgetMark('paused', m, 100, 12, at);
    store.setSpendAlertState('paused', m, 3, 4, at);
    store.addBudgetPause('finished', m, 'machine', at);
    store.resumeBudgetPause('finished', m, at, 'owner');
  }
  store.addBudgetPause('paused', month, 'machine', at);
  const switchModels = { fromModel: 'original', toModel: 'small' };
  store.addBudgetPause('switched', month, 'machine', at, switchModels);

  const pruned = store.pruneBudgetMarks(next);
  expect(store.openCheaperPause('switched')).toMatchObject({ month, scope: 'machine', ...switchModels });
  expect(pruned).toBe(2);
  expect(store.pruneSpendAlertState(next)).toBe(1);
  expect(store.budgetMark('paused', month, 100, 12)).toBeUndefined();
  expect(store.spendAlertState('paused', month)).toBeUndefined();
  expect(store.getBudgetPause('finished', month)).toBeUndefined();
  expect(store.budgetMark('paused', next, 100, 12)).toEqual({ at });
  expect(store.spendAlertState('paused', next)?.kTold).toBe(4);
  expect(store.getBudgetPause('finished', next)?.resumedBy).toBe('owner');
  expect(store.openBudgetPauses('paused')).toMatchObject([{ month, scope: 'machine' }]);
  expect(store.costBetween(day, day).get('paused')).toBe(12);
});

/** Give the competing connection the last write after any preliminary reads. */
function beforeNextWrite(db: Database.Database, compete: () => void) {
  const prepare = db.prepare.bind(db);
  const hook = vi.spyOn(db, 'prepare').mockImplementation((sql: string) => {
    const statement = prepare(sql);
    if (!statement.readonly) {
      const run = statement.run.bind(statement);
      vi.spyOn(statement, 'run').mockImplementationOnce((...args) => {
        hook.mockRestore();
        compete();
        return run(...args);
      });
    }
    return statement;
  });
  onTestFinished(() => hook.mockRestore());
}

it.each(['another scope', 'owner resume', 'conversion to stop'] as const)(
  'dropping a switch preserves a concurrent %s', (change) => {
    const connect = budgetDatabase();
    const db = connect();
    const store = new Store(db);
    const other = new Store(connect());
    const scope = 'agent';
    const cheaper = { fromModel: 'original', toModel: 'small' };
    store.addBudgetPause('agent', month, scope, at, cheaper);
    let winner: ReturnType<Store['getBudgetPause']>;
    beforeNextWrite(db, () => {
      if (change === 'another scope') other.addBudgetPause('agent', month, 'machine', at, cheaper);
      if (change === 'owner resume') other.resumeBudgetPause('agent', month, at, 'owner');
      if (change === 'conversion to stop') other.addBudgetPause('agent', month, scope, at);
      winner = other.getBudgetPause('agent', month);
    });
    store.budgets.dropCheaperPause('agent', month, scope);
    expect(winner).toBeDefined();
    expect(store.getBudgetPause('agent', month)).toEqual(winner);
  },
);

it('the threshold claimant that loses a concurrent insert returns false and preserves the winning timestamp', () => {
  const connect = budgetDatabase();
  const db = connect();
  const store = new Store(db);
  const other = new Store(connect());
  const wonAt = '2026-10-08T11:59:59Z';
  beforeNextWrite(db, () => {
    expect(other.addBudgetMark('agent', month, 100, 12, wonAt)).toBe(true);
  });
  expect(store.budgets.addBudgetMark('agent', month, 100, 12, at)).toBe(false);
  expect(store.budgetMark('agent', month, 100, 12)).toEqual({ at: wonAt });
});

type PassLedger = 'closeBudgetPause' | 'addBudgetMark' | 'markBudgetTold' | 'budgetMark' | 'dropBudgetMarks' | 'pruneBudgetMarks' | 'addBudgetPause'
  | 'spendAlertState' | 'setSpendAlertState' | 'pruneSpendAlertState';
interface PassSupport {
  listAllActiveAgents(): Agent[];
  getAgent(id: string): Agent | undefined;
  /** The account the machine's 100% message names, beside the agent with most of the month (HB-2025). */
  localAccount(id: string): LocalAccount | undefined;
  emailForOwner(ownerId: string): string | undefined;
  getAIProfile(id: string): AIProfile | undefined;
  modelProfiles(agentIds: string[]): Map<string, { profile: unknown; at: string }>;
  setCostDays(agentId: string, days: Map<string, number>, partialDay?: string, unpriced?: Map<string, number>): void;
  pruneCostDays(beforeDay: string): number;
  /** Where an agent that came from a copy starts to count, and what an older release filed from before (HB-2169). */
  usage: { importedAt(agentIds: string[]): Map<string, string>; dropUseBefore(agentId: string, day: string, hour: string): void };
  costBetween(fromDay: string, toDay: string, agentIds?: string[]): Map<string, number>;
  usageCursor(agentId: string): { lastTs: string; lastOk?: string; lastLimited?: string; lastOkProfile?: string } | undefined;
  setHibernated(agentId: string, at: string | null, mark?: number): void;
  setAgentState(id: string, next: AgentState, reason?: string): Agent;
  listOperations(agentIds: string[], limit?: number, opts?: { exceptKinds?: readonly string[] }): OperationRow[];
  listBudgets(): BudgetRow[];
  getBudget(scope: string): BudgetRow | undefined;
  getBudgetPause(agentId: string, month: string): BudgetPauseRow | undefined;
  listBudgetPauses(opts?: { open?: boolean; month?: string }): BudgetPauseRow[];
  openBudgetPauses(agentId: string): BudgetPauseRow[];
  listSpendAlerts(): SpendAlertRow[];
  getSpendAlert(scope: string): SpendAlertRow | undefined;
  resumeBudgetPause(agentId: string, month: string, at: string, by: string): void;
  retagBudgetPause(agentId: string, month: string, from: string, to: string): boolean;
  setAgentHold(agentId: string, kind: AgentHoldKind, value: string): void;
  agentHold(agentId: string, kind: AgentHoldKind): string | undefined;
  agentHolds(kind: AgentHoldKind): Array<{ agentId: string; value: string; at: string }>;
  clearAgentHold(agentId: string, kind: AgentHoldKind, onlyIf?: string): boolean;
  transact<T>(fn: () => T, mode?: 'deferred' | 'immediate'): T;
  recordEvent(agentId: string, event: string, detail?: Record<string, unknown>, keep?: number): void;
  operationsOwingStart(): OperationRow[];
  getOperation(id: string): OperationRow | undefined;
  updateOperation(id: string, patch: Partial<Pick<OperationRow,
    'step' | 'stepAt' | 'status' | 'outcome' | 'recovery' | 'params' | 'bootId' | 'finishedAt'>>): OperationRow | undefined;
}
interface ReplySupport extends Pick<PassSupport, 'getAgent' | 'listBudgetPauses'> {
  listChannelsForAgent(agentId: string): Channel[];
}
interface MonthlySupport extends PassSupport, ReplySupport {
  unpricedBetween(fromDay: string, toDay: string, agentIds?: string[]): Map<string, number>;
  setBudget(scope: string, ownerId: string, usd: number | null, atLimit: 'warn' | 'pause' | 'cheaper', at: string, by?: string): void;
  setSpendAlert(scope: string, ownerId: string, step: number | null, at: string, by?: string): void;
  addTokenAction(action: TokenActionRow): void;
  setAgentModel(id: string, model: string | null, opts?: { hatchabot?: boolean; apply?: boolean | string }): void;
  modelGeneration(id: string): number;
  openCheaperPause(agentId: string): BudgetPauseRow | undefined;
}
type Log = (event: string, detail: Record<string, unknown>) => void;
type Switch = { scope: string; month: string };
type ModelChange = { from: string | null; to: string };
interface ExpectedBudgetLedger {
  closeBudgetPause(row: BudgetPauseRow, at: string, by: string): boolean;
  addBudgetMark(scope: string, month: string, level: number, usd: number, at: string): boolean;
  markBudgetTold(scope: string, month: string, level: number, usd: number, at: string): void;
  budgetMark(scope: string, month: string, level: number, usd: number): { at: string; toldAt?: string } | undefined;
  dropBudgetMarks(scope: string, month: string, spent: number, usd: number): void;
  pruneBudgetMarks(beforeMonth: string): number;
  addBudgetPause(agentId: string, month: string, scope: string, at: string,
    cheaper?: { fromModel: string | null; toModel: string }, opts?: { alreadyStopped?: boolean }): void;
  dropCheaperPause(agentId: string, month: string, scope: string): void;
  spendAlertState(scope: string, month: string): { stepUsd: number; kTold: number; toldAt?: string; kFailed?: number } | undefined;
  setSpendAlertState(scope: string, month: string, stepUsd: number, kTold: number, toldAt: string | null, kFailed?: number): void;
  pruneSpendAlertState(beforeMonth: string): number;
  setBudgetPauseReplies(agentId: string, month: string, replies: Record<string, { u: number; at: number }>): void;
  disownBudgetPause(agentId: string): boolean;
}
type ExpectedStore<Support, Ledger extends keyof ExpectedBudgetLedger> =
  Support & { budgets: Pick<ExpectedBudgetLedger, Ledger> };
type Shape<T> = { [K in keyof T]: T[K] };
type StorageShape<T extends { budgets: object }> = { [K in keyof T]: K extends 'budgets' | 'modelLedger' | 'usage' ? Shape<T[K]> : T[K] };
type DepsWithStore<T extends { store: { budgets: object } }> = { [K in keyof T]: K extends 'store' ? StorageShape<T['store']> : T[K] };

it('budget services receive exactly their ledger operations, supporting store operations and callbacks', () => {
  type Pass = {
    store: ExpectedStore<PassSupport, PassLedger>;
    tell(ownerId: string, agent: Agent, text: string): Promise<boolean>;
    pause(agent: Agent): Promise<boolean>;
    resume(agent: Agent, authorized: (at?: 'rebuilt') => boolean, pause: BudgetPauseRow): Promise<boolean>;
    downgrade?(agent: Agent, hold: (from: string | null, to: string) => void, made: Switch): Promise<ModelChange | undefined>;
    restoreModel?(agent: Agent, pin: string | null, claimForPause?: (pin: string | null) => boolean): Promise<boolean>;
    reapplyCheaper?(agent: Agent, model: string | null, made: Switch): Promise<boolean | 'settled'>;
    isBusy(agentId: string): boolean;
    afterStart?(agentId: string): void;
    settledWithoutMark?(agentId: string): void;
    runtimePhase?(agent: Agent): Promise<Awaited<ReturnType<RuntimeProvider['status']>>['phase']>;
    log?: Log;
    info?(detail: Record<string, unknown>, event: string): void;
    warn?: Log;
    tz?: string;
  };
  type Reply = {
    store: ExpectedStore<ReplySupport, 'setBudgetPauseReplies'>;
    secretOf(ref: string): Promise<string>;
    fetchImpl?: typeof fetch;
    log?: Log;
    tz?: string;
  };
  type Monthly = {
    store: ExpectedStore<MonthlySupport, PassLedger | 'setBudgetPauseReplies' | 'disownBudgetPause' | 'dropCheaperPause'>
      & { modelLedger: { addModelChange(change: ModelChangeRow, opts?: { oncePerProposal?: boolean }): boolean } };
    shutdown?: AppShutdown;
    providerFor: (hostId: string) => RuntimeProvider;
    trace: (agentId?: string) => Log;
    tell: (ownerId: string, agent: Agent, text: string) => Promise<boolean>;
    chatReaches: (ownerId: string, agentId?: string) => boolean;
    secretOf: (ref: string) => Promise<string>;
    inFlight: (agentId: string) => boolean;
    startStopped: (agent: Agent, opts: { authorized: (at?: 'rebuilt') => boolean; pause: BudgetPauseRow }) => Promise<{ ok: boolean; rebuilding?: boolean }>;
    afterStart?: (agentId: string) => void;
    settledWithoutMark?: (agentId: string) => void;
    applyModelToRuntime: (agentId: string) => Promise<ModelApplied>;
    subscriptionRuntimeProblem: (agent: Agent, profile: AIProfile, model: string | null | undefined) => Promise<string | undefined>;
    log?: { info(detail: Record<string, unknown>, event: string): void };
    warn: (detail: Record<string, unknown>, msg: string) => void;
    pausedReplyEveryMs: number;
    bootStatusMs?: number;
  };
  expectTypeOf<DepsWithStore<Parameters<typeof runBudgets>[0]>>().toEqualTypeOf<DepsWithStore<Pass>>();
  expectTypeOf<DepsWithStore<Parameters<typeof pausedReplySweep>[0]>>().toEqualTypeOf<DepsWithStore<Reply>>();
  expectTypeOf<DepsWithStore<Parameters<typeof createMonthlyBudgets>[0]>>().toEqualTypeOf<DepsWithStore<Monthly>>();
  expectTypeOf<keyof BudgetStore>().toEqualTypeOf<PassLedger | 'setBudgetPauseReplies' | 'disownBudgetPause' | 'dropCheaperPause'>();
});

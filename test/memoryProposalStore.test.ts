import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, expectTypeOf, it, onTestFinished, vi } from 'vitest';
import type { Agent } from '../src/domain/types.js';
import type { AgentTurns } from '../src/orchestrator/consult/consults.js';
import { TurnRefused } from '../src/orchestrator/files/coreFileTurns.js';
import { autoSnapshot, captureSnapshot } from '../src/orchestrator/files/snapshots.js';
import { createProposals, type Proposals, type ProposalsStore } from '../src/orchestrator/memory/proposals.js';
import type { RuntimeProvider } from '../src/providers/provider.js';
import type { MemoryProposalStore } from '../src/store/memoryProposalStore.js';
import { Store, type OperationRow, type SnapshotParams, type StoredSnapshot } from '../src/store/store.js';

/**
 * A child's lesson waiting on its master (src/orchestrator/memory/proposals.ts),
 * held across two connections to one database, as two processes would open
 * it, and across a restart: a claim, a dismissal, a merge's finish and a
 * failed merge's reopen each change the proposal only while it is in the
 * state they were asked about, and a merge a crash cut off is waiting again
 * at the next start. A merge whose finish changed nothing answers a
 * conflict (HB-1719). A distillation's count and look at its master under
 * the writer lock, in one step with its insert, are test/memoryService.test.ts's
 * (its world answers the child's turn).
 */
const OWNER = 'user-household';
const LESSON = '## Ask for the meter reading first\nA visit booked without it is often wasted.';

/** A master and the copy made from it, with one lesson from the copy waiting on the master. */
function household(store: Store): Store {
  store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'This machine', settings: {}, createdAt: 'now' });
  store.insertAIProfile({
    id: 'p1', ownerId: OWNER, name: 'Anthropic API (household)', vendor: 'anthropic', kind: 'api_key',
    model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now',
  });
  for (const [id, name] of [['maint', 'Home Maintenance'], ['garden', 'Garden Notes']] as const) {
    store.insertAgent({
      id, ownerId: OWNER, name, slug: id, state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1',
      runtimeRef: `ref-${id}`, persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now',
    });
  }
  store.setAgentParent('garden', 'maint');
  lesson(store, 'lesson');
  return store;
}

function lesson(store: Store, id: string) {
  store.insertProposal({ id, masterAgentId: 'maint', childAgentId: 'garden', childName: 'Garden Notes', text: LESSON });
}

/** Two stores over one database file, as two processes would open it. */
function twoStores() {
  const dir = mkdtempSync(join(tmpdir(), 'hb-proposals-'));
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

const statusOf = (store: Store, id: string) =>
  (store.rawDb().prepare('SELECT status FROM agent_proposals WHERE id = ?').get(id) as { status: string } | undefined)?.status;
const rows = (store: Store) => store.rawDb().prepare('SELECT * FROM agent_proposals ORDER BY id').all();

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

const FILES_HELD = 'Its files are being changed: try again shortly.';
const UNSETTLED = "Its text is in the master's playbook, but the proposal was put back to waiting while it merged (another Hatchabot started on this data): merge it again to settle it (its text is not added twice), or dismiss it.";

/**
 * The proposals service over one store, as the memory service builds it at
 * its start. What the master's files turn does is `filesTurn`'s: by default
 * it is held elsewhere, so a merge that claimed its proposal is refused
 * there; one that resolves without running the write stands for a write
 * that landed. `fileTurns` says a merge got that far.
 */
function proposalsOver(store: Store, filesTurn: (agentId: string) => Promise<unknown> = async () => {
  throw new TurnRefused(409, FILES_HELD);
}) {
  const fileTurns: string[] = [];
  const proposals = createProposals({
    store,
    providerFor: () => { throw new Error('no runtime is reached here'); },
    trace: () => () => {},
    turns: { inFlight: () => false, take: () => () => {} },
    withCoreFilesTurn: <T>(agentId: string) => { fileTurns.push(agentId); return filesTurn(agentId) as Promise<T>; },
    freshRunning: () => { throw new Error('no runtime is reached here'); },
    askTimeoutMs: 1000,
  });
  return { proposals, fileTurns };
}

for (const other of ['dismissed', 'merging'] as const) {
  it(`a merge refuses a lesson another connection left ${other} just before its claim, and leaves it so`, async () => {
    const { first, second } = twoStores();
    const { proposals, fileTurns } = proposalsOver(first);
    const [waiting] = first.listProposals('maint');
    const ran = interleave(first, 'SET status = ?', () => {
      expect(second.resolveProposal('maint', 'lesson', other)).toBe(true);
    });
    expect(await proposals.merge(first.getAgent('maint')!, waiting!)).toEqual({ ok: false, status: 404, error: 'No such pending proposal.' });
    expect(ran()).toBe(1);
    expect(fileTurns).toEqual([]);
    expect(statusOf(second, 'lesson')).toBe(other);
  });
}

it("a dismissal another connection's merge claimed just before leaves the claim, and that merge finishes it as merged", () => {
  const { first, second } = twoStores();
  const { proposals } = proposalsOver(first);
  const ran = interleave(first, 'SET status = ?', () => {
    expect(second.resolveProposal('maint', 'lesson', 'merging')).toBe(true);
  });
  // The route's Dismiss, once it found the lesson waiting.
  expect(proposals.dismiss(first.getAgent('maint')!, 'lesson')).toBe(false);
  expect(ran()).toBe(1);
  expect(statusOf(second, 'lesson')).toBe('merging');
  second.finishProposalMerge('maint', 'lesson');
  expect(statusOf(first, 'lesson')).toBe('merged');
});

it("a merge's finish changes only its own claim: its lesson another process's start put back stays waiting, and that process's merge of another lesson stays under way", async () => {
  const { first, second } = twoStores();
  // Built first: its start puts back any claim, which would undo what follows.
  const { proposals, fileTurns } = proposalsOver(first, async () => {
    // While the write runs: another process starts, puts the claims back, and its merge claims the other lesson.
    expect(second.reopenInterruptedMerges()).toBe(1);
    expect(second.resolveProposal('maint', 'other', 'merging')).toBe(true);
    // The write lands (the turn ends without anything else to do here).
  });
  lesson(first, 'other');
  const mine = first.listProposals('maint').find((p) => p.id === 'lesson')!;
  // Its answer comes from what its finish found, which changed nothing: a conflict, not "merged" (HB-1719).
  expect(await proposals.merge(first.getAgent('maint')!, mine)).toEqual({ ok: false, status: 409, error: UNSETTLED });
  expect(fileTurns).toEqual(['maint']);
  expect(statusOf(second, 'lesson')).toBe('pending');
  expect(statusOf(second, 'other')).toBe('merging');
});

it('a failed merge reopens only its own claim: its lesson another process merged meanwhile stays merged, and that process\'s merge of another lesson stays under way', async () => {
  const { first, second } = twoStores();
  // Built first: its start puts back any claim, which would undo what follows.
  const { proposals, fileTurns } = proposalsOver(first, async () => {
    // While the write is held: another process puts this claim back, merges the lesson itself, and the write is refused.
    second.memoryProposals.reopenProposal('maint', 'lesson');
    expect(second.resolveProposal('maint', 'lesson', 'merging')).toBe(true);
    second.finishProposalMerge('maint', 'lesson');
    throw new TurnRefused(409, FILES_HELD);
  });
  lesson(first, 'other');
  // That process's merge of the other lesson is under way.
  expect(second.resolveProposal('maint', 'other', 'merging')).toBe(true);
  const mine = first.listProposals('maint').find((p) => p.id === 'lesson')!;
  expect(await proposals.merge(first.getAgent('maint')!, mine)).toEqual({ ok: false, status: 409, error: FILES_HELD });
  expect(fileTurns).toEqual(['maint']);
  expect(statusOf(second, 'lesson')).toBe('merged');
  expect(statusOf(second, 'other')).toBe('merging');
});

it("a merge refused while another merge's write runs puts back only its own claim, so the other finishes as merged", async () => {
  const { first } = twoStores();
  let landed!: () => void;
  const filesTurns = [
    // The first merge's write, under way until it lands.
    () => new Promise<void>((resolve) => { landed = resolve; }),
    // The second waited its turn behind it, and was refused.
    async () => { throw new TurnRefused(409, FILES_HELD); },
  ];
  const { proposals, fileTurns } = proposalsOver(first, () => filesTurns.shift()!());
  lesson(first, 'other');
  const master = first.getAgent('maint')!;
  const [mine, theirs] = ['lesson', 'other'].map((id) => first.listProposals('maint').find((p) => p.id === id)!);
  const merging = proposals.merge(master, mine!);
  expect(await proposals.merge(master, theirs!)).toEqual({ ok: false, status: 409, error: FILES_HELD });
  expect(statusOf(first, 'lesson')).toBe('merging');
  landed();
  expect(await merging).toEqual({ ok: true, body: { merged: true } });
  expect(fileTurns).toEqual(['maint', 'maint']);
  expect(statusOf(first, 'lesson')).toBe('merged');
  expect(first.listProposals('maint').map((p) => p.id)).toEqual(['other']);
});

it('a merge a crash cut off after its claim is waiting again at the next start, and a dismissed lesson stays dismissed', () => {
  const { first, path } = twoStores();
  lesson(first, 'turned-away');
  expect(first.resolveProposal('maint', 'turned-away', 'dismissed')).toBe(true);
  // The merge claims its lesson and the process ends in the master's files turn.
  const { proposals, fileTurns } = proposalsOver(first, () => new Promise<never>(() => {}));
  void proposals.merge(first.getAgent('maint')!, first.listProposals('maint')[0]!);
  expect(fileTurns).toEqual(['maint']);
  first.rawDb().close();

  const restarted = new Store(new Database(path));
  onTestFinished(() => { restarted.rawDb().close(); });
  // The database keeps the claim; the start of the proposals service puts it back.
  expect(statusOf(restarted, 'lesson')).toBe('merging');
  expect(restarted.listProposals('maint')).toEqual([]);
  proposalsOver(restarted);
  expect(restarted.listProposals('maint')).toEqual([
    { id: 'lesson', childAgentId: 'garden', childName: 'Garden Notes', text: LESSON, createdAt: expect.any(String) },
  ]);
  expect(statusOf(restarted, 'turned-away')).toBe('dismissed');
});

it('an aborted outer transaction leaves every proposal write unmade for the other connection', () => {
  const { first, second } = twoStores();
  for (const id of ['claimed', 'cut-off', 'failed']) {
    lesson(first, id);
    expect(first.resolveProposal('maint', id, 'merging')).toBe(true);
  }
  const before = rows(second);
  const waiting = first.memoryProposals;
  expect(() => first.transact(() => {
    waiting.insertProposal({ id: 'new', masterAgentId: 'maint', childAgentId: 'garden', childName: 'Garden Notes', text: LESSON });
    expect(waiting.resolveProposal('maint', 'lesson', 'dismissed')).toBe(true);
    waiting.finishProposalMerge('maint', 'claimed');
    waiting.reopenProposal('maint', 'failed');
    expect(waiting.reopenInterruptedMerges()).toBe(1);
    // Each write is there inside the transaction.
    expect(waiting.listProposals('maint').map((p) => p.id).sort()).toEqual(['cut-off', 'failed', 'new']);
    expect(statusOf(first, 'claimed')).toBe('merged');
    expect(statusOf(first, 'lesson')).toBe('dismissed');
    throw new Error('the change it was part of failed');
  })).toThrow('the change it was part of failed');
  expect(rows(second)).toEqual(before);
  expect(second.listProposals('maint').map((p) => p.id)).toEqual(['lesson']);
});

/** A proposal as the master's list shows it, written out here rather than taken from the store. */
interface ExpectedProposal { id: string; childAgentId: string; childName: string; text: string; createdAt: string }

interface ProposalOperations {
  insertProposal(p: { id: string; masterAgentId: string; childAgentId: string; childName: string; text: string }): void;
  listProposals(masterAgentId: string): ExpectedProposal[];
  resolveProposal(masterAgentId: string, id: string, status: 'merging' | 'dismissed'): boolean;
  finishProposalMerge(masterAgentId: string, id: string): boolean;
  reopenProposal(masterAgentId: string, id: string): void;
  reopenInterruptedMerges(): number;
}

/** The shared Store operations the proposals service reads and writes beside them, each written out here. */
interface SharedOperations {
  getAgent(id: string): Agent | undefined;
  setAgentParamFile(id: string, key: 'soul' | 'agents' | 'persona', text: string | undefined): void;
  latestSnapshot(agentId: string): StoredSnapshot | undefined;
  insertSnapshot(s: {
    id: string; agentId: string; label: string; reason: string; files: Record<string, string>; createdAt: string;
    params?: SnapshotParams | null;
  }): void;
  pruneAutoSnapshots(agentId: string, keep: number, spare?: string[]): number;
  activeOperationFor(agentId: string): OperationRow | undefined;
  transact<T>(fn: () => T, mode?: 'deferred' | 'immediate'): T;
}

/** A store type as one flat object, its proposals flattened too, so an intersection compares by its members. */
type Flat<T> = { [K in keyof T]: K extends 'memoryProposals' ? { [M in keyof T[K]]: T[K][M] } : T[K] };
type Shape<T> = { [K in keyof T]: T[K] };
type SnapshotOperations = 'getAgent' | 'latestSnapshot' | 'insertSnapshot' | 'pruneAutoSnapshots' | 'activeOperationFor';

it('the proposal store holds exactly the proposal operations, and Store delegates them with the same signatures', () => {
  expectTypeOf<keyof MemoryProposalStore>().toEqualTypeOf<keyof ProposalOperations>();
  expectTypeOf<Pick<MemoryProposalStore, keyof ProposalOperations>>().toEqualTypeOf<ProposalOperations>();
  expectTypeOf<Pick<Store, keyof ProposalOperations>>().toEqualTypeOf<ProposalOperations>();
  expectTypeOf<Store['memoryProposals']>().toEqualTypeOf<MemoryProposalStore>();
  expectTypeOf<Pick<Store, keyof SharedOperations>>().toEqualTypeOf<SharedOperations>();
});

it('the proposals service reaches only the proposal operations and the shared ones it needs, and its routes ask it', () => {
  type Deps = Parameters<typeof createProposals>[0];
  expectTypeOf<Flat<ProposalsStore>>().toEqualTypeOf<Flat<
    { memoryProposals: ProposalOperations } & Pick<SharedOperations, 'setAgentParamFile' | 'transact' | SnapshotOperations>>>();
  expectTypeOf<Deps['store']>().toEqualTypeOf<ProposalsStore>();
  expectTypeOf<Shape<Omit<Deps, 'store'>>>().toEqualTypeOf<{
    providerFor: (hostId: string) => RuntimeProvider;
    trace: (agentId?: string) => (event: string, detail: Record<string, unknown>) => void;
    turns: AgentTurns;
    withCoreFilesTurn: <T>(agentId: string, fn: () => Promise<T>) => Promise<T>;
    freshRunning: (agentId: string, notRunning: (a: Agent) => string) => Agent & { runtimeRef: string };
    askTimeoutMs: number;
  }>();
  // What the merge's snapshot takes of the store: these five, nothing a restore needs.
  expectTypeOf<Parameters<typeof captureSnapshot>[0]['store']>().toEqualTypeOf<Pick<Store, SnapshotOperations>>();
  expectTypeOf<Parameters<typeof autoSnapshot>[0]['store']>().toEqualTypeOf<Pick<Store, SnapshotOperations>>();
  // The master's list and Dismiss, which the routes asked the store for.
  expectTypeOf<Proposals['list']>().toEqualTypeOf<(master: Agent) => ExpectedProposal[]>();
  expectTypeOf<Proposals['dismiss']>().toEqualTypeOf<(master: Agent, id: string) => boolean>();
});

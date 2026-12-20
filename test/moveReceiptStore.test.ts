import Database from 'better-sqlite3';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, expectTypeOf, it, onTestFinished, vi } from 'vitest';
import { schemaStanding, SCHEMA_STEPS } from '../src/store/schemaVersion.js';
import { beginOperation, currentBootId, markInterrupted, newBootForTests } from '../src/orchestrator/coordination/operations.js';
import { moveState, receiveMove, type MoveStateStore, type ReceiveMoveStore } from '../src/orchestrator/transfer/migrate.js';
import type { MoveReceiptStore, MoveLease, MoveState } from '../src/store/moveReceiptStore.js';
import { Store } from '../src/store/store.js';
import { holdInstanceLock, InstanceLockedError } from '../src/store/instanceLock.js';
import { quietOperations } from './helpers/quietOperations.js';

/** Two connections to a shared data folder exercise reservation ownership,
 * atomic admission and closure, operation tracking and recovery after restart.
 * The import fixtures cover both orders of delivery and rollback. */
const OWNER = 'owner-household';
const OTHER = 'second-household';
const DAY = 86_400_000;

/** The receipts' operations, as the store gives them. */
const receipts = (store: Store) => store.moveReceipts;

/** Two stores over one database file, as two processes would open it. */
function twoStores(steps = SCHEMA_STEPS, secondOptions: Database.Options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'hb-move-receipts-'));
  const path = join(dir, 'store.sqlite');
  const first = new Store(new Database(path), steps);
  const second = new Store(new Database(path, secondOptions), steps);
  second.rawDb().pragma('busy_timeout = 0');
  onTestFinished(() => {
    for (const s of [first, second]) if (s.rawDb().open) s.rawDb().close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { first, second, path };
}

const rows = (store: Store) => store.rawDb().prepare('SELECT id, owner_id, op_id, outcome FROM move_receipts ORDER BY id').all();

/** An import's operation, as a restore that made its agent row records it. */
const operation = (store: Store) => beginOperation(quietOperations(store), 'import', null, {});

/**
 * Run `other` on the other connection just as `store` runs a statement whose
 * SQL contains `marker` (its first one), by `how`.
 */
function interleave(store: Store, marker: string, how: 'run' | 'get' | 'all', other: () => void) {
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

it('an id is reserved once across two connections: a request under it from another account writes no operation and no outcome, and is told nothing of the move', () => {
  const { first, second } = twoStores();
  const mine = receiveMove(first, 'move-fixture-0101', OWNER);
  expect(() => receiveMove(second, 'move-fixture-0101', OTHER)).toThrow(/keep your copy/i);
  expect(rows(first)).toEqual([{ id: 'move-fixture-0101', owner_id: OWNER, op_id: null, outcome: null }]);
  expect(moveState(second, 'move-fixture-0101', OTHER)).toBe('unknown');
  expect(moveState(second, 'move-fixture-0101', OWNER)).toBe('running');
  const op = operation(first);
  mine.operation(op.get().id);
  op.done('imported');
  mine.finished('landed');
  expect(moveState(second, 'move-fixture-0101', OWNER)).toBe('landed');
  expect(moveState(first, 'move-fixture-0101', OTHER)).toBe('unknown');
});

it("a repeat from the same account attaches its operation only while none is: one another connection attached just before the repeat's write stays, and the repeat's outcome is not written over it", () => {
  const { first, second } = twoStores();
  // The first request, in the other process, reserved the id; the resent one (here) is a repeat.
  const firstRequest = receiveMove(second, 'move-fixture-0102', OWNER);
  const repeat = receiveMove(first, 'move-fixture-0102', OWNER);
  const theFirsts = operation(second);
  const theRepeats = operation(first);
  // The repeat found no operation attached; the first request's import attaches its own just before the repeat writes.
  const ran = interleave(first, 'UPDATE move_receipts SET op_id', 'run', () => firstRequest.operation(theFirsts.get().id));
  repeat.operation(theRepeats.get().id);
  expect(ran()).toBe(1);
  expect(receipts(second).getMoveReceipt('move-fixture-0102')).toMatchObject({ ownerId: OWNER, opId: theFirsts.get().id, outcome: null });
  // The repeat attached nothing, so its failure is not the move's: the first's import decides.
  theRepeats.fail('the slug is taken');
  repeat.finished('failed');
  expect(receipts(second).getMoveReceipt('move-fixture-0102')).toMatchObject({ opId: theFirsts.get().id, outcome: null });
  theFirsts.done('imported');
  firstRequest.finished('landed');
  expect(moveState(first, 'move-fixture-0102', OWNER)).toBe('landed');
});

it('a landed repeat remains the primary when the original request attaches later', () => {
  const { first, second } = twoStores();
  const firstRequest = receiveMove(first, 'move-fixture-0103', OWNER);
  const repeat = receiveMove(second, 'move-fixture-0103', OWNER);
  const theRepeats = operation(second);
  repeat.operation(theRepeats.get().id);
  expect(receipts(first).getMoveReceipt('move-fixture-0103')?.opId).toBe(theRepeats.get().id);
  // The repeat's outcome is written: it attached, so it is the import being followed.
  theRepeats.done('imported');
  repeat.finished('landed');
  expect(receipts(first).getMoveReceipt('move-fixture-0103')).toMatchObject({ opId: theRepeats.get().id, outcome: 'landed' });
  expect(moveState(first, 'move-fixture-0103', OWNER)).toBe('landed');
  // A reader following only the primary must continue to see the arrival.
  const theFirsts = operation(first);
  firstRequest.operation(theFirsts.get().id);
  expect(receipts(second).getMoveReceipt('move-fixture-0103')?.opId).toBe(theRepeats.get().id);
});

it('an aborted outer transaction leaves no receipt written for the other connection: no reservation, operation or outcome', () => {
  const { first, second } = twoStores();
  const kept = receiveMove(first, 'move-fixture-0104', OWNER);
  const before = rows(second);
  const op = operation(first);
  expect(() => first.transact(() => {
    const fresh = receiveMove(first, 'move-fixture-0105', OWNER);
    fresh.operation(op.get().id);
    fresh.finished('landed');
    kept.operation(op.get().id);
    kept.finished('failed');
    // Each write is there inside the transaction.
    expect(receipts(first).getMoveReceipt('move-fixture-0105')).toMatchObject({ opId: op.get().id, outcome: 'landed' });
    expect(receipts(first).getMoveReceipt('move-fixture-0104')).toMatchObject({ opId: op.get().id, outcome: 'failed' });
    throw new Error('the change it was part of failed');
  })).toThrow('the change it was part of failed');
  expect(rows(second)).toEqual(before);
  expect(receipts(second).getMoveReceipt('move-fixture-0105')).toBeUndefined();
  expect(receipts(second).getMoveReceipt('move-fixture-0104')).toMatchObject({ opId: null, outcome: null });
});

it('a restart keeps each receipt: one cut off before its operation reads failed, one with an operation reads by it, one with an outcome reads it, and the old process\'s reservation is not the new one\'s', () => {
  const { first, path } = twoStores();
  const cutOff = receiveMove(first, 'move-fixture-0106', OWNER);
  const landed = receiveMove(first, 'move-fixture-0107', OWNER);
  const refused = receiveMove(first, 'move-fixture-0108', OWNER);
  const op = operation(first);
  landed.operation(op.get().id);
  op.done('imported');
  refused.finished('failed');
  expect(moveState(first, 'move-fixture-0106', OWNER)).toBe('running');
  first.rawDb().close();
  // A new process on the same data folder.
  newBootForTests();
  const after = new Store(new Database(path));
  onTestFinished(() => { if (after.rawDb().open) after.rawDb().close(); });
  receipts(after).endInterruptedMoveLeases(currentBootId());
  expect(moveState(after, 'move-fixture-0106', OWNER)).toBe('failed');
  expect(moveState(after, 'move-fixture-0107', OWNER)).toBe('landed');
  expect(moveState(after, 'move-fixture-0108', OWNER)).toBe('failed');
  expect(moveState(after, 'move-fixture-0107', OTHER)).toBe('unknown');
  expect(() => receiveMove(after, 'move-fixture-0106', OWNER)).toThrow(/keep your copy/i);
  void cutOff;
});

it("HB-1831: admission prunes the owner's expired finished leases and keeps other owners' receipts until their own admission", async () => {
  const { first, second } = twoStores();
  const id = 'move-fixture-0109';
  const recent = 'move-fixture-0110';
  const delivery = receiveMove(first, id, OWNER);
  const op = operation(first);
  delivery.operation(op.id);
  op.rolledBack('undone');
  await delivery.finished('failed');
  await receiveMove(first, recent, OWNER).finished('failed');
  const age = first.rawDb().prepare('UPDATE move_receipts SET created_at = ? WHERE id = ?');
  age.run(new Date(Date.now() - 91 * DAY).toISOString(), id);
  age.run(new Date(Date.now() - 89 * DAY).toISOString(), recent);
  const lease = second.rawDb().prepare('SELECT op_id FROM move_request_leases WHERE move_id = ?').pluck();

  expect(() => receiveMove(second, id, OTHER)).toThrow(/keep your copy/i);
  expect(receipts(second).getMoveReceipt(id)?.ownerId).toBe(OWNER);
  expect(lease.all(id)).toEqual([op.id]);
  receiveMove(second, 'move-trigger-expiry', OWNER);
  expect(receipts(first).getMoveReceipt(id)).toBeUndefined();
  expect(lease.all(id)).toEqual([]);
  expect(receipts(first).getMoveReceipt(recent)?.ownerId).toBe(OWNER);
  receiveMove(second, id, OTHER);
  expect(receipts(first).getMoveReceipt(id)?.ownerId).toBe(OTHER);
});

it('HB-1837: a failed receipt aged 91 days refuses restores for 90 days from its first close', async () => {
  const { first, second } = twoStores();
  const id = 'move-late-close';
  const admitted = Date.UTC(2026, 0, 1);
  const closed = admitted + 91 * DAY;
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(admitted);
    await receiveMove(first, id, OWNER).finished('failed');
    vi.setSystemTime(closed);
    expect(moveState(second, id, OWNER)).toBe('failed');
    expect(() => receiveMove(first, id, OWNER)).toThrow(/keep your copy/i);
    vi.setSystemTime(closed + 90 * DAY - 1);
    const original = receipts(first).getMoveReceipt(id);
    for (const cancel of [false, true]) {
      expect(receipts(second).moveStatus(id, OWNER, cancel)).toEqual({ state: 'failed', closedForMs: 1 });
      expect(receipts(first).getMoveReceipt(id)).toEqual(original);
    }
    expect(() => receiveMove(first, id, OWNER)).toThrow(/keep your copy/i);
    vi.setSystemTime(closed + 90 * DAY);
    expect(receipts(second).moveStatus(id, OWNER, true)).toEqual({ state: 'unknown' });
    vi.setSystemTime(closed + 90 * DAY + 1);
    receiveMove(first, id, OWNER);
    expect(moveState(second, id, OWNER)).toBe('running');
  } finally { vi.useRealTimers(); }
});

it('HB-1837: upgrading retains an already closed, aged receipt for a full window', () => {
  const { first, second, path } = twoStores(SCHEMA_STEPS.slice(0, 134));
  const id = 'move-before-upgrade';
  const insert = first.rawDb().prepare(`INSERT INTO move_receipts (id, owner_id, boot_id, generation, created_at, updated_at, closed)
    VALUES (?, ?, 'old-boot', 'old-generation', '2000-01-01', '2000-04-02', ?)`);
  insert.run(id, OWNER, 1);
  insert.run('move-still-open', OWNER, 0);
  first.rawDb().close();
  second.rawDb().close();
  const before = Date.now();
  const upgraded = new Store(new Database(path));
  try {
    expect(upgraded.moveReceipts.getMoveReceipt('move-still-open')?.createdAt).toBe('2000-01-01');
    expect(() => receiveMove(upgraded, id, OWNER)).toThrow(/keep your copy/i);
    const at = upgraded.rawDb().prepare('SELECT created_at FROM move_receipts WHERE id = ?').pluck().get(id) as string;
    expect(Date.parse(at)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(at)).toBeLessThanOrEqual(Date.now());
  } finally { upgraded.rawDb().close(); }
});

/**
 * An import that has made its agent row, as a restore's does once past its
 * checks: its operation, and how it ends (undone: its row gone and its
 * operation rolled back, as rollbackImport leaves it; landed: running). A
 * resent request imports the same file, so the same slug: the second row
 * takes it once the first's tombstone is renamed, as an import's check
 * does (releaseDeletedSlug).
 */
function importMade(store: Store, agentId: string) {
  store.releaseDeletedSlug(OWNER, 'meal-planner');
  store.insertAgent({ id: agentId, ownerId: OWNER, name: 'Meal Planner', slug: 'meal-planner', state: 'PROVISIONING',
    aiProfileId: 'source-fixture', hostId: 'host-fixture', persona: 'Plans meals.', sharedMemory: true, createdAt: 'now', updatedAt: 'now' });
  const op = beginOperation(quietOperations(store), 'import', agentId, { slug: 'meal-planner' });
  /** The undo's last step on the row: a tombstone, its operation not yet marked (rollbackImport, then rolledBack). */
  const tombstoned = () => { store.setAgentState(agentId, 'DELETING'); store.setAgentState(agentId, 'DELETED'); };
  const rolledBack = () => op.rolledBack('Import failed and was rolled back.');
  return {
    id: op.get().id,
    tombstoned,
    rolledBack,
    undone: () => { tombstoned(); rolledBack(); },
    landed: () => { store.setAgentState(agentId, 'RUNNING'); op.done('Imported.'); },
  };
}

it("HB-1775: a repeat's import undone while the request that reserved the id is still on its way here is not the move's answer; that request's import lands, and the repeat it replaced writes no outcome", () => {
  const { first } = twoStores();
  // The first request reserved the id and is slow before its checks; the resent one (a proxy's) is a repeat.
  const firstRequest = receiveMove(first, 'move-fixture-0111', OWNER);
  const repeat = receiveMove(first, 'move-fixture-0111', OWNER);
  // The repeat makes its row first and attaches its import (none was attached), then fails and is undone.
  const theRepeats = importMade(first, 'agent-fixture-repeat');
  repeat.operation(theRepeats.id);
  expect(receipts(first).getMoveReceipt('move-fixture-0111')?.opId).toBe(theRepeats.id);
  theRepeats.undone();
  // The mover asks in that window: still going, not failed, since the first request may yet land.
  expect(moveState(first, 'move-fixture-0111', OWNER)).toBe('running');
  // The first request's import makes its row and attaches its own over the repeat's.
  const theFirsts = importMade(first, 'agent-fixture-first');
  firstRequest.operation(theFirsts.id);
  expect(moveState(first, 'move-fixture-0111', OWNER)).toBe('running');
  // The repeat's end comes now: it writes nothing, its import no longer the one the receipt names.
  repeat.finished('failed');
  expect(receipts(first).getMoveReceipt('move-fixture-0111')).toMatchObject({ opId: theFirsts.id, outcome: null });
  expect(moveState(first, 'move-fixture-0111', OWNER)).toBe('running');
  theFirsts.landed();
  firstRequest.finished('landed');
  expect(receipts(first).getMoveReceipt('move-fixture-0111')).toMatchObject({ opId: theFirsts.id, outcome: 'landed' });
  expect(moveState(first, 'move-fixture-0111', OWNER)).toBe('landed');
});

it("HB-1775: a repeat's outcome is written only while the receipt names its import, in the write's own statement: the first request's import attached on another connection just before the repeat's write leaves no outcome", () => {
  const { first, second } = twoStores();
  // The first request, in the other process, reserved the id; the resent one (here) attached its import first and was undone.
  const firstRequest = receiveMove(second, 'move-fixture-0115', OWNER);
  const repeat = receiveMove(first, 'move-fixture-0115', OWNER);
  const theRepeats = importMade(first, 'agent-fixture-repeat');
  repeat.operation(theRepeats.id);
  theRepeats.undone();
  const theFirsts = importMade(second, 'agent-fixture-first');
  // The repeat's end: the first request's import attaches over it just before the repeat's write runs.
  firstRequest.operation(theFirsts.id);
  repeat.finished('failed');
  expect(receipts(second).getMoveReceipt('move-fixture-0115')).toMatchObject({ opId: theFirsts.id, outcome: null });
});

it("HB-1775, HB-1786: a repeat whose request ended first: its request's refusal is not the answer while the repeat is on its way; its import undone, with nothing else on its way, is the answer at once; and its outcome is written while the receipt names its import", () => {
  const { first, second } = twoStores();
  // The request that reserved the id is refused before any row; the repeat is on its way meanwhile.
  const firstRequest = receiveMove(first, 'move-fixture-0112', OWNER);
  const repeat = receiveMove(first, 'move-fixture-0112', OWNER);
  firstRequest.finished('failed');
  expect(moveState(first, 'move-fixture-0112', OWNER)).toBe('running');
  // The repeat's import is the one followed: under way, then undone, failed at once, as nothing else is on its way.
  const theRepeats = importMade(first, 'agent-fixture-repeat');
  repeat.operation(theRepeats.id);
  expect(moveState(first, 'move-fixture-0112', OWNER)).toBe('running');
  theRepeats.undone();
  expect(moveState(first, 'move-fixture-0112', OWNER)).toBe('failed');
  repeat.finished('failed');
  expect(receipts(second).getMoveReceipt('move-fixture-0112')).toMatchObject({ opId: theRepeats.id, outcome: 'failed' });
  // One that lands writes its outcome over the first request's.
  const reserver = receiveMove(first, 'move-fixture-0113', OWNER);
  const resent = receiveMove(second, 'move-fixture-0113', OWNER);
  reserver.finished('failed');
  const theResents = importMade(second, 'agent-fixture-resent');
  resent.operation(theResents.id);
  theResents.landed();
  resent.finished('landed');
  expect(receipts(first).getMoveReceipt('move-fixture-0113')).toMatchObject({ opId: theResents.id, outcome: 'landed' });
  expect(moveState(first, 'move-fixture-0113', OWNER)).toBe('landed');
  // A repeat refused before any row too: once it ends, the request's refusal is the answer.
  const refused = receiveMove(first, 'move-fixture-0119', OWNER);
  const refusedAgain = receiveMove(first, 'move-fixture-0119', OWNER);
  refused.finished('failed');
  expect(moveState(first, 'move-fixture-0119', OWNER)).toBe('running');
  refusedAgain.finished('failed');
  expect(moveState(first, 'move-fixture-0119', OWNER)).toBe('failed');
  expect(receipts(second).getMoveReceipt('move-fixture-0119')).toMatchObject({ opId: null, outcome: 'failed' });
});

it("HB-1775: a restart in the middle: a repeat's import undone while the request that reserved the id was on its way reads failed in the next process, which has no such request", () => {
  const { first, path } = twoStores();
  const firstRequest = receiveMove(first, 'move-fixture-0114', OWNER);
  const repeat = receiveMove(first, 'move-fixture-0114', OWNER);
  const theRepeats = importMade(first, 'agent-fixture-repeat');
  repeat.operation(theRepeats.id);
  theRepeats.undone();
  repeat.finished('failed');
  expect(moveState(first, 'move-fixture-0114', OWNER)).toBe('running');
  // Hatchabot restarts: the first request is cut off before any row, and nothing will land.
  newBootForTests();
  // Its receipt is of the boot before, so no request of this one is on its way, whatever the old store was told.
  first.rawDb().close();
  // A new process on the same data folder.
  const after = new Store(new Database(path));
  onTestFinished(() => { if (after.rawDb().open) after.rawDb().close(); });
  receipts(after).endInterruptedMoveLeases(currentBootId());
  expect(moveState(after, 'move-fixture-0114', OWNER)).toBe('failed');
  expect(receipts(after).getMoveReceipt('move-fixture-0114')).toMatchObject({ opId: theRepeats.id, outcome: 'failed' });
  void firstRequest;
});

it("HB-1786, the review's example: the first request's import is undone while a resent request is on its way; the resent one's import lands and is the one followed: running, then landed, never failed", () => {
  const { first, second } = twoStores();
  const firstRequest = receiveMove(first, 'move-fixture-0116', OWNER);
  // The proxy gave up on the first request and resent it; the resent one is slow at unpacking its file.
  const resent = receiveMove(first, 'move-fixture-0116', OWNER);
  const theFirsts = importMade(first, 'agent-fixture-first');
  firstRequest.operation(theFirsts.id);
  expect(moveState(first, 'move-fixture-0116', OWNER)).toBe('running');
  // Its provision fails and it is undone, its row gone.
  theFirsts.undone();
  firstRequest.finished('failed');
  // The mover asks: still going, since the resent request may yet land.
  expect(moveState(first, 'move-fixture-0116', OWNER)).toBe('running');
  // Its check of the slug comes after the undo: it renames the tombstone and makes its row, and attaches over the undone import.
  const theResents = importMade(first, 'agent-fixture-resent');
  resent.operation(theResents.id);
  expect(receipts(second).getMoveReceipt('move-fixture-0116')?.opId).toBe(theResents.id);
  expect(moveState(first, 'move-fixture-0116', OWNER)).toBe('running');
  theResents.landed();
  resent.finished('landed');
  expect(receipts(second).getMoveReceipt('move-fixture-0116')).toMatchObject({ opId: theResents.id, outcome: 'landed' });
  expect(moveState(first, 'move-fixture-0116', OWNER)).toBe('landed');
  expect(moveState(second, 'move-fixture-0116', OWNER)).toBe('landed');
});

it.each(['older', 'newer'])("the %s repeat is undone first and the reserver is refused while the other repeat can still land", (endsFirst) => {
  const { first, second } = twoStores();
  const firstRequest = receiveMove(first, 'move-fixture-0117', OWNER);
  const older = receiveMove(first, 'move-fixture-0117', OWNER);
  const newer = receiveMove(first, 'move-fixture-0117', OWNER);
  const [repeat, again] = endsFirst === 'older' ? [older, newer] : [newer, older];
  const theRepeats = importMade(first, 'agent-fixture-repeat');
  repeat.operation(theRepeats.id);
  theRepeats.undone();
  repeat.finished('failed');
  expect(moveState(first, 'move-fixture-0117', OWNER)).toBe('running');
  // The request that reserved the id is refused and releases its hold.
  firstRequest.finished('failed');
  expect(moveState(first, 'move-fixture-0117', OWNER)).toBe('running');
  // The remaining repeat makes its row, attaches over the undone import and lands.
  const theAgains = importMade(first, 'agent-fixture-again');
  again.operation(theAgains.id);
  expect(moveState(first, 'move-fixture-0117', OWNER)).toBe('running');
  theAgains.landed();
  again.finished('landed');
  expect(receipts(second).getMoveReceipt('move-fixture-0117')).toMatchObject({ opId: theAgains.id, outcome: 'landed' });
  expect(moveState(first, 'move-fixture-0117', OWNER)).toBe('landed');
});

it("HB-1786: a request of another account under the id never attaches, even over an undone import, and does not keep the move from its answer while on its way", () => {
  const { first, second } = twoStores();
  const firstRequest = receiveMove(first, 'move-fixture-0118', OWNER);
  expect(() => receiveMove(first, 'move-fixture-0118', OTHER)).toThrow(/keep your copy/i);
  const theFirsts = importMade(first, 'agent-fixture-first');
  firstRequest.operation(theFirsts.id);
  theFirsts.undone();
  firstRequest.finished('failed');
  expect(moveState(first, 'move-fixture-0118', OWNER)).toBe('failed');
  expect(receipts(second).getMoveReceipt('move-fixture-0118')).toMatchObject({ ownerId: OWNER, opId: theFirsts.id, outcome: 'failed' });
  expect(moveState(first, 'move-fixture-0118', OTHER)).toBe('unknown');
});

it("HB-1786: a retry admitted before the first poll after restart can attach over the undone import and land", () => {
  const { first, path } = twoStores();
  const firstRequest = receiveMove(first, 'move-fixture-0120', OWNER);
  const resent = receiveMove(first, 'move-fixture-0120', OWNER);
  const theFirsts = importMade(first, 'agent-fixture-first');
  firstRequest.operation(theFirsts.id);
  theFirsts.undone();
  firstRequest.finished('failed');
  expect(moveState(first, 'move-fixture-0120', OWNER)).toBe('running');
  // Hatchabot restarts: the resent request is cut off before its row, and nothing will land.
  newBootForTests();
  // Admit the retry before any poll closes the old reservation.
  first.rawDb().close();
  // A new process on the same data folder.
  const after = new Store(new Database(path));
  onTestFinished(() => { if (after.rawDb().open) after.rawDb().close(); });
  receipts(after).endInterruptedMoveLeases(currentBootId());
  // A request resent after the restart is a repeat: its import attaches over the undone one, as the store holds it.
  const late = receiveMove(after, 'move-fixture-0120', OWNER);
  const theLates = importMade(after, 'agent-fixture-late');
  late.operation(theLates.id);
  expect(receipts(after).getMoveReceipt('move-fixture-0120')?.opId).toBe(theLates.id);
  expect(moveState(after, 'move-fixture-0120', OWNER)).toBe('running');
  theLates.landed();
  late.finished('landed');
  expect(moveState(after, 'move-fixture-0120', OWNER)).toBe('landed');
  void resent;
});

it("HB-1786: a repeat whose row came while the import attached was being undone (its row a tombstone, its operation not yet marked) is refused the attach, and attaches at its landing", () => {
  const { first, second } = twoStores();
  const firstRequest = receiveMove(first, 'move-fixture-0121', OWNER);
  const resent = receiveMove(first, 'move-fixture-0121', OWNER);
  const theFirsts = importMade(first, 'agent-fixture-first');
  firstRequest.operation(theFirsts.id);
  // The first import's undo has made its row a tombstone; the resent request's row comes now.
  theFirsts.tombstoned();
  const theResents = importMade(first, 'agent-fixture-resent');
  resent.operation(theResents.id);
  // Not yet marked undone: it may not be replaced.
  expect(receipts(second).getMoveReceipt('move-fixture-0121')?.opId).toBe(theFirsts.id);
  theFirsts.rolledBack();
  firstRequest.finished('failed');
  expect(moveState(first, 'move-fixture-0121', OWNER)).toBe('running');
  theResents.landed();
  resent.finished('landed');
  expect(receipts(second).getMoveReceipt('move-fixture-0121')).toMatchObject({ opId: theResents.id, outcome: 'landed' });
  expect(moveState(first, 'move-fixture-0121', OWNER)).toBe('landed');
});

// Change the predecessor just before the attempted attach. At landing the
// first attempt must already have been refused by the still-running operation.
for (const attempt of ['row', 'landing'] as const) {
  it.each([
    ['failed', 'live', false], ['failed', 'deleted', true], ['failed', 'missing', true],
    ['rolled_back', 'live', false], ['rolled_back', 'deleted', true], ['rolled_back', 'missing', true],
    ['held', 'live', false],
    ['succeeded', 'live', false], ['succeeded', 'deleted', false], ['succeeded', 'missing', false],
  ] as const)(`repeat attach at ${attempt} over %s with a %s row: replacement = %s`, (status, row, replaces) => {
    const { first } = twoStores();
    const id = 'move-fixture-attach';
    const initial = receiveMove(first, id, OWNER);
    const old = importMade(first, 'agent-first');
    initial.operation(old.id);
    const repeat = receiveMove(first, id, OWNER);
    const next = operation(first);
    const attached = () => receipts(first).getMoveReceipt(id)?.opId;
    if (attempt === 'landing') {
      repeat.operation(next.id);
      expect(attached()).toBe(old.id);
    }
    if (row === 'deleted') old.tombstoned();
    if (row === 'missing') first.rawDb().prepare('DELETE FROM agents WHERE id = ?').run('agent-first');
    first.rawDb().prepare('UPDATE operations SET status = ? WHERE id = ?').run(status, old.id);
    if (attempt === 'row') repeat.operation(next.id);
    else {
      next.done('Imported.');
      repeat.finished('landed');
    }
    expect(attached()).toBe(attempt === 'landing' || replaces ? next.id : old.id);
  });
}

it("a repeat landing just before the reserver's null-operation update keeps its landed outcome", () => {
  const { first, second } = twoStores();
  const id = 'move-fixture-null-outcome';
  const reserver = receiveMove(first, id, OWNER);
  const repeat = receiveMove(second, id, OWNER);
  const next = importMade(second, 'agent-repeat');
  repeat.operation(next.id);
  next.landed();
  repeat.finished('landed');
  reserver.finished('failed');
  expect(receipts(first).getMoveReceipt(id)).toMatchObject({ opId: next.id, outcome: 'landed' });
});

it('a reserving request whose own operation was replaced cannot overwrite the landed outcome', () => {
  const { first } = twoStores();
  const id = 'move-fixture-outcome';
  const reserver = receiveMove(first, id, OWNER);
  const old = importMade(first, 'agent-first');
  reserver.operation(old.id);
  old.undone();
  const repeat = receiveMove(first, id, OWNER);
  const next = importMade(first, 'agent-repeat');
  repeat.operation(next.id);
  next.landed();
  repeat.finished('landed');
  reserver.finished('failed');
  expect(receipts(first).getMoveReceipt(id)).toMatchObject({ opId: next.id, outcome: 'landed' });
});

it("HB-1786: a repeat attaches over an undone import only in the write's own statement: an import another connection attached just before it stays", () => {
  const { first, second } = twoStores();
  // The request that reserved the id is in the other process, slow; a repeat here attached first and was undone.
  const firstRequest = receiveMove(second, 'move-fixture-0122', OWNER);
  const repeat = receiveMove(first, 'move-fixture-0122', OWNER);
  const theRepeats = importMade(first, 'agent-fixture-repeat');
  repeat.operation(theRepeats.id);
  theRepeats.undone();
  repeat.finished('failed');
  // A second repeat here attaches: the first request's import attaches on the other connection just before its write runs.
  const again = receiveMove(first, 'move-fixture-0122', OWNER);
  const theFirsts = importMade(second, 'agent-fixture-first');
  const theAgains = operation(first);
  const ran = interleave(first, 'UPDATE move_receipts SET op_id', 'run', () => firstRequest.operation(theFirsts.id));
  again.operation(theAgains.get().id);
  expect(ran()).toBe(1);
  expect(receipts(second).getMoveReceipt('move-fixture-0122')?.opId).toBe(theFirsts.id);
  // The repeat's failure is not the move's; the first request's import decides.
  theAgains.fail('the slug is taken');
  again.finished('failed');
  theFirsts.landed();
  firstRequest.finished('landed');
  expect(receipts(second).getMoveReceipt('move-fixture-0122')).toMatchObject({ opId: theFirsts.id, outcome: 'landed' });
  expect(moveState(first, 'move-fixture-0122', OWNER)).toBe('landed');
});

it("a request's end with its import's clean-up held writes no outcome, and it is no longer on its way", () => {
  const { first, second } = twoStores();
  const firstRequest = receiveMove(first, 'move-fixture-0123', OWNER);
  const resent = receiveMove(first, 'move-fixture-0123', OWNER);
  const theFirsts = importMade(first, 'agent-fixture-first');
  firstRequest.operation(theFirsts.id);
  // The resent request's import is refused the attach (the first may land), fails, and its clean-up is held.
  const theResents = operation(first);
  resent.operation(theResents.get().id);
  theResents.hold('Import failed, but its runtime could not be removed.', { actions: [{ action: 'retry', label: 'Try again' }], recommended: 'retry' });
  resent.finished();
  expect(receipts(second).getMoveReceipt('move-fixture-0123')).toMatchObject({ opId: theFirsts.id, outcome: null });
  // The first import is undone, but the other import still owes clean-up.
  theFirsts.undone();
  firstRequest.finished('failed');
  expect(moveState(first, 'move-fixture-0123', OWNER)).toBe('running');
  receipts(second).endInterruptedMoveLeases(newBootForTests());
  expect(moveState(second, 'move-fixture-0123', OWNER)).toBe('running');
  theResents.rolledBack('clean-up completed');
  expect(moveState(first, 'move-fixture-0123', OWNER)).toBe('failed');
});

it("another process sees the reserver pending after its own repeat's undo", () => {
  const { first, second } = twoStores();
  const id = 'move-across-processes';
  const original = receiveMove(first, id, OWNER);
  const repeat = receiveMove(second, id, OWNER);
  const op = operation(second);
  repeat.operation(op.id);
  op.rolledBack('undone');
  repeat.finished('failed');
  expect(moveState(second, id, OWNER)).toBe('running');
  original.finished('failed');
  expect(moveState(second, id, OWNER)).toBe('failed');
});

it('a new boot counts a retry unpacking under the old reservation', () => {
  const { first, second } = twoStores();
  const id = 'move-across-boots';
  receiveMove(first, id, OWNER).finished('failed');
  newBootForTests();
  const retry = receiveMove(second, id, OWNER);
  expect(moveState(first, id, OWNER)).toBe('running');
  retry.finished('failed');
  expect(moveState(first, id, OWNER)).toBe('failed');
});

it('a reopened server sweeps only old pre-operation leases under its instance lock', () => {
  const { first, second, path } = twoStores();
  second.rawDb().close();
  const lock = holdInstanceLock(path, 0);
  try {
    receiveMove(first, 'move-unpacking', OWNER);
    const importing = receiveMove(first, 'move-importing', OWNER);
    const op = operation(first);
    importing.operation(op.id);
    expect(() => holdInstanceLock(path, 0)).toThrow(InstanceLockedError);
    first.rawDb().close();
    lock.release();

    // A stopped-service directory copy can contain an unreadable SQLite
    // sidecar from a previous build. Recovery uses only the main database.
    mkdirSync(path + '.move-locks', { recursive: true });
    writeFileSync(join(path + '.move-locks', '00000000-0000-4000-8000-000000000001'), 'damaged file');
    const nextLock = holdInstanceLock(path, 0);
    try {
      const next = new Store(new Database(path));
      try {
        newBootForTests();
        receiveMove(next, 'move-current', OWNER);
        receipts(next).endInterruptedMoveLeases(currentBootId());
        markInterrupted(quietOperations(next));
        expect(moveState(next, 'move-unpacking', OWNER)).toBe('failed');
        expect(moveState(next, 'move-current', OWNER)).toBe('running');
        expect(next.getOperation(op.id)?.status).toBe('interrupted');
        expect(next.rawDb().prepare('SELECT op_id FROM move_request_leases WHERE move_id = ?').pluck().get('move-importing')).toBe(op.id);
      } finally { next.rawDb().close(); }
    } finally { nextLock.release(); }
  } finally { lock.release(); }
});

it('admitting a move creates no extra database folder for uninstall to discover', () => {
  const { first, path } = twoStores();
  receiveMove(first, 'move-dedicated-directory', OWNER);
  expect(existsSync(path + '.move-locks')).toBe(false);
});

it.each([OWNER, OTHER])('a pruned reservation cannot write or hold its successor for %s open', (successor) => {
  const { first, second } = twoStores();
  const id = 'move-reused-id';
  const original = receiveMove(first, id, OWNER);
  const repeat = receiveMove(first, id, OWNER);
  const linked = operation(first);
  repeat.operation(linked.id);
  linked.rolledBack('undone');
  const generation = receipts(first).getMoveReceipt(id)!.generation;
  original.finished('failed'); // No delivery is still unpacking.
  first.rawDb().prepare('UPDATE move_receipts SET created_at = ? WHERE id = ?')
    .run(new Date(Date.now() - 91 * DAY).toISOString(), id);
  receiveMove(second, 'move-trigger-expiry', OWNER);
  const fresh = receiveMove(second, id, successor);
  expect(second.rawDb().prepare('SELECT id FROM move_request_leases WHERE generation = ?').all(generation)).toEqual([]);
  expect(() => original.recordOperation(linked.id)).toThrow(/reservation expired/);
  original.finished('failed');
  expect(receipts(first).getMoveReceipt(id)?.outcome).toBeNull();
  repeat.operation(linked.id);
  repeat.finished('landed');
  expect(receipts(second).getMoveReceipt(id)).toMatchObject({ ownerId: successor, opId: null, outcome: null });
  fresh.finished('failed');
  expect(moveState(first, id, successor)).toBe('failed');
});

it.each([
  ['admission', 'generation, closed FROM move_receipts', 'get'],
  ['close', 'generation, closed FROM move_receipts', 'get'],
  ['close', 'l LEFT JOIN operations', 'all'],
  ['admission', 'INSERT INTO move_request_leases', 'run'],
  ['close', 'UPDATE move_receipts SET closed', 'run'],
] as const)('the %s takes the write lock before deciding at %s', (firstWriter, marker, how) => {
  const { first, second } = twoStores();
  const id = 'move-close-race';
  receiveMove(first, id, OWNER).finished('failed');
  const admit = (store: Store) => receiveMove(store, id, OWNER);
  const poll = (store: Store) => moveState(store, id, OWNER);
  const admissionFirst = firstWriter === 'admission';
  const ran = interleave(first, marker, how, () => {
    expect(() => admissionFirst ? poll(second) : admit(second)).toThrow(/database is locked/);
  });
  if (admissionFirst) {
    const retry = admit(first);
    expect(poll(second)).toBe('running');
    retry.finished('failed');
  } else {
    expect(poll(first)).toBe('failed');
    expect(() => admit(second)).toThrow(/keep your copy/i);
  }
  expect(ran()).toBe(1);
});

it('keeps the 16 most recent open offers per account across issuing connections', () => {
  const { first, second } = twoStores();
  vi.useFakeTimers({ toFake: ['Date'] }); // All offers have the same timestamp.
  try {
    const offerRows = (owner: string) => first.rawDb().prepare(
      'SELECT id FROM move_offers WHERE owner_id = ? ORDER BY rowid',
    ).pluck().all(owner);
    const other = receipts(first).offerMove(OTHER);
    const issued = Array.from({ length: 16 }, () => receipts(first).offerMove(OWNER));
    expect(offerRows(OWNER)).toEqual(issued);
    // Older releases could record a cancellation by a different account.
    first.rawDb().prepare('INSERT INTO move_cancellations (owner_id, move_id, closed_at) VALUES (?, ?, ?)')
      .run(OTHER, issued[15], Date.now());
    issued.push(receipts(second).offerMove(OWNER));
    expect(offerRows(OWNER)).toEqual(issued.slice(1));
    expect(offerRows(OTHER)).toEqual([other]);

    // A cancelled or expired id must not cost the mover a usable slot.
    const cancelled = issued[14]!;
    expect(receipts(first).moveState(cancelled, OWNER, true)).toBe('failed');
    const expired = issued[13]!;
    first.rawDb().prepare('UPDATE move_offers SET issued_at = ? WHERE id = ?').run(Date.now() - 90 * DAY, expired);
    issued.push(receipts(second).offerMove(OWNER), receipts(first).offerMove(OWNER));
    expect(offerRows(OWNER)).toEqual(issued.slice(1).filter(id => id !== cancelled && id !== expired));
    expect(receipts(first).moveState(cancelled, OWNER)).toBe('failed');
  } finally { vi.useRealTimers(); }
});

it('rolls back issuance when eviction fails, keeping admission outside the transaction', () => {
  const { first, second } = twoStores();
  const issued = Array.from({ length: 16 }, () => receipts(first).offerMove(OWNER));
  const visible = () => second.rawDb().prepare('SELECT id FROM move_offers ORDER BY rowid').pluck().all();
  const ran = interleave(first, 'DELETE FROM move_offers WHERE rowid IN', 'run', () => {
    expect(visible()).toEqual(issued);
    expect(() => receiveMove(second, issued[0]!, OWNER)).toThrow(/database is locked/);
    throw new Error('fixture eviction failed');
  });
  expect(() => receipts(first).offerMove(OWNER)).toThrow('fixture eviction failed');
  expect(ran()).toBe(1);
  expect(visible()).toEqual(issued);
  expect(() => receiveMove(second, issued[0]!, OWNER)).not.toThrow();
});

it('caps retained cancellations and first-delivery receipts per account, keeping existing proofs and live leases', async () => {
  const { first, second } = twoStores();
  const store = receipts(first);
  const live = receiveMove(first, 'live-delivery', OWNER);
  const cancelled = store.offerMove(OWNER);
  expect(store.moveState(cancelled, OWNER, true)).toBe('failed');
  for (let i = 1; i < 128; i++) {
    const offer = store.offerMove(OWNER);
    expect(store.moveState(offer, OWNER, true)).toBe('failed');
    await receiveMove(second, 'refused-delivery-' + i, OWNER).finished('failed');
  }
  for (let i = 0; i < 20; i++) {
    const offer = store.offerMove(OWNER);
    expect(store.moveState(offer, OWNER, true)).toBe('unknown');
    expect(() => receiveMove(second, offer, OWNER)).toThrow(/cannot accept/);
    expect(() => receiveMove(second, 'over-limit-' + i, OWNER)).toThrow(/cannot accept/);
  }
  const counts = () => first.rawDb().prepare(`SELECT
    (SELECT count(*) FROM move_offers WHERE owner_id = ?) offers,
    (SELECT count(*) FROM move_cancellations WHERE owner_id = ?) cancellations,
    (SELECT count(*) FROM move_receipts WHERE owner_id = ?) receipts,
    (SELECT count(*) FROM move_request_leases) leases`).get(OWNER, OWNER, OWNER);
  expect(counts()).toEqual({ offers: 16, cancellations: 128, receipts: 128, leases: 1 });
  expect(store.moveState(cancelled, OWNER)).toBe('failed');
  expect(store.moveState('live-delivery', OWNER)).toBe('running');
  await receiveMove(second, 'live-delivery', OWNER).finished('failed');
  expect(store.moveState('live-delivery', OWNER)).toBe('running');
  expect(store.moveState(store.offerMove(OTHER), OTHER, true)).toBe('failed');
  await receiveMove(second, 'other-delivery', OTHER).finished('failed');
  await live.finished('failed');
  expect(store.moveState('live-delivery', OWNER)).toBe('failed');
  // Expiry frees capacity even before periodic maintenance next runs.
  first.rawDb().prepare('UPDATE move_cancellations SET closed_at = 0 WHERE owner_id = ?').run(OWNER);
  first.rawDb().prepare("UPDATE move_receipts SET created_at = '2000-01-01' WHERE owner_id = ?").run(OWNER);
  expect(store.moveState(store.offerMove(OWNER), OWNER, true)).toBe('failed');
  await receiveMove(second, 'new-delivery', OWNER).finished('failed');
  expect(counts()).toMatchObject({ cancellations: 1, receipts: 1 });
});

it('upgrading installs an index that scopes offer eviction to the issuing account', () => {
  const { first, path } = twoStores(SCHEMA_STEPS.slice(0, 135));
  const issued = Array.from({ length: 100 }, (_, i) => 'existing-owner-offer-' + i);
  const other = Array.from({ length: 24 }, (_, i) => 'existing-other-offer-' + i);
  const seed = first.rawDb().prepare('INSERT INTO move_offers (id, owner_id, issued_at) VALUES (?, ?, ?)');
  for (const id of issued) seed.run(id, OWNER, Date.now());
  for (const id of other) seed.run(id, OTHER, Date.now());
  const upgraded = new Store(new Database(path));
  try {
    const db = upgraded.rawDb();
    const prepare = vi.spyOn(db, 'prepare');
    const newest = receipts(upgraded).offerMove(OWNER);
    const statements = prepare.mock.calls.map(([sql]) => sql);
    prepare.mockRestore();
    const eviction = statements.find(sql => /^DELETE FROM move_offers/i.test(sql))!;
    const plan = db.prepare('EXPLAIN QUERY PLAN ' + eviction).all(OWNER, Date.now() - 90 * DAY, Date.now(), 16);
    expect(plan).toContainEqual(expect.objectContaining({ detail: expect.stringMatching(/SEARCH offer USING .*INDEX.*owner_id=/i) }));
    expect(plan).not.toContainEqual(expect.objectContaining({ detail: expect.stringMatching(/SCAN (?:offer|move_offers)\b/i) }));
    const offers = db.prepare('SELECT id FROM move_offers WHERE owner_id = ? ORDER BY rowid').pluck();
    expect(offers.all(OWNER)).toEqual([...issued.slice(-15), newest]);
    expect(offers.all(OTHER)).toEqual(other);
    expect(() => receiveMove(upgraded, newest, OWNER)).not.toThrow();
  } finally { upgraded.rawDb().close(); }
});

it('an expired or undated missing move never proves failure, and an expired offer cannot admit a first delivery', () => {
  const { first } = twoStores();
  const db = receipts(first);
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const now = Date.now();
    const id = db.offerMove(OWNER);
    for (const time of [now - 1, now + 90 * DAY]) {
      vi.setSystemTime(time);
      expect(db.moveStatus(id, OWNER, true)).toEqual({ state: 'unknown' });
      expect(() => receiveMove(first, id, OWNER)).toThrow(/keep your copy/i);
    }
    expect(db.moveStatus('legacy-missing-move', OWNER, true)).toEqual({ state: 'unknown' });
    db.maintainMoveReceipts();
    vi.setSystemTime(now);
    expect(() => receiveMove(first, id, OWNER)).toThrow(/keep your copy/i);
  } finally { vi.useRealTimers(); }
});

it('HB-1836: cancelling a missing receipt excludes an arriving writer and survives reopening the database', () => {
  const { first, second, path } = twoStores();
  const id = receipts(first).offerMove(OWNER);
  const raced = interleave(first, 'INSERT INTO move_cancellations', 'run', () => {
    expect(() => receiveMove(second, id, OWNER)).toThrow(/database is locked/);
  });
  expect(moveState(first, id, OWNER, true)).toBe('failed');
  expect(raced()).toBe(1);
  first.rawDb().close();
  second.rawDb().close();
  const reopened = new Store(new Database(path));
  try {
    expect(() => receiveMove(reopened, id, OWNER)).toThrow(/keep your copy/i);
    expect(moveState(reopened, id, OWNER)).toBe('failed');
  } finally { reopened.rawDb().close(); }
});

it.each(['running', 'cleanup'])('receipt pruning keeps a retry with a committed %s import', phase => {
  const { first, second } = twoStores();
  const id = 'move-near-expiry';
  receiveMove(first, id, OWNER).finished('failed');
  const delivery = receiveMove(second, id, OWNER);
  const op = importMade(second, 'near-expiry-agent');
  delivery.recordOperation(op.id); // The row has committed, the primary attach has not.
  if (phase === 'cleanup') second.updateOperation(op.id, { status: 'held' });
  first.rawDb().prepare('UPDATE move_receipts SET created_at = ?').run(new Date(Date.now() - 91 * DAY).toISOString());
  const generation = receipts(first).getMoveReceipt(id)!.generation;
  receiveMove(first, id, OWNER).finished('failed');
  expect(receipts(first).getMoveReceipt(id)?.generation).toBe(generation);
  expect(moveState(first, id, OWNER)).toBe('running');
  op.landed();
  // The reply was lost. The same id arrives again after the original expiry.
  receiveMove(second, id, OWNER).finished('failed');
  expect(receipts(first).getMoveReceipt(id)?.generation).toBe(generation);
  expect(moveState(first, id, OWNER)).toBe('landed');
});

it('a legacy receipt without leases follows its primary import', () => {
  const { first, second } = twoStores();
  const op = operation(first);
  first.rawDb().prepare(`INSERT INTO move_receipts (id, owner_id, boot_id, created_at, updated_at, op_id)
    VALUES ('legacy-primary', ?, 'older-boot', 'now', 'now', ?)`).run(OWNER, op.id);
  expect(moveState(second, 'legacy-primary', OWNER)).toBe('running');
  op.done('Imported.');
  expect(moveState(second, 'legacy-primary', OWNER)).toBe('landed');
});

it('the step-125 reader sees the secondary land during downgraded recovery', () => {
  const { first, second, path } = twoStores(SCHEMA_STEPS.slice(0, 130));
  // The fixture creates the imports with today's operation writer. Give it
  // step 138's column while keeping the step-130 receipts and downgrade.
  first.rawDb().exec(SCHEMA_STEPS[137]!.sql);
  const id = 'move-downgraded-recovery';
  const primary = operation(first);
  receiveMove(first, id, OWNER).operation(primary.id);
  const repeat = receiveMove(first, id, OWNER);
  const secondary = importMade(first, 'secondary-import');
  repeat.operation(secondary.id);
  primary.rolledBack('undone');
  expect(receipts(first).getMoveReceipt(id)?.opId).toBe(primary.id);
  first.setAgentState('secondary-import', 'RUNNING');
  first.rawDb().close();
  second.rawDb().close();
  const older = new Database(path);
  try {
    // The released step-125 reader accepted recorded, additive steps.
    expect(schemaStanding(older, SCHEMA_STEPS.slice(0, 125))).toMatchObject({ kind: 'newer', notAdditive: [], unrecorded: [] });
    // Step 125 resumes a RUNNING agent by completing its operation. Its
    // moveState reads the receipt, then only the operation named by op_id.
    const poll = (): MoveState => {
      const receipt = older.prepare('SELECT id, owner_id, op_id, outcome, boot_id FROM move_receipts WHERE id = ?').get(id) as
        { owner_id: string; op_id: string; outcome: 'failed' | 'landed' | null } | undefined;
      if (!receipt || receipt.owner_id !== OWNER) return 'unknown';
      const op = older.prepare('SELECT * FROM operations WHERE id = ?').get(receipt.op_id) as { status: string; agent_id: string | null } | undefined;
      if (!op) return receipt.outcome ?? 'failed'; // previous boot, no requests in flight
      if (op.status === 'succeeded') return 'landed';
      if (op.status !== 'rolled_back' && op.status !== 'failed') return 'running';
      const agent = older.prepare('SELECT * FROM agents WHERE id = ?').get(op.agent_id) as { state: string } | undefined;
      return agent && agent.state !== 'DELETED' ? 'running' : 'failed';
    };
    expect(poll()).toBe('running'); // recovery has not run yet
    // An older writer can still reattach a predecessor before recovery.
    older.prepare('UPDATE move_receipts SET op_id = ?, updated_at = ? WHERE id = ?').run(primary.id, new Date().toISOString(), id);
    older.prepare("UPDATE operations SET status = 'succeeded', updated_at = ? WHERE id = ?").run(new Date().toISOString(), secondary.id);
    expect(poll()).toBe('landed');
  } finally { older.close(); }
});

it.each(['operation', 'outcome', 'outcome with a replaced primary'])('re-upgrade sees the %s landed during a downgrade on a closed move', evidence => {
  const { first, path } = twoStores(SCHEMA_STEPS.slice(0, 130));
  const id = 'downgrade-retry';
  receiveMove(first, id, OWNER).finished('failed');
  expect(moveState(first, id, OWNER)).toBe('failed');
  first.rawDb().close();
  const older = new Database(path);
  try {
    // The released step-125 reader accepted recorded, additive steps.
    expect(schemaStanding(older, SCHEMA_STEPS.slice(0, 125))).toMatchObject({ kind: 'newer', notAdditive: [], unrecorded: [] });
    // The older attach and outcome writes know nothing about generations or closure.
    const op = 'downgrade-import';
    older.prepare(`INSERT INTO operations (id, kind, requested_at, params, status, boot_id, updated_at)
      VALUES (?, 'import', 'now', '{}', 'running', 'older-boot', 'now')`).run(op);
    older.prepare('UPDATE move_receipts SET op_id = ?, updated_at = ? WHERE id = ? AND op_id IS NULL').run(op, 'now', id);
    older.prepare("UPDATE operations SET status = 'succeeded' WHERE id = ?").run(op);
    if (evidence !== 'operation') {
      older.prepare("UPDATE move_receipts SET outcome = 'landed', updated_at = ? WHERE id = ? AND op_id IS ?").run('now', id, op);
      older.prepare('DELETE FROM operations WHERE id = ?').run(op); // Old release prunes the operation.
      if (evidence === 'outcome with a replaced primary') {
        // The original request attached over the repeat after it landed.
        // Its undo committed, but the old server stopped before its callback.
        older.exec(`INSERT INTO operations (id, kind, requested_at, params, status, boot_id, updated_at)
          VALUES ('displaced-import', 'import', 'now', '{}', 'rolled_back', 'older-boot', 'now')`);
        older.prepare("UPDATE move_receipts SET op_id = 'displaced-import' WHERE id = ?").run(id);
      }
    }
  } finally { older.close(); }
  const upgraded = new Store(new Database(path));
  try { expect(moveState(upgraded, id, OWNER)).toBe('landed'); }
  finally { upgraded.rawDb().close(); }
});

it('move maintenance waits for the writer only once and finishes the queued deliveries after unlock', async () => {
  const statements: unknown[] = [];
  const { first, second } = twoStores(SCHEMA_STEPS, { verbose: sql => statements.push(sql) });
  const db = second.rawDb();
  db.pragma('busy_timeout = 20');
  db.exec(`CREATE TEMP TRIGGER refuse_finish BEFORE DELETE ON move_request_leases
    BEGIN SELECT RAISE(ABORT, 'lease write failed'); END`);
  const ids = ['move-refused-first', 'move-refused-second'];
  for (const id of ids) {
    await expect(receiveMove(second, id, OWNER).finished('failed')).rejects.toThrow('lease write failed');
  }
  db.exec('DROP TRIGGER refuse_finish');
  first.rawDb().transaction(() => {
    statements.length = 0;
    receipts(second).maintainMoveReceipts();
    // One lock acquisition can consume one busy timeout. Count actual SQLite
    // statements so scheduler delays cannot make a passing test flaky.
    expect(statements).toEqual(['BEGIN IMMEDIATE']);
  }).immediate();
  for (const id of ids) expect(moveState(first, id, OWNER)).toBe('running');
  receipts(second).maintainMoveReceipts();
  for (const id of ids) {
    expect(receipts(first).getMoveReceipt(id)?.outcome).toBe('failed');
    expect(moveState(first, id, OWNER)).toBe('failed');
  }
});

it('retrying a busy finalization commits the outcome and lease release together', async () => {
  const { first, second } = twoStores();
  const id = 'busy-finalization';
  const arrival = receiveMove(first, id, OWNER);
  const db = first.rawDb();
  const prepare = db.prepare.bind(db);
  let attempts = 0;
  vi.spyOn(db, 'prepare').mockImplementation(sql => {
    if (sql.includes('DELETE FROM move_request_leases WHERE id') && ++attempts === 1) {
      expect(receipts(second).getMoveReceipt(id)?.outcome).toBeNull();
      throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
    }
    return prepare(sql);
  });
  await arrival.finished('failed');
  expect(attempts).toBe(2);
  expect(receipts(second).getMoveReceipt(id)?.outcome).toBe('failed');
  expect(moveState(second, id, OWNER)).toBe('failed');
});

/** A regression here would let the destination services reach unrelated Store features. */
interface ReceiptOperations {
  insertMoveReceipt(r: { id: string; ownerId: string; bootId: string }, now?: number): MoveLease | 'closed';
  linkMoveOperation(lease: MoveLease, opId: string): boolean;
  attachMoveOperation(lease: MoveLease, opId: string): boolean;
  finishMoveLease(lease: MoveLease, op: string | null, attached: boolean, outcome?: 'landed' | 'failed'): void;
}

it('the destination records and judges moves through its feature store', () => {
  expectTypeOf<keyof ReceiveMoveStore>().toEqualTypeOf<'moveReceipts'>();
  expectTypeOf<keyof MoveStateStore>().toEqualTypeOf<'moveReceipts'>();
  expectTypeOf<keyof MoveReceiptStore>().toEqualTypeOf<keyof ReceiptOperations | 'getMoveReceipt' | 'offerMove'
    | 'endInterruptedMoveLeases' | 'maintainMoveReceipts' | 'moveStatus' | 'moveState'>();
  expectTypeOf<Store['moveReceipts']>().toEqualTypeOf<MoveReceiptStore>();
  expectTypeOf<Extract<keyof Store, keyof ReceiptOperations | 'updateMoveReceipt'>>().toEqualTypeOf<never>();
  expectTypeOf<ReceiveMoveStore['moveReceipts']>().toEqualTypeOf<ReceiptOperations>();
  expectTypeOf<MoveStateStore['moveReceipts']>().toEqualTypeOf<{ moveState(id: string, ownerId: string, cancelMissing?: boolean): MoveState }>();
  expectTypeOf<Parameters<typeof receiveMove>[0]>().toEqualTypeOf<ReceiveMoveStore>();
  expectTypeOf<Parameters<typeof moveState>[0]>().toEqualTypeOf<MoveStateStore>();
});

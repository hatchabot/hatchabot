import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, expectTypeOf, it, onTestFinished, vi } from 'vitest';
import type { Agent } from '../src/domain/types.js';
import { FilingRefused, type PendingConfirm } from '../src/mgmt/pendingStore.js';
import type { UpWait } from '../src/orchestrator/coordination/afterRestart.js';
import { createMgmtCards, markInterruptedConfirms, OPEN_CARDS_CAP, RefiledMeanwhile, tellInterruptedConfirms, type InterruptedCardsStore, type MgmtCardsStore } from '../src/orchestrator/ops/mgmtCards.js';
import type { RuntimeProvider } from '../src/providers/provider.js';
import type { MgmtCardStore } from '../src/store/mgmtCardStore.js';
import type { OwnerRowStores } from '../src/store/ownerCleanup.js';
import { Store } from '../src/store/store.js';

/**
 * The management cards (src/orchestrator/ops/mgmtCards.ts, the home screen's
 * Alerts and Recommended), held across two connections to one database, as
 * two processes would open it: a card is resolved once, by one conditional
 * statement, so a press that loses to another connection's is "already
 * handled"; its owner is the row's, so a card first-account adoption moved is
 * the new owner's to read and confirm and no longer the old one's; a put of a
 * card already there changes its record, not a status another connection
 * wrote; the list is one read, so no card shows twice; a new card is filed
 * only while fewer than OPEN_CARDS_CAP of its owner's wait, counted in its
 * own insert (FilingRefused otherwise); an outcome is written only over the
 * answer its claim wrote (HB-1762); File it again marks a card once, writes
 * no new card when another connection filed it again just before (and says
 * so, RefiledMeanwhile, HB-1765) or filled the list, and moves the guard's
 * claim only from the card filed again; the start marks the cards a restart
 * cut off in one immediate transaction, once; the hourly sweep never takes a card still waiting
 * or one answered this week; deleting an account takes its cards in the
 * delete's own transaction, and no other account's; an aborted outer
 * transaction leaves no card written (the cards' store is on the Store's
 * connection). Nothing of a card is kept in memory (PendingStore's map is
 * unused when backed): a reopen of the file keeps every card, waiting,
 * confirmed, cancelled, expired or cut off, and what each says, and the start
 * after it lets go only of a guard's claim whose card is not there. Made-up
 * data only.
 */
const OWNER = 'user-household';
const NEIGHBOUR = 'user-neighbour';
const HOUR = 3600_000;
const DAY = 24 * HOUR;
const NOW = Date.now();
const WEB = { chatId: 0, fromUserId: 0 };

/** A card of the owner's, waiting: the management agent's backup. */
function card(id: string, over: Partial<PendingConfirm> = {}): PendingConfirm {
  return {
    id, ownerId: OWNER, chatId: 0, fromUserId: 0, messageId: 0, tool: 'run_backup', resolved: { agentId: '', agentName: '' },
    summary: '💾 Back up every agent', createdAtMs: NOW - HOUR, expiresAtMs: NOW + DAY, status: 'pending', source: 'agent', ...over,
  };
}

/** The guard's switch-back card for a model change, waiting. */
function guardCard(id: string, changeId: string, over: Partial<PendingConfirm> = {}): PendingConfirm {
  return card(id, {
    tool: 'set_model', source: 'guard', risk: 'disruptive', summary: '↩ Switch "Homework Helper" back to claude-opus-4-8',
    resolved: { agentId: 'a1', agentName: 'Homework Helper', model: 'claude-opus-4-8', guardOf: changeId }, ...over,
  });
}

/** A worse model change the guard has claimed with `claim`, judged at `judgedAt`. */
function claimedChange(store: Store, id: string, claim: string, judgedAt = NOW - DAY) {
  store.addModelChange({
    id, agentId: 'a1', ownerId: OWNER, from: 'claude-opus-4-8', to: 'claude-haiku-4-5',
    at: new Date(judgedAt - 7 * DAY).toISOString(), by: 'owner', via: 'app', source: 'model', outcome: 'pending',
  });
  store.setModelChangeOutcome(id, 'worse', undefined, ['failed turns'], new Date(judgedAt).toISOString());
  expect(store.claimModelChangeGuard(id, claim)).toBe(true);
}

/** A confirmed card a restart cut off, as the start marks it, read back as File it again reads it. */
function cutOff(store: Store, id: string, over: Partial<PendingConfirm> = {}): PendingConfirm {
  store.mgmtCards.putMgmtProposal(card(id, over));
  expect(store.mgmtCards.resolveMgmtProposal(id, 'confirmed', NOW - HOUR)).toBe(true);
  expect(markInterruptedConfirms(store).map((c) => c.id)).toContain(id);
  return store.getMgmtProposal<PendingConfirm>(id)!;
}

function fileOf(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'store.sqlite');
}

/** Two stores over one database file, as two processes would open it. */
function twoStores() {
  const path = fileOf('hb-mgmt-cards-');
  const first = new Store(new Database(path));
  const second = new Store(new Database(path));
  second.rawDb().pragma('busy_timeout = 0');
  onTestFinished(() => { for (const s of [first, second]) if (s.rawDb().open) s.rawDb().close(); });
  return { first, second, path };
}

const rows = (store: Store) => store.rawDb().prepare('SELECT id, owner_id, status, outcome, resolved_at_ms IS NOT NULL AS resolved FROM mgmt_proposals ORDER BY id').all();
const claimOf = (store: Store, id: string) => store.getModelChange(id)?.guardProposalId;

/**
 * Run `other` on the other connection just as `store` runs a statement whose
 * SQL contains `marker` (its first one), by `how` (`run` for a write, `get`
 * or `all` for a read).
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

it("a card is resolved once: a press that loses to another connection's cancel just before it writes is already handled, and the cancel stays", () => {
  const { first, second } = twoStores();
  first.mgmtCards.putMgmtProposal(card('c_backup'));
  const { pending } = createMgmtCards({ store: first });
  // The broker's single-use gate read the card waiting; the other process cancels it before the confirm's write.
  const ran = interleave(first, 'UPDATE mgmt_proposals SET status = ?', 'run', () => {
    expect(second.mgmtCards.resolveMgmtProposal('c_backup', 'cancelled', NOW)).toBe(true);
  });
  expect(pending.claim('c_backup', 'confirm', { ...WEB, ownerId: OWNER })).toEqual({ ok: false, reason: 'already' });
  expect(ran()).toBe(1);
  expect(second.getMgmtProposal<PendingConfirm>('c_backup')).toMatchObject({ status: 'cancelled' });
  // And at the store: the second press of either side is refused.
  expect(first.mgmtCards.resolveMgmtProposal('c_backup', 'confirmed', NOW + 1)).toBe(false);
  expect(rows(second)).toEqual([{ id: 'c_backup', owner_id: OWNER, status: 'cancelled', outcome: null, resolved: 1 }]);
});

it("a card's owner is the row's: a card first-account adoption moved on another connection is the new owner's to read, list and confirm, and no longer the old owner's", () => {
  const { first, second } = twoStores();
  first.mgmtCards.putMgmtProposal(card('c_moved', { ownerId: 'local-owner' }));
  first.mgmtCards.putMgmtProposal(card('c_neighbour', { ownerId: NEIGHBOUR }));
  // What adoptLocalOwnerData writes for mgmt_proposals (OWNER_COLUMNS: move): the row, not the record.
  second.rawDb().prepare(`UPDATE mgmt_proposals SET owner_id = ? WHERE owner_id = 'local-owner'`).run(OWNER);
  expect(first.getMgmtProposal<PendingConfirm>('c_moved')).toMatchObject({ ownerId: OWNER, status: 'pending' });
  expect(first.listMgmtProposals<PendingConfirm>(OWNER, NOW).map((c) => [c.id, c.ownerId])).toEqual([['c_moved', OWNER]]);
  expect(first.listMgmtProposals<PendingConfirm>('local-owner', NOW)).toEqual([]);
  const { pending } = createMgmtCards({ store: first });
  expect(pending.claim('c_moved', 'confirm', { ...WEB, ownerId: 'local-owner' })).toEqual({ ok: false, reason: 'missing' });
  expect(pending.claim('c_neighbour', 'confirm', { ...WEB, ownerId: OWNER })).toEqual({ ok: false, reason: 'missing' });
  expect(pending.claim('c_moved', 'confirm', { ...WEB, ownerId: OWNER })).toMatchObject({ ok: true });
  expect(rows(second)).toEqual([
    { id: 'c_moved', owner_id: OWNER, status: 'confirmed', outcome: null, resolved: 1 },
    { id: 'c_neighbour', owner_id: NEIGHBOUR, status: 'pending', outcome: null, resolved: 0 },
  ]);
});

it('a card written again changes its record only: the status another connection resolved it to, and its owner, stay', () => {
  const { first, second } = twoStores();
  first.mgmtCards.putMgmtProposal(card('c_tg'));
  expect(second.mgmtCards.resolveMgmtProposal('c_tg', 'confirmed', NOW)).toBe(true);
  // The Telegram card's message id attached after the press (PendingStore.attachMessage), from a record read before it.
  const again: PendingConfirm = { ...card('c_tg'), messageId: 42, ownerId: NEIGHBOUR };
  first.mgmtCards.putMgmtProposal(again);
  expect(second.getMgmtProposal<PendingConfirm>('c_tg')).toMatchObject({ status: 'confirmed', messageId: 42, ownerId: OWNER });
  expect(rows(second)).toEqual([{ id: 'c_tg', owner_id: OWNER, status: 'confirmed', outcome: null, resolved: 1 }]);
});

it("File it again marks a card once: another connection's mark after it is refused, and the card names the first new card", () => {
  const { first, second } = twoStores();
  cutOff(first, 'c_cut');
  expect(first.mgmtCards.setMgmtProposalRefiled('c_cut', 'c_new1')).toBe(true);
  expect(second.mgmtCards.setMgmtProposalRefiled('c_cut', 'c_new2')).toBe(false);
  expect(second.mgmtCards.setMgmtProposalRefiled('c_gone', 'c_new3')).toBe(false);
  expect(first.getMgmtProposal<PendingConfirm>('c_cut')).toMatchObject({ refiledAs: 'c_new1', interrupted: true, status: 'confirmed' });
});

it('File it again is one transaction: when another connection filed the card again just before, no new card is written, the guard keeps its claim, and the refusal is RefiledMeanwhile (HB-1765)', () => {
  const { first, second } = twoStores();
  claimedChange(first, 'mc_1', 'c_cut');
  const old = cutOff(first, 'c_cut', guardCard('c_cut', 'mc_1'));
  // The other process's File it again lands between the route's look and this one's write.
  expect(second.mgmtCards.setMgmtProposalRefiled('c_cut', 'c_elsewhere')).toBe(true);
  expect(() => createMgmtCards({ store: first }).refile(OWNER, old)).toThrow(RefiledMeanwhile);
  expect(rows(second)).toEqual([{ id: 'c_cut', owner_id: OWNER, status: 'confirmed', outcome: expect.stringContaining('Interrupted'), resolved: 1 }]);
  expect(claimOf(second, 'mc_1')).toBe('c_cut');
});

it("File it again moves the guard's claim to the new card only from the card filed again: one another connection moved just before stays where it is", () => {
  const { first, second } = twoStores();
  const cards = createMgmtCards({ store: first });
  claimedChange(first, 'mc_1', 'c_cut');
  claimedChange(first, 'mc_2', 'c_cut2');
  const old = cutOff(first, 'c_cut', guardCard('c_cut', 'mc_1'));
  const moved = cutOff(first, 'c_cut2', guardCard('c_cut2', 'mc_2'));
  const fresh = cards.refile(OWNER, old);
  expect(claimOf(second, 'mc_1')).toBe(fresh.id);
  expect(second.getMgmtProposal<PendingConfirm>(fresh.id)).toMatchObject({ status: 'pending', refiledFrom: 'c_cut', resolved: { guardOf: 'mc_1' } });
  // The ledger's claim on the second change is moved by the other process first.
  expect(second.modelLedger.moveModelChangeGuard('mc_2', 'c_cut2', 'c_other')).toBe(true);
  const again = cards.refile(OWNER, moved);
  expect(claimOf(second, 'mc_2')).toBe('c_other');
  expect(second.getMgmtProposal<PendingConfirm>('c_cut2')).toMatchObject({ refiledAs: again.id });
});

it("File it again moves the guard's claim in its own transaction: a move that fails leaves no new card, the old card unmarked and the claim on it, and the next File it again moves it", () => {
  const { first, second } = twoStores();
  claimedChange(first, 'mc_1', 'c_cut');
  const old = cutOff(first, 'c_cut', guardCard('c_cut', 'mc_1'));
  const cards = createMgmtCards({ store: first });
  const move = vi.spyOn(first.modelLedger, 'moveModelChangeGuard').mockImplementationOnce(() => { throw new Error('disk I/O error'); });
  onTestFinished(() => move.mockRestore());
  expect(() => cards.refile(OWNER, old)).toThrow('disk I/O error');
  expect(rows(second).map((r) => (r as { id: string }).id)).toEqual(['c_cut']);
  expect(second.getMgmtProposal<PendingConfirm>('c_cut')!.refiledAs).toBeUndefined();
  expect(claimOf(second, 'mc_1')).toBe('c_cut');
  const fresh = cards.refile(OWNER, old);
  expect(claimOf(second, 'mc_1')).toBe(fresh.id);
  expect(second.getMgmtProposal<PendingConfirm>('c_cut')).toMatchObject({ refiledAs: fresh.id });
});

it('the start marks the cards a restart cut off in one transaction: an outcome that cannot be worded for the second leaves the first unmarked, and the next start marks both', () => {
  const { first, second } = twoStores();
  for (const [id, at] of [['c_first', NOW - 2 * HOUR], ['c_second', NOW - HOUR]] as const) {
    first.mgmtCards.putMgmtProposal(card(id, { createdAtMs: at, summary: `💾 ${id}` }));
    first.mgmtCards.resolveMgmtProposal(id, 'confirmed', at);
  }
  // A confirmed card whose change another connection finished and wrote down, and cards no confirm reached.
  first.mgmtCards.putMgmtProposal(card('c_done'));
  first.mgmtCards.resolveMgmtProposal('c_done', 'confirmed', NOW);
  second.mgmtCards.setMgmtProposalOutcome('c_done', '✅ Backed up', 'confirmed');
  first.mgmtCards.putMgmtProposal(card('c_waiting'));
  first.mgmtCards.putMgmtProposal(card('c_cancelled'));
  first.mgmtCards.resolveMgmtProposal('c_cancelled', 'cancelled', NOW);
  first.mgmtCards.putMgmtProposal(card('c_expired', { expiresAtMs: NOW - 1 }));
  first.mgmtCards.sweepMgmtProposals(NOW);
  const before = rows(second);
  expect(() => first.mgmtCards.markInterruptedMgmtProposals((rec) => {
    if (rec.summary === '💾 c_second') throw new Error('the words could not be made');
    return '⚠ Interrupted';
  })).toThrow('the words could not be made');
  expect(rows(second)).toEqual(before);
  expect(second.getMgmtProposal<PendingConfirm>('c_first')!.interrupted).toBeUndefined();
  expect(markInterruptedConfirms(first).map((c) => c.id)).toEqual(['c_first', 'c_second']);
  expect(second.getMgmtProposal<PendingConfirm>('c_done')).toMatchObject({ outcome: '✅ Backed up', status: 'confirmed' });
  expect(second.getMgmtProposal<PendingConfirm>('c_done')!.interrupted).toBeUndefined();
  expect(rows(second).map((r) => [(r as { id: string }).id, (r as { status: string }).status])).toEqual([
    ['c_cancelled', 'cancelled'], ['c_done', 'confirmed'], ['c_expired', 'expired'], ['c_first', 'confirmed'], ['c_second', 'confirmed'], ['c_waiting', 'pending'],
  ]);
});

it('the hourly sweep expires only what is overdue and forgets only what was answered more than a week ago: a card waiting, one answered six days ago, one an earlier sweep expired and one cut off this week stay, each as it was, though every answered card is past its expiry', () => {
  const { first, second } = twoStores();
  // Answered cards as they are: each filed an hour before its answer and past its day to answer now.
  const answered = (id: string, at: number, over: Partial<PendingConfirm> = {}) => card(id, { createdAtMs: at - HOUR, expiresAtMs: at - HOUR + DAY, ...over });
  first.mgmtCards.putMgmtProposal(card('c_waiting'));
  // One no one answered, which the sweep two days ago expired.
  first.mgmtCards.putMgmtProposal(card('c_lapsed', { createdAtMs: NOW - 3 * DAY, expiresAtMs: NOW - 2 * DAY }));
  first.mgmtCards.sweepMgmtProposals(NOW - 2 * DAY);
  first.mgmtCards.putMgmtProposal(card('c_overdue', { createdAtMs: NOW - DAY - HOUR, expiresAtMs: NOW - HOUR }));
  first.mgmtCards.putMgmtProposal(answered('c_recent', NOW - 6 * DAY));
  first.mgmtCards.resolveMgmtProposal('c_recent', 'cancelled', NOW - 6 * DAY);
  first.mgmtCards.putMgmtProposal(answered('c_old', NOW - 8 * DAY));
  first.mgmtCards.resolveMgmtProposal('c_old', 'confirmed', NOW - 8 * DAY);
  first.mgmtCards.setMgmtProposalOutcome('c_old', '✅ Backed up', 'confirmed');
  cutOff(first, 'c_cut', { createdAtMs: NOW - 3 * HOUR, expiresAtMs: NOW - 30 * 60_000 });
  const kept = () => second.rawDb().prepare(`SELECT id, status, outcome, resolved_at_ms FROM mgmt_proposals WHERE id IN ('c_cut', 'c_lapsed', 'c_recent') ORDER BY id`).all();
  const before = kept();
  expect(before).toEqual([
    // The cut-off card's answer is the start's mark, when it wrote the outcome.
    { id: 'c_cut', status: 'confirmed', outcome: expect.stringContaining('Interrupted'), resolved_at_ms: expect.any(Number) },
    { id: 'c_lapsed', status: 'expired', outcome: null, resolved_at_ms: NOW - 2 * DAY },
    { id: 'c_recent', status: 'cancelled', outcome: null, resolved_at_ms: NOW - 6 * DAY },
  ]);
  const sweptFrom = Date.now();
  const forgotten = createMgmtCards({ store: second }).pending.sweep();
  expect(kept()).toEqual(before);
  expect(forgotten).toBe(1);
  expect(first.getMgmtProposal<PendingConfirm>('c_cut')).toMatchObject({ status: 'confirmed', interrupted: true });
  expect(rows(first).map((r) => [(r as { id: string }).id, (r as { status: string }).status])).toEqual([
    ['c_cut', 'confirmed'], ['c_lapsed', 'expired'], ['c_overdue', 'expired'], ['c_recent', 'cancelled'], ['c_waiting', 'pending'],
  ]);
  const overdue = second.rawDb().prepare(`SELECT resolved_at_ms AS at FROM mgmt_proposals WHERE id = 'c_overdue'`).get() as { at: number };
  expect(overdue.at).toBeGreaterThanOrEqual(sweptFrom);
});

it("the list is one read: a card another connection answers while the list is read is listed once, answered, and never both waiting and answered (HB-1762)", () => {
  const { first, second } = twoStores();
  first.mgmtCards.putMgmtProposal(card('c_backup'));
  first.mgmtCards.putMgmtProposal(card('c_older', { createdAtMs: NOW - 2 * HOUR }));
  // The other process's confirm lands as the list reads the answered cards.
  const ran = interleave(first, "status != 'pending' AND resolved_at_ms >", 'all', () => {
    expect(second.mgmtCards.resolveMgmtProposal('c_backup', 'confirmed', NOW)).toBe(true);
  });
  const listed = first.listMgmtProposals<PendingConfirm>(OWNER, NOW + 1);
  expect(ran()).toBe(1);
  expect(listed.map((c) => [c.id, c.status])).toEqual([['c_backup', 'confirmed'], ['c_older', 'pending']]);
});

/** What a broker files: the management agent's backup, as the door asks the pending store for it. */
const filing = (summary: string) => ({ ownerId: OWNER, chatId: 0, fromUserId: 0, tool: 'run_backup', resolved: { agentId: '', agentName: '' }, summary, source: 'agent' as const });
const waitingOf = (store: Store, ownerId = OWNER) =>
  store.rawDb().prepare(`SELECT id FROM mgmt_proposals WHERE owner_id = ? AND status = 'pending' AND expires_at_ms > ? ORDER BY id`).all(ownerId, Date.now()).map((r) => (r as { id: string }).id);

it("a card is filed only while fewer than the limit of its owner's cards wait, counted in its own insert: one another connection files as this one is written fills the list, and this one is refused and not written (HB-1762)", () => {
  const { first, second } = twoStores();
  for (let i = 0; i < OPEN_CARDS_CAP - 1; i++) first.mgmtCards.putMgmtProposal(card(`c_w${String(i).padStart(2, '0')}`));
  // Not counted: a neighbour's, one past its day and one answered.
  first.mgmtCards.putMgmtProposal(card('c_neighbour', { ownerId: NEIGHBOUR }));
  first.mgmtCards.putMgmtProposal(card('c_lapsed', { expiresAtMs: NOW - 1 }));
  first.mgmtCards.putMgmtProposal(card('c_done'));
  first.mgmtCards.resolveMgmtProposal('c_done', 'confirmed', NOW);
  const here = createMgmtCards({ store: first }), there = createMgmtCards({ store: second });
  expect(here.waiting(OWNER)).toBe(OPEN_CARDS_CAP - 1);
  // The door counted one short of the limit (its admit); the other process files a card as this one is written.
  let theirs = '';
  const ran = interleave(first, 'INSERT INTO mgmt_proposals', 'run', () => {
    theirs = there.pending.create(filing('💾 Back up, from the other process')).id;
  });
  expect(() => here.pending.create(filing('💾 Back up again'))).toThrow(FilingRefused);
  expect(ran()).toBe(1);
  expect(waitingOf(second)).toHaveLength(OPEN_CARDS_CAP);
  expect(waitingOf(second)).toContain(theirs);
  expect(second.rawDb().prepare(`SELECT COUNT(*) AS n FROM mgmt_proposals WHERE record LIKE '%Back up again%'`).get()).toEqual({ n: 0 });
  // Full, the other side is refused too; a card answered gives room again.
  expect(() => there.pending.create(filing('💾 One more'))).toThrow(FilingRefused);
  expect(second.mgmtCards.resolveMgmtProposal('c_w00', 'cancelled', NOW)).toBe(true);
  expect(here.pending.create(filing('💾 Back up again')).status).toBe('pending');
  expect(there.waiting(OWNER)).toBe(OPEN_CARDS_CAP);
  expect(there.waiting(NEIGHBOUR)).toBe(1);
});

it("File it again is held to the limit in its own insert: when another connection fills the list after the route's look, as the new card is written, nothing is written, the old card stays unmarked and the guard keeps its claim (HB-1762)", () => {
  const { first, second } = twoStores();
  claimedChange(first, 'mc_1', 'c_cut');
  const old = cutOff(first, 'c_cut', guardCard('c_cut', 'mc_1'));
  for (let i = 0; i < OPEN_CARDS_CAP - 1; i++) first.mgmtCards.putMgmtProposal(card(`c_w${String(i).padStart(2, '0')}`));
  const here = createMgmtCards({ store: first });
  // The route looks: one short of the limit. The other process files a card as File it again writes its new one.
  expect(here.waiting(OWNER)).toBe(OPEN_CARDS_CAP - 1);
  const ran = interleave(first, 'INSERT INTO mgmt_proposals', 'run', () => {
    createMgmtCards({ store: second }).pending.create(filing('💾 Back up, from the other process'));
  });
  expect(() => here.refile(OWNER, old)).toThrow(FilingRefused);
  expect(ran()).toBe(1);
  expect(waitingOf(second)).toHaveLength(OPEN_CARDS_CAP);
  expect(second.mgmtCards.getMgmtProposal<PendingConfirm>('c_cut')!.refiledAs).toBeUndefined();
  expect(claimOf(second, 'mc_1')).toBe('c_cut');
});

it("the start's mark of cut-off confirms takes the writer's lock before it reads: another process that writes as it reads waits its turn, and every card is marked (HB-1762)", () => {
  const { first, second } = twoStores();
  first.mgmtCards.putMgmtProposal(card('c_running'));
  first.mgmtCards.resolveMgmtProposal('c_running', 'confirmed', NOW - HOUR);
  let theirs: string | undefined;
  // Between its read of the cards and its first mark: a transaction that took no lock before its read had
  // read a snapshot the other write then made stale, and its mark failed (SQLITE_BUSY_SNAPSHOT).
  const ran = interleave(first, 'UPDATE mgmt_proposals SET outcome = ?, record = ?', 'run', () => {
    try { second.mgmtCards.putMgmtProposal(card('c_other')); theirs = 'written'; } catch (err) { theirs = (err as { code?: string }).code; }
  });
  expect(markInterruptedConfirms(first).map((c) => c.id)).toEqual(['c_running']);
  expect(ran()).toBe(1);
  // The other process found the lock taken: with no busy timeout here it is told so, where a real one waits.
  expect(theirs).toBe('SQLITE_BUSY');
  expect(second.mgmtCards.getMgmtProposal<PendingConfirm>('c_running')).toMatchObject({ interrupted: true, outcome: expect.stringContaining('Interrupted') });
  // Its turn comes once the mark is done.
  second.mgmtCards.putMgmtProposal(card('c_other'));
  expect(rows(first).map((r) => (r as { id: string }).id)).toEqual(['c_other', 'c_running']);
});

it("a card's outcome is written only over the answer its claim wrote, while it has none: one another process marked cut off, or answered otherwise, meanwhile keeps what it says (HB-1762)", () => {
  const { first, second } = twoStores();
  const here = createMgmtCards({ store: first });
  first.mgmtCards.putMgmtProposal(card('c_backup'));
  expect(here.pending.claim('c_backup', 'confirm', { ...WEB, ownerId: OWNER })).toMatchObject({ ok: true, rec: { status: 'confirmed' } });
  // While its change runs, the other process's start marks it cut off.
  expect(markInterruptedConfirms(second).map((c) => c.id)).toEqual(['c_backup']);
  expect(here.recordOutcome('c_backup', 'confirmed', '✅ Backed up')).toBe(false);
  expect(second.mgmtCards.getMgmtProposal<PendingConfirm>('c_backup')).toMatchObject({ interrupted: true, outcome: expect.stringContaining('Interrupted') });
  // A confirm's outcome is not written over a cancel another process made.
  first.mgmtCards.putMgmtProposal(card('c_stop'));
  expect(second.mgmtCards.resolveMgmtProposal('c_stop', 'cancelled', NOW)).toBe(true);
  expect(here.recordOutcome('c_stop', 'confirmed', '✅ Stopped')).toBe(false);
  expect(second.mgmtCards.getMgmtProposal<PendingConfirm>('c_stop')!.outcome).toBeUndefined();
  // Over its own answer, once.
  expect(here.recordOutcome('c_stop', 'cancelled', '✖ Cancelled — nothing changed.')).toBe(true);
  expect(here.recordOutcome('c_stop', 'cancelled', '✖ Cancelled again')).toBe(false);
  expect(second.mgmtCards.getMgmtProposal<PendingConfirm>('c_stop')!.outcome).toBe('✖ Cancelled — nothing changed.');
});

it("deleting an account takes its cards in the delete's own transaction: one that fails after the step leaves them, and another account's stay", () => {
  const { first, second } = twoStores();
  const [leaving, staying] = ['acct-leaving', 'acct-staying'];
  for (const id of [leaving, staying]) {
    first.insertLocalAccount({ id, username: id, pwHash: 'made-up-hash', pwSalt: 'made-up-salt', hostOwner: false, disabled: false, createdAt: 'now' });
    second.mgmtCards.putMgmtProposal(card(`c_${id}`, { ownerId: id }));
  }
  // A later step of the delete's fails (owner_prefs), and says whether the cards' step had already
  // taken the leaving account's cards inside the transaction, so the rollback below is of a delete made.
  first.setOwnerPref(leaving, 'ownBotsOnly', '1');
  first.rawDb().exec(`CREATE TEMP TRIGGER keep_prefs BEFORE DELETE ON owner_prefs BEGIN
    SELECT CASE WHEN EXISTS (SELECT 1 FROM mgmt_proposals WHERE owner_id = '${leaving}')
      THEN RAISE(ABORT, 'keep prefs; the cards not taken yet') ELSE RAISE(ABORT, 'keep prefs; the cards already taken') END;
  END`);
  expect(() => first.deleteLocalAccount(leaving)).toThrow('keep prefs; the cards already taken');
  expect(second.getMgmtProposal<PendingConfirm>(`c_${leaving}`)).toMatchObject({ ownerId: leaving, status: 'pending' });
  first.rawDb().exec('DROP TRIGGER keep_prefs');
  first.deleteLocalAccount(leaving);
  expect(rows(second)).toEqual([{ id: `c_${staying}`, owner_id: staying, status: 'pending', outcome: null, resolved: 0 }]);
});

it('an aborted outer transaction leaves every card write, and the ledger writes for a guard\'s card, unmade for the other connection', () => {
  const { first, second } = twoStores();
  claimedChange(first, 'mc_1', 'c_cut');
  claimedChange(first, 'mc_lost', 'c_lost');
  cutOff(first, 'c_cut', guardCard('c_cut', 'mc_1'));
  first.mgmtCards.putMgmtProposal(card('c_waiting'));
  first.mgmtCards.putMgmtProposal(card('c_old'));
  first.mgmtCards.resolveMgmtProposal('c_old', 'cancelled', NOW - 8 * DAY);
  first.mgmtCards.putMgmtProposal(card('c_neighbour', { ownerId: NEIGHBOUR }));
  first.mgmtCards.putMgmtProposal(card('c_confirmed'));
  first.mgmtCards.resolveMgmtProposal('c_confirmed', 'confirmed', NOW);
  const seen = () => ({
    cards: rows(second), records: second.rawDb().prepare('SELECT id, record FROM mgmt_proposals ORDER BY id').all(),
    claims: [claimOf(second, 'mc_1'), claimOf(second, 'mc_lost')],
  });
  const before = seen();
  const { mgmtCards: cards, modelLedger: ledger } = first;
  expect(() => first.transact(() => {
    cards.putMgmtProposal(card('c_new'));
    expect(cards.resolveMgmtProposal('c_waiting', 'confirmed', NOW)).toBe(true);
    cards.setMgmtProposalOutcome('c_waiting', '✅ Backed up', 'confirmed');
    expect(cards.markInterruptedMgmtProposals(() => '⚠ Interrupted').map((c) => c.id)).toEqual(['c_confirmed']);
    expect(cards.setMgmtProposalRefiled('c_cut', 'c_new')).toBe(true);
    expect(ledger.moveModelChangeGuard('mc_1', 'c_cut', 'c_new')).toBe(true);
    expect(ledger.releaseCardlessGuardClaims(new Date(NOW - 7 * DAY).toISOString())).toBe(1);
    expect(cards.sweepMgmtProposals(NOW)).toBe(1);
    expect(cards.forgetMgmtProposals(NEIGHBOUR)).toBe(1);
    throw new Error('the change it was part of failed');
  })).toThrow('the change it was part of failed');
  expect(seen()).toEqual(before);
  expect(before.claims).toEqual(['c_cut', 'c_lost']);
});

it('a restart keeps every card and what it says, waiting, confirmed, cancelled, expired or cut off and filed again, and the start after it marks only a confirm it cut off, once', () => {
  const path = fileOf('hb-mgmt-cards-restart-');
  const before = new Store(new Database(path));
  before.mgmtCards.putMgmtProposal(card('c_waiting'));
  before.mgmtCards.putMgmtProposal(card('c_done'));
  before.mgmtCards.resolveMgmtProposal('c_done', 'confirmed', NOW - 2 * HOUR);
  before.mgmtCards.setMgmtProposalOutcome('c_done', '✅ Backed up', 'confirmed');
  before.mgmtCards.putMgmtProposal(card('c_cancelled'));
  before.mgmtCards.resolveMgmtProposal('c_cancelled', 'cancelled', NOW - 2 * HOUR);
  before.mgmtCards.setMgmtProposalOutcome('c_cancelled', 'Cancelled — nothing changed.', 'cancelled');
  before.mgmtCards.putMgmtProposal(card('c_expired', { expiresAtMs: NOW - 1 }));
  before.mgmtCards.sweepMgmtProposals(NOW);
  const old = cutOff(before, 'c_cut');
  const fresh = createMgmtCards({ store: before }).refile(OWNER, old);
  // The process ends while a confirm is carrying its change out.
  before.mgmtCards.putMgmtProposal(card('c_running'));
  before.mgmtCards.resolveMgmtProposal('c_running', 'confirmed', NOW - HOUR);
  const said = before.rawDb().prepare('SELECT id, status, outcome, record FROM mgmt_proposals WHERE id != ? ORDER BY id').all('c_running');
  before.rawDb().close();

  // The process starts again: a new Store over the same file, and the start's mark.
  const after = new Store(new Database(path));
  onTestFinished(() => { if (after.rawDb().open) after.rawDb().close(); });
  expect(markInterruptedConfirms(after).map((c) => c.id)).toEqual(['c_running']);
  expect(after.rawDb().prepare('SELECT id, status, outcome, record FROM mgmt_proposals WHERE id != ? ORDER BY id').all('c_running')).toEqual(said);
  expect(after.listMgmtProposals<PendingConfirm>(OWNER, NOW).map((c) => [c.id, c.status, c.outcome])).toEqual(expect.arrayContaining([
    ['c_waiting', 'pending', undefined], [fresh.id, 'pending', undefined], ['c_done', 'confirmed', '✅ Backed up'],
    ['c_cancelled', 'cancelled', 'Cancelled — nothing changed.'], ['c_expired', 'expired', undefined],
    ['c_cut', 'confirmed', expect.stringContaining('Interrupted')], ['c_running', 'confirmed', expect.stringContaining('Interrupted')],
  ]));
  expect(after.getMgmtProposal<PendingConfirm>('c_cut')).toMatchObject({ interrupted: true, refiledAs: fresh.id });
  expect(after.mgmtCards.sweepMgmtProposals(NOW)).toBe(0);
  after.rawDb().close();

  // And again: nothing is marked, or told, twice.
  const third = new Store(new Database(path));
  onTestFinished(() => { if (third.rawDb().open) third.rawDb().close(); });
  expect(markInterruptedConfirms(third)).toEqual([]);
  expect(third.getMgmtProposal<PendingConfirm>('c_done')).toMatchObject({ outcome: '✅ Backed up' });
  expect(third.getMgmtProposal<PendingConfirm>('c_done')!.interrupted).toBeUndefined();
});

it("a start lets go only of a guard's claim whose card is not there: one whose card waits, was confirmed, cancelled or expired stays, as do one judged more than a week ago and one the guard is done with", () => {
  const path = fileOf('hb-mgmt-cards-claims-');
  const before = new Store(new Database(path));
  for (const [change, id, end] of [['mc_wait', 'c_wait', undefined], ['mc_conf', 'c_conf', 'confirmed'], ['mc_cancel', 'c_cancel', 'cancelled'], ['mc_exp', 'c_exp', 'expired']] as const) {
    claimedChange(before, change, id);
    before.mgmtCards.putMgmtProposal(guardCard(id, change));
    if (end) before.mgmtCards.resolveMgmtProposal(id, end, NOW - HOUR);
  }
  // A release before 2.191.0 claimed and ended before the card (HB-0956); one judged long ago whose card the sweep took; one the guard is done with.
  claimedChange(before, 'mc_lost', 'c_lost');
  claimedChange(before, 'mc_old', 'c_pruned', NOW - 10 * DAY);
  claimedChange(before, 'mc_none', 'none:moved-on');
  before.rawDb().close();

  const after = new Store(new Database(path));
  onTestFinished(() => { if (after.rawDb().open) after.rawDb().close(); });
  expect(Object.fromEntries(['mc_wait', 'mc_conf', 'mc_cancel', 'mc_exp', 'mc_lost', 'mc_old', 'mc_none'].map((id) => [id, claimOf(after, id) ?? null]))).toEqual({
    mc_wait: 'c_wait', mc_conf: 'c_conf', mc_cancel: 'c_cancel', mc_exp: 'c_exp', mc_lost: null, mc_old: 'c_pruned', mc_none: 'none:moved-on',
  });
  expect(rows(after).map((r) => (r as { id: string }).id)).toEqual(['c_cancel', 'c_conf', 'c_exp', 'c_wait']);
});

/**
 * The guard's claim on a card its owner cancelled at the verdict, across the
 * hourly sweep and a restart, at the two edges of the week: the sweep keeps an
 * answered card a full week, and the start lets go of a cardless claim only
 * from a verdict less than a week old, so no start finds that claim's card
 * gone while its verdict is still in reach, and the guard never files the
 * switch back the owner cancelled a second time.
 */
function cancelledAtVerdict(prefix: string, change: string, id: string, verdict: number, sweepAt: number) {
  const path = fileOf(prefix);
  const before = new Store(new Database(path));
  claimedChange(before, change, id, verdict);
  before.mgmtCards.putMgmtProposal(guardCard(id, change, { createdAtMs: verdict, expiresAtMs: verdict + DAY }));
  expect(before.mgmtCards.resolveMgmtProposal(id, 'cancelled', verdict)).toBe(true);
  const swept = before.mgmtCards.sweepMgmtProposals(sweepAt);
  before.rawDb().close();
  const after = new Store(new Database(path));
  onTestFinished(() => { if (after.rawDb().open) after.rawDb().close(); });
  return { after, swept };
}

it("a guard's claim whose card was cancelled at its verdict a minute short of a week ago stays after the sweep and a restart: the sweep keeps the card until the week is out", () => {
  const verdict = Date.now() - 7 * DAY + 60_000;
  const { after, swept } = cancelledAtVerdict('hb-mgmt-cards-short-', 'mc_short', 'c_short', verdict, verdict + 7 * DAY - 60_000);
  expect(claimOf(after, 'mc_short')).toBe('c_short');
  expect(after.getMgmtProposal<PendingConfirm>('c_short')).toMatchObject({ status: 'cancelled', resolved: { guardOf: 'mc_short' } });
  expect(swept).toBe(0);
});

it("a guard's claim whose card was cancelled at its verdict a week and an hour ago stays after the sweep took the card and a restart: the start looks back no further than the sweep keeps an answered card", () => {
  const verdict = Date.now() - 7 * DAY - HOUR;
  const { after, swept } = cancelledAtVerdict('hb-mgmt-cards-past-', 'mc_past', 'c_past', verdict, verdict + 7 * DAY + HOUR);
  expect(claimOf(after, 'mc_past')).toBe('c_past');
  expect(after.getMgmtProposal('c_past')).toBeUndefined();
  expect(swept).toBe(1);
});

/**
 * The cards' operations as the services and Store's callers use them, written
 * out here rather than taken from the store. Store delegates the read and the
 * list (the management routes', Recommended's and the request ledger's); the
 * put (the cards service's and the guard's) and the resolve (the service's)
 * are reached through store.mgmtCards only, tests too (HB-1762).
 */
interface CardOperations {
  putMgmtProposal(rec: { id: string; ownerId: string; status: string; createdAtMs: number; expiresAtMs: number }): void;
  getMgmtProposal<T>(id: string): (T & { status: string; outcome?: string }) | undefined;
  resolveMgmtProposal(id: string, status: string, nowMs: number): boolean;
  listMgmtProposals<T>(ownerId: string, nowMs: number): Array<T & { status: string; outcome?: string; resolvedAtMs?: number }>;
}
/** Those Store delegates. */
type StoreDelegated = 'getMgmtProposal' | 'listMgmtProposals';

/** The cards' operations only the cards service, the start and the ledger's backfill make: not on Store. */
interface ServiceOperations {
  fileMgmtProposal(rec: { id: string; ownerId: string; status: string; createdAtMs: number; expiresAtMs: number }, cap: number, nowMs: number): boolean;
  waitingMgmtProposals(ownerId: string, nowMs: number): number;
  setMgmtProposalOutcome(id: string, outcome: string, decidedFrom: string): boolean;
  markInterruptedMgmtProposals(outcomeOf: (rec: { summary?: string; tool?: string }) => string, nowMs?: number): Array<{ id: string; ownerId: string; summary: string; tool?: string }>;
  setMgmtProposalRefiled(id: string, newId: string): boolean;
  sweepMgmtProposals(nowMs: number): number;
  confirmedModelProposals(): Array<{ id: string; ownerId: string; record: unknown; outcome?: string; resolvedAtMs?: number }>;
}

/** What only an account's delete asks of it (OWNER_CLEANUP, src/store/ownerCleanup.ts, HB-1742): not on Store. */
interface AccountDeleteOperations {
  forgetMgmtProposals(ownerId: string): number;
}

/** A store type as one flat object, its feature stores flattened too, so an intersection compares by its members. */
type Flat<T> = { [K in keyof T]: K extends 'mgmtCards' | 'modelLedger' ? { [M in keyof T[K]]: T[K][M] } : T[K] };
type Shape<T> = { [K in keyof T]: T[K] };

it("the cards' store holds exactly the cards' operations and the account delete's one, and Store delegates two with the same signatures, the read and the list its routes use: no longer the put and the resolve (HB-1762)", () => {
  expectTypeOf<keyof MgmtCardStore>().toEqualTypeOf<keyof CardOperations | keyof ServiceOperations | keyof AccountDeleteOperations>();
  expectTypeOf<Pick<MgmtCardStore, keyof CardOperations>>().toEqualTypeOf<CardOperations>();
  expectTypeOf<Pick<MgmtCardStore, keyof ServiceOperations>>().toEqualTypeOf<ServiceOperations>();
  expectTypeOf<Pick<MgmtCardStore, keyof AccountDeleteOperations>>().toEqualTypeOf<AccountDeleteOperations>();
  expectTypeOf<Pick<Store, StoreDelegated>>().toEqualTypeOf<Pick<CardOperations, StoreDelegated>>();
  expectTypeOf<Extract<keyof Store, Exclude<keyof CardOperations, StoreDelegated> | keyof ServiceOperations | keyof AccountDeleteOperations | 'moveModelChangeGuard'>>().toEqualTypeOf<never>();
  expectTypeOf<Store['mgmtCards']>().toEqualTypeOf<MgmtCardStore>();
  // The account's delete reaches the cards through their own store, and only to forget them.
  expectTypeOf<Shape<OwnerRowStores['mgmtCards']>>().toEqualTypeOf<AccountDeleteOperations>();
  expectTypeOf<'forgetMgmtProposals' extends keyof OwnerRowStores ? true : false>().toEqualTypeOf<false>();
});

it("the cards service takes only the cards' eight operations it uses, the ledger's move of a guard's claim and the transaction; the start's mark only the mark", () => {
  expectTypeOf<Parameters<typeof createMgmtCards>[0]>().toEqualTypeOf<{ store: MgmtCardsStore }>();
  expectTypeOf<Flat<MgmtCardsStore>>().toEqualTypeOf<{
    mgmtCards: Pick<CardOperations, 'getMgmtProposal' | 'putMgmtProposal' | 'resolveMgmtProposal'>
      & Pick<ServiceOperations, 'fileMgmtProposal' | 'waitingMgmtProposals' | 'sweepMgmtProposals' | 'setMgmtProposalOutcome' | 'setMgmtProposalRefiled'>;
    modelLedger: { moveModelChangeGuard(id: string, from: string, to: string): boolean };
    transact<T>(fn: () => T, mode?: 'deferred' | 'immediate'): T;
  } extends infer E ? Flat<E> : never>();
  expectTypeOf<Parameters<typeof markInterruptedConfirms>>().toEqualTypeOf<[InterruptedCardsStore]>();
  expectTypeOf<Flat<InterruptedCardsStore>>().toEqualTypeOf<{ mgmtCards: Pick<ServiceOperations, 'markInterruptedMgmtProposals'> }>();
  type Tell = Parameters<typeof tellInterruptedConfirms>[1];
  expectTypeOf<Shape<Tell>>().toEqualTypeOf<{
    store: Pick<Store, 'listAllActiveAgents'>;
    providerFor(hostId: string): RuntimeProvider;
    bootUpWait: UpWait;
    notify(ownerId: string, body: string): Promise<unknown>;
    warn(detail: object, message: string): void;
  }>();
  expectTypeOf<Tell['store']['listAllActiveAgents']>().toEqualTypeOf<() => Agent[]>();
});

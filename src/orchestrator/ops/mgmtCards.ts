import { containerUp, type UpWait } from '../coordination/afterRestart.js';
import type { RuntimeProvider } from '../../providers/provider.js';
import { quoteOutput } from '../../ops/notify.js';
import { PendingStore, type PendingConfirm } from '../../mgmt/pendingStore.js';
import type { InterruptedCard, MgmtCardStore } from '../../store/mgmtCardStore.js';
import type { ModelLedgerStore } from '../../store/modelLedgerStore.js';
import type { Store } from '../../store/store.js';

/**
 * The cards a management agent files, as the store keeps them (HB-1621; this
 * was the routes' own, in src/api/ops/mgmtChat.ts): the pending-card store
 * the confirming brokers share, backed by the cards' store (MgmtCardStore,
 * src/store/mgmtCardStore.ts) and kept a day; a card's outcome; a card a
 * restart cut off, filed again; and, at the start, the cards a previous
 * process was carrying out. The routes ask who may and word
 * the answer; each change of a card is an operation here.
 *
 * Built once by `registerRoutes` (src/api/routes.ts) and handed to the
 * management routes. No state of its own: `pending` keeps its records in the
 * store (its in-memory map, `#map` in src/mgmt/pendingStore.ts, is unused when
 * backed). Its hourly sweep is the routes' timer.
 */
export interface MgmtCards {
  /**
   * The cards, server-stored, single-use and TTL'd: what each broker files and
   * confirms. A new card is filed only while fewer than OPEN_CARDS_CAP of its
   * owner's wait, counted in the insert's one statement; create throws
   * FilingRefused (src/mgmt/pendingStore.ts) when the list is full (HB-1762).
   */
  pending: PendingStore;
  /** How many of the owner's cards wait now: what the open limit counts, for the words before a filing. */
  waiting(ownerId: string): number;
  /**
   * What a confirmed or cancelled card did, for the home screen's Recent:
   * written only over the answer its claim wrote (`decidedFrom`), while the
   * card has no outcome yet (HB-1762). False when nothing was written.
   */
  recordOutcome(id: string, decidedFrom: PendingConfirm['status'], text: string): boolean;
  /**
   * File it again (HB-1053): a fresh card of `ownerId`'s with the same change,
   * good as long as the first was, and in the same transaction the first
   * marked as filed again and the quality guard's ledger moved to the new
   * card. Throws RefiledMeanwhile when another process filed it again
   * after `old` was read, or removed the card, or FilingRefused when the owner's list is full,
   * counted in the new card's insert: nothing is written either way.
   */
  refile(ownerId: string, old: PendingConfirm): PendingConfirm;
}

/** At most this many of an owner's cards wait at once: the management agents' door files no more, and File it again refuses. */
export const OPEN_CARDS_CAP = 20;

/**
 * A card filed again by someone else after the caller read it (two Hatchabot
 * processes on one data folder pressing File it again): `refile` wrote nothing, and the
 * route answers as it does a card it sees was filed again (HB-1765).
 */
export class RefiledMeanwhile extends Error {
  constructor(readonly id: string) {
    super(`The card ${id} was filed again meanwhile.`);
    this.name = 'RefiledMeanwhile';
  }
}

/**
 * What the service takes of the store: the cards' eight operations it uses
 * (`store.mgmtCards`, src/store/mgmtCardStore.ts), the ledger's move of a
 * guard's claim to a card filed again (`store.modelLedger`), and, of Store,
 * the transaction File it again runs in; nothing else
 * (test/mgmtCardStore.test.ts holds the type).
 */
export type MgmtCardsStore = {
  mgmtCards: Pick<MgmtCardStore, 'getMgmtProposal' | 'putMgmtProposal' | 'fileMgmtProposal' | 'waitingMgmtProposals' | 'resolveMgmtProposal'
    | 'sweepMgmtProposals' | 'setMgmtProposalOutcome' | 'setMgmtProposalRefiled'>;
  modelLedger: Pick<ModelLedgerStore, 'moveModelChangeGuard'>;
} & Pick<Store, 'transact'>;

export function createMgmtCards(deps: { store: MgmtCardsStore }): MgmtCards {
  const { store } = deps;
  const { mgmtCards: cards, modelLedger: ledger } = store;
  const pending = new PendingStore({
    ttlMs: 24 * 3600_000,
    backing: {
      get: (id) => cards.getMgmtProposal<PendingConfirm>(id) as PendingConfirm | undefined,
      put: (rec) => cards.putMgmtProposal(rec),
      // A new card: only while the owner's list has room, counted in the insert itself (HB-1762).
      file: (rec) => cards.fileMgmtProposal(rec, OPEN_CARDS_CAP, Date.now()),
      resolve: (id, status) => cards.resolveMgmtProposal(id, status, Date.now()),
      sweep: (now) => cards.sweepMgmtProposals(now),
    },
  });
  return {
    pending,
    waiting: (ownerId) => cards.waitingMgmtProposals(ownerId, Date.now()),
    recordOutcome: (id, decidedFrom, text) => cards.setMgmtProposalOutcome(id, text, decidedFrom),
    refile: (ownerId, old) => store.transact(() => {
      const rec = pending.create({
        ownerId, chatId: old.chatId, fromUserId: old.fromUserId, tool: old.tool, resolved: old.resolved, summary: old.summary,
        source: old.source, note: old.note, risk: old.risk, refiledFrom: old.id, firstFiledAtMs: old.firstFiledAtMs ?? old.createdAtMs,
      }, Math.max(0, old.expiresAtMs - old.createdAtMs));
      if (!cards.setMgmtProposalRefiled(old.id, rec.id)) throw new RefiledMeanwhile(old.id);
      // The guard's switch back: the model change's ledger named the card a restart cut off (its guardCard).
      if (old.resolved?.guardOf) ledger.moveModelChangeGuard(old.resolved.guardOf, old.id, rec.id);
      return rec;
    }),
  };
}

/** What the start's mark takes of the store: the cards' mark, and nothing else (test/mgmtCardStore.test.ts holds the type). */
export type InterruptedCardsStore = { mgmtCards: Pick<MgmtCardStore, 'markInterruptedMgmtProposals'> };

/**
 * Cards a confirm was carrying out when the process ended (HB-1053). A confirm
 * marks its card confirmed before the change runs, so that a second tap cannot
 * run it twice; a restart between the two left the card confirmed with no
 * outcome, the change not made, and nothing said: the card was gone from the
 * list and confirming it again was "Already handled". Run at start-up, before
 * anything can confirm, so each one found is a previous process's. Each is
 * told, as a failure is, and never run again: it may have happened in part.
 */
export function markInterruptedConfirms(store: InterruptedCardsStore): InterruptedConfirm[] {
  return store.mgmtCards.markInterruptedMgmtProposals((rec) =>
    `⚠ Interrupted — ${rec.summary ?? rec.tool ?? 'a change'}: Hatchabot restarted while it was carrying this out, so it may not have happened, or only in part. Check, and if it is not done, File it again.`);
}
export type InterruptedConfirm = InterruptedCard;

/**
 * What the owner's management agent is told at start about their cards a
 * restart cut off (HB-1053; routes.ts `tellInterruptedConfirms`): each one's
 * first line, quoted, since a card's words can come from what the agent read.
 */
export function interruptedConfirmsNote(cards: InterruptedConfirm[]): string {
  const one = cards.length === 1;
  const shown = cards.slice(0, 5).map((c) => `"${quoteOutput(c.summary.split('\n')[0] ?? c.tool, 200)}"`);
  const more = cards.length > shown.length ? ` and ${cards.length - shown.length} more` : '';
  return `Hatchabot restarted while it was carrying out ${one ? 'a change' : `${cards.length} changes`} your owner had confirmed, so ${one ? 'it' : 'they'} may not have happened, or only in part: ${shown.join('; ')}${more}. `
    + `${one ? 'Its card' : 'Their cards'} on the Hatchabot home screen, under Alerts, ${one ? 'says' : 'say'} Interrupted, with a File it again button that files the same change again for them to confirm. Nothing is tried again by itself.`;
}

/** Send one note per owner once their management agent can receive it. */
export async function tellInterruptedConfirms(cards: InterruptedConfirm[], deps: {
  store: Pick<Store, 'listAllActiveAgents'>;
  providerFor(hostId: string): RuntimeProvider;
  bootUpWait: UpWait;
  notify(ownerId: string, body: string): Promise<unknown>;
  warn(detail: object, message: string): void;
}): Promise<void> {
  const { store, providerFor, bootUpWait, notify, warn } = deps;
  const owners = cards.map((c) => c.ownerId).filter((o, i, all) => all.indexOf(o) === i);
  await Promise.all(owners.map(async (ownerId) => {
    try {
      const ops = store.listAllActiveAgents().find((a) => a.ownerId === ownerId && a.ops);
      if (!ops || ops.state !== 'RUNNING' || !ops.runtimeRef) return;
      if (!(await containerUp(providerFor(ops.hostId), ops.runtimeRef, bootUpWait))) return;
      await notify(ownerId, interruptedConfirmsNote(cards.filter((c) => c.ownerId === ownerId)));
    } catch (err) { warn({ ownerId, err: String(err) }, 'mgmt.interrupted_note_failed'); }
  }));
}

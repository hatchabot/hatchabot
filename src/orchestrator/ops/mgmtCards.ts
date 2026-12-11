import { containerUp, type UpWait } from '../coordination/afterRestart.js';
import type { RuntimeProvider } from '../../providers/provider.js';
import { quoteOutput } from '../../ops/notify.js';
import { PendingStore, type PendingConfirm } from '../../mgmt/pendingStore.js';
import type { Store } from '../../store/store.js';

/**
 * The cards a management agent files, as the store keeps them (HB-1621; this
 * was the routes' own, in src/api/ops/mgmtChat.ts): the pending-card store
 * the confirming brokers share, backed by the store and kept a day; a card's
 * outcome; a card a restart cut off, filed again; and, at the start, the
 * cards a previous process was carrying out. The routes ask who may and word
 * the answer; each change of a card is an operation here.
 *
 * Built once by `registerRoutes` (src/api/routes.ts) and handed to the
 * management routes. No state of its own: `pending` keeps its records in the
 * store (its in-memory map, `#map` in src/mgmt/pendingStore.ts, is unused when
 * backed). Its hourly sweep is the routes' timer.
 */
export interface MgmtCards {
  /** The cards, server-stored, single-use and TTL'd: what each broker files and confirms. */
  pending: PendingStore;
  /** What a confirmed or cancelled card did, for the home screen's Recent. */
  recordOutcome(id: string, text: string): void;
  /**
   * File it again (HB-1053): a fresh card of `ownerId`'s with the same change,
   * good as long as the first was, and in the same transaction the first
   * marked as filed again and the quality guard's ledger moved to the new
   * card. Throws when it was filed again meanwhile: nothing is written.
   */
  refile(ownerId: string, old: PendingConfirm): PendingConfirm;
}

export function createMgmtCards(deps: { store: Store }): MgmtCards {
  const { store } = deps;
  const pending = new PendingStore({
    ttlMs: 24 * 3600_000,
    backing: {
      get: (id) => store.getMgmtProposal<PendingConfirm>(id) as PendingConfirm | undefined,
      put: (rec) => store.putMgmtProposal(rec),
      resolve: (id, status) => store.resolveMgmtProposal(id, status, Date.now()),
      sweep: (now) => store.sweepMgmtProposals(now),
    },
  });
  return {
    pending,
    recordOutcome: (id, text) => store.setMgmtProposalOutcome(id, text),
    refile: (ownerId, old) => store.transact(() => {
      const rec = pending.create({
        ownerId, chatId: old.chatId, fromUserId: old.fromUserId, tool: old.tool, resolved: old.resolved, summary: old.summary,
        source: old.source, note: old.note, risk: old.risk, refiledFrom: old.id, firstFiledAtMs: old.firstFiledAtMs ?? old.createdAtMs,
      }, Math.max(0, old.expiresAtMs - old.createdAtMs));
      if (!store.setMgmtProposalRefiled(old.id, rec.id)) throw new Error('filed again meanwhile');
      // The guard's switch back: the model change's ledger named the card a restart cut off (its guardCard).
      if (old.resolved?.guardOf) store.moveModelChangeGuard(old.resolved.guardOf, old.id, rec.id);
      return rec;
    }),
  };
}

/**
 * Cards a confirm was carrying out when the process ended (HB-1053). A confirm
 * marks its card confirmed before the change runs, so that a second tap cannot
 * run it twice; a restart between the two left the card confirmed with no
 * outcome, the change not made, and nothing said: the card was gone from the
 * list and confirming it again was "Already handled". Run at start-up, before
 * anything can confirm, so each one found is a previous process's. Each is
 * told, as a failure is, and never run again: it may have happened in part.
 */
export function markInterruptedConfirms(store: Store): InterruptedConfirm[] {
  return store.markInterruptedMgmtProposals((rec) =>
    `⚠ Interrupted — ${rec.summary ?? rec.tool ?? 'a change'}: Hatchabot restarted while it was carrying this out, so it may not have happened, or only in part. Check, and if it is not done, File it again.`);
}
export type InterruptedConfirm = ReturnType<Store['markInterruptedMgmtProposals']>[number];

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

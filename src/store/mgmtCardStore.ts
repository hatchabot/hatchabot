import type Database from 'better-sqlite3';

/** What the store reads of a card it is given (PendingConfirm, src/mgmt/pendingStore.ts); the whole record is kept as given. */
export interface MgmtCardRecord { id: string; ownerId: string; status: string; createdAtMs: number; expiresAtMs: number }

/** A card a restart cut off, as the start marked it (markInterruptedMgmtProposals). */
export interface InterruptedCard { id: string; ownerId: string; summary: string; tool?: string }

/** A confirmed set_model card, for the start-up backfill of the model-change ledger. */
export interface ConfirmedModelCard { id: string; ownerId: string; record: unknown; outcome?: string; resolvedAtMs?: number }

/** JSON.parse that survives a torn value: one bad record is skipped, never the list. */
function parsed<T>(raw: string, fallback: T): T {
  try { return JSON.parse(raw) as T; } catch { return fallback; }
}

/**
 * The management cards (src/orchestrator/ops/mgmtCards.ts, the home screen's
 * Alerts and Recommended): a change a management agent, the owner's chat or
 * the quality guard prepared, waiting for its owner's Confirm, and what it did
 * (`mgmt_proposals`, one row per card). On the Store's own connection, so
 * each write is part of any transaction it runs in (File it again's, the
 * guard's claim and its card). A card is resolved once, by one conditional
 * statement (pending → confirmed, cancelled or expired), so two presses never
 * both run it. Its owner is the row's, not the record's: first-account
 * adoption moves the row (OWNER_COLUMNS, src/store/store.ts) and every read
 * answers with it. A put of a card already there changes its record only,
 * never its status or owner. A card filed through the cards service (the
 * management agents' door, File it again) is written only while fewer than
 * the open limit of its owner's cards wait, the count in the insert's one
 * statement; the list is one read; a card's outcome is written only over the
 * answer it was decided from, once (HB-1762). The start marks a confirmed card
 * with no outcome (a restart cut its change off) interrupted, in one immediate
 * transaction, once; File it again marks it once, in one transaction. The hourly sweep expires what
 * is overdue and forgets what was answered more than a week ago, never a card
 * still waiting. What an account leaves when it goes is taken here too
 * (forgetMgmtProposals, its OWNER_CLEANUP step). The ledger's side of a
 * guard's card (its claim, moved to a card filed again, and let go at the
 * start when its card is not here) is ModelLedgerStore's (modelLedgerStore.ts).
 */
export class MgmtCardStore {
  constructor(private readonly db: Database.Database) {}

  /** A new card, or a card already there written again: then only its record changes (not its status or owner). */
  putMgmtProposal(rec: MgmtCardRecord): void {
    this.db.prepare(
      `INSERT INTO mgmt_proposals (id, owner_id, record, status, created_at_ms, expires_at_ms)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET record = excluded.record`,
    ).run(rec.id, rec.ownerId, JSON.stringify(rec), rec.status, rec.createdAtMs, rec.expiresAtMs);
  }

  /**
   * A new card, filed only while fewer than `cap` of its owner's cards wait
   * (unexpired at `nowMs`): the count and the insert are one statement, so a
   * card another connection files first is counted whatever the writers'
   * order, and two filings that each counted one short never make one over
   * the limit (HB-1762). False when it was refused: nothing was written.
   */
  fileMgmtProposal(rec: MgmtCardRecord, cap: number, nowMs: number): boolean {
    return this.db.prepare(
      `INSERT INTO mgmt_proposals (id, owner_id, record, status, created_at_ms, expires_at_ms)
       SELECT @id, @ownerId, @record, @status, @createdAtMs, @expiresAtMs
       WHERE (SELECT COUNT(*) FROM mgmt_proposals WHERE owner_id = @ownerId AND status = 'pending' AND expires_at_ms > @nowMs) < @cap`,
    ).run({ id: rec.id, ownerId: rec.ownerId, record: JSON.stringify(rec), status: rec.status, createdAtMs: rec.createdAtMs, expiresAtMs: rec.expiresAtMs, nowMs, cap }).changes === 1;
  }

  /** How many of the owner's cards wait (unexpired at `nowMs`), in one statement: what the open limit counts. */
  waitingMgmtProposals(ownerId: string, nowMs: number): number {
    return (this.db.prepare(`SELECT COUNT(*) AS n FROM mgmt_proposals WHERE owner_id = ? AND status = 'pending' AND expires_at_ms > ?`).get(ownerId, nowMs) as { n: number }).n;
  }

  getMgmtProposal<T>(id: string): (T & { status: string; outcome?: string }) | undefined {
    const r = this.db.prepare(`SELECT owner_id, record, status, outcome FROM mgmt_proposals WHERE id = ?`).get(id) as { owner_id: string; record: string; status: string; outcome: string | null } | undefined;
    if (!r) return undefined;
    const rec = parsed<T | undefined>(r.record, undefined);
    // Ownership can move during first-account adoption. The SQL owner is
    // authoritative, including for records written before that migration.
    return rec ? { ...rec, ownerId: r.owner_id, status: r.status, outcome: r.outcome ?? undefined } : undefined;
  }

  /** pending → status, once. False when someone else already resolved it. */
  resolveMgmtProposal(id: string, status: string, nowMs: number): boolean {
    return this.db.prepare(`UPDATE mgmt_proposals SET status = ?, resolved_at_ms = ? WHERE id = ? AND status = 'pending'`).run(status, nowMs, id).changes === 1;
  }

  /**
   * What a confirm or cancel did, written only over the answer it was decided
   * from (`decidedFrom`: the status its claim wrote) while the card has no
   * outcome yet, in one statement: a card another connection marked
   * interrupted meanwhile, or answered otherwise, keeps what it says
   * (HB-1762). False when nothing was written.
   */
  setMgmtProposalOutcome(id: string, outcome: string, decidedFrom: string): boolean {
    return this.db.prepare(`UPDATE mgmt_proposals SET outcome = ? WHERE id = ? AND status = ? AND outcome IS NULL`).run(outcome.slice(0, 2000), id, decidedFrom).changes === 1;
  }

  /**
   * Confirmed cards with no outcome get the one given (a confirm a restart cut
   * off, HB-1053), are marked `interrupted` in their record, and count as
   * resolved now, so the home screen shows each for its hour from this start,
   * however long Hatchabot was down. One immediate transaction: all are marked
   * or none, and the writer's lock is taken before the read, so another
   * process writing meanwhile makes it wait its turn rather than fail
   * (SQLITE_BUSY, `mgmt.interrupted_confirms_unmarked`, HB-1762). The cards
   * marked.
   */
  markInterruptedMgmtProposals(outcomeOf: (rec: { summary?: string; tool?: string }) => string, nowMs = Date.now()): InterruptedCard[] {
    return this.db.transaction(() => {
      const rows = this.db.prepare(`SELECT id, owner_id, record FROM mgmt_proposals WHERE status = 'confirmed' AND outcome IS NULL ORDER BY created_at_ms`).all() as Array<{ id: string; owner_id: string; record: string }>;
      const set = this.db.prepare(`UPDATE mgmt_proposals SET outcome = ?, record = ?, resolved_at_ms = ? WHERE id = ? AND outcome IS NULL`);
      return rows.map((r) => {
        const rec = parsed<Record<string, unknown>>(r.record, {});
        const card = { summary: typeof rec.summary === 'string' ? rec.summary : undefined, tool: typeof rec.tool === 'string' ? rec.tool : undefined };
        set.run(outcomeOf(card).slice(0, 2000), JSON.stringify({ ...rec, interrupted: true }), nowMs, r.id);
        return { id: r.id, ownerId: r.owner_id, summary: card.summary ?? card.tool ?? 'a change', ...(card.tool ? { tool: card.tool } : {}) };
      });
    }).immediate();
  }

  /** An interrupted card filed again as `newId` (HB-1053): once, in one transaction. False when it was already, or is gone. */
  setMgmtProposalRefiled(id: string, newId: string): boolean {
    return this.db.transaction(() => {
      const r = this.db.prepare(`SELECT record FROM mgmt_proposals WHERE id = ?`).get(id) as { record: string } | undefined;
      const rec = r && parsed<Record<string, unknown> | undefined>(r.record, undefined);
      if (!rec || rec.refiledAs) return false;
      this.db.prepare(`UPDATE mgmt_proposals SET record = ? WHERE id = ?`).run(JSON.stringify({ ...rec, refiledAs: newId }), id);
      return true;
    })();
  }

  /**
   * Every card still waiting (unexpired), and the last day's resolved ones —
   * at most 50 of those, newest first. One limit over both let a busy day's
   * resolved cards push a waiting one out, and with it its confirm and cancel
   * and its place in the open-card count (audit #080). One read, each part
   * with its own limit: a card another connection answered between two reads
   * was listed twice, waiting and answered (HB-1762).
   */
  listMgmtProposals<T>(ownerId: string, nowMs: number): Array<T & { status: string; outcome?: string; resolvedAtMs?: number }> {
    type Row = { record: string; status: string; outcome: string | null; resolved_at_ms: number | null; created_at_ms: number; part: number };
    const rows = (this.db.prepare(
      `SELECT * FROM (SELECT record, status, outcome, resolved_at_ms, created_at_ms, 0 AS part FROM mgmt_proposals
         WHERE owner_id = @ownerId AND status = 'pending' AND expires_at_ms > @nowMs
         ORDER BY created_at_ms DESC LIMIT 500)
       UNION ALL
       SELECT * FROM (SELECT record, status, outcome, resolved_at_ms, created_at_ms, 1 AS part FROM mgmt_proposals
         WHERE owner_id = @ownerId AND status != 'pending' AND resolved_at_ms > @since
         ORDER BY created_at_ms DESC LIMIT 50)`,
    ).all({ ownerId, nowMs, since: nowMs - 24 * 3600_000 }) as Row[])
      // Newest first, a waiting card before an answered one of the same time, as the two reads were.
      .sort((a, b) => b.created_at_ms - a.created_at_ms || a.part - b.part);
    return rows.flatMap((r) => {
      const rec = parsed<T | undefined>(r.record, undefined);
      return rec ? [{ ...rec, ownerId, status: r.status, outcome: r.outcome ?? undefined, resolvedAtMs: r.resolved_at_ms ?? undefined }] : [];
    });
  }

  /** Expire overdue ones; forget anything resolved more than a week ago. */
  sweepMgmtProposals(nowMs: number): number {
    this.db.prepare(`UPDATE mgmt_proposals SET status = 'expired', resolved_at_ms = ? WHERE status = 'pending' AND expires_at_ms <= ?`).run(nowMs, nowMs);
    return this.db.prepare(`DELETE FROM mgmt_proposals WHERE status != 'pending' AND resolved_at_ms < ?`).run(nowMs - 7 * 24 * 3600_000).changes;
  }

  /** Every card of an account being deleted (HB-1742, its OWNER_CLEANUP step): only it read or confirmed them. The rows gone. */
  forgetMgmtProposals(ownerId: string): number {
    return this.db.prepare(`DELETE FROM mgmt_proposals WHERE owner_id = ?`).run(ownerId).changes;
  }

  /** Confirmed set_model cards, for the start-up backfill of the model-change ledger (a week is all the table keeps). */
  confirmedModelProposals(): ConfirmedModelCard[] {
    const rows = this.db.prepare(`SELECT id, owner_id, record, outcome, resolved_at_ms FROM mgmt_proposals WHERE status = 'confirmed' ORDER BY resolved_at_ms`)
      .all() as Array<{ id: string; owner_id: string; record: string; outcome: string | null; resolved_at_ms: number | null }>;
    return rows.flatMap((r) => {
      const record = parsed<{ tool?: string } | undefined>(r.record, undefined);
      return record?.tool === 'set_model' ? [{ id: r.id, ownerId: r.owner_id, record, outcome: r.outcome ?? undefined, resolvedAtMs: r.resolved_at_ms ?? undefined }] : [];
    });
  }
}

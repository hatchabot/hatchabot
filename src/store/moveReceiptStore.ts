import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';

export type MoveState = 'running' | 'landed' | 'failed' | 'unknown';
export interface MoveStatus { state: MoveState; closedForMs?: number }
type Outcome = 'landed' | 'failed';

export interface MoveReceipt {
  id: string;
  ownerId: string;
  opId: string | null;
  outcome: Outcome | null;
  bootId: string;
  generation: string;
  createdAt: string;
  closed: number;
}

/** Identifies one delivery even after its move id has been pruned and reused. */
export interface MoveLease {
  id: string;
  moveId: string;
  generation: string;
  repeat: boolean;
}

export const MOVE_RETENTION_MS = 90 * 86_400_000;
const MAX_OFFERS_PER_ACCOUNT = 16;
const MAX_RECEIPTS_PER_ACCOUNT = 128;
const MAX_CANCELLATIONS_PER_ACCOUNT = 128;

// A delivery may still be reading its file, running its import or cleaning up.
const NO_LIVE_DELIVERY = `AND NOT EXISTS (SELECT 1 FROM move_request_leases WHERE move_id = move_receipts.id AND op_id IS NULL)
AND NOT EXISTS (
  SELECT 1 FROM operations o LEFT JOIN agents a ON a.id = o.agent_id
  WHERE o.id IN (SELECT op_id FROM move_request_leases WHERE move_id = move_receipts.id
                 UNION ALL SELECT move_receipts.op_id)
    AND (o.status NOT IN ('succeeded','failed','rolled_back')
      OR (o.status IN ('failed','rolled_back') AND a.state != 'DELETED')))`;

export function isOfferedMoveId(id: string | undefined): boolean {
  return !!id && /^m1-[0-9a-f-]{36}$/.test(id);
}

/** Destination-side moves, on Store's connection so imports can link their
 * operation in the transaction that first makes the agent and its operation. */
export class MoveReceiptStore {
  private readonly pendingLeaseFinishes = new Map<string, () => void>();

  constructor(private readonly db: Database.Database) {}

  /** Only an actual move asks preflight for a new id. First admission consumes
   * the offer in its transaction. Pruning its receipt can never recreate the offer. */
  offerMove(ownerId: string): string {
    return this.db.transaction(() => {
      const id = `m1-${randomUUID()}`;
      const now = Date.now();
      this.db.prepare('INSERT INTO move_offers (id, owner_id, issued_at) VALUES (?, ?, ?)').run(id, ownerId, now);
      // Keep current, usable offers first. Insertion order also distinguishes
      // repeat preflights issued in the same millisecond.
      this.db.prepare(`DELETE FROM move_offers WHERE rowid IN (
        SELECT offer.rowid FROM move_offers offer WHERE offer.owner_id = ?
        ORDER BY (offer.issued_at > ? AND offer.issued_at <= ? AND NOT EXISTS (
          SELECT 1 FROM move_cancellations c WHERE c.owner_id = offer.owner_id AND c.move_id = offer.id
        )) DESC, offer.rowid DESC LIMIT -1 OFFSET ?
      )`).run(ownerId, now - MOVE_RETENTION_MS, now, MAX_OFFERS_PER_ACCOUNT);
      return id;
    }).immediate();
  }

  private openOfferOwner(id: string, now: number): string | undefined {
    return this.db.prepare('SELECT owner_id FROM move_offers WHERE id = ? AND issued_at > ? AND issued_at <= ?')
      .pluck().get(id, now - MOVE_RETENTION_MS, now) as string | undefined;
  }

  getMoveReceipt(id: string): MoveReceipt | undefined {
    return this.db.prepare(`SELECT id, owner_id AS ownerId, op_id AS opId, outcome, boot_id AS bootId,
      created_at AS createdAt, generation, closed FROM move_receipts WHERE id = ?`).get(id) as MoveReceipt | undefined;
  }

  private cancellation(id: string, ownerId: string, now: number): MoveStatus | undefined {
    const at = this.db.prepare('SELECT closed_at FROM move_cancellations WHERE owner_id = ? AND move_id = ?')
      .pluck().get(ownerId, id) as number | undefined;
    if (at === undefined) return;
    const remaining = at + MOVE_RETENTION_MS - now;
    return remaining > 0 ? { state: 'failed', closedForMs: remaining } : { state: 'unknown' };
  }

  private pruneExpired(ownerId: string, now: number): void {
    // An unlinked lease still owns its delivery until completion or startup recovery.
    this.db.prepare(`DELETE FROM move_receipts WHERE owner_id = ? AND created_at < ?
      ${NO_LIVE_DELIVERY}`).run(ownerId, new Date(now - MOVE_RETENTION_MS).toISOString());
  }

  /** Admit one delivery under the same write lock as a poll that can close it. */
  insertMoveReceipt(r: { id: string; ownerId: string; bootId: string }, now = Date.now()): MoveLease | 'closed' {
    return this.db.transaction(() => {
      const at = new Date(now).toISOString();
      this.pruneExpired(r.ownerId, now);
      if (this.cancellation(r.id, r.ownerId, now)?.state === 'failed') return 'closed' as const;
      let receipt = this.getMoveReceipt(r.id);
      const repeat = !!receipt;
      if (!receipt) {
        // Reserve room before accepting a first delivery, even when its import will be refused.
        if (this.db.prepare('SELECT 1 FROM move_receipts WHERE owner_id = ? LIMIT 1 OFFSET ?')
          .get(r.ownerId, MAX_RECEIPTS_PER_ACCOUNT - 1)) return 'closed' as const;
        if (isOfferedMoveId(r.id)) {
          if (this.openOfferOwner(r.id, now) !== r.ownerId) return 'closed' as const;
          this.db.prepare('DELETE FROM move_offers WHERE id = ?').run(r.id);
        }
        const generation = randomUUID();
        this.db.prepare(`INSERT INTO move_receipts (id, owner_id, boot_id, created_at, updated_at, generation)
          VALUES (?, ?, ?, ?, ?, ?)`).run(r.id, r.ownerId, r.bootId, at, at, generation);
        receipt = { ...r, createdAt: at, generation, closed: 0, outcome: null, opId: null };
      }
      if (receipt.ownerId !== r.ownerId) return 'closed' as const;
      if (receipt.closed) return 'closed' as const;
      const lease = { id: randomUUID(), moveId: r.id, generation: receipt.generation, repeat };
      this.db.prepare(`INSERT INTO move_request_leases (id, move_id, generation, boot_id)
        VALUES (?, ?, ?, ?)`).run(lease.id, r.id, lease.generation, r.bootId);
      return lease;
    }).immediate();
  }

  linkMoveOperation(lease: MoveLease, opId: string): boolean {
    return this.db.prepare(`UPDATE move_request_leases SET op_id = ? WHERE id = ? AND generation = ?`)
      .run(opId, lease.id, lease.generation).changes === 1;
  }

  /** The reserver can replace a repeat. A repeat can replace only an undone import. */
  attachMoveOperation(lease: MoveLease, opId: string): boolean {
    return this.db.prepare(`UPDATE move_receipts SET op_id = ?, updated_at = ?
      WHERE id = ? AND generation = ? AND closed = 0 AND outcome IS NOT 'landed' AND (? = 0 OR op_id IS NULL OR EXISTS (
        SELECT 1 FROM operations o LEFT JOIN agents a ON a.id = o.agent_id
        WHERE o.id = move_receipts.op_id AND o.status IN ('rolled_back', 'failed') AND (a.id IS NULL OR a.state = 'DELETED')))`)
      .run(opId, new Date().toISOString(), lease.moveId, lease.generation, Number(lease.repeat)).changes === 1;
  }

  private setMoveOutcome(lease: MoveLease, outcome: Outcome, ofOp: string | null): void {
    this.db.prepare(`UPDATE move_receipts SET outcome = ?, updated_at = ? WHERE id = ? AND generation = ? AND op_id IS ?`)
      .run(outcome, new Date().toISOString(), lease.moveId, lease.generation, ofOp);
  }

  finishMoveLease(lease: MoveLease, op: string | null, attached: boolean, outcome?: Outcome): void {
    const finish = this.db.transaction(() => {
      if (outcome === 'landed' && op) {
        const at = new Date().toISOString();
        this.db.prepare(`UPDATE move_receipts SET op_id = ?, outcome = 'landed', created_at = ?, updated_at = ?
          WHERE id = ? AND generation = ? AND (op_id IS NOT ? OR outcome IS NOT 'landed')
            AND EXISTS (SELECT 1 FROM move_request_leases WHERE id = ? AND generation = ? AND op_id = ?)`)
          .run(op, at, at, lease.moveId, lease.generation, op, lease.id, lease.generation, op);
        this.db.prepare(`UPDATE move_request_leases SET landed = 1 WHERE id = ? AND generation = ? AND op_id = ?`)
          .run(lease.id, lease.generation, op);
      } else if (outcome && (!lease.repeat || attached)) {
        this.setMoveOutcome(lease, outcome, op);
      }
      this.db.prepare(`DELETE FROM move_request_leases WHERE id = ? AND generation = ? AND op_id IS NULL`)
        .run(lease.id, lease.generation);
    }).immediate;
    try {
      finish();
      this.pendingLeaseFinishes.delete(lease.id);
    } catch (err) {
      // The request already retries BUSY. Other failures end the request, so
      // keep its exact final write for the install's next recovery pass.
      if ((err as { code?: string }).code !== 'SQLITE_BUSY') this.pendingLeaseFinishes.set(lease.id, finish);
      throw err;
    }
  }

  /** Install-owned recovery also serves accounts that can no longer admit a move. */
  maintainMoveReceipts(now = Date.now()): void {
    for (const [id, finish] of this.pendingLeaseFinishes) {
      try {
        finish();
      } catch (err) {
        // A competing writer blocks every remaining write, including expiry.
        if ((err as { code?: string })?.code === 'SQLITE_BUSY') return;
        continue;
      }
      this.pendingLeaseFinishes.delete(id);
    }
    this.db.prepare('DELETE FROM move_offers WHERE issued_at <= ?').run(now - MOVE_RETENTION_MS);
    this.db.prepare('DELETE FROM move_cancellations WHERE closed_at <= ?').run(now - MOVE_RETENTION_MS);
    this.db.prepare(`DELETE FROM move_receipts WHERE owner_id LIKE 'acct-%'
      AND owner_id NOT IN (SELECT id FROM local_accounts) AND created_at < ?
      ${NO_LIVE_DELIVERY}`).run(new Date(now - MOVE_RETENTION_MS).toISOString());
  }

  /** Server startup holds the instance lock. A linked operation recovers independently. */
  endInterruptedMoveLeases(bootId: string): void {
    this.db.prepare('DELETE FROM move_request_leases WHERE boot_id <> ? AND op_id IS NULL').run(bootId);
  }

  moveState(id: string, ownerId: string, cancelMissing = false): MoveState {
    return this.moveStatus(id, ownerId, cancelMissing).state;
  }

  moveStatus(id: string, ownerId: string, cancelMissing = false): MoveStatus {
    return this.db.transaction((): MoveStatus => {
      const now = Date.now();
      const receipt = this.getMoveReceipt(id);
      const cancelled = this.cancellation(id, ownerId, now);
      if (cancelled) return cancelled;
      if (!receipt && cancelMissing) {
        // Only an unused, current offer proves the missing row never landed.
        if (this.openOfferOwner(id, now) !== ownerId) return { state: 'unknown' };
        // Never evict a current proof to make room. Its source may already have restarted.
        this.db.prepare('DELETE FROM move_cancellations WHERE owner_id = ? AND closed_at <= ?').run(ownerId, now - MOVE_RETENTION_MS);
        if (this.db.prepare('SELECT 1 FROM move_cancellations WHERE owner_id = ? LIMIT 1 OFFSET ?')
          .get(ownerId, MAX_CANCELLATIONS_PER_ACCOUNT - 1)) return { state: 'unknown' };
        this.db.prepare('INSERT INTO move_cancellations (owner_id, move_id, closed_at) VALUES (?, ?, ?)').run(ownerId, id, now);
        return { state: 'failed', closedForMs: MOVE_RETENTION_MS };
      }
      if (!receipt || receipt.ownerId !== ownerId) return { state: 'unknown' };
      // Include the primary operation for receipts upgraded from before leases.
      const imports = this.db.prepare(`SELECT l.op_id, l.landed, o.status, a.state FROM (
          SELECT op_id, landed FROM move_request_leases WHERE move_id = ? AND generation = ?
          UNION ALL SELECT ?, 0 WHERE ? IS NOT NULL
        ) l LEFT JOIN operations o ON o.id = l.op_id LEFT JOIN agents a ON a.id = o.agent_id`)
        .all(id, receipt.generation, receipt.opId, receipt.opId) as {
          op_id: string | null; landed: number; status: string | null; state: string | null;
        }[];
      if (imports.some(i => i.status === 'succeeded' || i.landed)) return { state: 'landed' };
      if (receipt.outcome === 'landed') return { state: 'landed' };
      for (const i of imports) {
        if (!i.op_id) return { state: 'running' }; // Admitted, before its agent row.
        if (!i.status) continue; // Finished operation pruned.
        if (i.status !== 'rolled_back' && i.status !== 'failed') return { state: 'running' };
        if (i.state && i.state !== 'DELETED') return { state: 'running' };
      }
      if (receipt.closed) {
        const closedUntil = Date.parse(receipt.createdAt) + MOVE_RETENTION_MS;
        if (closedUntil > now) return { state: 'failed', closedForMs: closedUntil - now };
        return { state: 'unknown' };
      }
      const at = new Date(now).toISOString();
      this.db.prepare(`UPDATE move_receipts SET closed = 1, created_at = ?, updated_at = ? WHERE id = ? AND generation = ?`)
        .run(at, at, id, receipt.generation);
      return { state: 'failed', closedForMs: MOVE_RETENTION_MS };
    }).immediate();
  }
}

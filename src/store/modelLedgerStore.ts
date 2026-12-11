import type Database from 'better-sqlite3';

/**
 * One model change in the ledger (orchestrator/usage/modelLedger.ts). `by` is
 * who decided: the owner by hand, their management agent (a card the owner
 * confirmed) or Hatchabot (the quality guard's switch-back, confirmed by the
 * owner). `via` is how it arrived: the app, the API (a bearer token, the CLI),
 * a proposal card, the guard's card, or the start-up backfill. `source` is the
 * kind of change: model, default-model, class, source-switch, source-default.
 */
export interface ModelChangeRow {
  id: string;
  agentId: string;
  ownerId: string;
  from?: string;
  to: string;
  profileId?: string;
  at: string;
  by: 'owner' | 'agent' | 'hatchabot';
  via: 'app' | 'api' | 'proposal' | 'guard' | 'backfill' | 'budget' | 'recommendation';
  source: string;
  why?: string;
  proposalId?: string;
  /** The time is an estimate (a backfill that had to infer it). */
  approx?: boolean;
  /** Figures on the old model at the change (modelLedger.ts ModelFigures); undefined = unknown. */
  before?: unknown;
  after?: unknown;
  outcome: 'pending' | 'kept-ok' | 'worse' | 'not-enough-data';
  outcomeAt?: string;
  reasons?: string[];
  guardProposalId?: string;
}

/** A model_changes row as SQLite returns it. */
interface ChangeRecord {
  id: string; agent_id: string; owner_id: string; from_model: string | null; to_model: string; profile_id: string | null;
  at: string; by: ModelChangeRow['by']; via: ModelChangeRow['via']; source: string; why: string | null; proposal_id: string | null;
  approx: number; before: string | null; after: string | null; outcome: ModelChangeRow['outcome']; outcome_at: string | null;
  reasons: string | null; guard_proposal_id: string | null;
}

/** JSON that survives a torn or corrupt value: one bad row must not fail the whole ledger. */
function parsed<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback;
  try { return JSON.parse(raw) as T; } catch { return fallback; }
}

function rowToModelChange(r: ChangeRecord): ModelChangeRow {
  return {
    id: r.id, agentId: r.agent_id, ownerId: r.owner_id,
    ...(r.from_model ? { from: r.from_model } : {}), to: r.to_model,
    ...(r.profile_id ? { profileId: r.profile_id } : {}),
    at: r.at, by: r.by, via: r.via, source: r.source,
    ...(r.why ? { why: r.why } : {}), ...(r.proposal_id ? { proposalId: r.proposal_id } : {}),
    ...(r.approx ? { approx: true } : {}),
    ...(r.before ? { before: parsed<unknown>(r.before, undefined) } : {}),
    ...(r.after ? { after: parsed<unknown>(r.after, undefined) } : {}),
    outcome: r.outcome,
    ...(r.outcome_at ? { outcomeAt: r.outcome_at } : {}),
    ...(r.reasons ? { reasons: parsed<string[]>(r.reasons, []) } : {}),
    ...(r.guard_proposal_id ? { guardProposalId: r.guard_proposal_id } : {}),
  };
}

/**
 * The model-change ledger (orchestrator/usage/modelLedger.ts): every change of
 * an agent's model, its verdict and the quality guard's claim, on the Store's
 * own connection, so a change and its ledger row commit or roll back together.
 * It holds the model_changes table and nothing else: moving a guard's claim
 * to a card filed again (moveModelChangeGuard) and reading the confirmed
 * set_model cards (confirmedModelProposals) are the management cards' and
 * stay on Store.
 */
export class ModelLedgerStore {
  constructor(private readonly db: Database.Database) {}

  /** False when a row with this id is already there (a backfill run twice). */
  addModelChange(c: ModelChangeRow): boolean {
    return this.db.prepare(
      `INSERT OR IGNORE INTO model_changes (id, agent_id, owner_id, from_model, to_model, profile_id, at, by, via, source, why, proposal_id, approx, before, outcome)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
    ).run(c.id, c.agentId, c.ownerId, c.from ?? null, c.to, c.profileId ?? null, c.at, c.by, c.via, c.source, c.why ?? null, c.proposalId ?? null,
      c.approx ? 1 : 0, c.before ? JSON.stringify(c.before) : null).changes === 1;
  }
  /**
   * One owner's changes (newest first), or every owner's with ownerId undefined.
   * `unguarded`: only those the quality guard has still to look at (an old
   * model, no claim yet), picked before the limit so the ones it is done with
   * cannot fill it (HB-1001).
   */
  listModelChanges(opts: { ownerId?: string; agentId?: string; outcomes?: string[]; sinceIso?: string; unguarded?: boolean; limit?: number } = {}): ModelChangeRow[] {
    const where: string[] = []; const args: unknown[] = [];
    if (opts.unguarded) where.push('guard_proposal_id IS NULL AND from_model IS NOT NULL');
    if (opts.ownerId !== undefined) { where.push('owner_id = ?'); args.push(opts.ownerId); }
    if (opts.agentId !== undefined) { where.push('agent_id = ?'); args.push(opts.agentId); }
    if (opts.outcomes?.length) { where.push(`outcome IN (SELECT value FROM json_each(?))`); args.push(JSON.stringify(opts.outcomes)); }
    if (opts.sinceIso) { where.push('at >= ?'); args.push(opts.sinceIso); }
    const rows = this.db.prepare(`SELECT * FROM model_changes ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY at DESC, rowid DESC LIMIT ?`)
      .all(...args, Math.max(1, Math.min(opts.limit ?? 500, 5000))) as ChangeRecord[];
    return rows.map(rowToModelChange);
  }
  getModelChange(id: string): ModelChangeRow | undefined {
    const r = this.db.prepare(`SELECT * FROM model_changes WHERE id = ?`).get(id) as ChangeRecord | undefined;
    return r ? rowToModelChange(r) : undefined;
  }
  /** The agent's change right after this one (by time, then as recorded), whatever the ledger holds of it (HB-1013). */
  nextModelChange(id: string): ModelChangeRow | undefined {
    const r = this.db.prepare(
      `SELECT n.* FROM model_changes c JOIN model_changes n ON n.agent_id = c.agent_id AND (n.at > c.at OR (n.at = c.at AND n.rowid > c.rowid))
       WHERE c.id = ? ORDER BY n.at, n.rowid LIMIT 1`,
    ).get(id) as ChangeRecord | undefined;
    return r ? rowToModelChange(r) : undefined;
  }
  /** Any change of this agent's from a proposal: a backfill's "already recorded". */
  modelChangeForProposal(proposalId: string): ModelChangeRow | undefined {
    const r = this.db.prepare(`SELECT * FROM model_changes WHERE proposal_id = ? ORDER BY at LIMIT 1`).get(proposalId) as ChangeRecord | undefined;
    return r ? rowToModelChange(r) : undefined;
  }
  setModelChangeOutcome(id: string, outcome: string, after: unknown, reasons: string[], at: string): void {
    this.db.prepare(`UPDATE model_changes SET outcome = ?, after = ?, reasons = ?, outcome_at = ? WHERE id = ?`)
      .run(outcome, after === undefined ? null : JSON.stringify(after), JSON.stringify(reasons), at, id);
  }
  /** Better figures for the old model than a backfill could have (its hour buckets, read later). */
  setModelChangeBefore(id: string, before: unknown): void {
    this.db.prepare(`UPDATE model_changes SET before = ? WHERE id = ?`).run(JSON.stringify(before), id);
  }
  /** Once per change: false when a guard card was already filed for it. */
  claimModelChangeGuard(id: string, proposalId: string): boolean {
    return this.db.prepare(`UPDATE model_changes SET guard_proposal_id = ? WHERE id = ? AND guard_proposal_id IS NULL`).run(proposalId, id).changes === 1;
  }
  /** Ledger rows older than about 13 months go: the savings view counts months, not years. */
  pruneModelChanges(beforeIso: string): number {
    return this.db.prepare(`DELETE FROM model_changes WHERE at < ?`).run(beforeIso).changes;
  }
  /**
   * Every change of an account being deleted (HB-1742): each is about one of
   * its agents, all deleted by then (the delete refuses a live one), and
   * holds the words they gave for it. Only its owner read them.
   */
  forgetOwnerChanges(ownerId: string): number {
    return this.db.prepare(`DELETE FROM model_changes WHERE owner_id = ?`).run(ownerId).changes;
  }
}

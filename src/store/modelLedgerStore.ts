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
 * It holds the model_changes table and nothing else, with every write of a
 * guard's claim: taken (claimModelChangeGuard), moved to a card filed again
 * (moveModelChangeGuard, File it again's, in its transaction) and let go of
 * at the start when its card is not there (releaseCardlessGuardClaims, whose
 * one statement looks for the card in the management cards' table). The
 * cards themselves, the confirmed set_model cards the backfill reads
 * included, are MgmtCardStore's (mgmtCardStore.ts).
 */
export class ModelLedgerStore {
  constructor(private readonly db: Database.Database) {}

  /**
   * False when a row with this id is already there (a backfill run twice).
   * `oncePerProposal` (the start-up backfill's, HB-1715): false too when any
   * change from the same card is there, a live recording under an id of its
   * own included, looked at in the insert's own statement, so one another
   * connection records between a look and the insert is still seen.
   */
  addModelChange(c: ModelChangeRow, opts: { oncePerProposal?: boolean } = {}): boolean {
    const once = opts.oncePerProposal === true && c.proposalId !== undefined;
    return this.db.prepare(
      `INSERT OR IGNORE INTO model_changes (id, agent_id, owner_id, from_model, to_model, profile_id, at, by, via, source, why, proposal_id, approx, before, outcome)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending'
       ${once ? 'WHERE NOT EXISTS (SELECT 1 FROM model_changes WHERE proposal_id = ?)' : ''}`,
    ).run(c.id, c.agentId, c.ownerId, c.from ?? null, c.to, c.profileId ?? null, c.at, c.by, c.via, c.source, c.why ?? null, c.proposalId ?? null,
      c.approx ? 1 : 0, c.before ? JSON.stringify(c.before) : null, ...(once ? [c.proposalId] : [])).changes === 1;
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
  /**
   * A change's verdict. `from`, the evaluator's (HB-1715): only while the row
   * is as the verdict was decided from it (its verdict and when that was
   * given, and the agent's next change, by id, or none), in the write's own
   * statement, so a verdict another evaluator wrote first, or a change
   * recorded meanwhile that ends this one's period, is not overwritten.
   * False when it changed nothing.
   */
  setModelChangeOutcome(id: string, outcome: string, after: unknown, reasons: string[], at: string,
    from?: { outcome: string; outcomeAt?: string; nextId?: string }): boolean {
    const set = { id, outcome, after: after === undefined ? null : JSON.stringify(after), reasons: JSON.stringify(reasons), at };
    if (!from) {
      return this.db.prepare(`UPDATE model_changes SET outcome = @outcome, after = @after, reasons = @reasons, outcome_at = @at WHERE id = @id`).run(set).changes === 1;
    }
    return this.db.prepare(
      `UPDATE model_changes SET outcome = @outcome, after = @after, reasons = @reasons, outcome_at = @at
       WHERE id = @id AND outcome = @wasOutcome AND outcome_at IS @wasAt
         AND (SELECT n.id FROM model_changes c JOIN model_changes n ON n.agent_id = c.agent_id AND (n.at > c.at OR (n.at = c.at AND n.rowid > c.rowid))
              WHERE c.id = @id ORDER BY n.at, n.rowid LIMIT 1) IS @nextId`,
    ).run({ ...set, wasOutcome: from.outcome, wasAt: from.outcomeAt ?? null, nextId: from.nextId ?? null }).changes === 1;
  }
  /** Better figures for the old model than a backfill could have (its hour buckets, read later). */
  setModelChangeBefore(id: string, before: unknown): void {
    this.db.prepare(`UPDATE model_changes SET before = ? WHERE id = ?`).run(JSON.stringify(before), id);
  }
  /** Once per change: false when a guard card was already filed for it. */
  claimModelChangeGuard(id: string, proposalId: string): boolean {
    return this.db.prepare(`UPDATE model_changes SET guard_proposal_id = ? WHERE id = ? AND guard_proposal_id IS NULL`).run(proposalId, id).changes === 1;
  }
  /** The guard's card for this change filed again (File it again, HB-1053): the ledger names the new card, only while it names the one filed again. True when it moved. */
  moveModelChangeGuard(id: string, from: string, to: string): boolean {
    return this.db.prepare(`UPDATE model_changes SET guard_proposal_id = ? WHERE id = ? AND guard_proposal_id = ?`).run(to, id, from).changes === 1;
  }
  /**
   * At every start: before 2.191.0 the quality guard claimed a worse model
   * change and wrote its card in two writes, and a process that ended between
   * them left the change claimed for a card never written: no later pass
   * filed it (HB-0956 made them one write). Such a claim is let go of, for the
   * next pass to file, where its card cannot have been pruned: a card is
   * written after the verdict and kept a week after it is answered, so the
   * card of a verdict judged after `sinceIso` (a week ago) is still there if
   * it was ever written. Checked at every start, not once: a rollback to an
   * older release can leave one again (HB-1178). The claims let go of.
   */
  releaseCardlessGuardClaims(sinceIso: string): number {
    return this.db.prepare(`UPDATE model_changes SET guard_proposal_id = NULL
      WHERE outcome = 'worse' AND guard_proposal_id LIKE 'c\\_%' ESCAPE '\\' AND outcome_at > ?
        AND NOT EXISTS (SELECT 1 FROM mgmt_proposals p WHERE p.id = model_changes.guard_proposal_id)`).run(sinceIso).changes;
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

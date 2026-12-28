import type Database from 'better-sqlite3';

/**
 * An agent a budget paused, or moved to a cheaper model (budgets.ts).
 * resumedBy: owner | new-month | budget-raised | budget-changed | started | gone | class-source (its class moved it to another source, budgets.ts CLASS_SOURCE) | class-source-cheapest (and judged there, nothing cheaper: CLASS_SOURCE_CHEAPEST).
 */
export interface BudgetPauseRow {
  agentId: string;
  month: string;
  scope: string;
  pausedAt: string;
  kind: 'pause' | 'cheaper';
  /** pause: the agent was already stopped by hand when the limit came; the budget stopped nothing and starts nothing. */
  alreadyStopped?: boolean;
  /** cheaper: the agent's own model pin before the switch (null = its source's default). */
  fromModel?: string | null;
  /** cheaper: the model it was moved to. */
  toModel?: string;
  replies?: Record<string, { u: number; at: number }>;
  resumedAt?: string;
  resumedBy?: string;
}

/** Marks, pauses and spending alert progress owned by the monthly budget services. */
export class BudgetStore {
  constructor(private readonly db: Database.Database) {}

  /** True when the mark is new. */
  addBudgetMark(scope: string, month: string, level: number, usd: number, at: string): boolean {
    return this.db.prepare(`INSERT OR IGNORE INTO budget_marks (scope, month, level, usd, at) VALUES (?, ?, ?, ?, ?)`).run(scope, month, level, usd, at).changes > 0;
  }

  markBudgetTold(scope: string, month: string, level: number, usd: number, at: string): void {
    this.db.prepare(`UPDATE budget_marks SET told_at = ? WHERE scope = ? AND month = ? AND level = ? AND usd = ?`).run(at, scope, month, level, usd);
  }

  budgetMark(scope: string, month: string, level: number, usd: number): { at: string; toldAt?: string } | undefined {
    const r = this.db.prepare(`SELECT at, told_at FROM budget_marks WHERE scope = ? AND month = ? AND level = ? AND usd = ?`).get(scope, month, level, usd) as { at: string; told_at: string | null } | undefined;
    return r ? { at: r.at, ...(r.told_at ? { toldAt: r.told_at } : {}) } : undefined;
  }

  /**
   * The month's figure was corrected downwards (HB-2170): a mark at more than `spent` was not
   * reached after all, and is told when it is. What its owner did about the 100% one since (a
   * Start, a model of their own) was an answer to the wrong figure: at the real limit the
   * budget acts again, where it left the agent alone until the 1st.
   */
  dropBudgetMarks(scope: string, month: string, spent: number, usd: number): void {
    this.db.transaction(() => {
      this.db.prepare(`UPDATE budget_pauses SET resumed_by = 'corrected' WHERE scope = ? AND month = ? AND resumed_by = 'owner' AND resumed_at >=
        (SELECT at FROM budget_marks WHERE scope = budget_pauses.scope AND month = budget_pauses.month AND level = 100 AND usd = ? AND usd > ?)`).run(scope, month, usd, spent);
      this.db.prepare(`DELETE FROM budget_marks WHERE scope = ? AND month = ? AND usd = ? AND usd * MIN(level, 100) / 100 > ?`).run(scope, month, usd, spent);
    })();
  }

  pruneBudgetMarks(beforeMonth: string): number {
    return this.db.prepare(`DELETE FROM budget_marks WHERE month < ?`).run(beforeMonth).changes
      + this.db.prepare(`DELETE FROM budget_pauses WHERE month < ? AND resumed_at IS NOT NULL`).run(beforeMonth).changes;
  }

  /**
   * Paused (again) this month: an earlier resume that was not the owner's own is replaced.
   * `alreadyStopped`: the agent was stopped by hand when the limit came, so the budget
   * stopped nothing and must start nothing (budgets.ts, review R11).
   */
  addBudgetPause(agentId: string, month: string, scope: string, at: string, cheaper?: { fromModel: string | null; toModel: string }, opts?: { alreadyStopped?: boolean }): void {
    this.db.prepare(`INSERT INTO budget_pauses (agent_id, month, scope, paused_at, kind, from_model, to_model, already_stopped) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(agent_id, month) DO UPDATE SET scope = excluded.scope, paused_at = excluded.paused_at, kind = excluded.kind,
        from_model = excluded.from_model, to_model = excluded.to_model, already_stopped = excluded.already_stopped, resumed_at = NULL, resumed_by = NULL`)
      .run(agentId, month, scope, at, cheaper ? 'cheaper' : 'pause', cheaper?.fromModel ?? null, cheaper?.toModel ?? null, opts?.alreadyStopped ? 1 : 0);
  }

  /** A resume may have waited on a runtime. Close only the pause it served. */
  closeBudgetPause(row: BudgetPauseRow, at: string, by: string): boolean {
    return this.db.prepare(`UPDATE budget_pauses SET resumed_at = ?, resumed_by = ?
      WHERE agent_id = ? AND month = ? AND scope = ? AND paused_at = ? AND kind = ?
        AND already_stopped = ? AND from_model IS ? AND to_model IS ? AND resumed_at IS NULL`)
      .run(at, by, row.agentId, row.month, row.scope, row.pausedAt, row.kind,
        row.alreadyStopped ? 1 : 0, row.fromModel ?? null, row.toModel ?? null).changes > 0;
  }

  spendAlertState(scope: string, month: string): { stepUsd: number; kTold: number; toldAt?: string; kFailed?: number } | undefined {
    const r = this.db.prepare(`SELECT step_usd, k_told, told_at, k_failed FROM spend_alert_state WHERE scope = ? AND month = ?`).get(scope, month) as { step_usd: number; k_told: number; told_at: string | null; k_failed: number | null } | undefined;
    return r ? { stepUsd: r.step_usd, kTold: r.k_told, ...(r.k_failed === null ? {} : { kFailed: r.k_failed }), ...(r.told_at ? { toldAt: r.told_at } : {}) } : undefined;
  }

  setSpendAlertState(scope: string, month: string, stepUsd: number, kTold: number, toldAt: string | null, kFailed?: number): void {
    this.db.prepare(`INSERT INTO spend_alert_state (scope, month, step_usd, k_told, told_at, k_failed) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(scope, month) DO UPDATE SET step_usd = excluded.step_usd, k_told = excluded.k_told, told_at = excluded.told_at, k_failed = excluded.k_failed`).run(scope, month, stepUsd, kTold, toldAt, kFailed ?? null);
  }

  pruneSpendAlertState(beforeMonth: string): number {
    return this.db.prepare(`DELETE FROM spend_alert_state WHERE month < ?`).run(beforeMonth).changes;
  }

  /** The chats a paused agent's bot has answered: chat id → the newest update seen, and when it last replied. */
  setBudgetPauseReplies(agentId: string, month: string, replies: Record<string, { u: number; at: number }>): void {
    this.db.prepare(`UPDATE budget_pauses SET replies = ? WHERE agent_id = ? AND month = ?`).run(JSON.stringify(replies), agentId, month);
  }

  /**
   * Stopped by its owner with a pause still open (a rebuild had it up, and no pass
   * had closed the pause yet): the stop is theirs now, so the end of the pause
   * starts nothing, as when it was stopped by hand before the limit (budgets.ts,
   * HB-0419). True when there was one.
   */
  disownBudgetPause(agentId: string): boolean {
    return this.db.prepare(`UPDATE budget_pauses SET already_stopped = 1 WHERE agent_id = ? AND kind = 'pause' AND resumed_at IS NULL AND already_stopped = 0`).run(agentId).changes > 0;
  }

  /**
   * An open switch to a cheaper model that did not take (its runtime refused
   * it): as if it was never made. Only the one `scope`'s budget made: another
   * budget's switch of that month was dropped with it (HB-1444).
   */
  dropCheaperPause(agentId: string, month: string, scope: string): void {
    this.db.prepare(`DELETE FROM budget_pauses WHERE agent_id = ? AND month = ? AND scope = ? AND kind = 'cheaper' AND resumed_at IS NULL`).run(agentId, month, scope);
  }
}

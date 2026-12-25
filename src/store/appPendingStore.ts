import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';

/**
 * An app install waiting for its agent, as the store keeps it. `gen`: which
 * request it is (a new one each time it is saved; null: saved before
 * v2.170.0).
 */
export interface AppPending {
  source: string;
  ref: string;
  /**
   * The commit the page's inspection read, installed in place of what `ref`
   * points to when it runs (HB-1939); none from an older client or release.
   * Kept in the row's values as `__commit`, beside `__fromCreation`: an older
   * release reads it as a value no field of the app has, and installs `ref`.
   */
  commit?: string;
  values: Record<string, unknown>;
  fromCreation?: boolean;
  createdAt: string;
  error?: string;
  gen: string | null;
}

/** A waiting install's row with its values as stored (the boot's secrets migration). */
export interface AppPendingRow {
  agentId: string;
  source: string;
  ref: string;
  vals: string;
}

/**
 * An app install waiting for its agent's setup (a new agent "from a repo",
 * src/orchestrator/apps/agentApps.ts and appPending.ts): one row per agent,
 * replaced by a newer request. On the Store's own connection, so each write
 * is part of any transaction it runs in. A change after the save is one
 * conditional statement: it changes the row only while it is still the
 * request it was asked about (`gen`, or the values it read), whatever
 * another connection did first. It holds the agent_app_pending table; what
 * other features read of it (the boot sweep's list of waiting agents) and
 * what an agent leaves (Store's scrubAgentResidue, the start's sweep of
 * deleted and archived agents, the secrets sweep) stay on Store.
 */
export class AppPendingStore {
  constructor(private readonly db: Database.Database) {}

  getAppPending(agentId: string): AppPending | undefined {
    const r = this.db.prepare(`SELECT * FROM agent_app_pending WHERE agent_id = ?`).get(agentId) as Record<string, any> | undefined;
    if (!r) return;
    const { __fromCreation, __commit, ...values } = JSON.parse(r.vals);
    return { source: r.source, ref: r.ref, ...(typeof __commit === 'string' ? { commit: __commit } : {}), values, ...(typeof __fromCreation === 'boolean' ? { fromCreation: __fromCreation } : {}),
      createdAt: r.created_at, error: r.error ?? undefined, gen: r.gen ?? null };
  }

  /** Save the waiting install, replacing any before it; its new `gen`. */
  setAppPending(agentId: string, p: { source: string; ref: string; commit?: string; values: Record<string, unknown>; fromCreation?: boolean }): string {
    return this.db.transaction(() => {
      // A replacement can follow a run already reading its source. After Stop
      // deletes the row, a fresh request must never revive that older run.
      const previous = this.db.prepare('SELECT gen FROM agent_app_pending WHERE agent_id = ?').get(agentId) as { gen: string | null } | undefined;
      const first = previous?.gen?.split(':')[0];
      const gen = first ? `${first}:${randomUUID()}` : randomUUID();
      this.db.prepare(`INSERT INTO agent_app_pending (agent_id, source, ref, vals, created_at, error, gen) VALUES (?, ?, ?, ?, ?, NULL, ?)
         ON CONFLICT(agent_id) DO UPDATE SET source=excluded.source, ref=excluded.ref, vals=excluded.vals, created_at=excluded.created_at, error=NULL, gen=excluded.gen`)
        .run(agentId, p.source, p.ref, JSON.stringify({ ...p.values, __fromCreation: p.fromCreation, __commit: p.commit }), new Date().toISOString(), gen);
      return gen;
    }).immediate();
  }

  /** Every waiting app install, its values as stored (the boot's secrets migration). */
  listAppPendingRows(): AppPendingRow[] {
    return (this.db.prepare(`SELECT agent_id, source, ref, vals FROM agent_app_pending`).all() as Array<{ agent_id: string; source: string; ref: string; vals: string }>)
      .map((r) => ({ agentId: r.agent_id, source: r.source, ref: r.ref, vals: r.vals }));
  }

  /** Its values rewritten, only while the row still holds `was`; its age and error are kept. */
  replaceAppPendingValues(agentId: string, was: string, values: Record<string, unknown>): boolean {
    return this.db.prepare(`UPDATE agent_app_pending SET vals = ? WHERE agent_id = ? AND vals = ?`).run(JSON.stringify(values), agentId, was).changes > 0;
  }

  /**
   * With `gen`: only while the row is still that request (a newer one keeps
   * no error of an older run's). Without it: whatever request is waiting,
   * and false when none is (Try again clears its failure this way, in one
   * statement).
   */
  setAppPendingError(agentId: string, error: string | null, gen?: string | null): boolean {
    return (gen === undefined
      ? this.db.prepare(`UPDATE agent_app_pending SET error = ?, gen = COALESCE(gen, ?) WHERE agent_id = ?`).run(error, error === null ? randomUUID() : null, agentId)
      : this.db.prepare(`UPDATE agent_app_pending SET error = ?, gen = COALESCE(gen, ?) WHERE agent_id = ? AND gen IS ?`).run(error, error === null ? randomUUID() : null, agentId, gen)).changes > 0;
  }

  /** With `gen`: only while the row is still that request. */
  deleteAppPending(agentId: string, gen?: string | null): boolean {
    return (gen === undefined
      ? this.db.prepare(`DELETE FROM agent_app_pending WHERE agent_id = ?`).run(agentId)
      : this.db.prepare(`DELETE FROM agent_app_pending WHERE agent_id = ? AND gen IS ?`).run(agentId, gen)).changes > 0;
  }
}

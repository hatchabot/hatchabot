import type Database from 'better-sqlite3';

/** A task told on the owner's phone when it runs: since when, and the run last told (taskNotes.ts TaskNoteSetting). */
export interface CronNoteRow { jobId: string; sinceMs: number; seenRunMs?: number; destination?: 'slack'; once?: string; goneAtMs?: number }

/**
 * What Hatchabot keeps of an agent's scheduled tasks beside the tasks
 * themselves, which are in the agent's gateway (src/orchestrator/schedules/):
 *  - the tasks made quiet for want of a recipient, until the owner can be
 *    reached (`cron_quieted`; crons.ts retargetImplicitCrons and addCron);
 *  - the tasks told on the owner's phone each time they run, with when that
 *    was turned on and the run last told (`cron_notes`; HB-0537, taskNotes.ts).
 * On the Store's own connection, so each write is part of any transaction it
 * runs in. A pass's settle is one transaction, and changes only the marks the
 * pass started from; a note's run is claimed by one conditional statement,
 * and a note is forgotten only if it was on before the read that missed its
 * task began. It also keeps the pre-sweep fingerprint of an unrecorded adopted task (HB-1169); what an agent leaves when it
 * goes (Store's scrubAgentResidue) stays on Store.
 */
export class CronMarkStore {
  constructor(private readonly db: Database.Database) {}

  /**
   * An adopt gave this agent that source task, as `copyId` (undefined: the
   * gateway did not say), holding what `fingerprint` says. The newest copy
   * replaces an older one, its fingerprint with it.
   */
  recordCarriedTask(agentId: string, sourceAgent: string, sourceId: string, copyId: string | undefined, fingerprint?: string): void {
    this.db.transaction(() => {
      this.db.prepare(`INSERT INTO adopt_carried_tasks (agent_id, source_agent, source_id, copy_id, at, fingerprint) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(agent_id, source_agent, source_id) DO UPDATE SET copy_id = excluded.copy_id, at = excluded.at, fingerprint = excluded.fingerprint`)
        .run(agentId, sourceAgent, sourceId, copyId ?? null, new Date().toISOString(), fingerprint ?? null);
      if (copyId) this.forgetAdoptFingerprint(agentId, copyId);
    })();
  }

  /** Keep the fingerprint the legacy adopt matcher needs before the sweep clears it. */
  rememberAdoptFingerprint(agentId: string, jobId: string, fingerprint: string): void {
    this.db.prepare(`INSERT OR IGNORE INTO adopt_task_routes (agent_id, job_id, route)
      SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM adopt_carried_tasks WHERE agent_id = ? AND source_agent = '*' AND source_id = '*')
        AND NOT EXISTS (SELECT 1 FROM adopt_carried_tasks WHERE agent_id = ? AND copy_id = ?)`)
      .run(agentId, jobId, fingerprint, agentId, agentId, jobId);
  }

  adoptFingerprints(agentId: string): Map<string, string> {
    const rows = this.db.prepare('SELECT job_id, route FROM adopt_task_routes WHERE agent_id = ?').all(agentId) as Array<{ job_id: string; route: string }>;
    return new Map(rows.map((r) => [r.job_id, r.route]));
  }

  forgetAdoptFingerprint(agentId: string, jobId: string): void {
    this.db.prepare('DELETE FROM adopt_task_routes WHERE agent_id = ? AND job_id = ?').run(agentId, jobId);
  }

  /** The agent's tasks made quiet for want of a recipient (crons.ts retargetImplicitCrons). */
  quietedCrons(agentId: string): string[] {
    return (this.db.prepare(`SELECT job_id FROM cron_quieted WHERE agent_id = ? ORDER BY job_id`).all(agentId) as Array<{ job_id: string }>).map((r) => r.job_id);
  }

  /** One task made quiet when it was created, for want of a recipient (crons.ts addCron). */
  addQuietedCron(agentId: string, jobId: string, at: string): void {
    this.db.prepare(`INSERT OR IGNORE INTO cron_quieted (agent_id, job_id, at) VALUES (?, ?, ?)`).run(agentId, jobId, at);
  }

  /**
   * Replace that set: what a repair pass says is still waiting. `from`: the set
   * the pass started from; only those it settled come off, so a task made quiet
   * while it ran stays remembered (regression audit, 2026-10-22). One
   * transaction: a settle that fails part way leaves the set as it was.
   */
  setQuietedCrons(agentId: string, jobIds: readonly string[], at: string, from?: readonly string[]): void {
    this.db.transaction(() => {
      const keep = new Set(jobIds);
      for (const id of from ?? this.quietedCrons(agentId)) if (!keep.has(id)) this.db.prepare(`DELETE FROM cron_quieted WHERE agent_id = ? AND job_id = ?`).run(agentId, id);
      for (const id of keep) this.db.prepare(`INSERT OR IGNORE INTO cron_quieted (agent_id, job_id, at) VALUES (?, ?, ?)`).run(agentId, id, at);
    })();
  }

  /** The agent's tasks whose runs are told on the owner's phone (HB-0537, taskNotes.ts). */
  cronNotes(agentId: string): CronNoteRow[] {
    return (this.db.prepare(`SELECT job_id, since_ms, seen_run_ms, destination, once_name, gone_at_ms FROM cron_notes WHERE agent_id = ? ORDER BY job_id`).all(agentId) as Array<{ job_id: string; since_ms: number; seen_run_ms: number | null; destination: string; once_name: string | null; gone_at_ms: number | null }>)
      .map((r) => ({ jobId: r.job_id, sinceMs: r.since_ms, ...(r.destination === 'slack' ? { destination: 'slack' as const } : {}), ...(r.seen_run_ms !== null ? { seenRunMs: r.seen_run_ms } : {}),
        ...(r.once_name !== null ? { once: r.once_name } : {}), ...(r.gone_at_ms !== null ? { goneAtMs: r.gone_at_ms } : {}) }));
  }

  /** Agents with any such task: the quick pass looks only at those. */
  agentsWithCronNotes(): Set<string> {
    return new Set((this.db.prepare(`SELECT DISTINCT agent_id FROM cron_notes`).all() as Array<{ agent_id: string }>).map((r) => r.agent_id));
  }

  /** On: told from runs after `sinceMs` (already on, it keeps what it had). Off: forgotten. */
  setCronNote(agentId: string, jobId: string, on: boolean | 'slack', sinceMs: number): void {
    if (on) this.db.prepare(`INSERT INTO cron_notes (agent_id, job_id, since_ms, destination) VALUES (?, ?, ?, ?)
      ON CONFLICT(agent_id, job_id) DO UPDATE SET destination = excluded.destination,
        since_ms = MAX(excluded.since_ms, cron_notes.since_ms + 1)
      WHERE cron_notes.destination != excluded.destination`).run(agentId, jobId, sinceMs, on === 'slack' ? 'slack' : 'telegram');
    else this.db.prepare(`DELETE FROM cron_notes WHERE agent_id = ? AND job_id = ?`).run(agentId, jobId);
  }

  /**
   * The noted task was read just now: a one-time one, with its name for the
   * note once OpenClaw has deleted it, or (undefined) one that repeats
   * (HB-2120, taskNotes.ts). It is there, so not gone.
   */
  setCronNoteOnce(agentId: string, jobId: string, name: string | undefined): void {
    this.db.prepare(`UPDATE cron_notes SET once_name = ?, gone_at_ms = NULL WHERE agent_id = ? AND job_id = ?`).run(name ?? null, agentId, jobId);
  }

  /** The noted one-time task is gone since `atMs`, and whether it ran could not be read yet: the first time stays. */
  markCronNoteGone(agentId: string, jobId: string, atMs: number): void {
    this.db.prepare(`UPDATE cron_notes SET gone_at_ms = ? WHERE agent_id = ? AND job_id = ? AND gone_at_ms IS NULL`).run(atMs, agentId, jobId);
  }

  /**
   * A task gone from a read of the agent's tasks begun at `readAtMs`: its note
   * is forgotten, unless it was turned on since that read began (a task added
   * with "Tell me" while the read was out is not in it, and is not gone).
   */
  forgetCronNote(agentId: string, jobId: string, readAtMs: number): void {
    this.db.prepare(`DELETE FROM cron_notes WHERE agent_id = ? AND job_id = ? AND since_ms < ?`).run(agentId, jobId, readAtMs);
  }

  /**
   * That run has been told (or was not one to tell): never again. One
   * statement, and only forward: it marks the run only when it is later than
   * the one last told (or than when the note was turned on), and with
   * `sinceMs`, only while the note is the one turned on then. True when it
   * marked it: a note's claim on its run, which a second writer that marked
   * it first, or turned the note off and on again, makes false.
   */
  markCronNoted(agentId: string, jobId: string, runMs: number, sinceMs?: number): boolean {
    return this.db.prepare(`UPDATE cron_notes SET seen_run_ms = ? WHERE agent_id = ? AND job_id = ? AND COALESCE(seen_run_ms, since_ms) < ? AND (? IS NULL OR since_ms = ?)`)
      .run(runMs, agentId, jobId, runMs, sinceMs ?? null, sinceMs ?? null).changes > 0;
  }
}

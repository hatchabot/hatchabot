import type Database from 'better-sqlite3';

/** A "Report a problem" draft as the store keeps it. */
export interface ProblemReportRow {
  id: string; ownerId: string; createdAt: string; by: 'person' | 'agent';
  title: string; body: string; agentId?: string; sentAt?: string;
}

/** A problem_reports row as SQLite returns it. */
interface ProblemReportRecord {
  id: string; owner_id: string; created_at: string; by: string;
  title: string; body: string; agent_id: string | null; sent_at: string | null;
}

function problemRow(r: ProblemReportRecord): ProblemReportRow {
  return { id: r.id, ownerId: r.owner_id, createdAt: r.created_at, by: r.by === 'agent' ? 'agent' : 'person', title: r.title, body: r.body,
    ...(r.agent_id ? { agentId: r.agent_id } : {}), ...(r.sent_at ? { sentAt: r.sent_at } : {}) };
}

/**
 * "Report a problem" drafts (orchestrator/diagnostics/problemReports.ts,
 * docs/field-reports.md): private to the person who made them until they
 * open the GitHub issue themselves, and marked sent when they say they did.
 * Each is read, changed and deleted by its owner and id together, so no one
 * reaches another's. On the Store's own connection, so each write is part of
 * any transaction it runs in. It holds the problem_reports table; moving a
 * person's drafts to the account they sign in with (Store's
 * adoptLocalOwnerData, by OWNER_COLUMNS) stays on Store with the other
 * tables an owner has. Deleting the account takes its drafts
 * (forgetOwnerReports, a step of OWNER_CLEANUP in src/store/ownerCleanup.ts).
 */
export class ProblemReportStore {
  constructor(private readonly db: Database.Database) {}

  addProblemReport(r: ProblemReportRow): void {
    // One unit: a prune that fails takes the new draft with it, so a retry never doubles it.
    this.db.transaction(() => {
      this.db.prepare(`INSERT INTO problem_reports (id, owner_id, created_at, by, title, body, agent_id, sent_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`)
        .run(r.id, r.ownerId, r.createdAt, r.by, r.title, r.body, r.agentId ?? null);
      // Drafts are notes, not an archive: the newest 30 per person.
      this.db.prepare(`DELETE FROM problem_reports WHERE owner_id = ? AND id NOT IN (SELECT id FROM problem_reports WHERE owner_id = ? ORDER BY created_at DESC LIMIT 30)`).run(r.ownerId, r.ownerId);
    })();
  }

  /** A person's drafts, newest first. */
  listProblemReports(ownerId: string): ProblemReportRow[] {
    return (this.db.prepare(`SELECT * FROM problem_reports WHERE owner_id = ? ORDER BY created_at DESC`).all(ownerId) as ProblemReportRecord[]).map(problemRow);
  }

  getProblemReport(ownerId: string, id: string): ProblemReportRow | undefined {
    const r = this.db.prepare(`SELECT * FROM problem_reports WHERE owner_id = ? AND id = ?`).get(ownerId, id) as ProblemReportRecord | undefined;
    return r ? problemRow(r) : undefined;
  }

  /**
   * A field left out is kept as the row has it when this runs, not as it was
   * read before (an edit keeps a sent mark written meanwhile, and a sent mark
   * an edit); `sentAt: null` clears the mark. One statement (HB-1738). False
   * when the person has no such draft, a draft deleted just before included.
   */
  updateProblemReport(ownerId: string, id: string, patch: { title?: string; body?: string; sentAt?: string | null }): boolean {
    return this.db.prepare(`UPDATE problem_reports SET title = COALESCE(?, title), body = COALESCE(?, body),
        sent_at = CASE WHEN ? THEN ? ELSE sent_at END WHERE id = ? AND owner_id = ?`)
      .run(patch.title ?? null, patch.body ?? null, patch.sentAt === undefined ? 0 : 1, patch.sentAt ?? null, id, ownerId).changes > 0;
  }

  /** False when the person has no such draft. */
  deleteProblemReport(ownerId: string, id: string): boolean {
    return this.db.prepare(`DELETE FROM problem_reports WHERE owner_id = ? AND id = ?`).run(ownerId, id).changes > 0;
  }

  /** Every draft of an account being deleted: its words go with it (HB-1742). The drafts gone. */
  forgetOwnerReports(ownerId: string): number {
    return this.db.prepare(`DELETE FROM problem_reports WHERE owner_id = ?`).run(ownerId).changes;
  }
}

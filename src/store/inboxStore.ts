import { redactOperationOutcome } from '../domain/consoleIdentityShape.js';
import type Database from 'better-sqlite3';
import type { TemplateParam } from '../domain/types.js';

/**
 * The rowids of the shares waiting in one owner's inbox (listInbox, HB-1167):
 * the ones bound to them, by shares_to_owner, and the ones to their address
 * that no one has claimed yet, by shares_to_email_nocase. Two halves that
 * never hold the same share (to_owner is set or it is not), each on its index.
 * As one OR the planner walked the whole table.
 */
const INBOX_ROWS = `SELECT rowid FROM agent_shares WHERE to_owner = @owner AND status = 'pending'
  UNION ALL
  SELECT rowid FROM agent_shares WHERE to_owner IS NULL AND to_email = @email COLLATE NOCASE AND status = 'pending'`;

export function shareEmailMatches(delivery: string, verified?: string | null): boolean {
  return !!verified && delivery.toLowerCase() === verified.toLowerCase();
}

/** Template shares sent, listed and settled by the transfer inbox. */
export class InboxStore {
  constructor(private readonly db: Database.Database) {
    db.function('share_email_matches', { deterministic: true }, (delivery, verified) => Number(shareEmailMatches(delivery, verified)));
  }

  insertShare(s: {
    id: string;
    fromOwner: string;
    fromEmail?: string;
    toEmail: string;
    toOwner?: string;
    agentName: string;
    message?: string;
    blob: Buffer;
    createdAt: string;
    /** Lineage: which agent this share was cut from (same installation). */
    sourceAgentId?: string;
    /** Its template's setup fields, as its file reads (HB-0960); left out, the inbox reads them once from the file. */
    parameters?: TemplateParam[];
  }): void {
    this.db
      .prepare(
        `INSERT INTO agent_shares
           (id, from_owner, from_email, to_email, to_owner, agent_name, message, blob, status, created_at, source_agent_id, parameters)
         VALUES (@id, @fromOwner, @fromEmail, @toEmail, @toOwner, @agentName, @message, @blob, 'pending', @createdAt, @sourceAgentId, @parameters)`,
      )
      .run({
        id: s.id, fromOwner: s.fromOwner, fromEmail: s.fromEmail ?? null,
        toEmail: s.toEmail, toOwner: s.toOwner ?? null, agentName: s.agentName,
        message: s.message ?? null, blob: s.blob, createdAt: s.createdAt,
        sourceAgentId: s.sourceAgentId ?? null,
        parameters: s.parameters ? JSON.stringify(s.parameters) : null,
      });
  }

  /** A share's template's setup fields, kept once read from its file (the inbox's list, HB-0960). */
  setShareParameters(id: string, parameters: TemplateParam[]): void {
    this.db.prepare(`UPDATE agent_shares SET parameters = ? WHERE id = ?`).run(JSON.stringify(parameters), id);
  }

  /**
   * Pending shares addressed to this owner (by bound owner OR their email),
   * newest first. `parameters`: its template's setup fields where they were
   * kept (none kept, or unreadable: undefined). Never the file.
   * `page`: no more than `limit` of them, from just after `after`, the last
   * one of the page before by its created_at and id (HB-1167). A position,
   * not a count of rows: a share sent or settled meanwhile makes the next page
   * neither repeat one nor skip one. Left out: every one.
   */
  listInbox(ownerId: string, email?: string, page?: { limit: number; after?: { createdAt: string; id: string } }): Array<{
    id: string; fromEmail?: string; agentName: string; message?: string; createdAt: string; parameters?: TemplateParam[];
  }> {
    if (!ownerId.startsWith('user-')) return [];
    // Found through the two indexes (INBOX_ROWS), never a walk of every share:
    // each row's blob comes before its status, so a scan reads every file.
    const rows = this.db
      .prepare(
        `SELECT id, from_email, agent_name, message, created_at, parameters FROM agent_shares
         WHERE rowid IN (${INBOX_ROWS})
           AND (@at IS NULL OR created_at < @at OR (created_at = @at AND id < @id))
         ORDER BY created_at DESC, id DESC
         LIMIT @limit`,
      )
      .all({
        owner: ownerId, email: email ?? '\u0000',
        at: page?.after?.createdAt ?? null, id: page?.after?.id ?? null,
        limit: page ? Math.max(0, Math.floor(page.limit)) : -1,
      }) as Array<{
        id: string; from_email: string | null; agent_name: string; message: string | null;
        created_at: string; parameters: string | null;
      }>;
    const kept = (text: string | null): TemplateParam[] | undefined => {
      if (text == null) return undefined;
      try { const v: unknown = JSON.parse(text); return Array.isArray(v) ? v as TemplateParam[] : undefined; } catch { return undefined; }
    };
    return rows.map((r) => {
      const parameters = kept(r.parameters);
      return {
        id: r.id, fromEmail: r.from_email ?? undefined, agentName: r.agent_name,
        message: r.message ?? undefined, createdAt: r.created_at, ...(parameters ? { parameters } : {}),
      };
    });
  }

  /**
   * How many shares wait in this owner's inbox (listInbox's, all of them): the
   * inbox's badge (HB-1167). Each half counted on its own index, as
   * INBOX_ROWS finds them; the two never hold the same share.
   */
  countInbox(ownerId: string, email?: string): number {
    if (!ownerId.startsWith('user-')) return 0;
    return (this.db
      .prepare(
        `SELECT (SELECT COUNT(*) FROM agent_shares WHERE to_owner = @owner AND status = 'pending')
              + (SELECT COUNT(*) FROM agent_shares WHERE to_owner IS NULL AND to_email = @email COLLATE NOCASE AND status = 'pending') AS n`,
      )
      .get({ owner: ownerId, email: email ?? '\u0000' }) as { n: number }).n;
  }

  /**
   * Bind a pending delivery or settle it. True when THIS call settled it: two Accepts (a
   * double-click, two tabs) both passed the pending check and made two
   * agents, and a Dismiss during an Accept was overwritten (night review).
   */
  setShareStatus(id: string, status: 'pending' | 'accepted' | 'dismissed', ownerId: string, email?: string, claim?: string): boolean {
    if (!ownerId.startsWith('user-')) return false;
    return this.db
      .prepare(`UPDATE agent_shares SET status = @status, to_owner = @owner, accept_claim = @claim
        WHERE id = @id AND status = 'pending'
          AND (to_owner = @owner OR (to_owner IS NULL AND share_email_matches(to_email, @email)))`)
      .run({ id, status, owner: ownerId, email: email ?? null, claim: claim ?? null }).changes === 1;
  }
  /** A recipient can still read the resend instruction after the old draft is gone. */
  legacyImportOutcomes(ownerId: string, limit: number): Array<{ at: string; label: string }> {
    const rows = this.db.prepare(`SELECT finished_at AS at, outcome, outcome_masked FROM operations
      WHERE requested_by = @recipient AND kind = 'import' AND status = 'rolled_back'
        AND json_type(params, '$.shareId') = 'text' AND json_type(params, '$.claim') IS NULL
      ORDER BY finished_at DESC LIMIT @limit`).all({ recipient: ownerId, limit }) as
        Array<{ at: string; outcome: string | null; outcome_masked: number }>;
    return rows.map(row => ({ at: row.at, label: redactOperationOutcome(row.outcome ?? '', row.outcome_masked === 2) }));
  }

  /**
   * Which copy a share is and who sent it, whatever its status: what its
   * recipient is told when an older release's import of it is undone (HB-1714
   * review 1 #4). Read only; the recipient saw both in their inbox.
   */
  shareOrigin(id: string): { agentName: string; fromEmail?: string } | undefined {
    const r = this.db.prepare(`SELECT agent_name, from_email FROM agent_shares WHERE id = ?`).get(id) as
      { agent_name: string; from_email: string | null } | undefined;
    return r ? { agentName: r.agent_name, ...(r.from_email ? { fromEmail: r.from_email } : {}) } : undefined;
  }

  /** Private template layers and tasks belong to the discarded copy. */
  clearDraftContent(id: string): void {
    this.db.prepare(`UPDATE agents SET persona = '', params = NULL, param_values = NULL, param_files = NULL,
      member_persona = NULL, pending_schedules = NULL, curated_skills = NULL, icon = NULL, icon_color = NULL WHERE id = ?`).run(id);
  }

  /** An Accept that failed after claiming its share puts it back. */
  reopenShare(id: string, claim: string): boolean {
    return this.db.prepare(`UPDATE agent_shares SET status = 'pending', accept_claim = NULL
      WHERE id = ? AND status = 'accepted' AND accept_claim = ?`).run(id, claim).changes === 1;
  }
}

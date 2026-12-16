import type Database from 'better-sqlite3';

/** An offer to recover a chat that lost its context: when it ended, how much went with it, and when Hatchabot found it. */
export interface ContextResetOffer { resetAt: string; lostMessages: number; foundAt: string }

/** An agent's offer row as it is, dismissed or not: its reset, and when the owner dismissed or recovered it, if they have. */
export interface ContextResetRow { resetAt: string; dismissedAt?: string }

/**
 * The lost-context offer (src/orchestrator/memory/contextRecovery.ts, the
 * agent list's `contextReset`, 2026-09-20): one row per agent saying its
 * chat lost its context and how much went with it (`agent_context_reset`),
 * until its owner recovers or dismisses it. A dismissal is the owner's: a
 * write of the same reset again (the next rebuild finds it too), or of an
 * older one, keeps it and the offer's time and count, and only a newer reset
 * replaces them and is news again, in the write's one statement (HB-1760).
 * Each offer is read, written and dismissed by its agent. On
 * the Store's own connection, so each write is part of any transaction it
 * runs in. The owner's Dismiss and Recover context take only the offer the
 * page showed, by its reset, and an older one: a newer reset recorded after
 * the page read it stays offered (HB-1757). The recovery service looks again
 * just before it offers after a switch's rebuild, with nothing awaited
 * between, at the row as it is, dismissed or not, so an offer dismissed
 * while the context was read stays dismissed, whether or not one showed
 * before the read (HB-1757). What an agent leaves when it
 * goes is taken here too: by its delete (forgetContextReset, from Store's
 * scrubAgentResidue) and, for a tombstone an older release left, by the
 * start's sweep (forgetDeletedContextResets), both through AGENT_CLEANUP
 * (agentCleanup.ts).
 */
export class ContextResetStore {
  constructor(private readonly db: Database.Database) {}

  /**
   * Record that an agent's chat was reset (and how much went with it). Only a
   * reset newer than the row's replaces it, and is news again, dismissed or
   * not; the same reset or an older one written again (a rebuild's look that
   * read an old archive) changes nothing, in the write's one statement: it
   * replaced a newer offer's time and count, and, the row's reset lowered,
   * made the reset the owner had dismissed news again (HB-1760).
   */
  setContextReset(agentId: string, r: { resetAt: string; lostMessages: number }): void {
    this.db
      .prepare(
        `INSERT INTO agent_context_reset (agent_id, reset_at, lost_messages, found_at, dismissed_at)
         VALUES (?, ?, ?, ?, NULL)
         ON CONFLICT(agent_id) DO UPDATE SET reset_at = excluded.reset_at,
           lost_messages = excluded.lost_messages, found_at = excluded.found_at, dismissed_at = NULL
         WHERE excluded.reset_at > agent_context_reset.reset_at`,
      )
      .run(agentId, r.resetAt, r.lostMessages, new Date().toISOString());
  }

  /** The unresolved reset for this agent, if any. */
  getContextReset(agentId: string): ContextResetOffer | undefined {
    const row = this.db
      .prepare(`SELECT reset_at, lost_messages, found_at FROM agent_context_reset WHERE agent_id = ? AND dismissed_at IS NULL`)
      .get(agentId) as { reset_at: string; lost_messages: number; found_at: string } | undefined;
    return row ? { resetAt: row.reset_at, lostMessages: row.lost_messages, foundAt: row.found_at } : undefined;
  }

  /** The agent's row as it is, dismissed or not (the look again after a switch's rebuild reads the dismissal too). */
  contextResetRow(agentId: string): ContextResetRow | undefined {
    const row = this.db
      .prepare(`SELECT reset_at, dismissed_at FROM agent_context_reset WHERE agent_id = ?`)
      .get(agentId) as { reset_at: string; dismissed_at: string | null } | undefined;
    return row ? { resetAt: row.reset_at, ...(row.dismissed_at ? { dismissedAt: row.dismissed_at } : {}) } : undefined;
  }

  /**
   * The owner has recovered or dismissed it. `upTo`: the reset the page
   * showed; only that one, or an older one, is dismissed, in the write's own
   * statement, so a newer reset recorded after the page read it stays
   * offered (HB-1757). Without it, whatever the row holds.
   */
  clearContextReset(agentId: string, upTo?: string): void {
    this.db
      .prepare(`UPDATE agent_context_reset SET dismissed_at = ? WHERE agent_id = ? AND (? IS NULL OR reset_at <= ?)`)
      .run(new Date().toISOString(), agentId, upTo ?? null, upTo ?? null);
  }

  /** The offer of an agent being deleted, dismissed or not. The rows gone. */
  forgetContextReset(agentId: string): number {
    return this.db.prepare(`DELETE FROM agent_context_reset WHERE agent_id = ?`).run(agentId).changes;
  }

  /** At the start: the offers deleted agents still have, which an older release's delete left (HB-1661). The rows gone. */
  forgetDeletedContextResets(): number {
    return this.db.prepare(`DELETE FROM agent_context_reset WHERE agent_id IN (SELECT id FROM agents WHERE state = 'DELETED')`).run().changes;
  }
}

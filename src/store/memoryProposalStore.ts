import type Database from 'better-sqlite3';

/** A child's lesson waiting on its master's review, as the master's list shows it. */
export interface MemoryProposal {
  id: string;
  childAgentId: string;
  childName: string;
  text: string;
  createdAt: string;
}

/** An agent_proposals row as SQLite returns it. */
interface ProposalRecord {
  id: string; master_agent_id: string; child_agent_id: string; child_name: string; text: string;
  status: 'pending' | 'merging' | 'merged' | 'dismissed'; created_at: string;
}

/**
 * Child → master distillation proposals (orchestrator/memory/proposals.ts):
 * a child's lesson parked on its master, 'pending' until the owner dismisses
 * it or a merge claims it ('merging'), 'merged' once its text is in the
 * master's playbook. On the Store's own connection, so each write is part of
 * any transaction it runs in. Each change after the insert is one conditional
 * statement, so it changes the proposal only while it is in the state it was
 * asked about, whatever another connection did first. It holds the
 * agent_proposals table: the clean-ups of a deleted master's proposals with
 * the rest of what an agent leaves (Store's scrubAgentResidue, and the start's
 * sweep of deleted agents) stay on Store.
 */
export class MemoryProposalStore {
  constructor(private readonly db: Database.Database) {}

  insertProposal(p: { id: string; masterAgentId: string; childAgentId: string; childName: string; text: string }): void {
    this.db
      .prepare(
        `INSERT INTO agent_proposals (id, master_agent_id, child_agent_id, child_name, text, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(p.id, p.masterAgentId, p.childAgentId, p.childName, p.text, new Date().toISOString());
  }

  /** The master's pending proposals, oldest first. */
  listProposals(masterAgentId: string): MemoryProposal[] {
    return (
      this.db
        .prepare(`SELECT * FROM agent_proposals WHERE master_agent_id = ? AND status = 'pending' ORDER BY created_at`)
        .all(masterAgentId) as ProposalRecord[]
    ).map((r) => ({ id: r.id, childAgentId: r.child_agent_id, childName: r.child_name, text: r.text, createdAt: r.created_at }));
  }

  /**
   * A pending proposal resolved: dismissed, or claimed for a merge
   * ('merging'), which `finishProposalMerge` makes 'merged' once its text is
   * in the master's playbook. True when it was pending.
   */
  resolveProposal(masterAgentId: string, id: string, status: 'merging' | 'dismissed'): boolean {
    return (
      this.db
        .prepare(`UPDATE agent_proposals SET status = ? WHERE id = ? AND master_agent_id = ? AND status = 'pending'`)
        .run(status, id, masterAgentId).changes === 1
    );
  }

  /**
   * A merge's text is in the master's playbook: 'merging' becomes 'merged'.
   * False when it was no longer 'merging' (another process's start put it
   * back to waiting meanwhile), so the merge answers a conflict (HB-1719).
   */
  finishProposalMerge(masterAgentId: string, id: string): boolean {
    return this.db
      .prepare(`UPDATE agent_proposals SET status = 'merged' WHERE id = ? AND master_agent_id = ? AND status = 'merging'`)
      .run(id, masterAgentId).changes === 1;
  }

  /** Undo a merge claim whose file write failed — the proposal must stay
   *  reviewable, not vanish as "merged" without its text landing anywhere. */
  reopenProposal(masterAgentId: string, id: string): void {
    this.db
      .prepare(`UPDATE agent_proposals SET status = 'pending' WHERE id = ? AND master_agent_id = ? AND status = 'merging'`)
      .run(id, masterAgentId);
  }

  /**
   * At the start: a merge a restart cut off before it finished is waiting
   * again (HB-0888). Its text may have landed; the merge's mark in the
   * playbook keeps a retry from appending it twice. How many there were.
   */
  reopenInterruptedMerges(): number {
    return this.db.prepare(`UPDATE agent_proposals SET status = 'pending' WHERE status = 'merging'`).run().changes;
  }
}

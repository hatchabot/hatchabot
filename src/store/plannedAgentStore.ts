import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';

/** A planned agent as the store keeps it: a name and a note, and when it was planned. */
export interface PlannedAgentRow { id: string; name: string; note?: string; createdAt: string }

/**
 * Planned agents (src/orchestrator/homeScreen/plannedAgents.ts, the home
 * screen's "Planned" group): an owner's launchpad of agents to create later,
 * each a name and a note (`agent_todos`). Each is listed and removed by its
 * owner, and removed by its id and owner together, so no one reaches
 * another's. On the Store's own connection, so each write is part of any
 * transaction it runs in. The service checks the hundred-plan limit and the
 * names of the owner's agents just before the add, with nothing awaited
 * between. Moving a person's plans to the account they sign in with (Store's
 * adoptLocalOwnerData, by OWNER_COLUMNS) stays on Store with the other tables
 * an owner has. Deleting the account takes its plans (forgetAgentTodos, a
 * step of OWNER_CLEANUP in src/store/ownerCleanup.ts).
 */
export class PlannedAgentStore {
  constructor(private readonly db: Database.Database) {}

  /** The owner's plans, oldest first. */
  listAgentTodos(ownerId: string): PlannedAgentRow[] {
    return (this.db.prepare(`SELECT id, name, note, created_at FROM agent_todos WHERE owner_id = ? ORDER BY created_at`).all(ownerId) as Array<{ id: string; name: string; note: string | null; created_at: string }>)
      .map((r) => ({ id: r.id, name: r.name, note: r.note ?? undefined, createdAt: r.created_at }));
  }

  addAgentTodo(ownerId: string, name: string, note?: string): PlannedAgentRow {
    const id = randomUUID(); const createdAt = new Date().toISOString();
    this.db.prepare(`INSERT INTO agent_todos (id, owner_id, name, note, created_at) VALUES (?, ?, ?, ?, ?)`).run(id, ownerId, name, note ?? null, createdAt);
    return { id, name, note, createdAt };
  }

  /** False when the owner has no plan of that id, one removed just before included. */
  deleteAgentTodo(ownerId: string, id: string): boolean {
    return this.db.prepare(`DELETE FROM agent_todos WHERE id = ? AND owner_id = ?`).run(id, ownerId).changes === 1;
  }

  /** Every plan of an account being deleted (HB-1742). The plans gone. */
  forgetAgentTodos(ownerId: string): number {
    return this.db.prepare(`DELETE FROM agent_todos WHERE owner_id = ?`).run(ownerId).changes;
  }
}

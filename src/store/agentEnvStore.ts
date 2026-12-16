import type Database from 'better-sqlite3';
import type { AgentEnvVar } from '../domain/types.js';

type AgentEnvRow = { id: string; agent_id: string; name: string; secret_ref: string; created_at: string };

const rowToAgentEnv = (r: AgentEnvRow): AgentEnvVar => ({
  id: r.id,
  agentId: r.agent_id,
  name: r.name,
  secretRef: r.secret_ref,
  createdAt: r.created_at,
});

/**
 * An agent's own environment values (src/orchestrator/agentSecrets/envValues.ts,
 * the agent sheet's Advanced tab): each a name and where its value is in the
 * secret store (`agent_env`, one name once per agent); the value itself is
 * never here. Each is read and removed by its agent and id together, so no
 * agent reaches another's. On the Store's own connection, so each write is
 * part of any transaction it runs in (an import's, a copy's). The service's
 * add, once the value is stored, looks at the name and the limit again in its
 * insert's own statement (addAgentEnv), and its remove answers from what its
 * delete found. What an agent leaves when it
 * goes is taken here too: by its delete (forgetAgentEnv, from Store's
 * scrubAgentResidue) and, for a tombstone an older release left, by the
 * start's sweep (forgetDeletedAgentsEnv). The boot's sweep of secrets nothing
 * names (Store's sweepOrphanAgentSecrets) reads this table among six to tell
 * which values are no one's.
 */
export class AgentEnvStore {
  constructor(private readonly db: Database.Database) {}

  /** The agent's variables, by name. */
  listAgentEnv(agentId: string): AgentEnvVar[] {
    return (this.db.prepare(`SELECT * FROM agent_env WHERE agent_id = ? ORDER BY name`).all(agentId) as AgentEnvRow[]).map(rowToAgentEnv);
  }

  /** One of the agent's variables; undefined when the agent has none of that id. */
  getAgentEnv(agentId: string, id: string): AgentEnvVar | undefined {
    const r = this.db.prepare(`SELECT * FROM agent_env WHERE agent_id = ? AND id = ?`).get(agentId, id) as AgentEnvRow | undefined;
    return r ? rowToAgentEnv(r) : undefined;
  }

  /** Throws when the agent has a variable of that name already (UNIQUE(agent_id, name)). */
  insertAgentEnv(e: AgentEnvVar): void {
    this.db
      .prepare(
        `INSERT INTO agent_env (id, agent_id, name, secret_ref, created_at)
         VALUES (@id, @agentId, @name, @secretRef, @createdAt)`,
      )
      .run(e);
  }

  /**
   * The service's add (HB-1754): the look at the name and at the agent's
   * count and the insert are one statement, so a variable another connection
   * adds first, of that name or the one that fills the agent's `limit`, is
   * seen whatever the writers' order, and the add is refused, never a second
   * of the name (the UNIQUE's error) or one over the limit. When it is
   * refused, a read after it says which: the name, else the limit.
   */
  addAgentEnv(e: AgentEnvVar, limit: number): 'added' | 'name-taken' | 'full' {
    const added = this.db
      .prepare(
        `INSERT INTO agent_env (id, agent_id, name, secret_ref, created_at)
         SELECT @id, @agentId, @name, @secretRef, @createdAt
         WHERE NOT EXISTS (SELECT 1 FROM agent_env WHERE agent_id = @agentId AND name = @name)
           AND (SELECT COUNT(*) FROM agent_env WHERE agent_id = @agentId) < @limit`,
      )
      .run({ ...e, limit }).changes === 1;
    if (added) return 'added';
    return this.db.prepare(`SELECT 1 FROM agent_env WHERE agent_id = ? AND name = ?`).get(e.agentId, e.name) ? 'name-taken' : 'full';
  }

  /** False when the agent has no variable of that id. */
  deleteAgentEnv(agentId: string, id: string): boolean {
    return this.db.prepare(`DELETE FROM agent_env WHERE agent_id = ? AND id = ?`).run(agentId, id).changes > 0;
  }

  /** Every variable of an agent being deleted (its values went from the secret store first). The rows gone. */
  forgetAgentEnv(agentId: string): number {
    return this.db.prepare(`DELETE FROM agent_env WHERE agent_id = ?`).run(agentId).changes;
  }

  /** At the start: the variables a deleted agent's row still has, which an older release's delete left. The rows gone. */
  forgetDeletedAgentsEnv(): number {
    return this.db.prepare(`DELETE FROM agent_env WHERE agent_id IN (SELECT id FROM agents WHERE state = 'DELETED')`).run().changes;
  }
}

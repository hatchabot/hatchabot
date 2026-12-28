import { randomBytes, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { noteUse, useIsDue } from './lastUse.js';
import { hashToken } from './tokenHash.js';

/** A fresh A2A call token, not yet anyone's: the caller stores it as a
 *  secret FIRST and only then makes it live with createAgentCallToken. */
export function mintAgentCallToken(): string {
  return `hatchabot_a2a_${randomBytes(32).toString('base64url')}`;
}

/**
 * Which agents may consult which, and the call token each caller holds
 * (orchestrator/consult/: peers.ts grants and mints, consults.ts checks). On
 * the Store's own connection, so each write is part of any transaction it
 * runs in. A grant set, a link and a mint are each one transaction, so a
 * failure part-way leaves the grants and the token as they were; a consult's
 * checks read the grant and the token as the database has them now, so a
 * grant taken away or a token minted again by another connection stops it.
 *
 * It holds the owner's grants as the consult service sets and checks them
 * (agent_peers), and each agent's call token: its row of cli_tokens, the one
 * with its agent_id (a person's own CLI tokens, agent_id NULL, are Store's).
 * What other features read of the grants (an agent's list of peers, those
 * it may ask to act, its callers, who needs a rebuild for them) and what an
 * agent leaves when it goes (Store's scrubAgentResidue) stay on Store.
 */
export class AgentCallStore {
  constructor(private readonly db: Database.Database) {}

  /** Replace the set of agents this agent may consult (owner-validated upstream). */
  setAgentPeers(agentId: string, peerIds: string[], allowActions: string[] = []): void {
    const act = new Set(allowActions);
    this.db.transaction(() => {
      this.db.prepare(`DELETE FROM agent_peers WHERE agent_id = ?`).run(agentId);
      const ins = this.db.prepare(`INSERT OR IGNORE INTO agent_peers (agent_id, peer_id, allow_actions) VALUES (?, ?, ?)`);
      for (const p of peerIds) if (p && p !== agentId) ins.run(agentId, p, act.has(p) ? 1 : 0);
    })();
  }

  /**
   * One link between two agents, in one transaction (HB-1582; owner-validated upstream):
   * `agentId` may ask `peerId` (and ask it to act when `allowActions`), and `peerId` may
   * ask `agentId` back when `asksBack`. A reverse grant that stays keeps its own act flag
   * (set from the peer's own sheet); one taken away takes it. Every other grant of both
   * agents is left as it is.
   */
  setAgentPeerLink(agentId: string, peerId: string, allowActions: boolean, asksBack: boolean): void {
    if (!agentId || !peerId || agentId === peerId) return;
    this.db.transaction(() => {
      this.db.prepare(`INSERT INTO agent_peers (agent_id, peer_id, allow_actions) VALUES (?, ?, ?)
        ON CONFLICT (agent_id, peer_id) DO UPDATE SET allow_actions = excluded.allow_actions`).run(agentId, peerId, allowActions ? 1 : 0);
      if (asksBack) this.db.prepare(`INSERT OR IGNORE INTO agent_peers (agent_id, peer_id, allow_actions) VALUES (?, ?, 0)`).run(peerId, agentId);
      else this.db.prepare(`DELETE FROM agent_peers WHERE agent_id = ? AND peer_id = ?`).run(peerId, agentId);
    })();
  }

  /** The link between two agents taken away, both directions and their act flags; every other grant left (HB-1582). */
  removeAgentPeerLink(agentId: string, peerId: string): void {
    this.db.prepare(`DELETE FROM agent_peers WHERE (agent_id = ? AND peer_id = ?) OR (agent_id = ? AND peer_id = ?)`).run(agentId, peerId, peerId, agentId);
  }

  /** Has the owner authorized `agentId` to ask `peerId` to act? */
  peerMayRequestActions(agentId: string, peerId: string): boolean {
    return !!this.db
      .prepare(`SELECT 1 FROM agent_peers WHERE agent_id = ? AND peer_id = ? AND allow_actions = 1`)
      .get(agentId, peerId);
  }

  /** True if `agentId` has been granted permission to consult `peerId`. */
  agentMayCall(agentId: string, peerId: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM agent_peers WHERE agent_id = ? AND peer_id = ?`).get(agentId, peerId);
  }

  /** Mint (replacing any prior) the agent-scoped token that authenticates this
   *  agent as a CALLER to the A2A /message endpoint. Long-lived; rotated by a
   *  fresh mint. The raw token is returned once — store it in the SecretStore
   *  for injection; only its hash is kept here for lookup. One transaction: a
   *  new row refused (a full disk, a crash) leaves the old one calling, never
   *  the agent with no token at all. */
  createAgentCallToken(agentId: string, ownerId: string, token = mintAgentCallToken()): string {
    this.db.transaction(() => {
      this.db.prepare(`DELETE FROM cli_tokens WHERE agent_id = ?`).run(agentId);
      this.db
        .prepare(
          `INSERT INTO cli_tokens (id, owner_id, token_hash, label, created_at, expires_at, agent_id)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(randomUUID(), ownerId, hashToken(token), 'a2a', new Date().toISOString(),
          new Date(Date.now() + 3650 * 86_400_000).toISOString(), agentId);
    })();
    return token;
  }

  /** Is `token` this agent's live call token? (No use recorded: a check, not a call.) */
  agentCallTokenIs(agentId: string, token: string): boolean {
    return !!this.db
      .prepare(`SELECT 1 FROM cli_tokens WHERE agent_id = ? AND token_hash = ? AND (expires_at IS NULL OR expires_at > ?)`)
      .get(agentId, hashToken(token), new Date().toISOString());
  }

  /**
   * Resolve an A2A caller token to its agent, or undefined. Notes the use, once that is due (lastUse.ts).
   * Only an agent that is still here: deleted, being deleted, archived or
   * moved away, its token calls no one, whatever row a race left (HB-0965).
   */
  agentForCallToken(token: string): { agentId: string; ownerId: string } | undefined {
    const now = Date.now();
    const row = this.db
      .prepare(
        `SELECT t.id, t.owner_id, t.agent_id, t.last_used_at FROM cli_tokens t JOIN agents a ON a.id = t.agent_id
         WHERE t.token_hash = ? AND t.agent_id IS NOT NULL AND (t.expires_at IS NULL OR t.expires_at > ?)
           AND a.state NOT IN ('DELETED', 'DELETING', 'ARCHIVED') AND a.migrated_to IS NULL`,
      )
      .get(hashToken(token), new Date(now).toISOString()) as { id: string; owner_id: string; agent_id: string; last_used_at: string | null } | undefined;
    if (!row) return undefined;
    if (useIsDue(row.last_used_at, now)) {
      noteUse(this.db, () => { this.db.prepare(`UPDATE cli_tokens SET last_used_at = ? WHERE id = ?`).run(new Date(now).toISOString(), row.id); });
    }
    return { agentId: row.agent_id, ownerId: row.owner_id };
  }

  /** True if the agent holds an (unexpired) A2A call token row. */
  hasAgentCallToken(agentId: string): boolean {
    return !!this.db
      .prepare(`SELECT 1 FROM cli_tokens WHERE agent_id = ? AND (expires_at IS NULL OR expires_at > ?)`)
      .get(agentId, new Date().toISOString());
  }
}

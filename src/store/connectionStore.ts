import type Database from 'better-sqlite3';
import type { Agent } from '../domain/types.js';

/** The attachments of a client's connections (kind, client id), each with its agent. */
const CLIENT_ATTACHMENTS = `agent_connections ac JOIN connections c ON c.id = ac.connection_id JOIN agents a ON a.id = ac.agent_id
       WHERE c.kind = ? AND c.client_id = ?`;
/** One owed the client's last saved secret: never imported, or imported before it (HB-0463). */
const OWED_CLIENT_SECRET = `(c.client_secret_at IS NOT NULL AND (ac.materialized_at IS NULL OR ac.materialized_at < c.client_secret_at))`;
/**
 * One owed the account's last sign-in: connected again since the agent took it, or, never having taken it, since it was
 * attached (HB-1574). An attachment from before either was recorded is not known to be behind, as the page has it.
 */
const OWED_SIGN_IN = `COALESCE(ac.materialized_at, ac.attached_at) < c.created_at`;

/**
 * Whether an attachment's "no send" is in place in its agent (HB-2116): put
 * there with the import the agent holds, or after it. The owner's choice
 * (gmail_no_send) alone says nothing of the agent, nor does an account
 * imported since by a release from before `no_send_at`, which put none there.
 */
export const noSendInPlace = (r: { gmail_no_send: number; no_send_at: string | null; materialized_at: string | null }): boolean =>
  !!r.gmail_no_send && !!r.no_send_at && r.no_send_at >= (r.materialized_at ?? '');

/**
 * A deleted connection's refresh token still to end (`connection_cleanups`,
 * HB-0901): whose it was and what it was, to judge whether another
 * connection shares its grant; the last try that did not finish, and why.
 */
export interface ConnectionCleanup {
  secretRef: string; kind: string; ownerId: string; email: string; clientId: string | null; createdAt: string;
  tries: number; triedAt: string | null; error: string | null;
  /** When the pass gave up asking Google (its token deleted): a notice only (HB-1336). */
  givenUpAt: string | null;
}
/** The owner of a token still to end whose account was removed (deleteLocalAccount): nobody signs in as it. */
export const REMOVED_OWNER = '';
const cleanupOf = (r: any): ConnectionCleanup => ({
  secretRef: r.secret_ref, kind: r.kind, ownerId: r.owner_id, email: r.email, clientId: r.client_id ?? null, createdAt: r.created_at,
  tries: r.tries, triedAt: r.tried_at ?? null, error: r.error ?? null, givenUpAt: r.given_up_at ?? null,
});

/** Google connection management on the connection owned by Store. */
export class ConnectionStore {
  constructor(private readonly db: Database.Database) {}

  insertConnection(c: { id: string; ownerId: string; kind: string; email: string; services: string[]; secretRef: string; clientId?: string | null }): void {
    this.db
      .prepare(
        `INSERT INTO connections (id, owner_id, kind, email, services, secret_ref, created_at, client_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(owner_id, kind, email) DO UPDATE
           SET services = excluded.services, secret_ref = excluded.secret_ref,
               created_at = excluded.created_at, client_id = excluded.client_id`,
      )
      .run(c.id, c.ownerId, c.kind, c.email, JSON.stringify(c.services), c.secretRef, new Date().toISOString(), c.clientId ?? null);
  }

  getConnection(id: string): { id: string; ownerId: string; kind: string; email: string; services: string[]; secretRef: string; createdAt: string; clientId: string | null } | undefined {
    const r = this.db.prepare(`SELECT * FROM connections WHERE id = ?`).get(id) as any;
    if (!r) return undefined;
    return {
      id: r.id, ownerId: r.owner_id, kind: r.kind, email: r.email,
      services: JSON.parse(r.services ?? '[]'), secretRef: r.secret_ref, createdAt: r.created_at,
      clientId: r.client_id ?? null,
    };
  }

  /** Connections from before the issuing client was recorded were made with
   *  `clientId` (the one configured now): record it, so a later change of
   *  client can tell which tokens it breaks. */
  adoptConnectionClient(kind: string, clientId: string): void {
    this.db.prepare(`UPDATE connections SET client_id = ? WHERE kind = ? AND client_id IS NULL`).run(clientId, kind);
  }

  /**
   * A new secret was saved for this client: an agent that last imported one of
   * its connections before `at` holds the old secret. Returns those connections.
   */
  markClientSecretChanged(kind: string, clientId: string, at: string): string[] {
    this.db.prepare(`UPDATE connections SET client_secret_at = ? WHERE kind = ? AND client_id = ?`).run(at, kind, clientId);
    return (this.db.prepare(`SELECT id FROM connections WHERE kind = ? AND client_id = ?`).all(kind, clientId) as Array<{ id: string }>).map((r) => r.id);
  }

  /**
   * Attachments of this client's connections from before its last saved
   * secret: never imported, or imported before it. Who is still owed the new
   * secret (HB-0463), and the Connections page's secretPending: with what
   * the delivery judges each agent by, and only `ownerId`'s accounts when it
   * is given. With `orSignIn`, those owed their account's last sign-in too.
   */
  connectionsOwedClientSecret(kind: string, clientId: string, opts: { ownerId?: string; orSignIn?: boolean } = {}): Array<{ agentId: string; connectionId: string; state: Agent['state']; runtimeRef?: string; migratedTo?: string }> {
    return (this.db.prepare(
      `SELECT ac.agent_id, ac.connection_id, a.state, a.runtime_ref, a.migrated_to FROM ${CLIENT_ATTACHMENTS}
       AND (${OWED_CLIENT_SECRET}${opts.orSignIn ? ` OR ${OWED_SIGN_IN}` : ''})
       ${opts.ownerId === undefined ? '' : 'AND c.owner_id = ?'}
       ORDER BY ac.agent_id, ac.connection_id`,
    ).all(kind, clientId, ...(opts.ownerId === undefined ? [] : [opts.ownerId])) as any[])
      .map((r) => ({ agentId: r.agent_id, connectionId: r.connection_id, state: r.state, runtimeRef: r.runtime_ref ?? undefined, migratedTo: r.migrated_to ?? undefined }));
  }

  /** One attachment, when it is owed the secret or its account's sign-in (the same rules): when it was last imported, null for never. */
  connectionOwedClientSecret(kind: string, clientId: string, agentId: string, connectionId: string): { materializedAt: string | null } | undefined {
    const r = this.db.prepare(
      `SELECT ac.materialized_at FROM ${CLIENT_ATTACHMENTS} AND (${OWED_CLIENT_SECRET} OR ${OWED_SIGN_IN}) AND ac.agent_id = ? AND ac.connection_id = ?`,
    ).get(kind, clientId, agentId, connectionId) as { materialized_at: string | null } | undefined;
    return r ? { materializedAt: r.materialized_at } : undefined;
  }

  /** How many connections, across every account, a client other than `clientId` issued. */
  countConnectionsFromOtherClient(kind: string, clientId: string): number {
    return (this.db.prepare(`SELECT COUNT(*) AS n FROM connections WHERE kind = ? AND client_id IS NOT NULL AND client_id != ?`).get(kind, clientId) as { n: number }).n;
  }

  /** A re-connect of the same account upserts — this finds the surviving row. */
  findConnection(ownerId: string, kind: string, email: string): { id: string; secretRef: string } | undefined {
    const r = this.db
      .prepare(`SELECT id, secret_ref FROM connections WHERE owner_id = ? AND kind = ? AND email = ?`)
      .get(ownerId, kind, email) as any;
    return r ? { id: r.id, secretRef: r.secret_ref } : undefined;
  }

  /**
   * The OAuth clients every connection of this Google account is held with
   * (null: not recorded), any account's: what a deleted connection's token,
   * no longer anyone's row, is judged against before it is revoked
   * (HB-0903, HB-1203). Those of the same Google Cloud project share one
   * grant with it: revoking it would cut them off (googleConnections.ts,
   * sameGoogleGrant).
   */
  connectionClientsOf(kind: string, email: string): Array<string | null> {
    return (this.db.prepare(`SELECT client_id FROM connections WHERE kind = ? AND email = ? COLLATE NOCASE`).all(kind, email) as Array<{ client_id: string | null }>)
      .map((r) => r.client_id ?? null);
  }

  addConnectionRemoval(agentId: string, email: string): void {
    // INSERT OR IGNORE: a removal recorded again keeps its first time.
    this.db.prepare(`INSERT OR IGNORE INTO connection_removals (agent_id, email, created_at) VALUES (?, ?, ?)`).run(agentId, email, new Date().toISOString());
  }

  /** Every agent's pending removals (the agent list's Alerts read them once per request). */
  allConnectionRemovals(): Array<{ agentId: string; email: string; since: string | null }> {
    return (this.db.prepare(`SELECT agent_id, email, created_at FROM connection_removals`).all() as Array<{ agent_id: string; email: string; created_at: string | null }>)
      .map((r) => ({ agentId: r.agent_id, email: r.email, since: r.created_at }));
  }

  /** The newest result of one check: present true/false, or null when it could not run. */
  recordAccessCheck(agentId: string, kind: string, subject: string, present: boolean | null, detail?: string, at = new Date().toISOString()): void {
    this.db.prepare(
      `INSERT INTO access_checks (agent_id, kind, subject, present, detail, checked_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(agent_id, kind, subject) DO UPDATE SET present = excluded.present, detail = excluded.detail, checked_at = excluded.checked_at`,
    ).run(agentId, kind, subject, present === null ? null : present ? 1 : 0, detail ?? null, at);
  }

  /** Checks that found something, every agent at once (the agent list's Alerts). */
  presentAccessChecks(): Array<{ agentId: string; kind: string; subject: string; detail: string | null; checkedAt: string }> {
    return (this.db.prepare(`SELECT agent_id, kind, subject, detail, checked_at FROM access_checks WHERE present = 1`).all() as any[])
      .map((r) => ({ agentId: r.agent_id, kind: r.kind, subject: r.subject, detail: r.detail ?? null, checkedAt: r.checked_at }));
  }

  /** Forget one check (a thing no longer worth showing: absent and nobody intends it). */
  forgetAccessCheck(agentId: string, kind: string, subject: string): void {
    this.db.prepare(`DELETE FROM access_checks WHERE agent_id = ? AND kind = ? AND subject = ?`).run(agentId, kind, subject);
  }

  clearConnectionRemoval(agentId: string, email: string): void {
    this.db.prepare(`DELETE FROM connection_removals WHERE agent_id = ? AND email = ?`).run(agentId, email);
  }

  /** An account verifiably taken off an agent, at `at`: the newest time kept, until the agent is deleted (HB-1085). */
  noteConnectionRemoved(agentId: string, email: string, at = new Date().toISOString()): void {
    this.db.prepare(
      `INSERT INTO connection_removed (agent_id, email, removed_at) VALUES (?, ?, ?)
       ON CONFLICT(agent_id, email) DO UPDATE SET removed_at = excluded.removed_at`,
    ).run(agentId, email, at);
  }

  /** The accounts taken off an agent, and when each last was. */
  connectionsRemovedFrom(agentId: string): Array<{ email: string; removedAt: string }> {
    return (this.db.prepare(`SELECT email, removed_at FROM connection_removed WHERE agent_id = ? ORDER BY email`).all(agentId) as Array<{ email: string; removed_at: string }>)
      .map((r) => ({ email: r.email, removedAt: r.removed_at }));
  }

  deleteConnection(id: string): void {
    this.db.prepare(`DELETE FROM agent_connections WHERE connection_id = ?`).run(id);
    this.db.prepare(`DELETE FROM connections WHERE id = ?`).run(id);
  }

  /**
   * A connection deleted, and the record of its token still to end put in
   * its place, in one transaction (HB-0901): from here no row names the
   * token but that record, which goes only once the token is revoked (or
   * kept for another account's grant) and out of the secret store.
   * Undefined: no such connection.
   */
  retireConnection(id: string): ConnectionCleanup | undefined {
    return this.db.transaction(() => {
      const c = this.getConnection(id);
      if (!c) return undefined;
      const at = new Date().toISOString();
      this.db.prepare(
        `INSERT OR IGNORE INTO connection_cleanups (secret_ref, kind, owner_id, email, client_id, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(c.secretRef, c.kind, c.ownerId, c.email, c.clientId, at);
      this.deleteConnection(id);
      return this.connectionCleanup(c.secretRef);
    })();
  }

  /**
   * A token to end that is not a deleted connection's: the one a reconnect
   * with another Google Cloud project's client replaced (HB-1396), under a
   * secret ref of its own. Recorded before the reconnect's own revoke, which
   * settles it or counts as its first try (`connectionCleanupFailed`).
   */
  recordConnectionCleanup(c: { secretRef: string; kind: string; ownerId: string; email: string; clientId: string | null }): void {
    this.db.prepare(
      `INSERT OR IGNORE INTO connection_cleanups (secret_ref, kind, owner_id, email, client_id, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(c.secretRef, c.kind, c.ownerId, c.email, c.clientId, new Date().toISOString());
  }

  /** One token still to end, or undefined once it has (or once the pass gave it up). */
  connectionCleanup(secretRef: string): ConnectionCleanup | undefined {
    const r = this.db.prepare(`SELECT * FROM connection_cleanups WHERE secret_ref = ? AND given_up_at IS NULL`).get(secretRef) as any;
    return r ? cleanupOf(r) : undefined;
  }

  /** Every token still to end, the oldest first. */
  connectionCleanups(): ConnectionCleanup[] {
    return (this.db.prepare(`SELECT secret_ref FROM connection_cleanups WHERE given_up_at IS NULL ORDER BY created_at, secret_ref`).all() as Array<{ secret_ref: string }>)
      .flatMap((r) => this.connectionCleanup(r.secret_ref) ?? []);
  }

  /**
   * An account's tokens still to end and those the pass gave up (`givenUpAt`),
   * the oldest first: the Connections page's list of access still being
   * removed (HB-1336).
   */
  connectionCleanupsOf(ownerId: string): ConnectionCleanup[] {
    return (this.db.prepare(`SELECT * FROM connection_cleanups WHERE owner_id = ? ORDER BY created_at, secret_ref`).all(ownerId) as any[]).map(cleanupOf);
  }

  /** The pass stopped asking: its token is deleted, the row kept as its owner's notice until they mark it done (HB-1336). */
  giveUpConnectionCleanup(secretRef: string, error: string, at = new Date().toISOString()): void {
    this.db.prepare(`UPDATE connection_cleanups SET given_up_at = ?, tries = tries + 1, tried_at = ?, error = ? WHERE secret_ref = ?`).run(at, at, error.slice(0, 300), secretRef);
  }

  /** Its owner marked a given-up one done. False: no such notice of theirs (one still being asked is not theirs to drop). */
  dismissGivenUpCleanup(ownerId: string, secretRef: string): boolean {
    return this.db.prepare(`DELETE FROM connection_cleanups WHERE owner_id = ? AND secret_ref = ? AND given_up_at IS NOT NULL`).run(ownerId, secretRef).changes === 1;
  }

  /** A try at ending it that did not finish, and why. */
  connectionCleanupFailed(secretRef: string, error: string, at = new Date().toISOString()): void {
    this.db.prepare(`UPDATE connection_cleanups SET tries = tries + 1, tried_at = ?, error = ? WHERE secret_ref = ?`).run(at, error.slice(0, 300), secretRef);
  }

  /** Ended: revoked or kept for another account, and out of the secret store. */
  settleConnectionCleanup(secretRef: string): void {
    this.db.prepare(`DELETE FROM connection_cleanups WHERE secret_ref = ?`).run(secretRef);
  }

  attachConnection(agentId: string, connectionId: string, gmailNoSend: boolean): void {
    // attached_at is set on first link and preserved on re-attach (only
    // gmail_no_send changes on conflict) — it records when this agent first
    // gained the account, not the latest bookkeeping touch. With sending
    // allowed, its "no send" is on its way out: no longer known to be in place.
    this.db
      .prepare(
        `INSERT INTO agent_connections (agent_id, connection_id, gmail_no_send, attached_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(agent_id, connection_id) DO UPDATE SET gmail_no_send = excluded.gmail_no_send,
           no_send_at = CASE WHEN excluded.gmail_no_send = 0 THEN NULL ELSE no_send_at END`,
      )
      .run(agentId, connectionId, gmailNoSend ? 1 : 0, new Date().toISOString());
  }

  /** Record that an agent just pulled a connection's token into its container.
   *  Compared against the connection's created_at to detect stale tokens. */
  /** `at`: when the token it imported was read — what "stale" is measured by. */
  markConnectionMaterialized(agentId: string, connectionId: string, at = new Date().toISOString()): void {
    this.db
      .prepare(`UPDATE agent_connections SET materialized_at = ? WHERE agent_id = ? AND connection_id = ?`)
      .run(at, agentId, connectionId);
  }

  /**
   * "No send" put in place in the agent for an attached account at `at`; null,
   * not known to be: sending allowed again, the volume replaced by a copy, or
   * the agent's mail tool did not take it or no longer names it.
   * Never before the import it guards, whatever the clock did in between.
   */
  markNoSend(agentId: string, connectionId: string, at: string | null): void {
    this.db.prepare(`UPDATE agent_connections SET no_send_at = CASE WHEN materialized_at > ? THEN materialized_at ELSE ? END WHERE agent_id = ? AND connection_id = ?`)
      .run(at, at, agentId, connectionId);
  }

  /** Attachments with "no send", one agent's or everyone's: whether it is known to be in place, the address, and what the agent is judged by. */
  attachmentsWithNoSend(agentId?: string): Array<{ agentId: string; connectionId: string; email: string; inPlace: boolean; state: Agent['state']; runtimeRef?: string; migratedTo?: string }> {
    return (this.db.prepare(
      `SELECT ac.*, c.email, a.state, a.runtime_ref, a.migrated_to FROM agent_connections ac
       JOIN connections c ON c.id = ac.connection_id JOIN agents a ON a.id = ac.agent_id
       WHERE ac.gmail_no_send = 1 ${agentId === undefined ? '' : 'AND ac.agent_id = ?'} ORDER BY ac.agent_id, ac.connection_id`,
    ).all(...(agentId === undefined ? [] : [agentId])) as any[])
      .map((r) => ({ agentId: r.agent_id, connectionId: r.connection_id, email: r.email, inPlace: noSendInPlace(r), state: r.state, runtimeRef: r.runtime_ref ?? undefined, migratedTo: r.migrated_to ?? undefined }));
  }

  detachConnection(agentId: string, connectionId: string): void {
    this.db.prepare(`DELETE FROM agent_connections WHERE agent_id = ? AND connection_id = ?`).run(agentId, connectionId);
  }

  /** Which agents a connection is attached to — the vault list shows reach. */
  listAgentsForConnection(connectionId: string): string[] {
    return (this.db.prepare(`SELECT agent_id FROM agent_connections WHERE connection_id = ?`).all(connectionId) as any[]).map((r) => r.agent_id);
  }
}

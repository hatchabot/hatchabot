import type Database from 'better-sqlite3';

export type RecoveryChannel = 'telegram' | 'discord';
type Binding = { kind: RecoveryChannel; destination: string };

/** Chat approvals stay on the agents. A newly inherited destination needs the
 * adopting person's consent before it can carry a password reset. */
export class AdoptionRecovery {
  constructor(private readonly db: Database.Database) {}

  bindings(owner: string, activeOnly: boolean): Binding[] {
    const usable = activeOnly
      ? `AND role = 'owner' AND EXISTS (SELECT 1 FROM agents a WHERE a.id = memberships.agent_id AND a.owner_id = memberships.user_id)
            AND status = 'active' AND NOT EXISTS (SELECT 1 FROM telegram_unlinks u
            WHERE u.owner_id = memberships.user_id AND u.channel_user_id = memberships.channel_user_id)`
      : '';
    return this.db.prepare(`SELECT 'telegram' AS kind, telegram_user_id AS destination FROM accounts
        WHERE owner_id = ? AND telegram_user_id IS NOT NULL
      UNION SELECT 'telegram', channel_user_id FROM memberships WHERE user_id = ?
        AND channel_user_id IS NOT NULL ${usable}
      UNION SELECT kind, channel_user_id FROM member_identities WHERE user_id = ? AND kind = 'discord'
        ${activeOnly ? `AND EXISTS (SELECT 1 FROM memberships m WHERE m.agent_id = member_identities.agent_id
          AND m.role = 'owner' AND EXISTS (SELECT 1 FROM agents a WHERE a.id = m.agent_id AND a.owner_id = m.user_id)
          AND m.user_id = member_identities.user_id AND m.status = 'active')` : ''}`)
      .all(owner, owner, owner) as Binding[];
  }

  markInherited(owner: string, before: Binding[], shared: Binding[]): void {
    const key = (b: Binding) => JSON.stringify([b.kind, b.destination]);
    const known = new Set(before.map(key));
    const inherited = new Set(shared.map(key));
    const mark = this.db.prepare('INSERT OR IGNORE INTO adoption_recovery (owner_id, kind, destination) VALUES (?, ?, ?)');
    for (const b of this.bindings(owner, false)) {
      if (inherited.has(key(b)) && !known.has(key(b))) mark.run(owner, b.kind, b.destination);
    }
  }

  pending(owner: string, kind: RecoveryChannel, destination: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM adoption_recovery WHERE owner_id = ? AND kind = ? AND destination = ?')
      .get(owner, kind, destination);
  }

  /** A held primary link can shadow the person's own previously usable seat.
   * Select the newest active seat left after excluding held and unlinked IDs. */
  forDelivery(owner: string, kind: RecoveryChannel, preferred: string | undefined): string | undefined {
    if (!preferred || !this.pending(owner, kind, preferred)) return preferred;
    const seats = kind === 'telegram'
      ? `SELECT m.channel_user_id AS id, m.joined_at AS bound FROM memberships m
         JOIN agents a ON a.id = m.agent_id AND a.owner_id = m.user_id
         WHERE m.user_id = @owner AND m.role = 'owner' AND m.status = 'active' AND m.channel_user_id IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM telegram_unlinks u WHERE u.owner_id = @owner AND u.channel_user_id = m.channel_user_id)`
      : `SELECT i.channel_user_id AS id, i.bound_at AS bound FROM member_identities i
         JOIN memberships m USING (agent_id, user_id)
         JOIN agents a ON a.id = i.agent_id AND a.owner_id = i.user_id
         WHERE m.role = 'owner' AND i.user_id = @owner AND i.kind = 'discord' AND m.status = 'active'`;
    const row = this.db.prepare(`SELECT id FROM (${seats}) s WHERE NOT EXISTS
      (SELECT 1 FROM adoption_recovery r WHERE r.owner_id = @owner AND r.kind = @kind AND r.destination = s.id)
      ORDER BY bound DESC LIMIT 1`).get({ owner, kind }) as { id: string } | undefined;
    return row?.id;
  }

  confirm(owner: string, kind: RecoveryChannel, destination: string): void {
    this.db.prepare('DELETE FROM adoption_recovery WHERE owner_id = ? AND kind = ? AND destination = ?')
      .run(owner, kind, destination);
  }

  forget(owner: string): number {
    return this.db.prepare('DELETE FROM adoption_recovery WHERE owner_id = ?').run(owner).changes;
  }
}

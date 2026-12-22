import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { ChannelKind } from '../domain/types.js';

/** A link to someone on Telegram (https://t.me/name, t.me/name, telegram.me/name): the name is after it. */
const HANDLE_LINK = /^(?:https?:\/\/)?(?:www\.)?(?:t|telegram)\.me\//i;

/** A handle's longest, without its @ or the link it was pasted as (handleText): longer is refused (memberRoutes.ts). */
export const HANDLE_MAX = 64;

/**
 * A handle as it was given, without its @s (and the spaces among them) or the
 * Telegram link it was pasted as (and what follows the name in the link:
 * `/…`, `?start=…`, `#…`), its case kept (an answer's `for`). Nothing left:
 * an empty string. Never starts with an @ (NAMES_NOBODY does), and the same
 * read again gives the same (HB-1439 review: `@@name` was kept as `@name` and
 * expected as `name`; `@ @ @x` was `@x`, then `x`).
 */
export function handleText(v: string | undefined | null): string {
  let t = String(v ?? '').replace(/^[@\s]+/, '');
  const link = HANDLE_LINK.exec(t);
  if (link) t = t.slice(link[0].length).split(/[/?#]/, 1)[0]!;
  return t.replace(/^[@\s]+/, '').trim();
}

/** A Telegram handle or numeric id, in one comparable shape: lower-case, no @, no t.me/ link before it. */
export function normalizeHandle(v: string | undefined | null): string | undefined {
  const t = handleText(v).toLowerCase();
  return t || undefined;
}

/**
 * What a window or an invite expects when the handle it was given names
 * nobody: a bare `t.me/` an older release kept as typed. Unmatchable by
 * construction: what anyone's name or id is compared as (normalizeHandle)
 * never starts with an @, and this does; read again (expectedHandle) it is
 * itself. Two of them, not one: v2.192.0 strips one @ before it compares, so
 * after a downgrade this is the name `@`, which matches nobody there either,
 * where a lone `@` would be none there, and anyone (HB-1439 review).
 */
export const NAMES_NOBODY = '@@';

/**
 * The handle a window or an invite expects, as it is kept and as it is read
 * back: none when none was given; its name (normalizeHandle) when it names
 * someone; NAMES_NOBODY when one was given that names nobody. Never none for
 * one given: that let in whoever wrote first (HB-1439 review).
 */
export function expectedHandle(v: string | undefined | null): string | undefined {
  if (!String(v ?? '').trim()) return undefined;
  return normalizeHandle(v) ?? NAMES_NOBODY;
}

/** The seat a window is for: one per person and channel, so two claims on one agent do not share a row. */
export function pairingSeat(kind: string | undefined, openedFor: string | undefined): string {
  return `${kind ?? 'telegram'}:${openedFor ?? 'owner'}`;
}

export const MEMBER_ACCESS_SCHEMA = `
      CREATE TABLE IF NOT EXISTS member_identities (
        agent_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        channel_user_id TEXT NOT NULL,
        bound_at TEXT NOT NULL,
        PRIMARY KEY (agent_id, user_id, kind)
      );
      CREATE TABLE IF NOT EXISTS member_access_intents (
        id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, kind TEXT NOT NULL, bot_account TEXT NOT NULL,
        sender_id TEXT NOT NULL, user_id TEXT NOT NULL, seat_id TEXT NOT NULL, generation INTEGER NOT NULL,
        source_user_id TEXT, phase TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS member_access_agent ON member_access_intents(agent_id);
      CREATE INDEX IF NOT EXISTS member_access_user ON member_access_intents(user_id, kind);
      CREATE INDEX IF NOT EXISTS member_access_source ON member_access_intents(source_user_id, kind);
      CREATE TABLE IF NOT EXISTS member_unlink_epochs (
        user_id TEXT NOT NULL, kind TEXT NOT NULL, epoch INTEGER NOT NULL, PRIMARY KEY(user_id, kind)
      );
`;

export class MemberAccessPendingError extends Error {
  constructor() { super("A member's access is still being settled. Try linking again."); }
}

export interface SeatToken { seat_id: string; generation: number }
export interface AccessIntent extends SeatToken {
  id: string; agent_id: string; kind: ChannelKind; bot_account: string; sender_id: string;
  user_id: string; source_user_id: string | null; phase: 'apply' | 'scrub';
}

/** Invitations, member admission and roster queries on the install's shared connection. */
export class MemberStore {
  constructor(private readonly db: Database.Database) {}

  seatToken(agentId: string, userId: string): SeatToken | undefined {
    return this.db.prepare(`SELECT id AS seat_id, admission_generation AS generation FROM memberships
      WHERE agent_id = ? AND user_id = ?`).get(agentId, userId) as SeatToken | undefined;
  }

  discordHolders(agentId: string, named?: string) {
    return this.db.prepare(`SELECT i.channel_user_id AS sender, i.user_id AS user, COALESCE(i.source_user_id, i.user_id) AS source,
      COALESCE(e.epoch, 0) AS epoch, COALESCE(s.epoch, 0) AS sourceEpoch FROM member_identities i
      JOIN memberships m USING(agent_id, user_id) LEFT JOIN member_unlink_epochs e ON e.user_id = i.user_id AND e.kind = i.kind
      LEFT JOIN member_unlink_epochs s ON s.user_id = COALESCE(i.source_user_id, i.user_id) AND s.kind = i.kind
      WHERE i.agent_id = ? AND i.kind = 'discord' AND m.status = 'active' AND (? IS NULL OR i.user_id = ?)`)
      .all(agentId, named ?? null, named ?? null) as { sender: string; user: string; source: string; epoch: number; sourceEpoch: number }[];
  }

  /** Attribution across agents fences an unlink. Only the active local holder can receive a binding. */
  discordAttributions(sender?: string) {
    return this.db.prepare(`WITH targets(sender, user, source) AS (
      SELECT channel_user_id, user_id, source_user_id FROM member_identities WHERE kind = 'discord'
      UNION SELECT sender_id, user_id, source_user_id FROM member_access_intents WHERE kind = 'discord' AND phase = 'scrub'
    ), people AS (SELECT sender, user FROM targets UNION SELECT sender, source FROM targets WHERE source IS NOT NULL)
    SELECT sender, user, COALESCE(epoch, 0) AS epoch FROM people
    LEFT JOIN member_unlink_epochs ON user_id = user AND kind = 'discord' WHERE @sender IS NULL OR sender = @sender`)
      .all({ sender: sender ?? null }) as { sender: string; user: string; epoch: number }[];
  }

  suppliesDiscord(owner: string, source: string, sender: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM member_identities i JOIN memberships m USING(agent_id, user_id)
      JOIN agents a ON a.id = i.agent_id WHERE a.owner_id = ? AND i.user_id = ? AND i.channel_user_id = ?
      AND i.kind = 'discord' AND m.status = 'active' AND i.source_user_id IS NULL LIMIT 1`).get(owner, source, sender);
  }

  discordEpoch(userId: string): number {
    const row = this.db.prepare("SELECT epoch FROM member_unlink_epochs WHERE kind = 'discord' AND user_id = ?").get(userId) as { epoch: number } | undefined;
    return row?.epoch ?? 0;
  }

  epochOpen(userId: string, epoch: number): boolean {
    return epoch % 2 === 0 && this.discordEpoch(userId) === epoch;
  }

  reserveAccess(purpose: 'join' | 'grant' | 'unlink', target: Omit<AccessIntent, 'id' | 'phase'>): AccessIntent {
    const intent: AccessIntent = { ...target, id: purpose + '/' + randomUUID(), phase: purpose === 'unlink' ? 'scrub' : 'apply' };
    this.saveAccess(intent);
    return intent;
  }

  private saveAccess(intent: AccessIntent): void {
    this.db.prepare(`INSERT INTO member_access_intents
      (id, agent_id, kind, bot_account, sender_id, user_id, seat_id, generation, source_user_id, phase, created_at)
      VALUES (@id, @agent_id, @kind, @bot_account, @sender_id, @user_id, @seat_id, @generation, @source_user_id, @phase, @at)`)
      .run({ ...intent, at: new Date().toISOString() });
  }

  accessIntents(agentId: string): AccessIntent[] {
    return this.db.prepare('SELECT * FROM member_access_intents WHERE agent_id = ?').all(agentId) as AccessIntent[];
  }

  agentsSettling(): string[] {
    return this.db.prepare('SELECT DISTINCT agent_id FROM member_access_intents').pluck().all() as string[];
  }

  applying(id: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM member_access_intents WHERE id = ? AND phase = 'apply'").get(id);
  }

  oweScrub(id: string, dispatched?: AccessIntent): void {
    const changed = this.db.prepare("UPDATE member_access_intents SET phase = 'scrub' WHERE id = ?").run(id).changes;
    if (!changed && dispatched) this.saveAccess({ ...dispatched, phase: 'scrub' });
  }

  scrubbingTarget(agent: string, kind: ChannelKind, sender: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM member_access_intents WHERE agent_id = ? AND kind = ?
      AND sender_id = ? AND phase = 'scrub' LIMIT 1`).get(agent, kind, sender);
  }

  /** Retire only the claim window tagged by this exact grant, including on restart. */
  retireClaim(row: AccessIntent): void {
    for (const kind of ['pending-joins', 'first-contact']) {
      const raw = this.db.prepare('SELECT value FROM agent_holds WHERE agent_id = ? AND kind = ?').pluck().get(row.agent_id, kind);
      if (typeof raw !== 'string') continue;
      let watches: { intentId?: string; generation?: string }[];
      try { watches = JSON.parse(raw); } catch { continue; }
      if (!Array.isArray(watches)) continue;
      const mine = watches.find(w => w?.intentId === row.id);
      if (!mine) continue;
      this.db.prepare('DELETE FROM pairing_windows WHERE agent_id = ? AND seat = ? AND generation = ?')
        .run(row.agent_id, pairingSeat(row.kind, row.user_id), mine.generation ?? '');
      const rest = watches.filter(w => w !== mine);
      if (rest.length) this.db.prepare('UPDATE agent_holds SET value = ? WHERE agent_id = ? AND kind = ?')
        .run(JSON.stringify(rest), row.agent_id, kind);
      else this.db.prepare('DELETE FROM agent_holds WHERE agent_id = ? AND kind = ?').run(row.agent_id, kind);
    }
  }

  forgetAccess(id: string): void {
    this.db.prepare('DELETE FROM member_access_intents WHERE id = ?').run(id);
  }

  undoJoin(row: AccessIntent): void {
    if (!row.id.startsWith('join/')) return;
    this.db.prepare(`UPDATE memberships SET status = 'revoked' WHERE id = @seat_id AND admission_generation = @generation
      AND user_id = @user_id AND agent_id = @agent_id AND status = 'active' AND role = 'user' AND web_chat = 0
      AND channel_user_id IS NULL AND NOT EXISTS (SELECT 1 FROM member_identities WHERE agent_id = @agent_id AND user_id = @user_id)`).run(row);
  }

  pendingUnlinks(): string[] {
    return this.db.prepare("SELECT user_id FROM member_unlink_epochs WHERE kind = 'discord' AND epoch % 2 = 1").pluck().all() as string[];
  }

  discordWork(userId: string): AccessIntent[] {
    return this.db.prepare(`SELECT * FROM member_access_intents WHERE kind = 'discord'
      AND (user_id = ? OR source_user_id = ?)`).all(userId, userId) as AccessIntent[];
  }

  private scheduleUnbinds(userId: string, botAccount: string): void {
    this.db.prepare(`UPDATE member_access_intents SET phase = 'scrub' WHERE kind = 'discord' AND (user_id = ? OR source_user_id = ?)`).run(userId, userId);
    const rows = this.db.prepare(`SELECT i.agent_id, i.user_id, i.source_user_id, i.kind, i.channel_user_id AS sender_id,
      COALESCE(m.id, '') AS seat_id, COALESCE(m.admission_generation, -1) AS generation FROM member_identities i
      LEFT JOIN memberships m USING(agent_id, user_id) WHERE i.kind = 'discord' AND (i.user_id = ? OR i.source_user_id = ?)
      AND NOT EXISTS (SELECT 1 FROM member_access_intents p WHERE p.id LIKE 'unlink/%' AND p.agent_id = i.agent_id
        AND p.user_id = i.user_id AND p.sender_id = i.channel_user_id AND p.seat_id = COALESCE(m.id, '')
        AND p.generation = COALESCE(m.admission_generation, -1))`).all(userId, userId) as Omit<AccessIntent, 'id' | 'phase' | 'bot_account'>[];
    for (const row of rows) this.reserveAccess('unlink', { ...row, bot_account: botAccount });
  }

  beginUnlink(userId: string, botAccount: string): number {
    return this.db.transaction(() => {
      const epoch = this.discordEpoch(userId);
      if (epoch % 2 === 0) this.db.prepare(`INSERT INTO member_unlink_epochs VALUES (?, 'discord', ?)
        ON CONFLICT(user_id, kind) DO UPDATE SET epoch = excluded.epoch`).run(userId, epoch + 1);
      this.scheduleUnbinds(userId, botAccount);
      return this.discordEpoch(userId);
    }).immediate();
  }

  finishUnlink(userId: string, epoch: number, botAccount: string): boolean {
    return this.db.transaction(() => {
      if (this.discordEpoch(userId) !== epoch) return true;
      this.scheduleUnbinds(userId, botAccount);
      if (this.discordWork(userId).length) return false;
      this.db.prepare("UPDATE member_unlink_epochs SET epoch = epoch + 1 WHERE user_id = ? AND kind = 'discord' AND epoch = ? AND epoch % 2 = 1").run(userId, epoch);
      return true;
    }).immediate();
  }

  insertInvite(i: {
    id: string;
    agentId: string;
    code: string;
    role: string;
    createdBy: string;
    createdAt: string;
    expiresAt: string;
    expectHandle?: string;
    webChat?: boolean;
  }): void {
    this.db
      .prepare(
        `INSERT INTO invites (id, agent_id, code, role, created_by, created_at, expires_at, expect_handle, expect_app, web_chat)
         VALUES (@id, @agentId, @code, @role, @createdBy, @createdAt, @expiresAt, @expectHandle, @expectApp, @webChat)`,
      )
      .run({ ...i, expectApp: i.expectHandle ? 'telegram' : null, expectHandle: expectedHandle(i.expectHandle) ?? null, webChat: i.webChat ? 1 : 0 });
  }

  getInviteByCode(code: string):
    | {
        id: string;
        agentId: string;
        code: string;
        role: string;
        expiresAt: string;
        redeemedAt?: string;
        expectHandle?: string;
        expectApp?: ChannelKind;
        webChat: boolean;
      }
    | undefined {
    const r = this.db.prepare(`SELECT * FROM invites WHERE code = ?`).get(code) as any;
    if (!r) return undefined;
    return {
      id: r.id,
      agentId: r.agent_id,
      code: r.code,
      role: r.role,
      expiresAt: r.expires_at,
      // Read as it is matched: one kept by an older release as typed (a link) is its name, or names nobody.
      expectHandle: expectedHandle(r.expect_handle),
      expectApp: r.expect_handle ? (r.expect_app ?? 'telegram') : undefined,
      redeemedAt: r.redeemed_at ?? undefined,
      webChat: r.web_chat === 1,
    };
  }

  /**
   * Atomically claims a single-use invite. Returns false if already used.
   * `at`: the redemption's time, which the seat's joined_at shares
   * (redeemInvite; inviteJoinFor reads them together).
   */
  markInviteRedeemed(code: string, redeemedBy: string, at = new Date().toISOString()): boolean {
    const res = this.db
      .prepare(
        `UPDATE invites SET redeemed_at = ?, redeemed_by = ?
         WHERE code = ? AND redeemed_at IS NULL`,
      )
      .run(at, redeemedBy, code);
    return res.changes === 1;
  }

  /** The ids of the invites to this agent that this person joined by (its knock windows are `knock:<id>`). */
  inviteIdsRedeemedBy(agentId: string, userId: string): string[] {
    return (this.db.prepare(`SELECT id FROM invites WHERE agent_id = ? AND redeemed_by = ?`).all(agentId, userId) as Array<{ id: string }>).map((r) => r.id);
  }

  redeemedFor(inviteId: string, agentId: string, userId: string, kind: ChannelKind): boolean {
    return !!this.db.prepare(`SELECT 1 FROM invites WHERE id = ? AND agent_id = ? AND redeemed_by = ? AND redeemed_via = ?`)
      .get(inviteId, agentId, userId, kind);
  }

  /** Which app a redeemed invite was used for (set by /v1/join). */
  setInviteRedeemedVia(code: string, kind: string): void {
    this.db.prepare(`UPDATE invites SET redeemed_via = ? WHERE code = ?`).run(kind, code.trim().toUpperCase());
  }

  /** The invite this person joined by: the @handle it named and the app they
   *  chose, when known — what "Let them in again" may reopen (2026-09-30).
   *  A web-chat invite is no way into a chat app: one that added web chat to
   *  their seat later hid the app invite they came in by (HB-1136). And only
   *  one of the seat as it is now, redeemed on or after its joined_at (a
   *  redemption writes both at once): one from before a removal reopened
   *  that app for whoever wrote first (HB-1136 review). Before that, a
   *  redemption wrote its time a moment before the seat's, so a few seconds
   *  earlier still count; a seat with no joined_at, or none that reads as a
   *  time, is read as before. */
  inviteJoinFor(agentId: string, userId: string): { handle?: string; via?: string; byAppInvite?: true } {
    const r = this.db
      .prepare(
        `SELECT i.expect_handle AS handle, i.expect_app AS app, i.redeemed_via AS via FROM invites i
           LEFT JOIN memberships m ON m.agent_id = i.agent_id AND m.user_id = i.redeemed_by
          WHERE i.agent_id = ? AND i.redeemed_by = ? AND i.web_chat = 0
            AND (m.joined_at IS NULL OR julianday(m.joined_at) IS NULL
                 OR julianday(i.redeemed_at) >= julianday(m.joined_at) - 5.0 / 86400)
          ORDER BY i.redeemed_at DESC LIMIT 1`,
      )
      .get(agentId, userId) as { handle: string | null; app: string | null; via: string | null } | undefined;
    // `byAppInvite`: there is one, even when it names neither (joined before either was recorded).
    if (!r) return {};
    const expectedApp = r.handle ? r.app ?? 'telegram' : undefined;
    const via = r.via ?? expectedApp;
    const handle = expectedApp && via !== expectedApp ? NAMES_NOBODY : expectedHandle(r.handle);
    return { handle, via, byAppInvite: true };
  }

  /**
   * People this owner has already admitted somewhere, with a Telegram id on
   * file — the ones who can be added to another agent outright, with no
   * invite link and no pairing. The owner is excluded (they are every agent's
   * owner already), as is anyone already on the target agent.
   */
  knownPeopleFor(ownerId: string, exceptAgentId?: string): Array<{ userId: string; name: string; channelUserId?: string; discordSource?: string; identities: Partial<Record<ChannelKind, string>> }> {
    // Everyone admitted to one of this owner's agents with an identity on any
    // channel: Telegram on the seat, Slack/Discord beside it. One row per
    // person, the newest id per channel.
    const rows = this.db
      .prepare(
        `SELECT m.user_id, m.channel_user_id, MAX(m.display_name) AS name
           FROM memberships m JOIN agents a ON a.id = m.agent_id
          WHERE a.owner_id = ? AND m.status = 'active' AND m.user_id != ? AND m.role != 'owner'
          GROUP BY m.user_id, m.channel_user_id`,
      )
      .all(ownerId, ownerId) as Array<{ user_id: string; channel_user_id: string | null; name: string | null }>;
    const ids = this.db
      .prepare(
        `SELECT i.user_id, i.source_user_id, i.kind, i.channel_user_id FROM member_identities i JOIN agents a ON a.id = i.agent_id
           JOIN memberships m ON m.agent_id = i.agent_id AND m.user_id = i.user_id AND m.status = 'active'
          WHERE a.owner_id = ? AND i.user_id != ? ORDER BY i.bound_at ASC`,
      )
      .all(ownerId, ownerId) as Array<{ user_id: string; source_user_id: string | null; kind: ChannelKind; channel_user_id: string }>;
    const already = new Set(
      exceptAgentId
        ? (this.db
            .prepare(`SELECT user_id FROM memberships WHERE agent_id = ? AND status = 'active'`)
            .all(exceptAgentId) as Array<{ user_id: string }>).map((r) => r.user_id)
        : [],
    );
    const people = new Map<string, { userId: string; name: string; channelUserId?: string; discordSource?: string; identities: Partial<Record<ChannelKind, string>> }>();
    for (const r of rows) {
      const p = people.get(r.user_id) ?? { userId: r.user_id, name: r.name || 'Member', identities: {} };
      if (r.channel_user_id) { p.channelUserId = r.channel_user_id; p.identities.telegram = r.channel_user_id; }
      if (r.name && p.name === 'Member') p.name = r.name;
      people.set(r.user_id, p);
    }
    for (const i of ids) {
      const p = people.get(i.user_id);
      if (p) {
        p.identities[i.kind] = i.channel_user_id;
        if (i.kind === 'discord') p.discordSource = i.source_user_id ?? i.user_id;
      }
    }
    // One PERSON, not one row per agent: before account links every approval
    // minted its own member id, so the same Telegram id sat under three ids
    // and the list showed the same person once per agent (2026-09-27). Two
    // people who share an identity on any channel are one; the one with a
    // real name keeps it, the identities are the union, the other ids ride
    // along so "already on this agent" still sees them. One on two channels
    // joins the two people met before on one each: they are all one, not
    // only the first of them (HB-1137).
    type Person = { userId: string; name: string; channelUserId?: string; discordSource?: string; identities: Partial<Record<ChannelKind, string>>; ids: string[] };
    const byIdentity = new Map<string, Person>();
    const merged: Person[] = [];
    const absorb = (home: Person, p: Person) => {
      home.ids.push(...p.ids);
      if (home.name === 'Member' && p.name !== 'Member') { home.name = p.name; home.userId = p.userId; }
      if (!home.identities.discord && p.identities.discord) home.discordSource = p.discordSource;
      for (const [k, v] of Object.entries(p.identities)) home.identities[k as ChannelKind] ??= v;
      home.channelUserId ??= p.channelUserId;
    };
    for (const p of people.values()) {
      if (!Object.keys(p.identities).length) continue;
      const keys = Object.entries(p.identities).map(([k, v]) => `${k}:${v}`);
      const homes = [...new Set(keys.map((k) => byIdentity.get(k)).filter((h): h is Person => !!h))];
      let home = homes[0];
      if (!home) { home = { ...p, ids: [p.userId] }; merged.push(home); }
      else {
        for (const other of homes.slice(1)) {
          absorb(home, other);
          merged.splice(merged.indexOf(other), 1);
          for (const [k, h] of byIdentity) if (h === other) byIdentity.set(k, home);
        }
        absorb(home, { ...p, ids: [p.userId] });
      }
      for (const k of keys) byIdentity.set(k, home);
    }
    // Already on the target agent under ANY of their ids or their Telegram id.
    const alreadyTg = new Set(
      exceptAgentId
        ? (this.db.prepare(`SELECT channel_user_id FROM memberships WHERE agent_id = ? AND status = 'active' AND channel_user_id IS NOT NULL`).all(exceptAgentId) as Array<{ channel_user_id: string }>).map((r) => r.channel_user_id)
        : [],
    );
    return merged
      .filter((p) => !p.ids.some((id) => already.has(id)) && !(p.identities.telegram && alreadyTg.has(p.identities.telegram)))
      .map(({ ids: _ids, discordSource, ...p }) => ({ ...p, ...(discordSource && discordSource !== p.userId ? { discordSource } : {}) }));
  }

  /** Turn web chat on or off for an active member. False when there is no such member. */
  setMembershipWebChat(agentId: string, userId: string, on: boolean): boolean {
    const res = this.db
      .prepare(`UPDATE memberships SET web_chat = ? WHERE agent_id = ? AND user_id = ? AND status = 'active'`)
      .run(on ? 1 : 0, agentId, userId);
    return res.changes === 1;
  }

  revokeMembership(agentId: string, userId: string): void {
    this.db
      .prepare(`UPDATE memberships SET status = 'revoked' WHERE agent_id = ? AND user_id = ?`)
      .run(agentId, userId);
  }

  /**
   * Re-admit a previously revoked member (a fresh invite they redeem again).
   * Clears the old bound telegram id so they claim first contact anew — the
   * person behind the account may have changed, and pairing re-binds it.
   */
  reactivateMembership(agentId: string, userId: string, displayName: string, webChat = false, at = new Date().toISOString()): void {
    // web_chat is set from THIS invite: a web-chat right given before the
    // removal does not come back with a plain chat-app invite (2026-09-29).
    // Every re-admission path grants a user seat. A previous admin/owner role
    // was revoked with that seat and must not return through a fresh invite.
    this.db
      .prepare(
        `UPDATE memberships
           SET status = 'active', role = 'user', display_name = ?, channel_user_id = NULL,
               joined_at = ?, web_chat = ?, admission_generation = admission_generation + 1
         WHERE agent_id = ? AND user_id = ?`,
      )
      .run(displayName, at, webChat ? 1 : 0, agentId, userId);
    this.clearMemberIdentities(agentId, userId);
  }

  /** Forget a member's Slack/Discord identities (re-admission, removal). */
  clearMemberIdentities(agentId: string, userId: string): void {
    this.db.prepare(`DELETE FROM member_identities WHERE agent_id = ? AND user_id = ?`).run(agentId, userId);
  }

  /**
   * Open the door on this agent until `until` — a claim window is running for
   * this seat. `excludeIds`: whose knock is never the one it waits for (a
   * join's: who had written to a sleeping agent's bot before it); a window
   * written again without them (the owner's Reopen) has none. Kept with the
   * generation they were written for, and read only while the row's is that
   * one: an older release writes a window again without touching the column,
   * and its Reopen, a window of its own, kept passing them over once this
   * release ran again (HB-1221 review).
   */
  openPairingWindow(
    agentId: string,
    until: string,
    openedFor?: string,
    opts?: { expect?: string; kind?: string; generation?: string; excludeIds?: readonly string[] },
  ): string {
    const generation = opts?.generation ?? randomUUID();
    this.db
      .prepare(
        `INSERT INTO pairing_windows (agent_id, seat, until, opened_for, expect, generation, exclude_ids)
         VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(agent_id, seat) DO UPDATE SET until = excluded.until,
             opened_for = excluded.opened_for, expect = excluded.expect, generation = excluded.generation, exclude_ids = excluded.exclude_ids`,
      )
      .run(agentId, pairingSeat(opts?.kind, openedFor), until, openedFor ?? null, expectedHandle(opts?.expect) ?? null, generation,
        opts?.excludeIds?.length ? JSON.stringify({ generation, ids: opts.excludeIds }) : null);
    return generation;
  }

  /**
   * Move a window's deadline, only while the seat's window is still this
   * generation's: true when it was. One closed meanwhile (its person let in by
   * hand) or taken over by a later watcher (a Reopen, another process's) is
   * left as it is, never brought back: the renewal was an upsert of the
   * watcher's own generation, decided on a read before it (HB-1708).
   */
  renewPairingWindow(agentId: string, seat: string, generation: string, until: string): boolean {
    return this.db
      .prepare(`UPDATE pairing_windows SET until = ? WHERE agent_id = ? AND seat = ? AND generation = ?`)
      .run(until, agentId, seat, generation).changes === 1;
  }

  /**
   * After a link: on every agent this owner has, bind their (unbound) owner
   * seat to the linked Telegram id and absorb any duplicate MEMBER row that
   * carries the same id — the "same person listed twice" a fresh account's
   * first approval used to mint. Returns how many duplicates were absorbed.
   */
  absorbOwnerTelegram(ownerId: string, channelUserId: string, ownIntent = ''): number {
    // This link also changes owner seats on other agents, outside their config turns.
    if (this.db.prepare(`SELECT 1 FROM member_access_intents i JOIN agents a ON i.agent_id = a.id
      WHERE i.kind = 'telegram' AND i.sender_id = ? AND i.id != ? AND a.owner_id = ? LIMIT 1`)
      .get(channelUserId, ownIntent, ownerId)) throw new MemberAccessPendingError();

    this.db
      .prepare(
        `UPDATE memberships SET channel_user_id = ?
         WHERE user_id = ? AND role = 'owner' AND channel_user_id IS NULL
           AND agent_id IN (SELECT id FROM agents WHERE owner_id = ? AND state != 'DELETED')`,
      )
      .run(channelUserId, ownerId, ownerId);
    return this.db
      .prepare(
        `DELETE FROM memberships
         WHERE channel_user_id = ? AND role != 'owner' AND user_id != ?
           AND agent_id IN (SELECT id FROM agents WHERE owner_id = ? AND state != 'DELETED')`,
      )
      .run(channelUserId, ownerId, ownerId).changes;
  }

  /** Would bindMemberIdentity succeed? Asked before anything is approved, so a refusal changes nothing. */
  canBindMemberIdentity(agentId: string, userId: string, kind: Exclude<ChannelKind, 'telegram'>, channelUserId: string): boolean {
    const holder = this.getMemberByIdentity(agentId, kind, channelUserId);
    if (holder && holder.userId !== userId) return false;
    if (!this.db.prepare(`SELECT 1 FROM memberships WHERE agent_id = ? AND user_id = ? AND status = 'active'`).get(agentId, userId)) return false;
    const mine = this.db
      .prepare(`SELECT channel_user_id FROM member_identities WHERE agent_id = ? AND user_id = ? AND kind = ?`)
      .get(agentId, userId, kind) as { channel_user_id: string } | undefined;
    return !mine || mine.channel_user_id === channelUserId;
  }

  /** Is this Telegram id somebody OTHER than this owner's: a member on another owner's agent, or another account's link? */
  telegramBoundOutside(channelUserId: string, ownerId: string): boolean {
    // A seat on someone else's agent held by THIS account (they joined it
    // signed in) is still them, not somebody else (night review, 2026-09-27).
    if (this.db.prepare(`SELECT 1 FROM memberships m JOIN agents a ON a.id = m.agent_id WHERE m.channel_user_id = ? AND a.owner_id != ? AND m.user_id != ? LIMIT 1`).get(channelUserId, ownerId, ownerId)) return true;
    return !!this.db.prepare(`SELECT 1 FROM accounts WHERE telegram_user_id = ? AND owner_id != ? LIMIT 1`).get(channelUserId, ownerId);
  }

  /**
   * Is this channel id already somebody on this machine — any agent's member
   * seat (Telegram) or bound identity (Slack/Discord), any owner? The owner
   * claim refuses such an id: a known person's knock is never "the owner's
   * first message".
   */
  channelUserBoundAnywhere(kind: ChannelKind, channelUserId: string): boolean {
    if (kind === 'telegram') {
      if (this.db.prepare(`SELECT 1 FROM memberships WHERE channel_user_id = ? LIMIT 1`).get(channelUserId)) return true;
      return !!this.db.prepare(`SELECT 1 FROM accounts WHERE telegram_user_id = ? LIMIT 1`).get(channelUserId);
    }
    return !!this.db.prepare(`SELECT 1 FROM member_identities WHERE kind = ? AND channel_user_id = ? LIMIT 1`).get(kind, channelUserId);
  }

  /** The agents this user's Slack/Discord identity is bound on. */
  agentsWithIdentity(userId: string, kind: Exclude<ChannelKind, 'telegram'>): string[] {
    return (this.db.prepare(`SELECT agent_id FROM member_identities WHERE user_id = ? AND kind = ?`).all(userId, kind) as Array<{ agent_id: string }>).map((r) => r.agent_id);
  }

  /** Forget a user's identity on one channel on ONE agent (the account-level unlink, once that agent's allowlists are scrubbed). */
  unbindMemberIdentity(agentId: string, userId: string, kind: Exclude<ChannelKind, 'telegram'>): number {
    return this.db.transaction(() => {
      const row = this.db.prepare(`DELETE FROM member_identities WHERE agent_id = ? AND user_id = ? AND kind = ?
        RETURNING channel_user_id`).get(agentId, userId, kind) as { channel_user_id: string } | undefined;
      if (!row) return 0;
      if (kind === 'discord') this.db.prepare(`DELETE FROM adoption_recovery WHERE owner_id = ? AND kind = 'discord' AND destination = ?
        AND NOT EXISTS (SELECT 1 FROM member_identities i WHERE i.user_id = adoption_recovery.owner_id
          AND i.kind = 'discord' AND i.channel_user_id = adoption_recovery.destination)`).run(userId, row.channel_user_id);
      return 1;
    })();
  }

  /** The active member bound to this Slack or Discord identity, if any. */
  getMemberByIdentity(agentId: string, kind: ChannelKind, channelUserId: string): { userId: string; role: string } | undefined {
    const r = this.db
      .prepare(
        `SELECT m.user_id, m.role FROM member_identities i
           JOIN memberships m ON m.agent_id = i.agent_id AND m.user_id = i.user_id AND m.status = 'active'
         WHERE i.agent_id = ? AND i.kind = ? AND i.channel_user_id = ?`,
      )
      .get(agentId, kind, channelUserId) as { user_id: string; role: string } | undefined;
    return r ? { userId: r.user_id, role: r.role } : undefined;
  }
}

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

/** Invitations, member admission and roster queries on the install's shared connection. */
export class MemberStore {
  constructor(private readonly db: Database.Database) {}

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
  knownPeopleFor(ownerId: string, exceptAgentId?: string): Array<{ userId: string; name: string; channelUserId?: string; identities: Partial<Record<ChannelKind, string>> }> {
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
        `SELECT i.user_id, i.kind, i.channel_user_id FROM member_identities i JOIN agents a ON a.id = i.agent_id
           JOIN memberships m ON m.agent_id = i.agent_id AND m.user_id = i.user_id AND m.status = 'active'
          WHERE a.owner_id = ? AND i.user_id != ? ORDER BY i.bound_at ASC`,
      )
      .all(ownerId, ownerId) as Array<{ user_id: string; kind: ChannelKind; channel_user_id: string }>;
    const already = new Set(
      exceptAgentId
        ? (this.db
            .prepare(`SELECT user_id FROM memberships WHERE agent_id = ? AND status = 'active'`)
            .all(exceptAgentId) as Array<{ user_id: string }>).map((r) => r.user_id)
        : [],
    );
    const people = new Map<string, { userId: string; name: string; channelUserId?: string; identities: Partial<Record<ChannelKind, string>> }>();
    for (const r of rows) {
      const p = people.get(r.user_id) ?? { userId: r.user_id, name: r.name || 'Member', identities: {} };
      if (r.channel_user_id) { p.channelUserId = r.channel_user_id; p.identities.telegram = r.channel_user_id; }
      if (r.name && p.name === 'Member') p.name = r.name;
      people.set(r.user_id, p);
    }
    for (const i of ids) {
      const p = people.get(i.user_id);
      if (p) p.identities[i.kind] = i.channel_user_id;
    }
    // One PERSON, not one row per agent: before account links every approval
    // minted its own member id, so the same Telegram id sat under three ids
    // and the list showed the same person once per agent (2026-09-27). Two
    // people who share an identity on any channel are one; the one with a
    // real name keeps it, the identities are the union, the other ids ride
    // along so "already on this agent" still sees them. One on two channels
    // joins the two people met before on one each: they are all one, not
    // only the first of them (HB-1137).
    type Person = { userId: string; name: string; channelUserId?: string; identities: Partial<Record<ChannelKind, string>>; ids: string[] };
    const byIdentity = new Map<string, Person>();
    const merged: Person[] = [];
    const absorb = (home: Person, p: Person) => {
      home.ids.push(...p.ids);
      if (home.name === 'Member' && p.name !== 'Member') { home.name = p.name; home.userId = p.userId; }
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
      .map(({ ids: _ids, ...p }) => p);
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
               joined_at = ?, web_chat = ?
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
  absorbOwnerTelegram(ownerId: string, channelUserId: string): number {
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

import { randomBytes, randomUUID } from 'node:crypto';
import { NAMES_NOBODY, type MemberStore } from '../../store/memberStore.js';
import type { Store } from '../../store/store.js';
import type { MemberData } from './memberServiceTypes.js';

/**
 * §12.3 invite & join, MVP-shaped for a world without user accounts yet:
 * the invite code IS the invitee's credential. Owner mints a single-use,
 * 48h link; the invitee opens it on their phone, sees the shared-memory
 * disclosure (§12.6), gives a name, and joins as a `user`-role member.
 * Their Telegram identity binds afterwards through the same pairing-claim
 * mechanism the owner used.
 */

const INVITE_TTL_MS = 48 * 60 * 60 * 1000;

// No 0/O/1/I — these codes get read off phone screens.
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

export function generateInviteCode(): string {
  // Rejection sampling instead of `byte % 31`: 256 isn't a multiple of 31, so
  // the modulo mapping biased toward the alphabet's first 8 symbols. Draw
  // fresh bytes and discard the top non-uniform tail so every symbol is
  // equally likely (it matters little for 49 bits of entropy, but it's free).
  const max = 256 - (256 % ALPHABET.length); // 248 — the unbiased range
  let code = '';
  while (code.length < 10) {
    for (const b of randomBytes(16)) {
      if (b >= max) continue;
      code += ALPHABET[b % ALPHABET.length];
      if (code.length === 10) break;
    }
  }
  return code;
}

export function createInvite(
  store: Pick<MemberStore, 'insertInvite'>,
  agentId: string,
  createdBy: string,
  /** Who it is for — a Telegram @handle. The claim window it opens then
   *  admits only that person, instead of whoever knocks first. */
  expectHandle?: string,
  /** An invite to chat on the web: the invitee signs in here and is let in
   *  with web chat on (2026-09-29). */
  opts: { webChat?: boolean } = {},
): { code: string; expiresAt: string } {
  const code = generateInviteCode();
  const expiresAt = new Date(Date.now() + INVITE_TTL_MS).toISOString();
  store.insertInvite({
    id: randomUUID(),
    agentId,
    code,
    role: 'user',
    createdBy,
    createdAt: new Date().toISOString(),
    expiresAt,
    expectHandle: opts.webChat ? undefined : expectHandle,
    webChat: opts.webChat === true,
  });
  return { code, expiresAt };
}

/** An invite an older release made for a bare link, with no name in it (checkInvite). */
export const NAMES_NOBODY_INVITE = 'This invite names nobody: ask its owner for a new one.';

export type InviteCheck =
  | { valid: true; agentId: string; webChat: boolean }
  | { valid: false; reason: 'unknown' | 'expired' | 'used' | 'names-nobody' };

type InviteReader = MemberData<'getInviteByCode', 'getAgent'>;
type InviteRow = NonNullable<ReturnType<MemberStore['getInviteByCode']>>;

function readCheckedInvite(store: InviteReader, code: string): { valid: true; invite: InviteRow } | Extract<InviteCheck, { valid: false }> {
  const invite = store.members.getInviteByCode(code.trim().toUpperCase());
  if (!invite) return { valid: false, reason: 'unknown' };
  if (invite.redeemedAt) return { valid: false, reason: 'used' };
  if (new Date(invite.expiresAt).getTime() < Date.now()) return { valid: false, reason: 'expired' };
  // Made by an older release for a bare link, with no name in it: redeemed, it
  // let nobody in. Left unused, and its owner asked for a new one (HB-1439 review).
  if (!invite.webChat && invite.expectHandle === NAMES_NOBODY) return { valid: false, reason: 'names-nobody' };
  // The agent may have been deleted after the link was minted — joining a
  // tombstone would create a membership against an agent with no bot to talk
  // to and a triumphant "you're in!" page. Treat it as a dead link.
  const agent = store.getAgent(invite.agentId);
  if (!agent || agent.state === 'DELETED' || agent.state === 'DELETING') {
    return { valid: false, reason: 'unknown' };
  }
  return { valid: true, invite };
}

export function checkInvite(store: InviteReader, code: string): InviteCheck {
  const check = readCheckedInvite(store, code);
  return check.valid ? { valid: true, agentId: check.invite.agentId, webChat: check.invite.webChat } : check;
}

function readSeat(store: Pick<Store, 'getMembership'>, invite: InviteRow, accountId: string | undefined) {
  const seat = accountId ? store.getMembership(invite.agentId, accountId) : undefined;
  if (!invite.webChat && seat?.status === 'active') throw new InviteInvalidError('member');
  return seat;
}

/**
 * What redemption refuses on a read, with no writer lock (another connection
 * may hold it): a dead link, or someone already on the agent on a chat app.
 * Throws InviteInvalidError. redeemInvite asks it first, and again under the
 * lock; a caller that wraps redemption in its own write transaction asks it
 * before that, so a refusal never waits for the lock.
 */
export function refuseOnRead(store: InviteReader & Pick<Store, 'getMembership'>, code: string, accountId?: string): void {
  const first = readCheckedInvite(store, code);
  if (!first.valid) throw new InviteInvalidError(first.reason);
  if (!first.invite.webChat) readSeat(store, first.invite, accountId);
}

export interface JoinResult {
  membershipUserId: string;
  agentId: string;
  /** Who the invite named, if anyone — the claim window narrows to them. */
  expectHandle?: string;
  /** The invite was for web chat: the membership has it on. */
  webChat: boolean;
}

/**
 * Redeems the invite and creates the membership. Atomic on the invite row, so
 * two people racing the same link produce exactly one member. If called inside
 * a transaction, the outermost caller must select immediate mode before its first read.
 */
export function redeemInvite(
  store: MemberData<'getInviteByCode' | 'markInviteRedeemed' | 'reactivateMembership' | 'setMembershipWebChat',
    'getAgent' | 'getMembership' | 'insertMembership' | 'transact'>,
  code: string,
  displayName: string,
  /**
   * The invitee's verified account id, when they signed in while joining
   * (the "full invite" of docs/identity.md phase 4). Absent = lightweight
   * membership: chat access only, no login.
   */
  accountId?: string,
): JoinResult {
  // A dead link or an existing chat-app member can be refused while another connection writes.
  refuseOnRead(store, code, accountId);
  // Validate again on the snapshot that will claim the invite and write the seat.
  return store.transact(() => {
    const check = readCheckedInvite(store, code);
    if (!check.valid) throw new InviteInvalidError(check.reason);
    const { invite } = check;

    // Keying the membership on the account id is what lets them log in later
    // and see this agent; otherwise it's an opaque per-invite id.
    const userId = accountId ?? `member-${randomUUID()}`;
    const existing = readSeat(store, invite, accountId);
    // A web-chat invite needs an account: web chat is used signed in here.
    if (invite.webChat && !accountId) throw new InviteInvalidError('signin');
    // Someone already in (on a chat app) who is sent a web-chat invite gets web
    // chat added to the seat they have (2026-09-29).
    const upgrade = invite.webChat && existing?.status === 'active';
    const name = displayName.trim().slice(0, 64) || 'Guest';
    // One time for the redemption and the seat it makes: "Let them in again"
    // reads the invites of the seat as it is now by it (inviteJoinFor).
    const at = new Date().toISOString();
    if (!store.members.markInviteRedeemed(invite.code, userId, at)) {
      throw new InviteInvalidError('used'); // lost the race — rolls back
    }
    if (upgrade) {
      store.members.setMembershipWebChat(invite.agentId, userId, true);
    } else if (existing) {
      // A previously-revoked account member is re-admitted, not blocked forever
      // (insertMembership would also hit UNIQUE(agent_id, user_id)). Reactivate
      // the row and let the caller's claim re-bind their telegram id.
      store.members.reactivateMembership(invite.agentId, userId, name, invite.webChat, at);
    } else {
      store.insertMembership({
        id: randomUUID(),
        agentId: invite.agentId,
        userId,
        role: 'user',
        displayName: name,
        status: 'active',
        joinedAt: at,
        webChat: invite.webChat,
      });
    }
    return { membershipUserId: userId, agentId: invite.agentId, expectHandle: invite.expectHandle, webChat: invite.webChat };
  }, 'immediate');
}

/** Someone already on the agent, joining again as themselves: the invite stays unused (HB-1149 review). */
export const ALREADY_MEMBER = 'You are already on this agent, so this invite was not used.';

export class InviteInvalidError extends Error {
  constructor(readonly reason: 'unknown' | 'expired' | 'used' | 'names-nobody' | 'signin' | 'member') {
    super(`Invite invalid: ${reason}`);
    this.name = 'InviteInvalidError';
  }
  get userMessage(): string {
    switch (this.reason) {
      case 'expired':
        return 'This invite has expired. Ask for a new one.';
      case 'used':
        return 'This invite was already used. Ask for a new one.';
      case 'names-nobody':
        return NAMES_NOBODY_INVITE;
      case 'signin':
        return 'Sign in to this Hatchabot first — chatting on the web is done signed in.';
      case 'member':
        return ALREADY_MEMBER;
      default:
        return "This invite link isn't valid.";
    }
  }
}

import { createInvitations, type Invitations, type InvitationsDeps } from './invitations.js';
import { createRoster, type Roster, type RosterDeps } from './roster.js';

export type { MemberRefusal } from './memberServiceTypes.js';

/**
 * The members, invites and web chat service (HB-0808): who
 * may use someone's agent besides its owner, and how they
 * come to. Two parts:
 *
 *  - `invites` (invitations.ts): a new invite, the half hour a Telegram
 *    invite holds the door for a knock, and joining by one, on the web or on
 *    a chat app;
 *  - `roster` (roster.ts): the members, web chat on or off for one, sharing
 *    for web chat with someone on this Hatchabot, removing one, the people
 *    known from another agent and adding one, and reopening the door for a
 *    member who never wrote.
 *
 * Built once per process (`registerRoutes` in src/api/routes.ts) and handed
 * to the route file on the shared context (`ctx.members`). No state of its
 * own and no timer, so no `stop()`: the door's windows and the claim's
 * watches are claim.ts's (HB-0838). Nothing here knows about HTTP: signing
 * the person in, the guess limits on a code and the reply's words are the
 * route file's (src/api/chat/memberRoutes.ts).
 *
 * The invite code itself (invite.ts, beside this), the admission and
 * revocation on an agent's volume (orchestrator/members/members.ts), the door and
 * the claim of a first message (claim.ts) and who may open a console
 * (consoleAccess.ts) are their own modules; this is what the API built on
 * them.
 */
export interface MembersAndInvites {
  invites: Invitations;
  roster: Roster;
}

export type MembersDeps = InvitationsDeps & RosterDeps;

export function createMembersAndInvites(deps: MembersDeps): MembersAndInvites {
  return { invites: createInvitations(deps), roster: createRoster(deps) };
}

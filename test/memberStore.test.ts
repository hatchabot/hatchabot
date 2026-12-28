import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, expectTypeOf, it, onTestFinished, vi } from 'vitest';
import { checkInvite, createInvite, InviteInvalidError, redeemInvite } from '../src/orchestrator/members/invite.js';
import { testWorld } from './helpers/testWorld.js';
import { IdentityVerifier } from '../src/api/signIn/identity.js';
import type { Agent } from '../src/domain/types.js';
import type { RuntimeProvider } from '../src/providers/provider.js';
import type { SecretStore } from '../src/secrets/secretStore.js';
import type { ConsoleAccess } from '../src/orchestrator/console/consoleAccess.js';
import type { claimFirstContact, closeKnockWindow, doorAsItIs, holdDoorForKnocks, resumeFirstContacts } from '../src/orchestrator/members/claim.js';
import type { createInvitations } from '../src/orchestrator/members/invitations.js';
import type { commandOwnersFor } from '../src/orchestrator/members/commandOwners.js';
import type {
  admitMember, announceToMembers, denyPairing, grantChannelAccess, grantRoomAccess, inChannelConfigTurn,
  removeUnboundChannelAccess, revokedScrubTargets, revokeMember, scrubChannelAllowlist, setDmPolicy, waitingInvitees, writeDmPolicy,
} from '../src/orchestrator/members/members.js';
import type { createMembersAndInvites } from '../src/orchestrator/members/membersAndInvites.js';
import type { createRoster } from '../src/orchestrator/members/roster.js';
import type { MemberStore } from '../src/store/memberStore.js';
import type { Store } from '../src/store/store.js';
import { fresh } from './helpers/oneAgentStore.js';
import { DISCORD_ID } from './support/fixtures.js';

function competingConnections() {
  const dir = mkdtempSync(join(tmpdir(), 'hb-member-store-'));
  const path = join(dir, 'store.sqlite');
  const store = fresh(path);
  const other = new Database(path, { timeout: 0 });
  store.rawDb().pragma('busy_timeout = 0');
  onTestFinished(() => {
    other.close();
    store.rawDb().close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { store, other };
}

it('a failed seat insert leaves the invite usable, including inside a larger transaction', () => {
  const store = fresh();
  onTestFinished(() => { store.rawDb().close(); });
  const { code } = createInvite(store, 'a1', 'owner');
  store.rawDb().exec(`CREATE TEMP TRIGGER fail_seat BEFORE INSERT ON memberships
    BEGIN SELECT RAISE(ABORT, 'seat unavailable'); END`);
  store.transact(() => {
    expect(() => redeemInvite(store, code, 'Guest', 'guest')).toThrow('seat unavailable');
    store.setAgentHold('a1', 'docs-sync', 'owed');
  }, 'immediate');
  expect(store.getInviteByCode(code)?.redeemedAt).toBeUndefined();
  expect(store.getMembership('a1', 'guest')).toBeUndefined();
  expect(store.agentHold('a1', 'docs-sync')).toBe('owed');
  store.rawDb().exec('DROP TRIGGER fail_seat');
  expect(redeemInvite(store, code, 'Guest', 'guest').membershipUserId).toBe('guest');
});

it('only one claim succeeds when a second connection spends the invite just before the write', () => {
  const { store, other } = competingConnections();
  const { code } = createInvite(store, 'a1', 'owner');
  const inviteId = store.getInviteByCode(code)!.id;
  // Another process wins immediately before our write, even if a future
  // implementation adds a separate check which has just seen an unused code.
  const db = store.rawDb();
  const prepare = db.prepare.bind(db);
  const hook = vi.spyOn(db, 'prepare').mockImplementation((sql: string) => {
    const stmt = prepare(sql);
    if (!stmt.readonly) {
      const run = stmt.run.bind(stmt);
      vi.spyOn(stmt, 'run').mockImplementationOnce((...args) => {
        other.prepare("UPDATE invites SET redeemed_at = 'first', redeemed_by = 'first guest' WHERE code = ?").run(code);
        return run(...args);
      });
    }
    return stmt;
  });
  try {
    expect(store.markInviteRedeemed(code, 'second guest')).toBe(false);
  } finally { hook.mockRestore(); }
  expect(store.getInviteByCode(code)?.redeemedAt).toBe('first');
  expect(store.members.inviteIdsRedeemedBy('a1', 'first guest')).toEqual([inviteId]);
  expect(store.members.inviteIdsRedeemedBy('a1', 'second guest')).toEqual([]);
});

it('rolling back a successful redemption restores the code and removes the new seat', () => {
  const store = fresh();
  onTestFinished(() => { store.rawDb().close(); });
  const { code } = createInvite(store, 'a1', 'owner');
  expect(() => store.transact(() => {
    redeemInvite(store, code, 'Guest', 'guest');
    expect(store.getMembership('a1', 'guest')?.status).toBe('active');
    throw new Error('cancel join');
  }, 'immediate')).toThrow('cancel join');
  expect(store.getInviteByCode(code)?.redeemedAt).toBeUndefined();
  expect(store.getMembership('a1', 'guest')).toBeUndefined();
});

it('used and expired invites keep their refusal while another connection holds the writer lock', () => {
  const { store, other } = competingConnections();
  const used = createInvite(store, 'a1', 'owner').code;
  const expired = createInvite(store, 'a1', 'owner').code;
  store.members.markInviteRedeemed(used, 'first guest');
  other.prepare("UPDATE invites SET expires_at = '2000-01-01' WHERE code = ?").run(expired);
  other.transaction(() => {
    expect(() => redeemInvite(store, used, 'Guest')).toThrow('Invite invalid: used');
    expect(() => redeemInvite(store, expired, 'Guest')).toThrow('Invite invalid: expired');
  }).immediate();
});

it('redemption refuses a code that expires between the first read and the write transaction', () => {
  const { store, other } = competingConnections();
  const { code } = createInvite(store, 'a1', 'owner');
  const getAgent = store.getAgent.bind(store);
  vi.spyOn(store, 'getAgent').mockImplementationOnce((id) => {
    const agent = getAgent(id);
    other.prepare("UPDATE invites SET expires_at = '2000-01-01' WHERE code = ?").run(code);
    return agent;
  });
  expect(() => redeemInvite(store, code, 'Guest', 'guest')).toThrow('Invite invalid: expired');
  expect(store.members.getInviteByCode(code)?.redeemedAt).toBeUndefined();
  expect(store.getMembership('a1', 'guest')).toBeUndefined();
});

it('disconnecting peers with no grants succeeds while another connection holds the writer lock', async () => {
  const { store, other } = competingConnections();
  const agent = store.getAgent('a1')!;
  store.insertAgent({ ...agent, id: 'a2', slug: 'a2', name: 'B' });
  const { f, register } = testWorld({ store });
  await register();
  other.exec('BEGIN IMMEDIATE');
  try {
    const response = await f.inject({ method: 'POST', url: '/v1/agent-peers/mesh',
      headers: { 'x-hatchabot-owner': agent.ownerId }, payload: { agentIds: ['a1', 'a2'], connect: false } });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({ agents: 2, changed: 0, grants: 0 });
  } finally {
    other.exec('ROLLBACK');
    await f.close();
  }
});

it('a verified token for an existing member gets the chat-app refusal while another connection holds the writer lock', async () => {
  const { store, other } = competingConnections();
  store.insertMembership({ id: 'seat', agentId: 'a1', userId: 'user-guest', role: 'user', status: 'active' });
  const { code } = createInvite(store, 'a1', 'owner', '@guest');
  const { f, register } = testWorld({ store });
  const verifier = new IdentityVerifier({ projectId: 'fixture' });
  const verify = vi.spyOn(verifier, 'verify').mockResolvedValue({ sub: 'guest', emailVerified: true, expMs: Date.now() + 60_000 });
  await register({ verifier, authMode: 'identity' });
  other.exec('BEGIN IMMEDIATE');
  try {
    const response = await f.inject({ method: 'POST', url: '/v1/join',
      payload: { code, idToken: 'synthetic-identity', name: 'Guest', channel: 'telegram' } });
    expect(verify).toHaveBeenCalledWith('synthetic-identity');
    expect(response.statusCode, response.body).toBe(400);
    expect(response.json()).toEqual({ error: 'You are already on this agent, so this invite was not used.' });
    expect(checkInvite(store, code)).toMatchObject({ valid: true });
  } finally {
    other.exec('ROLLBACK');
    await f.close();
  }
});

it('a chat-app seat activated after the first read is refused before the invite is spent', () => {
  const { store, other } = competingConnections();
  const { code } = createInvite(store, 'a1', 'owner');
  store.insertMembership({ id: 'seat', agentId: 'a1', userId: 'guest', role: 'user', status: 'revoked' });
  const getSeat = store.getMembership.bind(store);
  vi.spyOn(store, 'getMembership').mockImplementationOnce((...args) => {
    const seat = getSeat(...args);
    other.prepare("UPDATE memberships SET status = 'active' WHERE id = 'seat'").run();
    return seat;
  });
  expect(() => redeemInvite(store, code, 'Guest', 'guest')).toThrow('Invite invalid: member');
  expect(checkInvite(store, code)).toMatchObject({ valid: true });
  expect(getSeat('a1', 'guest')?.status).toBe('active');
});

it('an outer transaction holds the writer lock at its first read before a nested redemption', () => {
  const { store, other } = competingConnections();
  const { code } = createInvite(store, 'a1', 'owner');
  store.transact(() => {
    expect(store.members.getInviteByCode(code)?.redeemedAt).toBeUndefined();
    expect(() => other.transaction(() => {}).immediate()).toThrow(/locked/);
    redeemInvite(store, code, 'Guest', 'guest');
  }, 'immediate');
  expect(store.getMembership('a1', 'guest')?.status).toBe('active');
  expect(store.members.inviteIdsRedeemedBy('a1', 'guest')).toEqual([store.members.getInviteByCode(code)!.id]);
});

it('redemption checks the invite, agent and existing seat under the writer lock before a web chat upgrade', () => {
  const { store, other } = competingConnections();
  store.insertMembership({ id: 'seat', agentId: 'a1', userId: 'guest', role: 'user', status: 'active' });
  const { code } = createInvite(store, 'a1', 'owner', undefined, { webChat: true });
  const lockedReads: string[] = [];
  function observe(read: string) {
    if (store.rawDb().inTransaction) {
      expect(() => other.transaction(() => {}).immediate()).toThrow(/locked/);
      lockedReads.push(read);
    }
  }
  const getInvite = store.members.getInviteByCode.bind(store.members);
  vi.spyOn(store.members, 'getInviteByCode').mockImplementation((code) => { observe('invite'); return getInvite(code); });
  const getAgent = store.getAgent.bind(store);
  vi.spyOn(store, 'getAgent').mockImplementation((id) => { observe('agent'); return getAgent(id); });
  const getSeat = store.getMembership.bind(store);
  vi.spyOn(store, 'getMembership').mockImplementation((...args) => { observe('seat'); return getSeat(...args); });
  const claim = store.members.markInviteRedeemed.bind(store.members);
  vi.spyOn(store.members, 'markInviteRedeemed').mockImplementation((...args) => {
    expect(new Set(lockedReads)).toEqual(new Set(['invite', 'agent', 'seat']));
    return claim(...args);
  });
  redeemInvite(store, code, 'Guest', 'guest');
  expect(getSeat('a1', 'guest')?.webChat).toBe(true);
});

it('a competing connection expires the code the moment a transaction of the redemption commits: had validation committed before the claim, the expired code would let nobody in (HB-1708)', () => {
  const { store, other } = competingConnections();
  const { code } = createInvite(store, 'a1', 'owner');
  let claimed = false;
  let expiredBeforeClaim = false;
  const claim = store.members.markInviteRedeemed.bind(store.members);
  vi.spyOn(store.members, 'markInviteRedeemed').mockImplementation((...args) => { claimed = true; return claim(...args); });
  const transact = store.transact.bind(store);
  vi.spyOn(store, 'transact').mockImplementation(((fn: () => unknown, mode?: 'deferred' | 'immediate') => {
    const out = transact(fn, mode);
    // Committed (not a savepoint of an outer one): the other connection writes at once.
    if (!store.rawDb().inTransaction && !claimed) {
      other.prepare("UPDATE invites SET expires_at = '2000-01-01' WHERE code = ?").run(code);
      expiredBeforeClaim = true;
    }
    return out;
  }) as Store['transact']);
  let refused: unknown;
  try { redeemInvite(store, code, 'Guest', 'guest'); } catch (e) { refused = e; }
  if (expiredBeforeClaim) {
    expect(refused).toBeInstanceOf(InviteInvalidError);
    expect(store.getMembership('a1', 'guest')).toBeUndefined();
  }
  // It does not: the checks and the claim commit together, so the expiry lands after the seat.
  expect(expiredBeforeClaim).toBe(false);
  expect(refused).toBeUndefined();
  expect(store.getMembership('a1', 'guest')?.status).toBe('active');
});

it('a failed standalone web-chat upgrade leaves the seat unchanged and the same code usable', () => {
  const store = fresh();
  onTestFinished(() => { store.rawDb().close(); });
  store.insertMembership({ id: 'seat', agentId: 'a1', userId: 'guest', role: 'user', status: 'active' });
  const before = store.getMembership('a1', 'guest');
  const { code } = createInvite(store, 'a1', 'owner', undefined, { webChat: true });
  store.rawDb().exec(`CREATE TEMP TRIGGER fail_upgrade BEFORE UPDATE OF web_chat ON memberships
    BEGIN SELECT RAISE(ABORT, 'seat update unavailable'); END`);
  expect(() => redeemInvite(store, code, 'Guest', 'guest')).toThrow('seat update unavailable');
  expect(store.getMembership('a1', 'guest')).toEqual(before);
  expect(store.members.getInviteByCode(code)?.redeemedAt).toBeUndefined();
  store.rawDb().exec('DROP TRIGGER fail_upgrade');
  redeemInvite(store, code, 'Guest', 'guest');
  expect(store.getMembership('a1', 'guest')).toEqual({ ...before, webChat: true });
  // The retry's redemption is the first account's: anyone else is told it was used, and gets no seat (HB-1708).
  expect(store.members.inviteIdsRedeemedBy('a1', 'guest')).toEqual([store.members.getInviteByCode(code)!.id]);
  expect(() => redeemInvite(store, code, 'Someone else', 'other-account')).toThrow('Invite invalid: used');
  expect(store.getMembership('a1', 'other-account')).toBeUndefined();
  expect(store.members.inviteIdsRedeemedBy('a1', 'other-account')).toEqual([]);
});

it('a revoked seat whose old identity cannot be cleared stays revoked with the code unused, and a retry clears its old Discord identity (HB-1708)', () => {
  const store = fresh();
  onTestFinished(() => { store.rawDb().close(); });
  store.insertMembership({ id: 'seat', agentId: 'a1', userId: 'guest', role: 'user', displayName: 'Guest before', status: 'active' });
  expect(store.bindMemberIdentity('a1', 'guest', 'discord', DISCORD_ID)).toBe(true);
  store.revokeMembership('a1', 'guest');
  const before = store.getMembership('a1', 'guest');
  const { code } = createInvite(store, 'a1', 'owner');
  store.rawDb().exec(`CREATE TEMP TRIGGER fail_cleanup BEFORE DELETE ON member_identities
    BEGIN SELECT RAISE(ABORT, 'identity cleanup unavailable'); END`);
  expect(() => redeemInvite(store, code, 'Guest again', 'guest')).toThrow('identity cleanup unavailable');
  // Nothing of the reactivation is kept: not the seat, not the spent code.
  expect(store.getMembership('a1', 'guest')).toEqual(before);
  expect(store.memberIdentities('a1', 'guest')).toEqual({ discord: DISCORD_ID });
  expect(checkInvite(store, code)).toMatchObject({ valid: true });
  store.rawDb().exec('DROP TRIGGER fail_cleanup');
  redeemInvite(store, code, 'Guest again', 'guest');
  expect(store.getMembership('a1', 'guest')).toMatchObject({ status: 'active', role: 'user', displayName: 'Guest again' });
  // Whoever is behind the account now claims Discord afresh: the old identity is gone.
  expect(store.memberIdentities('a1', 'guest')).toEqual({});
});

// List the full contracts independently so an extra store or callback fails typecheck.
type Shape<T> = { [K in keyof T]: K extends 'store' | 'members' | 'consoleAccess' ? Shape<T[K]> : T[K] };
type Data<M extends keyof MemberStore, S extends keyof Store> = Pick<Store, S> & { members: Pick<MemberStore, M> };
type Log = (event: string, detail: Record<string, unknown>) => void;
type Runtime<S> = { store: S; provider: RuntimeProvider; log?: Log };
type AccessMethods = 'reserveAccess' | 'seatToken' | 'discordEpoch' | 'epochOpen' | 'applying' | 'accessIntents'
  | 'oweScrub' | 'forgetAccess' | 'undoJoin' | 'retireClaim' | 'getMemberByIdentity' | 'unbindMemberIdentity';
type ClaimMethods = AccessMethods | 'redeemedFor' | 'channelUserBoundAnywhere' | 'getMemberByIdentity' | 'openPairingWindow' | 'renewPairingWindow';
type ClaimSupport = 'adoption' | 'activeOperationFor' | 'agentHold' | 'bindMemberIdentity' | 'bindMembershipChannelUser'
  | 'clearAgentHold' | 'closePairingWindow' | 'getActiveMembershipByChannelUser' | 'getAgent' | 'getChannelForAgent'
  | 'getMembership' | 'listAllowedChannelUserIds' | 'listMemberships' | 'memberIdentities' | 'pairingWindows'
  | 'setAgentHold' | 'transact';
type Sleep = (ms: number) => Promise<void>;
type ProviderFor = (hostId: string) => RuntimeProvider;
type LogError = (detail: Record<string, unknown>, msg: string) => void;
type Common = {
  providerFor: ProviderFor;
  trace: (agentId?: string) => Log;
  authMode: () => 'password' | 'accounts' | 'identity' | undefined;
  restDoor: (agent: Agent) => Promise<void>;
  logError: LogError;
};
type Redemption = Data<'getInviteByCode' | 'markInviteRedeemed' | 'reactivateMembership' | 'setMembershipWebChat',
  'getAgent' | 'getMembership' | 'insertMembership' | 'transact'>;
type Invites = Common & {
  store: Redemption & Data<ClaimMethods | 'insertInvite' | 'setInviteRedeemedVia' | 'inviteJoinFor',
    ClaimSupport | 'agentHolds' | 'identityOfUserAnywhere' | 'knownChannelUserId' | 'listAgents'
    | 'listChannelsForAgent' | 'recordEvent' | 'replaceAgentHold'>;
  consoleAccess: Pick<ConsoleAccess, 'ensureReady'>;
  secrets: Pick<SecretStore, 'get'>;
  forgetKnocks: (agentId: string) => void;
  opsPush: { waiting: (ownerId: string, headline: string, detail?: string) => Promise<boolean> };
  wake: (agent: Agent, why: string) => Promise<unknown>;
  sleep?: Sleep;
  telegramFetch: (url: string, init: { signal: AbortSignal }) => Promise<Response>;
  handleLookMs?: number;
};
type Roster = Common & {
  store: Data<ClaimMethods | 'suppliesDiscord' | 'beginUnlink' | 'finishUnlink' | 'discordWork' | 'inviteIdsRedeemedBy' | 'inviteJoinFor' | 'knownPeopleFor'
    | 'reactivateMembership' | 'revokeMembership' | 'setMembershipWebChat' | 'unbindMemberIdentity',
    ClaimSupport | 'emailForOwner' | 'insertMembership' | 'listAgents' | 'listChannelsForAgent' | 'listRelatedAccounts'
    | 'listSignInAccounts' | 'localAccount' | 'machineOwners'>;
  consoleAccess: Pick<ConsoleAccess, 'ensureReady' | 'dropGuests'>;
  localAccountsOn: () => boolean;
};

it('the roster, invitation service and builder take exactly their feature, support and callback dependencies', () => {
  expectTypeOf<Shape<Parameters<typeof createRoster>[0]>>().toEqualTypeOf<Shape<Roster>>();
  expectTypeOf<Shape<Parameters<typeof createInvitations>[0]>>().toEqualTypeOf<Shape<Invites>>();
  expectTypeOf<Shape<Parameters<typeof createMembersAndInvites>[0]>>().toEqualTypeOf<Shape<Invites & Roster>>();
  expectTypeOf<Shape<Parameters<typeof redeemInvite>[0]>>().toEqualTypeOf<Shape<Redemption>>();
  expectTypeOf<Shape<Parameters<typeof checkInvite>[0]>>().toEqualTypeOf<Shape<Data<'getInviteByCode', 'getAgent'>>>();
  expectTypeOf<Parameters<typeof createInvite>[0]>().toEqualTypeOf<Pick<MemberStore, 'insertInvite'>>();
});

it('claim, recovery, admission and revocation receive only their operations and runtime callbacks', () => {
  type Claim = Runtime<Data<ClaimMethods, ClaimSupport>> & { providerFor?: ProviderFor; sleep?: Sleep };
  type Recovery = { store: Data<ClaimMethods, ClaimSupport | 'agentHolds'>; providerFor: ProviderFor;
    trace: (id: string) => Log; logError: LogError; sleep?: Sleep };
  type Admit = Runtime<Data<AccessMethods | 'discordAttributions' | 'discordHolders' | 'absorbOwnerTelegram' | 'canBindMemberIdentity' | 'getMemberByIdentity' | 'telegramBoundOutside',
    'getChannelForAgent' | 'bindMemberIdentity' | 'bindMembershipChannelUser' | 'closePairingWindow' | 'getActiveMembershipByChannelUser'
    | 'getAgent' | 'getMembership' | 'insertMembership' | 'knownChannelUserId' | 'listMemberships' | 'memberIdentities'
    | 'adoptionRecovery' | 'pairingWindows' | 'setAccountTelegram' | 'transact'>>;
  type Revoke = Runtime<Data<'revokeMembership', 'getAgent' | 'getChannelForAgent' | 'getMembership' | 'memberIdentities'>>;
  expectTypeOf<Shape<Parameters<typeof claimFirstContact>[0]>>().toEqualTypeOf<Shape<Claim>>();
  expectTypeOf<Shape<Parameters<typeof resumeFirstContacts>[0]>>().toEqualTypeOf<Shape<Recovery>>();
  expectTypeOf<Shape<Parameters<typeof admitMember>[0]>>().toEqualTypeOf<Shape<Admit>>();
  expectTypeOf<Shape<Parameters<typeof revokeMember>[0]>>().toEqualTypeOf<Shape<Revoke>>();
});

it('member announcements, denials, grants and door operations take exactly their declared capabilities', () => {
  type Config = Pick<Store, 'getAgent'>;
  type Door = Pick<Store, 'getAgent' | 'listAllowedChannelUserIds'>;
  type CloseStore = Pick<Store, 'adoption' | 'getAgent' | 'listAllowedChannelUserIds' | 'closePairingWindow' | 'getChannelForAgent' | 'pairingWindows'>;
  type Close = Runtime<CloseStore> & { providerFor?: ProviderFor };
  type Hold = Close & { store: { members: Pick<MemberStore, 'openPairingWindow'> } };
  type Unbound = Data<'getMemberByIdentity', 'getAgent' | 'getActiveMembershipByChannelUser'>;

  expectTypeOf<Parameters<typeof commandOwnersFor>[0]>().toEqualTypeOf<Pick<Store, 'memberIdentities' | 'knownChannelUserId'>>();
  expectTypeOf<Parameters<typeof waitingInvitees>[0]>().toEqualTypeOf<Data<'getMemberByIdentity', 'pairingWindows' | 'getMembership' | 'memberIdentities' | 'getAgent' | 'getActiveMembershipByChannelUser' | 'knownChannelUserId'>>();
  expectTypeOf<Parameters<typeof revokedScrubTargets>[0]>().toEqualTypeOf<Pick<Store, 'listMemberships' | 'memberIdentities' | 'getChannelForAgent' | 'getMemberByIdentity'>>();
  expectTypeOf<Parameters<typeof inChannelConfigTurn>[0]>().toEqualTypeOf<Config>();

  expectTypeOf<Shape<Parameters<typeof announceToMembers>[0]>>().toEqualTypeOf<Shape<Runtime<Pick<Store, 'listMemberships' | 'memberIdentities'>>>>();
  expectTypeOf<Parameters<typeof denyPairing>[0]>().toEqualTypeOf<Runtime<object>>();
  expectTypeOf<Shape<Parameters<typeof removeUnboundChannelAccess>[0]>>().toEqualTypeOf<Shape<Runtime<Unbound>>>();
  expectTypeOf<Shape<Parameters<typeof grantChannelAccess>[0]>>().toEqualTypeOf<Shape<Runtime<Config>>>();
  expectTypeOf<Shape<Parameters<typeof grantRoomAccess>[0]>>().toEqualTypeOf<Shape<Runtime<Config>>>();
  expectTypeOf<Shape<Parameters<typeof scrubChannelAllowlist>[0]>>().toEqualTypeOf<Shape<Runtime<Config>>>();
  expectTypeOf<Shape<Parameters<typeof setDmPolicy>[0]>>().toEqualTypeOf<Shape<Runtime<Door>>>();
  expectTypeOf<Shape<Parameters<typeof writeDmPolicy>[0]>>().toEqualTypeOf<Shape<Runtime<Door>>>();
  expectTypeOf<Shape<Parameters<typeof doorAsItIs>[0]>>().toEqualTypeOf<Shape<Runtime<Door & Pick<Store, 'pairingWindows' | 'adoption'>>>>();
  expectTypeOf<Shape<Parameters<typeof closeKnockWindow>[0]>>().toEqualTypeOf<Shape<Close>>();
  expectTypeOf<Shape<Parameters<typeof holdDoorForKnocks>[0]>>().toEqualTypeOf<Shape<Hold>>();
});

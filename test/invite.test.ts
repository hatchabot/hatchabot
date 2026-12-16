import { describe, expect, it } from 'vitest';
import { registerInstallSignIn } from '../src/api/routes.js';
import { LOCAL_OWNER } from '../src/api/principal.js';
import { testWorld } from './helpers/testWorld.js';
import Database from 'better-sqlite3';
import { Store } from '../src/store/store.js';
import { checkInvite, createInvite, redeemInvite, InviteInvalidError } from '../src/orchestrator/members/invite.js';
import { type World, makeWorld, seedRunningAgent } from './support/world.js';

function makeStore(): Store {
  const store = new Store(new Database(':memory:'));
  store.insertAgent({
    id: 'a1', ownerId: 'owner', name: 'Family Agent', slug: 'family-agent',
    state: 'RUNNING', aiProfileId: 'p', hostId: 'h', persona: '',
    sharedMemory: true, createdAt: 'now', updatedAt: 'now',
  });
  return store;
}

describe('invites (§12.3)', () => {
  it('mints, validates, and redeems as a user-role member', () => {
    const store = makeStore();
    const { code } = createInvite(store, 'a1', 'owner');

    expect(checkInvite(store, code)).toEqual({ valid: true, agentId: 'a1', webChat: false });
    // Codes are read off phone screens — case-insensitive.
    expect(checkInvite(store, code.toLowerCase()).valid).toBe(true);

    const joined = redeemInvite(store, code, '  Sam  ');
    const members = store.listMemberships('a1');
    const sam = members.find((m) => m.userId === joined.membershipUserId);
    expect(sam?.role).toBe('user');
    expect(sam?.displayName).toBe('Sam');
  });

  it('is single-use', () => {
    const store = makeStore();
    const { code } = createInvite(store, 'a1', 'owner');
    redeemInvite(store, code, 'First');
    expect(() => redeemInvite(store, code, 'Second')).toThrow(InviteInvalidError);
    expect(checkInvite(store, code)).toEqual({ valid: false, reason: 'used' });
  });

  it('rejects unknown and expired codes', () => {
    const store = makeStore();
    expect(checkInvite(store, 'NOPE')).toEqual({ valid: false, reason: 'unknown' });

    store.insertInvite({
      id: 'i1', agentId: 'a1', code: 'EXPIRED234', role: 'user', createdBy: 'owner',
      createdAt: new Date(Date.now() - 3 * 86400_000).toISOString(),
      expiresAt: new Date(Date.now() - 86400_000).toISOString(),
    });
    expect(checkInvite(store, 'EXPIRED234')).toEqual({ valid: false, reason: 'expired' });
  });

  it('treats a link to a deleted agent as a dead link, not a valid join', () => {
    const store = makeStore();
    const { code } = createInvite(store, 'a1', 'owner');
    store.setAgentState('a1', 'DELETING');
    store.setAgentState('a1', 'DELETED');
    expect(checkInvite(store, code).valid).toBe(false);
    expect(() => redeemInvite(store, code, 'Late')).toThrow(InviteInvalidError);
  });

  it('re-admits a previously revoked account member on a fresh invite', () => {
    const store = makeStore();
    // Account-keyed member (signed-in invitee), then revoked.
    redeemInvite(store, createInvite(store, 'a1', 'owner').code, 'Bob', 'user-bob');
    store.revokeMembership('a1', 'user-bob');
    expect(store.getMembership('a1', 'user-bob')!.status).toBe('revoked');

    // A new invite must let them back in (not "already used" forever), and
    // reactivate the existing row rather than hit UNIQUE(agent_id, user_id).
    const rejoined = redeemInvite(store, createInvite(store, 'a1', 'owner').code, 'Bob again', 'user-bob');
    expect(rejoined.membershipUserId).toBe('user-bob');
    const m = store.getMembership('a1', 'user-bob')!;
    expect(m.status).toBe('active');
    expect(m.channelUserId).toBeUndefined(); // re-claims first contact
    expect(store.listMemberships('a1').filter((x) => x.userId === 'user-bob')).toHaveLength(1);
  });

  it('still blocks a second invite for a currently-active member', () => {
    const store = makeStore();
    redeemInvite(store, createInvite(store, 'a1', 'owner').code, 'Bob', 'user-bob');
    expect(() => redeemInvite(store, createInvite(store, 'a1', 'owner').code, 'Bob', 'user-bob'))
      .toThrow(InviteInvalidError);
  });

  it.each(['admin', 'owner'] as const)('a fresh user invite does not resurrect a revoked %s membership role', (role) => {
    const store = makeStore();
    store.insertMembership({ id: 'former-seat', agentId: 'a1', userId: 'returning-account', role, status: 'revoked', webChat: true });
    const code = createInvite(store, 'a1', 'owner', undefined, { webChat: true }).code;
    redeemInvite(store, code, 'Returning guest', 'returning-account');
    expect(store.getMembership('a1', 'returning-account')).toMatchObject({ status: 'active', role: 'user', webChat: true });
    expect(store.accessRole('a1', 'returning-account')).toBe('user');
  });
});

describe('invites: the app chosen on the page must still be there (audit #072)', () => {
  const invite = (w: World, code: string) => w.store.insertInvite({ id: `inv-${code}`, agentId: 'a1', code, role: 'user', createdBy: w.owner, createdAt: 'now', expiresAt: new Date(Date.now() + 3600_000).toISOString() });

  it.each(['password', 'accounts', 'identity'] as const)('returns the exact invitee refusal and keeps the code usable in %s mode', async mode => {
    const { store, register, f } = testWorld({ localOwner: LOCAL_OWNER });
    const auth = await registerInstallSignIn(f, { mode, password: 'fixture password', secret: Buffer.alloc(32, 1), store,
      verifier: { verify: async () => { throw Error('a chat-app join needs no Google identity'); } } as never });
    const routes = await register({ ...auth, authMode: mode });
    try {
      const agent = { id: 'garden', ownerId: LOCAL_OWNER, name: 'Garden', slug: 'garden', state: 'STOPPED' as const,
        aiProfileId: 'p1', hostId: 'h1', persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now' };
      store.insertAgent(agent);
      const { code } = createInvite(store, agent.id, LOCAL_OWNER);
      if (mode !== 'password') {
        store.pinFirstAccount('user-garden');
        store.insertAgent({ ...agent, id: 'other-garden', ownerId: 'user-garden' });
        store.adoptLocalOwnerData('user-garden', LOCAL_OWNER, { pinned: true });
        expect(store.getAgent(agent.id)?.ownerId).toBe(LOCAL_OWNER);
      }
      store.insertOperation({ id: 'garden-move', agentId: agent.id, hostId: 'h1', kind: 'move-host', status: 'running',
        params: {}, bootId: 'old', requestedAt: 'then', updatedAt: 'then' });
      for (const [status, error] of [
        ['running', 'Another operation is already running on this agent.'],
        ['held', 'An operation is held. The agent’s owner must choose how to recover it in Alerts.'],
      ] as const) {
        store.updateOperation('garden-move', { status, outcome: 'Fixture recovery detail.' });
        const reply = await f.inject({ method: 'POST', url: '/v1/join', payload: { code, name: 'Guest', channel: 'telegram' } });
        expect([reply.statusCode, reply.json()]).toEqual([409, { error }]);
        expect(checkInvite(store, code).valid).toBe(true);
      }
    } finally { routes.stop(); await f.close(); }
  });

  it('an app removed after the page loaded is refused without spending the invite', async () => {
    const w = await makeWorld();
    await seedRunningAgent(w);
    w.store.insertChannel({ id: 'c-discord', agentId: 'a1', kind: 'discord', accountId: 'default', secretRef: 'chan/a1-discord', deepLink: 'https://example.test/discord-invite', createdAt: 'now' });
    invite(w, 'PANTRYCODE');
    const page = await w.f.inject({ method: 'GET', url: '/v1/invites/PANTRYCODE' });
    expect(page.json().channels.map((c: { kind: string }) => c.kind)).toEqual(['telegram', 'discord']);
    w.store.deleteChannelForAgent('a1', 'discord'); // the owner removes Discord meanwhile

    const joined = await w.f.inject({ method: 'POST', url: '/v1/join', payload: { code: 'PANTRYCODE', name: 'Sam', channel: 'discord' } });
    expect(joined.statusCode).toBe(409);
    expect(joined.json().error).toMatch(/no longer on Discord.*reload this page/);
    expect(w.store.getInviteByCode('PANTRYCODE')!.redeemedAt).toBeFalsy();
    expect(w.store.listMemberships('a1').map((m) => m.userId)).toEqual([w.owner]);

    // Reloaded, the page offers Telegram, and the same invite works there.
    const again = await w.f.inject({ method: 'POST', url: '/v1/join', payload: { code: 'PANTRYCODE', name: 'Sam', channel: 'telegram' } });
    expect(again.statusCode).toBe(201);
    expect(again.json()).toMatchObject({ channel: 'telegram', deepLink: 'https://t.me/kitchenbot' });
  });

  it('an agent on no app yet still takes a Telegram join, as its invite page offers', async () => {
    const w = await makeWorld();
    await seedRunningAgent(w);
    w.store.deleteChannelForAgent('a1', 'telegram');
    invite(w, 'GARDENCODE');
    const joined = await w.f.inject({ method: 'POST', url: '/v1/join', payload: { code: 'GARDENCODE', name: 'Sam' } });
    expect(joined.statusCode).toBe(201);
    expect(w.store.getInviteByCode('GARDENCODE')!.redeemedAt).toBeTruthy();
  });
});

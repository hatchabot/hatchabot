import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import Database from 'better-sqlite3';
import { gate } from './support/patchWorld.js';
import { firstAccountAdoption } from '../src/api/signIn/firstAccount.js';
import { adoptionWait } from './helpers/adoptionWait.js';
import { registerInstallSignIn } from '../src/api/routes.js';
import { _resetLoginThrottle, authIsEnabled, authModeFromEnv, bindHostFor, noSignInRefusal } from '../src/api/signIn/auth.js';
import { hashPassword, verifyPassword } from '../src/api/signIn/accountsAuth.js';
import { loopbackTrust, type LoopbackTrust } from '../src/api/signIn/signInGuards.js';
import type { LoopbackPeers } from '../src/providers/provider.js';
import { AppShutdown } from '../src/util/appShutdown.js';
import { principalOf } from '../src/api/principal.js';
import { Store } from '../src/store/store.js';

const SECRET = Buffer.alloc(32, 9);

async function app(store = new Store(new Database(':memory:'))) {
  const f = Fastify();
  const wait = adoptionWait(store);
  await registerInstallSignIn(f, { secret: SECRET, mode: 'accounts', store, onAuthenticated: wait.authenticated });
  f.get('/v1/whoami', async (req) => principalOf(req));
  return { f, store, wait };
}

const cookieOf = (res: { cookies: Array<{ name: string; value: string }> }) => {
  const c = res.cookies.find((x) => x.name === 'hatchabot_session');
  return c ? `hatchabot_session=${c.value}` : '';
};

const bootstrap = (f: any, username = 'robin', password = 'correct-horse') =>
  f.inject({ method: 'POST', url: '/v1/local-accounts/bootstrap', payload: { username, password } });

const signIn = (f: any, username: string, password: string) =>
  f.inject({ method: 'POST', url: '/v1/login', payload: { username, password } });

beforeEach(() => _resetLoginThrottle());

it.each(['cookie', 'recovery'])('local %s waits for a pending reader', async path => {
  const { f, store, wait } = await app();
  try {
    const first = await bootstrap(f);
    const res = await wait.check(() => path === 'cookie'
      ? f.inject({ url: '/v1/whoami', headers: { cookie: cookieOf(first) } })
      : f.inject({ method: 'POST', url: '/v1/local-accounts/recover-with-code',
        payload: { username: 'robin', password: 'replacement password', code: first.json().recoveryCode } }));
    expect(res.statusCode, res.body).toBe(200);
  } finally { await f.close(); store.rawDb().close(); }
});

it('a recovery refused during handover keeps the original code usable and issues no cookie', async () => {
  const store = new Store(new Database(':memory:')), f = Fastify();
  const adopt = firstAccountAdoption(store, f.log);
  let armed = false;
  await registerInstallSignIn(f, { secret: SECRET, mode: 'accounts', store, onAuthenticated: p => armed ? adopt(p) : undefined });
  try {
    const first = await bootstrap(f);
    const code = first.json().recoveryCode;
    const recover = () => f.inject({ method: 'POST', url: '/v1/local-accounts/recover-with-code',
      payload: { username: 'robin', password: 'replacement password', code } });
    armed = true;
    const hashing = gate(), lookup = store.localAccountByUsername.bind(store);
    vi.spyOn(store, 'localAccountByUsername').mockImplementationOnce(name => { hashing.reach(); return lookup(name); });
    const response = Promise.resolve(recover());
    await hashing.reached;
    const move = store.adoption.exclusive(() => {});
    const refused = await response;
    await move;
    expect(refused.statusCode, refused.body).toBe(503);
    expect(refused.headers['set-cookie']).toBeUndefined();
    const retry = await recover();
    expect(retry.statusCode, retry.body).toBe(200);
    expect(retry.json().recoveryCode).toBeTruthy();
  } finally { await f.close(); store.rawDb().close(); }
});

describe('password hashing', () => {
  it('verifies the right password and rejects the wrong one', async () => {
    const { hash, salt } = await hashPassword('correct-horse');
    expect(hash).not.toContain('correct-horse'); // stored, never reversible
    expect(await verifyPassword('correct-horse', hash, salt)).toBe(true);
    expect(await verifyPassword('Correct-Horse', hash, salt)).toBe(false);
  });

  it('salts: the same password hashes differently for two accounts', async () => {
    const a = await hashPassword('same-password');
    const b = await hashPassword('same-password');
    expect(a.hash).not.toBe(b.hash);
  });
});

describe('HATCHABOT_AUTH=accounts', () => {
  it('an email-shaped username is not reported as a verified email (HB-0665)', async () => {
    const db = new Database(':memory:');
    const store = new Store(db);
    const pw = await hashPassword('made-up-password');
    store.insertLocalAccount({ id: 'acct-example', username: 'recipient@example.com', pwHash: pw.hash, pwSalt: pw.salt,
      hostOwner: true, disabled: false, createdAt: 'now' });
    const seen: unknown[] = [];
    const f = Fastify();
    try {
      await registerInstallSignIn(f, { secret: SECRET, mode: 'accounts', store, onAuthenticated: (principal) => { seen.push(principal); } });
      expect((await signIn(f, 'recipient@example.com', 'made-up-password')).statusCode).toBe(200);
      expect(seen).toContainEqual({ ownerId: 'acct-example', via: 'password' });
      expect(seen.some((p: any) => p.email)).toBe(false);
    } finally { await f.close(); db.close(); }
  });

  it('is a recognised mode', () => {
    expect(authModeFromEnv({ HATCHABOT_AUTH: 'accounts' } as NodeJS.ProcessEnv)).toBe('accounts');
    expect(() => authModeFromEnv({ HATCHABOT_AUTH: 'acounts' } as NodeJS.ProcessEnv)).toThrow();
  });
});

describe('first run', () => {
  it('creates account #1 as host owner, then refuses a second bootstrap', async () => {
    const { f } = await app();
    const res = await bootstrap(f);
    expect(res.statusCode).toBe(201);
    expect(res.json().hostOwner).toBe(true);
    // The open window closes the moment an account exists — otherwise anyone
    // who reached the port later could mint themselves an owner.
    const again = await f.inject({
      method: 'POST', url: '/v1/local-accounts/bootstrap', payload: { username: 'intruder', password: 'password123' },
    });
    expect(again.statusCode).toBe(403);
  });

  it('account #1 adopts what password mode owned', async () => {
    const store = new Store(new Database(':memory:'));
    store.insertAIProfile({
      id: 'p1', ownerId: 'dev-owner', name: 'Claude', vendor: 'anthropic',
      kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now',
    });
    const { f } = await app(store);
    const res = await bootstrap(f);
    const id = res.json().id as string;
    expect(res.json().adopted).toBeGreaterThan(0);
    expect(store.getAIProfile('p1')!.ownerId).toBe(id);
  });

  it('two first-run requests at once make exactly one host owner (#7)', async () => {
    const { f, store } = await app();
    // Both pass the "no accounts yet" check before either has finished hashing its password.
    const [a, b] = await Promise.all([bootstrap(f, 'first-person', 'made-up-pass-1'), bootstrap(f, 'second-person', 'made-up-pass-2')]);
    const loser = a.statusCode === 201 ? b : a;
    expect([a.statusCode, b.statusCode]).toContain(201);
    // An overlapping writer is refused during the drain. A later try sees the committed owner.
    expect([403, 503]).toContain(loser.statusCode);
    expect((await bootstrap(f, 'second-person', 'made-up-pass-2')).json().error).toBe('This installation already has accounts — sign in instead.');
    expect(loser.cookies.find((c: { name: string }) => c.name === 'hatchabot_session')).toBeUndefined();
    const owners = store.listLocalAccounts().filter((x) => x.hostOwner);
    expect(owners).toHaveLength(1);
    expect(store.countLocalAccounts()).toBe(1);
    // The winner's account is whole: its recovery code was stored in the same step.
    const winner = (a.statusCode === 201 ? a : b).json();
    expect(owners[0]!.id).toBe(winner.id);
    expect(owners[0]!.recoveryHash).toBeTruthy();
  });

  it('rejects a short password and a malformed username', async () => {
    const { f } = await app();
    expect((await bootstrap(f, 'robin', 'short')).statusCode).toBe(400);
    expect((await bootstrap(f, 'no spaces allowed', 'password123')).statusCode).toBe(400);
  });
});

describe('sign in', () => {
  it('issues a session for the right password and 401s for the wrong one', async () => {
    const { f } = await app();
    await bootstrap(f);
    const ok = await signIn(f, 'robin', 'correct-horse');
    expect(ok.statusCode).toBe(200);
    const who = await f.inject({ method: 'GET', url: '/v1/whoami', headers: { cookie: cookieOf(ok) } });
    expect(who.json().ownerId).toMatch(/^acct-/);

    const bad = await signIn(f, 'robin', 'wrong-password');
    expect(bad.statusCode).toBe(401);
    // Same answer for an unknown user: no username oracle.
    const unknown = await signIn(f, 'nobody', 'wrong-password');
    expect(unknown.statusCode).toBe(401);
    expect(unknown.json().error).toBe(bad.json().error);
  });

  it('matches the username case-insensitively', async () => {
    const { f } = await app();
    await bootstrap(f);
    expect((await signIn(f, 'ROBIN', 'correct-horse')).statusCode).toBe(200);
  });

  it('refuses an unauthenticated request and a forged cookie', async () => {
    const { f } = await app();
    await bootstrap(f);
    expect((await f.inject({ method: 'GET', url: '/v1/whoami' })).statusCode).toBe(401);
    const forged = await f.inject({
      method: 'GET', url: '/v1/whoami',
      headers: { cookie: `hatchabot_session=acct-forged:${Date.now() + 1e6}.deadbeef` },
    });
    expect(forged.statusCode).toBe(401);
  });
});

describe('two accounts are two owners', () => {
  it('each sees only its own scope, and the second is not host owner', async () => {
    const { f, store } = await app();
    const first = await bootstrap(f);
    const hostCookie = cookieOf(first);
    const made = await f.inject({
      method: 'POST', url: '/v1/local-accounts', headers: { cookie: hostCookie },
      payload: { username: 'partner', password: 'their-password' },
    });
    expect(made.statusCode).toBe(201);
    expect(made.json().hostOwner).toBe(false);

    const theirs = await signIn(f, 'partner', 'their-password');
    const mine = await f.inject({ method: 'GET', url: '/v1/whoami', headers: { cookie: hostCookie } });
    const them = await f.inject({ method: 'GET', url: '/v1/whoami', headers: { cookie: cookieOf(theirs) } });
    expect(them.json().ownerId).not.toBe(mine.json().ownerId);

    // A non-host account may not see or manage the roster.
    const roster = await f.inject({ method: 'GET', url: '/v1/local-accounts', headers: { cookie: cookieOf(theirs) } });
    expect(roster.statusCode).toBe(403);
    const add = await f.inject({
      method: 'POST', url: '/v1/local-accounts', headers: { cookie: cookieOf(theirs) },
      payload: { username: 'sneaky', password: 'password123' },
    });
    expect(add.statusCode).toBe(403);
    expect(store.countLocalAccounts()).toBe(2);
  });

  it('refuses a duplicate username', async () => {
    const { f } = await app();
    const first = await bootstrap(f);
    const dup = await f.inject({
      method: 'POST', url: '/v1/local-accounts', headers: { cookie: cookieOf(first) },
      payload: { username: 'ROBIN', password: 'another-password' },
    });
    expect(dup.statusCode).toBe(409);
  });
});

describe('passwords and removal', () => {
  it('changing a password invalidates that account\'s other sessions', async () => {
    const { f } = await app();
    const first = await bootstrap(f);
    const old = cookieOf(first);
    const changed = await f.inject({
      method: 'POST', url: '/v1/local-accounts/me/password', headers: { cookie: old },
      payload: { current: 'correct-horse', password: 'brand-new-password' },
    });
    expect(changed.statusCode).toBe(200);
    // The caller gets a fresh cookie; the old one is dead everywhere else.
    expect((await f.inject({ method: 'GET', url: '/v1/whoami', headers: { cookie: old } })).statusCode).toBe(401);
    expect((await f.inject({ method: 'GET', url: '/v1/whoami', headers: { cookie: cookieOf(changed) } })).statusCode).toBe(200);
    expect((await signIn(f, 'robin', 'brand-new-password')).statusCode).toBe(200);
  });

  it('needs the current password to change your own', async () => {
    const { f } = await app();
    const first = await bootstrap(f);
    const res = await f.inject({
      method: 'POST', url: '/v1/local-accounts/me/password', headers: { cookie: cookieOf(first) },
      payload: { current: 'not-it', password: 'brand-new-password' },
    });
    expect(res.statusCode).toBe(401);
  });

  it('a change proved with the old password does not overwrite a reset made while it was checked (#199)', async () => {
    const { f, store } = await app();
    const first = await bootstrap(f, 'owner', 'correct-horse');
    const cookie = cookieOf(first);
    const id = first.json().id as string;
    // The request reads the account; the reset (the command line's, say) lands
    // before its checks finish. Modelled by handing the request the row as it was.
    const before = store.localAccount(id)!;
    const reset = await hashPassword('reset-meanwhile');
    store.setLocalAccountPassword(id, reset.hash, reset.salt);
    const read = store.localAccount.bind(store);
    store.localAccount = (x: string) => (x === id ? before : read(x));
    const change = await f.inject({
      method: 'POST', url: '/v1/local-accounts/me/password', headers: { cookie },
      payload: { current: 'correct-horse', password: 'chosen-with-old-one' },
    });
    const code = await f.inject({ method: 'POST', url: '/v1/local-accounts/me/recovery-code', headers: { cookie }, payload: { current: 'correct-horse' } });
    store.localAccount = read;
    expect(change.statusCode).toBe(409);
    expect(code.statusCode).toBe(409);
    expect(code.json().recoveryCode).toBeUndefined();
    expect(store.localAccount(id)!.recoveryHash).toBe(before.recoveryHash);
    _resetLoginThrottle();
    expect((await signIn(f, 'owner', 'chosen-with-old-one')).statusCode).toBe(401);
    expect((await signIn(f, 'owner', 'reset-meanwhile')).statusCode).toBe(200);
  });

  it('lets the host owner reset someone else, and refuses the reverse', async () => {
    const { f } = await app();
    const first = await bootstrap(f);
    await f.inject({
      method: 'POST', url: '/v1/local-accounts', headers: { cookie: cookieOf(first) },
      payload: { username: 'partner', password: 'their-password' },
    });
    const roster = await f.inject({ method: 'GET', url: '/v1/local-accounts', headers: { cookie: cookieOf(first) } });
    const partner = (roster.json() as Array<{ id: string; username: string }>).find((a) => a.username === 'partner')!;
    const reset = await f.inject({
      method: 'POST', url: `/v1/local-accounts/${partner.id}/password`, headers: { cookie: cookieOf(first) },
      payload: { password: 'reset-by-owner' },
    });
    expect(reset.statusCode).toBe(200);
    expect((await signIn(f, 'partner', 'reset-by-owner')).statusCode).toBe(200);

    const theirs = await signIn(f, 'partner', 'reset-by-owner');
    const hostRow = (roster.json() as Array<{ id: string; hostOwner: boolean }>).find((a) => a.hostOwner)!;
    const attack = await f.inject({
      method: 'POST', url: `/v1/local-accounts/${hostRow.id}/password`, headers: { cookie: cookieOf(theirs) },
      payload: { password: 'owned-by-them' },
    });
    expect(attack.statusCode).toBe(403);
  });

  it('never removes the host owner, and keeps an account that still has agents', async () => {
    const { f, store } = await app();
    const first = await bootstrap(f);
    const cookie = cookieOf(first);
    await f.inject({ method: 'POST', url: '/v1/local-accounts', headers: { cookie }, payload: { username: 'partner', password: 'their-password' } });
    const roster = (await f.inject({ method: 'GET', url: '/v1/local-accounts', headers: { cookie } })).json() as Array<{ id: string; username: string; hostOwner: boolean }>;
    const host = roster.find((a) => a.hostOwner)!;
    const partner = roster.find((a) => !a.hostOwner)!;
    expect((await f.inject({ method: 'DELETE', url: `/v1/local-accounts/${host.id}`, headers: { cookie } })).statusCode).toBe(400);

    store.insertAgent({
      id: 'a1', ownerId: partner.id, name: 'Theirs', slug: 'theirs', state: 'RUNNING',
      aiProfileId: 'p1', hostId: 'h1', persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now',
    });
    const busy = await f.inject({ method: 'DELETE', url: `/v1/local-accounts/${partner.id}`, headers: { cookie } });
    expect(busy.statusCode).toBe(409);
    expect(busy.json().error).toMatch(/still has 1 agent/);

    store.setAgentState('a1', 'STOPPED');
    store.setAgentState('a1', 'DELETING');
    store.setAgentState('a1', 'DELETED');
    expect((await f.inject({ method: 'DELETE', url: `/v1/local-accounts/${partner.id}`, headers: { cookie } })).statusCode).toBe(200);
    expect(store.countLocalAccounts()).toBe(1);
  });
});

describe('where the server listens', () => {
  // The bind decision used to read HATCHABOT_PASSWORD alone, which accounts
  // mode ignores: an accounts install that dropped the password line bound
  // loopback only and logged "auth is disabled" — both wrong.
  it('binds beyond loopback whenever auth is actually on', () => {
    expect(bindHostFor({} as NodeJS.ProcessEnv, 'password')).toBe('127.0.0.1');
    expect(bindHostFor({ HATCHABOT_PASSWORD: 'x' } as NodeJS.ProcessEnv, 'password')).toBe('0.0.0.0');
    expect(bindHostFor({} as NodeJS.ProcessEnv, 'accounts')).toBe('0.0.0.0');
    expect(bindHostFor({} as NodeJS.ProcessEnv, 'identity')).toBe('0.0.0.0');
    expect(authIsEnabled('accounts', undefined)).toBe(true);
    expect(authIsEnabled('password', undefined)).toBe(false);
  });

  it('always honours an explicit HATCHABOT_BIND', () => {
    expect(bindHostFor({ HATCHABOT_BIND: '127.0.0.1' } as NodeJS.ProcessEnv, 'accounts')).toBe('127.0.0.1');
    expect(bindHostFor({ HATCHABOT_BIND: '100.64.0.2', HATCHABOT_PASSWORD: 'x' } as NodeJS.ProcessEnv, 'password')).toBe('100.64.0.2');
  });
});

describe('the whole server boots in accounts mode', () => {
  // The first accounts build crashed on startup: registerAccountRoutes claimed
  // GET /v1/accounts, which routes.ts has served for months (share
  // recipients), and Fastify refuses a duplicate route at registration. The
  // unit tests above register auth ALONE, so nothing caught it until a real
  // install died on boot. This boots both halves together, as index.ts does.
  it('registers auth and every route together without a collision', async () => {
    const { testWorld } = await import('./helpers/testWorld.js');
    const { store, f, register } = testWorld();
    const signIn = await registerInstallSignIn(f, { secret: SECRET, mode: 'accounts', store });
    await register({
      ...signIn,
      channel: { pool: { availableCount: () => 0 } } as never,
      authMode: 'accounts',
    });
    await f.ready(); // the boot that used to throw FST_ERR_DUPLICATED_ROUTE

    // And the two namespaces stay distinct: the roster is the new one.
    const made = await f.inject({
      method: 'POST', url: '/v1/local-accounts/bootstrap', payload: { username: 'robin', password: 'correct-horse' },
    });
    expect(made.statusCode).toBe(201);
    const cookie = cookieOf(made);
    expect((await f.inject({ method: 'GET', url: '/v1/local-accounts', headers: { cookie } })).statusCode).toBe(200);
    // …while /v1/accounts still answers with share recipients.
    const share = await f.inject({ method: 'GET', url: '/v1/accounts', headers: { cookie } });
    expect(share.statusCode).toBe(200);
    expect(share.json()).toHaveProperty('accounts');
    // The login screen must be told setup is done, or it offers bootstrap forever.
    const cfg = await f.inject({ method: 'GET', url: '/v1/config' });
    expect(cfg.json()).toMatchObject({ authMode: 'accounts', needsSetup: false });
  });
});

describe('recovery when nobody can sign in', () => {
  // No email means no "forgot password" link, so a forgotten host-owner
  // password would be an unrecoverable lockout. Write access to the database
  // is the proof of ownership instead — the same trust as editing .env.
  it('a password set directly on the store lets that account back in', async () => {
    const store = new Store(new Database(':memory:'));
    const { f } = await app(store);
    const made = await f.inject({
      method: 'POST', url: '/v1/local-accounts/bootstrap', payload: { username: 'robin', password: 'forgotten-one' },
    });
    expect(made.statusCode).toBe(201);

    // What `hatchabot accounts reset-password` does, without the process boundary.
    const account = store.localAccountByUsername('robin')!;
    const { hash, salt } = await hashPassword('recovered-password');
    store.setLocalAccountPassword(account.id, hash, salt);

    expect((await signIn(f, 'robin', 'recovered-password')).statusCode).toBe(200);
    expect((await signIn(f, 'robin', 'forgotten-one')).statusCode).toBe(401);
    // And the reset killed the session minted before it.
    expect((await f.inject({ method: 'GET', url: '/v1/whoami', headers: { cookie: cookieOf(made) } })).statusCode).toBe(401);
  });

  it('usernames are looked up case-insensitively by the recovery path too', async () => {
    const store = new Store(new Database(':memory:'));
    const { f } = await app(store);
    await f.inject({ method: 'POST', url: '/v1/local-accounts/bootstrap', payload: { username: 'Robin', password: 'first-password' } });
    expect(store.localAccountByUsername('robin')?.username).toBe('Robin');
  });
});

describe('first-run bootstrap is not open to the network', () => {
  // The server binds every interface once auth is on, and creating account #1
  // has no credential behind it — so on a tailnet or shared wifi the first
  // stranger to load the page could take the installation, adopting whatever
  // password mode owned. From the machine itself: fine. From anywhere else:
  // the setup code printed to the log at startup.
  const remote = { 'x-forwarded-for': '100.64.0.9' };

  it('refuses a remote bootstrap without the setup code', async () => {
    const f = Fastify({ trustProxy: true });
    const store = new Store(new Database(':memory:'));
    await registerInstallSignIn(f, { secret: SECRET, mode: 'accounts', store });
    const res = await f.inject({
      method: 'POST', url: '/v1/local-accounts/bootstrap', headers: remote,
      payload: { username: 'stranger', password: 'password123' },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toMatch(/setup code/);
    expect(store.countLocalAccounts()).toBe(0);
  });

  it('accepts a remote bootstrap carrying the code, and loopback without it', async () => {
    const { setupCode } = await import('../src/api/signIn/accountsAuth.js');
    const f = Fastify({ trustProxy: true });
    const store = new Store(new Database(':memory:'));
    await registerInstallSignIn(f, { secret: SECRET, mode: 'accounts', store });
    const withCode = await f.inject({
      method: 'POST', url: '/v1/local-accounts/bootstrap', headers: remote,
      payload: { username: 'robin', password: 'correct-horse', setupCode: setupCode() },
    });
    expect(withCode.statusCode).toBe(201);

    const { f: f2 } = await app(); // inject() with no forwarded header is loopback
    expect((await bootstrap(f2)).statusCode).toBe(201);
  });

  // Production runs without trustProxy, so req.ip is the socket. But
  // `tailscale serve` connects from 127.0.0.1 for every tailnet device, and
  // says so with forwarding headers: that is not someone at this machine.
  it('treats a loopback request relayed by a local proxy as remote', async () => {
    const { f, store } = await app();
    for (const headers of [{ 'x-forwarded-for': '100.64.0.9' }, { 'tailscale-user-login': 'someone@example.com' }, { forwarded: 'for=100.64.0.9' }]) {
      const res = await f.inject({
        method: 'POST', url: '/v1/local-accounts/bootstrap', headers,
        payload: { username: 'stranger', password: 'password123' },
      });
      expect(res.statusCode).toBe(403);
    }
    expect(store.countLocalAccounts()).toBe(0);
  });

  it('stops answering setup-code guesses after a few wrong ones', async () => {
    const f = Fastify({ trustProxy: true });
    const store = new Store(new Database(':memory:'));
    await registerInstallSignIn(f, { secret: SECRET, mode: 'accounts', store });
    const guess = (setupCode: string) => f.inject({
      method: 'POST', url: '/v1/local-accounts/bootstrap', headers: remote,
      payload: { username: 'stranger', password: 'password123', setupCode },
    });
    let codes: number[] = [];
    for (let i = 0; i < 30; i++) codes.push((await guess(`0000000${i % 10}`)).statusCode);
    expect(codes).toContain(429);
    expect(codes.slice(codes.indexOf(429))).toEqual(codes.slice(codes.indexOf(429)).map(() => 429));
    expect(store.countLocalAccounts()).toBe(0);
  });
});

describe('removing an account revokes it everywhere', () => {
  it("kills the account's CLI tokens, and the token stops authenticating", async () => {
    const { f, store } = await app();
    const first = await bootstrap(f);
    const cookie = cookieOf(first);
    await f.inject({ method: 'POST', url: '/v1/local-accounts', headers: { cookie }, payload: { username: 'partner', password: 'their-password' } });
    const roster = (await f.inject({ method: 'GET', url: '/v1/local-accounts', headers: { cookie } })).json() as Array<{ id: string; hostOwner: boolean }>;
    const partner = roster.find((a) => !a.hostOwner)!;

    const token = store.createCliToken(partner.id, 'their laptop');
    expect(store.ownerForCliToken(token.token)).toBe(partner.id);

    expect((await f.inject({ method: 'DELETE', url: `/v1/local-accounts/${partner.id}`, headers: { cookie } })).statusCode).toBe(200);
    // The row is gone AND the token no longer resolves to an owner.
    expect(store.ownerForCliToken(token.token)).toBeUndefined();
  });

  it("takes the person's drafts, preferences, dismissals and proposals with it, and leaves the host owner's (HB-1742)", async () => {
    const { f, store } = await app();
    const first = await bootstrap(f);
    const cookie = cookieOf(first);
    await f.inject({ method: 'POST', url: '/v1/local-accounts', headers: { cookie }, payload: { username: 'partner', password: 'their-password' } });
    const roster = (await f.inject({ method: 'GET', url: '/v1/local-accounts', headers: { cookie } })).json() as Array<{ id: string; hostOwner: boolean }>;
    const host = roster.find((a) => a.hostOwner)!;
    const partner = roster.find((a) => !a.hostOwner)!;
    for (const { id } of [host, partner]) {
      store.addProblemReport({ id: `draft-${id}`, ownerId: id, by: 'person', title: 'Made-up report', body: 'Made up for a test.', createdAt: '2026-12-01T08:00:00.000Z' });
      store.setOwnerPref(id, 'ownBotsOnly', '1');
      store.dismissRecommendation(id, 'right-size:meals', 'made-up-fingerprint', '2026-12-01T08:00:00.000Z');
      store.mgmtCards.putMgmtProposal({ id: `card-${id}`, ownerId: id, status: 'pending', createdAtMs: Date.now(), expiresAtMs: Date.now() + 3_600_000 });
    }

    expect((await f.inject({ method: 'DELETE', url: `/v1/local-accounts/${partner.id}`, headers: { cookie } })).statusCode).toBe(200);
    expect(store.listProblemReports(partner.id)).toEqual([]);
    expect(store.getOwnerPref(partner.id, 'ownBotsOnly')).toBeUndefined();
    expect(store.recommendationDismissals(partner.id).size).toBe(0);
    expect(store.getMgmtProposal(`card-${partner.id}`)).toBeUndefined();
    expect(store.listProblemReports(host.id)).toHaveLength(1);
    expect(store.getOwnerPref(host.id, 'ownBotsOnly')).toBe('1');
    expect(store.recommendationDismissals(host.id).size).toBe(1);
    expect(store.getMgmtProposal<{ ownerId: string }>(`card-${host.id}`)?.ownerId).toBe(host.id);
  });

  it('refuses while the account still owns an AI source', async () => {
    const { f, store } = await app();
    const first = await bootstrap(f);
    const cookie = cookieOf(first);
    await f.inject({ method: 'POST', url: '/v1/local-accounts', headers: { cookie }, payload: { username: 'partner', password: 'their-password' } });
    const roster = (await f.inject({ method: 'GET', url: '/v1/local-accounts', headers: { cookie } })).json() as Array<{ id: string; hostOwner: boolean }>;
    const partner = roster.find((a) => !a.hostOwner)!;
    store.insertAIProfile({ id: 'p-theirs', ownerId: partner.id, name: 'Theirs', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p-theirs', createdAt: 'now' });
    const res = await f.inject({ method: 'DELETE', url: `/v1/local-accounts/${partner.id}`, headers: { cookie } });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatch(/AI source/);
  });
});

describe('usernames are unique regardless of case', () => {
  it('the database refuses a case-variant duplicate', async () => {
    const store = new Store(new Database(':memory:'));
    store.insertLocalAccount({ id: 'a1', username: 'Robin', pwHash: 'h', pwSalt: 's', hostOwner: true, disabled: false, createdAt: 'now' });
    expect(() =>
      store.insertLocalAccount({ id: 'a2', username: 'robin', pwHash: 'h', pwSalt: 's', hostOwner: false, disabled: false, createdAt: 'now' }),
    ).toThrow();
  });
});

describe('invitations instead of invented passwords', () => {
  it('the roster: pending means no password yet and a live code; a spent or running reset changes nothing (HB-0422)', async () => {
    const { f, store } = await app();
    const first = await bootstrap(f);
    const cookie = cookieOf(first);
    const roster = async () => (await f.inject({ method: 'GET', url: '/v1/local-accounts', headers: { cookie } })).json() as Array<{ username: string; pending?: boolean; invitationExpired?: boolean; claimPath?: string; claimExpires?: string }>;
    const row = async (u: string) => (await roster()).find((a) => a.username === u)!;
    const past = new Date(Date.now() - 60_000).toISOString();
    const soon = new Date(Date.now() + 600_000).toISOString();

    // A member with a password, whose reset link ran out unused.
    const member = await f.inject({ method: 'POST', url: '/v1/local-accounts', headers: { cookie }, payload: { username: 'member', password: 'a-long-made-up-passphrase' } });
    store.setLocalAccountClaim(member.json().id, 'spent-reset-code', past);
    let r = await row('member');
    expect(r).toMatchObject({ pending: false, invitationExpired: false });
    expect(r.claimPath).toBeUndefined();
    // …and one whose reset link is still good: no invitation either, and the code is not listed.
    store.setLocalAccountClaim(member.json().id, 'running-reset-code', soon);
    r = await row('member');
    expect(r).toMatchObject({ pending: false, invitationExpired: false });
    expect(r.claimPath).toBeUndefined();
    expect(r.claimExpires).toBeUndefined();

    // A live invitation: pending, with its link and when that really ends.
    const invited = await f.inject({ method: 'POST', url: '/v1/local-accounts', headers: { cookie }, payload: { username: 'invited' } });
    r = await row('invited');
    expect(r).toMatchObject({ pending: true, invitationExpired: false, claimPath: invited.json().claimPath });
    store.setLocalAccountClaim(invited.json().id, 'short-lived-invite', soon);
    expect((await row('invited')).claimExpires).toBe(soon);

    // Expired: says so, no dead link to copy, and what the sign-in page would refuse is not offered.
    store.setLocalAccountClaim(invited.json().id, 'dead-invite', past);
    r = await row('invited');
    expect(r).toMatchObject({ pending: false, invitationExpired: true });
    expect(r.claimPath).toBeUndefined();
    expect((await f.inject({ method: 'GET', url: '/v1/local-accounts/claim?code=dead-invite' })).statusCode).toBe(404);

    // A new link renews it, and it works.
    const renewed = await f.inject({ method: 'POST', url: `/v1/local-accounts/${invited.json().id}/reset-link`, headers: { cookie }, payload: {} });
    expect(renewed.statusCode).toBe(200);
    r = await row('invited');
    expect(r).toMatchObject({ pending: true, invitationExpired: false, claimPath: renewed.json().claimPath });
    expect(r.claimExpires).toBe(renewed.json().expiresAt);
    const claimed = await f.inject({ method: 'POST', url: '/v1/local-accounts/claim', payload: { code: renewed.json().claimPath.split('=')[1], password: 'another-made-up-passphrase' } });
    expect(claimed.statusCode).toBe(200);
    expect(await row('invited')).toMatchObject({ pending: false, invitationExpired: false });
  });

  it('creates a pending account, which cannot sign in until it is claimed', async () => {
    const { f, store } = await app();
    const first = await bootstrap(f);
    const cookie = cookieOf(first);
    const made = await f.inject({ method: 'POST', url: '/v1/local-accounts', headers: { cookie }, payload: { username: 'partner' } });
    expect(made.statusCode).toBe(201);
    const claimPath = made.json().claimPath as string;
    expect(claimPath).toMatch(/^\/\?claim=/);

    // Pending: no password exists yet, so nothing signs in as them.
    expect((await signIn(f, 'partner', '')).statusCode).toBe(401);
    expect((await signIn(f, 'partner', 'guessing')).statusCode).toBe(401);

    // The roster tells the owner it is still outstanding.
    const roster = (await f.inject({ method: 'GET', url: '/v1/local-accounts', headers: { cookie } })).json() as Array<{ username: string; pending?: boolean }>;
    expect(roster.find((a) => a.username === 'partner')?.pending).toBe(true);

    const code = claimPath.split('=')[1]!;
    const who = await f.inject({ method: 'GET', url: `/v1/local-accounts/claim?code=${code}` });
    expect(who.json().username).toBe('partner');

    const claimed = await f.inject({ method: 'POST', url: '/v1/local-accounts/claim', payload: { code, password: 'chosen-by-them' } });
    expect(claimed.statusCode).toBe(200);
    // Signed in immediately, and the password now works on its own.
    expect((await f.inject({ method: 'GET', url: '/v1/whoami', headers: { cookie: cookieOf(claimed) } })).statusCode).toBe(200);
    expect((await signIn(f, 'partner', 'chosen-by-them')).statusCode).toBe(200);
    expect(store.localAccountByUsername('partner')?.claimCode).toBeUndefined();
  });

  it('a claim code is single use', async () => {
    const { f } = await app();
    const first = await bootstrap(f);
    const made = await f.inject({ method: 'POST', url: '/v1/local-accounts', headers: { cookie: cookieOf(first) }, payload: { username: 'partner' } });
    const code = (made.json().claimPath as string).split('=')[1]!;
    expect((await f.inject({ method: 'POST', url: '/v1/local-accounts/claim', payload: { code, password: 'chosen-by-them' } })).statusCode).toBe(200);
    const again = await f.inject({ method: 'POST', url: '/v1/local-accounts/claim', payload: { code, password: 'someone-else' } });
    expect(again.statusCode).toBe(404);
  });

  it('refuses a short password at claim time', async () => {
    const { f } = await app();
    const first = await bootstrap(f);
    const made = await f.inject({ method: 'POST', url: '/v1/local-accounts', headers: { cookie: cookieOf(first) }, payload: { username: 'partner' } });
    const code = (made.json().claimPath as string).split('=')[1]!;
    expect((await f.inject({ method: 'POST', url: '/v1/local-accounts/claim', payload: { code, password: 'short' } })).statusCode).toBe(400);
  });
});

describe('local accounts alongside Google sign-in', () => {
  it('accepts a local session in identity mode, and refuses bootstrap there', async () => {
    const prev = process.env.HATCHABOT_LOCAL_ACCOUNTS;
    process.env.HATCHABOT_LOCAL_ACCOUNTS = '1';
    try {
      const store = new Store(new Database(':memory:'));
      const f = Fastify();
      // A verifier that rejects everything: this test is about the LOCAL half.
      await registerInstallSignIn(f, {
        secret: SECRET, mode: 'identity', store,
        verifier: { verify: async () => { throw new Error('no google here'); } } as never,
      });
      f.get('/v1/whoami', async (req) => principalOf(req));

      // Nobody bootstraps: Google owns account #1 on such an install.
      const boot = await f.inject({ method: 'POST', url: '/v1/local-accounts/bootstrap', payload: { username: 'x', password: 'password123' } });
      expect(boot.statusCode).toBe(403);
      expect(boot.json().error).toMatch(/Google/);

      // An account seeded by the owner still signs in and gets its own scope.
      const { hash, salt } = await hashPassword('their-password');
      store.insertLocalAccount({ id: 'acct-1', username: 'partner', pwHash: hash, pwSalt: salt, hostOwner: false, disabled: false, createdAt: 'now' });
      const res = await signIn(f, 'partner', 'their-password');
      expect(res.statusCode).toBe(200);
      const who = await f.inject({ method: 'GET', url: '/v1/whoami', headers: { cookie: cookieOf(res) } });
      expect(who.json().ownerId).toBe('acct-1');
    } finally {
      if (prev === undefined) delete process.env.HATCHABOT_LOCAL_ACCOUNTS; else process.env.HATCHABOT_LOCAL_ACCOUNTS = prev;
    }
  });
});

describe('reset links', () => {
  it('lets the person choose their own new password; the old one works until they do', async () => {
    const { f } = await app();
    const owner = cookieOf(await bootstrap(f));
    const made = await f.inject({ method: 'POST', url: '/v1/local-accounts', headers: { cookie: owner }, payload: { username: 'member2' } });
    const claimCode = new URLSearchParams(made.json().claimPath.split('?')[1]).get('claim')!;
    await f.inject({ method: 'POST', url: '/v1/local-accounts/claim', payload: { code: claimCode, password: 'first-password' } });

    const link = await f.inject({ method: 'POST', url: `/v1/local-accounts/${made.json().id}/reset-link`, headers: { cookie: owner } });
    expect(link.statusCode).toBe(200);
    const resetCode = new URLSearchParams(link.json().claimPath.split('?')[1]).get('claim')!;

    // The page knows this is a reset, not a second invitation.
    const peek = await f.inject({ method: 'GET', url: `/v1/local-accounts/claim?code=${resetCode}` });
    expect(peek.json()).toEqual({ username: 'member2', reset: true, owner: false });

    // Asking for a reset never locks anyone out on its own.
    expect((await signIn(f, 'member2', 'first-password')).statusCode).toBe(200);

    const used = await f.inject({ method: 'POST', url: '/v1/local-accounts/claim', payload: { code: resetCode, password: 'second-password' } });
    expect(used.statusCode).toBe(200);
    expect((await signIn(f, 'member2', 'first-password')).statusCode).toBe(401);
    expect((await signIn(f, 'member2', 'second-password')).statusCode).toBe(200);
    // Single use.
    expect((await f.inject({ method: 'POST', url: '/v1/local-accounts/claim', payload: { code: resetCode, password: 'third-password' } })).statusCode).toBe(404);
  });

  it('only the host owner can send one, and not to themselves', async () => {
    const { f } = await app();
    const ownerRes = await bootstrap(f);
    const owner = cookieOf(ownerRes);
    const self = await f.inject({ method: 'POST', url: `/v1/local-accounts/${ownerRes.json().id}/reset-link`, headers: { cookie: owner } });
    expect(self.statusCode).toBe(400);

    const made = await f.inject({ method: 'POST', url: '/v1/local-accounts', headers: { cookie: owner }, payload: { username: 'sam', password: 'sams-password' } });
    const sam = cookieOf(await signIn(f, 'sam', 'sams-password'));
    const byMember = await f.inject({ method: 'POST', url: `/v1/local-accounts/${ownerRes.json().id}/reset-link`, headers: { cookie: sam } });
    expect(byMember.statusCode).toBe(403);
    expect(made.statusCode).toBe(201);
  });
});

describe('recovery codes (beta blocker #3: the host owner with no Telegram)', () => {
  const recover = (f: any, body: Record<string, string>) =>
    f.inject({ method: 'POST', url: '/v1/local-accounts/recover-with-code', payload: body });

  it('account #1 gets a code at creation, and the code resets a forgotten password once', async () => {
    const { f, store } = await app();
    const made = await bootstrap(f);
    const code: string = made.json().recoveryCode;
    expect(code).toMatch(/^[A-Z2-9]{5}(-[A-Z2-9]{5}){3}$/);
    expect(store.localAccountByUsername('robin')!.recoveryHash).toBeTruthy();
    // Only the hash is stored.
    expect(JSON.stringify(store.localAccountByUsername('robin'))).not.toContain(code);
    const oldCookie = cookieOf(made);

    // Typed sloppily: lower case, spaces instead of dashes.
    const ok = await recover(f, { username: 'ROBIN', code: code.toLowerCase().replace(/-/g, ' '), password: 'a-brand-new-one' });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().ownerId).toBe(made.json().id); // whose the new code is (HB-0500)
    const fresh: string = ok.json().recoveryCode;
    expect(fresh).toBeTruthy();
    expect(fresh).not.toBe(code);
    // Signed in by the answer; the old session and the old password are dead.
    expect((await f.inject({ method: 'GET', url: '/v1/whoami', headers: { cookie: cookieOf(ok) } })).statusCode).toBe(200);
    expect((await f.inject({ method: 'GET', url: '/v1/whoami', headers: { cookie: oldCookie } })).statusCode).toBe(401);
    expect((await signIn(f, 'robin', 'correct-horse')).statusCode).toBe(401);
    expect((await signIn(f, 'robin', 'a-brand-new-one')).statusCode).toBe(200);

    // One use: the old code no longer works; the new one does.
    _resetLoginThrottle();
    expect((await recover(f, { username: 'robin', code, password: 'another-password' })).statusCode).toBe(401);
    expect((await recover(f, { username: 'robin', code: fresh, password: 'another-password' })).statusCode).toBe(200);
  });

  it('one code, two resets at once: exactly one succeeds; the other is answered as a used code (#8)', async () => {
    const { f, store } = await app();
    const code: string = (await bootstrap(f, 'first-person', 'made-up-pass-1')).json().recoveryCode;
    const [a, b] = await Promise.all([
      recover(f, { username: 'first-person', code, password: 'made-up-new-pass-a' }),
      recover(f, { username: 'first-person', code, password: 'made-up-new-pass-b' }),
    ]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 401]);
    const [won, lost] = a.statusCode === 200 ? [a, b] : [b, a];
    expect(lost.json().error).toBe('That username and recovery code do not match.');
    expect(lost.json().recoveryCode).toBeUndefined();
    expect(lost.cookies.find((c: { name: string }) => c.name === 'hatchabot_session')).toBeUndefined();
    // The winner's password is the one that holds, and the winner's new code is the one stored.
    const winnerPw = won === a ? 'made-up-new-pass-a' : 'made-up-new-pass-b';
    const loserPw = won === a ? 'made-up-new-pass-b' : 'made-up-new-pass-a';
    _resetLoginThrottle();
    expect((await signIn(f, 'first-person', loserPw)).statusCode).toBe(401);
    expect((await signIn(f, 'first-person', winnerPw)).statusCode).toBe(200);
    const acct = store.localAccountByUsername('first-person')!;
    expect(await verifyPassword(String(won.json().recoveryCode).replace(/-/g, ''), acct.recoveryHash!, acct.recoverySalt!)).toBe(true);
    // The spent code stays spent.
    expect((await recover(f, { username: 'first-person', code, password: 'made-up-new-pass-c' })).statusCode).toBe(401);
  });

  it('answers the same for an unknown user, a wrong code, and an account without one', async () => {
    const { f, store } = await app();
    const cookie = cookieOf(await bootstrap(f));
    await f.inject({ method: 'POST', url: '/v1/local-accounts', headers: { cookie }, payload: { username: 'partner', password: 'their-password' } });
    expect(store.localAccountByUsername('partner')!.recoveryHash).toBeUndefined();
    const answers = [];
    for (const body of [
      { username: 'nobody', code: 'AAAAA-BBBBB-CCCCC-DDDDD', password: 'whatever-fake' },
      { username: 'robin', code: 'AAAAA-BBBBB-CCCCC-DDDDD', password: 'whatever-fake' },
      { username: 'partner', code: 'AAAAA-BBBBB-CCCCC-DDDDD', password: 'whatever-fake' },
    ]) {
      _resetLoginThrottle();
      const r = await recover(f, body);
      answers.push([r.statusCode, r.json().error]);
    }
    expect(new Set(answers.map((a) => JSON.stringify(a))).size).toBe(1);
    expect(answers[0]![0]).toBe(401);
  });

  it('is throttled, and a weak new password is refused before the code is checked', async () => {
    const { f } = await app();
    const code: string = (await bootstrap(f)).json().recoveryCode;
    expect((await recover(f, { username: 'robin', code, password: 'short' })).statusCode).toBe(400);
    const codes: number[] = [];
    // Each wrong guess is padded to ~0.9 s, so stop at the first refusal.
    for (let i = 0; i < 30 && !codes.includes(429); i++) codes.push((await recover(f, { username: 'robin', code: 'AAAAA-BBBBB-CCCCC-DDDDD', password: 'long-enough-fake' })).statusCode);
    expect(codes).toContain(429);
    // Throttled even with the right code — the limit is on the caller, not the guess.
    expect((await recover(f, { username: 'robin', code, password: 'long-enough-fake' })).statusCode).toBe(429);
  }, 60_000);

  it('a new code needs the current password, replaces the old one, and shows in /me', async () => {
    const { f } = await app();
    const made = await bootstrap(f);
    const cookie = cookieOf(made);
    const first: string = made.json().recoveryCode;
    expect((await f.inject({ method: 'GET', url: '/v1/local-accounts/me', headers: { cookie } })).json().recoveryCodeCreatedAt).toBeTruthy();
    const wrong = await f.inject({ method: 'POST', url: '/v1/local-accounts/me/recovery-code', headers: { cookie }, payload: { current: 'not-it' } });
    expect(wrong.statusCode).toBe(401);
    const again = await f.inject({ method: 'POST', url: '/v1/local-accounts/me/recovery-code', headers: { cookie }, payload: { current: 'correct-horse' } });
    expect(again.statusCode).toBe(200);
    const second: string = again.json().recoveryCode;
    expect(second).not.toBe(first);
    // Whose it is (HB-0500), as /v1/account names the person.
    expect(again.json().ownerId).toBe(made.json().id);
    _resetLoginThrottle();
    expect((await recover(f, { username: 'robin', code: first, password: 'long-enough-fake' })).statusCode).toBe(401);
    expect((await recover(f, { username: 'robin', code: second, password: 'long-enough-fake' })).statusCode).toBe(200);
  });

  it('is reachable signed out', async () => {
    const { f } = await app();
    await bootstrap(f);
    const r = await recover(f, { username: 'robin', code: 'AAAAA-BBBBB-CCCCC-DDDDD', password: 'long-enough-fake' });
    expect(r.statusCode).toBe(401);
    expect(r.json().error).toMatch(/recovery code do not match/); // the route answered, not the sign-in hook
  });
});

describe('the 30th audit: containers on loopback', () => {
  afterEach(() => { delete process.env.HATCHABOT_CONTAINERS_ON_LOOPBACK; delete process.env.HATCHABOT_DOCKER_DESKTOP; });
  it('on Docker Desktop an agent at host.docker.internal (loopback here) cannot create the first account without the code (HB-0024)', async () => {
    process.env.HATCHABOT_DOCKER_DESKTOP = '1';
    const { f } = await app();
    const res = await bootstrap(f);
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toMatch(/setup code/);
  });
  it('under a rootless daemon a loopback bootstrap needs the setup code like anyone else', async () => {
    process.env.HATCHABOT_CONTAINERS_ON_LOOPBACK = '1';
    const { f } = await app();
    const res = await bootstrap(f);
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toMatch(/setup code/);
    expect(res.json().error).toMatch(/(systemctl --user stop hatchabot|launchctl unload).*accounts create USERNAME --host-owner.*(systemctl --user start hatchabot|launchctl load)/);
    const { setupCode } = await import('../src/api/signIn/accountsAuth.js');
    const ok = await f.inject({ method: 'POST', url: '/v1/local-accounts/bootstrap', payload: { username: 'robin', password: 'correct-horse', setupCode: setupCode() } });
    expect(ok.statusCode).toBe(201);
  });
});

describe('sign-in off where agents arrive on loopback (HB-0238)', () => {
  afterEach(() => { delete process.env.HATCHABOT_CONTAINERS_ON_LOOPBACK; delete process.env.HATCHABOT_DOCKER_DESKTOP; });
  it('refuses to start on Docker Desktop as under rootless Docker, and only with sign-in off', () => {
    process.env.HATCHABOT_DOCKER_DESKTOP = '0'; // an ordinary Linux machine, wherever the tests run
    expect(noSignInRefusal('password', undefined)).toBeUndefined();
    process.env.HATCHABOT_DOCKER_DESKTOP = '1';
    expect(noSignInRefusal('password', undefined)).toMatch(/sign-in is off, and under Docker Desktop every agent/);
    expect(noSignInRefusal('password', 'made-up-pass')).toBeUndefined();
    expect(noSignInRefusal('accounts', undefined)).toBeUndefined();
    delete process.env.HATCHABOT_DOCKER_DESKTOP;
    process.env.HATCHABOT_CONTAINERS_ON_LOOPBACK = '1';
    expect(noSignInRefusal('password', undefined)).toMatch(/under rootless Docker/);
  });
});

/**
 * The boot's loopbackIsRemote (index.ts) while Docker has not answered:
 * Docker Desktop on Linux started after Hatchabot, or a daemon still
 * starting. Asked once, it used to be read as neither for the whole run, and
 * a container's request on loopback could create the first account without
 * the setup code (HB-1720).
 */
describe('a loopback peer before Docker answers (HB-1720)', () => {
  afterEach(() => { vi.useRealTimers(); });
  /** This machine's Docker as its runtime's `loopbackPeers` reads it: not answering until `up`. */
  function docker(peers: LoopbackPeers) {
    const d = {
      up: false, asks: 0,
      ask: async () => { d.asks++; if (!d.up) throw new Error('docker did not answer whether it is rootless or Docker Desktop: Cannot connect to the Docker daemon'); return peers; },
    };
    return d;
  }
  async function signInOn(trust: LoopbackTrust) {
    const f = Fastify();
    await registerInstallSignIn(f, { secret: SECRET, mode: 'accounts', store: new Store(new Database(':memory:')), loopbackIsRemote: trust.remote });
    return f;
  }

  it('is not this machine until Docker has said, and is once it says neither (root Docker)', async () => {
    const d = docker({ rootless: false, desktop: false });
    const logged: unknown[] = [];
    // One setting does not answer for the other: HATCHABOT_DOCKER_DESKTOP=0 alone still asks whether it is rootless.
    const trust = loopbackTrust({ HATCHABOT_DOCKER_DESKTOP: '0' }, d.ask, (m, detail) => logged.push([m, detail]));
    const f = await signInOn(trust);
    expect(trust.remote()).toBe(true); // before the boot has asked
    expect(await trust.read()).toBe(false);
    expect(trust.lastError()).toMatch(/did not answer/);
    expect(trust.known()).toBe(false);
    expect(trust.remote()).toBe(true);
    const refused = await bootstrap(f);
    expect(refused.statusCode).toBe(403);
    expect(refused.json().error).toMatch(/setup code/);
    d.up = true;
    expect(await trust.read()).toBe(true);
    expect(trust.remote()).toBe(false);
    expect((await bootstrap(f)).statusCode).toBe(201);
    expect(logged).toEqual([['signin.loopback_known', { rootless: false, desktop: false, remote: false }]]);
    // Known: not asked again.
    expect(await trust.read()).toBe(true);
    expect(d.asks).toBe(2);
  });

  it.each([
    ['Docker Desktop', { rootless: false, desktop: true }, { HATCHABOT_DOCKER_DESKTOP: '1' }],
    ['rootless Docker', { rootless: true, desktop: false }, { HATCHABOT_CONTAINERS_ON_LOOPBACK: '1' }],
  ] as const)('is not this machine before %s answers, nor after, which is written into the settings', async (_kind, peers, written) => {
    const d = docker(peers);
    const env: NodeJS.ProcessEnv = {};
    const trust = loopbackTrust(env, d.ask, () => {});
    const f = await signInOn(trust);
    expect(await trust.read()).toBe(false);
    expect((await bootstrap(f)).statusCode).toBe(403);
    d.up = true;
    expect(await trust.read()).toBe(true);
    // The ops door reads its loopback allowance from the same settings (opsServer.ts loopbackDoorman).
    expect(env).toEqual(written);
    expect(trust.remote()).toBe(true);
    const refused = await bootstrap(f);
    expect(refused.statusCode).toBe(403);
    expect(refused.json().error).toMatch(/setup code/);
  });

  it('asks nothing when the settings say both or there is no Docker to ask, and is known only once read', async () => {
    const d = docker({ rootless: true, desktop: true });
    d.up = true;
    const said = loopbackTrust({ HATCHABOT_CONTAINERS_ON_LOOPBACK: '0', HATCHABOT_DOCKER_DESKTOP: '0' }, d.ask, () => {});
    expect(said.remote()).toBe(true);
    expect(await said.read()).toBe(true);
    expect(said.remote()).toBe(false);
    const none = loopbackTrust({ HATCHABOT_DOCKER_DESKTOP: '0' }, undefined, () => {});
    expect(none.remote()).toBe(true);
    expect(await none.read()).toBe(true);
    expect(none.remote()).toBe(false);
    expect(d.asks).toBe(0);
  });

  it('HATCHABOT_DOCKER_ROOTLESS=1 answers alone with HATCHABOT_CONTAINERS_ON_LOOPBACK unset or 1: remote, written, nothing asked (HB-1725)', async () => {
    for (const env of [{ HATCHABOT_DOCKER_ROOTLESS: '1' }, { HATCHABOT_DOCKER_ROOTLESS: 'true', HATCHABOT_CONTAINERS_ON_LOOPBACK: '' },
      { HATCHABOT_DOCKER_ROOTLESS: '1', HATCHABOT_CONTAINERS_ON_LOOPBACK: '1' }] as NodeJS.ProcessEnv[]) {
      const d = docker({ rootless: false, desktop: false }); // down: a read would say nothing
      const logged: unknown[] = [];
      const trust = loopbackTrust(env, d.ask, (m) => logged.push(m));
      expect(await trust.read(), JSON.stringify(env)).toBe(true);
      expect(trust.known()).toBe(true);
      expect(trust.remote()).toBe(true);
      // Where the ops door reads it too: a bare loopback peer is nobody there (loopbackDoorman).
      expect(env.HATCHABOT_CONTAINERS_ON_LOOPBACK).toBe('1');
      expect(d.asks).toBe(0);
      const refused = await bootstrap(await signInOn(trust));
      expect(refused.statusCode).toBe(403);
      expect(refused.json().error).toMatch(/setup code/);
    }
  });

  it.each(['0', 'false', 'no'])('HATCHABOT_DOCKER_ROOTLESS=1 with HATCHABOT_CONTAINERS_ON_LOOPBACK=%s still asks Docker, and loopback stays remote before Docker answers and after it says Desktop (HB-1725, review 1)', async (set) => {
    // Rootless writes nothing under this setting: only Docker Desktop's answer makes loopback remote.
    const d = docker({ rootless: true, desktop: true });
    const env: NodeJS.ProcessEnv = { HATCHABOT_DOCKER_ROOTLESS: '1', HATCHABOT_CONTAINERS_ON_LOOPBACK: set };
    const trust = loopbackTrust(env, d.ask, () => {});
    const f = await signInOn(trust);
    const first = await trust.read();
    expect(trust.remote()).toBe(true);
    expect((await bootstrap(f)).json().error).toMatch(/setup code/);
    expect(first).toBe(false);
    expect(trust.known()).toBe(false);
    expect(trust.settled()).toBe(false); // a start with sign-in off waits for it
    d.up = true;
    expect(await trust.read()).toBe(true);
    expect(env).toEqual({ HATCHABOT_DOCKER_ROOTLESS: '1', HATCHABOT_CONTAINERS_ON_LOOPBACK: set, HATCHABOT_DOCKER_DESKTOP: '1' });
    expect(trust.remote()).toBe(true);
    const refused = await bootstrap(f);
    expect(refused.statusCode).toBe(403);
    expect(refused.json().error).toMatch(/setup code/);
    expect(d.asks).toBe(2);
  });

  it('waits for nothing when a setting already makes loopback remote, which nothing Docker says can change', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    for (const env of [{ HATCHABOT_CONTAINERS_ON_LOOPBACK: '1' }, { HATCHABOT_DOCKER_DESKTOP: '1' }]) {
      const d = docker({ rootless: false, desktop: false });
      const logged: unknown[] = [];
      const trust = loopbackTrust({ ...env }, d.ask, (m) => logged.push(m));
      expect(await trust.read()).toBe(false); // the boot's, asked for the other setting
      expect(trust.known()).toBe(false);
      expect(trust.settled()).toBe(true);
      expect(trust.remote()).toBe(true);
      const owner = new AppShutdown(() => {});
      const sleep = vi.spyOn(owner, 'sleep');
      const waiting = trust.readUntilKnown(owner, { holding: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(sleep).not.toHaveBeenCalled();
      expect(await waiting).toBe(true);
      expect(d.asks).toBe(1);
      expect(logged).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it('is asked again after 1 s, then twice as long each time up to 10 s apart, until it answers', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const d = docker({ rootless: false, desktop: false });
    const logged: unknown[] = [];
    const trust = loopbackTrust({ HATCHABOT_DOCKER_DESKTOP: '0' }, d.ask, (m, detail) => logged.push([m, detail]));
    expect(await trust.read()).toBe(false); // the boot's
    const waiting = trust.readUntilKnown(new AppShutdown(() => {}));
    // One line when it starts waiting, one when Docker answers.
    expect(logged).toEqual([['signin.loopback_waiting', { error: expect.stringContaining('Cannot connect to the Docker daemon'), holding: false }]]);
    const asksAfter = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); return d.asks; };
    expect(await asksAfter(999)).toBe(1);
    expect(await asksAfter(1)).toBe(2);
    expect(await asksAfter(2000)).toBe(3);
    expect(await asksAfter(4000)).toBe(4);
    expect(await asksAfter(8000)).toBe(5);
    expect(await asksAfter(9999)).toBe(5);
    expect(await asksAfter(1)).toBe(6);
    // However long Docker takes: no giving up, and not this machine meanwhile.
    expect(await asksAfter(30 * 60_000)).toBe(6 + 180);
    expect(trust.remote()).toBe(true);
    d.up = true;
    expect(await asksAfter(10_000)).toBe(187);
    expect(await waiting).toBe(true);
    expect(trust.remote()).toBe(false);
    expect(logged).toHaveLength(2);
    expect(logged[1]).toEqual(['signin.loopback_known', { rootless: false, desktop: false, remote: false }]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops asking when Hatchabot stops, with no timer left, and stays not this machine', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const d = docker({ rootless: false, desktop: false });
    const trust = loopbackTrust({ HATCHABOT_DOCKER_DESKTOP: '0' }, d.ask, () => {});
    const owner = new AppShutdown(() => {});
    const waiting = trust.readUntilKnown(owner);
    await vi.advanceTimersByTimeAsync(3000);
    expect(d.asks).toBe(2);
    await owner.stop();
    expect(await waiting).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    d.up = true;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(d.asks).toBe(2);
    expect(trust.remote()).toBe(true);
  });
});

describe('a field that is not text is a wrong answer like any other (HB-2182)', () => {
  // Each was a server error (500) with its stack in the log, and no miss was counted.
  const ODD: unknown[] = [5, true, ['harbor'], { harbor: 1 }, { toString: 1, valueOf: 1 }];
  const AWAY = '192.0.2.60';
  const send = (f: any, method: string, url: string, payload: unknown, more: object = {}) =>
    f.inject({ method, url, ...more, headers: { 'content-type': 'application/json', ...(more as any).headers }, payload: payload === undefined ? undefined : JSON.stringify(payload) });

  it('signed out: refused with the usual words', async () => {
    const { f } = await app();
    for (const odd of ODD) {
      _resetLoginThrottle();
      const said = async (url: string, payload: unknown, more = {}) => {
        const r = await send(f, 'POST', url, payload, more);
        return [r.statusCode, r.json().error];
      };
      const wrongLogin = [401, 'Wrong username or password'], tooShort = [400, 'Password must be at least 8 characters.'];
      const spent = [404, 'That invitation has been used already, or it has expired. Ask for a new one.'];
      const at = JSON.stringify(odd);
      expect(await said('/v1/local-accounts/bootstrap', { username: 'harbor', password: 'correct-horse', setupCode: odd }, { remoteAddress: AWAY }), at).toEqual([403, expect.stringContaining('setup code')]);
      expect(await said('/v1/local-accounts/bootstrap', { username: odd, password: 'correct-horse' }), at).toEqual([400, 'Username must be 3–64 characters.']);
      expect(await said('/v1/local-accounts/bootstrap', { username: 'harbor', password: odd }), at).toEqual(tooShort);
      expect(await said('/v1/login', { username: odd, password: 'correct-horse' }), at).toEqual(wrongLogin);
      expect(await said('/v1/login', { username: 'harbor', password: odd }), at).toEqual(wrongLogin);
      expect(await said('/v1/local-accounts/claim', { code: odd, password: 'correct-horse' }), at).toEqual(spent);
      expect(await said('/v1/local-accounts/claim', { code: 'nope', password: odd }), at).toEqual(tooShort);
      expect(await said('/v1/local-accounts/recover-with-code', { username: 'harbor', code: 'nope', password: odd }), at).toEqual(tooShort);
    }
    expect((await send(f, 'POST', '/v1/local-accounts/recover-with-code', { username: ODD[4], code: ODD[4], password: 'correct-horse' })).statusCode).toBe(401);
    expect((await send(f, 'GET', '/v1/local-accounts/claim?code=one&code=two', undefined)).statusCode).toBe(404);
  }, 60_000);

  it('signed in: a current password that is not text is a wrong one, and a new one is no password', async () => {
    const { f, store } = await app();
    const me = { headers: { cookie: cookieOf(await bootstrap(f, 'harbor', 'correct-horse')) } };
    for (const [i, odd] of ODD.entries()) {
      _resetLoginThrottle();
      const at = JSON.stringify(odd);
      expect((await send(f, 'POST', '/v1/local-accounts/me/recovery-code', { current: odd }, me)).statusCode, at).toBe(401);
      expect((await send(f, 'POST', '/v1/local-accounts/me/password', { current: odd, password: 'long enough' }, me)).statusCode, at).toBe(401);
      expect((await send(f, 'POST', '/v1/local-accounts/me/password', { current: 'correct-horse', password: odd }, me)).statusCode, at).toBe(400);
      expect((await send(f, 'POST', '/v1/local-accounts', { username: odd }, me)).statusCode, at).toBe(400);
      expect((await send(f, 'POST', '/v1/local-accounts', { username: `kim${i}`, password: odd }, me)).statusCode, at).toBe(400);
      expect(store.localAccountByUsername(`kim${i}`), at).toBeUndefined(); // not made with a link instead of the password given
      expect((await send(f, 'POST', '/v1/local-accounts', { username: `kim${i}`, displayName: odd }, me)).statusCode, at).toBe(201);
    }
  }, 60_000);

  it('counted: ten of them, and the address waits', async () => {
    const { f } = await app();
    await bootstrap(f, 'harbor', 'correct-horse');
    const from = { remoteAddress: AWAY };
    const ten = async (path: string, body: unknown) => Promise.all(Array.from({ length: 10 }, () => send(f, 'POST', path, body, from))).then((all) => all.map((r) => r.statusCode));
    expect(await ten('/v1/local-accounts/claim', { code: 5, password: 'correct-horse' })).toEqual(Array(10).fill(404));
    expect((await send(f, 'POST', '/v1/local-accounts/claim', { code: 'nope', password: 'correct-horse' }, from)).statusCode).toBe(429);
    expect(await ten('/v1/login', { username: 5, password: 'x' })).toEqual(Array(10).fill(401));
    expect((await send(f, 'POST', '/v1/login', { username: 'harbor', password: 'correct-horse' }, from)).statusCode).toBe(429);
  }, 60_000);
});

describe('the claim link lookup (HB-0054)', () => {
  it('counts misses and refuses a guesser, without locking anyone out of the password form', async () => {
    const { f } = await app();
    expect((await bootstrap(f, 'harbor', 'correct-horse')).statusCode).toBe(201);
    let last = 0;
    for (let i = 0; i < 12; i++) last = (await f.inject({ method: 'GET', url: `/v1/local-accounts/claim?code=guess-${i}` })).statusCode;
    expect(last).toBe(429);
    // The link bucket is its own: the password form still works from here.
    expect((await signIn(f, 'harbor', 'correct-horse')).statusCode).toBe(200);
  });
});

describe('GET /v1/accounts', () => {
  it('lists everyone to the machine owner, and only related accounts to a member', async () => {
    const { testWorld } = await import('./helpers/testWorld.js');
    const { store, f, register } = testWorld({ secrets: { async put() {}, async get() { return ''; }, async delete() {} } });
    store.insertHost({ id: 'h1', ownerId: 'user-owner', kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
    store.recordAccount('user-owner', 'owner@example.com');
    store.recordAccount('user-member', 'member@example.com');
    store.recordAccount('user-friend', 'friend@example.com');
    store.recordAccount('user-stranger', 'stranger@example.com');
    store.insertShare({ id: 's1', fromOwner: 'user-friend', fromEmail: 'friend@example.com', toEmail: 'member@example.com', toOwner: 'user-member', agentName: 'Cook', blob: Buffer.from('{}'), createdAt: 'now' });
    await register({
      channel: { pool: { availableCount: () => 0 } } as never,
    });
    const list = async (owner: string) =>
      ((await f.inject({ method: 'GET', url: '/v1/accounts', headers: { 'x-hatchabot-owner': owner } })).json().accounts as Array<{ email: string }>)
        .map((a) => a.email).sort();
    expect(await list('user-owner')).toEqual(['friend@example.com', 'member@example.com', 'stranger@example.com']);
    expect(await list('user-member')).toEqual(['friend@example.com', 'owner@example.com']);
    expect(await list('user-stranger')).toEqual(['owner@example.com']);
  });
});

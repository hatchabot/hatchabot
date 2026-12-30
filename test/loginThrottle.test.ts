import Fastify from 'fastify';
import { afterEach, describe, expect, it, beforeEach } from 'vitest';
import { registerInstallSignIn } from '../src/api/routes.js';
import { _resetLoginThrottle } from '../src/api/signIn/auth.js';
import { Store } from '../src/store/store.js';
import Database from 'better-sqlite3';
import { viaServe } from './helpers/viaServe.js';

async function app(password = 'pw') {
  const f = Fastify();
  await registerInstallSignIn(f, { password, secret: Buffer.alloc(32, 7), mode: 'password' });
  f.get('/v1/x', async () => ({ ok: true }));
  await f.ready();
  return f;
}

describe('password login throttle (audit 2026-09-13)', () => {
  afterEach(() => { _resetLoginThrottle(); delete process.env.HATCHABOT_LOGIN_FAILS_PER_WINDOW; });
  it('429s a client after repeated wrong passwords, and a right one still counts as blocked', async () => {
    process.env.HATCHABOT_LOGIN_FAILS_PER_WINDOW = '3';
    const f = await app();
    const bad = () => f.inject({ method: 'POST', url: '/v1/login', payload: { password: 'nope' } });
    for (let i = 0; i < 3; i++) expect((await bad()).statusCode).toBe(401);
    expect((await bad()).statusCode).toBe(429);
    expect((await f.inject({ method: 'POST', url: '/v1/login', payload: { password: 'pw' } })).statusCode).toBe(429);
    await f.close();
  }, 15_000);
});

describe('login throttle', () => {
  beforeEach(() => _resetLoginThrottle());
  afterEach(() => { delete process.env.HATCHABOT_LOGIN_FAILS_PER_WINDOW; });

  async function accounts() {
    const store = new Store(new Database(':memory:'));
    const f = Fastify();
    await registerInstallSignIn(f, { secret: Buffer.alloc(32, 9), mode: 'accounts', store });
    await f.inject({ method: 'POST', url: '/v1/local-accounts/bootstrap', payload: { username: 'robin', password: 'correct-horse' } });
    return f;
  }
  // Through tailscale serve's listener, the only one where the forwarded address is the client's (HB-1239).
  const attempt = async (f: any, username: string, from: string) =>
    (await viaServe(f)).inject({ method: 'POST', url: '/v1/login', payload: { username, password: 'wrong-guess' }, headers: { 'x-forwarded-for': from } });

  it('behind a proxy, one client cannot lock everyone out', async () => {
    process.env.HATCHABOT_LOGIN_FAILS_PER_WINDOW = '3';
    const f = await accounts();
    for (let i = 0; i < 3; i++) await attempt(f, `guess${i}`, '100.64.0.7');
    expect((await attempt(f, 'guess9', '100.64.0.7')).statusCode).toBe(429); // that client is done
    expect((await attempt(f, 'guess9', '100.64.0.8')).statusCode).toBe(401); // the next person is not
  });

  it('the account under attack is throttled even from a new address each time', async () => {
    process.env.HATCHABOT_LOGIN_FAILS_PER_WINDOW = '3';
    const f = await accounts();
    for (let i = 0; i < 3; i++) await attempt(f, 'robin', `100.64.1.${i}`);
    expect((await attempt(f, 'robin', '100.64.1.99')).statusCode).toBe(429);
    expect((await attempt(f, 'someone-else', '100.64.1.99')).statusCode).toBe(401);
  });
});

describe('guesses at an old password do not refuse the new one (HB-2179)', () => {
  beforeEach(() => _resetLoginThrottle());
  afterEach(() => _resetLoginThrottle());
  const PHONE = '192.0.2.31', TABLET = '192.0.2.32', STRANGER = '192.0.2.99';
  type App = ReturnType<typeof Fastify>;

  /** Robin owns the machine; Kim tried the wrong password ten times on the phone. */
  async function kimLockedOut() {
    const store = new Store(new Database(':memory:'));
    const start = async () => {
      const f = Fastify();
      await registerInstallSignIn(f, { secret: Buffer.alloc(32, 9), mode: 'accounts', store });
      return f;
    };
    const f = await start();
    const cookie = String((await f.inject({ method: 'POST', url: '/v1/local-accounts/bootstrap', payload: { username: 'robin', password: 'correct-horse' } })).headers['set-cookie']).split(';')[0]!;
    const made = await f.inject({ method: 'POST', url: '/v1/local-accounts', headers: { cookie }, payload: { username: 'Kim', password: 'the one kim forgot' } });
    expect(made.statusCode, made.body).toBe(201);
    expect(await tenGuesses(f, PHONE)).toEqual(Array(10).fill(401));
    expect((await login(f, 'the one kim forgot', TABLET)).statusCode).toBe(429);
    const asRobin = (url: string, payload: object = {}) => f.inject({ method: 'POST', url: `/v1/local-accounts/${made.json().id}${url}`, headers: { cookie }, payload });
    /** The Hatchabot Kim comes back to: the same run, or the next, which has only what the store kept. */
    const back = async (when: string) => { if (when === 'at once') return f; _resetLoginThrottle(); return start(); };
    return { f, asRobin, back };
  }
  const login = (f: App, password: string, from: string) => f.inject({ method: 'POST', url: '/v1/login', remoteAddress: from, payload: { username: 'kim', password } });
  const tenGuesses = async (f: App, from: string) => (await Promise.all(Array.from({ length: 10 }, (_, i) => login(f, `guess ${i}`, from)))).map((r) => r.statusCode);
  const claim = (f: App, code: string, password: string, from: string) =>
    f.inject({ method: 'POST', url: '/v1/local-accounts/claim', remoteAddress: from, payload: { code, password } });

  it.each(['at once', 'after a restart'])('a reset link works on the phone the guesses came from, and its password on every other device (%s)', async (when) => {
    const w = await kimLockedOut();
    const code = (await w.asRobin('/reset-link')).json().claimPath.split('claim=')[1];
    const claimed = await claim(w.f, code, 'a password kim chose', PHONE);
    expect(claimed.statusCode, claimed.body).toBe(200); // was 429: the phone's own guesses
    expect((await login(await w.back(when), 'a password kim chose', TABLET)).statusCode).toBe(200); // was 429: the lock on the name
  }, 60_000);

  it.each(['at once', 'after a restart'])('so does a password the owner sets (%s)', async (when) => {
    const w = await kimLockedOut();
    expect((await w.asRobin('/password', { password: 'robin set this one' })).statusCode).toBe(200);
    expect((await login(await w.back(when), 'robin set this one', TABLET)).statusCode).toBe(200);
  }, 60_000);

  it('a stranger\'s guesses at the new password lock the account again, and the phone still waits for its own', async () => {
    const w = await kimLockedOut();
    expect((await w.asRobin('/password', { password: 'robin set this one' })).statusCode).toBe(200);
    expect((await login(w.f, 'robin set this one', PHONE)).statusCode).toBe(429); // the address's count is not the account's
    expect(await tenGuesses(w.f, STRANGER)).toEqual(Array(10).fill(401));
    expect((await login(w.f, 'robin set this one', TABLET)).statusCode).toBe(429);
  }, 60_000);

  it('guesses at reset links are counted, away from the password form', async () => {
    const w = await kimLockedOut();
    for (let i = 0; i < 10; i++) expect((await claim(w.f, `no-such-code-${i}`, 'long enough', STRANGER)).statusCode).toBe(404);
    expect((await claim(w.f, 'no-such-code', 'long enough', STRANGER)).statusCode).toBe(429);
    expect((await w.f.inject({ method: 'POST', url: '/v1/login', remoteAddress: STRANGER, payload: { username: 'robin', password: 'correct-horse' } })).statusCode).toBe(200);
  }, 60_000);
});

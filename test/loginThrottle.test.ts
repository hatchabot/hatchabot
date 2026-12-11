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

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import Database from 'better-sqlite3';
import { Jar, PUBLIC_HOST, PUBLIC_URL, publicApp, type PublicApp } from './helpers/publicApp.js';
import { SoftAuthenticator } from './helpers/softAuthenticator.js';
import { base32Decode, totp } from '../src/api/signIn/totp.js';
import { registerInstallSignIn } from '../src/api/routes.js';
import { _resetLoginThrottle } from '../src/api/signIn/auth.js';
import { Store } from '../src/store/store.js';

/**
 * What the sign-in's changes write that nothing else watched (HB-1621),
 * pinned on the routes before those changes became operations of the
 * accounts service (src/orchestrator/accounts/): a passkey's signature
 * count, the authenticator app a second setup replaces, the code that
 * confirmed an app, an account recorded as it is made, and the browsers and
 * command-line tokens "sign out everywhere" ends.
 */

let h: PublicApp | undefined;
afterEach(async () => { await h?.close(); h = undefined; });
beforeEach(() => _resetLoginThrottle());

const SECRET = Buffer.alloc(32, 4);
// Made up here, so nothing shaped like a credential sits in this file.
const pw = (who: string) => [who, 'pinned', 'phrase'].join('-');

/** At the private address, as `username`. */
const priv = async (app: PublicApp, username: string, password: string) => {
  const login = await app.app.inject({ method: 'POST', url: '/v1/login', payload: { username, password } });
  const cookie = String(login.headers['set-cookie']).split(';')[0]!;
  return (method: string, url: string, payload?: unknown, headers: Record<string, string> = {}) =>
    app.app.inject({ method: method as 'GET', url, headers: { cookie, ...headers }, ...(payload !== undefined ? { payload: payload as object } : {}) });
};

describe('second factors: what each change keeps', () => {
  it('a passkey that answers keeps its signature count and when it was used', async () => {
    h = await publicApp({ env: { HATCHABOT_PUBLIC_URL: `https://${PUBLIC_HOST}` } });
    const o = await h.addAccount('owner', { owner: true, totp: false });
    const call = await priv(h, 'owner', o.password);
    const at = { origin: `https://${PUBLIC_HOST}`, host: PUBLIC_HOST };
    const opts = (await call('POST', '/v1/second-factor/passkey/options', { current: o.password }, at)).json();
    const key = new SoftAuthenticator('ES256');
    expect((await call('POST', '/v1/second-factor/passkey', key.create({ challenge: opts.challenge, origin: at.origin, rpId: PUBLIC_HOST }), at)).statusCode).toBe(200);
    const before = h.store.listSecondFactors(o.id, { kind: 'passkey' })[0]!;
    expect(before.lastUsedAt).toBeUndefined();
    await h.sessions.publicAccess.evaluate();
    const jar = new Jar();
    await h.pub('/v1/login', { body: { username: 'owner', password: o.password }, jar });
    const ch = (await h.pub('/v1/second-factor/challenge', { jar, body: {} })).json;
    expect((await h.pub('/v1/second-factor/verify', { jar, body: { passkey: key.get({ challenge: ch.challenge, origin: PUBLIC_URL, rpId: PUBLIC_HOST }) } })).status).toBe(200);
    const after = h.store.listSecondFactors(o.id, { kind: 'passkey' })[0]!;
    expect(after.id).toBe(before.id);
    expect(after.signCount).toBeGreaterThan(before.signCount);
    expect(after.lastUsedAt).toBeDefined();
  });

  it('an app set up again before the first was confirmed: only the second is kept, and the first cannot be confirmed', async () => {
    h = await publicApp({ off: true });
    const o = await h.addAccount('owner', { owner: true, totp: false });
    const call = await priv(h, 'owner', o.password);
    const first = (await call('POST', '/v1/second-factor/totp', { current: o.password })).json();
    const second = (await call('POST', '/v1/second-factor/totp', { current: o.password })).json();
    expect(second.id).not.toBe(first.id);
    expect(h.store.listSecondFactors(o.id, { kind: 'totp', unconfirmed: true }).map((f) => f.id)).toEqual([second.id]);
    const late = await call('POST', '/v1/second-factor/totp/confirm', { id: first.id, code: totp(base32Decode(first.secret)) });
    expect(late.statusCode).toBe(409);
    expect(late.json().error).toBe('This setup was cancelled: your second factors changed since the code was shown. Add the app again.');
    expect((await call('POST', '/v1/second-factor/totp/confirm', { id: second.id, code: totp(base32Decode(second.secret)) })).statusCode).toBe(200);
  });

  it('the code that confirmed an app is spent with it: it does not pass at the sign-in, the next one does', async () => {
    h = await publicApp();
    const o = await h.addAccount('owner', { owner: true, totp: false });
    const call = await priv(h, 'owner', o.password);
    const start = (await call('POST', '/v1/second-factor/totp', { current: o.password })).json();
    const secret = base32Decode(start.secret);
    const code = totp(secret);
    expect((await call('POST', '/v1/second-factor/totp/confirm', { id: start.id, code })).statusCode).toBe(200);
    expect(h.store.listSecondFactors(o.id, { kind: 'totp' })[0]!.lastStep).toBeDefined();
    await h.sessions.publicAccess.evaluate();
    const jar = new Jar();
    await h.pub('/v1/login', { body: { username: 'owner', password: o.password }, jar });
    expect((await h.pub('/v1/second-factor/verify', { jar, body: { code } })).status).toBe(401);
    expect((await h.pub('/v1/second-factor/verify', { jar, body: { code: totp(secret, Date.now() + 30_000) } })).status).toBe(200);
  });
});

describe('local accounts: an account is recorded as it is made', () => {
  async function accountsApp() {
    const store = new Store(new Database(':memory:'));
    const f = Fastify();
    await registerInstallSignIn(f, { secret: SECRET, mode: 'accounts', store });
    return { f, store };
  }

  it('account #1 and an account the host owner adds are each on the record of accounts, by their email when the username is one', async () => {
    const { f, store } = await accountsApp();
    try {
      const first = await f.inject({ method: 'POST', url: '/v1/local-accounts/bootstrap', payload: { username: 'you@example.com', password: pw('you') } });
      expect(first.statusCode).toBe(201);
      expect(store.emailForOwner(first.json().id)).toBe('you@example.com');
      const cookie = String(first.headers['set-cookie']).split(';')[0]!;
      const added = await f.inject({ method: 'POST', url: '/v1/local-accounts', headers: { cookie }, payload: { username: 'kid@example.com' } });
      expect(added.statusCode).toBe(201);
      expect(store.emailForOwner(added.json().id)).toBe('kid@example.com');
      const named = await f.inject({ method: 'POST', url: '/v1/local-accounts', headers: { cookie }, payload: { username: 'grandma', password: pw('grandma') } });
      expect(named.statusCode).toBe(201);
      expect(store.emailForOwner(named.json().id)).toBeUndefined();
    } finally { await f.close(); }
  });
});

describe('"sign out everywhere": the browsers and the command-line tokens', () => {
  it('your own: the browsers the public address remembers are forgotten, and your tokens revoked', async () => {
    h = await publicApp();
    await h.addAccount('owner', { owner: true });
    const m = await h.addAccount('member', { totp: true });
    await h.sessions.publicAccess.evaluate();
    const jar = await h.signIn('member', m.password, { totpSecret: m.totpSecret });
    expect(h.store.listDevices(m.id)).toHaveLength(1);
    h.store.createCliToken(m.id, 'laptop', 90);
    const out = await h.pub('/v1/logout/everywhere', { body: {}, jar });
    expect(out.status).toBe(200);
    expect(out.json).toEqual({ ok: true, cliTokens: 1 });
    expect(h.store.listDevices(m.id)).toEqual([]);
    expect(h.store.listCliTokens(m.id)).toEqual([]);
  });

  it("the machine's owner signing someone out: their tokens are revoked and counted in the answer", async () => {
    h = await publicApp({ fullRoutes: true });
    const o = await h.addAccount('owner', { owner: true });
    const m = await h.addAccount('member', { totp: true });
    h.store.createCliToken(m.id, 'laptop', 90);
    h.store.createCliToken(m.id, 'desktop', 90);
    const call = await priv(h, 'owner', o.password);
    const out = await call('POST', `/v1/security/sign-out/${m.id}`);
    expect(out.statusCode).toBe(200);
    expect(out.json()).toEqual({ ok: true, cliTokens: 2 });
    expect(h.store.listCliTokens(m.id)).toEqual([]);
    expect(h.store.sessionEpoch(m.id)).toBe(1);
    expect(h.store.listSecurityLog(20, m.id).filter((e) => e.kind === 'signed_out_everywhere').map((e) => e.detail)).toEqual([{ by: o.id }]);
  });
});

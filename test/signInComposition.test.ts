import { afterEach, expect, it, vi } from 'vitest';
import * as publicGate from '../src/api/publicAccess.js';
import type { PrincipalFromCookieHeader } from '../src/api/principal.js';
import { registerInstallSignIn } from '../src/api/routes.js';
import { _resetLoginThrottle } from '../src/api/signIn/auth.js';
import { _sealForTest } from '../src/api/signIn/secondFactor.js';
import { totp } from '../src/api/signIn/totp.js';
import { markPublicSocket } from '../src/api/trust.js';
import * as telegram from '../src/channels/telegramManual.js';
import * as security from '../src/orchestrator/accounts/security.js';
import { testWorld } from './helpers/testWorld.js';

const owner = 'user-owner';
const member = 'user-member';
const secret = Buffer.alloc(32, 7);
const factor = Buffer.alloc(20, 3);

async function signedInWorld(publicRequests = false) {
  const w = testWorld({ localOwner: owner });
  if (publicRequests) {
    vi.stubEnv('HATCHABOT_ALLOW_OWNER_HEADER', undefined);
    vi.stubEnv('HATCHABOT_PUBLIC_ACCESS', 'funnel');
    vi.stubEnv('HATCHABOT_PUBLIC_ACCESS_URL', 'https://box.example.org:8443');
    vi.stubEnv('HATCHABOT_PUBLIC_INVITED_ONLY', '1');
    w.f.addHook('onRequest', async req => {
      if (req.ip === '192.0.2.1') markPublicSocket(req.raw.socket);
    });
  }
  const verifier = { verify: async (sub: string) => ({ sub, email: sub + '@example.org', emailVerified: true }) };
  for (const sub of ['owner', 'member']) w.store.recordAccount('user-' + sub, sub + '@example.org');
  w.store.insertSecondFactor({ id: 'owner-factor', ownerId: owner, kind: 'totp', data: _sealForTest(secret, factor) });
  const auth = await registerInstallSignIn(w.f, { store: w.store, secret, mode: 'identity', verifier: verifier as never });
  // A host supplying the public gate and its cookie reader gets factor resets too.
  const { principalFromCookieHeader, publicAccess } = auth.sessions;
  const routes = await w.register({ ...auth, sessions: { principalFromCookieHeader, publicAccess }, authMode: 'identity' });
  if (publicRequests) {
    publicAccess.setProbes({ autoUpgrade: async () => ({ ok: true }), funnelOnPrivatePort: async () => false });
    await publicAccess.evaluate();
    expect(publicAccess.status().failing).toEqual([]);
  }
  return { ...w, ...auth, routes };
}

async function publicSignIn(w: Awaited<ReturnType<typeof signedInWorld>>, sub: string) {
  const cookies: Record<string, string> = {};
  const post = async (url: string, payload: Record<string, string>, from = '192.0.2.42') => {
    const res = await w.f.inject({ method: 'POST', url, cookies, payload,
      remoteAddress: '192.0.2.1', headers: { 'x-forwarded-for': from } });
    for (const c of res.cookies) cookies[c.name] = c.value;
    return res;
  };
  const login = await post('/v1/session', { idToken: sub });
  expect(login.statusCode, login.body).toBe(200);
  const proof = await post('/v1/second-factor/verify', { code: totp(factor) });
  expect(proof.statusCode, proof.body).toBe(200);
  return { post, cookies };
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); _resetLoginThrottle(); });

it('builds security on the account store when only the feature routes are registered', async () => {
  const w = testWorld();
  const build = vi.spyOn(security, 'createSecurity');
  try {
    const routes = await w.register();
    expect(build).toHaveBeenCalledTimes(1);
    expect(build.mock.calls[0]![0].store).toBe(w.store.accounts);
    expect(routes.services.accounts.security).toBe(build.mock.results[0]!.value);
  } finally { await w.f.close(); w.db.close(); }
});

it('hands the public refresh hook the finished sign-in cookie reader', async () => {
  let reader: PrincipalFromCookieHeader | undefined;
  const register = publicGate.registerPublicAccess;
  vi.spyOn(publicGate, 'registerPublicAccess').mockImplementation((...args) => {
    const gate = register(...args);
    const afterSignIn = gate.afterSignIn;
    gate.afterSignIn = read => {
      expect(read(undefined, true)).toBeUndefined();
      reader = read;
      afterSignIn(read);
    };
    return gate;
  });
  const w = await signedInWorld();
  try { expect(reader).toBe(w.sessions.principalFromCookieHeader); }
  finally { await w.f.close(); w.db.close(); }
});

it('a reset uses the full route graph to close the Google member’s public consoles', async () => {
  const w = await signedInWorld(true);
  try {
    w.store.insertSecondFactor({ id: 'member-factor', ownerId: member, kind: 'totp', data: _sealForTest(secret, factor) });
    w.store.insertAgent({ id: 'fixture', ownerId: member, name: 'Fixture', slug: 'fixture', state: 'RUNNING',
      aiProfileId: 'profile', hostId: 'h1', persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now' });
    const browser = await publicSignIn(w, 'member');
    const cookie = Object.entries(browser.cookies).map(([name, value]) => name + '=' + value).join('; ');
    const gateway = w.routes.services.consoles.gateway;
    const close = vi.spyOn(gateway, 'closeSocketsFor');
    const login = await w.f.inject({ method: 'POST', url: '/v1/session', payload: { idToken: 'owner' } });
    expect(login.statusCode).toBe(200);
    const closed = vi.fn();
    gateway.addSocket({ ownerId: member, agentId: 'fixture', role: 'owner',
      cookie, https: true, public: true, lastActive: Date.now(), close: closed });
    expect(gateway.revalidateConsoleSockets()).toBe(0);
    expect(gateway.socketCount()).toBe(1);
    expect(closed).not.toHaveBeenCalled();
    const reset = await w.f.inject({ method: 'POST', url: '/v1/second-factor/reset/' + member,
      cookies: Object.fromEntries(login.cookies.map(c => [c.name, c.value])), payload: {} });
    expect(reset.json()).toMatchObject({ ok: true, removed: 1 });
    expect(w.sessions.publicAccess.secondFactorNeed(member)).toBe('no');
    expect(close).toHaveBeenCalledExactlyOnceWith(member, { publicOnly: true });
    expect(closed).toHaveBeenCalledTimes(1);
  } finally { await w.f.close(); w.db.close(); }
});

it.each(['/v1/pool', '/v1/agents/fixture/channel-token'])('records the public account lockout at %s', async url => {
  vi.stubEnv('HATCHABOT_LOGIN_FAILS_PER_WINDOW', '1');
  const verify = vi.spyOn(telegram, 'verifyBotToken').mockRejectedValue(new telegram.InvalidBotTokenError('fixture refusal'));
  const w = await signedInWorld(true);
  try {
    w.store.insertAgent({ id: 'fixture', ownerId: owner, name: 'Fixture', slug: 'fixture', state: 'PROVISIONING',
      aiProfileId: 'profile', hostId: 'h1', persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now' });
    w.store.setAgentPendingAction('fixture', { type: 'bot_token', instructions: 'Choose a bot' });
    const { post } = await publicSignIn(w, 'owner');
    const miss = await post(url, { token: 'fixture' }, '192.0.2.42');
    expect(miss.statusCode, miss.body).toBe(400);
    expect((await post(url, { token: 'fixture' }, '192.0.2.43')).statusCode).toBe(429);
    expect(verify).toHaveBeenCalledTimes(1);
    expect(w.store.listSecurityLog()).toContainEqual(expect.objectContaining({
      kind: 'public.failure_burst', detail: expect.objectContaining({ bucket: 'account ' + owner, path: url }),
    }));
  } finally { await w.f.close(); w.db.close(); }
});

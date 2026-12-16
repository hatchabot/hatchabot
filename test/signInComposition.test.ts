import { afterEach, expect, it, vi } from 'vitest';
import * as publicGate from '../src/api/publicAccess.js';
import { internalHeaders, type PrincipalFromCookieHeader } from '../src/api/principal.js';
import { registerInstallSignIn } from '../src/api/routes.js';
import { _resetLoginThrottle } from '../src/api/signIn/auth.js';
import { _sealForTest } from '../src/api/signIn/secondFactor.js';
import { firstAccountAdoption } from '../src/api/signIn/firstAccount.js';
import { totp } from '../src/api/signIn/totp.js';
import { markPublicSocket } from '../src/api/trust.js';
import * as telegram from '../src/channels/telegramManual.js';
import * as security from '../src/orchestrator/accounts/security.js';
import { gate } from './support/patchWorld.js';
import { testWorld } from './helpers/testWorld.js';

const owner = 'user-owner';
const member = 'user-member';
const secret = Buffer.alloc(32, 7);
const factor = Buffer.alloc(20, 3);

async function signedInWorld(publicRequests = false, retryAdoption = false, outside?: typeof fetch) {
  const w = testWorld({ localOwner: owner, outside });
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
  // Let sign-in finish before the designated owner is known; the next cookie request retries.
  let canAdopt = false;
  const adopt = firstAccountAdoption(w.store, w.f.log, Date.now, { identityOwner: () => canAdopt ? owner : undefined });
  const auth = await registerInstallSignIn(w.f, { store: w.store, secret, mode: 'identity', verifier: verifier as never, onAuthenticated: retryAdoption ? adopt : undefined });
  // A host supplying the public gate and its cookie reader gets factor resets too.
  const { principalFromCookieHeader, publicAccess } = auth.sessions;
  const routes = await w.register({ ...auth, sessions: { principalFromCookieHeader, publicAccess }, authMode: 'identity' });
  if (publicRequests) {
    publicAccess.setProbes({ autoUpgrade: async () => ({ ok: true }), funnelOnPrivatePort: async () => false });
    await publicAccess.evaluate();
    expect(publicAccess.status().failing).toEqual([]);
  }
  return { ...w, ...auth, routes, enableAdoption() { canAdopt = true; } };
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

it.each(['session pass', 'second factor'])('a retry held at the public %s keeps its report for the authorized page', async refusal => {
  const w = await signedInWorld(true, true);
  try {
    w.store.createCliToken('dev-owner', 'former terminal');
    const remoteAddress = '192.0.2.1';
    const login = await w.f.inject({ method: 'POST', url: '/v1/session', payload: { idToken: 'owner' },
      ...(refusal === 'second factor' && { remoteAddress }) });
    expect(login.statusCode).toBe(200);
    const cookies = Object.fromEntries(login.cookies.map(c => [c.name, c.value]));
    w.enableAdoption();
    const refused = await w.f.inject({ url: '/v1/security/notices', cookies, remoteAddress });
    expect(refused.statusCode, refused.body).toBe(401);
    expect(refused.json()).toEqual(refusal === 'session pass'
      ? { error: 'auth required', publicSignIn: true }
      : { error: 'second factor required', secondFactor: 'required' });
    expect(refused.headers['x-hatchabot-adoption']).toBeUndefined();

    const other = await w.f.inject({ method: 'POST', url: '/v1/session', payload: { idToken: 'member' } });
    const otherPage = await w.f.inject({ url: '/v1/security/notices', cookies: Object.fromEntries(other.cookies.map(c => [c.name, c.value])) });
    expect(otherPage.statusCode).toBe(200);
    expect(otherPage.body).not.toContain('owner-adoption');
    const page = await publicSignIn(w, 'owner');
    const read = () => w.f.inject({ url: '/v1/security/notices', cookies: page.cookies, remoteAddress });
    const report = (await read()).json().notices.find((n: { kind: string }) => n.kind === 'owner-adoption');
    expect(report.text).toMatch(/1 shared-owner CLI token ended.*Settings/);
    const seen = await page.post(`/v1/security/notices/${report.id}/seen`, {});
    expect(seen.json()).toEqual({ ok: true });
    expect((await read()).json().notices).not.toContainEqual(expect.objectContaining({ id: report.id }));
  } finally { await w.f.close(); w.db.close(); }
});

it('public recovery confirmation and explicit pairing require a fresh factor and leave a stale session’s hold intact', async () => {
  const send = vi.fn(async () => new Response('{"ok":true}'));
  const w = await signedInWorld(true, false, send);
  try {
    w.store.insertAgent({ id: 'fixture', ownerId: owner, name: 'Garden', slug: 'garden', state: 'RUNNING',
      aiProfileId: 'profile', hostId: 'h1', persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now' });
    w.store.setAgentRuntimeRef('fixture', 'fixture');
    w.store.insertMembership({ id: 'seat', agentId: 'fixture', userId: owner, role: 'owner', status: 'active', channelUserId: '555' });
    w.store.insertChannel({ id: 'tg', agentId: 'fixture', kind: 'telegram', accountId: 'garden', secretRef: 'garden', deepLink: '', createdAt: 'now' });
    await w.secrets.put('garden', 'fixture');
    w.store.setAccountTelegram(owner, '555');
    w.store.adoptionRecovery.markInherited(owner, [], [{ kind: 'telegram', destination: '555' }]);
    expect(w.store.adoptionRecovery.pending(owner, 'telegram', '555')).toBe(true);
    const pair = { method: 'POST' as const, url: '/v1/agents/fixture/pairing/approve',
      payload: { asSelf: true, code: 'PAIR', kind: 'telegram' } };
    const internal = await w.f.inject({ ...pair, headers: internalHeaders(owner) });
    expect(internal.statusCode).toBe(403);
    const browser = await publicSignIn(w, 'owner');
    expect(w.store.listSecurityNotices(owner)).toContainEqual(expect.objectContaining({ kind: 'new-device' }));
    expect(send).not.toHaveBeenCalled();
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 15 * 60_000);
    const confirm = () => w.f.inject({ method: 'PATCH', url: '/v1/account/recovery-destination', cookies: browser.cookies,
      remoteAddress: '192.0.2.1', payload: { owner, kind: 'telegram', id: '555' } });
    const prefs = await w.f.inject({ method: 'PATCH', url: '/v1/account/prefs', cookies: browser.cookies,
      remoteAddress: '192.0.2.1', payload: { confirmRecovery: { owner, kind: 'telegram', id: '555' } } });
    expect(prefs.statusCode).toBe(400);
    const stale = await confirm();
    expect([stale.statusCode, stale.json().secondFactor]).toEqual([401, 'step-up']);
    const pairing = await w.f.inject({ ...pair, cookies: browser.cookies, remoteAddress: '192.0.2.1' });
    expect([pairing.statusCode, pairing.json().secondFactor]).toEqual([401, 'step-up']);
    expect(w.store.adoptionRecovery.pending(owner, 'telegram', '555')).toBe(true);
    expect((await browser.post('/v1/second-factor/verify', { code: totp(factor) })).statusCode).toBe(200);
    expect((await confirm()).statusCode).toBe(200);
    expect(w.store.adoptionRecovery.pending(owner, 'telegram', '555')).toBe(false);
    // A second new browser now has a confirmed, deliverable Telegram.
    vi.mocked(Date.now).mockReturnValue(now + 30 * 60_000);
    await publicSignIn(w, 'owner');
    expect(send).toHaveBeenCalledTimes(1);
  } finally { await w.f.close(); w.db.close(); }
});

it('unknown, pending and confirmed recovery requests answer at the same deadline while delivery remains tracked', async () => {
  const sender = gate();
  const send = vi.fn(async () => { sender.reach(); await sender.held; return new Response('{"ok":true}'); });
  const w = testWorld({ outside: send });
  const routes = await w.register({ authMode: 'accounts' });
  try {
    for (const username of ['pending', 'confirmed']) {
      w.store.insertLocalAccount({ id: username, username, pwHash: 'h', pwSalt: 's', hostOwner: false, disabled: false, createdAt: 'now' });
      w.store.insertAgent({ id: username, ownerId: username, name: username, slug: username, state: 'RUNNING',
        aiProfileId: 'p', hostId: 'h1', persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now' });
      w.store.insertMembership({ id: username, agentId: username, userId: username, role: 'owner', status: 'active', channelUserId: username });
      w.store.insertChannel({ id: username, agentId: username, kind: 'telegram', accountId: username, secretRef: username, deepLink: '', createdAt: 'now' });
      await w.secrets.put(username, 'fixture');
    }
    w.store.adoptionRecovery.markInherited('pending', [], [{ kind: 'telegram', destination: 'pending' }]);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const replies: Record<string, unknown> = {};
    const requests = ['unknown', 'pending', 'confirmed'].map(username =>
      w.f.inject({ method: 'POST', url: '/v1/local-accounts/recover', payload: { username } })
        .then(r => { replies[username] = [r.statusCode, r.json()]; }));
    await sender.reached;
    await vi.advanceTimersByTimeAsync(899);
    expect(replies).toEqual({});
    await vi.advanceTimersByTimeAsync(1);
    const ok = [200, { ok: true }];
    expect(replies).toEqual({ unknown: ok, pending: ok, confirmed: ok });
    expect(send).toHaveBeenCalledTimes(1);
    const idle = vi.fn();
    w.store.adoption.whenIdle(idle);
    expect(idle).not.toHaveBeenCalled();
    sender.open();
    await Promise.all(requests);
    await new Promise<void>(resolve => w.store.adoption.whenIdle(resolve));
    expect(idle).toHaveBeenCalledOnce();
  } finally {
    sender.open();
    if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(1000);
    vi.useRealTimers();
    await routes.stop(); await w.f.close(); w.db.close();
  }
});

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

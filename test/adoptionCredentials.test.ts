import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { internalHeaders } from '../src/api/principal.js';
import { registerInstallSignIn } from '../src/api/routes.js';
import { firstAccountAdoption } from '../src/api/signIn/firstAccount.js';
import { IdentityError, type IdentityVerifier } from '../src/api/signIn/identity.js';
import { LOCAL_OWNER } from '../src/domain/localOwner.js';
import { testWorld } from './helpers/testWorld.js';
import { gate } from './support/patchWorld.js';

const password = 'invented garden password';
async function house(mode: 'identity' | 'accounts' | 'password') {
  const w = testWorld({ localOwner: LOCAL_OWNER });
  const adopt = firstAccountAdoption(w.store, w.f.log, Date.now, { identityOwner: () => 'user-garden' });
  const auth = await registerInstallSignIn(w.f, {
    mode, store: w.store, secret: Buffer.alloc(32, 2), password,
    cliToken: t => w.store.resolveCliToken(t),
    onAuthenticated: adopt,
    verifier: { verify: async (proof: string) => {
      if (proof !== 'fixture identity') throw new IdentityError('auth required');
      return { sub: 'garden', email: 'garden@example.com', emailVerified: true, expMs: Date.now() + 60_000 };
    } } as IdentityVerifier,
  });
  const write = vi.fn(() => ({ ok: true }));
  w.f.post('/v1/example-write', write);
  const routes = await w.register({ ...auth, authMode: mode });
  onTestFinished(async () => { await routes.stop(); await w.f.close(); w.db.close(); });
  const shared = w.store.createCliToken(LOCAL_OWNER, 'old terminal');
  const second = w.store.createCliToken(LOCAL_OWNER, 'other terminal');
  const expired = w.store.createCliToken(LOCAL_OWNER, 'expired terminal');
  w.db.prepare("UPDATE cli_tokens SET expires_at = '2000-01-01' WHERE id = ?").run(expired.id);
  const read = (cookie?: string, token = shared.token) => w.f.inject({ url: '/v1/account',
    headers: { authorization: `Bearer ${token}`, ...(cookie && { cookie }) } });
  const post = (cookie: string) => w.f.inject({ method: 'POST', url: '/v1/example-write',
    headers: { authorization: `Bearer ${shared.token}`, cookie } });
  return { ...w, read, second, post, write };
}

it.each(['bootstrap', 'family switch', 'identity exchange'] as const)('%s ends the shared bearer on the account route', async path => {
  const dir = mkdtempSync(join(tmpdir(), 'hb-adoption-tokens-'));
  const cwd = process.cwd();
  process.chdir(dir);
  try {
    const settings = join(dir, 'service-settings');
    vi.stubEnv('HATCHABOT_ENV_FILE', settings);
    writeFileSync(settings, 'HATCHABOT_AUTH=password\n');
    const w = await house(path === 'bootstrap' ? 'accounts' : path === 'family switch' ? 'password' : 'identity');
    const credentials = { username: 'garden', password };
    const login = path === 'family switch' ? await w.f.inject({ method: 'POST', url: '/v1/login', payload: { password } }) : undefined;
    const cookie = login?.cookies.map(c => c.name + '=' + c.value).join('; ');
    const answer = await w.f.inject({
      method: 'POST', headers: cookie ? { cookie } : {},
      url: path === 'bootstrap' ? '/v1/local-accounts/bootstrap' : path === 'family switch' ? '/v1/auth/family-accounts' : '/v1/session',
      payload: path === 'identity exchange' ? { idToken: 'fixture identity' } : credentials,
    });
    expect(answer.statusCode).toBe(path === 'bootstrap' ? 201 : 200);
    if (path === 'family switch') expect(readFileSync(settings, 'utf8')).toContain('HATCHABOT_AUTH=accounts');
    expect((await w.read()).statusCode).toBe(401);
    expect((await w.read(undefined, w.second.token)).statusCode).toBe(401);
    const notice = /3 shared-owner CLI tokens ended.*Settings.*pairing windows.*close.*Confirm.*Telegram or Discord.*reset links/i;
    if (path === 'identity exchange') {
      const browser = Object.fromEntries(answer.cookies.map(c => [c.name, c.value]));
      const notices = await w.f.inject({ url: '/v1/security/notices', cookies: browser });
      expect(notices.json().notices).toContainEqual(expect.objectContaining({ kind: 'owner-adoption', text: expect.stringMatching(notice) }));
    } else {
      expect(answer.json()).toMatchObject({ revokedCliTokens: 3, adoptionNotice: expect.stringMatching(notice) });
    }
    expect(w.store.localHostOwnerId()).toBe(answer.json().ownerId ?? answer.json().id);
  } finally { vi.unstubAllEnvs(); process.chdir(cwd); rmSync(dir, { recursive: true, force: true }); }
});

it.each(['password', 'accounts'] as const)('an expired or unknown explicit bearer cannot authorize a cookie write in %s mode', async mode => {
  const w = await house(mode);
  const credentials = { username: 'garden', password };
  if (mode === 'accounts') {
    const setup = await w.f.inject({ method: 'POST', url: '/v1/local-accounts/bootstrap', payload: credentials });
    expect(setup.statusCode).toBe(201);
  }
  const login = await w.f.inject({ method: 'POST', url: '/v1/login', payload: credentials });
  const cookies = Object.fromEntries(login.cookies.map(c => [c.name, c.value]));
  const account = await w.f.inject({ url: '/v1/account', cookies });
  expect(account.statusCode).toBe(200);
  const expired = w.store.createCliToken(account.json().ownerId, 'expired personal terminal');
  w.db.prepare("UPDATE cli_tokens SET expires_at = '2000-01-01' WHERE id = ?").run(expired.id);
  for (const token of [expired.token, 'hatchabot_fixture_unknown']) {
    expect((await w.f.inject({ method: 'POST', url: '/v1/example-write', cookies,
      headers: { authorization: `bearer  ${token}` } })).statusCode).toBe(401);
  }
  expect(w.write).not.toHaveBeenCalled();
});

it('Settings confirms only the current account and the exact displayed recovery ID', async () => {
  const w = await house('accounts');
  w.store.setAccountTelegram(LOCAL_OWNER, '555');
  const bootstrap = await w.f.inject({ method: 'POST', url: '/v1/local-accounts/bootstrap', payload: { username: 'garden', password } });
  const owner = bootstrap.json().id;
  const cookies = Object.fromEntries(bootstrap.cookies.map(c => [c.name, c.value]));
  const account = () => w.f.inject({ url: '/v1/account', cookies });
  const confirm = (who: string, id: string) => w.f.inject({ url: '/v1/account/recovery-destination', method: 'PATCH', cookies,
    payload: { owner: who, kind: 'telegram', id } });
  expect((await account()).json().pendingRecovery).toEqual([{ kind: 'telegram', id: '555' }]);
  const internal = await w.f.inject({ url: '/v1/account/recovery-destination', method: 'PATCH', headers: internalHeaders(owner),
    payload: { owner, kind: 'telegram', id: '555' } });
  expect(internal.statusCode).toBe(403);
  expect((await confirm('other', '555')).statusCode).toBe(403);
  expect((await confirm(owner, '444')).statusCode).toBe(409);
  expect((await account()).json().pendingRecovery).toHaveLength(1);
  expect((await confirm(owner, '555')).statusCode).toBe(200);
  expect((await account()).json()).toMatchObject({ telegramUserId: '555', pendingRecovery: [] });
});

it.each([true, false])('a verified bearer waiting at the barrier follows the commit outcome (%s)', async commit => {
  const w = await house('password');
  const login = await w.f.inject({ method: 'POST', url: '/v1/login', payload: { password } });
  const cookie = login.cookies.map(c => c.name + '=' + c.value).join('; ');
  expect((await w.read()).statusCode).toBe(200);
  const pending = gate(), queued = gate();
  const service = w.store.adoption.service.bind(w.store.adoption);
  vi.spyOn(w.store.adoption, 'service').mockImplementationOnce(start => { queued.reach(); return service(start); });
  const writer = w.store.adoption.exclusive(async () => {
    await pending.held;
    if (commit) w.store.adoptLocalOwnerData('account-garden');
  });
  // The accompanying cookie is valid. A request admitted by its old bearer
  // must still be refused after commit, before another credential is considered.
  const resolve = vi.spyOn(w.store, 'resolveCliToken');
  const response = Promise.resolve(w.post(cookie));
  try {
    await Promise.race([queued.reached, response.then(() => { throw Error('request did not wait'); })]);
  } finally { pending.open(); await writer; }
  expect((await response).statusCode).toBe(commit ? 401 : 200);
  if (commit) expect(resolve).not.toHaveBeenCalled();
  expect((await w.post(cookie)).statusCode).toBe(commit ? 401 : 200);
  expect(w.write).toHaveBeenCalledTimes(commit ? 0 : 2);
});

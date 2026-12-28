import { createSign, generateKeyPairSync } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import type { FastifyServerOptions } from 'fastify';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { StartDeps, StartedApp } from '../src/index.js';
import * as databaseShutdown from '../src/api/databaseShutdown.js';
import * as proxy from '../src/api/proxyListener.js';
import { _resetLoginThrottle } from '../src/api/signIn/auth.js';
import * as tailnet from '../src/ops/tailnet.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { fullDisk } from './helpers/fullDisk.js';
import { pathEntry } from './helpers/scriptEnv.js';

// The real start, sign-in and routes; only the network, tailscale and the log are stood in for (as test/start.test.ts).
vi.mock('fastify', async (original) => {
  const actual = await original<typeof import('fastify')>();
  return { ...actual, default: (options: FastifyServerOptions) => {
    const app = actual.default({ ...options, logger: false });
    app.log.warn = warn; app.log.error = error;
    vi.spyOn(app, 'listen').mockImplementation(async () => '');
    return app;
  } };
});
const warn = vi.fn(), error = vi.fn();
let dir: string, deps: StartDeps, running: StartedApp | undefined, db: Database.Database;
const register = databaseShutdown.registerDatabaseShutdown;
beforeEach(() => {
  warn.mockClear(); error.mockClear();
  dir = mkdtempSync(join(tmpdir(), 'hb-full-disk-'));
  const env = {
    HOME: dir, PATH: pathEntry(dir), HATCHABOT_DB: join(dir, 'fixture.sqlite'), HATCHABOT_ENV_FILE: join(dir, 'service-settings'),
    HATCHABOT_SECRET_KEY: 'fixture passphrase', HATCHABOT_BIND: '127.0.0.1', HATCHABOT_AUTH: 'accounts',
    HATCHABOT_DOCKER_DESKTOP: '0', HATCHABOT_PUBLIC_ACCESS: '', HATCHABOT_BACKUP_DIR: join(dir, 'backups'),
  };
  for (const name of Object.keys(process.env)) if (/^(HATCHABOT_|AGENTCLAW_|DOCKER_|XDG_)/.test(name)) vi.stubEnv(name, undefined);
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  deps = { env, dbPath: env.HATCHABOT_DB, port: 0, signals: new EventEmitter(), createProviders: () => new Map([['local-docker', new MockProvider()]]) };
  vi.spyOn(databaseShutdown, 'registerDatabaseShutdown').mockImplementation((owner, opened) => { db = opened; register(owner, opened, async () => {}); });
  vi.spyOn(proxy, 'openProxyListener').mockResolvedValue({ listening: true, port: 0, close: async () => {} });
  vi.spyOn(tailnet, 'repointServe').mockResolvedValue({ moved: [], left: [] });
  vi.spyOn(tailnet, 'serveStatus').mockResolvedValue({ readable: false, handlers: [] });
  vi.spyOn(tailnet, 'funnelStatus').mockResolvedValue({ readable: true, entries: [] });
  vi.spyOn(tailnet, 'tailnetInfo').mockResolvedValue({ installed: false });
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Fixture has no network transport'));
});
afterEach(async () => {
  try { freeDisk(); await running?.stop(); }
  finally { running = undefined; _resetLoginThrottle(); vi.restoreAllMocks(); vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); }
});

let freeDisk = () => {};
const fillDisk = (room = 0): void => { freeDisk = fullDisk(db, room); };
const DISK_FULL = { error: "This machine's disk is full, so this could not be saved. Free some space, then try again." };

/** What the home page loads, the images (to free room) and the public-access switch. */
const READS = ['/v1/account', '/v1/agents', '/v1/hosts', '/v1/ai-profiles', '/v1/runtime/images', '/v1/images', '/v1/public-access'];
/** Each address's answer. */
const answers = async (headers: Record<string, string> = {}) => Object.fromEntries(await Promise.all(READS.map(async (url) =>
  [url, (await running!.app.inject({ url, headers })).statusCode] as const)));
const allOk = Object.fromEntries(READS.map((url) => [url, 200]));
const why = () => String((error.mock.calls.at(-1)?.[0] as { err?: Error })?.err?.stack).split('\n').slice(0, 8).join('\n');
/** The owner's account, made on this machine: its cookie and its recovery code. */
async function owner(): Promise<{ cookie: string; recoveryCode: string }> {
  const code = warn.mock.calls.find(([, m]) => String(m).startsWith('first-run setup code'))?.[0].setupCode;
  const made = await running!.app.inject({ method: 'POST', url: '/v1/local-accounts/bootstrap', remoteAddress: '127.0.0.1',
    payload: { username: 'fixture', password: 'fixture password', setupCode: code } });
  expect(made.statusCode).toBe(201);
  return { cookie: cookieOf(made), recoveryCode: made.json().recoveryCode };
}
const ownerCookie = async () => (await owner()).cookie;
const cookieOf = (answer: { cookies: Array<{ name: string; value: string }> }) => answer.cookies.map(({ name, value }) => `${name}=${value}`).join('; ');
const signIn = (password: string) => running!.app.inject({ method: 'POST', url: '/v1/login', remoteAddress: '127.0.0.1', payload: { username: 'fixture', password } });

it('with the shared password, the pages answer on a full disk', async () => {
  deps.env!.HATCHABOT_AUTH = 'password'; vi.stubEnv('HATCHABOT_AUTH', 'password');
  running = await start();
  expect(await answers()).toEqual(allOk);
  fillDisk();
  expect(await answers()).toEqual(allOk);
});

it('with family accounts, a signed-in person goes on opening the app on a full disk, and after a restart on it', async () => {
  running = await start();
  const headers = { cookie: await ownerCookie() };
  expect(await answers(headers)).toEqual(allOk);
  fillDisk();
  expect(await answers(headers), why()).toEqual(allOk);
  freeDisk();
  await running.stop();
  running = await start();
  fillDisk();
  expect(await answers(headers), why()).toEqual(allOk);
});

it('with family accounts, a person signs in on a full disk', async () => {
  running = await start();
  await ownerCookie();
  fillDisk();
  const signedIn = await signIn('fixture password');
  expect(signedIn.statusCode, why()).toBe(200);
  expect(await answers({ cookie: cookieOf(signedIn) })).toEqual(allOk);
  expect((await signIn('another password')).statusCode).toBe(401);
});

it('with family accounts, the command line answers on a full disk', async () => {
  running = await start();
  const headers = { cookie: await ownerCookie() };
  const minted = await running.app.inject({ method: 'POST', url: '/v1/cli-tokens', headers, payload: { label: 'laptop' } });
  fillDisk();
  expect(await answers({ authorization: `Bearer ${minted.json().token}` }), why()).toEqual(allOk);
});

it('with family accounts, what cannot be saved on a full disk says that the disk is full, and wrong passwords still lock', async () => {
  vi.stubEnv('HATCHABOT_LOGIN_FAILS_PER_WINDOW', '3');
  running = await start();
  const headers = { cookie: await ownerCookie() };
  fillDisk();
  const token = await running.app.inject({ method: 'POST', url: '/v1/cli-tokens', headers, payload: { label: 'laptop' } });
  expect([token.statusCode, token.json()]).toEqual([507, DISK_FULL]);
  const signOutEverywhere = () => running!.app.inject({ method: 'POST', url: '/v1/logout/everywhere', headers });
  const refused = await signOutEverywhere();
  expect([refused.statusCode, refused.json()]).toEqual([507, DISK_FULL]);
  expect(await answers(headers)).toEqual(allOk); // nothing was ended, as it said
  for (let i = 0; i < 3; i++) expect((await signIn('another password')).statusCode).toBe(401);
  expect((await signIn('fixture password')).statusCode).toBe(429);
  freeDisk();
  expect((await signOutEverywhere()).statusCode).toBe(200);
  expect((await running.app.inject({ url: '/v1/account', headers })).statusCode).toBe(401);
});

it('with family accounts, an account is made and its password set whole or not at all, wherever the disk fills', async () => {
  running = await start();
  const { cookie, recoveryCode } = await owner();
  const post = (path: string, payload: object, cookie = '') =>
    running!.app.inject({ method: 'POST', url: `/v1${path}`, remoteAddress: '127.0.0.1', headers: { cookie }, payload });
  const token = async (cookie: string): Promise<string> => (await post('/cli-tokens', { label: 'laptop' }, cookie)).json().token;
  const opens = async (token: string) => (await running!.app.inject({ url: '/v1/account', headers: { authorization: `Bearer ${token}` } })).statusCode;
  /** Refused for as long as the disk fills part-way, and nothing kept of it; then done, once. `ends`: a token of theirs, which a new password ends. */
  const whole = async (use: () => ReturnType<typeof post>, again: number, ends?: string) => {
    for (let room = 0; ; room++) {
      fillDisk(room);
      const answer = await use();
      freeDisk();
      if (answer.statusCode < 300) {
        expect(room).toBeGreaterThan(ends ? 1 : 0);
        if (ends) expect(await opens(ends)).toBe(401);
        expect((await use()).statusCode).toBe(again);
        return answer;
      }
      expect([answer.statusCode, answer.json(), answer.cookies], why()).toEqual([507, DISK_FULL, []]);
      if (ends) expect(await opens(ends)).toBe(200);
    }
  };
  const invited = (await whole(() => post('/local-accounts', { username: 'guest' }, cookie), 409)).json();
  const joined = cookieOf(await whole(() => post('/local-accounts/claim', { code: invited.claimCode, password: 'chosen password' }), 404));
  const link = (await post(`/local-accounts/${invited.id}/reset-link`, {}, cookie)).json().claimPath;
  const code = new URLSearchParams(link.split('?')[1]).get('claim');
  await whole(() => post('/local-accounts/claim', { code, password: 'another choice' }), 404, await token(joined));
  const back = cookieOf(await whole(() => post('/local-accounts/recover-with-code',
    { username: 'fixture', code: recoveryCode, password: 'recovered password' }), 401, await token(cookie)));
  await whole(() => post('/local-accounts/me/password', { current: 'recovered password', password: 'changed password' }, back), 401, await token(back));
  expect((await signIn('recovered password')).statusCode).toBe(401);
  expect((await signIn('changed password')).statusCode).toBe(200);
});

it('with Google sign-in, someone known goes on; a new account, a new address and a share wait for room, and are no wrong guess', async () => {
  Object.assign(deps.env!, { HATCHABOT_AUTH: 'identity', HATCHABOT_GCP_PROJECT: 'fixture-project', HATCHABOT_OWNER_EMAIL: 'owner@example.com' });
  vi.stubEnv('HATCHABOT_AUTH', 'identity'); vi.stubEnv('HATCHABOT_LOGIN_FAILS_PER_WINDOW', '3');
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  vi.mocked(fetch).mockImplementation(async () => Response.json({ fixture: publicKey.export({ type: 'spki', format: 'pem' }) }));
  const tokenOf = (sub: string, email: string) => {
    const now = Math.floor(Date.now() / 1000);
    const claims = { iss: 'https://securetoken.google.com/fixture-project', aud: 'fixture-project', sub, email, email_verified: true, iat: now - 60, exp: now + 3600 };
    const body = [{ alg: 'RS256', kid: 'fixture', typ: 'JWT' }, claims].map((part) => Buffer.from(JSON.stringify(part)).toString('base64url')).join('.');
    return `${body}.${createSign('RSA-SHA256').update(body).sign(privateKey).toString('base64url')}`;
  };
  const exchange = (idToken: string) => running!.app.inject({ method: 'POST', url: '/v1/session', payload: { idToken } });
  running = await start();
  const known = tokenOf('known', 'owner@example.com');
  const signedIn = await exchange(known);
  expect(signedIn.statusCode, why()).toBe(200);

  fillDisk();
  expect(await answers({ cookie: cookieOf(signedIn) }), why()).toEqual(allOk);
  expect(await answers({ authorization: `Bearer ${known}` }), why()).toEqual(allOk);
  const others = { 'a new account': tokenOf('new', 'guest@example.com'), 'a new address': tokenOf('known', 'moved@example.com') };
  for (const [who, idToken] of Object.entries(others)) {
    for (let i = 0; i < 4; i++) {
      const refused = await exchange(idToken);
      expect([refused.statusCode, refused.json(), refused.cookies], who).toEqual([507, DISK_FULL, []]);
    }
    const bearer = await running.app.inject({ url: '/v1/agents', headers: { authorization: `Bearer ${idToken}` } });
    expect([bearer.statusCode, bearer.json()], who).toEqual([507, DISK_FULL]);
  }
  expect((await exchange(known)).statusCode).toBe(200);
  freeDisk();
  for (const idToken of Object.values(others)) expect((await exchange(idToken)).statusCode, why()).toBe(200);
  const shares = db.prepare(`SELECT to_owner FROM agent_shares`).pluck();
  db.prepare(`INSERT INTO agent_shares (id, from_owner, to_email, agent_name, blob, created_at) VALUES ('share', 'user-known', 'guest@example.com', 'Garden Notes', x'', '2026-10-01')`).run();
  fillDisk();
  expect((await exchange(others['a new account'])).statusCode).toBe(507);
  expect(shares.all()).toEqual([null]);
  freeDisk();
  expect((await exchange(others['a new account'])).statusCode).toBe(200);
  expect(shares.all()).toEqual(['user-new']);
});

async function start(): Promise<StartedApp> { return (await import('../src/index.js')).start(deps); }

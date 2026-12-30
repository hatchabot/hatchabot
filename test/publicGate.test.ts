import { syncBuiltinESMExports } from 'node:module';
import os, { networkInterfaces } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { agentRow, at } from './helpers/publicWorld.js';
import { Jar, publicApp, type PublicApp, PUBLIC_HOST } from './helpers/publicApp.js';
import { totp } from '../src/api/signIn/totp.js';
import { PASS_COOKIE } from '../src/api/publicAccess.js';
import { SESSION_COOKIE_NAME } from '../src/api/signIn/sessionCookie.js';
import { parseFunnelStatus, targetsPort } from '../src/ops/tailnet.js';
import { evaluateSafeguards, failingSafeguards } from '../src/api/safeguards.js';
import { connect } from 'node:net';
import { acceptConsoleEcho, openConsoleEcho } from './helpers/consoleEcho.js';
import { until } from './helpers/until.js';

let h: PublicApp | undefined;
afterEach(async () => { await h?.close(); h = undefined; });

describe('the public listener: fail closed', () => {
  it('serves while every safeguard holds, and answers 503 to everyone the minute one does not', async () => {
    h = await publicApp();
    await h.addAccount('owner', { owner: true });
    await h.sessions.publicAccess.evaluate();
    expect((await h.pub('/')).status).toBe(200);
    // The owner's only second factor goes (reset at the private address): safeguard b is off.
    h.store.deleteSecondFactors(h.store.listLocalAccounts()[0]!.id);
    await h.sessions.publicAccess.evaluate();
    const r = await h.pub('/');
    expect(r.status).toBe(503);
    expect((await h.pub('/v1/config')).status).toBe(503);
    expect((await h.pub('/v1/login', { body: { username: 'owner', password: 'x' } })).status).toBe(503);
    expect(h.store.listSecurityLog().some((e) => e.kind === 'public.paused')).toBe(true);
  });

  it('a fresh machine (no owner yet) serves nothing publicly, and can not be claimed there', async () => {
    h = await publicApp();
    await h.sessions.publicAccess.evaluate();
    expect(h.sessions.publicAccess.status().failing.map((c) => c.id)).toContain('second-factor');
    expect((await h.pub('/v1/local-accounts/bootstrap', { body: { username: 'thief', password: 'long-enough-pw' } })).status).toBe(503);
    expect(h.store.countLocalAccounts()).toBe(0);
  });

  it('password mode never serves the public address', async () => {
    h = await publicApp({ mode: 'password' });
    await h.sessions.publicAccess.evaluate();
    expect((await h.pub('/')).status).toBe(503);
    expect((await h.pub('/v1/login', { body: { password: 'shared-pw' } })).status).toBe(503);
  });

  it('the private side is untouched by any of it', async () => {
    h = await publicApp();
    const o = await h.addAccount('owner', { owner: true });
    const login = await h.app.inject({ method: 'POST', url: '/v1/login', payload: { username: 'owner', password: o.password } });
    expect(login.statusCode).toBe(200);
    const cookie = String(login.headers['set-cookie']).split(';')[0]!;
    // No second factor, no pass, machine routes and unclassified routes all work as before.
    expect((await h.app.inject({ url: '/v1/agents', headers: { cookie } })).statusCode).toBe(200);
    expect((await h.app.inject({ method: 'POST', url: '/v1/hosts', headers: { cookie } })).statusCode).toBe(200);
    expect((await h.app.inject({ url: '/v1/unclassified-thing', headers: { cookie } })).statusCode).toBe(200);
    expect(String(login.headers['set-cookie'])).not.toContain(PASS_COOKIE);
  });
});

describe('the public listener: who gets what', () => {
  it('open routes need no sign-in; everything else does; never-routes and unclassified routes are refused whoever asks', async () => {
    h = await publicApp();
    const o = await h.addAccount('owner', { owner: true });
    await h.sessions.publicAccess.evaluate();
    expect((await h.pub('/')).status).toBe(200);
    expect((await h.pub('/v1/config')).status).toBe(200);
    expect((await h.pub('/v1/agents')).status).toBe(401);
    expect((await h.pub('/v1/unclassified-thing')).status).toBe(403);
    expect((await h.pub('/v1/agents/a1/message', { body: {} })).status).toBe(403);
    expect((await h.pub('/v1/no-such-route')).status).toBe(403);
    // Signed in with the second factor given: still refused.
    const jar = await h.signIn('owner', o.password, { totpSecret: o.totpSecret });
    expect((await h.pub('/v1/agents', { jar })).status).toBe(200);
    expect((await h.pub('/v1/unclassified-thing', { jar })).status).toBe(403);
    expect((await h.pub('/v1/agents/a1/message', { jar, body: {} })).status).toBe(403);
  });

  it('an owner is asked for the second factor: until then only the second-factor screen works', async () => {
    h = await publicApp();
    const o = await h.addAccount('owner', { owner: true });
    await h.sessions.publicAccess.evaluate();
    const jar = new Jar();
    expect((await h.pub('/v1/login', { body: { username: 'owner', password: o.password }, jar })).status).toBe(200);
    const blocked = await h.pub('/v1/agents', { jar });
    expect(blocked.status).toBe(401);
    expect(blocked.json.secondFactor).toBe('required');
    expect((await h.pub('/v1/second-factor', { jar })).status).toBe(200);
    // A wrong code is a 401 and changes nothing.
    expect((await h.pub('/v1/second-factor/verify', { jar, body: { code: '000000' } })).status).toBe(401);
    expect((await h.pub('/v1/agents', { jar })).status).toBe(401);
    expect((await h.pub('/v1/second-factor/verify', { jar, body: { code: totp(o.totpSecret!, Date.now() + 30_000) } })).status).toBe(200);
    expect((await h.pub('/v1/agents', { jar })).json.me).toBe(o.id);
  });

  it('a member without a second factor is stopped there: the password alone opens nothing, and says where to get one; one who enrolled is asked for it', async () => {
    h = await publicApp();
    await h.addAccount('owner', { owner: true });
    const m = await h.addAccount('member');
    const m2 = await h.addAccount('careful', { totp: true });
    await h.sessions.publicAccess.evaluate();
    const jar = await h.signIn('member', m.password);
    const stopped = await h.pub('/v1/agents', { jar });
    expect(stopped.status).toBe(403);
    expect(stopped.json.secondFactor).toBe('enrol-link');
    expect(stopped.json.error).toContain('reset link');
    expect(stopped.json.error).toContain('private address');
    // The same account at the private address is untouched.
    const login = await h.app.inject({ method: 'POST', url: '/v1/login', payload: { username: 'member', password: m.password } });
    expect((await h.app.inject({ url: '/v1/agents', headers: { cookie: String(login.headers['set-cookie']).split(';')[0]! } })).statusCode).toBe(200);
    const jar2 = await h.signIn('careful', m2.password);
    expect((await h.pub('/v1/agents', { jar: jar2 })).json.secondFactor).toBe('required');
  });

  it('keeps App notice metadata visible after step-up expires and withholds the expanded guidance (HB-0269)', async () => {
    const app = h = await publicApp({ fullRoutes: true, port: 0 });
    const owner = await app.addAccount('owner', { owner: true });
    await app.sessions.publicAccess.evaluate();
    const jar = await app.signIn('owner', owner.password, { totpSecret: owner.totpSecret });
    const value = 'made-up-garden-setting';
    app.store.insertAgent(agentRow('garden', owner.id));
    app.store.setAgentApp({ agentId: 'garden', app: 'garden', source: '/apps/garden', ref: 'HEAD', sha: 'a'.repeat(40), installedAt: 'now',
      guidanceNotice: 'changed', manifest: { app: 'garden', name: 'Garden', chat: 'Run {env}', env: { SETTING: value }, tasks: [] } });
    const path = '/v1/agents/garden/app';
    const fresh = await app.pub(path, { jar });
    expect(fresh.json.app.guidance.text).toContain(value);
    await at(11 * 60_000, async () => {
      const metadata = await app.pub(path, { jar });
      expect(metadata.status).toBe(200);
      expect(metadata.json.app.guidance).toEqual({ reason: 'changed' });
      expect(JSON.stringify(metadata.json)).not.toContain(value);
      const reveal = await app.pub(path + '?showGuidance=true', { jar });
      expect(reveal.status).toBe(401);
      expect(reveal.json.secondFactor).toBe('step-up');
      expect(JSON.stringify(reveal.json)).not.toContain(value);
    });
  });

  it('machine-level routes need the second factor given again recently (step-up); a member without one is refused', async () => {
    h = await publicApp({ env: { HATCHABOT_PUBLIC_STEPUP_MINUTES: '1' } });
    const o = await h.addAccount('owner', { owner: true });
    const m = await h.addAccount('member');
    await h.sessions.publicAccess.evaluate();
    const jar = await h.signIn('owner', o.password, { totpSecret: o.totpSecret });
    expect((await h.pub('/v1/hosts', { jar, body: {} })).status).toBe(200);
    expect((await h.pub('/v1/cli-tokens', { jar, body: {} })).status).toBe(200);
    // …and once the step-up window has passed, it is asked for again; reads still work.
    const realNow = Date.now;
    try {
      Date.now = () => realNow() + 2 * 60_000;
      const again = await h.pub('/v1/hosts', { jar, body: {} });
      expect(again.status).toBe(401);
      expect(again.json.secondFactor).toBe('step-up');
      expect((await h.pub('/v1/hosts', { jar })).status).toBe(200);
      expect((await h.pub('/v1/second-factor/verify', { jar, body: { code: totp(o.totpSecret!, Date.now() + 30_000) } })).status).toBe(200);
      expect((await h.pub('/v1/hosts', { jar, body: {} })).status).toBe(200);
    } finally { Date.now = realNow; }
    const mj = await h.signIn('member', m.password);
    const refused = await h.pub('/v1/cli-tokens', { jar: mj, body: {} });
    expect(refused.status).toBe(403);
    expect(refused.json.secondFactor).toBe('enrol-link');
  });

  it('a session from the private address does not carry over: the public address wants its own sign-in', async () => {
    h = await publicApp();
    const o = await h.addAccount('owner', { owner: true });
    await h.sessions.publicAccess.evaluate();
    const login = await h.app.inject({ method: 'POST', url: '/v1/login', payload: { username: 'owner', password: o.password }, headers: { 'x-forwarded-proto': 'https' } });
    const jar = new Jar();
    const pair = String(login.headers['set-cookie']).split(';')[0]!;
    jar.cookies.set(pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1));
    expect(pair.startsWith('__Host-hatchabot_session=')).toBe(true);
    const r = await h.pub('/v1/agents', { jar });
    expect(r.status).toBe(401);
    expect(r.json.publicSignIn).toBe(true);
  });

  it('a public session left idle ends, long before the session cookie does', async () => {
    h = await publicApp({ env: { HATCHABOT_PUBLIC_IDLE_MINUTES: '5' } });
    const m = await h.addAccount('member', { totp: true });
    await h.addAccount('owner', { owner: true });
    await h.sessions.publicAccess.evaluate();
    const jar = await h.signIn('member', m.password, { totpSecret: m.totpSecret });
    expect((await h.pub('/v1/agents', { jar })).status).toBe(200);
    const realNow = Date.now;
    try {
      Date.now = () => realNow() + 6 * 60_000;
      expect((await h.pub('/v1/agents', { jar })).status).toBe(401);
    } finally { Date.now = realNow; }
  });

  it('the pass is bound to its session and cannot be forged or moved to another', async () => {
    h = await publicApp();
    const o = await h.addAccount('owner', { owner: true });
    const m = await h.addAccount('member');
    await h.sessions.publicAccess.evaluate();
    const ownerJar = await h.signIn('owner', o.password, { totpSecret: o.totpSecret });
    const memberJar = await h.signIn('member', m.password);
    // The attack the binding is for: someone with an account of their own and
    // their own second factor (given), and the OWNER's password but not the
    // owner's second factor, puts their own pass beside the owner's session.
    const mallory = await h.addAccount('mallory', { totp: true });
    const malloryJar = await h.signIn('mallory', mallory.password, { totpSecret: mallory.totpSecret });
    const stolen = new Jar();
    await h.pub('/v1/login', { body: { username: 'owner', password: o.password }, jar: stolen }); // password only
    const mixed = new Jar();
    mixed.cookies.set('__Host-hatchabot_session', stolen.cookies.get('__Host-hatchabot_session')!);
    mixed.cookies.set(PASS_COOKIE, malloryJar.cookies.get(PASS_COOKIE)!);
    const r = await h.pub('/v1/agents', { jar: mixed });
    expect(r.status).toBe(401);
    expect(r.json.publicSignIn).toBe(true); // the pass is not this session's: not even "second factor wanted"
    // …and a member's session with the owner's pass is no session of the owner's.
    const mixed2 = new Jar();
    mixed2.cookies.set('__Host-hatchabot_session', memberJar.cookies.get('__Host-hatchabot_session')!);
    mixed2.cookies.set(PASS_COOKIE, ownerJar.cookies.get(PASS_COOKIE)!);
    expect((await h.pub('/v1/agents', { jar: mixed2 })).status).toBe(401);
    // A pass with its second-factor time edited: the signature no longer matches.
    const forged = new Jar();
    forged.cookies.set('__Host-hatchabot_session', ownerJar.cookies.get('__Host-hatchabot_session')!);
    const parts = ownerJar.cookies.get(PASS_COOKIE)!.split('.');
    parts[4] = String(Date.now());
    forged.cookies.set(PASS_COOKIE, parts.join('.'));
    expect((await h.pub('/v1/agents', { jar: forged })).status).toBe(401);
  });

  it('cookies at the public address are __Host-, Secure, HttpOnly, SameSite=Strict whatever the headers say', async () => {
    h = await publicApp();
    const m = await h.addAccount('member');
    await h.addAccount('owner', { owner: true });
    await h.sessions.publicAccess.evaluate();
    // No X-Forwarded-Proto at all: a plain-http cookie would be handed out if the header decided.
    const r = await h.pub('/v1/login', { body: { username: 'member', password: m.password }, headers: { 'x-forwarded-proto': '' } });
    const cookies = r.res.headers.getSetCookie();
    expect(cookies.length).toBeGreaterThanOrEqual(3);
    for (const c of cookies.filter((x) => !/Max-Age=0/i.test(x))) {
      expect(c).toMatch(/^__Host-/);
      expect(c).toMatch(/; Secure/i);
      expect(c).toMatch(/; HttpOnly/i);
      expect(c).toMatch(/; SameSite=Strict/i);
    }
  });

  it('answers carry HSTS, a content security policy, no-sniff, no referrer, and frame-ancestors', async () => {
    h = await publicApp();
    await h.addAccount('owner', { owner: true });
    await h.sessions.publicAccess.evaluate();
    const r = await h.pub('/');
    expect(r.res.headers.get('strict-transport-security')).toMatch(/max-age=\d+/);
    const csp = r.res.headers.get('content-security-policy')!;
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("frame-ancestors 'self'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).not.toMatch(/script-src[^;]*https?:/); // accounts mode: no script from anywhere else
    expect(csp).not.toMatch(/script-src[^;]*'unsafe-inline'/); // nor an inline one (HB-0812)
    expect(r.res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(r.res.headers.get('referrer-policy')).toBe('no-referrer');
    // The app policy also protects the private address; transport headers remain public-only.
    const priv = await h.app.inject({ url: '/' });
    expect(priv.headers['strict-transport-security']).toBeUndefined();
    expect(priv.headers['content-security-policy']).toBe(csp);
    expect(priv.headers['cross-origin-opener-policy']).toBeUndefined();
  });
});

describe('the public listener: the visitor\'s address (HB-0057)', () => {
  it('says once, in the log, when requests come without X-Forwarded-For', async () => {
    h = await publicApp();
    await h.addAccount('owner', { owner: true });
    await h.sessions.publicAccess.evaluate();
    const warned: string[] = [];
    const real = h.app.log.warn.bind(h.app.log);
    h.app.log.warn = ((o: unknown, msg?: string) => { warned.push(String(msg ?? o)); return real(o as never, msg as never); }) as never;
    await h.pub('/');
    expect(warned.filter((m) => m === 'public.no_client_address')).toHaveLength(0);
    await h.pub('/', { headers: { 'x-forwarded-for': '' } });
    await h.pub('/', { headers: { 'x-forwarded-for': '' } });
    expect(warned.filter((m) => m === 'public.no_client_address')).toHaveLength(1);
  });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const raw = (port: number, text: string | Buffer, waitMs = 700): Promise<string> => new Promise((resolve) => {
  const s = connect(port, '127.0.0.1', () => s.write(text));
  let out = ''; s.on('data', (d) => { out += d.toString(); }); s.on('error', () => {});
  s.on('close', () => resolve(out));
  setTimeout(() => { s.destroy(); resolve(out); }, waitMs);
});

describe('before sign-in, the public address reads almost nothing', () => {
  it('a large body is refused by its declared length, whatever its content type; a body with no length is refused', async () => {
    h = await publicApp({ fullRoutes: true });
    await h.addAccount('owner', { owner: true });
    await h.sessions.publicAccess.evaluate();
    const post = (headers: Record<string, string>, body: Buffer | string) => fetch(`http://127.0.0.1:${h!.port}/v1/login`, { method: 'POST', headers: { 'x-forwarded-for': '203.0.113.9', ...headers }, body });
    // Stricter than the private address, which reads a megabyte on a route that takes no file (HB-1688).
    expect((await post({ 'content-type': 'application/octet-stream' }, Buffer.alloc(300 * 1024, 0x41))).status).toBe(413);
    expect((await post({ 'content-type': 'application/json' }, JSON.stringify({ username: 'x', password: 'y'.repeat(300 * 1024) }))).status).toBe(413);
    // Never read at all: the answer comes although the body is never sent.
    const lied = await raw(h.port, `POST /v1/login HTTP/1.1\r\nHost: ${PUBLIC_HOST}\r\nContent-Type: application/octet-stream\r\nContent-Length: 250000000\r\n\r\n`);
    expect(lied).toMatch(/^HTTP\/1\.1 413/);
    const chunked = await raw(h.port, `POST /v1/login HTTP/1.1\r\nHost: ${PUBLIC_HOST}\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n`);
    expect(chunked).toMatch(/^HTTP\/1\.1 411/);
    // A normal sign-in is untouched, and the private address keeps its own limits.
    expect((await h.pub('/v1/login', { body: { username: 'nobody', password: 'wrong' } })).status).toBe(401);
    const priv = await h.app.inject({ method: 'POST', url: '/v1/login', headers: { 'content-type': 'application/octet-stream' }, payload: Buffer.alloc(300 * 1024, 0x41) });
    expect(priv.statusCode).not.toBe(413);
    // …which are its megabyte, before sign-in too: it held up to the Files cap for a route that takes no file (HB-1688).
    for (const type of ['application/octet-stream', 'application/x-made-up']) {
      const large = await h.app.inject({ method: 'POST', url: '/v1/login', headers: { 'content-type': type }, payload: Buffer.alloc(2 * 1024 * 1024, 0x41) });
      expect([large.statusCode, type]).toEqual([413, type]);
    }
  }, 30_000);

  it('an address the router cannot decode gets a bare 400 and never reaches the app', async () => {
    h = await publicApp();
    await h.addAccount('owner', { owner: true });
    await h.sessions.publicAccess.evaluate();
    const bad = await raw(h.port, `GET /%zz HTTP/1.1\r\nHost: ${PUBLIC_HOST}\r\n\r\n`);
    expect(bad).toMatch(/^HTTP\/1\.1 400/);
    expect(bad).not.toContain('FST_ERR');
  });

  it('/v1/config tells a stranger what the sign-in screen needs and no more', async () => {
    h = await publicApp({ fullRoutes: true, env: { HATCHABOT_PUBLIC_URL: 'https://box.example.com', HATCHABOT_NOTICE: 'Maintenance on Sunday' } });
    await h.addAccount('owner', { owner: true });
    await h.sessions.publicAccess.evaluate();
    const pub = (await h.pub('/v1/config')).json;
    expect(pub).toMatchObject({ authMode: 'accounts', publicAddress: true, needsSetup: false });
    for (const k of ['appUrl', 'notice', 'maxAgentsPerAccount', 'rebuildConcurrency', 'setupCodeRequired']) expect(pub, k).not.toHaveProperty(k);
    const priv = (await h.app.inject({ url: '/v1/config' })).json();
    expect(priv).toHaveProperty('rebuildConcurrency');
    expect(priv.notice).toBe('Maintenance on Sunday');
  });
});

describe('open sockets do not outlive public access', () => {
  /** The app's end of each console socket the public listener handed on. */
  let ends: import('node:net').Socket[] = [];
  const echo = (app: import('fastify').FastifyInstance) => {
    ends = [];
    app.server.on('upgrade', (req, socket: import('node:net').Socket, head) => {
      ends.push(socket);
      acceptConsoleEcho(req, socket, head);
    });
  };
  const open = (port: number) => openConsoleEcho(port, '/v1/agents/a1/ui/', { host: 'x' });

  it('a console socket is dropped the moment a safeguard goes off', async () => {
    h = await publicApp({ extra: echo });
    await h.addAccount('owner', { owner: true });
    await h.sessions.publicAccess.evaluate();
    const { alive, state } = await open(h.port);
    expect(state.upgraded).toBe(true);
    expect(await alive()).toBe(true);
    h.sessions.publicAccess.setProbes({ autoUpgrade: async () => ({ ok: false, why: 'the timer was removed' }) });
    await h.sessions.publicAccess.evaluate();
    // Dropped by the evaluation itself, not later: its end is destroyed when evaluate() answers.
    expect(ends.map((e) => e.destroyed)).toEqual([true]);
    await until('the browser to see the console socket close', () => state.closed);
  });

  it('turning public access off finishes at once with a socket open, and closes it', async () => {
    h = await publicApp({ extra: echo });
    await h.addAccount('owner', { owner: true });
    await h.sessions.publicAccess.evaluate();
    const { state } = await open(h.port);
    expect(state.upgraded).toBe(true);
    const done = await Promise.race([h.sessions.publicAccess.stopListener().then(() => 'stopped'), sleep(3000).then(() => 'hung')]);
    expect(done).toBe('stopped');
    // Nothing answers on its port. Asked at once: the listener held the port until now, and once it is
    // free another test file's app can choose it and answer there (HB-1495).
    await expect(fetch(`http://127.0.0.1:${h.port}/healthz`)).rejects.toThrow();
    expect(ends.map((e) => e.destroyed)).toEqual([true]);
    await until('the browser to see the console socket close', () => state.closed);
  });

  it('a sign-in used only for a socket is recorded and announced like any other', async () => {
    const sent: string[] = [];
    h = await publicApp({ probes: { telegram: async (to) => { sent.push(to); return true; } }, extra: (app, _store, sessions) => {
      app.server.on('upgrade', (req, socket) => {
        const p = sessions.principalFromCookieHeader(req.headers.cookie, true);
        if (!p || sessions.publicAccess.refuseSession(req, p.ownerId)) { socket.destroy(); return; }
        socket.end('HTTP/1.1 101 Switching Protocols\r\n\r\n');
      });
    } });
    const owner = await h.addAccount('owner', { owner: true });
    const m = await h.addAccount('member');
    await h.sessions.publicAccess.evaluate();
    // Who can use a sign-in for a socket and nothing else: a chat-only guest the owner lets in without a second factor.
    process.env.HATCHABOT_PUBLIC_GUESTS_WITHOUT_SECOND_FACTOR = '1';
    h.store.insertAgent({ id: 'a1', ownerId: owner.id, name: 'Kitchen', slug: 'kitchen', state: 'RUNNING', aiProfileId: 'p1', hostId: 'host-local', persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now' } as never);
    h.store.insertMembership({ id: 'm1', agentId: 'a1', userId: m.id, role: 'member', status: 'active', webChat: true } as never);
    const jar = new Jar();
    await h.pub('/v1/login', { body: { username: 'member', password: m.password }, jar });
    const answer = await raw(h.port, `GET /v1/agents/a1/ui/ HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nCookie: ${jar.header()}\r\n\r\n`);
    expect(answer).toContain('101');
    expect(h.store.listSecurityLog().find((e) => e.kind === 'public.signin')).toMatchObject({ ownerId: m.id });
    expect(sent.sort()).toEqual([m.id, owner.id].sort());
  });
});

describe('smaller things', () => {
  it('the public pass and the device cookie are among the cookies never forwarded to an agent\'s gateway', () => {
    for (const name of ['__Host-hatchabot_session', 'hatchabot_session', '__Host-hatchabot_pub', '__Host-hatchabot_factor', '__Host-hatchabot_device']) expect(SESSION_COOKIE_NAME.test(name), name).toBe(true);
    for (const name of ['openclaw_session', 'hatchabot_sessionx', 'theme']) expect(SESSION_COOKIE_NAME.test(name), name).toBe(false);
  });

  it('Funnel pointed at the private port is seen whatever name the target uses, and another machine on that port number is not (HB-2181); unreadable fails while public access is on', () => {
    const st = (proxy: string) => parseFunnelStatus(JSON.stringify({ AllowFunnel: { 'box.example.com:443': true }, Web: { 'box.example.com:443': { Handlers: { '/': { Proxy: proxy } } } } })).entries[0]!;
    // Each address this machine has; and those it may have without an interface that shows them (its tailnet address, a Docker network's).
    const own = Object.values(networkInterfaces()).flat().filter((nic) => nic?.family === 'IPv4').map((nic) => `http://${nic!.address}:8080`);
    for (const target of [...own, 'http://127.0.0.1:8080', 'http://localhost:8080', 'http://0.0.0.0:8080', 'http://100.64.0.1:8080/', 'http://172.31.255.1:8080', 'https+insecure://box:8080', 'http://[::1]:8080', 'http://[::ffff:127.0.0.1]:8080', '8080']) expect(targetsPort(st(target), 8080), target).toBe(true);
    for (const target of ['http://127.0.0.1:18080', 'http://127.0.0.1:808', 'http://127.0.0.1:8092']) expect(targetsPort(st(target), 8080), target).toBe(false);
    // Another machine's address, on the same port number (HB-2181): told by this one's own. As it boots none is on a network
    // yet, and its own address is not listed either: undecided, so still counted.
    const others = ['http://192.0.2.50:8080', 'tcp://192.0.2.50:8080', 'http://[2001:db8::50]:8080'], nic = (address: string, internal = false) => [{ address, internal }] as never;
    const listed = vi.spyOn(os, 'networkInterfaces');
    try {
      const boot = { lo: nic('127.0.0.1', true), docker0: nic('172.17.0.1'), wlan0: nic('fe80::50') };
      for (const [cards, seen] of [[{ ...boot, eth0: nic('192.0.2.20') }, false], [boot, true], [{}, true]] as const) {
        listed.mockReturnValue(cards); syncBuiltinESMExports();
        for (const target of others) expect(targetsPort(st(target), 8080), `${target} ${Object.keys(cards)}`).toBe(seen);
        for (const target of ['http://172.20.0.5:8080', 'http://[fd7a:115c:a1e0::5]:8080']) expect(targetsPort(st(target), 8080), target).toBe(true);
      }
    } finally { listed.mockRestore(); syncBuiltinESMExports(); }
    const facts = { authMode: 'accounts', managed: false, admins: [{ id: 'a', name: 'o', totp: 1, passkeyRpIds: [] }], invitedOnly: true, ownerHeader: false,
      ports: { main: 8080, public: 8092, ops: 8091, embed: 8093 }, autoUpgrade: { ok: true }, loginFailLimit: 10 };
    expect(failingSafeguards(evaluateSafeguards({ ...facts, funnelOnPrivatePort: undefined, publicOn: true })).map((c) => c.id)).toEqual(['separate-listener']);
    expect(failingSafeguards(evaluateSafeguards({ ...facts, funnelOnPrivatePort: undefined, publicOn: false }))).toEqual([]); // before it is on, "not known" is not a refusal
    expect(failingSafeguards(evaluateSafeguards({ ...facts, funnelOnPrivatePort: false, publicOn: true }))).toEqual([]);
  });
});

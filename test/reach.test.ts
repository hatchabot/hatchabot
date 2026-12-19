import Database from 'better-sqlite3';
import { Store } from '../src/store/store.js';
import { execFileSync } from 'node:child_process';
import { applyLegacyEnv } from '../src/config/legacyEnv.js';
import { clearLiveSettings } from '../src/config/liveSettings.js';
import { envSettings } from '../src/config/envCatalog.js';
import { agentRow, giveWebChat } from './helpers/publicWorld.js';
import { foreignRequest } from '../src/api/requestOrigin.js';
import { publicConfig } from '../src/api/safeguards.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type AddressInfo } from 'node:net';
import { freePort, Jar, publicApp, type PublicApp } from './helpers/publicApp.js';
import { deferred } from './helpers/agentRoutesWorld.js';
import { SHIM_DNS, tailscaleShim, type Shim } from './helpers/tailscaleShim.js';
import { turnOn as switchOn } from './helpers/publicWorld.js';
import * as proxyListener from '../src/api/proxyListener.js';
import * as opsServer from '../src/ops/opsServer.js';
import * as tailnet from '../src/ops/tailnet.js';
import { publicIntentPath, readPublicIntent, writePublicIntent } from '../src/ops/publicIntent.js';
import { autoUpgradeStatus } from '../src/ops/autoUpgrade.js';
import { publicAccessFacts, publicAccessLines } from '../src/doctor.js';
import inject from 'light-my-request';
import { markPublicSocket } from '../src/api/trust.js';
import * as switchNote from '../src/ops/publicIntent.js';
import * as publicSettings from '../src/ops/publicSettings.js';
import { activeValues } from '../src/config/envFile.js';
import { enableServe, funnelOff, funnelOn, funnelPreflight, parseFunnelStatus, targetsPort } from '../src/ops/tailnet.js';

/**
 * "Reach it from anywhere": the switch, end to end, against a stand-in for
 * the tailscale command (test/helpers/tailscaleShim.ts). Nothing here can
 * reach this machine's real Tailscale: HATCHABOT_TAILSCALE_BIN is the only
 * binary the module runs when it is set, and without it every changing
 * command refuses under a test runner.
 */
// Every test here starts the whole app and runs a stand-in command several times: five seconds is not enough on a busy machine.
vi.setConfig({ testTimeout: 30_000 });
let h: PublicApp | undefined;
let shim: Shim;
let dir: string;
let envFile: string;
let fixtureDb: Database.Database | undefined;

const markUnlink = vi.hoisted(() => ({ check: undefined as ((path: string) => void) | undefined }));
vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, unlinkSync(path: string) { markUnlink.check?.(path); fs.unlinkSync(path); } };
});

beforeEach(() => {
  // These injected routes have no running management server to assign an ephemeral port.
  vi.stubEnv('HATCHABOT_OPS_PORT', '39011');
  shim = tailscaleShim();
  dir = mkdtempSync(join(tmpdir(), 'hb-reach-'));
  envFile = join(dir, '.env');
  writeFileSync(envFile, 'HATCHABOT_AUTH=accounts\nHATCHABOT_SECRET_KEY=x\n');
});
afterEach(async () => {
  markUnlink.check = undefined;
  vi.restoreAllMocks();
  await h?.close(); h = undefined;
  vi.unstubAllEnvs();
  fixtureDb?.close(); fixtureDb = undefined;
  shim.cleanup();
  rmSync(dir, { recursive: true, force: true });
});

const start = async (env: Record<string, string> = {}, probes = {}, port?: 0, store?: Store) => {
  h = await publicApp({
    off: true, fullRoutes: true, probes, port, store,
    env: { HATCHABOT_TAILSCALE_BIN: shim.bin, HATCHABOT_ENV_FILE: envFile, HATCHABOT_PUBLIC_ACCESS_URL: '', HATCHABOT_PUBLIC_URL: `https://${SHIM_DNS}`, ...env },
  });
  const owner = await h.addAccount('owner', { owner: true });
  const login = await h.app.inject({ method: 'POST', url: '/v1/login', payload: { username: 'owner', password: owner.password } });
  const cookie = String(login.headers['set-cookie']).split(';')[0]!;
  const call = (method: string, url: string, payload?: unknown, c = cookie) => h!.app.inject({ method: method as 'GET', url, headers: { cookie: c }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  return { h, owner, call };
};
const envNow = () => activeValues(readFileSync(envFile, 'utf8'));
/**
 * Turned on, or the test fails saying which of the route's refusals it was (HB-0855). On another
 * port if something took the one start() chose: nothing held it meanwhile (HB-1495).
 */
const turnOn = async (call: Awaited<ReturnType<typeof start>>['call']) => {
  const r = await switchOn({ h: h!, call });
  expect(r.statusCode, r.body).toBe(200);
  return r;
};
const changing = () => shim.calls().filter((c) => c[0] === 'funnel' && c[1] !== 'status');

describe('Off on a shared Funnel port (HB-1853)', () => {
  beforeEach(() => { vi.spyOn(publicSettings, 'verifyPublicSettingsOff').mockResolvedValue(); });

  it.each(['foreground', 'other DNS name'])('leaves mounts the node command cannot address (%s)', async kind => {
    const { h, call } = await start({}, {}, 0);
    const hp = SHIM_DNS + ':8443';
    const foreign = kind === 'foreground' ? hp : 'old.example.com:8443';
    // A sibling on the published name leaves its TCP listener in use if the root comes off.
    const owned = { Handlers: {
      '/': { Proxy: 'http://127.0.0.1:' + h.sessions.publicAccess.config().port },
      '/other': { Text: 'fixture' },
    } };
    const privateWeb = { [hp]: { Handlers: { '/': { Text: 'private fixture' } } } };
    const publicEntry = { AllowFunnel: { [foreign]: true }, Web: { [foreign]: owned } };
    const config = kind === 'foreground' ? { Web: privateWeb, Foreground: { session: publicEntry } }
      : { ...publicEntry, Web: { ...privateWeb, ...publicEntry.Web } };
    shim.setConfig(config);
    const off = await call('POST', '/v1/public-access/off');
    expect(off.statusCode).toBe(409);
    expect(changing()).toEqual([]);
    expect(shim.config()).toEqual(config);
  });

  it('leaves even the configured port alone if its listing cannot be read', async () => {
    const { call } = await start({}, {}, 0);
    writeFileSync(join(shim.dir, 'serve.json'), 'unreadable');
    expect((await call('POST', '/v1/public-access/off')).statusCode).toBe(409);
    expect(changing()).toEqual([]);
    expect(readPublicIntent(envFile)).toBeDefined();
  });

  it('removes a matching raw TCP forward using its TCP port', async () => {
    const { h, call } = await start({}, {}, 0);
    const hp = SHIM_DNS + ':443';
    shim.setConfig({ AllowFunnel: { [hp]: true }, TCP: { 443: { TCPForward: '127.0.0.1:' + h.sessions.publicAccess.config().port } } });
    expect((await call('POST', '/v1/public-access/off')).statusCode).toBe(200);
    expect(changing()).toEqual([['funnel', '--tcp=443', 'off']]);
    expect(shim.config().AllowFunnel).toEqual({});
  });

  it.each(['elsewhere.example.com', 'localhost'])('leaves a forward whose upstream host is unknown even when its port matches (%s)', async host => {
    const { h, call } = await start({}, {}, 0);
    const { port, funnelPort } = h.sessions.publicAccess.config();
    const hp = SHIM_DNS + ':' + funnelPort;
    const remote = { '/elsewhere': { Proxy: 'http://' + host + ':' + port } };
    shim.setConfig({ AllowFunnel: { [hp]: true }, Web: { [hp]: { Handlers: {
      ...remote, '/local': { Proxy: 'http://127.0.0.1:' + port },
    } } } });
    expect((await call('POST', '/v1/public-access/off')).statusCode).toBe(409);
    expect(shim.config().Web?.[hp]?.Handlers).toEqual(remote);
    expect(changing()).toEqual([['funnel', '--https=' + funnelPort, '--set-path=/local', 'off']]);
  });

  it('checks the listener address when another service uses the same port', async () => {
    const { h, call } = await start({}, {}, 0);
    const { port } = h.sessions.publicAccess.config();
    const hp = SHIM_DNS + ':8443';
    const sibling = { '/other': { Proxy: 'http://127.0.0.2:' + port } };
    shim.setConfig({ AllowFunnel: { [hp]: true }, Web: { [hp]: { Handlers: {
      ...sibling, '/app': { Proxy: 'http://127.0.0.1:' + port },
    } } } });
    expect((await call('POST', '/v1/public-access/off')).statusCode).toBe(200);
    expect(changing()).toEqual([['funnel', '--https=8443', '--set-path=/app', 'off']]);
    expect(shim.config().Web?.[hp]?.Handlers).toEqual(sibling);
  });

  it.each(['old node', 'foreground'])('doctor explains an unaddressable private mount (%s)', async kind => {
    await start({}, {}, 0);
    const hp = SHIM_DNS + ':8443';
    const old = kind === 'old node' ? 'old.example.com:8443' : hp;
    const current = { AllowFunnel: { [hp]: true }, Web: { [hp]: { Handlers: { '/app': { Text: 'fixture' } } } } };
    const privateEntry = { AllowFunnel: { [old]: true }, Web: { [old]: { Handlers: { '/app': { Proxy: 'http://127.0.0.1:8094' } } } } };
    shim.setConfig(kind === 'foreground' ? { ...current, Foreground: { session: privateEntry } }
      : { AllowFunnel: { ...current.AllowFunnel, ...privateEntry.AllowFunnel }, Web: { ...current.Web, ...privateEntry.Web } });
    const facts = await publicAccessFacts({}, join(dir, 'missing'), 8080, {
      autoUpgrade: async () => ({ ok: true }), envPath: envFile,
    });
    const fail = publicAccessLines(facts).find(line => line.text.includes('PRIVATE port'));
    expect(fail?.fix).toMatch(kind === 'foreground' ? /foreground/i : /node name/i);
    expect(fail?.fix).not.toContain('--set-path');
    expect(changing()).toEqual([]);
  });

  it('keeps targeted verification pending when the listener binding is unknown', async () => {
    await start({}, {}, 0);
    const hp = SHIM_DNS + ':8443';
    const cfg = { AllowFunnel: { [hp]: true }, Web: { [hp]: { Handlers: { '/app': { Proxy: 'http://127.0.0.1:8091' } } } } };
    shim.setConfig(cfg);
    expect(await funnelOff(8091, 8443, { onlyTargeting: true, bindings: [{ port: 8091 }] }))
      .toMatchObject({ ok: false, command: 'hatchabot reach off', error: expect.stringContaining('unconfirmed listener address') });
    expect(changing()).toEqual([]);
    expect(shim.config()).toEqual(cfg);
  });

  it('takes back a private forward on the recorded HTTPS port and keeps its sibling', async () => {
    const { h, call } = await start({}, {}, 0);
    const { port, funnelPort } = h.sessions.publicAccess.config();
    writePublicIntent({ port, funnelPort }, envFile);
    const hp = SHIM_DNS + ':' + funnelPort;
    const other = { '/app': { Proxy: 'http://localhost:3000' } };
    const proxy = h.sessions.publicAccess.privatePorts().proxy;
    shim.setConfig({ AllowFunnel: { [hp]: true }, Web: { [hp]: { Handlers: {
      ...other, '/': { Proxy: 'http://127.0.0.1:' + proxy },
    } } } });
    expect((await call('POST', '/v1/public-access/off')).statusCode).toBe(200);
    expect(shim.config().Web?.[hp]?.Handlers).toEqual(other);
    expect(shim.config().AllowFunnel).toEqual({ [hp]: true });
  });

  it.each([
    [true, 'empty'], [false, 'empty'], [true, 'unknown handler'], [false, 'unknown handler'],
  ] as const)('checks an unidentifiable published entry according to whether On reached Funnel (beforeFunnel=%s, %s)', async (beforeFunnel, shape) => {
    const { h } = await start({}, {}, 0);
    const { port, funnelPort } = h.sessions.publicAccess.config();
    writePublicIntent({ port, funnelPort, ...(beforeFunnel ? { beforeFunnel } : {}) }, envFile);
    const hp = SHIM_DNS + ':' + funnelPort;
    const config = { AllowFunnel: { [hp]: true }, ...(shape === 'empty' ? {} : {
      Web: { [hp]: { Handlers: { '/app': {}, '/note': { Text: 'fixture' } } } },
    }) };
    shim.setConfig(config);
    const recovery = await h.routes!.recoverPublicAccess('status');
    if (beforeFunnel) expect(recovery).toEqual({ rolledBack: true });
    else expect(recovery).toMatchObject({ blockPrivate: true });
    expect(changing()).toEqual([]);
    expect(shim.config()).toEqual(config);
    expect(!!readPublicIntent(envFile)).toBe(!beforeFunnel);
  });

  it.each(['Off', 'leftover'])('%s removes each matching mount and keeps the other handlers published', async mode => {
    const { h, call } = await start({}, {}, 0);
    const hp = SHIM_DNS + ':8443';
    const mine = { Proxy: 'http://127.0.0.1:' + h.sessions.publicAccess.config().port };
    const other = { '/other/': { Proxy: 'http://localhost:3000' }, '/note': { Text: 'fixture' } };
    const rest = { AllowFunnel: { [hp]: true }, TCP: { 8443: { HTTPS: true } } };
    shim.setConfig({ ...rest, Web: { [hp]: { Handlers: { '/': mine, ...other, '/chat/': mine } } } });
    if (mode === 'Off') {
      const off = await call('POST', '/v1/public-access/off');
      expect(off.statusCode, off.body).toBe(200);
    } else {
      expect(await h.routes!.recoverPublicAccess('startup')).toEqual({ leftoverRemoved: true });
    }
    expect(shim.config()).toEqual({ ...rest, Web: { [hp]: { Handlers: other } } });
    expect(changing()).toEqual([
      ['funnel', '--https=8443', '--set-path=/', 'off'],
      ['funnel', '--https=8443', '--set-path=/chat/', 'off'],
    ]);
  });

  it.each(['ordinary Off', 'Off with an unfinished On', 'database-only retry'] as const)('keeps a private publication on another port held during %s', async mode => {
    const { h, call } = await start({}, {}, 0);
    const { port, funnelPort } = h.sessions.publicAccess.config();
    const hp = SHIM_DNS + ':443';
    const privateMount = { '/private': { Proxy: 'http://127.0.0.1:' + h.sessions.publicAccess.privatePorts().proxy } };
    if (mode === 'Off with an unfinished On') writePublicIntent({ port, funnelPort, beforeFunnel: true }, envFile);
    const publicMount = mode !== 'database-only retry' ? { '/app': { Proxy: 'http://127.0.0.1:' + port } } : {};
    shim.setConfig({ AllowFunnel: { [hp]: true }, Web: { [hp]: { Handlers: { ...publicMount, ...privateMount } } } });
    if (mode === 'database-only retry') {
      switchNote.keepCleanupRecord(h.store.publicCleanup, [{ port, funnelPort, verified: true }]);
      expect(await h.routes!.recoverPublicAccess('startup')).toMatchObject({ blockPrivate: true });
      expect(switchNote.readCleanupRecord(h.store.publicCleanup)).toBeDefined();
    } else {
      expect((await call('POST', '/v1/public-access/off')).statusCode).toBe(409);
      expect(readPublicIntent(envFile)?.verifyPrivate).toBe(true);
    }
    expect(shim.config().Web?.[hp]?.Handlers).toEqual(privateMount);
  });

  it('retains an unreadable database fallback while a private forward survives', async () => {
    const { h } = await start({}, {}, 0);
    h.store.publicCleanup.keepPublicCleanup('incomplete', new Date().toISOString());
    const hp = SHIM_DNS + ':443';
    const cfg = { AllowFunnel: { [hp]: true }, Web: { [hp]: { Handlers: {
      '/private': { Proxy: 'http://127.0.0.1:' + h.sessions.publicAccess.privatePorts().proxy },
    } } } };
    shim.setConfig(cfg);
    expect(await h.routes!.recoverPublicAccess('startup')).toMatchObject({ blockPrivate: true, warning: expect.stringContaining('EINVAL') });
    expect(h.store.publicCleanup.publicCleanup()?.targets).toBe('incomplete');
    expect(shim.config()).toEqual(cfg);
    expect(changing()).toEqual([]);
  });

  it('uses the database when an existing before-Funnel note cannot keep private verification', async () => {
    const { h, call } = await start({}, {}, 0);
    const { port, funnelPort } = h.sessions.publicAccess.config();
    writePublicIntent({ port, funnelPort, beforeFunnel: true }, envFile);
    vi.spyOn(switchNote, 'writePublicIntent').mockImplementation(() => {
      throw Object.assign(new Error('fixture settings directory is read-only'), { code: 'EACCES' });
    });
    const hp = SHIM_DNS + ':443';
    shim.setConfig({ AllowFunnel: { [hp]: true }, Web: { [hp]: { Handlers: {
      '/private': { Proxy: 'http://127.0.0.1:' + h.sessions.publicAccess.privatePorts().proxy },
    } } } });
    expect((await call('POST', '/v1/public-access/off')).statusCode).toBe(409);
    expect(readPublicIntent(envFile)?.verifyPrivate).toBeUndefined();
    expect(switchNote.readCleanupRecord(h.store.publicCleanup)).toBeDefined();
    expect(await h.routes!.recoverPublicAccess('startup')).toMatchObject({ blockPrivate: true });
    expect(changing()).toEqual([]);
  });

  it.each(['both main addresses', 'shared management port', 'assigned management port', 'uncertain dual stack'])('uses the actual listener bindings (%s)', async mode => {
    const port = 39011;
    const v4 = { port, address: '127.0.0.1', family: 'IPv4' };
    const v6 = { port, address: '::1', family: 'IPv6' };
    const create = opsServer.createOpsListener;
    const ops = { port: mode === 'assigned management port' ? 39012 : port, address: '127.0.0.2' };
    vi.spyOn(opsServer, 'createOpsListener').mockImplementation(handlers => ({ ...create(handlers), binding: () => ops }));
    vi.stubEnv('PORT', String(port));
    vi.stubEnv('HATCHABOT_OPS_PORT', mode === 'assigned management port' ? '0' : String(port));
    vi.stubEnv('HATCHABOT_OPS_BIND', ops.address);
    const { h, call } = await start({}, {}, 0);
    const primary = mode === 'uncertain dual stack' ? { ...v6, address: '::' } : mode === 'both main addresses' ? v6 : v4;
    vi.spyOn(h.app.server, 'address').mockReturnValue(primary);
    vi.spyOn(h.app, 'addresses').mockReturnValue(mode === 'both main addresses' ? [v4, primary] : [primary]);
    const hp = SHIM_DNS + ':8443';
    const target = mode === 'assigned management port' ? ops : v4;
    const cfg = { AllowFunnel: { [hp]: true }, Web: { [hp]: { Handlers: {
      '/app': { Proxy: 'http://' + target.address + ':' + target.port }, '/other': { Text: 'fixture' },
    } } } };
    shim.setConfig(cfg);
    const off = await call('POST', '/v1/public-access/off');
    if (mode === 'uncertain dual stack') {
      expect(off.statusCode).toBe(409);
      expect(readPublicIntent(envFile)?.verifyPrivate).toBe(true);
      expect(shim.config()).toEqual(cfg);
    } else {
      expect(off.statusCode, off.body).toBe(200);
      expect(changing()).toEqual([['funnel', '--https=8443', '--set-path=/app', 'off']]);
    }
  });

  it('a status retry uses the assigned main and management ports to release a restored sibling', async () => {
    const create = opsServer.createOpsListener;
    const management = { port: 39012, address: '127.0.0.1' };
    vi.spyOn(opsServer, 'createOpsListener').mockImplementation(handlers => ({ ...create(handlers), binding: () => management }));
    vi.stubEnv('HATCHABOT_OPS_PORT', '0');
    const { h, call } = await start({}, {}, 0);
    const api = h.sessions.publicAccess;
    vi.spyOn(api, 'privatePorts').mockReturnValue({ ...api.privatePorts(), main: 0, ops: 0 });
    vi.spyOn(h.app, 'addresses').mockReturnValue([{ port: 39013, address: '127.0.0.1', family: 'IPv4' }]);
    const { port, funnelPort } = api.config();
    writePublicIntent({ port, funnelPort, verifyPrivate: true }, envFile);
    const hp = SHIM_DNS + ':443';
    const pointAt = (port: number) => shim.setConfig({ AllowFunnel: { [hp]: true }, Web: { [hp]: { Handlers: {
      '/other': { Proxy: 'http://127.0.0.1:' + port },
    } } } });
    for (const assigned of [39013, management.port]) {
      pointAt(assigned);
      expect((await call('GET', '/v1/public-access')).json().recovered).toMatchObject({ blockPrivate: true });
    }
    pointAt(39004);
    expect((await call('GET', '/v1/public-access')).json().recovered).toEqual({ rolledBack: true });
    expect(readPublicIntent(envFile)).toBeUndefined();
    expect(changing()).toEqual([]);
  });

  it('leaves the mount of a service occupying the failed proxy binding', async () => {
    const { h, call } = await start({}, {}, 0);
    const port = h.sessions.publicAccess.privatePorts().proxy;
    vi.spyOn(proxyListener, 'proxyListenerState').mockReturnValue({ listening: false, port, error: 'EADDRINUSE' });
    const hp = SHIM_DNS + ':8443';
    const cfg = { AllowFunnel: { [hp]: true }, Web: { [hp]: { Handlers: { '/other': { Proxy: 'http://127.0.0.1:' + port } } } } };
    shim.setConfig(cfg);
    expect((await call('POST', '/v1/public-access/off')).statusCode).toBe(409);
    expect(changing()).toEqual([]);
    expect(shim.config()).toEqual(cfg);
    expect(readPublicIntent(envFile)?.verifyPrivate).toBe(true);
    // On the next boot no proxy has attempted to bind yet. Its prospective address still belongs to the sibling.
    vi.mocked(proxyListener.proxyListenerState).mockReturnValue(undefined);
    expect(await h.routes!.recoverPublicAccess('startup', undefined, { main: 8080, proxy: port })).toMatchObject({ blockPrivate: true });
    expect(changing()).toEqual([]);
  });

  it('clears private verification for a foreground service on a distinct address', async () => {
    const { h } = await start({}, {}, 0);
    const { port, funnelPort } = h.sessions.publicAccess.config();
    writePublicIntent({ port, funnelPort, verifyPrivate: true }, envFile);
    const hp = SHIM_DNS + ':443';
    const cfg = { Foreground: { fixture: { AllowFunnel: { [hp]: true }, Web: { [hp]: { Handlers: {
      '/other': { Proxy: 'http://127.0.0.2:' + h.sessions.publicAccess.privatePorts().proxy },
    } } } } } };
    shim.setConfig(cfg);
    const facts = await publicAccessFacts({}, join(dir, 'missing'), 8080, { envPath: envFile, autoUpgrade: async () => ({ ok: true }) });
    expect(facts.privateFunnelAdvice).toBeUndefined();
    expect(facts.heldPrivateForward).toBe(false);
    expect(facts.funnel?.toPrivatePort).toBe(false);
    expect(await h.routes!.recoverPublicAccess('startup')).toEqual({ rolledBack: true });
    expect(changing()).toEqual([]);
    expect(shim.config()).toEqual(cfg);
  });

  it('keeps private verification on a status retry when a refused forward moved to another Funnel port', async () => {
    const { h, call } = await start({}, {}, 0);
    const { port, funnelPort } = h.sessions.publicAccess.config();
    writePublicIntent({ port, funnelPort, verifyPrivate: true }, envFile);
    const hp = SHIM_DNS + ':443';
    shim.setConfig({ AllowFunnel: { [hp]: true }, Web: { [hp]: { Handlers: {
      '/app': { Proxy: 'http://127.0.0.1:' + h.sessions.publicAccess.privatePorts().proxy },
      '/other': { Text: 'fixture' },
    } } } });
    shim.failOff(true);
    const status = (await call('GET', '/v1/public-access')).json();
    expect(status.recovered.warning).toMatch(/private|held-Off/i);
    expect(readPublicIntent(envFile)?.verifyPrivate).toBe(true);
    expect(shim.config().AllowFunnel).toEqual({ [hp]: true });
  });

  it('reports a refused mount removal and keeps Off held until a scoped retry succeeds', async () => {
    const { h, call } = await start({}, {}, 0);
    const hp = SHIM_DNS + ':8443';
    const other = { '/': { Proxy: 'http://localhost:3000' } };
    const config = { AllowFunnel: { [hp]: true }, Web: { [hp]: { Handlers: {
      ...other, '/app': { Proxy: 'http://127.0.0.1:' + h.sessions.publicAccess.config().port },
    } } } };
    shim.setConfig(config);
    shim.failOff(true);
    const off = await call('POST', '/v1/public-access/off');
    expect(off.statusCode).toBe(409);
    expect(off.json()).toMatchObject({ serving: false, command: 'hatchabot reach off', warning: expect.stringMatching(/mount.*separately/i) });
    expect(h.sessions.publicAccess.status().listening).toBe(false);
    expect(readPublicIntent(envFile)).toBeDefined();
    expect(changing()).toEqual([['funnel', '--https=8443', '--set-path=/app', 'off']]);
    expect(shim.config()).toEqual(config);
    shim.failOff(false);
    expect(await h.routes!.recoverPublicAccess('startup')).toEqual({ rolledBack: true });
    expect(shim.config().Web?.[hp]?.Handlers).toEqual(other);
    expect(readPublicIntent(envFile)).toBeUndefined();
  });

  it('leaves the last mount alone when another node name uses its TCP listener', async () => {
    const { h, call } = await start({}, {}, 0);
    const current = SHIM_DNS + ':8443';
    const other = 'previous.example.com:8443';
    const config = { TCP: { 8443: { HTTPS: true } }, AllowFunnel: { [current]: true }, Web: {
      [current]: { Handlers: { '/app': { Proxy: 'http://127.0.0.1:' + h.sessions.publicAccess.config().port } } },
      [other]: { Handlers: { '/other': { Text: 'tailnet only' } } },
    } };
    shim.setConfig(config);
    const off = await call('POST', '/v1/public-access/off');
    expect(off.statusCode).toBe(409);
    expect(off.json().command).toBe('hatchabot reach off');
    expect(changing()).toEqual([]);
    expect(shim.config()).toEqual(config);
  });

  it.each(['HTTPS', 'HTTP', 'legacy CLI', 'lost sibling', 'lost TCP', 'changed sibling'])('verifies the shared publication and CLI mode (%s)', async mode => {
    const { h, call } = await start({}, {}, 0);
    const hp = SHIM_DNS + ':8443';
    const protocol = mode === 'HTTP' ? 'HTTP' : 'HTTPS';
    const sibling = { '/other': { Text: 'fixture' } };
    const cfg = { AllowFunnel: { [hp]: true }, TCP: { 8443: { [protocol]: true } }, Web: { [hp]: { Handlers: {
      ...sibling, '/app': { Proxy: 'https://127.0.0.1:' + h.sessions.publicAccess.config().port },
    } } } };
    shim.setConfig(cfg);
    if (mode === 'legacy CLI') writeFileSync(join(shim.dir, 'version'), '1.50.0');
    if (mode === 'lost TCP') writeFileSync(join(shim.dir, 'drop-tcp'), '');
    if (mode === 'lost sibling') writeFileSync(join(shim.dir, 'drop-publication'), '');
    if (mode === 'changed sibling') writeFileSync(join(shim.dir, 'replace-sibling'), '');
    const off = await call('POST', '/v1/public-access/off');
    expect(off.statusCode, off.body).toBe(mode === 'HTTPS' ? 200 : 409);
    if (mode === 'HTTP' || mode === 'legacy CLI') {
      expect(changing()).toEqual([]);
      expect(shim.config()).toEqual(cfg);
    } else {
      expect(changing()).toEqual([['funnel', '--https=8443', '--set-path=/app', 'off']]);
      expect(shim.config().Web?.[hp]?.Handlers).toEqual(mode === 'changed sibling' ? { '/other': { Text: 'replacement' } } : sibling);
      if (mode === 'lost sibling' || mode === 'lost TCP' || mode === 'changed sibling') expect(off.json().warning).toMatch(/sibling.*publication|other mount.*published/i);
      else expect(shim.config().AllowFunnel).toEqual({ [hp]: true });
    }
  });

  it('reports both the settings error and the refused mount in local diagnostics', async () => {
    const { h, call } = await start({}, {}, 0);
    vi.mocked(publicSettings.verifyPublicSettingsOff).mockRejectedValueOnce(Object.assign(new Error(), { code: 'EBUSY' }));
    const log = vi.spyOn(h.app.log, 'warn');
    const hp = SHIM_DNS + ':8443';
    shim.setConfig({ AllowFunnel: { [hp]: true }, Web: { [hp]: { Handlers: {
      '/other': { Proxy: 'http://127.0.0.2:' + h.sessions.publicAccess.config().port },
      '/app': { Proxy: 'http://127.0.0.1:' + h.sessions.publicAccess.config().port },
    } } } });
    shim.failOff(true);
    const off = await call('POST', '/v1/public-access/off');
    expect(off.statusCode).toBe(409);
    expect(off.json().warning).toContain('Verify public settings (EBUSY)');
    expect(off.json().warning).toContain('Remove Funnel entry');
    expect(off.json().command).toBe('hatchabot reach off');
    expect(log).toHaveBeenCalledWith({ detail: expect.stringMatching(/\/app.*access denied: serve config denied/i) }, 'public.funnel_cleanup');
    expect(off.body).not.toMatch(/access denied|\/other|\/app/);
  });

  it.each(['repointed', 'renamed'])('checks the next mount again after a change (%s)', async change => {
    const wrapper = join(shim.dir, 'switch-mount');
    writeFileSync(wrapper, [
      '#!/bin/sh', 'dir=${0%/*}', '"$dir/tailscale" "$@" || exit $?',
      'if [ "$3" = "--set-path=/" ]; then /bin/cp "$dir/replaced.json" "$dir/serve.json"; /bin/cp "$dir/next-node.json" "$dir/status.json"; fi',
    ].join('\n'), { mode: 0o700 });
    const { h, call } = await start({ HATCHABOT_TAILSCALE_BIN: wrapper }, {}, 0);
    const { port, funnelPort } = h.sessions.publicAccess.config();
    const hp = SHIM_DNS + ':' + funnelPort;
    const config = (handlers: Record<string, { Proxy: string }>) => ({
      AllowFunnel: { [hp]: true }, Web: { [hp]: { Handlers: handlers } },
    });
    const mine = { Proxy: 'http://127.0.0.1:' + port };
    shim.setConfig(config({ '/': mine, '/next': mine }));
    const nextDns = change === 'renamed' ? 'new.example.com' : SHIM_DNS;
    writeFileSync(join(shim.dir, 'next-node.json'), JSON.stringify({ Self: { DNSName: nextDns + '.' } }));
    const other = { Proxy: 'http://localhost:3000' };
    const replaced = change === 'renamed' ? {
      AllowFunnel: { [hp]: true, [nextDns + ':' + funnelPort]: true },
      Web: { [hp]: { Handlers: { '/next': mine, '/sibling': other } }, [nextDns + ':' + funnelPort]: { Handlers: { '/next': other } } },
    } : config({ '/next': other });
    writeFileSync(join(shim.dir, 'replaced.json'), JSON.stringify(replaced));
    const off = await call('POST', '/v1/public-access/off');
    expect(off.statusCode, off.body).toBe(change === 'renamed' ? 409 : 200);
    expect(shim.config()).toEqual(replaced);
    expect(changing()).toEqual([['funnel', '--https=' + funnelPort, '--set-path=/', 'off']]);
  });
});

describe('reach on', () => {
  it.each(['success', 'safeguard', 'listener closed', 'unlink'])('holds admission through the final check and mark release (%s, HB-1761)', async outcome => {
    const file = join(dir, 'fixture.sqlite');
    const mark = file + '.public-off-unkept.1234';
    writeFileSync(mark, '');
    fixtureDb = new Database(file);
    const { h, call } = await start({}, {}, undefined, new Store(fixtureDb));
    const api = h.sessions.publicAccess;
    // A listening socket and a failing safeguard independently veto this switch.
    if (outcome === 'safeguard') vi.spyOn(api, 'readyToServe').mockReturnValue(true);
    const final = deferred(), finish = deferred();
    api.setProbes({ autoUpgrade: async () => {
      if (!api.config().url) return { ok: true };
      final.resolve();
      await finish.promise;
      return { ok: outcome !== 'safeguard', why: 'fixture final check' };
    } });
    const seen: boolean[] = [];
    const commit: [string, boolean][] = [];
    const record = h.store.accounts.recordSecurity.bind(h.store.accounts);
    vi.spyOn(h.store.accounts, 'recordSecurity').mockImplementation((kind, ...args) => {
      if (kind === 'public.on') commit.push(['audit', api.status().serving]);
      record(kind, ...args);
    });
    const clear = switchNote.clearPublicIntent;
    vi.spyOn(switchNote, 'clearPublicIntent').mockImplementation((...args) => {
      commit.push(['note', api.status().serving]);
      clear(...args);
    });
    markUnlink.check = path => {
      if (path !== mark) return;
      seen.push(api.status().serving);
      expect(existsSync(publicIntentPath(envFile))).toBe(true);
      if (outcome === 'unlink') throw Object.assign(new Error('fixture unlink'), { code: 'EACCES' });
    };
    const on = call('POST', '/v1/public-access/on', { confirm: true });
    try {
      await Promise.race([final.promise, on]);
      expect(api.status().listening).toBe(true);
      expect((await h.pub('/v1/config')).status).toBe(503);
      expect(existsSync(mark)).toBe(true);
      if (outcome === 'listener closed') await api.stopListener();
    } finally { finish.resolve(); }
    const answer = await on;
    expect(seen).toEqual(['safeguard', 'listener closed'].includes(outcome) ? [] : [false]);
    if (outcome === 'success') {
      expect(commit).toEqual([['audit', false], ['note', false]]);
      expect(answer.json()).toMatchObject({ turnedOn: true, serving: true });
      expect((await h.pub('/v1/config')).status).toBe(200);
    } else {
      expect(answer.statusCode).toBe(409);
      expect(api.status()).toMatchObject({ serving: false, listening: false });
      expect(existsSync(mark)).toBe(true);
    }
  });

  it('keeps the note through the public.on record write', async () => {
    const { h, call } = await start({}, {}, 0);
    vi.spyOn(h.sessions.publicAccess, 'syncListener').mockResolvedValue({ listening: true });
    vi.spyOn(h.sessions.publicAccess, 'readyToServe').mockReturnValue(true);
    const status = h.sessions.publicAccess.status.bind(h.sessions.publicAccess);
    vi.spyOn(h.sessions.publicAccess, 'status').mockImplementation(() => ({ ...status(), serving: !!h.sessions.publicAccess.config().url }));
    vi.spyOn(tailnet, 'funnelOn').mockResolvedValue({ ok: true, url: 'https://box.example.com' });
    const record = h.store.accounts.recordSecurity.bind(h.store.accounts);
    let noteAtRecord: boolean | undefined;
    vi.spyOn(h.store.accounts, 'recordSecurity').mockImplementation((kind, ...args) => {
      if (kind === 'public.on') noteAtRecord = existsSync(publicIntentPath(envFile));
      record(kind, ...args);
    });
    const r = await call('POST', '/v1/public-access/on', { confirm: true });
    expect(r.statusCode, r.body).toBe(200);
    expect(noteAtRecord).toBe(true);
    expect(existsSync(publicIntentPath(envFile))).toBe(false);
  });

  it.each(['guests', 'invited-only'])('disabling only %s survives a fresh start with both legacy names', async path => {
    writeFileSync(envFile, 'AGENTCLAW_PUBLIC_GUESTS_WITHOUT_SECOND_FACTOR=1\nAGENTCLAW_PUBLIC_INVITED_ONLY=1\n');
    const fromFile = async () => {
      const env = Object.fromEntries(envNow());
      applyLegacyEnv(env);
      const app = await start({
        HATCHABOT_PUBLIC_INVITED_ONLY: env.HATCHABOT_PUBLIC_INVITED_ONLY ?? '',
        HATCHABOT_PUBLIC_GUESTS_WITHOUT_SECOND_FACTOR: env.HATCHABOT_PUBLIC_GUESTS_WITHOUT_SECOND_FACTOR ?? '',
      }, {}, 0);
      const guest = await app.h.addAccount('guest');
      app.h.store.insertAgent(agentRow('chat', app.owner.id));
      giveWebChat(app.h, 'chat', guest.id);
      return { ...app, need: () => app.h.sessions.publicAccess.secondFactorNeed(guest.id) };
    };
    const first = await fromFile();
    expect(first.need()).toBe('guest');
    expect(first.h.sessions.publicAccess.config().invitedOnly).toBe(true);
    expect((await first.call('POST', '/v1/public-access/' + path, { on: false })).statusCode).toBe(200);
    await first.h.close();
    h = undefined;
    clearLiveSettings();
    const fresh = await fromFile();
    expect(fresh.need()).toBe(path === 'guests' ? 'missing' : 'guest');
    expect(fresh.h.sessions.publicAccess.config().invitedOnly).toBe(path === 'guests');
  });

  it.each([
    ['bare carriage return', 'PORT=8181\rAGENTCLAW_PUBLIC_GUESTS_WITHOUT_SECOND_FACTOR=1\n', /carriage return/i],
    ['export, switch first', 'export AGENTCLAW_PUBLIC_GUESTS_WITHOUT_SECOND_FACTOR=1 PORT=8181\n', /export.*one assignment|multiple assignments/i],
    ['export, switch last', 'export PORT=8181 AGENTCLAW_PUBLIC_GUESTS_WITHOUT_SECOND_FACTOR=1\n', /export.*one assignment|multiple assignments/i],
  ] as const)('refuses Guest Off for %s and preserves the saved settings', async (_layout, body, error) => {
    writeFileSync(envFile, body);
    const { h, call } = await start({ HATCHABOT_PUBLIC_GUESTS_WITHOUT_SECOND_FACTOR: '1' }, {}, 0);
    const off = await call('POST', '/v1/public-access/guests', { on: false });
    expect(off.statusCode).toBe(409);
    expect(off.json().error).toMatch(error);
    expect(h.sessions.publicAccess.config().guestsWithoutSecondFactor).toBe(true);
    expect(readFileSync(envFile, 'utf8')).toBe(body);
    if (body.startsWith('export')) {
      writeFileSync(join(dir, 'uname'), '#!/bin/sh\necho Darwin\n', { mode: 0o700 });
      const loaded = execFileSync('/bin/bash', ['-c',
        '. "$1"; env_named PORT HATCHABOT_PUBLIC_GUESTS_WITHOUT_SECOND_FACTOR; printf "%s %s" "$ENV_PORT" "$ENV_HATCHABOT_PUBLIC_GUESTS_WITHOUT_SECOND_FACTOR"',
        'reader', join(process.cwd(), 'scripts/service-env.sh')], { cwd: dir, env: { HOME: dir, PATH: dir + ':/usr/bin:/bin' }, encoding: 'utf8' });
      expect(loaded).toBe('8181 1');
    }
  });

  it('reads live public switches in admission and origin checks and saves them for the next start', async () => {
    const url = 'https://new.example.test';
    const old = 'https://old.example.test';
    const { h, call } = await start({ HATCHABOT_PUBLIC_ACCESS: 'off', HATCHABOT_PUBLIC_ACCESS_URL: old }, {}, 0);
    const api = h.sessions.publicAccess;
    vi.spyOn(api, 'syncListener').mockResolvedValue({ listening: true });
    vi.spyOn(api, 'readyToServe').mockReturnValue(true);
    const status = api.status.bind(api);
    vi.spyOn(api, 'status').mockImplementation(() => ({ ...status(), serving: api.config().on && api.config().url === url }));
    vi.spyOn(tailnet, 'funnelOn').mockResolvedValue({ ok: true, url });
    const origin = (address: string) => foreignRequest({ headers: { origin: address } });
    const savedConfig = () => publicConfig(Object.fromEntries(envNow()));

    expect(origin(old)).toBeUndefined();
    for (const on of [false, true]) {
      expect((await call('POST', '/v1/public-access/invited-only', { on })).statusCode).toBe(200);
      expect(api.config().invitedOnly).toBe(on);
      expect(savedConfig().invitedOnly).toBe(on);
    }
    for (const on of [true, false]) {
      expect((await call('POST', '/v1/public-access/guests', { on, confirm: true })).statusCode).toBe(200);
      expect(api.config().guestsWithoutSecondFactor).toBe(on);
      expect(savedConfig().guestsWithoutSecondFactor).toBe(on);
    }
    const switched = await call('POST', '/v1/public-access/on', { confirm: true });
    expect(switched.statusCode, switched.body).toBe(200);
    expect(api.config()).toMatchObject({ on: true, url });
    expect(savedConfig()).toMatchObject({ on: true, url });
    expect(origin(old)).toBeDefined();
    expect(origin(url)).toBeUndefined();
    const verifying = deferred(), finishVerify = deferred();
    vi.spyOn(publicSettings, 'verifyPublicSettingsOff').mockImplementation(async () => {
      verifying.resolve();
      await finishVerify.promise;
    });
    const remove = vi.spyOn(tailnet, 'funnelOff');
    const stop = vi.spyOn(api, 'stopListener');
    const answer = call('POST', '/v1/public-access/off', {});
    try {
      await Promise.race([verifying.promise, answer]);
      expect(existsSync(publicIntentPath(envFile))).toBe(true);
      expect(api.config()).toMatchObject({ on: false, url: undefined });
      expect(savedConfig()).toMatchObject({ on: false, url: undefined });
      expect(remove).not.toHaveBeenCalled();
      expect(stop).not.toHaveBeenCalled();
    } finally { finishVerify.resolve(); }
    const off = await answer;
    expect(remove).toHaveBeenCalled();
    expect(stop).toHaveBeenCalled();
    expect(existsSync(publicIntentPath(envFile))).toBe(false);
    expect(api.config()).toMatchObject({ on: false, url: undefined });
    expect(savedConfig()).toMatchObject({ on: false, url: undefined });
    expect(origin(url)).toBeDefined();
    expect(origin(old)).toBeDefined();
    expect(process.env.HATCHABOT_PUBLIC_ACCESS_URL).toBe(old);
    expect(off.statusCode, off.body).toBe(200);
  });

  it('preserves an unrelated Funnel entry when the listener bind fails', async () => {
    const { h, call } = await start({}, {}, 0);
    const entry = { AllowFunnel: { [SHIM_DNS + ':8443']: true }, Web: { [SHIM_DNS + ':8443']: { Handlers: { '/': { Proxy: 'http://127.0.0.1:39004' } } } } };
    shim.setConfig(entry);
    vi.spyOn(h.sessions.publicAccess, 'syncListener').mockResolvedValue({ listening: false, error: 'Open public listener (EADDRINUSE)' });
    const r = await call('POST', '/v1/public-access/on', { confirm: true });
    expect(r.json().error).toContain('EADDRINUSE');
    expect(changing()).toEqual([]);
    expect(shim.config()).toEqual(entry);
    expect(h.sessions.publicAccess.config().on).toBe(false);
  });

  it('keeps an unrelated Funnel entry when a busy port fails On and the status after it retries the cleanup (HB-1707)', async () => {
    const busy = createServer();
    await new Promise<void>((resolve) => busy.listen(0, '127.0.0.1', resolve));
    try {
      const { call } = await start({ HATCHABOT_PUBLIC_PORT: String((busy.address() as AddressInfo).port) });
      const entry = { AllowFunnel: { [SHIM_DNS + ':8443']: true }, Web: { [SHIM_DNS + ':8443']: { Handlers: { '/': { Proxy: 'http://127.0.0.1:39004' } } } } };
      shim.setConfig(entry);
      vi.spyOn(publicSettings, 'verifyPublicSettingsOff').mockRejectedValueOnce(Object.assign(new Error('fixture readback'), { code: 'EBUSY' }));
      const on = await call('POST', '/v1/public-access/on', { confirm: true });
      expect(on.statusCode).toBe(409);
      expect(on.json()).toMatchObject({ error: 'Open public listener (EADDRINUSE)', warning: expect.stringContaining('Verify public settings (EBUSY)') });
      expect(existsSync(publicIntentPath(envFile))).toBe(true);
      // The Settings page looks again: the retry from the note leaves alone what On never touched.
      const status = (await call('GET', '/v1/public-access')).json();
      expect(status.recovered).toEqual({ rolledBack: true });
      expect(changing()).toEqual([]);
      expect(shim.config()).toEqual(entry);
      expect(existsSync(publicIntentPath(envFile))).toBe(false);
    } finally { await new Promise((resolve) => busy.close(resolve)); }
  });

  it('keeps beforeFunnel at the refusal boundary with a private sibling on the recorded HTTPS port (HB-1707)', async () => {
    // The private forward appears after the safeguards were judged: funnelOn's own last check refuses.
    const { h, call } = await start({}, { funnelOnPrivatePort: async () => false });
    const priv = SHIM_DNS + ':443', other = SHIM_DNS + ':8443';
    const notes: Array<boolean | undefined> = [];
    vi.spyOn(publicSettings, 'verifyPublicSettingsOff').mockImplementation(async () => {
      notes.push(readPublicIntent(envFile)?.beforeFunnel);
    });
    const entry = { AllowFunnel: { [priv]: true, [other]: true }, Web: {
      [priv]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:8080' } } },
      [other]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:' + h.sessions.publicAccess.privatePorts().proxy } } },
    } };
    shim.setConfig(entry);
    const r = await switchOn({ h, call });
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toBe('Turn on Funnel (EIO)');
    expect(notes).toEqual([true]);
    expect(changing()).toEqual([]);
    expect(shim.config()).toEqual(entry);
    expect(h.sessions.publicAccess.status()).toMatchObject({ on: false, listening: false });
    expect(existsSync(publicIntentPath(envFile))).toBe(false);
  });

  it('removes a forward to the public listener for a target On never handed to Funnel, and keeps the other service at its HTTPS port (HB-1707)', async () => {
    const { h, call } = await start({ HATCHABOT_PUBLIC_FUNNEL_PORT: '10000' }, {}, 0);
    const { port } = h.sessions.publicAccess.config();
    const stale = SHIM_DNS + ':8443', other = SHIM_DNS + ':10000', older = SHIM_DNS + ':443';
    // Funnel still sends 8443 to the public port (an earlier On); another service has 10000; a target from before the ports changed has 443.
    shim.setConfig({ AllowFunnel: { [stale]: true, [other]: true, [older]: true }, Web: {
      [stale]: { Handlers: { '/': { Proxy: `http://127.0.0.1:${port}` } } },
      [other]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:39004' } } },
      [older]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:38123' } } },
    } });
    // The note a busy-port On leaves when the readback fails: it never reached Funnel, and the older target is still listed.
    writePublicIntent({ port, funnelPort: 10000, beforeFunnel: true, additionalTargets: [{ port: 38123, funnelPort: 443 }] }, envFile);
    shim.failOff(8443);
    const first = await call('POST', '/v1/public-access/off');
    expect(first.statusCode).toBe(409);
    expect(changing().map((c) => c.join(' '))).toEqual(['funnel --https=8443 --set-path=/ off', 'funnel --https=443 --set-path=/ off']);
    expect(Object.keys(shim.config().Web ?? {}).sort()).toEqual([other, stale].sort());
    // The note keeps every target, the one verified gone marked (HB-1722 review 2), and still says On never reached Funnel with the first.
    expect(readPublicIntent(envFile)).toMatchObject({ port, funnelPort: 10000, beforeFunnel: true });
    expect(readPublicIntent(envFile)?.additionalTargets).toEqual([{ port: 38123, funnelPort: 443, verified: true }]);
    shim.failOff(false);
    const second = await call('POST', '/v1/public-access/off');
    expect(second.statusCode, second.body).toBe(200);
    expect(changing().map((c) => c.join(' ')).slice(2)).toEqual(['funnel --https=8443 --set-path=/ off']);
    expect(shim.config().Web).toEqual({ [other]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:39004' } } } });
    expect(shim.config().AllowFunnel).toEqual({ [other]: true });
    expect(existsSync(publicIntentPath(envFile))).toBe(false);
  });

  it('keeps the note\'s word that On never reached Funnel when a cleanup adds a target to it (HB-1707)', async () => {
    const busy = createServer();
    await new Promise<void>((resolve) => busy.listen(0, '127.0.0.1', resolve));
    try {
      const { h, call } = await start({ HATCHABOT_PUBLIC_PORT: String((busy.address() as AddressInfo).port) });
      const entry = { AllowFunnel: { [SHIM_DNS + ':8443']: true }, Web: { [SHIM_DNS + ':8443']: { Handlers: { '/': { Proxy: 'http://127.0.0.1:39004' } } } } };
      shim.setConfig(entry);
      const readback = vi.spyOn(publicSettings, 'verifyPublicSettingsOff');
      for (let i = 0; i < 2; i++) readback.mockRejectedValueOnce(Object.assign(new Error('fixture readback'), { code: 'EBUSY' }));
      const on = await call('POST', '/v1/public-access/on', { confirm: true });
      expect(on.json()).toMatchObject({ error: 'Open public listener (EADDRINUSE)' });
      const { port } = h.sessions.publicAccess.config();
      expect(readPublicIntent(envFile)).toMatchObject({ port, funnelPort: 8443, beforeFunnel: true });
      // As the playbook advises: Hatchabot's address gets an HTTPS port of its own. The cleanup adds that target to the note.
      vi.stubEnv('HATCHABOT_PUBLIC_FUNNEL_PORT', '10000');
      expect((await call('GET', '/v1/public-access')).json().recovered).toMatchObject({ warning: expect.stringContaining('Verify public settings (EBUSY)') });
      expect(readPublicIntent(envFile)).toMatchObject({ port, funnelPort: 8443, beforeFunnel: true, additionalTargets: [{ port, funnelPort: 10000 }] });
      // The next look works from the rewritten note, and finishes.
      expect((await call('GET', '/v1/public-access')).json().recovered).toEqual({ rolledBack: true });
      expect(changing()).toEqual([]);
      expect(shim.config()).toEqual(entry);
      expect(existsSync(publicIntentPath(envFile))).toBe(false);
    } finally { await new Promise((resolve) => busy.close(resolve)); }
  });

  it('keeps the note\'s word that On never reached Funnel when a cleanup adds a target to it and nothing comes off (HB-1707, HB-1722 review 1)', async () => {
    const busy = createServer();
    await new Promise<void>((resolve) => busy.listen(0, '127.0.0.1', resolve));
    try {
      const { h, call } = await start({ HATCHABOT_PUBLIC_PORT: String((busy.address() as AddressInfo).port) });
      const entry = { AllowFunnel: { [SHIM_DNS + ':8443']: true }, Web: { [SHIM_DNS + ':8443']: { Handlers: { '/': { Proxy: 'http://127.0.0.1:39004' } } } } };
      shim.setConfig(entry);
      const readback = vi.spyOn(publicSettings, 'verifyPublicSettingsOff');
      for (let i = 0; i < 2; i++) readback.mockRejectedValueOnce(Object.assign(new Error('fixture readback'), { code: 'EBUSY' }));
      expect((await call('POST', '/v1/public-access/on', { confirm: true })).json()).toMatchObject({ error: 'Open public listener (EADDRINUSE)' });
      const { port } = h.sessions.publicAccess.config();
      vi.stubEnv('HATCHABOT_PUBLIC_FUNNEL_PORT', '10000');
      // The disk has room to journal the new target, then fills before the unreadable listing can add verifyPrivate.
      const write = switchNote.writePublicIntent;
      vi.spyOn(switchNote, 'writePublicIntent').mockImplementationOnce(write).mockImplementationOnce(() => {
        throw Object.assign(new Error('fixture disk full'), { code: 'ENOSPC' });
      });
      writeFileSync(join(shim.dir, 'serve.json'), 'not a configuration');
      shim.failOff(true);
      expect((await call('GET', '/v1/public-access')).json().recovered.warning).toContain('Update switch note (ENOSPC)');
      expect(readPublicIntent(envFile)).toMatchObject({ port, funnelPort: 8443, beforeFunnel: true, additionalTargets: [{ port, funnelPort: 10000 }] });
      shim.setConfig(entry);
      shim.failOff(false);
      expect((await call('GET', '/v1/public-access')).json().recovered).toEqual({ rolledBack: true });
      expect(shim.config()).toEqual(entry);
      expect(existsSync(publicIntentPath(envFile))).toBe(false);
    } finally { await new Promise((resolve) => busy.close(resolve)); }
  });

  it('turns nothing off for a target On never handed to Funnel while Funnel\'s configuration cannot be read (HB-1707)', async () => {
    const { h, call } = await start();
    const { port } = h.sessions.publicAccess.config();
    writePublicIntent({ port, funnelPort: 8443, beforeFunnel: true }, envFile);
    // `tailscale funnel status` answers what cannot be parsed: whose entry is at 8443 is unknown.
    writeFileSync(join(shim.dir, 'serve.json'), 'not a configuration');
    const off = await call('POST', '/v1/public-access/off');
    expect(off.statusCode).toBe(409);
    expect(off.json().warning).toMatch(/Remove Funnel entry/);
    expect(shim.calls().some((c) => c[0] === 'funnel' && c[1] === 'status')).toBe(true);
    expect(changing()).toEqual([]);
    expect(readPublicIntent(envFile)).toMatchObject({ port, funnelPort: 8443, beforeFunnel: true });
  });

  it('a Funnel command that took effect and then failed is taken back, and the note says Funnel was reached (HB-1707)', async () => {
    const { h, call } = await start();
    shim.failFunnelAfterApplying('error: timeout waiting for tailscaled');
    vi.spyOn(publicSettings, 'verifyPublicSettingsOff').mockRejectedValueOnce(Object.assign(new Error('fixture readback'), { code: 'EBUSY' }));
    const r = await switchOn({ h, call });
    expect(r.statusCode).toBe(409);
    expect(r.json()).toMatchObject({ error: 'Turn on Funnel (EIO)', warning: expect.stringContaining('Verify public settings (EBUSY)') });
    expect(changing().map((c) => c.join(' '))).toEqual([`funnel --bg --https=8443 http://127.0.0.1:${h.sessions.publicAccess.config().port}`, 'funnel --https=8443 --set-path=/ off']);
    expect(shim.config().AllowFunnel ?? {}).toEqual({});
    // Kept for the retry: once the command ran, whatever is at 8443 may be Hatchabot's.
    const note = readPublicIntent(envFile);
    expect(note).toMatchObject({ port: h.sessions.publicAccess.config().port, funnelPort: 8443 });
    expect(note).not.toHaveProperty('beforeFunnel');
  });

  it('omits both install paths from status, On and the doctor when the timer upgrades another install', async () => {
    const current = '/fixture/current-home', other = '/fixture/timer-home';
    const probe = () => autoUpgradeStatus({
      platform: 'linux', home: '/fixture', installDir: current, realpath: async path => path,
      systemctl: async ([command]) => command === 'is-enabled' ? 'enabled' : 'active',
      readFile: async path => path.endsWith('.service') ? 'ExecStart=/usr/bin/env bash "' + other + '/scripts/follow-channel.sh" stable' : undefined,
    });
    const { call } = await start({}, { autoUpgrade: probe }, 0);
    const status = await call('GET', '/v1/public-access');
    const on = await call('POST', '/v1/public-access/on', { confirm: true });
    const facts = await publicAccessFacts({ HATCHABOT_PUBLIC_ACCESS: 'funnel' }, join(dir, 'missing'), 8080, {
      autoUpgrade: probe, funnel: async () => ({ readable: true, entries: [] }), envPath: envFile,
    });
    expect(status.statusCode).toBe(200);
    expect(on.statusCode).toBe(409);
    for (const output of [status.body, on.body, JSON.stringify(publicAccessLines(facts))]) {
      expect(output).not.toContain(current);
      expect(output).not.toContain(other);
      expect(output).toContain('channel timer');
    }
  });
  it('a configured public address with passing safeguards and a closed listener is never already on', async () => {
    h = await publicApp({ port: 0, off: true, fullRoutes: true, env: { HATCHABOT_PUBLIC_ACCESS: 'funnel', HATCHABOT_ENV_FILE: envFile, HATCHABOT_TAILSCALE_BIN: shim.bin } });
    const owner = await h.addAccount('owner', { owner: true });
    const login = await h.app.inject({ method: 'POST', url: '/v1/login', payload: { username: 'owner', password: owner.password } });
    const headers = { cookie: String(login.headers['set-cookie']).split(';')[0]! };
    const status = await h.app.inject({ url: '/v1/public-access', headers });
    expect(status.json()).toMatchObject({ on: true, serving: false, listening: false, failing: [] });
    shim.setStatus({ BackendState: 'Stopped' });
    const on = await h.app.inject({ method: 'POST', url: '/v1/public-access/on', headers, payload: { confirm: true } });
    expect(on.statusCode).toBe(409);
    expect(on.json().alreadyOn).toBeUndefined();
  });

  it('asks for an explicit confirmation that says what it does', async () => {
    const { call } = await start();
    const r = await call('POST', '/v1/public-access/on', {});
    expect(r.statusCode).toBe(400);
    expect(r.json().confirmText).toBe('This makes your sign-in page reachable from the internet.');
    expect(changing()).toEqual([]);
  });

  it('turns on: Funnel is pointed at the public listener and nothing else, the address is set, the record says so', async () => {
    const { h, call, owner } = await start();
    const r = await switchOn({ h, call });
    expect(r.statusCode, r.body).toBe(200);
    const body = r.json();
    expect(body).toMatchObject({ on: true, serving: true, listening: true, turnedOn: true, url: `https://${SHIM_DNS}:8443` });
    expect(changing()).toEqual([['funnel', '--bg', '--https=8443', `http://127.0.0.1:${h.port}`]]);
    const cfg = shim.config();
    expect(Object.keys(cfg.AllowFunnel ?? {})).toEqual([`${SHIM_DNS}:8443`]);
    expect(cfg.Web![`${SHIM_DNS}:8443`]!.Handlers['/']!.Proxy).toBe(`http://127.0.0.1:${h.port}`);
    expect(envNow().get('HATCHABOT_PUBLIC_ACCESS')).toBe('funnel');
    expect(envNow().get('HATCHABOT_PUBLIC_ACCESS_URL')).toBe(`https://${SHIM_DNS}:8443`);
    // The listener is really open and serving.
    expect((await h.pub('/v1/config')).json.publicAddress).toBe(true);
    // Links sent to people are made for the public address now; the app's own address stays private.
    expect((await call('GET', '/v1/config')).json()).toMatchObject({ publicAddress: false, linkUrl: `https://${SHIM_DNS}:8443` });
    expect(h.store.listSecurityLog().find((e) => e.kind === 'public.on')).toMatchObject({ ownerId: owner.id });
    // The address as a QR code.
    const qr = await call('GET', '/v1/public-access/qr.svg');
    expect(qr.statusCode).toBe(200);
    expect(qr.body).toContain('<svg');
  });

  it('is refused, naming each safeguard that is off, and nothing is changed', async () => {
    const cases: Array<[string, Record<string, string>, object, (s: Awaited<ReturnType<typeof start>>) => Promise<void> | void]> = [
      ['invited-only', { HATCHABOT_PUBLIC_INVITED_ONLY: '' }, {}, () => {}],
      ['auto-upgrade', {}, { autoUpgrade: async () => ({ ok: false, why: 'The channel timer is not installed.' }) }, () => {}],
      ['second-factor', {}, {}, (s) => { s.h.store.deleteSecondFactors(s.owner.id); }],
      ['separate-listener', { HATCHABOT_ALLOW_OWNER_HEADER: '1' }, {}, () => {}],
      ['rate-limits', { HATCHABOT_LOGIN_FAILS_PER_WINDOW: '500' }, {}, () => {}],
    ];
    for (const [id, env, probes, prep] of cases) {
      const s = await start(env, probes);
      await prep(s);
      const r = await s.call('POST', '/v1/public-access/on', { confirm: true });
      expect(r.statusCode, id).toBe(409);
      expect(r.json().failing.map((c: any) => c.id), id).toEqual([id]);
      expect(r.json().failing[0].detail, id).toBeTruthy();
      expect(changing(), id).toEqual([]);
      expect(envNow().has('HATCHABOT_PUBLIC_ACCESS'), id).toBe(false);
      expect(s.h.sessions.publicAccess.status().listening, id).toBe(false);
      await s.h.close(); h = undefined;
    }
  }, 60_000);

  it('is refused on a hosted install the catalogue names, as the page names it (HB-1731)', async () => {
    const { call } = await start();
    const was = envSettings.managedBy.default;
    try {
      envSettings.managedBy.default = 'Example Hosting';
      const r = await call('POST', '/v1/public-access/on', { confirm: true });
      expect(r.statusCode).toBe(409);
      expect(r.json().failing.map((c: any) => c.id)).toEqual(['auth-mode']);
      expect(r.json().failing[0].detail).toMatch(/hosted for you/);
      expect((await call('GET', '/v1/config')).json().managed).toMatchObject({ by: 'Example Hosting' });
    } finally { envSettings.managedBy.default = was; }
    expect(changing()).toEqual([]);
  });

  it('is refused in password mode', async () => {
    h = await publicApp({ off: true, fullRoutes: true, mode: 'password', env: { HATCHABOT_TAILSCALE_BIN: shim.bin, HATCHABOT_ENV_FILE: envFile } });
    h.store.insertHost({ id: 'h', ownerId: 'dev-owner', kind: 'local', provider: 'mock', name: 'm', settings: {}, createdAt: 'now' });
    const login = await h.app.inject({ method: 'POST', url: '/v1/login', payload: { password: 'shared-pw' } });
    const cookie = String(login.headers['set-cookie']).split(';')[0]!;
    const r = await h.app.inject({ method: 'POST', url: '/v1/public-access/on', headers: { cookie }, payload: { confirm: true } });
    expect(r.statusCode).toBe(409);
    expect(r.json().failing.map((c: any) => c.id)).toContain('auth-mode');
    expect(changing()).toEqual([]);
  });

  it('only the machine\'s owner may; a member is refused', async () => {
    const { h, call } = await start();
    const m = await h.addAccount('member');
    const login = await h.app.inject({ method: 'POST', url: '/v1/login', payload: { username: 'member', password: m.password } });
    const cookie = String(login.headers['set-cookie']).split(';')[0]!;
    for (const [method, url] of [['POST', '/v1/public-access/on'], ['POST', '/v1/public-access/off'], ['GET', '/v1/public-access'], ['POST', '/v1/public-access/invited-only'], ['GET', '/v1/security/log']]) {
      expect((await call(method!, url!, method === 'POST' ? { confirm: true, on: false } : undefined, cookie)).statusCode, url).toBe(403);
    }
    expect(changing()).toEqual([]);
  });

  it('reports exactly what Tailscale is missing, with where to fix it', async () => {
    const { call } = await start();
    shim.setStatus({ CurrentTailnet: { MagicDNSEnabled: false }, CertDomains: [], Self: { DNSName: `${SHIM_DNS}.`, TailscaleIPs: ['100.64.0.1'], CapMap: {} } });
    const r = await call('POST', '/v1/public-access/on', { confirm: true });
    expect(r.statusCode).toBe(409);
    const missing = r.json().missing as Array<{ what: string; link?: string }>;
    expect(missing.map((m) => m.what)).toEqual(['MagicDNS is off for your tailnet.', 'HTTPS certificates are off for your tailnet.', 'This machine is not allowed to use Funnel yet.']);
    for (const m of missing) expect(m.link).toMatch(/^https:\/\/login\.tailscale\.com\/admin\//);
    expect(changing()).toEqual([]);
    shim.setStatus({ BackendState: 'Stopped' });
    expect((await call('POST', '/v1/public-access/on', { confirm: true })).json().missing[0].what).toBe('Tailscale is not connected.');
  });

  it('when Funnel itself refuses, the listener is closed and its private command output stays local', async () => {
    const { h, call } = await start();
    shim.failFunnel('Funnel is not enabled on your tailnet.\nTo enable, visit:\n\n         https://login.tailscale.com/f/funnel?node=abc123\n');
    const r = await switchOn({ h, call });
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toBe('Turn on Funnel (EIO)');
    expect(r.body).not.toContain('abc123');
    expect(h.sessions.publicAccess.status()).toMatchObject({ on: false, serving: false, listening: false });
    expect(envNow().has('HATCHABOT_PUBLIC_ACCESS')).toBe(false);
    expect(shim.config().AllowFunnel ?? {}).toEqual({});
  });

  it('refuses when Funnel already publishes the PRIVATE port (someone ran tailscale funnel by hand)', async () => {
    const { call } = await start();
    shim.setConfig({ AllowFunnel: { [`${SHIM_DNS}:443`]: true }, Web: { [`${SHIM_DNS}:443`]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:8080' } } } } });
    const r = await call('POST', '/v1/public-access/on', { confirm: true });
    expect(r.statusCode).toBe(409);
    expect(r.json().failing.map((c: any) => c.id)).toEqual(['separate-listener']);
    expect(changing()).toEqual([]);
  });

  it('with no .env to save the setting in, nothing is changed at all', async () => {
    const { h, call } = await start({ HATCHABOT_ENV_FILE: join(dir, 'missing', '.env') });
    const r = await call('POST', '/v1/public-access/on', { confirm: true });
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toContain('nothing was changed');
    expect(h.sessions.publicAccess.status()).toMatchObject({ on: false, listening: false });
    expect(changing()).toEqual([]);
  });

  it('when the setting cannot be saved, everything is taken back', async () => {
    const { h, call } = await start();
    chmodSync(envFile, 0o000); // there, and not writable or readable: the note is written, the setting is not
    try {
      const r = await switchOn({ h, call });
      expect(r.statusCode).toBe(409);
      expect(r.json().warning).toMatch(/incomplete/);
    } finally { chmodSync(envFile, 0o600); }
    expect(shim.config().AllowFunnel ?? {}).toEqual({});
    expect(h.sessions.publicAccess.status()).toMatchObject({ on: false, listening: false });
    expect(changing().map((c) => c.join(' '))).toEqual([`funnel --bg --https=8443 http://127.0.0.1:${h.port}`, 'funnel --https=8443 --set-path=/ off']);
    expect(existsSync(`${envFile}.public-access-pending`)).toBe(true);
  });

  it('cannot be turned on from the public address itself', async () => {
    const { h, call, owner } = await start();
    await turnOn(call);
    const jar = await h.signIn('owner', owner.password, { totpSecret: owner.totpSecret });
    expect((await h.pub('/v1/public-access/on', { jar, body: { confirm: true } })).status).toBe(403);
    expect((await h.pub('/v1/tailscale', { jar })).status).toBe(403);
  });

  it('leaves `tailscale serve` for the private address alone', async () => {
    const { call } = await start();
    const serve = { TCP: { 443: { HTTPS: true } }, Web: { [`${SHIM_DNS}:443`]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:8080' } } } } };
    shim.setConfig(serve);
    await turnOn(call);
    expect(shim.config().Web![`${SHIM_DNS}:443`]).toEqual(serve.Web[`${SHIM_DNS}:443`]);
    expect(Object.keys(shim.config().AllowFunnel ?? {})).toEqual([`${SHIM_DNS}:8443`]); // 443 is not public
    expect((await call('POST', '/v1/public-access/off', {})).statusCode).toBe(200);
    expect(shim.config().Web![`${SHIM_DNS}:443`]).toEqual(serve.Web[`${SHIM_DNS}:443`]);
    expect(shim.calls().some((c) => c[0] === 'serve' && c[1] !== 'status')).toBe(false);
  });
});

describe('reach off', () => {
  it('undoes all of it: Funnel\'s entry, the listener, the setting and the address', async () => {
    const { h, call } = await start();
    await turnOn(call);
    const port = h.port;
    expect((await h.pub('/healthz')).status).toBe(200);
    const r = await call('POST', '/v1/public-access/off', {});
    expect(r.json()).toEqual({ on: false, serving: false });
    expect(shim.config().AllowFunnel ?? {}).toEqual({});
    expect(shim.config().Web ?? {}).toEqual({});
    expect(envNow().has('HATCHABOT_PUBLIC_ACCESS')).toBe(false);
    expect(envNow().has('HATCHABOT_PUBLIC_ACCESS_URL')).toBe(false);
    expect(h.sessions.publicAccess.config().on).toBe(false);
    await expect(fetch(`http://127.0.0.1:${port}/healthz`)).rejects.toThrow(); // nothing listens there any more
    expect(h.store.listSecurityLog().map((e) => e.kind)).toContain('public.off');
    const st = (await call('GET', '/v1/public-access')).json();
    expect(st).toMatchObject({ on: false, serving: false, listening: false, url: null });
    expect((await call('GET', '/v1/config')).json().linkUrl).not.toBe(`https://${SHIM_DNS}:8443`); // links are private again
  });

  it('suspends admission before the first settings write and keeps the note until listener closure', async () => {
    const { h, call } = await start({ HATCHABOT_PUBLIC_ACCESS: 'funnel' }, {}, 0);
    await h.sessions.publicAccess.evaluate();
    const health = () => inject((req, res) => {
      markPublicSocket(req.socket);
      h.app.routing(req, res);
    }, { url: '/healthz' });
    expect((await health()).statusCode).toBe(200);
    vi.spyOn(publicSettings, 'verifyPublicSettingsOff').mockResolvedValue();
    const writing = deferred(), finishWrite = deferred(), closing = deferred(), finishClose = deferred();
    vi.spyOn(tailnet, 'unsetEnvVar').mockImplementationOnce(async () => {
      writing.resolve(); await finishWrite.promise; return { ok: true };
    });
    vi.spyOn(h.sessions.publicAccess, 'stopListener').mockImplementationOnce(async () => {
      closing.resolve(); await finishClose.promise;
    });
    const answer = call('POST', '/v1/public-access/off', {}).then(r => r.statusCode);
    try {
      await Promise.race([writing.promise, answer]);
      expect((await health()).statusCode).toBe(503);
      finishWrite.resolve();
      await Promise.race([closing.promise, answer]);
      expect(existsSync(publicIntentPath(envFile))).toBe(true);
    } finally { finishWrite.resolve(); finishClose.resolve(); await answer; }
    expect(await answer).toBe(200);
    expect(existsSync(publicIntentPath(envFile))).toBe(false);
  });

  it('public Off answers its caller and refuses new requests while removing Funnel', async () => {
    const { h, call, owner } = await start();
    await turnOn(call);
    const jar = await h.signIn('owner', owner.password, { totpSecret: owner.totpSecret });
    const writing = deferred(), finishWrite = deferred();
    const closing = deferred(), finishClose = deferred();
    const unset = tailnet.unsetEnvVar;
    vi.spyOn(tailnet, 'unsetEnvVar').mockImplementationOnce(async (...args) => {
      writing.resolve();
      await finishWrite.promise;
      return unset(...args);
    });
    const stop = h.sessions.publicAccess.stopListener;
    vi.spyOn(h.sessions.publicAccess, 'stopListener').mockImplementationOnce(async (...args) => {
      closing.resolve();
      await finishClose.promise;
      return stop(...args);
    });
    const remove = tailnet.funnelOff;
    const settingsAtRemoval: boolean[] = [];
    vi.spyOn(tailnet, 'funnelOff').mockImplementation(async (...args) => {
      settingsAtRemoval.push(envNow().has('HATCHABOT_PUBLIC_ACCESS'));
      return remove(...args);
    });
    const answer = h.pub('/v1/public-access/off', { jar, body: {} });
    const early = answer.then(r => { throw new Error(`Off answered early (${r.status})`); });
    try {
      await Promise.race([writing.promise, early]);
      expect((await h.pub('/healthz')).status).toBe(503);
      expect(envNow().has('HATCHABOT_PUBLIC_ACCESS')).toBe(true);
      finishWrite.resolve();
      await Promise.race([closing.promise, early]);
      expect(settingsAtRemoval).toEqual([false]);
      expect(envNow().has('HATCHABOT_PUBLIC_ACCESS')).toBe(false);
      expect(h.sessions.publicAccess.status().listening).toBe(true);
      expect(existsSync(publicIntentPath(envFile))).toBe(true);
    } finally { finishWrite.resolve(); finishClose.resolve(); await answer; }
    expect((await answer).status).toBe(200);
    expect(h.sessions.publicAccess.status().listening).toBe(false);
    expect(existsSync(`${envFile}.public-access-pending`)).toBe(false);
  });

  it('gives a port-free retry when a different HTTPS port still forwards the target', async () => {
    const { call } = await start({}, {}, 0);
    const key = SHIM_DNS + ':10000';
    shim.setConfig({ AllowFunnel: { [key]: true }, Web: { [key]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:8092' } } } } });
    shim.failOff(true);
    const status = (await call('GET', '/v1/public-access')).json();
    expect(status.recovered.command).toBe('hatchabot reach off');
    expect(status.recovered.warning).not.toMatch(/8443|10000/);
    const facts = await publicAccessFacts({}, join(dir, 'missing'), 8080, {
      autoUpgrade: async () => ({ ok: true }), envPath: envFile,
    });
    const warning = publicAccessLines(facts).find(line => line.fix === 'hatchabot reach off');
    expect(warning?.text).toContain('still points');
    expect(warning?.text).not.toMatch(/8092|8443|10000/);
  });

  it.each([8443, 10000])('uses the port-free retry if a later target on %i needs a different command', async (otherPort) => {
    const { call } = await start({}, {}, 0);
    vi.spyOn(publicSettings, 'verifyPublicSettingsOff').mockResolvedValue();
    writePublicIntent({ port: 38001, funnelPort: 443 }, envFile);
    const known = SHIM_DNS + ':443', other = SHIM_DNS + ':' + otherPort;
    shim.setConfig({ AllowFunnel: { [known]: true, [other]: true }, Web: {
      [known]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:38001' } } },
      [other]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:8092' } } },
    } });
    shim.failOff(true);
    const off = (await call('POST', '/v1/public-access/off', {})).json();
    expect(off.command).toBe('hatchabot reach off');
    expect(off.warning).toContain('Run hatchabot reach off.');
    expect(off.warning).toMatch(/mount.*separately/i);
    expect(off.warning).not.toMatch(/tailscale funnel|443|10000/);
  });

  it('when Tailscale will not let go, Hatchabot still stops serving and says what to run', async () => {
    const { h, call } = await start();
    await turnOn(call);
    shim.failOff(true);
    const r = (await call('POST', '/v1/public-access/off', {})).json();
    expect(r.on).toBe(false);
    expect(r.warning).toContain('tailscale funnel --https=8443 --set-path=/ off');
    expect(h.sessions.publicAccess.status().listening).toBe(false);
    await expect(fetch(`http://127.0.0.1:${h.port}/healthz`)).rejects.toThrow();
  });

  it('"only invited people" cannot be switched off while public access is on', async () => {
    const { call } = await start();
    await turnOn(call);
    expect((await call('POST', '/v1/public-access/invited-only', { on: false })).statusCode).toBe(409);
    await call('POST', '/v1/public-access/off', {});
    expect((await call('POST', '/v1/public-access/invited-only', { on: false })).statusCode).toBe(200);
    expect(envNow().has('HATCHABOT_PUBLIC_INVITED_ONLY')).toBe(false);
    expect((await call('POST', '/v1/public-access/invited-only', { on: true })).json().invitedOnly).toBe(true);
    expect(envNow().get('HATCHABOT_PUBLIC_INVITED_ONLY')).toBe('1');
  });
});

describe('the tailscale module', () => {
  it('under a test runner, with no shim named, nothing that changes Tailscale runs', async () => {
    const saved = process.env.HATCHABOT_TAILSCALE_BIN;
    delete process.env.HATCHABOT_TAILSCALE_BIN;
    try {
      for (const r of [await funnelOn(8092, 8443, 8080), await funnelOff(8092, 8443), await enableServe(8080)]) {
        expect(r.ok).toBe(false);
        expect(r.error).toContain('Tests never change');
      }
    } finally { if (saved !== undefined) process.env.HATCHABOT_TAILSCALE_BIN = saved; }
  });

  it('funnelOn refuses an unsupported port, and Off removes each entry for a supported target', async () => {
    process.env.HATCHABOT_TAILSCALE_BIN = shim.bin;
    try {
      expect((await funnelOn(8092, 8080, 8080)).error).toContain('443, 8443, 10000');
      const port = await freePort();
      expect(await funnelOn(port, 10000, 8080)).toMatchObject({ ok: true, url: `https://${SHIM_DNS}:10000` });
      expect(await funnelOn(port, 443, 8080)).toMatchObject({ ok: true, url: `https://${SHIM_DNS}` });
      expect((await funnelOff(port, 8443)).ok).toBe(true); // every entry that lands on the public listener goes, whichever port
      expect(shim.config().AllowFunnel).toEqual({});
      expect((await funnelPreflight()).ok).toBe(true);
    } finally { delete process.env.HATCHABOT_TAILSCALE_BIN; }
  });

  it('reads Funnel\'s configuration: what is public, and where it lands', () => {
    const st = parseFunnelStatus(JSON.stringify({
      AllowFunnel: { 'box.example.com:8443': true, 'box.example.com:443': false, 'box.example.com:10000': true },
      Web: { 'box.example.com:8443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:8092' } } }, 'box.example.com:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:8080' } } } },
      TCP: { 10000: { TCPForward: '127.0.0.1:8080' } },
    }));
    expect(st.readable).toBe(true);
    expect(st.entries.map((e) => e.port)).toEqual([8443, 10000]); // 443 is served to the tailnet only
    expect(targetsPort(st.entries[0]!, 8092)).toBe(true);
    expect(targetsPort(st.entries[0]!, 8080)).toBe(false);
    expect(targetsPort(st.entries[0]!, 809)).toBe(false);
    expect(targetsPort(st.entries[1]!, 8080)).toBe(true); // a raw TCP forward to the private port counts
    expect(parseFunnelStatus('{}')).toEqual({ readable: true, entries: [] });
    expect(parseFunnelStatus('null\n')).toEqual({ readable: true, entries: [] });
    for (const raw of ['', '  ', '[]', '{"AllowFunnel":[]}', '{"Foreground":{"fixture":false}}']) expect(parseFunnelStatus(raw)).toEqual({ readable: false, entries: [] });
    expect(targetsPort({ hostPort: '', port: 8443, targets: ['http://localhost:8092/path?other=:8080'] }, 8080)).toBe(false);
    expect(parseFunnelStatus('not json').readable).toBe(false);
    expect(parseFunnelStatus(undefined).readable).toBe(false);
  });
});

import Database from 'better-sqlite3';
import { Store } from '../src/store/store.js';
import { execFileSync, spawnSync } from 'node:child_process';
import { applyLegacyEnv } from '../src/config/legacyEnv.js';
import { clearLiveSettings } from '../src/config/liveSettings.js';
import { envSettings } from '../src/config/envCatalog.js';
import { agentRow, giveWebChat } from './helpers/publicWorld.js';
import { foreignRequest } from '../src/api/requestOrigin.js';
import { publicConfig } from '../src/api/safeguards.js';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type AddressInfo } from 'node:net';
import { Agent, request as httpRequest } from 'node:http';
import type { FastifyInstance } from 'fastify';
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
import { fullDisk } from './helpers/fullDisk.js';
import { pathEntry } from './helpers/scriptEnv.js';
import { nobodyAt, probeOnly, tableProbe } from './helpers/listenerProbe.js';
import type { ListenerProbe } from '../src/ops/tailnet.js';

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

/**
 * `listener`: who answers at an address the switch does not hold. By default nothing listens at Hatchabot's own
 * public and proxy ports, which these tests never open but for the public one when the switch is on (then the
 * switch holds it): a stand-in that never connects (test/helpers/listenerProbe.ts).
 */
const start = async (env: Record<string, string> = {}, probes = {}, port?: 0, store?: Store, listener?: ListenerProbe) => {
  const ownPorts = () => h ? [h.sessions.publicAccess.config().port, h.sessions.publicAccess.privatePorts().proxy] : [];
  h = await publicApp({
    off: true, fullRoutes: true, probes, port, store, routeDeps: { listenerProbe: listener ?? nobodyAt(ownPorts) },
    env: { HATCHABOT_TAILSCALE_BIN: shim.bin, HATCHABOT_ENV_FILE: envFile, HATCHABOT_PUBLIC_ACCESS_URL: '', HATCHABOT_PUBLIC_URL: `https://${SHIM_DNS}`, ...env },
  });
  const owner = await h.addAccount('owner', { owner: true });
  const login = await h.app.inject({ method: 'POST', url: '/v1/login', payload: { username: 'owner', password: owner.password } });
  // A sign-in that failed fails here, saying why, not later as a refusal of whatever the test asks (HB-0802).
  expect(login.statusCode, login.body).toBe(200);
  const cookie = String(login.headers['set-cookie']).split(';')[0]!;
  expect(cookie).toMatch(/^hatchabot_session=./);
  const call = (method: string, url: string, payload?: unknown, c = cookie) => h!.app.inject({ method: method as 'GET', url, headers: { cookie: c }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  return { h, owner, call, cookie };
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
    // The forward is to the listener for tailscale serve: its own line, with the advice for an entry no command can remove (HB-1861).
    const fail = publicAccessLines(facts).find(line => line.text.includes('listener for tailscale serve (127.0.0.1:8094)'));
    expect(fail?.fix).toMatch(kind === 'foreground' ? /foreground/i : /node name/i);
    expect(fail?.fix).toMatch(/Meanwhile run hatchabot reach off: it closes that listener until the forward is gone\.$/);
    expect(fail?.fix).not.toContain('--set-path');
    expect(changing()).toEqual([]);
  });

  it('keeps targeted verification pending when the listener binding is unknown', async () => {
    await start({}, {}, 0);
    const hp = SHIM_DNS + ':8443';
    const cfg = { AllowFunnel: { [hp]: true }, Web: { [hp]: { Handlers: { '/app': { Proxy: 'http://127.0.0.1:8091' } } } } };
    shim.setConfig(cfg);
    // No probe handed in: under a test runner none connects, so nobody can tell whose it is. It is named with its own command (HB-1862).
    expect(await funnelOff(8091, 8443, { onlyTargeting: true, bindings: [{ port: 8091 }] })).toMatchObject({
      ok: false, command: 'tailscale funnel --https=8443 --set-path=/app off', error: expect.stringContaining('unconfirmed listener address'),
      pendingHandler: { mount: '/app', target: 'http://127.0.0.1:8091', whose: 'unknown' },
    });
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
    // Turned off by neither: an On that never reached Funnel leaves what is there alone. But the private
    // check runs on every pass (S40 review 2, #2; HB-1861): an entry nobody can read may reach a private
    // listener, so the note keeps the check a start makes, and says still that On never reached Funnel.
    expect(recovery).toMatchObject({ blockPrivate: true });
    expect(changing()).toEqual([]);
    expect(shim.config()).toEqual(config);
    expect(readPublicIntent(envFile)).toMatchObject({ verifyPrivate: true, ...(beforeFunnel ? { beforeFunnel: true } : {}) });
    // Whose the entry is still differs (design S99 §2, the table's beforeFunnel row; HB-1862 review 1, #2): a target On handed
    // to Funnel counts an entry nobody can read at its HTTPS port as its own mount left, pending, while one it never handed
    // claims nothing there: the target is done, and the warning is the private check's.
    expect(recovery?.warning).toMatch(beforeFunnel ? /^Public cleanup is incomplete\. Verify private listeners \(EIO\)\. / : /^Public cleanup is incomplete\. Remove Funnel entry \(EIO\)\. /);
    expect(readPublicIntent(envFile)).toMatchObject({ port, funnelPort, ...(beforeFunnel ? { verified: true } : {}) });
    if (!beforeFunnel) expect(readPublicIntent(envFile)?.verified).toBeUndefined();
  });

  it.each(['Off', 'leftover'])('%s removes each matching mount and keeps the other handlers published', async mode => {
    const { h, call } = await start({}, {}, 0);
    const hp = SHIM_DNS + ':8443';
    const mine = { Proxy: 'http://127.0.0.1:' + h.sessions.publicAccess.config().port };
    const other = { '/other/': { Proxy: 'http://localhost:3000' }, '/note': { Text: 'fixture' } };
    const rest = { AllowFunnel: { [hp]: true }, TCP: { 8443: { HTTPS: true } } };
    shim.setConfig({ ...rest, Web: { [hp]: { Handlers: { '/': mine, ...other, '/chat/': mine } } } });
    // They are named: they are on the internet still (HB-2109).
    const notice = expect.stringContaining(`Still on the internet at port 8443, where Hatchabot's public address was: ${hp}/other/ → http://localhost:3000, ${hp}/note → text:fixture.`);
    if (mode === 'Off') {
      const off = await call('POST', '/v1/public-access/off');
      expect(off.statusCode, off.body).toBe(200);
      expect(off.json().notice).toEqual(notice);
    } else {
      expect(await h.routes!.recoverPublicAccess('startup')).toEqual({ leftoverRemoved: true, notice });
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

  // `::` is the app's own for IPv4 too: Node opens it for both families (S109 review 1, #3; S103 release review B).
  it.each(['both main addresses', 'shared management port', 'assigned management port', 'dual-stack wildcard'])('uses the actual listener bindings (%s)', async mode => {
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
    const primary = mode === 'dual-stack wildcard' ? { ...v6, address: '::' } : mode === 'both main addresses' ? v6 : v4;
    vi.spyOn(h.app.server, 'address').mockReturnValue(primary);
    vi.spyOn(h.app, 'addresses').mockReturnValue(mode === 'both main addresses' ? [v4, primary] : [primary]);
    const hp = SHIM_DNS + ':8443';
    const target = mode === 'assigned management port' ? ops : v4;
    const cfg = { AllowFunnel: { [hp]: true }, Web: { [hp]: { Handlers: {
      '/app': { Proxy: 'http://' + target.address + ':' + target.port }, '/other': { Text: 'fixture' },
    } } } };
    shim.setConfig(cfg);
    const off = await call('POST', '/v1/public-access/off');
    expect(off.statusCode, off.body).toBe(200);
    expect(changing()).toEqual([['funnel', '--https=8443', '--set-path=/app', 'off']]);
  });

  // The words for a forward at a port this process holds on another address (S109 review 1, #3): an IPv4-mapped
  // bound address is that IPv4 address, so Hatchabot's own forward there is removed, not called another program's.
  it('an IPv4-mapped bound address holds that IPv4 address (S109 review 1)', async () => {
    const port = 39011;
    vi.stubEnv('PORT', String(port));
    vi.stubEnv('HATCHABOT_OPS_PORT', '39012');
    const { h, call } = await start({}, {}, 0);
    vi.spyOn(h.app, 'addresses').mockReturnValue([{ port, address: '::ffff:127.0.0.1', family: 'IPv6' }]);
    const hp = SHIM_DNS + ':8443';
    shim.setConfig({ AllowFunnel: { [hp]: true }, Web: { [hp]: { Handlers: { '/app': { Proxy: `http://127.0.0.1:${port}` }, '/other': { Text: 'fixture' } } } } });
    const off = await call('POST', '/v1/public-access/off');
    expect(off.statusCode, off.body).toBe(200);
    expect(changing()).toEqual([['funnel', '--https=8443', '--set-path=/app', 'off']]);
  });

  // Docker publishes the memory search door: `::` there is IPv6 alone, so 127.0.0.1 at its port may be another
  // program's, and a forward there stays pending (S109 review 1, #3: every guard kept).
  it.each([['127.0.0.1', false], ['[::1]', true]] as const)('the memory search door\'s `::` is IPv6 alone: a forward to %s at its port is removed as Hatchabot\'s: %s (S109 review 1)', async (host, removed) => {
    vi.stubEnv('HATCHABOT_EMBED_BIND', '::');
    vi.stubEnv('HATCHABOT_EMBED_PORT', '39014');
    const { call } = await start({}, {}, 0);
    const hp = SHIM_DNS + ':8443';
    const cfg = { AllowFunnel: { [hp]: true }, Web: { [hp]: { Handlers: { '/app': { Proxy: `http://${host}:39014` }, '/other': { Text: 'fixture' } } } } };
    shim.setConfig(cfg);
    const off = await call('POST', '/v1/public-access/off');
    if (removed) {
      expect(off.statusCode, off.body).toBe(200);
      expect(changing()).toEqual([['funnel', '--https=8443', '--set-path=/app', 'off']]);
    } else {
      expect(off.statusCode).toBe(409);
      expect(changing()).toEqual([]);
      expect(shim.config()).toEqual(cfg);
    }
  });

  // S109 release review B, #1: the setup guide's command beside another program serves Hatchabot's tailnet entry on
  // a port Funnel cannot publish, so turning public access on or off never touches it (docs/tailscale.md).
  it('turning public access on and off never touches Hatchabot\'s tailnet entry at the port the guide advises beside another program (S109 release review B)', async () => {
    const { h, call } = await start({}, {}, 0);
    const beside = `${SHIM_DNS}:${tailnet.SERVE_BESIDE_PORT}`;
    const entry = { Handlers: { '/': { Proxy: `http://127.0.0.1:${h.sessions.publicAccess.privatePorts().proxy}` } } };
    shim.setConfig({ TCP: { [String(tailnet.SERVE_BESIDE_PORT)]: { HTTPS: true } }, Web: { [beside]: entry } });
    await turnOn(call);
    expect(shim.config().Web![beside]).toEqual(entry);
    expect(shim.config().AllowFunnel?.[beside]).toBeUndefined();
    const off = await call('POST', '/v1/public-access/off');
    expect(off.statusCode, off.body).toBe(200);
    expect(shim.config().Web![beside]).toEqual(entry);
    expect(shim.config().TCP![String(tailnet.SERVE_BESIDE_PORT)]).toEqual({ HTTPS: true });
    expect(shim.calls().filter((c) => c.join(' ').includes(String(tailnet.SERVE_BESIDE_PORT)))).toEqual([]);
  });

  // routes.ts hands the setup guide the app's listener's addresses as they are when asked (S109 review 1, #5).
  it('the setup guide\'s Move hands serve\'s move the addresses the app\'s listener holds, and names another program\'s entry (HB-2057)', async () => {
    // The setup service takes the move when it is made; the addresses, only when it is asked.
    const repoint = vi.spyOn(tailnet, 'repointServe').mockResolvedValue({ moved: [], left: [], others: [{ where: `${SHIM_DNS}:443`, target: '127.0.0.1:39011' }] });
    const { h, call } = await start({}, {}, 0);
    const lan = [{ address: '192.0.2.20', family: 'IPv4', port: 39011 }];
    vi.spyOn(h.app, 'addresses').mockReturnValue(lan);
    vi.spyOn(proxyListener, 'proxyListenerState').mockReturnValue({ listening: true, port: 39015 });
    const info = vi.spyOn(tailnet, 'tailnetInfo').mockResolvedValue({ installed: true, up: true, dns: SHIM_DNS, serving: true, oldPort: true });
    const r = await call('POST', '/v1/tailscale/serve');
    expect(r.statusCode, r.body).toBe(409);
    expect(repoint).toHaveBeenCalledWith(expect.any(Number), expect.objectContaining({ listening: true, port: 39015 }), lan);
    expect(info.mock.calls.every((c) => c[2] === lan)).toBe(true);
    expect(r.json()).toMatchObject({ error: expect.stringContaining('but Hatchabot listens on 192.0.2.20:39011 only'), command: expect.stringMatching(/^tailscale serve --bg --https=8444 http:\/\/127\.0\.0\.1:\d+$/) });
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
    // The service answers at the proxy's port, which this process could not open.
    const { h, call } = await start({}, {}, 0, undefined, tableProbe(p => (p === h?.sessions.publicAccess.privatePorts().proxy ? 'answered' : undefined)));
    const port = h.sessions.publicAccess.privatePorts().proxy;
    vi.spyOn(proxyListener, 'proxyListenerState').mockReturnValue({ listening: false, port, error: 'EADDRINUSE' });
    const hp = SHIM_DNS + ':8443';
    const cfg = { AllowFunnel: { [hp]: true }, Web: { [hp]: { Handlers: { '/other': { Proxy: 'http://127.0.0.1:' + port } } } } };
    shim.setConfig(cfg);
    const off = await call('POST', '/v1/public-access/off');
    expect(off.statusCode).toBe(409);
    // A forward to a private listener is never left as another program's: it stays pending, with its own command, and no notice.
    expect(off.json()).toMatchObject({ command: 'tailscale funnel --https=8443 --set-path=/other off' });
    expect(off.json().notice).toBeUndefined();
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
        'reader', join(process.cwd(), 'scripts/service-env.sh')], { cwd: dir, env: { HOME: dir, PATH: pathEntry(dir) + ':/usr/bin:/bin' }, encoding: 'utf8' });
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

  /** The program below comes to Funnel's address once On has looked there: On refuses one that it finds (HB-2057). */
  const afterTheLook = () => vi.spyOn(tailnet, 'funnelPreflight').mockResolvedValueOnce({ ok: true, dns: SHIM_DNS, missing: [] });

  it('preserves an unrelated Funnel entry when the listener bind fails', async () => {
    const { h, call } = await start({}, {}, 0);
    const entry = { AllowFunnel: { [SHIM_DNS + ':8443']: true }, Web: { [SHIM_DNS + ':8443']: { Handlers: { '/': { Proxy: 'http://127.0.0.1:39004' } } } } };
    shim.setConfig(entry);
    afterTheLook();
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
      afterTheLook();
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
    expect(r.json()).toMatchObject({ error: 'Turn on Funnel (EIO)', blockPrivate: true });
    expect(notes).toEqual([true]);
    expect(changing()).toEqual([]);
    expect(shim.config()).toEqual(entry);
    expect(h.sessions.publicAccess.status()).toMatchObject({ on: false, listening: false });
    // The rollback checks the private listeners too, though On never reached Funnel (S40 review 2, #2; HB-1861):
    // the forwards funnelOn refused for are still there, so the note keeps the check a start makes for them.
    expect(readPublicIntent(envFile)).toMatchObject({ beforeFunnel: true, verifyPrivate: true });
  });

  it('removes a forward to the public listener for a target On never handed to Funnel, and keeps the other service at its HTTPS port (HB-1707)', async () => {
    // Nothing listens at the older target's port (38123) either.
    const { h, call } = await start({ HATCHABOT_PUBLIC_FUNNEL_PORT: '10000' }, {}, 0, undefined, nobodyAt(() => [h.sessions.publicAccess.config().port, 38123]));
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
      afterTheLook();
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
      afterTheLook();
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
    // Its answer in the message: the one failure seen (HB-0802) kept no text.
    expect(r.statusCode, r.body).toBe(400);
    expect(r.json().confirmText).toBe('This makes your sign-in page reachable from the internet.');
    expect(changing(), JSON.stringify(shim.calls())).toEqual([]);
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
    const log = vi.spyOn(h.app.log, 'warn');
    shim.failFunnel('Funnel is not enabled on your tailnet.\nTo enable, visit:\n\n         https://login.tailscale.com/f/funnel?node=abc123\n');
    const r = await switchOn({ h, call });
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toBe('Turn on Funnel (EIO)');
    expect(r.json().missing).toEqual([{ what: 'This machine is not allowed to use Funnel yet.', fix: expect.stringContaining('funnel` node attribute'), link: 'https://login.tailscale.com/admin/acls/file' }]);
    expect(r.body + JSON.stringify(log.mock.calls)).not.toContain('abc123');
    expect(h.sessions.publicAccess.status()).toMatchObject({ on: false, serving: false, listening: false });
    expect(envNow().has('HATCHABOT_PUBLIC_ACCESS')).toBe(false);
    expect(shim.config().AllowFunnel ?? {}).toEqual({});
  });

  // HB-2108: "Turn on Funnel (EIO)" was all there was, on the page, in the CLI and in the log.
  it.each([
    ['a service user it takes no change from: the command that allows it',
      "sending serve config: Access denied: serve config denied\n\nUse 'sudo tailscale funnel --bg --https=8443 http://127.0.0.1:8092'.\nTo not require root, use 'sudo tailscale set --operator=$USER' once.\n",
      'Tailscale takes no change from the user Hatchabot runs as (access denied).', 'Run `sudo tailscale set --operator=$USER` as that user, once, then turn public access on again.'],
    ['anything else: its own first words', '\nUnable to turn on Funnel while shields-up is enabled\nmore about it\n',
      'Tailscale refused: Unable to turn on Funnel while shields-up is enabled.', 'Check that `tailscale status` answers, put that right, then turn public access on again.'],
    ['its own words, without what names this machine or its user',
      'box.example-tailnet.ts.net at 100.64.0.7 (/home/grandma/tailscale): log in at https://login.tailscale.com/a/1f2e3d, see https://tailscale.com/s/https\n',
      'Tailscale refused: … at … (~/tailscale): log in at … see https://tailscale.com/s/https.', expect.any(String)],
    ['no answer in time', '', 'Tailscale did not turn Funnel on, and gave no reason in time.', expect.stringContaining('tailscale status')],
  ])('says why Tailscale refused, in the answer and in the log: %s', async (_what, said, what, fix) => {
    const { h, call } = await start();
    const log = vi.spyOn(h.app.log, 'warn');
    shim.failFunnel(said);
    const r = await switchOn({ h, call });
    expect(r.statusCode).toBe(409);
    expect(r.json()).toMatchObject({ error: 'Turn on Funnel (EIO)', missing: [{ what, fix }] });
    const lines = log.mock.calls.filter((c) => String(c[1]).startsWith('public.funnel_refused'));
    expect(lines).toEqual([[{ reason: [`${r.json().missing[0].what} ${r.json().missing[0].fix}`] }, 'public.funnel_refused']]);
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

  it('turns off, and says so, on a full disk that cannot take the record of it (HB-2167)', async () => {
    const { h, call } = await start();
    await turnOn(call);
    const freeDisk = fullDisk(h.store.rawDb());
    const off = await call('POST', '/v1/public-access/off', {});
    freeDisk();
    expect([off.statusCode, off.json()]).toEqual([200, { on: false, serving: false }]);
    expect(shim.config().AllowFunnel ?? {}).toEqual({});
    expect(h.sessions.publicAccess.config().on).toBe(false);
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
    // Nothing listens at the noted target's port (38001).
    const { call } = await start({}, {}, 0, undefined, nobodyAt(() => [38001]));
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
      // Every entry that lands on the public listener goes, whichever port, when nothing listens there (the probe says so; HB-1862).
      expect((await funnelOff(port, 8443, { probe: nobodyAt(() => [port]) })).ok).toBe(true);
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

// ---- whose a Funnel forward is (HB-1862, HB-2047, design S99-a) -------------------------

describe('a Funnel forward is Hatchabot\'s only when it holds the listener, or nobody answers there (HB-1862)', () => {
  beforeEach(() => { vi.spyOn(publicSettings, 'verifyPublicSettingsOff').mockResolvedValue(); });

  /** Another program on this machine: a listener this test opens (listen(0) on loopback), closed after it. */
  const otherProgram = async () => {
    const server = createServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    let open = true;
    const close = async () => { if (open) { open = false; await new Promise((resolve) => server.close(resolve)); } };
    onTestFinished(close);
    return { port, close };
  };
  /** Its own mount, on an HTTPS port of its own. */
  const ownMount = (port: number, funnelPort = 10000) => {
    const hp = `${SHIM_DNS}:${funnelPort}`;
    return { AllowFunnel: { [hp]: true }, Web: { [hp]: { Handlers: { '/': { Proxy: `http://127.0.0.1:${port}` } } } } };
  };
  const records = () => h!.store.listSecurityLog().map((e) => ({ kind: e.kind, detail: e.detail as Record<string, unknown> }));
  const saidRemoved = () => records().filter((r) => r.detail?.funnelRemoved === true || r.detail?.removed === true);

  /**
   * A program listens at the public port; On is taken past its connect check (the program was not
   * there yet when it looked) and its bind fails. The probe connects for real, only to that port.
   */
  const failedOn = async () => {
    const other = await otherProgram();
    let looked = false;
    const real = probeOnly(() => [other.port]);
    const probe: ListenerProbe = async (ip, port) => { if (!looked) { looked = true; return 'refused'; } return real(ip, port); };
    const { h, call } = await start({ HATCHABOT_PUBLIC_PORT: String(other.port) }, {}, undefined, undefined, probe);
    const entry = ownMount(other.port);
    shim.setConfig(entry);
    const on = await call('POST', '/v1/public-access/on', { confirm: true });
    return { h, call, other, entry, on, real };
  };

  it('a failed On leaves the other program\'s forward alone, and says so with its command (test 1)', async () => {
    const { h, call, entry, on } = await failedOn();
    expect(on.statusCode).toBe(409);
    expect(on.json()).toMatchObject({ error: expect.stringContaining('EADDRINUSE'), notice: expect.stringContaining('tailscale funnel --https=10000 --set-path=/ off') });
    expect(on.json().warning).toBeUndefined();
    expect(on.json().notice).not.toContain(SHIM_DNS);
    expect(changing()).toEqual([]);
    expect(shim.config()).toEqual(entry);
    expect(existsSync(publicIntentPath(envFile))).toBe(false);
    // A look and a start leave it too, and say the same.
    const status = (await call('GET', '/v1/public-access')).json();
    expect(status.recovered).toEqual({ notice: expect.stringContaining('--https=10000') });
    expect(await h.routes!.recoverPublicAccess('startup')).toEqual({ notice: expect.stringContaining('--https=10000') });
    expect(changing()).toEqual([]);
    expect(shim.config()).toEqual(entry);
    // Nothing on the record says a forward was removed.
    expect(saidRemoved()).toEqual([]);
    expect(records().map((r) => r.kind)).not.toContain('public.funnel_leftover');
  });

  it('once that program has gone, the next look removes the forward nobody answers behind (test 2)', async () => {
    const { call, other, on } = await failedOn();
    expect(on.statusCode).toBe(409);
    // A look while it runs leaves the forward (and remembers that); once it has gone, the same listing is judged again.
    expect((await call('GET', '/v1/public-access')).json().recovered).toEqual({ notice: expect.stringContaining('--https=10000') });
    await other.close();
    const status = (await call('GET', '/v1/public-access')).json();
    expect(status.recovered).toEqual({ leftoverRemoved: true });
    expect(changing()).toEqual([['funnel', '--https=10000', '--set-path=/', 'off']]);
    expect(shim.config().AllowFunnel).toEqual({});
    expect(records().find((r) => r.kind === 'public.funnel_leftover')?.detail).toMatchObject({ removed: true });
  });

  it('a note that cannot be read after the failure leaves it alone too (test 3)', async () => {
    const other = await otherProgram();
    const { call } = await start({ HATCHABOT_PUBLIC_PORT: String(other.port) }, {}, undefined, undefined, probeOnly(() => [other.port]));
    const entry = ownMount(other.port);
    shim.setConfig(entry);
    // What a failed On leaves when its rollback could not finish, made unreadable.
    writeFileSync(publicIntentPath(envFile), '{');
    // Off works from today's target, as if Hatchabot had handed it to Funnel.
    const off = (await call('POST', '/v1/public-access/off')).json();
    expect(off.warning).toContain('Read switch note (EINVAL)');
    expect(off.notice).toContain('tailscale funnel --https=10000 --set-path=/ off');
    expect(changing()).toEqual([]);
    expect(shim.config()).toEqual(entry);
  });

  it('an older note of an On that never reached Funnel leaves it alone too (test 3)', async () => {
    const other = await otherProgram();
    writePublicIntent({ port: other.port, funnelPort: 8443, beforeFunnel: true }, envFile);
    const { call } = await start({ HATCHABOT_PUBLIC_PORT: String(other.port) }, {}, undefined, undefined, probeOnly(() => [other.port]));
    const entry = ownMount(other.port);
    shim.setConfig(entry);
    expect((await call('GET', '/v1/public-access')).json().recovered).toEqual({ rolledBack: true, notice: expect.stringContaining('--https=10000') });
    expect(changing()).toEqual([]);
    expect(shim.config()).toEqual(entry);
    expect(existsSync(publicIntentPath(envFile))).toBe(false);
    expect(saidRemoved()).toEqual([]);
  });

  it('after it, On on a free port succeeds and the other program\'s forward stays (test 5)', async () => {
    const { call, entry, on } = await failedOn();
    expect(on.statusCode).toBe(409);
    vi.stubEnv('HATCHABOT_PUBLIC_PORT', String(await freePort()));
    await turnOn(call);
    expect(shim.config().Web?.[`${SHIM_DNS}:10000`]).toEqual(entry.Web[`${SHIM_DNS}:10000`]);
    expect(shim.config().AllowFunnel).toMatchObject(entry.AllowFunnel);
  });

  it('Off while the listener is held removes its forwards without asking who answers; [::ffff:127.0.0.1] is the same address (test 4)', async () => {
    const probe = nobodyAt(() => []);
    const { h, call } = await start({}, {}, 0, undefined, probe);
    await turnOn(call);
    const { port } = h.sessions.publicAccess.config();
    const hp = `${SHIM_DNS}:10000`;
    shim.setConfig({ ...shim.config(), AllowFunnel: { ...shim.config().AllowFunnel, [hp]: true },
      Web: { ...shim.config().Web, [hp]: { Handlers: { '/': { Proxy: `http://[::ffff:127.0.0.1]:${port}` } } } } });
    probe.asked.length = 0;
    const off = await call('POST', '/v1/public-access/off');
    expect(off.statusCode, off.body).toBe(200);
    expect(probe.asked).toEqual([]);
    expect(changing().slice(-2).map((c) => c.join(' ')).sort()).toEqual(['funnel --https=10000 --set-path=/ off', 'funnel --https=8443 --set-path=/ off']);
    expect(shim.config().AllowFunnel).toEqual({});
    expect(records().find((r) => r.kind === 'public.off')?.detail).toMatchObject({ funnelRemoved: true });
  });

  it('a forward to localhost cannot be told: it stays pending, named with its own command (test 4)', async () => {
    const { h, call } = await start({}, {}, 0);
    const { port } = h.sessions.publicAccess.config();
    const hp = `${SHIM_DNS}:8443`;
    const entry = { AllowFunnel: { [hp]: true }, Web: { [hp]: { Handlers: { '/': { Proxy: `http://localhost:${port}` } } } } };
    shim.setConfig(entry);
    const off = (await call('POST', '/v1/public-access/off')).json();
    expect(off.command).toBe('tailscale funnel --https=8443 --set-path=/ off');
    expect(off.warning).toContain(`cannot tell whether the Funnel forward to http://localhost:${port} is its own`);
    expect(shim.config()).toEqual(entry);
  });

  it('a removal Tailscale refuses while the listener is held is done by the next look, with nobody there (test 6)', async () => {
    const { h, call } = await start({}, {}, 0);
    const { port } = h.sessions.publicAccess.config();
    const old = `${SHIM_DNS}:10000`;
    shim.setConfig({ AllowFunnel: { [old]: true }, Web: { [old]: { Handlers: { '/': { Proxy: `http://127.0.0.1:${port}` } } } } });
    shim.failOff(10000);
    shim.failFunnel('fixture refusal');
    const on = await switchOn({ h, call });
    expect(on.json().error).toBe('Turn on Funnel (EIO)');
    expect(on.json().warning).toContain('Remove Funnel entry');
    expect(shim.config().AllowFunnel).toEqual({ [old]: true });
    shim.failOff(false);
    expect((await call('GET', '/v1/public-access')).json().recovered).toEqual({ rolledBack: true });
    expect(shim.config().AllowFunnel).toEqual({});
  });

  it('two handlers on one HTTPS port: the warning names the one left pending, not the unrelated one before it (test 7)', async () => {
    const { h, call } = await start({}, {}, 0);
    const { port } = h.sessions.publicAccess.config();
    const hp = `${SHIM_DNS}:8443`;
    const entry = { AllowFunnel: { [hp]: true }, Web: { [hp]: { Handlers: {
      '/a': { Proxy: `http://127.0.0.2:${port}` }, '/b': { Proxy: `http://localhost:${port}` },
    } } } };
    shim.setConfig(entry);
    const off = (await call('POST', '/v1/public-access/off')).json();
    expect(off.command).toBe('tailscale funnel --https=8443 --set-path=/b off');
    expect(shim.config()).toEqual(entry);
  });

  it('a probe that gets no answer leaves the forward pending, with its command (test 8)', async () => {
    const { h, call } = await start({}, {}, 0, undefined, tableProbe(() => 'unknown'));
    const { port } = h.sessions.publicAccess.config();
    const hp = `${SHIM_DNS}:10000`;
    const entry = { AllowFunnel: { [hp]: true }, Web: { [hp]: { Handlers: { '/': { Proxy: `http://127.0.0.1:${port}` } } } } };
    shim.setConfig(entry);
    const status = (await call('GET', '/v1/public-access')).json();
    expect(status.recovered).toMatchObject({ command: 'tailscale funnel --https=10000 --set-path=/ off', warning: expect.stringContaining('cannot tell') });
    expect(changing()).toEqual([]);
    expect(shim.config()).toEqual(entry);
    expect(saidRemoved()).toEqual([]);
  });

  it('On refuses before its note when something already listens at the public port (test 9)', async () => {
    const other = await otherProgram();
    const { call } = await start({ HATCHABOT_PUBLIC_PORT: String(other.port) }, {}, undefined, undefined, probeOnly(() => [other.port]));
    const note = vi.spyOn(switchNote, 'writePublicIntent');
    const on = await call('POST', '/v1/public-access/on', { confirm: true });
    expect(on.statusCode).toBe(409);
    expect(on.json().error).toBe(`Something already listens on 127.0.0.1:${other.port}: choose another HATCHABOT_PUBLIC_PORT or stop it.`);
    expect(note).not.toHaveBeenCalled();
    expect(changing()).toEqual([]);
    expect(envNow().has('HATCHABOT_PUBLIC_ACCESS')).toBe(false);
  });

  /** The answer and the record say Hatchabot's own forward reached another program and was removed (design S99 R10, as main did). */
  const saidReachedOther = (notice: unknown) => {
    expect(notice).toEqual(expect.stringMatching(/Hatchabot's own Tailscale Funnel forward to port \d+ reached another program that listens there now: Hatchabot removed it/));
    expect(records()).toContainEqual({ kind: 'public.funnel_removed', detail: expect.objectContaining({ reachedOther: true, removed: true, notice }) });
  };

  it('public on, another program takes the public port, Off removes Hatchabot\'s own forward and says it reached that program (test 11)', async () => {
    const other = await otherProgram();
    // Public access is on, but the listener never opened here: another program holds the port.
    const { call } = await start({ HATCHABOT_PUBLIC_ACCESS: 'funnel', HATCHABOT_PUBLIC_PORT: String(other.port) }, {}, undefined, undefined, probeOnly(() => [other.port]));
    shim.setConfig(ownMount(other.port, 8443));
    const off = await call('POST', '/v1/public-access/off');
    expect(off.statusCode, off.body).toBe(200);
    expect(off.json().warning).toBeUndefined();
    expect(changing()).toEqual([['funnel', '--https=8443', '--set-path=/', 'off']]);
    expect(shim.config().AllowFunnel ?? {}).toEqual({});
    saidReachedOther(off.json().notice);
    expect(records().find((r) => r.kind === 'public.off')?.detail).toMatchObject({ funnelRemoved: true, notice: off.json().notice });
  });

  it('a start with the note of an On that reached Funnel removes that forward too, and says so (test 11)', async () => {
    const other = await otherProgram();
    writePublicIntent({ port: other.port, funnelPort: 8443 }, envFile);
    const { h } = await start({ HATCHABOT_PUBLIC_PORT: String(other.port) }, {}, undefined, undefined, probeOnly(() => [other.port]));
    shim.setConfig(ownMount(other.port, 8443));
    const rec = await h.routes!.recoverPublicAccess('startup');
    expect(rec).toMatchObject({ rolledBack: true });
    expect(rec?.warning).toBeUndefined();
    expect(changing()).toEqual([['funnel', '--https=8443', '--set-path=/', 'off']]);
    expect(existsSync(publicIntentPath(envFile))).toBe(false);
    saidReachedOther(rec?.notice);
    expect(records().find((r) => r.kind === 'public.recovered')?.detail).toMatchObject({ funnelRemoved: true, notice: rec?.notice });
  });

  it('a failed On after its Funnel step, with another program now at the public port, removes its own forward and says so (test 11)', async () => {
    const other = await otherProgram();
    let looked = false;
    const real = probeOnly(() => [other.port]);
    // The program came after On's connect check; the listener this process reports is not one it holds.
    const probe: ListenerProbe = async (ip, port) => { if (!looked) { looked = true; return 'refused'; } return real(ip, port); };
    const { h, call } = await start({ HATCHABOT_PUBLIC_PORT: String(other.port) }, {}, undefined, undefined, probe);
    vi.spyOn(h.sessions.publicAccess, 'syncListener').mockResolvedValue({ listening: true });
    vi.spyOn(tailnet, 'funnelOn').mockImplementation(async (port, funnelPort, _main, _proxy, beforeChange) => {
      beforeChange?.();
      shim.setConfig(ownMount(port, funnelPort));
      return { ok: true, url: `https://${SHIM_DNS}:${funnelPort}` };
    });
    vi.spyOn(tailnet, 'writeEnvVar').mockResolvedValueOnce({ ok: false, error: 'fixture: the settings file is busy' });
    vi.stubEnv('HATCHABOT_PUBLIC_FUNNEL_PORT', '8443');
    const on = await call('POST', '/v1/public-access/on', { confirm: true });
    expect(on.statusCode).toBe(409);
    expect(on.json()).toMatchObject({ error: 'Save public settings (EIO)' });
    expect(on.json().warning).toBeUndefined();
    expect(changing()).toEqual([['funnel', '--https=8443', '--set-path=/', 'off']]);
    expect(shim.config().AllowFunnel ?? {}).toEqual({});
    saidReachedOther(on.json().notice);
  });

  it('Hatchabot\'s own forward that Tailscale will not remove, now reaching another program, stays pending with its command (test 11)', async () => {
    const other = await otherProgram();
    writePublicIntent({ port: other.port, funnelPort: 8443 }, envFile);
    const { call } = await start({ HATCHABOT_PUBLIC_PORT: String(other.port) }, {}, undefined, undefined, probeOnly(() => [other.port]));
    const entry = ownMount(other.port, 8443);
    shim.setConfig(entry);
    shim.failOff(true);
    const status = (await call('GET', '/v1/public-access')).json();
    expect(status.recovered).toMatchObject({ command: 'tailscale funnel --https=8443 --set-path=/ off', warning: expect.stringContaining('Hatchabot\'s own Funnel forward reaches another program') });
    expect(shim.config()).toEqual(entry);
    expect(readPublicIntent(envFile)).toMatchObject({ port: other.port, funnelPort: 8443 });
    expect(records().filter((r) => r.kind === 'public.funnel_removed')).toEqual([]);
  });

  it('a Funnel handler on 443 to the listener for tailscale serve stays pending, with both commands (test 19)', async () => {
    const { h, call } = await start({}, {}, 0);
    const { port } = h.sessions.publicAccess.config();
    const proxy = h.sessions.publicAccess.privatePorts().proxy;
    writePublicIntent({ port, funnelPort: 443 }, envFile);
    const hp = `${SHIM_DNS}:443`;
    const entry = { AllowFunnel: { [hp]: true }, Web: { [hp]: { Handlers: { '/': { Proxy: `http://127.0.0.1:${proxy}` } } } } };
    shim.setConfig(entry);
    const off = (await call('POST', '/v1/public-access/off')).json();
    expect(off.command).toBe(`tailscale funnel --https=443 --set-path=/ off, then tailscale serve --bg http://127.0.0.1:${proxy}`);
    expect(off.warning).toContain('tailscale serve on 443');
    expect(changing()).toEqual([]);
    expect(shim.config()).toEqual(entry);
  });

  it('another program\'s / on Hatchabot\'s own HTTPS port, with access off and no note: Off finishes, starts do not warn, On is not held (review 1, #2)', async () => {
    const other = await otherProgram();
    const { h, call } = await start({ HATCHABOT_PUBLIC_PORT: String(other.port) }, {}, undefined, undefined, probeOnly(() => [other.port]));
    const entry = ownMount(other.port, 8443);
    shim.setConfig(entry);
    const off = await call('POST', '/v1/public-access/off');
    expect(off.statusCode, off.body).toBe(200);
    expect(off.json()).toMatchObject({ notice: expect.stringContaining('tailscale funnel --https=8443 --set-path=/ off') });
    expect(off.json().warning).toBeUndefined();
    expect(existsSync(publicIntentPath(envFile))).toBe(false);
    expect(changing()).toEqual([]);
    expect(shim.config()).toEqual(entry);
    const started = await h.routes!.recoverPublicAccess('startup');
    expect(started?.warning).toBeUndefined();
    expect(started?.blockPrivate).toBeUndefined();
    // On, at a port and an HTTPS port of its own, is not refused for it, and the other program's forward stays.
    vi.stubEnv('HATCHABOT_PUBLIC_PORT', String(await freePort()));
    vi.stubEnv('HATCHABOT_PUBLIC_FUNNEL_PORT', '10000');
    await turnOn(call);
    expect(shim.config().Web?.[`${SHIM_DNS}:8443`]).toEqual(entry.Web[`${SHIM_DNS}:8443`]);
  });

  it('that target, kept by a pass that could not finish, is journaled as never handed: the next look leaves the forward alone too (review 1, #2)', async () => {
    const other = await otherProgram();
    const { call } = await start({ HATCHABOT_PUBLIC_PORT: String(other.port) }, {}, undefined, undefined, probeOnly(() => [other.port]));
    const entry = ownMount(other.port, 8443);
    shim.setConfig(entry);
    vi.mocked(publicSettings.verifyPublicSettingsOff).mockRejectedValueOnce(Object.assign(new Error('fixture readback'), { code: 'EBUSY' }));
    // The journal a crash would leave (written before the first removal) says so too, not only the note after it.
    const remove = tailnet.funnelOff;
    const journaled: unknown[] = [];
    vi.spyOn(tailnet, 'funnelOff').mockImplementation(async (...args) => { journaled.push(readPublicIntent(envFile)); return remove(...args); });
    expect((await call('POST', '/v1/public-access/off')).json().warning).toContain('Verify public settings (EBUSY)');
    expect(journaled[0]).toMatchObject({ port: other.port, funnelPort: 8443, beforeFunnel: true });
    vi.mocked(tailnet.funnelOff).mockRestore();
    expect(readPublicIntent(envFile)).toMatchObject({ port: other.port, funnelPort: 8443, beforeFunnel: true });
    expect((await call('GET', '/v1/public-access')).json().recovered).toEqual({ rolledBack: true, notice: expect.stringContaining('--https=8443') });
    expect(existsSync(publicIntentPath(envFile))).toBe(false);
    expect(shim.config()).toEqual(entry);
  });

  it('a removal Tailscale refuses is not recorded as removed (review 1, #3a)', async () => {
    const { h, call } = await start({}, {}, 0);
    const { port } = h.sessions.publicAccess.config();
    const hp = `${SHIM_DNS}:10000`;
    shim.setConfig({ AllowFunnel: { [hp]: true }, Web: { [hp]: { Handlers: { '/': { Proxy: `http://127.0.0.1:${port}` } } } } });
    shim.failOff(true);
    const status = (await call('GET', '/v1/public-access')).json();
    expect(status.recovered.warning).toContain('Remove Funnel entry');
    expect(status.recovered.leftoverRemoved).toBeUndefined();
    expect(records().find((r) => r.kind === 'public.funnel_leftover')?.detail).toMatchObject({ removed: false });
    expect(saidRemoved()).toEqual([]);
  });

  it('a held-Off start that cannot tell whose the public port\'s forward is warns, keeps the public listener closed, and does not refuse (review 1, #3g)', async () => {
    const file = join(dir, 'fixture.sqlite');
    writeFileSync(file + '.public-off-unkept.1234', '');
    fixtureDb = new Database(file);
    const { h } = await start({}, {}, undefined, new Store(fixtureDb), tableProbe(() => 'unknown'));
    const { port } = h.sessions.publicAccess.config();
    const hp = `${SHIM_DNS}:10000`;
    const entry = { AllowFunnel: { [hp]: true }, Web: { [hp]: { Handlers: { '/': { Proxy: `http://127.0.0.1:${port}` } } } } };
    shim.setConfig(entry);
    const rec = await h.routes!.recoverPublicAccess('startup');
    expect(rec).toMatchObject({ warning: expect.stringContaining('cannot tell'), command: 'tailscale funnel --https=10000 --set-path=/ off' });
    expect(rec?.blockPrivate).toBeUndefined();
    expect(h.sessions.publicAccess.status().listening).toBe(false);
    expect(shim.config()).toEqual(entry);
    // Something is left to judge at the public port: the mark holds on, settings off or not (HB-1861, review 1 #8c).
    expect(existsSync(file + '.public-off-unkept.1234')).toBe(true);
  });

  it('a held-Off start with nothing left at any Hatchabot port and its settings off lets go of the mark (HB-1861, design S99 §3.6)', async () => {
    const file = join(dir, 'fixture.sqlite');
    writeFileSync(file + '.public-off-unkept.1234', '');
    fixtureDb = new Database(file);
    const { h } = await start({}, {}, undefined, new Store(fixtureDb), tableProbe(() => 'unknown'));
    shim.setConfig({});
    expect(await h.routes!.recoverPublicAccess('startup', undefined, { main: 8080, proxy: 8094 })).toEqual({});
    expect(existsSync(file + '.public-off-unkept.1234')).toBe(false);
  });

  it('while another program\'s forward stays, a look says so without another pass, and the log names it once (review 1, #5)', async () => {
    const { h, call, on } = await failedOn();
    expect(on.statusCode).toBe(409);
    const warn = vi.spyOn(h.app.log, 'warn');
    const foreignLines = () => warn.mock.calls.filter((c) => c.includes('public.funnel_foreign')).length;
    expect((await call('GET', '/v1/public-access')).json().recovered).toEqual({ notice: expect.stringContaining('--https=10000') });
    const before = shim.calls().length;
    expect((await call('GET', '/v1/public-access')).json().recovered).toEqual({ notice: expect.stringContaining('--https=10000') });
    // The second look only read Funnel's listing (for safeguard d and for the leftover check), as a look with nothing to do does:
    // funnelOff made no pass (it would read the listing before and after, and ask the node's name).
    expect(shim.calls().slice(before).filter((c) => c[0] !== '--version')).toEqual([['funnel', 'status', '--json'], ['funnel', 'status', '--json']]);
    // An Off makes its own pass and finds the same forward: the log does not say it again.
    expect((await call('POST', '/v1/public-access/off')).statusCode).toBe(200);
    expect(foreignLines()).toBe(0);
  });

  it('the notice names an earlier public port as such (review 1, #6a)', async () => {
    const other = await otherProgram();
    writePublicIntent({ port: 39123, funnelPort: 8443, additionalTargets: [{ port: other.port, funnelPort: 10000 }] }, envFile);
    const { call } = await start({}, {}, 0, undefined, probeOnly(() => [other.port]));
    shim.setConfig(ownMount(other.port));
    const status = (await call('GET', '/v1/public-access')).json();
    expect(status.recovered.notice).toContain(`port ${other.port}, an earlier public port of Hatchabot's`);
  });

  it('the doctor tells another program\'s forward at the closed public port from a leftover (test 20)', async () => {
    vi.stubEnv('HATCHABOT_TAILSCALE_BIN', shim.bin);
    const other = await otherProgram();
    shim.setConfig(ownMount(other.port));
    const facts = (listener: ListenerProbe) => publicAccessFacts({ HATCHABOT_PUBLIC_PORT: String(other.port) }, join(dir, 'missing'), 8080, {
      autoUpgrade: async () => ({ ok: true }), envPath: envFile, listener,
    });
    const answered = publicAccessLines(await facts(probeOnly(() => [other.port]))).find((line) => /Funnel/.test(line.text));
    expect(answered?.text).toContain('another program');
    expect(answered?.fix).toContain('remove it with tailscale funnel --https=10000 --set-path=/ off.');
    await other.close();
    const leftover = publicAccessLines(await facts(probeOnly(() => [other.port]))).find((line) => /Funnel/.test(line.text));
    expect(leftover).toMatchObject({ text: expect.stringContaining('still points'), fix: 'hatchabot reach off' });
  });
});

describe('the listener for tailscale serve is held while Funnel publishes it (HB-1861, design S99 §3)', () => {
  beforeEach(() => { vi.spyOn(publicSettings, 'verifyPublicSettingsOff').mockResolvedValue(); });
  afterEach(() => { proxyListener.releaseProxy(); tailnet.lookForTailscaleAt(undefined); });

  /** The listener for tailscale serve, as the start opens it, on a port the kernel chose (listen(0)); HATCHABOT_PROXY_PORT names it. */
  const openServe = async (app: FastifyInstance) => {
    const l = await proxyListener.openProxyListener(app, 0, process.env, { peerUser: async () => 0, ownUid: 1000 });
    if (!l.listening) throw new Error(`no listener for tailscale serve: ${l.error}`);
    onTestFinished(() => l.close());
    vi.stubEnv('HATCHABOT_PROXY_PORT', String(l.port));
    return l;
  };
  /** Funnel publishes that listener on an HTTPS port of its own, one Off does not remove (Hatchabot's is 8443). */
  const toServe = (port: number, funnelPort = 10000) => {
    const hp = `${SHIM_DNS}:${funnelPort}`;
    return { AllowFunnel: { [hp]: true }, Web: { [hp]: { Handlers: { '/': { Proxy: `http://127.0.0.1:${port}` } } } } };
  };
  /** Funnel publishes `target` on an HTTPS port: a web handler for a URL, a raw TCP forward for host:port. */
  const forwardTo = (target: string, funnelPort = 10000) => {
    const hp = `${SHIM_DNS}:${funnelPort}`;
    return target.includes('://')
      ? { AllowFunnel: { [hp]: true }, Web: { [hp]: { Handlers: { '/': { Proxy: target } } } } }
      : { AllowFunnel: { [hp]: true }, TCP: { [funnelPort]: { TCPForward: target } } };
  };
  type Answer = { status: number; body: string; connection?: string } | { status?: undefined; error: string };
  /** A request through it as tailscaled sends one, on `agent`'s connection (a fresh one by default). */
  const viaTailnet = (port: number, method: string, url: string, cookie?: string, agent: Agent | false = false, payload?: unknown) => new Promise<Answer>((resolve) => {
    const body = payload === undefined ? undefined : JSON.stringify(payload);
    const r = httpRequest({ host: '127.0.0.1', port, path: url, method, agent, headers: {
      'x-forwarded-for': '100.64.0.7', ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}),
    } }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text, connection: res.headers.connection }));
    });
    r.on('error', (err: NodeJS.ErrnoException) => resolve({ error: err.code ?? String(err) }));
    r.end(body);
  });
  const page = { status: 503, body: `${proxyListener.HELD_PAGE}\n` };
  const heldWords = (port: number, funnelPort = 10000) => `Hatchabot closed its tailnet address (the listener for tailscale serve, 127.0.0.1:${port}) because Tailscale Funnel publishes it to the internet: ${SHIM_DNS}:${funnelPort}/ → http://127.0.0.1:${port}. Remove it with tailscale funnel --https=${funnelPort} --set-path=/ off, then open Reach at this machine's own address (port `;

  it('Off that cannot remove a forward to it holds it: tailnet requests get the page, Off made through it gets its 409 and closes, and the port stays bound (test 13)', async () => {
    const { h, cookie } = await start({}, {}, 0);
    // The app's own listener, as the start opens it: the owner's way in.
    await h.app.listen({ port: 0, host: '127.0.0.1' });
    const own = (h.app.server.address() as AddressInfo).port;
    const serve = await openServe(h.app);
    shim.setConfig(toServe(serve.port));
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    onTestFinished(() => agent.destroy());
    expect(await viaTailnet(serve.port, 'GET', '/v1/config', cookie, agent)).toMatchObject({ status: 200 });
    // Off from a tailnet device, on its keep-alive connection: the answer arrives, and closes it.
    const off = await viaTailnet(serve.port, 'POST', '/v1/public-access/off', cookie, agent);
    expect(off).toMatchObject({ status: 409, connection: 'close' });
    const body = JSON.parse(off.status ? off.body : '{}');
    expect(body).toMatchObject({ blockPrivate: true, warning: expect.stringContaining(heldWords(serve.port)) });
    expect(body.warning).toMatch(/or run hatchabot reach status: the first look that finds no forward opens it again\.$/);
    expect(proxyListener.proxyHeld()).toBe(true);
    expect(await viaTailnet(serve.port, 'GET', '/v1/config', cookie)).toMatchObject(page);
    expect(proxyListener.proxyListenerState()).toEqual({ listening: true, port: serve.port, held: true });
    // Left as it was, and the start's check kept.
    expect(shim.config()).toEqual(toServe(serve.port));
    expect(readPublicIntent(envFile)?.verifyPrivate).toBe(true);
    // The private address is never held: it is the owner's way in.
    expect(await viaTailnet(own, 'GET', '/v1/config', cookie)).toMatchObject({ status: 200 });
  });

  // The rule the switch holds by, the doctor's too (review 1, #1): at its port, an address that may be 127.0.0.1 is it; one that cannot is not (D1).
  const lan = Object.values(networkInterfaces()).flat().find((n) => n?.family === 'IPv4' && !n.internal)?.address ?? '192.0.2.10';
  it.each([
    ['http://127.0.0.1:P', true], ['http://localhost:P', true], ['http://0.0.0.0:P', true], ['http://[::ffff:127.0.0.1]:P', true], ['127.0.0.1:P (a TCP forward)', true],
    ['http://[::1]:P', false], ['http://127.0.0.2:P', false], [`http://${lan}:P (this machine's LAN address)`, false], ['http://127.0.0.1:P+1', false],
  ] as const)('a forward to %s holds it: %s (Off, and the doctor)', async (form, holds) => {
    const { h, call, cookie } = await start({}, {}, 0);
    const serve = await openServe(h.app);
    const target = form.replace(/ \(.*\)$/, '').replace('P+1', String(serve.port + 1)).replace(/P$/, String(serve.port));
    shim.setConfig(forwardTo(target));
    await call('POST', '/v1/public-access/off');
    expect(proxyListener.proxyHeld()).toBe(holds);
    expect(await viaTailnet(serve.port, 'GET', '/v1/config', cookie)).toMatchObject({ status: holds ? 503 : 200 });
    const facts = await publicAccessFacts({ HATCHABOT_PROXY_PORT: String(serve.port) }, join(dir, 'missing'), 8080, { autoUpgrade: async () => ({ ok: true }), envPath: envFile, listener: tableProbe(() => undefined) });
    expect(publicAccessLines(facts).some((l) => l.text.startsWith(`Tailscale Funnel publishes the listener for tailscale serve (127.0.0.1:${serve.port})`))).toBe(holds);
  });

  it('a forward to it on 443, the tailnet address made public: the warning puts serve back after the funnel command (design S99 R16, review 1 #5)', async () => {
    const { h, call } = await start({}, {}, 0);
    const serve = await openServe(h.app);
    shim.setConfig(forwardTo(`http://127.0.0.1:${serve.port}`, 443));
    const off = (await call('POST', '/v1/public-access/off')).json();
    expect(proxyListener.proxyHeld()).toBe(true);
    expect(off.warning).toContain(`Remove it with tailscale funnel --https=443 --set-path=/ off, then put the tailnet address back with tailscale serve --bg http://127.0.0.1:${serve.port}, then open Reach`);
  });

  it.each(['Off', 'a look after an On that died'])('a pass whose note keeps the check writes no mark: %s (review 1, #8a)', async (how) => {
    const file = join(dir, 'fixture.sqlite');
    fixtureDb = new Database(file);
    // An On that reached Funnel and died: its note asks for no private check until a pass finds a private forward.
    if (how !== 'Off') writePublicIntent({ port: 8092, funnelPort: 8443 }, envFile);
    const { h, call } = await start({}, {}, undefined, new Store(fixtureDb));
    const serve = await openServe(h.app);
    shim.setConfig(toServe(serve.port));
    const r = how === 'Off' ? (await call('POST', '/v1/public-access/off')).json() : (await call('GET', '/v1/public-access')).json().recovered;
    expect(r).toMatchObject({ blockPrivate: true });
    expect(readPublicIntent(envFile)?.verifyPrivate).toBe(true);
    expect(proxyListener.proxyHeld()).toBe(true);
    expect(readdirSync(dir).filter((f) => f.startsWith('fixture.sqlite.public-off-unkept.'))).toEqual([]);
  });

  it.each(['cannot be read', 'shows a forward to it'])('a start refused for the private check after an On that never reached Funnel, when the listing %s, says what works there (review 1, #6)', async (how) => {
    const { h } = await start({}, {}, 0);
    writePublicIntent({ port: 8092, funnelPort: 8443, beforeFunnel: true }, envFile);
    if (how === 'cannot be read') writeFileSync(join(shim.dir, 'serve.json'), 'unreadable');
    else shim.setConfig(toServe(8094));
    // As the start asks, with the ports it is opening.
    const rec = await h.routes!.recoverPublicAccess('startup', undefined, { main: 8080, proxy: 8094 });
    expect(rec).toMatchObject({ blockPrivate: true, warning: expect.stringContaining(how === 'cannot be read' ? 'Tailscale did not answer' : 'remove forwards to Hatchabot before restarting') });
    // hatchabot reach off needs the service, which this start refuses.
    expect(rec?.warning).not.toMatch(/reach off/);
  });

  it.each(['cannot be read', 'shows a forward to it'])('a start refused with a cleanup record it cannot read, when the listing %s, names the private check and what works with the service stopped (release review B of wave 13, #2)', async (how) => {
    const { h } = await start({}, {}, 0);
    vi.spyOn(switchNote, 'readCleanupRecord').mockImplementation(() => { throw Object.assign(new Error('fixture record'), { code: 'EINVAL' }); });
    if (how === 'cannot be read') writeFileSync(join(shim.dir, 'serve.json'), 'unreadable');
    else shim.setConfig(toServe(8094));
    const rec = await h.routes!.recoverPublicAccess('startup', undefined, { main: 8080, proxy: 8094 });
    expect(rec).toMatchObject({ blockPrivate: true });
    expect(rec?.warning).toMatch(new RegExp(String.raw`^Public cleanup is incomplete\. Read cleanup record \(EINVAL\)\. Check the database beside the data\. Run hatchabot reach off once Hatchabot starts\. ${how === 'cannot be read'
      ? 'Tailscale did not answer: .* then start Hatchabot again \\(each start checks again\\)\\.$' : String.raw`Check tailscale funnel status and remove forwards to Hatchabot before restarting\.$`}`));
    // Not refused without a private forward: the start goes ahead, and hatchabot reach off works then.
    shim.setConfig({});
    expect(await h.routes!.recoverPublicAccess('startup', undefined, { main: 8080, proxy: 8094 })).toEqual({ warning: expect.stringMatching(/Read cleanup record \(EINVAL\)\. Check the database beside the data\. Run hatchabot reach off\.$/), command: 'hatchabot reach off' });
  });

  it('a start refused for a private forward after its settings step failed says to run hatchabot reach off only once Hatchabot starts (release review B of wave 13, #2)', async () => {
    const { h } = await start({}, {}, 0);
    writePublicIntent({ port: 8092, funnelPort: 8443 }, envFile);
    vi.spyOn(tailnet, 'unsetEnvVar').mockResolvedValue({ ok: false, code: 'EACCES' } as Awaited<ReturnType<typeof tailnet.unsetEnvVar>>);
    shim.setConfig(toServe(8094));
    const rec = await h.routes!.recoverPublicAccess('startup', undefined, { main: 8080, proxy: 8094 });
    expect(rec).toMatchObject({ blockPrivate: true, warning: expect.stringMatching(/^Public cleanup is incomplete\. Clear public settings \(EACCES\)\. Run hatchabot reach off once Hatchabot starts\. .*remove forwards to Hatchabot before restarting\./) });
    expect(rec?.warning).not.toMatch(/Run hatchabot reach off\./);
  });

  it('a refused start whose settings step and Funnel removal both failed keeps the removal\'s own command (release review B of wave 13, #2)', async () => {
    const { h } = await start({}, {}, 0);
    writePublicIntent({ port: 8092, funnelPort: 8443 }, envFile);
    vi.spyOn(tailnet, 'unsetEnvVar').mockResolvedValue({ ok: false, code: 'EACCES' } as Awaited<ReturnType<typeof tailnet.unsetEnvVar>>);
    // On the recorded HTTPS port, so the start's pass removes it, and Tailscale refuses.
    shim.setConfig(toServe(8094, 8443));
    shim.failOff(true);
    const rec = await h.routes!.recoverPublicAccess('startup', undefined, { main: 8080, proxy: 8094 });
    expect(rec).toMatchObject({ blockPrivate: true });
    expect(rec?.warning).toMatch(/^Public cleanup is incomplete\. Clear public settings \(EACCES\)\. Run hatchabot reach off once Hatchabot starts\. /);
    expect(rec?.warning).toContain('Run tailscale funnel --https=8443 --set-path=/ off.');
  });

  it('Off with a switch note it cannot read, holding the listener, says Retry cleanup opens it again, not a look (release review B of wave 13, #3)', async () => {
    const { h, call } = await start({}, {}, 0);
    const serve = await openServe(h.app);
    writeFileSync(publicIntentPath(envFile), '{not json');
    shim.setConfig(toServe(serve.port));
    const off = (await call('POST', '/v1/public-access/off')).json();
    expect(proxyListener.proxyHeld()).toBe(true);
    expect(off.warning).toContain('then choose Retry cleanup at Reach (this machine\'s own address, port ');
    expect(off.warning).toContain('while the switch note or the cleanup record cannot be read, a look does not check.');
    // A look does not let it go, though the forward is gone; Retry cleanup does.
    shim.setConfig({});
    await call('GET', '/v1/public-access');
    expect(proxyListener.proxyHeld()).toBe(true);
    await call('POST', '/v1/public-access/off');
    expect(proxyListener.proxyHeld()).toBe(false);
  });

  it.each(['does not answer', 'cannot be read', 'is not on this machine'])('nothing is held when Tailscale %s: the tailnet address stays open until a forward is seen (the owner\'s D1; test 14)', async (how) => {
    if (how === 'is not on this machine') tailnet.lookForTailscaleAt({ bins: [join(dir, 'bin', 'tailscale')], sockets: [join(dir, 'tailscaled.sock')], state: [join(dir, 'var-lib-tailscale')], bundles: [] });
    const { h, call, cookie } = await start(how === 'is not on this machine' ? { HATCHABOT_TAILSCALE_BIN: '' } : {}, {}, 0);
    const serve = await openServe(h.app);
    shim.setConfig(toServe(serve.port));
    if (how === 'does not answer') vi.stubEnv('HATCHABOT_TAILSCALE_BIN', join(dir, 'no-such-tailscale'));
    if (how === 'cannot be read') writeFileSync(join(shim.dir, 'serve.json'), 'unreadable');
    const off = await call('POST', '/v1/public-access/off');
    if (how === 'is not on this machine') expect(off.statusCode, off.body).toBe(200);
    else expect(off.json()).toMatchObject({ blockPrivate: true, warning: expect.not.stringContaining('closed its tailnet address') });
    expect(proxyListener.proxyHeld()).toBe(false);
    expect(await viaTailnet(serve.port, 'GET', '/v1/config', cookie)).toMatchObject({ status: 200 });
  });

  it('the forward removed by hand: a look while it stays keeps it held, the next look after lets tailnet requests through again (test 15)', async () => {
    const { h, call, cookie } = await start({}, {}, 0);
    const serve = await openServe(h.app);
    shim.setConfig(toServe(serve.port));
    expect((await call('POST', '/v1/public-access/off')).statusCode).toBe(409);
    expect(proxyListener.proxyHeld()).toBe(true);
    // Made through the held listener, a look cannot arrive: from this machine it says why, and keeps it held.
    expect(await viaTailnet(serve.port, 'GET', '/v1/public-access', cookie)).toMatchObject(page);
    expect((await call('GET', '/v1/public-access')).json().recovered.warning).toContain(heldWords(serve.port));
    expect(proxyListener.proxyHeld()).toBe(true);
    // A listing that cannot be read shows nothing either way: still held.
    writeFileSync(join(shim.dir, 'serve.json'), 'unreadable');
    expect((await call('GET', '/v1/public-access')).json().recovered).toMatchObject({ blockPrivate: true });
    expect(proxyListener.proxyHeld()).toBe(true);
    shim.setConfig({});
    expect((await call('GET', '/v1/public-access')).json().recovered).toEqual({ rolledBack: true });
    expect(proxyListener.proxyHeld()).toBe(false);
    expect(await viaTailnet(serve.port, 'GET', '/v1/config', cookie)).toMatchObject({ status: 200 });
    expect(existsSync(publicIntentPath(envFile))).toBe(false);
  });

  it('a look made through it that finds the forward keeps its answer, which closes (design S99 §3.4)', async () => {
    const { h, cookie } = await start({}, {}, 0);
    const serve = await openServe(h.app);
    shim.setConfig(toServe(serve.port));
    // A switch that died part way: its note asks the next look to finish it.
    writePublicIntent({ port: 8092, funnelPort: 8443 }, envFile);
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    onTestFinished(() => agent.destroy());
    const look = await viaTailnet(serve.port, 'GET', '/v1/public-access', cookie, agent);
    expect(look).toMatchObject({ status: 200, connection: 'close' });
    expect(JSON.parse(look.status ? look.body : '{}').recovered).toMatchObject({ blockPrivate: true, warning: expect.stringContaining(heldWords(serve.port)) });
    expect(proxyListener.proxyHeld()).toBe(true);
    expect(await viaTailnet(serve.port, 'GET', '/v1/config', cookie, agent)).toMatchObject(page);
  });

  it('a look after the forward is removed clears the start\'s check that only the mark could keep, and lets it through again (design S99 §3.6)', async () => {
    const file = join(dir, 'fixture.sqlite');
    fixtureDb = new Database(file);
    const { h, call, cookie } = await start({}, {}, undefined, new Store(fixtureDb));
    const serve = await openServe(h.app);
    shim.setConfig(toServe(serve.port));
    const marks = () => readdirSync(dir).filter((f) => f.startsWith('fixture.sqlite.public-off-unkept.'));
    const full = () => { throw Object.assign(new Error('fixture disk full'), { code: 'ENOSPC' }); };
    const note = vi.spyOn(switchNote, 'writePublicIntent').mockImplementation(full);
    const record = vi.spyOn(switchNote, 'keepCleanupRecord').mockImplementation(full);
    expect((await call('POST', '/v1/public-access/off')).json()).toMatchObject({ blockPrivate: true });
    note.mockRestore();
    record.mockRestore();
    expect(marks()).toHaveLength(1);
    // Nothing but this process's memory and the mark says to look again: a look does, while the forward stays.
    expect((await call('GET', '/v1/public-access')).json().recovered).toMatchObject({ blockPrivate: true });
    expect(proxyListener.proxyHeld()).toBe(true);
    shim.setConfig({});
    expect((await call('GET', '/v1/public-access')).json().recovered).toEqual({ rolledBack: true });
    expect(proxyListener.proxyHeld()).toBe(false);
    expect(marks()).toEqual([]);
    expect(await viaTailnet(serve.port, 'GET', '/v1/config', cookie)).toMatchObject({ status: 200 });
    // And then nothing is left to look at.
    expect((await call('GET', '/v1/public-access')).json().recovered).toBeUndefined();
  });

  it('a successful On lets it through again, and clears the start\'s check that only the mark could keep (test 15)', async () => {
    const file = join(dir, 'fixture.sqlite');
    fixtureDb = new Database(file);
    const { h, call, cookie } = await start({}, {}, undefined, new Store(fixtureDb));
    const serve = await openServe(h.app);
    shim.setConfig(toServe(serve.port));
    const marks = () => readdirSync(dir).filter((f) => f.startsWith('fixture.sqlite.public-off-unkept.'));
    // A full disk: neither the note nor the record can keep the check a start makes for that forward; the mark can.
    const full = () => { throw Object.assign(new Error('fixture disk full'), { code: 'ENOSPC' }); };
    const note = vi.spyOn(switchNote, 'writePublicIntent').mockImplementation(full);
    const record = vi.spyOn(switchNote, 'keepCleanupRecord').mockImplementation(full);
    const off = await call('POST', '/v1/public-access/off');
    expect(off.json()).toMatchObject({ blockPrivate: true, warning: expect.stringContaining(heldWords(serve.port)) });
    expect(off.json().warning).not.toMatch(/Nothing could keep the check/);
    expect(marks()).toHaveLength(1);
    expect(proxyListener.proxyHeld()).toBe(true);
    note.mockRestore();
    record.mockRestore();
    // The owner removes the forward and turns public access on, from this machine: On's own checks find no forward to a private listener.
    shim.setConfig({});
    const on = await switchOn({ h, call });
    expect(on.statusCode, on.body).toBe(200);
    expect(proxyListener.proxyHeld()).toBe(false);
    expect(await viaTailnet(serve.port, 'GET', '/v1/config', cookie)).toMatchObject({ status: 200 });
    expect(marks()).toEqual([]);
    // Nothing is left to check: a look does not run a pass, which would turn public access off again.
    const look = (await call('GET', '/v1/public-access')).json();
    expect(look).toMatchObject({ on: true, serving: true });
    expect(look.recovered).toBeUndefined();
  });

  it('with nothing able to keep the start\'s check, not even the mark, Off says so (design S99 §4)', async () => {
    const { h, call } = await start({}, {}, 0);
    const serve = await openServe(h.app);
    shim.setConfig(toServe(serve.port));
    const full = () => { throw Object.assign(new Error('fixture disk full'), { code: 'ENOSPC' }); };
    vi.spyOn(switchNote, 'writePublicIntent').mockImplementation(full);
    vi.spyOn(switchNote, 'keepCleanupRecord').mockImplementation(full);
    // The store is in memory here: there is no folder beside a database file for a mark.
    const off = await call('POST', '/v1/public-access/off');
    expect(off.json().warning).toMatch(/Nothing could keep the check a start makes for that forward \(the note, the cleanup record and the mark beside the database all refused\): a restart would not refuse while it is there\.$/);
    expect(proxyListener.proxyHeld()).toBe(true);
  });

  it('the doctor gives the app\'s own port and the listener for tailscale serve a line each, and infers from a pending switch whether that listener is held (test 20)', async () => {
    vi.stubEnv('HATCHABOT_TAILSCALE_BIN', shim.bin);
    const db = join(dir, 'fixture.sqlite');
    // Nothing connects: Funnel's listing comes from the stand-in, and the probe never dials.
    const facts = (env: Record<string, string> = {}) => publicAccessFacts(env, db, 8080, { autoUpgrade: async () => ({ ok: true }), envPath: envFile, listener: tableProbe(() => undefined) });
    const funnelLines = async (env?: Record<string, string>) => publicAccessLines(await facts(env)).filter((l) => /Funnel publishes/.test(l.text));
    const servingLine = (port: number, command: string) => ({ level: 'fail', text: `Tailscale Funnel publishes the listener for tailscale serve (127.0.0.1:${port}) to the internet, and that listener is serving it: visitors from the internet count as your tailnet devices`,
      fix: `Run hatchabot reach off: it removes the forward, or closes that listener until the forward is gone and names the command (${command}).` });
    const heldText = 'Tailscale Funnel publishes the listener for tailscale serve (127.0.0.1:8094) to the internet: Hatchabot holds it closed while the forward is there, so tailnet devices get "This address is closed while Tailscale Funnel publishes it". A restart first removes the forward when it can, and is refused while one it cannot remove is there (on 443, a foreground session, a node name the CLI cannot select)';
    shim.setConfig(toServe(8094));
    // No journal: the service is serving it, as nothing has found it yet.
    expect(await funnelLines()).toEqual([servingLine(8094, 'tailscale funnel --https=10000 --set-path=/ off')]);
    // A predecessor's mark alone makes no pass at a look: still serving, whatever the mark says (review 1, #3).
    const mark = `${db}.public-off-unkept.${spawnSync(process.execPath, ['-e', '']).pid}`;
    writeFileSync(mark, '');
    expect(await funnelLines()).toEqual([servingLine(8094, 'tailscale funnel --https=10000 --set-path=/ off')]);
    rmSync(mark);
    // A switch pending (here the note that keeps the check): each look makes a pass, which holds it.
    writePublicIntent({ port: 8092, funnelPort: 8443, verifyPrivate: true }, envFile);
    expect(await funnelLines()).toEqual([{ level: 'fail', text: heldText,
      fix: 'Remove the forward with tailscale funnel --https=10000 --set-path=/ off, then open Reach at this machine\'s own address or run hatchabot reach status: the first look that finds no forward opens it again.' }]);
    // By the switch's own rule: `localhost` at its port is it too.
    shim.setConfig(forwardTo('http://localhost:8094'));
    expect((await funnelLines()).map((l) => l.text)).toEqual([heldText]);
    // On 443 it is the tailnet address made public: the command that puts serve back comes with the one that removes it (design S99 R16).
    shim.setConfig(forwardTo('http://127.0.0.1:8094', 443));
    expect((await funnelLines())[0]!.fix).toBe('Remove the forward with tailscale funnel --https=443 --set-path=/ off, then open Reach at this machine\'s own address or run hatchabot reach status: the first look that finds no forward opens it again. Then put the tailnet address back with tailscale serve --bg http://127.0.0.1:8094: removing Funnel\'s handler on 443 may take serve with it.');
    // The app's own port too: a line of its own, which says to stop Hatchabot meanwhile.
    const both = toServe(8094);
    both.AllowFunnel[`${SHIM_DNS}:443`] = true;
    (both.Web as Record<string, unknown>)[`${SHIM_DNS}:443`] = { Handlers: { '/': { Proxy: 'http://127.0.0.1:8080' } } };
    shim.setConfig(both);
    const two = await funnelLines();
    expect(two.map((l) => l.text)).toEqual([expect.stringMatching(/^Tailscale Funnel publishes the PRIVATE port to the internet/), heldText]);
    expect(two[0]!.fix).toMatch(/ Until it is gone, stop Hatchabot: it never closes its own port, your way in\.$/);
    // Another private listener's forward that no command removes (a foreground session at the management door) is not this one's:
    // its line keeps its own command (review 1, #11).
    const ops = `${SHIM_DNS}:8443`;
    shim.setConfig({ ...toServe(8094), Foreground: { session: { AllowFunnel: { [ops]: true }, Web: { [ops]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:39011' } } } } } } });
    const env = { HATCHABOT_OPS_PORT: '39011', HATCHABOT_OPS_BIND: '127.0.0.1' };
    expect((await facts(env)).privateFunnelAdvice).toMatch(/foreground/i);
    expect((await funnelLines(env)).find((l) => l.text.includes('listener for tailscale serve'))!.fix)
      .toBe('Remove the forward with tailscale funnel --https=10000 --set-path=/ off, then open Reach at this machine\'s own address or run hatchabot reach status: the first look that finds no forward opens it again.');
  });

  it('On made through it, with a forward to it that appears before funnelOn\'s own check: its 409 arrives, it is held, the forward stays and the note keeps the check (test 17)', async () => {
    // The forward appears after the safeguards were judged: funnelOn's own check refuses, before its Funnel step.
    const { h, cookie } = await start({}, { funnelOnPrivatePort: async () => false });
    const serve = await openServe(h.app);
    shim.setConfig(toServe(serve.port));
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    onTestFinished(() => agent.destroy());
    const on = await viaTailnet(serve.port, 'POST', '/v1/public-access/on', cookie, agent, { confirm: true });
    expect(on).toMatchObject({ status: 409, connection: 'close' });
    expect(JSON.parse(on.status ? on.body : '{}')).toMatchObject({ error: 'Turn on Funnel (EIO)', blockPrivate: true, warning: expect.stringContaining(heldWords(serve.port)) });
    expect(proxyListener.proxyHeld()).toBe(true);
    expect(await viaTailnet(serve.port, 'GET', '/v1/config', cookie)).toMatchObject(page);
    expect(changing()).toEqual([]);
    expect(shim.config()).toEqual(toServe(serve.port));
    expect(readPublicIntent(envFile)).toMatchObject({ beforeFunnel: true, verifyPrivate: true });
    expect(h.sessions.publicAccess.status()).toMatchObject({ on: false, listening: false });
  });
});

describe('an install with no tailscale command, or one that does not answer (HB-2047)', () => {
  /** This test's own places for Tailscale (none exists until it makes one), and no HATCHABOT_TAILSCALE_BIN. */
  const noTailscaleHere = () => {
    const places = { bins: [join(dir, 'bin', 'tailscale')], sockets: [join(dir, 'tailscaled.sock')], state: [join(dir, 'var-lib-tailscale')], bundles: [] };
    tailnet.lookForTailscaleAt(places);
    return places;
  };
  afterEach(() => { tailnet.lookForTailscaleAt(undefined); });

  it('Off finishes with no Tailscale on the machine, and the next start goes ahead', async () => {
    noTailscaleHere();
    const { h, call } = await start({ HATCHABOT_TAILSCALE_BIN: '' });
    const off = await call('POST', '/v1/public-access/off');
    expect(off.statusCode, off.body).toBe(200);
    expect(off.json().warning).toBeUndefined();
    expect(existsSync(publicIntentPath(envFile))).toBe(false);
    expect(await h.routes!.recoverPublicAccess('startup')).toEqual({});
  });

  it('a package removed but not purged (its state folder left) is not "no Tailscale": Off keeps its note, and says where to put the command', async () => {
    const places = noTailscaleHere();
    mkdirSync(places.state[0]!);
    const { call } = await start({ HATCHABOT_TAILSCALE_BIN: '' });
    const off = await call('POST', '/v1/public-access/off');
    expect(off.statusCode).toBe(409);
    expect(off.json().warning).toContain('Put the command at /usr/local/bin/tailscale or on the service\'s PATH');
    expect(readPublicIntent(envFile)).toMatchObject({ verifyPrivate: true });
  });

  it('a held-Off start whose tailscale does not answer says what to check, and the next start checks again', async () => {
    const file = join(dir, 'fixture.sqlite');
    writeFileSync(file + '.public-off-unkept.1234', '');
    fixtureDb = new Database(file);
    // A tailscale that exits with an error at once: as one that times out, it gives no answer.
    const silent = join(dir, 'silent-tailscale');
    writeFileSync(silent, '#!/bin/sh\nexit 3\n');
    chmodSync(silent, 0o755);
    const { h } = await start({ HATCHABOT_TAILSCALE_BIN: silent }, {}, undefined, new Store(fixtureDb));
    const rec = await h.routes!.recoverPublicAccess('startup');
    expect(rec).toMatchObject({ blockPrivate: true, warning: expect.stringMatching(/check that tailscale funnel status --json answers, with the command at \/usr\/local\/bin\/tailscale or on the service's PATH .*then start Hatchabot again/) });
    vi.stubEnv('HATCHABOT_TAILSCALE_BIN', shim.bin);
    expect(await h.routes!.recoverPublicAccess('startup')).not.toHaveProperty('blockPrivate');
  });

  /** A start with an Off to verify, whose tailscale runs `first` before it is the shim, and waits `ms` for it. */
  const heldStart = async (first: string, ms: number) => {
    const file = join(dir, 'fixture.sqlite');
    writeFileSync(file + '.public-off-unkept.1234', '');
    fixtureDb = new Database(file);
    const slow = join(dir, 'slow-tailscale');
    writeFileSync(slow, `#!/bin/sh\necho asked >> '${dir}/asked'\n${first}\nexec '${shim.bin}' "$@"\n`);
    chmodSync(slow, 0o755);
    vi.spyOn(tailnet.heldStartWait, 'ms', 'get').mockReturnValue(ms);
    const { h } = await start({ HATCHABOT_TAILSCALE_BIN: slow }, {}, undefined, new Store(fixtureDb));
    writeFileSync(join(dir, 'asked'), '');
    return { h, asked: () => readFileSync(join(dir, 'asked'), 'utf8').split('\n').length - 1 };
  };

  it('a held-Off start waits for a tailscale that takes longer than the usual four seconds, --version included', async () => {
    const { h } = await heldStart('sleep 4.3', 20_000);
    expect(await h.routes!.recoverPublicAccess('startup')).not.toHaveProperty('blockPrivate');
  }, 30_000);

  it('and asks again while Tailscale says that it is not up yet', async () => {
    const { h, asked } = await heldStart(`[ -e '${dir}/up' ] || { echo 'failed to connect to local tailscaled' >&2; exit 1; }`, 20_000);
    vi.spyOn(tailnet.heldStartWait, 'pauseMs', 'get').mockReturnValue(50);
    const started = h.routes!.recoverPublicAccess('startup');
    await vi.waitFor(() => expect(asked()).toBeGreaterThan(2), 10_000);
    writeFileSync(join(dir, 'up'), '');
    expect(await started).not.toHaveProperty('blockPrivate');
  }, 30_000);

  it('a stop in the middle of that wait ends it, and the command with it', async () => {
    const { h, asked } = await heldStart(`exec sleep 30`, 20_000);
    const started = h.routes!.recoverPublicAccess('startup');
    await vi.waitFor(() => expect(asked()).toBe(1), 10_000);
    await h.app.close(); // the wait is 20 s and the command 30: this test's own limit is the check that neither runs out
    expect(await started).toMatchObject({ blockPrivate: true });
  }, 15_000);
});

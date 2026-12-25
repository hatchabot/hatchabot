// @ts-expect-error — plain mjs reference signer
import { signinLink } from '../scripts/signin-link.mjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
// @ts-expect-error — plain .mjs helpers; importing them never loads the install's env
import { browserSession, CHROMIUM_PROCESS_PROBE, chromiumProcessCheck, runBrowserScenarios, gatewayComingUp } from '../scripts/browser-live-helpers.mjs';
// @ts-expect-error — the live-test register is a plain .mjs script
import { LIVE_TESTS, resultOf } from '../scripts/live.mjs';
import { pathEntry, readerHome } from './helpers/scriptEnv.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function home() { const dir = readerHome('hb-browser-live-'); dirs.push(dir); return dir; }

describe('the browser live-test process probe (HB-1586)', () => {
  function probe(processes: Array<{ name: string; uids?: string; unreadable?: boolean }>, vanish = false) {
    const dir = home();
    const proc = join(dir, 'proc'); mkdirSync(proc);
    for (const [i, p] of processes.entries()) {
      const pid = join(proc, String(i + 1)); mkdirSync(pid);
      // A directory cannot supply status bytes, even when the test is root.
      if (p.unreadable) mkdirSync(join(pid, 'status'));
      else writeFileSync(join(pid, 'status'), `Name:\t${p.name}\nState:\tS (sleeping)\nUid:\t${p.uids ?? '1001\t1001\t1001\t1001'}\n`);
    }
    // Make process 2 disappear after the glob but just before opening it.
    // The production probe is otherwise unchanged; all paths are fixtures.
    writeFileSync(join(dir, 'vanish-status'), `#!${process.execPath}\nrequire('node:fs').rmSync(process.argv[2], { force: true });\n`, { mode: 0o700 });
    const source = vanish ? CHROMIUM_PROCESS_PROBE.replace('name= uids=', 'name= uids=\n  case "$status" in */2/status) vanish-status "$status" ;; esac') : CHROMIUM_PROCESS_PROBE;
    // No real /proc, install, Docker or commands on the machine's PATH.
    const r = spawnSync('/bin/sh', ['-c', source, 'sh', proc], {
      encoding: 'utf8', timeout: 5000, env: { HOME: dir, PATH: pathEntry(dir), GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: '/dev/null' },
    });
    return chromiumProcessCheck({ code: r.status ?? -1, out: `${r.stdout}${r.stderr}` });
  }
  it('reads every Chromium process, ignoring the exec shell and its root uid', () => {
    expect(probe([{ name: 'sh', uids: '0 0 0 0' }, { name: 'chromium' }, { name: 'chromium' }, { name: 'chrome_crashpad' }]).ok).toBe(true);
  });
  it('makes its fixture where a TMPDIR set relative names, as one absolute folder (HB-1915)', () => {
    const parent = readerHome('hb-browser-relative-'); dirs.push(parent);
    vi.stubEnv('TMPDIR', relative(process.cwd(), parent));
    try {
      expect(probe([{ name: 'chromium' }]).ok).toBe(true);
      expect(realpathSync(dirname(dirs.at(-1)!))).toBe(realpathSync(parent));
    } finally { vi.unstubAllEnvs(); }
  });
  it.each(['0 0 0 0', '1001 0 1001 1001', '1001 1001 0 1001', '1001 1001 1001 0', '1000 1000 1000 1000', '1001'])
    ('rejects a single process with wrong or incomplete uid fields: %s', (uids) => {
      expect(probe([{ name: 'chromium' }, { name: 'chromium', uids }]).ok).toBe(false);
    });
  it('requires a nonempty Chromium process set and successful probe execution', () => {
    expect(probe([]).ok).toBe(false);
    expect(probe([{ name: 'sh' }]).ok).toBe(false);
    expect(chromiumProcessCheck({ code: 1, out: 'chromium 1001 1001 1001 1001' }).ok).toBe(false);
    expect(chromiumProcessCheck({ code: 0, out: '1001' }).ok).toBe(false);
  });
  it('tolerates a child exiting just before its status is opened, but still requires a live Chromium process', () => {
    expect(probe([{ name: 'chromium' }, { name: 'chromium' }], true).ok).toBe(true);
    expect(probe([{ name: 'sh' }, { name: 'chromium' }], true).ok).toBe(false);
  });
  it('fails when an existing process status cannot be read', () => {
    expect(probe([{ name: 'chromium' }, { name: 'chromium', unreadable: true }]).ok).toBe(false);
  });
});

describe('the browser live-test browser session (HB-1587)', () => {
  const publicUrl = 'https://household.example.test';
  function keyFile(dir: string, standard = false) {
    const folder = standard ? join(dir, '.config', 'hatchabot') : dir; mkdirSync(folder, { recursive: true });
    const key = join(folder, standard ? 'signin-live-test.key' : 'owner.key');
    const { privateKey } = generateKeyPairSync('ed25519');
    writeFileSync(key, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    return key;
  }
  function signedIn(extra: string[] = []) {
    const headers = new Headers({ location: '/' });
    for (const cookie of ['__Host-hatchabot_session=made-up-session; Path=/; HttpOnly; Secure', '__Host-hatchabot_pub=made-up-pass; Path=/; Secure', ...extra]) headers.append('set-cookie', cookie);
    return new Response(null, { status: 303, headers });
  }
  it('skips only when neither a requested key nor a default key exists', async () => {
    const fetchImpl = vi.fn();
    const session = await browserSession({ sign: signinLink, argv: [], home: home(), publicUrl: undefined, fetchImpl });
    expect(session).toBeUndefined();
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(resultOf(0, 'SKIP B2d — needs a sign-in key')).toBe('skip');
  });
  it('fails malformed flags, explicitly missing keys, and invalid default keys without a network call', async () => {
    const dir = home(), fetchImpl = vi.fn();
    const opts = { home: dir, publicUrl, fetchImpl };
    await expect(browserSession({ sign: signinLink, ...opts, argv: ['--signin-key'] })).rejects.toThrow('needs a private-key file');
    await expect(browserSession({ sign: signinLink, ...opts, argv: ['--signin-key', '--keep'] })).rejects.toThrow('needs a private-key file');
    await expect(browserSession({ sign: signinLink, ...opts, argv: ['--signin-key', join(dir, 'missing.key')] })).rejects.toThrow('Could not read or use');
    const key = keyFile(dir, true); writeFileSync(key, 'not a private key');
    await expect(browserSession({ sign: signinLink, ...opts, argv: [] })).rejects.toThrow('Could not read or use');
    expect(fetchImpl).not.toHaveBeenCalled();
  });
  it.each([undefined, 'http://household.example.test', `https://person:word${'@'}household.example.test`])
    ('requires a configured HTTPS origin without URL credentials: %s', async (address) => {
      const dir = home(), key = keyFile(dir), fetchImpl = vi.fn();
      await expect(browserSession({ sign: signinLink, argv: ['--signin-key', key], home: dir, publicUrl: address, fetchImpl })).rejects.toThrow('HTTPS address');
      expect(fetchImpl).not.toHaveBeenCalled();
    });
  it('redeems the default key once and uses the session for panel open, stream, input and close', async () => {
    const dir = home(); keyFile(dir, true);
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(signedIn())
      .mockResolvedValueOnce(new Response('{"panel":"made-up-panel"}', { status: 201, headers: { 'set-cookie': '__Host-hatchabot_pub=refreshed-pass; Path=/; Secure' } }))
      .mockResolvedValueOnce(new Response('data: {"t":"frame"}\n\n', { headers: { 'content-type': 'text/event-stream' } }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const session = await browserSession({ sign: signinLink, argv: [], home: dir, publicUrl, fetchImpl });
    const [link, redemption] = fetchImpl.mock.calls[0]!;
    const url = new URL(link);
    expect(url.origin).toBe(publicUrl); expect(url.pathname).toBe('/signin/link');
    const claims = JSON.parse(Buffer.from(url.searchParams.get('t')!.split('.')[0]!, 'base64url').toString());
    expect(claims).toMatchObject({ aud: publicUrl, sub: 'owner' });
    expect(claims.exp - claims.iat).toBe(300);
    expect(redemption.redirect).toBe('manual');
    const path = '/v1/agents/made-up-agent/browser/panel';
    expect(await session.api(path, { method: 'POST', body: { w: 1000, h: 700 } })).toEqual({ status: 201, json: { panel: 'made-up-panel' } });
    const signal = new AbortController().signal;
    const stream = await session.fetch(`${path}/made-up-panel/stream`, { signal }); await stream.body.cancel();
    await session.api(`${path}/made-up-panel/input`, { method: 'POST', body: { ops: [] } });
    await session.api(`${path}/made-up-panel`, { method: 'DELETE' });
    for (const [requestUrl, options] of fetchImpl.mock.calls.slice(1)) {
      expect(new URL(requestUrl).origin).toBe(publicUrl);
      expect(options.headers).toMatchObject({ origin: publicUrl, 'sec-fetch-site': 'same-origin' });
      expect(options.headers.cookie).toContain('__Host-hatchabot_session=made-up-session');
      expect(options.headers).not.toHaveProperty('authorization');
      expect(options.redirect).toBe('manual');
    }
    expect(fetchImpl.mock.calls[1]![1].headers.cookie).toContain('__Host-hatchabot_pub=made-up-pass');
    expect(fetchImpl.mock.calls[2]![1].headers.cookie).toContain('__Host-hatchabot_pub=refreshed-pass');
    expect(fetchImpl.mock.calls[2]![1].signal).toBe(signal);
    expect(JSON.parse(fetchImpl.mock.calls[3]![1].body)).toEqual({ ops: [] });
    await expect(session.api('https://elsewhere.example.test/steal')).rejects.toThrow('signed-in origin');
    await expect(session.fetch('//elsewhere.example.test/steal')).rejects.toThrow('signed-in origin');
    expect(fetchImpl).toHaveBeenCalledTimes(5);
  });
  it.each([
    () => new Response(null, { status: 401 }),
    () => new Response(null, { status: 303, headers: { location: '/' } }),
    () => new Response(null, { status: 303, headers: { location: '/?claim=made-up', 'set-cookie': 'hatchabot_session=made-up-session' } }),
    () => new Response(null, { status: 303, headers: { location: 'https://elsewhere.example.test/', 'set-cookie': 'hatchabot_session=made-up-session' } }),
  ])('rejects failed, cookieless, claim and external sign-in responses', async (response) => {
    const dir = home(), key = keyFile(dir), fetchImpl = vi.fn().mockResolvedValueOnce(response());
    await expect(browserSession({ sign: signinLink, argv: ['--signin-key', key], home: dir, publicUrl, fetchImpl })).rejects.toThrow('did not create a session');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
  it('does not report a signing link or cookie from a fetch error', async () => {
    const dir = home(), key = keyFile(dir);
    const fetchImpl = vi.fn().mockImplementationOnce(async (url: string) => { throw new Error(`failed ${url} Cookie: made-up-session`); });
    await expect(browserSession({ sign: signinLink, argv: ['--signin-key', key], home: dir, publicUrl, fetchImpl })).rejects.toThrow(/^Could not redeem the browser live-test sign-in link\.$/);
  });
});

describe('browser live-test completion', () => {
  it.each(['run', 'cleanup'])('keeps a %s error from becoming a pass after earlier successful scenarios', async (failed) => {
    const results = [{ name: 'earlier', ok: true, secs: 1 }];
    const main = vi.fn(async () => { if (failed === 'run') throw new Error('setup failed'); });
    const cleanup = vi.fn(async () => { if (failed === 'cleanup') throw new Error('cleanup failed'); });
    const log = vi.fn();
    const summary = () => results.every((row) => row.ok);
    expect(await runBrowserScenarios({ main, cleanup, results, log, summary })).toBe(1);
    expect(cleanup).toHaveBeenCalledOnce();
    expect(results.at(-1)).toMatchObject({ name: failed, ok: false });
    expect(resultOf(1, 'SKIP B2d')).toBe('fail');
  });
  it('tracks the actual runtime probe and signer changes as requiring a fresh browser live test', () => {
    const browser = LIVE_TESTS.find((test: { name: string }) => test.name === 'browser');
    for (const file of ['src/providers/browserContainer.ts', 'scripts/browser-live-helpers.mjs', 'scripts/signin-link.mjs']) expect(browser.area).toContain(file);
  });
});

describe('an agent whose gateway is still starting (HB-1594)', () => {
  it('its CLI not reaching the gateway is told from what the browser shows', () => {
    expect(gatewayComingUp('GatewayTransportError: Gateway not reachable at ws://127.0.0.1:18789 (ECONNREFUSED).')).toBe(true);
    expect(gatewayComingUp('- heading "Secure Area"')).toBe(false);
    expect(gatewayComingUp('- heading "Login Page"\nYou must login to view the secure area!')).toBe(false);
    expect(gatewayComingUp(undefined)).toBe(false);
  });
});

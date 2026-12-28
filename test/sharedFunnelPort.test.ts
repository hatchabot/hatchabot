import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { publicApp, type PublicApp } from './helpers/publicApp.js';
import { turnOn } from './helpers/publicWorld.js';
import { SHIM_DNS, tailscaleShim, type Shim } from './helpers/tailscaleShim.js';
import { nobodyAt } from './helpers/listenerProbe.js';
import { pathEntry } from './helpers/scriptEnv.js';
import { publicAccessFacts, publicAccessLines } from '../src/doctor.js';
import { publicIntentPath } from '../src/ops/publicIntent.js';
import { execFileSync } from 'node:child_process';
import * as proxyListener from '../src/api/proxyListener.js';

/**
 * Public access, and "Turn on HTTPS", on a machine whose Tailscale already
 * serves something else where Hatchabot would go: the photo library on this
 * machine, on the tailnet. Funnel is allowed for a whole address and port, so
 * whatever is there is on the internet with Hatchabot (HB-2109), and one
 * program alone has `/` at an address (HB-2057). The stand-in for the tailscale
 * command keeps a port's other paths, as the real one does
 * (docs/public-access.md, "The checklist", 1).
 */
vi.setConfig({ testTimeout: 30_000 });
let h: PublicApp | undefined;
let shim: Shim;
let dir: string;
let settings: string;
const PUB = `${SHIM_DNS}:8443`;
const PHOTOS = 'http://127.0.0.1:2342';
const onTailnet = (handlers: Record<string, { Proxy?: string; Path?: string; Text?: string }>, hp = PUB) => ({ TCP: { [hp.split(':')[1]!]: { HTTPS: true } }, Web: { [hp]: { Handlers: handlers } } });

beforeEach(() => {
  vi.stubEnv('HATCHABOT_OPS_PORT', '39011');
  shim = tailscaleShim();
  dir = mkdtempSync(join(tmpdir(), 'hb-shared-port-'));
  settings = join(dir, 'service.settings');
  writeFileSync(settings, 'HATCHABOT_AUTH=accounts\nHATCHABOT_SECRET_KEY=x\n');
});
afterEach(async () => {
  vi.restoreAllMocks();
  await h?.close(); h = undefined;
  vi.unstubAllEnvs();
  shim.cleanup();
  rmSync(dir, { recursive: true, force: true });
});
const start = async (env: Record<string, string> = {}) => {
  h = await publicApp({
    off: true, fullRoutes: true, routeDeps: { listenerProbe: nobodyAt(() => (h ? [h.sessions.publicAccess.config().port] : [])) },
    env: { HATCHABOT_TAILSCALE_BIN: shim.bin, HATCHABOT_ENV_FILE: settings, HATCHABOT_PUBLIC_ACCESS_URL: '', HATCHABOT_PUBLIC_URL: `https://${SHIM_DNS}`, ...env },
  });
  const owner = await h.addAccount('owner', { owner: true });
  const login = await h.app.inject({ method: 'POST', url: '/v1/login', payload: { username: 'owner', password: owner.password } });
  expect(login.statusCode, login.body).toBe(200);
  const cookie = String(login.headers['set-cookie']).split(';')[0]!;
  return (method: string, url: string, payload?: unknown) => h!.app.inject({ method: method as 'GET', url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
};
type Call = Awaited<ReturnType<typeof start>>;
const on = (call: Call) => turnOn({ h: h!, call } as never);
/** What the internet reaches on this machine, as `port path -> target`. */
const onTheInternet = () => Object.entries(shim.config().AllowFunnel ?? {}).filter(([, yes]) => yes)
  .flatMap(([hp]) => Object.entries(shim.config().Web?.[hp]?.Handlers ?? {}).map(([m, t]) => `${hp.split(':')[1]} ${m} -> ${t.Proxy ?? 'text'}`)).sort();
const hatchabot = () => `8443 / -> http://127.0.0.1:${h!.sessions.publicAccess.config().port}`;
/** The commands that changed Tailscale. */
const changing = () => shim.calls().filter((c) => c[1] !== 'status' && ['serve', 'funnel'].includes(c[0]!)).map((c) => c.join(' '));
/** Run what the words told the person to run, in a shell, as it is written. */
const follow = (words: string) => {
  const quoted = String.raw`'(?:[^']|'\\'')*'`;
  const commands = words.match(new RegExp(String.raw`tailscale (?:serve|funnel)(?: --[a-z-]+(?:=(?:${quoted}|[^\s;,']+))?)+ (?:off\b|${quoted}|[^\s;,']+?(?=[.,:;]?(?:\s|$)))`, 'g')) ?? [];
  for (const c of commands) execFileSync('sh', ['-c', c], { env: { PATH: `${pathEntry(shim.dir)}:/usr/bin:/bin` } });
  return commands;
};
/** The words but for the last: what to run where the entry is Hatchabot's own, from before its port was changed. */
const notOurs = (words: string) => words.replace(/ If \S+ (?:→ \S+ )?was Hatchabot's own.*$/, '');
const doctorSays = async (env: Record<string, string> = {}) => publicAccessLines(await publicAccessFacts(env, join(dir, 'missing'), 8080, { envPath: settings, autoUpgrade: async () => ({ ok: true }) }))
  .map((l) => `${l.level}: ${l.text} | ${l.fix ?? ''}`);

describe('turning public access on beside a program served for the tailnet only at the same port', () => {
  it('is refused before anything changes, by name, with another port and the commands that move the program', async () => {
    const before = onTailnet({ '/photos': { Proxy: PHOTOS } });
    shim.setConfig(before);
    const call = await start();
    const syncs = vi.spyOn(h!.sessions.publicAccess, 'syncListener');
    // Said by the page before anyone presses the button.
    const page = (await call('GET', '/v1/public-access?preflight=1')).json();
    expect(page.tailscale).toMatchObject({ ok: false, missing: [{ what: expect.stringContaining(`${PUB}/photos → ${PHOTOS}`), fix: expect.stringContaining('HATCHABOT_PUBLIC_FUNNEL_PORT=10000') }] });
    const r = await on(call);
    expect(r.statusCode).toBe(409);
    expect(r.json().missing).toEqual(page.tailscale.missing);
    expect(r.json().missing[0].what).toContain('for your tailnet only');
    expect(r.json().missing[0].fix).toContain(`tailscale serve --bg --https=8444 --set-path=/photos ${PHOTOS}, then tailscale funnel --https=8443 --set-path=/photos off`);
    expect({ changed: changing(), config: shim.config(), opened: syncs.mock.calls.length, note: existsSync(publicIntentPath(settings)), saved: readFileSync(settings, 'utf8') })
      .toEqual({ changed: [], config: before, opened: 0, note: false, saved: 'HATCHABOT_AUTH=accounts\nHATCHABOT_SECRET_KEY=x\n' });
  });

  it('goes on once the program has moved as the words say, and nothing of the program\'s is public then, or after Off', async () => {
    shim.setConfig(onTailnet({ '/photos': { Proxy: PHOTOS } }));
    const call = await start();
    expect(follow((await on(call)).json().missing[0].fix)).toHaveLength(2);
    expect(shim.config().Web).toEqual({ [`${SHIM_DNS}:8444`]: { Handlers: { '/photos': { Proxy: PHOTOS } } } });
    const r = await on(call);
    expect(r.statusCode, r.body).toBe(200);
    expect(onTheInternet()).toEqual([hatchabot()]);
    const off = await call('POST', '/v1/public-access/off', {});
    expect({ status: off.statusCode, notice: off.json().notice, open: onTheInternet() }).toEqual({ status: 200, notice: undefined, open: [] });
  });

  it('goes on at the other port the words offer, and leaves the program to the tailnet', async () => {
    shim.setConfig(onTailnet({ '/photos': { Proxy: PHOTOS } }));
    const call = await start({ HATCHABOT_PUBLIC_FUNNEL_PORT: '10000' });
    const r = await on(call);
    expect(r.statusCode, r.body).toBe(200);
    expect(onTheInternet()).toEqual([hatchabot().replace('8443', '10000')]);
    expect(shim.config().Web?.[PUB]).toEqual({ Handlers: { '/photos': { Proxy: PHOTOS } } });
  });

  it('offers no port that something else has', async () => {
    const other = `${SHIM_DNS}:10000`;
    shim.setConfig({ TCP: { 8443: { HTTPS: true }, 10000: { HTTPS: true } }, Web: { [PUB]: { Handlers: { '/photos': { Proxy: PHOTOS }, '/note': { Text: 'fixture' } } }, [other]: { Handlers: { '/': { Proxy: PHOTOS } } } } });
    const call = await start();
    const [m] = (await on(call)).json().missing;
    expect(m.what).toContain(`${PUB}/photos → ${PHOTOS}, ${PUB}/note → text:fixture`);
    expect(m.fix).not.toContain('HATCHABOT_PUBLIC_FUNNEL_PORT');
    expect(m.fix).toMatch(/^Move those programs to a port Funnel cannot open: tailscale serve --bg --https=8444 /);
    expect(changing()).toEqual([]);
    // A raw TCP forward has a port as well, and no path.
    shim.setConfig({ TCP: { 8443: { HTTPS: true }, 10000: { TCPForward: '127.0.0.1:2342' } }, Web: { [PUB]: { Handlers: { '/photos': { Proxy: PHOTOS } } } } });
    expect((await on(call)).json().missing[0].fix).not.toContain('HATCHABOT_PUBLIC_FUNNEL_PORT');
  });

  it('gives commands a shell takes as they are: a path with a space, a target with an &, a folder, a text, a socket', async () => {
    const handlers = { '/my photos': { Proxy: 'http://127.0.0.1:9000/x?a=1&b=2' }, '/docs': { Path: '/srv/our docs' }, '/note': { Text: 'it\'s <made up>; $HOME' }, '/sock': { Proxy: 'unix:/run/photos.sock' } };
    shim.setConfig(onTailnet(handlers));
    const call = await start();
    const { fix } = (await on(call)).json().missing[0];
    expect(fix).toContain('tailscale serve --bg --https=8444 --set-path=/docs \'/srv/our docs\', then tailscale funnel --https=8443 --set-path=/docs off');
    expect(follow(fix)).toHaveLength(8);
    expect(shim.config().Web).toEqual({ [`${SHIM_DNS}:8444`]: { Handlers: handlers } });
  });

  it('is refused when Tailscale does not say what it serves', async () => {
    const call = await start();
    writeFileSync(join(shim.dir, 'serve.json'), '"not a configuration"');
    const r = await on(call);
    expect({ status: r.statusCode, changed: changing() }).toEqual({ status: 409, changed: [] });
    expect(r.json().missing).toEqual([{ what: expect.stringContaining('Tailscale did not say what it already serves'), fix: expect.stringContaining('tailscale funnel status --json') }]);
  });

  it('is not stopped by Hatchabot\'s own leftover, by a path that is public already, or by one under another name', async () => {
    const call = await start();
    const own = { Proxy: `http://127.0.0.1:${h!.sessions.publicAccess.config().port}` };
    shim.setConfig(onTailnet({ '/app': own }));
    expect((await on(call)).statusCode).toBe(200);
    expect((await call('POST', '/v1/public-access/off', {})).statusCode).toBe(200);
    const old = 'old-name.example.com:8443';
    const mine = onTailnet({ '/photos': { Proxy: PHOTOS } });
    shim.setConfig({ ...mine, AllowFunnel: { [PUB]: true }, Web: { ...mine.Web, [old]: { Handlers: { '/': { Proxy: PHOTOS }, '/photos': { Proxy: PHOTOS } } } } });
    const r = await on(call);
    expect(r.statusCode, r.body).toBe(200);
    expect(onTheInternet()).toEqual([hatchabot(), `8443 /photos -> ${PHOTOS}`]);
  });
});

describe('turning public access on where another program has the address (HB-2057)', () => {
  it.each(['on the tailnet only', 'on the internet already'])('is refused before anything changes, by name, and goes on once the program has moved as the words say (%s)', async (where) => {
    const before = { ...onTailnet({ '/': { Proxy: PHOTOS } }), ...(where === 'on the internet already' ? { AllowFunnel: { [PUB]: true } } : {}) };
    shim.setConfig(before);
    const call = await start();
    const page = (await call('GET', '/v1/public-access?preflight=1')).json();
    const r = await on(call);
    expect(r.statusCode).toBe(409);
    expect(r.json().missing).toEqual([{ what: `Tailscale serves ${PUB}/ → ${PHOTOS}: public access at port 8443 would take that address from it.`,
      fix: `Give the public address another port: set HATCHABOT_PUBLIC_FUNNEL_PORT=10000 in .env, then restart Hatchabot. Or move that program to a port Funnel cannot open: tailscale serve --bg --https=8444 ${PHOTOS}, then tailscale funnel --https=8443 --set-path=/ off.`
      + ` If ${PUB}/ → ${PHOTOS} was Hatchabot's own, from before its port was changed in .env, remove it instead, then turn public access on again: tailscale funnel --https=8443 --set-path=/ off.` }]);
    expect(page.tailscale.missing).toEqual(r.json().missing);
    expect({ changed: changing(), config: shim.config(), note: existsSync(publicIntentPath(settings)) }).toEqual({ changed: [], config: before, note: false });
    expect(follow(notOurs(r.json().missing[0].fix))).toHaveLength(2);
    expect((await on(call)).statusCode).toBe(200);
    expect(onTheInternet()).toEqual([hatchabot()]);
    expect(shim.config().Web?.[`${SHIM_DNS}:8444`]?.Handlers).toEqual({ '/': { Proxy: PHOTOS } });
  });

  it('Hatchabot\'s own forward from before its port was changed: the refusal\'s last command removes it, and On goes on', async () => {
    const OLD = 'http://127.0.0.1:8092';
    shim.setConfig({ ...onTailnet({ '/': { Proxy: OLD } }), AllowFunnel: { [PUB]: true } });
    const call = await start();
    const refused = await on(call);
    expect(refused.statusCode).toBe(409);
    const [{ fix }] = refused.json().missing as [{ fix: string }];
    expect(fix).toContain(`If ${PUB}/ → ${OLD} was Hatchabot's own, from before its port was changed in .env, remove it instead`);
    expect(follow(fix.slice(notOurs(fix).length))).toHaveLength(1);
    expect((await on(call)).statusCode).toBe(200);
    expect(onTheInternet()).toEqual([hatchabot()]);
  });

  it('moves it, and what it has under a path, to a port nothing has: Hatchabot itself may be at 8444', async () => {
    const mine = { [`${SHIM_DNS}:8444`]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:8094' } } } };
    shim.setConfig({ TCP: { 8443: { HTTPS: true }, 8444: { HTTPS: true } }, Web: { ...mine, [PUB]: { Handlers: { '/': { Proxy: PHOTOS }, '/albums': { Proxy: PHOTOS } } } } });
    const call = await start();
    const [m] = (await on(call)).json().missing;
    expect(m.what).toContain('would take that address from it. Tailscale serves ');
    expect(follow(notOurs(m.fix))).toHaveLength(4);
    expect(shim.config().Web).toEqual({ ...mine, [`${SHIM_DNS}:8445`]: { Handlers: { '/': { Proxy: PHOTOS }, '/albums': { Proxy: PHOTOS } } } });
  });

  it('with the public address at 443, takes the place of Hatchabot\'s own tailnet address, as documented, and of nobody else\'s', async () => {
    const HP = `${SHIM_DNS}:443`;
    const call = await start({ HATCHABOT_PUBLIC_FUNNEL_PORT: '443' });
    shim.setConfig(onTailnet({ '/': { Proxy: PHOTOS } }, HP));
    const theirs = await on(call);
    expect(theirs.statusCode).toBe(409);
    expect(theirs.json().missing[0].fix).toContain('HATCHABOT_PUBLIC_FUNNEL_PORT=8443');
    for (const port of [h!.sessions.publicAccess.privatePorts().proxy, 8080]) {
      shim.setConfig(onTailnet({ '/': { Proxy: `http://127.0.0.1:${port}` } }, HP));
      const r = await on(call);
      expect(r.statusCode, r.body).toBe(200);
      expect((await call('POST', '/v1/public-access/off', {})).statusCode).toBe(200);
    }
  });
});

describe('Turn on HTTPS where another program has the tailnet address (443; HB-2057)', () => {
  const HP = `${SHIM_DNS}:443`;
  const guide = async () => {
    const real = globalThis.fetch;
    // The guide asks the address itself once it is served: never the network from here.
    vi.spyOn(globalThis, 'fetch').mockImplementation((async (url: unknown, init?: RequestInit) =>
      String(url).startsWith(`https://${SHIM_DNS}`) ? new Response('ok') : real(url as string, init)) as typeof fetch);
    const call = await start();
    const proxy = h!.sessions.publicAccess.privatePorts().proxy;
    vi.spyOn(proxyListener, 'proxyListenerState').mockReturnValue({ listening: true, port: proxy } as never);
    vi.spyOn(h!.app, 'addresses').mockReturnValue([{ address: '127.0.0.1', family: 'IPv4', port: 8080 }]);
    return { call, proxy, look: async () => (await call('GET', '/v1/tailscale')).json(), press: () => call('POST', '/v1/tailscale/serve', {}) };
  };

  it.each([
    ['a program on this machine', { '/': { Proxy: PHOTOS } }, `Tailscale serve sends ${HP} to 127.0.0.1:2342, but Hatchabot listens on 127.0.0.1:8080 only, so that is another program's, and Hatchabot leaves it as it is.`],
    ['files it serves itself', { '/': { Text: 'fixture' } }, `Tailscale serve sends ${HP} to text:fixture,`],
  ])('leaves %s its address, names it, and offers the port the guide has for that', async (_what, handlers, words) => {
    const before = onTailnet(handlers, HP);
    shim.setConfig(before);
    const { look, press, proxy } = await guide();
    const seen = await look();
    expect(seen).toMatchObject({ serving: false, othersWhy: expect.stringContaining(words), serveCommand: `tailscale serve --bg --https=8444 http://127.0.0.1:${proxy}` });
    const r = await press();
    expect({ status: r.statusCode, ...r.json() }).toEqual({ status: 409, error: seen.othersWhy, command: seen.serveCommand });
    expect(shim.config()).toEqual(before);
    // Its command serves Hatchabot beside the other program, and the guide is done.
    expect(follow(r.json().command)).toHaveLength(1);
    expect(await look()).toMatchObject({ serving: true, url: `https://${SHIM_DNS}:8444` });
    expect(shim.config().Web?.[HP]).toEqual(before.Web[HP]);
  });

  it('Hatchabot\'s own address from before HATCHABOT_PROXY_PORT was changed: the words\' last command takes it back', async () => {
    const { look, press, proxy } = await guide();
    shim.setConfig(onTailnet({ '/': { Proxy: `http://127.0.0.1:${proxy + 100}` } }, HP)); // the port it had
    const { error } = (await press()).json() as { error: string };
    expect(error.slice(notOurs(error).length)).toBe(` If it was Hatchabot's own, from before its port was changed in .env, take the address back: tailscale serve --bg http://127.0.0.1:${proxy}.`);
    expect((await look()).othersWhy).toBe(error);
    expect(follow(error)).toHaveLength(1);
    expect(await look()).toMatchObject({ serving: true, url: `https://${SHIM_DNS}` });
  });

  it.each([
    ['a path another program has public there', { '/photos': { Proxy: PHOTOS } }, `${HP}/photos to 127.0.0.1:2342`],
    ['Hatchabot\'s own public address', { '/': { Proxy: 'http://127.0.0.1:8092' } }, `${HP} to 127.0.0.1:8092`],
  ])('leaves what Funnel publishes on 443 on the internet: %s', async (_what, handlers, where) => {
    const before = { ...onTailnet(handlers, HP), AllowFunnel: { [HP]: true } };
    shim.setConfig(before);
    const { press } = await guide();
    const r = await press();
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toBe(`Tailscale Funnel sends the internet from ${where}. Serving Hatchabot on your tailnet at that port would end that, so Hatchabot leaves it as it is. To reach Hatchabot on your tailnet too, serve it on another HTTPS port.`);
    expect(shim.config()).toEqual(before);
  });

  it('serves Hatchabot there when 443 is free, with other programs under a path or on another port', async () => {
    const others = { [HP]: { Handlers: { '/photos': { Proxy: PHOTOS } } }, [`${SHIM_DNS}:10000`]: { Handlers: { '/': { Proxy: PHOTOS } } } };
    shim.setConfig({ TCP: { 443: { HTTPS: true }, 10000: { HTTPS: true } }, Web: others });
    const { look, press, proxy } = await guide();
    expect((await look()).othersWhy).toBeUndefined();
    const r = await press();
    expect(r.statusCode, r.body).toBe(200);
    expect(shim.config().Web).toEqual({ ...others, [HP]: { Handlers: { '/photos': { Proxy: PHOTOS }, '/': { Proxy: `http://127.0.0.1:${proxy}` } } } });
  });

  it('is refused when Tailscale does not say what it serves', async () => {
    const { press } = await guide();
    writeFileSync(join(shim.dir, 'serve.json'), 'not json');
    const r = await press();
    expect({ status: r.statusCode, changed: changing() }).toEqual({ status: 409, changed: [] });
    expect(r.json()).toEqual({ error: expect.stringContaining('cannot tell whether another program has your tailnet address') });
  });
});

describe('a program that comes to the port while public access is being turned on', () => {
  /** The last step before Funnel's command: the listener is open, the port was judged. */
  const meanwhile = (change: () => void) => {
    const gate = h!.sessions.publicAccess, real = gate.syncListener.bind(gate);
    vi.spyOn(gate, 'syncListener').mockImplementationOnce(async () => { const r = await real(); change(); return r; });
  };
  /** After funnelOn read the listing, before its command: the stand-in adds it as the command runs. */
  const withFunnel = (handlers: Record<string, { Proxy?: string }>) => {
    const cli = join(shim.dir, 'tailscale.cjs'), src = readFileSync(cli, 'utf8');
    const at = "  const target = args[args.length - 1];\n  cfg.TCP";
    expect(src.split(at)).toHaveLength(2);
    writeFileSync(cli, src.replace(at, () => `  cfg.Web = { ...(cfg.Web || {}), [hp]: { Handlers: { ...(((cfg.Web || {})[hp] || {}).Handlers || {}), ...${JSON.stringify(handlers)} } } };\n${at}`));
  };

  it('stops it before Funnel\'s command when the last look finds it', async () => {
    const call = await start();
    const there = onTailnet({ '/photos': { Proxy: PHOTOS } });
    meanwhile(() => shim.setConfig(there));
    const r = await call('POST', '/v1/public-access/on', { confirm: true });
    expect(r.statusCode).toBe(409);
    expect(r.json().missing[0].what).toContain(`${PUB}/photos → ${PHOTOS}`);
    expect({ changed: changing(), config: shim.config() }).toEqual({ changed: [], config: there });
  });

  it('is off the internet again, and still on the tailnet, when it came after that look: public access stays off', async () => {
    const call = await start();
    withFunnel({ '/photos': { Proxy: PHOTOS } });
    const r = await call('POST', '/v1/public-access/on', { confirm: true });
    expect(r.statusCode).toBe(409);
    expect(r.json().missing).toEqual([{ what: expect.stringContaining(`${PUB}/photos → ${PHOTOS}`), fix: expect.stringContaining('--set-path=/photos off') }]);
    expect(r.json().warning).toBeUndefined();
    expect(onTheInternet()).toEqual([]);
    expect(shim.config().Web).toEqual({ [PUB]: { Handlers: { '/photos': { Proxy: PHOTOS } } } });
    expect({ on: h!.sessions.publicAccess.config().on, note: existsSync(publicIntentPath(settings)) }).toEqual({ on: false, note: false });
  });

  it.each([['once', true], ['each time', false]])('says what is there after that, when Tailscale refuses the change back (%s)', async (_when, once) => {
    const call = await start();
    withFunnel({ '/photos': { Proxy: PHOTOS } });
    shim.failServe('error: etag mismatch', once);
    const r = await call('POST', '/v1/public-access/on', { confirm: true });
    expect(r.statusCode).toBe(409);
    const [m] = r.json().missing;
    expect(onTheInternet()).toEqual(once ? [] : [`8443 /photos -> ${PHOTOS}`]);
    expect(m.what).toContain(once ? 'so Hatchabot took that back.' : 'and Hatchabot could not close the port to the internet again.');
    if (once) return;
    // Another port for Hatchabot alone would leave it there: only what moves it is offered.
    expect(m.fix).toMatch(/^Move that program to a port Funnel cannot open: /);
    shim.failServe(null);
    expect(follow(m.fix)).toHaveLength(2);
    expect(onTheInternet()).toEqual([]);
  });

  it('leaves a path that was public before as it was, and says what is still public', async () => {
    const wiki = { Proxy: 'http://127.0.0.1:3000' };
    shim.setConfig({ ...onTailnet({ '/wiki': wiki }), AllowFunnel: { [PUB]: true } });
    const call = await start();
    withFunnel({ '/photos': { Proxy: PHOTOS } });
    const r = await call('POST', '/v1/public-access/on', { confirm: true });
    expect(r.statusCode).toBe(409);
    expect(r.json().missing[0].what).toBe(`Tailscale Funnel publishes ${PUB}/photos → ${PHOTOS}: it came to port 8443 while public access was being turned on, and other programs were on the internet there already, so Hatchabot left the port open.`);
    expect(onTheInternet()).toEqual([`8443 /photos -> ${PHOTOS}`, `8443 /wiki -> ${wiki.Proxy}`]);
    expect(r.json().notice).toContain(`${PUB}/photos → ${PHOTOS}`);
  });

  it('a listing that cannot be read at the last look stops it before Funnel\'s command', async () => {
    const call = await start();
    meanwhile(() => writeFileSync(join(shim.dir, 'serve.json'), '"not a configuration"'));
    const r = await call('POST', '/v1/public-access/on', { confirm: true });
    expect(r.statusCode).toBe(409);
    expect(r.json().missing[0].what).toContain('Tailscale did not say what it already serves');
    expect(changing()).toEqual([]);
  });
});

/** Public access on with the photo library public beside it, as an On from before HB-2109 left it (or as its owner meant it). */
const alreadyPublic = async (call: Call) => {
  const r = await on(call);
  expect(r.statusCode, r.body).toBe(200);
  const cfg = shim.config();
  shim.setConfig({ ...cfg, Web: { [PUB]: { Handlers: { ...cfg.Web![PUB]!.Handlers, '/photos': { Proxy: PHOTOS } } } } });
  expect(onTheInternet()).toEqual([hatchabot(), `8443 /photos -> ${PHOTOS}`]);
};

describe('a program that is public beside Hatchabot already', () => {
  it('is named by a look at Reach and by the doctor, with the commands that move it, and nothing is turned off', async () => {
    const call = await start();
    await alreadyPublic(call);
    const before = changing().length;
    const { recovered, on: isOn, serving } = (await call('GET', '/v1/public-access?preflight=1')).json();
    expect({ isOn, serving }).toEqual({ isOn: true, serving: true });
    expect(recovered).toEqual({ notice: expect.stringContaining(`${PUB}/photos → ${PHOTOS}`) });
    const { port } = h!.sessions.publicAccess.config();
    const lines = await doctorSays({ HATCHABOT_PUBLIC_ACCESS: 'funnel', HATCHABOT_PUBLIC_PORT: String(port) });
    expect(lines.filter((l) => l.includes('/photos'))).toEqual([expect.stringMatching(/^warn: Tailscale Funnel publishes .*\/photos → .* on the internet too\. \| If you published it yourself, nothing is wrong\./)]);
    expect(changing()).toHaveLength(before);
    expect(follow(recovered.notice)).toHaveLength(2);
    expect(onTheInternet()).toEqual([hatchabot()]);
    expect((await call('GET', '/v1/public-access')).json().recovered).toBeUndefined();
    expect((await doctorSays({ HATCHABOT_PUBLIC_ACCESS: 'funnel', HATCHABOT_PUBLIC_PORT: String(port) })).some((l) => l.includes('/photos'))).toBe(false);
  });

  it('Off leaves it, says it is still on the internet, and its command keeps it on the tailnet only', async () => {
    const call = await start();
    await alreadyPublic(call);
    const off = await call('POST', '/v1/public-access/off', {});
    expect(off.statusCode, off.body).toBe(200);
    expect(onTheInternet()).toEqual([`8443 /photos -> ${PHOTOS}`]);
    expect(off.json().notice).toContain(`Still on the internet at port 8443, where Hatchabot's public address was: ${PUB}/photos → ${PHOTOS}.`);
    expect(follow(off.json().notice)).toHaveLength(1);
    expect(onTheInternet()).toEqual([]);
    expect(shim.config().Web).toEqual({ [PUB]: { Handlers: { '/photos': { Proxy: PHOTOS } } } });
    // Nothing of Hatchabot's is there now: a second Off has nothing to say about another program's path.
    shim.setConfig({ ...shim.config(), AllowFunnel: { [PUB]: true } });
    expect((await call('POST', '/v1/public-access/off', {})).json().notice).toBeUndefined();
  });

  it('is named where the public address was before its port was changed: by a look, by the doctor, and by Off, whose command closes that port', async () => {
    const call = await start();
    await alreadyPublic(call);
    vi.stubEnv('HATCHABOT_PUBLIC_FUNNEL_PORT', '10000');
    expect((await call('GET', '/v1/public-access')).json().recovered).toEqual({ notice: expect.stringContaining(`${PUB}/photos → ${PHOTOS}`) });
    const { port } = h!.sessions.publicAccess.config();
    expect((await doctorSays({ HATCHABOT_PUBLIC_ACCESS: 'funnel', HATCHABOT_PUBLIC_PORT: String(port), HATCHABOT_PUBLIC_FUNNEL_PORT: '10000' })).filter((l) => l.includes('/photos'))).toHaveLength(1);
    const off = await call('POST', '/v1/public-access/off', {});
    expect(off.statusCode, off.body).toBe(200);
    expect(onTheInternet()).toEqual([`8443 /photos -> ${PHOTOS}`]);
    expect(off.json().notice).toContain(`Still on the internet at port 8443, where Hatchabot's public address was: ${PUB}/photos → ${PHOTOS}.`);
    expect(follow(off.json().notice)).toHaveLength(1);
    expect(onTheInternet()).toEqual([]);
  });

  it('is named when a look takes away the forward an unfinished switch left there', async () => {
    const call = await start();
    const own = { Proxy: `http://127.0.0.1:${h!.sessions.publicAccess.config().port}` };
    shim.setConfig({ ...onTailnet({ '/': own, '/photos': { Proxy: PHOTOS } }), AllowFunnel: { [PUB]: true } });
    expect((await call('GET', '/v1/public-access')).json().recovered).toEqual({ leftoverRemoved: true, notice: expect.stringContaining(`Still on the internet at port 8443, where Hatchabot's public address was: ${PUB}/photos → ${PHOTOS}.`) });
    expect(onTheInternet()).toEqual([`8443 /photos -> ${PHOTOS}`]);
    expect((await call('GET', '/v1/public-access')).json().recovered).toBeUndefined();
  });

  it('is not said of a path to one of Hatchabot\'s own private ports, which a safeguard is about', async () => {
    const call = await start();
    await alreadyPublic(call);
    const cfg = shim.config(), { main, proxy } = h!.sessions.publicAccess.privatePorts(), { port } = h!.sessions.publicAccess.config();
    shim.setConfig({ ...cfg, Web: { [PUB]: { Handlers: { ...cfg.Web![PUB]!.Handlers, '/app': { Proxy: `http://127.0.0.1:${main}` }, '/tailnet': { Proxy: `http://localhost:${proxy}` } } } } });
    const { recovered, serving } = (await call('GET', '/v1/public-access')).json();
    expect(serving).toBe(false);
    expect(recovered.notice).toMatch(new RegExp(`^Tailscale Funnel publishes ${PUB}/photos → ${PHOTOS} at the same port`));
    const fine = (await doctorSays({ HATCHABOT_PUBLIC_ACCESS: 'funnel', HATCHABOT_PUBLIC_PORT: String(port) })).filter((l) => l.includes('nothing is wrong'));
    expect(fine).toEqual([expect.stringContaining(`publishes ${PUB}/photos → ${PHOTOS} at the same port`)]);
  });
});

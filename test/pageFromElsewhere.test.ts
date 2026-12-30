import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import type { FastifyServerOptions } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StartDeps, StartedApp } from '../src/index.js';
import { strangersHost } from '../src/api/requestOrigin.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { freePort } from './helpers/ports.js';
import { nobodyAt } from './helpers/listenerProbe.js';
import { pathEntry } from './helpers/scriptEnv.js';

/**
 * A web page from elsewhere, opened in a browser on the Hatchabot machine, whose own name was made to answer 127.0.0.1
 * a moment after it loaded (DNS rebinding, HB-2178). To the browser its requests are same-origin: only the Host they
 * carry still names the page's site.
 */
const PAGE = 'page.example.net';

describe('the name a request was sent to', () => {
  // Every way a household reaches Hatchabot today, with sign-in off or on: none of them may be refused.
  it.each([
    ['localhost:8080', 'this machine'], ['127.0.0.1:8080', 'this machine'], ['[::1]:8080', 'this machine'], ['hatchabot.localhost:8080', 'this machine'],
    [`${hostname()}:8080`, 'this machine, by its own name'], [`${hostname().split('.')[0]}.local:8080`, 'this machine, by its own name'],
    ['192.168.1.20:8080', 'a phone on the home network, the installed app too'], ['[fd00::20]:8080', 'a phone on the home network'],
    ['kitchen-box:8080', 'a name with no dot'], ['kitchen-box.local:8080', 'the name a Mac or a printer finds it by'], ['Kitchen-Box.LAN.:8080', 'a router\'s names'],
    ['kitchen-box.home', 'a router\'s names'], ['kitchen-box.home.arpa', 'a router\'s names'], ['kitchen-box.localdomain:8080', 'a router\'s names'], ['kitchen-box.fritz.box:8080', 'a router\'s names'],
    ['kitchen-box.internal', 'a home DNS server\'s names'], ['kitchen-box.intranet', 'a home DNS server\'s names'],
    ['100.101.102.103:8080', 'a device on the tailnet, a runner, the CLI'], ['[fd7a:115c:a1e0::20]:8080', 'a device on the tailnet'],
    ['kitchen-box.maple-street.ts.net', 'tailscale serve, the installed app on a phone'], ['kitchen-box.maple-street.ts.net:8080', 'the tailnet, plain'],
    ['host.docker.internal:8080', 'an agent\'s call'], ['172.17.0.1:8080', 'an agent\'s call, by its network\'s gateway'], ['hatchabot_app_1:8080', 'an agent\'s call, by a container\'s name'],
    [undefined, 'a client that sends no Host: no browser'],
  ] as Array<[string | undefined, string]>)('%s is no stranger\'s (%s)', (host, _who) => {
    expect(strangersHost({ host }, {})).toBeUndefined();
  });

  it.each([
    PAGE, `${PAGE}:8080`, 'PAGE.Example.NET.', 'localhost.example.net', '127.0.0.1.example.net', 'local.example.net', 'kitchen-box.lan.example.net',
    'xn--bcher-kva.example.net', 'page.notlocal', 'pagets.net', 'page.box', 'fritz.box.example.net', 'home.arpa.example.net',
  ])('%s is a name somebody outside could own', (host) => {
    expect(strangersHost({ host }, {})).toBe(new URL(`http://${host}`).hostname.replace(/\.$/, ''));
  });

  it('a Host that is no name at all is refused too', () => {
    for (const host of ['xn--page-example.net', 'page example.net', '[::1']) expect(strangersHost({ host }, {})).toBe(host);
  });

  it('the address people were given for Hatchabot is its own, at any port; its neighbours are not', () => {
    const env = { HATCHABOT_PUBLIC_URL: 'https://Hatchabot.Example.org:9443/' };
    expect(strangersHost({ host: 'hatchabot.example.org' }, env)).toBeUndefined();
    expect(strangersHost({ host: 'hatchabot.example.org:9443' }, env)).toBeUndefined();
    expect(strangersHost({ host: 'other.example.org' }, env)).toBe('other.example.org');
    expect(strangersHost({ host: 'hatchabot.example.org' }, { HATCHABOT_PUBLIC_ACCESS_URL: 'https://hatchabot.example.org' })).toBeUndefined();
    expect(strangersHost({ host: 'hatchabot.example.org' }, { HATCHABOT_PUBLIC_URL: 'not an address' })).toBe('hatchabot.example.org');
  });
});

vi.mock('fastify', async (original) => {
  const actual = await original<typeof import('fastify')>();
  return { ...actual, default: (options: FastifyServerOptions) => actual.default({ ...options, logger: false }) };
});

describe('that page and a running Hatchabot (the real start, its real listeners)', () => {
  let dir: string, env: Record<string, string>, proxy: number;
  let running: StartedApp | undefined;
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'hb-page-elsewhere-'));
    const settings = join(dir, 'service-settings');
    writeFileSync(settings, '');
    for (const name of Object.keys(process.env)) if (/^(HATCHABOT_|AGENTCLAW_|DOCKER_|XDG_)/.test(name)) vi.stubEnv(name, undefined);
    proxy = await freePort();
    env = {
      HOME: dir, PATH: pathEntry(dir), HATCHABOT_DB: join(dir, 'fixture.sqlite'), HATCHABOT_ENV_FILE: settings, HATCHABOT_SECRET_KEY: 'fixture passphrase',
      HATCHABOT_AUTH: 'password', HATCHABOT_BIND: '127.0.0.1', HATCHABOT_DOCKER_DESKTOP: '0', HATCHABOT_CONTAINERS_ON_LOOPBACK: '0', HATCHABOT_BACKUP_DIR: join(dir, 'backups'),
      HATCHABOT_TAILSCALE_BIN: join(dir, 'no-tailscale'),
      HATCHABOT_PROXY_PORT: String(proxy), HATCHABOT_PUBLIC_PORT: String(await freePort()), HATCHABOT_OPS_PORT: String(await freePort()), HATCHABOT_EMBED_PORT: String(await freePort()),
    };
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Fixture has no network transport'));
  });
  afterEach(async () => {
    try { await running?.stop(); } finally { running = undefined; vi.restoreAllMocks(); vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); }
  });
  const startWith = async (more: Record<string, string> = {}) => {
    Object.assign(env, more);
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    const ports = ['PROXY', 'PUBLIC', 'OPS', 'EMBED'].map((p) => Number(env[`HATCHABOT_${p}_PORT`]));
    const deps: StartDeps = {
      env, dbPath: env.HATCHABOT_DB, port: 0, signals: new EventEmitter() as never,
      createProviders: () => new Map([['local-docker', new MockProvider()]]) as never, listenerProbe: nobodyAt(() => ports),
    };
    running = await (await import('../src/index.js')).start(deps);
  };

  /** A request as a browser on this machine sends it from a page whose name answers 127.0.0.1. */
  const ask = (host: string, method: string, path: string, payload?: unknown, port = running!.app.addresses()[0]!.port) => new Promise<{ status: number; body: string }>((resolve, reject) => {
    const body = payload === undefined ? '' : JSON.stringify(payload);
    const r = request({ host: '127.0.0.1', port, method, path, agent: false, headers: {
      host: `${host}:${port}`, 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors',
      ...(body ? { origin: `http://${host}:${port}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } : {}),
    } }, (res) => { let t = ''; res.on('data', (d) => { t += d; }); res.on('end', () => resolve({ status: res.statusCode!, body: t })); });
    r.on('error', reject); r.end(body);
  });

  it('sign-in off: it reads nothing and changes nothing, at the app\'s port and at the tailnet\'s listener; the owner\'s own page does both', async () => {
    await startWith();
    const tokens = async () => JSON.parse((await ask('localhost', 'GET', '/v1/cli-tokens')).body) as Array<{ label: string }>;
    for (const port of [running!.app.addresses()[0]!.port, proxy]) {
      const made = await ask(PAGE, 'POST', '/v1/cli-tokens', { label: 'from a web page' }, port);
      expect(made.status).toBe(403);
      expect(JSON.parse(made.body).error).toMatch(/does not know the name page\.example\.net, and nobody signs in here.*set HATCHABOT_PUBLIC_URL to it, as in https:\/\/page\.example\.net,/);
      for (const path of ['/', '/v1/agents', '/v1/config', '/app/core.js']) expect((await ask(PAGE, 'GET', path, undefined, port)).status, path).toBe(403);
      // What a monitor asks, and files with nothing of the household's in them.
      for (const path of ['/healthz', '/manifest.webmanifest']) expect((await ask(PAGE, 'GET', path, undefined, port)).status, path).toBe(200);
      expect((await ask('kitchen-box.maple-street.ts.net', 'GET', '/v1/agents', undefined, port)).status).toBe(200);
    }
    expect((await ask('localhost', 'POST', '/v1/cli-tokens', { label: 'mine' })).status).toBe(201);
    expect((await tokens()).map((t) => t.label)).toEqual(['mine']);
  }, 60_000);

  it('sign-in off, reached by a name of one\'s own through a proxy: HATCHABOT_PUBLIC_URL lets it through', async () => {
    await startWith({ HATCHABOT_PUBLIC_URL: 'https://hatchabot.example.org' });
    expect((await ask('hatchabot.example.org', 'GET', '/v1/agents')).status).toBe(200);
    expect((await ask(PAGE, 'GET', '/v1/agents')).status).toBe(403);
  }, 60_000);

  it('before the first account: it cannot make itself the owner without the set-up code; the person on the machine needs none', async () => {
    await startWith({ HATCHABOT_AUTH: 'accounts' });
    const first = (host: string, more = {}) => ask(host, 'POST', '/v1/local-accounts/bootstrap', { username: 'robin', password: 'a made-up password', ...more });
    for (const host of [PAGE, 'kitchen-box.local']) {
      const r = await first(host);
      expect(r.status, host).toBe(403);
      expect(JSON.parse(r.body).error).toMatch(/needs the setup code/);
    }
    const { setupCode } = await import('../src/api/signIn/accountsAuth.js');
    expect((await first('kitchen-box.local', { setupCode: setupCode(), password: 'short' })).status).toBe(400); // the code is taken: only the password is refused
    expect((await first(hostname())).status).toBe(201);
  }, 60_000);

  it('sign-in on: it is a stranger like any other, and names are not looked at', async () => {
    await startWith({ HATCHABOT_PASSWORD: 'a made-up password' });
    expect((await ask(PAGE, 'GET', '/')).status).toBe(200);
    expect((await ask(PAGE, 'GET', '/v1/agents')).status).toBe(401);
    expect((await ask(PAGE, 'POST', '/v1/cli-tokens', { label: 'x' })).status).toBe(401);
  }, 60_000);
});

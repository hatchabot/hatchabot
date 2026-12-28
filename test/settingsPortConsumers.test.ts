import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance, FastifyServerOptions } from 'fastify';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import type { StartedApp } from '../src/index.js';
import { pathEntry } from './helpers/scriptEnv.js';

const listen = vi.hoisted(() => vi.fn(async (_address: { port: number; host: string }) => 'http://127.0.0.1'));
vi.mock('fastify', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fastify')>();
  return {
    ...actual,
    default: (options: FastifyServerOptions) => Object.assign(actual.default({ ...options, logger: false }), { listen }),
  };
});

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'hb-startup-port-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  for (const key of Object.keys(process.env)) {
    if (/^(HATCHABOT_|AGENTCLAW_|DOCKER_|XDG_)/.test(key)) vi.stubEnv(key, undefined);
  }
  for (const [key, value] of Object.entries({
    HOME: dir, PATH: pathEntry(bin), PORT: '0',
    HATCHABOT_DB: join(dir, 'service.sqlite'),
    HATCHABOT_ENV_FILE: join(dir, 'service-settings'),
    HATCHABOT_SECRET_KEY: 'test service passphrase',
    HATCHABOT_AUTH: 'password',
    HATCHABOT_BIND: '127.0.0.1',
    HATCHABOT_DOCKER_DESKTOP: '0',
    HATCHABOT_PUBLIC_PORT: '9141',
    HATCHABOT_PROXY_PORT: '8094',
    HATCHABOT_PUBLIC_FUNNEL_PORT: '8443',
  })) vi.stubEnv(key, value);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

it('uses the catalogue port at startup and reads it again in the reach callbacks', async () => {
  const [proxyListener, { envSettings }, envFile, publicIntent, tailnet, { folderMarkPath }, { MockProvider }] = await Promise.all([
    import('../src/api/proxyListener.js'), import('../src/config/envCatalog.js'), import('../src/config/envFile.js'),
    import('../src/ops/publicIntent.js'), import('../src/ops/tailnet.js'), import('../src/store/folderMark.js'),
    import('../src/providers/mockProvider.js'),
  ]);
  const entry = envSettings.appPort;
  const original = entry.default;
  let running: StartedApp | undefined;
  try {
    entry.default = '9141';
    vi.spyOn(proxyListener, 'openProxyListener').mockResolvedValue({ listening: true, port: 8094, close: async () => {} });
    vi.spyOn(tailnet, 'repointServe').mockResolvedValue({ moved: [], left: [] });
    vi.spyOn(envFile, 'syncEnvFile').mockResolvedValue({ changed: false });
    const signalCounts = () => ['SIGTERM', 'SIGINT'].map((name) => process.listenerCount(name));
    const before = signalCounts();
    const dbPath = join(dir, 'service.sqlite');
    const { start } = await import('../src/index.js');
    expect([dbPath, `${dbPath}.lock`, folderMarkPath(dbPath)].filter(existsSync)).toEqual([]);
    expect(signalCounts()).toEqual(before);
    expect(listen).not.toHaveBeenCalled();
    running = await start({ env: process.env, signals: new EventEmitter(), createProviders: () => new Map([['local-docker', new MockProvider()]]) });

    expect(listen).toHaveBeenCalledExactlyOnceWith({ port: 9141, host: '127.0.0.1' });
    const app = listen.mock.contexts[0] as FastifyInstance;
    const gate = running.publicAccess;
    const privatePortProbe = vi.fn(async (_port: number) => false);
    gate.setProbes({ funnelOnPrivatePort: privatePortProbe });
    const info = vi.spyOn(tailnet, 'tailnetInfo').mockResolvedValue({ installed: false });
    for (const [input, port] of [['9142', 9142], ['bad', 9141]] as const) {
      vi.stubEnv('PORT', input);
      const status = await app.inject({ url: '/v1/tailscale' });
      expect(status.statusCode, status.body).toBe(200);
      expect(status.json()).toMatchObject({ port });
      // With the addresses the app's listener holds (HB-2057): here none, since listen is a stand-in.
      expect(info).toHaveBeenLastCalledWith(8094, port, app.addresses());

      const checks = await gate.evaluate();
      expect(privatePortProbe).toHaveBeenLastCalledWith(port);
      expect(checks).toContainEqual(expect.objectContaining({ id: 'separate-listener', ok: port !== 9141 }));
    }

    // Exercise the switch up to its Funnel call using stand-ins for the gate and listener.
    vi.spyOn(gate, 'evaluate').mockResolvedValue([]);
    vi.spyOn(gate, 'syncListener').mockResolvedValue({ listening: true });
    vi.spyOn(publicIntent, 'writePublicIntent').mockImplementation(() => {});
    vi.spyOn(tailnet, 'unsetEnvVar').mockResolvedValue({ ok: true });
    vi.spyOn(tailnet, 'funnelPreflight').mockResolvedValue({ ok: true, dns: 'box.example.com', missing: [] });
    const funnelOn = vi.spyOn(tailnet, 'funnelOn').mockResolvedValue({ ok: false, error: 'Stopped by the test stub' });
    for (const [input, port] of [['9143', 9143], ['0', 9141]] as const) {
      vi.stubEnv('PORT', input);
      const reply = await app.inject({ method: 'POST', url: '/v1/public-access/on', payload: { confirm: true } });
      expect(reply.statusCode, reply.body).toBe(409);
      expect(reply.json()).toMatchObject({ error: 'Turn on Funnel (EIO)' });
      expect(funnelOn).toHaveBeenLastCalledWith(9141, 8443, port, 8094, expect.any(Function), { dns: 'box.example.com', own: expect.any(Array) });
    }
  } finally {
    try { await running?.stop(); } finally {
      entry.default = original;
    }
  }
});

it('checks the proxy clash against the catalogue port in the supplied service environment', async () => {
  const { envSettings } = await import('../src/config/envCatalog.js');
  const proxyListener = await import('../src/api/proxyListener.js');
  const entry = envSettings.appPort;
  const original = entry.default;
  try {
    entry.default = '9141';
    vi.stubEnv('PORT', '9142');
    expect(proxyListener.proxyPortClash(9141, { PORT: '0' })).toContain("the app's own port (PORT=9141)");
    expect(proxyListener.proxyPortClash(9143, { PORT: '9143' })).toContain("the app's own port (PORT=9143)");
    expect(proxyListener.proxyPortClash(9142, {})).toBeUndefined();
  } finally { entry.default = original; }
});

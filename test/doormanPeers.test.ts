import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { MockProvider } from '../src/providers/mockProvider.js';
import type { OpsJails } from '../src/providers/provider.js';
import { OpsPeerUnread } from '../src/ops/opsServer.js';
import { testWorld } from './helpers/testWorld.js';
import { until } from './helpers/until.js';
import http from 'node:http';
import Fastify from 'fastify';
import type { Store } from '../src/store/store.js';
import net from 'node:net';

/**
 * Only a management agent's doorman may use the door — but a rebuild replaces
 * that doorman, and docker gives the new one a different address. Refusing it
 * cost a live agent its AI for half a minute (2026-09-19).
 */

async function world(addresses: () => string[] | Promise<string[]>, dockerEnv?: NodeJS.ProcessEnv, listedFirst?: (store: Store) => void) {
  const looks: string[] = [];
  // A real method, using `this` — the real provider's does (it reaches for
  // docker), and a detached call would throw instead of answering.
  class Probing extends MockProvider {
    readonly marker = 'doorman-probe';
    // Its ops jails whole (provider.ts): only the doormen are looked at here.
    override opsJails: OpsJails = this;
    async ensureOpsJail(): Promise<{ network: string; doorHost: string; doorPort: number }> { throw new Error('not in this test'); }
    async removeOpsJail(): Promise<void> {}
    async doormanAddresses(id: string): Promise<string[]> {
      if (this?.marker !== 'doorman-probe') throw new TypeError('called without its provider');
      looks.push(id);
      return addresses();
    }
  }
  const { store, f, register } = testWorld({ provider: new Probing(), secrets: { put: async () => {}, get: async () => 'x', delete: async () => {} } });
  store.insertHost({ id: 'h1', ownerId: 'o', kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' } as never);
  store.insertAIProfile({ id: 'p1', ownerId: 'o', name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'm', secretRef: 'ai/p1', createdAt: 'now' } as never);
  const deps = { channel: { kind: 'telegram', pool: { owns: () => false } } as never, ...(dockerEnv ? { dockerEnv } : {}) };
  const routes = await register(deps);
  listedFirst?.(store);
  store.insertAgent({
    id: 'ops-1', ownerId: 'o', name: 'Hatchabot', slug: 'hatchabot', state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1',
    runtimeRef: 'docker://ops-1', persona: '', sharedMemory: false, webOnly: true, ops: true, createdAt: 'now', updatedAt: 'now',
  } as never);
  /** The same machine started again: new routes and a new door over the same store and runtime. */
  const restart = async () => { const app = Fastify(); const again = await register(deps, app); return { app, door: again.opsDoor, peerOk: again.opsDoor.handlers.peerOk! }; };
  return { store, f, looks, peerOk: routes.opsDoor.handlers.peerOk!, door: routes.opsDoor, restart };
}

describe('who the door lets in', () => {
  it('lets the current doorman in and keeps everyone else out', async () => {
    const { peerOk } = await world(() => ['172.17.0.2', '172.20.0.2']);
    expect(await peerOk('172.17.0.2')).toBe(true);
    expect(await peerOk('172.17.0.9')).toBe(false); // an ordinary agent on the same bridge
    expect(await peerOk('')).toBe(false);
  });

  it('follows the doorman to its new address after a rebuild', async () => {
    let current = ['172.17.0.2'];
    const { peerOk } = await world(() => current);
    // The "look again" gate is a second of the monotonic clock the looks go by
    // (performance.now(), HB-1980): a faked one, moved by the test (HB-1631).
    vi.useFakeTimers({ toFake: ['performance'] });
    onTestFinished(() => { vi.useRealTimers(); });
    expect(await peerOk('172.17.0.2')).toBe(true);
    // A rebuild replaces the doorman; docker hands out a different address.
    current = ['172.17.0.7'];
    expect(await peerOk('172.17.0.7')).toBe(false); // within the second of the last look: not looked at again
    vi.advanceTimersByTime(1100); // past the "look again" gate
    expect(await peerOk('172.17.0.7')).toBe(true);
  });

  it('does not ask docker on every knock', async () => {
    const { peerOk, looks } = await world(() => ['172.17.0.2']);
    expect(await peerOk('172.17.0.2')).toBe(true);
    const after = looks.length;
    for (let i = 0; i < 20; i++) await peerOk('172.17.0.99'); // a stranger, hammering
    expect(looks.length - after).toBeLessThanOrEqual(2);
  });
});

describe('one read of the doormen at a time (HB-1622)', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('a stranger knocking while the re-read of a stale doorman is under way shares that read', async () => {
    const { peerOk, looks } = await world(() => ['172.17.0.2']);
    // The looks go by the monotonic clock (HB-1980): a faked one, moved by the test.
    vi.useFakeTimers({ toFake: ['performance'] });
    expect(await peerOk('172.17.0.2')).toBe(true);
    expect(looks).toHaveLength(1);
    vi.advanceTimersByTime(60_000); // the known address is stale, and the "look again" gate is past
    expect(await Promise.all([peerOk('172.17.0.2'), peerOk('172.17.0.99')])).toEqual([true, false]);
    expect(looks).toHaveLength(2);
    vi.advanceTimersByTime(60_000);
    expect(await peerOk('172.17.0.99')).toBe(false);
    expect(looks).toHaveLength(3); // the read is over: the next one looks again
  });
});

/** An unsigned POST /mcp from `from` (a loopback address) with this key: its status and Retry-After. */
const knock = (port: number, from = '127.0.0.1', key = 'not-a-manager') => new Promise<{ status: number; retryAfter?: string }>((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port, localAddress: from, path: '/mcp', method: 'POST', agent: false, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' } }, (res) => {
    res.resume();
    res.on('end', () => resolve({ status: res.statusCode ?? 0, retryAfter: res.headers['retry-after'] }));
  });
  req.on('error', reject);
  req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }));
});
/** An unsigned CONNECT from `from` with this key: the status line. */
const tunnel = (port: number, from: string, key: string) => new Promise<string>((resolve, reject) => {
  const s = net.connect({ port, host: '127.0.0.1', localAddress: from }, () => {
    s.write(`CONNECT api.anthropic.com:443 HTTP/1.1\r\nHost: api.anthropic.com:443\r\nProxy-Authorization: Basic ${Buffer.from(`ops:${key}`).toString('base64')}\r\n\r\n`);
  });
  s.once('data', (c: Buffer) => { resolve(c.toString('latin1').split('\r\n')[0] ?? ''); s.destroy(); });
  s.on('error', reject);
});
/** The same knock through a doorman that signs its connections ("HBDM <key>"): the status line. */
const signedKnock = (port: number, doormanKey: string) => new Promise<string>((resolve, reject) => {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });
  const s = net.connect(port, '127.0.0.1', () => {
    s.write(`HBDM ${doormanKey}\nPOST /mcp HTTP/1.1\r\nHost: doorman\r\nAuthorization: Bearer not-a-manager\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`);
  });
  let out = ''; s.on('data', (c) => { out += c; }); s.on('close', () => resolve(out.split('\r\n')[0] ?? '')); s.on('error', reject);
});
/** The far side of a tunnel, on this machine: a CONNECT the door lets through is dialled here, never out. */
async function farSide() {
  const server = net.createServer((c) => { c.on('error', () => {}); c.end(); });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as net.AddressInfo).port;
  return { dial: (_host: string, _port: number, ready: () => void) => net.connect(port, '127.0.0.1', ready), close: () => new Promise<void>((r) => server.close(() => r())) };
}
/** A look for the doormen held until `end()`. */
function heldLook(ips: string[]) {
  let end!: () => void;
  const ended = new Promise<void>((r) => { end = r; });
  return { addresses: async () => { await ended; return ips; }, end };
}

describe('until a look for the doormen has ended, nobody it has not named gets in (HB-1641)', () => {
  afterEach(() => { vi.useRealTimers(); delete process.env.HATCHABOT_DOCKER_DESKTOP; });

  it('at the door, while the first look is held: unsigned knocks are told to try again (503, Retry-After) before any key, a signed doorman is not held, and once it ends a stranger is turned away (403)', async () => {
    process.env.HATCHABOT_DOCKER_DESKTOP = '0'; // Linux: a bare loopback peer is not a doorman (HB-0019)
    const look = heldLook(['172.17.0.2']);
    const { looks, door, store, f } = await world(look.addresses);
    try {
      store.setOpsToken('ops-1', 'o', 'made-up-manager-key', 'made-up-doorman-key');
      const at = await door.open(undefined);
      expect(door.boundHost()).toBe('127.0.0.1');
      // A key nobody holds would be a 401: neither gets as far as the key.
      const [first, second] = await Promise.all([knock(at.port), until('the first look to start', () => looks.length === 1).then(() => knock(at.port))]);
      expect(first).toEqual({ status: 503, retryAfter: '1' });
      expect(second).toEqual({ status: 503, retryAfter: '1' });
      expect(looks).toHaveLength(1); // the second shared the look under way
      // A doorman that signs its connections is never judged by address, so the
      // look does not hold it: its key is looked at at once (here, a wrong one: 401).
      expect(await signedKnock(at.port, 'made-up-doorman-key')).toBe('HTTP/1.1 401 Unauthorized');
      look.end();
      expect((await knock(at.port)).status).toBe(403);
    } finally {
      look.end();
      await f.close();
    }
  }, 15_000);

  it('on Docker Desktop, at the door: a loopback knock is told to try again while the first look is held, and let in once it has found a doorman', async () => {
    process.env.HATCHABOT_DOCKER_DESKTOP = '1';
    const look = heldLook(['172.20.0.2']);
    const { door, f } = await world(look.addresses);
    try {
      const at = await door.open(undefined);
      expect(door.loopbackDoorman('127.0.0.1')).toBe(true);
      expect(await knock(at.port)).toEqual({ status: 503, retryAfter: '1' });
      look.end();
      expect((await knock(at.port)).status).toBe(401); // let in: its (made-up) key is looked at
    } finally {
      look.end();
      await f.close();
    }
  }, 15_000);

  it('on Docker Desktop, through the routes: a loopback peer is told to try again after a failed first look, and refused once every manager\'s machine is gone', async () => {
    process.env.HATCHABOT_DOCKER_DESKTOP = '1';
    const failed = await world(() => ['172.20.0.2']);
    try {
      await failed.door.open(undefined);
      const list = failed.store.listOpsAgents.bind(failed.store);
      failed.store.listOpsAgents = () => { throw new Error('database is locked'); };
      await expect(failed.peerOk('127.0.0.1')).rejects.toBeInstanceOf(OpsPeerUnread);
      failed.store.listOpsAgents = list;
    } finally { await failed.f.close(); }
    const gone = await world(() => ['172.20.0.2']);
    try {
      await gone.door.open(undefined);
      gone.store.setAgentHost('ops-1', 'gone');
      expect(await gone.peerOk('127.0.0.1')).toBe(false);
    } finally { await gone.f.close(); }
  }, 15_000);

  it('a restart keeps no trust: the former doorman\'s address is refused, and the newly named unsigned doorman uses the tools and the proxy', async () => {
    process.env.HATCHABOT_DOCKER_DESKTOP = '0';
    // Loopback addresses stand for the doormen's: 127.0.0.2 before the restart, 127.0.0.3 after.
    let named: () => Promise<string[]> = async () => ['127.0.0.2'];
    const w = await world(() => named());
    const far = await farSide();
    const look = heldLook(['127.0.0.3']);
    let again: Awaited<ReturnType<typeof w.restart>> | undefined;
    let firstClosed = false;
    try {
      w.store.setOpsToken('ops-1', 'o', 'made-up-manager-key', 'made-up-doorman-key');
      const before = await w.door.open(undefined);
      expect((await knock(before.port, '127.0.0.2', 'made-up-manager-key')).status).toBe(200);
      await w.f.close();
      firstClosed = true;
      // The same machine starts again; its doorman was rebuilt with another address.
      named = look.addresses;
      again = await w.restart();
      again.door.handlers.dial = far.dial;
      const at = await again.door.open(undefined);
      expect(await knock(at.port, '127.0.0.2', 'made-up-manager-key')).toEqual({ status: 503, retryAfter: '1' });
      look.end();
      expect((await knock(at.port, '127.0.0.2', 'made-up-manager-key')).status).toBe(403);
      expect(await tunnel(at.port, '127.0.0.2', 'made-up-manager-key')).toBe('HTTP/1.1 403 Forbidden');
      expect((await knock(at.port, '127.0.0.3', 'made-up-manager-key')).status).toBe(200);
      expect(await tunnel(at.port, '127.0.0.3', 'made-up-manager-key')).toBe('HTTP/1.1 200 Connection Established');
    } finally {
      look.end();
      await again?.app.close();
      if (!firstClosed) await w.f.close();
      await far.close();
    }
  }, 15_000);

  for (const order of ['first', 'last'] as const) {
    it(`a manager whose machine was removed, listed ${order}, hides no other manager's doormen; once every manager's machine is gone, the last doorman's address is refused`, async () => {
      const gone = (store: Store) => store.insertAgent({
        id: `ops-gone-${order}`, ownerId: 'o', name: 'Hatchabot', slug: `hatchabot-gone-${order}`, state: 'RUNNING', aiProfileId: 'p1', hostId: 'gone',
        runtimeRef: 'docker://ops-gone', persona: '', sharedMemory: false, webOnly: true, ops: true, createdAt: 'now', updatedAt: 'now',
      } as never);
      const { store, peerOk, f } = await world(() => ['172.17.0.2'], undefined, order === 'first' ? gone : undefined);
      // The looks go by the monotonic clock (HB-1980): a faked one, moved by the test.
      vi.useFakeTimers({ toFake: ['performance'] });
      try {
        if (order === 'last') gone(store);
        expect(store.listOpsAgents().map((a) => a.id)).toEqual(order === 'first' ? ['ops-gone-first', 'ops-1'] : ['ops-1', 'ops-gone-last']);
        expect(await peerOk('172.17.0.2')).toBe(true);
        expect(await peerOk('172.17.0.9')).toBe(false);
        store.setAgentHost('ops-1', 'gone');
        vi.advanceTimersByTime(16_000); // past the time a named address is trusted without a fresh look
        expect(await peerOk('172.17.0.2')).toBe(false);
      } finally { await f.close(); }
    });
  }
});

describe('Docker Desktop: the door on loopback', () => {
  afterEach(() => { delete process.env.HATCHABOT_DOCKER_DESKTOP; });

  it('accepts a loopback peer when no Docker address could be bound, and still refuses container addresses that are not doormen', async () => {
    process.env.HATCHABOT_DOCKER_DESKTOP = '1';
    const { peerOk, door } = await world(() => ['172.20.0.2']);
    // Bind the way a Mac does: no docker address available, loopback taken.
    await door.open(undefined);
    expect(door.boundHost()).toBe('127.0.0.1');
    expect(door.loopbackDoorman('127.0.0.1')).toBe(true);
    expect(door.loopbackDoorman('::1')).toBe(true);

    // The doorman's connection arrives NAT'd, as loopback: let it in.
    expect(await peerOk('127.0.0.1')).toBe(true);
    expect(await peerOk('::ffff:127.0.0.1')).toBe(true);
    // Its own address still works, and a stranger's still does not.
    expect(await peerOk('172.20.0.2')).toBe(true);
    expect(await peerOk('172.20.0.9')).toBe(false);
  }, 10_000);

  it("reads Docker Desktop from the environment the boot hands the routes (ApiDeps.dockerEnv), not this process's", async () => {
    // This process says Linux; the environment handed in says Docker Desktop (HB-1654).
    process.env.HATCHABOT_DOCKER_DESKTOP = '0';
    const { peerOk, door } = await world(() => ['172.20.0.2'], { HATCHABOT_DOCKER_DESKTOP: '1' });
    await door.open(undefined);
    expect(door.boundHost()).toBe('127.0.0.1');
    expect(await peerOk('127.0.0.1')).toBe(true);
    expect(await peerOk('172.20.0.9')).toBe(false);
  }, 10_000);

  it('on Linux a door that fell back to loopback lets no bare loopback peer in (HB-0019)', async () => {
    process.env.HATCHABOT_DOCKER_DESKTOP = '0';
    const { peerOk, door } = await world(() => ['172.20.0.2']);
    await door.open(undefined);
    expect(door.boundHost()).toBe('127.0.0.1');
    expect(door.loopbackDoorman('127.0.0.1')).toBe(false);
    expect(await peerOk('127.0.0.1')).toBe(false);
    expect(await peerOk('172.20.0.2')).toBe(true);
  }, 10_000);
});

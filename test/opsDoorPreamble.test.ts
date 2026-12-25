import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import { createOpsServer, withDoormanPreamble, loopbackDoorman, OpsPeerUnread } from '../src/ops/opsServer.js';

/**
 * The doorman announces itself ("HBDM <key>") before its first byte of HTTP:
 * where a peer's address proves nothing — the door on loopback, a rootless
 * daemon's containers all arriving as 127.0.0.1 — the preamble does (30th
 * audit). An unsigned connection is judged by its address, as before.
 */
async function door(peerOk: boolean) {
  const server = createOpsServer({
    mcp: async () => ({ jsonrpc: '2.0', id: 1, result: { ok: true } }),
    allowedHosts: () => undefined,
    peerOk: async () => peerOk,
    doormanKeyOk: (k) => k === 'good-key',
  });
  const raw = withDoormanPreamble(server, (k) => k === 'good-key');
  await new Promise<void>((r) => raw.listen(0, '127.0.0.1', () => r()));
  const port = (raw.address() as net.AddressInfo).port;
  return { port, close: () => new Promise<void>((r) => raw.close(() => r())) };
}
const talk = (port: number, preamble: string) => new Promise<string>((resolve) => {
  const s = net.connect(port, '127.0.0.1', () => {
    s.write(preamble + 'POST /mcp HTTP/1.1\r\nHost: x\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}');
  });
  let out = ''; s.on('data', (c) => { out += c; }); s.on('close', () => resolve(out)); s.on('error', () => resolve(out));
});

describe('the door and the doorman preamble', () => {
  afterEach(() => { delete process.env.HATCHABOT_CONTAINERS_ON_LOOPBACK; });

  it('a signed connection is served though its address is nobody; a wrong key is dropped; an unsigned one is judged by its address', async () => {
    const d = await door(false);
    try {
      expect(await talk(d.port, 'HBDM good-key\n')).toMatch(/^HTTP\/1\.1 200/);
      expect(await talk(d.port, 'HBDM wrong\n')).toBe('');
      expect(await talk(d.port, '')).toMatch(/^HTTP\/1\.1 403/);
    } finally { await d.close(); }
  });

  it('an unsigned connection from a trusted address still works (a doorman from before the rule)', async () => {
    const d = await door(true);
    try {
      expect(await talk(d.port, '')).toMatch(/^HTTP\/1\.1 200/);
      // Headers and body in separate packets (http.request), keep-alive.
      const res = await new Promise<number>((resolve) => {
        const req = http.request({ host: '127.0.0.1', port: d.port, method: 'POST', path: '/mcp', headers: { 'content-type': 'application/json' }, agent: false }, (r) => { r.resume(); resolve(r.statusCode ?? 0); });
        req.write('{}');
        req.end();
      });
      expect(res).toBe(200);
    } finally { await d.close(); }
  });

  it('under a rootless daemon a bare loopback peer is not a doorman', () => {
    process.env.HATCHABOT_CONTAINERS_ON_LOOPBACK = '1';
    // Even on Docker Desktop with the door on loopback, where a loopback peer is otherwise one.
    expect(loopbackDoorman('127.0.0.1', '127.0.0.1', { ...process.env, HATCHABOT_DOCKER_DESKTOP: '1' })).toBe(false);
  });
});

describe('a knock the door cannot judge yet (HB-1641)', () => {
  /** A door whose peer check cannot tell yet: the first look for the doormen is under way. */
  async function unread() {
    const dialled: string[] = [];
    const keys: string[] = [];
    const server = createOpsServer({
      mcp: async (token) => { keys.push(token); return { jsonrpc: '2.0', id: 1, result: { ok: true } }; },
      allowedHosts: (token) => { keys.push(token); return ['api.example.invalid']; },
      peerOk: () => Promise.reject(new OpsPeerUnread('the first look for the doormen has not ended')),
      dial: (host) => { dialled.push(host); return new net.Socket(); },
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as net.AddressInfo).port;
    return { port, dialled, keys, close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }) };
  }

  it('a tool call is answered 503 with Retry-After, and its key is never looked at', async () => {
    const d = await unread();
    try {
      const res = await new Promise<{ status: number; retryAfter?: string }>((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: d.port, method: 'POST', path: '/mcp', agent: false, headers: { authorization: 'Bearer some-key', 'content-type': 'application/json' } }, (r) => {
          r.resume(); r.on('end', () => resolve({ status: r.statusCode ?? 0, retryAfter: r.headers['retry-after'] }));
        });
        req.on('error', reject);
        req.end('{}');
      });
      expect(res).toEqual({ status: 503, retryAfter: '1' });
      expect(d.keys).toEqual([]);
    } finally { await d.close(); }
  });

  it('a tunnel is answered 503 with Retry-After, and nothing is dialled', async () => {
    const d = await unread();
    try {
      const head = await new Promise<string>((resolve, reject) => {
        const s = net.connect(d.port, '127.0.0.1', () => {
          s.write(`CONNECT api.example.invalid:443 HTTP/1.1\r\nHost: api.example.invalid:443\r\nProxy-Authorization: Basic ${Buffer.from('ops:some-key').toString('base64')}\r\n\r\n`);
        });
        let out = ''; s.on('data', (c) => { out += c; }); s.on('close', () => resolve(out)); s.on('error', reject);
      });
      expect(head).toMatch(/^HTTP\/1\.1 503 /);
      expect(head).toMatch(/\r\nRetry-After: 1\r\n/i);
      expect(d.dialled).toEqual([]);
      expect(d.keys).toEqual([]);
    } finally { await d.close(); }
  });
});

/** Request headers that note each one read. */
function watchedHeaders(h: Record<string, string>) {
  const read: string[] = [];
  return { read, headers: new Proxy(h, { get: (t, k) => { if (typeof k === 'string') read.push(k.toLowerCase()); return t[k as string]; } }) };
}
const proxyAuth = (key: string) => `Basic ${Buffer.from(`ops:${key}`).toString('base64')}`;
/** A peer check that says this: let in, turned away, or cannot tell yet. */
const saying = (v: boolean | 'unread') => () => (v === 'unread' ? Promise.reject(new OpsPeerUnread()) : Promise.resolve(v));

describe('the door reads no key until it has let the peer in (HB-1641)', () => {
  it('a tool call from a peer the door does not let in has no key read', async () => {
    for (const said of [false, 'unread'] as const) {
      const keys: string[] = [];
      const server = createOpsServer({ mcp: async (token) => { keys.push(token); return undefined; }, allowedHosts: () => undefined, peerOk: saying(said) });
      const { read, headers } = watchedHeaders({ authorization: 'Bearer some-key', 'content-type': 'application/json' });
      const req = Object.assign(new EventEmitter(), { method: 'POST', url: '/mcp', headers, socket: { remoteAddress: '172.17.0.9' }, destroyed: false });
      const answered = new Promise<number>((resolve) => {
        let code = 0;
        server.emit('request', req, { writeHead: (c: number) => { code = c; }, end: () => resolve(code) });
      });
      expect(await answered).toBe(said === 'unread' ? 503 : 403);
      expect(read.filter((h) => h.includes('authorization'))).toEqual([]);
      expect(keys).toEqual([]);
    }
  });

  it('a tunnel from a peer the door does not let in has no key read, and dials nothing', async () => {
    for (const said of [false, 'unread'] as const) {
      const keys: string[] = [];
      const dialled: string[] = [];
      const server = createOpsServer({
        mcp: async () => undefined,
        allowedHosts: (token) => { keys.push(token); return ['api.example.invalid']; },
        peerOk: saying(said),
        dial: (host) => { dialled.push(host); return new net.Socket(); },
      });
      const { read, headers } = watchedHeaders({ 'proxy-authorization': proxyAuth('some-key') });
      const sock = new net.Socket();
      const answer = new Promise<string>((resolve) => { sock.end = ((a: string) => { resolve(a); return sock; }) as never; });
      server.emit('connect', { url: 'api.example.invalid:443', headers }, sock, Buffer.alloc(0));
      expect(await answer).toMatch(said === 'unread' ? /^HTTP\/1\.1 503 / : /^HTTP\/1\.1 403 /);
      expect(read.filter((h) => h.includes('authorization'))).toEqual([]);
      expect(keys).toEqual([]);
      expect(dialled).toEqual([]);
      sock.destroy();
    }
  });

  it('a key revoked while the peer check was out opens no tunnel', async () => {
    let revoked = false;
    let admit!: (ok: boolean) => void;
    const dialled: string[] = [];
    const server = createOpsServer({
      mcp: async () => undefined,
      allowedHosts: () => (revoked ? undefined : ['api.example.invalid']),
      peerOk: () => new Promise<boolean>((r) => { admit = r; }),
      dial: (host) => { dialled.push(host); return new net.Socket(); },
    });
    const sock = new net.Socket();
    const answer = new Promise<string>((resolve) => { sock.end = ((a: string) => { resolve(a); return sock; }) as never; });
    server.emit('connect', { url: 'api.example.invalid:443', headers: { 'proxy-authorization': proxyAuth('some-key') } }, sock, Buffer.alloc(0));
    revoked = true; // the manager's key is withdrawn while the door looks for its doormen
    admit(true);
    expect(await answer).toMatch(/^HTTP\/1\.1 407 /);
    expect(dialled).toEqual([]);
    sock.destroy();
  });
});

describe('a key store that cannot be read refuses one connection and ends nothing (HB-1641 review)', () => {
  const uncaught: unknown[] = [];
  const onUncaught = (err: unknown) => { uncaught.push(err); };
  beforeEach(() => { uncaught.length = 0; process.on('uncaughtException', onUncaught); });
  afterEach(() => { process.off('uncaughtException', onUncaught); });

  it('a doorman key check that throws refuses that connection, and the next one is served', async () => {
    let fails = 1;
    const keyOk = (k: string) => { if (fails-- > 0) throw new Error('database is locked'); return k === 'good-key'; };
    const server = createOpsServer({ mcp: async () => ({ jsonrpc: '2.0', id: 1, result: {} }), allowedHosts: () => undefined, doormanKeyOk: keyOk });
    const raw = withDoormanPreamble(server, keyOk);
    await new Promise<void>((r) => raw.listen(0, '127.0.0.1', () => r()));
    const port = (raw.address() as net.AddressInfo).port;
    try {
      expect(await talk(port, 'HBDM good-key\n')).toBe('');
      expect(await talk(port, 'HBDM good-key\n')).toMatch(/^HTTP\/1\.1 200/);
      expect(uncaught).toEqual([]);
    } finally { await new Promise<void>((r) => raw.close(() => r())); }
  });

  it('a proxy key check that throws refuses that tunnel (try again), and the next one is served', async () => {
    let fails = 1;
    const far = net.createServer((c) => { c.on('error', () => {}); c.end(); });
    await new Promise<void>((r) => far.listen(0, '127.0.0.1', () => r()));
    const farPort = (far.address() as net.AddressInfo).port;
    const server = createOpsServer({
      mcp: async () => undefined,
      allowedHosts: () => { if (fails-- > 0) throw new Error('database is locked'); return ['api.example.invalid']; },
      dial: (_h, _p, ready) => net.connect(farPort, '127.0.0.1', ready),
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as net.AddressInfo).port;
    const connect = () => new Promise<string>((resolve, reject) => {
      const s = net.connect(port, '127.0.0.1', () => { s.write(`CONNECT api.example.invalid:443 HTTP/1.1\r\nProxy-Authorization: ${proxyAuth('some-key')}\r\n\r\n`); });
      s.once('data', (c: Buffer) => { resolve(c.toString('latin1').split('\r\n')[0] ?? ''); s.destroy(); });
      s.on('error', reject);
    });
    try {
      expect(await connect()).toBe('HTTP/1.1 503 Service Unavailable');
      expect(await connect()).toBe('HTTP/1.1 200 Connection Established');
      expect(uncaught).toEqual([]);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
      await new Promise<void>((r) => far.close(() => r()));
    }
  });
});

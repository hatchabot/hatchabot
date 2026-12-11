import { execFileSync } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer, request as httpsRequest, type RequestOptions } from 'node:https';
import { connect as tcpConnect, Socket, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { connect as tlsConnect } from 'node:tls';
import { expect, it, vi } from 'vitest';
import { holdForPublicRecovery } from '../src/api/publicStartup.js';
import { FUNNEL_COMMAND_TIMEOUT_MS } from '../src/ops/tailnet.js';

const port = 38080;
function accepted(remotePort: number) {
  const socket = new Socket();
  Object.defineProperties(socket, {
    localPort: { value: port }, remotePort: { value: remotePort }, localAddress: { value: '::1' }, remoteAddress: { value: '::1' },
  });
  channel('net.server.socket').publish({ socket });
  return socket;
}
function http(server: Server, socket: Socket) {
  const res = { writeHead: vi.fn().mockReturnThis(), end: vi.fn() };
  const req = { socket } as IncomingMessage;
  channel('http.server.request.start').publish({ server, request: req, response: res, socket });
  server.emit('request', req, res as unknown as ServerResponse);
  return res;
}

it('retires connections on both bindings at recovery or the Funnel deadline', async () => {
  vi.useFakeTimers();
  const ordinary = vi.fn(), upgraded = vi.fn();
  const main = createServer(ordinary).on('upgrade', upgraded), secondary = createServer(ordinary);
  vi.spyOn(main, 'address').mockReturnValue({ port, family: 'IPv6', address: '::1' });
  const release = holdForPublicRecovery(main);
  const first = accepted(1), second = accepted(2), idle = accepted(3);
  try {
    const a = http(main, first), b = http(secondary, second);
    const end = vi.spyOn(second, 'end').mockReturnValue(second);
    main.emit('upgrade', { socket: second }, second, Buffer.alloc(0));
    expect(ordinary).not.toHaveBeenCalled();
    expect(upgraded).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(FUNNEL_COMMAND_TIMEOUT_MS);
    for (const r of [a, b]) {
      expect(r.writeHead).toHaveBeenCalledWith(503, expect.objectContaining({ connection: 'close' }));
      expect(r.end).toHaveBeenCalledWith('starting');
    }
    expect(end).toHaveBeenCalledWith(expect.stringMatching(/^HTTP\/1.1 503[\s\S]*starting$/));
    release();
    const late = http(secondary, idle);
    await Promise.resolve();
    expect(late.end).toHaveBeenCalledWith('starting');
    expect(ordinary).not.toHaveBeenCalled();
    http(secondary, accepted(4));
    expect(ordinary).toHaveBeenCalledOnce();
  } finally {
    release();
    for (const socket of [first, second, idle]) socket.emit('close');
    vi.useRealTimers();
  }
});

it('retires a paused request and upgrade even when recovery finishes before the deadline', async () => {
  const ordinary = vi.fn(), upgraded = vi.fn(), main = createServer(ordinary).on('upgrade', upgraded);
  const release = holdForPublicRecovery(main);
  const socket = new Socket(), end = vi.spyOn(socket, 'end').mockReturnValue(socket);
  const response = http(main, socket);
  main.emit('upgrade', { socket }, socket, Buffer.alloc(0));
  release();
  await Promise.resolve();
  expect(response.end).toHaveBeenCalledWith('starting');
  expect(end).toHaveBeenCalledWith(expect.stringContaining('503 Service Unavailable'));
  expect(ordinary).not.toHaveBeenCalled();
  expect(upgraded).not.toHaveBeenCalled();
  http(main, socket);
  expect(ordinary).toHaveBeenCalledOnce();
});

it('continues recovery when a held upgrade socket errors', async () => {
  const ordinary = vi.fn(), upgraded = vi.fn();
  const main = createServer(ordinary).on('upgrade', upgraded);
  const release = holdForPublicRecovery(main);
  const lost = new Socket(), waiting = new Socket();
  try {
    const response = http(main, waiting);
    main.emit('upgrade', { socket: lost }, lost, Buffer.alloc(0));
    lost.emit('error', new Error('fixture socket reset'));
    expect(lost.destroyed).toBe(true);
    release();
    await Promise.resolve();
    expect(response.end).toHaveBeenCalledWith('starting');
    expect(upgraded).not.toHaveBeenCalled();
    http(main, new Socket());
    expect(ordinary).toHaveBeenCalledOnce();
  } finally {
    lost.destroy();
    release();
  }
});

/** A request over HTTPS, answered with its status and body. */
function ask(options: RequestOptions): Promise<{ status?: number; body: string }> {
  return new Promise((resolve, reject) => {
    // A connection handed over is used as it is: no agent.
    httpsRequest({ path: '/', agent: options.createConnection ? undefined : false, rejectUnauthorized: false, headers: { connection: 'close' }, ...options }, res => {
      text(res).then(body => resolve({ status: res.statusCode, body }), reject);
    }).on('error', reject).end();
  });
}

it('retires a TCP connection accepted before recovery settles whose TLS handshake finishes after (HB-1707)', async () => {
  // A made-up certificate for loopback: HTTPS hands dispatch a TLSSocket, not the TCP socket that was accepted.
  const dir = mkdtempSync(join(tmpdir(), 'hb-public-startup-tls-'));
  const key = join(dir, 'fixture.key'), cert = join(dir, 'fixture.crt');
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-keyout', key, '-out', cert, '-subj', '/CN=hatchabot-test'],
      { stdio: 'ignore', cwd: dir, env: { HOME: dir, PATH: '/usr/bin:/bin' } });
    const ordinary = vi.fn((_req: IncomingMessage, res: ServerResponse) => { res.end('private'); });
    const main = createHttpsServer({ key: readFileSync(key), cert: readFileSync(cert) }, ordinary);
    await new Promise<void>(resolve => main.listen(0, '127.0.0.1', resolve));
    const port = (main.address() as AddressInfo).port;
    const release = holdForPublicRecovery(main);
    const tcp = tcpConnect(port, '127.0.0.1');
    try {
      const [accepted] = await once(main, 'connection') as [Socket];
      expect(accepted.remotePort).toBe(tcp.localPort);
      // Recovery settles (a note was found) before the client has even started its handshake.
      release();
      const tls = tlsConnect({ socket: tcp, rejectUnauthorized: false });
      await once(tls, 'secureConnect');
      expect(await ask({ createConnection: () => tls })).toEqual({ status: 503, body: 'starting' });
      expect(ordinary).not.toHaveBeenCalled();
      // A connection made after recovery reaches the private handler.
      expect(await ask({ host: '127.0.0.1', port })).toEqual({ status: 200, body: 'private' });
      expect(ordinary).toHaveBeenCalledOnce();
    } finally {
      tcp.destroy();
      main.closeAllConnections();
      await new Promise(resolve => main.close(resolve));
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

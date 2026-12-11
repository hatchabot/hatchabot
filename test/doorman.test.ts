import { describe, expect, it } from 'vitest';
import { firstThen, heldPort, onFreePort, TAKEN } from './helpers/ports.js';
import { until } from './helpers/until.js';
import { DOORMAN_CONSOLE_PORT, DOORMAN_DOOR_PORT, doormanRoutes, doormanScript, HOST_ALIAS } from '../src/providers/doorman.js';

/**
 * The doorman is what makes the management agent's jail work the same on every
 * host. Verified against real Docker on 2026-09-19 (see docs/ops-agent-design.md);
 * these lock the parts that decide where it forwards.
 */

describe('what the doorman forwards', () => {
  it('sends the agent to Hatchabot and the console to the agent', () => {
    const routes = doormanRoutes({ opsPort: 8091, agentContainer: 'hatchabot-manager-abc12345' });
    expect(routes).toEqual([
      // Docker's host alias points at this machine on every platform; the door
      // binds whatever address that is (see createOpsListener's open).
      { listen: DOORMAN_DOOR_PORT, host: HOST_ALIAS, port: 8091, signed: true, jailOnly: true },
      { listen: DOORMAN_CONSOLE_PORT, host: 'hatchabot-manager-abc12345', port: 18789 },
    ]);
    // With the shared memory search service in use, its door rides along (2026-09-25).
    expect(doormanRoutes({ opsPort: 8091, agentContainer: 'x', embedPort: 8093 })).toContainEqual({ listen: 8093, host: HOST_ALIAS, port: 8093, jailOnly: true });
  });
});

describe('the forwarder', () => {
  it('is valid JavaScript, bounded, and holds no state', () => {
    const src = doormanScript();
    expect(() => new Function(src)).not.toThrow();
    expect(src).toContain('DOORMAN_ROUTES');
    expect(src).toContain('MAX');          // a runaway agent cannot open unlimited sockets
    expect(src).toContain('HBDM ');        // it announces itself to the door (opsServer.ts)
    expect(doormanRoutes({ opsPort: 8091, agentContainer: 'x' })[0]).toMatchObject({ listen: DOORMAN_DOOR_PORT, signed: true });
    expect(src).not.toMatch(/require\("(child_process|fs)"\)/); // it forwards, nothing else
  });

  it('forwards a connection, the way it does in the container', async () => {
    const net = await import('node:net');
    const { spawn } = await import('node:child_process');
    const far = net.createServer((c) => c.end('FAR-END'));
    await new Promise<void>((r) => far.listen(0, '127.0.0.1', () => r()));
    const farPort = (far.address() as { port: number }).port;
    // The real script, run the way the doorman container runs it, on a port outside the kernel's
    // ephemeral range. A port taken before the script opens it ends the script (EADDRINUSE), and
    // another is chosen (HB-0505). It is up when the far end answers through it.
    const ask = (port: number) => new Promise<string>((resolve) => {
      const c = net.connect(port, '127.0.0.1');
      c.on('data', (d) => { resolve(d.toString()); c.destroy(); });
      c.on('error', (e) => resolve(`error ${(e as NodeJS.ErrnoException).code}`));
      setTimeout(() => { resolve('timeout'); c.destroy(); }, 3000);
    });
    const children: Array<import('node:child_process').ChildProcess> = [];
    // The first port it is given is held here, so the choosing again is shown every run.
    const held = await heldPort('0.0.0.0');
    try {
      const { port, opened: got } = await onFreePort(async (listen) => {
        const child = spawn(process.execPath, ['-e', doormanScript()], {
          env: { ...process.env, DOORMAN_ROUTES: JSON.stringify([{ listen, host: '127.0.0.1', port: farPort }]), DOORMAN_MAX: '4' },
          stdio: ['ignore', 'ignore', 'pipe'],
        });
        children.push(child);
        let err = ''; let ended = false;
        child.stderr!.on('data', (d) => { err += d; });
        child.once('exit', () => { ended = true; });
        // Not up yet (refused), or someone else's listener until the script ends: asked again.
        return until(`the door on ${listen} to answer from the far end, or its script to end`, async () => {
          if (ended) return /EADDRINUSE/.test(err) ? TAKEN : `ended: ${err}`;
          const answer = await ask(listen);
          return answer === 'FAR-END' && answer;
        }, { ms: 10_000, every: 50 });
      }, { choose: firstThen(held.port) });
      expect(got).toBe('FAR-END');
      expect(port).not.toBe(held.port);
      expect(children).toHaveLength(2);
    } finally {
      for (const c of children) c.kill();
      far.close();
      await held.release();
    }
  }, 15_000);
});

describe('who may use the door', () => {
  it('turns away a peer that is not a doorman, before the key is looked at', async () => {
    const { createOpsServer } = await import('../src/ops/opsServer.js');
    const net = await import('node:net');
    const asked: string[] = [];
    let tokenSeen = false;
    const server = createOpsServer({
      mcp: async () => { tokenSeen = true; return { jsonrpc: '2.0', id: 1, result: {} }; },
      allowedHosts: () => ['api.example.com'],
      peerOk: async (ip) => { asked.push(ip); return false; },
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as { port: number }).port;
    try {
      const http = await import('node:http');
      const status = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          { host: '127.0.0.1', port, path: '/mcp', method: 'POST', headers: { authorization: 'Bearer key-123' } },
          (res) => { res.resume(); resolve(res.statusCode ?? 0); },
        );
        req.on('error', reject);
        req.end('{"jsonrpc":"2.0","id":1,"method":"tools/list"}');
      });
      expect(status).toBe(403);
      expect(tokenSeen).toBe(false);       // refused before any key check
      expect(asked).toEqual(['127.0.0.1']);
      // The proxy leg refuses the same peer.
      const proxied = await new Promise<string>((resolve) => {
        const sock = net.connect(port, '127.0.0.1', () => {
          sock.write(`CONNECT api.example.com:443 HTTP/1.1\r\nProxy-Authorization: Basic ${Buffer.from('ops:k').toString('base64')}\r\n\r\n`);
        });
        sock.once('data', (b: Buffer) => { resolve(b.toString()); sock.destroy(); });
        sock.once('error', () => resolve('error'));
        setTimeout(() => resolve('timeout'), 2000);
      });
      expect(proxied).toMatch(/403/);
    } finally {
      server.close();
    }
  }, 15_000);

  it('lets a doorman through', async () => {
    const { createOpsServer } = await import('../src/ops/opsServer.js');
    const http = await import('node:http');
    const server = createOpsServer({
      mcp: async () => ({ jsonrpc: '2.0', id: 1, result: { ok: true } }),
      allowedHosts: () => [],
      peerOk: async () => true,
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as { port: number }).port;
    try {
      const body = await new Promise<string>((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, path: '/mcp', method: 'POST' }, (res) => {
          let b = ''; res.on('data', (d) => { b += d; }); res.on('end', () => resolve(b));
        });
        req.on('error', reject);
        req.end('{"jsonrpc":"2.0","id":1,"method":"tools/list"}');
      });
      expect(JSON.parse(body).result).toEqual({ ok: true });
    } finally {
      server.close();
    }
  }, 15_000);
});

import { describe, expect, it, onTestFinished } from 'vitest';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { bandPorts, firstThenFrom, GATEWAYS_FROM, heldPort, listenOnFreePort, onFreePort, TAKEN } from './helpers/ports.js';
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
    // Every port of this scenario, the far end's and each one chosen again included, from a band of its
    // own below the agents' gateways, which no other test draws from: another test's listener never
    // takes a port it chooses again, and answers in its place (HB-0530).
    const BAND: [number, number] = [17_300, 17_799];
    const choose = bandPorts(...BAND);
    // The far end says a word of this run's own: another run of this test, whose door won a port
    // this one chose again, answers with another, never taken for this run's (HB-0530).
    const marker = `FAR-END ${randomUUID()}`;
    const far = net.createServer((c) => { c.on('error', () => {}); c.end(marker); });
    onTestFinished(() => new Promise<void>((r) => far.close(() => r())));
    const farPort = await listenOnFreePort(far, { choose });
    // The real script, run the way the doorman container runs it, on a port outside the kernel's
    // ephemeral range. A port taken before the script opens it ends the script (EADDRINUSE), and
    // another is chosen (HB-0505). It is up when the far end answers through it. A port someone else
    // holds (it accepts and says nothing, or says another run's word) is asked again until that
    // port's script has ended.
    const ask = (port: number, child: ChildProcess) => new Promise<string>((resolve) => {
      const c = net.connect(port, '127.0.0.1');
      const end = (said: string) => { clearTimeout(timer); child.off('close', gone); c.destroy(); resolve(said); };
      const gone = () => end('ended');
      const timer = setTimeout(() => end('timeout'), 3000);
      child.once('close', gone);
      c.on('data', (d) => end(d.toString()));
      c.on('error', (e) => end(`error ${(e as NodeJS.ErrnoException).code}`));
    });
    const children: ChildProcess[] = [];
    onTestFinished(() => { for (const c of children) c.kill(); });
    // The ports each script ended on, taken before it could open them.
    const takenOn: number[] = [];
    // The first two ports it is given are held here, so the choosing again is shown every run,
    // a second port taken too included (HB-0530). The second answers as another run's door
    // would, through to its own far end. Each is let go of however the test ends, the first
    // even when the second cannot be had.
    const held = await heldPort('0.0.0.0', { choose });
    onTestFinished(held.release);
    const second = await heldPort('0.0.0.0', { choose, says: `FAR-END ${randomUUID()}` });
    onTestFinished(second.release);
    const { port, opened: got } = await onFreePort(async (listen) => {
      const child = spawn(process.execPath, ['-e', doormanScript()], {
        env: { ...process.env, DOORMAN_ROUTES: JSON.stringify([{ listen, host: '127.0.0.1', port: farPort }]), DOORMAN_MAX: '4' },
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      children.push(child);
      let err = ''; let ended = false;
      child.stderr!.on('data', (d) => { err += d; });
      // Its stderr read to the end: an EADDRINUSE said just before it exited is in `err`.
      child.once('close', () => { ended = true; });
      // Not up yet (refused), or someone else's listener until the script ends: asked again.
      return until(`the door on ${listen} to answer from the far end, or its script to end`, async () => {
        if (ended) return /EADDRINUSE/.test(err) ? (takenOn.push(listen), TAKEN) : `ended: ${err}`;
        const answer = await ask(listen, child);
        return answer === marker && answer;
      }, { ms: 10_000, every: 50 });
    }, { choose: firstThenFrom(choose, held.port, second.port) });
    // Through to this run's far end: its own word.
    expect(got).toBe(marker);
    expect([held.port, second.port]).not.toContain(port);
    expect(takenOn.slice(0, 2)).toEqual([held.port, second.port]);
    // Every port it used in its band, below the agents' gateways.
    for (const p of [farPort, held.port, second.port, port, ...takenOn]) expect(p >= BAND[0] && p <= BAND[1] && p < GATEWAYS_FROM, `port ${p}`).toBe(true);
    // One script listens, the one that answered; every other ended on a port it found taken,
    // however many ports were (another run can take one in the same moment: HB-0530).
    const listening = children.filter((c) => c.exitCode === null && c.signalCode === null);
    expect(listening).toHaveLength(1);
    expect(children.length - listening.length).toBe(takenOn.length);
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

import { onCommand } from './helpers/modelCommands.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { createServer, request, type IncomingHttpHeaders, type Server } from 'node:http';
import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { markBusy } from '../src/orchestrator/coordination/busy.js';
import { encodeFrame, FrameReader } from '../src/api/console/consoleProxy.js';
import { testWorld } from './helpers/testWorld.js';
import { eventLabel } from '../src/orchestrator/health/eventLabels.js';
import { WS_SAMPLE_KEY } from './support/fixtures.js';
import { imageFixture, installImageFixture } from './helpers/controlUiImage.js';
import { routesWorld } from './helpers/routesWorld.js';
import { until } from './helpers/until.js';

/**
 * The Control UI is reverse-proxied so the agent's gateway port can stay bound
 * to the host's loopback. These cover the two things that matter: an upgrade is
 * only forwarded for an authenticated OWNER, and when it is, bytes actually
 * flow both ways (a handshake that 101s but never pipes is still a dead UI).
 */

const OWNER = 'user-owner';
let toClose: Array<FastifyInstance | Server> = [];
afterEach(() => {
  // Fire-and-forget: a proxied upgrade leaves sockets open on BOTH servers, so
  // awaiting close() hangs (the hook timed out at 10s). Destroy connections and
  // close without waiting — nothing after this depends on the port being free.
  for (const s of toClose) {
    const raw: any = (s as any).server ?? s;
    try { raw.closeAllConnections?.(); raw.close?.(() => {}); raw.unref?.(); } catch { /* already gone */ }
  }
  toClose = [];
});

const CONTROL_UI_2026_9 = `<!doctype html>
<html data-openclaw-control-ui-base-path="" data-openclaw-terminal-enabled="true" data-openclaw-control-ui-build-id="2026.9.6-release" lang="en">
  <head>
    <link rel="icon" type="image/svg+xml" href="/favicon.svg?v=2026.9.6-release" />
    <link rel="manifest" href="/manifest.webmanifest?v=2026.9.6-release" crossorigin="use-credentials" />
    <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter" />
    <link rel="preconnect" href="//fonts.gstatic.com" />
    <script data-cfasync="false" type="module" crossorigin src="/assets/index-DsEuFQRE.js"></script>
    <link rel="modulepreload" crossorigin href="/assets/gateway-runtime-hTh6B_FS.js">
    <script>var inline = "untouched";</script>
  </head>
  <body><openclaw-app></openclaw-app></body>
</html>`;

/** A stand-in for the agent's OpenClaw gateway: upgrades, then echoes. */
/** What the fake gateway last received, for the header tests. */
let lastGatewayHeaders: Record<string, string | string[] | undefined> = {};
async function fakeGateway(): Promise<{ port: number; server: Server }> {
  const server = createServer((req, res) => {
    if (req.url === '/control-ui-config.json') {
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"terminalEnabled":false}');
      return;
    }
    lastGatewayHeaders = req.headers;
    if (req.method === 'POST' && req.url === '/api/chat/media/outgoing') {
      res.setHeader('content-type', 'application/octet-stream');
      req.pipe(res);
      return;
    }
    // What OpenClaw actually sends: framing forbidden outright.
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; script-src 'self'");
    if (/\.js$/.test(req.url ?? '')) { res.setHeader('Content-Type', 'text/javascript'); res.end('const href="/assets/x";'); return; }
    // 2026.9's document: an empty base path and root-absolute asset links.
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(CONTROL_UI_2026_9);
  });
  server.on('upgrade', (req, socket) => {
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write([
      'HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade',
      'Sec-WebSocket-Accept: ' + accept, 'Sec-WebSocket-Protocol: fixture',
      ...(req.url === '/?unoffered' ? ['Sec-WebSocket-Extensions: permessage-deflate'] : []), 'Set-Cookie: fixture=ignored', '', '',
    ].join('\r\n'));
    const reader = new FrameReader(1024);
    socket.on('data', chunk => {
      for (const frame of reader.push(chunk)) {
        if (frame.masked && frame.opcode === 1) socket.write(encodeFrame(1, Buffer.concat([Buffer.from('echo:'), frame.payload]), false));
      }
    });
  });
  await new Promise<void>((r, reject) => server.once('error', reject).listen(0, '127.0.0.1', r));
  toClose.push(server);
  return { port: (server.address() as any).port, server };
}

async function world(principal: unknown) {
  const { port } = await fakeGateway();
  lastGatewayHeaders = {};
  const { db, store, provider, f: app, register } = testWorld();
  const image = await installImageFixture(provider, {
    'index.html': CONTROL_UI_2026_9, 'assets/index-DsEuFQRE.js': '/* image bundle */',
    'assets/sw-refresh.runtime-x.js': '/* image worker helper */',
  });
  store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
  store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' });
  store.insertAgent({ id: 'a1', ownerId: OWNER, name: 'A', slug: 'a', state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1', runtimeRef: 'mock://a1', persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now' });
  // ensureGatewayAccess allocates its own port; this test needs the fake
  // gateway's, so set the columns directly.
  db.prepare('UPDATE agents SET gateway_port = ?, gateway_token = ? WHERE id = ?').run(port, 'gw-token', 'a1');
  // Stand in for auth.ts's resolver — the ONLY thing the upgrade path trusts.
  const principalFromCookieHeader = () => principal as any;
  await register({ sessions: { principalFromCookieHeader }, consoleImageCacheRoot: image.cache, channel: { pool: { availableCount: () => 0 }, release: async () => {} } as never });
  await app.listen({ port: 0, host: '127.0.0.1' });
  toClose.push(app);
  return { app, provider, image, port: (app.server.address() as any).port, assets: '/v1/agents/a1/console-ui/assets/__hatchabot_image__/' + image.imageId.slice(7) };
}

/** Inspect the raw handshake and exchange a masked client frame and a server frame. */
function upgrade(port: number, path: string, handshakeOnly = false): Promise<{ status: string; echoed?: string; headers?: IncomingHttpHeaders }> {
  return new Promise(resolve => {
    const req = request({ host: '127.0.0.1', port, path, headers: {
      connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13',
      'sec-websocket-key': WS_SAMPLE_KEY, 'sec-websocket-protocol': 'fixture',
    } });
    req.on('error', () => resolve({ status: 'DESTROYED' }));
    req.on('response', res => { res.resume(); resolve({ status: String(res.statusCode) }); });
    req.on('upgrade', (res, socket, head) => {
      if (handshakeOnly) {
        resolve({ status: String(res.statusCode), headers: res.headers });
        socket.destroy();
        return;
      }
      const reader = new FrameReader(1024);
      const read = (bytes: Buffer) => {
        for (const frame of reader.push(bytes)) {
          if (!frame.masked && frame.opcode === 1) {
            resolve({ status: String(res.statusCode), headers: res.headers, echoed: frame.payload.toString() });
            socket.destroy();
          }
        }
      };
      socket.on('data', read);
      socket.once('close', () => resolve({ status: 'DESTROYED' }));
      socket.setTimeout(3000, () => socket.destroy());
      read(head);
      socket.write(encodeFrame(1, Buffer.from('ping'), true));
    });
    req.setTimeout(3000, () => req.destroy());
    req.end();
  });
}

describe('Control UI websocket proxy', () => {
  it('forwards an owner\'s upgrade and pipes bytes both ways', async () => {
    const { port } = await world({ ownerId: OWNER, via: 'identity' });
    const res = await upgrade(port, '/v1/agents/a1/console-ui/');
    expect(res.status).toContain('101');
    expect(res.headers?.upgrade).toBe('websocket');
    expect(res.headers?.['sec-websocket-protocol']).toBe('fixture');
    expect(res.headers?.['sec-websocket-accept']).toBe(createHash('sha1').update(WS_SAMPLE_KEY + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64'));
    expect(res.headers?.['set-cookie']).toBeUndefined();
    expect(res.echoed).toBe('echo:ping'); // a handshake that never pipes is a dead UI
  });

  it('rejects an unoffered extension before sending the browser a 101', async () => {
    const { port } = await world({ ownerId: OWNER, via: 'identity' });
    expect(await upgrade(port, '/v1/agents/a1/console-ui/?unoffered', true)).toEqual({ status: 'DESTROYED' });
  });

  it('the 2026.9 form of the address (base path, no trailing slash) is the same socket', async () => {
    // The 2026.9 app dials `ws://host` + its base path, which the proxy hands
    // it without a trailing slash: /v1/agents/<id>/console-ui.
    const { port } = await world({ ownerId: OWNER, via: 'identity' });
    const res = await upgrade(port, '/v1/agents/a1/console-ui');
    expect(res.status).toContain('101');
    expect(res.echoed).toBe('echo:ping');
  });

  it('closes an upgrade to any other path at once, rather than leaving it open (HB-0056)', async () => {
    const { port } = await world({ ownerId: OWNER, via: 'identity' });
    expect((await upgrade(port, '/v1/not-a-console')).status).toBe('DESTROYED');
  });

  it('destroys an upgrade with no session rather than forwarding it', async () => {
    // This is the hole that kept the websocket out of 0.63.0: a hand-rolled
    // principal would fall back to LOCAL_OWNER and forward anonymously.
    const { port } = await world(undefined);
    expect((await upgrade(port, '/v1/agents/a1/console-ui/')).status).toMatch(/DESTROYED|TIMEOUT/);
  });

  it('destroys an upgrade for an agent the caller does not own', async () => {
    const { port } = await world({ ownerId: 'someone-else', via: 'identity' });
    expect((await upgrade(port, '/v1/agents/a1/console-ui/')).status).toMatch(/DESTROYED|TIMEOUT/);
  });
});


describe('the console can be embedded by Hatchabot, and only by Hatchabot', () => {
  // OpenClaw forbids framing (X-Frame-Options: DENY, frame-ancestors 'none'),
  // which forced the console into a separate tab. Served through the proxy it
  // is same-origin, so it may be framed by this app — and by no other site.
  it('sets its own console policy and permits same-origin framing', async () => {
    const { port } = await world({ ownerId: OWNER, via: 'identity' });
    const prev = process.env.HATCHABOT_ALLOW_OWNER_HEADER;
    process.env.HATCHABOT_ALLOW_OWNER_HEADER = '1';
    const res = await fetch(`http://127.0.0.1:${port}/v1/agents/a1/console-ui/index.html`, { headers: { 'x-hatchabot-owner': OWNER } })
      .finally(() => { if (prev === undefined) delete process.env.HATCHABOT_ALLOW_OWNER_HEADER; else process.env.HATCHABOT_ALLOW_OWNER_HEADER = prev; });
    expect(res.status).toBe(200);
    expect(res.headers.get('x-frame-options')).toBe('SAMEORIGIN');
    const csp = res.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("frame-ancestors 'self'");
    expect(csp).not.toContain("frame-ancestors 'none'");
    expect(csp).toContain("script-src 'self'");
  });
});

describe('the 2026.9 Control UI page works from under the proxy prefix', () => {
  // OpenClaw 2026.9 writes root-absolute asset links and an empty base path
  // into its page. Reached through /v1/agents/<id>/console-ui/ those pointed at
  // Hatchabot's own root, the bundle never loaded, and the page reported
  // "Control UI did not start" (one agent, 2026-09-24).
  const owner = { 'x-hatchabot-owner': OWNER };
  const withOwnerHeader = async <T,>(fn: () => Promise<T>): Promise<T> => {
    const prev = process.env.HATCHABOT_ALLOW_OWNER_HEADER;
    process.env.HATCHABOT_ALLOW_OWNER_HEADER = '1';
    try { return await fn(); } finally { if (prev === undefined) delete process.env.HATCHABOT_ALLOW_OWNER_HEADER; else process.env.HATCHABOT_ALLOW_OWNER_HEADER = prev; }
  };
  it('moves the document onto the prefix: base path, asset links, nothing else', async () => {
    const { port, assets } = await world({ ownerId: OWNER, via: 'identity' });
    const res = await withOwnerHeader(() => fetch(`http://127.0.0.1:${port}/v1/agents/a1/console-ui/chat?session=agent:a:main`, { headers: { ...owner, 'accept-encoding': 'gzip, br' } }));
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('data-openclaw-control-ui-base-path="/v1/agents/a1/console-ui"');
    expect(html).toContain(`src="${assets}/assets/index-DsEuFQRE.js"`);
    expect(html).toContain(`href="${assets}/assets/gateway-runtime-hTh6B_FS.js"`);
    expect(html).toContain(`href="${assets}/favicon.svg?v=2026.9.6-release"`);
    expect(html).toContain(`href="/v1/agents/a1/console-ui/manifest.webmanifest?image=${assets.split('/').pop()}"`);
    // Off-origin and protocol-relative links are not ours to move.
    expect(html).toContain('href="https://fonts.googleapis.com/css2?family=Inter"');
    expect(html).toContain('href="//fonts.gstatic.com"');
    // Hatchabot hashes the trusted inline script as delivered.
    expect(html).toContain('<script>var inline = "untouched";</script>');
    expect(lastGatewayHeaders).toEqual({});
  });
  it('serves the image asset when the browser asks for compression', async () => {
    const { port } = await world({ ownerId: OWNER, via: 'identity' });
    const res = await withOwnerHeader(() => fetch(`http://127.0.0.1:${port}/v1/agents/a1/console-ui/assets/index-DsEuFQRE.js`, { headers: { ...owner, 'accept-encoding': 'gzip, br' } }));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('/* image bundle */');
    expect(lastGatewayHeaders).toEqual({});
  });
  it('keeps a copy of the console for the image the agent runs on, not for each it ever ran on', async () => {
    const { port, provider, image } = await world({ ownerId: OWNER, via: 'identity' });
    const open = async () => (await withOwnerHeader(() => fetch(`http://127.0.0.1:${port}/v1/agents/a1/console-ui/assets/index-DsEuFQRE.js`, { headers: owner }))).status;
    // Each upgrade: the agent rebuilt on a new image that takes the name over, the last one no longer on the machine.
    const runs = async (on: typeof image) => {
      vi.spyOn(provider, 'info').mockResolvedValue({ imageId: on.imageId, openclawVersion: 'mock' });
      Object.assign(provider.images!, { copyControlUi: on.copyControlUi });
      provider.tags = [{ tag: 'hatchabot-runtime:latest', imageId: on.imageId.slice(7, 19) }];
      provider.imageContainers = [{ name: 'hatchabot-a', imageId: on.imageId.slice(7, 19), state: 'running' }];
      expect(await open()).toBe(200);
      await until('one copy to be left, of the image the agent runs on', async () => (await readdir(image.cache)).join() === on.imageId.slice(7));
    };
    await runs(image);
    for (const version of ['the next', 'the one after']) {
      await runs(await imageFixture({ 'index.html': CONTROL_UI_2026_9, 'assets/index-DsEuFQRE.js': `/* ${version} */` }));
    }
  });
});

describe('what the gateway is told about the caller', () => {
  it('proxy-shaped headers from the browser\'s own hop are not forwarded (2026.9 refuses them)', async () => {
    const { port } = await world({ ownerId: OWNER, via: 'identity' });
    const prev = process.env.HATCHABOT_ALLOW_OWNER_HEADER;
    process.env.HATCHABOT_ALLOW_OWNER_HEADER = '1';
    const res = await fetch(`http://127.0.0.1:${port}/v1/agents/a1/console-ui/api/users/self/avatar`, { headers: {
      'x-hatchabot-owner': OWNER, 'x-forwarded-for': '203.0.113.9', 'x-forwarded-proto': 'https', 'forwarded': 'for=203.0.113.9', 'x-real-ip': '203.0.113.9', 'via': '1.1 tailscale', 'tailscale-user-login': 'someone@example.com', 'tailscale-funnel-request': '?1', 'x-custom': 'kept',
    } }).finally(() => { if (prev === undefined) delete process.env.HATCHABOT_ALLOW_OWNER_HEADER; else process.env.HATCHABOT_ALLOW_OWNER_HEADER = prev; });
    expect(res.status).toBe(200);
    for (const k of ['x-forwarded-for', 'x-forwarded-proto', 'forwarded', 'x-real-ip', 'via', 'tailscale-user-login', 'tailscale-funnel-request']) expect(lastGatewayHeaders[k]).toBeUndefined();
    expect(lastGatewayHeaders['x-custom']).toBe('kept');
  });

  it('a parsed JSON body is forwarded with ITS length, not the browser\'s declared one (30th audit)', async () => {
    const { port } = await world({ ownerId: OWNER, via: 'identity' });
    const prev = process.env.HATCHABOT_ALLOW_OWNER_HEADER;
    process.env.HATCHABOT_ALLOW_OWNER_HEADER = '1';
    // Ten bytes on the wire from the client; seven once re-serialised.
    const res = await fetch(`http://127.0.0.1:${port}/v1/agents/a1/console-ui/api`, { method: 'POST', headers: { 'x-hatchabot-owner': OWNER, 'content-type': 'application/json' }, body: '{"a": 1  }' })
      .finally(() => { if (prev === undefined) delete process.env.HATCHABOT_ALLOW_OWNER_HEADER; else process.env.HATCHABOT_ALLOW_OWNER_HEADER = prev; });
    expect(res.status).toBe(200);
    expect(lastGatewayHeaders['content-length']).toBe('7');
  });
});

describe('approving the console for a new browser', () => {
  // OpenClaw's instruction — "run openclaw devices approve <id> on the Gateway
  // host" — means a shell inside the agent's container. Hatchabot approves on
  // the owner's behalf instead, and only a request made in the last minutes.
  const setup = async () => {
    const { store, provider, secrets, f: app, register } = testWorld();
    store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
    store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' });
    const { runtimeRef } = await provider.provision({ agentId: 'a1', slug: 'a', workspace: { files: {}, configPatch: { agentId: 'a', authMode: 'api-key' } as never }, env: {} } as never);
    await provider.start(runtimeRef);
    store.insertAgent({ id: 'a1', ownerId: OWNER, name: 'A', slug: 'a', state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1', runtimeRef, persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now' });
    const now = Date.now();
    provider.execResponses.set('devices list --json', {
      code: 0, stderr: '',
      stdout: JSON.stringify({
        pending: [
          { requestId: 'fresh-0000-1111', ts: now - 30_000 },     // the one this person just caused
          { requestId: 'stale-2222-3333', ts: now - 3_600_000 },  // sitting there an hour: not ours
        ],
        paired: [],
      }),
    });
    provider.execResponses.set('devices approve', { code: 0, stdout: '', stderr: '' });
    await register({ channel: { pool: { availableCount: () => 0 }, release: async () => {} } as never });
    return { app, provider, store, secrets };
  };

  it('approves only a recent request, for the owner', async () => {
    const prev = process.env.HATCHABOT_ALLOW_OWNER_HEADER;
    process.env.HATCHABOT_ALLOW_OWNER_HEADER = '1';
    try {
      const { app, provider } = await setup();
      const pending = await app.inject({ method: 'GET', url: '/v1/agents/a1/console/pending', headers: { 'x-hatchabot-owner': OWNER } });
      expect(pending.json().pending).toBe(1); // the stale one is not offered

      const res = await app.inject({ method: 'POST', url: '/v1/agents/a1/console/approve', headers: { 'x-hatchabot-owner': OWNER } });
      expect(res.statusCode).toBe(200);
      expect(res.json().approved).toBe(1);
      const approvals = provider.execLog.filter((a) => a[0] === 'devices' && a[1] === 'approve');
      expect(approvals).toEqual([['devices', 'approve', 'fresh-0000-1111']]);

      // Someone who doesn't own the agent can't approve a browser into it.
      const stranger = await app.inject({ method: 'POST', url: '/v1/agents/a1/console/approve', headers: { 'x-hatchabot-owner': 'user-stranger' } });
      expect(stranger.statusCode).toBe(404);
    } finally {
      if (prev === undefined) delete process.env.HATCHABOT_ALLOW_OWNER_HEADER; else process.env.HATCHABOT_ALLOW_OWNER_HEADER = prev;
    }
  });

  it('no pending store at all (2026.9 keeps them in its database) means ask the CLI, not "nothing pending"', async () => {
    // One agent, 2026-09-24: the file the fast path read is gone on
    // 2026.9; taking that for "nobody waiting" left the browser on "Approve
    // this browser" for good.
    const prev = process.env.HATCHABOT_ALLOW_OWNER_HEADER;
    process.env.HATCHABOT_ALLOW_OWNER_HEADER = '1';
    try {
      const { app, provider } = await setup();
      provider.execResponses.set('sh', { code: 0, stdout: '__hb_pairing_unknown__\n', stderr: '' });
      const pending = await app.inject({ method: 'GET', url: '/v1/agents/a1/console/pending', headers: { 'x-hatchabot-owner': OWNER } });
      expect(pending.json().pending).toBe(1); // from `devices list --json`
      expect(provider.execLog.some((a) => a[0] === 'devices' && a[1] === 'list')).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.HATCHABOT_ALLOW_OWNER_HEADER; else process.env.HATCHABOT_ALLOW_OWNER_HEADER = prev;
    }
  });

  it('a pending read that could read neither the store nor the CLI says so, never "nothing waiting" (HB-1134 review)', async () => {
    // The page takes a definite 0 just after an approval for "another approval took it": a read that
    // failed (a runner or runtime failing, HB-1134's own case) gave the same 0, and the reason was lost.
    const prev = process.env.HATCHABOT_ALLOW_OWNER_HEADER;
    process.env.HATCHABOT_ALLOW_OWNER_HEADER = '1';
    try {
      const { app, provider } = await setup();
      const H = { 'x-hatchabot-owner': OWNER };
      provider.execResponses.set('sh', { code: 124, stdout: '', stderr: 'timed out' });
      for (const cli of [{ code: 124, stdout: '', stderr: 'timed out' }, { code: 0, stdout: 'not json', stderr: '' }, { code: 0, stdout: 'null', stderr: '' }]) {
        provider.execResponses.set('devices list --json', cli);
        const pending = await app.inject({ method: 'GET', url: '/v1/agents/a1/console/pending', headers: H });
        expect(pending.statusCode, `${cli.stdout}: ${pending.body}`).toBe(502);
        expect(pending.json().error).toMatch(/could not read which browsers are waiting/i);
        const approve = await app.inject({ method: 'POST', url: '/v1/agents/a1/console/approve', headers: H });
        expect(approve.statusCode, approve.body).toBe(502);
        expect(approve.json().error).toBe(pending.json().error);
      }
      expect(provider.execLog.some((a) => a[0] === 'devices' && a[1] === 'approve')).toBe(false);
      // The CLI's own empty list is a definite nothing waiting.
      provider.execResponses.set('devices list --json', { code: 0, stdout: JSON.stringify({ pending: [], paired: [] }), stderr: '' });
      expect((await app.inject({ method: 'GET', url: '/v1/agents/a1/console/pending', headers: H })).json()).toEqual({ pending: 0 });
      expect((await app.inject({ method: 'POST', url: '/v1/agents/a1/console/approve', headers: H })).statusCode).toBe(409);
    } finally {
      if (prev === undefined) delete process.env.HATCHABOT_ALLOW_OWNER_HEADER; else process.env.HATCHABOT_ALLOW_OWNER_HEADER = prev;
    }
  });

  it('rows the shell read from the store are used as they are (no CLI)', async () => {
    const prev = process.env.HATCHABOT_ALLOW_OWNER_HEADER;
    process.env.HATCHABOT_ALLOW_OWNER_HEADER = '1';
    try {
      const { app, provider } = await setup();
      provider.execResponses.set('sh', { code: 0, stdout: JSON.stringify([{ requestId: 'db-0000-1111', ts: Date.now() - 1000 }]), stderr: '' });
      const pending = await app.inject({ method: 'GET', url: '/v1/agents/a1/console/pending', headers: { 'x-hatchabot-owner': OWNER } });
      expect(pending.json().pending).toBe(1);
      expect(provider.execLog.some((a) => a[0] === 'devices' && a[1] === 'list')).toBe(false);
      const res = await app.inject({ method: 'POST', url: '/v1/agents/a1/console/approve', headers: { 'x-hatchabot-owner': OWNER } });
      expect(res.json().approved).toBe(1);
      expect(provider.execLog.filter((a) => a[0] === 'devices' && a[1] === 'approve')).toEqual([['devices', 'approve', 'db-0000-1111']]);
    } finally {
      if (prev === undefined) delete process.env.HATCHABOT_ALLOW_OWNER_HEADER; else process.env.HATCHABOT_ALLOW_OWNER_HEADER = prev;
    }
  });

  it('a request found that OpenClaw would not approve is a failure, not 200 with nothing approved (HB-1134)', async () => {
    const prev = process.env.HATCHABOT_ALLOW_OWNER_HEADER;
    process.env.HATCHABOT_ALLOW_OWNER_HEADER = '1';
    try {
      const { app, provider, store } = await setup();
      provider.execResponses.set('devices approve', { code: 1, stdout: '', stderr: 'Error: the device store is read-only (made up for the test)' });
      const res = await app.inject({ method: 'POST', url: '/v1/agents/a1/console/approve', headers: { 'x-hatchabot-owner': OWNER } });
      expect(res.statusCode, res.body).toBe(502);
      expect(res.json().error).toMatch(/did not approve this browser.*Try again/);
      expect(res.json().error).not.toMatch(/read-only/); // the container's words go to the timeline only
      expect(store.listEvents(['a1']).find((e) => e.event === 'console.device_approved')?.detail).toMatchObject({ approved: 0, requested: 1, failed: 1, error: 'Error: the device store is read-only (made up for the test)' });
      // One of two approved: approved, with the other counted.
      const now = Date.now();
      provider.execResponses.set('sh', { code: 0, stdout: JSON.stringify([{ requestId: 'first-0000-1111', ts: now - 1000 }, { requestId: 'second-2222-3333', ts: now - 500 }]), stderr: '' });
      const exec = provider.exec.bind(provider);
      provider.exec = async (ref, argv, opts) => argv[1] === 'approve' && argv[2] === 'second-2222-3333' ? { code: 1, stdout: '', stderr: 'failed' } : exec(ref, argv, opts);
      provider.execResponses.set('devices approve', { code: 0, stdout: '', stderr: '' });
      const partly = await app.inject({ method: 'POST', url: '/v1/agents/a1/console/approve', headers: { 'x-hatchabot-owner': OWNER } });
      expect(partly.statusCode, partly.body).toBe(200);
      expect(partly.json()).toEqual({ approved: 1, failed: 1 });
    } finally {
      if (prev === undefined) delete process.env.HATCHABOT_ALLOW_OWNER_HEADER; else process.env.HATCHABOT_ALLOW_OWNER_HEADER = prev;
    }
  });

  it.each(['stdout', 'stderr', 'exception', 'partial stdout', 'partial stderr'])('masks a device approval identity before shortening %s for the log and timeline', async stream => {
    const { app, provider, store, secrets } = await setup();
    const credential = 'first line\ngarden-credential';
    await secrets.put('ai/p1', credential);
    const guest = 'guest-' + 'c'.repeat(24) + '@hatchabot.invalid';
    const owner = 'owner-' + 'a'.repeat(24) + '@hatchabot.invalid';
    const prefix = 'refused '.repeat(19);
    const info = vi.spyOn(app.log, 'info');
    const message = `progress\n${prefix}${credential} ${owner} ${guest}`;
    onCommand(provider, args => {
      if (args[1] !== 'approve') return;
      if (stream === 'exception') throw new Error(message);
      const partial = stream.startsWith('partial');
      return { code: 1, stdout: '', stderr: '', [stream.endsWith('stdout') ? 'stdout' : 'stderr']: partial ? owner.slice(0, -4) : message,
        incomplete: partial };
    });
    const res = await app.inject({ method: 'POST', url: '/v1/agents/a1/console/approve', headers: { 'x-hatchabot-owner': OWNER } });
    expect(res.statusCode).toBe(502);
    const detail = { approved: 0, requested: 1, failed: 1, error: stream.startsWith('partial') ? 'OpenClaw output was incomplete.' : prefix + '<redacted> <redacted> <redacted>' };
    expect(info).toHaveBeenCalledWith(detail, 'console.device_approved');
    expect(store.listEvents(['a1']).find(e => e.event === 'console.device_approved')?.detail).toEqual(detail);
  });

  it('returns unreadable pending for either route when listing devices throws', async () => {
    const { app, provider, store, secrets } = await setup();
    const credential = 'first line\ngarden-credential';
    await secrets.put('ai/p1', credential);
    const identity = 'guest-' + 'd'.repeat(24) + '@hatchabot.invalid';
    onCommand(provider, args => { if (args[1] === 'list') throw new Error('progress\nrefused ' + credential + ' ' + identity); });
    const info = vi.spyOn(app.log, 'info');
    for (const [method, action] of [['GET', 'pending'], ['POST', 'approve']] as const) {
      const result = await app.inject({ method, url: '/v1/agents/a1/console/' + action, headers: { 'x-hatchabot-owner': OWNER } });
      expect(result.statusCode).toBe(502);
      expect(result.json().error).toContain('Could not read which browsers');
    }
    expect(info).toHaveBeenCalledWith({ error: 'refused <redacted> <redacted>' }, 'console.pending_unreadable');
    expect(eventLabel('console.pending_unreadable', { error: 'refused <redacted> <redacted>' })).toContain('waiting for approval: refused <redacted> <redacted>');
    expect(store.listEvents(['a1']).filter(e => e.event === 'console.pending_unreadable').map(e => e.detail))
      .toEqual([{ error: 'refused <redacted> <redacted>' }, { error: 'refused <redacted> <redacted>' }]);
  });

  it("the timeline counts the devices that could not be approved, and gives OpenClaw's error, not the noise it printed after (HB-1134 review)", async () => {
    const prev = process.env.HATCHABOT_ALLOW_OWNER_HEADER;
    process.env.HATCHABOT_ALLOW_OWNER_HEADER = '1';
    try {
      const { app, provider, store } = await setup();
      const now = Date.now();
      provider.execResponses.set('sh', { code: 0, stdout: JSON.stringify([{ requestId: 'first-0000-1111', ts: now - 1000 }, { requestId: 'second-2222-3333', ts: now - 500 }]), stderr: '' });
      // Its reason on stderr; its progress lines on stdout, which came last.
      provider.execResponses.set('devices approve', { code: 1, stdout: 'Looking up the request…\nDone.', stderr: 'Error: the device store is read-only (made up for the test)\n' });
      const res = await app.inject({ method: 'POST', url: '/v1/agents/a1/console/approve', headers: { 'x-hatchabot-owner': OWNER } });
      expect(res.statusCode, res.body).toBe(502);
      const ev = store.listEvents(['a1']).find((e) => e.event === 'console.device_approved')!;
      expect(ev.detail).toMatchObject({ approved: 0, requested: 2, failed: 2, error: 'Error: the device store is read-only (made up for the test)' });
      expect(eventLabel(ev.event, ev.detail)).toBe('2 console devices could not be approved: Error: the device store is read-only (made up for the test)');
      // Nothing on stderr: stdout's last line is all there is.
      provider.execResponses.set('devices approve', { code: 1, stdout: 'Request not found.', stderr: '' });
      await app.inject({ method: 'POST', url: '/v1/agents/a1/console/approve', headers: { 'x-hatchabot-owner': OWNER } });
      expect(store.listEvents(['a1']).filter((e) => e.event === 'console.device_approved').map((e) => e.detail?.error)).toContain('Request not found.');
      expect(eventLabel('console.device_approved', { approved: 0, requested: 1, failed: 1, error: 'refused' })).toBe('a console device could not be approved: refused');
      expect(eventLabel('console.device_approved', { approved: 1, requested: 2, failed: 1, error: 'refused' })).toBe('console device approved; 1 more could not be approved: refused');
      expect(eventLabel('console.device_approved', { approved: 2, requested: 5, failed: 3, error: 'refused' })).toBe('2 console devices approved; 3 more could not be approved: refused');
      expect(eventLabel('console.device_approved', { approved: 1, requested: 1 })).toBe('console device approved');
    } finally {
      if (prev === undefined) delete process.env.HATCHABOT_ALLOW_OWNER_HEADER; else process.env.HATCHABOT_ALLOW_OWNER_HEADER = prev;
    }
  });

  it.each(['owner', 'runtime', 'stopped', 'reservation'])('does not approve devices after %s changed during the pending read', async (kind) => {
    const { app, provider, store } = await setup();
    let reached!: () => void, release!: () => void;
    const atRead = new Promise<void>((r) => { reached = r; });
    const held = new Promise<void>((r) => { release = r; });
    provider.execShell = async () => {
      reached(); await held;
      return { code: 0, stdout: JSON.stringify([{ requestId: 'synthetic-browser', ts: Date.now() }]), stderr: '' };
    };
    const response = app.inject({ method: 'POST', url: '/v1/agents/a1/console/approve', headers: { 'x-hatchabot-owner': OWNER } }).then((r) => r);
    await atRead;
    if (kind === 'owner') (store as unknown as { db: Database.Database }).db.prepare('UPDATE agents SET owner_id = ? WHERE id = ?').run('user-next-owner', 'a1');
    else if (kind === 'runtime') store.setAgentRuntimeRef('a1', 'mock://replacement');
    else if (kind === 'stopped') store.setAgentState('a1', 'STOPPED');
    const free = kind === 'reservation' ? markBusy('a1', 'stop') : undefined;
    try {
      const unread = () => { throw Error('reserved agent queried operations'); };
      const read = vi.spyOn(store, 'activeOperationFor').mockImplementation(unread);
      release();
      const r = await response;
      expect([r.statusCode, r.json()]).toEqual(free
        ? [409, { error: 'The agent is busy. Try again when its operation finishes.' }]
        : [404, { error: 'Not found' }]);
      expect(read).not.toHaveBeenCalled();
      expect(provider.execLog.filter((a) => a[0] === 'devices' && a[1] === 'approve')).toEqual([]);
    } finally { free?.(); await app.close(); }
  });
});

describe("the console's service worker is Hatchabot's stand-in", () => {
  // OpenClaw's worker cached each agent's copy of the console (55 MB a build,
  // three builds kept) under this one site address; fifty agents filled the
  // browser's storage and every console warned "Could not store the previous
  // draft in browser storage" on each keystroke (2026-10-23). The proxy answers
  // sw.js itself with a worker that clears those caches and unregisters.
  const owner = { 'x-hatchabot-owner': OWNER };
  const withOwnerHeader = async <T,>(fn: () => Promise<T>): Promise<T> => {
    const prev = process.env.HATCHABOT_ALLOW_OWNER_HEADER;
    process.env.HATCHABOT_ALLOW_OWNER_HEADER = '1';
    try { return await fn(); } finally { if (prev === undefined) delete process.env.HATCHABOT_ALLOW_OWNER_HEADER; else process.env.HATCHABOT_ALLOW_OWNER_HEADER = prev; }
  };
  it('answers sw.js (any build) with the stand-in, without asking the gateway', async () => {
    const { port } = await world({ ownerId: OWNER, via: 'identity' });
    lastGatewayHeaders = {};
    const res = await withOwnerHeader(() => fetch(`http://127.0.0.1:${port}/v1/agents/a1/console-ui/sw.js?v=2026.9.8-release-fc23bc864e45`, { headers: owner }));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/javascript');
    expect(res.headers.get('cache-control')).toBe('no-store');
    const js = await res.text();
    expect(js).toContain("caches.keys()");
    expect(js).toContain("k.startsWith('openclaw-control-')");
    expect(js).toContain('self.registration.unregister()');
    // Keeps nothing and answers nothing: no fetch handler, no reply to the console's version probe.
    expect(js).not.toMatch(/addEventListener\('(fetch|message)'/);
    expect(lastGatewayHeaders).toEqual({});
  });
  it("loads the worker's helper from the image", async () => {
    const { port } = await world({ ownerId: OWNER, via: 'identity' });
    const res = await withOwnerHeader(() => fetch(`http://127.0.0.1:${port}/v1/agents/a1/console-ui/assets/sw-refresh.runtime-x.js`, { headers: owner }));
    expect(await res.text()).toBe('/* image worker helper */');
  });
  it('is only for the agent\'s own people', async () => {
    const { port } = await world({ ownerId: 'someone-else', via: 'identity' });
    const res = await withOwnerHeader(() => fetch(`http://127.0.0.1:${port}/v1/agents/a1/console-ui/sw.js`, { headers: { 'x-hatchabot-owner': 'someone-else' } }));
    expect(res.status).toBe(404);
  });
});

const H = { 'x-hatchabot-owner': OWNER };

describe('the console proxy takes any body type; other routes keep their 415 (access #1)', () => {
  it('forwards the multipart boundary and upload bytes to the agent gateway', async () => {
    const w = await routesWorld();
    w.agent('con');
    const { port } = await fakeGateway();
    w.store.rawDb().prepare('UPDATE agents SET gateway_port = ?, gateway_token = ? WHERE id = ?').run(port, 'fixture-token', 'con');
    const contentType = 'multipart/form-data; boundary=xyz';
    const payload = Buffer.concat([
      Buffer.from('--xyz\r\nContent-Disposition: form-data; name="f"; filename="sample.bin"\r\nContent-Type: application/octet-stream\r\n\r\n'),
      Buffer.from([0x00, 0xff, 0x80]),
      Buffer.from('\r\n--xyz--\r\n'),
    ]);
    const r = await w.f.inject({ method: 'POST', url: '/v1/agents/con/console-ui/api/chat/media/outgoing', headers: { ...H, 'content-type': contentType }, payload });
    expect(r.statusCode).toBe(200);
    expect(lastGatewayHeaders['content-type']).toBe(contentType);
    expect(r.rawPayload).toEqual(payload);
  });

  it('ordinary routes still reject multipart uploads', async () => {
    const w = await routesWorld();
    const other = await w.f.inject({ method: 'POST', url: '/v1/agents', headers: { ...H, 'content-type': 'multipart/form-data; boundary=xyz' }, payload: '--xyz--\r\n' });
    expect(other.statusCode).toBe(415);
  });
});

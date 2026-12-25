import { constants as zlib, deflateRawSync, gzipSync } from 'node:zlib';
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import Database from 'better-sqlite3';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer, request, type IncomingHttpHeaders, type Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { LOCAL_OWNER } from '../src/domain/localOwner.js';
import { Store } from '../src/store/store.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { FrameReader, GUEST_CONNECT_TIMEOUT_MS, GUEST_IDLE_TO_CLOSE_MS, GUEST_ROOM_EVERY_MS, MAX_GUEST_CONSOLES, encodeFrame } from '../src/api/console/consoleProxy.js';
import { consoleIdentity, guestConsoleSessionKey, OWNER_ROLE } from '../src/openclaw/consoleIdentity.js';
import { ConsoleAccess, consoleAllowUsers, consoleSyncBatch, parseConsoleState } from '../src/orchestrator/console/consoleAccess.js';
import { TALK_PROXY_SCRIPT, TALK_PROXY_SCRIPT_PATH } from '../src/api/console/controlUiRebase.js';
import { CONTROL_UI_MATH_PREFIX, CONTROL_UI_MATH_SCRIPT_PATH, CONTROL_UI_MATH_SOURCE_PATH, KATEX_SCRIPT_PATH, KATEX_STYLES_PATH } from '../src/api/console/controlUiMath.js';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { seededGateway } from './helpers/seededGateway.js';
import { join } from 'node:path';
import { databasePath } from '../src/envCompat.js';
import { installImageFixture } from './helpers/controlUiImage.js';
import { consoleConfigBatch } from './helpers/consoleConfigBatch.js';
import { until } from './helpers/until.js';
import { testWorld } from './helpers/testWorld.js';
import { AppShutdown } from '../src/util/appShutdown.js';

/**
 * The console with identities, end to end through the real routes: who may
 * open an agent's OpenClaw console, as whom the gateway is told they are,
 * what a guest's socket may carry, and that a removal closes it. The gateway
 * here is a stand-in that speaks just enough of OpenClaw's protocol (the
 * behaviour of the real one was proven on a throwaway 2026.9.6 agent).
 */

const OWNER_PROFILE = randomUUID();
const OLD_OWNER_PROFILE = 'gateway-owner';
const OWNER = 'user-owner';
const GUEST = 'user-guest';
const OTHER = 'user-other-guest';
let prevHeader: string | undefined;
beforeAll(() => { prevHeader = process.env.HATCHABOT_ALLOW_OWNER_HEADER; process.env.HATCHABOT_ALLOW_OWNER_HEADER = '1'; });
afterAll(() => { if (prevHeader === undefined) delete process.env.HATCHABOT_ALLOW_OWNER_HEADER; else process.env.HATCHABOT_ALLOW_OWNER_HEADER = prevHeader; });

let toClose: Array<{ close: () => void }> = [];
afterEach(() => { for (const c of toClose) { try { c.close(); } catch { /* gone */ } } toClose = []; });

interface FakeGateway {
  port: number;
  http: IncomingHttpHeaders[];
  /** The path of each HTTP request, as the gateway got it. */
  urls: string[];
  /** Raw SDP handshakes accepted by this particular gateway. */
  offers: Array<{ url: string; method: string; headers: IncomingHttpHeaders; body: Buffer }>;
  holdHttp?: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => boolean;
  upgrades: Array<{ url: string; headers: IncomingHttpHeaders }>;
  /** Upgrades for this identity are held, not answered (a gateway that hangs mid-handshake) until letIn. */
  holdFor?: string;
  refuseUpgrade?: { identity: string; status: number };
  roster?: unknown[];
  refuseBrowserConnect?: boolean;
  held: import('node:net').Socket[];
  /** Answer every upgrade held and still open. */
  letIn: () => void;
  /** Each connection it accepted, by name, with a way to send it a message. */
  conns: Array<{ url?: string; identity?: string; send: (o: unknown) => void; write: (b: Buffer) => void; end: () => void; closed: () => boolean; unsent: () => number }>;
  /** The payload of its answer to a request, when not the echo. */
  answer?: (method: string, params: any) => unknown;
  received: Array<{ identity?: string; method: string; params: any }>;
  /** Scopes the hello grants, by the name Hatchabot sent. */
  scopes: (identity: string | undefined) => string[];
  /** When set, the names admitted (trusted-proxy allowUsers): anyone else's connect is refused, as OpenClaw does. */
  allow?: Set<string>;
  /** Every connect the gateway refused, by name. */
  refusedConnects: string[];
  /** A reload of its auth: every open connection drops (OpenClaw: 4001 "gateway policy changed"). */
  dropAll: () => void;
  /** Connections dropped by reloads, by name. */
  dropped: string[];
}

/** The app's document and its boot settings, as 2026.9 serves them (just the parts the proxy touches). */
const FAKE_DOCUMENT = '<!doctype html><html data-openclaw-control-ui-base-path=""><head><meta charset="UTF-8" /><script>theme()</script><script type="module" src="/assets/app.js"></script></head><body></body></html>';
const FAKE_UI_CONFIG = JSON.stringify({ basePath: '', communityInvite: true, terminalEnabled: true, cliAgentsEnabled: true, embedSandbox: 'trusted' });
const FAKE_SDP_ANSWER = 'v=0\r\ns=fixture-answer\r\nt=0 0\r\n';

/** An OpenClaw gateway stand-in: HTTP answers "ok"; a WebSocket gets a challenge, a hello, and an echo per request. */
async function fakeGateway(): Promise<FakeGateway> {
  const g: FakeGateway = { port: 0, http: [], urls: [], offers: [], upgrades: [], held: [], letIn: () => {}, conns: [], received: [], scopes: () => [], refusedConnects: [], dropAll: () => {}, dropped: [] };
  const holding: Array<() => void> = [];
  g.letIn = () => { for (const go of holding.splice(0)) go(); };
  const server: Server = createServer((req, res) => {
    g.http.push(req.headers);
    g.urls.push(req.url ?? '');
    if (g.holdHttp?.(req, res)) return;
    const path = (req.url ?? '').split('?')[0];
    if (path === '/chat') {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.setHeader('etag', '"doc"');
      if (req.headers['if-none-match'] === '"doc"') { res.statusCode = 304; res.end(); }
      else res.end('<html>Gateway fixture</html>');
      return;
    }
    if (path === '/assets/app.js' || path === '/assets/extra.js') { res.setHeader('content-type', 'text/javascript'); res.end('/* gateway fixture */'); return; }
    if (path === '/control-ui-config.json') {
      if (req.headers['sec-fetch-site'] !== 'same-origin' || !(req.headers['x-hatchabot-user'] || req.headers.authorization)) {
        res.writeHead(403).end(); return;
      }
      res.setHeader('content-type', 'application/json'); res.end(FAKE_UI_CONFIG); return;
    }
    if (path === '/plugins/openai/realtime/calls' && req.method === 'POST') {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        g.offers.push({ url: req.url!, method: req.method!, headers: req.headers, body: Buffer.concat(chunks) });
        res.statusCode = 201;
        res.setHeader('content-type', 'application/sdp');
        res.end(FAKE_SDP_ANSWER);
      });
      return;
    }
    res.setHeader('content-type', 'text/plain'); res.end('ok');
  });
  const sockets = new Set<import('node:net').Socket>();
  const names = new Map<unknown, string>();
  g.dropAll = () => { for (const s of sockets) { if (!s.destroyed) { g.dropped.push(names.get(s) ?? ''); s.destroy(); } } };
  server.on('upgrade', (req, socket) => {
    sockets.add(socket as never);
    names.set(socket, String(req.headers['x-hatchabot-user'] ?? ''));
    socket.on('close', () => sockets.delete(socket as never));
    g.upgrades.push({ url: req.url ?? '', headers: req.headers });
    const identity = req.headers['x-hatchabot-user'] as string | undefined;
    if (g.refuseUpgrade && identity === g.refuseUpgrade.identity && req.url === '/?fixture-refusal') {
      const body = 'gateway diagnostic: ' + identity;
      socket.end(`HTTP/1.1 ${g.refuseUpgrade.status} Refused ${identity}\r\nConnection: close\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
      return;
    }
    if (g.holdFor && identity === g.holdFor) {
      g.held.push(socket as never);
      socket.on('error', () => {});
      socket.on('end', () => socket.destroy()); // the proxy gave up on it
      holding.push(() => { if (!socket.destroyed) answerUpgrade(req, socket, identity); });
      return;
    }
    answerUpgrade(req, socket, identity);
  });
  const answerUpgrade = (req: import('node:http').IncomingMessage, socket: import('node:stream').Duplex, identity: string | undefined) => {
    const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    const compress = req.url === '/?owner-compressed' && req.headers['sec-websocket-extensions']?.includes('permessage-deflate');
    const extension = (compress || req.url === '/?guest-compression') ? 'Sec-WebSocket-Extensions: permessage-deflate; server_no_context_takeover\r\n' : '';
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n${extension}\r\n`);
    const send = (o: unknown) => {
      const data = Buffer.from(JSON.stringify(o));
      const wire = encodeFrame(1, compress ? deflateRawSync(data, { finishFlush: zlib.Z_SYNC_FLUSH }).subarray(0, -4) : data, false);
      if (compress) wire[0]! |= 0x40;
      return socket.write(wire);
    };
    g.conns.push({ url: req.url, identity, send, write: (b) => socket.write(b), end: () => socket.end(), closed: () => socket.destroyed, unsent: () => socket.writableLength });
    send({ type: 'event', event: 'connect.challenge', payload: { nonce: 'n' } });
    const reader = new FrameReader(1 << 20);
    socket.on('data', (d: Buffer) => {
      for (const f of reader.push(d)) {
        if (f.opcode === 0x8) { socket.end(); continue; }
        if (f.opcode !== 0x1) continue;
        const m = JSON.parse(f.payload.toString());
        g.received.push({ identity, method: m.method, params: m.params });
        if (g.refuseBrowserConnect && m.method === 'connect' && req.url === '/?refused-connect') {
          send({ type: 'res', id: m.id, ok: false, error: { code: 'UNAVAILABLE', message: 'gateway starting for ' + identity,
            retryable: true, retryAfterMs: 1500, details: { reason: 'startup-sidecars' } } });
          const reason = Buffer.from('  refused ' + identity);
          reason.writeUInt16BE(1013);
          socket.write(encodeFrame(8, reason, false));
          continue;
        }
        if (m.method === 'connect' && g.allow && !g.allow.has(identity ?? '')) {
          g.refusedConnects.push(identity ?? '');
          send({ type: 'res', id: m.id, ok: false, error: { code: 'INVALID_REQUEST', message: 'unauthorized', details: { code: 'AUTH_UNAUTHORIZED' } } });
          socket.end();
        } else if (m.method === 'connect') {
          send({ type: 'res', id: m.id, ok: true, payload: { type: 'hello-ok', auth: { scopes: g.scopes(identity) }, snapshot: {
            presence: g.roster,
          } } });
        } else {
          send({ type: 'res', id: m.id, ok: true, payload: g.answer?.(m.method, m.params) ?? { method: m.method } });
        }
      }
    });
    socket.on('error', () => {});
  };
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  g.port = (server.address() as { port: number }).port;
  toClose.push({ close: () => { for (const s of sockets) s.destroy(); server.close(); } });
  return g;
}

async function world(opts: {
  localProvider?: MockProvider;
  mode?: 'trusted-proxy' | 'token'; allowUsers?: 'in-step' | 'missing-guest'; ownerAdmin?: boolean;
  /** Accounts sign-in (web chat invites need it). */
  authMode?: 'accounts';
  /**
   * The gateway as it really behaves: its list of names is what the last
   * `config set` wrote, it refuses anyone else, and a new list takes effect a
   * moment after the write (the reload) — every open console dropping then.
   */
  liveList?: { reloadMs: number };
  /** What the sign-out waits for before it answers (a loaded machine, a slow store). */
  logoutWaits?: (req: FastifyRequest) => Promise<void>;
  /** The stop's owner, when the test watches the stop. */
  shutdown?: AppShutdown;
  /** Runs before each shell the agent's container is asked to run, and may hold it (a slow Docker probe). */
  beforeShell?: (script: string) => Promise<void>;
} = {}) {
  const gw = await fakeGateway();
  const db = new Database(':memory:');
  const store = new Store(db);
  const provider = new MockProvider();
  const image = await installImageFixture(provider, { 'index.html': FAKE_DOCUMENT, 'assets/app.js': '/* image fixture */' });
  store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
  store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' });
  const { runtimeRef } = await provider.provision({ agentId: 'a1', slug: 'recipe', workspace: { files: {}, configPatch: { agentId: 'recipe', authMode: 'api-key' } as never }, env: {} } as never);
  await provider.start(runtimeRef);
  store.insertAgent({ id: 'a1', ownerId: OWNER, name: 'Recipe', slug: 'recipe', state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1', runtimeRef, persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now' });
  const token = randomBytes(16).toString('hex'); // made at run time: never a real-looking token in the repo
  db.prepare('UPDATE agents SET gateway_port = ?, gateway_token = ? WHERE id = ?').run(gw.port, token, 'a1');
  const now = new Date().toISOString();
  store.insertMembership({ id: 'm1', agentId: 'a1', userId: GUEST, role: 'user' as never, status: 'active', joinedAt: now, webChat: true, displayName: 'Anna' });
  store.insertMembership({ id: 'm2', agentId: 'a1', userId: OTHER, role: 'user' as never, status: 'active', joinedAt: now, webChat: false, displayName: 'Bob' });
  const agent = store.getAgent('a1')!;
  const want = consoleAllowUsers(store, agent, token);
  // The console's state read only: a rebuild's hook and other shell steps get their own replies.
  const setListed = (allowUsers: string[]) => provider.shellAnswers.set('consoleState', { code: 0, stderr: '', stdout: JSON.stringify({
    mode: opts.mode ?? 'trusted-proxy', roles: (opts.mode ?? 'trusted-proxy') === 'trusted-proxy',
    allowUsers, trustedProxies: ['172.18.0.1'], route: '172.18.0.1',
  }) });
  const initial = opts.allowUsers === 'missing-guest' ? want.slice(0, 1) : want;
  setListed(initial);
  /** Each list written, with when it was written and when it took effect. */
  const writes: Array<{ names: string[]; at: number; effective?: number }> = [];
  if (opts.liveList) gw.allow = new Set(initial);
  if (opts.liveList || opts.beforeShell) {
    const origExec = provider.execShell.bind(provider);
    provider.execShell = async (ref, script, options) => {
      await opts.beforeShell?.(script);
      const r = await origExec(ref, script, options);
      const names = consoleConfigBatch(script)?.find(b => b.path === 'gateway.auth.trustedProxy.allowUsers')?.value;
      if (opts.liveList && r.code === 0 && names) {
        setListed(names);
        const w: { names: string[]; at: number; effective?: number } = { names, at: Date.now() };
        writes.push(w);
        setTimeout(() => { gw.allow = new Set(names); w.effective = Date.now(); gw.dropAll(); }, opts.liveList!.reloadMs);
      }
      return r;
    };
  }
  const ownerId = consoleIdentity(token, 'owner', OWNER);
  gw.roster = [{ mode: 'gateway', reason: 'self' }, { mode: 'webchat', user: { id: 'owner-profile', email: ownerId, name: 'Keeper' } },
    { mode: 'webchat', user: { id: 'guest-profile', email: consoleIdentity(token, 'guest', GUEST), name: 'Anna' } }];
  let ownerHasRole = opts.ownerAdmin !== false;
  gw.scopes = (id) => (id === ownerId && ownerHasRole ? ['operator.admin'] : id?.startsWith('guest-') ? ['operator.read', 'operator.write'] : []);
  provider.execResponses.set('gateway call users.list', { code: 0, stderr: '', stdout: JSON.stringify({ profiles: [
    { id: OWNER_PROFILE, emails: [ownerId] }, { id: OLD_OWNER_PROFILE, emails: [['owner-000000000000000000000000', 'hatchabot.invalid'].join('@')], role: OWNER_ROLE },
  ] }) });
  const setRole = { code: 0, stderr: '', stdout: '{}' };
  provider.execResponses.set('gateway call users.setRole', setRole);
  const app: FastifyInstance = Fastify();
  // The cookie names the caller: the one thing the upgrade path trusts (auth.ts's resolver in production).
  const principalFromCookieHeader = (h: string | undefined) => {
    const u = /hbu=([\w-]+)/.exec(h ?? '')?.[1];
    return u ? { ownerId: u, via: 'identity' as const } : undefined;
  };
  const machine = testWorld({ store, provider, app });
  if (opts.localProvider) machine.providers.set('local-docker', opts.localProvider);
  const routes = await machine.register({ sessions: { principalFromCookieHeader }, consoleImageCacheRoot: image.cache, ...(opts.authMode ? { authMode: opts.authMode } : {}), ...(opts.shutdown ? { shutdown: opts.shutdown } : {}) });
  app.post('/v1/logout', async (req) => { await opts.logoutWaits?.(req); return { ok: true }; }); // stateless-cookie logout; hooks must still retire console access
  await app.listen({ port: 0, host: '127.0.0.1' });
  toClose.push({ close: () => { const raw = app.server as Server; raw.closeAllConnections?.(); raw.close(); } });
  const port = (app.server.address() as { port: number }).port;
  const access = routes.services.consoles.gateway.consoleAccess;
  return { app, routes, port, gw, store, provider, image, token, ownerId, setListed, secrets: machine.secrets, guestId: consoleIdentity(token, 'guest', GUEST), access, writes, grantOwnerRole: () => { ownerHasRole = true; } };
}

/** A browser-side socket to the proxy, as `user`; resolves once the hello came back. */
function openConsole(port: number, user: string, extraHeaders: Record<string, string> = {}, path = '/v1/agents/a1/console-ui') {
  const WS = (globalThis as any).WebSocket;
  const ws = new WS(`ws://127.0.0.1:${port}${path}`, { headers: { cookie: `hbu=${user}`, ...extraHeaders } });
  const got: any[] = [];
  let closed = false;
  ws.onmessage = (ev: { data: unknown }) => { got.push(JSON.parse(String(ev.data))); };
  ws.onclose = () => { closed = true; };
  // Node's WebSocket reports a refused handshake as an error, with no close event.
  ws.onerror = () => { closed = true; };
  /** Its answer; undefined when the console closed without one. */
  const call = async (id: string, method: string, params: unknown = {}) => {
    ws.send(JSON.stringify({ type: 'req', id, method, params }));
    await until(`the answer to ${method} (${id}), or the console closed`, () => got.some((m) => m.id === id) || closed);
    return got.find((m) => m.id === id);
  };
  const ready = until('the console to be challenged, or closed', () => got.some((m) => m.event === 'connect.challenge') || closed).then(async () => {
    if (closed) return undefined;
    return call('c', 'connect', { role: 'operator', client: { id: 'openclaw-control-ui', mode: 'webchat' } });
  });
  toClose.push({ close: () => { try { ws.close(); } catch { /* */ } } });
  return { ws, got, call, ready, isClosed: () => closed };
}

let nudges = 0;
/**
 * Which of `consoles` are closed, proven rather than waited for (HB-1631): the
 * agent sends a message down each open connection of `identity`, and each
 * console either gets it or is closed. A console the proxy closed before then
 * never gets it, so what closed one at the moment the test looks back on (a
 * door, a connect) is seen, however slow the machine.
 */
async function whichClosed(gw: FakeGateway, identity: string, consoles: Array<ReturnType<typeof openConsole>>) {
  const nudge = ++nudges;
  for (const c of gw.conns) if (c.identity === identity && !c.closed()) c.send({ type: 'event', event: 'tick', payload: { nudge } });
  await until('each console to get the nudge, or be closed', () => consoles.every((c) => c.isClosed() || c.got.some((m) => m.event === 'tick' && m.payload?.nudge === nudge)));
  return consoles.filter((c) => c.isClosed());
}

/**
 * The time limits to connect (setTimeout with GUEST_CONNECT_TIMEOUT_MS) started
 * from now on, held by the test: none runs on a clock; timeUp() runs each one
 * not cleared yet, as its time coming up would (HB-1631).
 */
function connectLimits() {
  const realSet = globalThis.setTimeout, realClear = globalThis.clearTimeout;
  const limits: Array<{ handle: unknown; run: () => void; cleared: boolean }> = [];
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: (...a: unknown[]) => void, ms?: number, ...rest: unknown[]) => {
    if (ms !== GUEST_CONNECT_TIMEOUT_MS) return (realSet as unknown as (...a: unknown[]) => NodeJS.Timeout)(fn, ms, ...rest);
    const handle = realSet(() => {}, ms);
    limits.push({ handle, run: () => fn(...rest), cleared: false });
    return handle;
  }) as never);
  vi.spyOn(globalThis, 'clearTimeout').mockImplementation(((handle?: unknown) => {
    for (const l of limits) if (l.handle === handle) l.cleared = true;
    return realClear(handle as NodeJS.Timeout);
  }) as never);
  return {
    started: () => limits.length,
    timeUp: () => { for (const l of limits) if (!l.cleared) { l.cleared = true; realClear(l.handle as NodeJS.Timeout); l.run(); } },
  };
}

describe('who may open the console, and what it is', () => {
  it('names the offline runner on the console page only for its owner', async () => {
    const { app, store, provider } = await world();
    const name = 'Private garden runner';
    store.insertHost({ id: 'runner', ownerId: OWNER, kind: 'cloud', provider: 'mock', name, settings: {}, createdAt: 'now' });
    store.setAgentHost('a1', 'runner');
    provider.awake = false;
    const roster = await app.inject({ url: '/v1/agents', headers: { 'x-hatchabot-owner': OWNER } });
    expect(roster.json()[0]).toMatchObject({ hostUnreachable: true });
    for (const viewer of [OWNER, GUEST]) {
      const page = await app.inject({ url: '/v1/agents/a1/console-ui/', headers: { 'x-hatchabot-owner': viewer } });
      expect(page.statusCode).toBe(503);
      expect(page.body).toContain('offline');
      expect(page.body.includes(name)).toBe(viewer === OWNER);
    }
  });

  it('the owner and a web-chat guest; nobody else; a guest opens on their own conversation', async () => {
    const { app, token } = await world();
    const as = (u: string) => app.inject({ method: 'GET', url: '/v1/agents/a1/console/access', headers: { 'x-hatchabot-owner': u } });
    expect((await as(OWNER)).json()).toEqual({ role: 'owner', console: 'identity' });
    expect((await as(GUEST)).json()).toEqual({ role: 'guest', console: 'identity', session: guestConsoleSessionKey(token, 'recipe', GUEST) });
    expect((await as(OTHER)).statusCode).toBe(404); // a member without web chat
    expect((await as('user-stranger')).statusCode).toBe(404);
  });

  it('an agent not rebuilt yet: the owner keeps the token console, a guest is told to use the chat here', async () => {
    const { app } = await world({ mode: 'token' });
    const owner = await app.inject({ method: 'GET', url: '/v1/agents/a1/console/access', headers: { 'x-hatchabot-owner': OWNER } });
    expect(owner.json()).toMatchObject({ role: 'owner', console: 'token' });
    const guest = await app.inject({ method: 'GET', url: '/v1/agents/a1/console/access', headers: { 'x-hatchabot-owner': GUEST } });
    expect(guest.json()).toMatchObject({ role: 'guest', console: 'needs-rebuild' });
    expect(guest.json().reason).toMatch(/rebuild/);
    const page = await app.inject({ method: 'GET', url: '/v1/agents/a1/console-ui/', headers: { 'x-hatchabot-owner': GUEST } });
    expect(page.statusCode).toBe(409);
  });
});

describe('what the gateway is told about the person (HTTP)', () => {
  it('opens the rebuilt identity console as its adopting owner and its granted guest', async () => {
    const w = await world();
    await w.secrets.put('ai/p1', 'fixture source');
    const db = w.store.rawDb();
    // Everything was the password-mode owner's, as before the first account: otherwise adoption finds it done.
    for (const table of ['agents', 'ai_profiles', 'hosts']) db.prepare(`UPDATE ${table} SET owner_id = ? WHERE owner_id = ?`).run(LOCAL_OWNER, OWNER);
    w.provider.lastSpec!.workspace.configPatch.gatewayToken = w.token;
    expect(w.store.adoptLocalOwnerData(OWNER).adopted).toBeGreaterThan(0);
    expect(w.store.getAgent('a1')).toMatchObject({ ownerId: OWNER });
    vi.stubEnv('HATCHABOT_CONSOLE_IDENTITY', 'on');
    onTestFinished(() => { vi.unstubAllEnvs(); });
    w.provider.imageOpenclawVersion = '2026.9.6';
    w.store.setAgentWebOnly('a1', true);
    const root = await mkdtemp(join(tmpdir(), 'hb-identity-config-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const fixture = seededGateway(root, w.token);
    const make = w.provider.provision.bind(w.provider);
    vi.spyOn(w.provider, 'provision').mockImplementationOnce(async spec => {
      await fixture.provision(spec);
      const installed = fixture.auth();
      expect(installed.mode).toBe('trusted-proxy');
      w.gw.allow = new Set<string>(installed.trustedProxy.allowUsers);
      w.setListed([...w.gw.allow]);
      w.gw.scopes = id => installed.identityScopes[id ?? ''] ?? ['operator.read', 'operator.write'];
      return make(spec);
    });
    const queue = w.routes.services.lifecycle.queue;
    expect(queue.kickRebuild('a1')).toBe(true);
    await queue.inFlight('a1');
    const a = w.store.getAgent('a1')!;
    expect(a.state).toBe('RUNNING');
    expect(a.gatewayToken === w.token).toBe(false);
    for (const viewer of [OWNER, GUEST]) {
      const hello = await openConsole(w.port, viewer).ready;
      expect(hello?.ok).toBe(true);
      const expected = consoleIdentity(a.gatewayToken!, viewer === OWNER ? 'owner' : 'guest', viewer);
      expect(w.gw.received.some(r => r.method === 'connect' && r.identity === expected)).toBe(true);
    }
  });

  it('the owner: their name and a forwarded address; never what the browser claimed', async () => {
    const { port, gw, ownerId, guestId } = await world();
    const res = await fetch(`http://127.0.0.1:${port}/v1/agents/a1/console-ui/api/users/self/avatar`, { headers: {
      'x-hatchabot-owner': OWNER, 'x-hatchabot-user': guestId, 'x-openclaw-scopes': 'operator.read', 'x-forwarded-for': '203.0.113.9',
    } });
    expect(res.status).toBe(200);
    const h = gw.http.at(-1)!;
    expect(h['x-hatchabot-user']).toBe(ownerId);
    expect(h['x-openclaw-scopes']).toBeUndefined();
    expect(h['x-forwarded-for']).toBe('198.51.100.1'); // the proxy's own report of a local browser
    expect(h['x-hatchabot-owner']).toBeUndefined();
  });

  it('a guest: their own name, capped at read + write — even when they claim to be the owner', async () => {
    const { port, gw, ownerId, guestId } = await world();
    const res = await fetch(`http://127.0.0.1:${port}/v1/agents/a1/console-ui/api/users/self/avatar`, { headers: {
      'x-hatchabot-owner': GUEST, 'x-hatchabot-user': ownerId, 'x-openclaw-scopes': 'operator.admin',
    } });
    expect(res.status).toBe(200);
    const h = gw.http.at(-1)!;
    expect(h['x-hatchabot-user']).toBe(guestId);
    expect(h['x-openclaw-scopes']).toBe('operator.read,operator.write');
  });

  it("a guest's request for an operator surface is refused here and never reaches the gateway", async () => {
    const { port, gw } = await world();
    const before = gw.http.length;
    for (const [m, p] of [
      ['POST', '/tools/invoke'], ['GET', '/v1/models'], ['GET', '/mcp'], ['GET', '/systems'],
      // Paths the gateway's new URL() reads as an operator surface, though they start in /assets.
      ['GET', '/assets/x%5c..%5c..%5csessions/agent:recipe:main/history'], ['GET', '/assets/..%5C..%5Cmetrics'],
      ['GET', '/assets/.%09./.%09./metrics'],
    ] as const) {
      const res = await fetch(`http://127.0.0.1:${port}/v1/agents/a1/console-ui${p}`, { method: m, headers: { 'x-hatchabot-owner': GUEST } });
      expect(res.status).toBe(403);
    }
    expect(gw.http.length).toBe(before);
  });

  it("a guest's path reaches the gateway as it was judged: '//' would be read as a host", async () => {
    const { port, gw } = await world();
    const res = await fetch(`http://127.0.0.1:${port}/v1/agents/a1/console-ui//__openclaw__/assistant-media/item?x=1`, { headers: { 'x-hatchabot-owner': GUEST } });
    expect(res.status).toBe(200);
    expect(gw.urls.at(-1)).toBe('/__openclaw__/assistant-media/item?x=1');
  });

  it('a token gateway (not rebuilt): the owner is sent exactly as before — no name, nothing forwarded', async () => {
    const { port, gw } = await world({ mode: 'token' });
    await fetch(`http://127.0.0.1:${port}/v1/agents/a1/console-ui/api/users/self/avatar`, { headers: { 'x-hatchabot-owner': OWNER, 'x-hatchabot-user': 'x' } });
    const h = gw.http.at(-1)!;
    expect(h['x-hatchabot-user']).toBeUndefined();
    expect(h['x-forwarded-for']).toBeUndefined();
  });
});

describe('console access after asynchronous waits', () => {
  function gate() {
    let reached!: () => void, release!: () => void;
    return { reached: new Promise<void>((r) => { reached = r; }), held: new Promise<void>((r) => { release = r; }), arrive: () => reached(), release: () => release() };
  }
  function change(w: Awaited<ReturnType<typeof world>>, kind: string) {
    if (kind === 'guest revoked') w.store.revokeMembership('a1', GUEST);
    else if (kind === 'runtime replaced') w.store.setAgentRuntimeRef('a1', 'mock://replacement');
    else {
      const db = (w.store as unknown as { db: Database.Database }).db;
      if (kind === 'owner changed') db.prepare('UPDATE agents SET owner_id = ? WHERE id = ?').run('user-new-owner', 'a1');
      else if (kind === 'host changed') db.prepare('UPDATE hosts SET settings = ? WHERE id = ?').run('{"dockerHost":"tcp://runner.example.test:2376"}', 'h1');
      else db.prepare('UPDATE agents SET state = ? WHERE id = ?').run(kind, 'a1');
    }
  }

  it('refuses the console copy when guest access ends during image verification', async () => {
    const w = await world(), g = gate();
    const copy = w.image.copyControlUi.getMockImplementation()!;
    w.image.copyControlUi.mockImplementation(async (id, dest) => { g.arrive(); await g.held; return copy(id, dest); });
    const response = w.app.inject({ url: '/v1/agents/a1/console-ui/chat', headers: { 'x-hatchabot-owner': GUEST } }).then(r => r);
    await g.reached; change(w, 'guest revoked'); g.release();
    expect((await response).statusCode).toBe(404);
  });

  it.each(['chat', 'control-ui-config.json'])('discards %s after a runtime replacement during the final settings read', async path => {
    const w = await world(), g = gate();
    let finish!: () => void;
    w.gw.holdHttp = (req, res) => {
      if (req.url !== '/control-ui-config.json') return false;
      finish = () => res.end(FAKE_UI_CONFIG);
      g.arrive(); return true;
    };
    const response = w.app.inject({ url: '/v1/agents/a1/console-ui/' + path, headers: { 'x-hatchabot-owner': GUEST } }).then(r => r);
    await g.reached; change(w, 'runtime replaced'); finish();
    const page = await response;
    expect(page.statusCode).toBe(404);
    expect(page.body).not.toContain('theme()');
  });

  it.each(['guest revoked', 'owner changed', 'runtime replaced', 'host changed', 'DELETING', 'STOPPED'])('refuses an HTTP request after %s while preparing the console', async (kind) => {
    const w = await world(), g = gate();
    const ready = await w.access.ensureReady(w.store.getAgent('a1')!);
    vi.spyOn(w.access, 'ensureReady').mockImplementation(async () => { g.arrive(); await g.held; return ready; });
    const user = kind === 'guest revoked' ? GUEST : OWNER;
    const response = w.app.inject({ method: 'GET', url: '/v1/agents/a1/console-ui/chat', headers: { 'x-hatchabot-owner': user } }).then((r) => r);
    await g.reached; change(w, kind); g.release();
    expect((await response).statusCode).toBe(404);
    expect(w.gw.http).toEqual([]);
  });

  it.each(['guest revoked', 'owner changed', 'runtime replaced', 'host changed', 'DELETING'])('discards a private HTTP reply after %s while the gateway answers', async (kind) => {
    const w = await world(), g = gate();
    let answer!: () => void;
    w.gw.holdHttp = (_req, res) => { answer = () => res.end('private delayed reply'); g.arrive(); return true; };
    const user = kind === 'guest revoked' ? GUEST : OWNER;
    const response = w.app.inject({ method: 'GET', url: '/v1/agents/a1/console-ui/api/users/self/avatar', headers: { 'x-hatchabot-owner': user } }).then((r) => r);
    await g.reached; change(w, kind); answer();
    const r = await response;
    expect(r.statusCode).toBe(404);
    expect(r.body).not.toContain('private delayed reply');
  });

  it('does not report console access after a guest was removed during readiness', async () => {
    const w = await world(), g = gate();
    const ready = await w.access.ensureReady(w.store.getAgent('a1')!);
    vi.spyOn(w.access, 'ensureReady').mockImplementation(async () => { g.arrive(); await g.held; return ready; });
    const response = w.app.inject({ method: 'GET', url: '/v1/agents/a1/console/access', headers: { 'x-hatchabot-owner': GUEST } }).then((r) => r);
    await g.reached; w.store.revokeMembership('a1', GUEST); g.release();
    expect((await response).statusCode).toBe(404);
  });

  it.each(['guest revoked', 'owner changed', 'runtime replaced', 'host changed', 'DELETING'])('refuses a WebSocket after %s during the gateway handshake', async (kind) => {
    const w = await world();
    const user = kind === 'guest revoked' ? GUEST : OWNER;
    w.gw.holdFor = user === GUEST ? w.guestId : w.ownerId;
    // Warm readiness before holding the actual browser's handshake.
    w.gw.holdFor = undefined;
    await w.access.ensureReady(w.store.getAgent('a1')!);
    w.gw.holdFor = user === GUEST ? w.guestId : w.ownerId;
    const c = openConsole(w.port, user);
    await until("the agent to hold the console's upgrade", () => w.gw.held.length > 0);
    change(w, kind); w.gw.letIn();
    expect(await c.ready).toBeUndefined();
    await until('the console to be closed', () => c.isClosed());
  });

  it('discards an HTTP response when its stateless browser session signs out', async () => {
    const w = await world(), g = gate();
    let answer!: () => void;
    w.gw.holdHttp = (_req, res) => { answer = () => res.end('private delayed reply'); g.arrive(); return true; };
    const cookie = `hbu=${OWNER}; hatchabot_session=synthetic-session`;
    const response = w.app.inject({ method: 'GET', url: '/v1/agents/a1/console-ui/api/users/self/avatar', headers: { cookie, 'x-hatchabot-owner': OWNER } }).then((r) => r);
    await g.reached;
    await w.app.inject({ method: 'POST', url: '/v1/logout', headers: { cookie, 'x-hatchabot-owner': OWNER } });
    answer();
    expect((await response).statusCode).toBe(404);
  });

  it('cancels a pending socket on logout even though its cookie would still verify', async () => {
    const w = await world();
    await w.access.ensureReady(w.store.getAgent('a1')!);
    w.gw.holdFor = w.ownerId;
    const cookie = `hbu=${OWNER}; hatchabot_session=synthetic-session`;
    const c = openConsole(w.port, OWNER, { cookie });
    await until("the agent to hold the console's upgrade", () => w.gw.held.length > 0);
    await w.app.inject({ method: 'POST', url: '/v1/logout', headers: { cookie, 'x-hatchabot-owner': OWNER } });
    w.gw.letIn();
    expect(await c.ready).toBeUndefined();
  });

  it('closes only the signed-out browser\'s established console, then detects a runtime change on the other', async () => {
    const w = await world();
    const cookie = `hbu=${OWNER}; hatchabot_session=synthetic-session-one`;
    const a = openConsole(w.port, OWNER, { cookie });
    const b = openConsole(w.port, OWNER, { cookie: `hbu=${OWNER}; hatchabot_session=synthetic-session-two` });
    expect((await a.ready)?.ok).toBe(true);
    expect((await b.ready)?.ok).toBe(true);
    await w.app.inject({ method: 'POST', url: '/v1/logout', headers: { cookie, 'x-hatchabot-owner': OWNER } });
    await until("the signed-out browser's console to be closed", () => a.isClosed());
    expect(b.isClosed()).toBe(false);
    w.store.setAgentRuntimeRef('a1', 'mock://replacement');
    w.routes.services.consoles.gateway.revalidateConsoleSockets();
    await until('the other console to be closed on the runtime change', () => b.isClosed());
  });

  it('closes the console of a browser that signed out and hung up before the answer, at once (HB-1405)', async () => {
    // The gate's 30-second sweep never runs here: what closes the console is the sign-out, not the sweep (HB-1631).
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    onTestFinished(() => { vi.useRealTimers(); });
    const g = gate();
    let serverSaw!: Promise<void>;
    const w = await world({ logoutWaits: async (req) => {
      serverSaw = new Promise<void>((r) => { req.raw.socket.once('close', () => r()); });
      g.arrive(); await g.held;
    } });
    const cookie = `hbu=${OWNER}; hatchabot_session=synthetic-session-one`;
    const a = openConsole(w.port, OWNER, { cookie });
    const b = openConsole(w.port, OWNER, { cookie: `hbu=${OWNER}; hatchabot_session=synthetic-session-two` });
    expect((await a.ready)?.ok).toBe(true);
    expect((await b.ready)?.ok).toBe(true);
    const call = request({ host: '127.0.0.1', port: w.port, method: 'POST', path: '/v1/logout', headers: { cookie, 'x-hatchabot-owner': OWNER } });
    const hungUp = new Promise<void>((r) => { call.on('error', () => r()); call.on('close', () => r()); });
    call.end();
    await g.reached;
    // The tab is closed (or its fetch timed out) while the sign-out still works.
    call.destroy();
    await hungUp;
    await serverSaw;
    g.release();
    // Its answer goes to nobody, but the sign-out happened: its console ends now, not at the 30-second sweep.
    await until("the signed-out browser's console to be closed", () => a.isClosed());
    expect(b.isClosed()).toBe(false);
  });

  it('returns a bounded gateway error when an upstream response disconnects mid-body', async () => {
    const w = await world();
    w.gw.holdHttp = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/sdp', 'content-length': '500' });
      res.write('partial synthetic answer');
      setImmediate(() => res.destroy());
      return true;
    };
    const response = await w.app.inject({ method: 'GET', url: '/v1/agents/a1/console-ui/api/users/self/avatar', headers: { 'x-hatchabot-owner': OWNER } });
    expect(response.statusCode).toBe(502);
    expect(response.body).not.toContain('partial synthetic answer');
  });

  it('cancels the gateway handshake when the browser cancels its voice offer', async () => {
    const w = await world(), g = gate();
    let closed!: () => void;
    const upstreamClosed = new Promise<void>((r) => { closed = r; });
    w.gw.holdHttp = (_req, res) => { res.once('close', closed); g.arrive(); return true; };
    const controller = new AbortController();
    const response = fetch(`http://127.0.0.1:${w.port}/v1/agents/a1/console-ui/plugins/openai/realtime/calls`, {
      method: 'POST', headers: { 'x-hatchabot-owner': OWNER, 'content-type': 'application/sdp' }, body: 'synthetic offer', signal: controller.signal,
    }).catch((e: Error) => e);
    await g.reached;
    controller.abort();
    expect(await response).toBeInstanceOf(Error);
    await upstreamClosed;
  });
});

/**
 * A stop in the middle of a console's handshake (HB-1698, item 8). The
 * stop's sweep closed the consoles open, but not one still being let in:
 * when its wait ended it went on, opened its gateway connection, and for a
 * guest started its time to connect and the guests' sweep again, after the
 * stop had ended them; its socket then held the stop to its deadline. Each
 * test holds the handshake's own dependency across the stop, and sees what
 * the stop closed while that dependency is still held.
 */
describe("a stop in the middle of a console's handshake (HB-1698)", () => {
  function gate() {
    let reached!: () => void, release!: () => void;
    return { reached: new Promise<void>((r) => { reached = r; }), held: new Promise<void>((r) => { release = r; }), arrive: () => reached(), release: () => release() };
  }
  /** A world whose stop is the test's: what it reports (a `drain` report is its deadline) and when its last step ran. */
  async function stoppingWorld(opts: Parameters<typeof world>[0] = {}) {
    const reported: string[] = [];
    const shutdown = new AppShutdown((name) => { reported.push(name); });
    const w = await world({ ...opts, shutdown });
    return { ...w, shutdown, reported, stop: () => shutdown.stop() };
  }
  /** The gateway's side of a held handshake has closed. */
  const gatewaySawClose = (w: { gw: FakeGateway }) => w.gw.held.length > 0 && w.gw.held.every((s) => s.destroyed);

  it.each([OWNER, GUEST])('a WebSocket handshake waiting on readiness is closed by the stop at once; when the wait ends it opens nothing (%s)', async (user) => {
    const w = await stoppingWorld(), g = gate();
    const limits = connectLimits();
    const intervals = vi.spyOn(globalThis, 'setInterval');
    onTestFinished(() => { vi.restoreAllMocks(); });
    const ready = await w.access.ensureReady(w.store.getAgent('a1')!);
    vi.spyOn(w.access, 'ensureReady').mockImplementation(async () => { g.arrive(); await g.held; return ready; });
    const c = openConsole(w.port, user);
    await g.reached;
    // The gateway connections so far: the readiness check's own, before the console asked.
    const before = w.gw.upgrades.length;
    const stopped = w.stop();
    // Closed while its wait is still held, and not by the deadline.
    await until('the console to be closed by the stop', () => c.isClosed());
    expect(w.reported).toEqual([]);
    g.release();
    await stopped;
    expect(w.reported).toEqual([]);
    expect(w.gw.upgrades.slice(before)).toEqual([]);
    expect(limits.started()).toBe(0);
    // Nor the guests' 30-second sweep, which a guest let in starts.
    expect(intervals.mock.calls.filter(([, ms]) => ms === 30_000)).toEqual([]);
    expect(w.access.openGuests()).toBe(0);
  });

  it.each([OWNER, GUEST])('a WebSocket handshake whose gateway never answers is closed at both ends by the stop (%s)', async (user) => {
    const w = await stoppingWorld();
    await w.access.ensureReady(w.store.getAgent('a1')!);
    w.gw.holdFor = user === GUEST ? w.guestId : w.ownerId;
    const c = openConsole(w.port, user);
    await until("the agent to hold the console's upgrade", () => w.gw.held.length > 0);
    await w.stop();
    expect(w.reported).toEqual([]);
    await until('the console to be closed', () => c.isClosed());
    // The gateway, still silent, sees the request it was holding closed.
    await until("the gateway to see the handshake's request closed", () => gatewaySawClose(w));
  });

  it.each([OWNER, GUEST])('a browser that leaves while the gateway is silent takes the request to the gateway with it (%s, HB-1995)', async (user) => {
    const w = await world();
    await w.access.ensureReady(w.store.getAgent('a1')!);
    w.gw.holdFor = user === GUEST ? w.guestId : w.ownerId;
    // The browser's side as bytes, so that leaving is its connection closing.
    const browser = connect(w.port, '127.0.0.1');
    browser.on('error', () => {});
    browser.write(`GET /v1/agents/a1/console-ui HTTP/1.1\r\nHost: 127.0.0.1:${w.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
      `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\nCookie: hbu=${user}\r\n\r\n`);
    await until("the agent to hold the console's upgrade", () => w.gw.held.length > 0);
    browser.destroy();
    await until("the gateway to see the handshake's request closed", () => gatewaySawClose(w));
  });

  it('readiness itself sees the stop: a gateway settings probe that returns after it writes nothing and opens no connection', async () => {
    // A cold start: nothing known of the gateway, and a guest its list does not name yet, so readiness would write it.
    const probe = gate(), writes: string[] = [];
    let holding = true;
    const w = await stoppingWorld({
      allowUsers: 'missing-guest',
      beforeShell: async (script) => {
        if (holding && script.includes('HB_CONSOLE_STATE_JS')) { probe.arrive(); await probe.held; }
        if (consoleConfigBatch(script)) writes.push(script);
      },
    });
    const c = openConsole(w.port, OWNER);
    await probe.reached;
    const before = w.gw.upgrades.length;
    const stopped = w.stop();
    await until('the console to be closed by the stop', () => c.isClosed());
    expect(w.reported).toEqual([]);
    holding = false;
    probe.release();
    await stopped;
    expect(w.reported).toEqual([]);
    expect(writes).toEqual([]);
    expect(w.gw.upgrades.slice(before)).toEqual([]);
  });

  it.each([
    ["an owner's voice offer", OWNER, { method: 'POST' as const, url: '/v1/agents/a1/console-ui/plugins/openai/realtime/calls', headers: { 'content-type': 'application/sdp' }, payload: 'synthetic offer' }],
    ["a guest's console settings", GUEST, { method: 'GET' as const, url: '/v1/agents/a1/console-ui/control-ui-config.json', headers: { 'sec-fetch-site': 'same-origin' } }],
  ])('%s waiting on readiness when the stop begins is refused, and nothing reaches the gateway', async (_what, user, request) => {
    const w = await stoppingWorld(), g = gate();
    const ready = await w.access.ensureReady(w.store.getAgent('a1')!);
    vi.spyOn(w.access, 'ensureReady').mockImplementation(async () => { g.arrive(); await g.held; return ready; });
    const asked = w.gw.urls.length;
    const response = w.app.inject({ ...request, headers: { ...request.headers, 'x-hatchabot-owner': user } }).then((r) => r);
    await g.reached;
    const stopped = w.stop();
    g.release();
    const r = await response;
    expect(r.statusCode).toBe(503);
    expect(r.json()).toEqual({ error: 'Hatchabot is stopping. Try again in a moment.' });
    await stopped;
    expect(w.reported).toEqual([]);
    expect(w.gw.urls.slice(asked)).toEqual([]);
    expect(w.gw.offers).toEqual([]);
  });

  it("an owner's console page whose image is being read when the stop begins is refused before its settings are asked of the gateway", async () => {
    const w = await stoppingWorld(), g = gate();
    await w.access.ensureReady(w.store.getAgent('a1')!);
    const copy = w.image.copyControlUi.getMockImplementation()!;
    w.image.copyControlUi.mockImplementation(async (id, dest) => { g.arrive(); await g.held; return copy(id, dest); });
    const asked = w.gw.urls.length;
    const response = w.app.inject({ url: '/v1/agents/a1/console-ui/chat', headers: { 'x-hatchabot-owner': OWNER } }).then((r) => r);
    await g.reached;
    const stopped = w.stop();
    g.release();
    const r = await response;
    expect(r.statusCode).toBe(503);
    expect(r.json()).toEqual({ error: 'Hatchabot is stopping. Try again in a moment.' });
    await stopped;
    expect(w.reported).toEqual([]);
    expect(w.gw.urls.slice(asked)).toEqual([]);
  });
});

describe("a guest's socket", () => {
  it('is named as the guest, capped, uncompressed; chat passes, operator calls are answered by the proxy', async () => {
    const { port, gw, guestId, ownerId } = await world();
    const c = openConsole(port, GUEST, { 'x-hatchabot-user': ownerId, 'x-openclaw-scopes': 'operator.admin', 'sec-websocket-extensions': 'permessage-deflate' });
    const hello = await c.ready;
    expect(hello?.ok).toBe(true);
    // (The proxy's own connections as the owner — keeping the gateway in step — come and go too.)
    const up = gw.upgrades.find((u) => u.headers['x-hatchabot-user'] !== ownerId)!;
    expect(up.headers['x-hatchabot-user']).toBe(guestId);
    expect(up.headers['x-openclaw-scopes']).toBe('operator.read,operator.write');
    expect(up.headers['sec-websocket-extensions']).toBeUndefined();
    // Other people are not in what comes back.
    expect(hello.payload.snapshot.presence).toEqual([{ mode: 'gateway', reason: 'self' },
      { mode: 'webchat', user: { id: 'self', name: 'Anna' } }]);
    expect((await c.call('1', 'chat.send', { sessionKey: 'k', message: 'hi' })).ok).toBe(true);
    for (const [i, m] of ['logs.tail', 'config.get', 'users.list', 'audit.list', 'tools.invoke', 'cron.add'].entries()) {
      const r = await c.call(`x${i}`, m);
      expect(r.ok).toBe(false);
      expect(r.error.code).toBe('FORBIDDEN');
    }
    expect(gw.received.filter((r) => r.identity === guestId).map((r) => r.method)).toEqual(['connect', 'chat.send']);
  });

  it('receives the startup retry flag and delay, closes, and reconnects to its masked guest profile', async () => {
    const { port, gw, guestId } = await world();
    const path = '/v1/agents/a1/console-ui?refused-connect';
    gw.refuseBrowserConnect = true;
    const first = openConsole(port, GUEST, {}, path);
    const closed = new Promise<{ code: number; reason: string }>(resolve => first.ws.addEventListener('close', resolve, { once: true }));
    expect(await first.ready).toEqual({ type: 'res', id: 'c', ok: false, error: { code: 'UNAVAILABLE', message: 'gateway starting for <redacted>',
      retryable: true, retryAfterMs: 1500, details: { reason: 'startup-sidecars' } } });
    expect(await closed).toMatchObject({ code: 1013, reason: 'Gateway closed the connection' });
    gw.refuseBrowserConnect = false;
    gw.answer = method => method === 'users.self' ? { profile: { name: 'Anna', emails: [guestId] } } : undefined;
    const next = openConsole(port, GUEST, {}, path);
    expect((await next.ready).ok).toBe(true);
    expect(await next.call('profile', 'users.self')).toEqual({ id: 'profile', type: 'res', ok: true,
      payload: { profile: { name: 'Anna', emails: ['<redacted>'] } } });
  });

  it('rejects compression selected after it stripped the guest browser offer', async () => {
    const { port, gw, guestId } = await world();
    const status = await new Promise<number | string>((resolve, reject) => {
      const req = request({ hostname: '127.0.0.1', port, path: '/v1/agents/a1/console-ui?guest-compression',
        headers: { cookie: `hbu=${GUEST}`, upgrade: 'websocket', connection: 'Upgrade', 'sec-websocket-extensions': 'permessage-deflate',
          'sec-websocket-key': randomBytes(16).toString('base64'), 'sec-websocket-version': '13' } });
      req.once('upgrade', (res, socket) => { resolve(res.statusCode!); socket.destroy(); });
      req.once('response', res => { resolve(res.statusCode!); res.resume(); });
      req.once('error', err => (err as NodeJS.ErrnoException).code === 'ECONNRESET' ? resolve('closed') : reject(err));
      req.end();
    });
    const headers = gw.upgrades.find(u => u.url === '/?guest-compression')?.headers;
    expect(headers?.['x-hatchabot-user']).toBe(guestId);
    expect(headers?.['sec-websocket-extensions']).toBeUndefined();
    expect(status).toBe('closed');
  });

  it('reports an empty gateway Close to the guest browser as 1005', async () => {
    const { port, gw } = await world();
    const path = '/v1/agents/a1/console-ui?empty-close';
    const guest = openConsole(port, GUEST, {}, path);
    expect((await guest.ready).ok).toBe(true);
    const closed = new Promise<{ code: number; reason: string }>(resolve => guest.ws.addEventListener('close', resolve, { once: true }));
    gw.conns.find(conn => conn.url === '/?empty-close')!.write(encodeFrame(8, Buffer.alloc(0), false));
    expect(await closed).toMatchObject({ code: 1005, reason: '' });
  });

  it.each([[OWNER, 403], [GUEST, 403], [OWNER, 503], [GUEST, 503]] as const)(
    'keeps the status of a refused browser upgrade with a fixed reason (%s, %i)', async (person, status) => {
    const { port, gw, guestId, ownerId } = await world();
    gw.refuseUpgrade = { identity: person === GUEST ? guestId : ownerId, status };
    const res = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
      const req = request({ hostname: '127.0.0.1', port, path: '/v1/agents/a1/console-ui?fixture-refusal',
        headers: { cookie: `hbu=${person}`, upgrade: 'websocket', connection: 'Upgrade',
          'sec-websocket-key': randomBytes(16).toString('base64'), 'sec-websocket-version': '13' } }, resolve);
      req.once('error', reject);
      req.end();
    });
    expect(res.statusCode).toBe(status);
    expect(res.statusMessage).toBe('Gateway refused the upgrade');
    expect(res.headers['content-length']).toBe('0');
    const chunks = [];
    for await (const chunk of res) chunks.push(chunk);
    expect(Buffer.concat(chunks)).toHaveLength(0);
  });

  it('closes the moment web chat is turned off for them', async () => {
    const { port, app, access } = await world();
    const c = openConsole(port, GUEST);
    expect((await c.ready)?.ok).toBe(true);
    expect(access.openGuests('a1')).toBe(1);
    const off = await app.inject({ method: 'PUT', url: `/v1/agents/a1/members/${GUEST}/web-chat`, headers: { 'x-hatchabot-owner': OWNER }, payload: { on: false } });
    expect(off.statusCode).toBe(200);
    await until('the console to be closed when web chat is turned off', () => c.isClosed());
    expect(access.openGuests('a1')).toBe(0);
    // And it cannot come back.
    const again = openConsole(port, GUEST);
    expect(await again.ready).toBeUndefined();
    expect((await app.inject({ method: 'GET', url: '/v1/agents/a1/console-ui/', headers: { 'x-hatchabot-owner': GUEST } })).statusCode).toBe(404);
  });

  it('closes when they are removed some other way (the sweep)', async () => {
    const { port, store, access } = await world();
    const c = openConsole(port, GUEST);
    expect((await c.ready)?.ok).toBe(true);
    store.revokeMembership('a1', GUEST);
    expect(access.sweepNow()).toBe(1);
    await until('the console to be closed by the sweep', () => c.isClosed());
  });

  it('is refused on a token gateway, for a stranger, and anywhere but the app root', async () => {
    const t = await world({ mode: 'token' });
    expect(await openConsole(t.port, GUEST).ready).toBeUndefined();
    const w = await world();
    expect(await openConsole(w.port, 'user-stranger').ready).toBeUndefined();
    expect(await openConsole(w.port, OTHER).ready).toBeUndefined();
    expect(await openConsole(w.port, GUEST, {}, '/v1/agents/a1/console-ui/__openclaw__/worker').ready).toBeUndefined();
  });

  it('what the browser sends in the same packet as its upgrade request goes through the filter, not lost (HB-0593 review)', async () => {
    const { port, gw, guestId } = await world();
    const { connect } = await import('node:net');
    const req = (id: string, method: string, params: unknown = {}) => encodeFrame(0x1, Buffer.from(JSON.stringify({ type: 'req', id, method, params })), true);
    const sock = connect(port, '127.0.0.1');
    toClose.push({ close: () => sock.destroy() });
    await new Promise((r) => sock.once('connect', r));
    let got = Buffer.alloc(0);
    sock.on('data', (d: Buffer) => { got = Buffer.concat([got, d]); });
    sock.on('error', () => {});
    // The upgrade request and two requests after it, in one write: the two arrive as the upgrade's head.
    sock.write(Buffer.concat([
      Buffer.from([
        'GET /v1/agents/a1/console-ui HTTP/1.1', `Host: 127.0.0.1:${port}`, 'Upgrade: websocket', 'Connection: Upgrade',
        `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}`, 'Sec-WebSocket-Version: 13', `Cookie: hbu=${GUEST}`, '', '',
      ].join('\r\n')),
      req('early-1', 'connect', { role: 'operator', client: { id: 'openclaw-control-ui', mode: 'webchat' } }),
      req('early-2', 'logs.tail'),
    ]));
    const replies = () => {
      const at = got.indexOf('\r\n\r\n');
      return at < 0 ? [] : new FrameReader(1 << 20).push(got.subarray(at + 4)).filter((f) => f.opcode === 0x1).map((f) => JSON.parse(f.payload.toString()));
    };
    await until('the answers to both early requests', () => replies().some((m) => m.id === 'early-1') && replies().some((m) => m.id === 'early-2'));
    expect(got.subarray(0, 12).toString()).toBe('HTTP/1.1 101');
    expect(gw.received.filter((r) => r.identity === guestId).map((r) => r.method)).toEqual(['connect']);
    expect(replies().find((m) => m.id === 'early-1')?.ok).toBe(true);
    expect(replies().find((m) => m.id === 'early-2')?.error?.code).toBe('FORBIDDEN');
  });

  /**
   * Move on the clock a chat's use is timed by (performance.now(); it keeps
   * running), by default past GUEST_IDLE_TO_CLOSE_MS: every chat open now
   * has gone unused that long.
   */
  const realNow = performance.now.bind(performance);
  let ahead = 0;
  const laterOn = (by = GUEST_IDLE_TO_CLOSE_MS + 1000) => {
    if (!vi.isMockFunction(performance.now)) vi.spyOn(performance, 'now').mockImplementation(() => realNow() + ahead);
    ahead += by;
  };
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); ahead = 0; });

  it(`a guest may have ${MAX_GUEST_CONSOLES} chats open at once; the next closes their least recently active one, unused for GUEST_IDLE_TO_CLOSE_MS (1001), and opens`, async () => {
    const { port, access } = await world();
    const open: Array<ReturnType<typeof openConsole>> = [];
    for (let i = 0; i < MAX_GUEST_CONSOLES; i++) {
      const c = openConsole(port, GUEST);
      expect((await c.ready)?.ok).toBe(true);
      open.push(c);
      await new Promise((r) => setTimeout(r, 5)); // each a little later than the last
    }
    expect(access.openGuests('a1', GUEST)).toBe(MAX_GUEST_CONSOLES);
    laterOn();
    // The first is used again: the second is now the least recently active.
    expect((await open[0]!.call('m1', 'chat.history'))?.ok).toBe(true);
    const codes: Array<{ code: number; reason: string }> = [];
    open[1]!.ws.addEventListener('close', (ev: { code: number; reason: string }) => codes.push({ code: ev.code, reason: ev.reason }));
    const ninth = openConsole(port, GUEST);
    expect((await ninth.ready)?.ok).toBe(true);
    await until('the least recently active chat to be closed', () => open[1]!.isClosed());
    expect(codes).toEqual([{ code: 1001, reason: 'opened in another tab' }]);
    expect(open.filter((c) => c.isClosed())).toEqual([open[1]]);
    expect(access.openGuests('a1', GUEST)).toBe(MAX_GUEST_CONSOLES);
    expect((await ninth.call('m2', 'chat.history'))?.ok).toBe(true);
  });

  it('a console whose browser went without a word (it looks open) never locks the guest out: it is the one closed', async () => {
    const { port, access } = await world();
    const { connect } = await import('node:net');
    // A browser that opened a console and then went silent (a phone asleep):
    // the server sees an open connection that never sends again.
    const silent = connect(port, '127.0.0.1');
    toClose.push({ close: () => silent.destroy() });
    silent.on('error', () => {});
    silent.on('data', () => {});
    await new Promise((r) => silent.once('connect', r));
    silent.write([
      'GET /v1/agents/a1/console-ui HTTP/1.1', `Host: 127.0.0.1:${port}`, 'Upgrade: websocket', 'Connection: Upgrade',
      `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}`, 'Sec-WebSocket-Version: 13', `Cookie: hbu=${GUEST}`, '', '',
    ].join('\r\n'));
    await until("the silent browser's console to be counted", () => access.openGuests('a1', GUEST) === 1);
    await new Promise((r) => setTimeout(r, 5));
    const rest: Array<ReturnType<typeof openConsole>> = [];
    for (let i = 1; i < MAX_GUEST_CONSOLES; i++) { const c = openConsole(port, GUEST); expect((await c.ready)?.ok).toBe(true); rest.push(c); }
    laterOn();
    let gone = false;
    silent.on('close', () => { gone = true; });
    expect((await openConsole(port, GUEST).ready)?.ok).toBe(true);
    await until("the silent browser's console to be closed", () => gone);
    expect(rest.some((c) => c.isClosed())).toBe(false);
    expect(access.openGuests('a1', GUEST)).toBe(MAX_GUEST_CONSOLES);
  });

  it('one chat more is promised room at the door, and their least recently active idle one is closed only once it connects: not while it connects', async () => {
    const { port, gw, guestId, access } = await world();
    const open: Array<ReturnType<typeof openConsole>> = [];
    for (let i = 0; i < MAX_GUEST_CONSOLES; i++) {
      const c = openConsole(port, GUEST);
      expect((await c.ready)?.ok).toBe(true);
      open.push(c);
      await new Promise((r) => setTimeout(r, 5)); // each a little later than the last
    }
    laterOn();
    gw.holdFor = guestId;
    const codes: Array<{ code: number; reason: string }> = [];
    open[0]!.ws.addEventListener('close', (ev: { code: number; reason: string }) => codes.push({ code: ev.code, reason: ev.reason }));
    const ninth = openConsole(port, GUEST);
    await until("the agent to hold the new chat's upgrade", () => gw.held.length === 1);
    // Promised, counted as gone, but open while the new one connects.
    expect(await whichClosed(gw, guestId, open)).toEqual([]);
    expect(access.openGuests('a1', GUEST)).toBe(MAX_GUEST_CONSOLES);
    expect(access.openGuests('a1', GUEST, 'connecting')).toBe(1);
    gw.letIn();
    expect((await ninth.ready)?.ok).toBe(true);
    await until('the chat promised as room to be closed once the new one connects', () => open[0]!.isClosed());
    expect(codes).toEqual([{ code: 1001, reason: 'opened in another tab' }]);
    expect(open.filter((c) => c.isClosed())).toEqual([open[0]]);
    expect(access.openGuests('a1', GUEST)).toBe(MAX_GUEST_CONSOLES);
  });

  it('a connect that fails, or times out, closes nothing: the room promised goes back, and the next open takes it', async () => {
    const { port, gw, guestId, access } = await world();
    const open: Array<ReturnType<typeof openConsole>> = [];
    for (let i = 0; i < MAX_GUEST_CONSOLES; i++) {
      const c = openConsole(port, GUEST);
      expect((await c.ready)?.ok).toBe(true);
      open.push(c);
      await new Promise((r) => setTimeout(r, 5)); // each a little later than the last
    }
    laterOn();
    gw.holdFor = guestId;
    // The 30 s connect limit is up when the test says.
    const limits = connectLimits();
    const { connect } = await import('node:net');
    const knock = async () => {
      const sock = connect(port, '127.0.0.1');
      toClose.push({ close: () => sock.destroy() });
      sock.on('error', () => {});
      const state = { sock, gone: false };
      sock.on('close', () => { state.gone = true; });
      await new Promise((r) => sock.once('connect', r));
      sock.write([
        'GET /v1/agents/a1/console-ui HTTP/1.1', `Host: 127.0.0.1:${port}`, 'Upgrade: websocket', 'Connection: Upgrade',
        `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}`, 'Sec-WebSocket-Version: 13', `Cookie: hbu=${GUEST}`, '', '',
      ].join('\r\n'));
      return state;
    };
    // The agent fails it.
    const failed = await knock();
    await until('the agent to hold the first upgrade', () => gw.held.length === 1);
    gw.held[0]!.destroy();
    await until('the chat the agent failed to be closed', () => failed.gone);
    await until('the failed chat to stop counting as connecting', () => access.openGuests('a1', GUEST, 'connecting') === 0);
    expect(access.openGuests('a1', GUEST)).toBe(MAX_GUEST_CONSOLES); // the one promised counts again
    // The agent does not answer in time.
    const slow = await knock();
    await until('the agent to hold the second upgrade', () => gw.held.length === 2);
    limits.timeUp();
    await until('the chat to be closed when its time to connect is up', () => slow.gone);
    await until('the late chat to stop counting as connecting', () => access.openGuests('a1', GUEST, 'connecting') === 0);
    expect(access.openGuests('a1', GUEST)).toBe(MAX_GUEST_CONSOLES);
    gw.letIn(); // too late: nothing is spliced, as the request it answers is gone
    await until('the late answer to find no request from the proxy', () => gw.held[1]!.destroyed);
    expect(await whichClosed(gw, guestId, open)).toEqual([]);
    // The promise went back, and with it the window: the next open closes the idle one as it would have.
    gw.holdFor = undefined;
    const next = openConsole(port, GUEST);
    expect((await next.ready)?.ok).toBe(true);
    await until('the idle chat to be closed for the next one', () => open[0]!.isClosed());
    expect(open.filter((c) => c.isClosed())).toEqual([open[0]]);
  });

  it('a console promised as room but used again before the new one connects stays: the new one is closed with 1008 (rare)', async () => {
    const { port, gw, guestId, access, app } = await world();
    const open: Array<ReturnType<typeof openConsole>> = [];
    for (let i = 0; i < MAX_GUEST_CONSOLES; i++) {
      const c = openConsole(port, GUEST);
      expect((await c.ready)?.ok).toBe(true);
      open.push(c);
      await new Promise((r) => setTimeout(r, 5));
    }
    laterOn();
    gw.holdFor = guestId;
    const ninth = openConsole(port, GUEST);
    const codes: Array<{ code: number; reason: string }> = [];
    ninth.ws.addEventListener('close', (ev: { code: number; reason: string }) => codes.push({ code: ev.code, reason: ev.reason }));
    await until("the agent to hold the new chat's upgrade", () => gw.held.length === 1);
    expect((await open[0]!.call('back', 'chat.history'))?.ok).toBe(true); // the one promised, used again
    const warn = vi.spyOn(app.log, 'warn');
    gw.letIn();
    await until('the new chat to be closed', () => ninth.isClosed());
    expect(codes).toEqual([{ code: 1008, reason: `refused: you have ${MAX_GUEST_CONSOLES} chats open; close one` }]);
    expect(await whichClosed(gw, guestId, open)).toEqual([]);
    expect(access.openGuests('a1', GUEST)).toBe(MAX_GUEST_CONSOLES);
    expect(warn.mock.calls.filter((c) => c.includes('console.guest_too_many' as never))).toHaveLength(1);
    expect(warn.mock.calls.some((c) => c.includes('console.guest_oldest_closed' as never))).toBe(false);
  });

  it(`at most ${MAX_GUEST_CONSOLES} of a guest's chats may be connecting at once; one more is not let in`, async () => {
    const { port, gw, guestId, access } = await world();
    gw.holdFor = guestId;
    const { connect } = await import('node:net');
    const knock = async () => {
      const sock = connect(port, '127.0.0.1');
      toClose.push({ close: () => sock.destroy() });
      sock.on('error', () => {});
      const state = { gone: false, got: Buffer.alloc(0) };
      sock.on('close', () => { state.gone = true; });
      sock.on('data', (d: Buffer) => { state.got = Buffer.concat([state.got, d]); });
      await new Promise((r) => sock.once('connect', r));
      sock.write([
        'GET /v1/agents/a1/console-ui HTTP/1.1', `Host: 127.0.0.1:${port}`, 'Upgrade: websocket', 'Connection: Upgrade',
        `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}`, 'Sec-WebSocket-Version: 13', `Cookie: hbu=${GUEST}`, '', '',
      ].join('\r\n'));
      return state;
    };
    const waiting = [];
    for (let i = 0; i < MAX_GUEST_CONSOLES; i++) waiting.push(await knock());
    await until(`the agent to hold ${MAX_GUEST_CONSOLES} upgrades`, () => gw.held.length === MAX_GUEST_CONSOLES);
    const extra = await knock();
    await until('the one more to be closed at the door', () => extra.gone);
    expect(extra.got.length).toBe(0);
    expect(gw.held).toHaveLength(MAX_GUEST_CONSOLES);
    expect(access.openGuests('a1', GUEST, 'connecting')).toBe(MAX_GUEST_CONSOLES);
    expect(waiting.some((w) => w.gone)).toBe(false);
  });

  it(`tabs in use do not close each other: with all ${MAX_GUEST_CONSOLES} used within GUEST_IDLE_TO_CLOSE_MS, one more is refused, and the tab closed for room, reconnecting, closes nothing`, async () => {
    const { port, access, gw, guestId } = await world();
    const open: Array<ReturnType<typeof openConsole>> = [];
    for (let i = 0; i < MAX_GUEST_CONSOLES; i++) {
      const c = openConsole(port, GUEST);
      expect((await c.ready)?.ok).toBe(true);
      open.push(c);
    }
    laterOn();
    // All but the first are used again.
    for (const [i, c] of open.entries()) if (i) expect((await c.call(`use-${i}`, 'chat.history'))?.ok).toBe(true);
    // A ninth tab: the first, unused, is closed to make room.
    const ninth = openConsole(port, GUEST);
    expect((await ninth.ready)?.ok).toBe(true);
    await until('the unused chat to be closed for room', () => open[0]!.isClosed());
    // The closed tab reconnects, again and again: the eight open are all in use, so it is refused each time.
    for (let attempt = 0; attempt < 3; attempt++) {
      const again = openConsole(port, GUEST);
      expect(await again.ready).toBeUndefined();
      expect(again.isClosed()).toBe(true);
    }
    expect(await whichClosed(gw, guestId, [...open.slice(1), ninth])).toEqual([]);
    expect(access.openGuests('a1', GUEST)).toBe(MAX_GUEST_CONSOLES);
    expect((await ninth.call('still', 'chat.history'))?.ok).toBe(true);
  });

  it('two opens at once with one idle chat: the first is promised its place (closing it once connected), the second is refused at the door, before upgrading, and is not a visit', async () => {
    const { port, access, app, gw, guestId } = await world();
    const guestUpgrades = () => gw.upgrades.filter((u) => u.headers['x-hatchabot-user'] === guestId).length;
    const open: Array<ReturnType<typeof openConsole>> = [];
    for (let i = 0; i < MAX_GUEST_CONSOLES; i++) {
      const c = openConsole(port, GUEST);
      expect((await c.ready)?.ok).toBe(true);
      open.push(c);
    }
    laterOn();
    // All but the first are used again: one idle chat.
    for (const [i, c] of open.entries()) if (i) expect((await c.call(`use-${i}`, 'chat.history'))?.ok).toBe(true);
    const names = vi.spyOn(access, 'nameGuests');
    const info = vi.spyOn(app.log, 'info');
    const both = [openConsole(port, GUEST), openConsole(port, GUEST)];
    const ready = await Promise.all(both.map((c) => c.ready));
    expect(ready.filter((r) => r?.ok)).toHaveLength(1);
    expect(ready.filter((r) => r === undefined)).toHaveLength(1);
    expect(guestUpgrades()).toBe(MAX_GUEST_CONSOLES + 1); // the one refused never reached the agent
    await until('the idle chat to be closed for room', () => open[0]!.isClosed());
    expect(await whichClosed(gw, guestId, open)).toEqual([open[0]]);
    expect(access.openGuests('a1', GUEST)).toBe(MAX_GUEST_CONSOLES);
    expect(info.mock.calls.filter((c) => c.includes('console.guest_opened' as never))).toHaveLength(1);
    expect(names).toHaveBeenCalledTimes(1);
  });

  it(`chats unused for GUEST_ROOM_EVERY_MS or more (a phone that slept) may always be closed for room: three opens within a minute each close one`, async () => {
    const { port, access, gw, guestId } = await world();
    const open: Array<ReturnType<typeof openConsole>> = [];
    for (let i = 0; i < MAX_GUEST_CONSOLES; i++) {
      const c = openConsole(port, GUEST);
      expect((await c.ready)?.ok).toBe(true);
      open.push(c);
      await new Promise((r) => setTimeout(r, 5)); // each a little later than the last
    }
    laterOn(GUEST_ROOM_EVERY_MS + 1000);
    for (let k = 0; k < 3; k++) {
      const c = openConsole(port, GUEST);
      expect((await c.ready)?.ok).toBe(true);
      await until(`chat ${k} to be closed for room`, () => open[k]!.isClosed());
      laterOn(20_000);
    }
    expect(await whichClosed(gw, guestId, open)).toEqual(open.slice(0, 3));
    expect(access.openGuests('a1', GUEST)).toBe(MAX_GUEST_CONSOLES);
  });

  it('a chat being answered is not idle: the tab watching a reply stream for minutes without typing is not the one closed', async () => {
    const { port, gw, guestId, token } = await world();
    const open: Array<ReturnType<typeof openConsole>> = [];
    for (let i = 0; i < MAX_GUEST_CONSOLES; i++) {
      const c = openConsole(port, GUEST);
      expect((await c.ready)?.ok).toBe(true);
      open.push(c);
      await new Promise((r) => setTimeout(r, 5));
    }
    const sessionKey = guestConsoleSessionKey(token, 'recipe', GUEST);
    const conns = gw.conns.filter((c) => c.identity === guestId);
    expect(conns).toHaveLength(MAX_GUEST_CONSOLES);
    const a = open[0]!, toA = conns[0]!.send;
    // Tab A asks; the others are used a little later.
    expect((await a.call('say', 'chat.send', { message: 'plan my week' }))?.ok).toBe(true);
    laterOn(30_000);
    for (const [i, c] of open.entries()) if (i) expect((await c.call(`use-${i}`, 'chat.history'))?.ok).toBe(true);
    // A's answer streams, a piece every 30 s, for five minutes; at minute 3 a ninth opens.
    const stream = async (seq: number) => {
      laterOn(30_000);
      toA({ type: 'event', event: 'chat', payload: { sessionKey, state: 'delta', seq } });
      await until(`piece ${seq} of the answer to reach the tab`, () => a.got.some((m) => m.event === 'chat' && m.payload?.seq === seq));
    };
    for (let seq = 0; seq < 5; seq++) await stream(seq);
    const ninth = openConsole(port, GUEST);
    expect((await ninth.ready)?.ok).toBe(true);
    await until('the least recently active tab not being answered to be closed', () => open[1]!.isClosed());
    for (let seq = 5; seq < 9; seq++) await stream(seq);
    expect(a.isClosed()).toBe(false);
    expect(open.filter((c) => c.isClosed())).toEqual([open[1]]);
  });

  it('a chat whose answer is a long run, acknowledged and then only agent events for minutes, is being answered: not the one closed', async () => {
    const { port, gw, guestId, token } = await world();
    gw.answer = (method, params) => (method === 'chat.send' ? { runId: params?.idempotencyKey, status: 'started' } : undefined);
    const open: Array<ReturnType<typeof openConsole>> = [];
    for (let i = 0; i < MAX_GUEST_CONSOLES; i++) {
      const c = openConsole(port, GUEST);
      expect((await c.ready)?.ok).toBe(true);
      open.push(c);
      await new Promise((r) => setTimeout(r, 5));
    }
    const sessionKey = guestConsoleSessionKey(token, 'recipe', GUEST);
    const conns = gw.conns.filter((c) => c.identity === guestId);
    const a = open[0]!, toA = conns[0]!.send;
    // Tab A asks; the agent acknowledges at once (the run started); the others are used a little later.
    expect((await a.call('say', 'chat.send', { message: 'plan my week', idempotencyKey: 'run-a' }))?.payload).toEqual({ runId: 'run-a', status: 'started' });
    laterOn(30_000);
    for (const [i, c] of open.entries()) if (i) expect((await c.call(`use-${i}`, 'chat.history'))?.ok).toBe(true);
    // Three minutes of tool work: agent events only, no chat event.
    for (let seq = 0; seq < 6; seq++) {
      laterOn(30_000);
      toA({ type: 'event', event: 'agent', payload: { runId: 'run-a', sessionKey, seq, stream: 'tool', data: {} } });
      await until(`agent event ${seq} to reach the tab`, () => a.got.some((m) => m.event === 'agent' && m.payload?.seq === seq));
    }
    const ninth = openConsole(port, GUEST);
    expect((await ninth.ready)?.ok).toBe(true);
    await until('the least recently active tab not being answered to be closed', () => open[1]!.isClosed());
    expect(a.isClosed()).toBe(false);
    expect(open.filter((c) => c.isClosed())).toEqual([open[1]]);
  });

  it('a chat still being sent what waits after the agent closed stays counted and closable: web chat turned off then closes it', async () => {
    const { port, app, gw, guestId, access } = await world();
    const { connect } = await import('node:net');
    const sock = connect(port, '127.0.0.1');
    toClose.push({ close: () => sock.destroy() });
    sock.on('error', () => {});
    let got = 0;
    let head = '';
    let gone = false;
    sock.on('data', (d: Buffer) => { got += d.length; if (head.length < 4096) head += d.toString('latin1'); });
    sock.on('close', () => { gone = true; });
    await new Promise((r) => sock.once('connect', r));
    sock.write([
      'GET /v1/agents/a1/console-ui HTTP/1.1', `Host: 127.0.0.1:${port}`, 'Upgrade: websocket', 'Connection: Upgrade',
      `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}`, 'Sec-WebSocket-Version: 13', `Cookie: hbu=${GUEST}`, '', '',
    ].join('\r\n'));
    await until('the chat to be challenged', () => head.includes('connect.challenge'));
    const conn = gw.conns.find((c) => c.identity === guestId)!;
    // The browser stops reading; the agent sends 24 MB and closes, its close read with the end of it.
    sock.pause();
    const size = 24 * 1024 * 1024;
    const frame = encodeFrame(0x1, Buffer.from(JSON.stringify({ type: 'event', event: 'chat', payload: { text: 'x'.repeat(size) } })), false);
    conn.write(frame.subarray(0, frame.length - 100));
    await until('the proxy to take what the agent sent so far', () => conn.unsent() === 0);
    conn.write(Buffer.concat([frame.subarray(frame.length - 100), encodeFrame(0x8, Buffer.from([0x03, 0xe8]), false)]));
    conn.end();
    await until('the proxy to close its side to the agent', () => conn.closed());
    expect(access.openGuests('a1', GUEST)).toBe(1); // still counted while it drains
    const off = await app.inject({ method: 'PUT', url: `/v1/agents/a1/members/${GUEST}/web-chat`, headers: { 'x-hatchabot-owner': OWNER }, payload: { on: false } });
    expect(off.statusCode).toBe(200);
    await until('the draining chat to stop counting once web chat is off', () => access.openGuests('a1', GUEST) === 0);
    sock.resume();
    await until('the draining chat to be closed', () => gone);
    expect(got).toBeLessThan(size); // closed: the rest never came
  });

  it('an upload refused once whole puts back what its pieces marked: that chat is as idle as before it', async () => {
    const { port } = await world();
    // R: a chat over a plain socket, so its message can arrive in pieces.
    const { connect } = await import('node:net');
    const r = connect(port, '127.0.0.1');
    toClose.push({ close: () => r.destroy() });
    r.on('error', () => {});
    let rGot = '';
    let rGone = false;
    r.on('data', (d: Buffer) => { rGot += d.toString('latin1'); });
    r.on('close', () => { rGone = true; });
    await new Promise((res) => r.once('connect', res));
    r.write([
      'GET /v1/agents/a1/console-ui HTTP/1.1', `Host: 127.0.0.1:${port}`, 'Upgrade: websocket', 'Connection: Upgrade',
      `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}`, 'Sec-WebSocket-Version: 13', `Cookie: hbu=${GUEST}`, '', '',
    ].join('\r\n'));
    await until("R's chat to be challenged", () => rGot.includes('connect.challenge'));
    await new Promise((res) => setTimeout(res, 5));
    const open: Array<ReturnType<typeof openConsole>> = [];
    for (let i = 1; i < MAX_GUEST_CONSOLES; i++) {
      const c = openConsole(port, GUEST);
      expect((await c.ready)?.ok).toBe(true);
      open.push(c);
      await new Promise((res) => setTimeout(res, 5));
    }
    laterOn();
    // R sends a large message (its pieces count as it arrives), but it is not a request: refused once whole.
    const upload = encodeFrame(0x1, Buffer.from(JSON.stringify({ type: 'event', id: 'u1', method: 'chat.send', params: { message: 'w'.repeat(20_000) } })), true);
    for (let at = 0; at < upload.length; at += 5000) {
      r.write(upload.subarray(at, at + 5000));
      await new Promise((res) => setTimeout(res, 30));
    }
    await until("R's upload to be refused once whole", () => rGot.includes('FORBIDDEN'));
    // R is the least recently used again: a ninth closes it.
    const ninth = openConsole(port, GUEST);
    expect((await ninth.ready)?.ok).toBe(true);
    await until('R to be closed for the ninth', () => rGone);
    expect(open.filter((c) => c.isClosed())).toEqual([]);
  });

  it(`idle tabs reconnecting do not close each other in turn: one is closed for room at most once in GUEST_ROOM_EVERY_MS (${GUEST_ROOM_EVERY_MS / 60_000} min); within it, one more is refused`, async () => {
    const { port, access, gw, guestId } = await world();
    const open: Array<ReturnType<typeof openConsole>> = [];
    for (let i = 0; i < MAX_GUEST_CONSOLES; i++) {
      const c = openConsole(port, GUEST);
      expect((await c.ready)?.ok).toBe(true);
      open.push(c);
      await new Promise((r) => setTimeout(r, 5)); // each a little later than the last
    }
    laterOn();
    // A ninth: the first, idle, is closed for it.
    const ninth = openConsole(port, GUEST);
    expect((await ninth.ready)?.ok).toBe(true);
    await until('the idle chat to be closed for the ninth', () => open[0]!.isClosed());
    // The closed tab reconnects every minute, the others idle (under GUEST_ROOM_EVERY_MS): within the window it is refused each time.
    for (let attempt = 0; attempt < 3; attempt++) {
      laterOn(60_000);
      const again = openConsole(port, GUEST);
      expect(await again.ready).toBeUndefined();
      expect(again.isClosed()).toBe(true);
    }
    expect(await whichClosed(gw, guestId, [...open, ninth])).toEqual([open[0]]);
    // Used again, then idle once more (under GUEST_ROOM_EVERY_MS) past the window: one more may close the least recently used.
    for (const [i, c] of [...open.slice(1), ninth].entries()) expect((await c.call(`again-${i}`, 'chat.history'))?.ok).toBe(true);
    laterOn(GUEST_ROOM_EVERY_MS - 3 * 60_000 + 1000);
    const later = openConsole(port, GUEST);
    expect((await later.ready)?.ok).toBe(true);
    await until('the least recently used to be closed past the window', () => open[1]!.isClosed());
    expect(open.filter((c) => c.isClosed())).toEqual([open[0], open[1]]);
  });

  it('a wall clock set forward makes no chat idle: past the limit, one more is refused and none is closed', async () => {
    const { port, gw, guestId } = await world();
    const open: Array<ReturnType<typeof openConsole>> = [];
    for (let i = 0; i < MAX_GUEST_CONSOLES; i++) {
      const c = openConsole(port, GUEST);
      expect((await c.ready)?.ok).toBe(true);
      open.push(c);
    }
    vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true });
    vi.setSystemTime(Date.now() + 10 * 60_000);
    const ninth = openConsole(port, GUEST);
    expect(await ninth.ready).toBeUndefined();
    expect(ninth.isClosed()).toBe(true);
    expect(await whichClosed(gw, guestId, open)).toEqual([]);
  });

  it(`a chat the agent never answers gives up its place after GUEST_CONNECT_TIMEOUT_MS: both sides are closed, and console.guest_connect_timeout is logged`, async () => {
    const { port, gw, guestId, access, app } = await world();
    gw.holdFor = guestId;
    // The 30 s are up when the test says.
    const limits = connectLimits();
    const warn = vi.spyOn(app.log, 'warn');
    const { connect } = await import('node:net');
    const sock = connect(port, '127.0.0.1');
    toClose.push({ close: () => sock.destroy() });
    sock.on('error', () => {});
    await new Promise((r) => sock.once('connect', r));
    let gone = false;
    sock.on('close', () => { gone = true; });
    sock.write([
      'GET /v1/agents/a1/console-ui HTTP/1.1', `Host: 127.0.0.1:${port}`, 'Upgrade: websocket', 'Connection: Upgrade',
      `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}`, 'Sec-WebSocket-Version: 13', `Cookie: hbu=${GUEST}`, '', '',
    ].join('\r\n'));
    await until("the agent to hold the chat's upgrade", () => gw.held.length === 1);
    expect(access.openGuests('a1', GUEST, 'connecting')).toBe(1);
    expect(warn.mock.calls.some((c) => c.includes('console.guest_connect_timeout' as never))).toBe(false);
    expect(limits.started()).toBe(1);
    limits.timeUp();
    await until('the chat to be closed when its time to connect is up', () => gone);
    expect(access.openGuests('a1', GUEST)).toBe(0);
    expect(warn.mock.calls.filter((c) => c.includes('console.guest_connect_timeout' as never))).toHaveLength(1);
    await until('the proxy to give up its request to the agent', () => gw.held[0]!.destroyed);
  });

  it('room promised is their least recently active connected console, counted as gone at once and closed only when kept; released, nothing is; used again or gone meanwhile, nothing is', async () => {
    const { access } = await world();
    const closed: string[] = [];
    const how = { idleFor: 60_000, every: GUEST_ROOM_EVERY_MS };
    const long = performance.now() - 120_000; // two minutes ago
    access.trackGuest('agent-one', 'user-x', () => closed.push('agent-one destroyed'), { lastActive: () => long + 5, evict: () => closed.push('agent-one') });
    access.trackGuest('agent-two', 'user-x', () => {}, { lastActive: () => long + 1, evict: () => closed.push('agent-two'), connecting: () => true });
    access.trackGuest('agent-one', 'user-y', () => {}, { lastActive: () => long, evict: () => closed.push('user-y') });
    access.trackGuest('agent-four', 'user-x', () => {}, { lastActive: () => performance.now(), evict: () => closed.push('agent-four') });
    const first = access.promiseRoom('user-x', how)!;
    expect(first).toBeDefined();
    expect(closed).toEqual([]);
    expect(access.openGuests(undefined, 'user-x')).toBe(2); // agent-one counted as gone
    // A second open at once: the one connecting and the one used lately are passed over, so none.
    expect(access.promiseRoom('user-x', how)).toBeUndefined();
    first.release();
    first.release();
    expect(closed).toEqual([]);
    expect(access.openGuests(undefined, 'user-x')).toBe(3);
    // Released, the window went back too: it may be promised again, and kept.
    const again = access.promiseRoom('user-x', how)!;
    expect(again.keep()).toEqual({ closed: 'agent-one' });
    expect(again.keep()).toEqual({});
    again.release();
    expect(closed).toEqual(['agent-one']);
    expect(access.openGuests(undefined, 'user-x')).toBe(2);
    // Within the window, another idle one is not promised; one unused for GUEST_ROOM_EVERY_MS (a phone that slept) is.
    access.trackGuest('agent-five', 'user-x', () => {}, { lastActive: () => long, evict: () => closed.push('agent-five') });
    expect(access.promiseRoom('user-x', how)).toBeUndefined();
    access.trackGuest('agent-six', 'user-x', () => {}, { lastActive: () => performance.now() - GUEST_ROOM_EVERY_MS - 1000, evict: () => closed.push('agent-six') });
    expect(access.promiseRoom('user-x', how)!.keep()).toEqual({ closed: 'agent-six' });
    // Used again before the new one connects: refused, nothing closed, and promised no more.
    let used = long;
    access.trackGuest('agent-one', 'user-z', () => {}, { lastActive: () => used, evict: () => closed.push('user-z') });
    const z = access.promiseRoom('user-z', how)!;
    expect(access.openGuests(undefined, 'user-z')).toBe(0);
    used = performance.now();
    expect(z.keep()).toEqual({ refused: true });
    expect(access.openGuests(undefined, 'user-z')).toBe(1);
    used = long; // idle again: the window went back
    // Gone meanwhile (it closed by itself): its place is free, nothing more is closed.
    const forgetW = access.trackGuest('agent-one', 'user-w', () => {}, { lastActive: () => long, evict: () => closed.push('user-w') });
    const w = access.promiseRoom('user-w', how)!;
    forgetW();
    expect(w.keep()).toEqual({});
    expect(access.promiseRoom('user-z', how)!.keep()).toEqual({ closed: 'agent-one' });
    expect(closed).toEqual(['agent-one', 'agent-six', 'user-z']);
  });

  it("what a guest's chats hold is kept as a running total of their changes", async () => {
    const { access } = await world();
    expect(access.addGuestHeld('user-x', 100)).toBe(100);
    expect(access.addGuestHeld('user-y', 7)).toBe(7);
    expect(access.addGuestHeld('user-x', 50)).toBe(150);
    expect(access.addGuestHeld('user-x', 0)).toBe(150);
    expect(access.addGuestHeld('user-x', -150)).toBe(0);
    expect(access.addGuestHeld('user-y', -7)).toBe(0);
  });

  it('a guest dropped while the gateway is still answering (web chat switched off) leaves nothing open, and is not counted', async () => {
    const { port, gw, guestId, access } = await world();
    gw.holdFor = guestId;
    const { connect } = await import('node:net');
    const sock = connect(port, '127.0.0.1');
    toClose.push({ close: () => sock.destroy() });
    sock.on('error', () => {});
    await new Promise((r) => sock.once('connect', r));
    sock.write([
      'GET /v1/agents/a1/console-ui HTTP/1.1', `Host: 127.0.0.1:${port}`, 'Upgrade: websocket', 'Connection: Upgrade',
      `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}`, 'Sec-WebSocket-Version: 13', `Cookie: hbu=${GUEST}`, '', '',
    ].join('\r\n'));
    await until("the agent to hold the chat's upgrade", () => gw.held.length === 1);
    expect(access.openGuests('a1', GUEST)).toBe(1); // counted while it connects
    let closed = false;
    sock.on('close', () => { closed = true; });
    expect(access.dropGuests('a1', GUEST)).toBe(1);
    await until('the proxy to give up its request to the agent', () => gw.held[0]!.destroyed);
    await until('the chat to be closed', () => closed);
    expect(access.openGuests('a1', GUEST)).toBe(0);
  });

  it("a console's forget works once: a late second call leaves a newer one counted", async () => {
    const { access } = await world();
    const forgetA = access.trackGuest('a1', 'user-a', () => {});
    forgetA();
    const forgetB = access.trackGuest('a1', 'user-b', () => {});
    forgetA(); // the socket and its upstream both closing
    expect(access.openGuests('a1', 'user-b')).toBe(1);
    expect(access.openGuests('a1')).toBe(1);
    forgetB();
    expect(access.openGuests('a1')).toBe(0);
  });

  it('preserves membership and admin scopes across an unrelated owner config edit and reconnects', async () => {
    const { port, gw, ownerId, guestId } = await world();
    let config = { messages: { ackReaction: '👍' }, gateway: { auth: {
      trustedProxy: { allowUsers: [ownerId, guestId] },
      identityScopes: { [ownerId]: ['operator.admin'] },
    } } };
    gw.allow = new Set(config.gateway.auth.trustedProxy.allowUsers);
    gw.scopes = id => config.gateway.auth.identityScopes[id ?? ''] ?? ['operator.read', 'operator.write'];
    gw.answer = (method, params) => {
      if (method === 'config.get') return { config, hash: 'fixture-hash' };
      if (method === 'config.set') {
        config = JSON.parse(params.raw);
        gw.allow = new Set(config.gateway.auth.trustedProxy.allowUsers);
        return { ok: true };
      }
    };
    const owner = openConsole(port, OWNER);
    expect((await owner.ready).ok).toBe(true);
    const guest = openConsole(port, GUEST);
    expect((await guest.ready).ok).toBe(true);
    const { payload } = await owner.call('read', 'config.get');
    payload.config.messages.ackReaction = '✅';
    expect((await owner.call('save', 'config.set', { baseHash: payload.hash, raw: JSON.stringify(payload.config) })).ok).toBe(true);
    expect(config.messages.ackReaction).toBe('✅');
    gw.dropAll();
    await until('both consoles to disconnect', () => owner.isClosed() && guest.isClosed());
    for (const [user, scopes] of [[OWNER, ['operator.admin']], [GUEST, ['operator.read', 'operator.write']]] as const) {
      expect(await openConsole(port, user).ready).toMatchObject({ ok: true, payload: { auth: { scopes } } });
    }
  });

  it("the owner's roster, admin calls and reconnect keep working with a fixed gateway close reason", async () => {
    const { port, gw, ownerId } = await world();
    const path = '/v1/agents/a1/console-ui?owner-compressed';
    const roster = [{ mode: 'gateway', reason: 'self' }, { mode: 'webchat', user: { id: 'owner-profile', email: '<redacted>', name: 'Keeper' } },
      { mode: 'webchat', user: { id: 'guest-profile', email: '<redacted>', name: 'Anna' } }];
    for (const code of [4001, 1005]) {
      const c = openConsole(port, OWNER, {}, path);
      const hello = await c.ready;
      expect(hello.payload.snapshot.presence).toEqual(roster);
      expect(c.ws.extensions).toContain('permessage-deflate');
      const headers = gw.upgrades.filter(u => u.url === '/?owner-compressed').at(-1)!.headers;
      expect(headers['x-hatchabot-user']).toBe(ownerId);
      expect(headers['x-openclaw-scopes']).toBeUndefined();
      const connection = gw.conns.filter(conn => conn.url === '/?owner-compressed').at(-1)!;
      connection.send({ type: 'event', event: 'presence', seq: 2, payload: { presence: gw.roster } });
      expect((await c.call('admin', 'config.get')).ok).toBe(true);
      expect(c.got.find(m => m.seq === 2).payload.presence).toEqual(roster);
      const closed = new Promise<{ code: number; reason: string }>(resolve => c.ws.addEventListener('close', resolve, { once: true }));
      const bytes = Buffer.from('  refused ' + ownerId);
      bytes.writeUInt16BE(code);
      connection.write(encodeFrame(8, code === 1005 ? Buffer.alloc(0) : bytes, false));
      expect(await closed).toMatchObject({ code, reason: code === 1005 ? '' : 'Gateway closed the connection' });
    }
  });

  /**
   * A guest's new chat at the door, step by step and in this order (HB-0645):
   * the chats still connecting are counted, then all of theirs; past the
   * limit, room is promised; then the time it has to connect starts, from
   * when it was let in, which is also when it was last used until it is.
   */
  describe('the door, in order (HB-0645)', () => {
    /** A browser that asks for a console and then sends nothing at all. */
    const knock = async (port: number) => {
      const { connect } = await import('node:net');
      const sock = connect(port, '127.0.0.1');
      toClose.push({ close: () => sock.destroy() });
      sock.on('error', () => {});
      const state = { gone: false, got: Buffer.alloc(0) };
      sock.on('close', () => { state.gone = true; });
      sock.on('data', (d: Buffer) => { state.got = Buffer.concat([state.got, d]); });
      await new Promise((r) => sock.once('connect', r));
      sock.write([
        'GET /v1/agents/a1/console-ui HTTP/1.1', `Host: 127.0.0.1:${port}`, 'Upgrade: websocket', 'Connection: Upgrade',
        `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}`, 'Sec-WebSocket-Version: 13', `Cookie: hbu=${GUEST}`, '', '',
      ].join('\r\n'));
      return state;
    };
    const realSetTimeout = globalThis.setTimeout;
    /** What the door logged: its refusals, and the chats it closed for room. */
    const doorLog = (warn: { mock: { calls: unknown[][] } }) => warn.mock.calls.filter(([, msg]) => typeof msg === 'string' && /^console\.guest_(too_many|oldest_closed|connect_timeout)/.test(msg));
    const openAll = async (port: number, n = MAX_GUEST_CONSOLES) => {
      const open: Array<ReturnType<typeof openConsole>> = [];
      for (let i = 0; i < n; i++) {
        const c = openConsole(port, GUEST);
        expect((await c.ready)?.ok).toBe(true);
        open.push(c);
        await new Promise((r) => realSetTimeout(r, 5)); // each a little later than the last
      }
      return open;
    };

    it(`chats still connecting are counted first: with all ${MAX_GUEST_CONSOLES} places taken by ones connecting, one more is refused as too many connecting, before room is looked for, with no time limit started and no room promised`, async () => {
      const { port, gw, guestId, access, app } = await world();
      const open = await openAll(port);
      // All unused for GUEST_ROOM_EVERY_MS (phones that slept): room can always be made from them.
      laterOn(GUEST_ROOM_EVERY_MS + 1000);
      gw.holdFor = guestId;
      const limits = connectLimits();
      const warn = vi.spyOn(app.log, 'warn');
      const knocks = [];
      for (let i = 0; i < MAX_GUEST_CONSOLES; i++) {
        knocks.push(await knock(port));
        await until(`the agent to hold upgrade ${i + 1}`, () => gw.held.length === i + 1);
      }
      // Each was promised one of the eight as its room: those count as gone, the ones connecting in their place.
      expect(access.openGuests('a1', GUEST, 'connecting')).toBe(MAX_GUEST_CONSOLES);
      expect(access.openGuests('a1', GUEST)).toBe(MAX_GUEST_CONSOLES);
      expect(limits.started()).toBe(MAX_GUEST_CONSOLES);
      expect(doorLog(warn)).toEqual([]);
      const extra = await knock(port);
      await until('the one more to be closed at the door', () => extra.gone);
      expect(extra.got.length).toBe(0);
      expect(gw.held).toHaveLength(MAX_GUEST_CONSOLES); // it never reached the agent
      expect(limits.started()).toBe(MAX_GUEST_CONSOLES); // nor started a time limit
      // Refused for the ones connecting, not for want of room (there is none left to promise, which would say "too many").
      expect(doorLog(warn)).toEqual([[{ agent: 'a1', userId: GUEST }, 'console.guest_too_many_connecting']]);
      // It promised nothing: as the eight connect, each closes the one promised to it, and no more is closed.
      gw.letIn();
      await until('each chat promised as room to be closed as its new one connects', () => open.every((c) => c.isClosed()));
      await until('none to be connecting', () => access.openGuests('a1', GUEST, 'connecting') === 0);
      expect(knocks.filter((k) => k.gone)).toEqual([]);
      expect(access.openGuests('a1', GUEST)).toBe(MAX_GUEST_CONSOLES);
      expect(doorLog(warn).slice(1)).toEqual(Array(MAX_GUEST_CONSOLES).fill([{ agent: 'a1', userId: GUEST }, 'console.guest_oldest_closed']));
    });

    it(`with all ${MAX_GUEST_CONSOLES} chats in use, one more is refused at the door as too many, logged with why, with no time limit started, and never reaches the agent`, async () => {
      const { port, gw, guestId, access, app } = await world();
      const open = await openAll(port);
      const guestUpgrades = () => gw.upgrades.filter((u) => u.headers['x-hatchabot-user'] === guestId).length;
      const before = guestUpgrades();
      const limits = connectLimits();
      const warn = vi.spyOn(app.log, 'warn');
      const extra = await knock(port);
      await until('the one more to be closed at the door', () => extra.gone);
      expect(extra.got.length).toBe(0);
      expect(guestUpgrades()).toBe(before);
      expect(limits.started()).toBe(0);
      expect(doorLog(warn)).toEqual([[{ agent: 'a1', userId: GUEST, why: `you have ${MAX_GUEST_CONSOLES} chats open; close one` }, 'console.guest_too_many']]);
      expect(await whichClosed(gw, guestId, open)).toEqual([]);
      expect(access.openGuests('a1', GUEST)).toBe(MAX_GUEST_CONSOLES);
      expect(access.openGuests('a1', GUEST, 'connecting')).toBe(0);
    });

    it('the time to connect runs from the door until the agent answers: one that connects in time is not closed by it; one that does not is closed at it, logged, and stops counting', async () => {
      const { port, gw, guestId, access, app } = await world();
      const limits = connectLimits();
      const warn = vi.spyOn(app.log, 'warn');
      const quick = openConsole(port, GUEST);
      expect((await quick.ready)?.ok).toBe(true);
      expect(limits.started()).toBe(1);
      // Its time is up: it connected in time, so nothing comes of it.
      limits.timeUp();
      expect((await quick.call('in-time', 'chat.history'))?.ok).toBe(true);
      expect(doorLog(warn)).toEqual([]);
      gw.holdFor = guestId;
      const slow = await knock(port);
      await until("the agent to hold the slow chat's upgrade", () => gw.held.length === 1);
      expect(limits.started()).toBe(2);
      expect(access.openGuests('a1', GUEST, 'connecting')).toBe(1);
      limits.timeUp();
      await until('the slow chat to be closed when its time to connect is up', () => slow.gone);
      expect(slow.got.length).toBe(0);
      expect(doorLog(warn)).toEqual([[{ agent: 'a1', userId: GUEST }, 'console.guest_connect_timeout']]);
      await until('the slow chat to stop counting', () => access.openGuests('a1', GUEST) === 1);
      expect(access.openGuests('a1', GUEST, 'connecting')).toBe(0);
      expect(quick.isClosed()).toBe(false);
      expect((await quick.call('still', 'chat.history'))?.ok).toBe(true);
    });

    it('a chat was last used when it was let in, until it is used: the time it spent connecting counts as unused, so one that never sends is the one closed for room', async () => {
      const { port, gw, guestId, access } = await world();
      const open = await openAll(port, MAX_GUEST_CONSOLES - 1);
      gw.holdFor = guestId;
      const silent = await knock(port);
      await until("the agent to hold the silent chat's upgrade", () => gw.held.length === 1);
      // It takes GUEST_IDLE_TO_CLOSE_MS and more to connect; meanwhile the others are used.
      laterOn();
      for (const [i, c] of open.entries()) expect((await c.call(`use-${i}`, 'chat.history'))?.ok).toBe(true);
      gw.holdFor = undefined;
      gw.letIn();
      await until('the silent chat to be challenged', () => silent.got.toString('latin1').includes('connect.challenge'));
      expect(access.openGuests('a1', GUEST, 'connecting')).toBe(0);
      expect(access.openGuests('a1', GUEST)).toBe(MAX_GUEST_CONSOLES);
      // Unused since the door, so the least recently active: one more closes it, not one in use.
      const ninth = openConsole(port, GUEST);
      expect((await ninth.ready)?.ok).toBe(true);
      await until('the silent chat to be closed for the ninth', () => silent.gone);
      expect(open.filter((c) => c.isClosed())).toEqual([]);
      expect(access.openGuests('a1', GUEST)).toBe(MAX_GUEST_CONSOLES);
    });

    it("the door looks at each of the guest's open chats once, and at nobody else's", async () => {
      const { port, access } = await world();
      const long = performance.now() - GUEST_ROOM_EVERY_MS - 1000;
      const looks = new Map<string, number>();
      const evicted: string[] = [];
      for (let i = 0; i < MAX_GUEST_CONSOLES; i++) {
        const name = `tab-${i}`;
        looks.set(name, 0);
        access.trackGuest('a1', GUEST, () => {}, {
          connecting: () => { looks.set(name, looks.get(name)! + 1); return false; },
          lastActive: () => long + i,
          evict: () => evicted.push(name),
        });
      }
      let others = 0;
      access.trackGuest('a1', OTHER, () => {}, { connecting: () => { others++; return false; }, lastActive: () => { others++; return long; } });
      const c = openConsole(port, GUEST);
      expect((await c.ready)?.ok).toBe(true);
      // Room was made from the least recently active, as before…
      expect(evicted).toEqual(['tab-0']);
      // …by asking each of theirs whether it is still connecting once, in one pass (three passes asked it twice).
      expect([...looks.values()]).toEqual(Array(MAX_GUEST_CONSOLES).fill(1));
      expect(others).toBe(0);
    });
  });
});

describe('keeping the gateway in step', () => {
  it.each(['removal', 'runtime', 'owner', 'provider', 'stopped'] as const)('does not write stale console access after %s changes during its state probe', async (change) => {
    const w = await world({ allowUsers: 'missing-guest' });
    let provider = w.provider, release!: () => void, entered!: () => void;
    const barrier = new Promise<void>((resolve) => { release = resolve; });
    const entering = new Promise<void>((resolve) => { entered = resolve; });
    const original = w.provider.execShell.bind(w.provider);
    vi.spyOn(w.provider, 'execShell').mockImplementationOnce(async (...args) => { entered(); await barrier; return original(...args); });
    const access = new ConsoleAccess({ store: w.store, providerFor: () => provider, gatewayAddr: async () => ({ host: '127.0.0.1', port: w.gw.port }) });
    const pending = access.ensureReady(w.store.getAgent('a1')!, 'grant');
    await entering;
    if (change === 'removal') w.store.setMembershipWebChat('a1', GUEST, false);
    if (change === 'runtime') w.store.setAgentRuntimeRef('a1', 'mock://replacement');
    if (change === 'owner') (w.store as unknown as { db: Database.Database }).db.prepare('UPDATE agents SET owner_id = ? WHERE id = ?').run('replacement-owner', 'a1');
    if (change === 'provider') provider = new MockProvider();
    if (change === 'stopped') w.store.setAgentState('a1', 'STOPPED');
    release();
    expect(await pending).toMatchObject({ mode: 'unavailable' });
    expect([...w.provider.execLog, ...provider.execLog].filter(([cmd, arg]) =>
      (cmd === 'config' && arg === 'set') || (cmd === 'sh' && arg === 'consoleConfigBatch'))).toEqual([]);
  });

  it.each(['owner', 'runtime'] as const)('does not assign an obsolete owner role after %s changes during profile lookup', async (change) => {
    const w = await world({ ownerAdmin: false });
    let release!: () => void, entered!: () => void;
    const barrier = new Promise<void>((resolve) => { release = resolve; });
    const entering = new Promise<void>((resolve) => { entered = resolve; });
    const original = w.provider.exec.bind(w.provider);
    vi.spyOn(w.provider, 'exec').mockImplementation(async (...args) => {
      if (args[1].slice(0, 3).join(' ') === 'gateway call users.list') { entered(); await barrier; }
      return original(...args);
    });
    const pending = w.access.ensureReady(w.store.getAgent('a1')!);
    await entering;
    if (change === 'owner') (w.store as unknown as { db: Database.Database }).db.prepare('UPDATE agents SET owner_id = ? WHERE id = ?').run('replacement-owner', 'a1');
    else w.store.setAgentRuntimeRef('a1', 'mock://replacement');
    release();
    expect(await pending).toMatchObject({ mode: 'unavailable' });
    expect(w.provider.execLog.filter((argv) => argv.slice(0, 3).join(' ') === 'gateway call users.setRole')).toEqual([]);
  });

  it("adds a new guest's name before they connect", async () => {
    const { app, provider, guestId, ownerId, writes } = await world({ allowUsers: 'missing-guest', liveList: { reloadMs: 0 } });
    const res = await app.inject({ method: 'GET', url: '/v1/agents/a1/console/access', headers: { 'x-hatchabot-owner': GUEST } });
    expect(res.json().console).toBe('identity');
    expect(writes.map(w => w.names)).toEqual([[ownerId, guestId]]);
    expect(provider.secretShells).toContain('consoleConfigBatch');
    expect(provider.execLog).toContainEqual(['sh', 'consoleConfigBatch']);
    for (const identity of [ownerId, guestId]) expect(JSON.stringify([provider.execLog, provider.secretShells])).not.toContain(identity);
  });

  it("gives the owner's profile the owner role on the first open, and takes it from anyone else", async () => {
    const w = await world({ ownerAdmin: false });
    // The stand-in gateway grants admin once the role is set.
    w.provider.execResponses.set('gateway call users.setRole', { code: 0, stderr: '', stdout: '{}' });
    const origExec = w.provider.exec.bind(w.provider);
    (w.provider as any).exec = async (ref: string, argv: string[], o?: any) => {
      const r = await origExec(ref, argv, o);
      if (argv.join(' ').startsWith('gateway call users.setRole') && argv[4]?.includes(OWNER_PROFILE)) w.grantOwnerRole();
      return r;
    };
    const res = await w.app.inject({ method: 'GET', url: '/v1/agents/a1/console/access', headers: { 'x-hatchabot-owner': OWNER } });
    expect(res.json()).toEqual({ role: 'owner', console: 'identity' });
    const roles = w.provider.execLog.filter((a) => a.slice(0, 3).join(' ') === 'gateway call users.setRole').map((a) => JSON.parse(a[4]!));
    expect(roles).toEqual([{ profileId: OLD_OWNER_PROFILE, role: null }, { profileId: OWNER_PROFILE, role: OWNER_ROLE }]);
  });

  it('does not declare owner-role synchronization successful when an older owner could not be demoted', async () => {
    const w = await world({ ownerAdmin: false });
    const original = w.provider.exec.bind(w.provider);
    w.provider.exec = async (ref, argv, options) => {
      const result = await original(ref, argv, options);
      if (argv.slice(0, 3).join(' ') === 'gateway call users.setRole') {
        const change = JSON.parse(argv[4]!);
        if (change.profileId === OLD_OWNER_PROFILE) return { code: 1, stdout: '', stderr: 'fixture role write failed' };
        if (change.profileId === OWNER_PROFILE) w.grantOwnerRole();
      }
      return result;
    };
    const result = await w.access.ensureReady(w.store.getAgent('a1')!);
    expect(result).toMatchObject({ mode: 'unavailable', identity: true });
    const grants = w.provider.execLog.filter((argv) => argv.slice(0, 3).join(' ') === 'gateway call users.setRole')
      .map((argv) => JSON.parse(argv[4]!));
    expect(grants).toEqual([{ profileId: OLD_OWNER_PROFILE, role: null }]);
  });
});

describe('the list of names changes when access changes, not at a first open (2026-09-30)', () => {
  const NEW = 'user-new-guest';
  /**
   * Every console sync started from now on (ensureReady), to be waited for:
   * once they are done, all they would write is written (HB-1631).
   */
  const syncsStarted = (access: ConsoleAccess) => {
    const runs: Array<Promise<unknown>> = [];
    const run = access.ensureReady.bind(access);
    vi.spyOn(access, 'ensureReady').mockImplementation((...a) => { const p = run(...a); runs.push(p); return p; });
    return () => Promise.allSettled(runs);
  };
  const owner = { 'x-hatchabot-owner': OWNER };

  it("a web chat invite lists the guest when they join; their first open is let in at once and drops nobody's console", async () => {
    const w = await world({ authMode: 'accounts', liveList: { reloadMs: 250 } });
    const o = openConsole(w.port, OWNER);
    expect((await o.ready)?.ok).toBe(true);
    const inv = await w.app.inject({ method: 'POST', url: '/v1/agents/a1/invites', headers: owner, payload: { webChat: true } });
    expect(inv.statusCode).toBe(201);
    const join = await w.app.inject({ method: 'POST', url: '/v1/join', headers: { 'x-hatchabot-owner': NEW }, payload: { code: inv.json().code, name: 'Cara' } });
    expect(join.statusCode).toBe(201);
    const newId = consoleIdentity(w.token, 'guest', NEW);
    // Written at the join, before anyone asked for the console…
    await until('the join to write the list', () => w.writes.length === 1);
    expect(w.writes[0]!.names).toContain(newId);
    // …and the console/access their page asks first waits until the gateway took it.
    const acc = await w.app.inject({ method: 'GET', url: '/v1/agents/a1/console/access', headers: { 'x-hatchabot-owner': NEW } });
    expect(acc.json()).toMatchObject({ role: 'guest', console: 'identity' });
    expect(w.writes[0]!.effective).toBeDefined();
    // The reload happened then: the owner's console dropped at the grant, while the guest was not connected.
    expect(w.gw.dropped).toContain(w.ownerId);
    const o2 = openConsole(w.port, OWNER);
    expect((await o2.ready)?.ok).toBe(true);
    const dropped = w.gw.dropped.length;
    // Their first open: in on the first try, nothing written, nobody dropped.
    const syncs = syncsStarted(w.access);
    const g = openConsole(w.port, NEW);
    const hello = await g.ready;
    expect(hello?.ok).toBe(true);
    await syncs(); // a gateway drops its consoles only at the reload after a write: none written, none dropped
    expect(w.writes).toHaveLength(1);
    expect(w.gw.dropped.length).toBe(dropped);
    expect(o2.isClosed()).toBe(false);
    expect(g.isClosed()).toBe(false);
  });

  it('an open that finds the list out of step (the grant missed it) fixes it — and lets them in only once it took effect', async () => {
    const w = await world({ allowUsers: 'missing-guest', liveList: { reloadMs: 250 } });
    const g = openConsole(w.port, GUEST);
    const hello = await g.ready;
    expect(hello?.ok).toBe(true); // never the "unauthorized" of the old first open
    expect(w.writes.map((x) => x.names)).toEqual([[w.ownerId, w.guestId]]);
    const browserConnect = w.gw.received.filter((r) => r.identity === w.guestId && r.method === 'connect' && r.params?.client?.id === 'openclaw-control-ui');
    expect(browserConnect).toHaveLength(1);
    expect(w.gw.refusedConnects.filter((n) => n === w.guestId).length).toBeGreaterThan(0); // only the proxy's own probes met the old list
  });

  it('a grant made while an older run is in flight gets its own run (not the older list)', async () => {
    const w = await world({ liveList: { reloadMs: 50 } });
    const agent = w.store.getAgent('a1')!;
    const first = w.access.ensureReady(agent);
    const on = await w.app.inject({ method: 'PUT', url: `/v1/agents/a1/members/${OTHER}/web-chat`, headers: owner, payload: { on: true } });
    expect(on.statusCode).toBe(200);
    expect((await first).mode).toBe('identity');
    const otherId = consoleIdentity(w.token, 'guest', OTHER);
    await until('a list naming them to take effect', () => w.writes.some((x) => x.names.includes(otherId) && x.effective !== undefined));
  });

  it('a removal takes the name off at once (the switch, and removing them)', async () => {
    const w = await world({ liveList: { reloadMs: 50 } });
    const off = await w.app.inject({ method: 'PUT', url: `/v1/agents/a1/members/${GUEST}/web-chat`, headers: owner, payload: { on: false } });
    expect(off.statusCode).toBe(200);
    await until('the switch off to write the list', () => w.writes.length === 1);
    expect(w.writes[0]!.names).toEqual([w.ownerId]);
    const on = await w.app.inject({ method: 'PUT', url: `/v1/agents/a1/members/${GUEST}/web-chat`, headers: owner, payload: { on: true } });
    expect(on.statusCode).toBe(200);
    await until('the switch on to write the list', () => w.writes.length === 2);
    const del = await w.app.inject({ method: 'DELETE', url: `/v1/agents/a1/members/${GUEST}`, headers: owner });
    expect(del.statusCode).toBe(200);
    await until('the removal to write the list', () => w.writes.length === 3);
    expect(w.writes[2]!.names).toEqual([w.ownerId]);
  });

  it('a grant while it was stopped is listed when it starts, before anyone opens the console', async () => {
    const w = await world({ liveList: { reloadMs: 50 } });
    const agent = w.store.getAgent('a1')!;
    await w.provider.stop(agent.runtimeRef!);
    w.store.setAgentState('a1', 'STOPPED');
    const syncs = syncsStarted(w.access);
    const on = await w.app.inject({ method: 'PUT', url: `/v1/agents/a1/members/${OTHER}/web-chat`, headers: owner, payload: { on: true } });
    expect(on.statusCode).toBe(200);
    await syncs();
    expect(w.writes).toHaveLength(0); // nothing to reach while it is down
    const start = await w.app.inject({ method: 'POST', url: '/v1/agents/a1/start', headers: owner });
    expect(start.statusCode).toBe(200);
    const otherId = consoleIdentity(w.token, 'guest', OTHER);
    await until('the start to write a list naming them', () => w.writes.some((x) => x.names.includes(otherId)));
    // In step already: a start reads the state and does nothing more.
    const writes = w.writes.length;
    expect(await w.access.syncWhenUp('a1', { sleep: async () => {} })).toBeUndefined();
    expect(w.writes.length).toBe(writes);
  });
});

describe('gateway content through the console proxy', () => {
  it('serves the image document and script to both console roles and refuses an extra gateway script', async () => {
    const { app, gw } = await world();
    for (const user of [OWNER, GUEST]) {
      const headers = { 'x-hatchabot-owner': user };
      for (const path of ['chat', 'index.html', '']) {
        const page = await app.inject({ url: '/v1/agents/a1/console-ui/' + path, headers });
        expect(page.statusCode).toBe(200);
        expect(page.headers['cache-control']).toBe('no-store');
        expect(page.body).toContain('<script>theme()</script>');
        expect(page.body).not.toContain('Gateway fixture');
        const src = /<script type="module" src="([^"]+)"/.exec(page.body)![1]!;
        expect((await app.inject({ url: src, headers })).body).toBe('/* image fixture */');
        const hash = createHash('sha256').update('theme()').digest('base64');
        expect(page.headers['content-security-policy']).toContain(`'sha256-${hash}'`);
      }
      const script = await app.inject({ url: '/v1/agents/a1/console-ui/assets/app.js', headers });
      expect(script.body).toBe('/* image fixture */');
      expect(script.headers['content-type']).toMatch(/javascript/);
      expect(script.headers['content-security-policy']).toBeDefined();
      expect((await app.inject({ url: '/v1/agents/a1/console-ui/assets/extra.js', headers })).statusCode).toBe(404);
    }
    expect(gw.urls.length).toBeGreaterThan(0);
    expect(new Set(gw.urls)).toEqual(new Set(['/control-ui-config.json']));
  });

  it('refuses image reads if an existing local writable mount covers the cache', async () => {
    const local = new MockProvider();
    const check = vi.fn().mockRejectedValue(new Error('Writable agent mount'));
    Object.assign(local.images!, { checkConsoleMounts: check });
    const w = await world({ localProvider: local });
    const page = await w.app.inject({ url: '/v1/agents/a1/console-ui/chat', headers: { 'x-hatchabot-owner': GUEST } });
    expect(page.statusCode).toBe(503);
    expect(page.headers['content-security-policy']).toBe('sandbox');
    expect(check).toHaveBeenCalledWith([w.store.getAgent('a1')!.runtimeRef], databasePath(), w.image.cache);
    expect(w.image.copyControlUi).not.toHaveBeenCalled();
    expect(w.gw.http).toEqual([]);
  });

  it('opens the runner image on a cold control-machine cache with a different local image ID', async () => {
    const local = new MockProvider();
    const localImage = await installImageFixture(local, { 'index.html': 'Local fixture', 'assets/app.js': '/* local */' });
    const w = await world({ localProvider: local });
    w.store.insertHost({ id: 'runner', ownerId: OWNER, kind: 'cloud', provider: 'mock', name: 'Runner', settings: {}, createdAt: 'now' });
    w.store.setAgentHost('a1', 'runner');
    expect(localImage.imageId).not.toBe(w.image.imageId);
    const page = await w.app.inject({ url: '/v1/agents/a1/console-ui/chat', headers: { 'x-hatchabot-owner': OWNER } });
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain(w.image.imageId.slice(7));
    expect(w.image.copyControlUi).toHaveBeenCalledWith(w.image.imageId, expect.any(String));
    expect(localImage.copyControlUi).not.toHaveBeenCalled();
  });

  it('serves native routes, plugin tabs, Focus and approval documents on GET and HEAD only to their owner', async () => {
    const w = await world();
    for (const path of ['Usage', 'Settings/About', 'settings/plugins/desk%2Enotes', 'weekly-reports', 'focus/terminal', 'focus/desktop/control/source/fixture', 'approve/request.json', 'approve/part%2Frequest.json']) {
      const url = '/v1/agents/a1/console-ui/' + path;
      for (const method of ['GET', 'HEAD'] as const) {
        const page = await w.app.inject({ method, url, headers: { 'x-hatchabot-owner': OWNER, 'sec-fetch-mode': 'navigate', accept: 'text/html' } });
        expect(page.statusCode).toBe(200);
        expect(page.headers['cache-control']).toBe('no-store');
        expect(page.headers['content-security-policy']).toContain("frame-ancestors 'self'");
        if (method === 'GET') expect(page.body).toContain(w.image.imageId.slice(7));
        else expect(page.body).toBe('');
        expect((await w.app.inject({ method, url, headers: { 'x-hatchabot-owner': GUEST } })).statusCode).toBe(403);
      }
    }
  });

  it('a manifest mismatch serves a recovery message without fetching a gateway document', async () => {
    const { app, gw, image } = await world();
    await writeFile(join(image.image, 'assets/app.js'), '/* changed */');
    const r = await app.inject({ url: '/v1/agents/a1/console-ui/chat', headers: { 'x-hatchabot-owner': OWNER } });
    expect(r.statusCode).toBe(503);
    expect(r.headers['content-security-policy']).toBe('sandbox');
    expect(r.body).toContain('cannot show this console');
    expect(gw.http).toEqual([]);
  });

  it('sandboxes canvas, plugin and chat media responses with Hatchabot headers', async () => {
    const { app, gw } = await world();
    const canvas = '<p>Canvas fixture</p><script>/* fixture */</script>';
    gw.holdHttp = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html', 'content-security-policy': "default-src *", 'set-cookie': 'fixture=x', 'service-worker-allowed': '/' });
      res.end(canvas);
      return true;
    };
    for (const [path, person] of [
      ['/__openclaw__/canvas/', OWNER], ['/plugins/example/page', OWNER], ['/__openclaw__/assistant-media/item', GUEST],
    ]) {
      const r = await app.inject({ url: '/v1/agents/a1/console-ui' + path, headers: { 'x-hatchabot-owner': person } });
      expect(r.statusCode).toBe(200);
      expect(r.body).toBe(canvas);
      expect(r.headers['content-security-policy']).toBe('sandbox');
      expect(r.headers['x-content-type-options']).toBe('nosniff');
      expect(r.headers['set-cookie']).toBeUndefined();
      expect(r.headers['service-worker-allowed']).toBeUndefined();
    }
    for (const path of ['/__openclaw__/canvas/', '/plugins/example/page']) {
      expect((await app.inject({ url: '/v1/agents/a1/console-ui' + path, headers: { 'x-hatchabot-owner': GUEST } })).statusCode).toBe(403);
    }
    expect(gw.http).toHaveLength(3);
  });

  it('masks a refused guest path and method before their journal excerpts', async () => {
    const { app, port, guestId } = await world();
    const info = vi.spyOn(app.log, 'info');
    const prefix = 'x'.repeat(45);
    const refused = await app.inject({ url: '/v1/agents/a1/console-ui/' + prefix + encodeURIComponent(guestId),
      headers: { 'x-hatchabot-owner': GUEST } });
    expect(refused.statusCode).toBe(403);
    expect(info).toHaveBeenCalledWith(expect.objectContaining({ http: expect.stringContaining('GET') }), 'console.guest_refused');
    // The refusal's own journal entries. The raw request Fastify hands its logger holds the path; what the request
    // log writes of it is masked by its serializer (test/requestLog.test.ts).
    const refusals = info.mock.calls.filter(call => call[1] === 'console.guest_refused');
    expect(refusals.length).toBeGreaterThan(0);
    expect(JSON.stringify(refusals)).not.toContain(guestId.slice(0, 12));
    const guest = openConsole(port, GUEST);
    await guest.ready;
    // The first unrecognized name is grouped in Activity. The next distinct
    // name goes to the journal, where the 60-character excerpt is used.
    await guest.call('first', 'an invalid method');
    for (const [id, value] of [['plain', guestId], ['encoded', encodeURIComponent(guestId)]] as const) {
      const start = id === 'plain' ? prefix : 'encoded.';
      const name = start + '<redacted>';
      const reply = await guest.call(id, start + value);
      expect(reply).toMatchObject({ id, ok: false, error: { code: 'FORBIDDEN', message: expect.stringContaining(name + '" is not available to guests') } });
      expect(info).toHaveBeenCalledWith(expect.objectContaining({ method: name }), 'console.guest_refused');
    }
    const events = await app.inject({ url: '/v1/agents/a1/events', headers: { 'x-hatchabot-owner': OWNER } });
    expect(events.body).not.toContain(guestId.slice(0, 20));
    expect(JSON.stringify(info.mock.calls.filter(call => call[1] === 'console.guest_refused'))).not.toContain(guestId.slice(0, 20));
  });

  it('moves old console bookmarks after checking access and never relays the old path', async () => {
    const { app, gw } = await world();
    const root = '/v1/agents/a1/ui';
    const get = (person: string, path: string) => app.inject({ url: root + path, headers: { 'x-hatchabot-owner': person } });
    for (const person of [OWNER, GUEST]) {
      const r = await get(person, '/chat?session=fixture');
      expect(r.statusCode).toBe(302);
      expect(r.headers.location).toBe('/v1/agents/a1/console-ui/chat?session=fixture');
      expect(r.headers['cache-control']).toBe('no-store');
      expect((await get(person, '/sw.js')).body).toContain('unregister');
    }
    const identity = ['guest-' + 'd'.repeat(24), 'hatchabot.invalid'].join('@');
    for (const root of ['ui', 'console-ui']) {
      const response = await app.inject({ url: '/v1/agents/' + encodeURIComponent(identity) + '/' + root, headers: { 'x-hatchabot-owner': OWNER } });
      expect(response.headers.location).toBeUndefined();
    }
    for (const path of ['/chat/' + identity, '/chat?next=' + encodeURIComponent(identity)]) {
      expect((await get(OWNER, path)).headers.location).toBe('/v1/agents/a1/console-ui/');
    }
    expect((await get(OWNER, '/settings')).statusCode).toBe(302);
    expect((await get(GUEST, '/settings')).statusCode).toBe(403);
    expect((await get('user-other', '/chat')).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: root + '/api/chat/media/outgoing', headers: { 'x-hatchabot-owner': OWNER } })).statusCode).toBe(410);
    expect(gw.urls).toEqual([]);
  });

  it('cancels oversized settings on the wire before the gateway finishes its response', async () => {
    const { app, gw } = await world();
    let socketClosed!: () => void;
    const closed = new Promise<void>(resolve => { socketClosed = resolve; });
    let completed = false;
    gw.holdHttp = (_req, res) => {
      const finish = setTimeout(() => { completed = true; res.end(); }, 1500);
      res.once('close', () => { clearTimeout(finish); socketClosed(); });
      res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' });
      res.write(Buffer.alloc(1024 * 1024 + 1));
      return true; // The size limit must close this open response.
    };
    const r = await app.inject({ url: '/v1/agents/a1/console-ui/control-ui-config.json', headers: { 'x-hatchabot-owner': OWNER } });
    expect(r.statusCode).toBe(503);
    expect(r.headers['content-encoding']).toBeUndefined();
    await closed;
    expect(completed).toBe(false);
  });

  it('cancels a settings read at its deadline even while bytes are arriving', async () => {
    const { app, gw } = await world();
    let socketClosed!: () => void;
    const closed = new Promise<void>(resolve => { socketClosed = resolve; });
    let completed = false;
    gw.holdHttp = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{');
      const tick = setInterval(() => res.write(' '), 15);
      const finish = setTimeout(() => { completed = true; res.end('}'); }, 1500);
      res.once('close', () => { clearInterval(tick); clearTimeout(finish); socketClosed(); });
      return true;
    };
    vi.stubEnv('HATCHABOT_CONSOLE_TIMEOUT_MS', '200');
    try {
      const page = await app.inject({ url: '/v1/agents/a1/console-ui/chat', headers: { 'x-hatchabot-owner': OWNER } });
      expect(page.statusCode).toBe(503);
      await closed;
      expect(completed).toBe(false);
    } finally { vi.unstubAllEnvs(); }
  });

  it.each([
    [503, ''], [101, ''], [200, '{"error":"starting"}'], [200, '{"terminalEnabled":"false"}'],
  ])('retries failed settings without publishing a guessed terminal flag (%i %s)', async (status, body) => {
    const { app, gw, guestId } = await world();
    const get = (path: string) => app.inject({ url: '/v1/agents/a1/console-ui/' + path, headers: { 'x-hatchabot-owner': GUEST } });
    gw.holdHttp = (_req, res) => {
      res.writeHead(status, status === 101 ? { connection: 'Upgrade', upgrade: 'fixture' } : {}).end(body);
      return true;
    };
    for (const path of ['chat', 'control-ui-config.json']) {
      const unavailable = await get(path);
      expect(unavailable.statusCode).toBe(503);
      expect(unavailable.headers['retry-after']).toBeDefined();
      expect(unavailable.headers['cache-control']).toBe('no-store');
      expect(unavailable.body).not.toContain('data-openclaw-terminal-enabled');
    }
    gw.holdHttp = undefined;
    const page = await get('chat');
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain('data-openclaw-terminal-enabled="true"');
    expect((await get('control-ui-config.json')).json().terminalEnabled).toBe(true);
    for (const headers of gw.http) {
      expect(headers['sec-fetch-site']).toBe('same-origin');
      expect(headers['x-hatchabot-user']).toBe(guestId);
      expect(headers['x-openclaw-scopes']).toBe('operator.read,operator.write');
    }
  });

  it('rejects redirected bootstrap reads for both roles without publishing a document or Location', async () => {
    const { app, gw } = await world();
    gw.holdHttp = (_req, res) => { res.writeHead(302, { location: '/__openclaw__/assistant-media/next' }).end(); return true; };
    for (const person of [OWNER, GUEST]) {
      for (const path of ['control-ui-config.json', 'chat']) {
        const r = await app.inject({ url: '/v1/agents/a1/console-ui/' + path, headers: { 'x-hatchabot-owner': person } });
        expect(r.statusCode).toBeGreaterThanOrEqual(500);
        expect(r.headers.location).toBeUndefined();
        expect(r.headers['content-security-policy']).toBe('sandbox');
        expect(r.headers['cache-control']).toBe('no-store');
        expect(r.body).not.toContain('data-openclaw-terminal-enabled');
      }
    }
    expect(gw.urls).toEqual(Array(4).fill('/control-ui-config.json'));
  });

  it('confines gateway redirects to this agent and rechecks the guest path', async () => {
    const { app, gw } = await world();
    const root = '/v1/agents/a1/console-ui';
    const source = '/__openclaw__/assistant-media/item';
    let location = 'next?size=small';
    let status = 302;
    gw.holdHttp = (_req, res) => { res.writeHead(status, { location }).end(); return true; };
    const get = (person: string) => app.inject({ url: root + source, headers: { 'x-hatchabot-owner': person } });
    for (const person of [OWNER, GUEST]) {
      const ok = await get(person);
      expect(ok.statusCode).toBe(302);
      expect(ok.headers.location).toBe(root + '/__openclaw__/assistant-media/next?size=small');
      expect(ok.headers['content-security-policy']).toBe('sandbox');
      expect(ok.body).toBe('');
    }
    location = 'next?name=' + encodeURIComponent(['owner-' + 'c'.repeat(24), 'hatchabot.invalid'].join('@'));
    status = 307;
    const hidden = await get(OWNER);
    expect(hidden.statusCode).toBe(307);
    status = 302;
    expect(hidden.headers.location).toBeUndefined();
    location = '/approve/part%2Frequest.json';
    const encoded = await get(OWNER);
    expect(encoded.headers.location).toBe(root + location);
    gw.holdHttp = undefined;
    const followed = await app.inject({ url: String(encoded.headers.location), headers: { 'x-hatchabot-owner': OWNER } });
    expect(followed.statusCode).toBe(200);
    expect(followed.body).toContain('data-openclaw-control-ui-base-path');
    gw.holdHttp = (_req, res) => { res.writeHead(302, { location }).end(); return true; };
    expect((await get(GUEST)).statusCode).toBe(502);
    location = '/plugins/sample/next';
    expect((await get(OWNER)).headers.location).toBe(root + location);
    for (const target of [location, 'https://fixture.invalid/outside']) {
      location = target;
      const refused = await get(GUEST);
      expect(refused.statusCode).toBe(502);
      expect(refused.headers.location).toBeUndefined();
      expect(refused.headers['content-security-policy']).toBe('sandbox');
      expect(refused.body).toContain('redirect');
    }
  });

  it('masks textual media diagnostics while preserving the status and successful binary media', async () => {
    const { app, gw, ownerId } = await world();
    const url = '/v1/agents/a1/console-ui/__openclaw__/assistant-media/item';
    for (const person of [GUEST, OWNER]) {
      const headers = { 'x-hatchabot-owner': person };
      gw.holdHttp = (_req, res) => {
        res.writeHead(403, { 'content-type': 'application/problem+json', 'content-encoding': 'gzip' })
          .end(gzipSync(JSON.stringify({ error: 'refused ' + ownerId })));
        return true;
      };
      const error = await app.inject({ url, headers });
      expect(error.statusCode).toBe(403);
      expect(error.json()).toEqual({ error: 'refused <redacted>' });
      const bytes = Buffer.from([0, 255, 1, 128]);
      gw.holdHttp = (_req, res) => { res.writeHead(200, { 'content-type': 'image/png' }).end(bytes); return true; };
      const image = await app.inject({ url, headers });
      expect(image.statusCode).toBe(200);
      expect(image.rawPayload).toEqual(bytes);
    }
  });

  it('sandboxes HEAD, partial content and error pages and rejects unsolicited 304s', async () => {
    const { app, gw } = await world();
    let status = 200;
    gw.holdHttp = (req, res) => {
      res.setHeader('content-type', 'text/html');
      res.setHeader('cache-control', 'max-age=600');
      res.setHeader('etag', '"fixture"');
      if (status === 206) res.setHeader('content-range', 'bytes 0-3/12');
      res.statusCode = status;
      if (req.method === 'HEAD') res.setHeader('content-length', 12);
      res.end(status === 206 ? 'part' : '<p>error</p>');
      return true;
    };
    const headers = { 'x-hatchabot-owner': OWNER, 'if-none-match': '"fixture"' };
    const url = '/v1/agents/a1/console-ui/__openclaw__/canvas/';
    for (const code of [200, 206, 404, 500, 304]) {
      status = code;
      const method = code === 200 ? 'HEAD' : 'GET';
      const r = await app.inject({ method, url, headers: { ...headers, ...(code === 206 ? { range: 'bytes=0-3' } : {}) } });
      expect(r.statusCode).toBe(code === 304 ? 502 : code === 206 ? 416 : code);
      expect(r.headers['content-security-policy']).toBe('sandbox');
      expect(r.headers['x-content-type-options']).toBe('nosniff');
      expect(r.headers['cache-control']).toBe('no-store');
      expect(r.headers.etag).toBeUndefined();
      expect(gw.http.at(-1)?.['if-none-match']).toBeUndefined();
      if (code === 206) {
        expect(r.headers['content-range']).toBeUndefined();
        expect(gw.http.at(-1)?.range).toBe('bytes=0-3');
      }
      if (method === 'HEAD') expect(r.headers['content-length']).toBeUndefined();
      expect(r.body).toBe([200, 206, 304].includes(code) ? '' : '<p>error</p>');
    }
  });

  it('uses the same range decision on GET and HEAD and filters their representation headers', async () => {
    const { app, gw, ownerId } = await world();
    const url = '/v1/agents/a1/console-ui/__openclaw__/assistant-media/item';
    const wide = gzipSync(Buffer.from('déjà ' + ownerId, 'utf16le'));
    const expected = Buffer.from('déjà <redacted>');
    const headers = { 'x-hatchabot-owner': OWNER, range: 'bytes=0-' };
    for (const complete of [true, false]) {
      gw.holdHttp = (_req, res) => {
        res.writeHead(206, { 'content-type': 'text/plain; charset=utf-16le', 'content-length': wide.length,
          'content-range': `bytes 0-${wide.length - 1}/${wide.length + (complete ? 0 : 1)}`, 'content-encoding': 'gzip',
          'content-language': ownerId, 'content-disposition': `attachment; filename="${ownerId.split('@')[0]}.log"` }).end(wide);
        return true;
      };
      for (const method of ['GET', 'HEAD'] as const) {
        const r = await app.inject({ url, method, headers });
        expect(r.statusCode).toBe(complete ? 206 : 416);
        expect(r.headers['content-language']).toBeUndefined();
        expect(r.headers['content-encoding']).toBeUndefined();
        if (complete) expect(r.headers['content-disposition']).toBe('attachment');
        if (method === 'HEAD' || !complete) {
          expect(r.headers['content-range']).toBeUndefined();
          if (complete) expect(r.headers['content-length']).toBeUndefined();
          expect(r.body).toBe('');
        } else {
          expect(r.headers['content-range']).toBe(`bytes 0-${expected.length - 1}/${expected.length}`);
          expect(r.rawPayload).toEqual(expected);
        }
      }
    }
    gw.holdHttp = (_req, res) => {
      res.writeHead(206, { 'content-type': 'video/mp4; codecs="avc1, mp4a";', 'content-range': 'bytes 8-11/40',
        'content-length': 4 }).end(Buffer.from([0, 255, 64, 128]));
      return true;
    };
    for (const method of ['GET', 'HEAD'] as const) {
      const r = await app.inject({ url, method, headers: { ...headers, range: 'bytes=8-11' } });
      expect(r.statusCode).toBe(206);
      expect(r.headers['content-type']).toBe('video/mp4');
      expect(r.headers['content-range']).toBe('bytes 8-11/40');
      expect(r.headers['content-length']).toBe('4');
      expect(r.rawPayload).toEqual(method === 'GET' ? Buffer.from([0, 255, 64, 128]) : Buffer.alloc(0));
    }
  });

  it('serves untyped binary bytes and checks untyped JSON on the registered console route', async () => {
    const { app, gw, ownerId } = await world();
    const url = '/v1/agents/a1/console-ui/__openclaw__/assistant-media/item';
    const headers = { 'x-hatchabot-owner': OWNER };
    for (const signature of ['ffd8ff', '89504e470d0a1a0a', '474946383961', '255044462d', '504b0304', '1f8b08', '0000001866747970']) {
      const expected = Buffer.concat([Buffer.from(signature, 'hex'), Buffer.from([0, 255, 1, 128])]);
      gw.holdHttp = (_req, res) => { res.writeHead(200).end(Buffer.from(expected)); return true; };
      const r = await app.inject({ url, headers });
      expect(r.statusCode).toBe(200);
      expect(r.rawPayload).toEqual(expected);
    }
    gw.holdHttp = (_req, res) => { res.writeHead(200).end(JSON.stringify({ reason: ownerId }).replace('@', '\\u0040')); return true; };
    expect((await app.inject({ url, headers })).json()).toEqual({ reason: '<redacted>' });
  });

  it('keeps a CSV charset and applies a known encoding refusal to both GET and HEAD', async () => {
    const { app, gw } = await world();
    const url = '/v1/agents/a1/console-ui/__openclaw__/assistant-media/item';
    const headers = { 'x-hatchabot-owner': OWNER };
    const csv = Buffer.from([0xe9, 44, 48, 10]);
    gw.holdHttp = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/csv; charset=windows-1252', 'content-disposition': 'attachment; filename=report.csv' }).end(csv);
      return true;
    };
    const attachment = await app.inject({ url, headers });
    expect(attachment.headers['content-type']).toBe('application/octet-stream; charset=windows-1252');
    expect(attachment.headers['content-disposition']).toBe('attachment; filename=report.csv');
    expect(attachment.rawPayload).toEqual(csv);
    gw.holdHttp = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'unsupported', 'content-disposition': 'attachment' }).end('{}');
      return true;
    };
    for (const method of ['HEAD', 'GET'] as const) {
      const r = await app.inject({ url, method, headers });
      expect(r.statusCode).toBe(200);
      expect(r.headers['content-type']).toMatch(/^text\/plain/);
      expect(r.headers['content-disposition']).toBeUndefined();
      expect(r.headers['content-encoding']).toBeUndefined();
      expect(r.body).toBe(method === 'GET' ? 'Hatchabot could not decode the console text.' : '');
    }
  });

  it('serves fragmented text and refuses oversized decompressed text through the registered route', async () => {
    const { app, gw, ownerId } = await world();
    const url = '/v1/agents/a1/console-ui/__openclaw__/assistant-media/item';
    const headers = { 'x-hatchabot-owner': OWNER };
    const prefix = 'line '.repeat(16384);
    gw.holdHttp = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      for (let i = 0; i < prefix.length; i += 5) res.write(prefix.slice(i, i + 5));
      res.end(ownerId);
      return true;
    };
    expect((await app.inject({ url, headers })).body).toBe(prefix + '<redacted>');
    const body = gzipSync(Buffer.alloc(32 * 1024 * 1024 + 1, 65));
    gw.holdHttp = (_req, res) => { res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip' }).end(body); return true; };
    const r = await app.inject({ url, headers });
    expect(r.headers['content-encoding']).toBeUndefined();
    expect(r.body).toContain('32 MiB');
  });

  it('makes ambiguous and repeated Content-Type fields inert through the relay', async () => {
    const { app, gw } = await world();
    for (const type of ['text/plain; charset=utf-8, application/json', ['text/plain', 'application/json']]) {
      const fields = [type].flat().flatMap(value => ['Content-Type', value]);
      gw.holdHttp = (_req, res) => { res.writeHead(200, fields).end('fixture'); return true; };
      const r = await app.inject({ url: '/v1/agents/a1/console-ui/plugins/sample/item', headers: { 'x-hatchabot-owner': OWNER } });
      expect(r.headers['content-type']).toBe('application/octet-stream');
      expect(r.headers['x-content-type-options']).toBe('nosniff');
    }
  });

  it('returns a relayed script as inert bytes even when requested as a subresource', async () => {
    const { app, gw } = await world();
    gw.holdHttp = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/javascript' });
      res.end('/* gateway fixture */');
      return true;
    };
    const r = await app.inject({ url: '/v1/agents/a1/console-ui/plugins/example/file.js', headers: { 'x-hatchabot-owner': OWNER } });
    expect(r.headers['content-security-policy']).toBe('sandbox');
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    expect(r.headers['content-type']).toContain('application/octet-stream');
  });
});

describe("a guest's page over HTTP (2026-09-30)", () => {
  it("a guest's document loads the view script first; the owner's does not; the script is Hatchabot's own", async () => {
    const { port, gw } = await world();
    const g = await fetch(`http://127.0.0.1:${port}/v1/agents/a1/console-ui/chat`, { headers: { 'x-hatchabot-owner': GUEST, 'if-none-match': '"doc"' } });
    const page = await g.text();
    expect(g.status).toBe(200);
    expect(g.headers.get('etag')).toBeNull(); // not the gateway's bytes: no validator to mix them up by
    expect(gw.urls).toEqual(['/control-ui-config.json']);
    const tag = '<script src="/v1/agents/a1/console-ui/__hatchabot/guest-view.js"></script>';
    expect(page.indexOf(tag)).toBeGreaterThan(-1);
    expect(page.indexOf(tag)).toBeLessThan(page.indexOf('<script>theme()'));
    expect(page).toMatch(/src="\/v1\/agents\/a1\/console-ui\/assets\/__hatchabot_image__\/[a-f0-9]{64}\/assets\/app\.js"/); // rebased as before
    const o = await fetch(`http://127.0.0.1:${port}/v1/agents/a1/console-ui/chat`, { headers: { 'x-hatchabot-owner': OWNER } });
    expect(await o.text()).not.toContain('guest-view.js');
    const before = gw.http.length;
    const s = await fetch(`http://127.0.0.1:${port}/v1/agents/a1/console-ui/__hatchabot/guest-view.js`, { headers: { 'x-hatchabot-owner': GUEST } });
    expect(s.status).toBe(200);
    expect(s.headers.get('content-type')).toMatch(/javascript/);
    expect(await s.text()).toContain('openclaw.control.settings.v1:');
    expect(gw.http.length).toBe(before); // never the gateway's
    const stranger = await fetch(`http://127.0.0.1:${port}/v1/agents/a1/console-ui/__hatchabot/guest-view.js`, { headers: { 'x-hatchabot-owner': 'user-stranger' } });
    expect(stranger.status).toBe(404);
  });

  it.each(['raw setting differs', 'unreadable state'])('uses the effective terminal setting for the page, policy and bootstrap with %s', async problem => {
    const w = await world();
    // The owner can open an existing gateway during a failed state probe.
    if (problem === 'unreadable state') w.provider.shellAnswers.set('consoleState', { code: 1, stdout: '', stderr: 'unavailable' });
    else {
      const raw = w.provider.shellAnswers.get('consoleState') as { code: number; stdout: string; stderr: string };
      w.provider.shellAnswers.set('consoleState', { ...raw, stdout: JSON.stringify({ ...JSON.parse(raw.stdout), terminalEnabled: true }) });
    }
    w.gw.holdHttp = (req, res) => {
      if (req.url !== '/control-ui-config.json') return false;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ terminalEnabled: false }));
      return true;
    };
    const headers = { 'x-hatchabot-owner': OWNER };
    const page = await w.app.inject({ url: '/v1/agents/a1/console-ui/chat', headers });
    const settings = await w.app.inject({ url: '/v1/agents/a1/console-ui/control-ui-config.json', headers });
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain('data-openclaw-terminal-enabled="false"');
    expect(page.headers['content-security-policy']).not.toContain('wasm-unsafe-eval');
    expect(settings.json().terminalEnabled).toBe(false);
  });

  it("boot settings isolate embedded content for both roles and hide the invite only for guests", async () => {
    const { port, app, gw, ownerId } = await world();
    const encoded = encodeURIComponent(ownerId);
    gw.holdHttp = (req, res) => {
      if (req.url !== '/control-ui-config.json') return false;
      res.writeHead(200).end(JSON.stringify({ ...JSON.parse(FAKE_UI_CONFIG), assistantAvatarReason: 'Error: avatar unavailable for ' + ownerId,
        assistantAvatarUrl: '/avatar/' + encoded }));
      return true;
    };
    const page = await app.inject({ url: '/v1/agents/a1/console-ui/chat', headers: { 'x-hatchabot-owner': GUEST } });
    expect(page.body).toContain('data-openclaw-terminal-enabled="true"');
    expect(page.headers['content-security-policy']).toContain('wasm-unsafe-eval');
    const g = await (await fetch(`http://127.0.0.1:${port}/v1/agents/a1/console-ui/control-ui-config.json`, { headers: { 'x-hatchabot-owner': GUEST } })).json();
    expect(g).toMatchObject({ communityInvite: false, terminalEnabled: true, embedSandbox: 'scripts' });
    const o = await (await fetch(`http://127.0.0.1:${port}/v1/agents/a1/console-ui/control-ui-config.json`, { headers: { 'x-hatchabot-owner': OWNER } })).json() as { communityInvite?: boolean };
    expect(o).toMatchObject({ communityInvite: true, terminalEnabled: true, embedSandbox: 'scripts' });
    for (const config of [g, o]) {
      expect(config).toMatchObject({ assistantAvatarReason: 'Error: avatar unavailable for <redacted>' });
      expect(config).not.toHaveProperty('assistantAvatarUrl');
      expect(JSON.stringify(config)).not.toContain(ownerId.split('@')[0]);
    }
  });
});

describe('local math rendering through the agent console proxy', () => {
  it('loads local math assets for owners and admitted guests without contacting the runtime', async () => {
    const w = await world();
    const exec = vi.spyOn(w.provider, 'exec');
    for (const person of [OWNER, GUEST]) {
      for (const path of [KATEX_SCRIPT_PATH, KATEX_STYLES_PATH, CONTROL_UI_MATH_SOURCE_PATH, CONTROL_UI_MATH_SCRIPT_PATH, `${CONTROL_UI_MATH_PREFIX}fonts/KaTeX_Main-Regular.woff2`]) {
        const response = await w.app.inject({ method: 'GET', url: `/v1/agents/a1/console-ui${path}`, headers: { 'x-hatchabot-owner': person } });
        expect(response.statusCode, path).toBe(200);
        expect(response.headers['cache-control']).toBe('no-store');
        expect(response.headers['x-content-type-options']).toBe('nosniff');
        expect(response.rawPayload.length).toBeGreaterThan(100);
      }
    }
    const head = await w.app.inject({ method: 'HEAD', url: `/v1/agents/a1/console-ui${KATEX_SCRIPT_PATH}`, headers: { 'x-hatchabot-owner': OWNER } });
    expect(head.statusCode).toBe(200); expect(head.rawPayload.length).toBe(0);
    expect(Number(head.headers['content-length'])).toBeGreaterThan(100);
    expect(exec).not.toHaveBeenCalled();
    expect(w.gw.http).toEqual([]);
  });

  it('refuses unknown assets, mutation methods, strangers and removed guests locally', async () => {
    const w = await world();
    for (const person of [OTHER, 'user-stranger']) {
      const r = await w.app.inject({ method: 'GET', url: `/v1/agents/a1/console-ui${KATEX_SCRIPT_PATH}`, headers: { 'x-hatchabot-owner': person } });
      expect(r.statusCode).toBe(404);
    }
    for (const path of ['package.json', 'katex.min.js.map', 'fonts/KaTeX_Unknown-Regular.woff2']) {
      const r = await w.app.inject({ method: 'GET', url: `/v1/agents/a1/console-ui${CONTROL_UI_MATH_PREFIX}${path}`, headers: { 'x-hatchabot-owner': OWNER } });
      expect(r.statusCode).toBe(404);
    }
    const post = await w.app.inject({ method: 'POST', url: `/v1/agents/a1/console-ui${KATEX_SCRIPT_PATH}`, headers: { 'x-hatchabot-owner': OWNER } });
    expect(post.statusCode).toBe(404);
    const off = await w.app.inject({ method: 'PUT', url: `/v1/agents/a1/members/${GUEST}/web-chat`, headers: { 'x-hatchabot-owner': OWNER }, payload: { on: false } });
    expect(off.statusCode).toBe(200);
    const removed = await w.app.inject({ method: 'GET', url: `/v1/agents/a1/console-ui${KATEX_SCRIPT_PATH}`, headers: { 'x-hatchabot-owner': GUEST } });
    expect(removed.statusCode).toBe(404);
    expect(w.gw.http).toEqual([]);
  });

  it('injects math into both console roles while retaining the original app and role shim', async () => {
    const w = await world();
    for (const person of [OWNER, GUEST]) {
      const response = await w.app.inject({ method: 'GET', url: '/v1/agents/a1/console-ui/chat', headers: { 'x-hatchabot-owner': person } });
      expect(response.statusCode).toBe(200);
      expect(response.body).toContain(`/v1/agents/a1/console-ui${KATEX_STYLES_PATH}`);
      expect(response.body).toContain(`/v1/agents/a1/console-ui${CONTROL_UI_MATH_SCRIPT_PATH}`);
      expect(response.body).toContain('<script>theme()</script>');
      expect(response.body).toMatch(/src="\/v1\/agents\/a1\/console-ui\/assets\/__hatchabot_image__\/[a-f0-9]{64}\/assets\/app\.js"/);
      expect(response.body).toContain(person === OWNER ? TALK_PROXY_SCRIPT_PATH : '/__hatchabot/guest-view.js');
      expect(response.headers.etag).toBeUndefined();
    }
  });
});

describe('owner Talk through the agent console proxy', () => {
  it('serves the owner shim for GET and HEAD locally, without contacting a gateway', async () => {
    const w = await world();
    const exec = vi.spyOn(w.provider, 'exec');
    const url = `http://127.0.0.1:${w.port}/v1/agents/a1/console-ui${TALK_PROXY_SCRIPT_PATH}`;
    for (const method of ['GET', 'HEAD']) {
      const response = await fetch(url, { method, headers: { 'x-hatchabot-owner': OWNER } });
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toMatch(/javascript/);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.text()).toBe(method === 'GET' ? TALK_PROXY_SCRIPT : '');
    }
    expect(exec).not.toHaveBeenCalled();
    expect(w.gw.http).toEqual([]);
    expect(w.gw.upgrades).toEqual([]);
  });

  it('denies the owner shim to guests and strangers, and refuses methods other than GET or HEAD', async () => {
    const w = await world();
    const url = `http://127.0.0.1:${w.port}/v1/agents/a1/console-ui${TALK_PROXY_SCRIPT_PATH}`;
    for (const owner of [GUEST, OTHER, 'user-stranger']) {
      for (const method of ['GET', 'HEAD']) {
        const response = await fetch(url, { method, headers: { 'x-hatchabot-owner': owner } });
        expect(response.status).toBe(404);
        expect(await response.text()).not.toContain('window.fetch');
      }
    }
    const response = await fetch(url, { method: 'POST', headers: { 'x-hatchabot-owner': OWNER } });
    expect(response.status).toBe(404);
    expect(w.gw.http).toEqual([]);
    expect(w.gw.upgrades).toEqual([]);
  });

  it('loads the owner shim before the upstream module, including a cached document request; guests get only their own view shim', async () => {
    const w = await world();
    const url = `http://127.0.0.1:${w.port}/v1/agents/a1/console-ui/chat`;
    const owner = await fetch(url, { headers: { 'x-hatchabot-owner': OWNER, 'if-none-match': '"doc"' } });
    expect(owner.status).toBe(200);
    expect(w.gw.urls).toEqual(['/control-ui-config.json']);
    expect(owner.headers.get('etag')).toBeNull();
    const page = await owner.text();
    const tag = `<script src="/v1/agents/a1/console-ui${TALK_PROXY_SCRIPT_PATH}"></script>`;
    expect(page.indexOf(tag)).toBeGreaterThan(-1);
    expect(page.indexOf(tag)).toBeLessThan(page.indexOf('<script type="module"'));
    expect(page).not.toContain('guest-view.js');
    const guest = await fetch(url, { headers: { 'x-hatchabot-owner': GUEST } });
    expect(guest.status).toBe(200);
    const guestPage = await guest.text();
    expect(guestPage).toContain('/__hatchabot/guest-view.js');
    expect(guestPage).not.toContain(TALK_PROXY_SCRIPT_PATH);
  });

  it('forwards the original SDP bytes and reservation bearer to the selected agent, then returns its SDP answer', async () => {
    const w = await world();
    const selected = await fakeGateway();
    const token = randomBytes(16).toString('hex');
    const { runtimeRef } = await w.provider.provision({ agentId: 'a2', slug: 'garden', workspace: { files: {}, configPatch: { agentId: 'garden', authMode: 'api-key' } }, env: {} });
    await w.provider.start(runtimeRef);
    w.store.insertAgent({ ...w.store.getAgent('a1')!, id: 'a2', name: 'Garden', slug: 'garden', runtimeRef });
    const db = (w.store as unknown as { db: Database.Database }).db;
    db.prepare('UPDATE agents SET gateway_port = ?, gateway_token = ? WHERE id = ?').run(selected.port, token, 'a2');
    const selectedAgent = w.store.getAgent('a2')!;
    const selectedOwner = consoleIdentity(token, 'owner', OWNER);
    selected.scopes = (identity) => identity === selectedOwner ? ['operator.admin'] : [];
    w.provider.execResponses.set('sh', { code: 0, stderr: '', stdout: JSON.stringify({ mode: 'trusted-proxy', roles: true, allowUsers: consoleAllowUsers(w.store, selectedAgent, token), trustedProxies: ['172.18.0.1'], route: '172.18.0.1' }) });
    const offer = 'v=0\r\no=- 123 2 IN IP4 127.0.0.1\r\ns=fixture-offer\r\nt=0 0\r\na=sendrecv\r\n';
    const authorization = 'Bearer made-up-voice-reservation';
    const response = await fetch(`http://127.0.0.1:${w.port}/v1/agents/a2/console-ui/plugins/openai/realtime/calls?reservation=fixture`, {
      method: 'POST', headers: { 'x-hatchabot-owner': OWNER, 'content-type': 'application/sdp', authorization }, body: offer,
    });
    expect(response.status).toBe(201);
    expect(response.headers.get('content-type')).toMatch(/application\/sdp/);
    expect(await response.text()).toBe(FAKE_SDP_ANSWER);
    expect(w.gw.http).toEqual([]);
    expect(selected.offers).toHaveLength(1);
    const received = selected.offers[0]!;
    expect(received.url).toBe('/plugins/openai/realtime/calls?reservation=fixture');
    expect(received.method).toBe('POST');
    expect(received.body).toEqual(Buffer.from(offer));
    expect(received.headers['content-type']).toBe('application/sdp');
    expect(received.headers.authorization).toBe(authorization);
    expect(received.headers['content-length']).toBe(String(Buffer.byteLength(offer)));
    expect(received.headers['x-hatchabot-user']).toBe(selectedOwner);
    expect(received.headers['x-hatchabot-owner']).toBeUndefined();
  });

  it('does not forward guest or foreign SDP offers even when they supply a reservation bearer', async () => {
    const w = await world();
    const url = `http://127.0.0.1:${w.port}/v1/agents/a1/console-ui/plugins/openai/realtime/calls`;
    for (const owner of [GUEST, OTHER, 'user-stranger']) {
      const response = await fetch(url, {
        method: 'POST', headers: { 'x-hatchabot-owner': owner, 'content-type': 'application/sdp', authorization: 'Bearer made-up-voice-reservation' }, body: 'v=0\r\n',
      });
      expect(response.status).toBe(owner === GUEST ? 403 : 404);
    }
    expect(w.gw.offers).toEqual([]);
    expect(w.gw.http).toEqual([]);
  });
});

describe('the state read and the sync (pure)', () => {
  it('reads a gateway as identity only with trusted-proxy AND roles', () => {
    expect(parseConsoleState('{"mode":"trusted-proxy","roles":true,"allowUsers":["a"],"trustedProxies":["1.2.3.4"],"route":"172.18.0.1"}'))
      .toEqual({ mode: 'identity', allowUsers: ['a'], trustedProxies: ['1.2.3.4'], route: '172.18.0.1' });
    expect(parseConsoleState('{"mode":"trusted-proxy","roles":false}')?.mode).toBe('token');
    expect(parseConsoleState('{"mode":"token"}')?.mode).toBe('token');
    expect(parseConsoleState('nope')).toBeUndefined();
  });
  it('syncs names and the real proxy address, dropping the placeholder; nothing when in step', () => {
    const s = { mode: 'identity' as const, allowUsers: ['o', 'g1'], trustedProxies: ['192.0.2.1'], route: '172.18.0.1' };
    expect(consoleSyncBatch(s, ['o', 'g2'])).toEqual([
      { path: 'gateway.auth.trustedProxy.allowUsers', value: ['o', 'g2'] },
      { path: 'gateway.trustedProxies', value: ['172.18.0.1'] },
    ]);
    expect(consoleSyncBatch({ ...s, trustedProxies: ['172.18.0.1'] }, ['g1', 'o'])).toBeUndefined();
  });
});

describe('gatewayCallAs when the gateway cannot be reached', () => {
  it('fails once, without closing itself in a loop (a stack overflow in CI, 2026-10-06)', async () => {
    const { gatewayCallAs } = await import('../src/orchestrator/console/consoleAccess.js');
    const srv = createServer((_q, s) => { s.writeHead(403); s.end(); });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const port = (srv.address() as AddressInfo).port;
    // Count the closes: the loop usually ran out of stack inside a try and was
    // swallowed, so only sometimes did it surface as an uncaught exception.
    const Real = globalThis.WebSocket;
    let closes = 0;
    (globalThis as any).WebSocket = class extends Real { close(...a: any[]) { closes++; return super.close(...a); } };
    const uncaught: unknown[] = [];
    const onUncaught = (e: unknown) => uncaught.push(e);
    process.on('uncaughtException', onUncaught);
    try {
      await expect(gatewayCallAs({ host: '127.0.0.1', port } as any, 'test-guest', [], 2000)).rejects.toThrow(/could not reach|closed the connection/);
      await expect(gatewayCallAs({ host: '127.0.0.1', port: 1 } as any, 'test-guest', [], 2000)).rejects.toThrow(/could not reach|closed the connection/);
      // Nothing more comes of a socket closed before it opened (no close event, ever): what a
      // listener threw is reported on the next tick, so it has been by the next turn of the loop.
      await new Promise((r) => setImmediate(r));
      expect(uncaught).toEqual([]);
      // Two calls, settled once each; Node's own WebSocket may close once more inside (seen on GitHub's runner, 2026-10-07). The loop was 1,248.
      expect(closes).toBeLessThanOrEqual(6);
    } finally {
      (globalThis as any).WebSocket = Real;
      process.off('uncaughtException', onUncaught);
      srv.close();
    }
  });
});

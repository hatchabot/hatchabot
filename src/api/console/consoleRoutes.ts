import { validConsoleHandshake } from './consoleHandshake.js';
import { redactUrlForLog } from '../requestLog.js';
import { consoleAssetRepresentation } from './controlUiAsset.js';
import { etagMatches } from '../machine/pageRoutes.js';
import { buildConsoleDocument, consoleAssetType, consoleImageFile, consoleImagePolicy, imageAssetFile } from './controlUiDocument.js';
import { onConsoleUpgrade } from '../appShutdown.js';
import type { SessionAccess } from '../apiDeps.js';
import type { AppShutdown } from '../../util/appShutdown.js';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { pipeline, type Duplex } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { diagnosticCredentials } from '../../orchestrator/provisioning/diagnosticCredentials.js';
import { redactSecrets } from '../../domain/redact.js';
import { identityInUrl, redactConsoleIdentities } from '../../domain/consoleIdentityShape.js';
import type { Agent } from '../../domain/types.js';
import { consoleIdentity, type ConsoleRole } from '../../openclaw/consoleIdentity.js';
import { agentWorkRefusal } from '../../orchestrator/coordination/agentWork.js';
import type { GuestAdmission } from '../../orchestrator/console/consoleAccess.js';
import type { ConsolesDeps } from '../../orchestrator/console/consoles.js';
import type { ConsoleGate } from '../../orchestrator/console/consoleGate.js';
import type { ConsoleSocket } from '../../orchestrator/console/consoleSockets.js';
import { parsePendingPairing, pendingPairingShell } from '../../orchestrator/console/pairing.js';
import {
  forwardedClientAddress, GUEST_CONNECT_TIMEOUT_MS, GUEST_IDLE_TO_CLOSE_MS, GuestActivity, GUEST_ROOM_EVERY_MS, GUEST_VIEW_SCRIPT, GUEST_VIEW_SCRIPT_PATH, guestHttpPath, MAX_GUEST_CONSOLES,
  ownerGatewayFrames, spliceGuest, stripClientIdentity, withConsoleIdentity,
} from './consoleProxy.js';
import { consoleRelayBody, consoleRedirect, readConsoleGateway, readConsoleSettings, setConsoleRelayHeaders } from './consoleRelay.js';
import { CONSOLE_WORKER_STUB } from './consoleWorkerStub.js';
import { CONTROL_UI_MATH_PREFIX, readControlUiMathAsset } from './controlUiMath.js';
import { TALK_PROXY_SCRIPT, TALK_PROXY_SCRIPT_PATH } from './controlUiRebase.js';
import { GuestConsoleLog } from './guestConsoleLog.js';
import { ownerIdOf } from '../principal.js';
import { SshClientTooOldError } from '../../providers/provider.js';
import { deviceLabel } from '../publicAccess.js';
import { foreignRequest, strangersHost } from '../requestOrigin.js';
import { escapeHtml, NO_COMPRESS, takesAFile, type RouteContext } from '../routeContext.js';
import { readSessionCookie, requestIsHttps, SESSION_COOKIE_NAME, type RequestLike } from '../signIn/sessionCookie.js';
import { isPublic, publicClientAddress } from '../trust.js';

// Console checks use the installed sign-in mode for each read, including revalidation.
export function createConsoleSessionReaders(sessions: SessionAccess): Pick<ConsolesDeps, 'cookieSignIn' | 'signedInAs' | 'publicGate' | 'sessionOf'> {
  return {
    cookieSignIn: () => !!sessions.principalFromCookieHeader,
    signedInAs: (cookie, https) => sessions.principalFromCookieHeader?.(cookie, https),
    publicGate: () => sessions.publicAccess,
    sessionOf: (cookie, https) => readSessionCookie(cookie, https)?.value,
  };
}

/**
 * A console request or handshake, held to the browser session it came with
 * across its waits (on a runner, on a gateway getting ready). `valid()` is
 * false once that session signed out (the gate's `pendingSession`), the
 * cookie no longer signs in the person it did at entry, or, at the public
 * address, the gate's rules no longer let it in. Bearer and in-process
 * requests keep their own way in.
 *
 * Built once per process in registerRoutes (src/api/routes.ts), beside the
 * console's gate, and on the shared context: the skill-file and voice routes
 * there use `watchConsoleHttp` too.
 */
export function consoleSessionWatch(sessions: SessionAccess, gate: Pick<ConsoleGate, 'pendingSession'>): {
  watchConsoleSession: (req: FastifyRequest | IncomingMessage, me: string, end?: () => void) => { valid: () => boolean; done: () => void };
  watchConsoleHttp: (req: FastifyRequest, reply: FastifyReply, me: string) => { valid: () => boolean; done: () => void };
} {
  const watchConsoleSession = (req: FastifyRequest | IncomingMessage, me: string, end?: () => void) => {
    const https = requestIsHttps(req), cookie = typeof req.headers.cookie === 'string' ? req.headers.cookie : undefined;
    // Bearer/in-process requests retain their existing auth path. Recheck a
    // browser cookie only when it was the authenticated person at entry.
    const browser = sessions.principalFromCookieHeader?.(cookie, https)?.ownerId === me;
    const pending = gate.pendingSession(readSessionCookie(cookie, https)?.value, end);
    return {
      valid: () => !pending.revoked() && (!browser || sessions.principalFromCookieHeader?.(cookie, https)?.ownerId === me) &&
        (!isPublic(req) || (!!sessions.publicAccess && !sessions.publicAccess.refuseSession('raw' in req ? req.raw : req, me))),
      done: pending.done,
    };
  };
  const watchConsoleHttp = (req: FastifyRequest, reply: FastifyReply, me: string) => {
    const session = watchConsoleSession(req, me);
    reply.raw.once('finish', session.done);
    reply.raw.once('close', session.done);
    return { ...session, valid: () => !reply.raw.destroyed && session.valid() };
  };
  return { watchConsoleSession, watchConsoleHttp };
}

/** A command's output's last line with something on it. */
const lastLine = (text: string | undefined): string | undefined => (text ?? '').split('\n').map((l) => l.trim()).filter(Boolean).pop();

/**
 * An agent's OpenClaw console (Control UI): the routes (HB-0808; the map's
 * "Web chat and the OpenClaw console").
 *
 *  - The proxy: /v1/agents/:id/console-ui and /console-ui/* over HTTP, and the WebSocket
 *    upgrade on the raw server. Documents and assets come from the image.
 *    Live HTTP data and sockets carry the person's identity. Guest socket
 *    messages are filtered in both directions.
 *  - /v1/agents/:id/console/access (what this caller's console is),
 *    …/console/pending and …/console/approve (a new browser's pairing).
 *  - The hooks that end what a sign-out or a change of rights ends: after
 *    each request that changed something, the open sockets are judged again.
 *
 * The rules and their state are the console's gate (`ctx.consoles.gateway`,
 * src/orchestrator/console/consoleGate.ts): who may reach which console,
 * where its gateway answers, the handshakes under way and the open sockets,
 * and the 30-second sweep. This file is the HTTP and WebSocket plumbing: it
 * reads the request, asks the gate before and after each wait, and words
 * the answer. Registered where these routes stood in registerRoutes, so the
 * hooks and the upgrade listener keep their place among the others.
 */
export function registerConsoleRoutes(app: FastifyInstance, ctx: RouteContext, shutdown: AppShutdown, stopConsoles: () => void, sessions: SessionAccess): void {
  const { store, trace, providerFor, ownedAgent, watchConsoleHttp, watchConsoleSession, hostKnownAway } = ctx;
  /** The proxied console: sent on as it comes, and its attachments read whole (the Control UI's uploads). */
  const PROXIED = { ...NO_COMPRESS, ...takesAFile(ctx.files.fileMaxBytes) };
  const {
    gatewayAddr, consoleTarget, consoleAccess, consoleCaller, consoleContext, consoleStillCurrent,
    signedOut, addSocket, revalidateConsoleSockets, stopped,
  } = ctx.consoles.gateway;
  /** A console request still being prepared when Hatchabot began stopping (HB-1698): asked again once it is back. */
  const stoppingNow = (reply: FastifyReply) => reply.code(503).header('retry-after', '2').header('cache-control', 'no-store')
    .send({ error: 'Hatchabot is stopping. Try again in a moment.' });
  const unsubscribe = sessions.publicAccess?.subscribeConsoles(ctx.consoles.gateway);
  // What a web-chat guest's console visits leave in the timeline (guestConsoleLog.ts).
  const guestConsoleLog = new GuestConsoleLog();
  const copies = ctx.consoles.copies;
  const assetPolicy = consoleImagePolicy();
  /**
   * Reverse-proxy an agent's OpenClaw Control UI through the control plane.
   *
   * The gateway port is published on the HOST's loopback only — deliberately,
   * since it grants full control of that agent and must not be reachable from
   * the LAN/tailnet. But that also meant the "OpenClaw (debug)" button opened
   * `http://<whatever-host-you-browse>:<port>` and simply hung: correct for
   * someone sitting at the machine, broken for everyone else.
   *
   * Proxying instead keeps the port closed and reuses the session you already
   * have. The gateway's own bearer token still rides in the URL *fragment*,
   * which browsers never send to a server, so it stays client-side exactly as
   * before. Hatchabot prepares the verified image document for this prefix.
   */
  // Where each gateway answers, who may reach it and what ends a console are
  // the console's gate (orchestrator/console/consoleGate.ts); the sessions
  // watched across a wait are consoleSessionWatch's, above.
  /**
   * The headers one console request carries to the gateway. On an identity
   * gateway: the person's name (and a guest's scope cap), never anything the
   * browser claimed. On a token gateway (not rebuilt yet): as before.
   */
  const consoleHeaders = (
    raw: Record<string, string | string[] | undefined>, agent: Agent, role: ConsoleRole, userId: string,
    identity: boolean, remote: string | undefined,
  ): Record<string, string | string[] | undefined> => {
    const base = stripSessionCookie(raw);
    if (!identity) return stripClientIdentity(base);
    return withConsoleIdentity(base, {
      identity: consoleIdentity(agent.gatewayToken!, role, role === 'owner' ? agent.ownerId : userId),
      guest: role === 'guest',
      clientAddress: forwardedClientAddress(remote),
    });
  };
  const needsRebuildForGuests = (name: string) =>
    `${name} needs a rebuild before its guests can use the full chat. Until then, use the chat here — or ask its owner to rebuild it.`;

  // The agent gateway is the least-trusted component (it runs AI-authored tool
  // and MCP code) and authenticates via its own bearer token carried in the URL
  // fragment — it never needs, and must never receive, the owner's Hatchabot
  // session cookie. Strip only that cookie from proxied headers; keep any
  // gateway-set cookies and the Authorization bearer intact (audit 2026-09-08).
  const stripSessionCookie = (headers: Record<string, string | string[] | undefined>) => {
    const h = { ...headers };
    if (typeof h.cookie === 'string') {
      const kept = h.cookie.split(';').map((s) => s.trim()).filter((c) => c && !SESSION_COOKIE_NAME.test(c.split('=')[0]!.trim()));
      if (kept.length) h.cookie = kept.join('; ');
      else delete h.cookie;
    }
    // Our long-lived bearer tokens are for /v1/*, never for the gateway.
    if (typeof h.authorization === 'string' && /^Bearer (hatchabot|agentclaw)_/.test(h.authorization)) delete h.authorization;
    // The browser → Hatchabot hop's proxy headers (an HTTPS front such as
    // Tailscale Serve adds X-Forwarded-For/-Proto) describe THAT hop, not
    // this one. OpenClaw 2026.9 refuses gateway-authenticated routes that
    // carry forwarded claims from an address it does not trust
    // ("proxy_attribution_required" — one agent, 2026-09-24), and
    // 2026.7 already warned about them. They never belonged to the gateway.
    for (const k of Object.keys(h)) {
      const l = k.toLowerCase();
      // Tailscale Serve/Funnel adds Tailscale-User-Login and friends; 2026.9's
      // gateway counts "Tailscale-owned" headers as proxy-shaped too
      // (resolveGatewayIngressAttribution: forwarded OR Tailscale headers
      // from an untrusted address → refused). Seen on one agent, 2026-09-24.
      if (l.startsWith('x-forwarded-') || l.startsWith('tailscale-') || l === 'forwarded' || l === 'x-real-ip' || l === 'via' || l === 'x-client-ip' || l === 'true-client-ip' || l === 'cf-connecting-ip') delete h[k];
    }
    return h;
  };

  /**
   * OpenClaw asks each new browser to be approved once before it may use the
   * console — "run `openclaw devices approve <id>` on the Gateway host". The
   * gateway host is the agent's CONTAINER, which the owner can't reach from a
   * laptop, so the instruction dead-ended.
   *
   * Approving on the owner's behalf is safe for one reason: a pending request
   * can only come from a browser that reached the gateway through this proxy,
   * which requires the owner's session. The gateway itself is bound to the
   * host's loopback, and loopback clients never need pairing. So: explicit
   * click, owner only, and only requests from the last few minutes — the one
   * this person just caused, not anything that has been sitting there.
   */
  const CONSOLE_PAIRING_WINDOW_MS = 10 * 60_000;
  async function deviceDiagnostic(agent: Agent, text: string): Promise<string> {
    if (text.length > 8192) return 'OpenClaw output exceeded its capture limit.';
    try {
      const values = await diagnosticCredentials(ctx, agent.id);
      const masked = redactSecrets(redactConsoleIdentities(text, values));
      return lastLine(masked)?.slice(0, 200) ?? 'OpenClaw did not answer.';
    } catch {
      return 'OpenClaw output omitted because credentials could not be read.';
    }
  }
  /**
   * The recent pairing requests, or undefined when neither the store nor the
   * CLI could be read: that is not "nothing waiting", which the page takes
   * just after an approval for "another approval took it" (HB-1134 review).
   */
  const pendingConsoleRequests = async (agent: Agent): Promise<Array<{ requestId: string; ts: number }> | undefined> => {
    if (!agent.runtimeRef) return [];
    const provider = providerFor(agent.hostId);
    // Fast path: read OpenClaw's pending store directly (~50 ms) — the JSON
    // file on 2026.7, the state database on 2026.9 (pairing.ts). The CLI
    // takes over two seconds to start, and the panel polls this while
    // someone stares at a pairing screen. Anything the shell could not read
    // or does not recognise falls back to the CLI: a missing store is not
    // "nothing pending".
    try {
      const raw = await provider.execShell(agent.runtimeRef, pendingPairingShell());
      const rows = raw.code === 0 ? parsePendingPairing(raw.stdout) : undefined;
      if (rows) {
        const since = Date.now() - CONSOLE_PAIRING_WINDOW_MS;
        return rows.filter((r) => r.ts >= since && /^[A-Za-z0-9-]{8,64}$/.test(r.requestId));
      }
    } catch { /* fall through to the CLI */ }
    const res = await provider.exec(agent.runtimeRef, ['devices', 'list', '--json'], { timeoutMs: 20_000 }).catch(async (err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      trace(agent.id)('console.pending_unreadable', { error: await deviceDiagnostic(agent, message) });
      return undefined;
    });
    if (!res || res.incomplete || res.code !== 0) return undefined;
    try {
      const j = JSON.parse(res.stdout) as { pending?: Array<{ requestId?: string; ts?: number }> };
      const since = Date.now() - CONSOLE_PAIRING_WINDOW_MS;
      return (j.pending ?? [])
        .filter((r): r is { requestId: string; ts: number } => typeof r.requestId === 'string' && typeof r.ts === 'number')
        .filter((r) => r.ts >= since && /^[A-Za-z0-9-]{8,64}$/.test(r.requestId));
    } catch {
      return undefined;
    }
  };
  /** Said when the pending requests could not be read (the console page shows the button with it). */
  const PENDING_UNREAD = 'Could not read which browsers are waiting for approval: OpenClaw did not answer. Try again in a moment; if it keeps failing, rebuild the agent.';

  app.get<{ Params: { id: string } }>('/v1/agents/:id/console/pending', async (req, reply) => {
    const agent = ownedAgent(req, req.params.id);
    if (!agent || agent.state !== 'RUNNING') return reply.code(404).send({ error: 'Not found' });
    const session = watchConsoleHttp(req, reply, agent.ownerId), context = consoleContext(agent);
    const pending = await pendingConsoleRequests(agent);
    if (!session.valid() || !consoleStillCurrent(agent.ownerId, { agent, role: 'owner' }, context)) return reply.code(404).send({ error: 'Not found' });
    if (!pending) return reply.code(502).send({ error: PENDING_UNREAD });
    return { pending: pending.length };
  });

  app.post<{ Params: { id: string } }>('/v1/agents/:id/console/approve', async (req, reply) => {
    const agent = ownedAgent(req, req.params.id);
    if (!agent?.runtimeRef || agent.state !== 'RUNNING') return reply.code(404).send({ error: 'Not found' });
    const session = watchConsoleHttp(req, reply, agent.ownerId), context = consoleContext(agent);
    const current = () => session.valid() && consoleStillCurrent(agent.ownerId, { agent, role: 'owner' }, context);
    if (agentWorkRefusal(agent.id, { busyStore: store })) return reply.code(409).send({ error: 'The agent is busy. Try again when its operation finishes.' });
    const pending = await pendingConsoleRequests(agent);
    if (!current()) return reply.code(404).send({ error: 'Not found' });
    if (!pending) return reply.code(502).send({ error: PENDING_UNREAD });
    if (!pending.length) {
      return reply.code(409).send({ error: 'Nothing is waiting for approval. Open the console first — it asks once per browser.' });
    }
    let approved = 0;
    /** OpenClaw's last line from an approval that failed, for the timeline (its words are the container's, not the answer's). */
    let failure: string | undefined;
    for (const r of pending) {
      if (!current()) return reply.code(404).send({ error: 'Not found' });
      if (agentWorkRefusal(agent.id, { busyStore: store })) return reply.code(409).send({ error: 'The agent is busy. Try again when its operation finishes.' });
      try {
        const res = await providerFor(agent.hostId).exec(agent.runtimeRef, ['devices', 'approve', r.requestId], { timeoutMs: 20_000 });
        if (res.code === 0) { approved++; continue; }
        // Prefer the error on stderr to progress on stdout.
        failure = res.incomplete ? 'OpenClaw output was incomplete.'
          : await deviceDiagnostic(agent, res.stderr.trim() ? res.stderr : res.stdout || `exit ${res.code}`);
      } catch (err) {
        failure = await deviceDiagnostic(agent, err instanceof Error ? err.message : String(err));
      }
    }
    if (!current()) return reply.code(404).send({ error: 'Not found' });
    const failed = pending.length - approved;
    trace(agent.id)('console.device_approved', { approved, requested: pending.length, ...(failed ? { failed, error: failure } : {}) });
    // A request was found and none of it was approved: a failure, said as one,
    // never 200 with nothing approved, which the page took for "approved" and
    // stopped watching on OpenClaw's pairing screen (HB-1134).
    if (!approved) return reply.code(502).send({ error: 'OpenClaw did not approve this browser. Try again in a moment; if it keeps failing, rebuild the agent (its timeline has what OpenClaw said).' });
    return { approved, ...(failed ? { failed } : {}) };
  });

  // The web app checks for broad legacy worker scopes before launching the
  // sibling console URL. Old bookmarks reaching the server can redirect.
  const redirectToConsole = (reply: FastifyReply, agentId: string, target = '') => {
    if (identityInUrl(agentId)) return reply.code(404).send({ error: 'Not found' });
    return reply.redirect(`/v1/agents/${encodeURIComponent(agentId)}/console-ui/` + (identityInUrl(target) ? '' : target));
  };
  app.all<{ Params: { id: string } }>('/v1/agents/:id/ui', async (req, reply) =>
    redirectToConsole(reply.header('cache-control', 'no-store'), req.params.id));
  app.all<{ Params: { id: string; '*': string } }>('/v1/agents/:id/ui/*', async (req, reply) => {
    const caller = consoleCaller(ownerIdOf(req), req.params.id);
    if (!caller) return reply.code(404).send({ error: 'Not found' });
    const path = '/' + req.params['*'];
    reply.header('cache-control', 'no-store').header('content-security-policy', 'sandbox').header('x-content-type-options', 'nosniff');
    if (req.method !== 'GET' && req.method !== 'HEAD') return reply.code(410).type('text/plain').send('Reopen the console from Hatchabot.');
    if (path === '/sw.js') return reply.header('content-security-policy', assetPolicy).type('text/javascript').send(CONSOLE_WORKER_STUB);
    if (caller.role === 'guest' && !guestHttpPath(req.method, path) && path !== GUEST_VIEW_SCRIPT_PATH && !path.startsWith(CONTROL_UI_MATH_PREFIX)) {
      return reply.code(403).send({ error: 'That part of the console is for its owner.' });
    }
    const agentPath = `/v1/agents/${encodeURIComponent(caller.agent.id)}`;
    const oldRoot = agentPath + '/ui/';
    const old = new URL(req.url, 'http://console.invalid');
    const suffix = old.pathname.startsWith(oldRoot) ? old.pathname.slice(oldRoot.length) : '';
    return redirectToConsole(reply, caller.agent.id, suffix + old.search);
  });

  app.all<{ Params: { id: string; '*': string } }>('/v1/agents/:id/console-ui', PROXIED, async (req, reply) => {
    // The UI is a SPA served from a directory; without the trailing slash its
    // relative asset paths would resolve one level too high.
    return redirectToConsole(reply, req.params.id);
  });

  /**
   * What this caller's console is, before they open it: the owner learns
   * whether the token still rides in the address (a gateway not rebuilt yet);
   * a guest learns whether the full chat is there for them, and which
   * conversation is theirs — or that the agent needs a rebuild first.
   */
  app.get<{ Params: { id: string } }>('/v1/agents/:id/console/access', async (req, reply) => {
    const me = ownerIdOf(req);
    const caller = consoleCaller(me, req.params.id);
    if (!caller) return reply.code(404).send({ error: 'Not found' });
    const { agent, role } = caller;
    const session = watchConsoleHttp(req, reply, me);
    if (agent.state !== 'RUNNING' && !(agent.hibernatedAt && agent.state === 'STOPPED')) {
      return { role, console: 'unavailable', reason: 'It is not running right now.' };
    }
    // A sleeping agent: what it runs is known once it is awake; the owner's
    // console wakes it, a guest is offered the chat here meanwhile.
    if (agent.state !== 'RUNNING') return { role, console: role === 'owner' ? 'token' : 'unavailable', reason: 'It is asleep.' };
    const context = consoleContext(agent);
    const ready = await consoleAccess.ensureReady(agent);
    if (!session.valid() || !consoleStillCurrent(me, caller, context)) return reply.code(404).send({ error: 'Not found' });
    if (role === 'owner') return { role, console: ready.mode === 'unavailable' ? (ready.identity ? 'identity' : 'token') : ready.mode, ...(ready.mode === 'unavailable' ? { reason: ready.reason } : {}) };
    if (ready.mode !== 'identity') {
      return { role, console: ready.mode === 'token' ? 'needs-rebuild' : 'unavailable', reason: ready.mode === 'token' ? needsRebuildForGuests(agent.name) : ready.reason };
    }
    return { role, console: 'identity', session: consoleAccess.guestSessionKey(agent, me) };
  });

  // A guest's page loads this ahead of the app (consoleProxy.ts GUEST_VIEW_SCRIPT):
  // Hatchabot's own file, never the gateway's. Static, so anyone who may open the console may load it.
  app.get<{ Params: { id: string } }>(`/v1/agents/:id/console-ui${GUEST_VIEW_SCRIPT_PATH}`, async (req, reply) => {
    if (!consoleCaller(ownerIdOf(req), req.params.id)) return reply.code(404).send({ error: 'Not found' });
    return reply.header('content-security-policy', assetPolicy).header('content-type', 'text/javascript; charset=utf-8').header('cache-control', 'no-cache').send(GUEST_VIEW_SCRIPT);
  });

  /** The console of an agent whose machine (a runner) isn't answering: a plain page, not JSON in the frame. */
  const consoleNotice = (reply: FastifyReply, agent: Agent, text: string) => reply.code(503).header('cache-control', 'no-store').type('text/html; charset=utf-8')
    .send(`<!doctype html><meta charset="utf-8"><title>${escapeHtml(agent.name)}</title><body style="font:15px system-ui,sans-serif;padding:32px;color:#555;max-width:520px">${escapeHtml(text)}</body>`);
  const machineAway = (reply: FastifyReply, agent: Agent, role: ConsoleRole) => {
    const host = (role === 'owner' && store.getHost(agent.hostId)?.name) || 'its machine';
    return consoleNotice(reply, agent, `${agent.name} runs on ${host}, which isn't answering — it may be asleep or offline. Its chat opens again once that machine is back.`);
  };
  app.all<{ Params: { id: string; '*': string } }>('/v1/agents/:id/console-ui/*', PROXIED, async (req, reply) => {
    reply.header('content-security-policy', assetPolicy).header('x-content-type-options', 'nosniff');
    const me = ownerIdOf(req);
    const caller = consoleCaller(me, req.params.id);
    if (!caller) return reply.code(404).send({ error: 'No debug gateway for this agent.' });
    const session = watchConsoleHttp(req, reply, me);
    // Local renderer assets follow this console's access checks. Even unknown
    // paths in this namespace stop here; no package path reaches the gateway.
    const localPath = `/${req.params['*']}`;
    if (localPath.startsWith(CONTROL_UI_MATH_PREFIX)) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return reply.code(404).send({ error: 'Not found' });
      const asset = readControlUiMathAsset(localPath);
      if (!asset) return reply.code(404).send({ error: 'Not found' });
      return reply.header('cache-control', 'no-store').header('x-content-type-options', 'nosniff')
        .header('content-length', String(asset.body.length)).type(asset.contentType).send(req.method === 'HEAD' ? undefined : asset.body);
    }
    // An owner console's small compatibility shim keeps OpenAI's brokered
    // Talk offer under this agent's proxy. Never forwarded to the gateway.
    if (`/${req.params['*']}` === TALK_PROXY_SCRIPT_PATH) {
      if (caller.role !== 'owner' || (req.method !== 'GET' && req.method !== 'HEAD')) return reply.code(404).send({ error: 'Not found' });
      return reply.header('cache-control', 'no-store').type('text/javascript; charset=utf-8').send(TALK_PROXY_SCRIPT);
    }
    // The console's service worker is not OpenClaw's: every agent's console
    // registered one under its own path on this one site and cached its own
    // copy of the console (55 MB a build, three builds kept), and fifty agents
    // filled the browser's storage for the site — every console then warned
    // "Could not store the previous draft in browser storage" on each keystroke.
    // The stand-in (consoleWorkerStub.ts) clears those caches and unregisters
    // itself. Answered here, whatever the agent's machine is doing.
    if ((req.method === 'GET' || req.method === 'HEAD') && req.params['*'] === 'sw.js') {
      return reply.header('cache-control', 'no-store').type('text/javascript; charset=utf-8').send(CONSOLE_WORKER_STUB);
    }
    // A machine already known not to answer: say so in words, without waiting on it.
    if (hostKnownAway(caller.agent.hostId)) return machineAway(reply, caller.agent, caller.role);
    const host = store.getHost(caller.agent.hostId);
    const hostContext = JSON.stringify(host);
    // This machine's ssh too old to forward a runner's console: said as that, not as the runner away (HB-0525 review).
    let sshTooOld: string | undefined;
    const target = await consoleTarget(caller.agent).catch((err: unknown) => { if (err instanceof SshClientTooOldError) sshTooOld = err.userMessage; return undefined; });
    const fresh = consoleCaller(me, caller.agent.id);
    if (!session.valid() || !fresh || fresh.role !== caller.role || fresh.agent.ownerId !== caller.agent.ownerId) return reply.code(404).send({ error: 'Not found' });
    const targetCaller = target && { agent: target.agent, role: caller.role };
    const context = target && consoleContext(target.agent);
    const current = () => session.valid() && !!targetCaller && !!context && targetCaller.agent.ownerId === caller.agent.ownerId &&
      hostContext === JSON.stringify(store.getHost(caller.agent.hostId)) && consoleStillCurrent(me, targetCaller, context);
    if (target && !current()) return reply.code(404).send({ error: 'Not found' });
    if (!target) {
      if (sshTooOld) return consoleNotice(reply, caller.agent, sshTooOld);
      if (host?.kind !== 'local') return machineAway(reply, caller.agent, caller.role);
      return reply.code(404).send({ error: 'No debug gateway for this agent.' });
    }
    let path = `/${req.params['*'] ?? ''}`;
    const ready = await consoleAccess.ensureReady(target.agent);
    if (!current()) return reply.code(404).send({ error: 'Not found' });
    // Hatchabot began stopping while this was being prepared: nothing is asked of the gateway (HB-1698).
    if (stopped()) return stoppingNow(reply);
    const identity = ready.mode === 'identity' || (ready.mode === 'unavailable' && !!ready.identity);
    if (caller.role === 'guest') {
      // A guest only ever reaches an identity gateway, and only its chat's paths.
      if (ready.mode !== 'identity') return reply.code(409).send({ code: 'needs-rebuild', error: ready.mode === 'token' ? needsRebuildForGuests(target.agent.name) : ready.reason });
      const judged = guestHttpPath(req.method, path);
      if (judged === undefined) {
        app.log.info({ agent: target.agent.id, userId: me, http: `${req.method} ${JSON.stringify((identityInUrl(path) ? '…' : path).slice(0, 80))}` }, 'console.guest_refused');
        return reply.code(403).send({ error: 'That part of the console is for its owner.' });
      }
      // What the gateway gets is exactly what was judged.
      path = judged;
    }
    const gatewayHeaders = (raw: FastifyRequest['headers']) => ({
      ...consoleHeaders(raw, target.agent, caller.role, me, identity, req.socket.remoteAddress),
      host: `127.0.0.1:${target.addr.port}`, connection: 'close',
    });
    // Both the document and the browser consume the same authenticated, filtered
    // settings resource. It never participates in the general redirect relay.
    const readSettings = () => {
      const headers = gatewayHeaders({ 'accept-encoding': 'br, gzip', 'sec-fetch-site': 'same-origin',
        ...(!identity ? { authorization: `Bearer ${target.agent.gatewayToken}` } : {}),
      });
      return readConsoleSettings(reply, target.addr, headers, caller.role === 'guest');
    };
    const settingsUnavailable = () => reply.code(503).header('retry-after', '2').header('cache-control', 'no-store')
      .header('content-security-policy', 'sandbox').type('text/plain; charset=utf-8')
      .send('Hatchabot could not read the console settings. Reopen the console in a moment.');
    if ((req.method === 'GET' || req.method === 'HEAD') && /^(?:\/__openclaw(?:__)?)?\/control-ui-config\.json$/.test(path)) {
      const config = await readSettings();
      if (!current()) return reply.code(404).send({ error: 'Not found' });
      if (!config) return settingsUnavailable();
      setConsoleRelayHeaders(reply, {});
      return reply.type('application/json').send(config);
    }
    const prefix = `/v1/agents/${encodeURIComponent(target.agent.id)}/console-ui`;
    const encodedPath = /^\/v1\/agents\/[^/]+\/console-ui(\/[^?]*)/.exec(req.raw.url ?? '')?.[1];
    const file = consoleImageFile(req.method, path, encodedPath, req.headers);
    if (file !== undefined) {
      const provider = providerFor(target.agent.hostId);
      const read = async () => {
        const info = target.agent.runtimeRef && await provider.info(target.agent.runtimeRef);
        if (!info || !info.imageId) throw new Error('Missing console image ID.');
        const copy = await copies.get(info.imageId, provider.images);
        if (file !== 'index.html') {
          const relative = imageAssetFile(file, info.imageId);
          if (!relative || !copy.digest(relative)) return { status: 404 as const };
          const asset = consoleAssetRepresentation(copy, relative, req.headers['accept-encoding']);
          if (!asset) return { status: 406 as const };
          return {
            body: await copy.read(asset.path), type: consoleAssetType(relative), policy: assetPolicy,
            encoding: asset.encoding, etag: relative === file ? undefined : `"console-${asset.digest}"`,
          };
        }
        const bytes = await copy.read('index.html');
        if (!bytes) throw new Error('Missing console document.');
        if (!current()) throw new Error('Console access changed.');
        if (stopped()) return { status: 'stopping' as const };
        const state = await readSettings();
        if (!state) return { status: 503 as const };
        const page = buildConsoleDocument(bytes.toString('utf8'), prefix, info.imageId, caller.role === 'guest', state);
        return { ...page, type: 'text/html; charset=utf-8' };
      };
      const image = await read().catch(() => undefined);
      if (!current()) return reply.code(404).send({ error: 'Not found' });
      reply.header('cache-control', 'no-store');
      if (!image) return reply.code(503).header('content-security-policy', 'sandbox').type('text/plain; charset=utf-8')
        .send('Hatchabot cannot show this console. Ask the machine owner to check the agent’s runtime image on the machine where it runs and remove any writable agent share covering Hatchabot’s data or console files. Rebuild with a supported image if the console manifest is missing. Then reopen the console.');
      if (image.status === 'stopping') return stoppingNow(reply);
      if (image.status === 503) return settingsUnavailable();
      if (image.status === 406) return reply.header('vary', 'Accept-Encoding').code(406).send();
      if (!image.body) return reply.code(404).send({ error: 'Console file not found.' });
      if (image.encoding) {
        reply.header('vary', 'Accept-Encoding');
        if (image.encoding !== 'identity') reply.header('content-encoding', image.encoding);
      }
      if (image.etag) {
        reply.header('cache-control', 'private, no-cache').header('etag', image.etag);
        if (etagMatches(req.headers['if-none-match'], image.etag)) return reply.code(304).send();
      }
      return reply.header('content-security-policy', image.policy).header('x-frame-options', 'SAMEORIGIN')
        .header('referrer-policy', 'no-referrer').header('content-length', String(image.body.length))
        .type(image.type).send(req.method === 'HEAD' ? undefined : image.body);
    }
    const qs = req.raw.url?.includes('?') ? req.raw.url.slice(req.raw.url.indexOf('?')) : '';
    const forwarded: Record<string, string | string[] | undefined> = gatewayHeaders(req.headers);
    // A 304 must never revive an old, differently trusted gateway response.
    delete forwarded['if-none-match'];
    delete forwarded['if-modified-since'];
    // The body as it will be sent, and a content-length that matches it: a
    // parsed JSON body re-serialised can be shorter than the client's declared
    // length, and the gateway then waits for bytes that never come (30th audit).
    const outBody: Buffer | undefined = req.body === undefined || req.body === null ? undefined
      : Buffer.isBuffer(req.body) ? req.body : Buffer.from(typeof req.body === 'string' ? req.body : JSON.stringify(req.body));
    delete forwarded['content-length'];
    if (outBody) forwarded['content-length'] = String(outBody.length);
    const upstream = await readConsoleGateway(reply, target.addr, path + qs, req.method, forwarded, outBody)
      .catch(() => undefined);
    if (!current()) return reply.code(404).send({ error: 'Not found' });
    if (!upstream) return reply.code(502).send({ error: "The agent's gateway did not answer." });
    if (upstream.status === 304 || [301, 302, 303, 307, 308].includes(upstream.status)) {
      setConsoleRelayHeaders(reply, {});
      if (upstream.status === 304) return reply.code(502).send();
      const location = consoleRedirect(upstream.headers.location, path + qs, target.addr.port, prefix, caller.role === 'guest', req.method, upstream.status);
      if (location === null) return reply.code(upstream.status).send();
      if (!location) return reply.code(502).type('text/plain').send('The gateway redirect is outside the permitted console paths.');
      return reply.code(upstream.status).header('location', location).send();
    }
    const head = req.method === 'HEAD';
    const safe = await consoleRelayBody(upstream, head);
    if (!current()) return reply.code(404).send({ error: 'Not found' });
    setConsoleRelayHeaders(reply, safe.headers);
    const length = safe.headers['content-length'];
    if (head && length && /^\d+$/.test(length)) reply.header('content-length', length);
    return reply.code(safe.status).send(head ? undefined : safe.body);
  });

  // The Control UI opens a WebSocket for live updates; without it the page
  // loads but never comes alive ("Could not connect"). Fastify never sees an
  // upgrade, so hook the raw server and splice the sockets together.
  //
  // Authorization goes through auth.ts's own resolver rather than a re-implementation:
  // deriving the principal here by hand would duplicate session logic across
  // password and identity modes, and anything that silently fell back to
  // LOCAL_OWNER would forward an UNAUTHENTICATED upgrade on a password-mode
  // install. No resolver (or no session) means the socket is destroyed.
  //
  // A guest's socket is not spliced blind: every message is read
  // (consoleProxy.ts spliceGuest) and a removal closes it (consoleAccess).
  // After any request that changed something (a sign-out, a password, an
  // account, a member's access, a factor): what it ended, it ends for open
  // sockets too. Reads change nothing and are not worth a sweep. At onSend,
  // which comes with every answer: onResponse never comes for a caller that
  // hung up (HB-1405, as the request holds in routes.ts, HB-0630), and a
  // sign-out whose tab closed left its sockets open until the sweep. What it
  // throws never turns the request's own answer into an error.
  app.addHook('onSend', async (req, reply, payload) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS' || reply.statusCode >= 400) return payload;
    try {
      if (req.routeOptions.url === '/v1/logout') {
        const ended = readSessionCookie(req.headers.cookie, requestIsHttps(req))?.value;
        if (ended) signedOut(ended);
      }
      revalidateConsoleSockets();
    } catch (err) { app.log.warn({ err }, 'console.revalidate_failed'); }
    return payload;
  });
  app.addHook('onClose', async () => { unsubscribe?.(); stopConsoles(); });

  onConsoleUpgrade(app, shutdown, async (rawReq, socket, head) => {
    const url = rawReq.url ?? '';
    const m = /^\/v1\/agents\/([^/]+)\/(?:ui|console-ui)(?:\/([^?]*))?(?:\?|$)/.exec(url);
    // Not a console: nobody else answers upgrades here, and one left alone
    // stayed open until the client gave up (HB-0056). The public listener does the same.
    if (!m) { if (app.server.listenerCount('upgrade') <= 1) socket.destroy(); return; }
    // The handshake's one clean-up (HB-1698, HB-1995): the browser's socket
    // and, once it is asked, the request to the gateway, until the gateway
    // answers and its answer is spliced or refused. A refusal here, the
    // gate's stop and the browser leaving all end both, so a gateway that
    // never answers is not left holding a request. Leaving is the socket's
    // close, or the end of the browser's half: the socket is half-open.
    let upReq: ReturnType<typeof httpRequest> | undefined;
    let answered = false;
    const deny = () => { socket.destroy(); if (!answered) upReq?.destroy(); };
    socket.once('end', () => { if (!answered) deny(); });
    socket.once('close', () => { if (!answered) deny(); });
    // A page on another site — a neighbouring tenant's is the SAME site, so
    // SameSite does not stop it — must not open a console with this
    // browser's cookie (requestOrigin.ts).
    const foreign = foreignRequest(rawReq as RequestLike);
    if (foreign) {
      app.log.warn({ path: redactUrlForLog(url), why: foreign }, 'console.foreign_upgrade_refused');
      return deny();
    }
    // Nor, with sign-in off, one sent to a name a page from elsewhere could have (HB-2178).
    const stranger = sessions.nobodySignsIn && strangersHost(rawReq.headers);
    if (stranger) {
      app.log.warn({ path: redactUrlForLog(url), host: stranger }, 'console.unknown_name_refused');
      return deny();
    }
    const resolve = sessions.principalFromCookieHeader;
    if (!resolve) return deny();
    const principal = resolve(rawReq.headers.cookie, requestIsHttps(rawReq as RequestLike));
    if (!principal) return deny();
    // On the public listener the gate's rules apply to the socket too: the
    // public pass, its idle limit, the second factor (publicAccess.ts).
    if (isPublic(rawReq)) {
      const refused = sessions.publicAccess ? sessions.publicAccess.refuseSession(rawReq, principal.ownerId) : 'no public gate';
      if (refused) {
        app.log.warn({ path: redactUrlForLog(url), why: refused }, 'console.public_upgrade_refused');
        return deny();
      }
    }

    // Same rule as the page itself, against the real caller: the owner, or a
    // guest the owner gave web chat.
    const caller = consoleCaller(principal.ownerId, m[1]!);
    if (!caller || caller.agent.state !== 'RUNNING') return deny();
    // A stop ends it while it waits (the gate's stop: `deny` closes its socket).
    const session = watchConsoleSession(rawReq, principal.ownerId, deny);
    socket.once('close', session.done);
    const context = consoleContext(caller.agent);
    const current = () => !socket.destroyed && session.valid() && consoleStillCurrent(principal.ownerId, caller, context) &&
      resolve(rawReq.headers.cookie, requestIsHttps(rawReq as RequestLike))?.ownerId === principal.ownerId &&
      (!isPublic(rawReq) || (!!sessions.publicAccess && !sessions.publicAccess.refuseSession(rawReq, principal.ownerId)));
    socket.on('error', () => {}); // the awaits below must not leave an unhandled error
    const addr = await gatewayAddr(caller.agent).catch(() => undefined);
    if (!addr || !current()) return deny();
    const ready = await consoleAccess.ensureReady(caller.agent).catch(() => ({ mode: 'unavailable' as const, reason: 'error', identity: false }));
    if (!current()) return deny();
    const identity = ready.mode === 'identity' || (ready.mode === 'unavailable' && !!ready.identity);
    const guest = caller.role === 'guest';
    if (guest && ready.mode !== 'identity') return deny();
    // A guest's socket is the app's own, at the root — not a worker, node or plugin door.
    if (guest && (m[2] ?? '') !== '') return deny();
    if (socket.destroyed) return;
    // A guest's consoles are counted at the door, each may hold up to its
    // queue limit, so how many is bounded (MAX_GUEST_CONSOLES): the count,
    // the room promised past it, when it was last used and the time to
    // connect are consoleAccess.admitGuest's, in that order.
    let guestUp: Duplex | undefined;
    let admitted: GuestAdmission | undefined;
    if (guest) {
      const door = consoleAccess.admitGuest(caller.agent.id, principal.ownerId, {
        max: MAX_GUEST_CONSOLES, idleFor: GUEST_IDLE_TO_CLOSE_MS, every: GUEST_ROOM_EVERY_MS, connectTimeoutMs: GUEST_CONNECT_TIMEOUT_MS,
        destroy: () => { socket.destroy(); upReq?.destroy(); guestUp?.destroy(); },
        timedOut: () => app.log.warn({ agent: caller.agent.id, userId: principal.ownerId }, 'console.guest_connect_timeout'),
      });
      if (door.refused === 'connecting') {
        app.log.warn({ agent: caller.agent.id, userId: principal.ownerId }, 'console.guest_too_many_connecting');
        return deny();
      }
      if (door.refused) {
        app.log.warn({ agent: caller.agent.id, userId: principal.ownerId, why: `you have ${MAX_GUEST_CONSOLES} chats open; close one` }, 'console.guest_too_many');
        return deny();
      }
      admitted = door.admitted;
      socket.on('close', () => admitted!.closed());
    }

    const qs = url.includes('?') ? url.slice(url.indexOf('?')) : '';
    const offer = consoleHeaders(rawReq.headers, caller.agent, caller.role, principal.ownerId, identity, rawReq.socket.remoteAddress);
    const up = httpRequest({
      host: addr.host,
      port: addr.port,
      path: `/${m[2] ?? ''}${qs}`,
      method: 'GET',
      headers: { ...offer, host: `127.0.0.1:${addr.port}` },
    });
    upReq = up;
    up.on('upgrade', (upRes, upSocket, upHead) => {
      // The gateway answered: from here this handler owns its socket, splicing or closing it.
      answered = true;
      if (!current()) { upSocket.destroy(); socket.destroy(); admitted?.closed(); return; }
      if (upRes.statusCode !== 101 || upRes.headers.upgrade?.toLowerCase() !== 'websocket' || !validConsoleHandshake(offer, upRes.headers)) {
        upSocket.destroy(); socket.destroy(); admitted?.closed(); return;
      }
      session.done(); // from here the established socket's cookie is tracked below
      // The guest left while the gateway was answering: nothing to splice.
      if (guest && socket.destroyed) { upSocket.destroy(); admitted!.closed(); return; }
      const handshake = ['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade'];
      for (const key of ['sec-websocket-accept', 'sec-websocket-protocol', 'sec-websocket-extensions']) {
        const value = upRes.headers[key];
        if (typeof value === 'string') handshake.push(`${key}: ${value}`);
      }
      socket.write(handshake.join('\r\n') + '\r\n\r\n');
      if (upHead?.length) upSocket.unshift(upHead);
      // Remembered while it is open, so it can be closed when what let it in ends.
      const entry: ConsoleSocket = {
        ownerId: principal.ownerId, agentId: caller.agent.id, role: caller.role,
        cookie: rawReq.headers.cookie, https: requestIsHttps(rawReq as RequestLike), public: isPublic(rawReq),
        lastActive: Date.now(), close: () => { socket.destroy(); upSocket.destroy(); },
        stillCurrent: () => consoleStillCurrent(principal.ownerId, caller, context),
      };
      const forgetSocket = addSocket(entry);
      socket.on('close', forgetSocket);
      // A guest's browser may still be taking what waits for it after the
      // gateway has closed (spliceGuest drains it, at most GUEST_DRAIN_MS):
      // it stays counted, and closable, until its own socket ends.
      if (!guest) upSocket.on('close', forgetSocket);
      // What an upload's pieces marked is put back if it does not count once
      // whole (onUploadRefused), but not what else they did meanwhile (GuestActivity).
      // A guest's was last used when it was let in (admitGuest).
      const activity = new GuestActivity(admitted?.usedAt ?? 0, entry.lastActive);
      const noteActivity = () => { admitted?.used(activity.usedAt); entry.lastActive = activity.wallAt; };
      const markActive = (what?: 'upload' | 'waiting') => {
        activity.mark(what);
        noteActivity();
      };
      if (guest) {
        // Whatever the browser sent after its upgrade request goes through the
        // filter too: put back before any 'data' listener, which would get it
        // alone (unshift emits at once to a flowing socket) and lose it.
        if (head?.length) socket.unshift(head);
        guestUp = upSocket;
        const refusedOnce = new Set<string>();
        const spliced = spliceGuest(socket, upSocket, {
          identity: consoleIdentity(caller.agent.gatewayToken!, 'guest', principal.ownerId),
          scope: { agentId: caller.agent.slug, sessionKey: consoleAccess.guestSessionKey(caller.agent, principal.ownerId) },
          // The person's own messages, read or waiting: what the idle limit goes by for a guest (HB-0593).
          onActive: markActive,
          onUploadRefused: () => {
            activity.putBack();
            noteActivity();
          },
          // Once per method per connection: the app polls some of them. The
          // timeline gets only what guestConsoleLog lets through (the app's
          // startup calls never, others once a day); the service log gets each.
          onRefused: (method) => {
            const name = (method ?? '').slice(0, 60);
            // Bounded too: past this many names, a connection's refusals are only answered.
            if (refusedOnce.has(name) || refusedOnce.size >= 100) return;
            refusedOnce.add(name);
            const recorded = guestConsoleLog.refusal(caller.agent.id, principal.ownerId, name);
            if (recorded) trace(caller.agent.id)('console.guest_refused', { userId: principal.ownerId, method: recorded });
            else app.log.info({ agent: caller.agent.id, userId: principal.ownerId, method: name }, 'console.guest_refused');
          },
          // Not passed on (not a JSON object, or Hatchabot's own failure to scrub it): logged.
          onScrubError: (e) => app.log.error({ err: e, agent: caller.agent.id, userId: principal.ownerId }, 'console.guest_scrub_failed'),
          // Across the guest's consoles (GUEST_HELD_LIMIT).
          countHeld: (change) => consoleAccess.addGuestHeld(principal.ownerId, change),
        });
        // Connected: the console promised as its room is closed now. Used
        // again meanwhile (rare), it stays, and this one gives way.
        const kept = admitted!.connected(spliced);
        if (kept.closed) app.log.warn({ agent: kept.closed, userId: principal.ownerId }, 'console.guest_oldest_closed');
        if (kept.refused) {
          const why = `you have ${MAX_GUEST_CONSOLES} chats open; close one`;
          app.log.warn({ agent: caller.agent.id, userId: principal.ownerId, why }, 'console.guest_too_many');
          spliced.close(1008, `refused: ${why}`);
          return;
        }
        // Where the visit came from, so an owner who sees one they don't
        // recognise can tell which device it is (2026-10-10): the browser,
        // the address Tailscale Serve or Funnel forwarded, and the tailnet
        // user Serve names. None of it is a credential.
        const tsUser = String(rawReq.headers['tailscale-user-login'] ?? '').slice(0, 120);
        const visit = { userId: principal.ownerId, device: deviceLabel(rawReq.headers['user-agent']), from: publicClientAddress(rawReq), ...(tsUser ? { tailnetUser: tsUser } : {}) };
        if (guestConsoleLog.opened(caller.agent.id, principal.ownerId)) trace(caller.agent.id)('console.guest_opened', visit);
        else app.log.info({ agent: caller.agent.id, ...visit }, 'console.guest_opened');
        // The owner's view names guests' sessions after them (best-effort).
        void consoleAccess.nameGuests(caller.agent, true).catch(() => {});
        return;
      }
      socket.on('data', () => markActive());
      if (identity) void consoleAccess.nameGuests(caller.agent).catch(() => {});
      upSocket.on('error', () => socket.destroy());
      socket.on('error', () => upSocket.destroy());
      socket.pipe(upSocket);
      pipeline(upSocket, source => ownerGatewayFrames(source, upRes.headers['sec-websocket-extensions']), socket, err => { if (err) upSocket.destroy(); });
    });
    // The gateway answered without upgrading (it refused): say so, then close.
    up.on('response', (res) => {
      try { socket.end(`HTTP/1.1 ${res.statusCode ?? 502} Gateway refused the upgrade\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => socket.destroy()); } catch { socket.destroy(); }
      res.destroy();
    });
    up.on('error', deny);
    // An owner's early bytes went with the request as before; a guest's went through the filter above.
    up.end(!guest && head?.length ? head : undefined);
  });
}

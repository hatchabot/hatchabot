import { AdoptionBusyError } from '../util/adoptionBarrier.js';
import type { AppShutdown } from '../util/appShutdown.js';
import http from 'node:http';
import net from 'node:net';
import { underWay } from '../util/queues.js';
import { waitWithBackoff, type BackoffWait } from '../util/backoffWait.js';

/**
 * The management agent's only way out of its jail (docs/ops-agent-design.md).
 *
 * A small server bound to the isolated network's gateway address — so it is
 * reachable from that network and from this host, and from nowhere else. The
 * agent never touches Hatchabot's main port. Two jobs:
 *
 *  - POST /mcp: Hatchabot's tools, as an MCP server over HTTP. Authenticated
 *    by the agent's propose-only key; every call goes through the broker.
 *  - CONNECT host:443: an allowlisting HTTPS proxy, so the agent can reach its
 *    AI provider (and Telegram, if it has a bot) and nothing else.
 */

export interface OpsHandlers {
  shutdown?: AppShutdown;
  /** JSON-RPC in, JSON-RPC out (undefined for a notification). Throws OpsAuthError for a bad key. */
  mcp(token: string, message: unknown): Promise<unknown>;
  /** Hosts this key may CONNECT to, or undefined for a bad key. */
  allowedHosts(token: string): string[] | undefined;
  /**
   * May this peer address use the door at all? Every legitimate connection
   * arrives from a management agent's own doorman; anything else on this
   * machine is refused before its key is even looked at. Rejects with
   * `OpsPeerUnread` while it cannot tell yet (the first look for the
   * doormen has not ended): the knock is answered "try again", and never let in.
   */
  peerOk?: (ip: string) => Promise<boolean>;
  /** How the tunnel reaches the far side. Tests pass a socket that never answers. */
  dial?: (host: string, port: number, onReady: () => void) => net.Socket;
  log?(event: string, detail: Record<string, unknown>): void;
  /** Is this a doorman's key (the preamble)? A signed connection needs no address check. */
  doormanKeyOk?(key: string): boolean;
}

export class OpsAuthError extends Error {}

/**
 * The peer check cannot tell yet who the doormen are (HB-1641): until the
 * first look for them after a start has ended, an address that look has not
 * named is not let in. The door answers 503 with `Retry-After: 1`, to a tool
 * call (as while Hatchabot stops or an adoption holds the door) and to a
 * tunnel alike, before any key is looked at; a try after the look is judged
 * on what it found. A doorman that signs its connections ("HBDM <key>", every
 * manager built since v2.88.0) is never judged by address, so the look never
 * holds it: this reaches only a doorman from before the preamble.
 */
export class OpsPeerUnread extends Error {
  constructor(message = 'the first look for the doormen has not ended') {
    super(message);
    this.name = 'OpsPeerUnread';
  }
}
/** What a door answers a knock it cannot judge yet: a second, then again. */
const TRY_AGAIN_SECONDS = '1';

/**
 * The doorman's first line on a connection to the door: "HBDM <key>\n". Where
 * a peer's address says nothing — the door on loopback, every container of a
 * rootless daemon arriving as 127.0.0.1 (30th audit) — this is what proves the
 * connection came through a doorman and not from any other container that
 * got hold of a manager's key. The key is minted per build, lives in the
 * doorman's environment and in Hatchabot's store, never on the manager's
 * volume. A connection with no preamble (a doorman from before this rule) is
 * handed on unsigned and judged by its address, as before.
 */
export const DOORMAN_PREAMBLE = 'HBDM ';
type SignedSocket = net.Socket & { hbSigned?: boolean };
export function withDoormanPreamble(httpServer: http.Server, keyOk: (key: string) => boolean): net.Server {
  return net.createServer((sock: SignedSocket) => {
    let buf = Buffer.alloc(0);
    let decided = false;
    const timer = setTimeout(() => { if (!decided) { decided = true; sock.destroy(); } }, 5000);
    timer.unref();
    sock.once('close', () => clearTimeout(timer));
    const hand = (rest: Buffer, signed: boolean) => {
      decided = true; clearTimeout(timer);
      sock.removeListener('data', onData);
      sock.hbSigned = signed;
      sock.pause();
      if (rest.length) sock.unshift(rest);
      httpServer.emit('connection', sock);
      sock.resume();
    };
    const onData = (c: Buffer) => {
      if (decided) return;
      buf = Buffer.concat([buf, c]);
      const head = buf.subarray(0, DOORMAN_PREAMBLE.length).toString('latin1');
      if (buf.length < DOORMAN_PREAMBLE.length) { if (!DOORMAN_PREAMBLE.startsWith(head)) hand(buf, false); return; }
      if (head !== DOORMAN_PREAMBLE) return hand(buf, false);
      const nl = buf.indexOf(10);
      if (nl < 0) { if (buf.length > 200) { decided = true; sock.destroy(); } return; }
      const key = buf.subarray(DOORMAN_PREAMBLE.length, nl).toString('utf8').trim();
      // A key store that cannot be read refuses this connection: the doorman
      // dials again. It never ends the process (it ran in a socket's callback).
      let signedBy = false;
      try { signedBy = keyOk(key); } catch { signedBy = false; }
      if (!signedBy) { decided = true; sock.destroy(); return; }
      hand(buf.subarray(nl + 1), true);
    };
    sock.on('data', onData);
    sock.on('error', () => {});
  });
}

/** ::ffff:172.20.0.2 and 172.20.0.2 are the same peer. */
export const normalizeIp = (ip: string | undefined): string => String(ip ?? '').replace(/^::ffff:/, '');

const bearer = (h: string | undefined): string => (h && /^Bearer\s+/i.test(h) ? h.replace(/^Bearer\s+/i, '').trim() : '');
function proxyToken(h: string | undefined): string {
  if (!h || !/^Basic\s+/i.test(h)) return '';
  const raw = Buffer.from(h.replace(/^Basic\s+/i, ''), 'base64').toString('utf8');
  return raw.includes(':') ? raw.slice(raw.indexOf(':') + 1) : '';
}

export function createOpsServer(handlers: OpsHandlers): http.Server {
  const log = handlers.log ?? (() => {});
  const server = http.createServer((req, res) => {
    const send = (code: number, body?: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(code, body === undefined ? headers : { ...headers, 'content-type': 'application/json' });
      res.end(body === undefined ? undefined : JSON.stringify(body));
    };
    if (handlers.shutdown?.stopping) return send(503);
    if (req.url !== '/mcp') return send(404, { error: 'Not found' });
    // Streamable HTTP without a server-initiated stream: POST only.
    if (req.method !== 'POST') return send(405, { error: 'POST only' });

    let closed = req.destroyed;
    req.once('close', () => { closed = true; });
    const handle = async () => {
      // Only a management agent's own doorman may use the door: anything else
      // on this machine is turned away before its key is looked at
      // (docs/ops-agent-design.md).
      const peer = normalizeIp(req.socket.remoteAddress);
      const signed = (req.socket as SignedSocket).hbSigned === true;
      if (!signed && handlers.peerOk) {
        const said = await handlers.peerOk(peer).then((ok) => ok === true, (err: unknown) => (err instanceof OpsPeerUnread ? 'unread' as const : false));
        if (said === 'unread') {
          log('ops.peer_unread', { peer, path: 'mcp' });
          return send(503, { error: 'Try again in a moment.' }, { 'retry-after': TRY_AGAIN_SECONDS });
        }
        if (!said) {
          log('ops.peer_refused', { peer, path: 'mcp' });
          return send(403, { error: 'Not your door.' });
        }
      }

      const body = await new Promise<Buffer | undefined>((resolve) => {
        if (closed || req.destroyed) { resolve(undefined); return; }
        req.once('close', () => resolve(undefined));
        const chunks: Buffer[] = [];
        let size = 0;
        req.on('data', (c: Buffer) => {
          size += c.length;
          if (size > 1_000_000) { req.destroy(); resolve(undefined); } else chunks.push(c);
        });
        req.on('end', () => resolve(Buffer.concat(chunks)));
        req.on('error', () => resolve(undefined));
      });
      if (body === undefined) return;

      let msg: unknown;
      try { msg = JSON.parse(body.toString('utf8')); } catch { return send(400, { error: 'Bad JSON' }); }
      try {
        const token = bearer(req.headers.authorization);
        // A batch is a courtesy, not a fan-out: bounded and one at a time,
        // or one 1 MB array became thousands of concurrent requests (26th audit).
        if (Array.isArray(msg) && msg.length > 20) return send(400, { error: 'At most 20 requests in one batch' });
        let out: unknown;
        if (Array.isArray(msg)) {
          const results: unknown[] = [];
          for (const m of msg) { const r = await handlers.mcp(token, m); if (r !== undefined) results.push(r); }
          out = results;
        } else {
          out = await handlers.mcp(token, msg);
        }
        if (out === undefined || (Array.isArray(out) && !out.length)) return send(202);
        return send(200, out);
      } catch (e) {
        if (e instanceof OpsAuthError) return send(401, { error: 'Unknown key' });
        log('ops.mcp_error', { error: String((e as Error).message ?? e).slice(0, 300) });
        return send(500, { error: 'Internal error' });
      }
    };
    void (handlers.shutdown ? handlers.shutdown.request(handle) : handle()).catch((err) => { // an answer that cannot be written (headers sent, then a body that will not serialize): not the process's end (HB-0374)
      if (err instanceof AdoptionBusyError) return send(503);
      log('ops.mcp_error', { error: String((err as Error)?.message ?? err).slice(0, 300) });
      res.destroy();
    });
  });

  // The allowlisting proxy. Anything not CONNECT host:443 to a listed host is
  // refused; plain-HTTP proxying is never offered. A bounded number of tunnels
  // at a time: a confused agent must not be able to hold the box's sockets open.
  //
  // The cap is per manager (per proxy key), not per door: one account's
  // manager holding every tunnel used to leave every other account's manager
  // with 429 on its AI and Telegram (night review, 2026-09-27). A tunnel with
  // no traffic either way for OPS_TUNNEL_IDLE_MS is closed.
  const MAX_TUNNELS = Number(process.env.HATCHABOT_OPS_MAX_TUNNELS) || 24;
  const TUNNEL_IDLE_MS = Number(process.env.HATCHABOT_OPS_TUNNEL_IDLE_MS) || 10 * 60_000;
  /** Each key's open tunnels (counted). */
  const tunnelsBy = underWay();
  server.on('connect', (req, client, head) => {
    if (handlers.shutdown?.stopping) { client.destroy(); return; }
    const sock = client as net.Socket;
    const deny = (code: string, headers = '') => { sock.end(`HTTP/1.1 ${code}\r\n${headers}\r\n`); };
    sock.on('error', () => {});
    const peer = normalizeIp(sock.remoteAddress);

    // Watched from here: a client that leaves while the peer check is out
    // was gone before the tunnel's own close watch was set, so its slot and
    // the far end it dialled were held until the far end closed or idled
    // out, and enough of them turned real managers away with 429 (HB-0941).
    // Gone is destroyed, or its FIN: an http socket is half-open, so a client
    // that ends its half and waits has no close and is not destroyed.
    let clientEnded = false;
    sock.once('end', () => { clientEnded = true; });

    // The key, the hosts it may reach and its cap, for a peer the door has
    // let in, and only then (HB-1641): a peer that is not a doorman's never
    // has its key read, and a key revoked while the peer check was out is
    // refused. A key store that cannot be read refuses this tunnel (try
    // again); it never ends the process.
    const authorizeAndOpen = () => {
      if (clientEnded || sock.destroyed) { sock.destroy(); return; }
      const key = proxyToken(req.headers['proxy-authorization']);
      let allowed: string[] | undefined;
      try { allowed = handlers.allowedHosts(key); } catch (err) {
        log('ops.key_check_failed', { path: 'connect', error: String((err as Error)?.message ?? err).slice(0, 200) });
        return deny('503 Service Unavailable', `Retry-After: ${TRY_AGAIN_SECONDS}\r\n`);
      }
      if (!allowed) return deny('407 Proxy Authentication Required');
      const m = /^([A-Za-z0-9.-]+):(\d+)$/.exec(req.url ?? '');
      if (!m || m[2] !== '443' || !allowed.includes(m[1]!.toLowerCase())) {
        log('ops.proxy_refused', { target: String(req.url).slice(0, 120) });
        return deny('403 Forbidden');
      }
      const host = m[1]!;
      const who = key;
      if (tunnelsBy.count(who) >= MAX_TUNNELS) {
        log('ops.proxy_busy', { tunnels: tunnelsBy.count(who) });
        return deny('429 Too Many Requests');
      }
      const done = tunnelsBy.enter(who); // its slot, given back once however the tunnel ends
      sock.setTimeout(TUNNEL_IDLE_MS, () => { sock.destroy(); up.destroy(); done(); });
      const ready = () => {
        sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head?.length) up.write(head);
        up.pipe(sock); sock.pipe(up);
      };
      const up = handlers.dial ? handlers.dial(host, 443, ready) : net.connect(443, host, ready);
      up.setTimeout(TUNNEL_IDLE_MS, () => { up.destroy(); sock.destroy(); done(); });
      up.on('error', () => { deny('502 Bad Gateway'); done(); });
      sock.on('close', () => { up.destroy(); done(); });
      up.on('close', () => { sock.destroy(); done(); });
    };

    // Only a management agent's own doorman may use the door — checked before
    // its key is read and anything is dialled (docs/ops-agent-design.md). A
    // signed connection already proved it.
    if (!handlers.peerOk || (sock as SignedSocket).hbSigned === true) {
      try { authorizeAndOpen(); } catch { deny('403 Forbidden'); }
      return;
    }
    const check = () => handlers.peerOk!(peer);
    void (handlers.shutdown ? handlers.shutdown.run(check) : check())
      .then((ok) => {
        if (ok !== true) { log('ops.peer_refused', { peer, path: 'connect' }); return deny('403 Forbidden'); }
        authorizeAndOpen();
      }, (err: unknown) => {
        if (!(err instanceof OpsPeerUnread)) return deny('403 Forbidden');
        log('ops.peer_unread', { peer, path: 'connect' });
        deny('503 Service Unavailable', `Retry-After: ${TRY_AGAIN_SECONDS}\r\n`);
      })
      .catch(() => deny('403 Forbidden'));
  });

  return server;
}

// ---- the door: one listener, built with its handlers (HB-1654) ----------------

/**
 * The management agents' door as a process has it: one listener, built with
 * the handlers it answers with (createOpsListener), opened the first time
 * something needs it: the boot when a management agent exists (index.ts),
 * making one (orchestrator/ops/hatchabotAgent.ts `openDoor`), or building
 * one (orchestrator/provisioning/runtimeSpec.ts). It answers only with the
 * handlers it was built with: there is no door without them. Until HB-1654
 * the handlers were set on this module once the manager routes were
 * registered, and a door opened before that was refused.
 */
export interface OpsListener {
  /** What the door answers with: the handlers it was built with. */
  readonly handlers: OpsHandlers;
  /**
   * Start it (once) where `opsDoorCandidates` says for this machine: the
   * first of its addresses that binds, else this machine's loopback;
   * management agents reach it through their doorman container
   * (src/providers/doorman.ts). Loopback is deliberate: it works on Docker
   * Desktop, where no Docker address can be bound from the host, and it keeps
   * the door off every other container's reach. A later call gets the door
   * the first one opened, wherever that is. An opener hands the machine, not
   * addresses: the door reads them itself, so no opener can decide for the
   * others by asking elsewhere (HB-1716). A gateway that cannot be read
   * rejects (`OpsDoorUnread`), and the door stays closed for the next opener:
   * nothing settles on an address nobody read (HB-1718).
   */
  open(machine: OpsDoorMachine | undefined): Promise<{ host: string; port: number }>;
  /**
   * The boot's open (index.ts, HB-1718): `open`, and while the machine's
   * gateway cannot be read (Docker not answering yet: a start before dockerd,
   * a daemon restarting) the same again, after 1 s, then twice as long each
   * time up to 10 s apart, until the door opens (here or by another opener)
   * or Hatchabot stops. Its waits are the app's (`AppShutdown.sleep`), so a
   * stop ends the one under way and leaves no timer. Logged when it starts
   * waiting, and when the wait ends, by an open or the stop. Resolves with
   * where the door listens and how many waits it took (more than none: Docker
   * may have started a manager that asked for its tools while the door was
   * closed, and the boot restarts them), or undefined once Hatchabot stopped
   * first; rejects when the door could not listen. `waiting` lets boot recovery
   * proceed during the wait. Tests can shorten the backoff.
   */
  openWhenReadable(machine: OpsDoorMachine | undefined, wait?: Pick<BackoffWait, 'firstMs' | 'maxMs' | 'waiting'>): Promise<{ host: string; port: number; waits: number } | undefined>;
  /**
   * Where the door ended up listening ('' until it is open). `127.0.0.1`
   * means no Docker address could be bound — Docker Desktop — and a doorman
   * therefore reaches it through the VM's forwarder, which rewrites the
   * source address. See `loopbackDoorman`.
   */
  boundHost(): string;
  /** Socket address and assigned port, or the port alone after a failed bind. */
  binding(): { port: number; address?: string } | undefined;
  /** When this listener actually bound, including an open by a manager build during boot backoff. */
  openedAt(): string | undefined;
  /** `loopbackDoorman` for this door: where it is bound now. */
  loopbackDoorman(ip: string, env?: NodeJS.ProcessEnv): boolean;
}

/** What a build of a management agent opens: the door, and nothing else of it. */
export type OpsDoor = Pick<OpsListener, 'open'>;

/** The machine whose managers the door is for, as `open` reads it: its runtime (a RuntimeProvider), by its addresses. */
export interface OpsDoorMachine {
  readonly hostAddresses?: { hostGatewayAddress(): Promise<string | undefined> };
}

/** What making or building a manager says when the door will not open. */
export const OPS_DOOR_UNOPENED = 'Hatchabot could not open the management agent’s door on this machine.';

/**
 * The door was not opened because the machine could not say where it is to
 * listen (HB-1718): Docker did not answer the read of its bridge's gateway, or
 * could not be asked. Nothing was settled: the next open reads again. Making
 * or building a manager is refused with the door's message, and the read's
 * own words for a person after it when it has some ("Docker did not answer.
 * Try again once it is running.", or, for a docker client the service cannot
 * run, `clientUnrunWords` in localDockerProvider.ts, HB-1721); the boot
 * waits and opens again (`openWhenReadable`).
 */
export class OpsDoorUnread extends Error {
  readonly userMessage: string;
  constructor(cause: unknown) {
    super(`ops door not opened: where to listen could not be read (${String((cause as Error)?.message ?? cause).slice(0, 300)})`, { cause });
    this.name = 'OpsDoorUnread';
    const said = (cause as { userMessage?: unknown } | undefined)?.userMessage;
    this.userMessage = typeof said === 'string' && said ? `${OPS_DOOR_UNOPENED} ${said}` : OPS_DOOR_UNOPENED;
  }
}

/**
 * Where the door is to listen, as the runtime of the machine its managers run
 * on tells it: the docker bridge's gateway when this machine can bind it
 * (rootful Linux, where a doorman's `host.docker.internal` is that address),
 * else nothing, and the door takes loopback (Docker Desktop and rootless
 * Docker, whose doormen reach this machine's loopback). The one rule, which
 * the door's `open` applies for every opener: the boot (index.ts), making a
 * manager (hatchabotAgent.ts `create`) and building one (runtimeSpec.ts).
 * The door opens once and a later opener gets that door, so an opener that
 * asked elsewhere decided for all of them: making the first manager asked
 * nothing, its door went on loopback, and on rootful Linux its doorman found
 * nobody there until a restart (HB-1716). A read that fails names nothing:
 * it rejects (`OpsDoorUnread`), for every opener. The boot used to take
 * loopback for it, and a Docker that had not answered yet kept a rootful
 * Linux door on loopback for the whole run (HB-1718); Docker Desktop and
 * rootless Docker, where loopback is right, answer "nothing" without failing
 * (the provider's `hostGatewayAddress`).
 */
export async function opsDoorCandidates(machine: OpsDoorMachine | undefined): Promise<Array<string | undefined>> {
  try {
    return [await machine?.hostAddresses?.hostGatewayAddress()];
  } catch (err) {
    throw new OpsDoorUnread(err);
  }
}

/**
 * The door of a build that never builds a management agent: a move, an
 * import, an export, a copy or an adopt, each of which refuses the manager
 * before it builds. Opening it refuses, saying so, so a manager's build
 * that reached one makes nothing of the manager (runtimeSpec.ts opens the
 * door first).
 */
export const NO_OPS_DOOR: OpsDoor = Object.freeze({
  open: () => Promise.reject(Object.assign(new Error('no ops door for this build'), {
    userMessage: 'Hatchabot could not open the management agent’s door for this build. Rebuild it from its page.',
  })),
});

export function createOpsListener(handlers: OpsHandlers): OpsListener {
  let started: Promise<{ host: string; port: number }> | undefined;
  let boundHost = '';
  let binding: ReturnType<OpsListener['binding']>;
  let openedAt: string | undefined;
  const open = async (machine: OpsDoorMachine | undefined): Promise<{ host: string; port: number }> => {
    if (handlers.shutdown?.stopping) throw new Error('Hatchabot is stopping');
    if (started) return started;
    // Each opener's own read, by the one rule (HB-1716), before the door
    // starts, as when each opener read before opening: one whose read fails
    // leaves the door to the next, and never takes another's loopback from
    // it. Where HATCHABOT_OPS_BIND says, there is nothing to read.
    const bind = process.env.HATCHABOT_OPS_BIND;
    const candidates = bind ? [] : await opsDoorCandidates(machine);
    // Another opener's door started during the read: that is the door.
    if (started) return started;
    const listen = async () => {
      const port = opsPort();
      // Where a doorman can reach this machine differs by platform: on Linux it
      // is the docker bridge's gateway (an address on the host); on Docker
      // Desktop no Docker address can be bound here, and `host.docker.internal`
      // reaches the host's loopback instead. Take the first that binds.
      const wanted = bind ? [bind] : [...candidates.filter((x): x is string => !!x), '127.0.0.1'];
      const server = createOpsServer(handlers);
      // The listener reads the doorman's preamble first, then hands the
      // connection to the HTTP server (signed or not).
      const raw = withDoormanPreamble(server, (key) => handlers.doormanKeyOk?.(key) ?? false);
      const sockets = new Set<net.Socket>();
      raw.on('connection', (socket) => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
      let host = '';
      let last: Error | undefined;
      for (const candidate of wanted) {
        try {
          await new Promise<void>((resolve, reject) => {
            const onError = (err: NodeJS.ErrnoException) => reject(opsListenError(err, candidate, port));
            raw.once('error', onError);
            raw.listen(port, candidate, () => { raw.off('error', onError); resolve(); });
          });
          host = candidate;
          break;
        } catch (err) {
          last = err as Error;
        }
      }
      if (!host) {
        binding = { port };
        throw last ?? new Error('ops server could not bind');
      }
      const close = async () => {
        const closed = new Promise<void>((resolve) => raw.close(() => resolve()));
        for (const socket of sockets) socket.destroy();
        await closed;
        started = undefined;
        boundHost = '';
        binding = undefined;
        openedAt = undefined;
      };
      if (handlers.shutdown?.stopping) {
        await close();
        throw new Error('Hatchabot is stopping');
      }
      handlers.shutdown?.onStop('ops listener', close);
      boundHost = host;
      openedAt = new Date().toISOString();
      // With port 0 the kernel picked one: report what it actually bound.
      const bound = raw.address();
      binding = bound && typeof bound === 'object' ? { port: bound.port, address: bound.address } : { port };
      raw.unref(); server.unref();
      return { host, port: binding.port };
    };
    const owner = handlers.shutdown;
    started = (owner ? owner.run(listen) : listen()).catch((err) => { started = undefined; throw err; });
    return started;
  };
  // The backoff and the end at a stop are the shared wait's (HB-1725).
  const openWhenReadable = async (machine: OpsDoorMachine | undefined, wait: Pick<BackoffWait, 'firstMs' | 'maxMs' | 'waiting'> = {}) => {
    const owner = handlers.shutdown;
    const log = handlers.log ?? (() => {});
    let at: { host: string; port: number } | undefined;
    let unread: OpsDoorUnread | undefined;
    const { waits } = await waitWithBackoff(owner, async () => {
      try {
        at = await open(machine);
        return true;
      } catch (err) {
        if (owner?.stopping) return false;
        // Only a gateway that could not be read is waited out: a door that
        // could not listen says so to the boot, as before.
        if (!(err instanceof OpsDoorUnread)) throw err;
        unread = err;
        return false;
      }
    }, { ...wait, waiting: () => { log('ops.door_waiting', { error: unread?.message }); wait.waiting?.(); } });
    if (at) {
      if (waits) log('ops.door_wait_ended', { opened: true, host: at.host, waits });
      return { ...at, waits };
    }
    if (waits) log('ops.door_wait_ended', { opened: false, waits });
    return undefined;
  };
  return Object.freeze({
    handlers,
    open,
    openWhenReadable,
    boundHost: () => boundHost,
    binding: () => binding,
    openedAt: () => openedAt,
    loopbackDoorman: (ip: string, env?: NodeJS.ProcessEnv) => loopbackDoorman(ip, boundHost, env),
  });
}

/**
 * On Docker Desktop a container's connection to `host.docker.internal` arrives
 * at a loopback listener from the forwarder, never from the container's own
 * address — so "is this peer one of my doormen?" can never be true there, and
 * the management agent is refused both its tools and its AI (a Mac, 2026-09-21).
 *
 * When the door is on loopback, a loopback peer is therefore accepted: nothing
 * outside this machine can reach it at all, and both paths still demand the
 * per-agent key that is the actual authorisation. On Linux the door binds a
 * Docker address, this returns false, and the doorman check is unchanged.
 * `bound` is where the door is listening (its listener's `boundHost`).
 */
export const loopbackDoorman = (ip: string, bound: string, env = process.env): boolean =>
  // Under a rootless daemon every container is a loopback peer: there the
  // doorman's preamble is the proof, and a bare loopback peer is nobody.
  env.HATCHABOT_CONTAINERS_ON_LOOPBACK !== '1' &&
  // Only Docker Desktop: a door that fell back to 127.0.0.1 on Linux would
  // otherwise let every local process past the peer check (HB-0019). A
  // doorman's preamble still gets it in there.
  dockerDesktop(env) &&
  bound === '127.0.0.1' && (normalizeIp(ip) === '127.0.0.1' || ip === '::1');

/**
 * Docker in a VM on this machine (Docker Desktop: macOS, Windows, or its Linux
 * edition), whose containers reach this machine's loopback through the VM's
 * forwarder — their connections arrive from 127.0.0.1. HATCHABOT_DOCKER_DESKTOP
 * says so (index.ts sets it when the daemon reports Docker Desktop). Unset,
 * macOS and Windows count as Desktop: Docker runs in a VM there anyway, and a
 * probe asked before Docker Desktop has started would have said no.
 */
export function dockerDesktop(env = process.env): boolean {
  const forced = env.HATCHABOT_DOCKER_DESKTOP;
  if (forced === '1' || forced === 'true') return true;
  if (forced === '0' || forced === 'false') return false;
  return process.platform === 'darwin' || process.platform === 'win32';
}

export const opsPort = (env: NodeJS.ProcessEnv = process.env): number => {
  const set = env.HATCHABOT_OPS_PORT;
  // 0 means "any free port" — what the tests use, so a running Hatchabot on
  // the same machine never collides with them.
  return set !== undefined && set !== '' && Number.isFinite(Number(set)) ? Number(set) : 8091;
};

/**
 * Why the door could not open, in words the owner can act on. The address is
 * the jail network's gateway: on Linux that is a real address on this machine,
 * but on Docker Desktop (macOS, Windows) it lives inside Docker's VM and
 * cannot be bound here — which is why the management agent needs Linux Docker.
 */
export function opsListenError(err: NodeJS.ErrnoException, host: string, port: number): Error & { userMessage: string } {
  const why = err?.code === 'EADDRNOTAVAIL'
    ? `Hatchabot could not listen on ${host}:${port}, the management agent's private network address. On Docker Desktop (macOS or Windows) that address lives inside Docker's own virtual machine, so the management agent can only run where Docker runs natively (Linux). Your other agents are unaffected.`
    : err?.code === 'EADDRINUSE'
      ? `Something else is already using ${host}:${port}, which the management agent needs. Stop it, or set HATCHABOT_OPS_PORT to a free port and try again.`
      : `Hatchabot could not open the management agent's door on ${host}:${port} (${err?.code ?? 'unknown error'}).`;
  return Object.assign(new Error(`ops listen failed on ${host}:${port}: ${err?.code ?? err?.message}`), { userMessage: why });
}

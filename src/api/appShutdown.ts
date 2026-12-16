import { isInjection } from 'light-my-request';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { IncomingMessage, Server } from 'node:http';
import type { Socket } from 'node:net';
import { addAbortSignal, type Duplex } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest, onSendHookHandler } from 'fastify';
import type { Store } from '../store/store.js';
import { cliTokenFromHeader } from './principal.js';
import { isPublic } from './trust.js';
import { LOCAL_OWNER } from '../domain/localOwner.js';
import { AppShutdown } from '../util/appShutdown.js';

const installed = Symbol('request shutdown');
type HttpApp = FastifyInstance & { [installed]?: { shutdown: AppShutdown; failed?: boolean; closing?: boolean; store?: Store; release?: () => void } };

function installRequestShutdown(app: HttpApp, deadlineMs?: number, supplied?: AppShutdown): AppShutdown {
  const previous = app[installed];
  if (previous) {
    // A standalone mount can supply its shutdown owner after registering sign-in.
    if (supplied && previous.shutdown !== supplied) {
      previous.shutdown = supplied;
      if (previous.release) supplied.last('serving lock', previous.release);
    }
    return previous.shutdown;
  }
  const shutdown = supplied ?? new AppShutdown((service, err) =>
    app.log.error({ service, err: String((err as Error)?.message ?? err) }, 'shutdown: a service did not stop'), deadlineMs);
  // The socket and the hooks can finish in either order. Body parsing can wait
  // on a disconnected client, so only application hooks keep a closed request.
  const admissions = new WeakMap<FastifyRequest, {
    hooks(running: boolean): void;
    disconnected(): boolean;
    leaveParsing(): void;
    parsing?: boolean;
    nested: boolean;
    sent?: () => void;
    enter<T>(start: () => T): T;
  }>();
  const hasResponseTail = Symbol('shutdown onSend');
  const enterRequest = (req: FastifyRequest, reply: FastifyReply, next: (err?: Error) => void) => {
    // After a failed mount, refuse its partial routes while the host can still serve its own.
    if (app[installed]?.failed) {
      if (hasResponseTail in (req.routeOptions.config ?? {})) reply.code(503).send({ error: 'Sign-in setup failed' });
      else next();
      return;
    }
    const shutdown = app[installed]!.shutdown;
    if (shutdown.stopping) { reply.code(503).send({ error: 'Hatchabot is stopping' }); return; }
    // The response may stream after the handler returns. Conversely, a client
    // may hang up before the handler returns: count the handler separately.
    const nested = isInjection(req.raw) && !!shutdown.adoption?.activeReader;
    const start = () => new Promise<void>((done) => {
      // Includes streams, sign-in-only mounts and in-process responses.
      addAbortSignal(shutdown.deadlineSignal, reply.raw);
      let closed = false, checking = true;
      const settle = () => { if (closed && !checking) done(); };
      const end = () => { closed = true; settle(); };
      admissions.set(req, {
        nested,
        leaveParsing: () => {
          reply.raw.removeListener('close', end);
          reply.raw.removeListener('finish', done);
          done();
        },
        hooks: (running) => { checking = running; settle(); },
        disconnected: () => closed,
        enter: AsyncLocalStorage.bind(<T>(start: () => T) => shutdown.during(start)),
      });
      reply.raw.once('close', end);
      reply.raw.once('finish', done);
      next();
    });
    // Only Fastify's in-process inject can inherit an active caller's admission.
    const barrier = shutdown.adoption;
    if (!nested && barrier?.busy && !isPublic(req)) {
      const token = cliTokenFromHeader(req.headers.authorization);
      const accounts = app[installed]?.store?.accounts;
      if (token && accounts?.hasPersonalCliToken(LOCAL_OWNER, token)) {
        // Queue only a verified shared-owner bearer. Recheck inside fresh
        // admission, including on a mount still running in password mode.
        void barrier.service(async () => {
          if (reply.raw.destroyed) return;
          if (shutdown.stopping) { reply.code(503).send({ error: 'Hatchabot is stopping' }); return; }
          if (!accounts.hasPersonalCliToken(LOCAL_OWNER, token)) {
            reply.code(401).send({ error: 'auth required' });
            return;
          }
          await shutdown.during(start);
        }).catch(next);
        return;
      }
    }
    void shutdown.request(start, nested).catch(next);
  };
  app.addHook('onRequest', enterRequest);
  app.addHook('preParsing', (req, reply, payload, next) => {
    const admission = admissions.get(req);
    admission?.hooks(false);
    if (admission?.disconnected()) { reply.hijack(); return; }
    // The body parsers only read bytes. An unauthenticated upload can pause
    // indefinitely. Drop its reader here and check its generation after parsing.
    if (admission && !admission.nested && !req.principal && (req.headers['content-length'] || req.headers['transfer-encoding'])) {
      admission.parsing = true;
      admission.leaveParsing();
    }
    next(null, payload);
  });
  app.addHook('preValidation', (req, reply, next) => {
    const admission = admissions.get(req);
    if (admission?.disconnected()) { reply.hijack(); return; }
    if (admission?.parsing) {
      admissions.delete(req);
      if (reply.raw.destroyed) { reply.hijack(); return; }
      try { admission.enter(() => enterRequest(req, reply, next)); }
      catch (err) { next(err as Error); }
      return;
    }
    admission?.hooks(true);
    next();
  });
  const beginResponse: onSendHookHandler = (req, _reply, payload, next) => {
    const admission = admissions.get(req);
    const config = req.routeOptions.config;
    // Only routes with the matching final onSend hook take a second lease.
    // An earlier route's response is covered by the original socket admission.
    if (!admission || admission.parsing || !config || !(hasResponseTail in config)) { admission?.hooks(false); next(null, payload); return; }
    if (admission.sent) { next(null, payload); return; }
    // Serialization and sending form one chain. Either can be the first hook.
    void admission.enter(() => new Promise<void>((done) => {
      admission.sent = () => { admission.sent = undefined; done(); };
      admission.hooks(false);
      next(null, payload);
    })).catch(next);
  };
  app.addHook('preSerialization', beginResponse);
  app.addHook('onSend', beginResponse);
  app.addHook('onError', async (req) => { admissions.get(req)?.sent?.(); });
  app.addHook('onRoute', (route) => {
    if (app[installed]?.failed) return;
    route.config = Object.assign({}, route.config, { [hasResponseTail]: true });
    const existing = route.onSend;
    route.onSend = [
      ...(Array.isArray(existing) ? existing : existing ? [existing] : []),
      async (req, _reply, payload) => { admissions.get(req)?.sent?.(); return payload; },
    ];
    const handle = route.handler;
    route.handler = function (req, reply) {
      // Preserve callback-style handlers that return undefined and send later.
      const admission = admissions.get(req);
      if (!admission) return app[installed]!.shutdown.during(() => handle.call(this, req, reply));
      return admission.enter(() => {
        // Fastify attaches its send/error continuation to this same promise.
        // Keep admission through that handoff, even when the client hung up.
        const handoff = () => queueMicrotask(() => admission.hooks(false));
        try {
          const result = handle.call(this, req, reply);
          if (result instanceof Promise) void result.then(handoff, handoff);
          else handoff();
          return result;
        } catch (err) { handoff(); throw err; }
      });
    };
  });
  app[installed] = { shutdown };
  return shutdown;
}

export function registerAdoptionAdmission(app: HttpApp, store?: Store): void {
  if (!store) return;
  const owner = installRequestShutdown(app);
  const mount = app[installed]!;
  if (mount.store === store) return;
  if (mount.store) throw new Error('Sign-in and routes must serve the same Store.');
  // A standalone sign-in plugin may be the only mount. Closing Fastify must
  // also drain any acknowledged work before releasing its file lock.
  app.addHook('preClose', async () => {
    if (!mount.store) return;
    mount.closing = true;
    if (!mount.shutdown.stopping) await mount.shutdown.stop();
  });
  const unlock = store.holdServingLock();
  const detach = store.adoption.serveWork(start => mount.shutdown.servingWork(start));
  mount.release = () => {
    detach();
    unlock();
  };
  mount.store = store;
  owner.adoption = store.adoption;
  const release = () => { if (mount.shutdown === owner) mount.release?.(); };
  owner.last('serving lock', release);
}

/** Registration may fail after some routes were added to a host that stays live. */
export async function withSignInAdmission<T>(app: HttpApp, store: Store | undefined, register: () => Promise<T>): Promise<T> {
  registerAdoptionAdmission(app, store);
  try { return await register(); }
  catch (err) {
    const mount = app[installed];
    if (mount) {
      mount.failed = true;
      mount.release?.();
    }
    throw err;
  }
}

function ownHttp(app: HttpApp, shutdown: AppShutdown): void {
  shutdown.onStop('http', () => app[installed]?.closing ? undefined : app.close());
  shutdown.onDispose('http sockets', () => app.server.closeAllConnections());
}

/** Install before sign-in so a late request cannot start work on any listener. */
export function installAppShutdown(app: FastifyInstance, deadlineMs?: number): AppShutdown {
  const shutdown = installRequestShutdown(app, deadlineMs);
  ownHttp(app, shutdown);
  return shutdown;
}

/** start() drains its shared owner after the startup job unwinds. A caller
 * registering routes on its own has no handle to stop if registration fails. */
export async function withRouteShutdown<T>(app: HttpApp, supplied: AppShutdown | undefined, store: Store,
  register: (shutdown: AppShutdown) => Promise<T>): Promise<T> {
  const shutdown = installRequestShutdown(app, undefined, supplied);
  registerAdoptionAdmission(app, store);
  shutdown.adoption = store.adoption;
  if (supplied) return register(shutdown);
  try {
    const handle = await register(shutdown);
    // Closing the host from a plugin that is still registering waits on that plugin.
    ownHttp(app, shutdown);
    return handle;
  } catch (err) {
    app[installed]!.failed = true;
    await shutdown.stop();
    throw err;
  }
}

/** An upgraded socket bypasses Fastify. Its SSH forward belongs to it through close. */
export function onConsoleUpgrade(app: FastifyInstance, shutdown: AppShutdown,
  handle: (req: IncomingMessage, socket: Duplex, head: Buffer) => Promise<unknown>): void {
  const upgrading = new Set<Duplex>();
  shutdown.onDispose('console sockets', () => { for (const socket of upgrading) socket.destroy(); });
  const upgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    if (shutdown.stopping) { socket.destroy(); return; }
    upgrading.add(socket);
    void shutdown.request(async () => {
      const closed = new Promise<void>((resolve) => {
        socket.once('close', () => { upgrading.delete(socket); resolve(); });
      });
      await handle(req, socket, head);
      await closed;
    }).catch((err) => { upgrading.delete(socket); socket.destroy(); app.log.error({ err }, 'console.upgrade_failed'); });
  };
  app.server.on('upgrade', upgrade);
  shutdown.onDispose('console upgrade listener', () => { app.server.off('upgrade', upgrade); });
}

/** Turning a listener off revokes its connections immediately. During app
 * shutdown the server stops accepting, then the deadline ends remaining I/O. */
export function closeHttpListener(server: Server, sockets: Set<Socket>, shutdown?: AppShutdown): Promise<void> {
  const closed = new Promise<void>((resolve) => { server.close(() => resolve()); });
  const destroy = () => { for (const socket of sockets) socket.destroy(); };
  if (shutdown?.stopping) shutdown.onDispose('listener sockets', destroy);
  else destroy();
  return closed;
}

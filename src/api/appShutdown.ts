import { AsyncLocalStorage } from 'node:async_hooks';
import type { IncomingMessage, Server } from 'node:http';
import type { Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import type { FastifyInstance, FastifyRequest, onSendHookHandler } from 'fastify';
import { AppShutdown } from '../util/appShutdown.js';

function installRequestShutdown(app: FastifyInstance, deadlineMs?: number, registrationFailed?: () => boolean): AppShutdown {
  const shutdown = new AppShutdown((service, err) =>
    app.log.error({ service, err: String((err as Error)?.message ?? err) }, 'shutdown: a service did not stop'), deadlineMs);
  // The socket and the hooks can finish in either order. Body parsing can wait
  // on a disconnected client, so only application hooks keep a closed request.
  const admissions = new WeakMap<FastifyRequest, {
    hooks(running: boolean): void;
    disconnected(): boolean;
    sent?: () => void;
    enter<T>(start: () => T): T;
  }>();
  const hasResponseTail = Symbol('shutdown onSend');
  app.addHook('onRequest', (req, reply, next) => {
    // After a failed mount, refuse its partial routes while the host can still serve its own.
    if (registrationFailed?.() && !(hasResponseTail in (req.routeOptions.config ?? {}))) { next(); return; }
    if (shutdown.stopping) { reply.code(503).send({ error: 'Hatchabot is stopping' }); return; }
    // The response may stream after the handler returns. Conversely, a client
    // may hang up before the handler returns: count the handler separately.
    void shutdown.run(() => new Promise<void>((done) => {
      let closed = false, checking = true;
      const settle = () => { if (closed && !checking) done(); };
      const end = () => { closed = true; settle(); };
      admissions.set(req, {
        hooks: (running) => { checking = running; settle(); },
        disconnected: () => closed,
        enter: AsyncLocalStorage.bind(<T>(start: () => T) => shutdown.during(start)),
      });
      reply.raw.once('close', end);
      reply.raw.once('finish', done);
      next();
    })).catch(next);
  });
  app.addHook('preParsing', (req, reply, payload, next) => {
    const admission = admissions.get(req);
    admission?.hooks(false);
    if (admission?.disconnected()) { reply.hijack(); return; }
    next(null, payload);
  });
  app.addHook('preValidation', (req, reply, next) => {
    const admission = admissions.get(req);
    if (admission?.disconnected()) { reply.hijack(); return; }
    admission?.hooks(true);
    next();
  });
  const beginResponse: onSendHookHandler = (req, _reply, payload, next) => {
    const admission = admissions.get(req);
    const config = req.routeOptions.config;
    // Only routes with the matching final onSend hook take a second lease.
    // An earlier route's response is covered by the original socket admission.
    if (!admission || !config || !(hasResponseTail in config)) { admission?.hooks(false); next(null, payload); return; }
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
    if (registrationFailed?.()) return;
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
      if (!admission) return shutdown.during(() => handle.call(this, req, reply));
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
  return shutdown;
}

function ownHttp(app: FastifyInstance, shutdown: AppShutdown): void {
  shutdown.onStop('http', () => app.close());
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
export async function withRouteShutdown<T>(app: FastifyInstance, supplied: AppShutdown | undefined,
  register: (shutdown: AppShutdown) => Promise<T>): Promise<T> {
  if (supplied) return register(supplied);
  let failed = false;
  const shutdown = installRequestShutdown(app, undefined, () => failed);
  try {
    const handle = await register(shutdown);
    // Closing the host from a plugin that is still registering waits on that plugin.
    ownHttp(app, shutdown);
    return handle;
  } catch (err) {
    failed = true;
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
    void shutdown.run(async () => {
      const closed = new Promise<void>((resolve) => {
        socket.once('close', () => { upgrading.delete(socket); resolve(); });
      });
      await handle(req, socket, head);
      await closed;
    }).catch((err) => { socket.destroy(); app.log.error({ err }, 'console.upgrade_failed'); });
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

import { channel } from 'node:diagnostics_channel';
import type { IncomingMessage, RequestListener, Server } from 'node:http';
import type { Socket } from 'node:net';
import { FUNNEL_COMMAND_TIMEOUT_MS } from '../ops/tailnet.js';

/** Fastify's localhost servers share HTTP dispatch and forward upgrades to the primary.
 * Remember the TCP accept, including when TLS or the first request arrives after rollback. */
export function holdForPublicRecovery(primary: Server): (noNote?: boolean) => void {
  const shared = primary.listeners('request');
  const connections = channel('net.server.socket'), requests = channel('http.server.request.start');
  const accepted = new Map<string, Socket>();
  const restore: Array<() => void> = [];
  let holding = true, settle!: (admit: boolean) => void;
  const decision = new Promise<boolean>(resolve => { settle = resolve; });
  const timeout = setTimeout(() => settle(false), FUNNEL_COMMAND_TIMEOUT_MS).unref();
  // A TLSSocket and its underlying TCP socket report the same endpoints.
  const peer = (s: Socket) => JSON.stringify([s.localAddress, s.localPort, s.remoteAddress, s.remotePort]);
  function restoreIfDrained() {
    if (holding || accepted.size) return;
    requests.unsubscribe(onRequestStart);
    for (const undo of restore.splice(0)) undo();
  }
  function onAccept(event: unknown) {
    const { socket } = event as { socket: Socket };
    const address = primary.address();
    if (!address || typeof address === 'string' || socket.localPort !== address.port) return;
    const key = peer(socket);
    accepted.set(key, socket);
    socket.once('close', () => {
      if (accepted.get(key) === socket) accepted.delete(key);
      restoreIfDrained();
    });
  }
  function dispatch(socket: Socket, serve: () => void, refuse: () => void) {
    if (!holding && !accepted.has(peer(socket))) { serve(); return; }
    void decision.then(admit => {
      if (!socket.destroyed) (admit ? serve : refuse)();
    }).catch(() => socket.destroy());
  }
  function holdHttp(binding: Server) {
    const handlers = binding.rawListeners('request') as RequestListener[];
    const guarded: RequestListener = (req, res) => dispatch(req.socket,
      () => { for (const fn of handlers) fn.call(binding, req, res); },
      () => { res.writeHead(503, { connection: 'close', 'retry-after': '1' }).end('starting'); });
    for (const fn of handlers) binding.off('request', fn);
    binding.on('request', guarded);
    restore.push(() => {
      binding.off('request', guarded);
      for (const fn of handlers) binding.on('request', fn);
    });
  }
  function onRequestStart(event: unknown) {
    // Node announces the parsed request before emitting the server's request event.
    const { server } = event as { server: Server };
    if (server !== primary && server.listeners('request').some(fn => shared.includes(fn))) holdHttp(server);
  }

  holdHttp(primary);
  type Upgrade = (req: IncomingMessage, socket: Socket, head: Buffer) => void;
  const upgrades = primary.rawListeners('upgrade') as Upgrade[];
  const guarded: Upgrade = (req, socket, head) => {
    // Node has handed off the upgrade. Own socket errors until the next handler takes over.
    const onError = () => socket.destroy();
    socket.on('error', onError);
    dispatch(socket, () => {
      socket.off('error', onError);
      if (!upgrades.length) socket.destroy();
      for (const fn of upgrades) fn.call(primary, req, socket, head);
    }, () => { socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nRetry-After: 1\r\nContent-Length: 8\r\n\r\nstarting'); });
  };
  for (const fn of upgrades) primary.off('upgrade', fn);
  primary.on('upgrade', guarded);
  restore.push(() => {
    primary.off('upgrade', guarded);
    for (const fn of upgrades) primary.on('upgrade', fn);
  });
  connections.subscribe(onAccept);
  requests.subscribe(onRequestStart);
  return (noNote = false) => {
    if (!holding) return;
    holding = false;
    connections.unsubscribe(onAccept);
    if (noNote) accepted.clear();
    clearTimeout(timeout);
    settle(noNote);
    restoreIfDrained();
  };
}

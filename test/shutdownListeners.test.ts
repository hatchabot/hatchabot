import Fastify, { type FastifyInstance } from 'fastify';
import { connect, type Socket } from 'node:net';
import { expect, it, vi } from 'vitest';
import { AppShutdown } from '../src/util/appShutdown.js';
import { installAppShutdown } from '../src/api/appShutdown.js';
import { openProxyListener } from '../src/api/proxyListener.js';
import { publicApp } from './helpers/publicApp.js';
import { gate } from './support/patchWorld.js';

it.each(['proxy', 'public'])('%s finishes an accepted response and drops the remaining socket at the deadline', async (listener) => {
  const save = gate(), slow = gate();
  let socket!: Socket;
  function pauseResponses(app: FastifyInstance) {
    app.addHook('onSend', async (req, _reply, payload) => {
      if (req.url.endsWith('?save')) { save.reach(); await save.held; }
      if (req.url.endsWith('?slow')) { socket = req.socket; slow.reach(); await slow.held; }
      return payload;
    });
  }
  let owner: AppShutdown;
  let port: number;
  let read: (query: string) => Promise<number>;
  let close: () => Promise<void>;
  if (listener === 'public') {
    owner = new AppShutdown(vi.fn(), 100);
    const h = await owner.run(() => publicApp({ port: 0, extra: pauseResponses }));
    await h.addAccount('owner', { owner: true });
    await h.sessions.publicAccess.evaluate();
    read = async (query) => (await h.pub('/v1/config?' + query)).status;
    port = h.port;
    close = h.close;
  } else {
    const app = Fastify();
    owner = installAppShutdown(app, 100);
    pauseResponses(app);
    app.get('/v1/config', async () => 'saved');
    await app.ready();
    const proxy = await owner.run(() => openProxyListener(app, 0, {}, { peerUser: async () => 0 }));
    expect(proxy.listening).toBe(true);
    port = proxy.port;
    read = async (query) => {
      const res = await fetch('http://127.0.0.1:' + proxy.port + '/v1/config?' + query);
      await res.text();
      return res.status;
    };
    close = async () => { await proxy.close(); await app.close(); };
  }
  try {
    const saved = read('save').catch(() => 0), stuck = read('slow').catch(() => 0);
    await Promise.all([save.reached, slow.reached]);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const stop = owner.stop();
    const fresh = new Promise<void>((resolve, reject) => {
      const socket = connect(port, '127.0.0.1');
      socket.once('connect', () => { socket.destroy(); resolve(); });
      socket.once('error', reject);
    });
    await expect(fresh).rejects.toMatchObject({ code: 'ECONNREFUSED' });
    save.open();
    expect(await saved).toBe(200);
    await vi.advanceTimersByTimeAsync(99);
    expect(socket.destroyed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await stop;
    expect(socket.destroyed).toBe(true);
    expect(await stuck).toBe(0);
  } finally { save.open(); slow.open(); vi.useRealTimers(); await close(); }
});

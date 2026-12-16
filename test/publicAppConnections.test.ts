import { expect, it, vi } from 'vitest';
import { publicApp } from './helpers/publicApp.js';
import { viaServe } from './helpers/viaServe.js';
import * as ports from './helpers/ports.js';
import * as proxy from '../src/api/proxyListener.js';

it.each([
  ['public', 'GET', false], ['public', 'POST', false], ['public', 'POST', true],
  ['serve', 'GET', false], ['serve', 'POST', false], ['serve', 'POST', true],
] as const)('a %s %s (explicit Connection: %s) after a same-port restart reaches the new app (HB-1826)', async (entry, method, explicit) => {
  const port = 12345;
  const path = method === 'GET' ? '/v1/config' : '/v1/login';
  const payload = method === 'POST' ? { username: 'guest', password: 'made-up' } : undefined;
  const headers = explicit ? { Connection: 'close' } : undefined;
  vi.spyOn(ports, 'freePort').mockResolvedValue(port);
  vi.spyOn(proxy, 'openProxyListener').mockResolvedValue({ listening: true, port, close: async () => {} });
  // Model the interval before the pool notices the old server's FIN.
  // A reusable socket stays associated with the listener that answered on it.
  let generation = 0;
  const pooled = new Map<string, number>();
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    const { origin, pathname } = new URL(String(url));
    expect(origin).toBe(`http://127.0.0.1:${port}`);
    expect(pathname).toBe(path);
    expect(init?.method).toBe(method);
    expect(init?.body).toBe(JSON.stringify(payload));
    const connection = new Headers(init?.headers).get('connection');
    if (connection && connection !== 'close' && connection !== 'keep-alive') throw new Error('invalid connection header');
    const socket = pooled.get(origin) ?? generation;
    if (socket !== generation) throw new Error('other side closed');
    if (connection !== 'close') pooled.set(origin, socket);
    return Response.json(generation);
  });
  try {
    for (generation = 1; generation <= 2; generation++) {
      // Build, call and close each app without opening a port.
      const app = await publicApp({ off: true, port: 0 });
      try {
        app.port = port;
        const answer = entry === 'public' ? (await app.pub(path, { body: payload, headers })).json
          : (await (await viaServe(app.app)).inject({ url: path, method, payload, headers })).json();
        expect(answer).toBe(generation);
      } finally { await app.close(); }
    }
  } finally { vi.restoreAllMocks(); }
});

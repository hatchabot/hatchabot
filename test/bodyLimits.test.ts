import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it, onTestFinished } from 'vitest';
import type { RouteOptions } from 'fastify';
import { testWorld } from './helpers/testWorld.js';

/**
 * A body is read only as far as its route can use it (HB-1688). The parsers for
 * a file's bytes took up to the Files cap (512 MB) on every route, so a route
 * that takes no file held that much in memory before its handler refused it,
 * the routes open before sign-in among them. Now the routes that take a file
 * say so, and every other route reads Fastify's megabyte.
 */
const OWNER = 'user-owner';
const AS = { 'x-hatchabot-owner': OWNER };
const MB = 1024 * 1024;

async function world() {
  const { db, store, provider, f, register } = testWorld();
  store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
  store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' });
  store.insertAgent({
    id: 'a1', ownerId: OWNER, name: 'Kitchen', slug: 'kitchen', state: 'PROVISIONING',
    aiProfileId: 'p1', hostId: 'h1', persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now',
  });
  store.insertMembership({ id: 'm-owner', agentId: 'a1', userId: OWNER, role: 'owner', status: 'active' });
  const { runtimeRef } = await provider.provision({
    agentId: 'a1', slug: 'kitchen',
    workspace: { files: {}, configPatch: { agentId: 'kitchen', authMode: 'api-key' } }, env: {},
  } as any);
  store.setAgentRuntimeRef('a1', runtimeRef);
  store.setAgentState('a1', 'RUNNING');
  const routes: RouteOptions[] = [];
  f.addHook('onRoute', (r) => { routes.push(r); });
  await register();
  await f.ready(); // the copy upload routes mount in their own parser scope, loaded at ready
  onTestFinished(() => f.close());
  return { db, f, routes };
}

describe('a body is read only as far as its route can use it (HB-1688)', () => {
  it('a route that takes no file refuses two megabytes of bytes with 413, whatever their type, before its handler', async () => {
    const { f } = await world();
    const big = Buffer.alloc(2 * MB, 0x41);
    for (const [method, url] of [['POST', '/v1/join'], ['POST', '/v1/hosts'], ['POST', '/v1/ai-profiles'], ['PATCH', '/v1/agents/a1']] as const) {
      for (const type of ['application/octet-stream', 'application/vnd.hatchabot.import', 'multipart/form-data; boundary=x', 'application/x-made-up']) {
        const res = await f.inject({ method, url, headers: { ...AS, 'content-type': type }, payload: big });
        expect([res.statusCode, `${method} ${url} as ${type}`]).toEqual([413, `${method} ${url} as ${type}`]);
      }
    }
    // Under the megabyte such a body is read and answered as it always was: by its route.
    const small = await f.inject({ method: 'POST', url: '/v1/hosts', headers: { ...AS, 'content-type': 'application/x-made-up' }, payload: Buffer.alloc(300 * 1024, 0x41) });
    expect(small.statusCode).toBe(415);
    const bytes = await f.inject({ method: 'POST', url: '/v1/hosts', headers: { ...AS, 'content-type': 'application/octet-stream' }, payload: Buffer.alloc(300 * 1024, 0x41) });
    expect(bytes.statusCode).toBe(400);
  }, 60_000);

  it('the routes that take a file still read one: an upload, an import, a restore and the console', async () => {
    const { db, f } = await world();
    const big = Buffer.alloc(2 * MB, 0x41);
    const sent = async (method: 'PUT' | 'POST', url: string, type = 'application/octet-stream') => {
      const res = await f.inject({ method, url, headers: { ...AS, 'content-type': type }, payload: big });
      return [res.statusCode, res.json()];
    };
    // Each answer is its handler's own, with the whole body in its hands.
    expect(await sent('PUT', '/v1/agents/a1/fs/file?path=out&name=big.bin')).toEqual([200, { ok: true, path: 'out', name: 'big.bin', size: 2 * MB }]);
    const notAnExport = [400, { error: "That file isn't a Hatchabot export (or is too large)." }];
    expect(await sent('POST', '/v1/agents/import')).toEqual(notAnExport);
    expect(await sent('POST', '/v1/agents/restore')).toEqual(notAnExport);
    expect(await sent('POST', '/v1/agents/import', 'application/vnd.hatchabot.import')).toEqual([400, { error: 'Malformed setup values.' }]);
    const bodies: Buffer[] = [];
    const gateway = createServer((req, res) => {
      if (req.method !== 'POST' || req.url !== '/api/upload') {
        res.writeHead(404).end();
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        bodies.push(Buffer.concat(chunks));
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ upload: bodies.length }));
      });
    });
    gateway.listen(0, '127.0.0.1');
    await once(gateway, 'listening');
    onTestFinished(() => gateway[Symbol.asyncDispose]());
    const { port } = gateway.address() as AddressInfo;
    db.prepare('UPDATE agents SET gateway_port = ?, gateway_token = ? WHERE id = ?').run(port, 'test-gateway', 'a1');
    expect(await sent('POST', '/v1/agents/a1/console-ui/api/upload', 'multipart/form-data; boundary=x')).toEqual([200, { upload: 1 }]);
    expect(await sent('POST', '/v1/agents/a1/console-ui/api/upload')).toEqual([200, { upload: 2 }]);
    expect(bodies).toHaveLength(2);
    for (const body of bodies) expect(body.equals(big)).toBe(true);
  }, 60_000);

  it('only those routes read more than the megabyte: a new one is named here', async () => {
    const { f, routes } = await world();
    const more = routes.filter((r) => r.bodyLimit !== undefined).map((r) => `${[r.method].flat().length > 1 ? 'ALL' : r.method} ${r.url}`);
    expect([...new Set(more)].sort()).toEqual([
      'ALL /v1/agents/:id/console-ui',
      'ALL /v1/agents/:id/console-ui/*',
      'POST /v1/agents/import',
      'POST /v1/agents/restore',
      'PUT /v1/agents/:id/fs/file',
    ]);
    const limits = new Set(routes.filter((r) => r.bodyLimit !== undefined).map((r) => r.bodyLimit));
    // The legacy copy and setup line have a buffer ceiling. The file-backed parser
    // enforces the wire limit itself, as bytes arrive.
    expect(limits).toEqual(new Set([272 * MB + MB / 2, 512 * MB]));
    // …and the server's own is Fastify's, which no parser raises.
    expect(f.initialConfig.bodyLimit).toBe(MB);
  });
});

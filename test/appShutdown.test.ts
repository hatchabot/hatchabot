import { createServer } from 'node:http';
import { DockerClient } from '../src/providers/dockerClient.js';
import { serviceEnvironment } from '../src/config/liveSettings.js';
import { Socket } from 'node:net';
import { registerBootSchedules } from '../src/api/bootSchedules.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { registerDatabaseShutdown } from '../src/api/databaseShutdown.js';
import { registerInstallSignIn } from '../src/api/routes.js';
import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { AppShutdown, waitAtMost } from '../src/util/appShutdown.js';
import { createHostProviders } from '../src/orchestrator/machines/hostProviders.js';
import { Store } from '../src/store/store.js';
import type { Host } from '../src/domain/types.js';
import type { RuntimeProvider } from '../src/providers/provider.js';
import Fastify from 'fastify';
import { AdoptionBarrier } from '../src/util/adoptionBarrier.js';
import { closeHttpListener, installAppShutdown, onConsoleUpgrade } from '../src/api/appShutdown.js';
import { setImmediate } from 'node:timers/promises';
import { makeWorld, restartWorld, seedRunningAgent } from './support/world.js';
import { publicApp } from './helpers/publicApp.js';
import { runInBackground } from '../src/orchestrator/coordination/operations.js';
import { quietOperations } from './helpers/quietOperations.js';

function latch() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  return { wait, release };
}

afterEach(() => { vi.useRealTimers(); });

it('an expired service cannot start a runtime command after the reachability wait', async () => {
  const shutdown = new AppShutdown(() => {}, 20), probe = latch();
  const docker = new DockerClient('/fixture/unused-docker', undefined, 'linux', async () => { await probe.wait; return true; });
  const dispatch = shutdown.run(() => docker.run(['version'], 1000, {}));
  const environment = shutdown.run(async () => { await probe.wait; return serviceEnvironment(); });
  try { await shutdown.stop(); } finally { probe.release(); }
  await expect(dispatch).rejects.toMatchObject({ name: 'AbortError' });
  await expect(environment).rejects.toMatchObject({ name: 'AbortError' });
});

it('stops immediately after a completed sign-in registered before the shutdown owner', async () => {
  const h = await publicApp({ fullRoutes: true, off: true, port: 0 });
  try {
    const { password } = await h.addAccount('member');
    const login = await h.app.inject({ method: 'POST', url: '/v1/login', payload: { username: 'member', password } });
    expect(login.statusCode).toBe(200);
    expect(login.headers['set-cookie']).toBeDefined();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    let stopped = false;
    const stop = h.routes!.stop().then(() => { stopped = true; });
    try {
      await h.app.close();
      await setImmediate();
      expect(stopped).toBe(true);
    } finally { await vi.advanceTimersByTimeAsync(10_000); await stop; }
  } finally { await h.close(); }
});

it('refuses a new HTTP request once draining starts', async () => {
  const app = Fastify();
  const shutdown = installAppShutdown(app);
  const entered = latch(), held = latch();
  const close = vi.spyOn(app as { close(): Promise<void> }, 'close').mockImplementation(() => held.wait);
  const authenticate = vi.fn(async () => {});
  app.addHook('onRequest', authenticate);
  app.get('/held', async () => { entered.release(); await held.wait; return 'done'; });
  const next = vi.fn(async () => 'unexpected');
  app.get('/new', next);
  const request = app.inject({ url: '/held' });
  await entered.wait;
  const stop = shutdown.stop();
  try {
    const response = await app.inject({ url: '/new' });
    expect(response.statusCode).toBe(503);
    expect(response.json().error).toBe('Hatchabot is stopping');
    expect(authenticate).toHaveBeenCalledTimes(1);
    expect(next).not.toHaveBeenCalled();
  } finally { held.release(); await request; await stop; close.mockRestore(); await app.close(); }
});

it('keeps SQLite open for an operation after its HTTP request has answered', async () => {
  const w = await makeWorld(undefined, 0, { closeDatabase: true });
  const held = latch();
  const writes: string[] = [];
  w.f.post('/held', async () => {
    const result = await runInBackground(quietOperations(w.store), async (started) => {
      started('fixture');
      await held.wait;
      w.store.recordEvent('fixture', 'fixture.finished', {});
      writes.push('finished');
    });
    return { started: result.started };
  });
  expect((await w.f.inject({ method: 'POST', url: '/held' })).json()).toEqual({ started: true });
  const stopped = w.routes!.stop();
  let finished = false;
  const closed = Promise.resolve(stopped).then(() => { finished = true; });
  await w.f.close();
  await setImmediate();
  try {
    expect(finished).toBe(false);
    expect(w.db!.open).toBe(true);
  } finally {
    held.release();
    await closed;
    await w.f.close();
  }
  expect(w.db!.open).toBe(false);
  expect(writes).toEqual(['finished']);
});

it('restartWorld carries a detached write through database close into the next world', async () => {
  const w = await makeWorld(undefined, 0, { closeDatabase: true });
  const id = await seedRunningAgent(w);
  const held = latch();
  const write = w.shutdown!.run(async () => {
    await held.wait;
    w.store.recordEvent(id, 'fixture.finished', {});
  });
  let started = false;
  const restart = restartWorld(w).then((next) => { started = true; return next; });
  await w.f.close();
  await setImmediate();
  try { expect(started).toBe(false); }
  finally { held.release(); await write; }
  const next = await restart;
  try {
    expect(w.db!.open).toBe(false);
    expect(next.store.listEvents([id]).map((e) => e.event)).toContain('fixture.finished');
  } finally { await next.routes!.stop(); }
  expect(next.db!.open).toBe(false);
});

it('drains a usage pass while the provider is reading the agent log', async () => {
  const w = await makeWorld(undefined, 0, { closeDatabase: true });
  await seedRunningAgent(w);
  const reading = latch(), held = latch();
  vi.spyOn(w.provider, 'modelCallLog').mockImplementation(async () => {
    reading.release();
    await held.wait;
    return '';
  });
  const sampler = w.routes!.services.usage.sampler;
  const sample = sampler.sample();
  await reading.wait;
  const closed = w.routes!.stop();
  await w.f.close();
  await setImmediate();
  try {
    expect(w.db!.open).toBe(true);
    expect(sampler.sampling()).toBe(true);
  } finally { held.release(); await sample; await closed; }
  expect(w.db!.open).toBe(false);
  expect(sampler.sampledAt()).toBeDefined();
});

it.each(['SIGTERM', 'SIGINT'])('%s clears boot timers and waits for a held write before exit', async (signal) => {
  vi.useFakeTimers();
  const w = await makeWorld(undefined, 0, { closeDatabase: true });
  const signals = new EventEmitter(), exit = vi.fn(), sweep = vi.fn();
  const boot = registerBootSchedules(w.shutdown!, signals, exit);
  const count = vi.getTimerCount();
  boot.startOneShotSweeps(sweep);
  boot.startReconcile(w.store, w.providers, vi.fn(), Promise.resolve(), { markedRunning: () => {} });
  boot.startMaintenanceTimers(vi.fn(), vi.fn());
  w.routes!.startOperationRetryLoop();
  expect(vi.getTimerCount() - count).toBe(6);
  expect(sweep).toHaveBeenCalledOnce();
  const held = latch();
  const write = w.shutdown!.run(async () => {
    await held.wait;
    w.store.recordEvent('fixture', 'fixture.finished', {});
  });
  expect(signals.emit(signal)).toBe(true);
  await vi.advanceTimersByTimeAsync(0);
  try {
    expect(exit).not.toHaveBeenCalled();
    expect(w.db!.open).toBe(true);
    expect(vi.getTimerCount()).toBe(1);
  } finally { held.release(); await write; await vi.advanceTimersByTimeAsync(0); }
  expect(exit.mock.calls).toEqual([[0]]);
  expect(w.db!.open).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
});

it('uses one deadline even for a listener that never closes, and tries every final cleanup once', async () => {
  vi.useFakeTimers();
  const failed = vi.fn();
  const shutdown = new AppShutdown(failed, 50);
  const steps: string[] = [];
  const held = latch();
  shutdown.onStop('listener', () => held.wait);
  shutdown.onStop('first', () => { throw new Error('stop failed'); });
  shutdown.onStop('next', () => { steps.push('stopped'); });
  shutdown.onDispose('runner', () => { throw new Error('disposal failed'); });
  shutdown.onDispose('another runner', () => { steps.push('disposed'); });
  shutdown.last('checkpoint', () => { throw new Error('checkpoint failed'); });
  shutdown.last('store', () => { steps.push('closed'); });
  const stop = shutdown.stop();
  expect(shutdown.stop()).toBe(stop);
  const newWork = vi.fn(async () => {});
  await expect(shutdown.run(newWork)).rejects.toThrow('stopping');
  expect(newWork).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(49);
  expect(steps).toEqual(['stopped']);
  await vi.advanceTimersByTimeAsync(1);
  await stop;
  expect(steps).toEqual(['stopped', 'disposed', 'closed']);
  expect(failed.mock.calls.map(([name]) => name)).toEqual(['first', 'drain', 'runner', 'checkpoint']);
  held.release();
  expect(vi.getTimerCount()).toBe(0);
});

it('keeps a retired runner until both users finish, independently of another job', async () => {
  const shutdown = new AppShutdown(vi.fn());
  const db = new Database(':memory:');
  const store = new Store(db);
  const registry = createHostProviders({ volumeEventForHost: () => () => {}, store, shutdown, providers: new Map<string, RuntimeProvider>() });
  const host: Host = { id: 'r', ownerId: 'o', kind: 'cloud', provider: 'remote-docker', name: 'Runner', settings: { dockerHost: 'ssh://first' }, createdAt: 'now' };
  store.insertHost(host);
  const provider = () => registry.providerFor(host.id);
  const first = latch(), second = latch(), unrelated = latch();
  const active = provider();
  const dispose = vi.spyOn(active.runner!, 'dispose');
  const run = (wait: Promise<void>) => shutdown.run(async () => { expect(provider()).toBe(active); await wait; });
  const a = run(first.wait), b = run(second.wait), c = shutdown.run(() => unrelated.wait);
  db.prepare('UPDATE hosts SET settings = ? WHERE id = ?').run(JSON.stringify({ dockerHost: 'ssh://second' }), host.id);
  const replacement = provider();
  expect(replacement).not.toBe(active);
  const disposeCurrent = vi.spyOn(replacement.runner!, 'dispose');
  first.release();
  await a;
  expect(dispose).not.toHaveBeenCalled();
  second.release();
  await b;
  expect(dispose).toHaveBeenCalledTimes(1);
  unrelated.release();
  await c;
  expect(disposeCurrent).not.toHaveBeenCalled();
  await shutdown.stop();
  expect(disposeCurrent).toHaveBeenCalledOnce();
  expect(dispose).toHaveBeenCalledTimes(1);
  db.close();
});

it.each([true, false])('releases a bounded caller and keeps the job in the drain (caller times out first = %s)', async (expires) => {
  vi.useFakeTimers();
  const shutdown = new AppShutdown(vi.fn(), 1000);
  const held = latch();
  await expect(shutdown.run(() => waitAtMost(async () => 'ready', 100))).resolves.toBe('ready');
  expect(vi.getTimerCount()).toBe(0);
  const answer = shutdown.run(() => waitAtMost(() => held.wait, 100));
  if (expires) { await vi.advanceTimersByTimeAsync(100); await expect(answer).resolves.toBeUndefined(); }

  const closed = vi.fn();
  shutdown.last('store', closed);
  const stop = shutdown.stop();
  await vi.advanceTimersByTimeAsync(0);
  expect(vi.getTimerCount()).toBe(1); // the drain deadline alone
  await expect(answer).resolves.toBeUndefined();
  expect(closed).not.toHaveBeenCalled();
  held.release();
  await stop;
  expect(closed).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it.each([true, false])('drains the identity verifier across stop (client disconnected = %s)', async (disconnect) => {
  const app = Fastify();
  const shutdown = installAppShutdown(app);
  const held = latch(), verifying = latch();
  let hangUp!: () => void;
  app.addHook('onRequest', async (_request, reply) => { hangUp = () => { reply.raw.emit('close'); }; });
  const writes: string[] = [];
  await registerInstallSignIn(app, {
    mode: 'identity', secret: Buffer.alloc(32, 1),
    verifier: { verify: async () => {
      verifying.release(); await held.wait;
      return { sub: 'fixture', email: 'fixture@example.com', emailVerified: true, expMs: Date.now() + 60000 };
    } } as never,
    onAuthenticated: () => { writes.push('verified'); },
  });
  app.get('/held', async () => 'done');
  shutdown.last('store', () => { writes.push('closed'); });
  const request = Promise.resolve(app.inject({ url: '/held', headers: { authorization: 'Bearer fixture' } })).then((r) => r.statusCode, (err) => err.code);
  await verifying.wait;
  if (disconnect) hangUp();
  const stop = shutdown.stop();
  await setImmediate();
  try { expect(writes).toEqual([]); }
  finally { held.release(); await stop; }
  expect(writes).toEqual(['verified', 'closed']);
  expect(await request).toBe(disconnect ? 'LIGHT_ECONNRESET' : 200);
});

it('a failing child of the registered usage service still stops the next child and closes SQLite', async () => {
  const w = await makeWorld(undefined, 0, { closeDatabase: true });
  const usage = w.routes!.services.usage;
  vi.spyOn(usage.sampler, 'stop').mockImplementation(() => { throw new Error('sampler stop failed'); });
  const next = vi.spyOn(usage.budgets, 'stop');
  await w.routes!.stop();
  expect(next).toHaveBeenCalledOnce();
  expect(w.db!.open).toBe(false);
});

it('drains a sibling usage worker after one provider lookup fails', async () => {
  const w = await makeWorld(undefined, 0, { closeDatabase: true });
  const id = await seedRunningAgent(w);
  await seedRunningAgent(w, { id: 'b', slug: 'garden', accountId: 'gardenbot' });
  w.store.insertHost({ id: 'absent', ownerId: w.owner, kind: 'local', provider: 'missing', name: 'other', settings: {}, createdAt: 'now' });
  w.store.setAgentHost(id, 'absent');
  const held = latch(), reading = latch();
  vi.spyOn(w.provider, 'modelCallLog').mockImplementation(async () => {
    reading.release(); await held.wait; return '';
  });
  const sampler = w.routes!.services.usage.sampler;
  const pass = sampler.sample();
  await reading.wait;
  const stop = w.routes!.stop();
  await setImmediate();
  try { expect(sampler.sampling()).toBe(true); expect(w.db!.open).toBe(true); }
  finally { held.release(); await pass; await stop; }
  expect(w.db!.open).toBe(false);
});

it('sibling jobs under one parent lease only the runner they use', async () => {
  const owner = new AppShutdown(vi.fn());
  const a = {}, b = {}, first = latch(), second = latch();
  const dispose = vi.fn();
  const jobs = owner.during(() => {
    owner.use(a);
    const left = owner.run(async () => { owner.use(a); await first.wait; });
    owner.use(b);
    const right = owner.run(async () => { owner.use(b); await second.wait; });
    return { left, right };
  });
  owner.retire(a, dispose);
  expect(dispose).not.toHaveBeenCalled();
  first.release(); await jobs.left;
  expect(dispose).toHaveBeenCalledOnce();
  second.release(); await jobs.right;
  await owner.stop();
});

it('an upgraded console holds its runner after handshake until the socket closes', async () => {
  const app = Fastify(), owner = installAppShutdown(app);
  const socket = new PassThrough(), runner = {}, dispose = vi.fn();
  onConsoleUpgrade(app, owner, async () => { owner.use(runner); });
  app.server.emit('upgrade', {}, socket, Buffer.alloc(0));
  await setImmediate();
  owner.retire(runner, dispose);
  expect(dispose).not.toHaveBeenCalled();
  socket.destroy();
  await setImmediate();
  expect(dispose).toHaveBeenCalledOnce();
  await owner.stop();
});

it('an open console delays handover and a second upgrade is refused during the drain', async () => {
  const app = Fastify(), owner = installAppShutdown(app);
  const barrier = owner.adoption = new AdoptionBarrier();
  const first = new PassThrough(), next = new PassThrough(), handle = vi.fn(async () => {});
  onConsoleUpgrade(app, owner, handle);
  app.server.emit('upgrade', {}, first, Buffer.alloc(0));
  const change = vi.fn();
  const handover = barrier.exclusive(change);
  try {
    app.server.emit('upgrade', {}, next, Buffer.alloc(0));
    await setImmediate();
    expect(next.destroyed).toBe(true);
    expect(handle).toHaveBeenCalledOnce();
    expect(change).not.toHaveBeenCalled();
    first.destroy();
    await handover;
    expect(change).toHaveBeenCalledOnce();
  } finally { first.destroy(); next.destroy(); await handover; await owner.stop(); }
});

it('disables SQLite lock waits while services stop', async () => {
  const db = new Database(':memory:');
  const owner = new AppShutdown(vi.fn());
  registerDatabaseShutdown(owner, db);
  let timeout: unknown;
  owner.onStop('service', () => { timeout = db.pragma('busy_timeout', { simple: true }); });
  await owner.stop();
  expect(timeout).toBe(0);
  expect(db.open).toBe(false);
});

it('closes the listener first and destroys a remaining ordinary socket only at the deadline', async () => {
  vi.useFakeTimers();
  const owner = new AppShutdown(vi.fn(), 100);
  const server = createServer();
  const socket = new Socket();
  const close = vi.spyOn(server, 'close').mockImplementation(() => server);
  owner.onStop('listener', () => closeHttpListener(server, new Set([socket]), owner));
  const stop = owner.stop();
  expect(close).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(99);
  expect(socket.destroyed).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  await stop;
  expect(socket.destroyed).toBe(true);
});

it.each([true, false])('drains the onSend write when the socket closes (before handler returns = %s)', async (early) => {
  const app = Fastify(), owner = installAppShutdown(app);
  const handler = latch(), payloadReady = latch(), serializing = latch(), serialized = latch(), sending = latch(), write = latch();
  const db = new Database(':memory:');
  db.exec('CREATE TABLE results (value TEXT)');
  registerDatabaseShutdown(owner, db);
  let disconnect!: () => void;
  let written = false;
  app.addHook('preSerialization', async (_req, _reply, payload) => {
    serializing.release();
    await serialized.wait;
    return payload;
  });
  app.addHook('onSend', async (_req, _reply, payload) => {
    sending.release();
    await write.wait;
    db.prepare('INSERT INTO results VALUES (?)').run('saved');
    written = true;
    return payload;
  });
  app.get('/save', async (_req, reply) => {
    disconnect = () => { reply.raw.emit('close'); };
    handler.release();
    await payloadReady.wait;
    return { saved: true };
  });
  const request = Promise.resolve(app.inject('/save')).catch((err) => err.code);
  await handler.wait;
  if (!early) { payloadReady.release(); serialized.release(); await sending.wait; }
  disconnect();
  const stop = owner.stop();
  payloadReady.release();
  try {
    await serializing.wait;
    await setImmediate();
    expect(db.open).toBe(true);
    serialized.release();
    await sending.wait;
    await setImmediate();
    expect(db.open).toBe(true);
  } finally { serialized.release(); write.release(); await stop; }
  expect(written).toBe(true);
  expect(db.open).toBe(false);
  expect(await request).toBe('LIGHT_ECONNRESET');
});

it('skips the checkpoint at the deadline while a real WAL reader holds its snapshot', async () => {
  vi.useFakeTimers();
  const dir = mkdtempSync(join(tmpdir(), 'shutdown-wal-'));
  const path = join(dir, 'fixture.sqlite');
  const writer = new Database(path), reader = new Database(path);
  try {
    writer.pragma('journal_mode = WAL');
    writer.exec('CREATE TABLE sample (value INTEGER); INSERT INTO sample VALUES (1)');
    reader.exec('BEGIN');
    expect(reader.prepare('SELECT value FROM sample').pluck().get()).toBe(1);
    writer.exec('UPDATE sample SET value = 2');
    const checkpoint = vi.fn();
    const owner = new AppShutdown(vi.fn(), 100);
    registerDatabaseShutdown(owner, writer, checkpoint);
    const held = latch();
    owner.onStop('held work', () => held.wait);
    const stopped = owner.stop();
    await vi.advanceTimersByTimeAsync(100);
    await stopped;
    held.release();
    expect(writer.open).toBe(false);
    expect(checkpoint).not.toHaveBeenCalled();
    reader.exec('COMMIT');
    expect(reader.prepare('SELECT value FROM sample').pluck().get()).toBe(2);
  } finally {
    reader.close();
    if (writer.open) writer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

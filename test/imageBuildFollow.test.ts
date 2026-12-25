import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { EventEmitter, once } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { main } from '../src/cli.js';
import * as docker from '../src/providers/derivedBuild.js';
import { BUILD_LOG, buildDerivedImage, buildLogPath, openBuildLog, type BuildLog } from '../src/orchestrator/machines/derivedImage.js';
import { until } from './helpers/until.js';
import { testWorld } from './helpers/testWorld.js';

let dir: string;
const headers = { 'x-hatchabot-owner': 'owner-a' };
const route = '/v1/images/media/log';
const recipe = { name: 'media', dockerfile: 'RUN true', base: 'hatchabot-runtime:latest' };
const tag = 'hatchabot-runtime:derived-media';

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'hb-follow-'));
  vi.stubEnv('HOME', dir);
  vi.stubEnv('HATCHABOT_DB', join(dir, 'db'));
  vi.stubEnv('HATCHABOT_TOKEN', 'made-up-cli-credential');
  vi.stubEnv('HATCHABOT_URL', 'http://fixture.invalid');
  vi.stubEnv('HATCHABOT_PASSWORD', '');
  await writeFile(join(dir, 'lines'), recipe.dockerfile);
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(dir, { recursive: true, force: true });
});

async function world(buildImage: typeof buildDerivedImage, db?: Database.Database) {
  const w = testWorld({ db, localOwner: headers['x-hatchabot-owner'] });
  await w.register({ buildImage });
  onTestFinished(async () => {
    await w.f.close();
    if (w.db.open) w.db.close();
  });
  return w;
}
type World = Awaited<ReturnType<typeof world>>;
type BeforePoll = (url: URL, poll: number) => Promise<void>;

// The actual derive/rebuild commands and HTTP handlers, connected through Fastify injection.
async function cli(w: World, verb: 'derive' | 'rebuild', beforePoll: BeforePoll, oldServer = false, afterAccepted?: (path: string) => void) {
  let accepted = false;
  const chunks: Buffer[] = [];
  const pages: Array<{ status: string; log: string; done: boolean; raw?: string; end?: number; missed: number }> = [];
  const info = vi.spyOn(console, 'log').mockImplementation(() => {});
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  const exited = new Error('CLI exited');
  const exit = vi.spyOn(process, 'exit').mockImplementation(() => { throw exited; });
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk, cb?: BufferEncoding | (() => void)) => {
    chunks.push(Buffer.from(chunk));
    if (typeof cb === 'function') cb();
    return true;
  });
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
    const url = new URL(input);
    if (accepted) afterAccepted?.(url.pathname);
    if (url.pathname === route) {
      if (pages.length > 40) throw new Error('Follower never finished');
      await beforePoll(url, pages.length);
    }
    const res = await w.f.inject({ url: url.pathname + url.search, method: init.method === 'POST' ? 'POST' : 'GET',
      headers, payload: init.body ? JSON.parse(String(init.body)) : undefined });
    if (res.statusCode === 202) accepted = true;
    if (oldServer && res.statusCode === 202) {
      const answer = res.json();
      delete answer.build;
      if (verb === 'rebuild') delete answer.tag;
      return Response.json(answer, { status: 202 });
    }
    if (url.pathname === route) pages.push(res.json());
    return new Response(res.body, { status: res.statusCode });
  });
  const args = verb === 'derive' ? ['--from', join(dir, 'lines'), '--base', recipe.base] : [];
  try { await main(['image', verb, 'media', ...args]); }
  catch (err) { if (err !== exited) throw err; }
  return { out: Buffer.concat(chunks), pages, code: exit.mock.calls.at(-1)?.[0] ?? 0,
    errors: errors.mock.calls.flat().join('\n'), info: info.mock.calls.flat().join('\n') };
}

const write = (log: BuildLog, bytes: Buffer | string) =>
  new Promise<void>((resolve, reject) => log.write(bytes, err => err ? reject(err) : resolve()));
async function finish(log: BuildLog) {
  const closed = once(log, 'close');
  log.end();
  await closed;
}

// Pause preparation, outcome, and log close independently, as a Docker build and its log grace can.
async function controlled(db?: Database.Database) {
  const builds: Array<{ opts: Parameters<typeof buildDerivedImage>[0]; settle: (res: { ok: boolean; error?: string }) => void }> = [];
  const w = await world(opts => new Promise(resolve => builds.push({ opts, settle: resolve })), db);
  const path = buildLogPath('media', dir);
  await mkdir(dirname(path), { recursive: true });
  async function open(index: number) {
    const log = openBuildLog(path);
    await once(log, 'open');
    builds[index]!.opts.onLogOpen!(log);
    onTestFinished(() => { log.destroy(); });
    return log;
  }
  return { w, builds, path, open };
}

it('prints Docker bytes once and in order across disk compaction, UTF-8 chunk and page splits, and malformed bytes', async () => {
  const stdout = new PassThrough();
  const child = Object.assign(new EventEmitter(), { stdout, stderr: new PassThrough() });
  let start!: () => void;
  const started = new Promise<void>(resolve => { start = resolve; });
  const layer = 'sha256:' + 'a'.repeat(64);
  const ok = { code: 0, out: JSON.stringify(['base', 'node', [layer], {}]), err: '' };
  vi.spyOn(docker, 'derivedBuildDocker').mockReturnValue({
    inspectImage: async () => ok, tagImage: async () => ok, removeImageTag: async () => ok, stopAll: () => {},
    build: () => { start(); return child as unknown as ChildProcess; },
  });
  let writer: BuildLog;
  const w = await world(opts => buildDerivedImage({ ...opts,
    onLogOpen(log) { writer = log; opts.onLogOpen!(log); },
  }));
  const header = Buffer.from(`# building ${tag}\n# FROM ${recipe.base}\n\n`);
  const expected = [header];
  const euro = Buffer.from('€');
  // The first byte at an open end, then a four-byte character crossing the 256 KiB page limit.
  const batches = [euro.subarray(0, 1), Buffer.concat([euro.subarray(1), Buffer.alloc(256 * 1024 - 4, 65), Buffer.from('🦉')])];
  const payload = Buffer.from(' repeated 🦉 line\n'.repeat(13_500));
  for (let i = 0; i < 20; i++) batches.push(Buffer.concat([Buffer.from(`batch ${i}\n`), payload, Buffer.from([0xff, 0x80, 10])]));

  const result = await cli(w, 'derive', async (url, poll) => {
    await started;
    const batch = batches[poll];
    if (batch) {
      expected.push(batch);
      for (let i = 0; i < batch.length; i += 8191) {
        stdout.write(batch.subarray(i, i + 8191));
        await write(writer, ''); // drain the piped chunk before the next one
      }
    } else if (Number(url.searchParams.get('after')) === expected.reduce((n, b) => n + b.length, 0)) {
      const partial = Buffer.from([0xf0, 0x9f]);
      expected.push(partial);
      stdout.end(partial);
      await write(writer, '');
      child.emit('close', 1);
      await once(writer, 'close');
    }
  });
  expect(result.code).toBe(1);
  expect(result.pages[0]?.log).toBe(header.toString());
  expect(result.pages[1]?.log).toBe('€' + 'A'.repeat(256 * 1024 - 4));
  expect(result.errors).toContain('Build failed');
  expect(result.errors).not.toContain('were not shown');
  const all = Buffer.concat(expected);
  expect(result.pages.at(-1)).toMatchObject({ raw: Buffer.from([0xf0, 0x9f]).toString('base64'), end: all.length, done: true });
  expect(all.length).toBeGreaterThan(BUILD_LOG.cap);
  expect(result.out.equals(all)).toBe(true);
  expect((await readFile(buildLogPath('media', dir), 'utf8'))).toContain('bytes of output left out here');
});

it('counts exactly the bytes missed at a split character, and retains only a page once finished', async () => {
  const { w, builds, open } = await controlled();
  const prefix = Buffer.from('first bytes\n');
  const tail = Buffer.from('x'.repeat(BUILD_LOG.keep - 1));
  const burst = Buffer.concat([Buffer.alloc(17, 65), Buffer.from('€'), tail]);
  let log: BuildLog;
  const result = await cli(w, 'derive', async (url, poll) => {
    if (poll === 0) { log = await open(0); await write(log, prefix); }
    if (poll === 1) await write(log, burst);
    if (poll > 1 && Number(url.searchParams.get('after')) === prefix.length + burst.length) {
      await finish(log);
      builds[0]!.settle({ ok: true });
    }
  });
  const missed = burst.length - tail.length;
  expect(result.errors).toContain(`${missed} bytes of output were not shown`);
  expect(result.errors).toContain('hatchabot image log media');
  expect(result.out.equals(Buffer.concat([prefix, tail]))).toBe(true);
  expect(result.out.length + missed).toBe(prefix.length + burst.length);
  expect(result.code).toBe(0);
  const build = w.store.getDerivedImage('media')!.buildId;
  const page = (await w.f.inject({ url: `${route}?build=${build}&after=0`, headers })).json();
  expect(page.log).toBe('x'.repeat(256 * 1024));
  expect(page.missed + page.log.length).toBe(prefix.length + burst.length);
});

it.each([false, true])('rebuild follows after disconnect immediately after acceptance (older server = %s)', async older => {
  const w = await world(async () => ({ ok: true }));
  w.store.upsertDerivedImage({ ...recipe, tag, createdBy: 'owner-a' });
  w.store.setDerivedImageStatus('media', 'READY');
  const paths: string[] = [];
  const result = await cli(w, 'rebuild', async () => {}, older, path => {
    paths.push(path);
    if (paths.length === 1) throw Object.assign(new Error('service restarting'), { code: 'ECONNRESET' });
  });
  expect(result.code).toBe(0);
  expect(paths.slice(0, 2)).toEqual(older ? ['/v1/images', '/v1/images'] : [route, route]);
  expect(result.info).toContain('Built ' + tag);
});

it('rebuild waits through preparation and READY for its own final line, even with an older log on disk', async () => {
  const { w, builds, open, path } = await controlled();
  await w.f.inject({ method: 'POST', url: '/v1/images', headers, payload: recipe });
  const previous = await open(0);
  await write(previous, 'old output\n');
  await finish(previous);
  builds[0]!.settle({ ok: true });
  expect(await readFile(path, 'utf8')).toBe('old output\n');
  expect((await w.f.inject({ url: route, headers })).json()).toEqual({ status: 'READY', error: null, log: 'old output\n' });
  let log: BuildLog;
  const result = await cli(w, 'rebuild', async (_url, poll) => {
    if (poll === 1) {
      log = await open(1); await write(log, 'building\n'); builds[1]!.opts.onOutcome!({ ok: true });
    } else if (poll === 2) {
      await write(log, '[final line]\n'); await finish(log); builds[1]!.settle({ ok: true });
    }
  });
  expect(result.pages[0]).toMatchObject({ status: 'BUILDING', done: false, end: 0, log: '' });
  expect(result.pages[1]).toMatchObject({ status: 'READY', done: false });
  expect(result.pages.at(-1)).toMatchObject({ status: 'READY', done: true });
  expect(result.out.toString()).toBe('building\n[final line]\n');
  expect(result.code).toBe(0);
  expect(result.info).toContain(`Built ${tag}`);
});

it.each([true, false])('stops the old follower and isolates the new writer (replacement succeeds: %s)', async ok => {
  const { w, builds, open } = await controlled();
  let old: BuildLog;
  const result = await cli(w, 'derive', async (url, poll) => {
    if (!poll) { old = await open(0); await write(old, 'first build\n'); return; }
    builds[0]!.settle({ ok: false, error: 'first build failed' });
    await new Promise(resolve => setImmediate(resolve));
    const res = await w.f.inject({ method: 'POST', url: '/v1/images/media/rebuild', headers, payload: {} });
    expect(res.statusCode).toBe(202);
    const build = res.json().build;
    expect(build).not.toBe(url.searchParams.get('build'));
    const newer = await open(1);
    await write(newer, 'second build\n');
    const read = async (after = 0) => (await w.f.inject({ url: `${route}?build=${build}&after=${after}`, headers })).json();
    const before = await read();
    expect(before).toMatchObject({ status: 'BUILDING', log: 'second build\n', done: false });
    await write(old, 'late from first build\n');
    await finish(old);
    expect(await read()).toEqual(before);
    await write(newer, Buffer.from([0xff]));
    await finish(newer);
    builds[1]!.settle({ ok, error: ok ? undefined : 'second diagnostic' });
    expect(await read(before.end)).toMatchObject({ raw: '/w==', end: before.end + 1, done: true });
  });
  const replaced = result.pages.at(-1);
  expect(replaced).toMatchObject({ status: ok ? 'READY' : 'FAILED', log: '' });
  expect(replaced).not.toHaveProperty('raw');
  expect(replaced).not.toHaveProperty('error');
  expect(result.out.toString()).toBe('first build\n');
  expect(result.code).toBe(1);
  expect(result.errors).toMatch(/newer build of media.*hatchabot image list/i);
});

it.each(['ECONNREFUSED', 'ECONNRESET'])('retries %s and reads the interrupted outcome from the reopened database', async code => {
  const { w, open } = await controlled(new Database(join(dir, 'db')));
  let restarting = false;
  const result = await cli(w, 'derive', async (url, poll) => {
    if (!poll) { await write(await open(0), 'before restart\n'); return; }
    expect(url.searchParams.get('after')).toBe(String(Buffer.byteLength('before restart\n')));
    if (!restarting) {
      restarting = true;
      await w.f.close();
      w.db.close();
      throw new TypeError('fetch failed', { cause: Object.assign(new Error(code), { code }) });
    }
    const restarted = testWorld({ db: new Database(join(dir, 'db')) });
    await restarted.register();
    Object.assign(w, restarted);
  });
  expect(result.pages.at(-1)).toMatchObject({ status: 'FAILED', done: true });
  expect(result.pages.at(-1)).not.toHaveProperty('end');
  expect(result.out.toString()).toBe('before restart\n');
  expect(result.errors).toMatch(/another build/i);
  expect(result.errors).toMatch(/hatchabot image log media[\s\S]*Build failed: interrupted by a restart/);
  expect(result.code).toBe(1);
});

it("a Rebuild here of a record built elsewhere that a restart cuts off is said to have changed nothing, not to be another build's (HB-1572)", async () => {
  const { w, open } = await controlled(new Database(join(dir, 'db')));
  // A record from before the upgrade: no machine named, so a Rebuild here writes it only as it succeeds.
  w.store.upsertDerivedImage({ name: 'media', tag, base: recipe.base, dockerfile: recipe.dockerfile, createdBy: headers['x-hatchabot-owner'] });
  w.store.setDerivedImageStatus('media', 'READY');
  let restarting = false;
  const result = await cli(w, 'rebuild', async (_url, poll) => {
    if (!poll) { await write(await open(0), 'before restart\n'); return; }
    if (!restarting) {
      restarting = true;
      await w.f.close();
      w.db.close();
      throw new TypeError('fetch failed', { cause: Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' }) });
    }
    const restarted = testWorld({ db: new Database(join(dir, 'db')) });
    await restarted.register();
    Object.assign(w, restarted);
  });
  expect(result.pages.at(-1)).toMatchObject({ status: 'READY', error: 'interrupted by a restart — press Rebuild', done: true });
  expect(result.errors).toContain('This Rebuild of media did not finish: interrupted by a restart — press Rebuild. Nothing changed: the image is as it was.');
  expect(result.errors).not.toMatch(/newer build/i);
  expect(result.code).toBe(1);
  expect(w.store.getDerivedImage('media')).toMatchObject({ status: 'READY', dockerfile: recipe.dockerfile, machine: null });
});

it('ends the named follow at its deadline when the server still refuses the connection', async () => {
  const { w } = await controlled();
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  try {
    const start = Date.now();
    let attempted = false;
    const following = cli(w, 'derive', async () => {
      if (attempted) throw new Error('Retried after the deadline');
      attempted = true;
      // The default timeout is 60 minutes. Only 100 ms remain after the refused request.
      vi.setSystemTime(start + 60 * 60_000 - 100);
      throw Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' });
    });
    await until('retry timer bounded by the remaining time', () => attempted && vi.getTimerCount() > 0);
    await vi.advanceTimersByTimeAsync(100);
    const result = await following;
    expect(result.code).toBe(1);
    expect(result.errors).toContain('still building after 60 min');
  } finally {
    vi.useRealTimers();
  }
});

it('refuses malformed and repeated build ids or byte positions', async () => {
  const { w } = await controlled();
  const res = await w.f.inject({ method: 'POST', url: '/v1/images', headers, payload: recipe });
  const build = res.json().build;
  const max = await w.f.inject({ url: `${route}?build=${build}&after=${Number.MAX_SAFE_INTEGER}`, headers });
  expect(max.statusCode).toBe(200);
  expect(max.json().end).toBe(Number.MAX_SAFE_INTEGER);
  for (const q of ['build=bad', 'build=', `build=${build}&build=${build}`, ...['', '-1', '1.5', '1e3', '9007199254740992', '1&after=2'].map(after => `build=${build}&after=${after}`)]) {
    const got = await w.f.inject({ url: route + '?' + q, headers });
    expect(got.statusCode, q).toBe(400);
    expect(got.json().error).toContain(q.includes('after') ? 'after' : 'build');
  }
  expect((await w.f.inject({ url: route + '?build=' + randomUUID(), headers })).json()).toMatchObject({ build, log: '' });
});

it.each([true, false])('an older server streams the growing tail (success: %s)', async ok => {
  const { w, builds, open } = await controlled();
  let log: BuildLog;
  const result = await cli(w, 'derive', async (url, poll) => {
    expect(url.search).toBe('');
    if (!poll) {
      log = await open(0);
      await write(log, 'step one\n');
    } else {
      await write(log, 'step two\n');
      await finish(log);
      builds[0]!.settle({ ok, error: 'legacy build reason' });
    }
  }, true);
  expect(result.code).toBe(ok ? 0 : 1);
  expect(result.out.toString()).toBe('step one\nstep two\n');
  if (ok) expect(result.info).toContain(`Built ${tag}`);
  else expect(result.errors).toContain('Build failed: legacy build reason');
});

it('keeps the build ID out of the ordinary image list', async () => {
  const { w } = await controlled();
  const accepted = await w.f.inject({ method: 'POST', url: '/v1/images', headers, payload: recipe });
  expect(accepted.json().build).toBeTruthy();
  const image = (await w.f.inject({ url: '/v1/images', headers })).json().images[0];
  expect(image).toMatchObject({ name: 'media', tag, pinnedBy: 0 });
  expect(image).not.toHaveProperty('buildId');
});

it('identifies a preparation failure while an older saved file still exists', async () => {
  const { w, builds, path } = await controlled();
  await writeFile(path, 'previous build output');
  const result = await cli(w, 'derive', async () => { builds[0]!.settle({ ok: false, error: 'prep failed' }); });
  expect(result.code).toBe(1);
  expect(result.out.toString()).toBe('');
  expect(result.errors).toMatch(/before.*log.*open/i);
  expect(result.errors).not.toContain('hatchabot image log');
  expect(result.errors).toContain('Build failed: prep failed');
});

it('requests the next capped page without advancing the poll timer', async () => {
  const { w, builds, open } = await controlled();
  const payload = Buffer.alloc(270_000, 'p');
  let log: BuildLog;
  let secondPoll = false;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const following = cli(w, 'derive', async (_url, poll) => {
      if (poll === 0) { log = await open(0); await write(log, payload); }
      else { secondPoll = true; await finish(log); builds[0]!.settle({ ok: true }); }
    });
    await until('second page without a polling delay', () => secondPoll || vi.getTimerCount() > 0);
    // A mutant that sleeps can finish too, after recording where the clock stopped.
    const immediate = secondPoll;
    if (!immediate) await vi.advanceTimersByTimeAsync(1200);
    const result = await following;
    expect(immediate).toBe(true);
    expect(result.out.equals(payload)).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

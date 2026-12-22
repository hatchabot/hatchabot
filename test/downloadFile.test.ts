import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, rmSync, type ReadStream } from 'node:fs';
import fs, { open, readFile, rm, writeFile, type FileHandle } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { downloadFile, MAX_COPY_HEADER, UploadedCopy } from '../src/orchestrator/transfer/downloadFile.js';
import Database from 'better-sqlite3';
import { Store } from '../src/store/store.js';
import { testWorld } from './helpers/testWorld.js';
import { until } from './helpers/until.js';
import { as, makeWorld, seedRunningAgent } from './support/world.js';

import { tmpdir } from 'node:os';
import { buffer } from 'node:stream/consumers';
import { readAgentUpload, stateAllowance, unpackExport, type ExportManifest } from '../src/orchestrator/transfer/transfer.js';
import { moveCopyFolder } from '../src/store/folderMark.js';
import { sweepMoveCopies } from '../src/orchestrator/backups/backupFiles.js';

// routes.ts captures the installation's Files limit when it loads.
vi.hoisted(() => vi.stubEnv('HATCHABOT_FILE_MAX_MB', '1'));
vi.mock('node:fs/promises', async load => {
  const real = await load<typeof import('node:fs/promises')>();
  return { ...real, open: vi.fn(real.open), rm: vi.fn(real.rm) };
});
afterEach(() => { vi.mocked(open).mockReset(); vi.mocked(rm).mockReset(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });

function isolatedDb() {
  const dir = mkdtempSync(join(tmpdir(), 'copy-test-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'first.sqlite');
}

const manifest: ExportManifest = {
  format: 'hatchabot-export', version: 1, exportedAt: 'now',
  agent: { name: 'Kitchen', slug: 'kitchen', persona: '' }, ai: { vendor: 'anthropic', model: '' },
  memberships: [], state: '',
};
const portable = { slug: 'kitchen', purpose: 'keep', registrationOnly: false } as const;
function head(bytes: number, settings: unknown = manifest) {
  return Buffer.from('HATCHABOT/2\n' + JSON.stringify({ bytes, manifest: settings }) + '\n');
}

const size = 193 * 1024 * 1024 + 1;
const marker = 0x5a;

async function source() {
  vi.stubEnv('HATCHABOT_DB', isolatedDb());
  const w = await makeWorld();
  onTestFinished(() => w.f.close());
  const id = await seedRunningAgent(w);
  const buffered = vi.spyOn(w.provider, 'exportState').mockRejectedValue(new Error('Buffered export requested'));
  const url = `/v1/agents/${id}/backup`;
  return { w, id, buffered, url };
}

it.each(['finish', 'disconnect after header', 'disconnect after volume'])('streams a volume larger than the old cap over HTTP and closes its file on %s', async end => {
  const { w, id, url, buffered } = await source();
  const ref = w.store.getAgent(id)!.runtimeRef!;
  let volume!: string;
  vi.spyOn(w.provider, 'inspectPortableState').mockResolvedValue({ bytes: size, omittedEnv: [] });
  w.provider.exportStateToFile = async (_ref, path) => {
    volume = path;
    const file = await open(path, 'wx', 0o600);
    try {
      // A sparse volume fixture with a recognisable final byte. Its producer
      // and the client both use constant space.
      await file.write(Buffer.from([marker]), 0, 1, size - 1);
    } finally { await file.close(); }
  };
  let handle!: FileHandle, disk!: ReadStream, inFlight = 0;
  vi.mocked(open).mockImplementation(async (...args) => {
    const h = await fs.open(...args);
    if (args[0] === volume && args[1] === 'r') {
      handle = h;
      const read = h.read.bind(h);
      vi.spyOn(h, 'read').mockImplementation(async (...args: Parameters<typeof read>) => {
        inFlight++;
        try { return await read(...args); } finally { inFlight--; }
      });
      const stream = h.createReadStream.bind(h);
      vi.spyOn(h, 'createReadStream').mockImplementation(options => disk = stream(options));
    }
    return h;
  });
  let closed!: Promise<void>;
  // The route must hand its reply back as done whichever way the file ends:
  // otherwise its handler, and closing the app, wait on it.
  let served!: { sent: boolean };
  w.f.addHook('onRequest', async (_req, reply) => { served = reply; });
  w.f.addHook('onSend', async (_req, _reply, payload) => {
    if (payload instanceof Readable) closed = new Promise(resolve => payload.once('close', resolve));
    return payload;
  });
  const response = await w.f.inject({ method: 'GET', url, headers: as(), payloadAsStream: true });
  expect(response.statusCode).toBe(200);
  const client = response.stream();
  let count = 0, largest = 0, last: number | undefined;
  let header: Buffer = Buffer.alloc(0), headerEnd = -1;
  for await (const piece of client) {
    if (headerEnd < 0) {
      header = Buffer.concat([header, piece]);
      headerEnd = header.indexOf(10, 'HATCHABOT/2\n'.length);
    }
    count += piece.length;
    largest = Math.max(largest, piece.length);
    last = piece.at(-1);
    if (end === 'disconnect after header') {
      expect(count).toBe(headerEnd + 1);
      // A new process opening the committed rows at this instant still owes the start.
      const reopened = new Database(w.store.rawDb().serialize());
      try {
        const store = new Store(reopened);
        expect(store.getAgent(id)?.state).toBe('STOPPED');
        expect(store.agentHold(id, 'download-stop')).toBeDefined();
      } finally { reopened.close(); }
      response.raw.res.destroy();
      break;
    }
    if (end === 'disconnect after volume' && count > headerEnd + 1) {
      // Stop pulling HTTP chunks. Wait for disk and socket buffers to fill.
      await until('disk read-ahead while the client is paused', () => disk.bytesRead > count - headerEnd - 1);
      await until('backpressure to stop new file reads', async () => {
        await new Promise(resolve => setImmediate(resolve));
        expect(disk.bytesRead - (count - headerEnd - 1)).toBeLessThanOrEqual(512 * 1024);
        return inFlight === 0;
      });
      response.raw.res.destroy();
      break;
    }
  }
  await closed;
  await until('the actual archive descriptor to close', () => handle.fd === -1);
  await until('the download stop to settle', () => w.store.agentHold(id, 'download-stop') === undefined);
  await until('the route to hand back its reply', () => served.sent);
  expect(w.store.getAgent(id)?.state).toBe(end === 'finish' ? 'STOPPED' : 'RUNNING');
  expect((await w.provider.status(ref)).phase).toBe(end === 'finish' ? 'stopped' : 'running');
  if (end === 'finish') expect(disk.bytesRead).toBe(size);
  expect(buffered).not.toHaveBeenCalled();
  expect(existsSync(dirname(volume))).toBe(false);
  expect(largest).toBeLessThan(1024 * 1024);
  if (end === 'finish') {
    expect(count).toBe(Number(response.headers['content-length']));
    expect(headerEnd).toBeGreaterThan(0);
    expect(count - headerEnd - 1).toBe(size);
    expect(last).toBe(marker);
  } else expect(count).toBeLessThan(size);
});

it('removes a partially written download and restarts the source on a full disk', async () => {
  const { w, id, url } = await source();
  let volume!: string;
  w.provider.exportStateToFile = async (_ref, path) => {
    volume = path;
    await writeFile(path + '.part', 'unfinished', { mode: 0o600 });
    throw Object.assign(new Error('disk quota exceeded'), { code: 'EDQUOT' });
  };
  const response = await w.f.inject({ method: 'GET', url, headers: as() });
  expect(response.statusCode).toBeGreaterThanOrEqual(400);
  expect(response.body).toMatch(/disk is full.*free some space/i);
  expect(existsSync(dirname(volume))).toBe(false);
  expect(w.store.getAgent(id)?.state).toBe('RUNNING');
  expect(w.store.agentHold(id, 'download-stop')).toBeUndefined();
});

it('cancels a partial snapshot when the HTTP client leaves before the headers', async () => {
  const { w, id, url } = await source();
  let disconnect!: () => void;
  w.f.addHook('onRequest', async (_req, reply) => { disconnect = () => reply.raw.destroy(); });
  let partial!: string;
  w.provider.exportStateToFile = async (_ref, path, _portable, signal) => {
    partial = path + '.part';
    await writeFile(partial, 'unfinished', { mode: 0o600 });
    const aborted = new Promise<void>(resolve => signal!.addEventListener('abort', () => resolve(), { once: true }));
    disconnect();
    await aborted;
    signal!.throwIfAborted();
  };
  await expect(w.f.inject({ method: 'GET', url, headers: as() })).rejects.toThrow('before completion');
  await until('the interrupted download to restart its source', () => w.store.getAgent(id)?.state === 'RUNNING' && !w.store.agentHold(id, 'download-stop'));
  expect(existsSync(dirname(partial))).toBe(false);
});

it('checks staged bytes and cleans up truncated, long, interrupted and failed writes', async () => {
  const dbPath = isolatedDb();
  const root = moveCopyFolder(dbPath);
  const opts = { legacyLimit: 4, framedLimit: 2048, dbPath };
  const upload = (body: string) => readAgentUpload(Readable.from(Array.from(Buffer.concat([head(5), Buffer.from(body)]), b => Buffer.from([b]))), opts);
  const copy = await upload('12345') as UploadedCopy;
  expect(await readFile(copy.file, 'utf8')).toBe('12345');
  await copy.dispose();
  expect(readdirSync(root)).toEqual([]);
  await expect(upload('123')).rejects.toThrow('incomplete');
  expect(readdirSync(root)).toEqual([]);
  await expect(upload('123456')).rejects.toThrow('longer');
  expect(readdirSync(root)).toEqual([]);
  async function* interrupted() { yield head(5); yield Buffer.from('12'); throw Error('interrupted'); }
  await expect(readAgentUpload(interrupted(), opts)).rejects.toThrow('interrupted');
  expect(readdirSync(root)).toEqual([]);
  vi.mocked(open).mockImplementationOnce(async (...args) => {
    const h = await fs.open(...args);
    vi.spyOn(h, 'writeFile').mockRejectedValueOnce(Object.assign(Error('quota'), { code: 'EDQUOT' }));
    return h;
  });
  await expect(upload('12345')).rejects.toThrow(/disk is full/i);
  expect(readdirSync(root)).toEqual([]);
  await expect(readAgentUpload(Readable.from([Buffer.from('H'), Buffer.from('old')]), opts)).resolves.toEqual(Buffer.from('Hold'));
});

it.each([true, false])('counts the entire frame at the wire limit, declared = %s', async declared => {
  const dbPath = isolatedDb();
  const prefix = head(5);
  const framedLimit = prefix.length + 5;
  async function upload(ending: string, declaredBytes = ending.length) {
    return readAgentUpload(Readable.from([prefix, Buffer.from('1234'), Buffer.from(ending)]), {
      dbPath, legacyLimit: 32, framedLimit, contentLength: declared ? String(prefix.length + 4 + declaredBytes) : undefined,
    });
  }
  const copy = await upload('5') as UploadedCopy;
  expect(await readFile(copy.file, 'utf8')).toBe('12345');
  await copy.dispose();
  await expect(upload('56')).rejects.toMatchObject({ statusCode: 413, message: expect.stringContaining('HATCHABOT_FILE_MAX_MB') });
  if (declared) {
    await expect(upload('5', 2)).rejects.toMatchObject({ statusCode: 413 });
    await expect(upload('56', 1)).rejects.toMatchObject({ statusCode: 413 });
  }
  expect(readdirSync(moveCopyFolder(dbPath))).toEqual([]);
});

it('rejects unsupported or malformed manifests and oversized settings before creating a stage', async () => {
  const dbPath = isolatedDb();
  const opts = { dbPath, framedLimit: 2 * MAX_COPY_HEADER, legacyLimit: 32 };
  for (const invalid of [{ ...manifest, version: 2 }, { ...manifest, agent: {} }, { ...manifest, state: 'inline' }]) {
    await expect(readAgentUpload(Readable.from([head(1, invalid)]), opts)).rejects.toMatchObject({ statusCode: 400 });
    expect(existsSync(moveCopyFolder(dbPath))).toBe(false);
  }
  const settings = { ...manifest, agent: { ...manifest.agent, persona: 'a'.repeat(MAX_COPY_HEADER) } };
  await expect(readAgentUpload(Readable.from([head(1, settings)]), opts)).rejects.toMatchObject({ statusCode: 413 });
  expect(existsSync(moveCopyFolder(dbPath))).toBe(false);
  const provider = { exportStateToFile: async (_ref: string, path: string) => writeFile(path, 'x') };
  await expect(downloadFile(provider, 'ref', portable, settings, 0, undefined, dbPath)).rejects.toThrow('settings are too large');
});

it('assembles a valid fragmented header in bounded blocks', async () => {
  const dbPath = isolatedDb();
  const header = head(3, { ...manifest, padding: 'x'.repeat(192 * 1024) });
  async function* pieces() {
    for (let offset = 0; offset < header.length; offset += 37) yield header.subarray(offset, offset + 37);
    yield Buffer.from('abc');
  }
  const concat = vi.spyOn(Buffer, 'concat');
  const copy = await readAgentUpload(pieces(), { dbPath, legacyLimit: 32, framedLimit: header.length + 3 }) as UploadedCopy;
  expect(await readFile(copy.file, 'utf8')).toBe('abc');
  expect(concat.mock.calls.every(([blocks]) => blocks.length <= Math.ceil(header.length / (64 * 1024)))).toBe(true);
  await copy.dispose();
});

it('cleans an unclaimed stage when the import route refuses the request', async () => {
  const dbPath = isolatedDb(), root = moveCopyFolder(dbPath);
  vi.stubEnv('HATCHABOT_DB', dbPath);
  const target = await makeWorld();
  onTestFinished(() => target.f.close());
  const response = await target.f.inject({ method: 'POST', url: '/v1/agents/import?telegram=0',
    headers: { ...as(), 'content-type': 'application/octet-stream' }, payload: Buffer.concat([head(3), Buffer.from('abc')]) });
  expect(response.statusCode).toBe(400);
  expect(response.json().error).toContain('full copy');
  await until('unclaimed upload stage to be removed', () => readdirSync(root).length === 0);
});

it('startup removes abandoned stages only for the starting database', async () => {
  const dbPath = isolatedDb(), other = join(dirname(dbPath), 'second.sqlite');
  const stage = async (dbPath: string) => await readAgentUpload(Readable.from([head(3), Buffer.from('abc')]),
    { dbPath, framedLimit: 2048, legacyLimit: 32 }) as UploadedCopy;
  const abandoned = await stage(dbPath), active = await stage(other);
  expect(sweepMoveCopies(dbPath)).toBe(1);
  expect(existsSync(abandoned.file)).toBe(false);
  expect(await readFile(active.file, 'utf8')).toBe('abc');
  await active.dispose();
});

it('writes the legacy reader’s complete state at the allowance and frames one more byte', async () => {
  const dbPath = isolatedDb();
  const settings = { ...manifest, exportedAt: new Date().toISOString() };
  const allowance = stateAllowance(Buffer.byteLength(JSON.stringify(settings)));
  const zeros = Buffer.alloc(64 * 1024);
  for (const bytes of [allowance, allowance + 1]) {
    const provider = { exportStateToFile: async (_ref: string, path: string) => {
      const file = await fs.open(path, 'wx', 0o600);
      try { await file.write(Buffer.from([marker]), 0, 1, bytes - 1); }
      finally { await file.close(); }
    } };
    const copy = await downloadFile(provider, 'ref', portable, settings, allowance, undefined, dbPath);
    if (bytes === allowance) {
      const { state } = await unpackExport(await buffer(copy.data));
      expect(state?.length).toBe(bytes);
      expect(state!.at(-1)).toBe(marker);
      for (let pos = 0; pos < bytes - 1; pos += zeros.length) {
        const part = state!.subarray(pos, Math.min(pos + zeros.length, bytes - 1));
        expect(part.equals(zeros.subarray(0, part.length))).toBe(true);
      }
    } else {
      const upload = await readAgentUpload(copy.data, { dbPath, framedLimit: copy.length, legacyLimit: 4 }) as UploadedCopy;
      expect((await fs.stat(upload.file)).size).toBe(bytes);
      await upload.dispose();
    }
  }
});

it('preserves both restore outcomes when removal fails and leaves the files for startup', async () => {
  const dbPath = isolatedDb();
  vi.stubEnv('HATCHABOT_DB', dbPath);
  const target = await makeWorld();
  onTestFinished(() => target.f.close());
  const error = Object.assign(Error('fixture filesystem is read-only'), { code: 'EROFS' });
  vi.mocked(rm).mockRejectedValue(error);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const send = () => target.f.inject({ method: 'POST', url: '/v1/agents/restore',
    headers: { ...as(), 'content-type': 'application/octet-stream' }, payload: Buffer.concat([head(3), Buffer.from('abc')]) });
  const ok = await send();
  expect(ok.statusCode, ok.body).toBe(201);
  expect(target.store.getAgent(ok.json().id)?.state).toBe('RUNNING');
  const duplicate = await send();
  expect(duplicate.statusCode).toBe(400);
  expect(duplicate.json().error).toMatch(/slug.*already lives here/);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('cleanup failed'), expect.any(String), error);
  const root = moveCopyFolder(dbPath);
  for (const dir of readdirSync(root)) expect(await readFile(join(root, dir, 'state.tgz'), 'utf8')).toBe('abc');
  expect(sweepMoveCopies(dbPath)).toBe(2);
  expect(existsSync(root)).toBe(false);
});

it('streams an import with setup answers above the route buffer limit', async () => {
  const dbPath = isolatedDb();
  const { f, register, store, provider, secrets } = testWorld({ localOwner: 'user-owner' });
  store.insertAIProfile({ id: 'p1', ownerId: 'user-owner', name: 'AI', vendor: 'anthropic', kind: 'api_key',
    model: 'claude-opus-4-8', secretRef: 'ai/test', createdAt: 'now' });
  await secrets.put('ai/test', 'fixture credential');
  const bufferLimit = 1024;
  f.addHook('onRoute', route => { if (route.url === '/v1/agents/import') route.bodyLimit = bufferLimit; });
  await register({ dbPath });
  onTestFinished(() => f.close());
  const state = Buffer.alloc(16 * bufferLimit, marker);
  const headers = { ...as(), 'content-type': 'application/vnd.hatchabot.import' };
  const submit = (pieces: Buffer[]) => f.inject({ method: 'POST', url: '/v1/agents/import?wait=1', headers, payload: Readable.from(pieces) });
  const setup = Buffer.from('{"values":{"plant":"mint"}}\n');
  const buffered = await submit([setup, state]);
  expect(buffered.statusCode).toBe(413);
  const original = provider.importStateFromFile.bind(provider);
  vi.spyOn(provider, 'importStateFromFile').mockImplementation(async (ref, file, options) => {
    expect(dirname(dirname(file))).toBe(moveCopyFolder(dbPath));
    return original(ref, file, options);
  });
  const result = await submit([setup.subarray(0, 5), Buffer.concat([setup.subarray(5), head(state.length), state])]);
  expect(result.statusCode, result.body).toBe(201);
  expect(provider.stateStore.get(store.getAgent(result.json().id)!.runtimeRef!)?.equals(state)).toBe(true);
});

it.each([false, true])('enforces the configured total on an HTTP upload (chunked = %s)', async chunked => {
  vi.stubEnv('HATCHABOT_DB', isolatedDb());
  const target = await makeWorld();
  onTestFinished(() => target.f.close());
  const wireLimit = 1024 * 1024;
  const setup = Buffer.from('{"values":{}}\n');
  // At this boundary the decimal length occupies seven digits in either header.
  const bytes = wireLimit - setup.length - head(wireLimit).length;
  const prefix = Buffer.concat([setup, head(bytes)]);
  const state = Buffer.alloc(bytes, marker);
  expect(prefix.length + bytes).toBe(wireLimit);
  const send = (extra: number) => {
    const pieces = [prefix, state, Buffer.alloc(extra)];
    return target.f.inject({ method: 'POST', url: '/v1/agents/import?wait=1',
      headers: { ...as(), 'content-type': 'application/vnd.hatchabot.import' },
      payload: chunked ? Readable.from(pieces) : Buffer.concat(pieces) });
  };
  expect((await send(1)).statusCode).toBe(413);
  const ok = await send(0);
  expect(ok.statusCode, ok.body).toBe(201);
  const restored = target.store.getAgent(ok.json().id)!;
  expect(target.provider.stateStore.get(restored.runtimeRef!)?.equals(state)).toBe(true);
});

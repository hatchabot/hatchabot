import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { Store } from '../src/store/store.js';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { createConsoles } from '../src/orchestrator/console/consoles.js';
import { ControlUiCopies } from '../src/orchestrator/console/controlUiCopies.js';
import { imageFixture } from './helpers/controlUiImage.js';
import { until } from './helpers/until.js';

type Fixture = Awaited<ReturnType<typeof imageFixture>>;
const files = { 'index.html': '<html lang="en">Image fixture</html>', 'assets/app.js': '/* fixture */', 'assets/base.css': '/* style */' };

describe('the verified console copy', () => {
  it('publishes once per immutable image across concurrent readers and restarts', async () => {
    const f = await imageFixture(files);
    const copies = new ControlUiCopies(f.cache, f.digests);
    const [a, b] = await Promise.all([copies.get(f.imageId, f), copies.get(f.imageId, f)]);
    expect(a).toBe(b);
    expect(await a.read('assets/app.js')).toEqual(Buffer.from(files['assets/app.js']));
    expect(await a.read('../index.html')).toBeUndefined();
    expect(await a.read('assets/other.js')).toBeUndefined();
    const after = await new ControlUiCopies(f.cache, f.digests).get(f.imageId);
    expect(await after.read('index.html')).toEqual(Buffer.from(files['index.html']));
    expect(f.copyControlUi).toHaveBeenCalledTimes(1);
  });
  it('keeps two image IDs independent and exposes no published directory while extraction is in progress', async () => {
    const first = await imageFixture(files);
    const second = await imageFixture({ ...files, 'index.html': 'Second console' });
    const copies = new ControlUiCopies(first.cache, {
      get: id => first.digests.get(id),
      pin: (id, digest) => {
        expect(existsSync(join(first.cache, id.slice(7)))).toBe(false);
        first.digests.pin(id, digest);
      },
    });
    await copies.get(first.imageId, first);
    const copy = second.copyControlUi.getMockImplementation()!;
    let arrive!: () => void, release!: () => void;
    const reached = new Promise<void>(r => { arrive = r; });
    const held = new Promise<void>(r => { release = r; });
    second.copyControlUi.mockImplementation(async (id, dest) => {
      const rows = await copy(id, dest);
      arrive(); await held; return rows;
    });
    const building = copies.get(second.imageId, second);
    await reached;
    try {
      const reader = new ControlUiCopies(first.cache, first.digests);
      expect(await (await reader.get(first.imageId)).read('index.html')).toEqual(Buffer.from(files['index.html']));
      await expect(lstat(join(first.cache, second.imageId.slice(7)))).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(reader.get(second.imageId)).rejects.toThrow();
    } finally { release(); }
    expect(await (await building).read('index.html')).toEqual(Buffer.from('Second console'));
    expect(await (await copies.get(first.imageId)).read('index.html')).toEqual(Buffer.from(files['index.html']));
  });
  it('compares a consistent replacement cache to the image digest in the reopened database', async () => {
    const f = await imageFixture(files);
    const dbPath = join(f.root, 'fixture.sqlite');
    const db = new Database(dbPath);
    await new ControlUiCopies(f.cache, new Store(db).consoleImageDigests).get(f.imageId, f);
    db.close();
    const dest = join(f.cache, f.imageId.slice(7));
    const replacement = await imageFixture({ ...files, 'index.html': 'Different image fixture' });
    await rm(join(dest, 'ui'), { recursive: true });
    await writeFile(join(dest, 'inventory.json'), await replacement.copyControlUi(replacement.imageId, join(dest, 'ui')));
    const reopened = new Database(dbPath);
    onTestFinished(() => { reopened.close(); });
    await expect(new ControlUiCopies(f.cache, new Store(reopened).consoleImageDigests).get(f.imageId)).rejects.toThrow(/digest/);
  });
  it.each(['missing manifest', 'wrong hash', 'wrong size', 'unlisted asset', 'changed index', 'missing index', 'symlink', 'wrong generation'])(
    'discards the whole staging directory on %s', async problem => {
      const f = await imageFixture(files);
      const manifest = join(f.image, 'asset-manifest.json');
      if (problem === 'missing manifest') await rm(manifest);
      if (problem === 'changed index') await writeFile(join(f.image, 'index.html'), 'other');
      if (problem === 'missing index') await rm(join(f.image, 'index.html'));
      if (problem === 'symlink') {
        const sameBytes = join(f.root, 'matching-index');
        await writeFile(sameBytes, files['index.html']);
        await rm(join(f.image, 'index.html'));
        await symlink(sameBytes, join(f.image, 'index.html'));
      }
      if (['wrong hash', 'wrong size', 'unlisted asset', 'wrong generation'].includes(problem)) {
        const data = JSON.parse(await readFile(manifest, 'utf8'));
        if (problem === 'wrong hash') data.assets[0].sha256 = 'a'.repeat(64);
        if (problem === 'wrong size') data.assets[0].size++;
        if (problem === 'unlisted asset') data.assets.pop();
        data.generation = createHash('sha256').update(data.assets.map((asset: { path: string; size: number; sha256: string }) =>
          asset.path + '\0' + asset.size + '\0' + asset.sha256 + '\n').join('')).digest('hex');
        if (problem === 'wrong generation') data.generation = '0'.repeat(64);
        const body = JSON.stringify(data);
        await writeFile(manifest, body);
        // Both reads of the immutable image agree on this manifest. Its
        // claims about the bundled files must still be checked independently.
        const copy = f.copyControlUi.getMockImplementation()!;
        f.copyControlUi.mockImplementationOnce(async (id, dest) => {
          const entries = JSON.parse(await copy(id, dest)) as Array<{ path: string; size: number; sha256: string }>;
          const entry = entries.find(e => e.path === 'asset-manifest.json')!;
          entry.size = Buffer.byteLength(body);
          entry.sha256 = createHash('sha256').update(body).digest('hex');
          return JSON.stringify(entries);
        });
      }
      await expect(new ControlUiCopies(f.cache, f.digests).get(f.imageId, f)).rejects.toThrow();
      expect(await readdir(f.cache)).toEqual([]);
    });
  it('reclaims an interrupted copy while leaving another live staging tree alone', async () => {
    const f = await imageFixture(files);
    const live = `.copy-${process.pid}-ABC123`;
    await mkdir(join(f.cache, live), { recursive: true });
    await mkdir(join(f.cache, '.copy-2147483647-ABC123'));
    await new ControlUiCopies(f.cache, f.digests).get(f.imageId, f);
    expect((await readdir(f.cache)).sort()).toEqual([live, f.imageId.slice(7)].sort());
  });
  it('goes once no machine has its image, by name or on a container, and comes back when it is wanted again', async () => {
    const images = await Promise.all(['one', 'two', 'three', 'four', 'five'].map(n => imageFixture({ ...files, 'index.html': n })));
    const [first, onContainer, named, newest, last] = images as [Fixture, Fixture, Fixture, Fixture, Fixture];
    const { cache, digests } = first;
    const ids = (some: Fixture[]) => some.map(i => i.imageId.slice(7, 19)); // as Docker prints them
    let answer = async () => ids(images);
    const held = vi.fn(() => answer());
    const copies = new ControlUiCopies(cache, digests, undefined, held);
    const copied = async (image: Fixture, asked: number) => {
      const copy = await copies.get(image.imageId, image);
      await until('the machines to be asked', () => held.mock.calls.length === asked);
      return copy;
    };
    const left = async (...some: Fixture[]) => {
      const names = [...some.map(i => i.imageId.slice(7)), 'kept by hand'].sort().join();
      await until('only these to be left', async () => (await readdir(cache)).sort().join() === names);
    };
    await mkdir(join(cache, 'kept by hand'), { recursive: true });
    const page = await copied(first, 0); // the only one yet
    await copied(onContainer, 1);
    await copied(named, 2);
    // A machine that does not say what it has: nothing goes.
    answer = async () => { throw new Error('Docker did not answer.'); };
    await copied(newest, 3);
    await left(first, onContainer, named, newest);
    // The newest is on neither answer: it was copied just now.
    answer = async () => ids([onContainer, named]);
    await copied(last, 4);
    await left(onContainer, named, last);
    await expect(page.read('index.html')).rejects.toThrow();
    // Its image is back, for a rollback say.
    expect(await (await copies.get(first.imageId, first)).read('index.html')).toEqual(Buffer.from('one'));
    expect(first.copyControlUi).toHaveBeenCalledTimes(2);
  });
  it('asks this machine and every one with an agent which images they have', async () => {
    const [here, there, asleep, gone, last] = await Promise.all(['one', 'two', 'three', 'four', 'five'].map(n => imageFixture({ ...files, 'index.html': n }))) as [Fixture, Fixture, Fixture, Fixture, Fixture];
    const db = new Database(':memory:');
    onTestFinished(() => { db.close(); });
    const store = new Store(db);
    const machines = { h1: [here], h2: [there], h3: [asleep], h4: [gone] } as Record<string, Fixture[]>;
    for (const id of Object.keys(machines)) store.insertHost({ id, ownerId: 'user-owner', kind: id === 'h1' ? 'local' : 'remote', provider: 'mock', name: id, settings: {}, createdAt: 'now' } as never);
    store.insertAIProfile({ id: 'p1', ownerId: 'user-owner', name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' });
    for (const hostId of ['h2', 'h3']) store.insertAgent({ id: `on-${hostId}`, ownerId: 'user-owner', name: hostId, slug: hostId, state: 'STOPPED', aiProfileId: 'p1', hostId, runtimeRef: `mock://${hostId}`, persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now' });
    let up = false;
    const imagesInUse = vi.fn(async (id: string) => {
      if (id === 'h3' && !up) throw new Error('This machine does not answer.');
      return { containers: machines[id]!.map(i => ({ name: 'x', imageId: i.imageId.slice(7, 19), state: 'exited' })), tags: [] };
    });
    const { copies, stop } = createConsoles({
      store, consoleImageCacheRoot: here.cache, providerFor: id => ({ imagesInUse: () => imagesInUse(id) }) as never,
      trace: () => () => {}, warn: () => {}, ensureAwake: async a => a, cookieSignIn: () => true, signedInAs: () => undefined,
      publicGate: () => undefined, sessionOf: () => undefined, browserSweepEveryMs: 0,
    });
    onTestFinished(stop);
    const folders = async () => (await readdir(here.cache)).sort();
    const of = (...some: Fixture[]) => some.map(i => i.imageId.slice(7)).sort();
    for (const i of [here, there, asleep, gone]) await copies.get(i.imageId, i);
    await until('every machine to be asked', () => imagesInUse.mock.calls.length >= 9);
    expect(await folders()).toEqual(of(here, there, asleep, gone)); // one machine did not say
    up = true;
    await copies.get(last.imageId, last);
    await until('the copy of an image no machine with an agent has to go', async () => (await folders()).length === 4);
    expect(await folders()).toEqual(of(here, there, asleep, last));
    expect(new Set(imagesInUse.mock.calls.map(([id]) => id))).toEqual(new Set(['h1', 'h2', 'h3']));
  });
  it('retries the same image after a failed copy without a published partial result', async () => {
    const f = await imageFixture(files);
    const copies = new ControlUiCopies(f.cache, f.digests);
    f.copyControlUi.mockRejectedValueOnce(new Error('Fixture image unavailable'));
    await expect(copies.get(f.imageId, f)).rejects.toThrow();
    expect(await readdir(f.cache)).toEqual([]);
    expect(await (await copies.get(f.imageId, f)).read('index.html')).toEqual(Buffer.from(files['index.html']));
  });
  it('rechecks kept bytes when read and the whole inventory after restart', async () => {
    const f = await imageFixture(files);
    const copies = new ControlUiCopies(f.cache, f.digests);
    const copy = await copies.get(f.imageId, f);
    const file = join(f.cache, f.imageId.slice(7), 'ui', 'assets/app.js');
    expect((await lstat(file)).isFile()).toBe(true);
    await writeFile(file, '/* changed */');
    await expect(copy.read('assets/app.js')).rejects.toThrow();
    await expect(copies.get(f.imageId, f)).rejects.toThrow();
    await expect(new ControlUiCopies(f.cache, f.digests).get(f.imageId, f)).rejects.toThrow();
  });
});

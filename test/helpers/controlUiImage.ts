import { createHash, randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { onTestFinished, vi } from 'vitest';
import Database from 'better-sqlite3';
import { Store } from '../../src/store/store.js';
import type { MockProvider } from '../../src/providers/mockProvider.js';

export async function imageFixture(files: Record<string, string | Buffer>) {
  const root = await mkdtemp(join(tmpdir(), 'hatchabot-console-image-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const image = join(root, 'image'), cache = join(root, 'cache');
  const digest = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
  const imageId = 'sha256:' + digest(randomUUID());
  const entries = Object.entries(files).map(([path, s]) => ({ path, size: Buffer.byteLength(s), sha256: digest(s) }));
  const assets = entries.filter(e => e.path.startsWith('assets/'));
  const generation = digest(assets.map(e => e.path + '\0' + e.size + '\0' + e.sha256 + '\n').join(''));
  const manifest = JSON.stringify({ version: 1, generation, assets });
  entries.push({ path: 'asset-manifest.json', size: Buffer.byteLength(manifest), sha256: digest(manifest) });
  for (const [path, body] of Object.entries({ ...files, 'asset-manifest.json': manifest })) {
    await mkdir(dirname(join(image, path)), { recursive: true });
    await writeFile(join(image, path), body);
  }
  const copyControlUi = vi.fn(async (id: string, dest: string) => {
    if (id !== imageId) throw new Error('unknown fixture image');
    await cp(image, dest, { recursive: true });
    return JSON.stringify(entries);
  });
  const db = new Database(':memory:');
  onTestFinished(() => { db.close(); });
  const digests = new Store(db).consoleImageDigests;
  return { imageId, image, root, cache, copyControlUi, digests };
}

export async function installImageFixture(provider: MockProvider, files: Record<string, string | Buffer>) {
  const fixture = await imageFixture(files);
  const info = provider.info.bind(provider);
  vi.spyOn(provider, 'info').mockImplementation(async ref => ({ ...await info(ref), imageId: fixture.imageId }));
  Object.assign(provider.images!, { copyControlUi: fixture.copyControlUi });
  return fixture;
}

import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { processAlive } from '../../domain/processAlive.js';
import type { ImageBuilds } from '../../providers/provider.js';
import type { ConsoleImageDigests } from '../../store/consoleImageDigests.js';
import { trackedWork } from '../../util/appShutdown.js';
import { cachedReads } from '../../util/queues.js';

interface Entry { path: string; size: number; sha256: string }
export interface ControlUiCopy {
  digest(path: string): string | undefined;
  read(path: string): Promise<Buffer | undefined>;
}

const MANIFEST = 'asset-manifest.json';
const hash = (body: Buffer | string) => createHash('sha256').update(body).digest('hex');

function inventory(rows: unknown): Map<string, Entry> {
  if (!Array.isArray(rows) || !rows.length || rows.length > 8192) throw new Error('Invalid console file inventory.');
  const files = new Map<string, Entry>();
  let total = 0;
  for (const row of rows) {
    if (!row || typeof row.path !== 'string' || /[\\\x00-\x1f]/.test(row.path) ||
        row.path.split('/').some((s: string) => !s || s === '.' || s === '..') || files.has(row.path) ||
        !Number.isSafeInteger(row.size) || row.size < 0 || row.size > 64 * 1024 ** 2 ||
        typeof row.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(row.sha256)) throw new Error('Invalid console file entry.');
    files.set(row.path, row);
    total += row.size;
  }
  if (total > 512 * 1024 ** 2) throw new Error('Console inventory exceeds the size limit.');
  return files;
}

async function readVerified(root: string, entry: Entry): Promise<Buffer> {
  const file = join(root, entry.path);
  const stat = await lstat(file);
  if (!stat.isFile() || stat.size !== entry.size) throw new Error('Console file size or type changed.');
  const body = await readFile(file);
  if (hash(body) !== entry.sha256) throw new Error('Console file checksum changed.');
  return body;
}

/** Check both inventories and the exact set of ordinary files before publication
 * or reuse after restart. Only an inventory member can subsequently be served. */
async function verify(folder: string, expectedDigest: string): Promise<Map<string, Entry>> {
  const root = join(folder, 'ui');
  if (!(await lstat(root)).isDirectory()) throw new Error('Missing console directory.');
  const raw = await readFile(join(folder, 'inventory.json'));
  if (hash(raw) !== expectedDigest) throw new Error('Console inventory digest mismatch.');
  const files = inventory(JSON.parse(raw.toString('utf8')));
  if (!files.has('index.html') || !files.has(MANIFEST)) throw new Error('Incomplete console image.');
  const manifest = JSON.parse((await readVerified(root, files.get(MANIFEST)!)).toString('utf8'));
  const assets = inventory(manifest.assets);
  const generation = createHash('sha256');
  for (const asset of assets.values()) {
    const file = files.get(asset.path);
    if (!file || file.sha256 !== asset.sha256 || file.size !== asset.size) throw new Error('Console asset manifest mismatch.');
    generation.update(`${asset.path}\0${asset.size}\0${asset.sha256}\n`);
  }
  if (manifest.version !== 1 || generation.digest('hex') !== manifest.generation) throw new Error('Invalid console asset manifest.');
  const pending = new Set(files.keys());
  async function visit(dir: string) {
    for (const item of await readdir(join(root, dir), { withFileTypes: true })) {
      const path = dir ? dir + '/' + item.name : item.name;
      if (item.isDirectory()) { await visit(path); continue; }
      if (!item.isFile() || !pending.delete(path) || (path.startsWith('assets/') && !assets.has(path))) {
        throw new Error('Unexpected console image file.');
      }
      await readVerified(root, files.get(path)!);
    }
  }
  await visit('');
  if (pending.size) throw new Error('Missing console image file.');
  return files;
}

export class ControlUiCopies {
  readonly #verifiedCopies = cachedReads<ControlUiCopy>({ keepMs: Infinity });

  constructor(
    private readonly root: string,
    private readonly digests: Pick<ConsoleImageDigests, 'get' | 'pin'>,
    private readonly checkMounts?: () => Promise<void>,
    /** The images our machines have, named or on a container, by the start of their ids. Rejects when one does not say. */
    private readonly imagesHeld?: () => Promise<string[]>,
  ) {}

  async get(imageId: string, source?: Pick<ImageBuilds, 'copyControlUi'>): Promise<ControlUiCopy> {
    if (!/^sha256:[a-f0-9]{64}$/.test(imageId)) throw new Error('Missing console image ID.');
    const verified: Promise<ControlUiCopy> = this.#verifiedCopies.get(imageId, async () => {
      await this.checkMounts?.();
      const pinned = this.digests.get(imageId);
      const dest = join(this.root, imageId.slice(7));
      let entries: Map<string, Entry>;
      const present = await lstat(dest).catch((e: NodeJS.ErrnoException) => { if (e.code !== 'ENOENT') throw e; });
      if (present && !present.isDirectory()) throw new Error('Invalid console cache directory.');
      if (present && pinned) {
        entries = await verify(dest, pinned);
      } else {
        if (!source?.copyControlUi) throw new Error('The console image is unavailable.');
        await mkdir(this.root, { recursive: true, mode: 0o700 });
        // A service killed during extraction never publishes the partial tree.
        // Reclaim its staging space without touching another live copy.
        for (const name of await readdir(this.root)) {
          const pid = /^\.copy-([1-9]\d*)-[A-Za-z0-9]{6}$/.exec(name)?.[1];
          if (pid && !processAlive(Number(pid))) await rm(join(this.root, name), { recursive: true, force: true });
        }
        const temp = await mkdtemp(join(this.root, `.copy-${process.pid}-`));
        try {
          const expected = await source.copyControlUi(imageId, join(temp, 'ui'));
          await writeFile(join(temp, 'inventory.json'), expected, { flag: 'wx' });
          const digest = hash(expected);
          entries = await verify(temp, digest);
          this.digests.pin(imageId, digest);
          try { await rename(temp, dest); }
          catch (e) {
            if (!['EEXIST', 'ENOTEMPTY'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e;
            entries = await verify(dest, digest); // earlier copy or concurrent publication
          }
        } finally { await rm(temp, { recursive: true, force: true }); }
        // The folder grows here and nowhere else, by some 60 MB an image. A machine
        // that did not say what it has: they all stay, and the next new copy asks again.
        void trackedWork(() => this.#dropUnheld(imageId)).catch(() => {});
      }
      return {
        digest: path => entries.get(path)?.sha256,
        read: async path => {
          const entry = entries.get(path);
          if (!entry) return undefined;
          try { return await readVerified(join(dest, 'ui'), entry); }
          catch (err) {
            this.#verifiedCopies.forget(imageId, verified);
            throw err;
          }
        },
      };
    });
    return verified;
  }

  /** Remove the copies of images that no machine has any more. One wanted again after all is copied again. */
  async #dropUnheld(justCopied: string): Promise<void> {
    if (!this.imagesHeld) return;
    // Listed before the machines are asked: a copy made meanwhile is of an image they may not have named yet.
    const copies = (await readdir(this.root)).filter(name => /^[a-f0-9]{64}$/.test(name) && name !== justCopied.slice(7));
    if (!copies.length) return;
    const held = await this.imagesHeld();
    for (const name of copies.filter(c => !held.some(id => c.startsWith(id)))) {
      // Out of the way in one step, under the name an interrupted copy has: a reader finds all of it or none.
      const temp = await mkdtemp(join(this.root, `.copy-${process.pid}-`));
      try {
        await rename(join(this.root, name), join(temp, 'ui'));
        this.#verifiedCopies.forget('sha256:' + name);
      } catch { /* gone already, or it stays until the next new copy */ } finally { await rm(temp, { recursive: true, force: true }); }
    }
  }
}

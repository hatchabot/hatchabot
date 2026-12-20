import { readSetting } from '../../config/liveSettings.js';
import { createReadStream, createWriteStream, mkdirSync, mkdtempSync } from 'node:fs';
import { open, rm, stat } from 'node:fs/promises';
import { databasePath } from '../../envCompat.js';
import { moveCopyFolder } from '../../store/folderMark.js';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { DISK_FULL_COPY, isDiskFull, ProviderError, type PortableCopyConfig, type RuntimeProvider } from '../../providers/provider.js';
/** What a copy writes of transfer.ts's ExportManifest (a structural type, so this file does not import transfer.ts, which imports it). */
interface ExportManifest { state: string; exportedAt: string }

// Files that an older importer can read keep its gzipped JSON representation.
// A larger file starts with this tag, one line of JSON, then the exact tgz.
// The length catches a truncated upload before an import creates an agent.
const LARGE_COPY = Buffer.from('HATCHABOT/2\n');
// Upper bound for JSON held in memory, including a legacy file's inlined state.
export const MAX_COPY_JSON_BYTES = 256 * 1024 * 1024;
// The settings line has its own budget, independent of legacy inline volume data.
export const MAX_COPY_HEADER = 4 * 1024 * 1024;

function stageDirectory(dbPath = databasePath()) {
  const root = moveCopyFolder(dbPath);
  try {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    return mkdtempSync(join(root, 'copy-'));
  } catch (err) { throw copyError(err); }
}

// The boot sweep retries anything the filesystem refused to unlink.
async function removeStage(dir: string) {
  try { await rm(dir, { recursive: true, force: true }); }
  catch (err) { console.warn('Copy stage cleanup failed; startup will retry', dir, err); }
}

export function isLargeCopy(data: Buffer): boolean {
  return data.subarray(0, LARGE_COPY.length).equals(LARGE_COPY);
}

function copyError(err: unknown) {
  return isDiskFull(err) ? new ProviderError(DISK_FULL_COPY, DISK_FULL_COPY, { cause: err }) : err;
}

async function* legacyPieces(manifest: ExportManifest, file: string) {
  const { state: _state, ...settings } = manifest;
  yield JSON.stringify(settings).slice(0, -1) + ',"state":"';
  // Encode only whole triples until EOF. A short disk read need not end on
  // the highWaterMark, even when that is a multiple of three.
  let tail: Buffer = Buffer.alloc(0);
  for await (const piece of createReadStream(file, { highWaterMark: 3 * 64 * 1024 })) {
    const chunk = tail.length ? Buffer.concat([tail, piece]) : piece as Buffer;
    const end = chunk.length - chunk.length % 3;
    yield chunk.toString('base64', 0, end);
    tail = chunk.subarray(end);
  }
  yield tail.toString('base64') + '"}';
}

export async function downloadFile(provider: Pick<RuntimeProvider, 'exportStateToFile'>, ref: string, portable: PortableCopyConfig,
  manifest: ExportManifest, legacyAllowance: number, signal?: AbortSignal, dbPath?: string) {
  const dir = stageDirectory(dbPath);
  let handle;
  try {
    const volume = join(dir, 'state.tgz');
    await provider.exportStateToFile(ref, volume, portable, signal);
    signal?.throwIfAborted();
    const bytes = (await stat(volume)).size;
    manifest.exportedAt = new Date().toISOString();
    const file = join(dir, 'download');
    let prefix: Buffer | undefined;
    if (bytes <= legacyAllowance) {
      await pipeline(legacyPieces(manifest, volume), createGzip(), createWriteStream(file, { flags: 'wx', mode: 0o600 }), { signal });
    } else {
      const line = Buffer.from(JSON.stringify({ bytes, manifest }));
      if (line.length > MAX_COPY_HEADER) throw badUpload('Copy settings are too large.', 413);
      prefix = Buffer.concat([LARGE_COPY, line, Buffer.from('\n')]);
    }
    // Unlink before handing the open descriptor to HTTP. Closing the stream
    // frees the disk even if the response is refused, aborted or interrupted.
    handle = await open(prefix ? volume : file, 'r');
    const length = prefix ? prefix.length + bytes : (await handle.stat()).size;
    await removeStage(dir);
    const body = handle.createReadStream();
    if (!prefix) return { data: body, bytes, length };
    const header = prefix;
    const data = Readable.from((async function* () { yield header; yield* body; })(), { objectMode: false });
    data.once('close', () => body.destroy());
    return { data, bytes, length };
  } catch (err) {
    await handle?.close().catch(closeError => console.warn('Closing copy failed', closeError));
    await removeStage(dir);
    throw copyError(err);
  }
}

/** Only the parser can construct one. No path supplied in an upload is opened. */
export class UploadedCopy {
  constructor(readonly manifest: unknown, readonly file: string, readonly dispose: () => Promise<void>) {}
  claimed = false;
}

function badUpload(message: string, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

/** Copy fragments into fixed-size blocks. A fragmented line must neither
 * retain one Buffer per byte nor pin large input chunks through slices. */
class Blocks {
  private blocks: Buffer[] = [];
  length = 0;

  append(piece: Buffer) {
    const size = 64 * 1024;
    while (piece.length) {
      const offset = this.length % size;
      if (!offset) this.blocks.push(Buffer.allocUnsafe(size));
      const n = piece.copy(this.blocks[this.blocks.length - 1]!, offset);
      piece = piece.subarray(n);
      this.length += n;
    }
  }

  finish() { return Buffer.concat(this.blocks, this.length); }
}

export interface UploadOptions {
  legacyLimit: number;
  framedLimit: number;
  contentLength?: string;
  dbPath?: string;
  setup?: { maxBytes: number; read: (line: string) => void };
}

/** Allow gzip overhead on incompressible volumes. The provider checks expanded bytes. */
function maxStagedVolume(): number {
  const expanded = (Number(readSetting('HATCHABOT_IMPORT_MAX_GB')) || 8) * 2 ** 30;
  return Math.floor(expanded * 1.01) + 65536;
}

export async function readCopyUpload(stream: AsyncIterable<Buffer>, options: UploadOptions,
  validateManifest: (manifest: unknown) => void): Promise<UploadedCopy | Buffer> {
  const { legacyLimit, framedLimit, contentLength, setup } = options;
  const iterator = stream[Symbol.asyncIterator]();
  let chunk: Buffer = Buffer.alloc(0), received = 0;
  let limit = Math.max(framedLimit, legacyLimit);
  const tooLarge = () => badUpload(`This copy is larger than this machine accepts (the limit is ${Math.round(limit / 1048576)} MB: HATCHABOT_FILE_MAX_MB in .env, then restart Hatchabot).`, 413);
  function checkLimit() {
    if (Number(contentLength) > limit || received > limit) throw tooLarge();
  }
  checkLimit();
  async function next(): Promise<boolean> {
    while (!chunk.length) {
      const part = await iterator.next();
      if (part.done) return false;
      chunk = part.value;
      received += chunk.length;
      checkLimit();
    }
    return true;
  }
  async function line(max: number, overflow: Error, incomplete: Error) {
    const blocks = new Blocks();
    while (await next()) {
      const nl = chunk.indexOf(10);
      const n = nl < 0 ? chunk.length : nl;
      if (blocks.length + n > max) throw overflow;
      blocks.append(chunk.subarray(0, n));
      chunk = chunk.subarray(n + 1);
      if (nl >= 0) return blocks.finish().toString('utf8');
    }
    throw incomplete;
  }
  if (setup) {
    const malformed = badUpload('Malformed setup values.');
    setup.read(await line(setup.maxBytes - 1, malformed, malformed));
  }
  let matched = 0;
  while (matched < LARGE_COPY.length && await next()) {
    const n = Math.min(chunk.length, LARGE_COPY.length - matched);
    if (!chunk.subarray(0, n).equals(LARGE_COPY.subarray(matched, matched + n))) break;
    chunk = chunk.subarray(n);
    matched += n;
  }
  const framed = matched === LARGE_COPY.length;
  limit = framed ? framedLimit : legacyLimit;
  checkLimit();
  function checkLength(bytes: number) {
    if (contentLength !== undefined && Number(contentLength) !== bytes) throw badUpload('Request body size did not match Content-Length');
  }
  if (!framed) {
    const body = new Blocks();
    body.append(LARGE_COPY.subarray(0, matched));
    while (await next()) { body.append(chunk); chunk = Buffer.alloc(0); }
    checkLength(received);
    return body.finish();
  }

  const header = await line(MAX_COPY_HEADER, badUpload('Copy settings are too large.', 413), badUpload('The copy is incomplete.'));
  let meta;
  try { meta = JSON.parse(header); }
  catch { throw badUpload('The copy settings could not be read.'); }
  const bytes = meta?.bytes;
  if (!Number.isSafeInteger(bytes) || bytes <= 0 || meta.manifest?.state !== '') throw badUpload('Invalid copy header.');
  validateManifest(meta.manifest);
  if (bytes > maxStagedVolume()) throw badUpload('The archive exceeds this machine’s HATCHABOT_IMPORT_MAX_GB limit.', 413);
  const total = received - chunk.length + bytes;
  if (total > limit) throw tooLarge();
  checkLength(total);
  const dir = stageDirectory(options.dbPath);
  const file = join(dir, 'state.tgz');
  const dispose = () => removeStage(dir);
  try {
    const staged = await open(file, 'wx', 0o600);
    try {
      while (await next()) {
        if (received > total) throw badUpload('The copy is longer than its declared size.');
        await staged.writeFile(chunk);
        chunk = Buffer.alloc(0);
      }
      if (received !== total) throw badUpload('The copy is incomplete.');
    } finally { await staged.close(); }
    return new UploadedCopy(meta.manifest, file, dispose);
  } catch (err) {
    await dispose();
    throw copyError(err);
  }
}

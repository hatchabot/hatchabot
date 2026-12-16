import { consoleIdentityPattern } from '../../domain/consoleIdentityShape.js';

const blockSize = 64 * 1024;
const identity = new RegExp(consoleIdentityPattern.source, 'i');

/** Only the last block may have unused space. The number of retained buffers
 * depends on bytes received, even if every stream event carries one byte. */
export class ConsoleTextBlocks {
  private readonly blocks: Buffer[] = [];
  private used = blockSize;

  append(chunk: Buffer): void {
    let offset = 0;
    while (offset < chunk.length) {
      if (this.used === blockSize) {
        this.blocks.push(Buffer.allocUnsafe(blockSize));
        this.used = 0;
      }
      const copied = chunk.copy(this.blocks.at(-1)!, this.used, offset);
      this.used += copied;
      offset += copied;
    }
  }

  finish(): Buffer {
    const last = this.blocks.at(-1);
    if (last) this.blocks[this.blocks.length - 1] = last.subarray(0, this.used);
    return Buffer.concat(this.blocks);
  }
}

const signatures = [
  'ffd8ff', '89504e470d0a1a0a', '474946383761', '474946383961', // JPEG, PNG, GIF
  '255044462d', '504b0304', '504b0506', '504b0708', '1f8b08', // PDF, ZIP, gzip
].map(hex => Buffer.from(hex, 'hex'));

/** Eight leading bytes suffice for every signature we recognize. */
export function isConsoleBinary(bytes: Buffer): boolean {
  return signatures.some(sig => bytes.subarray(0, sig.length).equals(sig))
    || (bytes.length >= 8 && bytes[0] === 0 && bytes.toString('latin1', 4, 8) === 'ftyp');
}

/** NUL removal also preserves every contiguous single-byte match. Carry the
 * possible suffix across blocks, including blocks made entirely of NULs. */
export function identityInConsoleBytes(bytes: Buffer): boolean {
  let tail = '';
  for (let start = 0; start < bytes.length; start += blockSize) {
    const text = tail + bytes.toString('latin1', start, start + blockSize).replaceAll('\0', '');
    if (identity.test(text)) return true;
    tail = text.slice(-48);
  }
  return false;
}

/** Only commat and period among HTML's named references can contribute
 * characters to this particular address. Numeric references may spell any
 * of them. Decode for comparison only, never as markup for the browser. */
export function identityInConsoleMarkup(text: string): boolean {
  if (!text.includes('&')) return false;
  const decoded = text.replace(/&#(?:x([\da-f]+)|(\d+));?|&(commat|period);/gi, (_, hex, decimal, name) => {
    if (name) return name.toLowerCase() === 'commat' ? '@' : '.';
    const code = parseInt(hex ?? decimal, hex ? 16 : 10);
    return code < 128 ? String.fromCharCode(code) : '\ufffd';
  });
  return decoded !== text && identity.test(decoded);
}

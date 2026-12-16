import type { Readable } from 'node:stream';
import { SEED_OPTIONAL_MARK, SEED_STEP_MARK } from '../domain/seedOutput.js';

export interface SeedMarkers {
  warning(index: number): void;
  failed(label: string): void;
}

/** Drain one pipe until Docker exits. Never expose a partial capture that could split a credential. */
export function captureSeedOutput(stream: Readable, markers?: SeedMarkers): () => string {
  const limit = 64 * 1024;
  let bytes = 0, diagnostic = '';
  // Only a short, complete marker line matters. Discard an oversized line through its newline.
  let line: string | undefined = '';
  function finishLine() {
    if (line?.startsWith(SEED_OPTIONAL_MARK)) {
      const number = line.slice(SEED_OPTIONAL_MARK.length);
      if (/^\d{1,10}$/.test(number)) markers?.warning(Number(number));
    } else if (line?.startsWith(SEED_STEP_MARK)) {
      markers?.failed(line.slice(SEED_STEP_MARK.length));
    }
    line = '';
  }
  stream.setEncoding('utf8').on('data', (chunk: string) => {
    if (bytes <= limit) {
      bytes += Buffer.byteLength(chunk);
      diagnostic = bytes <= limit ? diagnostic + chunk : '[output omitted: seed output exceeded its capture limit]';
    }
    if (!markers) return;
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf('\n', start);
      const end = newline < 0 ? chunk.length : newline;
      line = line !== undefined && line.length + end - start <= SEED_STEP_MARK.length + 96 ? line + chunk.slice(start, end) : undefined;
      if (newline < 0) break;
      finishLine();
      start = newline + 1;
    }
  });
  stream.once('end', finishLine);
  return () => diagnostic;
}

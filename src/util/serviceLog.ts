import { write, writeSync } from 'node:fs';
import { hostname } from 'node:os';

type Refusal = NodeJS.ErrnoException;
type Disk = {
  write(fd: number, bytes: Buffer, offset: number, length: number, position: null, done: (err: Refusal | null, wrote: number) => void): void;
  writeSync(fd: number, bytes: Buffer): number;
};
/** The logger's lines on their way out. */
export interface LogOutput {
  write(line: string): void;
  /** The process ends: what still waits is written now, or let go. */
  last(): void;
}

const NEWLINE = 10;
const RETRY_MS = 100;
const LAST_TRIES = 10;
const nothing = Buffer.alloc(0);
/** Whoever reads the log is behind, and will take the line in a moment. */
const behind = (err: Refusal): boolean => err.code === 'EAGAIN' || err.code === 'EBUSY';
const linesIn = (bytes: Buffer): number => bytes.reduce((n, byte) => n + Number(byte === NEWLINE), 0);

/**
 * The log, in order: one write at a time, and the lines that come meanwhile
 * together in the next, as the logger's own output does it. That one ends the
 * process at the first line a full disk refuses, and at the end of the process
 * waits until there is room: on a Mac, where the log is a file beside the
 * database (scripts/launchd-plist.sh), the service neither answered nor
 * stopped (HB-2168). Here a line that cannot be written is let go, and a line
 * that says how many are missing goes before the next one that can be.
 */
export function logOutput(fd: number, disk: Disk = { write, writeSync }): LogOutput {
  let state: 'idle' | 'writing' | 'retrying' | 'closed' = 'idle';
  let waiting = '';
  let writing: Buffer = nothing;
  let lost = 0, why = '';
  /** What is being written says how many are lost. */
  let saying = false;
  /** The log ends in the first part of a line. */
  let cut = false;

  const take = (): Buffer => {
    saying = lost > 0;
    if (saying) {
      const line = JSON.stringify({ level: 40, time: Date.now(), pid: process.pid, hostname: hostname(), lost, err: why, msg: 'log.lines_lost' });
      return Buffer.from(`${cut ? '\n' : ''}${line}\n`);
    }
    const lines = Buffer.from(waiting);
    waiting = '';
    return lines;
  };
  const wrote = (bytes: number): void => {
    if (bytes) cut = writing[bytes - 1] !== NEWLINE;
    writing = writing.subarray(bytes);
    if (!writing.length && saying) lost = 0;
  };
  const send = (): void => {
    state = 'writing';
    disk.write(fd, writing, 0, writing.length, null, (err, bytes) => {
      if (err && behind(err)) { state = 'retrying'; setTimeout(send, RETRY_MS).unref(); return; }
      if (err) {
        // EPIPE: nobody reads it any more, and nobody will.
        state = err.code === 'EPIPE' ? 'closed' : 'idle';
        lost += (saying ? 0 : linesIn(writing)) + linesIn(Buffer.from(waiting));
        why = err.code ?? err.message;
        waiting = ''; writing = nothing;
        return;
      }
      wrote(bytes);
      if (writing.length) return send();
      state = 'idle';
      next();
    });
  };
  const next = (): void => {
    if (state !== 'idle' || !waiting) return;
    writing = take();
    send();
  };

  return {
    write(line) {
      if (state === 'closed') return;
      waiting += line;
      next();
    },
    last() {
      if (state === 'closed') return;
      // Node finishes the write under way before the process is gone.
      if (state === 'writing') { writing = nothing; lost = 0; }
      for (let tries = 0; writing.length || waiting || lost;) {
        if (!writing.length) writing = take();
        try { wrote(disk.writeSync(fd, writing)); tries = 0; } catch (err) {
          if (!behind(err as Refusal) || ++tries > LAST_TRIES) return;
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RETRY_MS);
        }
      }
    },
  };
}

let output: LogOutput | undefined;
/**
 * The service's log: the standard output of its process. What the console
 * says (`console.warn`) goes there by Node's own streams, and the listeners
 * let go of a line those cannot write. With only the TypeScript loader's,
 * which pass the error on, the first such line on a full disk ended the
 * service.
 */
export function serviceLog(): LogOutput {
  if (!output) {
    output = logOutput(1);
    process.once('exit', output.last);
    for (const stream of [process.stdout, process.stderr]) stream.on('error', () => {});
  }
  return output;
}

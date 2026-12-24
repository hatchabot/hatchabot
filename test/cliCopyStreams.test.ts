import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { chmodSync, closeSync, constants, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, truncateSync, writeFileSync, writeSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fixtureShell } from './helpers/scriptEnv.js';
import { open, watch } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { gzipSync } from 'node:zlib';
import { main } from '../src/cli.js';

let home: string, file: string;
const agent = { id: 'agent-test', name: 'Kitchen', slug: 'kitchen', state: 'RUNNING' };
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'hb-copy-stream-'));
  file = join(home, 'copy.hatchabot');
  vi.stubEnv('HOME', home);
  vi.stubEnv('TMPDIR', home);
  vi.stubEnv('HATCHABOT_TOKEN', 'made-up');
  vi.stubEnv('HATCHABOT_URL', 'http://fixture.invalid');
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rmSync(home, { recursive: true, force: true });
});

function server(transfer: (url: URL, init: RequestInit) => Promise<Response> | Response) {
  vi.stubGlobal('fetch', (address: string, init: RequestInit) => {
    const url = new URL(address);
    if (url.pathname === '/v1/config') return Response.json({ authMode: 'accounts' });
    if (url.pathname === '/v1/agents') return Response.json([agent]);
    return transfer(url, init);
  });
}

// Finish the response only once its prefix has actually reached the staging
// file. Even a collector that uses an async iterator cannot satisfy this.
function stagedResponse(finish: (part: string) => void = () => {}) {
  const events = watch(home);
  return new Response(Readable.toWeb(Readable.from((async function* () {
    try {
      yield Buffer.from('first');
      for await (const { filename } of events) {
        if (!filename?.endsWith('.part')) continue;
        const part = join(home, filename);
        if (readFileSync(part, 'utf8') !== 'first') continue;
        finish(part);
        yield Buffer.from('last');
        return;
      }
    } finally { await events.return?.(); }
  })())) as never);
}

it('download writes the response prefix to disk before the server releases its tail', async () => {
  server(() => stagedResponse());
  await main(['download', agent.name, '-o', file]);
  expect(readFileSync(file, 'utf8')).toBe('firstlast');
  expect(statSync(file).mode & 0o777).toBe(0o600);
});

it.each(['partial status', 'body error', 'replaced part', 'resized part'])('preserves the previous complete backup on %s', async fault => {
  writeFileSync(file, 'previous complete copy');
  server(() => fault === 'partial status'
    ? new Response('first', { status: 206, headers: { 'content-range': 'bytes 0-4/9' } })
    : stagedResponse(part => {
      if (fault === 'body error') throw Error('response interrupted');
      if (fault === 'resized part') truncateSync(part, 32);
      if (fault === 'replaced part') {
        renameSync(part, part + '.moved');
        writeFileSync(part, 'different'); // same length as the completed body
      }
    }));
  await expect(main(['download', agent.name, '-o', file])).rejects.toThrow(
    fault === 'partial status' ? /206/ : fault === 'body error' ? /interrupted/ : /staged download changed/);
  expect(readFileSync(file, 'utf8')).toBe('previous complete copy');
  expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining('backed up'));
});

it.skipIf(process.getuid?.() === 0)('refuses a non-replaceable backup before requesting the archive', async () => {
  const folder = join(home, 'read-only'), out = join(folder, 'copy');
  mkdirSync(folder);
  writeFileSync(out, 'previous backup', { mode: 0o644 });
  const backup = vi.fn(() => new Response('new copy'));
  server(backup);
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(process, 'exit').mockImplementation(() => { throw Error('CLI exited'); });
  chmodSync(folder, 0o555);
  try {
    await expect(main(['download', agent.name, '-o', out])).rejects.toThrow('CLI exited');
    expect(error).toHaveBeenCalledWith(expect.stringContaining('nothing was stopped'));
    expect(backup).not.toHaveBeenCalled();
    expect(readFileSync(out, 'utf8')).toBe('previous backup');
    expect(statSync(out).mode & 0o777).toBe(0o644);
  } finally { chmodSync(folder, 0o700); }
});

it.each(['restore', 'import'])('%s streams file bytes again from the start on an image-choice retry', async command => {
  const bytes = Buffer.concat(Array.from({ length: 16 }, (_, i) => Buffer.alloc(64 * 1024, i + 1)));
  const values = { style: 'calm' };
  const expected = command === 'restore' ? bytes : Buffer.concat([Buffer.from(JSON.stringify({ values }) + '\n'), bytes]);
  writeFileSync(file, bytes);
  vi.spyOn(process, 'stdin', 'get').mockReturnValue(Object.assign(Readable.from(['y\n']), { isTTY: true }) as never);
  const choices: Array<string | null> = [];
  server(async (url, init) => {
    expect(url.pathname).toBe('/v1/agents/' + command);
    expect(init.body).toBeInstanceOf(Readable);
    expect(init.duplex).toBe('half');
    const chunks: Buffer[] = [];
    for await (const chunk of init.body as Readable) chunks.push(chunk);
    expect(Buffer.concat(chunks).equals(expected)).toBe(true);
    expect(new Headers(init.headers).get('content-length')).toBe(String(expected.length));
    choices.push(url.searchParams.get('image'));
    if (choices.length === 1) {
      writeFileSync(file + '.next', Buffer.alloc(bytes.length, 37));
      renameSync(file + '.next', file);
      return Response.json({ code: 'image_decision', error: 'Choose an image' }, { status: 409 });
    }
    return Response.json(agent);
  });
  await main([command, file, ...(command === 'import' ? ['--values', JSON.stringify(values)] : [])]);
  expect(choices).toEqual([null, 'drop']);
  expect(readdirSync(home)).toEqual(['copy.hatchabot']);
});

it.each(['restore', 'import'])('%s delivers archive bytes before the last disk chunk is available', async command => {
  const first = Buffer.alloc(256 * 1024, 1), last = Buffer.alloc(64 * 1024, 2);
  writeFileSync(file, Buffer.concat([first, Buffer.alloc(last.length)]));
  const prefix = command === 'import' ? Buffer.from('{"values":{"style":"calm"}}\n') : Buffer.alloc(0);
  server(async (_url, init) => {
    const chunks: Buffer[] = [];
    let received = 0;
    for await (const chunk of init.body as Readable) {
      chunks.push(chunk);
      const before = received;
      received += chunk.length;
      if (before <= prefix.length && received > prefix.length) {
        // Release the real suffix on disk at the HTTP boundary. A sender that
        // preloaded the copy and sliced it into chunks will still send zeros.
        const dir = readdirSync(home).find(name => name.startsWith('hatchabot-upload-'))!;
        const copy = join(home, dir, 'copy');
        expect(statSync(join(home, dir)).mode & 0o077).toBe(0);
        expect(statSync(copy).mode & 0o077).toBe(0);
        const fd = openSync(copy, 'r+');
        try { writeSync(fd, last, 0, last.length, first.length); } finally { closeSync(fd); }
      }
    }
    expect(Buffer.concat(chunks).equals(Buffer.concat([prefix, first, last]))).toBe(true);
    return Response.json(agent);
  });
  await main([command, file, ...(command === 'import' ? ['--values', '{"style":"calm"}'] : [])]);
});

it.each(['file', 'fifo'])('interactive import of a %s reads the input once for setup and upload', async kind => {
  const bytes = gzipSync(JSON.stringify({ version: 1, name: 'Kitchen'.padEnd(80), format: 'hatchabot-template', parameters: [{ key: 'style', label: 'Style' }] }));
  let feed: Promise<void> | undefined;
  if (kind === 'fifo') {
    execFileSync('mkfifo', [file], fixtureShell(home, ['mkfifo']));
    feed = open(file, 'w').then(async writer => {
      try {
        rmSync(file); // a second open by pathname cannot read this FIFO
        const split = Math.floor(bytes.length / 2), prefix = bytes.subarray(0, split);
        await writer.writeFile(prefix);
        // The source stays open until its first bytes reach the private copy.
        // Reading the whole source before staging cannot advance this writer.
        const dir = readdirSync(home).find(name => name.startsWith('hatchabot-upload-'))!;
        await vi.waitFor(() => expect(readFileSync(join(home, dir, 'copy'))).toEqual(prefix));
        await writer.writeFile(bytes.subarray(split));
      } finally { await writer.close(); }
    });
  } else writeFileSync(file, bytes);
  vi.spyOn(process, 'stdin', 'get').mockReturnValue(Object.assign(Readable.from(['calm\n']), { isTTY: true }) as never);
  server(async (_url, init) => {
    const chunks: Buffer[] = [];
    for await (const chunk of init.body as Readable) chunks.push(chunk);
    expect(Buffer.concat(chunks)).toEqual(Buffer.concat([Buffer.from('{"values":{"style":"calm"}}\n'), bytes]));
    return Response.json(agent);
  });
  await Promise.all([main(['import', file]), feed]);
});

it('a named pipe receives no prefix when the response fails', async () => {
  execFileSync('mkfifo', [file], fixtureShell(home, ['mkfifo']));
  const reader = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    server(() => stagedResponse(() => { throw Error('response interrupted'); }));
    await expect(main(['download', agent.name, '-o', file])).rejects.toThrow(/interrupted/);
    expect(readSync(reader, Buffer.alloc(16), 0, 16, null)).toBe(0);
    expect(statSync(file).isFIFO()).toBe(true);
    expect(readdirSync(home).filter(name => name.endsWith('.part'))).toEqual([]);
  } finally { closeSync(reader); }
});

it.each([true, false])('writes only complete archive bytes to stdout (complete: %s)', async complete => {
  const output: Buffer[] = [];
  const status = vi.spyOn(console, 'error').mockImplementation(() => {});
  const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk, encoding, callback) => {
    output.push(Buffer.from(chunk));
    const done: unknown = callback ?? encoding;
    if (typeof done === 'function') done();
    return true;
  });
  try {
    server(() => stagedResponse(() => {
      expect(output).toEqual([]);
      if (!complete) throw Error('response interrupted');
    }));
    const download = main(['download', agent.name, '-o', '/dev/stdout']);
    if (complete) {
      await download;
      expect(status).toHaveBeenCalledWith('backed up to /dev/stdout');
    } else await expect(download).rejects.toThrow(/interrupted/);
    expect(console.log).not.toHaveBeenCalled();
    expect(Buffer.concat(output).toString()).toBe(complete ? 'firstlast' : '');
    expect(readdirSync(home)).toEqual([]);
  } finally { write.mockRestore(); }
});

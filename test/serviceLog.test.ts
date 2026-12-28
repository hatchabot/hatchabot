import { spawn, type StdioOptions } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { get } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import Fastify from 'fastify';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { logOutput } from '../src/util/serviceLog.js';
import { freePort } from './helpers/ports.js';
import { fixtureBin, scriptEnv } from './helpers/scriptEnv.js';

/** The service's log (src/util/serviceLog.ts): in order, and never a reason for the service to stop or to stay. */

type Answer = number | string;
/** A disk that answers each write when told to: with how many bytes it took, or an error's code. */
function disk() {
  let text = '';
  const asked: Array<(answer?: Answer) => void> = [];
  const refusal = (code: string) => Object.assign(new Error(code), { code });
  const now: Answer[] = [];
  const syncWrite = vi.fn((_fd: number, bytes: Buffer): number => {
    const answer = now.shift() ?? bytes.length;
    if (typeof answer === 'string') throw refusal(answer);
    text += bytes.toString('utf8', 0, answer);
    return answer;
  });
  const io = {
    write: (_fd: number, bytes: Buffer, offset: number, length: number, _at: null, done: (err: Error | null, n: number) => void) => {
      asked.push((answer = length) => {
        if (typeof answer === 'string') return done(refusal(answer), 0);
        text += bytes.toString('utf8', offset, offset + answer);
        done(null, answer);
      });
    },
    writeSync: syncWrite,
  };
  return {
    io, now, syncWrite,
    text: () => text,
    /** The write under way answers; more than one, one after the other. */
    answers(...answers: Array<Answer | undefined>) { for (const answer of answers) asked.shift()!(answer); },
    pending: () => asked.length,
  };
}
const missing = (text: string) => text.split('\n').filter((l) => l.includes('log.lines_lost')).map((l) => { const { lost, err } = JSON.parse(l); return { lost, err }; });
const kept = (text: string) => text.split('\n').filter((l) => l && !l.includes('log.lines_lost'));

describe('the lines of the log', () => {
  it('go out in order, one write at a time, a part of a line continued', () => {
    const d = disk(), log = logOutput(1, d.io);
    log.write('one\n'); log.write('two\n'); log.write('three\n');
    expect(d.pending()).toBe(1);
    d.answers(2, undefined);
    expect([d.text(), d.pending()]).toEqual(['one\n', 1]);
    log.write('four\n');
    d.answers(undefined, undefined);
    expect([d.text(), d.pending()]).toEqual(['one\ntwo\nthree\nfour\n', 0]);
  });

  it('are let go while the disk is full, and counted before the next that is written', () => {
    const d = disk(), log = logOutput(1, d.io);
    log.write('one\n'); log.write('two\n'); log.write('three\n');
    d.answers('ENOSPC'); // the first, with the two behind it
    log.write('four\n'); d.answers('ENOSPC');
    expect([d.text(), d.pending()]).toEqual(['', 0]);
    log.write('five\n'); d.answers(undefined, undefined);
    expect(missing(d.text())).toEqual([{ lost: 4, err: 'ENOSPC' }]);
    expect(d.text()).toMatch(/log\.lines_lost"\}\nfive\n$/);
    log.write('six\n'); d.answers(undefined);
    expect([kept(d.text()), missing(d.text()).length]).toEqual([['five', 'six'], 1]);
  });

  it('a line cut off by the full disk counts as lost, and what follows starts a new line', () => {
    const d = disk(), log = logOutput(1, d.io);
    log.write('one\n'); log.write('two\nthree\n');
    d.answers(undefined, 6, 'EDQUOT');
    expect(d.text()).toBe('one\ntwo\nth');
    log.write('four\n');
    d.answers(5, 'EDQUOT'); // the count is cut off too
    log.write('five\n');
    d.answers(undefined, undefined);
    expect(missing(d.text())).toEqual([{ lost: 2, err: 'EDQUOT' }]);
    expect(kept(d.text()).at(0)).toBe('one');
    expect(d.text()).toMatch(/\n\{"level":40[^\n]*\}\nfive\n$/);
  });

  it('the line that counts them is one of the logger\'s own', () => {
    let own = '';
    Fastify({ logger: { stream: { write: (line: string) => { own = line; } } } }).log.warn({ lost: 1, err: 'ENOSPC' }, 'log.lines_lost');
    const d = disk(), log = logOutput(1, d.io);
    log.write('one\n'); d.answers('ENOSPC');
    log.write('two\n'); d.answers(undefined);
    const steady = (line: string) => ({ ...JSON.parse(line), time: 0 });
    expect(steady(d.text().split('\n')[0]!)).toEqual(steady(own));
    expect(Object.keys(JSON.parse(d.text().split('\n')[0]!))).toEqual(Object.keys(JSON.parse(own)));
  });

  it('wait for a reader that is behind, and are dropped for good once nobody reads', () => {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    const d = disk(), log = logOutput(1, d.io);
    log.write('one\n'); d.answers('EAGAIN'); log.write('two\n');
    expect(d.pending()).toBe(0);
    vi.advanceTimersToNextTimer();
    d.answers(undefined, undefined);
    expect(d.text()).toBe('one\ntwo\n');
    log.write('three\n'); d.answers('EPIPE');
    log.write('four\n'); log.last();
    expect([d.pending(), d.syncWrite.mock.calls.length, vi.getTimerCount()]).toEqual([0, 0, 0]);
  });

  it('that wait as the process ends are written at once, or let go: a full disk is asked once, a reader that is behind for a moment', () => {
    const d = disk(), log = logOutput(1, d.io);
    log.write('one\n'); log.write('two\n'); log.write('three\n');
    d.now.push(5, 'EAGAIN'); // a part of them, then a reader that is behind once
    log.last(); // "one" is under way: Node finishes it
    expect(d.text()).toBe('two\nthree\n');

    // Behind more often than anybody waits for in a row, and reading all the same: it gets every line.
    const wait = vi.spyOn(Atomics, 'wait').mockReturnValue('timed-out');
    onTestFinished(() => { wait.mockRestore(); });
    const slow = disk(), read = logOutput(1, slow.io);
    read.write('one\n'); read.write('two\nthree\n');
    for (let i = 0; i < 4; i++) slow.now.push('EAGAIN', 'EAGAIN', 'EAGAIN', 'EAGAIN', 1);
    read.last();
    expect(slow.text()).toBe('two\nthree\n');
    const stuck = disk(), unread = logOutput(1, stuck.io);
    unread.write('one\n'); unread.write('two\n');
    stuck.now.push(...Array<Answer>(50).fill('EAGAIN'));
    unread.last();
    expect([stuck.syncWrite.mock.calls.length, stuck.text()]).toEqual([11, '']);

    const full = disk(), refused = logOutput(1, full.io);
    refused.write('one\n'); refused.write('two\n');
    full.now.push('ENOSPC');
    refused.last();
    expect([full.syncWrite.mock.calls.length, full.text()]).toEqual([1, '']);

    const again = disk(), room = logOutput(1, again.io);
    room.write('one\n'); again.answers('ENOSPC');
    room.last();
    expect(missing(again.text())).toEqual([{ lost: 1, err: 'ENOSPC' }]);
  });
});

const repo = resolve('.');
const module = (path: string) => JSON.stringify(pathToFileURL(join(repo, path)).href);
/** Node running this program in a temp HOME, with an empty PATH and the outputs given. */
function run(program: string, stdio: StdioOptions, home: string, env: Record<string, string> = {}) {
  writeFileSync(join(home, 'program.mts'), program);
  return spawn(process.execPath, ['--import', join(repo, 'node_modules/tsx/dist/loader.mjs'), join(home, 'program.mts')],
    { cwd: repo, stdio, env: scriptEnv(home, fixtureBin(home), env) });
}
const tempHome = () => {
  const home = mkdtempSync(join(tmpdir(), 'hb-service-log-'));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  return home;
};

it('a crash leaves the lines logged just before it', async () => {
  const home = tempHome(), path = join(home, 'service.log'), log = openSync(path, 'a');
  const child = run(`
    const { serviceLog } = await import(${module('src/util/serviceLog.ts')});
    for (let i = 1; i <= 500; i++) serviceLog().write('line ' + i + '\\n');
    throw new Error('Fixture crash');
  `, ['ignore', log, 'ignore'], home);
  closeSync(log);
  expect(await once(child, 'close', { signal: AbortSignal.timeout(20_000) })).toEqual([1, null]);
  // The first is on its way as the process ends, so it may come after the rest.
  const number = (line: string) => Number(line.slice(5));
  expect(readFileSync(path, 'utf8').trimEnd().split('\n').map(number).sort((a, b) => a - b)).toEqual(Array.from({ length: 500 }, (_, i) => i + 1));
}, 30_000);

/** /dev/full answers each write as a full disk does. */
it.runIf(existsSync('/dev/full')).each(['/dev/null', '/dev/full'])('the service starts, answers and stops with its log on %s', async (log) => {
  const home = tempHome(), out = openSync(log, 'a');
  const child = run(`
    const { start } = await import(${module('src/index.ts')});
    const { MockProvider } = await import(${module('src/providers/mockProvider.ts')});
    globalThis.fetch = async () => { throw new Error('Fixture has no network transport'); };
    // What the console says goes by Node's own streams: one line before there is a log, as the store's are, and two after.
    let early = false;
    const now = () => { if (!early) { early = true; console.warn('Fixture note'); } return Date.now(); };
    const started = await start({ port: 0, now, createProviders: () => new Map([['local-docker', new MockProvider()]]) });
    if (!early) throw new Error('Nothing was said before there was a log');
    for (const say of [console.log, console.warn]) { say('Fixture note'); await new Promise(setImmediate); }
    process.send(started.app.server.address().port);
  `, ['ignore', out, out, 'ipc'], home, {
    HATCHABOT_DB: join(home, 'fixture.sqlite'), HATCHABOT_ENV_FILE: join(home, 'service-settings'), HATCHABOT_BACKUP_DIR: join(home, 'backups'),
    HATCHABOT_SECRET_KEY: 'fixture passphrase', HATCHABOT_AUTH: 'password', HATCHABOT_BIND: '127.0.0.1', HATCHABOT_DOCKER_DESKTOP: '0',
    HATCHABOT_OPS_PORT: '0', HATCHABOT_PROXY_PORT: String(await freePort()), HATCHABOT_TAILSCALE_BIN: join(home, 'bin/none'),
  });
  closeSync(out);
  const closed = once(child, 'close');
  try {
    const [port] = await Promise.race([
      once(child, 'message', { signal: AbortSignal.timeout(30_000) }),
      closed.then(([code, signal]) => { throw new Error(`The service ended (${code ?? signal}) before it listened`); }),
    ]);
    for (let i = 0; i < 3; i++) {
      const request = get({ host: '127.0.0.1', port, path: '/healthz', agent: false, signal: AbortSignal.timeout(10_000) });
      const [answer] = await once(request, 'response');
      answer.resume();
      expect(answer.statusCode).toBe(200);
    }
    child.kill('SIGTERM');
    const late = AbortSignal.timeout(20_000);
    await Promise.race([closed, once(late, 'abort').then(() => { throw new Error('The service had not stopped 20 s after SIGTERM'); })]);
  } finally { child.kill('SIGKILL'); await closed; }
}, 90_000);

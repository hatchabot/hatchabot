import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, closeSync, constants, existsSync, mkdirSync, openSync, readFileSync, readSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Store } from '../src/store/store.js';
import { createRuntimeImages, type RuntimeImages } from '../src/orchestrator/machines/runtimeImages.js';
import { beginOperation, newBootForTests } from '../src/orchestrator/coordination/operations.js';
import { pathEntry, readerHome, shellWord } from './helpers/scriptEnv.js';
import { until } from './helpers/until.js';
import { quietOperations, withQuietOperations } from './helpers/quietOperations.js';
import { envSettings } from '../src/config/envCatalog.js';
import { setLiveSetting } from '../src/config/liveSettings.js';

/**
 * The base build's log (HB-0878). It could not be opened (a directory at its
 * name, a full or read-only disk), and the write stream's error, with no
 * listener, ended the whole process. Now it fails the build, says why, and
 * starts no script; a log that fails part-way stops the script first.
 *
 * The build runs `bash scripts/build-runtime-image.sh`. Here `bash` is a shim
 * on a PATH of its own, so no real build script runs.
 */

let dir: string;
let path: string | undefined;
let images: RuntimeImages;
let told: string[];

/** A program's full path: the shim runs on a PATH that has only itself. */
const tool = (name: string) => ['/usr/bin', '/bin'].map((d) => join(d, name)).find((p) => existsSync(p)) ?? name;

function shim(body: string): void {
  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'bash'), `#!/bin/sh\n${body}\n`);
  chmodSync(join(bin, 'bash'), 0o755);
}

const logPath = () => join(dir, 'data', 'derived-builds', '_base.log');

/**
 * The build's outcome, once it has ended. How soon is not the check (a loaded machine stretches it, HB-1631): a build
 * that does not end when it should (a log failed under a script that prints for ever, a part that holds its output a
 * minute) fails here, at 25 s, saying so.
 */
async function settled(ms = 25_000): Promise<ReturnType<RuntimeImages['baseBuildNow']>> {
  await until('the base build to end', () => !images.baseBuildNow().running, { ms });
  return images.baseBuildNow();
}
/**
 * The log's grace in these tests: past every wait here, so an outcome comes from the log's end (its close, or its
 * error), never from the grace running out. With `out.end(byExitCode)` made `out.end()`, every build here ended at
 * the default grace of 10 s, inside settled's wait, and passed (HB-1631 review). test/buildLog.test.ts holds the
 * grace itself to the time it is given.
 */
const GRACE_PAST_EVERY_WAIT = 60 * 60_000;
/**
 * The wait for a build that was stopped (its time limit, the service) to end, and for what it ran to be gone: its
 * processes are killed, so well inside the test's own 30 s, and far short of the two minutes its hung part would
 * live, so a part not killed fails this wait by name, not the test's timeout (HB-1631 review).
 */
const STOPPED_MS = 10_000;
/** Gone, once its parent's end has let it be reaped (a zombie still answers a signal). */
const gone = (pid: number) => { try { process.kill(pid, 0); return false; } catch { return true; } };
/** The pid a shim wrote to `file`, once it has. */
const pidIn = async (file: string) => Number(await until(`the shim to write its pid to ${file}`, () => existsSync(file) && readFileSync(file, 'utf8').trim()));

beforeEach(() => {
  dir = readerHome('hb-base-log-');
  path = process.env.PATH;
  mkdirSync(join(dir, 'bin'));
  process.env.PATH = pathEntry(join(dir, 'bin'));
  told = [];
  images = createRuntimeImages({
    ...withQuietOperations(new Store(new Database(':memory:'))),
    providerFor: () => { throw new Error('no machine in this test'); },
    defaultBase: 'hatchabot-runtime:latest',
    dataDir: join(dir, 'data'),
    notify: async (_owner, body) => { told.push(body); },
    log: { info: () => {}, error: () => {} },
    baseLogGraceMs: GRACE_PAST_EVERY_WAIT,
  });
});

afterEach(() => {
  images.stop();
  process.env.PATH = path;
  rmSync(dir, { recursive: true, force: true });
});

describe('the base build log (HB-0878)', () => {
  it('a log that cannot be opened fails the build, says why, and runs no script', async () => {
    shim(`${tool('touch')} ${shellWord(join(dir, 'ran'))}; echo built`);
    mkdirSync(logPath(), { recursive: true }); // a directory where the log goes: EISDIR
    images.startBaseBuild({ candidate: true, forOwner: 'owner-a' });
    const b = await settled();
    expect(b.ok).toBe(false);
    expect(b.error).toMatch(/build log .*_base\.log could not be written: .*EISDIR/);
    expect(existsSync(join(dir, 'ran'))).toBe(false);
    await until('the owner to be told the build failed', () => /FAILED to build/.test(told.join('\n')));
  });

  it.runIf(existsSync('/dev/full'))('a log that fails part-way stops the script, and the build is running until it has stopped', async () => {
    const pidFile = join(dir, 'pid');
    // The shim prints without end, as a long build does, so output is still
    // queued when the log fails: unread, it would hold the build open.
    shim(`echo $$ > ${shellWord(pidFile)}; while :; do echo step; done`);
    mkdirSync(join(dir, 'data', 'derived-builds'), { recursive: true });
    symlinkSync('/dev/full', logPath()); // opens, then every write is ENOSPC
    images.startBaseBuild({ candidate: true, forOwner: 'owner-a' });
    const b = await settled();
    expect(b.ok).toBe(false);
    expect(b.error).toMatch(/could not be written: .*ENOSPC/);
    const pid = Number(readFileSync(pidFile, 'utf8'));
    expect(pid).toBeGreaterThan(1);
    expect(() => process.kill(pid, 0)).toThrow(); // gone, not left building
  });

  it.runIf(existsSync(tool('mkfifo')) && existsSync(tool('sleep')))('a log that fails after the script has exited, while its output is still open, still settles', async () => {
    // The script exits at once; a part it left running holds its output open
    // and prints twice more, once the test says so. The log is a named pipe
    // whose reader has gone by then, so the first of those prints fails
    // (EPIPE) after the script's exit and before its output closes. The
    // output, paused there, then held the second print unread, never reached
    // its end, and the build was running for ever. Each step waits for the
    // one before, not for a time.
    const sleep = tool('sleep');
    const pidFile = join(dir, 'pid');
    const go = join(dir, 'go');
    // The part's wait is bounded (20 s), and the test lets it go in a finally, so none outlives the test's folder.
    shim(`echo $$ > ${shellWord(pidFile)}; echo first; (n=0; while [ ! -e ${shellWord(go)} ] && [ "$n" -lt 400 ]; do ${sleep} 0.05; n=$((n + 1)); done; echo late; ${sleep} 0.5; echo later; ${sleep} 0.5) & exit 0`);
    mkdirSync(join(dir, 'data', 'derived-builds'), { recursive: true });
    execFileSync(tool('mkfifo'), [logPath()]);
    // Read by hand, without blocking: a ReadStream keeps a read waiting on
    // the pipe, and closes only once that read has taken the next line.
    const reader = openSync(logPath(), constants.O_RDONLY | constants.O_NONBLOCK);
    let read = '';
    const buf = Buffer.alloc(4096);
    try {
      images.startBaseBuild({ candidate: true, forOwner: 'owner-a' });
      await until('the log to take the script\'s first line', () => {
        try { read += buf.toString('utf8', 0, readSync(reader, buf)); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EAGAIN') throw e; }
        return read.includes('first');
      });
      // The script has exited and been reaped (a zombie still answers a
      // signal), so its exit has been handled before the log fails.
      const pid = Number(readFileSync(pidFile, 'utf8'));
      expect(pid).toBeGreaterThan(1);
      await until('the script to exit and be reaped', () => gone(pid));
      closeSync(reader);
      writeFileSync(go, '');
      const b = await settled();
      expect(b.ok).toBe(false);
      expect(b.error).toMatch(/could not be written: .*EPIPE/);
    } finally {
      writeFileSync(go, ''); // the part let go before the folder goes, whatever happened above
    }
  });

  it.runIf(process.platform === 'linux')('a script that cannot be started at all fails the build, not the process', async () => {
    // An environment value longer than Linux allows one to be (128 KB):
    // spawn throws E2BIG, where most failures to start are an 'error' event
    // instead. macOS limits only the total, so there it would start.
    shim('echo never');
    process.env.HB_TEST_TOO_LONG = 'x'.repeat(200_000);
    try {
      images.startBaseBuild({ candidate: true, forOwner: 'owner-a' });
      const b = await settled();
      expect(b.ok).toBe(false);
      expect(b.error).toMatch(/E2BIG/);
    } finally {
      delete process.env.HB_TEST_TOO_LONG;
    }
  });

  it.runIf(existsSync(tool('sleep')))('the time limit stops the whole build: a hung part the script started is ended too, and the build is over (HB-0883)', async () => {
    // The script waits for a part it started (a hung docker or npm call),
    // which holds the build's output open. Killed alone, the script went and
    // the part stayed: the output never closed, and the build was running
    // until the part ended on its own.
    const partPid = join(dir, 'part-pid');
    // The part would hold the output two minutes: past every wait here, so a build the limit did not end fails.
    shim(`${tool('sleep')} 120 & echo $! > ${shellWord(partPid)}; echo waiting; wait`);
    const was = process.env.HATCHABOT_BASE_BUILD_TIMEOUT_MS;
    process.env.HATCHABOT_BASE_BUILD_TIMEOUT_MS = '500';
    let part = 0;
    let ended = false;
    // The time limit is a timer the test moves (setTimeout faked), set as the script starts: still running at
    // 499 ms of its 500, stopped at 500. A wait on the wall clock alone also passed a limit floored at 10 s, where
    // main's 8 s budget stood (HB-1631 review).
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      images.startBaseBuild({ candidate: true, forOwner: 'owner-a' });
      part = await pidIn(partPid);
      expect(part).toBeGreaterThan(1);
      await vi.advanceTimersByTimeAsync(499);
      expect(images.baseBuildNow().running, 'the build was stopped before its time limit').toBe(true);
      expect(gone(part), 'the part was ended before the time limit').toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const b = await settled(STOPPED_MS);
      expect(b).toMatchObject({ ok: false, error: 'The build ran past its time limit and was stopped.' });
      await until('the part the script started to be ended', () => gone(part), { ms: STOPPED_MS });
      ended = true;
      expect(readFileSync(logPath(), 'utf8')).toContain('waiting');
    } finally {
      vi.useRealTimers();
      if (was === undefined) delete process.env.HATCHABOT_BASE_BUILD_TIMEOUT_MS; else process.env.HATCHABOT_BASE_BUILD_TIMEOUT_MS = was;
      if (!part && existsSync(partPid)) part = Number(readFileSync(partPid, 'utf8'));
      // Left running (the old way): ended here, by its own pid only.
      if (!ended && part > 1) try { process.kill(part, 'SIGKILL'); } catch { /* gone */ }
    }
  });

  it.runIf(existsSync(tool('sleep')))('the time limit is HATCHABOT_BASE_BUILD_TIMEOUT_MS as each build starts: 90 minutes unset, the number as written otherwise (HB-1650)', async () => {
    const started = join(dir, 'started');
    // The script says it started, then waits for ever: only the limit ends it.
    shim(`echo $$ > ${shellWord(started)}; exec ${tool('sleep')} 7200`);
    const was = envSettings.baseBuildTimeoutMs.default;
    /** A build started now runs until its limit: still at `limit - 1` ms, stopped at `limit`. */
    const stopsAt = async (limit: number, said: string, what: string) => {
      rmSync(started, { force: true });
      images.startBaseBuild({ candidate: true, forOwner: 'owner-a' });
      await pidIn(started);
      if (limit > 0) {
        await vi.advanceTimersByTimeAsync(limit - 1);
        expect(images.baseBuildNow().running, `still running at ${limit - 1} ms (${what})`).toBe(true);
        await vi.advanceTimersByTimeAsync(1);
      } else {
        await vi.advanceTimersByTimeAsync(0);
      }
      expect(await settled(STOPPED_MS), what).toMatchObject({ ok: false, error: `The build ran past its time limit${said} and was stopped.` });
    };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      for (const [raw, limit, said] of [[undefined, 90 * 60_000, ' of 90 minutes'], ['700', 700, ''], [' 300 ', 300, ''], ['', 0, '']] as const) {
        // Set while the service runs, between one build and the next.
        vi.stubEnv('HATCHABOT_BASE_BUILD_TIMEOUT_MS', raw);
        await stopsAt(limit, said, JSON.stringify(raw));
      }
      // From the catalogue when missing, and a live value over the inherited one.
      vi.stubEnv('HATCHABOT_BASE_BUILD_TIMEOUT_MS', undefined);
      envSettings.baseBuildTimeoutMs.default = '400';
      await stopsAt(400, '', 'the catalogue default');
      envSettings.baseBuildTimeoutMs.default = was;
      vi.stubEnv('HATCHABOT_BASE_BUILD_TIMEOUT_MS', '700');
      setLiveSetting('HATCHABOT_BASE_BUILD_TIMEOUT_MS', '250');
      await stopsAt(250, '', 'a live value');
    } finally {
      envSettings.baseBuildTimeoutMs.default = was;
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }
  });

  it.runIf(existsSync(tool('sleep')))('the service stopping stops the build with it: the script and what it started are ended (HB-0883)', async () => {
    // A build of its own process group outlived the service: launchd ends a
    // job's group and Ctrl-C reaches the foreground one, so the script ran on,
    // and the restarted service, not knowing, could start another onto the
    // same tag and log.
    const buildPid = join(dir, 'build-pid');
    const partPid = join(dir, 'part-pid');
    // The part lives two minutes, past every wait here: one the stop did not end fails them, not the test's timeout.
    shim(`echo $$ > ${shellWord(buildPid)}; ${tool('sleep')} 120 & echo $! > ${shellWord(partPid)}; wait`);
    const pids: number[] = [];
    try {
      images.startBaseBuild({ candidate: true, forOwner: 'owner-a' });
      const part = await pidIn(partPid);
      pids.push(Number(readFileSync(buildPid, 'utf8')), part);
      expect(pids.every((p) => p > 1)).toBe(true);
      images.stop();
      const b = await settled(STOPPED_MS);
      expect(b).toMatchObject({ ok: false, error: 'The build was stopped as Hatchabot stopped.' });
      await until('the script and the part it started to be ended', () => pids.every(gone), { ms: STOPPED_MS });
    } finally {
      // Left running (the old way): ended here, by their own pids only.
      for (const p of pids) if (p > 1 && !gone(p)) try { process.kill(p, 'SIGKILL'); } catch { /* gone */ }
    }
  });

  it.runIf(existsSync(tool('sleep')) && ['/bin/ps', '/usr/bin/ps'].some((p) => existsSync(p)))('a default build the process before left running as it died is stopped at the next start, and said so (HB-1507)', async () => {
    // Under launchd a crash or a SIGKILL of the service left the build's
    // group running: the next start said it was cut off while it went on,
    // to end unseen onto the tag and log the next build takes.
    const buildPid = join(dir, 'build-pid');
    const partPid = join(dir, 'part-pid');
    // The part lives two minutes, past every wait here: one the start did not end fails them, not the test's timeout.
    shim(`echo $$ > ${shellWord(buildPid)}; ${tool('sleep')} 120 & echo $! > ${shellWord(partPid)}; wait`);
    const pids: number[] = [];
    const file = join(dir, 'hatchabot.db');
    const deps = (store: Store) => ({
      store, operations: quietOperations(store), providerFor: () => { throw new Error('no machine in this test'); }, defaultBase: 'hatchabot-runtime:latest', dataDir: join(dir, 'data'),
      notify: async () => {}, log: { info: () => {}, error: () => {} },
    });
    const makeDefault = { hostId: 'h1', tag: 'hatchabot-runtime:2026.9.8', latest: 'hatchabot-runtime:latest', version: '2026.9.8' };
    const opOf = (store: Store) => store.listMachineOperations(['h1']).find((o) => o.kind === 'base-build')!;
    // Another process now under a pid a record kept: one that is no build, and one that looks like one, started long after its record.
    // Each lives past the test, so one found gone was stopped (each is ended in the finally).
    const stray = spawn(tool('sleep'), ['120'], { detached: true, stdio: 'ignore' });
    const lookalike = spawn('/bin/sh', ['-c', `${tool('sleep')} 120; :`, 'scripts/build-runtime-image.sh'], { detached: true, stdio: 'ignore' });
    const opened: Database.Database[] = [];
    const open = () => { const db = new Database(file); opened.push(db); return new Store(db); };
    let before: RuntimeImages | undefined, after: RuntimeImages | undefined, again: RuntimeImages | undefined;
    try {
      const first = open();
      before = createRuntimeImages(deps(first));
      before.startBaseBuild({ version: '2026.9.8', candidate: false, forOwner: 'owner-a', makeDefault });
      const part = await pidIn(partPid);
      pids.push(Number(readFileSync(buildPid, 'utf8')), part);
      expect(pids.every((p) => p > 1)).toBe(true);
      // Its group's leader is on the record.
      expect(opOf(first).params).toMatchObject({ pid: pids[0], pidAt: expect.any(String) });
      // The service dies without its stop: its database goes with it; the build's group runs on.
      opened[0]!.close();
      newBootForTests();
      const second = open();
      after = createRuntimeImages(deps(second));
      const said = 'The default base image build for OpenClaw 2026.9.8 was cut off by a restart, so it was not made the fleet default. It was still running after the restart, and was stopped before its end: build it again.';
      expect(after.baseBuildNow()).toMatchObject({ running: false, ok: false, error: said });
      expect(opOf(second)).toMatchObject({ status: 'failed', outcome: said });
      await until('the build left running and its part to be ended at the start', () => pids.every(gone), { ms: STOPPED_MS });
      // A record whose pid is now another process's (not the build script, or not started then) stops nothing: said as cut off, as before.
      for (const [pid, pidAt] of [[stray.pid!, new Date().toISOString()], [process.pid, new Date().toISOString()], [lookalike.pid!, '2026-01-01T00:00:00.000Z']] as const) {
        beginOperation(quietOperations(second), 'base-build', null, { version: '2026.9.8', tag: makeDefault.tag, latest: makeDefault.latest, pid, pidAt }, { hostId: 'h1', requestedBy: 'owner-a' });
        newBootForTests();
        again?.stop();
        again = createRuntimeImages(deps(second));
        expect(again.baseBuildNow().error, String(pid)).toMatch(/^The default base image build for OpenClaw 2026\.9\.8 was cut off by a restart, so it was not made the fleet default\. If it got to its end/);
        expect([gone(stray.pid!), gone(lookalike.pid!)]).toEqual([false, false]);
      }
    } finally {
      for (const i of [before, after, again]) i?.stop();
      for (const db of opened) if (db.open) db.close();
      // Left running (the old way): ended here, by their own pids only.
      for (const p of [...pids, stray.pid ?? 0, lookalike.pid ?? 0]) if (p > 1 && !gone(p)) try { process.kill(p, 'SIGKILL'); } catch { /* gone */ }
      for (const c of [stray, lookalike]) if (c.pid) try { process.kill(-c.pid, 'SIGKILL'); } catch { /* gone */ }
    }
  });

  it.runIf(existsSync(tool('setsid')) && existsSync(tool('sleep')))('a step that starts a session of its own is stopped with the build (HB-1186)', async () => {
    // setsid puts the step in a session, and so a process group, of its own:
    // the kill of the build's group did not reach it, and it ran on after
    // the service had stopped.
    const partPid = join(dir, 'part-pid');
    // The part lives two minutes, past every wait here: one the stop did not end fails them, not the test's timeout.
    shim(`${tool('setsid')} ${tool('sleep')} 120 & echo $! > ${shellWord(partPid)}; echo waiting; wait`);
    let part = 0;
    try {
      images.startBaseBuild({ candidate: true, forOwner: 'owner-a' });
      part = await pidIn(partPid);
      expect(part).toBeGreaterThan(1);
      // In a session of its own, as setsid makes it (its session id is its own pid).
      const sid = () => readFileSync(`/proc/${part}/stat`, 'utf8').replace(/^.*\) /, '').split(' ')[3];
      if (existsSync(`/proc/${part}/stat`)) await until('setsid to give the part a session of its own', () => sid() === String(part));
      images.stop();
      const b = await settled(STOPPED_MS);
      expect(b).toMatchObject({ ok: false, error: 'The build was stopped as Hatchabot stopped.' });
      await until('the part in a session of its own to be ended with the build', () => gone(part), { ms: STOPPED_MS });
    } finally {
      // Left running (the old way): ended here, by its own pid only.
      if (part > 1 && !gone(part)) try { process.kill(part, 'SIGKILL'); } catch { /* gone */ }
    }
  });

  it('a log that works: success by the exit code, with the output in the log', async () => {
    shim('echo the image is built');
    images.startBaseBuild({ candidate: true, forOwner: 'owner-a' });
    const b = await settled();
    expect(b).toMatchObject({ ok: true, error: undefined });
    expect(readFileSync(logPath(), 'utf8')).toContain('the image is built');
  });

  it('a log that works: a failed script is a failure, read from its log', async () => {
    shim('echo "npm ERR! 404 Not Found - openclaw@9.9.9" >&2; exit 1');
    images.startBaseBuild({ candidate: true, forOwner: 'owner-a' });
    const b = await settled();
    expect(b.ok).toBe(false);
    expect(b.error).not.toMatch(/could not be written/);
    expect(readFileSync(logPath(), 'utf8')).toContain('npm ERR! 404');
  });

  it.runIf(existsSync(tool('yes')) && existsSync(tool('head')))('the log is capped, keeps its first and last lines, and the build before is kept beside it (HB-1190)', async () => {
    mkdirSync(join(dir, 'data', 'derived-builds'), { recursive: true });
    writeFileSync(logPath(), 'the build before\n');
    // Six megabytes of output, more than a log keeps, then why it failed.
    shim(`echo "building OpenClaw 2026.9.8"; ${tool('yes')} "#9 12.3 a line of a long build" | ${tool('head')} -n 200000; echo "✗ the build failed here"; exit 1`);
    images.startBaseBuild({ candidate: true, forOwner: 'owner-a' });
    const b = await settled();
    expect(b).toMatchObject({ ok: false, error: 'the build failed here' });
    const log = readFileSync(logPath(), 'utf8');
    expect(statSync(logPath()).size).toBeLessThanOrEqual(4 * 2 ** 20);
    expect(log).toMatch(/^building OpenClaw 2026\.9\.8\n#9 12\.3 a line/);
    expect(log).toMatch(/\[\.\.\. \d+ bytes of output left out here/);
    expect(log).toMatch(/a line of a long build\n✗ the build failed here\n$/);
    expect(readFileSync(`${logPath()}.1`, 'utf8')).toBe('the build before\n');
  });
});

describe('the repository the base build writes to (HB-1352)', () => {
  it("is the fleet's, the one the image list and its guards read, whatever HATCHABOT_IMAGE_REPO says in the service's environment", async () => {
    // The shim says which repository the script was told, and the image it was given.
    const said = join(dir, 'said');
    shim(`echo "\${HATCHABOT_IMAGE_REPO-unset} \${HATCHABOT_IMAGE-unset}" > ${shellWord(said)}`);
    const was = process.env.HATCHABOT_IMAGE_REPO;
    try {
      // An ordinary install: the script is told the repository it read for itself (its own
      // dry run says it builds there either way: scriptsBuildRuntimeImage.test.ts, HB-1352).
      delete process.env.HATCHABOT_IMAGE_REPO;
      images.startBaseBuild({ candidate: true, forOwner: 'owner-a' });
      expect((await settled()).ok).toBe(true);
      expect(readFileSync(said, 'utf8').trim().split(' ')[0]).toBe('hatchabot-runtime');
      // Set where the service runs: the fleet's default still says where its images are.
      process.env.HATCHABOT_IMAGE_REPO = 'elsewhere.example/other-runtime';
      images.stop();
      images = createRuntimeImages({
        ...withQuietOperations(new Store(new Database(':memory:'))),
        providerFor: () => { throw new Error('no machine in this test'); },
        defaultBase: 'registry.example:5000/family/runtime:2026.9.8',
        dataDir: join(dir, 'data'),
        notify: async () => {},
        log: { info: () => {}, error: () => {} },
        baseLogGraceMs: GRACE_PAST_EVERY_WAIT,
      });
      images.startBaseBuild({ candidate: true, forOwner: 'owner-a' });
      expect((await settled()).ok).toBe(true);
      expect(readFileSync(said, 'utf8').trim().split(' ')[0]).toBe('registry.example:5000/family/runtime');
    } finally {
      if (was === undefined) delete process.env.HATCHABOT_IMAGE_REPO; else process.env.HATCHABOT_IMAGE_REPO = was;
    }
  });
});

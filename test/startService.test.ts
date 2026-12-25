import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseEnv } from 'node:util';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { SCHEMA_VERSION, schemaNewerMessage, schemaStanding } from '../src/store/schemaVersion.js';
import { rollbackMarkPath } from '../src/store/rollbackMark.js';
import { holdInstanceLock } from '../src/store/instanceLock.js';
import { until } from './helpers/until.js';
import { pathEntry, pathFree } from './helpers/scriptEnv.js';

const start: string = JSON.parse(readFileSync('package.json', 'utf8')).scripts.start;
const npm = join(dirname(process.execPath), 'npm');
const unit = readFileSync('deploy/hatchabot.service', 'utf8');
const execStart = unit.match(/^ExecStart=(.*)$/m)![1]!;

let dir: string, dbPath: string, env: NodeJS.ProcessEnv;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'hb-service-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  symlinkSync(process.execPath, join(bin, 'node'));
  symlinkSync('/bin/sh', join(bin, 'sh'));
  for (const name of ['src', 'web', 'node_modules', 'package.json']) symlinkSync(resolve(name), join(dir, name));
  mkdirSync(join(dir, 'scripts'));
  copyFileSync('scripts/service-loader.mjs', join(dir, 'scripts/service-loader.mjs'));
  writeFileSync(join(bin, 'docker'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  const tailscale = join(bin, 'tailscale');
  writeFileSync(tailscale, '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  dbPath = join(dir, 'service.sqlite');
  env = {
    HOME: dir, TMPDIR: dir, PATH: pathEntry(bin), HATCHABOT_DB: dbPath, HATCHABOT_ENV_FILE: join(dir, 'service-settings'),
    HATCHABOT_SECRET_KEY: 'service fixture passphrase', HATCHABOT_BIND: '127.0.0.1', HATCHABOT_AUTH: 'password',
    HATCHABOT_PASSWORD: 'fixture password', HATCHABOT_TAILSCALE_BIN: tailscale,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: '/dev/null',
  };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it('the installed command exits with exactly the schema refusal on stderr', () => {
  const db = new Database(dbPath);
  db.pragma(`user_version = ${SCHEMA_VERSION + 1}`);
  const refusal = schemaNewerMessage(schemaStanding(db));
  db.close();
  const service = spawnSync('/bin/sh', ['-c', start], { cwd: dir, env, encoding: 'utf8', timeout: 20_000 });
  expect(service.error).toBeUndefined();
  expect(service.status).toBe(1);
  expect(service.stderr).toBe(`${refusal}\n`);
}, 25_000);

// An ancestor can have a valid tsx during a partial deployment. Starting here
// must fail on the missing install-local file before either package or app runs.
it('requires the loader from this install even when an ancestor provides tsx', () => {
  const ancestor = join(dir, 'ancestor');
  const marker = join(ancestor, 'tsx-imported');
  const pkg = join(ancestor, 'node_modules/tsx');
  mkdirSync(join(pkg, 'dist'), { recursive: true });
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ type: 'module', exports: './dist/loader.mjs' }));
  writeFileSync(join(pkg, 'dist/loader.mjs'), `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'imported');`);
  const app = join(ancestor, 'install #2?');
  mkdirSync(join(app, 'scripts'), { recursive: true });
  mkdirSync(join(app, 'src'));
  copyFileSync('scripts/service-loader.mjs', join(app, 'scripts/service-loader.mjs'));
  writeFileSync(join(app, 'src/index.ts'), 'console.log("app started")');
  const result = spawnSync('/bin/sh', ['-c', start], { cwd: app, env, encoding: 'utf8' });
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('ERR_MODULE_NOT_FOUND');
  expect(result.stderr).toContain(join(app, 'node_modules/tsx/dist/loader.mjs'));
  expect(result.stdout).toBe('');
  expect(existsSync(marker)).toBe(false);
});

function unitLaunch(needsGroup: boolean) {
  const bin = join(dir, 'bin');
  symlinkSync('/bin/bash', join(bin, 'bash'));
  symlinkSync('/usr/bin/cut', join(bin, 'cut'));
  const shim = (name: string, body: string) => writeFileSync(join(bin, name), '#!/bin/sh\n' + body + '\n', { mode: 0o700 });
  shim('docker', needsGroup ? '[ "${FIXTURE_GROUP:-}" = docker ]' : 'exit 0');
  shim('timeout', 'shift 3; exec "$@"');
  shim('id', 'echo fixture-user');
  shim('getent', 'echo docker:x:900:fixture-user');
  // PAM sg keeps a waiting parent. Its child keeps stdin for the signal trigger.
  shim('sg', '[ "$1 $2" = "docker -c" ] || exit 2\nexport FIXTURE_GROUP=docker\nexec 3<&0\n/bin/sh -c "$3" <&3 3<&- &\nwait $!');
  symlinkSync(resolve('scripts/with-docker.sh'), join(dir, 'scripts/with-docker.sh'));
  const rendered = execStart.replaceAll('__HATCHABOT_DIR__', () => dir);
  return Array.from(rendered.matchAll(/"([^"]*)"|(\S+)/g), ([, quoted, bare]) => (quoted ?? bare)!);
}

async function closeGroup(job: ChildProcess, closed: Promise<unknown>) {
  try { if (job.pid) process.kill(-job.pid, 'SIGKILL'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
  await closed;
}

it('closes the detached fixture pipes after a failed launcher leaves its child behind', async () => {
  const leader = spawn('/bin/sh', ['-c', '(/bin/sleep 2 && echo survived > survivor) &'], { cwd: dir, env, detached: true });
  let pipesClosed = false;
  const closed = once(leader, 'close').then(() => { pipesClosed = true; });
  await once(leader, 'exit');
  await closeGroup(leader, closed);
  expect(pipesClosed).toBe(true);
  expect(existsSync(join(dir, 'survivor'))).toBe(false);
});

// The installed PORT setting treats zero as the catalogue default. Reserve both
// loopback ports together, then release them immediately before the service binds.
async function servicePorts(): Promise<number[]> {
  const servers = [createServer(), createServer()];
  try {
    for (const server of servers) {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
    }
    return servers.map((server) => (server.address() as AddressInfo).port);
  } finally {
    await Promise.all(servers.filter((server) => server.listening).map((server) =>
      new Promise<void>((done) => server.close(() => done()))));
  }
}

it.each([
  ['npm start', 'pid'],
  ['npm run dev', 'pid'],
  ['systemd', 'pid'],
  ['systemd with sg', 'group'],
])('the %s service command serves health and completes a busy-loop shutdown on SIGTERM to its %s', async (launch, target) => {
  const [port, proxy] = await servicePorts();
  const settingsFile = env.HATCHABOT_ENV_FILE!;
  writeFileSync(settingsFile, `PORT=${port}\nHATCHABOT_PROXY_PORT=${proxy}\n`, { mode: 0o600 });
  // Preload only in the fixture. The service sends the signal and holds its
  // main thread in the same callback, so even a slow test runner cannot miss
  // the 200 ms window. A tsx CLI parent remains free to run its relay timers.
  writeFileSync(join(dir, 'busy-stop.cjs'), `
    const { resolve } = require('node:path');
    const isService = resolve(process.argv[1] || '') === resolve('src/index.ts') && !process.execArgv.includes('--watch');
    if (require('node:worker_threads').isMainThread && isService) {
      const fs = require('node:fs');
      fs.writeFileSync('service-pid', String(process.pid));
      fs.writeFileSync('service-parent', String(process.ppid));
      process.on('exit', code => fs.writeFileSync('service-exit', String(code)));
      process.stdin.once('data', target => {
        process.kill(Number(target), 'SIGTERM');
        const busyUntil = Date.now() + 200; // the event loop busy, as HB-1710 needs
        while (Date.now() < busyUntil) { /* spin */ }
      });
    }
  `);
  const serviceEnv: NodeJS.ProcessEnv = { ...env, ...pathFree(parseEnv(readFileSync(settingsFile, 'utf8'))),
    NODE_OPTIONS: '--require=./busy-stop.cjs' };
  const needsGroup = launch === 'systemd with sg';
  const fromNpm = launch.startsWith('npm ');
  if (!fromNpm) serviceEnv.INVOCATION_ID = 'fixture-service';
  const [command, ...args] = fromNpm ? [npm, ...launch.split(' ').slice(1)] : unitLaunch(needsGroup);
  const service = spawn(command!, args, { cwd: dir, detached: true,
    env: serviceEnv,
    stdio: ['pipe', 'pipe', 'pipe'] });
  const closed = once(service, 'close');
  let stderr = '', stdout = '';
  service.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  const ready = new Promise<void>((done) => {
    service.stdout.setEncoding('utf8').on('data', (chunk) => {
      stdout += chunk;
      if (stdout.includes('"msg":"Hatchabot control plane up"')) done();
    });
  });
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Service timed out: ${stderr}\n${stdout}`)), 25_000);
  });
  try {
    await Promise.race([ready, deadline, closed.then(([code]) => {
      throw new Error(`Service ended before ready (${code}): ${stderr}\n${stdout}`);
    })]);
    const response = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(3000) });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    // A hard exit releases SQLite too. Only orderly shutdown restamps the note.
    // The scripts write UTC to whole seconds. Use a second after startup so
    // the rollback cannot be mistaken for one from before this service ran.
    const startedSecond = Math.floor(Date.now() / 1000);
    await until('the next whole second', () => Math.floor(Date.now() / 1000) > startedSecond);
    const note = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    writeFileSync(rollbackMarkPath(dbPath), note + '\n');
    // detached makes the spawned PID the leader of the fixture's own group.
    service.stdin.end(String(target === 'group' ? -service.pid! : service.pid!));
    const result = await Promise.race([closed, deadline]);
    if (target === 'pid') expect(result).toEqual([0, null]);
    expect(readFileSync(join(dir, 'service-exit'), 'utf8')).toBe('0');
    const stamped = readFileSync(rollbackMarkPath(dbPath), 'utf8');
    expect(stamped.endsWith('\n')).toBe(true);
    expect(Date.parse(stamped.trim())).toBeGreaterThan(Date.parse(note));
    holdInstanceLock(dbPath, 0).release();
    if (fromNpm) {
      const parent = Number(readFileSync(join(dir, 'service-parent'), 'utf8'));
      // npm starts Node directly. In dev the watcher parents the service.
      if (launch === 'npm start') expect(parent).toBe(service.pid);
      else expect(parent).not.toBe(service.pid);
    } else {
      const nodePid = Number(readFileSync(join(dir, 'service-pid'), 'utf8'));
      if (needsGroup) expect(nodePid).not.toBe(service.pid);
      else expect(nodePid).toBe(service.pid);
    }
  } catch (error) {
    await closeGroup(service, closed);
    throw error;
  } finally { clearTimeout(timer); }
}, 35_000);

it('the installed unit reaches Docker through sg and its Node receives group SIGTERM', async () => {
  const [command, ...args] = unitLaunch(true);
  // Exercise the actual ExecStart with a service that needs no listeners.
  rmSync(join(dir, 'src'));
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'src/index.ts'), `
    import { execFileSync } from 'node:child_process';
    execFileSync('docker', ['info'], { stdio: 'ignore' });
    process.on('SIGTERM', () => { console.log('stopped ' + process.pid); process.exit(0); });
    console.log(process.pid + ' ' + process.env.HATCHABOT_IN_DOCKER_GROUP);
    setInterval(() => {}, 1000);
  `);
  const job = spawn(command!, args, { cwd: dir, env, detached: true });
  const closed = once(job, 'close');
  let output = '';
  job.stdout.on('data', data => { output += data; });
  let stderr = '';
  job.stderr.on('data', data => { stderr += data; });
  const signal = AbortSignal.timeout(8000);
  try {
    const [first] = await Promise.race([once(job.stdout, 'data', { signal }), closed.then(() => { throw Error('unit exited before startup: ' + stderr); })]);
    const match = /^(\d+) 1\n$/.exec(String(first));
    expect(match).not.toBeNull();
    const pid = Number(match![1]);
    expect(pid).not.toBe(job.pid);
    const stopped = once(job, 'close', { signal });
    process.kill(-job.pid!, 'SIGTERM');
    await stopped;
    expect(output).toContain(`stopped ${pid}\n`);
  } catch (error) {
    await closeGroup(job, closed);
    throw error;
  }
});

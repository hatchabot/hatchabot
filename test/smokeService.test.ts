import { ChildProcess, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import { stopSmokeService } from '../scripts/smoke-service.js';
import { AppShutdown } from '../src/util/appShutdown.js';
import { scriptEnv } from './helpers/scriptEnv.js';

it.each([false, true])('waits for the smoke service to exit and fails a forced kill (%s)', async stuck => {
  const home = mkdtempSync(join(tmpdir(), 'hb-smoke-stop-'));
  const child = spawn(process.execPath, ['-e', `
    process.on('SIGTERM', () => { if (!${stuck}) setTimeout(() => process.exit(0), 2000); });
    console.log('ready');
    setInterval(() => {}, 1000);
  `], { cwd: home, env: scriptEnv(home, ''), stdio: ['ignore', 'pipe', 'inherit'] });
  const closed = once(child, 'close');
  try {
    await Promise.race([once(child.stdout, 'data', { signal: AbortSignal.timeout(8000) }), closed.then(() => { throw Error('fixture exited early'); })]);
    if (stuck) {
      await expect(stopSmokeService(child, 100)).rejects.toThrow('SIGKILL');
      expect(child.signalCode).toBe('SIGKILL');
    } else {
      await stopSmokeService(child);
      expect(child.exitCode).toBe(0);
    }
  } finally {
    child.kill('SIGKILL');
    await closed;
    rmSync(home, { recursive: true, force: true });
  }
});

it('keeps the entire service drain available and waits for exit even after sending SIGKILL', async () => {
  vi.useFakeTimers();
  try {
    const child = new ChildProcess();
    const kill = vi.spyOn(child, 'kill').mockReturnValue(true);
    let finished = false;
    const stopping = stopSmokeService(child).finally(() => { finished = true; });
    await vi.advanceTimersByTimeAsync(new AppShutdown(() => {}).deadlineMs);
    expect(kill.mock.calls).toEqual([['SIGTERM']]);
    await vi.runAllTimersAsync();
    expect(kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']]);
    expect(finished).toBe(false);
    Object.assign(child, { signalCode: 'SIGKILL' });
    child.emit('exit', null, 'SIGKILL');
    await expect(stopping).rejects.toThrow('SIGKILL');
  } finally { vi.useRealTimers(); }
});

it.each([
  [false, false], [true, false], [false, true], [true, true],
])('the smoke command reports adoption (failed=%s) and teardown (failed=%s) in its exit status and output', (adoptionFails, teardownFails) => {
  const home = mkdtempSync(join(tmpdir(), 'hb-smoke-result-'));
  try {
    const scripts = join(home, 'scripts');
    mkdirSync(scripts);
    writeFileSync(join(home, 'package.json'), '{"type":"module"}');
    symlinkSync(resolve('node_modules'), join(home, 'node_modules'));
    copyFileSync('scripts/service-loader.mjs', join(scripts, 'service-loader.mjs'));
    copyFileSync('scripts/smoke-adopt-full.ts', join(scripts, 'smoke-adopt-full.ts'));
    // The normal entry point runs with only its Docker scenario replaced.
    writeFileSync(join(scripts, 'smoke-adopt-scenario.ts'), `
      export async function run() { ${adoptionFails ? 'throw Error("adoption failed")' : ''} }
      export async function cleanup() { console.log('cleaning up'); ${teardownFails ? 'throw Error("Smoke service stopped with SIGKILL")' : ''} }
    `);
    const result = spawnSync(process.execPath, ['--import', './scripts/service-loader.mjs', 'scripts/smoke-adopt-full.ts'],
      { cwd: home, env: scriptEnv(home, '', { TMPDIR: home }), encoding: 'utf8', timeout: 10_000 });
    expect(result.error).toBeUndefined();
    const failed = adoptionFails || teardownFails;
    expect(result.status, result.stderr).toBe(failed ? 1 : 0);
    expect(result.stdout.match(/cleaning up/g)).toHaveLength(1);
    expect(result.stdout.includes('SMOKE FAIL')).toBe(failed);
    expect(result.stdout.includes('SMOKE PASS')).toBe(!failed);
    expect(result.stderr.includes('adoption failed')).toBe(adoptionFails);
    expect(result.stderr.includes('Smoke service stopped with SIGKILL')).toBe(teardownFails);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

it('npm execs each smoke script and the full adoption smoke preloads the install-local loader', () => {
  const { scripts } = JSON.parse(readFileSync('package.json', 'utf8'));
  expect(scripts['smoke:adopt']).toBe('exec bash scripts/smoke-adopt.sh');
  expect(scripts['smoke:adopt:full']).toBe(scripts.smoke);
  expect(scripts.smoke).toBe('exec bash scripts/smoke.sh');
  expect(readFileSync('scripts/smoke.sh', 'utf8')).toContain('exec node --import ./scripts/service-loader.mjs scripts/smoke-adopt-full.ts "$@"');
  const smoke = readFileSync('scripts/smoke-adopt-scenario.ts', 'utf8');
  expect(smoke).toContain("spawn(process.execPath, ['--import', './scripts/service-loader.mjs', 'src/index.ts']");
  expect(smoke).toContain('await stopSmokeService(server)');
});

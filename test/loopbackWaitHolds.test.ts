import { afterEach, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { pathEntry } from './helpers/scriptEnv.js';

/**
 * A start with sign-in off waits for Docker before it listens (HB-1720), and
 * nothing else holds the process open then: it has not listened, SQLite is
 * synchronous, the signal handlers and the app's sleeps are unref'd. Without
 * a handle of its own, Node ended the process with exit 13 ("unsettled
 * top-level await") at the wait's first sleep, and systemd started it again
 * every 3 s (HB-1720's second review). A vitest worker has handles of its own
 * that keep its loop alive, so the wait is run here in a process of its own:
 * the repo's tsx by absolute path, a temp HOME, and a PATH with no docker.
 */
const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });

it('a start that waits for Docker keeps its process alive until Docker answers, then goes on (HB-1720)', async () => {
  const home = mkdtempSync(join(tmpdir(), 'hb-loopback-wait-'));
  dirs.push(home);
  const bin = join(home, 'bin');
  mkdirSync(bin);
  const url = (path: string) => JSON.stringify(pathToFileURL(resolve(path)).href);
  // Docker does not answer twice, then answers neither rootless nor Docker Desktop.
  const code = `
const { AppShutdown } = await import(${url('src/util/appShutdown.ts')});
const { loopbackTrust } = await import(${url('src/api/signIn/signInGuards.ts')});
const owner = new AppShutdown(() => {});
let asks = 0;
const trust = loopbackTrust({ HATCHABOT_DOCKER_DESKTOP: '0' }, async () => {
  if (++asks <= 2) throw new Error('docker did not answer whether it is rootless or Docker Desktop: fixture');
  return { rootless: false, desktop: false };
}, () => {});
const known = await trust.readUntilKnown(owner, { holding: true, firstMs: 20 });
console.log('known ' + known + ', asked ' + asks + ', remote ' + trust.remote());
`;
  const r = await new Promise<{ code: number | null; stdout: string; stderr: string }>((done) => {
    const child = execFile(process.execPath, ['--import', pathToFileURL(resolve('node_modules/tsx/dist/loader.mjs')).href, '--input-type=module', '-e', code], {
      cwd: home, encoding: 'utf8', timeout: 60_000, env: { HOME: home, PATH: pathEntry(bin) },
    }, (_err, stdout, stderr) => done({ code: child.exitCode, stdout: String(stdout), stderr: String(stderr) }));
  });
  expect({ code: r.code, stdout: r.stdout.trim() }, r.stderr).toEqual({ code: 0, stdout: 'known true, asked 3, remote false' });
  expect(r.stderr).not.toMatch(/unsettled top-level await/);
});

import { fixtureBin, fixtureToolPath, pathEntry, readerHome, scriptEnv, shellWord, systemTool } from './helpers/scriptEnv.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import childProcess, { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { until } from './helpers/until.js';

// These run upgrade.sh several times a test: 1-3 s alone, past vitest's 5 s
// when the self-hosted runner shares the machine (PR #76, 2026-11-05).
vi.setConfig({ testTimeout: 30_000 });
// Every folder a test makes goes after it: left, they filled /tmp by the thousand.
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

/**
 * scripts/upgrade.sh on a BUNDLE install (install.sh, docs/install-bundle.md):
 * no clone — the next release's bundle is fetched (here from file:// URLs),
 * its hash checked, unpacked and self-checked, then only the bundle's own
 * top-level files are swapped in: .env and data/ stay. A release that does not
 * come up is rolled back. Everything here is made up and stays in a temp dir.
 */

const driver = resolve('node_modules/better-sqlite3');
const REAL_RM = systemTool('rm');
const REAL_CURL = systemTool('curl');
/**
 * The system's commands the upgrade and its helpers run, and no other: no
 * npm, docker or systemctl of the machine's, and curl the fixture's own
 * (fixtureCurl). Node is the fixture's link to this one.
 */
const BUNDLE_TOOLS = ['awk', 'bash', 'cat', 'chmod', 'cksum', 'cp', 'cut', 'date', 'df', 'dirname', 'env', 'find', 'git', 'grep', 'gzip',
  'head', 'ln', 'ls', 'mkdir', 'mktemp', 'mv', 'node', 'ps', 'readlink', 'rm', 'rmdir', 'sed', 'sh', 'sha256sum', 'sleep', 'sort', 'stat',
  'tail', 'tar', 'tee', 'timeout', 'touch', 'tr', 'true', 'uname', 'wc'];

/**
 * A curl that fetches the releases under the fixture's own file:// base and
 * nothing else (HB-1915 review, 2): any other URL, or one that climbs out of
 * the base, is written down in `refused-urls` and refused as a connection
 * curl could not make (7). The real curl never sees a network address.
 */
function fixtureCurl(root: string, baseURL: string): string {
  return `#!/usr/bin/env bash
url="\${@: -1}"
case "$url" in
  *..*) ;;
  ${shellWord(baseURL)}/*) exec ${shellWord(REAL_CURL)} "$@" ;;
esac
printf '%s\\n' "$url" >> ${shellWord(join(root, 'refused-urls'))}
echo "curl: (7) The fixture serves only its own releases: $url" >&2
exit 7
`;
}

/** A fake bundle tree for `tag`: its restart.sh exits with `restartRc` (or is `restart`, given). */
function bundleTree(root: string, tag: string, restartRc = 0, docs = false, restart?: string): string {
  const dir = join(root, 'hatchabot');
  mkdirSync(join(dir, 'scripts'), { recursive: true });
  mkdirSync(join(dir, '.node', 'bin'), { recursive: true });
  mkdirSync(join(dir, 'node_modules'), { recursive: true });
  symlinkSync(process.execPath, join(dir, '.node', 'bin', 'node'));
  symlinkSync(driver, join(dir, 'node_modules', 'better-sqlite3'));
  for (const s of ['upgrade.sh', 'upgrade-helpers.sh', 'service-env.sh', 'follow-channel.sh', 'follow-tries.sh', 'release-target.sh', 'release-manifest.sh']) writeFileSync(join(dir, 'scripts', s), readFileSync(join('scripts', s)), { mode: 0o755 });
  writeFileSync(join(dir, 'scripts', 'restart.sh'), restart ?? `#!/usr/bin/env bash\nexit ${restartRc}\n`, { mode: 0o755 });
  writeFileSync(join(dir, 'VERSION'), tag);
  writeFileSync(join(dir, 'BUNDLE.json'), JSON.stringify({ version: tag.slice(1), tag, platform: 'linux-arm64' }) + '\n');
  const files = ['.bundle-files', '.node', 'BUNDLE.json', 'VERSION', 'node_modules', 'scripts'];
  if (docs) { mkdirSync(join(dir, 'docs')); writeFileSync(join(dir, 'docs', 'guide.md'), tag); files.push('docs'); }
  writeFileSync(join(dir, '.bundle-files'), files.join('\n') + '\n');
  return dir;
}

/** The release assets for `tag` under base/tag/: the tarball and its .sha256. */
function publish(base: string, tag: string, opts: { restartRc?: number; badHash?: boolean; docs?: boolean; restart?: string } = {}): void {
  const work = mkdtempSync(join(dirname(base), 'bundle-src-'));
  bundleTree(work, tag, opts.restartRc ?? 0, opts.docs, opts.restart);
  const name = `hatchabot-${tag}-linux-arm64.tar.gz`;
  mkdirSync(join(base, tag), { recursive: true });
  const r = childProcess.spawnSync('tar', ['-czf', join(base, tag, name), 'hatchabot'], {
    cwd: work, env: scriptEnv(work, '/usr/bin:/bin', { TMPDIR: work }),
  });
  expect(r.status, String(r.stderr)).toBe(0);
  const sum = opts.badHash ? '0'.repeat(64) : createHash('sha256').update(readFileSync(join(base, tag, name))).digest('hex');
  writeFileSync(join(base, tag, `${name}.sha256`), `${sum}  ${name}\n`);
  // From v2.159.0 a release must have a manifest (scripts/release-manifest.sh).
  const [maj, min] = tag.slice(1).split('.').map(Number);
  if (maj! > 2 || (maj === 2 && min! >= 159)) {
    writeFileSync(join(base, tag, 'release-manifest.json'), JSON.stringify({
      schema: 1, version: tag.slice(1), tag, commit: 'a'.repeat(40), createdAt: '2026-10-10T00:00:00Z',
      assets: [{ name, size: statSync(join(base, tag, name)).size, sha256: sum }],
      image: { repository: 'ghcr.io/hatchabot/runtime', tag, index: `sha256:${'d'.repeat(64)}`, platforms: { 'linux/amd64': `sha256:${'e'.repeat(64)}`, 'linux/arm64': `sha256:${'f'.repeat(64)}` }, openclaw: '2026.9.8' },
      inputs: { openclaw: '2026.9.8', nodeImage: `node:22-slim@sha256:${'c'.repeat(64)}` },
    }));
  }
}

function world(prefix = 'hb-bundle-up-') {
  const root = readerHome(prefix); dirs.push(root);
  const home = join(root, 'home'), base = join(root, 'releases');
  mkdirSync(join(home, 'tmp'), { recursive: true });
  const install = bundleTree(join(root, 'srv'), 'v2.0.0');
  writeFileSync(join(install, '.env'), 'HATCHABOT_SECRET_KEY=made-up\n');
  mkdirSync(join(install, 'data'));
  writeFileSync(join(install, 'data', 'hatchabot.sqlite'), 'not really a database');
  const baseURL = pathToFileURL(base).href;
  // The fixture's commands (HB-1915 review, 2): its curl, and the system's that the scripts use, in folders of its own.
  const bin = fixtureBin(root);
  writeFileSync(join(bin, 'curl'), fixtureCurl(root, baseURL), { mode: 0o755 });
  const path = fixtureToolPath(bin, BUNDLE_TOOLS);
  return { root, home, base, baseURL, install, bin, path };
}
/**
 * The time a test that runs upgrade.sh `runs` times is given: 12 s a run. One
 * takes 0.6 to 1.4 s here alone, and at load 60 to 90 a test of five ran past
 * Vitest's 30 s (HB-1631): it is the script's work, not a wait.
 */
const upgradesAllowance = (runs: number) => Math.max(30_000, runs * 12_000);
function upgrade(w: ReturnType<typeof world>, arg: string, shims = '', extra: Record<string, string> = {}) {
  return spawnSync('bash', [join(w.install, 'scripts', 'upgrade.sh'), arg], {
    encoding: 'utf8', timeout: 60_000,
    env: { PATH: `${shims ? `${pathEntry(shims)}:` : ''}${w.path}`, HOME: w.home, TMPDIR: join(w.home, 'tmp'), HATCHABOT_BUNDLE_BASE: w.baseURL, HATCHABOT_UPGRADE_IMAGE: '0', ...extra },
  });
}
const read = (p: string) => readFileSync(p, 'utf8');

describe('scripts/upgrade.sh on a bundle install', () => {
  it('swaps in the next bundle and keeps .env and data/', () => {
    const w = world();
    vi.stubEnv('TAR_OPTIONS', '--exclude=hatchabot');
    using start = vi.spyOn(childProcess, 'spawnSync');
    try {
      publish(w.base, 'v2.0.1');
      const options = start.mock.lastCall?.[2];
      const work = String(options?.cwd);
      expect(dirname(work)).toBe(w.root);
      expect(options?.env).toStrictEqual(scriptEnv(work, '/usr/bin:/bin', { TMPDIR: work }));
    } finally { vi.unstubAllEnvs(); }
    const r = upgrade(w, 'v2.0.1');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('Now on v2.0.1.');
    expect(read(join(w.install, 'VERSION'))).toBe('v2.0.1');
    expect(JSON.parse(read(join(w.install, 'BUNDLE.json'))).tag).toBe('v2.0.1');
    expect(read(join(w.install, '.env'))).toBe('HATCHABOT_SECRET_KEY=made-up\n');
    expect(read(join(w.install, 'data', 'hatchabot.sqlite'))).toBe('not really a database');
    expect(existsSync(join(w.install, '.prev-release'))).toBe(false);
    expect(read(join(w.home, '.config', 'hatchabot', 'channel')).trim()).toBe('v2.0.1'); // named by hand: a pin
  });

  it('is kept to the fixture: each PATH entry the script has is in it, and its curl fetches only the fixture\'s releases (HB-1915 review, 2)', () => {
    const w = world();
    expect(w.install).not.toContain(':');
    // The new release's restart.sh, run by the upgrade, writes down the PATH it was given and where curl is on it.
    const seen = join(w.root, 'restart-path'), curl = join(w.root, 'restart-curl');
    publish(w.base, 'v2.0.1', { restart: `#!/usr/bin/env bash\nprintf '%s\\n' "$PATH" > ${shellWord(seen)}\ncommand -v curl > ${shellWord(curl)}\nexit 0\n` });
    const r = upgrade(w, 'v2.0.1');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    const root = realpathSync(w.root);
    const entries = read(seen).trim().split(':');
    expect(entries.length).toBeGreaterThan(1);
    for (const entry of entries) expect(realpathSync(entry).startsWith(root + sep), entry).toBe(true);
    expect(read(curl).trim()).toBe(join(w.bin, 'curl'));
    expect(existsSync(join(w.root, 'refused-urls'))).toBe(false);
    // Asked for anything but its releases, the fixture's curl refuses, and writes down what it was asked.
    const ask = (url: string) => spawnSync('curl', ['-fsSL', url], { env: { PATH: w.path }, encoding: 'utf8' });
    const outside = ask('https://example.invalid/hatchabot.tar.gz');
    expect(outside.status).toBe(7);
    expect(outside.stderr).toContain('serves only its own releases');
    const climbing = ask(`${w.baseURL}/../srv/hatchabot/.env`);
    expect(climbing.status).toBe(7);
    expect(read(join(w.root, 'refused-urls')).trim().split('\n')).toEqual(['https://example.invalid/hatchabot.tar.gz', `${w.baseURL}/../srv/hatchabot/.env`]);
    expect(ask(`${w.baseURL}/v2.0.1/hatchabot-v2.0.1-linux-arm64.tar.gz.sha256`).status).toBe(0);
  });

  it('a release that does not come up is rolled back, the old one restored', () => {
    const w = world();
    publish(w.base, 'v2.0.1', { restartRc: 1 });
    const r = upgrade(w, 'v2.0.1');
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stdout).toContain('Rolling back to v2.0.0');
    expect(read(join(w.install, 'VERSION'))).toBe('v2.0.0');
    expect(JSON.parse(read(join(w.install, 'BUNDLE.json'))).tag).toBe('v2.0.0');
    expect(read(join(w.install, '.env'))).toBe('HATCHABOT_SECRET_KEY=made-up\n');
    expect(existsSync(join(w.install, 'data', 'hatchabot.sqlite'))).toBe(true);
  });

  // A closing terminal hangs up what runs in it twice, milliseconds apart: once in the swap, and again as the
  // rollback moves the old files back, held there until it was sent. Or once, in the rollback of a release that did not come up.
  it.each([['twice, first in the swap', true, 3], ['as a release that did not come up is rolled back', false, 1]] as const)(
    'hung up %s: the old release is back whole all the same, and nothing is owed to a next run (HB-2176)', async (_when, inSwap, status) => {
      const w = world();
      publish(w.base, 'v2.0.1', { restartRc: inSwap ? 0 : 1 });
      const [started, rolling, go] = ['started', 'rolling', 'go'].map((f) => join(w.root, f)) as [string, string, string];
      writeFileSync(join(w.bin, 'mv'), `#!/usr/bin/env bash
case "$1" in
  */.prev-release/*) if [ ! -e ${shellWord(rolling)} ]; then : > ${shellWord(rolling)}; n=0; while [ ! -e ${shellWord(go)} ] && [ $n -lt 200 ]; do sleep 0.05; n=$((n + 1)); done; fi ;;
  */node_modules) if [ ${shellWord(String(inSwap))} = true ] && [ ! -e ${shellWord(started)} ]; then : > ${shellWord(started)}; exec sleep 30; fi ;;
esac
exec ${shellWord(systemTool('mv'))} "$@"
`, { mode: 0o755 });
      const p = spawn('bash', [join(w.install, 'scripts', 'upgrade.sh'), 'v2.0.1'], {
        detached: true, stdio: ['ignore', 'pipe', 'pipe'],
        env: { PATH: w.path, HOME: w.home, TMPDIR: join(w.home, 'tmp'), HATCHABOT_BUNDLE_BASE: w.baseURL, HATCHABOT_UPGRADE_IMAGE: '0' },
      });
      let out = '';
      p.stdout!.on('data', (c) => (out += c)); p.stderr!.on('data', (c) => (out += c));
      const ended = new Promise<number | null>((r) => p.on('close', r));
      try {
        if (inSwap) { await until('the swap', () => existsSync(started)); process.kill(-p.pid!, 'SIGHUP'); }
        await until('the rollback', () => existsSync(rolling));
        process.kill(-p.pid!, 'SIGHUP'); writeFileSync(go, '');
        expect(await ended, out).toBe(status);
      } finally { if (p.exitCode === null && p.signalCode === null) process.kill(-p.pid!, 'SIGKILL'); }
      expect(read(join(w.install, 'VERSION'))).toBe('v2.0.0');
      expect(JSON.parse(read(join(w.install, 'BUNDLE.json'))).tag).toBe('v2.0.0');
      expect(existsSync(join(w.install, 'node_modules'))).toBe(true);
      expect(readdirSync(w.install).filter((f) => /^\.(swapping|prev-release|rollback)/.test(f) && f !== '.prev-release')).toEqual([]);
      expect(existsSync(join(w.install, '.prev-release', 'node_modules'))).toBe(false);
    });

  it('a rollback writes its time beside the database before the old release is restarted; an upgrade that comes up writes none (HB-0840)', () => {
    const w = world();
    const mark = join(w.install, 'data', 'hatchabot.sqlite.rolled-back');
    // The old release's restart: it says whether the note was there when it ran.
    writeFileSync(join(w.install, 'scripts', 'restart.sh'), `#!/usr/bin/env bash\n[ -e ${shellWord(mark)} ] && echo marked > ${shellWord(join(w.root, 'old-restart'))}\nexit 0\n`, { mode: 0o755 });
    // The new release's restart.sh: the service manager restarted it (the record
    // told, as restart.sh tells it), and it did not answer.
    publish(w.base, 'v2.0.1', { restart: '#!/usr/bin/env bash\n[ -z "${HATCHABOT_RESTART_RECORD:-}" ] || echo started >> "$HATCHABOT_RESTART_RECORD"\nexit 1\n' });
    const r = upgrade(w, 'v2.0.1');
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(read(join(w.install, 'VERSION'))).toBe('v2.0.0');
    expect(read(mark)).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ\n$/);
    expect(read(join(w.root, 'old-restart'))).toBe('marked\n');

    // One that failed before the service manager restarted anything: v2.0.0 never stopped, and nothing is written (review of HB-0840).
    const early = world();
    publish(early.base, 'v2.0.1', { restartRc: 1 });
    const e = upgrade(early, 'v2.0.1');
    expect(e.status, e.stdout + e.stderr).toBe(1);
    expect(read(join(early.install, 'VERSION'))).toBe('v2.0.0');
    expect(existsSync(join(early.install, 'data', 'hatchabot.sqlite.rolled-back'))).toBe(false);

    const v = world();
    publish(v.base, 'v2.0.1');
    expect(upgrade(v, 'v2.0.1').status).toBe(0);
    expect(existsSync(join(v.install, 'data', 'hatchabot.sqlite.rolled-back'))).toBe(false);
    // Named back to an older release: a rollback too.
    publish(v.base, 'v2.0.0');
    const back = upgrade(v, 'v2.0.0');
    expect(back.status, back.stdout + back.stderr).toBe(0);
    expect(read(join(v.install, 'VERSION'))).toBe('v2.0.0');
    expect(existsSync(join(v.install, 'data', 'hatchabot.sqlite.rolled-back'))).toBe(true);
  });

  it('an older release named that never starts: the note there before is put back as it was, not removed (HB-1455)', () => {
    const w = world();
    publish(w.base, 'v2.0.1');
    expect(upgrade(w, 'v2.0.1').status).toBe(0);
    // A note kept for a later release's holds; v2.0.0's restart fails before the service manager restarted anything.
    const mark = join(w.install, 'data', 'hatchabot.sqlite.rolled-back');
    writeFileSync(mark, '2026-11-01T10:00:00Z\n');
    publish(w.base, 'v2.0.0', { restartRc: 1 });
    const back = upgrade(w, 'v2.0.0');
    expect(back.status, back.stdout + back.stderr).toBe(1);
    expect(read(join(w.install, 'VERSION'))).toBe('v2.0.1');
    expect(read(mark)).toBe('2026-11-01T10:00:00Z\n');
    expect(existsSync(`${mark}.prev`)).toBe(false);
  });

  /**
   * v2.0.0's restart.sh: it tells the record as restart.sh does, and comes up
   * only once `up` is there; asked only whether it serves
   * (HATCHABOT_RESTART_PROBE), it restarts nothing and logs `probe`.
   */
  const comesUpWhen = (w: ReturnType<typeof world>) => {
    const up = join(w.root, 'up'), calls = join(w.root, 'old-restarts');
    writeFileSync(join(w.install, 'scripts', 'restart.sh'), `#!/usr/bin/env bash\nif [ -n "\${HATCHABOT_RESTART_PROBE:-}" ]; then echo probe >> ${shellWord(calls)}; [ -e ${shellWord(up)} ]; exit; fi\necho "back=\${HATCHABOT_RESTART_BACK:-}" >> ${shellWord(calls)}\n[ -z "\${HATCHABOT_RESTART_RECORD:-}" ] || echo back >> "$HATCHABOT_RESTART_RECORD"\n[ -e ${shellWord(up)} ]\n`, { mode: 0o755 });
    return { up: () => writeFileSync(up, ''), calls: () => read(calls).split('\n').filter(Boolean) };
  };
  const PUT_BACK = 'from v2.0.0\npins-recorded\nsays-started\nrestarted\nput-back\nback\n';
  /** v2.0.1's restart.sh: the service manager restarted it (the record told), and it did not answer. */
  const STARTS_DOWN = '#!/usr/bin/env bash\n[ -z "${HATCHABOT_RESTART_RECORD:-}" ] || echo started >> "$HATCHABOT_RESTART_RECORD"\nexit 1\n';
  const timer = (w: ReturnType<typeof world>) => upgrade(w, 'stable', '', { HATCHABOT_UPGRADE_REPAIR_ONLY: '1', HATCHABOT_UPGRADE_BY_TIMER: '1' });
  const KEPT = '2026-11-01T10:00:00Z\n';

  it('a rollback whose restart back does not come up keeps a record in .swapping and says so; the next run restarts it again, and writes no note (HB-1456)', () => {
    const w = world();
    const old = comesUpWhen(w);
    const mark = join(w.install, 'data', 'hatchabot.sqlite.rolled-back'), sw = join(w.install, '.swapping');
    publish(w.base, 'v2.0.1', { restart: STARTS_DOWN });
    const r = upgrade(w, 'v2.0.1');
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stdout).toContain(`v2.0.0 is back in ${w.install}, but it did not come up (above). ${sw} stays: the next upgrade restarts it again if it is still not serving (1 of 3).`);
    expect(r.stdout).not.toContain('Then run');
    expect(read(join(w.install, 'VERSION'))).toBe('v2.0.0');
    expect(read(sw)).toBe(`${PUT_BACK}tries 1\n`);
    expect(read(mark)).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ\n$/); // v2.0.1 started
    // v2.0.0 has kept holds since the note was taken: the next run asks, restarts it, and writes no note over them.
    writeFileSync(mark, KEPT);
    const again = timer(w);
    expect(again.status, again.stdout + again.stderr).toBe(6);
    expect(again.stdout).toContain(`v2.0.0 was put back in ${w.install} by an earlier run, whose restart of it did not come up or was cut off.`);
    expect(again.stdout).toContain('(2 of 3)');
    expect(read(sw)).toBe(`${PUT_BACK}tries 1\nback\ntries 2\n`);
    // Come up since, slow to start: asked, it is left serving, not restarted, and its record goes.
    old.up();
    const up = timer(w);
    expect(up.status, up.stdout + up.stderr).toBe(0);
    expect(up.stdout).toContain(`v2.0.0 is back in ${w.install} and serving now, so ${sw} is removed.`);
    expect(existsSync(sw)).toBe(false);
    expect(read(mark)).toBe(KEPT);
    expect(read(join(w.install, 'VERSION'))).toBe('v2.0.0');
    expect(old.calls()).toEqual(['back=1', 'probe', 'back=1', 'probe']);
  });

  it('a .swapping kept for a release put back that does not come up stops no upgrade to a newer one, which goes on (review of HB-1456)', () => {
    const w = world();
    const old = comesUpWhen(w);
    const sw = join(w.install, '.swapping');
    publish(w.base, 'v2.0.1', { restart: STARTS_DOWN });
    expect(upgrade(w, 'v2.0.1').status).toBe(1);
    expect(read(sw)).toBe(`${PUT_BACK}tries 1\n`);
    // A newer release, which comes up where v2.0.0 does not.
    publish(w.base, 'v2.0.2');
    const r = upgrade(w, 'v2.0.2');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('(2 of 3)');
    expect(r.stdout).toContain(`Going on to v2.0.2, which may come up where v2.0.0 does not: this upgrade's own record has taken the place of ${sw}.`);
    expect(r.stdout).toContain('Now on v2.0.2.');
    expect(read(join(w.install, 'VERSION'))).toBe('v2.0.2');
    expect(existsSync(sw)).toBe(false);
    expect(old.calls()).toEqual(['back=1', 'probe', 'back=1']);
    expect(read(join(w.home, '.config', 'hatchabot', 'channel')).trim()).toBe('v2.0.2');
  }, upgradesAllowance(4));

  it.skipIf(!existsSync('/dev/full'))('a run going on from a kept .swapping whose first record the full disk stops: the kept record is never cut short, 5, and it stays for the next run (HB-1468)', () => {
    const w = world();
    comesUpWhen(w);
    const sw = join(w.install, '.swapping');
    publish(w.base, 'v2.0.1', { restart: STARTS_DOWN });
    expect(upgrade(w, 'v2.0.1').status).toBe(1);
    publish(w.base, 'v2.0.2');
    // The disk is full where the record is written; df, asked before the rollback, notes the kept record as it is then.
    symlinkSync('/dev/full', `${sw}.tmp`);
    const bin = join(w.root, 'full-at-record'); mkdirSync(bin);
    const seen = join(w.root, 'record-at-df');
    writeFileSync(join(bin, 'df'), `#!/bin/sh\ncat ${shellWord(sw)} > ${shellWord(seen)} 2>/dev/null || : > ${shellWord(seen)}\necho "Filesystem 1024-blocks Used Available Capacity Mounted on"\necho "/dev/made-up 1000000 989760 10240 99% /"\n`, { mode: 0o755 });
    const r = upgrade(w, 'v2.0.2', bin);
    expect(r.status, r.stdout + r.stderr).toBe(5);
    expect(r.stdout).toContain('(2 of 3)');
    const kept = `${PUT_BACK}tries 1\nback\ntries 2\n`;
    expect(read(seen)).toBe(kept); // whole while the run was failing, not only once its rollback wrote it back
    expect(read(sw)).toBe(kept);
    expect(existsSync(`${sw}.tmp`)).toBe(false);
    expect(read(join(w.install, 'VERSION'))).toBe('v2.0.0');
  });

  /** The channel timer's tick, its channel naming `stable` (raw.githubusercontent answered for it; the API never). */
  const channelTick = (w: ReturnType<typeof world>, stable: string) => {
    const bin = join(w.root, 'channels-curl'); mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'curl'), `#!/usr/bin/env bash\ncase "$*" in *raw.githubusercontent*) echo '{"stable":"${stable}"}'; exit 0 ;; *api.github*) exit 7 ;; esac\nexec ${shellWord(join(w.bin, 'curl'))} "$@"\n`, { mode: 0o755 });
    return () => spawnSync('bash', [join(w.install, 'scripts', 'follow-channel.sh'), 'stable'], {
      encoding: 'utf8', timeout: 60_000,
      env: { PATH: `${pathEntry(bin)}:${w.path}`, HOME: w.home, TMPDIR: join(w.home, 'tmp'), HATCHABOT_BUNDLE_BASE: w.baseURL, HATCHABOT_UPGRADE_IMAGE: '0' },
    });
  };

  it('the channel timer counts no try of a release that is the one put back and not up: nothing was tried (review of HB-1456)', () => {
    const w = world();
    comesUpWhen(w);
    publish(w.base, 'v2.0.1', { restart: STARTS_DOWN });
    expect(upgrade(w, 'v2.0.1').status).toBe(1);
    // The channel names v2.0.0, the release put back.
    const tick = channelTick(w, 'v2.0.0');
    const state = join(w.home, '.local', 'state', 'hatchabot');
    for (let i = 0; i < 2; i++) {
      const r = tick();
      expect(r.status, r.stdout + r.stderr).toBe(1);
      expect(r.stdout).toContain('v2.0.0 is on this machine but not up (above), and there was nothing to upgrade it to. This does not count against v2.0.0.');
      expect(r.stdout).not.toMatch(/of 8\)/);
      expect(readdirSync(state).filter((n) => n.startsWith('follow-channel-'))).toEqual([]);
    }
  });

  it('a channel naming an older release than the one put back and not up: "Going on" is not said, as nothing went on, and the timer names the release that is not up (review of HB-1456)', () => {
    const w = world();
    publish(w.base, 'v2.0.1');
    expect(upgrade(w, 'v2.0.1').status).toBe(0);
    const old = comesUpWhen(w); // v2.0.1's restart.sh now
    const sw = join(w.install, '.swapping');
    publish(w.base, 'v2.0.2', { restart: STARTS_DOWN });
    expect(upgrade(w, 'v2.0.2').status).toBe(1);
    expect(read(sw)).toBe(`${PUT_BACK.replace('v2.0.0', 'v2.0.1')}tries 1\n`);
    // The machine follows stable again, which still names v2.0.0.
    writeFileSync(join(w.home, '.config', 'hatchabot', 'channel'), 'stable\n');
    const r = channelTick(w, 'v2.0.0')();
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stdout).toContain('(2 of 3)');
    expect(r.stdout).toContain('On v2.0.1, which is newer than stable (v2.0.0). Nothing to do');
    expect(r.stdout).not.toContain('Going on');
    expect(r.stdout).toContain('v2.0.1 is on this machine but not up (above), and there was nothing to upgrade it to. This does not count against v2.0.0.');
    expect(read(join(w.install, 'VERSION'))).toBe('v2.0.1');
    expect(read(sw)).toBe(`${PUT_BACK.replace('v2.0.0', 'v2.0.1')}tries 1\nback\ntries 2\n`);
    expect(old.calls()).toEqual(['back=1', 'probe', 'back=1']);
  });

  it('the channel\'s release set aside, with a release put back that is not up: the tick says it looks again at that one, not that it repairs an upgrade cut off, and past the cap only asks (review of HB-1456)', () => {
    const w = world();
    const old = comesUpWhen(w);
    publish(w.base, 'v2.0.1', { restart: STARTS_DOWN });
    expect(upgrade(w, 'v2.0.1').status).toBe(1);
    const state = join(w.home, '.local', 'state', 'hatchabot');
    const key = spawnSync('bash', ['-c', 'printf %s "$1" | cksum | cut -d" " -f1', '_', w.install], { encoding: 'utf8', env: scriptEnv(w.home, '/usr/bin:/bin') }).stdout.trim();
    writeFileSync(join(state, `follow-channel-failed-${key}`), 'v2.0.1\n');
    const tick = channelTick(w, 'v2.0.1');
    for (const n of [2, 3, 3]) {
      const r = tick();
      expect(r.status, r.stdout + r.stderr).toBe(1);
      expect(r.stdout).toContain("v2.0.1 was set aside, so it is not tried again; the channel's next release will be. This tick looks again at v2.0.0, which was not up, and only that.");
      expect(r.stdout).not.toContain('repairs the upgrade that was cut off');
      expect(r.stdout).toContain(n < 3 ? `(${n} of 3)` : 'after 3 tries to restart it, so upgrades stop restarting it');
    }
    expect(old.calls()).toEqual(['back=1', 'probe', 'back=1', 'probe', 'back=1', 'probe']);
  });

  it('the repair of a swap cut off once restarted: a restart back that does not come up keeps a record and says 6; the next run asks, and finds it up (HB-1456)', () => {
    const w = world();
    const old = comesUpWhen(w);
    const sw = join(w.install, '.swapping');
    // The restart onto v2.0.1 is killed with the upgrade.
    publish(w.base, 'v2.0.1', { restart: '#!/usr/bin/env bash\nkill -9 "$PPID"\nexit 1\n' });
    expect(upgrade(w, 'v2.0.1').signal).toBe('SIGKILL');
    expect(read(sw)).toMatch(/\nrestarted\n$/);
    const repair = timer(w);
    expect(repair.status, repair.stdout + repair.stderr).toBe(6);
    expect(repair.stdout).toContain('was cut off part-way — putting v2.0.0 back first');
    expect(repair.stdout).toContain(`v2.0.0 is back in ${w.install}, but it did not come up (above). ${sw} stays: the next upgrade restarts it again if it is still not serving (1 of 3).`);
    expect(read(join(w.install, 'VERSION'))).toBe('v2.0.0');
    expect(read(sw)).toBe(`${PUT_BACK}tries 1\n`);
    expect(existsSync(join(w.install, '.prev-release'))).toBe(false);
    old.up();
    const again = timer(w);
    expect(again.status, again.stdout + again.stderr).toBe(0);
    expect(existsSync(sw)).toBe(false);
    expect(old.calls()).toEqual(['back=1', 'probe']);
    expect(existsSync(join(w.install, 'data', 'hatchabot.sqlite.rolled-back'))).toBe(false); // v2.0.1 never said it started
    for (const kept of ['scripts/upgrade.sh', '.bundle-files', '.node/bin/node', 'node_modules', 'BUNDLE.json']) expect(existsSync(join(w.install, kept)), kept).toBe(true);
  });

  it('a repair cut off once the files are back, before their restart: the record left is that restart\'s, so the next run restarts it, and the note was written first (review of HB-1456)', () => {
    const w = world();
    const old = comesUpWhen(w);
    const sw = join(w.install, '.swapping'), mark = join(w.install, 'data', 'hatchabot.sqlite.rolled-back');
    // v2.0.1 started, and the upgrade was killed there.
    publish(w.base, 'v2.0.1', { restart: '#!/usr/bin/env bash\n[ -z "${HATCHABOT_RESTART_RECORD:-}" ] || echo started >> "$HATCHABOT_RESTART_RECORD"\nkill -9 "$PPID"\nexit 1\n' });
    expect(upgrade(w, 'v2.0.1').signal).toBe('SIGKILL');
    // The repair, killed as it lets go of the dependencies' lock with the files back.
    const bin = join(w.root, 'killer-rm'); mkdirSync(bin);
    writeFileSync(join(bin, 'rm'), `#!/usr/bin/env bash\ncase "$*" in *deps-*.lock.d*) grep -qx put-back ${shellWord(sw)} 2>/dev/null && kill -9 "$PPID" ;; esac\nexec ${shellWord(REAL_RM)} "$@"\n`, { mode: 0o755 });
    const cut = upgrade(w, 'stable', bin, { HATCHABOT_UPGRADE_REPAIR_ONLY: '1', HATCHABOT_UPGRADE_BY_TIMER: '1' });
    expect(cut.signal, cut.stdout + cut.stderr).toBe('SIGKILL');
    expect(read(join(w.install, 'VERSION'))).toBe('v2.0.0');
    expect(read(sw)).toBe('from v2.0.0\npins-recorded\nsays-started\nrestarted\nput-back\n');
    expect(read(mark)).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ\n$/); // v2.0.1 started
    old.up();
    const again = timer(w);
    expect(again.status, again.stdout + again.stderr).toBe(0);
    expect(existsSync(sw)).toBe(false);
    // Restarted, not asked: before the service manager restarted it back, what answers may be v2.0.1.
    expect(old.calls()).toEqual(['back=1']);
  });

  it('another install of the dependencies holding their lock: the swap, which moves node_modules too, waits with nothing changed, then goes on once it is free (review of HB-1212)', async () => {
    const w = world();
    publish(w.base, 'v2.0.1');
    // The npm holding it: this test's own process stands for it, alive throughout.
    const start = spawnSync('ps', ['-o', 'lstart=', '-p', String(process.pid)], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', LC_ALL: 'C', TZ: 'UTC0' } }).stdout.trim().replace(/\s+/g, ' ');
    expect(start).not.toBe('');
    const sum = spawnSync('bash', ['-c', 'printf %s "$1" | cksum | cut -d" " -f1', '_', w.install], { encoding: 'utf8', env: scriptEnv(w.home, '/usr/bin:/bin') }).stdout.trim();
    const lock = join(w.home, '.local', 'state', 'hatchabot', `deps-${sum}.lock.d`);
    mkdirSync(lock, { recursive: true }); writeFileSync(join(lock, 'owner'), `${process.pid} ${start}\n`);
    // Each one-second wait for the lock, written down: a look that found it held.
    const shims = join(w.root, 'looks-bin'), looks = join(w.root, 'lock-looks');
    mkdirSync(shims);
    writeFileSync(join(shims, 'sleep'), `#!/usr/bin/env bash\n[ "$*" != 1 ] || echo look >> ${shellWord(looks)}\nexec /bin/sleep "$@"\n`, { mode: 0o755 });
    const lookedAt = () => (existsSync(looks) ? readFileSync(looks, 'utf8').split('\n').filter(Boolean).length : 0);
    const p = spawn('bash', [join(w.install, 'scripts', 'upgrade.sh'), 'v2.0.1'], {
      env: { PATH: `${pathEntry(shims)}:${w.path}`, HOME: w.home, TMPDIR: join(w.home, 'tmp'), HATCHABOT_BUNDLE_BASE: w.baseURL, HATCHABOT_UPGRADE_IMAGE: '0' },
    });
    let out = '', ended = false;
    p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { out += d; });
    const done = new Promise<number | null>((res) => p.on('close', (code) => { ended = true; res(code); }));
    try {
      await until('the swap to wait for the lock, or end', () => out.includes('Waiting for an install of the dependencies') || ended, { ms: 30_000 });
      expect(out).toContain('Waiting for an install of the dependencies in');
      // Not a moment's grace but two more looks: the lock still held each time, it waits on with nothing changed.
      const before = lookedAt();
      await until('the swap to look at the held lock twice more', () => lookedAt() >= before + 2 || ended);
      expect(ended, out).toBe(false);
      expect(read(join(w.install, 'VERSION'))).toBe('v2.0.0');
      expect(existsSync(join(w.install, '.prev-release'))).toBe(false);
      expect(existsSync(join(w.install, '.swapping'))).toBe(false);
    } finally {
      rmSync(lock, { recursive: true, force: true }); // the npm done
    }
    expect(await done, out).toBe(0);
    expect(read(join(w.install, 'VERSION'))).toBe('v2.0.1');
    expect(existsSync(lock)).toBe(false); // let go
  }, 60_000);

  it('a release that does not come up, and a rollback that cannot have the dependencies\' lock: what to run next is said, still 1, and the record stays (review of HB-1212)', () => {
    const w = world();
    const start = spawnSync('ps', ['-o', 'lstart=', '-p', String(process.pid)], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', LC_ALL: 'C', TZ: 'UTC0' } }).stdout.trim().replace(/\s+/g, ' ');
    expect(start).not.toBe('');
    const sum = spawnSync('bash', ['-c', 'printf %s "$1" | cksum | cut -d" " -f1', '_', w.install], { encoding: 'utf8', env: scriptEnv(w.home, '/usr/bin:/bin') }).stdout.trim();
    const lock = join(w.home, '.local', 'state', 'hatchabot', `deps-${sum}.lock.d`);
    // The new release's restart fails, with another npm holding the lock meanwhile (this test's process stands for it).
    publish(w.base, 'v2.0.1', { restart: `#!/usr/bin/env bash\nmkdir -p ${shellWord(lock)}\nprintf '%s\\n' '${process.pid} ${start}' > ${shellWord(join(lock, 'owner'))}\nexit 1\n` });
    // Half an hour of one-second waits, made instant: only `sleep 1`, the lock's.
    const fast = join(w.root, 'fast'); mkdirSync(fast);
    writeFileSync(join(fast, 'sleep'), '#!/bin/bash\n[ "$1" = 1 ] && exit 0\nexec /bin/sleep "$@"\n', { mode: 0o755 });
    // Its own timeout: the half-hour of waits, instant, still takes some 50 s.
    const r = spawnSync('bash', [join(w.install, 'scripts', 'upgrade.sh'), 'v2.0.1'], {
      encoding: 'utf8', timeout: 180_000,
      env: { PATH: `${pathEntry(fast)}:${w.path}`, HOME: w.home, TMPDIR: join(w.home, 'tmp'), HATCHABOT_BUNDLE_BASE: w.baseURL, HATCHABOT_UPGRADE_IMAGE: '0', HATCHABOT_DEPS_WAIT_SECS: '3' },
    });
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stdout).toContain("for half an hour, so v2.0.0's files were left in");
    expect(r.stdout).toContain('So the rollback did not finish either: v2.0.0 is not back as it was.\nThen run hatchabot upgrade: it puts v2.0.0 back first, from its record.'); // HB-1383
    expect(existsSync(join(w.install, '.swapping'))).toBe(true); // the record stays
  }, 200_000);

  it('a checksum that does not match, or no bundle yet for what a channel names, changes nothing (exit 3: tried again later)', () => {
    const w = world();
    publish(w.base, 'v2.0.1', { badHash: true });
    const bad = upgrade(w, 'v2.0.1');
    expect(bad.status, bad.stdout + bad.stderr).toBe(3);
    expect(bad.stdout).toContain('checksum does not match');
    const none = upgrade(w, 'stable', '', { HATCHABOT_UPGRADE_BY_TIMER: '1', HATCHABOT_UPGRADE_TARGET: 'v2.0.9' });
    expect(none.status).toBe(3);
    expect(none.stdout).toContain('No bundle for v2.0.9');
    expect(read(join(w.install, 'VERSION'))).toBe('v2.0.0');
  });

  describe('a version named by hand is a pin only once it is there (HB-0428)', () => {
    const channel = (w: ReturnType<typeof world>) => {
      const f = join(w.install, 'data', 'channel'), u = join(w.home, '.config', 'hatchabot', 'channel');
      return existsSync(f) ? read(f).trim() : existsSync(u) ? `user:${read(u).trim()}` : undefined;
    };
    it('one with no release is refused with exit 2, and the channel stays', () => {
      const w = world();
      writeFileSync(join(w.install, 'data', 'channel'), 'stable\n');
      const r = upgrade(w, 'v2.172.9');
      expect(r.status, r.stdout + r.stderr).toBe(2);
      expect(r.stdout).toContain('There is no release v2.172.9');
      expect(r.stdout).not.toContain('Pinned');
      expect(channel(w)).toBe('stable');
      expect(read(join(w.install, 'VERSION'))).toBe('v2.0.0');
    });
    it('and with none remembered, none is written', () => {
      const w = world();
      expect(upgrade(w, 'v2.172.9').status).toBe(2);
      expect(channel(w)).toBeUndefined();
    });
    it('a checksum that fails writes no pin; one that does not come up is taken back', () => {
      const w = world();
      writeFileSync(join(w.install, 'data', 'channel'), 'beta\n');
      publish(w.base, 'v2.0.1', { badHash: true });
      expect(upgrade(w, 'v2.0.1').status).toBe(3);
      expect(channel(w)).toBe('beta');
      publish(w.base, 'v2.0.2', { restartRc: 1 });
      const r = upgrade(w, 'v2.0.2');
      expect(r.status, r.stdout + r.stderr).toBe(1);
      expect(r.stdout).toContain('Not pinned to v2.0.2');
      expect(channel(w)).toBe('beta');
      expect(read(join(w.install, 'VERSION'))).toBe('v2.0.0');
    });
    it('one that comes up, or the one already here, is pinned', () => {
      const w = world();
      publish(w.base, 'v2.0.1');
      const r = upgrade(w, 'v2.0.1');
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(r.stdout).toContain('Pinned to v2.0.1');
      expect(channel(w)).toBe('user:v2.0.1'); // from before v2.169.0: the user's file
      rmSync(join(w.home, '.config', 'hatchabot', 'channel'));
      const again = upgrade(w, 'v2.0.1');
      expect(again.status).toBe(0);
      expect(again.stdout).toContain('Pinned to v2.0.1');
      expect(again.stdout).toContain('Already on v2.0.1');
      expect(channel(w)).toBe('user:v2.0.1');
    });
    it('a busy upgrade lock writes no pin', () => {
      const w = world();
      publish(w.base, 'v2.0.1');
      const key = spawnSync('sh', ['-c', 'printf %s "$1" | cksum | cut -d" " -f1', '_', w.install], { encoding: 'utf8', env: scriptEnv(w.home, '/usr/bin:/bin') }).stdout.trim();
      const lock = join(w.home, '.local', 'state', 'hatchabot', `upgrade-${key}.lock.d`);
      mkdirSync(lock, { recursive: true });
      writeFileSync(join(lock, 'owner'), String(process.pid)); // a holder that is alive
      expect(upgrade(w, 'v2.0.1').status).toBe(4);
      expect(channel(w)).toBeUndefined();
    });
  });

  describe('a full disk is named as one (HB-0438)', () => {
    const shimmed = (w: ReturnType<typeof world>, name: string, body: string) => {
      const bin = join(w.root, 'shims'); mkdirSync(bin, { recursive: true });
      writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
      return bin;
    };
    it('curl unable to write the download: exit 5 (the machine, not the release), the disk, and no word of a missing release (HB-0470)', () => {
      const w = world();
      const r = upgrade(w, 'stable', shimmed(w, 'curl', 'echo "curl: (23) Failure writing output to destination" >&2; exit 23'), { HATCHABOT_UPGRADE_BY_TIMER: '1', HATCHABOT_UPGRADE_TARGET: 'v2.0.1' });
      expect(r.status, r.stdout + r.stderr).toBe(5);
      expect(r.stdout).toMatch(/is full \(\d+ MB free\), so the v2\.0\.1 bundle could not be written there: nothing was changed\. Free about 1 GB/);
      expect(r.stdout).not.toContain('No bundle');
      expect(read(join(w.install, 'VERSION'))).toBe('v2.0.0');
    });
    it('a bundle download timeout leaves the installed release and registry intact (HB-0623)', () => {
      const w = world();
      const r = upgrade(w, 'stable', shimmed(w, 'curl', 'case " $* " in *" --connect-timeout 10 --max-time 900 --retry-max-time 900 "*) exit 28 ;; esac; exit 99'), { HATCHABOT_UPGRADE_BY_TIMER: '1', HATCHABOT_UPGRADE_TARGET: 'v2.0.1' });
      expect(r.status, r.stdout + r.stderr).toBe(3);
      expect(r.stdout).toMatch(/Timed out downloading.*v2\.0\.1.*nothing was changed/);
      expect(read(join(w.install, 'VERSION'))).toBe('v2.0.0');
      expect(read(join(w.install, 'data', 'hatchabot.sqlite'))).toBe('not really a database');
      expect(readdirSync(join(w.root, 'srv')).some((f) => f.startsWith('.hatchabot-next-'))).toBe(false);
    });
    it('tar out of space: the same, with what tar said', () => {
      const w = world();
      publish(w.base, 'v2.0.1');
      const r = upgrade(w, 'v2.0.1', shimmed(w, 'tar', 'echo "tar: hatchabot/VERSION: Cannot write: No space left on device"; exit 2'));
      expect(r.status, r.stdout + r.stderr).toBe(5);
      expect(r.stdout).toContain('No space left on device');
      expect(r.stdout).toMatch(/is full/);
      expect(r.stdout).not.toContain('Could not unpack');
    });
    it('a leftover the rm cannot remove: its own words, "remove them by hand", and nothing changed (seventh review)', () => {
      const w = world();
      publish(w.base, 'v2.0.1');
      mkdirSync(join(w.install, '.prev-release', 'scripts'), { recursive: true });
      const r = upgrade(w, 'v2.0.1', shimmed(w, 'rm', 'case "$*" in *.prev-release*) echo "rm: cannot remove \'.prev-release/scripts\': Operation not permitted" >&2; exit 1 ;; esac\nexec /bin/rm "$@"'));
      expect(r.status, r.stdout + r.stderr).toBe(3);
      expect(r.stdout).toContain(`Could not remove ${join(w.install, '.prev-release')} (above), so nothing was changed. Remove it by hand`);
      expect(read(join(w.install, 'VERSION'))).toBe('v2.0.0');
    });
    it('tar out of space in another language: still the disk, as tar is asked in English', () => {
      const w = world();
      publish(w.base, 'v2.0.1');
      const r = upgrade(w, 'v2.0.1', shimmed(w, 'tar', '[ "${LC_ALL:-}" = C ] && echo "tar: x: Cannot write: No space left on device" || echo "tar: x: Auf dem Gerät ist kein Speicherplatz mehr verfügbar"; exit 2'), { LC_ALL: 'de_DE.UTF-8', LANG: 'de_DE.UTF-8' });
      expect(r.status, r.stdout + r.stderr).toBe(5);
      expect(r.stdout).toMatch(/is full/);
      expect(r.stdout).not.toContain('Could not unpack');
    });
    it('a parent folder this user cannot write is not called a full disk', () => {
      if (process.getuid?.() === 0) return; // root writes anywhere
      const w = world();
      const parent = dirname(w.install);
      chmodSync(parent, 0o555);
      const r = upgrade(w, 'stable', '', { HATCHABOT_UPGRADE_BY_TIMER: '1', HATCHABOT_UPGRADE_TARGET: 'v2.0.1' });
      chmodSync(parent, 0o755);
      expect(r.status, r.stdout + r.stderr).toBe(5);
      expect(r.stdout).toContain(`This user cannot write to ${parent}`);
      expect(r.stdout).toContain('nothing was changed');
      expect(r.stdout).not.toMatch(/is full/);
      expect(read(join(w.install, 'VERSION'))).toBe('v2.0.0');
    });
    it('a mktemp that fails in a folder this user can write: room or permission, with the space free, never "full"', () => {
      const w = world();
      // Only the folder beside the install: its first mktemp, for its own copy, goes on.
      const mktemp = systemTool('mktemp');
      const r = upgrade(w, 'stable', shimmed(w, 'mktemp', `case "$*" in *.hatchabot-next-*) echo "mktemp: failed" >&2; exit 1 ;; esac\nexec ${shellWord(mktemp)} "$@"`), { HATCHABOT_UPGRADE_BY_TIMER: '1', HATCHABOT_UPGRADE_TARGET: 'v2.0.1' });
      expect(r.status, r.stdout + r.stderr).toBe(5);
      expect(r.stdout).toMatch(/no room or no permission there \(\d+ MB free\): nothing was changed/);
      expect(r.stdout).not.toMatch(/is full/);
    });
    it('a tar that fails for another reason is not the disk', () => {
      const w = world();
      publish(w.base, 'v2.0.1');
      const r = upgrade(w, 'v2.0.1', shimmed(w, 'tar', 'echo "gzip: stdin: not in gzip format"; exit 2'));
      expect(r.status).toBe(3);
      expect(r.stdout).toContain('Could not unpack the v2.0.1 bundle');
    });
    it('no room for the temporary copy of itself: exit 5, which the timer does not count against the release (HB-0470)', () => {
      const w = world();
      const r = upgrade(w, 'stable', shimmed(w, 'mktemp', 'echo "mktemp: failed to create file: No space left on device" >&2; exit 1'));
      expect(r.status, r.stdout + r.stderr).toBe(5);
      expect(r.stdout).toContain('a full disk?');
    });
    it('the network is the network', () => {
      const w = world();
      const r = upgrade(w, 'stable', shimmed(w, 'curl', 'exit 7'), { HATCHABOT_UPGRADE_BY_TIMER: '1', HATCHABOT_UPGRADE_TARGET: 'v2.0.1' });
      expect(r.status).toBe(3);
      expect(r.stdout).toContain('Could not download the v2.0.1 bundle (curl 7');
    });
  });
});

const REAL_MV = systemTool('mv');

describe('the channel timer and the upgrade\'s state folder (ninth review)', () => {
  it.skipIf(process.getuid?.() === 0)('a state folder this user cannot write in: the upgrade says 5, the machine\'s, and the timer never counts it against the release', () => {
    const w = world();
    publish(w.base, 'v2.0.1');
    const bin = join(w.root, 'channels-curl'); mkdirSync(bin);
    writeFileSync(join(bin, 'curl'), `#!/usr/bin/env bash\ncase "$*" in *raw.githubusercontent*) echo '{"stable":"v2.0.1"}'; exit 0 ;; *api.github*) exit 7 ;; esac\nexec ${shellWord(join(w.bin, 'curl'))} "$@"\n`, { mode: 0o755 });
    const state = join(w.home, '.local', 'state', 'hatchabot'); mkdirSync(state, { recursive: true });
    chmodSync(state, 0o555);
    try {
      const r = spawnSync('bash', [join(w.install, 'scripts', 'follow-channel.sh'), 'stable'], {
        encoding: 'utf8', timeout: 60_000,
        env: { PATH: `${pathEntry(bin)}:${w.path}`, HOME: w.home, TMPDIR: join(w.home, 'tmp'), HATCHABOT_BUNDLE_BASE: w.baseURL, HATCHABOT_UPGRADE_IMAGE: '0' },
      });
      expect(r.stdout).toContain('Could not take the upgrade lock');
      expect(r.stdout).toContain('does not count against v2.0.1');
      expect(r.status, r.stdout + r.stderr).toBe(1);
      expect(readdirSync(state).filter((n) => n.startsWith('follow-channel-failed'))).toEqual([]);
    } finally { chmodSync(state, 0o755); }
    expect(read(join(w.install, 'VERSION'))).toBe('v2.0.0');
  });
});

describe('a pin left by a kill, on a bundle install (HB-0428)', () => {
  const PIN = 'v2.170.0', file = (w: ReturnType<typeof world>) => join(w.install, 'data', 'channel');
  const userFile = (w: ReturnType<typeof world>) => join(w.home, '.config', 'hatchabot', 'channel');
  const keyOf = (w: ReturnType<typeof world>) => spawnSync('sh', ['-c', 'printf %s "$1" | cksum | cut -d" " -f1', '_', w.install], { encoding: 'utf8', env: scriptEnv(w.home, '/usr/bin:/bin') }).stdout.trim();
  const stateOf = (w: ReturnType<typeof world>) => join(w.home, '.local', 'state', 'hatchabot');
  const record = (w: ReturnType<typeof world>) => join(stateOf(w), `upgrade-${keyOf(w)}.pin`);
  /** A curl that answers for the channels file (never the network) and goes on for the file:// releases. */
  const offlineCurl = (w: ReturnType<typeof world>) => {
    const bin = join(w.root, 'curl-bin'); mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'curl'), `#!/usr/bin/env bash\ncase "$*" in *raw.githubusercontent*) echo asked >> ${shellWord(join(w.root, 'asked.log'))}; echo '{"stable":"v2.0.0"}'; exit 0 ;; *api.github*) exit 7 ;; esac\nexec ${shellWord(join(w.bin, 'curl'))} "$@"\n`, { mode: 0o755 });
    return pathEntry(bin);
  };
  const asked = (w: ReturnType<typeof world>) => (existsSync(join(w.root, 'asked.log')) ? read(join(w.root, 'asked.log')).trim().split('\n').length : 0);
  const tick = (w: ReturnType<typeof world>) => spawnSync('bash', [join(w.install, 'scripts', 'follow-channel.sh'), 'stable'], {
    encoding: 'utf8', timeout: 60_000,
    env: { PATH: `${offlineCurl(w)}:${w.path}`, HOME: w.home, TMPDIR: join(w.home, 'tmp'), HATCHABOT_BUNDLE_BASE: w.baseURL, HATCHABOT_UPGRADE_IMAGE: '0' },
  });
  /** `hatchabot upgrade <pin>` SIGKILLed: in the swap, or (`at: 'pin'`) with the pin written and nothing moved yet. */
  const cut = (w: ReturnType<typeof world>, pin = PIN, at: 'swap' | 'pin' = 'swap') => {
    publish(w.base, pin);
    const bin = join(w.root, `killer-${at}`); mkdirSync(bin, { recursive: true });
    if (at === 'swap') {
      const mv = systemTool('mv');
      writeFileSync(join(bin, 'mv'), `#!/usr/bin/env bash\n${shellWord(mv)} "$@" || exit $?\ncase "$1" in */.hatchabot-next-*/hatchabot/BUNDLE.json) kill -9 "$PPID" ;; esac\n`, { mode: 0o755 });
    } else {
      const mkdir = systemTool('mkdir');
      writeFileSync(join(bin, 'mkdir'), `#!/usr/bin/env bash\ncase "$*" in *.prev-release*) kill -9 "$PPID"; exit 1 ;; esac\nexec ${shellWord(mkdir)} "$@"\n`, { mode: 0o755 });
    }
    const r = upgrade(w, pin, bin);
    expect(r.signal, r.stdout + r.stderr).toBe('SIGKILL');
    return r;
  };
  const gone = (w: ReturnType<typeof world>, pin = PIN) => rmSync(join(w.base, pin), { recursive: true, force: true });
  const onOld = (w: ReturnType<typeof world>) => {
    expect(read(join(w.install, 'VERSION'))).toBe('v2.0.0');
    expect(JSON.parse(read(join(w.install, 'BUNDLE.json'))).tag).toBe('v2.0.0');
    expect(existsSync(join(w.install, '.swapping'))).toBe(false);
    expect(existsSync(record(w))).toBe(false);
  };

  it('the repair cannot get the release: the machine follows its channel again, and the next tick asks it', () => {
    const w = world();
    writeFileSync(file(w), 'stable\n');
    cut(w);
    expect(read(file(w)).trim()).toBe(PIN);
    expect(existsSync(join(w.install, '.swapping'))).toBe(true);
    gone(w);
    const r = tick(w);
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stdout).toContain('cut off part-way — putting v2.0.0 back first');
    expect(r.stdout).toContain(`Not pinned to ${PIN}`);
    expect(r.stdout).toContain('is no longer pinned to it');
    expect(r.stdout).not.toContain('tried again later');
    onOld(w);
    expect(read(file(w)).trim()).toBe('stable');
    const next = tick(w);
    expect(next.status, next.stdout + next.stderr).toBe(0);
    expect(asked(w)).toBe(1); // the channel, asked: the timer is not quiet
  });
  it('the release does not come up on that try: the same', () => {
    const w = world();
    writeFileSync(file(w), 'beta\n');
    cut(w);
    publish(w.base, PIN, { restartRc: 1 });
    const r = tick(w);
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stdout).toContain(`Not pinned to ${PIN}`);
    onOld(w);
    expect(read(file(w)).trim()).toBe('beta');
  });
  it('the release does come up on that try: the pin was meant, and it stays, with the timer quiet', () => {
    const w = world();
    writeFileSync(file(w), 'stable\n');
    cut(w);
    const r = tick(w);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(read(join(w.install, 'VERSION'))).toBe(PIN);
    expect(read(file(w)).trim()).toBe(PIN);
    expect(existsSync(record(w))).toBe(false);
    const next = tick(w);
    expect(next.status).toBe(0);
    expect(next.stdout).toBe('');
    expect(asked(w)).toBe(0);
  });
  it('a pin made on purpose and completed stays through ticks, and leaves no record', () => {
    const w = world();
    writeFileSync(file(w), 'stable\n');
    publish(w.base, PIN);
    expect(upgrade(w, PIN).status).toBe(0);
    expect(existsSync(record(w))).toBe(false);
    gone(w);
    const r = tick(w);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
    expect(read(file(w)).trim()).toBe(PIN);
  });
  it('the earlier pin comes back if there was one; with nothing before, nothing is left', () => {
    const w = world();
    writeFileSync(file(w), 'v2.169.5\n');
    cut(w); gone(w);
    expect(tick(w).status).toBe(1);
    onOld(w);
    expect(read(file(w)).trim()).toBe('v2.169.5');
    const w2 = world();
    cut(w2); gone(w2);
    expect(tick(w2).status).toBe(1);
    onOld(w2);
    expect(existsSync(file(w2))).toBe(false);
    expect(existsSync(userFile(w2))).toBe(false);
    expect(tick(w2).status).toBe(0);
    expect(asked(w2)).toBe(1); // the timer's own channel
  });
  it('a pin in the user\'s file, for a release from before v2.169.0, comes back out of it', () => {
    const w = world();
    writeFileSync(file(w), 'stable\n');
    mkdirSync(dirname(userFile(w)), { recursive: true }); writeFileSync(userFile(w), 'beta\n');
    cut(w, 'v2.0.1');
    expect(read(userFile(w)).trim()).toBe('v2.0.1');
    expect(existsSync(file(w))).toBe(false);
    gone(w, 'v2.0.1');
    expect(tick(w).status).toBe(1);
    onOld(w);
    expect(read(file(w)).trim()).toBe('stable');
    expect(read(userFile(w)).trim()).toBe('beta');
  });
  it('killed with the pin written and no swap begun: not quiet either', () => {
    const w = world();
    writeFileSync(file(w), 'stable\n');
    cut(w, PIN, 'pin');
    expect(read(file(w)).trim()).toBe(PIN);
    expect(existsSync(join(w.install, '.swapping'))).toBe(false);
    expect(existsSync(record(w))).toBe(true);
    gone(w);
    const r = tick(w);
    expect(r.status, r.stdout + r.stderr).toBe(1);
    onOld(w);
    expect(read(file(w)).trim()).toBe('stable');
  });
  it('a pin an earlier upgrade.sh left, with no record: taken off when the release does not end up here', () => {
    const w = world();
    mkdirSync(dirname(userFile(w)), { recursive: true }); writeFileSync(userFile(w), 'beta\n');
    writeFileSync(file(w), 'stable\n');
    cut(w); gone(w);
    rmSync(record(w));
    // What that upgrade.sh wrote: its swap's record does not say it writes pin records.
    writeFileSync(join(w.install, '.swapping'), read(join(w.install, '.swapping')).replace('pins-recorded\n', ''));
    const r = tick(w);
    expect(r.status, r.stdout + r.stderr).toBe(1);
    onOld(w);
    expect(existsSync(file(w))).toBe(false);
    expect(read(userFile(w)).trim()).toBe('beta'); // what is left of what it knew
  });
  it('a completed pin survives a later pin killed whose repair keeps failing, and a repair that works keeps it', () => {
    const w = world();
    writeFileSync(file(w), 'stable\n');
    publish(w.base, PIN);
    expect(upgrade(w, PIN).status).toBe(0);
    expect(read(file(w)).trim()).toBe(PIN);
    // Cut off on the way to a later one, from the pinned release.
    cut(w, 'v2.171.0');
    expect(read(file(w)).trim()).toBe('v2.171.0');
    expect(read(record(w))).toContain(`channel ${PIN}`);
    // Every try of the repair fails: the old release's files will not move back.
    const bin = join(w.root, 'no-mv'); mkdirSync(bin);
    const mv = systemTool('mv');
    writeFileSync(join(bin, 'mv'), `#!/usr/bin/env bash\ncase "$1" in */.prev-release/BUNDLE.json) exit 1 ;; esac\nexec ${shellWord(mv)} "$@"\n`, { mode: 0o755 });
    for (let i = 0; i < 3; i++) {
      const r = upgrade(w, 'stable', bin, { HATCHABOT_UPGRADE_BY_TIMER: '1', HATCHABOT_UPGRADE_TARGET: PIN });
      expect(r.status, r.stdout + r.stderr).toBe(3);
      expect(existsSync(join(w.install, '.swapping'))).toBe(true);
      expect(read(file(w)).trim(), `try ${i}: ${r.stdout}`).toBe(PIN);
      expect(existsSync(record(w))).toBe(false);
    }
    // It can be repaired at last: on the pinned release, still pinned, and the timer quiet.
    const fixed = tick(w);
    expect(fixed.status, fixed.stdout + fixed.stderr).toBe(0);
    expect(read(join(w.install, 'VERSION'))).toBe(PIN);
    expect(read(file(w)).trim()).toBe(PIN);
    expect(existsSync(join(w.install, '.swapping'))).toBe(false);
    expect(tick(w).stdout).toBe('');
    expect(asked(w)).toBe(0);
  });
  it('a channel named by hand after the kill wins: the record does not bring the old channel back', () => {
    const w = world();
    writeFileSync(file(w), 'beta\n');
    cut(w);
    const r = upgrade(w, 'stable', offlineCurl(w));
    expect(r.status, r.stdout + r.stderr).toBe(0);
    onOld(w);
    expect(read(file(w)).trim()).toBe('stable');
  });
  it('another version named by hand after the kill, and refused: back to the channel, not to the first pin', () => {
    const w = world();
    writeFileSync(file(w), 'stable\n');
    cut(w);
    const r = upgrade(w, 'v2.171.0');
    expect(r.status, r.stdout + r.stderr).toBe(2);
    onOld(w);
    expect(read(file(w)).trim()).toBe('stable');
    // And that second version fails once pinned: still the channel it started from.
    const w2 = world();
    writeFileSync(file(w2), 'stable\n');
    cut(w2);
    publish(w2.base, 'v2.171.0', { restartRc: 1 });
    const r2 = upgrade(w2, 'v2.171.0');
    expect(r2.status, r2.stdout + r2.stderr).toBe(1);
    onOld(w2);
    expect(read(file(w2)).trim()).toBe('stable');
  });
  it('killed once the release was up: the pin stands, and the record goes at the next tick', () => {
    const w = world();
    writeFileSync(file(w), 'stable\n');
    publish(w.base, PIN);
    expect(upgrade(w, PIN).status).toBe(0);
    writeFileSync(record(w), `pin ${PIN}\nchannel stable\nuser \n`);
    const r = tick(w);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(read(file(w)).trim()).toBe(PIN);
    expect(existsSync(record(w))).toBe(false);
  });
  it('with another upgrade running, the pin and its record wait for it', () => {
    const w = world();
    writeFileSync(file(w), 'stable\n');
    cut(w);
    const lock = join(stateOf(w), `upgrade-${keyOf(w)}.lock.d`);
    rmSync(lock, { recursive: true, force: true }); mkdirSync(lock, { recursive: true });
    writeFileSync(join(lock, 'owner'), String(process.pid));
    const r = tick(w);
    expect(r.status, r.stdout + r.stderr).toBe(0); // 4, another upgrade holding the lock, is routine (ninth review)
    expect(r.stdout).toContain('Another upgrade');
    expect(read(file(w)).trim()).toBe(PIN);
    expect(existsSync(record(w))).toBe(true);
    expect(existsSync(join(w.install, '.swapping'))).toBe(true);
  });
  it('the channel it goes back to is noted before the pin, and this run answers for the pin before it is written', () => {
    const src = read('scripts/upgrade.sh');
    const body = /^pin_named\(\) \{[\s\S]*?^\}$/m.exec(src)![0];
    const at = (t: string) => { expect(body).toContain(t); return body.indexOf(t); };
    expect(at('put_line "$PIN_RECORD"')).toBeLessThan(at('PIN_ON="$ARG"'));
    expect(at('PIN_ON="$ARG"')).toBeLessThan(at('remember_channel "$ARG" "$ARG"'));
  });
});

describe('a bundle swap that was cut off part-way (HB-0049)', () => {
  /** An mv that, once the new BUNDLE.json is in, kills the upgrade on the spot (SIGKILL: no trap runs). */
  const killer = (w: ReturnType<typeof world>) => {
    const bin = join(w.root, 'killer'); mkdirSync(bin);
    writeFileSync(join(bin, 'mv'), `#!/usr/bin/env bash
${shellWord(REAL_MV)} "$@" || exit $?
case "$1" in */.hatchabot-next-*/hatchabot/BUNDLE.json) kill -9 "$PPID" ;; esac
`, { mode: 0o755 });
    return bin;
  };

  it('the next run puts the previous release back before anything else, instead of "Already on vNEW"', () => {
    const w = world();
    publish(w.base, 'v2.0.1');
    const cut = upgrade(w, 'v2.0.1', killer(w));
    expect(cut.signal, cut.stdout + cut.stderr).toBe('SIGKILL');
    // Half old, half new: the new BUNDLE.json is in, the old VERSION still here.
    expect(JSON.parse(read(join(w.install, 'BUNDLE.json'))).tag).toBe('v2.0.1');
    expect(read(join(w.install, 'VERSION'))).toBe('v2.0.0');
    expect(existsSync(join(w.install, '.swapping'))).toBe(true);

    // A release that is not there: still repaired first, and on the old release whole.
    const offline = upgrade(w, 'v2.0.9');
    expect(offline.stdout).toContain('was cut off part-way — putting v2.0.0 back first');
    expect(offline.stdout).not.toContain('Already on');
    expect(offline.status, offline.stdout + offline.stderr).toBe(2);
    expect(read(join(w.install, 'VERSION'))).toBe('v2.0.0');
    expect(JSON.parse(read(join(w.install, 'BUNDLE.json'))).tag).toBe('v2.0.0');
    for (const gone of ['.swapping', '.prev-release']) expect(existsSync(join(w.install, gone)), gone).toBe(false);
    expect(readdirSync(join(w.root, 'srv')).filter((n) => n.startsWith('.hatchabot-next-'))).toEqual([]);

    const again = upgrade(w, 'v2.0.1');
    expect(again.status, again.stdout + again.stderr).toBe(0);
    expect(again.stdout).toContain('Now on v2.0.1.');
    expect(read(join(w.install, 'VERSION'))).toBe('v2.0.1');
    expect(read(join(w.install, '.env'))).toBe('HATCHABOT_SECRET_KEY=made-up\n');
    expect(read(join(w.install, 'data', 'hatchabot.sqlite'))).toBe('not really a database');
    expect(existsSync(join(w.install, '.swapping'))).toBe(false);
  }, upgradesAllowance(4));

  /** A shim mv that kills the upgrade when it moves `from` (before the move, or after it). */
  const cutAt = (w: ReturnType<typeof world>, from: string, when: 'before' | 'after') => {
    const bin = join(w.root, `cut-${when}`); mkdirSync(bin);
    const kill = `case "$1" in ${shellWord(from)}) kill -9 "$PPID"; exit 1 ;; esac`;
    writeFileSync(join(bin, 'mv'), `#!/usr/bin/env bash\n${when === 'before' ? kill + '\n' : ''}${shellWord(REAL_MV)} "$@" || exit $?\n${when === 'after' ? kill + '\n' : ''}`, { mode: 0o755 });
    return bin;
  };
  /** The next run, for a release that is not there: it must put v2.0.0 back whole before anything else. */
  const repaired = (w: ReturnType<typeof world>) => {
    const next = upgrade(w, 'v2.0.9');
    expect(next.stdout).toContain('was cut off part-way — putting v2.0.0 back first');
    expect(next.status, next.stdout + next.stderr).toBe(2);
    expect(read(join(w.install, 'VERSION'))).toBe('v2.0.0');
    expect(JSON.parse(read(join(w.install, 'BUNDLE.json'))).tag).toBe('v2.0.0');
    for (const gone of ['.swapping', '.prev-release']) expect(existsSync(join(w.install, gone)), gone).toBe(false);
  };

  it('a rollback cut off after putting one file back: the next run keeps that old file, not deletes it as the new one\'s (HB-0279)', () => {
    const w = world();
    publish(w.base, 'v2.0.1', { restartRc: 1 });
    // The new release does not come up; its rollback is killed once the old BUNDLE.json is back.
    const cut = upgrade(w, 'v2.0.1', cutAt(w, join(w.install, '.prev-release', 'BUNDLE.json'), 'after'));
    expect(cut.signal, cut.stdout + cut.stderr).toBe('SIGKILL');
    expect(JSON.parse(read(join(w.install, 'BUNDLE.json'))).tag).toBe('v2.0.0');
    expect(existsSync(join(w.install, '.prev-release', 'VERSION'))).toBe(true);
    repaired(w);
  });

  it('a rollback that cannot move the old scripts/ back keeps the new one, so the next run still has an upgrade.sh to repair it (HB-0487)', () => {
    const w = world();
    publish(w.base, 'v2.0.1', { restartRc: 1 });
    const bin = join(w.root, 'mv-fails'); mkdirSync(bin);
    writeFileSync(join(bin, 'mv'), `#!/usr/bin/env bash\ncase "$1" in */.prev-release/scripts) exit 1 ;; esac\nexec ${shellWord(REAL_MV)} "$@"\n`, { mode: 0o755 });
    const r = upgrade(w, 'v2.0.1', bin);
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stdout).toContain('Rolling back to v2.0.0');
    expect(existsSync(join(w.install, 'scripts', 'upgrade.sh'))).toBe(true);
    expect(existsSync(join(w.install, '.prev-release', 'scripts', 'upgrade.sh'))).toBe(true);
    expect(existsSync(join(w.install, '.swapping'))).toBe(true);
    repaired(w);
    expect(existsSync(join(w.install, '.rollback-aside'))).toBe(false);
  });

  describe('a rollback cut while it puts the old scripts/ back always leaves one to repair it (fourth review of HB-0487)', () => {
    /** An mv that kills the rollback once it has done the move `when` names (a test of the shell, after the real mv). */
    const killAfter = (w: ReturnType<typeof world>, name: string, when: string) => {
      const bin = join(w.root, name); mkdirSync(bin);
      writeFileSync(join(bin, 'mv'), `#!/usr/bin/env bash\n${shellWord(REAL_MV)} "$@" || exit $?\nINSTALL=${shellWord(w.install)}\nif ${when}; then kill -9 "$PPID"; fi\nexit 0\n`, { mode: 0o755 });
      return bin;
    };
    const cutRollback = (w: ReturnType<typeof world>, bin: string) => {
      publish(w.base, 'v2.0.1', { restartRc: 1 });
      const r = upgrade(w, 'v2.0.1', bin);
      expect(r.signal, r.stdout + r.stderr).toBe('SIGKILL');
      expect(r.stdout).toContain('Rolling back to v2.0.0');
    };

    it('cut once .swapping is struck for scripts/: the new scripts/ is still there, and the next run puts the old one in', () => {
      const w = world();
      // The strike's `mv -f .swapping.tmp .swapping`, in the rollback (something is held or beside).
      cutRollback(w, killAfter(w, 'cut-strike', '[ "$2" = "$INSTALL/.swapping.tmp" ] && { [ -e "$INSTALL/.rollback-aside" ] || [ -e "$INSTALL/.rollback-scripts" ]; }'));
      expect(existsSync(join(w.install, 'scripts', 'upgrade.sh')), 'scripts/upgrade.sh').toBe(true);
      repaired(w);
      expect(existsSync(join(w.install, 'scripts', 'upgrade.sh'))).toBe(true);
      for (const gone of ['.rollback-aside', '.rollback-scripts']) expect(existsSync(join(w.install, gone)), gone).toBe(false);
    });

    it('cut once the old scripts/ is beside it: the next run sends it back and puts it in', () => {
      const w = world();
      cutRollback(w, killAfter(w, 'cut-beside', '[ "$2" = "$INSTALL/.rollback-scripts" ]'));
      expect(existsSync(join(w.install, 'scripts', 'upgrade.sh'))).toBe(true);
      expect(existsSync(join(w.install, '.rollback-scripts', 'upgrade.sh'))).toBe(true);
      repaired(w);
      for (const gone of ['.rollback-aside', '.rollback-scripts']) expect(existsSync(join(w.install, gone)), gone).toBe(false);
    });

    it('cut between the two renames (the one moment with no scripts/): the new upgrade.sh, held, repairs it run by hand', () => {
      const w = world();
      cutRollback(w, killAfter(w, 'cut-gap', '[ "$1" = "$INSTALL/scripts" ] && [ "$2" = "$INSTALL/.rollback-aside" ]'));
      expect(existsSync(join(w.install, 'scripts'))).toBe(false);
      expect(existsSync(join(w.install, '.rollback-scripts', 'upgrade.sh'))).toBe(true);
      const r = spawnSync('bash', [join(w.install, '.rollback-aside', 'upgrade.sh'), 'v2.0.9'], {
        encoding: 'utf8', timeout: 60_000,
        env: { PATH: w.path, HOME: w.home, TMPDIR: join(w.home, 'tmp'), HATCHABOT_BUNDLE_BASE: w.baseURL, HATCHABOT_UPGRADE_IMAGE: '0' },
      });
      expect(r.stdout).toContain('was cut off part-way — putting v2.0.0 back first');
      expect(r.status, r.stdout + r.stderr).toBe(2);
      expect(read(join(w.install, 'VERSION'))).toBe('v2.0.0');
      expect(existsSync(join(w.install, 'scripts', 'upgrade.sh'))).toBe(true);
      for (const gone of ['.swapping', '.prev-release', '.rollback-aside', '.rollback-scripts']) expect(existsSync(join(w.install, gone)), gone).toBe(false);
    });
  });

  it('a record of the swap that cannot be added to is judged like a move: by its words, the disk is 5 and so is a permission, and the swap is put back (fifth, sixth and tenth reviews of HB-0470)', () => {
    // Once the swap begins moving, .swapping takes no more lines: a link to /dev/full says the disk's words,
    // a file this user cannot write says a permission, the machine's too, with room left (tenth review).
    for (const how of ['full', 'denied'] as const) {
      if (how === 'full' && !existsSync('/dev/full')) continue;
      const w = world('hb-bundle record-');
      publish(w.base, 'v2.0.1');
      const sw = join(w.install, '.swapping');
      const bin = join(w.root, `swap-record-${how}`); mkdirSync(bin);
      const spoil = how === 'full'
        ? `[ -L ${shellWord(sw)} ] || { ${shellWord(REAL_MV)} ${shellWord(sw)} ${shellWord(sw + '.real')} && ln -s /dev/full ${shellWord(sw)}; }`
        : `chmod 444 ${shellWord(sw)} 2>/dev/null`;
      writeFileSync(join(bin, 'mv'), `#!/usr/bin/env bash\nif [ "$1" = ${shellWord(join(w.install, 'scripts'))} ]; then ${spoil}; fi\nexec ${shellWord(REAL_MV)} "$@"\n`, { mode: 0o755 });
      // df, asked for the message before the rollback: the record is given back whole (/dev/full reads for ever).
      writeFileSync(join(bin, 'df'), `#!/bin/sh\nif [ -L ${shellWord(sw)} ]; then rm -f ${shellWord(sw)}; ${shellWord(REAL_MV)} ${shellWord(sw + '.real')} ${shellWord(sw)}; fi\necho "Filesystem 1024-blocks Used Available Capacity Mounted on"\necho ${how === 'full' ? '"/dev/made-up 1000000 989760 10240 99% /"' : '"/dev/made-up 100000000 1000000 99000000 1% /"'}\n`, { mode: 0o755 });
      const r = upgrade(w, 'v2.0.1', bin);
      expect(r.status, `${how}: ${r.stdout}${r.stderr}`).toBe(5);
      expect(r.stdout).toContain(`Could not write ${sw}`);
      expect(r.stderr).toContain(how === 'full' ? 'No space left on device' : 'Permission denied');
      if (how === 'full') expect(r.stdout).toContain('is full (10 MB free)');
      else expect(r.stdout).toContain(`This user could not write ${sw} (above: no permission there, or a read-only disk), so v2.0.1 could not be swapped in.`);
      expect(read(join(w.install, 'VERSION'))).toBe('v2.0.0');
      expect(existsSync(join(w.install, 'scripts', 'upgrade.sh'))).toBe(true);
      for (const gone of ['.swapping', '.swapping.real', '.prev-release']) expect(existsSync(join(w.install, gone)), gone).toBe(false);
    }
  });

  it('a rollback cut between its renames is repaired under the lock: with the lock held, it is left to the holder (fifth review of HB-0487)', () => {
    const w = world();
    publish(w.base, 'v2.0.1', { restartRc: 1 });
    const bin = join(w.root, 'cut-gap'); mkdirSync(bin);
    writeFileSync(join(bin, 'mv'), `#!/usr/bin/env bash\n${shellWord(REAL_MV)} "$@" || exit $?\nif [ "$1" = ${shellWord(join(w.install, 'scripts'))} ] && [ "$2" = ${shellWord(join(w.install, '.rollback-aside'))} ]; then kill -9 "$PPID"; fi\n`, { mode: 0o755 });
    expect(upgrade(w, 'v2.0.1', bin).signal).toBe('SIGKILL');
    expect(existsSync(join(w.install, 'scripts'))).toBe(false);
    const key = spawnSync('sh', ['-c', 'printf %s "$1" | cksum | cut -d" " -f1', '_', w.install], { encoding: 'utf8', env: scriptEnv(w.home, '/usr/bin:/bin') }).stdout.trim();
    const lock = join(w.home, '.local', 'state', 'hatchabot', `upgrade-${key}.lock.d`);
    rmSync(lock, { recursive: true, force: true });
    mkdirSync(lock, { recursive: true });
    writeFileSync(join(lock, 'owner'), String(process.pid)); // a holder that is alive
    const byHand = () => spawnSync('bash', [join(w.install, '.rollback-aside', 'upgrade.sh'), 'v2.0.9'], {
      encoding: 'utf8', timeout: 60_000,
      env: { PATH: w.path, HOME: w.home, TMPDIR: join(w.home, 'tmp'), HATCHABOT_BUNDLE_BASE: w.baseURL, HATCHABOT_UPGRADE_IMAGE: '0' },
    });
    const held = byHand();
    expect(held.status, held.stdout + held.stderr).toBe(4);
    expect(existsSync(join(w.install, 'scripts')), 'left to the holder').toBe(false);
    expect(existsSync(join(w.install, '.rollback-scripts', 'upgrade.sh'))).toBe(true);
    rmSync(lock, { recursive: true });
    const free = byHand();
    expect(free.status, free.stdout + free.stderr).toBe(2);
    expect(read(join(w.install, 'VERSION'))).toBe('v2.0.0');
    expect(existsSync(join(w.install, 'scripts', 'upgrade.sh'))).toBe(true);
  });

  it('a step log a killed run left beside the lock is cleared by the next run to take it; another install\'s is left (fifth review)', () => {
    const w = world();
    publish(w.base, 'v2.0.1');
    const state = join(w.home, '.local', 'state', 'hatchabot'); mkdirSync(state, { recursive: true });
    const key = spawnSync('sh', ['-c', 'printf %s "$1" | cksum | cut -d" " -f1', '_', w.install], { encoding: 'utf8', env: scriptEnv(w.home, '/usr/bin:/bin') }).stdout.trim();
    writeFileSync(join(state, `upgrade-${key}.step.AbC123`), 'a killed run\'s\n');
    writeFileSync(join(state, 'upgrade-1.step.XyZ789'), 'another install\'s\n');
    const r = upgrade(w, 'v2.0.1');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(readdirSync(state).filter((n) => n.includes('.step.'))).toEqual(['upgrade-1.step.XyZ789']);
  });

  it('a .rollback-scripts left with no swap under way is cleared at the swap\'s start, so a swap that fails then rolls back whole (eighth review)', () => {
    const w = world();
    publish(w.base, 'v2.0.1');
    mkdirSync(join(w.install, '.rollback-scripts')); writeFileSync(join(w.install, '.rollback-scripts', 'upgrade.sh'), '# a leftover\n');
    const bin = join(w.root, 'swap-fails'); mkdirSync(bin);
    // The new VERSION cannot be moved in, for a reason of its own.
    writeFileSync(join(bin, 'mv'), `#!/usr/bin/env bash\ncase "$1" in */.hatchabot-next-*/hatchabot/VERSION) echo "mv: cannot move: Operation not permitted" >&2; exit 1 ;; esac\nexec ${shellWord(REAL_MV)} "$@"\n`, { mode: 0o755 });
    const r = upgrade(w, 'v2.0.1', bin);
    expect(r.status, r.stdout + r.stderr).toBe(3);
    expect(r.stdout).toContain('Could not move the new VERSION');
    expect(r.stdout).not.toContain('did not work either');
    expect(r.stdout).not.toContain('are both there');
    expect(read(join(w.install, 'VERSION'))).toBe('v2.0.0');
    expect(JSON.parse(read(join(w.install, 'BUNDLE.json'))).tag).toBe('v2.0.0');
    expect(existsSync(join(w.install, 'scripts', 'upgrade.sh'))).toBe(true);
    for (const gone of ['.swapping', '.prev-release', '.rollback-scripts', '.rollback-aside']) expect(existsSync(join(w.install, gone)), gone).toBe(false);
  });
  it('a swap move that fails on a full disk or a read-only one is put back and ends as the machine\'s, 5; one that fails otherwise stays 3 (second and tenth reviews of HB-0470)', () => {
    const w = world();
    publish(w.base, 'v2.0.1');
    const bin = join(w.root, 'swap-full'); mkdirSync(bin);
    // The new VERSION cannot be moved in; the disk holding the install has 10 MB left.
    writeFileSync(join(bin, 'mv'), `#!/usr/bin/env bash\ncase "$1" in */.hatchabot-next-*/hatchabot/VERSION) echo "mv: No space left on device" >&2; exit 1 ;; esac\nexec ${shellWord(REAL_MV)} "$@"\n`, { mode: 0o755 });
    writeFileSync(join(bin, 'df'), '#!/bin/sh\necho "Filesystem 1024-blocks Used Available Capacity Mounted on"\necho "/dev/made-up 1000000 989760 10240 99% /"\n', { mode: 0o755 });
    const r = upgrade(w, 'v2.0.1', bin);
    expect(r.status, r.stdout + r.stderr).toBe(5);
    expect(r.stdout).toContain('Could not move the new VERSION');
    expect(r.stdout).toContain('is full (10 MB free)');
    expect(read(join(w.install, 'VERSION'))).toBe('v2.0.0');
    expect(JSON.parse(read(join(w.install, 'BUNDLE.json'))).tag).toBe('v2.0.0');
    for (const gone of ['.swapping', '.prev-release']) expect(existsSync(join(w.install, gone)), gone).toBe(false);
    // Room enough again by the time it is looked at (a move across file systems
    // removes its part copy): the move's own words say the disk (third review).
    rmSync(join(bin, 'df'));
    writeFileSync(join(bin, 'df'), '#!/bin/sh\necho "Filesystem 1024-blocks Used Available Capacity Mounted on"\necho "/dev/made-up 100000000 1000000 99000000 1% /"\n', { mode: 0o755 });
    const words = upgrade(w, 'v2.0.1', bin);
    expect(words.status, words.stdout + words.stderr).toBe(5);
    expect(words.stderr).toContain('No space left on device'); // still shown
    expect(read(join(w.install, 'VERSION'))).toBe('v2.0.0');
    for (const gone of ['.swapping', '.prev-release']) expect(existsSync(join(w.install, gone)), gone).toBe(false);
    // Another failure, with room: not the machine's.
    writeFileSync(join(bin, 'mv'), `#!/usr/bin/env bash\ncase "$1" in */.hatchabot-next-*/hatchabot/VERSION) echo "mv: cannot move: Device or resource busy" >&2; exit 1 ;; esac\nexec ${shellWord(REAL_MV)} "$@"\n`, { mode: 0o755 });
    const other = upgrade(w, 'v2.0.1', bin);
    expect(other.status, other.stdout + other.stderr).toBe(3);
    expect(other.stdout).not.toContain('is full');
    expect(read(join(w.install, 'VERSION'))).toBe('v2.0.0');
    // A read-only disk, as mv says it: the machine's, 5, the place named (tenth review).
    writeFileSync(join(bin, 'mv'), `#!/usr/bin/env bash\ncase "$1" in */.hatchabot-next-*/hatchabot/VERSION) echo "mv: cannot move '$1' to '\${2}VERSION': Read-only file system" >&2; exit 1 ;; esac\nexec ${shellWord(REAL_MV)} "$@"\n`, { mode: 0o755 });
    const erofs = upgrade(w, 'v2.0.1', bin);
    expect(erofs.status, erofs.stdout + erofs.stderr).toBe(5);
    expect(erofs.stdout).toContain(`This user could not write ${join(w.install, 'VERSION')} (above: no permission there, or a read-only disk), so v2.0.1 could not be swapped in.`);
    expect(read(join(w.install, 'VERSION'))).toBe('v2.0.0');
    for (const gone of ['.swapping', '.prev-release']) expect(existsSync(join(w.install, gone)), gone).toBe(false);
    const fine = upgrade(w, 'v2.0.1');
    expect(fine.status, fine.stdout + fine.stderr).toBe(0);
    expect(read(join(w.install, 'VERSION'))).toBe('v2.0.1');
  }, upgradesAllowance(5));

  it('a held copy its rm could not remove takes nothing inside itself: no scripts/scripts/ (review of HB-0487)', () => {
    const w = world();
    publish(w.base, 'v2.0.1', { restartRc: 1 });
    const bin = join(w.root, 'rm-fails'); mkdirSync(bin);
    const realRm = systemTool('rm');
    // The rollback's own `rm -rf .rollback-aside` fails and leaves it there (a file it may not remove); and the old scripts/ cannot move back.
    writeFileSync(join(bin, 'rm'), `#!/usr/bin/env bash\nif [ "$1" = -rf ] && [ $# = 2 ]; then case "$2" in */.rollback-aside) mkdir -p "$2" && : > "$2/stuck"; exit 1 ;; esac; fi\nexec ${shellWord(realRm)} "$@"\n`, { mode: 0o755 });
    writeFileSync(join(bin, 'mv'), `#!/usr/bin/env bash\ncase "$1" in */.prev-release/scripts) exit 1 ;; esac\nexec ${shellWord(REAL_MV)} "$@"\n`, { mode: 0o755 });
    const r = upgrade(w, 'v2.0.1', bin);
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(existsSync(join(w.install, 'scripts', 'scripts')), 'scripts/scripts').toBe(false);
    expect(existsSync(join(w.install, '.rollback-aside', 'scripts')), '.rollback-aside/scripts').toBe(false);
    expect(existsSync(join(w.install, 'scripts', 'upgrade.sh'))).toBe(true);
    expect(r.stdout).toContain('Could not remove');
    repaired(w);
    expect(existsSync(join(w.install, '.rollback-aside'))).toBe(false);
  });

  it('a swap cut off just before it moved an old file aside: the old file is put back, not removed (HB-0279)', () => {
    const w = world();
    publish(w.base, 'v2.0.1');
    const cut = upgrade(w, 'v2.0.1', cutAt(w, `${w.install}/VERSION`, 'before'));
    expect(cut.signal, cut.stdout + cut.stderr).toBe('SIGKILL');
    expect(read(join(w.install, 'VERSION'))).toBe('v2.0.0');
    repaired(w);
  });

  it('the first upgrade off a release from before the fix, cut off between writing `in VERSION` and moving the old one aside: the old one is kept (HB-0279)', () => {
    // The installed upgrade.sh (v2.170.1 and before) writes the `in` line first, then moves the old file aside.
    const w = world();
    const now = read('scripts/upgrade.sh');
    const aside = '    if [ -e "$DIR/$f" ]; then LC_ALL=C run_step mv "$DIR/$f" "$PREV/" || swap_failed "Could not move $DIR/$f aside."; fi\n';
    const journal = '    LC_ALL=C run_step put_rec "$SWAPPING" \'>>\' "in $f" || swap_failed "Could not write $SWAPPING (above)."\n';
    expect(now).toContain(aside + journal);
    writeFileSync(join(w.install, 'scripts', 'upgrade.sh'), now.replace(aside + journal, journal + aside), { mode: 0o755 });
    publish(w.base, 'v2.0.1');
    const cut = upgrade(w, 'v2.0.1', cutAt(w, `${w.install}/VERSION`, 'before'));
    expect(cut.signal, cut.stdout + cut.stderr).toBe('SIGKILL');
    expect(read(join(w.install, '.swapping'))).toMatch(/^in VERSION$/m);
    expect(existsSync(join(w.install, '.prev-release', 'VERSION'))).toBe(false);
    expect(read(join(w.install, 'scripts', 'upgrade.sh'))).toBe(now); // the new one came in first, and repairs it
    repaired(w);
  });

  it('a rollback cut off again, then finished by the old release\'s own upgrade.sh, still ends on the old release whole (HB-0279)', () => {
    // The first upgrade off a release from before the fix: the old upgrade.sh
    // swaps (its restore_prev is v2.170.1's, below), is killed, the new one (scripts/ came in first) starts the
    // rollback and is killed after putting scripts/ and BUNDLE.json back,
    // and the old upgrade.sh, which reads only `in` lines, finishes it.
    const w = world();
    // This upgrade.sh with v2.170.1's restore_prev, which reads only `in` lines.
    const OLD_RESTORE = `restore_prev() {
  local line f
  if [ -f "$SWAPPING" ]; then
    while IFS= read -r line; do
      case "$line" in "in "?*) f="\${line#in }" ;; *) continue ;; esac
      not_ours "$f" || rm -rf "\${DIR:?}/$f"
    done < "$SWAPPING"
  fi
  for f in "$PREV"/* "$PREV"/.[!.]*; do
    [ -e "$f" ] || continue
    rm -rf "\${DIR:?}/\${f##*/}"
    mv "$f" "$DIR/" || return 1
  done
  rm -rf "$PREV"
  rm -f "$SWAPPING"
}
`;
    const now = read('scripts/upgrade.sh');
    const start = now.indexOf('restore_prev() {'), end = now.indexOf('\n}\n', start) + 3;
    expect(start).toBeGreaterThan(0);
    const oldScript = now.slice(0, start) + OLD_RESTORE + now.slice(end);
    expect(oldScript).not.toContain('grep -vxF');
    writeFileSync(join(w.install, 'scripts', 'upgrade.sh'), oldScript, { mode: 0o755 });
    publish(w.base, 'v2.0.1');
    const killer = join(w.root, 'killer'); mkdirSync(killer);
    writeFileSync(join(killer, 'mv'), `#!/usr/bin/env bash\n${shellWord(REAL_MV)} "$@" || exit $?\ncase "$1" in */.hatchabot-next-*/hatchabot/BUNDLE.json) kill -9 "$PPID" ;; esac\n`, { mode: 0o755 });
    expect(upgrade(w, 'v2.0.1', killer).signal).toBe('SIGKILL');
    expect(read(join(w.install, 'scripts', 'upgrade.sh'))).not.toBe(oldScript);
    const second = upgrade(w, 'v2.0.9', cutAt(w, join(w.install, '.prev-release', 'BUNDLE.json'), 'after'));
    expect(second.signal, second.stdout + second.stderr).toBe('SIGKILL');
    expect(read(join(w.install, 'scripts', 'upgrade.sh'))).toBe(oldScript);
    repaired(w);
    expect(existsSync(join(w.install, 'scripts', 'restart.sh'))).toBe(true);
    expect(existsSync(join(w.install, '.node', 'bin', 'node'))).toBe(true);
  });

  it('a folder the old release did not list is replaced, not given the new one inside it (HB-0071)', () => {
    const w = world();
    mkdirSync(join(w.install, 'docs')); writeFileSync(join(w.install, 'docs', 'old.md'), 'left over');
    publish(w.base, 'v2.0.1', { docs: true });
    const r = upgrade(w, 'v2.0.1');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(read(join(w.install, 'docs', 'guide.md'))).toBe('v2.0.1');
    expect(existsSync(join(w.install, 'docs', 'docs'))).toBe(false);
    expect(existsSync(join(w.install, 'docs', 'old.md'))).toBe(false);
  });

  it('rolled back, the folder it replaced comes back as it was, not inside the new one', () => {
    const w = world();
    mkdirSync(join(w.install, 'docs')); writeFileSync(join(w.install, 'docs', 'old.md'), 'left over');
    publish(w.base, 'v2.0.1', { docs: true, restartRc: 1 });
    const r = upgrade(w, 'v2.0.1');
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(read(join(w.install, 'docs', 'old.md'))).toBe('left over');
    expect(existsSync(join(w.install, 'docs', 'guide.md'))).toBe(false);
    expect(existsSync(join(w.install, 'docs', 'docs'))).toBe(false);
  });
});

describe('the twelfth review: a rollback on the disk that filled', () => {
  it('ENOSPC in the swap, and its record cannot be rewritten as the files go back: the old release is back all the same, 5, not "did not work either" (3)', () => {
    const w = world();
    publish(w.base, 'v2.0.1');
    const bin = join(w.root, 'swap-full-record'); mkdirSync(bin);
    const realGrep = systemTool('grep');
    const stagedThen = join(w.root, 'stage-still-there');
    // The new VERSION cannot be moved in for want of room; the disk holding the install has 10 MB left.
    writeFileSync(join(bin, 'mv'), `#!/usr/bin/env bash\ncase "$1" in */.hatchabot-next-*/hatchabot/VERSION) echo "mv: No space left on device" >&2; exit 1 ;; esac\nexec ${shellWord(REAL_MV)} "$@"\n`, { mode: 0o755 });
    writeFileSync(join(bin, 'df'), '#!/bin/sh\necho "Filesystem 1024-blocks Used Available Capacity Mounted on"\necho "/dev/made-up 1000000 989760 10240 99% /"\n', { mode: 0o755 });
    // Striking a line from .swapping writes a new copy: the disk is still full. Noted: was the unpacked bundle still there?
    writeFileSync(join(bin, 'grep'), `#!/usr/bin/env bash\nif [ "$1" = -vxF ]; then\n  for d in ${shellWord(dirname(w.install))}/.hatchabot-next-*; do [ -e "$d" ] && : > ${shellWord(stagedThen)}; done\n  echo "grep: write error: No space left on device" >&2; exit 2\nfi\nexec ${shellWord(realGrep)} "$@"\n`, { mode: 0o755 });
    const r = upgrade(w, 'v2.0.1', bin);
    expect(r.status, r.stdout + r.stderr).toBe(5);
    expect(r.stdout).toContain('Could not move the new VERSION');
    expect(r.stdout).toContain('is full (10 MB free)');
    expect(r.stdout).toContain(`Could not write ${join(w.install, '.swapping')} as the files went back (a full disk?): they are back all the same.`);
    expect(r.stdout).not.toContain('did not work either');
    expect(existsSync(stagedThen), 'the unpacked bundle is freed before the rollback').toBe(false);
    expect(read(join(w.install, 'VERSION'))).toBe('v2.0.0');
    expect(JSON.parse(read(join(w.install, 'BUNDLE.json'))).tag).toBe('v2.0.0');
    expect(existsSync(join(w.install, 'scripts', 'upgrade.sh'))).toBe(true);
    expect(existsSync(join(w.install, '.node', 'bin', 'node'))).toBe(true);
    for (const gone of ['.swapping', '.swapping.tmp', '.prev-release', '.rollback-aside', '.rollback-scripts']) expect(existsSync(join(w.install, gone)), gone).toBe(false);
    expect(readdirSync(dirname(w.install)).filter((n) => n.startsWith('.hatchabot-next-'))).toEqual([]);
    // Nothing left in the way of the next try.
    const fine = upgrade(w, 'v2.0.1');
    expect(fine.status, fine.stdout + fine.stderr).toBe(0);
    expect(read(join(w.install, 'VERSION'))).toBe('v2.0.1');
  });
});

describe('the fourteenth review: a rollback cut off after lines it could not strike', () => {
  it('a strike fails on the full disk and the run is killed before .swapping goes: the next run keeps the old files it finds put back', () => {
    const w = world();
    publish(w.base, 'v2.0.1');
    const bin = join(w.root, 'cut-unstruck'); mkdirSync(bin);
    const realGrep = systemTool('grep');
    const realRm = systemTool('rm');
    const sw = join(w.install, '.swapping');
    // The new VERSION cannot be moved in for want of room, no strike can be written, and the run is
    // killed as its rollback removes .prev-release, after every file went back and before .swapping goes.
    writeFileSync(join(bin, 'mv'), `#!/usr/bin/env bash\ncase "$1" in */.hatchabot-next-*/hatchabot/VERSION) echo "mv: No space left on device" >&2; exit 1 ;; esac\nexec ${shellWord(REAL_MV)} "$@"\n`, { mode: 0o755 });
    writeFileSync(join(bin, 'df'), '#!/bin/sh\necho "Filesystem 1024-blocks Used Available Capacity Mounted on"\necho "/dev/made-up 1000000 989760 10240 99% /"\n', { mode: 0o755 });
    writeFileSync(join(bin, 'grep'), `#!/usr/bin/env bash\nif [ "$1" = -vxF ]; then echo "grep: write error: No space left on device" >&2; exit 2; fi\nexec ${shellWord(realGrep)} "$@"\n`, { mode: 0o755 });
    writeFileSync(join(bin, 'rm'), `#!/usr/bin/env bash\nif [ "$1" = -rf ] && [ $# = 2 ] && [ -f ${shellWord(sw)} ]; then case "$2" in */.prev-release) kill -9 "$PPID"; exit 1 ;; esac; fi\nexec ${shellWord(realRm)} "$@"\n`, { mode: 0o755 });
    expect(upgrade(w, 'v2.0.1', bin).signal).toBe('SIGKILL');
    // Cut off with every old file back, their lines still in the record, and the unpacked bundle gone.
    expect(read(join(w.install, 'VERSION'))).toBe('v2.0.0');
    expect(read(sw)).toMatch(/^in VERSION$/m);
    expect(readdirSync(dirname(w.install)).filter((n) => n.startsWith('.hatchabot-next-'))).toEqual([]);
    // The next run repairs first: the old release's files stay.
    const r = upgrade(w, 'stable', '', { HATCHABOT_UPGRADE_REPAIR_ONLY: '1', HATCHABOT_UPGRADE_BY_TIMER: '1' });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('was cut off part-way');
    expect(read(join(w.install, 'VERSION'))).toBe('v2.0.0');
    expect(JSON.parse(read(join(w.install, 'BUNDLE.json'))).tag).toBe('v2.0.0');
    for (const kept of ['scripts/upgrade.sh', '.bundle-files', '.node/bin/node', 'node_modules']) expect(existsSync(join(w.install, kept)), kept).toBe(true);
    for (const gone of ['.swapping', '.prev-release']) expect(existsSync(join(w.install, gone)), gone).toBe(false);
    expect(read(join(w.install, '.env'))).toBe('HATCHABOT_SECRET_KEY=made-up\n');
  });
});

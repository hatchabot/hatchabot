import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathEntry, fixtureBin, fixtureToolPath, scriptEnv, shellWord } from './helpers/scriptEnv.js';

// Every test here runs real shell scripts (git, bash, a fake gh) in a sandbox. On the
// self-hosted runner CI shares the machine with other work, and vitest's 5 s was not
// enough under load (land, promote, release, first-run-link; 2026-10-23).
vi.setConfig({ testTimeout: 30_000 });

/**
 * install.sh and install-service.sh in a sandbox (review, 2026-10-09): a temp
 * HOME, a PATH of shims (docker, curl, uname, getconf, systemctl, sudo, apt-get
 * — the last two only refuse) and the system dirs, an environment built from
 * scratch, and no terminal (setsid), so no question can wait on anyone.
 */
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const hasSetsid = spawnSync('sh', ['-c', 'command -v setsid']).status === 0;
const shim = (bin: string, name: string, body: string) => writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });

function world(curl: string, folder = 'hatchabot') {
  const root = mkdtempSync(join(tmpdir(), 'hb-install-')); dirs.push(root);
  const home = join(root, 'home'); mkdirSync(home);
  const bin = fixtureBin(root, dirs);
  const path = fixtureToolPath(bin, ['awk', 'bash', 'cat', 'cut', 'dirname', 'git', 'grep', 'id', 'ls', 'mkdir', 'mv', 'rm', 'sed', 'sort', 'tr', ...(hasSetsid ? ['setsid'] : [])]);
  const log = join(root, 'calls.log');
  shim(bin, 'docker', 'case "$1" in version) echo 27.0 ;; esac; exit 0');
  shim(bin, 'uname', 'case "${1:-}" in -m) echo x86_64 ;; *) echo Linux ;; esac');
  shim(bin, 'systemctl', 'exit 1');
  shim(bin, 'getconf', 'echo "glibc 2.39"');
  shim(bin, 'curl', curl);
  for (const refuse of ['sudo', 'apt-get', 'brew']) shim(bin, refuse, `echo "${refuse} $*" >> ${JSON.stringify(log)}; exit 1`);
  const dir = join(root, folder);
  const run = (args: string[], extra: Record<string, string> = {}) => {
    const cmd = [resolve('install.sh'), ...args];
    return spawnSync(hasSetsid ? 'setsid' : 'bash', hasSetsid ? ['bash', ...cmd] : cmd, {
      encoding: 'utf8', timeout: 30_000, input: '',
      env: scriptEnv(home, path, { HATCHABOT_DIR: dir, ...extra }),
    });
  };
  return { root, home, bin, path, dir, log, run };
}
const CHANNELS = `case "$*" in *channels.json*) printf '{\\n  "stable": "v2.0.0",\\n  "beta": "v2.1.0"\\n}\\n' ;; *releases/latest*) echo '{"tag_name": "v2.2.0"}' ;; *) exit 22 ;; esac`;

describe('install.sh picks the release, and says so when it cannot (review, 2026-10-09)', () => {
  it('HB-1911 previews the fixture bundle using only private tools under a colon-bearing TMPDIR', () => {
    const parent = mkdtempSync(join(tmpdir(), 'hb:temp-')); dirs.push(parent);
    vi.stubEnv('TMPDIR', parent);
    try {
      const w = world(CHANNELS);
      expect(w.bin).not.toContain(':');
      expect(w.path.split(':')).toEqual([w.bin, join(w.bin, 'tools')]);
      mkdirSync(w.dir);
      writeFileSync(join(w.dir, 'BUNDLE.json'), '{"tag":"v1.9.0"}');
      expect(w.run(['stable'], { HATCHABOT_DRY_RUN: '1' }).stdout).toContain('finish setup of release v1.9.0');
    } finally { vi.unstubAllEnvs(); }
  });

  it.each([
    ['Darwin', 'missing'], ['Darwin', 'unreachable'], ['Linux', 'missing'], ['Linux', 'unreachable'],
  ])('dry run with %s Docker %s reports the prerequisite and install mode without changing the host (HB-1890)', (os, docker) => {
    const w = world('exit 1');
    shim(w.bin, 'uname', `[ "$1" = -m ] && echo arm64 || echo ${os}`);
    shim(w.bin, 'id', 'echo 1000');
    if (docker === 'missing') rmSync(join(w.bin, 'docker'));
    else shim(w.bin, 'docker', `echo "docker $*" >> ${shellWord(w.log)}; exit 1`);
    for (const tool of ['brew', 'curl', 'open', 'sudo', 'systemctl', 'usermod', 'sg', 'apt-get']) {
      shim(w.bin, tool, `echo "${tool} $*" >> ${shellWord(w.log)}; exit 1`);
    }
    const r = w.run(['v2.0.0'], { HATCHABOT_DRY_RUN: '1', HATCHABOT_YES: '1' });
    expect(existsSync(w.log) ? readFileSync(w.log, 'utf8') : '').toBe(
      os === 'Linux' && docker !== 'missing' ? 'systemctl is-active --quiet docker.service\n' : '');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain(docker === 'missing' ? 'Docker must be installed' : 'Docker must be running and accessible');
    expect(r.stdout).toContain('· bundle  (dry run: nothing installed)');
    expect(existsSync(w.dir)).toBe(false);
  });

  it('on musl (no GNU_LIBC_VERSION) it goes on to the native install instead of ending silently', () => {
    const w = world(CHANNELS);
    shim(w.bin, 'getconf', 'exit 1');
    const r = w.run(['v9.9.9'], { HATCHABOT_DRY_RUN: '1' });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('channel v9.9.9 → release v9.9.9 · no bundle for this machine · native');
  });

  it('no network: a message, not a silent exit', () => {
    const w = world('exit 6');
    const r = w.run(['stable'], { HATCHABOT_DRY_RUN: '1' });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('Could not reach github.com');
  });

  it('a captive portal\'s page is not "stable is not named": it stops, and does not install the newest', () => {
    const w = world(`case "$*" in *channels.json*) echo '<html>Sign in to the cafe wifi</html>' ;; *) echo '{"tag_name": "v9.9.9"}' ;; esac`);
    const r = w.run(['stable'], { HATCHABOT_DRY_RUN: '1' });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("not Hatchabot's channels file");
    expect(r.stdout).not.toContain('v9.9.9');
  });

  it.each([
    [['--channel', 'beta'], 'channel beta → release v2.1.0'], [['--channel=beta'], 'channel beta → release v2.1.0'],
    [['--version', 'v9.9.9'], 'channel v9.9.9 → release v9.9.9'], [['beta'], 'channel beta → release v2.1.0'],
  ])('%j names the release, over HATCHABOT_CHANNEL when it is an option (HB-2257)', (args, said) => {
    const w = world(CHANNELS);
    expect(w.run(args, { HATCHABOT_DRY_RUN: '1' }).stdout).toContain(said);
    expect(w.run(args, { HATCHABOT_DRY_RUN: '1', HATCHABOT_CHANNEL: 'stable' }).stdout).toContain(args[0]!.startsWith('--') ? said : 'channel stable → release v2.0.0');
  });

  it.each([
    [['--channel'], '--channel needs a value'], [['--channel', 'v9.9.9'], "--channel takes stable, beta or latest, not 'v9.9.9'"],
    [['--version', '9.9.9'], "--version takes a release, as v2.30.3, not '9.9.9'"], [['--chanel', 'beta'], 'has no option --chanel'],
    [['--channel', 'beta', '--version', 'v9.9.9'], 'not both'],
  ])('%j is refused, and nothing is done (HB-2257)', (args, said) => {
    const w = world(`echo "curl $*" >> "$HOME/asked"; exit 22`), r = w.run(args);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(said);
    expect(existsSync(join(w.home, 'asked'))).toBe(false);
    expect(existsSync(w.dir)).toBe(false);
  });

  it('the channel named in channels.json; stable never falls back to the newest, beta does', () => {
    const w = world(CHANNELS);
    expect(w.run(['stable'], { HATCHABOT_DRY_RUN: '1' }).stdout).toContain('channel stable → release v2.0.0');
    const unnamed = world(`case "$*" in *channels.json*) echo '{"beta": "v2.1.0"}' ;; *releases/latest*) echo '{"tag_name": "v2.2.0"}' ;; esac`);
    const stable = unnamed.run(['stable'], { HATCHABOT_DRY_RUN: '1' });
    expect(stable.status).toBe(1);
    expect(stable.stdout).not.toContain('v2.2.0');
    const beta = world(`case "$*" in *channels.json*) echo '{"stable": "v2.0.0"}' ;; *releases/latest*) echo '{"tag_name": "v2.2.0"}' ;; esac`);
    expect(beta.run(['beta'], { HATCHABOT_DRY_RUN: '1' }).stdout).toContain('channel beta → release v2.2.0');
  });
});

/** The service unit setup-host.sh installs, running from dir: a finished setup. */
const serviceUnit = (home: string, dir: string) => {
  mkdirSync(join(home, '.config', 'systemd', 'user'), { recursive: true });
  writeFileSync(join(home, '.config', 'systemd', 'user', 'hatchabot.service'), `[Service]\nWorkingDirectory=${dir}\nEnvironmentFile=${dir}/.env\n`);
};

describe('install.sh re-run on a clone install (review, 2026-10-09)', () => {
  it('upgrades through upgrade.sh (its lock and rollback) instead of checking out and installing in place', () => {
    const w = world(CHANNELS);
    mkdirSync(join(w.dir, '.git'), { recursive: true }); mkdirSync(join(w.dir, 'scripts'));
    writeFileSync(join(w.dir, '.env'), 'HATCHABOT_SECRET_KEY=made-up\n');
    serviceUnit(w.home, w.dir);
    shim(join(w.dir, 'scripts'), 'with-docker.sh', `echo "with-docker $*" >> ${JSON.stringify(w.log)}`);
    const r = w.run(['stable']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(readFileSync(w.log, 'utf8')).toBe('with-docker ./scripts/upgrade.sh stable\n');
    expect(readFileSync(join(w.home, '.config', 'hatchabot', 'channel'), 'utf8')).toBe('stable\n');
  });
});

describe('install.sh re-run on an install whose folder has a % in its name (audit, 2026-10-29)', () => {
  it('reads the folder back from the unit, which doubles the %, and upgrades it', () => {
    const w = world(CHANNELS, 'hatchabot-%q');
    mkdirSync(join(w.dir, '.git'), { recursive: true }); mkdirSync(join(w.dir, 'scripts'));
    writeFileSync(join(w.dir, '.env'), 'HATCHABOT_SECRET_KEY=made-up\n');
    serviceUnit(w.home, w.dir.replace(/%/g, '%%'));
    shim(join(w.dir, 'scripts'), 'with-docker.sh', `echo "with-docker $*" >> ${JSON.stringify(w.log)}`);
    const r = w.run(['stable']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(readFileSync(w.log, 'utf8')).toBe('with-docker ./scripts/upgrade.sh stable\n');
  });
});

describe('install.sh re-run after a first setup that stopped part-way finishes the setup (audit #041)', () => {
  it('a bundle unpacked but never set up (no .env, no service): setup-host.sh, not "Already on"', () => {
    const w = world(CHANNELS);
    mkdirSync(join(w.dir, 'scripts'), { recursive: true });
    writeFileSync(join(w.dir, 'BUNDLE.json'), '{"tag":"v2.0.0","platform":"linux-x64"}\n');
    shim(join(w.dir, 'scripts'), 'with-docker.sh', `echo "with-docker $*" >> ${JSON.stringify(w.log)}`);
    const preview = w.run(['stable'], { HATCHABOT_DRY_RUN: '1' });
    expect(preview.stdout).toContain('finish setup of release v2.0.0');
    expect(existsSync(w.log)).toBe(false);
    const r = w.run(['stable']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('did not finish — finishing it now');
    expect(readFileSync(w.log, 'utf8')).toBe('with-docker ./scripts/setup-host.sh\n');
  });

  it.each(['another checkout', 'truncated metadata', 'invalid tag'])('HB-1911 preview and setup refuse %s', (problem) => {
    const w = world(CHANNELS);
    mkdirSync(w.dir);
    const other = join(w.root, 'working');
    mkdirSync(other);
    if (problem === 'another checkout') serviceUnit(w.home, other);
    writeFileSync(join(w.dir, 'BUNDLE.json'), problem === 'truncated metadata' ? '{"tag":"v1.9.0"' :
      JSON.stringify({ tag: problem === 'invalid tag' ? 'unknown' : 'v1.9.0' }));
    for (const dry of ['1', '0']) {
      const r = w.run(['stable'], { HATCHABOT_DRY_RUN: dry });
      expect(r.status, r.stdout + r.stderr).toBe(1);
      expect(r.stderr).toContain(problem === 'another checkout' ? other : 'Cannot determine the unpacked release');
      expect(r.stdout).not.toMatch(/finish setup of release|channel stable →/);
      expect(existsSync(join(w.home, '.config/hatchabot/channel'))).toBe(false);
      expect(existsSync(join(w.dir, 'data/channel'))).toBe(false);
    }
  });

  it('one unpacked at an older release: set up on that one, and the upgrade named for later', () => {
    const w = world(CHANNELS);
    mkdirSync(join(w.dir, 'scripts'), { recursive: true });
    writeFileSync(join(w.dir, 'BUNDLE.json'), '{"tag":"v1.9.0","platform":"linux-x64"}\n');
    writeFileSync(join(w.dir, '.env'), 'HATCHABOT_SECRET_KEY=made-up\n'); // setup got as far as .env
    shim(join(w.dir, 'scripts'), 'with-docker.sh', `echo "with-docker $*" >> ${JSON.stringify(w.log)}`);
    const preview = w.run(['stable'], { HATCHABOT_DRY_RUN: '1' });
    expect(preview.status, preview.stdout + preview.stderr).toBe(0);
    expect(preview.stdout).toContain('finish setup of release v1.9.0');
    expect(preview.stdout).toContain('once it is set up, hatchabot upgrade takes it to v2.0.0');
    expect(existsSync(w.log)).toBe(false);
    expect(existsSync(join(w.home, '.config/hatchabot/channel'))).toBe(false);
    expect(existsSync(join(w.dir, 'data/channel'))).toBe(false);
    const r = w.run(['stable']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('channel stable → release v1.9.0 (bundle)');
    expect(r.stdout).toContain('on v1.9.0, the release unpacked then; once it is set up, hatchabot upgrade takes it to v2.0.0');
    expect(readFileSync(w.log, 'utf8')).toBe('with-docker ./scripts/setup-host.sh\n');
    expect(readFileSync(join(w.dir, '.env'), 'utf8')).toBe('HATCHABOT_SECRET_KEY=made-up\n');
  });

  it('a set-up bundle install (its service runs from it) is upgraded, as before', () => {
    const w = world(CHANNELS);
    mkdirSync(join(w.dir, 'scripts'), { recursive: true });
    writeFileSync(join(w.dir, 'BUNDLE.json'), '{"tag":"v1.9.0","platform":"linux-x64"}\n');
    writeFileSync(join(w.dir, '.env'), 'HATCHABOT_SECRET_KEY=made-up\n');
    serviceUnit(w.home, w.dir);
    shim(join(w.dir, 'scripts'), 'with-docker.sh', `echo "with-docker $*" >> ${JSON.stringify(w.log)}`);
    const preview = w.run(['stable'], { HATCHABOT_DRY_RUN: '1' });
    expect(preview.stdout).toContain('channel stable → release v2.0.0');
    expect(preview.stdout).not.toContain('release unpacked then');
    const r = w.run(['stable']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(readFileSync(w.log, 'utf8')).toBe('with-docker ./scripts/upgrade.sh stable\n');
  });

  it('a clone whose setup wrote .env and then stopped: checked out at the release and set up, its .env kept', () => {
    const w = world(CHANNELS);
    symlinkSync(process.execPath, join(w.bin, 'node'));
    for (const t of ['make', 'g++', 'python3']) shim(w.bin, t, 'exit 0'); // the build tools the native install asks for, never run here
    const git = (cwd: string, ...args: string[]) => {
      const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: scriptEnv(w.home, w.path) });
      if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
    };
    const src = join(w.root, 'src'); mkdirSync(join(src, 'scripts'), { recursive: true });
    git(src, 'init', '-q', '-b', 'main');
    writeFileSync(join(src, '.gitignore'), '.env\n');
    shim(join(src, 'scripts'), 'with-docker.sh', `echo "with-docker $* at $(git describe --tags --exact-match)" >> ${JSON.stringify(w.log)}`);
    git(src, 'add', '-A'); git(src, 'commit', '-q', '-m', 'v1.9'); git(src, 'tag', 'v1.9.0');
    git(src, 'commit', '-q', '--allow-empty', '-m', 'v2'); git(src, 'tag', 'v2.0.0');
    git(w.root, 'clone', '-q', src, w.dir); git(w.dir, 'checkout', '-q', 'v1.9.0');
    writeFileSync(join(w.dir, '.env'), 'HATCHABOT_SECRET_KEY=made-up\n');
    const r = w.run(['stable']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(readFileSync(w.log, 'utf8')).toBe('with-docker ./scripts/setup-host.sh at v2.0.0\n');
    expect(readFileSync(join(w.dir, '.env'), 'utf8')).toBe('HATCHABOT_SECRET_KEY=made-up\n');
  });
});

describe('install.sh, with a bundle upgrade cut off in the swap (HB-0430)', () => {
  const cutOff = (w: ReturnType<typeof world>) => {
    mkdirSync(join(w.dir, '.prev-release'), { recursive: true });
    writeFileSync(join(w.dir, '.prev-release', 'BUNDLE.json'), '{"tag":"v2.0.0","platform":"linux-x64"}\n');
    writeFileSync(join(w.dir, '.env'), 'HATCHABOT_SECRET_KEY=made-up\n');
    writeFileSync(join(w.dir, '.swapping'), 'from v2.0.0\nto v2.1.0\nin scripts\n');
    mkdirSync(join(w.dir, 'data')); writeFileSync(join(w.dir, 'data', 'hatchabot.sqlite'), 'made up');
  };
  it('it goes to upgrade.sh for the repair, and never calls the folder foreign', () => {
    const w = world(CHANNELS);
    mkdirSync(join(w.dir, 'scripts'), { recursive: true });
    shim(join(w.dir, 'scripts'), 'with-docker.sh', `echo "with-docker $*" >> ${JSON.stringify(w.log)}`);
    cutOff(w);
    serviceUnit(w.home, w.dir);
    const r = w.run(['stable']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stderr).not.toContain('not a Hatchabot install');
    expect(readFileSync(w.log, 'utf8')).toBe('with-docker ./scripts/upgrade.sh stable\n');
    expect(readFileSync(join(w.dir, 'data', 'hatchabot.sqlite'), 'utf8')).toBe('made up');
  });
  it('so does one whose service unit is not there to read', () => {
    const w = world(CHANNELS);
    mkdirSync(join(w.dir, 'scripts'), { recursive: true });
    shim(join(w.dir, 'scripts'), 'with-docker.sh', `echo "with-docker $*" >> ${JSON.stringify(w.log)}`);
    cutOff(w);
    expect(w.run(['stable']).status).toBe(0);
    expect(readFileSync(w.log, 'utf8')).toBe('with-docker ./scripts/upgrade.sh stable\n');
  });
  it('cut with scripts/ itself aside, the old one comes back first, its line struck', () => {
    const w = world(CHANNELS);
    mkdirSync(w.dir, { recursive: true });
    cutOff(w);
    mkdirSync(join(w.dir, '.prev-release', 'scripts'));
    shim(join(w.dir, '.prev-release', 'scripts'), 'with-docker.sh', `echo "old with-docker $*" >> ${JSON.stringify(w.log)}`);
    serviceUnit(w.home, w.dir);
    const r = w.run(['stable']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(readFileSync(w.log, 'utf8')).toBe('old with-docker ./scripts/upgrade.sh stable\n');
    expect(readFileSync(join(w.dir, '.swapping'), 'utf8')).toBe('from v2.0.0\nto v2.1.0\n');
  });
  it('a dry run says so', () => {
    const w = world(CHANNELS);
    mkdirSync(w.dir, { recursive: true });
    writeFileSync(join(w.dir, '.swapping'), 'from v2.0.0\n');
    expect(w.run(['stable'], { HATCHABOT_DRY_RUN: '1' }).stdout).toContain('bundle-existing');
  });
  it('with .git beside it, it is a clone, as upgrade.sh reads it', () => {
    const w = world(CHANNELS);
    mkdirSync(join(w.dir, '.git'), { recursive: true });
    writeFileSync(join(w.dir, '.swapping'), 'from v2.0.0\n');
    expect(w.run(['stable'], { HATCHABOT_DRY_RUN: '1' }).stdout).toContain('native-existing');
  });
});

describe('install.sh leaves a pin to upgrade.sh (HB-0428)', () => {
  it('a mistyped version on a set-up install is not written before upgrade.sh has looked', () => {
    const w = world(CHANNELS);
    mkdirSync(join(w.dir, 'scripts'), { recursive: true });
    writeFileSync(join(w.dir, 'BUNDLE.json'), '{"tag":"v2.0.0","platform":"linux-x64"}\n');
    writeFileSync(join(w.dir, '.env'), 'HATCHABOT_SECRET_KEY=made-up\n');
    mkdirSync(join(w.dir, 'data')); writeFileSync(join(w.dir, 'data', 'channel'), 'stable\n');
    serviceUnit(w.home, w.dir);
    shim(join(w.dir, 'scripts'), 'with-docker.sh', `echo "with-docker $*" >> ${JSON.stringify(w.log)}`);
    const r = w.run(['v9.9.9']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(readFileSync(w.log, 'utf8')).toBe('with-docker ./scripts/upgrade.sh v9.9.9\n');
    expect(readFileSync(join(w.dir, 'data', 'channel'), 'utf8')).toBe('stable\n');
  });
});

describe('the units\' PATH holds a folder with a space in its name (audit #044)', () => {
  const ANALYZE = '/usr/bin/systemd-analyze';
  /** systemd's own reading of a generated unit, offline: only the unit's folder searched, no generators, nothing started. */
  const verify = (home: string, unit: string) => spawnSync(ANALYZE, ['verify', '--man=no', '--generators=no', '--recursive-errors=no', unit], {
    encoding: 'utf8', env: scriptEnv(home, '/usr/bin:/bin', { SYSTEMD_UNIT_PATH: dirname(unit), SYSTEMD_ENVIRONMENT_GENERATOR_PATH: '/dev/null', SYSTEMD_LOG_COLOR: '0' }),
  });
  function units(legacy = false) {
    const root = mkdtempSync(join(legacy ? '/tmp' : tmpdir(), 'hb-unit-path-')); dirs.push(root);
    const home = join(root, 'home'); mkdirSync(home);
    const bin = fixtureBin(root, dirs);
    // Node where a bundle install in such a folder keeps it (made-up names; a quote, a % and a
    // backslash too, the three characters the scripts escape for systemd).
    const nodeDir = join(bin, legacy ? 'service-node' : 'node "binaries" 100% back\\slash'); mkdirSync(nodeDir);
    symlinkSync(process.execPath, join(nodeDir, 'node'));
    for (const t of ['systemctl', 'docker']) shim(bin, t, 'exit 0');
    for (const t of ['getent', 'pgrep']) shim(bin, t, 'exit 1');
    shim(bin, 'loginctl', 'echo Linger=yes');
    const app = join(root, 'app'); mkdirSync(join(app, 'scripts'), { recursive: true }); mkdirSync(join(app, 'deploy'));
    for (const f of ['install-service.sh', 'follow-channel.sh', 'systemd-quote.sh', 'follow-tries.sh']) writeFileSync(join(app, 'scripts', f), readFileSync(join('scripts', f)), { mode: 0o755 });
    for (const u of ['hatchabot.service', 'hatchabot-backup.service', 'hatchabot-backup.timer']) writeFileSync(join(app, 'deploy', u), readFileSync(join('deploy', u)));
    for (const f of ['scripts/with-docker.sh', 'scripts/backup-volumes.sh']) shim(app, f, 'exit 0');
    writeFileSync(join(app, '.env'), 'HATCHABOT_SECRET_KEY=made-up\n');
    const path = fixtureToolPath(bin, ['bash', 'cat', 'chmod', 'cp', 'cut', 'dirname', 'grep', 'id', 'mkdir', 'sed']);
    const env = scriptEnv(home, `${nodeDir}:${path}`);
    const run = (script: string, ...args: string[]) => spawnSync('bash', [join(app, 'scripts', script), ...args], { encoding: 'utf8', input: '', env });
    return { home, app, bin, path, nodeDir, run, unit: (name: string) => join(home, '.config', 'systemd', 'user', name) };
  }

  it('is written quoted whole, the quote, the backslash and the % escaped for systemd', () => {
    const w = units();
    const a = w.run('install-service.sh');
    expect(a.status, a.stdout + a.stderr).toBe(0);
    const b = w.run('follow-channel.sh', '--install', 'stable');
    expect(b.status, b.stdout + b.stderr).toBe(0);
    // As the scripts escape it: `sed -e 's/[\\"]/\\&/g' -e 's/%/%%/g'` (HB-0618).
    const want = `Environment="PATH=${w.nodeDir.replace(/[\\"]/g, '\\$&').replace(/%/g, '%%')}:`;
    for (const u of ['hatchabot.service', 'hatchabot-backup.service', 'hatchabot-follow-channel.service']) {
      const text = readFileSync(w.unit(u), 'utf8');
      expect(text, u).toContain(want);
      expect(text, u).toMatch(/^Environment="PATH=.*:\/usr\/bin:\/bin"$/m);
    }
  });

  it.each([false, true])('the exit-143 playbook repair keeps the installed Node and Docker (legacy PATH: %s)', legacy => {
    const w = units(legacy);
    expect(w.run('install-service.sh').status).toBe(0);
    const installed = readFileSync(w.unit('hatchabot.service'), 'utf8');
    const stale = installed.replace('node --import ./node_modules/tsx/dist/loader.mjs', 'node_modules/.bin/tsx');
    writeFileSync(w.unit('hatchabot.service'), legacy ? stale.replace(/^Environment="(PATH=.*)"$/m, 'Environment=$1') : stale);
    shim(w.bin, 'systemctl', 'if [ "$*" = "--user cat hatchabot.service" ]; then cat "$HOME/.config/systemd/user/hatchabot.service"; else [ "$1" = --user ]; fi');
    const shellBin = join(w.bin, 'other-bin');
    mkdirSync(shellBin);
    for (const name of ['node', 'docker']) shim(shellBin, name, 'exit 0');
    const playbook = readFileSync('docs/troubleshooting/install-and-upgrade-3.md', 'utf8');
    const entry = playbook.split('### The service exits 143 on stop or upgrade')[1]!.split('\n### ')[0]!;
    const repair = entry.split('```bash\n')[1]!.split('```')[0]!;
    const runRepair = () => spawnSync('bash', ['-c', repair], { cwd: w.app, encoding: 'utf8',
      env: scriptEnv(w.home, `${shellBin}:${w.path}`) });
    const result = runRepair();
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(w.unit('hatchabot.service'), 'utf8')).toBe(installed);
    for (const bad of [stale.replace(/^Environment="PATH=.*"$/m, ''), stale + 'Environment=PATH=/other\n']) {
      writeFileSync(w.unit('hatchabot.service'), bad);
      const refused = runRepair();
      expect(refused.status).toBe(1);
      expect(refused.stderr).toContain('No single installer PATH found');
      expect(readFileSync(w.unit('hatchabot.service'), 'utf8')).toBe(bad);
    }
  });

  it.skipIf(!existsSync(ANALYZE))('systemd reads it as one assignment (systemd-analyze verify)', () => {
    const w = units();
    expect(w.run('install-service.sh').status).toBe(0);
    expect(w.run('follow-channel.sh', '--install', 'stable').status).toBe(0);
    for (const u of ['hatchabot.service', 'hatchabot-backup.service', 'hatchabot-follow-channel.service']) {
      const r = verify(w.home, w.unit(u));
      expect(r.stderr, u).not.toContain('Invalid environment assignment');
      expect(r.status, `${u}: ${r.stderr}`).toBe(0);
    }
  });

  it('every unit a script writes quotes its PATH (the templates, the timers)', () => {
    const files = ['deploy/hatchabot.service', 'deploy/hatchabot-backup.service', 'scripts/install-service.sh', 'scripts/follow-channel.sh', 'scripts/follow-latest.sh', 'scripts/privacy-sync.sh'];
    for (const f of files) expect(readFileSync(f, 'utf8'), f).not.toMatch(/^Environment=PATH=/m);
  });
});

describe('the units hold an install folder with a % or a $ in its name (audit, 2026-10-29)', () => {
  const ANALYZE = '/usr/bin/systemd-analyze';
  const verify = (home: string, unit: string) => spawnSync(ANALYZE, ['verify', '--man=no', '--generators=no', '--recursive-errors=no', unit], {
    encoding: 'utf8', env: scriptEnv(home, '/usr/bin:/bin', { SYSTEMD_UNIT_PATH: dirname(unit), SYSTEMD_ENVIRONMENT_GENERATOR_PATH: '/dev/null', SYSTEMD_LOG_COLOR: '0' }),
  });
  function install() {
    const root = mkdtempSync(join(tmpdir(), 'hb-unit-dir-')); dirs.push(root);
    const home = join(root, 'home'), bin = join(root, 'bin'), app = join(root, 'install-%q a$b ${HOME}');
    for (const d of [home, bin, join(app, 'scripts'), join(app, 'deploy')]) mkdirSync(d, { recursive: true });
    for (const t of ['systemctl', 'docker']) shim(bin, t, 'exit 0');
    symlinkSync(process.execPath, join(bin, 'node'));
    for (const t of ['getent', 'pgrep']) shim(bin, t, 'exit 1');
    shim(bin, 'loginctl', 'echo Linger=yes');
    for (const f of ['install-service.sh', 'follow-channel.sh', 'systemd-quote.sh', 'follow-tries.sh']) writeFileSync(join(app, 'scripts', f), readFileSync(join('scripts', f)), { mode: 0o755 });
    for (const u of ['hatchabot.service', 'hatchabot-backup.service', 'hatchabot-backup.timer']) writeFileSync(join(app, 'deploy', u), readFileSync(join('deploy', u)));
    for (const f of ['scripts/with-docker.sh', 'scripts/backup-volumes.sh']) shim(app, f, 'exit 0');
    writeFileSync(join(app, '.env'), 'HATCHABOT_SECRET_KEY=made-up\n');
    const env = scriptEnv(home, `${pathEntry(bin)}:/usr/bin:/bin`);
    for (const [script, ...args] of [['install-service.sh'], ['follow-channel.sh', '--install', 'stable']]) {
      const r = spawnSync('bash', [join(app, 'scripts', script!), ...args], { encoding: 'utf8', input: '', cwd: app, env });
      expect(r.status, script + r.stdout + r.stderr).toBe(0);
    }
    return { home, app, unit: (name: string) => join(home, '.config', 'systemd', 'user', name) };
  }

  it('writes the folder with % doubled, and $ doubled in ExecStart\'s arguments', () => {
    const w = install();
    const pct = w.app.replace(/%/g, '%%'), arg = pct.replace(/\$/g, '$$$$');
    const main = readFileSync(w.unit('hatchabot.service'), 'utf8');
    expect(main).toContain('\nType=simple\n');
    expect(main).toContain('\nSuccessExitStatus=143\n');
    expect(main).toContain(`\nWorkingDirectory=${pct}\n`);
    expect(main).toContain(`\nEnvironmentFile=${pct}/.env\n`);
    expect(main).toContain(`\nExecStart="${pct}/scripts/with-docker.sh" node --import ./node_modules/tsx/dist/loader.mjs src/index.ts\n`);
    expect(readFileSync(w.unit('hatchabot-backup.service'), 'utf8')).toContain(`\nExecStart="${pct}/scripts/with-docker.sh" "${arg}/scripts/backup-volumes.sh"\n`);
    expect(readFileSync(w.unit('hatchabot-follow-channel.service'), 'utf8')).toContain(`\nExecStart=/usr/bin/env bash "${arg}/scripts/follow-channel.sh" stable\n`);
  });

  it.skipIf(!existsSync(ANALYZE))('systemd finds the programs there (systemd-analyze verify)', () => {
    const w = install();
    for (const u of ['hatchabot.service', 'hatchabot-backup.service', 'hatchabot-follow-channel.service']) {
      const r = verify(w.home, w.unit(u));
      expect(r.status, `${u}: ${r.stderr}`).toBe(0);
    }
  });
});

describe('scripts/install-service.sh without a docker group or $USER (review, 2026-10-09)', () => {
  it('goes on to the end (rootless Docker, podman, Docker Desktop for Linux have no docker group)', () => {
    const root = mkdtempSync(join(tmpdir(), 'hb-install-service-')); dirs.push(root);
    const home = join(root, 'home'); mkdirSync(home);
    const bin = join(root, 'bin'); mkdirSync(bin);
    const app = join(root, 'app'); mkdirSync(join(app, 'scripts'), { recursive: true }); mkdirSync(join(app, 'deploy'));
    for (const f of ['install-service.sh', 'systemd-quote.sh']) writeFileSync(join(app, 'scripts', f), readFileSync(join('scripts', f)), { mode: 0o755 });
    for (const u of ['hatchabot.service', 'hatchabot-backup.service', 'hatchabot-backup.timer']) writeFileSync(join(app, 'deploy', u), readFileSync(join('deploy', u)));
    writeFileSync(join(app, '.env'), 'HATCHABOT_SECRET_KEY=made-up\n');
    const log = join(root, 'calls.log');
    for (const t of ['systemctl', 'loginctl', 'docker', 'node', 'pgrep']) shim(bin, t, `echo "${t} $*" >> ${JSON.stringify(log)}; exit 0`);
    shim(bin, 'getent', 'exit 2'); // no such group
    const r = spawnSync('bash', [join(app, 'scripts', 'install-service.sh')], { encoding: 'utf8', input: '', env: scriptEnv(home, `${pathEntry(bin)}:/usr/bin:/bin`) });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toMatch(/Lingering/);
    expect(existsSync(join(home, '.config', 'systemd', 'user', 'hatchabot.service'))).toBe(true);
    expect(readFileSync(log, 'utf8')).toMatch(/loginctl show-user \S+/); // the user's name, though $USER is not set
  });
});

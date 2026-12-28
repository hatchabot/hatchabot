import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import childProcess, { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { cliScriptPath, fixtureBin, readerHome, scriptEnv, shellWord, systemTool } from './helpers/scriptEnv.js';

// Every test here runs real shell scripts (git, bash, a fake gh) in a sandbox. On the
// self-hosted runner CI shares the machine with other work, and vitest's 5 s was not
// enough under load (land, promote, release, first-run-link; 2026-10-23).
vi.setConfig({ testTimeout: 30_000 });

/**
 * scripts/uninstall.sh in a sandbox: systemctl, docker, npm and launchctl are
 * shims on PATH that only record what they were asked, HOME is a temp dir with
 * the CLI's env and channel pin, the "install" is a temp dir with an .env and
 * a database. What the 30th audit asked for: --purge refuses when the database
 * is there but cannot be read (it would orphan every volume), and the user's
 * CLI token and channel pin survive a plain uninstall.
 */
const dirs: string[] = [];
afterEach(() => { vi.unstubAllEnvs(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function world() {
  const root = readerHome('hb-uninstall-'); dirs.push(root);
  const home = join(root, 'home'); mkdirSync(join(home, '.config', 'hatchabot'), { recursive: true });
  writeFileSync(join(home, '.config', 'hatchabot', 'env'), 'HATCHABOT_URL=http://127.0.0.1:8080\nHATCHABOT_TOKEN=fake-cli-token\n');
  writeFileSync(join(home, '.config', 'hatchabot', 'channel'), 'stable\n');
  const repo = join(root, 'install'); mkdirSync(join(repo, 'scripts'), { recursive: true }); mkdirSync(join(repo, 'data'));
  for (const f of ['uninstall.sh', 'cli-launcher.sh', 'backup-owner.sh', 'service-env.sh']) writeFileSync(join(repo, 'scripts', f), readFileSync(join('scripts', f)), { mode: 0o755 });
  writeFileSync(join(repo, '.env'), 'HATCHABOT_SECRET_KEY=x\n');
  writeFileSync(join(repo, 'data', 'hatchabot.sqlite'), 'not really a database');
  const bin = fixtureBin(root, dirs);
  const log = join(root, 'calls.log');
  for (const tool of ['systemctl', 'docker', 'npm', 'launchctl']) {
    writeFileSync(join(bin, tool), `#!/usr/bin/env bash\necho "${tool} $*" >> ${shellWord(log)}\nexit 0\n`, { mode: 0o755 });
  }
  // The script reads the database with node. Only node itself joins the shims —
  // not its directory, which can hold a real `hbt` (see the PATH note below);
  // on GitHub's runner node is not in /usr/bin at all.
  symlinkSync(process.execPath, join(bin, 'node'));
  return { home, repo, bin, log, path: cliScriptPath(bin) };
}
const run = (w: ReturnType<typeof world>, args: string[], extra: Record<string, string> = {}) =>
  childProcess.spawnSync('bash', [join(w.repo, 'scripts', 'uninstall.sh'), ...args], {
    // A minimal PATH: the script removes the `hbt` shim it finds on PATH, and with the
    // user's PATH it removed the machine's real one (2026-09-27). Only private shims and named tools.
    // Built from scratch, never from process.env: a HATCHABOT_DB exported in the
    // shell running the tests reached the script, and --purge removed THAT
    // data directory (review, 2026-10-09).
    cwd: w.home, encoding: 'utf8', env: scriptEnv(w.home, w.path, { TMPDIR: w.home, ...extra }),
  });

/** The same install with its service: a unit in the user's home folder, naming it. */
function withService(w: ReturnType<typeof world>) {
  const unit = join(w.home, '.config/systemd/user/hatchabot.service');
  mkdirSync(dirname(unit), { recursive: true });
  writeFileSync(unit, `[Service]\nWorkingDirectory=${w.repo}\n`);
  return w;
}

/** Files an early purge refusal must leave usable, including this install's launcher and channel. */
function refusalFiles(w: ReturnType<typeof world>, db: string, manager = 'Linux') {
  const unit = manager === 'Linux' ? join(w.home, '.config/systemd/user/hatchabot.service') :
    join(w.home, 'Library/LaunchAgents/com.hatchabot.control-plane.plist');
  mkdirSync(dirname(unit), { recursive: true });
  writeFileSync(unit, manager === 'Linux' ? `[Service]\nWorkingDirectory=${w.repo}\n` : servicePlist(w, w.repo));
  const target = join(w.repo, 'bin/hatchabot.mjs');
  mkdirSync(dirname(target)); writeFileSync(target, 'fixture CLI');
  const launcher = join(w.home, '.local/bin/hatchabot');
  mkdirSync(dirname(launcher), { recursive: true }); symlinkSync(target, launcher);
  const channel = join(w.repo, 'data/channel');
  writeFileSync(channel, 'beta\n');
  writeFileSync(db + '.from-fixture', 'recovery copy');
  writeFileSync(db + '.docker-context', 'default\n');
  const files = [unit, launcher, channel, join(w.home, '.config/hatchabot/env'), join(w.home, '.config/hatchabot/channel'), join(w.repo, '.env')];
  const contents = files.map(f => readFileSync(f));
  return (originalDb = db) => {
    expect(files.map(f => readFileSync(f))).toEqual(contents);
    expect(lstatSync(launcher).isSymbolicLink()).toBe(true);
    expect(readFileSync(originalDb + '.from-fixture', 'utf8')).toBe('recovery copy');
    expect(readFileSync(originalDb + '.docker-context', 'utf8')).toBe('default\n');
  };
}

// On macOS use the system parser. The Linux fixture supplies its raw-string
// extraction with plistlib, including the absence of an output newline (-n).
function macPlistTools(w: ReturnType<typeof world>) {
  writeFileSync(join(w.bin, 'uname'), '#!/bin/sh\necho Darwin\n', { mode: 0o755 });
  if (process.platform === 'darwin') symlinkSync('/usr/bin/plutil', join(w.bin, 'plutil'));
  else writeFileSync(join(w.bin, 'plutil'), `#!/usr/bin/python3 -I
import plistlib, sys
_, extract, key, fmt, expect, typ, no_newline, out, stdout, path = sys.argv
assert [extract, fmt, expect, typ, no_newline, out, stdout] == ['-extract', 'raw', '-expect', 'string', '-n', '-o', '-']
with open(path, 'rb') as f:
    args = plistlib.load(f)['ProgramArguments']
assert key.startswith('ProgramArguments.')
value = args[int(key.split('.')[1])]
assert isinstance(value, str)
sys.stdout.buffer.write(value.encode())
`, { mode: 0o755 });
}

function servicePlist(w: ReturnType<typeof world>, dir: string, kind = 'service') {
  const result = childProcess.spawnSync('bash', [resolve('scripts/launchd-plist.sh'), kind, dir, w.path], {
    cwd: w.home, encoding: 'utf8', env: scriptEnv(w.home, w.path, { TMPDIR: w.home }),
  });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout;
}

/** A purge-able install: a real database naming two agents, and the module to read it. */
function purgeWorld() {
  const w = world();
  rmSync(join(w.repo, 'data', 'hatchabot.sqlite'));
  const db = new Database(join(w.repo, 'data', 'hatchabot.sqlite'));
  db.exec('CREATE TABLE agents (id TEXT, runtime_ref TEXT, image TEXT)');
  db.prepare('INSERT INTO agents VALUES (?, ?, NULL)').run('11111111-aaaa', 'docker://hatchabot-leaky-11111111');
  db.prepare('INSERT INTO agents VALUES (?, ?, NULL)').run('22222222-bbbb', 'docker://hatchabot-stuck-22222222');
  db.close();
  const modules = dirname(dirname(createRequire(import.meta.url).resolve('better-sqlite3/package.json')));
  symlinkSync(modules, join(w.repo, 'node_modules'));
  // docker: each agent's volume exists; the leaky one is held by a never-
  // started one-shot (removable), the stuck one's rm is refused regardless.
  writeFileSync(join(w.bin, 'docker'), `#!/usr/bin/env bash
echo "docker $*" >> ${shellWord(w.log)}
case "$1 $2" in
  "volume ls") for a in "$@"; do case "$a" in name=*) n="\${a#name=^}"; echo "\${n%\$}" ;; esac; done ;;
  "volume rm") if [ "$3" = hatchabot-stuck-22222222-vol ]; then echo "Error response from daemon: remove $3: volume is in use - [feedc0de]" >&2; exit 1; fi ;;
  "ps -aq") case "$*" in *volume=hatchabot-leaky-11111111-vol*status=created*) echo leak111 ;; esac ;;
esac
exit 0
`, { mode: 0o755 });
  return w;
}

describe('scripts/uninstall.sh', () => {
  it('keeps every shim on one PATH entry when the temp directory contains a colon', () => {
    const parent = readerHome('hb-uninstall:temp-'); dirs.push(parent);
    vi.stubEnv('TMPDIR', parent);
    const w = world();
    expect(w.repo.startsWith(parent + '/')).toBe(true);
    expect(w.bin).not.toContain(':'); // Before running anything that might find a system Docker.
    expect(realpathSync(w.bin)).toBe(realpathSync(join(dirname(w.repo), 'bin')));
    using start = vi.spyOn(childProcess, 'spawnSync');
    const result = run(w, ['--yes']);
    expect(start.mock.lastCall?.[2]?.cwd).toBe(w.home);
    expect(start.mock.lastCall?.[2]?.env).toStrictEqual(scriptEnv(w.home, w.path, { TMPDIR: w.home }));
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(w.log, 'utf8')).toContain('systemctl ');
  });

  it('--purge removes a leaked one-shot holding a volume, and names a volume it could not remove (review, 2026-09-29)', () => {
    const w = purgeWorld();
    const r = run(w, ['--purge', '--yes']);
    const calls = readFileSync(w.log, 'utf8');
    expect(calls).toContain('docker rm -f leak111');
    expect(calls).toContain('docker volume rm hatchabot-leaky-11111111-vol');
    expect(calls.indexOf('docker rm -f leak111')).toBeLessThan(calls.indexOf('docker volume rm hatchabot-leaky-11111111-vol'));
    expect(r.stdout).toContain('could NOT remove volume hatchabot-stuck-22222222-vol: Error response from daemon');
    expect(r.stdout).toContain('removed 1 volumes');
    expect(r.stdout).toMatch(/these agent volumes are NOT[\s\S]*hatchabot-stuck-22222222-vol/);
    expect(r.stdout).not.toContain('Its agents, volumes and database are gone.');
    expect(r.status, r.stdout + r.stderr).toBe(1);
  });


  it('--purge refuses when the database is there but its reader is not installed', () => {
    const w = world();
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(2);
    expect(r.stdout).toMatch(/Cannot read the database/);
    expect(existsSync(join(w.repo, 'data', 'hatchabot.sqlite'))).toBe(true);
    expect(existsSync(w.log)).toBe(false); // nothing was stopped or removed
  });

  it('--purge refuses while HATCHABOT_ENV_FILE is set in the shell, and removes nothing: it is for tests only (HB-1906)', () => {
    const w = purgeWorld();
    const r = run(w, ['--purge', '--yes'], { HATCHABOT_ENV_FILE: join(w.home, 'other-settings') });
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stderr).toContain('HATCHABOT_ENV_FILE is set in this shell');
    expect(existsSync(join(w.repo, 'data', 'hatchabot.sqlite'))).toBe(true);
    expect(existsSync(w.log)).toBe(false); // nothing was stopped or removed
    // Without the purge it is no danger: the install folder's .env decides, as before.
    expect(run(world(), ['--yes'], { HATCHABOT_ENV_FILE: join(w.home, 'other-settings') }).status).toBe(0);
  });

  describe('run with sudo (HB-2225)', () => {
    /**
     * The script as root: `id -u` is 0 and HOME is root's (on a Mac, sudo keeps
     * the user's). The checkout belongs to ada, by `ls` of what is in it; a link
     * to it is root's. The machine's list of users has ada's home folder.
     */
    function asRoot(w: ReturnType<typeof world>, system = 'Linux') {
      const ada = join(dirname(w.home), 'ada');
      const shim = (name: string, body: string) => writeFileSync(join(w.bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
      shim('id', 'case "$1" in -u) echo 0 ;; *) echo root ;; esac');
      shim('uname', `echo ${system}`);
      shim('ls', `case "$1 $2" in "-ld "*/.) echo "drwxr-xr-x 9 ada ada 4096 Dec 28 03:00 $2" ;; "-ld "*) echo "lrwxrwxrwx 1 root root 4 Dec 28 03:00 $2" ;; *) exec ${systemTool('ls')} "$@" ;; esac`);
      if (system === 'Darwin') shim('dscl', `[ "$*" = ". -read /Users/ada NFSHomeDirectory" ] && echo "NFSHomeDirectory: ${ada}"`);
      else shim('getent', `[ "$*" = "passwd ada" ] && echo "ada:x:1000:1000::${ada}:/bin/bash"`);
      const unit = join(ada, system === 'Darwin' ? 'Library/LaunchAgents/com.hatchabot.control-plane.plist' : '.config/systemd/user/hatchabot.service');
      const put = (file: string) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, `[Service]\nWorkingDirectory=${w.repo}\n`); };
      return { unit, put, rootsUnit: join(w.home, '.config/systemd/user/hatchabot.service') };
    }
    const refused = (w: ReturnType<typeof world>, r: ReturnType<typeof run>, unit: string) => {
      expect(r.status, r.stdout + r.stderr).toBe(2);
      expect(r.stderr).toContain(`✗ This is root, and Hatchabot runs as ada, whose checkout this is (${unit}): from here it cannot see or stop the service. Nothing was stopped or removed. Log in as ada and run it again without sudo.`);
      expect(r.stdout).not.toContain('no longer');
      expect(existsSync(w.log)).toBe(false); // neither systemd, launchd nor docker was asked for anything
      for (const kept of [unit, join(w.repo, 'data/hatchabot.sqlite'), join(w.repo, '.env')]) expect(existsSync(kept), kept).toBe(true);
    };

    it.each([['Linux', ['--yes']], ['Linux', ['--purge', '--yes']], ['Darwin', ['--yes']]])('on %s with %j it refuses before anything, and says whose it is', (system, args) => {
      const w = purgeWorld(), { unit, put } = asRoot(w, system);
      put(unit);
      refused(w, run(w, args), unit);
    });

    it('nor does a link root made to the checkout, or a unit left in root\'s own home folder, get past it', () => {
      const w = purgeWorld(), { unit, put, rootsUnit } = asRoot(w);
      put(unit); put(rootsUnit);
      refused(w, run(w, ['--purge', '--yes']), unit);
      rmSync(rootsUnit);
      const link = join(dirname(w.home), 'opt-hatchabot');
      symlinkSync(w.repo, link);
      refused(w, run({ ...w, repo: link }, ['--purge', '--yes']), unit);
    });

    it('goes on for an install root runs itself in a checkout that is ada\'s, and again on the second run, with its unit gone', () => {
      const w = world(), { put, rootsUnit } = asRoot(w);
      put(rootsUnit);
      const first = run(w, ['--yes']);
      expect(first.status, first.stdout + first.stderr).toBe(0);
      expect(readFileSync(w.log, 'utf8')).toContain('systemctl --user stop hatchabot.service');
      expect(first.stdout).toContain('Hatchabot is no longer running or installed on this machine.');
      expect(existsSync(rootsUnit)).toBe(false);
      const second = run(w, ['--yes']);
      expect(second.status, second.stdout + second.stderr).toBe(0);
    });
  });

  it('with no service found to stop it says so, and never that Hatchabot is no longer running (HB-2225)', () => {
    for (const system of ['Linux', 'Darwin']) {
      const w = world();
      writeFileSync(join(w.bin, 'uname'), `#!/bin/sh\necho ${system}\n`, { mode: 0o755 });
      const r = run(w, ['--yes']);
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(r.stdout).toMatch(/no (systemd units|launchd jobs) found \(nothing was installed, or it runs under a different user\)/);
      expect(r.stdout).toContain('This found no service of Hatchabot\'s to stop, so it stopped none: one that another user of this machine runs, or that was started by hand, is still running.');
      expect(r.stdout).not.toContain('no longer running');
    }
  });

  it('without --purge the user\'s CLI token and channel pin stay; the service is stopped, not the data', () => {
    const w = world();
    const r = run(w, ['--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(existsSync(join(w.home, '.config', 'hatchabot', 'env'))).toBe(true);
    expect(existsSync(join(w.home, '.config', 'hatchabot', 'channel'))).toBe(true);
    expect(existsSync(join(w.repo, 'data', 'hatchabot.sqlite'))).toBe(true);
    const calls = readFileSync(w.log, 'utf8');
    expect(calls).not.toMatch(/docker (rm|volume rm|rmi)/);
  });
});

describe('scripts/uninstall.sh acts on the Docker the service runs its agents on, as its start wrote it down, not the docker CLI\'s current context (HB-1728)', () => {
  /**
   * Docker Engine (`default`) and Docker Desktop (`desktop-linux`) on one
   * machine, in front of purgeWorld's database: the agents' volumes are on
   * `has` only. The client picks a daemon as the docker CLI does (DOCKER_HOST,
   * DOCKER_CONTEXT, then the current context, desktop-linux here: Docker
   * Desktop opened since the service started). `calls`: the daemon each went to.
   */
  function twoDockers(has = 'default') {
    const w = purgeWorld();
    const current = join(w.repo, 'current-context'), log = join(w.repo, 'contexts.log');
    writeFileSync(current, 'desktop-linux\n');
    writeFileSync(join(w.bin, 'docker'), `#!/usr/bin/env bash
if [ -n "\${DOCKER_HOST:-}" ]; then to=$DOCKER_HOST
elif [ -n "\${DOCKER_CONTEXT:-}" ]; then to=$DOCKER_CONTEXT
else read -r to < ${shellWord(current)}; fi
echo "$to|$*" >> ${shellWord(log)}
if [ "$1 $2" = 'context inspect' ]; then
  name="\${5:-$to}"
  case "$name" in default|desktop-linux) echo "$name"; exit 0 ;; esac
  echo "context \\"$name\\": context not found: fixture" >&2; exit 1
fi
[ "$to" = '${has}' ] || exit 0
case "$1 $2" in
  "volume ls") for a in "$@"; do case "$a" in name=*) n="\${a#name=^}"; echo "\${n%\$}" ;; esac; done ;;
esac
exit 0
`, { mode: 0o755 });
    const record = join(w.repo, 'data', 'hatchabot.sqlite.docker-context');
    const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : [])
      .map((l) => ({ to: l.slice(0, l.indexOf('|')), args: l.slice(l.indexOf('|') + 1) }));
    /** What was stopped or removed: any call but a look. */
    const changed = () => calls().filter((c) => /^(rm|stop|rmi|volume rm|network rm)\b/.test(c.args));
    return { w, record, calls, changed, db: join(w.repo, 'data', 'hatchabot.sqlite') };
  }

  it('after Docker Desktop made its context current, --purge still stops and removes the agents on Docker Engine, then the record with the database', () => {
    const { w, record, calls, db } = twoDockers();
    writeFileSync(record, 'default\n# The docker context Hatchabot\'s service pinned at its last start\n');
    writeFileSync(`${record}.4242.tmp`, 'defa'); // one a start cut off as it wrote it
    // This shell's own context is not the service's: dropped, and said (HB-1728 review).
    const r = run(w, ['--purge', '--yes'], { DOCKER_CONTEXT: 'made-up-shell-context' });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toMatch(/Note: not using.* DOCKER_CONTEXT from this shell/);
    expect(calls()[0]).toEqual({ to: 'desktop-linux', args: 'context inspect --format {{.Name}} default' });
    expect(calls().slice(1).filter((c) => c.to !== 'default')).toEqual([]);
    expect(calls().map((c) => c.args)).toEqual(expect.arrayContaining(['volume rm hatchabot-leaky-11111111-vol', 'volume rm hatchabot-stuck-22222222-vol']));
    expect(r.stdout).toContain('removed 2 volumes');
    expect(r.stderr).not.toMatch(/docker context/);
    for (const f of [db, record, `${record}.4242.tmp`]) expect(existsSync(f), f).toBe(false);
  });

  it('DOCKER_TLS as the rest of the daemon settings, as upgrade.sh has it: this shell\'s is dropped, and said; the one .env sets reaches every docker call (HB-1973)', () => {
    for (const [where, dotenv, shell, tls] of [
      ['this shell', 'HATCHABOT_SECRET_KEY=x\nDOCKER_HOST=tcp://192.0.2.20:2376\n', { DOCKER_TLS: '1' }, 'unset'],
      ['.env', 'HATCHABOT_SECRET_KEY=x\nDOCKER_HOST=tcp://192.0.2.20:2376\nDOCKER_TLS=1\n', {}, '1'],
    ] as const) {
      const { w } = twoDockers();
      const log = join(w.repo, 'daemon.log');
      writeFileSync(join(w.bin, 'docker'), `#!/usr/bin/env bash
echo "host=\${DOCKER_HOST-unset} tls=\${DOCKER_TLS-unset}|$*" >> ${shellWord(log)}
case "$1 $2" in
  "volume ls") for a in "$@"; do case "$a" in name=*) n="\${a#name=^}"; echo "\${n%\$}" ;; esac; done ;;
esac
exit 0
`, { mode: 0o755 });
      writeFileSync(join(w.repo, '.env'), dotenv);
      const r = run(w, ['--purge', '--yes'], shell);
      expect(r.status, where + r.stdout + r.stderr).toBe(0);
      if (where === 'this shell') expect(r.stdout).toMatch(/Note: not using.* DOCKER_TLS from this shell/);
      const at = `host=tcp://192.0.2.20:2376 tls=${tls}|`;
      const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean);
      expect(calls, where).toEqual(expect.arrayContaining([`${at}volume rm hatchabot-leaky-11111111-vol`]));
      expect(calls.filter((c) => !c.startsWith(at)), where).toEqual([]);
    }
  });

  it('DOCKER_CONTEXT in .env wins over the record, as it does for the service', () => {
    const { w, record, calls, db } = twoDockers('desktop-linux');
    writeFileSync(record, 'default\n');
    writeFileSync(join(w.repo, '.env'), 'HATCHABOT_SECRET_KEY=x\nDOCKER_CONTEXT=desktop-linux\n');
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(new Set(calls().map((c) => c.to))).toEqual(new Set(['desktop-linux']));
    expect(calls().filter((c) => c.args.startsWith('context inspect --format {{.Name}} '))).toEqual([]);
    expect(r.stdout).toContain('removed 2 volumes');
    expect(existsSync(db)).toBe(false);
  });

  it.each([
    ['a context this client does not have', 'made-up-gone\n', 'The docker context "made-up-gone" Hatchabot\'s service runs its agents on'],
    ['a FIFO, not a regular file', null, 'cannot be read (not a regular file)'],
  ] as const)('a record naming %s: --purge refuses and deletes nothing, naming the record and the way on (HB-1728 review)', (_, text, said) => {
    const { w, record, changed, db } = twoDockers();
    if (text === null) execFileSync('mkfifo', [record], { cwd: w.home, env: scriptEnv(w.home, w.path, { TMPDIR: w.home }) }); else writeFileSync(record, text);
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(2);
    expect(r.stderr).toContain(said);
    expect(r.stderr).toContain('so --purge stops here (below).');
    // Not "pinned at its start, where its agents are": a start keeps a record whose context is missing for now, and pins another (HB-1734).
    expect(r.stdout).toContain(`The docker context Hatchabot's service runs its agents on, as its start wrote it down in ${record}, is not one the docker client here can use (above).`);
    expect(r.stdout).not.toContain('pinned at its start');
    expect(r.stdout).toContain('Refusing.');
    expect(r.stdout).toContain(`name the Docker its agents are on in ${w.repo}/.env (DOCKER_CONTEXT=<a context of this client> or DOCKER_HOST=…)`);
    expect(r.stdout).toContain('--purge-anyway');
    expect(changed()).toEqual([]);
    expect(existsSync(w.log) ? readFileSync(w.log, 'utf8') : '').not.toMatch(/systemctl|launchctl/);
    for (const f of [db, join(w.repo, '.env')]) expect(existsSync(f), f).toBe(true);
  });

  it('a plain uninstall with a record it cannot use goes on, on the current context, and says so', () => {
    const { w, record, calls, db } = twoDockers();
    writeFileSync(record, 'made-up-gone\n');
    const r = run(w, ['--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stderr).toContain('The docker context "made-up-gone" Hatchabot\'s service runs its agents on');
    expect(r.stderr).toContain("this run goes to the docker CLI's current context instead, as a start of the service does while it is missing; the record is kept");
    expect(new Set(calls().slice(1).map((c) => c.to))).toEqual(new Set(['desktop-linux']));
    // Kept: the service's next start finds it again once the context is back (HB-1732 review).
    expect(readFileSync(record, 'utf8')).toBe('made-up-gone\n');
    expect(existsSync(db)).toBe(true);
  });
});

describe('scripts/uninstall.sh --purge refuses when Docker answers with none of the agents its database names (HB-1728 review)', () => {
  /** purgeWorld's database, and a Docker that answers but has none of its agents (another context's, another user's). */
  function elsewhere() {
    const w = purgeWorld();
    dockerShim(w, '"context inspect"*) echo made-up-other ;;');
    return { w, db: join(w.repo, 'data', 'hatchabot.sqlite') };
  }

  it('--purge refuses, names the Docker it asked, and deletes nothing', () => {
    const { w, db } = elsewhere();
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(2);
    expect(r.stdout).toContain('Docker answered on the docker context "made-up-other", and 2 of this install\'s 2 agents on this machine have neither a container nor a volume there:\n  · hatchabot-leaky-11111111\n  · hatchabot-stuck-22222222\n');
    expect(r.stdout).toContain('--purge-anyway');
    const calls = readFileSync(w.log, 'utf8');
    expect(calls).not.toMatch(/docker (rm|stop|volume rm|rmi|network rm)|systemctl|launchctl/);
    for (const f of [db, join(w.repo, '.env')]) expect(existsSync(f), f).toBe(true);
  });

  it('with DOCKER_HOST in .env, it names that', () => {
    const { w } = elsewhere();
    writeFileSync(join(w.repo, '.env'), 'HATCHABOT_SECRET_KEY=x\nDOCKER_HOST=unix:///made-up/other.sock\n');
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(2);
    expect(r.stdout).toContain('Docker answered on DOCKER_HOST=unix:///made-up/other.sock, and 2 of');
  });

  it('--purge-anyway goes on: the database and .env go', () => {
    const { w, db } = elsewhere();
    const r = run(w, ['--purge-anyway', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).not.toContain('Refusing');
    for (const f of [db, join(w.repo, '.env')]) expect(existsSync(f), f).toBe(false);
  });

  it('--purge-anyway also goes past a record this client cannot use, on the current context', () => {
    const { w, db } = elsewhere();
    dockerShim(w, `"context inspect --format {{.Name}} made-up-gone") echo 'context "made-up-gone": context not found: fixture' >&2; exit 1 ;;
"context inspect"*) echo made-up-other ;;`);
    writeFileSync(join(w.repo, 'data', 'hatchabot.sqlite.docker-context'), 'made-up-gone\n');
    const r = run(w, ['--purge-anyway', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stderr).toContain("this run goes to the docker CLI's current context instead");
    expect(existsSync(db)).toBe(false);
  });

  it('each agent is looked for: a Docker with one agent\'s volume and not the other\'s is refused, and nothing is stopped or removed (HB-1728 review 2)', () => {
    const w = purgeWorld();
    // An empty volume under one agent's name on the Docker asked (a Retry there made it); the other agent is elsewhere.
    dockerShim(w, `"context inspect"*) echo made-up-other ;;
"volume ls"*name=^hatchabot-leaky-11111111-vol*) echo hatchabot-leaky-11111111-vol ;;`);
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(2);
    expect(r.stdout).toContain('Docker answered on the docker context "made-up-other", and 1 of this install\'s 2 agents on this machine have neither a container nor a volume there:\n  · hatchabot-stuck-22222222\n');
    expect(r.stdout).not.toContain('· hatchabot-leaky-11111111');
    expect(readFileSync(w.log, 'utf8')).not.toMatch(/docker (rm|stop|volume rm|rmi|network rm)|systemctl|launchctl/);
    for (const f of [join(w.repo, 'data', 'hatchabot.sqlite'), join(w.repo, '.env')]) expect(existsSync(f), f).toBe(true);
  });

  /** A database with these agents: [ref, state, on a runner]. */
  function agents(rows: [string, string, boolean][]) {
    const w = world();
    rmSync(join(w.repo, 'data', 'hatchabot.sqlite'));
    const db = new Database(join(w.repo, 'data', 'hatchabot.sqlite'));
    db.exec('CREATE TABLE hosts (id TEXT, kind TEXT, name TEXT, settings TEXT); CREATE TABLE agents (id TEXT, name TEXT, host_id TEXT, runtime_ref TEXT, image TEXT, state TEXT)');
    db.prepare('INSERT INTO hosts VALUES (?, ?, ?, ?)').run('h-local', 'local', 'This machine', '{}');
    db.prepare('INSERT INTO hosts VALUES (?, ?, ?, ?)').run('h-runner', 'cloud', 'Garage box', JSON.stringify({ dockerHost: 'ssh://garage-box.example.test' }));
    rows.forEach(([ref, state, runner], i) => db.prepare('INSERT INTO agents VALUES (?, ?, ?, ?, NULL, ?)').run(`${i}-fixture`, `Fixture ${i}`, runner ? 'h-runner' : 'h-local', ref, state));
    db.close();
    symlinkSync(dirname(dirname(createRequire(import.meta.url).resolve('better-sqlite3/package.json'))), join(w.repo, 'node_modules'));
    return w;
  }

  it('a deleted agent\'s leftover volume is no hit: the live agent it lacks is still missing (HB-1728 review 2)', () => {
    const w = agents([['docker://hatchabot-meal-planner-11111111', 'DELETED', false], ['docker://hatchabot-garden-notes-22222222', 'RUNNING', false]]);
    dockerShim(w, `"context inspect"*) echo made-up-other ;;
"volume ls"*name=^hatchabot-meal-planner-11111111-vol*) echo hatchabot-meal-planner-11111111-vol ;;`);
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(2);
    expect(r.stdout).toContain('1 of this install\'s 1 agent on this machine have neither a container nor a volume there:\n  · hatchabot-garden-notes-22222222\n');
    expect(existsSync(join(w.repo, 'data', 'hatchabot.sqlite'))).toBe(true);
  });

  it('a record this client cannot use does not stop a purge with no agent on this machine: its only agent was deleted (HB-1728 review 2)', () => {
    const w = agents([['docker://hatchabot-meal-planner-11111111', 'DELETED', false]]);
    dockerShim(w, '"context inspect"*made-up-gone*) echo \'context "made-up-gone": context not found: fixture\' >&2; exit 1 ;;');
    writeFileSync(join(w.repo, 'data', 'hatchabot.sqlite.docker-context'), 'made-up-gone\n');
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stderr).toContain("this run goes to the docker CLI's current context instead");
    expect(r.stdout).not.toContain('Refusing');
    expect(existsSync(join(w.repo, 'data', 'hatchabot.sqlite'))).toBe(false);
  });

  it('a deleted agent, or one on a runner, is not looked for here', () => {
    const w = world();
    rmSync(join(w.repo, 'data', 'hatchabot.sqlite'));
    const db = new Database(join(w.repo, 'data', 'hatchabot.sqlite'));
    db.exec('CREATE TABLE hosts (id TEXT, kind TEXT, name TEXT, settings TEXT); CREATE TABLE agents (id TEXT, name TEXT, host_id TEXT, runtime_ref TEXT, image TEXT, state TEXT)');
    db.prepare('INSERT INTO hosts VALUES (?, ?, ?, ?)').run('h-local', 'local', 'This machine', '{}');
    db.prepare('INSERT INTO hosts VALUES (?, ?, ?, ?)').run('h-runner', 'cloud', 'Garage box', JSON.stringify({ dockerHost: 'ssh://garage-box.example.test' }));
    db.prepare('INSERT INTO agents VALUES (?, ?, ?, ?, NULL, ?)').run('11111111-aaaa', 'Meal Planner', 'h-local', 'docker://hatchabot-meal-planner-11111111', 'DELETED');
    db.prepare('INSERT INTO agents VALUES (?, ?, ?, ?, NULL, ?)').run('22222222-bbbb', 'Garden Notes', 'h-runner', 'docker://hatchabot-garden-notes-22222222', 'RUNNING');
    db.close();
    symlinkSync(dirname(dirname(createRequire(import.meta.url).resolve('better-sqlite3/package.json'))), join(w.repo, 'node_modules'));
    const r = run(w, ['--purge', '--forget-runners', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).not.toContain('Docker answered on');
    expect(existsSync(join(w.repo, 'data', 'hatchabot.sqlite'))).toBe(false);
  });
});

describe('scripts/uninstall.sh when Docker does not answer (audit #024)', () => {
  /** A docker whose every call fails as a stopped daemon's does — or only the calls `failing` matches. */
  const dockerDown = (w: ReturnType<typeof world>, failing = '*') => writeFileSync(join(w.bin, 'docker'), `#!/usr/bin/env bash
echo "docker $*" >> ${shellWord(w.log)}
case "$*" in ${failing}) echo "Cannot connect to the Docker daemon. Is the docker daemon running?" >&2; exit 1 ;; esac
exit 0
`, { mode: 0o755 });

  it('--purge refuses before it does anything: the database and .env are the only map to the agents', () => {
    const w = purgeWorld();
    dockerDown(w);
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(2);
    expect(r.stdout).toContain('Docker is not answering');
    expect(r.stdout).not.toContain('Its agents, volumes and database are gone');
    expect(existsSync(join(w.repo, 'data', 'hatchabot.sqlite'))).toBe(true);
    expect(existsSync(join(w.repo, '.env'))).toBe(true);
    expect(readFileSync(w.log, 'utf8').trim().split('\n')).toEqual(['docker info']); // no service, CLI or agent was touched
  });

  it('a daemon that stops answering part-way: the database and .env are kept, and it says so, exit 1', () => {
    const w = purgeWorld();
    dockerDown(w, '"volume ls"*');
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stdout).toContain('Docker stopped answering part-way');
    expect(existsSync(join(w.repo, 'data', 'hatchabot.sqlite'))).toBe(true);
    expect(existsSync(join(w.repo, '.env'))).toBe(true);
  });

  it('a purge that lost Docker part-way after removing every volume it listed names --purge-anyway for the run after (HB-1728 review 2)', () => {
    const w = purgeWorld();
    // The containers cannot be listed; the volumes can, and go.
    dockerShim(w, `"ps -aq --filter name=^/"*) echo "Cannot connect to the Docker daemon. Is the docker daemon running?" >&2; exit 1 ;;
${VOLS}`);
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stdout).toContain('removed 2 volumes');
    expect(r.stdout).toContain('Docker stopped answering part-way');
    expect(r.stdout).toContain('This run removed every volume of theirs it listed, so the next run may find none of them on this Docker and refuse: run it as ./scripts/uninstall.sh --purge-anyway once Docker answers.');
    expect(existsSync(join(w.repo, 'data', 'hatchabot.sqlite'))).toBe(true);
    // Volumes not all removed: not said.
    const v = purgeWorld();
    dockerDown(v, '"volume ls"*');
    expect(run(v, ['--purge', '--yes']).stdout).not.toContain('--purge-anyway once Docker answers');
  });

  it('without --purge nothing is deleted anyway, but it says the agents were not stopped, exit 1', () => {
    const w = purgeWorld();
    dockerDown(w);
    const r = run(w, ['--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stdout).toContain('could NOT ask Docker for this install\'s agents');
    expect(r.stdout).not.toContain('none running');
    expect(existsSync(join(w.repo, 'data', 'hatchabot.sqlite'))).toBe(true);
  });
});

describe('scripts/uninstall.sh removes nothing while the service may still run (audit #027)', () => {
  /** This install's service unit, and a systemctl whose stop fails; is-active answers `state`. */
  function failingStop(state: string) {
    const w = purgeWorld();
    dockerShim(w, VOLS);
    const units = join(w.home, '.config', 'systemd', 'user'); mkdirSync(units, { recursive: true });
    const unit = join(units, 'hatchabot.service'); writeFileSync(unit, `[Service]\nWorkingDirectory=${w.repo}\n`);
    writeFileSync(join(w.bin, 'systemctl'), `#!/usr/bin/env bash
echo "systemctl $*" >> ${shellWord(w.log)}
case "$*" in
  *"stop hatchabot.service") echo "Failed to stop hatchabot.service: Transport endpoint is not connected" >&2; exit 1 ;;
  *"is-active hatchabot.service") echo ${shellWord(state)}; [ ${shellWord(state)} = active ] && exit 0; exit 3 ;;
esac
exit 0
`, { mode: 0o755 });
    return { w, unit, r: run(w, ['--purge', '--yes']) };
  }

  it('a service that did not stop keeps its unit, and the CLI, agents, database and .env are left alone, exit 1', () => {
    const { w, unit, r } = failingStop('active');
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stdout).toContain('could NOT stop hatchabot.service');
    expect(r.stdout).not.toContain('no longer running');
    expect(existsSync(unit)).toBe(true);
    expect(existsSync(join(w.repo, 'data', 'hatchabot.sqlite'))).toBe(true);
    expect(existsSync(join(w.repo, '.env'))).toBe(true);
    expect(existsSync(join(w.home, '.config', 'hatchabot', 'env'))).toBe(true);
    expect(readFileSync(w.log, 'utf8')).not.toMatch(/docker (stop|rm|volume rm)|npm unlink/);
  });

  it('a unit that will not stop: the refusal names the units it stopped that systemd said ran, with how to start each again; never one already stopped, and one whose state it would not give apart (HB-1964, and its review)', () => {
    const w = purgeWorld();
    dockerShim(w, VOLS);
    writeFileSync(join(w.bin, 'uname'), '#!/bin/sh\necho Linux\n', { mode: 0o755 });
    const units = join(w.home, '.config', 'systemd', 'user'); mkdirSync(units, { recursive: true });
    writeFileSync(join(units, 'hatchabot.service'), `[Service]\nWorkingDirectory=${w.repo}\n`);
    const others = ['hatchabot-backup.timer', 'hatchabot-backup.service', 'hatchabot-mgmt-bot.service', 'hatchabot-follow-channel.timer'];
    for (const u of others) writeFileSync(join(units, u), '[Unit]\n');
    // Each unit's state, kept as systemd keeps it: the service runs; the
    // backup's timer was stopped by hand before this run, and its service runs
    // only when the timer starts it; the management bot runs and will not
    // stop; for the release follower's timer systemd gives no state.
    const state = join(w.home, 'unit-states'); mkdirSync(state);
    for (const [u, st] of [['hatchabot.service', 'active'], ['hatchabot-backup.timer', 'inactive'], ['hatchabot-backup.service', 'inactive'], ['hatchabot-mgmt-bot.service', 'active'], ['hatchabot-follow-channel.timer', 'active']] as const) writeFileSync(join(state, u), st);
    writeFileSync(join(w.bin, 'systemctl'), `#!/usr/bin/env bash
echo "systemctl $*" >> ${shellWord(w.log)}
S=${shellWord(state)}
case "$2" in
  is-active)
    if [ "$3" = hatchabot-follow-channel.timer ]; then echo "Failed to connect to bus: No medium found" >&2; exit 1; fi
    st="$(cat "$S/$3" 2>/dev/null || echo inactive)"; echo "$st"; [ "$st" = active ] && exit 0; exit 3 ;;
  stop)
    if [ "$3" = hatchabot-mgmt-bot.service ]; then echo "Failed to stop hatchabot-mgmt-bot.service: Transport endpoint is not connected" >&2; exit 1; fi
    echo inactive > "$S/$3" ;;
esac
exit 0
`, { mode: 0o755 });
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stdout).toContain('could NOT stop hatchabot-mgmt-bot.service');
    expect(r.stdout).not.toContain('nothing else was touched');
    const [ran, unsure = ''] = r.stdout.split('It also stopped these, which it could not tell were running before (systemd or launchd gave no state). Start each only if it was:\n');
    expect(ran).toContain('It had already stopped these, and left them stopped. To start each again:\n  systemctl --user start hatchabot.service\n');
    expect(ran).not.toMatch(/start hatchabot-(backup|mgmt-bot|follow-channel)/);
    expect(unsure.split('\n')[0]).toBe('  systemctl --user start hatchabot-follow-channel.timer');
    expect(r.stdout).not.toMatch(/start hatchabot-backup|start hatchabot-mgmt-bot/);
    for (const u of ['hatchabot.service', ...others]) expect(existsSync(join(units, u)), u).toBe(true);
    expect(existsSync(join(w.repo, 'data', 'hatchabot.sqlite'))).toBe(true);
    expect(existsSync(join(w.repo, '.env'))).toBe(true);
    expect(readFileSync(w.log, 'utf8')).not.toMatch(/systemctl --user disable|docker (stop|rm|volume rm)|npm unlink/);
  });

  it('on a Mac, a job that will not unload: the refusal names the job it unloaded that launchd had loaded, with the command to load it again, and not one unloaded before this run (HB-1964, and its review)', () => {
    const w = purgeWorld();
    dockerShim(w, VOLS);
    macPlistTools(w);
    const agents = join(w.home, 'Library', 'LaunchAgents'); mkdirSync(agents, { recursive: true });
    const plist = join(agents, 'com.hatchabot.control-plane.plist');
    writeFileSync(plist, servicePlist(w, w.repo));
    writeFileSync(join(agents, 'com.hatchabot.backup.plist'), servicePlist(w, w.repo, 'backup'));
    writeFileSync(join(agents, 'com.agentclaw.backup.plist'), servicePlist(w, w.repo, 'backup'));
    // launchd's jobs, kept as it keeps them: the service and the backup are
    // loaded, the pre-rename backup was unloaded before this run, and the
    // backup will not unload.
    const loaded = join(w.home, 'loaded-jobs'); mkdirSync(loaded);
    for (const l of ['com.hatchabot.control-plane', 'com.hatchabot.backup']) writeFileSync(join(loaded, l), '');
    writeFileSync(join(w.bin, 'launchctl'), `#!/usr/bin/env bash
echo "launchctl $*" >> ${shellWord(w.log)}
S=${shellWord(loaded)}
case "$1" in
  list) [ -f "$S/$2" ] && exit 0; echo "Could not find service \\"$2\\" in domain for port" >&2; exit 113 ;;
  unload) l="\${2##*/}"; l="\${l%.plist}"; [ "$l" = com.hatchabot.backup ] && exit 5; rm -f "$S/$l" ;;
esac
exit 0
`, { mode: 0o755 });
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stdout).toContain('could NOT stop com.hatchabot.backup');
    expect(r.stdout).not.toContain('nothing else was touched');
    expect(r.stdout).toContain('It had already stopped these, and left them stopped. To start each again:');
    expect(r.stdout).toMatch(/^ {2}launchctl load \S*com\.hatchabot\.control-plane\.plist$/m);
    expect(r.stdout).not.toMatch(/launchctl load \S*com\.(hatchabot|agentclaw)\.backup\.plist/);
    expect(r.stdout).not.toContain('could not tell');
    expect(existsSync(plist)).toBe(true);
    expect(existsSync(join(w.repo, 'data', 'hatchabot.sqlite'))).toBe(true);
    expect(existsSync(join(w.repo, '.env'))).toBe(true);
  });

  it('a failed stop whose service is inactive all the same goes on as usual', () => {
    const { w, unit, r } = failingStop('inactive');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(existsSync(unit)).toBe(false);
    expect(existsSync(join(w.repo, 'data', 'hatchabot.sqlite'))).toBe(false);
  });

  /**
   * This install's service and its backup timer by their unit files, and a
   * systemctl that answers as the real one does (systemd 255) where: no user
   * bus is there (a shell from su or sudo -iu); another program is PID 1; the
   * command is not installed; or systemd never loaded the units.
   */
  function askedOf(systemd: 'no user bus' | 'not PID 1' | 'no systemctl' | 'never loaded', args: string[]) {
    const w = purgeWorld();
    dockerShim(w, VOLS);
    writeFileSync(join(w.bin, 'uname'), '#!/bin/sh\necho Linux\n', { mode: 0o755 });
    const dir = join(w.home, '.config', 'systemd', 'user'); mkdirSync(dir, { recursive: true });
    const units = [join(dir, 'hatchabot.service'), join(dir, 'hatchabot-backup.timer')];
    writeFileSync(units[0]!, `[Service]\nWorkingDirectory=${w.repo}\n`); writeFileSync(units[1]!, '[Timer]\nOnCalendar=daily\n');
    const answers = {
      'no user bus': `[ "$1" != --user ] || { echo "Failed to connect to bus: No medium found" >&2; exit 1; }
[ "$1" != is-system-running ] || echo running`,
      'not PID 1': `[ "$1" != is-system-running ] || { echo offline; exit 1; }
echo "System has not been booted with systemd as init system (PID 1). Can't operate." >&2; exit 1`,
      'never loaded': `case "$2" in
  stop) echo "Failed to stop $3: Unit $3 not loaded." >&2; exit 5 ;;
  is-active) echo inactive; exit 4 ;;
  list-unit-files) echo "0 unit files listed."; exit 1 ;;
esac`,
    };
    if (systemd === 'no systemctl') {
      rmSync(join(w.bin, 'systemctl'));
      // The machine's own is not on this PATH: never asked.
      expect(childProcess.spawnSync('bash', ['-c', 'command -v systemctl'], { env: scriptEnv(w.home, w.path) }).status).not.toBe(0);
    } else writeFileSync(join(w.bin, 'systemctl'), `#!/usr/bin/env bash\necho "systemctl $*" >> ${shellWord(w.log)}\n${answers[systemd]}\n`, { mode: 0o755 });
    return { w, units, r: run(w, args) };
  }

  it.each([['a plain uninstall', ['--yes']], ['a purge', ['--purge', '--yes']]])('%s in a shell that cannot reach the user\'s systemd (su -, sudo -iu) removes nothing, never says the service is gone, and gives the command that reaches it (HB-2174)', (_what, args) => {
    const { w, units, r } = askedOf('no user bus', args);
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stdout).toContain('could NOT stop hatchabot.service');
    expect(r.stdout).toContain('no user bus');
    expect(r.stdout).toContain('\n  export XDG_RUNTIME_DIR=/run/user/$(id -u)\n');
    expect(r.stdout).not.toMatch(/no longer (running|installed)|systemd does not run/);
    for (const u of units) expect(existsSync(u), u).toBe(true);
    expect(existsSync(join(w.repo, 'data', 'hatchabot.sqlite'))).toBe(true);
    expect(existsSync(join(w.repo, '.env'))).toBe(true);
    expect(readFileSync(w.log, 'utf8')).not.toMatch(/docker (stop|rm|volume rm|rmi|network rm)|npm unlink/);
  });

  it('a unit whose file is there and that systemd never loaded is no service that runs: uninstalled, its file too (HB-2174)', () => {
    const { w, units, r } = askedOf('never loaded', ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('Hatchabot is no longer running or installed on this machine.');
    for (const u of units) expect(existsSync(u), u).toBe(false);
    expect(existsSync(join(w.repo, 'data', 'hatchabot.sqlite'))).toBe(false);
  });

  // WSL without systemd, a container, a home copied from another machine.
  it.each(['not PID 1', 'no systemctl'] as const)('where systemd does not run the machine (%s) it is still uninstalled, unit files too, and it says that it stopped no server (HB-2174)', (systemd) => {
    const { w, units, r } = askedOf(systemd, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('systemd does not run on this machine');
    expect(r.stdout).toContain('one started by hand runs until you stop it');
    expect(r.stdout).not.toContain('no longer running');
    expect(r.stderr).not.toMatch(/systemctl|not been booted/); // nor an error for each thing systemd was not there to do
    for (const u of units) expect(existsSync(u), u).toBe(false);
    expect(existsSync(join(w.repo, 'data', 'hatchabot.sqlite'))).toBe(false);
  });

  it.each(['newline', 'trailing newline', 'malformed', 'conflicting jobs'])(
    'refuses a service plist with %s before taking any action', (kind) => {
      const w = purgeWorld();
      macPlistTools(w);
      const agents = join(w.home, 'Library/LaunchAgents');
      mkdirSync(agents, { recursive: true });
      const plist = join(agents, 'com.hatchabot.control-plane.plist');
      const dir = kind === 'newline' ? w.repo + '\nother' : kind === 'trailing newline' ? w.repo + '\n' : w.repo + '-missing';
      if (kind.includes('newline')) mkdirSync(dir);
      if (kind === 'conflicting jobs') {
        mkdirSync(dir);
        writeFileSync(join(agents, 'com.agentclaw.control-plane.plist'), servicePlist(w, dir));
      }
      // The writer strips trailing newlines from its own substitutions. Supply
      // that byte explicitly to check an on-disk plist that really contains it.
      const xml = kind === 'trailing newline'
        ? servicePlist(w, dir + 'END').replaceAll('\nEND', '\n')
        : servicePlist(w, kind === 'conflicting jobs' ? w.repo : dir);
      writeFileSync(plist, kind === 'malformed' ? '<plist>' : xml);
      const r = run(w, ['--purge', '--installed', '--yes']);
      expect(r.status, r.stdout + r.stderr).toBe(2);
      expect(r.stdout + r.stderr).toMatch(/nothing was removed/i);
      expect(r.stderr).toContain('If no install uses that job any more, unload and remove it');
      expect(existsSync(plist)).toBe(true);
      expect(existsSync(w.log)).toBe(false);
      expect(existsSync(join(w.repo, 'data/hatchabot.sqlite'))).toBe(true);
    });

  it('a launchd job whose checkout is gone does not block uninstalling this clone, as a systemd unit\'s does not', () => {
    const w = purgeWorld();
    dockerShim(w, VOLS);
    macPlistTools(w);
    const agents = join(w.home, 'Library/LaunchAgents');
    mkdirSync(agents, { recursive: true });
    // An AgentClaw-era backup job left behind by a checkout since deleted.
    const gone = w.repo + '-deleted';
    const stale = join(agents, 'com.agentclaw.backup.plist');
    writeFileSync(stale, servicePlist(w, gone, 'backup'));
    writeFileSync(join(w.bin, 'launchctl'), `#!/usr/bin/env bash\necho "launchctl $*" >> ${shellWord(w.log)}\n[ "$1" = list ] && exit 113\nexit 0\n`, { mode: 0o755 });
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('names ' + gone + ', which is not there');
    expect(r.stdout).not.toContain('The service runs from');
    // The stale job itself is still unloaded and removed, as before.
    expect(readFileSync(w.log, 'utf8')).toContain('launchctl unload');
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(join(w.repo, 'data/hatchabot.sqlite'))).toBe(false);
  });

  it('recognizes the pre-v2.162 launchd command with a literal absolute checkout', () => {
    const w = world();
    macPlistTools(w);
    const agents = join(w.home, 'Library/LaunchAgents');
    mkdirSync(agents, { recursive: true });
    // Use a simple absolute spelling even when the test's TMPDIR contains shell syntax.
    const checkout = mkdtempSync('/tmp/hb-old-plist-');
    dirs.push(checkout);
    const xml = servicePlist(w, checkout).replace('&quot;$1&quot;', () => '&quot;' + checkout + '&quot;')
      .replace(/<string>hatchabot<\/string><string>.*<\/string>\n/, '');
    writeFileSync(join(agents, 'com.agentclaw.control-plane.plist'), xml);
    const r = run(w, ['--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(2);
    expect(r.stdout).toContain('The service runs from ' + checkout);
    expect(existsSync(w.log)).toBe(false);
  });

  it('on a Mac, a launchd job still listed after the unload is kept, and nothing else is touched', () => {
    const w = purgeWorld();
    dockerShim(w, VOLS);
    macPlistTools(w);
    writeFileSync(join(w.bin, 'launchctl'), `#!/usr/bin/env bash\necho "launchctl $*" >> ${shellWord(w.log)}\n[ "$1" = unload ] && exit 5\nexit 0\n`, { mode: 0o755 });
    const agents = join(w.home, 'Library', 'LaunchAgents'); mkdirSync(agents, { recursive: true });
    const plist = join(agents, 'com.hatchabot.control-plane.plist');
    writeFileSync(plist, servicePlist(w, w.repo));
    writeFileSync(join(agents, 'com.hatchabot.backup.plist'), servicePlist(w, w.repo, 'backup'));
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stdout).toContain('could NOT stop com.hatchabot.control-plane');
    expect(existsSync(plist)).toBe(true);
    expect(existsSync(join(w.repo, 'data', 'hatchabot.sqlite'))).toBe(true);
    expect(existsSync(join(w.repo, '.env'))).toBe(true);
  });
});

describe('scripts/uninstall.sh and agents on a runner (audit #037)', () => {
  /** This machine's agent, and one on a runner: a host with its own Docker endpoint. */
  function runnerWorld() {
    const w = world();
    rmSync(join(w.repo, 'data', 'hatchabot.sqlite'));
    const db = new Database(join(w.repo, 'data', 'hatchabot.sqlite'));
    db.exec('CREATE TABLE hosts (id TEXT, kind TEXT, name TEXT, settings TEXT); CREATE TABLE agents (id TEXT, name TEXT, host_id TEXT, runtime_ref TEXT, image TEXT)');
    db.prepare('INSERT INTO hosts VALUES (?, ?, ?, ?)').run('h-local', 'local', 'This machine', '{}');
    db.prepare('INSERT INTO hosts VALUES (?, ?, ?, ?)').run('h-runner', 'cloud', 'Garage box', JSON.stringify({ dockerHost: 'ssh://garage-box.example.test' }));
    db.prepare('INSERT INTO agents VALUES (?, ?, ?, ?, NULL)').run('11111111-aaaa', 'Meal Planner', 'h-local', 'docker://hatchabot-meal-planner-11111111');
    db.prepare('INSERT INTO agents VALUES (?, ?, ?, ?, NULL)').run('22222222-bbbb', 'Garden Notes', 'h-runner', 'docker://hatchabot-garden-notes-22222222');
    db.close();
    symlinkSync(dirname(dirname(createRequire(import.meta.url).resolve('better-sqlite3/package.json'))), join(w.repo, 'node_modules'));
    return w;
  }

  it('--purge refuses, naming the agent on the runner, and changes nothing', () => {
    const w = runnerWorld();
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(2);
    expect(r.stdout).toContain('These agents run on another machine (a runner)');
    expect(r.stdout).toContain('Garden Notes (on Garage box: ssh://garage-box.example.test)');
    expect(r.stdout).not.toContain('Meal Planner (on');
    expect(r.stdout).toContain('--forget-runners');
    expect(existsSync(join(w.repo, 'data', 'hatchabot.sqlite'))).toBe(true);
    expect(existsSync(join(w.repo, '.env'))).toBe(true);
    expect(existsSync(w.log)).toBe(false); // nothing was stopped or removed
  });

  it('--purge --forget-runners goes on, and says the runner\'s agent still runs there', () => {
    const w = runnerWorld();
    // This machine's agent is on this Docker (a purge that finds none of them refuses: HB-1728 review).
    dockerShim(w, VOLS);
    const r = run(w, ['--purge', '--forget-runners', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(existsSync(join(w.repo, 'data', 'hatchabot.sqlite'))).toBe(false);
    expect(r.stdout).not.toContain('Its agents, volumes and database are gone.');
    expect(r.stdout).toMatch(/still run on their runners[\s\S]*Garden Notes \(on Garage box/);
  });

  it('without --purge: uninstalls, and says the runner\'s agent was not stopped', () => {
    const w = runnerWorld();
    const r = run(w, ['--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('runners:   1 agents on other machines');
    expect(r.stdout).toMatch(/NOT STOPPED[\s\S]*Garden Notes \(on Garage box/);
    expect(existsSync(join(w.repo, 'data', 'hatchabot.sqlite'))).toBe(true);
  });

  it('a database from before runners (no hosts table) purges as before', () => {
    const w = purgeWorld();
    const r = run(w, ['--purge', '--yes']);
    expect(r.stdout).not.toContain('another machine');
    expect(existsSync(join(w.repo, 'data', 'hatchabot.sqlite'))).toBe(false);
  });
});

/** A docker that logs every call and answers from `body` (a bash `case "$*"` body). */
function dockerShim(w: ReturnType<typeof world>, body: string) {
  writeFileSync(join(w.bin, 'docker'), `#!/usr/bin/env bash
echo "docker $*" >> ${shellWord(w.log)}
case "$*" in
${body}
esac
exit 0
`, { mode: 0o755 });
}
/** Each agent's volume exists. */
const VOLS = '"volume ls"*) for a in "$@"; do case "$a" in name=*) n="${a#name=^}"; echo "${n%$}" ;; esac; done ;;';

describe('scripts/uninstall.sh acts on its own install (review, 2026-10-09)', () => {
  /** The service's install somewhere else, as the unit names it: its own data and .env. */
  function withProduction(w: ReturnType<typeof world>) {
    const prod = join(dirname(w.repo), 'prod'); mkdirSync(join(prod, 'data'), { recursive: true });
    writeFileSync(join(prod, '.env'), 'HATCHABOT_SECRET_KEY=y\n');
    writeFileSync(join(prod, 'data', 'hatchabot.sqlite'), 'production');
    mkdirSync(join(w.home, '.config', 'systemd', 'user'), { recursive: true });
    writeFileSync(join(w.home, '.config', 'systemd', 'user', 'hatchabot.service'), `[Service]\nWorkingDirectory=${prod}\n`);
    return prod;
  }

  it('a service whose folder has a % in its name (the unit doubles it) is still found, and still refused from a clone (audit, 2026-10-29)', () => {
    const w = purgeWorld();
    const prod = join(dirname(w.repo), 'prod-%q'); mkdirSync(join(prod, 'data'), { recursive: true });
    writeFileSync(join(prod, 'data', 'hatchabot.sqlite'), 'production');
    mkdirSync(join(w.home, '.config', 'systemd', 'user'), { recursive: true });
    writeFileSync(join(w.home, '.config', 'systemd', 'user', 'hatchabot.service'), `[Service]\nWorkingDirectory=${prod.replace(/%/g, '%%')}\n`);
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(2);
    expect(r.stdout).toContain(`The service runs from ${prod}, but this script is in ${w.repo}.`);
    expect(existsSync(join(prod, 'data', 'hatchabot.sqlite'))).toBe(true);
  });

  it('run from a clone the service does not run, it refuses and names both — production is untouched', () => {
    const w = purgeWorld();
    const prod = withProduction(w);
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(2);
    expect(r.stdout).toContain(`The service runs from ${prod}, but this script is in ${w.repo}.`);
    expect(r.stdout).toContain('--installed');
    expect(existsSync(join(prod, 'data', 'hatchabot.sqlite'))).toBe(true);
    expect(existsSync(join(prod, '.env'))).toBe(true);
    expect(existsSync(join(w.repo, 'data', 'hatchabot.sqlite'))).toBe(true);
    expect(existsSync(w.log)).toBe(false); // no service, container or volume was touched
  });

  it('--installed acts on the service\'s install, and only on it', () => {
    const w = world();
    const prod = withProduction(w);
    rmSync(join(prod, 'data', 'hatchabot.sqlite')); // no database: nothing to read, nothing to scope docker by
    const r = run(w, ['--purge', '--installed', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain(`acting on the install the service runs from, ${prod}`);
    expect(existsSync(join(prod, '.env'))).toBe(true);
    expect(existsSync(join(prod, 'data'))).toBe(false);
    expect(existsSync(join(w.repo, '.env'))).toBe(true); // the clone it ran from keeps its own
  });

  it('--installed --backups: a relative HATCHABOT_BACKUP_DIR is the service install\'s folder, not the clone\'s it ran from (audit #028)', () => {
    const w = world();
    const prod = withProduction(w);
    rmSync(join(prod, 'data', 'hatchabot.sqlite'));
    writeFileSync(join(prod, '.env'), 'HATCHABOT_SECRET_KEY=y\nHATCHABOT_BACKUP_DIR=backups\n');
    for (const dir of [prod, w.repo]) {
      const set = join(dir, 'backups', '2026-10-01'); mkdirSync(set, { recursive: true });
      writeFileSync(join(set, 'backup-status.json'), '{"state":"complete"}');
    }
    const r = run(w, ['--purge', '--installed', '--backups', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain(`removed 1 backup sets from ${join(prod, 'backups')}`);
    expect(existsSync(join(prod, 'backups', '2026-10-01'))).toBe(false);
    expect(existsSync(join(w.repo, 'backups', '2026-10-01', 'backup-status.json'))).toBe(true);
  });
});

describe('scripts/uninstall.sh on a pre-rename install (audit #026)', () => {
  /** This install's agent has a container; its volume exists (VOLS). */
  const leakyContainer = `${VOLS}
  "ps -aq --filter name=^/hatchabot-leaky-11111111$") echo c0ffee000011 ;;`;

  it('an AGENTCLAW_DB in .env is the database: its agents are removed, and the database with them', () => {
    const w = purgeWorld();
    dockerShim(w, leakyContainer);
    const legacy = join(dirname(w.repo), 'legacy-state', 'agentclaw.sqlite'); mkdirSync(dirname(legacy));
    renameSync(join(w.repo, 'data', 'hatchabot.sqlite'), legacy);
    writeFileSync(join(w.repo, '.env'), `AGENTCLAW_SECRET_KEY=x\nAGENTCLAW_DB=${legacy}\n`);
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    const calls = readFileSync(w.log, 'utf8');
    expect(calls).toContain('docker rm -f c0ffee000011');
    expect(calls).toContain('docker volume rm hatchabot-leaky-11111111-vol');
    expect(existsSync(legacy)).toBe(false);
  });

  it('with no setting, data/agentclaw.sqlite is the database when data/hatchabot.sqlite is not there', () => {
    const w = purgeWorld();
    dockerShim(w, leakyContainer);
    renameSync(join(w.repo, 'data', 'hatchabot.sqlite'), join(w.repo, 'data', 'agentclaw.sqlite'));
    const r = run(w, ['--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(readFileSync(w.log, 'utf8')).toContain('docker stop c0ffee000011');
    expect(r.stdout).toContain(`the database at ${join(w.repo, 'data', 'agentclaw.sqlite')}`);
  });
});

describe('scripts/uninstall.sh and the backups (review, 2026-10-09)', () => {
  it('--backups removes only Hatchabot\'s dated sets; a shared folder and what else is in it stay', () => {
    const w = purgeWorld();
    dockerShim(w, VOLS);
    const backups = join(dirname(w.repo), 'nas');
    for (const [d, f] of [['2026-10-01', 'backup-status.json'], ['2026-10-02', 'hatchabot.sqlite']]) { mkdirSync(join(backups, d!), { recursive: true }); writeFileSync(join(backups, d!, f!), 'x'); }
    mkdirSync(join(backups, '2026-10-03')); writeFileSync(join(backups, '2026-10-03', 'photo.jpg'), 'not ours'); // dated, but not a set
    mkdirSync(join(backups, 'other-machine')); writeFileSync(join(backups, 'other-machine', 'db.sqlite'), 'not ours');
    writeFileSync(join(w.repo, '.env'), `HATCHABOT_SECRET_KEY=x\nHATCHABOT_BACKUP_DIR=${backups}\n`);
    const r = run(w, ['--purge', '--backups', '--yes']);
    expect(r.stdout, r.stderr).toContain('removed 2 backup sets');
    expect(existsSync(join(backups, '2026-10-01'))).toBe(false);
    expect(existsSync(join(backups, '2026-10-02'))).toBe(false);
    expect(existsSync(join(backups, '2026-10-03', 'photo.jpg'))).toBe(true);
    expect(existsSync(join(backups, 'other-machine', 'db.sqlite'))).toBe(true);
  });

  describe('restore drills, and what counts as a set (HB-0440)', () => {
    const mark = (key: string) => createHash('sha256').update(`hatchabot-backup-owner\0${key}`).digest('hex').slice(0, 16);
    const MINE = mark('x'), THEIRS = 'feedfacefeedface', REC = '2026-10-02T03-00-00Z.json';
    /** A record as restore-drill.sh writes it: one line, its set, and (from v2.173.0) who ran it. */
    const record = (fields: { set?: string; owner?: string }) => `${JSON.stringify({ version: 1, set: fields.set ?? '2026-10-01', setState: 'complete', startedAt: '2026-10-02T03:00:00Z', finishedAt: '2026-10-02T03:10:00Z', durationSec: 600, trigger: 'scheduled', result: 'passed', reason: '', database: 'ok', key: 'ok', ...(fields.owner ? { owner: fields.owner } : {}), volumes: [{ volume: 'hatchabot-recipe-box', readable: true, layout: true, restored: true, note: '', result: 'passed' }], isolation: { network: 'none', memory: '1g', cpus: '1' } })}\n`;
    const backupsWith = (w: ReturnType<typeof purgeWorld>, marks: string[], rec: string | null = record({ owner: MINE }), key = 'HATCHABOT_SECRET_KEY=x\n') => {
      const backups = join(dirname(w.repo), 'nas');
      marks.forEach((m, i) => {
        const d = join(backups, `2026-10-0${i + 1}`); mkdirSync(d, { recursive: true });
        writeFileSync(join(d, 'backup-status.json'), '{}');
        if (m) writeFileSync(join(d, '.backup-owner'), `${m}\n`);
      });
      mkdirSync(join(backups, 'drills', '.lock'), { recursive: true });
      if (rec) writeFileSync(join(backups, 'drills', REC), rec);
      writeFileSync(join(w.repo, '.env'), `${key}HATCHABOT_BACKUP_DIR=${backups}\n`);
      return backups;
    };
    const purge = (w: ReturnType<typeof purgeWorld>) => run(w, ['--purge', '--backups', '--yes']);
    it('--backups takes this install\'s drill records, and the folder goes with them', () => {
      const w = purgeWorld();
      dockerShim(w, VOLS);
      const backups = backupsWith(w, ['']);
      const r = purge(w);
      expect(r.stdout, r.stderr).toContain('removed 1 backup sets');
      expect(r.stdout).toContain(`removed the restore drill records in ${backups}`);
      expect(r.stdout).toContain(`removed ${backups} (empty now)`);
      expect(r.stdout).not.toContain('holds more than');
      expect(existsSync(backups)).toBe(false);
    });
    it('a record from before the mark is this install\'s when the set it names says so, by its mark or its key', () => {
      const w = purgeWorld();
      dockerShim(w, VOLS);
      const backups = backupsWith(w, [MINE], record({}));
      const r = purge(w);
      expect(r.stdout, r.stderr).toContain(`removed the restore drill records in ${backups}`);
      expect(existsSync(backups)).toBe(false);
      const w2 = purgeWorld();
      dockerShim(w2, VOLS);
      const b2 = backupsWith(w2, [''], record({}));
      writeFileSync(join(b2, '2026-10-01', 'secret-key.env'), 'HATCHABOT_SECRET_KEY=x\n');
      expect(purge(w2).status).toBe(0);
      expect(existsSync(b2)).toBe(false);
    });
    it('in a folder another install also uses, its record stays and this one\'s goes', () => {
      const w = purgeWorld();
      dockerShim(w, VOLS);
      const backups = backupsWith(w, ['', THEIRS], record({ owner: THEIRS, set: '2026-10-02' }));
      writeFileSync(join(backups, 'drills', '2026-10-03T03-00-00Z.json'), record({ owner: MINE }));
      const r = purge(w);
      expect(r.stdout, r.stderr).toContain('kept 1 sets another Hatchabot install made there');
      expect(existsSync(join(backups, 'drills', REC))).toBe(true);
      expect(existsSync(join(backups, 'drills', '2026-10-03T03-00-00Z.json'))).toBe(false);
      expect(r.stdout).toContain(`kept what is left in ${backups}/drills`);
      expect(r.stdout).toContain(`kept ${backups} itself: it still holds 2026-10-02 drills`);
    });
    // A purge each: four in one test took 29.8 s of its 30 at load 84 (HB-1631 review).
    it.each([
      ['another install\'s set', record({ set: '2026-10-01' }), [THEIRS]],
      ['a set that is gone', record({ set: '2026-09-01' }), ['']],
      ['a set by a name that is no set\'s', record({ set: '../../x' }), ['']],
      ['a set no install has marked', record({ set: '2026-10-01' }), ['']],
    ] as const)('a record that names %s cannot be told: it stays, and that is said', (_what, rec, marks) => {
      const w = purgeWorld();
      dockerShim(w, VOLS);
      const backups = backupsWith(w, [...marks], rec);
      const r = purge(w);
      expect(r.status, r.stderr).toBe(0);
      expect(readFileSync(join(backups, 'drills', REC), 'utf8')).toBe(rec);
      expect(r.stdout).toContain(`kept what is left in ${backups}/drills: this install cannot tell it is its own`);
      expect(r.stdout).not.toContain('removed the restore drill records');
    });
    it('a drills folder that is not this script\'s to judge stays whole, whatever is in it', () => {
      const w = purgeWorld();
      dockerShim(w, VOLS);
      const backups = backupsWith(w, [''], null);
      writeFileSync(join(backups, 'drills', 'fire-drill-2026.pdf'), 'someone else\'s');
      writeFileSync(join(backups, 'drills', 'notes.json'), record({ owner: MINE })); // not a record's name
      writeFileSync(join(backups, 'drills', '2026-10-05T03-00-00Z.json'), `{"owner":"${MINE}"}\n`); // a record's name, not one
      mkdirSync(join(backups, 'drills', 'photos'));
      const r = purge(w);
      expect(r.stdout, r.stderr).toContain(`kept what is left in ${backups}/drills`);
      for (const f of ['fire-drill-2026.pdf', 'notes.json', '2026-10-05T03-00-00Z.json', 'photos']) expect(existsSync(join(backups, 'drills', f)), f).toBe(true);
    });
    it('with no key to tell by, nothing there is taken for this install\'s', () => {
      const w = purgeWorld();
      dockerShim(w, VOLS);
      const backups = backupsWith(w, [''], record({ owner: MINE }), '');
      const r = purge(w);
      expect(r.stdout + r.stderr).toContain(`kept what is left in ${backups}/drills`);
      expect(existsSync(join(backups, 'drills', REC))).toBe(true);
    });
    it('a folder that is a link to somewhere else is not followed', () => {
      const w = purgeWorld();
      dockerShim(w, VOLS);
      const backups = backupsWith(w, ['']);
      const elsewhere = join(dirname(w.repo), 'elsewhere');
      renameSync(join(backups, 'drills'), elsewhere);
      symlinkSync(elsewhere, join(backups, 'drills'));
      const r = purge(w);
      expect(r.stdout, r.stderr).toContain(`kept ${backups}/drills: it is a link`);
      expect(existsSync(join(elsewhere, REC))).toBe(true);
    });
    it('the lock of a drill that is still running stays; a dead one goes with the records', () => {
      const w = purgeWorld();
      dockerShim(w, VOLS);
      const backups = backupsWith(w, ['']);
      writeFileSync(join(backups, 'drills', '.lock', 'pid'), String(process.pid));
      const r = purge(w);
      expect(r.stdout, r.stderr).toContain(`kept what is left in ${backups}/drills`);
      expect(existsSync(join(backups, 'drills', '.lock', 'pid'))).toBe(true);
      expect(existsSync(join(backups, 'drills', REC))).toBe(false);
      const w2 = purgeWorld();
      dockerShim(w2, VOLS);
      const b2 = backupsWith(w2, ['']);
      writeFileSync(join(b2, 'drills', '.lock', 'pid'), '4194999');
      expect(purge(w2).status).toBe(0);
      expect(existsSync(b2)).toBe(false);
    });
    it('what else is left in the folder is named, not blamed on Hatchabot\'s sets', () => {
      const w = purgeWorld();
      dockerShim(w, VOLS);
      const backups = backupsWith(w, ['']);
      mkdirSync(join(backups, 'other-machine'));
      const r = run(w, ['--purge', '--backups', '--yes']);
      expect(r.stdout, r.stderr).toContain(`kept ${backups} itself: it still holds other-machine`);
      expect(existsSync(join(backups, 'drills'))).toBe(false);
    });
    it('the plan and the note on what is kept count dated sets only', () => {
      for (const args of [['--purge', '--backups', '--yes'], ['--yes']]) {
        const w = purgeWorld();
        dockerShim(w, VOLS);
        const backups = backupsWith(w, ['', '']);
        mkdirSync(join(backups, 'restore-safety-feedface'));
        mkdirSync(join(backups, '2026-10-05')); writeFileSync(join(backups, '2026-10-05', 'photo.jpg'), 'not ours'); // dated, but not a set
        const r = run(w, args);
        expect(r.stdout, r.stderr).toContain(`backups:   ${backups} (2 sets)`);
        if (args.length === 1) expect(r.stdout).toContain(`2 backup sets in ${backups}`);
      }
    });
    it('without --backups a purge leaves the drill records with the sets', () => {
      const w = purgeWorld();
      dockerShim(w, VOLS);
      const backups = backupsWith(w, ['']);
      expect(run(w, ['--purge', '--yes']).status).toBe(0);
      expect(existsSync(join(backups, 'drills', '2026-10-02T03-00-00Z.json'))).toBe(true);
    });
  });

  it('--backups leaves the sets another install made in a shared folder (HB-0280)', () => {
    const w = purgeWorld();
    dockerShim(w, VOLS);
    const backups = join(dirname(w.repo), 'shared');
    const set = (d: string, files: Record<string, string>) => { mkdirSync(join(backups, d), { recursive: true }); for (const [f, t] of Object.entries(files)) writeFileSync(join(backups, d, f), t); };
    set('2026-10-01', { 'backup-status.json': '{}', '.backup-owner': 'feedfacefeedface\n' }); // the other install's
    set('2026-10-02', { 'backup-status.json': '{}', 'secret-key.env': 'HATCHABOT_SECRET_KEY=another-made-up-key\n' }); // the other's, from before owner files
    set('2026-10-03', { 'backup-status.json': '{}', 'secret-key.env': 'HATCHABOT_SECRET_KEY=x\n' }); // this install's, from before owner files
    set('2026-10-04', { 'hatchabot.sqlite': 'x' }); // no owner, no key: as before, removed
    writeFileSync(join(w.repo, '.env'), `HATCHABOT_SECRET_KEY=x\nHATCHABOT_BACKUP_DIR=${backups}\n`);
    const r = run(w, ['--purge', '--backups', '--yes']);
    expect(r.stdout, r.stderr).toContain('removed 2 backup sets');
    expect(r.stdout).toContain('kept 2 sets another Hatchabot install made there');
    expect(existsSync(join(backups, '2026-10-01'))).toBe(true);
    expect(existsSync(join(backups, '2026-10-02'))).toBe(true);
    expect(existsSync(join(backups, '2026-10-03'))).toBe(false);
    expect(existsSync(join(backups, '2026-10-04'))).toBe(false);
  });

  it('--backups with no key here keeps every set that says which install made it, and still takes one that says nothing (HB-1066)', () => {
    for (const env of ['', 'HATCHABOT_SECRET_KEY=\n']) {
      const w = purgeWorld();
      dockerShim(w, VOLS);
      const backups = join(dirname(w.repo), 'shared');
      const set = (d: string, files: Record<string, string>) => { mkdirSync(join(backups, d), { recursive: true }); for (const [f, t] of Object.entries(files)) writeFileSync(join(backups, d, f), t); };
      set('2026-10-01', { 'backup-status.json': '{}', '.backup-owner': 'feedfacefeedface\n' }); // another install's mark
      set('2026-10-02', { 'backup-status.json': '{}', 'secret-key.env': 'HATCHABOT_SECRET_KEY=another-made-up-key\n' }); // another's, from before marks
      set('2026-10-03', { 'hatchabot.sqlite': 'x' }); // says nothing: as before, removed
      writeFileSync(join(w.repo, '.env'), `${env}HATCHABOT_BACKUP_DIR=${backups}\n`);
      const r = run(w, ['--purge', '--backups', '--yes']);
      expect(r.stdout, env + r.stdout + r.stderr).toContain('removed 1 backup sets');
      expect(r.stdout).toMatch(/kept 2 sets that say which install made them: with no HATCHABOT_SECRET_KEY in .*\.env, this one cannot tell whether that is itself/);
      expect(r.stdout).not.toContain('another Hatchabot install made there');
      expect(existsSync(join(backups, '2026-10-01', '.backup-owner')), env).toBe(true);
      expect(existsSync(join(backups, '2026-10-02', 'secret-key.env')), env).toBe(true);
      expect(existsSync(join(backups, '2026-10-03')), env).toBe(false);
      expect(existsSync(backups)).toBe(true);
    }
  });

  it('--backups never takes a key from the shell that runs it: with none in .env, another install\'s exported there marks nothing as this one\'s (HB-1066 review)', () => {
    const other = 'fixture-other-install-key';
    const theirs = createHash('sha256').update(`hatchabot-backup-owner\0${other}`).digest('hex').slice(0, 16);
    for (const [name, mac] of [['HATCHABOT_SECRET_KEY', false], ['AGENTCLAW_SECRET_KEY', false], ['HATCHABOT_SECRET_KEY', true]] as const) {
      const w = purgeWorld();
      dockerShim(w, VOLS);
      if (mac) writeFileSync(join(w.bin, 'uname'), '#!/usr/bin/env bash\necho Darwin\n', { mode: 0o755 });
      const backups = join(dirname(w.repo), 'shared');
      const set = (d: string, files: Record<string, string>) => { mkdirSync(join(backups, d), { recursive: true }); for (const [f, t] of Object.entries(files)) writeFileSync(join(backups, d, f), t); };
      set('2026-10-01', { 'backup-status.json': '{}', '.backup-owner': `${theirs}\n` }); // the other install's mark
      set('2026-10-02', { 'backup-status.json': '{}', 'secret-key.env': `HATCHABOT_SECRET_KEY=${other}\n` }); // the other's, from before marks
      mkdirSync(join(backups, `restore-safety-${theirs}`));
      writeFileSync(join(w.repo, '.env'), `HATCHABOT_BACKUP_DIR=${backups}\n`);
      const r = run(w, ['--purge', '--backups', '--yes'], { [name]: other });
      const label = `${name}${mac ? ' (Mac)' : ''}`;
      expect(r.status, label + r.stdout + r.stderr).toBe(0);
      expect(r.stdout, label).toContain('removed 0 backup sets');
      expect(r.stdout, label).toMatch(/kept 2 sets that say which install made them: with no HATCHABOT_SECRET_KEY in .*\.env/);
      expect(existsSync(join(backups, '2026-10-01', '.backup-owner')), label).toBe(true);
      expect(existsSync(join(backups, '2026-10-02', 'secret-key.env')), label).toBe(true);
      expect(existsSync(join(backups, `restore-safety-${theirs}`)), label).toBe(true);
    }
  });

  // A purge each: the three in one test took 24.7 s of its 30 at load 84 (HB-1631 review).
  it.each([['HATCHABOT_', false], ['AGENTCLAW_', false], ['HATCHABOT_', true]] as const)('--purge --backups goes by .env and its defaults alone: another install\'s database, backups and network exported in the shell are left alone (HB-1066 review): %s, on a Mac %s', (p, mac) => {
    const w = purgeWorld();
    dockerShim(w, VOLS);
    if (mac) writeFileSync(join(w.bin, 'uname'), '#!/usr/bin/env bash\necho Darwin\n', { mode: 0o755 });
    // Another install beside this one: its registry names an agent of its own, and its backups are sets that say nothing.
    const other = join(dirname(w.repo), 'other-install');
    mkdirSync(join(other, 'data'), { recursive: true });
    const otherDb = join(other, 'data', 'hatchabot.sqlite');
    const db = new Database(otherDb);
    db.exec('CREATE TABLE agents (id TEXT, runtime_ref TEXT, image TEXT)');
    db.prepare('INSERT INTO agents VALUES (?, ?, NULL)').run('33333333-cccc', 'docker://hatchabot-garden-33333333');
    db.close();
    const otherBackups = join(other, 'backups');
    for (const d of ['2026-10-01', '2026-10-02']) { mkdirSync(join(otherBackups, d), { recursive: true }); writeFileSync(join(otherBackups, d, 'backup-status.json'), '{}'); }
    // This install's own backups, in the default folder: .env names none.
    const mine = join(w.home, 'hatchabot-backups', '2026-10-05'); mkdirSync(mine, { recursive: true }); writeFileSync(join(mine, 'backup-status.json'), '{}');
    writeFileSync(join(w.repo, '.env'), 'HATCHABOT_SECRET_KEY=x\n');
    const label = `${p}${mac ? ' (Mac)' : ''}`;
    const r = run(w, ['--purge', '--backups', '--yes'], { [`${p}DB`]: otherDb, [`${p}BACKUP_DIR`]: otherBackups, [`${p}AGENT_NETWORK`]: 'fixture-other-net' });
    expect(existsSync(otherDb), label).toBe(true);
    for (const d of ['2026-10-01', '2026-10-02']) expect(existsSync(join(otherBackups, d, 'backup-status.json')), `${label} ${d}`).toBe(true);
    const calls = readFileSync(w.log, 'utf8');
    expect(calls, label).not.toMatch(/garden-33333333|fixture-other-net/);
    // What is this install's went: its database, its agent's volume, its backup set and network.
    expect(existsSync(join(w.repo, 'data', 'hatchabot.sqlite')), label).toBe(false);
    expect(calls, label).toContain('docker volume rm hatchabot-leaky-11111111-vol');
    expect(calls, label).toContain('docker network rm hatchabot-agents');
    expect(existsSync(mine), label).toBe(false);
    expect(r.stdout, label).toContain(`Note: not using ${p}AGENT_NETWORK ${p}BACKUP_DIR ${p}DB from this shell — ${w.repo}/.env and its defaults decide, as they do for the service.`);
    expect(r.status, label + r.stdout + r.stderr).toBe(0);
  });

  it('--purge of an install started with its database named only in the shell: refused while .env finds none, so its key is not deleted from under it (HB-1236)', () => {
    for (const p of ['HATCHABOT_', 'AGENTCLAW_']) {
      const w = purgeWorld();
      dockerShim(w, VOLS);
      const elsewhere = join(dirname(w.repo), 'by-hand'); mkdirSync(elsewhere);
      const db = join(elsewhere, 'hb.sqlite');
      renameSync(join(w.repo, 'data', 'hatchabot.sqlite'), db);
      writeFileSync(join(w.repo, '.env'), 'HATCHABOT_SECRET_KEY=x\n');
      const r = run(w, ['--purge', '--yes'], { [`${p}DB`]: db });
      expect(r.status, p + r.stdout + r.stderr).toBe(2);
      expect(r.stdout).toContain(`This shell sets ${p}DB=${db}, a database that is there, but ${w.repo}/.env names none`);
      expect(r.stdout).toContain(`add the line HATCHABOT_DB="${db}" to ${w.repo}/.env`);
      expect(existsSync(join(w.repo, '.env')), p).toBe(true);
      expect(existsSync(db), p).toBe(true);
      expect(existsSync(w.log) ? readFileSync(w.log, 'utf8') : '', p).not.toMatch(/docker (rm|volume rm|rmi|stop)|systemctl/); // nothing stopped or removed
      // No .env at all: its key was the shell's too, and that is said, not a file's.
      renameSync(join(w.repo, '.env'), join(dirname(w.repo), 'env.kept'));
      const bare = run(w, ['--purge', '--yes'], { [`${p}DB`]: db });
      expect(bare.status, p + bare.stdout + bare.stderr).toBe(2);
      expect(bare.stdout).toContain(`but there is no ${w.repo}/.env and no database at`);
      expect(bare.stdout).toContain(`put the line HATCHABOT_DB="${db}" in ${w.repo}/.env, with the key it was started with (HATCHABOT_SECRET_KEY)`);
      expect(bare.stdout).not.toContain('holds its key');
      // What a purge would do then, truly: no agent removed (it reads no database), not "remove its agents" (review of HB-1236).
      expect(bare.stdout).toContain('--purge would not read it: it would remove the service but none of its agents. Their containers and volumes would stay');
      expect(bare.stdout).not.toContain('would remove its agents');
      // And what it would remove all the same: the data folder at its default path, the command's sign-in, the channel pin (HB-1383).
      expect(bare.stdout).toContain(`  It would still remove ${w.repo}/data (unless a database is in it), ~/.config/hatchabot/env (the hatchabot command's sign-in), the channel pin.`);
      expect(existsSync(db), p).toBe(true);
      // The shell's database in that folder keeps it (other_databases): the folder is not said to go (review of HB-1383).
      const inData = join(w.repo, 'data', 'by-hand.sqlite');
      renameSync(db, inData);
      const kept = run(w, ['--purge', '--yes'], { [`${p}DB`]: inData });
      expect(kept.status, p + kept.stdout + kept.stderr).toBe(2);
      expect(kept.stdout).toContain("  It would still remove ~/.config/hatchabot/env (the hatchabot command's sign-in), the channel pin.");
      renameSync(inData, db);
      renameSync(join(dirname(w.repo), 'env.kept'), join(w.repo, '.env'));
      // A shell naming no database that is there: the purge goes on as before.
      const gone = run(w, ['--purge', '--yes'], { [`${p}DB`]: join(elsewhere, 'not-there.sqlite') });
      expect(gone.status, p + gone.stdout + gone.stderr).toBe(0);
      expect(existsSync(join(w.repo, '.env')), p).toBe(true);
    }
  });

  it('a purge with no database finds no agent and removes none, and says so, never that they are gone; their containers keep the network and images (review of HB-1236)', () => {
    const w = purgeWorld();
    rmSync(join(w.repo, 'data', 'hatchabot.sqlite'));
    // The agents' containers still here (made by Hatchabot: its label), their volumes too.
    dockerShim(w, `${VOLS}
  "ps -aq --filter label=hatchabot.gen") echo beef00000003 ;;
  "image inspect --format {{.Id}} hatchabot-runtime:latest") echo sha256:dddd ;;`);
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain(`There was no database at ${w.repo}/data/hatchabot.sqlite, so none of this install's agents were found, and none were removed.`);
    expect(r.stdout).not.toContain('Its agents, volumes and database are gone');
    // Nor did it say first that their volumes and the database would be deleted (HB-1383).
    // Nor that the images and the network go, which their containers keep (review of HB-1383).
    expect(r.stdout).toContain(`  MODE: --purge — there is no database at ${w.repo}/data/hatchabot.sqlite, so no agent of this install's is known, and\n        none of their volumes will be removed.\n        The runtime images and the docker network are KEPT: 1 container of another Hatchabot install on this machine may use them (with no database, this install's own agents count as another's).`);
    expect(r.stdout).not.toContain('will be DELETED');
    expect(r.stdout).not.toContain('agent volumes, the database');
    const calls = readFileSync(w.log, 'utf8');
    expect(calls).not.toMatch(/docker (rm|volume rm|rmi) /);
    expect(calls).not.toMatch(/docker network rm hatchabot-agents/);
    expect(r.stdout).toContain('kept the hatchabot-agents network');
    // No database and no container here: the images and the network do go, and it says so.
    const bare = purgeWorld();
    rmSync(join(bare.repo, 'data', 'hatchabot.sqlite'));
    dockerShim(bare, `${VOLS}
  "image inspect --format {{.Id}} hatchabot-runtime:latest") echo sha256:dddd ;;`);
    const gone = run(bare, ['--purge', '--yes']);
    expect(gone.status, gone.stdout + gone.stderr).toBe(0);
    expect(gone.stdout).toContain(`  MODE: --purge — there is no database at ${bare.repo}/data/hatchabot.sqlite, so no agent of this install's is known, and\n        none of their volumes will be removed. The runtime images and the docker network will be DELETED.`);
    expect(readFileSync(bare.log, 'utf8')).toMatch(/docker rmi -f hatchabot-runtime:latest/);
    expect(readFileSync(bare.log, 'utf8')).toMatch(/docker network rm hatchabot-agents/);
    // With a database that names them, the purge's own words, as before.
    const named = purgeWorld();
    dockerShim(named, VOLS);
    const ok = run(named, ['--purge', '--yes']);
    expect(ok.stdout).not.toContain('There was no database');
    expect(ok.stdout).toContain('  MODE: --purge — agent volumes, the database, the runtime images\n        and the docker network will be DELETED. Agents cannot be recovered.');
    // And with another install's container here too: the images and the network are said to stay, as they do.
    const shared = purgeWorld();
    dockerShim(shared, `${VOLS}
  "ps -aq --filter label=hatchabot.gen") echo beef00000009 ;;
  "image inspect --format {{.Id}} hatchabot-runtime:latest") echo sha256:dddd ;;`);
    const both = run(shared, ['--purge', '--yes']);
    expect(both.status, both.stdout + both.stderr).toBe(0);
    expect(both.stdout).toContain('  MODE: --purge — agent volumes and the database will be DELETED. Agents cannot be recovered.\n        The runtime images and the docker network are KEPT: 1 container of another Hatchabot install on this machine may use them.');
    expect(readFileSync(shared.log, 'utf8')).not.toMatch(/docker (rmi|network rm hatchabot-agents)/);
  });

  // A purge each: the four in one test took 25.1 s of its 30 at load 84 (HB-1631 review).
  it.each([
    ['made-up$key-phrase', 'made-up$key-phrase'],     // sourced: $key expanded to nothing
    ['"made-up${HOME}phrase"', 'made-up${HOME}phrase'], // sourced: the temp HOME in it
    ["it's-made-up", "it's-made-up"],                  // sourced: an unclosed quote, and the whole line unread
  ] as const)('--backups reads the key as the backup does, not as shell: a passphrase with a $ or a quote still knows its own sets (HB-0376): %s', (line, key) => {
    const owner = (key: string) => createHash('sha256').update(`hatchabot-backup-owner\0${key}`).digest('hex').slice(0, 16);
    const w = purgeWorld();
    dockerShim(w, VOLS);
    const backups = join(dirname(w.repo), 'shared');
    mkdirSync(join(backups, '2026-10-01'), { recursive: true });
    writeFileSync(join(backups, '2026-10-01', 'backup-status.json'), '{}');
    writeFileSync(join(backups, '2026-10-01', '.backup-owner'), `${owner(key)}\n`); // what backup-volumes.sh wrote
    mkdirSync(join(backups, '2026-10-02'));
    writeFileSync(join(backups, '2026-10-02', 'backup-status.json'), '{}');
    writeFileSync(join(backups, '2026-10-02', '.backup-owner'), 'feedfacefeedface\n'); // the other install's
    writeFileSync(join(w.repo, '.env'), `HATCHABOT_SECRET_KEY=${line}\nHATCHABOT_BACKUP_DIR=${backups}\n`);
    const r = run(w, ['--purge', '--backups', '--yes']);
    expect(r.stdout, line + r.stdout + r.stderr).toContain('removed 1 backup sets');
    expect(existsSync(join(backups, '2026-10-01')), line).toBe(false);
    expect(existsSync(join(backups, '2026-10-02')), line).toBe(true);
  });
  it('--backups reads the key as the backup does, not as shell: .env runs nothing (HB-0376)', () => {
    const w = purgeWorld();
    dockerShim(w, VOLS);
    const ran = join(dirname(w.repo), 'ran');
    writeFileSync(join(w.repo, '.env'), `HATCHABOT_SECRET_KEY=x$(touch ${ran})y\n`);
    expect(run(w, ['--purge', '--yes']).status).toBe(0);
    expect(existsSync(ran)).toBe(false);
  });

  it('--backups reads a key ending in an escaped space as systemd does, the space kept; an escaped backslash before a space loses the space (review of HB-1065)', () => {
    const owner = (key: string) => createHash('sha256').update(`hatchabot-backup-owner\0${key}`).digest('hex').slice(0, 16);
    for (const [line, key, near] of [
      ['made-up-key\\ ', 'made-up-key ', 'made-up-key'],       // systemd keeps the escaped space
      ['made-up-key\\\\ ', 'made-up-key\\', 'made-up-key\\ '], // an escaped backslash, then a space systemd trims
    ] as const) {
      const w = purgeWorld();
      dockerShim(w, VOLS);
      const backups = join(dirname(w.repo), 'shared');
      for (const [d, mark] of [['2026-10-01', owner(key)], ['2026-10-02', owner(near)]] as const) {
        mkdirSync(join(backups, d), { recursive: true });
        writeFileSync(join(backups, d, 'backup-status.json'), '{}');
        writeFileSync(join(backups, d, '.backup-owner'), `${mark}\n`);
      }
      writeFileSync(join(w.repo, '.env'), `HATCHABOT_SECRET_KEY=${line}\nHATCHABOT_BACKUP_DIR=${backups}\n`);
      const r = run(w, ['--purge', '--backups', '--yes']);
      expect(r.stdout, line + r.stdout + r.stderr).toContain('removed 1 backup sets');
      expect(existsSync(join(backups, '2026-10-01')), line).toBe(false); // what the backup marked, with the key the service has
      expect(existsSync(join(backups, '2026-10-02')), line).toBe(true);  // a key one space away is another's
    }
  });

  const owner = (key: string) => createHash('sha256').update(`hatchabot-backup-owner\0${key}`).digest('hex').slice(0, 16);
  /** A backup folder beside the install: a dated set per mark, each named by its .backup-owner. */
  const sets = (w: ReturnType<typeof world>, marks: string[]) => {
    const backups = join(dirname(w.repo), 'shared');
    marks.forEach((mark, i) => {
      const d = join(backups, `2026-10-0${i + 1}`);
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, 'backup-status.json'), '{}');
      writeFileSync(join(d, '.backup-owner'), `${mark}\n`);
    });
    return backups;
  };
  const onMac = (w: ReturnType<typeof world>) => writeFileSync(join(w.bin, 'uname'), '#!/usr/bin/env bash\necho Darwin\n', { mode: 0o755 });

  it('--backups on Linux reads a # in the key as systemd does; a set made by hand with the cut reading is its own too', () => {
    const w = purgeWorld();
    dockerShim(w, VOLS);
    const backups = sets(w, [owner('pass#word'), owner('pass'), 'feedfacefeedface']);
    writeFileSync(join(w.repo, '.env'), `HATCHABOT_SECRET_KEY=pass#word\nHATCHABOT_BACKUP_DIR=${backups}\n`);
    const r = run(w, ['--purge', '--backups', '--yes']);
    expect(r.stdout, r.stdout + r.stderr).toContain('removed 2 backup sets');
    expect(existsSync(join(backups, '2026-10-03'))).toBe(true);
  });

  it('a database in a folder with a # in its name is found on Linux, not left behind with its agents', () => {
    const w = purgeWorld();
    dockerShim(w, VOLS);
    const data = join(dirname(w.repo), 'da#ta'); mkdirSync(data);
    renameSync(join(w.repo, 'data', 'hatchabot.sqlite'), join(data, 'hb.sqlite'));
    writeFileSync(join(w.repo, '.env'), `HATCHABOT_SECRET_KEY=x\nHATCHABOT_DB=${join(data, 'hb.sqlite')}\n`);
    const r = run(w, ['--purge', '--yes']);
    expect(readFileSync(w.log, 'utf8')).toContain('docker volume rm hatchabot-leaky-11111111-vol');
    expect(existsSync(join(data, 'hb.sqlite')), r.stdout + r.stderr).toBe(false);
  });

  it('a database named after a comment that ends in a backslash is the one this machine\'s systemd gives the service (HB-1457)', () => {
    for (const [says, named] of [['systemd 255 (255.4-1ubuntu8.4)', true], ['systemd 252 (252.30-1~deb12u2)', false]] as const) {
      const w = purgeWorld();
      dockerShim(w, VOLS);
      writeFileSync(join(w.bin, 'systemctl'), `#!/usr/bin/env bash\necho "systemctl $*" >> ${shellWord(w.log)}\n[ "$1" != --version ] || echo '${says}'\nexit 0\n`, { mode: 0o755 });
      const data = join(dirname(w.repo), 'elsewhere'); mkdirSync(data);
      copyFileSync(join(w.repo, 'data', 'hatchabot.sqlite'), join(data, 'hb.sqlite'));
      writeFileSync(join(w.repo, '.env'), `HATCHABOT_SECRET_KEY=x\n# it was on E:\\old\\\nHATCHABOT_DB=${join(data, 'hb.sqlite')}\n`);
      const r = run(w, ['--purge', '--yes']);
      const label = `${says}: ${r.stdout}${r.stderr}`;
      expect(readFileSync(w.log, 'utf8'), label).toContain('systemctl --version');
      // The one the service opens goes; the other stays.
      expect(existsSync(join(data, 'hb.sqlite')), label).toBe(!named);
      expect(existsSync(join(w.repo, 'data', 'hatchabot.sqlite')), label).toBe(named);
    }
  });

  it.each(['loop', 'missing parent', 'dangling parent', 'dangling entry', 'missing parent without alternate'])(
    'HB-1913 refuses before stopping or removing anything for a %s', (layout) => {
      const w = purgeWorld();
      writeFileSync(join(w.bin, 'uname'), '#!/bin/sh\necho Linux\n', { mode: 0o755 });
      dockerShim(w, VOLS);
      const alternate = join(w.home, 'house');
      const parent = alternate + '#archive';
      mkdirSync(parent);
      const primary = join(parent, 'one.sqlite');
      renameSync(join(w.repo, 'data/hatchabot.sqlite'), primary);
      const before = readFileSync(primary);
      if (layout !== 'missing parent without alternate') copyFileSync(primary, alternate);
      writeFileSync(join(w.repo, '.env'), `HATCHABOT_SECRET_KEY=x\nHATCHABOT_DB=${primary}\n`);
      const checkFiles = refusalFiles(w, primary);
      const offline = parent + '.offline';
      renameSync(parent, offline);
      if (layout === 'loop') symlinkSync(parent, parent);
      if (layout === 'dangling parent') symlinkSync(parent + '.missing', parent);
      if (layout === 'dangling entry') { mkdirSync(parent); symlinkSync(primary + '.missing', primary); }
      const r = run(w, ['--purge', '--yes']);
      expect(r.status, r.stdout + r.stderr).not.toBe(0);
      expect(r.stdout).toContain(primary);
      expect(r.stdout).toMatch(/restore access/i);
      checkFiles(join(offline, 'one.sqlite'));
      expect(readFileSync(join(offline, 'one.sqlite'))).toEqual(before);
      if (layout !== 'missing parent without alternate') expect(readFileSync(alternate)).toEqual(before);
      if (layout === 'dangling entry') expect(lstatSync(primary).isSymbolicLink()).toBe(true);
      expect(existsSync(w.log) ? readFileSync(w.log, 'utf8') : '').not.toMatch(/systemctl --user (stop|disable)|unload|docker (rm|stop|volume rm|rmi|network rm)|npm unlink/);
    });

  it('a database only Node\'s reading finds (a server started by hand) is still found', () => {
    const w = purgeWorld();
    dockerShim(w, VOLS);
    const data = join(dirname(w.repo), 'elsewhere'); mkdirSync(data);
    renameSync(join(w.repo, 'data', 'hatchabot.sqlite'), join(data, 'hb.sqlite'));
    writeFileSync(join(w.repo, '.env'), `HATCHABOT_SECRET_KEY=x\nHATCHABOT_DB=${join(data, 'hb.sqlite')} # moved here\n`);
    run(w, ['--purge', '--yes']);
    expect(readFileSync(w.log, 'utf8')).toContain('docker volume rm hatchabot-leaky-11111111-vol');
    expect(existsSync(join(data, 'hb.sqlite'))).toBe(false);
  });

  it('on a Mac it reads .env as the launchd job does: its nightly sets are its own (HB-0376)', () => {
    const w = purgeWorld();
    onMac(w);
    dockerShim(w, VOLS);
    const backups = sets(w, [owner('made-up-phrase'), owner('made-up$key-phrase'), 'feedfacefeedface']);
    writeFileSync(join(w.repo, '.env'), `HATCHABOT_SECRET_KEY=made-up$key-phrase\nHATCHABOT_BACKUP_DIR=${backups}\n`);
    const r = run(w, ['--purge', '--backups', '--yes']);
    expect(r.stdout, r.stdout + r.stderr).toContain('removed 2 backup sets');
    expect(existsSync(join(backups, '2026-10-01'))).toBe(false);
    expect(existsSync(join(backups, '2026-10-03'))).toBe(true);
  });

  it('on a Mac a $HOME database and backup folder are the real ones, so a purge finds the agents and refuses with no Docker (audit #026)', () => {
    const w = purgeWorld();
    onMac(w);
    mkdirSync(join(w.home, 'hbdata'));
    renameSync(join(w.repo, 'data', 'hatchabot.sqlite'), join(w.home, 'hbdata', 'hb.sqlite'));
    writeFileSync(join(w.repo, '.env'), 'HATCHABOT_SECRET_KEY=x\nHATCHABOT_DB=$HOME/hbdata/hb.sqlite\nHATCHABOT_BACKUP_DIR=$HOME/hbbackups\n');
    writeFileSync(join(w.bin, 'docker'), '#!/usr/bin/env bash\nexit 1\n', { mode: 0o755 });
    const refused = run(w, ['--purge', '--yes']);
    expect(refused.status, refused.stdout + refused.stderr).toBe(2);
    expect(refused.stdout).toMatch(/Docker is not answering/);
    expect(existsSync(join(w.repo, '.env'))).toBe(true);
    dockerShim(w, VOLS);
    mkdirSync(join(w.home, 'hbbackups', '2026-10-01'), { recursive: true });
    writeFileSync(join(w.home, 'hbbackups', '2026-10-01', 'backup-status.json'), '{}');
    const r = run(w, ['--purge', '--backups', '--yes']);
    expect(readFileSync(w.log, 'utf8')).toContain('docker volume rm hatchabot-leaky-11111111-vol');
    expect(existsSync(join(w.home, 'hbdata', 'hb.sqlite')), r.stdout + r.stderr).toBe(false);
    expect(existsSync(join(w.home, 'hbbackups', '2026-10-01'))).toBe(false);
  });

  it('--purge takes the copy a killed move left, with or without --backups, even when the data folder stays (HB-0388)', () => {
    for (const args of [['--purge', '--yes'], ['--purge', '--backups', '--yes']]) {
      const w = purgeWorld();
      dockerShim(w, VOLS);
      const shared = join(w.home, 'shared');   // not named as Hatchabot's own, so the folder stays
      const copies = join(shared, 'move-copies-' + createHash('sha256').update('hb.sqlite').digest('hex').slice(0, 16));
      mkdirSync(copies, { recursive: true }); writeFileSync(join(copies, 'copy.tgz.part'), 'made-up volume');
      const otherCopies = join(shared, 'move-copies-' + createHash('sha256').update('another.sqlite').digest('hex').slice(0, 16));
      mkdirSync(otherCopies); writeFileSync(join(otherCopies, 'copy.tgz'), 'another install is moving');
      const legacy = join(shared, 'move-copies'); mkdirSync(legacy); writeFileSync(join(legacy, 'copy.tgz'), 'unmarked older copy');
      copyFileSync(join(w.repo, 'data', 'hatchabot.sqlite'), join(shared, 'hb.sqlite'));
      writeFileSync(join(shared, 'other.txt'), 'not hatchabot');
      writeFileSync(join(w.repo, '.env'), `HATCHABOT_SECRET_KEY=x\nHATCHABOT_DB=${join(shared, 'hb.sqlite')}\n`);
      const r = run(w, args);
      expect(existsSync(copies), r.stdout + r.stderr).toBe(false);
      expect(readFileSync(join(otherCopies, 'copy.tgz'), 'utf8')).toBe('another install is moving');
      expect(readFileSync(join(legacy, 'copy.tgz'), 'utf8')).toBe('unmarked older copy');
      expect(existsSync(join(shared, 'other.txt'))).toBe(true);
      expect(r.stdout).toContain('removed the copy a move that was cut off left');
    }
  });

  it('--purge preserves unmarked move copies even inside the usual data folder', () => {
    const w = purgeWorld(); dockerShim(w, VOLS);
    const legacy = join(w.repo, 'data', 'move-copies'); mkdirSync(legacy);
    writeFileSync(join(legacy, 'copy.tgz'), 'unmarked older copy');
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(existsSync(join(w.repo, 'data', 'hatchabot.sqlite'))).toBe(false);
    expect(readFileSync(join(legacy, 'copy.tgz'), 'utf8')).toBe('unmarked older copy');
    expect(r.stdout).toMatch(/move copies cannot be attributed/);
  });

  it('a killed restore\'s copy goes only with --backups, and never another install\'s or an unmarked folder', () => {
    for (const [args, gone] of [[['--purge', '--yes'], false], [['--purge', '--backups', '--yes'], true]] as const) {
      const w = purgeWorld();
      dockerShim(w, VOLS);
      const backups = join(dirname(w.repo), 'shared');
      const mine = join(backups, `restore-safety-${owner('x')}`), theirs = join(backups, 'restore-safety-feedfacefeedface'), old = join(backups, 'restore-safety');
      for (const d of [mine, theirs, old]) { mkdirSync(d, { recursive: true }); writeFileSync(join(d, 'copy.tgz'), 'made-up volume'); }
      writeFileSync(join(w.repo, '.env'), `HATCHABOT_SECRET_KEY=x\nHATCHABOT_BACKUP_DIR=${backups}\n`);
      const r = run(w, [...args]);
      expect(existsSync(mine), r.stdout + r.stderr).toBe(!gone);
      expect(existsSync(join(theirs, 'copy.tgz'))).toBe(true);
      expect(existsSync(join(old, 'copy.tgz'))).toBe(true);
      expect(r.stdout).toContain(`kept ${old}:`);
      expect(r.stdout).toContain(`kept ${theirs}:`);
      expect(r.stdout.includes(`kept ${mine}:`)).toBe(!gone);
    }
  });

  it('--purge --backups leaves no folder behind for a copy that was the only thing left in it', () => {
    const w = purgeWorld();
    dockerShim(w, VOLS);
    const backups = join(dirname(w.repo), 'mine');
    const mine = join(backups, `restore-safety-${owner('x')}`);
    mkdirSync(mine, { recursive: true }); writeFileSync(join(mine, 'copy.tgz'), 'made-up volume');
    writeFileSync(join(w.repo, '.env'), `HATCHABOT_SECRET_KEY=x\nHATCHABOT_BACKUP_DIR=${backups}\n`);
    const r = run(w, ['--purge', '--backups', '--yes']);
    expect(existsSync(backups), r.stdout + r.stderr).toBe(false);
  });

  it('--purge without --backups keeps a backup folder that sits inside the data folder', () => {
    const w = purgeWorld();
    dockerShim(w, VOLS);
    const set = join(w.repo, 'data', 'backups', '2026-10-01');
    mkdirSync(set, { recursive: true }); writeFileSync(join(set, 'backup-status.json'), '{}');
    writeFileSync(join(w.repo, 'data', 'server.log'), 'log');
    writeFileSync(join(w.repo, '.env'), `HATCHABOT_SECRET_KEY=x\nHATCHABOT_BACKUP_DIR=${join(w.repo, 'data', 'backups')}\n`);
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(existsSync(join(set, 'backup-status.json'))).toBe(true);
    expect(existsSync(join(w.repo, 'data', 'hatchabot.sqlite'))).toBe(false);
    expect(existsSync(join(w.repo, 'data', 'server.log'))).toBe(false);
    expect(r.stdout).toContain('except backups/');
  });
});

describe('scripts/uninstall.sh --purge takes a whole data folder only when it is Hatchabot\'s own (audit #025)', () => {
  /** The database moved into `dir` by .env; something of the household's beside it. */
  function movedTo(dir: string) {
    const w = purgeWorld();
    dockerShim(w, VOLS);
    mkdirSync(dir, { recursive: true });
    const db = join(dir, 'registry.sqlite');
    renameSync(join(w.repo, 'data', 'hatchabot.sqlite'), db);
    writeFileSync(join(dir, 'household-ledger.txt'), 'made-up household notes');
    writeFileSync(join(w.repo, '.env'), `HATCHABOT_SECRET_KEY=x\nHATCHABOT_DB=${db}\n`);
    return { w, db, r: run(w, ['--purge', '--yes']) };
  }

  it('a folder whose path only passes through a hatchabot-data* folder loses the database, not what is beside it', () => {
    const root = readerHome('hb-uninstall-shared-'); dirs.push(root);
    const shared = join(root, 'hatchabot-data-experiments', 'shared-files');
    const { db, r } = movedTo(shared);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(existsSync(db)).toBe(false);
    expect(readFileSync(join(shared, 'household-ledger.txt'), 'utf8')).toBe('made-up household notes');
    expect(r.stdout).toContain('the folder is not Hatchabot\'s own, so it stays');
  });

  it('in a folder that is not Hatchabot\'s, what the app keeps beside its database stays and is named, its keys said (HB-1152)', () => {
    const root = readerHome('hb-uninstall-home-'); dirs.push(root);
    const home = join(root, 'household-files');
    mkdirSync(join(home, 'embed'), { recursive: true }); writeFileSync(join(home, 'embed', 'server-key'), 'made-up-embed-key');
    mkdirSync(join(home, 'models')); writeFileSync(join(home, 'models', 'made-up.gguf'), 'made-up model');
    const { db, r } = movedTo(home);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(existsSync(db)).toBe(false);
    expect(readFileSync(join(home, 'embed', 'server-key'), 'utf8')).toBe('made-up-embed-key');
    expect(existsSync(join(home, 'models', 'made-up.gguf'))).toBe(true);
    expect(r.stdout).toContain(`kept embed/ models/ in ${home}: the app keeps them beside its database, and the folder is not Hatchabot's own, so they may be yours too.`);
    expect(r.stdout).toContain('embed/ holds the memory search service\'s keys');
    // A folder with nothing of the app's beside the database: nothing more to say.
    const bare = join(root, 'bare-folder');
    expect(movedTo(bare).r.stdout).not.toContain(`in ${bare}: the app keeps them`);
  });

  it('a folder named hatchabot-data is Hatchabot\'s own, and goes whole', () => {
    const root = readerHome('hb-uninstall-own-'); dirs.push(root);
    const own = join(root, 'hatchabot-data');
    const { r } = movedTo(own);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(existsSync(own)).toBe(false);
  });
});

describe('scripts/uninstall.sh --purge and a data folder another database shares (HB-1052)', () => {
  /** A real SQLite database with a made-up row in it: another install's. */
  const otherDb = (file: string) => {
    mkdirSync(dirname(file), { recursive: true });
    const db = new Database(file);
    db.exec("CREATE TABLE settings (k TEXT, v TEXT); INSERT INTO settings VALUES ('household', 'the other made-up one')");
    db.close();
  };
  const rowOf = (file: string) => {
    expect(existsSync(file), `${file} is gone`).toBe(true);
    const db = new Database(file, { readonly: true });
    try { return db.prepare('SELECT v FROM settings').get(); } finally { db.close(); }
  };
  const folder = (name: string) => { const root = readerHome('hb-uninstall-shared-db-'); dirs.push(root); return join(root, name); };
  const moveCopies = (dbName: string) => `move-copies-${createHash('sha256').update(dbName).digest('hex').slice(0, 16)}`;

  /** This install's database moved into `dir` as `name`, with its -wal and -shm, and what the app keeps beside a database. */
  function sharedWith(dir: string, name = 'one.sqlite') {
    const w = purgeWorld();
    // A client with the context the record names (HB-1728).
    dockerShim(w, `${VOLS}\n"context inspect"*) echo "$5" ;;`);
    mkdirSync(dir, { recursive: true });
    const db = join(dir, name);
    renameSync(join(w.repo, 'data', 'hatchabot.sqlite'), db);
    writeFileSync(`${db}-wal`, 'made-up wal'); writeFileSync(`${db}-shm`, 'made-up shm');
    writeFileSync(`${db}.lock`, ''); // the server's lock (HB-1436): empty
    writeFileSync(`${db}.rolled-back`, '2026-11-01T10:00:00Z\n'); // a rollback's note (HB-0840)
    writeFileSync(`${db}.rolled-back.prev`, '2026-10-30T10:00:00Z\n'); // and the one it stood in for (HB-1455)
    writeFileSync(`${db}.rolled-back.tmp`, '2026-11-0'); // and one cut off as it was written
    writeFileSync(`${db}.uses-this-folder`, `{"database":${JSON.stringify(db)}}\n`); // the mark its start leaves on the folder (HB-1151)
    writeFileSync(`${db}.uses-this-folder.4242.tmp`, '{"database":'); // the mark's, of a start that ended before its rename
    writeFileSync(`${db}.docker-context`, 'default\n'); // the docker context its start pinned (HB-1728)
    writeFileSync(`${db}.docker-context.4242.tmp`, 'defa'); // and one a start cut off as it wrote it
    mkdirSync(join(dir, 'embed')); writeFileSync(join(dir, 'embed', 'server-key'), 'made-up-embed-key');
    mkdirSync(join(dir, 'derived-builds')); writeFileSync(join(dir, 'derived-builds', 'notes.log'), 'made-up build log');
    writeFileSync(join(w.repo, '.env'), `HATCHABOT_SECRET_KEY=x\nHATCHABOT_DB=${db}\n`);
    return { w, db };
  }

  it.each([
    ['shared', 1, false], ['hatchabot-data', 1, false], ['shared', 0, false],
    ['nested-backups', 1, false], ['shared', 1, true],
  ] as const)('HB-1888 keeps the key and recovery files in %s when rm exits %i (unlinked: %s)', (layout, rc, unlink) => {
    const dir = folder(layout === 'nested-backups' ? 'hatchabot-data' : layout);
    const { w, db } = sharedWith(dir);
    if (layout === 'nested-backups') {
      const backups = join(dir, 'backups');
      mkdirSync(backups);
      writeFileSync(join(w.repo, '.env'), `HATCHABOT_BACKUP_DIR=${backups}\n`, { flag: 'a' });
    }
    rmSync(db + '-wal'); rmSync(db + '-shm'); // replace sharedWith's stand-ins with a live WAL
    const writer = new Database(db);
    try {
      writer.pragma('journal_mode = WAL');
      writer.exec("CREATE TABLE pending (v TEXT); INSERT INTO pending VALUES ('saved in WAL')");
      writeFileSync(db + '-journal', '');
      writeFileSync(db + '.from-v1', 'schema copy');
      const sidecars = ['-wal', '-journal', '.from-v1', '.docker-context'];
      const before = sidecars.map(suffix => readFileSync(db + suffix));
      writeFileSync(join(w.bin, 'rm'), `#!/bin/sh\nfor f do\n  if [ "$f" = ${shellWord(db)} ] || [ "$f" = ./one.sqlite ]; then\n    ${unlink ? '/bin/rm "$@"' : ':'}\n    exit ${rc}\n  fi\ndone\nexec /bin/rm "$@"\n`, { mode: 0o755 });
      const r = run(w, ['--purge', '--yes']);
      expect(r.status, r.stdout + r.stderr).toBe(1);
      expect(r.stdout).toContain(db);
      expect(r.stdout).toContain(w.repo + '/.env');
      expect(readFileSync(join(w.repo, '.env'), 'utf8')).toContain('HATCHABOT_SECRET_KEY=x');
      expect(sidecars.map(suffix => readFileSync(db + suffix))).toEqual(before);
      expect(existsSync(db)).toBe(!unlink);
      if (!unlink) {
        const reader = new Database(db, { readonly: true });
        try { expect(reader.prepare('SELECT v FROM pending').get()).toEqual({ v: 'saved in WAL' }); }
        finally { reader.close(); }
      }
    } finally { writer.close(); }
  });

  it.each(['empty mountpoint', 'different database', 'file only', 'database symlink', 'launchd stop'])('HB-1914 keeps everything when stopping the service exposes a different database (%s)', (layout) => {
    const dir = folder('mounted');
    const { w, db } = sharedWith(dir, 'house.sqlite');
    const offline = dir + '.offline';
    const underneath = dir + '.underneath';
    mkdirSync(underneath);
    if (layout === 'different database' || layout === 'file only') otherDb(join(underneath, 'house.sqlite'));
    if (layout === 'database symlink') {
      const link = join(w.repo, 'data', 'house.sqlite');
      symlinkSync(db, link);
      writeFileSync(join(w.repo, '.env'), `HATCHABOT_SECRET_KEY=x\nHATCHABOT_DB=${link}\n`);
    }
    const mac = layout === 'launchd stop';
    if (mac) macPlistTools(w);
    else writeFileSync(join(w.bin, 'uname'), '#!/bin/sh\necho Linux\n', { mode: 0o755 });
    const checkFiles = refusalFiles(w, db, mac ? 'Darwin' : 'Linux');
    const swap = layout === 'file only' ?
      `/bin/mv ${shellWord(db)} ${shellWord(offline)} && /bin/mv ${shellWord(join(underneath, 'house.sqlite'))} ${shellWord(db)}` :
      `/bin/mv ${shellWord(dir)} ${shellWord(offline)} && /bin/mv ${shellWord(underneath)} ${shellWord(dir)}`;
    const manager = mac ? 'launchctl' : 'systemctl';
    writeFileSync(join(w.bin, manager), `#!/bin/sh
echo "${manager} $*" >> ${shellWord(w.log)}
case "$*" in
  "list "*) exit 1 ;;
  *"stop hatchabot.service"|unload*) ${swap} || exit 1 ;;
esac
`, { mode: 0o755 });
    const dbBytes = readFileSync(db);
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stdout).toContain('Remount the original volume');
    expect(r.stdout).toContain(mac ? 'launchctl load' : 'systemctl --user start hatchabot.service');
    if (layout === 'different database' || layout === 'file only') expect(rowOf(db)).toEqual({ v: 'the other made-up one' });
    else expect(existsSync(db)).toBe(false);
    if (layout === 'database symlink') expect(lstatSync(join(w.repo, 'data', 'house.sqlite')).isSymbolicLink()).toBe(true);
    const original = layout === 'file only' ? offline : join(offline, 'house.sqlite');
    expect(readFileSync(original)).toEqual(dbBytes);
    checkFiles(layout === 'file only' ? db : original);
    expect(readFileSync(w.log, 'utf8')).not.toMatch(/launchctl unload -w|systemctl --user disable|docker (rm|stop|volume rm|rmi|network rm)|npm unlink/);
    if (layout === 'empty mountpoint') {
      writeFileSync(join(w.bin, manager), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      const retry = run(w, ['--purge', '--yes']);
      expect(retry.stdout).toContain(`Kept ${w.repo}/.env for the database key because no database was found`);
      expect(readFileSync(original)).toEqual(dbBytes);
      expect(readFileSync(join(w.repo, '.env'), 'utf8')).toContain('HATCHABOT_SECRET_KEY=x');
    }
  });

  it.each(['Linux', 'Darwin'])('HB-1914 rechecks before stopping a service after confirmation on %s', async os => {
    const dir = folder('mounted');
    const { w, db } = sharedWith(dir);
    if (os === 'Darwin') macPlistTools(w);
    else writeFileSync(join(w.bin, 'uname'), '#!/bin/sh\necho Linux\n', { mode: 0o755 });
    const checkFiles = refusalFiles(w, db, os);
    const child = childProcess.spawn('bash', [join(w.repo, 'scripts/uninstall.sh'), '--purge'], {
      cwd: w.home, env: scriptEnv(w.home, w.path, { TMPDIR: w.home }),
    });
    const bytes = readFileSync(db);
    let stdout = '', stderr = '', answered = false;
    child.stdout.on('data', chunk => {
      stdout += chunk;
      if (!answered && stdout.includes('Type "purge" to confirm:')) {
        answered = true;
        renameSync(db, db + '.offline');
        child.stdin.end('purge\n');
      }
    });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const status = await new Promise<number | null>((done, reject) => { child.on('error', reject); child.on('close', done); });
    expect(answered, stdout + stderr).toBe(true);
    expect(status, stdout + stderr).toBe(1);
    expect(stdout).toContain('Remount the original volume');
    expect(readFileSync(db + '.offline')).toEqual(bytes);
    checkFiles();
    expect(readFileSync(w.log, 'utf8')).not.toMatch(/launchctl unload|systemctl --user (stop|disable)|docker (stop|rm|volume rm)/);
  });

  it('HB-1914 keeps the key if the name disappears but the identified inode survives', () => {
    const { w, db } = sharedWith(folder('mounted'));
    const bytes = readFileSync(db);
    writeFileSync(join(w.bin, 'rm'), `#!/bin/sh
case "\${2##*/}" in one.sqlite) exec /bin/mv "$2" "$2.saved" ;; esac
exec /bin/rm "$@"\n`, { mode: 0o755 });
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stdout).toContain('Could not confirm removal');
    expect(readFileSync(db + '.saved')).toEqual(bytes);
    expect(readFileSync(join(w.repo, '.env'), 'utf8')).toContain('HATCHABOT_SECRET_KEY=x');
  });

  it.each(['Linux', 'Darwin'])('HB-1914 verified removal of an ordinary database also removes its key and installation state (%s)', os => {
    const w = purgeWorld();
    if (os === 'Darwin') {
      macPlistTools(w);
      writeFileSync(join(w.bin, 'launchctl'), '#!/bin/sh\n[ "$1" != list ]\n', { mode: 0o755 });
    } else writeFileSync(join(w.bin, 'uname'), '#!/bin/sh\necho Linux\n', { mode: 0o755 });
    const db = join(w.repo, 'data/hatchabot.sqlite');
    refusalFiles(w, db, os);
    dockerShim(w, VOLS + '\n"context inspect"*) echo "$5" ;;');
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    for (const file of [db, join(w.repo, '.env'), join(w.repo, 'data'), join(w.home, '.local/bin/hatchabot'),
      join(w.home, '.config/hatchabot/env'), join(w.home, '.config/hatchabot/channel'),
      join(w.home, os === 'Linux' ? '.config/systemd/user/hatchabot.service' : 'Library/LaunchAgents/com.hatchabot.control-plane.plist')]) {
      expect(existsSync(file), file).toBe(false);
    }
    expect(readFileSync(w.log, 'utf8')).toMatch(/docker volume rm hatchabot-leaky-11111111-vol/);
  });

  it.each(['unlink', 'Docker cleanup', 'after first query'])('HB-1914 keeps the key across a mount change at %s', stage => {
    const dir = folder('mounted');
    const { w, db } = sharedWith(dir);
    const offline = dir + '.offline';
    const replacement = dir + '.replacement';
    mkdirSync(replacement); otherDb(join(replacement, 'one.sqlite'));
    const original = readFileSync(db);
    const checkFiles = refusalFiles(w, db);
    writeFileSync(join(w.bin, 'uname'), '#!/bin/sh\necho Linux\n', { mode: 0o755 });
    const backup = join(w.home, 'hatchabot-backups/2026-10-01/backup-status.json');
    mkdirSync(dirname(backup), { recursive: true }); writeFileSync(backup, '{}');
    const move = 'move-copies-' + createHash('sha256').update('one.sqlite').digest('hex').slice(0, 16);
    mkdirSync(join(dir, move)); writeFileSync(join(dir, move, 'copy'), 'recovery');
    const swap = `/bin/mv ${shellWord(dir)} ${shellWord(offline)} && /bin/mv ${shellWord(replacement)} ${shellWord(dir)} || exit 1`;
    if (stage === 'after first query') {
      rmSync(join(w.bin, 'node'));
      writeFileSync(join(w.bin, 'node'), `#!/bin/sh
case "$2" in *"SELECT * FROM agents"*) if [ ! -d ${shellWord(offline)} ]; then
  ${shellWord(process.execPath)} "$@" || exit 1
  ${swap}
  exit 0
fi ;; esac
exec ${shellWord(process.execPath)} "$@"
`, { mode: 0o755 });
      // The second read still succeeds on the exposed file.
      copyFileSync(db, join(replacement, 'one.sqlite'));
    } else if (stage === 'Docker cleanup') {
      dockerShim(w, `"volume rm"*) if [ ! -d ${shellWord(offline)} ]; then ${swap}; fi ;;
"context inspect"*) echo "$5" ;;
${VOLS}`);
    } else {
      writeFileSync(join(w.bin, 'rm'), `#!/bin/sh
case "\${2##*/}" in one.sqlite) ${swap} ;; esac
exec /bin/rm "$@"
`, { mode: 0o755 });
    }
    const r = run(w, ['--purge', '--yes', '--backups']);
    expect(r.status, r.stdout + r.stderr).not.toBe(0);
    expect(r.stdout).toContain(w.repo + '/.env');
    expect(readFileSync(join(w.repo, '.env'), 'utf8')).toContain('HATCHABOT_SECRET_KEY=x');
    expect(readFileSync(backup, 'utf8')).toBe('{}');
    expect(readFileSync(join(offline, move, 'copy'), 'utf8')).toBe('recovery');
    if (stage === 'after first query') {
      checkFiles(join(offline, 'one.sqlite'));
      expect(readFileSync(w.log, 'utf8')).not.toMatch(/systemctl --user stop|docker volume rm/);
    } else expect(rowOf(db)).toEqual({ v: 'the other made-up one' });
    if (stage === 'Docker cleanup') {
      expect(r.stdout).toContain('removed volume hatchabot-leaky-11111111-vol');
      expect(r.stdout).toContain("removed this install's channel");
      expect(r.stdout).toContain('--purge-anyway');
    }
    if (stage !== 'unlink') expect(readFileSync(join(offline, 'one.sqlite'))).toEqual(original);
    else expect(existsSync(join(offline, 'one.sqlite'))).toBe(false);
  });

  it.each([true, false])('HB-1888 keeps the key when the database parent cannot be searched, even if ls reports a missing library (Node: %s)', (node) => {
    const w = world();
    const parent = join(w.repo, 'offline');
    if (!node) rmSync(join(w.bin, 'node'));
    writeFileSync(join(w.bin, 'ls'), '#!/bin/sh\necho "ls: libfixture: No such file or directory" >&2\nexit 127\n', { mode: 0o755 });
    writeFileSync(parent, 'not a directory', { mode: 0o755 });
    const db = join(parent, 'house.sqlite');
    writeFileSync(join(w.repo, '.env'), `HATCHABOT_SECRET_KEY=x\nHATCHABOT_DB=${db}\n`);
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stdout).toContain(db);
    expect(readFileSync(join(w.repo, '.env'), 'utf8')).toContain('HATCHABOT_SECRET_KEY=x');
  });

  it.each([true, false])('HB-1888 accepts only a missing file in a searchable folder (Node: %s)', (node) => {
    const w = world();
    if (!node) {
      rmSync(join(w.bin, 'node'));
      symlinkSync(systemTool('python3'), join(w.bin, 'python3'));
    }
    for (const [name, status] of [['x'.repeat(256), 1], ['missing-folder/house.sqlite', 1], ['absent.sqlite', 0]] as const) {
      const db = join(w.home, name);
      writeFileSync(join(w.repo, '.env'), `HATCHABOT_SECRET_KEY=x\nHATCHABOT_DB=${db}\n`);
      const r = run(w, ['--purge', '--yes']);
      expect(r.status, r.stdout + r.stderr).toBe(status);
      expect(existsSync(join(w.repo, '.env'))).toBe(true);
    }
  });

  it('HB-1888 reports a leftover schema copy and removes the key once the main database is gone', () => {
    const { w, db } = sharedWith(folder('shared'));
    const copy = db + '.from-v1';
    mkdirSync(copy); // rm -f cannot remove this entry
    const r = run(w, ['--purge', '--yes']);
    // A delete that failed is said, and ends 1, as a failed removal of what was kept for the key does (HB-2009 part 1).
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stdout).toContain('could NOT remove ' + copy);
    expect(r.stdout).toContain('But some of its files could not be removed');
    expect(existsSync(db)).toBe(false);
    expect(existsSync(copy)).toBe(true);
    expect(existsSync(join(w.repo, '.env'))).toBe(false);
  });

  // One run of the script a test (about a second with the machine idle): a test that ran it for each of its cases
  // in turn, four times, ran past its thirty seconds at load 60 to 130 (HB-1631).
  it.each(['hatchabot-data', 'agentclaw-data'])('purging one of two databases in a shared %s leaves the other, its -wal and the folder', (name) => {
    const shared = folder(name);
    const { w, db } = sharedWith(shared);
    const two = join(shared, 'two.sqlite');
    otherDb(two);
    writeFileSync(`${two}-wal`, 'the other install\'s made-up wal'); writeFileSync(`${two}-shm`, 'made-up shm');
    writeFileSync(`${two}.uses-this-folder`, `{"database":${JSON.stringify(two)}}\n`);
    writeFileSync(`${two}.uses-this-folder.4343.tmp`, '{"database":');
    writeFileSync(`${db}.uses-this-folder.notes.tmp`, 'not a temporary file of the mark');
    writeFileSync(`${two}.docker-context`, 'default\n');
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, name + r.stdout + r.stderr).toBe(0);
    for (const f of [db, `${db}-wal`, `${db}-shm`, `${db}.lock`, `${db}.uses-this-folder`, `${db}.uses-this-folder.4242.tmp`, `${db}.docker-context`, `${db}.docker-context.4242.tmp`]) expect(existsSync(f), f).toBe(false);
    expect(readFileSync(`${two}.docker-context`, 'utf8')).toBe('default\n');
    // The other install's mark is its own, and no database (HB-1151), and
    // so are its temporary files, and a file named otherwise.
    expect(existsSync(`${two}.uses-this-folder`)).toBe(true);
    expect(existsSync(`${two}.uses-this-folder.4343.tmp`)).toBe(true);
    expect(existsSync(`${db}.uses-this-folder.notes.tmp`)).toBe(true);
    expect(r.stdout).not.toContain('uses-this-folder');
    expect(rowOf(two), name).toEqual({ v: 'the other made-up one' });
    expect(readFileSync(`${two}-wal`, 'utf8')).toBe('the other install\'s made-up wal');
    expect(existsSync(`${two}-shm`)).toBe(true);
    expect(r.stdout).toContain(`kept ${two}: another database`);
    expect(r.stdout).not.toContain(`kept ${two}-`); // its -wal and -shm are not more databases
    expect(r.stdout).toContain(`removed the database in ${shared} (another database shares the folder, so the folder stays)`);
    expect(r.stdout).not.toContain(`removed ${shared}`);
    // What the app keeps beside a database says nothing of whose it is: it stays, named, and its keys are said.
    expect(readFileSync(join(shared, 'embed', 'server-key'), 'utf8')).toBe('made-up-embed-key');
    expect(existsSync(join(shared, 'derived-builds', 'notes.log'))).toBe(true);
    expect(r.stdout).toContain(`kept derived-builds/ embed/ in ${shared}:`);
    expect(r.stdout).toContain('embed/ holds the memory search service\'s keys');
  });

  it.each<[string, (dir: string) => string]>([
    ['an SQLite file with no extension', (d) => { const f = join(d, 'registry'); otherDb(f); return f; }],
    ['an empty .db', (d) => { const f = join(d, 'household.db'); writeFileSync(f, ''); return f; }],
    ['a database in a folder below', (d) => { const f = join(d, 'test-install', 'hatchabot.sqlite'); otherDb(f); return f; }],
    ['only its -wal', (d) => { const f = join(d, 'three.sqlite-wal'); writeFileSync(f, 'made-up wal'); return f; }],
  ])('another database by any name, in a folder below, or only what SQLite keeps beside one, keeps the folder too: %s', (what, make) => {
    const shared = folder('hatchabot-data');
    const { w, db } = sharedWith(shared);
    const other = make(shared);
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, what + r.stdout + r.stderr).toBe(0);
    expect(existsSync(db), what).toBe(false);
    expect(existsSync(other), what).toBe(true);
    expect(r.stdout, what).toContain(`kept ${other}: another database`);
  });

  it('a database\'s -wal and -shm are named with it, not as more databases; past six, the rest are counted', () => {
    const shared = folder('hatchabot-data');
    const { w } = sharedWith(shared);
    const others = 'abcdefgh'.split('').map((c) => join(shared, `${c}.sqlite`));
    for (const f of others) { otherDb(f); writeFileSync(`${f}-wal`, 'made-up wal'); writeFileSync(`${f}-shm`, 'made-up shm'); }
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    const named = r.stdout.split('\n').filter((l) => l.includes(': another database'));
    expect(named, r.stdout).toEqual(others.slice(0, 6).map((f) => `  kept ${f}: another database, not this install's (another install's, or a copy of one)`));
    expect(r.stdout).toContain(`  …and 2 more in ${shared}\n`);
    expect(r.stdout).not.toMatch(/-(wal|shm): /);
    for (const f of others) for (const g of [f, `${f}-wal`, `${f}-shm`]) expect(existsSync(g), g).toBe(true);
  });

  it.skipIf(process.getuid?.() === 0)('a file that cannot be read keeps the folder, and is said to be that, not a database', () => {
    const own = folder('hatchabot-data');
    const { w, db } = sharedWith(own, 'hatchabot.sqlite');
    const notes = join(own, 'notes.txt'); writeFileSync(notes, 'made-up notes', { mode: 0o000 });
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(existsSync(db)).toBe(false);
    expect(existsSync(notes)).toBe(true);
    expect(r.stdout).toContain(`kept ${notes}: it cannot be read, so it may be another database`);
    expect(r.stdout).toContain(`removed the database in ${own} (part of it cannot be read, and may be another install's, so the folder stays)`);
    expect(r.stdout).not.toContain('another database, not this install\'s');
  });

  it.skipIf(process.getuid?.() === 0).each(['locked', join('imports', 'locked')])('a folder in it that cannot be read, at the top or below (%s), keeps the folder and what the app keeps there, and says so', (where) => {
    const shared = folder('hatchabot-data');
    const { w, db } = sharedWith(shared);
    const locked = join(shared, where);
    otherDb(join(locked, 'two'));
    chmodSync(locked, 0o000);
    try {
      const r = run(w, ['--purge', '--yes']);
      expect(r.status, where + r.stdout + r.stderr).toBe(0);
      expect(r.stderr, where).not.toContain('Permission denied');
      expect(existsSync(db), where).toBe(false);
      expect(r.stdout, where).toContain(`kept ${locked}: it cannot be read, so it may hold another database`);
      expect(r.stdout, where).toContain(`removed the database in ${shared} (part of it cannot be read, and may be another install's, so the folder stays)`);
      expect(readFileSync(join(shared, 'embed', 'server-key'), 'utf8'), where).toBe('made-up-embed-key');
      expect(r.stdout, where).toContain('embed/ holds the memory search service\'s keys');
    } finally { chmodSync(locked, 0o755); }
    expect(rowOf(join(locked, 'two')), where).toEqual({ v: 'the other made-up one' });
  });

  it('a binary file that is not a database is read without a warning, and the lone folder goes whole', () => {
    const own = folder('hatchabot-data');
    const { w } = sharedWith(own, 'hatchabot.sqlite');
    const binary = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
    writeFileSync(join(own, 'photo.bin'), binary);
    mkdirSync(join(own, 'imports')); writeFileSync(join(own, 'imports', 'copy.tgz'), binary);
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stderr).not.toMatch(/null byte/);
    expect(existsSync(own), r.stdout).toBe(false);
  });

  it('a big tree of other files is read for an SQLite header without a process per file, and one header in it still keeps the folder (HB-1153)', () => {
    const own = folder('hatchabot-data');
    const { w } = sharedWith(own, 'hatchabot.sqlite');
    const tree = join(own, 'imports', 'photos');
    mkdirSync(tree, { recursive: true });
    for (let i = 0; i < 40; i++) writeFileSync(join(tree, `p${i}.jpg`), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, i, 0xc3, 0xa9, 0x00, 0x01]));
    writeFileSync(join(tree, 'notes.txt'), 'made-up notes, é and all\n');
    // head and tr as the system has them, each call noted.
    const calls = join(w.home, 'readers.log');
    for (const t of ['head', 'tr']) writeFileSync(join(w.bin, t), `#!/usr/bin/env bash\necho "${t} $*" >> ${shellWord(calls)}\nfor d in /usr/bin /bin; do [ -x "$d/${t}" ] && exec "$d/${t}" "$@"; done\nexit 127\n`, { mode: 0o755 });
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(existsSync(own), r.stdout).toBe(false); // none of them a database: the folder goes whole, as before
    const read = existsSync(calls) ? readFileSync(calls, 'utf8').split('\n').filter((l) => /^head -c|^tr -d .?\\000/.test(l)) : [];
    expect(read, read.join('\n')).toEqual([]);
  });
  it('…and a file under any name in such a tree that begins as an SQLite file does is still found, and keeps the folder (HB-1153)', () => {
    const again = folder('hatchabot-data');
    const two = sharedWith(again, 'hatchabot.sqlite');
    mkdirSync(join(again, 'imports'), { recursive: true });
    otherDb(join(again, 'imports', 'registry'));
    const r2 = run(two.w, ['--purge', '--yes']);
    expect(r2.status, r2.stdout + r2.stderr).toBe(0);
    expect(r2.stdout).toContain(`kept ${join(again, 'imports', 'registry')}: another database`);
    expect(rowOf(join(again, 'imports', 'registry'))).toEqual({ v: 'the other made-up one' });
  });

  it('a purge takes the copies a start saved of this install\'s database and the marker of one cut off, and names none as another\'s (HB-1634)', () => {
    const shared = folder('hatchabot-data');
    const { w, db } = sharedWith(shared);
    const copy = `${db}.from-v1.0.0.20261204T000000Z`;
    otherDb(copy); writeFileSync(`${db}.from-v1.1.0.20261205T000000Z.part`, 'a copy cut off as it was written');
    // And the marker of a start cut off as it copied, with its temporary file.
    writeFileSync(`${db}.schema-work.4242`, 'pid 4242\nsince 2026-12-05T00:00:00.000Z\ndoing copying the database before schema step 9\n');
    writeFileSync(`${db}.schema-work.4242.tmp`, 'pid 4242\n');
    writeFileSync(`${db}.schema-work.notes`, 'not a marker');
    const two = join(shared, 'two.sqlite'); otherDb(two);
    writeFileSync(`${two}.schema-work.4343`, 'pid 4343\n');   // another install's
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(existsSync(copy)).toBe(false);
    expect(existsSync(`${db}.from-v1.1.0.20261205T000000Z.part`)).toBe(false);
    expect(existsSync(`${db}.schema-work.4242`)).toBe(false);
    expect(existsSync(`${db}.schema-work.4242.tmp`)).toBe(false);
    expect(existsSync(`${db}.schema-work.notes`)).toBe(true);   // no marker's name: not this install's to take
    expect(existsSync(`${two}.schema-work.4343`)).toBe(true);
    expect(r.stdout).not.toContain('schema-work');
    expect(r.stdout).not.toContain(`kept ${copy}`);
    expect(r.stdout).toContain(`removed the database in ${shared}`);
    expect(rowOf(two)).toEqual({ v: 'the other made-up one' });   // another install's, still kept
  });

  it('with this install\'s database already gone, the other one is still not taken with the folder', () => {
    const shared = folder('hatchabot-data');
    const { w, db } = sharedWith(shared);
    for (const f of [db, `${db}-wal`, `${db}-shm`]) rmSync(f);
    const two = join(shared, 'two.sqlite'); otherDb(two);
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(rowOf(two)).toEqual({ v: 'the other made-up one' });
    expect(r.stdout).not.toContain('removed the database');
    expect(r.stdout).toContain(`no database of this install's was left in ${shared}`);
    // The server's lock, left by the last one that ran, is no database: it goes, unsaid (HB-1436).
    expect(existsSync(`${db}.lock`)).toBe(false);
    expect(existsSync(`${db}.rolled-back`)).toBe(false); // nor is a rollback's note (HB-0840)
    expect(existsSync(`${db}.rolled-back.prev`)).toBe(false); // nor the one it stood in for (HB-1455)
    expect(existsSync(`${db}.rolled-back.tmp`)).toBe(false); // nor one cut off as it was written
    expect(existsSync(`${db}.uses-this-folder`)).toBe(false); // nor the mark its start left on the folder (HB-1151)
    expect(existsSync(`${db}.uses-this-folder.4242.tmp`)).toBe(false); // nor its temporary file a start left
  });

  it.each(['hatchabot-data', 'agentclaw-data'])('alone in its %s, the folder still goes whole, with what the app keeps there', (name) => {
    const own = folder(name);
    const { w } = sharedWith(own, 'hatchabot.sqlite');
    mkdirSync(join(own, 'models')); writeFileSync(join(own, 'models', 'made-up.gguf'), 'made-up model');
    // The app's own folders are not searched for databases: what a CLI keeps in its scratch home is the app's.
    mkdirSync(join(own, 'mgmt-cli-home', '.cache'), { recursive: true }); writeFileSync(join(own, 'mgmt-cli-home', '.cache', 'state.db'), 'made-up');
    writeFileSync(join(own, 'limits-check.json'), '{}');
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, name + r.stdout + r.stderr).toBe(0);
    expect(existsSync(own), name + r.stdout).toBe(false);
    expect(r.stdout).toContain(`removed ${own}`);
    expect(r.stdout).not.toContain('another database');
  });
  it('alone in the install\'s data/, the folder still goes whole, with what the app keeps there', () => {
    const w = purgeWorld();
    dockerShim(w, VOLS);
    const data = join(w.repo, 'data');
    writeFileSync(join(data, 'hatchabot.sqlite-wal'), 'made-up wal');
    mkdirSync(join(data, 'embed')); writeFileSync(join(data, 'embed', 'server-key'), 'made-up-embed-key');
    mkdirSync(join(data, 'release-manifests')); writeFileSync(join(data, 'release-manifests', 'v1.0.0.json'), '{}');
    writeFileSync(join(data, 'server.log'), 'made-up log');
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(existsSync(data), r.stdout).toBe(false);
    expect(r.stdout).toContain(`removed ${data}`);
  });

  it('backups inside the data folder, whose sets hold copies of the database, are kept and not taken for another database', () => {
    const w = purgeWorld();
    dockerShim(w, VOLS);
    const data = join(w.repo, 'data');
    const set = join(data, 'backups', '2026-10-01'); mkdirSync(set, { recursive: true });
    copyFileSync(join(data, 'hatchabot.sqlite'), join(set, 'hatchabot.sqlite'));
    writeFileSync(join(set, 'backup-status.json'), '{}');
    writeFileSync(join(data, 'server.log'), 'made-up log');
    writeFileSync(join(w.repo, '.env'), `HATCHABOT_SECRET_KEY=x\nHATCHABOT_BACKUP_DIR=${join(data, 'backups')}\n`);
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(existsSync(join(set, 'hatchabot.sqlite'))).toBe(true);
    expect(existsSync(join(data, 'hatchabot.sqlite'))).toBe(false);
    expect(existsSync(join(data, 'server.log'))).toBe(false);
    expect(r.stdout).toContain('except backups/');
    expect(r.stdout).not.toContain('another database');
  });
  it('…and with another database there as well, the backups and that database both stay', () => {
    const w2 = purgeWorld();
    dockerShim(w2, VOLS);
    const data2 = join(w2.repo, 'data');
    const set2 = join(data2, 'backups', '2026-10-01'); mkdirSync(set2, { recursive: true });
    writeFileSync(join(set2, 'backup-status.json'), '{}');
    const two = join(data2, 'two.sqlite'); otherDb(two);
    writeFileSync(join(w2.repo, '.env'), `HATCHABOT_SECRET_KEY=x\nHATCHABOT_BACKUP_DIR=${join(data2, 'backups')}\n`);
    const r2 = run(w2, ['--purge', '--yes']);
    expect(r2.status, r2.stdout + r2.stderr).toBe(0);
    expect(existsSync(join(data2, 'hatchabot.sqlite'))).toBe(false);
    expect(rowOf(two)).toEqual({ v: 'the other made-up one' });
    expect(existsSync(join(set2, 'backup-status.json'))).toBe(true);
    expect(r2.stdout).toContain(`kept ${two}: another database`);
  });

  it('a hatchabot-data holding another database\'s move copies is kept, even with that database not there', () => {
    const shared = folder('hatchabot-data');
    const { w, db } = sharedWith(shared);
    const mine = join(shared, moveCopies('one.sqlite')), theirs = join(shared, moveCopies('two.sqlite'));
    for (const d of [mine, theirs]) { mkdirSync(d); writeFileSync(join(d, 'copy.tgz'), 'made-up volume'); }
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(existsSync(db)).toBe(false);
    expect(existsSync(mine)).toBe(false);
    expect(readFileSync(join(theirs, 'copy.tgz'), 'utf8')).toBe('made-up volume');
    expect(r.stdout).toMatch(/move copies cannot be attributed/);
    expect(r.stdout).not.toContain(`removed ${shared}`);
  });
});

describe('scripts/uninstall.sh --purge and what other installs on the daemon use (review, 2026-10-09)', () => {
  it('an image another container uses is kept even when that container shows an ID, not the tag', () => {
    const w = purgeWorld();
    // Another container on the daemon, made from the image :latest names (docker ps shows it by ID).
    dockerShim(w, `${VOLS}
  "ps -aq") echo c0ffee000001 ;;
  "inspect --format {{.Image}} c0ffee000001") echo sha256:aaaa ;;
  "image inspect --format {{.Id}} hatchabot-runtime:latest") echo sha256:aaaa ;;`);
    const r = run(w, ['--purge', '--yes']);
    expect(r.stderr).toContain('keeping hatchabot-runtime:latest');
    expect(readFileSync(w.log, 'utf8')).not.toMatch(/docker rmi/);
  });

  it('while another Hatchabot install has containers here, the images and the network stay', () => {
    const w = purgeWorld();
    dockerShim(w, `${VOLS}
  "ps -aq --filter label=hatchabot.gen") echo beef00000002 ;;
  "image inspect --format {{.Id}} hatchabot-runtime:latest") echo sha256:bbbb ;;`);
    const r = run(w, ['--purge', '--yes']);
    expect(r.stderr).toContain('another Hatchabot install');
    const calls = readFileSync(w.log, 'utf8');
    expect(calls).not.toMatch(/docker rmi/);
    expect(calls).not.toMatch(/docker network rm hatchabot-agents/);
    expect(r.stdout).toContain('kept the hatchabot-agents network');
  });

  it('alone on the daemon: the unused image goes, and the network by the name its .env gives', () => {
    const w = purgeWorld();
    dockerShim(w, `${VOLS}
  "image inspect --format {{.Id}} hatchabot-runtime:latest") echo sha256:cccc ;;`);
    writeFileSync(join(w.repo, '.env'), 'HATCHABOT_SECRET_KEY=x\nHATCHABOT_AGENT_NETWORK=test-agents-net\n');
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    const calls = readFileSync(w.log, 'utf8');
    expect(calls).toContain('docker rmi -f hatchabot-runtime:latest');
    expect(calls).toContain('docker network rm test-agents-net');
    expect(calls).not.toContain('docker network rm hatchabot-agents');
  });
});

describe('scripts/uninstall.sh --purge deletes only the runtime images this install names (HB-0043)', () => {
  it('the tags its agents and classes name and the default tag go; an image of another name stays, and so does one not on the machine', () => {
    const w = purgeWorld();
    const db = new Database(join(w.repo, 'data', 'hatchabot.sqlite'));
    db.prepare("UPDATE agents SET image = 'hatchabot-runtime:derived-notes' WHERE id = '11111111-aaaa'").run();
    db.prepare("UPDATE agents SET image = 'example.org/someone-else:1' WHERE id = '22222222-bbbb'").run();
    db.exec("CREATE TABLE agent_classes (id TEXT, image TEXT); INSERT INTO agent_classes VALUES ('c1', 'hatchabot-runtime:class-gone'), ('c2', 'hatchabot-runtime:derived-notes')");
    db.close();
    dockerShim(w, `${VOLS}
  "image inspect --format {{.Id}} hatchabot-runtime:latest") echo sha256:dddd ;;
  "image inspect --format {{.Id}} hatchabot-runtime:derived-notes") echo sha256:eeee ;;
  "image inspect --format {{.Id}} example.org/someone-else:1") echo sha256:ffff ;;
  "image inspect --format {{.Id}} hatchabot-runtime:class-gone") exit 1 ;;`);
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    const rmi = readFileSync(w.log, 'utf8').split('\n').filter((l) => l.startsWith('docker rmi'));
    expect(rmi).toEqual(['docker rmi -f hatchabot-runtime:derived-notes hatchabot-runtime:latest']);
    expect(r.stdout).toContain('removed 2 images');
  });
});

describe('scripts/uninstall.sh on a bundle install (review, 2026-10-09)', () => {
  it.each([false, true])('reads the database with the colon-bearing bundle’s own Node (--installed %s)', (installed) => {
    const w = purgeWorld();
    const selected = join(dirname(w.repo), 'selected:bundle');
    renameSync(w.repo, selected);
    rmSync(join(w.bin, 'node'));
    mkdirSync(join(selected, '.node', 'bin'), { recursive: true });
    const calls = join(w.home, 'bundle-node-path');
    writeFileSync(join(selected, '.node', 'bin', 'node'),
      `#!/usr/bin/env bash\nprintf '%s\\n' "$PATH" >> ${shellWord(calls)}\nexec ${shellWord(process.execPath)} "$@"\n`, { mode: 0o755 });
    if (installed) {
      mkdirSync(join(w.repo, 'scripts'), { recursive: true });
      mkdirSync(join(w.repo, '.node', 'bin'), { recursive: true });
      writeFileSync(join(w.repo, '.node', 'bin', 'node'), '#!/bin/sh\nexit 71\n', { mode: 0o755 });
      for (const f of ['uninstall.sh', 'cli-launcher.sh', 'backup-owner.sh', 'service-env.sh']) copyFileSync(join(selected, 'scripts', f), join(w.repo, 'scripts', f));
      const units = join(w.home, '.config', 'systemd', 'user');
      mkdirSync(units, { recursive: true });
      writeFileSync(join(units, 'hatchabot.service'), `WorkingDirectory=${selected}\n`);
    }
    const r = run({ ...w, repo: installed ? w.repo : selected }, installed ? ['--installed', '--yes'] : ['--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('Unlinking the hatchabot CLI');
    expect(new Set(readFileSync(calls, 'utf8').trimEnd().split('\n'))).toEqual(new Set([w.path]));
    expect(readFileSync(w.log, 'utf8')).toContain('name=^/hatchabot-leaky-11111111$');
  });

  it('uses the invoking bundle Node when --installed selects a native checkout', () => {
    const w = purgeWorld();
    const selected = join(dirname(w.repo), 'native');
    renameSync(w.repo, selected);
    rmSync(join(w.bin, 'node'));
    mkdirSync(join(w.repo, '.node/bin'), { recursive: true });
    symlinkSync(process.execPath, join(w.repo, '.node/bin/node'));
    mkdirSync(join(w.repo, 'scripts'));
    for (const f of ['uninstall.sh', 'cli-launcher.sh', 'service-env.sh']) copyFileSync(join(selected, 'scripts', f), join(w.repo, 'scripts', f));
    const units = join(w.home, '.config/systemd/user');
    mkdirSync(units, { recursive: true });
    writeFileSync(join(units, 'hatchabot.service'), `WorkingDirectory=${selected}\n`);
    const r = run(w, ['--installed', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(readFileSync(w.log, 'utf8')).toContain('name=^/hatchabot-leaky-11111111$');
  });

  it.each([false, true])('service settings cannot change the helper, checkout or Node (macOS %s)', (mac) => {
    const w = purgeWorld();
    const decoy = join(w.home, 'other');
    mkdirSync(join(decoy, 'scripts'), { recursive: true });
    const marker = join(w.home, 'wrong-helper');
    writeFileSync(join(decoy, 'scripts/cli-launcher.sh'), `printf wrong > ${shellWord(marker)}\n`);
    mkdirSync(join(w.repo, '.node/bin'), { recursive: true });
    symlinkSync(process.execPath, join(w.repo, '.node/bin/node'));
    if (mac) writeFileSync(join(w.bin, 'uname'), '#!/bin/sh\necho Darwin\n', { mode: 0o755 });
    const settings = ['HERE', 'REPO', 'ENV_DIR', 'CLI_NODE'].map((key) => key + '=' + shellWord(decoy));
    settings.push('PURGE=1');
    // macOS expands settings in the service shell. Its HERE can name the
    // database directory even though the uninstaller must retain its own HERE.
    const loaded = join(w.home, 'helper-already-loaded');
    if (mac) {
      const helper = join(w.repo, 'scripts/cli-launcher.sh');
      writeFileSync(helper, readFileSync(helper, 'utf8') + `\nprintf loaded > ${shellWord(loaded)}\n`);
      settings.unshift(`[ -f ${shellWord(loaded)} ] || printf wrong > ${shellWord(marker)}`);
      renameSync(join(w.repo, 'data/hatchabot.sqlite'), join(decoy, 'agents.sqlite'));
      settings.push('HATCHABOT_DB="$HERE/agents.sqlite"');
    }
    writeFileSync(join(w.repo, '.env'), settings.join('\n') + '\n');
    const r = run(w, ['--yes']);
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(join(w.repo, '.env'))).toBe(true);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(readFileSync(w.log, 'utf8')).toContain('name=^/hatchabot-leaky-11111111$');
  });

  it('removes the ~/.local/bin launchers that run this install, and leaves anyone else\'s', () => {
    const w = world();
    rmSync(join(w.repo, 'data', 'hatchabot.sqlite'));
    const bin = join(w.home, '.local', 'bin'); mkdirSync(bin, { recursive: true });
    // Match link-cli.sh's on-disk format, including its escaping inside double quotes.
    const launcher = (dir: string) => {
      const here = dir.replace(/[\\"$`]/g, (c) => '\\' + c);
      return `#!/usr/bin/env bash\n# Hatchabot (hatchabot) — written by scripts/link-cli.sh\nexec "${here}/.node/bin/node" "${here}/bin/hatchabot.mjs" "$@"\n`;
    };
    writeFileSync(join(bin, 'hatchabot'), launcher(w.repo), { mode: 0o755 });
    writeFileSync(join(bin, 'hbt'), launcher('/srv/another-install'), { mode: 0o755 });
    const r = run(w, ['--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(existsSync(join(bin, 'hatchabot'))).toBe(false);
    expect(existsSync(join(bin, 'hbt'))).toBe(true);
  });
});

describe('scripts/uninstall.sh unlinks only its own CLI (audit #029)', () => {
  /** A CLI in this install and in another; npm's global folder in the sandbox, linking `hatchabot` to `globalTo`. */
  function linked(w: ReturnType<typeof world>, globalTo: 'mine' | 'other') {
    rmSync(join(w.repo, 'data', 'hatchabot.sqlite'));
    const other = join(dirname(w.repo), 'other-install');
    for (const dir of [w.repo, other]) { mkdirSync(join(dir, 'bin'), { recursive: true }); writeFileSync(join(dir, 'bin', 'hatchabot.mjs'), '// made-up CLI\n'); }
    const global = join(dirname(w.repo), 'npm-global', 'lib', 'node_modules'); mkdirSync(global, { recursive: true });
    symlinkSync(globalTo === 'mine' ? w.repo : other, join(global, 'hatchabot'));
    writeFileSync(join(w.bin, 'npm'), `#!/usr/bin/env bash\necho "npm $*" >> ${shellWord(w.log)}\n[ "$*" = "root -g" ] && echo ${shellWord(global)}\nexit 0\n`, { mode: 0o755 });
    return { other, global };
  }

  it('an hbt that runs another install\'s CLI stays, and so does a global npm link to it', () => {
    const w = world();
    const { other } = linked(w, 'other');
    symlinkSync(join(other, 'bin', 'hatchabot.mjs'), join(w.bin, 'hbt'));
    const r = run(w, ['--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(existsSync(join(w.bin, 'hbt'))).toBe(true);
    expect(r.stdout).toContain('kept the global hatchabot command: it runs another install');
    expect(readFileSync(w.log, 'utf8')).not.toContain('npm unlink');
  });

  it('this install\'s hbt (through npm link\'s chain) and its global link go', () => {
    const w = world();
    const { global } = linked(w, 'mine');
    symlinkSync(join(global, 'hatchabot', 'bin', 'hatchabot.mjs'), join(w.bin, 'hatchabot'));
    symlinkSync(join(w.bin, 'hatchabot'), join(w.bin, 'hbt'));
    const r = run(w, ['--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('removed hbt');
    expect(lstatSync(join(w.bin, 'hbt'), { throwIfNoEntry: false })).toBeUndefined();
    expect(readFileSync(w.log, 'utf8')).toContain('npm unlink -g hatchabot');
  });
});

describe('scripts/uninstall.sh finds, stops and reports every runtime of its agents (HB-0282, HB-0343, HB-0344, HB-0345)', () => {
  type Row = { id: string; name: string; ref: string; state: string; host?: string };
  /** A database as the app writes it (agents with a state, hosts), and the module to read it. */
  function stateWorld(rows: Row[]) {
    const w = world();
    rmSync(join(w.repo, 'data', 'hatchabot.sqlite'));
    const db = new Database(join(w.repo, 'data', 'hatchabot.sqlite'));
    db.exec('CREATE TABLE hosts (id TEXT, kind TEXT, name TEXT, settings TEXT); CREATE TABLE agents (id TEXT, name TEXT, state TEXT, host_id TEXT, runtime_ref TEXT, image TEXT)');
    db.prepare('INSERT INTO hosts VALUES (?, ?, ?, ?)').run('h-local', 'local', 'This machine', '{}');
    db.prepare('INSERT INTO hosts VALUES (?, ?, ?, ?)').run('h-runner', 'cloud', 'Garage box', JSON.stringify({ dockerHost: 'ssh://garage-box.example.test' }));
    for (const r of rows) db.prepare('INSERT INTO agents VALUES (?, ?, ?, ?, ?, NULL)').run(r.id, r.name, r.state, r.host ?? 'h-local', r.ref);
    db.close();
    symlinkSync(dirname(dirname(createRequire(import.meta.url).resolve('better-sqlite3/package.json'))), join(w.repo, 'node_modules'));
    return w;
  }
  const calls = (w: ReturnType<typeof world>) => (existsSync(w.log) ? readFileSync(w.log, 'utf8').split('\n').filter(Boolean) : []);
  const LEGACY = { id: '123456ab-cdef-4000-8000-000000000001', name: 'Meal Planner', ref: 'docker://123456abcdef', state: 'RUNNING' };
  const MODERN = { id: '22222222-bbbb', name: 'Garden Notes', ref: 'docker://hatchabot-garden-notes-22222222', state: 'RUNNING' };

  it('an agent from before slugs (docker://<short id>) is stopped under the name the provider gives it, agentclaw-<short>', () => {
    const w = stateWorld([LEGACY]);
    dockerShim(w, `*"ps -aq --filter name=^/agentclaw-123456abcdef$"*) echo legacy1 ;;`);
    const r = run(w, ['--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(calls(w)).toContain('docker stop legacy1');
    expect(r.stdout).toContain('stopped 1 containers');
    expect(calls(w).join('\n')).not.toContain('name=^/123456abcdef$');
  });

  it('--purge removes a legacy agent\'s container and its agentclaw-vol-<short> volume', () => {
    const w = stateWorld([LEGACY]);
    dockerShim(w, `*"ps -aq --filter name=^/agentclaw-123456abcdef$"*) echo legacy1 ;;\n  ${VOLS}`);
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(calls(w)).toContain('docker rm -f legacy1');
    expect(calls(w)).toContain('docker volume rm agentclaw-vol-123456abcdef');
    expect(r.stdout).toContain('removed 1 volumes');
  });

  it('a stop Docker refuses: names the agent still running, never says Hatchabot is no longer running, and exits 1', () => {
    const w = stateWorld([MODERN]);
    dockerShim(w, `"ps -aq --filter name=^/hatchabot-garden-notes-22222222$") echo garden1 ;;
  "ps -q --filter name=^/hatchabot-garden-notes-22222222$") echo garden1 ;;
  "stop garden1") echo "Error response from daemon: cannot stop container: garden1: permission denied" >&2; exit 1 ;;`);
    const r = run(w, ['--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stdout).toContain('could NOT stop 1 of 1 containers: Error response from daemon: cannot stop container');
    expect(r.stdout).not.toContain('stopped 1 containers');
    expect(r.stdout).not.toContain('Hatchabot is no longer running');
    expect(r.stdout).toMatch(/still running \(Docker would not stop them\):\n {2}· hatchabot-garden-notes-22222222/);
  });

  it('a stop that failed for an agent no longer running (gone meanwhile) is a stop', () => {
    const w = withService(stateWorld([MODERN]));
    dockerShim(w, `"ps -aq --filter name=^/hatchabot-garden-notes-22222222$") echo garden1 ;;
  "stop garden1") echo "Error response from daemon: No such container: garden1" >&2; exit 1 ;;`);
    const r = run(w, ['--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('stopped 1 containers');
    expect(r.stdout).toContain('Hatchabot is no longer running');
  });

  it('a --purge whose stop was refused but whose removal worked ends clean', () => {
    const w = withService(stateWorld([MODERN]));
    dockerShim(w, `"ps -aq --filter name=^/hatchabot-garden-notes-22222222$") echo garden1 ;;
  "ps -q --filter name=^/hatchabot-garden-notes-22222222$") echo garden1 ;;
  "stop garden1") exit 1 ;;
  ${VOLS}`);
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(calls(w)).toContain('docker rm -f garden1');
    expect(r.stdout).toContain('Hatchabot is no longer running');
  });

  it('a --purge whose agent Docker will neither stop nor remove keeps the database and .env, and exits 1', () => {
    const w = stateWorld([MODERN]);
    dockerShim(w, `"ps -aq --filter name=^/hatchabot-garden-notes-22222222$") echo garden1 ;;
  "ps -q --filter name=^/hatchabot-garden-notes-22222222$") echo garden1 ;;
  "stop garden1"|"rm -f garden1") exit 1 ;;
  ${VOLS}`);
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stdout).toMatch(/still running \(Docker would not remove them\):\n {2}· hatchabot-garden-notes-22222222/);
    expect(existsSync(join(w.repo, 'data', 'hatchabot.sqlite'))).toBe(true);
    expect(existsSync(join(w.repo, '.env'))).toBe(true);
  });

  it('each agent\'s browser is removed, before the agent it shares a network with is stopped', () => {
    const w = stateWorld([MODERN]);
    dockerShim(w, `"ps -aq --filter name=^/hatchabot-garden-notes-22222222$") echo garden1 ;;
  "ps -aq --filter label=hatchabot.role=browser --filter label=hatchabot.browser-of=hatchabot-garden-notes-22222222") echo browser1 ;;`);
    const r = run(w, ['--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    const c = calls(w);
    expect(c).toContain('docker rm -f browser1');
    expect(c.indexOf('docker rm -f browser1')).toBeLessThan(c.indexOf('docker stop garden1'));
    expect(r.stdout).toContain('removed 1 service containers (doormen, browsers, memory search)');
  });

  it('--purge removes the logins each agent\'s browser kept, by the agent they belong to; without it they stay (HB-0680)', () => {
    const KEPT = `"volume ls -q --filter label=hatchabot.role=browser-logins --filter label=hatchabot.browser-of=hatchabot-garden-notes-22222222") echo hatchabot-garden-notes-22222222-browser-logins-0a1b2c3d4e5f ;;
  ${VOLS}`;
    const w = stateWorld([MODERN]);
    dockerShim(w, KEPT);
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(calls(w)).toContain('docker volume rm hatchabot-garden-notes-22222222-browser-logins-0a1b2c3d4e5f');
    expect(calls(w)).toContain('docker volume rm hatchabot-garden-notes-22222222-vol');

    const kept = stateWorld([MODERN]);
    dockerShim(kept, KEPT);
    const k = run(kept, ['--yes']);
    expect(k.status, k.stdout + k.stderr).toBe(0);
    expect(calls(kept).filter((c) => c.startsWith('docker volume rm'))).toEqual([]);
  });

  it('--purge is not held back by agents on a runner that were deleted in the app; one that is not deleted still holds it', () => {
    const gone = { id: '33333333-cccc', name: 'Chore Chart', ref: 'docker://hatchabot-chore-chart-33333333', state: 'DELETED', host: 'h-runner' };
    const w = stateWorld([MODERN, gone]);
    dockerShim(w, VOLS);
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).not.toContain('another machine');
    expect(existsSync(join(w.repo, 'data', 'hatchabot.sqlite'))).toBe(false);

    const held = stateWorld([MODERN, { ...gone, state: 'ARCHIVED' }]);
    const h = run(held, ['--purge', '--yes']);
    expect(h.status, h.stdout + h.stderr).toBe(2);
    expect(h.stdout).toContain('Chore Chart (on Garage box: ssh://garage-box.example.test)');
    expect(existsSync(join(held.repo, 'data', 'hatchabot.sqlite'))).toBe(true);
  });
});

describe('scripts/uninstall.sh --purge and a database reached through a link (HB-1443)', () => {
  /**
   * This install's HATCHABOT_DB a link, in `linkDir`, to its real database in
   * a folder of its own; every command it may reach a shim. `stuck`: the
   * stuck agent's volume cannot be removed (purgeWorld's docker). `runner`:
   * one of its agents runs on a runner.
   */
  function linkedWorld(linkDir: (w: ReturnType<typeof world>) => string, opts: { stuck?: boolean; runner?: boolean } = {}) {
    const w = purgeWorld();
    if (!opts.stuck) dockerShim(w, VOLS);
    if (opts.runner) {
      const d = new Database(join(w.repo, 'data', 'hatchabot.sqlite'));
      d.exec('DROP TABLE agents; CREATE TABLE hosts (id TEXT, kind TEXT, name TEXT, settings TEXT); CREATE TABLE agents (id TEXT, name TEXT, host_id TEXT, runtime_ref TEXT, image TEXT)');
      d.prepare('INSERT INTO hosts VALUES (?, ?, ?, ?)').run('h-local', 'local', 'This machine', '{}');
      d.prepare('INSERT INTO hosts VALUES (?, ?, ?, ?)').run('h-runner', 'cloud', 'Garage box', JSON.stringify({ dockerHost: 'ssh://garage-box.example.test' }));
      d.prepare('INSERT INTO agents VALUES (?, ?, ?, ?, NULL)').run('11111111-aaaa', 'Meal Planner', 'h-local', 'docker://hatchabot-meal-planner-11111111');
      d.prepare('INSERT INTO agents VALUES (?, ?, ?, ?, NULL)').run('22222222-bbbb', 'Garden Notes', 'h-runner', 'docker://hatchabot-garden-notes-22222222');
      d.close();
    }
    for (const tool of ['podman', 'ssh', 'openclaw']) {
      writeFileSync(join(w.bin, tool), `#!/usr/bin/env bash\necho "${tool} $*" >> ${shellWord(w.log)}\nexit 0\n`, { mode: 0o755 });
    }
    const real = join(dirname(w.repo), 'moved-data');
    mkdirSync(real);
    const db = join(real, 'hatchabot.sqlite');
    renameSync(join(w.repo, 'data', 'hatchabot.sqlite'), db);
    // What SQLite and the server keep beside the file the link leads to.
    writeFileSync(`${db}-wal`, 'made-up wal'); writeFileSync(`${db}-shm`, 'made-up shm'); writeFileSync(`${db}.lock`, '');
    const dir = linkDir(w);
    mkdirSync(dir, { recursive: true });
    const link = join(dir, 'hatchabot.sqlite');
    symlinkSync(db, link);
    writeFileSync(join(w.repo, '.env'), `HATCHABOT_SECRET_KEY=x\nHATCHABOT_DB=${link}\n`);
    return { w, db: join(realpathSync(real), 'hatchabot.sqlite'), link };
  }

  it('HB-1914 keeps the key when the target goes offline just after unlinking the database symlink', () => {
    const { w, db, link } = linkedWorld(w => join(w.repo, 'data'));
    const offline = dirname(db) + '.offline';
    const bytes = readFileSync(db);
    writeFileSync(join(w.bin, 'rm'), `#!/bin/sh
/bin/rm "$@" || exit 1
case "\${2##*/}" in hatchabot.sqlite) /bin/mv ${shellWord(dirname(db))} ${shellWord(offline)} ;; esac
`, { mode: 0o755 });
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stdout).toContain('only the link was removed');
    expect(r.stdout).toContain(`Kept ${w.repo}/.env for the database key`);
    expect(() => lstatSync(link)).toThrow();
    expect(readFileSync(join(offline, 'hatchabot.sqlite'))).toEqual(bytes);
    expect(readFileSync(join(w.repo, '.env'), 'utf8')).toContain('HATCHABOT_SECRET_KEY=x');
  });

  it('a .env that is a link to a file in the data folder: that file, with the key, outlives the data step, kept with the database another disk holds, and removed only after a database that goes (review of HB-1957, point 1)', () => {
    // The database on another disk, data/hatchabot.sqlite a link to it, and
    // .env a link to data/service.env, which holds the key.
    const { w, db, link } = linkedWorld(x => join(x.repo, 'data'));
    const keyFile = join(w.repo, 'data', 'service.env');
    writeFileSync(keyFile, readFileSync(join(w.repo, '.env')));
    rmSync(join(w.repo, '.env')); symlinkSync(join('data', 'service.env'), join(w.repo, '.env'));
    const key = readFileSync(keyFile);
    const dbBytes = readFileSync(db);
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(readFileSync(keyFile)).toEqual(key);
    expect(readFileSync(join(w.repo, '.env'))).toEqual(key);
    expect(readFileSync(db)).toEqual(dbBytes);
    expect(() => lstatSync(link)).toThrow();
    expect(r.stdout).toContain(`kept ${w.repo}/data/service.env for now: it is or holds ${realpathSync(keyFile)}, the file ${w.repo}/.env is, with the database key`);
    expect(r.stdout).toContain(`Kept ${w.repo}/.env for the database key`);
    // A database in the data folder itself goes, and then the key with it, and the folder.
    const plain = purgeWorld();
    dockerShim(plain, VOLS);
    const plainKey = join(plain.repo, 'data', 'service.env');
    writeFileSync(plainKey, readFileSync(join(plain.repo, '.env')));
    rmSync(join(plain.repo, '.env')); symlinkSync(join('data', 'service.env'), join(plain.repo, '.env'));
    const p = run(plain, ['--purge', '--yes']);
    expect(p.status, p.stdout + p.stderr).toBe(0);
    expect(() => lstatSync(join(plain.repo, '.env'))).toThrow();
    expect(existsSync(join(plain.repo, 'data'))).toBe(false);
    expect(p.stdout).toContain(`removed ${realpathSync(plain.repo)}/data/service.env, kept until the database was gone`);
  });

  it('the link goes and the database it leads to is named as kept, never said to be removed, in a folder of Hatchabot\'s or not', () => {
    for (const [where, linkDir] of [
      ['the install\'s data/', (w: ReturnType<typeof world>) => join(w.repo, 'data')],
      ['a folder not Hatchabot\'s', (w: ReturnType<typeof world>) => join(dirname(w.repo), 'household-files')],
    ] as const) {
      const { w, db, link } = linkedWorld(linkDir);
      const r = run(w, ['--purge', '--yes']);
      expect(r.status, where + r.stdout + r.stderr).toBe(1);
      expect(readFileSync(join(w.repo, '.env'), 'utf8')).toContain('HATCHABOT_SECRET_KEY=x');
      expect(r.stdout).toContain(`Kept ${w.repo}/.env`);
      expect((() => { try { lstatSync(link); return true; } catch { return false; } })(), `${where}: the link`).toBe(false);
      for (const f of [db, `${db}-wal`, `${db}-shm`, `${db}.lock`]) expect(existsSync(f), `${where}: ${f}`).toBe(true);
      expect(r.stdout, where).toContain(`kept ${db}, the database ${link} was a link to, and whichever of its -wal, -shm and .lock are beside it: only the link was removed.`);
      expect(r.stdout, where).not.toContain('removed the database');
      expect(r.stdout, where).not.toContain('database are gone');
      expect(r.stdout, where).toContain(`the database it led to is kept, at ${db}.`);
      expect(readFileSync(w.log, 'utf8'), where).not.toMatch(/^(podman|ssh|openclaw) /m);
    }
  });

  it('with a volume left, or an agent left on a runner, the summary still says the database is kept, not gone (review)', () => {
    for (const [what, opts, args, status, says] of [
      ['a volume left', { stuck: true }, ['--purge', '--yes'], 1, 'Its agents and the link to its database are gone (the database it led to is kept, at DB), but these agent volumes are NOT'],
      ['a runner', { runner: true }, ['--purge', '--forget-runners', '--yes'], 1, 'Its agents on this machine, their volumes and the link to its database are gone (the database it led to is kept, at DB). These still run on their runners'],
    ] as const) {
      const { w, db } = linkedWorld((x) => join(x.repo, 'data'), opts);
      const r = run(w, [...args]);
      expect(r.status, what + r.stdout + r.stderr).toBe(status);
      for (const f of [db, `${db}-wal`, `${db}-shm`, `${db}.lock`]) expect(existsSync(f), `${what}: ${f}`).toBe(true);
      expect(r.stdout, what).toContain(says.replace('DB', () => db));
      expect(r.stdout, what).not.toMatch(/and (the )?database are gone/);
      expect(readFileSync(w.log, 'utf8'), what).not.toMatch(/^(podman|ssh|openclaw) /m);
    }
  });
});

describe('scripts/uninstall.sh --purge and a data folder that is a link (HB-1957)', () => {
  /**
   * purgeWorld's database in a folder on another disk, reached through a link
   * that is Hatchabot's data folder: `data` the install's own data/, the
   * default path; `hatchabot-data` a folder of that name beside it, named by
   * HATCHABOT_DB. The service's unit, its CLI launcher and channel are there
   * (refusalFiles), and Docker has the agents' volumes and the recorded context.
   */
  function linkedData(layout: 'data' | 'hatchabot-data') {
    const w = purgeWorld();
    dockerShim(w, `${VOLS}\n"context inspect"*) echo "$5" ;;`);
    writeFileSync(join(w.bin, 'uname'), '#!/bin/sh\necho Linux\n', { mode: 0o755 });
    const real = join(dirname(w.repo), 'other-disk', layout === 'data' ? 'household-files' : 'hatchabot-data');
    mkdirSync(dirname(real));
    renameSync(join(w.repo, 'data'), real);
    const link = layout === 'data' ? join(w.repo, 'data') : join(dirname(w.repo), 'hatchabot-data');
    symlinkSync(real, link);
    if (layout === 'hatchabot-data') {
      mkdirSync(join(w.repo, 'data'));
      writeFileSync(join(w.repo, '.env'), `HATCHABOT_SECRET_KEY=x\nHATCHABOT_DB=${join(link, 'hatchabot.sqlite')}\n`);
    }
    return { w, link, real: realpathSync(real), db: join(link, 'hatchabot.sqlite') };
  }
  const touched = /systemctl --user (stop|disable)|launchctl unload|docker (stop|rm|volume rm|rmi|network rm)|npm unlink/;

  it.each(['data', 'hatchabot-data'] as const)('a %s folder that links elsewhere and holds only this database: refused before anything is stopped or removed, and purged once .env names the database where the link leads', (layout) => {
    const { w, link, real, db } = linkedData(layout);
    const checkFiles = refusalFiles(w, db);
    const bytes = readFileSync(db);
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(2);
    expect(r.stdout).toContain(`The data folder ${link} is a link to ${real}.`);
    expect(r.stdout).toContain('Refusing: nothing was stopped or removed.');
    expect(r.stdout).toContain(`To purge it, name the database where it is: put this line in ${w.repo}/.env`);
    expect(r.stdout.split('\n')).toContain(`    HATCHABOT_DB="${real}/hatchabot.sqlite"`);
    expect(r.stdout).not.toContain('Could not confirm removal');
    checkFiles();
    expect(readFileSync(join(real, 'hatchabot.sqlite'))).toEqual(bytes);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(existsSync(w.log) ? readFileSync(w.log, 'utf8') : '').not.toMatch(touched);
    // As it says: the same database, named where the link leads. The key goes with it.
    writeFileSync(join(w.repo, '.env'), `HATCHABOT_SECRET_KEY=x\nHATCHABOT_DB=${real}/hatchabot.sqlite\n`);
    const again = run(w, ['--purge', '--yes']);
    expect(again.status, again.stdout + again.stderr).toBe(0);
    expect(existsSync(join(real, 'hatchabot.sqlite'))).toBe(false);
    expect(existsSync(join(w.repo, '.env'))).toBe(false);
    expect(readFileSync(w.log, 'utf8')).toMatch(/docker volume rm hatchabot-leaky-11111111-vol/);
  });

  it('a linked data folder another database shares goes on as before: this database goes through the link, the other and the folder stay', () => {
    const { w, real, link } = linkedData('data');
    const other = join(real, 'other.sqlite');
    const d = new Database(other); d.exec("CREATE TABLE settings (k TEXT, v TEXT); INSERT INTO settings VALUES ('household', 'the other made-up one')"); d.close();
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(existsSync(join(real, 'hatchabot.sqlite'))).toBe(false);
    // The link and the other database, read through it, whole (review of HB-1957, point 17).
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    const through = new Database(join(link, 'other.sqlite'), { readonly: true, fileMustExist: true });
    expect(through.prepare('SELECT v FROM settings WHERE k = ?').get('household')).toEqual({ v: 'the other made-up one' });
    through.close();
    expect(r.stdout).toContain(`kept ${w.repo}/data/other.sqlite: another database`);
    expect(existsSync(join(w.repo, '.env'))).toBe(false);
  });

  it('backups inside a linked data folder: without --backups the purge goes on and keeps them; with --backups, which would empty that folder and leave the data folder to go whole, it is refused before anything is touched', () => {
    for (const backups of [false, true]) {
      const { w, real, db } = linkedData('data');
      writeFileSync(join(w.repo, '.env'), `HATCHABOT_SECRET_KEY=x\nHATCHABOT_BACKUP_DIR=${w.repo}/data/backups\n`);
      const set = join(real, 'backups', '2026-10-01', 'backup-status.json');
      mkdirSync(dirname(set), { recursive: true }); writeFileSync(set, '{}');
      const r = run(w, ['--purge', '--yes', ...(backups ? ['--backups'] : [])]);
      if (backups) {
        expect(r.status, r.stdout + r.stderr).toBe(2);
        expect(r.stdout).toContain('Refusing: nothing was stopped or removed.');
        expect(readFileSync(set, 'utf8')).toBe('{}');
        expect(existsSync(db)).toBe(true);
        expect(existsSync(join(w.repo, '.env'))).toBe(true);
        expect(existsSync(w.log) ? readFileSync(w.log, 'utf8') : '').not.toMatch(touched);
      } else {
        expect(r.status, r.stdout + r.stderr).toBe(0);
        expect(r.stdout).toContain(`removed ${w.repo}/data, except backups/`);
        expect(readFileSync(set, 'utf8')).toBe('{}');
        expect(existsSync(join(real, 'hatchabot.sqlite'))).toBe(false);
        expect(existsSync(join(w.repo, '.env'))).toBe(false);
      }
    }
  });

  it('--backups and a backup folder in the linked data folder that its clean-up keeps (another install\'s set, a file of the owner\'s): the purge goes on through the link, as before, and keeps them (review, point 10)', () => {
    for (const keep of ['another install\'s set', 'a file of the owner\'s'] as const) {
      const { w, real } = linkedData('data');
      writeFileSync(join(w.repo, '.env'), `HATCHABOT_SECRET_KEY=x\nHATCHABOT_BACKUP_DIR=${w.repo}/data/backups\n`);
      const mine = join(real, 'backups', '2026-10-01');
      mkdirSync(mine, { recursive: true }); writeFileSync(join(mine, 'backup-status.json'), '{}');
      const kept = keep === 'another install\'s set' ? join(real, 'backups', '2026-10-02', 'backup-status.json') : join(real, 'backups', 'notes.txt');
      mkdirSync(dirname(kept), { recursive: true }); writeFileSync(kept, '{"made-up":true}');
      if (keep === 'another install\'s set') writeFileSync(join(dirname(kept), '.backup-owner'), '0123456789abcdef');
      const r = run(w, ['--purge', '--yes', '--backups']);
      expect(r.status, keep + r.stdout + r.stderr).toBe(0);
      expect(r.stdout, keep).not.toContain('Refusing');
      expect(r.stdout, keep).toContain(`removed ${w.repo}/data, except backups/`);
      expect(readFileSync(kept, 'utf8'), keep).toBe('{"made-up":true}');
      expect(existsSync(mine), keep).toBe(false);
      expect(existsSync(join(real, 'hatchabot.sqlite')), keep).toBe(false);
      expect(existsSync(join(w.repo, '.env')), keep).toBe(false);
    }
  });

  it.skipIf(process.getuid?.() === 0)('a linked data folder whose only other entry is this database\'s own move copies, one file there unreadable: refused before anything is touched, as those copies go first and leave the folder to go whole (review, point 2)', () => {
    const { w, link, real, db } = linkedData('data');
    const checkFiles = refusalFiles(w, db);
    const id = createHash('sha256').update('hatchabot.sqlite').digest('hex').slice(0, 16);
    const archive = join(real, `move-copies-${id}`, 'agent-volume.tar');
    mkdirSync(dirname(archive)); writeFileSync(archive, 'made-up archive'); chmodSync(archive, 0);
    const r = run(w, ['--purge', '--yes']);
    if (existsSync(archive)) chmodSync(archive, 0o600);
    expect(r.status, r.stdout + r.stderr).toBe(2);
    expect(r.stdout).toContain(`The data folder ${link} is a link to ${real}.`);
    expect(r.stdout).toContain('Refusing: nothing was stopped or removed.');
    checkFiles();
    expect(readFileSync(archive, 'utf8')).toBe('made-up archive');
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(existsSync(w.log) ? readFileSync(w.log, 'utf8') : '').not.toMatch(touched);
  });

  it('a linked data folder with no database in it (the disk it is on not mounted): refused, the link kept, nothing touched (review, point 3)', () => {
    const { w, link, real, db } = linkedData('data');
    const checkFiles = refusalFiles(w, db);
    rmSync(join(real, 'hatchabot.sqlite'));
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(2);
    expect(r.stdout).toContain(`The data folder ${link} is a link to ${real}.`);
    expect(r.stdout).toContain(`There is no database at ${db} now (is the disk the link leads to not mounted?)`);
    expect(r.stdout).toContain('Refusing: nothing was stopped or removed.');
    expect(r.stdout).toContain(`If it is gone for good, remove the link yourself (rm '${link}'), then run this again.`);
    checkFiles();
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(existsSync(w.log) ? readFileSync(w.log, 'utf8') : '').not.toMatch(touched);
  });

  it('the advice when the database is a link too, on a drive with a space and a $ in its path: names the database itself, in a line systemd and the launchd job read alike, and the run it advises purges it (review, point 11)', () => {
    const { w, link, real } = linkedData('data');
    const drive = join(dirname(w.repo), 'External Drive', 'vault $HOME');
    mkdirSync(drive, { recursive: true });
    renameSync(join(real, 'hatchabot.sqlite'), join(drive, 'hatchabot.sqlite'));
    symlinkSync(join(drive, 'hatchabot.sqlite'), join(real, 'hatchabot.sqlite'));
    const target = join(realpathSync(drive), 'hatchabot.sqlite');
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(2);
    const line = r.stdout.split('\n').find(l => l.startsWith('    HATCHABOT_DB='))?.trim() ?? '';
    expect(line, r.stdout).not.toBe('');
    expect(r.stdout).toContain('It removes the database there with what SQLite and Hatchabot keep beside it');
    // As the launchd job reads .env: sourced by bash.
    const envFile = join(w.home, 'advised.env');
    writeFileSync(envFile, line + '\n');
    const sourced = childProcess.spawnSync(systemTool('bash'), ['-c', 'set -a; . "$1"; printf %s "$HATCHABOT_DB"', 'advised', envFile], { encoding: 'utf8', env: {} });
    expect(sourced.stdout).toBe(target);
    // The link's removal, as a shell reads it.
    const rmWord = r.stdout.split('\n').find(l => l.includes('The link stays, for you to remove after: rm '))?.split('remove after: rm ')[1] ?? '';
    const word = childProcess.spawnSync(systemTool('bash'), ['-c', `printf %s ${rmWord}`], { encoding: 'utf8', env: {} });
    expect(word.stdout).toBe(link);
    // As the service reads it on Linux (systemd), in the run it advises.
    writeFileSync(join(w.repo, '.env'), `HATCHABOT_SECRET_KEY=x\n${line}\n`);
    const again = run(w, ['--purge', '--yes']);
    expect(again.status, again.stdout + again.stderr).toBe(0);
    expect(existsSync(target)).toBe(false);
    expect(existsSync(join(w.repo, '.env'))).toBe(false);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readFileSync(w.log, 'utf8')).toMatch(/docker volume rm hatchabot-leaky-11111111-vol/);
  });
});

describe('scripts/uninstall.sh refuses a database it cannot read', () => {
  it('a module that is installed but fails to open the database is "unknown", not "no agents"', () => {
    const parent = readerHome('hb-uninstall:temp-'); dirs.push(parent);
    vi.stubEnv('TMPDIR', parent);
    const w = world();
    const { repo, bin, log } = w;
    expect(bin).not.toContain(':');
    expect(realpathSync(bin)).toBe(realpathSync(join(dirname(repo), 'bin')));
    mkdirSync(join(repo, 'node_modules', 'better-sqlite3'), { recursive: true });
    rmSync(join(bin, 'node')); // replace the fixture link, never write through it
    // node that cannot load the native module (a Node major upgrade).
    writeFileSync(join(bin, 'node'), '#!/usr/bin/env bash\necho "NODE_MODULE_VERSION mismatch" >&2\nexit 1\n', { mode: 0o755 });
    for (const args of [['--yes'], ['--purge', '--yes']]) {
      const r = run(w, args);
      expect(r.status, r.stdout + r.stderr).toBe(2);
      expect(r.stdout).toMatch(/Cannot read the database/);
    }
    expect(existsSync(join(repo, 'data', 'hatchabot.sqlite'))).toBe(true);
    expect(existsSync(log)).toBe(false); // nothing stopped, nothing removed
  });
});

describe('scripts/uninstall.sh --purge and the CLI\'s files when .env is a link to one of them (HB-1983)', () => {
  const KEY = 'HATCHABOT_SECRET_KEY=x\nHATCHABOT_URL=http://127.0.0.1:8080\nHATCHABOT_TOKEN=fake-cli-token\n';
  type Where = 'env' | 'env, a link in turn' | 'channel pin' | 'data/channel';
  /**
   * purgeWorld with .env a link to the CLI's file `where` names, which holds
   * the database key. `env, a link in turn`: ~/.config/hatchabot/env is a
   * link to a file of the household's.
   */
  function keyAt(where: Where) {
    const w = purgeWorld();
    const cli = where === 'channel pin' ? join(w.home, '.config/hatchabot/channel')
      : where === 'data/channel' ? join(w.repo, 'data/channel') : join(w.home, '.config/hatchabot/env');
    let keyFile = cli;
    rmSync(cli, { force: true });
    if (where === 'env, a link in turn') {
      keyFile = join(dirname(w.home), 'household-files', 'hatchabot.env');
      mkdirSync(dirname(keyFile)); writeFileSync(keyFile, KEY);
      symlinkSync(keyFile, cli);
    } else writeFileSync(cli, KEY);
    rmSync(join(w.repo, '.env')); symlinkSync(cli, join(w.repo, '.env'));
    return { w, cli, keyFile };
  }
  /** An rm that, asked to unlink the database, first notes in the file it returns whether .env still reads the key. */
  function keyAtDatabaseUnlink(w: ReturnType<typeof world>) {
    const seen = join(dirname(w.home), 'key-at-database-unlink');
    writeFileSync(join(w.bin, 'rm'), `#!/bin/sh
if [ "$1" = -f ] && [ "$2" = ./hatchabot.sqlite ]; then
  if ${shellWord(systemTool('grep'))} -qx HATCHABOT_SECRET_KEY=x ${shellWord(join(w.repo, '.env'))}; then echo read >> ${shellWord(seen)}; else echo lost >> ${shellWord(seen)}; fi
fi
exec ${shellWord(systemTool('rm'))} "$@"
`, { mode: 0o755 });
    return seen;
  }
  const dockerStops = '"volume ls"*) echo "Cannot connect to the Docker daemon. Is the docker daemon running?" >&2; exit 1 ;;';

  it.each<Where>(['env', 'env, a link in turn', 'channel pin', 'data/channel'])('%s: kept through a step after the CLI clean-up that fails, still read by .env when the database is unlinked, and unlinked after it (review, point 15)', (where) => {
    const { w, cli, keyFile } = keyAt(where);
    dockerShim(w, dockerStops);
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stdout).toContain('Docker stopped answering part-way');
    expect(r.stdout).toContain(`for now: it ${where === 'env, a link in turn' ? 'leads to' : 'is'} ${realpathSync(keyFile)}, the file ${w.repo}/.env is, with the database key`);
    expect(lstatSync(cli).isSymbolicLink()).toBe(where === 'env, a link in turn');
    expect(readFileSync(join(w.repo, '.env'), 'utf8')).toBe(KEY);
    expect(existsSync(join(w.repo, 'data', 'hatchabot.sqlite'))).toBe(true);
    // Docker back: .env reads the key as the database goes, then .env and the CLI's file go.
    dockerShim(w, VOLS);
    const seen = keyAtDatabaseUnlink(w);
    const cliDir = realpathSync(dirname(cli));
    const again = run(w, ['--purge', '--yes']);
    expect(again.status, again.stdout + again.stderr).toBe(0);
    expect(readFileSync(seen, 'utf8')).toBe('read\n');
    expect(existsSync(join(w.repo, 'data', 'hatchabot.sqlite'))).toBe(false);
    for (const f of [join(w.repo, '.env'), cli]) expect(() => lstatSync(f), f).toThrow();
    expect(again.stdout).toContain(`removed ${cliDir}/${basename(cli)}, kept until the database was gone`);
    // The household's file it led to is not the purge's: only the link to it went.
    if (where === 'env, a link in turn') expect(readFileSync(keyFile, 'utf8')).toBe(KEY);
  });

  it('~/.config/hatchabot a link to a folder whose name ends in a line break: the key there goes, and the entry of that name in the folder beside it, named without the line break, stays (review, point 1)', () => {
    const w = purgeWorld();
    dockerShim(w, VOLS);
    const real = join(dirname(w.home), 'settings\n'), beside = join(dirname(w.home), 'settings');
    mkdirSync(real); writeFileSync(join(real, 'env'), KEY);
    mkdirSync(join(beside, 'env'), { recursive: true }); writeFileSync(join(beside, 'env', 'keep.txt'), 'made-up sentinel');
    rmSync(join(w.home, '.config/hatchabot'), { recursive: true });
    symlinkSync(real, join(w.home, '.config/hatchabot'));
    rmSync(join(w.repo, '.env')); symlinkSync(join(w.home, '.config/hatchabot/env'), join(w.repo, '.env'));
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain(`for now: it is ${realpathSync(real)}/env, the file`);
    expect(existsSync(join(real, 'env'))).toBe(false);
    expect(readFileSync(join(beside, 'env', 'keep.txt'), 'utf8')).toBe('made-up sentinel');
  });

  it('the key in a folder of the data folder whose name ends in a line break, with the database kept (only its link goes): the folder is still known to hold the key, and stays (review, point 1)', () => {
    const w = purgeWorld();
    dockerShim(w, VOLS);
    const db = join(dirname(w.repo), 'moved-data', 'hatchabot.sqlite');
    mkdirSync(dirname(db)); renameSync(join(w.repo, 'data', 'hatchabot.sqlite'), db);
    symlinkSync(db, join(w.repo, 'data', 'hatchabot.sqlite'));
    const keys = join(w.repo, 'data', 'keys\n');
    mkdirSync(keys); writeFileSync(join(keys, 'hatchabot.env'), KEY);
    rmSync(join(w.repo, '.env')); symlinkSync(join(keys, 'hatchabot.env'), join(w.repo, '.env'));
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stdout).toContain('only the link was removed');
    expect(existsSync(db)).toBe(true);
    expect(readFileSync(join(w.repo, '.env'), 'utf8')).toBe(KEY);
  });

  /** purgeWorld whose backup folder (~/hatchabot-backups, a link) is the folder `name` beside its install, with a set there holding the key .env is a link to. */
  function keyInBackupSet(name: string) {
    const w = purgeWorld();
    dockerShim(w, VOLS);
    const folder = join(dirname(w.repo), name);
    const set = join(folder, '2026-12-01');
    mkdirSync(set, { recursive: true });
    writeFileSync(join(set, 'backup-status.json'), '{}'); writeFileSync(join(set, 'secret-key.env'), KEY);
    symlinkSync(folder, join(w.home, 'hatchabot-backups'));
    rmSync(join(w.repo, '.env')); symlinkSync(join(set, 'secret-key.env'), join(w.repo, '.env'));
    return { w, set };
  }

  it('a backup folder whose name ends in a line break, with the key in one of its sets: the set goes once the database has, and the set of that name in the folder beside it stays (release review of wave 6)', () => {
    const { w, set } = keyInBackupSet('backups\n');
    const beside = join(dirname(w.repo), 'backups', '2026-12-01');
    mkdirSync(beside, { recursive: true }); writeFileSync(join(beside, 'keep.txt'), 'made-up sentinel');
    const real = realpathSync(set);
    const r = run(w, ['--purge', '--backups', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain(`removed ${real}, kept until the database was gone`);
    expect(existsSync(set)).toBe(false);
    expect(readFileSync(join(beside, 'keep.txt'), 'utf8')).toBe('made-up sentinel');
  });

  it('a kept set whose folder is not the one its path leads to by the end (the backup folder\'s link moved): said, kept, and the purge ends 1 (release review of wave 6)', () => {
    const { w, set } = keyInBackupSet('backups-a');
    const other = join(dirname(w.repo), 'backups-b', '2026-12-01');
    mkdirSync(other, { recursive: true }); writeFileSync(join(other, 'keep.txt'), 'made-up sentinel');
    // The link moves while the data folder is emptied, after the backup step.
    writeFileSync(join(w.repo, 'data', 'extra.txt'), 'made-up');
    writeFileSync(join(w.bin, 'rm'), `#!/bin/sh
if [ "$1" = -rf ] && [ "$2" = ./extra.txt ]; then ${shellWord(systemTool('ln'))} -sfn ${shellWord(dirname(other))} ${shellWord(join(w.home, 'hatchabot-backups'))}; fi
exec ${shellWord(systemTool('rm'))} "$@"
`, { mode: 0o755 });
    const r = run(w, ['--purge', '--backups', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stdout).toContain(`kept ${w.home}/hatchabot-backups/2026-12-01: the folder it was kept in is not the one it is in now, or could not be read, so it was not removed`);
    expect(readFileSync(join(set, 'secret-key.env'), 'utf8')).toBe(KEY);
    expect(readFileSync(join(other, 'keep.txt'), 'utf8')).toBe('made-up sentinel');
  });

  it('by unlink only: a folder at one of its names is said and not entered, there at the start or put in place of the kept file during the run (review, point 2)', () => {
    const a = purgeWorld();
    dockerShim(a, VOLS);
    const folder = join(a.home, '.config/hatchabot/env');
    rmSync(folder); mkdirSync(folder); writeFileSync(join(folder, 'keep.txt'), 'made-up sentinel');
    const r = run(a, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain(`kept ${folder}: it is a folder, not the file the hatchabot command keeps there, and it was not entered`);
    expect(readFileSync(join(folder, 'keep.txt'), 'utf8')).toBe('made-up sentinel');
    // A settings sync puts a folder where the kept key file was while Docker cleans up.
    const { w, cli } = keyAt('env');
    const swap = `${shellWord(systemTool('rm'))} -f ${shellWord(cli)}; ${shellWord(systemTool('mkdir'))} ${shellWord(cli)}; echo made-up > ${shellWord(join(cli, 'keep.txt'))}`;
    dockerShim(w, `"volume rm"*) [ -d ${shellWord(cli)} ] || { ${swap}; } ;;\n${VOLS}`);
    const cliDir = realpathSync(dirname(cli));
    const s = run(w, ['--purge', '--yes']);
    expect(s.status, s.stdout + s.stderr).toBe(1);
    expect(s.stdout).toContain(`kept ${cliDir}/env: a folder is there now, not the file that was kept, and it was not entered`);
    expect(readFileSync(join(cli, 'keep.txt'), 'utf8')).toBe('made-up\n');
    expect(existsSync(join(w.repo, 'data', 'hatchabot.sqlite'))).toBe(false);
  });

  it('a run that finds no database keeps the key and what was kept for it, names the key file and ends 1; a link of the CLI\'s that leads nowhere is unlinked (review, point 10)', () => {
    // The state a purge cut off just after its database unlink leaves.
    const { w, cli } = keyAt('env');
    rmSync(join(w.repo, 'data', 'hatchabot.sqlite'));
    dockerShim(w, VOLS);
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stdout).toContain(`Kept the database key, ${realpathSync(cli)} (the file ${w.repo}/.env is), and what was kept for it above: no database was found at ${w.repo}/data/hatchabot.sqlite`);
    expect(readFileSync(cli, 'utf8')).toBe(KEY);
    expect(readFileSync(join(w.repo, '.env'), 'utf8')).toBe(KEY);
    const d = purgeWorld();
    dockerShim(d, VOLS);
    const dangling = join(d.home, '.config/hatchabot/env');
    rmSync(dangling); symlinkSync(join(dirname(d.home), 'gone', 'hatchabot.env'), dangling);
    const g = run(d, ['--purge', '--yes']);
    expect(g.status, g.stdout + g.stderr).toBe(0);
    expect(g.stdout).toContain('removed ~/.config/hatchabot/env');
    expect(() => lstatSync(dangling)).toThrow();
  });
});

describe('scripts/uninstall.sh gives each command it prints with a path as one shell word: pasted, it runs on that path and nothing else (HB-1986)', () => {
  /** A quote, $HOME, double quotes, a backtick and a literal backslash before a t. */
  const ODD = `it's $HOME "q" \`echo\` back\\tslash`;
  /** world() with its install folder (`repo`) or its HOME (`home`) moved to a name with `odd` in it. */
  function oddWorld(which: 'repo' | 'home', odd = ODD, w = world()) {
    const moved = join(dirname(w[which]), `${which} ${odd}`);
    renameSync(w[which], moved);
    return which === 'repo' ? { ...w, repo: moved } : { ...w, home: moved };
  }
  /** The script run by bash with xpg_echo on, where echo reads a backslash in its text as an escape (review, point 14). */
  const runXpg = (w: ReturnType<typeof world>, args: string[]) =>
    childProcess.spawnSync('bash', ['-O', 'xpg_echo', join(w.repo, 'scripts', 'uninstall.sh'), ...args], {
      cwd: w.home, encoding: 'utf8', env: scriptEnv(w.home, w.path, { TMPDIR: w.home }),
    });
  /**
   * `command` pasted into bash in the fixture's HOME and working folder, with
   * a PATH of only shims (rm, launchctl, and `stubs` by path) that note each
   * call: its status, its output, and each call as [name, count, ...arguments].
   */
  function pasted(w: ReturnType<typeof world>, command: string, stubs: string[] = []) {
    const root = mkdtempSync(join(dirname(w.repo), 'paste-'));
    const bin = fixtureBin(root, dirs);
    const log = join(root, 'calls');
    const shim = (name: string) => `#!${systemTool('bash')}\n{ printf '%s\\0%s\\0' ${shellWord(name)} "$#"; for a in "$@"; do printf '%s\\0' "$a"; done; } >> ${shellWord(log)}\n`;
    for (const name of ['rm', 'launchctl']) writeFileSync(join(bin, name), shim(name), { mode: 0o755 });
    for (const stub of stubs) writeFileSync(stub, shim(stub), { mode: 0o755 });
    const r = childProcess.spawnSync(systemTool('bash'), ['-c', command], { cwd: w.home, encoding: 'utf8', env: scriptEnv(w.home, bin, { TMPDIR: w.home }) });
    const words = existsSync(log) ? readFileSync(log, 'utf8').split('\0') : [];
    const calls: string[][] = [];
    for (let i = 0; i + 1 < words.length;) {
      const n = Number(words[i + 1]);
      calls.push(words.slice(i, i + 2 + n));
      i += 2 + n;
    }
    return { status: r.status, stdout: r.stdout, stderr: r.stderr, calls };
  }

  it('the closing "remove the clone" command, after a purge that left nothing in the clone', () => {
    // No database and no .env: node, which loads no module from a folder whose
    // path has a backslash (ERR_INVALID_MODULE_SPECIFIER), is not needed here.
    const w = oddWorld('repo');
    rmSync(join(w.repo, 'data', 'hatchabot.sqlite')); rmSync(join(w.repo, '.env'));
    const r = runXpg(w, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    const prefix = 'The clone itself is untouched. To remove it:  ';
    const command = r.stdout.split('\n').find(l => l.startsWith(prefix))?.slice(prefix.length) ?? '';
    expect(command, r.stdout).not.toBe('');
    const p = pasted(w, command);
    expect(p.status, p.stderr).toBe(0);
    expect(p.calls).toEqual([['rm', '2', '-rf', w.repo]]);
  });

  it('no command to remove the clone while it keeps .env, the key, or the database: after an uninstall, and after a purge that found no database (review, point 9)', () => {
    const w = world();
    const r = run(w, ['--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).not.toContain('To remove it:');
    expect(r.stdout).toContain(`The clone itself is untouched, and keeps what this run kept: ${w.repo}/.env and ${w.repo}/data/hatchabot.sqlite. Keep it while that may be needed.`);
    const v = world();
    rmSync(join(v.repo, 'data', 'hatchabot.sqlite'));
    const s = run(v, ['--purge', '--yes']);
    expect(s.status, s.stdout + s.stderr).toBe(0);
    expect(s.stdout).not.toContain('To remove it:');
    expect(s.stdout).toContain(`The clone itself is untouched, and keeps what this run kept: ${v.repo}/.env. Keep it while that may be needed.`);
  });

  it('run from a clone the service does not run: the two commands its refusal gives', () => {
    const w = oddWorld('repo');
    // A clone with nothing of its own to keep: one with a .env or a database is given no rm -rf (HB-2009 part 5).
    rmSync(join(w.repo, '.env')); rmSync(join(w.repo, 'data', 'hatchabot.sqlite'));
    writeFileSync(join(w.bin, 'uname'), '#!/bin/sh\necho Linux\n', { mode: 0o755 });
    const prod = join(dirname(w.repo), `prod ${ODD}`); mkdirSync(join(prod, 'data'), { recursive: true }); mkdirSync(join(prod, 'scripts'));
    writeFileSync(join(prod, '.env'), 'HATCHABOT_SECRET_KEY=y\n');
    mkdirSync(join(w.home, '.config', 'systemd', 'user'), { recursive: true });
    writeFileSync(join(w.home, '.config', 'systemd', 'user', 'hatchabot.service'), `[Service]\nWorkingDirectory=${prod}\n`);
    const r = runXpg(w, ['--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(2);
    expect(existsSync(w.log)).toBe(false);
    const runs = /^ {2}To remove the install the service runs: {2}(.*) {3}\(or add --installed here\)$/m.exec(r.stdout)?.[1] ?? '';
    const clone = /^ {2}To remove only this clone: +(rm -rf .*) {3}\(it has no service of its own\)$/m.exec(r.stdout)?.[1] ?? '';
    const script = join(prod, 'scripts', 'uninstall.sh');
    const p = pasted(w, runs, [script]);
    expect(p.status, r.stdout + p.stderr).toBe(0);
    expect(p.calls).toEqual([[script, '0']]);
    const q = pasted(w, clone);
    expect(q.status, r.stdout + q.stderr).toBe(0);
    expect(q.calls).toEqual([['rm', '2', '-rf', w.repo]]);
  });

  it('on a Mac, a job that names no single checkout, in a HOME whose path has a line break: the commands to unload and remove it', () => {
    const w = oddWorld('home', `${ODD}\nline two`);
    macPlistTools(w);
    const plist = join(w.home, 'Library/LaunchAgents/com.hatchabot.control-plane.plist');
    mkdirSync(dirname(plist), { recursive: true }); writeFileSync(plist, '<plist>');
    const r = runXpg(w, ['--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(2);
    const command = /unload and remove it \((launchctl unload [\s\S]*?)\), then run this again\./.exec(r.stderr)?.[1] ?? '';
    const p = pasted(w, command);
    expect(p.status, r.stderr + p.stderr).toBe(0);
    expect(p.calls).toEqual([['launchctl', '2', 'unload', plist], ['rm', '1', plist]]);
    expect(existsSync(plist)).toBe(true);
  });

  it('a data folder that is a link: the HATCHABOT_DB line, as a shell reads it, and the rm of the link it gives (review, point 14)', () => {
    const w = oddWorld('repo', ODD, purgeWorld());
    writeFileSync(join(w.bin, 'uname'), '#!/bin/sh\necho Linux\n', { mode: 0o755 });
    const real = join(dirname(w.repo), `other disk ${ODD}`);
    renameSync(join(w.repo, 'data'), real); symlinkSync(real, join(w.repo, 'data'));
    const r = runXpg(w, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(2);
    const line = r.stdout.split('\n').find(l => l.startsWith('    HATCHABOT_DB='))?.trim() ?? '';
    const envFile = join(dirname(w.repo), 'advised.env');
    writeFileSync(envFile, line + '\n');
    const sourced = pasted(w, `set -a; . ${shellWord(envFile)}; printf %s "$HATCHABOT_DB"`);
    expect(sourced.stdout, r.stdout).toBe(join(realpathSync(real), 'hatchabot.sqlite'));
    const command = /The link stays, for you to remove after: (rm .*)$/m.exec(r.stdout)?.[1] ?? '';
    const p = pasted(w, command);
    expect(p.status, r.stdout + p.stderr).toBe(0);
    expect(p.calls).toEqual([['rm', '1', join(w.repo, 'data')]]);
  });

  it('the HATCHABOT_DB line its refusal gives for a database named only in the shell, with .env and without, as a shell reads it from .env (release review of wave 6)', () => {
    const w = purgeWorld();
    dockerShim(w, VOLS);
    const elsewhere = join(dirname(w.repo), `by hand ${ODD}`); mkdirSync(elsewhere);
    const db = join(elsewhere, 'hb.sqlite');
    renameSync(join(w.repo, 'data', 'hatchabot.sqlite'), db);
    writeFileSync(join(w.repo, '.env'), 'HATCHABOT_SECRET_KEY=x\n');
    const envFile = join(dirname(w.repo), 'advised.env');
    const readBack = (out: string, before: string, after: string) => {
      const line = out.split('\n').find(l => l.includes(before)) ?? '';
      writeFileSync(envFile, line.slice(line.indexOf(before) + before.length, line.indexOf(after)) + '\n');
      return pasted(w, `set -a; . ${shellWord(envFile)}; printf %s "$HATCHABOT_DB"`).stdout;
    };
    const r = run(w, ['--purge', '--yes'], { HATCHABOT_DB: db });
    expect(r.status, r.stdout + r.stderr).toBe(2);
    expect(readBack(r.stdout, 'add the line ', ` to ${w.repo}/.env`), r.stdout).toBe(db);
    rmSync(join(w.repo, '.env'));
    const bare = run(w, ['--purge', '--yes'], { HATCHABOT_DB: db });
    expect(bare.status, bare.stdout + bare.stderr).toBe(2);
    expect(readBack(bare.stdout, 'put the line ', ` in ${w.repo}/.env`), bare.stdout).toBe(db);
  });

  it('a checkout whose path has a line break is refused before anything, so no command names it', () => {
    const w = oddWorld('repo', 'line\nbreak');
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(2);
    expect(r.stderr).toContain('The checkout path contains a newline. Nothing was removed.');
    expect(existsSync(w.log)).toBe(false);
  });
});

describe('scripts/uninstall.sh --purge keeps the key by what it is, and every entry on the way to it (HB-2010)', () => {
  const KEY = 'HATCHABOT_SECRET_KEY=x\nHATCHABOT_URL=http://127.0.0.1:8080\nHATCHABOT_TOKEN=fake-cli-token\n';
  const dockerStops = '"volume ls"*) echo "Cannot connect to the Docker daemon. Is the docker daemon running?" >&2; exit 1 ;;';
  const touched = (w: ReturnType<typeof world>) => existsSync(w.log) ? readFileSync(w.log, 'utf8') : '';
  /** purgeWorld whose database is a link in data/ to its file on another disk, which a purge keeps (only the link goes). */
  function linkedDb() {
    const w = purgeWorld();
    dockerShim(w, VOLS);
    const moved = join(dirname(w.repo), 'moved-data', 'hatchabot.sqlite');
    mkdirSync(dirname(moved)); renameSync(join(w.repo, 'data', 'hatchabot.sqlite'), moved);
    symlinkSync(moved, join(w.repo, 'data', 'hatchabot.sqlite'));
    return { w, moved };
  }

  it('the CLI\'s env and the file .env leads to are one file by two names (on a Mac volume, a name in another case; here, a second link of the same file): kept through a step that fails, unlinked once the database is gone', () => {
    const w = purgeWorld();
    const cli = join(w.home, '.config/hatchabot/env');
    writeFileSync(cli, KEY);
    const other = join(w.home, '.config/hatchabot/ENV');
    try { linkSync(cli, other); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; } // case-insensitive: ENV is env already
    rmSync(join(w.repo, '.env')); symlinkSync(other, join(w.repo, '.env'));
    dockerShim(w, dockerStops);
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stdout).toContain('Docker stopped answering part-way');
    expect(readFileSync(cli, 'utf8')).toBe(KEY);
    expect(r.stdout).toContain(`kept ~/.config/hatchabot/env for now: it is ${realpathSync(dirname(other))}/ENV, the file ${w.repo}/.env is`);
    dockerShim(w, VOLS);
    const again = run(w, ['--purge', '--yes']);
    expect(again.status, again.stdout + again.stderr).toBe(0);
    expect(existsSync(join(w.repo, 'data', 'hatchabot.sqlite'))).toBe(false);
    expect(() => lstatSync(cli)).toThrow();
  });

  it('the CLI\'s env and the file .env leads to are one file under an unrelated name: kept through a step that fails, unlinked once the database is gone, the other name kept (review of S79, point 19)', () => {
    const w = purgeWorld();
    const cli = join(w.home, '.config/hatchabot/env');
    writeFileSync(cli, KEY);
    const keys = join(w.home, 'keys'); mkdirSync(keys);
    const other = join(keys, 'settings-copy');
    linkSync(cli, other);
    rmSync(join(w.repo, '.env')); symlinkSync(other, join(w.repo, '.env'));
    dockerShim(w, dockerStops);
    const r = run(w, ['--purge', '--yes']);
    expect(readFileSync(cli, 'utf8'), r.stdout + r.stderr).toBe(KEY);
    expect(r.status).toBe(1);
    dockerShim(w, VOLS);
    const again = run(w, ['--purge', '--yes']);
    expect(again.status, again.stdout + again.stderr).toBe(0);
    expect(() => lstatSync(cli)).toThrow();
    expect(readFileSync(other, 'utf8')).toBe(KEY); // not a file of the CLI's: the purge does not take it
  });

  it('on a volume that tells case apart, ~/.config/hatchabot/ENV, the file .env leads to, is not the CLI\'s env: env goes with the CLI clean-up, ENV stays (review of S79, point 19)', (ctx) => {
    const w = purgeWorld();
    const cli = join(w.home, '.config/hatchabot/env'), upper = join(w.home, '.config/hatchabot/ENV');
    writeFileSync(cli, 'HATCHABOT_URL=http://127.0.0.1:8080\nHATCHABOT_TOKEN=fake-cli-token\n');
    writeFileSync(upper, KEY);
    if (readFileSync(cli, 'utf8') === KEY) ctx.skip(); // a volume that ignores case: ENV is env (the test above)
    rmSync(join(w.repo, '.env')); symlinkSync(upper, join(w.repo, '.env'));
    dockerShim(w, dockerStops);
    const r = run(w, ['--purge', '--yes']);
    expect(() => lstatSync(cli), r.stdout + r.stderr).toThrow();
    expect(readFileSync(upper, 'utf8')).toBe(KEY);
    expect(r.status).toBe(1);
    dockerShim(w, VOLS);
    const again = run(w, ['--purge', '--yes']);
    expect(again.status, again.stdout + again.stderr).toBe(0);
    expect(readFileSync(upper, 'utf8')).toBe(KEY);
  });

  it('a link on the way from .env that readlink cannot read, while .env itself leads to a file: the purge stops before the service, the CLI\'s files, the database or Docker are touched (review of S79, point 20)', () => {
    const w = purgeWorld();
    dockerShim(w, VOLS);
    const cli = join(w.home, '.config/hatchabot/env');
    writeFileSync(cli, KEY);
    symlinkSync(dirname(cli), join(w.repo, 'data', 'config'));
    rmSync(join(w.repo, '.env')); symlinkSync(join('data', 'config', 'env'), join(w.repo, '.env'));
    writeFileSync(join(w.bin, 'readlink'), `#!/bin/sh\ncase "$*" in */data/config) echo "readlink: Input/output error" >&2; exit 1 ;; esac\nexec ${shellWord(systemTool('readlink'))} "$@"\n`, { mode: 0o755 });
    const pin = join(w.home, '.config/hatchabot/channel');
    const r = run(w, ['--purge', '--yes']);
    expect(touched(w), r.stdout + r.stderr).not.toMatch(/systemctl|docker (stop|rm|volume rm|rmi|network rm)/);
    expect(readFileSync(cli, 'utf8')).toBe(KEY);
    expect(readFileSync(pin, 'utf8')).toBe('stable\n');
    expect(existsSync(join(w.repo, 'data', 'hatchabot.sqlite'))).toBe(true);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain(`Cannot follow ${w.repo}/.env to the file it is, every link on the way`);
  });

  it.each(['a link in a folder of the data folder', 'a link to a folder, in the data folder'])('%s on the way from .env to the key stays while the database it opens stays', (how) => {
    const { w, moved } = linkedDb();
    const cli = join(w.home, '.config/hatchabot/env');
    writeFileSync(cli, KEY);
    if (how === 'a link in a folder of the data folder') {
      mkdirSync(join(w.repo, 'data', 'config'));
      symlinkSync(cli, join(w.repo, 'data', 'config', 'env'));  // .env → data/config/env → ~/.config/hatchabot/env
    } else symlinkSync(dirname(cli), join(w.repo, 'data', 'config')); // .env → data/config/env, data/config → ~/.config/hatchabot
    rmSync(join(w.repo, '.env')); symlinkSync(join('data', 'config', 'env'), join(w.repo, '.env'));
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stdout).toContain('only the link was removed');
    expect(readFileSync(join(w.repo, '.env'), 'utf8')).toBe(KEY);
    expect(r.stdout).toContain(`kept ${w.repo}/data/config for now:`);
    expect(existsSync(moved)).toBe(true);
  });

  it('a file by a schema copy\'s name that is the key: the single unlinks beside the database go by the key rule, and the database a link led to keeps its key', () => {
    const w = purgeWorld();
    dockerShim(w, VOLS);
    const shared = join(dirname(w.repo), 'shared'); mkdirSync(shared);
    const moved = join(dirname(w.repo), 'moved-data', 'one.sqlite');
    mkdirSync(dirname(moved)); renameSync(join(w.repo, 'data', 'hatchabot.sqlite'), moved);
    const link = join(shared, 'one.sqlite'); symlinkSync(moved, link);
    const keyFile = `${link}.from-settings`;
    writeFileSync(keyFile, `${KEY}HATCHABOT_DB=${link}\n`);
    const cli = join(w.home, '.config/hatchabot/env');
    rmSync(cli); symlinkSync(keyFile, cli); // the CLI's settings link leads to it
    rmSync(join(w.repo, '.env')); symlinkSync(cli, join(w.repo, '.env'));
    writeFileSync(`${link}-wal`, 'made-up wal');
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stdout).toContain(`kept ${keyFile} for now: it is ${realpathSync(keyFile)}, the file ${w.repo}/.env is`);
    expect(existsSync(`${link}-wal`)).toBe(false);
    expect(readFileSync(join(w.repo, '.env'), 'utf8')).toContain('HATCHABOT_SECRET_KEY=x');
    expect(existsSync(moved)).toBe(true);
  });

  it('a database at data/channel is this install\'s database, never removed by the CLI clean-up as its channel: it outlives a step that fails, and goes with the data once Docker answers', () => {
    const w = purgeWorld();
    renameSync(join(w.repo, 'data', 'hatchabot.sqlite'), join(w.repo, 'data', 'channel'));
    writeFileSync(join(w.repo, '.env'), 'HATCHABOT_SECRET_KEY=x\nHATCHABOT_DB=data/channel\n');
    dockerShim(w, dockerStops);
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stdout).toContain('Docker stopped answering part-way');
    expect(existsSync(join(w.repo, 'data', 'channel'))).toBe(true);
    expect(r.stdout).not.toContain('removed this install\'s channel');
    expect(r.stdout).toContain(`kept this install's channel (${w.repo}/data/channel): it is this install's database`);
    dockerShim(w, VOLS);
    const again = run(w, ['--purge', '--yes']);
    expect(again.status, again.stdout + again.stderr).toBe(0);
    expect(existsSync(join(w.repo, 'data'))).toBe(false);
    expect(existsSync(join(w.repo, '.env'))).toBe(false);
  });

  it.each<[string, string, string]>([
    ['data/pivot/../key.env, the database kept', 'data/pivot/../key.env', 'kept'],
    ['data/pivot/../key.env, the database removed', 'data/pivot/../key.env', 'removed'],
    ['data/../settings.env, the database kept', 'data/../settings.env', 'kept'],
    ['data/../settings.env, the database removed', 'data/../settings.env', 'removed'],
  ])('a .env that leads through a folder a .. then leaves (%s): the folder stays while the key does, and goes after it (review of S79, point 9)', (_how, target, db) => {
    const { w, moved } = db === 'kept' ? linkedDb() : { w: purgeWorld(), moved: '' };
    if (db === 'removed') dockerShim(w, VOLS);
    if (target.includes('pivot')) mkdirSync(join(w.repo, 'data', 'pivot'));
    const keyFile = join(w.repo, target.includes('pivot') ? join('data', 'key.env') : 'settings.env');
    writeFileSync(keyFile, KEY);
    rmSync(join(w.repo, '.env')); symlinkSync(target, join(w.repo, '.env')); // the link's text as it is, not joined: join would take the .. out
    const r = run(w, ['--purge', '--yes']);
    if (db === 'kept') {
      expect(readFileSync(join(w.repo, '.env'), 'utf8'), r.stdout + r.stderr).toBe(KEY);
      expect(existsSync(moved)).toBe(true);
      expect(r.status).toBe(1);
    } else {
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(() => lstatSync(join(w.repo, '.env'))).toThrow();
      expect(existsSync(join(w.repo, 'data'))).toBe(false);
      if (!target.includes('pivot')) expect(readFileSync(keyFile, 'utf8')).toBe(KEY); // outside the data folder: not the purge's to take
    }
  });

  it.each<[string, 'removed' | 'kept']>([
    ['hatchabot.sqlite.from-settings', 'removed'], ['hatchabot.sqlite.rolled-back', 'removed'],
    ['hatchabot.sqlite.from-settings', 'kept'], ['hatchabot.sqlite.rolled-back', 'kept'],
  ])('%s beside the database, a link to the folder the key is in, the database %s: the link stays with it, or goes after it (review of S79, point 16)', (name, db) => {
    const { w, moved } = db === 'kept' ? linkedDb() : { w: purgeWorld(), moved: '' };
    if (db === 'removed') dockerShim(w, VOLS);
    new Database(join(w.repo, 'data', 'other.sqlite')).close(); // another database keeps the folder: the files beside this one go one by one (rm_db)
    const keys = join(dirname(w.repo), 'keys'); mkdirSync(keys);
    writeFileSync(join(keys, 'hatchabot.env'), KEY);
    const link = join(w.repo, 'data', name);
    symlinkSync(keys, link);
    rmSync(join(w.repo, '.env')); symlinkSync(join(link, 'hatchabot.env'), join(w.repo, '.env'));
    const r = run(w, ['--purge', '--yes']);
    expect(readFileSync(join(keys, 'hatchabot.env'), 'utf8'), r.stdout + r.stderr).toBe(KEY);
    if (db === 'kept') {
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      expect(readFileSync(join(w.repo, '.env'), 'utf8')).toBe(KEY);
      expect(existsSync(moved)).toBe(true);
      expect(r.status).toBe(1);
    } else {
      expect(() => lstatSync(link)).toThrow();
      expect(() => lstatSync(join(w.repo, '.env'))).toThrow();
      expect(existsSync(join(w.repo, 'data', 'other.sqlite'))).toBe(true);
      expect(r.stdout).toContain(`removed ${realpathSync(join(w.repo, 'data'))}/${name}, kept until the database was gone`);
      expect(r.status).toBe(0);
    }
  });

  it('a delete rm fails at, by any status (2 here, which read as kept), is said and ends 1: the unit file, this install\'s launcher, a file beside the database, an entry of the data folder (review of S79, point 17)', () => {
    const w = purgeWorld();
    dockerShim(w, VOLS);
    const unit = join(w.home, '.config/systemd/user/hatchabot.service');
    mkdirSync(dirname(unit), { recursive: true }); writeFileSync(unit, `[Service]\nWorkingDirectory=${w.repo}\n`);
    const bin = join(w.home, '.local', 'bin'); mkdirSync(bin, { recursive: true });
    const here = w.repo.replace(/[\\"$`]/g, (c) => '\\' + c);
    const launcher = join(bin, 'hatchabot');
    writeFileSync(launcher, `#!/usr/bin/env bash\n# Hatchabot (hatchabot) — written by scripts/link-cli.sh\nexec "${here}/.node/bin/node" "${here}/bin/hatchabot.mjs" "$@"\n`, { mode: 0o755 });
    // Another database in the data folder keeps it, so the -wal goes by rm_db's unlink; one in a folder of it, by the sweep's rm -rf.
    const other = join(w.repo, 'data', 'other.sqlite'); new Database(other).close();
    writeFileSync(join(w.repo, 'data', 'hatchabot.sqlite-wal'), 'made-up wal');
    writeFileSync(join(w.bin, 'rm'), `#!/bin/sh
case "$*" in
  *hatchabot.service) exit 1 ;;
  *.local/bin/hatchabot) exit 1 ;;
  *hatchabot.sqlite-wal) exit 2 ;;
esac
exec ${shellWord(systemTool('rm'))} "$@"
`, { mode: 0o755 });
    const r = run(w, ['--purge', '--yes']);
    expect(existsSync(join(w.repo, 'data', 'hatchabot.sqlite-wal')), r.stdout + r.stderr).toBe(true);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain(`could NOT remove the unit file ${unit}`);
    expect(r.stdout).toContain(`could NOT remove hatchabot (${launcher})`);
    expect(r.stdout).toContain(`could NOT remove ${w.repo}/data/hatchabot.sqlite-wal`);
    expect(r.stdout).toContain('But some of its files could not be removed');
    expect(existsSync(other)).toBe(true);
  });

  it('…and in a data folder that goes whole, an entry rm -rf ends 2 at is said, not taken for one kept for the key, and the run ends 1 (review of S79, point 17)', () => {
    const w = purgeWorld();
    dockerShim(w, VOLS);
    const stuck = join(w.repo, 'data', 'imports'); mkdirSync(stuck); writeFileSync(join(stuck, 'notes.txt'), 'made-up notes');
    writeFileSync(join(w.bin, 'rm'), `#!/bin/sh
case "$*" in *imports) exit 2 ;; esac
exec ${shellWord(systemTool('rm'))} "$@"
`, { mode: 0o755 });
    const r = run(w, ['--purge', '--yes']);
    expect(existsSync(join(stuck, 'notes.txt')), r.stdout + r.stderr).toBe(true);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain(`could NOT remove all of ${w.repo}/data/imports`);
    expect(r.stdout).toContain('But some of its files could not be removed');
  });

  it.each(['the file the database\'s link leads to', 'a second hard link of the database'])('the CLI\'s channel pin is %s: refused before anything is stopped, and the database outlives the run after it too (review of S79, point 5)', (how) => {
    const w = purgeWorld();
    dockerShim(w, VOLS);
    const pin = join(w.home, '.config/hatchabot/channel');
    rmSync(pin);
    const db = join(w.repo, 'data', 'hatchabot.sqlite');
    if (how === 'the file the database\'s link leads to') { renameSync(db, pin); symlinkSync(pin, db); } else linkSync(db, pin);
    const rows = () => { const d = new Database(pin, { readonly: true }); try { return d.prepare('SELECT count(*) AS n FROM agents').get(); } finally { d.close(); } };
    const first = run(w, ['--purge', '--yes']);
    mkdirSync(join(w.repo, 'data'), { recursive: true }); // a purge that took the data folder whole cannot tell its database is absent
    const second = run(w, ['--purge', '--yes']);
    expect(rows(), first.stdout + second.stdout).toEqual({ n: 2 });
    expect(touched(w)).not.toMatch(/systemctl|docker (stop|rm|volume rm|rmi|network rm)/);
    expect(first.status).toBe(2);
    expect(first.stdout).toContain(`${pin}, a file the hatchabot command keeps, is this install's database (${db}) by another name`);
    expect(existsSync(db)).toBe(true);
    expect(existsSync(join(w.repo, '.env'))).toBe(true);
  });

  it('a database at the CLI\'s channel pin with none at this install\'s path (left by a purge before): the CLI clean-up keeps it, and says why (review of S79, point 5)', () => {
    const w = purgeWorld();
    dockerShim(w, VOLS);
    const pin = join(w.home, '.config/hatchabot/channel');
    rmSync(pin); renameSync(join(w.repo, 'data', 'hatchabot.sqlite'), pin);
    const r = run(w, ['--purge', '--yes']);
    expect(existsSync(pin), r.stdout + r.stderr).toBe(true);
    expect(r.stdout).toContain(`kept the channel pin (${pin}): it is an SQLite database, not the file the hatchabot command keeps there`);
    expect(existsSync(join(w.home, '.config/hatchabot/env'))).toBe(false);
  });

  it.each(['leads nowhere', 'goes round in a loop'])('a .env that %s cannot be followed to its key: the purge stops before anything is stopped or removed', (how) => {
    const w = purgeWorld();
    dockerShim(w, VOLS);
    rmSync(join(w.repo, '.env'));
    if (how === 'leads nowhere') symlinkSync(join(dirname(w.repo), 'unmounted', 'hatchabot.env'), join(w.repo, '.env'));
    else { symlinkSync(join(w.repo, '.env-b'), join(w.repo, '.env')); symlinkSync(join(w.repo, '.env'), join(w.repo, '.env-b')); }
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(2);
    expect(r.stderr).toContain(`${w.repo}/.env is there, but it cannot be followed to a file`);
    expect(existsSync(join(w.repo, 'data', 'hatchabot.sqlite'))).toBe(true);
    expect(lstatSync(join(w.repo, '.env')).isSymbolicLink()).toBe(true);
    expect(touched(w)).not.toMatch(/systemctl|docker (stop|rm|volume rm|rmi|network rm)/);
  });
});

describe('scripts/uninstall.sh --purge run again after one that removed .env: with no .env it cannot tell what the first kept, and refuses (HB-2011)', () => {
  const touched = (w: ReturnType<typeof world>) => existsSync(w.log) ? readFileSync(w.log, 'utf8') : '';

  it('the backup folder a purge without --backups kept inside the data folder: the second run, with no .env, refuses, and the set stays', () => {
    const w = purgeWorld();
    dockerShim(w, VOLS);
    const set = join(w.repo, 'data', 'backups', '2026-10-01');
    mkdirSync(set, { recursive: true }); writeFileSync(join(set, 'backup-status.json'), '{}'); // a set with no copy of the database in it
    const cut = join(w.repo, 'data', 'backups', '2026-10-02');
    mkdirSync(cut); writeFileSync(join(cut, 'agent.tgz'), 'made-up volume'); // and one a backup was cut off in, no status yet
    writeFileSync(join(w.repo, '.env'), `HATCHABOT_SECRET_KEY=x\nHATCHABOT_BACKUP_DIR=${join(w.repo, 'data', 'backups')}\n`);
    const first = run(w, ['--purge', '--yes']);
    expect(first.status, first.stdout + first.stderr).toBe(0);
    expect(existsSync(join(w.repo, '.env'))).toBe(false);
    rmSync(w.log, { force: true });
    const again = run(w, ['--purge', '--yes']);
    expect(again.status, again.stdout + again.stderr).toBe(2);
    expect(again.stdout).toContain(`There is no ${w.repo}/.env, so this run cannot tell which database and which backup folder are this install's`);
    expect(again.stdout).toContain(`  · ${join(w.repo, 'data', 'backups')}`);
    expect(again.stdout).toContain('Refusing: nothing was stopped or removed.');
    expect(readFileSync(join(set, 'backup-status.json'), 'utf8')).toBe('{}');
    expect(readFileSync(join(cut, 'agent.tgz'), 'utf8')).toBe('made-up volume');
    expect(touched(w)).not.toMatch(/systemctl|docker (stop|rm|volume rm|rmi|network rm)/);
  });

  it('a database at the default path that a purge of a database named elsewhere kept as another\'s: the second run does not take it, nor its agents', () => {
    const w = purgeWorld();
    dockerShim(w, VOLS);
    renameSync(join(w.repo, 'data', 'hatchabot.sqlite'), join(w.repo, 'data', 'custom.sqlite'));
    const other = join(w.repo, 'data', 'hatchabot.sqlite');
    const db = new Database(other);
    db.exec('CREATE TABLE agents (id TEXT, runtime_ref TEXT, image TEXT)');
    db.prepare('INSERT INTO agents VALUES (?, ?, NULL)').run('33333333-cccc', 'docker://hatchabot-other-33333333');
    db.close();
    writeFileSync(join(w.repo, '.env'), 'HATCHABOT_SECRET_KEY=x\nHATCHABOT_DB=data/custom.sqlite\n');
    const first = run(w, ['--purge', '--yes']);
    expect(first.status, first.stdout + first.stderr).toBe(0);
    expect(first.stdout).toContain(`kept ${other}: another database`);
    rmSync(w.log, { force: true });
    const again = run(w, ['--purge', '--yes']);
    expect(again.status, again.stdout + again.stderr).toBe(2);
    expect(again.stdout).toContain(`  · ${other} (a database)`);
    expect(existsSync(other)).toBe(true);
    expect(touched(w)).not.toMatch(/systemctl|docker (stop|rm|volume rm|rmi|network rm)/);
  });

  it('with --backups and no .env, a set in the default backup folder that says nothing of whose it is stays: the run refuses; with a .env (one that names nothing) it goes, as before', () => {
    const w = world();
    rmSync(join(w.repo, 'data', 'hatchabot.sqlite')); rmSync(join(w.repo, '.env'));
    const set = join(w.home, 'hatchabot-backups', '2026-10-02');
    mkdirSync(set, { recursive: true }); writeFileSync(join(set, 'backup-status.json'), '{}');
    const r = run(w, ['--purge', '--backups', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(2);
    expect(r.stdout).toContain(`  · ${set}`);
    expect(existsSync(join(set, 'backup-status.json'))).toBe(true);
    // Without --backups the default backup folder is not touched, and the purge goes on.
    const plain = run(w, ['--purge', '--yes']);
    expect(plain.status, plain.stdout + plain.stderr).toBe(0);
    expect(existsSync(join(set, 'backup-status.json'))).toBe(true);
    writeFileSync(join(w.repo, '.env'), ''); mkdirSync(join(w.repo, 'data')); // the purge before removed the empty data folder
    const named = run(w, ['--purge', '--backups', '--yes']);
    expect(named.status, named.stdout + named.stderr).toBe(0);
    expect(existsSync(set)).toBe(false);
  });

  const defaultCopies = `move-copies-${createHash('sha256').update('hatchabot.sqlite').digest('hex').slice(0, 16)}`;
  const sqliteFile = (file: string) => { mkdirSync(dirname(file), { recursive: true }); const d = new Database(file); d.exec('CREATE TABLE t (x)'); d.close(); };
  const madeUp = (file: string) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, 'made-up volume'); };
  const customDb = 'HATCHABOT_SECRET_KEY=x\nHATCHABOT_DB=data/custom.sqlite\n', vault = 'HATCHABOT_SECRET_KEY=x\nHATCHABOT_BACKUP_DIR=data/vault\n';
  it.each<[string, string, string, (file: string) => void]>([
    ['the move copies of a database by the default name, which a purge of another kept as not its own', customDb, join('data', defaultCopies, 'copy.tgz.part'), madeUp],
    ['a recovery copy of a database by the default name', customDb, join('data', 'hatchabot.sqlite.from-old'), sqliteFile],
    ['a set renamed in the backup folder .env named in the data folder', vault, join('data', 'vault', 'before-the-move', 'agent.tgz'), madeUp],
    ['a loose volume archive in that backup folder', vault, join('data', 'vault', 'agent.tgz'), madeUp],
    ['only the restore drill records in that backup folder', vault, join('data', 'vault', 'drills', '2026-10-01T00-00-00Z.json'), madeUp],
    ['only a restore\'s safety copies in that backup folder', vault, join('data', 'vault', 'restore-safety-feedfacefeedface', 'copy.tgz'), madeUp],
  ])('%s: kept by a purge with .env, and by the run after it, with none, which refuses (review of S79, points 4 and 15)', (_what, env, rel, make) => {
    const w = purgeWorld();
    dockerShim(w, VOLS);
    if (env === customDb) renameSync(join(w.repo, 'data', 'hatchabot.sqlite'), join(w.repo, 'data', 'custom.sqlite'));
    const file = join(w.repo, rel); make(file);
    const before = readFileSync(file);
    writeFileSync(join(w.repo, '.env'), env);
    const first = run(w, ['--purge', '--yes']);
    expect(first.status, first.stdout + first.stderr).toBe(0);
    expect(existsSync(join(w.repo, '.env'))).toBe(false);
    expect(readFileSync(file)).toEqual(before);
    rmSync(w.log, { force: true });
    const again = run(w, ['--purge', '--yes']);
    expect(readFileSync(file), again.stdout + again.stderr).toEqual(before);
    expect(touched(w)).not.toMatch(/systemctl|docker (stop|rm|volume rm|rmi|network rm)/);
    expect(again.status).toBe(2);
    expect(again.stdout).toContain(`  · ${join(w.repo, 'data', rel.split('/')[1] ?? rel)}`);
    expect(again.stdout).toContain('Refusing: nothing was stopped or removed.');
  });

  it('a fresh install, no .env and an empty data folder: --backups goes on, and a set in the default backup folder that another install marked stays (review of S79, point 21)', () => {
    const w = world();
    rmSync(join(w.repo, 'data', 'hatchabot.sqlite')); rmSync(join(w.repo, '.env'));
    const set = join(w.home, 'hatchabot-backups', '2026-10-02');
    mkdirSync(set, { recursive: true }); writeFileSync(join(set, 'backup-status.json'), '{}'); writeFileSync(join(set, '.backup-owner'), 'feedfacefeedface\n');
    const r = run(w, ['--purge', '--backups', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(readFileSync(join(set, '.backup-owner'), 'utf8')).toBe('feedfacefeedface\n');
    expect(r.stdout).not.toContain('Refusing');
  });

  /** purgeWorld whose database is data/custom.sqlite, named in .env, beside another install's at the default path. */
  function customAndDefault() {
    const w = purgeWorld();
    dockerShim(w, VOLS);
    const custom = join(w.repo, 'data', 'custom.sqlite');
    renameSync(join(w.repo, 'data', 'hatchabot.sqlite'), custom);
    const other = join(w.repo, 'data', 'hatchabot.sqlite');
    const db = new Database(other);
    db.exec('CREATE TABLE agents (id TEXT, runtime_ref TEXT, image TEXT)');
    db.prepare('INSERT INTO agents VALUES (?, ?, NULL)').run('33333333-cccc', 'docker://hatchabot-other-33333333');
    db.close();
    writeFileSync(join(w.repo, '.env'), 'HATCHABOT_SECRET_KEY=x\nHATCHABOT_DB=data/custom.sqlite\n');
    return { w, custom, other };
  }

  it.each([['every reader of it', true], ['the readers of its settings, Node\'s and the shell\'s', false]] as const)('a .env that is there but cannot be read (%s fails): refused before anything is stopped, as the defaults would take another install\'s database (review of S79, point 2)', (_how, catFails) => {
    const { w, custom, other } = customAndDefault();
    // The failures are put in the sandbox, not made with a file mode, which a runner as root reads anyway:
    // Node's reader, the shell's (its file name, through BASH_ENV, made one that cannot be opened) and the cat the check reads with.
    rmSync(join(w.bin, 'node'));
    writeFileSync(join(w.bin, 'node'), `#!/bin/sh\ncase "$*" in *parseEnv*) exit 1 ;; esac\nexec ${shellWord(process.execPath)} "$@"\n`, { mode: 0o755 });
    const bashEnv = join(w.home, 'bash-env');
    writeFileSync(bashEnv, '[ "$0" != service-settings ] || set -- "$1.cannot-be-opened"\n');
    if (catFails) writeFileSync(join(w.bin, 'cat'), `#!/bin/sh\ncase "$*" in */.env) exit 1 ;; esac\nexec ${shellWord(systemTool('cat'))} "$@"\n`, { mode: 0o755 });
    const r = run(w, ['--purge', '--yes'], { BASH_ENV: bashEnv });
    expect(existsSync(other), r.stdout + r.stderr).toBe(true);
    expect(existsSync(custom)).toBe(true);
    expect(touched(w)).not.toMatch(/systemctl|docker (stop|rm|volume rm|rmi|network rm)/);
    expect(r.status, r.stdout + r.stderr).toBe(2);
    expect(r.stderr).toContain(catFails ? `${w.repo}/.env is there, but it cannot be read` : `Could not read the service settings in ${w.repo}/.env`);
  });

  it('with no database named, data/hatchabot.sqlite and data/agentclaw.sqlite both there: refused before anything is stopped, as a run after one cut off once it had removed the first would take the second; named, the purge takes the one named and keeps the other, and run again with no .env refuses (review of S79, point 3)', () => {
    const w = purgeWorld();
    dockerShim(w, VOLS);
    const modern = join(w.repo, 'data', 'hatchabot.sqlite'), legacy = join(w.repo, 'data', 'agentclaw.sqlite');
    const db = new Database(legacy);
    db.exec('CREATE TABLE agents (id TEXT, runtime_ref TEXT, image TEXT)');
    db.prepare('INSERT INTO agents VALUES (?, ?, NULL)').run('33333333-cccc', 'docker://hatchabot-other-33333333');
    db.close();
    const r = run(w, ['--purge', '--yes']);
    expect(existsSync(modern), r.stdout + r.stderr).toBe(true);
    expect(existsSync(legacy)).toBe(true);
    expect(touched(w)).not.toMatch(/systemctl|docker (stop|rm|volume rm|rmi|network rm)/);
    expect(r.status).toBe(2);
    expect(r.stdout).toContain(`Both ${modern} and ${legacy} are there, and ${w.repo}/.env names neither (HATCHABOT_DB)`);
    writeFileSync(join(w.repo, '.env'), 'HATCHABOT_SECRET_KEY=x\nHATCHABOT_DB=data/hatchabot.sqlite\n');
    const named = run(w, ['--purge', '--yes']);
    expect(named.status, named.stdout + named.stderr).toBe(0);
    expect(existsSync(modern)).toBe(false);
    expect(existsSync(legacy)).toBe(true);
    expect(named.stdout).toContain(`kept ${legacy}: another database`);
    rmSync(w.log, { force: true });
    const again = run(w, ['--purge', '--yes']);
    expect(again.status, again.stdout + again.stderr).toBe(2);
    expect(existsSync(legacy)).toBe(true);
    expect(touched(w)).not.toMatch(/systemctl|docker (stop|rm|volume rm|rmi|network rm)/);
  });

  it('with --backups and no backup folder named, ~/hatchabot-backups and ~/agentclaw-backups both there: refused before anything is stopped, both sets kept; without --backups the purge goes on and keeps both (review of S79, point 3)', () => {
    const w = purgeWorld();
    dockerShim(w, VOLS);
    const sets = ['hatchabot-backups', 'agentclaw-backups'].map(d => join(w.home, d, '2026-10-02'));
    for (const set of sets) { mkdirSync(set, { recursive: true }); writeFileSync(join(set, 'backup-status.json'), '{}'); }
    const r = run(w, ['--purge', '--backups', '--yes']);
    for (const set of sets) expect(existsSync(join(set, 'backup-status.json')), r.stdout + r.stderr).toBe(true);
    expect(touched(w)).not.toMatch(/systemctl|docker (stop|rm|volume rm|rmi|network rm)/);
    expect(r.status).toBe(2);
    expect(r.stdout).toContain(`Both ${w.home}/hatchabot-backups and ${w.home}/agentclaw-backups are there`);
    const plain = run(w, ['--purge', '--yes']);
    expect(plain.status, plain.stdout + plain.stderr).toBe(0);
    for (const set of sets) expect(existsSync(join(set, 'backup-status.json'))).toBe(true);
  });
});

describe('scripts/uninstall.sh --purge, its smaller leftovers (HB-2009)', () => {
  const owner = (key: string) => createHash('sha256').update(`hatchabot-backup-owner\0${key}`).digest('hex').slice(0, 16);

  it('the purge names its own copies as its own: a move copy it could not remove is said, exit 1, and never "cannot be attributed"; its restore safety copies kept without --backups are this install\'s', () => {
    const w = purgeWorld();
    dockerShim(w, VOLS);
    const id = createHash('sha256').update('hatchabot.sqlite').digest('hex').slice(0, 16);
    const copies = join(w.repo, 'data', `move-copies-${id}`);
    mkdirSync(copies); writeFileSync(join(copies, 'copy.tgz.part'), 'made-up volume');
    // Another install's database where the app keeps its models: other_databases does not look
    // there, so only the move copies left keep the folder, as on main (review of S79, point 1).
    const models = join(w.repo, 'data', 'models'); mkdirSync(models);
    const theirsDb = new Database(join(models, 'other.sqlite')); theirsDb.exec('CREATE TABLE agents (id TEXT)'); theirsDb.close();
    const backups = join(dirname(w.repo), 'backups');
    const mine = join(backups, `restore-safety-${owner('x')}`), theirs = join(backups, 'restore-safety-feedfacefeedface');
    for (const d of [mine, theirs]) { mkdirSync(d, { recursive: true }); writeFileSync(join(d, 'copy.tgz'), 'made-up volume'); }
    writeFileSync(join(w.repo, '.env'), `HATCHABOT_SECRET_KEY=x\nHATCHABOT_BACKUP_DIR=${backups}\n`);
    writeFileSync(join(w.bin, 'rm'), `#!/bin/sh
case "$2" in ./move-copies-*) exit 1 ;; esac
exec ${shellWord(systemTool('rm'))} "$@"
`, { mode: 0o755 });
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(existsSync(join(models, 'other.sqlite'))).toBe(true);
    expect(existsSync(join(copies, 'copy.tgz.part'))).toBe(true);
    expect(r.stdout).toContain(`could NOT remove all of ${w.repo}/data/move-copies-${id}, the copy a move of this install's that was cut off left`);
    expect(r.stdout).toContain(`this install's move copies, ${w.repo}/data/move-copies-${id}, are still in it (above), so the folder stays`);
    expect(r.stdout).not.toContain('cannot be attributed');
    expect(r.stdout).toContain(`kept ${mine}: this install's restore safety copies`);
    expect(r.stdout).toContain(`kept ${theirs}: a restore's safety copies, which may be another install's`);
    expect(r.stdout).not.toContain(`kept ${mine}: a restore's safety copies, which may be another install's`);
  });

  it('once Docker stops answering at the volume list, nothing more is removed: neither the runtime images nor the networks', () => {
    const w = purgeWorld();
    dockerShim(w, `"volume ls"*) echo "Cannot connect to the Docker daemon. Is the docker daemon running?" >&2; exit 1 ;;
  "image inspect --format {{.Id}} hatchabot-runtime:latest") echo sha256:dddd ;;`);
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stdout).toContain('Docker stopped answering part-way');
    const calls = readFileSync(w.log, 'utf8');
    expect(calls).not.toMatch(/docker network rm/);
    expect(calls).not.toMatch(/docker rmi/);
    expect(r.stdout).toContain('kept the runtime images and the networks: Docker stopped answering part-way (above)');
    expect(existsSync(join(w.repo, 'data', 'hatchabot.sqlite'))).toBe(true);
  });

  it('Docker gone at a volume\'s removal, after a list it answered: nothing more is asked of it or removed, the images and networks kept though it answers some calls again; the database and .env kept (review of S79, point 14)', () => {
    const w = purgeWorld();
    const down = join(w.home, 'docker-down');
    dockerShim(w, `${VOLS}
  "volume rm"*) : > ${shellWord(down)}; echo "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?" >&2; exit 1 ;;
  info*|"ps "*) [ ! -e ${shellWord(down)} ] || exit 1 ;;
  "image inspect --format {{.Id}} hatchabot-runtime:latest") echo sha256:dddd ;;
  "network ls"*) echo feedc0de0001 ;;`);
    const r = run(w, ['--purge', '--yes']);
    const calls = readFileSync(w.log, 'utf8');
    expect(calls, r.stdout + r.stderr).not.toMatch(/docker (rmi|network rm)/);
    expect(calls.match(/docker volume rm/g)).toHaveLength(1);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('Docker stopped answering part-way');
    expect(existsSync(join(w.repo, 'data', 'hatchabot.sqlite'))).toBe(true);
    expect(existsSync(join(w.repo, '.env'))).toBe(true);
  });

  it('a question Docker did not answer about which containers are on it is no answer of none: the runtime images and the agents\' network are kept, said, and the run ends 1 (review of S79, point 14)', () => {
    const w = purgeWorld();
    dockerShim(w, `${VOLS}
  "ps -aq --filter label=hatchabot.gen"*) echo "error during connect: EOF" >&2; exit 1 ;;
  "image inspect --format {{.Id}} hatchabot-runtime:latest") echo sha256:dddd ;;`);
    const r = run(w, ['--purge', '--yes']);
    const calls = readFileSync(w.log, 'utf8');
    expect(calls, r.stdout + r.stderr).not.toMatch(/docker (rmi|network rm)/);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('kept the runtime images: Docker did not say which containers are on it');
    expect(r.stdout).toContain('kept the hatchabot-agents network: Docker did not say which containers are on it');
  });

  it.each([false, true])('a service-container question Docker did not answer part-way: the doormen, browsers and memory search after it are still removed at the stop; a purge keeps the images and the network (release review of S79; purge %s)', (purge) => {
    const w = purgeWorld();
    dockerShim(w, `"ps -aq --filter label=hatchabot.role=doorman --filter label=hatchabot.agent=11111111-aaaa") echo "error during connect: EOF" >&2; exit 1 ;;
  "ps -aq --filter label=hatchabot.role=doorman --filter label=hatchabot.agent=22222222-bbbb") echo d222 ;;
  "ps -aq --filter label=hatchabot.role=browser --filter label=hatchabot.browser-of=hatchabot-stuck-22222222") echo b222 ;;
  "ps -aq --filter name=^/hatchabot-embedder$ --filter name=^/hatchabot-embed-door$") echo e333 ;;
  "image inspect --format {{.Id}} hatchabot-runtime:latest") echo sha256:dddd ;;
  ${VOLS}`);
    const r = run(w, purge ? ['--purge', '--yes'] : ['--yes']);
    const calls = readFileSync(w.log, 'utf8');
    expect(calls, r.stdout + r.stderr).toContain('docker rm -f b222 d222 e333');
    expect(r.stdout).toContain('removed 3 service containers');
    if (purge) {
      expect(calls).not.toMatch(/docker (rmi|network rm)/);
      expect(r.stdout).toContain('kept the runtime images: Docker did not say which containers are on it');
      expect(r.status).toBe(1);
    }
  });

  it('a volume list Docker did not finish is no list to remove from: none is removed, and the database and .env are kept (review of S79, point 14)', () => {
    const w = purgeWorld();
    const down = join(w.home, 'docker-down');
    dockerShim(w, `"ps -aq --filter name=^/hatchabot-leaky-11111111$") echo c111 ;;
  "rm -f c111") : > ${shellWord(down)} ;;
  "volume ls -q --filter name=^hatchabot-stuck-22222222-vol$") [ ! -e ${shellWord(down)} ] || exit 1; echo hatchabot-stuck-22222222-vol ;;
  ${VOLS}`);
    const r = run(w, ['--purge', '--yes']);
    const calls = readFileSync(w.log, 'utf8');
    expect(calls, r.stdout + r.stderr).toContain('docker rm -f c111');
    expect(calls).not.toMatch(/docker volume rm/);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('could NOT ask Docker for them all, so none was removed');
    expect(existsSync(join(w.repo, 'data', 'hatchabot.sqlite'))).toBe(true);
  });

  it.each<[string, (repo: string) => string]>([
    ['its .env alone', (repo) => { writeFileSync(join(repo, '.env'), 'HATCHABOT_SECRET_KEY=x\n'); return `${repo}/.env`; }],
    ['the pre-rename database alone', (repo) => { writeFileSync(join(repo, 'data', 'agentclaw.sqlite'), 'made-up database'); return `${repo}/data/agentclaw.sqlite`; }],
    ['the backups folder a purge kept, its .env and database gone', (repo) => { mkdirSync(join(repo, 'backups', '2026-10-01'), { recursive: true }); writeFileSync(join(repo, 'backups', '2026-10-01', 'backup-status.json'), '{}'); return `${repo}/backups`; }],
    ['something in its data folder', (repo) => { mkdirSync(join(repo, 'data', 'move-copies-feedfacefeedface')); writeFileSync(join(repo, 'data', 'move-copies-feedfacefeedface', 'copy.tgz.part'), 'made-up volume'); return `${repo}/data, which is not empty`; }],
    ['a backup folder of another name, with a set in it', (repo) => { mkdirSync(join(repo, 'vault', '2026-10-01'), { recursive: true }); writeFileSync(join(repo, 'vault', '2026-10-01', 'backup-status.json'), '{}'); return `${repo}/vault/2026-10-01, which looks like backups`; }],
  ])('run from a clone the service does not run (systemd): no command to remove the clone while it keeps %s (HB-2009 part 5; review of S79, points 12 and 18)', (_what, make) => {
    const w = world();
    writeFileSync(join(w.bin, 'uname'), '#!/bin/sh\necho Linux\n', { mode: 0o755 });
    rmSync(join(w.repo, '.env')); rmSync(join(w.repo, 'data', 'hatchabot.sqlite'));
    const prod = join(dirname(w.repo), 'prod'); mkdirSync(join(prod, 'data'), { recursive: true });
    writeFileSync(join(prod, '.env'), 'HATCHABOT_SECRET_KEY=y\n');
    mkdirSync(join(w.home, '.config', 'systemd', 'user'), { recursive: true });
    writeFileSync(join(w.home, '.config', 'systemd', 'user', 'hatchabot.service'), `[Service]\nWorkingDirectory=${prod}\n`);
    expect(run(w, ['--yes']).stdout).toContain('To remove only this clone:'); // nothing of its own yet
    const kept = make(w.repo);
    const r = run(w, ['--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(2);
    expect(r.stdout).not.toContain('To remove only this clone');
    expect(r.stdout).toContain(`This clone keeps ${kept}, which may be the key to a database, a database itself, or backups: look before you remove it`);
  });
});

describe('scripts/uninstall.sh gives no command to remove the clone while it holds backups the run kept (HB-2021 part 3)', () => {
  it.each(['data/backups', 'backups'])('a purge without --backups, its backup folder %s inside the clone', (dir) => {
    const w = purgeWorld();
    dockerShim(w, VOLS);
    const set = join(w.repo, dir, '2026-10-01');
    mkdirSync(set, { recursive: true }); writeFileSync(join(set, 'backup-status.json'), '{}');
    writeFileSync(join(w.repo, '.env'), `HATCHABOT_SECRET_KEY=x\nHATCHABOT_BACKUP_DIR=${dir}\n`);
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).not.toContain('To remove it:');
    expect(r.stdout).toContain(`The clone itself is untouched, and keeps what this run kept: ${join(w.repo, dir)} (backups). Keep it while that may be needed.`);
    expect(existsSync(join(set, 'backup-status.json'))).toBe(true);
  });

  it.each<[string, (w: ReturnType<typeof world>) => { env: string; args: string[]; keeps: string }]>([
    ['a set in a backup folder outside it that is a link into it', (w) => {
      const backups = join(dirname(w.repo), 'backups'); mkdirSync(backups);
      const set = join(w.repo, 'old-sets', '2026-10-01'); mkdirSync(set, { recursive: true }); writeFileSync(join(set, 'backup-status.json'), '{}');
      symlinkSync(set, join(backups, '2026-10-01'));
      return { env: `HATCHABOT_BACKUP_DIR=${backups}\n`, args: [], keeps: `${backups}/2026-10-01 (backups, through a link in ${backups})` };
    }],
    ['a backup folder in it that leads nowhere (a disk not mounted)', (w) => {
      symlinkSync(join(dirname(w.repo), 'unmounted', 'backups'), join(w.repo, 'backups'));
      return { env: 'HATCHABOT_BACKUP_DIR=backups\n', args: [], keeps: `${w.repo}/backups (backups)` };
    }],
    ['another database the run kept in its data folder', (w) => {
      new Database(join(w.repo, 'data', 'other.sqlite')).close();
      return { env: '', args: [], keeps: `${w.repo}/data (what this run kept in it)` };
    }],
    ['a set another install made, which --backups kept, in its backup folder', (w) => {
      const set = join(w.repo, 'backups', '2026-10-01'); mkdirSync(set, { recursive: true });
      writeFileSync(join(set, 'backup-status.json'), '{}'); writeFileSync(join(set, '.backup-owner'), 'feedfacefeedface\n');
      return { env: 'HATCHABOT_BACKUP_DIR=backups\n', args: ['--backups'], keeps: `${w.repo}/backups (backups)` };
    }],
  ])('a purge that keeps %s gives no command to remove the clone, and says what it keeps (review of S79, point 12)', (_what, make) => {
    const w = purgeWorld();
    dockerShim(w, VOLS);
    const { env, args, keeps } = make(w);
    writeFileSync(join(w.repo, '.env'), `HATCHABOT_SECRET_KEY=x\n${env}`);
    const r = run(w, ['--purge', ...args, '--yes']);
    expect(r.stdout, r.stdout + r.stderr).not.toContain('To remove it:');
    expect(r.stdout).toContain(`The clone itself is untouched, and keeps what this run kept: ${keeps}`);
    expect(r.status).toBe(0);
  });
});

describe('scripts/uninstall.sh --purge and its older data-loss layouts (HB-2030)', () => {
  const KEY = 'HATCHABOT_SECRET_KEY=x\nHATCHABOT_URL=http://127.0.0.1:8080\nHATCHABOT_TOKEN=fake-cli-token\n';
  const dockerStops = '"volume ls"*) echo "Cannot connect to the Docker daemon. Is the docker daemon running?" >&2; exit 1 ;;';
  const touched = (w: ReturnType<typeof world>) => existsSync(w.log) ? readFileSync(w.log, 'utf8') : '';
  const agents = (file: string) => { const d = new Database(file, { readonly: true }); try { return d.prepare('SELECT count(*) AS n FROM agents').get(); } finally { d.close(); } };
  const tool = (name: string) => shellWord(systemTool(name));

  const SIDE = ['-wal', '-shm', '-journal', '.lock'];
  it.each(['a folder of the household\'s', 'the install\'s data folder'] as const)('a database whose link leads to a file by its own schema copy\'s name, in %s: only the link goes; the database it led to and what SQLite keeps beside it stay, said as that, and the purge ends 1 (HB-2030 part 1)', (where) => {
    const w = purgeWorld();
    const own = where === 'the install\'s data folder';
    const dir = own ? join(w.repo, 'data') : join(dirname(w.repo), 'shared');
    const name = own ? 'hatchabot.sqlite' : 'one.sqlite';
    const real = join(dir, `${name}.from-good`);
    mkdirSync(dir, { recursive: true });
    renameSync(join(w.repo, 'data', 'hatchabot.sqlite'), real);
    symlinkSync(`${name}.from-good`, join(dir, name));
    // What SQLite and the server keep beside the file it opened, by that
    // file's name: made while the agents go, once the run has read the
    // database (made up, SQLite would read them as its own).
    dockerShim(w, `${VOLS}\n"volume rm"*) ${SIDE.map(s => `echo made-up${s} > ${shellWord(real + s)}`).join('; ')} ;;`);
    if (!own) writeFileSync(join(w.repo, '.env'), `HATCHABOT_SECRET_KEY=x\nHATCHABOT_DB=${join(dir, name)}\n`);
    const r = run(w, ['--purge', '--yes']);
    expect(existsSync(real), r.stdout + r.stderr).toBe(true);
    for (const s of SIDE) expect(readFileSync(`${real}${s}`, 'utf8')).toBe(`made-up${s}\n`);
    for (const s of SIDE) rmSync(`${real}${s}`);
    expect(agents(real)).toEqual({ n: 2 });
    expect(() => lstatSync(join(dir, name)), r.stdout + r.stderr).toThrow(); // only its link went
    expect(r.stdout).toContain(`kept ${dir}/${name}.from-good: it is ${realpathSync(real)}, the database ${join(dir, name)} led to`);
    expect(r.stdout).toContain(`: it is ${realpathSync(real)}-shm, what SQLite keeps beside ${realpathSync(real)}, the database ${join(dir, name)} led to`);
    expect(r.stdout).toContain('only the link was removed');
    expect(readFileSync(join(w.repo, '.env'), 'utf8')).toContain('HATCHABOT_SECRET_KEY=x');
    expect(r.status).toBe(1);
  });

  it('a backup folder inside this database\'s move copies: a purge without --backups keeps it and its sets, says the move copies could not go, and ends 1; the database still goes (HB-2030 part 2)', () => {
    const w = purgeWorld();
    dockerShim(w, VOLS);
    const id = createHash('sha256').update('hatchabot.sqlite').digest('hex').slice(0, 16);
    const copies = join(w.repo, 'data', `move-copies-${id}`);
    const set = join(copies, 'backups', '2026-12-01');
    mkdirSync(set, { recursive: true }); writeFileSync(join(set, 'backup-status.json'), '{}'); writeFileSync(join(set, 'agent.tgz'), 'made-up sentinel');
    writeFileSync(join(copies, 'copy.tgz.part'), 'made-up volume');
    writeFileSync(join(w.repo, '.env'), `HATCHABOT_SECRET_KEY=x\nHATCHABOT_BACKUP_DIR=data/move-copies-${id}/backups\n`);
    const r = run(w, ['--purge', '--yes']);
    expect(readFileSync(join(set, 'agent.tgz'), 'utf8'), r.stdout + r.stderr).toBe('made-up sentinel');
    expect(r.stdout).toContain(`could NOT remove ${w.repo}/data/move-copies-${id}, the copy a move of this install's that was cut off left: the backup folder ${w.repo}/data/move-copies-${id}/backups is in it`);
    expect(existsSync(join(w.repo, 'data', 'hatchabot.sqlite'))).toBe(false);
    expect(existsSync(join(w.repo, '.env'))).toBe(false);
    expect(r.status).toBe(1);
  });

  /** purgeWorld whose .env is a link to a key file outside the install, with a service unit for it. */
  function keyOutside() {
    const w = purgeWorld();
    const keyFile = join(dirname(w.home), 'keys', 'hatchabot.env');
    mkdirSync(dirname(keyFile)); writeFileSync(keyFile, KEY);
    rmSync(join(w.repo, '.env')); symlinkSync(keyFile, join(w.repo, '.env'));
    const unit = join(w.home, '.config/systemd/user/hatchabot.service');
    mkdirSync(dirname(unit), { recursive: true }); writeFileSync(unit, `[Service]\nWorkingDirectory=${w.repo}\n`);
    return { w, keyFile, unit };
  }
  /** systemctl, which says the service runs, and runs `during` as it stops it. */
  function onStop(w: ReturnType<typeof world>, during: string) {
    writeFileSync(join(w.bin, 'systemctl'), `#!/usr/bin/env bash
echo "systemctl $*" >> ${shellWord(w.log)}
case "$*" in
  '--user is-active hatchabot.service') echo active ;;
  '--user stop hatchabot.service') ${during} ;;
esac
exit 0
`, { mode: 0o755 });
  }

  it.each(['.env repointed to the CLI\'s env, where the key was moved', 'the key moved to the CLI\'s env, and another file left at its name'] as const)('%s while the service stops: the purge stops before the CLI clean-up, the CLI\'s env, the database and .env as they were, and says how to start the service again (HB-2030 part 3)', (how) => {
    const { w, keyFile, unit } = keyOutside();
    const env = join(w.home, '.config/hatchabot/env');
    onStop(w, how.startsWith('.env repointed')
      ? `${tool('mv')} ${shellWord(keyFile)} ${shellWord(env)}; ${tool('ln')} -sfn ${shellWord(env)} ${shellWord(join(w.repo, '.env'))}`
      : `${tool('mv')} ${shellWord(keyFile)} ${shellWord(env)}; echo HATCHABOT_URL=http://127.0.0.1:8080 > ${shellWord(keyFile)}`);
    dockerShim(w, dockerStops);
    const r = run(w, ['--purge', '--yes']);
    expect(readFileSync(env, 'utf8'), r.stdout + r.stderr).toBe(KEY);
    expect(existsSync(join(w.repo, 'data', 'hatchabot.sqlite'))).toBe(true);
    expect(existsSync(unit)).toBe(true);
    expect(readFileSync(join(w.home, '.config/hatchabot/channel'), 'utf8')).toBe('stable\n');
    expect(touched(w)).not.toMatch(/docker (stop|rm|volume rm|rmi|network rm)|npm unlink|systemctl --user disable/);
    expect(r.stdout).toContain(`${w.repo}/.env, or the way it leads to the file with the database key, has changed since this run started`);
    expect(r.stdout).toContain('To start it again: systemctl --user start hatchabot.service');
    expect(r.status).toBe(1);
  });

  it.each(['the global npm link', 'a unit file'] as const)('%s on the way from .env to the key: kept through a Docker step that fails, so .env still reads the key, and removed once the database is gone (HB-2030 part 4)', (what) => {
    const w = purgeWorld();
    let entry: string;
    if (what === 'the global npm link') {
      const global = join(dirname(w.repo), 'npm-global', 'lib', 'node_modules'); mkdirSync(global, { recursive: true });
      entry = join(global, 'hatchabot');
      symlinkSync(w.repo, entry); // npm link: the global package is a link to the install folder
      mkdirSync(join(w.repo, 'keys')); writeFileSync(join(w.repo, 'keys', 'hatchabot.env'), KEY);
      rmSync(join(w.repo, '.env')); symlinkSync(join(entry, 'keys', 'hatchabot.env'), join(w.repo, '.env'));
      writeFileSync(join(w.bin, 'npm'), `#!/usr/bin/env bash
echo "npm $*" >> ${shellWord(w.log)}
case "$*" in
  'root -g') echo ${shellWord(global)} ;;
  'unlink -g hatchabot') ${tool('rm')} -f ${shellWord(entry)} ;;
esac
exit 0
`, { mode: 0o755 });
    } else {
      // One folder of settings the household links from both places.
      entry = join(w.home, '.config/systemd/user/hatchabot-backup.service');
      const keyFile = join(dirname(w.home), 'dotfiles', 'hatchabot.env');
      mkdirSync(dirname(entry), { recursive: true }); mkdirSync(dirname(keyFile)); writeFileSync(keyFile, KEY);
      symlinkSync(keyFile, entry);
      rmSync(join(w.repo, '.env')); symlinkSync(entry, join(w.repo, '.env'));
    }
    dockerShim(w, dockerStops);
    const r = run(w, ['--purge', '--yes']);
    expect(readFileSync(join(w.repo, '.env'), 'utf8'), r.stdout + r.stderr).toBe(KEY);
    expect(lstatSync(entry).isSymbolicLink()).toBe(true);
    expect(existsSync(join(w.repo, 'data', 'hatchabot.sqlite'))).toBe(true);
    expect(r.stdout).toMatch(/kept .* for now: /);
    expect(r.status).toBe(1);
    expect(touched(w)).not.toContain('systemctl --user disable hatchabot-backup.service');
    dockerShim(w, VOLS);
    const before = touched(w).length;
    const again = run(w, ['--purge', '--yes']);
    expect(again.status, again.stdout + again.stderr).toBe(0);
    expect(existsSync(join(w.repo, 'data', 'hatchabot.sqlite'))).toBe(false);
    expect(() => lstatSync(entry)).toThrow();
    if (what === 'the global npm link') expect(again.stdout).toContain('unlinked the global hatchabot command, kept until the database was gone');
    else {
      // Disabled once the database is gone, then systemd reloaded (review of S88, point 7).
      const log = touched(w).slice(before);
      const disabled = log.indexOf('systemctl --user disable hatchabot-backup.service');
      expect(disabled, log).toBeGreaterThan(log.lastIndexOf('docker ')); // after the Docker step, not in the unit step
      expect(log.lastIndexOf('systemctl --user daemon-reload')).toBeGreaterThan(disabled);
    }
  });

  /** An rm that, as .env is removed, puts a folder in place of `file`, as a settings sync can. */
  function syncFolderAtEnvRemoval(w: ReturnType<typeof world>, file: string) {
    writeFileSync(join(w.bin, 'rm'), `#!/bin/sh
if [ "$1" = -f ] && [ "$2" = ${shellWord(join(w.repo, '.env'))} ]; then
  ${tool('rm')} -f ${shellWord(file)}; ${tool('mkdir')} ${shellWord(file)}; echo made-up > ${shellWord(join(file, 'keep.txt'))}
fi
exec ${tool('rm')} "$@"
`, { mode: 0o755 });
  }

  it('the key file in the data folder, held by its sweep: a folder a sync puts at its name before it is released is not entered, said, and the purge ends 1 (HB-2030 part 5)', () => {
    const w = purgeWorld();
    dockerShim(w, VOLS);
    const keyFile = join(w.repo, 'data', 'key.env'); writeFileSync(keyFile, KEY);
    rmSync(join(w.repo, '.env')); symlinkSync(join('data', 'key.env'), join(w.repo, '.env'));
    syncFolderAtEnvRemoval(w, keyFile);
    const r = run(w, ['--purge', '--yes']);
    expect(readFileSync(join(keyFile, 'keep.txt'), 'utf8'), r.stdout + r.stderr).toBe('made-up\n');
    expect(r.stdout).toContain(`kept ${realpathSync(join(w.repo, 'data'))}/key.env: a folder is there now, not the file that was kept, and it was not entered`);
    expect(existsSync(join(w.repo, 'data', 'hatchabot.sqlite'))).toBe(false);
    expect(r.status).toBe(1);
  });

  it('on a volume that ignores case, the key at data/Channel is this install\'s channel, data/channel: held by the CLI clean-up and by the sweep, it goes by unlink only, and a folder a sync puts there stays (HB-2030 part 5)', (ctx) => {
    const w = purgeWorld();
    dockerShim(w, VOLS);
    const keyFile = join(w.repo, 'data', 'Channel'); writeFileSync(keyFile, KEY);
    if (!existsSync(join(w.repo, 'data', 'channel'))) ctx.skip(); // a volume that tells case apart: data/channel is no name of it
    rmSync(join(w.repo, '.env')); symlinkSync(join('data', 'Channel'), join(w.repo, '.env'));
    syncFolderAtEnvRemoval(w, join(w.repo, 'data', 'channel'));
    const r = run(w, ['--purge', '--yes']);
    expect(readFileSync(join(keyFile, 'keep.txt'), 'utf8'), r.stdout + r.stderr).toBe('made-up\n');
    expect(r.stdout).toContain('a folder is there now, not the file that was kept, and it was not entered');
    expect(r.status).toBe(1);
  });

  it('a backup folder that is a link to a folder of the data folder whose name ends in a line break: a purge without --backups keeps it and its sets, the rest of the data folder goes (HB-2030 part 6)', () => {
    const w = purgeWorld();
    dockerShim(w, VOLS);
    const real = join(w.repo, 'data', 'backups\n');
    const set = join(real, '2026-12-01'); // a set with no copy of the database in it
    mkdirSync(set, { recursive: true }); writeFileSync(join(set, 'backup-status.json'), '{}'); writeFileSync(join(set, 'agent.tgz'), 'made-up sentinel');
    const link = join(w.home, 'backups-link'); symlinkSync(real, link);
    writeFileSync(join(w.repo, 'data', 'server.log'), 'made-up log');
    writeFileSync(join(w.repo, '.env'), `HATCHABOT_SECRET_KEY=x\nHATCHABOT_BACKUP_DIR=${link}\n`);
    const r = run(w, ['--purge', '--yes']);
    expect(readFileSync(join(set, 'agent.tgz'), 'utf8'), r.stdout + r.stderr).toBe('made-up sentinel');
    expect(existsSync(join(w.repo, 'data', 'server.log'))).toBe(false);
    expect(existsSync(join(w.repo, 'data', 'hatchabot.sqlite'))).toBe(false);
    expect(r.stdout).toContain('except backups\n/');
    expect(r.status).toBe(0);
  });
  // Fix run 1 (review of S88): each guard the first tests left free.
  const moveId = createHash('sha256').update('hatchabot.sqlite').digest('hex').slice(0, 16);
  /** A set of backups with no copy of the database in it, as most are. */
  function backupSet(dir: string) {
    mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'backup-status.json'), '{}'); writeFileSync(join(dir, 'agent.tgz'), 'made-up sentinel');
    return join(dir, 'agent.tgz');
  }
  /** A service unit for this install, so a stop runs. */
  function serviceUnit(w: ReturnType<typeof world>) {
    const unit = join(w.home, '.config/systemd/user/hatchabot.service');
    mkdirSync(dirname(unit), { recursive: true }); writeFileSync(unit, `[Service]\nWorkingDirectory=${w.repo}\n`);
    return unit;
  }

  it.each([['the data folder', 'data'], ['the install folder, which holds the data folder', '.']] as const)('the backup folder is %s: a purge without --backups takes only the database and keeps the rest of the data folder, a set in it too, and says why (HB-2030, review of S88 point 1)', (_, dir) => {
    const w = purgeWorld();
    dockerShim(w, VOLS);
    const sentinel = backupSet(join(w.repo, 'data', '2026-12-01'));
    writeFileSync(join(w.repo, '.env'), `HATCHABOT_SECRET_KEY=x\nHATCHABOT_BACKUP_DIR=${dir}\n`);
    const r = run(w, ['--purge', '--yes']);
    expect(readFileSync(sentinel, 'utf8'), r.stdout + r.stderr).toBe('made-up sentinel');
    expect(r.stdout).toContain('it is the backup folder too, so the folder stays');
    expect(existsSync(join(w.repo, 'data', 'hatchabot.sqlite'))).toBe(false);
    expect(r.status).toBe(0);
  });

  it('a database whose link leads into a folder of the data folder (models/): that folder stays, said, the database in it whole; the rest of the data folder goes (HB-2030 part 1, review of S88 point 4)', () => {
    const w = purgeWorld();
    dockerShim(w, VOLS);
    const real = join(w.repo, 'data', 'models', 'hb.sqlite');
    mkdirSync(dirname(real));
    renameSync(join(w.repo, 'data', 'hatchabot.sqlite'), real);
    symlinkSync(join('models', 'hb.sqlite'), join(w.repo, 'data', 'hatchabot.sqlite'));
    writeFileSync(join(w.repo, 'data', 'server.log'), 'made-up log');
    const r = run(w, ['--purge', '--yes']);
    expect(existsSync(real), r.stdout + r.stderr).toBe(true);
    expect(agents(real)).toEqual({ n: 2 });
    expect(r.stdout).toContain(`/models: it holds ${realpathSync(real)}, the database ${join(w.repo, 'data', 'hatchabot.sqlite')} led to`);
    expect(existsSync(join(w.repo, 'data', 'server.log'))).toBe(false);
    expect(r.status).toBe(1);
  });

  it('a database whose link leads to a file whose name ends in a line break: that file and its -wal stay by that name, and the summary names it so (HB-2030 part 1, review of S88 point 4)', () => {
    const w = purgeWorld();
    dockerShim(w, VOLS);
    const real = join(w.repo, 'data', 'hatchabot.sqlite.from-good\n');
    const bytes = readFileSync(join(w.repo, 'data', 'hatchabot.sqlite'));
    renameSync(join(w.repo, 'data', 'hatchabot.sqlite'), real);
    symlinkSync('hatchabot.sqlite.from-good\n', join(w.repo, 'data', 'hatchabot.sqlite'));
    writeFileSync(`${real}-wal`, 'made-up wal');
    const r = run(w, ['--purge', '--yes']);
    expect(existsSync(real), r.stdout + r.stderr).toBe(true);
    expect(readFileSync(real).equals(bytes)).toBe(true);
    expect(readFileSync(`${real}-wal`, 'utf8')).toBe('made-up wal');
    expect(r.stdout).toContain(`kept ${realpathSync(real)}, the database ${join(w.repo, 'data', 'hatchabot.sqlite')} was a link to`);
    expect(r.status).toBe(1);
  });

  it('the file a database\'s link led to, renamed as the link is removed: it is still the file the run holds open, and stays (HB-2030 part 1, review of S88 point 4)', () => {
    const w = purgeWorld();
    dockerShim(w, VOLS);
    const real = join(w.repo, 'data', 'hatchabot.sqlite.from-good');
    const later = join(w.repo, 'data', 'hatchabot.sqlite.from-later');
    renameSync(join(w.repo, 'data', 'hatchabot.sqlite'), real);
    symlinkSync('hatchabot.sqlite.from-good', join(w.repo, 'data', 'hatchabot.sqlite'));
    // A sync renames it just as the link goes, after the last check of the database.
    writeFileSync(join(w.bin, 'rm'), `#!/bin/sh
if [ "$1" = -f ] && [ "$2" = ./hatchabot.sqlite ]; then ${tool('mv')} ${shellWord(real)} ${shellWord(later)}; fi
exec ${tool('rm')} "$@"
`, { mode: 0o755 });
    const r = run(w, ['--purge', '--yes']);
    expect(existsSync(later), r.stdout + r.stderr).toBe(true);
    expect(agents(later)).toEqual({ n: 2 });
    expect(r.stdout).toContain(`kept ${realpathSync(later)}: it is ${realpathSync(join(w.repo, 'data'))}/hatchabot.sqlite.from-good, the database`);
    expect(r.status).toBe(1);
  });

  it.skipIf(process.getuid?.() === 0)('a backup folder elsewhere that this user cannot enter: this database\'s move copies still go, as before, and the purge ends 0 (HB-2030 part 2, review of S88 point 3)', () => {
    const w = purgeWorld();
    dockerShim(w, VOLS);
    const copies = join(w.repo, 'data', `move-copies-${moveId}`);
    mkdirSync(copies); writeFileSync(join(copies, 'copy.tgz.part'), 'made-up volume');
    const locked = join(dirname(w.home), 'locked-backups'); mkdirSync(locked);
    writeFileSync(join(w.repo, '.env'), `HATCHABOT_SECRET_KEY=x\nHATCHABOT_BACKUP_DIR=${locked}\n`);
    chmodSync(locked, 0o000);
    try {
      const r = run(w, ['--purge', '--yes']);
      expect(existsSync(copies), r.stdout + r.stderr).toBe(false);
      expect(existsSync(join(w.repo, 'data', 'hatchabot.sqlite'))).toBe(false);
      expect(r.status).toBe(0);
    } finally { chmodSync(locked, 0o755); }
  });

  it.each(['this database\'s move copies', 'a folder of the app\'s'] as const)('a backup folder whose link cannot be read, the data folder holding %s: that folder and the rest of the data folder stay, and the run says why (HB-2030 part 2, review of S88 point 5)', (what) => {
    const w = purgeWorld();
    dockerShim(w, VOLS);
    const copies = what === 'a folder of the app\'s' ? join(w.repo, 'data', 'imports') : join(w.repo, 'data', `move-copies-${moveId}`);
    mkdirSync(copies); writeFileSync(join(copies, 'copy.tgz.part'), 'made-up volume');
    writeFileSync(join(w.repo, 'data', 'server.log'), 'made-up log');
    const real = join(dirname(w.home), 'backups'); mkdirSync(real);
    const link = join(w.home, 'backups-link'); symlinkSync(real, link);
    writeFileSync(join(w.repo, '.env'), `HATCHABOT_SECRET_KEY=x\nHATCHABOT_BACKUP_DIR=${link}\n`);
    writeFileSync(join(w.bin, 'readlink'), `#!/bin/sh\ncase "$*" in */backups-link) echo "readlink: Input/output error" >&2; exit 1 ;; esac\nexec ${tool('readlink')} "$@"\n`, { mode: 0o755 });
    const r = run(w, ['--purge', '--yes']);
    expect(readFileSync(join(copies, 'copy.tgz.part'), 'utf8'), r.stdout + r.stderr).toBe('made-up volume');
    expect(readFileSync(join(w.repo, 'data', 'server.log'), 'utf8')).toBe('made-up log');
    if (what === 'a folder of the app\'s') expect(r.stdout).toContain(`where the backup folder ${link} is cannot be told, so the folder stays`);
    else expect(r.stdout).toContain(`where the backup folder ${link} is cannot be told, and it may be in it`);
    expect(existsSync(join(w.repo, 'data', 'hatchabot.sqlite'))).toBe(false);
    expect(r.status).toBe(what === 'a folder of the app\'s' ? 0 : 1);
  });

  it('only a link on the way from .env to the key changes while the service stops, the key file the same: the purge stops before anything is removed, as for a key moved (HB-2030 part 3, review of S88 point 5)', () => {
    const w = purgeWorld();
    serviceUnit(w);
    const keys = join(dirname(w.home), 'keys'); mkdirSync(keys); writeFileSync(join(keys, 'hatchabot.env'), KEY);
    symlinkSync(keys, join(dirname(w.home), 'settings'));
    rmSync(join(w.repo, '.env')); symlinkSync(join(dirname(w.home), 'settings', 'hatchabot.env'), join(w.repo, '.env'));
    const moved = join(w.repo, 'data', 'settings'); // the same folder, by a link the data step takes
    onStop(w, `${tool('ln')} -s ${shellWord(keys)} ${shellWord(moved)}; ${tool('ln')} -sfn ${shellWord(join(moved, 'hatchabot.env'))} ${shellWord(join(w.repo, '.env'))}`);
    dockerShim(w, VOLS);
    const r = run(w, ['--purge', '--yes']);
    expect(r.stdout, r.stdout + r.stderr).toContain(`${w.repo}/.env, or the way it leads to the file with the database key, has changed since this run started`);
    expect(readFileSync(join(w.repo, '.env'), 'utf8')).toBe(KEY);
    expect(lstatSync(moved).isSymbolicLink()).toBe(true);
    expect(existsSync(join(w.repo, 'data', 'hatchabot.sqlite'))).toBe(true);
    expect(touched(w)).not.toMatch(/docker (stop|rm|volume rm|rmi|network rm)|npm unlink|systemctl --user disable/);
    expect(r.status).toBe(1);
  });

  it.each(['at the start', 'once the service is stopped'] as const)('Node cannot compare the key file the run holds open %s: the purge stops, said, before anything is removed (HB-2030 part 3, review of S88 point 6)', (when) => {
    const { w, keyFile, unit } = keyOutside();
    const stopped = join(w.home, 'stopped');
    onStop(w, `${tool('touch')} ${shellWord(stopped)}`);
    rmSync(join(w.bin, 'node'));
    writeFileSync(join(w.bin, 'node'), `#!/bin/sh
case "$*" in *'fstatSync(7'*) ${when === 'at the start' ? '' : `[ -e ${shellWord(stopped)} ] && `}exit 3 ;; esac
exec ${shellWord(process.execPath)} "$@"
`, { mode: 0o755 });
    dockerShim(w, VOLS);
    const r = run(w, ['--purge', '--yes']);
    expect(readFileSync(keyFile, 'utf8'), r.stdout + r.stderr).toBe(KEY);
    expect(existsSync(join(w.repo, 'data', 'hatchabot.sqlite'))).toBe(true);
    expect(existsSync(unit)).toBe(true);
    expect(touched(w)).not.toMatch(/docker (stop|rm|volume rm|rmi|network rm)|npm unlink|systemctl --user disable/);
    if (when === 'at the start') {
      expect(r.stderr).toContain(`Cannot hold ${realpathSync(keyFile)}, the file ${w.repo}/.env is, and compare it later by what it is`);
      expect(touched(w)).not.toContain('systemctl --user stop');
      expect(r.status).toBe(2);
    } else {
      expect(r.stdout).toContain(`This run could not tell whether ${realpathSync(keyFile)}, the file ${w.repo}/.env leads to with the database key, is still the file it was at the start`);
      expect(r.stdout).toContain('To start it again: systemctl --user start hatchabot.service');
      expect(r.status).toBe(1);
    }
  });

  it('without Node, no database found: the key moved to the CLI\'s env while the service stops, another file left at its name, still stops the purge, by the file the shell holds open (HB-2030 part 3, review of S88 point 6)', () => {
    const w = world();
    rmSync(join(w.bin, 'node'));
    symlinkSync(systemTool('python3'), join(w.bin, 'python3')); // tells the database is absent without Node (HB-1888)
    serviceUnit(w);
    const keyFile = join(dirname(w.home), 'keys', 'hatchabot.env');
    mkdirSync(dirname(keyFile)); writeFileSync(keyFile, `${KEY}HATCHABOT_DB=${join(w.home, 'absent.sqlite')}\n`);
    rmSync(join(w.repo, '.env')); symlinkSync(keyFile, join(w.repo, '.env'));
    const env = join(w.home, '.config/hatchabot/env');
    onStop(w, `${tool('mv')} ${shellWord(keyFile)} ${shellWord(env)}; echo HATCHABOT_URL=http://127.0.0.1:8080 > ${shellWord(keyFile)}`);
    const r = run(w, ['--purge', '--yes']);
    expect(readFileSync(env, 'utf8'), r.stdout + r.stderr).toContain('HATCHABOT_SECRET_KEY=x');
    expect(r.stdout).toContain(`${w.repo}/.env, or the way it leads to the file with the database key, has changed since this run started`);
    expect(touched(w)).not.toMatch(/npm unlink|systemctl --user disable/);
    expect(r.status).toBe(1);
  });

  it('the key file is not held open through the removals: a delete on a network volume would leave it there by a hidden name (HB-2030 part 3, review of S88 point 2)', () => {
    const w = purgeWorld();
    dockerShim(w, `${VOLS}\n"volume rm"*) { true <&7; } 2>/dev/null && echo "fd 7 open" >> ${shellWord(w.log)} ;;`);
    const r = run(w, ['--purge', '--yes']);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(touched(w)).toContain('docker volume rm');
    expect(touched(w)).not.toContain('fd 7 open');
  });

  it('the global npm link held for the key, led to another install before it is released: it is kept, said, and not unlinked (HB-2030 part 4, review of S88 point 5)', () => {
    const w = purgeWorld();
    const global = join(dirname(w.repo), 'npm-global', 'lib', 'node_modules'); mkdirSync(global, { recursive: true });
    const entry = join(global, 'hatchabot');
    symlinkSync(w.repo, entry);
    mkdirSync(join(w.repo, 'keys')); writeFileSync(join(w.repo, 'keys', 'hatchabot.env'), KEY);
    rmSync(join(w.repo, '.env')); symlinkSync(join(entry, 'keys', 'hatchabot.env'), join(w.repo, '.env'));
    const other = join(dirname(w.repo), 'other-install'); mkdirSync(other);
    writeFileSync(join(w.bin, 'npm'), `#!/usr/bin/env bash
echo "npm $*" >> ${shellWord(w.log)}
case "$*" in
  'root -g') echo ${shellWord(global)} ;;
  'unlink -g hatchabot') ${tool('rm')} -f ${shellWord(entry)} ;;
esac
exit 0
`, { mode: 0o755 });
    // Another install's npm link, made while this one's agents go.
    dockerShim(w, `${VOLS}\n"volume rm"*) ${tool('ln')} -sfn ${shellWord(other)} ${shellWord(entry)} ;;`);
    const r = run(w, ['--purge', '--yes']);
    expect(realpathSync(entry), r.stdout + r.stderr).toBe(realpathSync(other));
    expect(r.stdout).toContain(`kept ${entry}: it no longer leads to this install, so it was not unlinked`);
    expect(touched(w)).not.toContain('npm unlink');
    expect(existsSync(join(w.repo, 'data', 'hatchabot.sqlite'))).toBe(false);
    expect(r.status).toBe(1);
  });
});

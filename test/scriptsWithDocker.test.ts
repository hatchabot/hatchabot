import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathEntry, sandboxedScript, scriptEnv, shellWord, systemPathWithout } from './helpers/scriptEnv.js';

// Every test here runs a real shell script in a sandbox; one waits out the
// probe's 5 s deadline, and the machine may be loaded.
vi.setConfig({ testTimeout: 30_000 });
/**
 * How long a run may take before the test kills it: less than a Docker that
 * never answers takes (`sleep 30`), so a run that ended on its own (no
 * signal) did not wait for that answer, and more than the probe's deadline
 * (5 s, then 2 s for the kill) on a machine at load (HB-1631). The deadline
 * is the script's own and on the wall clock; what it is (5, then 2) is read
 * from its arguments, not from how long the run took.
 */
const RUN_LIMIT_MS = 25_000;

/**
 * scripts/with-docker.sh, which starts the service (and the nightly backup)
 * with access to Docker, in a sandbox: a temp HOME, and docker, sg, id and
 * getent as shims first on the PATH, so nothing asks the real daemon or
 * this machine's groups. The command it starts only writes that it ran.
 */
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const shim = (dir: string, name: string, body: string) => writeFileSync(join(dir, name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });

/**
 * `noTimeout`: a machine with neither timeout nor gtimeout on its PATH (a
 * Linux without coreutils' timeout: a Mac has no sg, and never gets that
 * far), the system's other commands linked in, and sleep a shim that notes
 * its pid and how long it was asked to sleep (`sleeps`). `stretch`: a sleep
 * asked for that many seconds sleeps a minute instead (past RUN_LIMIT_MS),
 * a deadline that never comes while the test runs. `group`: what getent
 * says of the docker group.
 */
function launcher(docker: string, opts: { noTimeout?: boolean; group?: string; stretch?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'hb-with-docker-')); dirs.push(root);
  const bin = join(root, 'bin'), home = join(root, 'home'), log = join(root, 'calls.log'), app = join(root, 'app');
  for (const d of [bin, home, join(app, 'scripts')]) mkdirSync(d, { recursive: true });
  // A copy in an install folder of its own, with no .env and no database: run
  // from the checkout, its probe read the checkout's real .env and the record
  // of the database that names (S14 review 1 #1).
  for (const f of ['with-docker.sh', 'service-env.sh']) writeFileSync(join(app, 'scripts', f), readFileSync(join('scripts', f)), { mode: 0o755 });
  shim(bin, 'docker', docker);
  shim(bin, 'id', 'echo made-up-user');
  writeFileSync(join(root, 'group'), `${opts.group ?? 'docker:x:990:made-up-user'}\n`);
  shim(bin, 'getent', `cat '${join(root, 'group')}'`);
  shim(bin, 'sg', `echo "sg $1" >> '${log}'; [ "$2" = -c ] && exec bash -c "$3"`);
  shim(bin, 'app', `echo "app ran: $* (in docker group: \${HATCHABOT_IN_DOCKER_GROUP:-no})" >> '${log}'`);
  const system = opts.noTimeout ? systemPathWithout(join(root, 'system'), ['timeout', 'gtimeout']) : '/usr/bin:/bin';
  const sleepsAt = join(root, 'sleeps');
  if (opts.noTimeout) {
    const real = spawnSync('sh', ['-c', 'command -v sleep'], { encoding: 'utf8' }).stdout.trim();
    const stretch = opts.stretch ? `[ "$*" != ${opts.stretch} ] || set -- 60\n` : '';
    shim(bin, 'sleep', `echo "$$ $*" >> '${sleepsAt}'\n${stretch}exec '${real}' "$@"`);
  }
  const run = () => spawnSync('bash', [sandboxedScript(join(app, 'scripts', 'with-docker.sh')), join(bin, 'app'), 'serve'], { cwd: app, encoding: 'utf8', timeout: RUN_LIMIT_MS, env: scriptEnv(home, `${pathEntry(bin)}:${system}`) });
  const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : []);
  /** The sleeps started, the watcher's and a probe's, that are still running. */
  const asked = () => (existsSync(sleepsAt) ? readFileSync(sleepsAt, 'utf8').split('\n').filter(Boolean).map((l) => l.split(' ')) : []);
  const sleeping = () => asked().map(([pid]) => Number(pid))
    .filter((pid) => { try { process.kill(pid, 0); return true; } catch { return false; } });
  const sleeps = () => asked().length;
  /** How long each sleep was asked for, in the order they began. */
  const sleepsFor = () => asked().map(([, secs]) => secs ?? '');
  return { bin, log, run, calls, sleeping, sleeps, sleepsFor };
}

describe('scripts/with-docker.sh', () => {
  it('a Docker that takes the request and never answers: the command starts anyway, within the probe\'s deadline (HB-1060)', () => {
    // `exec`, so the deadline's signal reaches the waiting process itself.
    const l = launcher('[ "$1" = info ] && exec sleep 30\nexit 0');
    const real = spawnSync('sh', ['-c', 'command -v timeout'], { encoding: 'utf8' }).stdout.trim();
    shim(l.bin, 'timeout', `echo "timeout $*" >> '${l.log}'; exec '${real}' "$@"`);
    const r = l.run();
    // Ended on its own before docker info would have answered (30 s): the deadline cut it off, and it was 5 s.
    expect(r.signal, 'still waiting on docker info when the test gave up').toBeNull();
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(l.calls()).toEqual(['timeout -k 2 5 docker info', 'app ran: serve (in docker group: no)']);
  });

  it('a docker group with a long member list: this user, first in it, is still found, and the command starts through sg docker (HB-1216)', () => {
    // Made-up members, some 20 000 of them after this user: far over what a pipe holds.
    const others = Array.from({ length: 20_000 }, (_, i) => `made-up-member-${i}`).join(',');
    const l = launcher('echo "permission denied while trying to connect to the Docker daemon socket" >&2; exit 1', { group: `docker:x:990:made-up-user,${others}` });
    const r = l.run();
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(l.calls()).toEqual(['sg docker', 'app ran: serve (in docker group: 1)']);
  });

  it('a docker group that does not list this user (only a name it begins): the command starts as it is', () => {
    const l = launcher('echo "permission denied while trying to connect to the Docker daemon socket" >&2; exit 1', { group: 'docker:x:990:made-up-user2,made-up-use' });
    expect(l.run().status).toBe(0);
    expect(l.calls()).toEqual(['app ran: serve (in docker group: no)']);
  });

  it('a Linux with no timeout command: a Docker that never answers still holds the start no longer than the deadline, and leaves no sleep behind (HB-1215)', () => {
    const l = launcher('[ "$1" = info ] && exec sleep 30\nexit 0', { noTimeout: true });
    const r = l.run();
    expect(r.signal, 'still waiting on docker info when the test gave up').toBeNull();
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(l.calls()).toEqual(['app ran: serve (in docker group: no)']);
    // The probe's (docker info's 30 s), the watcher's 5 s one and (when it got that far first) its 2 s one: the
    // deadline is the watcher's 5 s, and none is still running once the command has started.
    expect(l.sleeps()).toBeGreaterThanOrEqual(2);
    expect(l.sleepsFor()).toEqual(expect.arrayContaining(['30', '5']));
    expect(l.sleepsFor().filter((t) => !['30', '5', '2'].includes(t)), 'another sleep').toEqual([]);
    expect(l.sleeping()).toEqual([]);
  });

  it('a Linux with no timeout command: a Docker that refuses this user is still told at once, and the command starts through sg docker (HB-1215)', () => {
    // At once, not at the deadline: the watcher's 5 s sleep lasts a minute here, so a run that waited it out
    // would still be waiting when the test gave up.
    const l = launcher('echo "permission denied while trying to connect to the Docker daemon socket" >&2; exit 1', { noTimeout: true, stretch: '5' });
    const r = l.run();
    expect(r.signal, 'still waiting out the watcher\'s deadline when the test gave up').toBeNull();
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(l.calls()).toEqual(['sg docker', 'app ran: serve (in docker group: 1)']);
    // The watcher's 5 s sleep, when it had begun before docker refused (it need not have): never its 2 s one.
    expect(l.sleepsFor().filter((t) => t !== '5'), 'a sleep other than the watcher\'s first').toEqual([]);
    // The watcher's sleep went with it (review of HB-1215): it was left running.
    expect(l.sleeping()).toEqual([]);
  });

  it('a Linux with only Homebrew\'s coreutils: gtimeout gives the probe its deadline (HB-1215)', () => {
    const l = launcher('[ "$1" = info ] && exec sleep 30\nexit 0', { noTimeout: true });
    const real = spawnSync('sh', ['-c', 'command -v timeout'], { encoding: 'utf8' }).stdout.trim();
    shim(l.bin, 'gtimeout', `echo "gtimeout $*" >> '${l.log}'; exec '${real}' "$@"`);
    const r = l.run();
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.signal, 'still waiting on docker info when the test gave up').toBeNull();
    expect(l.calls()).toEqual(['gtimeout -k 2 5 docker info', 'app ran: serve (in docker group: no)']);
  });

  it('a Docker that answers: the command starts as it is', () => {
    const l = launcher('exit 0');
    expect(l.run().status).toBe(0);
    expect(l.calls()).toEqual(['app ran: serve (in docker group: no)']);
  });

  it('a Docker that refuses this user, who /etc/group lists in docker: started through sg docker, as before', () => {
    const l = launcher('echo "permission denied while trying to connect to the Docker daemon socket" >&2; exit 1');
    expect(l.run().status).toBe(0);
    expect(l.calls()).toEqual(['sg docker', 'app ran: serve (in docker group: 1)']);
  });
});

describe('scripts/with-docker.sh asks the Docker the service runs its agents on (HB-1732 review)', () => {
  /**
   * An install folder of its own (the units run the script from it): its
   * scripts/ with service-env.sh beside with-docker.sh, and the record the
   * service's start wrote down. Docker Engine (`default`) refuses this user,
   * who is not yet in the docker group of this session; Docker Desktop
   * (`desktop-linux`, the current context) is this user's own socket.
   */
  function install(record?: string, opts: { noTimeout?: boolean } = {}) {
    const root = mkdtempSync(join(tmpdir(), 'hb-with-docker-ctx-')); dirs.push(root);
    const app = join(root, 'app'), bin = join(root, 'bin'), home = join(root, 'home'), log = join(root, 'calls.log');
    for (const d of [join(app, 'scripts'), join(app, 'data'), bin, home]) mkdirSync(d, { recursive: true });
    for (const f of ['with-docker.sh', 'service-env.sh']) writeFileSync(join(app, 'scripts', f), readFileSync(join('scripts', f)), { mode: 0o755 });
    if (record) writeFileSync(join(app, 'data', 'hatchabot.sqlite.docker-context'), `${record}\n`);
    shim(bin, 'docker', `if [ -n "\${DOCKER_HOST:-}" ]; then to=$DOCKER_HOST; else to=\${DOCKER_CONTEXT:-desktop-linux}; fi
if [ "$1 $2" = 'context inspect' ]; then case "\${5:-$to}" in default|desktop-linux) echo "\${5:-$to}"; exit 0 ;; esac; echo "context \\"$5\\": context not found: fixture" >&2; exit 1; fi
echo "docker $1 on $to" >> '${log}'
[ "$to" = desktop-linux ] && exit 0
echo "permission denied while trying to connect to the Docker daemon socket at unix:///made-up/docker.sock" >&2; exit 1`);
    shim(bin, 'id', 'echo made-up-user');
    shim(bin, 'getent', 'echo docker:x:990:made-up-user');
    shim(bin, 'sg', `echo "sg $1" >> '${log}'; [ "$2" = -c ] && exec bash -c "$3"`);
    shim(bin, 'app', `echo "app ran (in docker group: \${HATCHABOT_IN_DOCKER_GROUP:-no}; DOCKER_CONTEXT=\${DOCKER_CONTEXT:-unset})" >> '${log}'`);
    const system = opts.noTimeout ? systemPathWithout(join(root, 'system'), ['timeout', 'gtimeout']) : '/usr/bin:/bin';
    const run = (extra: Record<string, string> = {}, cwd = app) => spawnSync('bash', [sandboxedScript(join(app, 'scripts', 'with-docker.sh')), join(bin, 'app')], {
      cwd, encoding: 'utf8', timeout: RUN_LIMIT_MS, env: scriptEnv(home, `${pathEntry(bin)}:${system}`, extra),
    });
    const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : []);
    return { app, bin, log, run, calls };
  }

  it('the record\'s ask has the probe\'s own 5 s, not the 10 s the other scripts give it; with neither timeout nor gtimeout the record is not read, and the probe asks what it did before (HB-1732 review 2)', () => {
    const i = install('default');
    const real = spawnSync('sh', ['-c', 'command -v timeout'], { encoding: 'utf8' }).stdout.trim();
    shim(i.bin, 'timeout', `echo "timeout $*" >> '${i.log}'; exec '${real}' "$@"`);
    expect(i.run().status).toBe(0);
    expect(i.calls()).toEqual(['timeout -k 2 5 docker context inspect --format {{.Name}} default', 'timeout -k 2 5 env DOCKER_CONTEXT=default docker info', 'docker info on default', 'sg docker', 'app ran (in docker group: 1; DOCKER_CONTEXT=unset)']);
    const bare = install('default', { noTimeout: true });
    const r = bare.run();
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(bare.calls()).toEqual(['docker info on desktop-linux', 'app ran (in docker group: no; DOCKER_CONTEXT=unset)']);
  });

  it('after Docker Desktop became the current context, the probe asks Docker Engine, the service\'s, and the command gets the docker group it needs there; the command\'s own settings are left as they were', () => {
    const i = install('default');
    const r = i.run();
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(i.calls()).toEqual(['docker info on default', 'sg docker', 'app ran (in docker group: 1; DOCKER_CONTEXT=unset)']);
  });

  it('run by hand from another folder, the probe still reads the install\'s own record, beside the script: the database its .env names, else data/ there; one the environment names is taken as it is (HB-1734)', () => {
    const elsewhere = mkdtempSync(join(tmpdir(), 'hb-with-docker-cwd-')); dirs.push(elsewhere);
    const i = install('default');
    const r = i.run({}, elsewhere);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(i.calls()).toEqual(['docker info on default', 'sg docker', 'app ran (in docker group: 1; DOCKER_CONTEXT=unset)']);
    // The install's .env names its database elsewhere in the folder: its record is the one read, not data/'s.
    const named = install();
    mkdirSync(join(named.app, 'db'));
    writeFileSync(join(named.app, '.env'), 'HATCHABOT_DB=db/made-up.sqlite\n');
    writeFileSync(join(named.app, 'db', 'made-up.sqlite.docker-context'), 'default\n');
    expect(named.run({}, elsewhere).status).toBe(0);
    expect(named.calls()).toEqual(['docker info on default', 'sg docker', 'app ran (in docker group: 1; DOCKER_CONTEXT=unset)']);
    // Named in the environment (the units load .env): as it is, from the working directory, as the service opens it.
    const env = install();
    mkdirSync(join(elsewhere, 'data'), { recursive: true });
    writeFileSync(join(elsewhere, 'data', 'other.sqlite.docker-context'), 'default\n');
    expect(env.run({ HATCHABOT_DB: 'data/other.sqlite' }, elsewhere).status).toBe(0);
    expect(env.calls()).toEqual(['docker info on default', 'sg docker', 'app ran (in docker group: 1; DOCKER_CONTEXT=unset)']);
  });

  it('run by hand, the probe asks the Docker the install\'s .env names (a DOCKER_HOST over a DOCKER_CONTEXT, with its other daemon settings), not the current context; the environment\'s own wins, and the command\'s settings are left as they were (HB-1759)', () => {
    const elsewhere = mkdtempSync(join(tmpdir(), 'hb-with-docker-env-')); dirs.push(elsewhere);
    // A service with DOCKER_HOST in its .env writes no record down: the probe asked the current context.
    const host = install();
    writeFileSync(join(host.app, '.env'), 'DOCKER_HOST="unix:///made-up/engine.sock"\nDOCKER_CONTEXT=desktop-linux\nDOCKER_CONFIG=/made-up/docker-config\n');
    shim(host.bin, 'env', `echo "env $*" >> '${host.log}'; exec /usr/bin/env "$@"`);
    expect(host.run({}, elsewhere).status).toBe(0);
    expect(host.calls()).toEqual([
      'env DOCKER_HOST=unix:///made-up/engine.sock DOCKER_CONFIG=/made-up/docker-config docker info', 'docker info on unix:///made-up/engine.sock',
      'sg docker', 'app ran (in docker group: 1; DOCKER_CONTEXT=unset)',
    ]);
    // A DOCKER_CONTEXT alone in .env: that context, over the record.
    const ctx = install('desktop-linux');
    writeFileSync(join(ctx.app, '.env'), 'DOCKER_CONTEXT=default\n');
    expect(ctx.run({}, elsewhere).status).toBe(0);
    expect(ctx.calls()).toEqual(['docker info on default', 'sg docker', 'app ran (in docker group: 1; DOCKER_CONTEXT=unset)']);
    // This shell's own wins over .env's.
    const own = install();
    writeFileSync(join(own.app, '.env'), 'DOCKER_HOST=unix:///made-up/engine.sock\n');
    expect(own.run({ DOCKER_CONTEXT: 'desktop-linux' }, elsewhere).status).toBe(0);
    expect(own.calls()).toEqual(['docker info on desktop-linux', 'app ran (in docker group: no; DOCKER_CONTEXT=desktop-linux)']);
  });

  it.each(['timeout', 'gtimeout', 'neither'] as const)('run by hand, the probe asks the Docker .env names with its DOCKER_TLS too, as upgrade.sh carries it, with %s on the PATH; this shell\'s own, even exported empty, wins; the command\'s settings are left as they were (HB-1973)', (tool) => {
    const elsewhere = mkdtempSync(join(tmpdir(), 'hb-with-docker-tls-')); dirs.push(elsewhere);
    for (const [shell, seen] of [
      [{}, 'host=tcp://192.0.2.20:2376 tls=1'],
      [{ DOCKER_TLS: '' }, 'host=tcp://192.0.2.20:2376 tls='],
    ] as const) {
      // Neither timeout nor gtimeout from the system: a shim for the one this run has, which notes it ran.
      const i = install(undefined, { noTimeout: true });
      if (tool !== 'neither') shim(i.bin, tool, `echo ${tool} >> ${shellWord(i.log)}\n[ "$1" = -k ] && shift 2\nshift\nexec "$@"`);
      shim(i.bin, 'docker', `echo "docker $1 host=\${DOCKER_HOST-unset} tls=\${DOCKER_TLS-unset}" >> ${shellWord(i.log)}`);
      shim(i.bin, 'app', `echo "app ran host=\${DOCKER_HOST-unset} tls=\${DOCKER_TLS-unset}" >> ${shellWord(i.log)}`);
      writeFileSync(join(i.app, '.env'), 'DOCKER_HOST=tcp://192.0.2.20:2376\nDOCKER_TLS=1\n');
      const r = i.run(shell, elsewhere);
      expect(r.status, r.stdout + r.stderr).toBe(0);
      const ran = 'DOCKER_TLS' in shell ? 'app ran host=unset tls=' : 'app ran host=unset tls=unset';
      expect(i.calls(), JSON.stringify(shell)).toEqual([...(tool === 'neither' ? [] : [tool]), `docker info ${seen}`, ran]);
    }
  });

  it('with no record, or DOCKER_HOST or DOCKER_CONTEXT set (the units give .env\'s), the probe asks what it did before', () => {
    const none = install();
    expect(none.run().status).toBe(0);
    expect(none.calls()).toEqual(['docker info on desktop-linux', 'app ran (in docker group: no; DOCKER_CONTEXT=unset)']);
    const set = install('default');
    expect(set.run({ DOCKER_CONTEXT: 'desktop-linux' }).status).toBe(0);
    expect(set.calls()).toEqual(['docker info on desktop-linux', 'app ran (in docker group: no; DOCKER_CONTEXT=desktop-linux)']);
    const host = install('default');
    expect(host.run({ DOCKER_HOST: 'unix:///made-up/engine.sock' }).status).toBe(0);
    expect(host.calls()).toEqual(['docker info on unix:///made-up/engine.sock', 'sg docker', 'app ran (in docker group: 1; DOCKER_CONTEXT=unset)']);
  });
});

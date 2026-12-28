import { copyCoreLiveHelpers, copyRuntimePins } from './helpers/runtimePinsFixture.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { until } from './helpers/until.js';
import { fixtureBin, fixtureLauncher, fixtureToolPath, readerHome, sandboxedScript, scriptEnv, shellWord, systemTool } from './helpers/scriptEnv.js';

// Every test here runs real shell scripts (git, bash, a fake gh) in a sandbox. On the
// self-hosted runner CI shares the machine with other work, and vitest's 5 s was not
// enough under load (land, promote, release, first-run-link; 2026-10-23).
vi.setConfig({ testTimeout: 30_000 });

/**
 * The smaller script findings of the 2026-10-09 review, each in a sandbox: a
 * temp HOME, a private PATH of shims and selected tools, an environment built from
 * scratch. Nothing here reaches Docker, systemd or the network.
 */
const dirs: string[] = [];
afterEach(() => { vi.unstubAllEnvs(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const temp = (p: string) => { const d = readerHome(p); dirs.push(d); return d; };
const shim = (bin: string, name: string, body: string) => writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });

function recordBoundedProbe(bin: string) {
  shim(bin, 'timeout', `[[ $# = 9 && $1 = -k && $2 = 2 && $3 = 10 && $4 = docker &&
    $5 = context && $6 = inspect && $7 = --format && $8 = '{{.Name}}' ]] || exit 99
echo "$9" >> "$HOME/bounded-probes"
shift 3
exec "$@"`);
}

describe('scripts/sqlite-driver.sh', () => {
  it.each(['hb-sqlite-', 'hb:sqlite-'])('writes its build log to a file of its own, never through a name someone made first in /tmp (%s)', (prefix) => {
    const root = temp(prefix);
    const home = join(root, 'home'), bin = fixtureBin(root, dirs), tmp = join(root, 'tmp'), app = join(root, 'app');
    for (const d of [home, tmp, join(app, 'scripts'), join(app, 'node_modules', 'better-sqlite3')]) mkdirSync(d, { recursive: true });
    writeFileSync(join(app, 'scripts', 'sqlite-driver.sh'), readFileSync('scripts/sqlite-driver.sh'), { mode: 0o755 });
    const npmRoot = join(root, 'npm global');
    mkdirSync(join(npmRoot, 'npm', 'node_modules', 'node-gyp', 'bin'), { recursive: true });
    const gyp = join(npmRoot, 'npm', 'node_modules', 'node-gyp', 'bin', 'node-gyp.js');
    writeFileSync(gyp, `
const args = process.argv.slice(2);
if (args.length === 2 && args[0] === 'rebuild' && args[1] === '--release') {
  console.error('gyp ERR! simulated compile failure ' + process.env.ATTEMPT);
}
process.exit(1);
`);
    shim(bin, 'npm', `[ "$1 $2" = "root -g" ] && echo ${shellWord(npmRoot)}`);
    shim(bin, 'node', `[[ $# = 3 && $1 = ${shellWord(gyp)} && $2 = rebuild && $3 = --release ]] || exit 64
exec ${shellWord(process.execPath)} "$@"`);
    // What another user on a shared host could have left at the old fixed name.
    const victim = join(root, 'victim.txt'); writeFileSync(victim, 'mine');
    symlinkSync(victim, join(tmp, 'hatchabot-sqlite-build.log'));
    const allocations = join(home, 'allocations');
    const template = join(tmp, 'hatchabot-sqlite-build.XXXXXX');
    shim(bin, 'mktemp', `[[ $# = 1 && $1 = ${shellWord(template)} ]] || exit 64
file=$(${shellWord(systemTool('mktemp'))} "$1") || exit 1
printf '%s\\n' "$file" >> ${shellWord(allocations)} || exit 1
printf '%s\\n' "$file"`);
    const path = fixtureToolPath(bin, ['bash', 'dirname', 'rm']);
    const spawnSync = fixtureLauncher(root, home, path);
    const options = { cwd: home, encoding: 'utf8' as const, env: scriptEnv(home, path, { TMPDIR: tmp }) };
    // All rejected paths are harmless even if a broken shim lets Node start.
    const other = join(root, 'other.js');
    writeFileSync(other, 'process.exit(0);');
    for (const args of [[other, 'rebuild', '--release'], [gyp, 'wrong', '--release'], [gyp, 'rebuild', 'wrong'],
      [gyp, 'rebuild', '--release', 'extra']]) {
      expect(spawnSync('node', args, options).status).toBe(64);
    }
    const otherTemplate = join(home, 'hatchabot-sqlite-build.XXXXXX');
    expect(spawnSync('mktemp', [otherTemplate], options).status).toBe(64);
    expect(readdirSync(home)).toEqual([]);
    function compile(attempt: string) {
      writeFileSync(allocations, '');
      const r = spawnSync('bash', [join(app, 'scripts', 'sqlite-driver.sh'), '--compile'], {
        ...options, env: { ...options.env, ATTEMPT: attempt },
      });
      expect(r.status, r.stderr).toBe(1);
      const log = /see (.+) \(make/.exec(r.stderr)?.[1];
      expect(log, r.stderr).toBeTruthy();
      expect(readFileSync(allocations, 'utf8')).toBe(log + '\n');
      expect(dirname(log!)).toBe(tmp);
      expect(lstatSync(log!).isFile()).toBe(true);
      expect(log).not.toBe(join(tmp, 'hatchabot-sqlite-build.log'));
      expect(readFileSync(log!, 'utf8')).toContain(`simulated compile failure ${attempt}`);
      return log!;
    }
    const first = compile('one');
    const original = readFileSync(first, 'utf8');
    const second = compile('two');
    expect(second).not.toBe(first);
    expect(readFileSync(first, 'utf8')).toBe(original);
    expect(readFileSync(victim, 'utf8')).toBe('mine');
  });
});

describe('scripts/build-runtime-image.sh', () => {
  it('a rebuild under an existing tag that fails its version check gives the tag back to the previous image', () => {
    const root = temp('hb-image-');
    const home = join(root, 'home'), bin = fixtureBin(root, dirs), app = join(root, 'app');
    for (const d of [home, join(app, 'scripts'), join(app, 'docker')]) mkdirSync(d, { recursive: true });
    writeFileSync(join(app, 'scripts', 'build-runtime-image.sh'), readFileSync('scripts/build-runtime-image.sh'), { mode: 0o755 });
    copyRuntimePins(app);
    writeFileSync(join(app, 'docker', 'Dockerfile.runtime'), readFileSync('docker/Dockerfile.runtime'));
    symlinkSync(process.execPath, join(bin, 'node'));
    const log = join(root, 'docker.log'), built = join(root, 'built');
    // The tag names sha256:0ld until the build moves it to sha256:new; the new image runs the wrong OpenClaw.
    shim(bin, 'docker', `echo "docker $*" >> ${shellWord(log)}
case "$1 $2" in
  "image inspect")
    case "$4" in
      '{{.Id}}') [ -f ${shellWord(built)} ] && echo sha256:new || echo sha256:0ld ;;
      '{{.Config.User}}|{{ index .Config.Labels "org.hatchabot.build-inputs" }}') echo 'node|v1;openclaw=1999.1.1' ;;
      *) exit 1 ;;
    esac ;;
  "build "*|build*) touch ${shellWord(built)} ;;
  "run --rm") echo "OpenClaw 1999.1.1" ;;
esac
exit 0`);
    const path = fixtureToolPath(bin, ['bash', 'dirname', 'grep', 'sed', 'touch', 'tr']);
    const spawnSync = fixtureLauncher(root, home, path);
    const r = spawnSync('bash', [join(app, 'scripts', 'build-runtime-image.sh')], {
      cwd: home, encoding: 'utf8', env: scriptEnv(home, path, { TMPDIR: home, BUILD_LOCAL: '1', NO_LATEST: '1', IMAGE_TAG: 'test-tag' }),
    });
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stderr).toContain("hatchabot-runtime:test-tag runs 'OpenClaw 1999.1.1', not OpenClaw");
    const calls = readFileSync(log, 'utf8');
    expect(calls).toContain('docker rmi hatchabot-runtime:test-tag');
    expect(calls).toContain('docker tag sha256:0ld hatchabot-runtime:test-tag');
    expect(calls.indexOf('docker rmi')).toBeLessThan(calls.indexOf('docker tag sha256:0ld'));
  });
});

describe('scripts/candidate-gate.sh asks the Docker the service runs its agents on, as restore-drill.sh does (HB-1734)', () => {
  /**
   * A checkout of its own with the gate and service-env.sh, run from another
   * folder; a docker client that names the daemon each call goes to and has
   * no such image, so the gate stops at its first step; the CLI a stand-in.
   */
  function gate(o: { record?: string; dotenv?: string; serviceEnv?: boolean; platform?: 'Linux' | 'Darwin' } = {}) {
    const root = temp('hb-gate-ctx-');
    const app = join(root, 'app'), bin = fixtureBin(root, dirs), home = join(root, 'home'), elsewhere = join(root, 'elsewhere'), calls = join(root, 'calls.log');
    for (const d of [join(app, 'scripts'), join(app, 'data'), home, elsewhere]) mkdirSync(d, { recursive: true });
    for (const f of o.serviceEnv === false ? ['candidate-gate.sh'] : ['candidate-gate.sh', 'service-env.sh']) copyFileSync(join('scripts', f), join(app, 'scripts', f));
    copyRuntimePins(app);
    if (o.record) writeFileSync(join(app, 'data', 'hatchabot.sqlite.docker-context'), `${o.record}\n`);
    if (o.dotenv) writeFileSync(join(app, '.env'), o.dotenv);
    // made-up-configured is a context only in the docker config folder .env names (DOCKER_CONFIG, review 1 #4).
    const config = join(root, 'made-up-docker-config');
    shim(bin, 'docker', `if [ "$1 $2" = 'context inspect' ]; then [ "$5" = made-up-engine ] && { echo made-up-engine; exit 0; }
  [ "$5" = made-up-configured ] && [ "\${DOCKER_CONFIG:-}" = ${shellWord(config)} ] && { echo made-up-configured; exit 0; }
  echo "context \\"$5\\": context not found: fixture" >&2; exit 1; fi
echo "docker $1 $2 (host=\${DOCKER_HOST:-} context=\${DOCKER_CONTEXT:-current})" >> ${shellWord(calls)}
echo "tls=\${DOCKER_TLS_VERIFY:-} certs=\${DOCKER_CERT_PATH:-} config=\${DOCKER_CONFIG:-}" >> ${shellWord(join(root, 'settings.log'))}
echo "host=\${DOCKER_HOST-unset} tls=\${DOCKER_TLS-unset} certs=\${DOCKER_CERT_PATH-unset}" >> ${shellWord(join(root, 'daemon.log'))}
exit 1`);
    shim(bin, 'hatchabot', `echo "hatchabot $*" >> ${shellWord(calls)}`);
    shim(bin, 'gate cli', `echo "hatchabot $*" >> ${shellWord(calls)}`);
    symlinkSync(process.execPath, join(bin, 'node'));
    shim(bin, 'uname', `echo ${o.platform ?? 'Linux'}`);
    const path = fixtureToolPath(bin, ['bash', 'cat', 'date', 'dirname', 'env', 'grep', 'head', 'od', 'rm',
      'sed', 'seq', 'tail', 'touch', 'tr', 'wc']);
    const spawnSync = fixtureLauncher(root, home, path);
    const run = (extra: Record<string, string> = {}, ...args: string[]) => spawnSync('bash', [sandboxedScript(join(app, 'scripts', 'candidate-gate.sh')), 'hatchabot-runtime:made-up', ...args], {
      cwd: elsewhere, encoding: 'utf8', timeout: 60_000, env: scriptEnv(home, path, { TMPDIR: home, HATCHABOT_CLI: join(bin, 'gate cli'), ...extra }),
    });
    const docker = () => (existsSync(calls) ? readFileSync(calls, 'utf8') : '').split('\n').filter((l) => l.startsWith('docker '));
    const settings = () => readFileSync(join(root, 'settings.log'), 'utf8').split('\n')[0];
    const daemonSeen = () => readFileSync(join(root, 'daemon.log'), 'utf8').split('\n')[0];
    const cli = () => (existsSync(calls) ? readFileSync(calls, 'utf8') : '').split('\n').filter((l) => l.startsWith('hatchabot '));
    return { run, docker, settings, daemonSeen, config, cli, bin, app, home };
  }

  it.each(['gate cli', 'hatchabot'])('the context the service wrote down, with no CLI call before creation (%s)', (cli) => {
    const parent = temp('hb-gate:temp-');
    vi.stubEnv('TMPDIR', parent);
    const g = gate({ record: 'made-up-engine' });
    expect(g.bin).not.toContain(':');
    expect(realpathSync(g.bin)).toBe(realpathSync(join(g.app, '..', 'bin')));
    const r = g.run({ HATCHABOT_CLI: cli === 'hatchabot' ? cli : join(g.bin, cli) });
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stdout).toContain('no such image');
    expect(g.cli()).toEqual([]);
    expect(g.docker()).toEqual(['docker image inspect (host= context=made-up-engine)', 'docker image inspect (host= context=made-up-engine)']);
  });

  it.each(['completed', 'missing container', 'provision failed', 'interrupted', 'list failed', 'no ID'])('uses the created ID after name reuse (%s)', (outcome) => {
    const g = gate();
    shim(g.bin, 'gate cli', `node -e 'console.log(JSON.stringify(process.argv.slice(1)))' -- "$@" >> "$HOME/cli-argv"
case "$1" in
  create) echo "$2" > "$HOME/created"
    ${outcome === 'no ID' ? ':' : "echo 'created-id fixture-id'"}
    printf 'creating "%s"…\\n' "$2"
    ${outcome === 'provision failed' ? 'echo "provisioning failed: fixture" >&2; exit 1' : ''}
    ${outcome === 'interrupted' ? `# Fill the pipe so the gate has read the ID before the signal.
    for ((i=0; i<8192; i++)); do printf '%0256d\\n' 0; done
    kill -TERM "$PPID"; exit 1` : ''}
    echo '"renamed" is RUNNING.' ;;
  list) ${outcome === 'list failed' ? 'exit 1' : ''}
    # The replacement has the original name. After image try it is FAILED while the original rebuilds.
    state=RUNNING
    if [ -f "$HOME/rebuilding" ]; then state=PROVISIONING; rm "$HOME/rebuilding"; fi
    printf '[{"name":"%s","id":"replacement","slug":"replacement","state":"FAILED"},{"name":"renamed","id":"fixture-id","slug":"fixture-slug","state":"%s"}]\\n' "$(cat "$HOME/created")" "$state" ;;
  image) touch "$HOME/rebuilding"; echo rebuilding ;;
  delete) [ "$#" = 3 ] && [ "$2" = fixture-id ] && [ "$3" = --yes ] ;;
  *) exit 1 ;;
esac`);
    shim(g.bin, 'sleep', 'exit 0');
    shim(g.bin, 'docker', `case "$1 $2" in
  'image inspect') [[ "$*" == *openclaw-version* ]] && echo 2026.7.1 ;;
  'ps --format') ${outcome === 'completed' ? 'printf "%s\\n" hatchabot-fixture-slug-other hatchabot-fixture-slug-fixture-' : 'exit 1'} ;;
  'inspect '*) echo "$2" > "$HOME/inspected" ;;
esac`);
    copyFileSync('scripts/gateway-tool.cjs', join(g.app, 'scripts/gateway-tool.cjs'));
    copyCoreLiveHelpers(g.app);
    const r = g.run();
    expect(r.status, r.stderr).toBe(outcome === 'interrupted' ? 143 : 1);
    // create runs as a background job writing to a file of its own (HB-2029: $! from a process
    // substitution is unset on a Mac's bash 3.2), and the file goes with the gate, however it ends.
    expect(readdirSync(g.home).filter((f) => f.startsWith('candidate-gate.'))).toEqual([]);
    const calls: string[][] = readFileSync(join(g.home, 'cli-argv'), 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line));
    const name = readFileSync(join(g.home, 'created'), 'utf8').trim();
    expect(name).toMatch(/^gate-/);
    expect(calls[0]).toEqual(['create', name, '--print-id', '--no-telegram', '--timeout', '10', '--persona', expect.stringContaining('gate-test agent')]);
    if (outcome === 'no ID') {
      expect(r.stdout).toContain('create did not return an agent ID');
      expect(calls).toHaveLength(1);
      return;
    }
    expect(calls.filter(([command]) => command === 'delete')).toEqual([['delete', 'fixture-id', '--yes']]);
    if (outcome === 'provision failed' || outcome === 'interrupted') {
      expect(calls.map(([cmd]) => cmd)).toEqual(['create', 'delete']);
    } else if (outcome === 'completed' || outcome === 'missing container') {
      expect(calls).toContainEqual(['image', 'try', 'fixture-id', 'hatchabot-runtime:made-up']);
      if (outcome === 'completed') {
        expect(r.stdout).toContain('✓ pin it to the candidate and rebuild');
        expect(readFileSync(join(g.home, 'inspected'), 'utf8').trim()).toBe('hatchabot-fixture-slug-fixture-');
        expect(calls).toContainEqual(['ask', 'fixture-id', expect.stringContaining('PING-')]);
        expect(calls).toContainEqual(['console', 'fixture-id', '--check']);
      } else expect(r.stdout).toContain('no running container for fixture-slug');
    }
  });

  // create is a background job (HB-2029), which a non-interactive bash shields from the terminal's
  // Ctrl-C: the gate's clean-up ends it, as the process substitution it was ended with the gate.
  // Just after starting it: bash gives a job's pid to a variable in a command of its own, and a
  // signal before that one left the gate without a pid to end (HB-2123; one run in seventy of the
  // first case, on a crowded CPU). The copy run here waits half a second between the two.
  it.each(["during create's readiness wait", 'just after starting create, its pid not yet taken'])('stopped %s, the gate ends create too, and deletes the agent', async (when) => {
    const g = gate();
    if (when.startsWith('just after')) {
      const script = join(g.app, 'scripts', 'candidate-gate.sh');
      const parts = readFileSync(script, 'utf8').split('\ncreate_pid=$!\n');
      expect(parts, 'the line that takes create\'s pid').toHaveLength(2);
      writeFileSync(script, parts.join(`\n${shellWord(systemTool('sleep'))} 0.5\ncreate_pid=$!\n`));
    }
    const pidFile = join(g.home, 'create-pid'), ended = join(g.home, 'create-ended');
    // The stand-in holds none of the gate's output, so the run returns when the gate ends; ended,
    // it ends its sleep and leaves a mark.
    shim(g.bin, 'gate cli', `case "$1" in
  create) exec 2>/dev/null
    echo 'created-id fixture-id'; echo "$$" > ${shellWord(pidFile)}
    trap 'kill $(jobs -p) 2>/dev/null; : > ${shellWord(ended)}; exit 143' TERM
    kill -TERM "$PPID"
    ${shellWord(systemTool('sleep'))} 300 & wait ;;
  delete) echo "$*" >> "$HOME/deleted" ;;
  *) exit 1 ;;
esac`);
    shim(g.bin, 'docker', `case "$1 $2" in
  'image inspect') [[ "$*" == *openclaw-version* ]] && echo 2026.7.1 ;;
esac`);
    const r = g.run();
    try {
      expect(r.status, r.stdout + r.stderr).toBe(143);
      await until('create to be ended by the gate\'s clean-up', () => existsSync(ended));
    } finally {
      // Left running (the check failed): ended here, by its own pid, so its sleep goes too.
      if (!existsSync(ended) && existsSync(pidFile)) try { process.kill(Number(readFileSync(pidFile, 'utf8')), 'SIGTERM'); } catch { /* gone */ }
    }
    expect(readFileSync(join(g.home, 'deleted'), 'utf8')).toBe('delete fixture-id --yes\n');
    expect(readdirSync(g.home).filter((f) => f.startsWith('candidate-gate.'))).toEqual([]);
  });

  // The server makes the agent create asked it for whether or not create is still there to be told
  // (HB-2123): no ID came, and the gate said nothing of the agent it left on the install. With the
  // real CLI and a terminal's Ctrl-C: test/candidateGateStopped.test.ts.
  it.each(['listed at once', 'listed at the third look', 'never listed', 'to be kept', 'its delete ended each time'])('stopped before create had the server\'s answer, the gate finds its agent by name and deletes it by ID, or names it (%s)', (outcome) => {
    const g = gate();
    shim(g.bin, 'gate cli', `echo "$*" >> "$HOME/cli"
case "$1" in
  create) exec 2>/dev/null; echo "$2" > "$HOME/created"; kill -TERM "$PPID"; exec ${shellWord(systemTool('sleep'))} 60 ;;
  list) echo look >> "$HOME/looks"
    if [ "$(wc -l < "$HOME/looks")" -lt ${outcome === 'listed at the third look' ? 3 : outcome === 'never listed' ? 99 : 1} ]; then echo '[{"name":"another","id":"other-id"}]'
    else printf '[{"name":"another","id":"other-id"},{"name":"%s","id":"fixture-id"}]\\n' "$(cat "$HOME/created")"; fi ;;
  delete) ${outcome === 'its delete ended each time' ? 'exit 130' : ''} ;;
  *) exit 1 ;;
esac`);
    shim(g.bin, 'sleep', 'exit 0');
    shim(g.bin, 'docker', `case "$1 $2" in
  'image inspect') [[ "$*" == *openclaw-version* ]] && echo 2026.7.1 ;;
esac`);
    const r = g.run({}, ...(outcome === 'to be kept' ? ['--keep'] : []));
    expect(r.status, r.stdout + r.stderr).toBe(143);
    const name = readFileSync(join(g.home, 'created'), 'utf8').trim();
    const said = r.stdout.split(`Stopped while ${name} was being created`)[1];
    const deleted = readFileSync(join(g.home, 'cli'), 'utf8').split('\n').filter((l) => l.startsWith('delete'));
    if (outcome === 'never listed') expect([deleted, said]).toEqual([[], expect.stringContaining(`hatchabot delete ${name} --yes`)]);
    else if (outcome === 'to be kept') expect([deleted, said]).toEqual([[], expect.stringContaining(`kept: ${name}`)]);
    else if (outcome === 'its delete ended each time') expect([deleted, said]).toEqual([Array(3).fill('delete fixture-id --yes'), expect.stringMatching(new RegExp(`If ${name} is still in the app, .*hatchabot delete fixture-id --yes`))]);
    else expect([deleted, said]).toEqual([['delete fixture-id --yes'], expect.stringContaining(`cleaned up: ${name} deleted`)]);
  });

  it.each(['Linux', 'Darwin'] as const)('uses DOCKER_CONTEXT alone from .env ahead of the recorded context (%s)', (platform) => {
    const context = platform === 'Darwin' ? 'made-up-${ENGINE:-other}' : 'made-up-other';
    const named = gate({ platform, record: 'made-up-engine', dotenv: `DOCKER_CONTEXT=${context}\n` });
    expect(named.run().status).toBe(1);
    expect(named.docker()[0]).toBe('docker image inspect (host= context=made-up-other)');
  });

  it('the daemon .env in its folder names, or this shell\'s, over the record; a record whose context is gone is said, and the gate goes to the current one; with no service-env.sh beside it, as before', () => {
    const host = gate({ record: 'made-up-engine', dotenv: 'DOCKER_HOST=unix:///made-up/engine.sock\n' });
    expect(host.run().status).toBe(1);
    expect(host.docker()[0]).toBe('docker image inspect (host=unix:///made-up/engine.sock context=current)');
    const shell = gate({ record: 'made-up-engine' });
    expect(shell.run({ DOCKER_CONTEXT: 'made-up-desktop' }).status).toBe(1);
    expect(shell.docker()[0]).toBe('docker image inspect (host= context=made-up-desktop)');
    const gone = gate({ record: 'made-up-gone' });
    recordBoundedProbe(gone.bin);
    const r = gone.run();
    expect(readFileSync(join(gone.home, 'bounded-probes'), 'utf8')).toBe('made-up-gone\n');
    expect(r.stderr).toContain('The docker context "made-up-gone" Hatchabot\'s service runs its agents on');
    expect(gone.docker()[0]).toBe('docker image inspect (host= context=current)');
    const alone = gate({ record: 'made-up-engine', serviceEnv: false });
    expect(alone.run().status).toBe(1);
    expect(alone.docker()[0]).toBe('docker image inspect (host= context=current)');
  });

  it.each(['Linux', 'Darwin'] as const)('the rest of the daemon settings .env gives the service, each one this shell does not set: a TLS daemon with its certificates, and the record\'s context looked for in .env\'s docker config (S14 review 1 #4, %s)', (platform) => {
    // launchd sources .env with Bash. Its expansion distinguishes that reader from systemd's.
    const host = platform === 'Darwin' ? 'tcp://${ENGINE:-127.0.0.1}:2376' : 'tcp://127.0.0.1:2376';
    const tls = gate({ platform, dotenv: `DOCKER_HOST=${host}\nDOCKER_TLS_VERIFY=1\nDOCKER_CERT_PATH=/made-up/certs\n` });
    expect(tls.run().status).toBe(1);
    expect(tls.docker()[0]).toBe('docker image inspect (host=tcp://127.0.0.1:2376 context=current)');
    expect(tls.settings()).toBe('tls=1 certs=/made-up/certs config=');
    // The record names a context that only .env's DOCKER_CONFIG has: found there, not said gone.
    const own = gate({ platform, record: 'made-up-configured' });
    writeFileSync(join(own.config, '..', 'app', '.env'), `DOCKER_CONFIG=${platform === 'Darwin' ? shellWord(own.config) : own.config}\n`);
    const r = own.run();
    expect(r.stderr).not.toContain('made-up-configured" Hatchabot\'s service runs its agents on');
    expect(own.docker()[0]).toBe('docker image inspect (host= context=made-up-configured)');
    expect(own.settings()).toBe(`tls= certs= config=${own.config}`);
    // Without it in .env, the record's context is not found, said, and the gate goes to the current one.
    const probe = gate({ platform, record: 'made-up-configured' });
    const unset = probe.run();
    expect(unset.stderr).toContain('The docker context "made-up-configured" Hatchabot\'s service runs its agents on');
    expect(probe.docker()[0]).toBe('docker image inspect (host= context=current)');
    // Both named in .env: its DOCKER_HOST, as the service takes it.
    const both = gate({ platform, dotenv: 'DOCKER_HOST=unix:///made-up/engine.sock\nDOCKER_CONTEXT=made-up-other\n' });
    expect(both.run().status).toBe(1);
    expect(both.docker()[0]).toBe('docker image inspect (host=unix:///made-up/engine.sock context=current)');
    // This shell's own setting wins over .env's, per setting, as restore-drill.sh's export does.
    const mine = gate({ platform, dotenv: 'DOCKER_HOST=tcp://127.0.0.1:2376\nDOCKER_TLS_VERIFY=1\nDOCKER_CERT_PATH=/made-up/certs\n' });
    expect(mine.run({ DOCKER_CERT_PATH: '/made-up/my-certs' }).status).toBe(1);
    expect(mine.settings()).toBe('tls=1 certs=/made-up/my-certs config=');
  });

  it.each(['Linux', 'Darwin'] as const)('DOCKER_TLS .env gives the service goes with its other daemon settings, as upgrade.sh carries it; one this shell has, even exported empty, wins, as for the others (HB-1973, %s)', (platform) => {
    const dotenv = 'DOCKER_HOST=tcp://127.0.0.1:2376\nDOCKER_TLS=1\nDOCKER_CERT_PATH=/made-up/certs\n';
    const tls = gate({ platform, dotenv });
    expect(tls.run().status).toBe(1);
    expect(tls.daemonSeen()).toBe('host=tcp://127.0.0.1:2376 tls=1 certs=/made-up/certs');
    // Both at once: this shell's empty DOCKER_TLS (TLS off) and DOCKER_CERT_PATH over .env's.
    const off = gate({ platform, dotenv });
    expect(off.run({ DOCKER_TLS: '', DOCKER_CERT_PATH: '' }).status).toBe(1);
    expect(off.daemonSeen()).toBe('host=tcp://127.0.0.1:2376 tls= certs=');
    const none = gate({ platform, dotenv: 'DOCKER_HOST=tcp://127.0.0.1:2376\n' });
    expect(none.run().status).toBe(1);
    expect(none.daemonSeen()).toBe('host=tcp://127.0.0.1:2376 tls=unset certs=unset');
    const mine = gate({ platform, dotenv: 'DOCKER_HOST=tcp://127.0.0.1:2376\n' });
    expect(mine.run({ DOCKER_TLS: '1' }).status).toBe(1);
    expect(mine.daemonSeen()).toBe('host=tcp://127.0.0.1:2376 tls=1 certs=unset');
  });
});

it.each([false, true])('the autonomous regression uses the spaced CLI to remove its task and agent (early exit %s)', (early) => {
  const home = temp('hb-regress-'), bin = fixtureBin(home, dirs);
  const path = fixtureToolPath(bin, ['bash', 'cat', 'date', 'grep', 'head', 'od', 'rm', 'sed', 'seq', 'tail', 'touch', 'tr']);
  shim(bin, 'sleep', 'exit 0');
  symlinkSync(process.execPath, join(bin, 'node'));
  shim(bin, 'fixture cli', `echo "$*" >> "$HOME/calls"
case "$1" in
  create) echo "$2" > "$HOME/name"; ${early ? 'exit 1;' : ''} printf '"%s" is RUNNING.\\n' "$2" ;;
  list) if [ -e "$HOME/deleted" ]; then echo '[]'; else printf '[{"name":"%s","state":"RUNNING"}]\\n' "$(cat "$HOME/name")"; fi ;;
  ask) case "$3" in *PING-*) echo "$3" ;; *BANANA-*) echo "$3" | grep -o 'BANANA-[a-f0-9]*' > "$HOME/word" ;; *) cat "$HOME/word" ;; esac ;;
  tasks) case "\${3:-}" in
    add) touch "$HOME/task"; echo 'task "heartbeat" added'; echo "\${!#}" > "$HOME/beat" ;;
    run) printf '{"status":"ok","summary":"%s","runAtMs":1}\\n' "$(cat "$HOME/beat")" ;;
    runs) printf '[{"status":"ok","summary":"%s","runAtMs":30000}]\\n' "$(cat "$HOME/beat")" ;;
    pause) touch "$HOME/paused" ;;
    rm) [ "$4" = heartbeat ] && [ "$5" = --yes ] && rm "$HOME/task" ;;
    --json) if [ -e "$HOME/task" ]; then echo '[{"name":"heartbeat"}]'; else echo '[]'; fi ;;
    '') if [ -e "$HOME/paused" ]; then echo 'heartbeat off every 1m'; else echo 'heartbeat on every 1m'; fi ;;
  esac ;;
  delete) [ "$#" = 3 ] && [ "$2" = "$(cat "$HOME/name")" ] && [ "$3" = --yes ] && touch "$HOME/deleted" ;;
esac`);
  const cli = join(bin, 'fixture cli');
  const script = join(home, 'regress-autonomous.sh');
  copyFileSync('scripts/regress-autonomous.sh', script);
  const spawnSync = fixtureLauncher(home, home, path);
  const r = spawnSync('bash', [script], {
    cwd: home, encoding: 'utf8', timeout: 20_000, env: scriptEnv(home, path, { TMPDIR: home, HATCHABOT_CLI: cli }),
  });
  expect(r.status, r.stdout + r.stderr).toBe(early ? 1 : 0);
  expect(existsSync(join(home, 'deleted'))).toBe(true);
  const name = readFileSync(join(home, 'name'), 'utf8').trim();
  expect(readFileSync(join(home, 'calls'), 'utf8').split('\n')).toContain(`delete ${name} --yes`);
});

describe('scripts/migrate-rename-host.sh', () => {
  const tools = ['bash', 'chmod', 'cmp', 'cut', 'dirname', 'git', 'grep', 'ln', 'mkdir',
    'mktemp', 'mv', 'rm', 'sed', 'seq', 'stat', 'touch', 'tr', 'wc'];

  function migration(root: string, home: string, bin: string) {
    const cwd = join(root, 'caller');
    mkdirSync(cwd);
    const parent = dirname(root);
    let ceiling = parent;
    if (parent.includes(':')) {
      // Git splits its ceilings on colons, then canonicalizes each entry.
      const alias = mkdtempSync('/tmp/hb-ceiling-'); dirs.push(alias);
      ceiling = join(alias, 'parent');
      symlinkSync(parent, ceiling);
    }
    const path = fixtureToolPath(bin, tools);
    const spawnSync = fixtureLauncher(root, home, path);
    const env = scriptEnv(home, path, {
      TMPDIR: home, GIT_ALLOW_PROTOCOL: 'file', GIT_CEILING_DIRECTORIES: ceiling,
    });
    const git = (cwd: string, ...args: string[]) => {
      const result = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
      expect(result.status, result.error?.message ?? result.stderr).toBe(0);
      return result.stdout;
    };
    git(root, 'init', '-q', '-b', 'fixture');
    expect(lstatSync(join(root, '.git')).isDirectory()).toBe(true);
    expect(env.GIT_ALLOW_PROTOCOL).toBe('file');
    expect(env.GIT_CEILING_DIRECTORIES!.split(':')).toEqual([ceiling]);
    expect(realpathSync(ceiling)).toBe(realpathSync(parent));
    expect(git(cwd, 'rev-parse', '--show-toplevel').trimEnd()).toBe(realpathSync(root));
    const migrationScript = join(root, 'migrate-rename-host.sh');
    copyFileSync('scripts/migrate-rename-host.sh', migrationScript);
    copyFileSync('scripts/service-env.sh', join(root, 'service-env.sh'));
    // The new release, at a tag, in a local origin.
    const src = join(root, 'src'); mkdirSync(join(src, 'deploy'), { recursive: true });
    writeFileSync(join(src, 'package.json'), '{"name":"x","version":"1.1.0"}\n');
    copyFileSync('deploy/hatchabot.service', join(src, 'deploy/hatchabot.service'));
    git(src, 'init', '-q', '-b', 'main'); git(src, 'add', '-A'); git(src, 'commit', '-q', '-m', 'v1'); git(src, 'tag', 'v1.1.0');
    return { spawnSync, cwd, env, src, git, migrationScript };
  }

  it.each([false, true])('writes env files privately and bounds health requests (timeout=%s, HB-0623)', (timeout) => {
    const root = temp('hb-migrate-');
    const home = join(root, "home's $HOME-$(exit 3)-$$"), bin = fixtureBin(root, dirs);
    mkdirSync(home);
    const { spawnSync, cwd, env, src, migrationScript } = migration(root, home, bin);
    // The old AgentClaw install.
    const old = join(home, 'agentclaw'); mkdirSync(join(old, 'data'), { recursive: true });
    writeFileSync(join(old, '.env'), 'AGENTCLAW_SECRET_KEY=made-up-key\nPORT=8080\n');
    writeFileSync(join(old, 'data', 'agentclaw.sqlite'), 'db');
    mkdirSync(join(home, '.config', 'agentclaw'), { recursive: true });
    writeFileSync(join(home, '.config', 'agentclaw', 'env'), 'AGENTCLAW_URL=http://127.0.0.1:8080\n');
    const modes = join(root, 'modes.log');
    for (const t of ['docker', 'npm']) shim(bin, t, 'exit 0');
    // As systemd answers: "inactive" for a unit it does not have.
    shim(bin, 'systemctl', 'case "$*" in *"show -p ActiveState"*) echo inactive ;; esac\nexit 0');
    shim(bin, 'uname', 'echo Linux');
    shim(bin, 'curl', `case " $* " in *" --connect-timeout 3 --max-time 5 "*) ;; *) exit 99 ;; esac\necho 'HATCHABOT_VERSION="1.1.0"'\nexit ${timeout ? 28 : 0}`);
    shim(bin, 'sleep', 'exit 0');
    symlinkSync(process.execPath, join(bin, 'node'));
    // chmod notes each file's mode as it was BEFORE the chmod.
    shim(bin, 'chmod', `for a in "$@"; do [ -f "$a" ] && echo "$a $(stat -c %a "$a")" >> ${shellWord(modes)}; done\nexec /bin/chmod "$@"`);
    const r = spawnSync('bash', ['-c', 'umask 022; exec bash "$@"', '_', migrationScript, 'v1.1.0', '--yes', '--old', old], {
      cwd, encoding: 'utf8', timeout: 60_000, env: { ...env, HATCHABOT_REPO: src },
    });
    expect(r.status, r.stdout + r.stderr).toBe(timeout ? 1 : 0);
    const install = join(home, 'hatchabot-prod');
    const cliBin = join(install, 'node_modules', '.bin');
    mkdirSync(cliBin, { recursive: true });
    shim(cliBin, 'tsx', 'printf "%s\\n" "$PWD" "$@"');
    const launch = spawnSync(join(home, '.local/bin/hatchabot'), ['one argument', '$HOME'], {
      cwd: home, env, encoding: 'utf8',
    });
    expect(launch.status, launch.stderr).toBe(0);
    expect(launch.stdout.trimEnd().split('\n')).toEqual([install, 'src/cli.ts', 'one argument', '$HOME']);
    const unit = readFileSync(join(home, '.config/systemd/user/hatchabot.service'), 'utf8');
    expect(unit.split('\n')).toContain(`WorkingDirectory=${install}`);
    expect(unit.split('\n')).toContain(`ExecStart="${install}/scripts/with-docker.sh" node --import ./node_modules/tsx/dist/loader.mjs src/index.ts`);
    if (timeout) {
      expect(r.stdout).toMatch(/health checks.*timed out \(5 seconds per request\)/);
      expect(r.stdout).not.toContain('serving Hatchabot 1.1.0');
    }
    const seen = readFileSync(modes, 'utf8').split('\n').filter((l) => /\/(\.env|env)\s/.test(l));
    expect(seen.length).toBeGreaterThanOrEqual(2);
    for (const l of seen) expect(l, l).toMatch(/ 600$/);
    expect(existsSync(join(home, 'hatchabot-prod', '.env'))).toBe(true);
    expect(readdirSync(join(home, 'hatchabot-data'))).toContain('hatchabot.sqlite');
  });

  /**
   * An old AgentClaw install and a local origin at v1.1.0, in a sandbox: a
   * temp HOME, shims for systemctl, docker, npm, curl and sleep (systemctl's
   * calls noted in `calls`; by default it answers as systemd does for units
   * it does not have, "inactive"), git with no hooks.
   */
  function legacy(systemctl = 'case "$*" in *"show -p ActiveState"*) echo inactive ;; esac\nexit 0', oldEnv = 'AGENTCLAW_SECRET_KEY=made-up-old-key\nPORT=8080\n') {
    const root = temp('hb-migrate-');
    const home = join(root, 'home'), bin = fixtureBin(root, dirs);
    mkdirSync(home);
    const { spawnSync, cwd, env, src, git, migrationScript } = migration(root, home, bin);
    const old = join(home, 'agentclaw'); mkdirSync(join(old, 'data'), { recursive: true });
    writeFileSync(join(old, '.env'), oldEnv);
    writeFileSync(join(old, 'data', 'agentclaw.sqlite'), 'old-db');
    writeFileSync(join(old, 'data', 'agentclaw.sqlite-wal'), 'old-wal');
    const calls = join(root, 'calls.log');
    shim(bin, 'systemctl', `echo "systemctl $*" >> ${shellWord(calls)}\n${systemctl}`);
    for (const t of ['docker', 'npm']) shim(bin, t, `echo "${t} $*" >> ${shellWord(calls)}`);
    shim(bin, 'uname', 'echo Linux');
    // The new service answers unless `down` is there (a connection refused).
    const down = join(root, 'down');
    shim(bin, 'curl', `[ -e ${shellWord(down)} ] && exit 7\necho 'HATCHABOT_VERSION="1.1.0"'`);
    shim(bin, 'sleep', 'exit 0');
    symlinkSync(process.execPath, join(bin, 'node'));
    const serving = (yes: boolean) => (yes ? rmSync(down, { force: true }) : writeFileSync(down, ''));
    const run = (extra: Record<string, string> = {}) => spawnSync('bash', [migrationScript, 'v1.1.0', '--yes', '--old', old], { cwd, encoding: 'utf8', timeout: 60_000, env: { ...env, ...extra, HATCHABOT_REPO: src } });
    const called = () => (existsSync(calls) ? readFileSync(calls, 'utf8') : '');
    return { home, old, src, bin, calls, run, called, git, serving };
  }

  it('a control plane still running after the stop: nothing is moved and the new service is not started (HB-1072)', () => {
    // The stop fails, and the old service is still up.
    const t = legacy(`case "$*" in
  *"show -p ActiveState --value agentclaw.service"*) echo active ;;
  *"show -p ActiveState"*) echo inactive ;;
  *" stop "*) exit 1 ;;
esac
exit 0`);
    const r = t.run();
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stdout).toMatch(/agentclaw\.service is still active after the stop — nothing was moved and the new service was not started/);
    // Its database, WAL and all, is where it was, a file and not a link.
    expect(readFileSync(join(t.old, 'data', 'agentclaw.sqlite'), 'utf8')).toBe('old-db');
    expect(readFileSync(join(t.old, 'data', 'agentclaw.sqlite-wal'), 'utf8')).toBe('old-wal');
    expect(existsSync(join(t.home, 'hatchabot-data', 'hatchabot.sqlite'))).toBe(false);
    expect(t.called()).not.toMatch(/enable --now hatchabot/);
    // It stopped before writing an env file of this install's at the destination (HB-1072 review).
    expect(existsSync(join(t.home, 'hatchabot-prod', '.env'))).toBe(false);
    // And says how to start what its stop did stop (review of HB-1072).
    expect(r.stdout).toContain('This run stopped what it could of AgentClaw (step 3) and does not start it again. To run AgentClaw until this is sorted out: systemctl --user start agentclaw.service agentclaw-backup.timer');
  });

  it('a systemd that cannot be asked (su or sudo -u: no session bus) is refused before anything changes (HB-1072 review)', () => {
    // Every call fails, as systemctl --user does with no session to reach.
    const t = legacy('echo "Failed to connect to bus: No medium found" >&2\nexit 1');
    const r = t.run();
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stdout).toContain('systemd could not be asked whether agentclaw.service is running (systemctl --user show failed or said nothing) — nothing was changed.');
    expect(r.stdout).toContain("Run this as the user the AgentClaw service runs as, in that user's own login session, not through su or sudo -u");
    expect(readFileSync(join(t.old, 'data', 'agentclaw.sqlite'), 'utf8')).toBe('old-db');
    expect(existsSync(join(t.home, 'hatchabot-data'))).toBe(false);
    expect(existsSync(join(t.home, 'hatchabot-prod'))).toBe(false);
    // Asked, and nothing else: no tag, no package, no stop.
    expect(t.called().trimEnd().split('\n')).toEqual(['systemctl --user show -p ActiveState --value agentclaw.service']);
    expect(r.stdout).not.toContain('systemctl --user start'); // nothing was stopped, so nothing to start again
  });

  it('a backup of AgentClaw running is refused before anything is stopped (review of HB-1072)', () => {
    const t = legacy(`case "$*" in
  *"show -p ActiveState --value agentclaw-backup.service"*) echo activating ;;
  *"show -p ActiveState"*) echo inactive ;;
esac
exit 0`);
    const r = t.run();
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stdout).toContain('   A backup of AgentClaw is running (agentclaw-backup.service is activating) — nothing was changed: it reads the database this would move.');
    expect(r.stdout).toContain('   Let it finish (systemctl --user status agentclaw-backup.service says when it has), then run this again.');
    expect(t.called().split('\n').filter(Boolean).every((l) => l.startsWith('systemctl --user show -p ActiveState'))).toBe(true);
    expect(readFileSync(join(t.old, 'data', 'agentclaw.sqlite'), 'utf8')).toBe('old-db');
    expect(existsSync(join(t.home, 'hatchabot-prod'))).toBe(false);
  });

  it.each([
    ['empty', () => ''],
    ['naming only the database', (old: string) => `AGENTCLAW_DB=${join(old, 'data', 'agentclaw.sqlite')}\n`],
  ])('an old .env %s migrates whole: the env file is written and the database moves (review of HB-1072)', (_what, oldEnv) => {
    const t = legacy();
    writeFileSync(join(t.old, '.env'), oldEnv(t.old));
    const r = t.run();
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(readFileSync(join(t.home, 'hatchabot-prod', '.env'), 'utf8')).toBe(`HATCHABOT_DB=${join(t.home, 'hatchabot-data', 'hatchabot.sqlite')}\n`);
    expect(readFileSync(join(t.home, 'hatchabot-data', 'hatchabot.sqlite'), 'utf8')).toBe('old-db');
    expect(t.called()).toMatch(/enable --now hatchabot\.service/);
  });

  it('export lines are renamed as plain ones are, and an exported database line goes for the one it pins (HB-1232)', () => {
    const t = legacy();
    writeFileSync(join(t.old, '.env'), `export AGENTCLAW_SECRET_KEY=made-up-old-key\nexport  AGENTCLAW_DB=${join(t.old, 'data', 'agentclaw.sqlite')}\nAGENTCLAW_PREFIX=agentclaw\nexport PORT=8080\n# AGENTCLAW_NOTE stays a comment\n`);
    const r = t.run();
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(readFileSync(join(t.home, 'hatchabot-prod', '.env'), 'utf8')).toBe(
      `export HATCHABOT_SECRET_KEY=made-up-old-key\nHATCHABOT_PREFIX=agentclaw\nexport PORT=8080\n# AGENTCLAW_NOTE stays a comment\nHATCHABOT_DB=${join(t.home, 'hatchabot-data', 'hatchabot.sqlite')}\n`);
    expect(readFileSync(join(t.home, 'hatchabot-data', 'hatchabot.sqlite'), 'utf8')).toBe('old-db');
  });

  it('a run that fails after the stop says how to start AgentClaw again, and leaves no part-written .env (review of HB-1072)', () => {
    const t = legacy();
    const units = join(t.home, '.config', 'systemd', 'user'); mkdirSync(units, { recursive: true });
    writeFileSync(join(units, 'agentclaw-mgmt-bot.service'), '[Service]\n');
    // The rename of the finished .env fails, as on a disk that just filled.
    const bin = t.bin;
    shim(bin, 'mv', 'case "$*" in */hatchabot-prod/.env) echo "mv: cannot move: No space left on device" >&2; exit 1 ;; esac\nexec /bin/mv "$@"');
    const r = t.run();
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stdout).toContain('   This run stopped what it could of AgentClaw (step 3) and does not start it again. To run AgentClaw until this is sorted out: systemctl --user start agentclaw.service agentclaw-backup.timer agentclaw-mgmt-bot.service');
    const prod = join(t.home, 'hatchabot-prod');
    expect(readdirSync(prod).filter((f) => f.startsWith('.env'))).toEqual([]); // neither .env nor its temp
    expect(readFileSync(join(t.old, 'data', 'agentclaw.sqlite'), 'utf8')).toBe('old-db');
    expect(t.called()).toMatch(/systemctl --user stop/);
    expect(t.called()).not.toMatch(/enable --now hatchabot/);
    // Once the disk has room again, the same command finishes the move.
    rmSync(join(bin, 'mv'));
    const again = t.run();
    expect(again.status, again.stdout + again.stderr).toBe(0);
    expect(again.stdout).not.toContain('systemctl --user start');
  });

  it.each([
    ['running', 'active', 'Do not start AgentClaw again: hatchabot.service is active, on the moved database, and the two would run the same agents.'],
    ['starting again', 'activating', 'Do not start AgentClaw again yet: hatchabot.service is activating and may be starting on the moved database, and the two would run the same agents.'],
    ['stopped after a failed start', 'failed', undefined],
  ])('a start of the new units that fails part way, the new service %s: it says to start AgentClaw again only when that is safe (HB-1237)', (_what, state, dont) => {
    // The service starts, its backup timer does not.
    const t = legacy(`case "$*" in
  *"show -p ActiveState --value hatchabot.service"*) echo ${state} ;;
  *"show -p ActiveState"*) echo inactive ;;
  *"enable --now hatchabot.service hatchabot-backup.timer"*) echo "Failed to start hatchabot-backup.timer" >&2; exit 1 ;;
esac
exit 0`);
    const r = t.run();
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(readFileSync(join(t.home, 'hatchabot-data', 'hatchabot.sqlite'), 'utf8')).toBe('old-db');
    const start = 'To run AgentClaw until this is sorted out: systemctl --user start agentclaw.service agentclaw-backup.timer';
    if (!dont) {
      expect(r.stdout).toContain(start);
      expect(r.stdout).not.toContain('Do not start AgentClaw');
    } else {
      expect(r.stdout).not.toContain(start);
      expect(r.stdout).toContain(`   ${dont}`);
      // Never "serves": one that cannot boot reads active or activating between its tries (review of HB-1237).
      expect(r.stdout).not.toContain('serves the moved database');
      expect(r.stdout).toContain('   To go back to AgentClaw instead: systemctl --user disable --now hatchabot.service hatchabot-backup.timer, then systemctl --user start agentclaw.service agentclaw-backup.timer');
    }
  });

  it.each([
    // systemd answers before the stop, not after it: the run stops before it moves anything.
    ['systemd stops answering after the stop', `case "$*" in
  *" stop "*) touch "$HOME/stopped" ;;
  *"show -p ActiveState"*) [ -e "$HOME/stopped" ] && exit 1; echo inactive ;;
esac
exit 0`, () => {}],
    // A hatchabot.service of another install's runs; this run fails writing its .env, before any move.
    ['a hatchabot.service runs that this run did not start', `case "$*" in
  *"show -p ActiveState --value hatchabot.service"*) echo active ;;
  *"show -p ActiveState"*) echo inactive ;;
esac
exit 0`, (bin: string) => shim(bin, 'mv', 'case "$*" in */hatchabot-prod/.env) echo "mv: cannot move: No space left on device" >&2; exit 1 ;; esac\nexec /bin/mv "$@"')],
  ])('a run that ends before it moved the database or started anything, %s: AgentClaw may start again (review of HB-1237)', (_what, systemctl, prepare) => {
    const t = legacy(systemctl);
    prepare(t.bin);
    const r = t.run();
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(readFileSync(join(t.old, 'data', 'agentclaw.sqlite'), 'utf8')).toBe('old-db');
    expect(existsSync(join(t.home, 'hatchabot-data', 'hatchabot.sqlite'))).toBe(false);
    expect(r.stdout).toContain('To run AgentClaw until this is sorted out: systemctl --user start agentclaw.service agentclaw-backup.timer');
    expect(r.stdout).not.toContain('Do not start AgentClaw');
  });

  it('a run that ends between moving the database and linking its old path says to link it before AgentClaw starts (review of HB-1237)', () => {
    const t = legacy(`case "$*" in
  *"show -p ActiveState"*) echo inactive ;;
esac
exit 0`);
    shim(t.bin, 'ln', 'case "$*" in *agentclaw.sqlite) echo "ln: failed to create symbolic link: Input/output error" >&2; exit 1 ;; esac\nexec /bin/ln "$@"');
    const r = t.run();
    expect(r.status, r.stdout + r.stderr).toBe(1);
    const moved = join(t.home, 'hatchabot-data', 'hatchabot.sqlite'), old = join(t.old, 'data', 'agentclaw.sqlite');
    expect(readFileSync(moved, 'utf8')).toBe('old-db');
    expect(existsSync(old)).toBe(false);
    expect(r.stdout).toContain(`   AgentClaw's database is at ${moved} now, and its old path does not lead there yet. Before starting AgentClaw, or running this again: ln -s "${moved}" "${old}"`);
    expect(r.stdout.indexOf('its old path does not lead there')).toBeLessThan(r.stdout.indexOf('systemctl --user start agentclaw.service'));
    // Linked as it says, a run again passes its checks and goes on.
    symlinkSync(moved, old);
    rmSync(join(t.bin, 'ln'));
    const again = t.run();
    expect(again.status, again.stdout + again.stderr).toBe(0);
    expect(readFileSync(moved, 'utf8')).toBe('old-db');
  });

  it('a run stopped after moving the backups, before the link at their old path, says so, and a run again makes the link (HB-1350)', () => {
    const t = legacy();
    const oldB = join(t.home, 'agentclaw-backups'), newB = join(t.home, 'hatchabot-backups');
    mkdirSync(join(oldB, '2026-10-01'), { recursive: true });
    writeFileSync(join(oldB, '2026-10-01', 'made-up.tgz'), 'set');
    // The link at the old path cannot be made, however it is made: a disk that just failed.
    const bin = t.bin;
    for (const tool of ['ln', 'mv']) shim(bin, tool, `case "\${@: -1}" in */agentclaw-backups) echo "${tool}: Input/output error" >&2; exit 1 ;; esac\nexec /bin/${tool} "$@"`);
    const r = t.run();
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(readFileSync(join(newB, '2026-10-01', 'made-up.tgz'), 'utf8')).toBe('set');
    expect(existsSync(oldB)).toBe(false);
    expect(r.stdout).toContain(`AgentClaw's backups are in ${newB} now, and ${oldB} does not lead there yet. Before starting AgentClaw:`);
    for (const tool of ['ln', 'mv']) rmSync(join(bin, tool));
    const again = t.run();
    expect(again.status, again.stdout + again.stderr).toBe(0);
    expect(readlinkSync(oldB)).toBe(newB);
    expect(readFileSync(join(oldB, '2026-10-01', 'made-up.tgz'), 'utf8')).toBe('set');
    expect(readdirSync(t.home).filter((n) => n.startsWith('agentclaw-backups'))).toEqual(['agentclaw-backups']); // nothing left beside it
  });

  it('a show that answers nothing is not taken for "not there" either (HB-1072 review)', () => {
    const t = legacy('exit 0');
    const r = t.run();
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stdout).toMatch(/systemd could not be asked whether agentclaw\.service is running/);
    expect(t.called().trimEnd().split('\n')).toEqual(['systemctl --user show -p ActiveState --value agentclaw.service']);
    expect(readFileSync(join(t.old, 'data', 'agentclaw.sqlite'), 'utf8')).toBe('old-db');
  });

  it('old units that are stopped, or not there, are no reason to stop: the database moves (HB-1072)', () => {
    // stop fails for units that are not loaded (exit 5); their state reads inactive.
    const t = legacy(`case "$*" in
  *"show -p ActiveState"*) echo inactive ;;
  *" stop "*) exit 5 ;;
esac
exit 0`);
    const r = t.run();
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(readFileSync(join(t.home, 'hatchabot-data', 'hatchabot.sqlite'), 'utf8')).toBe('old-db');
    expect(readFileSync(join(t.home, 'hatchabot-data', 'hatchabot.sqlite-wal'), 'utf8')).toBe('old-wal');
    expect(t.called()).toMatch(/enable --now hatchabot\.service/);
  });

  it('another Hatchabot install where it would go: refused before anything changes, its key and database kept (HB-1073)', () => {
    const t = legacy();
    const prod = join(t.home, 'hatchabot-prod'), data = join(t.home, 'hatchabot-data');
    // A working checkout of its own, as an install there has.
    t.git(t.home, 'clone', '-q', t.src, prod); mkdirSync(data, { recursive: true });
    const theirs = 'HATCHABOT_SECRET_KEY=made-up-other-key\nHATCHABOT_DB=' + join(data, 'hatchabot.sqlite') + '\n';
    writeFileSync(join(prod, '.env'), theirs);
    writeFileSync(join(data, 'hatchabot.sqlite'), 'other-db');
    const r = t.run();
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stdout).toMatch(/hatchabot-prod\/\.env belongs to another Hatchabot install: its HATCHABOT_SECRET_KEY is not this AgentClaw install's — nothing was changed/);
    expect(readFileSync(join(prod, '.env'), 'utf8')).toBe(theirs);
    expect(readFileSync(join(data, 'hatchabot.sqlite'), 'utf8')).toBe('other-db');
    expect(readFileSync(join(t.old, 'data', 'agentclaw.sqlite'), 'utf8')).toBe('old-db');
    // Not a tag, a package, or a unit touched.
    expect(t.called()).toBe('');
  });

  it('another install\'s database where its database would go, with no checkout: refused too (HB-1073)', () => {
    const t = legacy();
    mkdirSync(join(t.home, 'hatchabot-data'), { recursive: true });
    writeFileSync(join(t.home, 'hatchabot-data', 'hatchabot.sqlite'), 'other-db');
    const r = t.run();
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stdout).toMatch(/hatchabot\.sqlite is another install's database, not .*agentclaw\.sqlite moved there by an earlier run — nothing was changed/);
    expect(existsSync(join(t.home, 'hatchabot-prod'))).toBe(false);
    expect(readFileSync(join(t.home, 'hatchabot-data', 'hatchabot.sqlite'), 'utf8')).toBe('other-db');
    expect(t.called()).toBe('');
  });

  it('a backups folder of another install where its backups would go: refused, neither moved (HB-1073)', () => {
    const t = legacy();
    mkdirSync(join(t.home, 'agentclaw-backups', '2026-10-01'), { recursive: true });
    mkdirSync(join(t.home, 'hatchabot-backups', '2026-11-01'), { recursive: true });
    const r = t.run();
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stdout).toMatch(/hatchabot-backups is there already/);
    expect(readdirSync(join(t.home, 'hatchabot-backups'))).toEqual(['2026-11-01']);
    expect(t.called()).toBe('');
  });

  it('a link where its backups would go that leads nowhere: refused before anything changes (review of HB-1116)', () => {
    const t = legacy();
    mkdirSync(join(t.home, 'agentclaw-backups', '2026-10-01'), { recursive: true });
    symlinkSync(join(t.home, 'gone-backups'), join(t.home, 'hatchabot-backups'));
    const r = t.run();
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stdout).toMatch(/hatchabot-backups is there already/);
    expect(readlinkSync(join(t.home, 'hatchabot-backups'))).toBe(join(t.home, 'gone-backups'));
    expect(readdirSync(join(t.home, 'agentclaw-backups'))).toEqual(['2026-10-01']);
    expect(readFileSync(join(t.old, 'data', 'agentclaw.sqlite'), 'utf8')).toBe('old-db');
    expect(existsSync(join(t.home, 'hatchabot-data'))).toBe(false);
    expect(t.called()).toBe('');
  });

  it.each([
    ['no key line (the key set in the old unit)', 'PORT=8080\n'],
    ['the key written as export', 'export AGENTCLAW_SECRET_KEY=made-up-old-key\nPORT=8080\n'],
  ])('a re-run after a run that stopped past the env files is its own, with %s (HB-1073 review)', (_what, oldEnv) => {
    const t = legacy(undefined, oldEnv);
    t.serving(false);
    const first = t.run();
    expect(first.status, first.stdout + first.stderr).toBe(1);
    expect(first.stdout).toContain('not serving 1.1.0 yet');
    expect(existsSync(join(t.home, 'hatchabot-prod', '.env'))).toBe(true);
    t.serving(true);
    const again = t.run();
    expect(again.status, again.stdout + again.stderr).toBe(0);
    expect(again.stdout).toContain('serving Hatchabot 1.1.0');
  });

  it('a .env there that is not what it writes, with no key in the old .env to tell by: its own message, nothing changed (HB-1073 review)', () => {
    const t = legacy(undefined, 'PORT=8080\n');
    const prod = join(t.home, 'hatchabot-prod');
    t.git(t.home, 'clone', '-q', t.src, prod);
    writeFileSync(join(prod, '.env'), 'HATCHABOT_SECRET_KEY=made-up-other-key\nPORT=9090\n');
    const r = t.run();
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stdout).toContain(`${prod}/.env is there and is not what this migration writes from ${t.old}/.env, which has no AGENTCLAW_SECRET_KEY= line to tell by whose it is — nothing was changed.`);
    expect(r.stdout).toContain(`If it is this install's, from an earlier run, move it aside (mv ${prod}/.env ${prod}/.env.before) and run this again.`);
    expect(readFileSync(join(prod, '.env'), 'utf8')).toBe('HATCHABOT_SECRET_KEY=made-up-other-key\nPORT=9090\n');
    expect(t.called()).toBe('');
  });

  describe('its image tags go to the Docker the agents run on, as the old service had it, never this shell\'s (HB-1734)', () => {
    /** The legacy install, its docker client naming the daemon each call goes to; `made-up-engine` is a context it has. */
    function onDocker(oldEnv: string) {
      const t = legacy(undefined, `AGENTCLAW_SECRET_KEY=made-up-old-key\nPORT=8080\n${oldEnv}`);
      shim(t.bin, 'docker', `to="host=\${DOCKER_HOST:-} context=\${DOCKER_CONTEXT:-current}"
if [ "$1 $2" = 'context inspect' ]; then [ "$5" = made-up-engine ] && { echo made-up-engine; exit 0; }; echo "context \\"$5\\": context not found: fixture" >&2; exit 1; fi
echo "docker $1 ($to)" >> ${shellWord(t.calls)}
[ "$1" = images ] && echo 2026.7.1
# No hatchabot-runtime tag yet: the step makes it.
[ "$1" = image ] && exit 1
exit 0`);
      return t;
    }
    const shell = { DOCKER_HOST: 'unix:///made-up/desktop.sock', DOCKER_CONTEXT: 'made-up-desktop' };

    it('the daemon settings its .env names, not this shell\'s', () => {
      const t = onDocker('DOCKER_CONTEXT=made-up-engine\n');
      const r = t.run(shell);
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(t.called().split('\n').filter((l) => l.startsWith('docker '))).toEqual(['docker images (host= context=made-up-engine)', 'docker image (host= context=made-up-engine)', 'docker tag (host= context=made-up-engine)']);
    });

    /** The legacy install, its docker client noting the host and TLS each call has; `images` fails when `fails` is given. */
    function onTcp(oldEnv: string, fails = false) {
      const t = onDocker(oldEnv);
      shim(t.bin, 'docker', `echo "docker $1 (host=\${DOCKER_HOST:-} tls=\${DOCKER_TLS-unset})" >> ${shellWord(t.calls)}
${fails ? '[ "$1" = images ] && { echo "error during connect: made-up: connection refused" >&2; exit 1; }' : ''}
[ "$1" = images ] && echo 2026.7.1
[ "$1" = image ] && exit 1
exit 0`);
      return t;
    }
    const docker = (t: ReturnType<typeof onDocker>) => t.called().split('\n').filter((l) => l.startsWith('docker '));
    const untouched = (t: ReturnType<typeof onDocker>) => {
      expect(t.called()).not.toMatch(/docker tag|systemctl --user (stop|enable|disable)/);
      expect(existsSync(join(t.home, 'hatchabot-prod'))).toBe(false);
      expect(readFileSync(join(t.old, 'data', 'agentclaw.sqlite'), 'utf8')).toBe('old-db');
    };

    it('DOCKER_TLS as the rest of the daemon settings, as upgrade.sh has it: the one its .env sets, read as its unit reads it (the last assignment), never this shell\'s (HB-1973)', () => {
      for (const [where, oldEnv, tls] of [
        ['its .env', 'DOCKER_HOST=tcp://192.0.2.20:2376\nDOCKER_TLS=1\n', '1'],
        ['its .env, the last of two', 'DOCKER_HOST=tcp://192.0.2.9:2376\nDOCKER_TLS=\nDOCKER_HOST=tcp://192.0.2.20:2376\nDOCKER_TLS=1\n', '1'],
        ['its .env, emptied by the last', 'DOCKER_HOST=tcp://192.0.2.20:2376\nDOCKER_TLS=1\nDOCKER_TLS=\n', 'unset'],
        ['this shell', 'DOCKER_HOST=tcp://192.0.2.20:2376\n', 'unset'],
      ] as const) {
        const t = onTcp(oldEnv);
        const r = t.run({ ...shell, DOCKER_TLS: where === 'this shell' ? '1' : '' });
        expect(r.status, where + r.stdout + r.stderr).toBe(0);
        const at = `(host=tcp://192.0.2.20:2376 tls=${tls})`;
        expect(docker(t), where).toEqual([`docker images ${at}`, `docker image ${at}`, `docker tag ${at}`]);
      }
    });

    it('a Docker that cannot list its images ends the run at step 1, before anything is changed: a failed list is not an empty one (HB-1973 review)', () => {
      const t = onTcp('DOCKER_HOST=tcp://192.0.2.20:2376\nDOCKER_TLS=1\n', true);
      const r = t.run(shell);
      expect(r.status, r.stdout + r.stderr).toBe(1);
      expect(r.stderr).toContain('error during connect: made-up: connection refused');
      expect(r.stdout).toContain('✗ The Docker the agents run on (DOCKER_HOST=tcp://192.0.2.20:2376) could not list its images (above) — nothing was changed.');
      expect(docker(t)).toEqual(['docker images (host=tcp://192.0.2.20:2376 tls=1)']);
      untouched(t);
    });

    it('an old .env that cannot be read as its unit reads it, or no reader beside the script: refused at step 1, nothing changed, no Docker asked (HB-1973 review)', () => {
      const unread = onTcp('DOCKER_HOST=tcp://192.0.2.20:2376\nDOCKER_TLS=1\n');
      // A node that fails the reading of .env (systemd's rules, scripts/service-env.sh), and runs anything else.
      rmSync(join(unread.bin, 'node'));
      shim(unread.bin, 'node', `case "\${2:-}" in *'readFileSync(".env"'*) exit 1 ;; esac\nexec ${shellWord(process.execPath)} "$@"`);
      const r = unread.run(shell);
      expect(r.status, r.stdout + r.stderr).toBe(1);
      expect(r.stdout).toContain(`✗ Could not read ${unread.old}/.env as its service reads it, so the Docker its agents run on is not known — nothing was changed.`);
      expect(docker(unread)).toEqual([]);
      untouched(unread);
      const alone = onTcp('DOCKER_HOST=tcp://192.0.2.20:2376\n');
      rmSync(join(dirname(alone.home), 'service-env.sh'));
      const a = alone.run(shell);
      expect(a.status, a.stdout + a.stderr).toBe(1);
      expect(a.stdout).toMatch(/✗ .*service-env\.sh could not be read, so .*\/\.env cannot be read as its service reads it — nothing was changed\./);
      expect(docker(alone)).toEqual([]);
      untouched(alone);
    });

    it('none in its .env: the docker CLI\'s current context, which the old service followed, not this shell\'s settings; or the context a Hatchabot start wrote down beside its database', () => {
      const t = onDocker('');
      expect(t.run(shell).status).toBe(0);
      expect(t.called().split('\n').filter((l) => l.startsWith('docker '))).toEqual(['docker images (host= context=current)', 'docker image (host= context=current)', 'docker tag (host= context=current)']);
      const recorded = onDocker('');
      writeFileSync(join(recorded.old, 'data', 'agentclaw.sqlite.docker-context'), 'made-up-engine\n');
      recordBoundedProbe(recorded.bin);
      const r = recorded.run(shell);
      expect(readFileSync(join(recorded.home, 'bounded-probes'), 'utf8')).toBe('made-up-engine\n');
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(recorded.called().split('\n').filter((l) => l.startsWith('docker '))).toEqual(['docker images (host= context=made-up-engine)', 'docker image (host= context=made-up-engine)', 'docker tag (host= context=made-up-engine)']);
    });

    it('run again after its database moved, the old path a link to it: the context the new service\'s start wrote down beside the database where it is now (S14 review 1 #5)', () => {
      const t = onDocker('');
      const first = t.run(shell);
      expect(first.status, first.stdout + first.stderr).toBe(0);
      const moved = join(t.home, 'hatchabot-data', 'hatchabot.sqlite');
      expect(lstatSync(join(t.old, 'data', 'agentclaw.sqlite')).isSymbolicLink()).toBe(true);
      expect(realpathSync(join(t.old, 'data', 'agentclaw.sqlite'))).toBe(realpathSync(moved));
      // Hatchabot's service has started since, on its context, and wrote it down beside the database it opens.
      writeFileSync(`${moved}.docker-context`, 'made-up-engine\n');
      rmSync(t.calls, { force: true });
      const again = t.run(shell);
      expect(again.status, again.stdout + again.stderr).toBe(0);
      expect(t.called().split('\n').filter((l) => l.startsWith('docker '))).toEqual(['docker images (host= context=made-up-engine)', 'docker image (host= context=made-up-engine)', 'docker tag (host= context=made-up-engine)']);
    });
  });

  it('running it again after it finished is still fine: what is there is its own (HB-1073)', () => {
    const t = legacy();
    const first = t.run();
    expect(first.status, first.stdout + first.stderr).toBe(0);
    const again = t.run();
    expect(again.status, again.stdout + again.stderr).toBe(0);
    expect(readFileSync(join(t.home, 'hatchabot-data', 'hatchabot.sqlite'), 'utf8')).toBe('old-db');
    expect(readFileSync(join(t.home, 'hatchabot-prod', '.env'), 'utf8')).toMatch(/^HATCHABOT_SECRET_KEY=made-up-old-key$/m);
  });
});

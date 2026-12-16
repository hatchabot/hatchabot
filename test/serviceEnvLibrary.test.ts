import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gonePid } from './helpers/busyStart.js';
import { fixtureBin, readerHome, scriptEnv, shellWord } from './helpers/scriptEnv.js';

/**
 * scripts/service-env.sh is the one copy of how the service reads .env, its
 * port and the rollback's note (HB-1634). The scripts that read it from
 * beside them stop before they do anything when it is not there, and say so;
 * so does the restore drill run by hand, while the app's run of it goes on
 * with the settings the app gave it, and says so. Each runs in a
 * sandbox: a temp HOME, and shims for every command that could reach the
 * machine, which write down what they were asked.
 */
vi.setConfig({ testTimeout: 30_000 });

const dirs: string[] = [];
afterEach(() => { vi.unstubAllEnvs(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function sandbox(script: string) {
  const root = readerHome('hb-svcenv-'); dirs.push(root);
  const app = join(root, 'app'), bin = fixtureBin(root, dirs), home = join(root, 'home'), log = join(root, 'calls.log');
  for (const d of [join(app, 'scripts'), join(app, 'data'), home]) mkdirSync(d, { recursive: true });
  writeFileSync(join(app, 'scripts', script), readFileSync(join('scripts', script)), { mode: 0o755 });
  // Made-up settings, which nothing must get to read.
  writeFileSync(join(app, '.env'), 'PORT=9137\nHATCHABOT_DB=data/made-up.sqlite\n');
  for (const c of ['systemctl', 'launchctl', 'docker', 'podman', 'ssh', 'npm', 'openclaw', 'curl']) {
    writeFileSync(join(bin, c), `#!/usr/bin/env bash\necho "${c} $*" >> ${shellWord(log)}\nexit 0\n`, { mode: 0o755 });
  }
  writeFileSync(join(bin, 'uname'), '#!/usr/bin/env bash\n[ "${1:-}" = -s ] && echo Linux || /bin/uname "$@"\n', { mode: 0o755 });
  symlinkSync(process.execPath, join(bin, 'node'));
  const run = (args: string[] = [], extra: Record<string, string> = {}) => spawnSync('bash', [join(app, 'scripts', script), ...args], {
    cwd: app, encoding: 'utf8', input: '', env: { ...scriptEnv(home, `${bin}:/usr/bin:/bin`), ...extra }, timeout: 20_000,
  });
  const calls = () => { try { return readFileSync(log, 'utf8').split('\n').filter(Boolean); } catch { return []; } };
  return { app, bin, run, calls };
}

describe('a script whose scripts/service-env.sh is missing (HB-1634)', () => {
  it('records an unexpected shim call in the fixture', () => {
    const parent = readerHome('hb-service:temp-'); dirs.push(parent);
    vi.stubEnv('TMPDIR', parent);
    const s = sandbox('restart.sh');
    expect(s.bin).not.toContain(':');
    expect(realpathSync(s.bin)).toBe(realpathSync(join(s.app, '..', 'bin')));
    writeFileSync(join(s.app, 'scripts', 'restart.sh'), 'docker fixture-probe\n');
    expect(s.run().status).toBe(0);
    expect(s.calls()).toEqual(['docker fixture-probe']);
  });

  it.each([
    ['restart.sh', [], 'nothing was restarted'],
    ['setup-host.sh', [], 'nothing was set up'],
    ['first-run-link.sh', [], 'no link was made'],
    ['backup-volumes.sh', [], 'nothing was written'],
    ['uninstall.sh', ['--yes'], 'nothing was removed'],
  ] as const)('%s stops before it does anything, and says so', (script, args, what) => {
    const s = sandbox(script);
    const r = s.run([...args]);
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stderr).toContain(`scripts/service-env.sh could not be read`);
    expect(r.stderr).toContain(what);
    expect(s.calls(), 'nothing was asked of the machine').toEqual([]);
  });

  it('the restore drill run by hand stops before it drills anything, and says so: with the default folder and key it could pass on another install\'s sets', () => {
    const s = sandbox('restore-drill.sh');
    const r = s.run();
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stderr).toContain(`✗ Could not read ${s.app}/scripts/service-env.sh, so .env cannot be read as the service reads it, and this drill would go by the default backups folder and key: nothing was drilled.`);
    expect(s.calls(), 'nothing was asked of the machine').toEqual([]);
  });

  it('the app\'s run of the restore drill (HATCHABOT_DRILL_TRIGGER) goes on with the settings the app gave it, and says so', () => {
    const s = sandbox('restore-drill.sh');
    const r = s.run([], { HATCHABOT_DRILL_TRIGGER: 'scheduled', HATCHABOT_BACKUP_DIR: join(s.app, 'no-backups-here') });
    expect(r.stderr).toContain(`Could not read ${s.app}/scripts/service-env.sh: .env is not read, so this drill goes by the settings the app gave it.`);
    expect(r.stderr).not.toContain('nothing was drilled');
  });
});

describe('schema_work_going: a start busy with its database, by its markers (HB-1634)', () => {
  /** Runs schema_work_going on a database with these files beside it (name after `<db>.`; `old`: written in 2000, before this machine started); 0 busy, 1 not. */
  function going(files: { name: string; old?: boolean }[]): number | null {
    const root = readerHome('hb-svcenv-work-'); dirs.push(root);
    const db = join(root, 'hatchabot.sqlite');
    for (const f of files) {
      const p = `${db}.${f.name}`;
      writeFileSync(p, 'pid 0\nsince 2026-12-05T10:00:00.000Z\ndoing copying the database before schema step 9\n');
      if (f.old) utimesSync(p, new Date('2000-01-01T00:00:00Z'), new Date('2000-01-01T00:00:00Z'));
    }
    const r = spawnSync('bash', ['-c', '. "$1" && schema_work_going "$2"', '_', join(process.cwd(), 'scripts', 'service-env.sh'), db], {
      encoding: 'utf8', env: scriptEnv(join(root), '/usr/bin:/bin'), timeout: 10_000,
    });
    expect(r.stdout + r.stderr).toBe('');   // nothing it reads prints
    return r.status;
  }

  it('busy while a marker\'s process lives: this one, and one of another user\'s that kill -0 cannot signal (EPERM; pid 1, unless the tests run as root)', () => {
    expect(going([{ name: `schema-work.${process.pid}` }])).toBe(0);
    expect(going([{ name: 'schema-work.1' }])).toBe(0);
    // One process gone and another at it (a CLI command beside the service): busy.
    expect(going([{ name: `schema-work.${gonePid()}` }, { name: `schema-work.${process.ppid}` }])).toBe(0);
  });

  it('not busy: no marker, a process that is gone, a marker written before the machine started (a power cut mid-copy: its pid is another process\'s since), or a name that is no marker', () => {
    expect(going([])).toBe(1);
    expect(going([{ name: `schema-work.${gonePid()}` }])).toBe(1);
    expect(going([{ name: `schema-work.${process.pid}`, old: true }])).toBe(1);
    expect(going([{ name: 'schema-work.0' }])).toBe(1);   // kill -0 0 is the whole process group
    expect(going([{ name: `schema-work.${process.pid}.tmp` }])).toBe(1);
    expect(going([{ name: 'schema-work.x1' }, { name: 'schema-work' }])).toBe(1);
  });
});

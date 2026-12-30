import { afterEach, describe, expect, it } from 'vitest';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { serviceWorld, loader } from './helpers/serviceWorld.js';

const homes: string[] = [];
afterEach(() => {
  for (const d of homes.splice(0)) rmSync(d, { recursive: true, force: true });
});
const world = (os: 'Linux' | 'Darwin', folder?: string) => serviceWorld(os, homes, folder);
const show = 'systemctl --user show hatchabot.service -p NeedDaemonReload --value';
const reload = 'systemctl --user daemon-reload';
const restart = 'systemctl --user restart hatchabot';
const label = 'com.hatchabot.control-plane';
const domain = `gui/${process.getuid!()}`;
const read = (file: string) => readFileSync(file, 'utf8');

describe.each(['Linux', 'Darwin'] as const)('installed service on %s', (os) => {
  it('leaves the installer output and inode alone', () => {
    const w = world(os);
    const ino = statSync(w.unit).ino;
    const r = w.step();
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).toBe('');
    expect(w.calls()).toEqual(os === 'Linux' ? [show] : []);
    expect(read(w.unit)).toBe(w.current);
    expect(statSync(w.unit).ino).toBe(ino);
  });

  it('patches only the launcher, retaining owner settings and the file mode', () => {
    const w = world(os);
    const customize = (s: string) => os === 'Linux' ? s.replace('After=docker.service\n', '')
      .replace('OOMScoreAdjust=-500', 'Environment=OTHER=keep\nMemoryMax=2G').trimEnd() :
      s.replaceAll('server.log', 'owner.log').replace('<key>RunAtLoad</key><true/>', '<key>RunAtLoad</key><false/>');
    writeFileSync(w.unit, customize(w.old)); chmodSync(w.unit, 0o640);
    const r = w.run('./scripts/restart.sh');
    expect(r.status, r.stderr + r.stdout).toBe(0);
    expect(statSync(w.unit).mode & 0o777).toBe(0o640);
    if (os === 'Linux') {
      expect(read(w.unit)).toBe(customize(w.current));
      expect(read(join(w.home, 'at-reload'))).toBe(customize(w.current));
      expect(w.calls()).toEqual([reload, restart]);
    } else {
      // plutil may reserialize the plist. Compare every decoded key and value.
      writeFileSync(join(w.home, 'expected'), customize(w.current));
      const cmp = w.run('python3', ['-I', '-c', "import plistlib,sys; a,b=(plistlib.loads(open(p,'rb').read()) for p in sys.argv[1:]); assert a == b", w.unit, join(w.home, 'expected')]);
      expect(cmp.status, cmp.stderr).toBe(0);
      expect(w.calls()).toEqual([`launchctl print ${domain}/${label}`, `launchctl bootout ${domain} ${w.unit}`, `launchctl bootstrap ${domain} ${w.unit}`]);
    }
    w.clear();
    const bytes = readFileSync(w.unit), ino = statSync(w.unit).ino;
    const current = w.step();
    expect(current.status, current.stderr).toBe(0);
    expect(current.stderr).toBe('');
    expect(statSync(w.unit).ino).toBe(ino);
    expect(readFileSync(w.unit)).toEqual(bytes);
    expect(w.calls()).toEqual(os === 'Linux' ? [show] : []);
  });

  it('leaves an unknown newer launcher in place on rollback and explains how to reinstall', () => {
    const w = world(os);
    const newer = w.current.replace(loader, 'node dist/index.js');
    writeFileSync(w.unit, newer);
    const ino = statSync(w.unit).ino;
    const r = w.step();
    expect(r.status).toBe(0);
    expect(r.stderr).toContain('On rollback from a newer launcher, reinstall');
    expect(w.step('--check').stdout.trim()).toBe(r.stderr.trim());
    expect(statSync(w.unit).ino).toBe(ino);
    expect(read(w.unit)).toBe(newer);
    expect(w.calls()).toEqual([]);
  });

  it('refuses unreadable files, symlinks and linked parent directories without blocking restart', () => {
    const w = world(os);
    writeFileSync(w.unit, w.old);
    const refused = (why: string) => {
      const r = w.step();
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toBe('');
      expect(r.stderr).toContain(why);
      expect(w.calls()).toEqual([]);
    };
    if (process.getuid!() !== 0) {
      chmodSync(w.unit, 0); try { refused('unreadable'); } finally { chmodSync(w.unit, 0o600); }
    }
    const other = join(w.home, 'other-unit');
    renameSync(w.unit, other); symlinkSync(other, w.unit);
    refused('linked');
    rmSync(w.unit); renameSync(other, w.unit);
    const parent = dirname(w.unit);
    renameSync(parent, parent + '-elsewhere'); symlinkSync(parent + '-elsewhere', parent);
    refused('linked directory');
    const r = w.run('./scripts/restart.sh');
    expect(r.status, r.stderr + r.stdout).toBe(0);
    expect(r.stdout).toContain('Hatchabot is up');
    expect(w.calls()).toEqual(os === 'Linux' ? [restart] : [`launchctl unload -w ${w.unit}`, `launchctl load -w ${w.unit}`]);
    expect(read(w.unit)).toBe(w.old);
  });
});

it('handles the documented %h production unit and repairs a pending reload on an already-current unit', () => {
  const w = world('Linux', 'hatchabot-prod');
  const old = w.old.replaceAll(w.home, '%h').replace(/^ExecStart=.*$/m, 'ExecStart=%h/hatchabot-prod/node_modules/.bin/tsx src/index.ts');
  writeFileSync(w.unit, old);
  expect(w.step().status).toBe(0);
  expect(read(w.unit)).toBe(w.current.replaceAll(w.home, '%h'));
  const ino = statSync(w.unit).ino;
  expect(w.run('./scripts/upgrade-step.sh', [], { PENDING: 'yes' }).status).toBe(0);
  expect(w.calls()).toEqual([reload, show, reload]);
  expect(statSync(w.unit).ino).toBe(ino);
});

it('restores after a refused daemon-reload and proceeds through restart and health', () => {
  const w = world('Linux');
  writeFileSync(w.unit, w.old);
  const r = w.run('./scripts/restart.sh', [], { FAIL_RELOAD: '1' });
  expect(r.status, r.stderr).toBe(0);
  expect(r.stderr).toContain('restored');
  expect(r.stdout).toContain('Hatchabot is up');
  expect(w.calls()).toEqual([reload, restart]);
  expect(read(join(w.home, 'at-reload'))).toBe(w.current);
  expect(read(w.unit)).toBe(w.old);
});

it('keeps an owner edit made after the snapshot', () => {
  const w = world('Linux');
  writeFileSync(w.unit, w.old);
  w.shim('cmp', 'echo MemoryMax=2G >> "$UNIT"\nexec /usr/bin/cmp "$@"');
  const r = w.step();
  expect(r.status).toBe(0);
  expect(r.stderr).toContain('changed since the snapshot');
  expect(read(w.unit)).toBe(w.old + 'MemoryMax=2G\n');
  expect(w.calls()).toEqual([]);
});

it('doctor identifies the ExecStart drop-in and leaves it intact', () => {
  const w = world('Linux');
  mkdirSync(w.unit + '.d');
  const drop = join(w.unit + '.d', 'override.conf'), override = '[Service]\nExecStart=\nExecStart=/custom\n';
  writeFileSync(drop, override);
  expect(w.step('--check').stdout).toContain(drop);
  expect(w.step().status).toBe(0);
  expect(read(drop)).toBe(override);
  expect(w.calls()).toEqual([show, show]);
});

it.each([
  ['print', { FAIL_PRINT: '1' }, ['print', 'bootstrap'], false],
  ['bootout', { FAIL_BOOTOUT: '1' }, ['print', 'bootout', 'unload', 'load'], true],
  ['new bootstrap', { FAIL_NEW: '1' }, ['print', 'bootout', 'bootstrap', 'bootstrap'], true],
  ['both bootstraps', { FAIL_NEW: '1', FAIL_RESTORED: '1' }, ['print', 'bootout', 'bootstrap', 'bootstrap', 'unload', 'load'], true],
] as const)('handles a failed launchctl %s through restart and health', (_name, failures, verbs, restored) => {
  const w = world('Darwin');
  writeFileSync(w.unit, w.old);
  const r = w.run('./scripts/restart.sh', [], failures);
  expect(r.status, r.stderr).toBe(0);
  expect(r.stdout).toContain('Hatchabot is up');
  expect(w.calls().map(call => call.split(' ')[1])).toEqual(verbs);
  if (restored) {
    expect(read(w.unit)).toBe(w.old);
    expect(r.stderr).toContain('restored');
  } else expect(read(w.unit)).toContain(loader);
});

it.each(['/bin/bash', '-c'])('treats a plist argument containing %s followed by a newline as custom', value => {
  const w = world('Darwin');
  writeFileSync(w.unit, w.old.replace(`<string>${value}</string>`, `<string>${value}\n</string>`));
  expect(w.step('--check').stdout).toContain('unknown or custom launcher');
});

describe.each(['Linux', 'Darwin'] as const)('the nightly backup of an install made while it ran at 03:30 moves to 04:05 (HB-2197), on %s', (os) => {
  function backup() {
    const w = world(os);
    const job = os === 'Linux' ? join(dirname(w.unit), 'hatchabot-backup.timer') : join(dirname(w.unit), 'com.hatchabot.backup.plist');
    if (os === 'Darwin') writeFileSync(job, w.run('./scripts/launchd-plist.sh', ['backup', w.repo, '/usr/bin']).stdout);
    const now = read(job);
    const was = os === 'Linux' ? now.replace(/^# Not 03:30.*\n/m, '').replaceAll('04:05', '03:30')
      : now.replace('<integer>4</integer>', '<integer>3</integer>').replace('<integer>5</integer>', '<integer>30</integer>');
    writeFileSync(job, was); chmodSync(job, 0o640);
    const hour = () => os === 'Linux' ? /^OnCalendar=.* (\d\d:\d\d):00$/m.exec(read(job))![1]
      : w.run('python3', ['-I', '-c', "import plistlib,sys; d=plistlib.load(open(sys.argv[1],'rb'))['StartCalendarInterval']; print('%02d:%02d' % (d['Hour'], d['Minute']))", job]).stdout.trim();
    return { ...w, job, now, was, hour };
  }
  const job = (w: ReturnType<typeof backup>) => w.calls().filter(c => /backup/.test(c));
  const moved = (w: ReturnType<typeof backup>) => os === 'Linux'
    ? ['systemctl --user is-active hatchabot-backup.timer', 'systemctl --user stop hatchabot-backup.timer', 'systemctl --user start hatchabot-backup.timer']
    : [`launchctl print ${domain}/com.hatchabot.backup`, `launchctl bootout ${domain} ${w.job}`, `launchctl bootstrap ${domain} ${w.job}`];

  it('by the upgrade, once, and without a second backup that day; the doctor says it before', () => {
    const w = backup();
    expect(w.step('--check').stdout).toContain(`${w.job} still backs up at 03:30`);
    expect(w.hour()).toBe('03:30');
    w.clear();
    const stamp = join(w.home, '.local/share/systemd/timers/stamp-hatchabot-backup.timer');
    mkdirSync(dirname(stamp), { recursive: true }); writeFileSync(stamp, ''); utimesSync(stamp, 1, 1);
    const r = w.step();
    expect({ status: r.status, err: r.stderr, hour: w.hour() }).toEqual({ status: 0, err: '', hour: '04:05' });
    expect(job(w)).toEqual(moved(w));
    if (os === 'Linux') {
      expect(w.calls().indexOf(reload)).toBe(w.calls().indexOf('systemctl --user stop hatchabot-backup.timer') + 1);
      expect(statSync(stamp).mtimeMs).toBeGreaterThan(1_000_000); // systemd takes its last run from here
    }
    expect(statSync(w.job).mode & 0o777).toBe(0o640);
    expect(readdirSync(dirname(w.job)).filter(f => /backup\.(?:timer|plist)\./.test(f))).toEqual([]);
    w.clear();
    expect(w.step().stderr).toBe('');
    expect(w.step('--check').stdout).toBe('');
    expect(job(w)).toEqual([]);
  });

  it('one turned off by its owner is not turned on', () => {
    const w = backup();
    expect(w.run('./scripts/upgrade-step.sh', [], { NO_TIMER: '1', FAIL_PRINT: '1' }).status).toBe(0);
    expect(w.hour()).toBe('04:05');
    expect(job(w)).toEqual(moved(w).slice(0, 1));
  });

  it('not an hour its owner chose, a linked file, or another install\'s', () => {
    for (const change of ['hour', 'link', 'other'] as const) {
      const w = backup();
      if (change === 'hour') writeFileSync(w.job, os === 'Linux' ? w.was.replace('03:30:00', '02:15:00') : w.was.replace('<integer>30<', '<integer>31<'));
      if (change === 'link') { renameSync(w.job, w.job + '-mine'); symlinkSync(w.job + '-mine', w.job); }
      if (change === 'other') {
        const file = os === 'Linux' ? w.job.replace('.timer', '.service') : w.job;
        writeFileSync(file, os === 'Linux' ? read(file).replace(/^WorkingDirectory=.*/m, 'WorkingDirectory=/srv/another') : w.was.replace(/<string>hatchabot<\/string><string>.*?<\/string>/, '<string>hatchabot</string><string>/srv/another</string>'));
      }
      const before = read(w.job);
      expect(w.step().status).toBe(0);
      expect(w.step('--check').stdout, change).toBe('');
      expect(read(w.job), change).toBe(before);
      expect(job(w), change).toEqual([]);
    }
  });

  it.runIf(os === 'Darwin')('not while it runs, which would cut it off', () => {
    const w = backup();
    expect(w.run('./scripts/upgrade-step.sh', [], { JOB_STATE: 'running' }).status).toBe(0);
    expect(w.hour()).toBe('03:30');
    expect(existsSync(w.job)).toBe(true);
    expect(job(w)).toHaveLength(1);
  });
});

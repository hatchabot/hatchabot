import { expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fixtureBin, fixtureToolPath, readerHome, scriptEnv } from './scriptEnv.js';

export const loader = 'node --import ./node_modules/tsx/dist/loader.mjs src/index.ts';
const label = 'com.hatchabot.control-plane';
const read = (file: string) => readFileSync(file, 'utf8');

export function serviceWorld(os: 'Linux' | 'Darwin', homes: string[], folder = 'install %q & $cash') {
  const home = readerHome('hb-service-step-'); homes.push(home);
  const repo = join(home, folder), bin = fixtureBin(home, homes);
  const unit = join(home, os === 'Darwin' ? `Library/LaunchAgents/${label}.plist` : '.config/systemd/user/hatchabot.service');
  for (const d of [join(repo, 'scripts'), join(repo, 'deploy'), dirname(unit)]) mkdirSync(d, { recursive: true });
  for (const f of ['upgrade-step.sh', 'restart.sh', 'service-env.sh', 'systemd-quote.sh', 'install-service.sh', 'launchd-plist.sh']) copyFileSync(join('scripts', f), join(repo, 'scripts', f));
  for (const f of ['hatchabot.service', 'hatchabot-backup.service', 'hatchabot-backup.timer']) copyFileSync(join('deploy', f), join(repo, 'deploy', f));
  const shim = (cmd: string, body: string) => writeFileSync(join(bin, cmd), '#!/bin/sh\n' + body + '\n', { mode: 0o755 });
  shim('uname', 'echo ' + os);
  shim('systemctl', `echo "systemctl $*" >> "$HOME/calls"
case "$*" in
  "--user daemon-reload") cp "$UNIT" "$HOME/at-reload"; [ -z "$FAIL_RELOAD" ] ;;
  "--user show hatchabot.service -p NeedDaemonReload --value") echo "\${PENDING:-no}" ;;
  "--user cat hatchabot.service") cat "$UNIT" ;;
  "--user is-active hatchabot") echo active ;;
  "--user is-enabled hatchabot") echo enabled ;;
  "--user is-active hatchabot-backup.timer") [ -z "$NO_TIMER" ] ;;
esac`);
  shim('launchctl', `echo "launchctl $*" >> "$HOME/calls"
case "$1" in
  print) echo "state = \${JOB_STATE:-waiting}"; [ -z "$FAIL_PRINT" ] ;;
  bootout) [ -z "$FAIL_BOOTOUT" ] ;;
  bootstrap) case "$3" in *backup.plist) exit 0 ;; esac; if grep -q loader.mjs "$UNIT"; then [ -z "$FAIL_NEW" ]; else [ -z "$FAIL_RESTORED" ]; fi ;;
  list) echo loaded ;;
esac`);
  for (const tool of ['curl', 'npm', 'docker', 'node']) shim(tool, 'exit 0');
  for (const tool of ['pgrep', 'getent']) shim(tool, 'exit 1');
  shim('loginctl', 'echo Linger=yes');
  writeFileSync(join(repo, 'scripts/ensure-deps.sh'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  if (os === 'Linux' && process.platform === 'darwin') shim('stat', 'exec /usr/bin/stat -f %Lp "$3"');
  if (os === 'Darwin') {
    if (process.platform === 'darwin') symlinkSync('/usr/bin/plutil', join(bin, 'plutil'));
    else {
      shim('stat', 'exec /usr/bin/stat -c %a "$3"');
      writeFileSync(join(bin, 'plutil'), `#!/usr/bin/python3 -I
import plistlib, sys
args = sys.argv[1:]
with open(args[-1], 'rb') as src:
    doc = plistlib.load(src)
if args[0] == '-replace':
    if args[1].startswith('StartCalendarInterval.'):
        assert args[2] == '-integer'
        doc['StartCalendarInterval'][args[1].split('.')[1]] = int(args[3])
    else:
        assert args[1:3] == ['ProgramArguments.2', '-string']
        doc['ProgramArguments'][2] = args[3]
    with open(args[-1], 'wb') as dst:
        plistlib.dump(doc, dst)
else:
    assert args[0] == '-extract'
    try:
        for key in args[1].split('.'):
            doc = doc[int(key)] if isinstance(doc, list) else doc[key]
    except (IndexError, KeyError):
        sys.exit(1)
    print(len(doc) if isinstance(doc, list) else doc, end='' if '-n' in args else '\\n')
`, { mode: 0o755 });
    }
  }
  const env = scriptEnv(home, fixtureToolPath(bin, ['bash', 'cat', 'chmod', 'cmp', 'cp', 'cut', 'dirname', 'grep',
    'id', 'mkdir', 'mktemp', 'mv', 'python3', 'rm', 'sed', 'stat', 'tail', 'touch']), { TMPDIR: home, UNIT: unit });
  const run = (script: string, args: string[] = [], extra: Record<string, string> = {}) =>
    spawnSync(script, args, { cwd: repo, env: { ...env, ...extra }, encoding: 'utf8' });
  const step = (...args: string[]) => run('./scripts/upgrade-step.sh', args);
  const calls = () => existsSync(join(home, 'calls')) ? read(join(home, 'calls')).trimEnd().split('\n') : [];
  const clear = () => rmSync(join(home, 'calls'), { force: true });
  if (os === 'Linux') {
    writeFileSync(join(repo, '.env'), '');
    const install = run('./scripts/install-service.sh');
    expect(install.status, install.stderr).toBe(0);
    clear();
  } else {
    const install = run('./scripts/launchd-plist.sh', ['service', repo, '/saved "node" & tools%/bin']);
    expect(install.status, install.stderr).toBe(0);
    writeFileSync(unit, install.stdout);
  }
  const current = read(unit);
  const old = os === 'Linux' ? current.replace(/^(ExecStart="(.*)\/scripts\/with-docker.sh" ).*$/m,
    (_, prefix: string, path: string) => prefix + '"' + path.replaceAll('$', () => '$$') + '/node_modules/.bin/tsx" src/index.ts') :
    current.replace(loader, './node_modules/.bin/tsx src/index.ts');
  return { unit, repo, home, env, shim, run, step, calls, clear, old, current };
}

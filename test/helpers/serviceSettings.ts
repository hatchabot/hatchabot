import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { readerOptions } from './scriptEnv.js';

/** Source a fixture as launchd does. A failed source must prevent the next command. */
export function sourceSettings(path: string, key?: string): string {
  const script = key ? 'set -a; . "$1" && printf "%s" "${!2}"' : 'set -a; . "$1"';
  return execFileSync('/bin/bash', ['--noprofile', '--norc', '-c', script, 'launchd', path, key ?? ''],
    readerOptions(dirname(path)));
}

/** Read the fixture with the EnvironmentFile parser used by restart.sh on Linux. */
export function systemdSetting(path: string, key: string): string {
  const reader = resolve(import.meta.dirname, '../../scripts/service-env.sh');
  const script = `. "$1" && exec "$2" -e "$SYSTEMD_ENV_JS"'
    const text = require("node:fs").readFileSync(process.argv[1], "utf8");
    process.stdout.write(systemd(text, 254)[process.argv[2]] ?? "");' -- "$3" "$4"`;
  return execFileSync('/bin/bash', ['--noprofile', '--norc', '-c', script, 'systemd', reader, process.execPath, path, key],
    readerOptions(dirname(path)));
}

import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { promisify } from 'node:util';

export const PUBLIC_SETTINGS = ['HATCHABOT_PUBLIC_ACCESS', 'HATCHABOT_PUBLIC_ACCESS_URL', 'AGENTCLAW_PUBLIC_ACCESS', 'AGENTCLAW_PUBLIC_ACCESS_URL'];

/**
 * Read back what the service manager would load. Only the verdict comes out of
 * the reader. `timeoutMs`: how long the reader may take (the stop gives it what
 * it has left: HB-1750).
 */
export async function verifyPublicSettingsOff(path: string, platform = process.platform, node = process.execPath, timeoutMs = 4000): Promise<void> {
  const run = promisify(execFile);
  const options = { timeout: Math.max(1, Math.floor(timeoutMs)), env: { PATH: '/usr/bin:/bin' } };
  let verdict: string;
  if (platform === 'darwin') {
    // The launchd job sources the file with bash. Only pass a snapshot whose lines are
    // comments or literal assignments to service variables. Shell logic and assignments
    // to bash's special variables can have side effects: leave those for the owner.
    const settings = await readFile(path, 'utf8');
    for (const line of settings.split('\n')) {
      if (/^[ \t]*(?:#.*)?$/.test(line)) continue;
      const literal = /^[ \t]*(?:export[ \t]+)?(?:HATCHABOT_[A-Z0-9_]+|AGENTCLAW_[A-Z0-9_]+|PORT)=(?:[A-Za-z0-9_./:@%+=,-]*|'[^']*'|"[^"$`\\]*")[ \t]*$/.test(line);
      if (!literal) throw Object.assign(new Error(), { code: 'ENOTSUP' });
    }
    const probe = run('/bin/bash', ['-s', '--', ...PUBLIC_SETTINGS], options);
    probe.child.stdin?.on('error', () => { /* the process verdict handles an early close */ });
    probe.child.stdin?.end(['set -a', settings, 'set +a', 'for key do [[ -z ${!key+x} ]] || { echo set; exit; }; done', 'echo clear'].join('\n'));
    verdict = (await probe).stdout;
  } else {
    // The systemd EnvironmentFile reader shared by restart and upgrade, including pre-v254 comments.
    const reader = resolve(import.meta.dirname, '../../scripts/service-env.sh');
    const check = `
      . "$1" || exit 1
      systemd_major "$2"
      exec "$3" -e "$SYSTEMD_ENV_JS"'
        const values = systemd(require("node:fs").readFileSync(process.argv[1], "utf8"), process.argv[2]);
        console.log(process.argv.slice(3).some(key => Object.hasOwn(values, key)) ? "set" : "clear");' -- "$2" "\${SYSTEMD_MAJOR:-}" "\${@:4}"`;
    verdict = (await run('/bin/bash', ['-c', check, 'public-settings', reader, path, node, ...PUBLIC_SETTINGS], options)).stdout;
  }
  if (verdict.trim() !== 'clear') throw Object.assign(new Error(), { code: verdict.trim() === 'set' ? 'EBUSY' : 'EIO' });
}

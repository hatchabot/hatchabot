import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * `names` as the service reads them from the .env in `dir`: by `env_named` in
 * that install's scripts/service-env.sh, the scripts' one reader (on Linux by
 * systemd's EnvironmentFile rules, a quoted value over several lines and the
 * last assignment included; on a Mac as its launchd job sources the file).
 * The CLI's envMap reads a line at a time, and a `DOCKER_TLS=1` line inside
 * another setting's quoted value read there as a setting of its own (review
 * of HB-1973). Only the names .env sets; none when there is no .env (the
 * service then has none); undefined when it could not be read so.
 */
export function serviceEnvNamed(dir: string, names: readonly string[]): Map<string, string> | undefined {
  if (!existsSync(join(dir, '.env'))) return new Map();
  const reader = `. "$1" >/dev/null 2>&1 && declare -F service_env_end >/dev/null || exit 3
cd "$2" || exit 3
shift 2
env_named "$@" >/dev/null 2>&1
[ -n "$ENV_READ" ] || exit 4
for k in "$@"; do s="ENVSET_$k"; v="ENV_$k"; [ -z "\${!s}" ] || printf '%s=%s\\0' "$k" "\${!v}"; done`;
  // What env_named passes on to the launchd job's reading, and this node first, for the systemd one.
  const env: NodeJS.ProcessEnv = { PATH: `${dirname(process.execPath)}:${process.env.PATH || '/usr/bin:/bin'}` };
  for (const k of ['HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR']) if (process.env[k]) env[k] = process.env[k];
  const r = spawnSync('bash', ['-c', reader, 'service-env', join(dir, 'scripts', 'service-env.sh'), dir, ...names], { encoding: 'utf8', env, timeout: 10_000 });
  if (r.status !== 0) return undefined;
  const out = new Map<string, string>();
  for (const kv of r.stdout.split('\0')) {
    const at = kv.indexOf('=');
    if (at > 0) out.set(kv.slice(0, at), kv.slice(at + 1));
  }
  return out;
}

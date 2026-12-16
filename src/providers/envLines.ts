import { ENV_LINES, ENV_NAME_RE } from '../domain/envPolicy.js';

/**
 * How a container's environment reaches it through the docker client
 * (HB-1729): every value in a 0600 env file the client reads, never on its
 * command line (/proc/<pid>/cmdline is readable by every user, #203) and
 * never in its own environment.
 *
 * An env file holds one line per value, so a value with a line break (a PEM,
 * a pretty-printed JSON credential) went as a bare `-e NAME`, which the
 * client fills from its own environment: the agent's name then sat among the
 * client's own settings (HB-1727 kept the names the client reads out; any
 * other it did not know of stayed open). Now it goes in the env file too,
 * base64-encoded under `HATCHABOT_ENV_B64_<NAME>`, its name listed in
 * `HATCHABOT_ENV_B64`, and the container runs `decodedCommand`, which turns
 * each back into its own name before the gateway starts. A process started
 * later with `docker exec` gets the container's configured environment, the
 * carriers and not the decoded names; the gateway and all it runs get them.
 */

/** What goes in the env file, what the container must decode, and what is left out. */
export interface EnvFilePlan {
  /** `NAME=value` lines, one-line values and the carriers. */
  lines: string[];
  /** The names carried base64-encoded: the container's command decodes them (`decodedCommand`). */
  decodes: string[];
  /** Names left out: not a variable's shape, a NUL (no process's environment can hold one), or a carrier's own name. */
  left: string[];
}

export function envFilePlan(env: Record<string, string>): EnvFilePlan {
  const lines: string[] = [], decodes: string[] = [], left: string[] = [], carried: string[] = [];
  for (const [name, value] of Object.entries(env)) {
    if (!ENV_NAME_RE.test(name) || name.startsWith(ENV_LINES) || value.includes('\0')) { left.push(name); continue; }
    if (!/[\r\n]/.test(value)) { lines.push(`${name}=${value}`); continue; }
    decodes.push(name);
    carried.push(`${ENV_LINES}_${name}=${Buffer.from(value, 'utf8').toString('base64')}`);
  }
  if (decodes.length) lines.push(`${ENV_LINES}=${decodes.join(' ')}`, ...carried);
  return { lines, decodes, left };
}

/** The shell's own names while it decodes: under ENV_LINES, so never an agent's (reservedEnvProblem), and no value of the agent's is overwritten. */
const N = `${ENV_LINES}N`, V = `${ENV_LINES}V`;

/**
 * The decoding, in POSIX sh (dash, bash, busybox): for each name listed, its
 * carrier read, decoded (the `x` keeps a trailing line break, which command
 * substitution drops), the carrier taken away and the value exported under its
 * own name; then the list goes, and `"$@"` is run. A name that is not one is
 * skipped and said; a carrier that does not decode stops the container with
 * the reason on its log. One line, as `docker inspect` and a log show it.
 */
export const ENV_LINES_DECODE = [
  `set -f; for ${N} in $${ENV_LINES}; do`,
  `case $${N} in ''|[0-9]*|*[!A-Za-z0-9_]*) echo "hatchabot: a value was left out: $${N} is not a variable's name" >&2; continue ;; esac;`,
  `eval "${V}=\\\${${ENV_LINES}_$${N}-}";`,
  `${V}=$(printf %s "$${V}" | base64 -d && printf x) || { echo "hatchabot: the value of $${N} could not be decoded" >&2; exit 70; };`,
  `unset "${ENV_LINES}_$${N}";`,
  `export "$${N}=\${${V}%x}";`,
  `done; unset ${ENV_LINES} ${N} ${V}; set +f; exec "$@"`,
].join(' ');

/**
 * `argv` as a container whose env file carries values with line breaks runs
 * it: through the image's own entrypoint, a sh that decodes them first
 * (ENV_LINES_DECODE). Unchanged when nothing is carried.
 */
export function decodedCommand(argv: string[], decodes: string[]): string[] {
  return decodes.length ? ['sh', '-c', ENV_LINES_DECODE, 'hatchabot-env', ...argv] : argv;
}

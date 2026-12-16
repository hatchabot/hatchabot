/**
 * Which per-agent env var NAMES are settable — shared by the web route and the
 * import path, because both are the same security boundary: an agent can run
 * on a profile SHARED by another account (§multi-user), so a per-agent var
 * must never redirect where that owner's model credential is sent, or alter
 * code/cert loading. Names are refused by SHAPE, not an exact deny-list —
 * blocking only credential *names* left ANTHROPIC_BASE_URL / HTTPS_PROXY open,
 * enough to point a shared key at an attacker.
 */

export const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * How many variables one agent may have. Its full export carries every one,
 * and an import read at most 64 while the setting took any number, so an
 * agent's own export could fail to import (#141).
 */
export const MAX_AGENT_ENV_VARS = 64;
/** What an import takes: more than may be set now, so an agent that went past 64 before the limit still moves. */
export const MAX_IMPORTED_ENV_VARS = 256;

/**
 * A value an agent can actually be given. A NUL cannot travel in a process's
 * environment: the value was stored, then broke the agent's next build when
 * Docker was handed it (#142).
 */
export function envValueProblem(name: string, value: string): string | undefined {
  if (value.includes('\0')) return `The value of "${name}" contains a NUL character, which can't be passed to the agent.`;
  return clientEnvProblem(name, value);
}

/**
 * The names the side that builds an agent reads from its own environment
 * (HB-1727). A value with a line break went as a bare `-e NAME`, which the
 * docker client fills from its own environment: under one of these names it
 * was the client's own setting too. Since HB-1729 such a value rides in the
 * env file encoded (ENV_LINES) and no agent's value enters the client's
 * environment at all; the refusal stays as HB-1727 made it, a fence should
 * one ever go there again. A one-line value goes in the env file, which only
 * the container reads: under any of these names it is ordinary.
 * - `DOCKER_*`: which Docker the container is made on, and how it is reached;
 * - GODEBUG, GOMAXPROCS, GOGC, GOMEMLIMIT, GOTRACEBACK: the Go runtime's own
 *   settings, as the docker client is a Go program (by name, so an agent's
 *   GOOD_NOTES is ordinary);
 * - LOCALDOMAIN, RES_OPTIONS, HOSTALIASES, GLIBC_TUNABLES: how its C library
 *   resolves names and runs;
 * - `SSH_*`, DISPLAY: the ssh it starts to reach a runner (its agent, askpass).
 * Matched exactly, as the client and its C library read them.
 */
export const CLIENT_READ_ENV = {
  prefixes: ['DOCKER_', 'SSH_'],
  names: ['GODEBUG', 'GOMAXPROCS', 'GOGC', 'GOMEMLIMIT', 'GOTRACEBACK', 'LOCALDOMAIN', 'RES_OPTIONS', 'HOSTALIASES', 'GLIBC_TUNABLES', 'DISPLAY'],
} as const;

/**
 * Where an agent's value with a line break rides to its container (HB-1729).
 * An env file holds one line per value, and a bare `-e NAME` is filled from
 * the docker client's own environment, where an agent's name would sit among
 * the client's own settings. So the value goes in the env file base64-encoded,
 * under `HATCHABOT_ENV_B64_<NAME>`, its name listed in `HATCHABOT_ENV_B64`, and
 * the container turns it back into its own name before its gateway starts
 * (localDockerProvider.ts `decodedCommand`). Every name that starts so is
 * Hatchabot's: an agent cannot set one (reservedEnvProblem).
 */
export const ENV_LINES = 'HATCHABOT_ENV_B64';

/** A value with a line break, which an env file cannot hold: it rides base64-encoded (ENV_LINES, HB-1729). */
export function hasLineBreak(value: string): boolean {
  return /[\r\n]/.test(value);
}

export function clientReadsEnv(name: string): boolean {
  return CLIENT_READ_ENV.prefixes.some((p) => name.startsWith(p)) || (CLIENT_READ_ENV.names as readonly string[]).includes(name);
}

/** A value with a line break under a name the docker client reads (CLIENT_READ_ENV): refused at add and at a template's materialise, left out at import. */
export function clientEnvProblem(name: string, value: string): string | undefined {
  if (!hasLineBreak(value) || !clientReadsEnv(name)) return undefined;
  const prefix = CLIENT_READ_ENV.prefixes.find((p) => name.startsWith(p));
  return `The value of "${name}" can't have a line break: under that name the docker client that builds the agent would take it as its own setting. ` +
    `Put it on one line, or give it a name that ${prefix ? `does not start with ${prefix}` : `is not ${name}`}.`;
}

/**
 * Whether an agent's value with a line break is left out of its build
 * (HB-1727; runtimeSpec.ts): a name not of the usual shape, one the client
 * side reads (CLIENT_READ_ENV), or one the service's environment `clientEnv`
 * has already (HOME, PATH, LD_PRELOAD), which as a bare `-e NAME` would have
 * replaced the client's own. Such values ride encoded since HB-1729 and reach
 * no client; the rule is kept as it was. An agent's own rows are held to
 * reservedEnvProblem as well.
 */
export function keptFromClient(name: string, clientEnv: Record<string, string | undefined>): boolean {
  return !ENV_NAME_RE.test(name) || clientReadsEnv(name) || Object.hasOwn(clientEnv, name);
}

const RESERVED_ENV_EXACT = new Set([
  'PATH', 'HOME', 'PYTHONPATH', 'NODE_OPTIONS', 'NODE_EXTRA_CA_CERTS', 'BASH_ENV',
  'SHELL', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE',
]);

export function reservedEnvProblem(name: string): string | undefined {
  const u = name.toUpperCase();
  if (RESERVED_ENV_EXACT.has(u) || u.startsWith(ENV_LINES)) return `"${name}" is managed by Hatchabot and can't be set here.`;
  // Proxy vars (read in either case by curl/requests) redirect all traffic.
  if (/(^|_)(HTTP|HTTPS|ALL|NO)_PROXY$/.test(u)) {
    return `"${name}" could redirect the agent's traffic and can't be set here.`;
  }
  // Model-provider / cloud credential + endpoint families — the exfil vector.
  if (/^(ANTHROPIC|CLAUDE|GEMINI|GOOGLE|GCP|VERTEX|OPENAI|AZURE|AWS|COHERE|MISTRAL)_/.test(u)) {
    return `"${name}" is reserved — model-provider and credential variables can't be set here.`;
  }
  // Loader / TLS knobs that alter how the agent loads code or trusts certs.
  if (/^(LD_|NODE_|OPENSSL_|SSL_)/.test(u)) {
    return `"${name}" is reserved — it could change how the agent loads code or trusts certificates.`;
  }
  return undefined;
}

import { readFileSync } from 'node:fs';
import type { CapabilitySettings } from '../domain/types.js';
export type { CapabilitySettings } from '../domain/types.js';
import type { RuntimeProvider } from '../providers/provider.js';
import { UNREPORTED_SEARCH_ACTIVATION_RELEASE } from './releaseLabel.mjs';
import { maxResultBytes } from './capabilityProbe.cjs';

export const gatewayHealthArgv = () => ['health', '--json', '--timeout', '8000'];

// flock holds the agent volume directory itself. A lost Docker connection may
// outlive the host lock; a later exec must still wait or return unread.
const imageCommand = '/usr/bin/flock --no-fork --wait 1 /home/node /usr/local/bin/node';
const probe = readFileSync(new URL('./capabilityProbe.cjs', import.meta.url), 'utf8');

const selection = readFileSync(new URL('./searchSelection.cjs', import.meta.url), 'utf8');
const environment = readFileSync(new URL('../config/containerEnvironment.cjs', import.meta.url), 'utf8');
// On worker exit or deadline, stop the worker's process group inside Docker.
// A CLI descendant that starts its own group has a separate lifetime.
const supervisor = `const { spawn } = require("node:child_process");
const worker = spawn(process.execPath, ["--input-type=commonjs", "-"], { detached: true, stdio: "inherit" });
function stop() {
  try { process.kill(-worker.pid, "SIGKILL"); } catch (err) { if (err.code !== "ESRCH") throw err; }
}
const deadline = setTimeout(stop, 36000);
worker.on("exit", code => { clearTimeout(deadline); stop(); process.exitCode = code ?? 1; });`;

/** One container exec. CLI processes run serially with their own deadlines. */
export function capabilityShell(settings: CapabilitySettings, includeHealth = false): string {
  const channels = settings.channels.map(({ kind, accountId }) => ({ kind, accountId }));
  const input = Buffer.from(JSON.stringify({ ...settings, channels, includeHealth, unreportedSearchRelease: UNREPORTED_SEARCH_ACTIVATION_RELEASE, healthArgv: gatewayHealthArgv() })).toString('base64');
  return `export HB_CAPABILITY_TOOL_PATH="$PATH"
exec /usr/bin/env -u NODE_OPTIONS -u NODE_PATH PATH=/usr/local/bin:/usr/bin:/bin ${imageCommand} -e '${supervisor}' <<'HB_CAPABILITY_READ'\n${environment}\n${selection}\n${probe}\nrun(JSON.parse(Buffer.from('${input}', 'base64').toString()));\nHB_CAPABILITY_READ`;
}

export async function readCapabilities(provider: RuntimeProvider, ref: string, settings: CapabilitySettings, includeHealth = false) {
  const result = await provider.execShell(ref, capabilityShell(settings, includeHealth), { timeoutMs: 40_000, secret: true, imageShell: true });
  if (Buffer.byteLength(result.stdout) > maxResultBytes || result.code || result.timedOut || result.unreachable || result.signalled || result.volumeMissing) return {};
  try {
    const pieces: unknown = JSON.parse(result.stdout);
    return pieces && typeof pieces === 'object' && !Array.isArray(pieces) ? pieces as Record<string, unknown> : {};
  } catch { return {}; }
}

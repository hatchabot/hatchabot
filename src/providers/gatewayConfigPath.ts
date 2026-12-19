// Docker's helper mounts the agent volume at /home/node. The gateway's own
// container (including a stopped one) supplies its path overrides and mounts.
import { posix } from 'node:path';
import { ENV_LINES } from '../domain/envPolicy.js';

// The path names, and the same names as carried with a line break (ENV_LINES).
const PATH_NAMES = ['OPENCLAW_CONFIG_PATH', 'OPENCLAW_STATE_DIR', 'HOME'];
export const GATEWAY_PATH_INSPECT = '{{json .Mounts}}{{println}}{{range .Config.Env}}'
  + '{{ $key := index (split . "=") 0 }}{{if or '
  + [...PATH_NAMES, ...PATH_NAMES.map(name => `${ENV_LINES}_${name}`)].map(name => `(eq $key "${name}")`).join(' ')
  + '}}{{println (json .)}}{{end}}{{end}}end';

export function gatewayPathOnVolume(output: string, volume: string, kind: 'config' | 'state'): string | undefined {
  try {
    const [first, ...lines] = output.trim().split('\n');
    if (lines.pop() !== 'end') return;
    const mounts: { Destination: string; Type: string; Name?: string }[] = JSON.parse(first!);
    const env: Record<string, string> = {};
    for (const line of lines) {
      const entry: string = JSON.parse(line);
      const split = entry.indexOf('=');
      if (split < 1 || entry.startsWith(ENV_LINES + '_')) return;
      env[entry.slice(0, split)] = entry.slice(split + 1);
    }
    const state = env.OPENCLAW_STATE_DIR || (env.HOME && env.HOME + '/.openclaw');
    let selected = kind === 'state' ? state : env.OPENCLAW_CONFIG_PATH || (state && state + '/openclaw.json');
    if (selected?.startsWith('~/') && env.HOME) selected = env.HOME + selected.slice(1);
    if (!selected?.startsWith('/') || selected.split('/').includes('..') || /[\x00-\x1f]/.test(selected)) return;
    const path = posix.resolve(selected);
    if (kind === 'state' && path !== '/home/node/.openclaw') return;
    const mount = mounts.filter(m => path === m.Destination || path.startsWith(m.Destination + '/'))
      .sort((a, b) => b.Destination.length - a.Destination.length)[0];
    if (mount?.Type === 'volume' && mount.Name === volume) return '/home/node' + path.slice(mount.Destination.length);
  } catch { /* Incomplete or unrecognized inspect output cannot locate a credential. */ }
}

export function gatewayConfigOnVolume(output: string, volume: string): string | undefined {
  return gatewayPathOnVolume(output, volume, 'config');
}

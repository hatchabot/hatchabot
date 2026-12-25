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

/** A mount as `docker container inspect` lists it. */
export interface GatewayMount { Destination: string; Type: string; Name?: string }

/**
 * What the gateway's container says of its paths. `state` and `config` are
 * where its OpenClaw state folder (only when that is the standard
 * `/home/node/.openclaw`) and the settings file it reads are on its volume,
 * as the helper that mounts the volume at /home/node sees them. `onVolume`
 * reads another selector the way the gateway reads its own (its HOME, its
 * mounts).
 */
export interface GatewayPaths {
  state?: string;
  config?: string;
  onVolume(selected: string | undefined): string | undefined;
}

/** One inspect (GATEWAY_PATH_INSPECT), read in one parse. */
export function gatewayPaths(output: string, volume: string): GatewayPaths | undefined {
  try {
    const [first, ...lines] = output.trim().split('\n');
    if (lines.pop() !== 'end') return;
    const mounts: GatewayMount[] = JSON.parse(first!);
    if (!Array.isArray(mounts)) return;
    const env: Record<string, string> = {};
    for (const line of lines) {
      const entry: string = JSON.parse(line);
      const split = entry.indexOf('=');
      if (split < 1 || entry.startsWith(ENV_LINES + '_')) return;
      env[entry.slice(0, split)] = entry.slice(split + 1);
    }
    return gatewayPathsOf(env, mounts, volume);
  } catch { /* Incomplete or unrecognized inspect output cannot locate a credential. */ }
}

/** The same from the container's path settings and mounts (the mock gives its own: MockProvider's modern mount). */
export function gatewayPathsOf(env: Readonly<Record<string, string | undefined>>, mounts: readonly GatewayMount[], volume: string): GatewayPaths {
  const onVolume = (selected: string | undefined, only?: string): string | undefined => {
    try {
      if (selected?.startsWith('~/') && env.HOME) selected = env.HOME + selected.slice(1);
      if (!selected?.startsWith('/') || selected.split('/').includes('..') || /[\x00-\x1f]/.test(selected)) return;
      const path = posix.resolve(selected);
      if (only && path !== only) return;
      const mount = mounts.filter(m => path === m.Destination || path.startsWith(m.Destination + '/'))
        .sort((a, b) => b.Destination.length - a.Destination.length)[0];
      if (mount?.Type === 'volume' && mount.Name === volume) return '/home/node' + path.slice(mount.Destination.length);
    } catch { /* An unrecognized mount list cannot locate a credential. */ }
  };
  const state = env.OPENCLAW_STATE_DIR || (env.HOME && env.HOME + '/.openclaw');
  return {
    state: onVolume(state, '/home/node/.openclaw'),
    config: onVolume(env.OPENCLAW_CONFIG_PATH || (state && state + '/openclaw.json')),
    onVolume: selected => onVolume(selected),
  };
}

export function gatewayPathOnVolume(output: string, volume: string, kind: 'config' | 'state'): string | undefined {
  const paths = gatewayPaths(output, volume);
  return kind === 'state' ? paths?.state : paths?.config;
}

export function gatewayConfigOnVolume(output: string, volume: string): string | undefined {
  return gatewayPathOnVolume(output, volume, 'config');
}

/**
 * The settings file a portable copy may filter (HB-1855): the file Hatchabot
 * chose (its OPENCLAW_CONFIG_PATH setting or, with none, openclaw.json in the
 * standard state folder), when it is on the agent's volume and is the one the
 * gateway reads. Hatchabot's choice is judged first: one that can never be
 * copied (relative, under another mount) says so at once, built or not. The
 * two are compared where they land on the volume, so one file spelled two
 * ways is the same file. A file Hatchabot did not choose (its image's ENV,
 * wherever it points, or a change of the setting not built yet) is refused,
 * never filtered: a copy restored without that choice would open another
 * file. `selector`, given only for Hatchabot's own setting, is that file on
 * the volume as the helper sees it.
 */
export function portableConfig(paths: GatewayPaths, setting: string | undefined): { selector?: string } | { refused: 'outside' | 'differs' } {
  const chosen = paths.onVolume(setting || '/home/node/.openclaw/openclaw.json');
  if (!chosen) return { refused: 'outside' };
  const gatewayReads = paths.config;
  if (gatewayReads !== chosen) return { refused: 'differs' };
  return { selector: setting ? chosen : undefined };
}

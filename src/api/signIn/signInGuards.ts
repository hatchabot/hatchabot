import { dockerDesktop } from '../../ops/opsServer.js';
import type { LoopbackPeers } from '../../providers/provider.js';
import type { AppShutdown } from '../../util/appShutdown.js';
import { waitWithBackoff } from '../../util/backoffWait.js';

/**
 * A field of a sign-in or account request. What is not text (a number, a list,
 * an object) reads as nothing given: refused, and counted, as a wrong answer
 * is, where it was a server error that no limit counted (HB-2182).
 */
export const asText = (v: unknown): string => (typeof v === 'string' ? v : '');

/**
 * Containers reach this process from loopback: set at boot when the docker
 * daemon is rootless (index.ts), or by an operator; and on Docker Desktop,
 * where `host.docker.internal` is this machine's loopback, so an agent's
 * request looked typed on the machine and could create the first account
 * without the setup code (HB-0024).
 */
export function loopbackIsRemote(env = process.env): boolean {
  return env.HATCHABOT_CONTAINERS_ON_LOOPBACK === '1' || dockerDesktop(env);
}

/** HATCHABOT_DOCKER_ROOTLESS says this machine's Docker is rootless, read as the local runtime reads it (1 or true). */
const rootlessSaid = (env: NodeJS.ProcessEnv): boolean => env.HATCHABOT_DOCKER_ROOTLESS === '1' || env.HATCHABOT_DOCKER_ROOTLESS === 'true';

/** The boot's `loopbackIsRemote` (index.ts), which waits for Docker to say (HB-1720). */
export interface LoopbackTrust {
  /** A loopback peer is not this machine: as `loopbackIsRemote`, and also while Docker has not said. */
  remote(): boolean;
  /** Docker has said, or the settings did, or there is no Docker to ask. */
  known(): boolean;
  /** Nothing Docker says can change `remote()`: it is known, or the settings already make loopback remote. */
  settled(): boolean;
  /** Ask once, unless known: true once known. What Docker says is written into the settings it was given. */
  read(): Promise<boolean>;
  /** Ask again until settled or the app stops: after 1 s, then twice as long each time, up to 10 s apart.
   *  Logs `signin.loopback_waiting` first, with `holding`: the start waits for it, and the process is
   *  kept alive meanwhile. True once settled. */
  readUntilKnown(owner: AppShutdown, wait?: { firstMs?: number; maxMs?: number; holding?: boolean }): Promise<boolean>;
  /** What the last read that failed was told, if one did. */
  lastError(): string | undefined;
}

/**
 * Whether a loopback peer is this machine, for the boot (HB-1720). `env` is
 * the boot's copy of the settings: a rootless daemon or Docker Desktop is
 * written into it once `peers` (the local runtime's `loopbackPeers`) says
 * so, as HATCHABOT_CONTAINERS_ON_LOOPBACK or HATCHABOT_DOCKER_DESKTOP, which
 * the ops door reads too. Until Docker has said, nobody on loopback is this
 * machine: asked once at the boot, the answer of a Docker not running yet
 * (Docker Desktop on Linux, started after Hatchabot) was "neither" for the
 * whole run, and its containers could create the first account without the
 * setup code. With both settings set, or no runtime to ask, nothing is asked;
 * nor with HATCHABOT_DOCKER_ROOTLESS=1 while HATCHABOT_CONTAINERS_ON_LOOPBACK
 * is unset or 1, which is then set to 1 (HB-1725).
 * `log`: the lines main wrote for a daemon found rootless or Desktop,
 * `signin.loopback_waiting` when it waits, and `signin.loopback_known` once
 * Docker answers after a read it did not.
 */
export function loopbackTrust(env: NodeJS.ProcessEnv, peers: (() => Promise<LoopbackPeers>) | undefined, log: (message: string, detail?: Record<string, unknown>) => void): LoopbackTrust {
  let known = false;
  let failed: string | undefined;
  const read = async (): Promise<boolean> => {
    if (known) return true;
    // HATCHABOT_DOCKER_ROOTLESS=1 answers alone where loopback goes by it: with
    // HATCHABOT_CONTAINERS_ON_LOOPBACK unset or 1, a rootless daemon's containers
    // make every loopback peer remote, whatever else Docker is. It waited for
    // Docker to say whether it was Desktop, and a start with sign-in off waited
    // with it, where before HB-1720 it was refused at once (HB-1725). With that
    // setting at anything else, rootless writes nothing, and only Docker
    // Desktop's answer makes loopback remote: Docker is asked as before.
    if (rootlessSaid(env) && (!env.HATCHABOT_CONTAINERS_ON_LOOPBACK || env.HATCHABOT_CONTAINERS_ON_LOOPBACK === '1')) {
      if (!env.HATCHABOT_CONTAINERS_ON_LOOPBACK) {
        env.HATCHABOT_CONTAINERS_ON_LOOPBACK = '1'; log('rootless docker: loopback peers are not treated as local');
      }
      known = true;
      return true;
    }
    if (peers && !(env.HATCHABOT_CONTAINERS_ON_LOOPBACK && env.HATCHABOT_DOCKER_DESKTOP)) {
      let said: LoopbackPeers;
      try { said = await peers(); } catch (err) { failed = String((err as Error)?.message ?? err); return false; }
      if (said.rootless && !env.HATCHABOT_CONTAINERS_ON_LOOPBACK) {
        env.HATCHABOT_CONTAINERS_ON_LOOPBACK = '1';
        log('rootless docker: loopback peers are not treated as local');
      }
      if (said.desktop && !env.HATCHABOT_DOCKER_DESKTOP) {
        env.HATCHABOT_DOCKER_DESKTOP = '1';
        log('docker desktop: loopback peers are not treated as local');
      }
      if (failed !== undefined) log('signin.loopback_known', { rootless: said.rootless, desktop: said.desktop, remote: loopbackIsRemote(env) });
    }
    known = true;
    return true;
  };
  const settled = () => known || loopbackIsRemote(env);
  return {
    remote: () => !known || loopbackIsRemote(env),
    known: () => known,
    settled,
    read,
    // The backoff, the end at a stop and the hold that keeps a waiting start's process alive are the
    // shared wait's (HB-1725): settled is looked at first, and Docker asked again after each sleep.
    readUntilKnown: async (owner, wait = {}) => {
      await waitWithBackoff(owner, (waits) => (waits ? read().then(settled) : settled()), {
        ...wait, waiting: () => log('signin.loopback_waiting', { error: failed, holding: !!wait.holding }),
      });
      return settled();
    },
    lastError: () => failed,
  };
}

/**
 * A bucket everyone's misses share (the one password, the first-run setup
 * code), counted as `user:*<name>*`. Never a name: a name someone typed goes
 * through accountKey, which never makes a `*…*` key (HB-1434).
 */
export interface SharedBucket { readonly shared: string }

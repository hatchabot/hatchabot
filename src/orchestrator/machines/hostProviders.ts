import type { RuntimeProvider } from '../../providers/provider.js';
import { resolveProvider } from '../../providers/resolveProvider.js';
import type { Store } from '../../store/store.js';
import { underWay } from '../../util/queues.js';

/**
 * The runtime provider of each host, and the runners being removed (HB-1619:
 * they were a Map, a Set and a function of `registerRoutes`). A runner's
 * provider (Cluster mode) is built from its stored Docker endpoint on first
 * use and kept for the process; this machine's is the one its provider kind
 * names. A runner whose removal is under way takes no new agent: none is
 * created, imported or moved onto it (HB-0275).
 */
export interface HostProviders {
  /** The runtime provider of a host (this machine, or a runner). Throws on an unknown host. */
  providerFor(hostId: string): RuntimeProvider;
  /** A removed runner's providers let go: each one's console tunnels end with it (HB-1030). */
  forget(hostId: string): void;
  /** Hold a runner for its removal: what lets it go once the removal is over, done or not, or undefined when one already holds it. */
  beginRemoval(hostId: string): (() => void) | undefined;
  /** Is a removal of this runner under way? */
  removing(hostId: string): boolean;
}

export interface HostProvidersDeps {
  store: Pick<Store, 'getHost'>;
  /** Keyed by Host.provider: 'mock', 'local-docker'. */
  providers: Map<string, RuntimeProvider>;
  /** Runner providers by host, shared with the health sweep (src/index.ts); a fresh one when absent. */
  remoteProviders?: Map<string, RuntimeProvider>;
}

export function createHostProviders(deps: HostProvidersDeps): HostProviders {
  const { store, providers } = deps;
  // Remote runner providers (Cluster mode) are built per host from its stored
  // Docker endpoint and kept for the process: this cache is that store.
  const remoteProviderCache = deps.remoteProviders ?? new Map<string, RuntimeProvider>();
  /** Runners whose removal is under way, one at a time each (an `underWay` by host): no agent is created, imported or moved onto one (HB-0275). */
  const removingHosts = underWay();
  return {
    providerFor: (hostId) => {
      const host = store.getHost(hostId);
      if (!host) throw new Error(`No such host: ${hostId}`);
      return resolveProvider(host, providers, remoteProviderCache, {
        image: process.env.HATCHABOT_IMAGE,
        prefix: process.env.HATCHABOT_PREFIX,
      });
    },
    forget: (hostId) => {
      for (const [k, p] of [...remoteProviderCache]) if (k.startsWith(`${hostId}:`)) { p.runner?.dispose(); remoteProviderCache.delete(k); }
    },
    beginRemoval: (hostId) => removingHosts.tryEnter(hostId),
    removing: (hostId) => removingHosts.has(hostId),
  };
}

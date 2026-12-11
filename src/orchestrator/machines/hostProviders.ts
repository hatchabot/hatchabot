import { envSettings } from '../../config/envCatalog.js';
import { fleetDefaultImage } from '../../config/fleetImage.js';
import type { VolumeEventSink } from '../../providers/localDockerProvider.js';
import type { RuntimeProvider } from '../../providers/provider.js';
import { resolveProvider } from '../../providers/resolveProvider.js';
import type { AppShutdown } from '../../util/appShutdown.js';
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

export const HOST_GOING = 'That host is being removed.';

export function hostRemovalRefusal(hosts: HostProviders, hostId: string): string | undefined {
  return hosts.removing(hostId) ? HOST_GOING : undefined;
}

/**
 * A host's Docker warnings go to the install journal and the agent's Activity.
 * Provision knows the agent before setup saves its ref. Other writes know the
 * container name, which identifies an agent only on the provider's host.
 */
export function createRuntimeEventLog(
  store: Pick<Store, 'listAllActiveAgents' | 'recordEvent'>,
  warn: (event: string, detail: Record<string, unknown>) => void,
): (hostId: string) => VolumeEventSink {
  return hostId => (event, detail) => {
    let agentId = detail.agentId;
    if (!agentId) {
      try {
        agentId = store.listAllActiveAgents().find(a => a.hostId === hostId && a.runtimeRef === detail.runtimeRef)?.id;
      } catch { /* still write the journal line if the lookup fails */ }
    }
    try { warn(event, { ...detail, ...(agentId ? { agentId } : {}) }); } catch { /* as below */ }
    if (agentId) {
      try { store.recordEvent(agentId, event, detail); } catch { /* a timeline write never breaks the write */ }
    }
  };
}

export interface HostProvidersDeps {
  volumeEventForHost: (hostId: string) => VolumeEventSink;
  shutdown?: AppShutdown;
  store: Pick<Store, 'getHost'>;
  /** Keyed by Host.provider: 'mock', 'local-docker'. */
  providers: Map<string, RuntimeProvider>;
  /** Build any prepopulated runner cache with this mount's host-specific warning sinks. */
  remoteProviders?: (volumeEventForHost: HostProvidersDeps['volumeEventForHost']) => Map<string, RuntimeProvider>;
  /**
   * The fleet's default runtime image and the name prefix every runner's
   * provider is made with, as the service started with them, like this
   * machine's provider and the other services (HATCHABOT_IMAGE,
   * HATCHABOT_PREFIX). Not handed in, they are read once, as the registry is made.
   */
  defaultBase?: string;
  prefix?: string;
}

export function createHostProviders(deps: HostProvidersDeps): HostProviders {
  const registry = createRouteHostProviders(deps);
  registry.registered();
  return registry.hosts;
}

/** A standalone mount borrows the host's inputs until registration succeeds.
 * A registry supplied by start() already belongs to the application's shutdown. */
export function createRouteHostProviders(deps: HostProvidersDeps & { hostProviders?: HostProviders }) {
  const buildRemoteCache = deps.remoteProviders;
  if (buildRemoteCache !== undefined && typeof buildRemoteCache !== 'function') {
    throw new Error('remoteProviders must be a factory that receives the mount’s volume warning sinks.');
  }
  if (deps.hostProviders) return { hosts: deps.hostProviders, registered() {} };
  const { store, providers, shutdown } = deps;
  const image = deps.defaultBase ?? fleetDefaultImage();
  const prefix = deps.prefix ?? envSettings.prefix.read();
  // Remote runner providers (Cluster mode) are built per host from its stored
  // Docker endpoint and kept for the process: this cache is that store.
  let remoteProviderCache = new Map<string, RuntimeProvider>();
  let ownsInputs = false;
  /** Runners whose removal is under way, one at a time each (an `underWay` by host): no agent is created, imported or moved onto one (HB-0275). */
  const removingHosts = underWay();
  shutdown?.onDispose('providers', () => {
    const all = new Set([...remoteProviderCache.values(), ...(ownsInputs ? providers.values() : [])]);
    remoteProviderCache.clear();
    for (const provider of all) {
      try {
        if (provider.runner) provider.runner.dispose();
        else if ('dispose' in provider && typeof provider.dispose === 'function') provider.dispose();
      } catch (err) { shutdown.report('provider', err); }
    }
  });
  const hosts: HostProviders = {
    providerFor: (hostId) => {
      const host = store.getHost(hostId);
      if (!host) throw new Error(`No such host: ${hostId}`);
      return resolveProvider(host, providers, remoteProviderCache, {
        volumeEventForHost: deps.volumeEventForHost,
        shutdown: deps.shutdown,
        // As the service started, defaults included: the provider's own are the same.
        image,
        prefix,
      });
    },
    forget: (hostId) => {
      for (const [k, p] of [...remoteProviderCache]) if (k.startsWith(`${hostId}:`)) { p.runner?.dispose(); remoteProviderCache.delete(k); }
    },
    beginRemoval: (hostId) => removingHosts.tryEnter(hostId),
    removing: (hostId) => removingHosts.has(hostId),
  };
  return {
    hosts,
    registered() {
      if (ownsInputs) return;
      const cache = buildRemoteCache?.(deps.volumeEventForHost);
      ownsInputs = true;
      if (!cache) return;
      // Any lookups made during construction used a private cache. The host's
      // cache is authoritative once serving, even if its endpoints changed.
      for (const provider of remoteProviderCache.values()) {
        const dispose = () => provider.runner?.dispose();
        if (shutdown) shutdown.retire(provider, dispose);
        else dispose();
      }
      remoteProviderCache = cache;
    },
  };
}

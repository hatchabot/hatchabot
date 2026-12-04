import type { RuntimeProvider } from '../../providers/provider.js';

/**
 * Every tag on a host that IS the fleet default's image (`:latest` under
 * another name), cached like the image info: the agent list's "image trial"
 * and "image is the default" marks ask it for each agent's host. It was a
 * Map and a function of `registerRoutes` (src/api/routes.ts) until HB-1619.
 */
export type DefaultAliasesFor = (hostId: string) => Promise<Set<string>>;

export interface DefaultAliasesDeps {
  providerFor: (hostId: string) => RuntimeProvider;
  /** The fleet's default runtime image (HATCHABOT_IMAGE, read once at the start). */
  defaultBase: string;
}

export function createDefaultAliases(deps: DefaultAliasesDeps): DefaultAliasesFor {
  const { providerFor, defaultBase: DEFAULT_BASE } = deps;
  const aliasCache = new Map<string, { at: number; value: Promise<Set<string>> }>();
  const defaultAliasesFor = (hostId: string): Promise<Set<string>> => {
    const hit = aliasCache.get(hostId);
    if (hit && Date.now() - hit.at < 10_000) return hit.value;
    const value = providerFor(hostId).listImageTags().then((tags) => {
      const latest = tags.find((t) => t.tag === DEFAULT_BASE)?.imageId;
      return new Set(latest ? tags.filter((t) => t.imageId === latest).map((t) => t.tag) : []);
    }).catch(() => new Set<string>());
    aliasCache.set(hostId, { at: Date.now(), value });
    return value;
  };
  return defaultAliasesFor;
}

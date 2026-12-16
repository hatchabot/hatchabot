import { describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { createHostProviders, createRouteHostProviders, hostRemovalRefusal } from '../src/orchestrator/machines/hostProviders.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import type { RuntimeProvider } from '../src/providers/provider.js';
import { AppShutdown } from '../src/util/appShutdown.js';
import { Store } from '../src/store/store.js';
import { envSettings } from '../src/config/envCatalog.js';
import { fleetDefaultImage } from '../src/config/fleetImage.js';
import { clearLiveSettings, setLiveSetting } from '../src/config/liveSettings.js';

/** Each host's runtime provider and the runners being removed (src/orchestrator/machines/hostProviders.ts, HB-1619). Every id is made up. */
describe('host providers', () => {
  const world = () => {
    const store = new Store(new Database(':memory:'));
    store.insertHost({ id: 'h1', ownerId: 'o', kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
    const local = new MockProvider();
    const remote = new Map<string, RuntimeProvider>();
    return { store, local, remote, hosts: createHostProviders({ volumeEventForHost: () => () => {}, store, providers: new Map([['mock', local]]), remoteProviders: () => remote }) };
  };

  it('this machine\'s provider is the one its kind names; an unknown host throws, naming it', () => {
    const { local, hosts } = world();
    expect(hosts.providerFor('h1')).toBe(local);
    expect(() => hosts.providerFor('h-gone')).toThrow('No such host: h-gone');
  });

  it('one removal of a runner at a time, held until it ends', () => {
    const { hosts } = world();
    expect(hosts.removing('r1')).toBe(false);
    const held = hosts.beginRemoval('r1');
    expect(held).toBeTypeOf('function');
    expect(hosts.removing('r1')).toBe(true);
    expect(hostRemovalRefusal(hosts, 'r1')).toBe('That host is being removed.');
    expect(hosts.beginRemoval('r1')).toBeUndefined();
    expect(hosts.removing('r2')).toBe(false);
    expect(hostRemovalRefusal(hosts, 'r2')).toBeUndefined();
    held!();
    expect(hostRemovalRefusal(hosts, 'r1')).toBeUndefined();
    expect(hosts.removing('r1')).toBe(false);
    expect(hosts.beginRemoval('r1')).toBeTypeOf('function');
  });

  it.each(['failed', 'registered'])('disposes the providers acquired by a %s mount', async stage => {
    const { store, local, remote } = world();
    const endpoint = 'ssh://fixture';
    store.insertHost({ id: 'r1', ownerId: 'o', kind: 'cloud', provider: 'mock', name: 'Runner',
      settings: { dockerHost: endpoint }, createdAt: 'now' });
    const cached = new MockProvider();
    const disposeCached = vi.spyOn(cached, 'dispose');
    remote.set(`r1:${endpoint}`, cached);
    const shutdown = new AppShutdown(vi.fn());
    const mount = createRouteHostProviders({ volumeEventForHost: () => () => {}, store, providers: new Map([['mock', local]]), remoteProviders: () => remote, shutdown });
    const provisional = mount.hosts.providerFor('r1');
    const disposeProvisional = vi.spyOn(provisional.runner!, 'dispose');
    if (stage === 'registered') {
      mount.registered();
      expect(mount.hosts.providerFor('r1')).toBe(cached);
    }
    await shutdown.stop();
    expect(disposeProvisional).toHaveBeenCalledOnce();
    expect(disposeCached).toHaveBeenCalledTimes(stage === 'registered' ? 1 : 0);
    if (stage === 'failed') expect(remote.get(`r1:${endpoint}`)).toBe(cached);
    else expect(remote.size).toBe(0);
  });

  it('refuses a prebuilt runner cache whose warning destination belongs to another mount', () => {
    const { store, local } = world();
    const deps = { store, providers: new Map([['mock', local]]), volumeEventForHost: () => vi.fn(),
      remoteProviders: new Map([['r1:ssh://fixture', new MockProvider()]]) };
    // @ts-expect-error A standalone caller must build its cached providers with the mount's sinks.
    expect(() => createRouteHostProviders(deps)).toThrow(/remoteProviders must be a factory/);
  });

  it('a removed runner\'s providers are let go, each one\'s runner disposed; another runner\'s stay', () => {
    const { remote, hosts } = world();
    const disposed: string[] = [];
    const runnerOf = (key: string) => ({ runner: { dispose: () => { disposed.push(key); } } }) as unknown as RuntimeProvider;
    for (const key of ['r1:tcp://10.0.0.5:2376', 'r1:ssh://runner', 'r10:tcp://10.0.0.6:2376']) remote.set(key, runnerOf(key));
    hosts.forget('r1');
    expect(disposed).toEqual(['r1:tcp://10.0.0.5:2376', 'r1:ssh://runner']);
    expect([...remote.keys()]).toEqual(['r10:tcp://10.0.0.6:2376']);
  });

  it('a runner\'s provider is made with HATCHABOT_IMAGE and HATCHABOT_PREFIX as the service started with them: unset or empty, the defaults (HB-1731); spaced, as written; a later change is not followed (HB-1650)', () => {
    /** A registry made now, from the settings as they are (or those handed in): each runner() is a new runner's provider, its image and prefix. */
    const made = (deps: { defaultBase?: string; prefix?: string } = {}) => {
      const store = new Store(new Database(':memory:'));
      const hosts = createHostProviders({ volumeEventForHost: () => () => {}, store, providers: new Map([['mock', new MockProvider()]]), ...deps });
      let n = 0;
      return {
        runner() {
          const id = `r${++n}`;
          store.insertHost({ id, ownerId: 'o', kind: 'cloud', provider: 'mock', name: `Runner ${n}`, settings: { dockerHost: `ssh://runner@10.0.0.${n}` }, createdAt: 'now' });
          const { image, prefix } = hosts.providerFor(id) as unknown as { image: string; prefix: string };
          hosts.forget(id);
          return { image, prefix };
        },
      };
    };
    /** The settings changed after the start, inherited and live. */
    const changeLater = () => {
      vi.stubEnv('HATCHABOT_IMAGE', 'registry.example.org/later/runtime:latest');
      vi.stubEnv('HATCHABOT_PREFIX', 'later');
      setLiveSetting('HATCHABOT_IMAGE', 'registry.example.org/live/runtime:latest');
      setLiveSetting('HATCHABOT_PREFIX', 'live');
    };
    try {
      for (const [image, prefix] of [[undefined, undefined], ['registry.example.org/house/runtime:2026.9.8', 'house'], ['', ''], [' registry.example.org/house/runtime:latest ', ' house ']] as const) {
        clearLiveSettings();
        vi.stubEnv('HATCHABOT_IMAGE', image);
        vi.stubEnv('HATCHABOT_PREFIX', prefix);
        const registry = made();
        changeLater();
        // Empty is the default, as docker refuses an empty name (HB-1731).
        const want = { image: image || 'hatchabot-runtime:latest', prefix: prefix || 'hatchabot' };
        expect(registry.runner(), JSON.stringify([image, prefix])).toEqual(want);
        expect(registry.runner(), JSON.stringify([image, prefix])).toEqual(want);
      }
      // From the catalogue when missing, as the registry is made.
      clearLiveSettings();
      const was = [envSettings.image.default, envSettings.prefix.default] as const;
      let fromCatalogue: ReturnType<typeof made>;
      try {
        vi.stubEnv('HATCHABOT_IMAGE', undefined);
        vi.stubEnv('HATCHABOT_PREFIX', undefined);
        envSettings.image.default = 'registry.example.org/default/runtime:latest';
        envSettings.prefix.default = 'example-default';
        fromCatalogue = made();
      } finally { [envSettings.image.default, envSettings.prefix.default] = was; }
      expect(fromCatalogue.runner()).toEqual({ image: 'registry.example.org/default/runtime:latest', prefix: 'example-default' });
      // A live value over the inherited one, as the registry is made; a live clear masks it.
      vi.stubEnv('HATCHABOT_IMAGE', 'registry.example.org/inherited/runtime:latest');
      vi.stubEnv('HATCHABOT_PREFIX', 'inherited');
      setLiveSetting('HATCHABOT_IMAGE', 'registry.example.org/live/runtime:latest');
      setLiveSetting('HATCHABOT_PREFIX', undefined);
      expect(made().runner()).toEqual({ image: 'registry.example.org/live/runtime:latest', prefix: 'hatchabot' });
      // Handed in, they are the ones, whatever the settings say.
      expect(made({ defaultBase: 'registry.example.org/given/runtime:latest', prefix: 'given' }).runner()).toEqual({ image: 'registry.example.org/given/runtime:latest', prefix: 'given' });
      expect(made({ prefix: '' }).runner().prefix).toBe('');
      // A caller's own settings are read alone: no live value, no inherited one; spaces kept.
      expect(fleetDefaultImage({ HATCHABOT_IMAGE: 'registry.example.org/given/runtime:latest' })).toBe('registry.example.org/given/runtime:latest');
      expect(fleetDefaultImage({ HATCHABOT_IMAGE: ' registry.example.org/given/runtime:latest ' })).toBe(' registry.example.org/given/runtime:latest ');
      expect(fleetDefaultImage({})).toBe('hatchabot-runtime:latest');
      expect(fleetDefaultImage({ HATCHABOT_IMAGE: '' })).toBe('hatchabot-runtime:latest');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import { createHostProviders, createRouteHostProviders } from '../src/orchestrator/machines/hostProviders.js';
import { resolveProvider } from '../src/providers/resolveProvider.js';
import { LocalDockerProvider } from '../src/providers/localDockerProvider.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import type { RuntimeProvider } from '../src/providers/provider.js';
import type { Host } from '../src/domain/types.js';

const host = (over: Partial<Host> = {}): Host => ({
  id: 'h1', ownerId: 'o', kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now', ...over,
});

const volumeEventForHost = () => () => {};

describe('resolveProvider', () => {
  it('requires the volume warning destination at each construction boundary', () => {
    const providers = new Map<string, RuntimeProvider>();
    const inputs = { store: { getHost: () => undefined }, providers };
    // expectTypeOf checks the call signatures without opening a provider.
    // @ts-expect-error The Docker provider requires its options.
    expectTypeOf(LocalDockerProvider).toBeConstructibleWith();
    // @ts-expect-error The options must include volumeEvent.
    expectTypeOf(LocalDockerProvider).toBeConstructibleWith({});
    // @ts-expect-error The install registry needs the host's logger.
    expectTypeOf(createHostProviders).toBeCallableWith(inputs);
    // @ts-expect-error A standalone route registry needs it too.
    expectTypeOf(createRouteHostProviders).toBeCallableWith(inputs);
    // @ts-expect-error The resolver requires its options.
    expectTypeOf(resolveProvider).toBeCallableWith(host(), providers, new Map());
    // @ts-expect-error The resolver options must include the host's logger.
    expectTypeOf(resolveProvider).toBeCallableWith(host(), providers, new Map(), {});
  });

  it('resolves the shared, name-keyed provider for a plain host', () => {
    const mock = new MockProvider();
    const shared = new Map<string, RuntimeProvider>([['mock', mock]]);
    expect(resolveProvider(host(), shared, new Map(), { volumeEventForHost })).toBe(mock);
  });

  it('builds a remote-pointed provider for a runner host (settings.dockerHost), cached per host', () => {
    const shared = new Map<string, RuntimeProvider>();
    const cache = new Map<string, RuntimeProvider>();
    const runner = host({ id: 'runner1', kind: 'cloud', provider: 'remote-docker', settings: { dockerHost: 'ssh://runner@10.0.0.9' } });

    const p = resolveProvider(runner, shared, cache, { volumeEventForHost, image: 'img:latest', prefix: 'aclaw' });
    expect(p).toBeInstanceOf(LocalDockerProvider);
    expect((p as LocalDockerProvider).remote).toBe(true);
    expect((p as LocalDockerProvider).key).toBe('remote-docker');
    // second call returns the SAME instance (built once, kept for the process)
    expect(resolveProvider(runner, shared, cache, { volumeEventForHost })).toBe(p);
  });

  it('rebuilds when the endpoint changes', () => {
    const cache = new Map<string, RuntimeProvider>();
    const a = resolveProvider(host({ id: 'r', settings: { dockerHost: 'ssh://a' } }), new Map(), cache, { volumeEventForHost });
    const dispose = vi.spyOn(a.runner!, 'dispose');
    const b = resolveProvider(host({ id: 'r', settings: { dockerHost: 'ssh://b' } }), new Map(), cache, { volumeEventForHost });
    expect(a).not.toBe(b);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(cache.size).toBe(1);
  });

  it('throws for a plain host whose named provider is not registered', () => {
    expect(() => resolveProvider(host({ provider: 'nope' }), new Map(), new Map(), { volumeEventForHost })).toThrow(/No provider registered/);
  });
});

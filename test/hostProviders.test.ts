import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { createHostProviders } from '../src/orchestrator/machines/hostProviders.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import type { RuntimeProvider } from '../src/providers/provider.js';
import { Store } from '../src/store/store.js';

/** Each host's runtime provider and the runners being removed (src/orchestrator/machines/hostProviders.ts, HB-1619). Every id is made up. */
describe('host providers', () => {
  const world = () => {
    const store = new Store(new Database(':memory:'));
    store.insertHost({ id: 'h1', ownerId: 'o', kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
    const local = new MockProvider();
    const remote = new Map<string, RuntimeProvider>();
    return { store, local, remote, hosts: createHostProviders({ store, providers: new Map([['mock', local]]), remoteProviders: remote }) };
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
    expect(hosts.beginRemoval('r1')).toBeUndefined();
    expect(hosts.removing('r2')).toBe(false);
    held!();
    expect(hosts.removing('r1')).toBe(false);
    expect(hosts.beginRemoval('r1')).toBeTypeOf('function');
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
});

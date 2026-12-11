import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { MockProvider } from '../src/providers/mockProvider.js';
import type { OpsJails } from '../src/providers/provider.js';
import { testWorld } from './helpers/testWorld.js';

/**
 * Only a management agent's doorman may use the door — but a rebuild replaces
 * that doorman, and docker gives the new one a different address. Refusing it
 * cost a live agent its AI for half a minute (2026-09-19).
 */

async function world(addresses: () => string[], dockerEnv?: NodeJS.ProcessEnv) {
  const looks: string[] = [];
  // A real method, using `this` — the real provider's does (it reaches for
  // docker), and a detached call would throw instead of answering.
  class Probing extends MockProvider {
    readonly marker = 'doorman-probe';
    // Its ops jails whole (provider.ts): only the doormen are looked at here.
    override opsJails: OpsJails = this;
    async ensureOpsJail(): Promise<{ network: string; doorHost: string; doorPort: number }> { throw new Error('not in this test'); }
    async removeOpsJail(): Promise<void> {}
    async doormanAddresses(id: string): Promise<string[]> {
      if (this?.marker !== 'doorman-probe') throw new TypeError('called without its provider');
      looks.push(id);
      return addresses();
    }
  }
  const { store, f, register } = testWorld({ provider: new Probing(), secrets: { put: async () => {}, get: async () => 'x', delete: async () => {} } });
  store.insertHost({ id: 'h1', ownerId: 'o', kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' } as never);
  store.insertAIProfile({ id: 'p1', ownerId: 'o', name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'm', secretRef: 'ai/p1', createdAt: 'now' } as never);
  const routes = await register({ channel: { kind: 'telegram', pool: { owns: () => false } } as never, ...(dockerEnv ? { dockerEnv } : {}) });
  store.insertAgent({
    id: 'ops-1', ownerId: 'o', name: 'Hatchabot', slug: 'hatchabot', state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1',
    runtimeRef: 'docker://ops-1', persona: '', sharedMemory: false, webOnly: true, ops: true, createdAt: 'now', updatedAt: 'now',
  } as never);
  return { store, f, looks, peerOk: routes.opsDoor.handlers.peerOk!, door: routes.opsDoor };
}

describe('who the door lets in', () => {
  it('lets the current doorman in and keeps everyone else out', async () => {
    const { peerOk } = await world(() => ['172.17.0.2', '172.20.0.2']);
    expect(await peerOk('172.17.0.2')).toBe(true);
    expect(await peerOk('172.17.0.9')).toBe(false); // an ordinary agent on the same bridge
    expect(await peerOk('')).toBe(false);
  });

  it('follows the doorman to its new address after a rebuild', async () => {
    let current = ['172.17.0.2'];
    const { peerOk } = await world(() => current);
    // The "look again" gate is a second of Date: a faked one, moved by the test (HB-1631).
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => { vi.useRealTimers(); });
    expect(await peerOk('172.17.0.2')).toBe(true);
    // A rebuild replaces the doorman; docker hands out a different address.
    current = ['172.17.0.7'];
    expect(await peerOk('172.17.0.7')).toBe(false); // within the second of the last look: not looked at again
    vi.advanceTimersByTime(1100); // past the "look again" gate
    expect(await peerOk('172.17.0.7')).toBe(true);
  });

  it('does not ask docker on every knock', async () => {
    const { peerOk, looks } = await world(() => ['172.17.0.2']);
    expect(await peerOk('172.17.0.2')).toBe(true);
    const after = looks.length;
    for (let i = 0; i < 20; i++) await peerOk('172.17.0.99'); // a stranger, hammering
    expect(looks.length - after).toBeLessThanOrEqual(2);
  });
});

describe('one read of the doormen at a time (HB-1622)', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('a stranger knocking while the re-read of a stale doorman is under way shares that read', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { peerOk, looks } = await world(() => ['172.17.0.2']);
    expect(await peerOk('172.17.0.2')).toBe(true);
    expect(looks).toHaveLength(1);
    vi.setSystemTime(Date.now() + 60_000); // the known address is stale, and the "look again" gate is past
    expect(await Promise.all([peerOk('172.17.0.2'), peerOk('172.17.0.99')])).toEqual([true, false]);
    expect(looks).toHaveLength(2);
    vi.setSystemTime(Date.now() + 60_000);
    expect(await peerOk('172.17.0.99')).toBe(false);
    expect(looks).toHaveLength(3); // the read is over: the next one looks again
  });
});

describe('Docker Desktop: the door on loopback', () => {
  afterEach(() => { delete process.env.HATCHABOT_DOCKER_DESKTOP; });

  it('accepts a loopback peer when no Docker address could be bound, and still refuses container addresses that are not doormen', async () => {
    process.env.HATCHABOT_DOCKER_DESKTOP = '1';
    const { peerOk, door } = await world(() => ['172.20.0.2']);
    // Bind the way a Mac does: no docker address available, loopback taken.
    await door.open(undefined);
    expect(door.boundHost()).toBe('127.0.0.1');
    expect(door.loopbackDoorman('127.0.0.1')).toBe(true);
    expect(door.loopbackDoorman('::1')).toBe(true);

    // The doorman's connection arrives NAT'd, as loopback: let it in.
    expect(await peerOk('127.0.0.1')).toBe(true);
    expect(await peerOk('::ffff:127.0.0.1')).toBe(true);
    // Its own address still works, and a stranger's still does not.
    expect(await peerOk('172.20.0.2')).toBe(true);
    expect(await peerOk('172.20.0.9')).toBe(false);
  }, 10_000);

  it("reads Docker Desktop from the environment the boot hands the routes (ApiDeps.dockerEnv), not this process's", async () => {
    // This process says Linux; the environment handed in says Docker Desktop (HB-1654).
    process.env.HATCHABOT_DOCKER_DESKTOP = '0';
    const { peerOk, door } = await world(() => ['172.20.0.2'], { HATCHABOT_DOCKER_DESKTOP: '1' });
    await door.open(undefined);
    expect(door.boundHost()).toBe('127.0.0.1');
    expect(await peerOk('127.0.0.1')).toBe(true);
    expect(await peerOk('172.20.0.9')).toBe(false);
  }, 10_000);

  it('on Linux a door that fell back to loopback lets no bare loopback peer in (HB-0019)', async () => {
    process.env.HATCHABOT_DOCKER_DESKTOP = '0';
    const { peerOk, door } = await world(() => ['172.20.0.2']);
    await door.open(undefined);
    expect(door.boundHost()).toBe('127.0.0.1');
    expect(door.loopbackDoorman('127.0.0.1')).toBe(false);
    expect(await peerOk('127.0.0.1')).toBe(false);
    expect(await peerOk('172.20.0.2')).toBe(true);
  }, 10_000);
});

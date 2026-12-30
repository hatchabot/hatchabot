import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { rmSync } from 'node:fs';
import { SHIM_DNS, tailscaleShim } from './helpers/tailscaleShim.js';

/**
 * Who answers at an address a switch does not hold (src/ops/tailnet.ts
 * probeListener; HB-1862, design S99 R4): under a test runner the default
 * never connects, so no test reaches the ports this machine's real install
 * listens on (8091 the management door, 8092 the public listener, 8094 the
 * listener for tailscale serve) unless it hands in a probe of its own.
 */
/**
 * `connect` here never dials a port this test did not open (`opened`): any other is answered by a stand-in
 * socket that fails at once with ECONNREFUSED, or the error `errors` names for it, or never answers
 * (`silent`). So not even a regression, or a mutant of the guard, can reach 8091, 8092 or 8094.
 */
const connects = vi.hoisted(() => ({
  to: [] as Array<{ host?: string; port?: number }>, opened: [] as number[], errors: {} as Record<number, string>, silent: [] as number[],
}));
vi.mock('node:net', async original => {
  const net = await original<typeof import('node:net')>();
  const { EventEmitter } = await import('node:events');
  const connect = ((...args: Parameters<typeof net.connect>) => {
    const { host, port } = (args[0] ?? {}) as { host?: string; port?: number };
    connects.to.push({ host, port });
    if (typeof port === 'number' && connects.opened.includes(port)) return net.connect(...args);
    const socket = Object.assign(new EventEmitter(), { destroy: () => socket });
    if (typeof port !== 'number' || !connects.silent.includes(port)) {
      setImmediate(() => socket.emit('error', Object.assign(new Error('fixture: no such listener'), { code: (port && connects.errors[port]) || 'ECONNREFUSED' })));
    }
    return socket as unknown as ReturnType<typeof net.connect>;
  }) as typeof net.connect;
  return { ...net, connect, default: { ...net, connect } };
});

const { connectListener, funnelOff, probeListener } = await import('../src/ops/tailnet.js');
const { tableProbe } = await import('./helpers/listenerProbe.js');

const dirs: string[] = [];
afterEach(() => {
  connects.to.length = 0;
  connects.opened.length = 0;
  connects.silent.length = 0;
  for (const k of Object.keys(connects.errors)) delete connects.errors[Number(k)];
  vi.unstubAllEnvs();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('the probe a switch uses unless a test hands one in (HB-1862)', () => {
  it('under a test runner it never connects, and cannot tell', async () => {
    for (const port of [8091, 8092, 8094]) expect(await probeListener('127.0.0.1', port)).toBe('unknown');
    expect(connects.to).toEqual([]);
  });

  it('nor does funnelOff with no probe handed in: forwards to those ports stay pending, untouched', async () => {
    const shim = tailscaleShim();
    dirs.push(shim.dir);
    vi.stubEnv('HATCHABOT_TAILSCALE_BIN', shim.bin);
    const hp = `${SHIM_DNS}:8443`;
    const config = { AllowFunnel: { [hp]: true }, Web: { [hp]: { Handlers: {
      '/': { Proxy: 'http://127.0.0.1:8092' }, '/ops': { Proxy: 'http://127.0.0.1:8091' }, '/serve': { Proxy: 'http://127.0.0.1:8094' },
    } } } };
    shim.setConfig(config);
    const r = await funnelOff(8092, 8443, { privatePorts: [8091, 8094], bindings: [{ port: 8092, address: '127.0.0.1', unconfirmed: true },
      { port: 8091, address: '127.0.0.1', unconfirmed: true }, { port: 8094, address: '127.0.0.1', unconfirmed: true }] });
    expect(r).toMatchObject({ ok: false, removed: [], foreign: [] });
    // Nor with no bindings named: the public listener is never Hatchabot's by its address alone.
    expect(await funnelOff(8092, 8443)).toMatchObject({ ok: false, removed: [], foreign: [] });
    expect(connects.to).toEqual([]);
    expect(shim.config()).toEqual(config);
  });

  it('the real connect tells nobody from another program, at a port the test opened', async () => {
    const { createServer } = await import('node:net');
    const server = createServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as import('node:net').AddressInfo).port;
    connects.opened.push(port);
    expect(await connectListener('127.0.0.1', port)).toBe('answered');
    await new Promise((resolve) => server.close(resolve));
    expect(await connectListener('127.0.0.1', port)).toBe('refused');
    // A host name is never dialled: which address tailscaled would use is not known.
    expect(await connectListener('localhost', port)).toBe('unknown');
    expect(connects.to).toEqual([{ host: '127.0.0.1', port }, { host: '127.0.0.1', port }]);
  });

  it('only a refused connect means nobody listens: another error, or no answer, cannot tell', async () => {
    // Made-up ports the stand-in answers for; nothing is dialled.
    connects.errors[47001] = 'EHOSTUNREACH';
    connects.errors[47002] = 'ENETUNREACH';
    connects.silent.push(47003);
    expect(await connectListener('127.0.0.1', 47000)).toBe('refused');
    expect(await connectListener('127.0.0.1', 47001)).toBe('unknown');
    expect(await connectListener('127.0.0.1', 47002)).toBe('unknown');
    expect(await connectListener('127.0.0.1', 47003, 50)).toBe('unknown');
  });

  it('an address of another machine is never probed, even at a private port with no address of its own', async () => {
    const shim = tailscaleShim();
    dirs.push(shim.dir);
    vi.stubEnv('HATCHABOT_TAILSCALE_BIN', shim.bin);
    const hp = `${SHIM_DNS}:8443`;
    // 192.0.2.10 is a documentation address: not this machine's.
    const config = { AllowFunnel: { [hp]: true }, Web: { [hp]: { Handlers: { '/x': { Proxy: 'http://192.0.2.10:47093' } } } } };
    shim.setConfig(config);
    const listed = vi.spyOn(os, 'networkInterfaces');
    try {
      // On a network it is told for another machine's, and is nothing of ours to turn off (HB-2181); before that, undecided.
      for (const [address, settled] of [['192.0.2.20', true], ['127.0.0.1', false]] as const) {
        listed.mockReturnValue({ eth0: [{ address, internal: !settled }] } as never); syncBuiltinESMExports();
        const probe = tableProbe(() => 'refused');
        const r = await funnelOff(47092, 8443, { privatePorts: [47093], bindings: [{ port: 47092, address: '127.0.0.1', unconfirmed: true }, { port: 47093 }], probe });
        expect(r, address).toMatchObject({ ok: settled, removed: [] });
        expect(probe.asked).toEqual([]);
        expect(shim.config()).toEqual(config);
      }
    } finally { listed.mockRestore(); syncBuiltinESMExports(); }
  });
});

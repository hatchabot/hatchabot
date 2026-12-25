import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KNOWN_TAILSCALE, funnelOff, funnelStatus, lookForTailscaleAt, type TailscaleLookup } from '../src/ops/tailnet.js';
import { funnelOnPrivatePort } from '../src/api/machine/reachRoutes.js';
import { publicAccessFacts } from '../src/doctor.js';
import { SHIM_DNS, tailscaleShim } from './helpers/tailscaleShim.js';

/**
 * "No Tailscale on this machine" (HB-2047, review 1 #1): said only when there is no tailscale command at any
 * known place, none there that fails, no tailscaled socket, no tailscaled state folder and no Mac app, and
 * HATCHABOT_TAILSCALE_BIN is not set. Then Funnel publishes nothing, and Off and the start go ahead.
 * Anything else with no command that answers is "cannot tell", which keeps a cleanup pending, as before.
 * Safeguard d, the doctor and the switch all read it through funnelStatus. The places are this test's own
 * (lookForTailscaleAt): nothing here looks at the machine's real Tailscale.
 */
let dir: string;
let places: TailscaleLookup;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'hb-lookup-'));
  vi.stubEnv('HATCHABOT_TAILSCALE_BIN', '');
  // Where this test's machine would keep each thing; none of them exists until a test makes it.
  places = {
    bins: [join(dir, 'usr-local-bin', 'tailscale'), join(dir, 'snap-bin', 'tailscale')],
    sockets: [join(dir, 'run', 'tailscaled.sock')],
    state: [join(dir, 'var-lib-tailscale')],
    bundles: [join(dir, 'Tailscale.app')],
  };
  lookForTailscaleAt(places);
});
afterEach(() => {
  lookForTailscaleAt(undefined);
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const make = (path: string, body?: string) => {
  mkdirSync(join(path, '..'), { recursive: true });
  if (body === undefined) mkdirSync(path, { recursive: true });
  else { writeFileSync(path, body); chmodSync(path, 0o755); }
};
const noTailscale = async () => {
  const status = await funnelStatus();
  return status.readable && status.entries.length === 0 && (await funnelOff(8092, 8443)).ok;
};

describe('when Hatchabot says there is no Tailscale on this machine (HB-2047)', () => {
  it('nothing at any place: Funnel publishes nothing, Off is done, safeguard d and the doctor agree', async () => {
    expect(await noTailscale()).toBe(true);
    expect(await funnelOnPrivatePort(8080)).toBe(false);
    const facts = await publicAccessFacts({}, join(dir, 'missing.sqlite'), 8080, { autoUpgrade: async () => ({ ok: true }), envPath: join(dir, 'settings') });
    expect(facts.funnel).toEqual({ toPublicPort: false, toPrivatePort: false });
  });

  it.each([
    ['a package removed but not purged (its state folder left)', (p: TailscaleLookup) => make(p.state[0]!)],
    ['tailscaled running (its socket)', (p: TailscaleLookup) => make(p.sockets[0]!, '')],
    ['the Mac app', (p: TailscaleLookup) => make(p.bundles[0]!)],
    ['a command that is there and fails', (p: TailscaleLookup) => make(p.bins[1]!, '#!/bin/sh\nexit 3\n')],
  ])('%s: cannot tell, so nothing reads as empty and Off stays pending', async (_name, plant) => {
    plant(places);
    expect(await funnelStatus()).toMatchObject({ readable: false });
    expect(await funnelOff(8092, 8443)).toMatchObject({ ok: false, noCommand: true });
    expect(await funnelOnPrivatePort(8080)).toBeUndefined();
    const facts = await publicAccessFacts({}, join(dir, 'missing.sqlite'), 8080, { autoUpgrade: async () => ({ ok: true }), envPath: join(dir, 'settings') });
    expect(facts.funnel).toBeUndefined();
  });

  it('HATCHABOT_TAILSCALE_BIN naming a command that is not there is never "no Tailscale"', async () => {
    vi.stubEnv('HATCHABOT_TAILSCALE_BIN', join(dir, 'named-but-missing'));
    expect(await funnelStatus()).toMatchObject({ readable: false });
    expect((await funnelOff(8092, 8443)).ok).toBe(false);
  });

  it('a command at a place off the service\'s PATH (the snap\'s) is found and read', async () => {
    const shim = tailscaleShim();
    try {
      const hp = `${SHIM_DNS}:8443`;
      shim.setConfig({ AllowFunnel: { [hp]: true }, Web: { [hp]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:8092' } } } } });
      make(places.bins[1]!, `#!/bin/sh\nexec ${JSON.stringify(shim.bin)} "$@"\n`);
      const status = await funnelStatus();
      expect(status.readable).toBe(true);
      expect(status.entries.map((e) => e.port)).toEqual([8443]);
    } finally { shim.cleanup(); }
  });

  it('the known places include the snap, sbin, MacPorts, Linuxbrew, the sockets and the state folders', () => {
    expect(KNOWN_TAILSCALE.bins).toEqual(expect.arrayContaining(['/snap/bin/tailscale', '/usr/sbin/tailscale', '/usr/local/sbin/tailscale', '/opt/local/bin/tailscale', '/home/linuxbrew/.linuxbrew/bin/tailscale', '/usr/local/bin/tailscale', '/usr/bin/tailscale']));
    expect(KNOWN_TAILSCALE.sockets).toEqual(expect.arrayContaining(['/run/tailscale/tailscaled.sock', '/var/run/tailscale/tailscaled.sock', '/var/snap/tailscale/common/socket/tailscaled.sock']));
    expect(KNOWN_TAILSCALE.state).toEqual(expect.arrayContaining(['/var/lib/tailscale', '/var/snap/tailscale', '/Library/Tailscale']));
    expect(KNOWN_TAILSCALE.bundles).toContain('/Applications/Tailscale.app');
  });
});

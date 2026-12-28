import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { Store } from '../src/store/store.js';
import { adminAccounts, evaluateSafeguards, failingSafeguards, publicConfig, SIGNIN_COUNTS_KEPT, type SafeguardFacts } from '../src/api/safeguards.js';
import { autoUpgradeStatus, realProbes, type AutoUpgradeProbes } from '../src/ops/autoUpgrade.js';
import { doctorReport, publicAccessLines, type DoctorFacts } from '../src/doctor.js';
import { parseFunnelStatus, targetsPort } from '../src/ops/tailnet.js';

const good = (): SafeguardFacts => ({
  authMode: 'accounts', managed: false,
  admins: [{ id: 'a1', name: 'robin', totp: 1, passkeyRpIds: [] }],
  invitedOnly: true, ownerHeader: false,
  ports: { main: 8080, public: 8092, ops: 8091, embed: 8093 },
  autoUpgrade: { ok: true }, funnelOnPrivatePort: false, loginFailLimit: 10, publicHost: 'box.example.com',
});
const failing = (f: SafeguardFacts) => failingSafeguards(evaluateSafeguards(f)).map((c) => c.id);

describe('safeguards: each one, off, is named', () => {
  it('all in place: nothing failing, and all ten are reported', () => {
    const checks = evaluateSafeguards(good());
    expect(failingSafeguards(checks)).toEqual([]);
    expect(checks.map((c) => c.letter).join('')).toBe('abcdefghij');
  });
  it('a. password mode; a hosted install', () => {
    expect(failing({ ...good(), authMode: 'password' })).toContain('auth-mode');
    expect(failing({ ...good(), managed: true })).toEqual(['auth-mode']);
    expect(failing({ ...good(), authMode: 'identity' })).toEqual([]);
  });
  it('b. an owner without a second factor; nobody owning the machine; a passkey made for another address', () => {
    expect(failing({ ...good(), admins: [{ id: 'a1', name: 'robin', totp: 0, passkeyRpIds: [] }] })).toEqual(['second-factor']);
    expect(failing({ ...good(), admins: [] })).toEqual(['second-factor']);
    expect(failing({ ...good(), admins: [{ id: 'a1', name: 'robin', totp: 0, passkeyRpIds: ['localhost'] }] })).toEqual(['second-factor']);
    expect(failing({ ...good(), admins: [{ id: 'a1', name: 'robin', totp: 0, passkeyRpIds: ['box.example.com'] }] })).toEqual([]);
    // Two owners: both must have one, and the report says who has not.
    const two = evaluateSafeguards({ ...good(), admins: [...good().admins, { id: 'a2', name: 'sam', totp: 0, passkeyRpIds: [] }] }).find((c) => c.id === 'second-factor')!;
    expect(two.ok).toBe(false);
    expect(two.detail).toContain('sam');
    expect(two.detail).not.toContain('robin');
  });
  it('c. invited-only off', () => { expect(failing({ ...good(), invitedOnly: false })).toEqual(['invited-only']); });
  it('d. the owner-header test switch; a port clash; Funnel pointed at the private port', () => {
    expect(failing({ ...good(), ownerHeader: true })).toEqual(['separate-listener']);
    for (const p of [8080, 8091, 8093]) expect(failing({ ...good(), ports: { ...good().ports, public: p } })).toEqual(['separate-listener']);
    expect(failing({ ...good(), funnelOnPrivatePort: true })).toEqual(['separate-listener']);
    expect(failing({ ...good(), funnelOnPrivatePort: undefined })).toEqual([]);
  });
  it('f. sign-in limits loosened too far', () => {
    expect(failing({ ...good(), loginFailLimit: 500 })).toEqual(['rate-limits']);
    expect(failing({ ...good(), loginFailLimit: 0 })).toEqual(['rate-limits']);
  });
  it('i. automatic upgrades off', () => {
    const c = evaluateSafeguards({ ...good(), autoUpgrade: { ok: false, why: 'pinned to v2.1.0' } }).find((x) => x.id === 'auto-upgrade')!;
    expect(c.ok).toBe(false);
    expect(c.detail).toBe('pinned to v2.1.0');
    expect(c.fix).toContain('follow-channel.sh --install stable');
  });
});

describe('the public-access setting', () => {
  it('is off unless it says funnel; an unknown value is on and broken (fail closed)', () => {
    for (const v of [undefined, '', 'off', '0', 'no', 'false', 'OFF']) expect(publicConfig({ HATCHABOT_PUBLIC_ACCESS: v } as never).on, String(v)).toBe(false);
    expect(publicConfig({ HATCHABOT_PUBLIC_ACCESS: 'funnel' } as never)).toMatchObject({ on: true, unknownProvider: undefined, port: 8092, funnelPort: 8443, invitedOnly: false });
    expect(publicConfig({ HATCHABOT_PUBLIC_ACCESS: 'cloudflare' } as never)).toMatchObject({ on: true, unknownProvider: 'cloudflare' });
    expect(publicConfig({ HATCHABOT_PUBLIC_ACCESS: '1' } as never).unknownProvider).toBe('1');
  });
  it('bad numbers fall back to the defaults, not to zero or infinity', () => {
    const c = publicConfig({ HATCHABOT_PUBLIC_IDLE_MINUTES: '0', HATCHABOT_PUBLIC_STEPUP_MINUTES: 'never', HATCHABOT_PUBLIC_FUNNEL_PORT: '80', HATCHABOT_PUBLIC_PORT: 'x', HATCHABOT_PUBLIC_FAILS_CEILING: '' } as never);
    expect(c).toMatchObject({ idleMs: 720 * 60_000, stepUpMs: 10 * 60_000, funnelPort: 8443, port: 8092, failsCeiling: 100 });
  });
  it('the ceiling is held to the number of sign-in counts kept: above it, the bound dropped a real first strike (HB-1442)', () => {
    expect(SIGNIN_COUNTS_KEPT).toBe(10_000);
    for (const [set, held] of [['100000', 10_000], ['10001', 10_000], ['10000', 10_000], ['9999', 9_999], ['5', 5], ['4', 100]] as const) {
      expect(publicConfig({ HATCHABOT_PUBLIC_FAILS_CEILING: set } as never).failsCeiling, set).toBe(held);
    }
  });
});

describe('automatic upgrades: what counts as on', () => {
  const probes = (o: Partial<{ enabled: string; active: string; unit: string | undefined; pin: string | undefined; platform: NodeJS.Platform }> = {}): AutoUpgradeProbes => ({
    platform: o.platform ?? 'linux', home: '/home/x', installDir: '/home/x/hatchabot', realpath: async (d) => d,
    systemctl: async (args) => (args[0] === 'is-enabled' ? ('enabled' in o ? o.enabled : 'enabled') : ('active' in o ? o.active : 'active')),
    readFile: async (p) => p.endsWith('.service')
      ? ('unit' in o ? o.unit : '[Service]\nType=oneshot\nExecStart=/usr/bin/env bash "/home/x/hatchabot/scripts/follow-channel.sh" stable\n')
      : o.pin,
  });
  it('the stable timer, enabled and running, not pinned', async () => {
    expect(await autoUpgradeStatus(probes())).toEqual({ ok: true, channel: 'stable' });
    expect((await autoUpgradeStatus(probes({ pin: 'stable\n' }))).ok).toBe(true);
  });
  it('no timer, a stopped timer, another channel, a pin, an unreadable unit, a Mac', async () => {
    expect((await autoUpgradeStatus(probes({ enabled: 'disabled' }))).ok).toBe(false);
    expect((await autoUpgradeStatus(probes({ enabled: undefined }))).ok).toBe(false);
    expect((await autoUpgradeStatus(probes({ active: 'inactive' }))).ok).toBe(false);
    for (const ch of ['beta', 'latest']) {
      const r = await autoUpgradeStatus(probes({ unit: `ExecStart=/usr/bin/env bash "/x/scripts/follow-channel.sh" ${ch}\n` }));
      expect(r).toMatchObject({ ok: false, channel: ch });
    }
    expect((await autoUpgradeStatus(probes({ unit: undefined }))).ok).toBe(false);
    expect((await autoUpgradeStatus(probes({ pin: 'v2.100.0\n' }))).why).toContain('pinned to v2.100.0');
    expect((await autoUpgradeStatus(probes({ platform: 'darwin' }))).ok).toBe(false);
  });
  it('a timer whose service was read but names no channel is said so, not that it could not be read (HB-1244)', async () => {
    const why = async (unit: string | undefined) => (await autoUpgradeStatus(probes({ unit }))).why;
    expect(await why('[Service]\nExecStart=/usr/local/bin/other-upgrader --quiet\n')).toBe("The channel timer's service names no install or channel to follow.");
    expect(await why('[Service]\nExecStart=/usr/bin/env bash "/home/x/hatchabot/scripts/follow-channel.sh"\n')).toBe("The channel timer's service names no channel to follow.");
    expect(await why(undefined)).toBe("The channel timer's service could not be read, so the channel it follows is unknown.");
  });
  it('the channel chosen last is the one the timer follows (audit #043)', async () => {
    expect(await autoUpgradeStatus(probes({ pin: 'beta\n' }))).toMatchObject({ ok: false, channel: 'beta' });
    const beta = `ExecStart=/usr/bin/env bash "/home/x/hatchabot/scripts/follow-channel.sh" beta\n`;
    expect(await autoUpgradeStatus(probes({ unit: beta, pin: 'stable\n' }))).toEqual({ ok: true, channel: 'stable' });
    expect((await autoUpgradeStatus(probes({ unit: beta, pin: 'v2.100.0\n' }))).ok).toBe(false);
  });
  it('the channel is the timer\'s install\'s own (data/channel), before the user\'s one file (HB-0235)', async () => {
    const files: Record<string, string> = {
      '/home/x/hatchabot/data/channel': 'stable\n',
      '/home/x/.config/hatchabot/channel': 'beta\n',   // another install of the user's chose beta
    };
    const p = { ...probes(), readFile: async (f: string) => (f.endsWith('.service') ? '[Service]\nExecStart=/usr/bin/env bash "/home/x/hatchabot/scripts/follow-channel.sh" stable\n' : files[f]) };
    expect(await autoUpgradeStatus(p)).toEqual({ ok: true, channel: 'stable' });
    delete files['/home/x/hatchabot/data/channel'];   // an install from before v2.169.0: the user's file, as before
    expect(await autoUpgradeStatus(p)).toMatchObject({ ok: false, channel: 'beta' });
  });
  it('reads the install back from a unit that escapes a %, a $ or a quote in its folder (audit, 2026-10-29)', async () => {
    const files: Record<string, string> = { '/home/x/hb-%q $x "q"/data/channel': 'stable\n', '/home/x/.config/hatchabot/channel': 'beta\n' };
    const unit = '[Service]\nExecStart=/usr/bin/env bash "/home/x/hb-%%q $$x \\"q\\"/scripts/follow-channel.sh" stable\n';
    expect(await autoUpgradeStatus({ ...probes(), installDir: '/home/x/hb-%q $x "q"', readFile: async (f: string) => (f.endsWith('.service') ? unit : files[f]) })).toEqual({ ok: true, channel: 'stable' });
  });
  it('the timer upgrades this install, not another of the same user\'s (HB-0919)', async () => {
    const other = '[Service]\nExecStart=/usr/bin/env bash "/home/x/other-install/scripts/follow-channel.sh" stable\n';
    const r = await autoUpgradeStatus(probes({ unit: other }));
    expect(r.ok).toBe(false);
    expect(r.why).toContain('upgrades another install');
    // The same folder by a link to it is this install.
    const links: Record<string, string> = { '/home/x/hb-link': '/srv/hatchabot', '/home/x/hatchabot': '/srv/hatchabot' };
    const linked = { ...probes({ unit: other.replace('other-install', 'hb-link') }), realpath: async (d: string) => links[d] ?? d };
    expect(await autoUpgradeStatus(linked)).toEqual({ ok: true, channel: 'stable' });
    // As v2.38.0 wrote the unit, unquoted: read the same way.
    expect(await autoUpgradeStatus(probes({ unit: 'ExecStart=/usr/bin/env bash /home/x/hatchabot/scripts/follow-channel.sh stable\n' }))).toEqual({ ok: true, channel: 'stable' });
    expect((await autoUpgradeStatus(probes({ unit: 'ExecStart=/usr/bin/env bash /home/x/other-install/scripts/follow-channel.sh stable\n' }))).ok).toBe(false);
    // A service that names no install cannot show it is this one.
    expect(await autoUpgradeStatus(probes({ unit: 'ExecStart=/usr/local/bin/my-upgrader follow-channel.sh stable\n' }))).toMatchObject({ ok: false });
  });
  it('the install is read from the ExecStart line itself, never from a line after it (HB-0919)', async () => {
    // A service that runs something else, with the line it replaced commented out below it.
    const other = '[Service]\nType=oneshot\nExecStart=/usr/local/bin/other-upgrader --quiet\n# ExecStart=/usr/bin/env bash /home/x/hatchabot/scripts/follow-channel.sh stable\n';
    expect(await autoUpgradeStatus(probes({ unit: other, pin: 'stable\n' }))).toMatchObject({ ok: false, why: expect.stringContaining('does not say which install') });
    // Quoted, the same: a quote left open on the line that runs does not reach the next.
    const open = '[Service]\nExecStart=/usr/local/bin/other-upgrader "--quiet\n# ExecStart=/usr/bin/env bash /home/x/hatchabot/scripts/follow-channel.sh" stable\n';
    expect((await autoUpgradeStatus(probes({ unit: open, pin: 'stable\n' }))).ok).toBe(false);
    // Nor the channel: a word on the line after an ExecStart that ends at the script.
    expect((await autoUpgradeStatus(probes({ unit: 'ExecStart=/usr/bin/env bash /home/x/hatchabot/scripts/follow-channel.sh\nstable\n' }))).ok).toBe(false);
    // One that ends at the script, its channel pinned in the install: still this install.
    expect(await autoUpgradeStatus(probes({ unit: 'ExecStart=/usr/bin/env bash /home/x/hatchabot/scripts/follow-channel.sh\n', pin: 'stable\n' }))).toEqual({ ok: true, channel: 'stable' });
  });
  it('this install\'s folder is the one its code runs from', () => {
    expect(realProbes().installDir).toBe(process.cwd());
  });
});

describe('who has owner rights, and their factors, straight from the database', () => {
  it('accounts mode: host owners, with confirmed factors only', () => {
    const db = new Database(':memory:');
    const store = new Store(db);
    store.insertLocalAccount({ id: 'a1', username: 'robin', pwHash: 'h', pwSalt: 's', hostOwner: true, disabled: false, createdAt: 'now' });
    store.insertLocalAccount({ id: 'a2', username: 'kid', pwHash: 'h', pwSalt: 's', hostOwner: false, disabled: false, createdAt: 'now' });
    store.insertLocalAccount({ id: 'a3', username: 'gone', pwHash: 'h', pwSalt: 's', hostOwner: true, disabled: true, createdAt: 'now' });
    expect(adminAccounts(db, 'accounts')).toEqual([{ id: 'a1', name: 'robin', totp: 0, passkeyRpIds: [] }]);
    store.insertSecondFactor({ id: 'f1', ownerId: 'a1', kind: 'totp', data: 'x', confirmed: false });
    expect(adminAccounts(db, 'accounts')[0]!.totp).toBe(0); // an enrolment nobody finished counts for nothing
    store.confirmSecondFactor('f1');
    store.insertSecondFactor({ id: 'f2', ownerId: 'a1', kind: 'passkey', credentialId: 'c', rpId: 'Box.Example.com', data: '{}' });
    store.insertSecondFactor({ id: 'f3', ownerId: 'a1', kind: 'backup', data: 'hash' });
    expect(adminAccounts(db, 'accounts')).toEqual([{ id: 'a1', name: 'robin', totp: 1, passkeyRpIds: ['box.example.com'] }]);
    expect(adminAccounts(db, 'password')).toEqual([]);
  });
  it('identity mode: the Google account that owns this machine', () => {
    const db = new Database(':memory:');
    const store = new Store(db);
    store.insertHost({ id: 'h', ownerId: 'user-abc', kind: 'local', provider: 'mock', name: 'm', settings: {}, createdAt: 'now' });
    store.recordAccount('user-abc', 'owner@example.com');
    expect(adminAccounts(db, 'identity')).toEqual([{ id: 'user-abc', name: 'owner@example.com', totp: 0, passkeyRpIds: [] }]);
    // The unclaimed placeholder owner is nobody.
    const db2 = new Database(':memory:');
    new Store(db2).insertHost({ id: 'h', ownerId: 'dev-owner', kind: 'local', provider: 'mock', name: 'm', settings: {}, createdAt: 'now' });
    expect(adminAccounts(db2, 'identity')).toEqual([]);
  });
  it('a database from before these tables: nobody, not a crash', () => {
    expect(adminAccounts(new Database(':memory:'), 'accounts')).toEqual([]);
  });
});

describe('hatchabot doctor', () => {
  const base: DoctorFacts = {
    nodeVersion: 'v22.0.0', dockerCli: true, dockerDaemon: { ok: true, version: '27', arch: 'arm64' }, runtimeImage: { openclawVersion: '2026.9.6' },
    envFile: { present: true, secretKey: true, password: false, authMode: 'accounts', publicUrl: 'https://box.example.com' },
    db: { path: '/x.sqlite', present: true }, service: { manager: 'systemd', active: true, enabled: true },
    controlPlane: { url: 'http://localhost:8080', ok: true }, diskFreeGb: 100, backups: { dir: '/b', lastSet: new Date().toISOString().slice(0, 10), ageDays: 0 },
  };
  const pa = (f: SafeguardFacts, on: boolean, funnel?: { toPublicPort: boolean; toPrivatePort: boolean }) =>
    ({ on, url: on ? 'https://box.example.com:8443' : undefined, port: 8092, safeguards: evaluateSafeguards(f), funnel });

  it('off: one line, no failure, whatever the safeguards say', () => {
    const lines = publicAccessLines(pa({ ...good(), invitedOnly: false, autoUpgrade: { ok: false } }, false));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ level: 'ok' });
    expect(lines[0]!.text).toContain('off');
    expect(lines[0]!.text).toContain('Only invited people');
  });
  it('on with everything in place: every safeguard is reported, none fails', () => {
    const lines = doctorReport({ ...base, publicAccess: pa(good(), true, { toPublicPort: true, toPrivatePort: false }) });
    expect(lines.filter((l) => l.level === 'fail')).toEqual([]);
    for (const letter of 'abcdefghij') expect(lines.some((l) => l.text.trimStart().startsWith(`${letter}. `)), letter).toBe(true);
    expect(lines.some((l) => l.text.includes('Public access is ON at https://box.example.com:8443'))).toBe(true);
  });
  it('on with a safeguard off: FAILS, naming each one, with its fix', () => {
    for (const [mut, id] of [
      [{ authMode: 'password' }, 'a'], [{ admins: [] }, 'b'], [{ invitedOnly: false }, 'c'], [{ ownerHeader: true }, 'd'],
      [{ loginFailLimit: 99 }, 'f'], [{ autoUpgrade: { ok: false, why: 'no timer' } }, 'i'],
    ] as Array<[Partial<SafeguardFacts>, string]>) {
      const lines = doctorReport({ ...base, publicAccess: pa({ ...good(), ...mut }, true) });
      const fails = lines.filter((l) => l.level === 'fail');
      expect(fails.length, id).toBeGreaterThanOrEqual(2); // the headline and the safeguard
      expect(fails.some((l) => l.text.includes('answers 503')), id).toBe(true);
      const line = fails.find((l) => l.text.trimStart().startsWith(`${id}. `));
      expect(line, id).toBeTruthy();
      expect(line!.fix, id).toBeTruthy();
    }
  });
  it('Funnel publishing the private port fails even with public access off; an unknown provider fails', () => {
    const facts = pa(good(), false, { toPublicPort: false, toPrivatePort: true });
    expect(publicAccessLines(facts)[0]).toMatchObject({ level: 'fail', fix: expect.stringContaining('hatchabot reach off') });
    expect(publicAccessLines({ ...facts, offHeld: 'unreadable' }).find(l => l.text.includes('record in the database'))?.fix).toContain('Verify the node name, session and upstream address');
    const lines = publicAccessLines({ ...pa(good(), true), unknownProvider: 'ngrok' });
    expect(lines.some((l) => l.level === 'fail' && l.text.includes('ngrok'))).toBe(true);
  });
  it('left-overs are warned about: Funnel on with the switch off, the switch on with no Funnel', () => {
    expect(publicAccessLines(pa(good(), false, { toPublicPort: true, toPrivatePort: false })).some((l) => l.level === 'warn')).toBe(true);
    expect(publicAccessLines(pa(good(), true, { toPublicPort: false, toPrivatePort: false })).some((l) => l.level === 'warn' && l.fix?.startsWith('hatchabot reach on'))).toBe(true);
  });
  it('the switch on with no Funnel: the fix also names an Off nothing could keep, which the service holds and the doctor cannot see (HB-1722)', () => {
    const line = publicAccessLines(pa(good(), true, { toPublicPort: false, toPrivatePort: false })).find((l) => l.text.includes('not pointed at the public listener'));
    expect(line?.fix).toBe('hatchabot reach on; or, if Off answered "Nothing could keep this decision", free space and run hatchabot reach off');
  });
});

describe('Funnel started by hand without --bg is seen', () => {
  const foreground = JSON.stringify({
    Foreground: { 'sess-1': {
      TCP: { 443: { HTTPS: true } },
      Web: { 'box.example.com:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:8080' } } } },
      AllowFunnel: { 'box.example.com:443': true },
    } },
  });
  it('`tailscale funnel 8080` (a foreground session) pointed at the private port fails safeguard d', () => {
    const st = parseFunnelStatus(foreground);
    expect(st.readable).toBe(true);
    expect(st.entries.some((e) => targetsPort(e, 8080))).toBe(true);
    const checks = evaluateSafeguards({
      authMode: 'accounts', managed: false, admins: [{ id: 'a', name: 'owner', totp: 1, passkeyRpIds: [] }], invitedOnly: true, ownerHeader: false,
      ports: { main: 8080, public: 8092, ops: 8091, embed: 8093 }, autoUpgrade: { ok: true }, publicOn: true, loginFailLimit: 10,
      funnelOnPrivatePort: st.entries.some((e) => targetsPort(e, 8080)),
    });
    expect(failingSafeguards(checks).map((c) => c.id)).toEqual(['separate-listener']);
  });
  it('a background entry and a foreground one are both read; junk is unreadable, not empty', () => {
    const both = parseFunnelStatus(JSON.stringify({
      AllowFunnel: { 'box.example.com:8443': true }, Web: { 'box.example.com:8443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:8092' } } } },
      Foreground: { s: { AllowFunnel: { 'box.example.com:10000': true }, TCP: { 10000: { TCPForward: '127.0.0.1:8080' } } }, t: null },
    }));
    expect(both.entries.map((e) => e.port).sort((a, b) => a - b)).toEqual([8443, 10000]);
    expect(both.entries.some((e) => targetsPort(e, 8080))).toBe(true);
    expect(parseFunnelStatus('[1]').readable).toBe(false);
  });
});

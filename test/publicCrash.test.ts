import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SHIM_DNS, tailscaleShim } from './helpers/tailscaleShim.js';
import { changing, closeAfterEach, ctx, envNow, turnOn, world, type World } from './helpers/publicWorld.js';
import type { AccountStore } from '../src/store/accountStore.js';
import { publicAccessFacts, publicAccessLines } from '../src/doctor.js';
import { publicIntentPath, readPublicIntent, writePublicIntent } from '../src/ops/publicIntent.js';
import { funnelOff, parseFunnelStatus } from '../src/ops/tailnet.js';

/**
 * A crash between turning Funnel on and writing the setting must not leave a
 * Funnel entry on a closed port: "on" writes a note first, and the next start
 * (and `hatchabot reach status`, and the doctor) takes back whatever a switch
 * that died left behind (docs/public-access.md, "A crash while switching").
 */
closeAfterEach();

// ---- B4. a crash while switching -----------------------------------------------

describe('a crash while public access is being turned on is taken back at the next start', () => {
  const funnelEntry = (port: number) => ({
    TCP: { 8443: { HTTPS: true } }, Web: { [`${SHIM_DNS}:8443`]: { Handlers: { '/': { Proxy: `http://127.0.0.1:${port}` } } } }, AllowFunnel: { [`${SHIM_DNS}:8443`]: true },
  });

  it('"on" writes its note before it changes anything, and removes it when it has finished', async () => {
    const w = await world();
    const marker = publicIntentPath(w.envFile);
    // A tailscale that says, each time Funnel is turned on, whether the note was already there.
    const saw = join(w.dir, 'saw-the-note');
    // A shell wrapper round the shim itself, so the read-only calls are still answered by the shell (HB-0855).
    const wrapper = join(w.shim.dir, 'tailscale-wrapper');
    writeFileSync(wrapper, `#!/bin/sh
bg=; for a in "$@"; do [ "$a" = --bg ] && bg=1; done
if [ "$1" = funnel ] && [ -n "$bg" ]; then if [ -e '${marker}' ]; then printf true; else printf false; fi > '${saw}'; fi
exec '${w.shim.bin}' "$@"
`);
    chmodSync(wrapper, 0o755);
    process.env.HATCHABOT_TAILSCALE_BIN = wrapper;
    expect(existsSync(marker)).toBe(false);
    const r = await turnOn(w);
    expect(r.statusCode, r.body).toBe(200);
    expect(readFileSync(saw, 'utf8')).toBe('true');
    expect(existsSync(marker)).toBe(false);
    // A refusal before anything is changed leaves no note either.
    await w.call('POST', '/v1/public-access/off', {});
    w.shim.failFunnel('Funnel is not enabled on your tailnet.');
    expect((await w.call('POST', '/v1/public-access/on', { confirm: true })).statusCode).toBe(409);
    expect(existsSync(marker)).toBe(false);
    expect(w.shim.config().AllowFunnel ?? {}).toEqual({});
  }, 60_000);

  it('a step that throws is undone like a step that fails', async () => {
    const w = await world();
    const accounts = w.h.store.accounts;
    // The facade exposes the same method, but patching it misses the switch's write.
    expectTypeOf(accounts).toEqualTypeOf<AccountStore>();
    const real = accounts.recordSecurity.bind(accounts);
    const record = vi.spyOn(accounts, 'recordSecurity').mockImplementation((kind, ...rest) => {
      if (kind === 'public.on') throw new Error('the disk is full');
      real(kind, ...rest);
    });
    const r = await turnOn(w);
    expect(r.statusCode).toBe(500);
    expect(w.shim.config().AllowFunnel ?? {}).toEqual({});
    expect(envNow(w.envFile).get('HATCHABOT_PUBLIC_ACCESS')).toBeUndefined();
    expect(w.h.sessions.publicAccess.status()).toMatchObject({ on: false, listening: false });
    expect(existsSync(publicIntentPath(w.envFile))).toBe(false);
    // …and it can be turned on afterwards.
    record.mockRestore();
    expect((await turnOn(w)).statusCode).toBe(200);
  }, 60_000);

  /**
   * A tailscale that holds one kind of Funnel change (turning it on, `--bg`, or
   * off) until the test lets it go: a shell wrapper round the shim. The wait is
   * bounded (20 s), so a wrapper whose test failed before letting it go stops
   * by itself. Each test lets it go in a `finally`, before the folder goes.
   */
  const holding = (w: World, what: 'on' | 'off') => {
    const waiting = join(w.dir, 'funnel-waiting'), go = join(w.dir, 'funnel-go');
    const wrapper = join(w.shim.dir, 'tailscale-wrapper');
    writeFileSync(wrapper, `#!/bin/sh
hold=; for a in "$@"; do [ "$a" = ${what === 'on' ? '--bg' : 'off'} ] && hold=1; done
if [ "$1" = funnel ] && [ -n "$hold" ]; then : > '${waiting}'; n=0; while [ ! -e '${go}' ] && [ "$n" -lt 400 ]; do sleep 0.05; n=$((n + 1)); done; fi
exec '${w.shim.bin}' "$@"
`);
    chmodSync(wrapper, 0o755);
    process.env.HATCHABOT_TAILSCALE_BIN = wrapper;
    return { held: () => existsSync(waiting), release: () => writeFileSync(go, '') };
  };
  const busy = { error: 'Public access is being switched right now.' };

  it('while "on" is under way, a second switch either way is refused, and a look takes nothing back (HB-1622)', async () => {
    const w = await world();
    const marker = publicIntentPath(w.envFile);
    const funnel = holding(w, 'on');
    const on = turnOn(w);
    try {
      await vi.waitFor(() => expect(funnel.held()).toBe(true), { timeout: 20_000 });
      expect(existsSync(marker)).toBe(true);
      const again = await w.call('POST', '/v1/public-access/on', { confirm: true });
      expect([again.statusCode, again.json()]).toEqual([409, busy]);
      const off = await w.call('POST', '/v1/public-access/off', {});
      expect([off.statusCode, off.json()]).toEqual([409, busy]);
      // A look meanwhile: the note is this switch's own, not one a crash left, and stays.
      expect((await w.call('GET', '/v1/public-access')).statusCode).toBe(200);
      expect(existsSync(marker)).toBe(true);
    } finally {
      funnel.release();
      await on.catch(() => undefined);
    }
    expect((await on).statusCode).toBe(200);
    expect(existsSync(marker)).toBe(false);
    // Over: the next switch goes ahead.
    expect((await w.call('POST', '/v1/public-access/off', {})).statusCode).toBe(200);
  }, 60_000);

  it('after an "off" the next switch goes ahead, and a look still takes back a switch that died (HB-1622)', async () => {
    const w = await world();
    expect((await turnOn(w)).statusCode).toBe(200);
    expect((await w.call('POST', '/v1/public-access/off', {})).statusCode).toBe(200);
    expect((await turnOn(w)).statusCode).toBe(200);
    expect((await w.call('POST', '/v1/public-access/off', {})).statusCode).toBe(200);
    writePublicIntent({ port: w.h.port, funnelPort: 8443 }, w.envFile);
    expect((await w.call('GET', '/v1/public-access')).json().recovered).toEqual({ rolledBack: true });
    expect(existsSync(publicIntentPath(w.envFile))).toBe(false);
  }, 60_000);

  it('while a look is taking back a switch that died, a switch either way is refused, so the recovery never undoes it (HB-1622)', async () => {
    const w = await world();
    // A switch that died with Funnel on: the recovery's own "funnel off" is what is held.
    writePublicIntent({ port: w.h.port, funnelPort: 8443 }, w.envFile);
    w.shim.setConfig(funnelEntry(w.h.port));
    const funnel = holding(w, 'off');
    const look = w.call('GET', '/v1/public-access');
    try {
      await vi.waitFor(() => expect(funnel.held()).toBe(true), { timeout: 20_000 });
      const on = await w.call('POST', '/v1/public-access/on', { confirm: true });
      expect([on.statusCode, on.json()]).toEqual([409, busy]);
      const off = await w.call('POST', '/v1/public-access/off', {});
      expect([off.statusCode, off.json()]).toEqual([409, busy]);
    } finally {
      funnel.release();
      await look.catch(() => undefined);
    }
    expect((await look).json().recovered).toEqual({ rolledBack: true });
    expect(w.shim.config().AllowFunnel ?? {}).toEqual({});
    expect(existsSync(publicIntentPath(w.envFile))).toBe(false);
    // Over: the next switch goes ahead.
    expect((await turnOn(w)).statusCode).toBe(200);
  }, 60_000);

  /**
   * Each point "on" can die at, as the files it leaves: the note is always
   * there (it is written first and removed last); Funnel's entry and the two
   * lines of .env are there or not. A new process then starts on those files.
   */
  const crashPoints: Array<[string, { funnel: boolean; access: boolean; url: boolean }]> = [
    ['after the note, before the listener or Funnel', { funnel: false, access: false, url: false }],
    ['after Funnel was turned on, before the setting was written', { funnel: true, access: false, url: false }],
    ['after the setting, before the address', { funnel: true, access: true, url: false }],
    ['after the address, before the last check', { funnel: true, access: true, url: true }],
  ];
  for (const [name, left] of crashPoints) {
    it(`died ${name}: the next start turns everything back off`, async () => {
      // The process that died (it is only its files that matter).
      const shim = tailscaleShim();
      const dir = mkdtempSync(join(tmpdir(), 'hb-crash-'));
      ctx.cleanups.push(() => { shim.cleanup(); rmSync(dir, { recursive: true, force: true }); });
      const envFile = join(dir, '.env');
      writeFileSync(envFile, `HATCHABOT_AUTH=accounts\nHATCHABOT_SECRET_KEY=x\n${left.access ? 'HATCHABOT_PUBLIC_ACCESS=funnel\n' : ''}${left.url ? `HATCHABOT_PUBLIC_ACCESS_URL=https://${SHIM_DNS}:8443\n` : ''}`);
      // The process that starts next reads the .env it finds (as the service does).
      const env: Record<string, string> = {};
      if (left.access) env.HATCHABOT_PUBLIC_ACCESS = 'funnel';
      if (left.url) env.HATCHABOT_PUBLIC_ACCESS_URL = `https://${SHIM_DNS}:8443`;
      const w = await world(env, { reuse: { shim, dir } });
      // (world() chose its own port; the note and Funnel's entry name the port the dead process used.)
      const deadPort = w.h.port;
      writePublicIntent({ port: deadPort, funnelPort: 8443 }, envFile);
      if (left.funnel) shim.setConfig(funnelEntry(deadPort));
      expect(w.h.sessions.publicAccess.config().on).toBe(left.access);

      // Exercise rollback at each crash point. start.test.ts drives the actual startup
      // sequence with Funnel rollback held and observes the public listener.
      const rec = await w.h.routes!.recoverPublicAccess('startup')!;
      expect(rec).toEqual({ rolledBack: true });
      expect(shim.config().AllowFunnel ?? {}).toEqual({});
      expect(changing(shim)).toEqual(left.funnel ? ['funnel --https=8443 off'] : []);
      expect(envNow(envFile).get('HATCHABOT_PUBLIC_ACCESS')).toBeUndefined();
      expect(envNow(envFile).get('HATCHABOT_PUBLIC_ACCESS_URL')).toBeUndefined();
      expect(w.h.sessions.publicAccess.config().on).toBe(false);
      expect(w.h.sessions.publicAccess.status()).toMatchObject({ on: false, serving: false, listening: false });
      expect(existsSync(publicIntentPath(envFile))).toBe(false);
      expect(w.h.store.listSecurityLog().find((e) => e.kind === 'public.recovered')).toMatchObject({ detail: { when: 'startup', funnelRemoved: true } });
      // A second start finds nothing to do, and it can be turned on properly (on another port if something took this one).
      expect(await w.h.routes!.recoverPublicAccess('startup')).toEqual({});
      expect((await turnOn(w)).statusCode).toBe(200);
    }, 60_000);
  }

  it('if Tailscale will not let go of its entry, the note stays and the next start tries again', async () => {
    const w = await world();
    writePublicIntent({ port: w.h.port, funnelPort: 8443 }, w.envFile);
    w.shim.setConfig(funnelEntry(w.h.port));
    w.shim.failOff(true);
    const rec = await w.h.routes!.recoverPublicAccess('startup')!;
    expect(rec.rolledBack).toBeUndefined();
    expect(rec.funnelError).toBeTruthy();
    expect(rec.command).toBe('tailscale funnel --https=8443 off');
    expect(existsSync(publicIntentPath(w.envFile))).toBe(true);
    expect(w.h.sessions.publicAccess.status()).toMatchObject({ on: false, listening: false });
    w.shim.failOff(false);
    expect(await w.h.routes!.recoverPublicAccess('startup')).toEqual({ rolledBack: true });
    expect(w.shim.config().AllowFunnel ?? {}).toEqual({});
    expect(existsSync(publicIntentPath(w.envFile))).toBe(false);
  }, 60_000);

  it('a Funnel entry pointing at the public port while public access is off is removed: at start, and when the owner looks', async () => {
    const w = await world();
    // An "off" that Tailscale refused, or an entry made by hand. And one of the owner's own, for something else: left alone.
    const mine = { TCP: { 10000: { HTTPS: true } }, Web: { [`${SHIM_DNS}:10000`]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:3000' } } } }, AllowFunnel: { [`${SHIM_DNS}:10000`]: true } };
    const both = (port: number) => { const e = funnelEntry(port); return { TCP: { ...e.TCP, ...mine.TCP }, Web: { ...e.Web, ...mine.Web }, AllowFunnel: { ...e.AllowFunnel, ...mine.AllowFunnel } }; };
    w.shim.setConfig(both(w.h.port));
    expect(await w.h.routes!.recoverPublicAccess('startup')).toEqual({ leftoverRemoved: true });
    expect(Object.keys(w.shim.config().AllowFunnel ?? {})).toEqual([`${SHIM_DNS}:10000`]);
    expect(w.h.store.listSecurityLog().find((e) => e.kind === 'public.funnel_leftover')).toMatchObject({ detail: { when: 'startup', removed: true } });
    // …and `hatchabot reach status` (GET /v1/public-access) does the same, and says so.
    w.shim.setConfig(both(w.h.port));
    const st = (await w.call('GET', '/v1/public-access')).json();
    expect(st.recovered).toEqual({ leftoverRemoved: true });
    expect(Object.keys(w.shim.config().AllowFunnel ?? {})).toEqual([`${SHIM_DNS}:10000`]);
    // Nothing to find: nothing said, nothing run.
    const before = changing(w.shim).length;
    expect((await w.call('GET', '/v1/public-access')).json().recovered).toBeUndefined();
    expect(changing(w.shim).length).toBe(before);
    // With public access ON the entry is the public address itself: never touched by this.
    expect((await turnOn(w)).statusCode).toBe(200);
    expect(await w.h.routes!.recoverPublicAccess('status')).toEqual({});
    expect(Object.keys(w.shim.config().AllowFunnel ?? {}).sort()).toEqual([`${SHIM_DNS}:10000`, `${SHIM_DNS}:8443`]);
    expect((await w.h.pub('/v1/config')).status).toBe(200);
  }, 60_000);

  /** A forward to the public listener left on 10000, and the owner's own service on 8443, Hatchabot's HTTPS port. */
  const otherAt8443 = { [`${SHIM_DNS}:8443`]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:3000' } } } };
  const leftoverBesideOther = (port: number) => ({
    TCP: { 8443: { HTTPS: true }, 10000: { HTTPS: true } },
    Web: { ...otherAt8443, [`${SHIM_DNS}:10000`]: { Handlers: { '/': { Proxy: `http://127.0.0.1:${port}` } } } },
    AllowFunnel: { [`${SHIM_DNS}:8443`]: true, [`${SHIM_DNS}:10000`]: true },
  });

  it('the leftover check removes only what lands on the public listener: another service at Hatchabot\'s HTTPS port stays (HB-1723)', async () => {
    const w = await world();
    expect(w.h.sessions.publicAccess.config().funnelPort).toBe(8443);
    w.shim.setConfig(leftoverBesideOther(w.h.port));
    expect(await w.h.routes!.recoverPublicAccess('startup')).toEqual({ leftoverRemoved: true });
    expect(changing(w.shim)).toEqual(['funnel --https=10000 off']);
    expect(w.shim.config().Web).toEqual(otherAt8443);
    expect(w.shim.config().AllowFunnel).toEqual({ [`${SHIM_DNS}:8443`]: true });
    // A look at Settings (hatchabot reach status) does the same.
    w.shim.setConfig(leftoverBesideOther(w.h.port));
    expect((await w.call('GET', '/v1/public-access')).json().recovered).toEqual({ leftoverRemoved: true });
    expect(changing(w.shim)).toEqual(['funnel --https=10000 off', 'funnel --https=10000 off']);
    expect(w.shim.config().Web).toEqual(otherAt8443);
  }, 60_000);

  it('the doctor removes only what lands on the public listener: another service at Hatchabot\'s HTTPS port stays (HB-1723)', async () => {
    const shim = tailscaleShim();
    const dir = mkdtempSync(join(tmpdir(), 'hb-doctor-'));
    ctx.cleanups.push(() => { shim.cleanup(); rmSync(dir, { recursive: true, force: true }); delete process.env.HATCHABOT_TAILSCALE_BIN; });
    const envPath = join(dir, '.env');
    writeFileSync(envPath, 'HATCHABOT_AUTH=accounts\n');
    process.env.HATCHABOT_TAILSCALE_BIN = shim.bin;
    // Public access off; its listener's port is 8092 and its HTTPS port 8443, as nothing says otherwise.
    shim.setConfig(leftoverBesideOther(8092));
    const facts = await publicAccessFacts({ HATCHABOT_AUTH: 'accounts' }, join(dir, 'absent.sqlite'), 8080,
      { autoUpgrade: async () => ({ ok: true }), funnel: async () => parseFunnelStatus(JSON.stringify(shim.config())), funnelOff, envPath });
    expect(facts.leftover).toEqual({ removed: true });
    expect(changing(shim)).toEqual(['funnel --https=10000 off']);
    expect(shim.config().Web).toEqual(otherAt8443);
    expect(shim.config().AllowFunnel).toEqual({ [`${SHIM_DNS}:8443`]: true });
    expect(publicAccessLines(facts).some((l) => l.level === 'warn' && l.text.includes('has been removed'))).toBe(true);
  }, 60_000);

  it('the doctor removes a leftover entry too, but never during a switch that is under way; an unfinished switch is a failure it names', async () => {
    const shim = tailscaleShim();
    const dir = mkdtempSync(join(tmpdir(), 'hb-doctor-'));
    ctx.cleanups.push(() => { shim.cleanup(); rmSync(dir, { recursive: true, force: true }); delete process.env.HATCHABOT_TAILSCALE_BIN; });
    const envPath = join(dir, '.env');
    writeFileSync(envPath, 'HATCHABOT_AUTH=accounts\n');
    process.env.HATCHABOT_TAILSCALE_BIN = shim.bin;
    const entry = () => shim.setConfig(funnelEntry(8092));
    const facts = (env: Record<string, string> = {}) => publicAccessFacts({ HATCHABOT_AUTH: 'accounts', ...env }, '/nonexistent.sqlite', 8080,
      { autoUpgrade: async () => ({ ok: true }), funnel: async () => parseFunnelStatus(JSON.stringify(shim.config())), funnelOff, envPath });
    // Off, an entry on the public port, no switch under way: removed, and said.
    entry();
    const a = await facts();
    expect(a.leftover).toEqual({ removed: true });
    expect(shim.config().AllowFunnel ?? {}).toEqual({});
    expect(publicAccessLines(a).some((l) => l.level === 'warn' && l.text.includes('has been removed'))).toBe(true);
    // A switch began seconds ago (the app may be in the middle of it): hands off.
    entry();
    writePublicIntent({ port: 8092, funnelPort: 8443 }, envPath);
    const b = await facts();
    expect(b.leftover).toBeUndefined();
    expect(b.pending).toMatchObject({ stale: false });
    expect(Object.keys(shim.config().AllowFunnel ?? {})).toHaveLength(1);
    expect(publicAccessLines(b).some((l) => l.level === 'warn' && l.text.includes('public switch began recently'))).toBe(true);
    // The same note ten minutes old is a switch that died: a failure, with what to do; and the entry goes.
    writeFileSync(publicIntentPath(envPath), JSON.stringify({ at: new Date(Date.now() - 10 * 60_000).toISOString(), port: 8092, funnelPort: 8443, pid: 1 }));
    const c = await facts();
    expect(c.pending).toMatchObject({ stale: true });
    expect(c.leftover).toEqual({ removed: true });
    expect(publicAccessLines(c).find((l) => l.level === 'fail')!.text).toContain('never finished');
    expect(publicAccessLines(c).find((l) => l.level === 'fail')!.fix).toContain('hatchabot reach off');
    // A note with malformed JSON still counts as one (and as stale).
    writeFileSync(publicIntentPath(envPath), 'not json');
    expect(() => readPublicIntent(envPath)).toThrow(expect.objectContaining({ code: 'EINVAL' }));
    expect((await facts()).pending).toEqual({ readErrorCode: 'EINVAL' });
    // With public access ON, the entry is the public address: the doctor leaves it.
    rmSync(publicIntentPath(envPath));
    entry();
    const d = await facts({ HATCHABOT_PUBLIC_ACCESS: 'funnel' });
    expect(d.leftover).toBeUndefined();
    expect(Object.keys(shim.config().AllowFunnel ?? {})).toHaveLength(1);
    // Tailscale refuses: the doctor says so, with the command.
    shim.failOff(true);
    const e = await facts();
    expect(e.leftover).toMatchObject({ removed: false, command: 'tailscale funnel --https=8443 off' });
    expect(publicAccessLines(e).find((l) => l.text.includes('still points'))).toMatchObject({ level: 'warn', fix: 'tailscale funnel --https=8443 off' });
  }, 60_000);

  it('the doctor reports a pending switch read error and leaves the Funnel entry alone', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-doctor-'));
    ctx.cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const envPath = join(dir, 'settings');
    // Reading a directory as a marker fails even when the process runs as root.
    mkdirSync(publicIntentPath(envPath));
    const remove = vi.fn(async () => ({ ok: true }));
    const facts = await publicAccessFacts({}, join(dir, 'absent.sqlite'), 8080, {
      envPath, funnel: async () => parseFunnelStatus(JSON.stringify(funnelEntry(8092))),
      funnelOff: remove, autoUpgrade: async () => ({ ok: true }),
    });
    expect(remove).not.toHaveBeenCalled();
    expect(publicAccessLines(facts)).toContainEqual({
      level: 'fail', text: expect.stringContaining('EINVAL'), fix: expect.stringContaining('pending-switch file'),
    });
  });
});


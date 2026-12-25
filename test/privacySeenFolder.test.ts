import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

/**
 * The privacy check's record of machine names seen before, where
 * ~/.config/hatchabot (or ~/.config above it) is a folder this account cannot
 * make its own: another account's, a link to a shared folder, writable by
 * others with its chmod refused. The record is not saved there, and each run
 * said only "not saved" with the folder writable by others, never what to
 * change (HB-0528). Here a chmod is refused as it is for a folder of
 * another's (EPERM), and a folder's owner is reported as another uid, which no
 * test can make for real without root; everything else is the real file
 * system, in this test's own folder. Invented names; a shim for tailscale.
 */
const refused = vi.hoisted(() => new Set<string>());
const foreign = vi.hoisted(() => new Set<string>());
vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  const chmod = (path: Parameters<typeof real.chmodSync>[0], mode: Parameters<typeof real.chmodSync>[1]) => {
    if (refused.has(String(path))) throw Object.assign(new Error(`EPERM: operation not permitted, chmod '${String(path)}'`), { code: 'EPERM' });
    return real.chmodSync(path, mode);
  };
  /** A folder of another account's: its uid is not this process's. */
  const owned = <T extends { uid: number }>(path: unknown, st: T): T => {
    if (foreign.has(String(path))) st.uid += 1;
    return st;
  };
  const stat = ((path: string, o?: object) => owned(path, real.statSync(path, o) as import('node:fs').Stats)) as typeof real.statSync;
  const lstat = ((path: string, o?: object) => owned(path, real.lstatSync(path, o) as import('node:fs').Stats)) as typeof real.lstatSync;
  const mocked = { chmodSync: chmod, statSync: stat, lstatSync: lstat };
  return { ...real, ...mocked, default: { ...real, ...mocked } };
});

const dirs: string[] = [];
afterEach(() => {
  refused.clear(); foreign.clear(); vi.unstubAllEnvs();
  for (const d of dirs.splice(0)) { try { chmodSync(join(d, 'home', '.config'), 0o755); } catch { /* none */ } rmSync(d, { recursive: true, force: true }); }
});

function world() {
  const root = mkdtempSync(join(tmpdir(), 'hb-privacy-seen-')); dirs.push(root);
  // Never saved inside a Git working tree (HB-2028): git's own ceiling keeps a checkout the temp folder may be in from counting.
  vi.stubEnv('GIT_CEILING_DIRECTORIES', dirname(root));
  const home = join(root, 'home');
  const record = join(home, '.config', 'hatchabot', 'privacy-machines.json');
  const folder = dirname(record);
  const tailscale = (peers: string[]) => {
    const f = join(root, 'tailscale');
    const status = {
      MagicDNSSuffix: 'tail0example.ts.net',
      Self: { HostName: 'walnut-pantry', DNSName: 'walnut-pantry.tail0example.ts.net.', TailscaleIPs: ['100.64.0.1'] },
      Peer: Object.fromEntries(peers.map((p, i) => [`node${i}`, { HostName: p, DNSName: `${p}.tail0example.ts.net.`, TailscaleIPs: [`100.64.0.${i + 2}`] }])),
    };
    writeFileSync(f, `#!/bin/sh\ncat <<'EOF'\n${JSON.stringify(status)}\nEOF\n`, { mode: 0o755 });
    return f;
  };
  const values = async (peers: string[]) => {
    // @ts-expect-error — a plain .mjs script
    const { tailnetValues } = await import('../scripts/privacy-check.mjs');
    const got = new Map<string, string>(); const notes: string[] = []; const gaps: string[] = [];
    tailnetValues((v: string, cat: string) => { if (v) got.set(v, cat); }, notes, tailscale(peers), record, { gaps, remember: true });
    return { got, notes, gaps };
  };
  /** The command a note or gap gives, run as given with this HOME. */
  const repair = (said: string) => {
    const fix = /to fix it, run: (.*?)(; this run checked them all\))?$/.exec(said)?.[1];
    expect(fix, said).toBeTruthy();
    const r = spawnSync('bash', ['-c', fix!], { cwd: root, encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: home } });
    expect(r.status, r.stderr).toBe(0);
  };
  return { root, home, record, folder, values, repair };
}

const notSaved = (why: string) => `machine names seen before (~/.config/hatchabot/privacy-machines.json not saved: ${why}; this run checked them all)`;

describe('the record of machine names seen before, where its folder cannot be made the owner\'s alone (HB-0528)', () => {
  it('a folder writable by others whose chmod is refused: named, with a command that gives the record a folder of its own', async () => {
    const w = world();
    mkdirSync(w.folder, { recursive: true }); chmodSync(w.folder, 0o777); refused.add(w.folder);
    writeFileSync(join(w.folder, 'channel'), 'beta\n'); // the CLI's: kept by the repair
    const r = await w.values(['copper-kettle']);
    expect(r.notes).toEqual([expect.stringContaining('no record yet'), notSaved(
      '~/.config/hatchabot can be written by others (mode 0777), and chmod 700 was refused (EPERM); to fix it, run: '
      + 'mv ~/.config/hatchabot ~/.config/hatchabot.old && mkdir -m 700 ~/.config/hatchabot && cp -pR ~/.config/hatchabot.old/. ~/.config/hatchabot/ && chmod 700 ~/.config/hatchabot')]);
    expect(r.notes.join(' ')).not.toContain(w.root);
    expect(existsSync(w.record)).toBe(false);
    // Run as given (the chmod is still refused): the next run saves the record.
    w.repair(r.notes[1]!);
    expect(readFileSync(join(w.folder, 'channel'), 'utf8')).toBe('beta\n');
    expect(statSync(w.folder).mode & 0o777).toBe(0o700);
    const next = await w.values(['copper-kettle']);
    expect(next.notes).toEqual([expect.stringContaining('no record yet')]);
    expect(JSON.parse(readFileSync(w.record, 'utf8')).machine).toContain('copper-kettle');
    // The peer has left: still checked, from the record, and nothing is said.
    const later = await w.values([]);
    expect(later.notes).toEqual([]);
    expect(later.got.get('copper-kettle')).toBe('machine');
  });

  it('a link to a shared folder: named as a link, never by its path, and the repair leaves the shared folder as it was', async () => {
    const w = world();
    // Its path can carry a family's folder names: none of them is said (release review, HB-0528).
    const shared = join(w.home, 'Dropbox', 'made-up-family', 'cfg');
    mkdirSync(shared, { recursive: true }); chmodSync(shared, 0o777);
    writeFileSync(join(shared, 'env'), 'HATCHABOT_URL=http://127.0.0.1:8080\n');
    mkdirSync(join(w.home, '.config'));
    symlinkSync(shared, w.folder);
    refused.add(w.folder); // the chmod goes through the link to a folder this account may not change
    const r = await w.values(['copper-kettle']);
    for (const part of ['Dropbox', 'made-up-family', 'cfg', w.root]) expect(r.notes.join(' ')).not.toContain(part);
    expect(r.notes[1]).toBe(notSaved(
      '~/.config/hatchabot is a link to a folder elsewhere in the home folder, which others may write to (mode 0777); to fix it, run: '
      + 'mv ~/.config/hatchabot ~/.config/hatchabot.old && mkdir -m 700 ~/.config/hatchabot && cp -pR ~/.config/hatchabot.old/. ~/.config/hatchabot/ && chmod 700 ~/.config/hatchabot'));
    w.repair(r.notes[1]!);
    const next = await w.values(['copper-kettle']);
    expect(next.notes).toEqual([expect.stringContaining('no record yet')]);
    expect(JSON.parse(readFileSync(w.record, 'utf8')).machine).toContain('copper-kettle');
    // The peer has left: still checked, from the record, and nothing is said.
    const later = await w.values([]);
    expect(later.notes).toEqual([]);
    expect(later.got.get('copper-kettle')).toBe('machine');
    expect(readFileSync(join(w.folder, 'env'), 'utf8')).toContain('HATCHABOT_URL');
    // The shared folder: as it was, and no record in it.
    expect(readdirSync(shared)).toEqual(['env']);
    expect(statSync(shared).mode & 0o777).toBe(0o777);
  });

  it('a folder of another account\'s: named with its uid, and the command that makes it this account\'s (sudo: not run here)', async () => {
    const w = world();
    mkdirSync(w.folder, { recursive: true }); chmodSync(w.folder, 0o777);
    refused.add(w.folder); foreign.add(w.folder);
    const r = await w.values(['copper-kettle']);
    const uid = process.getuid!() + 1;
    expect(r.notes[1]).toBe(notSaved(
      `~/.config/hatchabot is another account's (uid ${uid}, mode 0777); to fix it, run: sudo chown -R "$(id -un)" ~/.config/hatchabot && chmod 700 ~/.config/hatchabot`));
  });

  it('a ~/.config of another account\'s, though this account may search and write it: not saved, with the command that makes it this account\'s (HB-2028)', async () => {
    // Its owner could put a folder of their own in place of ~/.config/hatchabot between the check and the write.
    const w = world();
    mkdirSync(dirname(w.folder), { recursive: true }); foreign.add(dirname(w.folder));
    const r = await w.values(['copper-kettle']);
    const uid = process.getuid!() + 1;
    const mode = (statSync(dirname(w.folder)).mode & 0o777).toString(8).padStart(4, '0');
    expect(r.notes).toEqual([expect.stringContaining('no record yet'), notSaved(`~/.config is another account's (uid ${uid}, mode ${mode}); to fix it, run: sudo chown "$(id -un)" ~/.config`)]);
    expect(existsSync(w.folder)).toBe(false);
    expect(r.got.get('copper-kettle')).toBe('machine');
  });

  // Root searches any folder: there is nothing to refuse it.
  it.skipIf(process.getuid?.() === 0)('a ~/.config of another account\'s this account cannot search: the gap names it, and the command that makes it this account\'s (sudo: not run here)', async () => {
    const w = world();
    mkdirSync(w.folder, { recursive: true });
    writeFileSync(w.record, JSON.stringify({ machine: ['copper-kettle'], tailnet: [] }), { mode: 0o600 });
    const config = dirname(w.folder);
    chmodSync(config, 0o700); chmodSync(config, 0o000); foreign.add(config);
    const r = await w.values([]);
    const uid = process.getuid!() + 1;
    expect(r.gaps).toEqual([`the record of machine names seen before, ~/.config/hatchabot/privacy-machines.json, could not be read (EACCES): ~/.config cannot be searched by this account (another account's, uid ${uid}, mode 0000); to fix it, run: sudo chown "$(id -un)" ~/.config && chmod u+rwx ~/.config`]);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

/**
 * The privacy check's record of machine names seen before, with two runs at
 * once (the pre-push hook and the daily sync) held at the points where one
 * can overtake the other (HB-2028): a step of the file system is hooked here,
 * and runs what the other run did there first. Everything else is the real
 * file system, in this test's own folder. Invented names; a shim for
 * tailscale.
 */
const hook = vi.hoisted(() => ({
  /** Run once, just before this run makes the record's lock. */
  beforeLock: undefined as undefined | (() => void),
  /** Run once, just before a rename (from, to); a rename to a name in `renameFails` fails. */
  beforeRename: undefined as undefined | ((from: string, to: string) => void),
  renameFails: new Set<string>(),
  /** Run once, just after this run opens the CI key, or the temp file it is written in, to write it. */
  duringKeyWrite: undefined as undefined | (() => void),
  /** fchmod of a descriptor of `modeFile`: 'stays' does nothing (a file system that keeps no modes), 'fails' throws EPERM. */
  fchmod: undefined as undefined | 'stays' | 'fails',
  modeFile: '',
  modeFds: new Set<number>(),
  /** chmod of these paths throws EPERM. */
  chmodFails: new Set<string>(),
  /** fsync throws ENOSPC. */
  fsyncFails: false,
  /** A file whose fstat says another account owns it. */
  foreignFile: '',
  foreignFds: new Set<number>(),
}));
vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  const openSync = ((path: string, flags?: string | number, mode?: number) => {
    if (String(path).endsWith('.lock') && flags === 'wx' && hook.beforeLock) { const f = hook.beforeLock; hook.beforeLock = undefined; f(); }
    const fd = real.openSync(path, flags ?? 'r', mode);
    if (hook.foreignFile && String(path) === hook.foreignFile) hook.foreignFds.add(fd);
    if (hook.modeFile && String(path) === hook.modeFile) hook.modeFds.add(fd);
    const writes = typeof flags === 'number' ? (flags & 3) !== 0 : flags !== undefined && !/^rs?$/.test(flags);
    if (/privacy-ci\.key(\.[^/]*\.tmp)?$/.test(String(path)) && writes && hook.duringKeyWrite) { const f = hook.duringKeyWrite; hook.duringKeyWrite = undefined; f(); }
    return fd;
  }) as typeof real.openSync;
  const closeSync = ((fd: number) => { hook.foreignFds.delete(fd); hook.modeFds.delete(fd); return real.closeSync(fd); }) as typeof real.closeSync;
  const fchmodSync = ((fd: number, mode: number) => {
    if (hook.modeFds.has(fd) && hook.fchmod === 'stays') return undefined;
    if (hook.modeFds.has(fd) && hook.fchmod === 'fails') throw Object.assign(new Error('EPERM: operation not permitted, fchmod'), { code: 'EPERM' });
    return real.fchmodSync(fd, mode);
  }) as typeof real.fchmodSync;
  const chmodSync = ((path: string, mode: number) => {
    if (hook.chmodFails.has(String(path))) throw Object.assign(new Error('EPERM: operation not permitted, chmod'), { code: 'EPERM' });
    return real.chmodSync(path, mode);
  }) as typeof real.chmodSync;
  const fsyncSync = ((fd: number) => {
    if (hook.fsyncFails) throw Object.assign(new Error('ENOSPC: no space left on device, fsync'), { code: 'ENOSPC' });
    return real.fsyncSync(fd);
  }) as typeof real.fsyncSync;
  const fstatSync = ((fd: number, o?: object) => {
    const st = real.fstatSync(fd, o) as import('node:fs').Stats;
    if (hook.foreignFds.has(fd)) st.uid += 1;
    return st;
  }) as typeof real.fstatSync;
  const renameSync = ((from: string, to: string) => {
    if (hook.beforeRename) { const f = hook.beforeRename; hook.beforeRename = undefined; f(String(from), String(to)); }
    if (hook.renameFails.has(String(to))) throw Object.assign(new Error(`EXDEV: cross-device link not permitted, rename '${String(from)}'`), { code: 'EXDEV' });
    return real.renameSync(from, to);
  }) as typeof real.renameSync;
  const mocked = { openSync, closeSync, fstatSync, renameSync, fchmodSync, chmodSync, fsyncSync };
  return { ...real, ...mocked, default: { ...real, ...mocked } };
});

let root: string, record: string, lock: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'hb-privacy-writers-'));
  record = join(root, 'home', '.config', 'hatchabot', 'privacy-machines.json');
  lock = `${record}.lock`;
  mkdirSync(dirname(record), { recursive: true, mode: 0o700 });
  writeFileSync(record, JSON.stringify({ machine: ['walnut-pantry'], tailnet: [] }), { mode: 0o600 });
  // Never saved inside a Git working tree: git's own ceiling keeps a checkout the temp folder may be in from counting.
  vi.stubEnv('GIT_CEILING_DIRECTORIES', dirname(root));
});
afterEach(() => {
  hook.beforeLock = undefined; hook.beforeRename = undefined; hook.renameFails.clear(); hook.foreignFile = ''; hook.foreignFds.clear();
  hook.duringKeyWrite = undefined; hook.fchmod = undefined; hook.modeFile = ''; hook.modeFds.clear(); hook.chmodFails.clear(); hook.fsyncFails = false;
  vi.unstubAllEnvs(); vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

const tailscale = (peers: string[]) => {
  const f = join(root, 'tailscale');
  const status = {
    MagicDNSSuffix: 'tail0example.ts.net',
    Self: { HostName: 'walnut-pantry', DNSName: 'walnut-pantry.tail0example.ts.net.' },
    Peer: Object.fromEntries(peers.map((p, i) => [`node${i}`, { HostName: p, DNSName: `${p}.tail0example.ts.net.` }])),
  };
  writeFileSync(f, `#!/bin/sh\ncat <<'EOF'\n${JSON.stringify(status)}\nEOF\n`, { mode: 0o755 });
  return f;
};
const check = async () => {
  // @ts-expect-error — a plain .mjs script
  return (await import('../scripts/privacy-check.mjs')) as { tailnetValues: Function; writeSeen: Function; ciKey: () => Buffer };
};
const values = async (peers: string[]) => {
  const { tailnetValues } = await check();
  const got = new Map<string, string>(); const notes: string[] = []; const gaps: string[] = [];
  tailnetValues((v: string, cat: string) => { if (v) got.set(v, cat); }, notes, tailscale(peers), record, { gaps, remember: true });
  return { got, notes, gaps };
};
const machines = () => JSON.parse(readFileSync(record, 'utf8')).machine as string[];
const left = () => readdirSync(dirname(record)).filter((f) => f !== 'privacy-machines.json');
const token = (pid: number, at = Date.now(), nonce = 'madeup0002') => `${pid} ${hostname()} ${at} ${nonce}\n`;

describe('two runs that save the record at once (HB-2028)', () => {
  it('a run held between its read and its save: what the other saved meanwhile is read again under the lock, and kept', async () => {
    // This run read ['walnut-pantry']; before it takes the lock, the other run saves linden-attic.
    hook.beforeLock = () => writeFileSync(record, JSON.stringify({ machine: ['walnut-pantry', 'linden-attic'], tailnet: [] }), { mode: 0o600 });
    const r = await values(['copper-kettle']);
    expect(r.notes).toEqual([]);
    expect(machines()).toEqual(expect.arrayContaining(['walnut-pantry', 'linden-attic', 'copper-kettle']));
    expect(left()).toEqual([]);
  });

  it('a rename that fails after the temp file is written leaves no temp file or lock, says so, and the record as it was', async () => {
    hook.renameFails.add(record);
    const r = await values(['copper-kettle']);
    expect(r.notes).toEqual(['machine names seen before (~/.config/hatchabot/privacy-machines.json not saved: EXDEV; this run checked them all)']);
    expect(left()).toEqual([]);
    expect(machines()).toEqual(['walnut-pantry']);
  });

  it('a record of another account\'s is incomplete, with the command that makes it this account\'s', async () => {
    writeFileSync(record, JSON.stringify({ machine: ['maple-shed'], tailnet: [] }), { mode: 0o600 });
    hook.foreignFile = record;
    const r = await values([]);
    expect(r.gaps).toEqual([`the record of machine names seen before, ~/.config/hatchabot/privacy-machines.json, is another account's (uid ${process.getuid!() + 1}, mode 0600); to fix it, run: sudo chown "$(id -un)" ~/.config/hatchabot/privacy-machines.json && chmod 600 ~/.config/hatchabot/privacy-machines.json`]);
    expect(r.got.has('maple-shed')).toBe(false); // its names are not taken
  });

  it('a lock a live run holds is waited for: let go during the wait, this run takes it and saves', async () => {
    writeFileSync(lock, token(process.pid), { mode: 0o600 });
    // The other run lets go while this one waits.
    const wait = vi.spyOn(Atomics, 'wait').mockImplementationOnce(() => { rmSync(lock); return 'timed-out'; });
    const r = await values(['copper-kettle']);
    expect(wait).toHaveBeenCalled();
    expect(r.notes).toEqual([]);
    expect(machines()).toContain('copper-kettle');
    expect(left()).toEqual([]);
  });

  it('two runs that find the same stale lock: only one takes it; the other puts back the lock it moved, and waits', async () => {
    const ended = (await import('node:child_process')).spawnSync('true').pid!;
    writeFileSync(lock, token(ended), { mode: 0o600 }); // its run has ended
    // Just before this run moves the stale lock aside, the other run has taken it over and made its own.
    const theirs = token(process.pid, Date.now(), 'madeup0003');
    hook.beforeRename = (from) => { if (from === lock) { rmSync(lock); writeFileSync(lock, theirs, { mode: 0o600 }); } };
    const r = await values(['copper-kettle']);
    expect(r.notes).toEqual([expect.stringContaining('not saved: another run of the check is saving it')]);
    expect(readFileSync(lock, 'utf8')).toBe(theirs);
    expect(machines()).toEqual(['walnut-pantry']);
    expect(left()).toEqual(['privacy-machines.json.lock']);
  });

  it('a run lets go only of its own lock: one another run took over meanwhile is left', async () => {
    const theirs = token(process.pid, Date.now(), 'madeup0004');
    // While this run saves, another run takes the lock over (this one hung past 30 s) and writes its token in it.
    hook.beforeRename = (_from, to) => { if (to === record) writeFileSync(lock, theirs); };
    const r = await values(['copper-kettle']);
    expect(r.notes).toEqual([]);
    expect(existsSync(lock)).toBe(true);
    expect(readFileSync(lock, 'utf8')).toBe(theirs);
  });
});

// The CI key beside the record (HB-2034): made once, and never replaced while it is good, since
// the CI secret is synced from it.
describe('the CI key, with another run or another account (HB-2034)', () => {
  const KEY = '~/.config/hatchabot/privacy-ci.key';
  let key: string;
  beforeEach(() => { vi.stubEnv('HOME', join(root, 'home')); key = join(dirname(record), 'privacy-ci.key'); });

  it('while a run writes the first key, nothing is at the key\'s name: another run then finds none, never an empty or half-written key, and makes its own, which the first then reads: one key, never rotated', async () => {
    const { ciKey } = await check();
    let theirs: Buffer | undefined;
    // The other run, all of it, while this one has its file open to write the key.
    hook.duringKeyWrite = () => { theirs = ciKey(); };
    const ours = ciKey();
    expect(theirs).toBeDefined();
    expect(ours.equals(theirs!)).toBe(true);
    expect(readFileSync(key, 'utf8')).toBe(`${ours.toString('base64url')}\n`);
    expect(readdirSync(dirname(record)).sort()).toEqual(['privacy-ci.key', 'privacy-machines.json']); // no temp file left
  });

  it('a write that fails leaves no temp file and no key, says so, and the next run makes the key', async () => {
    const { ciKey } = await check();
    hook.fsyncFails = true;
    expect(() => ciKey()).toThrow(`${KEY} could not be made (ENOSPC)`);
    expect(readdirSync(dirname(record))).toEqual(['privacy-machines.json']);
    hook.fsyncFails = false;
    const k = ciKey();
    expect(readFileSync(key, 'utf8')).toBe(`${k.toString('base64url')}\n`);
  });

  it('a key others may read whose mode does not change (a file system that keeps no modes), or whose fchmod fails: refused, said why, and left', async () => {
    const made = Buffer.alloc(32, 7).toString('base64url') + '\n';
    writeFileSync(key, made); chmodSync(key, 0o644);
    hook.modeFile = key;
    const { ciKey } = await check();
    for (const [how, why] of [['stays', 'its mode stayed: a file system that keeps no modes'], ['fails', 'EPERM']] as const) {
      hook.fchmod = how;
      expect(() => ciKey(), how).toThrow(`${KEY} can be read or written by others (mode 0644), and could not be made 0600 (${why}): keep ~/.config/hatchabot on a file system that keeps modes`);
      expect(readFileSync(key, 'utf8')).toBe(made);
    }
  });

  it('the first key in a folder others may write to whose chmod 700 is refused: not made, and said why', async () => {
    const folder = dirname(record);
    chmodSync(folder, 0o777);
    hook.chmodFails.add(folder);
    const { ciKey } = await check();
    expect(() => ciKey()).toThrow(/^~\/\.config\/hatchabot\/privacy-ci\.key cannot be made: ~\/\.config\/hatchabot can be written by others \(mode 0777\), and chmod 700 was refused \(EPERM\); to fix it, run: mv ~\/\.config\/hatchabot /);
    expect(readdirSync(folder)).toEqual(['privacy-machines.json']);
  });

  it('a key of another account\'s is refused, with the command that makes it this account\'s, and left', async () => {
    const made = Buffer.alloc(32, 7).toString('base64url') + '\n';
    writeFileSync(key, made, { mode: 0o600 });
    hook.foreignFile = key;
    const { ciKey } = await check();
    expect(() => ciKey()).toThrow(`${KEY} is another account's (uid ${process.getuid!() + 1}, mode 0600); to fix it, run: sudo chown "$(id -un)" ${KEY} && chmod 600 ${KEY}`);
    expect(readFileSync(key, 'utf8')).toBe(made);
  });
});

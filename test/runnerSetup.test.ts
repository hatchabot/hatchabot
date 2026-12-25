/**
 * The add-a-runner streamlining: dedicated key management, the ssh-config
 * block that makes the HEADLESS service authenticate deterministically, the
 * paste-on-the-runner snippet, and the image copy. Each of these automates a
 * step that silently broke the first live runner when done by hand.
 */
import { eventLabel } from '../src/orchestrator/health/eventLabels.js';
import { describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { pathEntry, readerHome, escapeRegExp, shellWord } from './helpers/scriptEnv.js';

import { dirname, join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { formatBuildInputs, type BuildInputs } from '../src/orchestrator/machines/buildInputs.js';
import { envSettings } from '../src/config/envCatalog.js';
import { setLiveSetting } from '../src/config/liveSettings.js';
import {
  ensureRunnerKey,
  checkSshConfigBlock,
  ensureSshConfigBlock,
  installRuntimeImage,
  parseSshEndpoint,
  PULL_CEILING_MS,
  runnerSetupSnippet,
  sshConfigPath,
} from '../src/orchestrator/machines/runnerSetup.js';

// A filesystem with no hard links, when set: link() fails with this code.
const fsHooks = vi.hoisted(() => ({
  linkFails: undefined as string | undefined,
  onStat: undefined as ((p: string, r: import('node:fs').Stats) => Promise<void>) | undefined,
  onRename: undefined as ((from: string, to: string) => Promise<void>) | undefined,
  /** A lock taken ('wx'), whichever way it is made: after it is there. */
  onClaim: undefined as ((p: string) => Promise<void>) | undefined,
}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...real,
    link: async (from: string, to: string) => {
      if (fsHooks.linkFails) throw Object.assign(new Error(`${fsHooks.linkFails}: link '${from}' -> '${to}'`), { code: fsHooks.linkFails });
      return real.link(from, to);
    },
    // The look first, then the hook: what it saw is held while the hook waits.
    stat: async (p: string, ...a: []) => { const r = await real.stat(p, ...a); await fsHooks.onStat?.(String(p), r); return r; },
    rename: async (from: string, to: string) => { await fsHooks.onRename?.(String(from), String(to)); return real.rename(from, to); },
    open: async (p: string, flags?: string, mode?: number) => {
      const h = await real.open(p, flags, mode);
      if (flags === 'wx' && String(p).endsWith('.lock')) await fsHooks.onClaim?.(String(p));
      return h;
    },
    writeFile: async (p: string, data: string, opts?: { flag?: string }) => {
      await real.writeFile(p, data, opts as never);
      if (opts?.flag === 'wx' && String(p).endsWith('.lock')) await fsHooks.onClaim?.(String(p));
    },
  };
});

describe('parseSshEndpoint', () => {
  it('parses user/host/port and rejects non-ssh schemes', () => {
    expect(parseSshEndpoint('ssh://bob@runner.example')).toEqual({ user: 'bob', host: 'runner.example', port: undefined });
    expect(parseSshEndpoint('ssh://runner.example:2222')).toEqual({ user: undefined, host: 'runner.example', port: '2222' });
    expect(parseSshEndpoint('tcp://runner:2376')).toBeUndefined();
    expect(parseSshEndpoint('ssh://a@b@c')).toBeUndefined();
  });
});

describe('ensureRunnerKey', () => {
  it('keeps the key in HATCHABOT_SSH_DIR as it is at each setup; a folder handed in comes first, unset is ~/.ssh, and empty the folder it runs from (HB-1650)', async () => {
    const root = readerHome('hb-sshdir-setting-');
    // A key already made in each folder, its public half saying which: nothing runs ssh-keygen.
    const keyIn = (dir: string, which: string) => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'agentclaw_runner'), 'made-up private half\n', { mode: 0o600 });
      writeFileSync(join(dir, 'agentclaw_runner.pub'), `ssh-ed25519 AAAAmadeup ${which}\n`);
      return dir;
    };
    try {
      const one = keyIn(join(root, 'one'), 'one');
      const two = keyIn(join(root, 'two'), 'two');
      keyIn(join(root, 'home', '.ssh'), 'home');
      vi.stubEnv('HOME', join(root, 'home'));
      vi.stubEnv('HATCHABOT_SSH_DIR', undefined);
      expect(await ensureRunnerKey()).toBe('ssh-ed25519 AAAAmadeup home');
      // Set while the service runs: the next setup reads it.
      vi.stubEnv('HATCHABOT_SSH_DIR', one);
      expect(await ensureRunnerKey()).toBe('ssh-ed25519 AAAAmadeup one');
      vi.stubEnv('HATCHABOT_SSH_DIR', two);
      expect(await ensureRunnerKey()).toBe('ssh-ed25519 AAAAmadeup two');
      expect(await ensureRunnerKey({ sshDir: one })).toBe('ssh-ed25519 AAAAmadeup one');
      // Empty is kept as written: the key in the folder the process runs from, not ~/.ssh.
      keyIn(root, 'here');
      const cwd = process.cwd();
      process.chdir(root);
      try {
        vi.stubEnv('HATCHABOT_SSH_DIR', '');
        expect(await ensureRunnerKey()).toBe('ssh-ed25519 AAAAmadeup here');
      } finally { process.chdir(cwd); }
      // From the catalogue when missing, and a live value over the inherited one.
      const was = envSettings.sshDir.default;
      try {
        vi.stubEnv('HATCHABOT_SSH_DIR', undefined);
        envSettings.sshDir.default = two;
        expect(await ensureRunnerKey()).toBe('ssh-ed25519 AAAAmadeup two');
      } finally { envSettings.sshDir.default = was; }
      vi.stubEnv('HATCHABOT_SSH_DIR', one);
      setLiveSetting('HATCHABOT_SSH_DIR', two);
      expect(await ensureRunnerKey()).toBe('ssh-ed25519 AAAAmadeup two');
      setLiveSetting('HATCHABOT_SSH_DIR', undefined);
      expect(await ensureRunnerKey()).toBe('ssh-ed25519 AAAAmadeup home');
    } finally {
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('creates a passphrase-less key once and returns the same pubkey after', async () => {
    const dir = readerHome('acl-sshdir-');
    const pub1 = await ensureRunnerKey({ sshDir: dir });
    expect(pub1).toMatch(/^ssh-ed25519 /);
    expect(existsSync(join(dir, 'agentclaw_runner'))).toBe(true);
    const pub2 = await ensureRunnerKey({ sshDir: dir });
    expect(pub2).toBe(pub1); // reused, not regenerated
  });

  /** ssh-keygen behind a shim that logs each run, slowly, and fails while `fail` is there. Sandboxed: a temp PATH entry. */
  async function withKeygenShim<T>(dir: string, run: () => Promise<T>): Promise<T> {
    const real = execFileSync('sh', ['-c', 'command -v ssh-keygen'], { encoding: 'utf8' }).trim();
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'ssh-keygen'), `#!/bin/sh\necho "$*" >> ${shellWord(join(dir, 'runs'))}\n[ -e ${shellWord(join(dir, 'fail'))} ] && exit 1\nsleep 0.2\nexec ${shellWord(real)} "$@" </dev/null\n`, { mode: 0o755 });
    const old = process.env.PATH;
    process.env.PATH = `${pathEntry(bin)}:${old}`;
    try { return await run(); } finally { process.env.PATH = old; }
  }

  it('two first setups at once make one key with one ssh-keygen, and leave no half key (HB-0577)', async () => {
    const dir = readerHome('acl-sshdir-');
    const keys = join(dir, 'keys');
    const [a, b] = await withKeygenShim(dir, () => Promise.all([ensureRunnerKey({ sshDir: keys }), ensureRunnerKey({ sshDir: keys })]));
    expect(a).toMatch(/^ssh-ed25519 /);
    expect(b).toBe(a);
    // One key made; each setup reads its public half out of it.
    expect(readFileSync(join(dir, 'runs'), 'utf8').trim().split('\n').filter((l) => l.startsWith('-t ed25519'))).toHaveLength(1);
    expect(readdirSync(keys).sort()).toEqual(['agentclaw_runner', 'agentclaw_runner.pub']);
    expect(statSync(join(keys, 'agentclaw_runner')).mode & 0o777).toBe(0o600);
  });

  it('two processes making the key at once: the first one in place is the key, both halves match, and both get it (HB-0577 review)', async () => {
    const dir = readerHome('acl-sshdir-');
    const keys = join(dir, 'keys');
    mkdirSync(keys, { mode: 0o700 });
    // Another process's view of the same folder: by another path, so this
    // process's one-at-a-time map does not see the two as one.
    const other = join(dir, 'keys-other');
    symlinkSync(keys, other);
    // Each later ssh-keygen run is slower: the first maker is done before the second.
    const real = execFileSync('sh', ['-c', 'command -v ssh-keygen'], { encoding: 'utf8' }).trim();
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    const runs = join(dir, 'runs');
    writeFileSync(join(bin, 'ssh-keygen'), `#!/bin/sh\necho "$*" >> ${shellWord(runs)}\nn=$(wc -l < ${shellWord(runs)})\nsleep 0.$((n * 3))\nexec ${shellWord(real)} "$@" </dev/null\n`, { mode: 0o755 });
    const old = process.env.PATH;
    process.env.PATH = `${pathEntry(bin)}:${old}`;
    let a: string, b: string;
    try {
      [a, b] = await Promise.all([ensureRunnerKey({ sshDir: keys }), ensureRunnerKey({ sshDir: other })]);
    } finally { process.env.PATH = old; }
    const keyPart = (line: string) => line.trim().split(/\s+/).slice(0, 2).join(' ');
    expect(a).toMatch(/^ssh-ed25519 /);
    expect(keyPart(b)).toBe(keyPart(a));
    // The public half on disk is the private key's own.
    const derived = execFileSync(real, ['-y', '-f', join(keys, 'agentclaw_runner')], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    expect(keyPart(readFileSync(join(keys, 'agentclaw_runner.pub'), 'utf8'))).toBe(keyPart(derived));
    expect(keyPart(a)).toBe(keyPart(derived));
    // Two keys were made; the second's pair is gone.
    expect(readFileSync(runs, 'utf8').split('\n').filter((l) => l.startsWith('-t ed25519'))).toHaveLength(2);
    expect(readdirSync(keys).sort()).toEqual(['agentclaw_runner', 'agentclaw_runner.pub']);
    expect(statSync(join(keys, 'agentclaw_runner')).mode & 0o777).toBe(0o600);
  });

  it('a private key with no public half (stopped between the two): the public half is made from it (HB-0577 review)', async () => {
    const dir = readerHome('acl-sshdir-');
    const pub = await ensureRunnerKey({ sshDir: dir });
    rmSync(join(dir, 'agentclaw_runner.pub'));
    const again = await ensureRunnerKey({ sshDir: dir });
    expect(again.split(' ').slice(0, 2)).toEqual(pub.split(' ').slice(0, 2));
    expect(readFileSync(join(dir, 'agentclaw_runner.pub'), 'utf8').trim()).toBe(again);
  });

  const keyPart = (line: string) => line.trim().split(/\s+/).slice(0, 2).join(' ');
  const realKeygen = () => execFileSync('sh', ['-c', 'command -v ssh-keygen'], { encoding: 'utf8' }).trim();
  /**
   * Another process's key wins the race: while this one makes its pair, that
   * key (`winner`) is put in place with `pub` as its key.pub. ssh-keygen -y
   * fails while `no-derive` is there. Sandboxed: a temp PATH entry.
   */
  async function rivalWins<T>(dir: string, keys: string, pub: string, run: () => Promise<T>): Promise<T> {
    const real = realKeygen();
    const winner = join(dir, 'winner');
    execFileSync(real, ['-t', 'ed25519', '-N', '', '-f', winner, '-C', 'winner'], { stdio: 'ignore' });
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'ssh-keygen'), `#!/bin/sh
echo "$*" >> ${shellWord(join(dir, 'runs'))}
case "$*" in *"-t ed25519"*) cp ${shellWord(winner)} ${shellWord(join(keys, 'agentclaw_runner'))}; chmod 600 ${shellWord(join(keys, 'agentclaw_runner'))}; cp ${shellWord(pub === 'winner' ? `${winner}.pub` : pub)} ${shellWord(join(keys, 'agentclaw_runner.pub'))} ;; esac
case "$*" in *"-y "*) [ -e ${shellWord(join(dir, 'no-derive'))} ] && exit 1 ;; esac
exec ${shellWord(real)} "$@" </dev/null
`, { mode: 0o755 });
    const old = process.env.PATH;
    process.env.PATH = `${pathEntry(bin)}:${old}`;
    try { return await run(); } finally { process.env.PATH = old; }
  }

  it('key.pub is read as it is on every later setup: ssh-keygen runs only to make the key (HB-0577, sixth review)', async () => {
    const dir = readerHome('acl-sshdir-');
    const keys = join(dir, 'keys');
    const runs = () => readFileSync(join(dir, 'runs'), 'utf8').trim().split('\n');
    await withKeygenShim(dir, async () => {
      const pub = await ensureRunnerKey({ sshDir: keys });
      expect(runs().filter((l) => l.startsWith('-t ed25519'))).toHaveLength(1);
      const made = runs().length;
      expect(await ensureRunnerKey({ sshDir: keys })).toBe(pub);
      expect(await ensureRunnerKey({ sshDir: keys })).toBe(pub);
      expect(runs()).toHaveLength(made);
    });
  });

  it("right after another process's key won the race, a key.pub that is not that key's is written again from it (HB-0577, fifth and sixth reviews)", async () => {
    const dir = readerHome('acl-sshdir-');
    const keys = join(dir, 'keys');
    // The losing pair's public half, as two makers at once could leave it.
    const other = join(dir, 'other');
    execFileSync(realKeygen(), ['-t', 'ed25519', '-N', '', '-f', other, '-C', 'other'], { stdio: 'ignore' });
    const got = await rivalWins(dir, keys, `${other}.pub`, () => ensureRunnerKey({ sshDir: keys }));
    const winner = keyPart(readFileSync(join(dir, 'winner.pub'), 'utf8'));
    expect(keyPart(got)).toBe(winner);
    expect(keyPart(readFileSync(join(keys, 'agentclaw_runner.pub'), 'utf8'))).toBe(winner);
    expect(readdirSync(keys).sort()).toEqual(['agentclaw_runner', 'agentclaw_runner.pub']);
  });

  it('an ssh-keygen -y that fails after a lost race: key.pub is the answer, and that is noted (HB-0577, sixth review)', async () => {
    const dir = readerHome('acl-sshdir-');
    const keys = join(dir, 'keys');
    writeFileSync(join(dir, 'no-derive'), '');
    const notes: Array<[string, Record<string, unknown>]> = [];
    const got = await rivalWins(dir, keys, 'winner', () => ensureRunnerKey({ sshDir: keys, log: (e, d) => notes.push([e, d]) }));
    expect(keyPart(got)).toBe(keyPart(readFileSync(join(dir, 'winner.pub'), 'utf8')));
    expect(readFileSync(join(dir, 'runs'), 'utf8')).toMatch(/^-y /m);
    expect(notes).toEqual([['runner_key.public_unchecked', { key: join(keys, 'agentclaw_runner.pub'), error: expect.any(String) }]]);
  });

  it('its note gives the error, or says ssh-keygen did not answer', () => {
    const key = '/home/someone/.ssh/agentclaw_runner.pub';
    expect(eventLabel('runner_key.public_unchecked', { key, error: 'Command failed: ssh-keygen -y\nLoad key: invalid format\n' })).toMatch(/invalid format$/);
    expect(eventLabel('runner_key.public_unchecked', { key, error: '' })).toMatch(/: ssh-keygen did not answer$/);
  });

  it('a filesystem with no hard links: the key is renamed into place under a lock, only if none is there (HB-0577, sixth and seventh reviews)', async () => {
    for (const code of ['EXDEV', 'EPERM', 'ENOTSUP']) {
      fsHooks.linkFails = code;
      try {
        const dir = readerHome('acl-sshdir-');
        const pub = await ensureRunnerKey({ sshDir: dir });
        const derived = execFileSync(realKeygen(), ['-y', '-f', join(dir, 'agentclaw_runner')], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
        expect(keyPart(pub)).toBe(keyPart(derived));
        expect(statSync(join(dir, 'agentclaw_runner')).mode & 0o777).toBe(0o600);
        expect(readdirSync(dir).sort()).toEqual(['agentclaw_runner', 'agentclaw_runner.pub']);
      } finally { fsHooks.linkFails = undefined; }
    }
    // A lock left by a process that stopped while it held it is taken over.
    fsHooks.linkFails = 'EXDEV';
    try {
      const dir = readerHome('acl-sshdir-');
      writeFileSync(join(dir, 'agentclaw_runner.lock'), '');
      utimesSync(join(dir, 'agentclaw_runner.lock'), new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
      expect(await ensureRunnerKey({ sshDir: dir })).toMatch(/^ssh-ed25519 /);
      expect(readdirSync(dir).sort()).toEqual(['agentclaw_runner', 'agentclaw_runner.pub']);
    } finally { fsHooks.linkFails = undefined; }
    // Another process's key got there first: replaced, never.
    const dir = readerHome('acl-sshdir-');
    const keys = join(dir, 'keys');
    fsHooks.linkFails = 'EXDEV';
    try {
      const got = await rivalWins(dir, keys, 'winner', () => ensureRunnerKey({ sshDir: keys }));
      expect(keyPart(got)).toBe(keyPart(readFileSync(join(dir, 'winner.pub'), 'utf8')));
      expect(readFileSync(join(keys, 'agentclaw_runner'), 'utf8')).toBe(readFileSync(join(dir, 'winner'), 'utf8'));
      expect(readdirSync(keys).sort()).toEqual(['agentclaw_runner', 'agentclaw_runner.pub']);
    } finally { fsHooks.linkFails = undefined; }
  });

  it('two setups that both find a stale lock on a filesystem with no hard links: one takes it over, and only one puts a key in place (HB-0577, eighth review)', async () => {
    const dir = readerHome('acl-sshdir-');
    // The second setup reaches the same folder by another path, as a second process would: it does not wait on the first's in this one.
    const other = join(readerHome('acl-sshlink-'), 'ssh');
    symlinkSync(dir, other);
    writeFileSync(join(dir, 'agentclaw_runner.lock'), '');
    utimesSync(join(dir, 'agentclaw_runner.lock'), new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
    // Both find it stale before either acts; the second acts once the first holds the lock it made and is putting
    // its key in place, and the first goes on once the second has acted: it looks at the lock again (it backed
    // off), or puts a key in place too. Each step waits for the one before it, not for a time (HB-1631).
    const signal = () => { let go!: () => void; const p = new Promise<void>((r) => { go = r; }); return { p, go }; };
    const [bothLooked, firstPlacing, secondActed] = [signal(), signal(), signal()];
    let looks = 0;
    fsHooks.onStat = async (p) => {
      if (!p.endsWith('agentclaw_runner.lock')) return;
      const n = ++looks;
      if (n === 3) secondActed.go(); // the second, looking again: the first holds it
      if (n > 2) return;
      if (n === 2) bothLooked.go();
      await bothLooked.p;
      if (n === 2) await firstPlacing.p;
    };
    let placed = 0;
    fsHooks.onRename = async (_from, to) => {
      if (!to.endsWith('/agentclaw_runner')) return;
      placed++;
      if (placed === 1) { firstPlacing.go(); await secondActed.p; } else secondActed.go(); // a second key: counted below
    };
    fsHooks.linkFails = 'EXDEV';
    try {
      const [a, b] = await Promise.all([ensureRunnerKey({ sshDir: dir }), ensureRunnerKey({ sshDir: other })]);
      expect(looks).toBeGreaterThanOrEqual(2);
      expect(placed).toBe(1);
      expect(a).toBe(b);
      expect(a).toBe(readFileSync(join(dir, 'agentclaw_runner.pub'), 'utf8').trim());
      expect(readdirSync(dir).sort()).toEqual(['agentclaw_runner', 'agentclaw_runner.pub']);
    } finally {
      fsHooks.linkFails = undefined;
      fsHooks.onStat = undefined;
      fsHooks.onRename = undefined;
    }
  });

  it('three setups: a waiter that took a fresh lock for a stale one puts it back only where none is, and the holder that lost it starts over: one key is put in place (HB-0577, ninth review)', async () => {
    const dir = readerHome('acl-sshdir-');
    // Three paths to one folder, as three processes would each have.
    const via = () => { const p = join(readerHome('acl-sshlink-'), 'ssh'); symlinkSync(dir, p); return p; };
    const [b, c] = [via(), via()];
    writeFileSync(join(dir, 'agentclaw_runner.lock'), '');
    utimesSync(join(dir, 'agentclaw_runner.lock'), new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
    const signal = () => { let go!: () => void; const p = new Promise<void>((r) => { go = r; }); return { p, go }; };
    const [bothLooked, aHolds, bTook, cHolds, cPlacing, bLooked, aDecided] = [signal(), signal(), signal(), signal(), signal(), signal(), signal()];
    let looks = 0, claims = 0, placed = 0;
    // A and B both find the lock stale. A takes it over and makes its own; B, after that, renames A's away.
    // Each step below waits for the one before it, not for a time (HB-1631).
    fsHooks.onStat = async (p, r) => {
      if (p.endsWith('agentclaw_runner.lock')) {
        const n = ++looks;
        // A waits in its claim (below) until B's third look, so the third is B's, after its try to put A's lock
        // back, and the fourth A's, starting over once it found C's lock where its own was.
        if (n === 3) bLooked.go();
        if (n === 4) aDecided.go();
        if (n > 2) return;
        if (n === 2) bothLooked.go();
        await bothLooked.p;
        if (n === 2) await aHolds.p;
      } else if (p.includes('.lock.stale-') && Date.now() - r.mtimeMs < 10_000) {
        // B has A's fresh lock in hand: C takes the empty place before B puts it back.
        bTook.go();
        await cHolds.p;
      }
    };
    fsHooks.onClaim = async () => {
      const n = ++claims;
      // A, its lock taken from under it, goes on to its look for its token only once C is putting its key in
      // place and B has tried to put A's lock back.
      if (n === 1) { aHolds.go(); await cHolds.p; await cPlacing.p; await bLooked.p; }
      else if (n === 2) cHolds.go();
    };
    fsHooks.onRename = async (_from, to) => {
      if (!to.endsWith('/agentclaw_runner')) return;
      placed++;
      // C holds its rename until A has decided: started over (its next look), or put a key in place too.
      if (placed === 1) { cPlacing.go(); await aDecided.p; } else aDecided.go();
    };
    fsHooks.linkFails = 'EXDEV';
    try {
      const first = ensureRunnerKey({ sshDir: dir });
      const second = ensureRunnerKey({ sshDir: b });
      const third = bTook.p.then(() => ensureRunnerKey({ sshDir: c }));
      const keys = await Promise.all([first, second, third]);
      expect(placed).toBe(1);
      expect(new Set(keys).size).toBe(1);
      expect(keys[0]).toBe(readFileSync(join(dir, 'agentclaw_runner.pub'), 'utf8').trim());
      expect(readdirSync(dir).sort()).toEqual(['agentclaw_runner', 'agentclaw_runner.pub']);
    } finally {
      fsHooks.linkFails = undefined;
      fsHooks.onStat = undefined;
      fsHooks.onClaim = undefined;
      fsHooks.onRename = undefined;
    }
  });

  it('a key at its place that does not read, with no public half: the error says what to remove, rather than failing the same way for ever (HB-0577, seventh review)', async () => {
    const dir = readerHome('acl-sshdir-');
    writeFileSync(join(dir, 'agentclaw_runner'), 'the first lines of a key, cut short\n', { mode: 0o600 });
    await expect(ensureRunnerKey({ sshDir: dir })).rejects.toThrow(new RegExp(`cannot be read.*remove ${join(dir, 'agentclaw_runner').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} and add the runner again`));
    // Removed as it says: a new key is made.
    rmSync(join(dir, 'agentclaw_runner'));
    expect(await ensureRunnerKey({ sshDir: dir })).toMatch(/^ssh-ed25519 /);
  });

  it('an ssh-keygen stopped by a signal from elsewhere (killed false) while it reads a good key with no public half: could not be checked, try again — never called damaged (HB-0657)', async () => {
    for (const signal of ['TERM', 'KILL']) {
      const dir = readerHome('acl-sshdir-');
      const keys = join(dir, 'keys');
      const pub = await ensureRunnerKey({ sshDir: keys });
      rmSync(join(keys, 'agentclaw_runner.pub'));
      const before = readFileSync(join(keys, 'agentclaw_runner'), 'utf8');
      // A shim on PATH (sandboxed): its -y is stopped by the signal, as the OOM killer or a SIGTERM would.
      const real = realKeygen();
      const bin = join(dir, 'bin'); mkdirSync(bin);
      writeFileSync(join(bin, 'ssh-keygen'), `#!/bin/sh\ncase "$*" in *"-y "*) [ -e ${shellWord(join(dir, 'stop'))} ] && kill -${signal} $$ ;; esac\nexec ${shellWord(real)} "$@" </dev/null\n`, { mode: 0o755 });
      writeFileSync(join(dir, 'stop'), '');
      const old = process.env.PATH;
      process.env.PATH = `${pathEntry(bin)}:${old}`;
      try {
        const err = await ensureRunnerKey({ sshDir: keys }).then(() => undefined, (e: Error) => e);
        expect(err?.message, signal).toMatch(new RegExp(`^ssh-keygen was stopped \\(SIG${signal}\\) before it had read the runner key .*could not be checked \\(it is not known to be damaged\\): try again$`));
        expect(err?.message, signal).not.toMatch(/cannot be read|remove /);
        // The key is as it was, and once ssh-keygen runs to the end its public half is made from it.
        expect(readFileSync(join(keys, 'agentclaw_runner'), 'utf8')).toBe(before);
        rmSync(join(dir, 'stop'));
        expect(keyPart(await ensureRunnerKey({ sshDir: keys }))).toBe(keyPart(pub));
      } finally { process.env.PATH = old; }
    }
  });

  it('a good key ssh-keygen will not open, with no public half: said as that, with the fix, never called damaged (review of HB-0657)', async () => {
    const dir = readerHome('acl-sshdir-');
    const keys = join(dir, 'keys');
    const key = join(keys, 'agentclaw_runner');
    const pub = await ensureRunnerKey({ sshDir: keys });
    rmSync(`${key}.pub`);
    const before = readFileSync(key, 'utf8');
    const failure = () => ensureRunnerKey({ sshDir: keys }).then(() => undefined, (e: Error) => e);
    const esc = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const keep = 'it is not known to be damaged, so keep it: runners set up with it go on working';
    // Open to others: the real ssh-keygen refuses it ("UNPROTECTED PRIVATE KEY FILE", 255).
    chmodSync(key, 0o644);
    const open = await failure();
    expect(open?.message).toBe(`ssh-keygen will not use the runner key ${key}: other accounts can read it. Run chmod 600 ${key}, then add the runner again; ${keep}`);
    chmodSync(key, 0o600);
    expect(keyPart(await ensureRunnerKey({ sshDir: keys }))).toBe(keyPart(pub));
    rmSync(`${key}.pub`);
    // What ssh-keygen says of one it cannot open, and when it crashes: a shim on PATH (sandboxed).
    const real = realKeygen();
    const bin = join(dir, 'bin'); mkdirSync(bin);
    const said = join(dir, 'said');
    writeFileSync(join(bin, 'ssh-keygen'), `#!/bin/sh\ncase "$*" in *"-y "*) case "$(cat ${shellWord(said)} 2>/dev/null)" in\n  denied) echo "Load key \\"$3\\": Permission denied" >&2; exit 255 ;;\n  passphrase) echo "Load key \\"$3\\": incorrect passphrase supplied to decrypt private key" >&2; exit 255 ;;\n  invalid) echo "Load key \\"$3\\": invalid format" >&2; exit 255 ;;\n  incomplete) echo "Load key \\"$3\\": incomplete message" >&2; exit 255 ;;\n  large) echo "Load key \\"$3\\": string is too large" >&2; exit 255 ;;\n  keytype) echo "Load key \\"$3\\": unknown or unsupported key type" >&2; exit 255 ;;\n  crash) kill -SEGV $$ ;;\n  abort) kill -ABRT $$ ;;\nesac ;; esac\nexec ${shellWord(real)} "$@" </dev/null\n`, { mode: 0o755 });
    const old = process.env.PATH;
    process.env.PATH = `${pathEntry(bin)}:${old}`;
    try {
      writeFileSync(said, 'denied');
      expect((await failure())?.message).toBe(`this account cannot read the runner key ${key} (Permission denied): it belongs to another account, or its mode keeps this one out. Make it the key of the account Hatchabot runs as (sudo chown), with chmod 600 ${key}, then add the runner again; ${keep}`);
      // What it says of a good key in a form it does not take, and of some
      // damaged ones (a character changed inside the armour): not known
      // either way, and never "go on working", as ssh cannot use it either.
      for (const [mode, text] of [['passphrase', 'incorrect passphrase supplied to decrypt private key'], ['keytype', 'unknown or unsupported key type']] as const) {
        writeFileSync(said, mode);
        expect((await failure())?.message, mode).toBe(`ssh-keygen could not read the runner key ${key} (Load key "${key}": ${text}), and there is no ${key}.pub beside it. It may be damaged, or in a form this ssh-keygen does not take, and ssh cannot use it either: see what ssh-keygen -y -f ${key} says. Only once you know it is damaged, remove ${key} and add the runner again, and a new key is made (runners set up with the old one need the new public key)`);
      }
      for (const [mode, signal] of [['crash', 'SIGSEGV'], ['abort', 'SIGABRT']] as const) {
        writeFileSync(said, mode);
        expect((await failure())?.message, mode).toBe(`ssh-keygen crashed (${signal}) reading the runner key ${key}, so the key could not be checked; ${keep}. What is wrong is ssh-keygen: see what ssh-keygen -y -f ${key} says`);
      }
      // Only a key it read and could not make out is called damaged ("invalid format", as older and LibreSSL builds say;
      // "incomplete message" and "string is too large", OpenSSH's own of a key changed inside its armour: review of HB-0657).
      for (const mode of ['invalid', 'incomplete', 'large']) {
        writeFileSync(said, mode);
        expect((await failure())?.message, mode).toMatch(new RegExp(`^the runner key ${esc(key)} cannot be read \\(it may have been cut short\\).*remove ${esc(key)} and add the runner again`));
      }
      // The key was never touched, and reads once ssh-keygen does.
      expect(readFileSync(key, 'utf8')).toBe(before);
      rmSync(said);
      expect(keyPart(await ensureRunnerKey({ sshDir: keys }))).toBe(keyPart(pub));
    } finally { process.env.PATH = old; }
  });

  it('a keygen that fails leaves nothing behind, and the next setup makes the key (HB-0577)', async () => {
    const dir = readerHome('acl-sshdir-');
    const keys = join(dir, 'keys');
    writeFileSync(join(dir, 'fail'), '');
    await withKeygenShim(dir, async () => {
      await expect(ensureRunnerKey({ sshDir: keys })).rejects.toThrow();
      expect(readdirSync(keys)).toEqual([]);
      rmSync(join(dir, 'fail'));
      expect(await ensureRunnerKey({ sshDir: keys })).toMatch(/^ssh-ed25519 /);
    });
    expect(readdirSync(keys).sort()).toEqual(['agentclaw_runner', 'agentclaw_runner.pub']);
  });
});

/** Whether an ssh client is installed where this runs: only without one is what ssh makes of a config not checked. */
const SSH_THERE = spawnSync('ssh', ['-V'], { stdio: 'ignore' }).error === undefined;
/**
 * What ssh itself makes of a config for a host, or undefined where no ssh
 * client is installed. `-G` only prints the configuration and exits: it never
 * connects. `-F` reads this file alone (not ~/.ssh/config, not
 * /etc/ssh/ssh_config), and `-T` asks for no terminal: without it, ssh with no
 * command and no terminal on stdin printed "Pseudo-terminal will not be
 * allocated because stdin is not a terminal." into the test run, which read as
 * a connection. A config ssh refuses fails the test (it was read as no answer,
 * and the checks of what ssh reads were skipped: review of HB-0371).
 */
function sshResolve(file: string, host: string): string | undefined {
  if (!SSH_THERE) return undefined;
  return execFileSync('ssh', ['-G', '-T', '-F', file, host], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: process.env.PATH!, HOME: dirname(file) } });
}

it('sshResolve fails on a config ssh refuses, rather than skip what it reads', () => {
  const dir = readerHome('acl-sshcfg-');
  writeFileSync(join(dir, 'config'), 'Host runner.example\n    NoSuchOption yes\n');
  if (SSH_THERE) expect(() => sshResolve(join(dir, 'config'), 'runner.example')).toThrow();
});

describe('ensureSshConfigBlock', () => {
  it('writes an IdentitiesOnly block once per host and leaves other config alone', async () => {
    const dir = readerHome('acl-sshcfg-');
    writeFileSync(join(dir, 'config'), '# my own stuff\nHost mine\n    User me\n');
    await ensureSshConfigBlock('ssh://bob@runner.example:2222', { sshDir: dir });
    const cfg = readFileSync(join(dir, 'config'), 'utf8');
    expect(cfg).toContain('# my own stuff'); // untouched
    expect(cfg).toContain('Host runner.example');
    // User and port come from the address on every call, never from here (HB-0300).
    expect(cfg.split('Host *')[0]).not.toMatch(/^\s*(User|Port) /m);
    expect(cfg).toContain('IdentitiesOnly yes'); // beats any ssh-agent
    expect(cfg).toContain('StrictHostKeyChecking accept-new'); // no first-connect stall

    // Idempotent: a second add of the same host appends nothing.
    const before = cfg.length;
    await ensureSshConfigBlock('ssh://bob@runner.example:2222', { sshDir: dir });
    expect(readFileSync(join(dir, 'config'), 'utf8').length).toBe(before);
  });

  it('quotes a key path with spaces (or %) so ssh reads the real file (#153)', async () => {
    const dir = join(readerHome('acl-sshcfg-'), 'Ada Lovelace 100%', '.ssh');
    await ensureSshConfigBlock('ssh://bob@runner.example', { sshDir: dir });
    const cfg = readFileSync(join(dir, 'config'), 'utf8');
    expect(cfg).toContain(`IdentityFile "${dir.replace(/%/g, '%%')}/agentclaw_runner"`);
    // What ssh itself makes of it, where ssh is installed (no connection is made).
    const resolved = sshResolve(join(dir, 'config'), 'runner.example');
    // (-G prints the value before ssh expands its %% token back to %.)
    if (resolved) expect(resolved).toContain(`identityfile ${dir.replace(/%/g, '%%')}/agentclaw_runner\n`);
    expect(() => sshConfigPath('/home/x"y/.ssh/key')).toThrow(/quote or line break/);
  });

  it('a second address for the same machine on the default port is not sent to the first one\'s port (HB-0300)', async () => {
    const dir = readerHome('acl-sshcfg-');
    await ensureSshConfigBlock('ssh://bob@runner.example:2222', { sshDir: dir });
    await ensureSshConfigBlock('ssh://runner.example', { sshDir: dir });
    const cfg = readFileSync(join(dir, 'config'), 'utf8');
    expect(cfg.match(/^Host runner\.example$/gm)).toHaveLength(1);
    const resolved = sshResolve(join(dir, 'config'), 'runner.example');
    if (resolved) {
      expect(resolved).toMatch(/^port 22$/m);
      expect(resolved).not.toMatch(/^user bob$/m);
    }
  });

  it('wins over a Host * written before it, and leaves what was there in force for every host (HB-0316)', async () => {
    const dir = readerHome('acl-sshcfg-');
    const mine = 'ServerAliveInterval 42\nHost *\n    IdentitiesOnly no\n    StrictHostKeyChecking ask\nHost mine\n    User me\n';
    writeFileSync(join(dir, 'config'), mine);
    const mineBefore = sshResolve(join(dir, 'config'), 'mine');
    await ensureSshConfigBlock('ssh://bob@runner.example', { sshDir: dir });
    await ensureSshConfigBlock('ssh://second.example', { sshDir: dir });
    const cfg = readFileSync(join(dir, 'config'), 'utf8');
    expect(cfg.endsWith(mine)).toBe(true); // the person's own lines, untouched, after ours
    // Another host of the owner's reads every setting as it did.
    expect(sshResolve(join(dir, 'config'), 'mine')).toBe(mineBefore);
    const runner = sshResolve(join(dir, 'config'), 'runner.example');
    if (runner) {
      expect(runner).toMatch(/^identitiesonly yes$/m);
      expect(runner).toMatch(/^stricthostkeychecking accept-new$/m);
      expect(runner).toMatch(/^serveraliveinterval 42$/m); // a top-level line still applies everywhere
      expect(sshResolve(join(dir, 'config'), 'second.example')).toMatch(/^identitiesonly yes$/m);
      const other = sshResolve(join(dir, 'config'), 'mine');
      expect(other).toMatch(/^identitiesonly no$/m);
      expect(other).toMatch(/^stricthostkeychecking ask$/m);
      expect(other).toMatch(/^user me$/m);
      expect(other).toMatch(/^serveraliveinterval 42$/m);
    }
  });

  it('two runners added at once both get their block; a symlinked config stays a symlink', async () => {
    const dir = readerHome('acl-sshcfg-');
    const real = join(dir, 'dotfiles-config');
    writeFileSync(real, '# my own stuff\n', { mode: 0o644 });
    symlinkSync(real, join(dir, 'config'));
    await Promise.all([ensureSshConfigBlock('ssh://one.example', { sshDir: dir }), ensureSshConfigBlock('ssh://two.example', { sshDir: dir })]);
    expect(lstatSync(join(dir, 'config')).isSymbolicLink()).toBe(true);
    const cfg = readFileSync(real, 'utf8');
    expect(cfg).toContain('Host one.example');
    expect(cfg).toContain('Host two.example');
    expect(cfg).toContain('# my own stuff');
    expect(statSync(real).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir).filter((f) => f.includes('hatchabot-'))).toEqual([]); // no temp file left
  });

  it('ignores tcp endpoints (no ssh side to configure)', async () => {
    const dir = readerHome('acl-sshcfg2-');
    await ensureSshConfigBlock('tcp://runner:2376', { sshDir: dir });
    expect(existsSync(join(dir, 'config'))).toBe(false);
  });

  it('a config with lines of the owner\'s already in it keeps their bytes that are not UTF-8 as they were', async () => {
    const dir = readerHome('acl-sshcfg-');
    const mine = Buffer.concat([Buffer.from('# caf'), Buffer.from([0xe9]), Buffer.from(' (Latin-1)\nHost mine\n    User me\n# '), Buffer.from([0xff, 0xfe]), Buffer.from('\n')]);
    writeFileSync(join(dir, 'config'), mine);
    await ensureSshConfigBlock('ssh://runner.example', { sshDir: dir });
    await ensureSshConfigBlock('ssh://second.example', { sshDir: dir });
    const cfg = readFileSync(join(dir, 'config'));
    expect(cfg.subarray(cfg.length - mine.length)).toEqual(mine);
    expect(cfg.toString('latin1')).toMatch(/^# agentclaw-runner: second\.example\n[^]*# agentclaw-runner: runner\.example\n/);
  });
});

describe('a runner\'s ssh block in a layout before v2.171.0: said on Add and Check, never rewritten (HB-0371)', () => {
  const KEY = (dir: string) => join(dir, 'agentclaw_runner');
  const END = '# (end of that block: what follows applies to every host)';
  /** What this release writes for a host, at the top. */
  const current = (dir: string, host: string, eol = '\n') => [`# agentclaw-runner: ${host}`, `Host ${host}`, `    IdentityFile ${sshConfigPath(KEY(dir))}`,
    '    IdentitiesOnly yes', '    StrictHostKeyChecking accept-new', END, 'Host *', ''].join(eol);
  /** What a release before v2.171.0 appended: its User and Port from the address. */
  const older = (dir: string, host: string, o: { user?: string; port?: string } = {}) =>
    ['', `# agentclaw-runner: ${host}`, `Host ${host}`, ...(o.user ? [`    User ${o.user}`] : []), ...(o.port ? [`    Port ${o.port}`] : []),
      `    IdentityFile ${sshConfigPath(KEY(dir))}`, '    IdentitiesOnly yes', '    StrictHostKeyChecking accept-new', ''].join('\n');
  /**
   * Add, then Check, of `endpoint` on a config holding `text`: what each said,
   * and that neither wrote it (the same bytes, the same file, and no rename
   * onto it: writing the same bytes again would pass the first two).
   */
  const addAndCheck = async (dir: string, text: string, endpoint = 'ssh://runner.example') => {
    const cfg = join(dir, 'config');
    writeFileSync(cfg, text);
    const was = statSync(cfg);
    const renamed: string[] = [];
    fsHooks.onRename = async (_from, to) => { renamed.push(to); };
    try {
      const added = await ensureSshConfigBlock(endpoint, { sshDir: dir });
      const checked = await checkSshConfigBlock(endpoint, { sshDir: dir });
      expect(readFileSync(cfg, 'utf8')).toBe(text);
      const now = statSync(cfg);
      expect([now.ino, now.mtimeMs, now.mode]).toEqual([was.ino, was.mtimeMs, was.mode]);
      expect(renamed).toEqual([]);
      return { added, checked };
    } finally { fsHooks.onRename = undefined; }
  };

  it('below a Host * of the owner\'s, with User and Port: Add and Check both say so, the file and what ssh reads from it unchanged', async () => {
    const dir = readerHome('acl-sshold-');
    const text = `ServerAliveInterval 42\nHost *\n    IdentitiesOnly no\n${older(dir, 'runner.example', { user: 'bob', port: '2222' })}\nHost mine\n    User me\n`;
    writeFileSync(join(dir, 'config'), text);
    const before = ['runner.example', 'mine'].map((h) => sshResolve(join(dir, 'config'), h));
    const { added, checked } = await addAndCheck(dir, text, 'ssh://bob@runner.example:2222');
    expect(['runner.example', 'mine'].map((h) => sshResolve(join(dir, 'config'), h))).toEqual(before);
    expect(checked).toBe(added);
    for (const words of [join(dir, 'config'), '"# agentclaw-runner: runner.example"', '"Host runner.example"', 'Nothing was changed',
      'a "Host *" of yours', 'A User or Port line in the block', 'above the first Host or Match line', 'a line "Host *" right after them',
      'written for the address the runner was first added with', 'if you rely on it, keep it', 'ssh -G runner.example']) expect(added).toContain(words);
    // Never a range to cut that could take a Host line or an Include of the owner's with it.
    expect(added).not.toMatch(/\bcut\b|next blank line/);
    // Nor a User or Port line as a reason: one the owner relies on is to be kept (release review A1).
    expect(added).not.toContain('it has a User or Port line');
  });

  describe('said for each way a block is not in this release\'s layout', () => {
    const cases: Record<string, [(dir: string) => string, RegExp]> = {
      'as before v2.171.0 with a Port line, nothing above it': [(dir) => older(dir, 'runner.example', { port: '2222' }), /no "Host \*" line ends it/],
      'no "Host *" after it, as before v2.171.0': [(dir) => older(dir, 'runner.example'), /no "Host \*" line ends it/],
      'settings of the owner\'s at the top, above it': [(dir) => `IdentitiesOnly no\n${current(dir, 'runner.example')}`, /settings of yours above it/],
      'an Include of the owner\'s above it': [(dir) => `Include extra.conf\n${current(dir, 'runner.example')}`, /settings of yours above it/],
      'a Host of the owner\'s above it that matches its name': [(dir) => `Host *.example\n    IdentitiesOnly no\n${current(dir, 'runner.example')}`, /a "Host \*\.example" of yours above it/],
      'a Host above it that matches with a ?': [(dir) => `Host other.example runner.exampl?\n    Port 2200\n${current(dir, 'runner.example')}`, /a "Host other\.example runner\.exampl\?" of yours above it/],
      'a Match above it': [(dir) => `Match host runner.example\n    IdentitiesOnly no\n${current(dir, 'runner.example')}`, /a "Match host runner\.example" of yours above it/],
      'marked twice, the first in this layout': [(dir) => current(dir, 'runner.example') + older(dir, 'runner.example', { port: '2222' }), /marked 2 times/],
      'its end line and a Host * copied below it, still below a Host * of the owner\'s': [(dir) => `Host *\n    IdentitiesOnly no\n${older(dir, 'runner.example', { port: '2222' })}${END}\nHost *\n`, /a "Host \*" of yours above it/],
      'below another runner\'s block whose Host * has settings of the owner\'s under it': [(dir) => `${current(dir, 'second.example').replace(`${END}\n`, '').replace('Host *\n', 'Host *\n    IdentitiesOnly no\n')}${current(dir, 'runner.example')}`, /settings of yours above it are read first/],
      'its end line not followed by "Host *"': [(dir) => current(dir, 'runner.example').replace(`${END}\nHost *\n`, `${END}\n`), /no "Host \*" line ends it/],
      'its Host line not under its mark': [(dir) => current(dir, 'runner.example').replace('Host runner.example\n', ''), /not as setup writes them/],
      'CRLF line ends': [(dir) => current(dir, 'runner.example', '\r\n'), /not as setup writes them/],
    };
    for (const [name, [make, why]] of Object.entries(cases)) {
      it(name, async () => {
        const dir = readerHome('acl-sshold-');
        const { added, checked } = await addAndCheck(dir, make(dir));
        expect(added).toMatch(why);
        expect(added).toContain('above the first Host or Match line');
        expect(checked).toBe(added);
      });
    }
  });

  describe('nothing said for a block in this release\'s layout', () => {
    const cases: Record<string, (dir: string) => string> = {
      'alone': (dir) => current(dir, 'runner.example'),
      'below another runner\'s, with the owner\'s lines after both': (dir) => `${current(dir, 'second.example')}${current(dir, 'runner.example')}Host *\n    IdentitiesOnly no\n`,
      'with a line of the owner\'s added in it': (dir) => current(dir, 'runner.example').replace('    IdentitiesOnly yes\n', '    IdentitiesOnly yes\n    ServerAliveInterval 9\n'),
      'below a Host of the owner\'s that does not match it': (dir) => `Host mine other.example\n    User me\n${current(dir, 'runner.example')}`,
      'below a Host whose match for it is taken back with !': (dir) => `Host * !runner.example\n    IdentitiesOnly no\n${current(dir, 'runner.example')}`,
      'below comments and blank lines': (dir) => `# my ssh settings\n\n  # more\n${current(dir, 'runner.example')}`,
      'a line of the owner\'s between its end line and "Host *", read for that runner only': (dir) => current(dir, 'runner.example').replace(`${END}\n`, `${END}\n    ForwardAgent yes\n`),
      // A Port or User line the advice says to keep, if relied on (release review A1).
      'at the top with a Port and a User line in it': (dir) => current(dir, 'runner.example').replace('    IdentitiesOnly yes\n', '    User bob\n    Port 2222\n    IdentitiesOnly yes\n'),
    };
    for (const [name, make] of Object.entries(cases)) {
      it(name, async () => {
        const dir = readerHome('acl-sshold-');
        expect(await addAndCheck(dir, make(dir), 'ssh://runner.example').then((r) => r.checked)).toBeUndefined();
      });
    }
    // Release review A1: the advice, followed, has to clear what it said.
    describe('a config fixed by hand', () => {
      /** The owner's config with an old block below their Host *, as before v2.171.0. */
      const old = (dir: string) => `ServerAliveInterval 42\nHost *\n    IdentitiesOnly no\n${older(dir, 'runner.example', { user: 'bob', port: '2222' })}\nHost mine\n    User me\n`;
      /** What the advice says: the marked block's lines, User and Port kept, moved together to the top with a line "Host *" after them; no end comment. */
      const asAdvised = (text: string, hosts: string[], together = false) => {
        const lines = text.split('\n');
        const moved: string[][] = [];
        for (const host of hosts) {
          const at = lines.indexOf(`# agentclaw-runner: ${host}`);
          let end = at + 2;
          while (end < lines.length && /^ {4}(User|Port|IdentityFile|IdentitiesOnly|StrictHostKeyChecking) /.test(lines[end]!)) end++;
          moved.push(lines.splice(at, end - at));
        }
        return (together ? [...moved.flat(), 'Host *'] : moved.flatMap((b) => [...b, 'Host *'])).concat(lines).join('\n');
      };
      const quiet = async (dir: string, text: string, hosts: string[]) => {
        const advice = await addAndCheck(dir, text, `ssh://${hosts[0]}`);
        expect(advice).toEqual({ added: undefined, checked: undefined });
        for (const h of hosts.slice(1)) expect(await checkSshConfigBlock(`ssh://${h}`, { sshDir: dir }), h).toBeUndefined();
      };

      it('as the advice says, its User and Port kept: nothing said, and ssh reads the runner\'s settings first', async () => {
        const dir = readerHome('acl-sshold-');
        writeFileSync(join(dir, 'config'), old(dir));
        expect(await checkSshConfigBlock('ssh://runner.example', { sshDir: dir })).toMatch(/a "Host \*" of yours above it/); // before the fix by hand
        const fixed = asAdvised(old(dir), ['runner.example']);
        expect(fixed.startsWith('# agentclaw-runner: runner.example\nHost runner.example\n    User bob\n    Port 2222\n')).toBe(true);
        writeFileSync(join(dir, 'config'), fixed);
        const runner = sshResolve(join(dir, 'config'), 'runner.example');
        if (runner) expect(runner).toMatch(/^identitiesonly yes$[^]*^port 2222$|^port 2222$[^]*^identitiesonly yes$/m);
        await quiet(dir, fixed, ['runner.example']);
      });

      it('as main\'s v2.171.0 playbook said: the block cut to the next blank line, pasted at the top, a Host * after it, its Port and User dropped', async () => {
        const dir = readerHome('acl-sshold-');
        const lines = old(dir).split('\n');
        const at = lines.indexOf('# agentclaw-runner: runner.example');
        let end = at;
        while (end < lines.length && lines[end] !== '') end++;
        const block = lines.splice(at, end - at).filter((l) => !/^\s*(Port|User) /.test(l));
        await quiet(dir, [...block, 'Host *', ...lines].join('\n'), ['runner.example']);
      });

      it('two runners\' blocks, each with its Host *, or both with one after them', async () => {
        for (const together of [false, true]) {
          const dir = readerHome('acl-sshold-');
          const text = `Host *\n    IdentitiesOnly no\n${older(dir, 'runner.example', { port: '2222' })}${older(dir, 'second.example', { user: 'bob' })}`;
          await quiet(dir, asAdvised(text, ['runner.example', 'second.example'], together), ['runner.example', 'second.example']);
        }
      });
    });

    it('no block for it at all, on a Check (an Add writes one)', async () => {
      const dir = readerHome('acl-sshold-');
      const text = current(dir, 'second.example') + older(dir, 'third.example', { port: '2222' });
      writeFileSync(join(dir, 'config'), text);
      expect(await checkSshConfigBlock('ssh://runner.example', { sshDir: dir })).toBeUndefined();
      expect(readFileSync(join(dir, 'config'), 'utf8')).toBe(text);
    });
    it('what Add writes for two runners, each Checked', async () => {
      const dir = readerHome('acl-sshold-');
      writeFileSync(join(dir, 'config'), 'Host *\n    IdentitiesOnly no\n');
      expect(await ensureSshConfigBlock('ssh://bob@runner.example:2222', { sshDir: dir })).toBeUndefined();
      expect(await ensureSshConfigBlock('ssh://second.example', { sshDir: dir })).toBeUndefined();
      for (const h of ['runner.example', 'second.example']) expect(await checkSshConfigBlock(`ssh://${h}`, { sshDir: dir })).toBeUndefined();
    });
  });

  it('Check reads only: with no config it makes none; one it cannot read is said, not taken for no block', async () => {
    const dir = join(readerHome('acl-sshold-'), 'no-ssh-here');
    expect(await checkSshConfigBlock('ssh://runner.example', { sshDir: dir })).toBeUndefined();
    expect(existsSync(dir)).toBe(false);
    expect(await checkSshConfigBlock('tcp://runner.example:2376', { sshDir: dir })).toBeUndefined();
    if (process.getuid?.() === 0) return; // root reads anything
    const locked = readerHome('acl-sshold-');
    writeFileSync(join(locked, 'config'), current(locked, 'runner.example'), { mode: 0o200 });
    expect(await checkSshConfigBlock('ssh://runner.example', { sshDir: locked })).toMatch(new RegExp(`^Could not read ${escapeRegExp(join(locked, 'config'))} to check the ssh block for runner\\.example: .*EACCES`));
  });
});

describe('runnerSetupSnippet', () => {
  it('authorizes the key idempotently and fixes PATH for non-interactive ssh', () => {
    const s = runnerSetupSnippet('ssh-ed25519 AAAA test-key');
    expect(s).toContain("k='ssh-ed25519 AAAA test-key'");
    expect(s).toContain('grep -qxF "$k"'); // a whole line: no duplicates, and a glued-on key is not "there"
    expect(s).toContain('authorized_keys');
    expect(s).toContain('/usr/local/bin'); // the macOS docker-not-found fix
    expect(s).toContain('command -v docker'); // self-check at the end
  });
});

describe('runnerSetupSnippet on a runner (in a sandbox: a temp HOME, a PATH of shims, and a docker that only notes its calls)', () => {
  const sandbox = () => {
    const home = readerHome('acl-runnerhome-');
    mkdirSync(join(home, 'bin'));
    for (const c of ['mkdir', 'chmod', 'grep', 'cat', 'rm', 'cp', 'mv', 'tail', 'awk']) {
      const at = ['/usr/bin', '/bin'].map((d) => join(d, c)).find((f) => existsSync(f));
      if (at) symlinkSync(at, join(home, 'bin', c));
    }
    // The snippet's last line asks docker for its version: only this answers, and it reaches no daemon.
    writeFileSync(join(home, 'bin', 'docker'), `#!/bin/sh\nprintf '%s\\n' "$*" >> ${shellWord(join(home, 'docker-calls'))}\nexit 1\n`, { mode: 0o755 });
    return { home, env: { HOME: home, PATH: pathEntry(join(home, 'bin')) } };
  };
  // zsh wherever it is: a Mac's default, and not on every machine this runs on.
  const zsh = spawnSync('sh', ['-c', 'command -v zsh'], { encoding: 'utf8' }).stdout.trim();
  const shells = ['/bin/bash', zsh || '/bin/zsh', '/bin/sh'].filter((sh) => existsSync(sh));
  /**
   * The snippet as pasted on the runner, as a shell that refuses to overwrite
   * files with > (set -o noclobber). zsh starts without its startup files
   * (-f): the ~/.zshenv an earlier paste wrote put /usr/local/bin and
   * /opt/homebrew/bin ahead of the shims, where a real docker reaches this
   * machine's daemon. PATH is set again inside the child, to the shims alone.
   */
  const pasteSnippet = (sh: string, env: NodeJS.ProcessEnv, key = 'ssh-ed25519 AAAA test-key') =>
    spawnSync(sh, [...(sh.endsWith('zsh') ? ['-f'] : []), '-c', `PATH=${shellWord(env.PATH!)}; export PATH\nset -o noclobber\n${runnerSetupSnippet(key)}`], { env, encoding: 'utf8' });

  it('asks only the docker of the sandbox, in every shell, whatever a paste before it wrote', () => {
    for (const sh of shells) {
      const { home, env } = sandbox();
      for (let i = 0; i < 2; i++) expect(pasteSnippet(sh, env).status, sh).toBe(0);
      expect(readFileSync(join(home, 'docker-calls'), 'utf8'), sh).toBe("version --format docker OK — server {{.Server.Version}}\n".repeat(2));
    }
  });

  describe('authorized_keys (HB-0434)', () => {
    const NEW = 'ssh-ed25519 AAAAnew agentclaw control-plane -> runner';
    const paste = (sh: string, env: NodeJS.ProcessEnv) => pasteSnippet(sh, env, NEW);
    const keys = (home: string, text?: string) => {
      const f = join(home, '.ssh', 'authorized_keys');
      if (text !== undefined) { mkdirSync(join(home, '.ssh'), { recursive: true }); writeFileSync(f, text); }
      return readFileSync(f, 'utf8');
    };
    it('a last line with no newline stays whole, the key on its own line; a second paste changes nothing', () => {
      for (const sh of shells) {
        const { home, env } = sandbox();
        keys(home, 'ssh-ed25519 AAAAold someone-at-laptop');
        for (let i = 0; i < 2; i++) expect(paste(sh, env).status, sh).toBe(0);
        expect(keys(home), sh).toBe(`ssh-ed25519 AAAAold someone-at-laptop\n${NEW}\n`);
        expect(statSync(join(home, '.ssh', 'authorized_keys')).mode & 0o777, sh).toBe(0o600);
      }
    });
    it('a key an earlier paste glued on is split off, keeping both, and pasting again now repairs it', () => {
      for (const sh of shells) {
        const { home, env } = sandbox();
        keys(home, `ssh-ed25519 AAAAold someone-at-laptop${NEW}\nssh-ed25519 AAAAother x\n`);
        expect(paste(sh, env).status, sh).toBe(0);
        expect(keys(home), sh).toBe(`ssh-ed25519 AAAAold someone-at-laptop\n${NEW}\nssh-ed25519 AAAAother x\n`);
        expect(readdirSync(join(home, '.ssh')).filter((f) => f.includes('agentclaw-new')), sh).toEqual([]);
      }
    });
    it('a file this user cannot read: said so plainly, not one byte written, its mode kept; once readable a paste works', () => {
      if (process.getuid?.() === 0) return; // root reads everything
      for (const sh of shells) {
        for (const text of ['ssh-rsa AAAAold someone-at-laptop', `ssh-rsa AAAAold someone-at-laptop\n${NEW}\n`]) {
          const { home, env } = sandbox();
          keys(home, text);
          const f = join(home, '.ssh', 'authorized_keys');
          chmodSync(f, 0o200);
          const r = paste(sh, env);
          expect(r.status, sh).toBe(0);
          expect(r.stdout + r.stderr, sh).toMatch(/WARNING: could not read .*authorized_keys, so the key was not added/);
          expect(statSync(f).mode & 0o777, sh).toBe(0o200);
          chmodSync(f, 0o600);
          expect(readFileSync(f, 'utf8'), sh).toBe(text);
          // Made readable, the same paste does what it does for any file.
          expect(paste(sh, env).status, sh).toBe(0);
          expect(keys(home), sh).toBe(text.endsWith('\n') ? text : `${text}\n${NEW}\n`);
        }
      }
    });
    describe('a line that has the key any other way is the owner\'s: left to the byte, nothing added', () => {
      const BLOB = 'ssh-ed25519 AAAAnew';
      const MINE = 'ssh-rsa AAAAmine someone-at-laptop';
      const cases: Record<string, string> = {
        'from= options': `from="10.0.0.1" ${NEW}\n`,
        'from= options, no final newline': `${MINE}\nfrom="10.0.0.1" ${NEW}`,
        'restrict,command= options': `restrict,command="/usr/bin/docker system dial-stdio" ${NEW}\n`,
        'a command that itself looks like a key': `command="ssh-rsa AAAAquoted c" ${NEW}\n`,
        'options with no key of their own, run into it': `from="10.0.0.1"${NEW}\n`,
        'options, the key under another comment': `from="10.0.0.1" ${BLOB} the owner's own name\n`,
        'options, the key with no comment': `from="10.0.0.1" ${BLOB}\n`,
        'disabled by a comment': `# disabled by owner: ${NEW}\n`,
        'disabled, no space': `#${NEW}\n`,
        'disabled, a comment that names a key first': `# ${MINE}${NEW}\n`,
        'a longer comment': `${NEW} and more\n`,
        'a longer comment, run on': `${NEW}-and-more\n`,
        'another comment': `${BLOB} the owner's own name\n`,
        'CRLF endings': `${MINE}\r\n${NEW}\r\n`,
        'a later key run onto it (the key itself is read)': `${NEW}ssh-ed25519 AAAAlater y\n`,
        'a space before it, not a glue': `${MINE} ${NEW}\n`,
        'limited on one line, glued on another: the limit stands': `from="10.0.0.1" ${NEW}\n${MINE}${NEW}\n`,
      };
      for (const [name, text] of Object.entries(cases)) {
        it(name, () => {
          for (const sh of shells) {
            const { home, env } = sandbox();
            keys(home, text);
            for (let i = 0; i < 2; i++) {
              const r = paste(sh, env);
              expect(r.status, `${sh}: ${r.stderr}`).toBe(0);
              expect(keys(home), sh).toBe(text);
              expect(r.stdout, sh).toContain('this key is already in');
            }
            expect(readdirSync(join(home, '.ssh')).filter((f) => f.includes('agentclaw-new')), sh).toEqual([]);
          }
        });
      }
    });
    describe('a true glue, in every shell', () => {
      const glues: Record<string, string> = {
        'an earlier key with a comment': 'ssh-ed25519 AAAAold someone-at-laptop',
        'an earlier key with no comment': 'ssh-ed25519 AAAAold',
        'an earlier key with options, which stay on it': 'from="10.0.0.2",command="echo hi there" ssh-rsa AAAAold+/= c',
      };
      for (const [name, old] of Object.entries(glues)) {
        it(name, () => {
          for (const sh of shells) {
            const { home, env } = sandbox();
            keys(home, `# mine\n${old}${NEW}\nssh-rsa AAAAother y\n`);
            const r = paste(sh, env);
            expect(r.status, `${sh}: ${r.stderr}`).toBe(0);
            expect(keys(home), sh).toBe(`# mine\n${old}\n${NEW}\nssh-rsa AAAAother y\n`);
            expect(r.stdout, sh).not.toContain('this key is already in');
            expect(paste(sh, env).status, sh).toBe(0);
            expect(keys(home), sh).toBe(`# mine\n${old}\n${NEW}\nssh-rsa AAAAother y\n`);
          }
        });
      }
      it('the other lines keep their CRLF, and each glue in the file is split', () => {
        const { home, env } = sandbox();
        keys(home, `ssh-rsa AAAAa c\r\nssh-rsa AAAAb d${NEW}\nssh-rsa AAAAe f${NEW}\n`);
        expect(paste(shells[0]!, env).status).toBe(0);
        expect(keys(home)).toBe(`ssh-rsa AAAAa c\r\nssh-rsa AAAAb d\n${NEW}\nssh-rsa AAAAe f\n${NEW}\n`);
      });
    });
    describe('the write-back of a repair', () => {
      const GLUED = `ssh-ed25519 AAAAold x${NEW}\nssh-rsa AAAAother y\n`, SPLIT = `ssh-ed25519 AAAAold x\n${NEW}\nssh-rsa AAAAother y\n`;
      const COPY = 'authorized_keys.agentclaw-new';
      it('failing cuts the file short: the whole text stays beside it, it is said, and the next paste does not overwrite it', () => {
        for (const sh of shells) {
          const { home, env } = sandbox();
          keys(home, GLUED);
          // A disk that fills between the copy and the write: `>|` has already emptied the file.
          rmSync(join(home, 'bin', 'cat'));
          writeFileSync(join(home, 'bin', 'cat'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
          const r = paste(sh, env);
          expect(r.stdout, sh).toContain(`could not write ${home}/.ssh/authorized_keys; if it is now cut short, its whole text is in ${home}/.ssh/${COPY}`);
          expect(keys(home), sh).toBe('');
          expect(readFileSync(join(home, '.ssh', COPY), 'utf8'), sh).toBe(SPLIT);
          const again = paste(sh, env);
          expect(again.stdout, sh).toContain(`${home}/.ssh/${COPY} is left from an earlier try`);
          expect(readFileSync(join(home, '.ssh', COPY), 'utf8'), sh).toBe(SPLIT);
          expect(keys(home), sh).toBe('');
        }
      });
      it('the copy that cannot be written leaves the file as it was', () => {
        const { home, env } = sandbox();
        keys(home, GLUED);
        const awk = readlinkSync(join(home, 'bin', 'awk'));
        rmSync(join(home, 'bin', 'awk'));
        writeFileSync(join(home, 'bin', 'awk'), `#!/bin/sh\ncase "$*" in *m=fix*) echo half; exit 1 ;; esac\nexec ${shellWord(awk)} "$@"\n`, { mode: 0o755 });
        const r = paste(shells[0]!, env);
        expect(r.stdout).toContain(`could not write ${home}/.ssh/${COPY}, so ${home}/.ssh/authorized_keys was left as it was`);
        expect(keys(home)).toBe(GLUED);
        expect(existsSync(join(home, '.ssh', COPY))).toBe(false);
      });
      it('a read-only file is said, and no copy is left', () => {
        if (process.getuid?.() === 0) return;
        const { home, env } = sandbox();
        keys(home, GLUED);
        chmodSync(join(home, '.ssh', 'authorized_keys'), 0o400);
        const r = paste(shells[0]!, env);
        expect(r.stdout).toContain('it is read-only');
        expect(readFileSync(join(home, '.ssh', 'authorized_keys'), 'utf8')).toBe(GLUED);
        expect(existsSync(join(home, '.ssh', COPY))).toBe(false);
      });
    });
    it('a different key that only starts the same is not this one', () => {
      const { home, env } = sandbox();
      keys(home, 'ssh-ed25519 AAAAnewer agentclaw control-plane -> runner\n');
      expect(paste(shells[0]!, env).status).toBe(0);
      expect(keys(home)).toBe(`ssh-ed25519 AAAAnewer agentclaw control-plane -> runner\n${NEW}\n`);
    });
    it('a comment with bytes that are not UTF-8 is read as it is', () => {
      const { home, env } = sandbox();
      mkdirSync(join(home, '.ssh'));
      const f = join(home, '.ssh', 'authorized_keys');
      const text = Buffer.concat([Buffer.from('ssh-rsa AAAAold caf'), Buffer.from([0xe9]), Buffer.from(`${NEW}\n`)]);
      writeFileSync(f, text);
      expect(paste(shells[0]!, env).status).toBe(0);
      expect(readFileSync(f)).toEqual(Buffer.concat([Buffer.from('ssh-rsa AAAAold caf'), Buffer.from([0xe9]), Buffer.from(`\n${NEW}\n`)]));
    });
    it('a line already whole, and a file with a final newline or none yet, are left as they are', () => {
      const { home, env } = sandbox();
      expect(paste(shells[0]!, env).status).toBe(0);
      expect(keys(home)).toBe(`${NEW}\n`);
      keys(home, `ssh-ed25519 AAAAold x\n${NEW}\nssh-ed25519 AAAAmore y\n`);
      expect(paste(shells[0]!, env).status).toBe(0);
      expect(keys(home)).toBe(`ssh-ed25519 AAAAold x\n${NEW}\nssh-ed25519 AAAAmore y\n`);
    });
    it('a symlinked file stays a symlink', () => {
      const { home, env } = sandbox();
      mkdirSync(join(home, '.ssh'));
      writeFileSync(join(home, 'dot-keys'), `ssh-ed25519 AAAAold x${NEW}`);
      symlinkSync(join(home, 'dot-keys'), join(home, '.ssh', 'authorized_keys'));
      expect(paste(shells[0]!, env).status).toBe(0);
      expect(lstatSync(join(home, '.ssh', 'authorized_keys')).isSymbolicLink()).toBe(true);
      expect(readFileSync(join(home, 'dot-keys'), 'utf8')).toBe(`ssh-ed25519 AAAAold x\n${NEW}\n`);
    });
  });

  it('puts the PATH line above a ~/.bashrc that returns early for non-interactive shells (HB-0315)', () => {
    for (const sh of shells) {
      const { home, env } = sandbox();
      const guard = 'case $- in *i*) ;; *) return;; esac\nalias ll="ls -l"\n';
      writeFileSync(join(home, 'dotfiles-bashrc'), guard, { mode: 0o640 });
      symlinkSync(join(home, 'dotfiles-bashrc'), join(home, '.bashrc'));
      for (let i = 0; i < 2; i++) { // twice: idempotent
        const r = pasteSnippet(sh, env);
        expect(r.status, `${sh}: ${r.stderr}`).toBe(0);
        expect(r.stdout).toContain('docker not found');
      }
      const rc = readFileSync(join(home, '.bashrc'), 'utf8');
      expect(rc.match(/agentclaw: docker on PATH/g), sh).toHaveLength(1);
      expect(rc.endsWith(guard), sh).toBe(true); // the person's own lines, whole, after ours
      expect(lstatSync(join(home, '.bashrc')).isSymbolicLink(), sh).toBe(true);
      expect(statSync(join(home, 'dotfiles-bashrc')).mode & 0o777).toBe(0o640);
      expect(readdirSync(home).filter((f) => f.includes('agentclaw-new'))).toEqual([]);
      // What a non-interactive ssh command's bash makes of it.
      const after = spawnSync('/bin/bash', ['--noprofile', '--norc', '-c', '. "$HOME/.bashrc"; printf "%s" "$PATH"'], { env, encoding: 'utf8' });
      expect(after.stdout, sh).toContain('/usr/local/bin');
      // A missing ~/.zshenv is made, holding just the line.
      expect(readFileSync(join(home, '.zshenv'), 'utf8')).toContain('export PATH="/usr/local/bin:/opt/homebrew/bin:$PATH"');
      expect(readFileSync(join(home, '.ssh', 'authorized_keys'), 'utf8')).toBe('ssh-ed25519 AAAA test-key\n');
    }
  });

  it('replaces a plain ~/.bashrc whole (its mode kept), and leaves one it cannot rewrite as it was, saying so', () => {
    const run = (sh: string, env: NodeJS.ProcessEnv) => pasteSnippet(sh, env);
    const guard = '[ -z "$PS1" ] && return\nalias ll="ls -l"\n';
    for (const sh of shells) {
      const { home, env } = sandbox();
      writeFileSync(join(home, '.bashrc'), guard, { mode: 0o640 });
      expect(run(sh, env).status, sh).toBe(0);
      const rc = readFileSync(join(home, '.bashrc'), 'utf8');
      expect(rc.startsWith('# agentclaw: docker on PATH'), sh).toBe(true);
      expect(rc.endsWith(guard), sh).toBe(true);
      expect(statSync(join(home, '.bashrc')).mode & 0o777, sh).toBe(0o640);
      expect(readdirSync(home).filter((f) => f.includes('agentclaw-new')), sh).toEqual([]);
      if (process.getuid?.() === 0) continue; // root reads and writes anything
      // One it cannot read: never replaced by the PATH line alone.
      const { home: h2, env: e2 } = sandbox();
      writeFileSync(join(h2, '.bashrc'), guard, { mode: 0o200 });
      const r2 = run(sh, e2);
      expect(r2.stdout, sh).toContain(`could not add docker's PATH line to ${h2}/.bashrc`);
      chmodSync(join(h2, '.bashrc'), 0o600);
      expect(readFileSync(join(h2, '.bashrc'), 'utf8'), sh).toBe(guard);
      expect(readdirSync(h2).filter((f) => f.includes('agentclaw-new')), sh).toEqual([]);
      // A symlink into a store it cannot write (home-manager): left whole, said, no litter.
      const { home: h3, env: e3 } = sandbox();
      writeFileSync(join(h3, 'store-bashrc'), guard, { mode: 0o444 });
      symlinkSync(join(h3, 'store-bashrc'), join(h3, '.bashrc'));
      const r3 = run(sh, e3);
      expect(r3.stdout, sh).toContain('it is read-only');
      expect(readFileSync(join(h3, 'store-bashrc'), 'utf8'), sh).toBe(guard);
      expect(lstatSync(join(h3, '.bashrc')).isSymbolicLink(), sh).toBe(true);
      expect(readdirSync(h3).filter((f) => f.includes('agentclaw-new')), sh).toEqual([]);
    }
  });

  describe('a ~/.bashrc with docker\'s PATH line below its start, as a paste before v2.171.0 left it: a NOTE, never rewritten (HB-0371)', () => {
    const MARK = '# agentclaw: docker on PATH for non-interactive ssh';
    const LINE = 'export PATH="/usr/local/bin:/opt/homebrew/bin:$PATH"';
    const GUARD = 'case $- in *i*) ;; *) return;; esac\nalias ll="ls -l"\n';
    /** A paste on a ~/.bashrc holding `text`: what it printed, and that the file is as it was (the same bytes, inode, time and mode), with nothing left beside it. */
    const pasteOn = (sh: string, text: string) => {
      const { home, env } = sandbox();
      const rc = join(home, '.bashrc');
      writeFileSync(rc, text, { mode: 0o640 });
      utimesSync(rc, new Date(2000, 0, 1), new Date(2000, 0, 1));
      const was = statSync(rc);
      const r = pasteSnippet(sh, env);
      expect(r.status, `${sh}: ${r.stderr}`).toBe(0);
      expect(readFileSync(rc, 'utf8'), sh).toBe(text);
      const now = statSync(rc);
      expect([now.ino, now.mtimeMs, now.mode], sh).toEqual([was.ino, was.mtimeMs, was.mode]);
      expect(readdirSync(home).filter((f) => f.includes('agentclaw-new')), sh).toEqual([]);
      return { out: r.stdout, home };
    };

    const cases: Record<string, string> = {
      'appended below a guard that returns for a shell ssh starts': `${GUARD}\n${MARK}\n${LINE}\n`,
      'inside an if of the owner\'s': `if [ -d ~/bin ]; then\n  ${MARK}\n  ${LINE}\nfi\n`,
      'at the top, and once more below': `${MARK}\n${LINE}\n\n${GUARD}\n${MARK}\n${LINE}\n`,
      'its comment at the top, its export line not under it': `${MARK}\nalias ll="ls -l"\n${LINE}\n`,
      'in a here-document of the owner\'s': `cat <<'X' > /dev/null\n${MARK}\n${LINE}\nX\n`,
    };
    for (const [name, text] of Object.entries(cases)) {
      it(name, () => {
        for (const sh of shells) {
          const { out, home } = pasteOn(sh, text);
          expect(out, sh).toContain(`NOTE: docker's PATH line is in ${home}/.bashrc, but not at its start`);
          for (const words of [`"${MARK}"`, `"${LINE}"`, 'to the very top', 'outside any if or function', 'check that block still makes sense without them', 'Nothing was changed'])
            expect(out, sh).toContain(words);
          expect(out, sh).not.toMatch(/\bcut\b/);
        }
      });
    }

    it('nothing said for the line at the top, as a paste writes it, or for a ~/.zshenv with the line anywhere', () => {
      for (const sh of shells) {
        expect(pasteOn(sh, `${MARK}\n${LINE}\n\n${GUARD}`).out, sh).not.toContain('NOTE');
        // zsh reads all of ~/.zshenv, for every shell: below its start the line still runs.
        const { home, env } = sandbox();
        const zshenv = `export EDITOR=vi\n\n${MARK}\n${LINE}\n`;
        writeFileSync(join(home, '.zshenv'), zshenv);
        const r = pasteSnippet(sh, env);
        expect(r.stdout, sh).not.toContain('NOTE');
        expect(readFileSync(join(home, '.zshenv'), 'utf8'), sh).toBe(zshenv);
        // And a paste again on what the first wrote says nothing either.
        expect(pasteSnippet(sh, env).stdout, sh).not.toContain('NOTE');
      }
    });
  });
});

describe('installRuntimeImage', () => {
  /** The private name the image checked is copied under, here and there (imageInstalls.ts installStage). */
  const STAGE = 'hatchabot-runtime-check:0f9a1c2e-5b7d-4e3a-9c1f-2a4b6d8e0c13';
  /** A docker on both sides; both say they run on the same CPU unless the script answers `info` itself. */
  const stub = (script: string, sameCpu = true) => {
    const dir = readerHome('acl-imgdocker-');
    const bin = join(dir, 'docker');
    const cpu = sameCpu ? 'if [ "$1" = info ] || { [ "$1" = -H ] && [ "$3" = info ]; }; then echo x86_64; exit 0; fi\nif [ "$1" = image ] && [ "$2" = inspect ]; then echo amd64; exit 0; fi\n' : '';
    writeFileSync(bin, `#!/usr/bin/env bash\n${cpu}${script}`, { mode: 0o755 });
    return bin;
  };

  it('pipes save into load and reports success', async () => {
    const docker = stub(`
if [ "$1" = save ]; then echo image-bytes; exit 0; fi
cat > /dev/null; exit 0  # -H … load: consume stdin
`);
    const res = await installRuntimeImage('ssh://r@x', { stage: STAGE, docker });
    expect(res).toEqual({ ok: true });
  });

  it('writes only the stage: one name saved here, the published image named the stage there or the stage built on it, never the name it is installed as; a bare repository or a digest is not copied (HB-2032)', async () => {
    /** A docker on both sides that logs its calls; `cpu` the runner's (this machine's image is amd64). */
    const logged = (cpu: string, extra = '') => {
      const dir = readerHome('acl-imgstage-');
      const docker = stub(`
echo "$*" >> ${shellWord(join(dir, 'calls'))}
if [ "$1" = image ] && [ "$2" = inspect ]; then echo amd64; exit 0; fi
if [ "$1" = -H ] && [ "$3" = info ]; then echo ${cpu}; exit 0; fi
if [ "$3" = image ] && [ "$4" = inspect ]; then echo 2026.9.8; exit 0; fi
${extra}
if [ "$1" = save ]; then echo image-bytes; exit 0; fi
cat > /dev/null; exit 0
`, false);
      return { docker, calls: () => readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n') };
    };
    // A bare HATCHABOT_IMAGE: `docker save hatchabot-runtime` took every tag of it.
    const same = logged('x86_64');
    expect(await installRuntimeImage('ssh://r@x', { docker: same.docker, stage: STAGE, image: 'hatchabot-runtime' })).toEqual({ ok: true });
    expect(same.calls().filter((c) => /^save /.test(c))).toEqual([`save ${STAGE}`]);
    expect(same.calls().filter((c) => /hatchabot-runtime(:latest)?( |$)/.test(c))).toEqual([]);
    // Not one tagged name: refused before any docker save, so no load replaces tags there.
    for (const name of ['hatchabot-runtime', 'registry.example.org:5000/house/runtime', `registry.example.org/runtime@sha256:${'f'.repeat(64)}`]) {
      const odd = logged('x86_64');
      const r = await installRuntimeImage('ssh://r@x', { docker: odd.docker, stage: name });
      expect(r, name).toEqual({ ok: false, error: `${name} is not one tagged name, so nothing was copied: a repository with no tag would copy every tag of it.` });
      expect(odd.calls().filter((c) => /^save |load$/.test(c)), name).toEqual([]);
    }
    // Another CPU: the published image named the stage there, or the stage built on it; the runner's name is never written.
    const published = { ref: 'registry.example.org/runtime:2026.9.8', openclawVersion: '2026.9.8' };
    const pulled = logged('aarch64');
    expect(await installRuntimeImage('ssh://r@x', { docker: pulled.docker, stage: STAGE, image: 'hatchabot-runtime', published })).toEqual({ ok: true, pulled: published.ref });
    expect(pulled.calls().filter((c) => / (tag|build) /.test(c))).toEqual([`-H ssh://r@x tag ${published.ref} ${STAGE}`]);
    const built = logged('aarch64', 'if [ "$3" = build ]; then exit 0; fi');
    expect(await installRuntimeImage('ssh://r@x', { docker: built.docker, stage: STAGE, image: 'hatchabot-runtime', published, extraPackages: ['jq'] })).toEqual({ ok: true, pulled: published.ref });
    expect(built.calls().filter((c) => / (tag|build) /.test(c))).toEqual([expect.stringMatching(new RegExp(`^-H ssh://r@x build -t ${escapeRegExp(STAGE)} `))]);
    for (const c of [...pulled.calls(), ...built.calls()]) expect(c).not.toMatch(/hatchabot-runtime(:latest)?( |$)/);
  });

  it('reports the receiving side failing', async () => {
    const docker = stub(`
if [ "$1" = save ]; then echo image-bytes; exit 0; fi
cat > /dev/null; echo 'no space left' >&2; exit 1
`);
    const res = await installRuntimeImage('ssh://r@x', { stage: STAGE, docker });
    expect(res.ok).toBe(false);
    expect(res.error).toContain('no space left');
  });

  it('a receiver that fails early takes the sender with it (no docker save left blocked on its pipe, audit 2026-10-22)', async () => {
    const pidFile = join(readerHome('acl-imgpid-'), 'save.pid');
    const docker = stub(`
if [ "$1" = save ]; then echo $$ > ${shellWord(pidFile)}; echo start; exec sleep 30; fi
echo 'load refused' >&2; exit 1
`);
    const res = await installRuntimeImage('ssh://r@x', { stage: STAGE, docker, stallMs: 10_000 });
    expect(res.ok).toBe(false);
    expect(res.error).toContain('load refused');
    // Killed before it wrote its pid is gone too; otherwise its pid must be.
    const { readFileSync } = await import('node:fs');
    const pid = () => { try { return Number(readFileSync(pidFile, 'utf8')) || 0; } catch { return 0; } };
    const alive = () => { const p = pid(); if (!p) return false; try { process.kill(p, 0); return true; } catch { return false; } };
    for (let i = 0; i < 120 && alive(); i++) await new Promise((r) => setTimeout(r, 25));
    expect(alive()).toBe(false);
  });

  it('sends it compressed (docker load reads gzip) and reports how far it has come', async () => {
    const dir = readerHome('acl-imgcopy-');
    const got = join(dir, 'received.gz');
    const docker = stub(`
if [ "$1" = save ]; then head -c 300000 /dev/zero; exit 0; fi
cat > ${shellWord(got)}; exit 0
`);
    const seen: number[] = [];
    const res = await installRuntimeImage('ssh://r@x', { stage: STAGE, docker, total: 300000, onProgress: (p) => seen.push(p.bytes) });
    expect(res).toEqual({ ok: true });
    expect(seen.at(-1)).toBe(300000);
    const { gunzipSync } = await import('node:zlib');
    const { readFileSync } = await import('node:fs');
    const body = readFileSync(got);
    expect(body.length).toBeLessThan(300000 / 10); // zeros compress: it went over gzipped
    expect(gunzipSync(body).length).toBe(300000);
  });

  it('a copy that stops moving is stopped (not a fixed ceiling: a slow copy that moves goes on)', async () => {
    const docker = stub(`
if [ "$1" = save ]; then echo start; sleep 30; exit 0; fi
cat > /dev/null; exit 0
`);
    const res = await installRuntimeImage('ssh://r@x', { stage: STAGE, docker, stallMs: 300 });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/stopped moving/);
  });

  it('a receiver that has loaded it before the sender closes is a good copy, not a failed one (HB-0319)', async () => {
    const dir = readerHome('acl-imgorder-');
    const docker = join(dir, 'docker');
    const loadPid = join(dir, 'load.pid');
    // The sender closes its output, then exits only once the receiver is gone (its pid no longer there: exited, and
    // reaped by the copy, which has seen it close); the receiver exits 0 at the end of its input. Was: the sender
    // exited 700 or 300 ms after closing, and a receiver whose Node took longer than that to start on a busy machine
    // was killed by the sender's exit instead, "exit 5/null" (HB-1160).
    writeFileSync(docker, `#!${process.execPath}
const fs = require('fs'); const a = process.argv.slice(2);
const gone = () => { const pid = Number((() => { try { return fs.readFileSync(${JSON.stringify(loadPid)}, 'utf8'); } catch { return ''; } })());
  if (!pid) return false; try { process.kill(pid, 0); return false; } catch (e) { return e.code === 'ESRCH'; } };
if (a.includes('info')) console.log('x86_64');
else if (a.includes('inspect')) console.log('amd64');
else if (a.includes('save')) { fs.writeSync(1, 'image-bytes'); fs.closeSync(1); const exit = () => (gone() ? process.exit(0) : setTimeout(exit, 10)); exit(); }
else if (a.includes('load')) { fs.writeFileSync(${JSON.stringify(loadPid)}, String(process.pid)); process.stdin.resume(); process.stdin.on('end', () => process.exit(0)); }
else process.exit(2);
`, { mode: 0o755 });
    expect(await installRuntimeImage('ssh://r@x', { stage: STAGE, docker, stallMs: 10_000 })).toEqual({ ok: true });
    // The sender failing after the receiver loaded is still a failure, with its exit code.
    rmSync(loadPid);
    writeFileSync(docker, readFileSync(docker, 'utf8').replace('process.exit(0) : setTimeout', 'process.exit(5) : setTimeout'));
    expect(await installRuntimeImage('ssh://r@x', { stage: STAGE, docker, stallMs: 10_000 })).toEqual({ ok: false, error: 'exit 5/0' });
  });

  it('a runner unpacking the last layers after the image is all sent is not "stalled" (2026-10-09)', async () => {
    const docker = stub(`
if [ "$1" = save ]; then echo image-bytes; exit 0; fi
cat > /dev/null; sleep 1; exit 0  # load: still unpacking after save ended
`);
    const res = await installRuntimeImage('ssh://r@x', { stage: STAGE, docker, stallMs: 300 });
    expect(res).toEqual({ ok: true });
  });

  describe('stopped (Remove anyway, HB-1254)', () => {
    /** Its pid, once the stub has written it; whether that process still runs. */
    const pidOf = (f: string) => { try { return Number(readFileSync(f, 'utf8')) || 0; } catch { return 0; } };
    const alive = (pid: number) => { if (!pid) return false; try { process.kill(pid, 0); return true; } catch { return false; } };
    const started = async (f: string) => { for (let i = 0; i < 400 && !pidOf(f); i++) await new Promise((r) => setTimeout(r, 10)); expect(pidOf(f), 'the docker call began').toBeGreaterThan(0); };
    const gone = async (pid: number) => { for (let i = 0; i < 200 && alive(pid); i++) await new Promise((r) => setTimeout(r, 10)); expect(alive(pid), 'its docker is killed').toBe(false); };

    it('a copy to a runner of the same CPU: its docker save and load are killed, and it ends "Stopped: …"', async () => {
      const dir = readerHome('acl-imgstop-');
      const pidFile = join(dir, 'save.pid'), loadPid = join(dir, 'load.pid');
      const docker = stub(`
if [ "$1" = save ]; then echo $$ > ${shellWord(pidFile)}; echo start; exec sleep 30; fi
echo $$ > ${shellWord(loadPid)}; exec cat > /dev/null
`);
      const stop = new AbortController();
      const copy = installRuntimeImage('ssh://r@x', { stage: STAGE, docker, stallMs: 10_000, signal: stop.signal });
      await started(pidFile); await started(loadPid);
      stop.abort('Remove anyway was chosen for Laptop runner while its image was being installed.');
      expect(await copy).toEqual({ ok: false, stopped: true, error: 'Stopped: Remove anyway was chosen for Laptop runner while its image was being installed.' });
      await gone(pidOf(pidFile)); await gone(pidOf(loadPid));
    });

    it('a pull for a runner on another CPU: its docker pull is killed, nothing is tagged, and it ends "Stopped: …"; one stopped before it began runs no docker', async () => {
      const dir = readerHome('acl-imgstop-');
      const pidFile = join(dir, 'pull.pid');
      const docker = stub(`
echo "$*" >> ${shellWord(join(dir, 'calls'))}
if [ "$1" = image ] && [ "$2" = inspect ]; then echo arm64; exit 0; fi
if [ "$1" = -H ] && [ "$3" = info ]; then echo x86_64; exit 0; fi
if [ "$3" = pull ]; then echo $$ > ${shellWord(pidFile)}; exec sleep 30; fi
exit 0
`, false);
      const published = { ref: 'registry.example.org/runtime:2026.9.8', openclawVersion: '2026.9.8' };
      const stop = new AbortController();
      const pull = installRuntimeImage('ssh://r@x', { stage: STAGE, docker, published, signal: stop.signal });
      await started(pidFile);
      stop.abort('made-up reason.');
      expect(await pull).toEqual({ ok: false, stopped: true, error: 'Stopped: made-up reason.' });
      await gone(pidOf(pidFile));
      expect(readFileSync(join(dir, 'calls'), 'utf8')).not.toMatch(/ tag | build /);
      // Stopped already: no docker at all.
      const calls = readFileSync(join(dir, 'calls'), 'utf8');
      expect(await installRuntimeImage('ssh://r@x', { stage: STAGE, docker, published, signal: stop.signal })).toEqual({ ok: false, stopped: true, error: 'Stopped: made-up reason.' });
      expect(readFileSync(join(dir, 'calls'), 'utf8')).toBe(calls);
    });

    it('a pull is given an hour at most, whatever the install\'s own limit: one that hangs is killed then, and said so', async () => {
      expect(PULL_CEILING_MS).toBe(3600_000);
      const dir = readerHome('acl-imgstop-');
      const pidFile = join(dir, 'pull.pid');
      const docker = stub(`
if [ "$1" = image ] && [ "$2" = inspect ]; then echo arm64; exit 0; fi
if [ "$1" = -H ] && [ "$3" = info ]; then echo x86_64; exit 0; fi
if [ "$3" = pull ]; then echo $$ > ${shellWord(pidFile)}; exec sleep 30; fi
exit 0
`, false);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const pull = installRuntimeImage('ssh://r@x', { stage: STAGE, docker, published: { ref: 'registry.example.org/runtime:2026.9.8', openclawVersion: '2026.9.8' }, timeoutMs: 3 * 3600_000 });
        for (const until = Date.now() + 20_000; Date.now() < until && !pidOf(pidFile);) await new Promise((r) => setImmediate(r)); // by the clock: 4000 turns ended before a busy machine had started the stub (HB-1589)
        const pid = pidOf(pidFile);
        expect(pid, 'the pull began').toBeGreaterThan(0);
        vi.advanceTimersByTime(PULL_CEILING_MS - 60_000);
        expect(alive(pid), 'not yet').toBe(true);
        vi.advanceTimersByTime(60_000);
        const r = await pull;
        expect(r.ok).toBe(false);
        expect(r.error).toBe('That runner is amd64 and this machine\'s image arm64, so it needs the published image registry.example.org/runtime:2026.9.8, and pulling it there did not finish within an hour, so it was stopped: is that runner\'s link slow, or the pull stuck? Try Install image again, or pull it on that runner by hand (docker pull registry.example.org/runtime:2026.9.8), then Install image again.');
        expect(alive(pid)).toBe(false);
      } finally { vi.useRealTimers(); }
    });

    it('a shorter timeoutMs shortens the pull too, and the message gives the time it had (review of HB-1254)', async () => {
      const dir = readerHome('acl-imgstop-');
      const pidFile = join(dir, 'pull.pid');
      const docker = stub(`
if [ "$1" = image ] && [ "$2" = inspect ]; then echo arm64; exit 0; fi
if [ "$1" = -H ] && [ "$3" = info ]; then echo x86_64; exit 0; fi
if [ "$3" = pull ]; then echo $$ > ${shellWord(pidFile)}; exec sleep 30; fi
exit 0
`, false);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const pull = installRuntimeImage('ssh://r@x', { stage: STAGE, docker, published: { ref: 'registry.example.org/runtime:2026.9.8', openclawVersion: '2026.9.8' }, timeoutMs: 20 * 60_000 });
        for (const until = Date.now() + 20_000; Date.now() < until && !pidOf(pidFile);) await new Promise((r) => setImmediate(r)); // by the clock: 4000 turns ended before a busy machine had started the stub (HB-1589)
        const pid = pidOf(pidFile);
        expect(pid, 'the pull began').toBeGreaterThan(0);
        vi.advanceTimersByTime(20 * 60_000);
        const r = await pull;
        expect(r.error).toContain('and pulling it there did not finish within 20 minutes, so it was stopped');
        expect(alive(pid)).toBe(false);
      } finally { vi.useRealTimers(); }
    });

    it('the time a shorter pull had is said in the right number: a minute, or a second (review of HB-1254, round 2)', async () => {
      for (const [ms, words] of [[75_000, 'within 1 minute,'], [1_000, 'within 1 second,'], [150_000, 'within 3 minutes,']] as const) {
        const dir = readerHome('acl-imgstop-');
        const pidFile = join(dir, 'pull.pid');
        const docker = stub(`
if [ "$1" = image ] && [ "$2" = inspect ]; then echo arm64; exit 0; fi
if [ "$1" = -H ] && [ "$3" = info ]; then echo x86_64; exit 0; fi
if [ "$3" = pull ]; then echo $$ > ${shellWord(pidFile)}; exec sleep 30; fi
exit 0
`, false);
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        try {
          const pull = installRuntimeImage('ssh://r@x', { stage: STAGE, docker, published: { ref: 'registry.example.org/runtime:2026.9.8', openclawVersion: '2026.9.8' }, timeoutMs: ms });
          for (const until = Date.now() + 20_000; Date.now() < until && !pidOf(pidFile);) await new Promise((r) => setImmediate(r)); // by the clock: 4000 turns ended before a busy machine had started the stub (HB-1589)
          const pid = pidOf(pidFile);
          expect(pid, 'the pull began').toBeGreaterThan(0);
          vi.advanceTimersByTime(ms);
          const r = await pull;
          expect(r.error, String(ms)).toContain(`and pulling it there did not finish ${words} so it was stopped`);
          expect(alive(pid)).toBe(false);
        } finally { vi.useRealTimers(); }
      }
    });
  });

  describe('a runner on another CPU (2026-10-09)', () => {
    const archStub = (dir: string, extra = '') => stub(`
echo "$*" >> ${shellWord(join(dir, 'calls'))}
if [ "$1" = image ] && [ "$2" = inspect ]; then echo arm64; exit 0; fi
if [ "$1" = -H ] && [ "$3" = info ]; then echo x86_64; exit 0; fi
${extra}
if [ "$1" = save ]; then echo image-bytes; exit 0; fi
cat > /dev/null; exit 0
`, false);
    it('is not sent this machine\'s image (it would not run there)', async () => {
      const dir = readerHome('acl-imgarch-');
      const res = await installRuntimeImage('ssh://r@x', { stage: STAGE, docker: archStub(dir) });
      expect(res.ok).toBe(false);
      expect(res.error).toMatch(/built for arm64.*runner is amd64/);
      expect(readFileSync(join(dir, 'calls'), 'utf8')).not.toMatch(/^save /m);
    });
    it('pulls the published image of the same OpenClaw there and names it the stage, not the runtime image (HB-2032)', async () => {
      const dir = readerHome('acl-imgarch-');
      const docker = archStub(dir, `if [ "$3" = image ] && [ "$4" = inspect ]; then echo 2026.9.8; exit 0; fi`);
      const res = await installRuntimeImage('ssh://r@x', { stage: STAGE, docker, published: { ref: 'registry.example.org/runtime:2026.9.8', openclawVersion: '2026.9.8' } });
      expect(res).toEqual({ ok: true, pulled: 'registry.example.org/runtime:2026.9.8' });
      const calls = readFileSync(join(dir, 'calls'), 'utf8');
      expect(calls).toContain('-H ssh://r@x pull --quiet registry.example.org/runtime:2026.9.8');
      expect(calls).toContain(`-H ssh://r@x tag registry.example.org/runtime:2026.9.8 ${STAGE}`);
      expect(calls).not.toContain('hatchabot-runtime:latest');
      expect(calls).not.toMatch(/^save /m);
    });
    it('refuses a published image whose label says another OpenClaw', async () => {
      const dir = readerHome('acl-imgarch-');
      const docker = archStub(dir, `if [ "$3" = image ] && [ "$4" = inspect ]; then echo 2026.7.1; exit 0; fi`);
      const res = await installRuntimeImage('ssh://r@x', { stage: STAGE, docker, published: { ref: 'registry.example.org/runtime:2026.9.8', openclawVersion: '2026.9.8' } });
      expect(res.ok).toBe(false);
      expect(res.error).toMatch(/carries OpenClaw 2026\.7\.1/);
      expect(readFileSync(join(dir, 'calls'), 'utf8')).not.toMatch(/ tag /);
    });
    it('this machine\'s extra packages are built onto the published image there, as the stage (HB-1062, HB-2032)', async () => {
      const dir = readerHome('acl-imgarch-');
      const built = `if [ "$3" = build ]; then cat "\${@: -1}/Dockerfile" >> ${shellWord(join(dir, 'calls'))}; exit 0; fi`;
      const docker = archStub(dir, `if [ "$3" = image ] && [ "$4" = inspect ]; then echo 2026.9.8; exit 0; fi\n${built}`);
      const published = { ref: 'registry.example.org/runtime:2026.9.8', openclawVersion: '2026.9.8' };
      const res = await installRuntimeImage('ssh://r@x', { stage: STAGE, docker, published, extraPackages: ['jq', 'g++'] });
      expect(res).toEqual({ ok: true, pulled: 'registry.example.org/runtime:2026.9.8' });
      const calls = readFileSync(join(dir, 'calls'), 'utf8');
      expect(calls).toContain('-H ssh://r@x pull --quiet registry.example.org/runtime:2026.9.8');
      expect(calls).toMatch(new RegExp(`^-H ssh://r@x build -t ${escapeRegExp(STAGE)} --label org\\.hatchabot\\.extra-packages=jq g\\+\\+ --label org\\.hatchabot\\.rebuilt-from-recipe=1 ${escapeRegExp(join(tmpdir(), 'hatchabot-install-'))}\\w+$`, 'm'));
      expect(calls).toContain('FROM registry.example.org/runtime:2026.9.8\nUSER root\nRUN apt-get update && apt-get install -y --no-install-recommends jq g++');
      // Built as the stage, never the stock image tagged as it first, and never the runtime image's own name.
      expect(calls).not.toMatch(/ tag /);
      expect(calls).not.toContain('hatchabot-runtime:latest');
      // A build that fails there leaves the runner's image as it was, and says so.
      const failing = readerHome('acl-imgarch-');
      const no = await installRuntimeImage('ssh://r@x', {
        stage: STAGE,
        docker: archStub(failing, `if [ "$3" = image ] && [ "$4" = inspect ]; then echo 2026.9.8; exit 0; fi\nif [ "$3" = build ]; then echo 'E: Unable to locate package jq' >&2; exit 1; fi`),
        published, extraPackages: ['jq'],
      });
      expect(no.ok).toBe(false);
      expect(no.error).toMatch(/adding this machine's extra packages \(jq\) to it there failed, and the runner keeps the image it had: E: Unable to locate package jq/);
      expect(readFileSync(join(failing, 'calls'), 'utf8')).not.toMatch(/ tag /);
      // A recorded name that is not one never reaches a RUN line.
      const odd = readerHome('acl-imgarch-');
      const bad = await installRuntimeImage('ssh://r@x', { stage: STAGE, docker: archStub(odd), published, extraPackages: ['jq;reboot'] });
      expect(bad.error).toMatch(/records an extra package "jq;reboot" that is not a package name/);
      expect(readFileSync(join(odd, 'calls'), 'utf8')).not.toMatch(/pull|build| tag /);
    });
    it('says how the published image is not built as this machine\'s is, beyond the packages laid on, and installs it (HB-1189)', async () => {
      const label = (o: Partial<BuildInputs> = {}) => formatBuildInputs({
        openclaw: '2026.9.8', engine: 'baked', packages: [], node: 'node:24-slim', channels: ['slack', 'discord'], channelPlugins: '2026.9.8',
        plugins: [], pluginInstall: 'npm', embedPlugin: '2026.7.1', claudeCode: '2.1.224', byHand: [], release: '2.190.0', ...o,
      });
      const published = { ref: 'registry.example.org/runtime:2026.9.8', openclawVersion: '2026.9.8' };
      const at = (theirs: string) => {
        const dir = readerHome('acl-imgarch-');
        return archStub(dir, `if [ "$3" = image ] && [ "$4" = inspect ]; then echo '2026.9.8|${theirs}'; exit 0; fi`);
      };
      // This machine's image is engine-free, with jq; the published one has the engine.
      const lite = label({ engine: 'none', packages: ['jq'] });
      expect(await installRuntimeImage('ssh://r@x', { stage: STAGE, docker: at(label()), published, extraPackages: ['jq'], buildInputs: lite })).toEqual({
        ok: true, pulled: published.ref, differs: "the published image has its own memory search engine, and this machine's image is engine-free",
      });
      // Messaging plugins built in here and not in the published image.
      expect((await installRuntimeImage('ssh://r@x', { stage: STAGE, docker: at(label({ channels: [] })), published, buildInputs: label() })).differs)
        .toBe("the published image has none built in, and this machine's image has slack and discord");
      // Only what may differ (the release, the Node's digest, the packages laid on): nothing said.
      expect(await installRuntimeImage('ssh://r@x', { stage: STAGE, docker: at(label({ release: '2.191.0', node: `node:24-slim@sha256:${'e'.repeat(64)}` })), published, extraPackages: ['jq'], buildInputs: label({ packages: ['jq'] }) }))
        .toEqual({ ok: true, pulled: published.ref });
      // Either side from before the label: nothing to compare, as before.
      expect(await installRuntimeImage('ssh://r@x', { stage: STAGE, docker: at('<no value>'), published, buildInputs: lite })).toEqual({ ok: true, pulled: published.ref });
      expect(await installRuntimeImage('ssh://r@x', { stage: STAGE, docker: at(label()), published })).toEqual({ ok: true, pulled: published.ref });
    });
    it('runs exactly these docker calls, in this order, on each path (pinned before they moved into src/providers/, HB-1629)', async () => {
      const lines = (dir: string) => readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n');
      // The two CPU questions are asked at once: either may be logged first.
      const cpuQuestions = ['-H ssh://r@x info --format {{.Architecture}}', `image inspect --format {{.Architecture}} ${STAGE}`];
      const labels = '-H ssh://r@x image inspect --format {{ index .Config.Labels "org.agentclaw.openclaw-version" }}|{{ index .Config.Labels "org.hatchabot.build-inputs" }} registry.example.org/runtime:2026.9.8';
      const published = { ref: 'registry.example.org/runtime:2026.9.8', openclawVersion: '2026.9.8' };
      // Another CPU: pull, its labels, then the tag.
      const tagged = readerHome('acl-imgarch-');
      expect(await installRuntimeImage('ssh://r@x', { stage: STAGE, docker: archStub(tagged, 'if [ "$3" = image ] && [ "$4" = inspect ]; then echo 2026.9.8; exit 0; fi'), published })).toEqual({ ok: true, pulled: published.ref });
      expect(lines(tagged).slice(0, 2).sort()).toEqual(cpuQuestions);
      expect(lines(tagged).slice(2)).toEqual(['-H ssh://r@x pull --quiet registry.example.org/runtime:2026.9.8', labels, `-H ssh://r@x tag registry.example.org/runtime:2026.9.8 ${STAGE}`]);
      // With extra packages: pull, its labels, then the build as the stage.
      const built = readerHome('acl-imgarch-');
      expect(await installRuntimeImage('ssh://r@x', { stage: STAGE, docker: archStub(built, 'if [ "$3" = image ] && [ "$4" = inspect ]; then echo 2026.9.8; exit 0; fi\nif [ "$3" = build ]; then exit 0; fi'), published, extraPackages: ['jq'] })).toEqual({ ok: true, pulled: published.ref });
      expect(lines(built).slice(0, 2).sort()).toEqual(cpuQuestions);
      expect(lines(built).slice(2, 4)).toEqual(['-H ssh://r@x pull --quiet registry.example.org/runtime:2026.9.8', labels]);
      expect(lines(built)[4]).toMatch(new RegExp(`^-H ssh://r@x build -t ${escapeRegExp(STAGE)} --label org\\.hatchabot\\.extra-packages=jq --label org\\.hatchabot\\.rebuilt-from-recipe=1 ${escapeRegExp(join(tmpdir(), 'hatchabot-install-'))}\\w+$`));
      expect(lines(built)).toHaveLength(5);
      // The same CPU: the save here and the load there, started together.
      const copied = readerHome('acl-imgarch-');
      const same = stub(`
echo "$*" >> ${shellWord(join(copied, 'calls'))}
if [ "$1" = image ] && [ "$2" = inspect ]; then echo amd64; exit 0; fi
if [ "$1" = -H ] && [ "$3" = info ]; then echo x86_64; exit 0; fi
if [ "$1" = save ]; then echo image-bytes; exit 0; fi
cat > /dev/null; exit 0
`, false);
      expect(await installRuntimeImage('ssh://r@x', { stage: STAGE, docker: same })).toEqual({ ok: true });
      expect(lines(copied).slice(0, 2).sort()).toEqual(cpuQuestions);
      expect(lines(copied).slice(2).sort()).toEqual(['-H ssh://r@x load', `save ${STAGE}`]);
    });
  });

  it("judges by the CPU this machine's image is built for, not the one this machine runs on (HB-1188)", async () => {
    // This machine runs on arm64 and holds an amd64 image (built under emulation).
    const at = (runner: string) => {
      const dir = readerHome('acl-imgarch-');
      const docker = stub(`
echo "$*" >> ${shellWord(join(dir, 'calls'))}
if [ "$1" = info ]; then echo aarch64; exit 0; fi
if [ "$1" = image ] && [ "$2" = inspect ]; then echo amd64; exit 0; fi
if [ "$1" = -H ] && [ "$3" = info ]; then echo ${runner}; exit 0; fi
if [ "$3" = image ] && [ "$4" = inspect ]; then echo 2026.9.8; exit 0; fi
if [ "$1" = save ]; then echo image-bytes; exit 0; fi
cat > /dev/null; exit 0
`, false);
      return { docker, calls: () => readFileSync(join(dir, 'calls'), 'utf8') };
    };
    const published = { ref: 'registry.example.org/runtime:2026.9.8', openclawVersion: '2026.9.8' };
    // An arm64 runner would get an image it cannot run: it pulls the published one instead.
    const arm = at('aarch64');
    expect(await installRuntimeImage('ssh://r@x', { stage: STAGE, docker: arm.docker, published })).toEqual({ ok: true, pulled: published.ref });
    expect(arm.calls()).not.toMatch(/^save /m);
    const none = at('aarch64');
    expect((await installRuntimeImage('ssh://r@x', { stage: STAGE, docker: none.docker })).error).toMatch(/^This machine's image is built for amd64, and that runner is arm64: a copy would not run there/);
    // An amd64 runner runs it as it is: copied.
    const intel = at('x86_64');
    expect(await installRuntimeImage('ssh://r@x', { stage: STAGE, docker: intel.docker, published })).toEqual({ ok: true });
    expect(intel.calls()).toContain(`\nsave ${STAGE}\n`);
    expect(intel.calls()).not.toMatch(/pull/);
  });

  it("no such image here is said by its name; one that says no CPU is judged by this machine's, as before (review of HB-1188)", async () => {
    const at = (local: string, info: string, runner = 'x86_64') => {
      const dir = readerHome('acl-imgarch-');
      const docker = stub(`
echo "$*" >> ${shellWord(join(dir, 'calls'))}
if [ "$1" = info ]; then ${info}; exit 0; fi
if [ "$1" = image ] && [ "$2" = inspect ]; then ${local}; exit 0; fi
if [ "$1" = -H ] && [ "$3" = info ]; then echo ${runner}; exit 0; fi
if [ "$3" = image ] && [ "$4" = inspect ]; then echo 2026.9.8; exit 0; fi
if [ "$1" = save ]; then echo image-bytes; exit 0; fi
cat > /dev/null; exit 0
`, false);
      return { docker, calls: () => readFileSync(join(dir, 'calls'), 'utf8') };
    };
    const published = { ref: 'registry.example.org/runtime:2026.9.8', openclawVersion: '2026.9.8' };
    for (const said of ['Error: No such image: hatchabot-runtime:latest', 'Error response from daemon: No such image: hatchabot-runtime:latest', 'Error: hatchabot-runtime:latest: image not known']) {
      const gone = at(`echo ${shellWord(said)} >&2; exit 1`, 'echo x86_64');
      expect(await installRuntimeImage('ssh://r@x', { stage: STAGE, docker: gone.docker, published }), said)
        .toEqual({ ok: false, error: 'There is no image hatchabot-runtime:latest on this machine, so nothing was copied: build or pull it here first.' });
      expect(gone.calls()).not.toMatch(/^save |load|pull| tag /m);
    }
    // Here, and saying no CPU: this machine's, by docker info. The same as the runner's: copied.
    const unsaid = at('echo', 'echo x86_64');
    expect(await installRuntimeImage('ssh://r@x', { stage: STAGE, docker: unsaid.docker, published })).toEqual({ ok: true });
    expect(unsaid.calls()).toContain(`\nsave ${STAGE}\n`);
    // Another: the published image is pulled.
    const arm = at('echo "<no value>"', 'echo x86_64', 'aarch64');
    expect(await installRuntimeImage('ssh://r@x', { stage: STAGE, docker: arm.docker, published })).toEqual({ ok: true, pulled: published.ref });
    expect(arm.calls()).not.toMatch(/^save /m);
    // This machine's CPU not read either: nothing copied.
    const unread = at('echo', 'echo "Cannot connect to the Docker daemon" >&2; exit 1');
    expect((await installRuntimeImage('ssh://r@x', { stage: STAGE, docker: unread.docker, published })).error)
      .toBe('Could not tell which CPU this machine runs on (docker info did not say), so nothing was copied: an image for another kind of CPU would not run there. Try again in a moment.');
    expect(unread.calls()).not.toMatch(/^save |load|pull| tag /m);
  });

  it('copies nothing when either side\'s CPU cannot be read: it might be another kind (HB-0976)', async () => {
    for (const [local, remote, who] of [
      ['echo amd64', 'echo "Cannot connect to the Docker daemon" >&2; exit 1', 'that runner runs on (docker info did not say)'],
      ['echo amd64', 'echo "x86 64 (unknown)"', 'that runner runs on (docker info did not say)'],
      ['echo "Cannot connect to the Docker daemon" >&2; exit 1', 'echo x86_64', "this machine's image is built for (docker image inspect did not say)"],
      ['exit 1', 'exit 1', "this machine's image is built for or that runner runs on (docker did not say)"],
    ] as const) {
      const dir = readerHome('acl-imgarch-');
      const docker = stub(`
echo "$*" >> ${shellWord(join(dir, 'calls'))}
if [ "$1" = image ] && [ "$2" = inspect ]; then ${local}; exit 0; fi
if [ "$1" = -H ] && [ "$3" = info ]; then ${remote}; exit 0; fi
if [ "$1" = save ]; then echo image-bytes; exit 0; fi
cat > /dev/null; exit 0
`, false);
      const res = await installRuntimeImage('ssh://r@x', { stage: STAGE, docker, published: { ref: 'registry.example.org/runtime:2026.9.8', openclawVersion: '2026.9.8' } });
      expect(res.ok, `${local} / ${remote}`).toBe(false);
      expect(res.error).toBe(`Could not tell which CPU ${who}, so nothing was copied: an image for another kind of CPU would not run there. Try again in a moment.`);
      const calls = readFileSync(join(dir, 'calls'), 'utf8');
      expect(calls).not.toMatch(/^save |load|pull| tag /m);
    }
  });
});

describe('HB-0029: tcp:// runners need a TLS client certificate here', () => {
  it('tcpTlsProblem names what is missing; ssh:// never needs one', async () => {
    const { tcpTlsProblem, dockerConnArgs } = await import('../src/providers/runnerEndpoint.js');
    const { mkdtempSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const empty = mkdtempSync(join(tmpdir(), 'hb-certs-'));
    expect(tcpTlsProblem('tcp://runner:2376', { DOCKER_CERT_PATH: empty })).toMatch(/ca\.pem, cert\.pem, key\.pem/);
    expect(tcpTlsProblem('ssh://runner@host', { DOCKER_CERT_PATH: empty })).toBeUndefined();
    for (const f of ['ca.pem', 'cert.pem', 'key.pem']) writeFileSync(join(empty, f), 'made-up\n');
    expect(tcpTlsProblem('tcp://runner:2376', { DOCKER_CERT_PATH: empty })).toBeUndefined();
    // Default place: ~/.docker of the given home.
    expect(tcpTlsProblem('tcp://runner:2376', {}, empty)).toMatch(/\.docker/);
    expect(dockerConnArgs('tcp://runner:2376')).toEqual(['-H', 'tcp://runner:2376', '--tlsverify']);
    expect(dockerConnArgs('ssh://runner@host')).toEqual(['-H', 'ssh://runner@host']);
  });
});

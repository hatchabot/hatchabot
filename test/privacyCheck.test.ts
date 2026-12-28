import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { pathEntry } from './helpers/scriptEnv.js';

// Most of this file runs real scripts in a sandbox (shell, git, SQLite,
// archives): on a busy CI runner process startup alone can pass the five-second
// unit default, as two unrelated cases did on one run (HB-0801). Longer
// allowances given to single tests still apply.
vi.setConfig({ testTimeout: 30_000 });

/**
 * scripts/privacy-check.mjs against a made-up household: a database with its
 * own agents and people, an env file with a made-up secret, and a throwaway
 * git repo (hooks off) with a bare "origin". It never reads this machine's
 * install or its tailnet (--no-machine, its own HOME, a tailscale shim). One
 * test of the record of machines seen before runs without --no-machine: it
 * reads this machine's host and IP names in memory only, and its text names
 * none of them.
 */
const SCRIPT = join(__dirname, '..', 'scripts', 'privacy-check.mjs');
let dir: string, repo: string, db: string, env: string;

// git's ceiling, the tests' temp folder: the CI key (--export-digests) is made only outside a Git
// working tree (HB-2034), and a checkout the temp folder may be in does not count.
const run = (args: string[], input = '') => spawnSync('node', [SCRIPT, ...args, '--db', db, '--env', env, '--no-machine'], {
  cwd: repo, input, encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: dir, GIT_CEILING_DIRECTORIES: dirname(dir) },
});
const sh = (...a: string[]) => {
  const r = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Test', '-c', 'user.email=test@example.org', ...a], { cwd: repo, encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: dir } });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
};
/** Commit a file and return the pre-push line git would send for main. */
const commit = (file: string, text: string | Buffer) => {
  writeFileSync(join(repo, file), text);
  sh('add', file); sh('commit', '-qm', `add ${file}`);
  return `refs/heads/main ${sh('rev-parse', 'HEAD')} refs/heads/main ${'0'.repeat(40)}\n`;
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'hb-privacy-test-'));
  repo = join(dir, 'repo');
  // Made with this test's HOME and hooks off too: no template or hook of this machine's.
  const init = (...a: string[]) => spawnSync('git', ['-c', 'core.hooksPath=/dev/null', 'init', '-q', ...a], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: dir } });
  init('--bare', join(dir, 'origin.git'));
  init('-b', 'main', repo);
  sh('remote', 'add', 'origin', join(dir, 'origin.git'));
  writeFileSync(join(repo, 'README.md'), 'A project.\n');
  sh('add', '.'); sh('commit', '-qm', 'start'); sh('push', '-q', 'origin', 'main');
  db = join(dir, 'hatchabot.sqlite');
  const d = new Database(db);
  d.exec(`create table agents (name text, slug text);
          create table accounts (email text, telegram_user_id text);
          create table memberships (channel_user_id text, display_name text);`);
  d.prepare('insert into agents values (?, ?)').run('Mapleford Helper', 'mapleford-helper');
  d.prepare('insert into agents values (?, ?)').run('Condo B', 'condo-b');
  d.prepare('insert into agents values (?, ?)').run('Test', 'test');
  d.prepare('insert into accounts values (?, ?)').run('someone@example.org', 'acctAA');
  d.prepare('insert into memberships values (?, ?)').run('membAA', 'Quillon Varga');
  d.close();
  env = join(dir, '.env');
  writeFileSync(env, 'HATCHABOT_SECRET_KEY=made-up-secret-value-0001\nHATCHABOT_AUTH=identity\n');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('the pre-push check', () => {
  it('blocks a push that adds a private name, and prints it masked', () => {
    const line = commit('notes.md', 'Today the Mapleford Helper agent did well.\n');
    const r = run(['--pre-push', 'origin', 'x'], line);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("[agent name] 'Ma…(16)' notes.md");
    expect(r.stderr + r.stdout).not.toContain('Mapleford');
  });

  it('finds slugs, emails, ids and .env secrets, and never prints a secret', () => {
    const line = commit('t.ts', "const a = 'mapleford-helper';\nconst b = 'someone@example.org';\nconst c = 'membAA';\nconst k = 'made-up-secret-value-0001';\n");
    const r = run(['--pre-push', 'origin', 'x'], line);
    expect(r.status).toBe(1);
    for (const cat of ['agent slug', 'email', 'person id', 'secret']) expect(r.stderr).toContain(`[${cat}]`);
    expect(r.stderr).not.toContain('made-up-secret');
  });

  it('finds a name split across a line break: wrapped text, a comment, a quote (2026-10-22)', () => {
    for (const text of [
      'Ask what the Mapleford\nHelper agent did.\n',
      '/**\n * Seen on Mapleford\n * Helper, 2026-09-24.\n */\n',
      '// the Mapleford\n// Helper agent\n',
      '> the Mapleford\n> Helper agent\n',
    ]) {
      const r = run(['--pre-push', 'origin', 'x'], commit('wrap.md', text));
      expect(r.status, text).toBe(1);
      expect(r.stderr).toContain("[agent name] 'Ma…(16)' wrap.md (commit");
      expect(r.stderr + r.stdout).not.toContain('Mapleford');
      sh('push', '-q', 'origin', 'main');                 // each case on its own
    }
    // Two line breaks (a paragraph between) is not one name.
    expect(run(['--pre-push', 'origin', 'x'], commit('wrap.md', 'Mapleford\n\nHelper\n')).status).toBe(0);
    // Only the second half new: a line added under an old one.
    commit('half.md', 'Ask what the Mapleford\nbot did.\n');
    sh('push', '-q', 'origin', 'main');
    const half = run(['--pre-push', 'origin', 'x'], commit('half.md', 'Ask what the Mapleford\nHelper did.\n'));
    expect(half.status).toBe(1);
    expect(half.stderr).toContain("[agent name] 'Ma…(16)' half.md (commit");
    // --text reads a file whole.
    writeFileSync(join(dir, 'notes.md'), 'release notes: the Mapleford\n  Helper fix\n');
    expect(run(['--text', join(dir, 'notes.md')]).status).toBe(1);
  });

  it('checks commit messages too', () => {
    writeFileSync(join(repo, 'a.md'), 'x\n'); sh('add', 'a.md'); sh('commit', '-qm', 'Fix for Quillon Varga');
    const r = run(['--pre-push', 'origin', 'x'], `refs/heads/main ${sh('rev-parse', 'HEAD')} refs/heads/main ${'0'.repeat(40)}\n`);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('message');
  });

  it('lets generic words and lower-case phrases through: "Test", "the condo board"', () => {
    const line = commit('doc.md', 'Test the condo board flow; HATCHABOT_AUTH=identity.\n');
    expect(run(['--pre-push', 'origin', 'x'], line).status).toBe(0);
  });
  it('the name Hatchabot gives a member who joins without one ("Guest") is not private (HB-0682)', () => {
    // invite.ts names such a member "Guest"; the word is all over the code.
    expect(readFileSync(join(__dirname, '..', 'src', 'orchestrator', 'members', 'invite.ts'), 'utf8')).toMatch(/\|\| 'Guest'/);
    const d = new Database(db);
    d.prepare('insert into memberships values (?, ?)').run('m2', 'Guest');
    d.close();
    const line = commit('doc.md', "const name = displayName.trim() || 'Guest'; // Guest is in\n");
    expect(run(['--pre-push', 'origin', 'x'], line).status).toBe(0);
  });

  it('only checks what the remote does not have yet', () => {
    commit('old.md', 'Mapleford Helper\n');
    sh('push', '-q', 'origin', 'main');
    const line = commit('new.md', 'nothing private\n');
    expect(run(['--pre-push', 'origin', 'x'], line).status).toBe(0);
  });

  it('lets a push through, with a warning, where there is no install to read (no database, no env file)', () => {
    const line = commit('notes.md', 'Mapleford Helper\n');
    const r = spawnSync('node', [SCRIPT, '--pre-push', 'origin', 'x', '--db', join(dir, 'none.sqlite'), '--env', join(dir, 'none.env'), '--no-machine'], { cwd: repo, input: line, encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: dir } });
    expect(r.status).toBe(0);
    expect(r.stderr).toContain('not checked');
  });

  it('reads the text inside a file git treats as binary: UTF-8 and UTF-16, both byte orders', () => {
    const name = 'Mapleford Helper';
    const utf16be = Buffer.from(name, 'utf16le').swap16();
    for (const [file, data] of [
      ['photo.jpg', Buffer.concat([Buffer.from([0xff, 0xd8, 0, 0, 1, 2]), Buffer.from(`Author: ${name}`), Buffer.from([0, 0, 3])])],
      ['notes.docx', Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(name, 'utf16le'), Buffer.from([0, 0])])],
      ['old.doc', Buffer.concat([Buffer.from([0, 1]), utf16be, Buffer.from([0, 0])])],
    ] as const) {
      const r = run(['--pre-push', 'origin', 'x'], commit(file, data));
      expect(r.status, `${file}: ${r.stderr}`).toBe(1);
      expect(r.stderr).toContain(`${file} (commit`);
      expect(r.stderr).toContain('text inside a binary file');
      expect(r.stderr).not.toContain('Mapleford');
      sh('reset', '-q', '--hard', 'HEAD~1');
    }
    const clean = run(['--pre-push', 'origin', 'x'], commit('pixels.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 13, 0, 7, 9])));
    expect(clean.status, clean.stderr).toBe(0);
    expect(clean.stderr).toContain('1 binary file(s) in this push read for the text inside them');
  });

  it('--text reads the text inside a binary file too', () => {
    const f = join(dir, 'notes.pdf');
    writeFileSync(f, Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from('Made by Mapleford Helper'), Buffer.from([0])]));
    const r = run(['--text', f]);
    expect(r.status, r.stdout).toBe(1);
    expect(r.stdout).toContain('text inside a binary file');
  });

  it('says what it checked and what it never reads', () => {
    const line = commit('notes.md', 'nothing private\n');
    const r = run(['--pre-push', 'origin', 'x'], line);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).toContain('not covered: pictures and compressed data inside binary files (no OCR, no unpacking)');
  });
});

describe('incomplete is never clean (audit issue #41)', () => {
  /** Run with a database path of the test's choosing, beside the env file. */
  const runDb = (dbPath: string, args: string[], input = '') => spawnSync('node', [SCRIPT, ...args, '--db', dbPath, '--env', env, '--no-machine'], {
    cwd: repo, input, encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: dir },
  });

  it('pre-push: a database that is not there, beside an env file that is, blocks the push (exit 3)', () => {
    const line = commit('notes.md', 'Mapleford Helper\n');
    const r = runDb(join(dir, 'none.sqlite'), ['--pre-push', 'origin', 'x'], line);
    expect(r.status).toBe(3);
    expect(r.stderr).toMatch(/incomplete: the database .* is not there/);
  });

  it('pre-push: a database without the agents table blocks the push', () => {
    const empty = join(dir, 'empty.sqlite');
    new Database(empty).close();
    const r = runDb(empty, ['--pre-push', 'origin', 'x'], commit('notes.md', 'Mapleford Helper\n'));
    expect(r.status).toBe(3);
    expect(r.stderr).toContain('no readable agents table');
  });

  it('--text: a missing database, or a note file that cannot be read, is incomplete (exit 3), not clean', () => {
    writeFileSync(join(dir, 'ok.md'), 'nothing private\n');
    const noDb = runDb(join(dir, 'none.sqlite'), ['--text', join(dir, 'ok.md')]);
    expect(noDb.status).toBe(3);
    expect(noDb.stdout).toContain('incomplete');
    const noFile = run(['--text', join(dir, 'missing.md')]);
    expect(noFile.status).toBe(3);
    expect(noFile.stdout).toContain('could not be read');
  });

  it('an env file asked for and not there is incomplete', () => {
    writeFileSync(join(dir, 'ok.md'), 'nothing private\n');
    const r = spawnSync('node', [SCRIPT, '--text', join(dir, 'ok.md'), '--db', db, '--env', join(dir, 'gone.env'), '--no-machine'], { cwd: repo, encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: dir } });
    expect(r.status).toBe(3);
    expect(r.stdout).toContain('the env file');
  });

  it('a missing tailscale command is said, not passed over (an optional tool)', async () => {
    // @ts-expect-error — a plain .mjs script
    const { tailnetValues } = await import('../scripts/privacy-check.mjs');
    const seen = join(dir, 'home', '.config', 'hatchabot', 'privacy-machines.json');
    const notes: string[] = [];
    tailnetValues(() => {}, notes, join(dir, 'no-such-tailscale'), seen);
    expect(notes).toEqual([expect.stringContaining('no record yet'), 'tailnet names (no tailscale command here)']);
    const shim = join(dir, 'tailscale-fails'); writeFileSync(shim, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const failed: string[] = [];
    tailnetValues(() => {}, failed, shim, seen);
    expect(failed).toEqual([expect.stringContaining('no record yet'), 'tailnet names (tailscale status failed)']);
  });
});

describe('machine names seen before (HB-0504)', () => {
  // The publisher gates with the names of its last values sync; a peer gone from
  // the tailnet since was still one of them, and only the local check had lost it.
  // Invented names; a shim for tailscale; the record in the test's own folder.
  // The record is never saved inside a Git working tree (HB-2028): git's own
  // ceiling, the tests' temp folder, keeps a checkout the temp folder may be
  // in from counting, so these pass wherever the repository is checked out.
  const ceiling = () => dirname(dir);
  beforeEach(() => { vi.stubEnv('GIT_CEILING_DIRECTORIES', ceiling()); });
  afterEach(() => { vi.unstubAllEnvs(); });
  const shim = (peers: string[]) => {
    const f = join(dir, 'tailscale');
    const status = {
      MagicDNSSuffix: 'tail0example.ts.net',
      Self: { HostName: 'walnut-pantry', DNSName: 'walnut-pantry.tail0example.ts.net.', TailscaleIPs: ['100.64.0.1'] },
      Peer: Object.fromEntries(peers.map((p, i) => [`node${i}`, { HostName: p, DNSName: `${p}.tail0example.ts.net.`, TailscaleIPs: [`100.64.0.${i + 2}`] }])),
    };
    writeFileSync(f, `#!/bin/sh\ncat <<'EOF'\n${JSON.stringify(status)}\nEOF\n`, { mode: 0o755 });
    return f;
  };
  const seenFile = () => join(dir, 'home', '.config', 'hatchabot', 'privacy-machines.json');
  const values = async (cmd: string, file = seenFile(), remember = true) => {
    // @ts-expect-error — a plain .mjs script
    const { tailnetValues } = await import('../scripts/privacy-check.mjs');
    const got = new Map<string, string>(); const notes: string[] = []; const gaps: string[] = [];
    tailnetValues((v: string, cat: string) => { if (v) got.set(v, cat); }, notes, cmd, file, { gaps, remember });
    return { got, notes, gaps };
  };
  const seed = (machine: string[]) => { mkdirSync(dirname(seenFile()), { recursive: true }); writeFileSync(seenFile(), JSON.stringify({ machine, tailnet: [] }), { mode: 0o600 }); };
  const home = () => join(dir, 'home');
  const binWith = (peers: string[]) => { const bin = join(dir, 'bin'); mkdirSync(bin, { recursive: true }); copyFileSync(shim(peers), join(bin, 'tailscale')); return bin; };
  /** The script itself, with this test's HOME and tailscale shim (no --no-machine: it reads the record). */
  const script = (args: string[], bin: string, timeout?: number) => spawnSync('node', [SCRIPT, ...args, '--db', db, '--env', env], {
    cwd: repo, encoding: 'utf8', env: { PATH: `${pathEntry(bin)}:${dirname(process.execPath)}:/usr/bin:/bin`, HOME: home(), GIT_CEILING_DIRECTORIES: ceiling() }, timeout,
  });

  it('a peer tailscale no longer lists is still checked, from the record kept the run before', async () => {
    const first = await values(shim(['copper-kettle']));
    expect(first.got.get('copper-kettle')).toBe('machine');
    expect(first.got.get('copper-kettle.tail0example.ts.net')).toBe('machine');
    expect(first.notes).toEqual([expect.stringContaining('no record yet')]);
    expect(statSync(seenFile()).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(seenFile())).mode & 0o077).toBe(0);
    // The peer has left the tailnet: tailscale lists only the machine itself.
    const later = await values(shim([]));
    expect(later.got.get('copper-kettle')).toBe('machine');
    expect(later.got.get('copper-kettle.tail0example.ts.net')).toBe('machine');
    expect(later.got.get('tail0example.ts.net')).toBe('tailnet');
    expect(later.notes).toEqual([]);
    // And with no tailscale at all, the names seen before still are.
    const none = await values(join(dir, 'no-such-tailscale'));
    expect(none.got.get('copper-kettle')).toBe('machine');
    expect(none.notes).toEqual(['tailnet names (no tailscale command here)']);
  });

  it('a new peer is added to the record, and nothing is dropped from it', async () => {
    await values(shim(['copper-kettle']));
    await values(shim(['linden-attic']));
    const record = JSON.parse(readFileSync(seenFile(), 'utf8'));
    expect(record.machine).toEqual(expect.arrayContaining(['walnut-pantry', 'copper-kettle', 'linden-attic', 'linden-attic.tail0example.ts.net']));
    expect(record.tailnet).toEqual(['tail0example.ts.net']);
  });

  it('a record that cannot be read makes the check incomplete, says how to fix it, and is left as it is', async () => {
    seed([]); writeFileSync(seenFile(), 'not json', { mode: 0o600 });
    const r = await values(shim(['copper-kettle']));
    expect(r.gaps).toEqual([expect.stringMatching(/privacy-machines\.json, is not the JSON this check writes: move it aside \(mv /)]);
    expect(r.got.get('copper-kettle')).toBe('machine'); // what tailscale lists now is still checked
    expect(readFileSync(seenFile(), 'utf8')).toBe('not json');
    expect([...r.gaps, ...r.notes].join(' ')).not.toContain(dir); // named from ~, no private path
    // The script: incomplete (3), never clean, until it is moved aside.
    const text = join(dir, 'ok.md'); writeFileSync(text, 'nothing here\n');
    const bin = binWith([]);
    const bad = script(['--text', text], bin);
    expect(bad.status, bad.stdout + bad.stderr).toBe(3);
    expect(bad.stdout).toContain('move it aside');
    renameSync(seenFile(), `${seenFile()}.bad`);
    expect(script(['--text', text], bin).status).toBe(0);
  });

  it.skipIf(process.getuid?.() === 0)('a record it may not read (EACCES) is a gap too', async () => {
    seed(['copper-kettle']); chmodSync(seenFile(), 0o000);
    try {
      const r = await values(shim([]));
      expect(r.gaps).toEqual([expect.stringMatching(/could not be read \(EACCES\): move it aside/)]);
    } finally { chmodSync(seenFile(), 0o600); }
    expect(JSON.parse(readFileSync(seenFile(), 'utf8')).machine).toEqual(['copper-kettle']);
  });

  it('--export-values (the publish kit\'s provider) carries the remembered names and never writes the record', () => {
    seed(['copper-kettle']);
    const before = readFileSync(seenFile(), 'utf8'); const mtime = statSync(seenFile()).mtimeMs;
    // tailscale lists a peer the record does not have: any other run would add it.
    const r = script(['--export-values'], binWith(['linden-attic']));
    expect(r.status).toBe(0);
    // Its output is the values themselves (this machine's among them): asked of, never shown.
    const given = r.stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l).value as string);
    expect(given.includes('copper-kettle')).toBe(true);
    expect(given.includes('linden-attic')).toBe(true);
    expect(readFileSync(seenFile(), 'utf8')).toBe(before);
    expect(statSync(seenFile()).mtimeMs).toBe(mtime);
    // With no record there, it makes none.
    rmSync(seenFile());
    expect(script(['--export-values'], binWith(['linden-attic'])).status).toBe(0);
    expect(existsSync(seenFile())).toBe(false);
  });

  it('read-only for the provider in the function too: remember false adds nothing', async () => {
    seed(['copper-kettle']);
    const r = await values(shim(['linden-attic']), seenFile(), false);
    expect(r.got.get('copper-kettle')).toBe('machine');
    expect(JSON.parse(readFileSync(seenFile(), 'utf8')).machine).toEqual(['copper-kettle']);
  });

  it('the folder is made the owner\'s alone, and a link planted at the temp file\'s name is not written through', async () => {
    mkdirSync(dirname(seenFile()), { recursive: true, mode: 0o775 });
    chmodSync(dirname(seenFile()), 0o775);
    const target = join(dir, 'elsewhere.txt'); writeFileSync(target, 'untouched\n');
    const tmp = `${seenFile()}.${process.pid}.tmp`;
    symlinkSync(target, tmp);
    const r = await values(shim(['copper-kettle']));
    expect(r.notes).toEqual([expect.stringContaining('no record yet')]);
    expect(statSync(dirname(seenFile())).mode & 0o777).toBe(0o700);
    expect(readFileSync(target, 'utf8')).toBe('untouched\n');
    expect(existsSync(tmp)).toBe(false);
    expect(lstatSync(seenFile()).isFile()).toBe(true);
    expect(JSON.parse(readFileSync(seenFile(), 'utf8')).machine).toContain('copper-kettle');
  });

  it('a save that cannot be made leaves no temp file or lock and says so', async () => {
    // @ts-expect-error — a plain .mjs script
    const { writeSeen } = await import('../scripts/privacy-check.mjs');
    // Where the record goes is a folder with something in it: read again under the lock, it is
    // left as it is (HB-2028; the rename failed there before).
    mkdirSync(join(seenFile(), 'x'), { recursive: true });
    const notes: string[] = [];
    writeSeen(seenFile(), { machine: ['copper-kettle'], tailnet: [] }, notes);
    expect(notes).toEqual([expect.stringMatching(/not saved: the record is not a regular file, and is left as it is; this run checked them all/)]);
    expect(readdirSync(dirname(seenFile()))).toEqual(['privacy-machines.json']); // no temp file or lock left
    expect(readdirSync(seenFile())).toEqual(['x']);
  });

  // Root searches any folder: there is nothing to refuse it.
  it.skipIf(process.getuid?.() === 0)('a ~/.config this account cannot search is named, with a command that fixes it, and the check stays incomplete until then (HB-0528)', async () => {
    seed(['copper-kettle']);
    const config = join(home(), '.config');
    chmodSync(config, 0o000);
    try {
      // The record is there but cannot be reached: a gap naming ~/.config, not "move aside" a file it cannot touch.
      const r = await values(shim(['linden-attic']));
      expect(r.gaps).toEqual([expect.stringMatching(/^the record of machine names seen before, ~\/\.config\/hatchabot\/privacy-machines\.json, could not be read \(EACCES\): ~\/\.config cannot be searched by this account \(mode 0000\); to fix it, run: chmod u\+rwx ~\/\.config$/)]);
      expect([...r.gaps, ...r.notes].join(' ')).not.toContain(dir);
      // The script: incomplete (3), as before.
      const text = join(dir, 'ok.md'); writeFileSync(text, 'nothing here\n');
      expect(script(['--text', text], binWith([])).status).toBe(3);
      // The command it gives, run as given: the record is read again, and nothing is said.
      const fix = r.gaps[0]!.split('to fix it, run: ')[1]!;
      const ran = spawnSync('bash', ['-c', fix], { cwd: dir, encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: home() } });
      expect(ran.status, ran.stderr).toBe(0);
      const after = await values(shim([]));
      expect(after.gaps).toEqual([]);
      expect(after.got.get('copper-kettle')).toBe('machine');
    } finally { chmodSync(config, 0o755); }
  });

  it('a large record is said, with how to forget machines', async () => {
    seed(Array.from({ length: 201 }, (_, i) => `made-up-node-${i}`));
    const r = await values(shim([]));
    expect(r.notes).toEqual([expect.stringMatching(/holds 204 names, each a fingerprint.*forget the machines that are gone/)]);
  });

  it('--text names a remembered peer that tailscale no longer lists (the HB-0503 lines)', () => {
    const home = join(dir, 'home');
    const bin = join(dir, 'bin'); mkdirSync(bin, { recursive: true });
    const text = join(dir, 'notes.md'); writeFileSync(text, 'An example host: copper-kettle.local\n');
    const check = () => spawnSync('node', [SCRIPT, '--text', text, '--db', db, '--env', env], {
      cwd: repo, encoding: 'utf8', env: { PATH: `${pathEntry(bin)}:${dirname(process.execPath)}:/usr/bin:/bin`, HOME: home, GIT_CEILING_DIRECTORIES: ceiling() },
    });
    copyFileSync(shim(['copper-kettle']), join(bin, 'tailscale'));
    const before = check();
    expect(before.status, before.stdout + before.stderr).toBe(1);
    copyFileSync(shim([]), join(bin, 'tailscale'));
    const after = check();
    expect(after.status, after.stdout + after.stderr).toBe(1);
    expect(after.stdout).toContain("[machine] 'co…(13)'");
    expect(after.stdout + after.stderr).not.toContain('copper-kettle');
  });

  // The record was written for an ordinary private folder: written through links, read before
  // its type was known (a FIFO held the hook), taken in any shape, and saved by the last of two
  // runs alone (HB-2028).
  describe('where the record is, what it is, and who saves it (HB-2028)', () => {
    const notSaved = (why: string) => `machine names seen before (~/.config/hatchabot/privacy-machines.json not saved: ${why}; this run checked them all)`;
    const fixOf = (said: string) => said.split('to fix it, run: ')[1]!;
    /** A Git repository at `path`, made with this test's HOME and hooks off. */
    const gitInit = (path: string) => {
      const r = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', 'init', '-q', path], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: dir } });
      expect(r.status, r.stderr).toBe(0);
    };

    it('a ~/.config/hatchabot that is a link, to a folder of this account\'s or into a checkout: nothing is made, changed or written through it', async () => {
      const shared = join(dir, 'shared-cfg'); mkdirSync(shared); chmodSync(shared, 0o755);
      mkdirSync(join(home(), '.config'), { recursive: true });
      symlinkSync(shared, dirname(seenFile()));
      const r = await values(shim(['copper-kettle']));
      expect(r.got.get('copper-kettle')).toBe('machine'); // checked all the same
      expect(r.notes[1]).toMatch(/^machine names seen before \(~\/\.config\/hatchabot\/privacy-machines\.json not saved: ~\/\.config\/hatchabot is a link to a folder outside the home folder; to fix it, run: mv ~\/\.config\/hatchabot /);
      expect(readdirSync(shared)).toEqual([]);
      expect(statSync(shared).mode & 0o777).toBe(0o755); // chmod 700 went through the link
      // One that leads into a checkout: the machine list is never written there.
      const checkout = join(dir, 'checkout'); gitInit(checkout); mkdirSync(join(checkout, 'cfg'));
      rmSync(dirname(seenFile())); symlinkSync(join(checkout, 'cfg'), dirname(seenFile()));
      const into = await values(shim(['copper-kettle']));
      expect(into.notes[1]).toContain('not saved: ~/.config/hatchabot is a link to a folder outside the home folder');
      expect(readdirSync(join(checkout, 'cfg'))).toEqual([]);
      expect([...r.notes, ...into.notes].join(' ')).not.toContain(dir);
    });

    it('a home folder inside a Git working tree, or a ~/.config that is a link: not saved, and nothing made there', async () => {
      // An empty folder named .git is no repository, to git or to the check.
      mkdirSync(join(home(), '.git'), { recursive: true });
      const empty = await values(shim(['copper-kettle']));
      expect(empty.notes).toEqual([expect.stringContaining('no record yet')]);
      rmSync(join(home(), '.config'), { recursive: true });
      gitInit(home());
      const r = await values(shim(['copper-kettle']));
      expect(r.notes).toEqual([expect.stringContaining('no record yet'),
        notSaved('~/.config/hatchabot is inside a Git working tree (a .git in ~), where the record could be committed: it is saved only outside one')]);
      expect(existsSync(join(home(), '.config'))).toBe(false);
      rmSync(join(home(), '.git'), { recursive: true });
      // A repository above the home folder, one at ~/.config (a dotfiles layout), and a .git file
      // that names its repository elsewhere (a linked worktree's or a submodule's): each counts.
      const inGit = (why: string) => notSaved(`~/.config/hatchabot is inside a Git working tree (a .git in ${why}), where the record could be committed: it is saved only outside one`);
      gitInit(dir);
      expect((await values(shim(['copper-kettle']))).notes).toEqual([expect.stringContaining('no record yet'), inGit('a folder above the home folder')]);
      // git's own ceiling just above the home folder: git finds no repository there, nor does the check.
      vi.stubEnv('GIT_CEILING_DIRECTORIES', dir);
      const below = await values(shim(['copper-kettle']));
      expect(below.notes).toEqual([expect.stringContaining('no record yet')]);
      expect(JSON.parse(readFileSync(seenFile(), 'utf8')).machine).toContain('copper-kettle');
      rmSync(join(home(), '.config'), { recursive: true }); rmSync(join(dir, '.git'), { recursive: true });
      vi.stubEnv('GIT_CEILING_DIRECTORIES', ceiling());
      mkdirSync(join(home(), '.config')); gitInit(join(home(), '.config'));
      expect((await values(shim(['copper-kettle']))).notes).toEqual([expect.stringContaining('no record yet'), inGit('~/.config')]);
      rmSync(join(home(), '.config', '.git'), { recursive: true });
      writeFileSync(join(home(), '.config', '.git'), 'gitdir: ../made-up-repo.git/worktrees/config\n');
      expect((await values(shim(['copper-kettle']))).notes).toEqual([expect.stringContaining('no record yet'), inGit('~/.config')]);
      rmSync(join(home(), '.config'), { recursive: true });
      const dotfiles = join(dir, 'dotfiles-config'); mkdirSync(dotfiles); chmodSync(dotfiles, 0o755);
      symlinkSync(dotfiles, join(home(), '.config'));
      const linked = await values(shim(['copper-kettle']));
      expect(linked.notes[1]).toBe(notSaved('~/.config is a link to a folder outside the home folder: the record is saved only in folders that are not links'));
      expect(readdirSync(dotfiles)).toEqual([]);
    });

    it('a record others may read, a link or a FIFO: incomplete (exit 3), said with what to do, and a FIFO never holds the check', async () => {
      seed(['copper-kettle']);
      const text = join(dir, 'ok.md'); writeFileSync(text, 'nothing here\n');
      const bin = binWith([]);
      chmodSync(seenFile(), 0o644);
      const open = await values(shim([]));
      expect(open.gaps).toEqual(['the record of machine names seen before, ~/.config/hatchabot/privacy-machines.json, can be read or written by others (mode 0644); to fix it, run: chmod 600 ~/.config/hatchabot/privacy-machines.json']);
      expect(open.got.has('copper-kettle')).toBe(false);
      expect(script(['--text', text], bin).status).toBe(3);
      // The command it gives, run as given: read again, and nothing said.
      const ran = spawnSync('bash', ['-c', fixOf(open.gaps[0]!)], { cwd: dir, encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: home() } });
      expect(ran.status, ran.stderr).toBe(0);
      const fixed = await values(shim([]));
      expect(fixed.gaps).toEqual([]);
      expect(fixed.got.get('copper-kettle')).toBe('machine');
      // A link at its name, even to a copy of its own beside it: not followed.
      renameSync(seenFile(), join(dirname(seenFile()), 'copy.json')); symlinkSync('copy.json', seenFile());
      const linked = await values(shim([]));
      expect(linked.gaps).toEqual([expect.stringMatching(/^the record of machine names seen before, ~\/\.config\/hatchabot\/privacy-machines\.json, is a link, which this check does not follow: move it aside \(mv /)]);
      // A FIFO: opened without waiting for a writer, and refused by what it is.
      rmSync(seenFile());
      expect(spawnSync('mkfifo', [seenFile()]).status).toBe(0);
      const fifo = script(['--text', text], bin, 20_000);
      expect(fifo.signal, 'the check waited on the FIFO').toBeNull();
      expect(fifo.status, fifo.stdout + fifo.stderr).toBe(3);
      expect(fifo.stdout).toContain('privacy-machines.json, is not a regular file: move it aside');
    });

    it('a record of the wrong shape is incomplete (exit 3), never read as an empty or partial one, and left as it is', async () => {
      const text = join(dir, 'ok.md'); writeFileSync(text, 'nothing here\n');
      for (const wrong of [
        '{"machine":"copper-kettle","tailnet":[]}', // a name in place of the list
        '{"machine":["copper-kettle"]}', // a list missing
        '{"machine":["copper-kettle",7],"tailnet":[]}', // something not a name
        '{"machine":["copper-kettle"],"tailnet":null}',
        '{"machine":["copper-kettle"],"tailnet":[],"machines":["linden-attic"]}', // a list the check does not read
      ]) {
        seed([]); writeFileSync(seenFile(), wrong, { mode: 0o600 });
        const r = await values(shim(['linden-attic']));
        expect(r.gaps, wrong).toEqual([expect.stringMatching(/privacy-machines\.json, is not the JSON this check writes: move it aside \(mv /)]);
        expect(readFileSync(seenFile(), 'utf8'), wrong).toBe(wrong);
      }
      expect(script(['--text', text], binWith([])).status).toBe(3);
    });

    it('two runs that read the record before either saved: each adds its names to the record as it is under the lock, so neither drops the other\'s', async () => {
      // @ts-expect-error — a plain .mjs script
      const { writeSeen } = await import('../scripts/privacy-check.mjs');
      seed(['walnut-pantry']);
      // Both read ['walnut-pantry']; the pre-push hook then saw copper-kettle, the daily sync linden-attic.
      const hook: string[] = [], daily: string[] = [];
      writeSeen(seenFile(), { machine: ['walnut-pantry', 'copper-kettle'], tailnet: [] }, hook);
      writeSeen(seenFile(), { machine: ['walnut-pantry', 'linden-attic'], tailnet: ['tail0example.ts.net'] }, daily);
      expect([hook, daily]).toEqual([[], []]);
      const record = JSON.parse(readFileSync(seenFile(), 'utf8'));
      expect(record.machine.sort()).toEqual(['copper-kettle', 'linden-attic', 'walnut-pantry']);
      expect(record.tailnet).toEqual(['tail0example.ts.net']);
      expect(statSync(seenFile()).mode & 0o777).toBe(0o600);
      expect(readdirSync(dirname(seenFile()))).toEqual(['privacy-machines.json']); // the lock let go, no temp file
    });

    it('a lock a live run holds: waited for, then not saved and left as it is; one whose run has ended, or over 30 s old by its own time, or dated ahead of the clock, is taken over', async () => {
      // @ts-expect-error — a plain .mjs script
      const { writeSeen } = await import('../scripts/privacy-check.mjs');
      seed(['walnut-pantry']);
      const lock = `${seenFile()}.lock`;
      const host = hostname(), now = Date.now();
      const tokenOf = (pid: number, at: number) => `${pid} ${host} ${at} madeup0001\n`;
      // This test's own process: a run that is alive.
      writeFileSync(lock, tokenOf(process.pid, now), { mode: 0o600 });
      const held: string[] = [];
      writeSeen(seenFile(), { machine: ['copper-kettle'], tailnet: [] }, held);
      expect(held).toEqual([expect.stringMatching(/^machine names seen before \(~\/\.config\/hatchabot\/privacy-machines\.json not saved: another run of the check is saving it \(its lock ~\/\.config\/hatchabot\/privacy-machines\.json\.lock is \d+ s old; one whose run has ended is taken over at once, any over 30 s old too, or remove it: rm ~\/\.config\/hatchabot\/privacy-machines\.json\.lock\); this run checked them all\)$/)]);
      expect(JSON.parse(readFileSync(seenFile(), 'utf8')).machine).toEqual(['walnut-pantry']);
      expect(readFileSync(lock, 'utf8')).toBe(tokenOf(process.pid, now));
      // A process that has ended: its pid, on this host.
      const ended = spawnSync('true').pid!;
      const old = Date.now() / 1000 - 60;
      const empty = () => { writeFileSync(lock, ''); utimesSync(lock, old, old); }; // no token: its file's time
      for (const [make, name] of [
        [() => writeFileSync(lock, tokenOf(ended, Date.now())), 'copper-kettle'],
        [() => writeFileSync(lock, tokenOf(process.pid, Date.now() - 60_000)), 'linden-attic'], // a run that hung, or a pid used again
        [() => writeFileSync(lock, tokenOf(process.pid, Date.now() + 3_600_000)), 'maple-shed'],
        [empty, 'birch-loft'],
      ] as const) {
        make();
        const notes: string[] = [];
        writeSeen(seenFile(), { machine: [name], tailnet: [] }, notes);
        expect(notes, name).toEqual([]);
        expect(existsSync(lock), name).toBe(false);
      }
      expect(JSON.parse(readFileSync(seenFile(), 'utf8')).machine).toEqual(['walnut-pantry', 'copper-kettle', 'linden-attic', 'maple-shed', 'birch-loft']);
      expect(readdirSync(dirname(seenFile()))).toEqual(['privacy-machines.json']);
    });

    it('a name twice in a record edited by hand does not hide a new one: decided by name, not count', async () => {
      seed([]);
      writeFileSync(seenFile(), JSON.stringify({ machine: ['copper-kettle', 'copper-kettle', 'walnut-pantry', 'walnut-pantry.tail0example.ts.net', 'walnut-pantry'], tailnet: ['tail0example.ts.net'] }), { mode: 0o600 });
      // Five names held, three of them different; tailscale adds linden-attic and its DNS name: five again.
      const r = await values(shim(['linden-attic']));
      expect(r.notes).toEqual([]);
      expect(JSON.parse(readFileSync(seenFile(), 'utf8')).machine).toEqual(expect.arrayContaining(['linden-attic', 'linden-attic.tail0example.ts.net']));
      // writeSeen itself: a record holding a name twice, and one new name of the same count.
      // @ts-expect-error — a plain .mjs script
      const { writeSeen } = await import('../scripts/privacy-check.mjs');
      writeFileSync(seenFile(), JSON.stringify({ machine: ['copper-kettle', 'copper-kettle'], tailnet: [] }), { mode: 0o600 });
      const notes: string[] = [];
      writeSeen(seenFile(), { machine: ['copper-kettle', 'maple-shed'], tailnet: [] }, notes);
      expect(notes).toEqual([]);
      expect(JSON.parse(readFileSync(seenFile(), 'utf8')).machine).toEqual(['copper-kettle', 'maple-shed']);
    });

    it('--export-digests writes only into a pipe: a redirect to a file is refused (exit 2) with nothing written; its notes go to stderr', () => {
      const into = join(repo, 'digests.json');
      const fd = openSync(into, 'w');
      let r;
      try {
        r = spawnSync('node', [SCRIPT, '--export-digests', '--db', db, '--env', env, '--no-machine'], {
          cwd: repo, encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: dir, GIT_CEILING_DIRECTORIES: dirname(dir) }, stdio: ['pipe', fd, 'pipe'],
        });
      } finally { closeSync(fd); }
      expect(r.status, r.stderr).toBe(2);
      expect(r.stderr).toMatch(/^usage: .*into a pipe, never a terminal or a file/);
      expect(readFileSync(into, 'utf8')).toBe('');
      const piped = run(['--export-digests']); // Node's pipe: a socket
      expect(piped.status, piped.stderr).toBe(0);
      expect(Object.keys(JSON.parse(piped.stdout))).toContain('exact');
      expect(piped.stderr).toMatch(/^✓ privacy fingerprints: .*\nnot covered: .*--no-machine/);
      // A shell's pipe, the documented use: a FIFO.
      const shell = spawnSync('bash', ['-c', 'set -o pipefail; "$0" "$@" | cat', process.execPath, SCRIPT, '--export-digests', '--db', db, '--env', env, '--no-machine'], {
        cwd: repo, encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: dir, GIT_CEILING_DIRECTORIES: dirname(dir) },
      });
      expect(shell.status, shell.stderr).toBe(0);
      expect(Object.keys(JSON.parse(shell.stdout))).toContain('exact');
    });

    it('a successful --export-digests says on stderr that the record could not be saved', () => {
      // A key made before the home folder became a Git working tree is read as it is, as the
      // record is; only a new one is never made there (HB-2034).
      mkdirSync(dirname(seenFile()), { recursive: true, mode: 0o700 });
      writeFileSync(join(dirname(seenFile()), 'privacy-ci.key'), `${Buffer.alloc(32, 7).toString('base64url')}\n`, { mode: 0o600 });
      gitInit(home());
      const r = script(['--export-digests'], binWith(['copper-kettle']));
      expect(r.status, r.stderr).toBe(0);
      expect(r.stderr).toContain('not saved: ~/.config/hatchabot is inside a Git working tree');
      expect(r.stderr).toContain('~/.config/hatchabot/privacy-ci.key is read where it is, but a new key would not be made there: ~/.config/hatchabot is inside a Git working tree (a .git in ~), where the key could be committed: it is saved only outside one\n');
      expect(existsSync(seenFile())).toBe(false);
      expect(r.stdout + r.stderr).not.toContain('copper-kettle');
    });
  });
});

// The fingerprint key was made with mkdirSync and writeFileSync, which follow links, and read
// and chmod-ed through a link at its name: a linked ~/.config/hatchabot, one in a Git working
// tree, or a link at the key's name got the key written there (HB-2034). It is held to the
// record's rules now (HB-2028), by the same helpers. --no-machine: only the key is made here.
describe('the CI key: where it is made, and how it is read (HB-2034)', () => {
  const KEY = '~/.config/hatchabot/privacy-ci.key';
  const home = () => join(dir, 'home');
  const keyPath = () => join(home(), '.config', 'hatchabot', 'privacy-ci.key');
  /** A made-up key, 32 bytes as the check writes one. */
  const madeUp = Buffer.alloc(32, 7).toString('base64url');
  /** --export-digests into a pipe, with this test's HOME; git's ceiling keeps a checkout the temp folder may be in from counting. */
  const exportDigests = (timeout?: number, ceiling = dirname(dir)) => spawnSync('node', [SCRIPT, '--export-digests', '--db', db, '--env', env, '--no-machine'], {
    cwd: repo, encoding: 'utf8', timeout, env: { PATH: process.env.PATH ?? '', HOME: home(), GIT_CEILING_DIRECTORIES: ceiling },
  });
  /** Why no fingerprints were made: the first line of stderr, after a run that gave none (exit 3). */
  const notMade = (r: ReturnType<typeof exportDigests>) => {
    expect(r.signal, 'the check was held').toBeNull();
    expect(r.status, r.stdout + r.stderr).toBe(3);
    expect(r.stdout).toBe('');
    expect(r.stdout + r.stderr).not.toContain(dir);
    return r.stderr.split('\n')[0]!;
  };
  const fixOf = (said: string) => said.split('to fix it, run: ')[1]!;
  /** A command a message gives, run as given (with the shims in `bin` first, when given). */
  const runFix = (said: string, bin?: string) => {
    const r = spawnSync('bash', ['-c', fixOf(said)], { cwd: dir, encoding: 'utf8', env: { PATH: `${bin ? `${pathEntry(bin)}:` : ''}/usr/bin:/bin`, HOME: home() } });
    expect(r.status, r.stderr).toBe(0);
  };
  /** A Git repository at `path`, made with this test's HOME and hooks off. */
  const gitInit = (path: string) => {
    const r = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', 'init', '-q', path], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: dir } });
    expect(r.status, r.stderr).toBe(0);
  };

  it('a ~/.config/hatchabot that is a link, to a folder of this account\'s or into a checkout: no key is made through it and nothing there changes; the command given makes it a folder of its own', () => {
    const shared = join(dir, 'shared-cfg'); mkdirSync(shared); chmodSync(shared, 0o755);
    mkdirSync(join(home(), '.config'), { recursive: true });
    symlinkSync(shared, dirname(keyPath()));
    expect(notMade(exportDigests())).toMatch(/^✗ privacy fingerprints: not made — ~\/\.config\/hatchabot\/privacy-ci\.key cannot be made: ~\/\.config\/hatchabot is a link to a folder outside the home folder; to fix it, run: mv ~\/\.config\/hatchabot /);
    expect(readdirSync(shared)).toEqual([]);
    expect(statSync(shared).mode & 0o777).toBe(0o755);
    // A key main made there already is read, never replaced, and where it is is said.
    writeFileSync(join(shared, 'privacy-ci.key'), `${madeUp}\n`, { mode: 0o600 });
    const there = exportDigests();
    expect(there.status, there.stderr).toBe(0);
    expect(JSON.parse(there.stdout).key).toBe(madeUp);
    expect(there.stderr.split('\n')[0]).toMatch(/^~\/\.config\/hatchabot\/privacy-ci\.key is read where it is, but a new key would not be made there: ~\/\.config\/hatchabot is a link to a folder outside the home folder; to fix it, run: mv ~\/\.config\/hatchabot /);
    expect(statSync(shared).mode & 0o777).toBe(0o755);
    // One that leads into a checkout: the key is never written there.
    const checkout = join(dir, 'checkout'); gitInit(checkout); mkdirSync(join(checkout, 'cfg'));
    rmSync(dirname(keyPath())); symlinkSync(join(checkout, 'cfg'), dirname(keyPath()));
    const into = notMade(exportDigests());
    expect(into).toContain(`${KEY} cannot be made: ~/.config/hatchabot is a link to a folder outside the home folder`);
    expect(readdirSync(join(checkout, 'cfg'))).toEqual([]);
    runFix(into);
    const made = exportDigests();
    expect(made.status, made.stderr).toBe(0);
    expect(lstatSync(dirname(keyPath())).isDirectory()).toBe(true);
    expect(statSync(keyPath()).mode & 0o777).toBe(0o600);
    expect(JSON.parse(made.stdout).key).toBe(readFileSync(keyPath(), 'utf8').trim());
    expect(readdirSync(join(checkout, 'cfg'))).toEqual([]);
  });

  it('a home folder inside a Git working tree, or a repository at ~/.config: no key is made, and nothing is made there', () => {
    gitInit(home());
    expect(notMade(exportDigests())).toBe(`✗ privacy fingerprints: not made — ${KEY} cannot be made: ~/.config/hatchabot is inside a Git working tree (a .git in ~), where the key could be committed: it is saved only outside one`);
    expect(existsSync(join(home(), '.config'))).toBe(false);
    // The way out the playbook gives: ~/.config/hatchabot made, and git's own ceiling at the home
    // folder; from below the ceiling git finds no repository, nor does the check.
    mkdirSync(dirname(keyPath()), { recursive: true, mode: 0o700 });
    const ceiled = exportDigests(undefined, home());
    expect(ceiled.status, ceiled.stderr).toBe(0);
    expect(statSync(keyPath()).mode & 0o777).toBe(0o600);
    rmSync(join(home(), '.config'), { recursive: true });
    rmSync(join(home(), '.git'), { recursive: true });
    mkdirSync(join(home(), '.config')); gitInit(join(home(), '.config'));
    expect(notMade(exportDigests())).toContain(`${KEY} cannot be made: ~/.config/hatchabot is inside a Git working tree (a .git in ~/.config), where the key could be committed`);
    expect(readdirSync(join(home(), '.config'))).toEqual(['.git']);
  });

  it('a key that is a link is not followed: nothing is written through it, the key it leads to is not changed, and the command given puts that key in its place, kept', () => {
    mkdirSync(dirname(keyPath()), { recursive: true, mode: 0o700 });
    // One that leads to nothing yet, in a checkout: the new key was written there.
    const checkout = join(dir, 'checkout'); gitInit(checkout);
    symlinkSync(join(checkout, 'privacy-ci.key'), keyPath());
    expect(notMade(exportDigests())).toMatch(/^✗ privacy fingerprints: not made — ~\/\.config\/hatchabot\/privacy-ci\.key is a link, which this check does not follow/);
    expect(existsSync(join(checkout, 'privacy-ci.key'))).toBe(false);
    // One to a key elsewhere that others may read: not chmod-ed through the link, nor read.
    const elsewhere = join(dir, 'elsewhere.key'); writeFileSync(elsewhere, `${madeUp}\n`); chmodSync(elsewhere, 0o644);
    rmSync(keyPath()); symlinkSync(elsewhere, keyPath());
    const linked = notMade(exportDigests());
    expect(statSync(elsewhere).mode & 0o777).toBe(0o644);
    // A copy left from before, open to others: the command makes a new one, never readable by others,
    // not even until a chmod: a cp that notes its copy's mode as soon as it is made.
    writeFileSync(`${keyPath()}.new`, 'left over\n'); chmodSync(`${keyPath()}.new`, 0o644);
    const bin = join(dir, 'bin'); mkdirSync(bin);
    const realCp = spawnSync('sh', ['-c', 'command -v cp'], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } }).stdout.trim();
    writeFileSync(join(bin, 'cp'), `#!/bin/sh\n${realCp} "$@" || exit $?\nfor last; do :; done\nstat -c %a "$last" >> ${JSON.stringify(join(dir, 'cp-modes'))}\n`, { mode: 0o755 });
    runFix(linked, bin);
    expect(readFileSync(join(dir, 'cp-modes'), 'utf8')).toBe('600\n');
    expect(existsSync(`${keyPath()}.new`)).toBe(false);
    expect(lstatSync(keyPath()).isFile()).toBe(true);
    expect(statSync(keyPath()).mode & 0o777).toBe(0o600);
    const kept = exportDigests();
    expect(kept.status, kept.stderr).toBe(0);
    expect(JSON.parse(kept.stdout).key).toBe(madeUp); // the same key: the CI secret synced from it stays good
    expect(readFileSync(elsewhere, 'utf8')).toBe(`${madeUp}\n`);
  });

  it('a key already there is read as the record is: a good one kept as it is; one others may read made 0600 in place, as main did, and said; a garbled one or a FIFO refused with what to do and left, and a FIFO never holds the check', () => {
    mkdirSync(dirname(keyPath()), { recursive: true, mode: 0o700 });
    writeFileSync(keyPath(), `${madeUp}\n`, { mode: 0o600 });
    const good = exportDigests();
    expect(good.status, good.stderr).toBe(0);
    expect(JSON.parse(good.stdout).key).toBe(madeUp);
    expect(readFileSync(keyPath(), 'utf8')).toBe(`${madeUp}\n`);
    // Others may read it (a restore, a sync tool that keeps no modes): made 0600 on its descriptor, said, and the same key.
    chmodSync(keyPath(), 0o640);
    const open = exportDigests();
    expect(open.status, open.stderr).toBe(0);
    expect(open.stderr.split('\n')[0]).toBe(`${KEY} was 0640, made 0600`);
    expect(JSON.parse(open.stdout).key).toBe(madeUp);
    expect(statSync(keyPath()).mode & 0o777).toBe(0o600);
    expect(readFileSync(keyPath(), 'utf8')).toBe(`${madeUp}\n`);
    // One only its owner may read is taken as it is: nothing to say.
    chmodSync(keyPath(), 0o400);
    const owner = exportDigests();
    expect(owner.status, owner.stderr).toBe(0);
    expect(owner.stderr).not.toContain(KEY);
    expect(statSync(keyPath()).mode & 0o777).toBe(0o400);
    chmodSync(keyPath(), 0o600);
    writeFileSync(keyPath(), 'not a key\n');
    expect(notMade(exportDigests())).toBe(`✗ privacy fingerprints: not made — ${KEY} is not a 32-byte key — remove it to make a new one`);
    expect(readFileSync(keyPath(), 'utf8')).toBe('not a key\n');
    // A FIFO: opened without waiting for a writer, and refused by what it is.
    rmSync(keyPath());
    expect(spawnSync('mkfifo', [keyPath()]).status).toBe(0);
    expect(notMade(exportDigests(20_000))).toBe(`✗ privacy fingerprints: not made — ${KEY} is not a regular file: move it aside (mv ${KEY} ${KEY}.bad) and run the check again, which makes a new key (--sync-ci sends it)`);
    expect(lstatSync(keyPath()).isFIFO()).toBe(true);
  });

  it('the first key in a ~/.config/hatchabot of this account\'s that others may write to: the folder made the owner\'s alone first; one that is a file: said, with the command', () => {
    mkdirSync(dirname(keyPath()), { recursive: true }); chmodSync(dirname(keyPath()), 0o777);
    const made = exportDigests();
    expect(made.status, made.stderr).toBe(0);
    expect(statSync(dirname(keyPath())).mode & 0o777).toBe(0o700);
    expect(statSync(keyPath()).mode & 0o777).toBe(0o600);
    expect(readdirSync(dirname(keyPath()))).toEqual(['privacy-ci.key']); // no temp file left
    rmSync(dirname(keyPath()), { recursive: true });
    writeFileSync(dirname(keyPath()), 'not a folder\n');
    const file = notMade(exportDigests());
    expect(file).toBe(`✗ privacy fingerprints: not made — ${KEY} could not be read (ENOTDIR): ~/.config/hatchabot is not a folder; to fix it, run: mv ~/.config/hatchabot ~/.config/hatchabot.bad`);
    runFix(file);
    expect(exportDigests().status).toBe(0);
    expect(readFileSync(`${dirname(keyPath())}.bad`, 'utf8')).toBe('not a folder\n');
  });
});

describe('names, refs and identities, not only contents (audit issue #41)', () => {
  it('a file name', () => {
    const r = run(['--pre-push', 'origin', 'x'], commit('mapleford-helper.md', 'nothing private\n'));
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/\[agent slug\] 'ma…\(16\)' file name/);
  });

  it('a file name with an accent, which git escapes unless it is told not to; a find inside the file names it as it is (HB-2125)', () => {
    const d = new Database(db); d.prepare('insert into agents values (?, ?)').run('Crème Larder', 'larder-notes'); d.close();
    const named = run(['--pre-push', 'origin', 'x'], commit('Crème Larder.md', 'nothing private\n'));
    expect(named.status, named.stderr).toBe(1);
    expect(named.stderr).toMatch(/\[agent name\] 'Cr…\(12\)' file name/);
    sh('push', '-q', 'origin', 'main');
    const inside = run(['--pre-push', 'origin', 'x'], commit('entrée.md', 'Ask the Mapleford Helper.\n'));
    expect(inside.status, inside.stderr).toBe(1);
    expect(inside.stderr).toMatch(/\[agent name\] 'Ma…\(16\)' entrée\.md \(commit/);
  });

  it('a branch name being pushed', () => {
    commit('a.md', 'nothing private\n');
    const r = run(['--pre-push', 'origin', 'x'], `refs/heads/main ${sh('rev-parse', 'HEAD')} refs/heads/mapleford-helper ${'0'.repeat(40)}\n`);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('ref name');
  });

  it('a commit author, and an annotated tag\'s tagger', () => {
    writeFileSync(join(repo, 'a.md'), 'x\n'); sh('add', 'a.md');
    sh('-c', 'user.name=Quillon Varga', 'commit', '-qm', 'plain message');
    const byAuthor = run(['--pre-push', 'origin', 'x'], `refs/heads/main ${sh('rev-parse', 'HEAD')} refs/heads/main ${'0'.repeat(40)}\n`);
    expect(byAuthor.status).toBe(1);
    expect(byAuthor.stderr).toContain('author/committer');
    sh('push', '-q', 'origin', 'main');
    sh('-c', 'user.name=Quillon Varga', 'tag', '-a', 'v2.0.0', '-m', 'release');
    const byTagger = run(['--pre-push', 'origin', 'x'], `refs/tags/v2.0.0 ${sh('rev-parse', 'v2.0.0')} refs/tags/v2.0.0 ${'0'.repeat(40)}\n`);
    expect(byTagger.status).toBe(1);
    expect(byTagger.stderr).toContain('tagger');
  });

  it('the clone\'s own git identity is not a finding as author; the same value in a file still is', () => {
    sh('config', 'user.email', 'someone@example.org');
    writeFileSync(join(repo, 'a.md'), 'x\n'); sh('add', 'a.md');
    sh('-c', 'user.email=someone@example.org', 'commit', '-qm', 'mine');
    expect(run(['--pre-push', 'origin', 'x'], `refs/heads/main ${sh('rev-parse', 'HEAD')} refs/heads/main ${'0'.repeat(40)}\n`).status).toBe(0);
    const inFile = run(['--pre-push', 'origin', 'x'], commit('b.md', 'mail someone@example.org\n'));
    expect(inFile.status).toBe(1);
  });

  it('the owner\'s identity (scripts/privacy-identity.txt, already an author on the remote) is not a finding in a Co-authored-by trailer; others are (2026-10-10)', () => {
    // A commit by the owner is already on origin, so their identity is public there.
    writeFileSync(join(repo, 'a.md'), 'a\n'); sh('add', 'a.md');
    sh('-c', 'user.name=Quillon Varga', '-c', 'user.email=someone@example.org', 'commit', '-qm', 'by the owner', '--author', 'Quillon Varga <someone@example.org>');
    sh('push', '-q', 'origin', 'main');
    mkdirSync(join(repo, 'scripts'));
    writeFileSync(join(repo, 'scripts', 'privacy-identity.txt'), '# the maintainer\nQuillon Varga <someone@example.org>\n'); sh('add', 'scripts/privacy-identity.txt');
    sh('commit', '-qm', 'Fix a thing (#1)\n\n---------\n\nCo-authored-by: Quillon Varga <someone@example.org>\n');
    const ok = run(['--pre-push', 'origin', 'x'], `refs/heads/main ${sh('rev-parse', 'HEAD')} refs/heads/main ${'0'.repeat(40)}\n`);
    expect(ok.status, ok.stderr).toBe(0);
    sh('push', '-q', 'origin', 'main');
    // Not named in the file, or not yet an author on the remote: still a finding.
    writeFileSync(join(repo, 'b.md'), 'b\n'); sh('add', 'b.md');
    sh('commit', '-qm', 'Fix (#2)\n\nCo-authored-by: Mapleford Helper <helper@example.org>\n');
    expect(run(['--pre-push', 'origin', 'x'], `refs/heads/main ${sh('rev-parse', 'HEAD')} refs/heads/main ${'0'.repeat(40)}\n`).stderr).toContain('message');
  });
});

/**
 * --public and --check-hook read the checkout the script lives in, so these
 * run a copy of it inside a throwaway repo (its own origin, a gh shim, no
 * hooks run). Nothing reaches GitHub.
 */
describe('--public and the hook check (audit issues #40, #41)', () => {
  let work: string, bin: string;
  const REPO_ROOT = join(__dirname, '..');
  const g = (...a: string[]) => {
    const r = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Test', '-c', 'user.email=test@example.org', ...a], { cwd: work, encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: dir, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
    if (r.status !== 0) throw new Error(r.stderr);
    return r.stdout.trim();
  };
  const put = (file: string, text: string, msg = `add ${file}`) => { writeFileSync(join(work, file), text); g('add', file); g('commit', '-qm', msg); g('push', '-q', 'origin', 'main'); return g('rev-parse', 'HEAD'); };
  const pub = (args: string[], extra: Record<string, string> = {}) => spawnSync('node', [join(work, 'scripts', 'privacy-check.mjs'), ...args, '--db', db, '--env', env, '--no-machine'], {
    cwd: work, encoding: 'utf8',
    env: { PATH: `${pathEntry(bin)}:${dirname(process.execPath)}:/usr/bin:/bin`, HOME: dir, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', ...extra },
  });
  const publicRun = (extra: Record<string, string> = {}, more: string[] = []) => pub(['--public', '--repo', 'example/project', ...more], extra);

  beforeEach(() => {
    work = join(dir, 'work'); bin = join(dir, 'bin');
    mkdirSync(join(work, 'scripts'), { recursive: true }); mkdirSync(bin);
    copyFileSync(join(REPO_ROOT, 'scripts', 'privacy-check.mjs'), join(work, 'scripts', 'privacy-check.mjs'));
    copyFileSync(join(REPO_ROOT, 'scripts', 'privacy-ci.mjs'), join(work, 'scripts', 'privacy-ci.mjs'));
    copyFileSync(join(REPO_ROOT, 'scripts', 'privacy-ignore.txt'), join(work, 'scripts', 'privacy-ignore.txt'));
    symlinkSync(join(REPO_ROOT, 'node_modules'), join(work, 'node_modules'));
    writeFileSync(join(work, '.gitignore'), 'node_modules\nscripts\n'); // the copy names the made-up household's values in its comments
    g('init', '-q', '--bare', join(dir, 'public.git'));
    g('init', '-q', '-b', 'main'); g('remote', 'add', 'origin', join(dir, 'public.git'));
    g('add', '.'); g('commit', '-qm', 'start'); g('push', '-q', 'origin', 'main');
    // gh: HB_GH=ok (default; prints HB_GH_TEXT), fail (GitHub refuses), missing.
    writeFileSync(join(bin, 'gh'), '#!/bin/sh\ncase "$1" in\n  --version) [ "$HB_GH" = missing ] && exit 127; echo "gh version 0"; exit 0 ;;\n  api) [ "$HB_GH" = fail ] && { echo "HTTP 401: Bad credentials" >&2; exit 1; }; printf "%s\\n" "$HB_GH_TEXT"; exit 0 ;;\nesac\nexit 1\n', { mode: 0o755 });
  });

  it('clean: says so only for what it checked, with the accepted-history line and what is not covered', async () => {
    const r = publicRun();
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toMatch(/0 accepted historical commits/);
    expect(r.stdout).toContain('not covered: pictures and compressed data inside binary files (no OCR, no unpacking)');
    expect(r.stdout).toContain('✓ privacy: what was checked is clean');
    // @ts-expect-error — a plain .mjs script
    const { resultOf } = await import('../scripts/live.mjs');
    expect(resultOf(r.status, r.stdout)).toBe('pass');
  });

  it('GitHub not answering, or no gh, is incomplete (exit 3) — a failed live test, not a skip', async () => {
    // @ts-expect-error — a plain .mjs script
    const { resultOf } = await import('../scripts/live.mjs');
    const refused = publicRun({ HB_GH: 'fail' });
    expect(refused.status).toBe(3);
    expect(refused.stdout).toMatch(/incomplete: release notes: GitHub did not answer/);
    expect(resultOf(refused.status, refused.stdout)).toBe('fail');
    const none = publicRun({ HB_GH: 'missing' });
    expect(none.status).toBe(3);
    expect(none.stdout).toContain('no gh command here');
    const noRepo = pub(['--public']);
    expect(noRepo.status).toBe(3);
    expect(noRepo.stdout).toContain('is not a GitHub address');
  });

  it('a private value in release notes or issues is a finding', () => {
    const r = publicRun({ HB_GH_TEXT: 'v2.0.0\nRelease\nMapleford Helper is faster.' });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('release notes');
  });

  it('accepted history is left out and counted; anything after it, and any file name, is checked', () => {
    put('old.md', 'Mapleford Helper\n');
    const base = put('old.md', 'scrubbed\n', 'scrub');
    const r = publicRun({}, ['--accepted-history', base]);
    expect(r.status, r.stdout).toBe(0);
    expect(r.stdout).toContain('3 accepted historical commits not checked (retained by decision, docs/releasing.md)');
    put('later.md', 'Mapleford Helper again\n');
    expect(publicRun({}, ['--accepted-history', base]).status).toBe(1);
    g('rm', '-q', 'later.md'); put('mapleford-helper.txt', 'nothing private\n');
    const named = publicRun({}, ['--accepted-history', g('rev-parse', 'HEAD~1')]);
    expect(named.status).toBe(1);
    expect(named.stdout).toContain('file/folder names');
    // One with an accent, whose text another file has too: git's list of objects names only the first (HB-2125).
    const d = new Database(db); d.prepare('insert into agents values (?, ?)').run('Crème Larder', 'larder-notes'); d.close();
    put('A plain note.md', 'the same words\n'); put('Crème Larder.md', 'the same words\n');
    expect(publicRun().stdout).toMatch(/\[agent name\] 'Cr…\(12\)' file\/folder names/);
  });

  it('the owner\'s identity in a squash merge\'s Co-authored-by trailer is not a finding (2026-10-10)', () => {
    // The owner authors main's history; the identity file names them; their address is a private value.
    const d = new Database(db); d.prepare('insert into accounts values (?, ?)').run('owner@example.org', null); d.close();
    const owner = ['-c', 'user.name=Ada Owner', '-c', 'user.email=owner@example.org'];
    writeFileSync(join(work, 'a.md'), 'a\n'); g('add', 'a.md'); g(...owner, 'commit', '-qm', 'by the owner');
    writeFileSync(join(work, 'scripts', 'privacy-identity.txt'), '# the maintainer\nAda Owner <owner@example.org>\n');
    g('add', '-f', 'scripts/privacy-identity.txt');
    const squash = 'Fix a thing (#1)\n\n* one\n\n---------\n\nCo-authored-by: Ada Owner <owner@example.org>\n';
    g(...owner, 'commit', '-qm', squash); g('push', '-q', 'origin', 'main');
    // A release tag on it: a lightweight tag's message is that commit's (the v2.160.2 live run).
    g('tag', 'v2.0.1'); g('push', '-q', 'origin', 'v2.0.1');
    const r = publicRun();
    expect(r.status, r.stdout).toBe(0);
    // Someone the file does not name, in the same trailer, still is.
    writeFileSync(join(work, 'b.md'), 'b\n'); g('add', 'b.md');
    g(...owner, 'commit', '-qm', 'Fix (#2)\n\nCo-authored-by: Quillon Varga <q@example.org>\n'); g('push', '-q', 'origin', 'main');
    expect(publicRun().stdout).toContain('commit messages');
  });

  it('--check-hook: not installed, installed, and through a core.hooksPath that hands on to it', () => {
    expect(pub(['--check-hook']).status).toBe(1);
    const missing = publicRun({}, ['--check-hook']);
    expect(missing.status).toBe(3);
    expect(missing.stdout).toContain('✗ pre-push hook');
    expect(pub(['--install-hook']).status).toBe(0);
    expect(pub(['--check-hook']).stdout).toContain('✓ pre-push hook');
    expect(publicRun({}, ['--check-hook']).status).toBe(0);
    // A machine-wide hook folder: counts only when its pre-push hands on to the repo's own hook.
    const shared = join(dir, 'shared-hooks'); mkdirSync(shared);
    g('config', 'core.hooksPath', shared);
    writeFileSync(join(shared, 'pre-push'), '#!/bin/sh\necho other checks\nexit 0\n', { mode: 0o755 });
    expect(pub(['--check-hook']).status).toBe(1);
    writeFileSync(join(shared, 'pre-push'), '#!/bin/sh\nown="$(git rev-parse --git-common-dir)/hooks/pre-push"\n[ -x "$own" ] && exec "$own" "$@"\nexit 0\n', { mode: 0o755 });
    const chained = pub(['--check-hook']);
    expect(chained.status, chained.stdout).toBe(0);
    expect(chained.stdout).toContain('hands on to');
    g('config', 'core.hooksPath', '/dev/null');
    expect(pub(['--check-hook']).stdout).toContain('hooks are off');
  });
});

describe('the tag guard', () => {
  it('refuses a v0.* tag, and a tag whose commit is not on main', () => {
    sh('tag', 'v0.9.0');
    const v0 = run(['--pre-push', 'origin', 'x'], `refs/tags/v0.9.0 ${sh('rev-parse', 'v0.9.0')} refs/tags/v0.9.0 ${'0'.repeat(40)}\n`);
    expect(v0.status).toBe(1);
    expect(v0.stderr).toContain('v0.9.0: a pre-1.0 tag');
    sh('checkout', '-q', '-b', 'side'); writeFileSync(join(repo, 's.md'), 's\n'); sh('add', 's.md'); sh('commit', '-qm', 'side'); sh('tag', 'v2.0.1'); sh('checkout', '-q', 'main');
    const off = run(['--pre-push', 'origin', 'x'], `refs/tags/v2.0.1 ${sh('rev-parse', 'v2.0.1')} refs/tags/v2.0.1 ${'0'.repeat(40)}\n`);
    expect(off.status).toBe(1);
    expect(off.stderr).toContain('not on main');
  });

  it('lets a release tag on main through', () => {
    sh('tag', 'v2.0.0');
    expect(run(['--pre-push', 'origin', 'x'], `refs/tags/v2.0.0 ${sh('rev-parse', 'v2.0.0')} refs/tags/v2.0.0 ${'0'.repeat(40)}\n`).status).toBe(0);
  });
});

describe('--text (release notes)', () => {
  it('passes clean notes and fails notes that name a private value', () => {
    writeFileSync(join(dir, 'ok.md'), '### Fixed\n- The Budget Tracker example works.\n');
    writeFileSync(join(dir, 'bad.md'), '### Fixed\n- Mapleford Helper no longer stalls.\n');
    expect(run(['--text', join(dir, 'ok.md')]).status).toBe(0);
    const bad = run(['--text', join(dir, 'bad.md')]);
    expect(bad.status).toBe(1);
    expect(bad.stdout).toContain("'Ma…(16)'");
  });
});

describe('a value written another way is still found (HB-0070)', () => {
  const b64 = (s: string) => Buffer.from(s).toString('base64');
  const textOf = (body: string) => { const f = join(dir, 'notes.md'); writeFileSync(f, `### Fixed\n${body}\n`); return run(['--text', f]); };

  it('a name with a typographic apostrophe, where the install has a plain one (and the other way round)', () => {
    const d = new Database(db);
    d.prepare('insert into memberships values (?, ?)').run('m2', "Ilse O'Rourke");
    d.prepare('insert into memberships values (?, ?)').run('m3', 'Bram D\u2019Souza');
    d.close();
    for (const body of ['Thanks to Ilse O\u2019Rourke.', 'Thanks to Ilse O\u02bcRourke.', "Thanks to Bram D'Souza."]) {
      const r = textOf(body);
      expect(r.status, body + r.stdout + r.stderr).toBe(1);
      expect(r.stdout).toMatch(/\[person name\] '(Il|Br)…\(1[23]\)' .*notes\.md:2/);
      expect(r.stdout + r.stderr).not.toMatch(/Rourke|Souza/);
    }
  });

  it('percent-encoded, HTML-encoded and base64: found, masked, and marked how', () => {
    for (const [body, how] of [
      ['https://example.org/?a=Mapleford%20Helper', 'percent-encoded'],
      ['<b>Mapleford&#x20;Helper</b>', 'HTML-encoded'],
      [`blob ${b64('agent: Mapleford Helper')}`, 'base64'],
      [`key ${b64('made-up-secret-value-0001')}`, 'base64'],
    ] as const) {
      const r = textOf(body);
      expect(r.status, body + r.stdout + r.stderr).toBe(1);
      expect(r.stdout, body).toContain(`, ${how}] '`);
      expect(r.stdout, body).toContain('notes.md:2');
      expect(r.stdout + r.stderr).not.toContain('Mapleford');
    }
    const clean = textOf(`https://example.org/?a=Budget%20Tracker ${b64('Budget Tracker')} Budget&#32;Tracker`);
    expect(clean.status, clean.stdout + clean.stderr).toBe(0);
    expect(clean.stdout).toContain('encodings other than percent, HTML and base64');
  });
});

describe('--export-values (the publish kit\'s provider, scripts/private-values)', () => {
  const lines = (out: string) => out.split('\n').filter(Boolean).map((l) => JSON.parse(l) as { cat: string; match: string; value: string });

  it('gives each value as a JSON line: names as written, the rest in any case; ignored words left out', () => {
    const r = run(['--export-values']);
    expect(r.status, r.stderr).toBe(0);
    const got = lines(r.stdout);
    expect(got).toContainEqual({ cat: 'agent name', match: 'exact', value: 'Mapleford Helper' });
    expect(got).toContainEqual({ cat: 'agent slug', match: 'lower', value: 'mapleford-helper' });
    expect(got).toContainEqual({ cat: 'email', match: 'lower', value: 'someone@example.org' });
    expect(got.find((v) => v.value === 'made-up-secret-value-0001')?.cat).toBe('secret');
    expect(got.map((v) => v.value)).not.toContain('Test');
    expect(r.stderr).toMatch(/✓ privacy values: \d+ given/);
  });

  it('an install it cannot fully read gives nothing (exit 3)', () => {
    const r = spawnSync('node', [SCRIPT, '--export-values', '--db', db, '--env', env, '--env', join(dir, 'missing.env'), '--no-machine'], {
      cwd: repo, encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: dir },
    });
    expect(r.status).toBe(3);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain('could not be fully read');
  });
});

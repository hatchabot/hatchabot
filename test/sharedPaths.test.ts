import { describe, expect, it, afterEach, beforeEach, vi } from 'vitest';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { sharePathProblem } from '../src/domain/sharePaths.js';
import { chmodSync, mkdtempSync, mkdirSync, symlinkSync, writeFileSync, rmSync } from 'node:fs';
import { dirs, closers, tempDir, world } from './helpers/agentRoutesWorld.js';

// Every test judges shares against a database of its own, never the
// checkout's data/, so where the checkout sits never decides a share.
const ownDatabase = join(mkdtempSync(join(tmpdir(), 'share-db-')), 'hatchabot.sqlite');
beforeEach(() => { vi.stubEnv('HATCHABOT_DB', ownDatabase); });
afterEach(() => { vi.unstubAllEnvs(); });

/**
 * Sharing a folder with an agent is deliberately powerful, so the list of
 * things that must NEVER be shared is the security boundary.
 */
describe('sharePathProblem', () => {
  const home = '/home/tester';

  it('allows an ordinary data folder', () => {
    // Real folders, not made-up ones under /home: a share's real location is
    // checked (HB-0007), and where /home cannot be searched (CI's runners run
    // with ProtectHome) the check refuses, as it should.
    const ordinary = tempDir('share-home-');
    expect(sharePathProblem(join(ordinary, 'Documents/taxes'), { home: ordinary })).toBeUndefined();
    expect(sharePathProblem(join(tempDir('share-srv-'), 'shared'), { home: ordinary })).toBeUndefined();
  });

  it.skipIf(process.getuid?.() === 0)('refuses a folder whose real location cannot be checked (HB-0007)', () => {
    const root = tempDir('share-locked-');
    mkdirSync(join(root, 'locked'));
    chmodSync(join(root, 'locked'), 0o000);
    try {
      expect(sharePathProblem(join(root, 'locked', 'later'), { home: root })).toBe(`Refusing ${join(root, 'locked', 'later')}: the folder's real location could not be checked.`);
    } finally { chmodSync(join(root, 'locked'), 0o700); }
  });

  it('refuses the credentials and keys that would hand over the installation', () => {
    for (const p of [
      '/home/tester/.claude',
      '/home/tester/.claude/subdir',
      '/home/tester/.ssh',
      '/home/tester/.config/hatchabot',
    ]) {
      expect(sharePathProblem(p, { home }), p).toBeTruthy();
    }
  });

  it('refuses system paths and every agent volume', () => {
    for (const p of ['/', '/etc', '/etc/shadow', '/root', '/var/lib/docker', '/proc', '/sys']) {
      expect(sharePathProblem(p, { home }), p).toBeTruthy();
    }
  });

  it('refuses a relative path, and normalises traversal before judging', () => {
    expect(sharePathProblem('Documents', { home })).toMatch(/absolute/i);
    // ../ must not sneak past the prefix check
    expect(sharePathProblem('/home/tester/Documents/../.ssh', { home })).toBeTruthy();
  });

  it('uses the real home by default', () => {
    expect(sharePathProblem(join(homedir(), '.ssh'))).toBeTruthy();
  });
});

describe('a home folder, or a folder in it, that is reached through a link (HB-2224)', () => {
  it('with /home a link to another disk, the whole home folder and its keys are refused by either name, and an ordinary folder is not', () => {
    const disk = tempDir('share-disk-');
    for (const d of ['ada/.ssh', 'ada/Documents', 'ada/.config']) mkdirSync(join(disk, d), { recursive: true });
    const link = join(tempDir('share-link-'), 'home');
    symlinkSync(disk, link);
    const home = join(link, 'ada');
    for (const at of [home, join(disk, 'ada')]) {
      expect(sharePathProblem(at, { home }), at).toMatch(/whole home folder/);
      expect(sharePathProblem(join(at, '.ssh'), { home }), at).toMatch(/^Refusing .*SSH keys/);
      expect(sharePathProblem(join(at, '.config/rclone'), { home }), at).toMatch(/^Refusing .*application credentials/);
      expect(sharePathProblem(join(at, '.aws'), { home }), at).toMatch(/^Refusing .*cloud credentials/); // not made yet
      expect(sharePathProblem(join(at, 'Documents'), { home }), at).toBeUndefined();
    }
    expect(sharePathProblem(disk, { home })).toMatch(/^Refusing/); // the folder above every home
  });

  it('a folder of keys that is itself a link is refused where it really is, and so is the folder that holds it', () => {
    const home = tempDir('share-dotfiles-');
    for (const d of ['dotfiles/ssh', 'dotfiles-notes']) mkdirSync(join(home, d), { recursive: true });
    symlinkSync(join(home, 'dotfiles/ssh'), join(home, '.ssh'));
    for (const p of ['dotfiles/ssh', 'dotfiles']) expect(sharePathProblem(join(home, p), { home }), p).toMatch(/^Refusing .*SSH keys/);
    expect(sharePathProblem(join(home, 'dotfiles-notes'), { home })).toBeUndefined();
  });
});

describe('sharePathProblem (audit 2026-09-13)', () => {
  const home = '/home/alice';
  it('refuses ancestors of forbidden paths, not just descendants', () => {
    expect(sharePathProblem('/var', { home })).toMatch(/Refusing/); // ancestor of /var/lib/docker and docker.sock
    expect(sharePathProblem('/var/run', { home })).toMatch(/Refusing/); // symlink on some hosts, ancestor of docker.sock on others
    expect(sharePathProblem('/home', { home })).toBeDefined();
    expect(sharePathProblem(home, { home })).toMatch(/whole home/);
  });
  it('refuses the installation, data, backups and credential dirs', () => {
    for (const p of ['hatchabot-prod', 'agentclaw-prod', 'hatchabot-backups', '.docker', '.aws', '.gnupg', '.kube', '.config'])
      expect(sharePathProblem(join(home, p), { home }), p).toBeDefined();
    expect(sharePathProblem('/var/run/docker.sock', { home })).toMatch(/root/);
  });
  it('still allows an ordinary folder', () => {
    const real = tempDir('share-alice-');
    expect(sharePathProblem(join(real, 'Documents/tax'), { home: real })).toBeUndefined();
    expect(sharePathProblem(join(real, '.config/rclone'), { home: real })).toMatch(/^Refusing .*\.config/); // inside .config
    expect(sharePathProblem(join(tempDir('share-media-'), 'media'), { home })).toBeUndefined();
  });
  it('protects the canonical database and separate cache location, including missing descendants', () => {
    const root = tempDir('share-registry-');
    for (const dir of ['registry', 'sqlite-target', 'copies', 'ordinary']) mkdirSync(join(root, dir));
    symlinkSync(join(root, 'registry'), join(root, 'alias'));
    symlinkSync(join(root, 'copies'), join(root, 'registry', 'console-images'));
    writeFileSync(join(root, 'sqlite-target', 'registry.sqlite'), '');
    symlinkSync('../sqlite-target/registry.sqlite', join(root, 'registry', 'db.sqlite'));
    vi.stubEnv('HATCHABOT_DB', join(root, 'alias', 'db.sqlite'));
    try {
      for (const path of ['registry', 'registry/future', 'copies', 'copies/future', 'alias/console-images/future', 'sqlite-target', 'sqlite-target/future']) {
        expect(sharePathProblem(join(root, path)), path).toBeDefined();
      }
      expect(sharePathProblem(join(root, 'ordinary'))).toBeUndefined();
    } finally { vi.unstubAllEnvs(); }
  });
  it('refuses a custom backup folder, inside it and above it (review, 2026-10-22)', () => {
    const root = mkdtempSync(join(tmpdir(), 'share-nas-'));
    mkdirSync(join(root, 'family', 'hatchabot'), { recursive: true });
    mkdirSync(join(root, 'photos'));
    symlinkSync(join(root, 'family'), join(root, 'nas-link'));
    const was = process.env.HATCHABOT_BACKUP_DIR;
    try {
      process.env.HATCHABOT_BACKUP_DIR = join(root, 'family', 'hatchabot');
      expect(sharePathProblem(join(root, 'family'), { home })).toMatch(/every backup/);
      expect(sharePathProblem(join(root, 'family', 'hatchabot', '2026-10-01'), { home })).toMatch(/every backup/);
      expect(sharePathProblem(join(root, 'photos'), { home })).toBeUndefined();
      // Named through a link: the real folder is protected too.
      process.env.HATCHABOT_BACKUP_DIR = join(root, 'nas-link', 'hatchabot');
      expect(sharePathProblem(join(root, 'family'), { home })).toMatch(/every backup/);
    } finally {
      if (was === undefined) delete process.env.HATCHABOT_BACKUP_DIR; else process.env.HATCHABOT_BACKUP_DIR = was;
    }
  });
  it('refuses a symlink and judges the real path', () => {
    const root = mkdtempSync(join(tmpdir(), 'share-'));
    mkdirSync(join(root, '.ssh'));
    symlinkSync(join(root, '.ssh'), join(root, 'keys'));
    expect(sharePathProblem(join(root, 'keys'), { home: root })).toMatch(/symlink/);
    mkdirSync(join(root, 'docs'));
    expect(sharePathProblem(join(root, 'docs'), { home: root })).toBeUndefined();
  });
});

const OWNER = 'user-owner';

const H = { 'x-hatchabot-owner': OWNER };

afterEach(async () => {
  for (const c of closers.splice(0)) await c();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('folders (HB-0284, HB-0361)', () => {
  it('a legacy folder is refused for an agent on a runner, which could not mount it', async () => {
    const w = await world();
    await w.agent('far', { hostId: 'h2' });
    const p = tempDir('hb-folder-');
    const r = await w.f.inject({ method: 'PATCH', url: '/v1/agents/far', headers: H, payload: { sharedPaths: [p] } });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toMatch(/runs on another machine/);
    expect(w.store.getAgent('far')?.sharedPaths ?? []).toEqual([]);
    // Taking folders away still works there.
    expect((await w.f.inject({ method: 'PATCH', url: '/v1/agents/far', headers: H, payload: { sharedPaths: [] } })).statusCode).toBe(200);
  });

  it('a folder source must be a folder, not a file', async () => {
    const w = await world();
    await w.agent('folder');
    const d = tempDir('hb-file-source-');
    const file = join(d, 'report.txt');
    writeFileSync(file, 'made-up notes');
    const r = await w.f.inject({ method: 'POST', url: '/v1/agents/folder/data-sources', headers: H, payload: { kind: 'folder', access: 'ro', path: file } });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toMatch(/is a file, not a folder/);
    expect(w.store.listDataSources('folder')).toEqual([]);
    expect((await w.f.inject({ method: 'POST', url: '/v1/agents/folder/data-sources', headers: H, payload: { kind: 'folder', access: 'ro', path: d } })).statusCode).toBe(200);
  });
});

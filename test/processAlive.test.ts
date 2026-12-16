import { describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir, uptime } from 'node:os';
import { processAlive, writerAlive } from '../src/domain/processAlive.js';

/**
 * Three copies of "is this pid running" (the one-shot sweep, the backup
 * lock, the embedder's half-made model files) could drift apart: one
 * helper now, and no copy of its own anywhere else.
 */
describe('one pid-liveness check', () => {
  it('a running process is alive, one that has ended is not', () => {
    expect(processAlive(process.pid)).toBe(true);
    const done = spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' });
    expect(done.pid).toBeGreaterThan(0);
    expect(processAlive(done.pid!)).toBe(false);
  });

  it.skipIf(process.getuid?.() === 0)('another user\'s process (EPERM) counts as alive', () => {
    expect(processAlive(1)).toBe(true);
  });

  it('the sweep, the backup lock and the embedder use it, with no copy of their own', () => {
    for (const f of ['src/providers/localDockerProvider.ts', 'src/orchestrator/backups/backupFiles.ts', 'src/embedder/embedder.ts']) {
      const src = readFileSync(f, 'utf8');
      expect(src, f).toMatch(/import \{ processAlive \} from '(?:\.\.\/)+domain\/processAlive\.js';/);
      expect(src, f).not.toMatch(/process\.kill\([^)]*, 0\)/);
    }
  });

  it('a file\'s writer runs only if it wrote the file since this machine started (HB-1726 review 1)', () => {
    expect(writerAlive(process.pid, Date.now())).toBe(true);
    expect(writerAlive(process.pid)).toBe(true);
    // Before the boot, its id is any process's since: this one's included.
    expect(writerAlive(process.pid, Date.now() - uptime() * 1000 - 3_600_000)).toBe(false);
    const done = spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' });
    expect(writerAlive(done.pid!, Date.now())).toBe(false);
  });

  it.each(['linux', 'darwin', 'unavailable'] as const)('recognises a live holder across a forward clock step (%s, HB-1761)', async platform => {
    const id = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const dir = mkdtempSync(join(tmpdir(), 'hb-mark-'));
    const db = join(dir, 'fixture.sqlite');
    const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
    vi.resetModules();
    vi.doMock('node:fs', async original => {
      const fs = await original<typeof import('node:fs')>();
      return { ...fs, readFileSync: (path: string, encoding: 'utf8') => {
        if (path !== '/proc/sys/kernel/random/boot_id') return fs.readFileSync(path, encoding);
        if (platform !== 'linux') throw new Error('no boot id');
        return id;
      } };
    });
    const sysctl = vi.fn(() => id.toUpperCase() + '\n');
    vi.doMock('node:child_process', async original => ({ ...await original<object>(), execFileSync: sysctl }));
    try {
      const marks = await import('../src/ops/publicOffMark.js');
      Object.defineProperty(process, 'platform', { value: platform === 'darwin' ? 'darwin' : 'linux' });
      expect(marks.markUnkeptOff(db)).toBe(true);
      if (platform === 'darwin') expect(sysctl).toHaveBeenCalledWith('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'], expect.anything());
      const prefix = `${db}.public-off-unkept.${process.pid}.`;
      const path = prefix + (platform === 'unavailable' ? 'unknown' : id);
      expect(readdirSync(dir)).toEqual([path.slice(dir.length + 1)]);
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + (uptime() + 3600) * 1000);
      const live = () => marks.unkeptOffHolders(db)[0]?.running;
      expect(live()).toBe(true);
      const other = prefix + '00000000-0000-0000-0000-000000000000';
      renameSync(path, other);
      expect(live()).toBe(platform === 'unavailable');
      renameSync(other, prefix + 'unknown');
      expect(live()).toBe(true);
    } finally {
      Object.defineProperty(process, 'platform', original);
      vi.doUnmock('node:fs');
      vi.doUnmock('node:child_process');
      vi.restoreAllMocks();
      vi.resetModules();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('schema copies share the writer check and exclude their own prior attempt (HB-1761)', async () => {
    const shared = await import('../src/domain/processAlive.js');
    const check = vi.spyOn(shared, 'writerAlive');
    const { writerRunning } = await import('../src/store/schemaCopy.js');
    expect(writerRunning(process.pid)).toBe(false);
    expect(check).not.toHaveBeenCalled();
    for (const pid of [0, -1, 1.5, NaN, 2 ** 32]) expect(writerRunning(pid)).toBe(false);
    expect(writerRunning(process.ppid)).toBe(writerAlive(process.ppid));
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error(), { code: 'ENOSYS' }); });
    try {
      expect(writerRunning(process.pid, Date.now())).toBe(false);
      expect(kill).not.toHaveBeenCalled();
      expect(writerRunning(process.ppid, Date.now())).toBe(true);
      expect(kill).toHaveBeenCalledWith(process.ppid, 0);
      check.mockReturnValueOnce(true);
      expect(writerRunning(process.ppid, 0)).toBe(true);
      expect(check).toHaveBeenLastCalledWith(process.ppid, 0, undefined, true);
    } finally { kill.mockRestore(); check.mockRestore(); }
  });

  it('the doctor\'s reading of an Off nothing could keep uses it, with no copy of its own (HB-1726 review 1)', () => {
    expect(readFileSync('src/ops/publicOffMark.ts', 'utf8')).toMatch(/import \{ machineBootId, writerAlive \} from '\.\.\/domain\/processAlive\.js';/);
    for (const f of ['src/ops/publicOffMark.ts', 'src/doctor.ts']) expect(readFileSync(f, 'utf8'), f).not.toMatch(/process\.kill\([^)]*, 0\)/);
  });
});

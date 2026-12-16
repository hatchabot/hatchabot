import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { uptime } from 'node:os';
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

  it('the doctor\'s reading of an Off nothing could keep uses it, with no copy of its own (HB-1726 review 1)', () => {
    expect(readFileSync('src/ops/publicOffMark.ts', 'utf8')).toMatch(/import \{ writerAlive \} from '\.\.\/domain\/processAlive\.js';/);
    for (const f of ['src/ops/publicOffMark.ts', 'src/doctor.ts']) expect(readFileSync(f, 'utf8'), f).not.toMatch(/process\.kill\([^)]*, 0\)/);
  });
});

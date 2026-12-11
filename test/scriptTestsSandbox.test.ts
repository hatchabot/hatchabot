import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readdirSync, readlinkSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fixtureShell, readerHome, readerOptions } from './helpers/scriptEnv.js';

/**
 * A test that runs one of the real shell scripts builds the script's
 * environment from scratch (test/helpers/scriptEnv.ts). Spread in from
 * process.env, a HATCHABOT_DB or HATCHABOT_BACKUP_DIR exported in the shell
 * that ran `npm test` reached the script — and uninstall.sh --purge would have
 * deleted that real data directory (review, 2026-10-09).
 */
describe('script tests stay in their sandbox', () => {
  it('gives reader children a private home, cwd and only fixture inputs', async () => {
    const dir = mkdtempSync(resolve(tmpdir(), 'hb-reader-'));
    onTestFinished(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });
    vi.stubEnv('MODE', 'stats');
    const coverage = join(dir, 'parent-coverage');
    mkdirSync(coverage);
    vi.stubEnv('NODE_V8_COVERAGE', coverage);
    vi.stubEnv('TMPDIR', relative(process.cwd(), dir));
    const home = readerHome('home-');
    expect(dirname(home)).toBe(dir);
    const { cwd, env } = readerOptions(home, { SLUG: 'kitchen' });
    expect(cwd).toBe(home);
    expect(env).toMatchObject({ HOME: home, TMPDIR: home, PATH: '', SLUG: 'kitchen' });
    expect(env).not.toHaveProperty('MODE');
    await promisify(execFile)(process.execPath, ['-e', "require('node:fs').writeFileSync('result', process.env.SLUG)"], { cwd, env });
    expect(readFileSync(join(home, 'result'), 'utf8')).toBe('kitchen');
    expect(readdirSync(coverage)).toEqual([]);
  });

  it('tries both system tool folders and refuses a missing executable', () => {
    const root = mkdtempSync(join(tmpdir(), 'hb-fixture-shell-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    for (const folder of ['bin', 'usr/bin']) {
      const dir = join(root, folder);
      mkdirSync(dir, { recursive: true });
      const sh = join(dir, 'sh');
      writeFileSync(sh, '#!/bin/sh\n', { mode: 0o755 });
      const shell = fixtureShell(mkdtempSync(join(root, 'home-')), ['sh'], root);
      expect(readlinkSync(join(shell.env.PATH!, 'sh'))).toBe(sh);
      rmSync(sh);
    }
    const missing = mkdtempSync(join(root, 'missing-'));
    expect(() => fixtureShell(missing, ['sh'], root)).toThrow(/Missing executable for fixture tool sh/);
    expect(readdirSync(join(missing, 'bin'))).toEqual([]);
  });

  it('no test that runs install.sh or a scripts/*.sh hands it process.env', () => {
    const offenders = readdirSync('test')
      .filter((f) => f.endsWith('.test.ts') && f !== 'scriptTestsSandbox.test.ts')
      .filter((f) => {
        const src = readFileSync(`test/${f}`, 'utf8');
        return /scripts\/[\w-]+\.sh|scripts', '[\w-]+\.sh|\binstall\.sh\b/.test(src) && /\.\.\.process\.env\b/.test(src);
      });
    expect(offenders).toEqual([]);
  });
});

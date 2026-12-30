import { describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
// @ts-expect-error — a plain .mjs script, no types
import { copyCheckout, keyOf, refused, shuffled, sites } from '../scripts/nightly-mutants.mjs';

/**
 * scripts/nightly-mutants.mjs: which changes it makes, and which files it leaves
 * alone. No mutant runs here.
 */
type Site = { start: number; end: number; put: string; was: string; line: number; text: string };
const REPO = resolve(import.meta.dirname, '..');
const found = (source: string) => (sites(source) as Site[]).map((s) => `${s.line}: ${s.was} -> ${s.put}`);

describe('the nightly mutation check', () => {
  it('changes comparisons, sums, both-or-either and booleans, each at its own operator', () => {
    expect(found('const a = (x /* < */) < 3;\nconst b = y && z;\nconst c = n + 1;\nconst d = true;'))
      .toEqual(['1: < -> <=', '2: && -> ||', '3: + -> -', '4: true -> false']);
    const source = 'const a = (x /* < */) < 3;';
    const [s] = sites(source) as Site[];
    expect(source.slice(0, s!.start) + s!.put + source.slice(s!.end)).toBe('const a = (x /* < */) <= 3;');
  });

  it('leaves types and joined text alone: a change there is no rule', () => {
    expect(found("type T = { a: true };\nconst s = 'a' + b + 'c';\nconst t = `a` + b;")).toEqual([]);
  });

  it('never changes a file that starts programs, writes files or opens connections', () => {
    expect(refused('src/providers/localDockerProvider.ts')).toMatch(/machine or the network/);
    expect(refused('src/ops/tailnet.ts')).toMatch(/machine or the network/);
    expect(refused('src/domain/slug.ts')).toBeNull();
    const run = (...args: string[]) => spawnSync(process.execPath, [join(REPO, 'scripts', 'nightly-mutants.mjs'), ...args], { encoding: 'utf8', timeout: 25_000 });
    const asked = run('--file', 'src/ops/tailnet.ts');
    expect(asked.status).toBe(2);
    expect(asked.stderr).toMatch(/machine or the network/);
    const list = run('--list').stdout.trim().split('\n');
    expect(list).toContain('src/domain/slug.ts');
    expect(list.filter((f) => refused(f))).toEqual([]);
  });

  it('draws the same sample for the same night, and names a survivor without its line number', () => {
    const list = Array.from({ length: 30 }, (_, i) => i);
    expect(shuffled(list, '2026-12-24')).toEqual(shuffled(list, '2026-12-24'));
    expect(shuffled(list, '2026-12-24')).not.toEqual(shuffled(list, '2026-12-25'));
    const at = (source: string) => keyOf('a.ts', (sites(source) as Site[])[0]);
    expect(at('const a = x < 3;')).toBe(at('\n\nconst a = x < 3;'));
  });

  it('tests a whole copy of the checkout: a test that reads docker/ or install.sh does not fail there', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-nightly-copy-'));
    const tracked = (cwd: string) => execFileSync('git', ['ls-files', '-z'], { cwd, encoding: 'utf8' }).split('\0').filter(Boolean);
    try {
      copyCheckout(dir);
      const there = new Set(tracked(dir));
      expect(tracked(REPO).filter((f) => existsSync(join(REPO, f)) && !there.has(f))).toEqual([]);
      for (const f of ['docker/Dockerfile.runtime', 'install.sh', 'README.md', '.gitignore']) expect(there.has(f), f).toBe(true);
      expect([...there].filter((f) => f.startsWith('node_modules'))).toEqual([]);
      expect(existsSync(join(dir, 'node_modules', 'vitest'))).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

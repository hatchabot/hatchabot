import { afterAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkoutFiles, gained, trackedFiles } from './support/checkoutStaysClean.js';

/**
 * The check that a test run leaves the checkout as it found it (HB-1550,
 * test/support/checkoutStaysClean.ts), on a made-up checkout: a repository of
 * the test's own, made with no global or system git config, a HOME of its own
 * and hooks off.
 */
const scratch = mkdtempSync(join(tmpdir(), 'hb-clean-check-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const home = join(scratch, 'home'), repo = join(scratch, 'repo');
mkdirSync(home); mkdirSync(repo);
const git = (...args: string[]) => spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-C', repo, ...args], {
  encoding: 'utf8', env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, XDG_CONFIG_HOME: home, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
});
const put = (p: string, text = 'x') => { mkdirSync(join(repo, p, '..'), { recursive: true }); writeFileSync(join(repo, p), text); };
/** Written long before the run, as a file left by an earlier one is. */
const LONG_AGO = new Date('2026-01-02T03:04:05Z');
const aged = (p: string) => utimesSync(join(repo, p), LONG_AGO, LONG_AGO);

expect(git('init', '-q').status).toBe(0);
put('.gitignore', '/data/\n');
put('src/app.ts', 'export {};\n');
put('data/embed/keys.json', '{}');   // a leftover of an earlier run: ignored, there before this one
put('notes.txt', 'mine');            // untracked, not ignored
put('.git/info/made-up', 'git');     // git's own: never listed
put('node_modules/a/index.js');      // a link in a worktree: never listed
put('.claude/worktrees/w/x.ts');     // Claude Code's worktrees: never listed
put('test-results/junit.xml');       // the run's own report: never listed
mkdirSync(join(repo, 'far')); put('far/inside.ts');
symlinkSync(join(repo, 'far'), join(repo, 'link'));
expect(git('add', '.gitignore', 'src/app.ts', 'far/inside.ts').status).toBe(0);
for (const p of ['.gitignore', 'src/app.ts', 'data/embed/keys.json', 'notes.txt', 'far/inside.ts']) aged(p);

describe('the check that a run leaves the checkout as it was (HB-1550)', () => {
  it('lists every file with when it was written, links as files, and not git\'s, node_modules, worktrees or the report', () => {
    const files = checkoutFiles(repo);
    expect([...files.keys()].sort()).toEqual(['.gitignore', 'data/embed/keys.json', 'far/inside.ts', 'link', 'notes.txt', 'src/app.ts']);
    expect(files.get('data/embed/keys.json')).toBe(LONG_AGO.getTime());
  });

  it('git says which files it tracks; where it cannot, there are none', () => {
    expect([...trackedFiles(repo)!].sort()).toEqual(['.gitignore', 'far/inside.ts', 'src/app.ts']);
    expect(trackedFiles(home)).toBeNull();
  });

  it('a file that appeared, or one git does not track written again during the run, is named; a tracked file edited then is not', () => {
    const before = checkoutFiles(repo);
    const since = Date.now() - 1_000; // as the check takes it: a file's time is from a coarser clock
    put('data/embed/keys.json', '{"again":1}'); // HB-1550's leftover, written again: caught though it was there before
    put('notes.txt', 'changed');                // untracked, not ignored: caught too
    put('src/app.ts', 'export const a = 1;\n');  // someone editing the code while the tests run
    put('data/embed/guests.json', '[]');         // new
    const after = checkoutFiles(repo);
    expect(gained(before, after, since, trackedFiles(repo))).toEqual(['data/embed/guests.json', 'data/embed/keys.json (written again)', 'notes.txt (written again)']);
    // Where git cannot say what it tracks, the edited code file is named as well.
    expect(gained(before, after, since, null)).toContain('src/app.ts (written again)');
    // Nothing written: nothing named.
    expect(gained(after, checkoutFiles(repo), since, trackedFiles(repo))).toEqual([]);
  });

  it('a file whose time changed only to before the run is not one the run wrote', () => {
    put('notes.txt', 'set back');
    const before = checkoutFiles(repo);
    const since = Date.now() - 1_000;
    aged('notes.txt');
    expect(gained(before, checkoutFiles(repo), since, trackedFiles(repo))).toEqual([]);
  });
});

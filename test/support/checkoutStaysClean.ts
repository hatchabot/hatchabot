import { spawnSync } from 'node:child_process';
import { lstatSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * A test run leaves the checkout as it found it (HB-1550). A test that writes
 * into it (a data/ folder, a file beside the code) has reached outside its
 * sandbox: data/ is ignored by git, so `npm test` kept leaving
 * data/embed/keys.json and guests.json behind and nothing said so. This is
 * vitest's globalSetup: the files of the checkout are listed, with their
 * times, before the run and after it, and the run fails, naming them, when a
 * file appeared, or when a file git does not track (ignored or untracked) was
 * written during it: a checkout that already has a leftover is caught when a
 * test writes it again. A file git tracks may change: someone may be editing
 * the code while the tests run.
 *
 * Skipped: git's own folder, node_modules (a link in a worktree), Claude
 * Code's worktrees under .claude, and test-results/ (the run's own report,
 * vitest.config.ts).
 */
const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const SKIP = new Set(['.git', 'node_modules', '.claude', 'test-results']);

/** Every file under the checkout, as a path from its root, with the time it was last written; links are listed, never followed. */
export function checkoutFiles(root = ROOT, dir = root, out = new Map<string, number>()): Map<string, number> {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (dir === root && SKIP.has(e.name)) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) checkoutFiles(root, p, out);
    else {
      try { out.set(relative(root, p), lstatSync(p).mtimeMs); } catch { /* gone while listed */ }
    }
  }
  return out;
}

/** The files git tracks in `root`, or null where it cannot say (not a work tree, no git): then every file counts as not tracked. */
export function trackedFiles(root = ROOT): Set<string> | null {
  const r = spawnSync('git', ['-C', root, 'ls-files', '-z'], { encoding: 'utf8' });
  return r.status === 0 ? new Set(r.stdout.split('\0').filter(Boolean)) : null;
}

/**
 * What the run did to the checkout: the files in `after` that `before` did not
 * have, and those git does not track that were written again at or after
 * `since` (the run's start, Date.now()), each once, sorted.
 */
export function gained(before: Map<string, number>, after: Map<string, number>, since = -Infinity, tracked: Set<string> | null = null): string[] {
  const out: string[] = [];
  for (const [f, t] of after) {
    const was = before.get(f);
    if (was === undefined) out.push(f);
    else if (t !== was && t >= since && !tracked?.has(f)) out.push(`${f} (written again)`);
  }
  return out.sort();
}

export default function setup(): () => void {
  // A second early: a file's time comes from the kernel's coarser clock, a tick behind Date.now().
  const since = Date.now() - 1_000;
  const before = checkoutFiles();
  return () => {
    try {
      const added = gained(before, checkoutFiles(), since, trackedFiles());
      if (!added.length) return;
      console.error([
        '',
        `The test run wrote into the checkout (HB-1550): ${added.length} file${added.length === 1 ? '' : 's'}:`,
        ...added.slice(0, 20).map((f) => `  ${f}`),
        ...(added.length > 20 ? [`  … and ${added.length - 20} more`] : []),
        'A test keeps its files in a temp folder (mkdtempSync(join(tmpdir(), …)), test/helpers/scriptEnv.ts for scripts).',
        'Remove them, then find the test: run the files one at a time and see which one makes them.',
        'If you made or changed them yourself while the tests ran (a file git does not track yet), commit or move them and run again.',
      ].join('\n'));
      process.exitCode = 1;
    } catch (err) {
      // Thrown here, Vitest only reports "error during close" and exits 0.
      console.error(`\nThe check that the test run left the checkout as it was (HB-1550) could not run: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
      process.exitCode = 1;
    }
  };
}

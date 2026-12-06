import { describe, expect, it } from 'vitest';
import { readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { uiFilesIn } from '../scripts/ui-scenarios.mjs';

/**
 * A test file is named after the feature it tests, not the audit, review or
 * night that found the bug (HB-1633). Someone changing the sign-in looks for
 * the sign-in's tests; a file named after a date holds Telegram, folders and
 * the console proxy side by side, and none of them is found there. A test a
 * review asks for goes in the feature's file (`test/<feature>.test.ts`),
 * under a `describe` that may name the HB id or the date: that is history,
 * the file name is where it lives.
 *
 * A name is refused when one of its words (split at capitals, digits and
 * punctuation, in the file name and in each folder under the repo) is audit,
 * night, review, wave or their plurals, or a run of four digits (a year, or a
 * date). Whole words, so a feature's preview, nightly backup or wavelength
 * passes; and a test named after a module of src/ (`modelReview.test.ts` for
 * src/orchestrator/usage/modelReview.ts) is named after its feature whatever
 * its words, though not the folders it is in (`test/audit-2026/store.test.ts`
 * is refused). Every file Vitest runs is checked, as Vitest finds them (its
 * default include: `*.test.*` and `*.spec.*` anywhere in the repo, less what
 * vitest.config.ts excludes). When this check came in (2026-12-04), 21 files
 * had such a name; HB-1633 moved their cases into the features' files, and
 * none is left.
 *
 * The click-through's scenario files (`scripts/ui/*.js`, run in the order
 * UI_FILES in scripts/ui-clickthrough.mjs gives) are held to the same rule:
 * five were named after audits, and HB-1633 moved their 133 scenarios into
 * the files of the features they click through.
 */
const AUDIT_WORDS = new Set(['audit', 'audits', 'night', 'nights', 'review', 'reviews', 'wave', 'waves']);
const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$/;
/** Never walked: what Vitest excludes (vitest.config.ts and its defaults) and what git does not hold. */
const SKIP_DIRS = new Set(['node_modules', '.git', '.claude', 'review-artifacts', 'dist', 'coverage', 'test-results', 'data']);

const ROOT = resolve(import.meta.dirname, '..');

function walk(dir: string, keep: (name: string) => boolean): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.isDirectory()) return SKIP_DIRS.has(e.name) ? [] : walk(join(dir, e.name), keep);
    return keep(e.name) ? [relative(ROOT, join(dir, e.name))] : [];
  });
}

/** The words of a name: `publicReview2` is public, review, 2; `audit2026-10-23` is audit, 2026, 10, 23. */
const wordsOf = (name: string) => name.split(/[^A-Za-z0-9]+|(?<=[a-z])(?=[A-Z])|(?<=[A-Za-z])(?=[0-9])|(?<=[0-9])(?=[A-Za-z])/)
  .filter(Boolean).map((w) => w.toLowerCase());

const SRC_MODULES = new Set(walk(join(ROOT, 'src'), (n) => /\.ts$/.test(n)).map((f) => f.split('/').pop()!.replace(/\.ts$/, '')));

const auditWord = (part: string) => wordsOf(part).some((w) => AUDIT_WORDS.has(w) || /^\d{4,}$/.test(w));

/** A kebab-case name as a module's camelCase one: `model-review` is `modelReview`. */
const camel = (name: string) => name.replace(/-([a-z0-9])/g, (_, c: string) => c.toUpperCase());

/**
 * Only the file's own name is let off for a module's: a folder named after an audit is refused whatever is in it.
 * The click-through's files are kebab-case (`model-review.js`) and src/'s modules camelCase, so the name is compared both ways.
 */
const namedAfterAnAudit = (file: string, ending: RegExp = TEST_FILE) => {
  const parts = file.split('/');
  const base = parts.pop()!.replace(ending, '');
  return parts.some(auditWord) || (!SRC_MODULES.has(base) && !SRC_MODULES.has(camel(base)) && auditWord(base));
};

describe('test files are named after features (HB-1633)', () => {
  const files = walk(ROOT, (n) => TEST_FILE.test(n));

  it('reads the test files, and the rule refuses what it means to', () => {
    expect(files.length).toBeGreaterThan(400);
    expect(files).toContain('test/testFileNames.test.ts');
    for (const bad of ['audit2026-10-23', 'nightAuth', 'publicReview2', 'reviewAuth', 'storeAudit2026-09-11', 'pairingStore2026_9', 'wave3Fixes', 'deepAuditRuntime'])
      expect(namedAfterAnAudit(`test/${bad}.test.ts`), bad).toBe(true);
    for (const bad of ['test/audit-2026/signIn.test.ts', 'test/fixtures/nightFixes.test.ts', 'test/publicReview.spec.ts', 'scripts/wave3.test.mjs', 'test/nightAuth.test.tsx'])
      expect(namedAfterAnAudit(bad), bad).toBe(true);
    // A module's name lets off the file's own name, not the folders it is in.
    expect(SRC_MODULES.has('store') && SRC_MODULES.has('modelReview')).toBe(true);
    for (const bad of ['test/audit-2026/store.test.ts', 'test/review/modelReview.test.ts', 'test/night/fixes/store.spec.ts'])
      expect(namedAfterAnAudit(bad), bad).toBe(true);
    expect(namedAfterAnAudit('test/store/modelReview.test.ts')).toBe(false);
    for (const good of ['signIn', 'publicGate', 'archiveRoundTrip', 'agentClasses', 'schemaVersion', 'peerAddress', 'imagePreview', 'nightlyBackups', 'reviewers', 'oauth2', 'modelReview'])
      expect(namedAfterAnAudit(`test/${good}.test.ts`), good).toBe(false);
  });

  it('has no test file named after a date, an audit, a night or a review', () => {
    expect(files.filter((f) => namedAfterAnAudit(f)), 'Name a test file after the feature it tests (test/<feature>.test.ts), and put a review\'s cases in the feature\'s file; a describe may name the HB id or the date. See test/testFileNames.test.ts.').toEqual([]);
  });
});

describe('the click-through\'s scenario files are named after features too (HB-1633)', () => {
  const UI_FILE = /\.js$/;
  const ui = uiFilesIn(join(ROOT, 'scripts', 'ui')).map((f) => `scripts/ui/${f}`);

  it('reads them, and the rule refuses what it means to', () => {
    expect(ui.length).toBeGreaterThan(20);
    expect(ui).toContain('scripts/ui/shared.js');
    for (const bad of ['audit-2026-10-20', 'audit-2026-11-23', 'nightFixes', 'review-wave-3', 'fixes-2026-12'])
      expect(namedAfterAnAudit(`scripts/ui/${bad}.js`, UI_FILE), bad).toBe(true);
    for (const good of ['shared', 'agent-files', 'sign-in-and-accounts', 'held-reads', 'later-fixes', 'phone', 'run'])
      expect(namedAfterAnAudit(`scripts/ui/${good}.js`, UI_FILE), good).toBe(false);
    // A module's name, in the files' kebab-case or as src/ has it, lets the file off; not a folder, nor other words.
    expect(SRC_MODULES.has('modelReview')).toBe(true);
    for (const good of ['model-review', 'modelReview']) expect(namedAfterAnAudit(`scripts/ui/${good}.js`, UI_FILE), good).toBe(false);
    for (const bad of ['scripts/ui/review-model.js', 'scripts/ui/model-reviews.js', 'scripts/ui/audit/model-review.js'])
      expect(namedAfterAnAudit(bad, UI_FILE), bad).toBe(true);
    expect(namedAfterAnAudit('test/model-review.test.ts')).toBe(false);
  });

  it('has no scenario file named after a date, an audit, a night or a review', () => {
    expect(ui.filter((f) => namedAfterAnAudit(f, UI_FILE)), 'Name a scenario file of scripts/ui/ after the feature it clicks through, and put a review\'s scenarios in that feature\'s file (UI_FILES in scripts/ui-clickthrough.mjs says what each holds). See test/testFileNames.test.ts.').toEqual([]);
  });
});

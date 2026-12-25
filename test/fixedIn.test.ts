import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { entriesOf, fillLine, MARKER, pendingClauses } from '../scripts/fixed-in.mjs';
import { fixtureBin, fixtureToolPath, readerHome, scriptEnv } from './helpers/scriptEnv.js';

vi.setConfig({ testTimeout: 30_000 });

/**
 * scripts/fixed-in.mjs (HB-1925): a release names itself in the playbook's
 * "Fixed in" markers added or changed since the release before it, and leaves
 * older ones as they are. Run in a throwaway repository (a temp HOME, git
 * with no hooks and no user config, only git on PATH, a bare fixture repo
 * as origin, the script copied in), with made-up entries; nothing here is
 * the real playbook.
 */
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const entry = (title: string, fixed: string, check = 'the tile says so.') => `### ${title}\n\n- **Check:** ${check}\n- **Cause:** a cause.\n- **Fix:** a fix.\n- **Fixed in:** ${fixed}\n- **Code:** \`src/example.ts\`\n`;
const area = (title: string, ...entries: string[]) => `# Troubleshooting: ${title}\n\nCovers: ${title}.\n\n## ${title}\n\n${entries.join('\n')}`;

function repo({ origin = true } = {}) {
  const root = readerHome('hb-fixed-in-'); dirs.push(root);
  const home = join(root, 'home'); mkdirSync(home);
  const work = join(root, 'work'); mkdirSync(join(work, 'scripts'), { recursive: true });
  mkdirSync(join(work, 'docs', 'troubleshooting'), { recursive: true });
  writeFileSync(join(work, 'scripts', 'fixed-in.mjs'), readFileSync('scripts/fixed-in.mjs'));
  // Only git: the script runs nothing else, and nothing of the host's PATH is reached.
  const env = scriptEnv(home, fixtureToolPath(fixtureBin(root, dirs), ['git']));
  const gitIn = (cwd: string, ...args: string[]) => {
    const r = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  const git = (...args: string[]) => gitIn(work, ...args);
  git('init', '-q', '-b', 'main');
  const bare = join(root, 'origin.git');
  if (origin) { gitIn(root, 'init', '-q', '--bare', '-b', 'main', bare); git('remote', 'add', 'origin', bare); }
  const put = (file: string, text: string) => writeFileSync(join(work, file), text);
  const read = (file: string) => readFileSync(join(work, file), 'utf8');
  const commit = (msg: string) => { git('add', '-A'); git('commit', '-q', '-m', msg); };
  /** A release: committed, tagged, and the tag on origin. */
  const release = (v: string) => { commit(`Release v${v}`); git('tag', `v${v}`); if (origin) git('push', '-q', 'origin', 'main', `v${v}`); };
  const run = (...args: string[]) => {
    const r = spawnSync(process.execPath, [join(work, 'scripts', 'fixed-in.mjs'), ...args], { cwd: work, env, encoding: 'utf8' });
    return { status: r.status, out: r.stdout + r.stderr };
  };
  return { root, work, bare, env, git, gitIn, put, read, commit, release, run };
}

const A = 'docs/troubleshooting/agents.md', B = 'docs/troubleshooting/usage.md';
const FENCED = '### How to write one\n\nAn entry\'s field, before its release:\n\n```markdown\n- **Fixed in:** — (unreleased, HB-NNNN)\n```\n';

describe('scripts/fixed-in.mjs X.Y.Z names the release in the markers added or changed since the release before it (HB-1925)', () => {
  /**
   * v1.0.0 has "Old fix", "Moved fix" (moved to another file since), "Retitled
   * fix" (retitled since, its other lines the same), "Changed fix" and
   * "Mixed fix" as markers, and a fenced example. Since then: "New fix" and
   * "Awaiting fix" added, "Changed fix" changed, "Mixed fix" given a second
   * clause, "Wrapped fix" added with its field on two lines, and "Work in
   * progress" written but not committed: it goes in the version commit too.
   */
  function history({ mixed = true } = {}) {
    const r = repo();
    r.put(A, area('Agents', entry('Old fix', '— (unreleased, HB-0001).'), entry('A setting, not a fix', '—'), entry('Changed fix', '— (unreleased, HB-0004).'),
      entry('Moved fix', '— pending release (HB-0005).'), entry('Retitled fix', '— (HB-0008, pending release)', 'the retitled one says so.'),
      entry('Mixed fix', '— (HB-1720, pending release)'), FENCED));
    r.put(B, area('Usage', entry('Released long ago', '`v0.9.0` (HB-0000).')));
    r.release('1.0.0');
    r.put(A, area('Agents', entry('Old fix', '— (unreleased, HB-0001).'), entry('A setting, not a fix', '—'), entry('Changed fix', '— (unreleased, HB-0004 and HB-0006).'),
      entry('A new name for the fix', '— (HB-0008, pending release)', 'the retitled one says so.'),
      entry('Mixed fix', mixed ? '— (HB-1720, pending release); `EXAMPLE=1` alone: — (HB-1725, unreleased)' : '— (HB-1720, pending release)'),
      entry('New fix', '`v1.0.0` for one case. The other is unreleased (HB-0003).'), FENCED,
      entry('Wrapped fix', '— (HB-0009,\n  pending release)')));
    r.put(B, area('Usage', entry('Released long ago', '`v0.9.0` (HB-0000).'), entry('Moved fix', '— pending release (HB-0005).'), entry('Awaiting fix', '— awaiting release (HB-0010).')));
    r.commit('Fixes since v1.0.0');
    // Not committed yet: written into the version commit, so this release ships it.
    r.put(B, r.read(B) + '\n' + entry('Work in progress', '— (unreleased, HB-0007).'));
    return r;
  }

  it('fills only what is new since v1.0.0, a wrapped field made one line; older markers, a fenced example and a field with an older clause stay', () => {
    const r = history();
    const res = r.run('1.1.0');
    const agents = r.read(A), usage = r.read(B);
    // New since v1.0.0: this release.
    expect(agents).toContain('### New fix\n\n- **Check:** the tile says so.\n- **Cause:** a cause.\n- **Fix:** a fix.\n- **Fixed in:** `v1.0.0` for one case. The other is in `v1.1.0` (HB-0003).\n- **Code:**');
    expect(agents).toContain('- **Fixed in:** `v1.1.0` (HB-0004 and HB-0006).\n');
    expect(agents).toContain('### Wrapped fix\n\n- **Check:** the tile says so.\n- **Cause:** a cause.\n- **Fix:** a fix.\n- **Fixed in:** `v1.1.0` (HB-0009)\n- **Code:**');
    expect(usage).toContain('- **Fixed in:** `v1.1.0` (HB-0010).\n');
    expect(usage).toContain('### Work in progress\n\n- **Check:** the tile says so.\n- **Cause:** a cause.\n- **Fix:** a fix.\n- **Fixed in:** `v1.1.0` (HB-0007).\n');
    // There at v1.0.0 already: left, moved to another file or retitled too.
    expect(agents).toContain('### Old fix\n\n- **Check:** the tile says so.\n- **Cause:** a cause.\n- **Fix:** a fix.\n- **Fixed in:** — (unreleased, HB-0001).\n');
    expect(usage).toContain('### Moved fix\n\n- **Check:** the tile says so.\n- **Cause:** a cause.\n- **Fix:** a fix.\n- **Fixed in:** — pending release (HB-0005).\n');
    expect(agents).toContain('### A new name for the fix\n\n- **Check:** the retitled one says so.\n- **Cause:** a cause.\n- **Fix:** a fix.\n- **Fixed in:** — (HB-0008, pending release)\n');
    // A fenced example is no marker; a setting, a released one and a field with an older clause beside a new one are left too.
    expect(agents).toContain('```markdown\n- **Fixed in:** — (unreleased, HB-NNNN)\n```\n');
    expect(agents).toContain('### A setting, not a fix\n\n- **Check:** the tile says so.\n- **Cause:** a cause.\n- **Fix:** a fix.\n- **Fixed in:** —\n');
    expect(usage).toContain('- **Fixed in:** `v0.9.0` (HB-0000).\n');
    expect(agents).toContain('- **Fixed in:** — (HB-1720, pending release); `EXAMPLE=1` alone: — (HB-1725, unreleased)\n');
    expect(res.out).toContain('Filled 5 "Fixed in" marker(s) added or changed since v1.0.0 with `v1.1.0`, in 2 file(s).');
    expect(res.out).toContain('left, an older clause beside a new one (write `v1.1.0` for the new one by hand, leave the older): docs/troubleshooting/agents.md:');
    expect(res.out).toContain('(new: HB-1725, unreleased)');
    expect(res.out).toContain('3 older marker(s), there at v1.0.0 already, left as they are (--check lists them).');
    expect(res.status).toBe(1);
  });

  it('--dry-run says the same and writes nothing; a second run fills nothing more; with no mixed field it is done', () => {
    const r = history({ mixed: false });
    const before = r.read(A) + r.read(B);
    const dry = r.run('1.1.0', '--dry-run');
    expect(dry.out).toContain('Would fill 5 "Fixed in" marker(s) added or changed since v1.0.0 with `v1.1.0`, in 2 file(s).');
    expect(dry.status).toBe(0);
    expect(r.read(A) + r.read(B)).toBe(before);
    expect(r.run('1.1.0').status).toBe(0);
    const after = r.read(A) + r.read(B);
    const again = r.run('1.1.0');
    expect(again.out).toContain('No "Fixed in" marker added or changed since v1.0.0 to fill.');
    expect(r.read(A) + r.read(B)).toBe(after);
  });

  it('--check judges a commit against the release before it: refused while a new marker is left, not for older ones, which it lists', () => {
    const r = history({ mixed: false });
    r.commit('Work in progress (HB-0007)');
    const left = r.run('--check', '--version', '1.1.0');
    expect(left.status).toBe(1);
    expect(left.out).toContain('5 "Fixed in" field(s) added or changed since v1.0.0 still say a fix is unreleased at HEAD:');
    expect(left.out).toMatch(/docs\/troubleshooting\/usage\.md:\d+: - \*\*Fixed in:\*\* — awaiting release \(HB-0010\)\./);
    // The wrapped field, as one, at its first line.
    expect(left.out).toMatch(/docs\/troubleshooting\/agents\.md:\d+: - \*\*Fixed in:\*\* — \(HB-0009, pending release\)/);
    expect(r.run('1.1.0').status).toBe(0);
    r.commit('Release v1.1.0');
    const check = r.run('--check', '--version', '1.1.0');
    expect(check.status).toBe(0);
    expect(check.out).toContain('No "Fixed in" added or changed since v1.0.0 says a fix is unreleased at HEAD.');
    expect(check.out).toContain('4 older one(s), there at v1.0.0 already, left as they are (which release shipped them is not this check\'s):');
    expect(check.out).toMatch(/docs\/troubleshooting\/agents\.md:\d+: - \*\*Fixed in:\*\* — \(unreleased, HB-0001\)\./);
    const quiet = r.run('--check', '--version', '1.1.0', '--new-only');
    expect(quiet.out).toContain('4 older one(s), there at v1.0.0 already, left as they are (which release shipped them is not this check\'s).');
    expect(quiet.out).not.toContain('HB-0001');
    // Without --version, a tagged commit is judged against the tag before its own.
    r.git('tag', 'v1.1.0');
    expect(r.run('--check').out).toContain('since v1.0.0');
  });

  it('a field that kept its older clause once the new one is written by hand passes; one whose new clause is left does not', () => {
    const r = history();
    r.commit('Work in progress (HB-0007)');
    expect(r.run('1.1.0').status).toBe(1);
    expect(r.run('--check', '--version', '1.1.0', '--new-only').status).toBe(1);
    r.put(A, r.read(A).replace('`EXAMPLE=1` alone: — (HB-1725, unreleased)', '`EXAMPLE=1` alone: `v1.1.0` (HB-1725)'));
    r.commit('Release v1.1.0');
    expect(r.run('--check', '--version', '1.1.0', '--new-only').status).toBe(0);
  });

  it('origin has a release tag this clone lacks: stops before writing; a gap older than the previous release, an untagged version and no origin at all do not', () => {
    const r = history({ mixed: false });
    // v1.0.5 made in another clone, on origin only.
    const other = join(r.root, 'other');
    r.gitIn(r.root, 'clone', '-q', r.bare, other);
    r.gitIn(other, 'commit', '-q', '--allow-empty', '-m', 'Release v1.0.5');
    r.gitIn(other, 'tag', 'v1.0.5'); r.gitIn(other, 'push', '-q', 'origin', 'main', 'v1.0.5');
    const before = r.read(A) + r.read(B);
    const res = r.run('1.1.0');
    expect(res.status).toBe(2);
    expect(res.out).toContain('origin has v1.0.5, which this clone does not (its newest here: v1.0.0): git fetch --tags origin, then run this again.');
    expect(r.read(A) + r.read(B)).toBe(before);
    expect(r.run('--check', '--version', '1.1.0').status).toBe(2);
    // An older tag missing here does not change the release before this one.
    r.gitIn(other, 'tag', 'v0.5.0', 'HEAD~1'); r.gitIn(other, 'push', '-q', 'origin', 'v0.5.0');
    r.gitIn(r.bare, 'tag', '-d', 'v1.0.5');
    expect(r.run('1.1.0', '--dry-run').status).toBe(0);
    // No origin: the tags here are all there is.
    const lone = repo({ origin: false });
    lone.put(A, area('Agents', entry('Old fix', '— (unreleased, HB-0001).')));
    lone.release('1.0.0');
    lone.put(A, area('Agents', entry('Old fix', '— (unreleased, HB-0001).'), entry('New fix', '— (unreleased, HB-0002).')));
    const solo = lone.run('1.1.0');
    expect(solo.status, solo.out).toBe(0);
    expect(lone.read(A)).toContain('- **Fixed in:** `v1.1.0` (HB-0002).\n');
    expect(lone.read(A)).toContain('- **Fixed in:** — (unreleased, HB-0001).\n');
  });

  it('before any release, every marker is this one\'s; refuses a version not newer than the newest tag, a bad version and a stray option', () => {
    const first = repo();
    first.put(A, area('Agents', entry('First fix', '— (unreleased, HB-0001).')));
    first.commit('First');
    expect(first.run('0.1.0').status).toBe(0);
    expect(first.read(A)).toContain('- **Fixed in:** `v0.1.0` (HB-0001).\n');
    const r = history();
    const old = r.run('1.0.0');
    expect(old.status).toBe(2);
    expect(old.out).toContain('v1.0.0 is not newer than v1.0.0, the newest release tag here');
    for (const args of [['1.2'], ['1.2.0-rc.1'], [], ['1.2.0', '1.3.0'], ['1.2.0', '--bogus'], ['1.2.0', '--new-only'], ['--check', '1.2.0'], ['--check', '--version', 'x']]) expect(r.run(...args).status, args.join(' ')).toBe(2);
    expect(r.read(A)).toContain('— (unreleased, HB-0001).');
  });
});

describe('reading the playbook: by entry and field, fence-aware (HB-1925, review point 12)', () => {
  it('a fenced example is part of its entry, never a field or a heading; a wrapped field is one field', () => {
    const text = `### One\n\n- **Check:** x\n\n\`\`\`\n### Not a title\n- **Fixed in:** — (unreleased, HB-NNNN)\n\`\`\`\n\n- **Fixed in:** — (HB-0001,\n  pending release)\n- **Code:** y\n\n~~~~\n- **Fixed in:** — (unreleased)\n\`\`\`\n~~~~\n### Two\n\n- **Fixed in:** —\n`;
    const entries = entriesOf(text);
    expect(entries.map((e) => e.title)).toEqual(['One', 'Two']);
    expect(entries[0]!.field).toEqual({ from: 9, to: 11, text: '- **Fixed in:** — (HB-0001, pending release)' });
    expect(entries[1]!.field).toEqual({ from: 19, to: 20, text: '- **Fixed in:** —' });
  });
});

describe('every pending wording in use is a marker, found apart from MARKER (HB-1925, review point 5)', () => {
  // The words the playbook has used to say a fix is not out yet, listed here by hand, not from the script.
  it.each([
    ['— (unreleased, HB-1).', 'unreleased, HB-1'],
    ['— (HB-1, pending release)', 'HB-1, pending release'],
    ['— pending release (HB-1).', 'pending release (HB-1)'],
    ['— awaiting release (HB-1).', 'awaiting release (HB-1)'],
    ['`v1.0.0` for one case. The rest is awaiting release (HB-1).', 'The rest is awaiting release (HB-1)'],
    ['`v1.0.0` for one. HB-1 also locks Save (awaiting release).', 'HB-1 also locks Save (awaiting release)'],
    ['— updated live harness (HB-1, pending integration).', 'HB-1, pending integration'],
    ['`v1.0.0` (HB-1), with shell quoting in the next release (HB-2).', '`v1.0.0` (HB-1), with shell quoting in the next release (HB-2)'],
    ['`v1.0.0` for one view. On the HB-1671 branch, removal names one path.', 'On the HB-1671 branch, removal names one path'],
    ['`v1.0.0` (HB-1). Pending release (HB-2) also covers an error.', 'Pending release (HB-2) also covers an error'],
  ])('%s', (field, clause) => {
    expect(pendingClauses(`- **Fixed in:** ${field}`)).toEqual([clause]);
    expect(fillLine(`- **Fixed in:** ${field}`, '9.9.9')).toMatch(/`v9\.9\.9`/);
  });
});

describe('fillLine: the words a marker has used, and the release in their place (HB-1925)', () => {
  const fill = (fixed: string) => fillLine(`- **Fixed in:** ${fixed}`, '2.3.4')?.replace('- **Fixed in:** ', '') ?? null;
  it.each([
    ['— (unreleased, HB-0081).', '`v2.3.4` (HB-0081).'],
    ['— (HB-1754, unreleased)', '`v2.3.4` (HB-1754)'],
    ['— (HB-1727, pending release)', '`v2.3.4` (HB-1727)'],
    ['— unreleased (HB-1832).', '`v2.3.4` (HB-1832).'],
    ['— pending release (HB-1838).', '`v2.3.4` (HB-1838).'],
    ['— (unreleased).', '`v2.3.4`.'],
    ['— unreleased.', '`v2.3.4`.'],
    ['— (pending release, S13 review).', '`v2.3.4` (S13 review).'],
    ['— (unreleased, HB-1716, HB-1718; a later case, HB-1721, pending release).', '`v2.3.4` (HB-1716, HB-1718; a later case, HB-1721).'],
    ['— (HB-1721, pending release: the words; the waits are HB-1718\'s)', '`v2.3.4` (HB-1721: the words; the waits are HB-1718\'s)'],
    ['— (HB-1720, pending release); `HATCHABOT_DOCKER_ROOTLESS=1` alone: — (HB-1725, unreleased)', '`v2.3.4` (HB-1720); `HATCHABOT_DOCKER_ROOTLESS=1` alone: `v2.3.4` (HB-1725)'],
    ['— updated live harness (HB-0066, pending integration).', '`v2.3.4` updated live harness (HB-0066).'],
    ['`v2.168.0`; the same-moment cases — (unreleased, HB-1708).', '`v2.168.0`; the same-moment cases — `v2.3.4` (HB-1708).'],
    ['`v2.168.0` for an import. Admission refusals — unreleased.', '`v2.168.0` for an import. Admission refusals — `v2.3.4`.'],
    ['`v2.170.0` for installed apps. Pausing older requests are unreleased (HB-0270).', '`v2.170.0` for installed apps. Pausing older requests are in `v2.3.4` (HB-0270).'],
    ['`v2.153.0` for one case. Retention is pending release (HB-1740).', '`v2.153.0` for one case. Retention is in `v2.3.4` (HB-1740).'],
    ['`v2.199.0` for Telegram. Slack and Discord are fixed pending release (HB-1519).', '`v2.199.0` for Telegram. Slack and Discord are fixed in `v2.3.4` (HB-1519).'],
    ['`v2.178.0` for the original cases. The class reply is fixed on the development branch (unreleased).', '`v2.178.0` for the original cases. The class reply is fixed in `v2.3.4`.'],
    ['`v2.193.0` (HB-1485) for one view. On the HB-1671 branch, removal names one path.', '`v2.193.0` (HB-1485) for one view. In `v2.3.4`, removal names one path.'],
    ['`v2.193.0` (HB-1282), with shell quoting in the next release (HB-1537).', '`v2.193.0` (HB-1282), with shell quoting in `v2.3.4` (HB-1537).'],
    ['`v2.193.0` for stationary links, next release for moved links (HB-1467).', '`v2.193.0` for stationary links, `v2.3.4` for moved links (HB-1467).'],
    ['`v2.191.0` (HB-1134). Pending release (HB-1840) also covers a thrown error.', '`v2.191.0` (HB-1134). `v2.3.4` (HB-1840) also covers a thrown error.'],
    ['`v2.193.0` (HB-1354); the current context, HB-1728 and HB-1732, pending release.', '`v2.193.0` (HB-1354); the current context, HB-1728 and HB-1732, in `v2.3.4`.'],
    ['`v2.204.0` (launcher). Automatic service updates pending release (HB-1681).', '`v2.204.0` (launcher). Automatic service updates in `v2.3.4` (HB-1681).'],
    // "awaiting release" (two HB-1671 entries, review point 5), alone and after a release.
    ['— awaiting release (HB-1671).', '`v2.3.4` (HB-1671).'],
    ['`v2.164.2` for an acknowledged restore. HB-1671 also locks Save before dispatch (awaiting release).', '`v2.164.2` for an acknowledged restore. HB-1671 also locks Save before dispatch (in `v2.3.4`).'],
  ])('%s', (marker, filled) => {
    expect(fill(marker)).toBe(filled);
  });

  it('leaves a line with no marker alone, and refuses words it cannot place rather than guess', () => {
    for (const fixed of ['—', '`v2.100.0` (HB-1).', '— (Keep its logins is new in `v2.185.0`)', 'not yet; said since `v2.192.0` (HB-1460)']) {
      expect(fillLine(`- **Fixed in:** ${fixed}`, '2.3.4'), fixed).toBeNull();
      expect(MARKER.test(fixed), fixed).toBe(false);
    }
    expect(fillLine('- **Fixed in:** unreleased', '2.3.4')).toBeNull();
    expect(fillLine('- **Cause:** — (unreleased, HB-1).', '2.3.4')).toBeNull();
  });
});

import { afterEach, describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathEntry, fixtureBin, fixtureToolPath, scriptEnv } from './helpers/scriptEnv.js';
// @ts-expect-error — a plain .mjs script, no types
import { LIVE_TESTS, checkpointEligible, completedCheckpoint, committedRuns, coreSearchWarning, dueAndNewer, dueFor, endedOn, planRun, readRuns, resultOf, runDueArgs, shippedOpenclaw, splitDue, touches } from '../scripts/live.mjs';

/**
 * The live tests' register (scripts/live.mjs): every test names a script that
 * exists and a row in docs/live-tests.md, the record parses, and "due" means
 * what docs/live-tests.md says — checked in a throwaway git repository
 * (hooks off, no global config).
 */
type T = { name: string; cmd: string[]; area: string[]; agentOnInstall?: boolean; onHold?: string; parallel?: boolean };
const tests = LIVE_TESTS as T[];

describe('the register', () => {
  it('every live test runs a script that exists, and docs/live-tests.md has a row for it', () => {
    const doc = readFileSync('docs/live-tests.md', 'utf8');
    for (const t of tests) {
      expect(existsSync(t.cmd[1] ?? ''), `${t.name}: ${t.cmd[1]}`).toBe(true);
      expect(doc, t.name).toContain(`| \`${t.name}\` |`);
      // A test for every release (privacy) has no files of its own.
      if (!(t as { everyRelease?: boolean }).everyRelease) expect(t.area.length, t.name).toBeGreaterThan(0);
    }
    const rows = [...doc.matchAll(/^\| `([a-z0-9-]+)` \|/gm)].map((m) => m[1]);
    expect(rows.sort()).toEqual(tests.map((t) => t.name).sort());
  });

  it('every live test says whether it runs an agent on the install, which holds its passes to the OpenClaw a release ships (HB-2121)', () => {
    for (const t of tests) expect(typeof t.agentOnInstall, `${t.name}: agentOnInstall, true or false`).toBe('boolean');
    // The ones that do not: no agent at all, or one in a VM on the release's own image. Said here
    // by name, so that a new one is a decision and not a slip.
    expect(tests.filter((t) => !t.agentOnInstall).map((t) => t.name)).toEqual(['privacy', 'restore-drill', 'upgrade-check',
      'clean-install', 'clean-install-ubuntu-2204', 'clean-install-debian-12', 'shared-host']);
    // And the one it ships is found: with none, every pass would count again.
    expect(shippedOpenclaw('HEAD')).toMatch(/^\d{4}\.\d+\.\d+/);
  });

  it('requires a C6 result and only accepts a reset skip for an older stable OpenClaw', () => {
    const skip = (label: string) => `  Skipped  C6 reset  — OpenClaw ${label} predates the session-memory hook`;
    expect(completedCheckpoint('  PASS  C5 file copy  (1s)')).toBe(false);
    expect(completedCheckpoint('  PASS  C6 reset  (1s)')).toBe(true);
    expect(completedCheckpoint(skip('2026.9.6-2'))).toBe(true);
    expect(checkpointEligible('2026.10')).toBeUndefined();
    for (const label of ['2026.10', '2026.9.7', '2026.9.8', '2026.9.7-beta', 'unknown']) expect(completedCheckpoint(skip(label))).toBe(false);
  });

  // Review of HB-1418: the candidate gate's practice turn runs the usage reader (usage.ts), which its area missed.
  it('the candidate gate is due again when anything its practice turn runs changes: practice-check.ts and every file of src it imports', () => {
    const gate = tests.find((t) => t.name === 'candidate-gate')!;
    const paths = gate.area.filter((a): a is string => typeof a === 'string');
    const covered = (file: string) => paths.some((a) => file === a || file.startsWith(a.replace(/\/?$/, '/')));
    const imports = [...readFileSync('scripts/practice-check.ts', 'utf8').matchAll(/from '\.\.\/(src\/[^']+)\.js'/g)].map((m) => `${m[1]}.ts`);
    expect(imports).toContain('src/orchestrator/usage/usage.ts');
    for (const file of ['scripts/practice-check.ts', 'scripts/candidate-gate.sh', ...imports]) expect(covered(file), file).toBe(true);
  });

  // HB-1630: no live test's area named the upgrade, its helpers, the deploy, the timers, the
  // restart or the uninstall, so a change to them made nothing due though every user runs them.
  it('every script the install or an upgrade runs is in some test\'s area, the upgrade\'s in the clean installs\'', () => {
    // From the installer, the upgrade, the main machine's deploy and the timers that start
    // them: every script under scripts/ named outside a comment, and what those name in turn.
    // A name in a message counts too: more is held, never less.
    const ROOTS = ['install.sh', 'scripts/upgrade.sh', 'scripts/deploy-release.sh', 'scripts/follow-channel.sh', 'scripts/follow-latest.sh'];
    // Run, but by no live test, with why. Each must still be reached, so the list cannot rot.
    const NOT_LIVE: Record<string, string> = {
      'scripts/launchd-plist.sh': 'a Mac\'s launchd jobs, which setup-host.sh writes on a Mac only: an install on a Mac is checked by hand (docs/live-tests.md, "Not automated")',
    };
    const reached = new Set<string>();
    const queue = [...ROOTS];
    while (queue.length) {
      const f = queue.shift()!;
      if (reached.has(f)) continue;
      reached.add(f);
      const code = readFileSync(f, 'utf8').split('\n').filter((l) => !/^\s*#/.test(l)).map((l) => l.replace(/\s#\s.*$/, '')).join('\n');
      for (const m of code.matchAll(/(?:^|[\s"'/(=])(?:scripts\/)?([a-z0-9][a-z0-9-]*\.(?:sh|mjs|cjs|ts))\b/g)) {
        if (existsSync(`scripts/${m[1]}`)) queue.push(`scripts/${m[1]}`);
      }
    }
    const paths = tests.flatMap((t) => t.area.filter((a): a is string => typeof a === 'string'));
    const covered = (file: string) => paths.some((a) => file === a || file.startsWith(a.replace(/\/?$/, '/')));
    for (const f of reached) if (!NOT_LIVE[f]) expect(covered(f), `${f} is run by the install or an upgrade, and no live test's area names it (scripts/live.mjs)`).toBe(true);
    for (const f of Object.keys(NOT_LIVE)) expect(reached.has(f), `${f} is in NOT_LIVE but nothing the install or an upgrade runs names it`).toBe(true);
    // Named by the extractor above, but used by separate scenarios: two are the backup unit’s command
    // and what that hands its containers, the other prepares the Debian VM only. Everything else the installer follows belongs to each clean install.
    const clean = tests.filter((t) => t.name.startsWith('clean-install'));
    expect(clean).toHaveLength(3);
    for (const t of clean) {
      for (const f of reached) {
        if (NOT_LIVE[f] || f === 'scripts/backup-volumes.sh' || f === 'scripts/volume-databases.cjs' || f === 'scripts/make-debian-test-image.sh') continue;
        expect(t.area, `${t.name}: ${f}`).toContain(f);
      }
    }
    // And the scripts the backups source, and the one they run in a container, are in the drill's.
    for (const f of ['scripts/backup-owner.sh', 'scripts/service-env.sh', 'scripts/volume-databases.cjs']) expect(tests.find((t) => t.name === 'restore-drill')!.area).toContain(f);
  });

  it('classifies every tracked source and deployment file in a live area or a documented exception', () => {
    const listed = spawnSync('git', ['ls-files', '-z', '--', 'src/', 'deploy/'], { encoding: 'utf8' });
    expect(listed.status, listed.stderr).toBe(0);
    const files = listed.stdout.split('\0').filter(Boolean);
    expect(files).toContain('src/index.ts');
    const areas = (LIVE_TESTS as Array<{ area: Area; onHold?: string }>).filter(t => !t.onHold).flatMap(t => t.area);
    const outside = files.filter(file => {
      const code = readFileSync(file, 'utf8').split('\n').filter(l => !/^\s*(?:\/\/|\/\*|\*)/.test(l));
      return !areas.some(area => {
        const path = typeof area === 'string' ? area : area.path;
        return (file === path || file.startsWith(path.replace(/\/?$/, '/'))) &&
          (typeof area === 'string' || code.some(line => area.near.test(line)));
      });
    });
    const exceptions = readFileSync('test/fixtures/no-live-test.txt', 'utf8').split('\n').filter(l => l && !l.startsWith('#'));
    expect(outside.sort()).toEqual(exceptions.sort());
  });

  it('the record parses, and every test it names is in the register', () => {
    const runs = readRuns(readFileSync('docs/live-test-runs.md', 'utf8'));
    expect(runs.length).toBeGreaterThan(0);
    for (const r of runs) expect(tests.map((t) => t.name)).toContain(r.test);
    expect(readRuns('| 2026-10-08 | x | maybe | v1 | 3 | |\n| not a row |')).toEqual([]);
  });
});

describe('running what is due', () => {
  it('runs the tests that touch no agent alongside the rest, and the rest one at a time', () => {
    const due = ['privacy', 'transfer', 'clean-install', 'runner-scenarios', 'upgrade-check'].map((test) => ({ test, why: '' }));
    const plan = planRun([...due, { test: 'clean-install-debian-12', why: '', manual: 'elsewhere' }]);
    expect(plan.parallel).toEqual(['privacy', 'upgrade-check']);
    expect(plan.serial).toEqual(['transfer', 'clean-install', 'runner-scenarios']);
  });
  it('flags as parallel only tests that make no agent on the live install', () => {
    const parallel = tests.filter((t) => t.parallel).map((t) => t.name).sort();
    expect(parallel).toEqual(['privacy', 'upgrade-check']);
  });
});

describe('run-due arguments', () => {
  it('keeps a source name with spaces whole, and does not take it for the tag', () => {
    const r = runDueArgs(['--ai-source', 'A source name', 'v9.1.0', '--args', 'runner-scenarios=--old-image x:1']);
    expect(r.aiSource).toBe('A source name');
    expect(r.tag).toBe('v9.1.0');
    expect(r.extra.get('runner-scenarios')).toEqual(['--old-image', 'x:1']);
    expect(runDueArgs(['--ai-source', 'v9.1.0']).tag).toBeUndefined();
  });
});

describe('when a live test is due', () => {
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
  /** A repo with v1 → v2 (changes src/x.ts, the area) → v3 (changes elsewhere only), or the releases given: a file, what it holds, the tag. */
  function repo(releases = [['src/x.ts', 'one', 'v1'], ['src/x.ts', 'two', 'v2'], ['README.md', 'docs', 'v3']]) {
    const dir = mkdtempSync(join(tmpdir(), 'hb-live-')); dirs.push(dir);
    const tools = mkdtempSync(join(tmpdir(), 'hb-git-tools-')); dirs.push(tools);
    const env = scriptEnv(dir, fixtureToolPath(fixtureBin(tools, dirs), ['git']));
    const git = (...a: string[]) => { const r = spawnSync('git', a, { cwd: dir, env, encoding: 'utf8' }); if (r.status !== 0) throw new Error(r.stderr); };
    git('init', '-q', '-b', 'main');
    mkdirSync(join(dir, 'src')); mkdirSync(join(dir, 'docker'));
    for (const [file, body, tag] of releases) { writeFileSync(join(dir, file!), body!); git('add', '.'); git('commit', '-q', '-m', tag!); git('tag', tag!); }
    return dir;
  }
  const T1 = [{ name: 'alpha', cmd: ['node', 'a.mjs'], area: ['src/x.ts'] }];
  const run = (release: string, result = 'pass') => ({ date: '2026-10-08', test: 'alpha', result, release, minutes: 1, note: '' });

  it('warns about skipped C1 coverage in release order and retains the last unresolved search failure', () => {
    const dir = repo();
    const row = (release: string, result: string, note: string) => ({ ...run(release, result), test: 'core-features', note });
    const skipped = row('v2', 'pass', 'C1 skipped: brave refused the search: rate limit');
    const history = [row('v2', 'fail', 'C1 failed'), skipped];
    expect(coreSearchWarning('v2', history, dir)).toContain('No verified search is recorded');
    history.push(row('v1', 'pass', 'OpenClaw fixture')); // a legacy pass recorded out of release order
    const warning = coreSearchWarning('v2', history, dir);
    expect(warning).toContain('C1 skipped: brave refused the search: rate limit');
    expect(warning).toContain('Search was last verified on v1');
    expect(warning).toContain('C1 failed on v2 and has not been verified since');
    history.push(row('v3', 'pass', 'C1 verified'));
    expect(coreSearchWarning('v2', history, dir)).toBe(warning);
    expect(coreSearchWarning('v3', history, dir)).toBeUndefined();
    history.push(row('v3', 'fail', 'C1 verified'), { ...skipped, release: 'v3' });
    expect(coreSearchWarning('v3', history, dir)).toContain('Search was last verified on v3');
    expect(coreSearchWarning('v3', history, dir)).not.toContain('C1 failed');
  });

  it('records the C1 skip reason and warns in due and gate until search is verified again', () => {
    const dir = repo(), bin = fixtureBin(dir, dirs);
    const env = scriptEnv(dir, fixtureToolPath(bin, ['git']), {
      NODE_OPTIONS: '--require=./diagnostics.cjs',
    });
    const run = (args: string[], code = 0) => {
      const r = spawnSync(process.execPath, ['scripts/live.mjs', ...args], { cwd: dir, env, encoding: 'utf8' });
      expect(r.status, r.error?.message ?? r.stdout + r.stderr).toBe(code);
      return r;
    };
    const git = (...args: string[]) => {
      const r = spawnSync('git', args, { cwd: dir, env, encoding: 'utf8' });
      expect(r.status, r.stderr).toBe(0);
    };
    mkdirSync(join(dir, 'docs')); mkdirSync(join(dir, 'scripts')); mkdirSync(join(dir, 'node_modules/.bin'), { recursive: true });
    writeFileSync(join(dir, 'scripts/live.mjs'), readFileSync('scripts/live.mjs'));
    mkdirSync(join(dir, 'src', 'openclaw'), { recursive: true });
    writeFileSync(join(dir, 'src', 'openclaw', 'releaseLabel.mjs'), readFileSync('src/openclaw/releaseLabel.mjs'));
    writeFileSync(join(dir, 'diagnostics.cjs'), "global.fetch = async () => ({ json: async () => ({ version: 'v2', openclaw: 'fixture' }) });");
    const record = join(dir, 'docs/live-test-runs.md');
    const row = (name: string, release: string) => `| 2026-10-08 | ${name} | pass | ${release} | 1 | |\n`;
    writeFileSync(record, tests.map(t => row(t.name, t.name === 'core-features' ? 'v1' : 'v2')).join(''));
    const core = (line: string, exit: number) => {
      writeFileSync(join(dir, 'node_modules/.bin/tsx'), `#!/bin/sh\nprintf '%s\\n' Summary '${line}' '  PASS  C2 page  (0s)' '  PASS  C6 reset  (0s)'\nexit ${exit}\n`, { mode: 0o700 });
      run(['run', 'core-features', '--note', 'fixture | run'], exit);
      return readRuns(readFileSync(record, 'utf8')).at(-1);
    };
    expect(core('  FAIL  C1 search  (0s)', 1)).toMatchObject({ result: 'fail', note: 'C1 failed; OpenClaw fixture; fixture / run' });
    expect(core('  Skipped  C1 search  — duckduckgo refused the search: automated-traffic refusal', 0)).toMatchObject({
      result: 'pass', release: 'v2', note: 'C1 skipped: duckduckgo refused the search: automated-traffic refusal; OpenClaw fixture; fixture / run',
    });
    git('add', 'docs/live-test-runs.md'); git('commit', '-qm', 'record C1 skip');
    for (const cmd of ['due', 'gate']) {
      const r = run([cmd, 'v2']);
      expect(r.stderr, cmd + ' ' + (r.error?.message ?? r.stdout)).toMatch(/Warning: core-features passed on v2 with C1 skipped: duckduckgo.*automated-traffic refusal/);
      expect(r.stderr).toContain('Search was last verified on v1');
      expect(r.stderr).toContain('C1 failed on v2 and has not been verified since');
    }
    expect(run(['due', 'v1']).stderr).not.toContain('C1 skipped');
    expect(core('  PASS  C1 search  (0s)', 0)).toMatchObject({ note: 'C1 verified; OpenClaw fixture; fixture / run' });
    expect(run(['due', 'v2']).stderr).not.toContain('C1 skipped');
    expect(run(['gate', 'v2']).stderr).toContain('Search was last verified on v1');
    git('add', 'docs/live-test-runs.md'); git('commit', '-qm', 'record verified search');
    expect(run(['gate', 'v2']).stderr).not.toContain('C1 skipped');
  });

  it('never passed: due', () => {
    expect(dueFor('v1', [], T1, repo())).toEqual([{ test: 'alpha', why: expect.stringMatching(/never passed/) }]);
  });
  it('a folder in an area counts by what changed in each of its files near the words named (web/app/, HB-0811)', () => {
    const dir = repo();
    const env = { HOME: dir, PATH: process.env.PATH ?? '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: '/dev/null',
      GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' };
    const git = (...a: string[]) => { const r = spawnSync('git', a, { cwd: dir, env, encoding: 'utf8' }); if (r.status !== 0) throw new Error(r.stderr); };
    mkdirSync(join(dir, 'web', 'app'), { recursive: true });
    writeFileSync(join(dir, 'web', 'app', 'a.js'), 'function shown() {}\n'); writeFileSync(join(dir, 'web', 'app', 'b.js'), 'function openVoice() {\n  return 1;\n}\n');
    git('add', '.'); git('commit', '-q', '-m', 'v4'); git('tag', 'v4');
    writeFileSync(join(dir, 'web', 'app', 'a.js'), 'function shown() { return 2; }\n');
    git('add', '.'); git('commit', '-q', '-m', 'v5'); git('tag', 'v5');
    writeFileSync(join(dir, 'web', 'app', 'b.js'), 'function openVoice() {\n  return 2;\n}\n');
    git('add', '.'); git('commit', '-q', '-m', 'v6'); git('tag', 'v6');
    const T = [{ name: 'alpha', cmd: ['node', 'a.mjs'], area: [{ path: 'web/app/', near: /Voice/ }] }];
    expect(dueFor('v5', [run('v4')], T, dir)).toEqual([]);
    expect(dueFor('v6', [run('v5')], T, dir)).toEqual([{ test: 'alpha', why: expect.stringMatching(/web\/app\/b\.js \(where it uses it\)/) }]);
  });
  it('passed on this release: not due', () => {
    expect(dueFor('v2', [run('v2')], T1, repo())).toEqual([]);
  });
  it('its area changed since it passed: due, naming the files', () => {
    expect(dueFor('v2', [run('v1')], T1, repo())).toEqual([{ test: 'alpha', why: expect.stringMatching(/changed since it passed on v1: src\/x\.ts/) }]);
  });
  it('only files outside its area changed: not due', () => {
    expect(dueFor('v3', [run('v2')], T1, repo())).toEqual([]);
  });
  it('a test for every release (privacy): due on each new one, whatever changed', () => {
    const every = [{ name: 'alpha', cmd: ['node', 'a.mjs'], area: [], everyRelease: true }];
    const dir = repo();
    expect(dueFor('v3', [run('v2')], every, dir)).toEqual([{ test: 'alpha', why: expect.stringMatching(/every release/) }]);
    expect(dueFor('v3', [run('v3')], every, dir)).toEqual([]);
  });
  it('a failed or skipped run does not count; a pass on a LATER release does not cover an earlier one', () => {
    const r = repo();
    expect(dueFor('v2', [run('v1'), run('v2', 'fail'), run('v2', 'skip')], T1, r)[0]?.why).toMatch(/changed since it passed on v1/);
    expect(dueFor('v1', [run('v3')], T1, r)[0]?.why).toMatch(/never passed/);
  });
  it('its latest run on the release failed: due, though it passed before (audit, 2026-10-20)', () => {
    const r = repo();
    // Passed on this release, then failed on it.
    expect(dueFor('v2', [run('v2'), run('v2', 'fail')], T1, r)).toEqual([{ test: 'alpha', why: 'its latest run on v2 failed' }]);
    // Passed on an earlier release with nothing in its area changed since, then failed on this one.
    expect(dueFor('v3', [run('v2'), run('v3', 'fail')], T1, r)).toEqual([{ test: 'alpha', why: 'its latest run on v3 failed' }]);
    // A skip after the fail tests nothing: still due. A pass after it clears it.
    expect(dueFor('v2', [run('v2'), run('v2', 'fail'), run('v2', 'skip')], T1, r)).toHaveLength(1);
    expect(dueFor('v2', [run('v2'), run('v2', 'fail'), run('v2')], T1, r)).toEqual([]);
    // Every-release tests too.
    const every = [{ name: 'alpha', cmd: ['node', 'a.mjs'], area: [], everyRelease: true }];
    expect(dueFor('v3', [run('v3'), run('v3', 'fail')], every, r)).toEqual([{ test: 'alpha', why: 'its latest run on v3 failed' }]);
  });
  it('a failure on a release between its last pass and this one stays due, though nothing in its area changed since (HB-1069)', () => {
    const r = repo();
    const env = { HOME: r, PATH: process.env.PATH ?? '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: '/dev/null',
      GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' };
    const git = (...a: string[]) => { const x = spawnSync('git', a, { cwd: r, env, encoding: 'utf8' }); if (x.status !== 0) throw new Error(x.stderr); };
    // v4: another release that changes nothing in the area (docs only).
    writeFileSync(join(r, 'README.md'), 'more docs'); git('add', '.'); git('commit', '-q', '-m', 'v4'); git('tag', 'v4');
    const why = 'its latest run on v3 failed, and it has not passed since';
    // Passed on v2, failed on v3: v4 is held to the failure, not the older pass.
    expect(dueFor('v4', [run('v2'), run('v3', 'fail')], T1, r)).toEqual([{ test: 'alpha', why }]);
    // A skip after it tests nothing; a pass on v2 again proves nothing about v3.
    expect(dueFor('v4', [run('v2'), run('v3', 'fail'), run('v3', 'skip'), run('v2')], T1, r)).toEqual([{ test: 'alpha', why }]);
    // Passed then failed on the same earlier release: the failure is the latest word.
    expect(dueFor('v4', [run('v2'), run('v2', 'fail')], T1, r)).toEqual([{ test: 'alpha', why: 'its latest run on v2 failed, and it has not passed since' }]);
    // A pass after the failure, on its release or a later one, clears it.
    expect(dueFor('v4', [run('v2'), run('v3', 'fail'), run('v3')], T1, r)).toEqual([]);
    expect(dueFor('v4', [run('v2'), run('v3', 'fail'), run('v4')], T1, r)).toEqual([]);
    // A failure before the pass it last passed on is cleared by that pass.
    expect(dueFor('v4', [run('v2', 'fail'), run('v3')], T1, r)).toEqual([]);
    // A failure on a later release is not this one's.
    expect(dueFor('v3', [run('v2'), run('v4', 'fail')], T1, r)).toEqual([]);
    // When its area changed too, that is what it says, as before.
    expect(dueFor('v2', [run('v1'), run('v1', 'fail')], T1, r)[0]?.why).toMatch(/changed since it passed on v1/);
  });
  it('a version bump in package.json is not a change; a dependency is', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-live-pkg-')); dirs.push(dir);
    const env = { HOME: dir, PATH: process.env.PATH ?? '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: '/dev/null',
      GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' };
    const git = (...a: string[]) => { const r = spawnSync('git', a, { cwd: dir, env, encoding: 'utf8' }); if (r.status !== 0) throw new Error(r.stderr); };
    git('init', '-q', '-b', 'main');
    const pkg = (v: string, deps: Record<string, string>) => JSON.stringify({ name: 'x', version: v, dependencies: deps }, null, 2) + '\n';
    const commit = (body: string, tag: string) => { writeFileSync(join(dir, 'package.json'), body); git('add', '.'); git('commit', '-q', '-m', tag); git('tag', tag); };
    commit(pkg('1.0.0', { a: '1' }), 'v1');
    commit(pkg('1.0.1', { a: '1' }), 'v2');
    commit(pkg('1.0.2', { a: '2' }), 'v3');
    const T = [{ name: 'alpha', cmd: ['node', 'a.mjs'], area: ['package.json'] }];
    expect(dueFor('v2', [run('v1')], T, dir)).toEqual([]);
    expect(dueFor('v3', [run('v2')], T, dir)[0]?.why).toMatch(/package\.json/);
  });
  describe('one that runs an agent on the install, against the OpenClaw the release ships (HB-2121)', () => {
    const OLD = '2026.9.8', NEW = '2026.10.1';
    const dockerfile = (v: string) => `FROM made-up\nARG OPENCLAW_VERSION=${v}\nARG CHANNEL_PLUGIN_VERSION=${v}\n`;
    /** v1 and v2 ship OLD, v3 ships NEW; the area changes in v2 only. */
    const shipping = () => repo([['docker/Dockerfile.runtime', dockerfile(OLD), 'v1'], ['src/x.ts', 'two', 'v2'], ['docker/Dockerfile.runtime', dockerfile(NEW), 'v3']]);
    const agent = [{ ...T1[0], agentOnInstall: true }];
    /** A row as `run` writes it, on an install whose agents are on `openclaw`. */
    const on = (openclaw: string, release: string, result = 'pass', ...rest: string[]) => ({ ...run(release, result), note: [openclaw && `OpenClaw ${openclaw}`, ...rest].filter(Boolean).join('; ') });
    const why = (rows: unknown[], tag = 'v3', T: unknown[] = agent, dir = shipping()) => dueFor(tag, rows, T, dir).map((d: { why: string }) => d.why);

    it('a pass on an older one, on this release or an earlier one, does not count: due, and why', () => {
      const dir = shipping();
      expect(why([on(OLD, 'v3')], 'v3', agent, dir)).toEqual([`its pass on v3 ran on OpenClaw ${OLD}, and v3 ships ${NEW}`]);
      expect(why([on(OLD, 'v2')], 'v3', agent, dir)).toEqual([`its pass on v2 ran on OpenClaw ${OLD}, and v3 ships ${NEW}`]);
      // A prerelease comes before its release. One that names no release cannot be placed.
      for (const v of [`${NEW}-rc.1`, 'made-up']) expect(why([on(v, 'v3')], 'v3', agent, dir)).toEqual([`its pass on v3 ran on OpenClaw ${v}, and v3 ships ${NEW}`]);
      // One due on every release passed on this one: what is wrong with that pass is what it says.
      expect(why([on(NEW, 'v2'), on(OLD, 'v3')], 'v3', [{ ...agent[0], everyRelease: true }], dir)).toEqual([`its pass on v3 ran on OpenClaw ${OLD}, and v3 ships ${NEW}`]);
    });
    it('a pass that names none does not count either, whatever its note says besides', () => {
      const dir = shipping();
      expect(why([on('', 'v3')], 'v3', agent, dir)).toEqual([`its pass on v3 names no OpenClaw, and v3 ships ${NEW}`]);
      expect(why([on('', 'v3', 'pass', `tried OpenClaw ${NEW} by hand`)], 'v3', agent, dir)).toEqual([`its pass on v3 names no OpenClaw, and v3 ships ${NEW}`]);
      expect(why([on('', 'v2')], 'v2', agent, dir)).toEqual([`its pass on v2 names no OpenClaw, and v2 ships ${OLD}`]);
    });
    it('a pass on the one it ships counts, on this release or an earlier one that changed nothing since; so does one on a newer, which is said', () => {
      const dir = shipping();
      for (const rows of [[on(NEW, 'v3')], [on(NEW, 'v2')], [on(NEW, 'v3', 'pass', 'rerun')], [on(NEW, 'v3'), on(OLD, 'v3')]]) {
        expect(dueAndNewer('v3', rows, agent, dir)).toEqual({ due: [], newer: [], ships: NEW });
      }
      // The checkpoint's skip names the OpenClaw it ran on in words of its own, before the install's.
      expect(why([{ ...run('v3'), note: `OpenClaw 2026.9.6 predates the session-memory hook; OpenClaw ${NEW}` }], 'v3', agent, dir)).toEqual([]);
      expect(dueAndNewer('v2', [on(NEW, 'v2')], agent, dir)).toEqual({ due: [], newer: [{ test: 'alpha', openclaw: NEW }], ships: OLD });
      // Due for another reason: that pass is not what lets it through.
      expect(dueAndNewer('v2', [on(NEW, 'v1')], agent, dir)).toEqual({ due: [{ test: 'alpha', why: expect.stringMatching(/changed since it passed on v1/) }], newer: [], ships: OLD });
    });
    it('a failure on the one it ships is not cleared by a pass on the older one', () => {
      const dir = shipping();
      expect(why([on(NEW, 'v3'), on(NEW, 'v3', 'fail'), on(OLD, 'v3')], 'v3', agent, dir)).toEqual([`its pass on v3 ran on OpenClaw ${OLD}, and v3 ships ${NEW}`]);
      expect(why([on(OLD, 'v3'), on(NEW, 'v3', 'fail')], 'v3', agent, dir)).toEqual(['its latest run on v3 failed']);
      expect(why([on(NEW, 'v3', 'fail'), on(NEW, 'v3')], 'v3', agent, dir)).toEqual([]);
    });
    it('run and run-due say before they start that the install is on an older one, for a test this holds only', () => {
      const dir = shipping(), bin = fixtureBin(dir, dirs);
      symlinkSync(process.execPath, join(bin, 'node'));
      const env = scriptEnv(dir, fixtureToolPath(bin, ['git', 'bash']), { NODE_OPTIONS: '--require=./diagnostics.cjs', TMPDIR: dir });
      for (const f of ['scripts/live.mjs', 'src/openclaw/releaseLabel.mjs']) { mkdirSync(join(dir, dirname(f)), { recursive: true }); writeFileSync(join(dir, f), readFileSync(f)); }
      writeFileSync(join(dir, 'scripts/regress-autonomous.sh'), 'echo ran\n'); writeFileSync(join(dir, 'scripts/privacy-check.mjs'), "console.log('ran');\n");
      mkdirSync(join(dir, 'docs'));
      const live = (openclaw: string | undefined, ...args: string[]) => {
        writeFileSync(join(dir, 'diagnostics.cjs'), `global.fetch = async () => ({ json: async () => (${JSON.stringify({ version: 'v3', openclaw })}) });`);
        // Every other test has passed on v3 and its OpenClaw: run-due has this one to run.
        writeFileSync(join(dir, 'docs/live-test-runs.md'), tests.filter((t) => t.name !== 'regress-autonomous').map((t) => `| 2026-10-08 | ${t.name} | pass | v3 | 1 | OpenClaw ${NEW} |\n`).join(''));
        const r = spawnSync(process.execPath, ['scripts/live.mjs', ...args], { cwd: dir, env, encoding: 'utf8' });
        expect(r.status, r.stdout + r.stderr).toBe(0);
        return { said: r.stderr.split('\n').filter((l) => l.startsWith('⚠')), last: readRuns(readFileSync(join(dir, 'docs/live-test-runs.md'), 'utf8')).at(-1)! };
      };
      const end = `: a pass here will not count for v3. Move the install to ${NEW} first (docs/live-tests.md, "A release that ships a new OpenClaw").`;
      const older = [`⚠ v3 ships OpenClaw ${NEW}, and this install builds its agents on ${OLD}${end}`];
      const run = live(OLD, 'run', 'regress-autonomous');
      expect(run).toEqual({ said: older, last: expect.objectContaining({ test: 'regress-autonomous', result: 'pass', note: `OpenClaw ${OLD}` }) });
      expect(why([run.last], 'v3', agent.map((t) => ({ ...t, name: 'regress-autonomous' })), dir)).toEqual([`its pass on v3 ran on OpenClaw ${OLD}, and v3 ships ${NEW}`]);
      expect(live(OLD, 'run-due').said).toEqual(older);
      expect(live(undefined, 'run', 'regress-autonomous').said).toEqual([`⚠ v3 ships OpenClaw ${NEW}, and this install does not say which one it builds its agents on${end}`]);
      for (const v of [NEW, '2026.10.2']) expect(live(v, 'run', 'regress-autonomous').said).toEqual([]);
      expect(live(OLD, 'run', 'privacy').said).toEqual([]);
      // What docs/live-tests.md is pointed at for is there.
      expect(readFileSync('docs/live-tests.md', 'utf8')).toMatch(/^#+ A release that ships a new OpenClaw$/m);
    });
    it('smoke-adopt is held by the image its agent is built on, whatever the install builds its own on', () => {
      const dir = shipping(), bin = fixtureBin(dir, dirs);
      symlinkSync(process.execPath, join(bin, 'node'));
      writeFileSync(join(bin, 'docker'), `#!/bin/sh\nfor a; do last=$a; done\ncase "$last" in hatchabot-runtime:latest) echo ${OLD} ;; made-up:new) echo ${NEW} ;; made-up:plain) echo '<no value>' ;; *) exit 1 ;; esac\n`, { mode: 0o755 });
      const env = scriptEnv(dir, fixtureToolPath(bin, ['git', 'bash']), { NODE_OPTIONS: `--require=${join(dir, 'diagnostics.cjs')}`, TMPDIR: dir });
      for (const f of ['scripts/live.mjs', 'src/openclaw/releaseLabel.mjs']) { mkdirSync(join(dir, dirname(f)), { recursive: true }); writeFileSync(join(dir, f), readFileSync(f)); }
      writeFileSync(join(bin, 'npm'), '#!/bin/sh\nexit 0\n', { mode: 0o755 }); writeFileSync(join(dir, 'scripts/smoke.sh'), 'echo ran\n'); mkdirSync(join(dir, 'docs')); mkdirSync(join(dir, 'node_modules'));
      writeFileSync(join(dir, 'package.json'), '{"version":"1.2.0"}\n'); writeFileSync(join(dir, '.gitignore'), 'node_modules\n.bin\n');
      writeFileSync(join(dir, 'diagnostics.cjs'), `global.fetch = async () => ({ json: async () => (${JSON.stringify({ version: 'v1.2.0', openclaw: NEW })}) });`);
      for (const a of [['add', 'scripts', 'src', 'package.json', '.gitignore'], ['commit', '-qm', 'release'], ['tag', 'v1.2.0']]) {
        const g = spawnSync('git', a, { cwd: dir, env: { ...env, NODE_OPTIONS: '', GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' }, encoding: 'utf8' });
        expect(g.status, g.stderr).toBe(0);
      }
      const run = (image: string | undefined, ...args: string[]) => {
        const r = spawnSync(process.execPath, ['scripts/live.mjs', 'run', 'smoke-adopt', ...args], { cwd: dir, env: { ...env, ...(image ? { HATCHABOT_IMAGE: image } : {}) }, encoding: 'utf8' });
        expect(r.status, r.stdout + r.stderr).toBe(0);
        return { said: r.stderr.split('\n').filter((l) => l.startsWith('⚠')).join(), last: readRuns(readFileSync(join(dir, 'docs/live-test-runs.md'), 'utf8')).at(-1)! };
      };
      const held = agent.map((t) => ({ ...t, name: 'smoke-adopt' }));
      // The install is on the new one; the image named by nobody is not.
      for (const args of [[], ['--tag', 'v1.2.0']]) {
        const old = run(undefined, ...args);
        expect(old.said).toContain(`and hatchabot-runtime:latest, which this test builds its agent on, holds ${OLD}: a pass here will not count for v1.2.0.`);
        expect(old.last.note).toBe(`OpenClaw ${OLD}`);
        expect(why([old.last], 'v1.2.0', held, dir)).toEqual([`its pass on v1.2.0 ran on OpenClaw ${OLD}, and v1.2.0 ships ${NEW}`]);
      }
      const now = run('made-up:new', '--tag', 'v1.2.0');
      expect(now).toEqual({ said: '', last: expect.objectContaining({ result: 'pass', note: `OpenClaw ${NEW}` }) });
      expect(why([now.last], 'v1.2.0', held, dir)).toEqual([]);
      for (const image of ['made-up:plain', 'made-up:gone']) {
        const r = run(image);
        expect(r.said).toContain('is not here or does not say which one it holds'); expect(r.last.note).toBe('');
      }
    });
    it('one that runs no agent there is not held to it, nor is a release whose Dockerfile names none', () => {
      const dir = shipping();
      for (const v of [OLD, '']) expect(why([on(v, 'v3')], 'v3', [{ ...T1[0], agentOnInstall: false }], dir)).toEqual([]);
      expect(why([on('', 'v3')], 'v3', agent, repo())).toEqual([]);
    });
  });

  it('a test on hold is never due', () => {
    expect(dueFor('v1', [], [{ ...T1[0], onHold: 'Cloud is on hold' }], repo())).toEqual([]);
  });
  // The owner, 2026-12-17: the Telegram test gates nothing (Telegram is in daily use on the main machine).
  it('a test that gates nothing is still due and still run by run-due, but the gate waits only on the others', () => {
    const quiet = { ...T1[0], name: 'beta', notGating: 'in daily use' };
    const due = dueFor('v1', [], [T1[0], quiet], repo());
    expect(due).toEqual([
      { test: 'alpha', why: expect.stringMatching(/never passed/) },
      { test: 'beta', why: expect.stringMatching(/never passed/), notGating: 'in daily use' },
    ]);
    const plan = planRun(due, [T1[0], quiet]);
    expect([...plan.parallel, ...plan.serial].sort()).toEqual(['alpha', 'beta']);
    expect(splitDue(due)).toEqual({ due: [due[0]], manual: [], unheld: [due[1]] });
    expect(splitDue(due.slice(1)).due).toEqual([]);
    expect(splitDue([{ ...due[0], manual: 'elsewhere' }])).toEqual({ due: [], manual: [{ ...due[0], manual: 'elsewhere' }], unheld: [] });
    expect(tests.filter((t) => (t as { notGating?: string }).notGating).map((t) => t.name)).toEqual(['telegram']);
  });
});

describe('a run\'s result', () => {
  it('a test that had nothing to test is a skip, even in colour; a non-zero exit is a fail', () => {
    expect(resultOf(0, '\x1b[33mSKIP\x1b[0m: set HATCHABOT_SMOKE_BOT_TOKEN')).toBe('skip');
    expect(resultOf(0, 'SKIP: no runner')).toBe('skip');
    expect(resultOf(0, '✓ 14 passed (SKIPPED none)')).toBe('pass');
    expect(resultOf(0, 'all good')).toBe('pass');
    expect(resultOf(1, 'SKIP')).toBe('fail');
  });

  it('privacy: an incomplete check (exit 3) is a fail, and the test checks the pre-push hook (#41, 2026-10-09)', () => {
    expect(resultOf(3, '✗ privacy: incomplete — not everything GitHub serves could be checked')).toBe('fail');
    expect(LIVE_TESTS.find((t: { name: string }) => t.name === 'privacy')!.cmd).toEqual(['node', 'scripts/privacy-check.mjs', '--public', '--check-hook']);
  });
});

/**
 * A clean install takes what is public, not this checkout: on 2026-10-31 three
 * ended on v2.170.1 and were recorded as passes on v2.171.0 (HB-0378). `run` is
 * exercised from a copy of live.mjs in a temp folder, with a stand-in for the
 * test's script: its record and its script are the copy's, never this checkout's.
 */
describe('a clean install must end on the release under test (HB-0378)', () => {
  const END = (v: string) => `✓ something\n\n── 18 passed, 0 failed · ${v} · logs: /x/y ──\ndeleted hb-clean-1\n`;
  it('endedOn reads the last summary line, in colour too; no version is null', () => {
    expect(endedOn(END('v2.170.1'))).toBe('v2.170.1');
    expect(endedOn(`\x1b[32m${END('v2.170.1')}\x1b[0m`)).toBe('v2.170.1');
    expect(endedOn(`${END('v1.0.0')}${END('v2.0.0')}`)).toBe('v2.0.0');
    expect(endedOn(END('release unknown'))).toBeNull();
    expect(endedOn('no summary at all')).toBeNull();
    expect(endedOn('── 3 passed, 0 failed, 120s ──')).toBeNull(); // the regression's own line
  });
  it('resultOf: another version or none fails; the same is a pass; a non-zero exit stays a fail; without a release nothing changes', () => {
    expect(resultOf(0, END('v2.171.0'), 'v2.171.0')).toBe('pass');
    expect(resultOf(0, END('v2.170.1'), 'v2.171.0')).toBe('fail');
    expect(resultOf(0, END('v2.171.0'), 'v2.171.00')).toBe('fail');
    expect(resultOf(0, END('release unknown'), 'v2.171.0')).toBe('fail');
    expect(resultOf(0, 'nothing', 'v2.171.0')).toBe('fail');
    expect(resultOf(1, END('v2.171.0'), 'v2.171.0')).toBe('fail');
    expect(resultOf(1, END('v2.170.1'), 'v2.171.0')).toBe('fail');
    expect(resultOf(0, `SKIP: nothing to test\n${END('v2.171.0')}`, 'v2.171.0')).toBe('skip');
    expect(resultOf(0, `SKIP: one step\n${END('release unknown')}`, 'v2.171.0')).toBe('fail');
    expect(resultOf(0, `SKIP: one step\n${END('v2.170.1')}`, 'v2.171.0')).toBe('fail');
    expect(resultOf(0, END('v2.170.1'))).toBe('pass');
  });
  it('all three clean installs are held to it, and nothing else', () => {
    expect(tests.filter((t) => (t as { endsOnRelease?: boolean }).endsOnRelease).map((t) => t.name))
      .toEqual(['clean-install', 'clean-install-ubuntu-2204', 'clean-install-debian-12']);
  });

  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
  /** `live.mjs run clean-install` from a copy, its script a stand-in saying `body`, the checkout at 2.171.0. */
  function runIt(body: string, tags = ['v2.171.0']) {
    const root = mkdtempSync(join(tmpdir(), 'hb-live-end-')); dirs.push(root);
    mkdirSync(join(root, 'scripts')); mkdirSync(join(root, 'docs'));
    writeFileSync(join(root, 'scripts', 'live.mjs'), readFileSync('scripts/live.mjs'));
    mkdirSync(join(root, 'src', 'openclaw'), { recursive: true });
    writeFileSync(join(root, 'src', 'openclaw', 'releaseLabel.mjs'), readFileSync('src/openclaw/releaseLabel.mjs'));
    writeFileSync(join(root, 'scripts', 'clean-install-test.sh'), body);
    writeFileSync(join(root, 'package.json'), '{"version":"2.171.0"}\n');
    writeFileSync(join(root, 'docs', 'live-test-runs.md'), '');
    const env = scriptEnv(root, fixtureToolPath(fixtureBin(root, dirs), ['git', 'bash']));
    const options = { cwd: root, env, encoding: 'utf8' as const };
    for (const args of [['init', '-q'], ['add', '.'], ['commit', '-qm', 'release'], ...tags.map((tag) => ['tag', tag])]) {
      const git = spawnSync('git', args, options);
      expect(git.status, git.stderr).toBe(0);
    }
    const r = spawnSync(process.execPath, ['scripts/live.mjs', 'run', 'clean-install', '--tag', 'v2.171.0'], options);
    return { code: r.status, out: r.stdout + r.stderr, rows: readRuns(readFileSync(join(root, 'docs', 'live-test-runs.md'), 'utf8')) };
  }
  const say = (v: string) => `echo; if [ "${v}" = "v2.171.0" ]; then
    if [ "$1" = --image ]; then echo "Install paths: fresh ${v} on $2"; else echo "Install paths: fresh ${v} on ubuntu:24.04, stable to ${v} on ubuntu:24.04"; fi
    fi; echo "── 18 passed, 0 failed · ${v} · logs: /x ──"; echo deleted\n`;

  it('records the release when a promotion tag shares HEAD, and refuses a promotion-only checkout before running', () => {
    const both = runIt(say('v2.171.0'), ['channels-latest', 'v2.171.0']);
    expect(both.code, both.out).toBe(0);
    expect(both.rows).toEqual([expect.objectContaining({ release: 'v2.171.0', result: 'pass' })]);
    const promotion = runIt('echo TEST_STARTED', ['channels-latest']);
    expect(promotion.code).toBe(2);
    expect(promotion.out).toContain('No release tag');
    expect(promotion.out).not.toContain('TEST_STARTED');
    expect(promotion.rows).toEqual([]);
  });

  it('runs the due checks from main past the deployed tag, using clean tagged source and recording on main', () => {
    const root = mkdtempSync(join(tmpdir(), 'hb-live-main-')); dirs.push(root);
    const bin = fixtureBin(root, dirs);
    const env = scriptEnv(root, fixtureToolPath(bin, ['git', 'bash']), {
      NODE_OPTIONS: '--require=' + join(root, 'diagnostics.cjs'),
    });
    const options = { cwd: root, env, encoding: 'utf8' as const };
    const git = (...args: string[]) => {
      const r = spawnSync('git', args, options);
      expect(r.status, r.stderr).toBe(0);
      return r.stdout;
    };
    const live = (args: string[], code = 0) => {
      const r = spawnSync(process.execPath, ['scripts/live.mjs', ...args], options);
      expect(r.status, r.stderr + r.stdout).toBe(code);
      return r.stdout;
    };
    git('init', '-q', '-b', 'main');
    mkdirSync(join(root, 'scripts')); mkdirSync(join(root, 'docs'));
    const ledger = join(root, 'docs/live-test-runs.md');
    writeFileSync(ledger, '');
    writeFileSync(join(root, 'scripts/live.mjs'), readFileSync('scripts/live.mjs'));
    mkdirSync(join(root, 'src', 'openclaw'), { recursive: true });
    writeFileSync(join(root, 'src', 'openclaw', 'releaseLabel.mjs'), readFileSync('src/openclaw/releaseLabel.mjs'));
    writeFileSync(join(root, 'scripts/clean-install-test.sh'), say('v2.171.0'));
    writeFileSync(join(root, 'diagnostics.cjs'), "global.fetch = async () => ({json: async () => ({version:'v2.171.0'})});");
    writeFileSync(join(root, 'package.json'), JSON.stringify({ version: '2.171.0', dependencies: { tsx: '4.0.0' } }));
    writeFileSync(join(bin, 'npm'), '#!/bin/sh\n[ "$*" = "ci --prefer-offline --omit=dev --no-audit --no-fund" ] && echo installed > dependency\n', { mode: 0o700 });
    const source = (name: string, body: string) => writeFileSync(join(root, 'scripts', name), body);
    source('upgrade-check.sh', '[[ -f dependency && ! -e dirty ]] || exit 1\n');
    source('smoke.sh', 'exit 1\n'); // A fix after the tag must never earn it a pass.
    git('add', '.'); git('commit', '-qm', 'release'); git('tag', 'v2.171.0');
    source('smoke.sh', 'exit 0\n');
    git('commit', '-qam', 'later smoke fix');
    writeFileSync(join(root, 'dirty'), '');
    source('upgrade-check.sh', 'exit 1\n');
    const due = live(['due']);
    const names = ['upgrade-check', 'smoke-adopt', 'clean-install', 'clean-install-ubuntu-2204', 'clean-install-debian-12'];
    for (const name of names) {
      const failed = name === 'smoke-adopt';
      live(['run', name], failed ? 1 : 0);
      expect(readRuns(readFileSync(ledger, 'utf8')).at(-1)).toMatchObject({
        test: name, release: 'v2.171.0', result: failed ? 'fail' : 'pass',
      });
    }
    const recorded = readFileSync(ledger, 'utf8');
    git('tag', 'v2.172.0', 'v2.171.0');
    live(['run', 'upgrade-check', '--tag', 'v2.172.0'], 2);
    expect(readFileSync(ledger, 'utf8')).toBe(recorded);
    expect(git('worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(1);
    for (const name of names) expect(due).toContain(name);
    expect(live(['due'])).not.toMatch(/^  (?:upgrade-check|clean-install)/m);
  }, 30_000);

  it('records a transfer pass only with the checksum from the completed large copy', () => {
    const root = mkdtempSync(join(tmpdir(), 'hb-transfer-ledger-')); dirs.push(root);
    const env = scriptEnv(root, fixtureToolPath(fixtureBin(root, dirs), ['node']), {
      NODE_OPTIONS: '--require=' + join(root, 'diagnostics.cjs'),
    });
    mkdirSync(join(root, 'scripts')); mkdirSync(join(root, 'docs'));
    mkdirSync(join(root, 'src/openclaw'), { recursive: true });
    for (const file of ['scripts/live.mjs', 'src/openclaw/releaseLabel.mjs']) {
      writeFileSync(join(root, file), readFileSync(file));
    }
    writeFileSync(join(root, 'diagnostics.cjs'), "global.fetch = async () => Response.json({version:'v2.209.0'});");
    const smallCopy = 'Summary\n  PASS  T1 clone  (1s)\n  PASS  T2 template  (1s)\n  PASS  T3 restore  (1s)';
    const proof = 'Large transfer verified (HATCHABOT/2, source restart, imported SHA-256): ' + 'a'.repeat(64);
    for (const [report, result] of [[smallCopy, 'fail'], [proof + '\n' + smallCopy, 'pass']]) {
      writeFileSync(join(root, 'scripts/transfer-scenarios.mjs'), 'console.log(' + JSON.stringify(report) + ')');
      const r = spawnSync(process.execPath, ['scripts/live.mjs', 'run', 'transfer'], { cwd: root, env, encoding: 'utf8' });
      const rows = readRuns(readFileSync(join(root, 'docs/live-test-runs.md'), 'utf8'));
      expect(r.error).toBeUndefined();
      expect(rows.at(-1), r.stdout + r.stderr).toMatchObject({ test: 'transfer', result, release: 'v2.209.0' });
      expect(r.status, r.stderr).toBe(result === 'pass' ? 0 : 1);
    }
  });
  it.each<{ scenario: string; skip: string; left?: Record<string, string>; result: string; note: string }>([
    { scenario: 'phase A skipped', skip: 'A', result: 'skip', note: 'phase A skipped; copy check from a classic store to a classic store, ids the same (asserted); Install image of hatchabot-runtime:latest (the same image, by id) copied from a classic store to a classic store, ids the same (asserted)' },
    { scenario: 'phase B skipped', skip: 'B', result: 'skip', note: 'phase B skipped; copy check from a classic store to a classic store, ids the same (asserted); Install image not run (--no-image)' },
    { scenario: 'both phases passed', skip: '', result: 'pass', note: 'copy check from a classic store to a classic store, ids the same (asserted); Install image of hatchabot-runtime:latest (the runner behind) copied from a classic store to a classic store, ids the same (asserted)' },
    // A current runner, phase A on --old-image, and Install image left out for its reason: the row says it, and the run is a pass (HB-2124).
    { scenario: 'both phases passed, the runner on another build of this OpenClaw', skip: '', left: { FIXTURE_BUILD: 'another' }, result: 'pass', note: 'copy check from a classic store to a classic store, ids the same (asserted); Install image not run: the runner\'s hatchabot-runtime:latest is another build' },
    { scenario: 'both phases passed, the default image named by its digest', skip: '', left: { FIXTURE_DEFAULT: 'registry.example/runtime@sha256:0000fixture' }, result: 'pass', note: 'copy check from a classic store to a classic store, ids the same (asserted); Install image not run: the default is named by its digest' },
    { scenario: 'no Install image check', skip: '', result: 'fail', note: 'no Install image check reported' },
    { scenario: 'no summary', skip: 'A', result: 'fail', note: 'no confirmation that runner phases A and B passed' },
  ])('records the runner ledger for $scenario', ({ scenario, skip, left, result, note }) => {
    const root = mkdtempSync(join(tmpdir(), 'hb-runner-skip-')); dirs.push(root);
    const bin = fixtureBin(root, dirs);
    const env = scriptEnv(root, fixtureToolPath(bin, ['node']), {
      FIXTURE_SKIP: skip, HATCHABOT_TOKEN: 'fixture', NODE_OPTIONS: '--require=' + join(root, 'runner.cjs'), ...(left && { FIXTURE_CURRENT: '1', ...left }),
    });
    mkdirSync(join(root, 'docs')); mkdirSync(join(root, 'scripts'));
    mkdirSync(join(root, 'src/openclaw'), { recursive: true });
    for (const file of ['scripts/live.mjs', 'scripts/live-lib.mjs', 'scripts/gateway-tool.cjs', 'scripts/runner-scenarios.mjs', 'src/openclaw/releaseLabel.mjs']) {
      writeFileSync(join(root, file), readFileSync(file));
    }
    mkdirSync(join(root, 'hatchabot-data/embed'), { recursive: true });
    writeFileSync(join(root, 'runner.cjs'), readFileSync('test/fixtures/runner-phases.cjs'));
    // A warning on stderr after the summary must not hide the confirmation.
    if (scenario === 'both phases passed') appendFileSync(join(root, 'runner.cjs'), "\nprocess.on('exit', () => process.stderr.write('(node) a late warning\\n'));\n");
    writeFileSync(join(bin, 'docker'), `#!/bin/sh
version=2026.9.8 build=fixture
if [ "$1" = -H ]; then
  shift 2
  build="\${FIXTURE_BUILD:-fixture}"
  read -r version < runner-version
fi
case "$*" in
  "tag old-image:test hatchabot-runtime:latest") echo 2026.7.1 > runner-version ;;
  "tag sha256:0000$build hatchabot-runtime:latest") echo 2026.9.8 > runner-version ;;
  "image inspect "*" --format {{.Id}}") echo "sha256:0000$build" ;;
  "volume ls"*) echo fixture-embed-keys ;;
  *"/v/keys.json") read -r keys < runner-keys; echo "$keys" ;;
  *"openclaw --version") echo "$version" ;;
  *"memory search"*) read -r note < "$2-note"; echo "$note" ;;
  *"memory status"*) echo 'embeddings: ready' ;;
  "image inspect --format"*" hatchabot-runtime-check:"*) echo "sha256:0000fixture|linux/amd64|2026.9.8||fixture|node" ;;
  "image inspect --format"*) echo "sha256:0000$build|linux/amd64|$version||$build|node" ;;
  "version --format"*) echo linux/amd64 ;;
esac
`, { mode: 0o700 });
    // A long end pushes what a phase said out of the kept output; a run that left Install image out is read whole.
    writeFileSync(join(bin, 'hbt'), `#!/bin/sh\nexec node -e 'console.log("x".repeat(${left ? 100 : 25_000}))'\n`, { mode: 0o700 });
    if (scenario === 'no summary') writeFileSync(join(root, 'scripts/runner-scenarios.mjs'), '// exits successfully without a phase report\n');
    // Both phases passed, and no word of Install image (a run of a script from before HB-2032's check).
    if (scenario === 'no Install image check') writeFileSync(join(root, 'scripts/runner-scenarios.mjs'), "console.log('Summary\\n  PASS  B1 rebuilt\\nRunner phases A and B passed');\n");
    const r = spawnSync(process.execPath, ['scripts/live.mjs', 'run', 'runner-scenarios', '--', ...(skip === 'B' ? ['--no-image'] : []), ...(left ? ['--old-image', 'old-image:test'] : [])], { cwd: root, env, encoding: 'utf8' });
    const row = readRuns(readFileSync(join(root, 'docs/live-test-runs.md'), 'utf8')).at(-1);
    expect(row, r.stdout.slice(-2000) + r.stderr).toMatchObject({
      test: 'runner-scenarios', release: 'v2.209.0', result, note,
    });
    expect(r.error).toBeUndefined();
    expect(r.status, r.stderr).toBe(result === 'fail' ? 1 : 0);
    if (scenario === 'no summary' || scenario === 'no Install image check') return;
    if (skip !== 'A') for (const phase of ['A0', 'A1', 'A2']) expect(r.stdout).toContain('PASS  ' + phase);
    if (skip !== 'B') {
      if (left) expect(r.stdout.length).toBeLessThan(20_000);
      else expect(r.stdout).toMatch(/x{20001}/);
      expect(r.stdout).toMatch(/PASS  B2/);
      expect(r.stdout).toMatch(/PASS  B3/);
    }
    if (result === 'pass') for (const phase of ['B1', 'B4']) expect(r.stdout).toContain('PASS  ' + phase);
  });

  it('pins parallel and serial run-due children and rejects a serving release change before recording', () => {
    const root = mkdtempSync(join(tmpdir(), 'hb-batch-pin-')); dirs.push(root);
    const bin = fixtureBin(root, dirs);
    const env = scriptEnv(root, fixtureToolPath(bin, ['git', 'node']), { NODE_OPTIONS: '--require=' + join(root, 'fixture.cjs'), TMPDIR: root });
    const options = { cwd: root, env, encoding: 'utf8' as const };
    mkdirSync(join(root, 'scripts')); mkdirSync(join(root, 'docs'));
    writeFileSync(join(root, 'scripts/live.mjs'), readFileSync('scripts/live.mjs'));
    mkdirSync(join(root, 'src', 'openclaw'), { recursive: true });
    writeFileSync(join(root, 'src', 'openclaw', 'releaseLabel.mjs'), readFileSync('src/openclaw/releaseLabel.mjs'));
    const due = ['privacy', 'capabilities'], tag = 'v2.171.0';
    const ledger = join(root, 'docs/live-test-runs.md');
    writeFileSync(ledger, tests.filter(t => !due.includes(t.name)).map(t => `| 2026-10-08 | ${t.name} | pass | ${tag} | 1 | |\n`).join(''));
    for (const script of ['privacy-check.mjs', 'capability-scenario.mjs']) writeFileSync(join(root, 'scripts', script), 'console.log("fixture")');
    writeFileSync(join(root, 'fixture.cjs'), `
      let reads = 0;
      global.fetch = async () => ({json: async () => ({version: ++reads === 1 ? '${tag}' : 'v2.172.0'})});
      if (process.argv[2] === 'run') require('node:fs').appendFileSync('children', JSON.stringify(process.argv.slice(2))+'\\n');
    `);
    for (const args of [['init', '-q'], ['add', '.'], ['commit', '-qm', 'release'], ['tag', tag]]) {
      const git = spawnSync('git', args, options); expect(git.status, git.stderr).toBe(0);
    }
    const r = spawnSync(process.execPath, ['scripts/live.mjs', 'run-due', tag], options);
    expect(r.status, r.error?.message ?? r.stdout).toBe(1);
    expect(readFileSync(join(root, 'children'), 'utf8').trim().split('\n').map(s => JSON.parse(s)).sort())
      .toEqual(due.map(name => ['run', name, '--tag', tag]).sort());
    for (const name of due) expect(readRuns(readFileSync(ledger, 'utf8')).find((row: {test: string}) => row.test === name))
      .toMatchObject({ release: tag, result: 'fail', note: expect.stringContaining('v2.172.0') });
  });
  it('uses tagged Google instructions and plugin rules with the current scenarios', () => {
    const root = mkdtempSync(join(tmpdir(), 'hb-live-inputs-')); dirs.push(root);
    const bin = fixtureBin(root, dirs);
    const env = scriptEnv(root, fixtureToolPath(bin, ['git', 'bash']), { HB_LIVE_TEST_RELEASE: 'v2.171.0' });
    const options = { cwd: root, env, encoding: 'utf8' as const };
    const git = (...args: string[]) => expect(spawnSync('git', args, options).status).toBe(0);
    mkdirSync(join(root, 'scripts')); mkdirSync(join(root, 'src/openclaw'), { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module', version: '2.171.0' }));
    for (const script of ['live', 'core-scenarios', 'core-live-helpers', 'google-scenarios']) {
      writeFileSync(join(root, `scripts/${script}.mjs`), readFileSync(`scripts/${script}.mjs`));
    }
    const npm = join(bin, 'npm');
    writeFileSync(npm, '#!/bin/sh\n[ "$*" = "ci --offline --ignore-scripts --include=dev --no-audit --no-fund" ]\n', { mode: 0o700 });
    writeFileSync(join(bin, 'docker'), '#!/bin/sh\necho "sample||none"\n', { mode: 0o700 });
    const product = (name: string, code: string) => writeFileSync(join(root, 'src/openclaw', name), code);
    product('releaseLabel.mjs', 'export const atLeast=()=>false, practiceVersionOutput=/^(OpenClaw)/');
    product('workspace.ts', 'export const googleAccountsSection = () => "tagged mail section for pat@example.org"');
    product('configWriter.ts', 'export const RELIED_PLUGINS = [{ id: "tagged-required", from: "bundled" }]');
    mkdirSync(join(root, 'src/orchestrator/google'), { recursive: true });
    writeFileSync(join(root, 'src/orchestrator/google/googleConnections.ts'), 'export const materializeConnections = async () => [{ ok: false, error: "the tagged import" }]');
    product('capabilityProbe.cjs', 'exports.registryPlugins = () => new Map()');
    writeFileSync(join(root, 'scripts/live-lib.mjs'), `
      export const api = path => ({status:200,json:path.endsWith('/usage') ? {calls:1,totalTokens:12} : {active:'duckduckgo',keySet:false}});
      export const createAgent = () => { console.log('AGENT CREATED'); return {name:'test',slug:'test'}; };
      export const log = console.log, summary = () => true, workspaceOf = () => '/workspace';
      export const requireRoom = () => {}, cleanupAgents = () => {}, gatewayTool = () => {};
      export const inAgent = (_, argv) => {
        console.log(JSON.stringify(argv));
        if (argv[1] === '--version') return {code:0,out:'OpenClaw 2026.9.8'};
        if (argv[1] === 'config' && argv[2] === 'get') return {code:0,out:'{}'};
        if (argv[1] === 'agent') return {code:0,out:'{"result":{"meta":{"agentMeta":{"sessionId":"fixture"}}}}'};
        if (argv[0] === 'node' && argv.length > 4) return {code:0,out:'"2026-09-08-1230.md"'};
        return {code:0,out:'[]'};
      };
      export const scenario = async (name, fn) => { if (/^(C4|C5|C6|G1) /.test(name)) console.log(await fn()); };
    `);
    git('init', '-q'); git('add', '.'); git('commit', '-qm', 'release'); git('tag', 'v2.171.0');
    // The harness asks its own checkout's boundary (the real one), never the tag's broken comparator.
    const boundary = readFileSync('src/openclaw/releaseLabel.mjs');
    product('releaseLabel.mjs', boundary.toString());
    product('workspace.ts', 'export const googleAccountsSection = () => "checkout mail section"');
    product('configWriter.ts', 'export const RELIED_PLUGINS = []');
    product('capabilityProbe.cjs', 'exports.registryPlugins = () => new Map([["tagged-required", {}]])');
    git('commit', '-qam', 'changed product inputs');
    const run = (script: string, status = 0) => {
      const r = spawnSync(process.execPath, [`scripts/${script}-scenarios.mjs`], options);
      if (r.error) throw r.error;
      expect(r.status, r.stdout + r.stderr).toBe(status);
      return r.stdout;
    };
    const mail = run('google');
    expect(mail).toContain(Buffer.from('tagged mail section for pat@example.org').toString('base64'));
    expect(mail).not.toContain(Buffer.from('checkout mail section').toString('base64'));
    expect(mail).toContain('the tagged import');
    const core = run('core');
    expect(core).toContain('tagged-required (undefined) is no longer part of this OpenClaw');
    expect(core).toContain('reset saved this turn');
    const helper = join(root, 'scripts/core-live-helpers.mjs'), harness = readFileSync(helper);
    const tag = (version: string) => {
      writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module', version }));
      git('add', '.'); git('commit', '-qm', version); git('tag', 'v' + version);
      env.HB_LIVE_TEST_RELEASE = 'v' + version;
    };
    // No CJS parser or releaseLabel on the historical tag.
    rmSync(join(root, 'src/openclaw/capabilityProbe.cjs'));
    rmSync(join(root, 'src/openclaw/releaseLabel.mjs'));
    product('configWriter.ts', 'export const RELIED_PLUGINS = [{id:"historical",from:"bundled"}]');
    writeFileSync(helper, 'export function pluginsById(){ console.log("HISTORICAL PARSER"); return new Map() }');
    tag('2.172.0');
    writeFileSync(helper, harness);
    product('releaseLabel.mjs', boundary.toString());
    expect(run('core')).toContain('HISTORICAL PARSER');
    product('capabilityProbe.cjs', 'exports.registryPlugins = false');
    tag('2.173.0');
    const missing = run('core', 1);
    expect(missing).toContain('lacks callable registryPlugins');
    expect(missing).not.toContain('AGENT CREATED');

  });

  it.each(['cache miss', 'SIGINT', 'SIGTERM'])('cleans up offline input preparation on %s before an agent is created', async mode => {
    const root = mkdtempSync(join(tmpdir(), 'hb-offline-input-')); dirs.push(root);
    const bin = fixtureBin(root, dirs);
    const env = scriptEnv(root, fixtureToolPath(bin, ['git']), { HB_LIVE_TEST_RELEASE: 'v2.171.0', TMPDIR: root });
    const options = { cwd: root, env };
    mkdirSync(join(root, 'scripts')); mkdirSync(join(root, 'src/openclaw'), { recursive: true });
    writeFileSync(join(root, 'package.json'), '{"type":"module","version":"2.171.0"}');
    writeFileSync(join(root, 'src/openclaw/workspace.ts'), 'export const googleAccountsSection = () => ""');
    writeFileSync(join(root, 'src/openclaw/releaseLabel.mjs'), readFileSync('src/openclaw/releaseLabel.mjs'));
    for (const name of ['live', 'google-scenarios']) writeFileSync(join(root, 'scripts', name + '.mjs'), readFileSync('scripts/' + name + '.mjs'));
    writeFileSync(join(root, 'scripts/live-lib.mjs'), `
      import {writeFileSync} from 'node:fs';
      export const createAgent = () => writeFileSync('created','unexpected');
      export const cleanupAgents = () => {}, inAgent = () => {}, workspaceOf = () => '', requireRoom = () => {}, scenario = () => {}, summary = () => true, log = console.log;
    `);
    const hold = `exec ${process.execPath} -e 'console.log("preparing");setTimeout(()=>process.exit(75),5000)'`;
    writeFileSync(join(bin, 'npm'), `#!/bin/sh
      [ "$*" = 'ci --offline --ignore-scripts --include=dev --no-audit --no-fund' ] || exit 99
      echo "$*" > "$HOME/npm-args"
      ${mode === 'cache miss' ? 'exit 1' : hold}
    `, { mode: 0o700 });
    const git = (...args: string[]) => spawnSync('git', args, { ...options, encoding: 'utf8' });
    for (const args of [['init', '-q'], ['add', '.'], ['commit', '-qm', 'release'], ['tag', env.HB_LIVE_TEST_RELEASE!]]) expect(git(...args).status).toBe(0);
    const child = spawn(process.execPath, ['scripts/google-scenarios.mjs'], { ...options, stdio: ['ignore', 'pipe', 'pipe'], timeout: 15000 });
    let out = '', signalled = false;
    child.stdout.on('data', chunk => {
      out += chunk;
      if (mode !== 'cache miss' && !signalled && out.includes('preparing')) {
        signalled = true;
        child.kill(mode as NodeJS.Signals);
      }
    });
    child.stderr.on('data', chunk => { out += chunk; });
    const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
    expect(code, out).toBe(1);
    expect(out).toContain(mode === 'cache miss' ? 'npm cache' : 'interrupted');
    expect(signalled).toBe(mode !== 'cache miss');
    expect(readFileSync(join(root, 'npm-args'), 'utf8')).toContain('--offline --ignore-scripts');
    expect(existsSync(join(root, 'created'))).toBe(false);
    expect(readdirSync(root).filter(f => f.startsWith('hb-release-'))).toEqual([]);
    expect(git('worktree', 'list', '--porcelain').stdout.match(/^worktree /gm)).toHaveLength(1);
  });
  it('run: ended on the release: a pass', () => {
    const r = runIt(say('v2.171.0'));
    expect(r.rows).toEqual([expect.objectContaining({ test: 'clean-install', result: 'pass', release: 'v2.171.0', note: 'fresh v2.171.0 on ubuntu:24.04, stable to v2.171.0 on ubuntu:24.04' })]);
    expect(r.code, r.out).toBe(0);
    expect(r.out).not.toMatch(/Not a pass/);
  }, 30_000);
  it('a matching doctor version alone cannot earn an install pass', () => {
    const r = runIt('echo "── 18 passed, 0 failed · v2.171.0 · logs: /x ──"');
    expect(r.rows).toEqual([expect.objectContaining({ result: 'fail', note: 'no completed install paths reported' })]);
    expect(r.code).toBe(1);
  });
  it.each(['fresh v2.171.0 on ubuntu:24.04', 'fresh v2.171.0 on hb-debian-12',
    'fresh v2.170.0 on ubuntu:24.04, stable to v2.171.0 on ubuntu:24.04'])('rejects the wrong install paths %s', paths => {
    const r = runIt(`echo "Install paths: ${paths}"; echo "── 18 passed, 0 failed · v2.171.0 · logs: /x ──"`);
    expect(r.code, r.out).toBe(1);
    expect(r.rows.at(-1)).toMatchObject({ result: 'fail', note: 'wrong install paths: ' + paths });
  });
  it('run: ended on another release: recorded as a failure with why, says so, and does not exit 0', () => {
    const r = runIt(say('v2.170.1'));
    expect(r.rows).toEqual([expect.objectContaining({ result: 'fail', release: 'v2.170.1', note: 'ended on v2.170.1, not v2.171.0' })]);
    expect(r.out).toMatch(/Not a pass: this run ended on v2\.170\.1, and the release under test is v2\.171\.0/);
    expect(r.code).toBe(1);
  }, 30_000);
  it('run: names no version: not a pass either', () => {
    const r = runIt(say('release unknown'));
    expect(r.rows).toEqual([expect.objectContaining({ result: 'fail', note: 'ended on an unknown version, not v2.171.0' })]);
    expect(r.code).toBe(1);
  }, 30_000);
  it('run: its own failure and its own SKIP behave as before', () => {
    const failed = runIt(`${say('v2.170.1')}exit 1\n`);
    expect(failed.rows).toEqual([expect.objectContaining({ result: 'fail', release: 'v2.170.1', note: 'ended on v2.170.1, not v2.171.0' })]);
    expect(failed.code).toBe(1);
    expect(failed.out).toContain('Not a pass');
    const skipped = runIt('echo "SKIP: nothing to test"\n');
    expect(skipped.rows).toEqual([expect.objectContaining({ result: 'skip', note: '' })]);
    expect(skipped.code).toBe(0);
    expect(skipped.out).not.toMatch(/Not a pass/);
  }, 30_000);
  it('a mismatch does not clear the gate: the release is still due', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-live-end-repo-')); dirs.push(dir);
    const env = { HOME: dir, PATH: process.env.PATH ?? '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: '/dev/null',
      GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' };
    const git = (...a: string[]) => { const r = spawnSync('git', a, { cwd: dir, env, encoding: 'utf8' }); if (r.status !== 0) throw new Error(r.stderr); };
    git('init', '-q', '-b', 'main');
    git('commit', '-qm', 'target', '--allow-empty'); git('tag', 'v2.0.0');
    git('commit', '-qm', 'published latest', '--allow-empty'); git('tag', 'v2.1.0');
    const T = [{ name: 'clean-install', cmd: ['bash', 'a.sh'], area: ['install.sh'], endsOnRelease: true }];
    const row = { date: '2026-10-31', test: 'clean-install', result: 'pass', release: 'v2.0.0', minutes: 2, note: '' };
    const failed = { ...row, release: 'v2.1.0', result: 'fail', note: 'ended on v2.1.0, not v2.0.0' };
    const rows = [row, { ...row, release: 'v2.1.0' }, failed];
    expect(dueFor('v2.0.0', rows, T, dir)).toEqual([{ test: 'clean-install', why: 'its latest run on v2.0.0 failed' }]);
    expect(dueFor('v2.1.0', rows, T, dir)).toEqual([]);
    expect(dueFor('v2.0.0', [...rows, { ...row }], T, dir)).toEqual([]);
  });
});

/**
 * The candidate gate and the restore drill run from the live install's
 * folder, its own copies, as its service runs there (HB-1759): run from this
 * checkout they read the checkout's `.env` and the docker context written
 * down beside the checkout's database, not the install's. live.mjs from a
 * copy, the install a folder of stand-ins, its version asked of a server
 * here: no real install, script or docker.
 */
describe('the gate and the drill run from the live install\'s folder (HB-1759)', () => {
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
  async function world(o: { installVersion?: string; noScript?: boolean; prodDir?: 'env' | 'config' | 'default' } = {}) {
    const root = mkdtempSync(join(tmpdir(), 'hb-live-install-')); dirs.push(root);
    const checkout = join(root, 'checkout'), home = join(root, 'home');
    const install = o.prodDir === 'default' ? join(home, 'hatchabot-prod') : join(root, 'made-up-install');
    for (const d of [join(checkout, 'scripts'), join(checkout, 'docs'), join(install, 'scripts'), join(home, '.config', 'hatchabot')]) mkdirSync(d, { recursive: true });
    writeFileSync(join(checkout, 'scripts', 'live.mjs'), readFileSync('scripts/live.mjs'));
    mkdirSync(join(checkout, 'src', 'openclaw'), { recursive: true });
    writeFileSync(join(checkout, 'src', 'openclaw', 'releaseLabel.mjs'), readFileSync('src/openclaw/releaseLabel.mjs'));
    writeFileSync(join(checkout, 'package.json'), '{"version":"2.300.0"}\n');
    writeFileSync(join(checkout, 'docs', 'live-test-runs.md'), '');
    // Each stand-in says whose copy it is, where it ran, and what it was given.
    const standIn = (whose: string) => `#!/usr/bin/env bash\necho "ran: ${whose} in $PWD with $*"\n`;
    for (const f of ['candidate-gate.sh', 'restore-drill.sh']) {
      writeFileSync(join(checkout, 'scripts', f), standIn('checkout'));
      if (!o.noScript) writeFileSync(join(install, 'scripts', f), standIn('install'));
    }
    writeFileSync(join(install, 'package.json'), `{"version":"${o.installVersion ?? '2.299.0'}"}\n`);
    const server = createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/v1/diagnostics') return res.end(JSON.stringify({ version: 'v2.299.0' }));
      res.statusCode = 404; res.end('{}');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const config = [`HATCHABOT_URL=${url}`, 'HATCHABOT_TOKEN=made-up', ...(o.prodDir === 'config' ? [`HATCHABOT_PROD_DIR=${install}`] : [])];
    writeFileSync(join(home, '.config', 'hatchabot', 'env'), config.join('\n') + '\n');
    const run = (name: string) => new Promise<{ code: number | null; out: string; rows: ReturnType<typeof readRuns> }>((resolve) => {
      const child = spawn(process.execPath, ['scripts/live.mjs', 'run', name], {
        cwd: checkout,
        env: { HOME: home, PATH: '/usr/bin:/bin', GIT_CEILING_DIRECTORIES: root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', ...(o.prodDir === undefined || o.prodDir === 'env' ? { HATCHABOT_PROD_DIR: install } : {}) },
      });
      let out = '';
      child.stdout!.on('data', (c) => { out += String(c); });
      child.stderr!.on('data', (c) => { out += String(c); });
      child.on('close', (code) => { server.close(); resolve({ code, out, rows: readRuns(readFileSync(join(checkout, 'docs', 'live-test-runs.md'), 'utf8')) }); });
    });
    return { run, install, checkout };
  }

  it('runs the install\'s own copy, in its folder, named by HATCHABOT_PROD_DIR in this shell or in ~/.config/hatchabot/env, else ~/hatchabot-prod', async () => {
    for (const prodDir of ['env', 'config', 'default'] as const) {
      for (const name of ['candidate-gate', 'restore-drill']) {
        const w = await world({ prodDir });
        const r = await w.run(name);
        expect(r.out, `${prodDir} ${name}`).toContain(`ran: install in ${w.install} with${name === 'candidate-gate' ? ' hatchabot-runtime:latest' : ''}`);
        expect(r.out, `${prodDir} ${name}`).not.toContain('ran: checkout');
        expect(r.code, r.out).toBe(0);
        expect(r.rows).toEqual([expect.objectContaining({ test: name, result: 'pass', release: 'v2.299.0' })]);
      }
    }
  }, 60_000);

  it('a folder without the script, or holding another release than the install answers, runs nothing and records nothing', async () => {
    for (const o of [{ noScript: true }, { installVersion: '2.298.0' }]) {
      const w = await world(o);
      const r = await w.run('candidate-gate');
      expect(r.code, JSON.stringify(o)).toBe(2);
      expect(r.out).not.toContain('ran:');
      expect(r.out).toMatch(o.noScript ? /has no scripts\/candidate-gate\.sh/ : /holds v2\.298\.0, but the live install answers v2\.299\.0/);
      expect(r.out).toContain('Set HATCHABOT_PROD_DIR=<that folder> in ~/.config/hatchabot/env');
      expect(r.rows).toEqual([]);
    }
  }, 30_000);

  it('a test that is not one of them still runs this checkout\'s copy (regress-autonomous)', async () => {
    const w = await world();
    writeFileSync(join(w.checkout, 'scripts', 'regress-autonomous.sh'), '#!/usr/bin/env bash\necho "ran: checkout in $PWD"\n');
    const r = await w.run('regress-autonomous');
    expect(r.out).toContain(`ran: checkout in ${w.checkout}`);
    expect(r.code, r.out).toBe(0);
  }, 30_000);
});

type Area = Array<string | { path: string; near: RegExp }>;

/**
 * scripts/runner-scenarios.mjs against a fake install (an HTTP server here)
 * and a docker shim that only logs: no real docker, runner or install.
 */
describe('runner-scenarios.mjs in a sandbox (review, 2026-10-09)', () => {
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
  async function world(ping: (n: number) => object, onCreate?: (child: ReturnType<typeof spawn>) => void, defaultName = 'hatchabot-runtime:latest') {
    const root = mkdtempSync(join(tmpdir(), 'hb-runner-')); dirs.push(root);
    mkdirSync(join(root, 'bin'));
    const dockerLog = join(root, 'docker.log');
    // The runner's image names an Install left (one per line), as `docker image ls` lists them.
    const stagesThere = join(root, 'stages-there');
    // What the runner's default is, when it is not this machine's image (docker image inspect's line).
    const runnerDefault = join(root, 'runner-default');
    writeFileSync(join(root, 'bin', 'docker'), `#!/bin/sh
echo "$*" >> '${dockerLog}'
case "$*" in
  *"image inspect hatchabot-runtime:latest"*) echo sha256:0000current00000000 ;;
  *"image inspect old-image:test"*) echo sha256:0000old000000000000 ;;
  "-H ssh://runner.test image inspect --format"*" ${defaultName}")
    if [ -f '${runnerDefault}' ]; then cat '${runnerDefault}'; else echo 'sha256:0000current00000000|linux/amd64|2026.9.8|jq||node'; fi ;;
  *"image inspect --format"*) echo 'sha256:0000current00000000|linux/amd64|2026.9.8|jq||node' ;;
  "-H ssh://runner.test info --format"*) echo '[["driver-type","io.containerd.snapshotter.v1"]]' ;;
  "-H ssh://runner.test version --format"*) echo linux/amd64 ;;
  "image ls"*) echo 'hatchabot-runtime:latest' ;;
  "-H ssh://runner.test image ls"*) cat '${stagesThere}' 2>/dev/null ;;
esac
exit 0
`, { mode: 0o755 });
    writeFileSync(join(root, 'bin', 'hbt'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    let pings = 0;
    let child: ReturnType<typeof spawn> | undefined;
    const install = { leaves: '', posted: 0 };
    const server = createServer((req, res) => {
      const send = (body: unknown) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)); };
      const url = req.url ?? '';
      if (url === '/v1/hosts') return send([{ id: 'local', kind: 'local', name: 'This machine' }, { id: 'r1', kind: 'cloud', name: 'Test runner', settings: { dockerHost: 'ssh://runner.test' } }]);
      if (url === '/v1/agents' && req.method === 'GET') return send([]);
      if (url === '/v1/security/posture') return send({ report: { limits: { agentCap: 10, liveAgents: 7, remainingAgents: 3 } } });
      if (url === '/v1/hosts/r1/ping') return send(ping(pings++));
      if (url === '/v1/runtime/images') return send({ default: defaultName });
      if (url === '/v1/hosts/r1/install-image') {
        if (req.method === 'POST') { install.posted++; res.statusCode = 202; writeFileSync(stagesThere, install.leaves); }
        return send({ done: true, ok: true, bytes: 2e9, startedAt: '2026-12-24T09:00:00Z', finishedAt: '2026-12-24T09:04:00Z' });
      }
      if (url === '/v1/ai-profiles') return send([{ id: 'p1', defaultSource: true }]);
      if (url === '/v1/agents' && req.method === 'POST') { onCreate?.(child!); return; } // never answers
      res.statusCode = 404; send({ error: 'not here' });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as AddressInfo).port;
    const run = (args: string[]) => new Promise<{ code: number | null; out: string }>((resolve) => {
      child = spawn(process.execPath, ['scripts/runner-scenarios.mjs', '--runner', 'Test runner', ...args], {
        env: { HOME: root, PATH: `${pathEntry(join(root, 'bin'))}:/usr/bin:/bin`, HATCHABOT_URL: `http://127.0.0.1:${port}`, HATCHABOT_TOKEN: 'x' },
      });
      let out = '';
      child.stdout!.on('data', (c) => { out += String(c); });
      child.stderr!.on('data', (c) => { out += String(c); });
      child.on('close', (code) => { server.close(); resolve({ code, out }); });
    });
    return { run, install, runnerDefault: (line: string) => writeFileSync(runnerDefault, `${line}\n`), dockerLog: () => (existsSync(dockerLog) ? readFileSync(dockerLog, 'utf8') : '') };
  }

  it('every run copies the image Install publishes under a scratch name and checks it; Install runs on a current runner only when the runner\'s image under that name is this machine\'s, by id or as the same build by its labels, and says which (HB-2032)', async () => {
    const current = () => ({ reachable: true, hasImage: true, imageVersion: '2026.9.8', currentVersion: '2026.9.8' });
    // Phase B's first agent is never made: the run is stopped there.
    const w = await world(current, (child) => child.kill('SIGINT'));
    const r = await w.run([]);
    expect(r.out).toMatch(/SKIP phase A/);
    // I0: tagged by id under a scratch name, saved, loaded there, read, removed from both; no name an agent uses written.
    const log = w.dockerLog();
    const scratch = /^tag sha256:0000current00000000 (hatchabot-runtime-check:[0-9a-f-]{36})$/m.exec(log)?.[1];
    expect(scratch, log).toBeDefined();
    expect(log).toContain(`save ${scratch}\n`);
    expect(log).toContain('-H ssh://runner.test load\n');
    expect(log).toContain(`rmi ${scratch}\n`);
    expect(log).toContain(`-H ssh://runner.test rmi ${scratch}\n`);
    expect(log).not.toMatch(/^-H ssh:\/\/runner\.test tag .* hatchabot-runtime:latest$/m);
    expect(r.out).toContain('✓ the copy is the image read here: OpenClaw 2026.9.8, extra packages "jq", user node, built from the same inputs, for linux/amd64');
    expect(r.out).toContain('✓ image ids the same: 0000current0 here, 0000current0 on Test runner (this machine classic, Test runner containerd: a containerd store may give a copy its own id, so not asserted)');
    expect(r.out).toContain('✓ the scratch name is gone from both machines');
    // I: the runner's image under the published name is this machine's by id, so Install changes nothing, and runs.
    expect(r.out).toContain("Test runner's hatchabot-runtime:latest is this machine's image (the same image, by id)");
    expect(w.install.posted).toBe(1);
    expect(r.out).toContain("✓ Test runner's hatchabot-runtime:latest is the image read here: OpenClaw 2026.9.8, extra packages \"jq\", user node, built from the same inputs");
    expect(r.out).toContain("✓ Test runner's hatchabot-runtime:latest is built for linux/amd64, and its Docker runs linux/amd64");
    expect(r.out).toContain('✓ no stage left on this machine');
    expect(r.out).toContain('✓ no stage left on Test runner');
    // The same build by its labels, under another id: installed, and said so.
    const build = await world(current, (child) => child.kill('SIGINT'));
    build.runnerDefault('sha256:0000build000000000|linux/amd64|2026.9.8|jq||node');
    expect((await build.run([])).out).toContain("Test runner's hatchabot-runtime:latest is this machine's image (the same build, by its labels)");
    expect(build.install.posted).toBe(1);
    // A stage left on the runner fails the scenario, by name.
    const left = await world(current, (child) => child.kill('SIGINT'));
    left.install.leaves = 'hatchabot-runtime-check:0b7e2c4a-1d3f-4a5b-8c6d-9e0f1a2b3c4d\n';
    expect((await left.run([])).out).toContain('✗ no stage left on Test runner — hatchabot-runtime-check:0b7e2c4a-1d3f-4a5b-8c6d-9e0f1a2b3c4d');
    // The runner's image another build (no extra packages): nothing is installed, and it says why.
    const other = await world(current, (child) => child.kill('SIGINT'));
    other.runnerDefault('sha256:0000other0000000000|linux/amd64|2026.9.8|||node');
    const o = await other.run([]);
    expect(other.install.posted).toBe(0);
    expect(o.out).toContain('Skipped I: Test runner\'s hatchabot-runtime:latest (0000other000: OpenClaw 2026.9.8, extra packages "", linux/amd64) is not this machine\'s image (0000current0: OpenClaw 2026.9.8, extra packages "jq", linux/amd64), by id or as the same build by its labels, and installing it would change what the agents there that follow their default are rebuilt onto. Nothing was installed.');
    // HATCHABOT_IMAGE pinned to a version tag: that name is the one compared, copied and installed, not :latest
    // (both machines' :latest the same image; the runner's pinned tag another build): nothing is installed over it.
    const pinned = await world(current, (child) => child.kill('SIGINT'), 'hatchabot-runtime:2026.9.8');
    pinned.runnerDefault('sha256:0000older000000000|linux/amd64|2026.9.8|||node');
    const pr = await pinned.run([]);
    expect(pinned.install.posted).toBe(0);
    expect(pr.out).toContain("Skipped I: Test runner's hatchabot-runtime:2026.9.8 (0000older000: OpenClaw 2026.9.8, extra packages \"\", linux/amd64) is not this machine's image");
    expect(pinned.dockerLog()).toMatch(/^image inspect --format .* hatchabot-runtime:2026\.9\.8$/m);
    expect(pinned.dockerLog()).toMatch(/^-H ssh:\/\/runner\.test image inspect --format .* hatchabot-runtime:2026\.9\.8$/m);
    // --no-image: the copy check still runs (it changes no name); Install does not.
    const plain = await world(current, (child) => child.kill('SIGINT'));
    const p = await plain.run(['--no-image']);
    expect(p.out).not.toContain('gets this machine\'s image');
    expect(plain.install.posted).toBe(0);
    expect(plain.dockerLog()).toMatch(/^save hatchabot-runtime-check:/m);
  }, 90_000);

  it('--old-image: Ctrl-C points the runner\'s default image back before stopping', async () => {
    const w = await world(
      (n) => ({ reachable: true, hasImage: true, imageVersion: n === 0 ? '2026.9.8' : '2026.7.1', currentVersion: '2026.9.8' }),
      (child) => child.kill('SIGINT'),
    );
    const r = await w.run(['--old-image', 'old-image:test']);
    expect(r.code, r.out).toBe(130);
    const lines = w.dockerLog().split('\n').filter((l) => / tag /.test(l));
    expect(lines).toEqual(['-H ssh://runner.test tag old-image:test hatchabot-runtime:latest', '-H ssh://runner.test tag sha256:0000current00000000 hatchabot-runtime:latest']);
    expect(r.out).toMatch(/if this run is killed outright: docker -H ssh:\/\/runner\.test tag sha256:0000current00000000 hatchabot-runtime:latest/);
  }, 30_000);

  it('nothing to test (both phases skipped) is not a pass, the copy check alone neither: it says SKIP and fails', async () => {
    const w = await world(() => ({ reachable: true, hasImage: true, imageVersion: '2026.9.6', currentVersion: '2026.9.8' }));
    const r = await w.run(['--no-image']);
    expect(r.out).toMatch(/SKIP phase A/);
    expect(r.out).toMatch(/SKIP phase B: Test runner is on 2026\.9\.6, this machine on 2026\.9\.8 \(--no-image\)/);
    expect(r.code).toBe(1);
    expect(resultOf(r.code, r.out)).toBe('fail');
  }, 30_000);
});

describe('review of 2026-10-09: when a test is due', () => {
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
  function repo() {
    const dir = mkdtempSync(join(tmpdir(), 'hb-live2-')); dirs.push(dir);
    const tools = mkdtempSync(join(tmpdir(), 'hb-git-tools-')); dirs.push(tools);
    const env = scriptEnv(dir, fixtureToolPath(fixtureBin(tools, dirs), ['git']));
    const git = (...a: string[]) => { const r = spawnSync('git', a, { cwd: dir, env, encoding: 'utf8' }); if (r.status !== 0) throw new Error(r.stderr); return r.stdout.trim(); };
    git('init', '-q', '-b', 'main');
    mkdirSync(join(dir, 'src', 'api'), { recursive: true }); mkdirSync(join(dir, 'docs'));
    const commit = (file: string, body: string, tag?: string) => { writeFileSync(join(dir, file), body); git('add', '.'); git('commit', '-q', '-m', tag ?? 'change'); if (tag) git('tag', tag); };
    return { dir, env, git, commit };
  }
  /** A routes file: two handlers, the first with its path on the line after `app.post(`. */
  const routes = (moveBody: string, otherBody: string) => [
    "import { x } from './x.js';",
    'export function registerRoutes(app) {',
    '  app.post<{ Params: { id: string } }>(',
    "    '/v1/agents/:id/move-host',",
    '    async (req, reply) => {',
    `      ${moveBody}`,
    '    });',
    "  app.get('/v1/agents/:id/other', async (req, reply) => {",
    `    ${otherBody}`,
    '  });',
    '}',
    '',
  ].join('\n');
  const T = [{ name: 'alpha', cmd: ['node', 'a.mjs'], area: ['src/a.ts', { path: 'src/api/routes.ts', near: /move-host/ }] }];
  const pass = (release: string) => ({ date: '2026-10-08', test: 'alpha', result: 'pass', release, minutes: 1, note: '' });

  it('refuses an unreadable earlier tree even when both tags and their ancestry are intact', () => {
    const r = repo();
    mkdirSync(join(r.dir, 'scripts'));
    mkdirSync(join(r.dir, 'src/openclaw'));
    for (const file of ['scripts/live.mjs', 'src/openclaw/releaseLabel.mjs']) {
      writeFileSync(join(r.dir, file), readFileSync(file));
    }
    const ledger = tests.map(t => `| 2026-10-08 | ${t.name} | pass | ${t.name === 'transfer' ? 'v1' : 'v2'} | 1 | |`).join('\n');
    r.commit('docs/live-test-runs.md', ledger, 'v1');
    r.commit('docs/unrelated.md', 'docs only', 'v2');
    const gate = () => spawnSync(process.execPath, ['scripts/live.mjs', 'gate', 'v2'], { cwd: r.dir, env: r.env, encoding: 'utf8' });
    const complete = gate();
    expect(complete.status, complete.error?.message ?? complete.stderr).toBe(0);

    const tree = r.git('rev-parse', 'v1^{tree}');
    rmSync(join(r.dir, '.git/objects', tree.slice(0, 2), tree.slice(2)));
    r.git('merge-base', '--is-ancestor', 'v1', 'v2');
    const incomplete = gate();
    expect(incomplete.status).toBe(2);
    expect(incomplete.stderr).toContain('Cannot check live-test history: git diff');
    expect(incomplete.stdout).not.toContain('No live test');
  });

  it.each(['diff', 'a:file', 'b:file'])('refuses an incomplete scoped comparison at %s', (failure) => {
    const git = (cmd: string, arg: string) => {
      if (cmd === failure || (cmd === 'show' && arg === failure)) return { status: 128, stdout: '', stderr: 'unreadable' };
      if (cmd === 'diff') return { status: 0, stdout: '@@ -1 +1 @@\n-old\n+new\n' };
      return { status: 0, stdout: 'file' };
    };
    expect(() => touches(git, 'a', 'b', 'file', /tracked route/)).toThrow(/unreadable/);
  });

  it('a big shared file counts only where the test uses it: a change inside its route, not elsewhere', () => {
    const r = repo();
    r.commit('src/a.ts', 'a');
    r.commit('src/api/routes.ts', routes('return 1;', 'return 1;'), 'v1');
    r.commit('src/api/routes.ts', routes('return 1;', 'return 2;'), 'v2'); // the other route
    r.commit('src/api/routes.ts', routes('return 3;', 'return 2;'), 'v3'); // inside move-host, no route string on the line
    expect(dueFor('v2', [pass('v1')], T, r.dir)).toEqual([]);
    expect(dueFor('v3', [pass('v2')], T, r.dir)).toEqual([{ test: 'alpha', why: expect.stringMatching(/src\/api\/routes\.ts \(where it uses it\)/) }]);
    // A plain path in the same area still counts whole.
    r.commit('src/a.ts', 'b', 'v4');
    expect(dueFor('v4', [pass('v3')], T, r.dir)[0]?.why).toMatch(/src\/a\.ts/);
  });

  it('a test this machine cannot run is still due, marked manual — not left out', () => {
    const r = repo();
    r.commit('src/a.ts', 'a', 'v1');
    const X = [{ name: 'alpha', cmd: ['node', 'a.mjs'], area: ['src/a.ts'], arch: 'x64' }];
    expect(dueFor('v1', [], X, r.dir, 'arm64')).toEqual([{ test: 'alpha', why: expect.stringMatching(/never passed/), manual: expect.stringMatching(/x64 machine, not this one \(arm64\)/) }]);
    expect(dueFor('v1', [], X, r.dir, 'x64')[0]?.manual).toBeUndefined();
    expect(dueFor('v1', [pass('v1')], X, r.dir, 'arm64')).toEqual([]);
  });

  it('the gate reads the committed record: a row nobody committed does not count', () => {
    const r = repo();
    r.commit('docs/live-test-runs.md', '| Date | Test |\n', 'v1');
    writeFileSync(join(r.dir, 'docs', 'live-test-runs.md'), '| Date | Test |\n| 2026-10-08 | alpha | pass | v1 | 3 | |\n');
    expect(committedRuns(r.dir)).toEqual([]);
    r.git('commit', '-q', '-am', 'record');
    expect(committedRuns(r.dir)).toEqual([expect.objectContaining({ test: 'alpha', result: 'pass', release: 'v1' })]);
  });

  it('every path an area names exists (a typo there would make a test never due)', () => {
    for (const t of LIVE_TESTS as Array<{ name: string; area: Area }>) {
      for (const a of t.area) expect(existsSync(typeof a === 'string' ? a : a.path), `${t.name}: ${JSON.stringify(a)}`).toBe(true);
    }
  });

  it('in the real route files, a change inside each test\'s route is found', () => {
    // The apps', the browser's, the machines', the event trail's, the moves' and the ask's routes moved to their own files with HB-0808.
    for (const [route, test, file] of [['/v1/agents/:id/move-host', 'runner-scenarios', 'src/api/data/transferRoutes.ts'], ['/v1/hosts/:id/install-image', 'runner-scenarios', 'src/api/machine/machineRoutes.ts'], ['/v1/agents/:id/events', 'runner-scenarios', 'src/api/machine/healthRoutes.ts'], ['/v1/agents/:id/clone', 'transfer', 'src/api/data/transferRoutes.ts'], ['/v1/agents/:id/app/rollback', 'apps', 'src/api/data/appRoutes.ts'], ['/v1/agents/:id/browser', 'browser', 'src/api/console/browserRoutes.ts'], ['/v1/agents/:id/ask', 'regress-autonomous', 'src/api/chat/memoryRoutes.ts']] as const) {
      const src = readFileSync(file, 'utf8');
      // A git that serves the real file on both sides and a one-line change three lines below the route's path.
      const fake = (line: number) => (...a: string[]) => (a[0] === 'show'
        ? { status: 0, stdout: src }
        : { status: 0, stdout: `diff --git a/x b/x\n@@ -${line + 3} +${line + 3} @@\n-a\n+b\n` });
      const line = src.split('\n').findIndex((l) => l.includes(`'${route}'`)) + 1;
      expect(line, route).toBeGreaterThan(0);
      const near = (LIVE_TESTS as Array<{ name: string; area: Area }>).find((t) => t.name === test)!.area
        .find((a): a is { path: string; near: RegExp } => typeof a !== 'string' && a.path === file)!.near;
      expect(touches(fake(line), 'a', 'b', file, near), route).toBe(true);
    }
  });

  it.each([
    ['src/api/agents/rebuildServices.ts', 'const queue = createRebuildQueue({ browsersNow });', 'const queue = createRebuildQueue({});'],
    ['src/providers/dockerClient.ts', 'const timeout = 60_000;', 'const timeout = 15_000;'],
  ])('makes browser due for a change confined to %s', (file, before, after) => {
    const r = repo();
    mkdirSync(dirname(join(r.dir, file)), { recursive: true });
    r.commit(file, before, 'v1');
    r.commit(file, after, 'v2');
    const browser = LIVE_TESTS.filter((t: { name: string }) => t.name === 'browser');
    expect(dueFor('v2', [{ ...pass('v1'), test: 'browser' }], browser, r.dir))
      .toEqual([{ test: 'browser', why: expect.stringContaining(file) }]);
    expect(browser[0]!.area).toContain('src/providers/dockerClient.ts');
  });

  it.each([['transfer', 'src/providers/portableArchive.cjs'], ['transfer', 'src/providers/portableConfig.ts'],
    ['console', 'scripts/signin-link.mjs']])('makes %s due when only %s changes', (name, file) => {
    const r = repo();
    mkdirSync(dirname(join(r.dir, file)), { recursive: true });
    r.commit(file, 'old', 'v1'); r.commit(file, 'changed', 'v2');
    expect(dueFor('v2', [{ ...pass('v1'), test: name }], tests.filter(t => t.name === name), r.dir))
      .toEqual([{ test: name, why: expect.stringContaining(file) }]);
  });

  it.each(['src/index.ts', 'src/api/signIn/accountsRoutes.ts', 'deploy/hatchabot.service', 'deploy/hatchabot-backup.service',
    'deploy/hatchabot-backup.timer', 'bin/hatchabot.mjs', 'scripts/env-sync.ts',
    'src/store/accountStore.ts', 'src/openclaw/releaseLabel.mjs', 'src/store/machineOwner.ts',
    'src/orchestrator/backups/backups.ts', 'src/orchestrator/lifecycle/classChanges.ts', 'src/orchestrator/google/connectionVault.ts'])('a change to %s alone makes every clean install due', file => {
    const r = repo();
    mkdirSync(dirname(join(r.dir, file)), { recursive: true });
    r.commit(file, 'previous release', 'v1');
    r.commit(file, 'changed', 'v2');
    const clean = tests.filter(t => t.name.startsWith('clean-install'));
    const passes = clean.map(t => ({ ...pass('v1'), test: t.name }));
    expect(dueFor('v2', passes, clean, r.dir)).toEqual(clean.map(t => ({ test: t.name, why: expect.stringContaining(file) })));
  });

  it.each([
    ['clean-install', 'src/cli.ts', 'console.log(`default on this machine:', 'console.log(`default image:', 'const facts = await gatherFacts(target?', "const facts = await gatherFacts((target ?? 'http://localhost')?"],
    ['clean-install', 'src/api/routes.ts', 'registerReleaseNotesRoutes(app, page);', '', 'registerAccountsRoutes(app, ctx);', ''],
    ['skills', 'src/api/usage/usageRoutes.ts', 'const days = p ? p.hours / 24', 'const days = p ? p.hours / 12', 'agent.slug, { strict: true }', 'agent.slug, { strict: false }'],
    ['transfer', 'src/api/ops/problemReportRoutes.ts', 'return reports.knownFor(symptom)', "return reports.knownFor('')", 'reports.reportFacts(callerOf(req), req.query.agent)', 'reports.reportFacts(callerOf(req), undefined)'],
  ])('%s becomes due for the exercised lines of %s and stays current for unrelated lines', (name, file, unrelated, otherValue, relevant, newValue) => {
    const r = repo();
    const original = readFileSync(file, 'utf8');
    const edit = (src: string, text: string, replacement: string) => {
      expect(src.split('\n').filter(line => line.includes(text))).toHaveLength(1);
      return src.replace(text, replacement);
    };
    mkdirSync(dirname(join(r.dir, file)), { recursive: true });
    r.commit(file, original, 'v1');
    const other = edit(original, unrelated, otherValue);
    r.commit(file, other, 'v2');
    r.commit(file, edit(other, relevant, newValue), 'v3');
    const scenarios = tests.filter(t => name === 'clean-install' ? t.name.startsWith(name) : t.name === name);
    const rows = scenarios.map(t => ({ ...pass('v1'), test: t.name }));
    expect(dueFor('v2', rows, scenarios, r.dir)).toEqual([]);
    expect(dueFor('v3', rows, scenarios, r.dir)).toEqual(scenarios.map(t => ({ test: t.name, why: expect.stringContaining(file) })));
  });

  it.each([
    ['regress-autonomous', 'src/orchestrator/consult/answers.ts'],
    ['regress-autonomous', 'src/domain/newTask.ts'],
    ['runner-scenarios', 'src/channels/notify.ts'],
    ['browser', 'src/orchestrator/lifecycle/sourceHolds.ts'],
    ['skills', 'src/orchestrator/skills/imageGenerationStatus.ts'],
    ['smoke-adopt', 'src/orchestrator/diagnostics/inspect.ts'],
    ['smoke-adopt', 'src/orchestrator/lifecycle/archive.ts'],
    ['smoke-adopt', 'src/api/agents/modelRoutes.ts'],
  ])('runs %s again when its dependency %s changes alone', (name, file) => {
    const r = repo();
    mkdirSync(dirname(join(r.dir, file)), { recursive: true });
    r.commit(file, 'before', 'v1');
    r.commit(file, 'after', 'v2');
    const scenarios = tests.filter(t => t.name === name);
    expect(dueFor('v2', [{ ...pass('v1'), test: name }], scenarios, r.dir))
      .toEqual([{ test: name, why: expect.stringContaining(file) }]);
  });

  it('a change to the browser switch of PATCH /v1/agents/:id, in the agent edits service, makes the browser test due (HB-0825)', () => {
    const file = 'src/orchestrator/lifecycle/agentEdits.ts';
    const src = readFileSync(file, 'utf8');
    // The switch's own line edited: what a change to it shows in the diff.
    const lines = src.split('\n');
    const line = lines.findIndex((l) => l.includes('store.setAgentBrowser(agent.id, data.browser)')) + 1;
    expect(line).toBeGreaterThan(0);
    const fake = (...a: string[]) => (a[0] === 'show'
      ? { status: 0, stdout: src }
      : { status: 0, stdout: `diff --git a/x b/x\n@@ -${line} +${line} @@\n-${lines[line - 1]}\n+${lines[line - 1]} // edited\n` });
    const browser = (LIVE_TESTS as Array<{ name: string; area: Area }>).find((t) => t.name === 'browser')!.area
      .find((a): a is { path: string; near: RegExp } => typeof a !== 'string' && a.path === file);
    expect(browser).toBeDefined();
    expect(touches(fake, 'a', 'b', file, browser!.near)).toBe(true);
  });
});

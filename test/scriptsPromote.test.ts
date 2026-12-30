import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathEntry, pathFree, scriptEnv } from './helpers/scriptEnv.js';

// Every test here runs real shell scripts (git, bash, a fake gh) in a sandbox. On the
// self-hosted runner CI shares the machine with other work, and vitest's 5 s was not
// enough under load (land, promote, release, first-run-link; 2026-10-23).
vi.setConfig({ testTimeout: 30_000 });

/**
 * scripts/promote.sh in a sandbox: a throwaway repo with a local bare
 * "origin" (the dev repo) and "public" (the public repo, which has the
 * published tags), a temp HOME, hooks off, PATH confined to the system dirs.
 * It used to stamp every promote commit with a fixed Co-Authored-By and an
 * old session URL (review, 2026-09-29); trailers now come only from the
 * caller.
 */
const dirs: string[] = [];
/** A made-up project's publish.toml, as the publish kit writes it. */
const PUBLISH_TOML = (exclude = '"publish.toml"') => `name = "example"\npublic = "example-owner/example"\nprivate = "example-owner/example-dev"\nmode = "squash"\nexclude = [${exclude}]\n`;
/** A stand-in for `house land`, which CI's runners do not have: it lands at once, on a remote with no rules. */
const HOUSE = `#!/usr/bin/env bash
[ "$*" = land ] || { echo "house: only land is expected here, not $*" >&2; exit 2; }
git push -q origin main || { echo "house land: Could not push the branch." >&2; exit 1; }
`;
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function world() {
  const root = mkdtempSync(join(tmpdir(), 'hb-promote-')); dirs.push(root);
  const home = join(root, 'home'); mkdirSync(home);
  // A fake gh ahead of the real one (/usr/bin/gh): CI's answer comes from
  // HB_CI — "success" (default), "failure", "running:success", "running:failure" (listed as
  // in progress the first time, then finished so), "running" (never finishes), "none",
  // "pr-only" (a passing pull-request run on the commit, and no run for the push to main).
  // `gh run watch` answers as it does for a fine-grained token: HTTP 403 (audit #036).
  // HB_DEV_NONE: the dev repo has no run (a release from before it), the public repo answers.
  // HB_PUBLIC_CI: the public repo's answer when it differs from the dev repo's ("unreadable": gh fails).
  // The tag's GitHub release from HB_RELEASE — "ok" (default; published, with the
  // manifest), "none" (gh fails: no release), "draft", "nomanifest".
  const bin = join(root, 'bin'); mkdirSync(bin);
  symlinkSync(process.execPath, join(bin, 'node'));
  writeFileSync(join(bin, 'gh'), `#!/usr/bin/env bash
ci="\${HB_CI:-success}"
echo "gh $*" >> ${JSON.stringify(join(root, 'gh.log'))}
case "$1 $2" in
  "release view")
    case "\${HB_RELEASE:-ok}" in ok) echo "false true" ;; draft) echo "true true" ;; nomanifest) echo "false false" ;; *) echo "release not found" >&2; exit 1 ;; esac ;;
  "run list")
    case "$*" in *"--repo cksci/hatchabot-dev "*) [ -z "\${HB_DEV_NONE:-}" ] || exit 0 ;; esac
    case "$*" in *"--repo hatchabot/hatchabot "*) [ -z "\${HB_PUBLIC_CI:-}" ] || ci="$HB_PUBLIC_CI"; [ "$ci" != unreadable ] || { echo "HTTP 502" >&2; exit 1; } ;; esac
    case "$ci" in none) ;; pr-only) case "$*" in *"--event push"*) ;; *) echo "4243 completed success" ;; esac ;;
      running) echo "4242 in_progress " ;;
      running:*) if [ -f ${JSON.stringify(join(root, 'listed'))} ]; then echo "4242 completed \${ci#running:}"; else touch ${JSON.stringify(join(root, 'listed'))}; echo "4242 in_progress "; fi ;;
      *) echo "4242 completed $ci" ;; esac ;;
  "run watch") echo "HTTP 403: Resource not accessible by personal access token" >&2; exit 1 ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  writeFileSync(join(bin, 'house'), HOUSE, { mode: 0o755 });
  // The world's clock (HB-1631): git's dates and the fast lane's tag names
  // (`date -u +%Y%m%dT%H%M%SZ`) come from it, and only tick() moves it, a
  // second at a time. Both go by the second: two tags made in one second of
  // the machine's clock had one name, and a tag made in the second of a
  // published one counted as published. The tests waited 1.1 s of real time
  // between them, which a loaded machine stretched and nothing needed.
  // `date +%s` (the wait for CI) stays the machine's.
  let now = Date.UTC(2026, 10, 2, 9) / 1000;
  const clock = join(root, 'clock');
  writeFileSync(clock, String(now));
  const tick = () => { now++; writeFileSync(clock, String(now)); };
  const dates = () => ({ GIT_AUTHOR_DATE: `@${now} +0000`, GIT_COMMITTER_DATE: `@${now} +0000` });
  const realDate = ['/usr/bin/date', '/bin/date'].find((p) => existsSync(p))!;
  writeFileSync(join(bin, 'date'), `#!/usr/bin/env bash
case "$*" in *%Y*) exec ${realDate} -d "@$(cat ${JSON.stringify(clock)})" "$@" ;; esac
exec ${realDate} "$@"
`, { mode: 0o755 });
  const env = {
    HOME: home, PATH: `${pathEntry(bin)}:/usr/bin:/bin`,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: '/dev/null',
    GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  const git = (cwd: string, ...args: string[]) => {
    const r = spawnSync('git', args, { cwd, env: { ...env, ...dates() }, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout;
  };
  const origin = join(root, 'origin.git');
  const pub = join(root, 'public.git');
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  git(root, 'init', '-q', '--bare', '-b', 'main', pub);
  const work = join(root, 'work'); mkdirSync(join(work, 'scripts'), { recursive: true });
  git(work, 'init', '-q', '-b', 'main');
  writeFileSync(join(work, 'scripts', 'promote.sh'), readFileSync('scripts/promote.sh'), { mode: 0o755 });
  // Most cases exercise other gates. The live-gate cases replace this fixture.
  writeFileSync(join(work, 'scripts', 'live.mjs'), "if (process.argv[2] !== 'gate') process.exit(1);\n");
  // Its check of publish.toml against the last release tag's (HB-1492).
  writeFileSync(join(work, 'scripts', 'publisher-copy.sh'), readFileSync('scripts/publisher-copy.sh'));
  writeFileSync(join(work, 'channels.json'), '{\n  "stable": "v1.0.0",\n  "beta": "v1.0.0"\n}\n');
  writeFileSync(join(work, 'publish.toml'), PUBLISH_TOML());
  git(work, 'add', '.');
  git(work, 'commit', '-q', '-m', 'init');
  git(work, 'tag', 'v1.1.0');
  git(work, 'remote', 'add', 'origin', origin);
  git(work, 'push', '-q', '--tags', 'origin', 'main');
  git(work, 'remote', 'add', '--no-tags', 'public', pub);
  /** The publisher published it: the public repo has the tag. */
  const publish = (tag: string) => git(work, 'push', '-q', pub, `refs/tags/${tag}`);
  git(work, 'push', '-q', pub, 'main');
  publish('v1.1.0');
  const promote = (extra: Record<string, string> = {}, ...args: string[]) =>
    spawnSync('bash', [join(work, 'scripts', 'promote.sh'), ...args], { cwd: work, env: { ...env, ...dates(), HATCHABOT_DISPATCH_POLL: '0', ...extra }, encoding: 'utf8' });
  const channels = () => readFileSync(join(work, 'channels.json'), 'utf8');
  /** The fast-lane tags on origin: "name commit subject". */
  const fastLane = () => git(origin, 'for-each-ref', '--format=%(refname:short) %(*objectname) %(contents:subject)', 'refs/tags/channels-*').trim();
  /** The publisher's fast lane for a tag (the newest by default): its channels.json on the
   *  public main as an "Update channels" commit dated with the tag's date, as publish.py makes it. */
  const publishFastLane = (name?: string) => {
    const tag = name ?? fastLane().split('\n').pop()!.split(' ')[0]!;
    const date = git(origin, 'for-each-ref', '--format=%(taggerdate:unix)', `refs/tags/${tag}`).trim();
    const pw = join(root, 'pubfl');
    if (!existsSync(pw)) git(root, 'clone', '-q', pub, pw);
    git(pw, 'fetch', '-q', 'origin'); git(pw, 'reset', '-q', '--hard', 'origin/main');
    writeFileSync(join(pw, 'channels.json'), git(origin, 'show', `${tag}:channels.json`));
    const r = spawnSync('git', ['commit', '-qam', 'Update channels'], { cwd: pw, encoding: 'utf8',
      env: { ...env, GIT_AUTHOR_DATE: `@${date} +0000`, GIT_COMMITTER_DATE: `@${date} +0000` } });
    if (r.status !== 0) throw new Error(r.stderr);
    git(pw, 'push', '-q', 'origin', 'HEAD:main');
  };
  return { root, bin, origin, pub, work, git, promote, channels, publish, fastLane, publishFastLane, tick, dates };
}

describe('scripts/promote.sh', () => {
  it('commits with no trailer of its own', () => {
    const w = world();
    const r = w.promote({}, 'v1.1.0');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    const msg = w.git(w.work, 'log', '-1', '--format=%B');
    expect(msg.trim()).toBe('Promote v1.1.0 to stable');
    expect(msg).not.toMatch(/Claude-Session|Co-Authored-By/);
  });

  it('adds the trailers the caller passes', () => {
    const w = world();
    const r = w.promote({ HATCHABOT_PROMOTE_TRAILERS: 'Co-Authored-By: Someone <someone@example.com>' }, 'v1.1.0', 'beta');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(w.git(w.work, 'log', '-1', '--format=%B').trim()).toBe('Promote v1.1.0 to beta\n\nCo-Authored-By: Someone <someone@example.com>');
  });
});

describe('scripts/promote.sh asks CI first (it was red for eight days unseen, 2026-10-06)', () => {
  it('passed: promotes', () => {
    const w = world();
    const r = w.promote({}, 'v1.1.0');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('✓ CI passed on v1.1.0');
    expect(w.channels()).toContain('"stable": "v1.1.0"');
  });

  it('failed: refuses, names the run, changes nothing', () => {
    const w = world();
    const r = w.promote({ HB_CI: 'failure' }, 'v1.1.0');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('CI failed on v1.1.0 (failure): https://github.com/cksci/hatchabot-dev/actions/runs/4242');
    expect(w.channels()).toContain('"stable": "v1.0.0"');
  });

  it('still running: waits, then follows the result', () => {
    const ok = world();
    const a = ok.promote({ HB_CI: 'running:success' }, 'v1.1.0');
    expect(a.status, a.stdout + a.stderr).toBe(0);
    expect(a.stdout).toContain('still running — waiting');
    const bad = world();
    const b = bad.promote({ HB_CI: 'running:failure' }, 'v1.1.0');
    expect(b.status).toBe(1);
    expect(b.stderr).toContain('CI failed on v1.1.0 (failure)');
    expect(bad.channels()).toContain('"stable": "v1.0.0"');
  });

  it('a run still going is polled through the run listing, not `gh run watch` (a fine-grained token cannot read its annotations; audit #036)', () => {
    const w = world();
    const r = w.promote({ HB_CI: 'running:success' }, 'v1.1.0');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    const log = readFileSync(join(w.root, 'gh.log'), 'utf8');
    expect(log).not.toContain('run watch');
    expect(log.match(/gh run list --repo cksci\/hatchabot-dev/g)).toHaveLength(2);
    expect(w.channels()).toContain('"stable": "v1.1.0"');
    // One that never finishes: refused at the wait's end, said as still running, nothing changed.
    const slow = world();
    const s = slow.promote({ HB_CI: 'running', HATCHABOT_CI_WAIT_SECS: '0' }, 'v1.1.0');
    expect(s.status).toBe(1);
    expect(s.stderr).toContain('CI for v1.1.0 is still running after 0 min');
    expect(s.stderr).not.toContain('CI failed');
    expect(slow.channels()).toContain('"stable": "v1.0.0"');
  });

  it('no run for the commit: refuses, and says how to go on without the check', () => {
    const w = world();
    const r = w.promote({ HB_CI: 'none' }, 'v1.1.0');
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/No CI run for v1\.1\.0 .*HATCHABOT_PROMOTE_IGNORE_CI=1/);
    // The override alone is refused: a check skipped says why (HB-1630).
    const asked = readFileSync(join(w.root, 'gh.log'), 'utf8');
    const silent = w.promote({ HB_CI: 'none', HATCHABOT_PROMOTE_IGNORE_CI: '1' }, 'v1.1.0');
    expect(silent.status).toBe(1);
    expect(silent.stderr).toContain("Nothing changed: promoting v1.1.0 to stable this way does not check CI (HATCHABOT_PROMOTE_IGNORE_CI=1). Say why in HATCHABOT_PROMOTE_REASON='<one line>'");
    expect(w.channels()).toContain('"stable": "v1.0.0"');
    expect(readFileSync(join(w.root, 'gh.log'), 'utf8').slice(asked.length)).not.toContain('run list');   // refused before asking CI
    const forced = w.promote({ HB_CI: 'none', HATCHABOT_PROMOTE_IGNORE_CI: '1', HATCHABOT_PROMOTE_REASON: 'GitHub\nis down' }, 'v1.1.0');
    expect(forced.status, forced.stdout + forced.stderr).toBe(0);
    expect(forced.stdout).toContain('⚠ Not checked: CI (HATCHABOT_PROMOTE_IGNORE_CI=1). Why: GitHub is down');
    expect(forced.stdout).toContain('CI not checked');
    // Kept in the promote commit, one line, where git log -- channels.json finds it.
    expect(w.git(w.work, 'log', '-1', '--format=%B', '--', 'channels.json').trim())
      .toBe('Promote v1.1.0 to stable\n\nNot checked: CI (HATCHABOT_PROMOTE_IGNORE_CI=1).\nWhy: GitHub is down');
  });

  it('the public repo\'s CI on the release is read and said, on its own commit; it stops nothing (HB-0379)', () => {
    const w = world();
    const bad = w.promote({ HB_PUBLIC_CI: 'failure' }, 'v1.1.0');
    expect(bad.status, bad.stdout + bad.stderr).toBe(0);
    expect(bad.stdout).toContain('✓ CI passed on v1.1.0');
    expect(bad.stdout).toContain('⚠ CI FAILED on hatchabot/hatchabot for v1.1.0 (failure): https://github.com/hatchabot/hatchabot/actions/runs/4242');
    expect(w.channels()).toContain('"stable": "v1.1.0"');
    const sha = w.git(w.pub, 'rev-parse', 'v1.1.0^{commit}').trim();
    expect(readFileSync(join(w.root, 'gh.log'), 'utf8')).toContain(`run list --repo hatchabot/hatchabot --workflow ci.yml --commit ${sha} `);
    for (const [answer, says] of [['success', '✓ CI passed on hatchabot/hatchabot too'], ['none', '⚠ No CI run on hatchabot/hatchabot'], ['running', '⚠ CI is still running on hatchabot/hatchabot'], ['unreadable', '⚠ Could not read CI on hatchabot/hatchabot']] as const) {
      const v = world();
      const r = v.promote({ HB_PUBLIC_CI: answer }, 'v1.1.0');
      expect(r.status, answer + r.stdout + r.stderr).toBe(0);
      expect(r.stdout, answer).toContain(says);
    }
  });

  it('a public repo it cannot read after CI passed: says so and goes on, never ends silently (HB-0379)', () => {
    const w = world();
    // A blip on just this read: the note's own, which asks for the peeled tag.
    const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
    writeFileSync(join(w.root, 'bin', 'git'), `#!/usr/bin/env bash\ncase "$*" in "ls-remote --tags public "*"^{}") exit 128 ;; esac\nexec ${JSON.stringify(realGit)} "$@"\n`, { mode: 0o755 });
    const r = w.promote({}, 'v1.1.0');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('✓ CI passed on v1.1.0');
    expect(r.stdout).toContain("⚠ Could not read the public repo's v1.1.0");
    expect(w.channels()).toContain('"stable": "v1.1.0"');
  });

  it('a release from before the dev repo: its CI run is the public repo\'s', () => {
    const w = world();
    const r = w.promote({ HB_DEV_NONE: '1' }, 'v1.1.0');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(readFileSync(join(w.root, 'gh.log'), 'utf8')).toContain('run list --repo hatchabot/hatchabot --workflow ci.yml');
  });

  it('a rollback is not held to CI', () => {
    const w = world();
    w.git(w.work, 'tag', 'v0.9.0'); w.publish('v0.9.0');
    // Built from scratch, as every script test's environment is (review, 2026-10-09).
    const r = spawnSync('bash', [join(w.work, 'scripts', 'promote.sh'), 'v0.9.0'], {
      cwd: w.work, encoding: 'utf8', input: 'y\n',
      env: scriptEnv(join(w.work, '..', 'home'), `${pathEntry(join(w.work, '..', 'bin'))}:/usr/bin:/bin`, { ...w.dates(), HB_CI: 'failure', HATCHABOT_PROMOTE_REASON: 'v1.0.0 loses replies' }),
    });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(w.channels()).toContain('"stable": "v0.9.0"');
    expect(r.stdout).toContain('⚠ Not checked: CI and the live tests (a move back from v1.0.0). Why: v1.0.0 loses replies');
    expect(w.git(w.work, 'log', '-1', '--format=%B').trim())
      .toBe('Promote v0.9.0 to stable\n\nNot checked: CI and the live tests (a move back from v1.0.0).\nWhy: v1.0.0 loses replies');
  });

  it('a rollback with no reason is refused before it asks for the yes, and changes nothing (HB-1630)', () => {
    const w = world();
    w.git(w.work, 'tag', 'v0.9.0'); w.publish('v0.9.0');
    for (const reason of [undefined, '  \n ']) {
      const r = spawnSync('bash', [join(w.work, 'scripts', 'promote.sh'), 'v0.9.0'], {
        cwd: w.work, encoding: 'utf8', input: 'y\n',
        env: scriptEnv(join(w.work, '..', 'home'), `${pathEntry(join(w.work, '..', 'bin'))}:/usr/bin:/bin`, { ...w.dates(), HATCHABOT_PROMOTE_BACK: '1', ...(reason === undefined ? {} : { HATCHABOT_PROMOTE_REASON: reason }) }),
      });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('Nothing changed: promoting v0.9.0 to stable this way does not check CI and the live tests (a move back from v1.0.0). Say why in HATCHABOT_PROMOTE_REASON');
      expect(r.stdout).not.toContain('Moving stable back');
      expect(w.channels()).toContain('"stable": "v1.0.0"');
    }
  });
});

describe('scripts/promote.sh moving a channel back with no terminal (HB-0071)', () => {
  const back = (w: ReturnType<typeof world>, input: string, extra: Record<string, string> = {}) => spawnSync('bash', [join(w.work, 'scripts', 'promote.sh'), 'v0.9.0'], {
    cwd: w.work, encoding: 'utf8', input, timeout: 20_000,
    env: scriptEnv(join(w.work, '..', 'home'), `${pathEntry(join(w.work, '..', 'bin'))}:/usr/bin:/bin`, { ...w.dates(), HATCHABOT_PROMOTE_REASON: 'v1.0.0 loses replies', ...extra }),
  });

  it('nothing on stdin: refuses, saying why and how to say yes, and changes nothing', () => {
    const w = world();
    w.git(w.work, 'tag', 'v0.9.0'); w.publish('v0.9.0');
    const r = back(w, '');
    expect(r.error, 'it waited').toBeUndefined();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('move it BACK to v0.9.0?');
    expect(r.stderr).toContain('Nothing changed: moving stable back to v0.9.0 needs a yes (in a terminal, or HATCHABOT_PROMOTE_BACK=1)');
    expect(w.channels()).not.toContain('"stable": "v0.9.0"');
  });

  it('HATCHABOT_PROMOTE_BACK=1 is the yes', () => {
    const w = world();
    w.git(w.work, 'tag', 'v0.9.0'); w.publish('v0.9.0');
    const r = back(w, '', { HATCHABOT_PROMOTE_BACK: '1' });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('Moving stable back from v1.0.0 to v0.9.0 (HATCHABOT_PROMOTE_BACK=1).');
    expect(w.channels()).toContain('"stable": "v0.9.0"');
  });
});

describe('scripts/promote.sh asks for the live tests (docs/live-tests.md)', () => {
  /** The sandbox with the live register and a record; node on PATH. */
  const withLive = (record: string) => {
    const w = world();
    mkdirSync(join(w.work, 'docs'), { recursive: true });
    writeFileSync(join(w.work, 'scripts', 'live.mjs'), readFileSync('scripts/live.mjs'));
    mkdirSync(join(w.work, 'src', 'openclaw'), { recursive: true });
    writeFileSync(join(w.work, 'src', 'openclaw', 'releaseLabel.mjs'), readFileSync('src/openclaw/releaseLabel.mjs'));
    writeFileSync(join(w.work, 'docs', 'live-test-runs.md'), record);
    w.git(w.work, 'add', '.'); w.git(w.work, 'commit', '-q', '-m', 'live');
    w.git(w.work, 'push', '-q', 'origin', 'main');
    const PATH = `${pathEntry(join(w.work, '..', 'bin'))}:${dirname(process.execPath)}:/usr/bin:/bin`;
    return { ...w, run: (extra: Record<string, string> = {}, tag = 'v1.1.0') => w.promote({ PATH, ...extra }, tag) };
  };
  const passedAll = async () => {
    // @ts-expect-error — a plain .mjs script
    const { LIVE_TESTS } = await import('../scripts/live.mjs');
    return (LIVE_TESTS as Array<{ name: string }>).map((t) => `| 2026-10-08 | ${t.name} | pass | v1.1.0 | 5 | |`).join('\n') + '\n';
  };

  it.each(['missing', 'truncated'])('refuses a forward promotion with a %s live checker', (damage) => {
    const w = world();
    const checker = join(w.work, 'scripts/live.mjs');
    if (damage === 'missing') rmSync(checker);
    else { writeFileSync(checker, ''); w.git(w.work, 'add', checker); }
    const before = w.git(w.origin, 'rev-parse', 'main');
    const r = w.promote({}, 'v1.1.0');
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stderr).toContain(damage === 'missing' ? 'Missing scripts/live.mjs' : 'scripts/live.mjs differs from HEAD');
    expect(w.channels()).toContain('"stable": "v1.0.0"');
    expect(w.git(w.origin, 'rev-parse', 'main')).toBe(before);
    expect(w.fastLane()).toBe('');
  });

  it('due: refuses, says what to run, changes nothing', () => {
    const w = withLive('');
    const r = w.run();
    expect(r.status).toBe(1);
    expect(r.stdout, r.stderr).toMatch(/live test\(s\) due for v1\.1\.0/);
    expect(r.stderr).toMatch(/Live tests are due for v1\.1\.0 .*HATCHABOT_PROMOTE_IGNORE_LIVE=1/);
    expect(w.channels()).toContain('"stable": "v1.0.0"');
  });

  it('all passed on the release: promotes', async () => {
    const w = withLive(await passedAll());
    const r = w.run();
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('✓ No live test is due for v1.1.0');
    expect(w.channels()).toContain('"stable": "v1.1.0"');
  });

  // `hbt upgrade` onto a release moves an install's agents to the OpenClaw it ships. The main machine's
  // deploy does not: its live tests all passed, on the one before, and the release was promoted (HB-2121).
  it('a release that ships a new OpenClaw: refused while its live tests ran on the old one, promoted once they ran on it or a newer, which is said', async () => {
    // @ts-expect-error — a plain .mjs script
    const tests = (await import('../scripts/live.mjs')).LIVE_TESTS as Array<{ name: string; agentOnInstall: boolean; onHold?: string }>;
    const rows = (openclaw: string) => tests.map((t) => `| 2026-10-08 | ${t.name} | pass | v1.2.0 | 5 | ${t.name.startsWith('clean-install') ? '' : `OpenClaw ${openclaw}`} |\n`).join('');
    const w = withLive(rows('2026.9.8'));
    mkdirSync(join(w.work, 'docker'));
    writeFileSync(join(w.work, 'docker', 'Dockerfile.runtime'), 'FROM made-up\nARG OPENCLAW_VERSION=2026.10.1\n');
    w.git(w.work, 'add', '.'); w.git(w.work, 'commit', '-q', '-m', 'Release v1.2.0'); w.git(w.work, 'tag', 'v1.2.0');
    w.git(w.work, 'push', '-q', 'origin', 'main', 'v1.2.0'); w.publish('v1.2.0');
    const refused = w.run({}, 'v1.2.0');
    expect(refused.status, refused.stdout + refused.stderr).toBe(1);
    expect(w.channels()).toContain('"stable": "v1.0.0"');
    const due = [...refused.stdout.matchAll(/^ {2}(\S+) +(?:.*; )?its pass on v1\.2\.0 ran on OpenClaw 2026\.9\.8, and v1\.2\.0 ships 2026\.10\.1$/gm)].map((m) => m[1]);
    expect(due.sort(), refused.stdout).toEqual(tests.filter((t) => t.agentOnInstall && !t.onHold).map((t) => t.name).sort());
    writeFileSync(join(w.work, 'docs', 'live-test-runs.md'), rows('2026.9.8') + rows('2026.10.2'));
    w.git(w.work, 'commit', '-qam', 'Live test runs'); w.git(w.work, 'push', '-q', 'origin', 'main');
    const promoted = w.run({}, 'v1.2.0');
    expect(promoted.status, promoted.stdout + promoted.stderr).toBe(0);
    expect(w.channels()).toContain('"stable": "v1.2.0"');
    expect(promoted.stdout).toMatch(/^Passed on OpenClaw 2026\.10\.2 \(capabilities, .*regress-autonomous, smoke-adopt\), newer than this release's 2026\.10\.1: counted\.$/m);
  });

  it('records the live override even when the checker is missing', () => {
    const w = withLive('');
    rmSync(join(w.work, 'scripts/live.mjs'));
    expect(w.run({ HATCHABOT_PROMOTE_IGNORE_LIVE: '1' }).status).toBe(1);   // with no reason: refused (HB-1630)
    expect(w.channels()).toContain('"stable": "v1.0.0"');
    const r = w.run({ HATCHABOT_PROMOTE_IGNORE_LIVE: '1', HATCHABOT_PROMOTE_REASON: 'the runner is away' });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('Live tests not checked');
    expect(r.stdout).toContain('⚠ Not checked: the live tests (HATCHABOT_PROMOTE_IGNORE_LIVE=1). Why: the runner is away');
    expect(w.git(w.work, 'log', '-1', '--format=%B').trim())
      .toBe('Promote v1.1.0 to stable\n\nNot checked: the live tests (HATCHABOT_PROMOTE_IGNORE_LIVE=1).\nWhy: the runner is away');
  });
});

describe('scripts/promote.sh publishes only the promote (review, 2026-10-09)', () => {
  const originMain = (w: ReturnType<typeof world>) => w.git(w.work, 'rev-parse', 'origin/main').trim();

  it('refuses while local main has a commit origin does not (it rode along with the push)', () => {
    const w = world();
    writeFileSync(join(w.work, 'wip.txt'), 'half done');
    w.git(w.work, 'add', 'wip.txt'); w.git(w.work, 'commit', '-q', '-m', 'wip');
    const before = originMain(w);
    const r = w.promote({}, 'v1.1.0');
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/1 commits ahead, 0 behind/);
    expect(w.git(w.origin, 'rev-parse', 'main').trim()).toBe(before);
  });

  it('refuses a tag that is not on main', () => {
    const w = world();
    w.git(w.work, 'checkout', '-q', '-b', 'side');
    writeFileSync(join(w.work, 'side.txt'), 'x'); w.git(w.work, 'add', 'side.txt'); w.git(w.work, 'commit', '-q', '-m', 'side');
    w.git(w.work, 'tag', 'v1.2.0'); w.git(w.work, 'checkout', '-q', 'main'); w.publish('v1.2.0');
    const r = w.promote({}, 'v1.2.0');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('v1.2.0 is not on main');
    expect(w.channels()).toContain('"stable": "v1.0.0"');
  });

  it('a refused push takes its commit back off, so a re-run does not say "already points at"', () => {
    const w = world();
    const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
    writeFileSync(join(w.bin, 'git'), `#!/usr/bin/env bash\n[ "$1" = push ] && { echo "! [rejected] main -> main (fetch first)" >&2; exit 1; }\nexec ${JSON.stringify(realGit)} "$@"\n`, { mode: 0o755 });
    const r = w.promote({}, 'v1.1.0');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('The promote did not land');
    expect(w.git(w.work, 'rev-parse', 'HEAD').trim()).toBe(originMain(w));
    expect(w.channels()).toContain('"stable": "v1.0.0"');
    expect(w.git(w.work, 'status', '--porcelain').trim()).toBe('');
    rmSync(join(w.bin, 'git'));
    const again = w.promote({}, 'v1.1.0');
    expect(again.status, again.stdout + again.stderr).toBe(0);
    expect(again.stdout).not.toContain('already points at');
  });

  /**
   * The caller's own work (audit issue #43, 2026-10-09): a tracked file with
   * an unstaged edit, a new file staged, and an untracked one. The promote
   * commit used to take the whole index, so the staged file went to main.
   */
  const withWork = () => {
    const w = world();
    writeFileSync(join(w.work, 'notes.md'), 'first\n');
    w.git(w.work, 'add', 'notes.md'); w.git(w.work, 'commit', '-q', '-m', 'notes'); w.git(w.work, 'push', '-q', 'origin', 'main');
    writeFileSync(join(w.work, 'notes.md'), 'first\nedited, not staged\n');
    writeFileSync(join(w.work, 'staged.txt'), 'staged, not for the promote\n');
    w.git(w.work, 'add', 'staged.txt');
    writeFileSync(join(w.work, 'loose.txt'), 'untracked\n');
    const state = () => ({
      status: w.git(w.work, 'status', '--porcelain'),
      staged: w.git(w.work, 'diff', '--cached'),
      unstaged: w.git(w.work, 'diff'),
    });
    return { ...w, state, before: state() };
  };

  it('commits only channels.json, and leaves staged and unstaged work as it was', () => {
    const w = withWork();
    const r = w.promote({}, 'v1.1.0');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(w.git(w.origin, 'diff', '--name-only', 'main^', 'main').trim()).toBe('channels.json');
    expect(w.git(w.origin, 'show', 'main:channels.json')).toContain('"stable": "v1.1.0"');
    expect(w.channels()).toContain('"stable": "v1.1.0"');
    expect(w.state()).toEqual(w.before);
  });

  it('a refused push leaves HEAD, the index and the working tree exactly as they were', () => {
    const w = withWork();
    const head = w.git(w.work, 'rev-parse', 'HEAD').trim();
    const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
    writeFileSync(join(w.bin, 'git'), `#!/usr/bin/env bash\n[ "$1" = push ] && { echo "! [rejected] main -> main (fetch first)" >&2; exit 1; }\nexec ${JSON.stringify(realGit)} "$@"\n`, { mode: 0o755 });
    const r = w.promote({}, 'v1.1.0');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('The promote did not land');
    expect(w.git(w.work, 'rev-parse', 'HEAD').trim()).toBe(head);
    expect(w.channels()).toContain('"stable": "v1.0.0"');
    expect(w.state()).toEqual(w.before);
  });

  it('refuses before pushing when the commit would change anything but channels.json', () => {
    const w = withWork();
    const head = w.git(w.work, 'rev-parse', 'HEAD').trim();
    // A pre-commit hook (this sandbox's own) that slips another file in.
    const hooks = join(w.root, 'hooks'); mkdirSync(hooks);
    writeFileSync(join(hooks, 'pre-commit'), '#!/bin/sh\necho slipped > slipped.txt && git add slipped.txt\n', { mode: 0o755 });
    const r = w.promote({ GIT_CONFIG_VALUE_0: hooks }, 'v1.1.0');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('more than channels.json');
    expect(w.git(w.origin, 'rev-parse', 'main').trim()).toBe(head);
    expect(w.git(w.work, 'rev-parse', 'HEAD').trim()).toBe(head);
    expect(w.channels()).toContain('"stable": "v1.0.0"');
    expect(w.git(w.work, 'diff', '--cached')).toBe(w.before.staged);
  });

  it('CI is the run for the push to main — a passing pull-request run on the commit does not count', () => {
    const w = world();
    const r = w.promote({ HB_CI: 'pr-only' }, 'v1.1.0');
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/No CI run for v1\.1\.0/);
    expect(readFileSync(join(w.root, 'gh.log'), 'utf8')).toContain('--event push --branch main');
  });
});

describe('scripts/promote.sh asks the publisher for the fast lane (publish kit, 2026-10-16)', () => {
  it('lands channels.json on the dev repo, then tags that commit channels-<UTC time> on origin', () => {
    const w = world();
    const r = w.promote({}, 'v1.1.0', 'beta');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    const main = w.git(w.origin, 'rev-parse', 'main').trim();
    expect(w.fastLane()).toMatch(new RegExp(`^channels-\\d{8}T\\d{6}Z ${main} hatchabot channels: beta → v1\\.1\\.0$`));
    expect(r.stdout).toContain('beta → v1.1.0 asked of the publisher');
    expect(r.stdout).toContain('promote-images.yml moves the image :beta');
  });

  it('only a published release: a tag the public repo does not have is refused, nothing changed', () => {
    const w = world();
    w.git(w.work, 'tag', 'v1.3.0'); w.git(w.work, 'push', '-q', 'origin', 'v1.3.0');
    const r = w.promote({}, 'v1.3.0');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('v1.3.0 is not published yet');
    expect(w.channels()).toContain('"stable": "v1.0.0"');
    expect(w.fastLane()).toBe('');
  });

  it('run again: one fast-lane tag waits; once the public repo has the file, nothing more to do', () => {
    const w = world();
    expect(w.promote({}, 'v1.1.0').status).toBe(0);
    const again = w.promote({}, 'v1.1.0');
    expect(again.status, again.stdout + again.stderr).toBe(0);
    expect(again.stdout).toContain('is waiting for the publisher');
    expect(w.fastLane().split('\n')).toHaveLength(1);
    w.publishFastLane();
    const done = w.promote({}, 'v1.1.0');
    expect(done.stdout).toContain('✓ stable points at v1.1.0 on the public repo.');
  });

  it('no public remote: refused, with the command that adds it', () => {
    const w = world();
    w.git(w.work, 'remote', 'remove', 'public');
    const r = w.promote({}, 'v1.1.0');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("No remote 'public' for the public repo");
  });
});

describe('scripts/promote.sh and a publish.toml landed since the last release (HB-1492)', () => {
  // The publisher's gate holds the fast-lane tag to its copy of publish.toml as it does a release
  // tag: one on a main whose publish.toml changed since the last release would stay "could not
  // finish" there until the copy matched, and hold every later promote back.
  const changePublishToml = (w: ReturnType<typeof world>, also?: () => void) => {
    writeFileSync(join(w.work, 'publish.toml'), PUBLISH_TOML('"publish.toml", "docs/notes.md"'));
    also?.();
    w.git(w.work, 'commit', '-qam', 'Exclude the notes'); w.git(w.work, 'push', '-q', 'origin', 'main');
    return w.git(w.work, 'rev-parse', 'HEAD').trim();
  };

  it('stops before anything lands (exit 4), with what to set; the override lands it and asks for the fast lane', () => {
    const w = world();
    const main = changePublishToml(w);
    const r = w.promote({}, 'v1.1.0');
    expect(r.status, r.stdout + r.stderr).toBe(4);
    expect(r.stderr).toContain(`✗ publish.toml at ${main.slice(0, 9)} has changed since v1.1.0, the last release tag. The publisher's gate holds the fast-lane tag to its own copy of the file (projects/example.toml in cksci/publisher)`);
    expect(r.stderr).toContain('    +exclude = ["publish.toml", "docs/notes.md"]');
    expect(r.stderr).toContain(`kit preflight example --rev ${main.slice(0, 12)} (the owner runs it`);
    expect(r.stderr).toContain('Once the copy matches: HATCHABOT_PROMOTE_PUBLISHER_COPY_MATCHES=1 scripts/promote.sh v1.1.0 stable');
    expect(r.stderr).toContain('Nothing was tagged.\nNothing landed: channels.json on main still says stable → v1.0.0.\n');
    expect(w.git(w.origin, 'rev-parse', 'main').trim()).toBe(main);
    expect(w.channels()).toContain('"stable": "v1.0.0"');
    expect(w.fastLane()).toBe('');
    const go = w.promote({ HATCHABOT_PROMOTE_PUBLISHER_COPY_MATCHES: '1' }, 'v1.1.0');
    expect(go.status, go.stdout + go.stderr).toBe(0);
    expect(go.stdout.match(/going on, as the publisher's copy was changed to match it/g)).toHaveLength(1);
    expect(w.fastLane()).toMatch(/hatchabot channels: stable → v1\.1\.0$/);
  });

  it('the channel already on main: the fast-lane tag is held the same way', () => {
    const w = world();
    changePublishToml(w, () => writeFileSync(join(w.work, 'channels.json'), '{\n  "stable": "v1.1.0",\n  "beta": "v1.0.0"\n}\n'));
    const r = w.promote({}, 'v1.1.0');
    expect(r.status, r.stdout + r.stderr).toBe(4);
    expect(r.stdout).toContain('stable already points at v1.1.0 on main.');
    expect(r.stderr).toContain('has changed since v1.1.0, the last release tag');
    expect(r.stderr).toContain("Nothing was tagged.\nstable → v1.1.0 is on the dev repo's main already (the promote has landed): only the fast-lane tag is held. Run this again once the copy matches, and it asks the publisher then.\n");
    expect(w.fastLane()).toBe('');
  });

  it('released since (the newest release tag has it): promotes with no word about it', () => {
    const w = world();
    changePublishToml(w);
    w.git(w.work, 'tag', 'v1.2.0'); w.git(w.work, 'push', '-q', 'origin', 'v1.2.0'); w.publish('v1.2.0');
    const r = w.promote({}, 'v1.1.0', 'beta');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout + r.stderr).not.toContain('publish.toml');
  });
});

describe('scripts/promote.sh promotes only a release GitHub has published (audit, 2026-10-20)', () => {
  it('no release for the tag (release.yml failed or still running): refused, nothing changed', () => {
    const w = world();
    const r = w.promote({ HB_RELEASE: 'none' }, 'v1.1.0');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('v1.1.0 has no GitHub release on hatchabot/hatchabot yet');
    expect(w.channels()).toContain('"stable": "v1.0.0"');
    expect(w.fastLane()).toBe('');
  });

  it('a draft: refused', () => {
    const w = world();
    const r = w.promote({ HB_RELEASE: 'draft' }, 'v1.1.0');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('still a draft');
    expect(w.channels()).toContain('"stable": "v1.0.0"');
  });

  it('no manifest: refused from v2.159.0 on, allowed for a release from before manifests', () => {
    const w = world();
    w.git(w.work, 'tag', 'v2.160.0'); w.git(w.work, 'push', '-q', 'origin', 'v2.160.0'); w.publish('v2.160.0');
    const r = w.promote({ HB_RELEASE: 'nomanifest' }, 'v2.160.0');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('has no release-manifest.json, which every release from v2.159.0 on has');
    const old = w.promote({ HB_RELEASE: 'nomanifest' }, 'v1.1.0');
    expect(old.status, old.stdout + old.stderr).toBe(0);
    expect(w.channels()).toContain('"stable": "v1.1.0"');
  });
});

// Each runs several promotes, each fetching both remotes: slow on a shared CI runner.
describe('scripts/promote.sh and a release tagged before it (audit, 2026-10-20)', () => {
  /** What the record says of the newest promote (docs/releasing.md: `git log -- channels.json`). */
  const record = (w: ReturnType<typeof world>) => w.git(w.work, 'log', '-1', '--format=%B', '--', 'channels.json').trim();
  /** A release tagged on origin, not published yet, whose channels.json says stable → `says`. */
  const pending = (w: ReturnType<typeof world>, tag: string, says: string) => {
    writeFileSync(join(w.work, 'channels.json'), `{\n  "stable": "${says}",\n  "beta": "v1.0.0"\n}\n`);
    writeFileSync(join(w.work, 'more.txt'), tag);
    w.git(w.work, 'add', '.'); w.git(w.work, 'commit', '-q', '-m', `Release ${tag}`);
    w.git(w.work, 'tag', tag); w.git(w.work, 'push', '-q', 'origin', 'main', tag);
  };

  it('refuses while a newer unpublished release would put the channel back', () => {
    const w = world();
    pending(w, 'v1.2.0', 'v1.0.0');
    const r = w.promote({}, 'v1.1.0');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('v1.2.0 is tagged but not published yet, and its channels.json says stable → v1.0.0');
    expect(w.fastLane()).toBe('');
    const forced = w.promote({ HATCHABOT_PROMOTE_IGNORE_PENDING: '1' }, 'v1.1.0');
    expect(forced.status, forced.stdout + forced.stderr).toBe(0);
    expect(forced.stdout).toContain('not checked (HATCHABOT_PROMOTE_IGNORE_PENDING=1)');
    expect(record(w)).toBe('Promote v1.1.0 to stable\n\nNot checked: releases waiting for the publisher (HATCHABOT_PROMOTE_IGNORE_PENDING=1).');
  });

  it('goes on when it already names the release, or once it is published', () => {
    const w = world();
    pending(w, 'v1.2.0', 'v1.1.0');
    const r = w.promote({}, 'v1.1.0');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    const v = world();
    pending(v, 'v1.2.0', 'v1.0.0'); v.publish('v1.2.0');
    const p = v.promote({}, 'v1.1.0');
    expect(p.status, p.stdout + p.stderr).toBe(0);
  });

  it('asks the publisher again once the public repo has lost the file it had', () => {
    const w = world();
    expect(w.promote({}, 'v1.1.0').status).toBe(0);
    // The publisher copies it, then a release from before the promote puts the old file back.
    w.publishFastLane();
    const clone = join(w.root, 'pubwork');
    w.git(w.root, 'clone', '-q', w.pub, clone);
    writeFileSync(join(clone, 'channels.json'), '{\n  "stable": "v1.0.0",\n  "beta": "v1.0.0"\n}\n');
    w.git(clone, 'commit', '-qam', 'Release v1.2.0'); w.git(clone, 'push', '-q', 'origin', 'main');
    w.tick();   // tag names and dates go by the second
    const again = w.promote({}, 'v1.1.0');
    expect(again.status, again.stdout + again.stderr).toBe(0);
    expect(again.stdout).toContain('has lost it since');
    expect(w.fastLane().split('\n')).toHaveLength(2);
  });

  it('finds the file the public repo had however deep in the history of its channels.json (HB-0502, HB-2018)', () => {
    const w = world();
    const first = w.promote({}, 'v1.1.0');
    expect(first.status, first.stdout + first.stderr).toBe(0);
    // Never had, so nothing lost: no warning.
    expect(first.stdout).not.toContain('has lost it since');
    w.publishFastLane();
    const clone = join(w.root, 'pubwork');
    w.git(w.root, 'clone', '-q', w.pub, clone);
    writeFileSync(join(clone, 'channels.json'), '{\n  "stable": "v1.0.0",\n  "beta": "v1.0.0"\n}\n');
    w.git(clone, 'commit', '-qam', 'Release v1.2.0'); w.git(clone, 'push', '-q', 'origin', 'main');
    w.tick();
    // A git ahead of the real one whose history of the public main's channels.json has 600
    // changes newer than the real ones: the file it had is the 602nd. A lookup that stopped at
    // 500 changes (`git log -n 500`) did not find it, and said nothing of the file lost
    // (HB-2018). Any bound on that history (-n, --max-count, -N) it refuses, and the promote stops.
    writeFileSync(join(w.bin, 'git'), [
      '#!/usr/bin/env bash',
      'case "$*" in *"--raw --no-abbrev"*" -- channels.json")',
      '  for a in "$@"; do case "$a" in -n|-n[0-9]*|--max-count*|-[0-9]*) echo "the shim gives all of the history or none: $a" >&2; exit 2 ;; esac; done',
      '  for ((i = 1; i <= 600; i++)); do printf ":100644 100644 %040d %040d M\\tchannels.json\\n" 0 "$i"; done',
      '  exec /usr/bin/git "$@" ;;',
      'esac',
      'exec /usr/bin/git "$@"',
      '',
    ].join('\n'), { mode: 0o755 });
    const again = w.promote({}, 'v1.1.0');
    expect(again.status, again.stdout + again.stderr).toBe(0);
    expect(again.stdout).toContain('has lost it since');
    expect(w.fastLane().split('\n')).toHaveLength(2);
  });

  it('asks the history of channels.json once, and only when the public main lacks the file (HB-2018)', () => {
    const w = world();
    // A git ahead of the real one that writes down each time that history is asked for. It was
    // asked before anything landed too, where nothing used it, and again by every promote whose
    // file the public main already had: the whole history, each time.
    const asked = join(w.root, 'asked');
    writeFileSync(asked, '');
    writeFileSync(join(w.bin, 'git'), [
      '#!/usr/bin/env bash',
      `case "$*" in *"--raw --no-abbrev"*" -- channels.json") echo asked >> ${JSON.stringify(asked)} ;; esac`,
      'exec /usr/bin/git "$@"',
      '',
    ].join('\n'), { mode: 0o755 });
    const times = () => readFileSync(asked, 'utf8').split('\n').filter(Boolean).length;
    const first = w.promote({}, 'v1.1.0');
    expect(first.status, first.stdout + first.stderr).toBe(0);
    expect(times()).toBe(1);
    // Published: the public main has the file, and nothing more is asked of its history.
    w.publishFastLane();
    w.tick();
    const again = w.promote({}, 'v1.1.0');
    expect(again.status, again.stdout + again.stderr).toBe(0);
    expect(again.stdout).toContain('points at v1.1.0 on the public repo');
    expect(times()).toBe(1);
  });

  it('knows a fast-lane tag published more than 2000 commits ago is done: the file lost since is asked for again (HB-2018)', () => {
    const w = world();
    expect(w.promote({}, 'v1.1.0').status).toBe(0);
    w.publishFastLane();
    // Then a release from before the promote puts the old file back, and 2000 more commits come.
    // Its "Update channels" commit was looked for among the newest 2000 only: none was found, the
    // published tag read as still to come, and the promote said it was waiting for the publisher.
    const clone = join(w.root, 'pubwork');
    w.git(w.root, 'clone', '-q', w.pub, clone);
    const old = '{\n  "stable": "v1.0.0",\n  "beta": "v1.0.0"\n}\n';
    const at = `${Date.UTC(2026, 10, 2, 10) / 1000} +0000`;
    const commit = (msg: string, files = '') => `commit refs/heads/main\ncommitter Test <test@example.com> ${at}\ndata ${Buffer.byteLength(msg)}\n${msg}\n${files}\n`;
    const stream = [
      commit('Release v1.2.0', `from refs/heads/main^0\nM 100644 inline channels.json\ndata ${Buffer.byteLength(old)}\n${old}`),
      ...Array.from({ length: 2000 }, (_, i) => commit(`Docs: a made-up change ${i + 1}`)),
    ].join('');
    const imported = spawnSync('git', ['fast-import', '--quiet'], {
      cwd: clone, input: stream, encoding: 'utf8', env: scriptEnv(join(w.root, 'home'), `${pathEntry(w.bin)}:/usr/bin:/bin`),
    });
    expect(imported.status, imported.stderr).toBe(0);
    w.git(clone, 'reset', '-q', '--hard', 'main');
    w.git(clone, 'push', '-q', 'origin', 'main');
    expect(Number(w.git(clone, 'rev-list', '--count', 'main').trim())).toBeGreaterThan(2002);
    w.tick();
    const again = w.promote({}, 'v1.1.0');
    expect(again.status, again.stdout + again.stderr).toBe(0);
    expect(again.stdout).not.toContain('is waiting for the publisher');
    expect(again.stdout).toContain('has lost it since');
    expect(w.fastLane().split('\n')).toHaveLength(2);
  });

  it("a channels.json on main that names the channel early in a long file is read as naming it: the promote that landed asks the publisher (HB-0502 review)", () => {
    const w = world();
    // Valid JSON, with the channel in its first lines and more blank space after than a pipe
    // holds: `git show` piped to `grep -q` died of SIGPIPE under pipefail once grep had found the
    // line and gone, and the promote that had landed said main's file did not name the release.
    writeFileSync(join(w.work, 'channels.json'), `{\n  "stable": "v1.0.0",\n  "beta": "v1.0.0"\n}\n${' '.repeat(1 << 20)}\n`);
    w.git(w.work, 'commit', '-qam', 'A long channels.json');
    w.git(w.work, 'push', '-q', 'origin', 'main');
    w.git(w.work, 'push', '-q', w.pub, 'main');
    w.tick();
    const r = w.promote({}, 'v1.1.0');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stderr).not.toContain('does not say');
    expect(r.stdout).toContain('asked of the publisher');
    expect(w.fastLane().split('\n')).toHaveLength(1);
  });

  // Regression audit, 2026-10-22.
  it('a pre-release tag is never waited for: the publisher publishes only vX.Y.Z', () => {
    const w = world();
    pending(w, 'v1.2.0-rc.1', 'v1.0.0');
    const r = w.promote({}, 'v1.1.0');
    expect(r.status, r.stdout + r.stderr).toBe(0);
  });

  it("origin's tags that cannot be listed stop it, rather than skipping the check", () => {
    const w = world();
    // A git ahead of the real one whose `ls-remote --tags origin` fails.
    writeFileSync(join(w.bin, 'git'), '#!/usr/bin/env bash\n[ "$*" = "ls-remote --tags origin refs/tags/v*" ] && { echo "fatal: could not read from remote" >&2; exit 128; }\nexec /usr/bin/git "$@"\n', { mode: 0o755 });
    const r = w.promote({}, 'v1.1.0');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("Could not list origin's tags.");
    expect(w.fastLane()).toBe('');
  });

  it('a fast-lane tag still waiting for another file holds a new one back; the same file is only waiting', () => {
    const w = world();
    expect(w.promote({}, 'v1.1.0').status).toBe(0);         // T1: stable → v1.1.0, not copied yet
    expect(w.fastLane().split('\n')).toHaveLength(1);
    const same = w.promote({}, 'v1.1.0');
    expect(same.status, same.stdout + same.stderr).toBe(0);
    expect(same.stdout).toContain('is waiting for the publisher');
    w.git(w.work, 'tag', 'v1.2.0'); w.git(w.work, 'push', '-q', 'origin', 'v1.2.0'); w.publish('v1.2.0');
    const before = w.git(w.work, 'rev-parse', 'origin/main').trim();
    const r = w.promote({}, 'v1.2.0');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('is still waiting for the publisher');
    expect(r.stderr).toContain('git push origin :refs/tags/channels-');   // the way out when the publisher blocked it
    expect(w.fastLane().split('\n')).toHaveLength(1);       // no second tag judged against the wrong file
    // Refused before it landed: main is as it was, and so is the checkout.
    w.git(w.work, 'fetch', '-q', 'origin');
    expect(w.git(w.work, 'rev-parse', 'origin/main').trim()).toBe(before);
    expect(w.channels()).toContain('"stable": "v1.1.0"');
    w.tick();   // tag names and dates go by the second
    const waiting = w.fastLane().split(' ')[0]!;
    const forced = w.promote({ HATCHABOT_PROMOTE_IGNORE_WAITING: '1' }, 'v1.2.0');
    expect(forced.status, forced.stdout + forced.stderr).toBe(0);
    expect(w.fastLane().split('\n')).toHaveLength(2);
    expect(record(w)).toBe(`Promote v1.2.0 to stable\n\nNot checked: the fast-lane tag ${waiting}, still waiting for the publisher (HATCHABOT_PROMOTE_IGNORE_WAITING=1).`);
  });

  it("every override that goes on past a check is in the promote commit's message, with why (HB-2126)", () => {
    const w = world();
    expect(w.promote({}, 'v1.1.0', 'beta').status).toBe(0);   // its fast-lane tag is still to come
    expect(record(w)).toBe('Promote v1.1.0 to beta');         // nothing skipped, nothing said
    const waiting = w.fastLane().split(' ')[0]!;
    w.tick();
    const overrides = [...new Set(readFileSync('scripts/promote.sh', 'utf8').match(/HATCHABOT_PROMOTE_IGNORE_\w+/g))].sort();
    expect(overrides).toHaveLength(4);
    const r = w.promote({ ...pathFree(Object.fromEntries(overrides.map((name) => [name, '1']))), HATCHABOT_PROMOTE_REASON: 'the runner is away' }, 'v1.1.0');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect([...record(w).matchAll(/HATCHABOT_PROMOTE_IGNORE_\w+/g)].map((m) => m[0]).sort()).toEqual(overrides);
    expect(record(w)).toBe('Promote v1.1.0 to stable\n\nNot checked: CI (HATCHABOT_PROMOTE_IGNORE_CI=1) and the live tests (HATCHABOT_PROMOTE_IGNORE_LIVE=1); '
      + `releases waiting for the publisher (HATCHABOT_PROMOTE_IGNORE_PENDING=1); the fast-lane tag ${waiting}, still waiting for the publisher (HATCHABOT_PROMOTE_IGNORE_WAITING=1).\nWhy: the runner is away`);
  });

  it('a release that puts an older tag\'s file back: the published tags are done, and it asks again', () => {
    const w = world();
    const copy = () => w.publishFastLane();
    expect(w.promote({}, 'v1.1.0', 'stable').status).toBe(0); copy(); w.tick();   // T1 {1.1, 1.0}, published
    expect(w.promote({}, 'v1.1.0', 'beta').status).toBe(0); copy(); w.tick();     // T2 {1.1, 1.1}, published
    // A release tagged before T2 puts T1's file back on the public repo.
    const clone = join(w.root, 'pubwork');
    w.git(w.root, 'clone', '-q', w.pub, clone);
    writeFileSync(join(clone, 'channels.json'), '{\n  "stable": "v1.1.0",\n  "beta": "v1.0.0"\n}\n');
    w.git(clone, 'commit', '-qam', 'Release v1.2.0'); w.git(clone, 'push', '-q', 'origin', 'main');
    const again = w.promote({}, 'v1.1.0', 'beta');
    expect(again.status, again.stdout + again.stderr).toBe(0);
    expect(again.stdout).toContain('has lost it since');
    expect(w.fastLane().split('\n')).toHaveLength(3);
  });

  // Final audit, 2026-10-22: which tags the publisher is done with is read from its commits.
  const releaseFile = (w: ReturnType<typeof world>, stable: string, beta: string) => {
    const clone = join(w.root, 'pubrel');
    if (!existsSync(clone)) w.git(w.root, 'clone', '-q', w.pub, clone);
    w.git(clone, 'fetch', '-q', 'origin'); w.git(clone, 'reset', '-q', '--hard', 'origin/main');
    writeFileSync(join(clone, 'channels.json'), `{\n  "stable": "${stable}",\n  "beta": "${beta}"\n}\n`);
    w.git(clone, 'commit', '-qam', 'Release v9.9.9'); w.git(clone, 'push', '-q', 'origin', 'main');
  };
  const back = (w: ReturnType<typeof world>, tag: string, ch = 'stable') => spawnSync('bash', [join(w.work, 'scripts', 'promote.sh'), tag, ch], {
    cwd: w.work, encoding: 'utf8', input: 'y\n',
    env: scriptEnv(join(w.work, '..', 'home'), `${pathEntry(join(w.work, '..', 'bin'))}:/usr/bin:/bin`, { ...w.dates(), HATCHABOT_PROMOTE_REASON: 'a made-up reason' }),
  });

  it('a tag asked again after a release put the old file back waits, so a rollback after it is held', () => {
    const w = world();
    w.git(w.work, 'tag', 'v1.0.0'); w.publish('v1.0.0');
    expect(w.promote({}, 'v1.1.0').status).toBe(0); w.publishFastLane(); w.tick();   // T0: stable v1.1.0, published
    releaseFile(w, 'v1.0.0', 'v1.0.0');                                             // a release puts the old file back
    const again = w.promote({}, 'v1.1.0');                                          // T1 asks for T0's file again
    expect(again.stdout).toContain('has lost it since');
    w.tick();
    const r = back(w, 'v1.0.0');
    expect(r.status, r.stdout + r.stderr).toBe(1);   // T1 is still to come: a rollback now would be undone by it
    expect(r.stderr).toContain('is still waiting for the publisher');
    expect(w.fastLane().split('\n')).toHaveLength(2);
  });

  it('a blocked tag before a published one is done, even when a release brings its file back', () => {
    const w = world();
    expect(w.promote({}, 'v1.1.0').status).toBe(0); w.tick();                       // T1: its gate blocks it, never published
    w.git(w.work, 'tag', 'v1.2.0'); w.git(w.work, 'push', '-q', 'origin', 'v1.2.0'); w.publish('v1.2.0');
    expect(w.promote({ HATCHABOT_PROMOTE_IGNORE_WAITING: '1' }, 'v1.2.0').status).toBe(0);   // T2
    w.publishFastLane(); w.tick();
    releaseFile(w, 'v1.1.0', 'v1.0.0');                                             // T1's file, by a release
    const r = w.promote({}, 'v1.2.0');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('has lost it since');                               // T2 was published: asked again
    expect(w.fastLane().split('\n')).toHaveLength(3);
  });

  it('a published tag named by hand does not make later tags count as done', () => {
    const w = world();
    expect(w.promote({}, 'v1.1.0').status).toBe(0);                              // T1, then renamed by hand
    const t1 = w.fastLane().split(' ')[0]!;
    w.git(w.work, 'fetch', '-q', 'origin', `+refs/tags/${t1}:refs/tags/${t1}`);
    w.git(w.work, 'tag', '-a', 'channels-manual', `${t1}^{commit}`, '-m', 'hatchabot channels: stable → v1.1.0');
    w.git(w.work, 'push', '-q', 'origin', 'refs/tags/channels-manual', `:refs/tags/${t1}`);
    w.publishFastLane('channels-manual'); w.tick();
    expect(w.promote({}, 'v1.1.0', 'beta').status).toBe(0); w.tick();             // T2: sorts before "channels-manual"
    w.git(w.work, 'tag', 'v1.2.0'); w.git(w.work, 'push', '-q', 'origin', 'v1.2.0'); w.publish('v1.2.0');
    const r = w.promote({}, 'v1.2.0');
    expect(r.status, r.stdout + r.stderr).toBe(1);                               // T2 still waits
    expect(r.stderr).toContain('is still waiting for the publisher');
  });

  it('a hand-made fast-lane tag with no channels.json (lightweight too) is one the publisher stops at', () => {
    const w = world();
    w.git(w.work, 'checkout', '-q', '--orphan', 'bare');
    w.git(w.work, 'rm', '-rq', '--cached', '.');
    w.git(w.work, 'commit', '-q', '--allow-empty', '-m', 'empty');
    w.git(w.work, 'tag', 'channels-20200101T000000Z');                            // lightweight
    w.git(w.work, 'push', '-q', 'origin', 'refs/tags/channels-20200101T000000Z');
    w.git(w.work, 'checkout', '-q', '-f', 'main');
    const r = w.promote({}, 'v1.1.0');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('channels-20200101T000000Z');
  });

  it('a fast-lane tag older than one the public repo has is done, published or blocked', () => {
    const w = world();
    expect(w.promote({}, 'v1.1.0').status).toBe(0);         // T1: its gate blocks it, so it never reaches the public repo
    w.git(w.work, 'tag', 'v1.2.0'); w.git(w.work, 'push', '-q', 'origin', 'v1.2.0'); w.publish('v1.2.0');
    w.tick();
    expect(w.promote({ HATCHABOT_PROMOTE_IGNORE_WAITING: '1' }, 'v1.2.0').status).toBe(0);   // T2
    w.publishFastLane();   // the publisher copies T2's file
    w.git(w.work, 'tag', 'v1.3.0'); w.git(w.work, 'push', '-q', 'origin', 'v1.3.0'); w.publish('v1.3.0');
    w.tick();
    const r = w.promote({}, 'v1.3.0');
    expect(r.status, r.stdout + r.stderr).toBe(0);           // T1, blocked for good, no longer holds it back
    expect(w.fastLane().split('\n')).toHaveLength(3);
  });

  it("a rollback states itself in the fast-lane tag, as the publisher's gate requires", () => {
    const w = world();
    w.git(w.work, 'tag', 'v0.9.0'); w.publish('v0.9.0');
    const r = spawnSync('bash', [join(w.work, 'scripts', 'promote.sh'), 'v0.9.0'], {
      cwd: w.work, encoding: 'utf8', input: 'y\n',
      env: scriptEnv(join(w.work, '..', 'home'), `${pathEntry(join(w.work, '..', 'bin'))}:/usr/bin:/bin`, { ...w.dates(), HATCHABOT_PROMOTE_REASON: 'a made-up reason' }),
    });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    const msg = w.git(w.origin, 'for-each-ref', '--format=%(contents)', 'refs/tags/channels-*');
    expect(msg).toContain('hatchabot channels: stable → v0.9.0\nrollback stable v1.0.0 → v0.9.0');
    expect(msg).not.toContain('rollback beta');
  });

  it('rolling back both channels before the publisher runs: the second waits for the first, though the public repo had both files', () => {
    const w = world();
    const back = (ch: string) => spawnSync('bash', [join(w.work, 'scripts', 'promote.sh'), 'v1.0.0', ch], {
      cwd: w.work, encoding: 'utf8', input: 'y\n',
      env: scriptEnv(join(w.work, '..', 'home'), `${pathEntry(join(w.work, '..', 'bin'))}:/usr/bin:/bin`, { ...w.dates(), HATCHABOT_PROMOTE_REASON: 'a made-up reason' }),
    });
    const copy = () => w.publishFastLane();   // the publisher copies the fast lane
    w.git(w.work, 'tag', 'v1.0.0'); w.publish('v1.0.0');
    // Public history: {1.0, 1.0} → {1.0, 1.1} → {1.1, 1.1}.
    expect(w.promote({}, 'v1.1.0', 'beta').status).toBe(0); copy(); w.tick();
    expect(w.promote({}, 'v1.1.0', 'stable').status).toBe(0); copy(); w.tick();
    // Back: {1.0, 1.1} (had before), then {1.0, 1.0} (had before), the first not copied yet.
    const s = back('stable');
    expect(s.status, s.stdout + s.stderr).toBe(0);
    expect(w.fastLane().split('\n')).toHaveLength(3);
    w.tick();
    const b = back('beta');
    expect(b.status).toBe(1);
    expect(b.stderr).toContain('is still waiting for the publisher');
    expect(w.fastLane().split('\n')).toHaveLength(3);   // no tag stating two rollbacks against the wrong file
    expect(w.channels()).toContain('"beta": "v1.1.0"');   // and channels.json as it was
  });

  it("a failed read of the public repo leaves channels.json as it was", () => {
    const w = world();
    // A git ahead of the real one whose fetch of the public main fails (the tag list still reads).
    writeFileSync(join(w.bin, 'git'), '#!/usr/bin/env bash\n[ "$*" = "fetch -q --no-tags public main" ] && { echo "fatal: unable to access" >&2; exit 128; }\nexec /usr/bin/git "$@"\n', { mode: 0o755 });
    const before = w.channels();
    const r = w.promote({}, 'v1.1.0');
    expect(r.status).toBe(1);
    expect(w.channels()).toBe(before);
    expect(w.git(w.work, 'status', '--porcelain').trim()).toBe('');
  });
});

describe('scripts/promote.sh when house land does not end with the promote on main and here', () => {
  const house = (w: ReturnType<typeof world>, body: string) => writeFileSync(join(w.bin, 'house'), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  /** Local main as it was, with channels.json and the index clean. */
  const takenBack = (w: ReturnType<typeof world>, start: string) => {
    expect(w.git(w.work, 'rev-parse', 'HEAD').trim()).toBe(start);
    expect(w.channels()).toContain('"stable": "v1.0.0"');
    expect(w.git(w.work, 'status', '--porcelain').trim()).toBe('');
    expect(w.fastLane()).toBe('');
  };
  /** The promote is on GitHub's main: once pulled, the same command asks the publisher. */
  const goesOn = (w: ReturnType<typeof world>) => {
    w.git(w.work, 'pull', '-q', '--ff-only', 'origin', 'main');
    house(w, 'echo "nothing is left to land" >&2; exit 2');
    const again = w.promote({}, 'v1.1.0');
    expect(again.status, again.stdout + again.stderr).toBe(0);
    expect(again.stdout).toContain('stable already points at v1.1.0 on main.');
    expect(w.fastLane()).toMatch(/hatchabot channels: stable → v1\.1\.0$/);
  };

  it('exit 3, still waiting: does not claim nothing changed; once the pull request merges, a re-run asks for the fast lane (audit, 2026-10-20)', () => {
    const w = world();
    // It stops waiting; the pull request (a branch on origin) is merged later.
    house(w, 'git push -q origin HEAD:refs/heads/land/x\necho "house land: Still waiting after 60 minute(s)." >&2\nexit 3');
    const start = w.git(w.work, 'rev-parse', 'HEAD').trim();
    const r = w.promote({}, 'v1.1.0');
    expect(r.status).toBe(3);
    expect(r.stderr).toContain('pull request is still open');
    expect(r.stderr).toContain('run scripts/promote.sh v1.1.0 stable again');
    expect(r.stderr).not.toContain('nothing changed');
    takenBack(w, start);
    w.git(w.origin, 'update-ref', 'refs/heads/main', 'refs/heads/land/x');
    goesOn(w);
  });

  it('exit 1 with the promote merged (local main could not follow): says it landed, exit 3, and a re-run asks for the fast lane', () => {
    const w = world();
    house(w, 'git push -q origin HEAD:refs/heads/main\necho "house land: The pull request is merged, but local main could not be brought to what landed." >&2\nexit 1');
    const start = w.git(w.work, 'rev-parse', 'HEAD').trim();
    const r = w.promote({}, 'v1.1.0');
    expect(r.status).toBe(3);
    expect(r.stderr).toContain("The promote landed (stable → v1.1.0 is on the dev repo's main), but this clone could not follow");
    expect(r.stderr).not.toContain('did not land');
    takenBack(w, start);
    goesOn(w);
  });

  it('a clone house left somewhere else (a rebase half done) is not touched, and that is said', () => {
    const w = world();
    house(w, 'git push -q origin HEAD:refs/heads/main\ngit checkout -q --detach\nexit 1');
    const r = w.promote({}, 'v1.1.0');
    expect(r.status).toBe(3);
    expect(r.stderr).toContain('This clone is not where the promote left it, so it was left as it is');
    expect(spawnSync('git', ['symbolic-ref', '-q', 'HEAD'], { cwd: w.work }).status).toBe(1);
    expect(w.git(w.work, 'rev-parse', 'main')).toBe(w.git(w.origin, 'rev-parse', 'main'));
  });

  it.each([[1, 'house land: Failed: CI / test.'], [2, 'house land: The land hook failed.']])('exit %i with nothing merged: taken back, exit 1, and no tag asks for it', (code, said) => {
    const w = world();
    house(w, `echo "${said}" >&2; exit ${code}`);
    const start = w.git(w.work, 'rev-parse', 'HEAD').trim();
    const r = w.promote({}, 'v1.1.0');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(said);
    expect(r.stderr).toContain('The promote did not land, and is taken back here.');
    takenBack(w, start);
  });

  it("GitHub's main not readable after a failure: does not say either way, exit 1", () => {
    const w = world();
    house(w, `mv ${JSON.stringify(w.origin)} ${JSON.stringify(`${w.origin}.away`)}; exit 1`);
    const r = w.promote({}, 'v1.1.0');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("GitHub's main could not be read");
    expect(w.channels()).toContain('"stable": "v1.0.0"');
  });

  it('no house command: refused before the CI wait and the commit, and nothing changes', () => {
    const w = world();
    rmSync(join(w.bin, 'house'));
    // This machine has a real one, in a folder the test's PATH does not name.
    expect(spawnSync('/bin/sh', ['-c', 'command -v house'], { env: { PATH: '/usr/bin:/bin' } }).status).not.toBe(0);
    const start = w.git(w.work, 'rev-parse', 'HEAD').trim();
    const r = w.promote({}, 'v1.1.0');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('No house command, which lands the promote');
    expect(readFileSync(join(w.root, 'gh.log'), 'utf8')).not.toContain('run list');
    takenBack(w, start);
  });
});

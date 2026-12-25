import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
// @ts-expect-error — a plain .mjs script, no types
import { jobsOf, stepsOf } from '../scripts/workflow-pins.mjs';
import { ghProjection } from './helpers/ghProjection.js';
import { pathEntry, pathFree, readerHome, scriptEnv, shellWord, systemPathWithout, systemTool } from './helpers/scriptEnv.js';

// Every test here runs real shell scripts (git, bash, a fake gh) in a sandbox. On the
// self-hosted runner CI shares the machine with other work, and vitest's 5 s was not
// enough under load (land, promote, release, first-run-link; 2026-10-23).
vi.setConfig({ testTimeout: 30_000 });

/**
 * scripts/release.sh and scripts/release-check.sh in a sandbox (release by
 * workflow, issue #37, 2026-10-10; through the publish kit, 2026-10-16): a
 * throwaway repo with a local bare "origin" (the dev repo) and "public" (the
 * public repo), a temp HOME, hooks off, PATH of shims. gh is a fake that
 * answers CI from HB_CI; scripts/privacy-check.mjs is a fake that records
 * what it was given and exits HB_PRIVACY_TEXT / HB_PRIVACY_SYNC. Nothing
 * reaches GitHub.
 */
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const SCRIPTS = ['release.sh', 'release-check.sh', 'publisher-copy.sh', 'fixed-in.mjs'];
/** A made-up project's publish.toml, as the publish kit writes it (the publisher keeps the same file). */
const PUBLISH_TOML = (exclude = '"publish.toml", "backlog.md"') => `name = "example"\npublic = "example-owner/example"\nprivate = "example-owner/example-dev"\nmode = "squash"\ntag_pattern = "v*.*.*"\nwait_hours = 1\nexclude = [${exclude}]\n`;
const CHANGELOG = (v: string, body = '### Fixed\n- An agent no longer stalls.\n') => `# Changelog\n\n## [${v}] — 2026-10-10\n\n${body}\n## [9.8.6] — 2026-10-09\n\n- Older.\n`;

function world() {
  const root = readerHome('hb-release-'); dirs.push(root);
  const home = join(root, 'home'); mkdirSync(home);
  const bin = join(root, 'bin'); mkdirSync(bin);
  const log = join(root, 'gh.log');
  writeFileSync(join(bin, 'gh'), `#!/usr/bin/env bash
set -eu -o pipefail
echo "gh $*" >> ${shellWord(log)}
${ghProjection}
[ "$1 $2" = "run list" ] || exit 1
ci="\${HB_CI:-success}"
field() {
  local name="$1"; shift
  while [ "$#" -gt 1 ]; do
    if [ "$1" = "$name" ]; then echo "$2"; return; fi
    shift
  done
  return 1
}
sha=$(field --commit "$@")
# A different full SHA with the same 39-character prefix as the candidate.
other_sha() {
  local digit=0
  [[ "$sha" != *0 ]] || digit=1
  echo "\${sha%?}$digit"
}
status=completed; conclusion=success
case "$ci" in
  none) echo '[]' | project "$@"; exit ;;
  pr-only)
    if [ "$(field --event "$@")" = push ]; then echo '[]' | project "$@"; exit; fi ;;
  no-answer) exit 0 ;;
  no-conclusion) conclusion="" ;;
  wrong-commit) sha=$(other_sha) ;;
  late:*|running:*)
    count=${shellWord(`${root}/polls-`)}"$ci"
    n=$(cat "$count" 2>/dev/null || echo 0)
    echo $((n+1)) > "$count"
    if [ "$n" -ge 2 ]; then
      conclusion="\${ci#*:}"
      if [ "$conclusion" = wrong-commit ]; then sha=$(other_sha); conclusion=success; fi
    elif [[ "$ci" = late:* ]]; then echo '[]' | project "$@"; exit
    else status=in_progress; conclusion=""; fi ;;
  clock:*)
    if [ "$ci" = clock:stalled-first ]; then exec /bin/sleep 6
    elif [ "$ci" = clock:first ]; then echo 10 > "$HB_CLOCK"
    elif [ "$(cat "$HB_CLOCK")" = 0 ]; then
      if [ "$ci" = clock:missing ]; then echo '[]' | project "$@"; exit; fi
      status=in_progress; conclusion=""
    elif [ "$ci" = clock:stalled ]; then
      # This poll's clock has one second remaining. A stuck gh cannot return.
      exec /bin/sleep 6
    else
      echo $(( $(cat "$HB_CLOCK") + 2 )) > "$HB_CLOCK"
    fi ;;
  *) conclusion="$ci" ;;
esac
echo "$sha" >> ${shellWord(`${root}/reported-heads`)}
jq -n --arg sha "$sha" --arg status "$status" --arg conclusion "$conclusion" \
  '[{databaseId:4242, headSha:$sha, status:$status, conclusion:$conclusion}]' | project "$@"
`, { mode: 0o755 });
  const env = scriptEnv(home, `${pathEntry(bin)}:${dirname(process.execPath)}:/usr/bin:/bin`, { HATCHABOT_DEV_SLUG: 'example-owner/example-dev', HATCHABOT_DISPATCH_POLL: '0', HATCHABOT_CI_APPEAR_SECS: '2', HATCHABOT_CI_WAIT_SECS: '10' });
  const git = (cwd: string, ...args: string[]) => {
    const r = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  const origin = join(root, 'origin.git');
  const pub = join(root, 'public.git');
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  git(root, 'init', '-q', '--bare', '-b', 'main', pub);
  const work = join(root, 'work'); mkdirSync(join(work, 'scripts'), { recursive: true });
  git(work, 'init', '-q', '-b', 'main');
  for (const s of SCRIPTS) writeFileSync(join(work, 'scripts', s), readFileSync(join('scripts', s)), { mode: 0o755 });
  // The privacy check, faked: it records its arguments and the notes it was given.
  writeFileSync(join(work, 'scripts', 'privacy-check.mjs'), `import { appendFileSync, readFileSync } from 'node:fs';
const a = process.argv.slice(2);
appendFileSync(${JSON.stringify(join(root, 'privacy.log'))}, a.join(' ') + '\\n');
if (a[0] === '--text') { appendFileSync(${JSON.stringify(join(root, 'notes.log'))}, readFileSync(a[1], 'utf8')); process.exit(Number(process.env.HB_PRIVACY_TEXT ?? 0)); }
process.exit(Number(process.env.HB_PRIVACY_SYNC ?? 0));
`);
  const commitVersion = (v: string, changelog = CHANGELOG(v)) => {
    writeFileSync(join(work, 'package.json'), `{\n  "name": "example",\n  "version": "${v}",\n  "private": true\n}\n`);
    writeFileSync(join(work, 'CHANGELOG.md'), changelog);
    git(work, 'add', '.');
    git(work, 'commit', '-q', '-m', `Release v${v}`);
    return git(work, 'rev-parse', 'HEAD');
  };
  writeFileSync(join(work, 'publish.toml'), PUBLISH_TOML());
  commitVersion('9.8.6', '# Changelog\n\n## [9.8.6] — 2026-10-09\n\n- Older.\n');
  git(work, 'tag', 'v9.8.6');
  git(work, 'remote', 'add', 'origin', origin);
  git(work, 'push', '-q', 'origin', 'main', 'v9.8.6');
  git(work, 'push', '-q', pub, 'main', 'v9.8.6');
  git(work, 'remote', 'add', '--no-tags', 'public', pub);
  const bash = (args: string[], extra: Record<string, string> = {}) =>
    spawnSync('bash', args, { cwd: work, env: { ...env, ...extra }, encoding: 'utf8' });
  const run = (script: string, args: string[], extra: Record<string, string> = {}) =>
    bash([join(work, 'scripts', script), ...args], extra);
  const release = (args: string[], extra: Record<string, string> = {}) => run('release.sh', args, extra);
  const read = (f: string) => (existsSync(join(root, f)) ? readFileSync(join(root, f), 'utf8') : '');
  const landed = (v: string, changelog?: string) => { const sha = commitVersion(v, changelog); git(work, 'push', '-q', 'origin', 'main'); return sha; };
  /** The tag on origin, peeled, and its message ('' when origin has none). */
  const originTag = (tag: string) => { const r = spawnSync('git', ['--git-dir', origin, 'for-each-ref', '--format=%(objecttype) %(*objectname) %(contents:subject)', `refs/tags/${tag}`], { env, encoding: 'utf8' }); return r.stdout.trim(); };
  return { root, work, origin, pub, git, release, run, bash, landed, commitVersion, originTag, ghLog: () => read('gh.log'), privacyLog: () => read('privacy.log'), notes: () => read('notes.log') };
}

const out = (r: { stdout: string; stderr: string }) => r.stdout + r.stderr;

/** Children of a workflow key, stopping at the next key at the same or lower indentation. */
function block(lines: string[], key: string) {
  const at = lines.indexOf(key);
  if (at < 0) return [];
  const children = lines.slice(at + 1);
  const indent = ' '.repeat(key.length - key.trimStart().length + 2);
  const end = children.findIndex((line) => line.trim() && !line.startsWith(indent));
  return children.slice(0, end < 0 ? undefined : end).map((line) => line.slice(indent.length));
}

describe('scripts/release.sh tags the version commit in the dev repo once everything it needs has landed', () => {
  it('checks, runs the privacy steps, then pushes an annotated tag on the checked commit to origin', () => {
    const w = world();
    const sha = w.landed('9.8.7');
    const r = w.release(['9.8.7']);
    expect(r.status, out(r)).toBe(0);
    expect(w.ghLog()).toContain('--repo example-owner/example-dev --workflow ci.yml --commit ' + sha + ' --event push --branch main');
    // The notes are the CHANGELOG section, checked before the fingerprints are synced and the tag is made.
    expect(w.notes()).toBe('### Fixed\n- An agent no longer stalls.\n');
    expect(w.privacyLog()).toMatch(/^--text \S+notes\.md\n--sync-ci\n$/);
    expect(w.originTag('v9.8.7')).toBe(`tag ${sha} hatchabot v9.8.7`);
    expect(r.stdout).toContain(`✓ tagged v9.8.7 on ${sha.slice(0, 9)} in example-owner/example-dev.`);
    expect(r.stdout).toContain('gh workflow run publish.yml -R cksci/publisher');
    expect(w.ghLog()).not.toContain('workflow run');
  });

  it('--draft-only is gone: the release is built only on the public repo', () => {
    const w = world();
    w.landed('9.8.7');
    const r = w.release(['v9.8.7', '--draft-only']);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('--draft-only is gone');
    expect(w.originTag('v9.8.7')).toBe('');
  });

  it('waits for CI still running on the commit, then goes on', () => {
    const w = world();
    w.landed('9.8.7');
    const r = w.release(['9.8.7'], { HB_CI: 'running:success' });
    expect(r.status, out(r)).toBe(0);
    expect(r.stderr).toContain('still running — waiting');
    // Polled through `gh run list`, never `gh run watch` (it reads check-run annotations, which
    // a fine-grained token cannot: it exited 1 and a run still going read as failed, 2026-10-24).
    expect(w.ghLog()).not.toContain('run watch');
    expect(w.ghLog().split('\n').filter((l) => l.includes('run list')).length).toBeGreaterThanOrEqual(3);
  });

  it('a run waited for that then fails is named as failed, and nothing is tagged', () => {
    const w = world();
    w.landed('9.8.7');
    const r = w.release(['9.8.7'], { HB_CI: 'running:failure' });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('still running — waiting');
    expect(r.stderr).toMatch(/CI failed on \w+ \(failure\)/);
    expect(w.originTag('v9.8.7')).toBe('');
  });

  it('waits for the push\'s CI run to appear: GitHub lists it a few seconds after the merge', () => {
    const w = world();
    w.landed('9.8.7');
    const r = w.release(['9.8.7'], { HB_CI: 'late:success' });
    expect(r.status, out(r)).toBe(0);
    expect(r.stderr).toContain('No CI run listed yet');
  });

  it('a refused tag push: exit 1, and the local tag is deleted again', () => {
    const w = world();
    w.landed('9.8.7');
    w.git(w.work, 'remote', 'set-url', '--push', 'origin', join(w.root, 'nowhere.git'));
    const r = w.release(['9.8.7']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('The push of v9.8.7 was refused');
    expect(spawnSync('git', ['-C', w.work, 'tag', '-l', 'v9.8.7'], { encoding: 'utf8' }).stdout).toBe('');
  });

  /** A refusal: exit non-zero, the reason, and no tag on origin. */
  const refused = (r: ReturnType<ReturnType<typeof world>['release']>, w: ReturnType<typeof world>, why: RegExp) => {
    expect(r.status, out(r)).not.toBe(0);
    expect(r.stderr).toMatch(why);
    expect(w.originTag('v9.8.7')).toBe('');
  };

  it('refuses a failed origin tag lookup after fetching main', () => {
    const w = world();
    w.landed('9.8.7');
    writeFileSync(join(w.root, 'bin/git'), `#!/bin/sh
if [ "$*" = "ls-remote --tags origin refs/tags/v9.8.7" ]; then exit 128; fi
exec ${shellWord(systemTool('git'))} "$@"
`, { mode: 0o755 });
    const r = w.run('release-check.sh', ['9.8.7']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("Could not read origin's tags");
    expect(r.stderr).not.toContain('the tag is free');
    expect(r.stdout).toBe('');
  });

  it('refuses a tag name the public repo already has, and a clone with no public remote', () => {
    const w = world();
    const sha = w.landed('9.8.7');
    w.git(w.work, 'push', '-q', w.pub, `${sha}:refs/tags/v9.8.7`);
    refused(w.release(['9.8.7']), w, /The tag v9\.8\.7 already exists on the public repo/);
    const n = world();
    n.landed('9.8.7');
    n.git(n.work, 'remote', 'remove', 'public');
    refused(n.release(['9.8.7']), n, /No remote 'public' for the public repo/);
  });

  it('refuses while local main is not origin/main (the version commit has not landed)', () => {
    const w = world();
    w.commitVersion('9.8.7');
    refused(w.release(['9.8.7']), w, /Local main is not origin\/main \(1 commits ahead, 0 behind\)/);
  });

  it('refuses when package.json on main says another version', () => {
    const w = world();
    w.landed('9.8.7');
    refused(w.release(['9.8.8']), w, /package\.json at \w+ says 9\.8\.7, not 9\.8\.8/);
  });

  it('refuses a version with no CHANGELOG section, or an empty one', () => {
    const w = world();
    w.landed('9.8.7', '# Changelog\n\n## [9.8.6] — 2026-10-09\n\n- Older.\n');
    refused(w.release(['9.8.7']), w, /CHANGELOG\.md at \w+ has no "## \[9\.8\.7\]" section/);
    const e = world();
    e.landed('9.8.7', '# Changelog\n\n## [9.8.7] — 2026-10-10\n\n## [9.8.6] — 2026-10-09\n\n- Older.\n');
    refused(e.release(['9.8.7']), e, /section for 9\.8\.7 is empty/);
  });

  it('refuses a tag that already exists: a version is released once', () => {
    const w = world();
    w.landed('9.8.7');
    w.git(w.work, 'tag', 'v9.8.7'); w.git(w.work, 'push', '-q', 'origin', 'v9.8.7');
    expect(w.release(['9.8.7']).stderr).toMatch(/The tag v9\.8\.7 already exists — a version is released once/);
  });

  it('refuses failed CI, no CI run for the push to main, and a pull-request run alone', () => {
    for (const [ci, why] of [['failure', /CI failed on \w+ \(failure\): https:\/\/github\.com\/example-owner\/example-dev\/actions\/runs\/4242/], ['none', /No CI run for the push to main/], ['pr-only', /No CI run for the push to main/]] as const) {
      const w = world();
      w.landed('9.8.7');
      refused(w.release(['9.8.7'], { HB_CI: ci }), w, why);
    }
  }, 20_000); // three runs of the script, each fetching the public main

  it('refuses when the notes do not pass the privacy check, or the fingerprints cannot be synced', () => {
    const w = world();
    w.landed('9.8.7');
    refused(w.release(['9.8.7'], { HB_PRIVACY_TEXT: '1' }), w, /release notes did not pass the privacy check/);
    expect(w.privacyLog()).not.toContain('--sync-ci');
    // Incomplete (3: a record it could not read) is said as that, not blamed on the CHANGELOG (HB-0529).
    const incomplete = w.release(['9.8.7'], { HB_PRIVACY_TEXT: '3' });
    refused(incomplete, w, /could not check the release notes in full: it could not read what it names above/);
    expect(incomplete.stderr.trim().split('\n').pop()).not.toContain('CHANGELOG');
    refused(w.release(['9.8.7'], { HB_PRIVACY_TEXT: '2' }), w, /privacy check stopped \(exit 2\)/);
    refused(w.release(['9.8.7'], { HB_PRIVACY_SYNC: '3' }), w, /privacy fingerprints up to date/);
  });

  it('usage: no version, a bad one, an unknown option', () => {
    const w = world();
    expect(w.release([]).status).toBe(2);
    expect(w.release(['9.8.7', '--publish-now']).status).toBe(2);
    w.landed('9.8.7');
    const bad = w.release(['latest']);
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain('"latest" is not a version');
  });
});

describe('scripts/release.sh refuses a commit whose channels.json would put a channel back (audit, 2026-10-20)', () => {
  const channels = (w: ReturnType<typeof world>, stable: string) =>
    writeFileSync(join(w.work, 'channels.json'), `{\n  "stable": "${stable}",\n  "beta": "v9.8.6"\n}\n`);

  it('the public main names a newer release (a promote copied there since): refused, no tag', () => {
    const w = world();
    channels(w, 'v9.8.5'); w.landed('9.8.7');
    // The fast lane, on the public repo only: a commit there whose channels.json says v9.8.6.
    w.git(w.work, 'checkout', '-q', '-b', 'pubside'); channels(w, 'v9.8.6');
    w.git(w.work, 'commit', '-qam', 'Update channels'); w.git(w.work, 'push', '-q', '-f', w.pub, 'pubside:main');
    w.git(w.work, 'checkout', '-q', 'main');
    const r = w.release(['9.8.7']);
    expect(r.status).toBe(1);
    // The commit is origin's main (a rollback landed there): only the fast lane is behind, so
    // the advice is to wait for it, not to release another commit (regression audit, 2026-10-22).
    expect(r.stderr).toContain("says stable → v9.8.5, as origin's main does, but the public repo's main still says v9.8.6");
    expect(r.stderr).toContain("waiting for the publisher's fast lane");
    expect(r.stderr).not.toContain('Release a commit that has the promote in it');
    expect(w.originTag('v9.8.7')).toBe('');
  });

  it("an earlier commit (--commit) behind origin's main, where a promote has landed: refused", () => {
    const w = world();
    channels(w, 'v9.8.5'); const sha = w.landed('9.8.7');
    channels(w, 'v9.8.6'); w.git(w.work, 'commit', '-qam', 'Promote v9.8.6 to stable'); w.git(w.work, 'push', '-q', 'origin', 'main');
    const r = w.release(['9.8.7', '--commit', sha]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("but origin's main says v9.8.6");
    expect(r.stderr).toContain('Release a commit that has the promote in it');
  });

  it('the same or a newer channel than both mains: tagged', () => {
    const w = world();
    channels(w, 'v9.8.6'); w.landed('9.8.7');   // the public main has no channels.json yet
    const r = w.release(['9.8.7']);
    expect(r.status, out(r)).toBe(0);
  });
});

describe('scripts/release.sh refuses a release whose browser image was last refreshed over 14 days ago (HB-0677)', () => {
  const dockerfile = (date: string) => `FROM example\nARG CHROMIUM_REFRESH=${date}\nRUN echo "chromium as of \${CHROMIUM_REFRESH}"\n`;
  const withBrowser = (w: ReturnType<typeof world>, date: string) => {
    mkdirSync(join(w.work, 'docker'), { recursive: true });
    writeFileSync(join(w.work, 'docker', 'Dockerfile.browser'), dockerfile(date));
  };
  const TODAY = { HATCHABOT_RELEASE_TODAY: '2026-11-30' };

  it('15 days old: refused, with what to do, and no tag', () => {
    const w = world();
    withBrowser(w, '2026-11-15');
    w.landed('9.8.7');
    const r = w.release(['9.8.7'], TODAY);
    expect(r.status, out(r)).toBe(1);
    expect(r.stderr).toMatch(/browser was last refreshed on 2026-11-15, over 14 days ago: set CHROMIUM_REFRESH in docker\/Dockerfile\.browser to today/);
    expect(w.originTag('v9.8.7')).toBe('');
  });

  it('14 days old, or of today: tagged', () => {
    const w = world();
    withBrowser(w, '2026-11-16');
    w.landed('9.8.7');
    const r = w.release(['9.8.7'], TODAY);
    expect(r.status, out(r)).toBe(0);
    const t = world();
    withBrowser(t, '2026-11-30');
    t.landed('9.8.7');
    expect(t.release(['9.8.7'], TODAY).status).toBe(0);
  });

  it('a tag already made is not judged by it (--tagged, the public workflow), nor a tree with no browser image', () => {
    const w = world();
    withBrowser(w, '2026-01-01');
    const sha = w.landed('9.8.7');
    w.git(w.work, 'tag', '-a', 'v9.8.7', '-m', 'hatchabot v9.8.7', sha); w.git(w.work, 'push', '-q', 'origin', 'v9.8.7');
    const r = w.run('release-check.sh', ['9.8.7', '--tagged', '--repo', 'example-owner/example'], TODAY);
    expect(r.status, out(r)).toBe(0);
    const none = world();
    none.landed('9.8.7');
    expect(none.release(['9.8.7'], TODAY).status).toBe(0);
  });

  it('the real Dockerfile carries the date, and its RUN uses it (else Docker\'s cache answers with the old Chromium)', () => {
    const real = readFileSync('docker/Dockerfile.browser', 'utf8');
    expect(real).toMatch(/^ARG CHROMIUM_REFRESH=\d{4}-\d{2}-\d{2}$/m);
    expect(real).toMatch(/^RUN .*\$\{CHROMIUM_REFRESH\}/m);
  });
});

describe('scripts/release.sh refuses a version commit whose playbook still says a fix is unreleased (HB-1925)', () => {
  // A made-up area file of the playbook, its one entry's Fixed in on line 8.
  const playbook = (w: ReturnType<typeof world>, fixed: string) => {
    mkdirSync(join(w.work, 'docs', 'troubleshooting'), { recursive: true });
    writeFileSync(join(w.work, 'docs', 'troubleshooting', 'agents.md'),
      `# Troubleshooting: Agents\n\n## Agents\n\n### A fix\n\n- **Check:** the tile says so.\n- **Fixed in:** ${fixed}\n- **Code:** \`src/example.ts\`\n`);
  };

  it('a marker left: refused before CI is asked, naming the line and what to run; no tag', () => {
    const w = world();
    playbook(w, '— (unreleased, HB-0001).');
    w.landed('9.8.7');
    const r = w.release(['9.8.7']);
    expect(r.status, out(r)).toBe(1);
    expect(r.stderr).toContain('docs/troubleshooting/agents.md:8: - **Fixed in:** — (unreleased, HB-0001).');
    expect(r.stderr).toContain('run node scripts/fixed-in.mjs 9.8.7, land it, and release that');
    expect(w.originTag('v9.8.7')).toBe('');
    expect(w.ghLog()).toBe('');
  });

  it('filled by scripts/fixed-in.mjs in the version commit: tagged, the entry naming the release', () => {
    const w = world();
    playbook(w, '— (unreleased, HB-0001).');
    w.git(w.work, 'add', '.'); w.git(w.work, 'commit', '-q', '-m', 'Fix it (HB-0001)');
    const fill = w.bash(['-c', 'node scripts/fixed-in.mjs 9.8.7']);
    expect(fill.status, out(fill)).toBe(0);
    const sha = w.landed('9.8.7');
    const r = w.release(['9.8.7']);
    expect(r.status, out(r)).toBe(0);
    expect(w.originTag('v9.8.7')).toBe(`tag ${sha} hatchabot v9.8.7`);
    expect(w.git(w.work, 'show', 'v9.8.7:docs/troubleshooting/agents.md')).toContain('- **Fixed in:** `v9.8.7` (HB-0001).');
  });

  it('a version commit from before the rule (no scripts/fixed-in.mjs in its tree, as v2.210.0) is tagged, from a checkout that has the rule', () => {
    const w = world();
    const filler = readFileSync(join(w.work, 'scripts', 'fixed-in.mjs'));
    w.git(w.work, 'rm', '-q', 'scripts/fixed-in.mjs');
    playbook(w, '— (unreleased, HB-0001).');
    const old = w.landed('9.8.7');
    // The rule lands after it; the release is cut from the newer checkout with --commit.
    writeFileSync(join(w.work, 'scripts', 'fixed-in.mjs'), filler);
    w.git(w.work, 'add', '.'); w.git(w.work, 'commit', '-q', '-m', 'Name the release in the playbook (HB-1925)'); w.git(w.work, 'push', '-q', 'origin', 'main');
    const r = w.release(['9.8.7', '--commit', old]);
    expect(r.status, out(r)).toBe(0);
    expect(r.stderr).toContain(`${old.slice(0, 9)} is from before the playbook's release markers (it has no scripts/fixed-in.mjs): its "Fixed in" lines are not judged.`);
    expect(w.originTag('v9.8.7')).toBe(`tag ${old} hatchabot v9.8.7`);
  });

  it('a marker the previous release already had is not this one\'s: the next release is tagged with it left, and refused for a new one', () => {
    const w = world();
    playbook(w, '— (unreleased, HB-0001).');
    const first = w.landed('9.8.7');
    // v9.8.7 was tagged with its marker (a release from before the rule).
    w.git(w.work, 'tag', '-a', 'v9.8.7', '-m', 'hatchabot v9.8.7', first); w.git(w.work, 'push', '-q', 'origin', 'v9.8.7');
    const file = join(w.work, 'docs', 'troubleshooting', 'agents.md');
    writeFileSync(file, readFileSync(file, 'utf8') + '\n### Another fix\n\n- **Check:** the list says so.\n- **Fixed in:** — (unreleased, HB-0002).\n- **Code:** `src/other.ts`\n');
    w.landed('9.8.8');
    const refused = w.release(['9.8.8']);
    expect(refused.status, out(refused)).toBe(1);
    expect(refused.stderr).toContain('docs/troubleshooting/agents.md:14: - **Fixed in:** — (unreleased, HB-0002).');
    expect(refused.stderr).not.toContain('agents.md:8:');
    expect(refused.stderr).toContain('1 older one(s), there at v9.8.7 already, left as they are');
    const fill = w.bash(['-c', 'node scripts/fixed-in.mjs 9.8.8']);
    expect(fill.status, out(fill)).toBe(0);
    const sha = w.landed('9.8.8');
    const r = w.release(['9.8.8']);
    expect(r.status, out(r)).toBe(0);
    expect(w.originTag('v9.8.8')).toBe(`tag ${sha} hatchabot v9.8.8`);
    const shipped = w.git(w.work, 'show', 'v9.8.8:docs/troubleshooting/agents.md');
    expect(shipped).toContain('- **Fixed in:** `v9.8.8` (HB-0002).');
    expect(shipped).toContain('- **Fixed in:** — (unreleased, HB-0001).');
  });

  it('a tag already made is not judged by it (--tagged, the public workflow), and a playbook with none passes', () => {
    const w = world();
    playbook(w, '— (HB-0001, pending release)');
    const sha = w.landed('9.8.7');
    w.git(w.work, 'tag', '-a', 'v9.8.7', '-m', 'hatchabot v9.8.7', sha); w.git(w.work, 'push', '-q', 'origin', 'v9.8.7');
    expect(w.run('release-check.sh', ['9.8.7', '--tagged', '--repo', 'example-owner/example']).status).toBe(0);
    const none = world();
    playbook(none, '— (a setting, not a fix)');
    none.landed('9.8.7');
    expect(none.release(['9.8.7']).status).toBe(0);
  });
});

describe('scripts/release.sh stops when publish.toml changed since the last release tag (HB-1492)', () => {
  // The publisher's gate holds a tag to its own copy of publish.toml, which nothing here can read:
  // f9efb686 changed `exclude` in the dev repo alone, and v2.191.0 stayed "incomplete" at the gate
  // until the owner changed the copy. So a publish.toml that is not the newest release tag's stops
  // before the tag, with the file the copy is to be set to.
  const CHANGED = '"publish.toml", "backlog.md", "docs/notes.md"';
  const changePublishToml = (w: ReturnType<typeof world>, exclude = CHANGED) => writeFileSync(join(w.work, 'publish.toml'), PUBLISH_TOML(exclude));
  const noRef = (w: ReturnType<typeof world>) => expect(spawnSync('git', ['-C', w.work, 'for-each-ref', 'refs/hatchabot-copy/'], { encoding: 'utf8' }).stdout).toBe('');

  it('changed since the last tag: exit 4 before anything is changed or pushed, with what changed, the whole file and the flag', () => {
    const w = world();
    changePublishToml(w);
    const sha = w.landed('9.8.7');
    const r = w.release(['9.8.7']);
    expect(r.status, out(r)).toBe(4);
    expect(r.stderr).toContain(`✗ publish.toml at ${sha.slice(0, 9)} has changed since v9.8.6, the last release tag.`);
    expect(r.stderr).toContain("holds v9.8.7 to its own copy of the file (projects/example.toml in cksci/publisher)");
    expect(r.stderr).toContain(`the candidate's publish.toml differs from the publisher's copy`);
    expect(r.stderr).toContain('What changed since v9.8.6:\n    -exclude = ["publish.toml", "backlog.md"]\n    +exclude = ["publish.toml", "backlog.md", "docs/notes.md"]\n');
    expect(r.stderr).toContain(`to exactly this (publish.toml at ${sha.slice(0, 9)}):\n\n` + PUBLISH_TOML(CHANGED).replace(/^/gm, '    ').replace(/ {4}$/, ''));
    expect(r.stderr).toContain('kit preflight example --tag v9.8.7 (the owner runs it');
    expect(r.stderr).toContain('Once the copy matches: scripts/release.sh 9.8.7 --publisher-copy-matches');
    expect(r.stderr).not.toContain('Tagged but not published yet');
    // Nothing changed: no tag here or on origin, the notes not checked, the fingerprints not synced.
    expect(w.originTag('v9.8.7')).toBe('');
    expect(spawnSync('git', ['-C', w.work, 'tag', '-l', 'v9.8.7'], { encoding: 'utf8' }).stdout).toBe('');
    expect(w.privacyLog()).toBe('');
    noRef(w);
  });

  it('--publisher-copy-matches goes on and tags it, saying so; the next release is compared with that tag', () => {
    const w = world();
    changePublishToml(w);
    const sha = w.landed('9.8.7');
    const r = w.release(['9.8.7', '--publisher-copy-matches']);
    expect(r.status, out(r)).toBe(0);
    expect(r.stdout).toContain(`⚠ publish.toml at ${sha.slice(0, 9)} is not v9.8.6's; going on, as the publisher's copy was changed to match it.`);
    expect(w.originTag('v9.8.7')).toBe(`tag ${sha} hatchabot v9.8.7`);
    noRef(w);
    // Compared with v9.8.7, it passes; but v9.8.7 is not published yet and its publish.toml is not
    // v9.8.6's, so a flag given before the copy was changed would hide the mismatch here: it warns.
    const next8 = w.landed('9.8.8');
    const next = w.release(['9.8.8']);
    expect(next.status, out(next)).toBe(0);
    expect(next.stdout).toContain(`⚠ publish.toml at ${next8.slice(0, 9)} is v9.8.7's, but v9.8.7 is not published yet and its publish.toml is not v9.8.6's (the newest published release's). Unless the publisher's copy was changed to match it, v9.8.7 is still waiting at the publisher's gate, and this tag will wait with it: check the publisher's issue for v9.8.7 ("the gate could not finish").`);
    expect(w.originTag('v9.8.8')).not.toBe('');
    noRef(w);
    // Once v9.8.7 is published (the copy did match), not a word.
    w.git(w.work, 'push', '-q', w.pub, 'v9.8.7', 'v9.8.8');
    w.landed('9.8.9');
    const after = w.release(['9.8.9']);
    expect(after.status, out(after)).toBe(0);
    expect(out(after)).not.toContain('publish.toml');
  });

  it('no change since the last tag passes as before, with no word about it', () => {
    const w = world();
    w.landed('9.8.7');
    const r = w.release(['9.8.7']);
    expect(r.status, out(r)).toBe(0);
    expect(out(r)).not.toContain('publish.toml');
    noRef(w);
    // The flag then changes nothing.
    const n = world();
    n.landed('9.8.7');
    const f = n.release(['9.8.7', '--publisher-copy-matches']);
    expect(f.status, out(f)).toBe(0);
    expect(out(f)).not.toContain('publish.toml');
  });

  it('a first release (no release tag on origin to compare with) stops the same way, and the flag goes on', () => {
    const w = world();
    w.git(w.work, 'push', '-q', 'origin', ':refs/tags/v9.8.6');
    w.landed('9.8.7');
    const r = w.release(['9.8.7']);
    expect(r.status, out(r)).toBe(4);
    expect(r.stderr).toContain('✗ No release tag on origin to compare publish.toml with (a first release).');
    expect(r.stderr).toContain('projects/example.toml in cksci/publisher; kit adopt writes both');
    expect(r.stderr).toContain(PUBLISH_TOML().replace(/^/gm, '    ').replace(/ {4}$/, ''));
    expect(w.originTag('v9.8.7')).toBe('');
    const go = w.release(['9.8.7', '--publisher-copy-matches']);
    expect(go.status, out(go)).toBe(0);
    expect(go.stdout).toContain("is not an earlier release tag's; going on");
  });

  it('names the releases tagged but not published yet, which a changed copy would strand (publish kit B-010)', () => {
    const w = world();
    const waiting = w.landed('9.8.7');
    w.git(w.work, 'tag', '-a', 'v9.8.7', '-m', 'hatchabot v9.8.7', waiting); w.git(w.work, 'push', '-q', 'origin', 'v9.8.7');
    changePublishToml(w);
    w.landed('9.8.8');
    const r = w.release(['9.8.8', '--commit', w.git(w.work, 'rev-parse', 'HEAD')]);
    expect(r.status, out(r)).toBe(4);
    expect(r.stderr).toContain('has changed since v9.8.7, the last release tag');
    expect(r.stderr).toContain('Releases tagged but not published yet: v9.8.7.\nEach is gated against the copy as it is when the publisher gets to it');
    expect(r.stderr).toContain('publish kit backlog B-010');
    expect(r.stderr).toContain('A tag the publisher blocked is listed too, though it never publishes either way; one waiting only because its publish.toml is already this new file is rescued by the change, not stranded.');
    expect(r.stderr).not.toContain('Fast-lane tags');
    expect(r.stderr).toMatch(/Once the copy matches: scripts\/release\.sh 9\.8\.8 --commit [0-9a-f]{40} --publisher-copy-matches/);
    expect(r.stderr).toMatch(/kit preflight example --tag v9\.8\.8 --rev [0-9a-f]{40} /);
  });

  it('names the fast-lane tags still to come too: dated after the public main\'s last "Update channels", asking for a file it does not have', () => {
    const w = world();
    const channels = (stable: string) => writeFileSync(join(w.work, 'channels.json'), `{\n  "stable": "${stable}",\n  "beta": "v9.8.5"\n}\n`);
    // One the public main has the file of already (nothing to change there): not listed.
    channels('v9.8.5'); w.git(w.work, 'add', '.'); w.git(w.work, 'commit', '-qm', 'Promote v9.8.5 to stable');
    w.git(w.work, 'push', '-q', 'origin', 'main'); w.git(w.work, 'push', '-q', w.pub, 'HEAD:refs/heads/main');
    w.git(w.work, 'tag', 'channels-20261125T000001Z'); w.git(w.work, 'push', '-q', 'origin', 'channels-20261125T000001Z');
    // One asking for another file: still to come.
    channels('v9.8.6'); w.git(w.work, 'commit', '-qam', 'Promote v9.8.6 to stable');
    w.git(w.work, 'tag', '-a', 'channels-20261125T000002Z', '-m', 'hatchabot channels: stable → v9.8.6'); w.git(w.work, 'push', '-q', 'origin', 'main', 'channels-20261125T000002Z');
    changePublishToml(w);
    w.landed('9.8.7');
    const r = w.release(['9.8.7']);
    expect(r.status, out(r)).toBe(4);
    expect(r.stderr).toContain('Fast-lane tags not published yet: channels-20261125T000002Z.\nEach is gated');
    expect(r.stderr).not.toContain('Releases tagged but not published yet');
    noRef(w);
    // An "Update channels" commit on the public main dated after it: it is done.
    w.git(w.work, 'checkout', '-q', '-b', 'pubside', 'HEAD~2'); channels('v9.8.4');
    w.git(w.work, 'commit', '-qam', 'Update channels', '--date=@4102444800'); w.git(w.work, 'push', '-q', '-f', w.pub, 'pubside:main');
    w.git(w.work, 'checkout', '-q', 'main');
    const done = w.release(['9.8.7']);
    expect(done.status, out(done)).toBe(4);
    expect(done.stderr).not.toContain('Fast-lane tags');
  });

  it('a commit with no publish.toml is refused outright (the gate holds no tag without one), flag or not', () => {
    const w = world();
    rmSync(join(w.work, 'publish.toml'));
    w.landed('9.8.7');
    for (const args of [['9.8.7'], ['9.8.7', '--publisher-copy-matches']]) {
      const r = w.release(args);
      expect(r.status, out(r)).toBe(1);
      expect(r.stderr).toContain('No publish.toml at');
      expect(w.originTag('v9.8.7')).toBe('');
    }
  });
});

describe('scripts/release-check.sh (the public repo\'s release workflow runs it too, --tagged)', () => {
  it('--tagged: the tag on origin names a commit on main; that commit is checked, and CI is not asked without --wait-ci (HB-1640)', () => {
    const w = world();
    const sha = w.landed('9.8.7');
    w.git(w.work, 'tag', '-a', 'v9.8.7', '-m', 'hatchabot v9.8.7', sha); w.git(w.work, 'push', '-q', 'origin', 'v9.8.7');
    w.landed('9.8.8');
    // CI that failed, was cancelled or is still going: not asked, so not a refusal.
    for (const ci of ['failure', 'cancelled', 'running:success']) {
      const r = w.run('release-check.sh', ['9.8.7', '--tagged', '--repo', 'example-owner/example'], { HB_CI: ci });
      expect(r.status, out(r)).toBe(0);
      expect(r.stdout).toBe(`version=9.8.7\ntag=v9.8.7\ncommit=${sha}\nprerelease=false\n`);
      expect(r.stderr).toContain(`✓ v9.8.7: ${sha.slice(0, 9)} is on main, package.json and CHANGELOG say 9.8.7 (CI not asked: --wait-ci asks it)`);
    }
    expect(w.ghLog()).toBe('');
    const none = w.run('release-check.sh', ['9.8.9', '--tagged']);
    expect(none.status).toBe(1);
    expect(none.stderr).toContain('The tag v9.8.9 is not on origin');
    w.git(w.work, 'checkout', '-q', '-b', 'side', sha);
    const side = w.commitVersion('9.9.0');
    w.git(w.work, 'tag', 'v9.9.0', side); w.git(w.work, 'push', '-q', 'origin', 'v9.9.0');
    const off = w.run('release-check.sh', ['9.9.0', '--tagged']);
    expect(off.status).toBe(1);
    expect(off.stderr).toContain('which is not on main');
    expect(w.run('release-check.sh', ['9.8.7', '--tagged', '--commit', sha]).status).toBe(2);
    expect(w.ghLog()).toBe('');
  });

  it.each([['check', 'check'], ['prepare', 'recheck']])('%s asks public CI on every attempt (HB-1640)', (jobName, id) => {
    // The repo has no YAML dependency. Use its job and step boundaries, and accept
    // only a literal run block and simple env mappings at their YAML indentation.
    const workflow = readFileSync('.github/workflows/release.yml', 'utf8');
    const job: string[] = jobsOf(workflow.split('\n')).get(jobName);
    const steps: string[][] = stepsOf(job);
    const matches = steps.filter(([first]) => first === `      - id: ${id}`);
    expect(matches).toHaveLength(1);
    const step = matches[0]!;
    const run = block(step, '        run: |').join('\n');
    expect(run).not.toBe('');
    expect(step.join('\n')).not.toMatch(/^        (if|continue-on-error):/m);
    expect(block(job, '    permissions:')).toContain('actions: read');
    const script = readFileSync('scripts/release-check.sh', 'utf8');
    const appear = Number(/HATCHABOT_CI_APPEAR_SECS:-(\d+)/.exec(script)?.[1]);
    const wait = Number(/HATCHABOT_CI_WAIT_SECS:-(\d+)/.exec(script)?.[1]);
    const minutes = Number(/^    timeout-minutes: (\d+)$/m.exec(job.join('\n'))?.[1]);
    // check waits for CI; prepare only asks, so its own budget is unchanged.
    if (jobName === 'check') expect(minutes * 60).toBeGreaterThan(appear + wait + 300);
    else expect(minutes).toBe(40);
    if (jobName === 'prepare') {
      // The retry's CI check comes first, before any write, and the job checks out nothing.
      expect(steps.indexOf(step)).toBe(0);
      expect(job.join('\n')).not.toContain('actions/checkout');
    }

    const w = world();
    const tag = 'v9.8.7';
    const sha = w.landed('9.8.7');
    w.git(w.work, 'tag', '-a', tag, '-m', tag, sha);
    w.git(w.work, 'push', '-q', 'origin', tag);
    w.landed('9.8.8');
    const values: Record<string, string> = {
      '${{ github.ref_name }}': tag, '${{ github.token }}': 'fixture',
      '${{ needs.check.outputs.version }}': '9.8.7', '${{ needs.check.outputs.tag }}': tag,
      '${{ needs.check.outputs.commit }}': sha, '${{ needs.check.outputs.prerelease }}': 'false',
    };
    const env: Record<string, string> = {};
    const jobEnv = block(job, '    env:');
    for (const line of [...jobEnv, ...block(step, '        env:')]) {
      if (!line.trim() || line.trimStart().startsWith('#')) continue;
      const entry = /^([A-Z_]+): (.+)$/.exec(line);
      if (!entry || !Object.hasOwn(values, entry[2]!)) throw new Error(`Unsupported workflow env: ${line}`);
      env[entry[1]!] = values[entry[2]!]!;
    }
    expect(env).toMatchObject({ TAG: tag, GH_TOKEN: 'fixture' });
    const runnerTemp = join(w.root, 'runner temp');
    mkdirSync(runnerTemp);
    const output = join(runnerTemp, 'step output');
    const attempt = (ci: string) => {
      writeFileSync(output, '');
      return w.bash(['-e', '-c', run], {
        ...pathFree(env), GITHUB_REF: `refs/tags/${tag}`, GITHUB_REPOSITORY: 'example-owner/example',
        RUNNER_TEMP: runnerTemp, GITHUB_OUTPUT: output, HB_CI: ci,
      });
    };
    const ok = attempt('success');
    expect(ok.status, out(ok)).toBe(0);
    expect(readFileSync(output, 'utf8')).toBe(jobName === 'check'
      ? `version=9.8.7\ntag=${tag}\ncommit=${sha}\nprerelease=false\n` : `commit=${sha}\n`);
    if (jobName === 'check') expect(readFileSync(join(runnerTemp, 'notes.md'), 'utf8')).toBe('### Fixed\n- An agent no longer stalls.\n');
    expect(w.ghLog()).toContain(`gh run list --repo example-owner/example --workflow ci.yml --commit ${sha} --event push --branch main --limit 1 `);
    const short = sha.slice(0, 9);
    // check waits for a run still going; prepare refuses one at once.
    const refusals = jobName === 'check' ? [
      ['cancelled', `CI failed on ${short} (cancelled)`],
      ['running:failure', `CI failed on ${short} (failure)`],
      ['none', `No CI run for the push to main of ${short} was confirmed`],
    ] as const : [
      ['cancelled', `CI for ${sha} does not read as passed now (4242 ${sha} completed cancelled)`],
      ['running:success', `CI for ${sha} does not read as passed now (4242 ${sha} in_progress )`],
      ['wrong-commit', `CI for ${sha} does not read as passed now`],
      ['none', `CI for ${sha} does not read as passed now (missing)`],
    ] as const;
    for (const [ci, why] of refusals) {
      const r = attempt(ci);
      expect(r.status, `${ci}: ${out(r)}`).toBe(1);
      expect(r.stderr).toContain(why);
      if (jobName === 'check' && ci === 'running:failure') expect(r.stderr).toContain('still running — waiting for it');
      expect(readFileSync(output, 'utf8')).toBe('');
    }
  });

  it('--tagged --wait-ci asks CI on --repo and fails closed: CI that failed, no run, no answer, no gh, or still going past the wait (HB-1630)', () => {
    const w = world();
    const sha = w.landed('9.8.7');
    w.git(w.work, 'tag', '-a', 'v9.8.7', '-m', 'hatchabot v9.8.7', sha); w.git(w.work, 'push', '-q', 'origin', 'v9.8.7');
    w.landed('9.8.8'); // A green run at today's main cannot vouch for the older tag.
    const tagged = (extra: Record<string, string> = {}) => w.run('release-check.sh', ['9.8.7', '--tagged', '--wait-ci', '--repo', 'example-owner/example'], extra);
    const ok = tagged();
    expect(ok.status, out(ok)).toBe(0);
    expect(ok.stderr).toContain(`✓ v9.8.7: ${sha.slice(0, 9)} is on main, package.json and CHANGELOG say 9.8.7, CI passed on example-owner/example`);
    // The run for that commit's push to main, in the repository the workflow runs in.
    expect(w.ghLog()).toContain(`gh run list --repo example-owner/example --workflow ci.yml --commit ${sha} --event push --branch main --limit 1 `);
    const refused = (r: ReturnType<typeof tagged>, why: string) => { expect(r.status, out(r)).toBe(1); expect(r.stderr).toContain(why); expect(r.stdout).toBe(''); };
    refused(tagged({ HB_CI: 'wrong-commit' }), `Could not verify GitHub's CI answer for ${sha.slice(0, 9)}`);
    const beforePoll = w.ghLog();
    refused(tagged({ HB_CI: 'running:wrong-commit' }), `Could not verify GitHub's CI answer for ${sha.slice(0, 9)}`);
    expect(w.ghLog().slice(beforePoll.length).match(/gh run list/g)).toHaveLength(3);
    // Check what gh actually reported, including both pending polls at the tag.
    const heads = readFileSync(join(w.root, 'reported-heads'), 'utf8').trim().split('\n');
    const wrong = heads[1]!;
    expect(wrong).toMatch(/^[a-f0-9]{40}$/);
    expect(wrong.slice(0, -1)).toBe(sha.slice(0, -1));
    expect(wrong).not.toBe(sha);
    expect(heads).toEqual([sha, wrong, sha, sha, wrong]);
    refused(tagged({ HB_CI: 'no-answer' }), `Could not verify GitHub's CI answer for ${sha.slice(0, 9)}`);
    refused(tagged({ HB_CI: 'no-conclusion' }), `GitHub returned no CI conclusion for ${sha.slice(0, 9)}`);
    refused(tagged({ HB_CI: 'failure' }), `CI failed on ${sha.slice(0, 9)} (failure): https://github.com/example-owner/example/actions/runs/4242`);
    refused(tagged({ HB_CI: 'cancelled' }), 'CI failed on');
    refused(tagged({ HB_CI: 'none' }), `No CI run for the push to main of ${sha.slice(0, 9)}`);
    refused(tagged({ HB_CI: 'pr-only' }), 'No CI run for the push to main');   // a pull request's run is not main's
    refused(tagged({ HB_CI: 'running:success', HATCHABOT_CI_WAIT_SECS: '0' }), 'was confirmed within 0 seconds');
    // gh that cannot answer, and none at all.
    writeFileSync(join(w.root, 'bin', 'gh'), '#!/usr/bin/env bash\necho "HTTP 502" >&2; exit 1\n', { mode: 0o755 });
    refused(tagged(), `Could not ask GitHub about CI for ${sha.slice(0, 9)}`);
    // No gh anywhere on the PATH: node by a link of its own, the system's commands but gh (the real one is never run).
    rmSync(join(w.root, 'bin', 'gh'));
    mkdirSync(join(w.root, 'node-only'));
    symlinkSync(process.execPath, join(w.root, 'node-only', 'node'));
    const PATH = `${pathEntry(join(w.root, 'bin'))}:${pathEntry(join(w.root, 'node-only'))}:${systemPathWithout(join(w.root, 'nogh'), ['gh'])}`;
    refused(tagged({ PATH }), "Can't check CI: the gh command is not installed.");
  });

  it('the command docs/releasing.md gives to check a hand-made dev tag asks the dev repo about the tag\'s own commit, whatever origin\'s address (HB-1630)', () => {
    // Read from the docs, so this is a test of what they say ("How CI gates a release"): a copy
    // held here stayed green when the docs lost --wait-ci, or named no repo.
    const documented = /^scripts\/release-check\.sh X\.Y\.Z (.+)$/m.exec(readFileSync('docs/releasing.md', 'utf8'))?.[1];
    expect(documented, 'docs/releasing.md gives the command on a line of its own').toBeTruthy();
    const args = documented!.trim().split(/\s+/);
    expect(args).toEqual(expect.arrayContaining(['--tagged', '--wait-ci']));
    // The repo it names is the dev repo, as release.sh names it when origin does not say.
    const dev = /HATCHABOT_DEV_SLUG:-([^}]+)\}/.exec(readFileSync('scripts/release.sh', 'utf8'))?.[1];
    expect(dev).toBeTruthy();
    expect(args.includes('--repo') ? args[args.indexOf('--repo') + 1] : 'no --repo').toBe(dev);
    const w = world();
    const sha = w.landed('9.8.7');
    w.git(w.work, 'tag', '-a', 'v9.8.7', '-m', 'hatchabot v9.8.7', sha); w.git(w.work, 'push', '-q', 'origin', 'v9.8.7');
    w.landed('9.8.8'); // main has moved on, and its CI is not the tag's
    // origin by an ssh:// address, which the check cannot read a repo from (with no --repo it
    // asked the public repo); fetched from the local bare repo all the same.
    writeFileSync(join(w.root, 'bin', 'git'), `#!/usr/bin/env bash
[ "$*" = "remote get-url origin" ] && { echo ssh://git@github.com/example-owner/example-dev.git; exit 0; }
exec ${shellWord(systemTool('git'))} "$@"
`, { mode: 0o755 });
    const tagged = (ci: string) => w.run('release-check.sh', ['9.8.7', ...args], { HB_CI: ci });
    const ok = tagged('success');
    expect(ok.status, out(ok)).toBe(0);
    expect(ok.stderr).toContain(`CI passed on ${dev}`);
    expect(w.ghLog()).toContain(`gh run list --repo ${dev} --workflow ci.yml --commit ${sha} --event push --branch main --limit 1 `);
    const failed = tagged('failure');
    expect(failed.status, out(failed)).toBe(1);
    expect(failed.stderr).toContain(`CI failed on ${sha.slice(0, 9)} (failure): https://github.com/${dev}/actions/runs/4242`);
    expect(failed.stdout).toBe('');
  });

  it.each([
    { state: 'first', budget: 1, poll: 0, sleeps: '', requests: 1 },
    { state: 'missing', budget: 3, poll: 2, sleeps: '2\n', requests: 2 },
    { state: 'pending', budget: 3, poll: 2, sleeps: '2\n', requests: 2 },
    { state: 'stalled', budget: 30, poll: 29, sleeps: '29\n', requests: 2 },
    { state: 'stalled-first', budget: 1, poll: 0, sleeps: '', requests: 1 },
    { state: 'missing', budget: 1, poll: 20, sleeps: '1\n', requests: 1 },
  ])('bounds the $state lookup and poll sleeps to $budget seconds (poll $poll)', ({ state, budget, poll, sleeps, requests }) => {
    const w = world();
    const sha = w.landed('9.8.7');
    w.git(w.work, 'tag', 'v9.8.7', sha);
    w.git(w.work, 'push', '-q', 'origin', 'v9.8.7');
    const clock = join(w.root, 'clock');
    writeFileSync(clock, '0');
    writeFileSync(`${clock}.sleeps`, '');
    writeFileSync(join(w.root, 'bin', 'date'), `#!/bin/sh
if [ "$*" = +%s ]; then cat "$HB_CLOCK"; else exec /bin/date "$@"; fi
`, { mode: 0o755 });
    writeFileSync(join(w.root, 'bin', 'sleep'), `#!/bin/sh
echo "$1" >> "$HB_CLOCK.sleeps"
echo $(( $(cat "$HB_CLOCK") + $1 )) > "$HB_CLOCK"
`, { mode: 0o755 });
    const r = w.run('release-check.sh', ['9.8.7', '--tagged', '--wait-ci'], {
      HB_CLOCK: clock, HB_CI: `clock:${state}`, HATCHABOT_DISPATCH_POLL: String(poll),
      HATCHABOT_CI_APPEAR_SECS: String(budget), HATCHABOT_CI_WAIT_SECS: String(budget),
    });
    expect(r.status, out(r)).toBe(1);
    expect(r.stderr).toContain(['first', 'stalled-first', 'missing'].includes(state) ? 'No CI run for the push to main' : 'No CI completion');
    expect(r.stdout).toBe('');
    expect(readFileSync(`${clock}.sleeps`, 'utf8')).toBe(sleeps);
    expect(w.ghLog().match(/gh run list/g)).toHaveLength(requests);
  });

  it('--tagged --wait-ci waits for the run to be listed and to finish (HB-1630)', () => {
    const w = world();
    const sha = w.landed('9.8.7');
    w.git(w.work, 'tag', '-a', 'v9.8.7', '-m', 'hatchabot v9.8.7', sha); w.git(w.work, 'push', '-q', 'origin', 'v9.8.7');
    const late = w.run('release-check.sh', ['9.8.7', '--tagged', '--wait-ci', '--repo', 'example-owner/example'], { HB_CI: 'late:success', HATCHABOT_CI_APPEAR_SECS: '30' });
    expect(late.status, out(late)).toBe(0);
    expect(late.stderr).toContain('No CI run listed yet');
    expect(late.stdout).toContain(`commit=${sha}`);
    const v = world();
    const vsha = v.landed('9.8.7');
    v.git(v.work, 'tag', '-a', 'v9.8.7', '-m', 'hatchabot v9.8.7', vsha); v.git(v.work, 'push', '-q', 'origin', 'v9.8.7');
    const going = v.run('release-check.sh', ['9.8.7', '--tagged', '--wait-ci', '--repo', 'example-owner/example'], { HB_CI: 'running:failure' });
    expect(going.status).toBe(1);
    expect(going.stderr).toContain('still running — waiting for it');
    expect(going.stderr).toContain(`CI failed on ${vsha.slice(0, 9)} (failure)`);
  });

  it('publishes the lower passing tag as latest when the higher tag fails CI (HB-1924)', () => {
    const w = world();
    const tag = 'v9.8.7';
    const sha = w.landed(tag.slice(1));
    const higher = 'v9.10.0';
    w.git(w.work, 'tag', tag, sha);
    w.git(w.work, 'tag', higher, w.landed(higher.slice(1)));
    w.git(w.work, 'push', '-q', 'origin', tag, higher);
    const check = (name: string, ci: string) => w.run('release-check.sh', [name, '--tagged', '--wait-ci'], { HB_CI: ci });
    expect(check(higher, 'failure').stderr).toContain('CI failed on');
    expect(check(tag, 'success').status).toBe(0);

    const jobs = jobsOf(readFileSync('.github/workflows/release.yml', 'utf8').split('\n'));
    const prepare = jobs.get('prepare');
    const publish = jobs.get('publish');
    expect(prepare).not.toContain('    concurrency:');
    for (const operation of ['actions/download-artifact@', 'skopeo copy', 'gh release upload']) {
      expect(prepare.join('\n')).toContain(operation);
      expect(publish.join('\n')).not.toContain(operation);
    }
    expect(block(prepare, '    outputs:')).toContain('draft: ${{ steps.draft.outputs.id }}');
    expect(block(prepare, '    outputs:')).toContain('assets: ${{ steps.draft.outputs.assets }}');
    expect(publish).toContain('          CHECKED_ASSETS: ${{ needs.prepare.outputs.assets }}');
    expect(publish).toContain('    needs: [check, prepare]');
    expect(block(publish, '    permissions:')).toContain('actions: read');
    expect(block(publish, '    env:')).toContain('COMMIT: ${{ needs.check.outputs.commit }}');
    expect(publish).toContain('          RID: ${{ needs.prepare.outputs.draft }}');
    const step = stepsOf(publish).find((lines: string[]) => lines.includes('        id: publish'));
    const run = block(step, '        run: |').join('\n');
    const output = join(w.root, 'outputs'), patch = join(w.root, 'patch');
    const repo = 'example/repo';
    const recheck = stepsOf(prepare).find((lines: string[]) => lines[0] === '      - id: recheck');
    const prewrite = w.bash(['-c', block(recheck, '        run: |').join('\n')], {
      GITHUB_REPOSITORY: repo, COMMIT: sha, GITHUB_OUTPUT: output, HB_CI: 'success',
    });
    expect(prewrite.status, out(prewrite)).toBe(0);
    expect(readFileSync(output, 'utf8')).toBe(`commit=${sha}\n`);

    const gh = join(w.root, 'bin/gh');
    renameSync(gh, gh + '-ci');
    writeFileSync(gh, `#!/usr/bin/env bash
set -euo pipefail
${ghProjection}
case "$1 $2" in
  "run list") echo ci >> "$CALLS"; exec "$0-ci" "$@" ;;
  "api repos/example/repo/releases/12/assets?per_page=100") echo "$ASSETS" | project "$@" ;;
  "release upload") exit 0 ;;
  "api repos/example/repo/releases/12") echo "$DRAFT" | project "$@" ;;
  "api repos/example/repo/git/ref/tags/$TAG") echo "commit $COMMIT" ;;
  "api repos/example/repo/releases?per_page=100")
    [[ " $* " == *" --paginate "* ]] || exit 2
    while IFS= read -r page; do
      echo page >> "$CALLS"
      if [ "$page" = unavailable ]; then exit 1; fi
      printf '%s\n' "$page" | project "$@"
    done <<< "$PAGES" ;;
  "api -X")
    if [ "$3" = POST ]; then echo 12; exit; fi
    echo patch >> "$CALLS"
    echo "$*" > "$PATCH_LOG"
    [ "$REJECT_PATCH" != true ] ;;
  *) exit 2 ;;
esac
`, { mode: 0o755 });
    const release = (tag_name: string, draft = false, prerelease = false) => ({ tag_name, draft, prerelease });
    const calls = join(w.root, 'calls');
    // Execute the real draft checks and pass their asset fingerprint across the job boundary.
    const assetDir = join(w.root, 'assets');
    mkdirSync(assetDir);
    const upload = (name: string, body: string, id: number) => {
      writeFileSync(join(assetDir, name), body);
      return { name, id, size: Buffer.byteLength(body), digest: 'sha256:' + createHash('sha256').update(body).digest('hex') };
    };
    const bundle = upload('hatchabot-fixture', 'bundle', 40);
    const manifest = upload('release-manifest.json', JSON.stringify({ assets: [
      { name: bundle.name, size: bundle.size, sha256: bundle.digest.slice(7) },
    ] }), 41);
    const assets = [manifest, bundle];
    const draft = stepsOf(prepare).find((lines: string[]) => lines.includes('        id: draft'));
    writeFileSync(output, '');
    const prepared = w.bash(['-c', block(draft, '        run: |').join('\n')], {
      GITHUB_REPOSITORY: repo, TAG: tag, COMMIT: sha, PRERELEASE: 'false', RUNNER_TEMP: w.root,
      GITHUB_OUTPUT: output, PAGES: '[]', CALLS: calls, ASSETS: JSON.stringify(assets), DRAFT: '{}',
    });
    expect(prepared.status, out(prepared)).toBe(0);
    const preparedOutputs = readFileSync(output, 'utf8');
    expect(preparedOutputs).toMatch(/^id=12\nassets=[a-f0-9]{64}\n$/);
    const checkedAssets = preparedOutputs.split('assets=')[1]!.trim();
    type Page = ReturnType<typeof release>[] | 'unavailable' | 'invalid API response';
    const attempt = (pages: Page[], expected: boolean | 'refused', options: { candidate?: string; ci?: string; rejectPatch?: boolean; published?: boolean; replacedAsset?: boolean } = {}) => {
      const { candidate = tag, ci = 'success', rejectPatch = false } = options;
      writeFileSync(output, ''); writeFileSync(patch, ''); writeFileSync(calls, '');
      const r = w.bash(['-c', run], {
        GITHUB_REPOSITORY: repo, RID: '12', COMMIT: sha, TAG: candidate, VERSION: candidate.slice(1),
        PRERELEASE: String(candidate.includes('-')), HB_CI: ci, REJECT_PATCH: String(rejectPatch),
        CHECKED_ASSETS: checkedAssets,
        ASSETS: JSON.stringify([bundle, options.replacedAsset ? { ...manifest, id: 42 } : manifest]),
        DRAFT: JSON.stringify(release(candidate, !options.published, candidate.includes('-'))),
        PAGES: pages.map(p => typeof p === 'string' ? p : JSON.stringify(p)).join('\n'),
        PATCH_LOG: patch, CALLS: calls, GITHUB_OUTPUT: output,
      });
      if (expected === 'refused') {
        expect(r.status).not.toBe(0);
        expect(readFileSync(output, 'utf8')).toBe('');
        if (rejectPatch) expect(readFileSync(patch, 'utf8')).toContain('-X PATCH repos/example/repo/releases/12');
        else expect(readFileSync(patch, 'utf8')).toBe('');
        if (ci !== 'success') expect(r.stderr).toContain(`CI for ${sha} does not read as passed now`);
      } else {
        expect(r.status, out(r)).toBe(0);
        expect(readFileSync(patch, 'utf8')).toContain(`-X PATCH repos/example/repo/releases/12 -F draft=false -f make_latest=${expected} `);
        expect(readFileSync(output, 'utf8')).toBe(`latest=${expected}\n`);
      }
      return readFileSync(calls, 'utf8').trim().split('\n');
    };
    const published = [release('v9.8.6'), release(tag, true), release('v10.0.0', false, true)];
    attempt([published], true);
    attempt([[release(higher, true)], published], true);
    expect(attempt([[release(higher)], published], false)).toEqual(['page', 'page', 'ci', 'patch']);
    expect(w.ghLog()).toContain(`gh run list --repo ${repo} --workflow ci.yml --commit ${sha} --event push --branch main --limit 1 --json headSha,status,conclusion`);
    attempt([[]], false, { candidate: 'v10.1.0-rc.1' });
    attempt(['invalid API response'], 'refused');
    expect(attempt([published, 'unavailable'], 'refused')).toEqual(['page', 'page']);
    attempt([published], 'refused', { rejectPatch: true });
    attempt([published], 'refused', { published: true });
    attempt([published], 'refused', { replacedAsset: true });
    for (const ci of ['failure', 'wrong-commit', 'none', 'running:success']) {
      expect(attempt([published], 'refused', { ci })).toEqual(['page', 'ci']);
    }
    expect(block(publish, '    concurrency:')).toEqual(['group: release-publication', 'queue: max']);
    expect(block(publish, '    outputs:')).toContain('latest: ${{ steps.publish.outputs.latest }}');
    expect(jobs.get('latest')).toContain("    if: ${{ needs.publish.outputs.latest == 'true' }}");
  });

  it('prints the checked version and identifies a pre-release', () => {
    const w = world();
    const sha = w.landed('9.8.7');
    const r = w.run('release-check.sh', ['9.8.7', '--repo', 'example-owner/example']);
    expect(r.status, out(r)).toBe(0);
    expect(r.stdout).toBe(`version=9.8.7\ntag=v9.8.7\ncommit=${sha}\nprerelease=false\n`);
    const pre = world();
    pre.landed('9.9.0-rc.1');
    const p = pre.run('release-check.sh', ['9.9.0-rc.1']);
    expect(p.status, out(p)).toBe(0);
    expect(p.stdout).toContain('prerelease=true');
  });

  // Audit, 2026-10-22 (A04).
  it("release.sh tags no pre-release (the publisher publishes X.Y.Z only); release.yml takes the versions release-check.sh takes", () => {
    const w = world();
    w.landed('9.9.0-rc.1');
    const r = w.release(['9.9.0-rc.1']);
    expect(r.status, out(r)).toBe(2);
    expect(r.stderr).toContain('is a pre-release');
    expect(w.originTag('v9.9.0-rc.1')).toBe('');
    const re = /\[\[ "\$GITHUB_REF" =~ (\S+) \]\]/.exec(readFileSync('.github/workflows/release.yml', 'utf8'))![1]!;
    const takes = (ref: string) => spawnSync('bash', ['-c', '[[ "$1" =~ $2 ]]', '_', ref, re]).status === 0;
    for (const v of ['9.8.7', '9.9.0-rc.1']) {
      expect(takes(`refs/tags/v${v}`), v).toBe(true);
      expect(w.run('release-check.sh', [v, '--tagged']).stderr).not.toContain('is not a version');
    }
    for (const bad of ['refs/tags/v9.9', 'refs/tags/v9.9.0-', 'refs/tags/channels-20261022T000000Z', 'refs/heads/v9.9.0']) expect(takes(bad), bad).toBe(false);
  });

  it('a commit on main may be named; one off main is refused', () => {
    const w = world();
    const old = w.landed('9.8.7');
    w.landed('9.8.8');
    const r = w.run('release-check.sh', ['9.8.7', '--commit', old]);
    expect(r.status, out(r)).toBe(0);
    expect(r.stdout).toContain(`commit=${old}`);
    w.git(w.work, 'checkout', '-q', '-b', 'side', old);
    const side = w.commitVersion('9.8.9');
    w.git(w.work, 'push', '-q', 'origin', 'side');
    const off = w.run('release-check.sh', ['9.8.9', '--commit', side]);
    expect(off.status).toBe(1);
    expect(off.stderr).toContain('is not on main');
  });

  it('without --wait-ci a pending run is refused on the first lookup', () => {
    const w = world();
    w.landed('9.8.7');
    const r = w.run('release-check.sh', ['9.8.7'], { HB_CI: 'running:success' });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('is still running');
    expect(w.ghLog().trim().split('\n')).toHaveLength(1);
    expect(r.stdout).toBe('');
  });

  it('--notes writes the CHANGELOG section alone', () => {
    const w = world();
    w.landed('9.8.7', CHANGELOG('9.8.7', '### Added\n- A thing.\n\n### Fixed\n- Another.\n'));
    const notes = join(w.root, 'notes.md');
    const r = w.run('release-check.sh', ['9.8.7', '--notes', notes]);
    expect(r.status, out(r)).toBe(0);
    expect(readFileSync(notes, 'utf8')).toBe('### Added\n- A thing.\n\n### Fixed\n- Another.\n');
  });

  it('--notes stops at the next heading of its level, so the CHANGELOG\'s "## Older versions" foot is no version\'s notes (HB-1632)', () => {
    const w = world();
    // The oldest version kept is the one released: the foot follows it.
    w.landed('9.8.7', '# Changelog\n\n## [9.8.7] — 2026-10-10\n\n### Fixed\n- An agent no longer stalls.\n\n## Older versions\n\nEarlier releases are in `docs/changelog/`:\n\n- [1.x](docs/changelog/1.x.md)\n');
    const notes = join(w.root, 'notes.md');
    const r = w.run('release-check.sh', ['9.8.7', '--notes', notes]);
    expect(r.status, out(r)).toBe(0);
    expect(readFileSync(notes, 'utf8')).toBe('### Fixed\n- An agent no longer stalls.\n');
  });

  it('reads a CHANGELOG far bigger than a pipe buffer (the first dry run ended silently, exit 141)', () => {
    const w = world();
    const older = Array.from({ length: 6000 }, (_, i) => `## [1.0.${i}] — 2026-01-01\n\n- An older change, number ${i}.\n`).join('\n');
    w.landed('9.8.7', CHANGELOG('9.8.7') + older);
    const notes = join(w.root, 'notes.md');
    const r = w.run('release-check.sh', ['9.8.7', '--notes', notes]);
    expect(r.status, out(r)).toBe(0);
    expect(readFileSync(notes, 'utf8')).toBe('### Fixed\n- An agent no longer stalls.\n');
  });
});

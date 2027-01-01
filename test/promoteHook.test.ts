import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathEntry, readerHome, scriptEnv, shellWord, systemPathWithout } from './helpers/scriptEnv.js';

// Every test here runs a real shell script (git, bash, a fake gh) in a sandbox. On the self-hosted
// runner CI shares the machine with other work, and vitest's 5 s was not enough under load (2026-10-23).
vi.setConfig({ testTimeout: 30_000 });

/**
 * scripts/promote-hook.sh, what `house promote` runs before it moves a
 * channel (house.toml), in a sandbox: a throwaway repo with a local bare
 * "origin" (the dev repo) and "public" (the public repo, which has the
 * published tags), a temp HOME, hooks off, and stand-ins for gh and, in most
 * tests, for the live tests' register. Moving the channel, landing it and
 * tagging it are house's own and are tested there; CI has no `house`.
 */
const HOOK = readFileSync('scripts/promote-hook.sh', 'utf8');
/** The hook's own words about itself, up to its first command. */
const HEADER = HOOK.slice(0, HOOK.indexOf('\nset -euo pipefail\n'));
/** The trailers it reads: each `why <key>` in its code. */
const KEYS = [...new Set([...HOOK.replace(/^\s*#.*$/gm, '').matchAll(/\$\(why ([A-Za-z-]+)\)/g)].map((m) => m[1]!))].sort();

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

/** The system's commands without gh and node, so that this machine's never answer for the fixture's. */
let shared: string, system: string;
beforeAll(() => { shared = readerHome('hb-promote-system-'); system = systemPathWithout(join(shared, 'system'), ['gh', 'house', 'node']); });
afterAll(() => rmSync(shared, { recursive: true, force: true }));

/** A made-up project's publish.toml, as the publish kit writes it. */
const publishToml = (exclude = '"publish.toml"') => `name = "example"\npublic = "example-owner/example"\nprivate = "example-owner/example-dev"\nmode = "squash"\nexclude = [${exclude}]\n`;
const channelsJson = (stable: string, beta: string) => `{\n  "stable": "${stable}",\n  "beta": "${beta}"\n}\n`;

/** What house tells the hook; undefined is a variable that is not set. */
interface Told { channel?: string; version?: string; back?: string; trailers?: string[] }

/**
 * The world's main has v1.0.0 and v1.1.0, both published, and both channels at v1.0.0.
 *
 * gh answers from HB_RELEASE, the tag's release page ("ok" by default: published, with the manifest;
 * "none": gh fails; "draft"; "nomanifest"; anything else is printed as it is), and from HB_CI, the
 * dev repo's run ("success" by default; "failure"; "running:success" and "running:failure": still
 * going the first time, then finished so; "running": never finishes; "vanishes": listed once;
 * "none"; "pr-only": a passing pull request's run and none for the push to main; "broken": gh
 * fails). HB_PUBLIC_CI is the public repo's run, when it differs from "success". `gh run watch`
 * answers as it does for a fine-grained token: HTTP 403 (audit #036). The stand-in for the live
 * tests' register exits with HB_LIVE. What each was asked is in asked(), in order.
 */
function world() {
  const root = readerHome('hb-promote-'); dirs.push(root);
  const home = join(root, 'home'), bin = join(root, 'bin'), log = join(root, 'asked.log'), listed = join(root, 'listed');
  mkdirSync(home); mkdirSync(bin);
  writeFileSync(log, '');
  symlinkSync(process.execPath, join(bin, 'node'));
  writeFileSync(join(bin, 'gh'), `#!/usr/bin/env bash
echo "gh $*" >> ${shellWord(log)}
case "$1 $2" in
  "release view")
    case "\${HB_RELEASE:-ok}" in ok) echo "false true" ;; draft) echo "true true" ;; nomanifest) echo "false false" ;; none) echo "release not found" >&2; exit 1 ;; *) echo "$HB_RELEASE" ;; esac ;;
  "run list")
    ci="\${HB_CI:-success}"
    case "$*" in *"--repo example-owner/example "*) ci="\${HB_PUBLIC_CI:-success}" ;; esac
    first=1; [ ! -f ${shellWord(listed)} ] || first=; touch ${shellWord(listed)}
    case "$ci" in
      none) ;;
      broken) echo "HTTP 502" >&2; exit 1 ;;
      pr-only) case "$*" in *"--event push --branch main"*) ;; *) echo "4243 completed success" ;; esac ;;
      running) echo "4242 in_progress " ;;
      hiccup) if [ -n "$first" ]; then echo "4242 in_progress "; elif [ ! -f ${shellWord(`${listed}.2`)} ]; then touch ${shellWord(`${listed}.2`)}; echo "HTTP 502" >&2; exit 1; else echo "4242 completed success"; fi ;;
      vanishes) [ -z "$first" ] || echo "4242 in_progress " ;;
      running:*) if [ -n "$first" ]; then echo "4242 in_progress "; else echo "4242 completed \${ci#running:}"; fi ;;
      *) echo "4242 completed $ci" ;;
    esac ;;
  "api repos/example-owner/example/commits/v"*) [ -z "\${HB_NO_COMMIT:-}" ] || { echo "HTTP 502" >&2; exit 1; }; ${shellWord(join(system, 'git'))} --git-dir ${shellWord(join(root, 'public.git'))} rev-parse "refs/tags/\${2##*/}^{commit}" ;;
  "run watch") echo "HTTP 403: Resource not accessible by personal access token" >&2; exit 1 ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  const path = `${pathEntry(bin)}:${system}`;
  const env = (extra: Record<string, string> = {}) => scriptEnv(home, path, { TMPDIR: root, HATCHABOT_DISPATCH_POLL: '0', ...extra });
  const git = (cwd: string, ...args: string[]) => {
    const r = spawnSync('git', args, { cwd, env: env(), encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  const origin = join(root, 'origin.git'), pub = join(root, 'public.git'), work = join(root, 'work');
  for (const bare of [origin, pub]) git(root, 'init', '-q', '--bare', '-b', 'main', bare);
  mkdirSync(join(work, 'scripts'), { recursive: true });
  git(work, 'init', '-q', '-b', 'main');
  git(work, 'remote', 'add', 'origin', origin);
  git(work, 'remote', 'add', '--no-tags', 'public', pub);
  const put = (file: string, text: string) => { mkdirSync(dirname(join(work, file)), { recursive: true }); writeFileSync(join(work, file), text); };
  /** A change landed on the dev repo's main; its commit. */
  const land = (files: Record<string, string | null>, message = 'A made-up change') => {
    for (const [file, text] of Object.entries(files)) { if (text === null) rmSync(join(work, file)); else put(file, text); }
    git(work, 'add', '-A'); git(work, 'commit', '-q', '--allow-empty', '-m', message); git(work, 'push', '-q', 'origin', 'main');
    return git(work, 'rev-parse', 'HEAD');
  };
  /** A release: an annotated tag on main's newest commit, which the publisher has published. */
  const release = (tag: string, files: Record<string, string> = {}) => {
    const commit = land(files, `Release ${tag}`);
    git(work, 'tag', '-a', tag, '-m', `release ${tag}`);
    git(work, 'push', '-q', 'origin', tag); git(work, 'push', '-q', 'public', tag);
    return commit;
  };
  release('v1.0.0', {
    'scripts/promote-hook.sh': HOOK,
    'scripts/publisher-copy.sh': readFileSync('scripts/publisher-copy.sh', 'utf8'),
    'scripts/live.mjs': `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(log)}, \`live \${process.argv.slice(2).join(' ')}\\n\`);\nprocess.exit(Number(process.env.HB_LIVE || 0));\n`,
    'channels.json': channelsJson('v1.0.0', 'v1.0.0'),
    'publish.toml': publishToml(),
  });
  const tagged = release('v1.1.0');
  /** Both channels where a test needs them, on main. */
  const at = (stable: string, beta: string) => land({ 'channels.json': channelsJson(stable, beta) }, 'Promote');
  /** What a hook may not change, whatever it answers. */
  const state = () => ({
    origin: git(origin, 'for-each-ref'), public: git(pub, 'for-each-ref'),
    head: git(work, 'rev-parse', 'HEAD'), branch: git(work, 'symbolic-ref', 'HEAD'),
    channels: existsSync(join(work, 'channels.json')) && readFileSync(join(work, 'channels.json'), 'utf8'),
    status: git(work, 'status', '--porcelain'), ownRefs: git(work, 'for-each-ref', 'refs/hatchabot-copy/'),
  });
  /** Runs the hook as house does, and holds it to changing nothing: a refusal and a pass alike. */
  const hook = (told: Told = {}, extra: Record<string, string> = {}) => {
    const { channel, version, back, trailers } = { channel: 'stable', version: 'v1.1.0', back: '', trailers: [], ...told };
    const vars = { HOUSE_PROMOTE_CHANNEL: channel, HOUSE_PROMOTE_VERSION: version, HOUSE_PROMOTE_BACK: back, HOUSE_PROMOTE_TRAILERS: trailers?.join('\n') };
    const before = state();
    writeFileSync(log, ''); for (const f of [listed, `${listed}.2`]) rmSync(f, { force: true });
    const r = spawnSync('bash', ['scripts/promote-hook.sh'], {
      cwd: work, timeout: 25_000, encoding: 'utf8',
      env: env({ ...Object.fromEntries(Object.entries(vars).filter((v): v is [string, string] => v[1] !== undefined)), ...extra }),
    });
    expect(state(), 'the hook changed something').toEqual(before);
    return { status: r.status, stdout: r.stdout, stderr: r.stderr, all: r.stdout + r.stderr };
  };
  /** The hook, which must go on. */
  const goesOn = (...args: Parameters<typeof hook>) => { const r = hook(...args); expect(r.status, r.all).toBe(0); return r; };
  /** The hook, which must refuse with this exit code, in words on stderr. */
  const refuses = (code: number, ...args: Parameters<typeof hook>) => { const r = hook(...args); expect(r.status, r.all).toBe(code); expect(r.stderr).toMatch(/^✗ /m); return r; };
  /** A git ahead of the real one that fails for calls matching `pattern` (a shell pattern), or answers them. */
  const gitFor = (pattern: string, answer = 'echo "fatal: could not read from remote" >&2; exit 128') =>
    writeFileSync(join(bin, 'git'), `#!/usr/bin/env bash\ncase "$*" in ${pattern}) ${answer} ;; esac\nexec ${shellWord(join(system, 'git'))} "$@"\n`, { mode: 0o755 });
  /** What gh and the live tests' register were asked, in order. */
  const asked = () => readFileSync(log, 'utf8').split('\n').filter(Boolean);
  /** The same in a word each: "release", "live", "ci", "public ci". */
  const askedOf = () => asked().filter((l) => !l.startsWith('gh api ')).map((l) => (l.startsWith('live ') ? 'live' : l.startsWith('gh release view') ? 'release' : l.includes('--repo example-owner/example ') ? 'public ci' : 'ci'));
  return { root, bin, origin, pub, work, tagged, git, land, release, at, hook, goesOn, refuses, gitFor, asked, askedOf };
}

describe('scripts/promote-hook.sh is told what house promotes', () => {
  it('goes on when nothing is wrong, having asked the release page, the live tests, then CI, all of the tagged commit', () => {
    const w = world();
    const r = w.goesOn();
    expect(r.stderr).toBe('');
    expect(r.stdout).toBe('✓ CI passed on v1.1.0\n✓ CI passed on example-owner/example too\n' +
      '• Once house has tagged it, the publisher copies channels.json to example-owner/example on its next run, and promote-images.yml there moves the runtime image. Its runs come hours apart; to go sooner: gh workflow run publish.yml -R cksci/publisher\n');
    const run = (repo: string) => expect.stringContaining(`gh run list --repo ${repo} --workflow ci.yml --commit ${w.tagged} --event push --branch main `);
    expect(w.asked()).toEqual([expect.stringContaining('gh release view v1.1.0 --repo example-owner/example --json isDraft,assets '), 'live gate v1.1.0', run('cksci/hatchabot-dev'),
      'gh api repos/example-owner/example/commits/v1.1.0 --jq .sha', run('example-owner/example')]);
  });

  it.each(['channel', 'version', 'back', 'trailers'] as const)('without the %s: refused, saying what runs it', (name) => {
    const w = world();
    const r = w.refuses(1, { [name]: undefined });
    expect(r.stderr).toContain(`HOUSE_PROMOTE_${name.toUpperCase()} is not set`);
    expect(r.stderr).toContain('house promote runs this (house.toml)');
    // Empty, a channel and a version are missing too; --back and the trailers are often empty.
    if (name === 'channel' || name === 'version') expect(w.refuses(1, { [name]: '' }).stderr).toContain(`HOUSE_PROMOTE_${name.toUpperCase()} is not set`);
    expect(w.asked()).toEqual([]);
  });

  it('a channel it does not know, and a channels.json that does not name both: refused', () => {
    const w = world();
    expect(w.refuses(1, { channel: 'latest' }).stderr).toContain('The channel must be stable or beta, not "latest".');
    w.land({ 'channels.json': '{\n  "stable": "v1.0.0"\n}\n' });
    expect(w.refuses(1).stderr).toContain('channels.json on main does not name both channels.');
    expect(w.asked()).toEqual([]);
  });

  it("a caller's CDPATH takes it to no other checkout, and a clone that prunes keeps the tags it made itself", () => {
    const w = world(), other = world();
    w.git(w.work, 'config', 'fetch.prune', 'true'); w.git(w.work, 'tag', 'my-own-mark');
    w.refuses(1, {}, { CDPATH: other.work, HB_LIVE: '1' });
    expect([w.askedOf(), other.askedOf()]).toEqual([['release', 'live'], []]);
    expect(w.git(w.work, 'tag', '-l', 'my-own-mark')).toBe('my-own-mark');
  });

  it('run from another folder it still reads its own repository', () => {
    const w = world();
    const elsewhere = join(w.root, 'elsewhere'); mkdirSync(elsewhere);
    const r = spawnSync('bash', [join(w.work, 'scripts', 'promote-hook.sh')], {
      cwd: elsewhere, encoding: 'utf8',
      env: scriptEnv(join(w.root, 'home'), `${pathEntry(w.bin)}:${system}`, { HOUSE_PROMOTE_CHANNEL: 'stable', HOUSE_PROMOTE_VERSION: 'v1.1.0', HOUSE_PROMOTE_BACK: '', HOUSE_PROMOTE_TRAILERS: '' }),
    });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('✓ CI passed on v1.1.0');
  });
});

describe('scripts/promote-hook.sh works out what moves, as house does', () => {
  const skipped = { trailers: ['Skip-CI: GitHub is away', 'Skip-Live-Tests: the runner is away'] };

  it('stable past beta takes beta along: a skipped check is said of both', () => {
    const w = world();
    const r = w.goesOn(skipped);
    expect(r.stdout).toContain('⚠ stable and beta → v1.1.0: the live tests are not checked. Why: the runner is away\n');
    expect(r.stdout).toContain('⚠ stable and beta → v1.1.0: CI is not checked. Why: GitHub is away\n');
    expect(w.askedOf()).toEqual(['release']);
  });

  it('beta alone, stable up to where beta is, or a first promote with no channels.json: named as it moves', () => {
    const w = world();
    expect(w.goesOn({ ...skipped, channel: 'beta' }).stdout).toContain('⚠ beta → v1.1.0: CI is not checked.');
    w.at('v1.0.0', 'v1.1.0');
    expect(w.goesOn(skipped).stdout).toContain('⚠ stable → v1.1.0: CI is not checked.');
    w.land({ 'channels.json': null });
    expect(w.goesOn({ ...skipped, channel: 'beta' }).stdout).toContain('⚠ stable and beta → v1.1.0: CI is not checked.');
    w.goesOn();
    expect(w.askedOf()).toEqual(['release', 'live', 'ci', 'public ci']);
  });

  it('v1.10.0 is above v1.9.0: forward, so CI and the live tests are asked and no reason is', () => {
    const w = world();
    w.release('v1.9.0'); w.release('v1.10.0'); w.at('v1.9.0', 'v1.9.0');
    w.goesOn({ version: 'v1.10.0' });
    expect(w.askedOf()).toEqual(['release', 'live', 'ci', 'public ci']);
    w.at('v1.10.0', 'v1.10.0');
    expect(w.refuses(1, { version: 'v1.9.0', back: 'yes' }).stderr).toContain('This moves stable from v1.10.0 back to v1.9.0.');
  });
});

describe('scripts/promote-hook.sh and a move back', () => {
  const back = { version: 'v1.0.0', back: 'yes' };

  it('without a reason: refused before anything is asked of GitHub, with the command that gives one', () => {
    const w = world();
    w.at('v1.1.0', 'v1.1.0');
    expect(w.refuses(1, back).stderr).toBe('✗ This moves stable from v1.1.0 back to v1.0.0. Say why, and it is kept in the promote commit\'s message: ' +
      "house promote stable v1.0.0 --back --trailer 'Rollback-Reason: <why>'\n");
    expect(w.asked()).toEqual([]);
    // The reasons for skipping a check are not a reason for going back.
    w.refuses(1, { ...back, trailers: ['Skip-CI: v1.1.0 loses replies', 'Skip-Live-Tests: v1.1.0 loses replies'] });
    expect(w.asked()).toEqual([]);
  });

  it('with a reason: asks the release page, and neither CI nor the live tests', () => {
    const w = world();
    w.at('v1.1.0', 'v1.1.0');
    const r = w.goesOn({ ...back, trailers: ['Rollback-Reason: v1.1.0 loses replies'] }, { HB_CI: 'failure', HB_LIVE: '1' });
    expect(r.stdout).toContain('• Moves stable from v1.1.0 back to v1.0.0. Why: v1.1.0 loses replies\n');
    expect(r.stdout).not.toContain('CI');
    expect(w.askedOf()).toEqual(['release']);
    // A release nobody can get is no way back.
    expect(w.refuses(1, { ...back, trailers: ['Rollback-Reason: v1.1.0 loses replies'] }, { HB_RELEASE: 'none' }).stderr).toContain('v1.0.0 has no GitHub release');
  });

  it('publish.toml is asked of a move back too, and the command it offers goes back', () => {
    const w = world();
    w.at('v1.1.0', 'v1.1.0'); w.land({ 'publish.toml': publishToml('"publish.toml", "docs/notes.md"') });
    expect(w.refuses(4, { ...back, trailers: ['Rollback-Reason: v1.1.0 loses replies'] }).stderr).toContain("house promote stable v1.0.0 --back --trailer 'Rollback-Reason: v1.1.0 loses replies' --trailer 'Publisher-Copy-Matches: <why>'");
  });

  it('each refusal offers the command as it was given and one trailer more, so following them gets through, quotes and all', () => {
    const w = world();
    w.at('v1.0.0', 'v1.0.0'); w.land({ 'publish.toml': publishToml('"publish.toml", "docs/notes.md"') });
    const env = { HB_CI: 'failure', HB_LIVE: '1' };
    const trailers = ["Co-Authored-By: It's Someone <someone@example.com>"];
    for (const key of ['Publisher-Copy-Matches', 'Skip-Live-Tests', 'Skip-CI']) {
      const offered = /house promote stable v1\.1\.0 --trailer .*: <why>'/.exec(w.hook({ trailers }, env).stderr)![0];
      // As a shell reads it, with the words put in.
      const words = spawnSync('bash', ['-c', `printf '%s\\n' ${offered.replace('<why>', "a made-up reason, the runner'\\''s")}`], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean);
      trailers.push(`${key}: a made-up reason, the runner's`);
      expect(words).toEqual(['house', 'promote', 'stable', 'v1.1.0', ...trailers.flatMap((x) => ['--trailer', x])]);
    }
    w.goesOn({ trailers }, env);
  });

  it('stable back while beta, behind it, comes forward: a reason for the one, CI and the live tests for the other', () => {
    const w = world();
    w.release('v1.2.0'); w.at('v1.2.0', 'v1.0.0');
    expect(w.refuses(1, { back: 'yes' }).stderr).toContain('This moves stable from v1.2.0 back to v1.1.0.');
    const why = ['Rollback-Reason: v1.2.0 loses replies'];
    w.goesOn({ back: 'yes', trailers: why });
    expect(w.askedOf()).toEqual(['release', 'live', 'ci', 'public ci']);
    w.refuses(1, { back: 'yes', trailers: why }, { HB_LIVE: '1' });
    const r = w.goesOn({ back: 'yes', trailers: [...why, 'Skip-CI: GitHub is away'] }, { HB_CI: 'failure' });
    expect(r.stdout).toContain('⚠ beta → v1.1.0: CI is not checked. Why: GitHub is away');
  });
});

describe("scripts/promote-hook.sh asks for the release's page", () => {
  it.each([
    ['none', 'v1.1.0 has no GitHub release on example-owner/example yet (or GitHub did not answer)'],
    ['draft', "v1.1.0's release on example-owner/example is still a draft"],
    ['nomanifest', "v1.1.0's release on example-owner/example has no release-manifest.json"],
    ['something new', "Could not read v1.1.0's release on example-owner/example (gh answered: something new)."],
  ])('%s: refused before the live tests and CI, whatever is skipped', (page, said) => {
    const w = world();
    expect(w.refuses(1, { trailers: KEYS.map((k) => `${k}: a made-up reason`) }, { HB_RELEASE: page }).stderr).toContain(said);
    expect(w.askedOf()).toEqual(['release']);
  });

  it('no gh to ask with, or no public repo in publish.toml: refused', () => {
    const w = world();
    rmSync(join(w.bin, 'gh'));
    expect(w.refuses(1).stderr).toContain("Can't check v1.1.0's release: the gh command is not installed.");
    const v = world();
    v.land({ 'publish.toml': 'name = "example"\n' });
    expect(v.refuses(1).stderr).toContain("publish.toml names no public repo, so v1.1.0's release cannot be looked at.");
    expect(v.asked()).toEqual([]);
  });
});

describe('scripts/promote-hook.sh asks CI (it was red for eight days unseen, 2026-10-06)', () => {
  it('failed: refused, naming the run', () => {
    const r = world().refuses(1, {}, { HB_CI: 'failure' });
    expect(r.stderr).toContain('CI failed on v1.1.0 (failure): https://github.com/cksci/hatchabot-dev/actions/runs/4242.');
    expect(r.stderr).toContain("Run it again, or go on without this check: house promote stable v1.1.0 --trailer 'Skip-CI: <why>'. Nothing changed.");
  });

  it('still running: waits for it, then goes by the result, through the listing and not `gh run watch`, which a fine-grained token cannot read (audit #036)', () => {
    const w = world();
    const r = w.goesOn({}, { HB_CI: 'running:success' });
    expect(r.stdout.match(/CI for v1\.1\.0 is still running: waiting for it…/g)).toHaveLength(1);
    expect(r.stdout).toContain('✓ CI passed on v1.1.0');
    expect(w.askedOf()).toEqual(['release', 'live', 'ci', 'ci', 'public ci']);
    expect(w.asked().join('\n')).not.toContain('run watch');
    expect(w.refuses(1, {}, { HB_CI: 'running:failure' }).stderr).toContain('CI failed on v1.1.0 (failure)');
  });

  it('one read that fails while it waits does not end the wait', () => {
    const w = world();
    expect(w.goesOn({}, { HB_CI: 'hiccup' }).stdout).toContain('✓ CI passed on v1.1.0');
    expect(w.askedOf()).toEqual(['release', 'live', 'ci', 'ci', 'ci', 'public ci']);
  });

  it('never finishing: refused at the end of the wait, said as still running and not as failed', () => {
    const r = world().refuses(1, {}, { HB_CI: 'running', HATCHABOT_CI_WAIT_SECS: '0' });
    expect(r.stderr).toContain('CI for v1.1.0 is still running after 0 min: https://github.com/cksci/hatchabot-dev/actions/runs/4242. Promote once it has passed.');
    expect(r.stderr).not.toContain('CI failed');
  });

  it("no run, only a pull request's run, a run no longer listed, or gh failing: refused, never taken for a pass", () => {
    const w = world();
    for (const none of ['none', 'pr-only']) expect(w.refuses(1, {}, { HB_CI: none }).stderr, none).toContain(`✗ No CI run for v1.1.0 (${w.tagged.slice(0, 9)}): was it pushed to main? Run it again, or go on without this check:`);
    expect(w.refuses(1, {}, { HB_CI: 'vanishes' }).stderr).toContain('CI run 4242 is no longer listed.');
    expect(w.refuses(1, {}, { HB_CI: 'broken' }).stderr).toContain('Could not ask GitHub about CI for v1.1.0. Run it again, or go on without this check:');
  });

  it('asks the repository origin names', () => {
    const w = world();
    w.gitFor('"remote get-url origin"', 'echo git@github.com:example-owner/example-dev.git; exit 0');
    w.goesOn();
    expect(w.asked()[2]).toContain('gh run list --repo example-owner/example-dev ');
  });

  it("the public repo's CI, on its own commit: one that failed stops it (HB-0389), anything else is said (HB-0379)", () => {
    const w = world();
    // The public repo's commit of a release is not the dev repo's.
    const other = w.git(w.work, 'commit-tree', 'HEAD^{tree}', '-m', 'Release v1.1.0');
    w.git(w.work, 'push', '-q', '-f', 'public', `${other}:refs/tags/v1.1.0`);
    for (const [answer, says] of [
      ['success', '✓ CI passed on example-owner/example too'],
      ['none', `⚠ No CI run on example-owner/example for v1.1.0 (${other.slice(0, 9)}) to read.`],
      ['running', '⚠ CI is still running on example-owner/example for v1.1.0'],
      ['broken', '⚠ Could not read CI on example-owner/example for v1.1.0.'],
    ] as const) {
      const r = w.goesOn({}, { HB_PUBLIC_CI: answer });
      expect(r.stdout, answer).toContain(says);
      expect(w.asked().at(-1)).toContain(`--repo example-owner/example --workflow ci.yml --commit ${other} `);
    }
    const r = w.refuses(1, {}, { HB_PUBLIC_CI: 'failure' });
    expect(r.stderr).toContain('✗ CI failed on example-owner/example for v1.1.0 (failure): https://github.com/example-owner/example/actions/runs/4242.');
    expect(r.stderr).toContain("To go on without this check: house promote stable v1.1.0 --trailer 'Skip-CI: <why>'. Nothing changed.");
    expect(w.asked().at(-1)).toContain(`--commit ${other} `);
    w.goesOn({ trailers: ['Skip-CI: a runner of GitHub went away'] }, { HB_PUBLIC_CI: 'failure' });
  });

  it('a clone with no public remote asks the public repo all the same; a commit that cannot be read is said, and it goes on', () => {
    const w = world();
    w.git(w.work, 'remote', 'remove', 'public');
    expect(w.refuses(1, {}, { HB_PUBLIC_CI: 'failure' }).stderr).toContain('✗ CI failed on example-owner/example for v1.1.0');
    expect(w.goesOn({}, { HB_NO_COMMIT: '1', HB_PUBLIC_CI: 'failure' }).stdout).toContain('⚠ Could not read v1.1.0 on example-owner/example, so its CI was not looked at.\n');
  });

  it('it is the run of the release, not of what landed after it, and only a run that succeeded is a pass', () => {
    const w = world();
    const head = w.land({ 'docs/live-test-runs.md': 'A made-up run\n' });
    w.goesOn({ channel: 'beta' });
    const [dev, pub] = w.asked().filter((l) => l.startsWith('gh run list'));
    expect([dev, pub].map((l) => / --commit ([0-9a-f]{40}) /.exec(l!)![1])).toEqual([w.tagged, w.tagged]);
    expect(head).not.toBe(w.tagged);
    for (const end of ['cancelled', 'timed_out', 'skipped']) {
      expect(w.refuses(1, {}, { HB_CI: end }).stderr).toContain(`CI failed on v1.1.0 (${end})`);
      expect(w.refuses(1, {}, { HB_PUBLIC_CI: end }).stderr).toContain(`CI failed on example-owner/example for v1.1.0 (${end})`);
    }
  });
});

describe('scripts/promote-hook.sh asks for the live tests (docs/live-tests.md)', () => {
  it('due, or not known: refused before CI, saying which, and how to go on', () => {
    const w = world();
    const how = "To go on without them: house promote stable v1.1.0 --trailer 'Skip-Live-Tests: <why>'. Nothing changed.";
    const due = w.refuses(1, {}, { HB_LIVE: '1' });
    expect(due.stderr).toContain('Live tests are due for v1.1.0 (above): run them');
    expect(due.stderr).toContain(how);
    const unknown = w.refuses(1, {}, { HB_LIVE: '2' });
    expect(unknown.stderr).toContain('Could not tell whether a live test is due for v1.1.0 (node scripts/live.mjs gate v1.1.0, above: exit 2).');
    expect(unknown.stderr).toContain(how);
    expect(w.askedOf()).toEqual(['release', 'live']);
    rmSync(join(w.bin, 'node'));
    expect(w.refuses(1).stderr).toContain("Can't check the live tests: node is not on PATH.");
  });

  /** A world with the real register, and this record of runs. */
  const withLive = (record: string) => {
    const w = world();
    w.land({ 'scripts/live.mjs': readFileSync('scripts/live.mjs', 'utf8'), 'src/openclaw/releaseLabel.mjs': readFileSync('src/openclaw/releaseLabel.mjs', 'utf8'), 'docs/live-test-runs.md': record });
    return w;
  };
  // @ts-expect-error — a plain .mjs script
  const register = async () => (await import('../scripts/live.mjs')).LIVE_TESTS as Array<{ name: string; agentOnInstall: boolean; onHold?: string }>;

  it('the real register with an empty record: refused, listing them; all passed on the release: goes on', async () => {
    const refused = withLive('').refuses(1);
    expect(refused.stdout).toMatch(/live test\(s\) due for v1\.1\.0:\n/);
    expect(refused.stderr).toContain('Live tests are due for v1.1.0');
    const passed = withLive((await register()).map((t) => `| 2026-10-08 | ${t.name} | pass | v1.1.0 | 5 | |\n`).join(''));
    expect(passed.goesOn().stdout).toContain('✓ No live test is due for v1.1.0');
    // The committed record counts, not one half written.
    appendFileSync(join(passed.work, 'docs/live-test-runs.md'), '| 2026-10-09 | privacy | fail | v1.1.0 | 5 | |\n');
    passed.goesOn();
  });

  // `hbt upgrade` onto a release moves an install's agents to the OpenClaw it ships. The main machine's
  // deploy does not: its live tests all passed, on the one before, and the release was promoted (HB-2121).
  it('a release that ships a new OpenClaw: refused while its live tests ran on the old one, goes on once they ran on it or a newer, which is said', async () => {
    const tests = await register();
    const rows = (openclaw: string) => tests.map((t) => `| 2026-10-08 | ${t.name} | pass | v1.2.0 | 5 | ${t.name.startsWith('clean-install') ? '' : `OpenClaw ${openclaw}`} |\n`).join('');
    const w = withLive(rows('2026.9.8'));
    w.release('v1.2.0', { 'docker/Dockerfile.runtime': 'FROM made-up\nARG OPENCLAW_VERSION=2026.10.1\n' });
    const refused = w.refuses(1, { version: 'v1.2.0' });
    const due = [...refused.stdout.matchAll(/^ {2}(\S+) +(?:.*; )?its pass on v1\.2\.0 ran on OpenClaw 2026\.9\.8, and v1\.2\.0 ships 2026\.10\.1$/gm)].map((m) => m[1]);
    expect(due.sort(), refused.stdout).toEqual(tests.filter((t) => t.agentOnInstall && !t.onHold).map((t) => t.name).sort());
    w.land({ 'docs/live-test-runs.md': rows('2026.9.8') + rows('2026.10.2') });
    expect(w.goesOn({ version: 'v1.2.0' }).stdout).toMatch(/^Passed on OpenClaw 2026\.10\.2 \(capabilities, .*regress-autonomous, smoke-adopt\), newer than this release's 2026\.10\.1: counted\.$/m);
  });
});

describe('scripts/promote-hook.sh and a publish.toml landed since the last release (HB-1492)', () => {
  const changed = publishToml('"publish.toml", "docs/notes.md"');

  it('refused with exit 4 before the live tests and CI, with what to set; the trailer goes on', () => {
    const w = world();
    const main = w.land({ 'publish.toml': changed });
    const r = w.refuses(4);
    expect(r.stderr).toContain(`✗ publish.toml at ${main.slice(0, 9)} has changed since v1.1.0, the last release tag. The publisher's gate holds the promotion's tag to its own copy of the file (projects/example.toml in cksci/publisher)`);
    expect(r.stderr).toContain('Nothing was tagged.\nNothing landed: channels.json on main is as it was.\n');
    expect(r.stderr).toContain('    +exclude = ["publish.toml", "docs/notes.md"]');
    expect(r.stderr).toContain(`kit preflight example --rev ${main.slice(0, 12)} (the owner runs it`);
    expect(r.stderr).toContain("Once the copy matches: house promote stable v1.1.0 --trailer 'Publisher-Copy-Matches: <why>'. Or release first");
    expect(w.askedOf()).toEqual(['release']);
    const go = w.goesOn({ trailers: ['Publisher-Copy-Matches: changed on 2026-11-02'] });
    expect(go.stdout.match(/going on, as the publisher's copy was changed to match it/g)).toHaveLength(1);
    expect(w.askedOf()).toEqual(['release', 'live', 'ci', 'public ci']);
  });

  it('no variable of the caller goes past it, and a promotion published long ago is not said to wait (HB-2018)', () => {
    const w = world();
    // Promoted and published, with more than 2000 commits on the public main since.
    w.git(w.work, 'tag', '-a', 'channels-20260101T000000Z', '-m', 'channels'); w.git(w.work, 'push', '-q', 'origin', 'channels-20260101T000000Z');
    const at = Number(w.git(w.work, 'for-each-ref', '--format=%(taggerdate:unix)', 'refs/tags/channels-20260101T000000Z'));
    const who = 'Test <test@example.com>';
    const commits = ['Update channels', ...Array.from({ length: 2001 }, () => 'A made-up change')]
      .map((m) => `commit refs/heads/main\ncommitter ${who} ${at} +0000\ndata ${m.length}\n${m}\n`).join('');
    const made = spawnSync('git', ['--git-dir', w.pub, 'fast-import', '--quiet'], { input: commits, encoding: 'utf8' });
    expect(made.status, made.stderr).toBe(0);
    w.land({ 'publish.toml': changed });
    const r = w.refuses(4, {}, { PUBLISHER_COPY_MATCHES: '1' });
    expect(r.stderr).toContain('has changed since v1.1.0');
    expect(r.stderr).not.toContain('Fast-lane tags not published yet');
  });

  it('released since: goes on with no word about it', () => {
    const w = world();
    w.release('v1.2.0', { 'publish.toml': changed });
    expect(w.goesOn({ channel: 'beta' }).all).not.toContain('publish.toml');
  });

  it("origin's tags that cannot be read: refused, never taken for a match", () => {
    const w = world();
    w.gitFor('"ls-remote --tags origin "*');
    expect(w.refuses(1).stderr).toContain("Could not list origin's tags");
    w.gitFor('"fetch -q --no-prune --force origin "*');
    expect(w.refuses(1).stderr).toContain('Could not fetch the tags from origin.');
    w.at('v1.1.0', 'v1.1.0');
    w.gitFor('"ls-remote --tags origin "*');
    expect(w.refuses(1).stderr).toContain("Could not list origin's tags.");
    expect(w.askedOf()).toEqual(['release']);
  });
});

describe('scripts/promote-hook.sh for a channel that is on main already, with only its tag to be made', () => {
  const changed = publishToml('"publish.toml", "docs/notes.md"');

  it('asks for the page alone: no reason, not even for a tag that goes back, no live test and no CI', () => {
    const w = world();
    w.at('v1.1.0', 'v1.1.0');
    for (const back of ['', 'yes']) {
      const r = w.goesOn({ back }, { HB_CI: 'failure', HB_LIVE: '1' });
      // A tag that goes back is said, with the commit that says why.
      expect(r.stdout.split('• Once house has tagged it, ')[0]).toBe(back ? `• This moves a channel of example-owner/example back to what main says. Why is with the commit that moved it here: git log --format='%h %s%n%(trailers:only)' -- channels.json\n` : '');
      expect(w.askedOf()).toEqual(['release']);
    }
    expect(w.refuses(1, {}, { HB_RELEASE: 'draft' }).stderr).toContain('is still a draft');
  });

  it('publish.toml is read at the commit that moved the channel, which house tags, not at the newest', () => {
    const w = world();
    w.at('v1.1.0', 'v1.1.0'); w.land({ 'publish.toml': changed });
    // Taken only while the copy is the last release's too: said, and what is said of the copy is said of main's file.
    expect(w.goesOn().stdout).toContain("which house tags, has v1.1.0's publish.toml, and main's has changed since.");
    expect(w.refuses(1, { trailers: ['Publisher-Copy-Matches: changed on 2026-11-02'] }).stderr).toMatch(/whose publish\.toml is not main's any more\..* house tags that commit: house promote stable v1\.1\.0\. /);
  });

  it('changed by the time the channel moved: held (exit 4), said as on main already; the trailer goes on', () => {
    const w = world();
    w.land({ 'publish.toml': changed });
    const moved = w.at('v1.1.0', 'v1.1.0'); w.land({ 'notes.md': 'later\n' });
    const r = w.refuses(4, { back: 'yes' });
    expect(r.stderr).toContain(`✗ publish.toml at ${moved.slice(0, 9)} has changed since v1.1.0, the last release tag.`);
    expect(r.stderr).toContain('Nothing was tagged.\nstable → v1.1.0 is on main already: only its tag for the publisher is held.\n');
    expect(r.stderr).toContain("Once the copy matches: house promote stable v1.1.0 --back --trailer 'Publisher-Copy-Matches: <why>'.");
    w.goesOn({ trailers: ['Publisher-Copy-Matches: changed on 2026-11-02'] });
  });

  it.each([['released since', false], ['released since, and changed again', true]])("a publish.toml %s: a tag there would never pass, whatever the trailer says; a change of spacing in channels.json gives one that does", (_, again) => {
    const w = world();
    w.land({ 'publish.toml': publishToml('"publish.toml", "docs/first.md"') });
    const moved = w.at('v1.1.0', 'v1.1.0');
    w.release('v1.2.0', { 'publish.toml': changed });
    if (again) w.land({ 'publish.toml': publishToml('"publish.toml", "docs/later.md"') });
    for (const trailers of [[], ['Publisher-Copy-Matches: the owner says so']]) {
      const r = w.refuses(1, { trailers });
      expect(r.stderr).toContain(`stable → v1.1.0 is on main already, in ${moved.slice(0, 9)}, whose publish.toml is not main's any more.`);
      // The outdated file is never given as what the copy must be.
      expect(r.stderr).toContain('Do not change the copy back. Land a change of spacing in channels.json, and house tags that commit: house promote stable v1.1.0. ');
      expect(r.stderr).not.toContain('exactly this');
    }
    w.land({ 'channels.json': `${channelsJson('v1.1.0', 'v1.1.0')}\n` });
    if (again) expect(w.refuses(4).stderr).toContain('"docs/later.md"');
    else expect(w.goesOn().all).not.toContain('publish.toml');
  });
});

describe('the trailers scripts/promote-hook.sh reads', () => {
  /** A world where the check each key is for refuses. */
  const held: Record<string, (w: ReturnType<typeof world>) => { code: number; told?: Told; env?: Record<string, string> }> = {
    'Rollback-Reason': (w) => { w.at('v1.1.0', 'v1.1.0'); return { code: 1, told: { version: 'v1.0.0', back: 'yes' } }; },
    'Skip-CI': () => ({ code: 1, env: { HB_CI: 'failure' } }),
    'Skip-Live-Tests': () => ({ code: 1, env: { HB_LIVE: '1' } }),
    'Publisher-Copy-Matches': (w) => { w.land({ 'publish.toml': publishToml('"docs/notes.md"') }); return { code: 4 }; },
  };

  it('are these four', () => expect(KEYS).toEqual(Object.keys(held).sort()));

  it.each(Object.keys(held))('%s counts in its exact form, among others, and nothing near it does', (key) => {
    const w = world();
    const { code, told, env } = held[key]!(w);
    expect(w.refuses(code, told, env).stderr).toContain(` --trailer '${key}: <why>'`);
    const others = KEYS.filter((k) => k !== key).map((k) => `${k}: a made-up reason`);
    // Another key's words are not this one's: each check has its own.
    for (const near of [`${key}`, `${key}:`, `${key}:   `, `${key.toLowerCase()}: a made-up reason`, `${key}:a made-up reason`, `${key} a made-up reason`,
      `${key}: <why>`, ` ${key}: a made-up reason`, `Note: ${key}: a made-up reason`, `Not-${key}: a made-up reason`]) {
      const r = w.hook({ ...told, trailers: [...others, near] }, env);
      expect(r.status, `"${near}" counted: ${r.all}`).toBe(code);
      expect(r.stderr, near).toContain(` --trailer '${key}: <why>'`);
    }
    const r = w.goesOn({ ...told, trailers: ['Co-Authored-By: Someone <someone@example.com>', `${key}:  a made-up reason, in words  `] }, env);
    expect(r.stdout).toContain('Why: a made-up reason, in words\n');
  });

  it("are each described in the hook's header and in docs/releasing.md", () => {
    const docs = readFileSync('docs/releasing.md', 'utf8');
    expect(KEYS.filter((key) => !new RegExp(`^# +--trailer '${key}: <why>' +\\S`, 'm').test(HEADER)), 'not in the header').toEqual([]);
    expect(KEYS.filter((key) => !new RegExp(`^\\| \`${key}\` \\| \\S`, 'm').test(docs)), 'no row in docs/releasing.md, "Moving a channel"').toEqual([]);
  });
});

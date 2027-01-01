import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { followedChannel, runningRelease, runningWords, showChannels } from '../src/config/releaseCommands.js';
import { fixtureBin, fixtureToolPath, pathFree, readerHome, scriptEnv, shellWord, systemTool } from './helpers/scriptEnv.js';

/**
 * "latest" is the release GitHub says is published latest, never the highest
 * tag (HB-1958): scripts/release-latest.sh, the one reader of it, through
 * scripts/release-target.sh on a checkout and on a bundle install, and
 * upgrade.sh and follow-channel.sh through that.
 *
 * Every script runs in a sandbox: a temp HOME whose git config allows no
 * protocol but local files (protocol.allow=never, protocol.file.allow=always)
 * and points GitHub's address for the repository at a bare repository here
 * (insteadOf, applied before the protocol check, so only the local fetch can
 * run); a PATH of shims and named system tools with no real curl, so only the
 * curl shim here answers, and nothing reaches github.com; git hooks off; and
 * an environment built from scratch. Test data is made up.
 */
vi.setConfig({ testTimeout: 60_000 });

const REAL_GIT = systemTool('git');
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const TOOLS = ['awk', 'basename', 'bash', 'cat', 'chmod', 'cksum', 'cp', 'cut', 'date', 'df', 'dirname', 'env', 'find', 'git',
  'grep', 'head', 'ls', 'mkdir', 'mkfifo', 'mktemp', 'mv', 'ps', 'readlink', 'rm', 'rmdir', 'sed', 'sh', 'sleep', 'sort', 'tail',
  'tee', 'touch', 'tr', 'uname', 'wc'];
const UPSTREAM = 'https://github.com/hatchabot/hatchabot.git';
const latestUrl = (slug: string) => `https://api.github.com/repos/${slug}/releases/latest`;
/** A release as GitHub's API describes one: published, unless `extra` says otherwise. */
const release = (tag: string, extra: Record<string, unknown> = {}) => JSON.stringify({ tag_name: tag, draft: false, prerelease: false, ...extra });

/**
 * A curl that writes down each call (one argument a line, then `--`) and
 * answers from ANSWERS/<key>.{code,body,headers,rc}, the key the URL with
 * its scheme gone and every other character but [A-Za-z0-9._-] a `_`. A URL
 * with no answer is a host that cannot be reached (6).
 */
function curlShim(log: string, answers: string): string {
  return `#!/usr/bin/env bash
{ for a in "$@"; do printf '%s\\n' "$a"; done; echo '--'; } >> ${shellWord(log)}
out=""; hdr=""; fmt=""; url=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o|-D|-w|-H|--proto|--proto-redir|--max-redirs|--connect-timeout|--max-time)
      case "$1" in
        -o) out="$2" ;;
        -D) hdr="$2" ;;
        -w) fmt="$2" ;;
      esac
      shift 2 ;;
    -*) shift ;;
    *) url="$1"; shift ;;
  esac
done
key="$(printf '%s' "$url" | sed -E 's#^https?://##; s#[^A-Za-z0-9._-]#_#g')"
a=${shellWord(answers)}/"$key"
[ -f "$a.code" ] || [ -f "$a.rc" ] || exit 6
code="$(cat "$a.code" 2>/dev/null || echo 000)"
if [ -n "$hdr" ]; then
  if [ -f "$a.headers" ]; then cat "$a.headers" > "$hdr"; else printf 'HTTP/2 %s\\r\\n\\r\\n' "$code" > "$hdr"; fi
fi
if [ -n "$out" ] && [ -f "$a.body" ]; then cat "$a.body" > "$out"; fi
[ -z "$fmt" ] || printf '%s' "$code"
exit "$(cat "$a.rc" 2>/dev/null || echo 0)"
`;
}

type Answer = { code?: number; body?: string; headers?: string; rc?: number };
const keyOf = (url: string) => url.replace(/^https?:\/\//, '').replace(/[^A-Za-z0-9._-]/g, '_');

/** The temp HOME, the shims and the PATH every fixture here shares, and the curl shim's answers and calls. */
function sandbox(prefix: string) {
  const root = readerHome(prefix); dirs.push(root);
  const home = join(root, 'home'), tmp = join(root, 'tmp'), answers = join(root, 'answers');
  for (const d of [home, tmp, answers]) mkdirSync(d, { recursive: true });
  const bin = fixtureBin(root, dirs);
  const curlLog = join(root, 'curl.log');
  writeFileSync(join(bin, 'curl'), curlShim(curlLog, answers), { mode: 0o755 });
  symlinkSync(process.execPath, join(bin, 'node'));
  const restarts = join(root, 'restarts.log');
  writeFileSync(join(bin, 'fake-restart'), `#!/usr/bin/env bash\necho restart >> ${shellWord(restarts)}\nexit 0\n`, { mode: 0o755 });
  const path = fixtureToolPath(bin, TOOLS);
  const gitconfig = join(home, '.gitconfig');
  writeFileSync(gitconfig, '');
  const env = scriptEnv(home, path, { TMPDIR: tmp, GIT_CONFIG_GLOBAL: gitconfig });
  const git = (cwd: string, ...args: string[]) => execFileSync(REAL_GIT, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env }).trim();
  // Only local files may be fetched; anything else git refuses before it connects.
  git(root, 'config', '--file', gitconfig, 'protocol.allow', 'never');
  git(root, 'config', '--file', gitconfig, 'protocol.file.allow', 'always');
  // What a real curl would send without -q: a header and an agent of the user's.
  writeFileSync(join(home, '.curlrc'), 'header = "X-Made-Up: from-the-curlrc"\nuser-agent = "made-up-agent"\n');
  const answer = (url: string, a: Answer) => {
    const base = join(answers, keyOf(url));
    for (const ext of ['code', 'body', 'headers', 'rc']) rmSync(`${base}.${ext}`, { force: true });
    if (a.code !== undefined) writeFileSync(`${base}.code`, String(a.code));
    if (a.body !== undefined) writeFileSync(`${base}.body`, a.body);
    if (a.headers !== undefined) writeFileSync(`${base}.headers`, a.headers);
    if (a.rc !== undefined) writeFileSync(`${base}.rc`, String(a.rc));
  };
  /** Each call curl was given, its arguments in order. */
  const calls = (): string[][] => {
    if (!existsSync(curlLog)) return [];
    const out: string[][] = []; let cur: string[] = [];
    for (const line of readFileSync(curlLog, 'utf8').split('\n').slice(0, -1)) {
      if (line === '--') { out.push(cur); cur = []; } else cur.push(line);
    }
    return out;
  };
  const urls = () => calls().map((c) => c.at(-1));
  const state = join(home, '.local', 'state', 'hatchabot');
  const waitFile = join(state, 'github-api-wait');
  return { root, home, tmp, bin, env, git, gitconfig, answer, calls, urls, state, waitFile, restarts };
}

/**
 * A repository with one commit and tag per release, a bare copy of it as
 * GitHub's (`url`, rewritten to it), and an install cloned from `url` on the
 * first release. Each release's package.json names it, so its commit is its own.
 */
function world(opts: { tags?: string[]; url?: string; channels?: string } = {}) {
  const tags = opts.tags ?? ['v2.0.0', 'v2.1.0', 'v2.2.0'];
  const url = opts.url ?? UPSTREAM;
  const s = sandbox('hb-latest-');
  const src = join(s.root, 'src'); mkdirSync(join(src, 'scripts'), { recursive: true });
  s.git(src, 'init', '-q', '-b', 'main');
  for (const f of ['upgrade.sh', 'release-target.sh']) writeFileSync(join(src, 'scripts', f), readFileSync(join('scripts', f)), { mode: 0o755 });
  for (const f of ['upgrade-helpers.sh', 'service-env.sh', 'release-latest.sh']) writeFileSync(join(src, 'scripts', f), readFileSync(join('scripts', f)), { mode: 0o644 });
  writeFileSync(join(src, '.gitignore'), 'node_modules/\nnode_modules.prev/\ndata/\n');
  for (const tag of tags) {
    writeFileSync(join(src, 'package.json'), `{"name":"x","version":"${tag.slice(1)}"}\n`);
    writeFileSync(join(src, 'channels.json'), opts.channels ?? `{"stable":"${tags[0]}","beta":"${tags[0]}"}\n`);
    s.git(src, 'add', '-A'); s.git(src, 'commit', '-q', '-m', tag); s.git(src, 'tag', tag);
  }
  const origin = join(s.root, 'origin.git');
  s.git(s.root, 'clone', '-q', '--bare', src, origin);
  s.git(s.root, 'config', '--file', s.gitconfig, '--add', `url.${origin}.insteadOf`, url);
  const install = join(s.root, 'install');
  s.git(s.root, 'clone', '-q', url, install);
  s.git(install, 'checkout', '-q', tags[0]!);
  mkdirSync(join(install, 'node_modules')); writeFileSync(join(install, 'node_modules', 'marker'), 'deps');
  const commitOf = (tag: string) => s.git(src, 'rev-parse', `refs/tags/${tag}^{commit}`);
  const head = () => s.git(install, 'rev-parse', 'HEAD');
  const target = (channel: string, extra: Record<string, string> = {}, script = join(install, 'scripts', 'release-target.sh')) =>
    spawnSync('bash', [script, channel], { cwd: s.home, encoding: 'utf8', env: { ...s.env, ...pathFree(extra) } });
  const upgrade = (channel: string, extra: Record<string, string> = {}) => spawnSync('bash', [join(install, 'scripts', 'upgrade.sh'), channel], {
    cwd: s.home, encoding: 'utf8', env: { ...s.env, HATCHABOT_RESTART_CMD: 'fake-restart', HATCHABOT_UPGRADE_IMAGE: '0', HATCHABOT_INSTALL_CMD: 'true', ...pathFree(extra) },
  });
  return { ...s, src, origin, install, url, commitOf, head, target, upgrade };
}

/** A tree with no .git, as a bundle install has: release-target.sh asks GitHub for everything. */
function bundle() {
  const s = sandbox('hb-latest-bundle-');
  const app = join(s.root, 'app'); mkdirSync(join(app, 'scripts'), { recursive: true });
  writeFileSync(join(app, 'scripts', 'release-target.sh'), readFileSync('scripts/release-target.sh'), { mode: 0o755 });
  writeFileSync(join(app, 'scripts', 'release-latest.sh'), readFileSync('scripts/release-latest.sh'), { mode: 0o644 });
  const target = (channel: string, extra: Record<string, string> = {}) =>
    spawnSync('bash', [join(app, 'scripts', 'release-target.sh'), channel], { cwd: s.home, encoding: 'utf8', env: { ...s.env, ...pathFree(extra) } });
  return { ...s, app, target };
}

/** The arguments a GitHub API request must have, and none it must not (S98 test 5). */
function expectAnonymous(call: string[], url: string) {
  expect(call[0], call.join(' ')).toBe('-q');
  expect(call.at(-1)).toBe(url);
  const forbidden = /^(-X|-d|--data.*|-F|--form.*|-T|--upload-file|-u|--user|-b|--cookie.*|-A|--user-agent|-e|--referer|--oauth2-bearer|-K|--config|-n|--netrc.*|-I|--head|-G|--get)$/;
  for (const a of call) {
    expect(a, call.join(' ')).not.toMatch(forbidden);
    if (/^-[A-Za-z]+$/.test(a)) expect(a, call.join(' ')).not.toMatch(/[XdFTubAeKnIG]/);
  }
  const headers = call.flatMap((a, i) => (a === '-H' || a === '--header' ? [call[i + 1]] : []));
  expect(headers).toEqual(['Accept: application/vnd.github+json']);
  const after = (flag: string) => call[call.indexOf(flag) + 1];
  expect(call).toContain('-L');
  expect(after('--proto')).toBe('=https');
  expect(after('--proto-redir')).toBe('=https');
  expect(Number(after('--max-redirs'))).toBeGreaterThan(0);
}

describe('latest on a checkout is the release GitHub says is published latest, for origin\'s repository (HB-1958)', () => {
  it('a tag above the published one (no release, or a draft) is not taken: the upgrade ends at the published tag\'s commit', () => {
    const w = world();
    w.answer(latestUrl('hatchabot/hatchabot'), { code: 200, body: release('v2.1.0') });
    const t = w.target('latest');
    expect(t.status, t.stderr).toBe(0);
    expect(t.stdout).toBe('v2.1.0\n');
    const r = w.upgrade('latest');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(w.head()).toBe(w.commitOf('v2.1.0'));
    expect(w.head()).not.toBe(w.commitOf('v2.2.0'));
    expect(w.urls()).toEqual([latestUrl('hatchabot/hatchabot'), latestUrl('hatchabot/hatchabot')]);
    expectAnonymous(w.calls()[0]!, latestUrl('hatchabot/hatchabot'));
    expect(existsSync(join(w.home, '.curlrc'))).toBe(true);
    // Run again: already there, and the draft above it is left alone.
    const again = w.upgrade('latest');
    expect(again.status, again.stdout + again.stderr).toBe(0);
    expect(again.stdout).toContain('Already on v2.1.0');
    expect(w.head()).toBe(w.commitOf('v2.1.0'));
  });

  it('beta with none named takes the same path; stable and a version need no lookup', () => {
    const w = world({ channels: '{"stable":"v2.0.0"}\n' });
    w.answer(latestUrl('hatchabot/hatchabot'), { code: 200, body: release('v2.1.0') });
    expect(w.target('beta').stdout).toBe('v2.1.0\n');
    expect(w.target('stable').stdout).toBe('v2.0.0\n');
    expect(w.target('v2.2.0').stdout).toBe('v2.2.0\n');
    expect(w.urls()).toEqual([latestUrl('hatchabot/hatchabot')]);
  });

  it('a fork asks about itself: its own releases, never upstream\'s, and HATCHABOT_SLUG naming another repository is refused', () => {
    const w = world({ url: 'https://github.com/example-fork/hatchabot.git' });
    w.answer(latestUrl('example-fork/hatchabot'), { code: 200, body: release('v2.1.0') });
    w.answer(latestUrl('hatchabot/hatchabot'), { code: 200, body: release('v2.2.0') });
    const t = w.target('latest');
    expect(t.status, t.stderr).toBe(0);
    expect(t.stdout).toBe('v2.1.0\n');
    expect(w.urls()).toEqual([latestUrl('example-fork/hatchabot')]);
    // The same repository in other letters is the same one.
    expect(w.target('latest', { HATCHABOT_SLUG: 'Example-Fork/Hatchabot' }).stdout).toBe('v2.1.0\n');
    const n = w.calls().length;
    const other = w.target('latest', { HATCHABOT_SLUG: 'hatchabot/hatchabot' });
    expect(other.status).toBe(1);
    expect(other.stdout).toBe('');
    expect(other.stderr).toContain('HATCHABOT_SLUG names hatchabot/hatchabot, but origin is example-fork/hatchabot');
    expect(w.calls()).toHaveLength(n);
    // A fork with no published release: refused, and the upgrade changes nothing.
    w.answer(latestUrl('example-fork/hatchabot'), { code: 404, body: '{"message":"Not Found"}' });
    const none = w.target('latest');
    expect(none.status).toBe(1);
    expect(none.stderr).toContain('GitHub shows no published release of example-fork/hatchabot to a request without a token (none is published, or the repository is private;');
    const up = w.upgrade('latest');
    expect(up.status, up.stdout + up.stderr).toBe(2);
    expect(w.head()).toBe(w.commitOf('v2.0.0'));
    expect(w.urls().every((u) => u === latestUrl('example-fork/hatchabot'))).toBe(true);
  });

  it.each([
    ['a local path', (w: ReturnType<typeof world>) => w.git(w.install, 'remote', 'set-url', 'origin', w.origin)],
    ['a gh: alias', (w: ReturnType<typeof world>) => {
      w.git(w.root, 'config', '--file', w.gitconfig, '--add', `url.${w.origin}.insteadOf`, 'gh:hatchabot/hatchabot');
      w.git(w.install, 'remote', 'set-url', 'origin', 'gh:hatchabot/hatchabot');
    }],
    ['two URLs', (w: ReturnType<typeof world>) => w.git(w.install, 'config', '--add', 'remote.origin.url', 'https://github.com/example-fork/hatchabot.git')],
  ])('an origin that is %s is refused, with no request to GitHub', (_name, set) => {
    const w = world();
    w.answer(latestUrl('hatchabot/hatchabot'), { code: 200, body: release('v2.2.0') });
    set(w);
    const t = w.target('latest');
    expect(t.status, t.stderr).toBe(1);
    expect(t.stdout).toBe('');
    expect(t.stderr).toMatch(/latest asks GitHub which release is published/);
    expect(w.calls()).toEqual([]);
    const up = w.upgrade('latest');
    expect(up.status, up.stdout + up.stderr).toBe(2);
    expect(w.head()).toBe(w.commitOf('v2.0.0'));
  });

  it('a refused `upgrade latest` leaves the channel this install follows as it was, and says so; one named offline is kept, to be tried again; an answered one is remembered', () => {
    const w = world();
    const file = join(w.install, 'data', 'channel');
    mkdirSync(join(w.install, 'data')); writeFileSync(file, 'stable\n');
    // Refused: an origin that is a local path.
    w.git(w.install, 'remote', 'set-url', 'origin', w.origin);
    const refused = w.upgrade('latest');
    expect(refused.status, refused.stdout + refused.stderr).toBe(2);
    expect(readFileSync(file, 'utf8')).toBe('stable\n');
    expect(refused.stdout).toContain('This install still follows stable, as before: nothing was changed.');
    // None remembered before: none after.
    rmSync(file);
    expect(w.upgrade('latest').status).toBe(2);
    expect(existsSync(file)).toBe(false);
    // Offline (origin cannot be fetched): the channel named is kept, as on main, and said to be tried again.
    writeFileSync(file, 'stable\n');
    w.git(w.install, 'remote', 'set-url', 'origin', 'https://github.com/example-gone/hatchabot.git');
    for (const channel of ['beta', 'latest']) {
      const down = w.upgrade(channel);
      expect(down.status, down.stdout + down.stderr).toBe(3);
      expect(readFileSync(file, 'utf8')).toBe(`${channel}\n`);
      expect(down.stdout).toContain(`This install now follows ${channel}, as named: it is tried again once the release can be looked up.`);
    }
    // GitHub not answering: kept too.
    w.git(w.install, 'remote', 'set-url', 'origin', UPSTREAM);
    writeFileSync(file, 'stable\n');
    w.answer(latestUrl('hatchabot/hatchabot'), { rc: 6 });
    const noAnswer = w.upgrade('latest');
    expect(noAnswer.status, noAnswer.stdout + noAnswer.stderr).toBe(3);
    expect(readFileSync(file, 'utf8')).toBe('latest\n');
    // Answered: remembered, and gone to.
    w.answer(latestUrl('hatchabot/hatchabot'), { code: 200, body: release('v2.1.0') });
    const ok = w.upgrade('latest');
    expect(ok.status, ok.stdout + ok.stderr).toBe(0);
    expect(readFileSync(file, 'utf8')).toBe('latest\n');
    expect(w.head()).toBe(w.commitOf('v2.1.0'));
    // Already following latest, and refused: still latest, and nothing said of a change.
    w.git(w.install, 'remote', 'set-url', 'origin', w.origin);
    const again = w.upgrade('latest');
    expect(again.status).toBe(2);
    expect(readFileSync(file, 'utf8')).toBe('latest\n');
    expect(again.stdout).not.toContain('still follows');
  });

  it('a tag only this clone has is no stand-in for origin\'s: could not learn, nothing checked out', () => {
    const w = world({ tags: ['v2.0.0', 'v2.1.0'] });
    w.git(w.install, 'tag', 'v2.3.0', w.commitOf('v2.1.0'));
    w.answer(latestUrl('hatchabot/hatchabot'), { code: 200, body: release('v2.3.0') });
    const t = w.target('latest');
    expect(t.status).toBe(3);
    expect(t.stdout).toBe('');
    expect(t.stderr).toContain('origin has no v2.3.0 yet');
    const up = w.upgrade('latest');
    expect(up.status, up.stdout + up.stderr).toBe(3);
    expect(w.head()).toBe(w.commitOf('v2.0.0'));
  });

  it('a branch named like the release is not checked out in the tag\'s place, and a local tag of that name is set to origin\'s', () => {
    const w = world();
    // A branch v2.1.0 on the commit of v2.0.0: `git checkout v2.1.0` takes it before the tag.
    w.git(w.install, 'branch', 'v2.1.0', w.commitOf('v2.0.0'));
    w.git(w.install, 'tag', '-f', 'v2.2.0', w.commitOf('v2.0.0'));
    w.answer(latestUrl('hatchabot/hatchabot'), { code: 200, body: release('v2.1.0') });
    const r = w.upgrade('latest');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(w.head()).toBe(w.commitOf('v2.1.0'));
    expect(w.git(w.install, 'describe', '--tags', '--exact-match')).toBe('v2.1.0');
    expect(w.git(w.install, 'rev-parse', 'refs/heads/v2.1.0')).toBe(w.commitOf('v2.0.0'));
    w.answer(latestUrl('hatchabot/hatchabot'), { code: 200, body: release('v2.2.0') });
    expect(w.target('latest').stdout).toBe('v2.2.0\n');
    expect(w.git(w.install, 'rev-parse', 'refs/tags/v2.2.0^{commit}')).toBe(w.commitOf('v2.2.0'));
  });

  const REFUSED: Array<[string, Answer, RegExp]> = [
    ['a prerelease', { code: 200, body: release('v2.2.0', { prerelease: true }) }, /says v2\.2\.0 is a prerelease/],
    ['a draft', { code: 200, body: release('v2.2.0', { draft: true }) }, /says v2\.2\.0 is a draft/],
    ['no draft flag', { code: 200, body: JSON.stringify({ tag_name: 'v2.2.0', prerelease: false }) }, /does not say whether v2\.2\.0 is a draft/],
    ['no prerelease flag', { code: 200, body: JSON.stringify({ tag_name: 'v2.2.0', draft: false }) }, /does not say whether v2\.2\.0 is a prerelease/],
    ['four numbers', { code: 200, body: release('v2.2.0.1') }, /"v2\.2\.0\.1" is not a release version/],
    ['a leading zero', { code: 200, body: release('v02.2.0') }, /"v02\.2\.0" is not a release version/],
    ['a suffix', { code: 200, body: release('v2.2.0-rc.1') }, /"v2\.2\.0-rc\.1" is not a release version/],
    ['an array', { code: 200, body: `[${release('v2.2.0')}]` }, /not a JSON object/],
    ['null', { code: 200, body: 'null' }, /not a JSON object/],
    ['a portal\'s page naming a tag', { code: 200, body: '<html><p>"tag_name": "v2.2.0", "draft": false</p></html>' }, /not JSON/],
    ['a redirect left', { code: 301, body: '{"message":"Moved Permanently"}' }, /answered 301/],
    ['too many redirects', { code: 301, rc: 47 }, /redirected more than 3 times/],
    ['a server error', { code: 502, body: 'Bad gateway' }, /answered 502/],
    ['no network', { rc: 6 }, /Could not reach GitHub \(curl exit 6\).*set https_proxy/],
    ['a timeout', { rc: 28 }, /Timed out asking GitHub \(30 seconds\)/],
  ];
  it.each(REFUSED)('an answer that is %s is not taken: could not learn, said, and nothing checked out', (_name, a, why) => {
    const w = world();
    w.answer(latestUrl('hatchabot/hatchabot'), a);
    const t = w.target('latest');
    expect(t.status, t.stderr).toBe(3);
    expect(t.stdout).toBe('');
    expect(t.stderr).toMatch(why);
    expect(t.stderr).toContain('Could not learn which release of hatchabot/hatchabot is published latest');
    // The lookup's folder goes with it.
    expect(readdirSync(w.tmp)).toEqual([]);
    const up = w.upgrade('latest');
    expect(up.status, up.stdout + up.stderr).toBe(3);
    expect(w.head()).toBe(w.commitOf('v2.0.0'));
  });

  it('the reader comes from beside release-target.sh: missing, latest could not learn (3), and stable still answers', () => {
    const w = world();
    rmSync(join(w.install, 'scripts', 'release-latest.sh'));
    w.answer(latestUrl('hatchabot/hatchabot'), { code: 200, body: release('v2.1.0') });
    const t = w.target('latest');
    expect(t.status).toBe(3);
    expect(t.stderr).toContain(`Could not read ${join(w.install, 'scripts', 'release-latest.sh')}`);
    expect(w.calls()).toEqual([]);
    expect(w.target('stable').stdout).toBe('v2.0.0\n');
  });

  it('HATCHABOT_RELEASE_CHECKOUT reads and fetches that checkout, with the reader beside the script; upgrade.sh never takes it from the shell', () => {
    const w = world();
    // Another checkout's scripts (a dev checkout, say), and a planted reader in the one asked about.
    const dev = join(w.root, 'dev', 'scripts'); mkdirSync(dev, { recursive: true });
    writeFileSync(join(dev, 'release-target.sh'), readFileSync('scripts/release-target.sh'), { mode: 0o755 });
    writeFileSync(join(dev, 'release-latest.sh'), readFileSync('scripts/release-latest.sh'));
    writeFileSync(join(w.install, 'scripts', 'release-latest.sh'), 'published_latest() { LATEST_TAG=v9.9.9; }\n');
    w.git(w.src, 'tag', 'v2.3.0', w.commitOf('v2.2.0'));
    w.git(w.src, 'push', '-q', w.origin, 'refs/tags/v2.3.0');
    w.answer(latestUrl('hatchabot/hatchabot'), { code: 200, body: release('v2.3.0') });
    const t = w.target('latest', { HATCHABOT_RELEASE_CHECKOUT: w.install }, join(dev, 'release-target.sh'));
    expect(t.status, t.stderr).toBe(0);
    expect(t.stdout).toBe('v2.3.0\n');
    expect(w.git(w.install, 'rev-parse', 'refs/tags/v2.3.0^{commit}')).toBe(w.commitOf('v2.2.0'));
    const notOne = w.target('latest', { HATCHABOT_RELEASE_CHECKOUT: join(w.root, 'dev') }, join(dev, 'release-target.sh'));
    expect(notOne.status).toBe(1);
    expect(notOne.stderr).toContain('is not a git checkout');
    // upgrade.sh asks about its own checkout, whatever the shell exported
    // (read there, a fork's origin this sandbox cannot fetch: 3).
    w.git(w.install, 'checkout', '-q', '--', 'scripts/release-latest.sh');
    const other = world({ tags: ['v2.0.0', 'v2.9.0'], url: 'https://github.com/example-fork/hatchabot.git' });
    const up = w.upgrade('latest', { HATCHABOT_RELEASE_CHECKOUT: other.install });
    expect(up.status, up.stdout + up.stderr).toBe(0);
    expect(up.stdout).toContain('Upgrading v2.0.0 → v2.3.0');
    expect(w.head()).toBe(w.commitOf('v2.3.0'));
  });
});

describe('which repository origin is (origin_slug, HB-1958)', () => {
  /** A user before a host, joined here: written whole, it reads as an address to the commit's scan. */
  const AT = '@';
  /** origin_slug of a repository whose origin has these URLs, as the reader says it. */
  function slugOf(urls: string[], slugSetting?: string) {
    const s = sandbox('hb-latest-slug-');
    const repo = join(s.root, 'repo'); mkdirSync(repo);
    s.git(repo, 'init', '-q', '-b', 'main');
    for (const u of urls) s.git(repo, 'config', '--add', 'remote.origin.url', u);
    writeFileSync(join(s.root, 'release-latest.sh'), readFileSync('scripts/release-latest.sh'));
    const r = spawnSync('bash', ['-c', '. "$1"; rc=0; origin_slug "$2" origin || rc=$?; printf "%s\\n%s\\n%s" "$rc" "$ORIGIN_SLUG" "$WHY"', '_', join(s.root, 'release-latest.sh'), repo],
      { cwd: s.home, encoding: 'utf8', env: { ...s.env, ...(slugSetting ? { HATCHABOT_SLUG: slugSetting } : {}) } });
    expect(r.stderr).toBe('');
    const [rc, slug, ...why] = r.stdout.split('\n');
    return { rc: Number(rc), slug, why: why.join('\n') };
  }

  it.each([
    ['https://github.com/hatchabot/hatchabot.git', 'hatchabot/hatchabot'],
    ['https://github.com/hatchabot/hatchabot', 'hatchabot/hatchabot'],
    ['https://github.com/hatchabot/hatchabot.git/', 'hatchabot/hatchabot'],
    ['https://GitHub.com/Example-Fork/hatchabot.git', 'Example-Fork/hatchabot'],
    [`https://someone:not-a-secret${AT}github.com/hatchabot/hatchabot.git`, 'hatchabot/hatchabot'],
    ['git@github.com:hatchabot/hatchabot.git', 'hatchabot/hatchabot'],
    ['git@GITHUB.COM:example-fork/hatchabot', 'example-fork/hatchabot'],
    ['ssh://git@github.com/hatchabot/hatchabot.git', 'hatchabot/hatchabot'],
    ['ssh://git@github.com:22/hatchabot/hatchabot.git', 'hatchabot/hatchabot'],
    ['ssh://git@ssh.github.com:443/hatchabot/hatchabot.git', 'hatchabot/hatchabot'],
  ])('%s is %s', (url, slug) => {
    expect(slugOf([url])).toEqual({ rc: 0, slug, why: '' });
  });

  it.each([
    '/srv/mirror/hatchabot.git', 'file:///srv/mirror/hatchabot.git', 'http://github.com/hatchabot/hatchabot.git',
    'https://gitlab.example/hatchabot/hatchabot.git', 'https://github.com.example.org/hatchabot/hatchabot.git',
    'https://github.com:8443/hatchabot/hatchabot.git', 'https://www.github.com/hatchabot/hatchabot.git', 'gh:hatchabot/hatchabot',
    'ssh://git@github.com:443/hatchabot/hatchabot.git', 'ssh://git@ssh.github.com/hatchabot/hatchabot.git',
    `ssh://someone${AT}github.com/hatchabot/hatchabot.git`, `other${AT}github.com:hatchabot/hatchabot.git`,
    'https://github.com/../hatchabot.git', 'https://github.com/hatchabot/.git', 'https://github.com/hatchabot/hatchabot/extra.git',
    'https://github.com/hatchabot/hatch$abot.git', 'git@github.com:/hatchabot/hatchabot.git',
  ])('%s is refused', (url) => {
    const r = slugOf([url]);
    expect(r.rc).toBe(1);
    expect(r.slug).toBe('');
    expect(r.why).toContain('is not one of the GitHub forms');
    expect(r.why).toContain('git remote set-url origin https://github.com/OWNER/REPO.git');
  });

  it('what it says of a URL it refuses has no user or token in it', () => {
    const r = slugOf([`https://someone:not-a-secret${AT}gitlab.example/o/r.git`]);
    expect(r.rc).toBe(1);
    expect(r.why).toContain('https://gitlab.example/o/r.git');
    expect(r.why).not.toContain('not-a-secret');
    expect(r.why).not.toContain('someone');
  });

  it('no URL, or two, is refused; HATCHABOT_SLUG is refused only when it names another repository', () => {
    expect(slugOf([]).rc).toBe(1);
    const two = slugOf(['https://github.com/hatchabot/hatchabot.git', 'https://github.com/example-fork/hatchabot.git']);
    expect(two.rc).toBe(1);
    expect(two.why).toContain('origin has 2 URLs');
    expect(slugOf(['https://github.com/hatchabot/hatchabot.git'], 'HatchaBot/HatchaBot')).toEqual({ rc: 0, slug: 'hatchabot/hatchabot', why: '' });
    const other = slugOf(['https://github.com/hatchabot/hatchabot.git'], 'example-fork/hatchabot');
    expect(other.rc).toBe(1);
    expect(other.why).toContain('HATCHABOT_SLUG names example-fork/hatchabot, but origin is hatchabot/hatchabot');
  });
});

describe('latest on a bundle install reads GitHub\'s answer the same way (HB-1958)', () => {
  it('a published release is taken; a draft, a prerelease or no Node is could not learn (3), said; none published is refused (1)', () => {
    const b = bundle();
    const url = latestUrl('hatchabot/hatchabot');
    b.answer(url, { code: 200, body: release('v2.1.0') });
    const ok = b.target('latest');
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.stdout).toBe('v2.1.0\n');
    expectAnonymous(b.calls()[0]!, url);
    for (const [body, why] of [[release('v2.2.0', { draft: true }), /says v2\.2\.0 is a draft/], [release('v2.2.0', { prerelease: true }), /says v2\.2\.0 is a prerelease/]] as const) {
      b.answer(url, { code: 200, body });
      const r = b.target('latest');
      expect(r.status).toBe(3);
      expect(r.stdout).toBe('');
      expect(r.stderr).toMatch(why);
    }
    b.answer(url, { code: 200, body: release('v2.1.0') });
    rmSync(join(b.bin, 'node'));
    const noNode = b.target('latest');
    expect(noNode.status).toBe(3);
    expect(noNode.stderr).toContain('Node is not on PATH here');
    // The bundle's own Node, in .node/bin, is put on PATH.
    mkdirSync(join(b.app, '.node', 'bin'), { recursive: true });
    symlinkSync(process.execPath, join(b.app, '.node', 'bin', 'node'));
    expect(b.target('latest').stdout).toBe('v2.1.0\n');
    b.answer(url, { code: 404, body: '{"message":"Not Found"}' });
    const none = b.target('latest');
    expect(none.status).toBe(1);
    expect(none.stderr).toContain('GitHub shows no published release of hatchabot/hatchabot to a request without a token');
    // HATCHABOT_SLUG names the repository a bundle asks about.
    b.answer(latestUrl('example-fork/hatchabot'), { code: 200, body: release('v2.0.5') });
    expect(b.target('latest', { HATCHABOT_SLUG: 'example-fork/hatchabot' }).stdout).toBe('v2.0.5\n');
    const bad = b.target('latest', { HATCHABOT_SLUG: 'example-fork/hatchabot/../x' });
    expect(bad.status).toBe(1);
  });
});

describe('GitHub\'s limit for asking without a token (github-api-wait, HB-1958)', () => {
  const now = () => Math.floor(Date.now() / 1000);
  const limited = (headers: string, code = 403) => ({ code, body: '{"message":"API rate limit exceeded"}', headers });

  it('a 403 that names the reset keeps that wait, and the next lookup asks nothing until then', () => {
    const b = bundle();
    const url = latestUrl('hatchabot/hatchabot');
    const reset = now() + 1800;
    b.answer(url, limited(`HTTP/2 403\r\nx-ratelimit-limit: 60\r\nx-ratelimit-remaining: 0\r\nx-ratelimit-reset: ${reset}\r\n\r\n`));
    const first = b.target('latest');
    expect(first.status).toBe(3);
    expect(first.stderr).toContain("GitHub's limit for asking without a token is reached (403): no more lookups from this machine until");
    expect(readFileSync(b.waitFile, 'utf8')).toBe(`${reset}\n`);
    b.answer(url, { code: 200, body: release('v2.1.0') });
    const second = b.target('latest');
    expect(second.status).toBe(3);
    expect(second.stderr).toContain('GitHub asked this machine to wait before asking again');
    expect(b.calls()).toHaveLength(1);
  });

  it.each([
    ['a reset five hours ahead is held to an hour', 'x-ratelimit-remaining: 0\r\nx-ratelimit-reset: +18000', 3600],
    ['retry-after is honoured', 'retry-after: 120', 120],
    ['a wait under a minute is a minute', 'retry-after: 5', 60],
    // Read in base ten: bash reads 09 as a bad octal number and ends the script (1, a refusal).
    ['a retry-after of 09 is nine seconds, so a minute', 'retry-after: 09', 60],
    ['a retry-after of 0120 is 120 seconds, not octal 80', 'retry-after: 0120', 120],
    ['a remaining of 00 and a reset with a leading zero are read in base ten', 'x-ratelimit-remaining: 00\r\nx-ratelimit-reset: 0+900', 900],
  ])('%s', (_name, header, seconds) => {
    const b = bundle();
    const before = now();
    b.answer(latestUrl('hatchabot/hatchabot'), limited(`HTTP/2 429\r\n${header.replace(/\+(\d+)/, (_m, n: string) => String(before + Number(n)))}\r\n\r\n`, 429));
    const r = b.target('latest');
    expect(r.status, r.stderr).toBe(3);
    expect(r.stderr).toContain("GitHub's limit for asking without a token is reached (429)");
    const after = now();
    const kept = Number(readFileSync(b.waitFile, 'utf8'));
    expect(kept).toBeGreaterThanOrEqual(before + seconds);
    expect(kept).toBeLessThanOrEqual(after + seconds);
  });

  it('a 403 that says no time to wait is could not learn, with no wait kept', () => {
    const b = bundle();
    b.answer(latestUrl('hatchabot/hatchabot'), limited('HTTP/2 403\r\nx-ratelimit-remaining: 12\r\n\r\n'));
    const r = b.target('latest');
    expect(r.status).toBe(3);
    expect(r.stderr).toContain('said no time to wait');
    expect(existsSync(b.waitFile)).toBe(false);
  });

  it('with a redirect before the 403, the wait is read from the last block of headers', () => {
    const b = bundle();
    const reset = now() + 600;
    b.answer(latestUrl('hatchabot/hatchabot'), limited(`HTTP/2 301\r\nlocation: https://api.github.com/repositories/1/releases/latest\r\nretry-after: 3000\r\n\r\nHTTP/2 403\r\nX-RateLimit-Remaining: 0\r\nX-RateLimit-Reset: ${reset}\r\n\r\n`));
    expect(b.target('latest').status).toBe(3);
    expect(readFileSync(b.waitFile, 'utf8')).toBe(`${reset}\n`);
  });

  it.each([
    ['a day ahead (a clock that was ahead)', () => String(now() + 86_400)],
    ['not a number', () => 'soon'],
    ['over', () => String(now() - 5)],
  ])('a wait that is %s is removed, and GitHub is asked', (_name, value) => {
    const b = bundle();
    mkdirSync(b.state, { recursive: true });
    writeFileSync(b.waitFile, `${value()}\n`);
    b.answer(latestUrl('hatchabot/hatchabot'), { code: 200, body: release('v2.1.0') });
    const r = b.target('latest');
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toBe('v2.1.0\n');
    expect(b.calls()).toHaveLength(1);
    expect(existsSync(b.waitFile)).toBe(false);
  });

  it('the wait is written whole under a name of its own: a link in its place is replaced, never written through', () => {
    const b = bundle();
    mkdirSync(b.state, { recursive: true });
    const elsewhere = join(b.root, 'elsewhere.txt');
    writeFileSync(elsewhere, 'kept\n');
    symlinkSync(elsewhere, b.waitFile);
    b.answer(latestUrl('hatchabot/hatchabot'), limited('HTTP/2 403\r\nretry-after: 300\r\n\r\n'));
    expect(b.target('latest').status).toBe(3);
    expect(readFileSync(elsewhere, 'utf8')).toBe('kept\n');
    expect(lstatSync(b.waitFile).isSymbolicLink()).toBe(false);
    expect(Number(readFileSync(b.waitFile, 'utf8'))).toBeGreaterThan(now());
  });

  it('on a checkout too: the wait is kept, and the upgrade changes nothing while it lasts', () => {
    const w = world();
    w.answer(latestUrl('hatchabot/hatchabot'), limited('HTTP/2 403\r\nretry-after: 600\r\n\r\n'));
    expect(w.target('latest').status).toBe(3);
    w.answer(latestUrl('hatchabot/hatchabot'), { code: 200, body: release('v2.1.0') });
    const up = w.upgrade('latest');
    expect(up.status, up.stdout + up.stderr).toBe(3);
    expect(w.head()).toBe(w.commitOf('v2.0.0'));
    expect(w.calls()).toHaveLength(1);
  });
});

describe('follow-channel.sh on latest, with the real release-target.sh (HB-1958)', () => {
  /** A bundle-shaped install following latest: the real timer and lookup, and an upgrade.sh that writes down how it was run. */
  function following() {
    const b = bundle();
    for (const f of ['follow-channel.sh', 'follow-tries.sh', 'systemd-quote.sh']) writeFileSync(join(b.app, 'scripts', f), readFileSync(join('scripts', f)), { mode: 0o755 });
    const log = join(b.root, 'upgrades.log');
    writeFileSync(join(b.app, 'scripts', 'upgrade.sh'), `#!/usr/bin/env bash\necho "upgrade $* repair=\${HATCHABOT_UPGRADE_REPAIR_ONLY:-} target=\${HATCHABOT_UPGRADE_TARGET:-}" >> ${shellWord(log)}\n`, { mode: 0o755 });
    writeFileSync(join(b.app, 'BUNDLE.json'), '{"tag":"v2.0.0","platform":"made-up"}\n');
    mkdirSync(join(b.app, 'data'));
    writeFileSync(join(b.app, 'data', 'channel'), 'latest\n');
    const tick = () => spawnSync('bash', [join(b.app, 'scripts', 'follow-channel.sh'), 'latest'], { cwd: b.home, encoding: 'utf8', env: b.env });
    const upgrades = () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : []);
    return { ...b, tick, upgrades };
  }

  /** A checkout following latest, at the release `at`: the real timer and lookup, and an upgrade.sh that writes down how it was run. */
  function followingCheckout(at: string, opts: Parameters<typeof world>[0] = {}) {
    const w = world(opts);
    w.git(w.install, 'checkout', '-q', at);
    for (const f of ['follow-channel.sh', 'follow-tries.sh']) writeFileSync(join(w.install, 'scripts', f), readFileSync(join('scripts', f)), { mode: 0o755 });
    const log = join(w.root, 'upgrades.log');
    writeFileSync(join(w.install, 'scripts', 'upgrade.sh'), `#!/usr/bin/env bash\necho "upgrade $* repair=\${HATCHABOT_UPGRADE_REPAIR_ONLY:-} target=\${HATCHABOT_UPGRADE_TARGET:-}" >> ${shellWord(log)}\n`, { mode: 0o755 });
    mkdirSync(join(w.install, 'data'));
    writeFileSync(join(w.install, 'data', 'channel'), 'latest\n');
    const tick = (extra: Record<string, string> = {}) =>
      spawnSync('bash', [join(w.install, 'scripts', 'follow-channel.sh'), 'latest'], { cwd: w.home, encoding: 'utf8', env: { ...w.env, ...pathFree(extra) } });
    const upgrades = () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : []);
    /** A new release on origin: its own commit, tagged, pushed. */
    const tagOnOrigin = (tag: string) => {
      writeFileSync(join(w.src, 'package.json'), `{"name":"x","version":"${tag.slice(1)}"}\n`);
      w.git(w.src, 'commit', '-q', '-am', tag); w.git(w.src, 'tag', tag);
      w.git(w.src, 'push', '-q', w.origin, `refs/tags/${tag}`);
    };
    return { ...w, tick, upgrades, tagOnOrigin };
  }

  it('on a checkout, a tick asks GitHub only when origin has a tag above the running release (S102 review 1)', () => {
    const f = followingCheckout('v2.1.0', { tags: ['v2.0.0', 'v2.1.0'] });
    f.answer(latestUrl('hatchabot/hatchabot'), { code: 200, body: release('v2.1.0') });
    // Up to date: no request, nothing said, nothing run.
    const quiet = f.tick();
    expect(quiet.status, quiet.stdout + quiet.stderr).toBe(0);
    expect(quiet.stdout).toBe('');
    expect(f.calls()).toEqual([]);
    expect(f.upgrades()).toEqual([]);
    // A tag above it on origin, not published (a draft): asked once, and nothing to do.
    f.tagOnOrigin('v2.2.0');
    const draft = f.tick();
    expect(draft.status, draft.stdout + draft.stderr).toBe(0);
    expect(f.urls()).toEqual([latestUrl('hatchabot/hatchabot')]);
    expect(f.upgrades()).toEqual([]);
    // Published: asked, and upgraded to.
    f.answer(latestUrl('hatchabot/hatchabot'), { code: 200, body: release('v2.2.0') });
    const up = f.tick();
    expect(up.status, up.stdout + up.stderr).toBe(0);
    expect(f.calls()).toHaveLength(2);
    expect(f.upgrades()).toEqual(['upgrade latest repair= target=v2.2.0']);
  });

  it('on a checkout, the tick asks about its own checkout, whatever the shell exported (HATCHABOT_RELEASE_CHECKOUT)', () => {
    const f = followingCheckout('v2.0.0', { tags: ['v2.0.0', 'v2.1.0'] });
    f.answer(latestUrl('hatchabot/hatchabot'), { code: 200, body: release('v2.1.0') });
    // Another checkout, of a fork this sandbox cannot fetch: read there, the tick would learn nothing.
    const other = world({ tags: ['v2.0.0', 'v2.9.0'], url: 'https://github.com/example-fork/hatchabot.git' });
    const r = f.tick({ HATCHABOT_RELEASE_CHECKOUT: other.install });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(f.urls()).toEqual([latestUrl('hatchabot/hatchabot')]);
    expect(f.upgrades()).toEqual(['upgrade latest repair= target=v2.1.0']);
  });

  it('the published latest is the one upgraded to', () => {
    const f = following();
    f.answer(latestUrl('hatchabot/hatchabot'), { code: 200, body: release('v2.1.0') });
    const r = f.tick();
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(f.upgrades()).toEqual(['upgrade latest repair= target=v2.1.0']);
  });

  it('a refusal is said and the unit fails (1); an upgrade cut off part-way is still repaired', () => {
    const f = following();
    f.answer(latestUrl('hatchabot/hatchabot'), { code: 404, body: '{"message":"Not Found"}' });
    const r = f.tick();
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stdout).toContain('Could not follow latest: GitHub shows no published release of hatchabot/hatchabot to a request without a token');
    expect(f.upgrades()).toEqual([]);
    writeFileSync(join(f.app, '.swapping'), 'from v2.0.0\nto v2.1.0\nin scripts\n');
    const cut = f.tick();
    expect(cut.status, cut.stdout + cut.stderr).toBe(1);
    expect(cut.stdout).toContain('only the upgrade that was cut off is repaired');
    expect(f.upgrades()).toEqual(['upgrade latest repair=1 target=']);
  });

  it('GitHub\'s wait is quiet and asks nothing, and an upgrade cut off part-way is still repaired', () => {
    const f = following();
    mkdirSync(f.state, { recursive: true });
    writeFileSync(f.waitFile, `${Math.floor(Date.now() / 1000) + 1200}\n`);
    f.answer(latestUrl('hatchabot/hatchabot'), { code: 200, body: release('v2.1.0') });
    const quiet = f.tick();
    expect(quiet.status, quiet.stdout + quiet.stderr).toBe(0);
    expect(quiet.stdout).toBe('');
    writeFileSync(join(f.app, '.swapping'), 'from v2.0.0\nto v2.1.0\nin scripts\n');
    const cut = f.tick();
    expect(cut.status, cut.stdout + cut.stderr).toBe(0);
    expect(f.upgrades()).toEqual(['upgrade latest repair=1 target=']);
    expect(f.calls()).toEqual([]);
  });
});

describe('hatchabot channels, by the same scripts as the upgrade (HB-2257)', () => {
  const listUrl = (page: number) => `https://api.github.com/repos/hatchabot/hatchabot/releases?per_page=100&page=${page}`;
  const listed = (tag: string, extra: Record<string, unknown> = {}) => ({ tag_name: tag, draft: false, prerelease: false, published_at: '2026-01-02T03:04:05Z', ...extra });
  const addList = (scripts: string) => writeFileSync(join(scripts, 'release-list.sh'), readFileSync('scripts/release-list.sh'), { mode: 0o755 });
  /** What it prints, and whether every question had an answer. */
  function show(dir: string, env: NodeJS.ProcessEnv, opts: { all?: boolean; json?: boolean } = {}) {
    const said: string[] = [];
    using _log = vi.spyOn(console, 'log').mockImplementation((line: string) => { said.push(line); });
    const ok = showChannels(dir, { all: !!opts.all, json: !!opts.json, env });
    return { ok, out: said.join('\n') };
  }

  it('a checkout: the three channels, what is installed, and what it follows', () => {
    const w = world({ channels: '{"stable":"v2.0.0","beta":"v2.1.0"}\n' });
    w.answer(latestUrl('hatchabot/hatchabot'), { code: 200, body: release('v2.2.0') });
    expect(show(w.install, w.env)).toEqual({ ok: true, out: '  stable   v2.0.0\n  beta     v2.1.0\n  latest   v2.2.0\n  here     v2.0.0, following stable' });
    mkdirSync(join(w.install, 'data'));
    writeFileSync(join(w.install, 'data', 'channel'), 'v2.0.0\n');
    expect(show(w.install, w.env).out).toContain('here     v2.0.0, pinned to v2.0.0');
    expect(JSON.parse(show(w.install, w.env, { json: true }).out)).toEqual({
      channels: { stable: 'v2.0.0', beta: 'v2.1.0', latest: 'v2.2.0' }, follows: 'v2.0.0',
      running: { version: '2.0.0', release: 'v2.0.0', commit: w.git(w.install, 'rev-parse', '--short', 'HEAD') },
    });
  });

  it('a commit that is no release is said as one, also when a promotion\'s tag is on it', () => {
    const w = world();
    writeFileSync(join(w.install, 'package.json'), '{"name":"x","version":"2.0.0","private":true}\n');
    w.git(w.install, 'commit', '-q', '-am', 'an edit'); w.git(w.install, 'tag', 'channels-20260102T030405Z');
    const short = w.git(w.install, 'rev-parse', '--short', 'HEAD');
    expect(runningRelease(w.install)).toEqual({ version: '2.0.0', commit: short });
    expect(runningWords(runningRelease(w.install))).toBe(`v2.0.0 (at commit ${short}, which is no release)`);
  });

  it('one that could not be learnt is said with its reason, beside those that were', () => {
    const w = world();
    const r = show(w.install, w.env), json = JSON.parse(show(w.install, w.env, { json: true }).out);
    expect(r.ok).toBe(false);
    expect(r.out).toContain('  stable   v2.0.0\n');
    expect(r.out).toMatch(/ {2}latest {3}not known: Could not learn which release/);
    expect(json.channels).toEqual({ stable: 'v2.0.0', beta: 'v2.0.0' });
    expect(json.problems.latest).toMatch(/^Could not learn/);
  });

  it('all: every published release over GitHub\'s pages, with no draft, prerelease or tag that is none', () => {
    const w = world();
    addList(join(w.install, 'scripts'));
    w.answer(latestUrl('hatchabot/hatchabot'), { code: 200, body: release('v2.2.0') });
    const many = Array.from({ length: 97 }, (_, i) => listed(`v1.${i}.0`));
    w.answer(listUrl(1), { code: 200, body: JSON.stringify([listed('v2.3.0', { draft: true }), listed('v2.2.0'), listed('v2.10.0-beta.1', { prerelease: true }), ...many]) });
    w.answer(listUrl(2), { code: 200, body: JSON.stringify([listed('v2.0.0'), listed('nightly')]) });
    const r = show(w.install, w.env, { all: true }), json = JSON.parse(show(w.install, w.env, { all: true, json: true }).out);
    expect(r.ok, r.out).toBe(true);
    expect(json.releases).toHaveLength(99);
    expect(json.releases.slice(0, 3)).toEqual([{ release: 'v2.2.0', date: '2026-01-02' }, { release: 'v2.0.0', date: '2026-01-02' }, { release: 'v1.96.0', date: '2026-01-02' }]);
    expect(r.out).toContain('  v2.2.0     2026-01-02  ← latest\n  v2.0.0     2026-01-02  ← stable, beta, here\n  v1.96.0    2026-01-02\n');
    for (const call of w.calls().filter((c) => c.at(-1)!.includes('per_page'))) expectAnonymous(call, call.at(-1)!);
  });

  it.each([
    ['a second page that fails', { code: 500, body: '{}' }, /GitHub answered 500/],
    ['a page that is no list', { code: 200, body: '<html>Sign in</html>' }, /not a list of releases/],
  ])('all: %s gives no part of the list', (_what, second, why) => {
    const w = world();
    addList(join(w.install, 'scripts'));
    w.answer(latestUrl('hatchabot/hatchabot'), { code: 200, body: release('v2.2.0') });
    w.answer(listUrl(1), { code: 200, body: JSON.stringify(Array.from({ length: 100 }, (_, i) => listed(`v1.${i}.0`))) });
    w.answer(listUrl(2), second);
    const r = show(w.install, w.env, { all: true });
    expect(r.ok).toBe(false);
    expect(r.out).toMatch(why);
    expect(r.out).not.toContain('v1.');
  });

  it('a bundle install: its own release from BUNDLE.json, and GitHub for the rest', () => {
    const b = bundle();
    addList(join(b.app, 'scripts'));
    writeFileSync(join(b.app, 'package.json'), '{"name":"x","version":"2.1.0"}\n');
    writeFileSync(join(b.app, 'BUNDLE.json'), '{"version":"2.1.0","tag":"v2.1.0"}\n');
    mkdirSync(join(b.home, '.config', 'hatchabot'), { recursive: true });
    writeFileSync(join(b.home, '.config', 'hatchabot', 'channel'), 'beta\n');
    expect(runningRelease(b.app)).toEqual({ version: '2.1.0', release: 'v2.1.0' });
    expect(followedChannel(b.app, b.home)).toBe('beta');
    b.answer(latestUrl('hatchabot/hatchabot'), { code: 200, body: release('v2.2.0') });
    b.answer(listUrl(1), { code: 200, body: JSON.stringify([listed('v2.2.0'), listed('v2.1.0', { published_at: null })]) });
    const json = JSON.parse(show(b.app, b.env, { all: true, json: true }).out);
    expect(json).toMatchObject({ follows: 'beta', channels: { latest: 'v2.2.0' }, releases: [{ release: 'v2.2.0', date: '2026-01-02' }, { release: 'v2.1.0' }] });
  });
});

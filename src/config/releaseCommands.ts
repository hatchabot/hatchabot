import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * `hatchabot --version`, `versions` and `channels` (HB-2257): which release is installed here, and where
 * the channels point. An install runs one release at a time, so `versions` has one line. What a channel names is
 * asked of scripts/release-target.sh, which the upgrade and the installer go by, so the three never disagree.
 */

export interface RunningRelease { version: string; release?: string; commit?: string }

const read = (path: string): string | undefined => { try { return readFileSync(path, 'utf8'); } catch { return undefined; } };

/** The release the install in `dir` is on: `release` when it is exactly one, else the version its package.json has and its commit. */
export function runningRelease(dir: string): RunningRelease {
  const version = String(JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version);
  if (!existsSync(join(dir, '.git'))) {
    const tag = /"tag":\s*"(v[^"]+)"/.exec(read(join(dir, 'BUNDLE.json')) ?? '')?.[1];
    return { version, ...(tag ? { release: tag } : {}) };
  }
  const git = (...args: string[]) => {
    const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
    return r.status === 0 ? r.stdout.trim() || undefined : undefined;
  };
  const release = git('describe', '--tags', '--exact-match', '--match', 'v[0-9]*'), commit = git('rev-parse', '--short', 'HEAD');
  return { version, ...(release ? { release } : {}), ...(commit ? { commit } : {}) };
}

export const runningWords = (r: RunningRelease): string =>
  r.release ?? (r.commit ? `v${r.version} (at commit ${r.commit}, which is no release)` : `v${r.version}`);

/** The channel this install follows, or the version it is pinned to, as scripts/upgrade.sh reads it. */
export function followedChannel(dir: string, home = homedir()): string {
  for (const f of [join(dir, 'data', 'channel'), join(home, '.config', 'hatchabot', 'channel')]) {
    const said = read(f);
    if (said !== undefined) return said.replace(/\s/g, '') || 'stable';
  }
  return 'stable';
}

/** One of the release scripts' answers: what it printed, or why it has none. */
function ask(dir: string, env: NodeJS.ProcessEnv, script: string, ...args: string[]): { out: string } | { why: string } {
  const r = spawnSync('bash', [join(dir, 'scripts', script), ...args], { encoding: 'utf8', env: { ...env, HATCHABOT_RELEASE_CHECKOUT: '' } });
  if (r.status === 0 && r.stdout.trim()) return { out: r.stdout.trim() };
  return { why: r.stderr.trim().split('\n').at(-1) || r.error?.message || `scripts/${script} ended with ${r.status ?? r.signal}` };
}

export function showVersions(dir: string, json: boolean): void {
  const running = runningRelease(dir);
  if (json) console.log(JSON.stringify({ installed: [{ ...running, path: dir, default: true, running: true }] }, null, 2));
  else console.log(`  ${runningWords(running)}  ${dir}  (the default, and what this command runs)`);
}

/** Prints where the channels point; false when one of its questions had no answer, which it says. */
export function showChannels(dir: string, opts: { all: boolean; json: boolean; env?: NodeJS.ProcessEnv }): boolean {
  const env = opts.env ?? process.env, running = runningRelease(dir), follows = followedChannel(dir, env.HOME);
  const pointed: Record<string, string> = {}, problems: Record<string, string> = {};
  // One after the other: on a checkout each fetches into the same clone.
  for (const name of ['stable', 'beta', 'latest']) {
    const a = ask(dir, env, 'release-target.sh', name);
    if ('out' in a) pointed[name] = a.out; else problems[name] = a.why;
  }
  let releases: Array<{ release: string; date?: string }> | undefined;
  if (opts.all) {
    const a = ask(dir, env, 'release-list.sh');
    if ('out' in a) releases = a.out.split('\n').map((l) => l.split(' ')).map(([release, date]) => ({ release: release!, ...(date && date !== '-' ? { date } : {}) }));
    else problems.all = a.why;
  }
  const answered = !Object.keys(problems).length;
  if (opts.json) {
    console.log(JSON.stringify({ channels: pointed, running, follows, ...(releases ? { releases } : {}), ...(answered ? {} : { problems }) }, null, 2));
    return answered;
  }
  for (const name of ['stable', 'beta', 'latest']) console.log(`  ${name.padEnd(8)} ${pointed[name] ?? `not known: ${problems[name]}`}`);
  console.log(`  ${'here'.padEnd(8)} ${runningWords(running)}, ${['stable', 'beta', 'latest'].includes(follows) ? `following ${follows}` : `pinned to ${follows}`}`);
  if (releases) {
    console.log('');
    for (const r of releases) {
      const marks = [...Object.entries(pointed).filter(([, v]) => v === r.release).map(([name]) => name), ...(r.release === running.release ? ['here'] : [])];
      console.log(`  ${r.release.padEnd(10)} ${(r.date ?? '').padEnd(10)}${marks.length ? `  ← ${marks.join(', ')}` : ''}`);
    }
  } else if (opts.all) console.log(`\n  Every release: not known: ${problems.all}`);
  return answered;
}

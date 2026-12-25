import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ghProjection } from './helpers/ghProjection.js';
import { pathEntry, readerHome, scriptEnv, shellWord } from './helpers/scriptEnv.js';

// Every test here runs real shell scripts (git, bash, a fake gh) in a sandbox. On the
// self-hosted runner CI shares the machine with other work, and vitest's 5 s was not
// enough under load (land, promote, release, first-run-link; 2026-10-23).
vi.setConfig({ testTimeout: 30_000 });

/**
 * scripts/land.sh in a sandbox: a throwaway repo with a local bare "origin",
 * a temp HOME, hooks off, and a fake gh whose merge moves origin's main to
 * the pull request's branch (as a rebase merge would when main has not
 * moved). The dev repo has no required-check rule. With `required`, GitHub
 * requires a subset and may still be waiting for approval.
 */
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

/** A gitleaks stand-in: finds nothing, a value in the new commits or in the tree, or cannot run. */
type Gitleaks = 'clean' | 'commit-hit' | 'tree-hit' | 'broken';

/** The gitleaks version CI's secrets job pins (the V= of its step), from the real workflow. */
const CI_GITLEAKS = /name: gitleaks on the new commits[\s\S]*?\bV=([0-9][0-9.]*)/.exec(readFileSync('.github/workflows/ci.yml', 'utf8'))![1]!;

// CI's privacy job runs only on the public repo. Omit each private job in
// turn, including any new job declared in either workflow.
function privateJobs(file: string, yaml = readFileSync(`.github/workflows/${file}`, 'utf8')) {
  const blocks = yaml.split('\njobs:\n')[1]!.split(/^  (?=[\w-]+:)/m).slice(1);
  return blocks.flatMap(block => {
    const id = block.split(':', 1)[0]!;
    if (file === 'ci.yml' && id === 'privacy') return [];
    const name = /^    name: (.+)$/m.exec(block)?.[1]?.trim();
    if (!name) return [id];
    // ciShards.test.ts checks that the private matrix has one job.
    if (name.startsWith('${{')) {
      const single = /^\$\{\{ strategy\.job-total > 1 && format\(.+\) \|\| '([^']+)' \}\}$/.exec(name);
      if (!single) throw new Error(`Check the private display name of ${file} / ${id}: ${name}`);
      return [single[1]!];
    }
    return [name.replace(/^(['"])(.*)\1$/, '$2')];
  });
}
const ciJobs = privateJobs('ci.yml');
const kitJobs = privateJobs('kit-checks.yml');
type PrState = 'merge' | 'fail' | 'kitfail' | 'close' | 'green' | 'queued' | 'runsdown'
  | 'statusdown' | 'statusonly' | 'stuck' | 'missingkit' | 'missingjob' | 'skippedjob'
  | 'neutraljob' | 'otherpr' | 'pushonly' | 'qualified' | 'changed' | 'approval'
  | 'oldgreen' | 'oldfailure' | 'queued-green' | 'failchanged' | 'changed-on-close'
  | 'changed-after-merge' | 'retargeted' | 'merged-elsewhere' | 'rebased';

function world(prState: PrState = 'merge', required = true, gitleaks?: Gitleaks, gitleaksVersion = CI_GITLEAKS, omit = '') {
  const root = readerHome('hb-land-'); dirs.push(root);
  const bin = join(root, 'bin'); mkdirSync(bin);
  // Each call logged with where it ran and GITLEAKS_CONFIG; the config it was
  // given is kept, and a dir scan lists its folder and the tree in it.
  const glLog = join(root, 'gitleaks.log');
  if (gitleaks) writeFileSync(join(bin, 'gitleaks'), `#!/bin/sh
[ "$1" != version ] || { echo "${gitleaksVersion}"; exit 0; }
echo "$1|\${GITLEAKS_CONFIG:-unset}|$*" >> ${shellWord(glLog)}
out=; prev=
for a in "$@"; do
  case "$prev" in --report-path) out="$a" ;; --config) cp "$a" ${shellWord(`${root}/config-used`)} ;; esac
  prev="$a"
done
[ "$1" != dir ] || { ls -A . > ${shellWord(`${root}/dir-root`)}; ls -A tree > ${shellWord(`${root}/dir-tree`)}; }
case "${gitleaks}:$1" in
  broken:*) echo 'FTL unknown flag: --report-template' >&2; exit 1 ;;
  commit-hit:git) printf 'b.txt:1: generic-api-key (commit 0123456789ab)\n' > "$out"; exit 3 ;;
  tree-hit:dir) printf 'tree/b.txt:1: generic-api-key\n' > "$out"; exit 3 ;;
esac
: > "$out"
`, { mode: 0o755 });
  const work = join(root, 'work');
  const repo = 'example-owner/example';
  const origin = join(work, repo + '.git'); // A local URL with the same slug as the PR.
  const url = `https://github.com/${repo}/pull/7`;
  const log = join(root, 'gh.log');
  const merged = join(root, 'merged');
  const closed = join(root, 'closed');
  const job = (name: string, conclusion = 'success') => ({ name, status: 'completed', conclusion });
  const ci = ciJobs.filter(name => omit !== `ci.yml/${name}` && !(prState === 'missingjob' && name === 'ui'))
    .map(name => job(name, name === 'ui' && prState === 'neutraljob' ? 'neutral'
      : name === 'ui' && (prState === 'skippedjob' || prState === 'oldgreen') ? 'skipped' : 'success'));
  ci.push(job('privacy', ['fail', 'stuck', 'failchanged', 'changed-on-close'].includes(prState) ? 'failure' : 'skipped'));
  if (prState === 'missingkit') ci.push(job('kit-checks'));
  const kit = kitJobs.filter(name => omit !== `kit-checks.yml/${name}`)
    .map(name => job(name, prState === 'kitfail' ? 'failure' : 'success'));
  // A workflow with no jobs is itself a failure. Keep a green unrelated
  // job so omitting a required job only tests the required-job list.
  kit.push(job('unrelated'));
  const run = (id: number, file: string, number: number, status = 'completed') => ({
    id, run_number: id, status, name: file, event: prState === 'pushonly' && id === 12 ? 'push' : 'pull_request',
    pull_requests: [{ number }],
    path: `.github/workflows/${file}${prState === 'qualified' ? '@refs/heads/main' : ''}`,
  });
  const runs = [run(11, 'ci.yml', 7, prState === 'queued' || prState === 'queued-green' ? 'queued' : 'completed')];
  if (prState !== 'missingkit') runs.push(run(12, 'kit-checks.yml', prState === 'otherpr' ? 8 : 7));
  if (prState === 'oldgreen' || prState === 'oldfailure') {
    runs.push(run(9, 'ci.yml', 7));
    writeFileSync(join(root, '9.json'), JSON.stringify({ jobs: [job('ui', prState === 'oldfailure' ? 'failure' : 'success')] }));
  }
  const statuses = prState === 'missingjob' ? [{ context: 'ui', state: 'success' }]
    : [{ context: 'external', state: 'success' }];
  writeFileSync(join(root, 'runs.json'), JSON.stringify({ workflow_runs: prState === 'statusonly' ? [] : runs }));
  writeFileSync(join(root, '11.json'), JSON.stringify({ jobs: ci }));
  writeFileSync(join(root, '12.json'), JSON.stringify({ jobs: kit }));
  writeFileSync(join(root, 'status.json'), JSON.stringify({ statuses }));
  writeFileSync(join(bin, 'gh'), `#!/usr/bin/env bash
set -eu -o pipefail
echo "$*" >> ${shellWord(log)}
${ghProjection}
remote() { git --git-dir=${shellWord(origin)} "$@"; }
branch() { remote for-each-ref --format='%(refname)' 'refs/heads/land/*'; }
advance() {
  ref=$(branch)
  old=$(remote rev-parse "$ref")
  new=$(echo Later | remote commit-tree "$old^{tree}" -p "$old")
  remote update-ref "$ref" "$new" "$old"
  echo "$new" > ${shellWord(`${root}/later`)}
}
case "$1 $2" in
  "pr create"|"pr view"|"pr merge"|"pr close"|"pr reopen")
    if [ "$2" != create ] && [ "$3" != "${url}" ]; then echo 'wrong PR' >&2; exit 1; fi
    check_repo() {
      while [ "$#" -gt 1 ]; do
        if [ "$1" = --repo ]; then [ "$2" = "${repo}" ]; return; fi
        shift
      done
      return 1
    }
    check_repo "$@" || { echo 'wrong repository' >&2; exit 1; } ;;
esac
case "$1 $2" in
  "api "*/rules/branches/main) echo '${JSON.stringify(required ? [{ type: 'required_status_checks' }] : [])}' | project "$@" ;;
  "api "*/actions/runs/11/jobs*) project "$@" < ${shellWord(`${root}/11.json`)} ;;
  "api "*/actions/runs/12/jobs*) project "$@" < ${shellWord(`${root}/12.json`)} ;;
  "api "*/actions/runs/9/jobs*) project "$@" < ${shellWord(`${root}/9.json`)} ;;
  "api "*/status)
    [ "${prState}" != statusdown ] || exit 1
    [[ "$2" == */commits/"$(cat ${shellWord(`${root}/pushed`)})"/status ]] || exit 1
    case "${prState}" in
      failchanged) advance ;;
      retargeted) touch ${shellWord(`${root}/release-base`)} ;;
    esac
    project "$@" < ${shellWord(`${root}/status.json`)} ;;
  "api "*/actions/runs\?*)
    [ "${prState}" != runsdown ] || exit 1
    ref=$(branch)
    query="&\${2#*\\?}&"
    [[ "$query" == *"&branch=\${ref#refs/heads/}&"* && "$query" == *"&head_sha=$(cat ${shellWord(`${root}/pushed`)})&"* ]] || exit 1
    project "$@" < ${shellWord(`${root}/runs.json`)}
    if [ "${prState}" = queued-green ]; then
      jq '(.workflow_runs[] | select(.id == 11)).status = "completed"' ${shellWord(`${root}/runs.json`)} > ${shellWord(`${root}/next.json`)}
      mv ${shellWord(`${root}/next.json`)} ${shellWord(`${root}/runs.json`)}
    fi ;;
  "pr create")
    remote rev-parse "$(branch)" > ${shellWord(`${root}/pushed`)}
    echo "${url}" ;;
  "pr merge")
    pushed=$(cat ${shellWord(`${root}/pushed`)})
    [[ " $* " == *" --match-head-commit $pushed "* ]] || exit 1
    if [[ " $* " == *" --auto "* ]]; then touch ${shellWord(`${root}/auto`)}; exit 0; fi
    case "${prState}" in changed|approval) advance ;; esac
    [ "${prState}" != approval ] || { echo 'review required' >&2; exit 1; }
    [ "$(remote rev-parse "$(branch)")" = "$pushed" ] || { echo 'head changed' >&2; exit 1; }
    base=main
    if [ -f ${shellWord(`${root}/release-base`)} ] || [ "${prState}" = merged-elsewhere ]; then base=release; fi
    result=$pushed
    if [ "${prState}" = rebased ]; then
      result=$(echo Rebased | remote commit-tree "$pushed^{tree}" -p "$pushed^")
      tip=$(echo Next | remote commit-tree "$pushed^{tree}" -p "$result")
    else tip=$pushed; fi
    remote update-ref "refs/heads/$base" "$tip"
    echo "$result" > ${shellWord(merged)}
    if [ "${prState}" = changed-after-merge ]; then advance; fi
    if [[ " $* " == *" --delete-branch "* ]]; then remote update-ref -d "$(branch)"; fi ;;
  "pr close")
    [ "${prState}" != stuck ] || exit 1
    if [ "${prState}" = changed-on-close ]; then advance; fi
    [[ " $* " == *" --delete-branch "* ]] && remote update-ref -d "$(branch)"
    touch ${shellWord(closed)} ;;
  "pr reopen") rm ${shellWord(closed)} ;;
  "pr view")
    state=OPEN; auto=null
    if [ -f ${shellWord(`${root}/auto`)} ]; then
      # Approval arrives after a new head. A queued auto-merge takes it.
      [ "${prState}" != approval ] || advance
      remote update-ref refs/heads/main "$(branch)"
      touch ${shellWord(merged)}; auto='{}'
    fi
    [ "${prState}" != stuck ] || auto='{}'
    if [ -f ${shellWord(merged)} ]; then state=MERGED
    elif [ -f ${shellWord(closed)} ] || [ "${prState}" = close ]; then state=CLOSED; fi
    base=main; [ ! -f ${shellWord(`${root}/release-base`)} ] || base=release
    ref=$(branch)
    if [ -n "$ref" ]; then head=$(remote rev-parse "$ref"); else head=$(cat ${shellWord(`${root}/pushed`)}); fi
    # GitHub keeps the PR's merged head even if the branch moves afterwards.
    if [ "$state" = MERGED ]; then head=$(cat ${shellWord(`${root}/pushed`)}); fi
    jq -n --arg state "$state" --arg base "$base" --arg head "$head" --argjson auto "$auto" \
      --arg oid "$(cat ${shellWord(merged)} 2>/dev/null || true)" \
      '{state:$state, baseRefName:$base, headRefOid:$head, autoMergeRequest:$auto, mergeCommit:(if $oid == "" then null else {oid:$oid} end)}' | project "$@" ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  const env = scriptEnv(join(root, 'home'), `${pathEntry(bin)}:/usr/bin:/bin`, {});
  mkdirSync(join(root, 'home'), { recursive: true });
  const git = (cwd: string, ...args: string[]) => {
    const r = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Test', '-c', 'user.email=test@example.org', ...args], { cwd, env, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  mkdirSync(join(work, 'scripts'), { recursive: true });
  git(work, 'init', '-q', '-b', 'main');
  writeFileSync(join(work, '.git/info/exclude'), '/example-owner/\n');
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  writeFileSync(join(work, 'scripts', 'land.sh'), readFileSync('scripts/land.sh'), { mode: 0o755 });
  writeFileSync(join(work, 'a.txt'), 'one\n');
  writeFileSync(join(work, '.gitleaks.toml'), '# the config on main\n');
  // The real workflow, whose gitleaks pin land.sh reads.
  mkdirSync(join(work, '.github', 'workflows'), { recursive: true });
  writeFileSync(join(work, '.github', 'workflows', 'ci.yml'), readFileSync('.github/workflows/ci.yml'));
  git(work, 'add', '.'); git(work, 'commit', '-q', '-m', 'start');
  git(work, 'remote', 'add', 'origin', repo + '.git');
  git(work, 'push', '-q', 'origin', 'main');
  const land = (...args: string[]) => spawnSync('bash', [join(work, 'scripts', 'land.sh'), '--timeout', '1', ...args], {
    cwd: work, timeout: 25_000, encoding: 'utf8', env: { ...env, GITLEAKS_CONFIG: join(root, 'a-config-of-ones-own.toml'), HATCHABOT_LAND_POLL_SECS: '0', GIT_CONFIG_COUNT: '3', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: '/dev/null', GIT_CONFIG_KEY_1: 'user.name', GIT_CONFIG_VALUE_1: 'Test', GIT_CONFIG_KEY_2: 'user.email', GIT_CONFIG_VALUE_2: 'test@example.org' },
  });
  const ghLog = () => { try { return readFileSync(log, 'utf8'); } catch { return ''; } };
  const kept = (f: string) => { try { return readFileSync(join(root, f), 'utf8'); } catch { return undefined; } };
  const gh = (...args: string[]) => spawnSync('gh', args, { cwd: work, env, encoding: 'utf8' });
  return { work, origin, git, gh, land, ghLog, glLog: () => kept('gitleaks.log') ?? '', kept };
}

describe('scripts/land.sh lands commits on main through a pull request', () => {
  it('uses the displayed private job name, including names with spaces, and falls back to the job id', () => {
    const yaml = 'name: CI\njobs:\n  ui:\n    name: Browser UI\n    steps:\n      - name: Start Chrome\n  lint:\n    runs-on: ubuntu-latest\n';
    expect(privateJobs('ci.yml', yaml)).toEqual(['Browser UI', 'lint']);
  });

  it('the gh fixture rejects a different PR or repository for every PR operation after creation', () => {
    const w = world('green', false);
    w.git(w.work, 'commit', '--allow-empty', '-qm', 'Candidate');
    expect(w.land('--no-wait').status).toBe(3);
    const url = 'https://github.com/example-owner/example/pull/7';
    for (const op of ['view', 'merge', 'close']) {
      for (const [target, repo, why] of [
        [url.replace('/7', '/8'), 'example-owner/example', 'wrong PR'],
        [url, 'example-owner/other', 'wrong repository'],
      ] as const) {
        const r = w.gh('pr', op, target, '--repo', repo);
        expect(r.status).toBe(1);
        expect(r.stderr).toContain(why);
      }
    }
  });

  it('pushes a branch, opens the pull request, asks for a rebase merge, and brings main to what landed', () => {
    const w = world('merge');
    writeFileSync(join(w.work, 'b.txt'), 'two\n'); w.git(w.work, 'add', 'b.txt'); w.git(w.work, 'commit', '-q', '-m', 'Add b');
    writeFileSync(join(w.work, 'scratch.txt'), 'not committed\n'); // work in progress stays put
    const r = w.land('--footer', 'Made by a test');
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('✓ landed 1 commit(s): https://github.com/example-owner/example/pull/7');
    expect(w.ghLog()).toMatch(/pr create --repo .* --base main --head land\/\S+ --title Add b --body - Add b\s+Made by a test/);
    expect(w.ghLog()).not.toContain('--auto');
    expect(w.ghLog()).toContain(`--rebase --match-head-commit ${w.git(w.work, 'rev-parse', 'HEAD')}`);
    expect(w.git(w.work, 'rev-parse', 'HEAD')).toBe(w.git(w.origin, 'rev-parse', 'main'));
    expect(readFileSync(join(w.work, 'scratch.txt'), 'utf8')).toBe('not committed\n');
  });

  it('--no-wait with nothing that will merge it (the dev repo): not "landed", exit 3, with the command (HB-0439)', () => {
    const w = world('green', false);
    writeFileSync(join(w.work, 'b.txt'), 'two\n'); w.git(w.work, 'add', 'b.txt'); w.git(w.work, 'commit', '-q', '-m', 'Add b');
    const before = w.git(w.origin, 'rev-parse', 'main');
    const r = w.land('--no-wait');
    expect(r.status, r.stdout + r.stderr).toBe(3);
    expect(r.stdout).not.toContain('merging it (rebase) here');
    expect(r.stderr).toContain('Nothing will merge https://github.com/example-owner/example/pull/7 by itself');
    expect(r.stderr).toMatch(/gh pr merge https:\/\/github\.com\/example-owner\/example\/pull\/7 --repo \S+ --rebase/);
    expect(r.stderr).toContain('git pull --rebase');
    expect(w.git(w.origin, 'rev-parse', 'main')).toBe(before);
    expect(w.ghLog()).not.toMatch(/pr merge \S+ --repo \S+ --rebase/);
  });

  it('--no-wait leaves an already green PR open and names the exact head to merge, even with required checks', () => {
    const w = world('green', true);
    w.git(w.work, 'commit', '--allow-empty', '-qm', 'Candidate');
    const sha = w.git(w.work, 'rev-parse', 'HEAD');
    const r = w.land('--no-wait');
    expect(r.status, r.stderr).toBe(3);
    expect(r.stderr).toContain('Its checks passed: gh pr merge');
    expect(r.stderr).toContain(`--match-head-commit ${sha}`);
    expect(w.ghLog()).not.toContain('pr merge ');
  });

  it('--no-wait reports a failed required check, closes the PR and deletes its branch (exit 1)', () => {
    const w = world('kitfail', true);
    const help = w.land('--help');
    expect(help.status).toBe(0);
    expect(help.stdout).toContain('Merge queues are unsupported');
    expect(help.stdout.replace(/\s+/g, ' ')).toContain('A failed check closes the pull request and deletes its branch if the head still matches (exit 1)');
    w.git(w.work, 'commit', '--allow-empty', '-qm', 'Candidate');
    const r = w.land('--no-wait');
    expect(r.status, r.stderr).toBe(1);
    expect(r.stderr).toContain('Check(s) failed: kit-checks');
    expect(r.stderr).toContain('the pull request is closed');
    expect(w.git(w.origin, 'for-each-ref', '--format=%(refname)', 'refs/heads/land/')).toBe('');
    expect(w.ghLog()).not.toContain('pr merge ');
  });

  it('nothing to land: says so and does nothing', () => {
    const w = world('merge');
    const r = w.land();
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('Nothing to land');
    expect(w.ghLog()).toBe('');
  });

  it.each(['failchanged', 'changed-on-close'] as const)('keeps the newer head and its PR open on failure (%s)', state => {
    const w = world(state);
    const before = w.git(w.origin, 'rev-parse', 'main');
    w.git(w.work, 'commit', '--allow-empty', '-qm', 'Candidate');
    const r = w.land();
    expect(r.status, r.stderr).toBe(3);
    expect(r.stderr).toContain('head changed');
    expect(w.kept('closed')).toBeUndefined();
    if (state === 'failchanged') expect(w.ghLog()).not.toContain('pr close ');
    expect(w.git(w.origin, 'for-each-ref', '--format=%(objectname)', 'refs/heads/land/')).toBe(w.kept('later')!.trim());
    expect(w.git(w.origin, 'rev-parse', 'main')).toBe(before);
  });

  it('a branch updated after the merge survives cleanup of the checked head', () => {
    const w = world('changed-after-merge');
    w.git(w.work, 'commit', '--allow-empty', '-qm', 'Candidate');
    const r = w.land();
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('✓ landed');
    expect(w.git(w.origin, 'for-each-ref', '--format=%(objectname)', 'refs/heads/land/')).toBe(w.kept('later')!.trim());
  });

  it('rechecks the base after inspecting jobs and leaves a retargeted PR open', () => {
    const w = world('retargeted');
    const before = w.git(w.origin, 'rev-parse', 'main');
    w.git(w.work, 'commit', '--allow-empty', '-qm', 'Candidate');
    const r = w.land('--timeout', '0');
    expect(r.status, r.stderr).toBe(3);
    expect(r.stderr).toContain('targets release');
    expect(r.stdout).not.toContain('✓ landed');
    expect(w.ghLog()).not.toMatch(/pr (merge|close) /);
    expect(w.git(w.origin, 'rev-parse', 'main')).toBe(before);
  });

  it('a reported merge whose commit is absent from origin/main cannot be reported as landed', () => {
    const w = world('merged-elsewhere');
    const before = w.git(w.origin, 'rev-parse', 'main');
    w.git(w.work, 'commit', '--allow-empty', '-qm', 'Candidate');
    const r = w.land();
    expect(r.status, r.stderr).toBe(3);
    expect(r.stderr).toContain('on origin/main');
    expect(r.stdout).not.toContain('✓ landed');
    expect(w.git(w.origin, 'rev-parse', 'main')).toBe(before);
  });

  it('confirms a rebased merge at timeout zero even if main has already advanced', () => {
    const w = world('rebased');
    writeFileSync(join(w.work, 'b.txt'), 'two\n');
    w.git(w.work, 'add', 'b.txt'); w.git(w.work, 'commit', '-qm', 'Candidate');
    const head = w.git(w.work, 'rev-parse', 'HEAD');
    const r = w.land('--timeout', '0');
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('✓ landed');
    expect(w.kept('merged')!.trim()).not.toBe(head);
    expect(w.git(w.origin, 'rev-parse', 'main^')).toBe(w.kept('merged')!.trim());
    expect(w.git(w.work, 'rev-parse', 'HEAD')).toBe(w.git(w.origin, 'rev-parse', 'main'));
    expect(w.ghLog().match(/^pr merge /gm)).toHaveLength(1);
  });

  it('a failed check is named, exit 1, and the pull request is closed so nothing merges later', () => {
    const w = world('fail');
    writeFileSync(join(w.work, 'b.txt'), 'two\n'); w.git(w.work, 'add', 'b.txt'); w.git(w.work, 'commit', '-q', '-m', 'Add b');
    const r = w.land();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('Check(s) failed: privacy');
    expect(r.stderr).toContain('the pull request is closed'); // GitHub said so
    expect(w.ghLog()).not.toContain('--auto');
    expect(w.ghLog()).toMatch(/pr close \S+ --repo \S+/);
  });

  it('a failed check whose pull request GitHub does not close is said as still open, exit 3 (audit #046)', () => {
    const w = world('stuck');
    writeFileSync(join(w.work, 'b.txt'), 'two\n'); w.git(w.work, 'add', 'b.txt'); w.git(w.work, 'commit', '-q', '-m', 'Add b');
    const r = w.land();
    expect(r.status, r.stdout + r.stderr).toBe(3);
    expect(r.stderr).toContain('Check(s) failed: privacy');
    expect(r.stderr).not.toContain('the pull request is closed');
    expect(r.stderr).toContain('closing the pull request failed: https://github.com/example-owner/example/pull/7 is still open, with auto-merge on');
    expect(r.stderr).toContain('gh pr close https://github.com/example-owner/example/pull/7');
    expect(w.ghLog()).toMatch(/pr close \S+ --repo \S+/);
  });

  it('the kit checks (kit-checks, its own workflow) count: a hit there is a failed check, never merged', () => {
    const w = world('kitfail', false);
    writeFileSync(join(w.work, 'b.txt'), 'two\n'); w.git(w.work, 'add', 'b.txt'); w.git(w.work, 'commit', '-q', '-m', 'Add b');
    const r = w.land();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('Check(s) failed: kit-checks');
    expect(w.ghLog()).not.toMatch(/pr merge \S+ --repo \S+ --rebase/);
    expect(w.ghLog()).toMatch(/pr close \S+ --repo \S+/);
    expect(w.git(w.origin, 'rev-parse', 'main')).not.toBe(w.git(w.work, 'rev-parse', 'HEAD'));
  });

  it('no required checks (the dev repo): waits for every check to pass, skipped ones too, then merges itself', () => {
    const w = world('green', false);
    writeFileSync(join(w.work, 'b.txt'), 'two\n'); w.git(w.work, 'add', 'b.txt'); w.git(w.work, 'commit', '-q', '-m', 'Add b');
    const r = w.land();
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('merging it (rebase) here once every check has passed');
    expect(w.ghLog()).not.toContain('--auto');
    expect(w.ghLog()).toMatch(/pr merge \S+ --repo \S+ --rebase/);
    expect(w.git(w.work, 'rev-parse', 'HEAD')).toBe(w.git(w.origin, 'rev-parse', 'main'));
  });

  for (const [state, job] of [
    ['otherpr', 'kit-checks'], ['pushonly', 'kit-checks'], ['missingkit', 'kit-checks'], ['missingjob', 'ui'], ['skippedjob', 'ui'], ['neutraljob', 'ui'],
  ] as const) {
    it(`${state}: names the required job and leaves origin/main in place`, () => {
      const w = world(state, false);
      w.git(w.work, 'commit', '--allow-empty', '-qm', 'Candidate');
      const before = w.git(w.origin, 'rev-parse', 'main');
      const r = w.land('--timeout', '0');
      expect(r.status, r.stdout + r.stderr).toBe(3);
      expect(r.stderr).toContain(`${job} (no successful job)`);
      expect(w.ghLog()).not.toContain('pr merge ');
      expect(w.git(w.origin, 'rev-parse', 'main')).toBe(before);
    });
  }

  it('--no-wait cannot hand the merge to GitHub while an expected workflow is absent', () => {
    const w = world('missingkit', true);
    w.git(w.work, 'commit', '--allow-empty', '-qm', 'Candidate');
    const r = w.land('--no-wait');
    expect(r.status, r.stderr).toBe(3);
    expect(r.stderr).toContain('kit-checks');
    expect(w.ghLog()).not.toContain('pr merge ');
  });

  it('a run not started yet keeps it waiting: never merged, exit 3 at the timeout', () => {
    const w = world('queued', false);
    writeFileSync(join(w.work, 'b.txt'), 'two\n'); w.git(w.work, 'add', 'b.txt'); w.git(w.work, 'commit', '-q', '-m', 'Add b');
    const r = w.land('--timeout', '0');
    expect(r.status, r.stdout + r.stderr).toBe(3);
    expect(r.stderr).toContain('CI / test (no successful job)');
    expect(w.ghLog()).not.toContain('pr merge ');
    expect(w.ghLog()).toContain(`&head_sha=${w.git(w.work, 'rev-parse', 'HEAD')}&`);
  });

  it('waits through a queued run and merges exactly once after the green poll', () => {
    const w = world('queued-green', false);
    w.git(w.work, 'commit', '--allow-empty', '-qm', 'Candidate');
    const r = w.land();
    expect(r.status, r.stderr).toBe(0);
    const calls = w.ghLog().split('\n');
    const polls = calls.flatMap((line, i) => line.includes('/actions/runs?') ? [i] : []);
    const jobs = calls.findIndex(line => line.includes('/11/jobs'));
    const merges = calls.flatMap((line, i) => line.startsWith('pr merge ') ? [i] : []);
    expect(polls).toHaveLength(2);
    expect(jobs).toBeGreaterThan(polls[1]!);
    expect(merges).toHaveLength(1);
    expect(merges[0]).toBeGreaterThan(jobs);
  });

  it.each(['oldgreen', 'oldfailure'] as const)('judges only the newest CI run on this PR and SHA (%s)', state => {
    const w = world(state, false);
    w.git(w.work, 'commit', '--allow-empty', '-qm', 'Candidate');
    const r = state === 'oldgreen' ? w.land('--timeout', '0') : w.land();
    if (state === 'oldgreen') {
      expect(r.status, r.stderr).toBe(3);
      expect(r.stderr).toContain('ui (no successful job)');
      expect(w.ghLog()).not.toContain('pr merge ');
    } else {
      expect(r.status, r.stderr).toBe(0);
      expect(w.git(w.origin, 'rev-parse', 'main')).toBe(w.git(w.work, 'rev-parse', 'HEAD'));
    }
  });

  for (const [workflow, jobs] of [['ci.yml', ciJobs], ['kit-checks.yml', kitJobs]] as const) {
    it.each(jobs)(`requires ${workflow} / %s even when every other job passes`, name => {
      const w = world('green', true, undefined, CI_GITLEAKS, `${workflow}/${name}`);
      w.git(w.work, 'commit', '--allow-empty', '-qm', 'Candidate');
      const r = w.land('--timeout', '0');
      expect(r.status, r.stderr).toBe(3);
      expect(r.stderr).toContain(`${name} (no successful job)`);
      expect(w.ghLog()).not.toContain('pr merge ');
    });
  }

  it('accepts a workflow path with a ref suffix', () => {
    const w = world('qualified');
    w.git(w.work, 'commit', '--allow-empty', '-qm', 'Candidate');
    const r = w.land();
    expect(r.status, r.stderr).toBe(0);
  });

  // A read that fails is pending, never nothing: the other source's green
  // alone passed the gate, and land.sh is the dev repo's only gate (A01).
  for (const [state, why] of [
    ['runsdown', 'the Actions runs cannot be read, though a commit status is green'],
    ['statusdown', 'the commit statuses cannot be read, though every job passed'],
    ['statusonly', 'no Actions run yet, only a green commit status'],
  ] as const) {
    it(`${why}: never merged, exit 3 at the timeout`, () => {
      const w = world(state, false);
      writeFileSync(join(w.work, 'b.txt'), 'two\n'); w.git(w.work, 'add', 'b.txt'); w.git(w.work, 'commit', '-q', '-m', 'Add b');
      const r = w.land('--timeout', '0');
      expect(r.status, r.stdout + r.stderr).toBe(3);
      expect(r.stderr).toContain('Still waiting');
      expect(w.ghLog()).not.toMatch(/pr merge \S+ --repo \S+ --rebase/);
      expect(w.git(w.origin, 'rev-parse', 'main')).not.toBe(w.git(w.work, 'rev-parse', 'HEAD'));
    });
  }

  it.each(['changed', 'approval'] as const)('keeps main in place if the checked head moves (%s)', state => {
    const w = world(state, state === 'approval');
    const before = w.git(w.origin, 'rev-parse', 'main');
    w.git(w.work, 'commit', '--allow-empty', '-qm', 'Candidate');
    const sha = w.git(w.work, 'rev-parse', 'HEAD');
    const r = w.land();
    expect(r.status, r.stderr).toBe(1);
    expect(r.stderr).toContain(state === 'approval' ? 'review required' : 'head changed');
    expect(w.ghLog()).toContain(`--match-head-commit ${sha}`);
    expect(w.ghLog()).not.toContain('--auto');
    expect(w.git(w.origin, 'for-each-ref', '--format=%(objectname)', 'refs/heads/land/')).not.toBe(sha);
    expect(w.git(w.origin, 'rev-parse', 'main')).toBe(before);
  });

  it('more than 100 commits is refused before anything is pushed', () => {
    const w = world('merge');
    for (let i = 0; i < 101; i++) w.git(w.work, 'commit', '-q', '--allow-empty', '-m', `c${i}`);
    const r = w.land();
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('more than GitHub rebase-merges at once');
    expect(w.ghLog()).toBe('');
  });

  describe("CI's gitleaks scans, before anything is pushed (HB-0852)", () => {
    const addB = (w: ReturnType<typeof world>) => {
      writeFileSync(join(w.work, 'b.txt'), 'two\n');
      writeFileSync(join(w.work, '.gitleaks.toml'), '# this change loosens it\n');
      w.git(w.work, 'add', '.'); w.git(w.work, 'commit', '-q', '-m', 'Add b');
    };
    const nothingPushed = (w: ReturnType<typeof world>, before: string) => {
      expect(w.ghLog()).toBe('');
      expect(w.git(w.origin, 'rev-parse', 'main')).toBe(before);
      expect(w.git(w.origin, 'for-each-ref', '--format=%(refname)', 'refs/heads/land/')).toBe('');
    };

    it('without gitleaks: says the scan was skipped, and lands', () => {
      const w = world('merge');
      addB(w);
      const r = w.land();
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(r.stdout).toContain('• gitleaks is not installed, so the secrets scan CI runs was skipped here (CI still runs it).');
    });

    it("finding nothing: the new commits with main's config, then the tree alone with the default rules, and it lands", () => {
      const w = world('merge', true, 'clean');
      addB(w);
      const r = w.land();
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(r.stdout).toContain("✓ gitleaks: nothing in the new commits or the tree, as CI's secrets job scans them");
      // The version CI pins: nothing said of it.
      expect(r.stdout).not.toContain('• gitleaks here is');
      expect(r.stdout).not.toContain("CI's gitleaks version was not found");
      const [commits, tree] = w.glLog().trim().split('\n');
      expect(commits).toMatch(/^git\|.*\|git --log-opts=origin\/main\.\.HEAD --config \S+ --redact --no-banner --exit-code 3 /);
      // The config as main has it, not as the change made it.
      expect(w.kept('config-used')).toBe('# the config on main\n');
      // The tree in a folder with no config or ignore list beside it, and none named.
      expect(tree).toMatch(/^dir\|unset\|dir \. --redact --no-banner --exit-code 3 /);
      expect(tree).not.toContain('--config');
      expect(w.kept('dir-root')).toBe('tree\n');
      expect(w.kept('dir-tree')!.split('\n')).toEqual(expect.arrayContaining(['.gitleaks.toml', 'a.txt', 'b.txt', 'scripts']));
    });

    it('with no config on main nor in the change: the commits too are scanned with the default rules, not a config named in the environment', () => {
      const w = world('merge', true, 'clean');
      w.git(w.work, 'rm', '-q', '.gitleaks.toml'); w.git(w.work, 'commit', '-q', '-m', 'No config');
      w.git(w.work, 'push', '-q', 'origin', 'main');
      writeFileSync(join(w.work, 'b.txt'), 'two\n'); w.git(w.work, 'add', 'b.txt'); w.git(w.work, 'commit', '-q', '-m', 'Add b');
      const r = w.land();
      expect(r.status, r.stdout + r.stderr).toBe(0);
      const [commits, tree] = w.glLog().trim().split('\n');
      expect(commits).toMatch(/^git\|unset\|git --log-opts=origin\/main\.\.HEAD --redact --no-banner --exit-code 3 /);
      expect(tree).toMatch(/^dir\|unset\|/);
    });

    it('a value in the new commits: refused, exit 2, naming the file and line, with nothing pushed', () => {
      const w = world('merge', true, 'commit-hit');
      const before = w.git(w.origin, 'rev-parse', 'main');
      addB(w);
      const r = w.land();
      expect(r.status, r.stdout + r.stderr).toBe(2);
      expect(r.stderr).toBe(
        "✗ gitleaks found what CI's secrets job will refuse, in the new commits, so nothing was pushed:\n" +
        '  b.txt:1: generic-api-key (commit 0123456789ab)\n' +
        'Change the value (a made-up one must not look like a key either), commit, and land again.\n',
      );
      nothingPushed(w, before);
    });

    it("a value in the tree under the default rules: refused likewise, the file named as it is in the repo", () => {
      const w = world('merge', true, 'tree-hit');
      const before = w.git(w.origin, 'rev-parse', 'main');
      addB(w);
      const r = w.land();
      expect(r.status, r.stdout + r.stderr).toBe(2);
      expect(r.stderr).toContain("in the tree (gitleaks' default rules), so nothing was pushed:\n  b.txt:1: generic-api-key\n");
      nothingPushed(w, before);
    });

    it('a gitleaks of another version than CI pins: said, and it still scans and lands', () => {
      const w = world('merge', true, 'clean', '8.18.0');
      addB(w);
      const r = w.land();
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(r.stdout).toContain(
        `• gitleaks here is 8.18.0, but CI's secrets job runs ${CI_GITLEAKS} (.github/workflows/ci.yml): their default rules can differ, ` +
        `so the tree may pass here and not there, or the other way. Install gitleaks ${CI_GITLEAKS} to scan as CI does.\n`,
      );
      expect(r.stdout).toContain("✓ gitleaks: nothing in the new commits or the tree, as CI's secrets job scans them");
      expect(w.glLog().trim().split('\n')).toHaveLength(2);
    });

    it('a workflow whose pin cannot be read: said, so the two do not drift unnoticed', () => {
      const w = world('merge', true, 'clean');
      addB(w);
      w.git(w.work, 'rm', '-q', '.github/workflows/ci.yml'); w.git(w.work, 'commit', '-q', '-m', 'No workflow');
      const r = w.land();
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(r.stdout).toContain(
        `• CI's gitleaks version was not found in .github/workflows/ci.yml (the V= of its step "gitleaks on the new commits"), so this gitleaks (${CI_GITLEAKS}) was not checked against it.\n`,
      );
    });

    it('a gitleaks that cannot run: refused, saying what it said, with nothing pushed', () => {
      const w = world('merge', true, 'broken');
      const before = w.git(w.origin, 'rev-parse', 'main');
      addB(w);
      const r = w.land();
      expect(r.status, r.stdout + r.stderr).toBe(2);
      expect(r.stderr).toContain('✗ gitleaks could not scan the new commits, so nothing was pushed: FTL unknown flag: --report-template (update gitleaks, or uninstall it to land without the scan).');
      nothingPushed(w, before);
    });
  });

  it('a closed pull request is exit 1; a main that moved on is refused before pushing anything', () => {
    const closed = world('close');
    writeFileSync(join(closed.work, 'b.txt'), 'two\n'); closed.git(closed.work, 'add', 'b.txt'); closed.git(closed.work, 'commit', '-q', '-m', 'Add b');
    expect(closed.land().status).toBe(1);

    const behind = world('merge');
    // Someone else landed a commit meanwhile.
    behind.git(behind.work, 'commit', '-q', '--allow-empty', '-m', 'elsewhere');
    behind.git(behind.work, 'push', '-q', 'origin', 'main');
    behind.git(behind.work, 'reset', '-q', '--hard', 'HEAD~1');
    writeFileSync(join(behind.work, 'b.txt'), 'two\n'); behind.git(behind.work, 'add', 'b.txt'); behind.git(behind.work, 'commit', '-q', '-m', 'Add b');
    const r = behind.land();
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('main moved on');
    expect(behind.ghLog()).toBe('');
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { pathEntry, readerHome, scriptEnv, shellWord, systemPathWithout } from './helpers/scriptEnv.js';

// Every test here runs a real shell script (git, bash) in a sandbox. On the self-hosted runner CI
// shares the machine with other work, and vitest's 5 s was not enough under load (2026-10-23).
vi.setConfig({ testTimeout: 30_000 });

/**
 * scripts/land-hook.sh, what `house land` runs before it pushes anything
 * (house.toml), in a sandbox: a throwaway repo with a local bare "origin", a
 * temp HOME, hooks off, and stand-ins for gitleaks and the privacy check. The
 * landing itself is house's own and is tested there; CI has no `house`.
 */
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

/** A gitleaks stand-in: finds nothing, a value in the new commits or in the tree, or cannot run. */
type Gitleaks = 'clean' | 'commit-hit' | 'tree-hit' | 'broken';

/** The gitleaks version CI's secrets job pins (the V= of its step), from the real workflow. */
const CI_GITLEAKS = /name: gitleaks on the new commits[\s\S]*?\bV=([0-9][0-9.]*)/.exec(readFileSync('.github/workflows/ci.yml', 'utf8'))![1]!;

// CI's privacy job runs only on the public repo. The other jobs of a
// workflow, by the names GitHub shows, including any new one.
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

function world(gitleaks?: Gitleaks, gitleaksVersion = CI_GITLEAKS, privacyExit = 0) {
  const root = readerHome('hb-land-'); dirs.push(root);
  const bin = join(root, 'bin'); mkdirSync(bin);
  // This machine's node, and never its tailscale or its gitleaks.
  symlinkSync(process.execPath, join(bin, 'node'));
  writeFileSync(join(bin, 'tailscale'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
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
  const work = join(root, 'work'), origin = join(root, 'origin.git');
  const home = join(root, 'home'); mkdirSync(home);
  // The machine's own gitleaks (in /usr/bin, say) must not answer for a world without one.
  const system = systemPathWithout(join(root, 'system'), ['gitleaks', 'node', 'tailscale']);
  const path = `${pathEntry(bin)}:${system}`, env = scriptEnv(home, path, { TMPDIR: root });
  const git = (cwd: string, ...args: string[]) => {
    const r = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  mkdirSync(join(work, 'scripts'), { recursive: true });
  git(work, 'init', '-q', '-b', 'main');
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  copyFileSync('scripts/land-hook.sh', join(work, 'scripts', 'land-hook.sh'));
  // Its privacy check: what it was asked, and the exit this world gives it.
  writeFileSync(join(work, 'scripts', 'privacy-check.mjs'), `import { readFileSync, writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(join(root, 'privacy.json'))}, JSON.stringify({ args: process.argv.slice(2), input: readFileSync(0, 'utf8') }));
process.exit(${privacyExit});
`);
  writeFileSync(join(work, 'a.txt'), 'one\n');
  writeFileSync(join(work, '.gitleaks.toml'), '# the config on main\n');
  // The real workflow, whose gitleaks pin the hook reads.
  mkdirSync(join(work, '.github', 'workflows'), { recursive: true });
  writeFileSync(join(work, '.github', 'workflows', 'ci.yml'), readFileSync('.github/workflows/ci.yml'));
  git(work, 'add', '.'); git(work, 'commit', '-q', '-m', 'start');
  git(work, 'remote', 'add', 'origin', origin);
  git(work, 'push', '-q', 'origin', 'main');
  /** What house tells the hook of this clone's landing. */
  const told = () => ({
    HOUSE_LAND_BASE: git(work, 'rev-parse', 'origin/main'), HOUSE_LAND_HEAD: git(work, 'rev-parse', 'HEAD'), HOUSE_LAND_BRANCH: 'land/20261229-101500-012345678',
  });
  const hook = (vars: Record<string, string> = told()) => spawnSync('bash', ['scripts/land-hook.sh'], {
    cwd: work, timeout: 25_000, encoding: 'utf8', env: scriptEnv(home, path, { ...vars, TMPDIR: root, GITLEAKS_CONFIG: join(root, 'a-config-of-ones-own.toml') }),
  });
  const kept = (f: string) => { try { return readFileSync(join(root, f), 'utf8'); } catch { return undefined; } };
  return { root, home, bin, work, origin, git, told, hook, glLog: () => kept('gitleaks.log') ?? '', kept };
}

describe('house.toml says how this repo lands', () => {
  const toml = readFileSync('house.toml', 'utf8');

  it('names every job a pull request runs in the dev repo as one that must have passed', () => {
    const listed = [.../^checks = \[(.+)\]$/m.exec(toml)![1]!.matchAll(/"([^"]+)"/g)].map((m) => m[1]!);
    const workflow = (file: string) => /^name: (.+)$/m.exec(readFileSync(`.github/workflows/${file}`, 'utf8'))![1]!;
    // Every workflow a pull request starts, a new one too.
    const files = readdirSync('.github/workflows').filter((file) => /^ {2}pull_request:/m.test(readFileSync(`.github/workflows/${file}`, 'utf8')));
    const jobs = files.flatMap((file) => privateJobs(file).map((job) => `${workflow(file)} / ${job}`));
    expect(listed.sort()).toEqual(jobs.sort());
    expect(jobs).toHaveLength(6);
  });

  it('uses the displayed private job name, including names with spaces, and falls back to the job id', () => {
    const yaml = 'name: CI\njobs:\n  ui:\n    name: Browser UI\n    steps:\n      - name: Start Chrome\n  lint:\n    runs-on: ubuntu-latest\n';
    expect(privateJobs('ci.yml', yaml)).toEqual(['Browser UI', 'lint']);
  });

  it('is compared with the standards release it names, on pull requests to the private repo only', () => {
    const yaml = readFileSync('.github/workflows/house.yml', 'utf8');
    const standard = /^standard = "(v\d+\.\d+\.\d+)"/m.exec(toml)![1];
    // The action's commit cannot be looked up here: its comment says which release it is, and the two change together.
    expect(/^ {6}- uses: cksci\/house-standards-dev@[0-9a-f]{40} +# (\S+)$/m.exec(yaml)?.[1]).toBe(standard);
    expect(yaml).toMatch(/^ {6}- run: house doctor$/m);
    // Published with the rest, where the private action cannot be fetched.
    expect(yaml).toMatch(/^ {4}if: github\.event\.repository\.private$/m);
  });

  it('runs scripts/land-hook.sh through bash before anything is pushed', () => {
    expect(toml).toMatch(/^land = "bash scripts\/land-hook\.sh"/m);
  });
});

// Without a hook, house release and house promote would go on and ask none of what this repository needs.
describe('house.toml holds releases and promotions to the checks of this repository', () => {
  it('the release hook refuses, and names the script that has them', () => {
    // One basic TOML string, run as house runs it: its words, split as a shell would, and no other shell.
    const line = /^release = (".+")$/m.exec(readFileSync('house.toml', 'utf8'))![1]!;
    const home = readerHome('hb-house-'); dirs.push(home);
    const r = spawnSync('/bin/sh', ['-c', `exec ${JSON.parse(line)}`], { cwd: home, encoding: 'utf8', env: scriptEnv(home, '/usr/bin:/bin') });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('scripts/release.sh X.Y.Z');
    expect(r.stdout).toBe('');
  });

  it('the promote hook is scripts/promote-hook.sh, run through bash (test/promoteHook.test.ts)', () => {
    expect(readFileSync('house.toml', 'utf8')).toMatch(/^promote = "bash scripts\/promote-hook\.sh"/m);
    expect(existsSync('scripts/promote-hook.sh')).toBe(true);
  });
});

describe('scripts/land-hook.sh looks at what is about to be pushed', () => {
  it.each(['HOUSE_LAND_BASE', 'HOUSE_LAND_HEAD', 'HOUSE_LAND_BRANCH'])('without %s: refused, as it is not known what to look at', (name) => {
    const w = world('clean');
    for (const none of [{ ...w.told(), [name]: '' }, Object.fromEntries(Object.entries(w.told()).filter(([k]) => k !== name))]) {
      const r = w.hook(none);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(`✗ ${name} is not set.`);
    }
    expect(w.glLog()).toBe('');
    expect(w.kept('privacy.json')).toBeUndefined();
  });

  it('names the checks a change alters, which its own pull request is judged by, and lands it all the same (HB-0115)', () => {
    const w = world('clean');
    const said = 'This change is judged by its own version of these';
    writeFileSync(join(w.work, 'a.txt'), 'two\n');
    w.git(w.work, 'commit', '-q', '-am', 'An ordinary change');
    const ordinary = w.hook();
    expect(ordinary.status, ordinary.stderr).toBe(0);
    expect(ordinary.stdout).not.toContain(said);
    writeFileSync(join(w.work, '.github', 'workflows', 'ci.yml'), `${readFileSync('.github/workflows/ci.yml', 'utf8')}# looser\n`);
    writeFileSync(join(w.work, 'house.toml'), 'tier = "light"\n');
    w.git(w.work, 'add', '.'); w.git(w.work, 'commit', '-q', '-m', 'Loosen the checks');
    const loosened = w.hook();
    expect(loosened.status, loosened.stderr).toBe(0);
    expect(loosened.stdout).toContain(`${said}, so read what it does to them:\n    .github/workflows/ci.yml\n    house.toml\n`);
  });

  describe('the privacy check', () => {
    it('is told of a new branch at the newest commit, as git tells a pre-push hook', () => {
      const w = world('clean');
      w.git(w.work, 'commit', '-q', '--allow-empty', '-m', 'Candidate');
      const r = w.hook();
      expect(r.status, r.stdout + r.stderr).toBe(0);
      const { args, input } = JSON.parse(w.kept('privacy.json')!);
      expect(args).toEqual(['--pre-push', 'origin', w.origin]);
      expect(input).toBe(`refs/heads/main ${w.git(w.work, 'rev-parse', 'HEAD')} refs/heads/land/20261229-101500-012345678 ${'0'.repeat(40)}\n`);
    });

    it.each([
      [1, 'The privacy check found a private value (above), so nothing was pushed.'],
      [3, 'The privacy check could not read everything it needs (above), so nothing was pushed.'],
      [2, 'The privacy check stopped (exit 2)'],
    ])('exit %i refuses, saying which it is', (exit, said) => {
      const r = world('clean', CI_GITLEAKS, exit).hook();
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(said);
    });

    it('gone from the checkout, or no node to run it: refused, never skipped', () => {
      const w = world('clean');
      rmSync(join(w.bin, 'node'));
      const none = w.hook();
      expect(none.status).toBe(1);
      expect(none.stderr).toContain('node is not on PATH, so the privacy check cannot run');
      rmSync(join(w.work, 'scripts', 'privacy-check.mjs'));
      const gone = w.hook();
      expect(gone.status).toBe(1);
      expect(gone.stderr).toContain('scripts/privacy-check.mjs is missing from this checkout');
    });

    it('the real one stops a landing whose commit names an agent of a made-up household, printed masked', () => {
      const w = world('clean');
      for (const f of ['privacy-check.mjs', 'privacy-ci.mjs', 'privacy-ignore.txt', 'privacy-identity.txt']) copyFileSync(join('scripts', f), join(w.work, 'scripts', f));
      symlinkSync(resolve('node_modules'), join(w.work, 'node_modules'));
      const db = join(w.root, 'made-up.sqlite');
      const d = new Database(db);
      d.exec(`create table agents (name text, slug text); create table accounts (email text, telegram_user_id text);
              create table memberships (channel_user_id text, display_name text);`);
      d.prepare('insert into agents values (?, ?)').run('Mapleford Helper', 'mapleford-helper');
      d.close();
      writeFileSync(join(w.work, 'notes.md'), 'Today the Mapleford Helper agent did well.\n');
      w.git(w.work, 'add', 'notes.md'); w.git(w.work, 'commit', '-q', '-m', 'Add notes');
      const r = w.hook({ ...w.told(), HATCHABOT_DB: db });
      expect(r.status, r.stdout + r.stderr).toBe(1);
      expect(r.stderr).toContain("[agent name] 'Ma…(16)' notes.md");
      expect(r.stderr).toContain('The privacy check found a private value (above), so nothing was pushed.');
      expect(r.stdout + r.stderr).not.toContain('Mapleford');
    });
  });

  describe("CI's gitleaks scans, before anything is pushed (HB-0852)", () => {
    const addB = (w: ReturnType<typeof world>) => {
      writeFileSync(join(w.work, 'b.txt'), 'two\n');
      writeFileSync(join(w.work, '.gitleaks.toml'), '# this change loosens it\n');
      w.git(w.work, 'add', '.'); w.git(w.work, 'commit', '-q', '-m', 'Add b');
    };

    it('without gitleaks: says the scan was skipped, and passes', () => {
      const w = world();
      addB(w);
      const r = w.hook();
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(r.stdout).toContain('• gitleaks is not installed, so the secrets scan CI runs was skipped here (CI still runs it).');
    });

    it("finding nothing: the new commits with main's config, then the tree alone with the default rules, and it passes", () => {
      const w = world('clean');
      addB(w);
      const r = w.hook();
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(r.stdout).toContain("✓ gitleaks: nothing in the new commits or the tree, as CI's secrets job scans them");
      // The version CI pins: nothing said of it.
      expect(r.stdout).not.toContain('• gitleaks here is');
      expect(r.stdout).not.toContain("CI's gitleaks version was not found");
      const [commits, tree] = w.glLog().trim().split('\n');
      expect(commits).toMatch(/^git\|.*\|git --log-opts=[0-9a-f]{40}\.\.[0-9a-f]{40} --config \S+ --redact --no-banner --exit-code 3 /);
      // The config as main has it, not as the change made it.
      expect(w.kept('config-used')).toBe('# the config on main\n');
      // The tree in a folder with no config or ignore list beside it, and none named.
      expect(tree).toMatch(/^dir\|unset\|dir \. --redact --no-banner --exit-code 3 /);
      expect(tree).not.toContain('--config');
      expect(w.kept('dir-root')).toBe('tree\n');
      expect(w.kept('dir-tree')!.split('\n')).toEqual(expect.arrayContaining(['.gitleaks.toml', 'a.txt', 'b.txt', 'scripts']));
    });

    it('with no config on main nor in the change: the commits too are scanned with the default rules, not a config named in the environment', () => {
      const w = world('clean');
      w.git(w.work, 'rm', '-q', '.gitleaks.toml'); w.git(w.work, 'commit', '-q', '-m', 'No config');
      w.git(w.work, 'push', '-q', 'origin', 'main');
      writeFileSync(join(w.work, 'b.txt'), 'two\n'); w.git(w.work, 'add', 'b.txt'); w.git(w.work, 'commit', '-q', '-m', 'Add b');
      const r = w.hook();
      expect(r.status, r.stdout + r.stderr).toBe(0);
      const [commits, tree] = w.glLog().trim().split('\n');
      expect(commits).toMatch(/^git\|unset\|git --log-opts=[0-9a-f]{40}\.\.[0-9a-f]{40} --redact --no-banner --exit-code 3 /);
      expect(tree).toMatch(/^dir\|unset\|/);
    });

    it('a value in the new commits: refused, exit 1, naming the file and line', () => {
      const w = world('commit-hit');
      addB(w);
      const r = w.hook();
      expect(r.status, r.stdout + r.stderr).toBe(1);
      expect(r.stderr).toBe(
        "✗ gitleaks found what CI's secrets job will refuse, in the new commits, so nothing was pushed:\n" +
        '  b.txt:1: generic-api-key (commit 0123456789ab)\n' +
        'Change the value (a made-up one must not look like a key either), commit, and land again.\n',
      );
    });

    it("a value in the tree under the default rules: refused likewise, the file named as it is in the repo", () => {
      const w = world('tree-hit');
      addB(w);
      const r = w.hook();
      expect(r.status, r.stdout + r.stderr).toBe(1);
      expect(r.stderr).toContain("in the tree (gitleaks' default rules), so nothing was pushed:\n  b.txt:1: generic-api-key\n");
    });

    it('a gitleaks of another version than CI pins: said, and it still scans and passes', () => {
      const w = world('clean', '8.18.0');
      addB(w);
      const r = w.hook();
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(r.stdout).toContain(
        `• gitleaks here is 8.18.0, but CI's secrets job runs ${CI_GITLEAKS} (.github/workflows/ci.yml): their default rules can differ, ` +
        `so the tree may pass here and not there, or the other way. Install gitleaks ${CI_GITLEAKS} to scan as CI does.\n`,
      );
      expect(r.stdout).toContain("✓ gitleaks: nothing in the new commits or the tree, as CI's secrets job scans them");
      expect(w.glLog().trim().split('\n')).toHaveLength(2);
    });

    it('a workflow whose pin cannot be read: said, so the two do not drift unnoticed', () => {
      const w = world('clean');
      addB(w);
      w.git(w.work, 'rm', '-q', '.github/workflows/ci.yml'); w.git(w.work, 'commit', '-q', '-m', 'No workflow');
      const r = w.hook();
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(r.stdout).toContain(
        `• CI's gitleaks version was not found in .github/workflows/ci.yml (the V= of its step "gitleaks on the new commits"), so this gitleaks (${CI_GITLEAKS}) was not checked against it.\n`,
      );
    });

    it('a gitleaks that cannot run: refused, saying what it said', () => {
      const w = world('broken');
      addB(w);
      const r = w.hook();
      expect(r.status, r.stdout + r.stderr).toBe(1);
      expect(r.stderr).toContain('✗ gitleaks could not scan the new commits, so nothing was pushed: FTL unknown flag: --report-template (update gitleaks, or uninstall it to land without the scan).');
    });
  });
});

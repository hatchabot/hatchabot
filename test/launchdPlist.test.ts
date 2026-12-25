import { afterEach, describe, expect, it, vi } from 'vitest';
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fixtureBin, fixtureLauncher, fixtureToolPath, readerHome, scriptEnv } from './helpers/scriptEnv.js';

/**
 * The launchd jobs a macOS host runs (scripts/launchd-plist.sh, written by
 * setup-host.sh): a checkout path with XML or shell characters in it used to
 * be pasted in raw, so "Audit & Demo" made a file launchd could not read
 * (#227). Rendered and run here against a sandbox folder, never launchd.
 */
const dirs: string[] = [];
afterEach(() => { vi.unstubAllEnvs(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function fixture(tools: string[]) {
  const root = readerHome('hb-plist-'); dirs.push(root);
  const bin = fixtureBin(root, dirs);
  const path = fixtureToolPath(bin, tools);
  const env = scriptEnv(root, path, { TMPDIR: root });
  return { root, bin, spawnSync: fixtureLauncher(root, root, path), options: { cwd: root, env, encoding: 'utf8' as const } };
}

function jobEnvironment(variables: Record<string, string>, path: string, home: string) {
  expect(variables).toStrictEqual({ PATH: path });
  // The job's PATH, which it was just shown to be.
  return { HOME: home, TMPDIR: home, PATH: path };
}

function jobScript(kind: 'service' | 'backup') {
  const run = kind === 'service' ? 'node --import ./node_modules/tsx/dist/loader.mjs src/index.ts' : './scripts/backup-volumes.sh';
  return 'cd "$1" && set -a && . ./.env && set +a && exec ' + run;
}

function jobArguments(vector: string[], kind: 'service' | 'backup', repo: string) {
  expect(vector).toStrictEqual(['/bin/bash', '-c', jobScript(kind), 'hatchabot', repo]);
  const [command, ...args] = vector;
  return { command: command!, args };
}

describe('launchd jobs for a checkout path with & < > quotes, $ and spaces (#227)', () => {
  it('rejects a rendered HOME even when the job PATH is correct', () => {
    const root = readerHome('hb-plist-'); dirs.push(root);
    const path = fixtureBin(root, dirs);
    expect(() => jobEnvironment({ PATH: path, HOME: '/' }, path, root)).toThrow();
    expect(jobEnvironment({ PATH: path }, path, root)).toEqual({ HOME: root, TMPDIR: root, PATH: path });
  });

  it.each(['service', 'backup'] as const)('rejects login Bash before running the %s job', (kind) => {
    expect(() => jobArguments(['/bin/bash', '-lc', jobScript(kind), 'hatchabot', '/fixture'], kind, '/fixture')).toThrow();
  });

  it.each(['runner TMPDIR', 'relative TMPDIR with a colon'])('both jobs are well-formed, name the path exactly, and run in it (%s)', (mode) => {
    if (mode === 'relative TMPDIR with a colon') {
      const parent = readerHome('hb:plist-parent-'); dirs.push(parent);
      vi.stubEnv('TMPDIR', relative(process.cwd(), parent));
    }
    const { root, bin, spawnSync, options } = fixture(['bash', 'cat', 'python3', 'sed']);
    const repo = join(root, `Audit & Demo #2? <"it's"> $HOME \`x\``, 'hatchabot');
    mkdirSync(join(repo, 'scripts'), { recursive: true });
    const renderer = join(repo, 'scripts', 'launchd-plist.sh');
    copyFileSync('scripts/launchd-plist.sh', renderer);
    const nodeBin = join(bin, 'node & co');
    mkdirSync(nodeBin);
    writeFileSync(join(repo, '.env'), 'GREETING=hello\n');
    // Stand-ins for the jobs: they say where they run and what .env gave them.
    for (const f of [join(nodeBin, 'node'), join(repo, 'scripts', 'backup-volumes.sh')]) {
      const signal = f === join(nodeBin, 'node') ? 'kill -TERM "$$"' : '';
      writeFileSync(f, '#!/bin/sh\nprintf "%s\\n" "$$" "$PWD" "$GREETING" "$@"\n' + signal, { mode: 0o755 });
    }
    const jobPath = [bin, nodeBin].join(':');
    const runJob = fixtureLauncher(root, root, jobPath);
    for (const [kind, log] of [['service', 'server.log'], ['backup', 'backup.log']] as const) {
      const r = spawnSync('bash', [renderer, kind, repo, jobPath], options);
      expect(r.status, r.stderr).toBe(0);
      const plist = join(root, `${kind}.plist`);
      writeFileSync(plist, r.stdout);
      const decoded = spawnSync('python3', ['-I', '-B', '-c',
        'import json, pathlib, plistlib, sys; print(json.dumps(plistlib.loads(pathlib.Path(sys.argv[1]).read_bytes())))', plist],
        { ...options, timeout: 5000 });
      expect(decoded.error).toBeUndefined();
      expect(decoded.status, decoded.stderr).toBe(0);
      const plistJob = JSON.parse(decoded.stdout);
      expect(plistJob.StandardOutPath).toBe(`${repo}/data/${log}`);
      expect(plistJob.StandardErrorPath).toBe(`${repo}/data/${log}`);
      const env = jobEnvironment(plistJob.EnvironmentVariables, jobPath, root);
      const { command, args } = jobArguments(plistJob.ProgramArguments, kind, repo);
      const ran = runJob(command, args, { ...options, env });
      const expectedArgs = kind === 'service' ? ['--import', './node_modules/tsx/dist/loader.mjs', 'src/index.ts'] : [];
      expect(ran.stdout.trimEnd().split('\n')).toEqual([String(ran.pid), repo, 'hello', ...expectedArgs]);
      if (kind === 'service') expect(ran.signal).toBe('SIGTERM');
      else expect(ran.status, ran.stderr).toBe(0);
      // The standalone installer reads both jobs. The uninstall fixture exercises
      // its macOS parser and verifies refusal before launchctl is called.
      const src = readFileSync('install.sh', 'utf8');
      const fn = src.slice(src.indexOf('plist_dir() {'), src.indexOf('\n}\n', src.indexOf('plist_dir() {')) + 2);
      const read = spawnSync('bash', ['-c', `${fn}\nplist_dir "$1"`, '_', plist], options);
      expect(read.status, read.stderr).toBe(0);
      expect(read.stdout).toBe(repo);
    }
  });

  it('a plist from before still reads back: `cd "<dir>"` baked into the command', () => {
    vi.stubEnv('PATH', '');
    const { root, spawnSync, options } = fixture(['bash', 'sed']);
    const plist = join(root, 'old.plist');
    writeFileSync(plist, '    <string>cd &quot;/Users/demo/hatchabot&quot; &amp;&amp; set -a &amp;&amp; . ./.env</string>\n');
    const src = readFileSync('install.sh', 'utf8');
    const fn = src.slice(src.indexOf('plist_dir() {'), src.indexOf('\n}\n', src.indexOf('plist_dir() {')) + 2);
    const read = spawnSync('bash', ['-c', `${fn}\nplist_dir "$1"`, '_', plist], options);
    expect(read.status, read.stderr).toBe(0);
    expect(read.stdout).toBe('/Users/demo/hatchabot');
  });
});

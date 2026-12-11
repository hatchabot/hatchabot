import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { scriptEnv } from './helpers/scriptEnv.js';

/**
 * The launchd jobs a macOS host runs (scripts/launchd-plist.sh, written by
 * setup-host.sh): a checkout path with XML or shell characters in it used to
 * be pasted in raw, so "Audit & Demo" made a file launchd could not read
 * (#227). Rendered and run here against a sandbox folder, never launchd.
 */
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

describe('launchd jobs for a checkout path with & < > quotes, $ and spaces (#227)', () => {
  it('both jobs are well-formed, name the path exactly, and run in it', () => {
    const root = mkdtempSync(join(tmpdir(), 'hb-plist-')); dirs.push(root);
    const home = join(root, 'home'); mkdirSync(home);
    const repo = join(root, `Audit & Demo #2? <"it's"> $HOME \`x\``, 'hatchabot');
    mkdirSync(join(repo, 'scripts'), { recursive: true });
    const bin = join(root, 'node & co', 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(repo, '.env'), 'GREETING=hello\n');
    // Stand-ins for the jobs: they say where they run and what .env gave them.
    for (const f of [join(bin, 'node'), join(repo, 'scripts', 'backup-volumes.sh')]) {
      const signal = f === join(bin, 'node') ? 'kill -TERM "$$"' : '';
      writeFileSync(f, '#!/bin/sh\nprintf "%s\\n" "$$" "$PWD" "$GREETING" "$@"\n' + signal, { mode: 0o755 });
    }
    const env = scriptEnv(home, `${dirname(process.execPath)}:/usr/bin:/bin`);
    const jobPath = `${bin}:/usr/bin:/bin`;
    for (const [kind, log] of [['service', 'server.log'], ['backup', 'backup.log']] as const) {
      const r = spawnSync('bash', [resolve('scripts/launchd-plist.sh'), kind, repo, jobPath], { encoding: 'utf8', env });
      expect(r.status, r.stderr).toBe(0);
      const plist = join(root, `${kind}.plist`);
      writeFileSync(plist, r.stdout);
      const decoded = spawnSync('python3', ['-I', '-c',
        'import json, pathlib, plistlib, sys; print(json.dumps(plistlib.loads(pathlib.Path(sys.argv[1]).read_bytes())))', plist],
        { env, encoding: 'utf8', timeout: 5000 });
      expect(decoded.error).toBeUndefined();
      expect(decoded.status, decoded.stderr).toBe(0);
      const plistJob = JSON.parse(decoded.stdout);
      expect(plistJob.StandardOutPath).toBe(`${repo}/data/${log}`);
      expect(plistJob.StandardErrorPath).toBe(`${repo}/data/${log}`);
      expect(plistJob.EnvironmentVariables.PATH).toBe(jobPath);
      const [command, ...args] = plistJob.ProgramArguments as string[];
      expect(command).toBe('/bin/bash');
      const ran = spawnSync(command!, args, { encoding: 'utf8', env: { HOME: home, ...plistJob.EnvironmentVariables }, cwd: root });
      const expectedArgs = kind === 'service' ? ['--import', './node_modules/tsx/dist/loader.mjs', 'src/index.ts'] : [];
      expect(ran.stdout.trimEnd().split('\n')).toEqual([String(ran.pid), repo, 'hello', ...expectedArgs]);
      if (kind === 'service') expect(ran.signal).toBe('SIGTERM');
      else expect(ran.status, ran.stderr).toBe(0);
      // install.sh and uninstall.sh read the install dir back out of it.
      for (const script of ['install.sh', 'scripts/uninstall.sh']) {
        const src = readFileSync(script, 'utf8');
        const fn = src.slice(src.indexOf('plist_dir() {'), src.indexOf('\n}\n', src.indexOf('plist_dir() {')) + 2);
        const read = spawnSync('bash', ['-c', `${fn}\nplist_dir "$1"`, '_', plist], { encoding: 'utf8', env });
        expect(read.stdout, script).toBe(repo);
      }
    }
  });

  it('a plist from before still reads back: `cd "<dir>"` baked into the command', () => {
    const root = mkdtempSync(join(tmpdir(), 'hb-plist-')); dirs.push(root);
    const plist = join(root, 'old.plist');
    writeFileSync(plist, '    <string>cd &quot;/Users/demo/hatchabot&quot; &amp;&amp; set -a &amp;&amp; . ./.env</string>\n');
    const src = readFileSync('scripts/uninstall.sh', 'utf8');
    const fn = src.slice(src.indexOf('plist_dir() {'), src.indexOf('\n}\n', src.indexOf('plist_dir() {')) + 2);
    expect(spawnSync('bash', ['-c', `${fn}\nplist_dir "$1"`, '_', plist], { encoding: 'utf8' }).stdout).toBe('/Users/demo/hatchabot');
    expect(readFileSync('install.sh', 'utf8')).toContain(fn);
  });
});

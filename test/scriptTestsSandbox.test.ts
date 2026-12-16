import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readdirSync, readlinkSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import childProcess, { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fixtureBin, fixtureLauncher, fixtureShell, fixtureToolPath, READS_ITS_FOLDER, readerHome, readerOptions, sandboxedScript, systemTool } from './helpers/scriptEnv.js';
import { usageReaderFixture } from './helpers/usageReader.js';

/**
 * The end of the call whose opening parenthesis is at `open`: its matching
 * parenthesis, strings and comments skipped, or the end of the text.
 */
function callEnd(src: string, open: number): number {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const c = src[i]!;
    if (c === '/' && src[i + 1] === '/') { i = src.indexOf('\n', i); if (i < 0) return src.length; continue; }
    if (c === '/' && src[i + 1] === '*') { i = src.indexOf('*/', i + 2); if (i < 0) return src.length; i++; continue; }
    if (c === "'" || c === '"' || c === '`') {
      for (i++; i < src.length && src[i] !== c; i++) if (src[i] === '\\') i++;
      continue;
    }
    if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return i + 1;
  }
  return src.length;
}

/**
 * The calls in a test file that run one of `READS_ITS_FOLDER` without
 * `sandboxedScript` around its path: a spawn or exec whose text, up to its
 * closing parenthesis and across lines, names one, as the program run
 * directly or under any shell (S14 review 2 #3), other than inside a
 * `sandboxedScript(…)`. Run from the checkout, such a script reads the
 * checkout's real `.env` and the record of the live database that names
 * (S14 review 1 #1). A run whose program is a variable (test/startService
 * .test.ts runs the unit's ExecStart, its with-docker.sh a link in a temp
 * folder) names none, and is not one.
 */
export function unsandboxedRuns(src: string): string[] {
  const names = new RegExp(`\\b(?:${READS_ITS_FOLDER.map((n) => n.replace('.', '\\.')).join('|')})\\b`);
  const calls = /\b(?:spawnSync|spawn|execFileSync|execFile|execSync|exec)\s*\(/g;
  const found: string[] = [];
  for (const m of src.matchAll(calls)) {
    const open = m.index! + m[0].length - 1;
    let text = src.slice(m.index!, callEnd(src, open));
    // Each sandboxedScript(…) in it, taken out: what is left names no such script.
    for (let at = text.indexOf('sandboxedScript('); at >= 0; at = text.indexOf('sandboxedScript(')) {
      text = text.slice(0, at) + text.slice(callEnd(text, at + 'sandboxedScript'.length));
    }
    if (names.test(text)) found.push(src.slice(m.index!, callEnd(src, open)).replace(/\s+/g, ' '));
  }
  return found;
}

/**
 * A test that runs one of the real shell scripts builds the script's
 * environment from scratch (test/helpers/scriptEnv.ts). Spread in from
 * process.env, a HATCHABOT_DB or HATCHABOT_BACKUP_DIR exported in the shell
 * that ran `npm test` reached the script — and uninstall.sh --purge would have
 * deleted that real data directory (review, 2026-10-09).
 */
describe('script tests stay in their sandbox', () => {
  it('gives reader children a private home, cwd and only fixture inputs', async () => {
    const dir = mkdtempSync(resolve(tmpdir(), 'hb-reader-'));
    onTestFinished(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });
    vi.stubEnv('MODE', 'stats');
    const coverage = join(dir, 'parent-coverage');
    mkdirSync(coverage);
    vi.stubEnv('NODE_V8_COVERAGE', coverage);
    vi.stubEnv('TMPDIR', relative(process.cwd(), dir));
    const home = readerHome('home-');
    expect(dirname(home)).toBe(dir);
    const { cwd, env } = readerOptions(home, { SLUG: 'kitchen' });
    expect(cwd).toBe(home);
    expect(env).toMatchObject({ HOME: home, TMPDIR: home, PATH: '', SLUG: 'kitchen' });
    expect(env).not.toHaveProperty('MODE');
    await promisify(execFile)(process.execPath, ['-e', "require('node:fs').writeFileSync('result', process.env.SLUG)"], { cwd, env });
    expect(readFileSync(join(home, 'result'), 'utf8')).toBe('kitchen');
    expect(readdirSync(coverage)).toEqual([]);
  });

  it('runs the usage reader from a relative TMPDIR whose folder name holds $$ (HB-1706)', () => {
    // A replacement string reads `$$` as one `$`: the fixture's path, put into the reader so, named another folder.
    const dir = mkdtempSync(resolve(tmpdir(), 'hb-$$-reader-'));
    onTestFinished(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });
    vi.stubEnv('TMPDIR', relative(process.cwd(), dir));
    const { home, root, read } = usageReaderFixture();
    expect(dirname(home)).toBe(dir);
    mkdirSync(join(root, 'kitchen', 'agent'), { recursive: true });
    writeFileSync(join(root, 'kitchen', 'agent', 'AGENTS.md'), 'a'.repeat(12));
    const { code, out, stderr } = read();
    expect(code, stderr).toBe(0);
    expect(out.health.files.kitchen).toEqual({ 'AGENTS.md': 12 });
  });

  it('refuses a shim mount whose executable probe cannot run', () => {
    const root = readerHome('hb-noexec-'), dirs = [root];
    onTestFinished(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });
    using start = vi.spyOn(childProcess, 'execFileSync').mockImplementationOnce(() => { throw new Error('fixture noexec'); });
    expect(() => fixtureBin(root, dirs)).toThrow('fixture noexec');
    expect(start).toHaveBeenCalledOnce();
  });

  it('only puts absolute private directories on the script PATH, with shims before the selected system tools', () => {
    const root = readerHome('hb:tool-path-'), dirs = [root];
    onTestFinished(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });
    expect(() => fixtureToolPath(root, ['sh'])).toThrow(/one absolute PATH entry/);
    expect(() => fixtureToolPath('relative-bin', ['sh'])).toThrow(/one absolute PATH entry/);
    const bin = fixtureBin(root, dirs);
    const path = fixtureToolPath(bin, ['sh']);
    expect(path.split(':')).toEqual([bin, join(bin, 'tools')]);
    expect(readdirSync(join(bin, 'tools'))).toEqual(['sh']);
    expect(readlinkSync(join(bin, 'tools', 'sh'))).toBe(systemTool('sh'));
  });

  it('keeps the parent coverage folder empty across the shim probe and fixture children', () => {
    const root = readerHome('hb-parent-'), dirs = [root];
    onTestFinished(() => { vi.unstubAllEnvs(); for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });
    const coverage = join(root, 'parent-coverage'), home = join(root, 'child');
    mkdirSync(coverage);
    mkdirSync(home);
    vi.stubEnv('NODE_V8_COVERAGE', coverage);
    const writeSettings = {
      NODE_COMPILE_CACHE: coverage, NODE_OPTIONS: '--trace-warnings', NODE_REDIRECT_WARNINGS: join(coverage, 'warnings'),
      PYTHONPYCACHEPREFIX: coverage, BASH_ENV: join(root, 'parent-startup'), GIT_TRACE2_EVENT: join(coverage, 'git'),
    };
    for (const [key, value] of Object.entries(writeSettings)) vi.stubEnv(key, value);
    using probe = vi.spyOn(childProcess, 'execFileSync');
    const bin = fixtureBin(home, dirs);
    const path = fixtureToolPath(bin, ['sh', 'node']);
    const launch = fixtureLauncher(home, home, path);
    const inspect = join(home, 'inspect.cjs');
    writeFileSync(inspect, "require('node:fs').writeFileSync('child-env', JSON.stringify(process.env));");
    const r = launch('sh', ['-c', 'exec node "$1"', 'fixture', inspect], {
      cwd: home, encoding: 'utf8', env: { HOME: home, TMPDIR: home, PATH: path },
    });
    expect(r.status, r.error?.message ?? r.stderr).toBe(0);
    expect(readdirSync(coverage)).toEqual([]);
    const env = JSON.parse(readFileSync(join(home, 'child-env'), 'utf8'));
    expect(env.NODE_V8_COVERAGE).toBe('');
    for (const key of Object.keys(writeSettings)) expect(env).not.toHaveProperty(key);
    expect(probe).toHaveBeenCalledWith(expect.any(String), [], expect.objectContaining({
      env: expect.objectContaining({ NODE_V8_COVERAGE: '' }),
    }));
  });

  it('checks the final HOME, PATH and cwd before a minor script or plist child can start', () => {
    const root = readerHome('hb-child-'), dirs = [root];
    onTestFinished(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });
    const bin = fixtureBin(root, dirs);
    const path = fixtureToolPath(bin, ['sh']);
    const launch = fixtureLauncher(root, root, path);
    using start = vi.spyOn(childProcess, 'spawnSync');
    const options = { cwd: root, encoding: 'utf8' as const, env: { HOME: root, PATH: path } };
    expect(() => launch('sh', [], { ...options, env: { HOME: '/', PATH: path } })).toThrow(/fixture HOME/);
    expect(() => launch('sh', [], { ...options, env: { HOME: root, PATH: path + ':/usr/bin' } })).toThrow(/private PATH/);
    expect(() => launch('sh', [], { ...options, cwd: dirname(root) })).toThrow(/inside/);
    expect(start).not.toHaveBeenCalled();
    for (const file of ['scriptsMinor', 'launchdPlist']) {
      expect(readFileSync(`test/${file}.test.ts`, 'utf8')).not.toContain('child_process');
    }
  });

  it('tries both system tool folders and refuses a missing executable', () => {
    const root = mkdtempSync(join(tmpdir(), 'hb-fixture-shell-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    for (const folder of ['bin', 'usr/bin']) {
      const dir = join(root, folder);
      mkdirSync(dir, { recursive: true });
      const sh = join(dir, 'sh');
      writeFileSync(sh, '#!/bin/sh\n', { mode: 0o755 });
      const shell = fixtureShell(mkdtempSync(join(root, 'home-')), ['sh'], root);
      expect(readlinkSync(join(shell.env.PATH!, 'sh'))).toBe(sh);
      rmSync(sh);
    }
    const missing = mkdtempSync(join(root, 'missing-'));
    expect(() => fixtureShell(missing, ['sh'], root)).toThrow(/Missing executable for fixture tool sh/);
    expect(readdirSync(join(missing, 'bin'))).toEqual([]);
  });

  it('passes over a tool file it cannot run for one it can, and refuses one it cannot run alone (HB-1706)', () => {
    const root = mkdtempSync(join(tmpdir(), 'hb-fixture-shell-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    for (const folder of ['bin', 'usr/bin']) mkdirSync(join(root, folder), { recursive: true });
    // The first folder's file is not executable, the second's is: a resolver that took the first file it found
    // linked one a spawn could not run, though a working one stood in the next folder.
    const plain = join(root, 'bin', 'sh'), runnable = join(root, 'usr/bin', 'sh');
    writeFileSync(plain, '#!/bin/sh\n', { mode: 0o644 });
    writeFileSync(runnable, '#!/bin/sh\n', { mode: 0o755 });
    const shell = fixtureShell(mkdtempSync(join(root, 'home-')), ['sh'], root);
    expect(readlinkSync(join(shell.env.PATH!, 'sh'))).toBe(runnable);
    // Only the file it cannot run is left: refused, as no file at all is, and nothing linked.
    rmSync(runnable);
    const only = mkdtempSync(join(root, 'only-plain-'));
    expect(() => fixtureShell(only, ['sh'], root)).toThrow(/Missing executable for fixture tool sh/);
    expect(readdirSync(join(only, 'bin'))).toEqual([]);
  });

  it('a test runs with-docker.sh or candidate-gate.sh only as a copy in a temp folder of its own, never from the checkout, whose .env and live database they would read (S14 review 1 #1)', () => {
    const offenders = readdirSync('test')
      .filter((f) => f.endsWith('.test.ts') && f !== 'scriptTestsSandbox.test.ts')
      .flatMap((f) => unsandboxedRuns(readFileSync(`test/${f}`, 'utf8')).map((line) => `${f}: ${line.trim()}`));
    expect(offenders).toEqual([]);
    // The check finds such a run, however it names the script and whatever runs it, on one line or more, and nothing else.
    expect(unsandboxedRuns("  const run = () => spawnSync('bash', ['scripts/with-docker.sh', 'app'], { env });")).toHaveLength(1);
    expect(unsandboxedRuns("spawnSync('bash', [join(from, 'scripts', 'candidate-gate.sh'), tag], { env })")).toHaveLength(1);
    expect(unsandboxedRuns("spawnSync(join('scripts', 'with-docker.sh'), [app], { env: scriptEnv(home, path) })")).toHaveLength(1);
    expect(unsandboxedRuns("execFileSync('/bin/bash', ['scripts/candidate-gate.sh', tag], { env })")).toHaveLength(1);
    expect(unsandboxedRuns("const r = spawnSync('bash', [\n  join(app, 'scripts', 'with-docker.sh'),\n  bin,\n], { env });")).toHaveLength(1);
    expect(unsandboxedRuns("spawnSync('bash', [sandboxedScript(join(app, 'scripts', 'with-docker.sh')), 'with-docker.sh'], { env })")).toHaveLength(1);
    expect(unsandboxedRuns("spawnSync('bash', [sandboxedScript(join(app, 'scripts', 'with-docker.sh'))], { env })")).toEqual([]);
    expect(unsandboxedRuns("spawnSync('bash', [\n  sandboxedScript(join(app, 'scripts', 'candidate-gate.sh')),\n  tag,\n], { env: { A: ')' } })")).toEqual([]);
    expect(unsandboxedRuns("shim(bin, 'with-docker.sh', 'exit 0'); spawnSync('git', ['status'])")).toEqual([]);
    expect(unsandboxedRuns("const service = spawn(command!, args, { cwd: dir });")).toEqual([]);
    // And the helper refuses the checkout's own copy.
    expect(() => sandboxedScript(join('scripts', 'with-docker.sh'))).toThrow(/would read the \.env of/);
    const own = mkdtempSync(join(tmpdir(), 'hb-sandboxed-'));
    onTestFinished(() => rmSync(own, { recursive: true, force: true }));
    expect(sandboxedScript(join(own, 'with-docker.sh'))).toBe(join(own, 'with-docker.sh'));
  });

  it('no test that runs install.sh or a scripts/*.sh hands it process.env', () => {
    const offenders = readdirSync('test')
      .filter((f) => f.endsWith('.test.ts') && f !== 'scriptTestsSandbox.test.ts')
      .filter((f) => {
        const src = readFileSync(`test/${f}`, 'utf8');
        return /scripts\/[\w-]+\.sh|scripts', '[\w-]+\.sh|\binstall\.sh\b/.test(src) && /\.\.\.process\.env\b/.test(src);
      });
    expect(offenders).toEqual([]);
  });
});

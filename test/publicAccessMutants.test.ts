import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathEntry } from './helpers/scriptEnv.js';

/**
 * scripts/public-access-mutants.mjs refuses a malformed entry before it runs
 * anything (HB-0867 review). An entry whose tests were not a list of test
 * files ran `vitest run` naming none, the whole suite: "killed" by any
 * failure anywhere, or by the time limit, whatever its guard did.
 *
 * Run on a copy of the script in a temp folder whose src/, test/ and web/ are
 * this tree's (no docs/: a run that went past the check would stop at its
 * copy), with a temp HOME and only node on the PATH.
 */
const REPO = resolve(import.meta.dirname, '..');
const SCRIPT = readFileSync(join(REPO, 'scripts', 'public-access-mutants.mjs'), 'utf8');
const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });

/** `tests`: more files in test/ (made up, beside this tree's). */
function run(args: string[], change: (script: string) => string = (s) => s, tests: string[] = []) {
  const root = mkdtempSync(join(tmpdir(), 'hb-mutant-check-'));
  dirs.push(root);
  mkdirSync(join(root, 'scripts'));
  mkdirSync(join(root, 'home'));
  symlinkSync(join(REPO, 'src'), join(root, 'src'));
  if (!tests.length) symlinkSync(join(REPO, 'test'), join(root, 'test'));
  else {
    mkdirSync(join(root, 'test'));
    for (const f of readdirSync(join(REPO, 'test'))) symlinkSync(join(REPO, 'test', f), join(root, 'test', f));
    for (const f of tests) writeFileSync(join(root, 'test', f), '// made up\n');
  }
  symlinkSync(join(REPO, 'web'), join(root, 'web'));
  writeFileSync(join(root, 'scripts', 'public-access-mutants.mjs'), change(SCRIPT));
  const r = spawnSync(process.execPath, [join(root, 'scripts', 'public-access-mutants.mjs'), ...args], {
    cwd: root, encoding: 'utf8', timeout: 30_000,
    env: { HOME: join(root, 'home'), PATH: dirname(process.execPath) },
  });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

/** Replaces text the script has exactly once. */
const once = (find: string, put: string) => (s: string) => {
  expect(s.split(find)).toHaveLength(2);
  return s.replace(find, put);
};

it('account, member, inbox and agent-call storage changes require the full public-access mutation run', () => {
  const rules = readFileSync(join(REPO, 'AGENTS.md'), 'utf8').split('\n- ');
  const guardRule = rules.find(rule => rule.includes('node scripts/public-access-mutants.mjs --check'));
  expect(guardRule).toContain('`src/store/accountStore.ts`');
  expect(guardRule).toContain('`src/store/memberStore.ts`');
  expect(guardRule).toContain('`src/store/inboxStore.ts`');
  expect(guardRule).toContain('`src/store/agentCallStore.ts`');
  expect(guardRule?.replace(/\s+/g, ' ')).toContain('`node scripts/public-access-mutants.mjs`');
});

describe('the public-access mutant script\'s entries (HB-0867 review)', () => {
  it('are each well formed: --check says so, and runs nothing', () => {
    const r = run(['--check']);
    expect(r.out).toMatch(/^\d+ mutants, each well formed$/m);
    expect(r.status).toBe(0);
  });

  it('one whose tests are not a list of test files, or name a file that is not there, is refused before anything runs', () => {
    const broken = (s: string) => [
      // A stray field before the list (the slip that ran the whole suite).
      once(`"typeof raw === 'string' && raw", [TRUST]],`, `"typeof raw === 'string' && raw", '', [TRUST]],`),
      // An empty list.
      once(`"if (false) return reply.code(503)", [GATE]],`, `"if (false) return reply.code(503)", []],`),
      // A test file that is not there.
      once(`const CRASH = 'test/publicCrash.test.ts';`, `const CRASH = 'test/publicCrsh.test.ts';`),
    ].reduce((acc, f) => f(acc), s);
    for (const args of [['--check'], [], ['owner header']]) {
      const r = run(args, broken);
      expect(r.status, args.join(' ')).toBe(2);
      expect(r.out).toContain('✗ malformed: trust: the owner header works publicly: its tests are "", not a list of test files');
      expect(r.out).toContain('✗ malformed: gate: serves with a safeguard off: its tests are [], not a list of test files');
      expect(r.out).toMatch(/✗ malformed: crash: [^\n]*no test file "test\/publicCrsh\.test\.ts"/);
      expect(r.out).toMatch(/entries malformed: nothing was run \(update this script\)$/m);
      expect(r.out).not.toMatch(/killed|survived/);
    }
  });

  it('one whose text is not once in its file (part of a longer line, there twice, or not there), or that has no name, is refused; a test file may be .mjs or .tsx', () => {
    const broken = (s: string) => [
      // Part of the line above it, which has four spaces more: the run changed that line, not this one.
      once(`"        { challenge, origins: api.origins(), rpId, requireUserVerification: uvFor(ownerId) === 'required' },\\n      );\\n      if (store.secondFactorByCredential",`,
        `"        { challenge, origins: api.origins(), rpId, requireUserVerification: uvFor(ownerId) === 'required' },",`),
      // The end of two lines.
      once(`" && !hasOwnerRights(ownerId) && !!store?.ownsNothing(ownerId);",`, `" && !!store?.ownsNothing(ownerId);",`),
      once(`"    await api.stopListener(publicSocket(answering));\\n    if (!issue.warning) {", "    if (!issue.warning) {", [REACH]],`, `"    await api.stopListenr(publicSocket(answering));\\n    if (!issue.warning) {", "    if (!issue.warning) {", [REACH]],`),
      once(`['switch: invited-only can be turned off while on',`, `['',`),
      // Test files vitest runs too.
      once(`"if (pin && /^v[0-9]/.test(pin)) return", "if (false) return", [GUARDS]],`, `"if (pin && /^v[0-9]/.test(pin)) return", "if (false) return", [GUARDS, 'test/madeUpGuards.test.mjs', 'test/madeUpGuards.test.tsx']],`),
    ].reduce((acc, f) => f(acc), s);
    for (const args of [['--check'], []]) {
      const r = run(args, broken, ['madeUpGuards.test.mjs', 'madeUpGuards.test.tsx']);
      expect(r.status, args.join(' ')).toBe(2);
      // Was: each well formed.
      expect(r.out).toContain("✗ malformed: smaller: an owner's new passkey need not verify its user: its text is there 2 times, not once");
      expect(r.out).toContain('✗ malformed: guests: someone with an agent may accept an invitation without a factor: its text is there 2 times, not once');
      expect(r.out).toContain('✗ malformed: switch: off leaves the listener open: its text is not there');
      expect(r.out).toContain('✗ malformed: "": no name');
      expect(r.out).toMatch(/^4 of \d+ entries malformed: nothing was run \(update this script\)$/m);
      expect(r.out).not.toContain('madeUpGuards');
    }
  });

  it.each([['--jobs'], ['--jobs', '0'], ['--jobs', '5'], ['--jobs', '1.5'], ['--jobs', '02'],
    ['--jobs', '2', '--jobs', '3'], ['--jobs=2'], ['--unknown'], ['--check', '--check'], ['']])('refuses malformed arguments %j before running', (...args) => {
    const r = run(args);
    expect(r.status).toBe(2);
    expect(r.out).toContain('Invalid argument');
    expect(r.out).not.toMatch(/killed|survived/);
  });

  it('checks every entry with valid worker options without starting a child', () => {
    const r = run(['--jobs', '4', '--check']);
    expect(r.status).toBe(0);
    expect(r.out).toMatch(/^\d+ mutants, each well formed$/m);
  });
});

type Event = { event: 'start' | 'end'; cwd: string; argv: string[]; changed: string[]; source: string; tailnetBin?: string; code?: number; barrierReady?: number };
/** A miniature real copy and an npx shim: no installed test runner, network,
 * Docker, or live settings can be reached. Every child records its own tree. */
function execute(args: string[], { survivor = '', baselineFails = false, missingCommand = false, checkoutChanges = false, startupWorkers = 0 } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'hb-mutant-workers-'));
  dirs.push(root);
  for (const dir of ['src', 'test', 'web', 'docs', 'scripts', 'deploy', 'node_modules', 'bin', 'home', 'tmp', 'barrier']) mkdirSync(join(root, dir));
  const guards = ['A', 'B', 'C', 'D', 'E'];
  const original = guards.map((id) => `guard${id}=on`).join('\n');
  writeFileSync(join(root, 'src', 'guards.ts'), original);
  for (const test of ['one', 'two', 'three']) writeFileSync(join(root, 'test', `${test}.test.ts`), '// fixture');
  for (const file of ['package.json', 'tsconfig.json', 'vitest.config.ts', 'channels.json', '.env.example']) writeFileSync(join(root, file), file.endsWith('.json') ? '{}' : '');
  const entries = guards.map((id, i) => [`fixture ${id}`, 'src/guards.ts', `guard${id}=on`, `guard${id}=off`,
    [`test/${i < 2 ? 'one' : i < 4 ? 'two' : 'three'}.test.ts`], ...(id === 'E' ? ['equivalent'] : id === 'B' ? [undefined, 'specific fixture'] : [])]);
  // JSON null is not the optional undefined note accepted by this runner.
  const table = JSON.stringify(entries).replace(',null,', ',undefined,');
  const script = SCRIPT.replace(/const MUTANTS = \[[\s\S]*?\n\];/, `const MUTANTS = ${table};`);
  expect(script).not.toBe(SCRIPT);
  writeFileSync(join(root, 'scripts', 'public-access-mutants.mjs'), script);
  const events = join(root, 'events.jsonl');
  if (!missingCommand) writeFileSync(join(root, 'bin', 'npx'), `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync('src/guards.ts', 'utf8');
const changed = source.split('\\n').filter(line => line.endsWith('=off')).map(line => line.slice(5, 6));
const argv = process.argv.slice(2), baseline = !argv.includes('--bail=1');
const entry = { cwd: process.cwd(), argv, changed, source, tailnetBin: process.env.HATCHABOT_TAILSCALE_BIN };
const record = event => fs.appendFileSync(process.env.MUTANT_EVENTS, JSON.stringify({ ...entry, ...event }) + '\\n');
record({ event: 'start' });
if (changed[0] === 'A' && process.env.MUTANT_EDIT_CHECKOUT) fs.writeFileSync(process.env.MUTANT_EDIT_CHECKOUT, 'changed during run');
const finish = barrierReady => {
  const code = baseline ? Number(process.env.MUTANT_BASELINE_FAILS) : changed[0] === 'E' || changed[0] === process.env.MUTANT_SURVIVOR ? 0 : 1;
  record({ event: 'end', code, barrierReady });
  process.exit(code);
};
const startupWorkers = Number(process.env.MUTANT_STARTUP_WORKERS);
if (!baseline && 'ABCDE'.indexOf(changed[0]) < startupWorkers) {
  // Each first-wave child stays active until every requested worker has
  // recorded its start. Scheduling latency cannot shrink the measured peak.
  fs.writeFileSync(path.join(process.env.MUTANT_BARRIER, changed[0]), 'ready');
  const deadline = Date.now() + 10_000;
  const awaitWorkers = () => {
    const ready = fs.readdirSync(process.env.MUTANT_BARRIER).length;
    if (ready === startupWorkers) return finish(ready);
    if (Date.now() >= deadline) {
      record({ event: 'end', code: 2, barrierReady: ready });
      process.exit(2);
    }
    setTimeout(awaitWorkers, 5);
  };
  awaitWorkers();
} else finish();
`, { mode: 0o755 });
  const result = spawnSync(process.execPath, [join(root, 'scripts', 'public-access-mutants.mjs'), ...args], {
    cwd: root, encoding: 'utf8', timeout: 20_000,
    env: { HOME: join(root, 'home'), TMPDIR: join(root, 'tmp'), PATH: pathEntry(join(root, 'bin')),
      MUTANT_EVENTS: events, MUTANT_SURVIVOR: survivor, MUTANT_BASELINE_FAILS: baselineFails ? '1' : '0',
      MUTANT_BARRIER: join(root, 'barrier'), MUTANT_STARTUP_WORKERS: String(startupWorkers),
      MUTANT_EDIT_CHECKOUT: checkoutChanges ? join(root, 'src', 'guards.ts') : '', HATCHABOT_TAILSCALE_BIN: '/never-run-this' },
  });
  expect(readFileSync(join(root, 'src', 'guards.ts'), 'utf8')).toBe(checkoutChanges ? 'changed during run' : original);
  const seen: Event[] = existsSync(events) ? readFileSync(events, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  expect(readdirSync(join(root, 'tmp'))).toEqual([]);
  return { status: result.status, out: `${result.stdout}${result.stderr}`, seen };
}

describe('isolated public-access mutant workers', () => {
  it.each([1, 2, 4])('runs every mutant with a %i-worker cap, then one complete clean baseline', (jobs) => {
    const r = execute(jobs === 1 ? [] : ['--jobs', String(jobs)], { startupWorkers: jobs });
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('4 killed, 0 survived, 1 not counted');
    expect(r.seen.filter(event => event.event === 'end' && event.barrierReady !== undefined)
      .map(event => event.barrierReady), 'every first-wave worker must reach the startup barrier')
      .toEqual(Array(jobs).fill(jobs));
    const active = new Set<string>();
    let peak = 0;
    for (const event of r.seen) {
      expect(event.tailnetBin).toBeUndefined();
      if (event.event === 'start') {
        expect(active.has(event.cwd)).toBe(false);
        active.add(event.cwd); peak = Math.max(peak, active.size);
      } else expect(active.delete(event.cwd)).toBe(true);
    }
    expect(active.size).toBe(0);
    expect(peak).toBe(jobs);
    const starts = r.seen.filter(event => event.event === 'start');
    const mutations = starts.slice(0, -1);
    expect(mutations).toHaveLength(5);
    expect(mutations.flatMap(event => event.changed).sort()).toEqual(['A', 'B', 'C', 'D', 'E']);
    expect(mutations.every(event => event.changed.length === 1 && event.argv.includes('--bail=1'))).toBe(true);
    expect(new Set(mutations.map(event => event.cwd)).size).toBe(jobs);
    expect(mutations.find(event => event.changed[0] === 'B')?.argv.slice(-2)).toEqual(['-t', 'specific fixture']);
    const baseline = starts.at(-1)!;
    expect(baseline.changed).toEqual([]);
    expect(baseline.argv).toEqual(['vitest', 'run', 'test/one.test.ts', 'test/two.test.ts', 'test/three.test.ts']);
    expect(mutations.every(event => event.cwd !== baseline.cwd)).toBe(true);
    expect(r.seen.slice(-2).map(event => event.cwd)).toEqual([baseline.cwd, baseline.cwd]);
  });

  it('keeps substring filters and still runs the entire baseline once', () => {
    const r = execute(['fixture A', '--jobs', '4', 'fixture D']);
    expect(r.status, r.out).toBe(0);
    expect(r.seen.filter(event => event.event === 'start').map(event => event.changed).sort()).toEqual([[], ['A'], ['D']]);
    expect(r.seen.at(-1)?.argv).toEqual(['vitest', 'run', 'test/one.test.ts', 'test/two.test.ts', 'test/three.test.ts']);
    const none = execute(['no matching fixture']);
    expect(none.status).toBe(2);
    expect(none.seen).toEqual([]);
  });

  it('uses the initial snapshot for the baseline even if the checkout changes during the run', () => {
    const r = execute(['--jobs', '2'], { checkoutChanges: true });
    expect(r.status, r.out).toBe(0);
    expect(r.seen.at(-1)?.source).toBe(['A', 'B', 'C', 'D', 'E'].map(id => `guard${id}=on`).join('\n'));
  });

  it('reports a survivor without abandoning other mutants or the baseline', () => {
    const r = execute(['--jobs', '3'], { survivor: 'B' });
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain('fixture B — SURVIVED');
    expect(r.out).toContain('3 killed, 1 survived, 1 not counted');
    expect(r.seen.filter(event => event.event === 'start')).toHaveLength(6);
    expect(r.seen.at(-1)?.changed).toEqual([]);
  });

  it('voids every result when the clean baseline fails', () => {
    const r = execute(['--jobs', '2'], { baselineFails: true });
    expect(r.status).toBe(1);
    expect(r.out).toContain('every result above is void');
    expect(r.seen.filter(event => event.event === 'start')).toHaveLength(6);
  });

  it('fails closed when the child command cannot start, without counting a kill', () => {
    const r = execute(['--jobs', '2'], { missingCommand: true });
    expect(r.status).toBe(1);
    expect(r.out.match(/could not check/g)).toHaveLength(5);
    expect(r.out).toContain('0 killed, 6 survived, 0 not counted');
    expect(r.out).toContain('every result above is void');
  });
});

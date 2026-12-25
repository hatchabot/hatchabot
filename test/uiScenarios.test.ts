import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathEntry, scriptEnv } from './helpers/scriptEnv.js';
import { runInNewContext } from 'node:vm';
import { joinScenarios, onlyPatterns, pickScenarios, readUiFiles, scenarioIndex, strayUiFiles, uiFileProblems, uiFilesIn } from '../scripts/ui-scenarios.mjs';

/**
 * The click-through's scenarios are files of scripts/ui/ (HB-1627), joined in the order
 * scripts/ui-clickthrough.mjs lists them (UI_FILES) into the code the page runs. Here: each file is
 * checked on its own, with its name and line in what is said; the files the harness lists are the
 * folder's; and the code the page gets is those files, each once, verbatim. The harness runs for real
 * in a sandbox: its container CLI a stand-in that keeps the page it was handed and answers as
 * Chrome's DOM dump would; docker and podman on its PATH are shims that fail. No container, browser
 * or network is reached.
 */
vi.setConfig({ testTimeout: 60_000 });
const SCRIPT = resolve('scripts/ui-clickthrough.mjs');
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

type Run = { code: number | null; out: string; pages: Record<string, string> };
/** The harness run with `args`; `answers` are the results each window's page reports, by its size. */
async function harness(args: string[], answers: Record<string, unknown[]> = {}): Promise<Run> {
  const root = mkdtempSync(join(tmpdir(), 'hb-ui-files-')); dirs.push(root);
  const home = join(root, 'home'), bin = join(root, 'bin'), tmp = join(root, 'tmp'), out = join(root, 'out');
  for (const d of [home, bin, tmp, out]) mkdirSync(d);
  for (const real of ['docker', 'podman']) writeFileSync(join(bin, real), `#!/bin/sh\necho "${real} is a shim in this test" >&2\nexit 97\n`, { mode: 0o755 });
  for (const [size, results] of Object.entries(answers)) writeFileSync(join(out, `answer.${size}`), JSON.stringify(results).replace(/&/g, '&amp;').replace(/"/g, '&quot;'));
  const cli = join(bin, 'fake-container');
  writeFileSync(cli, `#!/usr/bin/env bash
if [ "$1" = context ]; then echo unix:///fixture/engine; exit; fi
[ "$1" = --host ] && [ "$2" = unix:///fixture/engine ] || exit 98
shift 2
logging= profile=
for a in "$@"; do case "$a" in --enable-logging=stderr) logging=yes ;; --user-data-dir=*) profile=yes ;; *:/w) work="\${a%:/w}" ;; --window-size=*) size="\${a#--window-size=}" ;; esac; done
[ "$logging" = yes ] || { echo "Chrome stderr logging missing" >&2; exit 96; }
# Off the record (no profile folder), Chrome logs no console message, so no marker would come (HB-2088).
[ "$profile" = yes ] || { echo "Chrome profile folder missing" >&2; exit 95; }
printf '%s\n' '[1224/000000.000000:INFO:CONSOLE(1)] "data-ui-running=fixture", source: file:///w/page.html (1)' >&2
cp "$work/page.html" ${JSON.stringify(out)}"/page.$size.html"
answer='[]'; [ -f ${JSON.stringify(out)}"/answer.$size" ] && answer="$(cat ${JSON.stringify(out)}"/answer.$size")"
printf '<html data-ui-results="%s" data-ui-done="1"><body></body></html>' "$answer"
`, { mode: 0o755 });
  const child = spawn(process.execPath, [SCRIPT, ...args], { cwd: resolve('.'), env: scriptEnv(home, `${pathEntry(bin)}:/usr/bin:/bin`, { TMPDIR: tmp, CONTAINER_CLI: cli, NODE_V8_COVERAGE: '' }), stdio: ['ignore', 'pipe', 'pipe'] });
  let text = '';
  child.stdout.on('data', (b) => { text += b; });
  child.stderr.on('data', (b) => { text += b; });
  const code = await new Promise<number | null>((r) => child.on('close', (c) => r(c)));
  const pages = Object.fromEntries(readdirSync(out).filter((f) => f.startsWith('page.')).map((f) => [f.slice(5, -5), readFileSync(join(out, f), 'utf8')]));
  return { code, out: text, pages };
}

/** The scenarios' code in a page the harness wrote. */
const scenariosOf = (page: string) => {
  const from = page.indexOf('<script>setTimeout(() => { '), to = page.lastIndexOf(' }, 2500)</script></body>');
  return from < 0 || to < 0 ? '' : page.slice(from + '<script>setTimeout(() => { '.length, to);
};

/** The files of scripts/ui/ in the order the code holds them, each once and nothing else between, or why not. */
function filesInCode(code: string, files: Array<{ name: string; text: string }>): string[] | string {
  if (!code.startsWith('(() => {\n') || !code.endsWith('})();')) return 'not one function called at once';
  const order: string[] = [];
  let at = '(() => {\n'.length;
  const end = code.length - '})();'.length;
  while (at < end) {
    const f = files.find((x) => !order.includes(x.name) && x.text.length && code.startsWith(x.text, at));
    if (!f) return `at ${at}, code no file of scripts/ui/ holds: ${JSON.stringify(code.slice(at, at + 80))}`;
    order.push(f.name); at += f.text.length;
  }
  return order;
}

const file = (name: string, text: string) => ({ name, text });
const SHARED = file('shared.js', '  const results = [];\n  const ok = (what, cond) => { if (!cond) throw new Error(what); };\n');
const SUITE = file('suite.js', '  const T = {\n    home: async () => {},\n    viewBy: async () => {},\n  };\n');
const RUN = file('run.js', '  for (const [name, run] of Object.entries(T)) results.push(name);\n');

describe('the scenario files are checked one by one (HB-1627)', () => {
  it('a clean set has nothing to say', () => {
    expect(uiFileProblems(['shared.js', 'suite.js', 'run.js'], [SHARED, SUITE, RUN], ['run.js', 'shared.js', 'suite.js'])).toEqual([]);
  });

  it('a file that does not parse is said with its file and line', () => {
    const broken = file('suite.js', '  const T = {\n    home: async () => {},\n    viewBy: async () => {,\n  };\n');
    expect(uiFileProblems(['shared.js', 'suite.js', 'run.js'], [SHARED, broken, RUN], ['run.js', 'shared.js', 'suite.js']))
      .toEqual(["does not parse: scripts/ui/suite.js:3: Unexpected token ','"]);
  });

  it('two files that parse alone and not together are said with the file and line where they clash', () => {
    const again = file('more.js', '  const tick = 1;\n  const ok = 2;\n');
    expect(uiFileProblems(['shared.js', 'more.js', 'run.js'], [SHARED, again, RUN], ['more.js', 'run.js', 'shared.js']))
      .toEqual(["the files joined do not parse: scripts/ui/more.js:2: Identifier 'ok' has already been declared"]);
  });

  it('a file left out of the list, one listed and not there, one listed twice, and the list\'s ends are said', () => {
    expect(uiFileProblems(['suite.js', 'gone.js', 'suite.js', 'shared.js'], [SUITE, SUITE, SHARED], ['shared.js', 'suite.js', 'run.js'])).toEqual([
      'scripts/ui/run.js is not in UI_FILES (scripts/ui-clickthrough.mjs): list it where it runs',
      'scripts/ui/gone.js is in UI_FILES but not in scripts/ui/',
      'scripts/ui/suite.js is in UI_FILES twice',
      'UI_FILES starts with shared.js: the toolkit every scenario uses',
      'UI_FILES ends with run.js: it runs the suites, so they are all there before it',
      "the files joined do not parse: scripts/ui/suite.js:1: Identifier 'T' has already been declared",
      'two scenarios are called home (suite.js:2, suite.js:2): rename one (an object keeps only the last)',
      'two scenarios are called viewBy (suite.js:3, suite.js:3): rename one (an object keeps only the last)',
    ]);
  });

  it('a name used twice is said with both places, across files and suites, and a file must end its last line', () => {
    const phone = file('phone.js', '  const P = {\n    home: async () => {},\n  };');
    expect(uiFileProblems(['shared.js', 'suite.js', 'phone.js', 'run.js'], [SHARED, SUITE, phone, RUN], ['phone.js', 'run.js', 'shared.js', 'suite.js'])).toEqual([
      "scripts/ui/phone.js does not end with a newline: its last line would run into the next file's first",
      'two scenarios are called home (suite.js:2, phone.js:2): rename one (an object keeps only the last)',
    ]);
  });

  it('a file a formatter re-indented, a suite member not shaped as a scenario, a closing script tag, CR line ends and a file that would never run are said', () => {
    const lst = ['shared.js', 'suite.js', 'run.js'], present = ['run.js', 'shared.js', 'suite.js'];
    // Two spaces taken off every line: the index would find none of its scenarios.
    const flat = file('suite.js', 'const T = {\n  home: async () => {},\n};\n');
    expect(uiFileProblems(lst, [SHARED, flat, RUN], present)).toEqual(['scripts/ui/suite.js:1 starts a suite but not as `  const T = {` or `  Object.assign(T, {` two spaces in: its scenarios would not be indexed']);
    const sync = file('suite.js', '  const T = {\n    home: () => {},\n    // a comment\n  };\n');
    expect(uiFileProblems(lst, [SHARED, sync, RUN], present)).toEqual(['scripts/ui/suite.js:2 is a member of a suite but not `    name: async` four spaces in: it would not be indexed']);
    const tag = file('suite.js', "  const T = {\n    home: async () => { const s = '</script>'; },\n  };\n");
    expect(uiFileProblems(lst, [SHARED, tag, RUN], present)).toEqual(['scripts/ui/suite.js:2 has </script, which ends the page\'s script there: write <\\/script']);
    const crlf = file('suite.js', '  const T = {\r\n    home: async () => {},\r\n  };\r\n');
    expect(uiFileProblems(lst, [SHARED, crlf, RUN], present)[0]).toMatch(/suite\.js has Windows line endings/);
    expect(uiFileProblems(lst, [SHARED, SUITE, RUN], present, ['new.mjs', 'more/'])).toEqual([
      'scripts/ui/new.mjs would never run: the scenarios are .js files directly in scripts/ui/, listed in UI_FILES',
      'scripts/ui/more/ would never run: the scenarios are .js files directly in scripts/ui/, listed in UI_FILES',
    ]);
    const dir = mkdtempSync(join(tmpdir(), 'hb-uistray-'));
    try {
      for (const f of ['a.js', 'b.mjs', 'c.ts', 'a.js~', '.#a.js', 'notes.md']) writeFileSync(join(dir, f), '');
      mkdirSync(join(dir, 'sub'));
      expect(strayUiFiles(dir)).toEqual(['b.mjs', 'c.ts', 'sub/']);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('each scenario is indexed with its file, line and suite, in the order they run', () => {
    const more = file('more.js', '  const helper = () => ({\n    notAScenario: async () => {},\n  });\n  Object.assign(T, {\n    dragToGroup: async () => {},\n  });\n  const P = {\n    phoneTasksFit: async () => {},\n  };\n  const L = {\n    phoneLandscapeConsoleInsets: async () => {},\n  };\n');
    expect(scenarioIndex([SUITE, more])).toEqual([
      { name: 'home', file: 'suite.js', line: 2, suite: 'T' },
      { name: 'viewBy', file: 'suite.js', line: 3, suite: 'T' },
      { name: 'notAScenario', file: 'more.js', line: 2, suite: null },
      { name: 'dragToGroup', file: 'more.js', line: 5, suite: 'T' },
      { name: 'phoneTasksFit', file: 'more.js', line: 8, suite: 'P' },
      { name: 'phoneLandscapeConsoleInsets', file: 'more.js', line: 11, suite: 'L' },
    ]);
  });

  it('the code the page runs is the files\' text, verbatim and in order, in one function called at once', () => {
    expect(joinScenarios([SHARED, SUITE, RUN])).toBe(`(() => {\n${SHARED.text}${SUITE.text}${RUN.text}})();`);
  });
});

describe('the harness runs the files of scripts/ui/ it lists (HB-1627)', () => {
  const files = readUiFiles('scripts/ui', uiFilesIn('scripts/ui'));

  it('--check: the real files parse, the harness lists every one and no other, and no name is used twice; no Chrome', async () => {
    const run = await harness(['--check']);
    expect(run.code, run.out).toBe(0);
    expect(run.out).toMatch(new RegExp(`^${scenarioIndex(files).length} scenarios in ${files.length} files of scripts/ui/`));
    expect(run.pages).toEqual({});
  });

  it('every window\'s page runs each file of scripts/ui/ once, verbatim, shared.js first and run.js last, and nothing else', async () => {
    const run = await harness([]);
    expect(run.code, run.out).toBe(0);
    expect(Object.keys(run.pages).sort()).toEqual(['1400,1000', '360,800', '390,844', '844,390']);
    const order = filesInCode(scenariosOf(run.pages['1400,1000']!), files);
    expect(Array.isArray(order) ? [...order].sort() : order).toEqual(files.map((f) => f.name).sort());
    expect([order[0], order.at(-1)]).toEqual(['shared.js', 'run.js']);
    for (const page of Object.values(run.pages)) expect(page).toBe(run.pages['1400,1000']);
  });
});

describe('--only runs the scenarios named, in their usual order, after all the setup (HB-1627)', () => {
  it('reads each --only, split at commas, and says when one has no name after it', () => {
    expect(onlyPatterns(['--keep', '--only', 'home,viewBy', '--only=consoleMath*', '--only', ' phoneTasksFit '])).toEqual({ patterns: ['home', 'viewBy', 'consoleMath*', 'phoneTasksFit'], missing: false, stray: [] });
    expect(onlyPatterns(['--keep'])).toEqual({ patterns: [], missing: false, stray: [] });
    // Names after a space are not --only's: said, not left out.
    expect(onlyPatterns(['--only', 'home', 'viewBy', '--only=a', 'b']).stray).toEqual(['viewBy', 'b']);
    for (const argv of [['--only'], ['--only', '--keep'], ['--only=']]) expect(onlyPatterns(argv).missing, argv.join(' ')).toBe(true);
  });

  it('picks by name, or by the start of names ending in *, in run order whatever the order asked, and says what picks none', () => {
    const more = file('more.js', '  const helper = () => ({\n    consoleNotAScenario: async () => {},\n  });\n  Object.assign(T, {\n    consoleTabs: async () => {},\n    consoleTabsMove: async () => {},\n  });\n  const P = {\n    phoneTasksFit: async () => {},\n  };\n');
    const { picked, unmatched } = pickScenarios(scenarioIndex([SUITE, more]), ['phoneTasksFit', 'console*', 'home', 'consoleTab', 'nothingLikeThis*']);
    expect(picked.map((s) => `${s.suite} ${s.name}`)).toEqual(['T home', 'T consoleTabs', 'T consoleTabsMove', 'P phoneTasksFit']);
    expect(unmatched).toEqual(['consoleTab', 'nothingLikeThis*']);
  });

  it('leaves the others out of the run, still there for a scenario that calls one, and changes nothing else', async () => {
    const suites = file('suites.js', '  const T = {\n    home: async () => { results.push(\'home ran\'); },\n    viewBy: async () => { await T.home(); results.push(\'viewBy ran\'); },\n    dragToGroup: async () => {},\n  };\n  const P = {\n    phoneTasksFit: async () => {},\n  };\n  const L = {};\n');
    const run = file('run.js', '  globalThis.ran = (async () => { for (const [name, go] of Object.entries(T)) { results.push(name); await go(); } return results; })();\n');
    const code = joinScenarios([SHARED, suites, run], ['dragToGroup', 'viewBy']);
    const ctx: { ran?: Promise<string[]> } = {};
    runInNewContext(code, ctx);
    expect(await ctx.ran).toEqual(['viewBy', 'home ran', 'viewBy ran', 'dragToGroup']);
    const statement = code.slice(code.indexOf('  // --only'), code.indexOf(run.text));
    expect(code.replace(statement, '')).toBe(joinScenarios([SHARED, suites, run]));
  });

  const files = readUiFiles('scripts/ui', uiFilesIn('scripts/ui'));
  const pass = (name: string) => ({ name, ok: true, secs: 0 });

  it('a name that matches no scenario stops the harness before Chrome', async () => {
    const run = await harness(['--only', 'home,nothingLikeThis']);
    expect(run.code, run.out).toBe(1);
    expect(run.out).toContain('--only: nothingLikeThis matches no scenario in scripts/ui/');
    expect(run.pages).toEqual({});
    expect((await harness(['--only'])).code).toBe(1);
  });

  it('opens only the windows whose suite has one picked, each page running every file with the others left out of the run', async () => {
    const run = await harness(['--only', 'phoneTasksFit,home'], { '1400,1000': [pass('home')], '360,800': [pass('phoneTasksFit')], '390,844': [pass('phoneTasksFit')] });
    expect(run.code, run.out).toBe(0);
    expect(run.out).toContain('--only: 2 scenarios: home, phoneTasksFit');
    expect(run.out).toContain('3/3 passed');
    expect(Object.keys(run.pages).sort()).toEqual(['1400,1000', '360,800', '390,844']);
    const code = scenariosOf(run.pages['1400,1000']!);
    const runJs = files.find((f) => f.name === 'run.js')!.text;
    const statement = code.slice(code.indexOf('  // --only'), code.lastIndexOf(runJs));
    expect(statement).toContain('new Set(["home","phoneTasksFit"])');
    expect(code.endsWith(`${statement}${runJs}})();`)).toBe(true);
    const order = filesInCode(code.replace(statement, ''), files);
    expect(Array.isArray(order) ? [...order].sort() : order).toEqual(files.map((f) => f.name).sort());
  });

  it('a scenario picked that the page did not run fails the run', async () => {
    const run = await harness(['--only', 'home'], { '1400,1000': [] });
    expect(run.code, run.out).toBe(1);
    expect(run.out).toContain('✗ home — picked by --only, and the page did not run it');
    expect(run.out).toContain('0/1 passed');
  });
});

it('the capability alert scenario detects a confirmation whose Rebuild POST was lost', async () => {
  // Exercise the assertions themselves. Chrome exercises the DOM and event
  // bindings when the integrator runs capabilityAlertRebuild.
  async function scenario(deliver: boolean, cancelOnSwitch = true) {
    const agent = { id: 'a8', name: 'Garden' };
    const window = { __calls: [] as Array<{ path: string; method: string }>, __confirms: [] as string[],
      __confirmAnswer: true, __confirmByHand: false, __override: {} };
    const confirmDlg = { open: false };
    const button = { textContent: 'Rebuild', isConnected: true, click() {
      if (window.__confirmByHand) { confirmDlg.open = true; return; }
      window.__confirms.push('Rebuild ' + agent.name);
      if (deliver && window.__confirmAnswer) window.__calls.push({ method: 'POST', path: '/v1/agents/a8/rebuild' });
    } };
    const T = {} as { capabilityAlertRebuild(): Promise<void> };
    runInNewContext(readFileSync('scripts/ui/capability-alerts.js', 'utf8'), {
      T, window, confirmDlg, confirmTurn: Promise.resolve(), v2RefreshSheet() {},
      $: () => ({ click() { confirmDlg.open = false; } }),
      fetch: async () => ({ json: async () => [agent] }), refresh: async () => {},
      openV2Agent(id: string) { if (id !== agent.id && cancelOnSwitch) confirmDlg.open = false; },
      v2Find: () => agent, v2ViewKey: () => ['', '⚠ Alerts'], v2AgentDlg: { open: false },
      document: { querySelectorAll: () => [{ textContent: "Brave search isn't loaded", querySelector: () => button }] },
      eq: (label: string, got: unknown, want: unknown) => expect(got, label).toEqual(want),
      ok: (label: string, value: boolean) => expect(value, label).toBe(true),
      until: async (ready: () => boolean) => { if (!ready()) throw new Error('Expected browser action did not occur'); },
    });
    await T.capabilityAlertRebuild();
  }
  await expect(scenario(false)).rejects.toThrow('Expected browser action did not occur');
  await expect(scenario(true, false)).rejects.toThrow('Expected browser action did not occur');
  await scenario(true);
});

it('replays a seed within each suite and within --only selections', () => {
  const suites = ['T', 'P', 'L'].map(suite => `  const ${suite} = {\n` +
    Array.from({ length: 12 }, (_, i) => `    ${suite}${i}: async () => {},\n`).join('') + '  };\n').join('');
  const run = file('run.js', '  globalThis.orders = [T, P, L].map(Object.keys);\n');
  const order = (seed: number, only?: string[]) => {
    const ctx = { orders: [] as string[][] };
    runInNewContext(joinScenarios([SHARED, file('suites.js', suites), run], only, seed), ctx);
    return ctx.orders;
  };
  for (const only of [undefined, ['T2', 'T7', 'T0', 'P0', 'P4', 'P8', 'L1', 'L2', 'L3']]) {
    const shuffled = order(42, only);
    expect(order(42, only)).toEqual(shuffled);
    expect(order(124, only)).not.toEqual(shuffled);
    for (const [i, suite] of ['T', 'P', 'L'].entries()) {
      const names = Array.from({ length: 12 }, (_, n) => suite + n).filter(n => !only || only.includes(n));
      if (only) expect(shuffled[i]).toEqual(order(42)[i]!.filter(n => only.includes(n)));
      else {
        expect(shuffled[i]).not.toEqual(names);
        expect(shuffled[i]).not.toEqual(order(124)[i]);
      }
      expect([...shuffled[i]!].sort()).toEqual(names.sort());
    }
  }
});

it('prints a generated shuffle seed that --only can replay', async () => {
  const picked = ['--check', '--only=sheet*'];
  const generated = await harness(['--shuffle', ...picked]);
  const replay = /--shuffle=([0-9]+)/.exec(generated.out)?.[0];
  expect(replay, generated.out).toBeDefined();
  expect(await harness([replay!, ...picked])).toEqual(generated);
});

it('the CLI page executes the seeded bodies for each window and its filtered replay', async () => {
  const runner = readFileSync('scripts/ui/run.js', 'utf8');
  const only = ['classicMap', 'home', 'sheetKeyboard', 'phoneSkillsManagement', 'phoneEveryScreenFits', 'phoneLandscapeConsoleInsets'];
  const files = readUiFiles('scripts/ui', uiFilesIn('scripts/ui'));
  const index = scenarioIndex(files);
  const windows = { '1400,1000': 'T', '360,800': 'P', '390,844': 'P', '844,390': 'L' };
  const answers = Object.fromEntries(Object.entries(windows).map(([size, suite]) =>
    [size, index.filter(s => s.suite === suite && only.includes(s.name)).map(s => ({ name: s.name, ok: true }))]));
  async function execute(args: string[]) {
    const run = await harness(args, answers);
    expect(run.code, run.out).toBe(0);
    expect(Object.keys(run.pages).sort()).toEqual(Object.keys(windows).sort());
    const orders: Record<string, string[]> = {};
    for (const [size, html] of Object.entries(run.pages)) {
      // Substitute a recording body for each UI interaction. Assignment preserves
      // the actual CLI page's enumeration order and --only property descriptors.
      const probe = `for (const suite of [T, P, L]) for (const name of Object.keys(suite)) suite[name] = () => recorded.push(name);
        scenarioPage = () => ({ prepare() {}, closeDialogs() {}, restore() {} });
        globalThis.finished = `;
      const code = scenariosOf(html).replace(runner, () => probe + runner.trimStart());
      const recorded: string[] = [], markers: string[] = [], attrs = new Map<string, string>();
      const [innerWidth, innerHeight] = size.split(',').map(Number);
      const ctx = { recorded, innerWidth, innerHeight, v2Close() {}, finished: undefined as Promise<void> | undefined,
        clearTimeout, clearInterval, pollTimer: undefined, performance, console: { info(line: string) { markers.push(line); } },
        document: { documentElement: { setAttribute: attrs.set.bind(attrs), getAttribute: attrs.get.bind(attrs),
          removeAttribute: attrs.delete.bind(attrs) }, querySelector: () => null },
        window: { __pageLoops: [], __missing: new Set(), __pendingReplies: new Set(), __unusedExceptions: () => [],
          __resetReplies() {}, __cancelReplies() {}, setTimeout: queueMicrotask, clearTimeout, setInterval, clearInterval },
      };
      runInNewContext(code, ctx);
      await ctx.finished;
      expect(attrs.has('data-ui-done')).toBe(true);
      expect(markers).toEqual(recorded.map(name => 'data-ui-running=' + name));
      orders[size] = recorded;
    }
    return { orders, out: run.out };
  }
  const coverage = mkdtempSync(join(tmpdir(), 'hb-seed-coverage-'));
  dirs.push(coverage);
  const { orders: listed } = await execute([]);
  vi.stubEnv('NODE_V8_COVERAGE', coverage);
  let generated;
  try { generated = await execute(['--shuffle']); } finally { vi.unstubAllEnvs(); }
  expect(readdirSync(coverage)).toEqual([]);
  const seed = /--shuffle=([0-9]+)/.exec(generated.out)?.[0];
  expect(seed, generated.out).toBeDefined();
  const { orders: full } = await execute([seed!]);
  const { orders: replay } = await execute([seed!, '--only', only.join(',')]);
  expect(generated.orders).toEqual(full);
  for (const [size, suite] of Object.entries(windows)) {
    expect([...full[size]!].sort()).toEqual(index.filter(s => s.suite === suite).map(s => s.name).sort());
    if (suite === 'T') expect(full[size]).not.toEqual(listed[size]);
    expect(replay[size]).toEqual(full[size]!.filter(name => only.includes(name)));
  }
});

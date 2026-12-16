import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { regexpEscape } from '../src/domain/regexpEscape.js';
// @ts-expect-error — a plain .mjs script, no types
import { checkWeb } from '../scripts/check-web.mjs';
// @ts-expect-error — a plain .mjs script, no types
import { loadOrderProblems } from '../scripts/load-order.mjs';
// @ts-expect-error — a plain .mjs script, no types
import { bareIds, busyPairs, crossFileUses, elementIds, freeNames, htmlWrites, idNames, nativeAsks, offersOf, rawFetches, rawMarkup, registeredActions, staleCounters, topNames } from '../scripts/web-sinks.mjs';

/**
 * scripts/check-web.mjs fails the gate on an action that names no function.
 * The page names actions in markup (data-on-click="fn") and through
 * onAction() in its scripts, helpers included (B(label, onAction(…)), the
 * channel setup button); a function renamed and used only through a helper
 * once shipped a dead button unseen (audit 2026-10-23, B20). It also fails
 * on an inline on…="" handler, which the page's script policy cannot allow
 * without 'unsafe-inline' (HB-0810, HB-0812). Since HB-0811 the page's code
 * is classic scripts in web/app/: it fails on an inline script, a file no page
 * loads, and code that cannot run in the order the page loads it.
 */
const SCRIPT = resolve('scripts/check-web.mjs');
/** The files of web/ check-web reads: the pages and their scripts. */
const WEB = [...readdirSync('web').filter((f) => f.endsWith('.html')), ...readdirSync('web/app').map((f) => `app/${f}`)];

/**
 * check-web over web/ with some of its files changed or added (by their path under web/), in this process: what it
 * says and whether it passed, as the script's exit code and stderr would. Each case used to copy web/ and start the
 * script, one to four times: a second or more of a loaded machine's time each, and HB-1494's case of four ran past
 * its thirty seconds at load 60 to 130 (HB-1631). checkWeb() is the script's own checks; the script only runs it
 * and exits (its own cases below).
 */
function run(changed: Record<string, string>) {
  const over = new Map(Object.entries(changed).map(([f, text]) => [join('web', f), text]));
  const out: string[] = [], err: string[] = [];
  const ok = checkWeb({
    read: (path: string) => over.get(join(path)) ?? readFileSync(path, 'utf8'),
    list: (dir: string) => {
      const there = readdirSync(dir);
      return [...there, ...[...over.keys()].filter((p) => dirname(p) === join(dir) && !there.includes(basename(p))).map((p) => basename(p))];
    },
    log: (line: string) => out.push(line),
    error: (line: string) => err.push(line),
  });
  return { status: ok ? 0 : 1, stdout: out.join('\n'), stderr: err.join('\n') };
}

/** check-web over web/ with `from` replaced by `to` in the file that has it (or `in`), and `add`'s files put in or over. */
function check(from: string, to: string, opts: { in?: string; add?: Record<string, string> } = {}) {
  const at = opts.in ?? WEB.find((f) => readFileSync(join('web', f), 'utf8').includes(from));
  expect(at, `"${from}" is in a file of web/`).toBeDefined();
  expect(readFileSync(join('web', at!), 'utf8')).toContain(from);
  return run({ [at!]: readFileSync(join('web', at!), 'utf8').replace(from, to), ...opts.add });
}

describe('check-web as a script', () => {
  it('passes the page as it is, exit code 0', () => {
    const r = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8' });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('✓ web/app/core.js');
  });
  it('fails a page it finds a problem in, exit code 1, saying it on stderr', () => {
    const changed = run({ 'app/spare.js': 'const spare = 1;\n' });
    expect(changed.status).toBe(1);
    // The same check through the script, over a web/ of links to the real files and one file more.
    const d = mkdtempSync(join(tmpdir(), 'hb-checkweb-'));
    try {
      mkdirSync(join(d, 'web', 'app'), { recursive: true });
      for (const f of readdirSync('web', { withFileTypes: true })) if (f.isFile()) symlinkSync(resolve('web', f.name), join(d, 'web', f.name));
      for (const f of readdirSync('web/app')) symlinkSync(resolve('web/app', f), join(d, 'web', 'app', f));
      writeFileSync(join(d, 'web', 'app', 'spare.js'), 'const spare = 1;\n');
      const r = spawnSync(process.execPath, [SCRIPT], { cwd: d, encoding: 'utf8' });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('✗ web/app/spare.js: no page loads it');
      expect(r.stderr.trim()).toBe(changed.stderr);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });
});

describe('check-web sees the actions the page names', () => {
  it('the page as it is passes', () => {
    expect(check('<!doctype', '<!doctype').status).toBe(0);
  });
  it('a renamed function used only through B(label, onAction(…)) fails it', () => {
    const r = check('async function v2AppRollback(', 'async function v2AppRollbackRenamed(');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('the action table names "v2AppRollback", which is not defined');
  });
  it('a renamed function used only through the channel setup button fails it', () => {
    const r = check('function openChanSetup(', 'function openChanSetupRenamed(');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('the action table names "openChanSetup", which is not defined');
  });
  it('recognizes a feature’s function-valued bindings and rejects non-functions', () => {
    const errors: string[] = [];
    const code = 'const arrow = () => {}, ordinary = function() {}, count = 1; registerActions({ arrow, ordinary, count });';
    expect(registeredActions(code, (msg: string) => errors.push(msg))).toEqual(['arrow', 'ordinary', 'count']);
    registeredActions('registerActions({ pick }); var pick = () => {};', (msg: string) => errors.push(msg));
    expect(errors).toContain('the action "pick" is registered before its function is initialized');
    expect(errors).toContain('the action table names "count", which is not defined as a top-level function in this script');
  });
  it('rejects a nested lookalike, another feature’s handler and a duplicate registration', () => {
    const src = readFileSync('web/app/images.js', 'utf8');
    const r = run({ 'app/images.js': src + '\nfunction outer() { function inner() {} }\nregisterActions({ inner, openReport, discardTrial });' });
    expect(r.stderr).toContain('the action table names "inner", which is not defined as a top-level function in this script');
    expect(r.stderr).toContain('the action table names "openReport", which is not defined as a top-level function in this script');
    expect(r.stderr).toContain('the action "discardTrial" is registered twice');
    for (const indirect of ['window.registerActions({ openReport })', 'window.registerActions.call(window, { openReport })',
      'registerActions.apply(null, [{ openReport }])', 'const add = registerActions; add({ openReport })']) {
      const qualified = check('\ninitV2();', '\n' + indirect + ';\ninitV2();', { in: 'app/start.js' });
      expect(qualified.stderr, indirect).toContain('call registerActions directly');
    }
  });
  it('an action named in markup but missing from the table fails it', () => {
    const r = check('data-on-click="openInbox"', 'data-on-click="openInboxElsewhere"');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('the action "openInboxElsewhere" is not in the action table');
  });
  it('an action named through onAction() but missing from the table fails it', () => {
    const r = check("onAction('click', 'v2AppRollback'", "onAction('click', 'v2AppRollbackElsewhere'");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('the action "v2AppRollbackElsewhere" is not in the action table');
  });
  it('a toggle that names an action left out of TOGGLE_ACTIONS fails it, as does one listed that no toggle names: a toggle runs only those (HB-1623)', () => {
    const r = check("onAction('toggle', 'noteSetupOpen'", "onAction('toggle', 'v2SetView'");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('the action "v2SetView" is named for a toggle but is not in TOGGLE_ACTIONS (web/app/actions.js), so it never runs');
    expect(r.stderr).toContain('TOGGLE_ACTIONS (web/app/actions.js) names "noteSetupOpen", which no toggle uses: remove it');
  });
  it('an action name that is not a string literal fails it: it could not be checked', () => {
    const r = check("onAction('click', 'v2AppRollback'", "onAction('click', someName");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('name the action with a string literal');
  });
  it('an inline handler, in markup or in a string the script builds, fails it', () => {
    for (const [from, to] of [
      ['data-on-click="openInbox"', 'onclick="openInbox()"'],
      ["${onAction('click', 'v2StopCheck')}", 'onclick="v2StopCheck()"'],
    ] as const) {
      const r = check(from, to);
      expect(r.status, to).toBe(1);
      expect(r.stderr, to).toMatch(/line \d+: an inline onclick= handler/);
    }
  });
  it('a script tag that is neither a bare <script> nor a page script fails it, with the line named (HB-0620)', () => {
    for (const [from, to] of [
      ['<script src="app/core.js"></script>', '<script type="module" src="app/core.js"></script>'],
      ['<script src="app/core.js"></script>', '<script src="https://example.com/core.js"></script>'],
      ['<script src="app/core.js"></script>', '<script src="app/core.js" defer></script>'],
      ['<script src="app/core.js"></script>', '<script src="app/core.js"></script >'],
    ] as const) {
      const r = check(from, to, { in: 'index.html' });
      expect(r.status, to).toBe(1);
      expect(r.stderr, to).toMatch(/✗ web\/index\.html: inline-scripts: line \d+: a script (end )?tag that is/);
    }
  });
});

describe('check-web sees what splitting the page into scripts makes possible (HB-0811)', () => {
  it('reports an unresolved global through its error callback and finishes the other checks', () => {
    const code = readFileSync('web/app/actions.js', 'utf8');
    const r = run({ 'app/actions.js': code + '\nfunction readKey(key) { return window[key]; }' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/actions\.js: line \d+: computed global property/);
    expect(r.stdout).toContain('UNOFFERED_USE');
  });
  it('an inline script in a page fails it: the code goes in web/app/', () => {
    const r = check('<script src="app/core.js"></script>', '<script>const x = 1;</script><script src="app/core.js"></script>', { in: 'index.html' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/✗ web\/index\.html: line \d+: an inline <script>; put its code in a file in web\/app\//);
  });
  it('a file in web/app/ that no page loads fails it, and so does a page script that is not there', () => {
    expect(check('<!doctype', '<!doctype', { in: 'index.html', add: { 'app/spare.js': 'const spare = 1;\n' } }).stderr)
      .toContain('✗ web/app/spare.js: no page loads it');
    const gone = check('<script src="app/pwa.js"></script>', '<script src="app/pwa.js"></script><script src="app/missing.js"></script>', { in: 'index.html' });
    expect(gone.status).toBe(1);
    expect(gone.stderr).toMatch(/missing\.js/);
  });
  it('a script that does not parse fails it, named by its file', () => {
    const r = check('function runActions(', 'function runActions(}', { in: 'app/actions.js' });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('✗ web/app/actions.js:');
    // Read as a browser reads a classic script, not as a CommonJS file (node --check), which allows a top-level return.
    const ret = check('const $ = (id) => document.getElementById(id);', 'const $ = (id) => document.getElementById(id);\nreturn;', { in: 'app/core.js' });
    expect(ret.status).toBe(1);
    expect(ret.stderr).toMatch(/✗ web\/app\/core\.js:[\s\S]*Illegal return/);
  });
  it('code that runs at load and reaches a later script fails it: there, the function does not exist yet', () => {
    // core.js runs first; initV2 is declared in start.js, the last.
    const call = check('const $ = (id) => document.getElementById(id);', 'const $ = (id) => document.getElementById(id);\ninitV2();', { in: 'app/core.js' });
    expect(call.status).toBe(1);
    expect(call.stderr).toMatch(/web\/app\/core\.js:\d+: runs at load and reaches initV2 \(initV2\), which web\/app\/start\.js declares/);
    // A handler only registered at load is fine: it runs after every script has (start.js offering initV2, HB-1625).
    const start = readFileSync('web/app/start.js', 'utf8').replace('/* offers:', '/* offers: initV2,');
    const handler = check('const $ = (id) => document.getElementById(id);', "const $ = (id) => document.getElementById(id);\naddEventListener('resize', () => initV2());", { in: 'app/core.js', add: { 'app/start.js': start } });
    expect(handler.status, handler.stderr).toBe(0);
  });
  it('code that runs at load and reads a const of its own script before its line fails it: the read throws and the rest of the script does not run (HB-1494)', () => {
    // core.js marks the page for screenshots at load, from DEMO, which it sets the line before:
    // the declaration moved below that line (to the file's end).
    const decl = "const DEMO = new URLSearchParams(location.search).has('demo');\n";
    const src = readFileSync('web/app/core.js', 'utf8');
    expect(src).toContain(decl);
    expect(src.indexOf(decl)).toBeLessThan(src.indexOf("if (DEMO) document.documentElement.classList.add('demo');"));
    const r = run({ 'app/core.js': `${src.replace(decl, '')}\n${decl}` });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/web\/app\/core\.js:\d+: runs at load and reads DEMO \(DEMO\) before its const on line \d+ has set it/);
  });
  // One run of check-web each, or two: four in one case ran past its thirty seconds at load 60 to 130 (HB-1631).
  it('…and through a function called at load, too (HB-1494)', () => {
    const $ = 'const $ = (id) => document.getElementById(id);';
    const viaCall = check($, `${$}\nfunction early() { return lateValue; }\nearly();\nconst lateValue = 1;`, { in: 'app/core.js' });
    expect(viaCall.status).toBe(1);
    expect(viaCall.stderr).toMatch(/web\/app\/core\.js:\d+: runs at load and reads lateValue \(early → lateValue\) before its const on line \d+ has set it/);
  });
  it('…but one only stored for later (a handler) is fine, and so is a read below the line (HB-1494)', () => {
    const $ = 'const $ = (id) => document.getElementById(id);';
    const handler = check($, `${$}\naddEventListener('resize', () => lateValue);\nconst lateValue = 1;`, { in: 'app/core.js' });
    expect(handler.status, handler.stderr).toBe(0);
    const after = check($, `${$}\nfunction early() { return lateValue; }\nconst lateValue = 1;\nearly();`, { in: 'app/core.js' });
    expect(after.status, after.stderr).toBe(0);
  });
  // HB-1494's review: a name a top-level block, loop, catch, switch or label declares is its own
  // there, and was read as an early read of a later const of the same name; a class's extends
  // and static parts run as it is made, and were not looked at.
  it('takes a name declared in a top-level block, loop, catch or switch as its own there, and reads what a class runs as it is made', () => {
    const one = (code: string): string[] => loadOrderProblems([{ name: 'a.js', code }]);
    for (const code of [
      'for (const x of [1]) console.log(x);\nconst x = 2;',
      'for (let x = 0; x < 1; x++) console.log(x);\nconst x = 2;',
      'for (const x in {}) console.log(x);\nconst x = 2;',
      '{ const x = 1; console.log(x); }\nconst x = 2;',
      'if (globalThis.y) { let x = 1; console.log(x); }\nconst x = 2;',
      'try { JSON.parse("{"); } catch (err) { console.log(err); }\nconst err = 2;',
      'switch (globalThis.y) { case 1: { break; } default: const x = 1; console.log(x); }\nconst x = 2;',
      'x: for (const y of [1]) { if (y) continue x; break x; }\nconst x = 2;',
      'class A { static self = A.name; static { const b = A; console.log(b); } m() { return later; } f = later; }\nconst later = 1;',
    ]) expect(one(code), code).toEqual([]);
    for (const [code, read] of [
      ['{ console.log(later); }\nconst later = 1;', 'later (later)'],
      ['for (const y of [1]) console.log(later);\nconst later = 1;', 'later (later)'],
      ['class A extends Later {}\nconst Later = class {};', 'Later (Later)'],
      ['class A { static f = later; }\nconst later = 1;', 'later (later)'],
      ['class A { static { console.log(later); } }\nconst later = 1;', 'later (later)'],
      ['const B = class { [later] = 1; };\nconst later = "k";', 'later (later)'],
    ] as const) expect(one(code), code).toEqual([expect.stringMatching(new RegExp(`^a\\.js:1: runs at load and reads ${regexpEscape(read)} before its const on line 2 has set it`))]);
  });
  it('a let or const declared at the top of two scripts fails it: the second would not run at all', () => {
    // chanFor is channels.js's; core.js runs first.
    const r = check('const $ = (id) => document.getElementById(id);', 'const $ = (id) => document.getElementById(id);\nlet chanFor = null;', { in: 'app/core.js' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/web\/app\/channels\.js:\d+: "chanFor" is declared at the top of web\/app\/core\.js too/);
  });
});

describe("check-web holds the agent sheet's forms to their handles (HB-0644)", () => {
  it('rejects a current subject read in the continuation of a real save', () => {
    const r = check("    f.say('Renamed');", "    if (v2AgentId === f.id) toast(name);", { in: 'app/panels.js' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/renameAgent reads the current sheet/);
  });
  it('rejects a lookup deferred from the press', () => {
    const r = check("  const f = sheetSave('editDesc').hold('descBtn');", "  queueMicrotask(() => toast(sheetSession.id));\n  const f = sheetSave('editDesc').hold('descBtn');", { in: 'app/panels.js' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/saveDescription reads the current sheet/);
  });
  it('a new save that reads its agent and draws its answer by hand fails it twice (HB-0584 itself)', () => {
    const r = check('async function removeEnvVar(id, name) {', "async function addThing() {\n  await Promise.resolve();\n  const id = v2AgentId;\n  const u = await api(`/v1/agents/${id}/data-sources`, { method: 'POST', body: {} });\n  renderDataList(u.dataSources);\n}\nasync function removeEnvVar(id, name) {", { in: 'app/connections.js' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/connections\.js:\d+: addThing reads the current sheet/);
    expect(r.stderr).toMatch(/connections\.js:\d+: addThing calls renderDataList after an await, which draws into the edit forms/);
  });
  it("a class set whose model menu is drawn without its handle's draw fails it (HB-0590 itself)", () => {
    const r = check('      await refresh(false);', '    renderModelPickerForAgent(agents.find(x => x.id === id));', { in: 'app/classes.js' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/classes\.js:\d+: assignClass calls renderModelPickerForAgent after an await, which draws into the edit forms/);
  });
  it("a variable removed whose list is drawn without its handle's draw fails it", () => {
    const r = check('    f.draw(() => renderEnvList(updated.envVars));', '    renderEnvList(updated.envVars);', { in: 'app/connections.js' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/connections\.js:\d+: removeEnvVar calls renderEnvList after an await, which draws into the edit forms/);
  });
  it("a fill for an agent named, after an await, fails it: prepareEdit told the answer's agent fills the forms under another's sheet", () => {
    const r = check("    f.say('Renamed');", '    prepareEdit(f.id, name);', { in: 'app/panels.js' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/panels\.js:\d+: renameAgent calls prepareEdit after an await, which draws into the edit forms/);
  });
  it('a handle taken after an await fails it: it is for the agent shown by then', () => {
    const r = check("  const f = sheetSave('editDesc').hold('descBtn');", "  await refresh(false);\n  const f = sheetSave('editDesc').hold('descBtn');", { in: 'app/panels.js' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/panels\.js:\d+: saveDescription takes its handle \(sheetSave\) after an await/);
  });
  it("a handle taken in a promise's callback fails it", () => {
    const r = check('async function removeEnvVar(id, name) {', "function removeLater(id) {\n  api('/v1/agents').then(() => { const f = sheetSave(); return api(`/v1/agents/${f.id}/env/${id}`, { method: 'DELETE' }); });\n}\nasync function removeEnvVar(id, name) {", { in: 'app/connections.js' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/connections\.js:\d+: removeLater takes its handle \(sheetSave\) in a function that runs later/);
  });
  it('an error written in the shared box by hand after an await fails it', () => {
    const r = check("    f.saved();\n    f.say('Renamed');", "    f.saved();\n    $('editErr').textContent = '';", { in: 'app/panels.js' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/renameAgent touches the shared error box after an await/);
  });
  it("a model switch that gives its button back by hand fails it: under another agent's forms it cleared that agent's lock (HB-1484)", () => {
    const r = check('  } catch (e) { f.fail(e); }\n  finally { f.done(); }\n}\n\nasync function switchProfile() {',
      "  } catch (e) { f.fail(e); }\n  finally { $('modelBtn').disabled = false; }\n}\n\nasync function switchProfile() {", { in: 'app/connections.js' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/connections\.js:\d+: switchModel turns modelBtn on or off after an await: by then the forms may be another agent's.* \(HB-1484\)/);
  });
  it("a button given back by its attribute, after an await, fails it as one turned on by hand does (HB-1484)", () => {
    const r = check('  } catch (e) { f.fail(e); }\n  finally { f.done(); }\n}\n\nasync function switchProfile() {',
      "  } catch (e) { f.fail(e); }\n  finally { $('modelBtn').removeAttribute('disabled'); }\n}\n\nasync function switchProfile() {", { in: 'app/connections.js' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/connections\.js:\d+: switchModel turns modelBtn on or off after an await.* \(HB-1484\)/);
  });
  it("a hold taken after an await fails it: by then it holds the button of the agent shown (HB-1484)", () => {
    // switchProfile holds Use this from the press, through its question (HB-1626): here, after the question and the save's await.
    const code = readFileSync('web/app/connections.js', 'utf8'), hold = "  f.hold('profileBtn');\n";
    const saved = "    const saved = await f.request(`/v1/agents/${f.id}`, { method: 'PATCH', body: { aiProfileId: id } });\n";
    const start = code.indexOf(`${hold}  try {\n`), end = code.indexOf(saved, start) + saved.length;
    expect(start).toBeGreaterThan(-1); expect(end).toBeGreaterThan(start + saved.length);
    const from = code.slice(start, end);
    const r = check(from, from.replace(hold, '') + `  ${hold}`, { in: 'app/connections.js' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/connections\.js:\d+: switchProfile holds a button \(\.hold\) after an await: by then the forms may be another agent's.* \(HB-1484\)/);
  });
  it("a button set as its agent has it, after an await but outside the handle's draw, fails it (HB-1484)", () => {
    const r = check('    f.draw(onEditProfileChange);', "    sheetButton('modelBtn', f.id);", { in: 'app/connections.js' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/connections\.js:\d+: switchProfile sets a button as its agent has it \(sheetButton\) after an await.* \(HB-1484\)/);
  });
  it('a hold that no finally gives back fails it: an answer that throws leaves the button off until a reload (HB-1484)', () => {
    const held = check('  } catch (e) { f.fail(e); }\n  finally { f.done(); }\n}\n\nasync function deleteSnapshot(', '  } catch (e) { f.fail(e); }\n}\n\nasync function deleteSnapshot(', { in: 'app/connections.js' });
    expect(held.status).toBe(1);
    expect(held.stderr).toMatch(/connections\.js:\d+: takeSnapshot holds a button \(\.hold\) that no finally of its own gives back \(f\.done\(\), in no branch of it\).* \(HB-1484\)/);
  });
  it('a hold given back only in a branch of its finally fails it: the old savePeers shape (its request is peerSend now, HB-1582) left the press counted (HB-1484)', () => {
    const r = check('  } finally { f.done(); f.draw(() => peerButtons(f.id)); } // on again only while its list is the one read (SHEET_BUTTONS)',
      '  } finally { if (f.shown()) f.done(); f.draw(() => peerButtons(f.id)); }', { in: 'app/connections.js' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/connections\.js:\d+: peerSend holds a button \(\.hold\) that no finally of its own gives back \(f\.done\(\), in no branch of it\)/);
  });
  it('a list save no finally of its own ends fails it: its legacy × stayed refused until a reload (HB-1485)', () => {
    const r = check("    f.say(`${name} removed — Rebuild to apply it.`, 9000);\n    await refresh(false);\n  } catch (e) { f.fail(e); }\n  finally { f.done(); }",
      "    f.say(`${name} removed — Rebuild to apply it.`, 9000);\n    await refresh(false);\n  } catch (e) { f.fail(e); }", { in: 'app/connections.js' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/connections\.js:\d+: removeEnvVar saves a list \(\.redraws\) that no finally of its own ends \(f\.done\(\), in no branch of it\).* \(HB-1485\)/);
  });
  it("the web chat's Share button turned on by hand after its read fails it, as the others do (HB-1489)", () => {
    // The old shape: armed by its own read's guard, it came on while that agent's share was still out.
    const r = check('  const open = people.filter((p) => !p.shared);', "  $('tgShareBtn').disabled = false;\n  const open = people.filter((p) => !p.shared);", { in: 'app/panels.js' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/panels\.js:\d+: loadWebChatPeople turns tgShareBtn on or off after an await/);
    const share = check('  } finally { f.done(); }\n}\n\nasync function copyInvite', "    $('tgShareBtn').disabled = false;\n  }\n}\n\nasync function copyInvite", { in: 'app/panels.js' });
    expect(share.status).toBe(1);
    expect(share.stderr).toMatch(/panels\.js:\d+: shareWebChatWith turns tgShareBtn on or off after an await/);
  });
  it('a fill that notes its baseline by hand fails it: only sheetFill does', () => {
    const r = check("        $('editEmbedMode').value = cur.embedMode || 'baked';", "{ $('editEmbedMode').value = a.embedMode || 'baked'; v2SheetBaseline('editEmbedMode'); }", { in: 'app/connections.js' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/web\/app\/connections\.js:\d+: prepareEdit calls v2SheetBaseline: only sheetFill\(\) does/);
  });
});

describe('check-web holds each file to a ceiling of markup written by hand, and of raw fetches (HB-1623)', () => {
  const $ = 'const $ = (id) => document.getElementById(id);';
  it('counts a write of markup unless its value is html`…`, an empty string, a string with nothing put in, or a choice of those', () => {
    const lines = [
      'a.innerHTML = html`<b>${x}</b>`;',
      "a.innerHTML = '';",
      "a.innerHTML = '<hr>';",
      'a.innerHTML = `<hr>`;',
      "a.innerHTML = c ? html`<i>${x}</i>` : '';",
      'a.innerHTML += html`<i>${y}</i>`;',
      "a.insertAdjacentHTML('beforeend', html`<p>${z}</p>`);",
      "a.outerHTML = '';",
      'a.textContent = x;',
      'a.innerHTML = `<b>${esc(x)}</b>`;',
      'a.innerHTML = s;',
      "a.innerHTML += '<b>' + s + '</b>';",
      "a['innerHTML'] = s;",
      'a.outerHTML = c ? html`x` : s;',
      "a.insertAdjacentHTML('beforeend', rows.join(''));",
      'a.innerHTML = notHtml`<b>${x}</b>`;',
    ];
    expect(htmlWrites(lines.join('\n'))).toEqual([
      { line: 10, sink: 'innerHTML' }, { line: 11, sink: 'innerHTML' }, { line: 12, sink: 'innerHTML' }, { line: 13, sink: 'innerHTML' },
      { line: 14, sink: 'outerHTML' }, { line: 15, sink: 'insertAdjacentHTML' }, { line: 16, sink: 'innerHTML' },
    ]);
  });
  it('counts the other ways markup is parsed, on the same terms', () => {
    const lines = [
      'Object.assign(a, { innerHTML: s, title: s });',
      "Object.assign(a, { 'outerHTML': s });",
      'a.setHTMLUnsafe(s);',
      'Document.parseHTMLUnsafe(s);',
      'range.createContextualFragment(s);',
      "new DOMParser().parseFromString(s, 'text/html');",
      'document.write(s); document.writeln(s);',
      'frame.srcdoc = s;',
      "frame.setAttribute('srcdoc', s);",
      'Object.assign(a, { innerHTML: html`<b>${s}</b>` }); a.setHTMLUnsafe(html`<i>${s}</i>`); frame.srcdoc = \'\';',
      "a.setAttribute('title', s); other.write(s); Object.assign(a, { textContent: s });",
    ];
    expect(htmlWrites(lines.join('\n'))).toEqual([
      { line: 1, sink: 'innerHTML' }, { line: 2, sink: 'outerHTML' }, { line: 3, sink: 'setHTMLUnsafe' }, { line: 4, sink: 'parseHTMLUnsafe' },
      { line: 5, sink: 'createContextualFragment' }, { line: 6, sink: 'parseFromString' }, { line: 7, sink: 'document.write' }, { line: 7, sink: 'document.writeln' },
      { line: 8, sink: 'srcdoc' }, { line: 9, sink: 'srcdoc' },
    ]);
  });
  it('counts a fetch( made outside api() and sfFetch, naming the function it is in', () => {
    const code = [
      'const api = async (p) => { const r = await fetch(p); return r; };',
      'async function sfFetch(u, i) { await fetch(u, i); return pageHold(() => fetch(u, i)); }',
      "async function other() { return fetch('/v1/x'); }",
      "window.fetch('/a'); self.fetch('/a2'); globalThis.fetch('/a3');",
      "const get = () => fetch('/b');",
      "fetchLater('/c'); x.fetch('/d');",
      "function outer() { const api = () => fetch('/e'); function sfFetch() { return fetch('/f'); } }",
    ].join('\n');
    const others = [{ line: 3, within: 'other' }, { line: 4, within: '(top level)' }, { line: 4, within: '(top level)' }, { line: 4, within: '(top level)' },
      { line: 5, within: 'get' }, { line: 7, within: 'api' }, { line: 7, within: 'sfFetch' }];
    // Only core.js's own api and signin.js's own sfFetch, each declared at the top of its script, are passed by.
    expect(rawFetches(code, 'core.js')).toEqual([{ line: 2, within: 'sfFetch' }, { line: 2, within: 'sfFetch' }, ...others]);
    expect(rawFetches(code, 'signin.js')).toEqual([{ line: 1, within: 'api' }, ...others]);
    expect(rawFetches(code, 'cards.js')).toEqual([{ line: 1, within: 'api' }, { line: 2, within: 'sfFetch' }, { line: 2, within: 'sfFetch' }, ...others].sort((a, b) => a.line - b.line));
  });
  it('a new raw(…) fails it: markup put in unescaped is counted per file too', () => {
    expect(rawMarkup("const a = html`${raw(SVG)}`; const b = (s) => raw(s); rawish(s); x.raw(s);")).toEqual([{ line: 1, within: '(top level)' }, { line: 1, within: 'b' }]);
    const r = check($, `${$}\nfunction hbProbe(s) { return html\`<b>\${raw(s)}</b>\`; }`, { in: 'app/core.js' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/✗ web\/app\/core\.js: 1 raw\(…\) calls \(its ceiling, RAW_MARKUP_CEILING in scripts\/check-web\.mjs, is 0\): line \d+\. Put the value in html`…` as it is/);
  });
  it('a new write of markup by hand fails it, with its line and what to write instead; one through html`…` passes', () => {
    const r = check($, `${$}\nfunction hbProbe(el, s) { el.innerHTML = '<b>' + s + '</b>'; }`, { in: 'app/core.js' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/✗ web\/app\/core\.js: \d+ writes of markup that are not html`…` \(its ceiling, HTML_WRITE_CEILING in scripts\/check-web\.mjs, is \d+\): line [\d, ]*\b\d+\b[\d, ]*\. Build the markup with html`…` \(web\/app\/core\.js\), which escapes every value put in/);
    const ok = check($, `${$}\nfunction hbProbe(el, s) { el.innerHTML = html\`<b>\${s}</b>\`; el.innerHTML = ''; el.insertAdjacentHTML('beforeend', '<hr>'); el.outerHTML = s ? html\`<i>\${s}</i>\` : ''; }`, { in: 'app/core.js' });
    expect(ok.status, ok.stderr).toBe(0);
  });
  it('no page script has a ceiling left: each went down to 0, so a write by hand fails it in any file (HB-1623)', () => {
    for (const f of readdirSync('web/app')) expect(htmlWrites(readFileSync(join('web/app', f), 'utf8')), f).toEqual([]);
    // The last file to get there: the join page, with its own copy of html`…`.
    const r = check("note.innerHTML = html`", "note.innerHTML = '' + html`", { in: 'app/join.js' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/✗ web\/app\/join\.js: 1 writes of markup that are not html`…` \(its ceiling, HTML_WRITE_CEILING in scripts\/check-web\.mjs, is 0\): line \d+\./);
  });
  it('a new raw fetch fails it, and one moved to api() asks for its ceiling to be lowered', () => {
    const r = check($, `${$}\nfunction hbProbe() { return fetch('/v1/agents'); }`, { in: 'app/core.js' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/✗ web\/app\/core\.js: 1 fetch\( calls outside api\(\) and sfFetch \(its ceiling, RAW_FETCH_CEILING in scripts\/check-web\.mjs, is 0\): line \d+\. Make the request with api\(\)/);
    const code = readFileSync('web/app/operations.js', 'utf8');
    const [first] = rawFetches(code), line = code.split('\n')[first.line - 1]!;
    const n = rawFetches(code).length;
    const moved = check(line, line.replace('fetch(', 'sfFetch('), { in: 'app/operations.js' });
    expect(moved.status).toBe(1);
    expect(moved.stderr).toContain(`✗ web/app/operations.js: ${n - 1} fetch( calls outside api() and sfFetch, under its ceiling of ${n}: lower RAW_FETCH_CEILING['operations.js']`);
  });
});

describe("check-web holds each file to a ceiling of elements reached by a bare id, and of top-level names that are an id (HB-1625)", () => {
  const $ = 'const $ = (id) => document.getElementById(id);';
  it('finds the names no scope declares: parameters, blocks, loops, catches, classes and patterns declare theirs; a property or a key is no name', () => {
    const code = [
      'function f(a, { b, c: [d] = [e] }, ...g) { return a + b + d + g + h; }',
      'const k = (x = y) => { let z; { const w = 1; z = w; } return x + z + w; };',
      'for (const i of list) i.v; for (let j = 0; j < n; j++) j; try { t; } catch (err) { err.m; }',
      'class C extends Base { static s = q; [r]() { return C; } }',
      'obj.prop; obj[key]; ({ name: v, [ck]: 1 }); typeof maybe; assigned = 1; [p1, p2] = pair;',
      'var hoistedVar = 1; function later() { return hoistedVar + inner; function inner() {} }',
      'label: for (;;) { break label; } switch (sw) { case 1: { let inCase; inCase; } }',
    ].join('\n');
    expect(freeNames(code).map((r: { name: string; line: number }) => `${r.line}:${r.name}`)).toEqual([
      '1:e', '1:h', '2:y', '2:w', '3:list', '3:n', '3:t', '4:Base', '4:q', '4:r',
      '5:obj', '5:obj', '5:key', '5:v', '5:ck', '5:maybe', '5:assigned', '5:p1', '5:p2', '5:pair', '7:sw',
    ]);
  });
  it("an element's id named bare counts unless a page script declares the name; a name declared at the top that is an id counts too", () => {
    const ids = elementIds('<dialog id="loginDlg"></dialog><div id="toast"></div><p id="with-dash"></p>', 'el.innerHTML = `<i id="made"></i>`;');
    expect([...ids].sort()).toEqual(['loginDlg', 'made', 'toast']);
    const code = 'function f(loginDlg) { return loginDlg; }\nloginDlg.showModal(); made.hidden = true; toast("x"); $("loginDlg");\nfunction toast() {}\nconst made = 1;';
    expect(bareIds(code, { ids, declared: new Set(['toast']) })).toEqual([{ line: 2, name: 'loginDlg' }]);
    expect(idNames(code, ids)).toEqual([{ line: 3, name: 'toast' }, { line: 4, name: 'made' }]);
  });
  it("a name the window defines itself is never the element of that id, so it does not count", () => {
    const ids = elementIds('<div id="confirm"></div><div id="location"></div><div id="fetch"></div><div id="JSON"></div><div id="aboutDlg"></div>', '');
    const code = 'if (confirm("Sure?")) location.reload(); fetch("/x"); JSON.parse("1"); aboutDlg.close();';
    expect(bareIds(code, { ids, declared: new Set() })).toEqual([{ line: 1, name: 'aboutDlg' }]);
  });
  it("a new bare id fails it, with its line and what to write instead; $('id') passes", () => {
    const r = check($, `${$}\nfunction hbProbe() { return loginDlg.open; }`, { in: 'app/core.js' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/✗ web\/app\/core\.js: \d+ elements reached by their id as a bare name \(its ceiling, BARE_ID_CEILING in scripts\/check-web\.mjs, is \d+\): line [\d, ]+\. Reach the element with \$\('id'\)/);
    const ok = check($, `${$}\nfunction hbProbe() { return $('loginDlg').open; }`, { in: 'app/core.js' });
    expect(ok.status, ok.stderr).toBe(0);
  });
  it('no page script reaches an element by a bare id: the last, the edit dialog\'s, moved to $() (HB-1625), and the ceiling is 0 everywhere', () => {
    const html = readFileSync('web/index.html', 'utf8'), scripts = readdirSync('web/app').filter((f) => html.includes(`app/${f}`)).sort();
    const codes = scripts.map((f) => readFileSync(join('web/app', f), 'utf8'));
    const page = { ids: elementIds(html, ...codes), declared: new Set(codes.flatMap((c) => topNames(c).map((t: { name: string }) => t.name))) };
    const left = scripts.flatMap((f, i) => bareIds(codes[i]!, page).map((b: { line: number; name: string }) => `${f}:${b.line} ${b.name}`));
    expect(left).toEqual([]);
  });
  it("a new top-level name that is an element's id fails it", () => {
    const r = check($, `${$}\nfunction loginDlg() {}`, { in: 'app/core.js' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/✗ web\/app\/core\.js: \d+ names declared at the top that are an element's id \(its ceiling, ID_NAME_CEILING in scripts\/check-web\.mjs, is \d+\): line [\d, ]+\. Name it for what it is/);
  });
});

describe('check-web holds each file to what the others offer it (HB-1625)', () => {
  const $ = 'const $ = (id) => document.getElementById(id);';
  const sheet = readFileSync('web/app/sheet.js', 'utf8');
  /** sheet.js with renderV2Pane among what it offers, whether or not it offers anything yet. */
  const sheetOffering = sheet.includes('/* offers:') ? sheet.replace('/* offers:', '/* offers: renderV2Pane,') : `/* offers: renderV2Pane */\n${sheet}`;
  it('reads the names a file offers from its comment, over lines, and none without one', () => {
    expect(offersOf('// web/app/x.js: what it is\n/* offers: api,\n   toast */\nfunction api() {}')).toEqual({ names: ['api', 'toast'], line: 2 });
    expect(offersOf('function api() {}')).toBeNull();
  });
  it("lists each name a file takes from another file of its page, including action references", () => {
    const owner = new Map([['api', 'core.js'], ['toast', 'core.js'], ['go', 'a.js'], ['stay', 'a.js'], ['mine', 'actions.js']]);
    const code = [
      'function mine() { api(); api(); toast(); }',
      'registerActions({ go, stay, mine });',
    ].join('\n');
    expect(crossFileUses(code, 'actions.js', owner)).toEqual([
      { line: 1, name: 'api', from: 'core.js' }, { line: 1, name: 'toast', from: 'core.js' }, { line: 2, name: 'go', from: 'a.js' }, { line: 2, name: 'stay', from: 'a.js' },
    ]);
  });
  it('a use of a name another file does not offer fails it, with its line and what to do instead; offering it passes', () => {
    const probe = `${$}\nfunction hbProbe() { return renderV2Pane; }`;
    const r = check($, probe, { in: 'app/core.js' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/✗ web\/app\/core\.js: \d+ names taken from another file of the page that it does not offer \(its ceiling, UNOFFERED_USE_CEILING in scripts\/check-web\.mjs, is \d+\): line [\d, ]+\. Name it in the offers of the file that declares it/);
    const ok = check($, probe, { in: 'app/core.js', add: { 'app/sheet.js': sheetOffering } });
    expect(ok.status, ok.stderr).toBe(0);
  });
  it('an offer of a name the file does not declare, or that no other file uses, fails it', () => {
    const first = readFileSync('web/app/core.js', 'utf8').split('\n')[0]!;
    const r = check(first, `/* offers: hbNothing, toastTimer */\n${first}`, { in: 'app/core.js' });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('✗ web/app/core.js: line 1: it offers "hbNothing", which it does not declare at its top: take it out of its offers');
    expect(r.stderr).toContain('✗ web/app/core.js: line 1: it offers "toastTimer", which no other file of its page uses: take it out of its offers');
  });
});

describe('check-web holds each file to a ceiling of stale-answer counters written by hand (HB-1624)', () => {
  const $ = 'const $ = (id) => document.getElementById(id);';
  it('counts a ++ of a …Gen, …Seq or …Epoch, and a ++ whose number is kept and compared after, whatever it is called', () => {
    const code = [
      'const mine = ++healthSeq;',
      'bp.gen++; ++chanOpenGen; voiceEpoch++;',
      'gen = ++editLoad; const turn = ++asked; const s = String(++spendChartSeq);',
      'for (let i = 0; i < 3; i++) count++; if (!fails++) x(); total += 1; mgmtTick++ % 4;',
      "latest('health');",
      'if (gen !== editLoad || turn < answered) stop(); answered = turn;',
    ].join('\n');
    expect(staleCounters(code)).toEqual([
      { line: 1, counter: 'healthSeq' }, { line: 2, counter: 'gen' }, { line: 2, counter: 'chanOpenGen' }, { line: 2, counter: 'voiceEpoch' },
      { line: 3, counter: 'editLoad' }, { line: 3, counter: 'asked' }, { line: 3, counter: 'spendChartSeq' },
    ]);
  });
  it('counts `+= 1` and `n = n + 1` of such a name, a …Turn, a number kept from a `+ 1` or copied to compare; not a plain id', () => {
    const code = [
      'healthTurn += 1; editGen = editGen + 1; ++nextTurn;',
      "const read = String(Number(el.dataset.read || 0) + 1); el.dataset.read = read; if (el.dataset.read !== read) stop();",
      'const epoch = sharingView, inv = { view: sharingView }; sharingView++; if (epoch !== sharingView || inv.view !== sharingView) stop();',
      'const id = ++nextId; items.push({ id }); const n = ++made; const next = rows.length + 1; total += 1;',
      'if (items.find((x) => x.id === id) && next > 2 && n) toast(total);',
    ].join('\n');
    expect(staleCounters(code)).toEqual([
      { line: 1, counter: 'healthTurn' }, { line: 1, counter: 'editGen' }, { line: 1, counter: 'nextTurn' },
      { line: 2, counter: 'read' }, { line: 3, counter: 'sharingView' },
    ]);
  });
  it("passes by core.js's own latest, and only there", () => {
    const helper = 'function latest(key) { const turn = ++taken; const ok = () => taken === turn; return { ok }; }\nlet loadTurn = 0; loadTurn++;';
    expect(staleCounters(helper, 'core.js')).toEqual([{ line: 2, counter: 'loadTurn' }]);
    expect(staleCounters(helper, 'start.js')).toEqual([{ line: 1, counter: 'taken' }, { line: 2, counter: 'loadTurn' }]);
  });
  it('a new counter fails it, with its line and what to write instead; latest(key) passes', () => {
    const r = check($, `${$}\nlet hbProbeSeq = 0;\nasync function hbProbe() { const mine = ++hbProbeSeq; await api('/v1/agents'); return mine === hbProbeSeq; }`, { in: 'app/core.js' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/✗ web\/app\/core\.js: 1 stale-answer counters written by hand \(\+\+…Gen, …Seq, …Epoch, …Turn; a number kept or copied to compare after\) \(its ceiling, STALE_COUNTER_CEILING in scripts\/check-web\.mjs, is 0\): line \d+\. Take a turn with latest\(key\)/);
    const ok = check($, `${$}\nasync function hbProbe() { const t = latest('hbProbe'); await api('/v1/agents'); return t.ok(); }`, { in: 'app/core.js' });
    expect(ok.status, ok.stderr).toBe(0);
  });
});

describe("check-web holds each file to a ceiling of the browser's own questions, confirm( and prompt( (HB-1626)", () => {
  const $ = 'const $ = (id) => document.getElementById(id);';
  it('counts confirm( and prompt(, bare or the window\'s, naming the function each is in; the page\'s askConfirm and other prompts are not', () => {
    const code = [
      "function a() { if (!confirm('x')) return; }",
      "const b = () => prompt('y', ''); window.confirm('z'); self.prompt('w'); globalThis.confirm('v');",
      "async function c() { if (!await askConfirm('x')) return; deferredInstall.prompt(); other.confirm('u'); confirmPick(true); }",
    ].join('\n');
    expect(nativeAsks(code)).toEqual([
      { line: 1, within: 'a', call: 'confirm' }, { line: 2, within: 'b', call: 'prompt' }, { line: 2, within: '(top level)', call: 'confirm' },
      { line: 2, within: '(top level)', call: 'prompt' }, { line: 2, within: '(top level)', call: 'confirm' },
    ]);
  });
  it('a new confirm( or prompt( fails it, with its line and what to ask with instead: none is left, and the ceiling is 0 everywhere', () => {
    const r = check($, `${$}\nfunction hbProbe() { return confirm('Made up?'); }`, { in: 'app/core.js' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/✗ web\/app\/core\.js: 1 calls of confirm\( or prompt\( \(its ceiling, NATIVE_ASK_CEILING in scripts\/check-web\.mjs, is 0\): line \d+\. Ask with `await askConfirm\(text\)`/);
    const typed = check($, `${$}\nasync function hbProbe() { return prompt('Made up?', ''); }`, { in: 'app/core.js' });
    expect(typed.status).toBe(1);
    expect(typed.stderr).toContain('for a prompt(, `await askText(text, { value })`');
    // Every question moved onto the page's own dialog (HB-1626): no page script asks with the browser's.
    const html = readFileSync('web/index.html', 'utf8');
    const left = readdirSync('web/app').filter((f) => html.includes(`app/${f}`) && nativeAsks(readFileSync(join('web/app', f), 'utf8')).length);
    expect(left).toEqual([]);
  });
});

describe('check-web holds each file to a ceiling of buttons kept busy by hand (HB-1626)', () => {
  const $ = 'const $ = (id) => document.getElementById(id);';
  it('counts a button turned off, then on again after an await, in one function; not one turned on before it, another button, or an await of a function inside it', () => {
    const code = [
      "async function a(btn) { btn.disabled = true; try { await api('/x'); } finally { btn.disabled = false; } }",
      "async function b() { $('go').disabled = true; try { await api('/x'); } catch (e) { $('go').disabled = false; } }",
      "async function c(btn) { btn.disabled = true; btn.disabled = false; await api('/x'); }",
      "async function d(btn, other) { btn.disabled = true; await api('/x'); other.disabled = false; }",
      "async function e(btn) { btn.disabled = true; list.forEach(async () => { await api('/x'); }); btn.disabled = false; }",
      "async function f(btn) { await withBusy(btn, async () => { await api('/x'); }); }",
      "const g = async (sel) => { sel.disabled = true; await api('/x'); sel.disabled = false; };",
    ].join('\n');
    expect(busyPairs(code)).toEqual([{ line: 1, button: 'btn', within: 'a' }, { line: 2, button: "$('go')", within: 'b' }, { line: 7, button: 'sel', within: 'g' }]);
    // withBusy's own pair, in core.js, is the one meant.
    const own = 'async function withBusy(button, fn) { if (button) button.disabled = true; try { return await fn(); } finally { if (button) button.disabled = false; } }';
    expect(busyPairs(own, 'core.js')).toEqual([]);
    expect(busyPairs(own, 'cards.js')).toEqual([{ line: 1, button: 'button', within: 'withBusy' }]);
  });
  it('a new pair fails it, with its line and what to keep it busy with instead; withBusy passes', () => {
    const r = check($, `${$}\nasync function hbProbe(btn) { btn.disabled = true; try { await api('/v1/agents'); } finally { btn.disabled = false; } }`, { in: 'app/core.js' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/✗ web\/app\/core\.js: 1 buttons kept busy by hand .* \(its ceiling, BUSY_PAIR_CEILING in scripts\/check-web\.mjs, is 0\): line \d+\. Keep it busy with `await withBusy\(button/);
    const ok = check($, `${$}\nasync function hbProbe(btn) { await withBusy(btn, () => api('/v1/agents')); }`, { in: 'app/core.js' });
    expect(ok.status, ok.stderr).toBe(0);
  });
});

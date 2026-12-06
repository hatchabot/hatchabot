// Checks the scripts of every page in web/: each parses (one bad escape in a
// template literal stops its whole script), the pages hold no inline script
// (their code is in web/app/, HB-0811), every file there is a page's, the
// scripts can run in the order a page loads them (load-order.mjs), the event
// actions are sound, the agent sheet's forms take answers only through
// their handles (sheet-state.mjs, HB-0644), and no file has more writes of
// markup that are not html`…`, or raw fetches, than its ceiling (web-sinks.mjs,
// HB-1623), nor more elements reached by a bare id, or top-level names that
// are an element's id (HB-1625), nor more stale-answer counters written by
// hand (HB-1624), nor more of the browser's confirm( and prompt(, or buttons
// kept busy by hand, than withBusy would keep (HB-1626), nor more names taken
// from another file of its page that the other file does not offer, and that
// each file offers only names it declares and another file uses (HB-1625).
// It runs as part of `npm test`: a page that doesn't parse fails CI. The tests
// call checkWeb() in their own process over web/ with a file changed, rather
// than start this script for each case (HB-1631).
import { readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Script } from 'node:vm';
import { pageScripts, pageWithScripts } from './inline-scripts.mjs';
import { loadOrderProblems } from './load-order.mjs';
import { sheetFormIds, sheetStateProblems } from './sheet-state.mjs';
import { bareIds, busyPairs, crossFileUses, elementIds, htmlWrites, idNames, nativeAsks, offersOf, rawFetches, rawMarkup, staleCounters, topNames } from './web-sinks.mjs';

let failed = false;
/** How a run reads web/ (the disk, or a test's web/ with a file changed: checkWeb) and where it says what it found. */
let files = { read: (path) => readFileSync(path, 'utf8'), list: (dir) => readdirSync(dir) };
let say = { log: (line) => console.log(line), error: (line) => console.error(line) };

/**
 * The page's event actions (HB-0810; web/index.html, onAction and actionFor).
 * No inline on…="" handler may come back: it needs 'unsafe-inline' in the
 * page's script policy (HB-0812). Every action an element names, in its
 * markup or through onAction(), must be in the action table, and every name
 * in the table must be DEFINED in the page's scripts: a button whose function
 * was never written shipped twice (📊 Sources, ⟳ Sync models), and a renamed
 * one once (audit 2026-10-23, B20), each a silent failure caught by a user.
 * A toggle runs only the actions in TOGGLE_ACTIONS (web/app/actions.js,
 * HB-1623): each one an element names for a toggle must be there, or it would
 * silently not run, and each one there must be named for a toggle.
 */
function checkHandlers(file, html, js) {
  const fail = (msg) => { failed = true; say.error(`✗ web/${file}: ${msg}`); };
  for (const m of html.matchAll(/(?<![\w-])on([a-z]+)\s*=\s*\\?["']/g)) {
    const line = html.slice(0, m.index).split('\n').length;
    fail(`line ${line}: an inline on${m[1]}= handler; name an action with data-on-${m[1]} (onAction() in a script) instead`);
  }
  // Definitions: function declarations and const/let/var fn = ...
  const defined = new Set([
    ...[...js.matchAll(/function\s+([A-Za-z_$][\w$]*)/g)].map((m) => m[1]),
    ...[...js.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/g)].map((m) => m[1]),
  ]);
  // A second top-level function of the same name silently replaces the first
  // in one script: Discord/Slack "Add to pool", the roster's "Copy invitation"
  // and the master's Proposals all ran someone else's function (2026-09-27).
  const decl = [...js.matchAll(/^(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/gm)].map((m) => m[1]);
  for (const name of new Set(decl.filter((n, i) => decl.indexOf(n) !== i))) fail(`function "${name}" is declared twice — the second replaces the first`);

  const named = new Set();
  for (const m of html.matchAll(/\bdata-on-[a-z]+="([^"$]*)"/g)) for (const n of m[1].split(' ')) named.add(n);
  for (const m of js.matchAll(/\bonAction\(\s*'[a-z]+'\s*,\s*([^,)]+)/g)) {
    const lit = /^'([A-Za-z_$][\w$]*(?: [A-Za-z_$][\w$]*)*)'$/.exec(m[1].trim());
    if (!lit) { fail(`onAction(…, ${m[1].trim()}): name the action with a string literal, so it can be checked`); continue; }
    for (const n of lit[1].split(' ')) named.add(n);
  }
  const toggles = new Set([
    ...[...html.matchAll(/\bdata-on-toggle="([^"$]*)"/g)].flatMap((m) => m[1].split(' ')),
    ...[...js.matchAll(/\bonAction\(\s*'toggle'\s*,\s*'([^']*)'/g)].flatMap((m) => m[1].split(' ')),
  ]);
  if (toggles.size) {
    const set = /const TOGGLE_ACTIONS = new Set\(\[([^\]]*)\]\)/.exec(js);
    const allowed = new Set(set ? [...set[1].matchAll(/'([A-Za-z_$][\w$]*)'/g)].map((m) => m[1]) : []);
    if (!set) fail('names toggle actions but has no TOGGLE_ACTIONS (web/app/actions.js)');
    for (const n of toggles) if (set && !allowed.has(n)) fail(`the action "${n}" is named for a toggle but is not in TOGGLE_ACTIONS (web/app/actions.js), so it never runs: add it there if it is safe to run with no gesture (it notes a fold, or fills a drawer)`);
    for (const n of allowed) if (!toggles.has(n)) fail(`TOGGLE_ACTIONS (web/app/actions.js) names "${n}", which no toggle uses: remove it`);
  }
  if (!named.size) return;
  const table = /function actionFor\(name\) \{\s*ACTIONS \?\?= \{([^}]*)\};/.exec(js);
  if (!table) { fail('names actions but has no action table (actionFor)'); return; }
  const inTable = new Set(table[1].split(',').map((n) => n.trim()).filter(Boolean));
  for (const n of named) if (!inTable.has(n)) fail(`the action "${n}" is not in the action table (actionFor)`);
  for (const n of inTable) {
    if (!defined.has(n)) fail(`the action table names "${n}", which is not defined`);
    if (!named.has(n)) fail(`the action table names "${n}", which nothing uses: remove it`);
  }
}

/**
 * A script as the browser reads it: classic, not a module, and not a function
 * body (`node --check` reads a .js file as CommonJS, which allows a top-level
 * return). Compiled, never run; one process for all of them.
 */
function syntaxOk(label, code) {
  try {
    new Script(code, { filename: label });
  } catch (e) {
    failed = true;
    say.error(`✗ ${label}:\n${e instanceof Error ? (e.stack ?? e.message).split('\n    at ')[0] : e}`);
    return false;
  }
  say.log(`✓ ${label}`);
  return true;
}

/**
 * Writes of markup not escaped by construction: an innerHTML, outerHTML, insertAdjacentHTML or the
 * like (web-sinks.mjs) whose value is not an html`…` template, '' or a string with nothing put in. Escaping
 * by hand has held so far, but nothing checks it; html`…` escapes every value put in unless it is
 * html`…` itself or raw(…).
 */
const HTML_WRITES = {
  what: 'writes of markup that are not html`…`',
  find: htmlWrites,
  name: 'HTML_WRITE_CEILING',
  instead: 'Build the markup with html`…` (web/app/core.js), which escapes every value put in: ${x}, not ${esc(x)}; html`…` and raw(…) go in as they are, raw(…) only for markup known to be safe, with a comment saying why.',
  ceiling: {},
};
/** Requests made with fetch( outside api() and sfFetch, which ask the second factor when the server wants it (web-sinks.mjs). */
const RAW_FETCHES = {
  what: 'fetch( calls outside api() and sfFetch',
  find: rawFetches,
  name: 'RAW_FETCH_CEILING',
  instead: 'Make the request with api() (web/app/core.js), or sfFetch (web/app/signin.js) for what api() cannot carry (a file up or down): both ask the second factor when the server wants it, which a fetch( of its own does not.',
  ceiling: { 'channels.js': 2, 'join.js': 7, 'operations.js': 1, 'signin.js': 5 },
};
/** Markup put in unescaped with raw(…) (web-sinks.mjs): each one only for markup known to be safe, with a comment saying why. */
const RAW_MARKUP = {
  what: 'raw(…) calls',
  find: rawMarkup,
  name: 'RAW_MARKUP_CEILING',
  instead: 'Put the value in html`…` as it is, which escapes it; raw(…) is only for markup the page itself made (as V2_MARK_SVG), with a comment saying why it is safe, and a ceiling raised here in the same change.',
  ceiling: { 'channels.js': 1, 'console.js': 1, 'home.js': 1, 'messaging.js': 1, 'signin.js': 1 },
};
/**
 * The page's scripts and its markup, by script (web/app/NAME.js): the ids of the elements of the
 * page that loads it (elementIds), and the names its scripts declare at their top (topNames). A script two pages load
 * (theme.js) takes both.
 */
const pageOf = new Map();
const pageFor = (file) => pageOf.get(file) ?? { ids: new Set(), declared: new Set(), owners: [] };
/** Elements reached by their id as a bare name (web-sinks.mjs, HB-1625). */
const BARE_IDS = {
  what: 'elements reached by their id as a bare name',
  find: (code, file) => bareIds(code, pageFor(file)),
  name: 'BARE_ID_CEILING',
  instead: "Reach the element with $('id') (web/app/core.js): `loginDlg.showModal()` is `$('loginDlg').showModal()`. A bare id is a property of window, which a script that declares the name, or an id that changes, takes away with nothing to say so.",
  ceiling: {},
};
/** Names declared at the top of a script that are an element's id too (web-sinks.mjs, HB-1625). */
const ID_NAMES = {
  what: 'names declared at the top that are an element\'s id',
  find: (code, file) => idNames(code, pageFor(file).ids),
  name: 'ID_NAME_CEILING',
  instead: "Name it for what it is, the element or the name (the element toastBox and the function toast, the element v2Pane and the function renderV2Pane, the element consoleTabBar and the list consoleTabs): the element of that id is a property of window, which a top-level name of the same spelling hides, and a reader takes one for the other.",
  ceiling: {},
};
/** Stale-answer counters written by hand (web-sinks.mjs, HB-1624). */
const STALE_COUNTERS = {
  what: 'stale-answer counters written by hand (++…Gen, …Seq, …Epoch, …Turn; a number kept or copied to compare after)',
  find: staleCounters,
  name: 'STALE_COUNTER_CEILING',
  instead: "Take a turn with latest(key) (web/app/core.js): `const t = latest('what')` before the request, `if (!t.ok()) return;` (or t.draw(…)) after each await; a bare `latest('what');` ends the turns out where a counter was bumped, and `latest.now('what')` is the turn under way, for a step of what is shown now. In the agent sheet's forms, sheetRead(…) (web/app/sheetstate.js).",
  ceiling: {},
};
/** The browser's own questions, confirm( and prompt( (web-sinks.mjs, HB-1626): the page asks in its own dialog. */
const NATIVE_ASKS = {
  what: 'calls of confirm( or prompt(',
  find: nativeAsks,
  name: 'NATIVE_ASK_CEILING',
  instead: "Ask with `await askConfirm(text)` (web/app/core.js), the page's own dialog, in the same words: true on Yes, false on No or Esc; for a prompt(, `await askText(text, { value })`: what is typed, or null on No or Esc.",
  ceiling: {},
};
/** Buttons kept busy by hand around an await (web-sinks.mjs, HB-1626): withBusy keeps them. */
/** What a file takes from another file of its page (web-sinks.mjs, crossFileUses and offersOf, HB-1625). */
const crossUses = new Map(), offers = new Map();
const UNOFFERED_USES = {
  what: 'names taken from another file of the page that it does not offer',
  find: (code, file) => (crossUses.get(file) ?? []).filter((u) => !offers.get(u.from)?.names.includes(u.name)),
  name: 'UNOFFERED_USE_CEILING',
  instead: 'Name it in the offers of the file that declares it (a comment at its top, `/* offers: a, b, c */`), so what each file gives the others is written down and checked; or, when no other file uses it, move it into the file that does.',
  ceiling: {},
};
const BUSY_PAIRS = {
  what: "buttons kept busy by hand (`.disabled = true`, an await, `.disabled = false`)",
  find: busyPairs,
  name: 'BUSY_PAIR_CEILING',
  instead: "Keep it busy with `await withBusy(button, async () => { … })` (web/app/core.js): off while fn runs, on again however it ends. Its options: `busy` and `done`, its words while it runs and after; `on: 'failed'`, on again only after a failure (a success moves on); `current`, on again only while the view pressed in is still shown; a list of buttons for a row. A sign-in is `pageSigningIn(() => withBusy(…))`.",
  // Left: the join page's three (web/app/join.js, join and joinWebAccount): join.html loads theme.js and join.js alone,
  // no core.js, so withBusy is not there; and appRead's Install (web/app/sheet.js), not given back but turned on by what
  // the read found: a read that fails leaves it off.
  ceiling: { 'join.js': 3, 'sheet.js': 1 },
};
/**
 * Every check, over web/ as `read` and `list` give it (the disk by default), saying each ✓ through `log` and each ✗
 * through `error` (the console by default). True when nothing failed. One run at a time: what it gathers is kept in
 * this module while it runs, and each run starts afresh.
 */
export function checkWeb({ read, list, log, error } = {}) {
  failed = false;
  pageOf.clear(); crossUses.clear(); offers.clear();
  files = { read: read ?? ((path) => readFileSync(path, 'utf8')), list: list ?? ((dir) => readdirSync(dir)) };
  say = { log: log ?? ((line) => console.log(line)), error: error ?? ((line) => console.error(line)) };
  // External console enhancements ship as classic scripts alongside the app, and so does the
  // stand-in for a script of a release before an upgrade (web/upgraded.js, HB-0894).
  for (const file of files.list('web').filter(f => (f.startsWith('control-ui-') || f === 'upgraded.js') && f.endsWith('.js'))) syntaxOk(`web/${file}`, files.read(join('web', file)));
  const used = new Set(), checked = new Map();
  const readSrc = (name) => files.read(join('web', 'app', name));
  for (const file of files.list('web').filter((f) => f.endsWith('.html'))) {
    const html = files.read(join('web', file));
    // Every script is a bare <script> or <script src="app/NAME.js"></script> (inline-scripts.mjs
    // refuses anything else, so a module, another src or a tag it can't read fails here rather
    // than going unchecked).
    let scripts;
    try {
      scripts = pageScripts(html, readSrc);
    } catch (e) {
      failed = true;
      say.error(`✗ web/${file}: ${e instanceof Error ? e.message : e}`);
      continue;
    }
    let parsed = true;
    for (const [i, sc] of scripts.entries()) {
      if (sc.src === null) {
        // The page's code lives in web/app/: an inline script would need 'unsafe-inline' in the
        // page's script policy (HB-0812), and puts code back where a test reading web/app/ misses it.
        failed = true;
        say.error(`✗ web/${file}: line ${sc.line}: an inline <script>; put its code in a file in web/app/ and name it with <script src="app/NAME.js"></script> (HB-0811)`);
        parsed = syntaxOk(`web/${file} script #${i}`, sc.code) && parsed;
        continue;
      }
      used.add(sc.src);
      if (!checked.has(sc.src)) checked.set(sc.src, syntaxOk(`web/app/${sc.src}`, sc.code));
      parsed = checked.get(sc.src) && parsed;
    }
    if (parsed) for (const p of loadOrderProblems(scripts.map((sc, i) => ({ name: sc.src ? `web/app/${sc.src}` : `web/${file} script #${i}`, code: sc.code })))) {
      failed = true;
      say.error(`✗ web/${file}: ${p}`);
    }
    checkHandlers(file, pageWithScripts(html, readSrc), scripts.map((sc) => sc.code).join('\n'));
    if (parsed) {
      const own = scripts.filter((sc) => sc.src !== null);
      const ids = elementIds(html, ...own.map((sc) => sc.code));
      const declared = new Set(own.flatMap((sc) => topNames(sc.code).map((t) => t.name)));
      // Each of the page's top-level names and the file that declares it: what one file can take from another.
      const owner = new Map(own.flatMap((sc) => topNames(sc.code).map((t) => [t.name, sc.src])));
      for (const sc of own) {
        const had = pageOf.get(sc.src);
        pageOf.set(sc.src, had ? { ids: new Set([...had.ids, ...ids]), declared: new Set([...had.declared, ...declared]), owners: [...had.owners, owner] } : { ids, declared, owners: [owner] });
      }
    }
  }
  for (const name of files.list(join('web', 'app'))) {
    if (!used.has(name)) { failed = true; say.error(`✗ web/app/${name}: no page loads it; name it in a page, or remove it`); }
  }
  // Every script that parsed, once: a save or a read in the agent sheet's forms reads its agent at the press, and
  // an answer goes in only through its handle (HB-0644). The forms are the edit dialog's elements (web/index.html).
  const parsed = [...checked].filter(([, ok]) => ok).map(([name]) => ({ name: `web/app/${name}`, code: readSrc(name) }));
  const sheet = sheetStateProblems(parsed, { formIds: sheetFormIds(files.read(join('web', 'index.html'))) });
  for (const p of sheet) { failed = true; say.error(`✗ ${p}`); }
  if (!sheet.length) say.log('✓ the agent sheet\'s forms take answers through their handles (sheet-state.mjs)');
  for (const { name, code } of parsed) {
    const short = name.replace(/^web\/app\//, ''), seen = new Set();
    crossUses.set(short, pageFor(short).owners.flatMap((owner) => crossFileUses(code, short, owner)).filter((u) => !seen.has(u.name) && seen.add(u.name)));
    offers.set(short, offersOf(code));
  }
  checkOffers(parsed);
  for (const c of [HTML_WRITES, RAW_FETCHES, RAW_MARKUP, BARE_IDS, ID_NAMES, STALE_COUNTERS, NATIVE_ASKS, BUSY_PAIRS, UNOFFERED_USES]) checkCeiling(c, parsed);
  return !failed;
}

/**
 * What each file offers (HB-1625): a name in its `/* offers: … *\/` is declared at its top, and another file of a
 * page that loads it uses it (not through the action table alone), once each: the list says what is shared, no more.
 */
function checkOffers(scripts) {
  const taken = new Set([...crossUses.values()].flat().map((u) => `${u.from}\t${u.name}`));
  let ok = true;
  const fail = (msg) => { ok = false; failed = true; say.error(`✗ ${msg}`); };
  for (const { name: file, code } of scripts) {
    const short = file.replace(/^web\/app\//, ''), o = offers.get(short);
    if (!o) continue;
    const top = new Set(topNames(code).map((t) => t.name)), listed = new Set();
    for (const n of o.names) {
      if (listed.has(n)) fail(`${file}: line ${o.line}: its offers name "${n}" twice`);
      else if (!top.has(n)) fail(`${file}: line ${o.line}: it offers "${n}", which it does not declare at its top: take it out of its offers`);
      else if (!taken.has(`${short}\t${n}`)) fail(`${file}: line ${o.line}: it offers "${n}", which no other file of its page uses: take it out of its offers`);
      listed.add(n);
    }
  }
  if (ok) say.log('✓ each file offers only names it declares at its top and another file of its page uses (/* offers: … */)');
}

/**
 * A count per file of web/app/ that may only fall (HB-1623): above its ceiling fails, and so does
 * below it, so the change that lowers a count records the new ceiling here and nothing creeps back.
 * A file not named has a ceiling of 0.
 */
function checkCeiling({ what, find, ceiling, name, instead }, scripts) {
  let total = 0, ok = true;
  const fail = (msg) => { ok = false; failed = true; say.error(`✗ ${msg}`); };
  for (const { name: file, code } of scripts) {
    const short = file.replace(/^web\/app\//, '');
    const found = find(code, short), max = ceiling[short] ?? 0;
    total += found.length;
    if (found.length > max) fail(`${file}: ${found.length} ${what} (its ceiling, ${name} in scripts/check-web.mjs, is ${max}): line ${found.map((f) => f.line).join(', ')}. ${instead}`);
    else if (found.length < max) fail(`${file}: ${found.length} ${what}, under its ceiling of ${max}: lower ${name}['${short}'] in scripts/check-web.mjs to ${found.length}${found.length ? '' : ' (remove it)'}.`);
  }
  for (const short of Object.keys(ceiling)) if (!scripts.some((s) => s.name === `web/app/${short}`)) fail(`${name} in scripts/check-web.mjs names web/app/${short}, which is not a page script: remove it.`);
  if (ok) say.log(`✓ ${total} ${what}, each file at its ceiling (${name})`);
}

// Run as a script (npm run check:web, npm test's gate): the checks over web/ on disk, its exit code whether any failed.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(checkWeb() ? 0 : 1);

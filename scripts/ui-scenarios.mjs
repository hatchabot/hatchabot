/**
 * The click-through's scenarios (scripts/ui-clickthrough.mjs) are page code in scripts/ui/ (HB-1627):
 * each file a plain script of statements, with no imports, which the harness joins in the order it
 * lists them into the one function the page runs. Here they are only read, checked and joined;
 * nothing runs.
 */
import { createHash, randomInt } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Script } from 'node:vm';

/** A scenario's line: four spaces in, its name, `: async` (a member of the suites' object literals). */
const SCENARIO_LINE = /^    ([A-Za-z0-9_]+): async/;
/** The line that starts a suite or adds to one: `const T = {`, `Object.assign(P, {`. */
const SUITE_LINE = /^  (?:const ([TPL]) = \{|Object\.assign\(([TPL]), \{)$/;
/** The line that ends one: `};` or `});`, two spaces in. */
const SUITE_END = /^  \}\)?;$/;
/** A suite's start in any other shape or indent (a file re-indented by a formatter, or written at the top level). */
const SUITE_LIKE = /^\s*(?:const\s+[TPL]\s*=\s*\{|Object\.assign\(\s*[TPL]\s*,\s*\{)\s*$/;
/** A suite's member four spaces in that is not a scenario's line, a comment or a closing brace. */
const MEMBER_LIKE = /^    (?!\/\/|\}|\s)\S/;

/** The files of `dir` in the order `list` gives them: [{ name, text }]. */
export function readUiFiles(dir, list) {
  return list.map((name) => ({ name, text: readFileSync(join(dir, name), 'utf8') }));
}

/** The scenario files there are in `dir`: its .js files, sorted. */
export function uiFilesIn(dir) {
  return readdirSync(dir).filter((f) => f.endsWith('.js')).sort();
}

/**
 * What else is in `dir` that looks meant to run and would not: a folder, or a script by another
 * extension (`.mjs`, `.ts`, …). Dotfiles and editor backups (`x.js~`) are left alone.
 */
export function strayUiFiles(dir) {
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => !e.name.startsWith('.') && !e.name.endsWith('~') && (e.isDirectory() || /\.(?:mjs|cjs|jsx?|tsx?)$/.test(e.name) && !e.name.endsWith('.js')))
    .map((e) => e.name + (e.isDirectory() ? '/' : '')).sort();
}

/** Without a value pick a seed once. The printed option is also valid input. */
export function shuffleSeed(argv) {
  const options = argv.filter(arg => arg === '--shuffle' || arg.startsWith('--shuffle='));
  if (!options.length) return undefined;
  if (options.length === 1) {
    if (options[0] === '--shuffle') return randomInt(2 ** 32);
    const value = options[0].slice('--shuffle='.length);
    if (/^\d+$/.test(value) && Number(value) < 2 ** 32) return Number(value);
  }
  throw new Error('Give --shuffle once, optionally with an integer seed from 0 to 4294967295.');
}

/**
 * The code the page runs: the files' statements, in their order, in one function called at once.
 * With `only` (--only's names), a statement before the last file (run.js) leaves the others out of
 * the run: each stays in its suite, not enumerable, for a scenario that calls another (T.x()).
 */
export function joinScenarios(files, only, seed) {
  const parts = files.map((f) => f.text);
  if (only) parts.splice(Math.max(0, parts.length - 1), 0, onlyStatement(only));
  if (seed !== undefined) {
    // Order by a seeded key per name. A --only subset keeps its order from the full replay.
    const ranked = scenarioIndex(files).filter(s => s.suite && (!only || only.includes(s.name)))
      .map(s => ({ ...s, rank: createHash('sha256').update(seed + ' ' + s.name).digest('hex') }))
      .sort((a, b) => a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : 0);
    const orders = ['T', 'P', 'L'].map(key => ranked.filter(s => s.suite === key).map(s => s.name));
    parts.splice(parts.length - 1, 0, `  for (const [i, suite] of [T, P, L].entries()) {
    for (const name of ${JSON.stringify(orders)}[i]) {
      const run = suite[name]; delete suite[name]; suite[name] = run;
    }
  }\n`);
  }
  return `(() => {\n${parts.join('')}})();`;
}

/** The statement --only puts before run.js: run.js runs what Object.entries lists of the window's suite. */
function onlyStatement(names) {
  return '  // --only (scripts/ui-clickthrough.mjs): the scenarios not named are left out of the run.\n'
    + `  { const only = new Set(${JSON.stringify(names)}); for (const suite of [T, P, L]) for (const name of Object.keys(suite)) if (!only.has(name)) Object.defineProperty(suite, name, { enumerable: false }); }\n`;
}

/**
 * What --only was given: each `--only <names>` or `--only=<names>`, the names split at commas.
 * `missing`: one with nothing after it. `stray`: words that are no option's value (`--only a b`: b),
 * which the harness refuses rather than leave out.
 */
export function onlyPatterns(argv) {
  const patterns = [];
  const stray = [];
  let missing = false;
  argv.forEach((a, i) => {
    const given = a === '--only' ? argv[i + 1] : a.startsWith('--only=') ? a.slice('--only='.length) : undefined;
    if (a !== '--only' && given === undefined) { if (!a.startsWith('--') && argv[i - 1] !== '--only') stray.push(a); return; }
    if (!given || given.startsWith('--')) { missing = true; return; }
    patterns.push(...given.split(',').map((p) => p.trim()).filter(Boolean));
  });
  return { patterns, missing, stray };
}

/**
 * The scenarios --only picks, in the order they run: a pattern is a scenario's name, or the start of
 * names when it ends in `*` (`consoleMath*`). `unmatched`: the patterns that pick none.
 */
export function pickScenarios(index, patterns) {
  const runs = index.filter((s) => s.suite);
  const picks = (p) => (s) => (p.endsWith('*') ? s.name.startsWith(p.slice(0, -1)) : s.name === p);
  return { picked: runs.filter((s) => patterns.some((p) => picks(p)(s))), unmatched: patterns.filter((p) => !runs.some(picks(p))) };
}

/**
 * Every scenario of the files, in the order they run: { name, file, line, suite }, the suite being
 * the object it is a member of (T: the desktop window's, P: the phone widths', L: a rotated phone's),
 * or null for a line shaped like one outside them.
 */
export function scenarioIndex(files) {
  const out = [];
  for (const { name: file, text } of files) {
    let suite = null;
    text.split('\n').forEach((line, i) => {
      const opens = SUITE_LINE.exec(line);
      if (opens) suite = opens[1] || opens[2];
      else if (SUITE_END.test(line)) suite = null;
      else {
        const m = SCENARIO_LINE.exec(line);
        if (m) out.push({ name: m[1], file, line: i + 1, suite });
      }
    });
  }
  return out;
}

/** A syntax error of a parse, as `file:line: message` (V8 puts the file and line first in its stack). */
function syntaxError(err, where = (f, line) => `${f}:${line}`) {
  const at = /^(.*):(\d+)$/m.exec(String(err?.stack ?? ''));
  return `${at ? where(at[1], Number(at[2])) : '?'}: ${err?.message ?? err}`;
}

/**
 * What is wrong with the scenario files, each said with its file: one that does not parse on its own
 * as statements of the page's function (with the line), one that does not end its last line, the
 * files joined that do not parse (two files declaring one name), a scenario name twice, a file of the
 * folder (`present`) the list leaves out, a listed one that is not there or is listed twice, and a
 * list that does not start with shared.js (the toolkit) and end with run.js (the loop that runs them).
 * `files` are the listed files that could be read, in the listed order.
 */
export function uiFileProblems(listed, files, present, stray = []) {
  const bad = [];
  for (const f of stray) bad.push(`scripts/ui/${f} would never run: the scenarios are .js files directly in scripts/ui/, listed in UI_FILES`);
  for (const f of present) if (!listed.includes(f)) bad.push(`scripts/ui/${f} is not in UI_FILES (scripts/ui-clickthrough.mjs): list it where it runs`);
  for (const f of listed) if (!present.includes(f)) bad.push(`scripts/ui/${f} is in UI_FILES but not in scripts/ui/`);
  for (const f of new Set(listed.filter((f, i) => listed.indexOf(f) !== i))) bad.push(`scripts/ui/${f} is in UI_FILES twice`);
  if (listed[0] !== 'shared.js') bad.push('UI_FILES starts with shared.js: the toolkit every scenario uses');
  if (listed.at(-1) !== 'run.js') bad.push('UI_FILES ends with run.js: it runs the suites, so they are all there before it');
  let parsed = true;
  for (const { name, text } of files) {
    if (!text.endsWith('\n')) bad.push(`scripts/ui/${name} does not end with a newline: its last line would run into the next file's first`);
    if (text.includes('\r')) bad.push(`scripts/ui/${name} has Windows line endings (CR): the page would no longer run the code it ran, and its suites would not be found`);
    let suite = false;
    text.split('\n').forEach((line, i) => {
      // The page reads the code inside a <script> element: a closing tag in it ends the script there.
      if (/<\/script/i.test(line)) bad.push(`scripts/ui/${name}:${i + 1} has </script, which ends the page's script there: write <\\/script`);
      if (SUITE_LINE.test(line)) { suite = true; return; }
      if (SUITE_END.test(line)) { suite = false; return; }
      // The index (and so --only and the duplicate check) reads scenarios by their indent: a line
      // shaped otherwise would leave them out without a word.
      if (SUITE_LIKE.test(line)) bad.push(`scripts/ui/${name}:${i + 1} starts a suite but not as \`  const T = {\` or \`  Object.assign(T, {\` two spaces in: its scenarios would not be indexed`);
      else if (suite && MEMBER_LIKE.test(line) && !SCENARIO_LINE.test(line)) bad.push(`scripts/ui/${name}:${i + 1} is a member of a suite but not \`    name: async\` four spaces in: it would not be indexed`);
    });
    // On the function's first line, so a line of the error is a line of the file.
    try { new Script(`(() => {${text}\n})`, { filename: `scripts/ui/${name}` }); } catch (err) { parsed = false; bad.push(`does not parse: ${syntaxError(err)}`); }
  }
  if (parsed && files.length) {
    // A line of the joined code back to its file: the function's opening line, then each file's lines.
    const starts = [];
    let at = 2;
    for (const { name, text } of files) { starts.push([name, at]); at += text.split('\n').length - 1; }
    const fileLine = (_, line) => { const s = starts.findLast(([, from]) => from <= line); return s ? `scripts/ui/${s[0]}:${line - s[1] + 1}` : `the joined code:${line}`; };
    try { new Script(joinScenarios(files), { filename: 'joined' }); } catch (err) { bad.push(`the files joined do not parse: ${syntaxError(err, fileLine)}`); }
  }
  const seen = new Map();
  for (const s of scenarioIndex(files)) seen.set(s.name, [...(seen.get(s.name) ?? []), `${s.file}:${s.line}`]);
  for (const [name, at] of seen) if (at.length > 1) bad.push(`two scenarios are called ${name} (${at.join(', ')}): rename one (an object keeps only the last)`);
  return bad;
}

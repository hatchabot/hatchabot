#!/usr/bin/env node
/**
 * Nightly mutation check: do the tests notice when a rule is wrong?
 *
 * It changes one operator at a time (`<` to `<=`, `&&` to `||`, `+` to `-`, `true`
 * to `false`) in the code that decides things, and runs the tests in two stages:
 * those that import the file, for the first part of the time; then, for a change they
 * all pass on, every test that reaches the file through any import. Only one that
 * passes those too "survived": nothing checks that rule. One the time ran out on is
 * counted as unconfirmed and never reported as a finding.
 * scripts/public-access-mutants.mjs is the hand-written set for the public-access
 * guards; this one samples the rest, a different part each night.
 *
 *   node scripts/nightly-mutants.mjs                    # tonight's sample, up to 150 minutes
 *   node scripts/nightly-mutants.mjs --minutes 20 --jobs 2 --seed 2026-12-24
 *   node scripts/nightly-mutants.mjs --file src/domain/slug.ts   # one file (again: more)
 *   node scripts/nightly-mutants.mjs --list             # the files it may change, and stop
 *   --state FILE     the survivors seen before: one in it is not listed again. No such file: exit 2
 *   --first          this is the first run, so there is no such file yet: it is made
 *   --report FILE    write the report (Markdown) there too
 *
 * Each night draws other changes, so a survivor not seen before is usually old code
 * looked at for the first time: it is listed. One on a line committed in the last
 * RECENT_DAYS days is a rule just written that no test checks: that is exit 1.
 * Exit 0: none of those. Exit 2: it could not check.
 *
 * What it may change is a short list on purpose. A mutant can switch off the rule
 * that keeps a test away from the real machine, so a file that starts programs,
 * writes files or opens connections is never changed (UNSAFE), whatever folder it is in.
 * It works on copies in a temp folder: the checkout is never touched. In
 * .github/workflows/nightly-mutation.yml it runs on the dev repo's own runner, a
 * user with no docker and no access to the live install.
 */
import { execFile, execFileSync } from 'node:child_process';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseAst } from 'rolldown/parseAst';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FOLDERS = ['src/domain', 'src/util', 'src/orchestrator/usage', 'src/orchestrator/schedules', 'src/orchestrator/memory', 'src/openclaw', 'src/config'];
/** An import that reaches the machine or the network. */
const UNSAFE = /from ['"](?:node:)?(?:child_process|fs|fs\/promises|net|http|https|http2|tls|dgram|dns|cluster|worker_threads|vm)['"]|\brequire\(|\bimport\(|\bfetch\(|\bprocess\.kill\b/;
const PER_FILE = 6;
const RECENT_DAYS = 14;
const TEST_LIMIT = 300_000;
/** Every test that reaches a file: up to the whole suite, 5 to 10 minutes on the runner (vitest.config.ts). */
const WIDE_LIMIT = 1_200_000;
/** The share of the time the first stage gets. */
const FIRST_STAGE = 0.35;

const SWAPS = {
  '<': '<=', '<=': '<', '>': '>=', '>=': '>', '===': '!==', '!==': '===', '==': '!=', '!=': '==',
  '+': '-', '-': '+', '*': '/', '/': '*', '&&': '||', '||': '&&', '??': '&&',
};

const isText = (n) => (n.type === 'Literal' && typeof n.value === 'string') || n.type === 'TemplateLiteral'
  || (n.type === 'BinaryExpression' && n.operator === '+' && (isText(n.left) || isText(n.right)));

/** Every change this can make to `source`: { start, end, put, line, was }. */
export function sites(source) {
  const out = [];
  const add = (start, end, put) => {
    const from = source.lastIndexOf('\n', start - 1) + 1;
    const to = source.indexOf('\n', start);
    out.push({ start, end, put, was: source.slice(start, end), line: source.slice(0, start).split('\n').length, text: source.slice(from, to < 0 ? undefined : to).trim() });
  };
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(visit); return; }
    // Types are gone when it runs: a change there changes nothing.
    if (typeof node.type === 'string' && /^TS(?!AsExpression|NonNull|Satisfies)/.test(node.type)) return;
    if ((node.type === 'BinaryExpression' || node.type === 'LogicalExpression') && SWAPS[node.operator]
      && !(node.operator === '+' && isText(node))) {
      // The operator is the only thing between the operands but spaces, brackets and comments.
      const between = source.slice(node.left.end, node.right.start);
      const at = between.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (c) => ' '.repeat(c.length)).indexOf(node.operator);
      if (at >= 0) add(node.left.end + at, node.left.end + at + node.operator.length, SWAPS[node.operator]);
    }
    if (node.type === 'Literal' && typeof node.value === 'boolean') add(node.start, node.end, String(!node.value));
    for (const [key, value] of Object.entries(node)) if (key !== 'parent' && value && typeof value === 'object') visit(value);
  };
  visit(parseAst(source, { lang: 'ts' }).body);
  return out;
}

/** The same order for the same seed, on any machine. */
export function shuffled(list, seed) {
  let h = 2166136261;
  for (const c of String(seed)) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  const next = () => {
    h = (h + 0x6d2b79f5) | 0;
    let t = Math.imul(h ^ (h >>> 15), 1 | h);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const out = [...list];
  for (let i = out.length - 1; i > 0; i--) { const j = Math.floor(next() * (i + 1)); [out[i], out[j]] = [out[j], out[i]]; }
  return out;
}

/** A survivor's name from night to night: no line number, which moves with every edit above it. */
export const keyOf = (file, s) => `${file} | ${s.text} | ${s.was} -> ${s.put}`;

const walk = (dir) => readdirSync(join(root, dir), { withFileTypes: true })
  .flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]));

/** Null when `file` may be changed, or why not. */
export function refused(file) {
  if (!/^src\/.*\.ts$/.test(file) || file.endsWith('.d.ts')) return 'not a source file';
  if (UNSAFE.test(readFileSync(join(root, file), 'utf8'))) return 'it reaches the machine or the network';
  return null;
}
const candidates = () => FOLDERS.filter((d) => existsSync(join(root, d))).flatMap(walk).filter((f) => !refused(f)).sort();

/** The test files that import `file` themselves. */
function directTests(file) {
  return walk('test').filter((t) => /\.test\.(ts|mjs)$/.test(t)).filter((t) =>
    [...readFileSync(join(root, t), 'utf8').matchAll(/(?:from|import\()\s*['"](\.[^'"]+)['"]/g)]
      .some((m) => relative(root, resolve(root, dirname(t), m[1])).replace(/\.js$/, '.ts') === file));
}

/**
 * A copy of the checkout in `dir` to change and test: every file git knows of or
 * would add, as a git checkout of its own. The whole of it, not the folders the
 * code is in: tests read docker/, install.sh, README.md and .gitignore too, and one
 * that fails for a missing file is a test the check goes without.
 */
export function copyCheckout(dir) {
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  const files = git(root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard').split('\0').filter((f) => f && f !== 'node_modules' && existsSync(join(root, f)));
  for (const f of files) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    copyFileSync(join(root, f), join(dir, f));
  }
  git(dir, 'init', '-q');
  git(dir, 'add', '-A', '--force'); // also a tracked file that .gitignore names (.env.example)
  symlinkSync(join(root, 'node_modules'), join(dir, 'node_modules'));
}

function parseArgs(argv) {
  const o = { minutes: 150, jobs: 4, seed: new Date().toISOString().slice(0, 10), files: [], list: false, first: false };
  const bad = (why) => { console.error(`nightly-mutants: ${why}`); process.exit(2); };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--list' || a === '--first') { o[a.slice(2)] = true; continue; }
    if (!['--minutes', '--jobs', '--seed', '--file', '--state', '--report'].includes(a)) bad(`unknown option ${a}`);
    const v = argv[++i];
    if (!v || v.startsWith('--')) bad(`${a} needs a value`);
    if (a === '--file') { const why = existsSync(join(root, v)) ? refused(v) : 'no such file'; if (why) bad(`${v}: ${why}`); o.files.push(v); }
    else if (a === '--minutes' || a === '--jobs') { if (!/^[1-9]\d{0,2}$/.test(v)) bad(`${a} takes a whole number`); o[a.slice(2)] = Number(v); }
    else o[a.slice(2)] = v;
  }
  return o;
}

/** Was this line last committed in the last RECENT_DAYS days? No, where git cannot tell (a shallow clone dates every line as its one commit). */
function justWritten(file, line) {
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    if (git('rev-parse', '--is-shallow-repository').trim() !== 'false') return false;
    const at = /^author-time (\d+)$/m.exec(git('blame', '--porcelain', '-L', `${line},${line}`, '--', file));
    return Boolean(at) && Number(at[1]) * 1000 > Date.now() - RECENT_DAYS * 86_400_000;
  } catch { return false; }
}

/** The survivors of earlier runs in `file`, and says whether there was a list. Null when there is none and this is not the first run (HB-2255). */
export function knownFrom(file, isFirst = false) {
  if (!file) return new Set();
  if (existsSync(file)) {
    const known = new Set(JSON.parse(readFileSync(file, 'utf8')));
    console.log(`Loaded the list from earlier runs: ${known.size} survivor${known.size === 1 ? '' : 's'} already reported.`);
    return known;
  }
  if (!isFirst) return null;
  console.log('The first run: there is no list from earlier runs, so every survivor counts as new.');
  return new Set();
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  const all = o.files.length ? o.files : candidates();
  if (o.list) { console.log(all.join('\n')); return 0; }
  const started = Date.now();
  const until = started + o.minutes * 60_000;
  const firstUntil = started + o.minutes * 60_000 * FIRST_STAGE;
  const known = knownFrom(o.state, o.first);
  if (!known) {
    const why = `no list from earlier runs at ${o.state}, so an old find cannot be told from a new one. Nothing was checked. If this is the first run, say so with --first (the workflow's "first").`;
    console.error(`nightly-mutants: ${why}`);
    if (o.report) appendFileSync(o.report, `# Nightly mutation check\n\nFailed: ${why}\n`);
    return 2;
  }

  // This week's changes first: a new rule is the one most likely to have no test.
  let recent = new Set();
  try { recent = new Set(execFileSync('git', ['log', '--since=7.days', '--name-only', '--format=', '--', 'src'], { cwd: root, encoding: 'utf8' }).split('\n')); } catch { /* no history: every file is equal */ }
  const order = shuffled(all, o.seed);
  const files = [...order.filter((f) => recent.has(f)), ...order.filter((f) => !recent.has(f))];

  const work = mkdtempSync(join(tmpdir(), 'hb-nightly-mutants-'));
  const env = { ...process.env };
  delete env.HATCHABOT_TAILSCALE_BIN;
  const stop = () => { rmSync(work, { recursive: true, force: true }); process.exit(2); };
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  const copy = (name) => {
    const dir = join(work, name);
    mkdirSync(dir);
    try { copyCheckout(dir); } catch (error) {
      console.error(`nightly-mutants: could not copy the checkout: ${String(error?.stderr || error?.message || error).trim()}`);
      rmSync(work, { recursive: true, force: true });
      process.exit(2);
    }
    return dir;
  };
  const vitest = (cwd, args, limit = TEST_LIMIT) => new Promise((done) => {
    execFile('npx', ['vitest', ...args], { cwd, env, encoding: 'utf8', timeout: limit, killSignal: 'SIGKILL', maxBuffer: 32 * 1024 * 1024 },
      (error, stdout, stderr) => done({ passed: !error, timedOut: Boolean(error?.killed), out: `${stdout}${stderr}` }));
  });

  const tally = { killed: 0, passedFirst: [], survived: [], unconfirmed: 0, unwatched: [], skipped: [], files: 0 };
  const next = files[Symbol.iterator]();
  const lane = async (n) => {
    const dir = copy(String(n));
    for (const file of next) {
      if (Date.now() >= firstUntil) return;
      const source = readFileSync(join(root, file), 'utf8');
      const picked = shuffled(sites(source), `${o.seed} ${file}`).slice(0, PER_FILE);
      if (!picked.length) continue;
      const tests = directTests(file);
      // No test names it: said once, not as a survivor for each of its operators.
      if (!tests.length) { tally.unwatched.push(file); continue; }
      const run = ['run', '--bail=1', ...tests];
      const base = await vitest(dir, run);
      if (!base.passed) { tally.skipped.push(`${file}: its tests ${base.timedOut ? 'ran out of time' : 'fail'} unchanged`); continue; }
      tally.files++;
      for (const s of picked) {
        if (Date.now() >= firstUntil) return;
        try {
          writeFileSync(join(dir, file), source.slice(0, s.start) + s.put + source.slice(s.end));
          const r = await vitest(dir, run);
          if (!r.passed) { tally.killed++; console.log(`✓ ${file}:${s.line} ${s.was} -> ${s.put}`); }
          else { tally.passedFirst.push({ file, ...s }); console.log(`? ${file}:${s.line} ${s.was} -> ${s.put} passes the tests that import it`); }
        } finally { writeFileSync(join(dir, file), source); }
      }
    }
  };
  /** Every test that reaches the file, one change at a time (the run uses every core): 'survived', 'killed' or 'unclear'. */
  const broken = new Set();   // test files that fail with nothing changed: left out from then on, and named
  const confirm = async (dir, s) => {
    const source = readFileSync(join(root, s.file), 'utf8');
    const json = join(work, 'wide.json');
    rmSync(json, { force: true });
    writeFileSync(join(dir, s.file), source.slice(0, s.start) + s.put + source.slice(s.end));
    try {
      const wide = await vitest(dir, ['related', s.file, '--run', '--bail=1', ...[...broken].map((t) => `--exclude=${t}`), '--reporter=json', `--outputFile=${json}`], Math.min(WIDE_LIMIT, Math.max(1, until - Date.now())));
      if (wide.passed) return 'survived';
      if (wide.timedOut || !existsSync(json)) return 'unclear';
      const failed = JSON.parse(readFileSync(json, 'utf8')).testResults.filter((t) => t.status === 'failed').map((t) => relative(dir, t.name));
      if (!failed.length) return 'unclear';
      // The change's doing, not a flaky test's: the same file fails again with it and passes without it.
      const again = await vitest(dir, ['run', '--bail=1', ...failed]);
      writeFileSync(join(dir, s.file), source);
      const clean = await vitest(dir, ['run', '--bail=1', ...failed]);
      if (!clean.passed && broken.size < 20) {
        for (const t of failed) { if (!broken.has(t)) tally.skipped.push(`${t}: fails with nothing changed, left out of the second stage`); broken.add(t); }
        return confirm(dir, s);
      }
      return !again.passed && !again.timedOut && clean.passed ? 'killed' : 'unclear';
    } finally { writeFileSync(join(dir, s.file), source); }
  };
  try {
    await Promise.all(Array.from({ length: o.jobs }, (_, n) => lane(n)));
    // One from each file in turn, so that one file does not take the night.
    const byFile = Map.groupBy(tally.passedFirst, (s) => s.file);
    const turns = [];
    for (let i = 0; i < PER_FILE; i++) for (const list of byFile.values()) if (list[i]) turns.push(list[i]);
    for (const s of turns) {
      if (known.has(keyOf(s.file, s))) { tally.survived.push(s); continue; }
      if (Date.now() >= until) { tally.unconfirmed++; continue; }
      const verdict = await confirm(join(work, '0'), s);
      console.log(`${{ killed: '✓', survived: '✗', unclear: '~' }[verdict]} ${s.file}:${s.line} ${s.was} -> ${s.put} ${verdict} by every test that reaches it`);
      if (verdict === 'survived') tally.survived.push(s);
      else if (verdict === 'killed') tally.killed++;
      else tally.unconfirmed++;
    }
  } finally { rmSync(work, { recursive: true, force: true }); }

  const fresh = tally.survived.filter((s) => !known.has(keyOf(s.file, s)));
  const written = fresh.filter((s) => justWritten(s.file, s.line));
  const older = fresh.filter((s) => !written.includes(s));
  if (o.state) {
    for (const s of tally.survived) known.add(keyOf(s.file, s));
    mkdirSync(dirname(resolve(o.state)), { recursive: true });
    writeFileSync(`${o.state}.new`, JSON.stringify([...known].sort(), null, 1));
    renameSync(`${o.state}.new`, o.state);
  }
  const ran = tally.killed + tally.survived.length + tally.unconfirmed;
  const show = (s) => `- \`${s.file}:${s.line}\` \`${s.was}\` to \`${s.put}\`: \`${s.text.replaceAll('`', "'").slice(0, 140)}\``;
  const report = [
    '# Nightly mutation check', '',
    `Seed ${o.seed}: ${ran} changes in ${tally.files} files, ${tally.killed} caught, ${tally.survived.length} not caught, ${tally.unconfirmed} not settled in the time.`, '',
    ...(written.length ? [`## Written in the last ${RECENT_DAYS} days, and no test checks it`, '', ...written.map(show), ''] : []),
    ...(older.length ? ['## Older code no test checks, looked at for the first time', '',
      'Each is a question, not yet a bug: write the test if the rule matters, or leave it if the change makes no difference.', '', ...older.map(show), ''] : []),
    ...(tally.unwatched.length ? ['## No test imports these', '', ...tally.unwatched.sort().map((f) => `- \`${f}\``), ''] : []),
    ...(tally.skipped.length ? ['## Could not check', '', ...tally.skipped.map((f) => `- ${f}`), ''] : []),
  ].join('\n');
  console.log(`\n${report}`);
  if (o.report) appendFileSync(o.report, `${report}\n`);
  if (!ran) { console.error('nightly-mutants: nothing was checked'); return 2; }
  return written.length ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main();

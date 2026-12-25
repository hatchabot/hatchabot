#!/usr/bin/env node
/**
 * The playbook's "Fixed in" for a release (HB-1925). An entry written with
 * its fix cannot name the release that will ship it, so it says
 * `- **Fixed in:** — (unreleased, HB-NNNN)`; the release that ships the fix
 * puts its version there, or the playbook tells readers the fix is not out.
 *
 *   node scripts/fixed-in.mjs X.Y.Z [--dry-run] [--root <dir>]
 *       Fill: run while making the version commit of X.Y.Z
 *       (docs/releasing.md, "Cutting a release"). Each marker added or
 *       changed since the previous release tag (the newest vA.B.C reachable
 *       from HEAD, older than X.Y.Z) becomes `vX.Y.Z`: this release ships
 *       it. A marker the previous tag already had is older than this rule
 *       and is left as it is: which release shipped it is not read from
 *       history here (a title and a line do not prove when a fix shipped).
 *   node scripts/fixed-in.mjs --check [--rev <commit>] [--version X.Y.Z] [--new-only] [--root <dir>]
 *       The markers the playbook at that commit (HEAD by default) still has,
 *       those added since the previous tag first (--new-only: the older ones
 *       only counted). Exit 1 when one of those is left:
 *       scripts/release-check.sh refuses to tag such a commit.
 *
 * What a marker is compared by: its entry (the `### ` title, or the entry's
 * other lines when it was retitled), in any file of the playbook, so an entry
 * moved to another area is the same entry; and its pending clauses ("HB-1720,
 * pending release"), so a field that kept an older clause and gained a new one
 * is said, not filled whole. Markdown is read by entry and field: a fenced
 * example is never a marker, and a field wrapped onto a second line is one
 * field.
 *
 * The previous tag must be the newest: when `origin` has a release tag newer
 * than it (and older than X.Y.Z) that this clone lacks, the run stops before
 * writing, as the markers since that tag would be taken for this release's.
 *
 * Exit: 0 done (or, with --check, none added since the previous tag left);
 * 1 something left, said why; 2 usage, or git could not answer.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PLAYBOOK = 'docs/troubleshooting.md';
export const PLAYBOOK_DIR = 'docs/troubleshooting';
const FIELD = /^- \*\*Fixed in:\*\*/;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;
/** What says a fix is not in a release yet, in a Fixed in field, in the words the playbook has used. */
export const MARKER = /\bunreleased\b|\b(?:pending|awaiting) (?:release|integration)\b|\bnext release\b|\b(?:on|in) the [\w-]+ branch\b/i;
const WORD = String.raw`(?:unreleased|(?:pending|awaiting) (?:release|integration))`;

/** A parenthesis' text without its marker words: "unreleased, HB-1" and "HB-1, pending release; …" keep the rest. */
function withoutWords(group) {
  return group
    .replace(new RegExp(String.raw`,\s*${WORD}(?=\s*(?:[;:,]|$))`, 'gi'), '')
    .replace(new RegExp(String.raw`^\s*${WORD}\s*(?:[,;]\s*|$)`, 'i'), '')
    .trim();
}

/**
 * A Fixed in field with its markers turned into the release `vX.Y.Z`, or null
 * when it has none, or words this cannot place (then it is written by hand).
 * `— (unreleased, HB-1).` is `` `vX.Y.Z` (HB-1). ``; a later part of a field
 * that names an earlier release ("… is unreleased (HB-2)") says "in `vX.Y.Z`".
 */
export function fillLine(line, version) {
  const m = /^(- \*\*Fixed in:\*\*\s*)(.*)$/.exec(line);
  if (!m || !MARKER.test(m[2])) return null;
  const v = '`v' + version + '`';
  // The dash that holds the release's place: at the start it becomes the release;
  // after a phrase ("the same-moment case — (…)") it stays, the release after it.
  const atDash = (t, offset) => (offset === 0 ? '' : /:\s*$/.test(t.slice(0, offset)) ? '' : '— ');
  let t = m[2];
  // "— (unreleased, HB-1)", "— (HB-1, pending release; more, HB-2, pending release)", "— (unreleased)"
  t = t.replace(/—\s*\(([^()]*)\)/g, (all, group, offset, s) => {
    if (!new RegExp(WORD, 'i').test(group)) return all;
    const rest = withoutWords(group);
    return atDash(s, offset) + v + (rest ? ` (${rest})` : '');
  });
  // "— unreleased (HB-1).", "… receipt reuse — unreleased (HB-1).", "— awaiting release (HB-1)."
  t = t.replace(new RegExp(String.raw`—\s*${WORD}\b`, 'gi'), (_all, offset, s) => atDash(s, offset) + v);
  // A field still opening on the dash, its markers in a parenthesis further on:
  // "— updated live harness (HB-1, pending integration)."
  if (t.startsWith('—')) {
    t = t.replace(/\(([^()]*)\)/g, (all, group) => {
      if (!new RegExp(WORD, 'i').test(group)) return all;
      const rest = withoutWords(group);
      return rest ? `(${rest})` : '';
    });
    t = v + t.slice(1);
  }
  // A later part of a field that names an earlier release.
  t = t
    .replace(new RegExp(String.raw`\b(is|are)\s+(fixed\s+)?${WORD}\b`, 'gi'), (_all, verb, fixed) => `${verb} ${fixed ?? ''}in ${v}`)
    .replace(new RegExp(String.raw`\bfixed\s+${WORD}\b`, 'gi'), `fixed in ${v}`)
    .replace(/\b([Oo])n the [\w-]+ branch\b(?:\s*\(\s*unreleased\s*\))?/g, (_all, o) => `${o === 'O' ? 'In' : 'in'} ${v}`)
    .replace(/\bin the next release\b/gi, `in ${v}`)
    .replace(/\bnext release\b/gi, v)
    .replace(/\bPending release\b/g, v)
    .replace(new RegExp(String.raw`,\s*${WORD}\b`, 'gi'), `, in ${v}`)
    .replace(new RegExp(String.raw`(\w)\s+${WORD}\b`, 'gi'), `$1 in ${v}`)
    // "… after a lost acknowledgement (awaiting release)."
    .replace(new RegExp(String.raw`\(\s*${WORD}\s*\)`, 'gi'), `(in ${v})`)
    .replace(/ {2,}/g, ' ');
  if (MARKER.test(t) || !t.includes(v)) return null;
  return m[1] + t;
}

/**
 * A playbook file's entries, read fence-aware: each `### ` title with its
 * other lines (`body`, trimmed, to know an entry retitled since) and its
 * Fixed in field, lines `from` to `to` (0-based, `to` past its last), `text`
 * its lines joined: a field wrapped onto the next lines is one field. A
 * heading, a field or a marker inside a fenced block (``` or ~~~) is part of
 * the example, never read as one.
 */
export function entriesOf(text) {
  const lines = text.split('\n');
  const out = [];
  let cur = null, fence = null, field = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const f = FENCE.exec(line);
    if (fence) {
      if (f && f[1][0] === fence[0] && f[1].length >= fence.length && !line.slice(f[0].length).trim()) fence = null;
      if (cur) cur.lines.push(line);
      continue;
    }
    if (f) { fence = f[1]; field = null; if (cur) cur.lines.push(line); continue; }
    if (/^#{1,6}\s/.test(line)) {
      field = null;
      cur = line.startsWith('### ') ? { title: line.slice(4).trim(), lines: [], field: undefined } : null;
      if (cur) out.push(cur);
      continue;
    }
    if (!cur) continue;
    // A wrapped field goes on until a blank line or the next item.
    if (field && line.trim() && !/^\s*(?:[-*+]|\d+[.)])\s/.test(line)) { field.to = i + 1; field.parts.push(line.trim()); continue; }
    field = null;
    if (FIELD.test(line) && !cur.field) { field = { from: i, to: i + 1, parts: [line] }; cur.field = field; continue; }
    cur.lines.push(line);
  }
  return out.map((e) => ({
    title: e.title, body: e.lines.map((l) => l.trim()).filter(Boolean).join('\n'),
    ...(e.field ? { field: { from: e.field.from, to: e.field.to, text: e.field.parts.join(' ') } } : {}),
  }));
}

/**
 * The pending clauses of a Fixed in field, what a marker is compared by (one
 * the previous release's entry had is older than this release): a marker in a
 * parenthesis is its part of it between semicolons ("HB-1720, pending
 * release"), or the sentence around the parenthesis when that part is only
 * the marker ("… after a lost acknowledgement (awaiting release)"); one
 * outside is its sentence, up to a semicolon, a dash, or a colon or full stop
 * before a space, parentheses and all ("Pending release (HB-1840) also covers
 * a thrown error"). Spaces made single.
 */
export function pendingClauses(text) {
  const body = text.replace(/^- \*\*Fixed in:\*\*\s*/, '');
  const soft = (i) => (body[i] === '.' || body[i] === ':') && (i + 1 >= body.length || /\s/.test(body[i + 1]));
  const stop = (i) => body[i] === ';' || body[i] === '—' || soft(i);
  // The sentence around [from, to), a parenthesis in it skipped whole; it ends at an unmatched one too.
  const sentence = (from, to) => {
    let s = from, e = to;
    for (let depth = 0; s > 0; s--) {
      const c = body[s - 1];
      if (c === ')') depth++;
      else if (c === '(') { if (!depth) break; depth--; } else if (!depth && stop(s - 1)) break;
    }
    for (let depth = 0; e < body.length; e++) {
      const c = body[e];
      if (c === '(') depth++;
      else if (c === ')') { if (!depth) break; depth--; } else if (!depth && stop(e)) break;
    }
    return body.slice(s, e);
  };
  const out = [];
  for (const m of body.matchAll(new RegExp(MARKER.source, 'gi'))) {
    let open = -1;
    for (let i = m.index - 1, depth = 0; i >= 0; i--) {
      if (body[i] === ')') depth++;
      else if (body[i] === '(') { if (!depth) { open = i; break; } depth--; }
    }
    let clause;
    if (open < 0) clause = sentence(m.index, m.index + m[0].length);
    else {
      let close = body.length;
      for (let i = m.index + m[0].length, depth = 0; i < body.length; i++) {
        if (body[i] === '(') depth++;
        else if (body[i] === ')') { if (!depth) { close = i; break; } depth--; }
      }
      const group = body.slice(open + 1, close);
      const at = m.index - open - 1;
      const from = group.lastIndexOf(';', at) + 1, next = group.indexOf(';', at);
      const part = group.slice(from, next < 0 ? group.length : next);
      clause = withoutWords(part).replace(/[\s,.:]/g, '') ? part : sentence(open, close + 1);
    }
    out.push(clause.replace(/\s+/g, ' ').trim());
  }
  return out;
}

const git = (root, args) => spawnSync('git', ['-c', 'core.quotePath=false', ...args], { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
const isPlaybookFile = (p) => p === PLAYBOOK || (p.startsWith(`${PLAYBOOK_DIR}/`) && p.endsWith('.md') && !p.slice(PLAYBOOK_DIR.length + 1).includes('/'));

/** The playbook files of the working tree: the index (when it still holds entries) and the area files, with their text. */
function workingFiles(root) {
  const dir = join(root, PLAYBOOK_DIR);
  const areas = existsSync(dir) ? readdirSync(dir).filter((n) => n.endsWith('.md')).sort().map((n) => `${PLAYBOOK_DIR}/${n}`) : [];
  return [...(existsSync(join(root, PLAYBOOK)) ? [PLAYBOOK] : []), ...areas].map((file) => ({ file, text: readFileSync(join(root, file), 'utf8') }));
}
/** The playbook files of a commit, with their text; null when git cannot read it. */
function filesAt(root, rev) {
  const r = git(root, ['ls-tree', '-r', '--name-only', rev, '--', PLAYBOOK, PLAYBOOK_DIR]);
  if (r.status !== 0) return null;
  const out = [];
  for (const file of r.stdout.split('\n').filter(isPlaybookFile)) {
    const s = git(root, ['show', `${rev}:${file}`]);
    if (s.status !== 0) return null;
    out.push({ file, text: s.stdout });
  }
  return out;
}

export function compareVersions(a, b) {
  const x = a.split('.').map(Number), y = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}
const RELEASE_TAG = /^v\d+\.\d+\.\d+$/;
const newestFirst = (a, b) => compareVersions(b.slice(1), a.slice(1));

/**
 * The release a commit's markers are judged against: the newest release tag
 * reachable from `rev`, older than `version` when one is given (else not one
 * on `rev` itself). `{ tag }` (undefined when there is none), or `{ error }`:
 * git could not answer, or `origin` has a newer release tag this clone lacks.
 */
export function previousTag(root, rev, version) {
  const merged = git(root, ['tag', '--merged', rev, '--list', 'v*']);
  if (merged.status !== 0) return { error: `git could not list the release tags reachable from ${rev} (is this a clone of the repository?).` };
  const on = version ? [] : git(root, ['tag', '--points-at', rev]).stdout.split('\n');
  const tag = merged.stdout.split('\n').filter((t) => RELEASE_TAG.test(t) && !on.includes(t))
    .filter((t) => !version || compareVersions(t.slice(1), version) < 0).sort(newestFirst)[0];
  if (git(root, ['remote', 'get-url', 'origin']).status === 0) {
    const remote = git(root, ['ls-remote', '--tags', '--refs', 'origin']);
    if (remote.status !== 0) return { error: `git could not list origin's tags (${remote.stderr.trim().split('\n').at(-1) ?? ''}): the previous release must be known before a marker is judged.` };
    const missing = remote.stdout.split('\n').map((l) => l.split('\trefs/tags/')[1]).filter((t) => t && RELEASE_TAG.test(t))
      .filter((t) => (!tag || compareVersions(t.slice(1), tag.slice(1)) > 0) && (!version || compareVersions(t.slice(1), version) < 0))
      .filter((t) => git(root, ['rev-parse', '-q', '--verify', `refs/tags/${t}`]).status !== 0)
      .sort(newestFirst);
    if (missing.length) return { error: `origin has ${missing.join(', ')}, which this clone does not (its newest here: ${tag ?? 'none'}): git fetch --tags origin, then run this again.` };
  }
  return { tag };
}

/** What the previous release's playbook had, to compare an entry with: its pending clauses by title and by body. */
function baseline(files) {
  const byTitle = new Map(), byBody = new Map();
  for (const { text } of files) {
    for (const e of entriesOf(text)) {
      if (!e.field) continue;
      const clauses = pendingClauses(e.field.text);
      for (const [map, key] of [[byTitle, e.title], [byBody, e.body]]) {
        if (!key) continue;
        const s = map.get(key) ?? new Set();
        for (const c of clauses) s.add(c);
        map.set(key, s);
      }
    }
  }
  return (e) => new Set([...(byTitle.get(e.title) ?? []), ...(byBody.get(e.body) ?? [])]);
}

/**
 * Each marker of a set of playbook files, judged against the previous
 * release's: `added` (every pending clause new since then: this release's),
 * `mixed` (some clauses new, some the previous release had: written by
 * hand), `older` (all there before: left).
 */
function judge(files, before) {
  const old = baseline(before);
  const added = [], mixed = [], older = [];
  for (const { file, text } of files) {
    for (const e of entriesOf(text)) {
      if (!e.field || !MARKER.test(e.field.text)) continue;
      const had = old(e);
      const clauses = pendingClauses(e.field.text);
      const fresh = clauses.filter((c) => !had.has(c));
      const m = { file, title: e.title, n: e.field.from + 1, from: e.field.from, to: e.field.to, text: e.field.text, fresh };
      (fresh.length === 0 ? older : fresh.length === clauses.length ? added : mixed).push(m);
    }
  }
  return { added, mixed, older };
}

/**
 * The fill: what the working tree's markers become. `writes` are the files to
 * write; `filled`, `unplaced` (words fillLine cannot place), `mixed` and
 * `older` the markers, by what is done with each; `prev` the tag judged
 * against; `error` stops it (exit 2) before anything is written.
 */
export function plan(root, version) {
  const prev = previousTag(root, 'HEAD', version);
  if (prev.error) return { error: prev.error };
  const newest = git(root, ['tag', '--merged', 'HEAD', '--list', 'v*']).stdout.split('\n').filter((t) => RELEASE_TAG.test(t)).sort(newestFirst)[0];
  if (newest && compareVersions(version, newest.slice(1)) <= 0) return { error: `v${version} is not newer than ${newest}, the newest release tag here: give the version being cut.` };
  const before = prev.tag ? filesAt(root, prev.tag) : [];
  if (!before) return { error: `git could not read the playbook at ${prev.tag}.` };
  const files = workingFiles(root);
  const { added, mixed, older } = judge(files, before);
  const texts = new Map(files.map((f) => [f.file, f.text.split('\n')]));
  const filled = [], unplaced = [];
  // Bottom up, so a wrapped field made one line moves nothing above it.
  for (const m of [...added].sort((a, b) => b.from - a.from)) {
    const line = fillLine(m.text, version);
    if (line === null) { unplaced.push(m); continue; }
    texts.get(m.file).splice(m.from, m.to - m.from, line);
    filled.push(m);
  }
  const changed = new Set(filled.map((m) => m.file));
  const writes = Object.fromEntries([...changed].map((f) => [f, texts.get(f).join('\n')]));
  return { prev: prev.tag, writes, filled: filled.reverse(), unplaced, mixed, older };
}

/**
 * The markers a commit's playbook has, judged against the release before it
 * (`version`: the one this commit is to be): `{ prev, added, mixed, older }`,
 * or `{ error }`.
 */
export function markersAt(root, rev, version) {
  const prev = previousTag(root, rev, version);
  if (prev.error) return { error: prev.error };
  const files = filesAt(root, rev);
  if (!files) return { error: `git could not read the playbook at ${rev}.` };
  const before = prev.tag ? filesAt(root, prev.tag) : [];
  if (!before) return { error: `git could not read the playbook at ${prev.tag}.` };
  return { prev: prev.tag, ...judge(files, before) };
}

const USAGE = 'Usage: node scripts/fixed-in.mjs X.Y.Z [--dry-run] [--root <dir>]\n       node scripts/fixed-in.mjs --check [--rev <commit>] [--version X.Y.Z] [--new-only] [--root <dir>]';
const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = process.argv.slice(2);
  const value = (flag) => { const i = args.indexOf(flag); return i < 0 ? undefined : args[i + 1] ?? ''; };
  const root = value('--root') !== undefined ? resolve(value('--root')) : join(dirname(fileURLToPath(import.meta.url)), '..');
  const flags = new Set(['--check', '--dry-run', '--new-only']), withValue = new Set(['--root', '--rev', '--version']);
  const rest = args.filter((a, i) => !flags.has(a) && !withValue.has(a) && !withValue.has(args[i - 1]));
  const usage = (why) => { console.error(`✗ ${why}\n${USAGE}`); process.exit(2); };
  if (args.some((a) => a.startsWith('--') && !flags.has(a) && !withValue.has(a))) usage(`unknown option ${args.find((a) => a.startsWith('--') && !flags.has(a) && !withValue.has(a))}`);
  if ([...withValue].some((f) => value(f) === '')) usage('an option is missing its value');
  const asVersion = (s) => { const v = s.replace(/^v/, ''); if (!/^\d+\.\d+\.\d+$/.test(v)) usage(`"${s}" is not a release version (X.Y.Z)`); return v; };
  const where = (m) => `${m.file}:${m.n}: ${m.text}`;
  if (args.includes('--check')) {
    if (rest.length || args.includes('--dry-run')) usage('--check takes no version but --version, and no --dry-run');
    const rev = value('--rev') ?? 'HEAD';
    const version = value('--version') !== undefined ? asVersion(value('--version')) : undefined;
    const r = markersAt(root, rev, version);
    if (r.error) { console.error(`✗ ${r.error}`); process.exit(2); }
    const since = r.prev ?? 'the first release';
    const fresh = [...r.added, ...r.mixed];
    if (fresh.length) {
      console.log(`${fresh.length} "Fixed in" field(s) added or changed since ${since} still say a fix is unreleased at ${rev}:`);
      for (const m of r.added) console.log(`  ${where(m)}`);
      for (const m of r.mixed) console.log(`  ${where(m)}  (new: ${m.fresh.join(' | ')}; the rest is older)`);
    } else console.log(`No "Fixed in" added or changed since ${since} says a fix is unreleased at ${rev}.`);
    if (r.older.length) {
      console.log(`${r.older.length} older one(s), there at ${since} already, left as they are (which release shipped them is not this check's)${args.includes('--new-only') ? '.' : ':'}`);
      if (!args.includes('--new-only')) for (const m of r.older) console.log(`  ${where(m)}`);
    }
    process.exit(fresh.length ? 1 : 0);
  }
  if (args.includes('--new-only')) usage('--new-only goes with --check');
  if (rest.length !== 1) usage('give the version being cut, X.Y.Z');
  const version = asVersion(rest[0]);
  const p = plan(root, version);
  if (p.error) { console.error(`✗ ${p.error}`); process.exit(2); }
  const dry = args.includes('--dry-run');
  if (!dry) for (const [file, text] of Object.entries(p.writes)) writeFileSync(join(root, file), text);
  const since = p.prev ?? 'the first release';
  console.log(p.filled.length
    ? `${dry ? 'Would fill' : 'Filled'} ${p.filled.length} "Fixed in" marker(s) added or changed since ${since} with \`v${version}\`, in ${Object.keys(p.writes).length} file(s).`
    : `No "Fixed in" marker added or changed since ${since} to fill.`);
  for (const m of p.unplaced) console.log(`  left, words this cannot place (write \`v${version}\` in by hand): ${where(m)}`);
  for (const m of p.mixed) console.log(`  left, an older clause beside a new one (write \`v${version}\` for the new one by hand, leave the older): ${where(m)}  (new: ${m.fresh.join(' | ')})`);
  if (p.older.length) console.log(`  ${p.older.length} older marker(s), there at ${since} already, left as they are (--check lists them).`);
  if (p.unplaced.length || p.mixed.length) {
    console.log('A marker added since the last release and left in the version commit stops scripts/release.sh.');
    process.exit(1);
  }
}

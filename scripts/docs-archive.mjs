#!/usr/bin/env node
/**
 * Keeps the record files that are read every day small, moving what is done
 * with into files of its own, word for word (HB-1632). backlog.md had grown
 * to 2.3 MB with 1,600 items, most of them fixed; CHANGELOG.md to 990 KB with
 * 750 versions; docs/troubleshooting.md to 1.4 MB, one file of 1,500 entries
 * that the Hatchabot agent and the management chat read at run time.
 *
 *   backlog    an item of backlog.md whose Status says it is finished, with
 *              no work left (isFinished), goes to backlog-archive.md, under
 *              the heading it had; one there whose Status no longer says so
 *              comes back; private like backlog.md (publish.toml `exclude`)
 *   changelog  CHANGELOG.md keeps the versions from its cut on (changelogCut);
 *              older ones go to docs/changelog/<series>.md, linked at its foot
 *   regroup    while a file named after a release or an audit is there,
 *              playbook entries go to the area files whose subject they
 *              share, as scripts/playbook-areas.json says for each title:
 *              those files go, and an entry filed in another area moves; one
 *              in its area already is not copied twice (regroupPlaybook)
 *   playbook   docs/troubleshooting.md's entries go to docs/troubleshooting/,
 *              a file per area (its `## ` sections; a big one in parts), in
 *              the order they had, and the file becomes their index; once
 *              split, a run writes the index's lists from the files again
 *
 *   map        docs/architecture-map.md's sections go to docs/architecture-map/,
 *              a file per section, word for word, and the file becomes their
 *              index; once split, a run writes the index's links again
 *
 *   node scripts/docs-archive.mjs [backlog] [changelog] [regroup] [playbook] [map] [--check] [--root <dir>]
 *
 * With no names, all five. Each run moves only what is newly due and leaves
 * every other line as it was, so it can be run again at any time: after a
 * rebase, drop the commits that moved files and run it again. --check writes
 * nothing, says what is due and exits 1 if anything is. Exit 2: usage, or a
 * file it will not change (it says why).
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
// The one heading splitter, the playbook's readers' too: a heading in a code fence starts nothing.
import { cutAtHeadings, headingStarts } from '../src/orchestrator/diagnostics/headings.mjs';

// ---- backlog.md --------------------------------------------------------------

/**
 * A Status that begins as a finished one: fixed (in any words: "fixed in",
 * "fixed 2026-…", "already fixed"), done, closed, wontfix, a duplicate, not a
 * bug, by design, not reachable, decided and done. Partly or mostly fixed,
 * partially implemented, decided, on hold, built or landed with a release
 * pending, and open, begin otherwise and stay.
 */
export const FINISHED = /^(?:already fixed|fixed|done|closed|wontfix|won't fix|duplicate of|not a bug|by design|not reachable|decided and done)\b/i;
/**
 * Finished in other words, and nothing else said: "implemented for v2.187.0."
 * alone, or an owner's decision followed by the release that carried it out
 * ("decided 2026-11-02 by the owner: … Done in v2.172.0 …").
 */
const FINISHED_TOO = [
  /^implemented (?:for|in) v\d+\.\d+\.\d+(?: \(completed \d{4}-\d{2}-\d{2}\))?\.?$/i,
  /^decided \d{4}-\d{2}-\d{2}\b[^]*?\b(?:Done|Fixed) (?:in|for) v\d/,
];
/**
 * What says work remains in a Status, as the backlog's Status lines put it.
 * A list of what is left, as a label with a capital ("Left:", "Left open:",
 * "Still open:", "Left (nit):", "Not done:", "Open for an owner's
 * decision:"; "as they were left: back on …" is prose), counts unless it
 * names the items that carry it ("Left: HB-1431") or says there is none.
 * "In part" is the fix's ("fixed in part", "in part:"), not a list's ("a
 * list read only in part offers nothing"). "pending", "awaits", "once" and "until" are not here: in a
 * finished item's Status they describe the fix ("pending runs are one at a
 * time"), never what is still owed.
 */
export const WORK_LEFT = [
  /\b(?:Left|Left open|Left as (?:it is|they are)|Still open|Still to do|Open for [^:.]{1,60}|Remaining|To do|Not done)(?: \([^)]*\))?:(?!\s*(?:HB-\d|nothing\b|none\b))/,
  /\b(?:fixed|done|implemented|built|landed) in part\b|\bin part(?=[:;.,)]|$)/i,
  /\bpart(?:ly|ially)\b/i,
  /\bfirst step\b/i,
  /\bnot yet\b/i,
  /(?<!too late )\bto be (?:confirmed|checked|seen|tested|verified|done|built)\b/i,
  /\b(?:remains|still) (?:pending|to come|to do)\b(?!:)/i,
  /\b(?:stays?|remains?) on hold\b/i,
];
/** A Status as it is now: the text before its history ("Was:", "Earlier:", "Before that:"). */
export const statusNow = (status) => status.split(/\b(?:Was|Earlier|Before that):/)[0].trim();
/** The words in a Status that say work remains, if any. */
export const workLeft = (status) => {
  const now = statusNow(status);
  for (const re of WORK_LEFT) { const m = re.exec(now); if (m) return m[0]; }
  return undefined;
};
/**
 * An item is finished when its Status, as it is now, says so and says no
 * work remains. One that is not goes back from the archive to backlog.md, so
 * a change of this rule moves items either way.
 */
export const isFinished = (status) => {
  const now = statusNow(status);
  return (FINISHED.test(now) || FINISHED_TOO.some((re) => re.test(now))) && !workLeft(now);
};
export const BACKLOG = 'backlog.md';
export const BACKLOG_ARCHIVE = 'backlog-archive.md';
/** The line backlog.md's head carries once its finished items have a file of their own. */
export const BACKLOG_POINTER = '**Finished items** (a Status of fixed, done, closed, wontfix, duplicate of or not a bug that lists no work left: no "Left:", "Still open:", "in part", "first step" or "to be confirmed") are moved word for word, under the heading they had here, to `backlog-archive.md`, which is private like this file, by `node scripts/docs-archive.mjs backlog`; one whose Status comes to say work remains moves back. An id is in one of the two files, never both.';
const ARCHIVE_HEAD = `# hatchabot backlog: finished items

The items of \`backlog.md\` whose Status says they are finished (fixed, done, closed, wontfix, a duplicate, not a bug) and lists no work left, moved here word for word under the headings they had there by \`node scripts/docs-archive.mjs backlog\`. Private like \`backlog.md\`: never published (\`publish.toml\` \`exclude\`), and held to the same privacy check. Open, partly fixed, decided and on-hold items stay in \`backlog.md\`, and so do fixed ones with something left ("Left:", "Still open:", "fixed in part"); an item here whose Status comes to say so moves back.

`;

/** An item's own Status: the first `- Status:` line's text ("Status note:" lines are not it). */
export const statusOf = (item) => /^- Status: ?(.*)$/m.exec(item)?.[1] ?? '';
export const itemId = (item) => /^#### (HB-\d+)\b/.exec(item)?.[1];

/** A backlog file in its parts, each exact: concatenated, they are the file. */
export function parseBacklog(text) {
  const at = text.search(/^### /m);
  const head = at < 0 ? text : text.slice(0, at);
  const sections = at < 0 ? [] : text.slice(at).split(/^(?=### )/m).map((chunk) => {
    const first = chunk.search(/^#### /m);
    return {
      heading: chunk.slice(0, chunk.indexOf('\n') < 0 ? chunk.length : chunk.indexOf('\n')).trimEnd(),
      top: first < 0 ? chunk : chunk.slice(0, first),
      items: first < 0 ? [] : chunk.slice(first).split(/^(?=#### )/m),
    };
  });
  return { head, sections };
}
const ends = (s) => s.replace(/\s+$/, '');
/** A part as it is when a blank line already follows it; else with one. */
const spaced = (s) => (/\n\n$/.test(s) ? s : `${ends(s)}\n\n`);
const joinBacklog = ({ head, sections }) => head + sections.map((s) => s.top + s.items.join('')).join('');
const idNumber = (item) => Number(itemId(item)?.slice(3) ?? Infinity);
/** An item into a section in its place by id (sections list their items by id), a blank line each side. */
function placeById(section, item) {
  const at = section.items.findIndex((x) => idNumber(x) > idNumber(item));
  if (at < 0 && section.items.length) section.items[section.items.length - 1] = spaced(section.items.at(-1));
  if (!section.items.length) section.top = spaced(section.top);
  section.items.splice(at < 0 ? section.items.length : at, 0, spaced(item));
}

/**
 * Moves backlog's finished items into the archive (made when there is none),
 * each under its section's heading there, at the end of it; a section left
 * with no item goes whole, its introduction with it. An archived item that is
 * not finished by the rule (isFinished) moves back, under its heading, in its
 * place by id; its section, if backlog.md has none, comes back, with its
 * introduction, in its place by its items' ids.
 * What neither moves nor receives an item keeps its bytes.
 */
export function archiveBacklog(backlog, archive) {
  const b = parseBacklog(backlog);
  const a = parseBacklog(archive ?? ARCHIVE_HEAD);
  const moved = [];
  const back = [];
  for (const s of a.sections) {
    const returning = s.items.filter((it) => !isFinished(statusOf(it)));
    if (!returning.length) continue;
    back.push(...returning.map(itemId));
    s.items = s.items.filter((it) => !returning.includes(it));
    let into = b.sections.find((x) => x.heading === s.heading);
    if (!into) {
      // The section comes back, with its introduction (backlog.md has it while it has an item of the
      // section), before the first section whose items are newer: sections come in the order they were added.
      into = { heading: s.heading, top: spaced(s.top), items: [] };
      s.top = `${s.heading}\n\n`;
      const first = Math.min(...returning.map(idNumber));
      const at = b.sections.findIndex((x) => x.items.length && idNumber(x.items[0]) > first);
      b.sections.splice(at < 0 ? b.sections.length : at, 0, into);
    }
    for (const it of returning) placeById(into, it);
  }
  a.sections = a.sections.filter((s) => s.items.length || ends(s.top) !== s.heading);
  const kept = [];
  for (const s of b.sections) {
    const going = s.items.filter((it) => !back.includes(itemId(it)) && isFinished(statusOf(it)));
    if (!going.length) { kept.push(s); continue; }
    moved.push(...going.map(itemId));
    const staying = s.items.filter((it) => !going.includes(it));
    let into = a.sections.find((x) => x.heading === s.heading);
    if (!into) { into = { heading: s.heading, top: `${s.heading}\n\n`, items: [] }; a.sections.push(into); }
    // The section leaves backlog.md: its introduction goes with it, unless the archive has one (then it stays here).
    const introGoes = !staying.length && ends(into.top) === s.heading;
    if (introGoes) into.top = spaced(s.top);
    if (into.items.length) into.items[into.items.length - 1] = spaced(into.items.at(-1));
    else into.top = spaced(into.top);
    into.items.push(...going.map(spaced));
    if (staying.length || (!introGoes && ends(s.top) !== s.heading)) kept.push({ ...s, items: staying });
  }
  b.sections = kept;
  if (!moved.length && !back.length) return { backlog, archive, moved, back };
  const pointer = /^\*\*Finished items\*\*.*$/m.exec(b.head);
  if (pointer) b.head = b.head.slice(0, pointer.index) + BACKLOG_POINTER + b.head.slice(pointer.index + pointer[0].length);
  else {
    const rules = /^\*\*Rules:\*\*.*$/m.exec(b.head);
    const at = rules ? rules.index + rules[0].length : b.head.indexOf('\n');
    b.head = at < 0 ? `${b.head}\n\n${BACKLOG_POINTER}\n` : `${b.head.slice(0, at)}\n\n${BACKLOG_POINTER}${b.head.slice(at)}`;
  }
  return { backlog: `${ends(joinBacklog(b))}\n`, archive: `${ends(joinBacklog(a))}\n`, moved, back };
}

/** Each id once across the files given ({ name: text }), or the ids found twice and where. */
export function duplicateIds(files) {
  const where = new Map();
  for (const [name, text] of Object.entries(files)) {
    for (const [, id] of text.matchAll(/^#### (HB-\d+)\b/gm)) where.set(id, [...(where.get(id) ?? []), name]);
  }
  return [...where].filter(([, at]) => at.length > 1).map(([id, at]) => `${id}: ${at.join(', ')}`);
}

// ---- CHANGELOG.md ------------------------------------------------------------

export const CHANGELOG = 'CHANGELOG.md';
export const CHANGELOG_DIR = 'docs/changelog';
const OLDER = '## Older versions';
/** The majors kept whole in one file each: 0.x (before the rename) and 1.x. */
const WHOLE_MAJORS = new Set([0, 1]);
const SERIES = 50;
const versionOf = (section) => {
  const m = /^## \[(\d+)\.(\d+)\.(\d+)\]/.exec(section);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined;
};
const compare = (x, y) => x[0] - y[0] || x[1] - y[1] || x[2] - y[2];

/**
 * The first version CHANGELOG.md keeps: the newest version's series of 50
 * minor versions and the one before it (at 2.201.0: from 2.150.0, the last
 * 52 to 100 releases, about two months). Older versions move.
 */
export function changelogCut(newest) {
  const lo = Math.floor(newest[1] / SERIES) * SERIES - SERIES;
  return [newest[0], Math.max(0, lo), 0];
}
/** The archive file of a version: `0.x.md`, `1.x.md`, then a file per 50 minor versions, `2.100-2.149.md`. */
export function changelogFile(v) {
  if (WHOLE_MAJORS.has(v[0])) return `${v[0]}.x.md`;
  const lo = Math.floor(v[1] / SERIES) * SERIES;
  return `${v[0]}.${lo}-${v[0]}.${lo + SERIES - 1}.md`;
}
const fileLabel = (name) => {
  const whole = /^(\d+)\.x\.md$/.exec(name);
  if (whole) return `${whole[1]}.x`;
  const m = /^(\d+)\.(\d+)-\d+\.(\d+)\.md$/.exec(name);
  return m ? `${m[1]}.${m[2]}.0 to ${m[1]}.${m[3]}.x` : name;
};
const fileOrder = (name) => {
  const m = /^(\d+)\.(?:x|(\d+)-)/.exec(name);
  return m ? [Number(m[1]), m[2] === undefined ? -1 : Number(m[2])] : [-1, -1];
};

/** A changelog in its parts: the head, each version's section (exact), and its foot (from OLDER on). */
export function parseChangelog(text) {
  const footAt = text.search(new RegExp(`^${OLDER}\\s*$`, 'm'));
  const body = footAt < 0 ? text : text.slice(0, footAt);
  const at = body.search(/^## \[/m);
  return {
    head: at < 0 ? body : body.slice(0, at),
    sections: at < 0 ? [] : body.slice(at).split(/^(?=## \[)/m),
    foot: footAt < 0 ? '' : text.slice(footAt),
  };
}
const archiveHead = (name) => `# Changelog: ${fileLabel(name)}\n\nThe versions of Hatchabot's [changelog](../../CHANGELOG.md) in this series, newest first, moved here word for word by \`node scripts/docs-archive.mjs changelog\`.\n\n`;
const olderFoot = (names) => `${OLDER}\n\nEarlier releases are in \`${CHANGELOG_DIR}/\`, a file per series, newest first:\n\n${names
  .map((n) => `- [${fileLabel(n)}](${CHANGELOG_DIR}/${n})`).join('\n')}\n`;

/**
 * Moves CHANGELOG.md's versions older than its cut into their archive files
 * (archives: { file name: text }, made when missing), newest first in each,
 * and writes the foot that links them all. The versions kept are not touched.
 */
export function archiveChangelog(changelog, archives = {}) {
  const c = parseChangelog(changelog);
  const versions = c.sections.map(versionOf).filter(Boolean);
  if (!versions.length) return { changelog, archives, moved: [] };
  const newest = versions.reduce((x, y) => (compare(x, y) >= 0 ? x : y));
  const cut = changelogCut(newest);
  const out = { ...archives };
  const moved = [];
  const kept = [];
  const going = new Map();
  for (const s of c.sections) {
    const v = versionOf(s);
    if (!v || compare(v, cut) >= 0) { kept.push(s); continue; }
    moved.push(v.join('.'));
    const name = changelogFile(v);
    going.set(name, [...(going.get(name) ?? []), s]);
  }
  for (const [name, sections] of going) {
    const a = parseChangelog(out[name] ?? archiveHead(name));
    // Newest first; equal versions keep their order (2.23.0 has two sections), the archive's first.
    const all = [...a.sections, ...sections].map((s, i) => ({ s: `${ends(s)}\n\n`, v: versionOf(s) ?? [0, 0, 0], i }));
    all.sort((x, y) => compare(y.v, x.v) || x.i - y.i);
    out[name] = `${ends(a.head + all.map((x) => x.s).join(''))}\n`;
  }
  const names = Object.keys(out).sort((x, y) => { const [a, b] = [fileOrder(x), fileOrder(y)]; return b[0] - a[0] || b[1] - a[1]; });
  const foot = names.length ? olderFoot(names) : '';
  const next = `${ends(c.head + kept.join(''))}\n${foot ? `\n${foot}` : ''}`;
  if (!moved.length && next === changelog) return { changelog, archives, moved };
  return { changelog: next, archives: out, moved };
}

/** The versions each file has ({ name: text }): a version in two files is reported. */
export function changelogVersionsTwice(files) {
  const where = new Map();
  for (const [name, text] of Object.entries(files)) {
    for (const v of new Set([...text.matchAll(/^## \[(\d+\.\d+\.\d+)\]/gm)].map((m) => m[1]))) where.set(v, [...(where.get(v) ?? []), name]);
  }
  return [...where].filter(([, at]) => at.length > 1).map(([v, at]) => `${v}: ${at.join(', ')}`);
}

// ---- docs/troubleshooting.md -------------------------------------------------

export const PLAYBOOK = 'docs/troubleshooting.md';
export const PLAYBOOK_DIR = 'docs/troubleshooting';
/** No file of the playbook is bigger (test/docsArchive.test.ts): an area past it is split in parts. */
export const PLAYBOOK_MAX_BYTES = 150 * 1024;
/** A section bigger than this is split, at entries, into parts of about this size or less: room to grow. */
export const PLAYBOOK_PART_BYTES = 120 * 1024;
/** An index heading that names an area's file (src/orchestrator/diagnostics/playbook.ts reads the same). */
const AREA_LINK = /^## \[(.*)\]\((troubleshooting\/[A-Za-z0-9._-]+\.md)\)[ \t]*\r?$/gm;
/** The end of a part's label: "Install and upgrade (part 2 of 3)". */
const PART_LABEL = / \(part (\d+) of (\d+)\)$/;
const INDEX_HEAD = `# Troubleshooting

Known problems, as the person running Hatchabot sees them, with what causes them and how they were fixed.
The entries are in the files of \`docs/troubleshooting/\`, a file per area, listed below in order, each with what the area covers.
Search those files for the exact text you see (an error, a \`hatchabot doctor\` line, a tile or log message).
Each entry says how to **confirm** it before acting: run that check first, since several symptoms share their wording.
**Fixed in** names the release that fixed it in code: on an older install the fix is to upgrade (\`hatchabot upgrade\`); \`—\` means a setting or the machine; \`— (unreleased, HB-NNNN)\` a fix no release has yet, which the release that ships it names in its place (\`scripts/fixed-in.mjs\`).
**Code** names the file to read to go deeper.
A new entry goes in its area's file and changes nothing here; a new area is a new file there with a \`Covers:\` line under its title, which \`node scripts/docs-archive.mjs playbook\` lists here.

`;

/** The `### ` entries of a playbook text, each to the next `### ` (trimmed); a heading in a code fence starts none. */
export const playbookBlocks = (text) => cutAtHeadings(text, [3]).slice(1).map((b) => `### ${b.slice(4).trim()}`);
export const entryTitles = (text) => cutAtHeadings(text, [3]).slice(1).map((b) => b.slice(4).split('\n')[0].trim());
/** An area file's entries part: from its first `## ` or `### ` line (what is above it is the file's own preamble). */
export function areaBody(text) {
  const at = headingStarts(text)[0];
  return at === undefined ? '' : text.slice(at);
}
/** The area files an index names, in order: [{ label, file }] with file relative to docs/. */
export const indexAreas = (index) => [...index.matchAll(AREA_LINK)].map((m) => ({ label: m[1], file: m[2] }));
/** The playbook as one text, the way the readers join its area files: each body ending in a newline, a newline between. */
export const joinPlaybook = (bodies) => bodies.map((b) => (b.endsWith('\n') ? b : `${b}\n`)).join('\n');

const slug = (heading) => heading.toLowerCase().replace(/[^a-z0-9.]+/g, '-').replace(/^[-.]+|[-.]+$/g, '');
const areaLabel = (text, fallback) => /^# Troubleshooting: (.+)$/m.exec(text)?.[1]?.trim() ?? fallback;
/** What an area covers, as its file says under its title (\`Covers: …\`); '' when it does not. */
export const areaCovers = (text) => /^Covers: (.+?)[ \t]*\r?$/m.exec(areaChunks(text).head)?.[1] ?? '';
const preamble = (label, others, covers = '') => `# Troubleshooting: ${label}\n\n${covers ? `Covers: ${covers}\n\n` : ''}Part of the playbook: [docs/troubleshooting.md](../troubleshooting.md) says how to read an entry and lists every area's file.${
  others ? ` ${others}` : ''}\n\n`;

/**
 * A part's text as its file ends it: the blank line before the next heading
 * is the join's (joinPlaybook), and any more blank lines stay, so the entry
 * before them reads as it did (two sections ended with two).
 */
const keptBody = (s) => (s.endsWith('\n\n') ? s.slice(0, -1) : s.endsWith('\n') ? s : `${s}\n`);

/** Cut a section's text at its entries into `n` parts of about equal size. */
function partsOf(text, n) {
  const chunks = cutAtHeadings(text, [3]).filter((c, i) => i > 0 || c);
  // The section's heading stays with its first entry.
  if (chunks.length > 1 && !chunks[0].startsWith('### ')) chunks.splice(0, 2, chunks[0] + chunks[1]);
  const total = Buffer.byteLength(text);
  const parts = [];
  let cur = '', done = 0;
  for (const c of chunks) {
    const size = Buffer.byteLength(c);
    const target = (total * (parts.length + 1)) / n;
    if (cur && parts.length < n - 1 && Math.abs(done - target) <= Math.abs(done + size - target)) { parts.push(cur); cur = ''; }
    cur += c;
    done += size;
  }
  parts.push(cur);
  return parts;
}

/**
 * The index of a split playbook: its head, then each area file's link and,
 * under an area's only or first file's, what the area covers (its
 * \`Covers:\` line). Nothing about its entries (HB-1632): their titles made
 * the index grow with every entry, nothing read them (the search reads its
 * head), and a new entry, with no line here to change, never makes two
 * branches' indexes conflict.
 */
export function writeIndex(head, areas) {
  return `${ends(head)}\n\n${areas.map(({ label, file, text }) => {
    const part = PART_LABEL.exec(label);
    const covers = !part || part[1] === '1' ? areaCovers(text) : '';
    return `## [${label}](${file})\n${covers ? `\nCovers: ${covers}\n` : ''}`;
  }).join('\n')}`;
}

/**
 * docs/troubleshooting.md as one file (its entries in it) → an index and the
 * area files: one per `## ` section, named for it; a section past
 * PLAYBOOK_PART_BYTES in parts (`-1`, `-2`…) cut between entries. In the
 * same order, word for word: joined back (joinPlaybook), the entries are the
 * ones the file had, each the same text. Returns { index, files: [{ name, text }] }.
 */
export function splitPlaybook(text) {
  const first = headingStarts(text, [2])[0];
  if (first === undefined) throw new Error(`${PLAYBOOK} has no "## " section to make an area of.`);
  const sections = cutAtHeadings(text.slice(first), [2]).slice(1);
  const files = [];
  const taken = new Set();
  for (const section of sections) {
    const heading = section.slice(3, section.indexOf('\n')).trim();
    let base = slug(heading) || 'area';
    while (taken.has(base)) base = `${base}-x`;
    taken.add(base);
    const n = Math.max(1, Math.ceil(Buffer.byteLength(section) / PLAYBOOK_PART_BYTES));
    const parts = n === 1 ? [section] : partsOf(section, n);
    const names = parts.map((_, i) => (parts.length === 1 ? `${base}.md` : `${base}-${i + 1}.md`));
    parts.forEach((body, i) => {
      const label = parts.length === 1 ? heading : `${heading} (part ${i + 1} of ${parts.length})`;
      const others = parts.length === 1 ? '' : `This area is in ${parts.length} parts: ${names.map((x, k) => (k === i ? `part ${k + 1}` : `[part ${k + 1}](${x})`)).join(', ')}.`;
      files.push({ name: names[i], label, text: `${preamble(label, others)}${keptBody(body)}` });
    });
  }
  const index = writeIndex(INDEX_HEAD, files.map((f) => ({ label: f.label, file: `troubleshooting/${f.name}`, text: f.text })));
  const before = playbookBlocks(text);
  const after = playbookBlocks(joinPlaybook(files.map((f) => areaBody(f.text))));
  if (before.length !== after.length || before.some((b, i) => b !== after[i])) throw new Error('The split would change an entry: nothing written.');
  return { index, files: files.map(({ name, text: t }) => ({ name, text: t })) };
}

/**
 * A split playbook again: the index's lists written from its area files
 * (files: { name: text }), in the index's order, any file it does not name
 * yet added at the end. Errors: an entry written in the index itself, a file
 * it names that is not there, an entry whose words (its title aside) are in
 * the files twice, a file past PLAYBOOK_MAX_BYTES.
 */
export function refreshPlaybook(index, files) {
  const errors = [];
  if (headingStarts(index, [3]).length) errors.push(`${PLAYBOOK} is the index: an entry written there (### …) goes in its area's file in ${PLAYBOOK_DIR}/.`);
  const named = indexAreas(index);
  const order = named.map((a) => a.file.replace(/^troubleshooting\//, ''));
  for (const name of order) if (!(name in files)) errors.push(`${PLAYBOOK} names troubleshooting/${name}, which is not there.`);
  for (const name of Object.keys(files).sort()) if (!order.includes(name)) order.push(name);
  // An entry twice across the files, by its words with or without its title (the review of 2026-12-05):
  // every run and --check stop on it, whatever left it there.
  errors.push(...twiceErrors(entriesTwice(files)));
  for (const [name, text] of Object.entries(files)) {
    const size = Buffer.byteLength(text);
    if (size > PLAYBOOK_MAX_BYTES) errors.push(`${PLAYBOOK_DIR}/${name} is ${Math.round(size / 1024)} KB, over ${PLAYBOOK_MAX_BYTES / 1024} KB: move its later entries into a new file (${name.replace(/(-\d+)?\.md$/, '')}-N.md, with a "# Troubleshooting: <area> (part N)" title and its area's \`Covers:\` line) and run this again.`);
  }
  const head = index.slice(0, headingStarts(index, [2])[0] ?? 0);
  const next = writeIndex(head || INDEX_HEAD, order.filter((n) => n in files).map((name) => ({
    label: areaLabel(files[name], named.find((a) => a.file === `troubleshooting/${name}`)?.label ?? name.replace(/\.md$/, '')),
    file: `troubleshooting/${name}`,
    text: files[name],
  })));
  // The index is a file of the playbook too.
  const size = Buffer.byteLength(next);
  if (size > PLAYBOOK_MAX_BYTES) errors.push(`${PLAYBOOK} would be ${Math.round(size / 1024)} KB, over ${PLAYBOOK_MAX_BYTES / 1024} KB, like no other file of the playbook: its head is too long.`);
  return { index: next, errors };
}

// ---- the playbook by area ------------------------------------------------------

/**
 * Where entries of the playbook belong (HB-1632): { from: [area bases] whose
 * files go (named after a release, or after an audit), areas: { base: label }
 * for the areas it makes, entries: { title: base } }: every entry of a `from`
 * file, and the entries of other areas that belong elsewhere. Committed, so a
 * run after a rebase moves the same entries the same way.
 */
export const PLAYBOOK_AREAS = 'scripts/playbook-areas.json';

/**
 * A playbook file's text in its parts, each exact: concatenated, they are the
 * file. `head` is its preamble; each chunk begins at a `## ` line (an area's
 * heading and its words) or a `### ` line (an entry, to the next heading),
 * neither inside a code fence (cutAtHeadings, the readers' splitter).
 */
export function areaChunks(text) {
  const [head, ...chunks] = cutAtHeadings(text);
  return { head, chunks };
}
/** An entry as the regroup compares and writes it: its text to its last line that is not blank, with LF line ends. */
const entryText = (chunk) => ends(chunk).replace(/\r\n/g, '\n');
const titleOf = (chunk) => chunk.slice(4, chunk.indexOf('\n') < 0 ? chunk.length : chunk.indexOf('\n')).trim();
/** Each entry of these texts once per time it is there: the regroup's proof that nothing was lost or changed. */
const entryCounts = (texts) => {
  const counts = new Map();
  for (const t of texts) for (const c of areaChunks(t).chunks) if (c.startsWith('### ')) counts.set(entryText(c), (counts.get(entryText(c)) ?? 0) + 1);
  return counts;
};
const sameCounts = (a, b) => a.size === b.size && [...a].every(([k, v]) => b.get(k) === v);
/** An entry's words under its title: what stays the same when it is retitled. */
const bodyOf = (text) => text.slice(text.indexOf('\n') + 1 || text.length).trim();
/**
 * The entries of these files (name: text) whose words under their title are
 * there more than once, each as [{ name, title }]: an entry twice (a run cut
 * short that left a file its parts replace, a copy by hand), or once more
 * under its old title (a file brought back after a retitle).
 */
function entriesTwice(files) {
  const byBody = new Map();
  for (const [name, text] of Object.entries(files)) {
    for (const c of areaChunks(text).chunks) {
      if (!c.startsWith('### ')) continue;
      const body = bodyOf(entryText(c));
      if (body) byBody.set(body, [...(byBody.get(body) ?? []), { name, title: titleOf(c) }]);
    }
  }
  return [...byBody.values()].filter((at) => at.length > 1);
}
/** What entriesTwice found, as the errors that stop a run. */
const twiceErrors = (twice) => twice.map((at) => (at.every((x) => x.title === at[0].title)
  ? `${PLAYBOOK_DIR}: "${at[0].title}" is there ${at.length} times, the same words (${at.map((x) => x.name).join(', ')}): an earlier run cut short, or a copy by hand? Put the playbook's files back as git has them (git restore, and delete the files git does not know), or keep one of them, and run this again`
  : `${PLAYBOOK_DIR}: ${at.map((x) => `"${x.title}" (${x.name})`).join(' and ')} have the same words under their titles: one retitled, and the old one back? Keep one of them, and run this again`));

/**
 * Each entry into the area the mapping gives its title, word for word, while
 * a file of an area `mapping.from` names is still there (named after a
 * release or an audit): every entry of those files, which then go, and an
 * entry of another area the mapping sends elsewhere, whose file keeps the
 * rest of its text as it was. Once no such file is left it has nothing to
 * do, whatever the mapping says: an entry moved or retitled since by hand
 * stays where it is. A release's own heading and the words under it, about
 * the release and no problem, go with its file. An area keeps its own
 * entries first, in their order, then the ones it receives in the order they
 * had (the index's order, then each file's); its last part takes them while
 * it stays under PLAYBOOK_PART_BYTES, then a new part does, so an area of one
 * file becomes `<area>-1.md`, `<area>-2.md`, its parts' titles and preambles
 * saying so (each with what the area covers: its first file's `Covers:`
 * line). An area the mapping makes (`areas`) is new files at the index's end,
 * its first part opening with the area's `## ` heading, each saying what the
 * mapping's `covers` says of it. A moved entry's line ends are LF. The index
 * is written again from the files.
 *
 * An entry already in its area, the same text (a run cut short, which wrote
 * the files and deleted none), is not copied again: `skipped` names it. The
 * proof: every entry the files had is there after, the same text, as many
 * times, but for those (it throws otherwise). In a file that only receives,
 * nothing else changes but the blank lines at its end. `writes` has the
 * files that receive first, then those that only lose entries: a run cut
 * short between them leaves an entry twice, never nowhere. `removes` has the
 * files an area's parts replace first, then the `from` files: a run cut
 * short between them leaves `from` files, which a run again finishes.
 *
 * Errors, and nothing moves: an entry of a `from` file the mapping does not
 * name, an area that is neither a file's nor the mapping's, an entry of a
 * `from` file that the files that stay have in other words, elsewhere, or
 * with the same words under another title (retitled since), an entry's words
 * twice in the files that stay, a part of an area that would be left with no
 * entry, a file that would be past PLAYBOOK_MAX_BYTES.
 * `tamper`, for tests only, changes the files before the proof looks at them.
 * Returns { index, writes: { name: text }, removes: [names], moved: [{ title, from, to }], skipped: [{ title, from, to }], errors }.
 */
export function regroupPlaybook(index, files, mapping, { tamper } = {}) {
  const none = { index, writes: {}, removes: [], moved: [], skipped: [], errors: [] };
  const order = indexAreas(index).map((a) => a.file.replace(/^troubleshooting\//, '')).filter((n) => n in files);
  for (const n of Object.keys(files).sort()) if (!order.includes(n)) order.push(n);
  const info = order.map((name) => {
    const label = areaLabel(files[name], name.replace(/\.md$/, ''));
    const part = PART_LABEL.exec(label);
    return { name, label, area: part ? label.slice(0, part.index) : label, base: part ? name.replace(/-\d+\.md$/, '') : name.replace(/\.md$/, '') };
  });
  const from = new Set(mapping?.from ?? []);
  const sources = info.filter((f) => from.has(f.base));
  // Its work is done when the files it empties are gone (HB-1632, the review of 2026-12-05).
  if (!sources.length) return none;
  const made = mapping?.areas ?? {};
  const covering = mapping?.covers ?? {};
  const wanted = mapping?.entries ?? {};
  const errors = [];
  const moving = [];
  /** Each file of an area that stays, as it is once its entries that belong elsewhere are out of it. */
  const kept = new Map();
  for (const f of info) {
    const { head, chunks } = areaChunks(files[f.name]);
    const going = from.has(f.base);
    const stay = [];
    for (const c of chunks) {
      if (!c.startsWith('### ')) { stay.push(c); continue; } // a release's own heading and words go with its file
      const title = titleOf(c);
      const to = wanted[title];
      if (!to) {
        if (going) errors.push(`${PLAYBOOK_DIR}/${f.name}: no area for "${title}" in ${PLAYBOOK_AREAS}: add it there, or move the entry into its area's file`);
        else stay.push(c);
      } else if (from.has(to) || (!info.some((x) => x.base === to) && !made[to])) errors.push(`${PLAYBOOK_AREAS}: "${title}" goes to "${to}", which is no area's file and not one it makes`);
      else if (to === f.base) stay.push(c);
      else moving.push({ title, from: f.name, to, text: entryText(c) });
    }
    if (going) continue;
    if (stay.length === chunks.length) { kept.set(f.name, files[f.name]); continue; }
    if (!stay.some((c) => c.startsWith('### '))) errors.push(`${PLAYBOOK_DIR}/${f.name}: every entry of it would go elsewhere, and a part with no entry is not made; keep one there, or move the rest by hand`);
    kept.set(f.name, `${ends(head + stay.join(''))}\n`);
  }
  // Each title in the files that stay, and where. An entry twice there (a run cut short that had made an area's
  // parts and not yet deleted the file they replace, say): which copy stays is for a person to say.
  const staying = new Map();
  const stayingBodies = new Map();
  const stayingFiles = {};
  for (const f of info) {
    if (from.has(f.base)) continue;
    stayingFiles[f.name] = files[f.name];
    for (const c of areaChunks(files[f.name]).chunks) {
      if (!c.startsWith('### ')) continue;
      const x = { name: f.name, base: f.base, title: titleOf(c), text: entryText(c) };
      staying.set(x.title, [...(staying.get(x.title) ?? []), x]);
      stayingBodies.set(bodyOf(x.text), [...(stayingBodies.get(bodyOf(x.text)) ?? []), x]);
    }
  }
  errors.push(...twiceErrors(entriesTwice(stayingFiles)));
  // An entry of a file that goes which is in the files that stay already: in its area, the same words (a run cut
  // short, which wrote the areas and deleted nothing; a rebase that brought the old file back), it is not
  // copied again; anywhere else, in other words, or its words under another title (retitled since), it stops
  // the regroup.
  const skipped = [];
  for (const m of [...moving]) {
    const at = [...new Set([...(staying.get(m.title) ?? []), ...(stayingBodies.get(bodyOf(m.text)) ?? [])])].filter((x) => x.name !== m.from);
    const going = from.has(info.find((f) => f.name === m.from).base);
    if (!at.length || (!going && at.every((x) => bodyOf(x.text) === bodyOf(m.text)))) continue; // the second: said above
    if (going && at.length === 1 && at[0].base === m.to && at[0].text === m.text) {
      skipped.push({ title: m.title, from: m.from, to: m.to });
      moving.splice(moving.indexOf(m), 1);
    } else {
      const retitled = at.find((x) => x.title !== m.title);
      errors.push(retitled
        ? `${PLAYBOOK_DIR}/${m.from}: "${m.title}" is in ${retitled.name} already as "${retitled.title}", the same words (retitled since?): delete it from ${m.from}, or keep one of them, and run this again`
        : `${PLAYBOOK_DIR}/${m.from}: "${m.title}" is in ${at.map((x) => x.name).join(', ')} already${at.some((x) => x.text !== m.text) ? ', in other words' : ''}: keep one of them, and run this again`);
    }
  }
  // Two entries of the same title that would go to one area.
  const into = new Map();
  for (const m of moving) {
    const key = `${m.to}\n${m.title}`;
    if (into.has(key)) errors.push(`${PLAYBOOK_DIR}: "${m.title}" is in ${into.get(key)} and ${m.from}, and both would go to ${m.to}: keep one of them`);
    else into.set(key, m.from);
  }
  if (errors.length) return { ...none, errors };
  // Each area that receives, in the index's order, then the ones the mapping makes, in its order.
  const targets = [...new Set([...info.filter((f) => !from.has(f.base)).map((f) => f.base), ...Object.keys(made)])]
    .filter((base) => moving.some((m) => m.to === base));
  const gains = {};
  const removes = new Set(sources.map((f) => f.name));
  const laidOut = new Map();
  for (const base of targets) {
    const own = info.filter((f) => f.base === base);
    const area = own[0]?.area ?? made[base];
    const parts = own.map((f) => kept.get(f.name));
    for (const m of moving.filter((x) => x.to === base)) {
      const last = parts.at(-1);
      if (last === undefined) parts.push(`## ${area}\n\n${m.text}\n`);
      else if (Buffer.byteLength(last) + Buffer.byteLength(m.text) + 2 > PLAYBOOK_PART_BYTES) parts.push(`${m.text}\n`);
      else parts[parts.length - 1] = `${ends(last)}\n\n${m.text}\n`;
    }
    const n = parts.length;
    const names = parts.map((_, i) => (n === 1 ? `${base}.md` : `${base}-${i + 1}.md`));
    const relabel = n !== own.length;
    const covers = own.length ? areaCovers(files[own[0].name]) : covering[base] ?? '';
    parts.forEach((text, i) => {
      let out = text;
      if (relabel || i >= own.length) {
        const label = n === 1 ? area : `${area} (part ${i + 1} of ${n})`;
        const others = n === 1 ? '' : `This area is in ${n} parts: ${names.map((x, k) => (k === i ? `part ${k + 1}` : `[part ${k + 1}](${x})`)).join(', ')}.`;
        out = preamble(label, others, covers) + (i < own.length ? areaBody(text) : text);
      }
      gains[names[i]] = out;
      removes.delete(names[i]);
    });
    for (const f of own) if (!names.includes(f.name)) removes.add(f.name);
    laidOut.set(base, names);
  }
  // The files that receive first, then those that only lose entries.
  const writes = { ...gains };
  for (const [name, text] of kept) if (!(name in gains) && !removes.has(name)) writes[name] = text;
  for (const [name, text] of Object.entries(writes)) if (files[name] === text) delete writes[name];
  for (const [name, text] of Object.entries(writes)) {
    const size = Buffer.byteLength(text);
    if (size > PLAYBOOK_MAX_BYTES) errors.push(`${PLAYBOOK_DIR}/${name} would be ${Math.round(size / 1024)} KB, over ${PLAYBOOK_MAX_BYTES / 1024} KB: an entry that big is to be cut down first`);
  }
  if (errors.length) return { ...none, errors };
  const after = { ...files };
  for (const name of removes) delete after[name];
  Object.assign(after, writes);
  tamper?.(after);
  // The proof: every entry the files had is there after, the same text, as many times, but for the ones skipped.
  const want = entryCounts(order.map((n) => files[n]));
  for (const k of skipped) {
    const text = staying.get(k.title).find((x) => x.base === k.to).text;
    want.set(text, want.get(text) - 1);
  }
  if (!sameCounts(new Map([...want].filter(([, v]) => v > 0)), entryCounts(Object.values(after)))) throw new Error('The regroup would change, lose or add an entry: nothing written.');
  // The index: each file in its place, an area's parts where its first one was, the new areas at the end.
  const listed = [];
  const done = new Set();
  for (const f of info) {
    if (from.has(f.base) || done.has(f.base)) continue;
    done.add(f.base);
    listed.push(...(laidOut.get(f.base) ?? info.filter((x) => x.base === f.base).map((x) => x.name)));
  }
  for (const base of Object.keys(made)) if (laidOut.has(base) && !done.has(base)) listed.push(...laidOut.get(base));
  const head = index.slice(0, headingStarts(index, [2])[0] ?? 0);
  const next = writeIndex(head || INDEX_HEAD, listed.map((name) => ({ label: areaLabel(after[name], name.replace(/\.md$/, '')), file: `troubleshooting/${name}`, text: after[name] })));
  // The files the parts of an area replace go before the release files: a run cut short between them
  // leaves a release file, whose entries a run again finds in their area, never an area's old file beside
  // its parts (the review of 2026-12-05).
  const going = new Set(sources.map((f) => f.name));
  return {
    index: next, writes, removes: [...[...removes].filter((n) => !going.has(n)), ...[...removes].filter((n) => going.has(n))].filter((n) => n in files),
    moved: moving.map(({ title, from: f, to }) => ({ title, from: f, to })), skipped, errors,
  };
}

// ---- docs/architecture-map.md ---------------------------------------------------

export const MAP = 'docs/architecture-map.md';
export const MAP_DIR = 'docs/architecture-map';
/** An index heading that names a section's file (src/orchestrator/diagnostics/playbook.ts reads the same). */
const MAP_LINK = /^## \[(.*)\]\((architecture-map\/[A-Za-z0-9._-]+\.md)\)[ \t]*\r?$/gm;
/**
 * What the index says of itself, at its foot: below the links, where the
 * search, which reads the index's head, does not read it, so the head is the
 * map's own and the lines a search finds are the ones it found in the one file.
 */
export const MAP_INDEX_NOTE = `---

The sections above are each a file in \`docs/architecture-map/\`, a file per part of Hatchabot: search those files, or read the one you need. A new section is a new file there; \`node scripts/docs-archive.mjs map\` adds its link above.
`;
export const mapIndexAreas = (index) => [...index.matchAll(MAP_LINK)].map((m) => ({ label: m[1], file: m[2] }));
const mapLabel = (text, fallback) => /^# Architecture map: (.+)$/m.exec(text)?.[1]?.trim() ?? fallback;
const mapPreamble = (label) => `# Architecture map: ${label}\n\nPart of the architecture map: [docs/architecture-map.md](../architecture-map.md) says how to read it and lists every section's file.\n\n`;
/** The index of a split map: its head, a link to each section's file, then MAP_INDEX_NOTE. */
export const writeMapIndex = (head, areas) => `${ends(head)}\n\n${areas.map(({ label, file }) => `## [${label}](${file})\n`).join('\n')}\n${MAP_INDEX_NOTE}`;

/**
 * docs/architecture-map.md as one file → an index and a file per `## `
 * section, named for it, in docs/architecture-map/ (HB-1632: 260 KB, half of
 * it in one read). The index is the head the file had, the sections' links,
 * and a note saying where they are; each file is the section word for word
 * under a preamble. Proof, or nothing is written: the head, then the files'
 * sections joined as the readers join them (joinPlaybook), are the file,
 * byte for byte. `tamper`, for tests only, changes the files before the
 * proof looks at them. Returns { index, files: [{ name, text }] }.
 */
export function splitMap(text, { tamper } = {}) {
  const first = headingStarts(text, [2])[0];
  if (first === undefined) throw new Error(`${MAP} has no "## " section to make a file of.`);
  const head = text.slice(0, first);
  const sections = cutAtHeadings(text.slice(first), [2]).slice(1);
  const files = [];
  const taken = new Set();
  for (const section of sections) {
    const heading = section.slice(3, section.indexOf('\n')).trim();
    let base = slug(heading.replace(/['’]/g, '')) || 'section';
    while (taken.has(base)) base = `${base}-x`;
    taken.add(base);
    files.push({ name: `${base}.md`, label: heading, text: `${mapPreamble(heading)}${keptBody(section)}` });
  }
  for (const f of files) if (Buffer.byteLength(f.text) > PLAYBOOK_MAX_BYTES) throw new Error(`The map's section "${f.label}" is over ${PLAYBOOK_MAX_BYTES / 1024} KB: cut it in two sections first.`);
  tamper?.(files);
  if (head + joinPlaybook(files.map((f) => areaBody(f.text))) !== text) throw new Error('The split would change the map: nothing written.');
  const index = writeMapIndex(head, files.map((f) => ({ label: f.label, file: `architecture-map/${f.name}` })));
  return { index, files: files.map(({ name, text: t }) => ({ name, text: t })) };
}

/**
 * A split map again: the index's links written from the section files
 * (files: { name: text }), in the index's order, a file it does not name yet
 * at the end, each labelled by its file's title. Errors: a section written in
 * the index itself, a file it names that is not there, a file past
 * PLAYBOOK_MAX_BYTES.
 */
export function refreshMap(index, files) {
  const errors = [];
  const named = mapIndexAreas(index);
  const links = new Set(named.map((a) => a.file));
  const written = [...index.matchAll(/^## (.*)$/gm)].filter((m) => !/^\[.*\]\(architecture-map\/[A-Za-z0-9._-]+\.md\)\s*$/.test(m[1]));
  if (written.length) errors.push(`${MAP} is the index: a section written there ("## ${written[0][1].trim()}") goes in a file of ${MAP_DIR}/.`);
  const order = named.map((a) => a.file.replace(/^architecture-map\//, ''));
  for (const name of order) if (!(name in files)) errors.push(`${MAP} names architecture-map/${name}, which is not there.`);
  for (const name of Object.keys(files).sort()) if (!order.includes(name)) order.push(name);
  for (const [name, text] of Object.entries(files)) {
    const size = Buffer.byteLength(text);
    if (size > PLAYBOOK_MAX_BYTES) errors.push(`${MAP_DIR}/${name} is ${Math.round(size / 1024)} KB, over ${PLAYBOOK_MAX_BYTES / 1024} KB: cut it into two sections, each a file with its "# Architecture map: <section>" title, and run this again.`);
  }
  const head = index.slice(0, headingStarts(index, [2])[0] ?? 0);
  const next = writeMapIndex(head, order.filter((n) => n in files).map((name) => ({
    label: mapLabel(files[name], named.find((a) => a.file === `architecture-map/${name}`)?.label ?? name.replace(/\.md$/, '')),
    file: `architecture-map/${name}`,
  })));
  return { index: links.size || Object.keys(files).length ? next : index, errors };
}

// ---- the command -------------------------------------------------------------

const read = (p) => (existsSync(p) ? readFileSync(p, 'utf8') : undefined);

/**
 * A first split, its files { name: text } already in its folder or not: the
 * ones a run cut short (files written, index not) left are the split's own,
 * word for word, so it finishes, writing the rest of them and the index;
 * any other file there is an error, and nothing is written.
 */
function finishSplit(r, there, { what, holds, dir, family }) {
  const want = Object.fromEntries(r.files.map((f) => [f.name, f.text]));
  const odd = Object.keys(there).filter((n) => want[n] !== there[n]).sort();
  if (odd.length) {
    return { error: `${what} still holds its ${holds}, and ${dir}/ has ${odd.length} file(s) its split would not write as they are (${odd.slice(0, 3).join(', ')}${odd.length > 3 ? ', …' : ''}): a split cut short, then changed? Delete ${dir}/ and run node scripts/docs-archive.mjs ${family} again.` };
  }
  return { files: r.files.filter((f) => !(f.name in there)), finished: Object.keys(there).length > 0 };
}

export const FAMILIES = ['backlog', 'changelog', 'regroup', 'playbook', 'map'];

/** What each family would write and delete: { writes: { path: text }, removes: [paths], said: [lines], errors: [lines] }. */
export function plan(root, which = FAMILIES) {
  const writes = {};
  const removes = [];
  const said = [];
  const errors = [];
  // The playbook's files as the steps before this one leave them: the regroup's, then the index's refresh.
  const dir = join(root, PLAYBOOK_DIR);
  let index = read(join(root, PLAYBOOK));
  let files = Object.fromEntries((existsSync(dir) ? readdirSync(dir) : []).filter((n) => n.endsWith('.md')).map((n) => [n, readFileSync(join(dir, n), 'utf8')]));
  if (which.includes('backlog')) {
    const backlog = read(join(root, BACKLOG));
    if (backlog === undefined) said.push(`${BACKLOG}: none here`);
    else {
      const r = archiveBacklog(backlog, read(join(root, BACKLOG_ARCHIVE)));
      if (r.moved.length || r.back.length) {
        writes[BACKLOG] = r.backlog;
        writes[BACKLOG_ARCHIVE] = r.archive;
      }
      said.push(`${BACKLOG}: ${r.moved.length} finished item(s) to ${BACKLOG_ARCHIVE}${r.moved.length ? ` (${r.moved[0]} … ${r.moved.at(-1)})` : ''}`);
      if (r.back.length) said.push(`${BACKLOG}: ${r.back.length} item(s) back from ${BACKLOG_ARCHIVE}, with work left: ${r.back.join(', ')}`);
      const twice = duplicateIds({ [BACKLOG]: r.backlog, [BACKLOG_ARCHIVE]: r.archive ?? '' });
      if (twice.length) errors.push(`Ids in both files: ${twice.join('; ')}`);
    }
  }
  if (which.includes('changelog')) {
    const changelog = read(join(root, CHANGELOG));
    if (changelog === undefined) said.push(`${CHANGELOG}: none here`);
    else {
      const dir = join(root, CHANGELOG_DIR);
      const archives = Object.fromEntries((existsSync(dir) ? readdirSync(dir) : []).filter((n) => n.endsWith('.md')).map((n) => [n, readFileSync(join(dir, n), 'utf8')]));
      const r = archiveChangelog(changelog, archives);
      if (r.changelog !== changelog) writes[CHANGELOG] = r.changelog;
      for (const [n, t] of Object.entries(r.archives)) if (archives[n] !== t) writes[`${CHANGELOG_DIR}/${n}`] = t;
      said.push(`${CHANGELOG}: ${r.moved.length} version(s) to ${CHANGELOG_DIR}/${r.moved.length ? ` (${r.moved[0]} … ${r.moved.at(-1)})` : ''}`);
    }
  }
  if (which.includes('regroup')) {
    const mapping = read(join(root, PLAYBOOK_AREAS));
    if (index === undefined || mapping === undefined) said.push(`${PLAYBOOK}: ${index === undefined ? 'none here' : `no ${PLAYBOOK_AREAS} here`}, nothing to regroup`);
    else {
      try {
        const r = regroupPlaybook(index, files, JSON.parse(mapping));
        errors.push(...r.errors);
        if (!r.errors.length && (r.moved.length || r.removes.length)) {
          // The area files (those that receive first), then the index; the files that go only after all of them.
          for (const [n, t] of Object.entries(r.writes)) writes[`${PLAYBOOK_DIR}/${n}`] = t;
          for (const n of r.removes) removes.push(`${PLAYBOOK_DIR}/${n}`);
          if (r.index !== index) writes[PLAYBOOK] = r.index;
          files = { ...files, ...r.writes };
          for (const n of r.removes) delete files[n];
          index = r.index;
        }
        const to = new Set(r.moved.map((m) => m.to));
        if (!r.errors.length) said.push(r.moved.length || r.removes.length
          ? `${PLAYBOOK}: ${r.moved.length} entries into ${to.size} area(s), as ${PLAYBOOK_AREAS} says${r.removes.length ? `; ${r.removes.length} file(s) go` : ''}${
            r.skipped.length ? `; ${r.skipped.length} already in their area (a run cut short?), not copied again` : ''}`
          : `${PLAYBOOK}: no file ${PLAYBOOK_AREAS} empties is left; nothing to regroup`);
      } catch (e) { errors.push(String(e.message)); }
    }
  }
  if (which.includes('playbook')) {
    if (index === undefined) said.push(`${PLAYBOOK}: none here`);
    else if (!indexAreas(index).length) {
      try {
        const r = splitPlaybook(index);
        const done = finishSplit(r, files, { what: PLAYBOOK, holds: 'entries', dir: PLAYBOOK_DIR, family: 'playbook' });
        if (done.error) errors.push(done.error);
        else {
          // The area files before the index that replaces the one file: a run cut short loses nothing.
          for (const f of done.files) writes[`${PLAYBOOK_DIR}/${f.name}`] = f.text;
          writes[PLAYBOOK] = r.index;
          said.push(`${PLAYBOOK}: ${playbookBlocks(index).length} entries into ${r.files.length} area files in ${PLAYBOOK_DIR}/; the file is their index${done.finished ? ' (a split cut short, finished)' : ''}`);
        }
      } catch (e) { errors.push(String(e.message)); }
    } else {
      const r = refreshPlaybook(index, files);
      errors.push(...r.errors);
      if (r.index !== index) writes[PLAYBOOK] = r.index;
      said.push(`${PLAYBOOK}: split; the index's list of areas ${r.index === index ? 'is up to date' : 'written again'}`);
    }
  }
  if (which.includes('map')) {
    const map = read(join(root, MAP));
    const mapDir = join(root, MAP_DIR);
    const sections = Object.fromEntries((existsSync(mapDir) ? readdirSync(mapDir) : []).filter((n) => n.endsWith('.md')).map((n) => [n, readFileSync(join(mapDir, n), 'utf8')]));
    if (map === undefined) said.push(`${MAP}: none here`);
    else if (!mapIndexAreas(map).length) {
      try {
        const r = splitMap(map);
        const done = finishSplit(r, sections, { what: MAP, holds: 'sections', dir: MAP_DIR, family: 'map' });
        if (done.error) errors.push(done.error);
        else {
          // The section files before the index that replaces the one file: a run cut short loses nothing.
          for (const f of done.files) writes[`${MAP_DIR}/${f.name}`] = f.text;
          writes[MAP] = r.index;
          said.push(`${MAP}: ${r.files.length} sections into files of ${MAP_DIR}/; the file is their index${done.finished ? ' (a split cut short, finished)' : ''}`);
        }
      } catch (e) { errors.push(String(e.message)); }
    } else {
      const r = refreshMap(map, sections);
      errors.push(...r.errors);
      if (r.index !== map) writes[MAP] = r.index;
      said.push(`${MAP}: split; the index's links ${r.index === map ? 'are up to date' : 'written again'}`);
    }
  }
  return { writes, removes, said, errors };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = process.argv.slice(2);
  const rootAt = args.indexOf('--root');
  const root = rootAt >= 0 ? resolve(args[rootAt + 1] ?? '') : join(dirname(fileURLToPath(import.meta.url)), '..');
  const names = args.filter((a, i) => !a.startsWith('--') && (rootAt < 0 || i !== rootAt + 1));
  const bad = names.filter((n) => !FAMILIES.includes(n));
  if (bad.length || (rootAt >= 0 && !args[rootAt + 1])) {
    console.error('Usage: node scripts/docs-archive.mjs [backlog] [changelog] [regroup] [playbook] [map] [--check] [--root <dir>]');
    process.exit(2);
  }
  const check = args.includes('--check');
  const { writes, removes, said, errors } = plan(root, names.length ? names : undefined);
  for (const line of said) console.log(line);
  if (errors.length) {
    for (const e of errors) console.error(`✗ ${e}`);
    process.exit(2);
  }
  const paths = Object.keys(writes);
  if (check) {
    if (paths.length || removes.length) {
      console.log(`Due: ${[...paths, ...removes.map((p) => `${p} (goes)`)].join(', ')} (run without --check to write them).`);
      process.exit(1);
    }
    console.log('Nothing is due.');
  } else {
    for (const p of paths) {
      mkdirSync(dirname(join(root, p)), { recursive: true });
      writeFileSync(join(root, p), writes[p]);
    }
    for (const p of removes) rmSync(join(root, p));
    console.log(paths.length || removes.length ? `Wrote ${paths.length} file(s)${removes.length ? `, deleted ${removes.length}` : ''}.` : 'Nothing to write.');
  }
}

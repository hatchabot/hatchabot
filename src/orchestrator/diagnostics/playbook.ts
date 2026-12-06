import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { headingStarts } from './headings.mjs';

/**
 * The troubleshooting playbook as the run-time readers see it: the known-
 * problem check and a draft's known problems (problemReport.ts), and the
 * source search, which reads it first. docs/troubleshooting.md is its entry
 * point. Since HB-1632 it is an index, and the entries are in the area files
 * it names under docs/troubleshooting/, in its order; joined (playbookText),
 * they are the one file they were cut from, each entry the same text. A file
 * that holds its entries itself (the playbook before the split, a test's) is
 * read as it is. scripts/docs-archive.mjs writes both the files and the index.
 */
export const PLAYBOOK = 'docs/troubleshooting.md';
/**
 * The architecture map's entry point (where each feature's code is). Like the
 * playbook, since HB-1632 it is an index and its sections are in the files it
 * names under docs/architecture-map/, in its order; joined (mapText), they are
 * the one file they were cut from. A map that holds its sections itself is
 * read as it is.
 */
export const ARCHITECTURE_MAP = 'docs/architecture-map.md';

/**
 * A heading of the index that names an area's file: `## [Runners](troubleshooting/runners.md)`.
 * An index with CRLF line ends reads the same: `$` in a multiline pattern stops before `\r` too.
 */
const AREA_LINK = /^## \[.*\]\((troubleshooting\/[A-Za-z0-9._-]+\.md)\)[ \t]*\r?$/gm;
/** The same for the map: `## [Runners](architecture-map/runners.md)`. */
const MAP_LINK = /^## \[.*\]\((architecture-map\/[A-Za-z0-9._-]+\.md)\)[ \t]*\r?$/gm;

/**
 * The area files an index names, kept for its version (time and size): the
 * known-problem check asks on every draft read, and only stats the files
 * until one changes.
 */
const areasCache = new Map<string, { stamp: string; areas: string[] }>();
const stampOf = (appDir: string, rel: string): string | undefined => {
  try { const st = statSync(join(appDir, rel)); return `${rel}:${st.mtimeMs}:${st.size}`; } catch { return undefined; }
};

/** The files an index (the playbook's or the map's) names, in its order; none when it holds its text itself. */
function indexedFiles(appDir: string, rel: string, link: RegExp): string[] {
  const stamp = stampOf(appDir, rel);
  if (!stamp) return [];
  const key = `${join(appDir, rel)}|${stamp}`;
  const cached = areasCache.get(rel);
  if (cached?.stamp === key) return cached.areas;
  let index: string;
  try { index = readFileSync(join(appDir, rel), 'utf8'); } catch { return []; }
  const areas = [...new Set([...index.matchAll(link)].map((m) => `docs/${m[1]}`))];
  areasCache.set(rel, { stamp: key, areas });
  return areas;
}

/** The area files the index names, in its order (repository-relative); none when the file holds its entries itself. */
export function playbookAreas(appDir: string): string[] {
  return indexedFiles(appDir, PLAYBOOK, AREA_LINK);
}

/** The map's section files its index names, in its order (repository-relative); none when it holds its sections itself. */
export function mapAreas(appDir: string): string[] {
  return indexedFiles(appDir, ARCHITECTURE_MAP, MAP_LINK);
}

/**
 * The architecture map as the one file it was: its index's head, then each
 * section file's sections joined as the playbook's are; the file itself when
 * it holds them. undefined when it cannot be read. A section file that cannot
 * be read is left out.
 */
export function mapText(appDir: string): string | undefined {
  let index: string;
  try { index = readFileSync(join(appDir, ARCHITECTURE_MAP), 'utf8'); } catch { return undefined; }
  const areas = mapAreas(appDir);
  if (!areas.length) return index;
  const bodies: string[] = [];
  for (const rel of areas) {
    try { const body = areaBody(readFileSync(join(appDir, rel), 'utf8')); bodies.push(body.endsWith('\n') ? body : `${body}\n`); } catch { /* left out */ }
  }
  const at = headingStarts(index, [2])[0];
  return `${at === undefined ? index : index.slice(0, at)}${bodies.join('\n')}`;
}

/**
 * An area file's entries: from its first `## ` or `### ` line, outside a code fence (headings.mjs, the one
 * splitter); above it is the file's own preamble, no entry's.
 */
export function areaBody(text: string): string {
  const at = headingStarts(text)[0];
  return at === undefined ? '' : text.slice(at);
}

/**
 * A stamp of the playbook's files (each one's time and size, "gone" for one
 * that is not there), to tell when it must be read again; undefined when the
 * index is not there.
 */
export function playbookStamp(appDir: string): string | undefined {
  const index = stampOf(appDir, PLAYBOOK);
  if (!index) return undefined;
  return [join(appDir, PLAYBOOK), index, ...playbookAreas(appDir).map((rel) => stampOf(appDir, rel) ?? `${rel}:gone`)].join('|');
}

/** The area files last said to be missing, so a partial checkout is logged once, not on every read. */
let missingSaid = '';

/**
 * The playbook file by file: split, each area file's entries (from its first
 * heading, ending in a newline) with its path, in the index's order; else
 * the file itself, whole, with its own. Joined by a newline, they are
 * playbookText; the path is where a reader is sent for an entry, as the
 * index lists no entry. undefined when the index cannot be read. An area
 * file that cannot be read is left out, so the checks still answer from the
 * rest, and its name is logged (once, until the files missing change): a
 * checkout without it shows in the log.
 */
export function playbookParts(appDir: string): Array<{ file: string; text: string }> | undefined {
  let index: string;
  try { index = readFileSync(join(appDir, PLAYBOOK), 'utf8'); } catch { return undefined; }
  const areas = playbookAreas(appDir);
  if (!areas.length) return [{ file: PLAYBOOK, text: index }];
  const parts: Array<{ file: string; text: string }> = [];
  const missing: string[] = [];
  for (const rel of areas) {
    let body: string;
    try { body = areaBody(readFileSync(join(appDir, rel), 'utf8')); } catch { missing.push(rel); continue; }
    parts.push({ file: rel, text: body.endsWith('\n') ? body : `${body}\n` });
  }
  const said = missing.length ? `${join(appDir, PLAYBOOK)}: ${missing.join(', ')}` : '';
  if (said && said !== missingSaid) {
    console.warn(`[playbook] ${PLAYBOOK} names area files that cannot be read, so their entries are left out of the known-problem check: ${missing.join(', ')}`);
  }
  missingSaid = said;
  return parts;
}

/**
 * The playbook's text: split, the area files' entries joined in the index's
 * order, each ending in a newline and a newline between them, as the file
 * they came from had them; else the file itself. undefined when the index
 * cannot be read (playbookParts).
 */
export function playbookText(appDir: string): string | undefined {
  return playbookParts(appDir)?.map((p) => p.text).join('\n');
}

import { createHash } from 'node:crypto';
import { DATA_SOURCES_HEADING, GOOGLE_ACCOUNTS_HEADING, INSTALL_HEADING, OPERATOR_HEADING, PEERS_HEADING, readSection, removeSection, replaceSection, SCHEDULED_RESULTS_HEADING } from '../openclaw/workspace.js';
import type { AuthorSpec } from './pendingStore.js';

/**
 * An update_definition card replaces SOUL.md or AGENTS.md whole, so it holds the file to what it was written from. It
 * replaced whatever was there when it was confirmed: a card confirmed just before it, an edit in the app or the
 * agent's own was gone, and the card still said ✅ (HB-2145).
 */

type FileName = 'SOUL.md' | 'AGENTS.md';
interface FileNow { content: string; revision?: string | null }

/**
 * AGENTS.md's sections that Hatchabot writes itself (orchestrator/files/agentsMd.ts). One it brought up to date since
 * the card was filed is nobody's edit: the card is not refused for it, and the section is written as it is now. Unless
 * the card changes that section too: they are the last ones in a file, so a line added at its end stands in one.
 */
const OWN_SECTIONS = [
  DATA_SOURCES_HEADING, '## Memory policy', '## Memory budget', OPERATOR_HEADING, GOOGLE_ACCOUNTS_HEADING,
  SCHEDULED_RESULTS_HEADING, PEERS_HEADING, INSTALL_HEADING, '## Installing tools (managed by AgentClaw)',
];
/** What an older Hatchabot's card said of a file that could not be read when it was filed. */
const UNREAD = '(current unavailable)';

const hash = (text: string): string => createHash('sha256').update(text).digest('hex');

/**
 * The marks of a file as it is: of its text, and of AGENTS.md's own sections by their headings (blank lines come and go
 * with those). A section the file's code fences make unsure is not found by its heading, and counts as text.
 */
function marks(name: FileName, text: string): Record<string, string> {
  if (name === 'SOUL.md') return { [name]: hash(text) };
  const rest = OWN_SECTIONS.reduce((t, heading) => removeSection(t, heading), text);
  return {
    [name]: hash(rest.split('\n').filter((l) => l.trim()).join('\n')),
    ...Object.fromEntries(OWN_SECTIONS.map((heading) => [heading, hash(readSection(text, heading).text)])),
  };
}

/** Approximate line-diff size: "120 → 180 lines (~64 changed)". Set-based, so
 *  it understates moves — good enough for a card whose full content the owner
 *  can read below it. */
function diffStat(before: string, after: string): string {
  const a = before.split('\n');
  const b = after.split('\n');
  const aSet = new Set(a);
  const bSet = new Set(b);
  const changed = Math.max(
    a.filter((l) => !bSet.has(l)).length,
    b.filter((l) => !aSet.has(l)).length,
  );
  return `${a.length} → ${b.length} lines (~${changed} changed)`;
}

/** What a card says of one file it replaces, and what it holds it to. */
export function filedFrom(name: FileName, next: string, now: string): { diff: string; from: Record<string, string> } {
  return { diff: `${name}: ${diffStat(now, next)}`, from: marks(name, now) };
}

/**
 * The files a confirmed card writes, each with the revision its write is held to. Throws, before anything is written,
 * when one is no longer what the card was written from. A file that says it already is not written again.
 */
export async function filesToWrite(spec: AuthorSpec, read: (name: FileName) => Promise<FileNow>): Promise<Array<{ name: FileName; text: string; revision?: string | null }>> {
  const files: Array<{ name: FileName; text: string; revision?: string | null }> = [];
  for (const [name, next] of [['SOUL.md', spec.soul], ['AGENTS.md', spec.agentsMd]] as const) {
    if (next === undefined) continue;
    const from = spec.from ?? {}, shown = spec.diff?.split(' · ').find((d) => d.startsWith(`${name}: `));
    // An older Hatchabot filed it without reading the file, and the card says so: there is nothing to hold it to.
    if (!from[name] && (!shown || shown.endsWith(UNREAD))) { files.push({ name, text: next }); continue; }
    const now = await read(name), is = marks(name, now.content), its = marks(name, next);
    if (now.content === next) continue;
    const renewed = name === 'AGENTS.md' && from[name] ? OWN_SECTIONS.filter((h) => is[h] !== from[h]) : [];
    // A card from before the marks shows the size of its change only, which almost any other change alters.
    if (from[name] ? is[name] !== from[name] || renewed.some((h) => its[h] !== from[h] && its[h] !== is[h])
      : shown !== `${name}: ${diffStat(now.content, next)}`) {
      throw new Error(`${name} has changed since this was proposed, so nothing was changed: it would have undone that. Ask the Hatchabot agent for it again, and it is written from the file as it is now.`);
    }
    let text: string = next;
    for (const heading of renewed) {
      const live = readSection(now.content, heading).text;
      text = live ? replaceSection(text, heading, live) : removeSection(text, heading);
    }
    files.push({ name, text, revision: now.revision });
  }
  return files;
}

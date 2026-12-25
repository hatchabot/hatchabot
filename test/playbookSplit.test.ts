import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { knownProblems, matchKnownProblems, searchSource } from '../src/orchestrator/diagnostics/problemReport.js';
import { ARCHITECTURE_MAP, PLAYBOOK, areaBody, mapAreas, mapText, playbookAreas, playbookText } from '../src/orchestrator/diagnostics/playbook.js';
import { entryChunks } from '../src/orchestrator/diagnostics/headings.mjs';
import { MAP_INDEX_NOTE, areaChunks, entryTitles, joinPlaybook, playbookBlocks, splitMap, splitPlaybook } from '../scripts/docs-archive.mjs';

/**
 * The playbook split into area files (HB-1632) reads as the one file it was
 * cut from: the known-problem check and a draft's known problems find the same
 * entries, scored the same, each the same text; the source search gives the
 * same lines with the same entries, in the same room, only in the area files.
 * Held on the repository's own playbook, whichever way it is laid out: the
 * other layout is made from it in a temp folder.
 */
const tmps: string[] = [];
afterAll(() => { for (const d of tmps) rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'hb-playbook-split-')); tmps.push(d); return d; };
const write = (dir: string, rel: string, text: string) => { mkdirSync(join(dir, rel, '..'), { recursive: true }); writeFileSync(join(dir, rel), text); };
/**
 * Each answer's entries without the file they are in, which is all a layout changes; and each file named is
 * one that has the entry under that title (the index, or the file it was cut from, when it holds its entries).
 */
function placed<T>(dir: string, answer: T): T {
  const bad: string[] = [];
  const strip = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(strip);
    if (!v || typeof v !== 'object') return v;
    const { file, ...rest } = v as Record<string, unknown>;
    if (typeof file === 'string' && typeof rest.title === 'string') {
      const text = readFileSync(join(dir, file), 'utf8');
      if (!text.split('\n').includes(`### ${rest.title}`)) bad.push(`${rest.title}: not in ${file}`);
    } else if ('title' in rest) bad.push(`${String(rest.title)}: no file`);
    return Object.fromEntries(Object.entries(rest).map(([k, x]) => [k, strip(x)]));
  };
  const out = strip(answer) as T;
  expect(bad).toEqual([]);
  return out;
}

/**
 * The repository's playbook laid out both ways in temp folders: split (a copy
 * of its index and area files, or, before the split, splitPlaybook's cut of
 * its one file) and as one file of the same head and entries.
 */
function layouts(budget = Infinity): { one: string; split: string; repoIsSplit: boolean } {
  const index = readFileSync(PLAYBOOK, 'utf8');
  const areas = playbookAreas(process.cwd());
  const whole = areas.length
    ? { index, files: areas.map((rel) => ({ name: rel.replace('docs/troubleshooting/', ''), text: readFileSync(rel, 'utf8') })) }
    : splitPlaybook(index);
  // With a budget: the area files, in order, while their one file stays within it (the source search skips a file
  // over its MAX_FILE, 2 MiB, which the whole playbook as one file passed in wave 13; the area files are far smaller).
  let room = budget;
  const cut = { index: whole.index, files: whole.files.filter((f) => (room -= Buffer.byteLength(f.text)) >= 0) };
  const split = tmp();
  write(split, PLAYBOOK, cut.index);
  for (const f of cut.files) write(split, `docs/troubleshooting/${f.name}`, f.text);
  const one = tmp();
  write(one, PLAYBOOK, cut.index.slice(0, cut.index.search(/^## /m)) + joinPlaybook(cut.files.map((f) => areaBody(f.text))));
  return { one, split, repoIsSplit: areas.length > 0 };
}

describe("the repository's playbook", () => {
  it('reads as its entries, every file the index names here: a reader that got the index, or part of it, would have far fewer', () => {
    for (const rel of playbookAreas(process.cwd())) expect(existsSync(rel), `${PLAYBOOK} names ${rel}`).toBe(true);
    expect(entryChunks(playbookText(process.cwd())!).length).toBeGreaterThan(1000);
  });
});

describe('the playbook in area files reads as the one file', () => {
  let one: string, split: string, repoIsSplit: boolean;
  beforeAll(() => ({ one, split, repoIsSplit } = layouts()));

  it('has every entry, the same text, in the same order', () => {
    const blocks = playbookBlocks(playbookText(one)!);
    expect(blocks.length).toBeGreaterThan(50);
    expect(playbookBlocks(playbookText(split)!)).toEqual(blocks);
    expect(playbookBlocks(playbookText(process.cwd())!)).toEqual(blocks);
    if (!repoIsSplit) expect(playbookBlocks(readFileSync(PLAYBOOK, 'utf8'))).toEqual(blocks);
    expect(playbookAreas(one)).toEqual([]);
    expect(playbookAreas(split).length).toBeGreaterThan(1);
  });

  it('check_known_problem and a draft\'s known problems find the same entries on 60 real titles, checks and quoted messages', () => {
    // 60 entries with a Check line and a quoted message, picked in the order of their titles: never by where
    // they are, which a regroup or a rebase changes (every 25th in the files' order gave 149 symptoms on main).
    const sample = playbookBlocks(playbookText(one)!)
      .map((b) => ({
        title: b.slice(4, b.indexOf('\n')),
        check: /^- \*\*Check:\*\*\s*(.*)$/m.exec(b)?.[1]?.slice(0, 400),
        quoted: /"([^"\n]{10,120})"/.exec(b)?.[1],
      }))
      .filter((e) => e.check && e.quoted)
      .sort((x, y) => (x.title < y.title ? -1 : x.title > y.title ? 1 : 0));
    const step = Math.max(1, Math.floor(sample.length / 60));
    const symptoms = sample.filter((_, i) => i % step === 0).slice(0, 60).flatMap((e) => [e.title, e.check!, `it said "${e.quoted}" this morning`]);
    expect(symptoms).toHaveLength(180);
    // One layout at a time: the check keeps one playbook indexed.
    const ask = (dir: string) => placed(dir, {
      match: symptoms.map((s) => matchKnownProblems(dir, s, 'v2.150.0')),
      known: symptoms.map((s) => knownProblems(dir, s, 5)),
    });
    const before = ask(one);
    expect(before.match.filter((r) => r.matches.length).length).toBeGreaterThan(symptoms.length / 2);
    expect(ask(split)).toEqual(before);
    if (repoIsSplit) expect(ask(process.cwd())).toEqual(before);
  }, 120_000);

  it('the source search gives the same playbook lines with their entries, the room shared by its files, from the area files', async () => {
    const pick = (r: Awaited<ReturnType<typeof searchSource>>) => r.matches.map((m) => [m.text, m.entry ?? null]);
    // Both layouts of the area files whose one file the search still reads (within 1.5 of MAX_FILE's 2 MiB).
    const { one, split } = layouts(1.5 * 1024 * 1024);
    expect(readdirSync(join(split, 'docs', 'troubleshooting')).length).toBeGreaterThan(3);
    for (const q of ['400', 'upgrade', 'rebuild', 'token', 'Fixed in', 'hatchabot doctor', 'docs/troubleshooting']) {
      const a = await searchSource(one, q);
      const b = await searchSource(split, q);
      expect(pick(b), q).toEqual(pick(a));
      expect(b.matches.every((m) => m.path === PLAYBOOK || m.path.startsWith('docs/troubleshooting/')), q).toBe(true);
      // Under the index: the whole playbook, as under the one file; the index's list of areas never.
      expect(pick(await searchSource(split, q, PLAYBOOK)), q).toEqual(pick(await searchSource(one, q, PLAYBOOK)));
    }
    // A title is found once, on its entry's own line.
    const title = playbookBlocks(playbookText(one)!)[7]!.split('\n')[0]!.slice(4);
    const found = await searchSource(split, title);
    expect(found.matches.filter((m) => m.text === `### ${title}`).map((m) => [m.path.startsWith('docs/troubleshooting/'), m.entry])).toEqual([[true, title]]);
  });
});

describe('an index and its area files', () => {
  const entry = (title: string, words: string) => `### ${title}\n- **Check:** ${words}\n- **Fixed in:** \`v2.150.0\`\n\n`;
  const area = (label: string, body: string) => `# Troubleshooting: ${label}\n\nPart of the playbook: [docs/troubleshooting.md](../troubleshooting.md). "steam valve stuck open" here is no entry's.\n\n${body}`;
  // As docs-archive.mjs writes it: each area's link and what it covers (here in words the search must not find there).
  const INDEX = '# Troubleshooting\n\nThe entries are in docs/troubleshooting/.\n\n## [Kitchen](troubleshooting/kitchen.md)\n\nCovers: the kettle timer, as when it says "steam valve stuck open".\n\n'
    + '## [Garden](troubleshooting/garden.md)\n\nCovers: the garden lights, and "photocell reading out of range".\n\n[a link that is not an area](troubleshooting/notes.md)\n';
  let app: string;
  beforeAll(() => {
    app = tmp();
    write(app, PLAYBOOK, INDEX);
    write(app, 'docs/troubleshooting/kitchen.md', area('Kitchen', `## Kitchen\n\n${entry('The kettle timer says "steam valve stuck open"', 'the kettle timer stops')}`));
    write(app, 'docs/troubleshooting/garden.md', area('Garden', entry('The garden lights say "photocell reading out of range"', 'the lights stay on all day')));
    write(app, 'docs/troubleshooting/notes.md', area('Notes', entry('Not an area of the index', 'never read')));
  });

  it('reads the files the index names, in its order, each from its first heading', () => {
    expect(playbookAreas(app)).toEqual(['docs/troubleshooting/kitchen.md', 'docs/troubleshooting/garden.md']);
    expect(playbookText(app)).toBe(`## Kitchen\n\n${entry('The kettle timer says "steam valve stuck open"', 'the kettle timer stops')}\n${entry('The garden lights say "photocell reading out of range"', 'the lights stay on all day')}`);
    expect(matchKnownProblems(app, 'it said "photocell reading out of range" tonight', 'v2.140.0').matches.map((m) => [m.title, m.fixedIn, m.fixedInNewerRelease]))
      .toEqual([['The garden lights say "photocell reading out of range"', 'v2.150.0', true]]);
    // Each with the file it is in: the index lists no entry, so that is where a reader is sent.
    expect(knownProblems(app, 'the log said "steam valve stuck open" twice')).toEqual([{ title: 'The kettle timer says "steam valve stuck open"', fixedIn: 'v2.150.0', file: 'docs/troubleshooting/kitchen.md' }]);
    expect(matchKnownProblems(app, 'it said "photocell reading out of range" tonight', 'v2.140.0').matches.map((m) => m.file)).toEqual(['docs/troubleshooting/garden.md']);
    expect(matchKnownProblems(app, 'it said "never read" today', 'v2.140.0').matches).toEqual([]);
  });

  it('reads an area file again when it changes, and not before', () => {
    const file = join(app, 'docs/troubleshooting/garden.md');
    const text = (quote: string) => area('Garden', entry(`The garden lights say "${quote}"`, 'the lights stay on all day'));
    const at = 1_790_000_000;
    writeFileSync(file, text('photocell reading way too high'));
    utimesSync(file, at, at);
    expect(knownProblems(app, 'it said "photocell reading way too high" tonight').map((k) => k.title)).toEqual(['The garden lights say "photocell reading way too high"']);
    // The same size and time: the same version of the file, as far as the cache can tell.
    writeFileSync(file, text('photocell reading way too lows'));
    utimesSync(file, at, at);
    expect(knownProblems(app, 'it said "photocell reading way too lows" tonight')).toEqual([]);
    writeFileSync(file, text('photocell reading out of range'));
    expect(knownProblems(app, 'it said "photocell reading out of range" tonight').map((k) => k.title)).toEqual(['The garden lights say "photocell reading out of range"']);
  });

  it('the search reads the index\'s head and then the area files as one part of the pack: no preamble, nor the index\'s list of areas', async () => {
    const hit = await searchSource(app, 'steam valve stuck open');
    expect(hit.matches.map((m) => [m.path, m.line, m.entry ?? null])).toEqual([
      ['docs/troubleshooting/kitchen.md', 7, 'The kettle timer says "steam valve stuck open"'],
      ['docs/troubleshooting/notes.md', 3, null],
    ]);
    // The room: the entries by playbookOrder (both titles have "the", both fixed in v2.150.0: "The garden…"
    // before "The kettle…"), not the first in the files, a line of each before a second of either, then the
    // index's head, which is in no entry (HB-1632).
    const shared = async (room: number) => (await searchSource(app, 'the', undefined, 40, room)).matches
      .filter((m) => m.path !== 'docs/troubleshooting/notes.md').map((m) => [m.path, m.entry ?? null]);
    expect(await shared(2)).toEqual([['docs/troubleshooting/garden.md', 'The garden lights say "photocell reading out of range"'], ['docs/troubleshooting/kitchen.md', 'The kettle timer says "steam valve stuck open"']]);
    expect(await shared(15)).toEqual([
      ['docs/troubleshooting/garden.md', 'The garden lights say "photocell reading out of range"'], ['docs/troubleshooting/garden.md', 'The garden lights say "photocell reading out of range"'],
      ['docs/troubleshooting/kitchen.md', 'The kettle timer says "steam valve stuck open"'], ['docs/troubleshooting/kitchen.md', 'The kettle timer says "steam valve stuck open"'],
      ['docs/troubleshooting.md', null],
    ]);
    expect((await searchSource(app, 'entries are in', 'docs/troubleshooting/')).matches).toEqual([]);
  });

  it('an index and area files with CRLF line ends read as the same entries', () => {
    const crlf = tmp();
    const lf = playbookText(app)!;
    write(crlf, PLAYBOOK, INDEX.replace(/\n/g, '\r\n'));
    for (const name of ['kitchen.md', 'garden.md']) write(crlf, `docs/troubleshooting/${name}`, readFileSync(join(app, 'docs/troubleshooting', name), 'utf8').replace(/\n/g, '\r\n'));
    expect(playbookAreas(crlf)).toEqual(['docs/troubleshooting/kitchen.md', 'docs/troubleshooting/garden.md']);
    expect(playbookText(crlf)!.replace(/\r/g, '')).toBe(lf);
    expect(knownProblems(crlf, 'the log said "steam valve stuck open" twice').map((k) => k.title)).toEqual(['The kettle timer says "steam valve stuck open"']);
  });

  it('an area file the index names that is not there: the rest is read, and its name is logged once', () => {
    const part = tmp();
    write(part, PLAYBOOK, INDEX);
    write(part, 'docs/troubleshooting/garden.md', readFileSync(join(app, 'docs/troubleshooting/garden.md'), 'utf8'));
    const whole = playbookText(app)!;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(playbookText(part)).toBe(whole.slice(whole.indexOf('### The garden')));
      expect(playbookText(part)).toContain('photocell');
      expect(warn.mock.calls.map((c) => String(c[0]))).toEqual([expect.stringMatching(/^\[playbook\] .*: docs\/troubleshooting\/kitchen\.md$/)]);
      expect(matchKnownProblems(part, 'it said "photocell reading out of range" tonight', 'v2.140.0').matches).toHaveLength(1);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('equal scores go by the newest fix, then by title, never by where an entry is (HB-1632)', () => {
  const entry = (title: string, fixedIn: string, words: string) =>
    `### ${title}\n- **Check:** ${words}\n- **Cause:** the porch relay.\n- **Fix:** upgrade.\n- **Fixed in:** ${fixedIn}\n- **Code:** \`src/garden/lights.ts\`\n\n`;
  const DUSK = entry('The porch light blinks twice at dusk', '`v2.150.0`', 'the log says "porch relay chatter detected" and "dusk sensor out of range"');
  const DAWN = entry('The porch light blinks twice at dawn', '`v2.160.0`', 'the log says "porch relay chatter detected" at dawn, unlike at dusk');
  const NIGHT = entry('The porch light blinks twice at night', '`v2.160.0`', 'the log says "porch relay chatter detected" at night');
  const NOON = entry('The porch light blinks twice at noon', '—', 'the log says "porch relay chatter detected" at noon');
  const area = (label: string, body: string) => `# Troubleshooting: ${label}\n\nPart of the playbook.\n\n## ${label}\n\n${body}`;
  /** An index naming its area files in this order, each with these entries. */
  const layout = (files: Array<[string, string[]]>) => {
    const dir = tmp();
    write(dir, PLAYBOOK, `# Troubleshooting\n\nThe entries are in docs/troubleshooting/.\n\n${files.map(([name]) => `## [${name}](troubleshooting/${name}.md)\n`).join('\n')}`);
    for (const [name, entries] of files) write(dir, `docs/troubleshooting/${name}.md`, area(name, entries.join('')).replace(/\n+$/, '\n'));
    return dir;
  };
  const SYMPTOM = 'it said "porch relay chatter detected" this morning';
  let one: string, other: string;
  beforeAll(() => {
    one = layout([['kitchen', [DUSK, NOON]], ['garden', [DAWN, NIGHT]]]);
    // The same entries, each in another file, the files in another order.
    other = layout([['garden', [NIGHT]], ['kitchen', [NOON, DAWN]], ['porch', [DUSK]]]);
  });

  // An entry with no release (a setting, the machine) is as new as the newest: "at noon" goes by its title
  // among the v2.160.0 ones, never after every release (the review of 2026-12-05).
  const ORDER = ['The porch light blinks twice at dawn', 'The porch light blinks twice at night', 'The porch light blinks twice at noon', 'The porch light blinks twice at dusk'];

  it('check_known_problem: the newest fix first, an entry with no release as new as the newest, then by title', () => {
    const r = matchKnownProblems(one, SYMPTOM, 'v2.140.0', 10).matches;
    expect(new Set(r.map((m) => m.score)).size).toBe(1);
    expect(r.map((m) => m.title)).toEqual(ORDER);
    expect(r.map((m) => m.fixedIn ?? null)).toEqual(['v2.160.0', 'v2.160.0', null, 'v2.150.0']);
    // A better score still comes first, however old.
    expect(matchKnownProblems(one, `${SYMPTOM}, then "dusk sensor out of range"`, 'v2.140.0').matches[0]!.title).toBe('The porch light blinks twice at dusk');
  });

  it("a draft's known problems: the most quoted text in common first, then the newest fix, then by title", () => {
    expect(knownProblems(one, SYMPTOM, 10).map((k) => k.title)).toEqual(ORDER);
    expect(knownProblems(one, `${SYMPTOM}, then "dusk sensor out of range"`).map((k) => k.title))
      .toEqual(['The porch light blinks twice at dusk', 'The porch light blinks twice at dawn', 'The porch light blinks twice at night']);
  });

  it('the search: an entry whose title has the words first, then the newest fix, then by title', async () => {
    const entries = async (dir: string, q: string) => (await searchSource(dir, q)).matches.map((m) => m.entry ?? null);
    expect(await entries(one, 'porch relay chatter')).toEqual(ORDER);
    expect(await entries(one, 'at dusk')).toEqual(['The porch light blinks twice at dusk', 'The porch light blinks twice at dawn']);
  });

  it("the search: a line of each entry before a second of any, and a word of an area's name takes no room from them", async () => {
    const dir = layout([['porch-lights', [DUSK, DAWN]], ['porch-steps', [NOON]]]);
    const lines = async (room: number) => (await searchSource(dir, 'porch', 'docs/troubleshooting/', 40, room)).matches.map((m) => [m.text, m.entry ?? null]);
    // Each entry has "porch" on three lines: a room of 3 shows the three entries, not one entry's three lines.
    expect((await lines(3)).map(([, e]) => e)).toEqual(ORDER.filter((t) => !t.endsWith('night')));
    // A room of 5: a second line of the first two; each entry's lines together, in their order.
    expect((await lines(5)).map(([t, e]) => [t!.slice(0, 7), e])).toEqual([
      ['### The', ORDER[0]], ['- **Che', ORDER[0]], ['### The', ORDER[2]], ['- **Che', ORDER[2]], ['### The', ORDER[3]],
    ]);
    const all = await lines(15);
    expect(all.slice(-2)).toEqual([['## porch-lights', null], ['## porch-steps', null]]);
    expect(all).toHaveLength(11);
    expect(all.slice(0, -2).every(([, e]) => e !== null)).toBe(true);
  });

  it("a draft's known problems: a message the entry's own title quotes counts again, and the length of the text in common, not the number of phrases", () => {
    const TITLED = entry('The porch light says "porch relay chatter detected"', '`v2.140.0`', 'the relay chatters at dusk');
    const SHORTS = entry('The lamp hums twice', '`v2.170.0`', 'the log says "lamp hums now" and "bulb is dim"');
    const LONG = entry('The lamp hums all night', '`v2.140.0`', 'the log says "lamp hums all night long at the porch"');
    const dir = layout([['porch', [DAWN, NIGHT, TITLED]], ['lamps', [SHORTS, LONG]]]);
    // The phrase is in all three; in TITLED's title too, so it comes first though it is the oldest.
    expect(knownProblems(dir, SYMPTOM, 3).map((k) => k.title)).toEqual(['The porch light says "porch relay chatter detected"', ORDER[0], ORDER[1]]);
    // Two short phrases in common (24 characters) against one long one (35): the long one first, though older.
    expect(knownProblems(dir, 'it said "lamp hums now", "bulb is dim" and "lamp hums all night long at the porch"', 3).map((k) => k.title))
      .toEqual(['The lamp hums all night', 'The lamp hums twice']);
  });

  it('moving entries to other files, in another order, changes no answer', async () => {
    const ask = async (dir: string) => {
      const search: Array<Array<[string, string | null]>> = [];
      // One at a time: a caller has two searches at once at most.
      for (const [q, room] of [['porch relay chatter', 15], ['blinks twice', 2], ['at dusk', 15], ['Fixed in', 3]] as const) {
        search.push((await searchSource(dir, q, undefined, 40, room)).matches.map((m) => [m.text, m.entry ?? null]));
      }
      return placed(dir, {
        match: [SYMPTOM, `${SYMPTOM}, then "dusk sensor out of range"`, 'the porch light blinks twice'].map((s) => matchKnownProblems(dir, s, 'v2.140.0', 10)),
        known: [SYMPTOM, 'the log said "dusk sensor out of range"'].map((s) => knownProblems(dir, s, 10)),
        search,
      });
    };
    const a = await ask(one);
    expect(a.match[0]!.matches).toHaveLength(4);
    // An entry's text ends at the next area's heading: the one that followed it is not part of it.
    expect(a.match[0]!.matches.filter((m) => /^## /m.test(m.text))).toEqual([]);
    expect(await ask(other)).toEqual(a);
  });
});

// One splitter for every reader (headings.mjs, the review of 2026-12-05): the regroup cut entries only at
// headings outside code fences, while the checks and the search cut at every "## " and "### " line, so an
// entry quoting a log with headings in it was one entry to the regroup and three to the readers.
describe('an entry quoting headings in a code fence is one entry to every reader (HB-1632)', () => {
  const FENCED = '### The kettle prints its boil log\n- **Check:** the log says "kettle boil log printed twice":\n\n  ```\n## Boil 1\n### Step 2 of the boil\n  ```\n\n'
    + '  ~~~\n### Step 3 of the boil\n~~~\n- **Cause:** the kettle repeats its log.\n- **Fix:** upgrade.\n- **Fixed in:** `v2.150.0`\n- **Code:** `src/kitchen/kettle.ts`\n\n';
  const NEXT = '### The kettle timer says "steam valve stuck open"\n- **Check:** the kettle timer stops.\n- **Fix:** upgrade.\n- **Fixed in:** `v2.140.0`\n';
  const TITLES = ['The kettle prints its boil log', 'The kettle timer says "steam valve stuck open"'];
  let dir: string;
  beforeAll(() => {
    dir = tmp();
    write(dir, PLAYBOOK, '# Troubleshooting\n\nThe entries are in docs/troubleshooting/.\n\n## [Kitchen](troubleshooting/kitchen.md)\n');
    write(dir, 'docs/troubleshooting/kitchen.md', `# Troubleshooting: Kitchen\n\nPart of the playbook.\n\n## Kitchen\n\n${FENCED}${NEXT}`);
  });

  it('the splitter, the scripts and the checks: two entries, the first with its fences and the lines after them', () => {
    const text = playbookText(dir)!;
    expect(entryChunks(text).map((c) => c.split('\n')[0]!.slice(4))).toEqual(TITLES);
    expect(entryTitles(text)).toEqual(TITLES);
    expect(playbookBlocks(text)).toHaveLength(2);
    expect(areaChunks(readFileSync(join(dir, 'docs/troubleshooting/kitchen.md'), 'utf8')).chunks.map((c) => c.split('\n')[0])).toEqual(['## Kitchen', ...TITLES.map((t) => `### ${t}`)]);
    const m = matchKnownProblems(dir, 'it said "kettle boil log printed twice" this morning', 'v2.140.0').matches;
    expect(m.map((x) => x.title)).toEqual([TITLES[0]]);
    expect(m[0]!.text).toContain('### Step 2 of the boil');
    expect(m[0]!.text).toContain('- **Code:** `src/kitchen/kettle.ts`');
    expect(m[0]!.fixedIn).toBe('v2.150.0');
    // A heading quoted in the fence is no entry of its own: a draft quoting it finds the entry that quotes it.
    expect(knownProblems(dir, 'the log said "Step 2 of the boil" again').map((k) => k.title)).toEqual([TITLES[0]]);
    expect(knownProblems(dir, 'the log said "Step 3 of the boil" again').map((k) => k.title)).toEqual([TITLES[0]]);
  });

  it("the search: a line in the fence, or after it, is the entry's that quotes it", async () => {
    const entryOf = async (q: string) => (await searchSource(dir, q, 'docs/troubleshooting/')).matches.map((x) => [x.text, x.entry ?? null]);
    expect(await entryOf('Step 2 of the boil')).toEqual([['### Step 2 of the boil', TITLES[0]]]);
    expect(await entryOf('Boil 1')).toEqual([['## Boil 1', TITLES[0]]]);
    expect(await entryOf('repeats its log')).toEqual([['- **Cause:** the kettle repeats its log.', TITLES[0]]]);
    expect((await entryOf('upgrade')).map(([, e]) => e)).toEqual(TITLES);
  });
});

describe('the architecture map in section files reads as the one file (HB-1632)', () => {
  const MAP = '# Architecture map\n\nWhere the code for each part lives: search for the function named.\n\n'
    + '## Garden lights\n\n- `src/garden/lights.ts` — `photocell`: the dusk sensor of the garden.\n- `src/garden/timer.ts` — `tick`: the garden timer.\n\n'
    + '## Kitchen\n\n- `src/kitchen/kettle.ts` — `boil`: the kettle\'s garden-hose valve.\n';
  const PLAYBOOK_TEXT = '# Troubleshooting\n\n## Garden\n\n### The garden lights blink\n- **Fixed in:** `v2.150.0`\n';
  let whole: string, split: string;
  beforeAll(() => {
    whole = tmp();
    write(whole, ARCHITECTURE_MAP, MAP);
    write(whole, PLAYBOOK, PLAYBOOK_TEXT);
    split = tmp();
    write(split, PLAYBOOK, PLAYBOOK_TEXT);
    const r = splitMap(MAP);
    write(split, ARCHITECTURE_MAP, r.index);
    for (const f of r.files) write(split, `docs/architecture-map/${f.name}`, f.text);
  });

  it('reads the section files the index names, in its order: with the index\'s head, the file it was cut from', () => {
    expect(mapAreas(whole)).toEqual([]);
    expect(mapText(whole)).toBe(MAP);
    expect(mapAreas(split)).toEqual(['docs/architecture-map/garden-lights.md', 'docs/architecture-map/kitchen.md']);
    expect(mapText(split)).toBe(MAP);
    expect(readFileSync(join(split, ARCHITECTURE_MAP), 'utf8').endsWith(MAP_INDEX_NOTE)).toBe(true);
  });

  it('the search finds the same lines, in the same order and room, at their places in the section files; not the links or a preamble', async () => {
    const lines = async (dir: string, q: string, under?: string, room?: number) =>
      (await searchSource(dir, q, under, 40, room)).matches.filter((m) => m.path.startsWith('docs/architecture-map')).map((m) => [m.path, m.line, m.text]);
    expect(await lines(whole, 'garden')).toEqual([
      ['docs/architecture-map.md', 5, '## Garden lights'],
      ['docs/architecture-map.md', 7, '- `src/garden/lights.ts` — `photocell`: the dusk sensor of the garden.'],
      ['docs/architecture-map.md', 8, '- `src/garden/timer.ts` — `tick`: the garden timer.'],
      ['docs/architecture-map.md', 12, "- `src/kitchen/kettle.ts` — `boil`: the kettle's garden-hose valve."],
    ]);
    const at = (rel: string, text: string) => [rel, readFileSync(join(split, rel), 'utf8').split('\n').indexOf(text) + 1, text];
    const g = 'docs/architecture-map/garden-lights.md', k = 'docs/architecture-map/kitchen.md';
    const want = [
      at(g, '## Garden lights'), at(g, '- `src/garden/lights.ts` — `photocell`: the dusk sensor of the garden.'), at(g, '- `src/garden/timer.ts` — `tick`: the garden timer.'),
      at(k, "- `src/kitchen/kettle.ts` — `boil`: the kettle's garden-hose valve."),
    ];
    expect(await lines(split, 'garden')).toEqual(want);
    expect((await lines(split, 'garden', undefined, 2)).map((l) => l[2])).toEqual((await lines(whole, 'garden', undefined, 2)).map((l) => l[2]));
    // Under the index: the whole map, as when it was one file; under the folder, its files.
    expect(await lines(split, 'garden', ARCHITECTURE_MAP)).toEqual(want);
    expect(await lines(split, 'garden', 'docs/architecture-map/')).toEqual(want);
    // The index's links, its note and the files' preambles are not searched; the index's head is.
    expect(await lines(split, 'kitchen.md')).toEqual([]);
    expect(await lines(split, 'adds its link above')).toEqual([]);
    expect(await lines(split, 'says how to read it')).toEqual([]);
    expect((await lines(split, 'search for the function')).map((l) => [l[0], l[1]])).toEqual([[ARCHITECTURE_MAP, 3]]);
  });
});

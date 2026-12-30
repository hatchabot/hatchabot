import { afterAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PLAYBOOK_MAX_BYTES, PLAYBOOK_PART_BYTES, archiveBacklog, archiveChangelog, areaBody, areaCovers, backlogProblems, changelogCut,
  changelogFile, changelogVersionsTwice, entryTitles, indexAreas, joinPlaybook, parseBacklog, playbookBlocks,
  isClosed, refreshPlaybook, regroupPlaybook, splitPlaybook, statusOf,
  MAP_INDEX_NOTE, mapIndexAreas, refreshMap, splitMap,
} from '../scripts/docs-archive.mjs';
import { scriptEnv } from './helpers/scriptEnv.js';

/**
 * scripts/docs-archive.mjs (HB-1632): backlog.md's closed entries, the
 * CHANGELOG's older versions and the playbook's entries move into files of
 * their own, word for word, and a run again moves only what is newly due.
 * Then the repository's own files, held to the same rules.
 */
const tmps: string[] = [];
afterAll(() => { for (const d of tmps) rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'hb-docs-archive-')); tmps.push(d); return d; };
const ends = (s: string) => s.replace(/\s+$/, '');

describe('the backlog', () => {
  const item = (id: string, status: string, more = '- Code: `src/garden/sprinkler.ts`') => `## ${id}: The sprinkler ${id} runs at noon\n\nStatus: ${status}\n\n- Kind: BUG; P3\n${more}\n\n`;
  const BACKLOG = `# garden backlog\n\nThe open bugs.\n\n# Ingested reports\n\n| Date | Source |\n| --- | --- |\n\n`
    + `# From the kettle audit\n\nSource: the kettle notes.\n\n${item('HB-0001', 'fixed in v1.2.0')}${item('HB-0002', 'open')}${item('HB-0003', 'dropped: not a bug')}`
    + `# From the owner, 2026-11-01\n\nTwo asks.\n\n${item('HB-0004', 'fixed in #12')}${item('HB-0005', 'dropped: decided against, 2026-11-02')}`
    + `# From the lamp review\n\n${item('HB-0006', 'open', '- Where it stands: partly fixed in v1.3.0; the rest open')}${item('HB-0007', 'needs owner: which lamp?', '- Status: fixed in the lamp, not here\n- Code: `src/lamp.ts`')}`.replace(/\n+$/, '\n');
  const ids = (items: string[]) => items.map((i) => i.slice(3, 10));

  it('an entry is closed by "fixed in …" and "dropped: …", said on the first line under its heading', () => {
    expect(['fixed in v2.167.0', 'fixed in #540', 'dropped: a duplicate of HB-0001'].filter((s) => !isClosed(s))).toEqual([]);
    expect(['open', 'needs owner: is it fixed in v1.2.0?', 'fixed in ', 'dropped:', 'fixed 2026-11-24 in v2.191.0', 'closed', ''].filter((s) => isClosed(s))).toEqual([]);
    expect(statusOf('## HB-0009: x\n\nStatus: open\n\n- Status: fixed in v1.0.0\n')).toBe('open');
    expect(statusOf('## HB-0009: x\n\n- Kind: BUG\n\nStatus: open\n')).toBe('');
  });

  it('moves closed entries word for word under their heading, a section left empty whole', () => {
    const r = archiveBacklog(BACKLOG, undefined);
    expect(r.moved).toEqual(['HB-0001', 'HB-0003', 'HB-0004', 'HB-0005']);
    const kept = parseBacklog(r.backlog);
    expect(kept.sections.map((s) => [s.heading, ids(s.items)])).toEqual([
      ['# garden backlog', []],
      ['# Ingested reports', []],
      ['# From the kettle audit', ['HB-0002']],
      ['# From the lamp review', ['HB-0006', 'HB-0007']],
    ]);
    // What stays is byte for byte what it was.
    expect(r.backlog).toContain(`# From the kettle audit\n\nSource: the kettle notes.\n\n${item('HB-0002', 'open')}# From the lamp review`);
    expect(r.backlog.startsWith(BACKLOG.slice(0, BACKLOG.indexOf('# From the kettle audit')))).toBe(true);
    const archived = parseBacklog(r.archive!);
    expect(archived.sections.slice(1).map((s) => [ends(s.top), s.items.map((i) => ends(i))])).toEqual([
      ['# From the kettle audit', [ends(item('HB-0001', 'fixed in v1.2.0')), ends(item('HB-0003', 'dropped: not a bug'))]],
      ['# From the owner, 2026-11-01\n\nTwo asks.', [ends(item('HB-0004', 'fixed in #12')), ends(item('HB-0005', 'dropped: decided against, 2026-11-02'))]],
    ]);
    expect(backlogProblems(r.backlog, r.archive!)).toEqual([]);
    expect(r.backlog.endsWith('\n') && !r.backlog.endsWith('\n\n')).toBe(true);
  });

  it('a run again moves only what is newly closed; the introduction follows the last entry out', () => {
    const first = archiveBacklog(BACKLOG, undefined);
    expect(archiveBacklog(first.backlog, first.archive)).toEqual({ backlog: first.backlog, archive: first.archive, moved: [], back: [] });
    const second = archiveBacklog(first.backlog.replace(item('HB-0002', 'open'), item('HB-0002', 'fixed in v1.4.0')), first.archive);
    expect(second.moved).toEqual(['HB-0002']);
    expect(second.backlog).not.toContain('kettle');
    const kettle = parseBacklog(second.archive!).sections[1]!;
    expect(ends(kettle.top)).toBe('# From the kettle audit\n\nSource: the kettle notes.');
    expect(ids(kettle.items)).toEqual(['HB-0001', 'HB-0003', 'HB-0002']);
  });

  it('an archived entry opened again goes back, under its heading, in its place by id; its section with it when backlog.md has none', () => {
    const first = archiveBacklog(BACKLOG, undefined);
    const reopen = (text: string, ...closed: string[]) => closed.reduce((t, s) => { expect(t).toContain(`Status: ${s}\n`); return t.replace(`Status: ${s}\n`, 'Status: open\n'); }, text);
    const archive = reopen(first.archive!, 'dropped: not a bug', 'fixed in #12');
    const r = archiveBacklog(first.backlog, archive);
    expect(r).toMatchObject({ moved: [], back: ['HB-0003', 'HB-0004'] });
    expect(parseBacklog(r.backlog).sections.slice(2).map((s) => [ends(s.top), ids(s.items)])).toEqual([
      ['# From the kettle audit\n\nSource: the kettle notes.', ['HB-0002', 'HB-0003']],
      ['# From the owner, 2026-11-01\n\nTwo asks.', ['HB-0004']],
      ['# From the lamp review', ['HB-0006', 'HB-0007']],
    ]);
    expect(parseBacklog(r.archive!).sections.slice(1).map((s) => [ends(s.top), ids(s.items)])).toEqual([
      ['# From the kettle audit', ['HB-0001']],
      ['# From the owner, 2026-11-01', ['HB-0005']],
    ]);
    expect(backlogProblems(r.backlog, r.archive!)).toEqual([]);
    expect(archiveBacklog(r.backlog, r.archive)).toMatchObject({ moved: [], back: [] });
    // Every entry of a section back: the section leaves the archive.
    const all = archiveBacklog(first.backlog, reopen(archive, 'dropped: decided against, 2026-11-02'));
    expect(all.back).toEqual(['HB-0003', 'HB-0004', 'HB-0005']);
    expect(all.archive).not.toContain('From the owner');
    // Back as it went: the same files as a first run on a backlog where they had been open all along.
    const fresh = archiveBacklog(reopen(BACKLOG, 'dropped: not a bug', 'fixed in #12'), undefined);
    expect(r.backlog).toBe(fresh.backlog);
    expect(r.archive).toBe(fresh.archive);
  });

  it('a heading or a comment in a code fence starts nothing', () => {
    const quoted = item('HB-0001', 'open', '- Repro:\n```sh\n# From a shell\n## HB-0002: quoted\n### deeper\necho hi\n```');
    const text = `# garden backlog\n\n${quoted}${item('HB-0003', 'open')}`;
    const p = parseBacklog(text);
    expect(p.sections.map((s) => [s.heading, ids(s.items)])).toEqual([['# garden backlog', ['HB-0001', 'HB-0003']]]);
    expect(p.head + p.sections.map((s) => s.top + s.items.join('')).join('')).toBe(text);
    expect(p.sections[0]!.items[0]).toBe(quoted);
  });

  it('says what is not in the standard\'s form', () => {
    const file = (...items: string[]) => `# garden backlog\n\n${items.join('')}`;
    expect(backlogProblems(BACKLOG, file())).toEqual(['HB-0001', 'HB-0003', 'HB-0004', 'HB-0005'].map((id) => `backlog.md: ${id} is closed: run node scripts/docs-archive.mjs backlog`));
    const wrong = (backlog: string, archive = '') => backlogProblems(file(backlog), file(archive)).map((p: string) => p.split(' is not "Status')[0]!);
    expect(wrong(item('HB-0001', 'open'), item('HB-0001', 'dropped: x'))).toEqual(['backlog-archive.md: HB-0001 is in backlog.md too']);
    expect(wrong(item('HB-0001', 'open') + item('HB-0001', 'open'))).toEqual(['backlog.md: HB-0001 is in backlog.md too']);
    expect(wrong('', item('HB-0001', 'open'))).toEqual(['backlog-archive.md: HB-0001 is open: run node scripts/docs-archive.mjs backlog']);
    for (const status of ['open (P3)', 'fixed 2026-11-24', 'wontfix: x', 'needs owner:', ''])
      expect(wrong(item('HB-0001', status)), status).toEqual(['backlog.md: HB-0001: the line under its heading']);
    expect(wrong('## HB-0001 [BUG] x\n\nStatus: open\n')).toEqual(['backlog.md: a heading that is not "## HB-NNNN: Title": ## HB-0001 [BUG] x']);
    expect(wrong('## From a report\n\n')).toEqual(['backlog.md: a heading that is not "## HB-NNNN: Title": ## From a report']);
    expect(wrong('#### HB-0001 [BUG] x\n- Status: open\n')).toEqual(['backlog.md: a heading that is not "## HB-NNNN: Title": #### HB-0001 [BUG] x']);
  });
});

describe('the changelog', () => {
  const v = (version: string, body = `### Fixed\n- The kettle timer ${version} stops on time.\n`) => `## [${version}] — 2026-10-01\n\n${body}\n`;
  const CL = `# Changelog\n\nAll notable changes.\n\n${['2.201.0', '2.150.0', '2.149.2', '2.23.0'].map((x) => v(x)).join('')}${v('2.23.0', '### Added\n- A second 2.23.0, as the real file has.\n')}${v('1.5.0')}${v('0.1.0')}`.replace(/\n+$/, '\n');

  it('keeps the newest series of 50 minor versions and the one before; older ones go to a file per series, or per major before 2', () => {
    expect(changelogCut([2, 201, 0])).toEqual([2, 150, 0]);
    expect(changelogCut([2, 149, 3])).toEqual([2, 50, 0]);
    expect(changelogCut([2, 30, 0])).toEqual([2, 0, 0]);
    expect(changelogCut([3, 10, 0])).toEqual([3, 0, 0]);
    expect([[0, 140, 0], [1, 51, 2], [2, 149, 9], [2, 0, 1], [2, 150, 0]].map((x) => changelogFile(x)))
      .toEqual(['0.x.md', '1.x.md', '2.100-2.149.md', '2.0-2.49.md', '2.150-2.199.md']);
  });

  it('moves each older version word for word, newest first, and links the files at the foot', () => {
    const r = archiveChangelog(CL, {});
    expect(r.moved).toEqual(['2.149.2', '2.23.0', '2.23.0', '1.5.0', '0.1.0']);
    expect(Object.keys(r.archives).sort()).toEqual(['0.x.md', '1.x.md', '2.0-2.49.md', '2.100-2.149.md']);
    expect(r.changelog.startsWith(`# Changelog\n\nAll notable changes.\n\n${v('2.201.0')}${v('2.150.0')}## Older versions\n`)).toBe(true);
    expect(r.changelog).toContain('- [2.100.0 to 2.149.x](docs/changelog/2.100-2.149.md)\n- [2.0.0 to 2.49.x](docs/changelog/2.0-2.49.md)\n- [1.x](docs/changelog/1.x.md)\n- [0.x](docs/changelog/0.x.md)\n');
    expect(r.archives['2.0-2.49.md']).toContain(`${v('2.23.0')}${v('2.23.0', '### Added\n- A second 2.23.0, as the real file has.\n')}`.replace(/\n+$/, '\n'));
    expect(r.archives['0.x.md']!.startsWith('# Changelog: 0.x\n')).toBe(true);
    expect(changelogVersionsTwice({ 'CHANGELOG.md': r.changelog, ...r.archives })).toEqual([]);
    // The kept versions are still the CHANGELOG's own sections, as release-check.sh reads one.
    expect(/^## \[2\.201\.0\][^\n]*\n([\s\S]*?)(?=^## )/m.exec(r.changelog)?.[1]).toBe('\n### Fixed\n- The kettle timer 2.201.0 stops on time.\n\n');
  });

  it('a run again moves nothing; a new series moves the oldest kept one out, into its place in order', () => {
    const first = archiveChangelog(CL, {});
    expect(archiveChangelog(first.changelog, first.archives)).toEqual({ changelog: first.changelog, archives: first.archives, moved: [] });
    const next = first.changelog.replace('## [2.201.0]', `${v('2.251.0')}## [2.201.0]`);
    const second = archiveChangelog(next, first.archives);
    expect(second.moved).toEqual(['2.150.0']);
    expect(second.archives['2.150-2.199.md']).toContain(v('2.150.0').trimEnd());
    expect(second.changelog).toContain('## Older versions\n\nEarlier releases are in `docs/changelog/`, a file per series, newest first:\n\n- [2.150.0 to 2.199.x](docs/changelog/2.150-2.199.md)\n');
    expect(second.archives['2.100-2.149.md']).toBe(first.archives['2.100-2.149.md']);
  });

  it('finds a version in two files', () => {
    expect(changelogVersionsTwice({ 'CHANGELOG.md': v('2.1.0'), '2.0-2.49.md': v('2.1.0') })).toEqual(['2.1.0: CHANGELOG.md, 2.0-2.49.md']);
  });
});

describe('the playbook', () => {
  // Each entry's words its own, as in the playbook: two entries of the same words are one entry twice.
  const entry = (title: string, words = `the garden lights stay on all day (${title.length} ${title.slice(-12)})`) => `### ${title}\n- **Check:** ${words}.\n- **Cause:** the photocell.\n- **Fix:** upgrade.\n- **Fixed in:** \`v2.150.0\`\n- **Code:** \`src/garden/lights.ts\` — \`photocell\`\n\n`;
  const big = (i: number) => entry(`The sprinkler zone ${i} floods "valve ${i} stuck open"`, `${'the zone timer drifts; '.repeat(Math.ceil(PLAYBOOK_PART_BYTES / 2 / 24))}${i}`);
  const BOOK = `# Troubleshooting\n\nKnown problems.\n\n## Garden lights\n\n${entry('The garden lights say "photocell reading out of range"')}${entry('The porch light blinks twice')}`
    + `\n## Sprinklers and timers\n\n${big(1)}${big(2)}${big(3)}${big(4)}## Fixes in v2.150.0\n\n${entry('The kettle timer says "steam valve stuck open"')}`.replace(/\n+$/, '\n');

  it('cuts it into an index and area files, a big area in parts at entries, the same entries in the same order', () => {
    const r = splitPlaybook(BOOK);
    expect(r.files.map((f) => f.name)).toEqual(['garden-lights.md', 'sprinklers-and-timers-1.md', 'sprinklers-and-timers-2.md', 'fixes-in-v2.150.0.md']);
    expect(indexAreas(r.index)).toEqual([
      { label: 'Garden lights', file: 'troubleshooting/garden-lights.md' },
      { label: 'Sprinklers and timers (part 1 of 2)', file: 'troubleshooting/sprinklers-and-timers-1.md' },
      { label: 'Sprinklers and timers (part 2 of 2)', file: 'troubleshooting/sprinklers-and-timers-2.md' },
      { label: 'Fixes in v2.150.0', file: 'troubleshooting/fixes-in-v2.150.0.md' },
    ]);
    // Each area's file, nothing about its entries (HB-1632), and no entry.
    expect(r.index).toContain('## [Garden lights](troubleshooting/garden-lights.md)\n\n## [');
    expect(r.index).not.toContain('The porch light blinks twice');
    expect(r.index).not.toMatch(/^### /m);
    const bodies = r.files.map((f) => areaBody(f.text));
    expect(playbookBlocks(joinPlaybook(bodies))).toEqual(playbookBlocks(BOOK));
    expect(bodies.map((b) => b.split('\n')[0])).toEqual(['## Garden lights', '## Sprinklers and timers', '### The sprinkler zone 3 floods "valve 3 stuck open"', '## Fixes in v2.150.0']);
    for (const f of r.files) {
      expect(f.text.startsWith('# Troubleshooting: ')).toBe(true);
      expect(Buffer.byteLength(f.text)).toBeLessThanOrEqual(PLAYBOOK_MAX_BYTES);
      expect(entryTitles(areaBody(f.text)).length).toBeGreaterThan(0);
    }
  });

  it('once split, a run writes the index again from the files, a new file at the end, and refuses what it must not fix', () => {
    const r = splitPlaybook(BOOK);
    const files = Object.fromEntries(r.files.map((f) => [f.name, f.text]));
    expect(refreshPlaybook(r.index, files)).toEqual({ index: r.index, errors: [] });
    files['garden-lights.md'] += `\n${entry('The garden gate light stays off')}`;
    files['ponds.md'] = `# Troubleshooting: Ponds\n\nCovers: the pond pump and its filter.\n\nPart of the playbook.\n\n## Ponds\n\n${entry('The pond pump hums')}`;
    // What an area covers is its first file's to say: the index shows it there, not on a later part.
    for (const n of ['sprinklers-and-timers-1.md', 'sprinklers-and-timers-2.md']) files[n] = files[n]!.replace(/^(# Troubleshooting: .*\n\n)/, '$1Covers: the sprinkler zones and their timers.\n\n');
    const again = refreshPlaybook(r.index, files);
    expect(again.errors).toEqual([]);
    // A new entry changes nothing in the index; a new area adds its link and what it covers.
    expect(again.index).toContain('## [Garden lights](troubleshooting/garden-lights.md)\n\n## [Sprinklers and timers (part 1 of 2)](troubleshooting/sprinklers-and-timers-1.md)\n\n'
      + 'Covers: the sprinkler zones and their timers.\n\n## [Sprinklers and timers (part 2 of 2)](troubleshooting/sprinklers-and-timers-2.md)\n\n## [');
    expect(again.index.endsWith('## [Ponds](troubleshooting/ponds.md)\n\nCovers: the pond pump and its filter.\n')).toBe(true);
    expect(refreshPlaybook(again.index, { ...files, 'ponds.md': `${files['ponds.md']}\n${entry('The pond filter clogs')}` }).index).toBe(again.index);
    expect(areaCovers(files['ponds.md'])).toBe('the pond pump and its filter.');
    expect(areaCovers(files['garden-lights.md']!)).toBe('');
    expect(again.index.slice(0, again.index.indexOf('## ['))).toBe(r.index.slice(0, r.index.indexOf('## [')));
    const { ['ponds.md']: _, ...withoutPonds } = files;
    const errors = refreshPlaybook(`${again.index}\n${entry('Written in the index')}`, { ...withoutPonds, 'garden-lights.md': 'x'.repeat(PLAYBOOK_MAX_BYTES + 1) }).errors;
    expect(errors).toHaveLength(3);
    expect(errors[0]).toMatch(/is the index: an entry written there/);
    expect(errors[1]).toMatch(/names troubleshooting\/ponds\.md, which is not there/);
    expect(errors[2]).toMatch(/garden-lights\.md is \d+ KB, over 150 KB/);
    // The index is held to the same size as the other files.
    const longHead = r.index.replace('# Troubleshooting\n\n', `# Troubleshooting\n\n${'The garden in every season. '.repeat(Math.ceil(PLAYBOOK_MAX_BYTES / 28))}\n\n`);
    expect(longHead).not.toBe(r.index);
    expect(refreshPlaybook(longHead, files).errors).toEqual([expect.stringMatching(/^docs\/troubleshooting\.md would be \d+ KB, over 150 KB, like no other file of the playbook/)]);
  });

  it('the command: --check says what is due (exit 1), a run writes it, then nothing is due; a wrong name is usage', () => {
    const root = tmp();
    mkdirSync(join(root, 'docs'));
    writeFileSync(join(root, 'docs', 'troubleshooting.md'), BOOK);
    writeFileSync(join(root, 'CHANGELOG.md'), `# Changelog\n\n${['2.201.0', '2.100.0'].map((x) => `## [${x}] — 2026-10-01\n\n- A thing.\n\n`).join('')}`);
    const home = tmp();
    const run = (...args: string[]) => spawnSync(process.execPath, ['scripts/docs-archive.mjs', '--root', root, ...args], { env: scriptEnv(home, '/usr/bin:/bin'), encoding: 'utf8' });
    const check = run('--check');
    expect(check.status, check.stderr).toBe(1);
    expect(check.stdout).toContain('backlog.md: none here');
    expect(check.stdout).toContain('CHANGELOG.md: 1 version(s) to docs/changelog/ (2.100.0 … 2.100.0)');
    expect(readdirSync(join(root, 'docs'))).toEqual(['troubleshooting.md']);
    expect(run().status).toBe(0);
    expect(readdirSync(join(root, 'docs')).sort()).toEqual(['changelog', 'troubleshooting', 'troubleshooting.md']);
    const done = run('--check');
    expect([done.status, done.stdout.trim().split('\n').pop()]).toEqual([0, 'Nothing is due.']);
    expect(run('playbooks').status).toBe(2);
  });

  // Regrouped by area (HB-1632): the entries of the files named after a release go to the areas a mapping gives.
  const sized = (title: string, share: number) => entry(title, `${'the pond light flickers at dusk; '.repeat(Math.ceil(PLAYBOOK_PART_BYTES * share / 33))}${title}`);
  const garden = (letter: string) => sized(`The garden pond light ${letter} flickers`, 0.45);
  const PHOTOCELL = sized('The garden lights say "photocell reading out of range"', 0.3);
  const RELEASED = `# Troubleshooting\n\nKnown problems.\n\n## Garden lights\n\n${entry('The porch light blinks twice')}${PHOTOCELL}`
    + `\n## Sprinklers and timers\n\n${big(1)}${big(2)}${big(3)}${big(4)}`
    + `## Fixes in v2.150.0\n\nThe fixes made after 2.149.0.\n\n${entry('The kettle timer says "steam valve stuck open"')}${garden('A')}${entry('The sprinkler app says "rain delay ignored"')}${garden('B')}`
    + `## Audit fixes in v2.151.0\n\n${entry('The toaster light stays red')}${entry('The garden gate light stays off')}`.replace(/\n+$/, '\n');
  const MAPPING = {
    from: ['fixes-in-v2.150.0', 'audit-fixes-in-v2.151.0'],
    areas: { kitchen: 'Kitchen' },
    covers: { kitchen: 'the kettle and the toaster.' },
    entries: {
      'The kettle timer says "steam valve stuck open"': 'kitchen', 'The toaster light stays red': 'kitchen',
      'The garden pond light A flickers': 'garden-lights', 'The garden pond light B flickers': 'garden-lights', 'The garden gate light stays off': 'garden-lights',
      'The sprinkler app says "rain delay ignored"': 'sprinklers-and-timers', 'Not in any file': 'kitchen',
    },
  };
  const GARDEN_COVERS = 'the garden lights, the porch light and the gate light.';
  const released = () => {
    const r = splitPlaybook(RELEASED);
    const files = Object.fromEntries(r.files.map((f) => [f.name, f.text])) as Record<string, string>;
    files['garden-lights.md'] = files['garden-lights.md']!.replace(/^(# Troubleshooting: .*\n\n)/, `$1Covers: ${GARDEN_COVERS}\n\n`);
    return { index: refreshPlaybook(r.index, files).index, files };
  };
  const applied = (files: Record<string, string>, r: { writes: Record<string, string>; removes: string[] }) => {
    const out = { ...files, ...r.writes };
    for (const n of r.removes) delete out[n];
    return out;
  };
  /** Each entry, from its `### ` line to the next heading, its blank lines at the end left off; sorted. */
  const sortedEntries = (index: string, files: Record<string, string>) =>
    joinPlaybook(indexAreas(index).map((a) => areaBody(files[a.file.replace('troubleshooting/', '')]!)))
      .split(/^(?=#{2,3} )/m).filter((c) => c.startsWith('### ')).map(ends).sort();

  it('regroup: each entry of a file named after a release to the end of its area, word for word, and those files go', () => {
    const { index, files } = released();
    expect(Object.keys(files)).toEqual(['garden-lights.md', 'sprinklers-and-timers-1.md', 'sprinklers-and-timers-2.md', 'fixes-in-v2.150.0.md', 'audit-fixes-in-v2.151.0.md']);
    const r = regroupPlaybook(index, files, MAPPING);
    expect(r.errors).toEqual([]);
    expect(r.moved.map((m) => [m.title, m.to])).toEqual([
      ['The kettle timer says "steam valve stuck open"', 'kitchen'], ['The garden pond light A flickers', 'garden-lights'],
      ['The sprinkler app says "rain delay ignored"', 'sprinklers-and-timers'], ['The garden pond light B flickers', 'garden-lights'],
      ['The toaster light stays red', 'kitchen'], ['The garden gate light stays off', 'garden-lights'],
    ]);
    // An area of one file that outgrows a part is in parts now; the one in parts already gets its entry in its last.
    expect(Object.keys(r.writes).sort()).toEqual(['garden-lights-1.md', 'garden-lights-2.md', 'kitchen.md', 'sprinklers-and-timers-2.md']);
    expect(r.removes.sort()).toEqual(['audit-fixes-in-v2.151.0.md', 'fixes-in-v2.150.0.md', 'garden-lights.md']);
    const after = applied(files, r);
    expect(indexAreas(r.index)).toEqual([
      { label: 'Garden lights (part 1 of 2)', file: 'troubleshooting/garden-lights-1.md' },
      { label: 'Garden lights (part 2 of 2)', file: 'troubleshooting/garden-lights-2.md' },
      { label: 'Sprinklers and timers (part 1 of 2)', file: 'troubleshooting/sprinklers-and-timers-1.md' },
      { label: 'Sprinklers and timers (part 2 of 2)', file: 'troubleshooting/sprinklers-and-timers-2.md' },
      { label: 'Kitchen', file: 'troubleshooting/kitchen.md' },
    ]);
    // Its own entries first, in their order, then the ones it received, in the order they had.
    expect(entryTitles(areaBody(after['garden-lights-1.md']!) + areaBody(after['garden-lights-2.md']!)))
      .toEqual(['The porch light blinks twice', 'The garden lights say "photocell reading out of range"', 'The garden pond light A flickers', 'The garden pond light B flickers', 'The garden gate light stays off']);
    expect(after['garden-lights-1.md']!.startsWith(`# Troubleshooting: Garden lights (part 1 of 2)\n\nCovers: ${GARDEN_COVERS}\n\nPart of the playbook: `)).toBe(true);
    expect(after['garden-lights-1.md']).toContain('This area is in 2 parts: part 1, [part 2](garden-lights-2.md).');
    expect(areaCovers(after['garden-lights-2.md']!)).toBe(GARDEN_COVERS);
    expect(areaBody(after['garden-lights-1.md']!).startsWith(`## Garden lights\n\n${entry('The porch light blinks twice')}${PHOTOCELL}### The garden pond light A`)).toBe(true);
    expect(areaBody(after['garden-lights-2.md']!).startsWith('### The garden pond light B flickers\n')).toBe(true);
    // A file that only receives keeps every byte it had but the blank lines at its end.
    expect(after['sprinklers-and-timers-2.md']).toBe(`${ends(files['sprinklers-and-timers-2.md']!)}\n\n${ends(entry('The sprinkler app says "rain delay ignored"'))}\n`);
    expect(after['kitchen.md']).toMatch(/^# Troubleshooting: Kitchen\n\nCovers: the kettle and the toaster\.\n\nPart of the playbook: .*\n\n## Kitchen\n\n### The kettle timer says "steam valve stuck open"\n[^]*\n\n### The toaster light stays red\n[^]*[^\n]\n$/);
    for (const text of Object.values(after)) expect(Buffer.byteLength(text)).toBeLessThanOrEqual(PLAYBOOK_MAX_BYTES);
    // The same entries, word for word; the release's heading and its words are gone.
    expect(sortedEntries(r.index, after)).toEqual(sortedEntries(index, files));
    expect(Object.values(after).join('')).not.toMatch(/Fixes in v2\.150\.0|fixes made after 2\.149\.0|Audit fixes/);
    // The index: each file's link, and what its area covers under the area's first file's.
    expect(r.index).toContain(`## [Garden lights (part 1 of 2)](troubleshooting/garden-lights-1.md)\n\nCovers: ${GARDEN_COVERS}\n\n`
      + '## [Garden lights (part 2 of 2)](troubleshooting/garden-lights-2.md)\n\n## [');
    expect(r.index.endsWith('## [Kitchen](troubleshooting/kitchen.md)\n\nCovers: the kettle and the toaster.\n')).toBe(true);
    expect(refreshPlaybook(r.index, after)).toEqual({ index: r.index, errors: [] });
    // Run again, nothing is due.
    expect(regroupPlaybook(r.index, after, MAPPING)).toEqual({ index: r.index, writes: {}, removes: [], moved: [], skipped: [], errors: [] });
  });

  it('regroup: an entry filed in another area moves to its own, the rest of that file as it was; one named for where it is stays', () => {
    const { index, files } = released();
    const entries = { ...MAPPING.entries, 'The porch light blinks twice': 'kitchen', 'The sprinkler zone 1 floods "valve 1 stuck open"': 'sprinklers-and-timers' };
    const r = regroupPlaybook(index, files, { ...MAPPING, entries });
    expect(r.errors).toEqual([]);
    expect(r.moved).toContainEqual({ title: 'The porch light blinks twice', from: 'garden-lights.md', to: 'kitchen' });
    expect(r.moved.filter((m) => m.title.startsWith('The sprinkler zone 1'))).toEqual([]);
    const after = applied(files, r);
    // Kitchen: what it receives in the order the entries had, the porch light's area first in the index.
    expect(entryTitles(areaBody(after['kitchen.md']!))).toEqual(['The porch light blinks twice', 'The kettle timer says "steam valve stuck open"', 'The toaster light stays red']);
    expect(areaBody(after['garden-lights-1.md']!).startsWith(`## Garden lights\n\n${PHOTOCELL}### The garden pond light A flickers\n`)).toBe(true);
    expect(entryTitles(areaBody(after['garden-lights-1.md']!) + areaBody(after['garden-lights-2.md']!)))
      .toEqual(['The garden lights say "photocell reading out of range"', 'The garden pond light A flickers', 'The garden pond light B flickers', 'The garden gate light stays off']);
    expect(after['sprinklers-and-timers-1.md']).toBe(files['sprinklers-and-timers-1.md']);
    expect(sortedEntries(r.index, after)).toEqual(sortedEntries(index, files));
    expect(regroupPlaybook(r.index, after, { ...MAPPING, entries })).toEqual({ index: r.index, writes: {}, removes: [], moved: [], skipped: [], errors: [] });
    // An area every entry of which would go elsewhere is not emptied: that is a move by hand.
    const emptied = regroupPlaybook(index, files, { ...MAPPING, entries: { ...entries, 'The garden lights say "photocell reading out of range"': 'kitchen' } });
    expect(emptied.errors).toEqual(['docs/troubleshooting/garden-lights.md: every entry of it would go elsewhere, and a part with no entry is not made; keep one there, or move the rest by hand']);
    expect(emptied.writes).toEqual({});
  });

  it('regroup: an entry with no area, or an area that is nowhere, stops it and nothing moves', () => {
    const { index, files } = released();
    const { ['The toaster light stays red']: _, ...rest } = MAPPING.entries;
    const missing = regroupPlaybook(index, files, { ...MAPPING, entries: { ...rest, 'The garden gate light stays off': 'pantry' } });
    expect(missing.errors).toEqual([
      'docs/troubleshooting/audit-fixes-in-v2.151.0.md: no area for "The toaster light stays red" in scripts/playbook-areas.json: add it there, or move the entry into its area\'s file',
      'scripts/playbook-areas.json: "The garden gate light stays off" goes to "pantry", which is no area\'s file and not one it makes',
    ]);
    expect([missing.index, missing.writes, missing.removes, missing.moved]).toEqual([index, {}, [], []]);
    expect(regroupPlaybook(index, files, { ...MAPPING, from: [] }).moved).toEqual([]);
  });

  it('regroup, the command: --check says what goes (exit 1), a run moves and deletes, then nothing is due', () => {
    const root = tmp();
    const { index, files } = released();
    mkdirSync(join(root, 'docs', 'troubleshooting'), { recursive: true });
    mkdirSync(join(root, 'scripts'));
    writeFileSync(join(root, 'docs', 'troubleshooting.md'), index);
    for (const [n, t] of Object.entries(files)) writeFileSync(join(root, 'docs', 'troubleshooting', n), t);
    writeFileSync(join(root, 'scripts', 'playbook-areas.json'), JSON.stringify(MAPPING));
    const home = tmp();
    const run = (...args: string[]) => spawnSync(process.execPath, ['scripts/docs-archive.mjs', '--root', root, ...args], { env: scriptEnv(home, '/usr/bin:/bin'), encoding: 'utf8' });
    const check = run('regroup', '--check');
    expect(check.status, check.stderr).toBe(1);
    expect(check.stdout).toContain('docs/troubleshooting.md: 6 entries into 3 area(s), as scripts/playbook-areas.json says; 3 file(s) go');
    expect(check.stdout).toContain('docs/troubleshooting/fixes-in-v2.150.0.md (goes)');
    expect(readdirSync(join(root, 'docs', 'troubleshooting')).sort()).toEqual(Object.keys(files).sort());
    const wrote = run();
    expect(wrote.status, wrote.stderr).toBe(0);
    expect(wrote.stdout).toContain('Wrote 5 file(s), deleted 3.');
    expect(readdirSync(join(root, 'docs', 'troubleshooting')).sort())
      .toEqual(['garden-lights-1.md', 'garden-lights-2.md', 'kitchen.md', 'sprinklers-and-timers-1.md', 'sprinklers-and-timers-2.md']);
    const done = run('--check');
    expect([done.status, done.stdout.trim().split('\n').pop()]).toEqual([0, 'Nothing is due.']);
    expect(done.stdout).toContain('docs/troubleshooting.md: no file scripts/playbook-areas.json empties is left; nothing to regroup');
  });

  // The review of 2026-12-05: a run again over the files of a run cut short (written all, deleted none), or a
  // rebase that brought a release's file back, copied its entries a second time, and the proof let it.
  it('regroup run again over a run cut short, or a release file brought back: no entry is copied twice', () => {
    const { index, files } = released();
    const r = regroupPlaybook(index, files, MAPPING);
    const after = applied(files, r);
    const once = sortedEntries(r.index, after);
    // Cut short: every file written, the index too, none deleted. The area that became two parts is there three times.
    const cut = { ...files, ...r.writes };
    const stopped = regroupPlaybook(r.index, cut, MAPPING);
    expect(stopped.errors).toEqual([
      expect.stringMatching(/^docs\/troubleshooting: "The porch light blinks twice" is there 2 times, the same words \(garden-lights-1\.md, garden-lights\.md\): an earlier run cut short, or a copy by hand\?/),
      expect.stringMatching(/^docs\/troubleshooting: "The garden lights say "photocell reading out of range"" is there 2 times/),
    ]);
    expect([stopped.writes, stopped.removes]).toEqual([{}, []]);
    // With the file the regroup replaced deleted, the release's entries are each in their area already.
    const { ['garden-lights.md']: _, ...left } = cut;
    const again = regroupPlaybook(r.index, left, MAPPING);
    expect(again.errors).toEqual([]);
    expect(again.moved).toEqual([]);
    expect(again.skipped.map((k) => [k.title, k.to]).sort()).toEqual(r.moved.map((m) => [m.title, m.to]).sort());
    expect(again.writes).toEqual({});
    expect(again.removes.sort()).toEqual(['audit-fixes-in-v2.151.0.md', 'fixes-in-v2.150.0.md']);
    expect(sortedEntries(again.index, applied(left, again))).toEqual(once);
    // A rebase that brings one release's file back: its entries are not copied again, and the file goes.
    const back = regroupPlaybook(r.index, { ...after, 'fixes-in-v2.150.0.md': files['fixes-in-v2.150.0.md']! }, MAPPING);
    expect([back.errors, back.moved, back.skipped.length, back.removes, back.writes]).toEqual([[], [], 4, ['fixes-in-v2.150.0.md'], {}]);
    // One of them edited in its area since: which words are right is for a person to say.
    const edited = { ...after, 'kitchen.md': after['kitchen.md']!.replace('steam valve stuck open"\n- **Check:** the garden', 'steam valve stuck open"\n- **Check:** the kettle') };
    expect(edited['kitchen.md']).not.toBe(after['kitchen.md']);
    const differs = regroupPlaybook(r.index, { ...edited, 'fixes-in-v2.150.0.md': files['fixes-in-v2.150.0.md']! }, MAPPING);
    expect(differs.errors).toEqual(['docs/troubleshooting/fixes-in-v2.150.0.md: "The kettle timer says "steam valve stuck open"" is in kitchen.md already, in other words: keep one of them, and run this again']);
    expect(differs.writes).toEqual({});
    // One of them retitled in its area since (the re-review of 2026-12-05: moved in again under its old title).
    const retitled = { ...after, 'kitchen.md': after['kitchen.md']!.replace('### The kettle timer says "steam valve stuck open"', '### The kettle timer stops with "steam valve stuck open"') };
    expect(retitled['kitchen.md']).not.toBe(after['kitchen.md']);
    const renamed = regroupPlaybook(r.index, { ...retitled, 'fixes-in-v2.150.0.md': files['fixes-in-v2.150.0.md']! }, MAPPING);
    expect(renamed.errors).toEqual(['docs/troubleshooting/fixes-in-v2.150.0.md: "The kettle timer says "steam valve stuck open"" is in kitchen.md already as "The kettle timer stops with "steam valve stuck open"", the same words (retitled since?): delete it from fixes-in-v2.150.0.md, or keep one of them, and run this again']);
    expect([renamed.writes, renamed.removes]).toEqual([{}, []]);
  });

  // The re-review of 2026-12-05: cut short after 41 of its 42 file operations, the file an area's two parts
  // replace the one left, a run again found nothing to regroup, listed it, and --check said nothing was due,
  // 97 entries twice; a copy of an area file by hand the same.
  it('a run cut short anywhere, or a copy by hand, leaves no entry twice that a run or --check lets by', () => {
    const { index, files } = released();
    const r = regroupPlaybook(index, files, MAPPING);
    // The file the area's parts replace goes first, the release files after it: cut short between them, the
    // release files are left, whose entries a run again finds in their area (the test above).
    expect(r.removes).toEqual(['garden-lights.md', 'fixes-in-v2.150.0.md', 'audit-fixes-in-v2.151.0.md']);
    const after = applied(files, r);
    const leftover = { ...after, 'garden-lights.md': files['garden-lights.md']! };
    expect(regroupPlaybook(r.index, leftover, MAPPING).errors).toEqual([]); // no release file left: nothing to regroup
    const errors = refreshPlaybook(r.index, leftover).errors;
    expect(errors).toHaveLength(2);
    expect(errors).toContain('docs/troubleshooting: "The garden lights say "photocell reading out of range"" is there 2 times, the same words (garden-lights-1.md, garden-lights.md): an earlier run cut short, or a copy by hand? Put the playbook\'s files back as git has them (git restore, and delete the files git does not know), or keep one of them, and run this again');
    expect(errors.some((e) => e.startsWith('docs/troubleshooting: "The porch light blinks twice" is there 2 times'))).toBe(true);
    // A copy by hand (its two entries), and an entry's words under a second title.
    expect(refreshPlaybook(r.index, { ...after, 'kitchen-copy.md': after['kitchen.md']! }).errors).toHaveLength(2);
    const KETTLE = 'The kettle timer says "steam valve stuck open"';
    const twoTitles = { ...after, 'kitchen.md': `${after['kitchen.md']!}\n${entry('The kettle timer stops', `the garden lights stay on all day (${KETTLE.length} ${KETTLE.slice(-12)})`)}` };
    expect(refreshPlaybook(r.index, twoTitles).errors).toEqual([
      'docs/troubleshooting: "The kettle timer says "steam valve stuck open"" (kitchen.md) and "The kettle timer stops" (kitchen.md) have the same words under their titles: one retitled, and the old one back? Keep one of them, and run this again',
    ]);
    // The command: a run, and --check, stop on it (exit 2), naming the files; nothing is written.
    const root = tmp();
    mkdirSync(join(root, 'docs', 'troubleshooting'), { recursive: true });
    writeFileSync(join(root, 'docs', 'troubleshooting.md'), r.index);
    for (const [n, t] of Object.entries(leftover)) writeFileSync(join(root, 'docs', 'troubleshooting', n), t);
    const home = tmp();
    const run = (...args: string[]) => spawnSync(process.execPath, ['scripts/docs-archive.mjs', '--root', root, ...args], { env: scriptEnv(home, '/usr/bin:/bin'), encoding: 'utf8' });
    for (const args of [['playbook'], ['playbook', '--check'], ['--check']]) {
      const out = run(...args);
      expect(out.status, args.join(' ')).toBe(2);
      expect(out.stderr).toContain('is there 2 times, the same words (garden-lights-1.md, garden-lights.md)');
    }
    expect(readFileSync(join(root, 'docs', 'troubleshooting.md'), 'utf8')).toBe(r.index);
  });

  // The re-review of 2026-12-05: a first split cut short (its files written, the index not) told the reader
  // to move the sections by hand.
  it('a first split cut short is finished by a run again; a file there that is not its own says to start again', () => {
    const home = tmp();
    const MAP_TEXT = '# Architecture map\n\nWhere the code is.\n\n## Garden lights\n\n- `src/garden/lights.ts` — `photocell`\n\n## Kitchen\n\n- `src/kitchen/kettle.ts` — `boil`\n';
    const clean = splitMap(MAP_TEXT);
    const book = splitPlaybook(BOOK);
    for (const [family, file, dir, one, split] of [
      ['map', 'architecture-map.md', 'architecture-map', MAP_TEXT, clean],
      ['playbook', 'troubleshooting.md', 'troubleshooting', BOOK, book],
    ] as const) {
      const root = tmp();
      mkdirSync(join(root, 'docs', dir), { recursive: true });
      writeFileSync(join(root, 'docs', file), one);
      // The first file written, then cut short.
      writeFileSync(join(root, 'docs', dir, split.files[0]!.name), split.files[0]!.text);
      const run = (...args: string[]) => spawnSync(process.execPath, ['scripts/docs-archive.mjs', '--root', root, ...args], { env: scriptEnv(home, '/usr/bin:/bin'), encoding: 'utf8' });
      const wrote = run(family);
      expect(wrote.status, wrote.stderr).toBe(0);
      expect(wrote.stdout).toContain('(a split cut short, finished)');
      expect(readFileSync(join(root, 'docs', file), 'utf8')).toBe(split.index);
      expect(readdirSync(join(root, 'docs', dir)).sort()).toEqual(split.files.map((f) => f.name).sort());
      for (const f of split.files) expect(readFileSync(join(root, 'docs', dir, f.name), 'utf8')).toBe(f.text);
      expect(run(family, '--check').status).toBe(0);
      // A file there that the split would not write as it is: start again.
      const other = tmp();
      mkdirSync(join(other, 'docs', dir), { recursive: true });
      writeFileSync(join(other, 'docs', file), one);
      writeFileSync(join(other, 'docs', dir, split.files[0]!.name), `${split.files[0]!.text}\nEdited.\n`);
      const refused = spawnSync(process.execPath, ['scripts/docs-archive.mjs', '--root', other, family], { env: scriptEnv(home, '/usr/bin:/bin'), encoding: 'utf8' });
      expect(refused.status).toBe(2);
      expect(refused.stderr).toContain(`Delete docs/${dir}/ and run node scripts/docs-archive.mjs ${family} again.`);
      expect(readFileSync(join(other, 'docs', file), 'utf8')).toBe(one);
    }
  });

  it('regroup: a heading in a code fence is part of its entry; a moved entry has LF line ends; no file past 150 KB', () => {
    const { index, files } = released();
    // An entry that quotes a log with headings in it, in a fence indented in its list item.
    const fenced = '### The kettle prints its log\n- **Check:** the log says:\n\n  ```\n## Boil 1\n### Step 2\n  ```\n- **Fix:** upgrade.\n\n';
    const withFence = { ...files, 'fixes-in-v2.150.0.md': files['fixes-in-v2.150.0.md']!.replace(/\n*$/, `\n\n${fenced}`) };
    const mapping = { ...MAPPING, entries: { ...MAPPING.entries, 'The kettle prints its log': 'kitchen' } };
    const r = regroupPlaybook(index, withFence, mapping);
    expect(r.errors).toEqual([]);
    expect(r.moved.map((m) => m.title)).toContain('The kettle prints its log');
    expect(r.writes['kitchen.md']).toContain(ends(fenced));
    expect(sortedEntries(r.index, applied(withFence, r))).toEqual(sortedEntries(index, withFence));
    // A release's file with CRLF line ends: its entries arrive with LF ones, the file that only receives untouched.
    const crlf = { ...files, 'audit-fixes-in-v2.151.0.md': files['audit-fixes-in-v2.151.0.md']!.replace(/\n/g, '\r\n') };
    const lf = regroupPlaybook(index, crlf, MAPPING);
    expect(lf.errors).toEqual([]);
    expect(Object.values(lf.writes).join('')).not.toContain('\r');
    expect(lf.writes).toEqual(regroupPlaybook(index, files, MAPPING).writes);
    // An entry past 150 KB would make a part past it: an error, and nothing is written.
    const huge = entry('The toaster light stays red', 'the toaster pops early; '.repeat(Math.ceil((PLAYBOOK_MAX_BYTES + 1024) / 24)));
    const big150 = { ...files, 'audit-fixes-in-v2.151.0.md': files['audit-fixes-in-v2.151.0.md']!.replace(entry('The toaster light stays red'), huge) };
    expect(big150['audit-fixes-in-v2.151.0.md']).not.toBe(files['audit-fixes-in-v2.151.0.md']);
    const over = regroupPlaybook(index, big150, MAPPING);
    expect(over.errors).toEqual([expect.stringMatching(/^docs\/troubleshooting\/kitchen-2\.md would be \d+ KB, over 150 KB: an entry that big is to be cut down first$/)]);
    expect([over.writes, over.removes, over.moved]).toEqual([{}, [], []]);
  });

  // Each proof refuses a result that is wrong (the review of 2026-12-05: turned off, every test still passed).
  it('regroup refuses to write a result that loses, adds or changes an entry', () => {
    const { index, files } = released();
    const lose = (after: Record<string, string>) => { after['kitchen.md'] = after['kitchen.md']!.replace(/### The toaster light stays red[^]*$/, ''); };
    const twice = (after: Record<string, string>) => { after['kitchen.md'] += `\n${entry('The toaster light stays red')}`; };
    const change = (after: Record<string, string>) => { after['kitchen.md'] = after['kitchen.md']!.replace('The toaster light stays red\n- **Check:** the garden', 'The toaster light stays red\n- **Check:** a garden'); };
    for (const tamper of [lose, twice, change]) {
      expect(() => regroupPlaybook(index, files, MAPPING, { tamper })).toThrow('The regroup would change, lose or add an entry: nothing written.');
    }
    // A tamper that changes nothing is let through: the proof, not the hook, refuses.
    expect(regroupPlaybook(index, files, MAPPING, { tamper: () => {} }).errors).toEqual([]);
  });
});

describe('the architecture map', () => {
  const HEAD = '# Architecture map\n\nWhere the code for each part lives.\n\n- `src/garden/lights.ts` — `photocell`: conventions.\n\n';
  const MAP = `${HEAD}## Garden lights\n\n- \`src/garden/lights.ts\` — \`photocell\`: the dusk sensor.\n\n### Durable timers\n\n- \`src/garden/timer.ts\` — \`tick\`\n\n\n`
    + "## The kettle's timer\n\n- `src/kitchen/kettle.ts` — `boil`\n\n## Sprinklers\n\n- `src/garden/sprinkler.ts` — `zone`\n";

  it('cuts it into an index and a file per section, word for word: the head and the sections joined are the file', () => {
    const r = splitMap(MAP);
    expect(r.files.map((f) => f.name)).toEqual(['garden-lights.md', 'the-kettles-timer.md', 'sprinklers.md']);
    expect(r.index).toBe(`${HEAD}## [Garden lights](architecture-map/garden-lights.md)\n\n## [The kettle's timer](architecture-map/the-kettles-timer.md)\n\n## [Sprinklers](architecture-map/sprinklers.md)\n\n${MAP_INDEX_NOTE}`);
    expect(mapIndexAreas(r.index).map((a) => a.label)).toEqual(['Garden lights', "The kettle's timer", 'Sprinklers']);
    expect(HEAD + joinPlaybook(r.files.map((f) => areaBody(f.text)))).toBe(MAP);
    expect(r.files[0]!.text.startsWith('# Architecture map: Garden lights\n\nPart of the architecture map: [docs/architecture-map.md](../architecture-map.md)')).toBe(true);
    // A section that ended with two blank lines keeps one at the end of its file: the join gives the other.
    expect(r.files[0]!.text.endsWith('`tick`\n\n')).toBe(true);
    expect(() => splitMap('# Architecture map\n\nNo sections.\n')).toThrow(/no "## " section/);
  });

  it('the split refuses to write files that are not the map, byte for byte', () => {
    expect(() => splitMap(MAP, { tamper: (files) => { files[1]!.text = files[1]!.text.replace('`boil`', '`boils`'); } })).toThrow('The split would change the map: nothing written.');
    expect(() => splitMap(MAP, { tamper: (files) => { files.pop(); } })).toThrow('The split would change the map: nothing written.');
    expect(splitMap(MAP, { tamper: () => {} }).files).toHaveLength(3);
  });

  it('once split, a run writes the links again from the files, a new file at the end, and refuses what it must not fix', () => {
    const r = splitMap(MAP);
    const files = Object.fromEntries(r.files.map((f) => [f.name, f.text]));
    expect(refreshMap(r.index, files)).toEqual({ index: r.index, errors: [] });
    files['ponds.md'] = '# Architecture map: Ponds\n\nPart of the architecture map.\n\n## Ponds\n\n- `src/garden/pond.ts` — `pump`\n';
    const again = refreshMap(r.index, files);
    expect(again.errors).toEqual([]);
    expect(again.index).toBe(r.index.replace(`\n${MAP_INDEX_NOTE}`, `\n## [Ponds](architecture-map/ponds.md)\n\n${MAP_INDEX_NOTE}`));
    const { ['ponds.md']: _, ...withoutPonds } = files;
    const errors = refreshMap(`${again.index}\n## Written here\n`, { ...withoutPonds, 'sprinklers.md': 'x'.repeat(PLAYBOOK_MAX_BYTES + 1) }).errors;
    expect(errors).toHaveLength(3);
    expect(errors[0]).toMatch(/is the index: a section written there \("## Written here"\)/);
    expect(errors[1]).toMatch(/names architecture-map\/ponds\.md, which is not there/);
    expect(errors[2]).toMatch(/sprinklers\.md is \d+ KB, over 150 KB/);
  });

  it('the command: map --check says what is due (exit 1), a run splits it, then nothing is due', () => {
    const root = tmp();
    mkdirSync(join(root, 'docs'));
    writeFileSync(join(root, 'docs', 'architecture-map.md'), MAP);
    const home = tmp();
    const run = (...args: string[]) => spawnSync(process.execPath, ['scripts/docs-archive.mjs', '--root', root, ...args], { env: scriptEnv(home, '/usr/bin:/bin'), encoding: 'utf8' });
    const check = run('map', '--check');
    expect(check.status, check.stderr).toBe(1);
    expect(check.stdout).toContain('docs/architecture-map.md: 3 sections into files of docs/architecture-map/; the file is their index');
    expect(readdirSync(join(root, 'docs'))).toEqual(['architecture-map.md']);
    expect(run('map').status).toBe(0);
    expect(readdirSync(join(root, 'docs', 'architecture-map')).sort()).toEqual(['garden-lights.md', 'sprinklers.md', 'the-kettles-timer.md']);
    const done = run('map', '--check');
    expect([done.status, done.stdout.trim().split('\n').pop()]).toEqual([0, 'Nothing is due.']);
  });
});

describe("the repository's record files", () => {
  const read = (p: string) => readFileSync(p, 'utf8');
  const listed = (dir: string) => (existsSync(dir) ? readdirSync(dir).filter((n) => n.endsWith('.md')) : []);
  const PLAYBOOK_AREAS_NOTE = 'An entry still in a file named after a release or an audit has no area in scripts/playbook-areas.json, or the regroup would not put it there: give its title its area there';

  // The public repository has neither backlog file nor publish.toml (they are its exclusions).
  it.skipIf(!existsSync('publish.toml'))('the backlog files are never published', () => {
    const exclude = /^exclude\s*=\s*\[([^\]]*)\]/m.exec(read('publish.toml'))?.[1] ?? '';
    const names = [...exclude.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    expect(names).toEqual(expect.arrayContaining(['backlog.md', 'backlog-archive.md']));
  });

  it.skipIf(!existsSync('backlog.md'))("backlog.md and its archive are in the house standards' form: open entries in one, closed ones in the other, each id once", () => {
    const [backlog, archive] = [read('backlog.md'), read('backlog-archive.md')];
    expect(backlogProblems(backlog, archive)).toEqual([]);
    // Both files are read whole: an entry the parts do not see would pass every check above.
    expect(parseBacklog(archive).sections.flatMap((s) => s.items).length).toBeGreaterThan(1800);
  });

  it('CHANGELOG.md and docs/changelog/: each version in one file, in its series, and nothing older than the cut left', () => {
    const changelog = read('CHANGELOG.md');
    const archives = Object.fromEntries(listed('docs/changelog').map((n) => [n, read(join('docs/changelog', n))]));
    expect(changelogVersionsTwice({ 'CHANGELOG.md': changelog, ...archives })).toEqual([]);
    for (const [name, text] of Object.entries(archives)) {
      const wrong = [...text.matchAll(/^## \[(\d+)\.(\d+)\.(\d+)\]/gm)].map((m) => [Number(m[1]), Number(m[2]), Number(m[3])]).filter((x) => changelogFile(x) !== name);
      expect(wrong, `${name} holds versions of another series`).toEqual([]);
    }
    if (Object.keys(archives).length) {
      const r = archiveChangelog(changelog, archives);
      expect(r.moved, 'Run node scripts/docs-archive.mjs changelog').toEqual([]);
      expect(r.changelog === changelog, 'The foot of CHANGELOG.md does not link every file of docs/changelog/: run node scripts/docs-archive.mjs changelog').toBe(true);
    }
  });

  // A version moved from CHANGELOG.md into docs/changelog/ is two folders deeper: a link it had to a file of the
  // repository then leads nowhere, as one to docs/audit-2026-09-19-exposure.md did (HB-1632).
  it('every link to a file in docs/changelog/ leads to one', () => {
    const astray = listed('docs/changelog').flatMap((n) => [...read(join('docs/changelog', n)).matchAll(/\]\(([^)\s#]+)(?:#[^)]*)?\)/g)]
      .map((m) => m[1]!).filter((to) => !/^[a-z]+:/.test(to) && !existsSync(join('docs/changelog', to))).map((to) => `${n}: ${to}`));
    expect(astray).toEqual([]);
  });

  // Only the entries still in a file the regroup empties (named after a release or an audit): once those files are
  // gone, the mapping's titles have done their work, and an entry retitled or moved since needs no line in it.
  it.skipIf(!existsSync('scripts/playbook-areas.json'))('the playbook by area: every entry still in a file named after a release has its area, and the regroup puts it there', () => {
    const files = Object.fromEntries(listed('docs/troubleshooting').map((n) => [n, read(join('docs/troubleshooting', n))]));
    const mapping = JSON.parse(read('scripts/playbook-areas.json')) as { from: string[]; areas: Record<string, string>; entries: Record<string, string> };
    const r = regroupPlaybook(read('docs/troubleshooting.md'), files, mapping);
    expect(r.errors).toEqual([]);
    const after: Record<string, string> = { ...files, ...r.writes };
    for (const n of r.removes) delete after[n];
    const inArea = new Map<string, Set<string>>();
    for (const [n, t] of Object.entries(after)) {
      const base = n.replace(/(-\d+)?\.md$/, '');
      for (const title of entryTitles(areaBody(t))) inArea.set(base, (inArea.get(base) ?? new Set()).add(title));
    }
    const toMove = Object.entries(files).filter(([n]) => mapping.from.includes(n.replace(/(-\d+)?\.md$/, ''))).flatMap(([, t]) => entryTitles(areaBody(t)));
    const astray = toMove.filter((title) => !inArea.get(mapping.entries[title] ?? '')?.has(title));
    expect(astray, `${PLAYBOOK_AREAS_NOTE}`).toEqual([]);
    for (const [n, t] of Object.entries(after)) expect(Buffer.byteLength(t), n).toBeLessThanOrEqual(PLAYBOOK_MAX_BYTES);
    // The playbook is by area (the owner, 2026-12-04): a file named after a release is one the regroup moves.
    const released = Object.entries(files).filter(([, t]) => /^# Troubleshooting: .*\bv\d+\.\d+\.\d+/m.test(t)).map(([n]) => n.replace(/(-\d+)?\.md$/, ''))
      .filter((base) => !mapping.from.includes(base));
    expect(released, 'A playbook file is named after a release: put its entries in the files of their areas').toEqual([]);
  });

  // A regroup run twice over the same entries once gave 1,550 entries for 1,518 (the review of 2026-12-05).
  it('each entry of the playbook is there once: no title is in two places', () => {
    const seen = new Map<string, string[]>();
    for (const n of listed('docs/troubleshooting')) for (const title of entryTitles(areaBody(read(join('docs/troubleshooting', n))))) seen.set(title, [...(seen.get(title) ?? []), n]);
    const twice = [...seen].filter(([, at]) => at.length > 1).map(([title, at]) => `"${title}": ${at.join(', ')}`);
    expect(twice, 'An entry is in the playbook twice: keep one').toEqual([]);
  });

  it('the map, once split: the index links every section file, none is past its size, no section is in the index', () => {
    const files = Object.fromEntries(listed('docs/architecture-map').map((n) => [n, read(join('docs/architecture-map', n))]));
    if (!Object.keys(files).length) return;
    const r = refreshMap(read('docs/architecture-map.md'), files);
    expect(r.errors).toEqual([]);
    expect(r.index === read('docs/architecture-map.md'), "The map's index does not link its section files: run node scripts/docs-archive.mjs map").toBe(true);
  });

  it('the playbook, once split: the index lists every area file, each file says what its area covers, no file is past its size, no entry is in the index', () => {
    const files = Object.fromEntries(listed('docs/troubleshooting').map((n) => [n, read(join('docs/troubleshooting', n))]));
    if (!Object.keys(files).length) return;
    const r = refreshPlaybook(read('docs/troubleshooting.md'), files);
    expect(r.errors).toEqual([]);
    // The index shows it (HB-1632), and an area's parts each say it, as the regroup writes them.
    expect(Object.keys(files).filter((n) => !areaCovers(files[n]!)), 'An area file has no "Covers: …" line under its title: say in it what the area covers').toEqual([]);
    expect(r.index === read('docs/troubleshooting.md'), "The index's list of areas is not the area files': run node scripts/docs-archive.mjs playbook").toBe(true);
  });
});

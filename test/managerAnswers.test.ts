import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ANSWER_CHARS, answerText, DEFINITION_CHARS } from '../src/mgmt/answer.js';
import { agentFilesOnDisk } from './helpers/agentFilesOnDisk.js';
import { AS_OWNER, managerDoor } from './helpers/managerDoor.js';

/**
 * What the Hatchabot agent is given to answer from (HB-2144). Every answer of its tools was the
 * first 12,000 characters of the JSON, with nothing said: a log without its newest lines, a list
 * without its last rows, a file without its end, which its next change then took out of the file.
 */
const KITCHEN = { id: 't1', name: 'Kitchen', slug: 'kitchen' };
let dir = '';
beforeEach(() => { dir = realpathSync(mkdtempSync(join(tmpdir(), 'hb-answers-'))); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

/** A year of notes, at least `chars` long, its last section the one that matters. */
const playbook = (chars: number) => {
  const lines = ['# Kitchen', '', '## Operating notes'];
  for (let i = 1; lines.join('\n').length < chars; i++) lines.push(`- Note ${i}: when someone asks for supper on a school night, offer three dishes that take under half an hour.`);
  return [...lines, '', '## Allergies', '- Noor cannot eat peanuts or sesame.', ''].join('\n');
};

describe('an answer too long to give whole', () => {
  it.each([[50], [200]])('get_logs, %i lines: the newest are kept, and it says how many of how many', async (lines) => {
    const w = await managerDoor([KITCHEN]);
    const log = Array.from({ length: 500 }, (_, i) => `2026-12-27T08:00:00.000Z [agent/embedded] turn ${i + 1} finished provider=openai ${'detail='.padEnd(200, 'x')}`);
    log[log.length - 1] = '2026-12-27T08:08:20.000Z [telegram] ERROR sendMessage failed: 401 Unauthorized (bot token refused)';
    (w.provider as { logs: unknown }).logs = async (_ref: string, n: number) => log.slice(-n).join('\n');
    const answer = JSON.parse(await w.tool('get_logs', { agent: 'Kitchen', lines })) as { cut: string; log: string };
    const given = answer.log.split('\n');
    expect(given.at(-1)).toBe(log.at(-1));
    expect(given).toEqual(log.slice(-given.length));
    expect(answer.cut).toBe(`log: the last ${given.length} of ${lines} lines`);
    // A short one is what it was.
    expect(JSON.parse(await w.tool('get_logs', { agent: 'Kitchen', lines: 5 }))).toBe(log.slice(-5).join('\n'));
  });

  it('get_model_scorecard: whole rows, and how many of how many', async () => {
    const w = await managerDoor(Array.from({ length: 40 }, (_, i) => ({ id: `t${i}`, name: `Agent ${i}`, slug: `agent-${i}` })));
    const text = await w.tool('get_model_scorecard', { limit: 41 });
    const answer = JSON.parse(text) as { cut: string; rows: Array<Record<string, unknown>>; omitted: number };
    expect(text.length).toBeLessThanOrEqual(ANSWER_CHARS);
    expect(answer.rows.length).toBeGreaterThan(10);
    expect(answer.cut).toBe(`rows: the first ${answer.rows.length} of 41`);
    expect(answer.omitted).toBe(41 - answer.rows.length);
    const all = (await w.f.inject({ method: 'GET', url: '/v1/model-scorecard?limit=41', headers: AS_OWNER })).json().rows as unknown[];
    expect(answer.rows).toEqual(all.slice(0, answer.rows.length));
  });

  it('list_agents: all of a large household, not the first 50', async () => {
    const w = await managerDoor(Array.from({ length: 60 }, (_, i) => ({ id: `t${i}`, name: `Agent ${i}`, slug: `agent-${i}` })));
    expect(JSON.parse(await w.tool('list_agents'))).toHaveLength(61); // and itself
    expect(JSON.parse(await w.tool('list_agents', { limit: 3 }))).toHaveLength(3);
  });

  it('read_source: `to` is the last line that is there, and asking again from the next one goes on', async () => {
    const w = await managerDoor([KITCHEN]);
    type Source = { cut: string; from: number; to: number; text: string };
    const numbers = (s: Source) => s.text.split('\n').map((l) => Number(l.split('\t')[0]));
    const path = 'src/providers/localDockerProvider.ts';
    const first = JSON.parse(await w.tool('read_source', { path })) as Source;
    expect(first.to).toBeLessThan(400);
    expect(numbers(first)).toEqual(Array.from({ length: first.to }, (_, i) => i + 1));
    expect(first.cut).toBe(`lines 1 to ${first.to} of the lines 1 to 400 asked for; ask again from ${first.to + 1} for the rest`);
    const next = JSON.parse(await w.tool('read_source', { path, from: first.to + 1, to: first.to + 20 })) as Source;
    expect(next.cut).toBeUndefined();
    expect(numbers(next)).toEqual(Array.from({ length: 20 }, (_, i) => first.to + 1 + i));
    // One line too long by itself (a built file) is cut, and does not stand in the way of the next.
    const long = JSON.parse(answerText('read_source', { path, from: 7, to: 9, lines: 9, text: `7\t${'x'.repeat(30_000)}\n8\tb\n9\tc` })) as Source;
    expect(long.to).toBe(7);
    expect(long.cut).toMatch(/^line 7 alone, the first [\d,]+ of 30,002 characters of the lines 7 to 9 asked for; ask again from 8 for the rest$/);
    // A folder's names are not numbered, and asking from a later one gives the same names again.
    const names = Array.from({ length: 900 }, (_, i) => `a-file-of-the-source-${i}.test.ts`).join('\n');
    const folder = JSON.parse(answerText('read_source', { path: 'test', from: 1, to: 900, lines: 900, text: names })) as Source;
    expect(folder.cut).toBe(`the first ${folder.text.split('\n').length} of the 900 names in this folder`);
  });

  it('a line longer than an answer does not hide what is beyond it: what fits of it is given', () => {
    const long = 'x'.repeat(13_000), log = [...Array.from({ length: 48 }, (_, i) => `line ${i}`), long, 'the newest'].join('\n');
    const given = JSON.parse(answerText('get_logs', log)) as { cut: string; log: string };
    expect(log.endsWith(given.log)).toBe(true);
    expect(given.log.length).toBeGreaterThan(10_000);
    expect(given.cut).toBe(`log: the last ${given.log.length.toLocaleString('en-US')} of ${log.length.toLocaleString('en-US')} characters`);
    const memory = `# Memory\n${'y'.repeat(30_000)}`;
    const file = JSON.parse(answerText('read_agent_file', { name: 'MEMORY.md', content: memory })) as { content: string };
    expect(memory.startsWith(file.content)).toBe(true);
    expect(file.content.length).toBeGreaterThan(20_000);
  });

  it('a link is there whole or not at all', () => {
    const report = { id: 'r1', issueUrl: `https://example.com/new?body=${'a'.repeat(9_000)}`, body: 'b '.repeat(5_000), reviewPath: '/#report=r1' };
    const given = JSON.parse(answerText('prepare_problem_report', report)) as typeof report & { cut: string };
    expect(given.issueUrl).toBe('');
    expect(given.reviewPath).toBe('/#report=r1');
    expect(given.cut).toContain('issueUrl: a link of 9,029 characters, too long for this answer');
  });

  it('whatever its shape, it is JSON of about the same length, and says it was cut', () => {
    // A generator of its own, so a failure comes back.
    let seed = 1227;
    const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    const make = (depth: number): unknown => {
      const k = random();
      if (depth > 2 || k < 0.35) return ['a\n', '"', '🙂', '\u0001', 'word '][Math.floor(random() * 5)]!.repeat(Math.floor(random() ** 3 * 3000));
      if (k < 0.5) return random() * 1e9;
      if (k < 0.75) return Array.from({ length: Math.floor(random() * 12) }, () => make(depth + 1));
      return Object.fromEntries(Array.from({ length: Math.floor(random() * 12) }, (_, i) => [`k${i}`, make(depth + 1)]));
    };
    let cut = 0;
    for (let i = 0; i < 300; i++) {
      const data = make(0), text = answerText('any', data), whole = JSON.stringify(data);
      if (whole.length <= ANSWER_CHARS) { expect(text).toBe(whole); continue; }
      cut++;
      const answer = JSON.parse(text) as { cut: string };
      expect(answer.cut).toMatch(/the (first|last) [\d,]+ of [\d,]+/);
      expect(text.length, answer.cut).toBeLessThan(ANSWER_CHARS + 1000);
      expect(text).not.toMatch(/\\ud83d(?!\\ude42)/); // no half of an emoji
    }
    expect(cut).toBeGreaterThan(50);
  });
});

describe('an agent’s instructions, longer than one answer', () => {
  it('are given whole up to what a change of them may be, and a line added keeps the rest', async () => {
    const w = await managerDoor([KITCHEN]);
    const file = join(agentFilesOnDisk(w.provider, w.refs[0]!, 'kitchen', dir), 'AGENTS.md');
    const before = playbook(DEFINITION_CHARS - 200);
    expect(before.length).toBeGreaterThan(DEFINITION_CHARS - 300);
    expect(before.length).toBeLessThanOrEqual(DEFINITION_CHARS);
    writeFileSync(file, before);
    const { content, cut } = JSON.parse(await w.tool('read_agent_file', { agent: 'Kitchen', file: 'AGENTS.md' })) as { content: string; cut?: string };
    expect(cut).toBeUndefined();
    expect(content).toBe(before);
    expect(await w.tool('update_definition', { agent: 'Kitchen', agents_md: `${content}- On Fridays, answer in Dutch.\n` })).toMatch(/Filed for the owner's approval/);
  });

  it('too long for that are given in part, saying so, and are not replaced from it', async () => {
    const w = await managerDoor([KITCHEN]);
    const file = join(agentFilesOnDisk(w.provider, w.refs[0]!, 'kitchen', dir), 'AGENTS.md');
    const before = playbook(DEFINITION_CHARS + 1);
    writeFileSync(file, before);
    const { content, cut } = JSON.parse(await w.tool('read_agent_file', { agent: 'Kitchen', file: 'AGENTS.md' })) as { content: string; cut: string };
    expect(before.startsWith(content)).toBe(true);
    expect(cut).toContain(`the first ${content.length.toLocaleString('en-US')} of ${before.length.toLocaleString('en-US')} characters`);
    const r = await w.answer('update_definition', { agent: 'Kitchen', agents_md: `${content}\n- On Fridays, answer in Dutch.\n` });
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toMatch(/Nothing was filed: "Kitchen"'s AGENTS\.md is 2\d,\d{3} characters.*under Personality/);
    expect(await w.cards()).toEqual([]);
    // Its other file is not in the way.
    expect(await w.tool('update_definition', { agent: 'Kitchen', soul: '# Kitchen\nKind and brief.\n' })).toMatch(/Filed for the owner's approval/);
  });
});

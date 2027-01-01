import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
// @ts-expect-error — plain JavaScript, the gate's own script
import { checkFormat, formatProblems } from '../scripts/check-format.mjs';

/** scripts/check-format.mjs, the gate's format check (HB-2245). */
describe('the format check', () => {
  it('finds nothing in this repository', () => {
    const { checked, problems } = checkFormat(process.cwd());
    expect(problems).toEqual([]);
    expect(checked).toBeGreaterThan(1500);
  });

  it.each([
    ['a.ts', 'one\ntwo\n', []], ['a.ts', '', []],
    ['a.ts', 'one \ntwo\t\n', ['1: ends in a space or a tab', '2: ends in a space or a tab']],
    ['a.ts', 'one\r\n', ['1: has a carriage return']],
    ['a.ts', 'one\ntwo', ['2: does not end in a line break']],
    ['a.ts', 'one\n\n', ['2: is an empty line at the end of the file']],
    ['a.ts', '\uFEFFone\n', ['1: starts with a byte order mark']],
    ['a.ts', `${'<'.repeat(7)} HEAD\none\n${'>'.repeat(7)} theirs\n`, ["1: is a merge's conflict marker", "3: is a merge's conflict marker"]],
    ['a.ts', '\tone\n  \ttwo\n', ['1: is indented with a tab', '2: is indented with a tab']],
    // A tab that is no indentation, and a shell script's own.
    ['a.ts', 'one\ttwo\n', []], ['a.sh', '\tone\n', []],
  ])('%s with %j: %j', (path, text, problems) => { expect(formatProblems(path, text)).toEqual(problems); });

  it('runs in CI, and house.toml names the job of each line of the Gate block', () => {
    expect(readFileSync('.github/workflows/ci.yml', 'utf8')).toMatch(/^ {8}run: npm run check:format$/m);
    const block = /^## Gate\n+```sh\n([\s\S]*?)```/m.exec(readFileSync('AGENTS.md', 'utf8'))![1]!.trim().split('\n');
    const table = /^\[gate\]\n([\s\S]*?)\n\n/m.exec(readFileSync('house.toml', 'utf8'))![1]!;
    expect([...table.matchAll(/^"(.+?)" = /gm)].map((m) => m[1])).toEqual(block);
    expect(block).toContain('npm run -s check:format');
  });
});

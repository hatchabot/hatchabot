import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

/**
 * CI's `test` job is a matrix of shards (HB-1640): on the public repo four,
 * each `vitest run --shard=N/4`, since one job on GitHub's four-vCPU runners
 * ran out of time a sixth of the way through the suite; on the dev repo one,
 * the whole suite, named `test` as before. A shard missing from the list, or a
 * count that is not the list's, leaves files that no job runs, and nothing
 * fails; a step every shard ran would run four times. Read from the
 * workflow's text, as test/privacyCi.test.ts reads it.
 */
const ROOT = resolve(import.meta.dirname, '..');
const ci = readFileSync(join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');

/** The test job's lines: from `  test:` to the next job. */
const job = (() => {
  const lines = ci.split('\n');
  const at = lines.indexOf('  test:');
  const end = lines.findIndex((l, i) => i > at && /^ {2}[\w-]+:\s*$/.test(l));
  return lines.slice(at, end < 0 ? undefined : end);
})();

/** Its steps, each its lines, from its `- ` to the next. */
const steps = job.slice(job.indexOf('    steps:') + 1).reduce<string[][]>((all, l) => {
  if (/^ {6}- /.test(l)) all.push([l]);
  else if (/^ {8}/.test(l)) all.at(-1)!.push(l);
  return all;
}, []).map((s) => s.join('\n'));

describe('CI\'s test job runs the suite in shards (HB-1640)', () => {
  it('reads the job', () => {
    expect(job.length).toBeGreaterThan(20);
    expect(steps.length).toBeGreaterThan(5);
  });

  it('the public repo has shards 1 to N, the dev repo one, and the hosted runner is the public repo\'s', () => {
    const matrix = job.find((l) => /^ {8}shard: /.test(l));
    const m = /^ {8}shard: \$\{\{ fromJSON\(github\.repository == '([\w./-]+)' && '(\[[\d, ]+\])' \|\| '(\[[\d, ]+\])'\) \}\}$/.exec(matrix ?? '');
    expect(m, matrix).not.toBeNull();
    const [, repo, pub, dev] = m!;
    const shards = JSON.parse(pub!) as number[];
    expect(shards.length).toBeGreaterThan(1);
    expect(shards).toEqual(shards.map((_, i) => i + 1));
    expect(JSON.parse(dev!)).toEqual([1]);
    expect(job).toContain(`    runs-on: \${{ github.repository == '${repo}' && 'ubuntu-latest' || 'hatchabot-dev' }}`);
    // One shard failing says nothing of the others: every one runs to its end.
    expect(job).toContain('      fail-fast: false');
  });

  it('one job alone is named `test`, as before; shards say which they are', () => {
    expect(job).toContain("    name: ${{ strategy.job-total > 1 && format('test ({0}/{1})', matrix.shard, strategy.job-total) || 'test' }}");
  });

  it('the suite runs once, split by the shard and the count of jobs; the rest in the first shard alone', () => {
    const suite = steps.filter((s) => /\bnpm test\b|\bvitest\b/.test(s));
    expect(suite).toEqual(['      - run: npm test -- --shard=${{ matrix.shard }}/${{ strategy.job-total }}']);
    const once = steps.filter((s) => /\bnpm run typecheck\b|\bnpm run e2e\b|release consistency/.test(s));
    expect(once).toHaveLength(3);
    for (const s of once) expect(s).toMatch(/^ {6}- if: matrix\.shard == 1\n/);
    // Only setting up, the suite and a failure's report run in every shard.
    const everyShard = steps.filter((s) => !/^ {6}- if: /.test(s));
    expect(everyShard.map((s) => /uses: (actions\/[\w-]+)@|run: (.*)/.exec(s)!.slice(1).find(Boolean)))
      .toEqual(['actions/checkout', 'actions/setup-node', 'npm ci', 'npm test -- --shard=${{ matrix.shard }}/${{ strategy.job-total }}']);
  });

  it('a failed shard\'s report is named for its shard, so two failing do not clash', () => {
    const upload = steps.find((s) => s.includes('actions/upload-artifact@'));
    expect(upload).toMatch(/^ {6}- if: failure\(\)\n/);
    expect(upload).toContain('          name: test-results-${{ matrix.shard }}');
  });
});

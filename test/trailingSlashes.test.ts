import { describe, expect, it } from 'vitest';
import { withoutTrailingSlashes } from '../src/domain/trailingSlashes.js';
import { endpointKey } from '../src/orchestrator/machines/hosts.js';
import { localModelListed } from '../src/orchestrator/sources/warmModels.js';

describe('withoutTrailingSlashes (HB-1691)', () => {
  it('takes the slashes at the end and nothing else', () => {
    for (const [given, wanted] of [
      ['', ''], ['/', ''], ['///', ''], ['a', 'a'], ['a/', 'a'], ['a///', 'a'],
      ['/v1/agents/kitchen/ui', '/v1/agents/kitchen/ui'], ['/v1/agents/kitchen/ui/', '/v1/agents/kitchen/ui'],
      ['//a//b//', '//a//b'], ['a/ ', 'a/ '], ['a/\n', 'a/\n'],
    ] as const) {
      expect(withoutTrailingSlashes(given), JSON.stringify(given)).toBe(wanted);
      expect(withoutTrailingSlashes(given), JSON.stringify(given)).toBe(given.replace(/\/+$/, ''));
    }
  });

  // The pattern it replaced tried every slash of a run in turn: this length took it minutes.
  it('reads a long run of slashes that does not end the string once', () => {
    const run = '/'.repeat(1_000_000);
    expect(withoutTrailingSlashes(`${run}x`)).toBe(`${run}x`);
    expect(withoutTrailingSlashes(`x${run}`)).toBe('x');
    expect(endpointKey(`ssh://Runner@Host${run}x`)).toBe(`ssh://runner@host${run}x`);
    expect(endpointKey(' SSH://runner@host// ')).toBe('ssh://runner@host');
  });
});

describe('localModelListed reads a tag without a pattern (HB-1691)', () => {
  it('counts a colon after the last slash as a tag, as before', () => {
    expect(localModelListed(['llama3:latest'], 'llama3')).toBe(true);
    expect(localModelListed(['llama3:latest'], 'llama3:8b')).toBe(false);
    expect(localModelListed(['llama3:8b'], 'llama3:8b')).toBe(true);
    expect(localModelListed(['host:11434/lib/llama3:latest'], 'host:11434/lib/llama3')).toBe(true);
    expect(localModelListed(['lib/llama3:latest'], 'lib/llama3:')).toBe(false);
    for (const model of ['a', 'a:b', 'a/b', 'a:b/c', 'a/b:c', ':', '/', 'a:/', 'a/:', '', 'a:b/c:d', 'a\n:b']) {
      const tagged = /:[^/]*$/.test(model);
      expect(localModelListed([`${model}:latest`], model), JSON.stringify(model)).toBe(!tagged);
    }
  });

  it('reads a long run of colons before a slash once', () => {
    const model = `${':'.repeat(1_000_000)}/m`;
    expect(localModelListed([`${model}:latest`], model)).toBe(true);
  });
});

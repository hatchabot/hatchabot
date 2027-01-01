import { describe, expect, it } from 'vitest';
import { checkpointMemory } from '../src/orchestrator/memory/checkpoint.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { onCommand } from './helpers/modelCommands.js';

/** What a checkpoint that did not save says went wrong, in the source's own words when it gave any. */
describe('why a checkpoint did not save', () => {
  it.each([
    ['what it printed as an error', '', 'out of credits', 'out of credits'],
    ['what it answered, with no error printed', 'the key has expired', '', 'the key has expired'],
    ['the error, when it printed both', 'half an answer', 'out of credits', 'out of credits'],
    ['a general reason, when it said nothing', '', '', 'the AI source could not complete the turn (out of credits, expired, or unreachable?)'],
  ])('is %s', async (_what, stdout, stderr, detail) => {
    const provider = new MockProvider();
    onCommand(provider, (argv) => (argv[0] === 'agent' ? { code: 1, stdout, stderr } : undefined));
    expect(await checkpointMemory(provider, 'mock://a', 'a', () => {})).toEqual({ ok: false, changed: undefined, detail });
  });
});

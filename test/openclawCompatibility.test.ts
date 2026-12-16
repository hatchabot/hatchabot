import { releaseLabels } from './fixtures/openclawReleases.js';
import { describe, expect, it } from 'vitest';
import { buildConfigCommands, hasModelPolicy, memoryKeyPrefix, needsPortHeal } from '../src/openclaw/configWriter.js';
import { supportsConsoleIdentity } from '../src/openclaw/consoleIdentity.js';
import { conversationDeliverySupported } from '../src/orchestrator/schedules/crons.js';
import { needsSharedEmbedder } from '../src/orchestrator/machines/buildFailure.js';
import { promptFiles } from '../src/orchestrator/usage/tokenHealth.js';

// Synthetic runtime labels. The month-level questions accept a bare year.month,
// tools and embedding need a patch number, and Talk needs a stable release.
const fixtures: Array<[
  version: string | undefined, movedMemory: boolean, modelPolicy: boolean, consoleIdentity: boolean,
  conversationDelivery: boolean, talkOwner: boolean, sharedEmbedder: boolean | undefined, omitsTools: boolean,
]> = [
  [undefined,         false, false, false, false, false, undefined, false],
  ['unlabelled',      false, false, false, false, false, undefined, false],
  ['v2026.9.8',       true,  true,  true,  true,  true,  true,      true],
  ['2025.12.31',      false, false, false, false, false, false,     false],
  ['2026.7.99',       false, false, false, false, false, false,     false],
  ['2026.8.0',        true,  false, false, false, false, true,      false],
  ['2026.8.99',       true,  false, false, false, false, true,      false],
  ['2026.9',          true,  true,  true,  true,  false, undefined, false],
  ['2026.9.0',        true,  true,  true,  true,  false, true,      false],
  ['2026.9.5',        true,  true,  true,  true,  false, true,      false],
  ['2026.9.6',        true,  true,  true,  true,  false, true,      true],
  ['2026.9.7',        true,  true,  true,  true,  false, true,      true],
  ['2026.9.8',        true,  true,  true,  true,  true,  true,      true],
  ['2026.9.8-12',     true,  true,  true,  true,  true,  true,      true],
  ['2026.9.8-rc.2',   true,  true,  true,  true,  false, true,      true],
  ['2026.10.1extra',  true,  true,  true,  true,  false, true,      true],
  ['2027.1.0',        true,  true,  true,  true,  true,  true,      true],
  ['12026.1.0',       false, false, false, false, false, true,      true],
];

describe('OpenClaw release capabilities (HB-1668)', () => {
  it('keeps TOOLS.md when a malformed usage report carries a non-string label', () => {
    const files = { 'TOOLS.md': 34 };
    const report = JSON.parse('{"ocv":["2026.9.8"]}');
    expect(promptFiles(files, report.ocv)).toBe(files);
  });

  it.each(fixtures)('preserves the supported features for %s', (version, memory, models, identity, delivery, talk, shared, omitsTools) => {
    expect(memoryKeyPrefix(version)).toBe(memory ? 'memory.search' : 'agents.defaults.memorySearch');
    expect(needsPortHeal(version)).toBe(memory);
    expect(hasModelPolicy(version)).toBe(models);
    expect(supportsConsoleIdentity(version)).toBe(identity);
    expect(conversationDeliverySupported(version)).toBe(delivery);
    const commands = buildConfigCommands({ agentId: 'recipe', authMode: 'api-key', openclawVersion: version });
    expect(commands.some(c => c.stdin === '{"talk":{"agentId":"recipe"}}')).toBe(talk);
    expect(needsSharedEmbedder(version)).toBe(shared);
    const files = { 'AGENTS.md': 12, 'TOOLS.md': 34 };
    expect(promptFiles(files, version)).toEqual(omitsTools ? { 'AGENTS.md': 12 } : files);
  });
});

it('seeds candidate and existing image labels with their expected memory layout', () => {
  for (const { label, memory } of releaseLabels) {
    const cmds = buildConfigCommands({ agentId: 'recipe', authMode: 'api-key', openclawVersion: label,
      embed: { model: 'fixture', baseUrl: 'http://embedder.example.invalid', token: 'fixture' } });
    expect(cmds.filter(c => c.argv.at(-1) === 'openai-compatible').map(c => c.argv[2]), label).toEqual([memory + '.provider']);
  }
});

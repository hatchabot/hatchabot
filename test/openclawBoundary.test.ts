import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { boundaryFiles, executableCopies, knowsOpenClaw } from './helpers/openclawBoundary.js';

it.each([
  "'cron.triggers.enabled'", 'config.commands.ownerAllowFrom', "'agents.defaults.userTimezone'",
  "'channels.telegram.mediaMaxMb'", 'const path = `channels.${channel}.mediaMaxMb`',
  "['config', 'set', 'gateway.mode']", `run('openclaw config get gateway.mode')`,
  "const path = 'gateway.controlUi.allowedOrigins'", 'cfg.channels?.telegram?.accounts',
  'config.talk.agentId', 'c.models.providers', 'const patch = {commands: {ownerAllowFrom: ids}}',
  'cfg.commands?.ownerAllowFrom', 'cfg?.["commands"]["ownerAllowFrom"]',
  'cfg.channels[t.channel].accounts', "cfg['channels']?.[kind]?.mediaMaxMb", 'const path = `models.providers.${p}`',
])('counts config access %s', source => expect(knowsOpenClaw(source)).toBe(true));

const parser = String.raw`/^(\d+)\.(\d+)(?:\.(\d+))?(?:-\d+)?/.exec(version ?? '')`;
it.each([
  [parser, 'src/openclaw/configWriter.ts', true],
  [String.raw`info.openclawVersion?.match(/^(\d+)\.(\d+)\.(\d+)/)`, 'src/example.ts', true],
  [String.raw`openclawVersion.match(/^(\d+)\.(\d+)\.(\d+)/)`, 'src/example.ts', true],
  [String.raw`/^(\d{4})\.(\d+)/.exec(openclawVersion)`, 'src/example.ts', true],
  ["openclawVersion.split('.')", 'src/example.ts', true],
  [String.raw`/^(\d{4})\.Q[1-4]$/.test(quarter)`, 'src/openclaw/example.ts', false],
  [String.raw`/^(\d{4})\.(\d+)/.exec(invoiceNumber)`, 'src/openclaw/example.ts', false],
] as const)('recognizes release parsing in context: %s', (source, file, expected) => {
  expect.soft(knowsOpenClaw(source, file)).toBe(expected);
  expect(executableCopies(`const result = ${source};`, file).length > 0).toBe(expected);
});

it('flags each executable copy inside a listed file while allowing comments and boundary calls', () => {
  const file = 'src/orchestrator/schedules/timezone.ts';
  const comment = '// OpenClaw agents.defaults.userTimezone\n';
  expect(executableCopies(comment + "set(configKeys.timeZone); supportsConsoleIdentity(openclawVersion);", file)).toEqual([]);
  for (const line of [
    "set('agents.defaults.userTimezone');", 'set(cfg.commands?.ownerAllowFrom);',
    "set(cfg['cron'].triggers.enabled);", 'set(cfg.channels[kind].mediaMaxMb);',
    "return openclawAtLeast(openclawVersion, '2026.9.6');", `return ${parser};`,
  ]) expect(executableCopies(comment + `function check(openclawVersion) { const version = openclawVersion; ${line} }`, file)).toHaveLength(1);
});

it('scans executable source, with the same comment policy for both checks', () => {
  for (const [file, code] of [
    ['src/example.ts', '/* config.talk.agentId */ read(x); // commands.ownerAllowFrom'],
    ['scripts/example.mjs', '// commands.ownerAllowFrom'],
    ['scripts/example.sh', 'echo "# inside a word" # commands.ownerAllowFrom'],
  ] as const) {
    expect(knowsOpenClaw(code, file)).toBe(false);
    expect(executableCopies(code, file)).toEqual([]);
  }
  expect(executableCopies('apply({ commands: { other: true, ownerAllowFrom: ids } });', 'src/example.ts')).toHaveLength(1);
});

it('recognizes a copied month minimum and accepts a release passed to a boundary question', () => {
  for (const file of ['src/example.ts', 'scripts/example.mjs']) {
    expect(executableCopies("supportsConsoleIdentity('2026.9.8')", file)).toEqual([]);
    expect(executableCopies("versionBehind(openclawVersion, [2026, 9].join('.'))", file)).toHaveLength(1);
  }
});

it.each(['2026.7.1', '2026.8', '2026.9.7', '2026.9.9', '2026.10.1', '2026.11.0-beta.1', '2027.1.0'])('recognizes a copied minimum of any release, %s, by its shape (HB-2127)', release => {
  const file = 'src/orchestrator/schedules/timezone.ts';
  expect(executableCopies(`return openclawAtLeast(openclawVersion, '${release}');`, file)).toEqual([`"${release}"`]);
  const numbers = `[${release.split('-')[0]!.replaceAll('.', ', ')}]`;
  expect(executableCopies(`return atLeast(label, ${numbers}, 'stable');`, file)).toEqual([numbers]);
  expect(executableCopies(`if [[ "$OPENCLAW_VERSION" < "${release}" ]]; then exit 1; fi`, 'scripts/example.sh')).toEqual([`"${release}"`]);
});

it('takes no size, time limit or date for a release', () => {
  expect(executableCopies("if (ms > 2000 || mb <= 2048 || n === 2050 || day < '2026-09-07') stop();", 'src/openclaw/example.ts')).toEqual([]);
});

const files = boundaryFiles();

it('rejects additional executable pilot keys, minima or release parsers, including inside listed files', () => {
  const copies = files.filter(file => !['src/openclaw/compatibility.ts', 'src/openclaw/releaseLabel.mjs'].includes(file))
    .flatMap(file => executableCopies(readFileSync(file, 'utf8'), file).map(hit => `${file}: ${hit}`));
  // Remaining copies in release and runner scripts, and the live tests' own cutoff (checkpointEligible says why it is theirs).
  expect(copies).toEqual([
    "scripts/live.mjs: [2026, 9, 7]",
    "scripts/release-manifest.mjs: i.openclaw /^\\d{4}\\.\\d+\\.\\d+(-[\\w.]+)?$/",
    "scripts/runner-scenarios.mjs: 2026",
    "scripts/runner-scenarios.mjs: 2026",
    "scripts/runner-scenarios.mjs: inAgent /(\\d{4}\\.\\d+\\.\\d+(?:-\\d+)?)/",
    "scripts/runner-scenarios.mjs: v /^(\\d+)\\.(\\d+)/",
  ]);
});

it('ratchets files with OpenClaw config literals or release parsers outside the boundary (HB-1668)', () => {
  const found = files.filter(file => !file.startsWith('src/openclaw/') && knowsOpenClaw(readFileSync(file, 'utf8'), file));
  expect(found).toEqual([
    "scripts/browser-cost.mjs",
    "scripts/browser-scenarios.mjs",
    "scripts/core-scenarios.mjs",
    "scripts/google-scenarios.mjs",
    "scripts/live.mjs",
    "scripts/public-access-mutants.mjs", // quotes configWriter.ts's own lines, to change them
    "scripts/release-manifest.mjs",
    "scripts/runner-scenarios.mjs",
    "scripts/skills-scenarios.mjs",
    "scripts/telegram-live-helpers.mjs",
    "scripts/telegram-scenarios.mjs",
    "src/cli.ts",
    "src/ops/opsDrift.ts",
    "src/orchestrator/agentSecrets/botTokenStep.ts",
    "src/orchestrator/console/consoleAccess.ts",
    "src/orchestrator/google/accessOverview.ts",
    "src/orchestrator/members/members.ts",
    "src/orchestrator/memory/compaction.ts",
    "src/orchestrator/skills/skillTrials.ts",
    "src/orchestrator/skills/skillsStatus.ts",
    "src/orchestrator/sources/runtimePins.ts",
    "src/orchestrator/transfer/adopt.ts",
    "src/orchestrator/transfer/openclawImport.ts",
    "src/orchestrator/usage/usage.ts",
    "src/orchestrator/voice/voice.ts",
  ]);
});

it.each([
  ['scripts/runtime-pins.mjs', "function copy(v) { return cmp(v, parse('2026.8.0')); }"],
  ['scripts/candidate-gate.sh', 'if [[ "$OPENCLAW_VERSION" < "2026.8.0" ]]; then exit 1; fi'],
])('counts a second minimum in the shipped script %s', (file, copy) => {
  expect(files).toContain(file);
  const code = readFileSync(file, 'utf8');
  expect(knowsOpenClaw(copy, file)).toBe(true);
  expect(executableCopies(code + '\n' + copy, file)).toHaveLength(executableCopies(code, file).length + 1);
});

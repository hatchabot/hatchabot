import { runInNewContext } from 'node:vm';
import { expect, it, vi } from 'vitest';
import { allowlistScrubScript } from '../src/orchestrator/members/members.js';
import { buildConfigCommands } from '../src/openclaw/configWriter.js';
import { answerCommand } from './helpers/answerCommand.js';
import { makeWorld, seedRunningAgent } from './support/world.js';

vi.mock('../src/openclaw/compatibility.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/openclaw/compatibility.js')>();
  return {
    ...real,
    configKeys: { ...real.configKeys, commandOwners: 'access.ownerAllowFrom' },
    channelMediaLimitKey: (kind: string) => `apps.${kind}.files.limit`,
  };
});

// Run the emitted node -e body with an in-memory volume. Other config
// sections and credentials are absent, just as on an agent using only these keys.
function runConfigScript(script: string, config: object) {
  const match = /^node -e '([\s\S]+)'(?: (.*))?$/.exec(script)!;
  let saved = JSON.stringify(config);
  let stdout = '';
  const fs = {
    existsSync: (path: string) => path.endsWith('/openclaw.json'),
    readFileSync: () => saved,
    openSync: () => 1,
    writeFileSync: (_fd: number, data: string) => { saved = data; },
    closeSync() {}, renameSync() {}, unlinkSync() {},
  };
  runInNewContext(match[1]!, {
    require: (mod: string) => mod === 'fs' ? fs : { randomUUID: () => 'temp' },
    process: { argv: ['node', ...(match[2]?.split(' ') ?? [])], stdout: { write: (s: string) => { stdout += s; } } },
  });
  return { stdout, saved: JSON.parse(saved) };
}

it('removes the command owner from the configured path with only its new parent present', () => {
  const config = { access: { ownerAllowFrom: ['telegram:123', 'telegram:456'] } };
  const script = allowlistScrubScript([{ channel: 'telegram', acct: 'recipe', id: '123', cred: '/missing' }]);
  expect(runConfigScript(script, config).saved.access.ownerAllowFrom).toEqual(['telegram:456']);
});

it('reads command owners and backfills only existing cap parents through the writer paths', async ({ onTestFinished }) => {
  const w = await makeWorld();
  onTestFinished(() => w.f.close());
  const id = await seedRunningAgent(w, { ownerChannelUserId: '123' });
  w.store.insertChannel({ id: 'c-slack', agentId: id, kind: 'slack', accountId: 'kitchen', secretRef: 'chan/slack', deepLink: 'https://example.org/kitchen', createdAt: 'now' });
  const stale = ['telegram:456'];
  const seed = buildConfigCommands({ agentId: 'kitchen', authMode: 'api-key', commandOwners: stale });
  const ownerSeed = seed.find(cmd => cmd.argv[2] === 'access.ownerAllowFrom');
  expect(ownerSeed?.argv).toEqual(['config', 'set', 'access.ownerAllowFrom', JSON.stringify(stale)]);
  const config = { access: { ownerAllowFrom: JSON.parse(ownerSeed!.argv[3]!) } };
  await w.routes!.services.schedules.sweeps.retargetCronSweep();
  const reads = w.provider.execLog.filter(([verb]) => verb === 'sh').map(([, script]) => script!);
  const owners = reads.find(script => script.includes('ownerAllowFrom'))!;
  const caps = reads.find(script => script.includes('const missing = []'))!;
  const read = runConfigScript(owners, config).stdout;
  expect(JSON.parse(read)).toEqual(stale);
  answerCommand(w.provider, 'sh ' + owners, read);
  await w.routes!.services.schedules.sweeps.retargetCronSweep();
  expect(w.provider.execLog).toContainEqual(['config', 'set', 'access.ownerAllowFrom', '["telegram:123"]', '--strict-json']);

  const slack = { files: { limit: 5 } };
  expect(runConfigScript(caps, { apps: { telegram: {}, slack } }).stdout).toBe('[]');
  expect(runConfigScript(caps, { apps: { telegram: { files: {} }, slack } }).stdout).toBe('["telegram"]');
  expect(runConfigScript(caps, { apps: { telegram: slack, slack: { files: {} } } }).stdout).toBe('["slack"]');
});

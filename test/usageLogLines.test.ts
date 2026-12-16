import { fixtureShell, readerHome } from './helpers/scriptEnv.js';
import * as liveSettings from '../src/config/liveSettings.js';
import { afterEach, onTestFinished, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Store } from '../src/store/store.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { LocalDockerProvider } from '../src/providers/localDockerProvider.js';
import { parseModelCalls, sampleAgentUsage } from '../src/orchestrator/usage/sourceUsage.js';

const OWNER = 'dev-owner';
// A line as OpenClaw writes it, behind docker's --timestamps stamp.
const line = (ts: string, status: number) =>
  `${ts} 2026-09-15T15:48:58.345+00:00 [provider-transport-fetch] [model-fetch] response provider=anthropic api=anthropic-messages model=claude-opus-4-8 status=${status} elapsedMs=458`;

async function world() {
  const store = new Store(new Database(':memory:'));
  const provider = new MockProvider();
  store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
  store.insertAIProfile({ id: 'max', ownerId: OWNER, name: 'Claude Max', vendor: 'anthropic', kind: 'subscription', model: 'claude-opus-4-8', secretRef: 'ai/max', createdAt: 'now' } as any);
  const { runtimeRef } = await provider.provision({ agentId: 'a', slug: 'pantry', workspace: { files: {}, configPatch: { agentId: 'pantry', authMode: 'api-key' } as any }, env: {} });
  await provider.start(runtimeRef);
  store.insertAgent({ id: 'a', ownerId: OWNER, name: 'Pantry', slug: 'pantry', state: 'RUNNING', aiProfileId: 'max', hostId: 'h1', persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now' } as any);
  store.setAgentRuntimeRef('a', runtimeRef);
  return { store, provider };
}

describe('two refusals in one millisecond (HB-0003)', () => {
  it('both are kept; the same log line read twice is still one', async () => {
    const { store, provider } = await world();
    const deps = { store, providerFor: () => provider };
    provider.modelCallLines = [line('2026-09-15T15:48:58.345060357Z', 429), line('2026-09-15T15:48:58.345790001Z', 429)].join('\n');
    await sampleAgentUsage(deps, store.getAgent('a')!, Date.parse('2026-09-15T16:00:00Z'));
    expect(store.limitHitsFor('max', '2026-09-15T15').map((h) => h.at)).toEqual(['2026-09-15T15:48:58.345Z', '2026-09-15T15:48:58.345Z']);
    store.addLimitHit('a', 'max', '2026-09-15T15:48:58.345Z', 'claude-opus-4-8', '2026-09-15T15:48:58.345060357Z');
    expect(store.limitHitsFor('max', '2026-09-15T15')).toHaveLength(2);
  });

  it('a database keyed the old way is rebuilt, its rows kept', () => {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE limit_hits (agent_id TEXT NOT NULL, profile_id TEXT, at TEXT NOT NULL, model TEXT, PRIMARY KEY (agent_id, at))`);
    db.prepare(`INSERT INTO limit_hits VALUES ('a', 'max', '2026-09-15T15:00:00.000Z', 'claude-opus-4-8')`).run();
    const store = new Store(db);
    store.addLimitHit('a', 'max', '2026-09-15T15:00:00.000Z', 'claude-opus-4-8', '2026-09-15T15:00:00.000400000Z');
    expect(store.limitHitsFor('max', '2026-09-15T00')).toHaveLength(2);
    new Store(db); // a restart rebuilds nothing again
    expect(store.limitHitsFor('max', '2026-09-15T00')).toHaveLength(2);
  });
});

describe('a model-call marker quoted inside another line (HB-0005)', () => {
  it('is not a call; OpenClaw\'s own lines still are', () => {
    const forged = [
      '2026-09-15T15:50:00.000000000Z 2026-09-15T15:50:00.000+00:00 [telegram] message from guest: [model-fetch] response provider=anthropic model=claude-opus-4-8 status=429',
      '2026-09-15T15:50:01.000000000Z [tools] exec output: see [model-fetch] response provider=anthropic status=429 elapsedMs=1',
      '2026-09-15T15:50:02.000000000Z hello [model-fetch] response provider=anthropic status=429',
    ];
    expect(parseModelCalls(forged.join('\n'))).toEqual([]);
    const real = [
      line('2026-09-15T15:51:00.000000000Z', 429),
      '2026-09-15T15:51:01.000000000Z [model-fetch] response provider=anthropic model=claude-opus-4-8 status=200 elapsedMs=10',
      '2026-09-15T15:51:02.000000000Z 2026-09-15T10:51:02.000-05:00 [provider-transport-fetch] [model-fetch] response provider=anthropic status=503 elapsedMs=10',
    ];
    expect(parseModelCalls(real.join('\n')).map((c) => c.status)).toEqual([429, 200, 503]);
  });
});

/** Every Docker shim runs with a private home, an explicit tool path and no inherited settings. */
function dockerFixture(tools: string[], script: string) {
  const home = readerHome('hb-usage-logs-');
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const { env } = fixtureShell(home, tools);
  vi.spyOn(liveSettings, 'serviceEnvironment').mockReturnValue(env);
  const docker = join(home, 'bin', 'docker');
  writeFileSync(docker, script, { mode: 0o700 });
  return new LocalDockerProvider({ volumeEvent: () => {}, docker, image: 'test-image:latest' });
}
afterEach(() => vi.restoreAllMocks());

describe('docker logs writing stdout and stderr in pieces (HB-0006)', () => {
  it('masks merged output before clipping a Docker client failure for the service log', async () => {
    const identity = ['guest-' + 'b'.repeat(24), 'hatchabot.invalid'].join('@');
    const provider = dockerFixture(['sh'], `#!/bin/sh\nprintf '%s\\n' '${'x'.repeat(285)}${identity} remaining diagnostic ${identity}'\nexit 126\n`);
    await expect(provider.logs('docker://hatchabot-pantry', 10)).rejects.toMatchObject({ message: 'docker unavailable: ' + 'x'.repeat(285) + '<redacted> rema' });
  });

  it('keeps complete diagnostic lines when Docker capture cuts the next identity in half', async () => {
    const identity = ['owner-' + 'a'.repeat(24), 'hatchabot.invalid'].join('@');
    const first = 'gateway started';
    const padding = 8 * 1024 * 1024 - first.length - 1 - identity.indexOf('@') - 3;
    const provider = dockerFixture(['sh'], `#!/bin/sh
printf '%s\\n' '${first}'
printf '%*s%s\\n' ${padding} '' '${identity}'
`);
    expect(await provider.logs('docker://hatchabot-pantry', 10)).toBe(first);
  });

  it('keeps the Docker error and complete lines when a runner exits 255 mid-line', async () => {
    const localPart = 'guest-' + 'c'.repeat(24);
    const provider = dockerFixture(['sh'], `#!/bin/sh
printf '%s\\n' 'gateway started' 'docker: runner disconnected' >&2
printf '%s' 'connection for ${localPart}@hatch'
exit 255
`);
    expect(await provider.logs('docker://hatchabot-pantry', 10)).toBe('gateway started\ndocker: runner disconnected');
  });

  it('a half line on one stream is not spliced onto the other\'s', async () => {
    vi.spyOn(process, 'getuid').mockReturnValue(1000);
    const identity = ['owner-' + 'a'.repeat(24), 'hatchabot.invalid'].join('@');
    // The stdout line arrives in two pieces with a stderr piece between them.
    const p = dockerFixture(['sleep'], `#!/bin/sh
printf '2026-09-15T15:52:00.000000000Z 2026-09-15T15:52:00.000+00:00 [provider-transport-fetch] [model-fe'
sleep 0.2
printf '2026-09-15T15:52:00.100000000Z [gateway] still wor' >&2
sleep 0.2
printf 'tch] response provider=anthropic model=${identity} status=429 elapsedMs=9\\n'
sleep 0.2
printf 'king\\n2026-09-15T15:52:01Z Auto-compaction failed: ${identity}\\n' >&2
`);
    const text = await p.modelCallLog('docker://hatchabot-pantry', '2026-09-15T15:00:00Z');
    expect(text).toContain('model=<redacted> status=429');
    expect(text).toContain('Auto-compaction failed: <redacted>');
    expect(parseModelCalls(text).map((c) => [c.key, c.status])).toEqual([['2026-09-15T15:52:00.000000000Z', 429]]);
  });
});

describe('a log read Docker broke off (HB-1064)', () => {
  /** A docker on a PATH of its own whose `logs` prints these lines, then exits `code`. */
  function logs(lines: string[], code: number) {
    return dockerFixture([], `#!${process.execPath}\nrequire('node:fs').writeFileSync(1, ${JSON.stringify(lines.join('\n') + '\n')});\nprocess.exitCode = ${code};\n`);
  }
  const COMPACT = '2026-09-15T15:01:00.000000000Z 2026-09-15T15:01:00.000+00:00 [agent] Auto-compaction failed: context overflow';
  /** The usage pass at 16:00, its cursor at 15:00, reading through `real`. */
  async function pass(real: LocalDockerProvider) {
    const { store, provider } = await world();
    provider.modelCallLog = ((ref: string, since: string) => real.modelCallLog(ref, since)) as never;
    store.setUsageCursor('a', '2026-09-15T15:00:00.000000000Z');
    await sampleAgentUsage({ store, providerFor: () => provider }, store.getAgent('a')!, Date.parse('2026-09-15T16:00:00Z'));
    return store;
  }

  it('cut off after a loop line and before any call: a failure, and the cursor stays for the next pass', async () => {
    const real = logs([COMPACT], 255);
    await expect(real.modelCallLog('docker://hatchabot-pantry', '2026-09-15T15:00:00.000000000Z')).rejects.toThrow(/docker logs exited 255/);
    const store = await pass(real);
    // Moved on as an idle agent's would be, it skipped 15:00–15:55 for good.
    expect(store.usageCursor('a')?.lastTs).toBe('2026-09-15T15:00:00.000000000Z');
  });

  it('cut off after only the call the cursor sits on, or a quoted marker: a failure too, the cursor stays', async () => {
    // docker's --since gives back the cursor's own line: counted last pass, not new.
    const again = logs([line('2026-09-15T15:00:00.000000000Z', 200)], 255);
    await expect(again.modelCallLog('docker://hatchabot-pantry', '2026-09-15T15:00:00.000000000Z')).rejects.toThrow(/docker logs exited 255/);
    expect((await pass(again)).usageCursor('a')?.lastTs).toBe('2026-09-15T15:00:00.000000000Z');
    // A cursor kept in milliseconds stands for its whole millisecond, as the sampler reads it.
    await expect(logs([line('2026-09-15T15:00:00.000400000Z', 429)], 255).modelCallLog('docker://hatchabot-pantry', '2026-09-15T15:00:00.000Z')).rejects.toThrow(/exited 255/);
    // A marker inside another line is no call (HB-0005), so not one read either.
    const quoted = logs(['2026-09-15T15:10:00.000000000Z [telegram] message from guest: [model-fetch] response provider=anthropic status=429'], 255);
    expect((await pass(quoted)).usageCursor('a')?.lastTs).toBe('2026-09-15T15:00:00.000000000Z');
    // The same read whole is an idle agent's, and moves on.
    expect((await pass(logs([line('2026-09-15T15:00:00.000000000Z', 200)], 0))).usageCursor('a')?.lastTs).toBe('2026-09-15T15:55:00.000000000Z');
  });

  it('cut off after a call still counts it, as far as it read; a whole read of loop lines alone still moves on', async () => {
    const cut = await pass(logs([COMPACT, line('2026-09-15T15:20:00.000000000Z', 429)], 255));
    expect(cut.usageCursor('a')?.lastTs).toBe('2026-09-15T15:20:00.000000000Z');
    expect(cut.limitHitsFor('max', '2026-09-15T15')).toHaveLength(1);
    const whole = await pass(logs([COMPACT], 0));
    expect(whole.usageCursor('a')?.lastTs).toBe('2026-09-15T15:55:00.000000000Z');
    expect(whole.loopMarks(['a'], '2026-09-15T00:00:00Z').map((m) => m.kind)).toEqual(['compactFail']);
  });
});

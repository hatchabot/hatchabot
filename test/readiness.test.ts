import { describe, expect, it, afterEach, vi } from 'vitest';
import { waitForSkillsSettled, runRebuildHook } from '../src/orchestrator/provisioning/readiness.js';
import type { RuntimeProvider } from '../src/providers/provider.js';
import { join } from 'node:path';
import { writeFileSync, chmodSync, rmSync } from 'node:fs';
import { MockProvider } from '../src/providers/mockProvider.js';
import { spawnSync } from 'node:child_process';
import { scriptEnv } from './helpers/scriptEnv.js';
import { setStepHookForTests } from '../src/orchestrator/coordination/operations.js';
import { dirs, worlds, tempDir } from './helpers/trackedWorlds.js';

/**
 * The gate exists because "healthy" and "ready" turned out to be different
 * things: an agent messaged 35s after a restore started a NEW session and
 * archived the old one, while the same agent messaged five minutes later
 * carried on. It waits for the agent to stop changing underneath us, and it is
 * bounded — a late agent beats a failed one.
 */

const noSleep = async () => {};
const provider = (outputs: string[]): RuntimeProvider => {
  let i = 0;
  return {
    exec: async () => {
      const stdout = outputs[Math.min(i++, outputs.length - 1)]!;
      return stdout === 'FAIL'
        ? { code: 1, stdout: '', stderr: 'not up yet' }
        : { code: 0, stdout, stderr: '' };
    },
  } as unknown as RuntimeProvider;
};

describe('the readiness gate waits for the agent to stop moving', () => {
  it('returns as soon as two readings match', async () => {
    const events: Array<[string, any]> = [];
    await waitForSkillsSettled(provider(['a', 'a']), 'ref', 'slug', noSleep, (e, d) => events.push([e, d]));
    expect(events[0]![0]).toBe('runtime.ready');
    expect(events[0]![1].settled).toBe(true);
    expect(events[0]![1].polls).toBe(2);
  });

  it('keeps waiting while the skill list is still changing', async () => {
    // This is the real shape: runRebuildHook installs skills seconds before the
    // agent goes live, so early readings genuinely differ.
    const events: Array<[string, any]> = [];
    await waitForSkillsSettled(provider(['a', 'ab', 'abc', 'abc']), 'ref', 'slug', noSleep,
      (e, d) => events.push([e, d]));
    expect(events[0]![1]).toMatchObject({ settled: true, polls: 4 });
  });

  it('treats a failing probe as "not ready", not as settled', async () => {
    // Two identical failures must NOT count as agreement — a CLI that can't
    // answer yet is precisely the state being waited out.
    const events: Array<[string, any]> = [];
    await waitForSkillsSettled(provider(['FAIL', 'FAIL', 'ok', 'ok']), 'ref', 'slug', noSleep,
      (e, d) => events.push([e, d]));
    expect(events[0]![1]).toMatchObject({ settled: true, polls: 4 });
  });

  it('gives up and lets the agent go live rather than blocking it', async () => {
    // Never-settling agent: refusing to go live would be an outage, so the gate
    // reports failure and stands aside.
    const events: Array<[string, any]> = [];
    let n = 0;
    const churning = { exec: async () => ({ code: 0, stdout: `changes-${n++}`, stderr: '' }) } as unknown as RuntimeProvider;
    await waitForSkillsSettled(churning, 'ref', 'slug', noSleep, (e, d) => events.push([e, d]),
      { intervalMs: 0, timeoutMs: 30 });
    expect(events.at(-1)![1].settled).toBe(false);
  });

  it('never throws, even if the provider does', async () => {
    const broken = { exec: async () => { throw new Error('docker gone'); } } as unknown as RuntimeProvider;
    await expect(
      waitForSkillsSettled(broken, 'ref', 'slug', noSleep, () => {}, { intervalMs: 0, timeoutMs: 20 }),
    ).resolves.toBeUndefined();
  });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  setStepHookForTests(undefined);
  for (const w of worlds.splice(0)) await w.f.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('the rebuild hook says when it failed (audit #088)', () => {
  /** The generated shell, run for real against a made-up hook in a sandbox. */
  const runWith = async (body: string) => {
    const root = tempDir('hook-');
    const hook = join(root, 'on-rebuild.sh');
    writeFileSync(hook, `#!/bin/bash\n${body}\n`);
    chmodSync(hook, 0o700);
    const provider = new MockProvider();
    provider.execShell = async (_ref, script) => {
      const r = spawnSync('/bin/bash', ['-c', script.replaceAll('/home/node/.openclaw/on-rebuild.sh', hook)], { env: scriptEnv(root, '/usr/bin:/bin'), encoding: 'utf8' });
      return { code: r.status ?? -1, stdout: r.stdout, stderr: r.stderr };
    };
    const events: Array<[string, Record<string, unknown>]> = [];
    await runRebuildHook({ provider } as never, 'agent-a', 'mock://agent-a', (e, d) => events.push([e, d]));
    return events;
  };

  it('a hook that exits 7 with output is logged as failed, with its code', async () => {
    const events = await runWith('echo "made-up package install failed"\nexit 7');
    expect(events.map(([e]) => e)).toEqual(['rebuild_hook.failed']);
    expect(events[0]![1]).toMatchObject({ code: 7, output: expect.stringContaining('made-up package install failed') });
  });

  it('a silent failure is logged too, and a silent success is not', async () => {
    expect((await runWith('exit 3')).map(([e, d]) => [e, d.code])).toEqual([['rebuild_hook.failed', 3]]);
    expect(await runWith('exit 0')).toEqual([]);
    expect((await runWith('echo installed')).map(([e]) => e)).toEqual(['rebuild_hook.ran']);
  });
});

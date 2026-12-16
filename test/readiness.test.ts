import { onShell } from './helpers/modelCommands.js';
import { describe, expect, it, afterEach, vi } from 'vitest';
import { waitForSkillsSettled, runRebuildHook, runOwedRebuildHook } from '../src/orchestrator/provisioning/readiness.js';
import type { RuntimeProvider } from '../src/providers/provider.js';
import { join, relative, resolve } from 'node:path';
import { writeFileSync, chmodSync, rmSync, mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { testWorld } from './helpers/testWorld.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { spawnSync } from 'node:child_process';
import { fixtureShell } from './helpers/scriptEnv.js';
import { setStepHookForTests } from '../src/orchestrator/coordination/operations.js';
import { createTrace } from '../src/orchestrator/coordination/trace.js';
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
  const embed = 'made-up-garden-embedding-value-A';
  const runWith = async (body: string, gatewayToken?: string) => {
    const root = tempDir('hook-');
    const hook = join(root, 'on-rebuild.sh');
    writeFileSync(hook, `#!/bin/bash\n${body}\n`);
    chmodSync(hook, 0o700);
    const provider = new MockProvider();
    mkdirSync(join(root, '.openclaw'));
    writeFileSync(join(root, '.openclaw/openclaw.json'), JSON.stringify({ memorySearch: { remote: { apiKey: embed } } }));
    const shell = fixtureShell(resolve(root), ['bash', 'timeout', 'tail', 'node']);
    shell.env.PATH = './bin';
    onShell(provider, async (_ref, script) => {
      const r = spawnSync('/bin/bash', ['-c', script.replaceAll('/home/node/.openclaw/on-rebuild.sh', './on-rebuild.sh')], { ...shell, encoding: 'utf8' });
      return { code: r.status ?? -1, stdout: r.stdout, stderr: r.stderr };
    });
    const events: Array<[string, Record<string, unknown>]> = [];
    const timeline: Array<[string, string, Record<string, unknown> | undefined]> = [];
    const { store, secrets, db, f } = testWorld();
    try {
      store.insertAgent({ id: 'agent-a', ownerId: 'garden-owner', name: 'Garden', slug: 'garden', state: 'RUNNING',
        aiProfileId: 'garden-model', hostId: 'garden-host', persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now' });
      db.prepare('UPDATE agents SET gateway_token = ? WHERE id = ?').run(gatewayToken ?? null, 'agent-a');
      const trace = createTrace({ store: { recordEvent: (id, event, detail) => { timeline.push([id, event, structuredClone(detail)]); } },
        info: (detail, event) => events.push([event, structuredClone(detail)]) });
      const deps = { provider, store, secrets };
      await runRebuildHook(deps, 'agent-a', 'mock://agent-a', trace());
    } finally { await f.close(); db.close(); }
    return { events, timeline };
  };

  it.each([0, 7])('masks printed credentials in the service log and timeline on exit %i', async code => {
    const token = 'made-up-garden-value';
    const url = ['https://garden:fixture', 'host.invalid/'].join('@');
    const cacheUrl = (userInfo: string) => ['redis://', userInfo, '@', 'cache.invalid/0'].join('');
    const { events, timeline } = await runWith(`echo '{}' > .openclaw/openclaw.json
echo 'diagnostic ${token} ${embed} API_KEY=fixture-value ${url} ${cacheUrl(':fixture-password')}' >&2\nexit ${code}`, token);
    const event = code ? 'rebuild_hook.failed' : 'rebuild_hook.ran';
    const detail = { agentId: 'agent-a', redacted: true, output: `diagnostic *** *** API_KEY=*** https://***:***@host.invalid/ ${cacheUrl('***:***')}\n`, ...(code ? { code } : {}) };
    expect(events).toEqual([[event, detail]]);
    expect(timeline).toEqual([['agent-a', event, detail]]);
  });

  it.each(['garden beds '.repeat(210), '花'.repeat(720)])('omits an oversized password at both sinks (%#)', async value => {
    const { events, timeline } = await runWith(`echo 'PASSWORD="${value}"'
exit 7`);
    const detail = { agentId: 'agent-a', redacted: true, code: 7, output: '[output omitted: over 2000 bytes]' };
    expect(events).toEqual([['rebuild_hook.failed', detail]]);
    expect(timeline).toEqual([['agent-a', 'rebuild_hook.failed', detail]]);
  });

  it('keeps the final failure after several kilobytes of progress', async () => {
    const { events, timeline } = await runWith(`echo '${'progress '.repeat(400)}'
echo 'No space left on device'
exit 7`);
    const detail = { agentId: 'agent-a', redacted: true, code: 7, output: 'No space left on device\n' };
    expect(events).toEqual([['rebuild_hook.failed', detail]]);
    expect(timeline).toEqual([['agent-a', 'rebuild_hook.failed', detail]]);
  });

  it('receives a 70-second hook result and allows time for the shell deadline', async () => {
    const provider = new MockProvider();
    const { store, secrets, db, f } = testWorld();
    store.insertAgent({ id: 'garden', ownerId: 'garden-owner', name: 'Garden', slug: 'garden', state: 'RUNNING',
      aiProfileId: 'garden-model', hostId: 'garden-host', persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now' });
    const log = vi.fn();
    vi.useFakeTimers();
    try {
      let timeout = 0;
      onShell(provider, async (_ref, script, options) => {
        if (!script.includes('timeout 300 bash')) return { code: 0, stdout: JSON.stringify({ salt: 'garden', keys: [] }), stderr: '' };
        timeout = options?.timeoutMs ?? 60_000;
        await new Promise(resolve => setTimeout(resolve, Math.min(70_000, timeout)));
        return { code: 0, timedOut: timeout <= 70_000, stdout: 'garden ready', stderr: '' };
      });
      const running = runRebuildHook({ provider, store, secrets }, 'garden', 'garden-ref', log);
      await vi.advanceTimersByTimeAsync(70_000);
      await running;
      expect(log).toHaveBeenCalledWith('rebuild_hook.ran', expect.objectContaining({ output: 'garden ready' }));
      expect(timeout).toBeGreaterThan(300_000);
    } finally { vi.useRealTimers(); await f.close(); db.close(); }
  });

  it('runs the hook with a relative TMPDIR containing a colon', async () => {
    const parent = mkdtempSync(join(tmpdir(), 'hook:fixture-'));
    dirs.push(parent);
    vi.stubEnv('TMPDIR', relative(process.cwd(), parent));
    expect((await runWith('echo garden')).events[0]?.[1].output).toBe('garden\n');
  });

  it('a hook that exits 7 with output is logged as failed, with its code', async () => {
    const { events } = await runWith('echo "made-up package install failed"\nexit 7');
    expect(events.map(([e]) => e)).toEqual(['rebuild_hook.failed']);
    expect(events[0]![1]).toMatchObject({ code: 7, output: expect.stringContaining('made-up package install failed') });
  });

  it('a silent failure is logged too, and a silent success is not', async () => {
    expect((await runWith('exit 3')).events.map(([e, d]) => [e, d.code])).toEqual([['rebuild_hook.failed', 3]]);
    expect((await runWith('exit 0')).events).toEqual([]);
    expect((await runWith('echo installed')).events.map(([e]) => e)).toEqual(['rebuild_hook.ran']);
  });
});

/**
 * The hook a container came up without, owed to its next start (audit #087):
 * a start handed on twice (two callers of what follows it) ran it twice at
 * once, the second while the first waited for the gateway (HB-1768).
 */
describe('an owed rebuild hook runs once per start, however often it is asked for (HB-1768)', () => {
  it('only the current container consumes the obligation when a waiting agent moves', async () => {
    const provider = new MockProvider();
    let due: string | undefined = '2026-12-01T08:00:00.000Z';
    const store = { getAgent: () => ({ rebuildHookDue: due, runtimeRef: 'mock://agent-a-moved' }), setRebuildHookDue: (_id: string, at: string | null) => { due = at ?? undefined; } };
    const hooksRun = () => provider.execLog.filter(([kind, script]) => kind === 'sh' && script!.includes('timeout 300 bash')).length;
    // The first gateway looked at is still starting, and its wait ends only once let go: both asks of it are under way together.
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => { answer = resolve; });
    const sleep = () => answered;
    let looks = 0;
    provider.status = async ref => (looks++ === 0 ? { phase: 'starting', healthy: false } : { phase: 'running', healthy: true, instanceRef: ref }) as never;
    const deps = { store, provider, sleep } as never;
    const one = runOwedRebuildHook(deps, 'agent-a', 'mock://agent-a', () => {});
    const two = runOwedRebuildHook(deps, 'agent-a', 'mock://agent-a', () => {});
    const other = runOwedRebuildHook(deps, 'agent-a', 'mock://agent-a-moved', () => {});
    answer();
    await Promise.all([one, two, other]);
    // One due value was consumed by the first waiter to see a healthy container.
    expect(hooksRun()).toBe(1);
  });
});

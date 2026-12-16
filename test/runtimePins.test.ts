import { describe, expect, it, afterEach, vi } from 'vitest';
import { clearStaleRuntimePins, clearStaleRuntimePinsWhenUp, createBootPinSweep, listRuntimePins } from '../src/orchestrator/sources/runtimePins.js';
import { as, makeWorld, seedRunningAgent, type World } from './support/world.js';
import { exportAgent, importAgent } from '../src/orchestrator/transfer/transfer.js';
import { worlds, world } from './helpers/trackedWorlds.js';
import { quietOperations } from './helpers/quietOperations.js';
import { NO_OPS_DOOR } from '../src/ops/opsServer.js';

/**
 * Stale runtime pins (runtimePins.ts): a conversation pinned to a runtime the
 * config no longer names (the pre-setup-token claude-cli) is patched back to
 * configured routing; pins the config still names, implicit ones and locked
 * sessions are left alone.
 */

const listing = (sessions: unknown[]) => ({ code: 0, stdout: JSON.stringify({ sessions }), stderr: '' });
const rt = (id: string, source = 'session-key') => ({ id, source, cloudPlacementSupported: true });

describe('stale runtime pins', () => {
  it('clears a pin to a runtime the config no longer names; leaves implicit, configured and locked ones', async () => {
    const w = await makeWorld();
    const id = await seedRunningAgent(w, { slug: 'pinned' });
    const a = w.store.getAgent(id)!;
    w.provider.execResponses.set('gateway call sessions.list', listing([
      { key: 'agent:pinned:main', agentRuntime: rt('claude-cli') },
      { key: 'agent:pinned:cron:1', agentRuntime: rt('openclaw', 'implicit') },
      { key: 'agent:pinned:group:9', agentRuntime: rt('codex'), runtimeSelectionLocked: true },
      { key: 'agent:pinned:x', agentRuntime: rt('openclaw') },
      { key: 'agent:pinned:legacy', agentRuntime: 'claude-cli' },
    ]));
    w.provider.execResponses.set('config get agents.defaults.models', { code: 0, stdout: JSON.stringify({ 'anthropic/claude-opus-4-8': {} }), stderr: '' });
    w.provider.execResponses.set('gateway call sessions.patch', { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' });
    expect(await listRuntimePins(w.provider, a.runtimeRef!, 'pinned')).toEqual([
      { key: 'agent:pinned:main', runtime: 'claude-cli', locked: false },
      { key: 'agent:pinned:group:9', runtime: 'codex', locked: true },
      { key: 'agent:pinned:x', runtime: 'openclaw', locked: false },
      { key: 'agent:pinned:legacy', runtime: 'claude-cli', locked: false },
    ]);
    const events: Array<[string, Record<string, unknown>]> = [];
    const cleared = await clearStaleRuntimePins(w.provider, a.runtimeRef!, 'pinned', (e, d) => events.push([e, d]));
    expect(cleared).toEqual(['agent:pinned:main', 'agent:pinned:legacy']);
    const patches = w.provider.execLog.filter((argv) => argv[2] === 'sessions.patch').map((argv) => JSON.parse(argv[5]!));
    expect(patches).toEqual([
      { key: 'agent:pinned:main', agentId: 'pinned', agentRuntime: null },
      { key: 'agent:pinned:legacy', agentId: 'pinned', agentRuntime: null },
    ]);
    // The list asks for this agent's sessions only, and nothing is confirmed or deleted.
    expect(JSON.parse(w.provider.execLog.find((argv) => argv[2] === 'sessions.list')![5]!)).toMatchObject({ agentId: 'pinned' });
    expect(events).toEqual([['runtime.pins_cleared', { sessions: ['agent:pinned:main', 'agent:pinned:legacy'], runtime: 'claude-cli' }]]);
  });

  it('a pin the config still names (a machine-login profile rides claude-cli) stays; a refused patch is an event, not a throw', async () => {
    const w = await makeWorld();
    const id = await seedRunningAgent(w, { slug: 'cli' });
    const a = w.store.getAgent(id)!;
    w.provider.execResponses.set('gateway call sessions.list', listing([{ key: 'agent:cli:main', agentRuntime: rt('claude-cli') }]));
    w.provider.execResponses.set('config get agents.defaults.models', { code: 0, stdout: JSON.stringify({ 'anthropic/claude-opus-4-8': { agentRuntime: { id: 'claude-cli' } } }), stderr: '' });
    expect(await clearStaleRuntimePins(w.provider, a.runtimeRef!, 'cli')).toEqual([]);
    expect(w.provider.execLog.some((argv) => argv[2] === 'sessions.patch')).toBe(false);
    // Now the config drops it and the gateway refuses the patch.
    w.provider.execResponses.set('config get agents.defaults.models', { code: 0, stdout: '{}', stderr: '' });
    w.provider.execResponses.set('gateway call sessions.patch', { code: 0, stdout: JSON.stringify({ ok: false, error: { message: 'locked' } }), stderr: '' });
    const events: string[] = [];
    expect(await clearStaleRuntimePins(w.provider, a.runtimeRef!, 'cli', (e) => events.push(e))).toEqual([]);
    expect(events).toEqual(['runtime.pin_failed']);
    // No sessions at all: nothing is asked of the config.
    w.provider.execLog.length = 0;
    w.provider.execResponses.set('gateway call sessions.list', listing([]));
    expect(await clearStaleRuntimePins(w.provider, a.runtimeRef!, 'cli')).toEqual([]);
    expect(w.provider.execLog.map((argv) => argv.slice(0, 2).join(' '))).toEqual(['gateway call']);
  });

  it('a config that cannot be read clears nothing: a valid claude-cli pin is not taken for stale (#72)', async () => {
    const w = await makeWorld();
    const id = await seedRunningAgent(w, { slug: 'cli' });
    const a = w.store.getAgent(id)!;
    w.provider.execResponses.set('gateway call sessions.list', listing([{ key: 'agent:cli:main', agentRuntime: rt('claude-cli') }]));
    w.provider.execResponses.set('gateway call sessions.patch', { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' });
    for (const unread of [{ code: 1, stdout: '', stderr: 'gateway timeout' }, { code: 0, stdout: '{"anthropic/claude-opus-4-8": {"agentRun', stderr: '' }]) {
      w.provider.execResponses.set('config get agents.defaults.models', unread);
      const events: string[] = [];
      expect(await clearStaleRuntimePins(w.provider, a.runtimeRef!, 'cli', (e) => events.push(e))).toEqual([]);
      expect(events).toEqual(['runtime.pin_check_skipped']);
    }
    expect(w.provider.execLog.some((argv) => argv[2] === 'sessions.patch')).toBe(false);
  });

  it('after a start or a wake it waits for the gateway, then clears; a start over the API triggers it', async () => {
    const w = await makeWorld();
    const id = await seedRunningAgent(w, { slug: 'sleepy' });
    const a = w.store.getAgent(id)!;
    w.provider.execResponses.set('gateway call sessions.list', listing([{ key: 'agent:sleepy:main', agentRuntime: rt('claude-cli') }]));
    w.provider.execResponses.set('gateway call sessions.patch', { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' });
    // Stopped: nothing to do, and no waiting around for it.
    await w.provider.stop(a.runtimeRef!);
    expect(await clearStaleRuntimePinsWhenUp(w.provider, a.runtimeRef!, 'sleepy', () => {}, async () => {}, 3)).toEqual([]);
    await w.provider.start(a.runtimeRef!);
    expect(await clearStaleRuntimePinsWhenUp(w.provider, a.runtimeRef!, 'sleepy', () => {}, async () => {}, 3)).toEqual(['agent:sleepy:main']);
    // Over the API: stop, start — the pin is cleared once the gateway is up, and the trail says so.
    w.provider.execLog.length = 0;
    expect((await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/stop`, headers: as() })).statusCode).toBe(200);
    expect((await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/start`, headers: as() })).statusCode).toBe(200);
    for (let i = 0; i < 50 && !w.provider.execLog.some((argv) => argv[2] === 'sessions.patch'); i++) await new Promise((r) => setTimeout(r, 20));
    expect(w.provider.execLog.some((argv) => argv[2] === 'sessions.patch')).toBe(true);
    for (let i = 0; i < 50 && !w.store.listEvents([id]).some((e) => e.event === 'runtime.pins_cleared'); i++) await new Promise((r) => setTimeout(r, 20));
    expect(w.store.listEvents([id]).some((e) => e.event === 'runtime.pins_cleared')).toBe(true);
  });
});

describe('more conversations than one list call returns (report B27, 2026-10-22)', () => {
  // 1,201 conversations; the stale pin is on the last.
  const rows = Array.from({ length: 1201 }, (_, i) => ({ key: `s${i}`, agentRuntime: rt(i === 1200 ? 'claude-cli' : 'openclaw') }));
  const fake = (failOffset?: number) => {
    const asked: Array<Record<string, unknown>> = [];
    const provider: any = {
      exec: async (_r: string, args: string[]) => {
        if (args.includes('sessions.list')) {
          const p = JSON.parse(args[args.indexOf('--params') + 1]!);
          asked.push(p);
          if (failOffset !== undefined && p.offset === failOffset) return { code: 1, stdout: '', stderr: 'unknown property offset' };
          return listing(rows.slice(p.offset ?? 0, (p.offset ?? 0) + p.limit));
        }
        if (args.includes('sessions.patch')) return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
        return { code: 0, stdout: JSON.stringify({ 'anthropic/claude-opus-4-8': {} }), stderr: '' };
      },
    };
    return { provider, asked };
  };

  it('reads every page, and clears the pin on the last one', async () => {
    const { provider, asked } = fake();
    expect(await clearStaleRuntimePins(provider, 'ref', 'sample')).toEqual(['s1200']);
    expect(asked).toEqual([{ agentId: 'sample', limit: 500 }, { agentId: 'sample', limit: 500, offset: 500 }, { agentId: 'sample', limit: 500, offset: 1000 }]);
  });

  it('a gateway that ignores offset (the same page again) is asked twice, not forty times', async () => {
    let calls = 0;
    const provider: any = { exec: async () => { calls++; return listing(rows.slice(0, 500)); } };
    expect(await listRuntimePins(provider, 'ref', 'sample')).toHaveLength(500);
    expect(calls).toBe(2);
  });

  it('a later page that cannot be read is logged; the pages read still count', async () => {
    const { provider } = fake(500);
    const events: Array<[string, Record<string, unknown>]> = [];
    expect(await listRuntimePins(provider, 'ref', 'sample', (e, d) => events.push([e, d]))).toHaveLength(500);
    expect(events).toEqual([['runtime.pin_failed', { error: expect.stringContaining('after the first 500') }]]);
  });

  it('a later page whose call throws, or whose answer is not JSON, is logged too; the stale pins already found are cleared (HB-1010)', async () => {
    // 500 stale pins on the first page.
    const stale = Array.from({ length: 500 }, (_, i) => ({ key: `p${i}`, agentRuntime: rt('claude-cli') }));
    for (const later of [
      async () => { throw new Error('connection closed'); },
      async () => ({ code: 0, stdout: 'Gateway restarting…', stderr: '' }),
    ]) {
      const patched: string[] = [];
      const provider: any = {
        exec: async (_r: string, args: string[]) => {
          if (args.includes('sessions.list')) {
            const p = JSON.parse(args[args.indexOf('--params') + 1]!);
            return p.offset ? later() : listing(stale);
          }
          if (args.includes('sessions.patch')) { patched.push(JSON.parse(args[args.indexOf('--params') + 1]!).key); return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' }; }
          return { code: 0, stdout: JSON.stringify({ 'anthropic/claude-opus-4-8': {} }), stderr: '' };
        },
      };
      const events: Array<[string, Record<string, unknown>]> = [];
      expect(await clearStaleRuntimePins(provider, 'ref', 'sample', (e, d) => events.push([e, d]))).toHaveLength(500);
      expect(patched).toHaveLength(500);
      expect(events[0]).toEqual(['runtime.pin_failed', { error: expect.stringContaining('after the first 500') }]);
    }
    // The first page is still the whole answer or none: one that throws is the caller's to log.
    const provider: any = { exec: async () => { throw new Error('connection closed'); } };
    await expect(listRuntimePins(provider, 'ref', 'sample')).rejects.toThrow('connection closed');
  });
});

afterEach(async () => { vi.restoreAllMocks(); for (const w of worlds.splice(0)) await w.f.close(); });

describe('an import clears conversations pinned to a runtime this machine does not configure (audit #100)', () => {
  it('a copy made on a machine-login source, imported onto an API key, answers at once', async () => {
    const source = await world(), target = await world();
    const deps = (w: World) => ({ afterStart: () => {}, store: w.store, operations: quietOperations(w.store), opsDoor: NO_OPS_DOOR, secrets: w.secrets, provider: w.provider, channel: w.channel, sleep: async () => {} });
    const id = await seedRunningAgent(source);
    const ref = source.store.getAgent(id)!.runtimeRef!;
    source.store.insertAIProfile({ id: 'machine-login', ownerId: source.owner, name: 'Made-up machine login', vendor: 'anthropic', kind: 'subscription', model: 'claude-opus-4-8', createdAt: 'now' });
    source.store.setAgentAIProfile(id, 'machine-login');
    // The made-up state carries one conversation, pinned to the Claude CLI runtime.
    source.provider.stateStore.set(ref, Buffer.from(JSON.stringify({ runtime: 'claude-cli' })));
    let pin: string | null = null;
    const importState = target.provider.importState.bind(target.provider);
    target.provider.importState = async (r, data) => { pin = (JSON.parse(data.toString()) as { runtime: string }).runtime; await importState(r, data); };
    const exec = target.provider.exec.bind(target.provider);
    target.provider.exec = async (r, args, opts) => {
      const command = args.slice(0, 3).join(' ');
      if (command === 'gateway call sessions.list') return { code: 0, stdout: JSON.stringify({ sessions: [{ key: 'agent:kitchen:main', agentRuntime: pin, runtimeSelectionLocked: false }] }), stderr: '' };
      if (command === 'config get agents.defaults.models') return { code: 0, stdout: '{}', stderr: '' };
      if (command === 'gateway call sessions.patch') { pin = null; return { code: 0, stdout: '{"ok":true}', stderr: '' }; }
      // OpenClaw's answer for a stale CLI pin on a token source (docs/troubleshooting.md); nothing real is asked.
      if (args[0] === 'agent') return pin === 'claude-cli' ? { code: 1, stdout: '', stderr: 'Not logged in · Please run /login' } : { code: 0, stdout: 'made-up answer', stderr: '' };
      return exec(r, args, opts);
    };
    const copy = await exportAgent(deps(source), id);
    const remote = await importAgent(deps(target), copy.data, { afterStart: () => {}, ownerId: target.owner });
    expect(remote.state).toBe('RUNNING');
    expect(target.provider.lastSpec?.workspace.configPatch.authMode).toBe('api-key');
    expect(pin).toBeNull();
    expect((await target.provider.exec(remote.runtimeRef!, ['agent', '--agent', remote.slug, '-m', 'made-up question'])).code).toBe(0);
  });
});

describe('the boot\'s sweep of stale pins (HB-1619: its timer ends with stop())', () => {
  afterEach(() => { vi.useRealTimers(); });
  const sweep = (delayMs: number | undefined, agents: () => Array<Record<string, unknown>>) => {
    const reads: string[] = [];
    const warned: string[] = [];
    const s = createBootPinSweep({
      store: { localHostId: () => 'h-here', listAllActiveAgents: () => { reads.push('agents'); return agents() as never; } },
      providerFor: () => { throw new Error('no agent here to reach'); },
      trace: () => () => {},
      warn: (_d, msg) => { warned.push(msg); },
      delayMs,
    });
    return { s, reads, warned };
  };

  it('runs once, its delay after the start, over this machine\'s running agents; a failure is said', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { reads, warned } = sweep(60_000, () => { throw new Error('the database is closing'); });
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(reads).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(reads).toEqual(['agents']);
    expect(warned).toEqual(['runtime.pin_sweep_failed']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('an agent stopped, or on a runner, is not asked', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { reads, warned } = sweep(1_000, () => [
      { id: 'a1', slug: 'meal-planner', state: 'STOPPED', runtimeRef: 'docker://a1', hostId: 'h-here' },
      { id: 'a2', slug: 'garden-notes', state: 'RUNNING', runtimeRef: 'docker://a2', hostId: 'r-away' },
      { id: 'a3', slug: 'recipe-box', state: 'RUNNING', hostId: 'h-here' },
    ]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(reads).toEqual(['agents']);
    expect(warned).toEqual([]);
  });

  it('stop() before it runs clears its timer, and nothing is read', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { s, reads } = sweep(60_000, () => []);
    s.stop();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(reads).toEqual([]);
  });

  it('no delay is no sweep at all, as under test', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { s } = sweep(undefined, () => []);
    expect(vi.getTimerCount()).toBe(0);
    expect(() => s.stop()).not.toThrow();
  });

  it('a negative delay (HATCHABOT_PINS_BOOT_MS=-5) runs it at once, as the bare timer did', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { reads } = sweep(-5, () => []);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(reads).toEqual(['agents']);
  });
});

import { capabilityContainer } from './helpers/capabilityContainer.js';
import { capabilityShell } from '../src/openclaw/capabilityRead.js';
import { MemSecrets } from './helpers/memSecrets.js';
import { SEARCH_KEY_REF } from '../src/orchestrator/settings/fleetKeys.js';
import { createHash } from 'node:crypto';
import { capabilitySettings } from '../src/orchestrator/health/capabilities.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { Store } from '../src/store/store.js';
import type { LiveMemoryLimits, RuntimeProvider } from '../src/providers/provider.js';
import { agentMemoryLimits, wantedLimits } from '../src/domain/swap.js';
import { clearBusy, markBusy } from '../src/orchestrator/coordination/busy.js';
import { createHealthChecks, type HealthChecks } from '../src/orchestrator/health/healthChecks.js';
import { snapshotOf } from '../src/orchestrator/health/posture.js';
import type { Agent } from '../src/domain/types.js';
import { limitsCheckLine } from '../src/doctor.js';
import { LocalDockerProvider } from '../src/providers/localDockerProvider.js';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * The health, logs and events service (HB-0808), driven as its routes, the
 * registry and src/index.ts drive it but with no HTTP server: an agent's
 * Setup log, Activity for a caller, the posture against the last snapshot,
 * the limits check (drift found, applied again, said once), the storage
 * measurement, and the two timers. A real store on an in-memory database; a
 * runtime that holds each container's limits. Every name is made up.
 */
const OWNER = 'user-owner';
const OTHER = 'user-other';

interface World {
  store: Store;
  svc: HealthChecks;
  live: Map<string, LiveMemoryLimits>;
  updates: string[];
  measured: string[];
  traced: Array<{ event: string; agentId?: string }>;
  warned: string[];
  inFlight: Set<string>;
  agent(id: string, opts?: { owner?: string; state?: Agent['state'] }): Agent;
}

function world(opts: { secrets?: MemSecrets; path?: string; probe?: RuntimeProvider['execShell']; timers?: { bootMs: number; everyMs: number } } = {}): World {
  const store = new Store(new Database(opts.path ?? ':memory:'));
  if (!store.getHost('h1')) store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
  const w = { store, live: new Map(), updates: [], measured: [], traced: [], warned: [], inFlight: new Set() } as unknown as World;
  const provider = {
    execShell: opts.probe,
    resources: {
      updateMemory: async (ref: string, memory: string, swap?: string) => {
        w.updates.push(ref);
        const want = wantedLimits({ memory, ...(swap ? { swap } : {}) }, false);
        w.live.set(ref, { running: true, dockerMemory: want.memoryMax, dockerMemorySwap: want.memoryMax + want.swapMax, cgroup: { memoryMax: want.memoryMax, swapMax: want.swapMax } });
      },
      memoryLimitsLive: async (refs: string[]) => new Map(refs.flatMap((r) => (w.live.has(r) ? [[r, w.live.get(r)!] as const] : []))),
      compressedSwap: async () => undefined,
    },
    execShellOnVolume: async (ref: string) => { w.measured.push(ref); return { code: 0, stdout: '4096\n', stderr: '' }; },
  } as unknown as RuntimeProvider;
  w.svc = createHealthChecks({
    store, secrets: opts.secrets ?? new MemSecrets(),
    providerFor: () => provider,
    trace: (agentId) => (event) => { w.traced.push({ event, agentId }); },
    inLimitsTurn: (_id, fn) => fn(),
    inFlight: (id) => w.inFlight.has(id),
    limitsCheckFile: undefined,
    warn: (_d, msg) => { w.warned.push(msg); },
    limitsTimers: opts.timers,
  });
  w.agent = (id, o = {}) => {
    store.insertAgent({
      id, ownerId: o.owner ?? OWNER, name: `Agent ${id}`, slug: id, state: o.state ?? 'RUNNING', aiProfileId: 'p1', hostId: 'h1',
      persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now', runtimeRef: `rt-${id}`,
    } as never);
    return store.getAgent(id)!;
  };
  return w;
}
/** The limits the agent should have, as docker and the cgroup would hold them. */
const held = (w: World, a: Agent): LiveMemoryLimits => {
  const want = wantedLimits(agentMemoryLimits(w.store, a), false);
  return { running: true, dockerMemory: want.memoryMax, dockerMemorySwap: want.memoryMax + want.swapMax, cgroup: { memoryMax: want.memoryMax, swapMax: want.swapMax } };
};

afterEach(() => { vi.useRealTimers(); });

describe('the Setup log and Activity', () => {
  it('an agent\'s trail is newest first, in plain words, with its note', () => {
    const w = world();
    const a = w.agent('a1');
    w.store.recordEvent('a1', 'provision.started');
    w.store.recordEvent('a1', 'provision.failed', { error: 'the image is gone' });
    const t = w.svc.timeline(a, 10);
    expect(t).toMatchObject({ agent: 'Agent a1', state: 'RUNNING' });
    expect(t.events.map((e) => e.event)).toEqual(['provision.failed', 'provision.started']);
    expect(t.events[0]).toMatchObject({ note: 'the image is gone', label: expect.any(String) });
    expect(w.svc.timeline(a, 1).events).toHaveLength(1);
  });

  it('Activity shows only the agents a caller can see, and nothing for another\'s agent asked by id', () => {
    const w = world();
    w.agent('a1');
    w.agent('b1', { owner: OTHER });
    w.store.recordEvent('a1', 'agent.started');
    w.store.recordEvent('b1', 'agent.started');
    expect(w.svc.feed(OWNER, 40).map((r) => r.agentName)).toEqual(['Agent a1']);
    expect(w.svc.feed(OWNER, 40, 'b1')).toEqual([]);
    expect(w.svc.feed(OTHER, 40, 'b1').map((r) => r.agentId)).toEqual(['b1']);
  });

  it('rebuilds newer than a move do not use up Activity\'s rows: the move is still listed (HB-1012)', () => {
    const w = world();
    w.agent('a1');
    const at = (min: number) => new Date(Date.parse('2026-11-01T10:00:00.000Z') + min * 60_000).toISOString();
    const op = (id: string, kind: string, min: number) => ({
      id, agentId: 'a1', kind, requestedAt: at(min), params: {}, status: 'succeeded' as const, bootId: 'b', updatedAt: at(min), finishedAt: at(min),
    });
    w.store.insertOperation(op('op_move', 'move-host', 0) as never);
    for (let i = 1; i <= 20; i++) w.store.insertOperation(op(`op_rb${i}`, 'rebuild', i) as never);
    const rows = w.svc.feed(OWNER, 20);
    expect(rows.map((r) => (r.op as { kind?: string } | undefined)?.kind)).toEqual(['move-host']);
  });
});

it('derives the expected search key, memory engine, optional plugins and added commands from this agent', () => {
  const w = world();
  const agent = w.agent('garden');
  expect(capabilitySettings(w.store, agent, null)).toMatchObject({ memory: 'local', plugins: ['active-memory', 'memory-core', 'llama-cpp'], tools: ['gog'] });
  expect(capabilitySettings(w.store, { ...agent, curatedSkills: [] }, null).tools).toEqual([]);
  w.store.recordAppliedSearchKey(agent.id, 'none');
  expect(capabilitySettings(w.store, agent, null).searchPolicy).toEqual({ own: [], fleetOn: true, fleetKey: undefined, awaitingFleetKey: false });
  w.store.recordAppliedSearchKey(agent.id, 'own');
  w.store.insertChannel({ id: 'chat', kind: 'slack', agentId: agent.id, accountId: 'app', secretRef: 'fixture', deepLink: '', createdAt: 'now' });
  const enabled = { ...agent, embedMode: 'shared' as const, browser: true, curatedSkills: ['gog'] };
  expect(capabilitySettings(w.store, enabled, null)).toMatchObject({ searchPolicy: { fleetOn: true }, memory: 'openai-compatible', channels: [{ kind: 'slack', accountId: 'hatchabot' }],
    plugins: ['active-memory', 'memory-core', 'browser', 'slack'], tools: ['gog'] });
  expect(capabilitySettings(w.store, { ...enabled, ops: true }, null).searchPolicy).toBeUndefined();
});

it('checks only running agents, preserves an unread finding, and records one event at each change', async () => {
  const probe = vi.fn<RuntimeProvider['execShell']>();
  const w = world({ probe });
  const a = w.agent('garden');
  w.agent('hall', { state: 'STOPPED' });
  w.agent('porch', { state: 'STOPPED' });
  w.store.setHibernated('porch', 'now');
  w.store.recordAppliedSearchKey(a.id, 'own');
  const check = async (pieces: object) => {
    probe.mockResolvedValue({ code: 0, stdout: JSON.stringify(pieces), stderr: '' });
    await w.svc.capabilitySweep();
  };
  await check({ expectedSearch: 'brave', search: false });
  await check({ expectedSearch: 'brave', search: false });
  await check({});
  const why = "Brave search isn't loaded";
  expect(w.store.agentHold(a.id, 'capability-alerts')).toBe(JSON.stringify({ search: why }));
  expect(w.svc.timeline(a, 10).events.map(e => [e.event, e.label])).toEqual([['capability.missing', why]]);
  w.store.setAgentAttentionAck(a.id, 'capability:' + why);
  await check({ expectedSearch: 'brave', search: true });
  await check({ expectedSearch: 'brave', search: true });
  expect(w.store.agentHold(a.id, 'capability-alerts')).toBeUndefined();
  expect(w.store.getAgent(a.id)?.attentionAck).toBeUndefined();
  expect(w.svc.timeline(a, 10).events.map(e => e.event)).toEqual(['capability.fixed', 'capability.missing']);
  expect(probe.mock.calls.map(([ref]) => ref)).toEqual(Array(5).fill(a.runtimeRef));
  expect(probe.mock.calls.every(([, , opts]) => Number(opts?.timeoutMs) > 0)).toBe(true);
  expect(w.svc.feed(OTHER, 10, a.id)).toEqual([]);
});

it('clears the missing search package when it is installed even with activation still unknown', async () => {
  const probe = vi.fn<RuntimeProvider['execShell']>();
  const w = world({ probe });
  const a = w.agent('garden');
  w.store.recordAppliedSearchKey(a.id, 'own');
  for (const installed of [false, true]) {
    probe.mockResolvedValue({ code: 0, stderr: '', stdout: JSON.stringify({ expectedSearch: 'brave', searchInstalled: installed }) });
    await w.svc.capabilitySweep();
    expect(!!w.store.agentHold(a.id, 'capability-alerts')).toBe(!installed);
  }
  expect(w.svc.timeline(a, 10).events.map(e => e.event)).toEqual(['capability.fixed', 'capability.missing']);
});

describe('the posture', () => {
  it('compares with the owner\'s last snapshot before today, and only says so when there was one', () => {
    const w = world();
    w.agent('a1');
    const first = w.svc.posture({ ownerId: OWNER, isHostOwner: true, authMode: 'accounts' });
    expect(first).toMatchObject({ comparedToPrior: false, changes: { added: [], removed: [] } });
    w.store.upsertPostureSnapshot(OWNER, '2000-01-01', snapshotOf(['a-risk-that-is-gone']));
    const second = w.svc.posture({ ownerId: OWNER, isHostOwner: true, authMode: 'accounts' });
    expect(second.comparedToPrior).toBe(true);
    expect(second.changes.removed).toEqual(['a-risk-that-is-gone']);
  });

  it('a snapshot of the older key format is not compared with: nothing "appeared" or "resolved" on the upgrade day (HB-1103)', () => {
    const w = world();
    w.agent('a1');
    w.store.upsertPostureSnapshot(OWNER, '2000-01-01', ['a-risk-that-is-gone']);
    expect(w.svc.posture({ ownerId: OWNER, isHostOwner: true, authMode: 'accounts' })).toMatchObject({ comparedToPrior: false, changes: { added: [], removed: [] } });
  });
});

describe('the limits check', () => {
  it('applies a drifted limit again, says so once per drift, and keeps the last check of all agents', async () => {
    const w = world();
    const a = w.agent('a1');
    const ok = w.agent('a2');
    w.live.set('rt-a2', held(w, ok));
    w.live.set('rt-a1', { ...held(w, a), cgroup: { memoryMax: held(w, a).cgroup!.memoryMax, swapMax: null } });
    const sum = await w.svc.limitsCheck();
    expect(sum).toMatchObject({ checked: 2, cgroupDrifted: 1, reasserted: 1, failed: 0 });
    expect(w.updates).toEqual(['rt-a1']);
    expect(w.traced).toEqual([{ event: 'runtime.swap_reasserted', agentId: 'a1' }]);
    expect(w.svc.lastLimitsCheck()).toBe(sum);
    // The same drift again is applied again but not said again.
    w.live.set('rt-a1', { ...held(w, a), cgroup: { memoryMax: held(w, a).cgroup!.memoryMax, swapMax: null } });
    await w.svc.limitsCheck();
    expect(w.updates).toEqual(['rt-a1', 'rt-a1']);
    expect(w.traced).toHaveLength(1);
  });

  it('agents whose limits could not be read are counted as not read, and the doctor does not say none drifted (HB-1106)', async () => {
    const w = world();
    const a = w.agent('a1');
    w.agent('a2');
    // The runner gave no reading for either.
    const empty = await w.svc.limitsCheck();
    expect(empty).toMatchObject({ checked: 0, failed: 0, unread: 2 });
    expect(limitsCheckLine(empty)).toMatchObject({ level: 'warn', text: expect.stringContaining('the limits of 2 agents could not be read, so they were not checked') });
    expect(limitsCheckLine(empty).text).not.toContain('none drifted');
    // One read, one not: the read one is checked, the other said.
    w.live.set('rt-a1', held(w, a));
    const mixed = await w.svc.limitsCheck();
    expect(mixed).toMatchObject({ checked: 1, unread: 1 });
    expect(limitsCheckLine(mixed)).toMatchObject({ level: 'warn', text: expect.stringContaining('1 agent checked, none drifted; the limits of 1 agent could not be read, so it was not checked') });
    // All read: as before.
    w.live.set('rt-a2', held(w, w.store.getAgent('a2')!));
    expect(limitsCheckLine(await w.svc.limitsCheck())).toMatchObject({ level: 'ok', text: expect.stringContaining('2 agents checked, none drifted') });
  });

  it('a runner whose docker does not answer leaves its agents counted as not read (HB-1106)', async () => {
    const store = new Store(new Database(':memory:'));
    if (!store.getHost('h1')) store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
    store.insertAgent({ id: 'a1', ownerId: OWNER, name: 'Agent a1', slug: 'a1', state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1', persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now', runtimeRef: 'rt-a1' } as never);
    const provider = {
      resources: { updateMemory: async () => {}, memoryLimitsLive: async () => { throw new Error('cannot connect to the Docker daemon'); }, compressedSwap: async () => undefined },
    } as unknown as RuntimeProvider;
    const svc = createHealthChecks({
      store, secrets: new MemSecrets(), providerFor: () => provider, trace: () => () => {}, inLimitsTurn: (_id, fn) => fn(), inFlight: () => false, limitsCheckFile: undefined, warn: () => {},
    });
    const sum = await svc.limitsCheck();
    expect(sum).toMatchObject({ checked: 0, unread: 1 });
    expect(svc.lastLimitsCheck()).toBe(sum);
    expect(limitsCheckLine(sum).level).toBe('warn');
  });

  it('an asleep runner and a stopped agent with no container are said, not warned about; a running one with no reading still is (HB-1106)', async () => {
    const store = new Store(new Database(':memory:'));
    for (const h of ['laptop', 'box']) store.insertHost({ id: h, ownerId: OWNER, kind: h === 'box' ? 'local' : 'remote', provider: 'mock', name: h, settings: {}, createdAt: 'now' } as never);
    const add = (id: string, hostId: string, state: string) => store.insertAgent({ id, ownerId: OWNER, name: `Agent ${id}`, slug: id, state, aiProfileId: 'p1', hostId, persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now', runtimeRef: `rt-${id}` } as never);
    add('away1', 'laptop', 'RUNNING');
    add('away2', 'laptop', 'STOPPED');
    add('pruned', 'box', 'STOPPED');
    let laptop = { reachable: async () => false, read: async (): Promise<Map<string, LiveMemoryLimits>> => new Map() };
    const prov = (hostId: string) => ({
      runner: { reachable: hostId === 'laptop' ? () => laptop.reachable() : async () => true, dispose: () => {}, pushEmbedKeys: async () => {} },
      resources: {
        updateMemory: async () => {},
        // This machine's docker says it has neither container.
        memoryLimitsLive: hostId === 'laptop' ? () => laptop.read() : async (refs: string[], o?: { missing?: Set<string> }) => { for (const r of refs) o?.missing?.add(r); return new Map(); },
        compressedSwap: async () => undefined,
      },
    }) as unknown as RuntimeProvider;
    const svc = createHealthChecks({ store, secrets: new MemSecrets(), providerFor: prov, trace: () => () => {}, inLimitsTurn: (_id, fn) => fn(), inFlight: () => false, limitsCheckFile: undefined, warn: () => {} });
    let sum = await svc.limitsCheck();
    expect(sum).toMatchObject({ checked: 0, unread: 0, away: 2, noContainer: 1 });
    expect(limitsCheckLine(sum)).toEqual({ level: 'ok', text: expect.stringMatching(/: 0 agents checked; not checked now: 2 agents on a machine that is not answering \(asleep or offline\), 1 stopped agent with no container yet \(made when it starts\)$/) });
    // It said it was there, then its docker did not answer: asleep by the time it was asked.
    let asked = 0;
    laptop = { reachable: async () => asked++ === 0, read: async () => { throw new Error('ssh: connect to host: Connection timed out'); } };
    expect(await svc.limitsCheck()).toMatchObject({ unread: 0, away: 2 });
    // A running agent on a machine that answers, with no container: that one should have answered.
    add('lost', 'box', 'RUNNING');
    sum = await svc.limitsCheck();
    expect(sum).toMatchObject({ unread: 1, noContainer: 1 });
    expect(limitsCheckLine(sum).level).toBe('warn');
  });

  it('a stopped agent has "no container yet" only when docker says so; an inspect that failed as a whole is not read (HB-1106)', async () => {
    // The real provider, with a docker on a path of its own: never the machine's.
    const d = mkdtempSync(join(tmpdir(), 'hb-limits-'));
    try {
      const mode = join(d, 'mode');
      writeFileSync(join(d, 'docker'), `#!/usr/bin/env bash
case "$1" in
  inspect)
    case "$(cat ${JSON.stringify(mode)})" in
      down) echo 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?' >&2 ;;
      empty) ;;
      *) for n in "\${@:4}"; do echo "Error: No such object: $n" >&2; done ;;
    esac
    exit 1 ;;
  info) echo "Ubuntu|[name=seccomp]" ;;
esac
exit 0
`, { mode: 0o755 });
      const store = new Store(new Database(':memory:'));
      if (!store.getHost('h1')) store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'docker', name: 'box', settings: {}, createdAt: 'now' });
      for (const id of ['s1', 's2']) store.insertAgent({ id, ownerId: OWNER, name: `Agent ${id}`, slug: id, state: 'STOPPED', aiProfileId: 'p1', hostId: 'h1', persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now', runtimeRef: `docker://hatchabot-${id}-4141abcd` } as never);
      const prov = new LocalDockerProvider({ volumeEvent: () => {}, docker: join(d, 'docker'), image: 'test-image:latest' });
      const svc = createHealthChecks({ store, secrets: new MemSecrets(), providerFor: () => prov, trace: () => () => {}, inLimitsTurn: (_id, fn) => fn(), inFlight: () => false, limitsCheckFile: undefined, warn: () => {} });
      // Pruned: docker names each one it has not got.
      writeFileSync(mode, 'gone');
      let sum = await svc.limitsCheck();
      expect(sum).toMatchObject({ checked: 0, unread: 0, noContainer: 2 });
      expect(limitsCheckLine(sum).level).toBe('ok');
      // Its machine answers, its dockerd does not: that is not two pruned containers.
      writeFileSync(mode, 'down');
      sum = await svc.limitsCheck();
      expect(sum).toMatchObject({ checked: 0, unread: 2, noContainer: 0 });
      expect(limitsCheckLine(sum)).toMatchObject({ level: 'warn', text: expect.stringContaining('the limits of 2 agents could not be read') });
      // A failed inspect that said nothing at all is not "none there" either.
      writeFileSync(mode, 'empty');
      expect(await svc.limitsCheck()).toMatchObject({ unread: 2, noContainer: 0 });
    } finally { rmSync(d, { recursive: true, force: true }); }
  });

  it('for one agent, leaves the last check of all alone; an agent mid-change is not touched', async () => {
    const w = world();
    const a = w.agent('a1');
    w.live.set('rt-a1', { ...held(w, a), dockerMemory: 1 });
    markBusy('a1');
    expect(await w.svc.limitsCheck({ agentIds: ['a1'] })).toMatchObject({ checked: 0, reasserted: 0 });
    clearBusy('a1');
    expect(await w.svc.limitsCheck({ agentIds: ['a1'] })).toMatchObject({ checked: 1, reasserted: 1 });
    expect(w.svc.lastLimitsCheck()).toBeUndefined();
  });
});

describe('each agent\'s storage', () => {
  it('measures the running and stopped agents, not one with a setup or rebuild in flight', async () => {
    const w = world();
    w.agent('a1');
    w.agent('a2', { state: 'STOPPED' });
    w.agent('a3');
    w.inFlight.add('a3');
    expect(await w.svc.diskSweep()).toEqual({ measured: 2, failed: 0 });
    expect(w.measured.sort()).toEqual(['rt-a1', 'rt-a2']);
  });
});

describe('the limits check\'s timers', () => {
  it('none without timings; with them, the first check after bootMs and then every everyMs, until stop()', async () => {
    vi.useFakeTimers();
    const off = world();
    expect(vi.getTimerCount()).toBe(0);
    off.svc.stop();
    const w = world({ timers: { bootMs: 1000, everyMs: 5000 } });
    expect(vi.getTimerCount()).toBe(2);
    expect(w.svc.lastLimitsCheck()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1000);
    expect(w.svc.lastLimitsCheck()).toBeDefined();
    w.svc.stop();
    expect(vi.getTimerCount()).toBe(0);
  });
});

it('bounds timeline and findings, retaining the previous tools when the inventory or result overflows', async () => {
  const probe = vi.fn<RuntimeProvider['execShell']>();
  const w = world({ probe });
  const agent = w.agent('garden');
  const sweep = async (addedTools: string[], extras = {}) => {
    probe.mockResolvedValue({ code: 0, stderr: '', stdout: JSON.stringify({
      addedTools, ...Object.fromEntries(addedTools.map(tool => ['tool.' + tool, false])), ...extras,
    }) });
    await w.svc.capabilitySweep();
  };
  const tools = Array.from({ length: 24 }, (_, i) => 'command' + i);
  w.store.recordEvent(agent.id, 'agent.started');
  await sweep(tools);
  const prior = w.store.agentHold(agent.id, 'capability-alerts');
  expect(Object.keys(JSON.parse(prior!))).toHaveLength(24);
  await sweep(Array.from({ length: 100 }, (_, i) => 'different' + i), { 'tool.command0': true });
  await sweep([], { private: 'x'.repeat(32769) });
  expect(w.store.agentHold(agent.id, 'capability-alerts')).toBe(prior);
  expect(w.svc.timeline(agent, 200).events.map(e => e.event)).toEqual(['capability.missing', 'agent.started']);
});

it('bounds a second sweep waiting for a pending check without starting an overlapping read', async () => {
  vi.useFakeTimers();
  let finish!: () => void;
  const probe = vi.fn<RuntimeProvider['execShell']>().mockImplementation(() => new Promise(resolve => {
    finish = () => resolve({ code: 0, stdout: '{}', stderr: '' });
  }));
  const w = world({ probe });
  w.agent('garden');
  const first = w.svc.capabilitySweep();
  await vi.advanceTimersByTimeAsync(0);
  let settled = false;
  const second = w.svc.capabilitySweep().then(() => { settled = true; });
  await vi.advanceTimersByTimeAsync(0);
  expect(settled).toBe(false);
  expect(probe).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(41000);
  expect(settled).toBe(true);
  expect(probe).toHaveBeenCalledTimes(1);
  await second;
  finish();
  await first;
});

it('retains an unknown chat finding across restart only for the same account', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'hb-capability-db-'));
  const path = join(folder, 'test.db');
  const probe = vi.fn<RuntimeProvider['execShell']>();
  let w = world({ path, probe });
  try {
    const a = w.agent('garden');
    const attach = (accountId: string) => w.store.insertChannel({ id: accountId, kind: 'telegram', agentId: a.id, accountId, secretRef: 'fixture', deepLink: '', createdAt: 'now' });
    attach('first-bot');
    probe.mockResolvedValue({ code: 0, stderr: '', stdout: '{"connected.telegram":false,"route.telegram":false}' });
    await w.svc.capabilitySweep();
    w.store.rawDb().close();
    w = world({ path, probe });
    probe.mockResolvedValue({ code: 0, stderr: '', stdout: '{}' });
    await w.svc.capabilitySweep();
    expect(w.store.agentHold(a.id, 'capability-alerts')).toContain("Telegram isn't connected");
    w.store.deleteChannelForAgent(a.id);
    attach('next-bot');
    await w.svc.capabilitySweep();
    expect(w.store.agentHold(a.id, 'capability-alerts')).toBeUndefined();
    expect(w.svc.timeline(a, 10).events.map(e => e.event)).toEqual(['capability.fixed', 'capability.missing']);
  } finally { w.store.rawDb().close(); rmSync(folder, { recursive: true, force: true }); }
});

it('uses the watcher selection for a rotated fleet key and a manually configured provider', () => {
  const w = world();
  const a = w.agent('garden');
  w.store.recordAppliedSearchKey(a.id, 'fleet');
  const mark = createHash('sha256').update('new fixture').digest('hex').slice(0, 16);
  const report = (provider: string, held: string, fleetKey?: string) => {
    const { stdout } = capabilityContainer(capabilityShell(capabilitySettings(w.store, a, fleetKey)), {
      'gateway call config.get --params {} --json': { valid: true, config: { tools: { web: { search: { provider } } } } },
      'plugins list --json': [{ id: 'duckduckgo', enabled: true, status: 'loaded' }],
      'health --json --timeout 8000': { plugins: { loaded: ['duckduckgo'], errors: [] } },
    }, { BRAVE_API_KEY: held });
    return JSON.parse(stdout);
  };
  expect(report('duckduckgo', 'old fixture').expectedSearch).toBeUndefined();

  expect(report('duckduckgo', 'old fixture', mark)).toMatchObject({ expectedSearch: 'duckduckgo', search: true });
  expect(report('duckduckgo', 'new fixture', mark)).toMatchObject({ expectedSearch: 'brave', search: false });
  const manual = report('gemini', 'new fixture', mark);
  expect(manual.expectedSearch).toBeNull();
  expect(manual.search).toBeUndefined();
});

it.each(['gateway', 'inventory'])('clears a stale Brave finding using only the %s while DuckDuckGo is live', async evidence => {
  const secrets = new MemSecrets();
  await secrets.put(SEARCH_KEY_REF, 'fixture');
  let available = false;
  const w = world({ secrets, probe: async (_ref, script) => {
    const answers: Record<string, unknown> = {
      'gateway call config.get --params {} --json': { valid: true, config: { tools: { web: { search: { provider: 'duckduckgo' } } } } },
    };
    if (!available) answers['plugins list --json'] = [{ id: 'duckduckgo' }];
    else if (evidence === 'gateway') answers['health --json --timeout 8000'] = { plugins: { loaded: ['duckduckgo', 'brave'], errors: [] } };
    else answers['plugins list --json'] = [{ id: 'duckduckgo' }, { id: 'brave' }];
    return { code: 0, stdout: capabilityContainer(script, answers).stdout, stderr: '' };
  } });
  const agent = w.agent('garden');
  await w.svc.capabilitySweep();
  expect(w.store.agentHold(agent.id, 'capability-alerts')).toContain("Brave search isn't installed");
  available = true;
  if (evidence === 'inventory') vi.spyOn(secrets, 'get').mockRejectedValue(new Error('unavailable'));
  await w.svc.capabilitySweep();
  expect(w.store.agentHold(agent.id, 'capability-alerts') ?? '').not.toContain("Brave search isn't installed");
  expect(w.store.listEvents([agent.id]).find(e => e.event === 'capability.fixed')?.detail?.piece).toContain("Brave search isn't installed");
});

it('an unread fleet key keeps the last missing Brave installation finding (HB-1606)', async () => {
  const secrets = new MemSecrets();
  await secrets.put(SEARCH_KEY_REF, 'fixture');
  const w = world({ secrets, probe: async (_ref, script) => {
    const { stdout } = capabilityContainer(script, {
      'gateway call config.get --params {} --json': { valid: true, config: { tools: { web: { search: { provider: 'duckduckgo' } } } } },
      'plugins list --json': [{ id: 'duckduckgo' }],
    });
    return { code: 0, stdout, stderr: '' };
  } });
  const agent = w.agent('garden');
  await w.svc.capabilitySweep();
  const prior = w.store.agentHold(agent.id, 'capability-alerts');
  expect(prior).toContain("Brave search isn't installed");
  vi.spyOn(secrets, 'get').mockRejectedValue(new Error('store unavailable'));
  await w.svc.capabilitySweep();
  expect(w.store.agentHold(agent.id, 'capability-alerts')).toBe(prior);
});

it('uses the current fleet key before a quota check saves its new fingerprint', async () => {
  const secrets = new MemSecrets();
  await secrets.put(SEARCH_KEY_REF, 'new fixture');
  const w = world({ secrets, probe: async (_ref, script) => {
    const { stdout } = capabilityContainer(script, {
      'gateway call config.get --params {} --json': { valid: true, config: { tools: { web: { search: {} } } } },
      'plugins list --json': [{ id: 'brave' }],
      'health --json --timeout 8000': { plugins: { loaded: [], errors: [] } },
    }, { BRAVE_API_KEY: 'new fixture' });
    return { code: 0, stdout, stderr: '' };
  } });
  const agent = w.agent('garden');
  w.store.recordAppliedSearchKey(agent.id, 'fleet');
  const keyMark = createHash('sha256').update('old fixture').digest('hex').slice(0, 16);
  w.store.setOwnerPref('__machine__', 'webSearch', JSON.stringify({ active: 'brave', keyMark }));
  await w.svc.capabilitySweep();
  expect(w.store.agentHold(agent.id, 'capability-alerts')).not.toContain('DuckDuckGo');
  expect(await w.svc.check(agent, false, true)).toMatchObject({ search: 'brave', checks: { searchInstalled: true, search: null } });
});

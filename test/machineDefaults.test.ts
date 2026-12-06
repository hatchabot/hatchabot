import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildConfigCommands } from '../src/openclaw/configWriter.js';
import { filesMb } from '../src/domain/filesLimit.js';
import { hibernateAfterMs } from '../src/domain/hibernateAfter.js';
import { as, makeWorld, seedRunningAgent } from './support/world.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { until } from './helpers/until.js';

// Each ask for an agent's turn at its chat apps from outside members.ts (the file ceiling's, filesCap.ts), by
// agent id: a test waits until a write has asked for its turn, not for a time (HB-1631). Its own calls from
// members.ts (a door's write) are its own binding, not this one.
const turnAsks = vi.hoisted(() => [] as string[]);
vi.mock('../src/orchestrator/members/members.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/orchestrator/members/members.js')>();
  return {
    ...real,
    inChannelConfigTurn: (...args: Parameters<typeof real.inChannelConfigTurn>) => { turnAsks.push(args[1]); return real.inChannelConfigTurn(...args); },
  };
});

/**
 * Defaults for this machine (Settings → Hosts): written to .env by the app,
 * applied at once — the file ceilings on every agent's apps without a
 * rebuild, the sleep timer at the next sweep — and read by the seed. An agent
 * may set its own file ceiling and its own sleep policy.
 */
const KEYS = ['HATCHABOT_ENV_FILE', 'HATCHABOT_FILES_MB_TELEGRAM', 'HATCHABOT_FILES_MB_DISCORD', 'HATCHABOT_FILES_MB_SLACK', 'HATCHABOT_HIBERNATE_AFTER', 'HATCHABOT_AGENT_MEMORY', 'HATCHABOT_EMBEDDER_MEMORY'];
afterEach(() => { for (const k of KEYS) delete process.env[k]; });
const envFile = () => {
  const f = join(mkdtempSync(join(tmpdir(), 'hb-md-')), '.env');
  writeFileSync(f, 'HATCHABOT_SECRET_KEY=x\n');
  process.env.HATCHABOT_ENV_FILE = f;
  return f;
};

describe('machine defaults', () => {
  it('the owner sets a file ceiling: it lands in .env and on every running agent on that app at once', async () => {
    const w = await makeWorld();
    const f = envFile();
    const id = await seedRunningAgent(w);
    const list = await w.f.inject({ method: 'GET', url: '/v1/machine-defaults', headers: as() });
    expect(list.statusCode).toBe(200);
    expect(list.json().defaults.find((d: any) => d.key === 'filesTelegram')).toMatchObject({ value: '50', set: false });
    const put = await w.f.inject({ method: 'PUT', url: '/v1/machine-defaults', headers: as(), payload: { key: 'filesTelegram', value: '20' } });
    expect(put.statusCode, put.body).toBe(200);
    expect(put.json()).toMatchObject({ default: { value: '20', set: true }, applied: 1 });
    expect(readFileSync(f, 'utf8')).toMatch(/^HATCHABOT_FILES_MB_TELEGRAM=20$/m);
    expect(w.provider.execLog).toContainEqual(['config', 'set', 'channels.telegram.mediaMaxMb', '20']);
    expect(filesMb('telegram')).toBe(20);
    // Past the app's own limit, or not a number: refused, nothing written.
    for (const value of ['51', '0', 'lots']) {
      const bad = await w.f.inject({ method: 'PUT', url: '/v1/machine-defaults', headers: as(), payload: { key: 'filesTelegram', value } });
      expect(bad.statusCode).toBe(400);
    }
    expect(readFileSync(f, 'utf8')).toMatch(/^HATCHABOT_FILES_MB_TELEGRAM=20$/m);
    expect(w.store.listEvents([id]).length >= 0).toBe(true);
  });

  it('a file ceiling an agent is given while the default goes round the fleet is the one its app keeps (HB-0917)', async () => {
    const w = await makeWorld();
    envFile();
    const first = await seedRunningAgent(w);
    const second = await seedRunningAgent(w, { id: 'a2', name: 'Pantry', slug: 'pantry', accountId: 'pantrybot' });
    const refOf = (id: string) => w.store.getAgent(id)!.runtimeRef!;
    // Each config write, by runtime, as it lands; the first agent's is held.
    const landed: Array<[string, string]> = [];
    let release!: () => void, reached = false;
    const held = new Promise<void>((r) => { release = r; });
    const exec = w.provider.exec.bind(w.provider);
    w.provider.exec = async (ref, argv, opts) => {
      if (argv[0] === 'config' && argv[2] === 'channels.telegram.mediaMaxMb') {
        if (ref === refOf(first) && argv[3] === '30') { reached = true; await held; }
        landed.push([ref, argv[3]!]);
      }
      return exec(ref, argv, opts);
    };
    const putting = w.f.inject({ method: 'PUT', url: '/v1/machine-defaults', headers: as(), payload: { key: 'filesTelegram', value: '30' } });
    await until("the default's write to the first agent, held", () => reached);
    // The owner gives the second agent 5 MB of its own meanwhile.
    const own = await w.f.inject({ method: 'PATCH', url: `/v1/agents/${second}`, headers: as(), payload: { filesMaxMb: 5 } });
    expect(own.statusCode, own.body).toBe(200);
    release();
    expect((await putting).statusCode).toBe(200);
    expect(w.store.getAgent(second)!.filesMaxMb).toBe(5);
    expect(landed.filter(([ref]) => ref === refOf(second)).at(-1)).toEqual([refOf(second), '5']);
    expect(landed.filter(([ref]) => ref === refOf(first)).at(-1)).toEqual([refOf(first), '30']);
  });

  it('a file ceiling written while a door write is on the agent\'s volume waits for it: each writes the whole config back (HB-1554)', async () => {
    const w = await makeWorld();
    const id = await seedRunningAgent(w);
    const { setDmPolicy } = await import('../src/orchestrator/members/members.js');
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    const landed: string[] = [];
    const onVolume = w.provider.execShellOnVolume.bind(w.provider);
    w.provider.execShellOnVolume = async (ref, script, o) => {
      if (script.includes('t.policy')) { await held; landed.push('door'); return { code: 0, stdout: 'set\n', stderr: '' }; }
      return onVolume(ref, script, o);
    };
    const exec = w.provider.exec.bind(w.provider);
    w.provider.exec = async (ref, argv, opts) => {
      if (argv[0] === 'config' && argv[2] === 'channels.telegram.mediaMaxMb') landed.push('file ceiling');
      return exec(ref, argv, opts);
    };
    // A knock window opens the door; its write is on the volume.
    const door = setDmPolicy({ store: w.store, provider: w.provider }, { agentId: id, runtimeRef: w.store.getAgent(id)!.runtimeRef!, kind: 'telegram', accountId: 'kitchenbot', policy: 'pairing' });
    const asked = turnAsks.length;
    const own = w.f.inject({ method: 'PATCH', url: `/v1/agents/${id}`, headers: as(), payload: { filesMaxMb: 20 } });
    // Until it waits for its turn, or (as it was) writes without one.
    await until('the file ceiling to ask for its turn at the chat apps, or to be written', () => turnAsks.slice(asked).includes(id) || landed.length > 0);
    // Was: written meanwhile, and OpenClaw's config set, finding the file changed under it by the door's write
    // ("config changed since last load"), refused it: the ceiling was not set, and said so as files.cap_failed.
    expect(landed).toEqual([]);
    release();
    expect((await own).statusCode).toBe(200);
    await door;
    expect(landed).toEqual(['door', 'file ceiling']);
  });

  it('a file ceiling that waited for its turn is written where the agent runs then: rebuilt meanwhile, on its new container; stopped, on its volume (HB-1554)', async () => {
    for (const change of ['rebuilt', 'stopped'] as const) {
      const w = await makeWorld();
      const id = await seedRunningAgent(w);
      const { setDmPolicy } = await import('../src/orchestrator/members/members.js');
      // The door as an earlier test left it is remembered per agent, process-wide: this write must run.
      (await import('../src/orchestrator/coordination/dmPolicyMemo.js')).forgetDmPolicy(id);
      let release!: () => void;
      const held = new Promise<void>((r) => { release = r; });
      const landed: string[] = [];
      const onVolume = w.provider.execShellOnVolume.bind(w.provider);
      w.provider.execShellOnVolume = async (ref, script, o) => {
        if (script.includes('t.policy')) { await held; return { code: 0, stdout: 'set\n', stderr: '' }; }
        if (script.includes('mediaMaxMb')) landed.push(`volume ${ref}`);
        return onVolume(ref, script, o);
      };
      const exec = w.provider.exec.bind(w.provider);
      w.provider.exec = async (ref, argv, opts) => {
        if (argv[0] === 'config' && argv[2] === 'channels.telegram.mediaMaxMb') landed.push(`container ${ref}`);
        return exec(ref, argv, opts);
      };
      const ref = w.store.getAgent(id)!.runtimeRef!;
      const door = setDmPolicy({ store: w.store, provider: w.provider }, { agentId: id, runtimeRef: ref, kind: 'telegram', accountId: 'kitchenbot', policy: 'pairing' });
      const asked = turnAsks.length;
      const own = w.f.inject({ method: 'PATCH', url: `/v1/agents/${id}`, headers: as(), payload: { filesMaxMb: 20 } });
      await until('the file ceiling to ask for its turn at the chat apps', () => turnAsks.slice(asked).includes(id));
      // While it waits for the door's write.
      if (change === 'rebuilt') w.store.setAgentRuntimeRef(id, 'rt-made-up-new');
      else w.store.setAgentState(id, 'STOPPED');
      release();
      expect((await own).statusCode).toBe(200);
      await door;
      // Was: on the container it ran on when it asked, read before its wait.
      expect(landed, change).toEqual([change === 'rebuilt' ? 'container rt-made-up-new' : `volume ${ref}`]);
    }
  });

  it("a file ceiling default whose first agent on a runner is being deleted while it waits for its turn still reaches the runner's other agents (HB-1554 review)", async () => {
    const w = await makeWorld();
    envFile();
    const runner = new MockProvider();
    w.providers.set('mock2', runner);
    w.store.insertHost({ id: 'h2', ownerId: w.owner, kind: 'cloud', provider: 'mock2', name: 'Runner Two', settings: {}, createdAt: 'now' });
    const onRunner = async (id: string) => {
      w.store.insertAgent({ id, ownerId: w.owner, name: id, slug: id, state: 'STOPPED', aiProfileId: 'p1', hostId: 'h2', persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now' });
      const { runtimeRef } = await runner.provision({ agentId: id, slug: id, workspace: { files: {}, configPatch: { agentId: id, authMode: 'api-key' } }, env: {} });
      w.store.setAgentRuntimeRef(id, runtimeRef);
      w.store.insertChannel({ id: `c-${id}`, agentId: id, kind: 'telegram', accountId: `${id}bot`, secretRef: `chan/${id}`, deepLink: `https://t.me/${id}bot`, createdAt: 'now' });
      return runtimeRef;
    };
    await onRunner('r1');
    const ref2 = await onRunner('r2');
    const written: string[] = [];
    const onVolume = runner.execShellOnVolume.bind(runner);
    runner.execShellOnVolume = async (ref, script, o) => {
      if (script.includes('mediaMaxMb')) written.push(ref);
      return onVolume(ref, script, o);
    };
    // A slow change to the first agent's chat apps; it is being deleted by the time the default's turn comes.
    const { inChannelConfigTurn } = await import('../src/orchestrator/members/members.js');
    let release!: () => void;
    const slow = inChannelConfigTurn(w.store, 'r1', () => new Promise<void>((r) => { release = r; }));
    const asked = turnAsks.length;
    const putting = w.f.inject({ method: 'PUT', url: '/v1/machine-defaults', headers: as(), payload: { key: 'filesTelegram', value: '20' } });
    await until("the default's file ceiling for r1 to ask for its turn", () => turnAsks.slice(asked).includes('r1'));
    w.store.setAgentState('r1', 'DELETING');
    release();
    await slow;
    const put = await putting;
    expect(put.statusCode, put.body).toBe(200);
    // Was: the skip read as a runner it could not reach, and the runner's other agent was passed by.
    expect(written).toEqual([ref2]);
    expect(put.json().applied).toBe(1);
  });

  it('sleep after: a duration or off, at least 30 minutes, read by the next sweep; nobody but the machine owner may set it', async () => {
    const w = await makeWorld();
    envFile();
    expect((await w.f.inject({ method: 'PUT', url: '/v1/machine-defaults', headers: as(), payload: { key: 'sleepAfter', value: '12h' } })).statusCode).toBe(200);
    expect(hibernateAfterMs()).toBe(12 * 3_600_000);
    expect((await w.f.inject({ method: 'PUT', url: '/v1/machine-defaults', headers: as(), payload: { key: 'sleepAfter', value: '10m' } })).statusCode).toBe(400);
    expect((await w.f.inject({ method: 'PUT', url: '/v1/machine-defaults', headers: as(), payload: { key: 'sleepAfter', value: 'off' } })).statusCode).toBe(200);
    expect(hibernateAfterMs()).toBe(0);
    expect((await w.f.inject({ method: 'GET', url: '/v1/machine-defaults', headers: as('user-other') })).statusCode).toBe(403);
    expect((await w.f.inject({ method: 'PUT', url: '/v1/machine-defaults', headers: as('user-other'), payload: { key: 'sleepAfter', value: '1h' } })).statusCode).toBe(403);
    expect((await w.f.inject({ method: 'PUT', url: '/v1/machine-defaults', headers: as(), payload: { key: 'HATCHABOT_PORT', value: '1' } })).statusCode).toBe(400);
  });

  it('an agent\'s own file ceiling applies at once, capped by each app; the seed reads machine and agent values', async () => {
    const w = await makeWorld();
    const id = await seedRunningAgent(w);
    const res = await w.f.inject({ method: 'PATCH', url: `/v1/agents/${id}`, headers: as(), payload: { filesMaxMb: 200 } });
    expect(res.statusCode, res.body).toBe(200);
    expect(w.store.getAgent(id)!.filesMaxMb).toBe(200);
    expect(w.provider.execLog).toContainEqual(['config', 'set', 'channels.telegram.mediaMaxMb', '50']); // Telegram's own limit
    const base = { agentId: 'x', authMode: 'api-key' as const, model: 'm', openclawVersion: '2026.9.6' };
    const arg = (cmds: ReturnType<typeof buildConfigCommands>, path: string) => cmds.find((c) => c.argv[0] === 'config' && c.argv[2] === path)?.argv[3];
    process.env.HATCHABOT_FILES_MB_DISCORD = '30';
    const seeded = buildConfigCommands({ ...base, channelPlugins: ['discord'], pluginInstall: 'npm', discord: { token: 't', applicationId: 'a', allowFrom: [], rooms: { mode: 'off' } } } as never);
    expect(arg(seeded, 'channels.discord.mediaMaxMb')).toBe('30');
    const own = buildConfigCommands({ ...base, filesMaxMb: 5, channelPlugins: ['discord'], pluginInstall: 'npm', discord: { token: 't', applicationId: 'a', allowFrom: [], rooms: { mode: 'off' } } } as never);
    expect(arg(own, 'channels.discord.mediaMaxMb')).toBe('5');
    // Back to the machine's value.
    expect((await w.f.inject({ method: 'PATCH', url: `/v1/agents/${id}`, headers: as(), payload: { filesMaxMb: null } })).statusCode).toBe(200);
    expect(w.store.getAgent(id)!.filesMaxMb).toBeUndefined();
  });

  // 2026-09-30: "applies now, on every agent" reached only this machine's
  // agents; a runner's waited for a rebuild.
  it('memory per agent reaches agents on runners too; an unreachable runner is skipped after one failure', async () => {
    const w = await makeWorld();
    envFile();
    const runner = new MockProvider();
    const dead = new MockProvider();
    let deadTries = 0;
    dead.updateMemory = async () => { deadTries++; throw new Error('runner offline'); };
    w.providers.set('mock2', runner);
    w.providers.set('mock3', dead);
    w.store.insertHost({ id: 'h2', ownerId: w.owner, kind: 'cloud', provider: 'mock2', name: 'Runner Two', settings: {}, createdAt: 'now' });
    w.store.insertHost({ id: 'h3', ownerId: w.owner, kind: 'cloud', provider: 'mock3', name: 'Runner Off', settings: {}, createdAt: 'now' });
    await seedRunningAgent(w);
    const onRunner = async (id: string, hostId: string, prov: MockProvider) => {
      w.store.insertAgent({ id, ownerId: w.owner, name: id, slug: id, state: 'STOPPED', aiProfileId: 'p1', hostId, persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now' });
      const { runtimeRef } = await prov.provision({ agentId: id, slug: id, workspace: { files: {}, configPatch: { agentId: id, authMode: 'api-key' } }, env: {} });
      w.store.setAgentRuntimeRef(id, runtimeRef);
      return runtimeRef;
    };
    const ref2 = await onRunner('r1', 'h2', runner);
    await onRunner('d1', 'h3', dead);
    await onRunner('d2', 'h3', dead);
    const put = await w.f.inject({ method: 'PUT', url: '/v1/machine-defaults', headers: as(), payload: { key: 'agentMemory', value: '4g' } });
    expect(put.statusCode, put.body).toBe(200);
    expect(put.json().applied).toBe(2);
    expect(w.provider.memoryUpdates.map((u) => u.cap)).toEqual(['4g']);
    expect(runner.memoryUpdates).toEqual([{ runtimeRef: ref2, cap: '4g' }]);
    expect(deadTries).toBe(1);
  });

  // 2026-09-30: agents built before the ceiling existed ran with OpenClaw's
  // own 100 MB; the start sweep sets it where the app's section lacks it.
  it('the start sweep sets a missing file ceiling live, once, and only for the apps that lack it', async () => {
    const w = await makeWorld();
    const id = await seedRunningAgent(w);
    const ref = w.store.getAgent(id)!.runtimeRef!;
    const sweep = w.routes!.services.schedules.sweeps.retargetCronSweep;
    const sets = () => w.provider.execLog.filter((c) => c[0] === 'config' && c[1] === 'set' && String(c[2]).endsWith('.mediaMaxMb'));
    // The config says Telegram lacks it.
    w.provider.execResponses.set('sh', { code: 0, stdout: '["telegram"]', stderr: '' });
    await sweep();
    expect(sets()).toEqual([['config', 'set', 'channels.telegram.mediaMaxMb', '50']]);
    const read = w.provider.execLog.find((c) => c[0] === 'sh' && String(c[1]).includes('mediaMaxMb'));
    expect(read?.[1]).toMatch(/ telegram$/); // asks only about the apps it is on
    expect(w.store.listEvents([id]).some((e) => e.event === 'files.cap_backfilled')).toBe(true);
    // Now it has it: nothing more is set.
    w.provider.execLog.length = 0;
    w.provider.execResponses.set('sh', { code: 0, stdout: '[]', stderr: '' });
    await sweep();
    expect(sets()).toEqual([]);
    // A failed read sets nothing.
    w.provider.execResponses.set('sh', { code: 1, stdout: '', stderr: 'no config' });
    await sweep();
    expect(sets()).toEqual([]);
    expect(ref).toBeTruthy();
  });
});

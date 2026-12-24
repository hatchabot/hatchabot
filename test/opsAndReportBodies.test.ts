import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { offline, testWorld } from './helpers/testWorld.js';
import './support/world.js';
import { deferred } from './helpers/agentRoutesWorld.js';
import { until } from './helpers/until.js';

// The routes' door, as built with its handlers, but opened nowhere: its opens, and the machine each hands it, are watched here.
const door = vi.hoisted(() => vi.fn(async (_machine?: unknown) => ({ host: '127.0.0.1', port: 12345 })));
vi.mock(import('../src/ops/opsServer.js'), async original => {
  const real = await original();
  return { ...real, createOpsListener: (handlers) => ({ ...real.createOpsListener(handlers), open: door }) };
});

/**
 * The bodies of the Hatchabot agent's and Report a problem's routes, parsed
 * by their schemas where the old code first read them (HB-0814, HB-0808 step
 * 14): a field of the wrong type, or a body that is not an object, is a 400
 * that changes nothing; null is as good as left out. Made-up names only.
 */
/**
 * The readiness waits' timings, the fixture's own: test/support/world.ts sets
 * these only where the runner has none, and a runner's HATCHABOT_READY_POLL_MS
 * of 30 s ran the default-source case past its wait for RUNNING (HB-1706).
 */
const READINESS = { HATCHABOT_READY_POLL_MS: '1', HATCHABOT_READY_TIMEOUT_MS: '2000' };
/**
 * The file runs as on a runner that exported slow ones, set by plain assignment so vi.unstubAllEnvs puts each test
 * back to them: without the fixture's own, the default-source case waits out its wait for RUNNING (HB-1706).
 */
const RUNNERS = { HATCHABOT_READY_POLL_MS: '30000', HATCHABOT_READY_TIMEOUT_MS: '90000' };
const beforeRunners: Record<string, string | undefined> = {};
beforeAll(() => {
  for (const [name, value] of Object.entries(RUNNERS)) {
    beforeRunners[name] = process.env[name];
    process.env[name] = value;
  }
});
afterAll(() => {
  for (const [name, value] of Object.entries(beforeRunners)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});
const OWNER = 'user-owner';
const H = { 'x-hatchabot-owner': OWNER };
const JSON_H = { ...H, 'content-type': 'application/json' };

beforeEach(() => {
  door.mockClear();
  const dir = mkdtempSync(resolve(tmpdir(), 'hb-ops-bodies-'));
  vi.stubEnv('HATCHABOT_DB', join(dir, 'hatchabot.sqlite'));
  vi.stubEnv('HATCHABOT_EMBED_DEFAULT', 'baked');
  for (const [name, value] of Object.entries(READINESS)) vi.stubEnv(name, value);
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(offline);
  onTestFinished(() => {
    const calls = fetch.mock.calls.length;
    fetch.mockRestore();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
    expect(calls).toBe(0);
  });
});

async function world() {
  const { store, secrets, provider, f, register } = testWorld();
  store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
  store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'AI', vendor: 'openai', kind: 'api_key', model: 'gpt-5', secretRef: 'ai/p1', createdAt: 'now' });
  await secrets.put('ai/p1', ['made', 'up'].join('-'));
  const routes = await register({ channel: { pool: { availableCount: () => 0 } } as never, allowUnjailedOps: true });
  // The routes' work in the background (a setup under way) drained before the stubs above are taken away (the
  // hooks run last-registered first): setup that ran on read the runner's own settings and fetch (HB-1706).
  onTestFinished(() => routes.stop());
  return { store, f, provider };
}

describe('the operator\'s profile', () => {
  it('content of the wrong type, or a body that is not an object, is a 400 and keeps the profile', async () => {
    const { store, f } = await world();
    expect((await f.inject({ method: 'PUT', url: '/v1/operator-profile', headers: H, payload: { content: 'Bakes bread.' } })).statusCode).toBe(202);
    for (const payload of [JSON.stringify({ content: 5 }), JSON.stringify('Bakes bread.'), JSON.stringify([1])]) {
      const r = await f.inject({ method: 'PUT', url: '/v1/operator-profile', headers: JSON_H, payload });
      expect(r.statusCode).toBe(400);
      expect(r.json().error).toEqual(expect.any(String));
    }
    expect(store.getOperatorProfile(OWNER)).toBe('Bakes bread.');
    // Null is as good as left out: an empty profile, as before.
    expect((await f.inject({ method: 'PUT', url: '/v1/operator-profile', headers: H, payload: { content: null } })).json()).toMatchObject({ content: '' });
  });
});

describe('making the Hatchabot agent', () => {
  it.each(['before commit', 'after commit'])('holds exactly one slot %s', async phase => {
    const { store, f, provider } = await world();
    const member = 'member', aiProfileId = 'member-source', hostId = 'h1';
    const headers = { 'x-hatchabot-owner': member };
    store.insertAIProfile({ id: aiProfileId, ownerId: member, name: 'Garden AI', vendor: 'openai', kind: 'api_key', model: 'm', secretRef: 'ai/garden', createdAt: 'now' });
    const before = phase === 'before commit';
    for (let i = 1; i <= (before ? 9 : 8); i++) {
      store.insertAgent({ id: `garden-${i}`, ownerId: member, slug: `garden-${i}`, name: `Garden ${i}`, state: 'STOPPED',
        aiProfileId, hostId, persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now' });
    }
    const entered = deferred(), resume = deferred();
    const pause = () => { entered.resolve(); return resume.promise; };
    if (before) door.mockImplementationOnce(async () => { await pause(); return { host: '127.0.0.1', port: 12345 }; });
    else vi.spyOn(provider, 'listImageTags').mockImplementationOnce(async () => { await pause(); return []; });
    vi.stubEnv('HATCHABOT_MAX_AGENTS_PER_ACCOUNT', '10');
    const creating = Promise.resolve(f.inject({ method: 'POST', url: '/v1/ops-agent', headers, payload: { aiProfileId } }));
    try {
      await Promise.race([entered.promise, creating.then(res => { throw new Error(`Manager answered before pause: ${res.body}`); })]);
      expect(!!store.getOpsAgent(member)).toBe(!before);
      const create = (name: string) => f.inject({ method: 'POST', url: '/v1/agents', headers, payload: { name, aiProfileId, hostId, telegram: false } });
      if (!before) {
        const tenth = await create('Garden Ten');
        expect(tenth.statusCode, tenth.body).toBe(202);
      }
      const eleventh = await create('Garden Eleven');
      expect(eleventh.statusCode, eleventh.body).toBe(429);
    } finally {
      resume.resolve();
      await creating;
    }
    expect((await creating).statusCode).toBe(202);
  });

  it('reports another account’s reserved server slot until an uncommitted creation ends', async () => {
    const { f, store } = await world();
    vi.stubEnv('HATCHABOT_MAX_AGENTS_TOTAL', '1');
    const entered = deferred(), release = deferred();
    door.mockImplementationOnce(async () => {
      entered.resolve(); await release.promise;
      throw new Error('fixture door closed');
    });
    const room = async () => {
      const report = await f.inject({ url: '/v1/security/posture', headers: { 'x-hatchabot-owner': 'member' } });
      expect(report.statusCode).toBe(200);
      return report.json().report.limits.remainingAgents;
    };
    const creating = Promise.resolve(f.inject({ method: 'POST', url: '/v1/ops-agent', headers: H, payload: {} }));
    try {
      await Promise.race([entered.promise, creating.then(res => { throw new Error(res.body); })]);
      expect(store.countLiveAgents()).toBe(0);
      expect(await room()).toBe(0);
    } finally {
      release.resolve();
      await creating;
    }
    expect((await creating).statusCode).toBe(409);
    expect(await room()).toBe(1);
  });

  it('background setup waits by the fixture\'s own short readiness timings, whatever the runner exported', () => {
    expect(process.env).toMatchObject(READINESS);
  });

  it.each([
    { timeoutMs: 21, polls: 3 },
    // A deadline that is not three intervals: a setup that stopped after three, whatever its deadline, passed the
    // first case alone (HB-1706).
    { timeoutMs: 35, polls: 5 },
  ])('polls an unsettled agent every 7 ms and lets it go live at its deadline of $timeoutMs ms, after $polls probes', async ({ timeoutMs, polls }) => {
    const { store, provider, f } = await world();
    vi.stubEnv('HATCHABOT_READY_POLL_MS', '7');
    vi.stubEnv('HATCHABOT_READY_TIMEOUT_MS', String(timeoutMs));
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    // A case that fails part-way leaves its setup asleep on a faked timer, which the real timers would never wake:
    // the drain then waited out its 10 s. Moved past the deadline first, the setup goes on and ends (HB-1706).
    onTestFinished(async () => {
      await vi.advanceTimersByTimeAsync(timeoutMs);
      vi.useRealTimers();
    });

    const probes: number[] = [];
    const exec = provider.exec.bind(provider);
    provider.exec = async (ref, args, opts) => {
      if (args[0] !== 'skills' || args[1] !== 'check') return exec(ref, args, opts);
      probes.push(Date.now());
      return { code: 1, stdout: '', stderr: 'still starting' };
    };
    const created = await f.inject({ method: 'POST', url: '/v1/ops-agent', headers: H, payload: {} });
    expect(created.statusCode, created.body).toBe(202);
    const { id } = store.getOpsAgent(OWNER)!;
    await until('the first skills check', () => {
      const a = store.getAgent(id);
      if (a?.state === 'FAILED') throw new Error(a.stateReason);
      return probes.length;
    });
    const start = probes[0]!;
    const every = Array.from({ length: polls }, (_, k) => start + 7 * k);
    for (let k = 1; k < polls; k++) {
      await vi.advanceTimersByTimeAsync(6);
      expect(probes).toEqual(every.slice(0, k));
      await vi.advanceTimersByTimeAsync(1);
      expect(probes).toEqual(every.slice(0, k + 1));
    }
    const ready = () => store.listEvents([id]).find(e => e.event === 'runtime.ready');
    await vi.advanceTimersByTimeAsync(timeoutMs - 7 * (polls - 1) - 1);
    expect(store.getAgent(id)?.state).toBe('PROVISIONING');
    expect(ready()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(ready()?.detail).toMatchObject({ settled: false, polls, afterHealthyMs: timeoutMs });
    expect(probes).toEqual(every);
    await until('the agent to go live after the readiness deadline', () => store.getAgent(id)?.state === 'RUNNING');
    // Runtime-spec construction opens the door for its machine, which reads where itself.
    expect(door).toHaveBeenCalledWith(provider);
  });

  it('a source id of the wrong type is a 400 that makes nothing; null takes the default', async () => {
    const { store, f, provider } = await world();
    const bad = await f.inject({ method: 'POST', url: '/v1/ops-agent', headers: H, payload: { aiProfileId: 7 } });
    expect(bad.statusCode).toBe(400);
    expect(store.getOpsAgent(OWNER)).toBeUndefined();
    expect(door).not.toHaveBeenCalled();
    const ok = await f.inject({ method: 'POST', url: '/v1/ops-agent', headers: H, payload: { aiProfileId: null } });
    expect(ok.statusCode).toBe(202);
    const agent = store.getOpsAgent(OWNER)!;
    expect(agent.aiProfileId).toBe('p1');
    await until('background provisioning to finish', () => store.getAgent(agent.id)?.state === 'RUNNING');
    // The creation route opens the door for the machine its build does, and
    // the door reads where from it (HB-1716): the creation first, then the build.
    expect(door).toHaveBeenCalledTimes(2);
    expect(door.mock.calls[0]![0]).toBe(provider);
    expect(door.mock.calls[1]![0]).toBe(provider);
  });
});

describe('a problem report\'s draft', () => {
  it('a field of the wrong type is a 400 that keeps nothing; the old words for a missing title stay', async () => {
    const { store, f } = await world();
    const bad = await f.inject({ method: 'POST', url: '/v1/problem-reports', headers: H, payload: { title: 'It stopped', whatHappened: 'It stopped answering.', steps: 3 } });
    expect(bad.statusCode).toBe(400);
    expect(store.listProblemReports(OWNER)).toEqual([]);
    const none = await f.inject({ method: 'POST', url: '/v1/problem-reports', headers: H, payload: { whatHappened: 'It stopped answering.' } });
    expect(none.statusCode).toBe(400);
    expect(none.json().error).toBe('A title and what happened, in a sentence or two.');
  });

  it('an edit of the wrong type is a 400 that changes nothing, even for a draft that is not there', async () => {
    const { store, f } = await world();
    const made = (await f.inject({ method: 'POST', url: '/v1/problem-reports', headers: H, payload: { title: 'It stopped', whatHappened: 'It stopped answering.', by: null } })).json();
    expect(made.by).toBe('person');
    const bad = await f.inject({ method: 'PATCH', url: `/v1/problem-reports/${made.id}`, headers: H, payload: { title: ['x'] } });
    expect(bad.statusCode).toBe(400);
    expect(store.getProblemReport(OWNER, made.id)!.title).toBe(made.title);
    expect((await f.inject({ method: 'PATCH', url: '/v1/problem-reports/no-such', headers: H, payload: { body: 5 } })).statusCode).toBe(400);
    expect((await f.inject({ method: 'PATCH', url: '/v1/problem-reports/no-such', headers: H, payload: { body: 'x' } })).statusCode).toBe(404);
  });
});

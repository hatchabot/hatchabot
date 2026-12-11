import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { offline, testWorld } from './helpers/testWorld.js';
import './support/world.js';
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
// The shared fixture supplies defaults and respects overrides already in the runner.
const readiness = vi.hoisted(() => ({
  poll: process.env.HATCHABOT_READY_POLL_MS ?? '1',
  timeout: process.env.HATCHABOT_READY_TIMEOUT_MS ?? '2000',
}));
const OWNER = 'user-owner';
const H = { 'x-hatchabot-owner': OWNER };
const JSON_H = { ...H, 'content-type': 'application/json' };

beforeEach(() => {
  door.mockClear();
  const dir = mkdtempSync(resolve(tmpdir(), 'hb-ops-bodies-'));
  vi.stubEnv('HATCHABOT_DB', join(dir, 'hatchabot.sqlite'));
  vi.stubEnv('HATCHABOT_EMBED_DEFAULT', 'baked');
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
  await register({ channel: { pool: { availableCount: () => 0 } } as never, allowUnjailedOps: true });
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
  it('uses the route fixture readiness timings for background provisioning', () => {
    expect(process.env.HATCHABOT_READY_POLL_MS).toBe(readiness.poll);
    expect(process.env.HATCHABOT_READY_TIMEOUT_MS).toBe(readiness.timeout);
  });

  it('polls an unsettled agent at the configured interval and lets it go live at the deadline', async () => {
    const { store, provider, f } = await world();
    vi.stubEnv('HATCHABOT_READY_POLL_MS', '7');
    vi.stubEnv('HATCHABOT_READY_TIMEOUT_MS', '21');
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    onTestFinished(() => { vi.useRealTimers(); });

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
    await vi.advanceTimersByTimeAsync(6);
    expect(probes).toEqual([start]);
    await vi.advanceTimersByTimeAsync(1);
    expect(probes).toEqual([start, start + 7]);
    await vi.advanceTimersByTimeAsync(13);
    expect(store.getAgent(id)?.state).toBe('PROVISIONING');
    await vi.advanceTimersByTimeAsync(1);
    expect(store.listEvents([id]).find(e => e.event === 'runtime.ready')?.detail)
      .toMatchObject({ settled: false, polls: 3, afterHealthyMs: 21 });
    expect(probes).toEqual([start, start + 7, start + 14]);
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

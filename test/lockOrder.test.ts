import { describe, expect, it, vi } from 'vitest';
import type { Node } from '@oxc-project/types';
import { parseAst } from 'vite';
import { walkRuntime } from './helpers/routeBuilders.js';
import { readFileSync } from 'node:fs';
import { sourceFiles } from './helpers/importCycles.js';
import { LOCK_ORDER } from '../src/orchestrator/coordination/lockOrder.js';
import { keyedLock, semaphore } from '../src/util/queues.js';
import { gate } from './support/patchWorld.js';
import { reserve } from '../src/orchestrator/coordination/reservations.js';
import { busyDone, busyWaiters, freedWithin, markBusy, whileBusy } from '../src/orchestrator/coordination/busy.js';
import { as, makeWorld, seedRunningAgent } from './support/world.js';
import { checkLocks, heldLocks } from './helpers/checkLocks.js';
import Database from 'better-sqlite3';
import { Store } from '../src/store/store.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { MemSecrets } from './helpers/memSecrets.js';
import { quietOperations } from './helpers/quietOperations.js';
import type { ChannelProvisioner } from '../src/channels/channel.js';
import { exportAgent, importAgent } from '../src/orchestrator/transfer/transfer.js';
import { imageTagTurn } from '../src/orchestrator/machines/imageRecipe.js';

vi.mock('../src/util/queues.js', async importOriginal => {
  const queues = await importOriginal<typeof import('../src/util/queues.js')>();
  const { checkedKeyedLock, checkedSlots, checkedCoalescer } = await import('./helpers/checkLocks.js');
  return { ...queues, keyedLock: checkedKeyedLock(queues.keyedLock), semaphore: checkedSlots(queues.semaphore), coalescer: checkedCoalescer(queues.coalescer) };
});
vi.mock('../src/orchestrator/coordination/reservations.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/orchestrator/coordination/reservations.js')>();
  const { checkedReservations } = await import('./helpers/checkLocks.js');
  return { ...actual, ...checkedReservations(actual) };
});

/** The acquire, protected call and finally-release belong to one function in that order. */
function directlyProtects(source: string, pool: string, work: string): boolean {
  const isFunction = (n: Node): n is Extract<Node, { type: 'ArrowFunctionExpression' | 'FunctionExpression' | 'FunctionDeclaration' }> => n.type === 'ArrowFunctionExpression' || n.type === 'FunctionDeclaration' || n.type === 'FunctionExpression';
  const calls = (n: Node, name: string) => n.type === 'CallExpression' && source.slice(n.callee.start, n.callee.end) === name;
  const directlyCalls = (block: Node, name: string) => {
    let found = false;
    walkRuntime(block, n => {
      if (isFunction(n)) return false;
      if (calls(n, name)) found = true;
    });
    return found;
  };
  let protectedWork = false;
  walkRuntime(parseAst(source, { lang: 'ts' }), fn => {
    if (!isFunction(fn) || !fn.body) return;
    let acquired = false;
    walkRuntime(fn.body, n => {
      if (isFunction(n)) return false;
      if (n.type === 'AwaitExpression' && calls(n.argument, pool + '.acquire')) acquired = true;
      if (acquired && n.type === 'TryStatement' && n.finalizer
          && directlyCalls(n.block, work) && directlyCalls(n.finalizer, pool + '.release')) protectedWork = true;
    });
  });
  return protectedWork;
}

async function competeWhilePaused(pause: ReturnType<typeof gate>, work: Promise<unknown>, id: string) {
  try {
    await Promise.race([pause.reached, work.then(() => { throw Error('Work ended before the provider call'); })]);
    // Release on an unexpected admission too, so a failing test cannot strand the fixture.
    expect(() => reserve(id, 'stop').release()).toThrow(/already running/);
  } finally { pause.open(); }
}

describe('documented lock nesting', () => {
  it('lists exactly the documented paths, outer first', () => {
    const doc = readFileSync(new URL('../docs/architecture.md', import.meta.url), 'utf8');
    const section = doc.split('## Lock order')[1]!.split('\n## ')[0]!;
    const paths = [...section.matchAll(/^\| ((?:`[^|`]+` → )+`[^|`]+`) \|/gm)]
      .map(row => [...row[1]!.matchAll(/`([^`]+)`/g)].map(m => m[1]));
    expect(paths).toEqual(LOCK_ORDER);
  });

  it('identifies every listed queue at its real construction site', () => {
    const names: Record<string, string> = {
      'sourceUsage.ts:turns': 'sampling', 'members.ts:turns': 'channelConfigTurns',
      'definitionPush.ts:working': 'definitionSlots', 'classChanges.ts:one': 'limitsAfterRestart',
      'modelRuntime.ts:slots': 'modelSlots',
    };
    const labels = sourceFiles('src').flatMap(file => {
      const source = readFileSync(file, 'utf8');
      return [...source.matchAll(/([#\w]+)\s*=\s*(?:keyedLock\(\{ name: |semaphore\([^,()]+, |coalescer(?:<[^>]+>)?\()'([^']+)'/g)].map(([, binding, label]) => {
        expect(label, file).toBe(names[`${file.split('/').at(-1)}:${binding}`] ?? binding);
        return label;
      });
    });
    const listed = new Set<string>(LOCK_ORDER.flat());
    listed.delete('reservation'); // The reservation has its own factory.
    expect(labels.sort()).toEqual([...listed].sort());
  });

  it('acquires and releases each production slot directly', () => {
    for (const [file, pool, work] of [
      ['lifecycle/rebuildQueue', 'checkpointGate', 'rebuildAgent'], ['lifecycle/rebuildQueue', 'rebuildGate', 'rebuildAgent'],
      ['lifecycle/modelRuntime', 'slots', 'serveOwed'], ['definition/definitionPush', 'working', 'withCoreFilesTurn'],
      ['lifecycle/classChanges', 'one', 'limitsTold'],
    ] as const) {
      const source = readFileSync(`src/orchestrator/${file}.ts`, 'utf8');
      expect(directlyProtects(source, pool, work), `${pool} around ${work}`).toBe(true);
    }
    const wrapped = `
      const working = semaphore(4, 'definitionSlots');
      const inSlot = async <T>(fn: () => Promise<T>): Promise<T> => {
        await working.acquire();
        try { return await fn(); } finally { working.release(); }
      };
      children.map(async child => inSlot(() => withCoreFilesTurn(child.id, push)));
    `;
    expect(directlyProtects(wrapped, 'working', 'withCoreFilesTurn')).toBe(false);
  });

  it.each(['unbounded', 'bounded'])('rejects the %s reservation wait under a files turn before queueing', async kind => {
    const release = markBusy('waiting');
    const cancel = new AbortController();
    const files = keyedLock({ name: 'agentsMdTurns' });
    try {
      const pending = checkLocks(() => files.run('waiting', async () => {
        const wait = kind === 'unbounded' ? busyDone('waiting', cancel.signal) : freedWithin('waiting', 1000, cancel.signal);
        // A missed inversion can finish without leaving a waiter behind.
        expect(busyWaiters('waiting')).toBe(0);
        await wait;
      }));
      await expect(pending).rejects.toThrow(/agentsMdTurns.*reservation/);
      expect(busyWaiters('waiting')).toBe(0);
    } finally { cancel.abort(); release(); }
  });

  it('rejects an inverted wait before queueing, allows the documented try and forgets an early release', async () => {
    const rebuild = semaphore(1, 'rebuildGate');
    const limits = keyedLock({ name: 'limitApplies' });
    const files = keyedLock({ name: 'agentsMdTurns' });
    await expect(checkLocks(() => limits.run('a', async () => { await rebuild.acquire(); rebuild.release(); })))
      .rejects.toThrow(/limitApplies.*rebuildGate/);
    const definitions = semaphore(4, 'definitionSlots');
    await expect(checkLocks(() => whileBusy('a', 'file-save', async () => { await definitions.acquire(); definitions.release(); })))
      .rejects.toThrow(/reservation.*definitionSlots/);
    await checkLocks(async () => {
      await files.run('a', () => whileBusy('a', 'file-save', async () => {
        expect(heldLocks()).toEqual(['agentsMdTurns', 'reservation']);
      }));
      await rebuild.acquire();
      await Promise.resolve();
      expect(heldLocks()).toEqual(['rebuildGate']);
      rebuild.release();
      expect(heldLocks()).toEqual([]);
    });
  });

  it('tracks concurrent slot holders in their own awaiting continuations', async () => {
    const slots = semaphore(1, 'modelSlots');
    await checkLocks(async () => {
      const pause = gate();
      const first = (async () => {
        await slots.acquire();
        pause.reach();
        try { await pause.held; expect(heldLocks()).toEqual(['modelSlots']); } finally { slots.release(); }
      })();
      await pause.reached;
      expect(heldLocks()).toEqual([]);
      const second = (async () => {
        await slots.acquire();
        try { expect(heldLocks()).toEqual(['modelSlots']); } finally { slots.release(); }
      })();
      pause.open();
      await Promise.all([first, second]);
      expect(heldLocks()).toEqual([]);
    });
  });

  it('takes the pasted bot handle before the agent reservation during attach', async () => {
    const w = await makeWorld(undefined, 0, { oauthFetch: async () => Response.json({ ok: true, result: { username: 'gardenbot' } }) });
    try {
      const id = await seedRunningAgent(w);
      w.store.deleteChannelForAgent(id, 'telegram');
      w.store.setAgentState(id, 'STOPPED');
      w.channel.submitToken = async () => {};
      w.channel.provision = async () => ({ accountId: 'gardenbot', secretRef: 'chan/garden', deepLink: 'https://example.test/garden' });
      const paths = await checkLocks(async () => {
        const reply = await w.f.inject({ method: 'POST', url: `/v1/agents/${id}/telegram`, headers: as(), payload: { token: '42:made-up-token' } });
        expect(reply.statusCode, reply.body).toBe(202);
        expect(w.store.getChannelForAgent(id)?.accountId).toBe('gardenbot');
      });
      expect(paths).toContain('pastedBotTurns > reservation');
    } finally { w.routes?.stop(); await w.f.close(); }
  });

  it('observes the real rebuild and archive', async () => {
    const w = await makeWorld();
    try {
      const id = await seedRunningAgent(w);
      const life = w.routes!.services.lifecycle;
      const post = (verb: string) => w.f.inject({ method: 'POST', url: `/v1/agents/${id}/${verb}`, headers: as() });
      const paths = await checkLocks(async () => {
        expect(life.queue.kickRebuild(id, { checkpoint: true })).toBe(true);
        await life.queue.inFlight(id);
        expect(w.store.listOperations([id])[0]?.status).toBe('succeeded');
      });
      expect(paths).toContain('checkpointGate > rebuildGate > reservation');
      const archive = await checkLocks(async () => {
        const reply = await post('archive');
        expect(reply.statusCode, reply.body).toBe(200);
      });
      expect(archive).toContain('reservation > rowLocks');
    } finally { await w.f.close(); }
  });

  it.each(['start', 'wake'])('reserves the same agent throughout the %s provider call', async verb => {
    const w = await makeWorld();
    try {
      const id = await seedRunningAgent(w);
      const post = (action: string) => w.f.inject({ method: 'POST', url: `/v1/agents/${id}/${action}`, headers: as() });
      expect((await post('stop')).statusCode).toBe(200);
      if (verb === 'wake') w.store.setHibernated(id, new Date().toISOString());
      const starting = gate();
      const start = w.provider.start.bind(w.provider);
      vi.spyOn(w.provider, 'start').mockImplementationOnce(async ref => {
        starting.reach();
        await starting.held;
        return start(ref);
      });
      const work = checkLocks(async () => {
        const result = await post(verb);
        expect(result.statusCode, result.body).toBe(200);
      });
      const [, paths] = await Promise.all([competeWhilePaused(starting, work, id), work]);
      expect(paths).toContain(verb === 'wake' ? 'waking > reservation > limitApplies' : 'reservation > limitApplies');
    } finally { await w.f.close(); }
  });

  it('keeps the recovery reservation across the source start in a move rollback', async () => {
    const w = await makeWorld();
    try {
      const id = await seedRunningAgent(w);
      const ref = w.store.getAgent(id)!.runtimeRef!;
      await w.provider.stop(ref);
      w.store.setAgentState(id, 'STOPPED');
      w.store.insertOperation({ id: 'move', kind: 'migrate', agentId: id, hostId: 'h1', status: 'interrupted',
        bootId: 'old', params: { wasRunning: true, runtimeRef: ref, peerName: 'other' }, requestedAt: 'then', updatedAt: 'then' });
      const starting = gate(), verifying = gate();
      const status = w.provider.status.bind(w.provider);
      vi.spyOn(w.provider, 'status').mockImplementation(async (...args) => {
        if (w.store.getOperation('move')?.params.undoStart === 'requested') {
          verifying.reach();
          await verifying.held;
        }
        return status(...args);
      });
      const handoff: string[] = [];
      const update = w.store.updateOperation.bind(w.store);
      vi.spyOn(w.store, 'updateOperation').mockImplementation((op, changes) => {
        if (op === 'move' && changes.params?.undoStart === 'handed-off') {
          try { reserve(id, 'stop').release(); handoff.push('free'); }
          catch (err) { handoff.push((err as Error).message); }
        }
        return update(op, changes);
      });
      const start = w.provider.start.bind(w.provider);
      vi.spyOn(w.provider, 'start').mockImplementationOnce(async runtime => {
        starting.reach();
        await starting.held;
        return start(runtime);
      });
      const work = checkLocks(() => w.routes!.resumeOperations());
      try {
        await competeWhilePaused(starting, work, id);
        await competeWhilePaused(verifying, work, id);
      } finally { starting.open(); verifying.open(); await work; }
      expect(handoff).toEqual(['Another operation is already running on this agent.']);
      expect(w.store.getOperation('move')?.outcome).toContain('started here again');
    } finally { await w.f.close(); }
  });
});

/**
 * An import onto a runner takes a tag's turn here, then the runner's
 * (HB-1962). Both are `recipeBuilds` turns, keyed by a machine's number,
 * which is given at its first use: the order of the keys says nothing of
 * which machine is which, so the nesting is judged by role (the lock's
 * `nests`), whichever was seen first (HB-1962 review).
 */
describe('an image tag’s turns on two machines', () => {
  const TAG = 'hatchabot-runtime:derived-media';
  async function machine() {
    const store = new Store(new Database(':memory:'));
    const secrets = new MemSecrets();
    const provider = new MockProvider();
    store.insertHost({ id: 'h1', ownerId: 'o', kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
    store.insertAIProfile({ id: 'p1', ownerId: 'o', name: 'Claude', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', secretRef: 'ai/p1', createdAt: 'now' });
    await secrets.put('ai/p1', 'sk-test');
    const channel = { kind: 'telegram' } as unknown as ChannelProvisioner;
    return { store, provider, deps: { store, operations: quietOperations(store), secrets, provider, channel, sleep: async () => {} } };
  }
  /** A web-only agent pinned to the tag, downloaded. */
  async function copy() {
    const src = await machine();
    src.store.insertAgent({ id: 'a1', ownerId: 'o', name: 'Kitchen', slug: 'kitchen', state: 'PROVISIONING', aiProfileId: 'p1', hostId: 'h1', persona: '', sharedMemory: true, webOnly: true, createdAt: 'now', updatedAt: 'now' });
    src.store.insertMembership({ id: 'm1', agentId: 'a1', userId: 'o', role: 'owner', status: 'active' });
    const { runtimeRef } = await src.provider.provision({ agentId: 'a1', slug: 'kitchen', workspace: { files: {}, configPatch: { agentId: 'kitchen', authMode: 'api-key' } }, env: {} });
    src.store.setAgentRuntimeRef('a1', runtimeRef);
    src.store.setAgentState('a1', 'RUNNING');
    src.store.setAgentImage('a1', TAG);
    src.store.upsertDerivedImage({ name: 'media', tag: TAG, base: 'hatchabot-runtime:2026.7.1-2', dockerfile: 'RUN apt-get update && apt-get install -y ffmpeg', createdBy: 'o' });
    src.store.setDerivedImageStatus('media', 'READY');
    return (await exportAgent(src.deps as never, 'a1')).data;
  }

  it.each(['runner', 'this machine'])('the import’s turns, here then the runner’s, pass the check whichever machine was numbered first (%s first)', async (first) => {
    const dst = await machine();
    const runner = new MockProvider();
    runner.tags.push({ tag: TAG, imageId: 'on-runner' });
    dst.store.insertHost({ id: 'runner', ownerId: 'o', kind: 'cloud', provider: 'mock-runner', name: 'Runner', settings: {}, createdAt: 'now' });
    // The runner's image is its record's own build, so the import pins it (HB-1572: with no record, a runner's image of a derived name is never pinned by its name).
    dst.store.upsertDerivedImage({ name: 'media', tag: TAG, base: 'hatchabot-runtime:2026.7.1-2', dockerfile: 'RUN apt-get update && apt-get install -y ffmpeg', createdBy: 'o', machine: 'runner' });
    dst.store.setDerivedImageStatus('media', 'READY');
    // Numbered in this order, by their first turn asked for.
    for (const m of first === 'runner' ? [runner, dst.provider] : [dst.provider, runner]) imageTagTurn(m, TAG).busy();
    const file = await copy();
    const paths = await checkLocks(async () => {
      const agent = await importAgent({ ...dst.deps, provider: runner } as never, file, {
        ownerId: 'o', hostId: 'runner', localImageProvider: () => dst.provider, mayBuild: true, afterStart() {},
      });
      expect(dst.store.getAgent(agent.id)).toMatchObject({ hostId: 'runner', image: TAG });
    });
    expect(paths).toContain('recipeBuilds > recipeBuilds');
    // The other way round, the runner's turn and then this machine's, is refused before it waits, in either order.
    await expect(checkLocks(() => imageTagTurn(runner, TAG).run(() => imageTagTurn(dst.provider, TAG, { here: true }).run(async () => {}))))
      .rejects.toThrow('Lock order: recipeBuilds already held while taking recipeBuilds');
    expect(heldLocks()).toEqual([]);
  });
});

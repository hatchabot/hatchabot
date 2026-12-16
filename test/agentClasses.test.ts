import { afterEach, describe, expect, it, vi, onTestFinished } from 'vitest';
import * as classRoutes from '../src/api/agents/classRoutes.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { testWorld } from './helpers/testWorld.js';
import { as, makeWorld, seedRunningAgent, type World } from './support/world.js';
import { LOCAL_OWNER } from '../src/api/principal.js';
import { fresh } from './helpers/oneAgentStore.js';
import { deferred } from './helpers/agentRoutesWorld.js';
import { routeWorld } from './helpers/unjailedRoutes.js';

const OWNER = 'user-o';
const H = { 'x-hatchabot-owner': OWNER };

async function world(beforeRegister?: (store: ReturnType<typeof testWorld>['store']) => void) {
  const { store, provider, f, register } = testWorld();
  store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'box', settings: {}, createdAt: 'now' });
  store.insertAIProfile({ id: 'p1', ownerId: OWNER, name: 'Claude', vendor: 'anthropic', kind: 'api_key', model: 'claude-opus-4-8', models: ['claude-sonnet-5', 'claude-fable-5'], secretRef: 'ai/p1', createdAt: 'now' });
  const { runtimeRef } = await provider.provision({ agentId: 'a1', slug: 'kitchen', workspace: { files: {}, configPatch: { agentId: 'kitchen', authMode: 'api-key' } as any }, env: {} });
  await provider.start(runtimeRef);
  store.insertAgent({ id: 'a1', ownerId: OWNER, name: 'Kitchen', slug: 'kitchen', state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1', runtimeRef, persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now' } as any);
  beforeRegister?.(store);
  await register();
  return { store, provider, f };
}

describe('agent classes', () => {
  it('a number where an image, memory cap or swap allowance belongs is a 400, not a 500 (HB-0362)', async () => {
    const { store, f } = await world();
    for (const field of ['image', 'memoryCap', 'swapAllowance']) {
      const r = await f.inject({ method: 'POST', url: '/v1/agent-classes', headers: H, payload: { name: 'Pantry', [field]: 42 } });
      expect(r.statusCode, field).toBe(400);
      expect(r.json().error).toBe(`${field}: a string.`);
    }
    expect(store.listAgentClasses(OWNER)).toEqual([]);
  });

  it('creates a class and assigning it applies the class model live (no rebuild)', async () => {
    const { store, provider, f } = await world();
    const created = await f.inject({ method: 'POST', url: '/v1/agent-classes', headers: H, payload: { name: 'Light', model: 'claude-sonnet-5' } });
    expect(created.statusCode).toBe(200);
    const classId = created.json().class.id;

    const assign = await f.inject({ method: 'POST', url: '/v1/agents/a1/class', headers: H, payload: { classId } });
    expect(assign.statusCode).toBe(200);
    expect(assign.json()).toMatchObject({ classId, rebuild: false });
    // wrote the override + live-applied via `models set`, no rebuild
    expect(store.getAgent('a1')!.model).toBe('claude-sonnet-5');
    expect(store.getAgent('a1')!.classId).toBe(classId);
    expect(provider.execLog.some((c) => Array.isArray(c) && c[0] === 'models' && c[1] === 'set')).toBe(true);
  });

  it('editing a class re-applies its model to member agents', async () => {
    const { store, f } = await world();
    const classId = (await f.inject({ method: 'POST', url: '/v1/agent-classes', headers: H, payload: { name: 'Tier', model: 'claude-sonnet-5' } })).json().class.id;
    await f.inject({ method: 'POST', url: '/v1/agents/a1/class', headers: H, payload: { classId } });
    const edit = await f.inject({ method: 'PUT', url: `/v1/agent-classes/${classId}`, headers: H, payload: { model: 'claude-fable-5' } });
    expect(edit.statusCode).toBe(200);
    expect(edit.json()).toMatchObject({ applied: 1 });
    expect(store.getAgent('a1')!.model).toBe('claude-fable-5'); // propagated
  });

  it('deleting a class clears the tag but leaves the agent model as-is', async () => {
    const { store, f } = await world();
    const classId = (await f.inject({ method: 'POST', url: '/v1/agent-classes', headers: H, payload: { name: 'X', model: 'claude-sonnet-5' } })).json().class.id;
    await f.inject({ method: 'POST', url: '/v1/agents/a1/class', headers: H, payload: { classId } });
    await f.inject({ method: 'DELETE', url: `/v1/agent-classes/${classId}`, headers: H });
    expect(store.getAgent('a1')!.classId).toBeUndefined();
    expect(store.getAgent('a1')!.model).toBe('claude-sonnet-5'); // kept
    expect(store.listAgentClasses(OWNER)).toHaveLength(0);
  });

  it('refuses a duplicate class name (case-insensitive) on create and rename', async () => {
    const { f } = await world();
    const a = await f.inject({ method: 'POST', url: '/v1/agent-classes', headers: H, payload: { name: 'Light' } });
    expect(a.statusCode).toBe(200);
    const dup = await f.inject({ method: 'POST', url: '/v1/agent-classes', headers: H, payload: { name: 'light' } });
    expect(dup.statusCode).toBe(400); // was an unhandled SQLITE_CONSTRAINT → 500
    const b = (await f.inject({ method: 'POST', url: '/v1/agent-classes', headers: H, payload: { name: 'Heavy' } })).json().class.id;
    const ren = await f.inject({ method: 'PUT', url: `/v1/agent-classes/${b}`, headers: H, payload: { name: 'Light' } });
    expect(ren.statusCode).toBe(400);
  });

  it('lets a class owner edit a split-owner class while its foreign member still awaits recovery (HB-1819)', async () => {
    const { store, f } = await world(store => {
      store.upsertAgentClass({ id: 'light', ownerId: 'user-pond', name: 'Light', model: 'claude-sonnet-5' });
      store.setAgentClassIf('a1', null, 'light');
      store.setAgentHold('a1', 'class-detach', 'light');
      vi.spyOn(store, 'setAgentClassIf').mockImplementationOnce(() => { throw Error('fixture disk full'); });
    });
    onTestFinished(() => f.close());
    const result = await f.inject({ method: 'PUT', url: '/v1/agent-classes/light', headers: { 'x-hatchabot-owner': 'user-pond' },
      payload: { name: 'School' } });
    expect(result.statusCode, result.body).toBe(200);
    expect(result.json()).toMatchObject({ applied: 0, class: { name: 'School' } });
    expect(store.agentHold('a1', 'class-detach')).toBe('light');
    expect(store.getAgent('a1')?.model).toBeUndefined();
  });

  it('refuses a split-owner member’s foreign class like an absent one before reading settings or taking a hold or queue (HB-1829)', async () => {
    const register = classRoutes.registerClassRoutes;
    const registration = vi.spyOn(classRoutes, 'registerClassRoutes').mockImplementationOnce((app, ctx) => {
      vi.spyOn(ctx.settings.sourceHolds, 'withSourceHold');
      vi.spyOn(ctx.settings.classes, 'inClassQueue');
      register(app, ctx);
    });
    onTestFinished(() => registration.mockRestore());
    const { store, f } = await world();
    onTestFinished(() => f.close());
    const { sourceHolds, classes } = registration.mock.calls[0]![1].settings;
    const owner = 'user-pond';
    const classId = 'pond-class';
    store.upsertAgentClass({ id: classId, ownerId: owner, name: 'Pond', aiProfileId: 'pond-source' });
    expect(store.setAgentClassIf('a1', null, classId)).toBe(true);
    const assign = () => f.inject({ method: 'POST', url: '/v1/agents/a1/class', headers: H, payload: { classId } });

    // Start the owner's deletion as the assignment reads its destination.
    const db = store.rawDb();
    const prepare = db.prepare.bind(db);
    let deletion: Promise<number> | undefined;
    let startDelete = true;
    const reads: string[] = [];
    const statements = vi.spyOn(db, 'prepare').mockImplementation(sql => {
      if (/SELECT .* FROM agent_classes/i.test(sql)) {
        reads.push(sql);
        if (startDelete) {
          startDelete = false; // Delete now reads ownership synchronously during injection.
          deletion = f.inject({ method: 'DELETE', url: '/v1/agent-classes/' + classId,
            headers: { 'x-hatchabot-owner': owner } }).then(r => r.statusCode);
        }
      }
      return prepare(sql);
    });
    const foreign = await assign();
    expect(await deletion).toBe(200);
    expect(foreign.statusCode).toBe(404);
    expect(foreign.json()).toEqual({ error: 'No such class.' });
    const firstRead = reads[0]!;
    // Only the owner's delete reads settings, before and inside its queue.
    const settingsRead = expect.stringMatching(/^SELECT \* FROM agent_classes\b/i);
    expect(reads).toEqual([firstRead, firstRead, settingsRead, firstRead, settingsRead]);
    reads.length = 0;
    const absent = await assign();
    expect([absent.statusCode, absent.body]).toEqual([foreign.statusCode, foreign.body]);
    expect(reads).toEqual([firstRead]);
    expect(sourceHolds.withSourceHold).not.toHaveBeenCalled();
    // Only the owner's delete entered the queue, once.
    expect(vi.mocked(classes.inClassQueue).mock.calls.map(([ids]) => ids)).toEqual([[classId]]);
    statements.mockRestore();
    expect(store.getAgentClass(classId)).toBeUndefined();
    expect(firstRead).toMatch(/owner_id = \? AND id = \?/);
    const plan = db.prepare('EXPLAIN QUERY PLAN ' + firstRead).all(OWNER, classId);
    expect(plan).toEqual([expect.objectContaining({ detail: expect.stringMatching(/COVERING INDEX agent_classes_owner_id \(owner_id=\? AND id=\?\)/) })]);
  });

  it("HB-1832: foreign and missing deletes answer 404 outside the owner's busy class queue", async () => {
    const editing = deferred();
    const release = deferred();
    const register = classRoutes.registerClassRoutes;
    const registration = vi.spyOn(classRoutes, 'registerClassRoutes').mockImplementationOnce((app, ctx) => {
      const classes = ctx.settings.classes;
      const queue = classes.inClassQueue;
      vi.spyOn(classes, 'inClassQueue').mockImplementationOnce((ids, work) => queue(ids, async () => {
        editing.resolve();
        await release.promise;
        return work();
      })).mockImplementation(() => { throw Error('A refused delete joined the queue'); });
      register(app, ctx);
    });
    onTestFinished(() => registration.mockRestore());
    const { store, f } = await world();
    onTestFinished(() => f.close());
    store.upsertAgentClass({ id: 'pantry', ownerId: OWNER, name: 'Pantry' });
    const edit = f.inject({ method: 'PUT', url: '/v1/agent-classes/pantry', headers: H,
      payload: { name: 'Kitchen' } }).then(response => response.statusCode);
    await editing.promise;
    try {
      for (const id of ['pantry', 'absent']) {
        const response = await f.inject({ method: 'DELETE', url: '/v1/agent-classes/' + id, headers: as('user-pond') });
        expect(response.statusCode, response.body).toBe(404);
        expect(response.json()).toEqual({ error: 'Not found' });
      }
      expect(registration.mock.calls[0]![1].settings.classes.inClassQueue).toHaveBeenCalledTimes(1);
    } finally {
      release.resolve();
      expect(await edit).toBe(200);
    }
    expect(store.getAgentClass('pantry')?.name).toBe('Kitchen');
  });

  it('HB-1832: an admitted delete rechecks ownership before revealing a pending detach, as at admission', async () => {
    const caller = 'user-pond';
    const register = classRoutes.registerClassRoutes;
    const registration = vi.spyOn(classRoutes, 'registerClassRoutes').mockImplementationOnce((app, ctx) => {
      const queue = ctx.settings.classes.inClassQueue;
      vi.spyOn(ctx.settings.classes, 'inClassQueue').mockImplementationOnce((ids, work) => queue(ids, async () => {
        // The id now belongs to the member's owner. Its refused detach is still due.
        ctx.store.deleteAgentClass('pantry');
        ctx.store.upsertAgentClass({ id: 'pantry', ownerId: OWNER, name: 'Pantry', model: 'claude-sonnet-5' });
        ctx.store.setAgentClassIf('a1', null, 'pantry');
        return work();
      }));
      register(app, ctx);
    });
    onTestFinished(() => registration.mockRestore());
    const { store, f } = await world(store => {
      store.upsertAgentClass({ id: 'pantry', ownerId: caller, name: 'Pantry', model: 'claude-sonnet-5' });
      store.setAgentClassIf('a1', null, 'pantry');
      store.setAgentHold('a1', 'class-detach', 'pantry');
      vi.spyOn(store, 'setAgentClassIf').mockImplementationOnce(() => { throw Error('fixture disk full'); });
    });
    onTestFinished(() => f.close());
    const remove = (id: string, owner: string) => f.inject({ method: 'DELETE', url: '/v1/agent-classes/' + id, headers: as(owner) });
    const missing = await remove('absent', caller);
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toEqual({ error: 'Not found' });
    const queued = await remove('pantry', caller);
    const foreign = await remove('pantry', caller);
    for (const response of [queued, foreign]) {
      expect([response.statusCode, response.body]).toEqual([missing.statusCode, missing.body]);
    }
    expect(registration.mock.calls[0]![1].settings.classes.inClassQueue).toHaveBeenCalledTimes(1);
    const owner = await remove('pantry', OWNER);
    expect(owner.statusCode, owner.body).toBe(409);
    expect(owner.json().error).toMatch(/busy.*try again/i);
    expect(store.getAgentClass('pantry')?.ownerId).toBe(OWNER);
    expect(store.agentHold('a1', 'class-detach')).toBe('pantry');
  });

  it('a class whose model the target source cannot run leaves the agent UNTOUCHED (no half-switch)', async () => {
    const { store, f } = await world();
    store.insertAIProfile({ id: 'p2', ownerId: OWNER, name: 'Local', vendor: 'local', kind: 'api_key', model: 'gpt-oss', secretRef: 'ai/p2', createdAt: 'now' });
    // Refused when it is saved now (HB-0060); one saved before is still refused when given.
    const create = await f.inject({ method: 'POST', url: '/v1/agent-classes', headers: H, payload: { name: 'Bad', model: 'claude-sonnet-5', aiProfileId: 'p2' } });
    expect(create.statusCode).toBe(400);
    const classId = 'c-bad';
    store.upsertAgentClass({ id: classId, ownerId: OWNER, name: 'Bad', model: 'claude-sonnet-5', aiProfileId: 'p2' });
    const res = await f.inject({ method: 'POST', url: '/v1/agents/a1/class', headers: H, payload: { classId } });
    expect(res.statusCode).toBe(400);
    const a = store.getAgent('a1')!;
    expect(a.aiProfileId).toBe('p1');      // source NOT switched
    expect(a.model).toBeUndefined();       // override NOT written
    expect(a.classId).toBeUndefined();
  });

  it('a class\'s model is checked against its own source when it is saved (HB-0060)', async () => {
    const { store, f } = await world();
    store.insertAIProfile({ id: 'p2', ownerId: OWNER, name: 'Local', vendor: 'local', kind: 'api_key', model: 'gpt-oss', secretRef: 'ai/p2', createdAt: 'now' });
    const offMenu = await f.inject({ method: 'POST', url: '/v1/agent-classes', headers: H, payload: { name: 'Typo', model: 'claude-opus-4.8', aiProfileId: 'p1' } });
    expect(offMenu.statusCode).toBe(400);
    expect(offMenu.json().error).toMatch(/isn’t one of this source’s models/);
    const local = await f.inject({ method: 'POST', url: '/v1/agent-classes', headers: H, payload: { name: 'Local', model: 'gpt-oss', aiProfileId: 'p2' } });
    expect(local.statusCode).toBe(400);
    // No source of its own: each agent's source judges it when the class is given.
    expect((await f.inject({ method: 'POST', url: '/v1/agent-classes', headers: H, payload: { name: 'Any', model: 'claude-opus-4.8' } })).statusCode).toBe(200);
    const ok = await f.inject({ method: 'POST', url: '/v1/agent-classes', headers: H, payload: { name: 'Light', model: 'claude-sonnet-5', aiProfileId: 'p1' } });
    expect(ok.statusCode).toBe(200);
    const id = ok.json().class.id;
    // An edit naming the model, or a source that lacks it, is refused and changes nothing.
    expect((await f.inject({ method: 'PUT', url: `/v1/agent-classes/${id}`, headers: H, payload: { model: 'claude-opus-4.8' } })).statusCode).toBe(400);
    expect((await f.inject({ method: 'PUT', url: `/v1/agent-classes/${id}`, headers: H, payload: { aiProfileId: 'p2' } })).statusCode).toBe(400);
    expect(store.getAgentClass(id)).toMatchObject({ model: 'claude-sonnet-5', aiProfileId: 'p1' });
    // A rename alone is not judged on what was stored before.
    store.upsertAgentClass({ id, ownerId: OWNER, name: 'Light', model: 'claude-retired-1', aiProfileId: 'p1' });
    expect((await f.inject({ method: 'PUT', url: `/v1/agent-classes/${id}`, headers: H, payload: { name: 'Lighter' } })).statusCode).toBe(200);
  });

  it('refuses a class that would put the agent on another account\'s machine-login source', async () => {
    const { store, f } = await world();
    store.insertAIProfile({ id: 'p-ml', ownerId: 'user-other', name: 'Their Max', vendor: 'anthropic', kind: 'subscription', model: 'claude-opus-4-8', shared: true, createdAt: 'now' } as any);
    const classId = (await f.inject({ method: 'POST', url: '/v1/agent-classes', headers: H, payload: { name: 'ML', aiProfileId: 'p-ml' } })).json().class.id;
    const res = await f.inject({ method: 'POST', url: '/v1/agents/a1/class', headers: H, payload: { classId } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/machine-login/i);
    expect(store.getAgent('a1')!.aiProfileId).toBe('p1');
  });

  it('a shared source its owner stops sharing while a join is checked is not written to the agent (HB-0970)', async () => {
    const { store, provider, f } = await world();
    store.insertAIProfile({ id: 'p-theirs', ownerId: 'user-other', name: 'Their plan', vendor: 'anthropic', kind: 'subscription', model: 'claude-opus-5-5', secretRef: 'ai/p-theirs', shared: true, createdAt: 'now' } as any);
    const classId = (await f.inject({ method: 'POST', url: '/v1/agent-classes', headers: H, payload: { name: 'Plan', aiProfileId: 'p-theirs' } })).json().class.id;
    // The join's runtime check reads the image it would be rebuilt on; meanwhile its owner unshares it.
    const real = provider.currentImageInfo.bind(provider);
    provider.currentImageInfo = async (image) => {
      store.setAIProfileShared('p-theirs', false);
      return { ...(await real(image)), openclawVersion: '2026.10.1' };
    };
    const res = await f.inject({ method: 'POST', url: '/v1/agents/a1/class', headers: H, payload: { classId } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('class source unavailable');
    const a = store.getAgent('a1')!;
    expect(a.aiProfileId).toBe('p1');
    expect(a.classId).toBeUndefined();
    // Shared again: the join goes through.
    provider.currentImageInfo = async (image) => ({ ...(await real(image)), openclawVersion: '2026.10.1' });
    store.setAIProfileShared('p-theirs', true);
    expect((await f.inject({ method: 'POST', url: '/v1/agents/a1/class', headers: H, payload: { classId } })).json()).toMatchObject({ classId, rebuild: true });
    expect(store.getAgent('a1')!.aiProfileId).toBe('p-theirs');
  });

  it('editing a class skips ARCHIVED members', async () => {
    const { store, f } = await world();
    const classId = (await f.inject({ method: 'POST', url: '/v1/agent-classes', headers: H, payload: { name: 'T', model: 'claude-sonnet-5' } })).json().class.id;
    await f.inject({ method: 'POST', url: '/v1/agents/a1/class', headers: H, payload: { classId } });
    store.setAgentState('a1', 'STOPPED'); store.setAgentState('a1', 'ARCHIVED');
    const edit = await f.inject({ method: 'PUT', url: `/v1/agent-classes/${classId}`, headers: H, payload: { model: 'claude-fable-5' } });
    expect(edit.json().applied).toBe(0);
    expect(store.getAgent('a1')!.model).toBe('claude-sonnet-5'); // untouched while archived
  });

  it('changing the model by hand detaches a class that pins a different one (no silent yank-back later)', async () => {
    const { store, f } = await world();
    const classId = (await f.inject({ method: 'POST', url: '/v1/agent-classes', headers: H, payload: { name: 'Light', model: 'claude-sonnet-5' } })).json().class.id;
    await f.inject({ method: 'POST', url: '/v1/agents/a1/class', headers: H, payload: { classId } });
    expect(store.getAgent('a1')!.classId).toBe(classId);
    const res = await f.inject({ method: 'POST', url: '/v1/agents/a1/model', headers: H, payload: { model: 'claude-fable-5' } });
    expect(res.json().classDetached).toBe(true);
    expect(store.getAgent('a1')!.classId).toBeUndefined();
    // Setting the SAME model the class pins keeps the tag.
    await f.inject({ method: 'POST', url: '/v1/agents/a1/class', headers: H, payload: { classId } });
    const same = await f.inject({ method: 'POST', url: '/v1/agents/a1/model', headers: H, payload: { model: 'claude-sonnet-5' } });
    expect(same.json().classDetached).toBe(false);
    expect(store.getAgent('a1')!.classId).toBe(classId);
  });

  it('rejects a class model the agent’s source cannot run', async () => {
    const { f } = await world();
    // local source can't take an anthropic model override
    const classId = (await f.inject({ method: 'POST', url: '/v1/agent-classes', headers: H, payload: { name: 'Bad', model: 'not-a-real-model' } })).json().class.id;
    const assign = await f.inject({ method: 'POST', url: '/v1/agents/a1/class', headers: H, payload: { classId } });
    expect(assign.statusCode).toBe(400); // modelOverrideProblem: not on this source's menu
  });
});

describe('a set_class card from the Hatchabot agent (audit #097)', () => {
  const WHO = { ownerId: OWNER, chatId: 123, fromUserId: 456 };
  async function brokerFor(f: Awaited<ReturnType<typeof world>>['f']) {
    const { Broker } = await import('../src/mgmt/broker.js');
    const { HttpApiClient } = await import('../src/mgmt/apiClient.js');
    const { PendingStore } = await import('../src/mgmt/pendingStore.js');
    const broker = new Broker(new HttpApiClient(async (method, path, body) => {
      const res = await f.inject({ method: method as any, url: path, headers: H, payload: body as any });
      if (res.statusCode >= 400) throw new Error(res.json().error ?? String(res.statusCode));
      return res.json();
    }), new PendingStore());
    broker.setMode(true);
    return broker;
  }

  it.each(['source', 'destination', 'current class'] as const)('refuses a busy %s before a compatibility check can span the detach retry (HB-1819)', async busy => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    onTestFinished(() => { vi.useRealTimers(); });
    const { store, provider, f } = await world(store => {
      store.insertAIProfile({ ...store.getAIProfile('p1')!, id: 'p2', name: 'Garden plan', kind: 'subscription', model: 'claude-opus-5-5', models: ['claude-opus-5-5'] });
      store.upsertAgentClass({ id: 'light', ownerId: OWNER, name: 'Light', aiProfileId: 'p2', model: 'claude-opus-5-5' });
      store.upsertAgentClass({ ...store.getAgentClass('light')!, id: 'other', name: 'Other' });
      store.insertAgent({ ...store.getAgent('a1')!, id: 'pond', name: 'Pond', slug: 'pond' });
      store.setAgentModel('a1', 'claude-fable-5');
      const drifting = busy === 'destination' ? 'pond' : 'a1';
      store.setAgentClassIf(drifting, null, 'light');
      store.setAgentHold(drifting, 'class-detach', 'light');
      vi.spyOn(store, 'setAgentClassIf').mockImplementationOnce(() => { throw Error('fixture disk full'); });
    });
    onTestFinished(() => f.close());
    const readImage = provider.currentImageInfo.bind(provider);
    const check = vi.spyOn(provider, 'currentImageInfo').mockImplementation(async image => {
      await vi.advanceTimersByTimeAsync(10_000);
      return { ...(await readImage(image)), openclawVersion: '2026.10.1' };
    });
    const response = await f.inject({ method: 'POST', url: '/v1/agents/a1/class', headers: H, payload: { classId: busy === 'source' ? 'other' : 'light' } });
    expect(response.statusCode, response.body).toBe(409);
    expect(response.json().error).toMatch(/pending detach/i);
    expect(check).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(store.getAgent('a1')?.classId).toBeUndefined();
    expect(store.getAgent('a1')?.model).toBe('claude-fable-5');
  });

  it('checks membership again when a held member returns during the compatibility check (HB-1819)', async () => {
    const { store, provider, f } = await world(store => {
      store.insertAIProfile({ ...store.getAIProfile('p1')!, id: 'p2', kind: 'subscription', model: 'claude-opus-5-5' });
      store.upsertAgentClass({ id: 'light', ownerId: OWNER, name: 'Light', aiProfileId: 'p2' });
      store.insertAgent({ ...store.getAgent('a1')!, id: 'pond', name: 'Pond', slug: 'pond' });
      store.setAgentClassIf('pond', null, 'light');
      store.setAgentHold('pond', 'class-detach', 'light');
      vi.spyOn(store, 'setAgentClassIf').mockImplementationOnce(() => { throw Error('fixture disk full'); });
    });
    onTestFinished(() => f.close());
    store.setAgentClassIf('pond', 'light', null);
    const get = provider.currentImageInfo.bind(provider);
    vi.spyOn(provider, 'currentImageInfo').mockImplementationOnce(async image => {
      expect(store.setAgentClassIf('pond', null, 'light')).toBe(true);
      return { ...(await get(image)), openclawVersion: '2026.10.1' };
    });
    const res = await f.inject({ method: 'POST', url: '/v1/agents/a1/class', headers: H, payload: { classId: 'light' } });
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json().error).toMatch(/pending detach/i);
    expect(store.getAgent('a1')?.classId).toBeUndefined();
  });

  it('refuses queued membership changes from the sheet, bulk Set class and the manager during recovery (HB-1819)', async () => {
    const { store, f } = await world(store => {
      for (const id of ['light', 'other']) store.upsertAgentClass({ id, ownerId: OWNER, name: id, model: 'claude-sonnet-5' });
      store.insertAgent({ ...store.getAgent('a1')!, id: 'garden', name: 'Garden', slug: 'garden' });
      store.setAgentClassIf('a1', null, 'light');
      store.setAgentHold('a1', 'class-detach', 'light');
      vi.spyOn(store, 'setAgentClassIf').mockImplementationOnce(() => { throw Error('fixture disk full'); });
    });
    onTestFinished(() => f.close());
    const before = [store.getAgent('a1'), store.getAgent('garden')];
    // Bulk and the sheet both POST once per selected agent.
    const assign = (id: string, classId: string | null) => f.inject({ method: 'POST', url: '/v1/agents/' + id + '/class', headers: H, payload: { classId } });
    for (const [id, to] of [['a1', 'light'], ['garden', 'light'], ['a1', 'other'], ['a1', null]] as const) {
      const reply = await assign(id, to);
      expect(reply.statusCode, reply.body).toBe(409);
      expect(reply.json().error).toMatch(/busy.*pending detach.*try again/i);
    }
    const broker = await brokerFor(f);
    const card = await broker.handleTool('set_class', { agent: 'a1', class: 'light' }, WHO) as any;
    const receipt = await broker.confirm(card.pending.confirmId, 'confirm', WHO);
    expect(receipt.ok && receipt.text).toMatch(/busy.*pending detach.*try again/i);
    const deleted = await f.inject({ method: 'DELETE', url: '/v1/agent-classes/light', headers: H });
    expect(deleted.statusCode, deleted.body).toBe(409);
    expect(store.getAgentClass('light')).toBeDefined();
    expect([store.getAgent('a1'), store.getAgent('garden')]).toEqual(before);
    expect(store.agentHold('a1', 'class-detach')).toBe('light');
  });

  it('confirmed after the class changed, it applies nothing and says what changed; a fresh card applies the class as it is', async () => {
    const { store, f } = await world();
    const classId = (await f.inject({ method: 'POST', url: '/v1/agent-classes', headers: H, payload: { name: 'Light', model: 'claude-sonnet-5' } })).json().class.id;
    const broker = await brokerFor(f);
    const card = await broker.handleTool('set_class', { agent: 'a1', class: 'Light' }, WHO) as any;
    expect(card.pending.summary).toContain('model claude-sonnet-5');
    // Edited from another tab before Confirm.
    expect((await f.inject({ method: 'PUT', url: `/v1/agent-classes/${classId}`, headers: H, payload: { model: 'claude-fable-5' } })).statusCode).toBe(200);
    const stale = await broker.confirm(card.pending.confirmId, 'confirm', WHO);
    expect(stale.ok && stale.text).toMatch(/^⚠ Failed/);
    expect(stale.ok && stale.text).toMatch(/changed after this was shown: it now has model claude-fable-5\. Nothing was changed/);
    expect(store.getAgent('a1')!.classId).toBeFalsy();
    expect(store.getAgent('a1')!.model).toBeUndefined();
    // Asked again, the card shows the class as it is, and that is what is applied.
    const fresh = await broker.handleTool('set_class', { agent: 'a1', class: 'Light' }, WHO) as any;
    expect(fresh.pending.summary).toContain('model claude-fable-5');
    const done = await broker.confirm(fresh.pending.confirmId, 'confirm', WHO);
    expect(done.ok && done.text).toMatch(/^✅/);
    expect(store.getAgent('a1')).toMatchObject({ classId, model: 'claude-fable-5' });
  });
});

describe('a class edit tried again asks only the machines of members changed since (HB-0642)', () => {
  const NEWER = 'hatchabot-runtime:newer-trial', OLDER = 'hatchabot-runtime:older-trial', MID = 'hatchabot-runtime:mid-trial';
  const closers: Array<() => Promise<unknown>> = [];
  afterEach(async () => { for (const c of closers.splice(0)) await c(); });
  const send = (w: World, method: 'POST' | 'PUT', url: string, payload: object) => w.f.inject({ method, url, headers: as(), payload });
  /**
   * Three running agents, the first two in a class with no image. Each read
   * of a container is counted (an image pin's check reads the agent's
   * container and the image), on this machine and on a runner (`h2`).
   * `meanwhile`: run once, while the edit's first check of the first member
   * waits for its container, which answers as it was when asked.
   */
  async function classOfTwo() {
    const w = await makeWorld();
    closers.push(() => w.f.close());
    const agents: Array<[string, string, string]> = [['a1', 'Meal Planner', 'meal-planner'], ['a2', 'Garden Notes', 'garden-notes'], ['a3', 'Homework Helper', 'homework-helper']];
    for (const [id, name, slug] of agents) {
      await seedRunningAgent(w, { id, name, slug, accountId: `${slug.replace('-', '')}bot` });
    }
    w.store.upsertAgentClass({ id: 'c1', ownerId: w.owner, name: 'Tier' });
    for (const id of ['a1', 'a2']) w.store.setAgentClassIf(id, null, 'c1');
    w.provider.tags.push({ tag: NEWER, imageId: 'newer-image', openclawVersion: '2026.9.8' }, { tag: OLDER, imageId: 'older-image', openclawVersion: '2026.7.1' });
    const runner = new MockProvider();
    w.providers.set('mock2', runner);
    w.store.insertHost({ id: 'h2', ownerId: w.owner, kind: 'cloud', provider: 'mock2', name: 'Runner', settings: {}, createdAt: 'now' } as never);
    const ref = (id: string) => w.store.getAgent(id)!.runtimeRef!;
    const reads = { h1: new Map<string, number>(), h2: new Map<string, number>() };
    let during: (() => Promise<unknown>) | undefined;
    for (const [host, p] of [['h1', w.provider], ['h2', runner]] as const) {
      const info = p.info.bind(p);
      p.info = async (r) => {
        reads[host].set(r ?? '', (reads[host].get(r ?? '') ?? 0) + 1);
        const answer = info(r);
        // Its rejection, if it has one, is its caller's: not left unhandled while the hold runs.
        answer.catch(() => undefined);
        if (r === ref('a1') && during) { const d = during; during = undefined; await d(); }
        return answer;
      };
    }
    const readsOf = (id: string, host: 'h1' | 'h2' = 'h1') => reads[host].get(ref(id)) ?? 0;
    return { w, readsOf, meanwhile: (fn: () => Promise<unknown>) => { during = fn; } };
  }
  const join = async (w: World, id: string) => {
    const r = await send(w, 'POST', `/v1/agents/${id}/class`, { classId: 'c1' });
    expect(r.statusCode, r.body).toBe(200);
  };

  it('one joining while the edit checks: the members checked already are not asked again', async () => {
    const { w, readsOf, meanwhile } = await classOfTwo();
    meanwhile(() => join(w, 'a3'));
    const edit = await send(w, 'PUT', '/v1/agent-classes/c1', { image: NEWER });
    expect(edit.statusCode, edit.body).toBe(200);
    expect(edit.json()).toMatchObject({ applied: 3, needRebuild: 3, skipped: [], modelPending: [] });
    for (const id of ['a1', 'a2', 'a3']) expect(w.store.getAgent(id)).toMatchObject({ classId: 'c1', image: NEWER });
    // Each container read once: the first try's checks of the first two
    // stand for the second, which checks only the one that joined.
    expect(['a1', 'a2', 'a3'].map((id) => readsOf(id))).toEqual([1, 1, 1]);
  });

  it('the class renamed while the edit checks: its next try finds the checks still fit, and asks no machine again', async () => {
    const { w, readsOf, meanwhile } = await classOfTwo();
    meanwhile(async () => { w.store.upsertAgentClass({ ...w.store.getAgentClass('c1')!, name: 'Tier two' }); });
    const edit = await send(w, 'PUT', '/v1/agent-classes/c1', { image: NEWER });
    expect(edit.statusCode, edit.body).toBe(200);
    expect(edit.json()).toMatchObject({ class: { name: 'Tier two', image: NEWER }, applied: 2, skipped: [] });
    expect(['a1', 'a2'].map((id) => readsOf(id))).toEqual([1, 1]);
  });

  it('a member moved to another machine, or rebuilt, since the try before is checked again, and its new answer counts', async () => {
    const { w, readsOf, meanwhile } = await classOfTwo();
    meanwhile(async () => {
      await join(w, 'a3');
      // The first is moved to the runner; the second is rebuilt onto
      // OpenClaw 2026.9.8, whose data the class's older image cannot read.
      w.store.setAgentHost('a1', 'h2');
      await new Promise((r) => setTimeout(r, 5)); // its record written at a later time than it was read
      w.provider.infoOverride.set(w.store.getAgent('a2')!.runtimeRef!, { openclawVersion: '2026.9.8' });
      w.store.setAgentState('a2', 'REBUILDING');
      w.store.setAgentState('a2', 'RUNNING');
    });
    const edit = await send(w, 'PUT', '/v1/agent-classes/c1', { image: OLDER });
    expect(edit.statusCode, edit.body).toBe(200);
    expect(edit.json()).toMatchObject({ applied: 2, needRebuild: 2, modelPending: [] });
    expect(edit.json().skipped).toEqual([`Garden Notes: This agent's data was migrated for OpenClaw 2026.9.8; ${OLDER} runs 2026.7.1, which cannot read it. To go back, restore the copy downloaded before the move.`]);
    expect(w.store.getAgent('a1')).toMatchObject({ hostId: 'h2', image: OLDER });
    expect(w.store.getAgent('a2')!.image).toBeUndefined();
    expect(w.store.getAgent('a3')!.image).toBe(OLDER);
    // The first asked on each machine it was on, the second once before and once after its rebuild.
    expect([readsOf('a1'), readsOf('a1', 'h2'), readsOf('a2'), readsOf('a3')]).toEqual([1, 1, 2, 1]);
  });

  it('a container that gave no answer on the first try is asked again on the next, and its answer counts', async () => {
    const { w, readsOf, meanwhile } = await classOfTwo();
    // Its runner gives no OpenClaw version on the first try (asleep, timed
    // out), and answers on the next: 2026.9.8, whose data the class's older image cannot read.
    const ref = w.store.getAgent('a1')!.runtimeRef!;
    w.provider.infoOverride.set(ref, { openclawVersion: undefined });
    meanwhile(async () => { await join(w, 'a3'); w.provider.infoOverride.set(ref, { openclawVersion: '2026.9.8' }); });
    const edit = await send(w, 'PUT', '/v1/agent-classes/c1', { image: OLDER });
    expect(edit.statusCode, edit.body).toBe(200);
    expect(edit.json()).toMatchObject({ applied: 2, needRebuild: 2, modelPending: [] });
    expect(edit.json().skipped).toEqual([`Meal Planner: This agent's data was migrated for OpenClaw 2026.9.8; ${OLDER} runs 2026.7.1, which cannot read it. To go back, restore the copy downloaded before the move.`]);
    expect(w.store.getAgent('a1')!.image).toBeUndefined();
    expect(['a2', 'a3'].map((id) => w.store.getAgent(id)!.image)).toEqual([OLDER, OLDER]);
    expect(['a1', 'a2', 'a3'].map((id) => readsOf(id))).toEqual([2, 1, 1]);
  });

  it("the source a class moves its members to given a new default between tries: each is checked again against it", async () => {
    const { w, readsOf, meanwhile } = await classOfTwo();
    // A subscription source whose default runs on OpenClaw 2026.9.6, the
    // image the edit pins, until it becomes claude-opus-5-5, which needs 2026.9.7.
    w.store.insertAIProfile({ id: 'plan', ownerId: w.owner, name: 'Plan', vendor: 'anthropic', kind: 'subscription', model: 'claude-sonnet-5', models: ['claude-opus-5-5'], secretRef: 'ai/plan', createdAt: 'now' });
    w.provider.tags.push({ tag: MID, imageId: 'mid-image', openclawVersion: '2026.9.6' });
    meanwhile(async () => { await join(w, 'a3'); w.store.setAIProfileModel('plan', 'claude-opus-5-5'); });
    const edit = await send(w, 'PUT', '/v1/agent-classes/c1', { aiProfileId: 'plan', image: MID });
    expect(edit.statusCode, edit.body).toBe(200);
    expect(edit.json()).toMatchObject({ applied: 0, needRebuild: 0 });
    expect(edit.json().skipped).toEqual(['Meal Planner', 'Garden Notes', 'Homework Helper'].map((name) => `${name}: claude-opus-5-5 needs OpenClaw 2026.9.7 or newer on a Claude subscription, and this agent runs 2026.9.6: Anthropic would refuse every message ("request format rejected, HTTP 400"). Try a newer runtime image on this agent (Settings → Advanced → Runtime images), or use an API-key source.`));
    for (const id of ['a1', 'a2', 'a3']) expect(w.store.getAgent(id)).toMatchObject({ aiProfileId: 'p1' });
    for (const id of ['a1', 'a2', 'a3']) expect(w.store.getAgent(id)!.image).toBeUndefined();
    expect(['a1', 'a2', 'a3'].map((id) => readsOf(id))).toEqual([2, 2, 1]);
  });

  it("the class's own settings changed between tries: its members are checked again for them, and the edit goes ahead", async () => {
    const { w, readsOf, meanwhile } = await classOfTwo();
    // The class given a source (the one its members are on) while the edit, which names only its image, checks.
    meanwhile(async () => { w.store.upsertAgentClass({ ...w.store.getAgentClass('c1')!, aiProfileId: 'p1' }); });
    const edit = await send(w, 'PUT', '/v1/agent-classes/c1', { image: NEWER });
    expect(edit.statusCode, edit.body).toBe(200);
    expect(edit.json()).toMatchObject({ class: { aiProfileId: 'p1', image: NEWER }, applied: 2, skipped: [] });
    expect(['a1', 'a2'].map((id) => readsOf(id))).toEqual([2, 2]);
  });

  /** The refusal of a class image an agent's data, migrated for 2026.9.8, cannot go back to. */
  const cannotRead = (name: string) => `${name}: This agent's data was migrated for OpenClaw 2026.9.8; ${OLDER} runs 2026.7.1, which cannot read it. To go back, restore the copy downloaded before the move.`;
  /** The refusal of claude-opus-5-5 on a subscription, on OpenClaw 2026.9.6. */
  const tooOld = (name: string) => `${name}: claude-opus-5-5 needs OpenClaw 2026.9.7 or newer on a Claude subscription, and this agent runs 2026.9.6: Anthropic would refuse every message ("request format rejected, HTTP 400"). Try a newer runtime image on this agent (Settings → Advanced → Runtime images), or use an API-key source.`;
  /** A subscription source that offers claude-opus-5-5, with `model` its default. */
  const plan = (w: World, model: string) => w.store.insertAIProfile({ id: 'plan', ownerId: w.owner, name: 'Plan', vendor: 'anthropic', kind: 'subscription', model, models: ['claude-opus-5-5', 'claude-sonnet-5'], secretRef: 'ai/plan', createdAt: 'now' });

  it("a container whose read failed on the first try is asked again, and its answer counts", async () => {
    const { w, meanwhile } = await classOfTwo();
    const ref = w.store.getAgent('a1')!.runtimeRef!;
    // Its first read fails (its runner timed out); the next answers 2026.9.8.
    meanwhile(async () => { await join(w, 'a3'); w.provider.infoOverride.set(ref, { openclawVersion: '2026.9.8' }); });
    const counted = w.provider.info.bind(w.provider);
    let failed = false;
    w.provider.info = async (r) => {
      const answer = await counted(r);
      if (r === ref && !failed) { failed = true; throw new Error('the runner did not answer'); }
      return answer;
    };
    const edit = await send(w, 'PUT', '/v1/agent-classes/c1', { image: OLDER });
    expect(edit.statusCode, edit.body).toBe(200);
    expect(edit.json()).toMatchObject({ applied: 2, skipped: [cannotRead('Meal Planner')] });
    expect(w.store.getAgent('a1')!.image).toBeUndefined();
  });

  it("a class image not on the machine yet on the first try is asked about again, and its answer counts", async () => {
    const { w, meanwhile } = await classOfTwo();
    w.provider.infoOverride.set(w.store.getAgent('a1')!.runtimeRef!, { openclawVersion: '2026.9.8' });
    // The image gives no version until it is there, on OpenClaw 2026.7.1.
    let there = false;
    const image = w.provider.currentImageInfo.bind(w.provider);
    w.provider.currentImageInfo = async (tag) => (tag === OLDER && !there ? {} : image(tag));
    meanwhile(async () => { await join(w, 'a3'); there = true; });
    const edit = await send(w, 'PUT', '/v1/agent-classes/c1', { image: OLDER });
    expect(edit.statusCode, edit.body).toBe(200);
    expect(edit.json()).toMatchObject({ applied: 2, skipped: [cannotRead('Meal Planner')] });
    expect(w.store.getAgent('a1')!.image).toBeUndefined();
  });

  it("a subscription member's container that gave no version on the first try is asked again for the class's model", async () => {
    const { w, meanwhile } = await classOfTwo();
    plan(w, 'claude-sonnet-5');
    for (const id of ['a1', 'a2', 'a3']) w.store.setAgentAIProfile(id, 'plan');
    const ref = (id: string) => w.store.getAgent(id)!.runtimeRef!;
    for (const id of ['a2', 'a3']) w.provider.infoOverride.set(ref(id), { openclawVersion: '2026.9.8' });
    // The first gives no version, then answers 2026.9.6, too old for the class's new model.
    w.provider.infoOverride.set(ref('a1'), { openclawVersion: undefined });
    meanwhile(async () => { await join(w, 'a3'); w.provider.infoOverride.set(ref('a1'), { openclawVersion: '2026.9.6' }); });
    const edit = await send(w, 'PUT', '/v1/agent-classes/c1', { model: 'claude-opus-5-5' });
    expect(edit.statusCode, edit.body).toBe(200);
    expect(edit.json()).toMatchObject({ applied: 2, skipped: [tooOld('Meal Planner')] });
    expect(w.store.getAgent('a1')!.model).toBeUndefined();
    expect(['a2', 'a3'].map((id) => w.store.getAgent(id)!.model)).toEqual(['claude-opus-5-5', 'claude-opus-5-5']);
  });

  it("a switch to a subscription whose rebuild image gave no version on the first try is asked again, and its answer counts", async () => {
    const { w } = await classOfTwo();
    plan(w, 'claude-opus-5-5');
    // The image they would be rebuilt on (the default) gives no version on
    // the first try, its first read held while one joins; then it answers 2026.9.6.
    let answers = false, joining: Promise<void> | undefined;
    const image = w.provider.currentImageInfo.bind(w.provider);
    w.provider.currentImageInfo = async (tag) => {
      if (tag || answers) return image(tag);
      if (!joining) {
        joining = join(w, 'a3').then(() => { w.provider.imageOpenclawVersion = '2026.9.6'; answers = true; });
        await joining;
      }
      return {};
    };
    const edit = await send(w, 'PUT', '/v1/agent-classes/c1', { aiProfileId: 'plan' });
    expect(edit.statusCode, edit.body).toBe(200);
    expect(edit.json()).toMatchObject({ applied: 0, skipped: ['Meal Planner', 'Garden Notes', 'Homework Helper'].map(tooOld) });
    for (const id of ['a1', 'a2', 'a3']) expect(w.store.getAgent(id)!.aiProfileId).toBe('p1');
  });
});

describe('peer / class store helpers', () => {
  it('agentsWithPeersPending matches the per-agent computation', () => {
    const store = fresh();
    store.insertAgent({ id: 'a2', ownerId: LOCAL_OWNER, name: 'B', slug: 'b', state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1', runtimeRef: 'docker://y', persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now' } as any);
    expect([...store.agentsWithPeersPending(LOCAL_OWNER)]).toEqual([]);
    store.setAgentPeers('a1', ['a2']);
    expect([...store.agentsWithPeersPending(LOCAL_OWNER)]).toEqual(['a1']);
    store.recordAppliedPeers('a1');
    expect([...store.agentsWithPeersPending(LOCAL_OWNER)]).toEqual([]);
    store.setAgentPeers('a1', []); // revoke-to-zero is a change too
    expect([...store.agentsWithPeersPending(LOCAL_OWNER)]).toEqual(['a1']);
  });
  it('agentClassByName is case-insensitive and scrubAgentResidue drops the class tag', () => {
    const store = fresh();
    store.upsertAgentClass({ id: 'c1', ownerId: LOCAL_OWNER, name: 'Heavy' });
    expect(store.agentClassByName(LOCAL_OWNER, 'heavy')?.id).toBe('c1');
    expect(store.agentClassByName('someone-else', 'Heavy')).toBeUndefined();
    store.setAgentClassIf('a1', store.getAgent('a1')?.classId ?? null, 'c1');
    store.scrubAgentResidue('a1');
    expect(store.getAgent('a1')!.classId).toBeUndefined();
  });
});

describe('night review: route refusals', () => {
  it('a class whose source was deleted can still be renamed, and forgets that source', async () => {
    const { store, f, as } = await routeWorld();
    store.insertAIProfile({ id: 'p1', ownerId: 'o', name: 'AI', vendor: 'anthropic', kind: 'api_key', model: 'm', secretRef: 'ai/p1', createdAt: 'now' } as never);
    const c = await f.inject({ method: 'POST', url: '/v1/agent-classes', headers: as(), payload: { name: 'Helpers', aiProfileId: 'p1' } });
    expect(c.statusCode).toBeLessThan(300);
    const id = c.json().class.id;
    store.deleteAIProfile('p1');
    const put = await f.inject({ method: 'PUT', url: `/v1/agent-classes/${id}`, headers: as(), payload: { name: 'Helpers 2' } });
    expect(put.statusCode, put.body).toBe(200);
    expect(store.getAgentClass(id)!.aiProfileId ?? null).toBeNull();
  });
});

/** The seeded agent on a source that offers two models, so a class can move it. */
async function classWorld(kind: 'api_key' | 'subscription' = 'api_key'): Promise<World & { id: string }> {
  const w = await makeWorld();
  w.store.insertAIProfile({ id: 'p2', ownerId: w.owner, name: 'Family plan', vendor: 'anthropic', kind, model: 'claude-sonnet-5', models: ['claude-haiku-4-5', 'claude-opus-5-5'], secretRef: 'ai/p2', createdAt: 'now' });
  await w.secrets.put('ai/p2', 'made-up-key');
  const id = await seedRunningAgent(w, { name: 'Homework Helper', slug: 'homework' });
  w.store.setAgentAIProfile(id, 'p2');
  w.store.setAgentApplied(id, 'p2', 'claude-sonnet-5');
  return { ...w, id };
}

describe('classes: what the runtime did with the model (audit #068)', () => {
  it('a class edit the runtime refused is reported per agent, not counted as applied', async () => {
    const w = await classWorld();
    w.store.upsertAgentClass({ id: 'k1', ownerId: w.owner, name: 'Light', model: 'claude-sonnet-5' });
    w.store.setAgentClassIf(w.id, w.store.getAgent(w.id)?.classId ?? null, 'k1');
    w.provider.execResponses.set('models set', { code: 1, stdout: '', stderr: 'gateway not answering' });
    const res = await w.f.inject({ method: 'PUT', url: '/v1/agent-classes/k1', headers: as(), payload: { model: 'claude-haiku-4-5' } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ applied: 0, needRebuild: 0, skipped: [] });
    expect(res.json().modelPending).toEqual([expect.stringContaining('Homework Helper: its runtime did not take claude-haiku-4-5')]);
    // The record has the class's model; the runtime is still on the old one.
    expect(w.store.getAgent(w.id)).toMatchObject({ model: 'claude-haiku-4-5', appliedModel: 'claude-sonnet-5' });
  });

  it('joining a class whose model the runtime refused says so', async () => {
    const w = await classWorld();
    w.store.upsertAgentClass({ id: 'k1', ownerId: w.owner, name: 'Light', model: 'claude-haiku-4-5' });
    w.provider.execResponses.set('models set', { code: 1, stdout: '', stderr: 'gateway not answering' });
    const res = await w.f.inject({ method: 'POST', url: `/v1/agents/${w.id}/class`, headers: as(), payload: { classId: 'k1' } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ classId: 'k1', rebuild: false });
    expect(res.json().modelPending).toMatch(/did not take claude-haiku-4-5/);
  });

  it('a model the runtime took is applied, with nothing pending', async () => {
    const w = await classWorld();
    w.store.upsertAgentClass({ id: 'k1', ownerId: w.owner, name: 'Light', model: 'claude-sonnet-5' });
    w.store.setAgentClassIf(w.id, w.store.getAgent(w.id)?.classId ?? null, 'k1');
    const res = await w.f.inject({ method: 'PUT', url: '/v1/agent-classes/k1', headers: as(), payload: { model: 'claude-haiku-4-5' } });
    expect(res.json()).toMatchObject({ applied: 1, needRebuild: 0, skipped: [], modelPending: [] });
    expect(w.store.getAgent(w.id)!.appliedModel).toBe('claude-haiku-4-5');
  });
});

describe('classes: the subscription runtime guard (audit #069)', () => {
  const tooOld = (w: World & { id: string }) => {
    w.provider.infoOverride.set(w.store.getAgent(w.id)!.runtimeRef!, { openclawVersion: '2026.9.6' });
  };

  it('a class cannot give a subscription agent a model its OpenClaw is too old for', async () => {
    const w = await classWorld('subscription');
    tooOld(w);
    const direct = await w.f.inject({ method: 'POST', url: `/v1/agents/${w.id}/model`, headers: as(), payload: { model: 'claude-opus-5-5' } });
    expect(direct.statusCode).toBe(409);
    w.store.upsertAgentClass({ id: 'k1', ownerId: w.owner, name: 'Deep', model: 'claude-opus-5-5' });
    const assigned = await w.f.inject({ method: 'POST', url: `/v1/agents/${w.id}/class`, headers: as(), payload: { classId: 'k1' } });
    expect(assigned.statusCode).toBe(400);
    expect(assigned.json().error).toMatch(/needs OpenClaw 2026\.9\.7/);
    expect(w.provider.execLog).not.toContainEqual(['models', 'set', 'anthropic/claude-opus-5-5']);
    expect(w.store.getAgent(w.id)).toMatchObject({ model: undefined, appliedModel: 'claude-sonnet-5' });
  });

  it('a class edit skips the member it would break, naming why', async () => {
    const w = await classWorld('subscription');
    tooOld(w);
    w.store.upsertAgentClass({ id: 'k1', ownerId: w.owner, name: 'Deep', model: 'claude-sonnet-5' });
    w.store.setAgentClassIf(w.id, w.store.getAgent(w.id)?.classId ?? null, 'k1');
    const res = await w.f.inject({ method: 'PUT', url: '/v1/agent-classes/k1', headers: as(), payload: { model: 'claude-opus-5-5' } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ applied: 0 });
    expect(res.json().skipped).toEqual([expect.stringMatching(/^Homework Helper: claude-opus-5-5 needs OpenClaw 2026\.9\.7/)]);
    expect(w.provider.execLog).not.toContainEqual(['models', 'set', 'anthropic/claude-opus-5-5']);
  });

  it('a new enough runtime takes it from a class as from the model menu', async () => {
    const w = await classWorld('subscription');
    w.provider.infoOverride.set(w.store.getAgent(w.id)!.runtimeRef!, { openclawVersion: '2026.9.8' });
    w.store.upsertAgentClass({ id: 'k1', ownerId: w.owner, name: 'Deep', model: 'claude-opus-5-5' });
    const assigned = await w.f.inject({ method: 'POST', url: `/v1/agents/${w.id}/class`, headers: as(), payload: { classId: 'k1' } });
    expect(assigned.statusCode).toBe(200);
    expect(w.store.getAgent(w.id)!.appliedModel).toBe('claude-opus-5-5');
  });

  it('a class that also changes the image is checked against that image', async () => {
    const w = await classWorld('subscription');
    w.provider.tags.push({ tag: 'hatchabot-runtime:2026.9.6', imageId: 'old-image', openclawVersion: '2026.9.6' });
    w.store.upsertAgentClass({ id: 'k1', ownerId: w.owner, name: 'Deep', model: 'claude-opus-5-5', image: 'hatchabot-runtime:2026.9.6' });
    const assigned = await w.f.inject({ method: 'POST', url: `/v1/agents/${w.id}/class`, headers: as(), payload: { classId: 'k1' } });
    expect(assigned.statusCode).toBe(400);
    expect(assigned.json().error).toMatch(/runs 2026\.9\.6/);
  });

  it('a class that moves a too-old agent to a new enough image gives it the model with that rebuild, not now', async () => {
    const w = await classWorld('subscription');
    tooOld(w);
    w.provider.tags.push({ tag: 'hatchabot-runtime:2026.9.8', imageId: 'new-image', openclawVersion: '2026.9.8' });
    w.store.upsertAgentClass({ id: 'k1', ownerId: w.owner, name: 'Deep', model: 'claude-opus-5-5', image: 'hatchabot-runtime:2026.9.8' });
    const assigned = await w.f.inject({ method: 'POST', url: `/v1/agents/${w.id}/class`, headers: as(), payload: { classId: 'k1' } });
    expect(assigned.statusCode).toBe(200);
    expect(assigned.json()).toMatchObject({ classId: 'k1', rebuild: true });
    expect(w.provider.execLog).not.toContainEqual(['models', 'set', 'anthropic/claude-opus-5-5']);
    expect(w.store.getAgent(w.id)).toMatchObject({ model: 'claude-opus-5-5', appliedModel: 'claude-sonnet-5', image: 'hatchabot-runtime:2026.9.8' });
  });
});

import { onCommand } from './helpers/modelCommands.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { quietOperations } from './helpers/quietOperations.js';
import { fixtureOpsDoor } from './helpers/opsDoors.js';
import { until } from './helpers/until.js';
import { rebuildAgent } from '../src/orchestrator/provisioning/rebuild.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { as, crashWorld, makeWorld, seedRunningAgent, type World } from './support/world.js';
import { SWITCH_IMAGE_MOVED, SWITCH_RUNTIME_MOVED } from '../src/orchestrator/lifecycle/agentEdits.js';
import { IMAGE_MOVED_DURING_CHECK, imageMovedOn } from '../src/orchestrator/coordination/judgedImage.js';
import { SUBSCRIPTION_MIN_OPENCLAW } from '../src/openclaw/modelCompatibility.js';

/**
 * HB-1772: every source switch, not only the AI sources one (HB-1763), reads
 * the image its model check read again just before the switch is written,
 * and keeps it on the agent for the rebuild that follows, however that comes
 * (the page's Rebuild after PATCH, the Rebuild a class asks for, the start
 * that owes it, after a restart). The fleet default image moved between the
 * check and the write: refused, nothing written. Moved after the write: the
 * rebuild judges the image it would land on again, and refuses one that
 * cannot run the agent's model, the agent kept as it was.
 *
 * Claude Opus 5.5 on a Claude plan needs OpenClaw 2026.9.7 (modelOptions.ts
 * SUBSCRIPTION_MIN_OPENCLAW). The data is made up.
 */
const OPUS55 = 'claude-opus-5-5';
const DEFAULT = 'claude-opus-4-8';
const JUDGED = { imageId: 'image-judged', openclawVersion: '2026.9.8' };

const closers: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const c of closers.splice(0).reverse()) await c();
});

const send = (w: World, method: 'GET' | 'POST' | 'PUT' | 'PATCH', url: string, payload?: unknown) =>
  w.f.inject({ method, url, headers: as(), ...(payload !== undefined ? { payload: payload as object } : {}) });

/** A world with a Claude plan source on Opus 5.5 (p2) and a running agent of its own id on an API key (p1). */
async function planWorld(id: string): Promise<{ w: World; id: string; ref: string }> {
  const w = await makeWorld();
  closers.push(() => w.f.close());
  w.store.insertAIProfile({ id: 'p2', ownerId: w.owner, name: 'Plan', vendor: 'anthropic', kind: 'subscription', model: OPUS55, secretRef: 'ai/p2', createdAt: 'now' });
  await w.secrets.put('ai/p2', 'made-up-setup-token');
  w.provider.tags = [{ tag: w.provider.image, ...JUDGED }];
  // Its own id: a refusal at render is kept in this process by agent id (renderRefusals.ts).
  await seedRunningAgent(w, { id, name: 'Pantry', slug: id, accountId: `${id}bot` });
  w.store.setAgentApplied(id, 'p1', DEFAULT); // what its container was made with
  // Telegram as a rebuild asks it: nothing reaches the real one.
  vi.stubGlobal('fetch', async (url: string | URL | Request) => {
    const u = String(url instanceof Request ? url.url : url);
    if (URL.canParse(u) && new URL(u).hostname === 'api.telegram.org') return new Response(JSON.stringify({ ok: true, result: { id: 1, is_bot: true, first_name: 'Pantry', username: `${id}bot` } }), { status: 200 });
    throw new Error(`no network in tests: ${u}`);
  });
  closers.push(async () => { vi.unstubAllGlobals(); });
  return { w, id, ref: w.store.getAgent(id)!.runtimeRef! };
}

/** The fleet default tag now names another image: one that can run Opus 5.5 on a plan, or one that cannot. */
const moveImage = (w: World, to: 'can' | 'cannot') => {
  w.provider.tags = [{ tag: w.provider.image, imageId: 'image-moved', openclawVersion: to === 'can' ? '2026.9.9' : '2026.9.6' }];
};

/** The fleet default moves once the check has read it, before anything after the check reads it again. */
const moveAfterTheCheck = (w: World) => {
  const info = w.provider.currentImageInfo.bind(w.provider);
  let reads = 0;
  w.provider.currentImageInfo = async (image?: string) => {
    const r = await info(image);
    if (++reads === 1) moveImage(w, 'cannot');
    return r;
  };
};

const kept = (w: World, id: string) => w.store.agentHold(id, 'judged-image');

/** The rebuild after a switch, refused at render on the moved image: nothing made, the agent as it was. */
async function expectRefusedOnTheMovedImage(w: World, id: string, ref: string, state: 'RUNNING' | 'STOPPED', provisions: { mock: { calls: unknown[] } }) {
  await w.routes!.services.lifecycle.queue.inFlight(id);
  expect(provisions.mock.calls).toHaveLength(0);
  expect(w.store.getAgent(id)).toMatchObject({ state, runtimeRef: ref, aiProfileId: 'p2', appliedProfileId: 'p1' });
  const op = w.store.listOperations([id]).find((o) => o.kind === 'rebuild');
  expect(op).toMatchObject({ status: 'failed', outcome: expect.stringMatching(/changed after its source switch was checked: claude-opus-5-5 needs OpenClaw 2026\.9\.7 or newer/) });
  expect(op?.outcome).toMatch(state === 'RUNNING' ? /It keeps running as it was/ : /It stays stopped as it was/);
  expect(w.store.listEvents([id], 50).find((e) => e.event === 'rebuild.failed')?.detail).toMatchObject({ imageMoved: true, keptAs: state });
  // Kept: the next rebuild judges again.
  expect(kept(w, id)).toBe(JSON.stringify({ image: null, imageId: 'image-judged' }));
}

describe('a source switch keeps the image its check judged for its rebuild (HB-1772)', () => {
  it('PATCH: a switch whose image moved between its check and its write is refused, nothing written', async () => {
    const { w, id } = await planWorld('patch-moved');
    moveAfterTheCheck(w);
    const res = await send(w, 'PATCH', `/v1/agents/${id}`, { aiProfileId: 'p2' });
    // Was: 200, the switch written on a verdict about an image its rebuild would not land on.
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe(SWITCH_IMAGE_MOVED);
    expect(w.store.getAgent(id)).toMatchObject({ aiProfileId: 'p1' });
    expect(kept(w, id)).toBeUndefined();
  });

  it('PATCH: a switch whose agent was pinned to another image during its check is refused, nothing written', async () => {
    const { w, id } = await planWorld('patch-pinned');
    const info = w.provider.currentImageInfo.bind(w.provider);
    let reads = 0;
    // Another window pins it while this switch's check reads the fleet default.
    w.provider.currentImageInfo = async (image?: string) => {
      const r = await info(image);
      if (++reads === 1) w.store.setAgentImage(id, 'hatchabot-runtime:trial');
      return r;
    };
    const res = await send(w, 'PATCH', `/v1/agents/${id}`, { aiProfileId: 'p2' });
    // Was: 200, switched with the fleet default's verdict kept for a rebuild onto the pin.
    expect(res.statusCode).toBe(409);
    // Its own words: the image the check read did not move; the agent did (review 1).
    expect(res.json().error).toBe(SWITCH_RUNTIME_MOVED);
    expect(w.store.getAgent(id)).toMatchObject({ aiProfileId: 'p1', image: 'hatchabot-runtime:trial' });
    expect(kept(w, id)).toBeUndefined();
  });

  it('PATCH: a switch whose agent moved to a machine with another image during its check says it moved, nothing written', async () => {
    const { w, id } = await planWorld('patch-hopped');
    // A second machine whose default tag names another image id.
    const other = new MockProvider();
    other.tags = [{ tag: other.image, imageId: 'image-elsewhere', openclawVersion: '2026.9.9' }];
    w.store.insertHost({ id: 'h2', ownerId: w.owner, kind: 'cloud', provider: 'mock2', name: 'Test Runner', settings: {}, createdAt: 'now' });
    w.providers.set('mock2', other);
    const info = w.provider.currentImageInfo.bind(w.provider);
    let reads = 0;
    w.provider.currentImageInfo = async (image?: string) => {
      const r = await info(image);
      if (++reads === 1) w.store.setAgentHost(id, 'h2');
      return r;
    };
    const res = await send(w, 'PATCH', `/v1/agents/${id}`, { aiProfileId: 'p2' });
    expect(res.statusCode).toBe(409);
    // Not the image-moved words: the image the check read did not move; the agent did.
    expect(res.json().error).toBe(SWITCH_RUNTIME_MOVED);
    expect(w.store.getAgent(id)).toMatchObject({ aiProfileId: 'p1', hostId: 'h2' });
    expect(kept(w, id)).toBeUndefined();
  });

  it.each(['cannot', 'can'] as const)('PATCH: the Rebuild after a switch judges a fleet default moved since to one that %s run its model', async (to) => {
    const { w, id, ref } = await planWorld(`patch-then-${to}`);
    const res = await send(w, 'PATCH', `/v1/agents/${id}`, { aiProfileId: 'p2' });
    expect(res.statusCode).toBe(200);
    expect(kept(w, id)).toBe(JSON.stringify({ image: null, imageId: 'image-judged' }));
    moveImage(w, to);
    const provisions = vi.spyOn(w.provider, 'provision');
    // The page's "Rebuild now?" after the switch (connections.js switchProfile).
    expect((await send(w, 'POST', `/v1/agents/${id}/rebuild`, { stoppedWaits: true })).json()).toMatchObject({ rebuilding: true });
    if (to === 'cannot') {
      // Was: rebuilt on the moved image, where Anthropic refuses every message.
      await expectRefusedOnTheMovedImage(w, id, ref, 'RUNNING', provisions);
      expect((await w.provider.status(ref)).phase).toBe('running');
      return;
    }
    await w.routes!.services.lifecycle.queue.inFlight(id);
    expect(provisions).toHaveBeenCalledTimes(1);
    expect(w.store.getAgent(id)).toMatchObject({ state: 'RUNNING', aiProfileId: 'p2', appliedProfileId: 'p2' });
    // Made on an image it judged: let go of.
    expect(kept(w, id)).toBeUndefined();
  });

  it('PATCH on a stopped agent: the rebuild its start owes, after a restart, judges a fleet default moved since', async () => {
    let { w, id, ref } = await planWorld('patch-stopped');
    expect((await send(w, 'POST', `/v1/agents/${id}/stop`)).statusCode).toBe(200);
    expect((await send(w, 'PATCH', `/v1/agents/${id}`, { aiProfileId: 'p2' })).statusCode).toBe(200);
    expect((await send(w, 'POST', `/v1/agents/${id}/rebuild`, { stoppedWaits: true })).json()).toMatchObject({ atNextStart: true });
    moveImage(w, 'cannot');
    w = await crashWorld(w);
    closers.push(() => w.f.close());
    await w.routes!.resumeOperations();
    const provisions = vi.spyOn(w.provider, 'provision');
    expect((await send(w, 'POST', `/v1/agents/${id}/start`)).json()).toMatchObject({ rebuilding: true });
    // Was: its start's rebuild was built on the moved image.
    await expectRefusedOnTheMovedImage(w, id, ref, 'STOPPED', provisions);
    expect(w.store.getAgent(id)?.rebuildOnStart).toBeTruthy(); // still owed
  });

  it('the AI sources switch of a stopped agent: the rebuild its start owes judges a fleet default moved since', async () => {
    const { w, id, ref } = await planWorld('adopt-stopped');
    expect((await send(w, 'POST', `/v1/agents/${id}/stop`)).statusCode).toBe(200);
    const res = await send(w, 'POST', '/v1/ai-profiles/p2/adopt-agents', { apply: [id], rebuild: true });
    expect(res.json()).toMatchObject({ switched: 1, atNextStart: 1 });
    moveImage(w, 'cannot');
    const provisions = vi.spyOn(w.provider, 'provision');
    expect((await send(w, 'POST', `/v1/agents/${id}/start`)).json()).toMatchObject({ rebuilding: true });
    // Was: only a running agent's rebuild was handed the image judged; the owed one was built on the moved image.
    await expectRefusedOnTheMovedImage(w, id, ref, 'STOPPED', provisions);
  });

  it.each(['Move agents here', 'Migrate all off'] as const)('%s onto an API key: an agent whose machine is gone from the list is skipped with its reason', async (how) => {
    const { w, id } = await planWorld(how === 'Move agents here' ? 'gone-adopt' : 'gone-migrate');
    w.store.insertAIProfile({ id: 'p3', ownerId: w.owner, name: 'Spare key', vendor: 'anthropic', kind: 'api_key', model: DEFAULT, secretRef: 'ai/p3', createdAt: 'now' });
    await w.secrets.put('ai/p3', 'made-up-api-key');
    // It is on a runner whose row is gone (removed under it): providerFor throws "No such host".
    w.store.insertHost({ id: 'h-gone', ownerId: w.owner, kind: 'cloud', provider: 'mock2', name: 'Shed runner', settings: {}, createdAt: 'now' });
    w.store.setAgentHost(id, 'h-gone');
    w.store.deleteHost('h-gone');
    const res = how === 'Move agents here'
      ? await send(w, 'POST', '/v1/ai-profiles/p3/adopt-agents', { apply: [id] })
      : await send(w, 'POST', '/v1/ai-profiles/p1/migrate-agents', { toProfileId: 'p3' });
    // Was: 500, the image read again on its machine though its check read none.
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ switched: 0, skipped: [{ reason: 'its machine is no longer known' }] });
    expect(w.store.getAgent(id)?.aiProfileId).toBe('p1');
    expect(kept(w, id)).toBeUndefined();
  });

  it('a class join: a switch whose image moved between its check and its write is refused, nothing written', async () => {
    const { w, id } = await planWorld('join-moved');
    const cls = (await send(w, 'POST', '/v1/agent-classes', { name: 'Planners', aiProfileId: 'p2' })).json().class;
    moveAfterTheCheck(w);
    const res = await send(w, 'POST', `/v1/agents/${id}/class`, { classId: cls.id });
    // Was: 200, joined and switched. A conflict, as PATCH answers it: asked again, it may pass.
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe(IMAGE_MOVED_DURING_CHECK);
    expect(w.store.getAgent(id)).toMatchObject({ aiProfileId: 'p1' });
    expect(w.store.getAgent(id)?.classId ?? null).toBeNull();
    expect(kept(w, id)).toBeUndefined();
  });

  it("a class edit: a member whose image moved between its check and the edit's write is skipped, nothing written to it", async () => {
    const { w, id } = await planWorld('edit-moved');
    const cls = (await send(w, 'POST', '/v1/agent-classes', { name: 'Planners' })).json().class;
    expect((await send(w, 'POST', `/v1/agents/${id}/class`, { classId: cls.id })).statusCode).toBe(200);
    moveAfterTheCheck(w);
    const res = await send(w, 'PUT', `/v1/agent-classes/${cls.id}`, { aiProfileId: 'p2' });
    expect(res.statusCode).toBe(200);
    // Was: applied to it, switched.
    expect(res.json()).toMatchObject({ applied: 0, skipped: [`Pantry: ${IMAGE_MOVED_DURING_CHECK}`] });
    expect(w.store.getAgent(id)).toMatchObject({ aiProfileId: 'p1' });
    expect(kept(w, id)).toBeUndefined();
  });

  it.each(['joins', 'is edited onto'] as const)('a class it %s a Claude plan source: the Rebuild after it judges a fleet default moved since', async (how) => {
    const { w, id, ref } = await planWorld(how === 'joins' ? 'join-then' : 'edit-then');
    if (how === 'joins') {
      const cls = (await send(w, 'POST', '/v1/agent-classes', { name: 'Planners', aiProfileId: 'p2' })).json().class;
      expect((await send(w, 'POST', `/v1/agents/${id}/class`, { classId: cls.id })).json()).toMatchObject({ rebuild: true });
    } else {
      const cls = (await send(w, 'POST', '/v1/agent-classes', { name: 'Planners' })).json().class;
      expect((await send(w, 'POST', `/v1/agents/${id}/class`, { classId: cls.id })).statusCode).toBe(200);
      expect((await send(w, 'PUT', `/v1/agent-classes/${cls.id}`, { aiProfileId: 'p2' })).json()).toMatchObject({ applied: 1, needRebuild: 1 });
    }
    expect(w.store.getAgent(id)?.aiProfileId).toBe('p2');
    moveImage(w, 'cannot');
    const provisions = vi.spyOn(w.provider, 'provision');
    // The Rebuild the class says it needs (classes.js: "need a rebuild").
    expect((await send(w, 'POST', `/v1/agents/${id}/rebuild`, {})).json()).toMatchObject({ rebuilding: true });
    // Was: rebuilt on the moved image.
    await expectRefusedOnTheMovedImage(w, id, ref, 'RUNNING', provisions);
  });
  it.each(['PATCH', 'a class'] as const)('%s: a later switch whose check read no image lets the hold go, and a Rebuild onto a moved image then runs', async (how) => {
    const { w, id } = await planWorld(how === 'PATCH' ? 'patch-back' : 'class-back');
    expect((await send(w, 'PATCH', `/v1/agents/${id}`, { aiProfileId: 'p2' })).statusCode).toBe(200);
    expect(kept(w, id)).toBe(JSON.stringify({ image: null, imageId: 'image-judged' }));
    // Back to the API key before any rebuild: its check reads no image.
    if (how === 'PATCH') {
      expect((await send(w, 'PATCH', `/v1/agents/${id}`, { aiProfileId: 'p1' })).statusCode).toBe(200);
    } else {
      const cls = (await send(w, 'POST', '/v1/agent-classes', { name: 'Keys', aiProfileId: 'p1' })).json().class;
      expect((await send(w, 'POST', `/v1/agents/${id}/class`, { classId: cls.id })).statusCode).toBe(200);
    }
    expect(w.store.getAgent(id)?.aiProfileId).toBe('p1');
    // Was (the clear undone): the plan switch's image still kept, judged again at every rebuild for weeks.
    expect(kept(w, id)).toBeUndefined();
    moveImage(w, 'cannot');
    const provisions = vi.spyOn(w.provider, 'provision');
    expect((await send(w, 'POST', `/v1/agents/${id}/rebuild`, {})).json()).toMatchObject({ rebuilding: true });
    await w.routes!.services.lifecycle.queue.inFlight(id);
    // An API key runs on any image: rebuilt.
    expect(provisions).toHaveBeenCalledTimes(1);
    expect(w.store.getAgent(id)).toMatchObject({ state: 'RUNNING', aiProfileId: 'p1' });
    expect(w.store.listEvents([id], 50).find((e) => e.event === 'rebuild.failed')).toBeUndefined();
  });

  it('the image judged did not move, but a model chosen since needs a newer OpenClaw than it runs: the Rebuild is refused (review 1, finding 8)', async () => {
    // Today one model has a minimum, so a hold exists only where Opus 5.5 was
    // judged fine; a made-up second one, newer than the image judged, shows
    // the same-image case.
    const LATER = 'claude-made-up-later';
    SUBSCRIPTION_MIN_OPENCLAW[LATER] = '2026.9.9';
    closers.push(async () => { delete SUBSCRIPTION_MIN_OPENCLAW[LATER]; });
    const { w, id, ref } = await planWorld('same-image');
    w.store.setAIProfileModels('p2', [OPUS55, LATER]);
    w.provider.infoOverride.set(ref, { openclawVersion: '2026.9.9' }); // its running container
    expect((await send(w, 'PATCH', `/v1/agents/${id}`, { aiProfileId: 'p2' })).statusCode).toBe(200);
    expect(kept(w, id)).toBe(JSON.stringify({ image: null, imageId: 'image-judged' }));
    // Chosen before the rebuild: judged on the image that rebuild lands on
    // (2026.9.8), not its running container (2026.9.9), so refused (HB-1787).
    expect((await send(w, 'POST', `/v1/agents/${id}/model`, { model: LATER })).statusCode).toBe(409);
    // Chosen where no check stood (an older release took it on its container's word): the rebuild judges it.
    w.store.setAgentModel(id, LATER);
    const provisions = vi.spyOn(w.provider, 'provision');
    expect((await send(w, 'POST', `/v1/agents/${id}/rebuild`, {})).json()).toMatchObject({ rebuilding: true });
    await w.routes!.services.lifecycle.queue.inFlight(id);
    // Was: rebuilt on the image judged (2026.9.8), where Anthropic refuses every message.
    expect(provisions).not.toHaveBeenCalled();
    expect(w.store.getAgent(id)).toMatchObject({ state: 'RUNNING', runtimeRef: ref, aiProfileId: 'p2', appliedProfileId: 'p1' });
    const op = w.store.listOperations([id]).find((o) => o.kind === 'rebuild');
    expect(op).toMatchObject({ status: 'failed', outcome: expect.stringMatching(/^Not rebuilt: Its model changed after its source switch was checked: claude-made-up-later needs OpenClaw 2026\.9\.9 or newer/) });
    expect(w.store.listEvents([id], 50).find((e) => e.event === 'rebuild.failed')?.detail).toMatchObject({ imageMoved: false, keptAs: 'RUNNING' });
    expect(kept(w, id)).toBe(JSON.stringify({ image: null, imageId: 'image-judged' }));
  });
});

describe('imageMovedOn: the image read again on the agent\'s machine (HB-1772 review 1)', () => {
  it('asks no machine for a check that read no image, and takes a machine gone from the list as no answer', async () => {
    const asked: string[] = [];
    const gone = (hostId: string): never => { asked.push(hostId); throw new Error(`No such host: ${hostId}`); };
    expect(await imageMovedOn(gone, 'h-gone', { kind: 'container' })).toBe(false);
    expect(await imageMovedOn(gone, 'h-gone', undefined)).toBe(false);
    expect(await imageMovedOn(gone, 'h-gone', { kind: 'image', image: null })).toBe(false); // no id read: nothing to compare
    expect(asked).toEqual([]);
    // Read an image, but its machine is gone: no answer, as an unanswered read. Was: "No such host" thrown.
    expect(await imageMovedOn(gone, 'h-gone', { kind: 'image', image: null, imageId: 'image-judged' })).toBe(false);
    expect(asked).toEqual(['h-gone']);
  });
});

/**
 * HB-1787: a model chosen while a rebuild waits for the agent (its source
 * switch's, or the one its stopped container's next start makes) is judged on
 * the image that rebuild lands on, not the container it runs now, and that
 * read is kept for the rebuild (`judged-image`, by a model). Review 1's
 * repro: switched to a plan whose default has no OpenClaw minimum, so the
 * switch read no image and kept none; then Opus 5.5 is chosen; its container
 * runs 2026.9.8, the fleet default 2026.9.6 (cannot) or 2026.9.9 (can).
 */
const SONNET = 'claude-sonnet-5';

/** planWorld, switched by PATCH to a second plan (p4) on a model with no minimum, Opus 5.5 on its menu: the switch's rebuild waits (`owed: 'switch'`), is done (`none`), or the agent is stopped with its next start owed a rebuild (`next-start`). */
async function owedWorld(id: string, fleet: 'can' | 'cannot', owed: 'switch' | 'none' | 'next-start' = 'switch') {
  const { w, ref } = await planWorld(id);
  w.store.insertAIProfile({ id: 'p4', ownerId: w.owner, name: 'Plan two', vendor: 'anthropic', kind: 'subscription', model: SONNET, models: [OPUS55], secretRef: 'ai/p4', createdAt: 'now' });
  await w.secrets.put('ai/p4', 'made-up-setup-token');
  w.provider.infoOverride.set(ref, { openclawVersion: '2026.9.8' }); // its running container
  w.provider.tags = [{ tag: w.provider.image, imageId: `image-${fleet}`, openclawVersion: fleet === 'can' ? '2026.9.9' : '2026.9.6' }];
  expect((await send(w, 'PATCH', `/v1/agents/${id}`, { aiProfileId: 'p4' })).statusCode).toBe(200);
  expect(kept(w, id)).toBeUndefined(); // read no image: nothing kept
  if (owed !== 'switch') w.store.setAgentApplied(id, 'p4', SONNET); // its switch's rebuild done
  if (owed === 'next-start') {
    expect((await send(w, 'POST', `/v1/agents/${id}/stop`)).statusCode).toBe(200);
    w.store.setRebuildOnStart(id, new Date().toISOString());
  }
  return { w, id, ref };
}

/** What the refusal says of the image the waiting rebuild lands on. */
const onTheWaitingImage = (rebuild: 'its source switch waits for' | 'its next start makes') =>
  new RegExp(`^claude-opus-5-5 needs OpenClaw 2026\\.9\\.7 or newer on a Claude subscription, and the rebuild ${rebuild} lands on the fleet default image, which runs 2026\\.9\\.6:`);
const keptByModel = (fleet: 'can') => JSON.stringify({ image: null, imageId: `image-${fleet}`, by: 'model' });

describe('a model chosen while a rebuild waits is judged on the image it lands on (HB-1787)', () => {
  it('POST /model: refused (409) when that image cannot run it, nothing written, and the card check says so too', async () => {
    const { w, id } = await owedWorld('model-owed-cannot', 'cannot');
    const res = await send(w, 'POST', `/v1/agents/${id}/model`, { model: OPUS55 });
    // Was: 200, judged on its running container (2026.9.8); the rebuild then landed it on 2026.9.6.
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatch(onTheWaitingImage('its source switch waits for'));
    expect(w.store.getAgent(id)?.model).toBeUndefined();
    expect(kept(w, id)).toBeUndefined();
    const card = await send(w, 'GET', `/v1/agents/${id}/model-check?model=${OPUS55}`);
    expect(card.statusCode).toBe(200);
    expect(card.json().problem).toBe(res.json().error);
  });

  it('POST /model: taken when that image can run it, the image kept for the rebuild, which then judges it moved', async () => {
    const { w, id, ref } = await owedWorld('model-owed-can', 'can');
    expect((await send(w, 'POST', `/v1/agents/${id}/model`, { model: OPUS55 })).json()).toMatchObject({ model: OPUS55, rebuild: true });
    // Was: nothing kept, so the rebuild judged nothing.
    expect(kept(w, id)).toBe(keptByModel('can'));
    moveImage(w, 'cannot');
    const provisions = vi.spyOn(w.provider, 'provision');
    expect((await send(w, 'POST', `/v1/agents/${id}/rebuild`, {})).json()).toMatchObject({ rebuilding: true });
    await w.routes!.services.lifecycle.queue.inFlight(id);
    expect(provisions).not.toHaveBeenCalled();
    expect(w.store.getAgent(id)).toMatchObject({ state: 'RUNNING', runtimeRef: ref, aiProfileId: 'p4', appliedProfileId: 'p1' });
    const op = w.store.listOperations([id]).find((o) => o.kind === 'rebuild');
    expect(op?.outcome).toMatch(/^Not rebuilt: The runtime image it would be rebuilt on changed after its model was checked: claude-opus-5-5 needs OpenClaw 2026\.9\.7/);
  });

  it('POST /model: a stopped agent whose next start owes a rebuild is judged on the image that rebuild lands on', async () => {
    const { w, id } = await owedWorld('model-next-start', 'cannot', 'next-start');
    const res = await send(w, 'POST', `/v1/agents/${id}/model`, { model: OPUS55 });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatch(onTheWaitingImage('its next start makes'));
    expect(w.store.getAgent(id)?.model).toBeUndefined();
  });

  it('POST /model on a stopped agent whose next start owes a rebuild: the image kept across a restart, and the start judges it moved', async () => {
    let { w, id, ref } = await owedWorld('model-next-start-restart', 'can', 'next-start');
    expect((await send(w, 'POST', `/v1/agents/${id}/model`, { model: OPUS55 })).statusCode).toBe(200);
    expect(kept(w, id)).toBe(keptByModel('can'));
    moveImage(w, 'cannot');
    w = await crashWorld(w);
    closers.push(() => w.f.close());
    await w.routes!.resumeOperations();
    const provisions = vi.spyOn(w.provider, 'provision');
    expect((await send(w, 'POST', `/v1/agents/${id}/start`)).json()).toMatchObject({ rebuilding: true });
    await w.routes!.services.lifecycle.queue.inFlight(id);
    // Was: nothing kept, so its start's rebuild was built on the moved image.
    expect(provisions).not.toHaveBeenCalled();
    expect(w.store.getAgent(id)).toMatchObject({ state: 'STOPPED', runtimeRef: ref, model: OPUS55 });
    expect(w.store.getAgent(id)?.rebuildOnStart).toBeTruthy(); // still owed
    const op = w.store.listOperations([id]).find((o) => o.kind === 'rebuild');
    expect(op?.outcome).toMatch(/^Not rebuilt: The runtime image it would be rebuilt on changed after its model was checked: claude-opus-5-5 needs OpenClaw 2026\.9\.7/);
    expect(op?.outcome).toMatch(/It stays stopped as it was/);
    expect(kept(w, id)).toBe(keptByModel('can'));
  });

  it('POST /model: with no rebuild waiting, judged on its running container as before, nothing kept', async () => {
    const { w, id } = await owedWorld('model-not-owed', 'cannot', 'none');
    const res = await send(w, 'POST', `/v1/agents/${id}/model`, { model: OPUS55 });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ model: OPUS55, rebuild: false });
    expect(kept(w, id)).toBeUndefined();
  });

  it.each(['cannot', 'can'] as const)('PATCH with a model alone: the image the waiting rebuild lands on %s run it', async (fleet) => {
    const { w, id } = await owedWorld(`patch-model-${fleet}`, fleet);
    const res = await send(w, 'PATCH', `/v1/agents/${id}`, { model: OPUS55 });
    if (fleet === 'cannot') {
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toMatch(onTheWaitingImage('its source switch waits for'));
      expect(w.store.getAgent(id)?.model).toBeUndefined();
      expect(kept(w, id)).toBeUndefined();
      return;
    }
    expect(res.statusCode).toBe(200);
    expect(w.store.getAgent(id)?.model).toBe(OPUS55);
    expect(kept(w, id)).toBe(keptByModel('can'));
  });

  it.each(['cannot', 'can', 'not owed'] as const)("Apply on a source's new default: a ticked agent whose rebuild waits, on an image that %s", async (how) => {
    const { w, id } = await owedWorld(`apply-${how.replace(' ', '-')}`, how === 'can' ? 'can' : 'cannot', how === 'not owed' ? 'none' : 'switch');
    const res = await send(w, 'POST', '/v1/ai-profiles/p4/apply-default-model', { model: OPUS55, models: [SONNET], apply: [id] });
    expect(res.statusCode).toBe(200);
    if (how === 'cannot') {
      // Was: applied, judged on its running container.
      expect(res.json()).toMatchObject({ applied: 0, notSwitched: [{ id, why: 'runtime', reason: expect.stringMatching(onTheWaitingImage('its source switch waits for')) }] });
      expect(w.store.getAgent(id)?.model).toBe(SONNET); // held on what its rebuild brings
      expect(kept(w, id)).toBeUndefined();
      return;
    }
    expect(res.json()).toMatchObject({ applied: 1 });
    expect(w.store.getAgent(id)?.model).toBeUndefined(); // follows the new default
    expect(kept(w, id)).toBe(how === 'can' ? keptByModel('can') : undefined);
  });

  it.each(['cannot', 'can', 'not owed'] as const)("a class's model, joined while its rebuild waits, on an image that %s", async (how) => {
    const { w, id } = await owedWorld(`class-${how.replace(' ', '-')}`, how === 'can' ? 'can' : 'cannot', how === 'not owed' ? 'none' : 'switch');
    const cls = (await send(w, 'POST', '/v1/agent-classes', { name: 'Planners', model: OPUS55 })).json().class;
    const res = await send(w, 'POST', `/v1/agents/${id}/class`, { classId: cls.id });
    if (how === 'cannot') {
      // Was: joined, the class's model judged on its running container.
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toMatch(onTheWaitingImage('its source switch waits for'));
      expect(w.store.getAgent(id)).toMatchObject({ aiProfileId: 'p4' });
      expect(w.store.getAgent(id)?.classId ?? null).toBeNull();
      expect(w.store.getAgent(id)?.model).toBeUndefined();
      expect(kept(w, id)).toBeUndefined();
      return;
    }
    expect(res.statusCode).toBe(200);
    expect(w.store.getAgent(id)).toMatchObject({ classId: cls.id, model: OPUS55 });
    expect(kept(w, id)).toBe(how === 'can' ? keptByModel('can') : undefined);
  });

  it("a class edit's model: a member whose rebuild waits, on an image that cannot run it, is skipped with words, nothing written to it", async () => {
    const { w, id } = await owedWorld('class-edit-cannot', 'cannot');
    const cls = (await send(w, 'POST', '/v1/agent-classes', { name: 'Planners' })).json().class;
    expect((await send(w, 'POST', `/v1/agents/${id}/class`, { classId: cls.id })).statusCode).toBe(200);
    const res = await send(w, 'PUT', `/v1/agent-classes/${cls.id}`, { model: OPUS55 });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ applied: 0, skipped: [expect.stringMatching(/^Pantry: claude-opus-5-5 needs OpenClaw 2026\.9\.7 or newer on a Claude subscription, and the rebuild its source switch waits for lands on the fleet default image/)] });
    expect(w.store.getAgent(id)?.model).toBeUndefined();
    expect(kept(w, id)).toBeUndefined();
  });
});

describe('an agent whose machine is gone from the list (HB-1788, HB-1792)', () => {
  const gone = (w: World, id: string) => {
    w.store.insertHost({ ...w.store.getHost('h1')!, id: 'removed-runner', name: 'Shed runner', kind: 'cloud' });
    w.store.setAgentHost(id, 'removed-runner');
    w.store.deleteHost('removed-runner');
  };

  it.each(['PATCH', 'join', 'edit', 'adopt', 'migrate'] as const)('%s explains the missing machine and leaves the agent where it was', async (how) => {
    const { w, id } = await planWorld('missing-' + how);
    const next = await seedRunningAgent(w, { id: id + '-2', slug: id + '-2', name: 'Garden', accountId: id + '-bot' });
    const cls = (await send(w, 'POST', '/v1/agent-classes', { name: 'Planners', ...(how === 'join' && { aiProfileId: 'p2' }) })).json().class;
    if (how === 'edit') {
      for (const member of [id, next]) {
        expect((await send(w, 'POST', `/v1/agents/${member}/class`, { classId: cls.id })).statusCode).toBe(200);
      }
    }
    gone(w, id);
    if (how === 'adopt' || how === 'migrate') {
      const res = how === 'adopt'
        ? await send(w, 'POST', '/v1/ai-profiles/p2/adopt-agents', { apply: [id, next], rebuild: true })
        : await send(w, 'POST', '/v1/ai-profiles/p1/migrate-agents', { toProfileId: 'p2' });
      expect(res.json()).toMatchObject({ switched: 1, skipped: [{ name: 'Pantry', reason: 'its machine is no longer known' }] });
      expect(w.store.getAgent(next)?.aiProfileId).toBe('p2');
      await w.routes!.services.lifecycle.queue.inFlight(next);
    } else if (how === 'edit') {
      const res = await send(w, 'PUT', `/v1/agent-classes/${cls.id}`, { aiProfileId: 'p2' });
      expect(res.json()).toMatchObject({ applied: 1, skipped: ['Pantry: its machine is no longer known'] });
      expect(w.store.getAgent(next)?.aiProfileId).toBe('p2');
    } else {
      const res = how === 'join' ? await send(w, 'POST', `/v1/agents/${id}/class`, { classId: cls.id })
        : await send(w, 'PATCH', `/v1/agents/${id}`, { aiProfileId: 'p2' });
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toMatch(/its machine is no longer known/i);
    }
    expect(w.store.getAgent(id)?.aiProfileId).toBe('p1');
    expect(kept(w, id)).toBeUndefined();
  });

  describe.each(['minimum', 'no minimum', 'API key'])('missing runner before live application (%s)', kind => {
    it.each(['POST', 'Apply'])('%s preserves the affected pin and any later selection is served', async action => {
      const { w, id } = await owedWorld('lost-model', 'can', 'none');
      const source = kind === 'API key' ? 'p1' : 'p4';
      const model = kind === 'no minimum' ? DEFAULT : OPUS55;
      w.store.setAIProfileModels(source, [model, SONNET]);
      const next = await seedRunningAgent(w, { id: 'next-model', slug: 'next-model', accountId: 'nextbot' });
      for (const agent of [id, next]) {
        w.store.setAgentAIProfile(agent, source);
        w.store.setAgentModel(agent, SONNET);
        w.store.setAgentApplied(agent, source, SONNET);
      }
      gone(w, id);
      if (action === 'POST') {
        const post = await send(w, 'POST', `/v1/agents/${id}/model`, { model });
        expect(post.statusCode).toBe(409);
        expect(post.json().error).toMatch(/its machine is no longer known/i);
      } else {
        const applied = await send(w, 'POST', `/v1/ai-profiles/${source}/apply-default-model`, { model, apply: [id, next] });
        expect(applied.json()).toMatchObject({ applied: 1, live: 1, notSwitched: [{ id, reason: 'its machine is no longer known' }] });
        expect(w.store.getAgent(next)?.appliedModel).toBe(model);
      }
      expect(w.store.getAgent(id)?.model).toBe(SONNET);
      expect(w.store.agentHold(id, 'model-apply')).toBeUndefined();
    });
  });
});

describe('Review 24 model destination checks', () => {
  it('a real skills save on a running agent defers an image-only approval', async () => {
    const { w, id, ref } = await owedWorld('skills-owed', 'can', 'none');
    w.provider.infoOverride.set(ref, { openclawVersion: '2026.9.6' });
    expect((await send(w, 'PUT', `/v1/agents/${id}/skills`, { selected: ['hatchabot-writing'] })).json().pending).toBe(true);
    const say = vi.fn();
    const picker = readFileSync(new URL('../web/app/connections.js', import.meta.url), 'utf8');
    async function request(url: string, req: { method: 'POST'; body: object }) {
      const res = await send(w, req.method, url, req.body);
      expect(res.json()).toMatchObject({ rebuild: true, live: false, rebuildReason: expect.stringMatching(/current container/i) });
      return res.json();
    }
    await vm.runInNewContext(picker + '\nswitchModel()', {
      registerActions() {}, $: () => ({ value: OPUS55 }), refresh: async () => {},
      sheetSave: () => ({ hold: () => ({ id, saved() {}, done() {}, say, fail(e: unknown) { throw e; }, request }) }),
    });
    expect(say).toHaveBeenCalledWith(expect.stringMatching(/current container.*rebuild/i), 8000);
    expect(w.provider.execLog.filter(argv => argv[0] === 'models' && argv[1] === 'set')).toEqual([]);
    expect(w.store.getAgent(id)?.appliedModel).toBe(SONNET);
    const cls = (await send(w, 'POST', '/v1/agent-classes', { name: 'Planners', model: OPUS55 })).json().class;
    const joined = await send(w, 'POST', `/v1/agents/${id}/class`, { classId: cls.id });
    expect(joined.json()).toMatchObject({ rebuild: true, rebuildReason: expect.stringMatching(/current container/i) });
  });

  it.each(['source', 'host', 'image', 'model'])('POST rejects a concurrent change of %s before writing the model', async field => {
    const { w, id, ref } = await owedWorld('changed-' + field, 'can');
    w.store.setAgentApplied(id, 'p2', OPUS55);
    w.provider.infoOverride.set(ref, { openclawVersion: '2026.9.6' });
    const info = w.provider.currentImageInfo.bind(w.provider);
    vi.spyOn(w.provider, 'currentImageInfo').mockImplementationOnce(async image => {
      const read = await info(image);
      if (field === 'source') {
        const back = await send(w, 'PATCH', `/v1/agents/${id}`, { aiProfileId: 'p2' });
        expect(back.statusCode).toBe(200);
      } else if (field === 'host') {
        w.store.insertHost({ ...w.store.getHost('h1')!, id: 'runner-two', name: 'Shed runner' });
        w.store.setAgentHost(id, 'runner-two');
      } else if (field === 'image') w.store.setAgentImage(id, 'hatchabot-runtime:trial');
      else w.store.setAgentModel(id, SONNET);
      return read;
    });
    const res = await send(w, 'POST', `/v1/agents/${id}/model`, { model: OPUS55 });
    expect(res.statusCode).toBe(409);
    expect(w.store.getAgent(id)?.model).toBe(field === 'model' ? SONNET : undefined);
    expect(w.store.agentHold(id, 'model-apply')).toBeUndefined();
    expect(w.provider.execLog.filter(argv => argv[0] === 'models' && argv[1] === 'set')).toEqual([]);
  });

  it.each(['POST', 'PATCH', 'Apply', 'class'])('%s refuses a destination whose rebuild obligation disappeared during its image read', async (how) => {
    const { w, id } = await owedWorld('changed-destination', 'can');
    const cls = (await send(w, 'POST', '/v1/agent-classes', { name: 'Planners', model: OPUS55 })).json().class;
    const info = w.provider.currentImageInfo.bind(w.provider);
    vi.spyOn(w.provider, 'currentImageInfo').mockImplementationOnce(async image => {
      const read = await info(image);
      w.store.setAgentApplied(id, 'p4', SONNET);
      return read;
    });
    const res = how === 'POST' ? await send(w, 'POST', `/v1/agents/${id}/model`, { model: OPUS55 })
      : how === 'PATCH' ? await send(w, 'PATCH', `/v1/agents/${id}`, { model: OPUS55 })
      : how === 'Apply' ? await send(w, 'POST', '/v1/ai-profiles/p4/apply-default-model', { model: OPUS55, apply: [id] })
      : await send(w, 'POST', `/v1/agents/${id}/class`, { classId: cls.id });
    if (how === 'Apply') expect(res.json()).toMatchObject({ applied: 0, notSwitched: [{ id, why: 'recheck' }] });
    else expect(res.statusCode).toBe(409);
    expect(w.store.getAgent(id)?.model).not.toBe(OPUS55);
    expect(kept(w, id)).toBeUndefined();
  });

  it.each(['PATCH', 'class edit'])('%s keeps a combined model and image choice in its write', async how => {
    const { w, id, ref } = await owedWorld('combined-model', 'can');
    const trial = 'hatchabot-runtime:trial';
    w.provider.tags.push({ tag: trial, ...JUDGED });
    w.provider.infoOverride.set(ref, { openclawVersion: '2026.9.6' });
    if (how === 'class edit') {
      moveImage(w, 'cannot');
      w.provider.tags.push({ tag: trial, ...JUDGED });
      const cls = (await send(w, 'POST', '/v1/agent-classes', { name: 'Planners' })).json().class;
      await send(w, 'POST', `/v1/agents/${id}/class`, { classId: cls.id });
      const res = await send(w, 'PUT', `/v1/agent-classes/${cls.id}`, { model: OPUS55, image: trial });
      expect(res.json()).toMatchObject({ applied: 1 });
      expect(kept(w, id)).toBe(JSON.stringify({ image: trial, imageId: JUDGED.imageId, by: 'model' }));
    } else {
      expect((await send(w, 'PATCH', `/v1/agents/${id}`, { model: OPUS55, image: null })).statusCode).toBe(200);
      expect(kept(w, id)).toBe(keptByModel('can'));
    }
  });

  it.each(['POST', 'Apply'])('%s: a named pin can run the model even when neither the fleet default nor the old container can', async how => {
    const { w, id, ref } = await owedWorld('named-pin', 'cannot');
    w.provider.infoOverride.set(ref, { openclawVersion: '2026.9.6' });
    const image = 'hatchabot-runtime:trial';
    w.store.setAgentImage(id, image);
    w.provider.tags.push({ tag: image, ...JUDGED, openclawVersion: '2026.9.9' });
    if (how === 'Apply') {
      const result = await send(w, 'POST', '/v1/ai-profiles/p4/apply-default-model', { model: OPUS55, apply: [id] });
      expect(result.json()).toMatchObject({ applied: 1 });
    } else expect((await send(w, 'POST', `/v1/agents/${id}/model`, { model: OPUS55 })).json()).toMatchObject({ rebuild: true });
    expect(kept(w, id)).toBe(JSON.stringify({ image, imageId: JUDGED.imageId, by: 'model' }));
  });

  it('a successful class model edit keeps the compatible named image over an old container', async () => {
    const { w, id, ref } = await owedWorld('class-edit-pin', 'cannot');
    const image = 'hatchabot-runtime:trial';
    w.store.setAgentImage(id, image);
    w.provider.tags.push({ tag: image, ...JUDGED });
    w.provider.infoOverride.set(ref, { openclawVersion: '2026.9.6' });
    const cls = (await send(w, 'POST', '/v1/agent-classes', { name: 'Planners' })).json().class;
    await send(w, 'POST', `/v1/agents/${id}/class`, { classId: cls.id });
    const edit = await send(w, 'PUT', `/v1/agent-classes/${cls.id}`, { model: OPUS55 });
    expect(edit.json()).toMatchObject({ applied: 1, needRebuild: 1 });
    expect(w.store.getAgent(id)?.model).toBe(OPUS55);
    expect(kept(w, id)).toBe(JSON.stringify({ image, imageId: JUDGED.imageId, by: 'model' }));
  });

  it('a retried class edit rechecks a rebuild that became owed since the first read', async () => {
    const { w, id } = await owedWorld('class-edit-retry', 'cannot', 'none');
    const cls = (await send(w, 'POST', '/v1/agent-classes', { name: 'Planners' })).json().class;
    await send(w, 'POST', `/v1/agents/${id}/class`, { classId: cls.id });
    const info = w.provider.info.bind(w.provider);
    vi.spyOn(w.provider, 'info').mockImplementationOnce(async ref => {
      const result = await info(ref);
      w.store.setRebuildOnStart(id, 'owed');
      w.store.upsertAgentClass({ ...w.store.getAgentClass(cls.id)!, name: 'Renamed' });
      return result;
    });
    const edit = await send(w, 'PUT', `/v1/agent-classes/${cls.id}`, { model: OPUS55 });
    expect(edit.json()).toMatchObject({ applied: 0, skipped: [expect.stringMatching(/fleet default image.*2026.9.6/)] });
    expect(w.store.getAgent(id)?.model).toBeUndefined();
  });

  it.each(['POST', 'Apply', 'PATCH', 'class edit'])('%s rolls its model write back when storing judged-image fails', async how => {
    const { w, id } = await owedWorld('hold-fails', 'can');
    const cls = (await send(w, 'POST', '/v1/agent-classes', { name: 'Planners' })).json().class;
    if (how === 'class edit') await send(w, 'POST', `/v1/agents/${id}/class`, { classId: cls.id });
    const set = w.store.setAgentHold.bind(w.store);
    vi.spyOn(w.store, 'setAgentHold').mockImplementation((agent, kind, value) => {
      if (kind === 'judged-image') throw Error('injected hold failure');
      set(agent, kind, value);
    });
    const res = how === 'POST' ? await send(w, 'POST', `/v1/agents/${id}/model`, { model: OPUS55 })
      : how === 'PATCH' ? await send(w, 'PATCH', `/v1/agents/${id}`, { model: OPUS55 })
      : how === 'class edit' ? await send(w, 'PUT', `/v1/agent-classes/${cls.id}`, { model: OPUS55 })
      : await send(w, 'POST', '/v1/ai-profiles/p4/apply-default-model', { model: OPUS55, apply: [id] });
    expect(res.statusCode).toBe(500);
    expect(w.store.getAgent(id)?.model).toBeUndefined();
    expect(w.store.getAgentClass(cls.id)?.model).toBeUndefined();
    expect(w.store.getAIProfile('p4')?.model).toBe(SONNET);
    expect(w.store.agentHold(id, 'model-apply')).toBeUndefined();
  });

  it.each(['can', 'cannot'] as const)('Apply preserves another owner’s switch hold on a restored pin when the runtime %s take the default', async allowed => {
    const { w, id } = await owedWorld('apply-shared', 'can');
    w.store.setAIProfileShared('p4', true);
    for (const member of ['pinned', 'restored-pin', 'follower']) {
      await seedRunningAgent(w, { id: member, slug: member, accountId: member + 'bot', owner: 'other' });
      w.store.setAgentApplied(member, 'p1', SONNET);
      w.store.setAgentAIProfile(member, 'p4');
      w.store.setAgentHold(member, 'judged-image', JSON.stringify({ image: null, imageId: 'switch' }));
    }
    w.store.setAgentModel('pinned', SONNET);
    const fable = 'claude-fable-5-1';
    w.store.setAgentModel('restored-pin', fable);
    const image = 'hatchabot-runtime:restored-pin';
    w.store.setAgentImage('restored-pin', image);
    w.provider.tags.push({ tag: image, imageId: 'restored', openclawVersion: allowed === 'can' ? '2026.9.9' : '2026.9.6' });
    const res = await send(w, 'POST', '/v1/ai-profiles/p4/apply-default-model', { model: OPUS55, models: [fable], apply: [id] });
    expect(res.statusCode).toBe(200);
    expect(kept(w, 'pinned')).toBe(JSON.stringify({ image: null, imageId: 'switch' }));
    expect(w.store.getAgent('restored-pin')?.model).toBe(fable);
    expect(kept(w, 'restored-pin')).toBe(JSON.stringify({ image: null, imageId: 'switch' }));
    expect(kept(w, 'follower')).toBe(keptByModel('can'));
  });

  it('Apply restores another owner’s stale pin through a held agent in the final menu', async () => {
    const { w, id } = await owedWorld('apply-final-menu', 'can');
    const fable = 'claude-fable-5-1';
    w.store.setAIProfileShared('p4', true);
    const oldImage = 'hatchabot-runtime:old';
    w.provider.tags.push({ tag: oldImage, imageId: 'old', openclawVersion: '2026.9.6' });
    for (const member of ['stale', 'held']) {
      await seedRunningAgent(w, { id: member, slug: member, accountId: member + 'bot', owner: 'other' });
      w.store.setAgentAIProfile(member, 'p4');
      w.store.setAgentApplied(member, 'p4', member === 'held' ? fable : SONNET);
      w.store.setRebuildOnStart(member, 'owed');
      w.store.setAgentImage(member, oldImage);
    }
    w.store.setAgentModel('stale', fable);
    w.store.setAgentHold('stale', 'judged-image', 'original switch');
    const res = await send(w, 'POST', '/v1/ai-profiles/p4/apply-default-model', { model: OPUS55, apply: [id] });
    expect(res.json()).toMatchObject({ othersHeld: 1 });
    expect(w.store.getAgent('stale')?.model).toBe(fable);
    expect(w.store.getAgent('held')?.model).toBe(fable);
    expect(kept(w, 'stale')).toBe('original switch');
  });
});

describe('image checks at a rebuild’s turn', () => {
  it.each(['adopt', 'migrate', 'PATCH', 'class join', 'class edit'])('%s records an offline runner’s unanswered check and judges it on return', async how => {
    const { w, id } = await planWorld('offline-' + how.replace(' ', '-'));
    const host = w.store.getHost('h1')!;
    w.store.insertHost({ ...host, id: 'registered', name: 'Shed runner', kind: 'cloud' });
    w.store.setAgentHost(id, 'registered');
    const info = vi.spyOn(w.provider, 'currentImageInfo').mockRejectedValue(Error('runner offline'));
    let result;
    if (how === 'adopt' || how === 'migrate') {
      result = how === 'adopt' ? await send(w, 'POST', '/v1/ai-profiles/p2/adopt-agents', { apply: [id] })
        : await send(w, 'POST', '/v1/ai-profiles/p1/migrate-agents', { toProfileId: 'p2' });
      expect(result.json()).toMatchObject({ switched: 1, imageChecks: [{ name: 'Pantry', reason: expect.stringMatching(/rebuild will check again/i) }] });
    } else if (how === 'PATCH') {
      result = await send(w, 'PATCH', `/v1/agents/${id}`, { aiProfileId: 'p2' });
      expect(result.json().imageCheck).toMatch(/rebuild will check again/i);
    } else {
      const cls = (await send(w, 'POST', '/v1/agent-classes', { name: 'Planners', ...(how === 'class join' && { aiProfileId: 'p2' }) })).json().class;
      result = await send(w, 'POST', `/v1/agents/${id}/class`, { classId: cls.id });
      if (how === 'class edit') {
        result = await send(w, 'PUT', `/v1/agent-classes/${cls.id}`, { aiProfileId: 'p2' });
        expect(result.json().imageChecks).toEqual([expect.stringMatching(/Pantry: .*rebuild will check again/i)]);
      } else expect(result.json().imageCheck).toMatch(/rebuild will check again/i);
    }
    expect(kept(w, id)).toBe(JSON.stringify({ image: null }));
    info.mockRestore();
    moveImage(w, 'cannot');
    const provisions = vi.spyOn(w.provider, 'provision');
    const queue = w.routes!.services.lifecycle.queue;
    expect(queue.kickRebuild(id)).toBe(true);
    await queue.inFlight(id);
    expect(provisions).not.toHaveBeenCalled();
    expect(w.store.listOperations([id])[0]?.outcome).toMatch(/after its source switch was checked/);
  });

  it.each(['ordinary', 'bulk switch'])('%s rebuild waiting for a slot judges the effective model and the latest durable check', async how => {
    const { w, id } = await owedWorld('queue-model', 'can', 'none');
    const queue = w.routes!.services.lifecycle.queue;
    queue.setAtOnce(1);
    const blocker = await seedRunningAgent(w, { id: 'blocker', slug: 'blocker', accountId: 'blockbot' });
    let release!: () => void;
    const wait = new Promise<void>(r => { release = r; });
    const provision = w.provider.provision.bind(w.provider);
    const rebuilds = vi.spyOn(w.provider, 'provision').mockImplementation(async spec => {
      if (spec.agentId === blocker) await wait;
      return provision(spec);
    });
    expect(queue.kickRebuild(blocker)).toBe(true);
    try {
      if (how === 'ordinary') expect(queue.kickRebuild(id)).toBe(true);
      else {
        const adopted = await send(w, 'POST', '/v1/ai-profiles/p2/adopt-agents', { apply: [id], rebuild: true });
        expect(adopted.json()).toMatchObject({ switched: 1, rebuilding: 1 });
        expect(JSON.parse(kept(w, id)!)).toMatchObject({ imageId: 'image-can' });
      }
      expect(queue.isQueued(id)).toBe(true);
      const model = await send(w, 'POST', `/v1/agents/${id}/model`, { model: OPUS55 });
      expect(model.statusCode).toBe(200);
      if (how === 'bulk switch') expect(kept(w, id)).toBe(keptByModel('can'));
      moveImage(w, 'cannot');
    } finally {
      release();
      await Promise.all([queue.inFlight(id), queue.inFlight(blocker)]);
    }
    expect(rebuilds.mock.calls.map(([s]) => s.agentId)).not.toContain(id);
    const op = w.store.listOperations([id]).find(o => o.kind === 'rebuild');
    expect(op?.status).toBe('failed');
    expect(op?.outcome).toMatch(how === 'ordinary' ? /needs OpenClaw/ : /changed after its model was checked/);
  });
});

it('rejects the model and image version in the rendered spec if the image moved after the preliminary check', async () => {
  const { w, id } = await owedWorld('render-version', 'can');
  expect((await send(w, 'POST', `/v1/agents/${id}/model`, { model: OPUS55 })).statusCode).toBe(200);
  moveAfterTheCheck(w);
  const provisions = vi.spyOn(w.provider, 'provision');
  const queue = w.routes!.services.lifecycle.queue;
  expect(queue.kickRebuild(id)).toBe(true);
  await queue.inFlight(id);
  expect(provisions).not.toHaveBeenCalled();
  expect(w.store.getAgent(id)?.state).toBe('RUNNING');
  expect(w.store.listOperations([id])[0]?.outcome).toMatch(/needs OpenClaw.*2026.9.6/);
});

it.each(['manager', 'ordinary'])('%s refuses a moved image before stopping, rotating credentials or setting memory mode', async kind => {
  const { w, id, ref } = await owedWorld('before-render-' + kind, 'can');
  w.store.setAgentModel(id, OPUS55);
  w.store.setAgentHold(id, 'judged-image', keptByModel('can'));
  w.store.setAgentEmbedMode(id, 'baked');
  if (kind === 'manager') {
    w.store.setAgentOps(id, true);
    w.store.setOpsToken(id, w.owner, 'original door');
  }
  const afterCheckpoint = vi.fn();
  const originalMode = w.store.getAgent(id)?.embedMode;
  moveAfterTheCheck(w);
  w.provider.imageEmbedEngine = 'none';
  const stop = vi.spyOn(w.provider, 'stop');
  const provision = vi.spyOn(w.provider, 'provision');
  const credentialsFor = vi.fn(async () => ({ baseUrl: 'http://embed.example.org', token: 'example', model: 'example' }));
  await rebuildAgent({ ...w, operations: quietOperations(w.store), opsDoor: fixtureOpsDoor(), checkpointMemory: true, checkpointTurn: { checkpointSlot: { release: afterCheckpoint } }, embedder: { credentialsFor } }, id);
  expect(stop).not.toHaveBeenCalled();
  expect(provision).not.toHaveBeenCalled();
  expect(credentialsFor).not.toHaveBeenCalled();
  expect(afterCheckpoint).not.toHaveBeenCalled();
  expect(w.store.getAgent(id)).toMatchObject({ runtimeRef: ref, state: 'RUNNING', embedMode: originalMode });
  expect((await w.provider.status(ref)).phase).toBe('running');
  if (kind === 'manager') expect(w.store.opsAgentForToken('original door')?.id).toBe(id);
});

it.each(['queued', 'direct'])('POST rejects a completed rebuild that reused the runtime name during the container check (%s)', async how => {
  const { w, id, ref } = await owedWorld('same-name', 'cannot', 'none');
  const info = w.provider.info.bind(w.provider);
  vi.spyOn(w.provider, 'info').mockImplementationOnce(async name => {
    const result = await info(name);
    if (how === 'queued') {
      const queue = w.routes!.services.lifecycle.queue;
      expect(queue.kickRebuild(id)).toBe(true);
      await queue.inFlight(id);
    } else await rebuildAgent({ ...w, operations: quietOperations(w.store), opsDoor: fixtureOpsDoor() }, id);
    w.provider.infoOverride.set(ref, { openclawVersion: '2026.9.6' });
    return result;
  });
  const r = await send(w, 'POST', `/v1/agents/${id}/model`, { model: OPUS55 });
  expect(w.store.getAgent(id)).toMatchObject({ state: 'RUNNING', runtimeRef: ref, appliedModel: SONNET });
  expect(r.statusCode).toBe(409);
  expect(w.store.getAgent(id)?.model).toBeUndefined();
});

it.each(['POST', 'PATCH', 'class'])('%s rereads the owed image identity before saving the model', async how => {
  const { w, id } = await owedWorld('model-image-moved', 'can');
  const cls = (await send(w, 'POST', '/v1/agent-classes', { name: 'Planners', model: OPUS55 })).json().class;
  moveAfterTheCheck(w);
  const r = how === 'class' ? await send(w, 'POST', `/v1/agents/${id}/class`, { classId: cls.id })
    : how === 'PATCH' ? await send(w, 'PATCH', `/v1/agents/${id}`, { model: OPUS55 })
    : await send(w, 'POST', `/v1/agents/${id}/model`, { model: OPUS55 });
  expect(r.statusCode).toBe(409);
  expect(kept(w, id)).toBeUndefined();
  expect(w.store.getAgent(id)?.model).toBeUndefined();
});

it('a source-only PATCH preserves the model written first during its cap update', async () => {
  const { w, id } = await owedWorld('pin-first', 'cannot');
  w.store.setAgentAIProfile(id, 'p1');
  w.store.setAIProfileModels('p1', [OPUS55]);
  vi.spyOn(w.provider, 'updateMemory').mockImplementationOnce(async () => {
    expect((await send(w, 'POST', `/v1/agents/${id}/model`, { model: OPUS55 })).statusCode).toBe(200);
  });
  const r = await send(w, 'PATCH', `/v1/agents/${id}`, { aiProfileId: 'p4', memoryCap: '2g' });
  expect(r.statusCode).toBe(409);
  expect(w.store.getAgent(id)).toMatchObject({ aiProfileId: 'p1', model: OPUS55 });
  expect(w.store.getAgent(id)?.memoryCap).toBeUndefined();
});

it('the queued writer retains a rebuild after the cron save clears its stamp after model commit', async () => {
  const { w, id, ref } = await owedWorld('queued-live', 'can', 'none');
  w.provider.infoOverride.set(ref, { openclawVersion: '2026.9.6' });
  let freeModel!: () => void, freeTrigger!: () => void;
  const modelGate = new Promise<void>(r => { freeModel = r; });
  const triggerGate = new Promise<void>(r => { freeTrigger = r; });
  let writing = false;
  onCommand(w.provider, async argv => {
    if (argv.includes('cron.triggers.enabled')) await triggerGate;
    if (argv[0] === 'models' && argv[2]?.includes(SONNET)) { writing = true; await modelGate; }
  });
  const first = send(w, 'POST', `/v1/agents/${id}/model`, { model: SONNET });
  await until('older live write', () => writing);
  const trigger = send(w, 'PATCH', `/v1/agents/${id}`, { cronTriggers: true });
  await until('trigger stamp', () => w.store.getAgent(id)?.rebuildOnStart);
  const second = send(w, 'POST', `/v1/agents/${id}/model`, { model: OPUS55 });
  try {
    await until('new model committed', () => w.store.getAgent(id)?.model === OPUS55);
    freeTrigger();
    await trigger;
    expect(w.store.getAgent(id)?.rebuildOnStart).toBeFalsy();
  } finally { freeTrigger(); freeModel(); }
  await first;
  expect((await second).json()).toMatchObject({ rebuild: true, live: false });
  expect(w.store.getAgent(id)?.rebuildOnStart).toBeTruthy();
  expect(w.provider.execLog.some(argv => argv[0] === 'models' && argv[2]?.includes(OPUS55))).toBe(false);
});

it('a compatible rebuild provisions the exact image ID it checked even if stop moves the tag', async () => {
  const { w, id } = await owedWorld('render-by-id', 'can');
  w.store.setAgentModel(id, OPUS55);
  const stop = w.provider.stop.bind(w.provider);
  vi.spyOn(w.provider, 'stop').mockImplementationOnce(async ref => { moveImage(w, 'cannot'); await stop(ref); });
  const queue = w.routes!.services.lifecycle.queue;
  expect(queue.kickRebuild(id)).toBe(true);
  await queue.inFlight(id);
  expect(w.provider.lastSpec).toMatchObject({ image: 'image-can', workspace: { configPatch: { model: OPUS55, openclawVersion: '2026.9.9' } } });
  expect(w.store.getAgent(id)?.state).toBe('RUNNING');
});

it('replaying an image-approved model after a trigger cleared its stamp owes the rebuild again', async () => {
  const { w, id, ref } = await owedWorld('restart-live', 'can', 'none');
  w.provider.infoOverride.set(ref, { openclawVersion: '2026.9.6' });
  w.store.setAgentModel(id, OPUS55, { apply: true });
  w.store.setAgentHold(id, 'judged-image', keptByModel('can'));
  const next = await crashWorld(w);
  closers.push(() => next.f.close());
  await next.routes!.resumeOperations();
  await until('the recovered model request to settle', () => !next.store.agentHold(id, 'model-apply'));
  expect(next.store.getAgent(id)?.rebuildOnStart).toBeTruthy();
  expect(next.store.getAgent(id)?.appliedModel).toBe(SONNET);
});

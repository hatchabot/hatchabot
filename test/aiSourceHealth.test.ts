import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { aiSourceHealth } from '../src/orchestrator/health/health.js';
import { sampleAgentUsage, summarizeSourceUsage } from '../src/orchestrator/usage/sourceUsage.js';
import { Store } from '../src/store/store.js';
import { seedRunningAgent, as, type World } from './support/world.js';
import { totalOf } from './helpers/usageFake.js';
import { worlds, world } from './helpers/trackedWorlds.js';

/**
 * AI-source health and history: the source a container runs is the one
 * judged, and each source keeps its own successes and calls when an agent
 * moves between sources. The data is made up.
 */

afterEach(async () => { vi.restoreAllMocks(); for (const w of worlds.splice(0)) await w.f.close(); });

const addSource = (w: World, id: string, name: string) => w.store.insertAIProfile({
  id, ownerId: w.owner, name, vendor: 'anthropic', kind: 'api_key', model: `model-${id}`, secretRef: `fixture/${id}`, createdAt: '2026-10-24T00:00:00.000Z',
});

describe('AI-source health reads the source the container runs (audit #052)', () => {
  it('a switch saved but not rebuilt: the running source and its refusal, not the saved one', async () => {
    const w = await world();
    const id = await seedRunningAgent(w, { name: 'Homework Helper' });
    addSource(w, 'p2', 'Next source');
    w.store.setAgentApplied(id, 'p1', 'model-p1');
    w.store.setAgentAIProfile(id, 'p2'); // saved, not rebuilt: the container still calls p1
    w.store.addLimitHit(id, 'p1', '2026-10-24T11:59:00.000Z', 'model-p1');
    const h = aiSourceHealth(w.store, w.store.getAgent(id)!);
    expect(h.name).toBe(w.store.getAIProfile('p1')!.name);
    expect(h).toMatchObject({ refusal: 'refused', refusingSince: '2026-10-24T11:59:00.000Z' });
    // Rebuilt onto p2: p2's (clean) record from then on.
    w.store.setAgentApplied(id, 'p2', 'model-p2');
    const after = aiSourceHealth(w.store, w.store.getAgent(id)!);
    expect(after.name).toBe('Next source');
    expect(after.refusal).toBeUndefined();
  });
});

describe('a source keeps its own successes after its agent leaves it (audit #053)', () => {
  const NOW = Date.parse('2026-10-24T12:00:00.000Z');
  const p1Of = (w: World) => summarizeSourceUsage(w.store, w.owner, NOW).find((p) => p.id === 'p1')!;

  it('saving the agent onto another source does not bring back the refusal its later success answered', async () => {
    const w = await world();
    const id = await seedRunningAgent(w);
    addSource(w, 'p2', 'Next source');
    w.store.addLimitHit(id, 'p1', '2026-10-24T11:50:00.000Z', 'model-p1');
    w.store.setUsageCursor(id, '2026-10-24T11:55:00.000Z', '2026-10-24T11:55:00.000Z', undefined, 'p1');
    expect(p1Of(w).status).toBe('ok');
    w.store.setAgentAIProfile(id, 'p2');
    expect(p1Of(w)).toMatchObject({ status: 'ok', lastOkAt: '2026-10-24T11:55:00.000Z' });
    // Rebuilt onto p2 too: still p1's success.
    w.store.setAgentApplied(id, 'p2', 'model-p2', '2026-10-24T11:56:00.000Z');
    expect(p1Of(w).status).toBe('ok');
  });

  it('a newer success on the new source does not erase the old source\'s own', async () => {
    const w = await world();
    const id = await seedRunningAgent(w);
    addSource(w, 'p2', 'Next source');
    w.store.addLimitHit(id, 'p1', '2026-10-24T11:50:00.000Z', 'model-p1');
    // p1 answered again in the 11:55 slot (the transcripts' count), then the agent moved to p2 and answered there.
    w.store.setModelCallOk(id, 'p1', new Map([['2026-10-24T11:55', 2]]), '2026-10-24T11:00', false);
    w.store.setAgentAIProfile(id, 'p2');
    w.store.setAgentApplied(id, 'p2', 'model-p2', '2026-10-24T11:57:00.000Z');
    w.store.setUsageCursor(id, '2026-10-24T11:58:00.000Z', '2026-10-24T11:58:00.000Z', undefined, 'p2');
    expect(p1Of(w).status).toBe('ok');
    // A success from before the refusal answers nothing.
    w.store.addLimitHit(id, 'p1', '2026-10-24T11:56:30.000Z', 'model-p1');
    expect(p1Of(w).status).toBe('limited');
  });

  it('a legacy success with no source recorded counts only for the agent\'s own source', async () => {
    const w = await world();
    const id = await seedRunningAgent(w);
    addSource(w, 'p2', 'Next source');
    w.store.setAgentAIProfile(id, 'p2');
    w.store.setAgentApplied(id, 'p2', 'model-p2');
    w.store.setUsageCursor(id, '2026-10-24T11:55:00.000Z', '2026-10-24T11:55:00.000Z'); // no source kept with it
    expect(w.store.lastOkOn(id, 'p2')).toBe('2026-10-24T11:55:00.000Z');
    expect(w.store.lastOkOn(id, 'p1', true)).toBeUndefined();
    expect(p1Of(w).lastOkAt).toBeUndefined();
  });
});

describe('every source change in the rewritten hour keeps its own calls (audit #056)', () => {
  it('p1 -> p2 -> p3 inside one hour: 3, 2 and 1 calls, nothing counted twice', async () => {
    const w = await world();
    const id = await seedRunningAgent(w);
    addSource(w, 'p2', 'Next source');
    addSource(w, 'p3', 'Third source');
    w.provider.modelCallLines = '';
    const deps = { store: w.store, providerFor: () => w.provider };
    const callSlots: Record<string, number> = { '2026-10-24T11:25:00.000Z': 3 };
    const sample = async (when: string) => {
      w.provider.usage.set('*', { ...totalOf(1000, 0, 6), callSlots: { ...callSlots } });
      await sampleAgentUsage(deps, w.store.getAgent(id)!, Date.parse(when));
    };
    const counts = () => ['p1', 'p2', 'p3'].map((p) => w.store.modelCallSlotsFor(p, '2026-10-24T11').reduce((n, r) => n + r.ok, 0));
    w.store.setAgentApplied(id, 'p1', 'model-p1', '2026-10-24T11:00:00.000Z');
    await sample('2026-10-24T11:30:00.000Z');
    w.store.setAgentAIProfile(id, 'p2'); w.store.setAgentApplied(id, 'p2', 'model-p2', '2026-10-24T11:35:00.000Z');
    callSlots['2026-10-24T11:40:00.000Z'] = 2;
    await sample('2026-10-24T11:42:00.000Z');
    expect(counts()).toEqual([3, 2, 0]);
    w.store.setAgentAIProfile(id, 'p3'); w.store.setAgentApplied(id, 'p3', 'model-p3', '2026-10-24T11:45:00.000Z');
    callSlots['2026-10-24T11:50:00.000Z'] = 1;
    await sample('2026-10-24T11:52:00.000Z');
    expect(counts()).toEqual([3, 2, 1]);
    // Read again a little later: the same counts, and back on p1 nothing moves either.
    w.store.setAgentAIProfile(id, 'p1'); w.store.setAgentApplied(id, 'p1', 'model-p1', '2026-10-24T11:55:00.000Z');
    await sample('2026-10-24T11:58:00.000Z');
    expect(counts()).toEqual([3, 2, 1]);
    expect(w.store.appliedSourceChanges(id).map((c) => `${c.from}>${c.to}`)).toEqual(['p1>p2', 'p2>p3', 'p3>p1']);
  });

  it('the one change an older database kept becomes the first of the history', async () => {
    const w = await world();
    const id = await seedRunningAgent(w);
    addSource(w, 'p2', 'Next source');
    const db = (w.store as unknown as { db: Database.Database }).db;
    db.prepare(`UPDATE agents SET applied_profile_id = 'p2', applied_profile_prev = 'p1', applied_profile_at = '2026-10-24T11:35:00.000Z' WHERE id = ?`).run(id);
    db.prepare(`DELETE FROM store_migrations WHERE name = '2026-10-25-applied-source-changes'`).run();
    const again = new Store(db);
    expect(again.appliedSourceChanges(id)).toEqual([{ at: '2026-10-24T11:35:00.000Z', from: 'p1', to: 'p2' }]);
    // Older than the usage the history keeps: pruned with it.
    again.pruneSourceUsage('2026-10-25T00:00:00.000Z');
    expect(again.appliedSourceChanges(id)).toEqual([]);
  });
});

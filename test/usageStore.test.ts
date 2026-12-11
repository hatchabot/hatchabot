import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { describe, expect, expectTypeOf, it, onTestFinished } from 'vitest';
import type { Agent } from '../src/domain/types.js';
import { Store } from '../src/store/store.js';
import { runUsageAlerts, type UsageAlertRules } from '../src/orchestrator/usage/usageAlerts.js';
import type { UsageStore } from '../src/store/usageStore.js';
import { fresh } from './helpers/oneAgentStore.js';

const day = '2026-10-02';
const at = day + 'T12:00:00.000Z';
const practice = {
  agentId: 'a1', run: 'first', model: 'sample', at, day, skill: 'writing', status: 'completed',
  calls: 1, input: 8, output: 2, cacheRead: 0, cacheWrite: 0, usd: 1, unpricedTokens: 0,
};

describe('usage storage', () => {
  it('a failed cursor update rolls the slot and hour counts back to the previous reading', () => {
    const store = fresh();
    const hour = at.slice(0, 13);
    const first = hour + ':00', next = hour + ':05';
    store.setModelCallOk('a1', 'p1', new Map([[first, 3]]), first, true);
    store.rawDb().exec(`CREATE TEMP TRIGGER fail_cursor BEFORE UPDATE ON usage_calls_through
      BEGIN SELECT RAISE(ABORT, 'cursor failed'); END`);

    expect(() => store.setModelCallOk('a1', 'p1', new Map([[next, 7]]), first, false)).toThrow('cursor failed');
    expect(store.modelCallSlotsFor('p1', hour)).toMatchObject([{ slot: first, ok: 3 }]);
    expect(store.modelCallHoursFor('p1', hour)).toMatchObject([{ hour, ok: 3 }]);
    expect(store.callsThrough('a1')).toBe(first);
  });

  it('a caller can commit its hold after a failed practice run rolls back to its savepoint', () => {
    const store = fresh();
    store.rawDb().exec(`CREATE TEMP TRIGGER fail_second BEFORE INSERT ON practice_usage
      WHEN NEW.model = 'second' BEGIN SELECT RAISE(ABORT, 'second model failed'); END`);
    const writeBoth = () => store.addPracticeUsage([practice, { ...practice, model: 'second' }]);
    expect(writeBoth).toThrow('second model failed');
    expect(store.practiceUsageFor(['a1'])).toEqual([]);

    store.transact(() => {
      expect(writeBoth).toThrow('second model failed');
      store.setAgentHold('a1', 'docs-sync', 'owed');
    });
    expect(store.agentHold('a1', 'docs-sync')).toBe('owed');
    expect(store.practiceUsageFor(['a1'])).toEqual([]);
  });

  it('usage writes and other features roll back together in a Store transaction', () => {
    const store = fresh();
    expect(() => store.transact(() => {
      store.usage.addPracticeUsage([practice]);
      store.setAgentHold('a1', 'docs-sync', 'owed');
      expect(store.costBetween(day, day).get('a1')).toBe(1);
      throw new Error('cancel both');
    })).toThrow('cancel both');
    expect(store.agentHold('a1', 'docs-sync')).toBeUndefined();
    expect(store.costBetween(day, day).size).toBe(0);
  });

  it('a snapshot is visible at return and stale readings and backfills cannot replace it', () => {
    const store = fresh();
    const snapshot = { day, totalTokens: 20, byBilling: { api: 20 } };
    expect(store.usage.upsertUsageSnapshot('owner', snapshot)).toBeUndefined();
    store.upsertUsageSnapshot('owner', { day, totalTokens: 10, byBilling: { api: 10 } });
    store.addUsageSnapshotIfMissing('owner', { day, totalTokens: 40, byBilling: { api: 40 } });
    expect(store.listUsageSnapshots('owner')).toMatchObject([snapshot]);
    store.upsertUsageSnapshot('owner', { ...snapshot, totalTokens: 30 });
    expect(store.listUsageSnapshots('owner')[0]?.totalTokens).toBe(30);
  });

  it('a missing day is backfilled before return and a later live reading survives the next turn', async () => {
    const store = fresh();
    const backfill = { day, totalTokens: 10, byBilling: { api: 10 } };
    const live = { day, totalTokens: 40, byBilling: { api: 40 } };
    store.addUsageSnapshotIfMissing('owner', backfill);
    expect(store.listUsageSnapshots('owner')).toMatchObject([backfill]);
    store.upsertUsageSnapshot('owner', live);
    await setImmediate();
    expect(store.listUsageSnapshots('owner')).toMatchObject([live]);
  });

  it('after restart a deleted child retains its billing history and its parent can recover the merge', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-usage-restart-'));
    const path = join(dir, 'store.sqlite');
    const store = fresh(path);
    let db = store.rawDb();
    onTestFinished(() => {
      if (db.open) db.close();
      rmSync(dir, { recursive: true, force: true });
    });
    store.insertAgent({ ...store.getAgent('a1')!, id: 'parent', slug: 'parent' });
    store.setUsageCursor('a1', at);
    store.setUsageCursor('parent', at);
    store.addTokenSample('a1', 'p1', at, 100);
    store.addPracticeUsage([practice]);
    store.setCostDays('a1', new Map([[day, 2]]));
    store.insertProposal({ id: 'edit', masterAgentId: 'parent', childAgentId: 'a1', childName: 'Child', text: 'Keep a copy.' });
    expect(store.resolveProposal('parent', 'edit', 'merging')).toBe(true);

    store.setAgentState('a1', 'DELETING');
    store.scrubAgentResidue('a1');
    store.setAgentState('a1', 'DELETED');

    db.close();
    db = new Database(path);
    const reopened = new Store(db);
    expect(reopened.usageCursor('a1')).toBeUndefined();
    expect(reopened.usageCursor('parent')?.lastTs).toBe(at);
    expect(reopened.latestTokenTotal('a1')).toBe(100);
    expect(reopened.costBetween(day, day).get('a1')).toBe(3);
    expect(reopened.reopenInterruptedMerges()).toBe(1);
    expect(reopened.listProposals('parent')).toMatchObject([{ id: 'edit', text: 'Keep a copy.' }]);
  });

  it('spike alerts can use exactly seven usage methods and the declared callbacks', () => {
    type AlertMethod = 'firstTokenSample' | 'tokenDeltas' | 'listTokenIncidents' | 'getTokenIncident'
      | 'usageAlertsSince' | 'markUsageAlertTold' | 'addUsageAlert';
    interface ExpectedDeps {
      store: Pick<UsageStore, AlertMethod>;
      listActiveAgents(): readonly Agent[];
      tell(ownerId: string, agent: Agent, text: string): Promise<boolean>;
      rules?: UsageAlertRules;
      log?(event: string, detail: Record<string, unknown>): void;
    }
    type ActualDeps = Parameters<typeof runUsageAlerts>[0];
    expectTypeOf<keyof ActualDeps['store']>().toEqualTypeOf<AlertMethod>();
    expectTypeOf<ActualDeps>().toEqualTypeOf<ExpectedDeps>();
  });
});

import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Agent, AIProfile } from '../src/domain/types.js';
import type { ModelApplied } from '../src/domain/sourceRules.js';
import type { RuntimeRead } from '../src/domain/modelOptions.js';
import type { RuntimeProvider } from '../src/providers/provider.js';
import type { createAiSources } from '../src/orchestrator/sources/aiSources.js';
import { createSourceChanges } from '../src/orchestrator/sources/sourceChanges.js';
import type { AiSourceStore } from '../src/store/aiSourceStore.js';
import { Store } from '../src/store/store.js';
import { expect, expectTypeOf, it, onTestFinished, vi } from 'vitest';
import { testWorld } from './helpers/testWorld.js';
import { fresh } from './helpers/oneAgentStore.js';

it('a failed default or management pick retains the previous choice', () => {
  const store = fresh();
  onTestFinished(() => { store.rawDb().close(); });
  const owner = store.getAIProfile('p1')!.ownerId;
  store.setAIProfileDefault('p1');
  store.setAIProfileMgmtLlm(owner, 'p1');
  expect(() => store.setAIProfileDefault('missing')).toThrow('No AI profile');
  expect(store.getAIProfile('p1')!.defaultSource).toBe(true);
  expect(() => store.setAIProfileMgmtLlm(owner, 'missing')).toThrow('No AI profile');
  expect(store.getAIProfile('p1')!.mgmtLlm).toBe(true);
});

it('deletion and its billing record roll back together if detaching a class fails', () => {
  const store = fresh();
  const db = store.rawDb();
  onTestFinished(() => { db.close(); });
  const profile = store.getAIProfile('p1')!;
  store.upsertAgentClass({ id: 'class', name: 'Class', ownerId: profile.ownerId, aiProfileId: profile.id });
  db.exec(`CREATE TEMP TRIGGER keep_source BEFORE UPDATE OF ai_profile_id ON agent_classes
    BEGIN SELECT RAISE(ABORT, 'keep source'); END`);
  store.transact(() => {
    expect(() => store.deleteAIProfile(profile.id)).toThrow('keep source');
    store.setAgentHold('a1', 'docs-sync', 'owed');
  });
  expect(store.getAIProfile(profile.id)).toEqual(profile);
  expect(store.formerAIProfile(profile.id)).toBeUndefined();
  expect(store.getAgentClass('class')!.aiProfileId).toBe(profile.id);
  expect(store.agentHold('a1', 'docs-sync')).toBe('owed');

  db.exec(`DROP TRIGGER keep_source;
    CREATE TEMP TRIGGER keep_billing BEFORE INSERT ON ai_profile_tombstones
    BEGIN SELECT RAISE(ABORT, 'keep billing'); END`);
  expect(() => store.deleteAIProfile(profile.id)).toThrow('keep billing');
  expect(store.getAIProfile(profile.id)).toEqual(profile);
  expect(store.getAgentClass('class')!.aiProfileId).toBe(profile.id);
  expect(store.formerAIProfile(profile.id)).toBeUndefined();
  db.exec('DROP TRIGGER keep_billing');
  store.deleteAIProfile(profile.id);
  expect(store.getAIProfile(profile.id)).toBeUndefined();
  expect(store.formerAIProfile(profile.id)).toMatchObject({ name: profile.name, model: profile.model });
  expect(store.getAgentClass('class')!.aiProfileId).toBeUndefined();
});

function twoConnections() {
  const dir = mkdtempSync(join(tmpdir(), 'hb-source-order-'));
  const path = join(dir, 'store.sqlite');
  const store = fresh(path);
  const db = store.rawDb();
  db.pragma('journal_mode = WAL');
  const other = new Database(path);
  onTestFinished(() => { other.close(); db.close(); rmSync(dir, { recursive: true, force: true }); });
  return { store, other };
}

it('reordering cannot swap with a neighbour unshared after the visibility check', () => {
  const { store, other } = twoConnections();
  const profile = store.getAIProfile('p1')!;
  store.insertAIProfile({ ...profile, id: 'neighbour', ownerId: 'another-owner', shared: true });
  const order = () => other.prepare('SELECT id, sort_order FROM ai_profiles ORDER BY sort_order').all();
  const before = order();
  const visible = store.listAIProfiles.bind(store);
  const check = vi.spyOn(store, 'listAIProfiles').mockImplementationOnce(owner => {
    const list = visible(owner);
    other.prepare('UPDATE ai_profiles SET shared = 0 WHERE id = ?').run('neighbour');
    return list;
  });
  try {
    expect(() => store.moveAIProfile(profile.ownerId, profile.id, 'down')).toThrow(/database is locked/);
  } finally { check.mockRestore(); }
  expect(order()).toEqual(before);
  expect(store.moveAIProfile(profile.ownerId, profile.id, 'down')).toBe(false);
});

it.each(['ai_profile_id', 'applied_profile_id'])('delete rechecks %s under the writer lock', async column => {
  const { store, other } = twoConnections();
  const { f, register, secrets } = testWorld({ store });
  await register();
  const profile = { ...store.getAIProfile('p1')!, id: 'spare', secretRef: 'ai/spare' };
  store.insertAIProfile(profile);
  await secrets.put(profile.secretRef, 'fixture value');
  const list = store.listAllActiveAgents.bind(store);
  const check = vi.spyOn(store, 'listAllActiveAgents')
    .mockImplementationOnce(() => {
      const before = list();
      other.prepare(`UPDATE agents SET ${column} = ? WHERE id = 'a1'`).run(profile.id);
      return before;
    })
    .mockImplementationOnce(() => {
      // Even a writer that starts just before this second read has to wait.
      other.pragma('busy_timeout = 0');
      expect(() => other.exec('BEGIN IMMEDIATE')).toThrow(/locked/);
      return list();
    });
  try {
    const response = await f.inject({ method: 'DELETE', url: '/v1/ai-profiles/spare',
      headers: { 'x-hatchabot-owner': profile.ownerId } });
    expect(response.statusCode).toBe(409);
    expect(response.json().error).toMatch(/in use/i);
    expect(check).toHaveBeenCalledTimes(2);
    expect(store.getAIProfile(profile.id)).toMatchObject({ secretRef: profile.secretRef });
    expect(await secrets.get(profile.secretRef)).toBe('fixture value');
    expect(store.formerAIProfile(profile.id)).toBeUndefined();
  } finally { check.mockRestore(); await f.close(); }
});

it('PATCH locks out an unrelated Activity writer before reading followers', async () => {
  const { store, other } = twoConnections();
  const { f, register } = testWorld({ store });
  await register();
  const profile = store.getAIProfile('p1')!;
  other.pragma('busy_timeout = 0');
  const activity = other.prepare("INSERT INTO agent_events (agent_id, at, event, detail) VALUES ('a1', 'now', 'fixture', '{}')");
  const list = store.listAllActiveAgents.bind(store);
  let competingError: unknown;
  const check = vi.spyOn(store, 'listAllActiveAgents').mockImplementationOnce(() => {
    const followers = list();
    try { activity.run(); } catch (err) { competingError = err; }
    return followers;
  });
  try {
    const response = await f.inject({ method: 'PATCH', url: '/v1/ai-profiles/p1',
      headers: { 'x-hatchabot-owner': profile.ownerId }, payload: { model: 'updated' } });
    expect(response.statusCode, response.body).toBe(200);
    expect(competingError).toMatchObject({ code: 'SQLITE_BUSY' });
    expect(store.getAIProfile('p1')!.model).toBe('updated');
    expect(activity.run().changes).toBe(1);
  } finally { check.mockRestore(); await f.close(); }
});

it('a throwing post-commit effect is reported and the committed pin advances its generation', () => {
  const { store, other } = twoConnections();
  const before = store.modelGeneration('a1');
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => { warn.mockRestore(); });
  const failure = new Error('fixture effect failed');
  const result = store.transact(() => {
    store.afterCommit(() => { throw failure; });
    store.setAgentModel('a1', 'kept');
    return 'saved';
  });
  expect(result).toBe('saved');
  expect(other.prepare("SELECT model FROM agents WHERE id = 'a1'").pluck().get()).toBe('kept');
  expect(store.modelGeneration('a1')).toBe(before + 1);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('post-commit'), failure);
});

// HB-1709: the revision is a column written with the model, so another
// connection sees it once the write commits, and a rolled-back write takes it back.
it('writes the model revision with the model and takes it back with a rolled-back savepoint', () => {
  const { store, other } = twoConnections();
  const before = store.modelGeneration('a1');
  const revisionOnDisk = () => other.prepare("SELECT model_revision FROM agents WHERE id = 'a1'").pluck().get();
  store.transact(() => {
    store.setAgentModel('a1', 'kept');
    expect(() => store.transact(() => {
      store.clearStaleAgentModels('p1', []);
      throw new Error('cancel sweep');
    })).toThrow('cancel sweep');
    expect(store.getAgent('a1')!.model).toBe('kept');
    expect(store.modelGeneration('a1')).toBe(before + 1);
    expect(revisionOnDisk()).toBe(before);
    expect(other.prepare("SELECT model FROM agents WHERE id = 'a1'").pluck().get()).toBeNull();
  });
  expect(store.modelGeneration('a1')).toBe(before + 1);
  expect(revisionOnDisk()).toBe(before + 1);
  expect(other.prepare("SELECT model FROM agents WHERE id = 'a1'").pluck().get()).toBe('kept');
  // Hatchabot's own write (the budget's) leaves it; another connection's owner write advances it here too.
  store.setAgentModel('a1', 'budget', { hatchabot: true });
  expect(store.modelGeneration('a1')).toBe(before + 1);
  other.prepare("UPDATE agents SET model = 'kept', model_revision = model_revision + 1 WHERE id = 'a1'").run();
  expect(store.modelGeneration('a1')).toBe(before + 2);
});

it('refuses a foreign management pick and keeps each owner’s selection', () => {
  const store = fresh();
  onTestFinished(() => { store.rawDb().close(); });
  const profile = store.getAIProfile('p1')!;
  store.insertAIProfile({ ...profile, id: 'foreign', ownerId: 'other' });
  store.setAIProfileMgmtLlm(profile.ownerId, profile.id);
  store.setAIProfileMgmtLlm('other', 'foreign');
  expect(() => store.setAIProfileMgmtLlm(profile.ownerId, 'foreign')).toThrow('No AI profile');
  expect(store.getAIProfile(profile.id)!.mgmtLlm).toBe(true);
  expect(store.getAIProfile('foreign')!.mgmtLlm).toBe(true);
});

it.each(['default promotion', 'neighbour swap'])('keeps both flags and sort keys after a failed %s', failure => {
  const { store, other } = twoConnections();
  const profile = store.getAIProfile('p1')!;
  store.insertAIProfile({ ...profile, id: 'second' });
  store.setAIProfileDefault(profile.id);
  const rows = () => other.prepare('SELECT id, default_source, sort_order FROM ai_profiles ORDER BY id').all();
  const before = rows();
  store.rawDb().exec(`CREATE TEMP TRIGGER keep_order BEFORE UPDATE OF sort_order ON ai_profiles
    WHEN OLD.id = 'second' BEGIN SELECT RAISE(ABORT, 'keep order'); END`);
  expect(() => failure === 'default promotion' ? store.setAIProfileDefault('second')
    : store.moveAIProfile(profile.ownerId, profile.id, 'down')).toThrow('keep order');
  expect(rows()).toEqual(before);
});

it('a stale deselection leaves the current management and household picks in place', () => {
  const { store, other } = twoConnections();
  const owner = store.getAIProfile('p1')!.ownerId;
  store.setAIProfileMgmtLlm(owner, 'p1');
  store.setAIProfileDefault('p1');
  const stale = store.getAIProfile('p1')!;
  store.insertAIProfile({ ...stale, id: 'second' });
  other.transaction(() => {
    other.exec("UPDATE ai_profiles SET mgmt_llm = 0, default_source = 0");
    other.exec("UPDATE ai_profiles SET mgmt_llm = 1, default_source = 1 WHERE id = 'second'");
  })();
  const changes = createSourceChanges({ store, keys: { put: vi.fn(), delete: vi.fn() }, pushModelList: vi.fn() });
  changes.edit(stale, { mgmtLlm: false, defaultSource: false }, owner, () => {});
  expect(store.getAIProfile('second')).toMatchObject({ mgmtLlm: true, defaultSource: true });
  changes.edit(store.getAIProfile('second')!, { mgmtLlm: false }, 'another-owner', () => {});
  expect(store.getAIProfile('second')!.mgmtLlm).toBe(true);
  changes.edit(store.getAIProfile('second')!, { defaultSource: false }, owner, () => {});
  expect(store.getAIProfile('second')!.defaultSource).toBe(false);
});

it('pushes the edited menu only when the enclosing transaction commits', () => {
  const { store, other } = twoConnections();
  const profile = store.getAIProfile('p1')!;
  const menus: unknown[] = [];
  const changes = createSourceChanges({ store, keys: { put: vi.fn(), delete: vi.fn() },
    pushModelList: async () => { menus.push(other.prepare('SELECT models FROM ai_profiles WHERE id = ?').pluck().get(profile.id)); } });
  const edit = () => changes.edit(profile, { models: ['new'] }, profile.ownerId, () => {});
  expect(() => store.transact(() => { edit(); throw new Error('cancel'); })).toThrow('cancel');
  expect(menus).toEqual([]);
  store.transact(() => { edit(); expect(menus).toEqual([]); });
  expect(menus).toEqual([JSON.stringify(['new'])]);
});

it('has no local keys to sweep when the install uses a different secrets store', () => {
  const db = new Database(':memory:');
  try { expect(new Store(db).aiSources.sweepOrphanKeys()).toEqual([]); }
  finally { db.close(); }
});

interface SourceWrites {
  insertAIProfile(profile: AIProfile): void;
  setAIProfileShared(id: string, shared: boolean): void;
  setAIProfileMgmtLlm(ownerId: string, profileId: string | null, selected?: boolean): void;
  setAIProfileDefault(profileId: string | null, selected?: boolean): void;
  moveAIProfile(ownerId: string, id: string, direction: 'up' | 'down'): boolean;
  setAIProfileModel(id: string, model: string): void;
  deleteAIProfile(id: string): void;
  setAIProfileModels(id: string, models: string[] | undefined): void;
}
type KeptLimits = { memoryPending?: string; why?: string };

it('the source services receive exactly their own writes and supporting operations', () => {
  expectTypeOf<AiSourceStore['sweepOrphanKeys']>().toEqualTypeOf<() => string[]>();
  expectTypeOf<keyof AiSourceStore>().toEqualTypeOf<keyof SourceWrites | 'sweepOrphanKeys'>();
  expectTypeOf<Pick<AiSourceStore, keyof SourceWrites>>().toEqualTypeOf<SourceWrites>();
  expectTypeOf<Pick<Store, keyof SourceWrites>>().toEqualTypeOf<SourceWrites>();
  expectTypeOf<Parameters<typeof createSourceChanges>[0]>().toEqualTypeOf<{
    store: Pick<Store, 'transact' | 'afterCommit' | 'getAgent' | 'getAIProfile' | 'listAllActiveAgents' | 'clearStaleAgentModels' | 'listAIProfiles' | 'listAllAIProfiles'>
      & { aiSources: SourceWrites };
    keys: { putSync?(ref: string, value: string): void; put(ref: string, value: string): Promise<void>; delete(ref: string): Promise<void> };
    pushModelList: (profileId: string) => Promise<void>;
  }>();
  expectTypeOf<Parameters<typeof createAiSources>[0]>().toEqualTypeOf<{
    store: Pick<Store, 'isMachineOwner' | 'getAgent' | 'getHost' | 'activeOperationFor' | 'transact' | 'afterCommit' | 'setAgentAIProfile' | 'setAgentModel'
      | 'listAgents' | 'modelGeneration' | 'listAllActiveAgents' | 'getAIProfile' | 'clearStaleAgentModels' | 'listOperations' | 'setAgentHold' | 'clearAgentHold'>
      & { aiSources: Pick<SourceWrites, 'setAIProfileModel' | 'setAIProfileModels'> };
    trace?: (agentId?: string) => (event: string, detail: Record<string, unknown>) => void;
    secretOf: (ref: string) => Promise<string>;
    providerFor: (hostId: string) => RuntimeProvider;
    agentGone: (id: string) => boolean;
    models: {
      sourceSwitchRuntime(a: Agent, target: AIProfile, image?: string | null): Promise<{ dropPin?: boolean; problem?: string; unanswered?: true; read?: RuntimeRead }>;
      subscriptionRuntimeCheck(agent: Agent, profile: AIProfile, model: string | null | undefined, rebuildOn?: string | null, runs?: string): Promise<{ problem?: string; read?: RuntimeRead }>;
      applyModelToRuntime(agentId: string): Promise<ModelApplied>;
      askToApply(agentId: string): void;
      pushModelList(profileId: string): Promise<void>;
    };
    detachClassIfDrifted: (agentId: string) => { detached: boolean | 'pending'; limits?: Promise<KeptLimits> };
    withSourceHold: <T>(id: string | undefined, fn: () => Promise<T>) => Promise<T>;
    kickRebuild: (agentId: string, opts: { checkpoint: boolean; recoverOn?: string; judgedImage?: { image: string | null; imageId?: string } }) => boolean;
    oweRebuild: (agentId: string) => unknown;
    recoverAfterRebuild: (agentId: string) => void;
  }>();
});

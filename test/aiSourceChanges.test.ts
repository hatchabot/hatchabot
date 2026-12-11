import { LocalSecretStore } from '../src/secrets/localSecretStore.js';
import { createSourceChanges } from '../src/orchestrator/sources/sourceChanges.js';
import { sourceDatabase } from './helpers/sourceDatabase.js';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { fresh } from './helpers/oneAgentStore.js';
import * as compaction from '../src/orchestrator/memory/compaction.js';
import { MemSecrets, testWorld } from './helpers/testWorld.js';

/**
 * What an AI source's own changes write (HB-1621), pinned on the routes
 * before they became operations of the AI sources service
 * (src/orchestrator/sources/): a source added with its key, the management
 * assistant's flag taken off, and a source deleted with its key.
 */

const H = { 'x-hatchabot-owner': 'user-owner' };
// Made up here: shaped like no real key.
const KEY = ['made', 'up', 'key'].join('-');

async function world() {
  const { store, secrets, f, register } = testWorld();
  await register();
  return { store, secrets, f };
}

describe('an AI source: what each change writes', () => {
  it.each(['ai_profiles', 'secrets'])('keeps neither key nor profile when the %s insert fails', async table => {
    const { store } = sourceDatabase();
    const db = store.rawDb();
    const keys = new LocalSecretStore(db, Buffer.alloc(32, 7));
    const changes = createSourceChanges({ store, keys, pushModelList: vi.fn() });
    db.exec(`CREATE TEMP TRIGGER refuse_insert BEFORE INSERT ON ${table}
      BEGIN SELECT RAISE(ABORT, 'insert failed'); END`);
    await expect(changes.add('owner', { name: 'Cloud', vendor: 'openai', kind: 'api_key', model: 'm' }, KEY))
      .rejects.toThrow('insert failed');
    expect(db.prepare('SELECT ref FROM secrets').all()).toEqual([]);
    expect(store.listAllAIProfiles()).toEqual([]);
  });

  it('keeps the local key and profile together across a competing sweep during Add', async () => {
    const { store, open } = sourceDatabase();
    const keys = new LocalSecretStore(store.rawDb(), Buffer.alloc(32, 7));
    const changes = createSourceChanges({ store, keys, pushModelList: vi.fn() });
    const other = open();
    const insert = store.aiSources.insertAIProfile.bind(store.aiSources);
    let blocked = false;
    vi.spyOn(store.aiSources, 'insertAIProfile').mockImplementationOnce(profile => {
      try { other.aiSources.sweepOrphanKeys(); }
      catch (err) { expect(err).toMatchObject({ code: 'SQLITE_BUSY' }); blocked = true; }
      insert(profile);
    });
    const source = await changes.add('owner', { name: 'Cloud', vendor: 'openai', kind: 'api_key', model: 'm' }, KEY);
    expect(blocked).toBe(true);
    expect(other.getAIProfile(source.id)?.secretRef).toBe(source.secretRef);
    await expect(keys.get(source.secretRef!)).resolves.toBe(KEY);
  });

  it('retains the transferred source and its key when the previous owner removes it', async () => {
    const { store, open } = sourceDatabase();
    const keys = new LocalSecretStore(store.rawDb(), Buffer.alloc(32, 7));
    const changes = createSourceChanges({ store, keys, pushModelList: vi.fn() });
    const source = await changes.add('first', { name: 'Cloud', vendor: 'openai', kind: 'api_key', model: 'm' }, KEY);
    const handover = open().rawDb().prepare('UPDATE ai_profiles SET owner_id = ? WHERE id = ?');
    const transact = store.transact.bind(store);
    vi.spyOn(store, 'transact').mockImplementationOnce((work, mode) => {
      handover.run('next', source.id);
      return transact(work, mode);
    });
    expect(await changes.remove(source)).toBe(false);
    expect(store.getAIProfile(source.id)?.ownerId).toBe('next');
    await expect(keys.get(source.secretRef!)).resolves.toBe(KEY);
  });

  it('a rolled-back deletion keeps the source key', async () => {
    const { store } = sourceDatabase();
    const keys = new MemSecrets();
    const changes = createSourceChanges({ store, keys, pushModelList: vi.fn() });
    const source = await changes.add('owner', { name: 'Cloud', vendor: 'openai', kind: 'api_key', model: 'm' }, KEY);
    let removal: Promise<boolean> | undefined;
    expect(() => store.transact(() => {
      removal = changes.remove(source);
      throw new Error('cancel deletion');
    }, 'immediate')).toThrow('cancel deletion');
    await removal;
    expect(store.getAIProfile(source.id)).toBeDefined();
    await expect(keys.get(source.secretRef!)).resolves.toBe(KEY);
  });

  it('deleting one source keeps a credential another source still references', async () => {
    const { store } = sourceDatabase();
    const keys = new LocalSecretStore(store.rawDb(), Buffer.alloc(32, 7));
    const changes = createSourceChanges({ store, keys, pushModelList: vi.fn() });
    const source = await changes.add('owner', { name: 'Cloud', vendor: 'openai', kind: 'api_key', model: 'm' }, KEY);
    const removal = store.transact(() => {
      const pending = changes.remove(source);
      store.insertAIProfile({ ...source, id: 'another-source', ownerId: 'another-owner' });
      return { pending };
    }, 'immediate');
    expect(await removal.pending).toBe(true);
    expect(store.getAIProfile(source.id)).toBeUndefined();
    await expect(keys.get(store.getAIProfile('another-source')!.secretRef!)).resolves.toBe(KEY);
  });

  it('added with an API key: the row, and the key under its own name, never answered', async () => {
    const { store, secrets, f } = await world();
    try {
      const res = await f.inject({ method: 'POST', url: '/v1/ai-profiles', headers: H, payload: { kind: 'api_key', name: 'Household key', vendor: 'openai', model: 'gpt-5', apiKey: KEY } });
      expect(res.statusCode).toBe(201);
      const id = res.json().id as string;
      expect(res.json()).not.toHaveProperty('secretRef');
      expect(JSON.stringify(res.json())).not.toContain(KEY);
      expect(store.getAIProfile(id)).toMatchObject({ ownerId: 'user-owner', name: 'Household key', vendor: 'openai', kind: 'api_key', model: 'gpt-5', secretRef: `ai-profile/${id}` });
      expect(secrets.map.get(`ai-profile/${id}`)).toBe(KEY);
    } finally { await f.close(); }
  });

  it('a PATCH that cannot save the menu also rolls back its default model', async () => {
    const { store, f } = await world();
    try {
      const source = await f.inject({ method: 'POST', url: '/v1/ai-profiles', headers: H,
        payload: { kind: 'api_key', name: 'Household key', vendor: 'openai', model: 'original', apiKey: KEY } });
      const id = source.json().id;
      const before = store.getAIProfile(id);
      store.rawDb().exec(`CREATE TEMP TRIGGER keep_menu BEFORE UPDATE OF models ON ai_profiles
        BEGIN SELECT RAISE(ABORT, 'keep menu'); END`);
      const response = await f.inject({ method: 'PATCH', url: `/v1/ai-profiles/${id}`, headers: H,
        payload: { model: 'updated', models: ['extra'] } });
      expect(response.statusCode).toBe(500);
      expect(store.getAIProfile(id)).toEqual(before);
    } finally { await f.close(); }
  });

  it('a ledger rollback during PATCH keeps a private source private', async () => {
    const store = fresh();
    const { f, register } = testWorld({ store });
    await register();
    onTestFinished(async () => { await f.close(); store.rawDb().close(); });
    const profile = store.getAIProfile('p1')!;
    store.rawDb().exec(`CREATE TEMP TRIGGER refuse_ledger BEFORE INSERT ON model_changes
      BEGIN SELECT RAISE(ROLLBACK, 'ledger unavailable'); END`);
    const response = await f.inject({ method: 'PATCH', url: '/v1/ai-profiles/p1',
      headers: { 'x-hatchabot-owner': profile.ownerId }, payload: { model: 'updated', shared: true } });
    expect(response.statusCode).toBe(500);
    expect(response.json().message).toContain('ledger unavailable');
    expect(store.getAIProfile('p1')).toEqual(profile);
  });

  it('PATCH dispatches the model notification and context-cap sync only after commit', async () => {
    const store = fresh();
    const { f, register } = testWorld({ store });
    const sync = vi.spyOn(compaction, 'syncContextCap').mockResolvedValue('applied');
    const log = vi.spyOn(f.log, 'info');
    const notifications = () => ({
      modelChanges: log.mock.calls.filter(([, event]) => event === 'model.changed').length,
      capSyncs: sync.mock.calls.length,
    });
    onTestFinished(async () => { sync.mockRestore(); log.mockRestore(); await f.close(); store.rawDb().close(); });
    await register();
    store.setAgentRuntimeRef('a1', 'mock://kitchen');
    store.setContextCap('a1', 120_000, 'now');
    const profile = store.getAIProfile('p1')!;
    const edit = () => f.inject({ method: 'PATCH', url: '/v1/ai-profiles/p1',
      headers: { 'x-hatchabot-owner': profile.ownerId }, payload: { model: 'updated', shared: true } });
    store.rawDb().exec(`CREATE TEMP TRIGGER refuse_sharing BEFORE UPDATE OF shared ON ai_profiles
      BEGIN SELECT RAISE(ABORT, 'sharing unavailable'); END`);
    expect((await edit()).statusCode).toBe(500);
    expect(store.listModelChanges({ ownerId: profile.ownerId })).toHaveLength(0);
    expect(notifications()).toEqual({ modelChanges: 0, capSyncs: 0 });

    store.rawDb().exec('DROP TRIGGER refuse_sharing');
    expect((await edit()).statusCode).toBe(200);
    expect(store.listModelChanges({ ownerId: profile.ownerId })).toHaveLength(1);
    expect(notifications()).toEqual({ modelChanges: 1, capSyncs: 1 });
  });

  it("the management assistant's flag taken off the source that has it", async () => {
    const { store, f } = await world();
    try {
      const id = (await f.inject({ method: 'POST', url: '/v1/ai-profiles', headers: H, payload: { kind: 'api_key', name: 'Household Claude', vendor: 'anthropic', model: 'claude-sonnet-5', apiKey: KEY } })).json().id as string;
      expect((await f.inject({ method: 'PATCH', url: `/v1/ai-profiles/${id}`, headers: H, payload: { mgmtLlm: true } })).statusCode).toBe(200);
      expect(store.getAIProfile(id)!.mgmtLlm).toBe(true);
      const off = await f.inject({ method: 'PATCH', url: `/v1/ai-profiles/${id}`, headers: H, payload: { mgmtLlm: false } });
      expect(off.statusCode).toBe(200);
      expect(off.json().mgmtLlm).toBe(false);
      expect(store.getAIProfile(id)!.mgmtLlm).toBe(false);
    } finally { await f.close(); }
  });

  it('deleted: the row, then its key', async () => {
    const { store, secrets, f } = await world();
    try {
      const id = (await f.inject({ method: 'POST', url: '/v1/ai-profiles', headers: H, payload: { kind: 'api_key', name: 'Spare key', vendor: 'google', model: 'gemini-3', apiKey: KEY } })).json().id as string;
      const res = await f.inject({ method: 'DELETE', url: `/v1/ai-profiles/${id}`, headers: H });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ deleted: true });
      expect(store.getAIProfile(id)).toBeUndefined();
      expect(secrets.map.has(`ai-profile/${id}`)).toBe(false);
    } finally { await f.close(); }
  });
});

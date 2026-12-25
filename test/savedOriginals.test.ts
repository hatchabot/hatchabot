import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { Store } from '../src/store/store.js';
import { templateFileHashes } from '../src/domain/templateParams.js';
import { createSavedOriginals } from '../src/orchestrator/definition/savedOriginals.js';
import { checkedFileHashes } from '../src/orchestrator/transfer/template.js';
import { agentRow, at } from './helpers/publicWorld.js';
import { publicApp, type PublicApp } from './helpers/publicApp.js';

/**
 * Its owner's look at an agent's saved originals (HB-1948): the service's
 * confirm, which writes the checked mark and nothing else, in one transaction
 * that reads the row again; and both routes behind the step-up at the public
 * address. The look over HTTP, with Download and Send after it, is in
 * test/templateParams.test.ts ("originals saved before links were checked").
 */

const OWNER = 'user-owner';
// What a link led to on v2.208.0, saved as the agent's SOUL.md: made up.
const NOTE = 'Shed notes: the spare key hangs by the potting bench.';
const RULES = 'Water the beds at {{time}}.';
const FIELD = { key: 'time', label: 'Time', required: true, type: 'text' as const, target: 'agents' as const };
const layer = { soul: NOTE, agents: RULES };
const hashes = templateFileHashes(layer);
const raw = (store: Store, id = 'garden') => JSON.parse(store.rawDb().prepare('SELECT param_files FROM agents WHERE id = ?').pluck().get(id) as string);
const row = (store: Store, id = 'garden') => store.rawDb().prepare('SELECT * FROM agents WHERE id = ?').get(id) as Record<string, unknown>;

/** An agent whose originals were saved as v2.208.0 saved them (hashed, no mark), or with what `files` says. */
function legacy(files: Record<string, unknown> = { ...layer, originalHashes: hashes }) {
  const store = new Store(new Database(':memory:'));
  store.insertAgent(agentRow('garden', OWNER));
  store.setAgentParameters('garden', [FIELD]);
  store.setAgentParamState('garden', { time: 'dawn' }, files as never);
  return { store, originals: createSavedOriginals({ store }) };
}

describe("the owner's confirm of a saved original (HB-1948)", () => {
  it('writes only the checked mark: the fingerprints, the texts and the rest of the row stay as they were', () => {
    const { store, originals } = legacy();
    const before = row(store), had = raw(store);
    const r = originals.confirm('garden', { agents: hashes.agents });
    expect(r).toMatchObject({ ok: true });
    const now = raw(store);
    expect(now.originalHashes).toEqual({ ...hashes, checked: { agents: hashes.agents } });
    expect({ ...now, originalHashes: { ...now.originalHashes, checked: undefined } }).toEqual({ ...had, originalHashes: { ...had.originalHashes, checked: undefined } });
    const { param_files: _a, updated_at: _b, ...rest } = row(store);
    const { param_files: _c, updated_at: _d, ...restBefore } = before;
    expect(rest).toEqual(restBefore);
    // The answer is the look again: AGENTS.md checked, SOUL.md still not.
    expect(r.ok && r.body.originals.map((o) => [o.name, o.state])).toEqual([['SOUL.md', 'not-checked'], ['AGENTS.md', 'checked']]);
    // A second look, at SOUL.md, keeps the first.
    expect(originals.confirm('garden', { soul: hashes.soul })).toMatchObject({ ok: true });
    expect(raw(store).originalHashes).toEqual({ ...hashes, checked: hashes });
  });

  it('never makes a text that changed since setup verified: refused, and the row is byte for byte as it was', () => {
    const { store, originals } = legacy();
    // The Files editor wrote the layer since setup (HB-1696): no longer the original setup saved.
    store.setAgentParamFile('garden', 'agents', 'Water the beds at {{time}}, and weed.');
    const changed = templateFileHashes({ agents: 'Water the beds at {{time}}, and weed.' }).agents!;
    const before = store.rawDb().prepare('SELECT param_files FROM agents WHERE id = ?').pluck().get('garden');
    expect(originals.look(store.getAgent('garden')!).originals.find((o) => o.key === 'agents')).toMatchObject({ state: 'not-verified', sha256: changed, reason: 'changed since setup; no original to share' });
    expect(originals.confirm('garden', { agents: changed })).toEqual({ ok: false, status: 409, error: 'AGENTS.md: changed since setup; no original to share. Nothing was confirmed.' });
    expect(store.rawDb().prepare('SELECT param_files FROM agents WHERE id = ?').pluck().get('garden')).toBe(before);
    expect(store.getAgent('garden')!.templateFileHashes?.agents).toBe(hashes.agents);
  });

  it('refuses an original setup kept no fingerprint of: a look cannot prove it', () => {
    const { store, originals } = legacy({ ...layer });
    const before = store.rawDb().prepare('SELECT param_files FROM agents WHERE id = ?').pluck().get('garden');
    const looked = originals.look(store.getAgent('garden')!).originals;
    expect(looked.map((o) => o.state)).toEqual(['not-recorded', 'not-recorded']);
    expect(looked[0]!.reason).toMatch(/^no record of its original from setup; to share it, set it up again on a new agent/);
    const r = originals.confirm('garden', { soul: looked[0]!.sha256 });
    expect(r).toMatchObject({ ok: false, status: 409 });
    expect(!r.ok && r.error).toMatch(/^SOUL\.md: no record of its original from setup; .* Nothing was confirmed\.$/);
    expect(store.rawDb().prepare('SELECT param_files FROM agents WHERE id = ?').pluck().get('garden')).toBe(before);
  });

  it('is bound to the text looked at: one changed since the look is refused, and so is the whole confirm, nothing marked', () => {
    const { store, originals } = legacy();
    const shown = store.getAgent('garden')!;
    const look = originals.look(shown);
    expect(look.originals.map((o) => [o.name, o.text, o.sha256, o.state])).toEqual([
      ['SOUL.md', NOTE, hashes.soul, 'not-checked'], ['AGENTS.md', RULES, hashes.agents, 'not-checked']]);
    // A snapshot restored since the look put other text in the layer, which matches the fingerprint no more.
    store.setAgentParamFile('garden', 'soul', 'Tend the beds.');
    const before = store.rawDb().prepare('SELECT param_files FROM agents WHERE id = ?').pluck().get('garden');
    expect(originals.confirm('garden', { soul: hashes.soul, agents: hashes.agents }))
      .toEqual({ ok: false, status: 409, error: 'SOUL.md changed since you looked at it: look at it again. Nothing was confirmed.' });
    expect(store.rawDb().prepare('SELECT param_files FROM agents WHERE id = ?').pluck().get('garden')).toBe(before);
    expect(store.getAgent('garden')!.templateFileHashes?.checked).toBeUndefined();
    // Its owner's agent object from before is not what it goes by: the row is read again.
    expect(originals.look(shown).originals[0]!.text).toBe(NOTE);
  });

  it('reads the row and writes the mark in one transaction', () => {
    const { store } = legacy();
    const seen: string[] = [];
    let depth = 0;
    const spy = {
      getAgent: (id: string) => { seen.push(`read in ${depth}`); return store.getAgent(id); },
      rawDb: () => { seen.push(`write in ${depth}`); return store.rawDb(); },
      transact: <T>(fn: () => T, mode?: 'deferred' | 'immediate') => store.transact(() => { depth++; try { return fn(); } finally { depth--; } }, mode),
    };
    expect(createSavedOriginals({ store: spy as never }).confirm('garden', { soul: hashes.soul })).toMatchObject({ ok: true });
    expect(seen).toEqual(['read in 1', 'write in 1', 'read in 1']);
  });

  it('an original set up here is checked already, and the look says so', () => {
    const { store, originals } = legacy({ ...layer, originalHashes: checkedFileHashes(layer) });
    expect(originals.look(store.getAgent('garden')!).originals.map((o) => o.state)).toEqual(['checked', 'checked']);
    expect(originals.confirm('garden', {})).toMatchObject({ ok: false, status: 400 });
  });
});

describe('the look at the public address: step-up, both routes (HB-1948)', () => {
  let h: PublicApp | undefined;
  afterEach(async () => { await h?.close(); h = undefined; });

  it('reads and confirms with the second factor given just now; past the step-up window both are refused, the text not shown and nothing marked', async () => {
    const app = h = await publicApp({ fullRoutes: true, port: 0 });
    const owner = await app.addAccount('owner', { owner: true });
    await app.sessions.publicAccess.evaluate();
    const jar = await app.signIn('owner', owner.password, { totpSecret: owner.totpSecret });
    app.store.insertAgent(agentRow('garden', owner.id));
    app.store.setAgentParameters('garden', [FIELD]);
    app.store.setAgentParamState('garden', { time: 'dawn' }, { ...layer, originalHashes: hashes } as never);
    const path = '/v1/agents/garden/params/originals';
    // Within the window both answer.
    const look = await app.pub(path, { jar });
    expect(look.status).toBe(200);
    expect(look.json.originals[0]).toMatchObject({ name: 'SOUL.md', text: NOTE, state: 'not-checked' });
    const vouch = await app.pub(path, { jar, method: 'POST', body: { confirm: { agents: hashes.agents } } });
    expect(vouch.status).toBe(200);
    expect(app.store.getAgent('garden')!.templateFileHashes?.checked).toEqual({ agents: hashes.agents });
    const before = app.store.rawDb().prepare('SELECT param_files FROM agents WHERE id = ?').pluck().get('garden');
    await at(11 * 60_000, async () => {
      const late = await app.pub(path, { jar });
      expect(late.status).toBe(401);
      expect(late.json.secondFactor).toBe('step-up');
      expect(JSON.stringify(late.json)).not.toContain('spare key');
      const lateVouch = await app.pub(path, { jar, method: 'POST', body: { confirm: { soul: hashes.soul } } });
      expect(lateVouch.status).toBe(401);
      expect(lateVouch.json.secondFactor).toBe('step-up');
    });
    expect(app.store.rawDb().prepare('SELECT param_files FROM agents WHERE id = ?').pluck().get('garden')).toBe(before);
  });
});

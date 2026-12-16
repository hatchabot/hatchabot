import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, expectTypeOf, it, onTestFinished, vi } from 'vitest';
import { MAX_AGENT_ENV_VARS } from '../src/domain/envPolicy.js';
import type { AgentEnvVar, AgentState } from '../src/domain/types.js';
import { createEnvValues, type EnvValuesDeps, type EnvValuesStore } from '../src/orchestrator/agentSecrets/envValues.js';
import { LocalSecretStore } from '../src/secrets/localSecretStore.js';
import type { SecretStore } from '../src/secrets/secretStore.js';
import type { AgentEnvStore } from '../src/store/agentEnvStore.js';
import { Store } from '../src/store/store.js';
import { MemSecrets } from './helpers/memSecrets.js';

/**
 * An agent's own environment values (src/orchestrator/agentSecrets/envValues.ts,
 * the agent sheet's Advanced tab), held across two connections to one
 * database, as two processes would open it: a value's name already set, and
 * the limit of MAX_AGENT_ENV_VARS, are looked at again after the value is
 * stored in the secret store, in the insert's own statement, so a variable
 * another connection added while it was being stored, or just before the
 * insert, is seen there and the add is refused (409), its value taken out of
 * the secret store again; a remove answers from what its delete found; a
 * variable is only its agent's to remove, at the
 * service and at the store; an aborted outer transaction leaves no variable written (AgentEnvStore is on
 * the Store's connection), and an agent's clean-up (Store's
 * scrubAgentResidue, by the variables' own store) takes its variables and no
 * other agent's. Nothing of a variable is kept in memory: a reopen of the file
 * lists what was set, not what was removed, still counts it toward the
 * limit, and the start's sweep takes what a deleted agent kept and nothing
 * of an archived, stopped or failed one's, whose values the boot's sweep of
 * secrets no row names then keeps too. Made-up data only.
 */
const OWNER = 'user-household';
const ALREADY = (name: string) => `"${name}" is already set — remove it first to change its value.`;
const LIMIT = `An agent can have at most ${MAX_AGENT_ENV_VARS} variables (so that a copy of it can be imported again) — remove one first.`;

/** The household's machine and AI source, for agents of its own. */
function household(store: Store): Store {
  store.insertHost({ id: 'h1', ownerId: OWNER, kind: 'local', provider: 'mock', name: 'This machine', settings: {}, createdAt: 'now' });
  store.insertAIProfile({
    id: 'p1', ownerId: OWNER, name: 'Anthropic API (household)', vendor: 'anthropic', kind: 'api_key',
    model: 'claude-sonnet-5', secretRef: 'ai/p1', createdAt: 'now',
  });
  return store;
}

/** An agent of the owner's, written straight to the store, and read back. */
function agent(store: Store, id: string, name: string) {
  store.insertAgent({
    id, ownerId: OWNER, name, slug: id, state: 'RUNNING', aiProfileId: 'p1', hostId: 'h1',
    runtimeRef: `mock://${id}`, persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now',
  });
  return store.getAgent(id)!;
}

/** Agents that are not running but not deleted: each keeps its variables, which its unarchive, start or Delete again needs. */
const KEPT_STATES: ReadonlyArray<readonly [id: string, name: string, state: AgentState]> = [
  ['shelf', 'Shelf Helper', 'ARCHIVED'], ['paused', 'Piano Practice', 'STOPPED'], ['stuck', 'Budget Tracker', 'FAILED'],
];

/** The agent's state set straight in the store. */
const setState = (store: Store, id: string, state: AgentState) => store.rawDb().prepare('UPDATE agents SET state = ? WHERE id = ?').run(state, id);

/** Deleted or being deleted, as the route context says it. */
const goneIn = (store: Store) => (id: string) => {
  const st = store.getAgent(id)?.state;
  return !st || st === 'DELETED' || st === 'DELETING';
};

/** Two stores over one database file, as two processes would open it, and one secret store they share. */
function twoStores() {
  const dir = mkdtempSync(join(tmpdir(), 'hb-agent-env-'));
  const path = join(dir, 'store.sqlite');
  const first = household(new Store(new Database(path)));
  const second = new Store(new Database(path));
  second.rawDb().pragma('busy_timeout = 0');
  onTestFinished(() => {
    for (const s of [first, second]) if (s.rawDb().open) s.rawDb().close();
    rmSync(dir, { recursive: true, force: true });
  });
  const secrets = new MemSecrets();
  return {
    first, second, secrets,
    env: createEnvValues({ store: first, secrets, agentGone: goneIn(first) }),
    other: createEnvValues({ store: second, secrets, agentGone: goneIn(second) }),
  };
}

const rows = (store: Store) => store.rawDb().prepare('SELECT agent_id, name, secret_ref FROM agent_env ORDER BY agent_id, name').all() as Array<{ agent_id: string; name: string; secret_ref: string }>;

/** `n` variables of the agent's, written straight to the store. */
function fill(store: Store, agentId: string, n: number) {
  for (let i = 0; i < n; i++) store.insertAgentEnv({ id: `${agentId}-fill-${i}`, agentId, name: `MADE_UP_${i}`, secretRef: `agent-env/${agentId}-fill-${i}`, createdAt: 'now' });
}

it("a variable another connection adds while the add stores its value is seen at the add's second look: its name is refused as already set, and the add's value goes from the secret store", async () => {
  const { first, second, secrets, env, other } = twoStores();
  const kitchen = agent(first, 'a1', 'Kitchen');
  let raced = 0;
  secrets.before = (call) => {
    if (call.op !== 'put' || call.value !== 'first-pantry-value' || raced++) return;
    return other.add(kitchen, 'PANTRY_KEY', 'second-pantry-value').then((r) => { expect(r).toEqual({ ok: true, body: undefined }); });
  };
  expect(await env.add(kitchen, 'PANTRY_KEY', 'first-pantry-value')).toEqual({ ok: false, status: 409, error: ALREADY('PANTRY_KEY') });
  expect(raced).toBe(1);
  expect(rows(second)).toEqual([{ agent_id: 'a1', name: 'PANTRY_KEY', secret_ref: expect.stringMatching(/^agent-env\//) }]);
  // Only the variable that was written keeps a value.
  expect([...secrets.map.entries()]).toEqual([[rows(second)[0]!.secret_ref, 'second-pantry-value']]);
});

it("a variable another connection adds while the add stores its value counts toward the limit at the add's second look", async () => {
  const { first, second, secrets, env, other } = twoStores();
  const kitchen = agent(first, 'a1', 'Kitchen');
  fill(second, 'a1', MAX_AGENT_ENV_VARS - 1);
  let raced = 0;
  secrets.before = (call) => {
    if (call.op !== 'put' || call.value !== 'one-value-too-many' || raced++) return;
    return other.add(kitchen, 'LAST_ROOM', 'the-last-value').then((r) => { expect(r).toEqual({ ok: true, body: undefined }); });
  };
  expect(await env.add(kitchen, 'ONE_TOO_MANY', 'one-value-too-many')).toEqual({ ok: false, status: 409, error: LIMIT });
  expect(raced).toBe(1);
  expect(rows(second)).toHaveLength(MAX_AGENT_ENV_VARS);
  expect(rows(second).map((r) => r.name)).not.toContain('ONE_TOO_MANY');
  expect([...secrets.map.values()]).toEqual(['the-last-value']);
  // Another agent's room is its own.
  const garden = agent(second, 'a2', 'Garden Notes');
  expect(await env.add(garden, 'ONE_TOO_MANY', 'a-value-of-its-own')).toEqual({ ok: true, body: undefined });
});

/** Run `before` on the other connection just as `first` executes a write whose SQL contains `marker`. */
function interleave(first: Store, marker: string, before: () => void) {
  const db = first.rawDb();
  const prepare = db.prepare.bind(db);
  let ran = 0;
  const hook = vi.spyOn(db, 'prepare').mockImplementation(sql => {
    const statement = prepare(sql);
    if (sql.includes(marker) && !ran) {
      const run = statement.run.bind(statement);
      vi.spyOn(statement, 'run').mockImplementationOnce((...args) => {
        ran++;
        before();
        return run(...args);
      });
    }
    return statement;
  });
  onTestFinished(() => hook.mockRestore());
  return () => ran;
}

it("a variable of the name another connection adds just before the add's insert is refused as already set, a 409 and not the name's UNIQUE failing as a 500, and the add's value goes from the secret store (HB-1754)", async () => {
  const { first, second, secrets, env } = twoStores();
  const kitchen = agent(first, 'a1', 'Kitchen');
  const ran = interleave(first, 'INTO agent_env', () => {
    second.insertAgentEnv({ id: 'theirs', agentId: 'a1', name: 'PANTRY_KEY', secretRef: 'agent-env/theirs', createdAt: 'now' });
  });
  expect(await env.add(kitchen, 'PANTRY_KEY', 'first-pantry-value')).toEqual({ ok: false, status: 409, error: ALREADY('PANTRY_KEY') });
  expect(ran()).toBe(1);
  expect(rows(second)).toEqual([{ agent_id: 'a1', name: 'PANTRY_KEY', secret_ref: 'agent-env/theirs' }]);
  expect([...secrets.map.keys()]).toEqual([]);
});

it("the variable that fills the agent's room, added by another connection just before the add's insert, counts toward the limit: the add is refused, never a 65th (HB-1754)", async () => {
  const { first, second, secrets, env } = twoStores();
  const kitchen = agent(first, 'a1', 'Kitchen');
  fill(second, 'a1', MAX_AGENT_ENV_VARS - 1);
  const ran = interleave(first, 'INTO agent_env', () => {
    second.insertAgentEnv({ id: 'last', agentId: 'a1', name: 'LAST_ROOM', secretRef: 'agent-env/last', createdAt: 'now' });
  });
  expect(await env.add(kitchen, 'ONE_TOO_MANY', 'one-value-too-many')).toEqual({ ok: false, status: 409, error: LIMIT });
  expect(ran()).toBe(1);
  expect(rows(second)).toHaveLength(MAX_AGENT_ENV_VARS);
  expect(rows(second).map((r) => r.name)).not.toContain('ONE_TOO_MANY');
  expect([...secrets.map.keys()]).toEqual([]);
});

it("a remove of a variable another connection removed just before its delete is not found, and leaves the value to the remove that took the row (HB-1754)", async () => {
  const { first, second, secrets, env } = twoStores();
  const kitchen = agent(first, 'a1', 'Kitchen');
  expect(await env.add(kitchen, 'PANTRY_KEY', 'pantry-value')).toEqual({ ok: true, body: undefined });
  const { id, secretRef } = second.listAgentEnv('a1')[0]!;
  const ran = interleave(first, 'DELETE FROM agent_env', () => {
    expect(second.agentEnv.deleteAgentEnv('a1', id)).toBe(true);
  });
  expect(await env.remove(kitchen, id)).toEqual({ ok: false, status: 404, error: 'No such variable.' });
  expect(ran()).toBe(1);
  expect(rows(first)).toEqual([]);
  expect(secrets.map.get(secretRef)).toBe('pantry-value');
});

it("a variable is only its agent's to remove, on either connection and at the store: another agent's id is not found and its value stays", async () => {
  const { first, second, secrets, env, other } = twoStores();
  const kitchen = agent(first, 'a1', 'Kitchen');
  const garden = agent(first, 'a2', 'Garden Notes');
  expect(await env.add(kitchen, 'PANTRY_KEY', 'pantry-value')).toEqual({ ok: true, body: undefined });
  const { id, secretRef } = second.listAgentEnv('a1')[0]!;
  expect(await other.remove(garden, id)).toEqual({ ok: false, status: 404, error: 'No such variable.' });
  expect(await env.remove(garden, id)).toEqual({ ok: false, status: 404, error: 'No such variable.' });
  // At the store too: its delete is by agent and id together, whoever calls it (a copy's or an import's rollback).
  expect(second.agentEnv.deleteAgentEnv('a2', id)).toBe(false);
  expect(first.deleteAgentEnv('a2', id)).toBe(false);
  expect(rows(second)).toEqual([{ agent_id: 'a1', name: 'PANTRY_KEY', secret_ref: secretRef }]);
  expect(secrets.map.get(secretRef)).toBe('pantry-value');
  // Its own agent removes it, with its value.
  expect(await other.remove(kitchen, id)).toEqual({ ok: true, body: undefined });
  expect(rows(first)).toEqual([]);
  expect(secrets.map.has(secretRef)).toBe(false);
  // And the store's delete of a variable by its own agent and id is true.
  second.insertAgentEnv({ id: 'garden', agentId: 'a1', name: 'GARDEN_KEY', secretRef: 'agent-env/garden', createdAt: 'now' });
  expect(first.agentEnv.deleteAgentEnv('a1', 'garden')).toBe(true);
  expect(rows(second)).toEqual([]);
});

it('an aborted outer transaction leaves every variable write unmade for the other connection, the clean-up of an agent\'s included', () => {
  const { first, second } = twoStores();
  agent(first, 'a1', 'Kitchen');
  agent(first, 'a2', 'Garden Notes');
  agent(first, 'old', 'Old Helper');
  first.insertAgentEnv({ id: 'kept', agentId: 'a1', name: 'PANTRY_KEY', secretRef: 'agent-env/kept', createdAt: 'now' });
  first.insertAgentEnv({ id: 'seeds', agentId: 'a2', name: 'SEED_CATALOGUE', secretRef: 'agent-env/seeds', createdAt: 'now' });
  first.insertAgentEnv({ id: 'tomb', agentId: 'old', name: 'STOCK_KEY', secretRef: 'agent-env/tomb', createdAt: 'now' });
  first.rawDb().prepare(`UPDATE agents SET state = 'DELETED' WHERE id = 'old'`).run();
  // An archived, a stopped and a failed agent keep theirs: only a deleted agent's go in the start's sweep.
  for (const [id, name, state] of KEPT_STATES) {
    agent(first, id, name);
    first.insertAgentEnv({ id: `${id}-key`, agentId: id, name: 'KEPT_KEY', secretRef: `agent-env/${id}-key`, createdAt: 'now' });
    setState(first, id, state);
  }
  const keptRows = KEPT_STATES.map(([id]) => ({ agent_id: id, name: 'KEPT_KEY', secret_ref: `agent-env/${id}-key` }));
  const before = rows(second);
  const env = first.agentEnv;
  expect(() => first.transact(() => {
    env.insertAgentEnv({ id: 'new', agentId: 'a1', name: 'MEAL_PLAN', secretRef: 'agent-env/new', createdAt: 'now' });
    expect(env.deleteAgentEnv('a1', 'kept')).toBe(true);
    expect(env.forgetAgentEnv('a2')).toBe(1);
    expect(env.forgetDeletedAgentsEnv()).toBe(1);
    // Each write is there inside the transaction, and an agent's clean-up through Store too.
    expect(rows(first)).toEqual([{ agent_id: 'a1', name: 'MEAL_PLAN', secret_ref: 'agent-env/new' }, ...keptRows].sort((x, y) => x.agent_id.localeCompare(y.agent_id)));
    first.scrubAgentResidue('a1');
    expect(rows(first)).toEqual([...keptRows].sort((x, y) => x.agent_id.localeCompare(y.agent_id)));
    throw new Error('the change it was part of failed');
  })).toThrow('the change it was part of failed');
  expect(rows(second)).toEqual(before);
});

it("an agent's clean-up takes its variables and no other agent's", () => {
  const { first, second } = twoStores();
  agent(first, 'a1', 'Kitchen');
  agent(first, 'a2', 'Garden Notes');
  fill(first, 'a1', 2);
  fill(first, 'a2', 1);
  first.scrubAgentResidue('a1');
  expect(rows(second)).toEqual([{ agent_id: 'a2', name: 'MADE_UP_0', secret_ref: 'agent-env/a2-fill-0' }]);
  expect(second.listAgentEnv('a1')).toEqual([]);
});

it("a restart keeps each agent's variables and takes a deleted agent's: one set before it is listed after it and still counts toward the limit, one removed stays removed, an archived, stopped or failed agent's stay with their values, and a tombstone's are swept", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hb-agent-env-'));
  const path = join(dir, 'store.sqlite');
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  // The values in the secret store on the same file, as an install keeps them, so the boot's sweep of values no row names can be run on them.
  const key = Buffer.alloc(32, 7);
  const before = household(new Store(new Database(path)));
  const secrets = new LocalSecretStore(before.rawDb(), key);
  const env = createEnvValues({ store: before, secrets, agentGone: goneIn(before) });
  const kitchen = agent(before, 'a1', 'Kitchen');
  expect(await env.add(kitchen, 'PANTRY_KEY', 'pantry-value')).toEqual({ ok: true, body: undefined });
  expect(await env.add(kitchen, 'OLD_KEY', 'old-value')).toEqual({ ok: true, body: undefined });
  expect(await env.remove(kitchen, before.listAgentEnv('a1').find((e) => e.name === 'OLD_KEY')!.id)).toEqual({ ok: true, body: undefined });
  const pantryRef = before.listAgentEnv('a1').find((e) => e.name === 'PANTRY_KEY')!.secretRef;
  fill(before, 'a1', MAX_AGENT_ENV_VARS - 1);
  // An archived, a stopped and a failed agent, each with a variable set before it came to that state.
  for (const [id, name, state] of KEPT_STATES) {
    const a = agent(before, id, name);
    expect(await env.add(a, 'KEPT_KEY', `${id}-value`)).toEqual({ ok: true, body: undefined });
    setState(before, id, state);
  }
  // An agent an older release deleted, which kept its variable and its value (the start's sweeps are for them).
  agent(before, 'old', 'Old Helper');
  before.insertAgentEnv({ id: 'tomb', agentId: 'old', name: 'STOCK_KEY', secretRef: 'agent-env/tomb', createdAt: 'now' });
  await secrets.put('agent-env/tomb', 'tomb-value');
  setState(before, 'old', 'DELETED');
  before.rawDb().close();

  // The process starts again: a new Store over the same file (the start's sweep of tombstones runs as it opens),
  // then, as src/index.ts does once every store is built, the boot's sweep of values no row names.
  const after = new Store(new Database(path));
  onTestFinished(() => { if (after.rawDb().open) after.rawDb().close(); });
  const vault = new LocalSecretStore(after.rawDb(), key);
  expect(after.sweepOrphanAgentSecrets()).toEqual(['agent-env/tomb']);
  const again = createEnvValues({ store: after, secrets: vault, agentGone: goneIn(after) });
  for (const [id] of KEPT_STATES) {
    expect(after.listAgentEnv(id).map((e) => [e.name, e.secretRef])).toEqual([['KEPT_KEY', expect.stringMatching(/^agent-env\//)]]);
    expect(await vault.get(after.listAgentEnv(id)[0]!.secretRef)).toBe(`${id}-value`);
  }
  expect(await vault.get(pantryRef)).toBe('pantry-value');
  const names = after.listAgentEnv('a1').map((e) => e.name);
  expect(names).toHaveLength(MAX_AGENT_ENV_VARS);
  expect(names).toContain('PANTRY_KEY');
  expect(names).not.toContain('OLD_KEY');
  expect(await again.add(after.getAgent('a1')!, 'ONE_MORE', 'one-more-value')).toEqual({ ok: false, status: 409, error: LIMIT });
  expect(rows(after).filter((r) => r.agent_id === 'old')).toEqual([]);
});

/** The variables' operations as Store's callers use them (Store delegates these three), written out here rather than taken from the store. */
interface SharedOperations {
  listAgentEnv(agentId: string): AgentEnvVar[];
  insertAgentEnv(e: AgentEnvVar): void;
  deleteAgentEnv(agentId: string, id: string): boolean;
}

/**
 * The variables' operations as the service uses them: the list and the delete,
 * one read by its agent and id that only the service's remove makes, and the
 * add that looks at the name and the limit in its insert (HB-1754), which only
 * the service's add makes.
 */
interface EnvOperations extends Pick<SharedOperations, 'listAgentEnv' | 'deleteAgentEnv'> {
  getAgentEnv(agentId: string, id: string): AgentEnvVar | undefined;
  addAgentEnv(e: AgentEnvVar, limit: number): 'added' | 'name-taken' | 'full';
}

/** What only an agent's clean-up asks of it: its delete (scrubAgentResidue) and the start's sweep of tombstones. Never the service's, and not on Store. */
interface CleanUpOperations {
  forgetAgentEnv(agentId: string): number;
  forgetDeletedAgentsEnv(): number;
}

/** A store type as one flat object, its variables flattened too, so an intersection compares by its members. */
type Flat<T> = { [K in keyof T]: K extends 'agentEnv' ? { [M in keyof T[K]]: T[K][M] } : T[K] };

it("the variables' store holds exactly their five operations and an agent's clean-up's two, and Store delegates the three its callers use with the same signatures", () => {
  expectTypeOf<keyof AgentEnvStore>().toEqualTypeOf<keyof SharedOperations | keyof EnvOperations | keyof CleanUpOperations>();
  expectTypeOf<{ [K in keyof EnvOperations]: AgentEnvStore[K] }>().toEqualTypeOf<{ [K in keyof EnvOperations]: EnvOperations[K] }>();
  expectTypeOf<{ [K in keyof SharedOperations]: AgentEnvStore[K] }>().toEqualTypeOf<{ [K in keyof SharedOperations]: SharedOperations[K] }>();
  expectTypeOf<Pick<AgentEnvStore, keyof CleanUpOperations>>().toEqualTypeOf<CleanUpOperations>();
  expectTypeOf<Extract<keyof Store, keyof CleanUpOperations | 'getAgentEnv' | 'addAgentEnv'>>().toEqualTypeOf<never>();
  expectTypeOf<Pick<Store, keyof SharedOperations>>().toEqualTypeOf<SharedOperations>();
  expectTypeOf<Store['agentEnv']>().toEqualTypeOf<AgentEnvStore>();
});

it("the environment values service reaches only the variables' four operations, the secret store and whether the agent is gone", () => {
  expectTypeOf<Parameters<typeof createEnvValues>[0]>().toEqualTypeOf<EnvValuesDeps>();
  expectTypeOf<{ [K in keyof EnvValuesDeps]: EnvValuesDeps[K] }>().toEqualTypeOf<{ store: EnvValuesStore; secrets: SecretStore; agentGone: (id: string) => boolean }>();
  expectTypeOf<Flat<EnvValuesStore>>().toEqualTypeOf<Flat<{ agentEnv: { [K in keyof EnvOperations]: EnvOperations[K] } }>>();
});

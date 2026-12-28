import { eventLabel } from '../src/orchestrator/health/eventLabels.js';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { TelegramPoolProvisioner } from '../src/channels/telegramPool.js';
import type { AgentState } from '../src/domain/types.js';
import { DOCKER_HOLD, botMayAnswerElsewhere } from '../src/orchestrator/coordination/dockerHold.js';
import { leaveBotToCopy } from '../src/orchestrator/lifecycle/archive.js';
import { AGENT_CLEANUP, TOMBSTONE, forgetAgentRows, pruneAgentRows, type AgentCleanup } from '../src/store/agentCleanup.js';
import { Store } from '../src/store/store.js';
import { SCHEMA_STEPS } from '../src/store/schemaVersion.js';
import { testWorld } from './helpers/testWorld.js';
import { MemSecrets } from './helpers/memSecrets.js';

/**
 * What a deleted agent leaves (HB-1661): AGENT_CLEANUP
 * (src/store/agentCleanup.ts) says, for every column of the schema that may
 * name an agent, whether its rows go or stay and why, and TOMBSTONE what its
 * own row keeps. One list, used by an agent's delete (Store.scrubAgentResidue)
 * and by the start's sweep of every deleted agent, so neither names a table
 * by hand: before, the delete's scrub and the start's sweep were two lists
 * that each missed tables (a deleted agent's budget and spending alert were
 * never taken; the sweep did not name the lost-context offer), and the
 * tombstone kept its instructions and setup answers. What a page, tool or
 * report still reads for a deleted agent stays (its token actions and spike
 * warnings, review 1 #1). Made-up data only.
 */
const GONE = 'gone-agent';
const STAYING = 'garden-agent';
const OWNER = 'user-household';
const AT = '2026-12-01T08:00:00.000Z';

/** Every table, the Telegram pool's (which its own module makes) too. */
function fullSchema(path = ':memory:'): { db: Database.Database; store: Store } {
  const db = new Database(path);
  onTestFinished(() => { if (db.open) db.close(); });
  const store = new Store(db);
  new TelegramPoolProvisioner(db, new MemSecrets());
  return { db, store };
}

const key = (e: { table: string; column: string }) => `${e.table}.${e.column}`;
/**
 * What may name an agent outside its own row: an agent id, a peer, a budget's
 * scope, the agent a spare bot is kept for or a pool bot is leased to, the
 * agent tasks were carried from. The early warning: the tests after it hold
 * what each entry says.
 */
const AGENT_SHAPED = /(^|_)agent_id$|^peer_id$|^scope$|^archived_for$|^leased_to$|^source_agent$/;

function tablesOf(db: Database.Database): string[] {
  return (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all() as Array<{ name: string }>).map((t) => t.name);
}
function columnsOf(db: Database.Database, table?: string): string[] {
  return (table ? [table] : tablesOf(db)).flatMap((t) => (db.prepare(`PRAGMA table_info("${t}")`).all() as Array<{ name: string }>).map((c) => `${t}.${c.name}`));
}

/** The columns of this schema, outside the agents table, that may name an agent and that AGENT_CLEANUP does not decide. */
function undecided(db: Database.Database): string[] {
  const named = new Set(AGENT_CLEANUP.map(key));
  return columnsOf(db).filter((c) => !c.startsWith('agents.') && AGENT_SHAPED.test(c.split('.')[1]!) && !named.has(c));
}

/** The one entry whose rows name an agent inside a value: the voice network's preference, `voice-network:<agent>`. */
const valueFor = (e: AgentCleanup, agentId: string): string => (key(e) === 'owner_prefs.key' ? `voice-network:${agentId}` : agentId);

let made = 0;
/** One row of `table` whose `column` is `value`; every other column it must have, made up. */
function insertRow(db: Database.Database, table: string, column: string, value: string): void {
  const cols = db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string; type: string; notnull: number; dflt_value: unknown; pk: number }>;
  const rowid = cols.filter((c) => c.pk).length === 1 && cols.some((c) => c.pk && /^INTEGER$/i.test(c.type));
  const values: Record<string, unknown> = {};
  for (const c of cols) {
    if (c.name === column) values[c.name] = value;
    else if (table === 'adopt_task_routes' && c.name === 'route') values[c.name] = 'a'.repeat(64);
    else if (c.pk && rowid) continue;
    else if (c.pk || (c.notnull && c.dflt_value === null)) {
      made += 1;
      values[c.name] = /INT/i.test(c.type) ? made : /REAL/i.test(c.type) ? made + 0.5 : /BLOB/i.test(c.type) ? Buffer.from(`made up ${made}`) : `made-up-${made}`;
    }
  }
  const names = Object.keys(values);
  db.prepare(`INSERT INTO "${table}" (${names.map((n) => `"${n}"`).join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(...Object.values(values));
}

const count = (db: Database.Database, e: AgentCleanup, agentId: string) =>
  (db.prepare(`SELECT COUNT(*) AS n FROM "${e.table}" WHERE "${e.column}" = ?`).get(valueFor(e, agentId)) as { n: number }).n;

/** An agent, made up, in a state, with words of its own on its row: what a tombstone must not keep. */
function agentOf(store: Store, id: string, state: AgentState, hostId = 'h1'): void {
  store.insertAgent({ id, ownerId: OWNER, name: `The ${id}`, slug: id, state, aiProfileId: 'p1', hostId, runtimeRef: `mock://${id}`,
    persona: 'Plans the week\'s meals for the household (made up).', sharedMemory: true, createdAt: AT, updatedAt: AT } as never);
  store.rawDb().prepare(`UPDATE agents SET member_persona = '"Be kind to the guests (made up)."', params = '[{"key":"city"}]', param_values = '{"city":"Springfield"}',
    param_files = '{"soul":"Made up."}', pending_schedules = '[{"name":"Morning list"}]', curated_skills = '["gog"]', applied_curated_skills = '["gog"]',
    browser_sites = '[{"site":"example.com","at":"2026-12-01"}]', browser_logins = 'profile-made-up', shared_paths = '["/srv/made-up"]',
    group_access = '{"mode":"open"}', pending_action = '{"type":"bot_token","instructions":"Made up."}', gateway_handover = 'owed', pending_gateway_token = 'made-up-replacement', pending_gateway_daemon = 'made-up-daemon', gateway_token = 'made-up-gateway', gateway_port = 19999,
    class_id = 'light' WHERE id = ?`).run(id);
}

/** What a tombstone's row reads in the columns TOMBSTONE blanks. */
const blankColumns = TOMBSTONE.filter((c) => 'blank' in c).map((c) => c.column);
function wordsOf(db: Database.Database, id: string): Record<string, unknown> {
  return db.prepare(`SELECT ${blankColumns.join(', ')} FROM agents WHERE id = ?`).get(id) as Record<string, unknown>;
}
const BLANK = Object.fromEntries(TOMBSTONE.flatMap((c) => ('blank' in c ? [[c.column, c.blank]] : [])));

/** A row naming `agentId` in every column the registry decides (the old pairing table excepted where a start moves its rows), and the entries. */
function rowEverywhere(db: Database.Database, agentIds: string[], except: string[] = []): AgentCleanup[] {
  const entries = AGENT_CLEANUP.filter((e) => !except.includes(e.table));
  for (const e of entries) for (const id of agentIds) insertRow(db, e.table, e.column, valueFor(e, id));
  return entries;
}

/** How many rows each entry's column has naming each agent, by entry and agent. */
function counts(db: Database.Database, entries: readonly AgentCleanup[], agentIds: string[]): Record<string, number> {
  return Object.fromEntries(entries.flatMap((e) => agentIds.map((id) => [`${key(e)} ${id}`, count(db, e, id)])));
}
/** The entries whose count for `agentId` is not what `want` says it should be now, given what it was. */
function wrong(now: Record<string, number>, was: Record<string, number>, entries: readonly AgentCleanup[], agentId: string, want: (e: AgentCleanup, was: number) => number): string[] {
  return entries.filter((e) => now[`${key(e)} ${agentId}`] !== want(e, was[`${key(e)} ${agentId}`]!)).map(key);
}
/** What the delete's scrub leaves of the agent's rows in an entry's column: none, unless its rows stay or the delete route decides them. */
const takenByScrub = (e: AgentCleanup, was: number) => ('keep' in e || 'notAnAgent' in e || 'byDelete' in e ? was : 0);
/** What the start's sweep leaves of a deleted agent's (one with no copy downloaded): none, unless its rows stay. */
const takenBySweep = (e: AgentCleanup, was: number) => ('keep' in e || 'notAnAgent' in e ? was : 0);
const untouched = (_e: AgentCleanup, was: number) => was;

describe('the agent clean-up registry (HB-1661)', () => {
  it('decides every column outside the agents table that may name an agent, once each, with a clean-up or a reason', () => {
    const { db } = fullSchema();
    const named = AGENT_CLEANUP.map(key);
    expect(named.filter((k, i) => named.indexOf(k) !== i), 'named twice').toEqual([]);
    expect(undecided(db), 'add these to AGENT_CLEANUP in src/store/agentCleanup.ts: cleared at the delete and by the start, or why they stay').toEqual([]);
    expect(named.filter((c) => !columnsOf(db).includes(c)), 'gone from the schema').toEqual([]);
    // Every table with an agent_id column, by name: the property the item asks for, said plainly.
    const withAgentId = tablesOf(db).filter((t) => columnsOf(db, t).includes(`${t}.agent_id`));
    expect(withAgentId.length).toBeGreaterThan(50);
    expect(withAgentId.filter((t) => !named.includes(`${t}.agent_id`))).toEqual([]);
    for (const e of AGENT_CLEANUP) {
      const said = 'keep' in e ? e.keep : 'byDelete' in e ? e.byDelete : 'notAnAgent' in e ? e.notAnAgent : 'a clean-up';
      expect(said.trim(), key(e)).not.toBe('');
    }
    // Only Store's own tables are cleared by Store: the pool's table is the pool module's.
    expect(AGENT_CLEANUP.filter((e) => e.table === 'telegram_pool' && !('keep' in e))).toEqual([]);
  });

  it("decides every column of an agent's own row: blanked on its tombstone, or why it stays", () => {
    const { db } = fullSchema();
    const decided = TOMBSTONE.map((c) => c.column);
    expect(decided.filter((c, i) => decided.indexOf(c) !== i), 'named twice').toEqual([]);
    const cols = columnsOf(db, 'agents').map((c) => c.split('.')[1]!);
    expect(cols.filter((c) => !decided.includes(c)), "add these to TOMBSTONE in src/store/agentCleanup.ts: blanked when it is deleted, or why its tombstone keeps it").toEqual([]);
    expect(decided.filter((c) => !cols.includes(c)), 'gone from the schema').toEqual([]);
    // Its words and credentials, by name: what HB-1661 found kept, and what the scrub cleared before.
    expect(blankColumns).toEqual(expect.arrayContaining(['persona', 'member_persona', 'params', 'param_values', 'param_files', 'pending_schedules',
      'curated_skills', 'browser_sites', 'gateway_token', 'gateway_port', 'class_id']));
    // What its billing history shows stays.
    expect(blankColumns).not.toEqual(expect.arrayContaining(['name']));
    expect(blankColumns.filter((c) => ['id', 'owner_id', 'name', 'slug', 'state'].includes(c))).toEqual([]);
  });

  it('fails on a new table or column that may name an agent and is not decided', () => {
    const { db } = fullSchema();
    db.exec(`CREATE TABLE made_up_notes (id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, note TEXT)`);
    db.exec(`CREATE TABLE made_up_links (id TEXT PRIMARY KEY, master_agent_id TEXT, peer_id TEXT)`);
    db.exec(`ALTER TABLE budgets ADD COLUMN made_up_agent_id TEXT`);
    expect(undecided(db)).toEqual(['budgets.made_up_agent_id', 'made_up_links.master_agent_id', 'made_up_links.peer_id', 'made_up_notes.agent_id']);
  });
});

describe("an agent's delete takes what is only its own (HB-1661)", () => {
  it('takes a row of every table it clears, keeps every kept one and those the delete route decides, and leaves another agent\'s', () => {
    const { db, store } = fullSchema();
    agentOf(store, GONE, 'DELETING');
    agentOf(store, STAYING, 'RUNNING');
    const entries = rowEverywhere(db, [GONE, STAYING]);
    const was = counts(db, entries, [GONE, STAYING]);
    expect(Object.values(was).filter((n) => n < 1)).toEqual([]);

    store.scrubAgentResidue(GONE);

    const now = counts(db, entries, [GONE, STAYING]);
    expect(wrong(now, was, entries, GONE, takenByScrub), 'left of the deleted agent, or a kept row taken').toEqual([]);
    expect(wrong(now, was, entries, STAYING, untouched), "another agent's taken").toEqual([]);
    // Its own row: its words and credentials blanked, its name and owner kept; another agent's untouched.
    expect(wordsOf(db, GONE)).toEqual(BLANK);
    expect(store.getAgent(GONE)).toMatchObject({ name: `The ${GONE}`, slug: GONE, ownerId: OWNER });
    expect(Object.values(wordsOf(db, STAYING)).filter((v) => v === null || v === '')).toEqual([]);
  });

  it("takes the agent's budget, spending alert and lost-context offer through the stores, and keeps its spend and the owner's ledger of it: its token actions and spike warnings", () => {
    const { store } = fullSchema();
    for (const id of [GONE, STAYING]) {
      agentOf(store, id, id === GONE ? 'DELETING' : 'RUNNING');
      store.setBudget(id, OWNER, 5, 'pause', AT, 'owner');
      store.setSpendAlert(id, OWNER, 1, AT, 'owner');
      store.addUsageAlert({ agentId: id, ownerId: OWNER, at: AT, tokens: 900, usual: 100, told: true });
      store.addTokenAction({ id: `ta-${id}`, agentId: id, ownerId: OWNER, kind: 'budget', at: AT, by: 'owner', via: 'app', why: 'Keep it under five (made up).', detail: {}, outcome: 'applied' });
      store.setContextReset(id, { resetAt: AT, lostMessages: 12 });
      store.addTokenSample(id, 'p1', AT, 100);
      store.setCostDays(id, new Map([['2026-12-01', 2]]));
    }
    store.setBudget('machine', OWNER, 50, 'warn', AT, 'owner');

    store.scrubAgentResidue(GONE);

    expect(store.getBudget(GONE)).toBeUndefined();
    expect(store.getSpendAlert(GONE)).toBeUndefined();
    expect(store.getContextReset(GONE)).toBeUndefined();
    // What it spent stays on its days.
    expect(store.latestTokenTotal(GONE)).toBe(100);
    expect(store.costBetween('2026-12-01', '2026-12-01').get(GONE)).toBe(2);
    // The owner's ledger shows a deleted agent's actions, and Usage its spike warnings of the week (review 1 #1).
    expect(store.listTokenActions({ agentId: GONE }).map((a) => a.why)).toEqual(['Keep it under five (made up).']);
    expect(store.usageAlertsSince('2026-01-01', { agentId: GONE })).toHaveLength(1);
    // Another agent's, and the machine's budget, untouched.
    expect(store.getBudget(STAYING)?.usd).toBe(5);
    expect(store.getBudget('machine')?.usd).toBe(50);
    expect(store.getSpendAlert(STAYING)).toBeDefined();
    expect(store.usageAlertsSince('2026-01-01', { agentId: STAYING })).toHaveLength(1);
    expect(store.listTokenActions({ agentId: STAYING }).map((a) => a.id)).toEqual([`ta-${STAYING}`]);
    expect(store.getContextReset(STAYING)).toMatchObject({ lostMessages: 12 });
  });

  it('a step that fails part-way through leaves every row as it was', () => {
    const { db, store } = fullSchema();
    agentOf(store, GONE, 'DELETING');
    const entries = rowEverywhere(db, [GONE]);
    const cleared = entries.filter((e) => 'clear' in e || 'forget' in e).map((e) => e.table);
    expect(cleared.indexOf('budget_pauses')).toBeGreaterThan(0);
    const before = entries.map((e) => count(db, e, GONE));
    db.exec(`CREATE TEMP TRIGGER keep_pauses BEFORE DELETE ON budget_pauses BEGIN SELECT RAISE(ABORT, 'keep pauses'); END`);

    expect(() => store.scrubAgentResidue(GONE)).toThrow('keep pauses');

    expect(entries.map((e) => count(db, e, GONE))).toEqual(before);
    expect(wordsOf(db, GONE).persona).not.toBe('');
  });
});

describe("the start's sweep of deleted agents (HB-1661)", () => {
  it("sweeps what an older release's delete left of a deleted agent from every table and its row, and keeps an archived, stopped or failed agent's, one mid-delete, mid-setup or mid-rebuild, and one on another machine", () => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-agent-cleanup-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, 'store.sqlite');
    // A delete the restart cut off (DELETING) is retried, and its retry needs
    // its channel, keys and waiting rows to release its bot and delete its
    // tokens (review 1 #4); setup and a rebuild resume.
    const KEPT: ReadonlyArray<readonly [string, AgentState, string?]> = [['shelf', 'ARCHIVED'], ['paused', 'STOPPED'], ['stuck', 'FAILED'], [STAYING, 'RUNNING'],
      ['halfway', 'DELETING'], ['newborn', 'PROVISIONING'], ['remade', 'REBUILDING'], ['far', 'RUNNING', 'runner-made-up']];
    const before = fullSchema(path);
    // A tombstone as an older release left it: its rows everywhere, its words on its row. A start moves the old pairing table's rows, so none is put there.
    agentOf(before.store, GONE, 'DELETED');
    for (const [id, state, host] of KEPT) agentOf(before.store, id, state, host);
    const ids = [GONE, ...KEPT.map(([id]) => id)];
    const entries = rowEverywhere(before.db, ids, ['pairing_window']);
    const was = counts(before.db, entries, ids);
    before.db.close();

    // The process starts again: a new Store over the same file.
    const after = fullSchema(path);

    const now = counts(after.db, entries, ids);
    expect(wrong(now, was, entries, GONE, takenBySweep), 'left of the deleted agent by the start, or a kept row taken').toEqual([]);
    for (const [id, state] of KEPT) {
      const want = (e: AgentCleanup, n: number) => (state === 'ARCHIVED' && 'clear' in e && e.alsoArchived ? 0 : n);
      expect(wrong(now, was, entries, id, want), `${state}: taken by the start`).toEqual([]);
      expect(Object.values(wordsOf(after.db, id)).filter((v) => v === null || v === ''), `${state}: its words`).toEqual([]);
    }
    expect(wordsOf(after.db, GONE)).toEqual(BLANK);
    // HB-1661's named ones, said plainly: the lost-context offer and its budget go; the owner's ledger of its token actions stays (review 1 #1).
    expect(after.store.getContextReset(GONE)).toBeUndefined();
    expect(after.store.getContextReset('paused')).toBeDefined();
    expect(after.store.getBudget(GONE)).toBeUndefined();
    expect(after.store.getBudget('paused')).toBeDefined();
    expect(after.db.prepare('SELECT COUNT(*) FROM token_actions WHERE agent_id = ?').pluck().get(GONE)).toBe(1);
    expect(after.store.getAgent(GONE)).toMatchObject({ name: `The ${GONE}`, state: 'DELETED' });
  });

  // An older release's delete kept a spare bot for the tombstone for good:
  // never offered, nor counted free. Every start offers those, not one a
  // downloaded copy may answer on: this release's delete leaves none kept
  // (agentRecords.ts, remove), and one a rollback's delete kept is offered
  // at the next start (review 2 #3). A once-only mark left that one kept.
  it("offers at every start the spare bots an older release's delete kept for a tombstone, but not a downloaded agent's nor a living agent's", () => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-agent-cleanup-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, 'store.sqlite');
    const before = fullSchema(path);
    agentOf(before.store, GONE, 'DELETED');
    agentOf(before.store, 'copied', 'DELETED');
    before.store.setAgentExportedAt('copied', AT);
    agentOf(before.store, STAYING, 'ARCHIVED');
    for (const id of [GONE, 'copied', STAYING]) insertRow(before.db, 'discord_bots', 'archived_for', id);
    const keptFor = (db: Database.Database) => db.prepare('SELECT archived_for FROM discord_bots ORDER BY archived_for').pluck().all() as Array<string | null>;
    expect(keptFor(before.db)).toEqual(['copied', 'garden-agent', GONE]);
    before.db.close();

    const after = fullSchema(path);
    expect(keptFor(after.db)).toEqual([null, 'copied', 'garden-agent']);
    // Rolled back, an older release's delete keeps another for the tombstone: the next start offers it too.
    insertRow(after.db, 'discord_bots', 'archived_for', GONE);
    after.db.close();
    const again = fullSchema(path);
    expect(keptFor(again.db)).toEqual([null, null, 'copied', 'garden-agent']);
  });
});

/**
 * What the list keeps that grew for good (HB-1767): token actions and spike
 * warnings, every agent's, pruned after 400 days as the model ledger is; a
 * deleted agent's finished operations after 90 days; its price per token
 * and model profile once nothing that reads them is left. At the start, by
 * Store's constructor, a bounded batch of each.
 */
describe("the start's prunes of what the list keeps (HB-1767)", () => {
  const DAY = 86_400_000;
  const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();
  const ids = (db: Database.Database, sql: string) => (db.prepare(sql).pluck().all() as string[]).sort();

  it('declares each prune beside its reason', () => {
    expect(AGENT_CLEANUP.filter((e) => 'pruned' in e && e.pruned).map(key).sort())
      .toEqual(['agent_model_profiles.agent_id', 'agent_token_rates.agent_id', 'operations.agent_id', 'token_actions.agent_id', 'usage_alerts.agent_id']);
    for (const e of AGENT_CLEANUP) if ('pruned' in e && e.pruned) expect(e.keep, key(e)).toMatch(/HB-1767/);
  });

  it('prunes aged rows and what nothing reads at the start, and keeps the rest', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-agent-prune-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, 'store.sqlite');
    const before = fullSchema(path);
    const { store } = before;
    // Deleted: GONE with its readings and ledger rows left, 'cleared' with neither, 'read-only' with only its readings, 'ledger-only' with only its ledger rows.
    for (const [id, state] of [[GONE, 'DELETED'], ['cleared', 'DELETED'], ['read-only', 'DELETED'], ['ledger-only', 'DELETED'], [STAYING, 'RUNNING']] as const) agentOf(store, id, state);
    for (const id of [GONE, STAYING]) {
      for (const [n, days, outcome] of [['old', 401, 'applied'], ['recent', 399, 'applied'], ['running', 500, 'running']] as const) {
        store.addTokenAction({ id: `${n}-${id}`, agentId: id, ownerId: OWNER, kind: 'compaction', at: ago(days), by: 'owner', via: 'app', why: 'Made up.', detail: {}, outcome });
      }
      store.addUsageAlert({ agentId: id, ownerId: OWNER, at: ago(401), tokens: 900, usual: 100, told: true });
      store.addUsageAlert({ agentId: id, ownerId: OWNER, at: ago(399), tokens: 800, usual: 100, told: true });
    }
    const op = (id: string, agentId: string, days: number, status: string, params: Record<string, unknown> = {}, kind: import('../src/domain/types.js').OpKind = 'rebuild') =>
      store.insertOperation({ id, agentId, kind, status: status as never, params, step: null, bootId: 'previous-boot', requestedAt: ago(days), updatedAt: ago(days) });
    op('gone-done-old', GONE, 91, 'succeeded');
    op('gone-failed-old', GONE, 120, 'failed');
    op('gone-done-recent', GONE, 89, 'succeeded');
    op('gone-interrupted', GONE, 200, 'interrupted');
    op('gone-held', GONE, 200, 'held');
    op('gone-start-owed', GONE, 200, 'succeeded', { startOwed: 'previous-boot' });
    op('gone-legacy-import', GONE, 200, 'rolled_back', { shareId: 'share-made-up' }, 'import');
    op('gone-claimed-import', GONE, 200, 'rolled_back', { shareId: 'share-made-up-2', claim: 'claim-made-up' }, 'import');
    op('staying-done-old', STAYING, 91, 'succeeded');
    for (const id of [GONE, 'cleared', 'read-only', 'ledger-only', STAYING]) {
      store.setAgentTokenRate(id, 0.000002, false, AT);
      store.setModelProfile(id, { models: {} }, AT);
    }
    insertRow(before.db, 'token_samples', 'agent_id', GONE);
    insertRow(before.db, 'token_samples', 'agent_id', 'read-only');
    insertRow(before.db, 'model_changes', 'agent_id', GONE);
    insertRow(before.db, 'model_changes', 'agent_id', 'ledger-only');
    before.db.close();

    // The process starts again: a new Store over the same file.
    const { db } = fullSchema(path);

    expect(ids(db, 'SELECT id FROM token_actions')).toEqual([`recent-${GONE}`, `recent-${STAYING}`, `running-${GONE}`, `running-${STAYING}`].sort());
    expect(db.prepare('SELECT agent_id, tokens FROM usage_alerts ORDER BY agent_id').all()).toEqual([{ agent_id: STAYING, tokens: 800 }, { agent_id: GONE, tokens: 800 }]);
    expect(ids(db, 'SELECT id FROM operations')).toEqual(['gone-done-recent', 'gone-held', 'gone-interrupted', 'gone-legacy-import', 'gone-start-owed', 'staying-done-old']);
    expect(ids(db, 'SELECT agent_id FROM agent_token_rates')).toEqual([STAYING, GONE, 'read-only'].sort());
    expect(ids(db, 'SELECT agent_id FROM agent_model_profiles')).toEqual([STAYING, GONE, 'ledger-only', 'read-only'].sort());
    // An older release's undone import still told in its recipient's inbox (legacyImportOutcomes).
    expect(db.prepare(`SELECT COUNT(*) FROM operations WHERE kind = 'import'`).pluck().get()).toBe(1);
  });

  // Only a deleted agent's: an archived one comes back with its price, its
  // profile and its Activity, and one mid-delete may yet be restored by its
  // undo (review 1 #5; a mutant in scripts/public-access-mutants.mjs).
  it("keeps an archived or mid-delete agent's price per token, model profile and old operations, with nothing left that reads them", () => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-agent-prune-kept-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, 'store.sqlite');
    const before = fullSchema(path);
    for (const [id, state] of [['shelf', 'ARCHIVED'], ['going', 'DELETING'], [GONE, 'DELETED']] as const) {
      agentOf(before.store, id, state);
      before.store.setAgentTokenRate(id, 0.000002, false, AT);
      before.store.setModelProfile(id, { models: {} }, AT);
      before.store.insertOperation({ id: `${id}-old`, agentId: id, kind: 'rebuild', status: 'succeeded', params: {}, step: null, bootId: 'previous-boot', requestedAt: ago(200), updatedAt: ago(200) });
    }
    before.db.close();

    const { db } = fullSchema(path);

    expect(ids(db, 'SELECT agent_id FROM agent_token_rates')).toEqual(['going', 'shelf']);
    expect(ids(db, 'SELECT agent_id FROM agent_model_profiles')).toEqual(['going', 'shelf']);
    expect(ids(db, 'SELECT id FROM operations')).toEqual(['going-old', 'shelf-old']);
  });

  it('a prune the database refuses is left to the next start, and the others still run', () => {
    const { db, store } = fullSchema();
    agentOf(store, STAYING, 'RUNNING');
    store.addUsageAlert({ agentId: STAYING, ownerId: OWNER, at: ago(401), tokens: 1, usual: 1, told: true });
    store.addTokenAction({ id: 'ta-old', agentId: STAYING, ownerId: OWNER, kind: 'budget', at: ago(401), by: 'owner', via: 'app', why: 'Made up.', detail: {}, outcome: 'applied' });
    db.exec(`CREATE TEMP TRIGGER keep_actions BEFORE DELETE ON token_actions BEGIN SELECT RAISE(ABORT, 'keep actions'); END`);
    expect(pruneAgentRows(db)).toEqual({ usage_alerts: 1 });
    expect(db.prepare('SELECT COUNT(*) FROM token_actions').pluck().get()).toBe(1);
  });

  it('takes at most a batch of each table a start, the rest at the next', () => {
    const { db, store } = fullSchema();
    agentOf(store, STAYING, 'RUNNING');
    for (const n of [1, 2, 3]) store.addUsageAlert({ agentId: STAYING, ownerId: OWNER, at: ago(400 + n), tokens: n, usual: 1, told: true });
    expect(pruneAgentRows(db, Date.now(), 2)).toEqual({ usage_alerts: 2 });
    expect(pruneAgentRows(db, Date.now(), 2)).toEqual({ usage_alerts: 1 });
    expect(pruneAgentRows(db, Date.now(), 2)).toEqual({});
  });
});

/**
 * A pool bot a failed retire left leased to a deleted agent, a slot used up
 * for good (HB-1767): at the start (src/index.ts; test/start.test.ts runs it
 * there) the pool takes out of the pool one a downloaded copy or a move may
 * answer on, as its delete meant, and keeps any other as it is, counted: it
 * cannot be shown that nothing answers on it (review 1 #1).
 */
describe('the pool settles a lease left on a deleted agent (HB-1767)', () => {
  async function poolWorld() {
    const db = new Database(':memory:');
    onTestFinished(() => { if (db.open) db.close(); });
    const store = new Store(db);
    const secrets = new MemSecrets();
    const pool = new TelegramPoolProvisioner(db, secrets, {
      fetchImpl: async () => Response.json({ ok: true, result: true }), renameBackoffMs: [],
    });
    const leased = async (bot: string, agentId: string) => {
      await pool.addToPool(bot, `made-up-token-${bot}`, OWNER);
      db.prepare('UPDATE telegram_pool SET leased_to = ?, leased_at = ? WHERE username = ?').run(agentId, AT, bot);
    };
    const rows = () => db.prepare('SELECT username, leased_to, desired_name FROM telegram_pool ORDER BY username').all();
    return { db, store, secrets, pool, leased, rows };
  }

  it("takes out of the pool one a copy or a move may answer on, keeps any other on a deleted agent as it is, counted, and leaves a living or archived agent's", async () => {
    const w = await poolWorld();
    for (const [id, state] of [[GONE, 'DELETED'], ['copied', 'DELETED'], ['moved', 'DELETED'], [STAYING, 'RUNNING'], ['shelf', 'ARCHIVED']] as const) agentOf(w.store, id, state);
    w.store.setAgentExportedAt('copied', AT);
    w.db.prepare('UPDATE agents SET migrated_to = ? WHERE id = ?').run('Cabin (made up), 2026-12-01', 'moved');
    for (const [bot, id] of [['gonebot', GONE], ['copiedbot', 'copied'], ['movedbot', 'moved'], ['gardenbot', STAYING], ['shelfbot', 'shelf']] as const) await w.leased(bot, id);

    const refs = Object.fromEntries(w.pool.list().map(b => [b.username, b.secretRef]));
    w.store.insertChannel({ id: 'live-channel', agentId: STAYING, accountId: 'GardenBot', kind: 'telegram', secretRef: refs.gardenbot!, deepLink: 'https://t.me/GardenBot', createdAt: AT });
    const out = await w.pool.settleDeletedLeases();

    expect(out).toEqual({
      settled: [{ username: 'copiedbot', agentId: 'copied', outcome: 'retired' }, { username: 'movedbot', agentId: 'moved', outcome: 'retired' }],
      kept: { count: 1, some: [{ username: 'gonebot', agentId: GONE }] },
    });
    expect(w.rows()).toEqual([
      { username: 'gardenbot', leased_to: STAYING, desired_name: null },
      { username: 'gonebot', leased_to: GONE, desired_name: null },
      { username: 'shelfbot', leased_to: 'shelf', desired_name: null },
    ]);
    expect(await w.secrets.get(refs.copiedbot!).catch(() => undefined)).toBeUndefined();
    expect(await w.secrets.get(refs.movedbot!).catch(() => undefined)).toBeUndefined();
    expect(await w.secrets.get(refs.gonebot!)).toBe('made-up-token-gonebot');
    expect(await w.secrets.get(w.store.getChannelForAgent(STAYING)!.secretRef)).toBe('made-up-token-gardenbot');
    expect(w.pool.availableCount(OWNER)).toBe(0);
    // The archived agent's lease is marked left by it, for its restore to retire; the living agent's is not (HB-1781 review 1 #2).
    const leftBy = (bot: string) => w.db.prepare('SELECT left_to_copy FROM telegram_pool WHERE username = ?').pluck().get(bot);
    expect([leftBy('shelfbot'), leftBy('gardenbot'), leftBy('gonebot')]).toEqual(['shelf', null, null]);
    // The next start retires none again, and still counts the one kept.
    expect(await w.pool.settleDeletedLeases()).toEqual({ settled: [], kept: { count: 1, some: [{ username: 'gonebot', agentId: GONE }] } });
  });

  it('one it keeps can be taken out by hand, on Settings → Messaging, and is never given to another agent (HB-1546)', async () => {
    const w = await poolWorld();
    const { f, register } = testWorld({ store: w.store, secrets: w.secrets, localOwner: OWNER });
    await register({ channel: { pool: w.pool, release: async () => {} } as never });
    for (const [id, state] of [[GONE, 'DELETED'], [STAYING, 'RUNNING'], ['shelf', 'ARCHIVED']] as const) agentOf(w.store, id, state);
    for (const [bot, id] of [['gonebot', GONE], ['gardenbot', STAYING], ['shelfbot', 'shelf']] as const) await w.leased(bot, id);
    // A living agent's lease is its own while its channel says so (returnUnusedTelegramLeases).
    for (const { username: bot, secretRef, leasedTo: id } of w.pool.list()) {
      if (id !== GONE) w.store.insertChannel({ id: `${bot}-channel`, agentId: id!, accountId: bot, kind: 'telegram', secretRef, deepLink: `https://t.me/${bot}`, createdAt: AT });
    }
    await w.pool.settleDeletedLeases();
    const headers = { 'x-hatchabot-owner': OWNER };
    const list = async () => (await f.inject({ url: '/v1/pool', headers })).json();
    const remove = (bot: string) => f.inject({ method: 'DELETE', url: `/v1/pool/${bot}`, headers });
    expect((await list()).bots.map((b: { username: string; agentDeleted?: boolean }) => [b.username, b.agentDeleted])).toEqual([['gardenbot', undefined], ['gonebot', true], ['shelfbot', undefined]]);
    // It is some agent's, one that is archived too: refused, as before.
    for (const bot of ['gardenbot', 'shelfbot']) expect((await remove(bot)).json()).toEqual({ error: `@${bot} is leased to an agent — delete that agent first.` });
    const ref = w.pool.list().find((b) => b.username === 'gonebot')!.secretRef;
    const gone = await remove('gonebot');
    expect({ status: gone.statusCode, ...gone.json() }).toEqual({ status: 200, removed: true, availableBots: 0 });
    expect((await list()).bots.map((b: { username: string }) => b.username)).toEqual(['gardenbot', 'shelfbot']);
    expect(await w.secrets.get(ref).catch(() => undefined)).toBeUndefined();
  });

  // HB-1781 review 2 #1: the start marks on an archived agent the lease its
  // archive left (the bot its last archive operation recorded), every lease
  // of one archived before archives were recorded, and no other: a lease no
  // channel row names, orphaned by a restart in Change bot… or Add a Telegram
  // bot (HB-1791), was never polled and no copy has it.
  it('marks on an archived agent the lease its last archive recorded, every lease of one with no archive record, and no other', async () => {
    const w = await poolWorld();
    for (const id of ['attic', 'shelf']) agentOf(w.store, id, 'ARCHIVED');
    const archived = (id: string, accountId: string, at: string) => w.store.insertOperation({ id, agentId: 'attic', kind: 'archive', status: 'succeeded',
      params: { wasRunning: false, accountId }, step: 'archived', bootId: 'previous-boot', requestedAt: at, updatedAt: at });
    // Archived on its old bot, restored, then archived again on its kitchen bot, the case its own.
    archived('archive-before', 'oldatticbot', '2026-11-01T08:00:00.000Z');
    archived('archive-last', 'AtticBot', '2026-12-01T08:00:00.000Z');
    for (const [bot, id] of [['atticbot', 'attic'], ['atticspare', 'attic'], ['oldatticbot', 'attic'], ['shelfbot', 'shelf'], ['shelfspare', 'shelf']] as const) await w.leased(bot, id);
    await w.pool.settleDeletedLeases();
    const leftBy = (bot: string) => w.db.prepare('SELECT left_to_copy FROM telegram_pool WHERE username = ?').pluck().get(bot);
    expect(Object.fromEntries(['atticbot', 'atticspare', 'oldatticbot', 'shelfbot', 'shelfspare'].map((bot) => [bot, leftBy(bot)])))
      .toEqual({ atticbot: 'attic', atticspare: null, oldatticbot: null, shelfbot: 'shelf', shelfspare: 'shelf' });
    expect(w.pool.list().filter(b => b.leasedTo).map(b => b.username)).toEqual(['atticbot', 'shelfbot', 'shelfspare']);
  });

  it.each(['garden', null])('protects every spelling of a handle left to a copy during recovery (older lease: %s)', async holder => {
    const w = await poolWorld();
    agentOf(w.store, 'garden', 'STOPPED');
    await w.leased('gardenbot', 'garden');
    w.pool.markLeftToCopy('gardenbot', 'garden');
    w.db.prepare(`INSERT INTO telegram_pool (username, secret_ref, leased_to)
      VALUES ('GardenBot', 'telegram/bot/GardenBot', ?)`).run(holder);
    await w.pool.settleDeletedLeases();
    expect(w.pool.availableCount()).toBe(0);
    await expect(w.pool.provision({ agentId: 'next', agentName: 'Next', slug: 'next' })).rejects.toThrow('pool exhausted');
    // Even the previous lessee cannot pick up the other spelling.
    vi.spyOn(w.pool, 'removeFromPool').mockRejectedValue(new Error('retire refused'));
    await expect(w.pool.provision({ agentId: 'garden', agentName: 'Garden Log', slug: 'garden' })).rejects.toThrow('pool exhausted');
  });

  it.each([null, 'garden'])('refuses a claim when the other spelling belongs to a moved agent (local holder %s)', async holder => {
    const w = await poolWorld();
    agentOf(w.store, 'garden', 'STOPPED');
    agentOf(w.store, 'away', 'STOPPED');
    await w.leased('gardenbot', 'garden');
    w.db.prepare('UPDATE telegram_pool SET leased_to = ?').run(holder);
    w.store.setAgentMigratedTo('away', 'Kitchen machine');
    w.db.exec(`INSERT INTO telegram_pool (username, secret_ref, leased_to)
      VALUES ('GardenBot', 'older-key', 'away')`);
    const before = w.rows();
    await w.pool.settleDeletedLeases();
    expect(w.rows()).toEqual(before);
    const request = { agentId: 'garden', agentName: 'Garden Log', slug: 'garden', ownerId: OWNER };
    await expect(w.pool.provision(request)).rejects.toThrow('pool exhausted');
    expect(w.pool.availableCount()).toBe(0);
  });

  it('returns only the exact unused lease, leaving an already free spelling untouched', async () => {
    const w = await poolWorld();
    agentOf(w.store, 'garden', 'STOPPED');
    await w.leased('gardenbot', 'garden');
    w.db.exec(`INSERT INTO telegram_pool (username, secret_ref) VALUES ('GardenBot', 'older-ref');
      CREATE TRIGGER keep_free BEFORE UPDATE ON telegram_pool WHEN OLD.username = 'GardenBot'
      BEGIN SELECT RAISE(ABORT, 'unexpected update'); END`);
    await w.pool.settleDeletedLeases();
    expect(w.pool.list().every(b => !b.leasedTo)).toBe(true);
  });

  it('defers lease recovery when marking a legacy archive is refused', async () => {
    const w = await poolWorld();
    agentOf(w.store, 'attic', 'ARCHIVED');
    await w.leased('atticbot', 'attic');
    const log = vi.fn();
    const pool = new TelegramPoolProvisioner(w.db, w.secrets, { log });
    w.db.exec(`CREATE TRIGGER refuse_mark BEFORE UPDATE OF left_to_copy ON telegram_pool
      WHEN NEW.left_to_copy IS NOT NULL BEGIN SELECT RAISE(ABORT, 'made-up-private-mark'); END`);
    await pool.settleDeletedLeases();
    const event = 'pool.archived_leases_unmarked';
    expect(log.mock.calls).toEqual([[event, { code: 'SQLITE_CONSTRAINT_TRIGGER' }]]);
    expect(eventLabel(event, { error: 'made-up-private-mark' })).toBe('the pool bots could not be marked as left to their copies. The next start tries again.');
    const req = { agentId: 'attic', agentName: 'Attic', slug: 'attic', ownerId: OWNER };
    await expect(pool.provision(req)).rejects.toThrow('pool exhausted');
    expect(w.pool.list()[0]?.leasedTo).toBe('attic');
    expect(w.pool.availableCount()).toBe(0);
  });

  it('retains an unnamed handoff through pruning if startup could not persist its mark', async () => {
    const w = await poolWorld();
    agentOf(w.store, 'restored', 'STOPPED');
    await w.leased('gardenbot', 'restored');
    w.store.insertOperation({ id: 'handoff', agentId: 'restored', kind: 'archive', status: 'succeeded',
      params: { accountId: 'GardenBot', leaveToCopy: true }, step: 'archived', bootId: 'old', requestedAt: AT, updatedAt: AT });
    w.db.exec("CREATE TRIGGER refuse_mark BEFORE UPDATE OF left_to_copy ON telegram_pool BEGIN SELECT RAISE(ABORT, 'refused mark'); END");
    await w.pool.settleDeletedLeases();
    for (let i = 0; i < 50; i++) w.store.insertOperation({ id: `later-${i}`, agentId: 'restored', kind: 'rebuild', status: 'succeeded',
      params: {}, bootId: 'later', requestedAt: '2027-04-01', updatedAt: '2027-04-01' });
    w.store.pruneOperations('restored', Date.parse('2027-04-02'));
    w.db.exec('DROP TRIGGER refuse_mark');
    const db = new Database(w.db.serialize());
    onTestFinished(() => { db.close(); });
    const pool = new TelegramPoolProvisioner(db, w.secrets);
    await pool.settleDeletedLeases();
    expect(db.prepare('SELECT left_to_copy FROM telegram_pool').pluck().get()).toBe('restored');
    const req = { agentId: 'restored', agentName: 'Garden Log', slug: 'garden', ownerId: OWNER };
    await expect(pool.provision(req)).rejects.toThrow('pool exhausted');
  });

  it('reports a refused unused lease update with an allowlisted code and a fixed label', async () => {
    const w = await poolWorld();
    agentOf(w.store, 'garden', 'STOPPED');
    await w.leased('gardenbot', 'garden');
    const log = vi.fn();
    const pool = new TelegramPoolProvisioner(w.db, w.secrets, { log });
    w.db.exec(`CREATE TRIGGER refuse_return BEFORE UPDATE OF leased_to ON telegram_pool
      BEGIN SELECT RAISE(ABORT, 'made-up-private-value'); END`);
    await pool.settleDeletedLeases();
    const event = 'pool.unused_leases_unsettled';
    expect(log.mock.calls).toEqual([[event, { code: 'SQLITE_CONSTRAINT_TRIGGER' }]]);
    expect(eventLabel(event, { error: 'made-up-private-value' })).toBe('could not return unused Telegram pool leases at startup');
    w.db.exec('DROP TRIGGER refuse_return');
    w.db.function('refuse_return', () => { throw Object.assign(new Error('made-up-private-value'), { code: 'made-up-private-code' }); });
    w.db.exec('CREATE TRIGGER refuse_return BEFORE UPDATE OF leased_to ON telegram_pool BEGIN SELECT refuse_return(); END');
    log.mockClear();
    await pool.settleDeletedLeases();
    expect(log.mock.calls).toEqual([[event, { code: 'DATABASE_ERROR' }]]);
  });

  it('keeps unnamed leases explained by a copy, a move, a Docker hold, a mark or an interrupted archive (HB-1791)', async () => {
    const w = await poolWorld();
    for (const id of ['copied', 'moved', 'held', 'marked', 'archiving', 'restored', 'named']) {
      agentOf(w.store, id, 'STOPPED');
      await w.leased(`${id}bot`, id);
    }
    w.store.setAgentExportedAt('copied', AT);
    w.store.setAgentMigratedTo('moved', 'another machine');
    w.store.setAgentHold('held', DOCKER_HOLD, JSON.stringify({ was: 'STOPPED', at: AT }));
    w.pool.markLeftToCopy('markedbot', 'marked');
    w.store.insertOperation({ id: 'archive', agentId: 'archiving', kind: 'archive', status: 'interrupted',
      params: { accountId: 'DifferentBot' }, step: 'stopped', bootId: 'previous-boot', requestedAt: AT, updatedAt: AT });
    // An older archive recorded a copy before pool marks existed. A restore that ran
    // has cleared exported_at. The lease predates the archive and still belongs to the copy.
    w.store.insertOperation({ id: 'old-archive', agentId: 'restored', kind: 'archive', status: 'succeeded',
      params: { accountId: 'RestoredBot', leaveToCopy: true }, step: 'archived', bootId: 'previous-boot', requestedAt: AT, updatedAt: AT });
    w.store.insertChannel({ id: 'other-channel', agentId: 'copied', kind: 'telegram', accountId: 'NamedBot', secretRef: 'telegram/bot/namedbot', deepLink: 'x', createdAt: AT });
    const before = w.rows();
    await w.pool.settleDeletedLeases();
    expect(w.rows()).toEqual(before);
    const req = { agentId: 'restored', agentName: 'Garden Log', slug: 'garden', ownerId: OWNER };
    const refuseRetire = vi.spyOn(w.pool, 'removeFromPool').mockRejectedValue(new Error('refused retire'));
    await expect(w.pool.provision(req)).rejects.toThrow('pool exhausted');
    refuseRetire.mockRestore();
    for (let i = 0; i < 50; i++) w.store.insertOperation({ id: `later-${i}`, agentId: 'restored', kind: 'rebuild', status: 'succeeded',
      params: {}, step: null, bootId: 'new-boot', requestedAt: '2027-04-01', updatedAt: '2027-04-01' });
    w.store.pruneOperations('restored', Date.parse('2027-04-02'));
    expect(w.store.getOperation('old-archive')).toBeUndefined();
    const reopened = new Database(w.db.serialize());
    onTestFinished(() => { reopened.close(); });
    const nextStart = new TelegramPoolProvisioner(reopened, w.secrets);
    await nextStart.settleDeletedLeases();
    expect(nextStart.list().find(b => b.username === 'restoredbot')?.leasedTo).toBe('restored');
  });

  it('keeps a lease when a different agent handed another spelling to a copy during that lease', async () => {
    const w = await poolWorld();
    agentOf(w.store, 'garden', 'STOPPED');
    agentOf(w.store, 'other', 'STOPPED');
    await w.leased('gardenbot', 'garden');
    w.store.insertOperation({ id: 'other-archive', agentId: 'other', kind: 'archive', status: 'succeeded', params: { accountId: 'GardenBot', leaveToCopy: true },
      step: 'archived', bootId: 'old', requestedAt: AT, updatedAt: AT });
    await w.pool.settleDeletedLeases();
    expect(w.pool.list()[0]?.leasedTo).toBe('garden');
  });

  it('returns a later lease while its earlier handoff operation still exists', async () => {
    const w = await poolWorld();
    agentOf(w.store, 'restored', 'STOPPED');
    await w.leased('restoredbot', 'restored');
    w.store.insertOperation({ id: 'old-archive', agentId: 'restored', kind: 'archive', status: 'succeeded',
      params: { accountId: 'RestoredBot', leaveToCopy: true }, step: 'archived', bootId: 'previous-boot', requestedAt: AT, updatedAt: AT });
    w.db.prepare('UPDATE telegram_pool SET leased_at = ?, left_to_copy = NULL WHERE username = ?').run('2026-12-02T08:00:00.000Z', 'restoredbot');
    await w.pool.settleDeletedLeases();
    expect(w.pool.list().find(b => b.username === 'restoredbot')?.leasedTo).toBeUndefined();
  });

  // Two pollers (review 1 #1): an agent Hatchabot held while its Docker had
  // none of this machine's agents may still poll its bot from the other
  // Docker. Its delete's retire refused, the scrub takes the hold, and the
  // tombstone no longer says so: freed, the next agent polled beside it.
  // Its delete marked the lease left to the other Docker before the retire
  // (markLeftToCopy), so the start retires it as the delete meant: out of the
  // pool, its token too, never freed (HB-1781 review 1 #1). It was kept for
  // good before.
  it('retires the bot of an agent held for its other Docker whose retire failed at its delete, though the scrub took the hold: the delete marked it', async () => {
    const w = await poolWorld();
    agentOf(w.store, 'held', 'STOPPED');
    w.store.setAgentHold('held', DOCKER_HOLD, JSON.stringify({ was: 'STOPPED', at: AT }));
    await w.leased('heldbot', 'held');
    const heldRef = w.pool.list()[0]!.secretRef;
    expect(botMayAnswerElsewhere(w.store, 'held')).toBe(true);
    const said: string[] = [];
    vi.spyOn(w.pool, 'removeFromPool').mockRejectedValueOnce(new Error('database is locked (made up)'));
    await leaveBotToCopy({ pool: w.pool, release: async () => { throw new Error('a retire never releases'); } } as never, 'heldbot', 'held', (event) => { said.push(event); });
    expect(said).toEqual(['bot.retire_failed']);
    // The delete goes on: its scrub, then the tombstone.
    w.store.scrubAgentResidue('held');
    w.db.prepare(`UPDATE agents SET state = 'DELETED' WHERE id = ?`).run('held');
    expect(botMayAnswerElsewhere(w.store, 'held')).toBe(false);
    expect(w.db.prepare('SELECT left_to_copy FROM telegram_pool WHERE username = ?').pluck().get('heldbot')).toBe('held');

    expect(await w.pool.settleDeletedLeases()).toEqual({ settled: [{ username: 'heldbot', agentId: 'held', outcome: 'retired' }], kept: { count: 0, some: [] } });
    expect(w.rows()).toEqual([]);
    expect(await w.secrets.get(heldRef).catch(() => undefined)).toBeUndefined();
    expect(w.pool.availableCount(OWNER)).toBe(0);
  });

  it("leaves one a living agent's row names, said, and retires at most its limit a start, the kept ones not counted in it", async () => {
    const w = await poolWorld();
    for (const id of ['copied-a', 'copied-b', 'gone-a', 'gone-b', 'gone-c']) agentOf(w.store, id, 'DELETED');
    agentOf(w.store, STAYING, 'RUNNING');
    for (const id of ['copied-a', 'copied-b']) w.store.setAgentExportedAt(id, AT);
    for (const [bot, id] of [['copiedbot-a', 'copied-a'], ['copiedbot-b', 'copied-b'], ['agonebot', 'gone-a'], ['bgonebot', 'gone-b'], ['cgonebot', 'gone-c']] as const) await w.leased(bot, id);
    // The living agent's channel names a copied agent's bot: not the pool's to take out.
    w.db.prepare('INSERT INTO channels (id, agent_id, kind, account_id, secret_ref, deep_link, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('ch-made-up', STAYING, 'telegram', 'copiedbot-a', 'telegram/bot/copiedbot-a', 'https://t.me/copiedbot-a', AT);

    const first = await w.pool.settleDeletedLeases(1);
    expect(first.settled.map((x) => [x.username, x.outcome])).toEqual([['copiedbot-a', 'left']]);
    expect(first.settled[0]!.error).toMatch(/still connected/);
    expect(first.kept).toEqual({ count: 3, some: [{ username: 'agonebot', agentId: 'gone-a' }, { username: 'bgonebot', agentId: 'gone-b' }] });
    expect(w.rows()).toContainEqual({ username: 'copiedbot-a', leased_to: 'copied-a', desired_name: null });
    expect((await w.pool.settleDeletedLeases(2)).settled.map((x) => [x.username, x.outcome])).toEqual([['copiedbot-a', 'left'], ['copiedbot-b', 'retired']]);
  });
});

describe('a database built with fewer schema steps (HB-1661)', () => {
  // As a test builds an older schema: the member words a later step adds
  // are not on the agents table, and the start's sweep passes them by.
  it("has its deleted agents swept at the start, the tombstone's columns it lacks passed by", () => {
    const steps = SCHEMA_STEPS.filter((step) => step.n < 122);
    const db = new Database(':memory:');
    onTestFinished(() => { if (db.open) db.close(); });
    const before = new Store(db, steps);
    expect(db.prepare(`SELECT name FROM pragma_table_info('agents')`).pluck().all()).not.toContain('member_persona');
    for (const [id, state] of [[GONE, 'DELETED'], [STAYING, 'RUNNING']] as const) {
      before.insertAgent({ id, ownerId: OWNER, name: `The ${id}`, slug: id, state, aiProfileId: 'p1', hostId: 'h1', persona: 'Its own words (made up)',
        sharedMemory: true, createdAt: AT, updatedAt: AT });
      insertRow(db, 'memberships', 'agent_id', id);
    }
    const again = new Store(db, steps);
    expect(db.prepare('SELECT agent_id FROM memberships').pluck().all()).toEqual([STAYING]);
    expect(again.getAgent(GONE)?.persona).toBe('');
    expect(again.getAgent(STAYING)?.persona).toBe('Its own words (made up)');
  });

  // No schema a Store still builds on lacks a column the list clears (the
  // oldest it builds on has them all), so one is taken away here.
  it('passes by a cleared column the database lacks, and clears the rest', () => {
    const { db, store } = fullSchema();
    agentOf(store, GONE, 'DELETED');
    insertRow(db, 'memberships', 'agent_id', GONE);
    db.exec('ALTER TABLE discord_bots DROP COLUMN archived_for');
    forgetAgentRows(db, store, undefined);
    expect(db.prepare('SELECT COUNT(*) FROM memberships WHERE agent_id = ?').pluck().get(GONE)).toBe(0);
  });
});

import Database from 'better-sqlite3';
import { describe, expect, it, vi, onTestFinished } from 'vitest';
import { TelegramPoolProvisioner } from '../src/channels/telegramPool.js';
import { agentMemoryLimits } from '../src/domain/swap.js';
import { createTrace } from '../src/orchestrator/coordination/trace.js';
import { runPostureSweep } from '../src/orchestrator/health/posture.js';
import { revokedScrubTargets } from '../src/orchestrator/members/members.js';
import { localDay, snapshotDailyUsage } from '../src/orchestrator/usage/fleetUsage.js';
import { backfillModelLedger } from '../src/orchestrator/usage/modelLedger.js';
import { REMOVED_OWNER } from '../src/store/connectionStore.js';
import { OWNER_CLEANUP, type OwnerCleanup } from '../src/store/ownerCleanup.js';
import { OWNER_COLUMNS, Store } from '../src/store/store.js';
import { makeWorld, restartWorld, seedRunningAgent } from './support/world.js';
import { MemSecrets } from './helpers/memSecrets.js';

/**
 * Deleting an account (AccountStore.deleteLocalAccount, the route
 * DELETE /v1/local-accounts/:id) takes what is only that person's from every
 * feature's tables, by each table's own store, in the delete's transaction:
 * their "Report a problem" drafts, preferences, Recommended dismissals and
 * management proposals were kept for good before (HB-1742). What another
 * account or the machine needs stays: the billing history of the account's
 * deleted agents, a Google token still being ended. OWNER_CLEANUP
 * (src/store/ownerCleanup.ts) says, for every column of the schema that holds
 * an owner or an account, which. Made-up data only.
 */
const LEAVING = 'acct-leaving';
const STAYING = 'acct-staying';
const DAY = '2026-12-01';
const AT = `${DAY}T08:00:00.000Z`;

/** Every table, the Telegram pool's (which its own module makes) too. */
function fullSchema(): { db: Database.Database; store: Store } {
  const db = new Database(':memory:');
  onTestFinished(() => { db.close(); });
  const store = new Store(db);
  new TelegramPoolProvisioner(db, new MemSecrets());
  for (const id of [LEAVING, STAYING]) {
    store.insertLocalAccount({ id, username: id, pwHash: 'made-up-hash', pwSalt: 'made-up-salt', hostOwner: false, disabled: false, createdAt: AT });
  }
  return { db, store };
}

const key = (e: { table: string; column: string }) => `${e.table}.${e.column}`;
/**
 * What may name an account or a person: OWNER_COLUMNS's pattern, and any
 * column for an account, a user, a member, a person, whom something is for,
 * a sign-in's subject or an address. The cheap early warning: the value test
 * below ("is left only in columns the registry keeps") is the property.
 */
const ACCOUNT_SHAPED = /owner|account|user|member|person|_by$|_for$|^sub$|email/;

function columnsOf(db: Database.Database): string[] {
  const tables = (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all() as Array<{ name: string }>).map((t) => t.name);
  return tables.flatMap((t) => (db.prepare(`PRAGMA table_info("${t}")`).all() as Array<{ name: string }>).map((c) => `${t}.${c.name}`));
}

/** The columns of this schema that name an owner or an account and that OWNER_CLEANUP does not decide. */
function undecided(db: Database.Database): string[] {
  const named = new Set(OWNER_CLEANUP.map(key));
  return columnsOf(db).filter((c) => ACCOUNT_SHAPED.test(c.split('.')[1]!) && !named.has(c));
}

let made = 0;
/** One row of `table` whose `column` is `owner`; every other column it must have, made up. */
function insertRow(db: Database.Database, table: string, column: string, owner: string): void {
  const cols = db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string; type: string; notnull: number; dflt_value: unknown; pk: number }>;
  const rowid = cols.filter((c) => c.pk).length === 1 && cols.some((c) => c.pk && /^INTEGER$/i.test(c.type));
  const values: Record<string, unknown> = {};
  for (const c of cols) {
    if (c.name === column) values[c.name] = owner;
    else if (c.pk && rowid) continue;
    else if (c.pk || (c.notnull && c.dflt_value === null)) {
      made += 1;
      values[c.name] = /INT/i.test(c.type) ? made : /REAL/i.test(c.type) ? made + 0.5 : /BLOB/i.test(c.type) ? Buffer.from(`made up ${made}`) : `made-up-${made}`;
    }
  }
  const names = Object.keys(values);
  db.prepare(`INSERT INTO "${table}" (${names.map((n) => `"${n}"`).join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(...Object.values(values));
}

/** The entries that name an account's id, and a row for each, of both accounts (first_account holds one row: the leaving one's). */
function rowEverywhere(db: Database.Database): OwnerCleanup[] {
  const ids = OWNER_CLEANUP.filter((e) => !('notAnId' in e));
  for (const e of ids) {
    insertRow(db, e.table, e.column, LEAVING);
    if (e.table !== 'first_account') insertRow(db, e.table, e.column, STAYING);
  }
  return ids;
}

const count = (db: Database.Database, e: OwnerCleanup, owner: string) =>
  (db.prepare(`SELECT COUNT(*) AS n FROM "${e.table}" WHERE "${e.column}" = ?`).get(owner) as { n: number }).n;

/** Every row of every table, as text, in a fixed order. */
function everyRow(db: Database.Database): Record<string, string[]> {
  const tables = (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`).all() as Array<{ name: string }>).map((t) => t.name);
  return Object.fromEntries(tables.map((t) => [t, (db.prepare(`SELECT * FROM "${t}"`).all() as unknown[]).map((r) => JSON.stringify(r)).sort()]));
}

/** Every column of every table with a value that holds `text` anywhere in it (an id inside JSON or a seat's name too). */
function columnsHolding(db: Database.Database, text: string): string[] {
  return columnsOf(db).filter((c) => {
    const [t, col] = c.split('.') as [string, string];
    return !!db.prepare(`SELECT 1 FROM "${t}" WHERE instr(CAST("${col}" AS TEXT), ?) > 0 LIMIT 1`).get(text);
  });
}

/** An agent row, made up, of an owner, in a state. */
function agentOf(store: Store, id: string, ownerId: string, state: 'RUNNING' | 'DELETED', more: Record<string, unknown> = {}): void {
  store.insertAgent({ id, ownerId, name: id, slug: id, state, aiProfileId: 'p1', hostId: 'h1', persona: '', sharedMemory: false, createdAt: AT, updatedAt: AT, ...more } as never);
}

/** Three readings of an agent, an hour apart, in the local day of `now`, and a time six hours into it. */
function readingsToday(store: Store, agentIds: string[]): number {
  const start = Date.parse(localDay(Date.parse(AT)).startIso);
  for (const id of agentIds) for (const [h, total] of [[1, 100], [2, 300], [3, 600]] as const) store.addTokenSample(id, 'p1', new Date(start + h * 3_600_000).toISOString(), total);
  return start + 6 * 3_600_000;
}

/** A set_model card the owner confirmed, about one of their agents: what the ledger's backfill reads at every start. */
function confirmedModelCard(store: Store, id: string, ownerId: string, agentId: string, atMs: number): void {
  store.mgmtCards.putMgmtProposal({ id, ownerId, status: 'pending', createdAtMs: atMs - 60_000, expiresAtMs: atMs + 3_600_000,
    tool: 'set_model', resolved: { agentId, agentName: agentId, model: 'claude-sonnet-5' }, summary: 'Made up.' } as never);
  store.mgmtCards.resolveMgmtProposal(id, 'confirmed', atMs);
  store.mgmtCards.setMgmtProposalOutcome(id, '✅ Switched (made up).', 'confirmed');
}

describe('deleting an account takes what is only theirs (HB-1742)', () => {
  it("takes the account's drafts, preferences, dismissals, proposals, the words it gave about its agents and their spike warnings, keeps its deleted agent's billing history and the work still owed, and leaves another account's", () => {
    const { db, store } = fullSchema();
    for (const owner of [LEAVING, STAYING]) {
      store.addProblemReport({ id: `draft-${owner}`, ownerId: owner, by: 'person', title: 'The meal planner forgets the list', body: 'Made up for a test.', createdAt: AT });
      store.setOwnerPref(owner, 'ownBotsOnly', '1');
      store.dismissRecommendation(owner, 'right-size:meals', 'made-up-fingerprint', AT);
      store.mgmtCards.putMgmtProposal({ id: `card-${owner}`, ownerId: owner, status: 'pending', createdAtMs: Date.now(), expiresAtMs: Date.now() + 3_600_000 });
    }
    // Its agent, deleted first (the route refuses an account with a live one): what it cost stays on its days.
    store.insertAgent({ id: 'meals', ownerId: LEAVING, name: 'Meal Planner', slug: 'meal-planner', state: 'DELETED', aiProfileId: 'p1', hostId: 'h1',
      persona: '', sharedMemory: false, createdAt: AT, updatedAt: AT });
    store.addTokenSample('meals', 'p1', AT, 100);
    store.setCostDays('meals', new Map([[DAY, 2]]));
    // The words each account gave about its own deleted agent: a model switch's why, a budget's why, an incident's text.
    agentOf(store, 'old-garden', STAYING, 'DELETED');
    for (const [agentId, owner] of [['meals', LEAVING], ['old-garden', STAYING]] as const) {
      store.modelLedger.addModelChange({ id: `mc-${owner}`, agentId, ownerId: owner, to: 'claude-sonnet-5', at: AT, by: 'owner', via: 'app', source: 'model', why: 'Cheaper for the weekly plan (made up).', outcome: 'pending' });
      store.addTokenAction({ id: `ta-${owner}`, agentId, ownerId: owner, kind: 'budget', at: AT, by: 'owner', via: 'app', why: 'Keep it under five (made up).', detail: { to: { usd: 5 } }, outcome: 'applied' });
      store.openTokenIncident({ id: `ti-${owner}`, agentId, ownerId: owner, kind: 'tool-loop', key: 'made-up', openedAt: AT, updatedAt: AT, count: 3, text: 'It looped (made up).', fix: 'Made up.' });
      // A spike warning, which stays with its deleted agent (AGENT_CLEANUP) until its account goes.
      store.addUsageAlert({ agentId, ownerId: owner, at: AT, tokens: 900, usual: 100, told: true });
    }
    // A Google token Google has yet to confirm ended: the pass goes on asking.
    store.recordConnectionCleanup({ ownerId: LEAVING, secretRef: 'connection/leaving', kind: 'google', email: 'leaving@example.com', clientId: null });

    store.deleteLocalAccount(LEAVING);

    expect(store.localAccount(LEAVING)).toBeUndefined();
    expect(store.listProblemReports(LEAVING)).toEqual([]);
    expect(store.getOwnerPref(LEAVING, 'ownBotsOnly')).toBeUndefined();
    expect(store.recommendationDismissals(LEAVING).size).toBe(0);
    expect(store.getMgmtProposal(`card-${LEAVING}`)).toBeUndefined();
    expect(store.modelLedger.listModelChanges({ ownerId: LEAVING })).toEqual([]);
    expect(store.listTokenActions({ ownerId: LEAVING })).toEqual([]);
    expect(store.listTokenIncidents({ ownerId: LEAVING })).toEqual([]);
    expect(store.usageAlertsSince('2026-01-01', { ownerId: LEAVING })).toEqual([]);
    // Another account's, untouched.
    expect(store.modelLedger.listModelChanges({ ownerId: STAYING }).map((c) => c.id)).toEqual([`mc-${STAYING}`]);
    expect(store.listTokenActions({ ownerId: STAYING }).map((a) => a.id)).toEqual([`ta-${STAYING}`]);
    expect(store.listTokenIncidents({ ownerId: STAYING }).map((i) => i.id)).toEqual([`ti-${STAYING}`]);
    expect(store.usageAlertsSince('2026-01-01', { ownerId: STAYING }).map((x) => x.agentId)).toEqual(['old-garden']);
    expect(store.listProblemReports(STAYING).map((r) => r.id)).toEqual([`draft-${STAYING}`]);
    expect(store.getOwnerPref(STAYING, 'ownBotsOnly')).toBe('1');
    expect([...store.recommendationDismissals(STAYING)]).toEqual([['right-size:meals', 'made-up-fingerprint']]);
    expect(store.getMgmtProposal(`card-${STAYING}`)).toMatchObject({ ownerId: STAYING, status: 'pending' });
    // Kept: the deleted agent's billing history, and the token still being ended, now nobody's.
    expect(store.latestTokenTotal('meals')).toBe(100);
    expect(store.costBetween(DAY, DAY).get('meals')).toBe(2);
    expect(db.prepare(`SELECT owner_id, secret_ref FROM connection_cleanups`).all()).toEqual([{ owner_id: REMOVED_OWNER, secret_ref: 'connection/leaving' }]);
  });

  it("takes its classes and leaves no agent naming one of them, as deleting a class does, each keeping the class's limits it ran on as its own", () => {
    const { store } = fullSchema();
    store.upsertAgentClass({ id: 'light', ownerId: LEAVING, name: 'Light', model: 'claude-sonnet-5', memoryCap: '8g', swapAllowance: '2g' });
    store.upsertAgentClass({ id: 'heavy', ownerId: STAYING, name: 'Heavy', model: 'claude-opus-4-8', memoryCap: '6g', swapAllowance: '1g' });
    // Rows an older release could leave: another account's agents naming the leaving account's class.
    for (const [id, classId] of [['garden', 'light'], ['pond', 'light'], ['budget', 'heavy']] as const) {
      agentOf(store, id, STAYING, 'RUNNING');
      expect(store.setAgentClassIf(id, null, classId)).toBe(true);
    }
    store.setAgentMemoryCap('pond', '4g'); // its own cap, under the class's swap
    const limits = (id: string) => agentMemoryLimits(store, store.getAgent(id)!, {});
    const before = Object.fromEntries(['garden', 'pond', 'budget'].map((id) => [id, limits(id)]));
    expect(before).toEqual({ garden: { memory: '8g', swap: '2g' }, pond: { memory: '4g', swap: '2g' }, budget: { memory: '6g', swap: '1g' } });

    store.deleteLocalAccount(LEAVING);

    expect(store.listAllAgentClasses().map((c) => c.id)).toEqual(['heavy']);
    expect(store.getAgent('garden')?.classId).toBeUndefined();
    expect(store.getAgent('pond')?.classId).toBeUndefined();
    expect(store.getAgent('budget')?.classId).toBe('heavy');
    // What each runs on is what it ran on: the class's where it had none, its own where it had.
    expect(Object.fromEntries(['garden', 'pond', 'budget'].map((id) => [id, limits(id)]))).toEqual(before);
    expect(store.getAgent('garden')).toMatchObject({ memoryCap: '8g', swapAllowance: '2g' });
    expect(store.getAgent('pond')).toMatchObject({ memoryCap: '4g', swapAllowance: '2g' });
    // Another account's class is not copied onto its members: it still holds.
    expect(store.getAgent('budget')?.memoryCap).toBeUndefined();
    expect(store.getAgent('budget')?.swapAllowance).toBeUndefined();
  });

  it('settles detach holds before inheriting a deleted account’s class limits (HB-1819)', () => {
    const { store } = fullSchema();
    store.upsertAgentClass({ id: 'light', ownerId: LEAVING, name: 'Light', aiProfileId: 'p1', memoryCap: '8g', swapAllowance: '2g' });
    for (const [id, aiProfileId] of [['garden', 'other'], ['pond', 'p1']] as const) {
      agentOf(store, id, STAYING, 'RUNNING', { aiProfileId });
      store.setAgentClassIf(id, null, 'light');
      store.setAgentHold(id, 'class-detach', 'light');
    }
    // A refused decision rolls the account deletion back, including all holds.
    const fail = vi.spyOn(store, 'setAgentClassIf').mockImplementationOnce(() => { throw Error('fixture disk full'); });
    expect(() => store.deleteLocalAccount(LEAVING)).toThrow('fixture disk full');
    fail.mockRestore();
    expect(store.agentHolds('class-detach')).toHaveLength(2);
    expect(store.getAgentClass('light')).toBeDefined();
    store.deleteLocalAccount(LEAVING);
    expect(store.getAgent('garden')?.memoryCap).toBeUndefined();
    expect(store.getAgent('garden')?.swapAllowance).toBeUndefined();
    expect(store.getAgent('pond')).toMatchObject({ memoryCap: '8g', swapAllowance: '2g' });
    expect(store.agentHolds('class-detach')).toEqual([]);
  });

  it.each(['retry', 'restart'])('applies a surviving container’s limits after account deletion on %s (HB-1819)', async how => {
    let w = await makeWorld(STAYING);
    await seedRunningAgent(w, { id: 'garden', owner: STAYING });
    const { store, provider } = w;
    store.insertLocalAccount({ id: LEAVING, username: 'leaving', pwHash: '', pwSalt: '', hostOwner: false, disabled: false, createdAt: AT });
    store.upsertAgentClass({ id: 'light', ownerId: LEAVING, name: 'Light', aiProfileId: 'other', memoryCap: '8g', swapAllowance: '2g' });
    store.setAgentClassIf('garden', null, 'light');
    store.setAgentHold('garden', 'class-detach', 'light');
    const ref = store.getAgent('garden')!.runtimeRef!;
    await provider.updateMemory(ref, '8g', '2g');
    vi.stubEnv('HATCHABOT_AGENT_MEMORY', '5g');
    vi.stubEnv('HATCHABOT_AGENT_SWAP', '1g');
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const fail = vi.spyOn(Store.prototype, 'setAgentClassIf').mockImplementationOnce(() => { throw Error('fixture disk full'); });
    try {
      w = await restartWorld(w);
      await w.routes!.resumeOperations();
      const update = vi.spyOn(provider, 'updateMemory');
      // A failure after the cleanup wrote its rows must also roll back its provider work.
      expect(() => w.store.transact(() => { w.store.deleteLocalAccount(LEAVING); throw Error('rollback'); })).toThrow('rollback');
      expect(w.store.agentHold('garden', 'class-detach')).toBe('light');
      expect(w.store.agentHold('garden', 'class-limits')).toBeUndefined();
      expect(update).not.toHaveBeenCalled();
      w.store.deleteLocalAccount(LEAVING);
      expect(w.store.agentHold('garden', 'class-limits')).toBe('light');
      expect(w.store.getAgent('garden')?.classId).toBeUndefined();
      if (how === 'restart') {
        w = await restartWorld(w);
        await w.routes!.resumeOperations();
      }
      await vi.advanceTimersByTimeAsync(10_000);
      expect(update.mock.calls).toEqual([[ref, '5g', '1g']]);
      expect(w.store.agentHold('garden', 'class-limits')).toBeUndefined();
    } finally {
      fail.mockRestore();
      await w.routes?.stop();
      await w.f.close();
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }
  });

  it("the machine's passes after the delete write none of a removed account's rows back, and still write another owner's", () => {
    const { db, store } = fullSchema();
    const IDENTITY = 'user-made-up-sub'; // a Google account: no local account, and never removed by this delete
    agentOf(store, 'garden', STAYING, 'RUNNING');
    for (const [id, owner] of [['meals', LEAVING], ['old-garden', STAYING], ['den', IDENTITY]] as const) agentOf(store, id, owner, 'DELETED');
    const now = readingsToday(store, ['meals', 'old-garden', 'den']);
    confirmedModelCard(store, 'card-model', LEAVING, 'meals', now - 3_600_000);
    snapshotDailyUsage(store, now);
    runPostureSweep(store, { authMode: 'accounts' });
    store.upsertPostureSnapshot(LEAVING, DAY, ['made-up-risk']);
    expect(backfillModelLedger(store, now)).toBe(1);
    expect(store.listUsageSnapshots(LEAVING).length).toBeGreaterThan(0);

    store.deleteLocalAccount(LEAVING);
    // The sampler's pass (every few minutes), the daily posture sweep and the ledger's start-up backfill.
    snapshotDailyUsage(store, now + 600_000);
    runPostureSweep(store, { authMode: 'accounts' });
    backfillModelLedger(store, now + 600_000);

    expect(store.listUsageSnapshots(LEAVING)).toEqual([]);
    expect(store.latestPostureSnapshotBefore(LEAVING, '2999-01-01')).toBeUndefined();
    expect(store.modelLedger.listModelChanges({ ownerId: LEAVING })).toEqual([]);
    expect(columnsHolding(db, LEAVING).filter((c) => /usage_snapshots|posture_snapshots|model_changes|mgmt_proposals/.test(c))).toEqual([]);
    // Another account's deleted agent, and a Google owner's, still have their day.
    const usedToday = (owner: string) => store.listUsageSnapshots(owner).find((s) => s.day === localDay(now).day)?.usedTokens;
    expect(usedToday(STAYING)).toBe(500);
    expect(usedToday(IDENTITY)).toBe(500);
  });

  it("takes a row of every table it forgets from or sign-in holds, keeps every other, and leaves another account's", () => {
    const { db, store } = fullSchema();
    const ids = rowEverywhere(db);

    store.deleteLocalAccount(LEAVING);

    expect(ids.filter((e) => count(db, e, LEAVING) > 0).map(key), 'left of the deleted account').toEqual(ids.filter((e) => 'keep' in e).map(key));
    expect(ids.filter((e) => e.table !== 'first_account' && count(db, e, STAYING) !== 1).map(key), "another account's taken").toEqual([]);
  });

  it('a step that fails part-way through leaves every row of every table, and the account, as they were', () => {
    const { db, store } = fullSchema();
    rowEverywhere(db);
    const { token } = store.createCliToken(LEAVING, 'made-up laptop');
    // Steps run before it and after it.
    const steps = OWNER_CLEANUP.filter((e) => 'forget' in e).map((e) => e.table);
    expect(steps.indexOf('usage_snapshots')).toBeGreaterThan(0);
    expect(steps.indexOf('usage_snapshots')).toBeLessThan(steps.length - 1);
    const before = everyRow(db);
    db.exec(`CREATE TEMP TRIGGER keep_usage BEFORE DELETE ON usage_snapshots BEGIN SELECT RAISE(ABORT, 'keep usage'); END`);

    expect(() => store.deleteLocalAccount(LEAVING)).toThrow('keep usage');

    expect(everyRow(db)).toEqual(before);
    expect(store.localAccount(LEAVING)?.username).toBe(LEAVING);
    expect(store.ownerForCliToken(token)).toBe(LEAVING);
  });

  it("keeps a removed person's revoked seat on another account's agent, so a restore of an older backup takes them off it again", () => {
    const { store } = fullSchema();
    agentOf(store, 'garden', STAYING, 'RUNNING');
    store.insertMembership({ id: 'seat', agentId: 'garden', userId: LEAVING, role: 'user', status: 'active', displayName: 'Robin (made up)', invitedBy: STAYING });
    expect(store.bindMemberIdentity('garden', LEAVING, 'discord', '100000000000000001')).toBe(true);
    store.members.revokeMembership('garden', LEAVING);

    store.deleteLocalAccount(LEAVING);

    expect(revokedScrubTargets(store, 'garden').people).toEqual([{ userId: LEAVING, name: 'Robin (made up)', ids: ['100000000000000001'] }]);
    // And the registry says why, so nobody "cleans" them (HB-1742 review).
    for (const k of ['memberships.user_id', 'member_identities.user_id', 'memberships.channel_user_id', 'member_identities.channel_user_id']) {
      const e = OWNER_CLEANUP.find((x) => key(x) === k)!;
      expect('keep' in e ? e.keep : 'notAnId' in e ? e.notAnId : '', k).toContain('revokedScrubTargets');
    }
  });

  it("does not re-scrub an id an active seat holds again, so a restore cannot lock out the person who is back (HB-2100)", () => {
    const { store } = fullSchema();
    agentOf(store, 'garden', STAYING, 'RUNNING');
    const RETURNER = 'acct-returner';
    store.insertLocalAccount({ id: RETURNER, username: RETURNER, pwHash: 'made-up-hash', pwSalt: 'made-up-salt', hostOwner: false, disabled: false, createdAt: AT });
    // Removed on one seat (which keeps the id, as the test above), then back on a
    // fresh seat with the same Discord id.
    store.insertMembership({ id: 'seat-old', agentId: 'garden', userId: LEAVING, role: 'user', status: 'active', displayName: 'Robin (made up)', invitedBy: STAYING });
    expect(store.bindMemberIdentity('garden', LEAVING, 'discord', '100000000000000001')).toBe(true);
    store.members.revokeMembership('garden', LEAVING);
    store.insertMembership({ id: 'seat-new', agentId: 'garden', userId: RETURNER, role: 'user', status: 'active', displayName: 'Robin (made up)', invitedBy: STAYING });
    expect(store.bindMemberIdentity('garden', RETURNER, 'discord', '100000000000000001')).toBe(true);
    // The restore re-scrubs the people removed since the backup; it must leave an
    // id an active seat now holds, or the person who is back is locked off the agent.
    const scrub = revokedScrubTargets(store, 'garden');
    expect(scrub.targets.map((t) => t.id)).not.toContain('100000000000000001');
    expect(scrub.people).toEqual([]);
  });

  it("after the delete and the machine's next passes, the removed id is left only in columns the registry keeps", () => {
    const { db, store } = fullSchema();
    // What the account did, written by the stores' own operations: its id lands wherever they put it.
    agentOf(store, 'garden', STAYING, 'RUNNING');
    agentOf(store, 'meals', LEAVING, 'DELETED');
    const now = readingsToday(store, ['meals', 'garden']);
    store.addProblemReport({ id: 'draft', ownerId: LEAVING, by: 'person', title: 'The list is gone (made up)', body: 'Made up.', createdAt: AT });
    store.setOwnerPref(LEAVING, 'ownBotsOnly', '1');
    store.dismissRecommendation(LEAVING, 'right-size:meals', 'made-up-fingerprint', AT);
    store.mgmtCards.putMgmtProposal({ id: 'card', ownerId: LEAVING, status: 'pending', createdAtMs: now, expiresAtMs: now + 3_600_000 });
    confirmedModelCard(store, 'card-model', LEAVING, 'meals', now - 3_600_000);
    store.upsertAgentClass({ id: 'light', ownerId: LEAVING, name: 'Light', memoryCap: '8g' });
    store.addAgentTodo(LEAVING, 'Plan the week (made up)');
    store.setOperatorProfile(LEAVING, 'Made up.');
    store.setAgentSeen(LEAVING, 'garden', now);
    store.setAccountTelegram(LEAVING, '555');
    store.setAccountTelegram(LEAVING, null);
    store.upsertPostureSnapshot(LEAVING, DAY, ['made-up-risk']);
    store.upsertUsageSnapshot(LEAVING, { day: DAY, totalTokens: 100, byBilling: {} });
    store.modelLedger.addModelChange({ id: 'mc', agentId: 'meals', ownerId: LEAVING, to: 'claude-sonnet-5', at: AT, by: 'owner', via: 'app', source: 'model', why: 'Made up.', outcome: 'pending' });
    store.addTokenAction({ id: 'ta', agentId: 'meals', ownerId: LEAVING, kind: 'budget', at: AT, by: 'owner', via: 'app', why: 'Made up.', detail: {}, outcome: 'applied' });
    store.openTokenIncident({ id: 'ti', agentId: 'meals', ownerId: LEAVING, kind: 'tool-loop', key: 'made-up', openedAt: AT, updatedAt: AT, count: 1, text: 'Made up.', fix: 'Made up.' });
    store.setBudget('meals', LEAVING, 5, 'warn', AT, 'owner');
    store.setSpendAlert('meals', LEAVING, 1, AT, 'owner');
    store.addUsageAlert({ agentId: 'meals', ownerId: LEAVING, at: AT, tokens: 900, usual: 100, told: false });
    store.recordSecurity('made.up', LEAVING, { username: LEAVING });
    store.addSecurityNotice({ id: 'notice', ownerId: STAYING, kind: 'made-up', aboutOwner: LEAVING, text: 'Made up.' });
    store.createCliToken(LEAVING, 'made-up laptop');
    // A seat on another account's agent, revoked (the delete refuses an active one), and a window for it to pair.
    store.insertMembership({ id: 'seat', agentId: 'garden', userId: LEAVING, role: 'user', status: 'revoked', channelUserId: '555', invitedBy: STAYING });
    store.members.openPairingWindow('garden', new Date(now + 3_600_000).toISOString(), LEAVING, { kind: 'telegram' });
    // The three columns that hold it as part of a value: a timeline event, an operation's params, a kept watch.
    createTrace({ store, info: () => {} })('garden')('webchat.turn', { userId: LEAVING });
    store.insertOperation({ id: 'op-migrate', agentId: 'garden', kind: 'migrate', requestedBy: STAYING, requestedAt: AT, params: { ownerId: LEAVING }, status: 'succeeded', bootId: 'boot', updatedAt: AT });
    store.setAgentHold('garden', 'first-contact', JSON.stringify([{ seat: 'seat', generation: 'g1', forUserId: LEAVING, kind: 'telegram', accountId: 'a1', excludeIds: [], openedAt: now, left: 3_600_000, down: false, at: now }]));
    const before = columnsHolding(db, LEAVING);

    store.deleteLocalAccount(LEAVING);
    snapshotDailyUsage(store, now + 600_000);
    runPostureSweep(store, { authMode: 'accounts' });
    backfillModelLedger(store, now + 600_000);

    const kept = new Set(OWNER_CLEANUP.filter((e) => 'keep' in e).map(key));
    const left = columnsHolding(db, LEAVING);
    expect(left.filter((c) => !kept.has(c)), 'the removed id left in a column OWNER_CLEANUP does not keep: a step for it, or a keep entry and why').toEqual([]);
    // The scan sees what it should: what was written, and what stays.
    expect(before).toEqual(expect.arrayContaining(['problem_reports.owner_id', 'mgmt_proposals.record', 'usage_snapshots.owner_id', 'token_actions.owner_id', 'agent_classes.owner_id', 'agent_events.detail', 'operations.params', 'agent_holds.value']));
    expect(left).toEqual(expect.arrayContaining(['agents.owner_id', 'memberships.user_id', 'pairing_windows.opened_for', 'security_log.owner_id']));
  });
});

describe('the clean-up registry (HB-1742)', () => {
  it('decides every column of the schema that names an owner or an account, once each, with a step, sign-in\'s own statement or a reason', () => {
    const { db } = fullSchema();
    const named = OWNER_CLEANUP.map(key);
    expect(named.filter((k, i) => named.indexOf(k) !== i), 'named twice').toEqual([]);
    expect(undecided(db), 'add these to OWNER_CLEANUP in src/store/ownerCleanup.ts: a step that deletes the account\'s rows, or why they stay').toEqual([]);
    expect(named.filter((c) => !columnsOf(db).includes(c)), 'gone from the schema').toEqual([]);
    for (const e of OWNER_CLEANUP) {
      const said = 'keep' in e ? e.keep : 'account' in e ? e.account : 'notAnId' in e ? e.notAnId : 'a step';
      expect(said.trim(), key(e)).not.toBe('');
    }
  });

  it('fails on a new table with an owner column it does not decide', () => {
    const { db } = fullSchema();
    db.exec(`CREATE TABLE made_up_notes (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, note TEXT)`);
    db.exec(`CREATE TABLE made_up_agent_notes (id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, member_id TEXT, text TEXT)`);
    db.exec(`ALTER TABLE agents ADD COLUMN made_up_account TEXT`);
    db.exec(`ALTER TABLE agents ADD COLUMN made_up_for TEXT`);
    expect(undecided(db)).toEqual(['agents.made_up_account', 'agents.made_up_for', 'made_up_agent_notes.member_id', 'made_up_notes.owner_id']);
  });

  it('decides every column the first account\'s adoption moves (OWNER_COLUMNS)', () => {
    const named = new Set(OWNER_CLEANUP.map(key));
    expect(OWNER_COLUMNS.map(key).filter((k) => !named.has(k))).toEqual([]);
  });
});

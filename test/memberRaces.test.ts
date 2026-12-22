import { onCommand } from './helpers/modelCommands.js';
import { knocking } from './helpers/knocking.js';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { LOCAL_OWNER } from '../src/api/principal.js';
import { claimFirstContact } from '../src/orchestrator/members/claim.js';
import { createInvitations } from '../src/orchestrator/members/invitations.js';
import { checkInvite, createInvite } from '../src/orchestrator/members/invite.js';
import { admitMember, AdmitError } from '../src/orchestrator/members/members.js';
import { MockProvider } from '../src/providers/mockProvider.js';
import { pairingSeat } from '../src/store/memberStore.js';
import { Store } from '../src/store/store.js';
import { fresh } from './helpers/oneAgentStore.js';
import { provisionRunning } from './helpers/provisionRunning.js';

/**
 * Member claims, Telegram linking, a window's renewal and an app join, each
 * with a second writer at the moment between what it decided on and what it
 * writes (HB-1708): another connection to the same database file (a second
 * process in a deploy's overlap, or the same process's other owner). The
 * people, bots and ids are made up.
 */

/** A database file, this process's Store on it, and another connection that never waits for a lock. */
function twoConnections(make: (path: string) => Store = (path) => new Store(new Database(path))) {
  const dir = mkdtempSync(join(tmpdir(), 'hb-member-races-'));
  const path = join(dir, 'hatchabot.db');
  const store = make(path);
  store.rawDb().pragma('busy_timeout = 0');
  const other = new Database(path, { timeout: 0 });
  onTestFinished(() => {
    other.close();
    store.rawDb().close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { store, other, path };
}

/**
 * `act` (another connection's write) at the last moment before this store
 * writes: as its next transaction begins, or, outside one, as its next write
 * statement runs. Once.
 */
function justBeforeNextWrite(store: Store, act: () => void): { acted: () => boolean } {
  let armed = true;
  const fire = () => { if (armed) { armed = false; act(); } };
  const transact = store.transact.bind(store);
  vi.spyOn(store, 'transact').mockImplementation(((fn: () => unknown, mode?: 'deferred' | 'immediate') => {
    fire();
    return transact(fn, mode);
  }) as Store['transact']);
  const db = store.rawDb();
  const prepare = db.prepare.bind(db);
  vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
    const stmt = prepare(sql);
    if (armed && !stmt.readonly) {
      const run = stmt.run.bind(stmt);
      vi.spyOn(stmt, 'run').mockImplementationOnce((...args: unknown[]) => { fire(); return run(...(args as [])); });
    }
    return stmt;
  }) as typeof db.prepare);
  return { acted: () => !armed };
}

/** Arm a competing database write after the provider has approved, before the binding transaction. */
function afterApproval(store: Store, provider: MockProvider, act: () => void) {
  let race: ReturnType<typeof justBeforeNextWrite> | undefined;
  onCommand(provider, args => {
    if (args[0] === 'pairing' && args[1] === 'approve') race = justBeforeNextWrite(store, act);
  });
  return { acted: () => race?.acted() === true };
}

/**
 * Date.now as the claim's own sleeps move it, put back when the test ends: a
 * window's deadline is never reached by the real clock, however loaded the
 * machine (HB-1631).
 */
function fakeClock(): { sleep: (ms: number) => Promise<void> } {
  const real = Date.now;
  let clock = real();
  Date.now = () => clock;
  onTestFinished(() => { Date.now = real; });
  return { sleep: async (ms) => { clock += ms; } };
}

/** A running agent of `owner`'s with its owner seat, unlinked, on `provider`. */
async function ownersAgent(store: Store, provider: MockProvider, id = 'a1', owner = 'owner-one'): Promise<string> {
  const { runtimeRef } = await provisionRunning(provider, { agentId: id, slug: id, workspace: { files: {}, configPatch: { agentId: id, authMode: 'api-key' } }, env: {} });
  store.insertAgent({ id, ownerId: owner, name: id, slug: id, state: 'RUNNING', aiProfileId: 'p', hostId: 'h', runtimeRef, persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now' });
  store.insertMembership({ id: `seat-${id}`, agentId: id, userId: owner, role: 'owner', status: 'active' });
  return runtimeRef;
}

/** The runtime's approval of `id` taken back (scrubApproval / removeUnboundChannelAccess), on `account` when named. */
const scrubbed = (provider: MockProvider, id: string, account?: string) => provider.execLog.filter((a) => a[0] === 'sh-volume'
  && a[1]!.includes('delete from channel_pairing_allow_entries') && a[1]!.includes(`"${id}"`) && (!account || a[1]!.includes(account)));

/** Does this connection hold SQLite's writer lock? Asked of the other connection, which may not take it. */
const lockedOut = (other: Database.Database): boolean => {
  try { other.transaction(() => {}).immediate(); return false; } catch (e) {
    if (/locked|busy/i.test(String(e))) return true;
    throw e;
  }
};

describe('a first-contact claim rechecks what it decided on under the writer lock after the approval (HB-1708)', () => {
  it.each([
    ['two owners\' windows', 'owner-two'],
    ['one owner\'s windows on two new agents', 'owner-one'],
  ] as const)('%s that name nobody, the same person knocking at both bots: one binds them, the other takes its approval back', async (_how, secondOwner) => {
    const SENDER = '57001';
    const first = twoConnections();
    // The second agent's claim runs on a connection of its own.
    const second = new Store(new Database(first.path));
    second.rawDb().pragma('busy_timeout = 0');
    onTestFinished(() => { second.rawDb().close(); });
    const provider = new MockProvider();
    const refs = { a1: await ownersAgent(first.store, provider, 'a1', 'owner-one'), a2: await ownersAgent(first.store, provider, 'a2', secondOwner) };
    // The same person writes to both new bots: each agent has the same pairing request waiting.
    knocking(provider, [{ id: SENDER, code: 'KNOCKONE' }]);
    // Both approvals are in flight at once: each claim found the id nobody's before its approval.
    // Waited for ten seconds at most, and said if they never were (HB-1708 review).
    let approving = 0;
    let neverTogether = false;
    let bothApproving!: () => void;
    const together = new Promise<void>((r) => { bothApproving = r; });
    const giveUp = setTimeout(() => { neverTogether = true; bothApproving(); }, 10_000);
    onTestFinished(() => { clearTimeout(giveUp); });
    onCommand(provider, async argv => {
      if (argv[0] === 'pairing' && argv[1] === 'approve') {
        if (++approving === 2) bothApproving();
        await together;
      }
    });
    // The recheck itself holds the writer lock: nobody can bind the id between it and the binding.
    let rechecksLocked = 0;
    for (const store of [first.store, second]) {
      const bound = store.members.channelUserBoundAnywhere.bind(store.members);
      vi.spyOn(store.members, 'channelUserBoundAnywhere').mockImplementation((kind, id) => {
        if (store.rawDb().inTransaction) {
          expect(lockedOut(first.other)).toBe(true);
          rechecksLocked++;
        }
        return bound(kind, id);
      });
    }
    const events: Record<string, Array<[string, Record<string, unknown>]>> = { a1: [], a2: [] };
    // The windows' time is the claims' own: half an hour, looked at each minute.
    const { sleep } = fakeClock();
    const claim = (store: Store, agentId: 'a1' | 'a2', accountId: string, forUserId: string) => claimFirstContact(
      {
        store, provider, sleep,
        log: (e, d) => {
          events[agentId]!.push([e, d]);
          // The claim that lost waits on for its person: its window is closed here, and its next look ends it.
          if (e === 'claim.approve_failed') store.closePairingWindow(agentId, pairingSeat('telegram', forUserId));
        },
      },
      { agentId, runtimeRef: refs[agentId], accountId, forUserId, timeoutMs: 30 * 60_000, pollIntervalMs: 60_000 },
    );
    const results = await Promise.all([claim(first.store, 'a1', 'first_family_bot', 'owner-one'), claim(second, 'a2', 'second_family_bot', secondOwner)]);
    expect(neverTogether, 'the two approvals were never in flight together').toBe(false);

    // One seat has them; the other stays unlinked (was: both, a stranger the owner of two people's agents).
    expect(results).toEqual([SENDER, null]);
    expect(first.store.getMembership('a1', 'owner-one')?.channelUserId).toBe(SENDER);
    expect(first.store.getMembership('a2', secondOwner)?.channelUserId).toBeUndefined();
    expect(rechecksLocked).toBe(2);
    // The losing claim took back the approval its runtime had already accepted, on its own bot's account.
    expect(scrubbed(provider, SENDER)).toHaveLength(1);
    expect(scrubbed(provider, SENDER, 'second_family_bot')).toHaveLength(1);
    expect(events.a2!.map(([e]) => e)).toContain('member.unbound_approval_scrubbed');
    // Said as what it was, never as "someone else": on one owner's two agents it was them (HB-1708 review).
    const why = String(events.a2!.find(([e]) => e === 'claim.approve_failed')?.[1].error);
    expect(why).toMatch(/linked on this machine at the same moment/);
    expect(why).not.toMatch(/someone else/);
    expect(events.a2!.map(([e]) => e)).not.toContain('claim.bound');
  });

  it('the seat\'s own person links the same knock while the approval is in flight: bound, and greeted as the owner', async () => {
    const SENDER = '57003';
    const { store, other } = twoConnections();
    const provider = new MockProvider();
    const runtimeRef = await ownersAgent(store, provider);
    knocking(provider, [{ id: SENDER, code: 'KNOCKME1' }]);
    // Their "That's me" on the same knock commits on another connection after this claim found the id nobody's.
    let race: { acted: () => boolean } | undefined;
    const bound = store.members.channelUserBoundAnywhere.bind(store.members);
    vi.spyOn(store.members, 'channelUserBoundAnywhere').mockImplementation((kind, id) => {
      race ??= justBeforeNextWrite(store, () => {
        other.prepare(`INSERT INTO accounts (owner_id, telegram_user_id, last_seen) VALUES (?, ?, ?)`).run('owner-one', SENDER, 'now');
        other.prepare(`UPDATE memberships SET channel_user_id = ? WHERE agent_id = 'a1' AND user_id = 'owner-one'`).run(SENDER);
      });
      return bound(kind, id);
    });
    const events: string[] = [];
    const { sleep } = fakeClock();
    const claimed = await claimFirstContact({ store, provider, sleep, log: (e) => events.push(e) },
      { agentId: 'a1', runtimeRef, accountId: 'family_bot', forUserId: 'owner-one', timeoutMs: 30 * 60_000, pollIntervalMs: 60_000 });
    expect(race?.acted()).toBe(true);
    // Was (this branch before its review): "linked to someone else", no greeting, and the window left to time out.
    expect(claimed).toBe(SENDER);
    expect(events).toContain('claim.bound');
    expect(events).not.toContain('claim.approve_failed');
    expect(provider.execLog.some((a) => a[0] === 'message' && a.includes(`user:${SENDER}`) && a.some((w) => w.includes("that's you")))).toBe(true);
    expect(scrubbed(provider, SENDER)).toEqual([]);
    expect(other.prepare(`SELECT 1 FROM pairing_windows WHERE agent_id = 'a1'`).get()).toBeUndefined();
  });

  it('the write that binds fails after the approval: the claim fails, and the approval is taken back', async () => {
    const SENDER = '57004';
    const { store } = twoConnections();
    const provider = new MockProvider();
    const runtimeRef = await ownersAgent(store, provider);
    knocking(provider, [{ id: SENDER, code: 'KNOCKFUL' }]);
    store.rawDb().exec(`CREATE TEMP TRIGGER fail_bind BEFORE UPDATE OF channel_user_id ON memberships
      BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END`);
    const { sleep } = fakeClock();
    await expect(claimFirstContact({ store, provider, sleep },
      { agentId: 'a1', runtimeRef, accountId: 'family_bot', forUserId: 'owner-one', timeoutMs: 30 * 60_000, pollIntervalMs: 60_000 })).rejects.toThrow('database or disk is full');
    expect(store.getMembership('a1', 'owner-one')?.channelUserId).toBeUndefined();
    // Was: the approval kept, a person the agent lets in whom Members does not list (HB-1708 review).
    expect(scrubbed(provider, SENDER)).toHaveLength(1);
  });

  it('an approval that fails while another connection holds the writer lock: the round decides on a read, and a later round binds (HB-1708 review 2)', async () => {
    const SENDER = '57007';
    const { store, other } = twoConnections();
    const provider = new MockProvider();
    const runtimeRef = await ownersAgent(store, provider);
    knocking(provider, [{ id: SENDER, code: 'KNOCKBSY' }]);
    const container = provider.runtimes.get(runtimeRef)!;
    // For the first round, as its approval is asked: the container cannot answer (`pairing approve` exits 1),
    // and another connection (a CLI's, say) holds the writer lock.
    let held = false;
    let rounds = 0;
    const bound = store.members.channelUserBoundAnywhere.bind(store.members);
    vi.spyOn(store.members, 'channelUserBoundAnywhere').mockImplementation((kind, id) => {
      if (!store.rawDb().inTransaction && rounds++ === 0) {
        container.phase = 'stopped';
        other.exec('BEGIN IMMEDIATE');
        held = true;
      }
      return bound(kind, id);
    });
    const events: string[] = [];
    const { sleep } = fakeClock();
    let contended = false;
    const claimed = await claimFirstContact({
      store, provider, log: (e) => events.push(e),
      sleep: async (ms) => {
        await sleep(ms);
        if (!held) return;
        // The lock was out of this store's reach all round long.
        try { store.transact(() => {}, 'immediate'); } catch (e) { contended = /locked|busy/i.test(String(e)); }
        other.exec('COMMIT');
        held = false;
        container.phase = 'running';
      },
    }, { agentId: 'a1', runtimeRef, accountId: 'family_bot', forUserId: 'owner-one', timeoutMs: 30 * 60_000, pollIntervalMs: 60_000 });
    expect(contended).toBe(true);
    // Was (this branch before review 2): the round waited for the lock, did not get it, and the watcher ended
    // with its window still open and nothing watching it.
    expect(claimed).toBe(SENDER);
    expect(events.filter((e) => e === 'claim.approve_failed' || e === 'claim.bound')).toEqual(['claim.approve_failed', 'claim.bound']);
    expect(store.getMembership('a1', 'owner-one')?.channelUserId).toBe(SENDER);
  });

  it.each(['rewritten', 'deleted'] as const)('the seat\'s window %s by another connection after the approval: nothing bound, and the approval taken back', async (how) => {
    const SENDER = '57005';
    const { store, other } = twoConnections();
    const provider = new MockProvider();
    const runtimeRef = await ownersAgent(store, provider);
    knocking(provider, [{ id: SENDER, code: 'KNOCKOLD' }]);
    const seat = pairingSeat('telegram', 'owner-one');
    // A Reopen naming someone else, or a close, commits on another connection after this claim decided on the knock.
    const race = afterApproval(store, provider, () => {
      if (how === 'deleted') other.prepare(`DELETE FROM pairing_windows WHERE agent_id = 'a1' AND seat = ?`).run(seat);
      else other.prepare(`UPDATE pairing_windows SET generation = 'their-reopen', expect = '@made_up_other' WHERE agent_id = 'a1' AND seat = ?`).run(seat);
    });
    // The window is read again under the writer lock, with the binding.
    let windowReadsLocked = 0;
    const windows = store.pairingWindows.bind(store);
    vi.spyOn(store, 'pairingWindows').mockImplementation((...args) => {
      if (store.rawDb().inTransaction) { expect(lockedOut(other)).toBe(true); windowReadsLocked++; }
      return windows(...args);
    });
    const events: string[] = [];
    const { sleep } = fakeClock();
    const claimed = await claimFirstContact({ store, provider, sleep, log: (e) => events.push(e) },
      { agentId: 'a1', runtimeRef, accountId: 'family_bot', forUserId: 'owner-one', timeoutMs: 30 * 60_000, pollIntervalMs: 60_000 });
    expect(race?.acted()).toBe(true);
    // Was, with the window read just after the approval and not with the binding: the knock bound to the seat.
    expect(store.getMembership('a1', 'owner-one')?.channelUserId).toBeUndefined();
    expect(claimed).toBeNull();
    expect(windowReadsLocked).toBeGreaterThan(0);
    expect(events).toContain(how === 'deleted' ? 'claim.window_gone' : 'claim.window_superseded');
    expect(events).not.toContain('claim.bound');
    expect(scrubbed(provider, SENDER)).toHaveLength(1);
  });
});

describe('"That\'s me": the link is refused under the writer lock when the id became another account\'s (HB-1708)', () => {
  it('another account links the same Telegram just before the link\'s transaction: refused, nothing linked, the approval taken back', async () => {
    const KNOCKER = '57002';
    const { store, other } = twoConnections();
    const provider = new MockProvider();
    const { runtimeRef } = await provisionRunning(provider, { agentId: 'a1', slug: 'a1', workspace: { files: {}, configPatch: { agentId: 'a1', authMode: 'api-key' } }, env: {} });
    store.insertAgent({ id: 'a1', ownerId: 'owner-one', name: 'Fam', slug: 'a1', state: 'RUNNING', aiProfileId: 'p', hostId: 'h', runtimeRef, persona: '', sharedMemory: true, createdAt: 'now', updatedAt: 'now' });
    store.insertMembership({ id: 'seat', agentId: 'a1', userId: 'owner-one', role: 'owner', status: 'active' });
    knocking(provider, [{ id: KNOCKER, code: 'LINKME01', meta: { username: 'made_up_owner' } }]);
    // Every check of the id's owner after the approval holds the writer lock.
    let checksLocked = 0;
    const outside = store.members.telegramBoundOutside.bind(store.members);
    vi.spyOn(store.members, 'telegramBoundOutside').mockImplementation((id, owner) => {
      if (store.rawDb().inTransaction) { expect(lockedOut(other)).toBe(true); checksLocked++; }
      return outside(id, owner);
    });
    // Another account's "That's me" for the same Telegram commits in between.
    const race = afterApproval(store, provider, () => {
      other.prepare(`INSERT INTO accounts (owner_id, telegram_user_id, last_seen) VALUES (?, ?, ?)`).run('owner-two', KNOCKER, 'now');
    });
    const linking = admitMember({ store, provider }, { agentId: 'a1', runtimeRef, accountId: 'family_bot', code: 'LINKME01', agentName: 'Fam', sharedMemory: true, asSelf: true });
    await expect(linking).rejects.toBeInstanceOf(AdmitError);
    await expect(linking).rejects.toThrow('That Telegram account already belongs to someone on this machine');
    expect(race.acted()).toBe(true);
    expect(checksLocked).toBeGreaterThan(0);
    // One account has the Telegram, as its recovery destination: not two.
    expect(other.prepare(`SELECT owner_id FROM accounts WHERE telegram_user_id = ?`).all(KNOCKER)).toEqual([{ owner_id: 'owner-two' }]);
    expect(store.getMembership('a1', 'owner-one')?.channelUserId).toBeUndefined();
    expect(provider.execLog.some((a) => a[0] === 'sh-volume' && a[1]!.includes('delete from channel_pairing_allow_entries') && a[1]!.includes(`"${KNOCKER}"`))).toBe(true);
  });
});

describe('"That\'s me": what the link decides on, and a link that fails, take the approval back (HB-1708 review)', () => {
  const KNOCKER = '57006';
  async function linking() {
    const { store, other } = twoConnections();
    const provider = new MockProvider();
    const runtimeRef = await ownersAgent(store, provider);
    knocking(provider, [{ id: KNOCKER, code: 'LINKME02', meta: { username: 'made_up_owner' } }]);
    const link = () => admitMember({ store, provider }, { agentId: 'a1', runtimeRef, accountId: 'family_bot', code: 'LINKME02', agentName: 'Fam', sharedMemory: true, asSelf: true });
    return { store, other, provider, link };
  }

  it('the agent given to another owner just before the link\'s transaction: refused, nothing linked, the approval taken back', async () => {
    const { store, other, provider, link } = await linking();
    const race = afterApproval(store, provider, () => { other.prepare(`UPDATE agents SET owner_id = 'owner-two' WHERE id = 'a1'`).run(); });
    const linked = link();
    await expect(linked).rejects.toBeInstanceOf(AdmitError);
    await expect(linked).rejects.toThrow('The agent changed while approving');
    expect(race.acted()).toBe(true);
    // Was, with the owner read before the transaction: the old owner's account linked, on an agent now another's.
    expect(other.prepare(`SELECT owner_id FROM accounts WHERE telegram_user_id = ?`).all(KNOCKER)).toEqual([]);
    expect(store.getMembership('a1', 'owner-one')?.channelUserId).toBeUndefined();
    expect(scrubbed(provider, KNOCKER)).toHaveLength(1);
  });

  it('the link\'s write fails after the approval: it fails, nothing is linked, and the approval is taken back', async () => {
    const { store, other, provider, link } = await linking();
    store.rawDb().exec(`CREATE TEMP TRIGGER fail_link BEFORE UPDATE OF channel_user_id ON memberships
      BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END`);
    const linked = link();
    await expect(linked).rejects.toThrow('database or disk is full');
    await expect(linked).rejects.not.toBeInstanceOf(AdmitError);
    expect(other.prepare(`SELECT owner_id FROM accounts WHERE telegram_user_id = ?`).all(KNOCKER)).toEqual([]);
    expect(store.getMembership('a1', 'owner-one')?.channelUserId).toBeUndefined();
    // Was: a 500, and the approval kept, someone the agent lets in whom Members does not list.
    expect(scrubbed(provider, KNOCKER)).toHaveLength(1);
  });
});

describe('letting someone in: a write of who they are that fails takes the approval back (HB-1708 review 2)', () => {
  const GUEST = '57008';
  it.each(['owner', 'member'])('a sender bound as %s during named approval keeps the invite open', async who => {
    const { store, other } = twoConnections();
    const provider = new MockProvider();
    const runtimeRef = await ownersAgent(store, provider);
    knocking(provider, [{ id: GUEST, code: 'LETMEIN1' }]);
    store.insertMembership({ id: 'invitee', agentId: 'a1', userId: 'invited', role: 'user', status: 'active' });
    const generation = store.openPairingWindow('a1', new Date(Date.now() + 60_000).toISOString(), 'invited', { kind: 'telegram', expect: 'invited_person' });
    store.insertMembership({ id: 'returning', agentId: 'a1', userId: 'returning', role: 'user', status: 'active' });
    const race = afterApproval(store, provider, () => {
      if (who === 'owner') other.prepare('INSERT INTO accounts (owner_id, telegram_user_id, last_seen) VALUES (?, ?, ?)').run('owner-one', GUEST, 'now');
      else other.prepare('UPDATE memberships SET channel_user_id = ? WHERE id = ?').run(GUEST, 'returning');
    });
    await expect(admitMember({ store, provider }, { agentId: 'a1', runtimeRef, accountId: 'family_bot',
      code: 'LETMEIN1', agentName: 'Fam', sharedMemory: true, asMember: 'invited', generation })).rejects.toThrow(/no longer waiting/);
    expect(race.acted()).toBe(true);
    expect(store.getMembership('a1', 'invited')?.channelUserId).toBeUndefined();
    expect(store.pairingWindows('a1').map(w => w.openedFor)).toEqual(['invited']);
    expect(scrubbed(provider, GUEST)).toHaveLength(who === 'owner' ? 1 : 0);
  });

  it.each(['a new member', 'the invitee a named invite waits for'] as const)('%s: the write fails after the approval, nothing is kept, and the approval is taken back', async (who) => {
    const { store, other } = twoConnections();
    const provider = new MockProvider();
    const runtimeRef = await ownersAgent(store, provider);
    knocking(provider, [{ id: GUEST, code: 'LETMEIN1', meta: { username: 'made_up_guest' } }]);
    const invitee = who !== 'a new member';
    if (invitee) {
      store.insertMembership({ id: 'seat-guest', agentId: 'a1', userId: 'member-guest', role: 'user', displayName: 'Guest', status: 'active' });
      store.openPairingWindow('a1', new Date(Date.now() + 30 * 60_000).toISOString(), 'member-guest', { kind: 'telegram', expect: '@made_up_guest' });
    }
    // A full disk as their seat is written: a new member's row, or the invitee's seat bound to their Telegram.
    store.rawDb().exec(`CREATE TEMP TRIGGER fail_member BEFORE ${invitee ? 'UPDATE OF channel_user_id' : 'INSERT'} ON memberships
      BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END`);
    const admitting = admitMember({ store, provider }, {
      agentId: 'a1', runtimeRef, accountId: 'family_bot', code: 'LETMEIN1', agentName: 'Fam', sharedMemory: true, ...(invitee ? { asMember: 'member-guest', generation: store.pairingWindows('a1')[0]!.generation } : {}),
    });
    await expect(admitting).rejects.toThrow('database or disk is full');
    await expect(admitting).rejects.not.toBeInstanceOf(AdmitError);
    expect(other.prepare(`SELECT user_id FROM memberships WHERE channel_user_id = ?`).all(GUEST)).toEqual([]);
    // Was: the approval kept, someone the agent lets in whom Members does not list.
    expect(scrubbed(provider, GUEST)).toHaveLength(1);
  });
});

describe('a window\'s deadline moves only while the window is still its watcher\'s (HB-1708)', () => {
  it.each(['closed', 'taken over'] as const)('%s by another connection just before the renewal: not brought back, and the watch is not written', async (how) => {
    const { store, other } = twoConnections();
    const provider = new MockProvider();
    const { runtimeRef } = await provisionRunning(provider, { agentId: 'a1', slug: 'a1', workspace: { files: {}, configPatch: { agentId: 'a1', authMode: 'api-key' } }, env: {} });
    store.insertAgent({ id: 'a1', ownerId: 'owner-one', name: 'Fam', slug: 'a1', state: 'RUNNING', aiProfileId: 'p', hostId: 'h', runtimeRef, persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now' });
    store.insertMembership({ id: 'seat', agentId: 'a1', userId: 'owner-one', role: 'owner', status: 'active' });
    knocking(provider, []);
    const seat = pairingSeat('telegram', 'owner-one');
    const windowRow = () => other.prepare(`SELECT generation, until FROM pairing_windows WHERE agent_id = 'a1' AND seat = ?`).get(seat) as { generation: string; until: string } | undefined;
    const watchRow = () => (other.prepare(`SELECT value FROM agent_holds WHERE agent_id = 'a1' AND kind = 'first-contact'`).get() as { value: string } | undefined)?.value;
    const theirs = { generation: 'their-reopen', until: new Date(Date.now() + 3_600_000).toISOString() };
    const real = Date.now;
    let clock = real();
    Date.now = () => clock;
    let watchBefore: string | undefined;
    let race: { acted: () => boolean } | undefined;
    let afterRenewal: { window: ReturnType<typeof windowRow>; watch: string | undefined } | undefined;
    const events: string[] = [];
    try {
      const claimed = await claimFirstContact({
        store, provider, log: (e) => events.push(e),
        sleep: async (ms) => {
          clock += ms;
          if (!race) {
            // A rebuild takes the agent down: the next look moves the stored window on.
            store.setAgentState('a1', 'STOPPED');
            watchBefore = watchRow();
            race = justBeforeNextWrite(store, () => {
              if (how === 'closed') other.prepare(`DELETE FROM pairing_windows WHERE agent_id = 'a1' AND seat = ?`).run(seat);
              else other.prepare(`UPDATE pairing_windows SET generation = ?, until = ? WHERE agent_id = 'a1' AND seat = ?`).run(theirs.generation, theirs.until, seat);
            });
          } else afterRenewal ??= { window: windowRow(), watch: watchRow() };
        },
      }, { agentId: 'a1', runtimeRef, accountId: 'family_bot', forUserId: 'owner-one', timeoutMs: 30 * 60_000, pollIntervalMs: 3000, maxDownMs: 10 * 60_000 });
      expect(claimed).toBeNull();
    } finally { Date.now = real; }
    expect(race?.acted()).toBe(true);
    // Was: the watcher's own generation written back over it, and the watch kept as if it were still waiting.
    expect(afterRenewal).toEqual({ window: how === 'closed' ? undefined : theirs, watch: watchBefore });
    expect(events.filter((e) => e.startsWith('claim.'))).toEqual([how === 'closed' ? 'claim.window_gone' : 'claim.window_superseded']);
  });

  it('the watch cannot be kept as the deadline moves while the agent is down: the window keeps the deadline it had (HB-1708 review)', async () => {
    const { store, other } = twoConnections();
    const provider = new MockProvider();
    const runtimeRef = await ownersAgent(store, provider);
    knocking(provider, []);
    const windowRow = () => other.prepare(`SELECT generation, until FROM pairing_windows WHERE agent_id = 'a1'`).get();
    const watchRow = () => other.prepare(`SELECT value FROM agent_holds WHERE agent_id = 'a1' AND kind = 'first-contact'`).get();
    const { sleep } = fakeClock();
    let before: { window: unknown; watch: unknown } | undefined;
    const claiming = claimFirstContact({
      store, provider,
      sleep: async (ms) => {
        await sleep(ms);
        if (before) return;
        // A rebuild takes the agent down, and from now on the watch cannot be written (a full disk).
        store.setAgentState('a1', 'STOPPED');
        before = { window: windowRow(), watch: watchRow() };
        store.rawDb().exec(`CREATE TEMP TRIGGER fail_keep_insert BEFORE INSERT ON agent_holds WHEN NEW.kind = 'first-contact'
            BEGIN SELECT RAISE(ABORT, 'watch unavailable'); END;
          CREATE TEMP TRIGGER fail_keep_update BEFORE UPDATE ON agent_holds WHEN NEW.kind = 'first-contact'
            BEGIN SELECT RAISE(ABORT, 'watch unavailable'); END`);
      },
    }, { agentId: 'a1', runtimeRef, accountId: 'family_bot', forUserId: 'owner-one', timeoutMs: 30 * 60_000, pollIntervalMs: 3000, maxDownMs: 10 * 60_000 });
    await expect(claiming).rejects.toThrow('watch unavailable');
    // Was, with the renewal committed before the watch: the deadline moved on and the watch still said where it stood
    // before, so a restart counted the time left from a stale look.
    expect(before?.window).toBeDefined();
    expect({ window: windowRow(), watch: watchRow() }).toEqual(before);
  });
});

describe('an app join checks, redeems and records the app in one write transaction (HB-1708)', () => {
  function joining() {
    const { store, other } = twoConnections(fresh);
    store.insertChannel({ id: 'c-tg', agentId: 'a1', kind: 'telegram', accountId: 'pantry_bot', secretRef: 'chan/a1', deepLink: 'https://t.me/pantry_bot', createdAt: 'now' });
    store.insertChannel({ id: 'c-dc', agentId: 'a1', kind: 'discord', accountId: 'default', secretRef: 'chan/a1-discord', deepLink: 'https://example.test/discord-invite', createdAt: 'now' });
    const provider = new MockProvider();
    const invites = createInvitations({
      store, providerFor: () => provider, trace: () => () => {}, authMode: () => 'identity',
      consoleAccess: { ensureReady: async () => ({ ok: true }) as never }, restDoor: async () => {}, logError: () => {},
      secrets: { get: async () => { throw new Error('no secrets in tests'); } }, forgetKnocks: () => {}, opsPush: { waiting: async () => true }, wake: async () => {},
      // A watch that starts waits for good: these tests are about the join.
      sleep: () => new Promise<void>(() => {}),
      telegramFetch: async () => { throw new Error('no network in tests'); },
    });
    const { code } = createInvite(store.members, 'a1', LOCAL_OWNER);
    return { store, other, invites, code };
  }

  it('the app removed just before the join\'s write: refused, and the invite is still good', async () => {
    const { store, other, invites, code } = joining();
    const pre = checkInvite(store, code);
    // The look at the agent's apps holds the writer lock: nothing can remove one between it and the redemption.
    let appsLocked = 0;
    const apps = store.listChannelsForAgent.bind(store);
    vi.spyOn(store, 'listChannelsForAgent').mockImplementation((agentId) => {
      if (store.rawDb().inTransaction) { expect(lockedOut(other)).toBe(true); appsLocked++; }
      return apps(agentId);
    });
    const race = justBeforeNextWrite(store, () => { other.prepare(`DELETE FROM channels WHERE agent_id = 'a1' AND kind = 'discord'`).run(); });
    const joined = await invites.joinOnApp({ code, name: 'Sam', accountId: undefined, joinKind: 'discord', pre });
    expect(race.acted()).toBe(true);
    expect(appsLocked).toBe(1);
    // Was: the code spent, and a member made, for an app the agent no longer had.
    expect(joined).toMatchObject({ refused: 'conflict', error: expect.stringMatching(/no longer on Discord.*still good/) });
    expect(checkInvite(store, code)).toMatchObject({ valid: true });
    expect(store.listMemberships('a1')).toEqual([]);
  });

  it('the agent stopped just before the join\'s write: refused, and the invite is still good (HB-1708 review)', async () => {
    const { store, other, invites, code } = joining();
    const pre = checkInvite(store, code);
    const race = justBeforeNextWrite(store, () => { other.prepare(`UPDATE agents SET state = 'STOPPED' WHERE id = 'a1'`).run(); });
    const joined = await invites.joinOnApp({ code, name: 'Sam', accountId: undefined, joinKind: 'discord', pre });
    expect(race.acted()).toBe(true);
    // Was, with the agent looked at only before the write: the code spent on an agent that waits for its owner (HB-0992).
    expect(joined).toMatchObject({ refused: 'conflict', error: expect.stringMatching(/isn't running right now.*still good/) });
    expect(checkInvite(store, code)).toMatchObject({ valid: true });
    expect(store.listMemberships('a1')).toEqual([]);
  });

  it('the app chosen could not be written: the join fails with nothing kept, and the same invite works again', async () => {
    const { store, invites, code } = joining();
    store.rawDb().exec(`CREATE TEMP TRIGGER fail_via BEFORE UPDATE OF redeemed_via ON invites
      BEGIN SELECT RAISE(ABORT, 'app write unavailable'); END`);
    const join = () => invites.joinOnApp({ code, name: 'Sam', accountId: undefined, joinKind: 'discord', pre: checkInvite(store, code) });
    await expect(join()).rejects.toThrow('app write unavailable');
    // Was: an active seat and a spent code behind a join that said it failed.
    expect(checkInvite(store, code)).toMatchObject({ valid: true });
    expect(store.listMemberships('a1')).toEqual([]);
    store.rawDb().exec('DROP TRIGGER fail_via');
    expect(await join()).toMatchObject({ agentName: 'A', channel: 'discord' });
    const member = store.listMemberships('a1').find((m) => m.role === 'user')!;
    expect(store.members.inviteJoinFor('a1', member.userId)).toMatchObject({ via: 'discord', byAppInvite: true });
    expect(checkInvite(store, code)).toEqual({ valid: false, reason: 'used' });
  });
});

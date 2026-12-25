import { memberVolumeFs } from './helpers/memberVolumeFs.js';
import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { expect, it, onTestFinished, vi } from 'vitest';
import { eventLabel } from '../src/orchestrator/health/eventLabels.js';
import { clearBusy } from '../src/orchestrator/coordination/busy.js';
import { admitMember, grantChannelAccess, recoverMemberAccess } from '../src/orchestrator/members/members.js';
import { claimFirstContact } from '../src/orchestrator/members/claim.js';
import { SCHEMA_STEPS } from '../src/store/schemaVersion.js';
import { createInvite, checkInvite, redeemInvite } from '../src/orchestrator/members/invite.js';
import { createMembersAndInvites } from '../src/orchestrator/members/membersAndInvites.js';
import { DISCORD_ID } from './support/fixtures.js';
import { gate } from './support/patchWorld.js';
import { onCommand, onShell } from './helpers/modelCommands.js';
import { as } from './support/world.js';
import { knocking } from './helpers/knocking.js';
import { testWorld } from './helpers/testWorld.js';
import { until } from './helpers/until.js';

const owner = 'owner', user = 'joiner', other = '100000000000000008', account = 'hatchabot';
const ok = { code: 0, stdout: '', stderr: '' };
type Boundary = 'before DM' | 'after DM' | 'after room' | 'after grant' | 'after scrub' | 'before list';

/** A new SQLite connection and real boot on restart. Each mocked runner keeps its private volume folder. */
async function household(registerDeps: Parameters<ReturnType<typeof testWorld>['register']>[0] = {}) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'member-access-'));
  const file = join(dir, 'store.db');
  let w = testWorld({ localOwner: owner, db: new Database(file) });
  let routes = await w.register(registerDeps);
  const provider = w.provider;
  const machines = new Map<string, string>();
  const after = new Map<Boundary, () => Promise<void>>();
  const readers: Database.Database[] = [w.db];
  const approvalDbs = new Map<string, Database.Database>();
  let unavailable: string | undefined;
  let onPoll: (() => Promise<void>) | undefined;
  const run = (script: string, ref: string) => {
    const volume = machines.get(ref)!;
    let stdout = '';
    runInNewContext(script.slice("node -e '".length, -1), {
      require: (name: string) => {
        if (name === 'fs') return memberVolumeFs(volume);
        if (name === 'crypto') return { randomUUID };
        if (name === 'node:sqlite') return { DatabaseSync: function (path: string) {
          if (path !== '/home/node/.openclaw/state/openclaw.sqlite') throw new Error('unexpected database');
          return approvalDbs.get(ref)!;
        } };
        throw new Error(name);
      }, console: { log: (msg: string) => { stdout += msg; } },
    });
    return { ...ok, stdout };
  };
  const volume = (ref: string, kind = 'discord', bot = account) => {
    const folder = machines.get(ref)!;
    const file = join(folder, `credentials/${kind}-${bot.toLowerCase()}-allowFrom.json`);
    const config = () => JSON.parse(fs.readFileSync(join(folder, 'openclaw.json'), 'utf8')).channels.discord;
    const credentials = () => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).allowFrom : []) as string[];
    const db = approvalDbs.get(ref)!;
    return {
      entries: () => db.prepare('SELECT entry FROM channel_pairing_allow_entries WHERE channel_key = ? AND account_id = ? ORDER BY sort_order').pluck().all(kind, bot),
      pairing: credentials, room: () => config().guilds.house.users as string[], dm: () => config().accounts.hatchabot.allowFrom as string[],
      approve: (sender: string) => {
        fs.writeFileSync(file, JSON.stringify({ allowFrom: [...new Set([...credentials(), sender])] }));
        db.prepare("INSERT OR IGNORE INTO channel_pairing_allow_entries VALUES (?, ?, ?, 1, 0)").run(kind, bot, sender);
      },
    };
  };
  const shell = provider.execShellOnVolume.bind(provider);
  provider.execShellOnVolume = async (ref, script, opts) => {
    if (script.includes('const targets =') || script.includes('const t =') && script.includes('r.users.push(t.id)')) {
      if (unavailable === ref) return { code: 1, stdout: '', stderr: 'offline' };
      const res = run(script, ref);
      await after.get(script.includes('const targets =') ? 'after scrub' : script.includes('const add =') ? 'after grant' : 'after room')?.();
      return res;
    }
    return shell(ref, script, opts);
  };
  let knocks: { ref: string; kind: string; bot: string; id: string; code: string }[] = [];
  const approvals: string[][] = [];
  const knock = (requests: { id: string; code: string }[], kind = 'discord', bot = account, runtime = ref) => {
    knocks = requests.map(r => ({ ...r, kind, bot, ref: runtime }));
    knocking(provider, requests);
  };
  onCommand(provider, async (args, runtime) => {
    if (args[0] !== 'pairing' || args[1] !== 'approve') return;
    approvals.push(args);
    const request = knocks.find(r => r.ref === runtime && r.kind === args[2] && r.code === args[3]
      && args[4] === '--account' && r.bot === args[5]);
    if (!request) return { ...ok, code: 1 };
    await after.get('before DM')?.();
    volume(runtime, request.kind, request.bot).approve(request.id);
    knocks = knocks.filter(r => r !== request);
    knocking(provider, knocks);
    await after.get('after DM')?.();
    return ok;
  });
  const read = provider.execShell.bind(provider);
  onShell(provider, async (runtime, script, opts) => {
    if (script.includes('channel_pairing_requests')) await after.get('before list')?.();
    return read(runtime, script, opts);
  });
  const agent = async (id: string, who: string) => {
    const { runtimeRef } = await provider.provision({ agentId: id, slug: id, workspace: { files: {}, configPatch: { agentId: id, authMode: 'api-key' } }, env: {} });
    await provider.start(runtimeRef);
    w.store.insertAgent({ id, ownerId: who, name: id, slug: id, state: 'RUNNING', hostId: 'h1', aiProfileId: 'p1', runtimeRef,
      persona: '', sharedMemory: false, createdAt: 'now', updatedAt: 'now' });
    w.store.insertMembership({ id: id + '-owner', agentId: id, userId: who, role: 'owner', status: 'active' });
    w.store.insertChannel({ id: 'channel-' + id, agentId: id, kind: 'discord', accountId: 'bot-' + id, secretRef: 'test-channel', deepLink: 'https://example.invalid/bot', createdAt: 'now' });
    const folder = join(dir, id);
    fs.mkdirSync(join(folder, 'credentials'), { recursive: true });
    fs.writeFileSync(join(folder, 'credentials/discord-hatchabot-allowFrom.json'), JSON.stringify({ allowFrom: [other] }));
    fs.writeFileSync(join(folder, 'openclaw.json'), JSON.stringify({ channels: { discord: {
      accounts: { hatchabot: { allowFrom: [other] } }, guilds: { house: { users: [other] } },
    } } }));
    fs.mkdirSync(join(folder, 'state'));
    const approvals = new Database(join(folder, 'state/openclaw.sqlite'));
    approvals.exec('CREATE TABLE channel_pairing_allow_entries(channel_key TEXT, account_id TEXT, entry TEXT, sort_order INTEGER, updated_at INTEGER, PRIMARY KEY(channel_key, account_id, entry))');
    approvals.prepare("INSERT INTO channel_pairing_allow_entries VALUES ('discord', 'hatchabot', ?, 0, 0)").run(other);
    approvalDbs.set(runtimeRef, approvals);
    machines.set(runtimeRef, folder);
    return runtimeRef;
  };
  const ref = await agent('target', owner);
  const source = await agent('source', user);
  w.store.bindMemberIdentity('source', user, 'discord', DISCORD_ID);
  volume(source).approve(DISCORD_ID);
  const services = () => createMembersAndInvites({ store: w.store, providerFor: () => provider, trace: () => () => {},
    secrets: w.secrets, authMode: () => 'accounts', localAccountsOn: () => true, forgetKnocks: () => {}, restDoor: async () => {},
    consoleAccess: { ensureReady: async () => ({ ok: true } as never), dropGuests: () => 0 },
    opsPush: { waiting: async () => true }, wake: async () => {}, telegramFetch: async () => { throw new Error('unexpected'); },
    sleep: async () => { if (onPoll) return onPoll(); throw new Error('watch paused'); }, logError: () => {} });
  const invite = () => createInvite(w.store, 'target', owner).code;
  const joinOn = (code: string) => services().invites.joinOnApp({ code, name: 'Member', accountId: user, joinKind: 'discord', pre: checkInvite(w.store, code) });
  const approve = (asSelf = false) => {
    knock([{ id: DISCORD_ID, code: 'TESTJOIN' }]);
    return admitMember({ store: w.store, provider }, { agentId: 'target', kind: 'discord', accountId: account,
      runtimeRef: ref, code: 'TESTJOIN', agentName: 'Target', sharedMemory: false, asSelf });
  };
  const boot = async (beforeRecovery?: () => void) => {
    await routes.stop();
    await w.f.close();
    clearBusy('target'); clearBusy('source');
    after.clear();
    w = testWorld({ db: new Database(file), machine: w });
    readers.push(w.db);
    routes = await w.register(registerDeps);
    beforeRecovery?.();
    await routes.resumeOperations();
  };
  const pause = (at: Boundary) => {
    const g = gate();
    after.set(at, async () => { g.reach(); await g.held; });
    return g;
  };
  onTestFinished(async () => {
    clearBusy('target'); clearBusy('source');
    await routes.stop(); await w.f.close();
    for (const db of approvalDbs.values()) db.close();
    for (const db of readers) if (db.open) db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { get store() { return w.store; }, secrets: w.secrets, provider, after, pause, boot, agent, ref, source, approvals, knock, volume, invite, joinOn, approve, services,
    pollWith: (fn: () => Promise<void>) => { onPoll = fn; },
    offline: (ref?: string) => { unavailable = ref; }, post: (path: string, body: Record<string, unknown> = {}) => w.f.inject({ method: 'POST', url: path, headers: as(owner), payload: body }) };
}

function onlyOther(v: ReturnType<Awaited<ReturnType<typeof household>>['volume']>) {
  expect(v.pairing()).toEqual([other]);
  expect(v.entries()).toEqual([other]);
  expect(v.dm()).toEqual([other]);
  expect(v.room()).toEqual([other]);
}

async function householdWithOwnerNotices() {
  const notes: { chat_id: string; text: string }[] = [];
  const h = await household({ pushFetch: async (_url, init) => {
    notes.push(JSON.parse(String(init?.body)));
    return Response.json({ ok: true });
  } });
  await h.agent('manager', owner);
  h.store.setAgentOps('manager', true);
  h.store.insertChannel({ id: 'manager-chat', agentId: 'manager', kind: 'telegram', accountId: 'manager_bot',
    secretRef: 'test-manager', deepLink: 'test', createdAt: 'now' });
  h.store.bindMembershipChannelUser('manager', owner, '50008');
  await h.secrets.put('test-manager', 'fixture');
  return { h, notes };
}

it('HB-1934 boot tells the owner once about both legacy first-message holds', async () => {
  const { h, notes } = await householdWithOwnerNotices();
  const at = Date.now();
  h.store.insertMembership({ id: 'invited', agentId: 'target', userId: user, role: 'user', status: 'active', displayName: 'Garden member' });
  h.store.setAgentHold('target', 'pending-joins', JSON.stringify([{ userId: user, kind: 'discord', at }]));
  const generation = h.store.openPairingWindow('target', new Date(at + 60000).toISOString(), owner, { kind: 'discord' });
  const seat = h.store.pairingWindows('target')[0]!.seat;
  h.store.setAgentHold('target', 'first-contact', JSON.stringify([{ forUserId: owner, seat, generation, kind: 'discord', accountId: account,
    at, openedAt: at, down: false, left: 60000, excludeIds: [] }]));
  await h.boot(); await h.boot();
  const events = h.store.listEvents(['target']).filter(e => e.event === 'claim.upgrade_window_closed');
  expect(events).toHaveLength(1);
  const message = eventLabel(events[0]!.event, events[0]!.detail);
  expect(message).toContain('Garden member');
  expect(message).toContain('the owner');
  expect(message).toContain('Sharing → Members → Let them in again');
  const notices = () => notes.filter(note => note.chat_id === '50008' && note.text.includes(message));
  await until('the upgrade notice reaches the owner', () => notices().length > 0);
  expect(notices()).toHaveLength(1);
  expect(h.store.pairingWindows('target')).toEqual([]);
  expect(h.store.agentHold('target', 'first-contact')).toBeUndefined();
  expect(h.store.agentHold('target', 'pending-joins')).toBeUndefined();
});

it.each(['before DM', 'after DM', 'after room', 'after commit'] as const)('HB-1921 restarts a manual admission %s', async cut => {
  const h = await household();
  const g = cut !== 'after commit' && h.pause(cut);
  const admittance = h.approve();
  // Observe the durable target and the actual side effects separately, including on pre-intent databases.
  const rows = () => h.store.rawDb().prepare("SELECT 1 FROM sqlite_master WHERE name = 'member_access_intents'").get()
    ? h.store.members.accessIntents('target') : [];
  let reserved;
  if (!g) await admittance;
  else {
    await g.reached;
    reserved = rows();
  }
  await h.boot(); await h.boot();
  const holder = h.store.getMemberByIdentity('target', 'discord', DISCORD_ID);
  if (g) {
    onlyOther(h.volume(h.ref));
    expect(holder).toBeUndefined();
    expect(reserved).toMatchObject([{ user_id: expect.stringMatching(/^member-/), sender_id: DISCORD_ID, phase: 'apply' }]);
    expect(h.store.listMemberships('target').map(m => m.userId)).toEqual([owner]);
  } else {
    expect(holder?.role).toBe('user');
    expect(h.volume(h.ref).pairing()).toContain(DISCORD_ID);
    expect(h.volume(h.ref).room()).toContain(DISCORD_ID);
  }
  expect(rows()).toEqual([]);
});

it('HB-1934 retries the saved Discord approval after failure, restart and wake', async () => {
  const h = await household();
  const g = h.pause('after grant');
  const joining = h.joinOn(h.invite());
  await g.reached;
  h.store.unbindMemberIdentity('source', user, 'discord');
  h.offline(h.ref);
  g.open();
  await expect(joining).rejects.toThrow(/could not be removed/);
  await h.boot();
  expect(h.volume(h.ref).room()).toContain(DISCORD_ID);
  const recoveryRows = h.store.rawDb().prepare("SELECT 1 FROM sqlite_master WHERE name = 'member_access_intents'").get()
    ? h.store.members.accessIntents('target') : [];
  expect(recoveryRows).toMatchObject([{ sender_id: DISCORD_ID, bot_account: account, phase: 'scrub' }]);
  h.offline();
  h.store.setAgentState('target', 'STOPPED');
  await h.provider.stop(h.ref);
  const started = await h.post('/v1/agents/target/start');
  expect(started.statusCode, started.body).toBe(200);
  await until('the target scrub on wake', () => !h.store.members.accessIntents('target').length);
  onlyOther(h.volume(h.ref));
  expect(h.store.getMembership('target', user)?.status).toBe('revoked');
});

it.each(['release', 'restart', 'older writer before restart'] as const)('HB-1935 preserves a replacement admission on %s in the same clock tick', async how => {
  const h = await household();
  vi.useFakeTimers({ toFake: ['Date'] });
  onTestFinished(() => { vi.useRealTimers(); });
  const g = h.pause('after grant');
  const first = h.joinOn(h.invite());
  await g.reached;
  h.store.revokeMembership('target', user);
  if (how === 'older writer before restart') {
    h.store.rawDb().prepare("UPDATE memberships SET status = 'active', display_name = 'Replacement' WHERE agent_id = ? AND user_id = ?").run('target', user);
  } else redeemInvite(h.store, h.invite(), 'Replacement', user);
  const window = h.store.openPairingWindow('target', new Date(Date.now() + 60000).toISOString(), user, { kind: 'discord' });
  if (how === 'release') { g.open(); await expect(first).rejects.toThrow(); }
  else await h.boot();
  expect(h.store.getMembership('target', user)).toMatchObject({ status: 'active', displayName: 'Replacement' });
  expect(h.store.memberIdentities('target', user)).toEqual({});
  expect(h.store.pairingWindows('target')[0]?.generation).toBe(window);
  onlyOther(h.volume(h.ref));
});

it.each([false, true])('HB-1936 gives the same account a working retry, independent web chat %s', async web => {
  const h = await household();
  const g = h.pause('after grant');
  const old = h.invite();
  const joining = h.joinOn(old);
  await g.reached;
  h.store.unbindMemberIdentity('source', user, 'discord');
  if (web) h.store.members.setMembershipWebChat('target', user, true);
  g.open();
  await expect(joining).rejects.toThrow(web ? /Chat on the web/ : /new invitation/);
  expect(checkInvite(h.store, old)).toEqual({ valid: false, reason: 'used' });
  onlyOther(h.volume(h.ref));
  if (web) expect(h.store.webChatAllowed('target', user)).toBe(true);
  else {
    h.store.bindMemberIdentity('source', user, 'discord', DISCORD_ID);
    await h.joinOn(h.invite());
    expect(h.store.memberIdentities('target', user).discord).toBe(DISCORD_ID);
    expect(h.volume(h.ref).room()).toContain(DISCORD_ID);
  }
});

it('HB-1933 unlink covers an in-flight grant on an unbound agent through a restart', async () => {
  const h = await household();
  await h.agent('unaffected', user);
  const grant = h.pause('after grant');
  const joining = h.joinOn(h.invite());
  await grant.reached;
  const scrub = h.pause('after scrub');
  const unlink = h.services().roster.forgetDiscord(user);
  await scrub.reached;
  expect(h.store.bindMemberIdentity('unaffected', user, 'discord', DISCORD_ID)).toBe(false);
  expect(h.volume(h.ref).room()).toContain(DISCORD_ID);
  scrub.open();
  expect((await unlink).busy).toContain('target');
  h.offline(h.ref);
  grant.open();
  await expect(joining).rejects.toThrow();
  await h.boot();
  expect(h.store.members.discordEpoch(user) % 2).toBe(1);
  h.offline(); await h.boot();
  for (const ref of [h.ref, h.source]) onlyOther(h.volume(ref));
  expect(h.store.memberIdentities('target', user)).toEqual({});
  expect(h.store.memberIdentities('source', user)).toEqual({});
  expect(h.store.members.discordEpoch(user) % 2).toBe(0);
});

it('HB-1933 a delayed owner approval skips dispatch after a completed unlink and fresh pairing works', async () => {
  const h = await household();
  const lookup = h.pause('before list');
  h.knock([{ id: DISCORD_ID, code: 'TESTJOIN' }]);
  h.store.insertChannel({ id: 'second-app', agentId: 'target', kind: 'slack', accountId: 'target_app',
    secretRef: 'test-app', deepLink: 'test', createdAt: 'tomorrow' });
  const stale = h.post('/v1/agents/target/pairing/approve', { code: 'TESTJOIN', asSelf: true });
  await lookup.reached;
  await h.services().roster.forgetDiscord(owner);
  lookup.open();
  expect((await stale).statusCode).toBe(400);
  expect(h.approvals).toEqual([]);
  onlyOther(h.volume(h.ref));
  await h.approve(true);
  expect(h.store.memberIdentities('target', owner).discord).toBe(DISCORD_ID);
});

it('HB-1933 preserves an independent holder when a different admission needs cleanup', async () => {
  const h = await household();
  const grant = h.pause('after grant');
  const joining = h.joinOn(h.invite());
  await grant.reached;
  expect(h.store.bindMemberIdentity('target', owner, 'discord', DISCORD_ID)).toBe(true);
  grant.open();
  await expect(joining).rejects.toThrow();
  expect(h.volume(h.ref).pairing()).toContain(DISCORD_ID);
  expect(h.volume(h.ref).room()).toContain(DISCORD_ID);
  expect(h.store.memberIdentities('target', owner).discord).toBe(DISCORD_ID);
});

it.each(['supplier', 'receiver', 'pending supplier', 'legacy supplier'] as const)('HB-1933 unlink by the %s removes a committed Add known alias grant', async who => {
  const h = await household();
  await h.agent('first', owner);
  await h.agent('bridge', owner);
  h.store.insertMembership({ id: 'named', agentId: 'first', userId: 'member-a', role: 'user', displayName: 'Member A', status: 'active', channelUserId: '41001' });
  h.store.insertMembership({ id: 'bridge-seat', agentId: 'bridge', userId: 'member-b', role: 'user', status: 'active', channelUserId: '41001' });
  h.store.bindMemberIdentity('bridge', 'member-b', 'discord', DISCORD_ID);
  const target = { ...h.store.getAgent('target')!, runtimeRef: h.ref };
  if (who === 'legacy supplier') {
    // The schema just before this feature's steps (HB-1921/HB-1933). Add known copied the sender to the receiving
    // seat and volume. The boot runs every step after user_version once, so a later feature's step is undone too:
    // each must be a plain added column (wave 4: step 156 came after these) or a trigger (wave 12: step 161), undone
    // newest first, so a trigger goes before the columns it reads.
    const db = h.store.rawDb();
    const mine = (s: { sql: string }) => /admission_generation|source_user_id/.test(s.sql);
    const first = SCHEMA_STEPS.find(s => /ADD COLUMN admission_generation/.test(s.sql))!.n;
    const last = SCHEMA_STEPS.filter(mine).at(-1)!.n;
    expect(SCHEMA_STEPS.slice(first - 1, last).every(mine)).toBe(true);
    const later = SCHEMA_STEPS.slice(last).map(s => {
      const column = /^ALTER TABLE (\w+) ADD COLUMN (\w+)/.exec(s.sql);
      if (column) return `ALTER TABLE ${column[1]} DROP COLUMN ${column[2]};`;
      const trigger = /^CREATE TRIGGER (?:IF NOT EXISTS )?(\w+)/.exec(s.sql);
      return trigger ? `DROP TRIGGER ${trigger[1]};` : undefined;
    });
    expect(later.every(Boolean)).toBe(true);
    const undoLater = later.reverse().join(' ');
    h.store.insertMembership({ id: 'received', agentId: 'target', userId: 'member-a', role: 'user', status: 'active', channelUserId: '41001' });
    db.exec(`${undoLater} DROP TRIGGER memberships_legacy_reactivation; ALTER TABLE member_identities DROP COLUMN source_user_id;
      ALTER TABLE memberships DROP COLUMN admission_generation;
      DROP TABLE member_access_intents; DROP TABLE member_unlink_epochs;
      DELETE FROM schema_steps WHERE step >= ${first}; PRAGMA user_version = ${first - 1};`);
    db.prepare("INSERT INTO member_identities VALUES (?, ?, 'discord', ?, 'now')").run('target', 'member-a', DISCORD_ID);
    await grantChannelAccess({ store: h.store, provider: h.provider }, { agentId: 'target', runtimeRef: h.ref,
      kind: 'discord', accountId: account, channelUserId: DISCORD_ID });
    await h.boot();
    expect(h.store.rawDb().prepare("SELECT source_user_id FROM member_identities WHERE agent_id = 'target'").pluck().get()).toBeNull();
    expect(await h.services().roster.forgetDiscord('member-b')).toMatchObject({ failed: [], busy: [] });
    expect(h.store.memberIdentities('target', 'member-a').discord).toBe(DISCORD_ID);
    for (const read of ['entries', 'pairing', 'dm', 'room'] as const) expect(h.volume(h.ref)[read]()).toContain(DISCORD_ID);
    await h.services().roster.forgetDiscord('member-a');
    onlyOther(h.volume(h.ref));
    return;
  }
  const grant = who === 'pending supplier' && h.pause('after grant');
  const adding = h.services().roster.addKnown(target, 'member-a', () => target);
  if (grant) {
    await grant.reached;
    expect(await h.services().roster.forgetDiscord('member-b')).toMatchObject({ busy: ['target'] });
    expect(h.store.members.discordWork('member-b')).toMatchObject([{ agent_id: 'target', source_user_id: 'member-b', phase: 'scrub' }]);
    grant.open();
    expect(await adding).toMatchObject({ refused: 'invalid' });
    expect(await h.services().roster.forgetDiscord('member-b')).toMatchObject({ busy: [], failed: [] });
    onlyOther(h.volume(h.ref));
    expect(h.store.memberIdentities('target', 'member-a').discord).toBeUndefined();
    return;
  }
  const added = await adding;
  expect(added).toMatchObject({ added: true });
  expect(h.store.memberIdentities('target', 'member-a').discord).toBe(DISCORD_ID);
  expect(h.volume(h.ref).room()).toContain(DISCORD_ID);
  const result = await h.services().roster.forgetDiscord(who === 'supplier' ? 'member-b' : 'member-a');
  expect(result).toMatchObject({ failed: [], busy: [], volumeGone: [] });
  expect(h.store.memberIdentities('target', 'member-a').discord).toBeUndefined();
  onlyOther(h.volume(h.ref));
});

it('HB-1933 a pending unlink rejects a fresh selection before any DM write', async () => {
  const h = await household();
  const prior = await h.agent('prior', owner);
  h.store.bindMemberIdentity('prior', owner, 'discord', other);
  h.offline(prior);
  expect((await h.services().roster.forgetDiscord(owner)).failed).toEqual(['prior']);
  await expect(h.approve(true)).rejects.toThrow();
  expect(h.approvals).toEqual([]);
});

it('HB-1933 an unlink during a first-contact room write covers the unbound claim', async () => {
  const h = await household();
  h.store.insertMembership({ id: 'target-user', agentId: 'target', userId: user, role: 'user', status: 'active' });
  h.knock([{ id: DISCORD_ID, code: 'CLAIMONE' }]);
  const room = h.pause('after room');
  const claim = claimFirstContact({ store: h.store, provider: h.provider }, { agentId: 'target', runtimeRef: h.ref,
    forUserId: user, kind: 'discord', accountId: account, expect: DISCORD_ID });
  await room.reached;
  expect(h.store.memberIdentities('target', user)).toEqual({});
  expect((await h.services().roster.forgetDiscord(user)).busy).toEqual(['target']);
  room.open();
  expect(await claim).toBeNull();
  expect((await h.services().roster.forgetDiscord(user)).busy).toEqual([]);
  onlyOther(h.volume(h.ref));
});

it('HB-1934 repeats a scrub interrupted after its volume write and before acknowledgement', async () => {
  const h = await household();
  const grant = h.pause('after grant');
  void h.joinOn(h.invite()).catch(() => {});
  await grant.reached;
  h.store.unbindMemberIdentity('source', user, 'discord');
  const scrub = h.pause('after scrub');
  grant.open();
  await scrub.reached;
  onlyOther(h.volume(h.ref));
  expect(h.store.members.accessIntents('target')).toMatchObject([{ phase: 'scrub' }]);
  await h.boot(); await h.boot();
  expect(h.store.getMembership('target', user)?.status).toBe('revoked');
  onlyOther(h.volume(h.ref));
  expect(h.store.members.accessIntents('target')).toEqual([]);
});

it('HB-1934 boot takes back a fast grant interrupted before binding', async () => {
  const h = await household();
  const grant = h.pause('after grant');
  void h.joinOn(h.invite()).catch(() => {});
  await grant.reached;
  expect(h.volume(h.ref).entries()).toContain(DISCORD_ID);
  expect(h.volume(h.ref).room()).toContain(DISCORD_ID);
  expect(h.store.memberIdentities('target', user)).toEqual({});
  h.store.setAgentState('target', 'STOPPED');
  await h.provider.stop(h.ref);
  await h.boot(); await h.boot();
  onlyOther(h.volume(h.ref));
  expect(h.store.getMembership('target', user)?.status).toBe('revoked');
});

// Owed a scrub, the bind's own scrub check refuses too; forgotten (a recovery that settled it), only the apply's look
// before it binds does.
it.each(['owed a scrub', 'forgotten'] as const)('HB-1933 a cancelled apply cannot commit even while its proof and exact seat remain current (%s)', async how => {
  const h = await household();
  const grant = h.pause('after grant');
  const joining = h.joinOn(h.invite());
  await grant.reached;
  const [row] = h.store.members.accessIntents('target');
  if (how === 'owed a scrub') h.store.members.oweScrub(row!.id);
  else h.store.members.forgetAccess(row!.id);
  grant.open();
  await expect(joining).rejects.toThrow();
  onlyOther(h.volume(h.ref));
  expect(h.store.memberIdentities('target', user)).toEqual({});
});

it('HB-1933 unlink during the queue read cannot turn a vanished holder into a guest', async () => {
  const h = await household();
  h.store.insertMembership({ id: 'known-member', agentId: 'target', userId: user, role: 'user', status: 'active' });
  h.store.bindMemberIdentity('target', user, 'discord', DISCORD_ID);
  // The caller captured the old holder before its queue read. A second writer starts unlink and removes that holder.
  const lookup = h.pause('before list');
  const stale = h.approve();
  await lookup.reached;
  h.store.members.beginUnlink(user, account);
  h.store.unbindMemberIdentity('target', user, 'discord');
  lookup.open();
  await expect(stale).rejects.toThrow();
  onlyOther(h.volume(h.ref));
  expect(h.store.listMemberships('target').map(m => m.userId).sort()).toEqual([user, owner].sort());
});

it('HB-1934 boot undoes a first-message redemption and retires only the window it claimed', async () => {
  const h = await household();
  h.store.unbindMemberIdentity('source', user, 'discord');
  const poll = gate();
  h.pollWith(async () => { poll.reach(); await poll.held; });
  h.knock([]);
  await h.joinOn(h.invite());
  await poll.reached;
  const room = h.pause('after room');
  h.knock([{ id: DISCORD_ID, code: 'FIRSTONE' }]);
  poll.open();
  await room.reached;
  const [intent] = h.store.members.accessIntents('target');
  expect(intent?.id).toMatch(/^join\//);
  const [watch] = JSON.parse(h.store.agentHold('target', 'pending-joins')!);
  expect(watch.intentId).toBe(intent!.id);
  h.store.openPairingWindow('target', new Date(Date.now() + 60000).toISOString(), owner,
    { kind: 'discord', generation: watch.generation });
  await h.boot(); await h.boot();
  onlyOther(h.volume(h.ref));
  expect(h.store.getMembership('target', user)?.status).toBe('revoked');
  expect(h.store.memberIdentities('target', user)).toEqual({});
  expect(h.store.agentHold('target', 'pending-joins')).toBeUndefined();
  expect(h.store.pairingWindows('target').map(w => w.openedFor)).toEqual([owner]);
});

it('HB-1933 boot closes an unlink interrupted after its last scrub was acknowledged', async () => {
  const h = await household();
  vi.spyOn(h.store.members, 'finishUnlink').mockImplementationOnce(() => { throw new Error('simulated exit'); });
  await expect(h.services().roster.forgetDiscord(user)).rejects.toThrow('simulated exit');
  onlyOther(h.volume(h.source));
  expect(h.store.memberIdentities('source', user)).toEqual({});
  expect(h.store.members.discordWork(user)).toEqual([]);
  expect(h.store.members.discordEpoch(user) % 2).toBe(1);
  await h.boot(); await h.boot();
  expect(h.store.members.discordEpoch(user)).toBe(2);
  expect(h.store.bindMemberIdentity('source', user, 'discord', DISCORD_ID)).toBe(true);
});

it('confines every generated volume script to its fixture', () => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'member-volume-'));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  const adapter = memberVolumeFs(dir);
  const inside = '/home/node/.openclaw/example';
  const outside = join(dir, '..', 'outside');
  expect(() => adapter.readFileSync(outside, 'utf8')).toThrow('outside test volume');
  expect(() => adapter.openSync(outside, 'wx', 0o600)).toThrow('outside test volume');
  expect(() => adapter.writeFileSync(1, 'test')).toThrow('outside test volume');
  expect(() => adapter.renameSync(inside, outside)).toThrow('outside test volume');
  expect(() => adapter.unlinkSync(outside)).toThrow('outside test volume');
  fs.symlinkSync(tmpdir(), join(dir, 'link'));
  expect(() => adapter.openSync('/home/node/.openclaw/link/example', 'wx', 0o600)).toThrow('outside test volume');
});

it('HB-1934 a dispatched writer compensates even if its saved row disappeared', async () => {
  const h = await household();
  const grant = h.pause('after grant');
  const joining = h.joinOn(h.invite());
  await grant.reached;
  await expect(recoverMemberAccess(h.store, () => h.provider, 'target')).rejects.toThrow();
  const [row] = h.store.members.accessIntents('target');
  expect(row?.phase).toBe('apply');
  expect(h.volume(h.ref).room()).toContain(DISCORD_ID);
  h.store.members.forgetAccess(row!.id);
  grant.open();
  await expect(joining).rejects.toThrow();
  onlyOther(h.volume(h.ref));
});

it('HB-1934 scrubs the volume while SQLite stays read-only throughout compensation', async () => {
  const h = await household();
  const grant = h.pause('after grant');
  const joining = h.joinOn(h.invite());
  await grant.reached;
  h.store.rawDb().pragma('query_only = ON');
  grant.open();
  await expect(joining).rejects.toThrow();
  onlyOther(h.volume(h.ref));
  expect(h.store.members.accessIntents('target')).toMatchObject([{ phase: 'apply', sender_id: DISCORD_ID }]);
  await h.boot();
  expect(h.store.members.accessIntents('target')).toEqual([]);
  expect(h.store.getMembership('target', user)?.status).toBe('revoked');
});

it.each([false, true])('HB-1933 an unlink fences a retained sender across agents, binding already cleared %s', async cleared => {
  const h = await household();
  h.store.rawDb().prepare("UPDATE memberships SET status = 'revoked' WHERE agent_id = 'source'").run();
  const scrub = h.pause('after scrub');
  const unlink = h.services().roster.forgetDiscord(user);
  await scrub.reached;
  if (cleared) h.store.unbindMemberIdentity('source', user, 'discord');
  await expect(h.approve()).rejects.toThrow();
  expect(h.store.listMemberships('target').map(m => m.userId)).toEqual([owner]);
  onlyOther(h.volume(h.ref));
  scrub.open();
  expect(await unlink).toMatchObject({ failed: [], busy: [] });
});

it('HB-1934 a malformed legacy join target leaves the invite usable and the agent movable', async () => {
  const h = await household();
  h.store.rawDb().exec("UPDATE member_identities SET channel_user_id = 'legacy' WHERE agent_id = 'source'");
  const code = h.invite();
  expect(await h.joinOn(code)).toMatchObject({ refused: 'conflict' });
  expect(checkInvite(h.store, code).valid).toBe(true);
  expect(h.store.getMembership('target', user)).toBeUndefined();
  expect(h.store.members.agentsSettling()).toEqual([]);
});

async function knownTarget(h: Awaited<ReturnType<typeof household>>, discord: boolean) {
  await h.agent('known', owner);
  h.store.insertMembership({ id: 'known-seat', agentId: 'known', userId: user, role: 'user',
    displayName: 'Member', status: 'active', channelUserId: '41001' });
  if (discord) h.store.bindMemberIdentity('known', user, 'discord', DISCORD_ID);
  h.store.insertChannel({ id: 'telegram-target', agentId: 'target', kind: 'telegram', accountId: 'target_bot',
    secretRef: 'test-target', deepLink: 'test', createdAt: 'now' });
  const target = { ...h.store.getAgent('target')!, runtimeRef: h.ref };
  return () => h.services().roster.addKnown(target, user, () => target);
}

it.each(['manual approval', 'Add known'])('%s accepts a status refresh and refuses a replacement bot', async flow => {
  for (const replaced of [false, true]) {
    const h = await household();
    const manual = flow === 'manual approval';
    const admit = manual ? h.approve : await knownTarget(h, true);
    const paused = h.pause(manual ? 'after DM' : 'after grant');
    const result = admit();
    await paused.reached;
    h.store.setChannelSettings('target', 'discord', replaced ? { botUserId: other } : { checkedAt: 'later' });
    paused.open();
    if (replaced && manual) await expect(result).rejects.toThrow();
    else if (replaced) expect(await result).toHaveProperty('refused');
    else await result;
    expect(!!h.store.getMemberByIdentity('target', 'discord', DISCORD_ID)).toBe(!replaced);
  }
});

it('HB-1933 a malformed Add known batch reserves and dispatches nothing', async () => {
  const h = await household();
  const add = await knownTarget(h, true);
  h.store.rawDb().exec("UPDATE channels SET account_id = 'old-bot' WHERE kind = 'telegram'");
  const reserve = vi.spyOn(h.store.members, 'reserveAccess');
  expect(await add()).toMatchObject({ refused: 'invalid' });
  expect(reserve).not.toHaveBeenCalled();
  expect(h.store.members.accessIntents('target')).toEqual([]);
});

it('HB-1933 a Telegram-only Add known owes no cleanup after a failed write', async () => {
  const h = await household();
  const add = await knownTarget(h, false);
  h.offline(h.ref);
  expect(await add()).toMatchObject({ refused: 'invalid' });
  expect(h.store.members.accessIntents('target')).toEqual([]);
});

it('HB-1933 a failed Add known releases its undispatched second target', async () => {
  const h = await household();
  const add = await knownTarget(h, true);
  h.offline(h.ref);
  expect(await add()).toMatchObject({ refused: 'invalid' });
  expect(h.store.members.accessIntents('target')).toMatchObject([{ kind: 'telegram', phase: 'scrub' }]);
});

it.each(['live', 'boot'])('HB-1934 cross-agent owner linking waits for a %s Telegram scrub', async how => {
  const h = await household();
  const second = await h.agent('second', owner);
  h.store.insertChannel({ id: 'second-chat', agentId: 'second', kind: 'telegram', accountId: 'second_bot',
    secretRef: 'test-second', deepLink: 'test', createdAt: 'now' });
  h.store.insertChannel({ id: 'target-chat', agentId: 'target', kind: 'telegram', accountId: 'target_bot',
    secretRef: 'test-target', deepLink: 'test', createdAt: 'now' });
  h.store.setAccountTelegram(user, '41001');
  const grant = h.pause('after grant');
  const code = h.invite();
  const joining = h.services().invites.joinOnApp({ code, name: 'Member', accountId: user, joinKind: 'telegram', pre: checkInvite(h.store, code) });
  await grant.reached;
  expect(h.volume(h.ref, 'telegram', 'target_bot').entries()).toContain('41001');
  h.store.setAccountTelegram(user, null);
  const scrub = gate();
  const pauseScrub = () => h.after.set('after scrub', async () => { scrub.reach(); await scrub.held; });
  let settled: Promise<unknown>;
  if (how === 'boot') settled = h.boot(pauseScrub);
  else {
    pauseScrub();
    settled = expect(joining).rejects.toThrow(/new invitation/);
    grant.open();
  }
  await scrub.reached;
  h.after.delete('after scrub');
  expect(h.store.bindMembershipChannelUser('target', owner, '41001')).toBe(false);
  expect(() => h.store.insertMembership({ agentId: 'target', id: 'new-seat', userId: 'new-user', channelUserId: '41001', role: 'user', status: 'active' })).toThrow(/settled/);
  h.knock([{ id: '41001', code: 'LINKSELF' }], 'telegram', 'second_bot', second);
  const response = await h.post('/v1/agents/second/pairing/approve', { kind: 'telegram', code: 'LINKSELF', asSelf: true });
  expect(response.statusCode, response.body).toBe(400);
  expect(response.json().error).toMatch(/settled/);
  expect(h.store.getMembership('second', owner)?.channelUserId).toBeFalsy();
  expect(h.volume(second, 'telegram', 'second_bot').pairing()).toEqual([]);
  expect(h.store.getMembership('target', owner)?.channelUserId).toBeFalsy();
  scrub.open();
  await settled;
  expect(h.store.members.accessIntents('target')).toEqual([]);
  expect(h.volume(h.ref, 'telegram', 'target_bot').entries()).not.toContain('41001');
  h.store.members.absorbOwnerTelegram(owner, '41001');
  expect(h.store.getMembership('target', owner)?.channelUserId).toBe('41001');
});

it('HB-1934 restart scrubs the saved Telegram bot and leaves the replacement account alone', async () => {
  const h = await household();
  const oldBot = 'original_bot', nextBot = 'current_bot', sender = '41001';
  h.store.insertChannel({ id: 'tg-target', agentId: 'target', kind: 'telegram', accountId: oldBot,
    secretRef: 'test-target', deepLink: 'test', createdAt: 'now' });
  h.knock([{ id: sender, code: 'TELEJOIN' }], 'telegram', oldBot);
  const grant = h.pause('after DM');
  void admitMember({ store: h.store, provider: h.provider }, { agentId: 'target', accountId: oldBot,
    runtimeRef: h.ref, code: 'TELEJOIN', agentName: 'Target', sharedMemory: false }).catch(() => {});
  await grant.reached;
  expect(h.volume(h.ref, 'telegram', oldBot).entries()).toContain(sender);
  h.store.rawDb().prepare("UPDATE channels SET account_id = ? WHERE kind = 'telegram'").run(nextBot);
  h.volume(h.ref, 'telegram', nextBot).approve(sender);
  await h.boot();
  for (const read of ['entries', 'pairing'] as const) {
    expect(h.volume(h.ref, 'telegram', oldBot)[read]()).not.toContain(sender);
    expect(h.volume(h.ref, 'telegram', nextBot)[read]()).toContain(sender);
  }
});

it.each(['live', 'boot'])('HB-1935 a generation-zero replacement seat survives %s cleanup', async how => {
  const h = await household();
  const grant = h.pause('after grant');
  const joining = h.joinOn(h.invite());
  await grant.reached;
  h.store.rawDb().prepare('DELETE FROM memberships WHERE agent_id = ? AND user_id = ?').run('target', user);
  redeemInvite(h.store, h.invite(), 'Replacement', user);
  const next = h.store.members.seatToken('target', user)!;
  expect(next.generation).toBe(0);
  expect(next.seat_id).not.toBe(h.store.members.accessIntents('target')[0]?.seat_id);
  if (how === 'boot') await h.boot();
  else { grant.open(); await expect(joining).rejects.toThrow(); }
  expect(h.store.members.seatToken('target', user)).toEqual(next);
  expect(h.store.getMembership('target', user)?.status).toBe('active');
  expect(h.store.memberIdentities('target', user)).toEqual({});
  onlyOther(h.volume(h.ref));
});

it.each(['telegram', 'slack'] as const)('HB-1936 an independent %s binding survives live cleanup and boot', async kind => {
  for (const how of ['live', 'boot']) {
    const h = await household();
    const grant = h.pause('after grant');
    const joining = h.joinOn(h.invite());
    await grant.reached;
    const sender = kind === 'telegram' ? '41001' : 'UFIXTURE';
    if (kind === 'telegram') h.store.bindMembershipChannelUser('target', user, sender);
    else h.store.bindMemberIdentity('target', user, kind, sender);
    h.store.unbindMemberIdentity('source', user, 'discord');
    if (how === 'live') { grant.open(); await expect(joining).rejects.toThrow(/Let them in again/); }
    await h.boot();
    expect(h.store.memberIdentities('target', user)[kind]).toBe(sender);
    expect(h.store.getMembership('target', user)?.status).toBe('active');
    onlyOther(h.volume(h.ref));
  }
});

it('HB-1936 an answered join reports a consumed request that failed and restores the door', async () => {
  const { h, notes } = await householdWithOwnerNotices();
  h.store.unbindMemberIdentity('source', user, 'discord');
  h.store.bindMemberIdentity('target', owner, 'discord', other);
  const list = h.pause('before list');
  h.knock([{ id: DISCORD_ID, code: 'FIRSTONE' }]);
  const joined = await h.post('/v1/join', { code: h.invite(), name: 'Member', channel: 'discord' });
  expect(joined.statusCode, joined.body).toBe(201);
  await list.reached;
  // The DM consumed the code. The room write then failed, so another pairing attempt cannot finish it.
  h.after.set('after room', async () => { throw new Error('room write failed'); });
  list.open();
  await until('owner notification after the answered join', () => h.store.listEvents(['target']).some(e => e.event === 'invite.approval_failed'));
  const event = h.store.listEvents(['target']).find(e => e.event === 'invite.approval_failed')!;
  expect(eventLabel(event.event, event.detail)).toMatch(/new invitation/);
  await until('the failed join notification reaches the owner', () => notes.some(n => n.chat_id === '50008' && /new invitation/.test(n.text)));
  expect(h.store.pairingWindows('target')).toEqual([]);
  expect(h.store.listMemberships('target').filter(s => s.role !== 'owner')).toMatchObject([{ status: 'revoked' }]);
  expect(h.provider.execLog.some(a => a[0] === 'sh-volume' && a[1]?.includes('"policy":"allowlist"'))).toBe(true);
  onlyOther(h.volume(h.ref));
});

it('HB-1936 an answered join retries a still-pending request after confirmed cleanup', async () => {
  const h = await household();
  h.store.unbindMemberIdentity('source', user, 'discord');
  const list = h.pause('before list');
  h.knock([{ id: DISCORD_ID, code: 'FIRSTONE' }]);
  expect((await h.post('/v1/join', { code: h.invite(), name: 'Member', channel: 'discord' })).statusCode).toBe(201);
  await list.reached;
  h.after.set('before DM', async () => { h.after.delete('before DM'); throw new Error('approval temporarily unavailable'); });
  list.open();
  await vi.waitFor(() => expect(h.store.getMemberByIdentity('target', 'discord', DISCORD_ID)?.role).toBe('user'), { timeout: 15000 });
  expect(h.approvals).toHaveLength(2);
  expect(h.store.members.accessIntents('target')).toEqual([]);
  expect(h.volume(h.ref).room()).toContain(DISCORD_ID);
});

it('HB-1934 a compensated Discord target cannot be rebound during its volume scrub', async () => {
  const h = await household();
  const grant = h.pause('after grant');
  const joining = h.joinOn(h.invite());
  await grant.reached;
  h.store.unbindMemberIdentity('source', user, 'discord');
  const scrub = h.pause('after scrub');
  grant.open();
  await scrub.reached;
  expect(h.store.bindMemberIdentity('target', owner, 'discord', DISCORD_ID)).toBe(false);
  scrub.open();
  await expect(joining).rejects.toThrow();
  expect(h.store.memberIdentities('target', owner)).toEqual({});
  onlyOther(h.volume(h.ref));
});

it('HB-1934 a missing apply row is remembered when its live scrub cannot reach the volume', async () => {
  const h = await household();
  const grant = h.pause('after grant');
  const joining = h.joinOn(h.invite());
  await grant.reached;
  const [row] = h.store.members.accessIntents('target');
  h.store.members.forgetAccess(row!.id);
  h.offline(h.ref);
  grant.open();
  await expect(joining).rejects.toThrow(/settled/);
  expect(h.store.members.accessIntents('target')).toMatchObject([{ id: row!.id, phase: 'scrub' }]);
  h.offline();
  await h.boot();
  onlyOther(h.volume(h.ref));
  expect(h.store.members.accessIntents('target')).toEqual([]);
});

it('HB-1933 an Add known batch scrubs both attempted apps when its database cannot acknowledge either', async () => {
  const h = await household();
  const add = await knownTarget(h, true);
  h.after.set('after grant', async () => {
    if (h.volume(h.ref).room().includes(DISCORD_ID)) h.store.rawDb().pragma('query_only = ON');
  });
  expect(await add()).toMatchObject({ refused: 'invalid' });
  expect(h.volume(h.ref, 'telegram', 'target_bot').entries()).not.toContain('41001');
  onlyOther(h.volume(h.ref));
  expect(h.store.members.accessIntents('target').map(r => r.phase)).toEqual(['apply', 'apply']);
  await h.boot();
  expect(h.store.members.accessIntents('target')).toEqual([]);
});

it('the restart fixture approves only the supplied pending code on its channel, runtime and account', async () => {
  const h = await household();
  const first = '41001', second = '41002', bot = 'original_bot';
  h.knock([{ id: first, code: 'FIRSTONE' }, { id: second, code: 'SECONDTWO' }], 'telegram', bot);
  const approve = (ref: string, kind: string, code: string, account: string) =>
    h.provider.exec(ref, ['pairing', 'approve', kind, code, '--account', account]);
  for (const result of [
    await approve(h.ref, 'discord', 'FIRSTONE', bot),
    await approve(h.ref, 'telegram', 'FIRSTONE', 'another_bot'),
    await approve(h.ref, 'telegram', 'UNKNOWN', bot),
    await approve(h.source, 'telegram', 'FIRSTONE', bot),
  ]) expect(result.code).not.toBe(0);
  expect(h.volume(h.ref, 'telegram', bot).entries()).toEqual([]);
  expect((await approve(h.ref, 'telegram', 'SECONDTWO', bot)).code).toBe(0);
  expect(h.volume(h.ref, 'telegram', bot).pairing()).toEqual([second]);
  expect((await approve(h.ref, 'telegram', 'SECONDTWO', bot)).code).not.toBe(0);
  expect((await approve(h.ref, 'telegram', 'FIRSTONE', bot)).code).toBe(0);
  expect(h.volume(h.ref, 'telegram', bot).pairing()).toEqual([second, first]);
});
